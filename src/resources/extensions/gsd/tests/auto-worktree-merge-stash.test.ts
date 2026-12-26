// gsd-pi — Pre-merge stash characterization tests.

import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";

import { createPreMergeStash } from "../auto-worktree-merge-stash.ts";
import { _resetLogs, peekLogs } from "../workflow-logger.ts";
import { stashes, stopMessage } from "./helpers/local-edits-fixture.ts";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf-8",
  });
}

function createRepo(t: { after: (fn: () => void) => void }, name = "gsd-merge-stash-test-"): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), name)));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  git(root, ["init", "-b", "main"]);
  git(root, ["config", "user.email", "test@example.com"]);
  git(root, ["config", "user.name", "Test User"]);
  git(root, ["config", "core.autocrlf", "false"]);
  writeFileSync(join(root, "tracked.txt"), "base\n");
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "init"]);
  return root;
}

function status(root: string): string {
  return git(root, ["status", "--porcelain"]);
}

test("pre-merge stash moves tracked and untracked local work out of the merge path", (t) => {
  const root = createRepo(t);
  writeFileSync(join(root, "tracked.txt"), "local edit\n");
  writeFileSync(join(root, "untracked.txt"), "local untracked\n");

  const stash = createPreMergeStash(root, "M001", false);
  stash.stash();

  assert.equal(status(root), "", "stash leaves the worktree clean for merge");
  assert.ok(!existsSync(join(root, "untracked.txt")), "untracked files are included in the pre-merge stash");

  stash.restoreForMergeFailure();

  assert.equal(readFileSync(join(root, "tracked.txt"), "utf8"), "local edit\n");
  assert.equal(readFileSync(join(root, "untracked.txt"), "utf8"), "local untracked\n");
  assert.equal(git(root, ["stash", "list"]).trim(), "", "targeted restore consumes the pre-merge stash");
});

test("post-commit stash restore brings local work back after merge commit", (t) => {
  const root = createRepo(t);
  writeFileSync(join(root, "tracked.txt"), "local edit\n");
  writeFileSync(join(root, "untracked.txt"), "local untracked\n");

  const stash = createPreMergeStash(root, "M002", false);
  stash.stash();
  writeFileSync(join(root, "merged.txt"), "merged\n");
  git(root, ["add", "merged.txt"]);
  git(root, ["commit", "-m", "merge result"]);

  stash.restoreAfterCommit();

  assert.equal(readFileSync(join(root, "tracked.txt"), "utf8"), "local edit\n");
  assert.equal(readFileSync(join(root, "untracked.txt"), "utf8"), "local untracked\n");
  assert.equal(git(root, ["stash", "list"]).trim(), "", "post-commit restore consumes the pre-merge stash");
});

test("authorization stash leaves canonical GSD state available to the closeout proof", (t) => {
  const root = createRepo(t);
  mkdirSync(join(root, ".gsd"));
  writeFileSync(join(root, ".gsd", "gsd.db"), "canonical state\n");
  writeFileSync(join(root, "ad-hoc-helper.ps1"), "Write-Output helper\n");

  const stash = createPreMergeStash(root, "M003", false, { excludeGsdState: true });
  stash.stash();

  assert.equal(readFileSync(join(root, ".gsd", "gsd.db"), "utf8"), "canonical state\n");
  assert.equal(existsSync(join(root, "ad-hoc-helper.ps1")), false);

  stash.restoreBeforeAutoCommit();
  assert.equal(readFileSync(join(root, "ad-hoc-helper.ps1"), "utf8"), "Write-Output helper\n");
});

test("authorization stash restore fails closed when protected files cannot be restored", (t) => {
  const root = createRepo(t);
  writeFileSync(join(root, "ad-hoc-helper.ps1"), "stashed helper\n");
  const stash = createPreMergeStash(root, "M004", false, { excludeGsdState: true });
  stash.stash();
  writeFileSync(join(root, "ad-hoc-helper.ps1"), "conflicting helper\n");

  assert.throws(
    () => stash.restoreBeforeAutoCommit(),
    /already exists|restore untracked|would be overwritten/i,
  );
  assert.match(git(root, ["stash", "list"]), /gsd: pre-merge stash for M004/);
});

