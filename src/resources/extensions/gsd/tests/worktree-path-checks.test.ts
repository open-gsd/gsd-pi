// gsd-pi — Behavior test: creating and removing a worktree touches only that
// worktree. Folders beside it, the other worktrees and the Git folder keep
// every byte when a name or a path is refused.
//
// Every repository lies several folders deep in its own temporary folder, and
// each name is resolved before it is used, so no call can leave that folder.

import assert from "node:assert/strict";
import { execFileSync, execSync } from "node:child_process";
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync,
  renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { test, type TestContext } from "node:test";

import { closeDatabase, getMilestoneSlices, insertMilestone, insertSlice, openDatabase } from "../gsd-db.ts";
import {
  _createSliceWorktreeForTest,
  resetSliceOrchestrator,
  restoreSliceState,
  startSliceParallel,
} from "../slice-parallel-orchestrator.ts";
import {
  createWorktree,
  isInsideWorktreesDir,
  removeWorktree,
  removeWorktreeDetailed,
} from "../worktree-manager.ts";

const CAGE_PREFIX = "gsd-worktree-cage-";
const WORKING_NAMES = [
  "M001", "M001-abc123", "M001-S01", "S01-replan", "S-BASE", "feature_1", "parallel-research", "_milestone",
];

interface Fixture {
  cage: string;
  base: string;
  container: string;
  beside: string;
}

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"], encoding: "utf-8" }).trim();
}

function removeCage(cage: string): void {
  const real = realpathSync.native(cage);
  assert.equal(dirname(real), realpathSync.native(tmpdir()), "the cage lies directly in the temporary folder");
  assert.ok(basename(real).startsWith(CAGE_PREFIX), "the cage is a folder of this test");
  rmSync(real, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

/** A project with two worktrees, and a folder with content beside the project. */
function makeFixture(t: TestContext): Fixture {
  const cage = realpathSync.native(mkdtempSync(join(tmpdir(), CAGE_PREFIX)));
  t.after(() => {
    resetSliceOrchestrator();
    closeDatabase();
    removeCage(cage);
  });
  const parent = join(cage, "d1", "d2", "d3", "d4", "d5");
  const base = join(parent, "project");
  const beside = join(parent, "beside");
  for (const dir of [beside, join(base, "beside"), join(base, ".gsd")]) {
    mkdirSync(join(dir, "nested"), { recursive: true });
    writeFileSync(join(dir, "nested", "keep.txt"), "keep\n");
  }
  git(base, ["init", "-b", "main"]);
  git(base, ["config", "user.name", "Test"]);
  git(base, ["config", "user.email", "test@example.invalid"]);
  git(base, ["config", "commit.gpgsign", "false"]);
  writeFileSync(join(base, ".gitignore"), ".gsd/\n.gsd-worktrees/\nbeside/\n");
  git(base, ["add", ".gitignore"]);
  git(base, ["commit", "-m", "init"]);
  createWorktree(base, "M001", { branch: "milestone/M001" });
  createWorktree(base, "M002", { branch: "milestone/M002" });
  return { cage, base, container: join(base, ".gsd-worktrees"), beside };
}

/** Points the worktree at `path` to another record. Git hides the pointer file on Windows, so it is written anew. */
function writePointer(path: string, record: string): void {
  rmSync(join(path, ".git"));
  writeFileSync(join(path, ".git"), `gitdir: ${record}\n`);
}

/** Every file, folder and link below `root`, with the bytes of each file. */
function snapshot(root: string): Map<string, string> {
  const found = new Map<string, string>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const path = join(dir, entry);
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) found.set(path, `link ${readlinkSync(path)}`);
      else if (stat.isDirectory()) {
        found.set(path, "folder");
        walk(path);
      } else found.set(path, readFileSync(path, "base64"));
    }
  };
  walk(root);
  return found;
}

/** The Windows short spelling of `path`, or null when the drive has none. */
function shortSpelling(path: string): string | null {
  const short = execSync(`for %I in ("${path}") do @echo %~sI`, { encoding: "utf-8" }).trim();
  return short.includes("~") && realpathSync.native(short) === path ? short : null;
}

/** The worktrees and the folders beside them; `.gsd` and `.git` change in normal use. */
function snapshotAround(fixture: Fixture): Map<string, string>[] {
  return [fixture.beside, join(fixture.base, "beside"), fixture.container].map(snapshot);
}

