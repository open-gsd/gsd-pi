# Troubleshooting

## `/gsd doctor`

The built-in diagnostic tool validates `.gsd/` integrity:

```bash
/gsd doctor
```

It checks:

- File structure and naming conventions
- Roadmap ↔ slice ↔ task referential integrity
- Completion state consistency
- Database artifact rows whose rendered files are missing on disk, including warning-only diagnostics for missing user-authored context and research files
- Git worktree health (worktree and branch modes only — skipped in none mode)
- Workflow database availability and lock-holder diagnosis
- Stale DB-backed runtime records and orphaned runtime files
- Disk-only orphan milestone stub directories
- Preference parse and validation diagnostics (malformed `PREFERENCES.md` frontmatter or invalid settings)

## Terminal setup status

Run this read-only diagnostic in your normal terminal before changing keyboard settings:

```bash
gsd setup terminals --status
```

It reports terminal environment hints, conventional config-file locations (by recognisable label, not absolute path), selected declarations in local Ghostty or VS Code config, and optional manual checks. It does not negotiate keyboard protocols, identify the active terminal profile, execute config scripts, follow includes, print arbitrary config values, or change any settings. Where terminal identity is ambiguous, multiplexed, redirected or WSL, it inspects file metadata only; it skips config inspection on SSH. Linked paths and non-regular files are not inspected, and text reads are limited to 128 KiB per candidate.

The command is opt-in; GSD does not interrupt first run or change its normal startup. Use the exact command above (or `gsd setup terminals --help`); there is no apply mode. For modified-key symptoms, review the [terminal setup guide](../../packages/pi-coding-agent/docs/terminal-setup.md) and test your current shortcuts before making manual changes. A declaration in a user config does not prove that the active profile uses it.

## Common Issues

### Upgrading from 1.23.0 to 1.24.0

GSD 1.24.0 requires Node.js 22.19.0 or newer. It won't start on older versions.

**Close all GSD sessions for the project, including those in worktrees. If you might go back, copy the whole `.gsd/` folder before running 1.24.0.** If it’s a link, copy the contents of its target. Check that the copy includes `gsd.db`.

The first command that opens the project database upgrades it from v51 to v52. This includes read commands such as `gsd headless status`, `gsd headless query` or `gsd read progress --project .`. Afterward, 1.23.0 refuses to open it with `gsd.db schema is v52, newer than the v51 this gsd-pi supports. Update gsd-pi (npm i -g @opengsd/gsd-pi) before opening this project.`

If you have SQLite installed, check the version without opening GSD by running `sqlite3 -readonly .gsd/gsd.db "PRAGMA user_version;"` in the main checkout. In GSD, `/gsd inspect` shows the version **after** opening the database.

#### Restoring the database after an upgrade

Before upgrading v51, GSD saves a copy beside the database. An earlier version may already have saved `gsd.db.backup-v51`, so the upgrade copy may be `gsd.db.backup-v51.latest`.

If a file is locked, close other sessions and programs using the folder. A lock can also cause a `DB unavailable` message or a timeout. Don’t run `/gsd migrate` to clear a lock. If the disk is full, free space on the drive holding the database. Then retry the original command.

To recover earlier project records, stop auto mode and close other sessions.

1. In the main checkout, run `/gsd db restore-backup`. Choose the newest v51 copy marked `quick_check ok`. GSD uses `.latest` after the original name, then `.latest-2`, `.latest-3` and so on.
2. Check what the restore would replace. For example, if you chose the `.latest` copy, run `/gsd db restore-backup --backup .gsd/gsd.db.backup-v51.latest`. If GSD says the restore window is closed, first check that you chose the newest copy.
3. Continue only if you agree to replace the database and lose later changes to it. Run the same command again and append the exact `--consent=...` argument GSD printed. If your project path contains a space, keep the relative path starting with `.gsd/`.

This restores database records only. When 1.24.0 reopens the restored v51 copy, even during the restore itself, it upgrades it again. To return to 1.23.0, use the whole folder you saved before upgrading.

#### Going back to 1.23.0

1. Close all GSD sessions. In the same checkout, move everything out of the current `.gsd/` folder to a safe place. If it's a link, leave the link in place and move the contents of its target. Do this for every project you have opened with 1.24.0.
2. Copy the saved contents into the empty folder, except `worktrees/`. If the contents you moved aside include `worktrees/`, move that folder back instead, because it holds code. Don't combine anything else from the two versions. This restores GSD records only up to the backup and leaves your code as it is.
3. Switch back to 1.23.0. For a global npm install, run `npm install -g @opengsd/gsd-pi@1.23.0`. Move `~/.gsd/agent/managed-resources.json` aside if present (`$GSD_HOME/agent/managed-resources.json` if you set `GSD_HOME`). If that file lists a newer version, 1.23.0 stops with `Version mismatch detected`.
4. Run `gsd headless status` in the project and check that it shows your saved progress.

#### First start and headless commands

If the project still has plans in `.gsd/milestones/`, the first start moves them to `.gsd/phases/`. Look in the backup under `.gsd-backups/migrate-*/` for personal notes you kept only in the old folders.

