# Plan 049: Prefer lifecycle authority on task staging and stuck milestone recovery

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md` — unless a reviewer dispatched you and told you they
> maintain the index.
>
> **Drift check (run first)**:
> `git diff --stat c4073291..HEAD -- src/resources/extensions/gsd/task-completion-compatibility-adapter.ts src/resources/extensions/gsd/auto-recovery.ts src/resources/extensions/gsd/task-execution-domain-operation.ts src/resources/extensions/gsd/db/lifecycle-queries.ts`
> On mismatch with the excerpts below, STOP.

## Status

- **Priority**: P1
- **Effort**: M
- **Risk**: MED (touches completion and recovery — wrong change can re-open completed work or wedge auto)
- **Depends on**: none (does **not** wait for ADR-046 Removal Gates or plans 040–044 implementation)
- **Category**: correctness
- **Planned at**: commit `c4073291`, 2026-12-03

## Why this matters

On projects where cutover has run, canonical lifecycle rows are the read
authority for "is this done?" (ADR-046 / D012). Two live paths still fence on
**legacy hierarchy `status` columns** alone:

1. **`stageTaskCompletion`** (`task-completion-compatibility-adapter.ts:438-441`)
   refuses a new settlement when `task.status` is `complete|done|closed`, using
   `getTask` → legacy row. If lifecycle is still `in_progress` / `ready` while
   legacy was marked complete (drift), staging throws and auto wedges. If
   lifecycle is already `completed` but legacy lags open, staging may proceed
   when it should no-op / replay.

2. **Stuck `complete-milestone` recovery** (`auto-recovery.ts:261-271`) passes
   `getMilestone(mid).status` (legacy) into `adoptedMilestoneRecoveryResult`,
   which shadows against canonical `"completed"`. When a completion receipt
   exists and lifecycle is completed but legacy status has not dual-written,
   recovery fatals with `complete-milestone-adopted-state-mismatch` even though
   authority already agrees the milestone is done.

This plan is a **surgical read-path fix**, not the full dual-write deletion
program. It must not invent a second lifecycle writer.

## Current state

`task-completion-compatibility-adapter.ts:433-441`:

```ts
export async function stageTaskCompletion(
  input: StageTaskCompletionInput,
): Promise<StagedTaskCompletionReceipt> {
  const replayAttempt = replayAttemptId(input.invocation.idempotencyKey, input.task);
  const task = requireTask(input.task);
  const legacyClosed = ["complete", "done", "closed"].includes(task.status);
  if (legacyClosed && !replayAttempt) {
    throw new Error("A newly committed Task settlement cannot target an already-complete legacy Task");
  }
```

`requireTask` uses `getTask` (legacy). The same file already imports
`readTaskLifecycleStatus` and uses it later for publication re-adoption
(`:705-708`).

`auto-recovery.ts:261-271`:

```ts
const milestone = getMilestone(mid);
// ...
return adoptedMilestoneRecoveryResult(mid, milestone.status);
```

`adoptedMilestoneRecoveryResult` (`:99-116`) compares that status to
`"completed"` via `compareLifecycleShadow` when a current completion receipt
exists.

Helpers already available:

- `readTaskLifecycleStatus(task)` → `task-execution-domain-operation.ts:395-411`
- `getMilestoneCanonicalLifecycleStatus(milestoneId)` → `db/lifecycle-queries.ts:134-146`
- `cutoverHasRun()` / `readMilestone` in `db/lifecycle-read.ts`

Exemplar tests: `tests/auto-recovery-lifecycle.test.ts`,
`tests/auto-task-execution-cutover.test.ts`, `tests/task-settle.test.ts`.

## Commands you will need

| Purpose | Command | Expected |
|---------|---------|----------|
| Recovery + settle tests | `node --import ./src/resources/extensions/gsd/tests/resolve-ts.mjs --experimental-strip-types --test src/resources/extensions/gsd/tests/auto-recovery-lifecycle.test.ts src/resources/extensions/gsd/tests/auto-recovery.test.ts src/resources/extensions/gsd/tests/task-settle.test.ts` | exit 0 |
| Cutover-related if you touch staging | add `tests/auto-task-execution-cutover.test.ts` or the smallest existing staging test file you extend | exit 0 |
| Fast gates | `pnpm run verify:fast` | exit 0 |
| PR loop (recommended before claiming done) | `pnpm run verify:pr` | exit 0 |

## Scope

**In scope**:

- `src/resources/extensions/gsd/task-completion-compatibility-adapter.ts` (closed-check only)
- `src/resources/extensions/gsd/auto-recovery.ts` (status passed into adopted recovery only)
- New/extended tests under `src/resources/extensions/gsd/tests/`

**Out of scope**:

- Deleting dual-write of legacy `tasks.status` / `milestones.status` (Removal Gates / ADR-046 program)
- Changing `compareLifecycleShadow` semantics globally
- Discussion handoff / MCP file-fallback completion (related dual-authority; separate plans)
- Projection glyph rendering from legacy status (ARCH follow-up)

## Git workflow

- Branch: `advisor/049-lifecycle-authority-completion-recovery`
- Commit e.g. `fix(gsd): prefer lifecycle status for staging and stuck milestone recovery`
- Do not push/PR unless instructed.

## Steps

### Step 1: Characterization tests for drift shapes

Add tests that construct (via existing DB test helpers — copy from
`auto-recovery-lifecycle.test.ts` / cutover fixtures):

**A. Task staging**

1. Lifecycle `in_progress`, legacy `complete` → `stageTaskCompletion` must **not**
   throw the "already-complete legacy Task" error solely because of legacy
   (it may still fail for other valid reasons — assert that specific message is
   absent when attempting a legitimate settle path, or unit-test a extracted
   pure `isTaskAlreadyClosedForStaging(...)` helper if the full stage path is
   too heavy). Prefer the smallest seam that already exists.

2. Lifecycle `completed`, legacy `pending`, no replay → staging must treat the
   task as already closed (throw or idempotent refuse consistent with today's
   closed behavior).

**B. Stuck milestone recovery**

1. Cutover on, completion receipt present, lifecycle `completed`, legacy
   milestone status still open/active → recovery result `ok: true` (no
   `complete-milestone-adopted-state-mismatch`).

2. Cutover on, receipt present, lifecycle **not** completed, legacy open →
   still refuse (do not complete from artifacts alone).

Expect new assertions red before code changes.

### Step 2: Fix `stageTaskCompletion` closed check

Replace legacy-only fencing with:

```ts
const lifecycleStatus = readTaskLifecycleStatus(input.task);
const alreadyClosed =
  lifecycleStatus !== null
    ? lifecycleStatus === "completed" || lifecycleStatus === "cancelled"
    : ["complete", "done", "closed"].includes(task.status);
if (alreadyClosed && !replayAttempt) {
  throw new Error(
    lifecycleStatus !== null
      ? "A newly committed Task settlement cannot target an already-closed Task"
      : "A newly committed Task settlement cannot target an already-complete legacy Task",
  );
}
```

Keep the legacy message when `lifecycleStatus === null` so unadopted projects
preserve existing error text (golden tests may pin it).

**Verify**: step 1A green; existing task-settle tests green.

### Step 3: Fix stuck milestone recovery status input

Inside the `complete-milestone` branch of artifact recovery, when choosing the
status passed to `adoptedMilestoneRecoveryResult`:

```ts
const milestone = getMilestone(mid);
// ... missing checks unchanged ...
const canonical = getMilestoneCanonicalLifecycleStatus(mid);
const statusForAgreement =
  canonical === undefined
    ? milestone.status
    : canonical === null
      ? milestone.status
      : canonical;
return adoptedMilestoneRecoveryResult(mid, statusForAgreement);
```

Rationale: `getMilestoneCanonicalLifecycleStatus` returns `undefined` when the
milestone row is missing (should not happen after the null check), `null` when
no lifecycle row (fall back to legacy), or the lifecycle status string when
present. Prefer that string for the shadow comparison against `"completed"`.

Do **not** delete the shadow compare or the receipt requirement.

**Verify**: step 1B green; existing auto-recovery tests green.

### Step 4: Gates

Run the commands table. Fix only failures caused by this change.

## STOP conditions

- Fix would require skipping the completion **receipt** check or completing
  milestones from markdown artifacts — forbidden (ADR-046).
- `getMilestoneCanonicalLifecycleStatus` semantics differ from the excerpt
  (e.g. returns legacy) — STOP and re-read before coding.
- Staging change breaks idempotent replay tests — fix using `replayAttempt`
  paths; do not disable idempotency.
- Diff shows a larger lifecycle cutover already mid-flight on these files —
  reconcile with that branch instead of stacking.

## Done criteria

1. New drift tests for staging and recovery exist and pass.
2. Legacy-only closed check is not the sole fence when a lifecycle row exists.
3. Stuck recovery with receipt + lifecycle `completed` does not fatal solely
   because legacy milestone status lags.
4. `pnpm run verify:fast` passes; `pnpm run verify:pr` recommended.

## Test plan

Extend `auto-recovery-lifecycle.test.ts` and the smallest task-completion /
settle test file that already opens a temp DB (follow its `openDatabase` /
`seedLifecycles` helpers — do not invent a new DB stack).

## Maintenance note

Further dual-authority call sites (discussion handoff, MCP file fallback) should
follow the same pattern: `read*` / `get*CanonicalLifecycleStatus` when a
lifecycle row exists. Track them as separate plans; do not expand this PR.

## Escape hatches

If constructing cutover+receipt fixtures is blocked by missing helpers, STOP and
list the exact helper gap — do not weaken production checks to make a weak test
pass.