/** Fails before the call when the name could lead out of the cage. */
function assertStaysInCage(fixture: Fixture, name: string): void {
  for (const root of [fixture.container, join(fixture.base, ".gsd", "worktrees"), join(fixture.base, ".git", "worktrees")]) {
    const target = resolve(root, `./${name.replaceAll("\\", "/")}`);
    assert.ok(target.startsWith(fixture.cage + sep), `${name} stays in the cage`);
  }
}

function assertRefused(fixture: Fixture, name: string, call: () => unknown): void {
  assertStaysInCage(fixture, name);
  const before = snapshot(fixture.cage);
  assert.throws(call, (error: Error) => error.message.includes(`"${name}"`), `${JSON.stringify(name)} is refused by name`);
  assert.deepEqual(snapshot(fixture.cage), before, `every byte is kept for ${JSON.stringify(name)}`);
}

// ─── Remove ─────────────────────────────────────────────────────────────────

for (const separator of ["/", "\\"]) {
  test(`removal refuses a worktree name with the separator ${separator}`, (t) => {
    const fixture = makeFixture(t);
    for (const parts of [
      ["..", "..", "beside"], ["..", "beside"], ["M001", "..", "M002"], ["M001", ".."], ["M001", ""], ["", "M001"],
    ]) {
      const name = parts.join(separator);
      assertRefused(fixture, name, () => removeWorktree(fixture.base, name, { deleteBranch: false }));
      assertRefused(fixture, name, () => removeWorktree(fixture.base, name, { branch: "milestone/M001" }));
    }
  });
}

test("removal refuses a name that stands for the container and keeps every worktree in it", (t) => {
  const fixture = makeFixture(t);
  for (const name of [".", "..", ""]) {
    assertRefused(fixture, name, () => removeWorktree(fixture.base, name));
    assertRefused(fixture, name, () => removeWorktree(fixture.base, name, { branch: `milestone/${name}` }));
  }
});

test("the container is not inside itself", (t) => {
  const { base, container } = makeFixture(t);
  assert.equal(isInsideWorktreesDir(base, container), false);
  assert.equal(isInsideWorktreesDir(base, join(base, ".gsd", "worktrees")), false);
  assert.equal(isInsideWorktreesDir(base, join(container, "M001")), true);
});

test("removal keeps the folders a link in the container leads to", (t) => {
  const fixture = makeFixture(t);
  mkdirSync(join(fixture.beside, "tool", ".git"), { recursive: true });
  writeFileSync(join(fixture.beside, "tool", ".git", "HEAD"), "ref: refs/heads/main\n");
  const repository = join(fixture.beside, "repository");
  mkdirSync(repository);
  git(repository, ["init", "-b", "main"]);
  writeFileSync(join(repository, ".gitmodules"), '[submodule "part"]\n\tpath = part\n\turl = ./part\n');
  git(repository, ["update-index", "--add", "--cacheinfo", `160000,${git(fixture.base, ["rev-parse", "HEAD"])},part`]);
  assert.match(git(repository, ["submodule", "status"]), /^-/, "the submodule is not checked out");
  symlinkSync(join(fixture.container, "M002"), join(fixture.container, "to-worktree"), "junction");
  symlinkSync(fixture.beside, join(fixture.container, "to-beside"), "junction");
  symlinkSync(repository, join(fixture.container, "to-repository"), "junction");

  for (const name of ["to-worktree", "to-beside", "to-repository"]) {
    const before = snapshot(fixture.cage);
    const result = removeWorktreeDetailed(fixture.base, name);
    assert.equal(result.status, "partial", "the folder is reported as left in place");
    assert.equal("cleanupCommand" in result, false, "no command to delete it is offered");
    assert.deepEqual(snapshot(fixture.cage), before);
  }
});

test(
  "removal keeps a worktree whose Windows short name was given",
  { skip: process.platform === "win32" ? false : "short names exist only on Windows" },
  (t) => {
    const { base } = makeFixture(t);
    const { path } = createWorktree(base, "a-long-worktree-name");
    const short = shortSpelling(path);
    if (!short) return t.skip("this drive has no short names");

    assert.equal(removeWorktreeDetailed(base, basename(short)).status, "partial");
    assert.equal(existsSync(join(path, ".gitignore")), true);
  },
);

