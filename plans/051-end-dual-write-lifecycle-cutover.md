# Plan 051: End dual-write — lifecycle-only cutover (proper route)

> **Executor instructions**: This is a **program plan**, not a drive-by PR.
> Execute **one wave per PR** unless a wave explicitly says otherwise. Run every
> verification command for that wave before merging. If a STOP condition fires,
> stop and report — do not “finish the cutover” by deleting code that still has
> readers. When a wave merges, update the status table in `plans/README.md`.
>
> **Drift check (run first each wave)**:
> `git rev-parse --short HEAD` and
> `git diff --stat c4073291..HEAD -- src/resources/extensions/gsd/db/writers src/resources/extensions/gsd/task-lifecycle-domain-operation.ts src/resources/extensions/gsd/task-completion-compatibility-adapter.ts src/resources/extensions/gsd/auto-recovery.ts src/resources/extensions/gsd/workflow-projections.ts src/resources/extensions/gsd/markdown-renderer.ts docs/dev/state-db-cutover-milestone-decision.md docs/dev/ADR-046-database-authoritative-workflow-lifecycle.md scripts/`
> If dual-write shape changed materially, reconcile this plan’s inventories
> before coding.

## Status

- **Priority**: P0 (maintainer-directed: no dual-write; proper cutover)
- **Effort**: L (multi-PR program)
- **Risk**: HIGH if waves are collapsed; MED if sequenced as written
- **Depends on**: Plan **049** (Wave A starter) should land first or be folded into Wave A
- **Category**: architecture / correctness
- **Planned at**: commit `b702e4d3` (plans tip) / code baseline `c4073291`, 2026-12-03
- **Product decision**: Dual-write of hierarchy `status` columns alongside
  `workflow_item_lifecycles` **ends**. Compatibility for unadopted imports is
  import-time only, not runtime dual authority.

## Why previous cutovers failed (do not repeat)

Agents repeatedly tried to **delete dual-write while the runtime still needed
legacy parity**. That creates a trap:

1. Writers refuse when `compareLifecycleShadow` disagrees → you must keep writing both.
2. Decision/completion paths still read `tasks.status` / `milestones.status` → you cannot stop writing them.
3. `gate:lifecycle-shadow-no-cutover` / Removal Gates treat “not deleted yet” as unfinished work → endless shadow theater.
4. Point fixes close user bugs without flipping the **read monopoly**, so dual-write never becomes deletable.

**Invariant for this program:**  
`dual_write_deletable ⇔ (no production decision read uses hierarchy status) ∧ (projections/doctor compare against lifecycle) ∧ (writers no longer UPDATE hierarchy status on adopted projects)`.

Never start Wave C (stop writing) before Wave A+B gates are green. Never start Wave D (delete) before Wave C has soaked.

## Goal (done means)

On a cut-over / adopted project:

1. **Runtime decisions** (dispatch, completion, recovery, eligibility, closeout) read **only** lifecycle (or Domain Operation receipts derived from it).
2. **Writers** of Milestone/Slice/Task progress **do not** `UPDATE milestones/slices/tasks SET status=…` (except import/migrate/backfill tools).
3. **Projections and doctor** derive checkbox/done glyphs from lifecycle (or from the same read interface as dispatch).
4. **Shadow refuse-on-mismatch** in writers is removed (no enforcement that forces dual-write).
5. Hierarchy `status` columns may remain in the schema as **stale fossils** for one release (optional Wave E drop), but nothing authoritative reads or writes them on adopted projects.

Unadopted projects: either force adopt/import, or keep a **single** legacy-only path that is explicitly not the adopted runtime (no mixed mode).

## Commands you will need (every wave)

| Purpose | Command | Expected |
|---------|---------|----------|
| Fast gates | `pnpm run verify:fast` | exit 0 |
| PR loop | `pnpm run verify:pr` | exit 0 |
| Lifecycle shadow gate (until Wave D retires/replaces it) | `pnpm run gate:lifecycle-shadow-no-cutover` | understand verdict; Wave D changes this gate on purpose |
| Workflow perf (after Wave B/C) | `pnpm run baseline:workflow-performance` | no algorithmic regression beyond 3× tolerance |
| Targeted tests | wave-specific `node --import ./src/resources/extensions/gsd/tests/resolve-ts.mjs --experimental-strip-types --test <files>` | exit 0 |

## Wave overview

