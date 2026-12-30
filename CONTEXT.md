# CONTEXT

## Domain glossary

### Accepted ADR-046 vocabulary

These terms describe the accepted database-authoritative lifecycle contract in
[ADR-046](docs/dev/ADR-046-database-authoritative-workflow-lifecycle.md). They
do not describe current runtime authority until the relevant cutover has
completed.

- **Project**: the complete body of work a user wants GSD to guide from discovery through delivery.
- **Milestone**: a durable, resumable stage of a Project, including discovery, research, planning, or delivery work.
- **Milestone Kind**: the purpose of a Milestone: discovery, research, requirements, roadmap, delivery, or remediation. Kind changes its expected outcomes, not its Lifecycle Status.
- **Slice**: a coherent outcome within a Milestone, decomposed into Tasks and independently verifiable.
- **Task**: the smallest planned piece of work whose completion produces evidence toward a Slice.
- **Planning Horizon**: an advisory start, end, or review window for long-running work. A missed horizon prompts review and reforecasting; it is not a timeout, readiness gate, or failure.
- **Open Question**: an unresolved choice scoped to work, carrying the current recommendation, rationale, alternatives, uncertainty, and a condition for revisiting it.
- **Interaction Kind**: the interaction contract for an Open Question or update: open, choice, clarification, recap, consent, or subjective UAT. Kind determines whether an answer is required and whether affected work may pause.
- **Nonblocking Recap**: a concise statement of decisions, assumptions, and uncertainty offered for correction while reversible work continues.
- **Consent**: explicit authorization for an irreversible, public, paid, destructive, or account-level action. Silence, cancellation, and timeout are never Consent.
- **Subjective UAT**: an acceptance check that requires a person's experiential judgment because tools cannot observe the result.
- **Work Checkpoint**: a durable summary of confirmed context, unresolved questions, evidence, and suggested next work at a meaningful resume boundary.
- **Lifecycle Status**: where a Milestone, Slice, or Task is in its durable progression: pending, ready, in progress, paused, completed, or cancelled.
- **Attempt Result**: the immutable result of one execution attempt: succeeded, failed, or interrupted. An Attempt Result does not by itself complete or cancel the work.
- **Requirement Disposition**: whether a requirement is unsatisfied, satisfied, or waived. Required Dependencies progress only from satisfied or explicitly waived requirements.
- **Required Dependency**: a relationship that prevents downstream work from progressing until the upstream work is complete or explicitly waived.
- **Waiver**: a recorded decision that releases a Required Dependency without claiming the upstream work was completed. Skipping work does not imply a Waiver.
- **Blocker**: a durable impediment attached to affected work, with an owner and resolution state. A Blocker is not a Lifecycle Status or an Attempt Result.
- **Database Authority**: the rule that workflow decisions and progress are derived only from canonical database state during normal operation. Missing database state is an error, not permission to infer truth from a Projection.
- **Domain Operation**: one validated, atomic change to workflow state and its durable history.
- **Projection**: a rebuildable human- or tool-readable representation of database state. A Projection never authorizes or reverses workflow progress.
- **Projection Work**: durable work to bring a Projection to a specific database revision, including retry and visible staleness.
- **Projection Worker**: the runtime module that observes and preserves external Projection bytes, renders database-backed Projections, and settles durable Projection Work without influencing workflow progression.
- **Import Preview**: a read-only candidate interpretation and exact diff of legacy material before it may affect Database Authority.
- **Import Application**: the explicitly authorized, backed-up, atomic application of an unchanged Import Preview.
- **Failure Observation**: an immutable record of one failed Attempt, its normalized cause and evidence, and the Recovery Action selected under a named policy version.
- **Recovery Action**: exactly one response to a Failure Observation: retry, repair, replan, remediate, clarify, pause, or abort.
- **Verification Evidence**: an immutable, fresh observation tied to an acceptance criterion, Attempt, source revision, and execution environment.
- **Technical Verdict**: a mechanically derived pass, fail, or inconclusive result from required Verification Evidence.
- **Human Acceptance**: an explicit disposition of a required Subjective UAT check, separate from the Technical Verdict.
- **Attempt**: one claimed execution of a Task or other executable work item against an observed database revision and lease token.
- **Lifecycle Kernel**: the sole durable sequencer of an Attempt through advance, execute, verify, route, and closeout. It owns stage progression and normalized outcomes, not the mechanics behind each stage.
- **Kernel Outcome**: the normalized result of one Lifecycle Kernel call: progressed, scheduled, needs interaction, waiting, closed, complete, or aborted.
- **Closeout Plan**: durable proof that canonical completion requirements are satisfied, plus the host effects that still require settlement.
- **Settlement Receipt**: the durable idempotency and completion record for one host effect from a Closeout Plan.
- **Compatibility Window**: the bounded period when legacy sources remain available through explicit import/export, never as competing runtime authority.
- **Authority Epoch**: the durable per-Project version of the authority contract. Advancing it prevents normal runtime from downgrading to an earlier authority source.
- **Shadow Comparison**: a read-only comparison of normalized decisions from old and replacement paths without changing lifecycle truth.
- **Restore Window**: the single bounded state after an Import Application while that Application remains the canonical operation head and before any later canonical operation or Cutover.
- **Cutover**: the recorded advancement of a Project to a new Authority Epoch after migration evidence passes, permanently closing its Restore Window.
- **Forward Repair**: correction of current canonical state while preserving accepted post-migration work, required after the Restore Window closes.
- **Removal Gate**: an evidence requirement that must pass before a legacy runtime path can be deleted.

### Current runtime vocabulary

