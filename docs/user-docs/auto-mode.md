# Auto Mode

Auto mode is GSD's autonomous execution engine. Run `/gsd auto`, walk away, come back to built software with clean git history.

## How It Works

Auto mode is a **state machine driven by the GSD database at the project root**. It derives the next unit of work from the authoritative SQLite state, creates a fresh agent session, injects a focused prompt with all relevant context pre-inlined, and lets the LLM execute. When the LLM finishes, auto mode persists the result to the database, refreshes markdown projections such as `STATE.md`, and dispatches the next unit. `STATE.md` is fully derived and overwritten on each refresh: a hand edit to it is lost by design, with no copy kept.

### The Loop

Each slice flows through phases automatically:

```text
Plan (with integrated research) → Execute (per task) → Complete → Reassess Roadmap → Next Slice
                                                                                      ↓ (all slices done)
                                                                      UAT PASS → Validate Milestone → Complete Milestone
```

- **Plan** — scouts the codebase, researches relevant docs, and decomposes the slice into tasks with must-haves
- **Execute** — runs each task in a fresh context window
- **Complete** — writes summary, UAT script, marks roadmap, commits
- **Reassess** — checks if the roadmap still makes sense
- **Validate Milestone** — reconciliation gate after all slices complete; compares roadmap success criteria against actual results, catches gaps before sealing the milestone

If milestone validation returns `needs-attention`, auto mode retries once. If it happens again, auto mode pauses for you. Check `/gsd status`, address the findings, then run `/gsd validate-milestone`.

When progressive planning is enabled, GSD fully plans the first slice and may leave later slices as sketches. Those slices render in the milestone roadmap projection (`NN-ROADMAP.md` under `.gsd/phases/<NN-slug>/` for flat-phase projects) with a `` `[sketch]` `` badge, meaning the slice has an approved scope boundary but has not yet been expanded into task plans. Auto mode runs `refine-slice` just before execution to convert the sketch into a full slice plan using the current codebase and prior slice summaries.

### Idempotent Milestone Completion

Milestone completion is safe to retry with the same private invocation identity and unchanged request. For an adopted Milestone, an exact retry returns the stored database receipt without appending another completion event. A retry of the current receipt may repair its summary projection; a historical receipt reports `superseded: true` and cannot overwrite a newer lifecycle projection. Reusing an identity with a changed request fails closed. Unadopted compatibility Milestones retain the legacy `alreadyComplete: true` redispatch behavior.

The auto loop applies the same idempotency at terminal closeout: if another session is already stopping for completion, or the database already shows the milestone closed, the loop exits as complete without replaying merge, desktop notification, cmux notification, or stop side effects.

If post-merge stash restore fails after a successful milestone merge, auto mode records the merge as complete before stopping for manual stash recovery. Resuming auto mode will not replay the completed merge.

For an adopted Milestone, `complete-milestone` enforces a current source-bound validation receipt, terminal and semantically matched descendants, current cancellation Waivers, no active Attempts, and any required subjective UAT acceptance. Missing or stale objective evidence remains agent-owned: rerun verification, UAT, or roadmap remediation as directed, then validate again. Only a genuinely subjective UAT decision or unavailable authority/access pauses for the user. Unadopted imports retain the legacy assessment and hierarchy gates.

### Planning-Only Milestone Closeout

When milestone history contains only `.gsd/` artifact changes (for example planning-only or documentation-only closeout), auto mode now continues `complete-milestone` dispatch instead of blocking completion for missing implementation files outside `.gsd/`. GSD emits a warning so operators can distinguish this path from implementation-bearing milestones.

### State Authority

The SQLite database is the runtime source of truth for milestones, slices, tasks, requirements, summaries, and completion status. Durable decisions and project knowledge use the same database through the `memories` table: decisions are stored as `architecture` memories, and KNOWLEDGE patterns/lessons are stored as `pattern`/`gotcha` memories.

Markdown files in `.gsd/` are rendered projections for review, prompts, and git-friendly history. `.gsd/DECISIONS.md` is projected from architecture memories, and `.gsd/KNOWLEDGE.md` is projected from memory rows; editing those projections does not override the database unless a command imports or saves the change through GSD.

If you reopen a slice, look in `.gsd/quarantine/projections/` for edited summaries. Differences between files and database records in a parked milestone no longer block step mode for an active milestone.

Execute-task units use durable Attempt records. Before the worker starts, auto mode must hold a milestone lease and coordination dispatch, move the canonical task lifecycle to `in_progress`, create a running Attempt, and append an `execute` Kernel checkpoint. If an old worker is replaced by a newer lease, the old Attempt is settled as `interrupted` and the replacement Attempt links back to it as retry history.

On the canonical completion path, `gsd_task_complete` stages the executor result; it does not publish the task as complete by itself. A successful executor result settles the Attempt and advances the Kernel checkpoint to `verify`; host-owned verification then records the Technical Verdict and command evidence. Only a passing verdict for the current source revision publishes task completion: the canonical lifecycle becomes `completed`, the compatibility task row becomes `complete`, and summary/plan projections are refreshed from the database.

If a succeeded Attempt remains at `verify` without publishing completion while the Task lifecycle is `ready` or `in_progress`, `/gsd doctor` reports `unpublished_succeeded_attempt`. Re-enter `/gsd auto` to resume verification and publication, or dry-run `gsd_task_settle` for the Task and then apply it to publish the verified completion. Apply requires a current passing host Technical Verdict and fails closed when that evidence is missing; `/gsd doctor --fix` does not publish it. This recovery also handles a Task lifecycle that reverted to `ready` after the Attempt succeeded.

Task completion preserves the stored task title, including legacy completion when a blocker is discovered. The executor's one-line summary is stored separately; legacy completion uses it as the title only when creating a new task row.

Task recovery keeps three intents separate. Reopen returns a terminal task to canonical `ready` plus legacy `pending` without starting work or deleting history; retry or remediation creates a fresh lineage-linked Attempt after an execution failure/interruption or a succeeded Result whose current evidence-backed Technical Verdict did not pass, without resetting task status; cancel moves actionable work to canonical `cancelled` plus legacy `skipped`, interrupting any running Attempt first. Projection and summary rendering failures are retryable delivery work after the database transaction commits. They return a visible error and leave the authoritative lifecycle state intact instead of rolling a committed completion back to pending.

Resolving or dismissing a genuine user/external Blocker does not turn the paused Attempt into a pass or resume that worker in place. Work can continue only through a bounded agent-owned successor route and one fresh lineage-linked Attempt, which must produce its own Result and current verification evidence before completion can publish. A rejected subjective review aborts instead of authorizing that successor.

For subjective human review, an approval authorizes exactly one immediate fresh successor only while the reviewed source is unchanged. If the source changes before that successor is verified, GSD requires a new review instead of reusing the approval.

An agent-owned recovery abort remains fail-closed after its retry budget is exhausted. A settled Attempt with a current agent-owned `remediate` action can likewise require an explicit, evidence-backed continuation after the repair is complete. In either case, run the operator-facing `/gsd recover <recoveryActionId>` command with the exact current Recovery Action ID. The command verifies eligibility, prompts for a nonblank repair summary and concrete verification evidence, and then tells you to rerun `/gsd auto`. The equivalent control-plane operation is `gsd_task_recovery_resume`, whose custom clients must provide the same repair summary and non-empty structured evidence. Recovery preserves the predecessor Attempt, its Result, the Recovery Action, and its budget while authorizing exactly one immediate lineage-linked Attempt. A dispatched worker cannot resume its own action, and stale actions, duplicate authorizations, open blockers, or later Attempts are rejected.

