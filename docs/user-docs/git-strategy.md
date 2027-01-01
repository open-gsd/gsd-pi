# Git Strategy

GSD uses git for milestone isolation and sequential commits within each milestone. You choose an **isolation mode** that controls where work happens. The strategy is fully automated — you don't need to manage branches manually.

## Isolation Modes

GSD supports three isolation modes, configured via the `git.isolation` preference:

| Mode | Working Directory | Branch | Best For |
|------|-------------------|--------|----------|
| `none` (default) | Project root | Current branch (no milestone branch) | Most projects — no isolation overhead |
| `worktree` | `.gsd-worktrees/<MID>/` | `milestone/<MID>` | Projects that need full file isolation between milestones |
| `branch` | Project root | `milestone/<MID>` | Submodule-heavy repos where worktrees don't work well |

### `none` Mode (Default)

Work happens directly on your current branch. No worktree, no milestone branch. GSD still commits sequentially with conventional commit messages, but there's no branch isolation.

Use this for hot-reload workflows where file isolation breaks dev tooling (e.g., file watchers that only see the project root), or for small projects where branch overhead isn't worth it.

If a worktree is gone but GSD detects unmerged work on its `milestone/<MID>` branch, the milestone stays open even with isolation off. When prompted, merge the branch into its intended target, validate that checkout again and retry completion.

### `worktree` Mode

Each milestone gets its own git worktree at `.gsd-worktrees/<MID>/` on a `milestone/<MID>` branch. All execution happens inside the worktree. On completion, the worktree is squash-merged to main as one clean commit. The worktree and branch are then cleaned up.

This provides full file isolation — changes in a milestone can't interfere with your main working copy.

Worktree mode requires the repository to have at least one commit. If `git.isolation: worktree` is configured in a zero-commit repo with no committed `HEAD`, GSD temporarily runs as `none` so startup can continue. After the first commit exists, the same preference resolves to `worktree`.

### `branch` Mode

Work happens in the project root on a `milestone/<MID>` branch. No worktree is created. On completion, the branch is merged to main (squash or regular merge, per `merge_strategy`).

Use this when worktrees cause problems — submodule-heavy repos, repos with hardcoded paths, or environments where worktree symlinks don't behave.

Branch mode also works in a zero-commit repository: GSD creates and enters the
unborn `milestone/<MID>` branch without requiring a commit target. Re-entering
that same unborn branch is a no-op, so staged and unstaged first-commit work is
preserved across auto-mode runs. A new run retries the configured isolation
mode instead of inheriting an earlier run's degraded-isolation flag.

## Branching Model (Worktree Mode)

```text
main ─────────────────────────────────────────────────────────
  │                                                     ↑
  └── milestone/M001 (worktree) ────────────────────────┘
       commit: feat: core types
       commit: feat: markdown parser
       commit: feat: file writer
       commit: docs: workflow docs
       ...
       → squash-merged to main as single commit
```

In **branch mode**, the flow is the same except work happens in the project root instead of a separate worktree directory.

In **none mode**, commits land directly on the current branch — no milestone branch is created, and no merge step is needed.

### Parallel Worktrees

With [parallel orchestration](./parallel-orchestration.md) enabled, multiple milestones run in separate worktrees simultaneously:

```text
main ──────────────────────────────────────────────────────────
  │                                      ↑              ↑
  ├── milestone/M002 (worktree) ─────────┘              │
  │    commit: feat: auth types                         │
  │    commit: feat: JWT middleware                     │
  │    → squash-merged first                            │
  │                                                     │
  └── milestone/M003 (worktree) ────────────────────────┘
       commit: feat: dashboard layout
       commit: feat: chart components
       → squash-merged second
```

Each worktree operates on its own branch with its own commit history. Merges happen sequentially to avoid conflicts.

### Key Properties

- **Sequential commits on one branch** — no per-slice branches, no merge conflicts within a milestone
- **Squash merge to main** — in worktree and branch modes, all commits are squashed into one clean commit on main (configurable via `merge_strategy`)

### Commit Format

Commits use conventional commit format with GSD metadata in trailers:

```text
feat: core type definitions

GSD-Task: M001/S01/T01

feat: markdown parser for plan files

GSD-Task: M001/S01/T02
```

## Worktree Management

These features apply only in **worktree mode**.

