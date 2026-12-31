import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  atomicWriteAsync, atomicWriteSync, createProjectionDirectorySync, moveProjectionFileToQuarantineSync,
  removeProjectionFileSync, removeProjectionTreeSync, renameProjectionTreeSync, retireProjectionTreeSync,
} from "../atomic-write.ts";
import { _setProjectionMutationBeforeClaimForTest } from "../database-maintenance-fence.ts";
import { saveJsonFile, saveJsonFileCompact, writeJsonFileAtomic } from "../json-persistence.ts";
import { linkFolder, stateProject } from "./helpers/state-project.ts";

const writers = {
  atomicWriteSync: (path: string) => atomicWriteSync(path, "1"),
  atomicWriteAsync: (path: string) => atomicWriteAsync(path, "1"),
  saveJsonFile: (path: string) => saveJsonFile(path, 1),
  saveJsonFileCompact: (path: string) => saveJsonFileCompact(path, 1),
  writeJsonFileAtomic: (path: string) => writeJsonFileAtomic(path, 1),
};

for (const linked of [false, true]) {
  const layout = linked ? "linked state" : "local state";
  for (const database of [false, true]) {
    const scenario = `${layout} ${database ? "with" : "without"} gsd.db`;
    test(`shared writers support ${scenario}`, async (t) => {
      const { root, local } = stateProject(t, linked);
      if (database) writeFileSync(join(root, "gsd.db"), "");
      for (const [name, write] of Object.entries(writers)) {
        for (const folder of new Set([local, root])) {
          const file = join(folder, "runtime", name, "value.json");
          await write(file);
          assert.equal(readFileSync(file, "utf8").trim(), "1", name);
        }
      }
    });

    for (const [name, write] of Object.entries(writers)) {
      test(`${name} refuses a second-level link in ${scenario}`, async (t) => {
        const { root, other } = stateProject(t, linked);
        if (database) writeFileSync(join(root, "gsd.db"), "");
        mkdirSync(join(root, "runtime"));
        linkFolder(other, join(root, "runtime", "records"));
        const file = join(root, "runtime", "records", "value.json");
        await assert.rejects(async () => write(file), /\.gsd\/runtime\/records.*is a link/, "name the linked folder");
        assert.deepEqual(readdirSync(other), [], "leave the target empty");
      });
    }
  }
}

const operations = {
  removeFile: (dir: string) => removeProjectionFileSync(join(dir, "entry")),
  removeTree: (dir: string) => removeProjectionTreeSync(join(dir, "tree")),
  createDirectory: (dir: string) => createProjectionDirectorySync(join(dir, "new")),
  quarantineSource: (dir: string, plain: string) => moveProjectionFileToQuarantineSync(join(dir, "entry"), plain),
  quarantineDestination: (dir: string, plain: string) => moveProjectionFileToQuarantineSync(join(plain, "entry"), dir),
  retireSource: (dir: string, plain: string, compare: () => boolean) => retireProjectionTreeSync(join(dir, "tree"), join(plain, "new"), compare),
  retireDestination: (dir: string, plain: string) => retireProjectionTreeSync(join(plain, "tree"), join(dir, "new"), () => true),
};

for (const [name, operation] of Object.entries(operations)) {
  test(`${name} checks nested state before changing either side`, (t) => {
    const { root, other } = stateProject(t);
    const dir = join(root, "runtime", "records");
    const plain = join(root, "runtime");
    for (const folder of [other, plain]) {
      mkdirSync(join(folder, "tree"), { recursive: true });
      writeFileSync(join(folder, "entry"), "original");
    }
    linkFolder(other, dir);
    const compare = t.mock.fn(() => true);
    assert.throws(() => operation(dir, plain, compare), /\.gsd\/runtime\/records.*is a link/, "name the linked folder");
    assert.deepEqual(readdirSync(other).sort(), ["entry", "tree"]);
    assert.deepEqual(readdirSync(plain).sort(), ["entry", "records", "tree"], "leave the destination unchanged");
    assert.equal(compare.mock.callCount(), 0, "do not compare a linked source");
    assert.equal(readFileSync(join(plain, "entry"), "utf8"), "original");
  });
}

for (const end of ["source", "destination"]) {
  test(`rename checks a linked ${end} before moving the tree`, (t) => {
    const { root, other } = stateProject(t);
    const source = join(root, "milestones");
    const destination = join(root, "saved");
    if (end === "source") linkFolder(other, source);
    else {
      mkdirSync(source);
      linkFolder(other, destination);
    }
    const entry = end === "source" ? "milestones" : "saved";
    assert.throws(() => renameProjectionTreeSync(source, destination), new RegExp(`[.]gsd/${entry}.*is a link`), "name the linked folder");
    assert.ok(existsSync(source));
    assert.deepEqual(readdirSync(other), []);
  });
}