test(
  "a project path in its Windows short spelling keeps a live worktree and removes the one the process is in",
  { skip: process.platform === "win32" ? false : "short names exist only on Windows" },
  (t) => {
    const { base, container } = makeFixture(t);
    const short = shortSpelling(base);
    if (!short) return t.skip("this drive has no short names");
    writeFileSync(join(container, "M001", "work.txt"), "work\n");
    const kept = snapshot(join(container, "M001"));
    assert.throws(() => createWorktree(short, "M001", { branch: "milestone/M001" }), /already exists/);
    assert.deepEqual(snapshot(join(container, "M001")), kept);

    const start = process.cwd();
    t.after(() => process.chdir(start));
    process.chdir(join(short, ".gsd-worktrees", "M002"));
    assert.equal(removeWorktreeDetailed(short, "M002", { branch: "milestone/M002" }).status, "removed");
    assert.equal(existsSync(join(container, "M002")), false);
    assert.equal(realpathSync.native(process.cwd()), base);
    process.chdir(start);
  },
);

test("removal works for an older worktree below a linked .gsd folder", (t) => {
  const { cage, base } = makeFixture(t);
  const state = join(cage, "state");
  renameSync(join(base, ".gsd"), state);
  symlinkSync(state, join(base, ".gsd"), "junction");
  for (const name of ["M004", "M005"]) {
    git(base, ["worktree", "add", "-b", `milestone/${name}`, join(base, ".gsd", "worktrees", name)]);
  }

  assert.equal(removeWorktreeDetailed(base, "M004", { branch: "milestone/M004" }).status, "removed");

  assert.equal(existsSync(join(state, "worktrees", "M004")), false);
  assert.equal(existsSync(join(state, "worktrees", "M005", ".gitignore")), true);
  assert.equal(existsSync(join(state, "nested", "keep.txt")), true);
});

test("removal keeps another worktree that has the branch checked out", (t) => {
  const { base, container, beside } = makeFixture(t);
  git(join(container, "M002"), ["checkout", "-b", "worktree/other"]);
  const checkout = join(beside, "checkout");
  git(base, ["worktree", "add", "-b", "worktree/another", checkout]);
  const before = [snapshot(join(container, "M002")), snapshot(checkout)];

  removeWorktree(base, "other");
  removeWorktree(base, "another");

  assert.deepEqual([snapshot(join(container, "M002")), snapshot(checkout)], before);
  assert.match(git(base, ["worktree", "list"]), /checkout[^]*M002|M002[^]*checkout/);
});

test("removal keeps the Git record of a worktree elsewhere with the same folder name", (t) => {
  const { base, container, beside } = makeFixture(t);
  const elsewhere = join(beside, "M003");
  git(base, ["worktree", "add", "-b", "elsewhere", elsewhere]);
  const own = createWorktree(base, "M003", { branch: "milestone/M003" });
  // Git refuses to remove a locked worktree, so the directory fallback runs.
  git(base, ["worktree", "lock", own.path]);
  const record = join(base, ".git", "worktrees", "M003");
  assert.equal(realpathSync.native(dirname(readFileSync(join(record, "gitdir"), "utf-8").trim())), elsewhere);
  const before = [snapshot(record), snapshot(elsewhere)];

  removeWorktree(base, "M003", { branch: "milestone/M003", deleteBranch: false });

  assert.equal(existsSync(own.path), false, "the worktree itself is removed");
  assert.deepEqual([snapshot(record), snapshot(elsewhere)], before);
  assert.equal(existsSync(join(container, "M001")), true);
});

test("removal keeps a Git record that is a link", (t) => {
  const { base, beside } = makeFixture(t);
  const own = createWorktree(base, "M003");
  git(base, ["worktree", "lock", own.path]);
  const record = join(base, ".git", "worktrees", "M003");
  const target = join(beside, "record");
  renameSync(record, target);
  symlinkSync(target, record, "junction");
  // Without its pointer file the worktree is damaged, so the directory fallback runs.
  rmSync(join(own.path, ".git"));
  const before = snapshot(target);

  removeWorktree(base, "M003", { deleteBranch: false });

  assert.equal(existsSync(own.path), false, "the worktree itself is removed");
  assert.equal(lstatSync(record).isSymbolicLink(), true);
  assert.deepEqual(snapshot(target), before);
});