| Wave | Name | PR size | Deletes dual-write? |
|------|------|---------|---------------------|
| A | Read monopoly for decisions | M | No — enables later delete |
| B | Projection + doctor monopoly | M | No |
| C | Write monopoly (stop UPDATE status) | M–L | **Stops dual-write** |
| D | Delete dual-write / shadow refuse / legacy decision guards | M | **Yes** |
| E (optional) | Schema: stop caring about fossil `status` / later DROP | S–M | Cleanup |

---

## Wave A — Read monopoly (decisions)

### Intent

Every **decision** site on adopted/cutover projects uses lifecycle reads
(`readMilestone` / `readTask` / `readTaskLifecycleStatus` /
`getMilestoneCanonicalLifecycleStatus` / Domain Operation fences). Hierarchy
`status` may still be written (dual-write continues briefly) but must not
steer runtime.

### Inventory (start here; re-grep before coding)

Authoritative prose inventory (may lag code — verify with rg):

- `docs/dev/state-db-cutover-milestone-decision.md` ~680–698 (legacy decision/guard sites)
- Known live sites at plan time:
  - `task-completion-compatibility-adapter.ts` `stageTaskCompletion` legacy closed guard → **plan 049**
  - `auto-recovery.ts` stuck complete-milestone → **plan 049**
  - `db/writers/task-execution.ts` (paired with staging)
  - `discussion-handoff.ts` / `milestone-readiness.ts` (UX/scheduling)
  - Any remaining `getMilestone(` / `getTask(` **status** use outside `db/writers`, `migrate/`, `legacy-import-*`, `lifecycle-backfill-*`

### Steps

1. **Land or fold plan 049** (staging + stuck recovery).
2. Add a **structural test or script** (preferred: `node:test` under
   `src/resources/extensions/gsd/tests/` or `scripts/gate-lifecycle-read-monopoly.mjs`)
   that fails if listed decision modules call hierarchy status getters for
   control flow. Keep an allowlist file for import/migrate/backfill only.
3. Flip remaining decision sites from the inventory; each flip gets a
   cutover+drift fixture (lifecycle completed / legacy lagging and the reverse).
4. Wire the gate into `verify:pr` or document why it stays manual until Wave D.

### Verify

- New monopoly gate green.
- `auto-recovery-lifecycle`, `task-settle`, cutover tests green.
- `pnpm run verify:pr`.

### STOP

- Cannot classify a site as decision vs display — stop and get a ruling; do not guess.
- Gate would ban `db/writers/*` reading legacy during Wave A — writers still dual-write until Wave C; allowlist them explicitly.

---

## Wave B — Projection + doctor monopoly

### Intent

Checkbox/done rendering and drift detection compare **lifecycle** (via the same
read interface dispatch uses), not hierarchy `status`. Otherwise Wave C leaves
projections lying forever and doctor screams false drift.

### Inventory

From decision doc ~699–741 (render/display). Critical writers of glyphs:

- `workflow-projections.ts` (checkbox / status glyphs — called out in 2026-12 audit)
- `markdown-renderer.ts` / `detectStaleRenders`
- `doctor-engine-checks.ts` checkbox divergence
- `state-reconciliation/drift/roadmap.ts`, `stale-render.ts`

### Steps

1. Route glyph/`done` derivation through `readMilestone` / `readSliceTasks` /
   lifecycle helpers for cutover projects.
2. Update drift detectors so “DB says X” means lifecycle, matching the renderer.
3. Fixtures: lifecycle complete + legacy pending → projection shows complete;
   doctor does not demand legacy match.

### Verify

- Projection / doctor / stale-render tests green.
- Optional: `baseline:workflow-performance` (render path should not regress >3×).

### STOP

- Changing projection **byte format** beyond status glyph semantics — out of
  scope (projection contract freeze). Glyphs may change from wrong to right;
  do not redesign STATE.md layout.

---

## Wave C — Write monopoly (this is where dual-write ends)

### Intent

On adopted/cutover projects, Domain Operations **stop** updating
`milestones.status` / `slices.status` / `tasks.status`. Lifecycle row (+ events
+ projection work) is enough. Remove writer-side
`compareLifecycleShadow(…).kind !== match → throw` that **forces** dual-write.

### Inventory

- `task-lifecycle-domain-operation.ts` (~488+)
- `db/writers/milestone-lifecycle.ts`, `slice-lifecycle.ts`, `status.ts`,
  recovery/cancellation writers that `UPDATE … SET status`
- Grep: `UPDATE (milestones|slices|tasks) SET status` under
  `src/resources/extensions/gsd/` excluding migrate/import/backfill

### Steps

