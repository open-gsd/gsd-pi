import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { devNull, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { buildWorktreeLifecycleDeps } from "../auto.ts";
import { AutoSession } from "../auto/session.ts";
import { postflightPopStash, preflightCleanRoot } from "../clean-root-preflight.ts";
import { ensureGitignore } from "../gitignore.ts";
import { closeDatabase, openDatabase } from "../gsd-db.ts";
import { WorktreeLifecycle } from "../worktree-lifecycle.ts";
import { seedCanonicalMergeReadyMilestone } from "./merge-ready-fixture.ts";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

function repository(t: TestContext) {
  const cwd = process.cwd();
  const cage = realpathSync(mkdtempSync(join(tmpdir(), "guard-")));
  const root = join(cage, "project");
  const state = join(root, ".gsd");
  const wt = join(root, ".gsd-worktrees", "M001");
  t.after(() => {
    process.chdir(cwd);
    closeDatabase();
    rmSync(cage, { recursive: true, force: true, maxRetries: 5 });
  });
  mkdirSync(state, { recursive: true });
  git(root, "init", "-b", "main");
  git(root, "config", "user.name", "Test");
  git(root, "config", "user.email", "test@example.invalid");
  git(root, "config", "core.autocrlf", "false");
  writeFileSync(join(root, ".gitignore"), ".gsd-worktrees/\n*.log\n");
  writeFileSync(join(state, "PROJECT.md"), "base\n");
  git(root, "add", ".");
  git(root, "commit", "-m", "init");
  return { cage, root, state, wt };
}

function project(t: TestContext, conflict = false) {
  const { root, state, wt } = repository(t);
  ensureGitignore(root);
  git(root, "commit", "-am", "ignore runtime");
  git(root, "worktree", "add", "-b", "milestone/M001", wt);
  writeFileSync(join(wt, "delivered.txt"), "milestone\n");
  git(wt, "add", ".");
  git(wt, "commit", "-m", "deliver");
  if (conflict) {
    writeFileSync(join(root, "delivered.txt"), "main\n");
    git(root, "add", "delivered.txt");
    git(root, "commit", "-m", "competing delivery");
  }
  seedCanonicalMergeReadyMilestone(root, "M001", { sourceTree: wt });
  openDatabase(join(state, "gsd.db"));
  const session = new AutoSession();
  session.originalBasePath = root;
  session.basePath = wt;
  const exit = () => {
    process.chdir(wt);
    return new WorktreeLifecycle(session, buildWorktreeLifecycleDeps()).exitMilestone("M001", {
      merge: true,
      guardedMerge: { projectRoot: root, preflightCleanRoot, postflightPopStash },
    }, { notify: () => {} });
  };
  return { root, state, exit };
}

for (const file of ["KNOWLEDGE.md", "milestones/M002/S01-PLAN.md", "PROJECT.md"]) {
  test("guarded merge restores " + file, (t) => {
    const { root, state, exit } = project(t);
    mkdirSync(join(state, "milestones", "M002"), { recursive: true });
    const draft = Buffer.from([0, 1, 255, 10]);
    writeFileSync(join(state, file), draft);
    const result = exit();
    assert.ok(result.ok && result.merged, JSON.stringify(result));
    assert.deepEqual(readFileSync(join(state, file)), draft);
    assert.equal(git(root, "stash", "list"), "");
  });
}

test("guarded merge restores a tracked edit after a merge conflict", (t) => {
  const { root, state, exit } = project(t, true);
  writeFileSync(join(state, "PROJECT.md"), "local\n");
  const result = exit();
  assert.ok(!result.ok && result.reason === "merge-conflict", JSON.stringify(result));
  assert.equal(readFileSync(join(state, "PROJECT.md"), "utf8"), "local\n");
  assert.equal(git(root, "stash", "list"), "");
});

test("restores an index-only edit and a draft the merge deleted from HEAD", (t) => {
  const { root, state } = repository(t);
  const project = join(state, "PROJECT.md");
  const notes = join(state, "NOTES.md");
  writeFileSync(notes, "original");
  git(root, "add", ".");
  git(root, "commit", "-m", "notes");
  writeFileSync(project, "staged");
  git(root, "add", ".gsd/PROJECT.md");
  writeFileSync(project, "base\n");
  writeFileSync(notes, "draft");
  const pre = preflightCleanRoot(root, "M001", () => {});
  assert.ok(pre.stashPushed);
  git(root, "rm", ".gsd/NOTES.md");
  git(root, "commit", "-m", "remove notes");
  const result = postflightPopStash(root, "M001", pre.stashMarker, () => {});
  assert.equal(result.needsManualRecovery, false);
  assert.equal(readFileSync(project, "utf8"), "staged");
  assert.equal(readFileSync(notes, "utf8"), "draft");
  assert.equal(git(root, "stash", "list"), "");
});

test("keeps both incoming and rewritten files and gives one recovery command for non-runtime drafts", (t) => {
  const { root, state } = repository(t);
  const names = ["PROJECT.md", "local notes.md", "same.md", "notifications.jsonl", "audit/events.jsonl"];
  mkdirSync(join(state, "audit"));
  for (const name of names) writeFileSync(join(state, name), "draft");
  const pre = preflightCleanRoot(root, "M001", () => {});
  assert.ok(pre.stashPushed);
  const id = git(root, "rev-parse", "stash@{0}");
  writeFileSync(join(state, "PROJECT.md"), "incoming");
  git(root, "commit", "-am", "update project");
  mkdirSync(join(state, "audit"), { recursive: true });
  for (const name of names.slice(1)) writeFileSync(join(state, name), name === "same.md" ? "draft" : "new");
  const info: string[] = [];
  const result = postflightPopStash(root, "M001", pre.stashMarker, (message, level) => {
    if (message.includes("git show")) {
      assert.equal(level, "info");
      info.push(message);
    }
  });
  assert.equal(result.needsManualRecovery, false);
  assert.equal(git(root, "stash", "list"), "");
  assert.equal(readFileSync(join(state, "PROJECT.md"), "utf8"), "incoming");
  assert.equal(readFileSync(join(state, "local notes.md"), "utf8"), "new");
  assert.equal(info.length, 1);
  assert.match(info[0], /\b2\b/);
  assert.doesNotMatch(info[0], /same\.md|notifications|events/);
  assert.ok(info[0].includes(id));
  const spec = info[0].match(/git show ([0-9a-f]+)$/)?.[1];
  assert.ok(spec, info[0]);
  assert.equal(git(root, "show", spec), "draft");
});

test("a new link at restore time cannot redirect a draft outside the project", (t) => {
  const { root, state, cage } = repository(t);
  const folder = join(state, "drafts");
  mkdirSync(folder);
  writeFileSync(join(folder, "notes"), "local");
  writeFileSync(join(state, "other"), "restore");
  const pre = preflightCleanRoot(root, "M001", () => {});
  assert.ok(pre.stashPushed);
  const outside = join(cage, "outside");
  mkdirSync(outside);
  symlinkSync(outside, folder, process.platform === "win32" ? "junction" : "dir");
  const result = postflightPopStash(root, "M001", pre.stashMarker, () => {});
  assert.equal(result.needsManualRecovery, true);
  assert.equal(existsSync(join(outside, "notes")), false);
  assert.equal(git(root, "show", "stash@{0}^3:.gsd/drafts/notes"), "local");
  assert.equal(existsSync(join(state, "other")), false);
  assert.equal(git(root, "show", "stash@{0}^3:.gsd/other"), "restore");
});

test("batch restore uses Git line endings and compares normalized content", (t) => {
  const { root, state } = repository(t);
  git(root, "config", "core.autocrlf", "true");
  const text = "draft\r\nmore\r\n";
  for (const name of ["PROJECT.md", "new.md", "same.md"]) writeFileSync(join(state, name), text);
  const pre = preflightCleanRoot(root, "M001", () => {});
  assert.ok(pre.stashPushed);
  writeFileSync(join(state, "same.md"), text);
  git(root, "add", ".gsd/same.md");
  git(root, "commit", "-m", "same text");
  const messages: string[] = [];
  const result = postflightPopStash(root, "M001", pre.stashMarker, msg => messages.push(msg));
  assert.equal(result.needsManualRecovery, false);
  assert.doesNotMatch(messages.join("\n"), /Kept the current version/);
  for (const name of ["PROJECT.md", "new.md", "same.md"]) assert.equal(readFileSync(join(state, name), "utf8"), text);
  assert.equal(git(root, "stash", "list"), "");
});

function observeGit(t: TestContext, onRestore?: (options: { input: string }) => void, onHash?: () => void) {
  const calls: string[][] = [];
  const api = childProcess as unknown as { execFileSync: (...args: unknown[]) => unknown };
  const original = api.execFileSync;
  api.execFileSync = (...args) => {
    if (args[0] === "git") {
      const command = args[1] as string[];
      calls.push(command);
      if (command.includes("hash-object")) onHash?.();
      if (command.includes("restore")) onRestore?.(args[2] as { input: string });
    }
    return original(...args);
  };
  syncBuiltinESMExports();
  t.after(() => { api.execFileSync = original; syncBuiltinESMExports(); });
  return calls;
}

test("batch restore bounds Git calls by source even with many existing and missing files", (t) => {
  const { root, state } = repository(t);
  const names = Array.from({ length: 48 }, (_, i) => "draft-" + i);
  for (const name of names) writeFileSync(join(state, name), name);
  writeFileSync(join(state, "PROJECT.md"), "tracked");
  const pre = preflightCleanRoot(root, "M001", () => {});
  assert.ok(pre.stashPushed);
  for (const name of names.slice(0, 24)) writeFileSync(join(state, name), name);
  const calls = observeGit(t);
  const result = postflightPopStash(root, "M001", pre.stashMarker, () => {});
  assert.equal(result.needsManualRecovery, false);
  assert.ok(calls.length <= 16, "Git calls: " + calls.length);
  const comparisons = calls.filter(args => args.includes("hash-object"));
  assert.deepEqual(comparisons.map(args => args.includes("--no-filters")), [false, true]);
  assert.equal(calls.filter(args => args.includes("restore")).length, 2);
  for (const name of names) assert.equal(readFileSync(join(state, name), "utf8"), name);
  assert.equal(readFileSync(join(state, "PROJECT.md"), "utf8"), "tracked");
  assert.equal(git(root, "diff", "--cached", "--name-only"), "");
});

test("batch restore takes literal names in both the comparison and the checkout", (t) => {
  const { root, state } = repository(t);
  const names = ["a [bc]", "a b", "a 'quote'", "-\u00fcber"];
  if (process.platform !== "win32") names.push(":!file", 'a "quote"', "a *");
  for (const name of names) writeFileSync(join(state, name), name);
  const pre = preflightCleanRoot(root, "M001", () => {});
  assert.ok(pre.stashPushed);
  writeFileSync(join(state, "a b"), "newer");
  const messages: string[] = [];
  const writes: string[] = [];
  const calls = observeGit(t, options => writes.push(options.input));
  const pop = (marker?: string) => postflightPopStash(root, "M001", marker, msg => messages.push(msg));
  assert.equal(pop(pre.stashMarker).needsManualRecovery, false);
  for (const name of names) assert.equal(readFileSync(join(state, name), "utf8"), name === "a b" ? "newer" : name);
  assert.ok(calls.some(args => args.includes("--literal-pathspecs") && args.includes("--pathspec-file-nul")));
  const missing = names.filter(name => name !== "a b").map(name => ".gsd/" + name);
  assert.deepEqual(writes[0].split("\0").filter(Boolean).sort(), missing.sort());
  const again = preflightCleanRoot(root, "M001", () => {});
  assert.ok(again.stashPushed);
  for (const name of names) writeFileSync(join(state, name), name === "a b" ? "newer" : name);
  messages.length = 0;
  assert.equal(pop(again.stashMarker).needsManualRecovery, false);
  assert.doesNotMatch(messages.join("\n"), /git show/);
});

for (const failure of ["a Git error", "a partial Git error", "a missing file", "an unchanged tracked file"]) {
  test("batch restore keeps the stash and warns on " + failure, (t) => {
    const { root, state } = repository(t);
    const tracked = failure === "an unchanged tracked file";
    if (tracked) {
      for (const name of ["a", "b"]) writeFileSync(join(state, name), "base");
      git(root, "add", ".");
      git(root, "commit", "-m", "track both");
    }
    for (const name of ["a", "b"]) writeFileSync(join(state, name), name);
    const pre = preflightCleanRoot(root, "M001", () => {});
    assert.ok(pre.stashPushed);
    const id = git(root, "rev-parse", "stash@{0}");
    observeGit(t, options => {
      if (failure === "a partial Git error") writeFileSync(join(state, "a"), "a");
      if (failure.endsWith("Git error")) throw new Error("checkout failed");
      options.input = ".gsd/a\0";
    });
    const warnings: string[] = [];
    const result = postflightPopStash(root, "M001", pre.stashMarker, (msg, level) => {
      if (level === "warning") warnings.push(msg);
    });
    assert.equal(result.needsManualRecovery, true);
    assert.match(warnings.join("\n"), /kept.*stash|stash.*kept/i);
    const firstFailed = failure === "a Git error" ? ".gsd/a" : ".gsd/b";
    assert.ok(warnings.some(msg => msg.includes(firstFailed) && msg.includes("git stash apply " + id)), result.message);
    assert.equal(git(root, "show", tracked ? "stash@{0}:.gsd/b" : "stash@{0}^3:.gsd/b"), "b");
  });
}

test("batch restore leaves a replacement database and its side files together", (t) => {
  const { root, state } = repository(t);
  for (const name of ["gsd.db", "gsd.db-shm", "gsd.db-wal", "notes"]) writeFileSync(join(state, name), "old");
  const pre = preflightCleanRoot(root, "M001", () => {});
  assert.ok(pre.stashPushed);
  writeFileSync(join(state, "gsd.db"), "current");
  const result = postflightPopStash(root, "M001", pre.stashMarker, () => {});
  assert.equal(result.needsManualRecovery, false);
  assert.equal(readFileSync(join(state, "gsd.db"), "utf8"), "current");
  for (const side of ["-shm", "-wal"]) assert.equal(existsSync(join(state, "gsd.db" + side)), false);
  assert.equal(readFileSync(join(state, "notes"), "utf8"), "old");
  assert.equal(git(root, "stash", "list"), "");
});

test("batch restore keeps a stored link in the stash instead of writing its target as text", (t) => {
  const { root, state } = repository(t);
  const oid = execFileSync("git", ["hash-object", "-w", "--stdin"], {
    cwd: root, input: "../outside", encoding: "utf8",
  }).trim();
  git(root, "update-index", "--add", "--cacheinfo", "120000," + oid + ",.gsd/link");
  const pre = preflightCleanRoot(root, "M001", () => {});
  assert.ok(pre.stashPushed);
  const result = postflightPopStash(root, "M001", pre.stashMarker, () => {});
  assert.equal(result.needsManualRecovery, true);
  assert.equal(existsSync(join(state, "link")), false);
  assert.match(git(root, "ls-tree", "stash@{0}^2", ".gsd/link"), /^120000 /);
});

test("batch restore omits only the merged milestone's tracked planning artifacts from the notice", (t) => {
  const { root, state } = repository(t);
  const plans = [
    "milestones/M001/M001-ROADMAP.md", "milestones/M001/slices/S01/S01-PLAN.md",
    "phases/01-first/01-01-PLAN.md", "phases/01-first/01-CONTEXT.md",
    "phases/01-first/S01-T01-SUMMARY.md", "phases/01-first/S01-PLAN.md",
  ];
  const other = ["milestones/M001/notes.md", "milestones/M002/M002-ROADMAP.md", "milestones/M001/M001-CONTEXT.md"];
  const file = (name: string) => join(state, name);
  for (const name of [...plans, ...other]) {
    mkdirSync(dirname(file(name)), { recursive: true });
    writeFileSync(file(name), "local");
  }
  const pre = preflightCleanRoot(root, "M001", () => {});
  assert.ok(pre.stashPushed);
  for (const name of [...plans, ...other]) {
    mkdirSync(dirname(file(name)), { recursive: true });
    writeFileSync(file(name), "new");
  }
  git(root, "add", ...[...plans, ...other.slice(0, 2)].map(file));
  git(root, "commit", "-m", "merged plans");
  const messages: string[] = [];
  const result = postflightPopStash(root, "M001", pre.stashMarker, msg => messages.push(msg));
  assert.equal(result.needsManualRecovery, false);
  const notices = messages.filter(msg => msg.includes("git show"));
  assert.equal(notices.length, 1);
  assert.match(notices[0], /3 files/);
  assert.ok(other.some(name => notices[0].includes(name)), notices[0]);
  assert.equal(git(root, "stash", "list"), "");
});

test("batch restore bypasses post-checkout hooks only during the state checkout", (t) => {
  const { root, state } = repository(t);
  writeFileSync(join(state, "notes"), "local");
  const pre = preflightCleanRoot(root, "M001", () => {});
  assert.ok(pre.stashPushed);
  const hooks = join(root, "hooks");
  mkdirSync(hooks);
  git(root, "config", "core.hooksPath", hooks);
  writeFileSync(join(hooks, "post-checkout"), "#!/bin/sh\necho ran > hook-ran\nexit 1\n", { mode: 0o755 });
  const calls = observeGit(t);
  const result = postflightPopStash(root, "M001", pre.stashMarker, () => {});
  assert.ok(calls.some(args => args.includes("restore") && args.includes("core.hooksPath=" + devNull)));
  const marker = join(root, "hook-ran");
  assert.equal(existsSync(marker), false);
  assert.equal(result.needsManualRecovery, false);
  assert.equal(readFileSync(join(state, "notes"), "utf8"), "local");
  assert.equal(git(root, "stash", "list"), "");
  assert.throws(() => git(root, "restore", "--worktree", "--", ".gsd/PROJECT.md"));
  assert.equal(existsSync(marker), true);
});

for (const merge of ["untracked", ".gsd/A.md", ".GSD/a.md"]) {
  test("safety keeps newer content over a staged addition for " + merge, (t) => {
    const { root, state } = repository(t);
    const staged = join(state, "a.md");
    writeFileSync(staged, "staged");
    git(root, "add", ".gsd/a.md");
    const pre = preflightCleanRoot(root, "M001", () => {});
    assert.ok(pre.stashPushed);
    const current = merge === "untracked" ? staged : join(root, merge);
    mkdirSync(dirname(current), { recursive: true });
    writeFileSync(current, "newer");
    if (merge !== "untracked") {
      git(root, "-c", "core.ignorecase=false", "add", merge);
      git(root, "commit", "-m", "incoming case variant");
      assert.equal(git(root, "show", "HEAD:" + merge), "newer");
    }
    const shared = existsSync(staged);
    const messages: string[] = [];
    const result = postflightPopStash(root, "M001", pre.stashMarker, msg => messages.push(msg));
    assert.equal(readFileSync(current, "utf8"), "newer");
    assert.equal(result.needsManualRecovery, false);
    if (shared) assert.match(messages.join("\n"), /\.gsd\/a\.md.*git show [0-9a-f]+/);
    else assert.equal(readFileSync(staged, "utf8"), "staged");
    assert.equal(git(root, "stash", "list"), "");
  });
}

// Build the untracked tree directly so Windows can inspect names from a POSIX stash.
function foreignStash(root: string, names: string[], nested: boolean) {
  const marker = "gsd-preflight-stash:M001:foreign";
  const tree = (entries: string[]) => execFileSync("git", ["mktree", "-z"], {
    cwd: root, input: entries.join("\0") + "\0", encoding: "utf8", stdio: "pipe",
  }).trim();
  const oid = git(root, "rev-parse", "HEAD:.gsd/PROJECT.md");
  const files = tree(names.map(name => "100644 blob " + oid + "\t" + name));
  const state = nested ? tree(["040000 tree " + files + "\tmissing"]) : files;
  const untracked = git(root, "commit-tree", tree(["040000 tree " + state + "\t.gsd"]), "-m", "drafts");
  const index = git(root, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "index");
  const stash = git(root, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-p", index, "-p", untracked, "-m", marker);
  git(root, "stash", "store", "-m", marker, stash);
  return marker;
}

test("safety rejects all unsafe segments below a missing directory before checkout", (t) => {
  const { root, state } = repository(t);
  const names = ["a\\..\\..\\outside", "line\nbreak", "return\rname", "next\u0085line", "l\u2028s", "p\u2029s", "escape\x1b[31m"];
  if (process.platform === "win32") {
    git(root, "config", "core.protectNTFS", "false");
    names.push("foo.", "foo ", "NUL", "con.txt", "C:evil", "a:ads");
  }
  const marker = foreignStash(root, names, true);
  const writes: string[] = [];
  observeGit(t, options => { writes.push(options.input); throw new Error("unexpected checkout"); });
  const result = postflightPopStash(root, "M001", marker, () => {});
  assert.deepEqual(writes, []);
  assert.equal(result.needsManualRecovery, true);
  assert.equal(existsSync(join(state, "missing")), false);
  assert.match(git(root, "stash", "list"), /foreign/);
});

test("safety refuses a backslash path at the state root", (t) => {
  const { root } = repository(t);
  const marker = foreignStash(root, ["a\\..\\..\\outside"], false);
  const calls = observeGit(t, () => { throw new Error("unexpected checkout"); });
  const result = postflightPopStash(root, "M001", marker, () => {});
  assert.equal(calls.some(args => args.includes("restore")), false);
  assert.ok(result.needsManualRecovery);
  assert.equal(existsSync(join(root, "outside")), false);
  assert.match(git(root, "stash", "list"), /foreign/);
});

test("safety escapes terminal and direction controls in a conflict notice", (t) => {
  const { root, state } = repository(t);
  const name = "draft\u009b31m\u202e.md";
  writeFileSync(join(state, name), "local");
  const pre = preflightCleanRoot(root, "M001", () => {});
  assert.ok(pre.stashPushed);
  writeFileSync(join(state, name), "current");
  const messages: string[] = [];
  const result = postflightPopStash(root, "M001", pre.stashMarker, msg => messages.push(msg));
  assert.equal(result.needsManualRecovery, false);
  const notice = messages.find(msg => msg.includes("git show"));
  assert.ok(notice);
  assert.doesNotMatch(notice, /[\p{Cc}\p{Bidi_Control}]/u);
  assert.match(notice, /draft\\u009b31m\\u202e\.md/i);
  const blob = notice.match(/git show ([0-9a-f]+)$/)?.[1];
  assert.ok(blob);
  assert.equal(git(root, "show", blob), "local");
  assert.equal(readFileSync(join(state, name), "utf8"), "current");
});

test("safety escapes terminal and direction controls in a recovery warning", (t) => {
  const { root } = repository(t);
  const marker = foreignStash(root, ["bad\x7f\u009d\u2066\u2028name"], false);
  const messages: string[] = [];
  const result = postflightPopStash(root, "M001", marker, msg => messages.push(msg));
  assert.ok(result.needsManualRecovery);
  assert.doesNotMatch(messages.join(""), /[\p{Cc}\p{Bidi_Control}]/u);
  assert.match(result.message, /bad\\u007f\\u009d\\u2066\\u2028name/i);
  assert.match(git(root, "stash", "list"), /foreign/);
});

for (const [scenario, db, old, live] of [
  ["rollback journal", "gsd.db", ["", "-journal"], "gsd.db"],
  ["claims database", "unit-claims.db", ["", "-wal", "-shm"], "unit-claims.db"],
  ["orphan WAL", "gsd.db", ["", "-wal"], "gsd.db-wal"],
  ["nested mixed-case sidecar", "runs/queue.Db", ["", "-Shm"], "runs/QUEUE.DB-JOURNAL"],
] as const) {
  test("database family protects the " + scenario, (t) => {
    const { root, state } = repository(t);
    mkdirSync(dirname(join(state, db)), { recursive: true });
    for (const suffix of old) writeFileSync(join(state, db + suffix), "stashed");
    writeFileSync(join(state, "independent.db"), "unrelated");
    const pre = preflightCleanRoot(root, "M001", () => {});
    assert.ok(pre.stashPushed);
    mkdirSync(dirname(join(state, live)), { recursive: true });
    writeFileSync(join(state, live), "current");
    const result = postflightPopStash(root, "M001", pre.stashMarker, () => {});
    assert.equal(result.needsManualRecovery, false);
    assert.equal(readFileSync(join(state, live), "utf8"), "current");
    for (const suffix of old) {
      if (db + suffix !== live) assert.equal(existsSync(join(state, db + suffix)), false, db + suffix);
    }
    assert.equal(readFileSync(join(state, "independent.db"), "utf8"), "unrelated");
    assert.equal(git(root, "stash", "list"), "");
  });
}

test("database family is checked again after comparing existing files", (t) => {
  const { root, state } = repository(t);
  for (const name of ["notes", "data.db", "data.db-wal"]) writeFileSync(join(state, name), "local");
  const pre = preflightCleanRoot(root, "M001", () => {});
  assert.ok(pre.stashPushed);
  writeFileSync(join(state, "notes"), "local");
  observeGit(t, undefined, () => writeFileSync(join(state, "data.db-shm"), "live"));
  const result = postflightPopStash(root, "M001", pre.stashMarker, () => {});
  assert.equal(result.needsManualRecovery, false);
  assert.equal(readFileSync(join(state, "data.db-shm"), "utf8"), "live");
  assert.equal(existsSync(join(state, "data.db")), false);
  assert.equal(existsSync(join(state, "data.db-wal")), false);
});

test("database family split across stash sources stays together in the stash", (t) => {
  const { root, state } = repository(t);
  writeFileSync(join(state, "local.db"), "db");
  git(root, "add", ".gsd/local.db");
  writeFileSync(join(state, "local.db-wal"), "wal");
  const pre = preflightCleanRoot(root, "M001", () => {});
  assert.ok(pre.stashPushed);
  const result = postflightPopStash(root, "M001", pre.stashMarker, () => {});
  assert.ok(result.needsManualRecovery);
  assert.equal(existsSync(join(state, "local.db")), false);
  assert.equal(existsSync(join(state, "local.db-wal")), false);
  assert.equal(git(root, "show", "stash@{0}:.gsd/local.db"), "db");
  assert.equal(git(root, "show", "stash@{0}^3:.gsd/local.db-wal"), "wal");
});

test("database family with no existing member returns in one checkout", (t) => {
  const { root, state } = repository(t);
  const names = ["local.db", "local.db-wal", "local.db-shm"];
  for (const name of names) writeFileSync(join(state, name), name);
  const pre = preflightCleanRoot(root, "M001", () => {});
  assert.ok(pre.stashPushed);
  const writes: string[] = [];
  observeGit(t, options => writes.push(options.input));
  const result = postflightPopStash(root, "M001", pre.stashMarker, () => {});
  assert.equal(result.needsManualRecovery, false);
  assert.equal(writes.length, 1);
  for (const name of names) assert.equal(readFileSync(join(state, name), "utf8"), name);
});

test("correction shows only a blob ID in the command for a file with an ampersand", (t) => {
  const { root, state } = repository(t);
  const name = "draft & notes.md";
  writeFileSync(join(state, name), "local draft");
  const pre = preflightCleanRoot(root, "M001", () => {});
  assert.ok(pre.stashPushed);
  writeFileSync(join(state, name), "current");
  const messages: string[] = [];
  postflightPopStash(root, "M001", pre.stashMarker, msg => messages.push(msg));
  const notice = messages.find(msg => msg.includes("git show"));
  assert.ok(notice && notice.includes(name));
  const command = notice.match(/git show [0-9a-f]{40,64}$/)?.[0];
  assert.ok(command);
  assert.equal(process.platform === "win32"
    ? execFileSync("cmd.exe", ["/d", "/c", command], { cwd: root, encoding: "utf8" })
    : git(root, "show", command.slice("git show ".length)), "local draft");
});

test("correction restores an edit over a CRLF base when Git now normalizes text", (t) => {
  const { root, state } = repository(t);
  const file = join(state, "notes.md");
  writeFileSync(file, "base\r\n");
  git(root, "add", ".");
  git(root, "commit", "-m", "store CRLF bytes");
  git(root, "config", "core.autocrlf", "true");
  writeFileSync(file, "edit\r\n");
  const pre = preflightCleanRoot(root, "M001", () => {});
  assert.ok(pre.stashPushed);
  assert.equal(readFileSync(file, "utf8"), "base\r\n");
  const messages: string[] = [];
  const result = postflightPopStash(root, "M001", pre.stashMarker, msg => messages.push(msg));
  assert.equal(result.needsManualRecovery, false);
  assert.equal(readFileSync(file, "utf8"), "edit\r\n");
  assert.doesNotMatch(messages.join("\n"), /git show/);
});

test("correction writes nothing when a split family already requires manual recovery", (t) => {
  const { root, state } = repository(t);
  const project = join(state, "PROJECT.md");
  writeFileSync(project, "local");
  writeFileSync(join(state, "local.db"), "base");
  git(root, "add", ".gsd/local.db");
  writeFileSync(join(state, "local.db-wal"), "wal");
  const pre = preflightCleanRoot(root, "M001", () => {});
  assert.ok(pre.stashPushed);
  const calls = observeGit(t);
  const result = postflightPopStash(root, "M001", pre.stashMarker, () => {});
  assert.ok(result.needsManualRecovery);
  assert.equal(calls.some(args => args.includes("restore")), false);
  assert.equal(readFileSync(project, "utf8"), "base\n");
  git(root, "stash", "apply", git(root, "rev-parse", "stash@{0}"));
  assert.equal(readFileSync(project, "utf8"), "local");
  assert.equal(readFileSync(join(state, "local.db-wal"), "utf8"), "wal");
});

test("correction counts skipped user databases and omits runtime databases", (t) => {
  const { root, state } = repository(t);
  writeFileSync(join(state, "notes.db"), "base");
  git(root, "add", ".");
  git(root, "commit", "-m", "track notes");
  const names = ["gsd.db", "unit-claims.db-wal", "notes.db", "other.db"];
  for (const name of names) writeFileSync(join(state, name), "local");
  const pre = preflightCleanRoot(root, "M001", () => {});
  assert.ok(pre.stashPushed);
  const id = git(root, "rev-parse", "stash@{0}");
  for (const name of ["gsd.db", "unit-claims.db", "other.db-journal"]) writeFileSync(join(state, name), "current");
  const messages: string[] = [];
  const result = postflightPopStash(root, "M001", pre.stashMarker, msg => messages.push(msg));
  assert.equal(result.needsManualRecovery, false);
  assert.equal(readFileSync(join(state, "notes.db"), "utf8"), "base");
  assert.equal(existsSync(join(state, "other.db")), false);
  const notices = messages.filter(msg => msg.includes("git show"));
  assert.equal(notices.length, 1);
  assert.match(notices[0], /2 files/);
  assert.match(notices[0], /(?:notes|other)\.db/);
  assert.ok(notices[0].includes(id));
  assert.equal(git(root, "show", notices[0].split("git show ")[1]), "local");
});

for (const tracked of [false, true]) {
  test("correction uses ordinary stash apply from a subfolder with " + (tracked ? "mixed files" : "untracked files"), (t) => {
    const { root } = repository(t);
    const app = join(root, "app");
    const note = join(app, ".gsd", "notes.md");
    mkdirSync(dirname(note), { recursive: true });
    if (tracked) {
      writeFileSync(note, "base");
      git(root, "add", ".");
      git(root, "commit", "-m", "track nested note");
      git(root, "config", "diff.relative", "true");
    }
    writeFileSync(note, "local");
    writeFileSync(join(root, "other.txt"), "outside");
    const pre = preflightCleanRoot(app, "M001", () => {});
    assert.ok(pre.stashPushed);
    assert.equal(existsSync(join(root, "other.txt")), false);
    const result = postflightPopStash(app, "M001", pre.stashMarker, () => {});
    assert.equal(result.resolution, "applied");
    assert.equal(readFileSync(join(root, "other.txt"), "utf8"), "outside");
    assert.equal(readFileSync(note, "utf8"), "local");
    assert.equal(git(root, "stash", "list"), "");
  });
}

test("correction escapes Git error text when a file disappears before hashing", (t) => {
  const { root, state } = repository(t);
  const path = join(state, "draft\u009b31m.md");
  writeFileSync(path, "local");
  const pre = preflightCleanRoot(root, "M001", () => {});
  assert.ok(pre.stashPushed);
  writeFileSync(path, "current");
  observeGit(t, undefined, () => rmSync(path));
  const messages: string[] = [];
  const result = postflightPopStash(root, "M001", pre.stashMarker, msg => messages.push(msg));
  assert.ok(result.needsManualRecovery);
  assert.match(messages.join(""), /draft\\u009b31m\.md/);
  assert.match(result.message, /\n/);
  assert.doesNotMatch(result.message.replace(/[\n\t]/g, ""), /[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/u);
  assert.match(git(root, "stash", "list"), /gsd-preflight-stash/);
});