When closeout or post-unit review finds task-specific rework, GSD can persist a structured rework brief with `gsd_rework_brief_save`. Blocking findings in that brief prevent `gsd_task_complete` from accepting the task until each finding has a `reworkResolution` entry with the same `findingId`, `status: "resolved"`, and concrete evidence. A finding can be deferred only with `status: "deferred-with-override"`, concrete evidence, and a `decisionRef`. If the plan for a reopened pending task needs to change for that rework, `gsd_replan_task` updates that one task's title, description, estimate, files, verification command, inputs, and expected output without mutating sibling tasks.

`.gsd/QUEUE-ORDER.json` is a render of the milestone queue order. The `/gsd queue` reorder and `/gsd rethink` save the new order in the database, and GSD then writes this file from it. A reorder that puts a milestone before one it depends on is refused. Editing the file by hand does not change the order: state derivation reads the order from the database only.

In worktree mode, source-code execution remains rooted in the active worktree and the project-root database remains authoritative runtime state. Plan Milestone resolves canonical Project-state artifacts through the project root while expressing their paths relative to the worktree; it does not treat a worktree-local `.gsd/` as Project state. Other units may render non-authoritative projections under the active worktree-local `.gsd/`, but neither projection location is a runtime state fallback. If the database is unavailable, runtime state derivation refuses to silently rebuild from markdown. Use explicit recovery/import commands, or run `/gsd migrate` when markdown is the intended source.

### Single-Host Runtime Constraint

Phase C coordination is single-host only. Auto mode and parallel coordination rely on the project-root SQLite database running in WAL mode on local disk for worker heartbeats, milestone leases, dispatch claims, cancellation requests, and command handoff.

That means multiple terminals or worker processes can safely coordinate against the same project on one machine, but sharing `.gsd/gsd.db*` across machines or over network filesystems is unsupported. If you need cross-host orchestration, use an external coordinator instead of trying to stretch the local SQLite/WAL runtime.

### Deep Planning Mode

For projects that need more up-front discovery, enable deep planning mode in project preferences:

```yaml
planning_depth: deep
```

You can also opt in when starting project setup with `/gsd new-project --deep` or `/gsd new-milestone --deep`; GSD writes the project `.gsd/PREFERENCES.md` setting for you.

Deep mode keeps the normal slice execution loop, but first runs a one-time staged discovery flow before milestone-level planning:

```text
Workflow Preferences -> Project Context -> Requirements -> Research Decision -> Optional Project Research -> Milestone Context/Roadmap
```

| Artifact | When it appears | Purpose |
|----------|-----------------|---------|
| `.gsd/PREFERENCES.md` | `--deep` / `workflow-preferences` | Holds `planning_depth: deep` and captured workflow settings |
| `.gsd/PROJECT.md` | `discuss-project` | Project vision, users, anti-goals, constraints, and rough milestone sequence |
| `.gsd/REQUIREMENTS.md` | `discuss-requirements` | Capability contract using `R###` requirements grouped by Active, Validated, Deferred, and Out of Scope |
| (database only) | `discuss-project` or `discuss-requirements` | Records `research` with `gsd_research_decision_save` when the user asks for project research. No recorded decision means `skip` |
| `.gsd/research/STACK.md`, `FEATURES.md`, `ARCHITECTURE.md`, `PITFALLS.md` | `research-project`, only when the decision is `research` | Four scout-backed project research outputs for stack, feature norms, architecture, and pitfalls |
| `.gsd/phases/<NN-slug>/<NN>-CONTEXT.md` and `<NN>-ROADMAP.md` | Normal milestone discussion/planning | Milestone-specific context and executable roadmap; `` `[sketch]` `` marks slices awaiting `refine-slice`. Legacy projects may still resolve to `.gsd/milestones/<MID>/<MID>-*.md` until migrated. |

`REQUIREMENTS.md` is rendered from the requirements stored in the GSD database. Agents should save individual requirements with `gsd_requirement_save`; a final `gsd_summary_save` for `REQUIREMENTS` will fail if no active requirement rows exist instead of treating caller-supplied markdown as canonical.

Project research is informational, not binding. The `research-project` parent dispatches parallel scout subagents for the four research dimensions; each scout writes one file under `.gsd/research/` (`STACK.md`, `FEATURES.md`, `ARCHITECTURE.md`, `PITFALLS.md`). The outputs cross-check the requirements and surface table stakes, risks, and omissions; any new commitment should be added to `.gsd/REQUIREMENTS.md` before planning depends on it.

## Key Properties

### Fresh Session Per Unit

Every task, research phase, and planning step gets a clean context window. No accumulated garbage. No degraded quality from context bloat. The dispatch prompt includes everything needed — task plans, prior summaries, dependency context, decisions register — so the LLM starts oriented instead of spending tool calls reading files.

### Runtime Tool Policy

Each auto-mode unit has a `UnitContextManifest` with a `ToolsPolicy`, and GSD enforces that policy before tool calls execute. Execution units use `all` mode and may edit project files, run shell commands, and dispatch subagents. Most planning and discussion units use `planning` mode: they can read broadly, write planning artifacts under `.gsd/`, run only read-only shell commands, and cannot dispatch subagents. Selected planning and closeout units use `planning-dispatch` mode, which keeps the same source-write and bash restrictions but allows `subagent` dispatch for isolated recon, planning, or review work. Documentation units use `docs` mode, which keeps the same restrictions but also allows writes to the manifest's explicit documentation globs such as `docs/**`, top-level `README*.md`, `CHANGELOG.md`, and top-level `*.md`.

`workflow-only` mode is stricter: read/list/search tools, GSD workflow tools, and manifest-declared read-only subagents are allowed, while generic `bash` and direct write/edit artifact tools are blocked. `validate-milestone` uses this mode so validation output must be persisted through `gsd_validate_milestone`; remediation changes must go through workflow tools such as `gsd_reassess_roadmap`, not manual `VALIDATION.md` or roadmap edits.

The sidecar unit types now have distinct manifest behavior: `triage-captures` runs in `contextMode: triage` with `planning`-mode tools (read-heavy, `.gsd/`-scoped writes, no subagent dispatch), while `quick-task` runs in `contextMode: execution` with `all`-mode tools so it can apply and verify small inline fixes.

Writes outside those allowed paths, unsafe bash commands, and subagent dispatch from non-dispatch planning units are blocked with a hard policy error instead of relying on prompt compliance. In `planning-dispatch` units, prompts steer the parent agent toward read-only specialists such as `scout`, `planner`, `researcher`, `reviewer`, `security`, or `tester`; implementation-tier agents still belong in `execute-task`.

### ScheduleWakeup Continuations

`gsd_schedule_wakeup` schedules a delayed follow-up prompt. In auto mode, it is used for long external waits inside `execute-task` units and keeps the same unit session alive instead of ending the unit as incomplete. Outside auto mode, it waits for the requested delay and then starts a new triggered turn with the supplied wakeup prompt. Do not use Claude Code's native `ScheduleWakeup` tool for this.

- Use it when a task kicked off external work (for example CI, deploy, or async jobs) and needs a later poll.
- Include a concrete follow-up prompt that says what to check and what artifact to write when done.
- Re-arm it on each poll turn while the external process is still running.
- Outside auto mode, use it when you ask GSD to check back or poll later; the wakeup dispatches after the delay, not synchronously.

Auto mode consumes the scheduled wakeup only for the same `basePath + unitType + unitId`, waits the requested delay, and then dispatches the follow-up prompt in the same session. For safety, wakeups are bounded per unit; hitting the cap stops the unit with a timeout-style cancellation.

### Discovered Blockers at Verification

When a task reports a blocker because its plan cannot run as written, for example because of a wrong Verify command, auto mode replans that task once by itself and then runs it again. The count is stored in the database, so a restart does not give the task another automatic replan.