test("pre-merge stash leaves the milestone shelter on disk when Git lists it", (t) => {
  const root = createRepo(t);
  const queued = join(root, ".gsd", ".milestone-shelter", "M011", "CONTEXT.md");
  mkdirSync(dirname(queued), { recursive: true });
  writeFileSync(queued, "queued\n");
  writeFileSync(join(root, "tracked.txt"), "local edit\n");

  const stash = createPreMergeStash(root, "M010", false);
  stash.stash();

  assert.equal(readFileSync(queued, "utf8"), "queued\n");
  assert.equal(readFileSync(join(root, "tracked.txt"), "utf8"), "base\n");
  stash.restoreForMergeFailure();
  assert.equal(readFileSync(join(root, "tracked.txt"), "utf8"), "local edit\n");
});

test("a newer stash of the user's own stays when the pre-merge stash comes back", (t) => {
  const root = createRepo(t);
  writeFileSync(join(root, "tracked.txt"), "older\n");
  git(root, ["stash", "push", "-m", "my older stash"]);
  writeFileSync(join(root, "tracked.txt"), "local edit\n");
  const stash = createPreMergeStash(root, "M010", false);
  stash.stash();
  writeFileSync(join(root, "tracked.txt"), "newer\n");
  git(root, ["stash", "push", "-m", "my newer stash"]);

  stash.restoreAfterCommit();

  assert.equal(readFileSync(join(root, "tracked.txt"), "utf8"), "local edit\n");
  assert.deepEqual(git(root, ["stash", "list", "--format=%s"]).trim().split("\n"), ["On main: my newer stash", "On main: my older stash"]);
});

test("a failed authorization stash does not stop the closeout and leaves its stash in the list", (t) => {
  const root = createRepo(t);
  writeFileSync(join(root, ".gitignore"), ".gsd\n");
  mkdirSync(join(root, ".gsd"));
  writeFileSync(join(root, "tracked.txt"), "milestone work\n");

  createPreMergeStash(root, "M010", false, { excludeGsdState: true }).stash();

  assert.equal(readFileSync(join(root, "tracked.txt"), "utf8"), "milestone work\n");
  assert.equal(git(root, ["stash", "list"]).trim().split("\n").length, 1);
});

/**
 * Makes Git fail half way on every platform: it has made the stash and removed the files when a
 * required filter fails on hold.txt.
 */
function createHalfWayFailure(t: { after: (fn: () => void) => void }, autocrlf: boolean): string {
  const root = createRepo(t);
  git(root, ["config", "core.autocrlf", String(autocrlf)]);
  for (const path of ["a.txt", "gone.txt", "hold.txt", "partial.txt", "z.txt"]) writeFileSync(join(root, path), "base\n");
  writeFileSync(join(root, ".gitattributes"), "hold.txt filter=hold\n");
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "files"]);
  git(root, ["config", "filter.hold.clean", "cat"]);
  git(root, ["config", "filter.hold.smudge", "false"]);
  git(root, ["config", "filter.hold.required", "true"]);
  writeFileSync(join(root, "partial.txt"), "staged version\n");
  git(root, ["add", "partial.txt"]);
  for (const path of ["a.txt", "hold.txt", "partial.txt", "z.txt", "note.md"]) writeFileSync(join(root, path), "local\n");
  unlinkSync(join(root, "gone.txt"));
  return root;
}

/** Every file with its bytes, the index included, without the objects and logs that Git itself adds. */
function snapshot(root: string): Record<string, string> {
  const files = readdirSync(root, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name));
  return Object.fromEntries(files.map((file) => [file, readFileSync(file, "hex")]));
}

function stashError(root: string): string {
  try {
    createPreMergeStash(root, "M012", false).stash();
  } catch (error) {
    return (error as Error).message;
  }
  return "no error";
}

for (const autocrlf of [true, false]) {
  test(`a failed stash leaves the index and all files byte for byte as Git left them (autocrlf ${autocrlf})`, (t) => {
    const root = createHalfWayFailure(t, autocrlf);
    const execFileSync = childProcess.execFileSync;
    let left: Record<string, string> | undefined;
    t.mock.method(childProcess, "execFileSync", (...args: Parameters<typeof execFileSync>) => {
      try {
        return execFileSync(...args);
      } finally {
        if (Array.isArray(args[1]) && args[1].slice(0, 2).join(" ") === "stash push") left = snapshot(root);
      }
    });
    syncBuiltinESMExports();
    t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

    const message = stashError(root);

    assert.ok(left, "the stash was tried");
    assert.deepEqual(snapshot(root), left);
    assert.match(message, stopMessage(root, "error: external filter.*", stashes(root)[0]));
    assert.doesNotMatch(message, /will be replaced by/);
  });
}