- **Auto Orchestration**: runtime coordination of GSD auto-mode units from start to completion, including dispatch and stop/resume behavior; unit-execution failure recovery is classified by the Recovery Classification module.
- **Unit**: the smallest executable workflow step (e.g., plan slice, execute task, complete slice).
- **Unit progression**: movement from one Unit to the next under orchestration rules.
- **Phase (model-routing bucket)**: one of the coarse buckets a Unit maps to for model and reasoning selection — `research`, `planning`, `discuss`, `execution`, `execution_simple`, `completion`, `validation`, `subagent`, `uat`. Many Units collapse to one Phase (e.g. `research-milestone` and `research-slice` both route to `research`). Distinct from a Unit: a Unit is dispatched and executed; a Phase is only a routing key for which model/thinking applies. The `subagent` Phase is special — it is not dispatched as a Unit and is honored by prompt injection into the coordinator rather than by framework-applied model/thinking selection.
- **Phase Thinking Level**: the reasoning effort (`off`/`minimal`/`low`/`medium`/`high`/`xhigh`) resolved for a Phase, travelling with that Phase's model as a `(model, thinking)` pair. Distinct from the session-wide thinking level set via `/model`, which is only the fallback when no Phase-level value resolves. See `docs/dev/ADR-026-per-phase-thinking-level.md`.
- **Thinking Floor**: the rule that raises (never lowers) the applied thinking level for the `execute-task` Unit to a measured minimum (`medium`), because lower reasoning made the model stop planning edits and thrash on re-reads. The floor governs only the session/default resolution path; an explicitly configured Phase Thinking Level for execution bypasses it and is honored verbatim. Distinct from capability clamping, which lowers a level the resolved model cannot support.
- **Discussion Complete, Planning Pending**: a Milestone state where the discovery conversation has settled the Milestone context, but the Milestone has not yet been decomposed into planned Slices. Distinct from a reserved future Milestone.
- **Discuss Preload (Inlined Context)**: the guided-discuss context assembled from existing `.gsd/` artifacts (milestone ROADMAP, CONTEXT, RESEARCH, the Decisions Register, and prior-milestone SUMMARYs) and injected into the discuss prompt under a "preloaded — do not re-read these files" banner. It is string assembly from disk, not agent tool-calls, and is capped by the inline-context budget. It is the authoritative plan/decision context for guided discuss.
- **Preparation Snapshot**: a bounded, in-process codebase sample taken once per discuss dispatch (≤5 source files, ≤8KB each, ≤3000-char brief) describing current code reality (stack, structure, patterns) that the Discuss Preload's `.gsd` artifacts do not capture. Cheap (~milliseconds), not agent tool-calls. Complements, and never replaces, the Discuss Preload.
- **Grounded Questioning (no upfront survey)**: the invariant that guided-discuss Units ask questions grounded in the Discuss Preload plus the Preparation Snapshot, reading a specific file only when a question's answer hinges on it. They must NOT open-endedly survey the codebase (`rg`/`find`/`scout`) before the first question round — that contradicts the preload's "do not re-read" banner and reintroduces slow, repetitive upfront file review. Distinct from `resolve_library`/docs lookups for unfamiliar libraries, which remain permitted and bounded.
- **Grounded Research (no upfront survey)**: the auto-mode counterpart of Grounded Questioning for the `research-milestone` Unit. The research prompt preloads a bounded **Codebase Snapshot** (the same in-process `analyzeCodebase`/`formatCodebaseBrief` sample as the Preparation Snapshot) plus the milestone's **Project Classification** size signal, and the Unit grounds its research in those rather than running an open-ended `rg`/`find`/`scout` survey — reading a specific file only when a research question hinges on it. `resolve_library`/docs lookups stay permitted. See `docs/dev/ADR-029-preload-authoritative-auto-research-validate.md`.
- **Forwarded Validation Evidence**: the invariant that `validate-milestone`'s 3 parallel reviewers consume the evidence the orchestrator already preloaded (roadmap, per-slice SUMMARY/ASSESSMENT excerpts, requirements, verification classes) — embedded into each reviewer's `subagent` task — instead of independently re-reading those artifacts from disk. A reviewer reads a full file only on-demand when its excerpt is missing, truncated, or internally inconsistent. Preserves the independent-review architecture; removes the up-to-3× re-survey. See ADR-029.
- **Research Resume (lightweight)**: the rule that a re-dispatched `research-milestone` Unit inlines any durable output from a prior interrupted attempt — a partial RESEARCH artifact and/or the research phase anchor — under a "continue, do not redo" banner, and that research saves to RESEARCH incrementally so an interruption leaves a resumable draft. No mid-flight checkpoint state machine; the partial artifact and existing anchor are the durable signals. See ADR-029.
- **Post-Unit Hook**: a configured follow-up evaluation that runs after a Unit completes. It may be advisory or may act as a Post-Unit Gate.
- **Advisory Post-Unit Hook**: a Post-Unit Hook whose outcome may be recorded but is not required for Unit progression.
- **Post-Unit Gate**: a Post-Unit Hook whose successful completion is required before Unit progression continues.
- **Post-Unit Gate Enforcement**: the orchestration rule that decides whether a Post-Unit Gate permits, delays, or stops Unit progression.
- **Post-Unit Hook Outcome**: the recorded result of a Post-Unit Hook, including whether it allows progress or calls for rework or remediation.
- **Rework**: corrective work that revisits the Unit that produced an unsatisfactory result.
- **Remediation**: corrective workflow work scheduled beyond the triggering Unit to address a finding before downstream completion or progression.
- **Needs Attention**: a finding that requires human review before progression or completion continues.
- **First-visible response latency**: the user-perceived delay from submitting a prompt to seeing the first assistant output. Distinct from total completion time, Unit duration, or tool execution duration.
- **Closeout Boundary Stop**: the rule that a foreground run stops after the first task, slice, or milestone closeout boundary and leaves a durable final closeout surface visible in the live terminal, not merely scrollback or a cleared progress area.
- **Closeout Consistency Gate**: the preventive rule that finalization, merge, and all-complete stop paths require canonical DB state to prove the closeout is complete before they proceed. Distinct from State Reconciliation, which detects and repairs drift before dispatch.
- **Dispatch decision**: selection of the next Unit plus rationale and preconditions.
- **Recovery decision**: retry/escalate/abort choice after runtime failure.
- **Runtime persistence**: lock state, transition journal, and any persisted execution state required for safe resume.
- **DB snapshot persistence**: crash-safe persistence of a full SQLite image exported from `sql.js`, written as a same-directory temporary file and atomically renamed over the live database path.
- **Worktree Lifecycle**: creation, entry, teardown, and merge of an auto-mode worktree, including `s.basePath` mutation, `process.chdir` discipline, milestone lease coordination, and guarded milestone-merge preflight/postflight stash ordering.
- **Worktree State Projection**: flow of projection files from the project root to the auto-worktree. The project database is the authority; no file flows from the worktree to the project root.
- **Project trust**: the user's one answer per project folder that decides whether GSD uses the project's own files and runs its commands. A yes is saved, for one run, for the check commands only, or given by GSD itself to a new, empty folder. MCP approvals are separate: a yes for the project approves no server, and an HTTP server from the user's own `mcp.json` needs no approval. Distinct from Consent, which authorizes a single action. See [ADR-052](docs/dev/ADR-052-project-trust.md).
- **Drift**: a state-shape mismatch between DB rows, disk artifacts, and in-memory state that has a known repair. Distinct from a `blocker`, which describes a terminal condition needing human attention or recovery escalation.
- **Drift catalog**: the discriminated union of typed workflow-state repair records and Projection observation records; the State Reconciliation Module handles only the workflow-state subset.
- **Tool Surface Readiness**: the Tool Contract module's runtime face — verification at SDK session init that the live tool surface (registered tools + MCP server statuses) covers the Unit's required workflow tools, aborting before the first model turn when the workflow server is terminal (`failed`/`needs-auth`/`disabled`), absent from the init surface, or still missing required tools (including while `pending`). A `pending` server with every required tool already on the init surface passes through. Stdio MCP probes (`testMcpServerConnection`, background warm) run with `GSD_MCP_PROBE=1` so they never register in or kill the live per-project PID registry entry that Claude Code owns. Complements the static pre-dispatch gate (`getWorkflowTransportSupportError`). See `docs/dev/ADR-036-tool-surface-readiness.md`.
- **`tool-unavailable` (Recovery kind)**: the Recovery Classification failure kind for a tool call that raced the workflow MCP server's registration (`No such tool available` / a Tool Surface Readiness abort). Transient — action `retry` with bounded attempts and its own exit reason; distinct from `tool-schema`/`tool-contract`, which are deterministic stops. The system retries; the model must never improvise a fallback around a missing workflow tool.
- **Workflow Bridge Warm-up**: the stdio MCP server's eager load + shape-check of the executor and write-gate bridges before connecting when workflow tools are enabled. A broken bridge fails the spawn with the actionable error (fail closed) instead of advertising tools that error on first call; a healthy spawn pre-pays the bridge import.

## State layer (markdown fallback removed; Cutover on first open is the default)

The 2026-08 state-DB milestone removed the markdown fallback for state
derivation. It was not a **Cutover** in the glossary sense.

The **Cutover** runs by itself (owner decision 2026-10-04,
`authority-cutover-on-open.ts`). It is the default. The environment variable
`GSD_AUTHORITY_CUTOVER=0` is the opt-out, and it is kept for one release: with
it, an open of a database at Authority Epoch 0 changes nothing and no
production path advances the Authority Epoch. No other value turns the Cutover
off. After the Cutover, database
triggers refuse a hierarchy row with no lifecycle row, and a change of the
legacy status of an adopted hierarchy row outside a Domain Operation
(`db-lifecycle-coverage-schema.ts`). A process that holds a receipt of the
Cutover refuses an older copy of the database file; a new process does not
(ADR-046, step 5). A project that was cut over before those triggers existed
can hold a row with no lifecycle row: its next open adopts the row with
`lifecycle.backfill`, with or without the opt-out, and logs each
legacy status that it changes. After the Cutover no production writer creates
a hierarchy row with no lifecycle row: a Forward Repair adopts each row that
it puts back, in its own Domain Operation, and an unknown legacy status
refuses the repair; the legacy Task completion writer creates no row. At
Authority Epoch 0 that is not true for two writers. A Forward Repair and a
worktree database merge adopt a row only when the adoption keeps its legacy
status. A row whose adoption would change its legacy status, or whose status
is unknown, is written with no lifecycle row. The next automatic Cutover then
stops with nothing changed and names the row: `/gsd db adopt` is the route for
a status change, and a fix of the status is the route for an unknown status
(see below). Authority Epoch 0 is the usual state for a Forward Repair, because
the automatic Cutover waits while the operation head is an Import Application.
An Import Application keeps the legacy status and the lifecycle row of a
hierarchy row aligned, at each Authority Epoch. It adopts each row that it
creates. It also adopts an existing row with no lifecycle row when it changes
the status of that row: the lifecycle status is the status that the source
gives, and open work (`pending`, `in_progress`) becomes `ready`, as for a row
that the import creates. A completion that the source marks is adopted as
completed with no completion evidence (unverified legacy); `lifecycle.backfill`
does not do that. The import does not change the status of an existing row to a
status that disagrees with the lifecycle row of that row. The Import Preview
reports the row (`status-change-contradicts-lifecycle`), and the import applies
nothing until the operator keeps the database row (`--choice`) or fixes the
source. A workflow command is the route for that status change. An existing
row with no lifecycle row whose status the import does not change stays so,
and the next automatic Cutover adopts it or stops as above. A Forward Repair
does not put back the status of an existing row that the Import Application
adopted: the lifecycle row stays, so the status stays with it. This section owns
the contract of the automatic Cutover; other documents point here. The rest of
this section describes an open without the opt-out.

The first open of an existing project database
whose Authority Epoch is 0 writes a verified backup, runs `lifecycle.backfill`,
and advances the Authority Epoch with `cutoverProjectAuthority`. The
precondition is a lifecycle row for every milestone, slice and task, and idle
coordination. A row with an unknown legacy status stops the run with nothing
changed: the open logs the rows as an error and doctor reports
`lifecycle_unmappable_status` (doctor reports it with the opt-out too).
Active coordination defers the run to a later
open. A database that an open creates is cut over by its next open. An import
open (`/gsd recover`, `/gsd migrate`) and `/gsd db restore-backup` do not run
it: the first seals an Import Preview on the current revision and epoch, and
the second replaces the database that it opens. After the Cutover,
`/gsd db restore-backup` refuses a backup from the earlier epoch.

The automatic run at Authority Epoch 0 does not change a legacy status. The backfill adopts a
legacy completion as completed only with completion evidence (see
`lifecycle-backfill-domain-operation.ts`); without evidence it makes the row
open work again, and it cancels open work under a completed or cancelled
parent. When the
preview has such a row, the automatic run stops with nothing changed: the open
logs the rows as an error and doctor reports `lifecycle_missing_shadow`. The
route is the preview of `/gsd db adopt`, then `/gsd db adopt --apply`; the next
open advances the Authority Epoch.