test("removal works for every name in use today and keeps the other worktrees", (t) => {
  const { base, container } = makeFixture(t);
  const kept = snapshot(join(container, "M002"));
  for (const name of WORKING_NAMES) {
    const path = name === "M001" ? join(container, name) : createWorktree(base, name).path;
    assert.equal(existsSync(path), true, `${name} is created`);
    assert.equal(removeWorktreeDetailed(base, name).status, "removed", name);
    assert.equal(existsSync(path), false, `${name} is removed`);
  }
  assert.deepEqual(snapshot(join(container, "M002")), kept);
});

test("removal works for a worktree that Git created with a dot and a space in its name", (t) => {
  const { base, container } = makeFixture(t);
  const path = join(container, "release 1.2");
  git(base, ["worktree", "add", "-b", "release", path]);

  assert.equal(removeWorktreeDetailed(base, "release 1.2", { branch: "release" }).status, "removed");
  assert.equal(existsSync(path), false);
  assert.equal(git(base, ["branch", "--list", "release"]), "");
});

test("removal works for a damaged worktree", (t) => {
  const { base, container } = makeFixture(t);
  const damage: Record<string, (path: string, record: string) => void> = {
    "no-pointer": (path) => rmSync(join(path, ".git")),
    "wrong-pointer": (path) => writePointer(path, "nowhere"),
    "no-gitdir": (_path, record) => rmSync(join(record, "gitdir")),
    "no-head": (_path, record) => rmSync(join(record, "HEAD")),
    "no-record": (_path, record) => rmSync(record, { recursive: true }),
  };
  for (const [name, apply] of Object.entries(damage)) {
    const { path } = createWorktree(base, name);
    const record = join(base, ".git", "worktrees", name);
    assert.equal(dirname(realpathSync.native(record)), join(base, ".git", "worktrees"));
    apply(path, record);

    assert.equal(removeWorktreeDetailed(base, name).status, "removed", name);
    assert.equal(existsSync(path), false, name);
    assert.doesNotMatch(git(base, ["worktree", "list"]), new RegExp(name));
  }
  assert.equal(existsSync(join(container, "M001", ".git")), true);
  assert.equal(existsSync(join(container, "M002", ".git")), true);
});

// ─── Create ─────────────────────────────────────────────────────────────────

test("creation refuses a link in place of the worktree folder and keeps it", (t) => {
  const fixture = makeFixture(t);
  symlinkSync(fixture.beside, join(fixture.container, "M003"), "junction");
  assertRefused(fixture, "M003", () => createWorktree(fixture.base, "M003"));
});

test("creation checks both containers before it cleans one of them", (t) => {
  const fixture = makeFixture(t);
  const legacy = join(fixture.base, ".gsd", "worktrees", "M003");
  mkdirSync(legacy, { recursive: true });
  writeFileSync(join(legacy, "keep.txt"), "keep\n");
  symlinkSync(fixture.beside, join(fixture.container, "M003"), "junction");
  assertRefused(fixture, "M003", () => createWorktree(fixture.base, "M003"));
});

test(
  "creation refuses a device name on Windows",
  { skip: process.platform === "win32" ? false : "device names are a Windows rule" },
  (t) => {
    const fixture = makeFixture(t);
    for (const name of ["NUL", "com1"]) {
      assertRefused(fixture, name, () => createWorktree(fixture.base, name));
    }
  },
);

// ─── Slice worktrees ────────────────────────────────────────────────────────

for (const separator of ["/", "\\"]) {
  test(`a slice id with the separator ${separator} is refused before the clean-up`, (t) => {
    const fixture = makeFixture(t);
    for (const parts of [["", "..", "..", "..", "beside"], ["", "..", "M002", "nested"], ["", ".."]]) {
      mkdirSync(join(fixture.container, "M002", "nested"), { recursive: true });
      const sliceId = parts.join(separator);
      assertRefused(fixture, `M001-${sliceId}`, () => _createSliceWorktreeForTest(fixture.base, "M001", sliceId));
    }
    const milestoneId = ["..", "..", "beside", "nested", "..", "x"].join(separator);
    mkdirSync(join(fixture.beside, "x-S01"));
    assertRefused(fixture, `${milestoneId}-S01`, () => _createSliceWorktreeForTest(fixture.base, milestoneId, "S01"));
  });
}

test("a slice id that cannot name a new worktree keeps the folder that has the name", (t) => {
  const fixture = makeFixture(t);
  mkdirSync(join(fixture.container, "M001-S 01"));
  writeFileSync(join(fixture.container, "M001-S 01", "keep.txt"), "keep\n");
  assertRefused(fixture, "M001-S 01", () => _createSliceWorktreeForTest(fixture.base, "M001", "S 01"));
});

