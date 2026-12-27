// gsd-pi — /gsd worktree clean|remove|merge must not take a worktree that is in use.
//
// Regression coverage for the worktree removal commands deciding "safe to
// remove" from the wrong branch and without looking for a running session:
//   - a milestone worktree (`milestone/<MID>`) was diffed as `worktree/<MID>`,
//     a branch that does not exist, so it always looked clean;
//   - on Windows the listed name was lower-cased, so `M007` became `m007`;
//   - a worktree with a live auto-mode session was removed under that session.

import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { handleWorktree } from "../commands-worktree.ts";
import { withCommandCwd } from "../commands/context.ts";
import { acquireSessionLock, releaseSessionLock, updateSessionLock } from "../session-lock.ts";
import { handleWorktreeCommand } from "../worktree-command.ts";
import { listWorktrees, worktreePath } from "../worktree-manager.ts";

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf-8",
  }).trim();
}

function makeRepo(t: TestContext): string {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "gsd-worktree-live-")));
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
  });
  git(base, ["init", "-b", "main"]);
  git(base, ["config", "user.name", "Test User"]);
  git(base, ["config", "user.email", "test@example.com"]);
  mkdirSync(join(base, ".gsd"), { recursive: true });
  writeFileSync(join(base, ".gitignore"), ".gsd/\n.gsd-worktrees/\n", "utf-8");
  writeFileSync(join(base, "README.md"), "# Test\n", "utf-8");
  git(base, ["add", "."]);
  git(base, ["commit", "-m", "chore: init"]);
  return base;
}

/** A milestone worktree as auto-mode creates it: branch `milestone/<MID>`. */
function addMilestoneWorktree(base: string, milestoneId: string): string {
  const wtPath = worktreePath(base, milestoneId);
  mkdirSync(dirname(wtPath), { recursive: true });
  git(base, ["worktree", "add", "-b", `milestone/${milestoneId}`, wtPath]);
  return wtPath;
}

function commitInWorktree(wtPath: string, file: string): void {
  writeFileSync(join(wtPath, file), `${file}\n`, "utf-8");
  git(wtPath, ["add", "."]);
  git(wtPath, ["commit", "-m", `feat: ${file}`]);
}

/** Hold the project session lock as a running auto-mode session does. */
function holdSessionLock(t: TestContext, base: string, unitType: string, unitId: string): void {
  const result = acquireSessionLock(base);
  assert.equal(result.acquired, true, "the test must be able to take the session lock");
  t.after(() => {
    releaseSessionLock(base);
  });
  updateSessionLock(base, unitType, unitId);
}

interface Notification {
  message: string;
  level: string;
}

async function run(base: string, command: string): Promise<Notification[]> {
  const notifications: Notification[] = [];
  const ctx = {
    ui: {
      notify(message: string, level: string) {
        notifications.push({ message, level });
      },
    },
  };
  await withCommandCwd(base, async () => {
    await handleWorktree(command, ctx as any);
  });
  return notifications;
}

test("listWorktrees keeps the case of a milestone worktree name", (t) => {
  const base = makeRepo(t);
  addMilestoneWorktree(base, "M007");

  const names = listWorktrees(base).map((wt) => wt.name);

  assert.deepEqual(names, ["M007"]);
});

test("list shows a milestone worktree with its own branch and its unmerged work", async (t) => {
  const base = makeRepo(t);
  const wtPath = addMilestoneWorktree(base, "M007");
  commitInWorktree(wtPath, "work.txt");

  const [note] = await run(base, "list");

  assert.match(note.message, /M007 \(unmerged\)/);
  assert.match(note.message, /branch\s+milestone\/M007/);
  assert.match(note.message, /1 file, \+1 -0, 1 commit/);
});

test("clean keeps a milestone worktree whose branch has unmerged commits", async (t) => {
  const base = makeRepo(t);
  const wtPath = addMilestoneWorktree(base, "M007");
  commitInWorktree(wtPath, "work.txt");

  const [note] = await run(base, "clean");

  assert.equal(existsSync(wtPath), true, "the worktree with unmerged work must stay on disk");
  assert.match(git(base, ["worktree", "list"]), /milestone\/M007/);
  assert.match(note.message, /Cleaned 0 worktrees\./);
  assert.match(note.message, /Kept:\n\s+─ M007 \(1 changed file\)/);
});