While the operation head is an Import Application, its Restore Window is open
and the automatic run does nothing. The next accepted work closes the window,
and the open after that runs the Cutover.

A file lock beside the database (`gsd.db.lock`) lets one process run the
Cutover at a time. A process that opens the project during the run leaves it
to the lock holder. The cutover operation is bound to Authority Epoch 0, so
the epoch advances once.

After the Cutover, the read interface `db/lifecycle-read.ts` answers from
canonical lifecycle rows and Waivers. The ADR-046 program is not finished.

What shipped:

- `.gsd/gsd.db` decides phase, registry, and progress. These hierarchy reads
  come from the legacy database rows, not from canonical lifecycle rows.
- Markdown files under `.gsd/` are not a fallback when the DB is missing: an
  unavailable DB fails closed.
- Projections written through `markdown-renderer.ts` (ROADMAP, PLAN, SUMMARY,
  and the other Milestone and Slice artifacts) carry the DB state-version
  stamp. STATE.md, DECISIONS.md, and `.planning/` carry no stamp. KNOWLEDGE.md
  is rendered from `memories` rows, but is not a pure projection yet: file rows
  with no database row, and file content the render does not model, are kept in
  the render. Session start never imports the file into the database.
  `/gsd recover` imports the file's Rule, Pattern and Lesson rows through an
  Import Preview, which also lists the content it does not import. Knowledge
  readers read the database, not the file.
- Prompt builders take ROADMAP, CONTEXT, RESEARCH, PLAN and SUMMARY text of a
  Milestone, Slice or Task from the database, not from the projection files.
  A file with no database content is not prompt narrative. The Milestone list of
  a command or a prompt comes from the Milestone rows; a milestone directory
  with no row is not a Milestone. The directories are scanned only for id
  reservation and for doctor and drift checks.
  `docs/dev/state-db-cutover-milestone-decision.md` lists the readers, the
  prompt inputs that are still read from files, and the order of the two
  database sources (the Slice or Task row, then the artifact row).
- A SUMMARY is prompt narrative only while its Slice or Task is done. A
  CONTEXT-DRAFT is a discussion seed only while the Milestone has no saved
  CONTEXT.
- Steer overrides (`/gsd steer`) are `override.*` events of Domain Operations.
  OVERRIDES.md is a one-way render of them: dispatch, prompts and artifact
  verification read only the database. A file block that no database override
  holds (written by an older release, by hand, or committed by a teammate) is
  not active. The render keeps it, doctor reports it as a warning, and
  `/gsd doctor --fix` imports it with an `override.import` Domain Operation. A
  block with an unknown scope is reported and is not imported.
- Captures (`/gsd capture`) are `capture.*` events of Domain Operations.
  CAPTURES.md is rendered from them and is never read as state: triage, the
  stop and backtrack guard, the quick-task check, the web captures panel and
  MCP `gsd_captures` read only the database. It is not a pure projection: the
  render sets the field lines of each database capture's section and keeps
  every other line of the file (free text, a note under a capture). The triage
  agent records a classification with `gsd_capture_resolve`. A quick-task
  capture is executed only when its agent calls `gsd_capture_complete`; the
  host does not mark it before the unit runs. A backtrack directive pauses
  auto-mode and its capture is recorded as executed; no BACKTRACK-TRIGGER.md or
  REGRESSION.md file is written. A file section that no database capture holds
  is not read. The render keeps it as it is, doctor reports it as a warning,
  and `/gsd doctor --fix` imports it with a `capture.import` Domain Operation.
- Backlog items (`/gsd backlog`) are `backlog.*` events of Domain Operations.
  `/gsd backlog promote` runs one `backlog.promote` operation: the queued
  milestone row and the promotion of the item commit together, and the item
  records the milestone id. BACKLOG.md is rendered from the events, but
  is not a pure projection: the render sets each database item's header line
  and keeps every other line of the file (notes under an item, free text). A
  ticked checkbox in the file promotes nothing. An item line that no database
  item holds is not listed and cannot be promoted; doctor reports it and
  `/gsd doctor --fix` imports it with a `backlog.import` Domain Operation.

- A custom workflow run (`/gsd workflow run`) is `custom_workflow_runs` and
  `custom_workflow_steps` rows written by `custom_workflow.*` Domain
  Operations. `GRAPH.yaml`, `DEFINITION.yaml` and `PARAMS.json` in the run
  directory are one-way renders: the engine writes them again after each step
  and never reads them for a run that has rows. Each verification of a step is
  an evidence row, and a step completes only from a row that passed or carries
  a waiver rationale. A `human-review` or `prompt-verify` step pauses the run
  until `/gsd workflow approve <name>/<timestamp> <step>` records the decision
  of the operator as such a row. A step that auto-mode runs is claimed as a
  `unit_dispatches` row with the unit id `<name>/<timestamp>/<stepId>`: a second
  session cannot run it, and takes it over only when the worker that claimed
  it is dead, stopped or crashed. The verification retry count of a step is on
  its step row, written by a `custom_workflow.step.retry` Domain Operation. A
  run directory from an older release has no rows: the engine imports it to
  rows before its first read, and an import that is refused (an unknown step
  status) fails loud and writes nothing. `/gsd workflow list` shows such a
  directory as not imported.

The frozen projection format, stamp, and reader contract live in
[`docs/dev/state-db-cutover-projection-contract.md`](docs/dev/state-db-cutover-projection-contract.md).
External readers should treat that document as the reference, not on-disk
markdown as authority.

Downgrade recovery uses the explicit backup-restore command:
`/gsd db restore-backup`.

Decision D012 (2026-10-02) supersedes D005 for canonical lifecycle *read*
authority. The owner confirmed it on 2026-10-02. Its project-database row is
not written yet, so D012 is a provisional ID and that row is pending. The read cutover is
implemented in the read interface `db/lifecycle-read.ts` only: it answers from
canonical lifecycle rows and Waivers when the Authority Epoch of the Project
is above 0, and from legacy rows at epoch 0. The epoch advances on the first
open of an existing database (see above), so public status responses,
dispatch, and dependency decisions read canonical rows after that open, and
legacy rows before it or with the opt-out (`GSD_AUTHORITY_CUTOVER=0`).
`gate:lifecycle-shadow-no-cutover` pins
both epochs. Since 2026-10-04 the dispatch, eligibility, queue, closeout,
recovery, post-unit and verification sites, the preconditions of the planning
and completion commands, the discard operation, the hook retry of a Task, the
stale-branch cleanup, the parallel merge order, the drift checks that block
dispatch, the default doctor scope, the doctor checks that decide from a
status and the prompt builders that choose prompt content read through the
interface. These sites still read legacy rows directly: three legacy-only
paths that are deleted with the legacy path (the write guard of a staged Task
completion, the escalations from before the database stored them, and the
legacy Milestone reopen). The checks that
compare a projection file with the rows that its renderer reads (ROADMAP
drift, stale render, the checkbox and missing-ROADMAP checks of doctor) read
legacy rows, as the renderers do. They run in the Projection Worker or in
doctor, they do not block dispatch, and they move to the lifecycle rows with
the renderers. The sites that only render or display a status stay on legacy
rows. No decision site reads legacy rows any more: the unrouted
decision-site list of the decision document is empty, and the automatic
Cutover is the default. The read cutover must not be declared complete while
a decision site still reads legacy rows, and the automatic Cutover must not
become the default before that.
The decision document names each site of the groups.
The decision, the
Compatibility Window start (v1.12.0, 2026-08-03), and the open Removal Gates
are recorded in
[`docs/dev/state-db-cutover-milestone-decision.md`](docs/dev/state-db-cutover-milestone-decision.md).

## Current pre-cutover architecture

> [ADR-046](docs/dev/ADR-046-database-authoritative-workflow-lifecycle.md)
> defines the accepted post-cutover direction. Filesystem-state authority has
> cut over (see **State layer** above). The entries below still describe
> runtime modules whose *canonical lifecycle* read surface remains on the
> pre-cutover D005 contract. Future-looking recommendations inherited from
> earlier ADRs are historical and do not override ADR-046.