/** The merge commits another .gsd/STATE.md than the local one, so that Git cannot bring the stash back whole. */
function restoreBesideStateConflict(root: string, prepare: () => void, milestone = () => {}): void {
  mkdirSync(join(root, ".gsd"));
  writeFileSync(join(root, ".gsd/STATE.md"), "base\n");
  git(root, ["add", "."]);
  git(root, ["commit", "-m", "state"]);
  writeFileSync(join(root, ".gsd/STATE.md"), "local\n");
  prepare();
  const stash = createPreMergeStash(root, "M013", false);
  stash.stash();
  writeFileSync(join(root, ".gsd/STATE.md"), "milestone\n");
  milestone();
  git(root, ["commit", "-am", "milestone"]);
  stash.restoreAfterCommit();
  assert.equal(readFileSync(join(root, ".gsd/STATE.md"), "utf8"), "milestone\n");
}

test("a stash with a staged version stays when only a .gsd file conflicts", (t) => {
  const root = createRepo(t);
  restoreBesideStateConflict(root, () => {
    writeFileSync(join(root, "tracked.txt"), "staged version\n");
    git(root, ["add", "tracked.txt"]);
    writeFileSync(join(root, "tracked.txt"), "version on disk\n");
  });
  assert.equal(git(root, ["show", `${stashes(root)[0]}^2:tracked.txt`]), "staged version\n");
});

for (const quoted of ["true", "false"]) {
  test(`a stash stays when it has an untracked file with a name of white space (core.quotePath ${quoted})`, (t) => {
    const root = createRepo(t);
    git(root, ["config", "core.quotePath", quoted]);
    restoreBesideStateConflict(root, () => writeFileSync(join(root, "\u00a0"), "private\n"), () => {
      writeFileSync(join(root, "\u00a0"), "from the milestone\n");
      git(root, ["add", "."]);
    });
    assert.equal(git(root, ["show", `${stashes(root)[0]}^3:\u00a0`]), "private\n");
  });
}

test("the stop message has no command with the project folder in it", (t) => {
  const root = createRepo(t, "gsd-$(echo ran)-`echo ran`-");
  writeFileSync(join(root, "planned.txt"), "plan\n");
  git(root, ["add", "--intent-to-add", "planned.txt"]);

  const message = stashError(root);

  assert.match(message, stopMessage(root, ".*planned\\.txt.*"));
  const [sentence, ...commands] = message.split(/^(?=git )/m);
  assert.ok(sentence!.includes(root));
  assert.deepEqual(commands, ["git status"]);
});

test("the stop message shows control and text direction characters as text", (t) => {
  const root = createHalfWayFailure(t, false);
  writeFileSync(join(root, "../", `${basename(root)}.sh`), "printf '\\033[31mred\\342\\200\\256\\r\\n\\tnext\\n' >&2; exit 1\n");
  t.after(() => unlinkSync(join(root, "../", `${basename(root)}.sh`)));
  git(root, ["config", "filter.hold.smudge", `sh "../${basename(root)}.sh"`]);

  const message = stashError(root);

  assert.ok(message.includes("\\u001b[31mred\\u202e\r\n\tnext\n"), message);
  assert.doesNotMatch(message, /[\u001b\u202e]/);
});

test("the first error stays the message when Git cannot list the stashes", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "gsd-merge-stash-test-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  _resetLogs();

  assert.match(stashError(root), stopMessage(root, "fatal: not a git repository.*"));

  assert.deepEqual(peekLogs().map(({ message }) => message), ["git stash list failed (exit 128), so the stop message names no stash"]);
  assert.doesNotMatch(JSON.stringify(peekLogs()), /fatal|not a git repository/);
});

test("a stash with only .gsd files is dropped when they conflict", (t) => {
  const root = createRepo(t);
  restoreBesideStateConflict(root, () => {});
  assert.deepEqual(stashes(root), []);
});
