import assert from "node:assert/strict";
import { execFileSync, execSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { canonicalPath, isSamePath, nonPlainStatePath } from "../safe-path.ts";
import { readSessionStatus, sessionFilesReady } from "../session-status-io.ts";
import { assertWorktreeCreatable, isInsideWorktreesDir, removeWorktreeDetailed } from "../worktree-manager.ts";

function project(t: TestContext): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "gsd-state-path-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

for (const type of process.platform === "win32" ? ["junction", "dir"] as const : ["dir"] as const) {
  function link(t: TestContext, path: string): boolean {
    try {
      symlinkSync(join(path, "..", "absent"), path, type);
      return true;
    } catch (error) {
      if (process.platform !== "win32" || type !== "dir" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
      t.skip("directory symlinks require permission");
      return false;
    }
  }

  test(`worktree creation keeps a dangling ${type}`, (t) => {
    const base = project(t);
    mkdirSync(join(base, ".gsd-worktrees"));
    if (!link(t, join(base, ".gsd-worktrees", "M001"))) return;
    assert.throws(() => assertWorktreeCreatable(base, "M001"), /not the worktree folder/);
  });

  test(`a dangling ${type} keeps its identity but cannot contain a worktree path`, (t) => {
    const base = project(t);
    mkdirSync(join(base, ".gsd-worktrees"));
    const path = join(base, ".gsd-worktrees", "M001");
    if (!link(t, path)) return;
    assert.ok(isSamePath(path, path));
    assert.equal(isInsideWorktreesDir(base, join(path, "child")), false);
  });

  test(`worktree removal keeps a dangling ${type}`, (t) => {
    const base = project(t);
    execFileSync("git", ["init", "-q"], { cwd: base });
    mkdirSync(join(base, ".gsd-worktrees"));
    const path = join(base, ".gsd-worktrees", "M001");
    if (!link(t, path)) return;
    assert.equal(removeWorktreeDetailed(base, "M001", { deleteBranch: false }).status, "partial");
    assert.ok(lstatSync(path).isSymbolicLink());
  });

  for (const name of ["M001", "M001/sub/S01.status.json"]) {
    test(`parallel status refuses a dangling ${type} at ${name}`, (t) => {
      const base = project(t);
      const dir = join(base, ".gsd", "parallel");
      mkdirSync(name === "M001" ? dir : join(dir, "M001", "sub"), { recursive: true });
      if (!link(t, join(dir, name))) return;
      assert.equal(sessionFilesReady(base, "M001/sub/S01"), false);
    });
  }

  test(`state checks refuse a root below a dangling ${type}`, (t) => {
    const base = project(t);
    if (!link(t, join(base, "parent"))) return;
    const root = join(base, "parent", ".gsd");
    assert.ok(nonPlainStatePath(root, join(root, "M001-META.json")));
  });
}

const invalid = ["bad\nname"];
if (process.platform === "win32") invalid.push("NUL", "con.txt", "foo.", "foo ", "C:evil", "a:ads");
for (const name of invalid) {
  test(`check ${JSON.stringify(name)} below a missing directory`, (t) => {
    const root = project(t);
    const path = join(root, "missing", name, "file");
    assert.equal(nonPlainStatePath(root, path), path);
  });
}

test("plain missing state directories are allowed", (t) => {
  const root = project(t);
  assert.equal(nonPlainStatePath(root, join(root, "missing", "valid", "file")), undefined);
});

test("a project and its worktree can read linked external state", (t) => {
  const base = project(t);
  const repo = join(base, "repo");
  const tree = join(repo, ".gsd-worktrees", "M001");
  const state = join(base, "external");
  mkdirSync(tree, { recursive: true });
  mkdirSync(join(state, "parallel"), { recursive: true });
  writeFileSync(join(state, "parallel", "M001.status.json"), JSON.stringify({
    milestoneId: "M001", pid: 1, state: "running", currentUnit: null,
    completedUnits: 0, cost: 0, lastHeartbeat: 1, startedAt: 1, worktreePath: tree,
  }));
  for (const path of [repo, tree]) {
    symlinkSync(state, join(path, ".gsd"), "junction");
    assert.equal(readSessionStatus(path, "M001")?.state, "running");
    assert.equal(sessionFilesReady(path, "M001"), true);
    assert.ok(isSamePath(join(path, ".gsd"), state));
  }
  assert.ok(isInsideWorktreesDir(repo, join(state, "worktrees", "M002")));
});

test("Windows path comparisons retain missing drives", { skip: process.platform !== "win32" }, (t) => {
  const drive = ["Z:\\", "Y:\\", "X:\\"].find((path) => !existsSync(path));
  if (!drive) return t.skip("needs an unused drive");
  assert.equal(canonicalPath(join(drive, "missing")), join(drive, "missing"));
});

test("Windows path comparisons accept short names and other case", { skip: process.platform !== "win32" }, (t) => {
  const path = project(t);
  assert.ok(isSamePath(path.toUpperCase(), path));
  const short = execSync('for %I in ("%GSD_TEST_PATH%") do @echo %~sI', {
    encoding: "utf8", env: { ...process.env, GSD_TEST_PATH: path },
  }).trim();
  if (!short.includes("~")) return t.skip("short names disabled");
  assert.ok(isSamePath(path, short));
});
