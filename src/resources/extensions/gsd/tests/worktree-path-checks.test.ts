// gsd-pi — Behavior test: creating and removing a worktree touches only that
// worktree. Folders beside it, the other worktrees and the Git folder keep
// every byte when a name or a path is refused.
//
// Every repository lies several folders deep in its own temporary folder. Each
// name and each link is resolved before it is used, and must stay in there also
// for a call that checks nothing.

import assert from "node:assert/strict";
import { execFileSync, execSync } from "node:child_process";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync,
  renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { test, type TestContext } from "node:test";

import { closeDatabase, getMilestoneSlices, insertMilestone, insertSlice, openDatabase } from "../gsd-db.ts";
import { externalProjectsRoot, repoIdentity } from "../repo-identity.ts";
import {
  _createSliceWorktreeForTest,
  resetSliceOrchestrator,
  restoreSliceState,
  startSliceParallel,
} from "../slice-parallel-orchestrator.ts";
import {
  createWorktree,
  isInsideWorktreesDir,
  KeptWorktreeFolderError,
  removeWorktree,
  removeWorktreeDetailed,
} from "../worktree-manager.ts";
import { approvedProject } from "./helpers/approved-project.ts";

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

/** Sets or clears environment variables; when the test ends they are as before, also if it changed them itself. */
function setEnv(t: TestContext, values: Record<string, string | undefined>): void {
  const apply = (entries: Record<string, string | undefined>): void => {
    for (const [key, value] of Object.entries(entries)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  const before = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  t.after(() => apply(before));
  apply(values);
}

/** A project with two worktrees, and a folder with content beside the project. */
function makeFixture(t: TestContext): Fixture {
  const cage = realpathSync.native(mkdtempSync(join(tmpdir(), CAGE_PREFIX)));
  const parent = join(cage, "d1", "d2", "d3", "d4", "d5");
  // These variables decide which project and which state folder a call uses.
  setEnv(t, { GSD_PROJECT_ROOT: undefined, GSD_PROJECT_ID: undefined, GSD_STATE_DIR: undefined, GSD_HOME: join(parent, "home") });
  t.after(() => {
    resetSliceOrchestrator();
    closeDatabase();
    removeCage(cage);
  });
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
  const env = { ...process.env, GSD_TEST_PATH: path };
  const short = execSync('for %I in ("%GSD_TEST_PATH%") do @echo %~sI', { encoding: "utf-8", env }).trim();
  return short.includes("~") && realpathSync.native(short) === path ? short : null;
}

/** The worktrees and the folders beside them; `.gsd` and `.git` change in normal use. */
function snapshotAround(fixture: Fixture): Map<string, string>[] {
  return [fixture.beside, join(fixture.base, "beside"), fixture.container].map(snapshot);
}

/** Fails when `path`, or the place its links lead to, is not in the cage. */
function assertInCage(cage: string, path: string): void {
  let existing = path;
  while (!existsSync(existing)) existing = dirname(existing);
  assert.ok(path.startsWith(cage + sep), `${path} stays in the cage`);
  assert.ok((realpathSync.native(existing) + sep).startsWith(cage + sep), `${path} leads to a place in the cage`);
}

/** Fails before the call when the name could lead out of the cage, whichever way a call puts the path together. */
function assertStaysInCage({ cage, base, container }: Fixture, name: string): void {
  for (const root of [container, join(base, ".gsd", "worktrees"), join(base, ".git", "worktrees")]) {
    for (const spelling of [name, name.replaceAll("\\", "/")]) {
      assertInCage(cage, join(root, spelling));
      assertInCage(cage, resolve(root, spelling));
    }
  }
}

/** Makes a folder link between two places in the cage. */
function linkFolder({ cage }: Fixture, target: string, path: string): void {
  assertInCage(cage, target);
  assertInCage(cage, path);
  symlinkSync(target, path, "junction");
}

function assertRefused(fixture: Fixture, name: string, call: () => unknown): void {
  assertStaysInCage(fixture, name);
  const before = snapshot(fixture.cage);
  assert.throws(call, (error: Error) => error.message.includes(`"${name}"`), `${JSON.stringify(name)} is refused by name`);
  assert.deepEqual(snapshot(fixture.cage), before, `every byte is kept for ${JSON.stringify(name)}`);
}

// ─── Remove ─────────────────────────────────────────────────────────────────

for (const [index, separator] of ["/", "\\"].entries()) {
  test(`removal refuses a worktree name with a separator (${index + 1})`, (t) => {
    const fixture = makeFixture(t);
    for (const parts of [
      ["..", "..", "beside"], ["..", "beside"], ["M001", "..", "M002"], ["M001", ".."], ["M001", ""],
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
  linkFolder(fixture, join(fixture.container, "M002"), join(fixture.container, "to-worktree"));
  linkFolder(fixture, fixture.beside, join(fixture.container, "to-beside"));
  linkFolder(fixture, repository, join(fixture.container, "to-repository"));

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

test("creation and removal work when .gsd as a whole is a link", (t) => {
  const fixture = makeFixture(t);
  const { cage, base } = fixture;
  const state = join(cage, "state");
  renameSync(join(base, ".gsd"), state);
  linkFolder(fixture, state, join(base, ".gsd"));
  approvedProject(base);
  for (const name of ["M004", "M005"]) {
    git(base, ["worktree", "add", "-b", `milestone/${name}`, join(base, ".gsd", "worktrees", name)]);
  }

  assert.equal(removeWorktreeDetailed(base, "M004", { branch: "milestone/M004" }).status, "removed");
  assert.equal(existsSync(createWorktree(base, "M006").path), true);
  assert.equal(removeWorktreeDetailed(base, "M006").status, "removed");
  _createSliceWorktreeForTest(base, "M005", "S01");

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

test("removal keeps a worktree elsewhere that has the same folder name and the branch", (t) => {
  const fixture = makeFixture(t);
  const { cage, base, beside } = fixture;
  for (const [name, branch] of [["M003", "worktree/M003"], ["M004", "milestone/M004"]] as const) {
    const elsewhere = join(beside, name);
    git(base, ["worktree", "add", "-b", branch, elsewhere]);
    assertStaysInCage(fixture, name);
    const before = snapshot(cage);

    const result = removeWorktreeDetailed(base, name, { branch });

    assert.deepEqual(snapshot(cage), before, "every byte is kept, the branch too");
    assert.equal(result.status, "partial", "it is not reported as removed");
    assert.equal(realpathSync.native(result.path), elsewhere, "the report names the folder left in place");
    assert.equal("cleanupCommand" in result, false, "no command to delete it is offered");
  }
});

/** A worktree that Git made at `path` on the milestone branch of `name`. */
function addWorktreeAt({ cage, base }: Fixture, path: string, name: string): string {
  assertInCage(cage, path);
  git(base, ["worktree", "add", "-b", `milestone/${name}`, path]);
  return path;
}

function assertKept(fixture: Fixture, name: string): void {
  assertStaysInCage(fixture, name);
  const before = snapshot(fixture.cage);
  assert.equal(removeWorktreeDetailed(fixture.base, name, { branch: `milestone/${name}` }).status, "partial", name);
  assert.deepEqual(snapshot(fixture.cage), before, `every byte is kept for ${name}`);
}

test("removal works for an older worktree in the state folder of this project and keeps the others there", (t) => {
  const fixture = makeFixture(t);
  const { base } = fixture;
  const container = join(externalProjectsRoot(), repoIdentity(base), "worktrees");
  const old = addWorktreeAt(fixture, join(container, "M003"), "M003");
  const other = addWorktreeAt(fixture, join(container, "M004"), "M004");
  const unsaved = addWorktreeAt(fixture, join(container, "M005"), "M005");
  writeFileSync(join(unsaved, "work.txt"), "work\n");
  const leftover = join(base, ".gsd", "worktrees", "M003");
  mkdirSync(leftover, { recursive: true });
  const kept = snapshot(other);

  assert.equal(removeWorktreeDetailed(base, "M003", { branch: "milestone/M003" }).status, "removed");
  assert.equal(existsSync(old), false);
  assert.equal(existsSync(leftover), false);
  assert.equal(git(base, ["branch", "--list", "milestone/M003"]), "");
  assert.deepEqual(snapshot(other), kept);
  assertKept(fixture, "M005");
});

test("removal keeps a worktree near the state folder that is not directly in it by name", (t) => {
  const fixture = makeFixture(t);
  const state = join(externalProjectsRoot(), repoIdentity(fixture.base));
  addWorktreeAt(fixture, join(state, "M003"), "M003");
  addWorktreeAt(fixture, join(state, "worktrees", "deeper", "M004"), "M004");
  addWorktreeAt(fixture, join(state, "worktrees", "M005-old"), "M005");
  addWorktreeAt(fixture, join(state, "worktrees", "deeper", "worktrees", "M006"), "M006");
  for (const name of ["M003", "M004", "M005", "M006"]) assertKept(fixture, name);
});

test("removal keeps a worktree in the state folder of a clone or of another project", (t) => {
  const fixture = makeFixture(t);
  const { base, beside } = fixture;
  const clone = join(beside, "clone");
  git(base, ["clone", "-q", base, clone]);
  assert.notEqual(repoIdentity(clone), repoIdentity(base));
  addWorktreeAt(fixture, join(externalProjectsRoot(), repoIdentity(clone), "worktrees", "M003"), "M003");
  addWorktreeAt(fixture, join(externalProjectsRoot(), "another", "worktrees", "M004"), "M004");
  for (const name of ["M003", "M004"]) assertKept(fixture, name);

  // Same id and same folder, but the worktree belongs to the clone.
  const own = join(externalProjectsRoot(), repoIdentity(base), "worktrees", "M005");
  assertInCage(fixture.cage, own);
  git(clone, ["worktree", "add", "-b", "milestone/M005", own]);
  const before = snapshot(own);
  removeWorktree(base, "M005", { branch: "milestone/M005" });
  assert.deepEqual(snapshot(own), before);
});

test("a worktrees folder in the state folder that is a link itself is not cleaned through", (t) => {
  const fixture = makeFixture(t);
  const state = join(externalProjectsRoot(), repoIdentity(fixture.base));
  const target = join(fixture.beside, "target");
  mkdirSync(target);
  mkdirSync(state, { recursive: true });
  linkFolder(fixture, target, join(state, "worktrees"));
  addWorktreeAt(fixture, join(target, "M003"), "M003");
  assertKept(fixture, "M003");
});

test("a project id with a separator or two dots names no state folder", (t) => {
  const fixture = makeFixture(t);
  for (const [index, id] of ["../../beside", "..\\..\\beside", "..", "a/b", "."].entries()) {
    const name = `M10${index}`;
    addWorktreeAt(fixture, join(externalProjectsRoot(), id, "worktrees", name), name);
    process.env.GSD_PROJECT_ID = id;
    assertKept(fixture, name);
  }
});

test("a GSD home with two dots leads only to the state folder of this project below it", (t) => {
  const fixture = makeFixture(t);
  const { base, beside } = fixture;
  process.env.GSD_HOME = `${beside}/nested/../../beside`;
  const old = addWorktreeAt(fixture, join(beside, "projects", repoIdentity(base), "worktrees", "M003"), "M003");
  addWorktreeAt(fixture, join(beside, "worktrees", "M004"), "M004");
  addWorktreeAt(fixture, join(beside, "projects", "worktrees", "M005"), "M005");

  assert.equal(removeWorktreeDetailed(base, "M003", { branch: "milestone/M003" }).status, "removed");
  assert.equal(existsSync(old), false);
  for (const name of ["M004", "M005"]) assertKept(fixture, name);
});

test("removal of a leftover folder keeps the worktree elsewhere that has its name", (t) => {
  const { base, beside } = makeFixture(t);
  const elsewhere = join(beside, "M003");
  git(base, ["worktree", "add", "-b", "worktree/M003", elsewhere]);
  const leftover = join(base, ".gsd", "worktrees", "M003");
  mkdirSync(leftover, { recursive: true });
  writeFileSync(join(leftover, "stale.txt"), "stale\n");
  const before = snapshot(elsewhere);

  removeWorktree(base, "M003");

  assert.equal(existsSync(leftover), false, "the leftover folder is removed");
  assert.deepEqual(snapshot(elsewhere), before);
  assert.notEqual(git(base, ["branch", "--list", "worktree/M003"]), "");
});

test("a removal that finds nothing to remove says so", (t) => {
  const { base, beside } = makeFixture(t);
  git(base, ["worktree", "add", "-b", "worktree/M003", join(beside, "M003")]);
  const messages: string[] = [];
  t.mock.method(console, "error", (message: string) => messages.push(message));

  removeWorktree(base, "M003");

  assert.match(messages.join("\n"), /"M003".*[^]*Nothing was removed/);
});

for (const parts of [[".gsd-worktrees"], [".gsd", "worktrees"]]) {
  test(`a ${parts.join("/")} folder that is a link itself is not cleaned through`, (t) => {
    const fixture = makeFixture(t);
    const { cage, base, beside } = fixture;
    const container = join(base, ...parts);
    const target = join(beside, "target");
    for (const name of ["M007", "M007-S01", "M009"]) {
      mkdirSync(join(target, name), { recursive: true });
      writeFileSync(join(target, name, "keep.txt"), "keep\n");
    }
    if (existsSync(container)) renameSync(container, join(cage, "moved"));
    linkFolder(fixture, target, container);
    const kept = snapshot(target);

    assertRefused(fixture, "M007", () => createWorktree(base, "M007"));
    assertRefused(fixture, "M007-S01", () => _createSliceWorktreeForTest(base, "M007", "S01"));
    assertStaysInCage(fixture, "M009");
    assert.equal(removeWorktreeDetailed(base, "M009").status, "partial");
    assert.equal(isInsideWorktreesDir(base, join(container, "M009")), false);

    assert.deepEqual(snapshot(target), kept);
    assert.equal(lstatSync(container).isSymbolicLink(), true);
  });
}

test("a link that leads back to itself is refused and kept", (t) => {
  const fixture = makeFixture(t);
  const [first, second] = [join(fixture.container, "M003"), join(fixture.container, "M004")];
  linkFolder(fixture, second, first);
  linkFolder(fixture, first, second);
  assertRefused(fixture, "M003", () => createWorktree(fixture.base, "M003"));

  const before = snapshot(fixture.cage);
  assert.equal(removeWorktreeDetailed(fixture.base, "M003").status, "partial");
  assert.deepEqual(snapshot(fixture.cage), before);

  const state = join(fixture.base, ".gsd");
  renameSync(state, join(fixture.cage, "state"));
  linkFolder(fixture, second, state);
  assert.equal(isInsideWorktreesDir(fixture.base, fixture.beside), false);
  assert.equal(isInsideWorktreesDir(fixture.base, join(fixture.container, "M001")), true);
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
  const fixture = makeFixture(t);
  const { base, beside } = fixture;
  const own = createWorktree(base, "M003");
  git(base, ["worktree", "lock", own.path]);
  const record = join(base, ".git", "worktrees", "M003");
  const target = join(beside, "record");
  renameSync(record, target);
  linkFolder(fixture, target, record);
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
  linkFolder(fixture, fixture.beside, join(fixture.container, "M003"));
  assertRefused(fixture, "M003", () => createWorktree(fixture.base, "M003"));
});

test("creation checks both containers before it cleans one of them", (t) => {
  const fixture = makeFixture(t);
  mkdirSync(join(fixture.base, ".gsd", "worktrees", "M003"), { recursive: true });
  linkFolder(fixture, fixture.beside, join(fixture.container, "M003"));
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

for (const [index, separator] of ["/", "\\"].entries()) {
  test(`a slice id with a separator is refused (${index + 1})`, (t) => {
    const fixture = makeFixture(t);
    for (const parts of [["S01", "..", "..", "..", "beside"], ["S01", "..", "M002", "nested"], ["S01", ".."]]) {
      mkdirSync(join(fixture.container, "M002", "nested"), { recursive: true });
      const sliceId = parts.join(separator);
      assertStaysInCage(fixture, sliceId);
      assertRefused(fixture, `M001-${sliceId}`, () => _createSliceWorktreeForTest(fixture.base, "M001", sliceId));
    }
    const milestoneId = ["..", "..", "beside", "nested", "..", "x"].join(separator);
    mkdirSync(join(fixture.beside, "x-S01"));
    assertStaysInCage(fixture, milestoneId);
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
  linkFolder(fixture, fixture.beside, join(fixture.container, "M001-S01"));
  assertRefused(fixture, "M001-S01", () => _createSliceWorktreeForTest(fixture.base, "M001", "S01"));
});

/** Lets nobody read the file at `path`. Returns the call that allows it again. */
function denyRead(path: string): () => void {
  if (process.platform === "win32") {
    const everyone = "*S-1-1-0";
    execFileSync("icacls", [path, "/deny", `${everyone}:(R)`], { stdio: "ignore" });
    return () => void execFileSync("icacls", [path, "/remove:d", everyone], { stdio: "ignore" });
  }
  const { mode } = lstatSync(path);
  chmodSync(path, 0o000);
  return () => chmodSync(path, mode);
}

/** The start of slice M001/S01 stops with the message for kept folders, and every byte of its folder stays. */
function assertSliceKept(base: string, wtPath: string, prepare: () => (() => void) | void = () => {}): void {
  const before = snapshot(wtPath);
  const restore = prepare();
  let error: unknown;
  try { _createSliceWorktreeForTest(base, "M001", "S01"); } catch (thrown) { error = thrown; }
  restore?.();
  assert.deepEqual(snapshot(wtPath), before);
  assert.ok(error instanceof KeptWorktreeFolderError, `stopped with: ${String(error)}`);
  assert.ok(error.message.includes(`${wtPath} stays where it is`), error.message);
}

/** Leaves the state of a coordinator that ended while its worker for slice `sliceId` ran; the worker is gone too. */
function saveLostWorker(base: string, sliceId: string): void {
  writeFileSync(join(base, ".gsd", "slice-orchestrator.json"), JSON.stringify({
    active: true,
    workers: [{ milestoneId: "M001", sliceId, pid: 2147483646, worktreePath: "", startedAt: 1, state: "running", completedUnits: 0, cost: 0 }],
    totalCost: 0,
    maxWorkers: 1,
    startedAt: 1,
    basePath: base,
  }));
}

/** Points the worktree at `path` to a hand-made record that names this folder and this project, but has main checked out. */
function plantRecord(base: string, path: string, record: string): void {
  mkdirSync(record, { recursive: true });
  writeFileSync(join(record, "gitdir"), `${join(path, ".git")}\n`);
  writeFileSync(join(record, "commondir"), `${join(base, ".git")}\n`);
  writeFileSync(join(record, "HEAD"), "ref: refs/heads/main\n");
  writePointer(path, record);
}

/** Ways in which Git or gsd cannot read the record of the slice worktree at `path`. */
const BROKEN_RECORDS: Record<string, (fixture: Fixture, path: string) => void> = {
  "a link loop": ({ base }, path) => {
    const [one, two] = ["loop1", "loop2"].map((name) => join(base, ".git", "worktrees", name)) as [string, string];
    symlinkSync(two, one, "junction");
    symlinkSync(one, two, "junction");
    writePointer(path, one);
  },
  "a link to a missing folder": ({ base }, path) => {
    const record = join(base, ".git", "worktrees", "offline");
    symlinkSync(join(base, "unavailable"), record, "junction");
    writePointer(path, record);
  },
  "a missing record": ({ base }, path) => writePointer(path, join(base, ".git", "worktrees", "gone")),
  "the folder of all records": ({ base }, path) => writePointer(path, join(base, ".git", "worktrees")),
  "the record of another worktree": ({ base }, path) => writePointer(path, join(base, ".git", "worktrees", "M002")),
  "another repository": ({ base, beside }, path) => {
    git(dirname(beside), ["clone", base, "clone"]);
    writePointer(path, join(dirname(beside), "clone", ".git"));
  },
  "a record outside the project": ({ base, beside }, path) => plantRecord(base, path, join(beside, "planted")),
  "a record deeper in the folder of all records": ({ base }, path) => plantRecord(base, path, join(base, ".git", "worktrees", "M002", "planted")),
  "nothing, it has no .git file": (_fixture, path) => rmSync(join(path, ".git")),
  "nothing, .git is a folder": (_fixture, path) => {
    rmSync(join(path, ".git"));
    git(path, ["init"]);
  },
};

for (const [record, damage] of Object.entries(BROKEN_RECORDS)) {
  test(`a slice worktree with work is kept: its .git leads to ${record}`, (t) => {
    const fixture = makeFixture(t);
    const wtPath = _createSliceWorktreeForTest(fixture.base, "M001", "S01");
    writeFileSync(join(wtPath, "work.txt"), "keep\n");
    damage(fixture, wtPath);
    const before = snapshot(wtPath);

    saveLostWorker(fixture.base, "S01");
    assert.equal(restoreSliceState(fixture.base), null, "the worker is gone");

    assert.deepEqual(snapshot(wtPath), before, "the clean-up after a lost worker keeps the folder");
    assertSliceKept(fixture.base, wtPath);
  });
}

test("a slice worktree whose only work is a file that Git ignores is kept when its .git leads to another repository", (t) => {
  const fixture = makeFixture(t);
  const wtPath = _createSliceWorktreeForTest(fixture.base, "M001", "S01");
  mkdirSync(join(wtPath, "beside"));
  writeFileSync(join(wtPath, "beside", "work.txt"), "keep\n");
  BROKEN_RECORDS["another repository"]!(fixture, wtPath);
  assert.equal(git(wtPath, ["status", "--porcelain"]), "", "Git sees no change");
  assertSliceKept(fixture.base, wtPath);
});

test("a slice worktree with work is kept when its .git file or its record cannot be read", { skip: process.getuid?.() === 0 && "root reads every file" }, (t) => {
  const { base } = makeFixture(t);
  const wtPath = _createSliceWorktreeForTest(base, "M001", "S01");
  writeFileSync(join(wtPath, "work.txt"), "keep\n");

  assertSliceKept(base, wtPath, () => denyRead(join(wtPath, ".git")));
  assertSliceKept(base, wtPath, () => denyRead(join(base, ".git", "worktrees", "M001-S01", "gitdir")));

  assert.equal(_createSliceWorktreeForTest(base, "M001", "S01"), wtPath, "it is used again once it can be read");
});

for (const registered of [true, false]) {
  for (const content of ["nothing", "only a dead .git file"]) {
    test(`a ${registered ? "registered" : "leftover"} slice folder with ${content} becomes a new checkout`, (t) => {
      const { base, container } = makeFixture(t);
      const wtPath = join(container, "M001-S01");
      if (registered) _createSliceWorktreeForTest(base, "M001", "S01");
      rmSync(wtPath, { recursive: true, force: true });
      mkdirSync(wtPath);
      if (content !== "nothing") writeFileSync(join(wtPath, ".git"), `gitdir: ${join(base, ".git", "worktrees", "gone")}\n`);

      assert.equal(_createSliceWorktreeForTest(base, "M001", "S01"), wtPath);

      assert.equal(existsSync(join(wtPath, ".gitignore")), true);
      assert.equal(git(wtPath, ["branch", "--show-current"]), "slice/M001/S01");
    });
  }
}

for (const layout of ["an ordinary repository", "a linked worktree", "a repository with a separate Git folder"]) {
  test(`a restart uses the slice worktree with its work again: the project is ${layout}`, (t) => {
    const { cage, base, beside } = makeFixture(t);
    const project = layout === "a linked worktree" ? join(beside, "linked") : base;
    if (project !== base) git(base, ["worktree", "add", "-b", "linked", project]);
    if (layout.endsWith("Git folder")) git(base, ["init", "--separate-git-dir", join(cage, "gitdata")]);
    mkdirSync(join(project, ".gsd"), { recursive: true });
    const wtPath = _createSliceWorktreeForTest(project, "M001", "S01");
    writeFileSync(join(wtPath, "work.txt"), "keep\n");

    assert.equal(_createSliceWorktreeForTest(project, "M001", "S01"), wtPath);

    assert.equal(readFileSync(join(wtPath, "work.txt"), "utf-8"), "keep\n");
    assert.equal(git(wtPath, ["branch", "--show-current"]), "slice/M001/S01");
  });
}

/** Projects whose slice worktree is reached through a link that lies at another depth than its target. */
const LINKED_LAYOUTS: Record<string, (fixture: Fixture) => { project: string; alias: string }> = {
  "a linked worktree": ({ cage, base, beside }) => {
    const project = join(beside, "linked");
    git(base, ["worktree", "add", "-b", "linked", project]);
    return { project, alias: join(cage, "alias") };
  },
  "a repository with a separate Git folder": ({ cage, base }) => {
    git(base, ["init", "--separate-git-dir", join(cage, "d1", "gitdata")]);
    return { project: base, alias: join(cage, "alias") };
  },
  "a submodule": ({ cage, base, beside }) => {
    const parent = join(beside, "super");
    git(beside, ["init", "-b", "main", parent]);
    git(parent, ["-c", "protocol.file.allow=always", "submodule", "add", base, "sub"]);
    return { project: join(parent, "sub"), alias: join(cage, "alias") };
  },
};

for (const [layout, prepare] of Object.entries(LINKED_LAYOUTS)) {
  test(`a restart through a link uses the slice worktree with relative Git paths again: the project is ${layout}`, (t) => {
    const fixture = makeFixture(t);
    const { project, alias } = prepare(fixture);
    git(project, ["config", "worktree.useRelativePaths", "true"]);
    mkdirSync(join(project, ".gsd"), { recursive: true });
    const wtPath = _createSliceWorktreeForTest(project, "M001", "S01");
    writeFileSync(join(wtPath, "work.txt"), "keep\n");
    linkFolder(fixture, project, alias);

    _createSliceWorktreeForTest(alias, "M001", "S01");

    assert.equal(readFileSync(join(wtPath, "work.txt"), "utf-8"), "keep\n");
    assert.equal(git(wtPath, ["branch", "--show-current"]), "slice/M001/S01");
  });
}

test("a restart uses a slice worktree with relative Git paths again when .gsd is a link", (t) => {
  const fixture = makeFixture(t);
  const { cage, base } = fixture;
  const state = join(cage, "state");
  renameSync(join(base, ".gsd"), state);
  linkFolder(fixture, state, join(base, ".gsd"));
  approvedProject(base);
  git(base, ["config", "worktree.useRelativePaths", "true"]);
  const wtPath = join(base, ".gsd", "worktrees", "M001-S01");
  git(base, ["worktree", "add", "-b", "slice/M001/S01", join(state, "worktrees", "M001-S01")]);
  writeFileSync(join(wtPath, "work.txt"), "keep\n");

  assert.equal(_createSliceWorktreeForTest(base, "M001", "S01"), wtPath);

  assert.equal(readFileSync(join(wtPath, "work.txt"), "utf-8"), "keep\n");
});

test("inherited Git variables do not stop the restart of a slice", (t) => {
  const { base } = makeFixture(t);
  const wtPath = _createSliceWorktreeForTest(base, "M001", "S01");
  writeFileSync(join(wtPath, "work.txt"), "keep\n");
  setEnv(t, { GIT_DIR: undefined, GIT_COMMON_DIR: undefined });
  for (const values of [
    { GIT_DIR: join("..", ".git") },
    { GIT_DIR: join(base, ".git"), GIT_COMMON_DIR: join(base, "missing") },
  ]) {
    Object.assign(process.env, values);
    assert.equal(_createSliceWorktreeForTest(base, "M001", "S01"), wtPath);
    assert.equal(readFileSync(join(wtPath, "work.txt"), "utf-8"), "keep\n");
  }
});

test("inherited Git variables do not make the worktree of another repository a slice worktree", (t) => {
  const { base, beside, container } = makeFixture(t);
  const other = join(dirname(beside), "clone");
  git(dirname(beside), ["clone", base, other]);
  const wtPath = join(container, "M001-S01");
  git(other, ["worktree", "add", "-b", "own", wtPath]);
  mkdirSync(join(wtPath, "beside"));
  writeFileSync(join(wtPath, "beside", "work.txt"), "keep\n");
  saveLostWorker(base, "S01");
  const before = snapshot(wtPath);

  setEnv(t, { GIT_DIR: join(other, ".git") });
  assert.equal(restoreSliceState(base), null, "the worker is gone");

  assert.deepEqual(snapshot(wtPath), before);
  assertSliceKept(base, wtPath);
});

test("a live slice worktree is kept when the project path is spelled another way", (t) => {
  const fixture = makeFixture(t);
  const { cage, base } = fixture;
  const wtPath = _createSliceWorktreeForTest(base, "M001", "S01");
  writeFileSync(join(wtPath, "work.txt"), "work\n");
  const alias = join(cage, "alias");
  linkFolder(fixture, base, alias);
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
  const sliceId = "S01/../../../beside";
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
  assert.ok(result.errors[0]!.error.includes(sliceId), result.errors[0]!.error);
  assert.deepEqual(snapshotAround(fixture), kept);
});

test("a saved worker with an unusual id is dropped and every folder is kept", (t) => {
  const fixture = makeFixture(t);
  for (const sliceId of ["S01/../../../beside", "S01\\..\\..\\..\\beside", "S01/..", "S01\\.."]) {
    assertStaysInCage(fixture, `M001-${sliceId}`);
    saveLostWorker(fixture.base, sliceId);
    const kept = snapshotAround(fixture);
    assert.equal(restoreSliceState(fixture.base), null);
    assert.deepEqual(snapshotAround(fixture), kept);
  }
});