test("clean removes a merged milestone worktree and deletes its milestone branch", async (t) => {
  const base = makeRepo(t);
  const wtPath = addMilestoneWorktree(base, "M007");

  const [note] = await run(base, "clean");

  assert.equal(existsSync(wtPath), false);
  assert.equal(git(base, ["branch", "--list", "milestone/M007"]), "");
  assert.match(note.message, /Cleaned 1 worktree\./);
  assert.match(note.message, /Removed:\n\s+✓ M007/);
});

test("clean keeps a clean worktree that a running auto-mode session works in", async (t) => {
  const base = makeRepo(t);
  const wtPath = addMilestoneWorktree(base, "M007");
  holdSessionLock(t, base, "execute-task", "M007/S01/T01");

  const [note] = await run(base, "clean");

  assert.equal(existsSync(wtPath), true, "the live session's worktree must stay on disk");
  assert.match(git(base, ["worktree", "list"]), /milestone\/M007/);
  assert.equal(git(base, ["branch", "--list", "milestone/M007"]).trim(), "+ milestone/M007");
  assert.match(note.message, /Cleaned 0 worktrees\./);
  assert.match(
    note.message,
    new RegExp(`─ M007 \\(in use by a running auto-mode session, pid ${process.pid}, execute-task M007/S01/T01\\)`),
  );
});

