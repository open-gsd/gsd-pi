# Plan 050: Stop O(milestones) scans per Projection Work row during drain

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md` — unless a reviewer dispatched you and told you they
> maintain the index.
>
> **Drift check (run first)**:
> `git diff --stat c4073291..HEAD -- src/resources/extensions/gsd/projection-worker.ts src/resources/extensions/gsd/tests/projection-worker-drain.test.ts`
> On mismatch with the excerpts below, STOP.

## Status

- **Priority**: P2
- **Effort**: S
- **Risk**: LOW
- **Depends on**: none
- **Category**: performance
- **Planned at**: commit `c4073291`, 2026-12-03

## Why this matters

Committed workflow baseline (`scripts/baselines/workflow-performance-baseline.json`)
shows `projectionDrain` ~21.6 ms p50 on a 180-task corpus — already ~40×
`deriveState`. Inside `hierarchyTarget` / `findProjectedMilestone`, **each**
due Projection Work row does `getAllMilestones().find(...)` (and similar linear
slice/task scans). Multi-row drains after cascade mutations therefore pay
O(rows × hierarchy) SQL/CPU on top of render I/O.

Plan 014 batched task fetches for some render paths; this drain-time resolve
path was left hot. This plan is the small, high-confidence fix. Broader
"flush should not `renderAllProjections` + full-project drain" (PERF-02) is
**out of scope** here and listed as a follow-up in `plans/README.md`.

## Current state

`src/resources/extensions/gsd/projection-worker.ts:128-151`:

```ts
function findProjectedMilestone(segment: string) {
  const milestone = getAllMilestones().find((row) => row.id.toLowerCase() === segment);
  return milestone && !isDiscardedMilestoneStatus(milestone.status) ? milestone : null;
}

function hierarchyTarget(ids: string[]): ProjectionRenderTarget | null {
  const [milestoneSegment, sliceSegment, taskSegment] = ids;
  if (!milestoneSegment) return null;
  return {
    target: ["hierarchy", ...ids.slice(0, 3)].join("/"),
    render: async (root) => {
      const milestone = findProjectedMilestone(milestoneSegment);
      if (!milestone) return;
      const slice = getMilestoneSlices(milestone.id).find((row) => row.id.toLowerCase() === sliceSegment);
      if (!slice) return renderMilestoneFilesFromDb(root, milestone.id);
      const task = getSliceTasks(milestone.id, slice.id).find((row) => row.id.toLowerCase() === taskSegment);
      if (!task) return renderSliceFilesFromDb(root, milestone.id, slice.id);
      return renderTaskFilesFromDb(root, milestone.id, slice.id, task.id);
    },
  };
}
```

`getMilestone(id)` already exists in `db/queries.ts:885-890` but is
**case-sensitive**. Drain keys may use lowercased segments — preserve
case-insensitive matching.

Exemplar tests: `tests/projection-worker-drain.test.ts`,
`tests/projection-flush-stale.test.ts`.

## Commands you will need

| Purpose | Command | Expected |
|---------|---------|----------|
| Drain tests | `node --import ./src/resources/extensions/gsd/tests/resolve-ts.mjs --experimental-strip-types --test src/resources/extensions/gsd/tests/projection-worker-drain.test.ts` | exit 0 |
| Optional baseline (quiet machine) | `pnpm run baseline:workflow-performance` | exit 0; do **not** fail the plan if noisier than 3× tolerance — record numbers in the PR/plan status note |
| Fast gates | `pnpm run verify:fast` | exit 0 |

## Scope

**In scope**:

- `src/resources/extensions/gsd/projection-worker.ts`
- Tests under `src/resources/extensions/gsd/tests/projection-worker-drain.test.ts` (extend if you add a case-insensitive key fixture)

**Out of scope**:

- Changing `flushWorkflowProjections` to skip `renderAllProjections` or to drain only one milestone (follow-up)
- Changing projection contract / authority
- Native file-identity optimizations

## Git workflow

- Branch: `advisor/050-projection-drain-hierarchy-lookup`
- Commit e.g. `perf(gsd): cache hierarchy maps for projection drain resolves`
- Do not push/PR unless instructed.

## Steps

### Step 1: Preload hierarchy maps once per drain (or per render batch)

Choose one approach (prefer A):

**A (recommended).** At the start of `drainProjectionWork` (or the function that
iterates due rows), build:

```ts
const milestonesByLowerId = new Map(
  getAllMilestones().map((row) => [row.id.toLowerCase(), row]),
);
```

Pass that map into `findProjectedMilestone` / `hierarchyTarget` (closure or
parameter). Optionally also preload `getMilestoneSlices` / tasks **per milestone
touched** if the same milestone appears in many rows in one drain — only if it
stays simple; do not build a global task index for the whole project unless
tests show multiple rows per milestone in one drain.

**B.** Change `findProjectedMilestone` to try `getMilestone(segment)` first, then
fall back to a single `getAllMilestones()` scan — **worse** if many rows miss
exact case; only use if A requires awkward API threading and you document why.

Preserve discarded-milestone filtering (`isDiscardedMilestoneStatus`).

**Verify**: existing drain tests pass.

### Step 2: Case-insensitive regression

If not already covered, add a drain fixture whose projection work target uses a
lowercased milestone segment while the DB id is `M001` (or whatever the helper
creates). Expect files to still render / settle.

**Verify**: new test green.

### Step 3: Gates

`pnpm run verify:fast`. Optionally run the workflow performance baseline and
paste p50/p95 into the plan status note — improvement is expected but **not**
required to beat the committed baseline file (machine noise).

## STOP conditions

- Case-insensitive behavior would be removed (keys start failing to resolve) —
  fix the map keying; do not ship.
- Change requires altering SQL schema or projection hashes — STOP; out of scope.
- Diff drift already caches hierarchy in this file — mark DONE with evidence.

## Done criteria

1. `drainProjectionWork` no longer calls `getAllMilestones()` once **per row**
   in the hot loop (grep the final diff: at most one load per drain, or clear
   map reuse).
2. Existing projection-worker-drain tests pass; case-insensitive coverage exists.
3. `pnpm run verify:fast` passes.

## Test plan

Extend `projection-worker-drain.test.ts` following its temp-project helpers.

## Maintenance note

Any new resolve helper used from drain must take the preloaded maps or call
indexed getters (`getMilestone` / batched slice APIs), not `getAll*.find` in a
per-row loop.

## Escape hatches

If threading a map through `hierarchyTarget` is messy because targets are built
eagerly, build the map in a module-local "drain session" set at drain start and
cleared in `finally` — but prefer explicit parameters to hidden globals unless
an existing pattern in this file already uses a session object.
