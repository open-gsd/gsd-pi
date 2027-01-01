# Commands Reference

## Session Commands

| Command | Description |
|---------|-------------|
| `/gsd` | Step mode — execute one unit at a time, pause between each |
| `/gsd next` | Explicit step mode (same as `/gsd`) |
| `/gsd auto` | Autonomous mode — research, plan, execute, commit, repeat |
| `/gsd auto --resume-wedge <id>` | Resume the currently open liveness wedge; its originating guard must be clear before auto mode re-enters |
| `/gsd auto --auto-recover` | With native operator approval, automatically resume eligible mechanical retry pauses up to three times in this run; human gates remain enforced |
| `/gsd quick [--discuss] [--research] [--validate] [--full] <task>` | Execute a quick task with GSD guarantees; optionally add discussion, research, plan checking, and post-execution verification (`--full` enables all three stages) |
| `/gsd do <text>` | Route freeform text to the right GSD command |
| `/gsd stop` | Stop auto mode gracefully |
| `/gsd pause` | Pause auto-mode (preserves state, `/gsd auto` to resume) |
| `/gsd blocker inspect <id>` | Read-only eligibility, blocker/pause identity and revision/authority fences; RPC permitted |
| `/gsd blocker resolve <id> resolved <reason...>` | Human terminal only: requires evidence and confirmation; atomically clears only an eligible auto-pause blocker and its associated pause, never a Task or resumed work |
| `/gsd steer` | Hard-steer plan documents during execution |
| `/gsd discuss` | Discuss architecture and decisions (stop auto-mode first with `/gsd stop`) |
| `/gsd status` | Open the status dashboard |
| `/gsd widget` | Cycle dashboard widget: full / small / min / off |
| `/gsd notifications` | View, filter, and clear persistent notification history |
| `/gsd queue` | Queue and reorder future milestones (`pending`, `queued`, and legacy `planned`; safe during auto mode) |
| `/gsd capture` | Fire-and-forget thought capture (works during auto mode) |
| `/gsd triage` | Manually trigger triage of pending captures |
| `/gsd debug` | Create and inspect persistent /gsd debug sessions |
| `/gsd debug list` | List persisted debug sessions |
| `/gsd debug status <slug>` | Show status for one debug session slug |
| `/gsd debug continue <slug>` | Resume an existing debug session slug |
| `/gsd debug --diagnose` | Inspect malformed artifacts and session health (`--diagnose [<slug> \| <issue text>]`) |
| `/gsd dispatch` | Dispatch a specific phase directly (research, plan, execute, complete, validate, reassess, uat, replan) |
| `/gsd verdict <pass\|needs-attention\|needs-remediation>` | Override an unadopted compatibility milestone's recorded validation verdict with an explicit rationale; adopted milestones must rerun canonical validation with current evidence |
| `/gsd uat-answer <accept\|reject> --rationale "..."` | Answer an open subjective UAT question. Only this command records Human Acceptance; the agent has no tool for it. It records an answer only when you type it in the terminal UI: an RPC or headless session (`gsd headless`, the MCP `gsd_execute` tool, the web UI) can list the open questions but cannot answer. Run it with no arguments to list the open questions; add `--question <id>` when more than one is open |
| `/gsd history` | View execution history (supports `--cost`, `--phase`, `--model` filters) |
| `/gsd usage` | Show current LLM context-window usage and session token totals |
| `/gsd session-report` | Show session cost, tokens, and work summary (`--json`, `--save`) |
| `/gsd forensics` | Full-access GSD debugger — structured anomaly detection, unit traces, and LLM-guided root-cause analysis for auto-mode failures |
| `/gsd cleanup` | Clean up GSD state files and stale worktrees; `/gsd cleanup quick` merges the quick task of a session that no longer runs |
| `/gsd closeout` | Recover failed git closeout actions (`status`, `retry`, `resolve`) |
| `/gsd worktree` (`/gsd wt`) | Manage GSD worktrees from the TUI |
| `/gsd visualize` | Open workflow visualizer (progress, timeline, deps, metrics, health, agent, changes, knowledge, memories, captures, export) |
| `/gsd brief <mode> [topic] [--slides]` | Generate a self-contained visual HTML brief. Modes: `diagram`, `plan`, `diff`, `recap`, `table`, `slides`. |
| `/gsd report` | Generate HTML reports for all milestones and open the reports index in a browser |
| `/gsd report --html` | Generate self-contained HTML report for current or completed milestone |
| `/gsd report --html --all` | Generate retrospective reports for all milestones at once |
| `/gsd update` | Update GSD in-session |
| `/gsd upgrade` | Alias for `/gsd update` |
| `/gsd knowledge` | Add persistent project knowledge. Rules, patterns and lessons are stored as memories with a K/P/L id; `KNOWLEDGE.md` is rendered from the database after each capture and on rebuild. |
| `/gsd memory` | Query and forget project memories |
| `/gsd eval-review <sliceId>` | Audit a slice's AI evaluation strategy and write a scored `EVAL-REVIEW.md` for the slice. Flags: `--force` overwrites; `--show` prints the existing audit. See [eval-review](eval-review.md). |
| `/gsd extract-learnings <MID>` | Extract structured Decisions, Lessons, Patterns, and Surprises from a completed milestone — writes `<MID>-LEARNINGS.md` audit trail, persists durable knowledge through the memory/decision stores, and renders each captured Pattern and Lesson into `.gsd/KNOWLEDGE.md`. Runs automatically at milestone completion. |
| `/gsd fast` | Show or save the service tier preference (`on`, `off`, `flex`). This version [ignores the saved setting](./configuration.md#service_tier-context_window_override-and-safety_harness) |
| `/gsd rate` | Rate last unit's model tier (over/ok/under) or reset the routing history — improves adaptive routing |
| `/gsd changelog` | Show categorized release notes |
| `/gsd logs` | Browse activity logs, debug logs, exec output logs, and metrics |
| `/gsd logs clear` | Remove old activity and debug logs. If GSD names a link, see [The `.gsd` folder](./configuration.md#the-gsd-folder) |
| `/gsd remote` | Control remote auto-mode |
| `/gsd help` | Categorized command reference with descriptions for all GSD subcommands |

`/gsd discuss` supports optional direct targets: `/gsd discuss M014`, `/gsd discuss M014/S03`, `/gsd discuss --milestone M014`, and `/gsd discuss --slice M014/S03`.

Quick-task right-sizing flags are composable. Use `--discuss` to surface design choices before planning, `--research` to investigate approaches first, and `--validate` to add plan checking and independent post-execution verification. Passing all three is equivalent to `--full`; passing none preserves the lightweight quick-task flow.

With `git.isolation` set to `branch` or `worktree`, a quick task runs on its own `gsd/quick/*` branch. Only the session that owns it merges that branch by itself, at the end of the turn, also after you reload or resume that session. Every other session changes nothing: it tells you once which quick task is open and what to do, and it cannot start a second one (`gsd headless quick` exits with code 10). In a project inside another repository, GSD makes a branch for a workflow or a quick task only with a [yes for the project](./configuration.md#project-trust). Without it, GSD works on the current branch. GSD merges a quick task there by itself only with that yes too. Without it, the task stays open: give the yes and resume the session, or merge the task as described below.

After a crash gsd does not merge the task by itself. When its session no longer runs, you can do one of the following:

- For an interrupted headless task with no commit or summary, [retry the task](#retry-an-interrupted-quick-task) in a new session.
- Resume that session with the command that gsd shows: `gsd --session "<session file>"`. It merges at the end of its next turn. gsd shows this command only when the session was saved. `gsd headless --resume` does not find a session that was started by `gsd headless quick`.
- Run `/gsd` and select **Merge quick task**. Without a screen, use `gsd headless cleanup quick` (exit code 10 when the merge is blocked). gsd then merges the committed work and leaves uncommitted changes in the checkout. Do this in the checkout of the task: for a quick task that was started in a GSD worktree, that is the worktree, and gsd names it when you are somewhere else. gsd cannot check that the session is really gone, so do not use this while the task still runs.

If gsd cannot finish a merge, it says why and keeps the branch. After a merge conflict, solve the conflict, commit the result, and then delete the quick branch; until you do, no new quick task can start. You can also merge the quick branch yourself and then delete it. When the quick branch is gone, the task is closed and the next quick task can start.

Finish open quick tasks before updating from 1.23.0. Restart all sessions after updating because an older session can still merge a running task. If the old session has stopped and left a task open, use the manual merge above.

## Visual Briefs

`/gsd brief` asks the agent to gather evidence and write a single responsive HTML artifact for visual review, planning, recap, or presentation. Usage:

```text
/gsd brief <diagram|plan|diff|recap|table|slides> [topic] [--slides]
```

Modes:

| Mode | Use it for |
|------|------------|
| `diagram` | System, architecture, flow, state, data, or process diagrams. If the first argument is not a known mode, GSD treats the whole request as a diagram topic. |
| `plan` | Visual implementation plans with scope, likely files, edge cases, risks, and tests. |
| `diff` | Visual reviews of current staged and unstaged repository changes. If no topic is supplied, it reviews the current repository changes. |
| `recap` | Context-switching project recaps. If no topic is supplied, it recaps the current project. |
| `table` | Dense comparisons, audits, matrices, and status reports as readable HTML tables. |
| `slides` | A concise visual deck. Passing `--slides` with another mode also requests slide-deck output. |

Artifacts are written under the GSD agent directory's `diagrams/` folder with a descriptive kebab-case `.html` filename. The generated file is self-contained with embedded CSS and minimal JavaScript; it may use CDN libraries such as Mermaid for diagrams, but must keep useful written context if a CDN fails.

After writing the file, GSD attempts to open it in a browser using the local platform opener (`open` on macOS, `xdg-open` on Linux, or `cmd /c start` on Windows). If browser opening is unavailable or fails, the command reports the absolute file path.

## Configuration & Diagnostics

| Command | Description |
|---------|-------------|
| `/gsd prefs` | Model selection, timeouts, budget ceiling |
| `/gsd model` | Switch the active session model or open a picker |
| `/gsd mode` | Switch workflow mode (solo/team) with coordinated defaults for milestone IDs, git commit behavior, and documentation |
| `/gsd config` | (deprecated) Set tool API keys — use `/gsd keys` (tool keys) or `/gsd setup` (provider wizard) instead |
| `/gsd keys` | API key manager — list, add, remove, test, rotate, doctor |
| `/gsd attention` | Review blockers, pauses and open questions in the terminal without resolving them. An unavailable database doesn’t mean everything is clear. |
| `/configs` | See discovered MCP servers, including `mcp_servers` in user and project `.codex/config.toml` files. The report omits URLs and command arguments. |
| `/gsd doctor` | Check project health. If you see `slice_copy_under_milestone_name`, [check the old copy](./troubleshooting.md#gsd-doctor-reports-slice_copy_under_milestone_name). If the plan layout is stuck, preview `/gsd doctor rescue` first. Regular fixes are disabled until it’s resolved. |
| `/gsd doctor --build`, `/gsd doctor --test` | Also run the `build` or `test` script of `package.json`. This needs your [yes for the project](./auto-mode.md#commands-need-your-yes): a terminal asks when there is no answer, and a check that has no yes is reported as an error. `gsd headless doctor` takes both options, and such an error gives exit code `1` |
| `/gsd doctor resolve-evidence <evidence-id> --action=<discard\|preserve\|restore> --consent=<printed-consent>` | Resolve retained projection evidence using the exact ID and action-specific consent printed by `/gsd doctor` |
| `/gsd doctor rescue` | Repair a project that is stuck between the old and the new file layout. The first run changes no project file and prints a plan and a command with `--consent=`; that exact command does the repair. In headless mode use `gsd headless doctor rescue` with the same option. See [Troubleshooting](./troubleshooting.md#project-is-stuck-between-two-file-layouts) |
| `/gsd inspect` | See the schema version after opening the database, row counts, recent decisions and requirements. |
| `/gsd show-config` | Show effective configuration, including models, routing, and toggles |
| `/gsd init` | Project init wizard — detect, configure, bootstrap `.gsd/`; if `.gsd/` already exists, opens an "Already Initialized" menu with `Re-configure preferences`, `Suggest & install skills`, or `Cancel` |
| `/gsd setup` | Global setup status and configuration |
| `/gsd onboarding` | Re-run the setup wizard (`--resume`, `--reset`, `--step <name>`) |
| `/gsd mcp` | Manage MCP servers (`status`, `check`, `discover`, `test`, `enable`, `disable`, `import`, `delete`, `init`) |
| `/gsd context` | Show a context breakdown chart for skills, injections, history, and MCP tool schema usage |
| `/gsd skill-health` | Skill lifecycle dashboard — usage stats, success rates, token trends, staleness warnings |
| `/gsd skill-health <name>` | Detailed view for a single skill |
| `/gsd skill-health --declining` | Show only skills flagged for declining performance |
| `/gsd skill-health --stale N` | Show skills unused for N+ days |
| `/gsd hooks` | Show configured post-unit and pre-dispatch hooks |
| `/gsd run-hook` | Manually trigger a specific hook |
| `/gsd migrate` | Preview the migration of a v1 `.planning` directory to `.gsd` format, then approve the exact hash shown with `/gsd migrate --preview=<sha256>` |
| `/gsd recover` | Review the legacy Markdown import, then copy the full approval command with its hash and any `--choice` options |
| `/gsd recover <recoveryActionId>` | Resume one repaired Task recovery abort or remediation after supplying repair and verification evidence |
| `/gsd rebuild markdown` | Preserve externally edited modeled projections under `.gsd/quarantine/projections/`, then rebuild from the canonical database without importing markdown |
| `/gsd db bind` | Make this checkout the one the project database belongs to, after the bound checkout was moved or deleted; see [Working in Teams](working-in-teams.md#2-know-what-is-shared) |
| `/gsd db start-empty` | Start from an empty database on purpose, when GSD refuses a fresh clone with `authority-missing` and you do not want to import the tracked markdown with `/gsd recover`. The choice is stored in the database. No file is changed; see [Working in Teams](working-in-teams.md#importing-committed-planning-changes) |
| `/gsd db adopt` | Preview the one-time lifecycle backfill for a database made by an older GSD: each milestone, slice and task row with no lifecycle row, and the rule that will adopt it. Unknown statuses are listed and block the run. Rows that are open work under a milestone or slice that is already completed are listed and will be adopted as cancelled. Rows already adopted as cancelled with no Waiver are counted, and so are completions that an import adopted and that have no stored `unverified-legacy` evidence marker yet. While the Restore Window of the last import is open, the markers wait: when they are the only pending work, the preview says so, and `--apply` writes nothing, so the import can still be restored. When rows with no lifecycle row or adopted cancellations with no Waiver are also pending, the preview states that `--apply` closes the Restore Window of the import. GSD runs this backfill by itself the first time it opens a database made by an older GSD, and then advances the Authority Epoch. It writes a verified backup beside the database first. Set the environment variable `GSD_AUTHORITY_CUTOVER=0` to turn this off; the opt-out is kept for one release. That run changes nothing and lists the rows when a row has an unknown status, when a completion has no evidence, or when open work is under a completed or skipped milestone or slice. Use the command then: fix each unknown status, read the preview, and run `--apply`. The next open advances the Authority Epoch. |
| `/gsd db adopt --apply` | Write a verified backup beside the database, then adopt every such row in one operation. Skipped and deferred rows, and open rows under a completed parent, become cancelled with a Waiver; a row already adopted as cancelled with no Waiver gets one; a completion that an import adopted gets its `unverified-legacy` evidence marker and stays completed; while the Restore Window of the last import is open and the markers are the only pending work, nothing is written; with other pending work the operation runs and closes that Restore Window; a completion with no evidence becomes open work again, except under a completed parent, where it stays completed as unverified legacy and is listed. Roll back with `/gsd db restore-backup`; a backup taken before the Authority Epoch advanced is refused |
| `/gsd db restore-backup` | List pre-upgrade database copies and their versions. [Review the restore steps](./troubleshooting.md#restoring-the-database-after-an-upgrade) before replacing the database. |
| `/gsd db prune-quarantine` | Stop auto mode first. List copies in `.gsd/quarantine/projections/`. Save any edits you need before adding `--apply` to permanently delete those copies. |
| `/gsd language <language\|off\|clear>` | Set or clear the global response language |

Use `/gsd run-hook <hook-name> <unit-type> <unit-id>` to trigger a configured hook. The hook sends its prompt to the model. Run `/gsd run-hook` without arguments for the supported unit types. The ID must match the selected type's scope: for example, `review complete-milestone M001`, `review plan-slice M001/S01`, or `review execute-task M001/S01/T01` after `/gsd run-hook`. Unique milestone IDs such as `M001-abc123` also work, including within slice and task IDs. Unsupported unit types are rejected with the supported-type list; an invalid ID reports the expected format for its type before the hook is triggered. The command follows your [answer for the commands of the project](./auto-mode.md#commands-need-your-yes): a terminal asks when there is none, and a headless run without a yes ends with exit code `10`.

The two `/gsd recover` forms serve different recovery domains. Use the no-argument command (and its `--preview`, `--application`, and related flags) only for the evidence-bound legacy markdown/database import flow. When auto mode reports a terminal Task recovery abort or a settled Task with a current `remediate` Recovery Action, repair the underlying defect and run `/gsd recover <recoveryActionId>`. GSD checks that the action is still eligible, prompts for a nonblank repair summary and concrete verification evidence, and authorizes exactly one fresh lineage-linked retry; it does not run that retry itself, so rerun `/gsd auto` after the command succeeds. Stale actions, duplicate authorizations, open blockers, and actions superseded by later Attempts remain rejected.

## Milestone Management

| Command | Description |
|---------|-------------|
| `/gsd new-project [--deep]` | Bootstrap a new project; `--deep` enables staged project-level discovery |
| `/gsd new-milestone [--deep]` | Create a new milestone; `--deep` opts the project into deep planning mode |
| `/gsd skip` | Cancel a slice or task with a Waiver so auto-mode does not dispatch it |
| `/gsd undo` | Show the exact effect of an undo of the last completed unit recorded in the database; `/gsd undo --force` then reopens that task, slice, or milestone and stages a revert of its git commits. A unit of any other type is refused |
| `/gsd undo-task` | Reopen a terminal task through canonical DB recovery authority, then refresh projections |
| `/gsd reset-slice` | Reopen the full terminal slice and every terminal task in one guarded database operation, preserve prior execution history, then refresh readable status |
| `/gsd park` | Park a milestone — skip without deleting |
| `/gsd unpark` | Reactivate a parked milestone |
| `/gsd discard <milestone-id>` | Confirm and discard one milestone: it is cancelled in the database (kept as a tombstone) and its files are removed |
| `/gsd rethink` | Conversational project reorganization — reorder, park, discard, or add milestones |
| Discard milestone | Available via `/gsd` wizard → "Milestone actions" → "Discard"; completed or closed milestones are refused |

Milestone and slice titles created during planning must not contain forward slash (`/`), en dash, or em dash characters. GSD reserves those characters as state-document delimiters, so `plan-milestone` rejects titles that include them.

### Lifecycle safety

Slice completion succeeds only after every Task has durable proof. Skip preserves
completed work, safely stops unfinished work, and records the decision to treat
the skipped Slice as a satisfied dependency. Reset revokes that decision, is
intentionally all-or-nothing, and keeps prior
Attempts, verification, and dispatch history. If later Slices have already
started or completed, reset those downstream Slices first.

If GSD says the readable status update is pending repair, the database change
succeeded but a SUMMARY, UAT, PLAN, ROADMAP, or STATE file could not be
refreshed. Repair the filesystem obstruction, then run `/gsd doctor fix` or
`/gsd rebuild markdown`; do not edit Markdown to change status. Hosts that
preserve the original private invocation identity may instead perform an exact
retry. Adopted Milestone validation, completion, and full-redo reopen use the
same atomic receipt contract. An exact retry can repair projection delivery
only while its operation still owns the current lifecycle head; a historical
receipt reports `duplicate` and `superseded` and cannot overwrite newer status.

## Parallel Orchestration

| Command | Description |
|---------|-------------|
| `/gsd parallel start` | Analyze eligibility, confirm, and start workers |
| `/gsd parallel status` | Show all workers with state, progress, and cost |
| `/gsd parallel stop [MID]` | Stop all workers or a specific milestone's worker |
| `/gsd parallel pause [MID]` | Pause all workers or a specific one |
| `/gsd parallel resume [MID]` | Resume paused workers |
| `/gsd parallel merge [MID]` | Merge completed milestones back to main |

See [Parallel Orchestration](./parallel-orchestration.md) for full documentation.

## Shipping, Backlog, And Codebase Helpers

| Command | Description |
|---------|-------------|
| `/gsd ship` | Create a PR from milestone artifacts and open it for review (`--dry-run`, `--draft`, `--base`, `--force`) |
| `/gsd pr-branch` | Create a clean PR branch filtering `.gsd/` commits (`--dry-run`, `--name`) |
| `/gsd backlog` | Manage backlog items (`add`, `promote`, `remove`, `list`) |
| `/gsd add-tests` | Generate tests for completed slices |
| `/gsd scan` | Run a rapid codebase assessment (`--focus tech`, `arch`, `quality`, `concerns`, `tech+arch`) |
| `/gsd codebase` | Generate, refresh, and inspect the `.gsd/CODEBASE.md` cache (`generate`, `update`, `stats`); parent workspaces include declared child repositories under repo-labeled sections |

## Additional Prompt-Driven Workflows

These commands are native GSD workflows surfaced in `/gsd help full`. They dispatch purpose-built prompts against the milestone, slice, and `.gsd/` model instead of acting as aliases.

| Command | Description |
|---------|-------------|
| `/gsd explore [topic]` | Socratic ideation before committing an idea to backlog, knowledge, research, spike, sketch, or a milestone |
| `/gsd spike [idea]` | Focused throwaway experiment; supports `--quick`, `--text`, and frontier mode |
| `/gsd sketch [idea]` | UI/design exploration with throwaway HTML mockups; supports `--quick`, `--text`, and frontier mode |
| `/gsd map-codebase` | Generate structured codebase reference docs under `.gsd/codebase/`; supports `--paths` and `--focus` |
| `/gsd docs-update` | Generate, update, or verify project docs against live code; supports `--force` and `--verify-only` |
| `/gsd graphify` | Build, query, inspect, or diff a lightweight knowledge graph under `.gsd/knowledge/` |
| `/gsd stats` | Display project statistics, milestones, slices, git metrics, and timeline |
| `/gsd progress` | Summarize recent work and next steps; `--next` dispatches `/gsd next`, and `--do "..."` routes through `/gsd do` |
| `/gsd health` | Check `.gsd/` integrity; supports `--repair` and `--context` |
| `/gsd surface` | Manage which skills and extensions are surfaced in the session |
| `/gsd code-review` | Review changed source diff-first for bugs, security, and quality; supports `--depth`, `--files`, and `--fix` |
| `/gsd review` | Peer-review recent work across reviewer perspectives; external reviewer flags are simulated in-prompt when unavailable |
| `/gsd audit-milestone` | Verify a milestone met its definition of done |
| `/gsd audit-uat` | Audit outstanding UAT/verification items; supports `--verify` |
| `/gsd audit-fix` | Classify and remediate audit findings; supports `--source`, `--severity`, `--max`, and `--dry-run` |
| `/gsd ui-review` | Run a retroactive six-pillar visual audit for frontend work |
| `/gsd secure-phase` | Verify threat mitigations for completed work |
| `/gsd validate-phase` | Audit and fill validation or test coverage gaps |
| `/gsd verify-work` | Run conversational UAT of built features |
| `/gsd plan-review-convergence` | Iterate a plan through review cycles until concerns resolve |
| `/gsd discuss-phase` | Gather milestone or slice context through adaptive questioning |
| `/gsd plan-phase` | Create a detailed slice plan with a verification loop |
| `/gsd execute-phase` | Execute slice tasks with wave-based parallelization |
| `/gsd spec-phase` | Clarify what a milestone delivers, with ambiguity scoring |
| `/gsd mvp-phase` | Plan a milestone as a vertical MVP slice |
| `/gsd ui-phase` | Produce a UI design contract (`UI-SPEC`) for frontend milestones |
| `/gsd ai-integration-phase` | Produce an AI design contract (`AI-SPEC`) for AI milestones |
| `/gsd ultraplan-phase` | Run an extended-reasoning planning pass, review, then import |
| `/gsd autonomous` | Continuously run the remaining lifecycle work with explicit phase ceremony |
| `/gsd pause-work` | Create a context handoff when pausing mid-stream |
| `/gsd resume-work` | Resume work with full context restoration |
| `/gsd manager` | Open a command-center workflow for multiple milestones |
| `/gsd phase` | Manage milestone queue ordering; structural actions route to existing GSD commands |
| `/gsd thread` | Manage persistent context threads for cross-session work |
| `/gsd workstreams` | Manage parallel workstreams through `/gsd parallel` |
| `/gsd workspace` | Manage isolated workspaces through `/gsd worktree` |
| `/gsd milestone-summary` | Generate a project or milestone summary for onboarding |
| `/gsd review-backlog` | Review and promote backlog items to milestones |
| `/gsd inbox` | Triage GitHub issues and PRs against project conventions |
| `/gsd import` | Ingest external plans with conflict detection |
| `/gsd ingest-docs` | Bootstrap or merge `.gsd/` state from existing ADRs, PRDs, specs, or docs |
| `/gsd profile-user` | Generate and persist a developer behavior profile |
| `/gsd settings` | Configure workflow toggles and model profile |
| `/gsd ns-context`, `/gsd ns-ideate`, `/gsd ns-manage`, `/gsd ns-project`, `/gsd ns-review`, `/gsd ns-workflow` | Namespace grouping commands from older command sets; each redirects to `/gsd help` because GSD uses a flat command list |

## Graph Surfaces

GSD ships several graph features with similar names but separate contracts. They have different producers, storage, and authority; a shared name does not imply a shared schema, and none of them is a runtime call graph.

| Surface | Entry points | Graph content | Producer | Storage |
|---------|--------------|---------------|----------|---------|
| Prompt knowledge graph | `/gsd graphify` | Codebase entities and static relationships (`nodes.md`, `edges.json`), grounded in `.gsd/CODEBASE.md` and project memories | An agent run executing the `graphify` prompt | `.gsd/knowledge/` |
| Project workflow graph | `gsd graph <subcommand>`; `gsd_graph` on the standalone MCP server | Milestone, slice, task, state, and knowledge nodes from GSD workflow data | Deterministic build, no model involved | `.gsd/graphs/graph.json` |
| Memory relationship graph | `gsd_graph` in a native session; `gsd_memory_graph` on the standalone MCP server | Edges between rows of the project `memories` table, stored in `memory_relations` | Deterministic query tool | GSD project database |
| External source graph | None — proposed only, not installed | Would model relationships in selected source code | No accepted provider or schema exists today | None |

Boundary notes:

- `/gsd graphify` is a prompt workflow, not a tool call. Dispatching it creates `.gsd/knowledge/` when the directory is missing and starts an agent run — including for `status`, so it is not a side-effect-free probe. Edges are static source facts, not runtime evidence: an `import` alone does not prove a `calls` edge. Builds preserve human-added annotations where possible and stamp the HEAD commit, noting whether the working tree was dirty or had untracked sources; `status` reports stale or unknown freshness rather than declaring a dirty-tree graph current. `build` rewrites the graph pair; `query`/`status`/`diff` only read it.
- The project workflow graph is database-first: milestone, slice, task, state, and knowledge nodes come from the workflow database. The `.gsd/` projections (STATE.md, milestone ROADMAPs, slice PLANs, KNOWLEDGE.md) are parsed when the database is unavailable or cannot be opened — including when the runtime bridge is not configured. LEARNINGS text is still read from files for learning nodes. It models workflow entities, not source-code relationships. `build` writes `.gsd/graphs/graph.json` atomically and reports its source (`readMetadata` on the MCP build response, `source` in CLI output); `query`/`status`/`diff` are read-only, and `status` reports the graph stale when it was built more than 24 hours ago. The CLI refuses `gsd graph build` against a project whose database schema is newer than the installed GSD.
- The memory relationship graph owns a different `gsd_graph`: in a native session the name belongs to the memory tool, which walks the `memory_relations` edges of the project database in both directions; its `build` mode is a placeholder that rebuilds nothing today. It is read-only. The standalone MCP server renames it to `gsd_memory_graph` and uses `gsd_graph` for the project workflow graph instead.
- On `gsd --mode mcp`, session tools and workflow adapter tools merge by name with session tools first: with the GSD extension loaded, `gsd_graph` is the memory graph, and the adapter's project-graph tool of the same name is not exposed.
- Graph evidence is navigation context. It does not verify work, approve lifecycle transitions, or replace tests.

## Workflow Templates

| Command | Description |
|---------|-------------|
| `/gsd start` | Start a workflow template (bugfix, spike, feature, hotfix, refactor, security-audit, dep-upgrade, full-project) |
| `/gsd start resume` | Resume an in-progress workflow |
| `/gsd templates` | List available workflow templates |
| `/gsd templates info <name>` | Show detailed template info |

## Custom Workflows

The unified plugin system. Every workflow — bundled, user-authored, or
remotely installed — is discoverable via `/gsd workflow <name>` and declares
one of four execution modes:

| Mode              | What it does                                                                              |
|-------------------|-------------------------------------------------------------------------------------------|
| `oneshot`         | Prompt-only, no state, no branch. For reviews, triage, changelog generation.              |
| `yaml-step`       | Full engine with step rows in the database, iterate, and shell-verify. For fan-out batch work. |
| `markdown-phase`  | Multi-phase with STATE.json + phase-approval gates. For release, performance audit.       |
| `auto-milestone`  | Hooks into the full `/gsd auto` pipeline. Reserved for `full-project`.                    |

### Discovery order (project > global > bundled)

1. `.gsd/workflows/<name>.{yaml,md}` — project-local, checked into the repo. Needs the [yes for the project](./configuration.md#project-trust).
2. `~/.gsd/workflows/<name>.{yaml,md}` — global, private to the machine.
3. Bundled — ships with GSD (see the full list with `/gsd workflow`).

Legacy `.gsd/workflow-defs/` YAML definitions are still picked up for
backwards compatibility. They need the yes for the project too.

Without a yes, `/gsd workflow` and `/gsd start` use the workflows of GSD and your
own. When only the project has a workflow of that name, `/gsd workflow <name>`
starts nothing and says how to give a yes. In headless mode the exit code is
then `10`.

### Commands

| Command | Description |
|---------|-------------|
| `/gsd workflow` | List all discoverable plugins, grouped by mode |
| `/gsd workflow <name> [args]` | Run a plugin directly (resolved via precedence chain) |
| `/gsd workflow info <name>` | Show plugin metadata — source, mode, phases, path |
| `/gsd workflow new` | Create a new workflow definition (via the `create-workflow` skill) |
| `/gsd workflow install <source>` | Install a plugin from `https://...`, `gist:<id>`, or `gh:owner/repo/path[@ref]`. With `--project` it needs the yes for the project, like `gsd install --local` |
| `/gsd workflow uninstall <name>` | Remove an installed plugin and its provenance record |
| `/gsd workflow run <name> [k=v]` | Run a YAML workflow. For a Markdown plugin use `/gsd workflow <name>`. |
| `/gsd workflow list` | List YAML workflow runs (history) |
| `/gsd workflow validate <name>` | Validate a YAML definition |
| `/gsd workflow pause` | Pause custom workflow auto-mode |
| `/gsd workflow resume` | Resume paused custom workflow auto-mode |
| `/gsd workflow resume <name>/<timestamp>` | Resume a YAML run by the name and timestamp that `/gsd workflow list` shows, also after a crash |
| `/gsd workflow approve <name>/<timestamp> <step>` | Approve a step that paused for your review (a `human-review` or `prompt-verify` step), then resume the run |

A YAML run is stored in the project database. `DEFINITION.yaml`, `GRAPH.yaml`
and `PARAMS.json` in `.gsd/workflow-runs/<name>/<timestamp>/` are renders of
it: GSD writes them again after each step and does not read your edits. A run
directory from an older release has no database rows: `/gsd workflow list`
shows it as not imported, and GSD imports it before it runs the next step.

A step with a `human-review` or `prompt-verify` policy pauses the run after it
runs. Review its output, approve it with
`/gsd workflow approve <name>/<timestamp> <step>`, and resume the run. The
approval is stored with the run; the step does not run again. A step that
failed a check cannot be approved: resume the run and the step runs again.

No step of a stored run runs after a no for the project, or when GSD cannot read
the saved answers. Otherwise a run continues when the project has a yes for its
files, or when its definition is what the workflow of GSD, or your own file,
gives now with the parameters of the run. A run with a `shell-command` check
also needs the yes for the commands. GSD imports a run directory from an older
release only with a yes for the project's files.

In a workflow that uses `artifact_dir`, the folder stays inside the project: the value
is a path relative to the project folder, without `..`, and links in it do not lead out
of the project. For example, `.gsd/workflows/reviews/`. A `markdown-phase` workflow with
another value does not start.

### Bundled plugins

- **Phased (`markdown-phase`)**: `bugfix`, `small-feature`, `spike`, `hotfix`,
  `refactor`, `security-audit`, `dep-upgrade`, `release`, `api-breaking-change`,
  `performance-audit`, `observability-setup`, `ci-bootstrap`.
- **Oneshot**: `pr-review`, `changelog-gen`, `issue-triage`, `pr-triage`,
  `onboarding-check`, `dead-code`, `accessibility-audit`.
- **YAML engine (`yaml-step`)**: `test-backfill`, `docs-sync`, `rename-symbol`,
  `env-audit`.
- **Auto-milestone**: `full-project` (reached via `/gsd start full-project` or
  `/gsd auto`).

### Authoring a custom plugin

Run `/gsd workflow new <name>` to scaffold via the `create-workflow` skill.
Plugins are plain YAML (`.yaml`) or markdown (`.md`) files. See
`src/resources/extensions/gsd/workflow-templates/` for bundled examples.

## Extensions

| Command | Description |
|---------|-------------|
| `/gsd extensions list` | List all extensions and their status. Installed entries show `[user]` or `[project]` plus the install source; project entries are limited to the current project. |
| `/gsd extensions enable <id>` | Enable a disabled extension |
| `/gsd extensions disable <id>` | Disable an extension |
| `/gsd extensions info <id>` | Show extension details |
| `/gsd extensions install <spec>` | Install a user extension. `<spec>` is an npm package, a git URL, or a local path. Restart GSD to activate. |
| `/gsd extensions uninstall <id>` | Remove a user or current-project extension. Package-managed entries remove the underlying shell package; direct installs warn if other extensions depend on them. |
| `/gsd extensions update [id]` | Update a single user or current-project npm extension to its latest version, or all applicable entries when `id` is omitted. Package-managed entries update through the shell package manager. Git/local installs are skipped — reinstall to update. |
| `/gsd extensions validate <path>` | Validate an extension package directory against the manifest schema before publishing or installing. |

Install sources are auto-detected: starts with `http(s)://` or ends with `.git` → git clone; contains `/` or `.` and exists on disk → local copy; otherwise → `npm pack`. Installed extensions land in `~/.gsd/extensions/<id>/` and the registry records the source so `update` can re-fetch.

`/gsd extensions install` takes npm packages with your own npm settings, not with the `.npmrc` of the project. When that file names another registry for the package, GSD installs nothing and asks you to check the registry. This also applies to [skill packs](./skills.md#onboarding-catalog).

`gsd install --local` and `gsd remove --local` change the project, so they need a [yes for the project](./configuration.md#project-trust): a saved one, or `gsd --approve install --local <source>`.

Shell package commands use the same extension registry. A successful `gsd install <source>` registers extension manifests from that package as user entries; adding `--local` registers them as project entries for the current project. `gsd remove` unregisters the matching entries from the same scope. This keeps `gsd list` and `/gsd extensions list` in sync regardless of which install route you use.

Use a local interactive terminal for Mac desktop tools. They’re unavailable in headless, RPC, print and child processes.

## cmux Integration

| Command | Description |
|---------|-------------|
| `/gsd cmux status` | Show cmux detection, prefs, and capabilities |
| `/gsd cmux on` | Enable cmux integration |
| `/gsd cmux off` | Disable cmux integration |
| `/gsd cmux notifications on/off` | Toggle cmux desktop notifications |
| `/gsd cmux sidebar on/off` | Toggle cmux sidebar metadata |
| `/gsd cmux splits on/off` | Toggle cmux visual subagent splits |
| `/gsd cmux vault on/off` | Toggle optional Vault metadata and active-session registration (default off) |
| `/gsd cmux resume on/off` | Allow cmux-trusted automatic restore for exact GSD sessions (default off) |

### Exact GSD session restore

Enable the optional restore policy with `/gsd cmux resume on`, or under
`/gsd prefs` → **Integrations**. It is off by default and independent of Vault
metadata. It permits GSD to retain a binding that cmux marks for automatic
restore. With resume off, a Vault-owned binding remains manual; if cmux reports
that it would auto-run, GSD clears it and withholds that update's Vault
metadata rather than violate the opt-out.

The binding captures the active native session file, session ID, working
directory and GSD launcher. It restores through GSD's `--resume-exact` path,
not stock `pi --session` or `--continue`; it does not scan other sessions,
copy session files, or include transcript/auth-file contents. Explicit
`GSD_HOME` is preserved without dumping the process environment.

cmux stores custom surface bindings as manual commands unless its trusted-prefix
policy approves them. Automatic restore also follows **Settings > Terminal >
Resume Agent Sessions**. GSD never approves a command prefix or bypasses cmux's
policy; an untrusted binding remains manually restorable. When `/gsd cmux resume
off`, GSD clears any binding cmux reports as automatic. A binding owned by a
different agent is never replaced, and GSD never falls back to stock Pi. Clear
an obsolete conflicting binding in cmux before enabling GSD restore. See cmux's
[session restore documentation](https://cmux.com/docs/session-restore.md).

If the exact file is missing, malformed, has a different native ID, or was
launched from a different cwd, GSD exits with a recoverable error rather than
creating or selecting a replacement session. Missing cmux, stale sockets and
transport timeouts do not block normal GSD startup or conversation persistence.

### Optional cmux Vault bridge

The Vault bridge is an **optional cmux feature**, off by default, including when
cmux is detected or enabled. Configure it under `/gsd prefs` → **Integrations**,
or run `/gsd cmux vault on` / `/gsd cmux vault off`. `/gsd cmux off` disables
Vault along with the other cmux features; `/gsd cmux on` alone does not opt in to
Vault. `/gsd cmux status` includes its effective `vault=on/off` state.
It uses GSD's own `gsd` identity, not stock Pi or Oh My Pi (OMP).
Launching `gsd` does not run cmux's stock `pi` wrapper, and installing OMP hooks
does not enable this bridge.

#### One-time setup

Merge the following registration into your cmux global
`~/.config/cmux/cmux.json`, preserving existing configuration. Replace both
absolute paths with your actual GSD home and `gsd` executable. For custom
`GSD_HOME`, change **both** `sessionDirectory` and the home in `resumeCommand`.
cmux does not expand `$GSD_HOME` in this JSON.

```json
{
  "vault": {
    "agents": [
      {
        "id": "gsd",
        "name": "GSD",
        "detect": { "processName": "gsd" },
        "sessionIdSource": { "type": "argvOption", "argvOption": "--session" },
        "resumeCommand": "env GSD_HOME=/Users/you/.gsd /usr/local/bin/gsd --session {{sessionId}}",
        "cwd": "preserve",
        "sessionDirectory": "/Users/you/.gsd/cmux/vault"
      }
    ]
  }
}
```

Quote literal template arguments that contain spaces, for example
`env 'GSD_HOME=/Users/you/GSD Home' '/path with spaces/gsd' --session {{sessionId}}`.
Leave `{{sessionId}}` as the template placeholder; cmux substitutes the actual
native session-file identity. **Do not point `sessionDirectory` at the native
session store**, and do not add `forkCommand`. A project-only `cmux.json` is not
sufficient for cmux's default unscoped Vault history scan.

Restart/reload cmux as required by your installed version, then launch `gsd`
normally inside a cmux surface and enable the feature:

```text
/gsd cmux vault on
```

The command saves project preferences and reloads the session's extensions. You
can also set global or project GSD preferences directly:

```yaml
cmux:
  enabled: true
  vault: true
```

Omitting `vault`, or setting it to `false`, keeps the bridge off. Global/project
precedence is the same as other cmux preferences. Existing cmux users are not
automatically opted in. Runtime checks follow the active session cwd, so switching
to a project where the feature is disabled clears only this bridge's binding.
Startup itself never changes cmux or GSD settings and never installs another
agent; only explicit settings commands persist your selection.

For temporary overrides, `GSD_CMUX_VAULT=0` forces Vault off and `=1` overrides
`cmux.vault`, but **never** enables the `cmux.enabled` master switch. Unset the
variable to return to preference control.

#### Behavior and capability limits

- The bridge reads the **active session manager's UUID, file and cwd**. It does
  not infer session locations from `~/.pi`, `~/.gsd/agent/sessions`, or directory
  existence. Interactive storage normally uses `$GSD_HOME/sessions`; explicit
  `--session`/`--session-dir` paths remain authoritative.
- After the first persisted assistant message, one private JSONL metadata
  record is atomically written under `$GSD_HOME/cmux/vault`. Completed turns
  refresh that same record. Resume/new/switch follows the current manager;
  starting an empty, unpersisted session clears the previous surface binding.
- Records contain only the actual native file path (`sessionId`), runtime UUID
  (`gsdSessionId`), cwd, finite mode labels (`gsdModes`) and a title built only
  from those labels and validated workflow/delegation identifiers, such as
  `GSD — Auto · M001/S02/T03 · Subagents ×3 (parallel)`. Optional `gsdWorkflow`,
  `gsdDelegations` and native fork-parent identity provide the context described
  below. Vault's generic
  custom-agent index uses the **file path** as its identity, matching the
  surface binding. It must not try to open the metadata sidecar as a conversation.
- Generic cmux Feed `SessionStart`/`SessionEnd` events associate this identity
  with the current surface and GSD PID. They contain no `transcript_path`,
  prompt, assistant response, tool input/output, session title derived from
  conversation text, credential, or auth-file content.
- The surface binding uses this GSD launcher, exact native session file and
  `GSD_HOME`. GSD does not request automatic execution; cmux's trusted-prefix
  and **Resume Agent Sessions** policies decide whether to auto-run it. See
  [Exact GSD session restore](#exact-gsd-session-restore). A Vault row is not
  proof of checkpoint mapping or Vault forking; those remain separate scope.
- Native transcripts remain in GSD's store. There is no transcript preview,
  message search or checkpoint export through the metadata index. Old opted-in
  records remain discoverable after exit; there is no historical-session
  crawl/import. Deleting `$GSD_HOME/cmux/vault` removes exported metadata only,
  not conversations.
- Print, RPC, web, headless and subagent processes do not install the bridge.
  An interactive parent's in-process auto-mode follows its current session;
  children inherit an owner-PID fence and cannot replace its binding.
- A loaded extension with cmux's exact managed Pi bridge marker suppresses the
  built-in bridge. For another externally provided lifecycle bridge, set
  `GSD_CMUX_VAULT_EXTERNAL_BRIDGE=1`. This does not disable or change that
  external bridge's own data-sharing behavior.
- Startup/turn handlers never wait for cmux. Commands and socket cleanup have
  one-second deadlines and 64 KiB response limits, with only one active update
  and one coalesced pending surface update. A bounded buffer retains the latest
  metadata for up to 64 pending native sessions, so rapid auto handoffs do not
  lose each unit's labels merely because surface updates coalesce. Metadata is
  exported only after an accepted GSD binding, and each snapshot rechecks its
  project settings and persisted native file. Overflow drops oldest pending
  observations; this optional observer is not a guaranteed audit archive.
  Shutdown drains bounded pending work.
  Foreign bindings are not replaced; cleanup is guarded by checkpoint,
  source **and exact binding generation**, including same-session replacements.
  The bridge requires the host to advertise `surface.resume.conditional_set.v1`
  before publishing a guarded resume binding. Older hosts without this
  capability do not receive new GSD bindings; independent processes must not
  be deliberately launched concurrently on the same surface.

#### Ordinary prompts, auto, quick and debug

Vault lists **native conversation sessions**, not individual prompts, commands,
workflow runs or database rows. Multiple modes can share one conversation:

| Interaction | Vault representation |
|---|---|
| Ordinary GSD Pi prompts | `Chat` for user-role input; further prompts update the same native-session row. |
| Interactive `/gsd auto` | `Auto` from GSD's `gsd-auto` message tag. Auto creates fresh native sessions for units; observed persisted sessions have their own identities, while the surface follows the current one. |
| `/gsd quick <task>` | `Quick` from `gsd-quick-task`, in the existing conversation. No synthetic quick-task Vault session is created. |
| `/gsd debug <issue>` / `continue` / dispatched diagnosis | `Debug` from GSD's debug message tags, in the existing conversation. A debug artifact is not a native conversation identity. |
| Debug list/status/usage or rejected commands | No mode is added unless the command actually dispatches a tagged model message. |
| Headless auto, RPC/web workers and subprocess subagents | No independent bridge; they cannot replace the interactive parent's registration. |

`gsdModes` describes modes **observed on the current native branch**, not which
workflow is currently running or whether a task succeeded. A normal prompt after
quick/debug retains those observed labels in that conversation. New sessions
start without inherited labels; resume reconstructs them from runtime entry
types, and branching excludes discarded ancestry. The bridge reads only entry
types, roles and known custom-message tags—not their content or details.
Turn-end snapshots capture the persisted session before auto's next-unit handoff;
cmux updates remain asynchronous and coalesced, not a durable per-unit audit log.

#### Milestones, slices, tasks and parallel subagents

The bridge attaches **GSD annotations**, not a second workflow database:

| Annotation | Meaning and limits |
|---|---|
| `gsdWorkflow` | Last dispatched canonical milestone → slice → task scope, as available. Milestone-only and slice-only work are valid. No titles, plans, descriptions or database queries are used. |
| `gsdDelegations` | Up to 64 most recent distinct parent-side delegation UUIDs, including single, parallel and sequential-chain requests; declared child count, fork-context count and background flag. |
| Delegation `requested` | A request was observed, **not** proof that workers launched or are still running. Rejected/canceled preflight can remain a request. |
| Delegation `settled` | Observed success/failure counts for final slot results; unexecuted chain slots may remain unaccounted for. Retries are not counted as separate workers. |
| `gsdParentSessionId` | Native fork-header parent path, when present. This is branch lineage, not proof of subagent ownership or an inferred auto-run parent. The parent file is never opened. |

These annotations come from versioned, content-free custom session entries
written at GSD auto dispatch and parent-side subagent request/settlement. The
small provenance entries are recorded in native GSD sessions even with Vault
off; **export remains opt-in**. Only approved IDs, enums, booleans and bounded
counters are copied. Worker names, task text, tool arguments/results, run-store
files and fencing tokens are never exported.

The owning runtime session ID fences every observation. A late background
completion cannot annotate a newly selected conversation; its outcome remains
in GSD's run store, rather than being assigned to the wrong Vault row. Native
forks can inherit branch history, but workflow/delegation entries originating in
another session are not attributed to the child. Resume reconstructs available
annotations from the selected branch; older sessions without these records
have no invented hierarchy or worker statistics.

Fresh subagents usually use `--no-session`; fork-context children can have native
files. Neither publishes a competing surface binding. The parent row summarizes
delegations; it does not manufacture Vault sessions for ephemeral workers.
Separate milestone/slice coordinator processes are not equivalent to the
`subagent` tool's parallel batches and do not become independent Vault worker
trees. Inspect those live workers in GSD's own dashboard/status views.

**cmux's generic Vault index does not natively render GSD hierarchy, worker
trees, scheduling controls or live progress.** It can display the safe summary
title; additional JSON fields are GSD annotations. Metadata is observational,
not authorization, completion evidence or a command to restart workers.
Background settlement becomes visible on the next observed lifecycle refresh,
not through polling GSD's database or logs.

The project workflow database (normally `.gsd/gsd.db`, with worktree/external-state
resolution owned by GSD), `.gsd/activity/` logs, quick-task plans/summaries and
`.gsd/debug/sessions/` artifacts remain separate sources of truth. **None are
opened, copied or indexed by this bridge.** Debug log paths may be reserved
without a file existing; the bridge does not treat them as transcripts. Hidden
custom messages still persist in native GSD sessions: `display: false` is a UI
flag, not a privacy or persistence control.

Consequently, Vault's labels help identify a conversation, but do not provide
prompt search, database browsing, workflow completion status, artifact restoration
or automatic resumption of `/gsd auto` or a debug investigation.

#### Troubleshooting and local smoke test

The implementation was checked against public cmux source
[`855f87d9043c078afd7a4c94f6987235ee19ce63`](https://github.com/manaflow-ai/cmux/tree/855f87d9043c078afd7a4c94f6987235ee19ce63):
[Vault registration](https://github.com/manaflow-ai/cmux/blob/855f87d9043c078afd7a4c94f6987235ee19ce63/docs/vault.md),
[generic metadata indexing](https://github.com/manaflow-ai/cmux/blob/855f87d9043c078afd7a4c94f6987235ee19ce63/Sources/SessionIndexRegisteredAgents.swift),
and [guarded surface RPC](https://github.com/manaflow-ai/cmux/blob/855f87d9043c078afd7a4c94f6987235ee19ce63/Packages/macOS/CmuxControlSocket/Sources/CmuxControlSocket/Coordinator/Surface/ControlCommandCoordinator%2BSurface3.swift).
**This is automated contract evidence, not an installed-cmux compatibility claim.**
The implementation environment had GSD 1.23.0 and no cmux executable/application.
A real Vault smoke test is still required on the host.

1. Record `gsd --version`, `cmux --version`, `type -a gsd pi cmux`, and the tested
   GSD commit. Do not install stock Pi solely as a control.
2. Use a disposable project and isolated absolute `GSD_HOME` (include spaces and
   Unicode). Register its metadata directory explicitly in cmux as above.
3. Run `gsd` inside cmux, enable `/gsd cmux vault on` (or use the preferences
   wizard), and complete a harmless turn. Inspect the
   single JSONL metadata record: its `gsdSessionId` must match the native file's
   session header and `sessionId` must be that actual file, not a guessed path.
4. Run `cmux vault sessions --agent gsd --limit 3` and
   `cmux --json surface resume show`. Confirm one matching entry/binding and
   `auto_resume: false`. Complete another turn: the metadata filename and
   identity stay unchanged, but its modification time advances. Check the
   conversation sidebar's Open sessions and focusing the existing surface.
5. Test `/new` and `/resume`; verify the binding follows the current persisted
   session and old bindings do not remain on the surface. Exit normally and
   verify only this bridge's binding/Open presence is cleared.
6. Repeat with `/gsd cmux vault off`, `/gsd cmux off`, outside cmux and with
   headless/subagent runs. None may publish
   metadata or overwrite a parent's binding. Test with an already-loaded managed
   bridge to confirm suppression.
7. Record actual version/revision, CLI outputs and UI observations separately
   from automated test results. Only claim manual resume/restart/fork round trips
   that you actually perform; they are not established by registration alone.
8. In the disposable project, try an ordinary prompt, `/gsd quick` and a debug
   dispatch. Confirm one native-session identity with combined mode labels, no
   task description or issue text in exported metadata. Exercise a small auto
   run and compare each observed unit's native UUID/file with its `Auto` row.
   Resume a mixed-mode conversation and check its labels are reconstructed;
   verify no database, activity log or subagent transcript is exported.
9. Run a small parallel subagent batch and a sequential chain. Compare declared
   counts and observed outcomes in `gsdDelegations`; no worker may replace the
   parent's surface binding. Compare an auto's canonical `gsdWorkflow` IDs with
   GSD's own state. Switch conversations before a background batch completes:
   the late completion must not annotate the new conversation.

If Vault is empty, check `cmux.enabled: true`, `cmux.vault: true`, any environment
override, the actual cmux environment, `cmux` on
`PATH`, the matching **global** agent registration, and whether the native file
has been persisted. `/gsd cmux status` reports the effective Vault switch alongside
the other cmux features, not proof of a registered Vault row. Missing/old cmux,
malformed output, stale contexts/sockets
and filesystem failures are deliberately nonfatal and retried on a later
completed turn. A later turn also reannounces presence after a cmux restart.
Socket cleanup uses `CMUX_SOCKET_PATH` (default `/tmp/cmux.sock`); inaccessible
or authentication-restricted sockets fail safely without an unfenced CLI-clear
fallback. If an external integration took ownership, GSD will not erase it.

## Subagents

| Command | Description |
|---------|-------------|
| `/subagent` | List available user and project subagents. Run records, status checks, and follow-up resume are handled through the `subagent` tool; see [Subagents](./subagents.md). |

## GitHub Sync

| Command | Description |
|---------|-------------|
| `/github-sync bootstrap` | Initial setup — creates GitHub Milestones, Issues, and draft PRs from current `.gsd/` state |
| `/github-sync status` | Show sync mapping counts (milestones, slices, tasks) |

Enable with `github.enabled: true` in preferences. Requires `gh` CLI installed and authenticated. Sync mapping is persisted in `.gsd/github-sync.json`.

## Git Commands

| Command | Description |
|---------|-------------|
| `/worktree` (`/wt`) | Git worktree lifecycle — create, switch, merge, remove |

## GSD Worktree Commands

Use `/gsd worktree` from an active TUI session to inspect and clean up GSD-managed worktrees without leaving the conversation. `/gsd wt` is an alias.

| Command | Description |
|---------|-------------|
| `/gsd worktree list` | Show each worktree, branch, path, clean/unmerged/uncommitted status, diff stats, and commit count. Alias: `/gsd worktree ls`. |
| `/gsd worktree merge [name]` | Merge a worktree into the detected main branch, then remove the worktree and its branch. The name is optional only when exactly one worktree exists. |
| `/gsd worktree clean` | Remove only merged or empty worktrees. Worktrees with unmerged diffs or uncommitted changes are kept, and so is a worktree that a running auto-mode session works in. A worktree whose directory could not be deleted (on Windows, a directory another program has open) is listed under "Partially removed" with the command that deletes it. |
| `/gsd worktree remove <name> [--force]` | Remove a named worktree and delete its branch. Refuses unmerged or uncommitted work, and a worktree that a running auto-mode session works in, unless `--force` is supplied. Alias: `/gsd worktree rm`. |

Safety behavior:

- If there is work to merge, `merge` stops before auto-commit when the main checkout has staged changes or unmerged files. Commit or unstage those changes before retrying.
- `merge` auto-commits dirty worktree changes before merging when possible.
- `merge` refuses to continue if the project root is not on the detected main branch; check out the main branch and rerun it.
- `clean` never deletes worktrees with pending file changes.
- `remove` requires `--force` to discard unmerged or uncommitted work.

## Telegram Commands

The following commands are sent directly in your **Telegram chat** to a configured GSD bot — they are not GSD CLI commands. Telegram command polling runs every ~5 seconds while auto-mode is active. Each response is prefixed with the project name (e.g., `📁 MyProject`).

| Command | Description |
|---------|-------------|
| `/status` | Current milestone, active unit, and session cost |
| `/progress` | Roadmap overview — completed and open milestones |
| `/budget` | Token usage and cost for the current session |
| `/pause` | Pause auto-mode after the current unit finishes |
| `/resume` | Clear a pause directive and continue auto-mode |
| `/log [n]` | Last `n` activity log entries (default: 5) |
| `/help` | List all available Telegram commands |

**Requirements:** Telegram must be configured as your remote channel (`remote_questions.channel: telegram`). Commands are only processed while auto-mode is running. See [Remote Questions — Telegram Commands](./remote-questions.md#telegram-commands) for setup and details.

## Session Management

| Command | Description |
|---------|-------------|
| `/clear` | Start a new session (alias for `/new`) |
| `/exit` | Graceful shutdown — saves session state before exiting |
| `/trust` | Show or change the trust answer for this project ([Project trust](./configuration.md#project-trust)) |
| `/kill` | Kill GSD process immediately |
| `/model` | Switch the active model |
| `/login` | Log in to an LLM provider |
| `/thinking` | Toggle thinking level during sessions |
| `/voice` | Toggle real-time speech-to-text (macOS, Linux) |

### Auto-pause blocker authority

`/gsd blocker inspect <id>` is read-only. Resolving a user-owned auto-pause blocker
requires a human in a true native terminal, current evidence, and explicit
confirmation through `/gsd blocker resolve <id> resolved <reason...>`.
Closure is clear-only: it never authorizes retry, settles an Attempt, waives a
gate, completes a Task, or resumes auto mode.

MCP `gsd_resolve_blocker` callers remain agents. Its by-id `pauseBlockerId`
selector always refuses them, including retries and historical unsafe success
receipts; a cached receipt cannot grant human authority. Live-session UI responses
and the legacy persisted-escalation `questionId` / `response` behavior remain
available.

### Bounded automatic recovery

Use `/gsd auto --auto-recover` on an existing, normally opened canonical Project.
A native terminal review requires an actual approval key before recording the
run permission. RPC dialog responses, a PTY, command metadata, or a flag alone
cannot mint approval. Cancelling does not start auto or record an approval.

The permission is limited to this Project, Authority Epoch and in-memory run,
expires after 30 minutes, and allows at most three automatic resume reservations.
Only `machine_fixable` pauses whose Recovery Classifier action is exactly `retry`
qualify. Each reservation is atomic and bound to the still-open pause; replay
cannot schedule another resume. Operator stop wins over a queued callback and
revokes permission. Process restart does not restore the in-memory attachment.
The authorization, agent reservations and revocation use the canonical Domain
Operation ledger, never `runtime_kv` soft state.

This is **not** an ignore-UAT or ignore-needs-human mode. All seven human blocker
kinds, user-owned Blockers, review, credentials/access, security, budgets and
existing retry limits remain enforced. An automatic resume uses normal startup
checks; it does not resolve a Blocker, provide repair evidence, authorize a Task
retry, complete an Attempt/Task, or bypass a liveness wedge. Exhausted, stale,
expired or mismatched permission leaves the ordinary paused outcome intact.

The flag is not supported with single-step `/gsd next` or `--yolo` bootstrap.
There is no separate `autonomous` alias: `/gsd auto` is the autonomous entry point.

## Keyboard Shortcuts

| Shortcut | Action |
|----------|--------|
| `Ctrl+Alt+G` | Toggle dashboard overlay |
| `Ctrl+Alt+V` | Toggle voice transcription |
| `Ctrl+Alt+B` | Show background shell processes |
| `Ctrl+V` / `Alt+V` | Paste image from clipboard (screenshot → vision input) |
| `Escape` | Pause auto mode (preserves conversation) |

> **Note:** In terminals without Kitty keyboard protocol support (macOS Terminal.app, JetBrains IDEs), slash-command fallbacks are shown instead of `Ctrl+Alt` shortcuts.
>
> **Tip:** If `Ctrl+V` is intercepted by your terminal (e.g. Warp), use `Alt+V` instead for clipboard image paste.

### Claude Code selected-text Quick Action (macOS)

`scripts/claude-code-send-selection.sh` is an optional Automator Quick Action shim for Claude Code.app. It reads selected text from stdin (or the clipboard as a fallback), pastes it into Claude Code, submits it, and restores the previous clipboard. To use it, create an Automator **Quick Action** with **Run Shell Script**, point it at the script path, and bind your preferred macOS keyboard shortcut.

## CLI Flags

| Flag | Description |
|------|-------------|
| `gsd` | Start a new interactive session |
| `gsd --continue` (`-c`) | Resume the most recent session for the current directory |
| `gsd --session <path\|id>` | Resume a specific session file or session ID |
| `gsd --session-dir <dir>` | Store and look up sessions in a custom directory. Use an absolute path outside GSD's own session folders ([why](./subagents.md#run-state)) |
| `gsd --model <id>` | Override the model for this session without changing the saved default |
| `gsd --thinking <level>` | Override the thinking level for this session without changing the saved default. Valid levels: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. On the `claude-code` provider, Claude Opus 5.6 and Sonnet 5.6 always think, so `off` runs them at `low`. |
| `gsd --print "msg"` (`-p`) | Single-shot prompt mode (no TUI) |
| `gsd --mode <text\|json\|rpc\|mcp>` | Output mode for non-interactive use |
| `gsd --list-models [search]` | List available models and exit |
| `gsd --web [path]` | Start browser-based web interface (optional project path) |
| `gsd --worktree` (`-w`) [name] | Start session in a git worktree (auto-generates name if omitted) |
| `gsd --no-session` | Disable session persistence |
| `gsd --extension <path>` | Load an additional extension (can be repeated) |
| `gsd --append-system-prompt <text>` | Append text to the system prompt |
| `gsd --tools <list>` | Comma-separated GSD tool names for the terminal interface and print, JSON, RPC and MCP modes. An empty list selects no GSD tools. Omit the flag or include `*` for defaults. |
| `gsd --version` (`-v`) | Print version and exit |
| `gsd --help` (`-h`) | Print help and exit |
| `gsd sessions` | Interactive session picker — list all saved sessions for the current directory and choose one to resume |
| `gsd config` | Set up global API keys for search and docs tools (saved to `~/.gsd/agent/auth.json`, applies to all projects). See [Global API Keys](./configuration.md#global-api-keys-gsd-config). |
| `gsd update` | Update GSD to the latest version (use `gsd update browser` to update the managed browser) |
| `gsd install <source> [-l\|--local]` | Install a package from npm, git, a URL, or a local path (e.g. `gsd install npm:@foo/bar`). The default scope is user-wide; `--local` installs into the current project and registers its extensions as project entries. |
| `gsd remove <source> [-l\|--local]` | Remove a package from the matching user or project scope and unregister its extensions. Use `--local` for a project-local install. |
| `gsd list` | List installed user/project packages, followed by separate user/project extension sections. |
| `gsd graph <subcommand>` | Build, query, status, or diff the project knowledge graph. The build reads the workflow database, and the `.gsd/` artifacts when the workflow database is unavailable. Distinct from `/gsd graphify` — see [Graph Surfaces](#graph-surfaces) |
| `gsd quick <task>` | Execute a quick task without a TUI (alias for `gsd headless quick <task>`) |
| `gsd headless --json` | Structured JSONL event stream to stdout for scripting, CI, and troubleshooting (alias: `--output-format stream-json`) |
| `gsd headless new-milestone` | Create a new milestone from a context file (headless — no TUI required) |

The `--tools` list limits the GSD tools offered to the model. It does not apply to RPC host commands, search built into a provider or external CLI providers. Any GSD process or subagent started by a listed tool uses its own settings.

### Retry an interrupted quick task

If you reopen the original session and request a retry at the same time, the first to claim the task keeps it. Only the owner can close the quick branch automatically, but either session can still edit files in the same checkout. If GSD warns that it could save neither the reopened session's ownership nor a retry block, a retry can take over the live session, so wait for it to exit.

Only a killed headless run can be retried. A run that ended with an error is ineligible. Pass the task number and repeat the original quick flags and description. For example, use `gsd headless quick --resume-task 3 --validate "fix login"`. Without `--resume-task`, repeating the same description requests a new number. An open isolated quick branch still blocks a new task (exit 10).

GSD checks a local ownership record created by the original run. Use the same host, Git worktree, branch and commit. For an isolated task the original branch (for example, `main`) must still point at the same commit too. The old process must have exited. The task directory must still exist without a summary. Partial plans and research in that directory can stay. If startup leaves `.mcp.json` and `.claude/settings.local.json` untracked, review them and add their paths to the Git exclude file shown in the refusal if they should stay local, then repeat the retry command without moving HEAD. All worktrees of the repository share that file. Review and preserve any uncommitted changes elsewhere before retrying. An older task with no record cannot be resumed. A successful retry reuses the task directory and quality checks. The new session takes ownership of the quick branch and merges only committed work. A live process with a reused process ID also blocks retry. The separate `--resume` option restores a conversation.

## Headless Mode

Use `gsd headless` to run commands without a TUI. Session commands such as `status` and `auto` start an RPC child process. The direct commands `migrate`, `query`, `discard-milestone`, `recover`, `doctor` and `doctor rescue` skip the session timer and model check. For those, read the command’s own output and exit code.

A headless run cannot ask whether you trust the project, and no answer counts as no yes. See [Project trust](./configuration.md#project-trust).

```bash
# Run auto mode (default)
gsd headless

# Run a single unit
gsd headless next

# Execute a quick task and return task, branch, artifact, commit, and exit details
gsd quick --output-format json "fix the login button on mobile"

# JSON snapshot without a model session
gsd headless query

# With timeout for CI
gsd headless --timeout 600000 auto

# Choose an available ID from gsd --list-models
gsd headless auto --model claude-code/claude-sonnet-5-6 --thinking medium

# Force a specific phase
gsd headless dispatch plan

# Create a new milestone from a context file and start auto mode
# (a folder that already holds the brief is not a new, empty folder)
gsd --approve headless new-milestone --context brief.md --auto

# Create a milestone from inline text
gsd headless new-milestone --context-text "Build a REST API with auth"

# Pipe context from stdin
echo "Build a CLI tool" | gsd headless new-milestone --context -
```

| Flag | Description |
|------|-------------|
| `--timeout N` | Time limit per attempt in milliseconds. If GSD restarts after a crash, the timer starts over. Use `0` to disable it. Most sessions default to `300000` (5 minutes). `auto` has no time limit per attempt unless you set one. For `new-milestone`, creation gets `600000` ms (10 minutes) by default, even if you pass `300000`. |
| `--max-restarts N` | Auto-restart on crash with exponential backoff (default: 3). Set 0 to disable. Deterministic no-work failures are not restart-eligible. |
| `--json` | Stream all events as JSONL to stdout |
| `--model ID` | Override the model for the headless session. If the requested model is unknown, GSD exits with `1` before sending the prompt. |
| `--thinking LEVEL` | Override the thinking level for the headless session. Valid levels: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. |
| `--context <file>` | Context file for `new-milestone` (use `-` for stdin) |
| `--context-text <text>` | Inline context text for `new-milestone` |
| `--auto` | With `new-milestone --auto`, the timer covers milestone creation only. When auto mode starts, GSD clears even an explicit `--timeout`. Per-unit limits still apply. |

**Session exit codes:** `0` = complete, `1` = refusal, error or timeout, `10` = blocked, `11` = cancelled.

`auto`, `new-milestone --auto`, `parallel start` and workflows with shell checks need your yes for the commands of the project. Auto mode and a parallel start can start without one in a new, empty project, under [these conditions](./auto-mode.md#commands-need-your-yes). A folder that already holds the brief, such as `brief.md` above, is not empty. Without a yes they stop with `10` before the first model request and are not restarted. For a scheduled run or CI, put the flag before the command: `gsd --approve headless auto`. `--approve` is a yes for the whole project for this run, with its settings and extensions.

`new-milestone` checks that the session reads the brief of this run. Otherwise it stops with exit code `1` and says `The brief of this run is missing or was changed. Start gsd headless new-milestone again.`

With `--json` or `--output-format stream-json`, the session event stream ends with a
`headless_result` object. Its `status` and `exitCode` are the authoritative
terminal result for automation; human-readable output is diagnostic only.
With `--output-format json`, the result has a `reason` when GSD refused to run the
commands of the project.

When GSD may not use the [`.gsd` folder](./configuration.md#the-gsd-folder) of the project, no session starts and nothing is
started again. Commands with a session, such as `auto`, `next`, `status` and `new-milestone`, end with `10`. With `--json`,
`--output-format stream-json`, `--output-format json` or `--events` their only output on stdout is the blocked result with
a `reason`. `query`, `recover`, `migrate`, `discard-milestone` and `doctor rescue` also end with `10`, but print nothing on
stdout: the reason is on standard error. Plain `doctor` reports the problem and ends with `1`. A wrong argument, or a brief
or an answer file that cannot be read, ends a command earlier, with `1`.

Headless can return `status: "no-work-deterministic"` for repeatable no-progress
tails (for example select → input → cancelled). This status exits with code `1`
and suppresses automatic restart loops.

A quiet stretch of 15 seconds alone doesn’t end `next` or `quick`. The time limit per attempt still applies.

Any `/gsd` subcommand works as a positional argument — `gsd headless status`, `gsd headless doctor`, `gsd headless dispatch execute`, etc.

### `gsd headless discard-milestone`

Deletes one or more DB-only orphan milestone reservations without starting an RPC session or running projection reconciliation. The mandatory `--orphan-only` guard preflights the complete set and refuses if any target has a lifecycle row, hierarchy or artifact rows, planning content, a disk projection, queue/dependency references, a worktree or milestone branch, or an active lease/dispatch/worker. No target is deleted unless every target passes; successful deletion occurs in one transaction.

A milestone that `gsd_milestone_generate_id` or a saved PROJECT Milestone Sequence registers gets a lifecycle row at registration. Lifecycle rows are durable history, so this command refuses such a milestone. Use `/gsd discard <milestone-id>` for it: the milestone is cancelled and stays in the database as a tombstone. This command deletes only reservations that have no lifecycle row, which are rows registered by an earlier version.

```bash
gsd headless discard-milestone M015 --orphan-only
gsd headless discard-milestone M015 M016 --orphan-only
```

When it can use the project state, the command writes one structured JSON object with `before` and `after` snapshots. Exit `0` means every requested row was removed and the canonical post-delete query found none; exit `1` is a refusal or error.

### `gsd headless recover`

Non-TTY equivalent of the no-argument `/gsd recover` database-import preview and evidence-bound approval flow. It does not implement the interactive `/gsd recover <recoveryActionId>` Task-recovery resume form. It fingerprints legacy markdown and the current database, creates and verifies a retained backup only after the exact `--preview=<sha256>` approval, applies the unchanged preview through one atomic Import Application, and prints the recommended recovery action plus its exact evidence. Existing database rows absent from markdown are preserved. Designed for CI, cron, and any environment where the interactive database recovery prompt cannot run.

```bash
gsd headless recover
```

The first call prints the sealed Import Preview and exits without applying the import. Review the output, then copy the entire approval command. It includes `--preview=<preview-hash>` and every `--choice` used to prepare that Preview. That approved run performs the Import Application and assessment. If the Preview has an item that needs a decision, the run exits `1` and applies nothing; see [Migration from v1](./migration.md#post-migration) for the `--choice` options that resolve it.

If assessment recommends destructive restore, rerun with the printed `--application=<operation-id> --restore --consent=proceed:destructive-database-restore:<evidence-hash>` values. Restore is permanently unavailable after any later canonical write or Authority Epoch cutover; follow the printed `--application=<operation-id> --forward-repair` route instead. When Forward Repair reports genuine overlap, supply one printed evidence-bound `--choice` for each target.

Exit codes key on the assessment decision: `restore-consent-required`, `forward-repair-required`, and `already-restored` exit `0` (the printed next step is expected follow-up input, not a failure). A Forward Repair that still requires overlap choices exits `1`. Every other decision — `refused`, `transaction-rollback-only`, or `temporarily-unavailable` — fails closed: it exits non-zero and prints no `gsd-recover: recovered` marker, as do setup and action errors. Pair with `gsd headless query` afterwards to inspect canonical state.

### `gsd headless query`

Returns one JSON snapshot without a model session or RPC child. This command opens the database, so [back it up before upgrading](./troubleshooting.md#upgrading-from-1230-to-1240).
If the database schema is newer than this GSD supports, `query` prints an error to standard error and exits with `1`.

```bash
gsd headless query | jq '.state.phase'
# "executing"

gsd headless query | jq '.next'
# {"action":"dispatch","unitType":"execute-task","unitId":"M001/S01/T03"}

gsd headless query | jq '.cost.total'
# 4.25
```

**Output schema:**

```json
{
  "state": {
    "phase": "executing",
    "activeMilestone": { "id": "M001", "title": "..." },
    "activeSlice": { "id": "S01", "title": "..." },
    "activeTask": { "id": "T01", "title": "..." },
    "registry": [{ "id": "M001", "status": "active" }, ...],
    "progress": { "milestones": { "done": 0, "total": 2 }, "slices": { "done": 1, "total": 3 } },
    "blockers": []
  },
  "next": {
    "action": "dispatch",
    "unitType": "execute-task",
    "unitId": "M001/S01/T01"
  },
  "cost": {
    "workers": [{ "milestoneId": "M001", "cost": 1.50, "state": "running", ... }],
    "total": 1.50
  }
}
```

## MCP Server Mode

`gsd --mode mcp` runs GSD as a [Model Context Protocol](https://modelcontextprotocol.io) server over stdin/stdout. By default, it offers all registered GSD tools to Claude Desktop, VS Code Copilot and other MCP clients.

```bash
# Start GSD as an MCP server
gsd --mode mcp
```

`gsd --mode mcp --tools read,gsd_query` limits `tools/list` and `tools/call` to those two names. The list covers session and workflow adapter tools. A separate GSD process started by `gsd_execute` uses its own tool settings. The server runs until the transport closes.

MCP mode also exposes the GSD workflow adapter tools used by headless runtimes:

- Session control tools: `gsd_execute`, `gsd_status`, `gsd_result`, `gsd_cancel`, `gsd_resolve_blocker`
- Project state and read-only tools: `gsd_query`, `gsd_progress`, `gsd_roadmap`, `gsd_history`, `gsd_doctor`, `gsd_captures`, `gsd_knowledge`, `gsd_graph`
- Interactive form tool: `ask_user_questions`

`gsd_graph` in this list is the project workflow graph from the standalone MCP package. With the GSD extension loaded, `gsd --mode mcp` merges session tools by name first, so the native memory-graph `gsd_graph` wins and this adapter tool is skipped. See [Graph Surfaces](#graph-surfaces) for the full boundary map.

For an auto-mode run, call `gsd_execute` first with an absolute `projectDir`. The project needs your yes for its commands (only a new, empty project can start without one, under [these conditions](./auto-mode.md#commands-need-your-yes)): a saved yes, or start the server in that project with `gsd --approve --mode mcp`. The call returns a `sessionId`; poll `gsd_status` with that `sessionId` until the run finishes, then call `gsd_result` for accumulated output or `gsd_cancel` to stop it. If a client loses the `sessionId`, `gsd_status` can fall back to `projectDir`, or omit both fields only when this MCP server tracks exactly one session. Read-only project tools do not require an active session. With the GSD runtime bridge available, `gsd_progress` reads the project-root database and may run pending migrations and synchronize milestone queue order, matching `gsd headless status`. It uses the `STATE.md` projection only when the database is missing or cannot be opened; failures after a successful open are returned as errors. Without the bridge, the standalone MCP package keeps its projection-reader behavior. `gsd_query`, `gsd_roadmap`, `gsd_doctor`, `gsd_captures`, `gsd_knowledge`, `gsd_history` and the `gsd_graph` build follow the same database-first rule, and a result from the projection fallback says so in `readMetadata`. The graph build still reads LEARNINGS files for learning nodes.

The integration CLI commands `gsd read progress --json --project <path>` and `gsd read roadmap --json --project <path>` follow the same database-first and projection-fallback contract as `gsd_progress` and `gsd_roadmap`.

Use `gsd read snapshot --json --project <path>` for a database snapshot including `data.authority.schemaVersion`. It requires a database and never falls back to Markdown.

## In-Session Update

`/gsd update` checks npm for a newer version of GSD and installs it without leaving the session.
When the `claude-code` provider is configured, update may also warn if the local Claude Code Runtime is below the GSD release's validated floor.

```bash
/gsd update
# Current version: 1.2.0
# Checking npm registry...
# Updated to 1.3.0. Restart GSD to use the new version.
```

If already up to date, it reports so and takes no action.

The built-in model catalog ships with each GSD release. Run `gsd update` (or `/gsd update`) to pick up new models, or add custom models in `~/.gsd/agent/models.json` — see [Updating the Model Catalog](./custom-models.md#updating-the-model-catalog). `/gsd update --models` no longer downloads a separate catalog file.

## Report

`/gsd report` generates HTML reports for all milestones and opens the reports index in a browser. `/gsd export` remains available as an alias.

```bash
# Generate all missing milestone reports and open the reports index
/gsd report

# Generate HTML report for the active milestone
/gsd report --html

# Generate retrospective reports for ALL milestones at once
/gsd report --html --all
```

Reports are saved to `.gsd/reports/` with a browseable `index.html` that links to all generated snapshots. Each report includes the active memory feed in its Knowledge section when memory rows are available.