test("clean removes a clean worktree while the running session works on another milestone", async (t) => {
  const base = makeRepo(t);
  const idle = addMilestoneWorktree(base, "M007");
  const busy = addMilestoneWorktree(base, "M008");
  holdSessionLock(t, base, "execute-task", "M008/S01/T01");

  const [note] = await run(base, "clean");

  assert.equal(existsSync(idle), false);
  assert.equal(existsSync(busy), true);
  assert.match(note.message, /Removed:\n\s+✓ M007/);
  assert.match(note.message, /─ M008 \(in use by a running auto-mode session/);
});

test("remove refuses a worktree with a live session and --force overrides it", async (t) => {
  const base = makeRepo(t);
  const wtPath = addMilestoneWorktree(base, "M007");
  holdSessionLock(t, base, "execute-task", "M007/S01/T01");

  const [refused] = await run(base, "remove M007");

  assert.equal(existsSync(wtPath), true);
  assert.equal(refused.level, "warning");
  assert.match(refused.message, /Worktree "M007" is in use by a running auto-mode session/);
  assert.match(refused.message, /\/gsd worktree remove M007 --force/);

  const [forced] = await run(base, "remove M007 --force");

  assert.equal(existsSync(wtPath), false);
  assert.equal(forced.message, "Removed worktree M007.");
});

test("merge refuses a worktree with a live session", async (t) => {
  const base = makeRepo(t);
  const wtPath = addMilestoneWorktree(base, "M007");
  commitInWorktree(wtPath, "work.txt");
  holdSessionLock(t, base, "execute-task", "M007/S01/T01");

  const [note] = await run(base, "merge M007");

  assert.equal(existsSync(wtPath), true);
  assert.equal(existsSync(join(base, "work.txt")), false, "nothing may be merged under a live session");
  assert.equal(note.level, "warning");
  assert.match(note.message, /Worktree "M007" is in use by a running auto-mode session/);
});

test("merge of a milestone worktree merges its milestone branch", async (t) => {
  const base = makeRepo(t);
  const wtPath = addMilestoneWorktree(base, "M007");
  commitInWorktree(wtPath, "work.txt");

  const [note] = await run(base, "merge M007");

  assert.match(note.message, /Merged M007 → main/);
  assert.equal(existsSync(join(base, "work.txt")), true);
  assert.equal(existsSync(wtPath), false);
  assert.equal(git(base, ["branch", "--list", "milestone/M007"]), "");
});

// ─── Legacy /worktree remove ────────────────────────────────────────────────

/** Run the legacy `/worktree` command from the project root with every confirm accepted. */
async function runLegacy(t: TestContext, base: string, command: string): Promise<Notification[]> {
  const notifications: Notification[] = [];
  const ctx = {
    hasUI: true,
    ui: {
      notify(message: string, level: string) {
        notifications.push({ message, level });
      },
      custom: async () => true,
    },
  };
  const cwd = process.cwd();
  t.after(() => {
    process.chdir(cwd);
  });
  process.chdir(base);
  await handleWorktreeCommand(command, ctx as never, { sendMessage: () => {} } as never, "worktree");
  process.chdir(cwd);
  return notifications;
}

test("/worktree remove deletes the milestone branch of a milestone worktree", async (t) => {
  const base = makeRepo(t);
  const wtPath = addMilestoneWorktree(base, "M007");

  const [note] = await runLegacy(t, base, "remove M007");

  assert.match(note.message, /Worktree .*M007.* removed/);
  assert.equal(existsSync(wtPath), false);
  assert.equal(git(base, ["branch", "--list", "milestone/M007"]), "");
});

test("/worktree remove keeps a worktree with a live session", async (t) => {
  const base = makeRepo(t);
  const wtPath = addMilestoneWorktree(base, "M007");
  holdSessionLock(t, base, "execute-task", "M007/S01/T01");

  const [note] = await runLegacy(t, base, "remove M007");

  assert.equal(existsSync(wtPath), true);
  assert.equal(note.level, "warning");
  assert.match(note.message, /was not removed: in use by a running auto-mode session/);
});

test("/worktree remove all keeps the live session's worktree and removes the others", async (t) => {
  const base = makeRepo(t);
  const idle = addMilestoneWorktree(base, "M007");
  const busy = addMilestoneWorktree(base, "M008");
  holdSessionLock(t, base, "execute-task", "M008/S01/T01");

  const [note] = await runLegacy(t, base, "remove all");

  assert.equal(existsSync(idle), false);
  assert.equal(existsSync(busy), true);
  assert.equal(note.level, "warning");
  assert.match(note.message, /Removed: .*M007/);
  assert.match(note.message, /Not removed: .*M008.* \(in use by a running auto-mode session/);
});

for (const [branch, conflict] of [
  ["milestone/M001", "content"],
  ["worktree/M001", "content"],
  ["milestone/M001", "delete/modify"],
  ["milestone/M001", "directory/file"],
] as const) {
  test(`/gsd worktree merge keeps ${branch} on ${conflict} conflict and cleans up after retry`, async (t) => {
    const base = makeRepo(t);
    const wt = addMilestoneWorktree(base, "M001");
    if (branch !== "milestone/M001") git(wt, ["branch", "-m", branch]);
    if (conflict === "directory/file") {
      writeFileSync(join(wt, "df"), "file\n");
      mkdirSync(join(base, "df"));
      writeFileSync(join(base, "df", "child"), "child\n");
    } else {
      writeFileSync(join(wt, "README.md"), "work\n");
      if (conflict === "delete/modify") git(base, ["rm", "README.md"]);
      else writeFileSync(join(base, "README.md"), "main\n");
    }
    commitInWorktree(wt, "extra");
    git(base, ["add", "."]);
    git(base, ["commit", "-m", "main"]);
    const tip = git(wt, ["rev-parse", "HEAD"]);
    const main = git(base, ["rev-parse", "HEAD"]);
    const merge = () => run(base, "merge M001");

    const [failed] = await merge();
    assert.equal(failed.level, "error");
    assert.match(failed.message, /Merge conflicts detected/);
    assert.equal(git(base, ["rev-parse", "HEAD"]), main);
    assert.equal(git(base, ["status", "--porcelain"]), "");
    for (const marker of ["MERGE_HEAD", "MERGE_MSG", "SQUASH_MSG", "AUTO_MERGE"]) {
      assert.equal(existsSync(join(base, ".git", marker)), false, marker);
    }
    assert.equal(existsSync(wt), true);
    assert.equal(git(base, ["rev-parse", branch]), tip);
    assert.equal(git(wt, ["status", "--porcelain"]), "");
    assert.match(failed.message, /merge main.*resolve.*commit.*retry/i);

    // Resolve in the source checkout, choosing its version of the conflicting paths.
    assert.throws(() => git(wt, ["merge", "main", "--no-edit"]));
    git(wt, ["add", "-A"]); // Mark Git’s renamed file in a directory/file conflict resolved.
    git(wt, ["restore", "--source=HEAD", "--staged", "--worktree", "--", "."]);
    git(wt, ["commit", "-m", "resolve"]);
    const [retried] = await merge();
    assert.equal(retried.level, "info", retried.message);
    assert.equal(git(base, ["show", "HEAD:extra"]), "extra");
    assert.equal(git(base, ["rev-parse", "HEAD^"]), main);
    assert.equal(existsSync(wt), false);
    assert.equal(git(base, ["branch", "--list", branch]), "");
  });
}

test("/gsd worktree merge keeps the source when the squash makes no commit", async (t) => {
  const base = makeRepo(t);
  const wt = addMilestoneWorktree(base, "M001");
  commitInWorktree(wt, "source-only");
  const tip = git(wt, ["rev-parse", "HEAD"]);
  const main = git(base, ["rev-parse", "HEAD"]);
  const hooks = join(base, ".git", "hooks");
  mkdirSync(hooks, { recursive: true });
  writeFileSync(join(hooks, "pre-commit"), "#!/bin/sh\necho nothing to commit >&2\nexit 1\n", { mode: 0o755 });

  const [result] = await run(base, "merge M001");
  assert.equal(git(base, ["rev-parse", "HEAD"]), main);
  assert.equal(existsSync(wt), true);
  assert.equal(git(base, ["rev-parse", "milestone/M001"]), tip);
  assert.equal(result.level, "error");
  assert.match(result.message, /No squash commit was made/);
  assert.doesNotMatch(result.message, /resolve conflicts/i);
});

test("/gsd worktree merge does not discard a commit hidden by the status display", async (t) => {
  const base = makeRepo(t);
  const wt = addMilestoneWorktree(base, "M007");
  mkdirSync(join(wt, ".gsd"), { recursive: true });
  writeFileSync(join(wt, ".gsd", "STATE.md"), "source only\n");
  git(wt, ["add", "-f", ".gsd/STATE.md"]);
  git(wt, ["commit", "-m", "state"]);

  const [result] = await run(base, "merge M007");
  assert.equal(result.level, "info", result.message);
  assert.equal(git(base, ["show", "main:.gsd/STATE.md"]), "source only");
});

test("/gsd worktree merge names at most five staged or unmerged paths", async (t) => {
  const base = makeRepo(t);
  const wt = addMilestoneWorktree(base, "M001");
  commitInWorktree(wt, "work");
  git(base, ["checkout", "-b", "other"]);
  writeFileSync(join(base, "README.md"), "other\n");
  git(base, ["commit", "-am", "other"]);
  git(base, ["checkout", "main"]);
  writeFileSync(join(base, "README.md"), "main\n");
  git(base, ["commit", "-am", "main"]);
  assert.throws(() => git(base, ["merge", "other"]));
  for (let i = 1; i <= 5; i++) writeFileSync(join(base, `file${i}`), "staged\n");
  git(base, ["add", "file*"]);
  const before = git(base, ["ls-files", "--stage"]);
  const [result] = await run(base, "merge M001");
  assert.equal(result.level, "error");
  assert.match(result.message, /README\.md.*file4/);
  assert.doesNotMatch(result.message, /file5/);
  assert.match(result.message, /Commit or unstage them, then run the same command again/);
  assert.equal(git(base, ["ls-files", "--stage"]), before);
  assert.equal(existsSync(wt), true);
});

test("/gsd worktree merge still removes an empty worktree with staged changes on main", async (t) => {
  const base = makeRepo(t);
  const wt = addMilestoneWorktree(base, "M001");
  writeFileSync(join(base, "mine"), "staged\n");
  git(base, ["add", "mine"]);
  const [result] = await run(base, "merge M001");
  assert.equal(result.message, "Removed empty worktree M001.");
  assert.equal(git(base, ["show", ":mine"]), "staged");
  assert.equal(existsSync(wt), false);
});

test("/gsd worktree merge explains how to finish after an empty squash on advanced main", async (t) => {
  const base = makeRepo(t);
  const wt = addMilestoneWorktree(base, "M001");
  commitInWorktree(wt, "feature");
  git(base, ["merge", "--squash", "milestone/M001"]);
  git(base, ["commit", "-m", "squash feature"]);
  commitInWorktree(base, "later");
  const head = git(base, ["rev-parse", "HEAD"]);
  const merge = () => run(base, "merge M001");

  const [kept] = await merge();
  assert.equal(kept.level, "error");
  assert.equal(existsSync(wt), true);
  assert.match(kept.message, /In the worktree, merge main into milestone\/M001, check the result, then run the same command again\./);
  assert.doesNotMatch(kept.message, /git reset/);

  git(wt, ["merge", "--no-edit", "main"]);
  assert.equal(git(wt, ["diff", "--stat", "main", "HEAD"]), "");
  const [done] = await merge();
  assert.equal(done.message, "Removed empty worktree M001.");
  assert.equal(git(base, ["rev-parse", "HEAD"]), head);
  assert.equal(existsSync(wt), false);
  assert.equal(git(base, ["branch", "--list", "milestone/M001"]), "");
});

test("/gsd worktree merge explains a rejected squash commit only in the checked run", async (t) => {
  const base = makeRepo(t);
  const wt = addMilestoneWorktree(base, "M001");
  commitInWorktree(wt, "feature");
  commitInWorktree(base, "later");
  const hook = join(base, ".git", "hooks", "pre-commit");
  mkdirSync(dirname(hook), { recursive: true });
  writeFileSync(join(base, "README.md"), "local edit\n");
  writeFileSync(hook, `#!/bin/sh
if [ "$(git show :feature)" = "feature" ]; then
  git add README.md
  echo refused >&2
  exit 1
fi
`, { mode: 0o755 });
  const merge = () => run(base, "merge M001");

  const [failed] = await merge();
  assert.equal(failed.level, "error");
  assert.equal(git(base, ["diff", "--cached", "--name-only"]), "README.md\nfeature");
  assert.equal(existsSync(wt), true);
  assert.match(failed.message, /refused/);
  assert.match(failed.message, /merge result is still staged.*fix the cause.*git reset --merge.*main checkout.*run the same command again/i);
  assert.match(failed.message, /make and commit it in the worktree, not in the main checkout/i);
  assert.match(failed.message, /Unstage any file there that is not part of the merge/);
  assert.doesNotMatch(failed.message, /resolve conflicts/i);

  writeFileSync(join(wt, "feature"), "repaired\n");
  git(wt, ["commit", "-am", "repair feature"]);
  const [blocked] = await merge();
  assert.match(blocked.message, /Commit or unstage them/);
  assert.doesNotMatch(blocked.message, /git reset/);
  git(base, ["restore", "--staged", "README.md"]);
  git(base, ["reset", "--merge"]);
  const [done] = await merge();
  assert.equal(done.level, "info", done.message);
  assert.equal(git(base, ["show", "HEAD:feature"]), "repaired");
  assert.equal(git(base, ["status", "--porcelain"]), "M README.md");
  assert.match(git(base, ["diff", "--", "README.md"]), /\+local edit/);
  assert.equal(existsSync(wt), false);
});

test("/gsd worktree merge explains a missing local main branch and retries after checkout", async (t) => {
  const base = makeRepo(t);
  const wt = addMilestoneWorktree(base, "M001");
  commitInWorktree(wt, "feature");
  git(base, ["update-ref", "refs/remotes/origin/main", "HEAD"]);
  git(base, ["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main"]);
  git(base, ["branch", "-m", "topic"]);
  const merge = () => run(base, "merge M001");

  const [failed] = await merge();
  assert.equal(failed.level, "error");
  assert.match(failed.message, /no local main branch.*origin\/main.*run the same command again/i);
  assert.doesNotMatch(failed.message, /rev-parse|ambiguous argument|git reset/);
  assert.equal(existsSync(wt), true);

  git(base, ["checkout", "-b", "main", "origin/main"]);
  const [done] = await merge();
  assert.equal(done.level, "info", done.message);
  assert.equal(git(base, ["show", "main:feature"]), "feature");
  assert.equal(existsSync(wt), false);
});
