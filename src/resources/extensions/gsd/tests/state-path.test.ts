import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { statePath } from "../safe-path.ts";
import { linkFolder, stateProject } from "./helpers/state-project.ts";

test("state paths use the supplied real root and create nothing", (t) => {
  const { root } = stateProject(t, true);
  assert.equal(statePath(root, "file", "runtime", "note"), join(root, "runtime", "note"));
  assert.equal(existsSync(join(root, "runtime")), false);
  mkdirSync(join(root, "runtime"));
  assert.equal(statePath(root, "directory", "runtime"), join(root, "runtime"));
  assert.throws(() => statePath(root, "file", "runtime"), /is not a plain file/);
  assert.throws(() => statePath(root, "directory"), "the root itself is not an entry");
});

test("state paths require safe names before joining", (t) => {
  const { root } = stateProject(t);
  for (const name of ["", ".", "..", "a/b", "a\\b"]) {
    assert.throws(() => statePath(root, "file", "runtime", name, "note"), {
      message: "`" + name + "` cannot be used as a file name. GSD wrote nothing.",
    });
  }
});

test("state paths name the first link even if its target is inside the root", (t) => {
  const { root } = stateProject(t);
  mkdirSync(join(root, "other"));
  linkFolder(join(root, "other"), join(root, "activity"));
  assert.throws(() => statePath(root, "file", "activity", "entry"), {
    message: "`.gsd/activity` is a link. GSD keeps its own files inside the project's `.gsd` folder. Replace it with a real folder. To keep the state on another disk, link the whole `.gsd` folder.",
  });
});

test("state paths name dangling links and linked files", (t) => {
  const { root, other } = stateProject(t);
  linkFolder(join(other, "missing"), join(root, "runtime"));
  assert.throws(() => statePath(root, "file", "runtime", "note"), /\.gsd\/runtime.*is a link/);
  const file = join(root, "entry");
  writeFileSync(file, "entry");
  linkSync(file, join(other, "copy"));
  assert.throws(() => statePath(root, "file", "entry"), {
    message: "`.gsd/entry` has a second name (hard link). Replace it with a copy of its own.",
  });
});

test("state paths recheck real containment after the entry checks", (t) => {
  const { root, other } = stateProject(t);
  const file = join(root, "entry");
  writeFileSync(file, "entry");
  const native = realpathSync.native;
  t.mock.method(realpathSync, "native", (path: string) => path === file ? other : native(path));
  assert.throws(() => statePath(root, "file", "entry"), /entry.*(?:must be inside|is not a plain file)/);
});
