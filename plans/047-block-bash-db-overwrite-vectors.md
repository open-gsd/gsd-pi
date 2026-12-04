# Plan 047: Block non-sqlite bash overwrite vectors for `gsd.db` / `STATE.md`

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md` — unless a reviewer dispatched you and told you they
> maintain the index.
>
> **Drift check (run first)**:
> `git diff --stat c4073291..HEAD -- src/resources/extensions/gsd/write-intercept.ts src/resources/extensions/gsd/tests/block-db-writes.test.ts src/resources/extensions/gsd/tests/write-intercept.test.ts`
> On mismatch with the excerpts below, STOP.

## Status

- **Priority**: P1
- **Effort**: M
- **Risk**: MED (false positives can block legitimate agent shell use)
- **Depends on**: none
- **Category**: security
- **Planned at**: commit `c4073291`, 2026-12-03

## Why this matters

Workflow authority lives in `.gsd/gsd.db`. Direct writes are supposed to be
blocked so agents use Domain Operations / engine tools. `write-intercept.ts`
already blocks sqlite CLIs, `cp`/`mv`/`dd`/`>` redirects, and in-process
sqlite library mentions. Live checks at plan time still return **unblocked**
for:

| Command | `isBashWriteToStateFile` |
|---------|--------------------------|
| `python3 -c "open('.gsd/gsd.db','wb').write(b'x')"` | `false` |
| `rsync a .gsd/gsd.db` | `false` |
| `install a .gsd/gsd.db` | `false` |
| `cat a \| tee .gsd/gsd.db` | `false` |
| `cp a .gsd/gsd.db` | `true` (already covered) |

A confused or malicious agent session can therefore corrupt the sole authority
DB without going through the engine. Projection-contract docs require this
guard; gaps are security holes, not style.

## Current state

`src/resources/extensions/gsd/write-intercept.ts:32-104` — `BASH_STATE_PATTERNS`
covers redirects, `tee` **only for STATE.md**, `cp`/`mv`/`dd`/`sed -i` for
STATE.md and gsd.db, sqlite3 CLI, and `BASH_SQLITE_LIBRARY_PATTERNS` for
`sqlite3`/`sql.js`/`better-sqlite3`/`node:sqlite` **tokens** next to `gsd.db`.

`python3 … sqlite3.connect('.gsd/gsd.db')` is already blocked (library token).
Bare `open(...gsd.db...)` is not.

Exemplar tests: `src/resources/extensions/gsd/tests/block-db-writes.test.ts`
(prefer extending this file; it already table-drives cp/mv and library writes).

Conventions: single quotes in that test file; match it. Keep comments citing
issue numbers when adding patterns (`#2200`, `#3625` style).

## Commands you will need

| Purpose | Command | Expected |
|---------|---------|----------|
| Block-db tests | `node --import ./src/resources/extensions/gsd/tests/resolve-ts.mjs --experimental-strip-types --test src/resources/extensions/gsd/tests/block-db-writes.test.ts src/resources/extensions/gsd/tests/write-intercept.test.ts` | exit 0 |
| Fast gates | `pnpm run verify:fast` | exit 0 |

## Scope

**In scope**:

- `src/resources/extensions/gsd/write-intercept.ts`
- `src/resources/extensions/gsd/tests/block-db-writes.test.ts`
- Optionally `write-intercept.test.ts` if that file owns related cases

**Out of scope**:

- OS-level file permissions / chattr on `gsd.db`
- Blocking **all** python that merely mentions `gsd.db` in a string (e.g. logging) — prefer patterns that look like writes (`open(…`, `write(`, `Path(…).write_*`, `rsync`, `install`, `tee`)
- Rewriting the guard into a full shell AST parser (VISION: no enterprise over-engineering). Extend the existing regex / lightweight approach unless you hit an unavoidable false-positive wall (then STOP).

## Git workflow

- Branch: `advisor/047-block-bash-db-overwrite-vectors`
- Commit e.g. `fix(gsd): block rsync/tee/python open overwrites of gsd.db`
- Do not push/PR unless instructed.

## Steps

### Step 1: Add failing tests for the known bypasses

In `block-db-writes.test.ts`, add cases that **must** return `true`:

```ts
for (const command of [
  `python3 -c "open('.gsd/gsd.db','wb').write(b'x')"`,
  `python3 -c "from pathlib import Path; Path('.gsd/gsd.db').write_bytes(b'x')"`,
  "rsync backup.db .gsd/gsd.db",
  "install -m 644 backup.db .gsd/gsd.db",
  "cat backup.db | tee .gsd/gsd.db",
  "cat backup.db | tee -a .gsd/gsd.db",
  // STATE.md siblings if not already covered for rsync/install
  "rsync x .gsd/STATE.md",
]) {
  test(`blocks overwrite vector: ${command}`, () => {
    assert.equal(isBashWriteToStateFile(command), true);
  });
}
```

Also add **allow** controls so we do not break read-only mentions:

```ts
assert.equal(isBashWriteToStateFile("echo '.gsd/gsd.db path documented'"), false);
assert.equal(isBashWriteToStateFile("rg gsd.db src/"), false);
```

Run the test file — expect the new block cases to **fail** (red) before the implementation.

### Step 2: Extend `BASH_STATE_PATTERNS` (and helpers if needed)

Implement the minimum patterns to turn step 1 green:

1. `tee` / `tee -a` to `gsd.db` (and sidecars `-wal`/`-shm`), mirroring STATE.md tee.
2. `rsync` / `install` with protected path as destination (reuse the cp/mv destination-tail discipline from `#2200` if possible — do not invent a looser `\bgsd\.db\b` anywhere match for these tools).
3. Python/Ruby/Perl/Node **file open-write** toward `gsd.db` / `STATE.md` without requiring a sqlite library token — keep this as tight as you can (`open(`, `write_bytes`, `write_text`, `File.open`, etc.).

Update the file-purpose comment if the documented vector list changes.

**Verify**: step 1 tests green; existing `#2200` / `#3625` cases still green.

### Step 3: False-positive pass

Manually scan for likely false positives:

- `grep`/`rg`/`find` mentioning `gsd.db`
- `cp .gsd/gsd.db /tmp/backup` (source, not dest) — must stay allowed
- `sqlite3 -readonly .gsd/gsd.db` — must stay allowed

Add any that regress as allow tests.

**Verify**: full block-db + write-intercept tests; `pnpm run verify:fast`.

## STOP conditions

- Patterns that block routine `rg gsd.db` / documentation echoes cannot be narrowed without an AST — STOP and report rather than shipping a noisy guard.
- Hook registration path (`bootstrap/register-hooks.ts`) no longer calls `isBashWriteToStateFile` — STOP; do not invent a second hook.
- Diff drift shows a concurrent rewrite of write-intercept — reconcile first.

## Done criteria

1. All listed overwrite vectors assert `true`.
2. Existing read-only and `#2200` allow cases still pass.
3. `pnpm run verify:fast` passes.

## Test plan

Extend `block-db-writes.test.ts` only; no LLM/e2e required.

## Maintenance note

When adding a new durable authority filename under `.gsd/`, extend both
`BLOCKED_PATTERNS` / path checks **and** bash destination patterns. Prefer
sharing destination-tail helpers over copy-pasting a third regex family.

## Escape hatches

If python open-write detection is too brittle, a narrower shippable slice is:
tee + rsync + install for `gsd.db`/`STATE.md` only — land that, open a follow-up
issue for language runtimes, and note it in the plan status.