1. Feature/epoch gate: only adopted + `cutoverHasRun()` projects skip hierarchy
   status UPDATEs. Unadopted keep legacy writes until forced through import.
2. Remove or bypass shadow **refuse** on write for adopted paths (shadow may
   still **observe** in tests during soak).
3. One-shot optional: last sync write that sets hierarchy status = lifecycle
   label for human SQL browsers — then never again (document as fossil).
4. Soak: existing lifecycle / auto / completion suites + a new test that a
   successful complete leaves lifecycle `completed` while hierarchy status is
   intentionally stale and **runtime still healthy**.

### Verify

- Grep gate: no non-allowlisted `UPDATE … SET status` on adopted code paths
  (test or script).
- Full `verify:pr`; strongly recommend `verify:merge` before release.

### STOP

- Any adopted decision path still reading hierarchy status (Wave A hole) —
  fix Wave A, do not ship Wave C.
- Import/migrate broken for unadopted — keep allowlisted legacy writers only
  inside import Application.

---

## Wave D — Delete dual-write machinery

### Intent

Delete code that exists only to keep two statuses aligned. Retire or replace
`gate:lifecycle-shadow-no-cutover` with **lifecycle-read-monopoly** +
**no-hierarchy-status-write** gates. Close Removal Gates that are actually
“legacy status still authoritative” (`production-read-authority`, parts of
`compatibility-retirement`) with evidence from Waves A–C.

### Steps

1. Delete shadow refuse helpers from adopted writers; delete legacy-only
   completion guards that Wave A replaced.
2. Delete `reopenMilestoneCascade` legacy path if still unreachable post-cutover
   (decision doc ~695–698).
3. Update ADR / decision prose: dual-write ended; hierarchy `status` fossil.
4. Replace no-cutover gate with monopoly gates so CI cannot regress.

### Verify

- `verify:merge`.
- Manual: adopt a fixture project, run `/gsd auto` unit path or the smallest
  integration that completes a task — lifecycle advances; no dual-write in SQL
  trace (test hook or sqlite `update` counter in writer tests).

### STOP

- Deleting columns in the same PR as deleting writers — defer to Wave E.
- Rewriting the Lifecycle Kernel / conversation domain in this wave — out of
  scope (ADR-046 later milestones).

---

## Wave E (optional) — Schema fossil removal

Separate release after Wave D soaks in production:

- Migration that NULLs or drops hierarchy `status` / stops CHECKing it, **or**
  leaves columns forever as unused storage (acceptable if DROP is scary).
- Update TypeScript `MilestoneRow` / `TaskRow` types accordingly.

## Out of scope (entire program)

- Multi-machine event-log merge / CRDT
- Replacing SQLite
- Cosmetic splits of `auto-prompts.ts` / `auto.ts` (VISION)
- Plans 046–048, 050 (orthogonal; may merge in parallel)
- Full ADR-046 Milestones 3–11 (kernel, conversation) — this program only
  **ends dual-write / dual-read of hierarchy status**

## Git workflow

- Program branch prefix: `advisor/051-end-dual-write` or per-wave
  `advisor/051a-read-monopoly`, `051b-projection-monopoly`, …
- Conventional commits per wave, e.g.
  `fix(gsd): lifecycle-only staging and recovery reads (051a)`
  `fix(gsd): stop updating hierarchy status on adopted projects (051c)`
- Do not squash Waves C and D into one PR without maintainer OK.

## Done criteria (program)

1. Adopted runtime: zero decision reads of hierarchy `status`.
2. Adopted runtime: zero progress `UPDATE … SET status` outside allowlisted import/migrate.
3. CI gates prevent regression of (1) and (2).
4. Dual-write / shadow-refuse code paths deleted or unreachable.
5. Docs (ADR-046 note or decision amendment) state dual-write is ended.

## Maintenance note

Any new feature that needs “task done?” must call lifecycle read helpers.
Code review checklist: reject PRs that reintroduce hierarchy status into
dispatch, completion, or recovery on adopted projects.

## Escape hatches

- If unadopted install base cannot be forced through import in one release:
  ship Wave C as adopted-only and keep a **quarantined** legacy runtime behind
  `!cutoverHasRun()`, with a published sunset date — still not dual-write on
  adopted projects.
- If a Removal Gate in the dossier is genuinely about something other than
  hierarchy status (e.g. UAT identity): close it with its own evidence; do not
  block Wave C on unrelated gates. Map each of the nine blockers to
  “blocks dual-write end?” before Wave C; skip non-blockers.