test("writers check the path through the project link as well as the real root", (t) => {
  const { local, root, other } = stateProject(t, true);
  mkdirSync(join(root, "runtime"));
  linkFolder(other, join(root, "runtime", "records"));
  assert.throws(() => saveJsonFile(join(local, "runtime", "records", "value.json"), 1), /\.gsd\/runtime\/records.*is a link/);
  assert.deepEqual(readdirSync(other), []);
});

test("writers check state names before collapsing path components", (t) => {
  const { root } = stateProject(t);
  assert.throws(() => atomicWriteSync(root + "/runtime/../value", "1"), /\.\.` cannot be used as a file name/);
  assert.deepEqual(readdirSync(root), []);
});

test("a nested .gsd name keeps the outer state boundary", (t) => {
  const { root, other } = stateProject(t);
  linkFolder(other, join(root, "runtime"));
  assert.throws(() => saveJsonFile(join(root, "runtime", ".gsd", "value.json"), 1), /\.gsd\/runtime.*is a link/);
  assert.deepEqual(readdirSync(other), []);
});

test("a worktree can link its state root to the project state", (t) => {
  const { root } = stateProject(t);
  const worktree = join(root, "worktrees", "M001");
  mkdirSync(worktree, { recursive: true });
  linkFolder(root, join(worktree, ".gsd"));
  assert.doesNotThrow(() => saveJsonFile(join(worktree, ".gsd", "value.json"), 1), "allow a worktree state root");
  assert.equal(readFileSync(join(root, "value.json"), "utf8"), "1\n");
});

test("writers check the current project's resolved state on another disk", (t) => {
  const previous = process.cwd();
  t.after(() => process.chdir(previous));
  const { base, local, other } = stateProject(t);
  const state = join(base, "state");
  mkdirSync(state);
  rmdirSync(local);
  linkFolder(state, local);
  linkFolder(other, join(state, "runtime"));
  process.chdir(base);
  assert.throws(() => saveJsonFile(join(realpathSync.native(local), "runtime", "value"), 1), /\.gsd\/runtime.*is a link/);
  assert.deepEqual(readdirSync(other), []);
});

test("quarantine checks the generated folder before copying", (t) => {
  const { root, other } = stateProject(t);
  const file = join(root, "entry");
  writeFileSync(file, "original");
  const dir = join(root, "quarantine");
  mkdirSync(dir);
  t.mock.timers.enable({ apis: ["Date"], now: 0 });
  linkFolder(other, join(dir, "1970-01-01T00-00-00-000Z"));
  assert.throws(() => moveProjectionFileToQuarantineSync(file, dir), /\.gsd\/quarantine\/1970.*is a link/);
  assert.deepEqual(readdirSync(other), []);
  assert.equal(readFileSync(file, "utf8"), "original");
});

test("writers recognize a resolved projects folder under GSD_STATE_DIR", (t) => {
  const { base, other } = stateProject(t);
  process.env.GSD_STATE_DIR = join(base, "state");
  mkdirSync(process.env.GSD_STATE_DIR);
  const projects = join(base, "storage");
  mkdirSync(join(projects, "project"), { recursive: true });
  linkFolder(projects, join(process.env.GSD_STATE_DIR, "projects"));
  const root = realpathSync.native(join(projects, "project"));
  linkFolder(other, join(root, "runtime"));
  assert.throws(() => saveJsonFile(join(root, "runtime", "value"), 1), /\.gsd\/runtime.*is a link/);
  assert.deepEqual(readdirSync(other), []);
});

test("a linked quarantine folder is refused before choosing a destination", (t) => {
  const { root, other } = stateProject(t);
  const dir = join(root, "quarantine");
  linkFolder(other, dir);
  assert.throws(() => moveProjectionFileToQuarantineSync(join(root, "absent"), dir), /\.gsd\/quarantine.*is a link/);
});

test("atomic writes through linked state keep the database maintenance check", async (t) => {
  const { local, root } = stateProject(t, true);
  writeFileSync(join(root, "gsd.db"), "");
  const beforeClaim = t.mock.fn();
  _setProjectionMutationBeforeClaimForTest(beforeClaim);
  t.after(() => _setProjectionMutationBeforeClaimForTest(null));
  const file = join(local, "runtime", "value");
  atomicWriteSync(file, "1");
  assert.equal(beforeClaim.mock.callCount(), 1, "check before a sync write");
  await atomicWriteAsync(file, "2");
  assert.equal(beforeClaim.mock.callCount(), 2, "check before an async write");
  removeProjectionFileSync(file);
  assert.equal(beforeClaim.mock.callCount(), 3, "check before removal");
});

for (const linked of [false, true]) {
  test(`projection moves support ${linked ? "linked" : "local"} state`, (t) => {
    const { local, root } = stateProject(t, linked);
    writeFileSync(join(root, "gsd.db"), "");
    const source = join(local, "milestones");
    const moved = join(local, "milestones.migrating");
    mkdirSync(join(source, "M001"), { recursive: true });
    assert.doesNotThrow(() => renameProjectionTreeSync(source, moved), "move a project folder");
    assert.ok(existsSync(join(moved, "M001")));
    assert.doesNotThrow(() => retireProjectionTreeSync(moved, join(local, "saved"), () => true), "retire a project folder");
    assert.ok(!existsSync(moved));
  });
}

for (const linked of [false, true]) {
  test(`existing worktree with a linked container under ${linked ? "projects" : ".gsd"}`, (t) => {
    const { root, other } = stateProject(t, linked);
    linkFolder(other, join(root, "worktrees"));
    const state = join(root, "worktrees", "M001", ".gsd");
    mkdirSync(state, { recursive: true });
    const file = join(state, "value");
    assert.doesNotThrow(() => saveJsonFile(file, 1), "write in an existing worktree");
    assert.equal(readFileSync(file, "utf8"), "1\n");
    linkFolder(root, join(state, "records"));
    assert.throws(() => saveJsonFile(join(state, "records", "value"), 1), /[.]gsd\/records.*is a link/);
  });
}

for (const linked of [false, true]) {
  test(`directory changes and quarantine support ${linked ? "linked" : "local"} state`, (t) => {
    const { local, root } = stateProject(t, linked);
    const dir = join(local, "runtime", "records");
    assert.doesNotThrow(() => createProjectionDirectorySync(dir), "create the project folder");
    const file = join(dir, "entry");
    writeFileSync(file, "original");
    const saved = moveProjectionFileToQuarantineSync(file, join(local, "quarantine"));
    assert.ok(saved && !existsSync(file), "move the file");
    assert.equal(readFileSync(saved, "utf8"), "original");
    removeProjectionTreeSync(dir);
    assert.ok(!existsSync(join(root, "runtime", "records")), "remove the empty directory");
  });
}

for (const [name, write] of Object.entries(writers)) {
  test(`${name} replaces one hard-linked name`, async (t) => {
    const { root, other } = stateProject(t);
    const file = join(root, "STATE.md");
    const copy = join(other, "copy");
    writeFileSync(file, "original");
    linkSync(file, copy);
    await assert.doesNotReject(async () => write(file), "replace just the chosen name");
    assert.equal(readFileSync(file, "utf8").trim(), "1");
    assert.equal(readFileSync(copy, "utf8"), "original");
  });
}

test("projection removal unlinks one hard-linked name", (t) => {
  const { root, other } = stateProject(t);
  const file = join(root, "entry");
  const copy = join(other, "copy");
  writeFileSync(file, "original");
  linkSync(file, copy);
  assert.doesNotThrow(() => removeProjectionFileSync(file), "remove just one name");
  assert.ok(!existsSync(file));
  assert.equal(readFileSync(copy, "utf8"), "original");
});

for (const operation of ["sync", "async", "remove", "directory", "tree", "rename", "retire"]) {
  test(`a link introduced during the maintenance claim stops ${operation}`, async (t) => {
    const { root, other } = stateProject(t);
    const dir = join(root, "runtime");
    const file = join(dir, "value");
    writeFileSync(join(other, "value"), "original");
    _setProjectionMutationBeforeClaimForTest(() => linkFolder(other, dir));
    t.after(() => _setProjectionMutationBeforeClaimForTest(null));
    await assert.rejects(async () => {
      switch (operation) {
        case "sync": return atomicWriteSync(file, "new");
        case "async": return atomicWriteAsync(file, "new");
        case "remove": return removeProjectionFileSync(file);
        case "directory": return createProjectionDirectorySync(join(dir, "new"));
        case "tree": return removeProjectionTreeSync(dir);
        case "rename": return renameProjectionTreeSync(dir, join(root, "saved"));
        case "retire": return retireProjectionTreeSync(dir, join(root, "saved"), () => true);
      }
    }, /[.]gsd\/runtime.*is a link/, "check after the maintenance claim");
    assert.equal(readFileSync(join(other, "value"), "utf8"), "original");
    assert.deepEqual(readdirSync(other), ["value"]);
  });
}