On one Windows PC, the first start with this move took about 100 seconds for 60 milestones and 250 seconds for 150. The wait counts toward the [time limit for each headless attempt](./commands.md#headless-mode). For `gsd headless status`, the default is five minutes. Add `--timeout 0` to remove that limit.

A refused or failed headless command now exits with `1`, and a blocked command exits with `10`. Update scripts that relied on `0` in these cases.

If the move stops, [close programs using the folders and retry](#flat-phase-migration-does-not-finish-during-startup). If GSD suggests `/gsd doctor rescue`, [preview the repair before approving it](#project-is-stuck-between-two-file-layouts).

### Recovery after an interrupted move or copy

If a move or copy leaves a recovery journal open in GSD 1.24.0 or later, use 1.24.0 or later to finish recovery. GSD 1.23.0 and earlier cannot read the new journal and will stop when opening the project. Reopen the project with the updated version. If GSD still blocks writes, run `/gsd doctor` to review the files it kept.

### Upgrade from older gsd-pi installs

**Symptoms:** `gsd` exits with a version or managed-resource mismatch, or an old global `gsd-pi` install still shadows the new package.

**Fix:** Clear stale local update/resource state, then install the scoped package:

macOS / Linux:

```bash
sudo npm uninstall -g gsd-pi
rm -f ~/.gsd/.update-check ~/.gsd/agent/managed-resources.json
sudo npm install -g @opengsd/gsd-pi@latest
```

To move from the old npm global package to a pnpm global install:

```bash
npm uninstall -g gsd-pi @opengsd/gsd-pi
rm -f ~/.gsd/.update-check ~/.gsd/agent/managed-resources.json
pnpm setup
exec $SHELL -l
pnpm add -g @opengsd/gsd-pi@latest
command -v gsd
gsd --version
```

If the old npm package was installed with `sudo`, use `sudo npm uninstall -g gsd-pi` for that first uninstall step. pnpm can only remove packages that pnpm installed.

Windows PowerShell:

```powershell
Remove-Item "$env:USERPROFILE\.gsd\.update-check" -Force -ErrorAction SilentlyContinue
Remove-Item "$env:USERPROFILE\.gsd\agent\managed-resources.json" -Force -ErrorAction SilentlyContinue
npm install -g @opengsd/gsd-pi@latest
```

Windows Command Prompt:

```bat
del "%USERPROFILE%\.gsd\.update-check" 2>nul
del "%USERPROFILE%\.gsd\agent\managed-resources.json" 2>nul
npm install -g @opengsd/gsd-pi@latest
```

Or run the installer from the new package on any OS:

```bash
npx @opengsd/gsd-pi@latest
```

After that, routine upgrades use `gsd upgrade`, `gsd update`, or `/gsd update` in a session.

### pnpm says the global bin directory is not in PATH

**Symptoms:** `pnpm add -g`, `pnpm remove -g`, or another pnpm global command fails with `The configured global bin directory ... is not in PATH`.

**Cause:** pnpm refuses global package operations until its global bin directory is configured in your shell.

**Fix:**

```bash
pnpm setup
exec $SHELL -l
pnpm remove -g @opengsd/gsd-pi
```

For a one-terminal workaround on macOS/Linux, add the directory from the error to `PATH` before retrying:

```bash
export PATH="/path/from/pnpm-error:$PATH"
pnpm remove -g @opengsd/gsd-pi
```

Replace the path with the exact global bin directory from your pnpm error message.

### Auto mode loops on the same unit

**Symptoms:** The same unit (e.g., `research-slice` or `plan-slice`) dispatches repeatedly, then auto mode pauses with an "Artifact verification failed..." error after 3 artifact verification retries.

**Causes:**

- Stale cache after a crash — the in-memory state doesn't reflect the recorded result
- The LLM didn't record the unit's result in the database (for example, it wrote a file directly and did not call the save tool)

**Fix:** Run `/gsd doctor` to repair state, then resume with `/gsd auto`. If the issue persists, read the pause message: it names the result that is missing. A file on disk does not count as the result; see [Artifact Verification Retries](./auto-mode.md#artifact-verification-retries).

### Auto mode reports that `gsd.db` is locked

Close other sessions for this project and retry `/gsd doctor`. Never delete `gsd.db`, `gsd.db-wal` or `gsd.db-shm` to clear a lock.

- **Windows** — Open Resource Monitor and search **Associated Handles** for `gsd.db`. Close the program holding it after checking that it’s safe to stop. Doctor can’t stop it for you on Windows.
- **macOS and Linux** — Review the processes listed for `db_locked`. Close your other sessions before running `/gsd doctor fix`. It can stop a GSD session that’s still open and waiting for input. Doctor must be able to read the database. It only stops a GSD process you own that started at least five minutes ago, is sleeping or idle now and is still the same process that Doctor checked. A matching worker record isn’t required. Doctor skips a reused process ID. It also skips an active or stopping worker if its heartbeat is at most five minutes old or unreadable.

If Doctor skips a process, check the reason and close the stale session from its own terminal. Run `/gsd doctor` again before retrying `/gsd auto`.

### Reactive execute writes `S##-REACTIVE-BLOCKER.md`

**Symptoms:** A parallel `reactive-execute` batch finishes with a warning that GSD wrote a reactive blocker and advanced.

**Cause:** The batch exhausted artifact verification retries while one or more dispatched tasks were still open in the database with no Attempt Result. Instead of re-dispatching the same parallel batch forever, GSD records a recovery block for the slice and writes `S##-REACTIVE-BLOCKER.md` as a diagnostic that records summary-present and summary-missing tasks. The blocker is not lifecycle authority; follow-up task state comes from the canonical database Attempt/recovery records.

**Fix:** Inspect the blocker file and `/gsd status`. If work is still required, use the appropriate explicit recovery path such as retrying the failed Attempt, reopening a terminal task, or replanning the task before depending on later slice or milestone artifacts.

### Auto mode stops with a liveness wedge

**Symptoms:** Auto mode reports a wedge id, the guard that blocked, and a sanctioned recovery command. Re-running `/gsd auto` prints the same notice instead of entering the loop. This can also follow repeated `already-active` dispatch-claim skips.

**Cause:** The same guard or non-advancing outcome read byte-identical inputs twice. The wedge is stored in the workflow database, so interleaved dispatches and process restarts do not clear it.

**Fix:** Apply the sanctioned recovery printed in the wedge notice. For an `already-active` claim, resolve the underlying active-claim or worker state, usually with `/gsd doctor` or `/gsd doctor fix`. Then run the exact `/gsd auto --resume-wedge <id>` command from the notice; the ID must name the currently open wedge. GSD rechecks the originating guard and resumes only after its blocker clears. If the recovery is incomplete, the wedge and counter are preserved and auto mode remains stopped; if the re-entry probe still reads the unchanged blocker, the same wedge reopens immediately.

### Auto mode reports an idempotency conflict for `attempt.route`

**Symptoms:** Auto mode stops with `domain operation idempotency conflict for key internal:auto:attempt.route:<id>`, and each new `/gsd auto` ends in the same liveness wedge. The task does not start.

**Cause:** Version 1.23.0 and earlier versions could request a second recovery decision for a failed task instead of the stored one. The database refused the second request.

**Fix:** Update GSD, then run the `/gsd auto --resume-wedge <id>` command from the wedge notice. Auto mode uses the stored decision. If that decision is a retry, the task starts again. You do not need to edit the database.

If auto mode then stops with `Task recovery stopped for Attempt <id>`, a different operation holds the key and there is no stored decision that auto mode can use. The message shows the key, and the ID, type and time of that operation. Auto mode did not run the task again. If you start auto mode again, also with `--resume-wedge`, it stops at the same place. Do not reset or undo the task to get past this stop. Open a GSD issue and include the details from the message.

### Auto mode pauses after a timeout or finalize failure

**Symptoms:** Auto mode reports a unit hard timeout, a finalize timeout, or a post-unit closeout failure. For `failed finalize twice with identical inputs`, follow [Repeated Finalize Failures](auto-mode.md#repeated-finalize-failures).

**What to inspect:**

- `.gsd/runtime/<unit-type>/<unit-id>.json` shows the latest runtime phase, timeout timestamp, recovery attempts, and progress marker. Timeout recovery uses progress kinds such as `idle-recovery-retry`, `hard-recovery-retry`, `finalize-pre-timeout`, `finalize-post-timeout`, and `finalize-success`.
- `.gsd/journal/` shows the ordered loop events. Look for `unit-end`, then `post-unit-finalize-start`, `post-unit-finalize-end`, and `iteration-end`.
- `post-unit-finalize-end.status` tells you whether closeout completed, retried, stopped, or failed. `iteration-end.status` and `iteration-end.reason` show the final loop outcome that caused auto mode to continue, retry, pause, or stop.
- `.gsd/git-action-failures.log` appends each failed post-unit git action with timestamp and action mode (`commit` or `merge`) so you can inspect the exact git error that paused auto mode.

**Fix:** If the runtime record shows fresh recovery progress, resume with `/gsd auto`; the failsafe defers cancellation while recovery is actively producing durable output. If the journal shows a stopped finalize reason such as a git closeout failure or repeated finalize timeout, inspect `.gsd/git-action-failures.log`, resolve the underlying git issue, then resume.

### Auto mode retries or pauses after a commit hook rejects task changes

**Symptoms:** After an `execute-task` unit passes verification, auto mode reports `Git commit failed... Retrying task remediation (attempt 1/2)` or later reports that git commit failed after 2 remediation attempts and pauses. `.gsd/git-action-failures.log` contains the full hook output.

**Cause:** The post-task `git commit` was rejected by hook-owned content, commonly a pre-commit lint, formatting, secret, or policy check. GSD classifies this path as `hook-content`, injects the hook output into a bounded task remediation retry, and gives the agent up to 2 attempts to fix the committed content. This is separate from transient git lock failures, which use the short git retry path instead.

**Fix:** Inspect `.gsd/git-action-failures.log` and the hook output, fix the failing content or hook configuration, then resume with `/gsd auto`. In parent workspaces, if some repositories already committed before another repository's hook failed, reconcile the partially committed state manually before resuming; GSD pauses that case instead of re-running the task so it does not duplicate already-committed work.

### Wrong files in worktree

**Symptoms:** Planning artifacts or code appear in the wrong directory.

**Cause:** The LLM wrote to the main repo instead of the worktree.

**Fix:** This was fixed in a recent release. If you're on an older version, update. The dispatch prompt now includes explicit working directory instructions.

### Milestone entry blocked by degraded worktree isolation

**Symptoms:** Auto mode fails milestone entry with an isolation-degraded warning, often after a previous worktree cleanup/create problem on Windows.

**Current behavior:** When isolation is configured as `worktree`, GSD now attempts a safe fallback to milestone `branch` mode instead of hard-failing immediately. Bootstrap also surfaces a specific isolation-degraded notification so the cause is visible.

**Fix:**

- Close editors, terminals, or antivirus tools that may be locking `.gsd-worktrees/*` paths.
- If the old worktree has salvageable changes, merge it with `/gsd worktree merge <MID>`.
- If the old worktree is stale and should be discarded, remove it with `/gsd worktree remove <MID>`.
- Run `/gsd doctor fix`, then retry `/gsd auto`. If fallback already succeeded, work continues on `milestone/<MID>` in the project root for that milestone.

### Forced worktree removal created a quarantine

**Symptoms:** `/gsd worktree remove <MID> --force` reports that dirty worktree contents were quarantined under `.gsd/quarantine/worktrees/<name>-<timestamp>/`.

**Current behavior:** GSD preserves uncommitted files instead of deleting them. The quarantine contains `.gsd-quarantine.json` with the original worktree path, branch, timestamp, and `git status --porcelain` output. The milestone branch is preserved, so recovery can use either the quarantined files or the branch.

**Fix:** Inspect the quarantine and copy or merge anything you still need. Delete the quarantine directory only after confirming there is nothing left to salvage.

### Windows `EPERM` / `EBUSY` while removing stale worktree directories

**Symptoms:** Startup or milestone entry fails during stale worktree cleanup with `EPERM` or `EBUSY` from directory removal.

**Cause:** A process still holds a handle under an old worktree path, preventing cleanup.

**Current behavior:** GSD now fails with a targeted error explaining that file locks blocked cleanup and advising you to close locking tools before retrying.

**Fix:**

- Close apps that might hold file locks (editors, shells in old worktree paths, antivirus/indexers).
- Retry the command after a short delay.

### Flat-phase migration does not finish during startup

**Symptoms:** Startup shows `GSD did not finish the move of the plan files to .gsd/phases` with the reason, or fails because GSD cannot open the workflow database.

**Cause:** The project still uses the old `.gsd/milestones/` layout. GSD backs up the old files and rebuilds the plans from the database. It does not import edits made only in those files. A backup, rename, delete, or flat-phase verification failure stops the migration: GSD keeps starting, tries again at every start, and `/gsd doctor` names the same reason when the failure could be recorded, until the migration finishes. If the workflow database itself cannot be opened, startup throws before the migration begins (in headless mode this error is logged rather than printed at startup). When the database is missing or empty beside planned legacy markdown, GSD still starts, changes nothing on disk, and shows an `authority-missing` warning. Commands that need the workflow database are refused until you choose what to do: restore a backup with `/gsd db restore-backup`, or review the import with `/gsd recover`. Use `/gsd db start-empty` only if you intend to start without the earlier history. If a populated database lacks an identity found in the legacy markdown, GSD leaves the layout in place and warns you to run `/gsd recover`.

**Fix:**

- Make sure you are starting GSD from the project root and that `.gsd/gsd.db*`, `.gsd/`, and `.gsd-backups/` are readable and writable on local disk.
- Close editors, shells, sync tools, antivirus/indexers, or other processes that may be locking `.gsd/milestones/`, `.gsd/milestones.migrating/`, `.gsd/phases/`, or `.gsd-backups/`.
- If the database is damaged or missing and rendered markdown is the state you intentionally want to import, use `/gsd recover` after database access is restored, then approve its exact Preview hash. It preserves existing rows absent from markdown and retains a verified pre-import backup; see [Migration from v1](./migration.md#post-migration) for the recovery contract.
- Start GSD again after fixing the underlying issue. The migration retries on the next startup and resumes an interrupted run from `.gsd/milestones.migrating/`. If the message names `/gsd doctor rescue`, that command repairs the project too. It refuses links, invalid file names, and missing, empty, or damaged databases; the message then gives only the reason, which you fix first. Keep `.gsd-backups/migrate-*` snapshots until the project starts successfully and `/gsd doctor` passes.

### Project is stuck between two file layouts

**Symptoms:** GSD starts, but shows `This project is stuck between two file layouts`. `/gsd doctor` reports `layout_rescue_required`.

- **It stops:** Commands that write project files say `GSD does not change its files until you run /gsd doctor rescue`. Reading still works.
- **It only warns:** `/gsd doctor` says that `.gsd/phases` has no roadmap. The start of GSD does not show this, and managed writes continue. GSD can write the roadmap again from the database.

**Cause:** The move to `.gsd/phases/` was interrupted. GSD checks the two old plan folders, `.gsd/milestones/` and `.gsd/milestones.migrating/`. If the folder it would discard contains unique data, it stops and shows the rescue command. It also stops for a link in these folders, for a `.gsd-backups` that is a link, for an unfinished move of an older version, and for an unfinished rescue. Smaller differences, such as an empty file, do not stop it: GSD saves both folders and continues. An unfinished rescue can already have moved files to `.gsd/quarantine/`; the message names the folder.

The message can also name possible copies in `.gsd-backups/`. GSD found them by their folder name and did not check them.

**Fix:**

1. Close all other GSD windows of this project, and stop auto mode.
2. Run `/gsd doctor rescue` in the main project folder, or use `gsd headless doctor rescue` there without a session. The headless command exits with `1` when it shows a plan awaiting approval. The preview changes no project file. It shows the project, the database, the size of the copy, and a command that ends with `--consent=...`. The space it needs is estimated.
3. Review the plan. If you agree, run the exact command it prints. If the plan or files GSD would replace have changed, review the new plan.

The rescue copies `.gsd/` and `.planning/` to `.gsd-backups/rescue-<time>-<id>/` and compares every file, once after the copy and once directly before the first move. Then it moves the old plan folders to `.gsd/quarantine/rescue-<time>-<id>/`, and writes the plan files again from the database. This can replace `.md` files directly in `.gsd/`; the copy has the versions from before.

The copy leaves out `.gsd/worktrees/`, which the rescue does not change, the lock files of GSD, and the shared memory file of the database (`gsd.db-shm`). It also leaves out the record of the rescue, `.gsd/rescue-receipt.json`. This file is kept separately and moves to `.gsd/quarantine/` at the end.

**What is not merged:** The database decides. Plans, notes or changes that exist only in files do not get into the database. To get them back:

1. Read `RESCUE-REPORT.txt`. The last line of the result names the exact file. It names every place.
2. Make a new, empty folder outside `.gsd/` and `.gsd-backups/`, and copy the files you want into it from `.gsd-backups/rescue-<time>-<id>/.gsd/` and `.gsd-backups/rescue-<time>-<id>/.planning/`. Do not copy the old folders back into `.gsd/`; the project would be stuck again.
3. Compare them with `.gsd/phases/`, and enter what is missing through GSD.

Keep the copy until you are sure that nothing is missing. GSD never removes it.

**If the rescue stops:** Keep all copies and any `.gsd/rescue-receipt.json`. Correct the cause that the message names, and run `/gsd doctor rescue` again. After a hard stop there can be no message: wait 10 minutes and run the preview again. Follow the latest instructions. If the rescue already finished, look for `RESCUE-REPORT.txt` in the latest successful backup. Every new run makes one more copy, so it needs the space again.

- `another program has the project database open`: close other GSD windows, editors and database tools that use `.gsd/gsd.db`.
- `is a link` or `is on another disk`: the rescue only works on plain folders. This includes `.gsd-backups/` and the copies in it.
- `.gsd-backups is a link or a file`: rename it, and make a plain folder with the name `.gsd-backups`. Then start GSD again.
- `has a line break in its name` or `cannot all be listed`: rename the file or folder that the message names, or a named stream in that folder. If the path is very long, shorten the name of that file or folder.
- `too long for a network path`: shorten the name of the file or folder that the message names, inside the project. Leave the project folder where it is. GSD refuses a project that was moved.
- `cannot be listed`: close programs that use the folder and try again. If the message stays, report it with your Windows version.
- `is not there under exactly this name`: another program may have renamed the folder that the message names. Close it and try again.
- `is another spelling`: rename the folder to the name in the message. If a folder with that name exists too, move one of them out of `.gsd/` and keep it.
- `the first copy ... is not complete`: put the file that the message names back into that copy.
- `rescue-receipt.json is damaged or belongs to another project`: leave the file where it is. GSD cannot tell which copy the earlier rescue made. The message names possible copies that GSD did not check, so compare them with your project before you change anything.
- `__phases has a name that is reserved for compatibility with older backups`: run `/gsd doctor rescue`. It keeps the file or folder in the copy and in `.gsd/quarantine/`.
- `Try again in a moment`: another GSD process is moving the plan files. After a hard stop this can take 10 minutes, if GSD cannot prove that the process ended (for example, it ran on another computer, for another user, or was an older version).
- `The native part of GSD is missing`: install GSD again, then repeat the command.

### `command not found: gsd` after install

**Symptoms:** `npm install -g @opengsd/gsd-pi@latest` succeeds but `gsd` isn't found.

**Cause:** npm's global bin directory isn't in your shell's `$PATH`.

**Prevention:** The guided installer (`npx @opengsd/gsd-pi@latest`) checks PATH during setup and warns before you hit this error.

**Fix:**

```bash
# Find where npm installed the binary
npm prefix -g
# Output: /opt/homebrew (Apple Silicon) or /usr/local (Intel Mac)

# Add the bin directory to your PATH if missing
echo 'export PATH="$(npm prefix -g)/bin:$PATH"' >> ~/.zshrc
source ~/.zshrc
```

**Workaround:** Run `npx @opengsd/gsd-pi@latest` or `$(npm prefix -g)/bin/gsd` directly.

**Common causes:**

- **Homebrew Node** — `/opt/homebrew/bin` should be in PATH but sometimes isn't if Homebrew init is missing from your shell profile
- **Version manager (nvm, fnm, mise)** — global bin is version-specific; ensure your version manager initializes in your shell config
- **oh-my-zsh** — the `gitfast` plugin aliases `gsd` to `git svn dcommit`. Check with `alias gsd` and unalias if needed

### `npm install -g @opengsd/gsd-pi@latest` fails

**Common causes:**

- Missing workspace packages — fixed in a recent release
- `postinstall` hangs on Linux (Playwright `--with-deps` triggering sudo) — fixed in a recent release
- Node.js version too old — requires ≥ 22.19.0
- If RTK extraction fails, check that the system `tar` is available (`System32\tar.exe` on Windows).
- `ETARGET: No matching version found` / `notarget` — the `@opengsd/gsd-pi` package has not been published to the npm registry yet for the requested version (see below)

If `gsd-browser` cannot download the release file from GitHub or verify its checksum, npm stops the entire `gsd-pi` installation. The browser installer does not try another version. Check that you can reach the GitHub release download, then retry the installation.

**If you see `ETARGET` or `notarget` (package not found on npm):**

The `@opengsd/gsd-pi` package is published to npm from tagged releases. If a release is in progress or you are on a pre-release branch, the package may not yet be available on the public npm registry.

Options:

1. **Wait and retry** — check [npm for @opengsd/gsd-pi](https://www.npmjs.com/package/@opengsd/gsd-pi) to confirm whether a release has landed, then retry.

2. **Use `npx` instead of a global install** — `npx @opengsd/gsd-pi@latest` fetches the package on demand and may pick up the most recently published version without a local cache:

   ```bash
   npx @opengsd/gsd-pi@latest
   ```

3. **Build from source** — clone the repository and build locally:

   ```bash
   git clone https://github.com/open-gsd/gsd-pi.git
   cd gsd-pi
   pnpm install --frozen-lockfile
   pnpm run build
   npm install -g .
   ```

   Requires Node.js ≥ 22.19.0 and pnpm. If `pnpm` is not installed: `npm install -g pnpm`.

### Provider errors during auto mode

**Symptoms:** Auto mode pauses with a provider error (rate limit, server error, auth failure).

**How GSD handles it:**

| Error type | Auto-resume? | Delay |
|-----------|-------------|-------|
| Rate limit (429, "too many requests") | ✅ Yes | retry-after header or 60s |
| Server error (500, 502, 503, "overloaded") | ✅ Yes | 30s |
| Auth/billing ("unauthorized", "invalid key") | ❌ No | Manual resume |

For transient errors, GSD pauses briefly and resumes automatically. For permanent errors, configure fallback models:

```yaml
models:
  execution:
    model: claude-sonnet-4-6
    fallbacks:
      - openrouter/minimax/minimax-m2.5
```

**Headless mode:** `gsd headless auto` auto-restarts the entire process on crash (default 3 attempts with exponential backoff). Combined with provider error auto-resume, this enables true overnight unattended execution.

For common provider setup issues (role errors, streaming errors, model ID mismatches), see the [Provider Setup Guide — Common Pitfalls](./providers.md#common-pitfalls).

### Budget ceiling reached

**Symptoms:** Auto mode pauses with "Budget ceiling reached."

**Fix:** Increase `budget_ceiling` in preferences, or switch to `budget` token profile to reduce per-unit cost, then resume with `/gsd auto`.

### Preferences file ignored or settings not taking effect

**Symptoms:** On session start, `/gsd doctor`, or when starting auto mode, GSD reports a warning or error like `GSD project preferences error: .gsd/PREFERENCES.md could not be parsed.` or `GSD global preferences warning: ~/.gsd/PREFERENCES.md contains invalid settings.` Settings from the file appear to have no effect.

**Cause:** The preferences file has malformed YAML frontmatter (for example a missing closing `---` delimiter or a YAML syntax error) or contains invalid settings. Parse failures cause the whole file to be ignored — GSD normally falls back to a valid global or legacy preferences file. Invalid individual settings are sanitized or dropped while the rest of the file still applies. Preferences never throw; the diagnostics make the problem visible instead of failing silently. A malformed project file that attempts to configure `runtime.contract` is the safety exception: GSD preserves an invalid-contract marker so runtime operations fail closed rather than using another contract.

**Fix:** Run `/gsd doctor` to see the file path, the parse/validation message, and (for YAML errors) the line and column. Fix the reported issue in the named file, then rerun the command. Auto-mode re-surfaces these diagnostics at preflight so they are visible before long-running automation proceeds.

### Parent workspace repository warnings

**Symptoms:** `/gsd doctor` reports `workspace_repo_path_missing` or `workspace_repo_not_a_repo` for a repository declared under `workspace.repositories` in `.gsd/PREFERENCES.md`.

**What it means:** In `workspace.mode: parent`, each declared child path must exist and be a git repository at its own root. A typo such as `frontned` produces `workspace_repo_path_missing`; an ordinary directory inside the parent repo produces `workspace_repo_not_a_repo`.

**Fix:** Create or clone the child repository at the configured path, initialize git in that directory if it should become a repository, or update `workspace.repositories.<id>.path` to the actual child repo root. Parent workspace paths must still resolve inside the project root; sibling paths such as `../frontend` are rejected by preference validation.

If preferences combine `mode: team` with `workspace.mode: parent`, GSD also warns that team branch-push and PR behavior is still root-scoped and will not push child repositories. Push or open PRs for child repos manually, or switch to `mode: solo` when team branch automation is not needed.

### Auto mode says another session is running

**Symptoms:** Auto mode won't start, says another session is running.

**Fix:** Let the other session finish or run `/gsd stop`. Use **Force start** from `/gsd auto` only if that session is stuck. After three seconds, GSD can forcibly stop the session and its child processes. You may lose unfinished work.

If GSD cannot verify the session, close it in its original terminal. For a background worker, confirm it belongs to this project before ending it in your process manager. Check other hosts and containers sharing the project. Only when no session is running, remove the files named in the stop message. For an unmatched worker from another host, wait a minute for its heartbeat to expire, review `/gsd doctor`, then run `/gsd doctor --fix`. Retry `/gsd auto`.

### Git merge conflicts

**Symptoms:** `/gsd` commands are blocked, or auto mode pauses/stops with unresolved Git conflicts.

**What happens:** Before most `/gsd` commands run, GSD probes the project root (and the active milestone worktree when present) for unmerged paths, conflict markers (`git diff --check`), and stale merge/rebase state. It auto-heals safe paths (`.gsd/` runtime files and build artifacts), aborts stale merge state when there are no unmerged paths, then blocks if product code conflicts remain.

**Fix:**

- Resolve remaining conflicts in your source files, then run `/gsd doctor`.
- While conflicts remain, these commands still run: `/gsd doctor`, `/gsd closeout …`, and `/gsd dispatch complete-milestone …`.
- Re-run your original command after `git status` is clean.

Auto mode **pauses** on product conflicts after heal; it **stops** when Git state cannot be verified (fail-closed probe).

### Auto mode stops before merge with preflight conflict/overlap errors

**Symptoms:** Auto mode stops with a pre-merge reason like unresolved Git conflicts or dirty working tree overlap.

**What it means:** Milestone merge preflight now fail-closes before merge when either:

- the repo already has unresolved conflict stages (`git diff --name-only --diff-filter=U` is non-empty), or
- local dirty files overlap files modified by the milestone branch.

In these states GSD does not auto-stash and does not auto-fix; it stops so you can resolve safely.

**Fix:**

- Resolve conflict markers and stage the resolved files.
- Commit, stash, or discard overlapping local edits outside GSD.
- Re-run `/gsd auto` after `git status` is clean (or at least free of overlapping/conflicted paths).

### Auto mode stops after merge with postflight stash recovery

**Symptoms:** Auto mode reports `Post-merge stash restore failed for milestone <MID>` or `postflight-stash-restore-failed`.

**What it means:** The milestone merge itself completed, but GSD could not automatically restore the pre-merge stash of local user changes. GSD records the merge as complete before stopping, so resuming auto mode will not rerun the already completed milestone merge.

**Fix:** Inspect `git status` and the named stash, manually recover or drop the stashed local changes, then rerun `/gsd auto`.

### Pre-dispatch says the milestone integration branch no longer exists

**Symptoms:** Auto mode or `/gsd doctor` reports that a milestone recorded an integration branch that no longer exists in git.

**What it means:** The integration branch recorded for the milestone in the GSD database (`<MID>-META.json` is a copy of that record) still points at the branch that was active when the milestone started, but that branch has since been renamed or deleted.

**Current behavior:**

- If GSD can deterministically recover to a safe branch, it no longer hard-stops auto mode.
- Safe fallbacks are:
  - explicit `git.main_branch` when configured and present
  - the repo's detected default integration branch (for example `main` or `master`)
- In that case `/gsd doctor` reports a warning and `/gsd doctor fix` rewrites the stale metadata to the effective branch.
- GSD still blocks when no safe fallback branch can be determined.

**Fix:**

- Run `/gsd doctor fix` to rewrite the stale milestone metadata automatically when the fallback is obvious.
- If GSD still blocks, recreate the missing branch or update your git preferences so `git.main_branch` points at a real branch.

### `/gsd doctor` reports `orphan_milestone_dir`

**Symptoms:** `/gsd doctor` shows a warning like `Orphan milestone directory: M003` with issue code `orphan_milestone_dir`.

**What it means:** `.gsd/milestones/<MID>/` exists on disk, but GSD cannot find a DB milestone row, a matching `.gsd-worktrees/<MID>/` worktree, or any milestone content files. These disk-only stub directories can be left behind by interrupted or stale forward references and can skew the next milestone ID that GSD generates.

**Fix:** Run `/gsd doctor fix` to remove the orphan milestone stub directory automatically. The auto-fix only targets disk-only stubs with no DB row, no worktree, and no content files; populated milestone directories and in-flight worktree-only milestones are not removed.

### `/gsd doctor` reports `artifact_file_missing`

**Symptoms:** `/gsd doctor` shows an error with issue code `artifact_file_missing`, a scope such as `project`, `milestone`, `slice`, or `task`, and a file path like `phases/01-foundation/01-CONTEXT.md` or `milestones/M001/M001-ROADMAP.md`.

**What it means:** The canonical database has an `artifacts` row for that path, but the rendered markdown file is missing from disk. In worktree mode, doctor checks both the active worktree-local `.gsd/` projection root and the project `.gsd/` root before reporting the issue, so the error usually means the artifact was deleted, skipped during a failed write, or left dangling by an interrupted migration/rebuild. Doctor does not report artifact rows of a discarded milestone, because a discarded milestone has no rendered files.

**Fix:** If the database is still the source of truth, run `/gsd doctor fix`. It renders again the file set of each milestone that has a missing file the milestone render writes; a missing file that the render does not write stays reported. `/gsd rebuild markdown` renders the whole tree from the DB. Then rerun `/gsd doctor`. If the file represented work that should still exist but rebuild cannot recreate it, restore the file from git/backups or rerun the GSD workflow that generates that artifact. Use `/gsd recover` and its exact Preview-hash approval only when the database is lost or corrupt and the markdown on disk is the source you intentionally want to import; it is not the normal fix for a dangling artifact reference. See [Migration from v1](./migration.md#post-migration) for the recovery contract.

### `/gsd doctor` reports `artifact_db_status_divergence`

**Symptoms:** `/gsd doctor` shows an error with issue code `artifact_db_status_divergence` for a completion artifact such as `S01-T01-SUMMARY.md` (or legacy `T01-SUMMARY.md` in older flat projects), while the database still shows that task as open or missing.

**What it means:** Runtime will not silently trust an open-task SUMMARY as task completion. After `gsd_task_complete` stages a result, an `in_progress` task's SUMMARY is considered a current staged projection only when its milestone, slice, and task identity and canonical path match; its disk and artifact content are byte-identical; its stamp-stripped content matches the task's database summary; and the latest Attempt is settled and successful at `verify`, or at `route` after a current non-passing host verdict. A mismatched, disk-only, missing-task, missing-Attempt, or failed-executor SUMMARY remains fail-closed and produces this diagnostic.

**Fix:** Review the divergent SUMMARY, then run `/gsd rebuild markdown` to quarantine stale projections and re-render from the authoritative database. The rebuild keeps `artifacts` rows: when the diagnostic names a SUMMARY artifact row (not only a file on disk), it can remain after the rebuild, and `/gsd recover` is then the only command that replaces that row. One exception: when the diagnostic says that an older release reopened the milestone and the reopen is only in `event-log.jsonl`, run `/gsd doctor --fix` to import the reopen; the row then stops blocking. Use `/gsd recover` with its exact Preview approval only when markdown should repopulate a lost or corrupt database. Otherwise, repair or rerun the task and rerun `/gsd doctor`.

### `/gsd doctor` reports `artifact_user_content_missing`

**Symptoms:** `/gsd doctor` shows a warning with issue code `artifact_user_content_missing` for a missing `CONTEXT` or `RESEARCH` file, such as `milestones/M001/M001-CONTEXT.md` or `milestones/M001/M001-RESEARCH.md`. When `/gsd doctor fix` is running, it reports that the user-authored artifact was skipped instead of recreating a placeholder.

**What it means:** The database remembers that the user-authored artifact should exist, but doctor cannot reconstruct its real content from structured DB rows. These warnings are separate from blocking `artifact_file_missing` projection errors because rebuilding from the DB would risk replacing user decisions or research with incomplete content.

**Fix:** Re-run the workflow that authors the missing file in that milestone or slice. Use `/gsd discuss` for missing `CONTEXT` artifacts and `/gsd auto` for missing `RESEARCH` artifacts, then rerun `/gsd doctor`.

### GSD says that it moved slice artifacts after an update

GSD reports a move and names the backup only if it moved slice artifacts. The database upgrade can succeed without this message.

**What it means:** An older release saved a slice under the file name of its milestone when both had the same number (`S02` of `M002`). GSD now stores the text under the name of the slice. This happens once for each database. If the milestone had its own file of that type, the older release overwrote it. GSD cannot bring that text back.

A file such as `02-02-RESEARCH-PRE3237-1A2B3C4D.md` appears when the slice had two different texts of one type. The file with the normal name, if there is one, is the current one. The `PRE3237` file is an older text. GSD keeps it, does not use it, and never removes it. If you delete the file, the next render writes it again from the database.

**When a UAT check runs again:** If GSD can’t match a verdict to a single clear assessment, or finds conflicting UAT texts, it sets the old verdict aside and names the slice that needs another check.

Even a change in the generated header can make two UAT texts differ. A leftover `ASSESSMENT` file does not count as a verdict. To include optional checks when GSD runs UAT again, set `uat_dispatch` to `true` in `PREFERENCES.md`.

`/worktree import-db` follows the same rule. Its preview names these slices before you confirm the import.

**Before you import or render:** update GSD and restart every session, including those in worktrees. An older version that imports the database of an updated worktree can write slice text under the name of the milestone again, and its next render can then lose text.

**Fix:** Run `/gsd rebuild markdown` to write the files now. If the milestone had its own text, restore it from Git history and save it again for the milestone. It is not enough to put the file back, because the database is the authority.

### `/gsd doctor` reports `slice_copy_under_milestone_name`

**Symptoms:** `/gsd doctor` says that a milestone file, such as `phases/02-m002/02-RESEARCH.md`, is a copy of a slice artifact.

**What it means:** This is the old file of the move above. The database has the same text under the name of the slice and has no text of that type for the milestone. The report stops when the file is gone or when the milestone has its own text in the database.

**Fix:** Run `/gsd doctor fix`. It moves the copy to `.gsd/quarantine/artifacts`. If the milestone had its own text, restore it from Git history and save it again for the milestone.

### Startup warns that memory consolidation is incomplete

**Symptoms:** On startup, GSD shows a warning like `Memory consolidation: ... not yet in memories table. Run /doctor for details.`

**What it means:** The ADR-013 memory-store consolidation preflight scanner found legacy knowledge that is not yet represented in the canonical `memories` table. It checks active `decisions` rows for matching `structured_fields.sourceDecisionId` markers and `.gsd/KNOWLEDGE.md` table rows for matching `sourceKnowledgeId` markers. The scanner is read-only and is intended to block destructive cutover until migration coverage is visible.

**Fix:** Run `/gsd doctor` to inspect the counts and sample rows. Decisions are backfilled into `memories` at session start. A `.gsd/KNOWLEDGE.md` row that exists only in the file (for example after a fresh clone or a pull of a teammate's rows) is never imported at session start. Nothing is lost: the row stays in the file, the render keeps it, and sessions still read it. To import these rows, run `/gsd recover`, read the Preview, and copy the full approval command with its `--preview` and any `--choice` options. The Preview lists each Rule, Pattern and Lesson row it imports and each part of the file it does not import. The warning stops when every row is imported. Do not capture the row again with `/gsd knowledge`: that adds a second row with a new id and does not clear the warning. Do not delete legacy `DECISIONS.md`, `KNOWLEDGE.md`, or database rows just to silence the warning.

### Transient `EBUSY` / `EPERM` / `EACCES` while writing `.gsd/` files

**Symptoms:** On Windows, auto mode or doctor occasionally fails while updating `.gsd/` files with errors like `EBUSY`, `EPERM`, or `EACCES`.

**Cause:** Antivirus, indexers, editors, or filesystem watchers can briefly lock the destination or temp file just as GSD performs the atomic rename.

**Current behavior:** GSD now retries those transient rename failures with a short bounded backoff before surfacing an error. The retry is intentionally limited so genuine filesystem problems still fail loudly instead of hanging forever.

Native projection-root operations on Windows also identify `ERROR_SHARING_VIOLATION` (`os error 32`) as transient. Auto mode routes that typed failure through its existing transient-execution retry budget; other projection failures are not reclassified, and sustained handle contention still surfaces as an error after the budget is exhausted.

**Fix:**

- Re-run the operation; most transient lock races clear quickly.
- If the error persists, close tools that may be holding the file open and then retry.
- If repeated failures continue, run `/gsd doctor` to confirm the repo state is still healthy and report the exact path + error code.

### Node v24 web boot failure

**Symptoms:** `gsd --web` fails with `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING` on Node v24.

**Cause:** Node v24 changed type-stripping behavior for `node_modules`, breaking the Next.js web build.

**Fix:** Fixed in a recent release. Upgrade to the latest version.

### Orphan web server process

**Symptoms:** `gsd --web` fails because port 3000 is already in use, even though no GSD session is running.

**Cause:** A previous web server process was not cleaned up on exit.

**Fix:** Fixed in a recent release. GSD now cleans up stale web server processes automatically. If you're on an older version, kill the orphan process manually: `lsof -ti:3000 | xargs kill`.

### Non-JS project blocked by worktree health check

**Symptoms:** Worktree health check fails or blocks auto-mode in projects that don't use Node.js (e.g., Rust, Go, Python).

**Cause:** The worktree health check only recognized JavaScript ecosystems in older releases.

**Fix:** Fixed in a recent release. The health check now supports 17+ ecosystems. Upgrade to the latest version.

### German/non-English locale git errors

**Symptoms:** Git commands fail or produce unexpected results when the system locale is non-English (e.g., German).

**Cause:** GSD parsed git output assuming English locale strings.

**Fix:** Fixed in a recent release. All git commands now force `LC_ALL=C` to ensure consistent English output regardless of system locale.

## MCP Client Issues

### `mcp_servers` shows no configured servers

**Symptoms:** `mcp_servers` reports no servers configured.

**Common causes:**

- No `.mcp.json` or `.gsd/mcp.json` file exists in the current project
- The config file is malformed JSON
- The server is configured in a different project directory than the one where you launched GSD

**Fix:**

- Add the server to `.mcp.json` or `.gsd/mcp.json`
- Verify the file parses as JSON
- Re-run `mcp_servers(refresh=true)`

### `mcp_discover` times out

**Symptoms:** `mcp_discover` fails with a timeout.

**Common causes:**

- The server process starts but never completes the MCP handshake
- The configured command points to a script that hangs on startup
- The server is waiting on an unavailable dependency or backend service

**Fix:**

- Run the configured command directly outside GSD and confirm the server actually starts
- Check that any backend URLs or required services are reachable
- For local custom servers, verify the implementation is using an MCP SDK or a correct stdio protocol implementation

### `mcp_discover` reports connection closed

**Symptoms:** `mcp_discover` fails immediately with a connection-closed error.

**Common causes:**

- Wrong executable path
- Wrong script path
- Missing runtime dependency
- The server crashes before responding

**Fix:**

- Verify `command` and `args` paths are correct and absolute
- Run the command manually to catch import/runtime errors
- Check that the configured interpreter or runtime exists on the machine

### GSD workflow tool surface not ready

**Symptoms:** A Claude Code-backed unit aborts before the first model turn with `workflow tool surface not ready`, often mentioning `gsd-workflow` as `pending`, `failed`, `disabled`, absent, or missing a required `gsd_*` tool.

**Common causes:**

- Claude Code has not connected the `gsd-workflow` MCP server yet
- The server's workflow bridge failed during startup
- `GSD_WORKFLOW_PROJECT_ROOT` points at the wrong project
- A stale MCP server process is still registered for the project

**Fix:**

- Run `/gsd mcp init` from the project root, restart Claude Code, and retry the unit.
- Check `/gsd mcp status` and confirm `gsd-workflow` is connected with workflow tools listed.
- If you maintain MCP config manually, set `GSD_WORKFLOW_PROJECT_ROOT` to the canonical project root and rebuild or reinstall `gsd-mcp-server` after local package changes.
- If startup still reports stale process cleanup problems, inspect `$GSD_HOME/mcp-instances.json` and remove only entries for dead `gsd-mcp-server` processes.
- Background MCP probes (`/gsd mcp status`, guided-flow warm-up, preflight checks) use `GSD_MCP_PROBE=1` and do not compete with Claude Code's live `gsd-workflow` server. If you maintain a custom MCP launch path, ensure only the Claude Code child session registers in `mcp-instances.json`.

### `mcp_call` fails because required arguments are missing

**Symptoms:** A discovered MCP tool exists, but calling it fails validation because required fields are missing.

**Common causes:**

- The call shape is wrong
- The target server's tool schema changed
- You're calling a stale server definition or stale branch build

**Fix:**

- Re-run `mcp_discover(server="name")` and confirm the exact required argument names
- Call the tool with `mcp_call(server="name", tool="tool_name", args={...})`
- If you're developing GSD itself, rebuild after schema changes with `npm run build`

### Local stdio server works manually but not in GSD

**Symptoms:** Running the server command manually seems fine, but GSD can't connect.

**Common causes:**

- The server depends on shell state that GSD doesn't inherit
- Relative paths only work from a different working directory
- Required environment variables exist in your shell but not in the MCP config

**Fix:**

- Use absolute paths for `command` and script arguments
- Set required environment variables in the MCP config's `env` block
- If needed, set `cwd` explicitly in the server definition

### Session lock stolen by `/gsd` in another terminal

**Symptoms:** Running `/gsd` (step mode) in a second terminal causes a running auto-mode session to lose its lock.

**Fix:** Fixed in a recent release. Bare `/gsd` no longer steals the session lock from a running auto-mode session. Upgrade to the latest version.

### Worktree commits landing on main instead of milestone branch

**Symptoms:** Auto-mode commits in a worktree end up on `main` instead of the `milestone/<MID>` branch.

**Fix:** Fixed in a recent release. CWD is now realigned before dispatch and stale merge state is cleaned on failure. Upgrade to the latest version.

### Extension loader fails with subpath export error

**Symptoms:** Extension fails to load with a `Cannot find module` error referencing npm subpath exports.

**Cause:** Dynamic imports in the extension loader didn't resolve npm subpath exports (e.g., `@pkg/foo/bar`).

**Fix:** Fixed in a recent release. The extension loader now auto-resolves npm subpath exports and creates a `node_modules` symlink for dynamic import resolution. Upgrade to the latest version.

## Recovery Procedures

### Reset auto mode state

Follow the steps under [Auto mode says another session is running](#auto-mode-says-another-session-is-running).

### Reset routing history

If adaptive model routing is producing bad results, clear the routing history:

```bash
/gsd rate reset
```

### Refresh rendered state

```bash
/gsd doctor
```

Doctor checks the authoritative database, refreshes `STATE.md` from derived database state, and fixes detected projection or runtime-file inconsistencies.

`STATE.md` is fully derived from the database. GSD overwrites it after each change, so a hand edit to `STATE.md` is lost and no copy is kept. Change state through GSD commands instead.

### Recover database hierarchy from markdown

Use this only when the database is missing, damaged, or known to be stale but the rendered milestone, slice, and task markdown on disk is the best available source:

```bash
/gsd recover
# Resolve any decisions, then copy the printed command with --preview and all --choice options.
```

`/gsd recover` prints a sealed legacy Preview. The approval command includes the hash and any reviewed choices. It applies that unchanged preview through a verified, backed-up Import Application and preserves database rows absent from markdown. It then assesses whether the retained backup may still be restored or whether later canonical work requires Forward Repair. Follow the exact evidence-bound action printed by the command; see [Migration from v1](./migration.md#post-migration) for the authoritative recovery contract. Normal runtime does not silently import markdown projections, and worktree markdown is not synced back as authoritative state.

For non-TTY environments (CI, cron, scripted automation), `gsd headless recover` has the same semantics without an interactive prompt. See the [commands reference](./commands.md#gsd-headless-recover) for evidence-bound restore and Forward Repair flags.

## Getting Help

- **GitHub Issues:** [github.com/open-gsd/gsd-pi/issues](https://github.com/open-gsd/gsd-pi/issues)
- **Dashboard:** `Ctrl+Alt+G` or `/gsd status` for real-time diagnostics
- **Forensics:** `/gsd forensics` for structured post-mortem analysis of auto-mode failures
- **Session logs:** `.gsd/activity/` contains JSONL session dumps for crash forensics

## iTerm2-Specific Issues

### Ctrl+Alt shortcuts trigger the wrong action (e.g., Ctrl+Alt+G opens external editor instead of GSD dashboard)

**Symptoms:** Pressing Ctrl+Alt+G opens the external editor prompt (Ctrl+G) instead of the GSD dashboard. Other Ctrl+Alt shortcuts behave as their Ctrl-only counterparts.

**Cause:** iTerm2's default Left Option Key setting is "Normal", which swallows the Alt modifier for Ctrl+Alt key combinations. The terminal receives only the Ctrl key, so Ctrl+Alt+G arrives as Ctrl+G.

**Fix:** In iTerm2, go to **Profiles → Keys → General** and set **Left Option Key** to **Esc+**. This makes Alt/Option send an escape prefix that terminal applications can detect, enabling Ctrl+Alt shortcuts to work correctly.

## Windows-Specific Issues

### LSP returns ENOENT on Windows (MSYS2/Git Bash)

**Symptoms:** LSP initialization fails with `ENOENT` or resolves POSIX-style paths like `/c/Users/...` instead of `C:\Users\...`.

**Cause:** The `which` command in MSYS2/Git Bash returns POSIX paths that Node.js `spawn()` can't resolve.

**Fix:** Updated recently to use `where.exe` on Windows. Upgrade to the latest version.

### GSD does not find a program or script on Windows

**Symptoms:** GSD says that a helper program is missing, or a script of the project folder does not start by its bare name.

**Cause:** When GSD itself looks for a helper program by its bare name, it uses only the entries of `PATH` with a full path such as `C:\Tools`, and starts the program by its full path. A program that you set with a full path still counts, and so does a shell in its usual installation folder. In turns of Cursor, Gemini CLI and Antigravity, in an editor that GSD opens and in commands of extensions, `cmd.exe` looks for a bare name in `PATH` only too. A program can have its own search.

**Fix:** Put the folder of the program into `PATH` with its full path. For a script of the project folder, write `.\` before the name, for example `.\build.cmd`.

### A Cursor turn stops because its command line is too long

**Symptoms:** A Cursor turn on Windows ends at once with a message about the length of the command line.

**Cause:** When Cursor is a `.cmd` program, GSD starts it through `cmd.exe`, which reads at most 8,191 characters. The whole command line counts, not only the prompt.

**Fix:** Use a shorter prompt or another provider.

### EBUSY errors during WXT/extension builds

**Symptoms:** `EBUSY: resource busy or locked, rmdir .output/chrome-mv3` when building browser extensions.

**Cause:** A Chromium browser has the extension loaded from the build output directory, preventing deletion.

**Fix:** Close the browser extension, or set a different `outDirTemplate` in your WXT config to avoid the locked directory.

## Database Issues

### "GSD database is not available"

**Symptoms:** `gsd_decision_save` (or its alias `gsd_save_decision`), `gsd_requirement_update` (or `gsd_update_requirement`), or `gsd_summary_save` (or `gsd_save_summary`) fail with this error.

**Cause:** The SQLite database was not initialized or could not be opened. Runtime state derivation will not silently fall back to markdown projections.

**Fix:** Upgrade to the latest version, then run a GSD command from the project root to initialize or open the database. Use `/gsd inspect` for database diagnostics. If the database was lost or corrupted and markdown artifacts are the state you intentionally want to import, run `/gsd recover` after GSD has opened the database and approve its exact Preview hash. Follow its verified backup assessment and exact evidence-bound recovery action; see [Migration from v1](./migration.md#post-migration).

## Verification Issues

### Verification gate fails with shell syntax error

**Symptoms:** `stderr: /bin/sh: 1: Syntax error: "(" unexpected` during verification checks.

**Cause:** A description-like string (e.g., `All 10 checks pass (build, lint)`) was treated as a shell command. This can happen when task plans have `verify:` fields with prose instead of actual commands.

**Fix:** Updated recently to filter preference commands through `isLikelyCommand()`. Ensure `verification_commands` in preferences contains only valid shell commands, not descriptions.

### Verification command is rejected as unsafe or non-runnable

**Symptoms:** Pre-execution checks fail with `Unsafe or non-runnable Verify command`, often for a command that works in an interactive shell.

**Cause:** GSD only accepts mechanically executable verification commands. Single shell pipelines with `|` are supported, but logical OR fallbacks (`||`), redirects (`>` or `<`), semicolons, backticks, and command substitution (`$(...)`) are rejected so verification cannot hide failures or run arbitrary shell programs.

**Fix:** Put a direct check or single pipeline in the verify field or `verification_commands`. For example, `python3 -m pytest tests -q --tb=short | tail -5` is valid, but `python3 -m pytest tests -q --tb=short 2>&1 | tail -5` is rejected because it uses a redirect. For when planning tools reject a task Verify field and how to repair an old one, see [Configuration — Verification](./configuration.md#verification).

### Auto mode stops with "this project has no yes for its commands"

**Symptoms:** `/gsd auto`, a workflow or `gsd headless auto` stops at once with `Auto-mode stopped — blocked: this project has no yes for its commands.` Headless mode ends with exit code `10`.

**Cause:** Auto mode runs check commands in the project folder, and it needs your yes for that. Only a new, empty folder starts without one. This start could not ask, or the answer is no.

**Fix:** Follow the end of the message. Start gsd in the named folder in a terminal on the same computer, type `/trust` and answer yes. Then start gsd again and repeat your command. For CI, put `--approve` before the command word, for example `gsd --approve headless auto`. A web interface or VS Code session that already runs must start again to see the answer. See [Commands Need Your Yes](./auto-mode.md#commands-need-your-yes).

### GSD says that `.gsd` or an entry in it is a link

**Symptoms:** GSD says `.gsd is a link to <target>, a different folder than GSD selected for this project.` Or it says `.gsd/activity is a link.`, with the name of any folder or file that GSD writes. `gsd headless` ends with exit code `10`; plain `gsd headless doctor` reports the problem and ends with `1`, or with `10` when `.gsd` leads to a folder that is missing.

**Cause:** GSD keeps its own files inside the project's `.gsd` folder. It changed nothing in the target of the link. A project that was moved, or whose state folder has no readable `repo-meta.json`, can need the yes too.

**Fix:** When the whole `.gsd` is a link that you want, start `gsd` in the project folder in a terminal, type `/trust` and answer yes, then start `gsd` again. For one run, for example in a shell without a prompt, put `--approve` before the command word: `gsd --approve headless query`. A yes moves no data. To use a real folder instead, first copy the state from the target, then put the copy in the place of the link. An empty folder does not have your state.

When an entry in `.gsd` is a link, put the real file or folder in its place; a yes does not change this. `gsd.db` is always a file. To keep the state on another disk, link the whole `.gsd` folder. See [The `.gsd` folder](./configuration.md#the-gsd-folder).

### GSD says that a value cannot be used as a file name

**Symptoms:** A command stops with `<value> cannot be used as a file name. GSD writes no file with this name.`, or `/gsd doctor` reports such a value.

**Cause:** The ID of a milestone, slice or task becomes part of a file name. This one has a character that a file name cannot have, such as `/`. Only the file is missing: the work and its status are in the database, and a task can be complete there without a summary file.

**Fix:** First make a backup: end all GSD sessions of the project, then copy `.gsd/gsd.db` together with `gsd.db-wal` and `gsd.db-shm` beside it, if they exist, to a safe place. A copy of `gsd.db` alone can miss the newest work. Run `/gsd doctor` to see which ID it is, and `gsd headless query` to see what is complete. Plan only unfinished work again, under an ID such as `M001`, `S01` or `T01`; to plan completed work again can do it twice.

### A check stops because of the path of the Python environment

**Symptoms:** The message says that the path of the project's Python environment has characters that GSD cannot put into the command.

**Cause:** GSD writes the path of the environment into Verify commands that start Python. It does this only when the shell reads the path as plain text.

**Fix:** Rename the folder, or write the Verify command without Python from this environment. On Windows, Git for Windows can help too, because more paths work with its shell.

### The health check reports an unknown package manager

**Symptoms:** The report says that the `packageManager` field in `package.json` names an unknown package manager.

**Cause:** GSD knows npm, pnpm, yarn and bun.

**Fix:** Correct the name in `packageManager`. With another package manager, you can ignore this warning.

## LSP (Language Server Protocol)

### "LSP isn't available in this workspace"

GSD auto-detects language servers based on project files (e.g. `package.json` → TypeScript, `Cargo.toml` → Rust, `go.mod` → Go). If no servers are detected, the agent skips LSP features.

**Check status:**

```bash
lsp status
```

This shows which servers are active and, if none are found, diagnoses why — including which project markers were detected but which server commands are missing.

**Common fixes:**

| Project type | Install command |
|-------------|-----------------|
| TypeScript/JavaScript | `npm install -g typescript-language-server typescript` |
| Python | `pip install pyright` or `pip install python-lsp-server` |
| Rust | `rustup component add rust-analyzer` |
| Go | `go install golang.org/x/tools/gopls@latest` |

After installing, run `lsp reload` to restart detection without restarting GSD.

## Notifications

### Notifications not appearing on macOS

**Symptoms:** `notifications.enabled: true` in preferences, but no desktop notifications appear during auto-mode (no milestone complete alerts, no budget warnings, no error notifications). No error messages logged.

**Cause:** GSD uses `osascript display notification` as a fallback on macOS. This command is attributed to your terminal app (Ghostty, iTerm2, Alacritty, Kitty, Warp, etc.). If that app doesn't have notification permissions in System Settings → Notifications, macOS silently drops the notification — `osascript` exits 0 with no error.

Most terminal apps don't appear in the Notifications settings panel until they've successfully delivered at least one notification, creating a chicken-and-egg problem.

**Fix (recommended):** Install `terminal-notifier`, which registers as its own Notification Center app:

```bash
brew install terminal-notifier
```

GSD automatically prefers `terminal-notifier` when available. On first use, macOS will prompt you to allow notifications — this is the expected behavior.

**Fix (alternative):** Go to **System Settings → Notifications** and enable notifications for your terminal app. If your terminal doesn't appear in the list, try sending a test notification from Terminal.app first to register "Script Editor":

```bash
osascript -e 'display notification "test" with title "GSD"'
```

**Verify:** After applying either fix, test with:

```bash
terminal-notifier -title "GSD" -message "working!" -sound Glass
```

### Telegram notifications not arriving

**Symptoms:** Auto-mode is running, Telegram is configured as the remote channel, but milestone completions, budget alerts, and other informational notifications are not appearing in the Telegram chat.

**Causes and fixes:**

- **`notifications.enabled` is not set** — ensure `notifications.enabled: true` is present in preferences alongside the `remote_questions` configuration. Informational notifications require both to be set.
- **Bot token is incorrect or expired** — run `/gsd remote status` to confirm the configuration is saved, then `/gsd remote telegram` to re-run setup and re-validate the token.
- **Bot is not a member of the target chat** — the bot must be added to the group chat (or the configured chat ID must match a private chat with the bot). Send `/help` directly to the bot in Telegram to confirm it is reachable.
- **Wrong `channel_id`** — verify the chat ID in `~/.gsd/PREFERENCES.md` matches the chat where you expect notifications. For group chats, the ID is typically a negative number (e.g., `-1001234567890`).
- **Network or firewall issue** — GSD must be able to reach `api.telegram.org`. Test with `curl https://api.telegram.org` from the machine running GSD.

### Telegram commands not responding

**Symptoms:** Sending `/status`, `/pause`, or other Telegram commands to the bot produces no response.

**Causes and fixes:**

- **Auto-mode is not running** — background polling only operates while auto-mode is active. Start auto-mode with `/gsd auto` and then retry the command.
- **Wrong chat** — commands are only processed from the chat configured in `remote_questions.channel_id`. Confirm you are sending from the correct chat.
- **Bot token mismatch** — the `TELEGRAM_BOT_TOKEN` environment variable or the token in `~/.gsd/PREFERENCES.md` may not match the bot you are messaging. Run `/gsd remote status` to confirm which bot token is active.
- **Polling not started** — if GSD was already running when the Telegram configuration was added, restart auto-mode (`/gsd stop`, then `/gsd auto`) so polling initializes with the new configuration.
- **Send `/help` first** — if the bot responds to `/help`, polling is working correctly. If a specific command like `/pause` does not respond, check for typos (commands are case-sensitive).
