import assert from "node:assert/strict";
import { chmodSync, linkSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import { atomicWriteAsync, atomicWriteSync, createProjectionDirectorySync, removeProjectionFileSync, removeProjectionTreeSync } from "../atomic-write.ts";
import { handleLanguage } from "../commands-prefs-wizard.ts";
import { saveFile } from "../files.ts";
import { ensureGitignore } from "../gitignore.ts";
import { saveJsonFile, saveJsonFileCompact, writeJsonFileAtomic } from "../json-persistence.ts";
import { _clearGsdRootCache, gsdRoot, locateGsdRoot, resolveGsdPathContract, stateRootOf } from "../paths.ts";
import { checkedWritePath } from "../state-write-path.ts";
import { approvedProject } from "./helpers/approved-project.ts";
import { forgetDecisions } from "./helpers/linked-state.ts";
import { linkFolder, stateProject } from "./helpers/state-project.ts";

function linkFile(t: TestContext, target: string, file: string): boolean {
  try {
    symlinkSync(target, file, "file");
    return true;
  } catch (error) {
    if (process.platform !== "win32" || (error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    t.skip("Creating a file link requires Windows symlink permission");
    return false;
  }
}

for (const kind of ["language", "hard link", "isolated copy"]) {
  test(`global settings and state with either home name: ${kind}`, async (t) => {
    const { other, root } = stateProject(t);
    for (const name of ["custom", ".gsd"]) {
      const home = join(other, name);
      process.env.GSD_HOME = home;
      mkdirSync(home);
      if (kind === "isolated copy") {
        const copy = join(home, "wt", "project", "task", "merged");
        mkdirSync(copy, { recursive: true });
        linkFolder(root, join(copy, ".gsd"));
        const file = join(copy, ".gsd", "github-sync.json");
        assert.doesNotThrow(() => saveJsonFile(file, name), "save through the copy's state root");
        assert.equal(JSON.parse(readFileSync(file, "utf8")), name);
        continue;
      }
      const prefs = join(home, "PREFERENCES.md");
      const original = join(other, name + ".md");
      const text = "---\nversion: 1\n---\n";
      writeFileSync(original, text);
      if (kind === "language") {
        if (!linkFile(t, original, prefs)) return;
        const ctx = { ui: { notify() {} }, async waitForIdle() {}, async reload() {} };
        await assert.doesNotReject(() => handleLanguage("German", ctx as unknown as Parameters<typeof handleLanguage>[1]), "save global language");
        assert.match(readFileSync(prefs, "utf8"), /German/);
      } else {
        linkSync(original, prefs);
        await assert.doesNotReject(() => saveFile(prefs, "changed"), "replace global preferences");
        assert.equal(readFileSync(prefs, "utf8"), "changed");
      }
      assert.equal(readFileSync(original, "utf8"), text);
    }
  });
}

test("an unavailable projects link leaves unrelated writes alone", (t) => {
  const { root, other } = stateProject(t);
  mkdirSync(process.env.GSD_HOME!);
  linkFolder(join(other, "missing"), join(process.env.GSD_HOME!, "projects"));
  for (const folder of [other, root]) {
    const file = join(folder, "value");
    assert.doesNotThrow(() => atomicWriteSync(file, "saved"), "write without the external projects disk");
    assert.equal(readFileSync(file, "utf8"), "saved");
  }
});

for (const write of [saveJsonFile, saveJsonFileCompact, writeJsonFileAtomic]) {
  test(`${write.name} keeps ordinary path errors non-fatal`, { skip: process.platform === "win32" || process.getuid?.() === 0 }, (t) => {
    // Restore access before stateProject removes the fixture, even on failure.
    let blocked: string | undefined;
    t.after(() => {
      if (!blocked) return;
      chmodSync(blocked, 0o700);
      assert.deepEqual(readdirSync(blocked), []);
    });
    const { root } = stateProject(t);
    blocked = join(root, "blocked");
    mkdirSync(blocked);
    chmodSync(blocked, 0);
    const record = join(blocked, "record");
    assert.doesNotThrow(() => write(record, 1), "ignore permission failure");
  });
}

test("a gitignore in a legacy worktree belongs to the checkout", (t) => {
  const { root, other } = stateProject(t);
  const checkout = join(root, "worktrees", "M001");
  mkdirSync(checkout, { recursive: true });
  const target = join(other, "original");
  const file = join(checkout, ".gitignore");
  writeFileSync(target, "original\n");
  if (!linkFile(t, target, file)) return;
  assert.doesNotThrow(() => ensureGitignore(checkout), "update the checkout's gitignore");
  assert.match(readFileSync(file, "utf8"), /GSD baseline/);
  assert.equal(readFileSync(target, "utf8"), "original\n");
});

test("a supplied real root identifies external state from another working directory", (t) => {
  const { other, base } = stateProject(t);
  linkFolder(base, join(other, "records"));
  assert.throws(() => checkedWritePath(join(other, "records", "value"), "file", other), /[.]gsd\/records.*is a link/);
});

for (const supplied of [false, true]) {
  test(`kept state after GSD_STATE_DIR changes with the ${supplied ? "supplied" : "current"} root`, (t) => {
    const cwd = process.cwd();
    t.after(() => process.chdir(cwd));
    const { base, root, other } = stateProject(t, true);
    process.env.GSD_STATE_DIR = join(other, "new-state");
    mkdirSync(join(root, "runtime"));
    linkFolder(other, join(root, "runtime", "records"));
    const file = join(root, "runtime", "records", "value");
    if (!supplied) process.chdir(base);
    const write = supplied ? () => checkedWritePath(file, "entry", root) : () => atomicWriteSync(file, "saved");
    assert.throws(write, /[.]gsd\/runtime\/records.*is a link/, "name the link in kept state");
    assert.deepEqual(readdirSync(other), []);
  });
}

test("global settings save from the user's home directory", async (t) => {
  const cwd = process.cwd();
  t.after(() => process.chdir(cwd));
  const { other } = stateProject(t);
  process.chdir(other);
  const home = join(other, ".gsd");
  process.env.GSD_HOME = home;
  mkdirSync(home);
  const file = join(home, "PREFERENCES.md");
  const target = join(other, "original");
  writeFileSync(target, "original");
  if (!linkFile(t, target, file)) return;
  await assert.doesNotReject(() => saveFile(file, "saved"), "save global settings from home");
  assert.equal(readFileSync(file, "utf8"), "saved");
  assert.equal(readFileSync(target, "utf8"), "original");
});

test("an isolated copy under the real path of a linked home saves its mapping", (t) => {
  const { other, root } = stateProject(t);
  const home = join(other, ".gsd");
  const target = join(other, "dotfiles", ".gsd");
  mkdirSync(target, { recursive: true });
  linkFolder(target, home);
  process.env.GSD_HOME = home;
  const copy = join(realpathSync.native(home), "wt", "project", "task", "merged");
  mkdirSync(copy, { recursive: true });
  linkFolder(root, join(copy, ".gsd"));
  const file = join(copy, ".gsd", "github-sync.json");
  assert.doesNotThrow(() => saveJsonFile(file, "saved"), "save below the real home");
  assert.equal(JSON.parse(readFileSync(file, "utf8")), "saved");
});

test("checkout files in custom state are outside the current and supplied roots", (t) => {
  const cwd = process.cwd();
  t.after(() => process.chdir(cwd));
  const { base, other } = stateProject(t);
  const state = join(other, "state");
  const checkout = join(state, "worktrees", "M001");
  mkdirSync(checkout, { recursive: true });
  const project = join(other, "project");
  mkdirSync(project);
  linkFolder(state, join(project, ".gsd"));
  const file = join(realpathSync.native(checkout), ".gitignore");
  const target = join(base, "original");
  writeFileSync(target, "original\n");
  if (!linkFile(t, target, file)) return;
  assert.doesNotThrow(() => checkedWritePath(file, "entry", realpathSync.native(state)), "accept the supplied checkout path");
  process.chdir(project);
  assert.doesNotThrow(() => ensureGitignore(dirname(file)), "update a checkout in custom state");
  assert.match(readFileSync(file, "utf8"), /GSD baseline/);
  assert.equal(readFileSync(target, "utf8"), "original\n");
});

/** A project with a yes whose state is in a folder of another name, and a linked folder below that state. */
function customState(t: TestContext) {
  const cwd = process.cwd();
  t.after(() => process.chdir(cwd));
  const { base, other } = stateProject(t);
  const state = join(other, "state");
  const outside = join(other, "outside");
  for (const dir of [join(state, "runtime"), outside]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(outside, "kept"), "original");
  linkFolder(outside, join(state, "runtime", "records"));
  rmdirSync(join(base, ".gsd"));
  linkFolder(state, join(base, ".gsd"));
  _clearGsdRootCache();
  return { base: approvedProject(base), other, state: realpathSync.native(state), outside };
}

const WRITERS: Array<[name: string, write: (dir: string) => unknown]> = [
  ["atomicWriteSync", dir => atomicWriteSync(join(dir, "kept"), "changed")],
  ["atomicWriteAsync", dir => atomicWriteAsync(join(dir, "kept"), "changed")],
  ["saveJsonFile", dir => saveJsonFile(join(dir, "kept"), 1)],
  ["saveJsonFileCompact", dir => saveJsonFileCompact(join(dir, "kept"), 1)],
  ["writeJsonFileAtomic", dir => writeJsonFileAtomic(join(dir, "kept"), 1)],
  ["removeProjectionFileSync", dir => removeProjectionFileSync(join(dir, "kept"))],
  ["removeProjectionTreeSync", dir => removeProjectionTreeSync(dir)],
  ["createProjectionDirectorySync", dir => createProjectionDirectorySync(join(dir, "new"))],
];

for (const place of ["another checkout", "a subfolder of the project", "a worktree with its own state"]) {
  test(`each writer checks a path from gsdRoot when the current folder is ${place}`, async (t) => {
    const { base, other, state, outside } = customState(t);
    const current = place === "another checkout" ? join(other, "checkout")
      : place === "a subfolder of the project" ? join(base, "src") : join(base, ".gsd-worktrees", "M001");
    mkdirSync(place === "a subfolder of the project" ? current : join(current, ".gsd"), { recursive: true });
    process.chdir(current);
    const root = gsdRoot(base);
    assert.equal(root, state);
    for (const [name, write] of WRITERS) {
      await assert.rejects(async () => { await write(join(root, "runtime", "records")); }, /[.]gsd\/runtime\/records.*is a link/, name);
      assert.deepEqual(readdirSync(outside), ["kept"], name);
      assert.equal(readFileSync(join(outside, "kept"), "utf8"), "original", name);
    }
    atomicWriteSync(join(root, "runtime", "value"), "saved");
    assert.equal(readFileSync(join(state, "runtime", "value"), "utf8"), "saved");
  });
}

test("the state of a worktree and the one of its project are both known from its path contract", (t) => {
  const { base, other, state } = customState(t);
  const worktree = join(base, ".gsd-worktrees", "M001");
  const own = join(other, "worktree-state");
  mkdirSync(worktree, { recursive: true });
  mkdirSync(own);
  linkFolder(own, join(worktree, ".gsd"));
  linkFolder(join(other, "outside"), join(own, "records"));
  // One yes for each of the two folders, as saved answers.
  forgetDecisions();
  const agent = join(process.env.GSD_HOME!, "agent");
  mkdirSync(agent, { recursive: true });
  writeFileSync(join(agent, "trust.json"), JSON.stringify({ [realpathSync.native(base)]: true, [realpathSync.native(worktree)]: true }));
  process.chdir(other);
  const { projectGsd, worktreeGsd } = resolveGsdPathContract(worktree);
  assert.deepEqual([projectGsd, worktreeGsd], [state, realpathSync.native(own)]);
  assert.throws(() => atomicWriteSync(join(projectGsd, "runtime", "records", "kept"), "changed"), /[.]gsd\/runtime\/records.*is a link/, "the project");
  assert.throws(() => atomicWriteSync(join(worktreeGsd!, "records", "kept"), "changed"), /[.]gsd\/records.*is a link/, "the worktree");
});

test("a writer can name the state folder of a path that gsdRoot did not give", (t) => {
  const { base, other, outside } = customState(t);
  process.chdir(other);
  const root = locateGsdRoot(base);
  const file = join(root, "runtime", "records", "kept");
  assert.equal(stateRootOf(file), undefined);
  for (const given of [root, join(base, ".gsd")]) {
    assert.throws(() => checkedWritePath(file, "entry", given), /[.]gsd\/runtime\/records.*is a link/, given);
  }
  assert.equal(readFileSync(join(outside, "kept"), "utf8"), "original");
});

for (const source of ["the supplied root", "gsdRoot"]) {
  test(`kept state below a linked home is known in both spellings from ${source}`, (t) => {
    const cwd = process.cwd();
    t.after(() => process.chdir(cwd));
    const { base, root, other } = stateProject(t, true);
    const home = join(other, ".gsd");
    linkFolder(process.env.GSD_HOME!, home);
    process.env.GSD_HOME = home;
    mkdirSync(join(root, "runtime"));
    const outside = join(other, "outside");
    mkdirSync(outside);
    linkFolder(outside, join(root, "runtime", "records"));
    if (source === "gsdRoot") assert.equal(gsdRoot(base), root);
    process.env.GSD_STATE_DIR = join(other, "new-state");
    // The home of GSD is the `.gsd` of this folder, and it is no project state.
    process.chdir(other);
    const written = root.replace(realpathSync.native(home), home);
    assert.notEqual(written, root);
    for (const spelling of [written, root]) {
      const file = join(spelling, "runtime", "records", "value");
      assert.throws(() => checkedWritePath(file, "entry", source === "gsdRoot" ? undefined : root),
        /[.]gsd\/runtime\/records.*is a link/, spelling);
      const plain = join(spelling, "runtime", "value");
      assert.equal(checkedWritePath(plain, "entry", source === "gsdRoot" ? undefined : root), join(root, "runtime", "value"));
    }
    assert.deepEqual(readdirSync(outside), []);
  });
}

test("a link in the state folder that leads back to it is still a link", (t) => {
  const { base, other, state } = customState(t);
  linkFolder(state, join(state, "runtime", "again"));
  process.chdir(other);
  const file = join(gsdRoot(base), "runtime", "again", "value");
  assert.throws(() => atomicWriteSync(file, "saved"), /[.]gsd\/runtime\/again.*is a link/);
  assert.ok(!readdirSync(state).includes("value"));
});
