# Migration from v1

If you have projects with `.planning` directories from Git Ship Done v1 (now continued by the community as [gsd-core](https://github.com/open-gsd/gsd-core)), you can migrate them to gsd-pi's `.gsd` format.

## Running the Migration

```bash
# From within the project directory
/gsd migrate

# Or specify a path
/gsd migrate ~/projects/my-old-project

# Apply the exact Preview that the first run printed
/gsd migrate --preview=sha256:<hash> ~/projects/my-old-project

# The same two steps with no TUI (CI, scripts); the output goes to stderr
gsd headless migrate
gsd headless migrate --preview=sha256:<hash>
```

The first run writes no projection, no backup and no database record. It prints the Import Preview with its hash and the command that applies it. The first run leaves the project directory as it was: a target with no database gets its Preview from an empty database in the temporary directory of the operating system, and that database is removed. The project stays a v1 project, and `/gsd` still offers the migration. The second run applies the migration only when the Preview still has the approved hash. When the source or the database changed, it applies nothing and prints the current Preview command. Neither run needs an interactive menu.

## What Gets Migrated

The migration tool:

- Parses your old `PROJECT.md`, `ROADMAP.md`, `REQUIREMENTS.md`, phase directories, plans, summaries, research, top-level `decisions/`, and top-level `seeds/`
- Maps phases → slices, plans → tasks, milestones → milestones
- Treats an explicit path as the target project root, so `/gsd migrate ~/projects/my-old-project` writes to `~/projects/my-old-project/.gsd`
- Blocks zero-slice migrations and refuses to run while active, paused, or worktree session state exists
- Creates and verifies a retained `.gsd-backups/migrate-YYYYMMDD-HHMMSS/` snapshot before applying the migration; failures do not replace database authority, and any committed Import Application is retained for an exact retry
- Keeps `.gsd-backups/` as local runtime data: GSD adds it to baseline `.gitignore` and runtime exclusions, and GSD does not delete `.gsd-backups/migrate-*` snapshots; remove them yourself when you no longer need the pre-migration copy
- Writes the imported hierarchy into the GSD database, then renders markdown projections from that database
- Preserves completion state (`[x]` phases stay done, summaries carry over)
- Consolidates research files into the new structure and archives the full legacy `.planning` source under `.gsd/migration/legacy/`
- Records `.gsd/migration/MIGRATION.md` and `.gsd/migration/manifest.json` audit artifacts
- Shows a preview before writing anything, including requirement status totals (validated, active, deferred, out of scope) and legacy-input counts (milestone phase dirs, decision files, seed files), followed by the exact Import Preview and its hash
- In the interactive TUI, optionally runs a read-only review of the output for quality assurance

If migration reports a Forward Repair overlap, review each target and rerun the exact `--preview` and `--forward-choice` command it prints. The evidence-bound flags preserve later canonical work unless you explicitly choose the displayed backup value.

## Supported Formats

The migration handles various v1 format variations:

- Milestone-sectioned roadmaps with `<details>` blocks
- Bold phase entries
- Bullet-format requirements
- Emoji requirement markers (`✅`, `✓`, `⏳`, `✗`) with IDs like `R12` and `ABC-123`
- Decimal phase numbering
- Duplicate phase numbers across milestones
- Milestone-scoped legacy phase trees like `<milestone>-phases/01-.../`
- Legacy phase plan/summary files in both `NN-NN-PLAN.md` and short `NN-PLAN.md` styles

## Requirements

Migration works best with a `ROADMAP.md` file for milestone structure. Without one, milestones are inferred from the `phases/` directory.

## Post-Migration

After migrating, verify the output with:

```bash
/gsd doctor
```

This checks database and projection integrity and flags any structural issues. Use `/gsd inspect` when you need database diagnostics.

If an existing project has legacy markdown artifacts that you explicitly want to import into a missing or damaged database, start GSD once so the database opens, then run:

```bash
/gsd recover
# Resolve any decisions, then copy the printed command with --preview and all --choice options.
```

`/gsd recover` fingerprints the legacy source and current database and prints an exact Preview hash. If decisions remain, keep your earlier choices when adding new ones. Once you have reviewed the resolved Preview, copy the complete approval command, including `--preview=<sha256>` and every `--choice` option. This tells GSD to create and independently verify a retained backup, apply that unchanged preview through one atomic Import Application, and assess the safe next action. It updates only modeled preview targets; database rows absent from markdown are not cleared. The command prints the Application ID and retained backup path.

The Preview reads `.gsd/phases`, `.gsd/milestones` and the root files `DECISIONS.md`, `REQUIREMENTS.md`, `KNOWLEDGE.md`, `PROJECT.md` and `QUEUE.md`. Decisions, requirements and the `KNOWLEDGE.md` Rule, Pattern and Lesson rows are imported as database records. The text of a milestone `CONTEXT.md` and a milestone `RESEARCH.md` is imported as the artifact record that the discussion and the research save; the Preview shows a create when the database has no record. A record that `/gsd migrate` stored for the same document is that record; the import creates no second one. The import does not write file text over a database knowledge row or over a milestone `CONTEXT.md` or `RESEARCH.md` record unless you choose it: the Preview reports a file row or a file with different content as a conflict, keeps the database row, and shows a `--choice=<id>.use-file` option for it (a K, P or L id, or an id such as `M001-CONTEXT`). Re-run with that option to seal a new Preview that updates the database row with the file text, then approve the new Preview hash with the same option. A row whose database record was forgotten has no such option. The Preview lists under `Not imported` each source that it only preserves, for example `PROJECT.md` and a milestone `CONTEXT-DRAFT.md`. Such a file stays on disk and gets no database row. The Preview lists under `Diagnoses` each part of `KNOWLEDGE.md` that it does not import. It also lists a `legacy-task-verify` warning for each imported task Verify field the host classifies as `task-plan-unsafe`; the import still keeps the task and its Verify text.

Under `## Slices`, start each checkbox at the left margin with `- [ ] **S01: Title**` or use `[x]` if it is done. Optional fields follow the title in this order — `` `[sketch]` ``, `` `risk:low` ``, `` `depends:[S02]` ``. Write `depends:[]` for no dependencies. Recovery also accepts `none`, `-` or `—` alone inside the brackets. A sketch badge cannot turn a planned slice or a slice with tasks back into a sketch.

Short entries need a slice section. Use `## Slices` or `## Slice Roadmap`. In their absence recovery also accepts `## Slice Overview`, `## Slice Table`, `## Slice Summary` or `## Slice Status`. Older full entries with risk and dependencies, plain checkboxes like `- [ ] S01 Build` and supported legacy tables can appear elsewhere. Keep entries outside closed code fences and comments.

Before approval the Preview names missing slice IDs it recognizes. It checks legacy entries even in closed fences and comments. It also checks for a leading ID in the slice section, or throughout the file when there is no such section. Level-two headings like `## Slice S01: Build` are checked anywhere because they can end the section. These checks can flag an entry without importing it.

- Headings can include a number or check mark, as in `### (1) S01: Build` and `## ✓ S01: Build`. A space alone can separate the ID from a heading title when the ID has at least two digits, as in `## S01 Build`.
- Lists normally need a separator or closing markup, as in `- S01 — Build` or `- **S01** Build`. Tables can put the ID first or after a cell without letters, as in `| 1 | S01 | Build | done |`.
- Text like `- S01 words` or `### S3 storage notes` stays silent. Lowercase IDs, `(S01)`, `M001/S01`, quoted lists, `[~]` or `[]` checkboxes, HTML tags and two emoji can also be missed. Commas, arrows, slashes and full-width colons after the ID do not count as separators. Conversely, `- S3: bucket ready` or a slice-like example in a comment or code block can prompt a question.

The Preview groups missing IDs under `unmodeled-roadmap-slices` and points to the first affected line. Correct the list, or review any dependent work and use the printed choices to leave those slices out before approving the new hash.

If a previous import left one milestone and no slices or tasks, a plain `/gsd recover` may say it loaded the retained Import Application. It still shows the earlier result. If the assessment offers a restore, review what restoring the pre-import database will undo. To proceed, use the exact command it prints with `--application`, `--restore` and `--consent`, then run `/gsd recover` again and review the new Preview. If the restore window has closed, follow the Forward Repair guidance below.

When the Preview has an item that needs a decision, `/gsd recover` applies nothing and lists each item. An item that you can decide shows a `--choice=<diagnosis-id>.preserved` option, which keeps that source preserved and not imported; other items need a fix in the source markdown. Re-run with the shown `--choice` options to seal a new Preview, then approve the new Preview hash. A `--choice` value that is not valid is rejected before the import is applied. One such item is a milestone, slice or task whose status in the markdown disagrees with the status that the database records for it (`status-change-contradicts-lifecycle`). The import does not change that status: keep the database row with the shown `--choice` option, or change the status with the workflow command and re-run.

When one file gives a row two different values, the Preview names the row, field, values and lines (`contradictory-source-row`). Fix the file or keep the row out. If the row is missing from the database, the Preview also lists the tasks and dependent slices it must leave out. If a dependency is missing from both the import and the database, the Preview names it and the slice that depends on it. Correct the dependency or leave that slice out. When several directories identify the same milestone, none are imported. Rename or move all but one and run the Preview again.

A plain `/gsd recover` continues the last Import Application only while that Application is the canonical operation head and has no restore or Forward Repair. After a later canonical write, a plain `/gsd recover` makes a new Preview, and the earlier Application is available only through `--application`.

If assessment recommends restoring the pre-import database, rerun the command with the exact `--application`, `--restore`, and evidence-bound `--consent` values it printed. Restore is available only while that Import Application remains the canonical operation head. Any later canonical write or Authority Epoch cutover closes the restore window permanently; use the printed `--forward-repair` route instead. Forward Repair preserves later accepted work and asks for explicit `--choice` evidence only when imported and later canonical changes genuinely overlap.

Normal runtime never derives authority from markdown implicitly. Use `/gsd rebuild markdown` for ordinary database-to-markdown realignment.