GSD refuses to create or remove a worktree when the folder that holds it is itself a symbolic link or Windows junction. That folder is `.gsd-worktrees` for new worktrees and may be `.gsd/worktrees` for older ones. Use a regular directory for the worktrees. If you keep project state elsewhere, you can link the entire `.gsd` directory. A different folder than GSD selected for the project needs your yes for the project files ([The `.gsd` folder](./configuration.md#the-gsd-folder)).

Choose a worktree name with letters A–Z or a–z, digits, hyphens or underscores. If Git can’t confirm a leftover or slice checkout, check the path GSD reports. It may leave the folder in place or move it to quarantine. Save or move the folder before retrying. Don’t run Git inside an unverified folder.

### Automatic (Auto Mode)

Auto mode creates and manages worktrees automatically:

1. When a milestone starts, a worktree is created at `.gsd-worktrees/<MID>/` on branch `milestone/<MID>`
2. Project/worktree state boundaries follow [Auto Mode's State Authority contract](./auto-mode.md#state-authority): source-code execution stays inside the worktree while Plan Milestone resolves canonical Project state through the project root
   SQLite WAL coordination is single-host only; do not share this runtime across machines, and see `src/resources/extensions/gsd/docs/COORDINATION.md` for the coordination constraints.
3. All execution happens inside the worktree
4. On milestone completion, the worktree is squash-merged to the integration branch
5. The worktree and branch are removed

If you merged outside GSD and the worktree is gone, GSD can finish the milestone once Git confirms the merge. If an automatic push fails after completion, check the warning and retry the push. The milestone stays complete.

Update GSD, then restart every session, including those in worktrees. Linked worktrees share one database, so the [first open in any of them upgrades it for all of them](./troubleshooting.md#upgrading-from-1230-to-1240). A link to the project’s `.gsd` folder still uses that shared database.

If a worktree has a separate `gsd.db`, GSD stops the merge and keeps the worktree. Run `/worktree import-db <name>` to preview the rows, status changes and any [UAT checks that must run again](./troubleshooting.md#gsd-says-that-it-moved-slice-artifacts-after-an-update). Check the preview before confirming. GSD refuses the import if the worktree has newer or conflicting workflow history or the proposed changes no longer match the preview.

GSD saves `gsd.db.before-worktree-import-<time>` before importing. After success it keeps the local file as `gsd.db.imported`.

### Manual

Use the `/worktree` (or `/wt`) command for standalone manual worktree management:

```bash
/worktree create
/worktree switch
/worktree merge
/worktree import-db
/worktree remove
```

Inside an active GSD TUI session, use `/gsd worktree` (or `/gsd wt`) for worktree commands that report through the session UI:

```bash
/gsd worktree list
/gsd worktree merge [name]
/gsd worktree clean
/gsd worktree remove <name> [--force]
```

`list` shows each worktree's branch, path, diff stats, commit count, and whether it is clean, unmerged, or has uncommitted changes. `merge` brings a worktree back into the detected main branch and removes it afterward; if the worktree has dirty files, GSD tries to auto-commit them before merging. `clean` removes only merged or empty worktrees and keeps anything with pending changes. `remove` refuses to discard unmerged or uncommitted work unless you pass `--force`.

When there is work to merge, `gsd worktree merge <name>` stops if the main checkout has staged files or unresolved conflicts. Resolve any existing conflicts and commit or unstage the changes before retrying.

If the merge hits a conflict, GSD keeps the worktree. In that worktree, merge the main branch into your branch (for example, `git merge main`), resolve the conflicts and commit. Return to the main checkout and retry `gsd worktree merge <name>`.

When forced removal finds uncommitted work, GSD treats the worktree contents as recoverable data instead of deleting them. It moves the checkout to `.gsd/quarantine/worktrees/<name>-<timestamp>/`, writes `.gsd-quarantine.json` with the original path, branch, and `git status --porcelain` output, removes the quarantined `.git` pointer, and keeps the milestone branch. Inspect, copy, or merge any salvageable files from the quarantine before deleting it. If quarantine cannot be created, GSD leaves the original worktree in place.

## Workflow Modes

Instead of configuring each git setting individually, set `mode` to get sensible defaults for your workflow:

```yaml
mode: solo    # personal projects — auto-push, squash, simple IDs
mode: team    # shared repos — unique IDs
```

| Setting | `solo` | `team` |
|---|---|---|
| `git.auto_push` | `true` | `false` |
| `git.merge_strategy` | `"squash"` | `"squash"` |
| `git.isolation` | `"none"` | `"none"` |
| `unique_milestone_ids` | `false` | `true` |

Mode defaults are the lowest priority — any explicit preference overrides them. For example, `mode: solo` with `git.auto_push: false` gives you everything from solo except auto-push.

Existing configs without `mode` work exactly as before — no defaults are injected.

## Git Preferences

Configure git behavior in preferences:

```yaml
git:
  auto_push: false            # push after commits
  remote: origin
  snapshots: false            # WIP snapshot commits
  main_branch: main           # primary branch name
  isolation: none             # "none" (default), "worktree", or "branch"
  auto_pr: false              # create PR on milestone completion
  pr_target_branch: develop   # PR target branch (default: main)
```

`git.push_branches`, `git.pre_merge_check` and `git.commit_type` have no effect. See [Configuration](./configuration.md#git).

### Automatic Pull Requests

For teams using Gitflow or branch-based workflows, GSD can automatically create a pull request when a milestone completes:

```yaml
git:
  isolation: worktree    # or branch
  auto_pr: true
  pr_target_branch: develop
```

This pushes the milestone branch and creates a draft PR targeting `develop` (or whichever branch you specify). Requires a configured remote and `gh` CLI installed and authenticated. It does not need `auto_push`. See [git.auto_pr](./configuration.md#gitauto_pr) for details.

## Self-Healing

GSD includes automatic recovery for common git issues:

- **Detached HEAD** — merge and worktree flows now refuse to proceed from a detached project root instead of silently switching branches. Check out the intended integration branch, then resume.
- **Stale lock files** — removes `.git/index.lock` only after it is older than 5 minutes, so active git operations on large repos are not interrupted.
- **Interrupted git operations** — recovery can abort leftover rebase, cherry-pick, or revert state from a killed worker before reconciling merge state.
- **Unsafe branch resets** — worktree and branch-mode setup refuses to force-reset a milestone branch if doing so would orphan commits that are not reachable from the start point.
- **Orphaned worktrees** — detects and offers to clean up abandoned worktrees (worktree mode only)

Run `/gsd doctor` to check git health manually.

## Native Git Operations

GSD uses libgit2 via native bindings for read-heavy operations in the dispatch hot path. This eliminates ~70 process spawns per dispatch cycle, improving auto-mode throughput.