test("a link in place of a slice worktree is refused and kept", (t) => {
  const fixture = makeFixture(t);
  symlinkSync(fixture.beside, join(fixture.container, "M001-S01"), "junction");
  assertRefused(fixture, "M001-S01", () => _createSliceWorktreeForTest(fixture.base, "M001", "S01"));
});

test("a damaged slice worktree is replaced and the others are kept", (t) => {
  const { base, container } = makeFixture(t);
  const wtPath = _createSliceWorktreeForTest(base, "M001", "S01");
  rmSync(join(wtPath, ".git"));
  writeFileSync(join(wtPath, "leftover.txt"), "leftover\n");
  const kept = snapshot(join(container, "M002"));

  assert.equal(_createSliceWorktreeForTest(base, "M001", "S01"), wtPath);

  assert.equal(existsSync(join(wtPath, "leftover.txt")), false);
  assert.equal(git(wtPath, ["branch", "--show-current"]), "slice/M001/S01");
  assert.deepEqual(snapshot(join(container, "M002")), kept);
});

test("a slice worktree whose pointer names the record folder itself is replaced", (t) => {
  const { base } = makeFixture(t);
  const wtPath = _createSliceWorktreeForTest(base, "M001", "S01");
  writePointer(wtPath, join(base, ".git", "worktrees"));

  _createSliceWorktreeForTest(base, "M001", "S01");

  assert.equal(git(wtPath, ["branch", "--show-current"]), "slice/M001/S01");
});

test("a live slice worktree is kept when the project path is spelled another way", (t) => {
  const { cage, base } = makeFixture(t);
  const wtPath = _createSliceWorktreeForTest(base, "M001", "S01");
  writeFileSync(join(wtPath, "work.txt"), "work\n");
  const alias = join(cage, "alias");
  symlinkSync(base, alias, "junction");
  const spellings = process.platform === "win32" ? [alias, base.toUpperCase(), base.replaceAll("\\", "/")] : [alias];

  for (const spelling of spellings) {
    _createSliceWorktreeForTest(spelling, "M001", "S01");
    assert.equal(readFileSync(join(wtPath, "work.txt"), "utf-8"), "work\n", spelling);
  }
});

// ─── Projects with an unusual stored id ─────────────────────────────────────

test("a project with an unusual stored slice id opens, and only that slice is refused", async (t) => {
  const fixture = makeFixture(t);
  const dbPath = join(fixture.base, ".gsd", "gsd.db");
  const sliceId = "/../../../beside";
  assertStaysInCage(fixture, `M001-${sliceId}`);
  openDatabase(dbPath);
  insertMilestone({ id: "M001", title: "First", status: "active" });
  insertSlice({ id: sliceId, milestoneId: "M001", title: "Old", status: "pending" });
  closeDatabase();

  assert.equal(openDatabase(dbPath), true);
  const slices = getMilestoneSlices("M001");
  assert.deepEqual(slices.map((slice) => slice.id), [sliceId]);

  const kept = snapshotAround(fixture);
  const result = await startSliceParallel(fixture.base, "M001", slices);

  assert.deepEqual(result.started, []);
  assert.equal(result.errors.length, 1);
  assert.equal(result.errors[0]!.sid, sliceId);
  assert.ok(result.errors[0]!.error.includes(`"M001-${sliceId}"`), result.errors[0]!.error);
  assert.deepEqual(snapshotAround(fixture), kept);
});

test("a saved worker with an unusual id is dropped and every folder is kept", (t) => {
  const fixture = makeFixture(t);
  for (const sliceId of ["/../../../beside", "\\..\\..\\..\\beside", "/..", "\\.."]) {
    assertStaysInCage(fixture, `M001-${sliceId}`);
    writeFileSync(join(fixture.base, ".gsd", "slice-orchestrator.json"), JSON.stringify({
      active: true,
      workers: [{ milestoneId: "M001", sliceId, pid: 2147483646, worktreePath: "", startedAt: 1, state: "running", completedUnits: 0, cost: 0 }],
      totalCost: 0,
      maxWorkers: 1,
      startedAt: 1,
      basePath: fixture.base,
    }));
    const kept = snapshotAround(fixture);
    assert.equal(restoreSliceState(fixture.base), null);
    assert.deepEqual(snapshotAround(fixture), kept);
  }
});