- **Auto Orchestration module**: the module that owns the pre-dispatch invariant pipeline and lifecycle telemetry. It runs the resource-version guard and pre-dispatch health gate before reconciliation, then gates whether a Unit may dispatch (resource-version guard → pre-dispatch health gate → State Reconciliation → Dispatch decision → Tool Contract → Worktree Safety) and journals lifecycle transitions, but does not execute the Unit or own runtime recovery for Unit-execution failures. The auto-loop runs the Unit and calls Recovery Classification directly when it fails.
- **Dispatch adapter**: adapter behind the Dispatch seam.
- **Recovery adapter**: adapter behind the Recovery seam.
- **Worktree adapter**: adapter behind the Worktree seam.
- **Health adapter**: adapter behind the Health seam.
- **Runtime persistence adapter**: adapter behind the Runtime persistence seam.
- **Notification adapter**: adapter behind the Notification seam.
- **DB snapshot persistence module**: the deep module that owns `sql.js` snapshot write semantics, including temp-file naming, fsync, cleanup, and rename ordering.
- **State Reconciliation module**: module that runs `reconcileBeforeDispatch` before any Dispatch decision or worker spawn. Surfaces terminal blocker messages with structured `ReconciliationBlockerDetail` evidence and machine-actionable `DriftRecord[]`. Owns workflow-state drift detectors and idempotent repairs; Projection observation is intentionally outside pre-dispatch reconciliation. Throws `ReconciliationFailedError` to Recovery Classification on persistent or repair-failed drift. See `docs/dev/ADR-017-state-reconciliation-drift-driven.md`.
- **Projection Worker module**: module that delivers durable Projection Work one row at a time and owns the full rebuild. A kind-to-renderer registry maps each row (projection kind and key) to the files it renders: the file set of the one milestone, slice, or task that the key names, or one root file. Each kind that production code enqueues has a renderer. A row whose milestone is not in the database, or was discarded, is obsolete: it renders no file and settles once with the hash of an empty file set. The worker claims a due row, renders those files at the project root, and settles the row as rendered with the hash of the files it wrote, or records the error with a retry time from the projection retry schedule; when the schedule is used up the row moves to `dead_letter`. A row with no registered renderer is never claimed and stays pending. From a worktree, the worker also renders the worktree copy and keeps a per-root receipt; a failed worktree render is kept in that receipt and retried on the same schedule. Doctor and `/gsd status` show pending, retrying, dead-lettered, and unrendered rows, for the project root and for the worktree copy. A mutation flush wakes the worker. The full rebuild renders the whole tree, then enqueues new work for each dead-lettered row and drains. Doctor repair does the same, and also enqueues the whole file set of each milestone with a missing file. Before each dispatch and spawn, the worker moves a projection file that was changed outside GSD to quarantine, renders the database content again at once, and reports each copy; it holds a changed git-tracked projection in place for a user choice. It then renders again each file that is missing or that differs from the database (`repairProjectionDrift`, the only place that detects projection drift). Projection errors remain visible and retryable without blocking otherwise valid workflow progression.
- **Workflow outbox**: an audit link from each domain event to its destinations. It is not a delivery queue; `workflow_projection_work` is the only projection delivery queue.
- **Worktree Safety module**: module that validates project root, worktree registration, lease ownership, and git health before a source-writing Unit runs.
- **Worktree Lifecycle module**: module that owns worktree create/enter/teardown/merge verbs, `s.basePath` mutation, `process.chdir` discipline, and guarded milestone-merge preflight/postflight stash ordering. Sole owner of these mutations across single-loop and parallel callers.
- **Worktree State Projection module**: module that owns the direction-and-rules of state file flow between project root and auto-worktree. Files flow only from the project root to the worktree: root projections are refreshed from the project-root render on worktree entry and after every unit, and milestone files are copied additively. Nothing flows from the worktree to the project root.
- **Worktree Placement module**: module (`worktree-placement.ts`) that owns WHERE a worktree physically lives — the forward direction (project root + name → path). Creation always targets the Canonical Worktree Container; resolution prefers an existing worktree's actual location. The reverse direction (path → project identity) is owned by `worktree-root.ts`'s `findWorktreeSegment`, the single marker-matching seam. See `docs/dev/ADR-031-worktree-placement.md`.
- **Canonical Worktree Container**: `<projectRoot>/.gsd-worktrees/` — a real directory sibling of `.gsd` that never crosses the external-state symlink, so the working copy stays at the project root. Requires its own `.gitignore` entry (a blanket `.gsd` pattern does not cover it).
- **Legacy Worktree Container**: `<projectRoot>/.gsd/worktrees/` — the pre-ADR-031 location, which crosses the `.gsd → ~/.gsd/projects/<hash>/` symlink and materialises worktrees in the home directory. Stays recognized for in-flight worktrees: scans, containment, and safety checks accept both containers; new worktrees are never created here.
- **External State Layout**: the shipped `.gsd → ~/.gsd/projects/<hash>/` symlink arrangement managed by `repo-identity.ts` (ADR-002's closure note said it didn't exist; ADR-031 amends the record). Env contracts: `GSD_PROJECT_ROOT` (worker-process root override), `GSD_STATE_DIR` (overrides `~/.gsd` as the external-state parent).
- **Workflow Event Ledger module**: module (`workflow-event-ledger.ts`) that owns workflow progress event storage and path selection. Appends from a Canonical Worktree Container resolve to the project-root ledger (`<projectRoot>/.gsd/event-log.jsonl`) so progress evidence survives hidden worktree teardown; legacy worktree-local shards remain readable for reconciliation and conflict resolution.
- **Workflow Event Vocabulary module**: module (`workflow-event-vocabulary.ts`) that owns workflow event command normalization and event-to-entity identity. Replay, conflict detection, and tests share this vocabulary instead of each switch normalizing hyphen/underscore aliases independently.
- **Audit Plane**: the unified audit surface made of append-only JSONL evidence plus indexed SQLite projections. Workflow journal events, UOK audit events, metrics, workflow logger events, and Workflow Event Ledger appends are projected into this plane when unified audit is enabled.
- **Recovery Classification module**: module that maps provider, tool, policy, git, worktree, runtime, and reconciliation-drift failures to a Recovery decision.
- **Tool Contract module**: module that keeps Unit prompts, tool schemas, tool policy, source-observation invariants, and pre-dispatch validation aligned.
- **Task Output Contract**: the concrete files a planned Task promises to create or overwrite. Distinct from task inputs, verification commands, and human-readable success outcomes.
- **Task Input**: a source-tree file a planned Task reads at execution time. Task Inputs are source files only — `.gsd/` planning artifacts (CONTEXT, ROADMAP, PLAN, SUMMARY) are never Task Inputs, in any path form. They are projections of DB state; the framework delivers their content to executors as composed, preloaded context, never as a file path to re-read.
- **Observation Budgeting**: context-management policy for what prior tool observations remain available to a Provider on later turns. Distinct from Display Truncation: Observation Budgeting changes model-visible context, while Display Truncation changes only the user-visible terminal surface.
- **Display Truncation**: rendering policy that hides or collapses tool output in the terminal without changing the underlying tool result available to the session.
- **File Observation**: a durable record that a source file was observed, including enough identity and coverage metadata to let a Unit reason from the file without repeatedly reconstructing it from line windows.
- **Whole-File Observation**: a File Observation whose source file is small enough to be retained as complete source context for the active Unit. The initial threshold is the read-tool cap: at most 50KB and at most 2000 lines. A narrow read of an under-threshold file auto-upgrades the File Observation to whole-file coverage in the background while preserving the requested tool result shape. After the Unit closes, the observation may degrade to metadata or summary for downstream Units.
- **Source-observation set**: the files whose observations are protected from lossy Observation Budgeting for the active Unit. Files enter the set when declared by the Unit plan or when successfully read under the Whole-File Observation threshold. For `execute-task`, plan-declared files means `task.files` plus concrete filesystem-looking entries from `task.inputs`, not `expectedOutput`. Plan-declared files are preloaded as Whole-File Observations before the Unit's first Provider turn when they fit the threshold; later read calls can add discovered files.
- **Source Context Block**: provider-payload context generated from the active Unit's Source-observation set. It is attached deliberately during Provider request assembly instead of relying on historical read-tool results to survive Observation Budgeting unchanged. Files that cannot become Whole-File Observations are represented with explicit unavailable statuses, such as missing, binary/image, over-threshold, glob, directory, or unresolved selector, unless existing pre-execution validation already blocks the Unit.
- **Provider**: a model execution path inside the Pi/GSD agent loop, selected for a session or Unit and subject to GSD's tool and capability contracts.
- **Claude Code Runtime**: the user-installed local `claude` executable/runtime that GSD delegates to when the `claude-code` Provider is active. Distinct from a Provider and from GSD's own process.
- **Claude Code Runtime Floor**: the minimum Claude Code Runtime version a GSD release is validated against. It is a compatibility floor, not a latest-version target.
- **External MCP Client**: an AI client outside the Pi/GSD agent loop that connects to project MCP servers and owns discovery, startup, and presentation of those servers.
- **Browser Automation Contract**: the GSD capability contract for real browser inspection, interaction, assertions, screenshots, and runtime evidence. The contract is distinct from the transport that exposes it. Declared in code by the **Browser Automation Contract module** (`shared/browser-contract.ts`) — the single source of the canonical `browser_*` tool vocabulary; run-uat presentation, the managed engine adapter, UAT policy predicates, and the browser-evidence regexes are derived views.
- **Browser Automation Engine**: the runtime implementation that satisfies the Browser Automation Contract for Pi/GSD Providers.
- **Browser Engine Resolution**: the runtime decision (`browser-tools/engine/selection.ts`) of which Browser Automation Engine serves the canonical `browser_*` tools, returned as a typed record (engine, source, reason). Explicit `GSD_BROWSER_ENGINE` wins verbatim; otherwise browser-facing projects prefer managed gsd-browser when the availability probe proves a CLI exists, verified by a session-start daemon connect that falls back to legacy Playwright with a recorded reason. The verified outcome is committed back into the resolution record (`commitBrowserEngineResolution`), so ambient readers — UAT guidance, re-warm-up, later sessions — see the engine actually registered, not the prediction. Non-browser-facing projects keep legacy Playwright. See `docs/dev/ADR-037-browser-engine-proven-resolution.md`.
- **DriftRecord**: typed, machine-actionable signal of a single drift instance. Discriminated union over drift kinds; carries the identifiers (e.g., milestone id, slice id) the matching repair needs.
- **Single Writer**: the only code permitted to issue write SQL (`INSERT`/`UPDATE`/`DELETE`/`REPLACE`) and raw transaction control against `.gsd/gsd.db`. Enforced structurally by `tests/single-writer-invariant.test.ts`. Historically one file (`gsd-db.ts`); the decision in force re-scopes it from a file to a directory layer (`db/writers/`). `unit-ownership.ts` is intentionally outside the invariant (separate `unit-claims.db`).
- **Single Writer Layer**: the `db/writers/` directory whose files collectively hold every write-SQL statement against the engine DB. The structural invariant is enforced on this directory, not on a single filename. Each file is one cohesive write subsystem (`cascades.ts`, `import-restore.ts`, `memory.ts`, `reconcile.ts`, `status.ts`); `status.ts` holds the `applyStatusTransition` chokepoint.
- **Query Module**: the read-only seam (`db/queries.ts`) holding the `SELECT`-only functions. Separate from the Single Writer so read-only callers (forensics, dashboard, doctor) depend on a read seam, not the write surface. Reads through the shared engine handle; it never opens its own connection and contains no write SQL.
- **Domain Write Operation**: an atomic, intent-named write exported by the Single Writer that owns its own `transaction()` and mutates the related rows of one logical change in a single commit (e.g. `reopenMilestoneCascade`). Distinct from a write primitive (a single-row `insert`/`update`/`delete` wrapper). Callers state intent once instead of hand-rolling the transaction-plus-cascade; the atomicity rule lives in one place. The operation owns DB-row atomicity only — markdown re-projection, validation, and messaging remain in callers / `db-writer.ts`, per the projection-only invariant.
- **Hierarchy Status Cascade**: the recurring Domain Write Operation shape that transitions a milestone/slice/task subtree's status under one transaction (reopen, skip, complete, reset). Today re-derived independently in four callers and missing or mis-ordered in several others; the decision in force gives it a single home in the Single Writer Layer.
- **Drift repair**: idempotent function that resolves one workflow-state `DriftRecord`. Repairs are owned by the State Reconciliation Module's `drift/` folder; Projection observation records are consumed by the Projection Worker instead. Owning modules retain raw primitives (DB writes, file IO) but not the detection-and-repair composition.
- **Reconciliation pass**: one cycle of derive → detect drift → apply repairs → re-derive, performed by `reconcileBeforeDispatch`. Capped at 2 passes per call; loops only when the prior pass fully succeeded but new drift surfaces in the re-derive.
- **Phase Transition Invariant**: the rule that `advance()` asserts each derived Phase change is a legal edge in `STATE_TRANSITION_MATRIX` before recording a Dispatch decision. The matrix is an assertion, not a decision-maker — `deriveState` chooses the next Phase; the invariant only rejects illegal derived edges (e.g. `executing → complete` skipping validation). Edge-keyed (`isLegalEdge(from, to)`), evaluated on the reconciled snapshot *after* State Reconciliation, with `from` carried in-memory as the prior advance's derived Phase (reset on pause/stop, skipped when null). Self-edges (`from === to`) are trivially legal. An illegal edge that survives reconciliation is not repairable drift; the guard hands a typed failure to Recovery Classification as kind `illegal-transition`. Distinct from State Reconciliation, which repairs drift, and from Dispatch, which selects the next Unit.
- **`illegal-transition` (Recovery kind)**: the Recovery Classification failure kind for a derived Phase edge the Phase Transition Invariant rejected after reconciliation. Sits in the same taxonomy as `reconciliation-drift`; Recovery Classification owns the retry/escalate/abort decision, not the guard.
- **Status Transition Core**: the single `applyStatusTransition` chokepoint in `db/writers/status.ts` that every row-level status write funnels through. Owns the closed→open guard (generalized from milestone-only to task/slice/milestone), the completion-timestamp invariant, derived-cache invalidation, and the transition journal entry. The public `updateTaskStatus`/`updateSliceStatus`/`updateMilestoneStatus` functions are thin entity-typed faces in `gsd-db.ts` that delegate to it — they retain their signatures so existing callers gain the policy without churn. Operates at row altitude; distinct from the Phase Transition Invariant, which operates at Phase altitude.
- **Status vocabulary (`type Status`)**: the canonical typed set of entity statuses the domain speaks (e.g. `pending`, `in_progress`, `complete`, `skipped`, `blocked`, `active`, `parked`, `deferred`). The single source from which the closed-status predicates and the SQL terminal-status fragment are derived, replacing the prior ≥4 independent definitions. The DB column stays free-form `string` so legacy/imported values still load; the typed vocabulary governs the in-memory domain.
- **Status normalization (`toStatus`)**: the single parse seam `toStatus(raw: string): Status` where free-form DB strings enter the typed domain. Maps aliases to canonical (`done`/`closed` → `complete`, `planned` → `pending`) and quarantines unknown values rather than forcing a data migration. The Status Transition Core writes canonical, so the store converges to canonical over time without violating the DB-is-source-of-truth drift invariant.
- **Unit Closeout module**: the module (`unit-closeout.ts`) that owns the durable completion pipeline for a Unit behind one interface, `closeUnit(request)`. It keeps no result cache — re-entrancy is naturally safe because a re-fire commits an already-clean tree (`nothing-to-commit`) and notifications carry their own dedup window. Dispatch, retry policy, and Recovery decisions stay outside; `closeUnit` reports typed results and stays general over all boundaries. Today it carries the Interactive Closeout adapter's durable git subset; re-seating the auto pipeline behind it is the recorded next step. See `docs/dev/ADR-032-unit-closeout-seam.md`.
- **Auto Closeout adapter** (pending): the adapter at the Unit Closeout seam for the auto loop — the existing `postUnitPreVerification`/`postUnitPostVerification`/finalize choreography re-housed behind `closeUnit`. Not yet re-seated; see ADR-032 "Implementation status" for the routing constraint that shapes it.
- **Interactive Closeout adapter**: the adapter at the Unit Closeout seam for non-auto sessions. Attaches at the host's `tool_result` observation hook on the milestone closeout tool (`gsd_complete_milestone`) only, is a no-op while `isAutoActive()`, and runs the durable git subset (commit + Closeout Git Verdict). Scoped to milestone boundaries so task/slice completions never sweep a developer's unrelated working-tree changes. Exists so interactive completion stops silently bypassing `git.isolation`.
- **Closeout Git Verdict**: the typed record of what git state a closeout found and did (`committed`, `nothing-to-commit`, `milestone-branch`, `isolation-bypassed`, `commit-failed`). `isolation-bypassed` — a milestone boundary closed outside a milestone worktree/branch under non-`none` isolation — commits where the work sits and surfaces a Needs Attention notice instead of completing silently.
- **Unit Registry**: the single declarative table (`unit-registry.ts`) mapping each Unit type to its **Unit Descriptor**. The source from which `KNOWN_UNIT_TYPES`/`UnitType`, the tool contracts, the scope-class Sets, direct one-template prompt associations (`promptTemplate`), verified conditional prompt-template sets (`promptTemplates`), and the unit→phase chain are derived. Prompt composition and runtime selection conditions still live in `auto-prompts.ts`. Preserves the pre-registry asymmetries explicitly: `discuss-slice`/`execute-task-simple` are `kind: "variant"` (contracts and scope Sets, but excluded from `KNOWN_UNIT_TYPES`); `triage-captures`/`quick-task` carry `toolContract: null` and `phaseChain: null`. See `docs/dev/ADR-033-unit-type-registry.md`.
- **Unit Descriptor**: one Unit type's declaration — kind (primary/variant), scope class (`execute-task` / `section-close` / `standard`), Phase routing chain, direct prompt-template id or verified conditional template set when known, and tool surface contract. Prompt *composition* and runtime template selection logic stay in `auto-prompts.ts`; the descriptor declares verified associations only.
- **Publication module**: the module (`publication.ts`) that owns pushing a merged milestone and opening a draft PR (`auto_push`/`auto_pr`) behind `publishMilestone(request)`. Distinct from the merge verb: merge is a Worktree Lifecycle concern; publication needs only the resulting commit, a remote, and preferences. Publication failure is non-fatal to a completed local merge. See `docs/dev/ADR-034-milestone-merge-publication-split.md`.