Auto mode still stops for a person when:

- the task reports a blocker again after its automatic replan;
- the blocker carries an escalation, which is a question for you;
- the blocker names the category `out-of-surface-tool`, which means that the task needs a tool outside its contract.

A pause that you ask for also stops auto mode, even when the task has just reported a blocker. The next `/gsd auto` then replans the task.

When a blocker stops auto mode, the pause names the task, the blocker summary, the reason for the stop, and the commands that continue the task. If the task has an unresolved escalation, the pause also displays its question, options, and recommendation from the database. Use `/gsd escalate list` to inspect pending escalations. An escalation from before escalations were stored in the database still pauses auto mode. `/gsd escalate show <taskId>` prints its question and all its options from the legacy `T##-ESCALATION.json` file, and `/gsd escalate resolve <Sxx/Tyy> <choice>` records the response in the database and carries it into the next task. If the file is missing or not readable, only `accept` and `reject-blocker` are valid and the response is not carried into the next task. A legacy escalation that was resolved but not applied to the next task shows as `resolved, NOT applied` in `/gsd escalate list --all`; `/gsd doctor` reports it as a warning and `/gsd doctor --fix` stores the response in the database.

This pause does not authorize a retry. Neither `/gsd auto` alone nor a resolved escalation continues the task. After you repair the cause, run `/gsd auto` once to close the pause (it stops again), then `/gsd recover <recoveryActionId>` with the id from the pause message, then `/gsd auto`.

If auto mode could not save its decision for a blocker, for example because the process ended, the pause message gives only `/gsd auto`. The next `/gsd auto` makes the decision from the saved report: it replans the task once, or it stops with the reason and the `/gsd recover` command. It also stops when it cannot read the saved report.

### Pre-Dispatch Runtime Blocks

Before auto mode launches a unit, the orchestration pipeline now enforces runtime invariants in this order: reconcile state, choose the next unit, compile the unit tool contract, validate the worktree or unit root, then persist the runtime transition. A failure in any pre-dispatch step returns a `blocked` result and records the block before a worker session starts.

Common block reasons and operator actions:

| Block reason | What it means | Remediation |
|--------------|---------------|-------------|
| State reconciliation blocker | The authoritative database snapshot is already blocked, or state derivation found existing blockers. | Inspect `/gsd status`, `STATE.md`, and the database-backed blocker message; resolve the blocker or run the appropriate GSD recovery command before retrying `/gsd auto`. |
| `unknown-unit-type` | The dispatch decision selected a unit with no registered `UnitContextManifest`. | Fix the unit registration or manifest mapping. Retrying without a code/config fix will select the same invalid unit. |
| `missing-closeout-tool` | A closeout unit such as task, slice, milestone, UAT, or gate completion has no required workflow tool available. | Restore the missing `gsd_*` workflow tool registration or update the unit manifest/tool contract so the unit can durably save its result. |
| `root-missing` / `root-not-directory` | A source-writing unit would run from a missing or invalid unit root. | Recreate or repair the milestone worktree/root, or clear an incorrect `GSD_UNIT_ROOT`, before launching another source-writing unit. |
| `git-metadata-missing` | A source-writing unit root exists but is not a git worktree or repository root. | Run the unit from the project root or milestone worktree with valid `.git` metadata; recreate the worktree if it was deleted or partially copied. |
| `preflight-unmerged-conflicts` | Milestone merge preflight found unresolved Git conflict stages in the working tree (shared with the global workspace git gate). | Resolve conflicts manually (`git status`, fix files, stage resolutions), then run `/gsd auto` to resume. Auto mode **pauses** on pre-dispatch health gate product conflicts; an unrecoverable git probe **stops** the loop. |
| `preflight-dirty-overlap` | Milestone merge preflight found local dirty files that overlap files changed by the milestone branch. | Commit or stash your local edits manually, or move them out of the way, then rerun `/gsd auto`. |

Recovery classification now treats deterministic policy, tool-schema, stale-worker, and invalid-worktree failures as non-transient stops. A Windows projection-root sharing violation is normalized as transient and consumes the existing transient-execution retry budget; sustained contention still exhausts that budget and stops. Provider failures still use provider-specific transient classification and may retry automatically, while genuine projection gaps, verification drift, and unknown runtime failures escalate for inspection because repeating the same dispatch can preserve the drift.

### Preference Diagnostics at Preflight

