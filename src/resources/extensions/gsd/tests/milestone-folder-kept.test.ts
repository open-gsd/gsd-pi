import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import test, { type TestContext } from "node:test";

import { cleanupMergedMilestoneWorktree } from "../auto-worktree-merge-cleanup.ts";
import { teardownAutoWorktree } from "../auto-worktree-teardown.ts";
import { GIT_NO_PROMPT_ENV } from "../git-constants.ts";
import { _setRemoveDirectoryTreeForTests, createWorktree, removeWorktreeDetailed } from "../worktree-manager.ts";
import { peekLogs } from "../workflow-logger.ts";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" }).trim();
}

function setEnv(t: TestContext, values: Record<string, string>) {
  for (const [key, value] of Object.entries(values)) {
    const saved = process.env[key];
    t.after(() => {
      if (saved === undefined) delete process.env[key];
      else process.env[key] = saved;
    });
    process.env[key] = value;
  }
}

function project(t: TestContext, layout = "ordinary") {
  const cwd = process.cwd();
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "gsd-folder-")));
  t.after(() => {
    process.chdir(cwd);
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const separate = layout === "separate" ? ["--separate-git-dir", join(root, "metadata")] : [];
  git(root, "init", "-b", "main", ...separate, "repo");
  const repo = join(root, "repo");
  writeFileSync(join(repo, ".gitignore"), "ignored\n.gsd-worktrees/\n.gsd/\n");
  writeFileSync(join(repo, "tracked"), "initial");
  git(repo, "add", ".");
  git(repo, "-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-m", "init");
  const base = layout === "linked" ? join(root, "linked") : repo;
  if (base !== repo) git(repo, "worktree", "add", "-b", "integration", base);
  const wt = join(base, ".gsd-worktrees", "M001");
  const branch = "milestone/M001";
  git(base, "worktree", "add", "-b", branch, wt);
  process.chdir(base); // Teardown checks the caller's working directory for a local gsd.db.
  const marker = join(wt, ".git");
  const record = resolve(wt, readFileSync(marker, "utf8").trimEnd().slice("gitdir: ".length));
  const finish = () => cleanupMergedMilestoneWorktree({
    projectRoot: base, previousCwd: base, milestoneId: "M001", milestoneBranch: branch,
  });
  return { root, base, wt, marker, record, finish, branch };
}

function savedFolder(base: string): string {
  const quarantine = join(base, ".gsd", "quarantine", "worktrees");
  const entries = readdirSync(quarantine);
  assert.equal(entries.length, 1);
  return join(quarantine, entries[0]!);
}

for (const kind of ["missing", "damaged", "gone", "foreign"]) {
  for (const file of ["tracked", "untracked", "ignored"]) {
    test(`merge cleanup keeps ${file} work with a ${kind} Git reference`, (t) => {
      const { root, base, wt, marker, record, finish } = project(t);
      writeFileSync(join(wt, file), "my work");
      if (kind === "gone") rmSync(record, { recursive: true, force: true });
      else rmSync(marker);
      if (kind === "damaged") writeFileSync(marker, "broken\n");
      if (kind === "foreign") {
        git(root, "clone", base, "other");
        writeFileSync(marker, `gitdir: ${join(root, "other", ".git")}\n`);
      }

      const originalMarker = existsSync(marker) ? readFileSync(marker) : null;
      assert.ok(finish().worktreeRemoved);
      const saved = savedFolder(base);
      assert.equal(readFileSync(join(saved, file), "utf8"), "my work");
      if (originalMarker) assert.deepEqual(readFileSync(join(saved, ".git")), originalMarker);
      assert.ok(peekLogs().some(entry => entry.message.includes(saved) && entry.message.includes("Kept worktree folder")
        && entry.message.includes("Do not run Git in the kept folder")));
    });
  }
}

for (const layout of ["ordinary", "linked", "separate", "relative"]) {
  test(`merge cleanup removes a healthy checkout with ${layout} Git layout`, (t) => {
    const { wt, marker, record, finish } = project(t, layout);
    if (layout === "relative") {
      rmSync(marker);
      writeFileSync(marker, `gitdir: ${relative(wt, record).replaceAll("\\", "/")}\n`);
      writeFileSync(join(record, "gitdir"), relative(record, marker).replaceAll("\\", "/") + "\n");
    }
    assert.ok(finish().worktreeRemoved);
    assert.ok(!existsSync(wt));
  });
}

test("teardown keeps the second folder when removal exposes a legacy path", (t) => {
  const { base, wt } = project(t);
  const legacy = join(base, ".gsd", "worktrees", "M001");
  mkdirSync(legacy, { recursive: true });
  writeFileSync(join(legacy, "notes"), "my work");
  teardownAutoWorktree(base, "M001");
  assert.ok(!existsSync(wt));
  assert.equal(readFileSync(join(legacy, "notes"), "utf8"), "my work");
});

test("teardown removes a dead pointer with only runtime files", (t) => {
  const { base, wt, record } = project(t);
  rmSync(record, { recursive: true, force: true });
  rmSync(join(wt, ".gitignore"));
  rmSync(join(wt, "tracked"));
  mkdirSync(join(wt, ".bg-shell"));
  teardownAutoWorktree(base, "M001");
  assert.ok(!existsSync(wt));
  assert.ok(!existsSync(join(base, ".gsd", "quarantine")));
});

test("teardown keeps an ignored file when another checkout's record is used", (t) => {
  const { root, base, wt, marker } = project(t);
  const other = join(root, "other");
  git(base, "worktree", "add", "-b", "other", other);
  rmSync(marker);
  writeFileSync(marker, readFileSync(join(other, ".git")));
  writeFileSync(join(wt, "ignored"), "my work");
  teardownAutoWorktree(base, "M001");
  assert.equal(readFileSync(join(savedFolder(base), "ignored"), "utf8"), "my work");
  assert.equal(git(other, "branch", "--show-current"), "other");
});

for (const shadow of ["unverified", "blocked", "dirty", "absent"]) {
  test(`external checkout with ${shadow} local folder deletes the branch only when both are gone`, (t) => {
    const { root, base, wt, branch } = project(t);
    const state = join(root, "state");
    setEnv(t, { GSD_STATE_DIR: state, GSD_PROJECT_ID: "project" });
    const container = join(state, "projects", "project", "worktrees");
    mkdirSync(container, { recursive: true });
    const external = join(container, "M001");
    git(wt, "-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "--allow-empty", "-m", "unmerged");
    const tip = git(wt, "rev-parse", "HEAD");
    git(base, "worktree", "move", wt, external);
    if (shadow === "dirty") git(base, "worktree", "add", "--detach", wt);
    if (shadow !== "absent") {
      mkdirSync(wt, { recursive: true });
      writeFileSync(join(wt, "notes"), "my work");
    }
    if (shadow === "blocked") {
      mkdirSync(join(base, ".gsd"), { recursive: true });
      writeFileSync(join(base, ".gsd", "quarantine"), "occupied");
    }
    teardownAutoWorktree(base, "M001");
    assert.ok(!existsSync(external));
    if (shadow === "absent") return assert.equal(git(base, "branch", "--list", branch), "");
    assert.equal(git(base, "rev-parse", branch), tip);
    assert.equal(readFileSync(join(shadow === "blocked" ? wt : savedFolder(base), "notes"), "utf8"), "my work");
  });
}

test("inherited Git paths cannot hide a tracked change from quarantine", (t) => {
  const { base, wt, finish } = project(t);
  writeFileSync(join(wt, "tracked"), "my work");
  setEnv(t, {
    GIT_DIR: join(base, ".git"), GIT_COMMON_DIR: join(base, ".git"),
    GIT_WORK_TREE: base, GIT_INDEX_FILE: join(base, ".git", "index"),
  });
  assert.ok(finish().worktreeRemoved);
  assert.equal(readFileSync(join(savedFolder(base), "tracked"), "utf8"), "my work");
});

test("a failed quarantine keeps the folder and branch without blocking merge cleanup", (t) => {
  const { base, wt, marker, finish, branch } = project(t);
  rmSync(marker);
  mkdirSync(join(base, ".gsd"), { recursive: true });
  writeFileSync(join(base, ".gsd", "quarantine"), "occupied");
  writeFileSync(join(wt, "tracked"), "my work");
  assert.equal(finish().branchDeleteAttempted, false);
  assert.equal(readFileSync(join(wt, "tracked"), "utf8"), "my work");
  assert.ok(git(base, "branch", "--list", branch));
  assert.ok(peekLogs().some(entry => entry.message.includes(wt) && entry.message.includes("stays where it is")
    && entry.message.includes("close programs that use it")));
});

test("merge cleanup retries an ignored file after Windows releases it", { skip: process.platform !== "win32" }, async (t) => {
  const { base, wt, finish, record } = project(t);
  const held = join(wt, "ignored");
  writeFileSync(held, "cache");
  const lock = spawn("powershell.exe", ["-NoProfile", "-Command",
    "$ErrorActionPreference='Stop'; $f=[IO.File]::Open($env:HELD,'Open','Read','None'); " +
    "[Console]::WriteLine('ready'); [Console]::ReadLine() | Out-Null; $f.Close()",
  ], { windowsHide: true, env: { ...process.env, HELD: held } });
  const closed = once(lock, "close");
  t.after(() => { lock.stdin.end(); });
  const ready = await Promise.race([once(lock.stdout, "data").then(() => true), closed.then(() => false)]);
  assert.ok(ready, "file lock acquired");
  finish();
  lock.stdin.end("\n");
  await closed;
  assert.ok(existsSync(held) && !existsSync(record));
  teardownAutoWorktree(base, "M001");
  assert.ok(!existsSync(wt));
  assert.ok(!existsSync(join(base, ".gsd", "quarantine")));
});

for (const spelling of ["ordinary", "junction", "case", "hard links", "read-only", "added file"]) {
  const addedFile = spelling === "added file";
  const title = addedFile ? "a file added after a failed delete survives both retries" : `direct retry frees a clean folder for restart (${spelling})`;
  test(title, { skip: spelling === "case" && process.platform !== "win32" }, (t) => {
    const { base, wt, branch, root } = project(t);
    mkdirSync(join(base, ".gsd"));
    const opened = spelling === "junction" ? join(root, "alias") : spelling === "case" ? base.toLowerCase().replaceAll("\\", "/") : base;
    if (spelling === "junction") symlinkSync(base, opened, "junction");
    const ignored = join(wt, "ignored");
    if (spelling === "hard links" || spelling === "read-only") {
      mkdirSync(ignored);
      writeFileSync(join(ignored, "cache"), "cache");
      if (spelling === "hard links") linkSync(join(ignored, "cache"), join(ignored, "copy"));
      else chmodSync(join(ignored, "cache"), 0o444);
    }
    git(base, "worktree", "lock", wt);
    let attempted = false;
    _setRemoveDirectoryTreeForTests(() => {
      attempted = true;
      _setRemoveDirectoryTreeForTests(null);
      // Deleting one name or clearing read-only changes ctime even when the contents survive.
      if (spelling === "hard links") rmSync(join(ignored, "copy"));
      if (spelling === "read-only") chmodSync(join(ignored, "cache"), 0o644);
      if (addedFile) writeFileSync(join(wt, "ignored"), "my work");
      throw new Error("busy");
    });
    t.after(() => _setRemoveDirectoryTreeForTests(null));
    teardownAutoWorktree(opened, "M001", { preserveBranch: true });
    assert.ok(attempted);
    if (addedFile) {
      assert.equal(readFileSync(join(wt, "ignored"), "utf8"), "my work");
      teardownAutoWorktree(base, "M001");
      assert.equal(readFileSync(join(savedFolder(base), "ignored"), "utf8"), "my work");
    } else {
      assert.ok(!existsSync(wt));
      const restarted = createWorktree(opened, "M001", { branch, reuseExistingBranch: true });
      assert.equal(readFileSync(join(restarted.path, "tracked"), "utf8"), "initial");
      assert.ok(!existsSync(join(base, ".gsd", "quarantine")));
    }
  });
}

test("a hard-linked marker keeps ignored work and the unmerged milestone branch", (t) => {
  const { base, wt, marker, branch, root } = project(t);
  const other = join(root, "other");
  git(base, "worktree", "add", "-b", "other", other);
  writeFileSync(join(wt, "branch-work"), "committed");
  git(wt, "add", "branch-work");
  git(wt, "-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-m", "unmerged");
  const tip = git(wt, "rev-parse", "HEAD");
  rmSync(marker);
  rmSync(join(wt, "branch-work"));
  linkSync(join(other, ".git"), marker);
  writeFileSync(join(wt, "ignored"), "my work");
  removeWorktreeDetailed(base, "M001", { branch });
  assert.equal(readFileSync(join(savedFolder(base), "ignored"), "utf8"), "my work");
  assert.equal(git(base, "rev-parse", branch), tip);
  assert.equal(git(other, "branch", "--show-current"), "other");
});

for (const target of ["project", "subfolder", "foreign", "missing", "foreign with user file"]) {
  test(`cleanup of a .gsd link to ${target} state`, (t) => {
    const { base, wt, root, branch } = project(t);
    git(base, "worktree", "remove", wt);
    const state = target === "project" ? join(base, ".gsd") : join(root, "state");
    const projectPath = target === "subfolder" ? join(base, "app") : base;
    if (target !== "missing") {
      mkdirSync(join(state, "nested"), { recursive: true });
      writeFileSync(join(state, "nested", "notes"), "my state");
    }
    if (target === "subfolder") {
      mkdirSync(projectPath);
      symlinkSync(state, join(projectPath, ".gsd"), "junction");
    }
    mkdirSync(wt);
    symlinkSync(state, join(wt, ".gsd"), "junction");
    if (target === "foreign with user file") {
      writeFileSync(join(wt, "notes"), "my work");
      teardownAutoWorktree(base, "M001");
      const saved = savedFolder(base);
      assert.equal(readFileSync(join(saved, "notes"), "utf8"), "my work");
      assert.equal(realpathSync.native(join(saved, ".gsd")), state);
    } else {
      const restarted = createWorktree(projectPath, "M001", { branch, reuseExistingBranch: true });
      assert.ok(existsSync(join(restarted.path, "tracked")));
      assert.ok(!readdirSync(wt).includes(".gsd"));
    }
    if (target === "missing") return assert.ok(!existsSync(state));
    assert.deepEqual(readdirSync(state), ["nested"]);
    assert.deepEqual(readdirSync(join(state, "nested")), ["notes"]);
    assert.equal(readFileSync(join(state, "nested", "notes"), "utf8"), "my state");
  });
}

test("a local checkout removed through a Windows share is the same checkout", { skip: process.platform !== "win32" }, (t) => {
  const { base, wt, branch, root } = project(t);
  const share = "\\\\localhost\\" + base[0] + "$" + base.slice(2);
  if (!existsSync(share)) return t.skip("local admin share unavailable");
  const config = join(root, "config");
  git(base, "config", "--file", config, "safe.directory", share.replaceAll("\\", "/"));
  git(base, "config", "--file", config, "--add", "safe.directory", join(share, ".gsd-worktrees", "M001").replaceAll("\\", "/"));
  setEnv(t, { GIT_CONFIG_GLOBAL: config });
  const previous = GIT_NO_PROMPT_ENV.GIT_CONFIG_GLOBAL;
  t.after(() => {
    if (previous === undefined) delete GIT_NO_PROMPT_ENV.GIT_CONFIG_GLOBAL;
    else GIT_NO_PROMPT_ENV.GIT_CONFIG_GLOBAL = previous;
  });
  GIT_NO_PROMPT_ENV.GIT_CONFIG_GLOBAL = config;
  assert.equal(removeWorktreeDetailed(share, "M001", { branch }).status, "removed");
  assert.ok(!existsSync(wt));
  assert.ok(!existsSync(join(base, ".gsd", "quarantine")));
  assert.equal(git(base, "branch", "--list", branch), "");
});

for (const entry of ["notes", "link", "manifest", "history"]) {
  test("teardown checks runtime leftovers after a dead pointer: " + entry, (t) => {
    const { base, wt, record } = project(t);
    rmSync(record, { recursive: true, force: true });
    rmSync(join(wt, ".gitignore"));
    rmSync(join(wt, "tracked"));
    const folder = join(wt, ".bg-shell");
    mkdirSync(folder);
    const manifest = join(folder, "manifest.json");
    if (entry === "link") symlinkSync(base, manifest, "junction");
    else writeFileSync(manifest, "[]\n");
    if (entry === "notes") writeFileSync(join(folder, "notes"), "my work");
    if (entry === "history") {
      mkdirSync(join(wt, ".gsd"));
      writeFileSync(join(wt, ".gsd", "doctor-history.jsonl"), "my notes");
    }
    teardownAutoWorktree(base, "M001");
    assert.ok(!existsSync(wt));
    if (entry === "manifest") return assert.ok(!existsSync(join(base, ".gsd", "quarantine")));
    const saved = savedFolder(base);
    if (entry === "history") return assert.equal(readFileSync(join(saved, ".gsd", "doctor-history.jsonl"), "utf8"), "my notes");
    const kept = join(saved, ".bg-shell");
    if (entry === "notes") assert.equal(readFileSync(join(kept, "notes"), "utf8"), "my work");
    else assert.equal(realpathSync.native(join(kept, "manifest.json")), base);
  });
}