- **Auto-mode Liveness Backstop**: the DB-persisted, interleaving-blind adjudicator for non-advancing auto-mode outcomes. It trips on the second identical guard/target/input hash, refuses re-entry until explicit `--resume-wedge` acknowledgment, and never repairs workflow state itself. It supersedes the deleted Dispatch History module and Rule 1 detector; see `docs/dev/ADR-047-auto-mode-liveness-backstop.md`.
- **Consent Question**: a question put to the user whose lifecycle (classification → pause gating → answer validation → cancellation) is owned by the Consent Question module (`consent-question.ts`). Kinds: `gate | consent | decision | informational`; **fail policy is a property of the kind** (informational is the only fail-open kind). Empty/missing `selected` on any fail-closed kind evaluates to `waiting` — never `answered` (#528). Pause promotion is classification-based, not unit-type-allowlist-based (#682). Gate kinds delegate structural validation to the consent-verdict leaf (`consent-verdict.ts`), the single verdict engine shared with the write gate. See `docs/dev/ADR-039-consent-question-module.md`.
- **Write-Gate State Adapter**: the seam (`WriteGateStateAdapter`) over write-gate state's two writers, the extension host and the workflow MCP child. Write-gate state is rows of the project database (`write_gate_state`); both processes read them through one reader (`loadWriteGateSnapshot`) and change them in one write transaction. The adapters differ only in `setPending`: the host does not arm a verified gate (verified wins over pending), the child arms and revokes the verification; the child adapter is selected via the child-spawn env. Rows carry a `writer` provenance tag (diagnostic only); deferred approval gates are keyed per basePath in the host. A verified gate survives a restart and a resumed session. See `docs/dev/ADR-040-write-gate-two-adapter-seam.md` and `docs/db-map.md`.
- **Engine Hook Contract**: the typed declaration (`engine-hook-contract.ts`) of which tool lifecycle hooks fire on every engine (`tool_execution_start/end` — universal) versus native-only (`tool_call`/`tool_result` — skipped by the external engine's `externalResult` short-circuit). Also the normalizer seam: `canonicalToolName` (MCP prefix strip) vs `canonicalWorkflowToolName` (strip + workflow alias resolution). Cross-engine enforcement must ride universal hooks. See `docs/dev/ADR-041-engine-hook-contract.md`.
- **Agent Turn**: one full agent response cycle — from the user's prompt through every tool round until `agent_end`. Distinct from a single tool round (one batch of tool calls and results) and from a multi-turn user task that spans several Agent Turns. The Tool Call Loop Guard's per-tool counters reset at Agent Turn boundaries.
- **Tool Call Loop Guard**: native-engine protection against runaway tool repetition within one Agent Turn. Two checks block calls before execution and return an error to the model. One checks a streak of identical arguments for the same tool and the other caps calls per tool name. A third check in auto mode pauses on the third assistant response refused for the same forbidden tool or missing workflow tool since the last progress. Successful edits and shell commands reset the count. Reads do not. A forbidden tool is a `deterministic-policy` stop. A missing workflow tool keeps the `tool-unavailable` retry classification. The pause aborts the current turn and waits for the user to resume.
- **Inherently Repeatable Tool**: a core session tool the loop guard treats as legitimately multi-called within one Agent Turn (e.g. read, bash, grep) and therefore assigns a higher per-tool cap than one-shot workflow tools. Distinct from tools that should fire at most a few times per turn (e.g. capture_thought, gsd_complete_milestone).
- **Diff-First Review Context**: the invariant for **source-code** review workflows (`/gsd code-review`, post-unit `code-review` hooks, thermos, grilling) — assemble context from `git diff` and a changed-file list first, then use `read` only for gaps the diff cannot answer, staying within the Tool Call Loop Guard's per-tool caps. Distinct from **Forwarded Validation Evidence** (`validate-milestone`), which is preload-first for `.gsd` planning artifacts, not git diff. Distinct from auto-mode **Source Context Block** preloading before `execute-task`.
- **Loop-Guard Block Response**: in auto mode, stop tool calls for this turn and return control to recovery. In an interactive session, a block on a built-in read or query exempt from the per-tool cap tells the model to use the last result and leaves other tools available. Only `gsd_project_snapshot` and `gsd_milestone_status` refresh the session read and can prompt a retry of a save rejected for a stale view. For other blocks, stop tool calls for this turn and answer in text.

- **Dirty Projection Scope** (proposed): the `(milestoneId, sliceId?, taskId?)` scope a write marks as needing re-projection, recorded as part of the write itself. Paired with the **Projection Flush seam** — `flushProjections(basePath)` at pipeline exits — replacing the call-`render*`-after-every-mutation convention. Proposed, not in force; see `docs/dev/ADR-035-projection-dirty-scope.md` for the adoption trigger.

## Current decision in force

- Auto-mode architecture should deepen around a single Auto Orchestration module with interface:
  - `start(sessionContext)`
  - `advance()`
  - `resume()`
  - `stop(reason)`
  - `getStatus()`

See `docs/dev/ADR-014-auto-orchestration-deep-module.md`.

- Runtime invariants should deepen into four first-class modules: State Reconciliation, Worktree Safety, Recovery Classification, and Tool Contract.

See `docs/dev/ADR-015-runtime-invariant-modules.md`.

- Auto Orchestration `advance()` should call invariant modules explicitly in sequence rather than hiding the pre-dispatch pipeline inside the Dispatch adapter:
  - State Reconciliation
  - Dispatch decision
  - Tool Contract
  - Worktree Safety
  - Runtime persistence/journal

Dispatch remains responsible for selecting the next Unit from reconciled state. It should not own DB/disk repair, tool-policy compilation, or worktree root preparation.

- Worktree Safety should fail closed for source-writing Units under worktree isolation. A Unit whose Tool Contract permits writes outside `.gsd/**` must run in a proven milestone worktree root; it must not silently degrade to project-root source writes when the worktree is missing, empty, unregistered, on the wrong branch, or no longer lease-owned. Planning-only Units may continue to write `.gsd/**` artifacts at the project root.

- State Reconciliation should be drift-driven. The Module surfaces terminal `blockers: string[]` and machine-actionable `DriftRecord[]`. Each pre-dispatch and pre-spawn site calls `reconcileBeforeDispatch` (strict closure). Drift catalog includes merge-state, stale-worker, unregistered-milestone, and the artifact-db kinds. Projection drift (stale-render, roadmap-missing, roadmap-divergence) is not in the catalog: the Projection Worker detects and repairs it and it never blocks. Repairs are idempotent. Re-derive is capped at 2 passes (loops only on cascading-drift success path). Persistent or repair-failed drift throws `ReconciliationFailedError` to Recovery Classification (kind `reconciliation-drift`).

  See `docs/dev/ADR-017-state-reconciliation-drift-driven.md`.

- Thinking level should be configurable per Phase alongside the existing per-Phase model selection, resolved as a `(model, thinking)` pair across a hybrid config (`models.<phase>.thinking` and a separate `thinking:` block). The eight main-loop Phases apply it via `setThinkingLevel` at dispatch; the `subagent` Phase applies it via prompt injection + the subagent tool's `--thinking` subprocess flag (#508). The `execute-task` Thinking Floor protects only the session/default path; explicit config punches through. Unsupported levels are capability-clamped at dispatch, never sent to the provider.

  See `docs/dev/ADR-026-per-phase-thinking-level.md`.

- Active Units should retain source files through Source Context Blocks generated from File Observations, not by relying on old `read` tool results to survive Observation Budgeting. Tool Contract owns the source-observation invariant; Provider request assembly injects the active Unit's protected Source Context Block.

  See `docs/dev/ADR-027-source-observation-context-block.md`.

- The Single Writer should be a directory layer, not a single file. `gsd-db.ts` (1,441 lines, 66 exports) exploded into:
  - `db/engine.ts` — shared connection/handle state, transaction primitives (`transaction`, `readTransaction`), schema/migration control. The keystone every writer and the Query Module imports.
  - `db/writers/*.ts` — one cohesive write subsystem per file (`cascades.ts`, `import-restore.ts`, `memory.ts`, `reconcile.ts`, `status.ts`). Collectively the **Single Writer Layer**. `status.ts` owns the `applyStatusTransition` chokepoint.
  - `db/queries.ts` — the read-only **Query Module** (~45 `SELECT` functions), reading through the shared engine handle.
  - `gsd-db.ts` stays as the **barrel** re-exporting everything, so existing `from "../gsd-db.js"` imports are unchanged.

  The structural invariant (`tests/single-writer-invariant.test.ts`) re-scopes from a basename allowlist to: write SQL may appear only under `db/writers/`; `db/queries.ts` must contain no write SQL.

- The Single Writer should expose **Domain Write Operations** for multi-row changes, keeping single-row primitives public (hybrid). The **Hierarchy Status Cascade** family lives in `db/writers/cascades.ts`, each operation owning its own `transaction()`. Operations own DB-row atomicity only; projection/validation/messaging stay in callers.

  **Update (DB cutover).** `reopenSliceCascade`, `skipSliceCascade` and `resetSliceCascade` are deleted: their callers moved to Domain Operations and nothing called them. `md-importer` is now a test helper (`tests/helpers/md-importer.ts`). The notes below are the history.

  **Verified status (2026-06-09).** A first-pass exploratory catalog flagged several callers as non-atomic; direct inspection corrected most of them:
  - `resetSliceCascade` — **landed**. `undo`'s reset-slice was genuinely non-atomic (a per-task `updateTaskStatus` loop + a separate `updateSliceStatus`, each auto-committing); it now calls the atomic op.
  - `replan-slice`, `reassess-roadmap`, and `milestone-planning-persistence` now run through the authoritative Domain Operation boundary. Their legacy hierarchy writes, durable lifecycle adoption/transitions, event/outbox rows, Projection Work, and authority revision commit atomically; omitted adopted work is cancelled rather than deleted.
  - `state-reconciliation/drift/completion` `repairMissingCompletionTimestamp` — **single write per call** (mutually-exclusive milestone/slice/task branches), not a sequence. No fix needed.
  - `auto-recovery` `writeBlockerPlaceholder` — **deliberately best-effort** (each write independently try/caught during context-exhaustion recovery); must NOT become all-or-nothing. **Update (DB cutover).** The recovery gate row is the recorded block: the function returns null when that row is not written, so callers never treat a sidecar file alone as a recorded block.
  - `md-importer` `migrateHierarchyToDb` — genuinely unwrapped, but a one-shot migration whose writes are `INSERT OR IGNORE` / `ON CONFLICT` upserts, so a partial import self-corrects on re-run; a clean wrap is blocked by an interleaved `continue`. Low-priority follow-up.
  - **Locality fold (done).** The four hand-rolled-but-already-atomic cascades — `reopen-milestone`, `reopen-slice`, `skip-slice`, `complete-slice` — each independently re-derived the milestone/slice/task transaction-plus-cascade with guards inside the txn. They now call named ops (`reopenMilestoneCascade`, `reopenSliceCascade`, `skipSliceCascade`, `completeSliceCascade`) in `db/writers/cascades.ts`. Because their guards must stay inside the transaction, each op returns a **discriminated outcome** (structural guards in the writer; the caller maps the blocked reason to its verbatim user message). The cascade rule has one home; the four tools keep only projection/file-cleanup/event/cache logic.
  - **Open follow-ups:** (1) the `md-importer` per-milestone wrap (low priority, self-correcting); (2) `completeSliceCascade` reuses the complex `insertMilestone`/`insertSlice` primitives via a documented back-edge import from `gsd-db.ts` (hoisted bindings, runtime-only) — it dissolves when those hierarchy write primitives move into `db/writers/hierarchy.ts` (a further candidate-2 split not yet done).

  Takeaway: the `transaction()` discipline is used correctly almost everywhere; candidate 1's value is primarily **locality** (deduping the cascade rule into one home), with one real atomicity bug (now fixed).

- The state machine should be enforced at **two altitudes sharing one typed vocabulary**, with the Phase matrix as an assertion rather than a decision-maker:
  - **Phase altitude** — `advance()` runs the **Phase Transition Invariant**: `isLegalEdge(lastDerivedPhase, reconciledPhase)` is checked after State Reconciliation; `lastDerivedPhase` is in-memory (reset on start/resume/stop, skipped when null); self-edges are legal; the `illegal-transition` Recovery kind exists for enforcement. `deriveState` still chooses the Phase. **Ships in advisory mode (telemetry only)** because the matrix is a sparse hardening spec, not yet a validated legal-edge graph; enforcing would false-positive on real edges. Enforcement is a one-line flip once the matrix is expanded. See ADR-030 "Implementation status".
  - **Row altitude** — the **Status Transition Core** (`db/writers/status.ts`, `applyStatusTransition`) is the single chokepoint for status writes. The three `update*Status` functions become thin faces delegating to it; zero call-site churn. **Shipped behavior-neutral this pass:** the milestone closed→open guard is centralized here, but generalizing it to task/slice, write-normalization via `toStatus`, and the transition journal / cache-invalidation responsibilities are deferred (each behavior-sensitive). See ADR-030 "Implementation status".
  - **Vocabulary** — a canonical `type Status` plus `toStatus(raw): Status` (normalize-on-read, alias-mapping, quarantine unknowns) is the single source for the closed-status predicates and `TERMINAL_STATUS_SQL`; the DB column stays free-form and converges to canonical over time (no forced migration). First read-side SQL adoption has landed in the Query Module's active-row and task-count reads, so `closed`/`skipped` aliases no longer drift from `isClosedStatus` there.

  See `docs/dev/ADR-030-two-altitude-state-machine.md`.

- Foreground `/gsd next` and `/gsd auto` runs follow **Closeout Boundary Stop**: after the first durable task, slice, or milestone closeout boundary, the foreground terminal preserves the closeout transcript as the final visible surface instead of replacing it with a terminal roll-up widget. Headless runs may still emit durable terminal completion notifications/widgets for automation.

- Tool availability is enforced at **two altitudes**: the static pre-dispatch gate (launch-config discoverability, name membership) stays at dispatch sites, and **Tool Surface Readiness** verifies the live surface at SDK init before the first model turn. The startup race classifies as the transient `tool-unavailable` Recovery kind (bounded retry), the MCP server fails closed on a broken configured or discovered bridge (Workflow Bridge Warm-up), and per-Unit tool name lists are typed against the `CanonicalWorkflowToolName` literal union so drift fails typecheck. The fold of the four static-gate call sites into one helper is deferred.

  See `docs/dev/ADR-036-tool-surface-readiness.md`.

- Worktree placement deepens behind the **Worktree Placement module**: new worktrees are created at the Canonical Worktree Container (`<projectRoot>/.gsd-worktrees/<MID>`), the Legacy Worktree Container stays recognized for in-flight worktrees, and `findWorktreeSegment` (worktree-root.ts) is the only marker-matching implementation — new layouts are taught in exactly two places (placement forward, worktree-root reverse). ADR-002's "no external state directory exists" closure is amended: the External State Layout shipped.

  See `docs/dev/ADR-031-worktree-placement.md`.

- Unit completion should deepen behind the **Unit Closeout module** with two adapters: the Interactive Closeout adapter (shipped — host-side tool-observation trigger, no-op under `isAutoActive()`, fail-closed via the Closeout Git Verdict) and the Auto Closeout adapter (pending — the existing pipeline re-housed behind `closeUnit`, behaviour-neutral). Motivating failure: an interactive session under `git.isolation: worktree` completed a milestone with all source files untracked and no merge (2026-06-10).

  See `docs/dev/ADR-032-unit-closeout-seam.md`.

- "What a Unit type is" should be declared once, in the **Unit Registry**. The parallel tables (`KNOWN_UNIT_TYPES`, `UNIT_TOOL_CONTRACTS`, the scope Sets in `auto-unit-tool-scope.ts`, verified prompt-template associations, and the unit→phase switch in `preferences-models.ts`) become derived views with stable import paths (the `gsd-db.ts` barrel discipline). Parity is pinned by one table-driven registry test. The Tool Contract module (ADR-015) compiles from the registry. Remaining steps: fold `UNIT_MANIFESTS` data into descriptor rows (already type-enforced against the registry's `UnitType`) and migrate additional conditional/composite prompt-template associations only after their builder choices are verified.

  See `docs/dev/ADR-033-unit-type-registry.md`.

- The merge verb's full contract moves into Worktree Lifecycle. Publication is already split out, guarded milestone-merge preflight/postflight stash ordering now enters through the `exitMilestone(..., { merge: true, guardedMerge })` interface, and production wiring constructs the merge runner through the **Milestone Merge Transaction module**. The remaining step is relocating the merge core out of `auto-worktree.ts`. Push and PR creation stay in the **Publication module**, called after a successful milestone merge.

  See `docs/dev/ADR-034-milestone-merge-publication-split.md`.

- The Browser Automation Contract is declared once, in the **Browser Automation Contract module** (`shared/browser-contract.ts`): the canonical `browser_*` vocabulary, contract-membership/prefix predicates, and the evidence-signal subset. `RUN_UAT_BROWSER_TOOL_NAMES` (unit-registry), the managed adapter's surface, the UAT browser-tool predicate, and the browser-evidence regexes are derived views pinned by `tests/browser-contract.test.ts`. **Browser Engine Resolution** supersedes ADR-024's static legacy default: browser-facing projects prefer managed gsd-browser when the availability probe proves a CLI, verified by a session-start daemon connect with legacy-Playwright fallback and a recorded reason; explicit `GSD_BROWSER_ENGINE` is honored verbatim; non-browser-facing projects keep legacy Playwright.

  See `docs/dev/ADR-037-browser-engine-proven-resolution.md`.

- Auto-mode liveness is governed by `docs/dev/ADR-047-auto-mode-liveness-backstop.md`; it supersedes ADR-038's Dispatch History design.

- Consent questions deepen behind the **Consent Question module**: per-kind fail policy at one policy point (`evaluateAskUserQuestionsRound`), classification-based pause promotion, unified cancellation. `user-input-boundary.ts` is gone; importers use `consent-question.ts` directly. See `docs/dev/ADR-039-consent-question-module.md`.

- Write-gate state goes through the **Write-Gate State Adapter** seam (database rows, one reader for host and child, per-basePath deferred gates). No snapshot file and no file lock: SQLite's write transaction serializes the two writers. See `docs/dev/ADR-040-write-gate-two-adapter-seam.md`.

- Tool-hook guarantees are declared once in the **Engine Hook Contract**; decision reads of markdown projections are banned from dispatch/gate/completion paths (structural test `tests/parsers-legacy-importers.test.ts`; zero-importer / file-absence invariant after T020). Open follow-up from the contract work: nine `tool_call`-only guards have no universal-hook mirror and are silently dead under external engines — see ADR-041's consequences for the list. See `docs/dev/ADR-041-engine-hook-contract.md`.

- **Historical proposal, superseded before adoption:** ADR-035 proposed moving projection-after-write from an 11-site caller convention to Dirty Projection Scope marking at the write seam plus one Projection Flush seam. ADR-046 replaces that process-local design with durable, revision-aware Projection Work stored with the Domain Operation.

  See `docs/dev/ADR-035-projection-dirty-scope.md`.

## Current implementation snapshot (phase 1)

- `auto.ts` now wires a concrete Auto Orchestration module through `createWiredAutoOrchestrationModule(...)`.
- Session state now carries orchestration status via `AutoSession.orchestration`.
- Runtime snapshot exports orchestration telemetry (`orchestrationPhase`, `orchestrationTransitionCount`, `orchestrationLastTransitionAt`).
- Initial adapters are live for Dispatch, Health, and Runtime persistence seams.
- Main auto-loop dispatch is still the existing path; orchestration seam is integrated incrementally for lifecycle and observability.

## Triage synthesis (2026-05-05)

Recent triage showed repeated failures concentrated in orchestration state coherence, worktree hygiene, and tool-surface contracts.

### Common issue families

- **State drift between DB, disk artifacts, and in-memory loop state**
- Stale flags/rows repeatedly re-dispatch units (`is_sketch`, stale worker/lock, stale sequence/dependency rows)
- Disk artifacts exist but DB status lags or never reconciles (`PROJECT.md` milestone registration, completion timestamps, roadmap divergence)
- Recovery helpers exist but are not wired into dispatch/state derivation paths

- **Worktree lifecycle and path-root ambiguity**
- Units dispatch into ghost/invalid worktree roots (`.git` missing, fallback path-only creation, non-worktree git operations)
- Health checks are unit-specific instead of lifecycle-wide, allowing earlier units to write in invalid roots
- Worktree exit/merge decisions rely on brittle artifact signals instead of authoritative branch/commit state

- **Auto-loop recovery policy gaps**
- Deterministic and schema-validation failure modes are misclassified as generic provider failures
- Retry counters and stuck-loop controls are inconsistently keyed or reset across pause/resume boundaries
- Terminal guardrails are bypassed in side branches (e.g., complete-milestone placeholder behavior)

- **Tool contract mismatches**
- Prompt/tool/schema drift causes repeated invalid calls (`gsd_exec` runtime enums, closeout prompts vs policy constraints)
- Tool availability/surface inconsistencies under session boot/registration timing
- Validation happens too late (pre-exec catches issues that planner tools should reject upfront)

- **Provider/platform integration edge cases**
- Windows process/pipe semantics (`EOF`/abort timing) not normalized with POSIX assumptions
- Provider-specific metadata/capabilities not fully surfaced (reasoning support, context budgeting semantics, model override behavior)

- **Telemetry and diagnosis blind spots**
- Exit reasons collapse into `other`, masking repeatable failure classes
- Missing/imbalanced lifecycle events (`iteration-end`, dispatch/settlement gaps) weaken forensics and automated recovery decisions

### Priority review focus areas

- **Dispatch and state derivation invariants**
- Verify every state gate has a deterministic DB+disk reconciliation path before dispatch
- Ensure sketch/refine/plan transitions clear lifecycle flags atomically

- **Recovery and error classification**
- Add explicit classes for tool-schema overload, deterministic policy blocks, stale worker states, and worktree invalidity
- Ensure each class maps to an intentional action (`retry`, `pause with remediation`, `self-heal`, `stop`)

- **Worktree safety envelope**
- Enforce root validity checks for all source-writing unit types, not only `execute-task`
- Fail closed on worktree creation/registration errors; do not spawn workers into unresolved paths

- **Prompt-policy-tool alignment**
- Review every unit prompt against effective tools policy and schema enums
- Remove contradictory instructions (e.g., “fix failures” where policy forbids writes)

- **Migration and reconciliation**
- Add startup and pre-dispatch reconciliation for PROJECT/ROADMAP/DB drift
- Persist completion metadata consistently during recover/import flows

- **Observability completeness**
- Normalize exit reasons with dedicated buckets
- Guarantee dispatch lifecycle event pairs and settlement records for each unit attempt

### Deepening opportunities from triage

#### State Reconciliation module

- Files: `state.ts`, `gsd-db.ts`, `db-writer.ts`, `md-importer.ts`, `auto-recovery.ts`, PROJECT/ROADMAP parsers
- Problem: DB rows, markdown projections, and cached state are reconciled opportunistically. Helpers such as sketch-flag repair exist but are not wired into the state path, so bugs reappear as wrong Dispatch decisions.
- Refactor target: expose one pre-dispatch reconciliation Interface, e.g. `reconcileBeforeDispatch(basePath)`, that refreshes DB reads, repairs known workflow-state drift, returns blocking inconsistencies, and invalidates derived-state caches. Projection observation belongs to the Projection Worker so readable-file drift cannot block otherwise valid work.
- Leverage: Dispatch and recovery callers stop needing to know each artifact-specific repair rule.
- Locality: sketch flags, PROJECT milestone registration, ROADMAP sequence/dependency sync, completion timestamps, and artifact/DB mismatch handling move into one module.
- Test focus: call the Interface with DB+disk fixture states and assert the resulting state changes or blockers.

#### Worktree Safety module

- Files: `worktree-root.ts`, `worktree-safety.ts`, `worktree-placement.ts`, `auto/phases.ts`, `auto-worktree.ts`, `worktree-manager.ts`, parallel and slice-parallel orchestrators, git helpers
- Problem: worktree validity is checked in scattered, unit-specific places. Some paths build a worktree path string without proving it is registered, has `.git`, owns the lease, and matches `GSD_PROJECT_ROOT`.
- Refactor target: expose one Interface for source-writing Units, e.g. `prepareUnitRoot(unitType, unitId)`, that returns a valid root or a typed `worktree-invalid` Recovery decision.
- Leverage: every source-writing Unit receives the same root validation, lease fencing, and failure classification.
- Locality: ghost worktree, missing `.git`, stale worktree, branch/HEAD mismatch, and worktree cleanup logic are reviewed in one module.
- Test focus: invalid root, missing `.git`, stale path-only fallback, branch mismatch, and `GSD_PROJECT_ROOT` cases.

#### Recovery Classification module

- Files: `error-classifier.ts`, `bootstrap/agent-end-recovery.ts`, `auto-post-unit.ts`, `auto-timeout-recovery.ts`, `crash-recovery.ts`, `provider-error-pause.ts`
- Problem: recovery behavior is distributed across provider handlers, post-unit verification, timeout recovery, and crash cleanup. New deterministic failures often fall through as generic provider errors or `other` exit reasons.
- Refactor target: expose one failure taxonomy Interface, e.g. `classifyFailure(input) -> Recovery decision`, with explicit classes for tool schema, deterministic policy, stale worker, worktree invalid, provider quota, network, and verification drift.
- Leverage: callers ask for a Recovery decision instead of re-implementing retry/pause/stop semantics.
- Locality: bounded retries, pause messages, auto-resume behavior, exit reason normalization, and telemetry buckets are changed together.
- Test focus: table-driven classification and action tests covering every known triage failure family.

#### Tool Contract module

- Files: `unit-context-manifest.ts`, prompts under `prompts/`, `bootstrap/write-gate.ts`, `bootstrap/exec-tools.ts`, `workflow-tool-executors.ts`, `pre-execution-checks.ts`, `tools/plan-slice.ts`
- Problem: Unit prompts, tool schemas, and tool policy drift independently. The model can be instructed to do work the policy blocks, or call a schema value the tool rejects. Some validation waits until after planning artifacts are committed.
- Refactor target: compile a Unit Tool Contract before dispatch that includes prompt obligations, allowed tools, schema enum values, validation requirements, closeout tools, and source-observation invariants.
- Leverage: prompt authors and dispatch code get one reviewable contract per Unit type.
- Locality: prompt wording, policy gates, schema descriptions, and planner-time validation stop drifting across files.
- Test focus: prompt/policy/schema parity tests and planner tool validation tests for concrete task inputs.

#### Auto Orchestration adapter depth pass

- Files: `auto/orchestrator.ts`, `auto/contracts.ts`, `auto/phases.ts`, `auto.ts`, `auto-post-unit.ts`
- Problem: ADR-014 introduced adapter seams, but adapter boundaries can become too shallow if Dispatch hides unrelated pre-dispatch invariants. That would make `advance()` look simple while preserving the same cross-cutting state repair, tool-contract, and worktree-safety coupling behind a larger Dispatch adapter.
- Refactor target: keep `advance()` as the explicit lifecycle pipeline owner. It should call State Reconciliation before Dispatch, then call Tool Contract and Worktree Safety checks for the selected Unit before persisting/journaling the transition.
- Leverage: reviewers can inspect orchestration ordering in one place, tests can assert the invariant sequence directly, and each adapter stays deep around one concern.
- Locality: orchestration flow remains in Auto Orchestration; invariant modules own their own policy; Dispatch only selects the next Unit from reconciled state.
- Test focus: contract tests for `advance()` ordering, short-circuit behavior, idempotency for the same reconciled snapshot, and typed failure handoff to Recovery Classification.

### Refactor order

- Start with the **Auto Orchestration adapter depth pass** so `advance()` has an explicit invariant pipeline before individual modules are extracted underneath it.
- Then implement the **State Reconciliation module** and **Worktree Safety module**. They address the highest-cost loops and prevent invalid Dispatch decisions before a model turn is launched.
- Follow with the **Recovery Classification module** to normalize outcomes once invalid runtime states are no longer the dominant source of noise.
- Then add the **Tool Contract module** to prevent prompt/schema/policy drift from creating new recovery cases.

### Standing review checklist for this context

- Is DB state authoritative, and if yes, where is disk->DB reconciliation guaranteed?
- Can this unit dispatch into an invalid basePath/worktree and still mutate artifacts?
- Are retry/stuck-loop counters stable across pause/resume and keyed consistently by unit identity?
- Do prompt instructions require tools or writes blocked by the current policy?
- Can tool schema/documentation mismatch induce repeated invalid calls?
- Does each abnormal stop path produce a distinct reason code and actionable remediation?