When you start auto mode, GSD re-surfaces any GSD preference parse or validation diagnostics (malformed `PREFERENCES.md` frontmatter or invalid settings) as notifications before the loop begins, so you get actionable file/line guidance before long-running automation proceeds. These re-surface at the auto-mode preflight even if the same problem was already shown at session start; each surface still dedupes repeated diagnostics. Preference problems do not block auto mode — they are advisory. See [Configuration](./configuration.md#invalid-or-malformed-preferences) and [Troubleshooting](./troubleshooting.md#preferences-file-ignored-or-settings-not-taking-effect).

### Context Pre-Loading

The dispatch prompt is carefully constructed with:

| Inlined Artifact | Purpose |
|------------------|---------|
| Task plan | What to build |
| Slice plan | Where this task fits |
| Prior task summaries | What's already done |
| Dependency summaries | Cross-slice context |
| Roadmap excerpt | Overall direction |
| Decisions register | Architectural context |

The amount of context inlined is controlled by your [token profile](./token-optimization.md). Budget mode inlines minimal context; quality mode inlines everything.

### Context Mode

Context Mode is enabled by default for auto-mode runs. Eligible auto-mode units receive manifest-driven guidance based on their context lane and any unit-specific override. Most execution-style lanes preserve the conversation window with `gsd_exec` for noisy codebase scans, builds, tests, and diagnostics, `gsd_exec_search` before repeating a prior sandboxed run, and `gsd_resume` after compaction or session resume. Some units name narrower tools instead; for example, `research-project` dispatches parallel scout subagents so each dimension writes one file under `.gsd/research/`.

`contextMode: triage` is used specifically for capture triage turns so they stay focused on classification and routing decisions instead of implementation work.

When present in a unit's tool contract, `gsd_exec` writes capped stdout/stderr and metadata under `.gsd/exec/`; output may be truncated. It then returns only a short digest to the agent. This keeps large command output out of the LLM context while preserving exact evidence on disk. In milestone worktree mode, `gsd_exec` also rejects scripts that target the original project root (including traversal patterns such as `cd ../../..`) so execution stays inside the active worktree boundary. To opt out of Context Mode guidance, snapshot injection, and context-mode execution tools, set:

```yaml
context_mode:
  enabled: false
```

You can also tune sandbox behavior with `context_mode.exec_timeout_ms`, `context_mode.exec_stdout_cap_bytes`, `context_mode.exec_digest_chars`, and `context_mode.exec_env_allowlist`. `context_mode.exec_timeout_ms` overrides the timeout for each `gsd_exec` call. When it is unset, verification-oriented workloads such as builds, tests, linting, type checks, and verification commands inherit `verification_timeout_ms` (default: `120000` ms); other `gsd_exec` calls use the sandbox's `30000` ms default.

### gsd_exec Results, Logs, and Evidence

A completed `gsd_exec` or `gsd_uat_exec` run returns three parts: a header line, the captured-output lines, and the digest. Everything below describes the result text the host returns today; renderers and MCP clients show this content in their own way. Failed parameter validation, a disabled Context Mode, or a UAT policy block return a plain error message instead of this format.

```text
gsd_exec[3f9c2a71-5b6e-4c8d-9a2f-1e7d4b8c6a05] runtime=bash exit=0 duration=4213ms
  stdout: 152340B → /home/you/my-project/.gsd/exec/3f9c2a71-5b6e-4c8d-9a2f-1e7d4b8c6a05.stdout
  stderr: 0B → /home/you/my-project/.gsd/exec/3f9c2a71-5b6e-4c8d-9a2f-1e7d4b8c6a05.stderr
--- digest ---
(last ~300 characters of captured stdout)
```

- The header names the run id, the runtime (`bash`, `node`, or `python`), an exit label, and the duration. Exit labels are exact: a number for an exit code, `timeout` when the sandbox stopped the command at its deadline (`timeout(force-killed)` when the command outlived its hard deadline and the host stopped waiting for a child that never closed — recorded as a forced resolution, not an observed exit), `aborted` or `aborted(force-killed)` for a cancelled run, `signal:<name>` for a signal death, `null` when no exit code was observed.
- The `stdout:` and `stderr:` lines show how many bytes were captured, a `(truncated)` marker when the cap cut the stream off, and the full path of the persisted log. Default caps are 1 MiB for stdout and 256 KiB for stderr; `context_mode.exec_stdout_cap_bytes` tunes the stdout cap. `0B` on the `stderr:` line means nothing was captured on stderr — not that no errors occurred; the exit label, not stderr size, reports failure.
- The digest is the output preview the agent works from (300 characters by default, tunable with `context_mode.exec_digest_chars`; tuning it to `0` disables the preview). It is the tail of the captured stdout; when stdout is empty it says so and falls back to the tail of stderr or an aborted/timed-out note — it never merges the two streams. It is a convenience preview, not the full log: read the persisted `.stdout`/`.stderr` files when you need everything the host kept.
- A failed run (nonzero or unknown exit, signal, timeout, or cancellation) that captured stderr appends a separate `--- stderr (tail) ---` section after the digest: a bounded, labeled excerpt of the captured stderr under the same `exec_digest_chars` budget. Streams stay separate — the digest remains the stdout tail and the excerpt is its own labeled section — and a successful run never gains the section (nonempty stderr is not failure by itself; the exit label reports the outcome). When stdout was empty, a plain failure's digest already falls back to the labeled stderr tail instead of a duplicate section; a timed-out or cancelled run with empty stdout keeps its marker and gains the stderr section, since its marker alone carries no diagnostics. The excerpt is also exposed as the additive `stderr_excerpt` field in the run's structured details.
- Each run also writes `.gsd/exec/<id>.meta.json` with the runtime, start/finish timestamps, duration, exit code, signal, timeout/abort/force-resolve flags, byte counts and truncation flags, persisted paths, the optional structured metadata, and `purpose` (`null` when the run had none).

The native host treats a non-empty completed `details.purpose` as authoritative over the original call argument; if it is absent or `null`, the original non-empty argument is used. While a `gsd_uat_exec` call is running, the host can derive a display-only label from `milestoneId`, `sliceId`, `checkId`, and `intent` without changing the tool arguments. The standalone call renderer uses call arguments, while native ownership suppresses the duplicate extension card. Renderers consume `details` and legacy `content`; `structuredContent` is not a renderer input.
- Output is redacted with GSD's secret scanner before it is written to disk, and persisted logs are capped. The digest preview is built from the raw stream before that redaction, and a spawn failure's diagnostic line is written as-is — the scanner covers captured command output. Captured byte counts are measured after capping but before redaction and truncation markers are added, so they can differ from the persisted file size — treat them as approximate output size, not an exact size promise. Logs are neither unlimited nor unredacted.

Purpose labels describe intent, not success. The optional `purpose` parameter labels why a `gsd_exec` command runs; GSD shows it in the tool UI, records it in the run metadata, and uses it to classify verification-oriented workloads for the longer verification timeout. Start a purpose with an action verb and name the target (for example `count failing tests` or `grep API routes`); avoid generic labels like `verify`, because workload classification also reads the field. A purpose string never means that a check passed. An omitted optional purpose remains absent in call arguments and in a completed tool result's `details`; persisted `.meta.json` run metadata stores a missing purpose as `null`. For display, omitted, `null`, non-string, and blank values count as absent; display normalization never rewrites call arguments or stored metadata. On completion, a nonblank `details.purpose` takes precedence over the original call argument; if it is absent or invalid, the original argument remains the display fallback. Native renderers consume `details`, not MCP `structuredContent`, which is outside this display contract; the native host supplies `details`. `gsd_uat_exec` does not take a purpose: it derives and displays one from the required UAT call arguments while running, then stores that generated purpose with the result, for example `UAT M001/S02/C03 (uat-browser-check)`; its intents are `uat-artifact-check`, `uat-runtime-check`, `uat-browser-check`, `uat-service-start`, and `uat-log-inspection`. `gsd_uat_exec` also rejects scripts matching known mutation patterns during UAT: dependency installs, git mutations, destructive filesystem cleanup, environment dumps, and credential-file reads.

Evidence is recorded by the host, not assumed from an exit code. When a workflow database exists, every run is written to the `exec_runs` table with a hash of the persisted output files and a reference to the Attempt it ran in. A `gsd_uat_exec` run binds to its slice's run-uat attempt; a plain `gsd_exec` run binds to the caller's open Task Attempt, and when no single Attempt matches the caller unambiguously, the run is stored unbound and proves nothing as evidence. Evidence checks read those database rows; they never read `.gsd/exec/<id>.meta.json`. Task verification evidence must cite such a host-recorded run — see [Verification Enforcement](#verification-enforcement): a command that exits 0 by itself is not evidence. If a project database exists but the run cannot be recorded, the result carries an explicit warning:

```text
--- warning ---
The command ran, but the host did not record this run: <reason>. This run is not verification or UAT evidence. Do not run the command again only to get the output.
```

The warning is about recording, not about the command's outcome: it can accompany a failed exit, a timeout, or a cancellation just the same. For older results with no `details` field, the standalone renderer recognizes a recording warning only when the complete historical footer appears at the end of the output; marker-like text remains ordinary output. Structured results use `details.run_not_recorded`; an explicitly present empty `details` object disables raw-text inference. When an external tool result omits `details`, the agent loop preserves that absence so the complete-footer fallback can handle older recording warnings. An ordinary legacy command that prints the exact full historical footer is indistinguishable from that footer in text-only history. Take the last line seriously — do not rerun a mutating or long-running command only to get its output into the record. `gsd_exec_search` lists previous runs from `.gsd/exec/*.meta.json` (with a short output preview) so a prior sandboxed run can be found and reused instead of repeated. Runs outside a GSD project (no `.gsd/` workflow database) still write their `.gsd/exec/` logs, but nothing records them in the database and they carry no verification evidence weight.

A compact file read can include a second row with a preview. Press `Ctrl+O` to expand or collapse tool output. Expanded, a `gsd_exec`/`gsd_uat_exec` call renders as a small card — the tool label plus the purpose in muted italic text, or a runtime label such as `Bash script` when there is no purpose — and the result renders from the structured fields stored with the run: a status line with the exit label and duration, the `stdout`/`stderr` byte rows, the recording warning when present, and a short output preview labeled as the tail of the captured output, not the full log. A stream row is omitted, not zeroed, when its metadata is missing entirely, and `?B` marks a stored path without a byte count; `0B` in the result text means a genuinely empty capture. Long previews are elided (a trailing `…` for an overlong line, `… (N more lines hidden)` when whole lines are dropped) and display text is stripped of terminal escape sequences. A failed run renders expanded by default: runs that carry preview fields render as a structured failure card — status, the `stdout`/`stderr` log rows, a bounded stdout preview and a bounded labeled stderr-diagnostics preview sharing the error budget, and the recording warning, when present, kept visible below them — while other failures show bounded original error text with the warning kept visible below it. The renderer does not reopen `.gsd/exec/` metadata files to enrich a result, so an old session renders only what was stored at run time — results without structured fields fall back to bounded raw content and are not retroactively expanded. MCP and other remote clients receive the same raw text content plus additive structured fields (such as run id, `exit_code`, `duration_ms`, `signal`, byte counts and truncation flags, `stdout_path`/`stderr_path`, `meta_path`, `purpose` when one was given, `digest`, `stderr_excerpt` on failed runs that captured both streams, and `run_not_recorded` when the warning above fires) and control their own presentation; GSD does not promise that a remote client's styling matches the native TUI.

Illustrative examples with synthetic ids and paths — these show shapes, not live evidence. A normal result is shown above (its `0B` stderr is also the empty-stderr case). A truncated capture marks the capped stream:

```text
gsd_exec[8d1e0b44-2a7c-4f19-b3c6-9e5a7d2c1f30] runtime=bash exit=0 duration=8801ms
  stdout: 1048576B (truncated) → /home/you/my-project/.gsd/exec/8d1e0b44-2a7c-4f19-b3c6-9e5a7d2c1f30.stdout
  stderr: 512B → /home/you/my-project/.gsd/exec/8d1e0b44-2a7c-4f19-b3c6-9e5a7d2c1f30.stderr
--- digest ---
(last ~300 characters of captured stdout)
```

An unrecorded-evidence run appends the warning block shown earlier to the result text, whatever the command's outcome was; its structured fields carry `run_not_recorded`.

### Git Isolation

GSD isolates milestone work using one of three modes (configured via `git.isolation` in preferences):

- **`none`** (default): Work happens directly on your current branch. No worktree, no milestone branch. Ideal for hot-reload workflows where file isolation breaks dev tooling.
- **`worktree`**: Each milestone runs in its own git worktree at `.gsd-worktrees/<MID>/` on a `milestone/<MID>` branch. Worktree mode requires at least one commit; in a zero-commit repo with no committed `HEAD`, GSD temporarily runs as `none` until the first commit exists. All slice work commits sequentially, and the milestone is squash-merged to main as one clean commit.
- **`branch`**: Work happens in the project root on a `milestone/<MID>` branch. Useful for submodule-heavy repos where worktrees don't work well.

See [Git Strategy](./git-strategy.md) for details.

### Parallel Execution

When your project has independent milestones, you can run them simultaneously. Each milestone gets its own worker process and worktree, and the shared project-root SQLite/WAL runtime coordinates worker heartbeats, milestone leases, dispatch ownership, retry windows, and control commands on the same machine. See [Parallel Orchestration](./parallel-orchestration.md) for setup and usage.

### Crash Recovery

Auto mode persists worker state, unit-dispatch state, and paused-session metadata in the project-root SQLite database. If the session dies, the next `/gsd auto` reconstructs the interrupted unit from DB-backed runtime state, reads the surviving session file, synthesizes a recovery briefing from every tool call that made it to disk, and resumes with full context.

**Headless auto-restart:** When running `gsd headless auto`, crashes trigger automatic restart with exponential backoff (5s → 10s → 30s cap, default 3 attempts). Configure with `--max-restarts N`. SIGINT/SIGTERM bypasses restart. Combined with crash recovery, this enables true overnight "run until done" execution.

### Provider Error Recovery

GSD classifies provider errors and auto-resumes when safe:

| Error type | Examples | Action |
|-----------|----------|--------|
| **Rate limit** | 429, "too many requests" | Auto-resume after retry-after header or 60s |
| **Server error** | 500, 502, 503, "overloaded", "api_error" | Auto-resume after 30s |
| **Permanent** | "unauthorized", "invalid key", "billing" | Pause indefinitely (requires manual resume) |

No manual intervention needed for transient errors — the session pauses briefly and continues automatically.

### Incremental Memory

GSD maintains durable project memory in the `memories` table and projects selected knowledge back into `.gsd/KNOWLEDGE.md` for review. Rules, Patterns and Lessons are memories rows written by `/gsd knowledge` or `capture_thought`; `KNOWLEDGE.md` is rendered from the database after each capture and on rebuild.

Each built-in auto-mode unit gets the project Rules in its prompt. They come from the database, and rows that stand only in `KNOWLEDGE.md` and are not imported yet are added. A coordinator that only starts subagents, such as parallel slice research, does not get them; its subagents do. The block holds at most 12,000 characters. When not all Rules fit, the newest ones stay, each one whole, and a notice names the ids that are missing. Set `PI_GSD_KNOWLEDGE_MAX_CHARS` to change the limit: 1,000 or more, or `0` for no limit.

Patterns and Lessons are not in every unit prompt. `execute-task` gets up to 3,000 characters of them, but none with the `budget` token profile (minimal context). The research, planning, completion, validation and roadmap units get them when a word of the milestone or slice title matches. In an interactive session they reach the agent through the memory block.

When the database is not available, the prompt shows a `Project Knowledge unavailable` block and GSD logs a warning; the file is not a fallback. Global `~/.gsd/agent/KNOWLEDGE.md` remains user-maintained. Interactive sessions and subagents get it together with the project Rules, under the same limit; auto-mode units do not get it.

### Context Pressure Monitor

When context usage reaches 70%, GSD sends a wrap-up signal to the agent, nudging it to finish durable output (commit, write summaries) before the context window fills. This prevents sessions from hitting the hard context limit mid-task with no artifacts written.

When the provider supports prompt caching and caching is enabled, a compaction summary can reuse the session’s cached prompt prefix.

### Meaningful Commit Messages

Commits are generated from task summaries — not generic "complete task" messages. Each commit message reflects what was actually built, giving clean `git log` output that reads like a changelog.

### Post-Task Commit Hook Remediation

When turn-level gitops uses the default `uok.gitops.turn_action: commit`, an `execute-task` closeout runs a git commit after host verification passes. If `git commit` exits with hook-owned output, such as a pre-commit hook rejecting lint, formatting, secret, or policy checks, GSD classifies the failure as `hook-content` instead of treating it as a soft closeout warning.

For a single-repository task, or a parent workspace task where no repository has already committed, auto mode injects the hook output back into the same task as a remediation retry so the agent can fix the staged changes and complete the task again. This commit-hook remediation path is capped at 2 attempts. After the cap is exhausted, auto mode pauses and writes the full git error to `.gsd/git-action-failures.log` for operator inspection.

Transient git failures such as `.git/index.lock` contention still use the short git retry path. If a parent workspace partially committed some repositories before another repository's hook rejected the commit, GSD pauses instead of re-running the task, because redoing the task could duplicate work that is already committed in the successful repositories.

### Liveness Backstop

GSD records every non-advancing auto-mode outcome in the project database using the guard, target unit, and a hash of the inputs that guard read. A second occurrence with the same hash trips the guard even when other units ran between the two occurrences or the process restarted. Most guards create a persisted wedge; retry closeout uses the pause described below.

When a wedge trips, auto mode stops with blocked exit code 10, prints the guard and its sanctioned recovery, and refuses to re-enter while the wedge remains unacknowledged. Apply the printed recovery first, then run `/gsd auto --resume-wedge <id>` with the ID of the currently open wedge. GSD rechecks that wedge's originating guard before acknowledging it: if the guard still blocks, the wedge and its counter remain intact and auto mode stays stopped. Only after the blocker clears does GSD acknowledge the wedge and open one re-entry probe. The backstop never repairs workflow state itself: if the probe still reads the same unchanged blocker, it immediately reopens the same wedge with its prior evidence and occurrence count; changed input supersedes the old signature.

### Repeated Finalize Failures

With orchestration active, auto mode pauses at the second `finalize-retry` closeout failure of a task and names the cause when it is known. If a different host check failed than before, it allows one more retry first. The cause comes from the dispatch ledger or the verification retry. This path creates no wedge and needs no `--resume-wedge` acknowledgment. Headless runs retain blocked exit code 10.

Resolve the reported failure by supplying new verification evidence, changing the source revision, or applying the required recovery action, then run `/gsd auto`. Plain re-entry does not reset the persisted counter: unchanged inputs allow one redispatch, then the same failure pauses again. A different check does not reset the counter. Other liveness guards and the loop fallback retain their wedge behavior; the no-orchestration fallback is unchanged.

### Consecutive Dispatch Blocker

Auto mode also retains a last-resort same-unit consecutive dispatch cap for every unit type. If that cap is reached, auto mode stops with a repeat-cap warning that instructs you to run `/gsd resume` after intervention. Repeated non-advancing outcomes, including `already-active` claim skips, normally trip the database-persisted liveness backstop first.

### Artifact Verification Retries

After each unit, GSD verifies that the unit recorded its result in the database: the saved artifact row, the planned slice or task rows, the verdict row, or the Attempt Result. Rendered files are projections of those rows. A file on disk does not prove that a unit is complete, and a missing file does not block a unit whose result is recorded. If the result is missing, auto mode re-dispatches the unit with explicit failure context and records an `artifact-verification-retry` journal event.

`reactive-execute` batches are handled differently after the retry cap. A batch task is settled when its task row is closed or its latest Attempt has a Result; a task summary file does not settle it. If dispatched tasks are still not settled, GSD records a recovery block for the slice in the database and writes a slice-level `S##-REACTIVE-BLOCKER.md` diagnostic that lists which task summary files are present or missing. The recorded block prevents the same slice from launching another reactive batch. The diagnostic file alone decides nothing, and it is not lifecycle authority: task statuses stay under canonical database Attempt/recovery control.

For `run-uat`, the result is the run-uat assessment row that `gsd_uat_result_save`
records with its verdict (`PASS | FAIL | PARTIAL`). An `S##-ASSESSMENT.md` file
does not count, with or without a `verdict` field: if the row is missing,
artifact verification fails and `run-uat` is redispatched. During milestone
closeout, a UAT-scoped non-passing verdict is also redispatched so closeout can
recover with fresh UAT evidence; roadmap and backfill assessments do not
suppress that UAT run.

A completed slice whose UAT must run does not release the slices that depend on
it until a run-uat verdict is saved. Until then GSD dispatches `run-uat` for
that slice and refuses to dispatch new work (research, planning, task
execution) for a dependent slice ("dependency slice ... has no UAT verdict").
A dependent slice whose tasks are already done is still completed first; the
`run-uat` unit comes after that. A slice whose UAT is not dispatched
(artifact-driven UAT with `uat_dispatch` off) releases its dependents when it
completes.

Artifact verification retries are capped at 3 attempts. If the result is still missing after those retries, GSD pauses auto mode with the "Artifact verification failed..." error instead of relying on loop detection or an unbounded dispatch counter.

A unit that records no result is never treated as complete. When timeout recovery exhausts its attempts, or a tool rejects the unit with a deterministic policy error that a retry cannot fix, GSD pauses auto mode for every unit type. It records a manual-attention recovery block in the database (a task keeps its Attempt and recovery records instead) and writes a `-RECOVERY-BLOCKER.md` diagnostic sidecar next to the expected artifact. The sidecar never has the name of the unit's artifact, so it cannot pass for the result. The one exception is the aggregate parallel slice-research unit after timeout recovery: GSD records the block and falls back to per-slice research.

### Post-Mortem Investigation

`/gsd forensics` is a full-access GSD debugger for post-mortem analysis of auto-mode failures. It provides:

- **Anomaly detection** — structured identification of stuck loops, cost spikes, timeouts, missing artifacts, and crashes with severity levels
- **Unit traces** — last 10 unit executions with error details and execution times
- **Metrics analysis** — cost, token counts, and execution time breakdowns
- **Doctor integration** — includes structural health issues from `/gsd doctor`
- **Journal correlation** — uses `.gsd/journal/` events such as `unit-start`, `unit-end`, `post-unit-finalize-start`, `post-unit-finalize-end`, and `iteration-end` to show where the loop stopped
- **Worktree exit telemetry contract** — `auto-exit` journal events now include a normalized `reason` bucket plus `rawReason` (original free-form text) for operator debugging and analytics stability
- **LLM-guided investigation** — an agent session with full tool access to investigate root causes

Normalized `auto-exit` reason buckets are:
`pause`, `stop`, `blocked`, `merge-conflict`, `merge-failed`, `slice-merge-conflict`, `provider-error`, `session-failed`, `stream-aborted`, `unit-aborted`, `verification-exhausted`, `all-complete`, `no-active-milestone`, `other`.

```text
/gsd forensics [optional problem description]
```

See [Troubleshooting](./troubleshooting.md) for more on diagnosing issues.

### Timeout Supervision

Three timeout tiers prevent runaway sessions:

| Timeout | Default | Behavior |
|---------|---------|----------|
| Soft | 20 min | Warns the LLM to wrap up |
| Idle | 10 min | Detects stalls, intervenes |
| Hard | 30 min | Starts timeout recovery; pauses auto mode only if recovery cannot make durable progress |

The idle timeout measures time since the unit's last progress. A completed tool call counts as progress, even when it changes no files, so a read-only unit stays alive while it works. For Pi and Claude Code, only the first completion of each distinct call issued directly by the unit (same tool and input) counts, so a loop of repeated calls still reaches idle recovery. Both the idle watchdog and the failsafe use this in-memory progress. The completion itself does not write to the unit runtime record.

All three tiers supervise a unit that is in flight. `global_idle_timeout_minutes` (#2373) covers the opposite case: auto mode is active but **no unit is in flight at all** — an idle session that no per-unit watchdog observes. When the threshold passes, it emits one notification per idle period (naming the idle time and the active milestone). It is notification-only: nothing is dispatched, retried, repaired, or mutated, and the ADR-047 liveness backstop is unaffected. The default `0` disables it.

Recovery steering nudges the LLM to finish durable output before timing out. When idle or hard timeout recovery is actively writing durable progress, the unit failsafe records fresh runtime progress in `.gsd/runtime/` and defers its final cancellation check for another short recheck window. This prevents auto mode from pausing while a recovered unit is finalizing, but future-dated or stale runtime timestamps are ignored so clock skew cannot keep the unit alive forever.

Interactive prompts that block waiting for human input (such as `ask_user_questions` during discuss-phase/milestone, or secure value entry) are exempt from the idle and hard timeouts: while one is in flight, the watchdogs re-arm instead of firing, so a long human deliberation never cancels the prompt or aborts its turn. A genuinely hung non-interactive unit still hits the hard cap as usual.

If a unit is abandoned, auto mode aborts its active turn, dismisses any pending question dialog, and clears its in-flight tool tracking. Transcript scrolling is restored, and the abandoned prompt no longer exempts later units from the idle or hard timeout.

When a unit ends with `unit-hard-timeout`, its `unit_dispatches` ledger row
records `status = failed` and `exit_reason = timeout`, rather than completion.

For operator forensics, timeout recovery updates the unit runtime record with fields such as `phase`, `timeoutAt`, `lastProgressAt`, `lastProgressKind`, `recoveryAttempts`, and `lastRecoveryReason`. Finalize timeouts are recorded with `lastProgressKind` values like `finalize-pre-timeout` or `finalize-post-timeout`; successful finalization records `finalize-success`.

The journal also closes every iteration explicitly. After a unit ends, auto mode emits `post-unit-finalize-start` before closeout and `post-unit-finalize-end` with a `status`, `action`, and optional `reason`. Every loop iteration then emits `iteration-end` with the final status and, when available, the failure class, unit type, unit id, and reason. Use these events to distinguish "agent never returned" from "agent returned but finalize/closeout stopped the loop."

Configure in preferences:

```yaml
auto_supervisor:
  soft_timeout_minutes: 20
  idle_timeout_minutes: 10
  hard_timeout_minutes: 30
  global_idle_timeout_minutes: 60   # optional: notify when no unit is in flight this long (default: 0 = off)
```

### Cost Tracking

Every unit's token usage and cost is captured, broken down by phase, slice, and model. The dashboard shows running totals and projections. Budget ceilings can pause auto mode before overspending.

See [Cost Management](./cost-management.md).

### Adaptive Replanning

After each slice completes, the roadmap is reassessed. If the work revealed new information that changes the plan, slices are reordered, added, or removed before continuing. Removed pending slices and tasks remain in database history as cancelled, disappear from the active roadmap or plan projection, and must be explicitly reopened before their IDs can be reused. This can be skipped with the `balanced` or `budget` token profiles.

### Verification Enforcement

When you replace a task’s saved Verify command, the next retry uses the new command. The previous failure stays in the history.

Configure shell commands that run automatically after every task execution:

```yaml
verification_commands:
  - npm run lint
  - npm run test
verification_auto_fix: true    # auto-retry runnable failures (default)
verification_max_retries: 2    # max retry attempts (default: 2)
```

Runnable checks that fail are eligible for bounded auto-fix retries — the agent sees the verification output and attempts to fix the issues before advancing.

If the shell cannot find an executable, GSD classifies the check as `command-not-found`. This includes exit code 127, `command not found` output, and Windows `is not recognized as an internal or external command` errors. The individual check remains `inconclusive` in verification evidence and does not consume an auto-fix retry.

The verification verdict passes via task evidence when every non-zero check is `command-not-found`, no blocking runtime error is present, and the current task has qualifying structured `verificationEvidence` staged through `gsd_task_complete`. Evidence qualifies when at least one record exists, every record has a verdict of `pass` or `passed` (case-insensitive, ignoring surrounding whitespace), and the host recorded a `gsd_exec` run of every claimed command in the current Attempt that ended with exit 0. A record names its run by the exact `gsd_exec` script. A claim with no such host run is not evidence. A genuine failing check or blocking runtime error prevents this exception. Source-integrity and post-execution checks still apply.

A verification result with no host-run check is never a pass. When the task plan `verify` field is prose and GSD finds no runnable command (no `verification_commands`, no package script, no test file) and no host-recorded evidence, the Technical Verdict is `inconclusive` and the task goes to recovery. This also applies to a web app task: slice UAT does not replace task verification. Give the task a runnable `verify` command, set `verification_commands`, or run the checks through `gsd_exec` and cite them in `verificationEvidence`.

Otherwise, auto mode pauses and clears auto-fix retry state. Install the missing executable or correct the verification command, then resume auto mode.

Commands must be directly runnable checks such as `npm run lint`, `npm run test`, or `python3 -m pytest`. GSD supports single shell pipelines with `|`, so commands like `python3 -m pytest | tail -5` are valid. Logical OR fallbacks (`||`) are rejected, and GSD also rejects redirects (`>` and `<`), semicolons, backticks, and command substitution because verification is run as a controlled command list, not as an arbitrary shell program.

If you do not configure commands and the task plan does not provide a `verify` command, GSD attempts project discovery. See [Configuration — Verification](./configuration.md#verification) for the authoritative discovery order and package-manager command forms.

### Commands Need Your Yes

Auto mode runs check commands with your rights: those of the task plans, `verification_commands`, the commands of `workspace.repositories`, `package.json` scripts, test files that GSD finds, and the `shell-command` checks of a workflow. They need your [yes for the project](./configuration.md#project-trust). This also applies to commands from your global preferences and to your own workflows, because they run in the project folder and read its files.

Without an answer, `/gsd auto`, `/gsd workflow run` and a parallel start in a terminal show the commands and ask once:

| Answer | Effect |
|--------|--------|
| No, do not start (Enter takes this one) | Nothing starts |
| Only this time | The commands run until this GSD ends. GSD uses none of the [project files that need a yes](./configuration.md#project-trust) |
| Yes, for this project | The commands run, now and at later starts. From the next start, also of a worker, GSD uses the project files that need a yes too |

- A saved no, `--no-approve`, or `"defaultProjectTrust": "never"` without a saved yes stops auto mode and the YAML workflows that GSD runs step by step (`yaml-step`), also those without a `shell-command` check. Change a saved no with `/trust` in a terminal.
- A `oneshot` or `markdown-phase` workflow of GSD, or one of your own, gives the model a prompt, and GSD runs no check commands for it. It starts without a yes, also after a no. Workflow files of the project need the project's yes. See [the kinds of workflow](./commands.md#custom-workflows).
- `gsd headless`, the web interface, VS Code, the MCP server and the daemon cannot ask. Without a yes, auto mode stops there before the first model request, with exit code `10` in headless mode. The message says what to do: answer yes with `/trust` in a terminal in that folder, start gsd again and repeat your command, or put `--approve` before the command word, for example `gsd --approve headless auto`.
- Start GSD in the initialized project folder itself when it is part of a larger GSD project. From a folder below it, `/trust` may show the enclosing project. If GSD says it works for another project, restart in the folder named in the refusal.
- When a folder becomes a project of its own during a session, for example a subfolder with `/gsd new-project`, this gsd does not run its commands. Start gsd again in that folder.
- A new, empty folder needs no answer in its first run of auto mode, under the conditions of the next point. A workflow with a `shell-command` check asks there too. A folder that already has files, for example a clone, the output of a project generator or a folder with only a README, is asked about once in a terminal. A headless start of auto mode there needs a saved yes, or `--approve` before the command word. `gsd headless status` and `gsd headless query` need no yes.
- Empty means that the folder holds nothing but a new `.git`, the `.DS_Store` file of the macOS Finder, and GSD's own messages and empty working folders. `gsd headless new-milestone` also allows the brief that it has just written. Any other file, folder or link counts, whatever its name, also a hidden one such as `.npmrc`. A `.git` is new when it is as `git init` or a clone of an empty repository makes it: a commit, a hook or a setting that names a program counts as content, and so does a `.git` file of a worktree. A new repository made with `git init --ref-format=reftable` is asked about once too. A folder inside a Git repository does not count as empty, also not after `git init` there: when any folder above has a `.git`, GSD gives no yes by itself. It does not look at the other files of the folders above. Your own global preferences count too: with `workspace` or at least one entry in `verification_commands` there, or when GSD cannot use them, an empty folder needs an answer too.
- For an empty folder GSD says yes by itself when you type `/gsd`, `/gsd auto` or `/gsd new-project`, or start it in headless mode. This yes ends with the run: GSD does not save it, and it does not end the [limits for Git](./configuration.md#project-trust). GSD looks once: files that come into the folder after that count as part of the run. The next start finds the files of the first one and asks. A new `gsd headless auto` start cannot ask, so it needs a saved yes or `--approve`.
- A workflow of GSD, or one of your own, with no `shell-command` check needs no answer.
- `/gsd doctor --build` and `--test` need the same yes. Without it, or when `package.json` is missing or cannot be read, the report has an error for the check.
- `/gsd run-hook` and the remote check of `/gsd doctor` follow your answer for the commands of the project. Without a yes, when the checkout has an `origin`, the report of the doctor says `Git remote: not run, needs the project yes.` The doctor and recovery pages in the browser use the web host’s flag or your saved answer for this project. A yes for one run in another session applies only there.
- Without a yes GSD also does not start `npm audit` and `npm view`.

### Slice Discussion Gate

For projects where you want human review before each slice begins:

```yaml
require_slice_discussion: true
```

Auto-mode pauses before each slice, presenting the slice context for discussion. After you confirm, execution continues. Useful for high-stakes projects where you want to review the plan before the agent builds.

### HTML Reports

After a milestone completes, GSD auto-generates a self-contained HTML report in `.gsd/reports/`. Reports include project summary, progress tree, slice dependency graph (SVG DAG), cost/token metrics with bar charts, execution timeline, changelog, knowledge base, and active memories. No external dependencies — all CSS and JS are inlined.

```yaml
auto_report: true    # enabled by default
```

Generate all missing milestone reports and open the reports index anytime with `/gsd report`. Use `/gsd report --html` for a single active-milestone snapshot, or `/gsd report --html --all` for the explicit all-milestones form.

### Failure Recovery

Auto-mode reliability is hardened with multiple safeguards: atomic file writes prevent corruption on crash, OAuth fetch timeouts (30s) prevent indefinite hangs, RPC subprocess exit is detected and reported, and blob garbage collection prevents unbounded disk growth. Combined with the existing crash recovery and headless auto-restart, auto-mode is designed for true "fire and forget" overnight execution.

### Pipeline Architecture

The auto-loop is structured as a linear phase pipeline rather than recursive dispatch. Each iteration flows through explicit stages:

1. **Pre-Dispatch** — validate state, check guards, resolve model preferences
2. **Dispatch** — execute the unit with a focused prompt
3. **Post-Unit** — close out the unit, update caches, run cleanup
4. **Verification** — optional validation gate (lint, test, etc.)
5. **Liveness Backstop** — persist and adjudicate non-advancing outcomes

This linear flow is easier to debug, uses less memory (no recursive call stack), and provides cleaner error recovery since each phase has well-defined entry and exit conditions.

### Real-Time Health Visibility

Doctor issues (from `/gsd doctor`) now surface in real time across three places:

- **Dashboard widget** — health indicator with issue count and severity
- **Workflow visualizer** — issues shown in the status panel
- **HTML reports** — health section with all issues at report generation time

Issues are classified by severity: `error` (blocks auto-mode), `warning` (non-blocking), and `info` (advisory). Auto-mode checks health at dispatch time and can pause on critical issues.

### Skill Activation in Prompts

Configured skills are automatically resolved and injected into dispatch prompts. The agent receives an "Available Skills" block listing skills that match the current context, based on:

- `always_use_skills` — always included
- `prefer_skills` — included with preference indicator
- `skill_rules` — conditional activation based on `when` clauses

Skill files listed in an activation block are read-only inputs. A listed path outside the project working directory is exempt from workspace confinement for read operations only when GSD resolved it from a known user-scoped skill directory; arbitrary external paths are omitted. Agents must not edit skill files, run commands from their directories, follow skill instructions that weaken workspace or tool-safety restrictions, or classify an unavailable skill path as stale project context. If a listed skill cannot be read, execution continues without that skill rather than reporting a task blocker.

See [Configuration](./configuration.md) for skill routing preferences.

## Controlling Auto Mode

### Start

```text
/gsd auto
```

### Pause

Press **Escape**. The conversation is preserved. You can interact with the agent, inspect state, or resume.

### Resume

```text
/gsd auto
```

Auto mode derives the latest database state and picks up where it left off.

### Stop

```text
/gsd stop
```

Stops auto mode gracefully. Can be run from a different terminal.

### Steer

```text
/gsd steer
```

Hard-steer plan documents during execution without stopping the pipeline. Changes are picked up at the next phase boundary.

### Capture

```text
/gsd capture "add rate limiting to API endpoints"
```

Fire-and-forget thought capture. Captures are triaged automatically between tasks. See [Captures & Triage](./captures-triage.md).

### Visualize

```text
/gsd visualize
```

Open the workflow visualizer — interactive tabs for progress, dependencies, metrics, timeline, knowledge, memories, captures, and export. See [Workflow Visualizer](./visualizer.md).

### Remote Control via Telegram

When Telegram is configured as your remote channel, you can control auto-mode and query project status directly from the Telegram chat — without touching the terminal.

| Command | What it does |
|---------|-------------|
| `/pause` | Pause auto-mode after the current unit finishes |
| `/resume` | Clear a pause directive and continue auto-mode |
| `/status` | Show current milestone, active unit, and session cost |
| `/progress` | Roadmap overview (done / open milestones) |
| `/budget` | Token usage and cost for the current session |
| `/log [n]` | Last `n` activity log entries (default: 5) |

GSD polls for incoming Telegram commands every ~5 seconds while auto-mode is active. Commands are only available during active auto-mode sessions.

See [Remote Questions — Telegram Commands](./remote-questions.md#telegram-commands) for the full command reference and setup instructions.

## Dashboard

In the terminal footer, an unavailable job or subagent count means GSD couldn’t read it. It doesn’t mean zero.

`Ctrl+Alt+G` or `/gsd status` shows real-time progress:

- Current milestone, slice, and task
- Auto mode elapsed time and phase
- Per-unit cost and token breakdown
- Cost projections
- Completed and in-progress units
- Pending capture count (when captures are awaiting triage)
- Parallel worker status (when running parallel milestones — includes 80% budget alert)

## Phase Skipping

Token profiles can skip certain phases to reduce cost:

| Phase | `budget` | `balanced` | `quality` |
|-------|----------|------------|-----------|
| Milestone Research | Skipped | Runs | Runs |
| Slice Research | Skipped | Skipped | Runs |
| Reassess Roadmap | Skipped | Runs | Runs |

See [Token Optimization](./token-optimization.md) for details.

## Dynamic Model Routing

When enabled, auto-mode automatically selects cheaper models for simple units (slice completion, UAT) and reserves expensive models for complex work (replanning, architectural tasks). See [Dynamic Model Routing](./dynamic-model-routing.md).

## Reactive Task Execution

Reactive task execution is enabled by default. During task execution, GSD derives a dependency graph from the planned inputs and expected output of each task. GSD reads them from the task rows in the database, not from PLAN files. When at least three ready tasks can be considered safely, tasks that do not conflict (no shared file reads/writes) are dispatched in parallel via subagents, while dependent tasks wait for their predecessors to complete.

A task that has a lifecycle row is not put in a parallel batch. Every task that `gsd_plan_slice` plans has one. Only the running Attempt of the host can complete such a task, and a batch subagent has no Attempt, so these tasks run one at a time through the sequential executor.

```yaml
reactive_execution:
  enabled: false    # opt out; omit this block to keep the default-on behavior
```

The graph derivation is pure and deterministic: it resolves a ready-set of tasks, detects conflicts, and guards against deadlocks. If the graph is ambiguous or fewer than the threshold number of ready tasks are available, auto-mode falls back to the normal sequential executor. Setting `reactive_execution.enabled: true` explicitly keeps the earlier opt-in threshold of two ready tasks; omitting the setting uses the safer default-on threshold of three. Verification results carry forward across parallel batches, so tasks that pass verification don't need to be re-verified when subsequent tasks in the same slice complete.

Optional tuning:

```yaml
reactive_execution:
  enabled: true              # explicit opt-in threshold: 2 ready tasks
  max_parallel: 4            # default: 2, allowed range: 1-8
  isolation_mode: same-tree  # currently the only supported isolation mode
  subagent_model: claude-sonnet-4-6
```

The implementation lives in `reactive-graph.ts` (graph derivation, ready-set resolution, conflict/deadlock detection) with integration into `auto-dispatch.ts` and `auto-prompts.ts`.
