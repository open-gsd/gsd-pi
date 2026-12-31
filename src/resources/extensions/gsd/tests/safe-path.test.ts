// gsd-pi — Behavior test: the checks a name and a path pass before a delete.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { test, type TestContext } from "node:test";

import { isInsideFolder, isPlainRelativePath, isSafePathSegment, isSamePath, isStrictlyBelow } from "../safe-path.ts";

function makeRoot(t: TestContext): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "gsd-safe-path-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "container", "child", "grandchild"), { recursive: true });
  mkdirSync(join(root, "beside"));
  return root;
}

test("names in use today are safe on every platform", () => {
  const names = [
    "M001", "M001-abc123", "M001-S01", "S01-replan", "S-BASE", "feature_1", "parallel-research",
    "_milestone", "15", "release 1.2", "M001.legacy", "M001-café", "..notes", "nullable", "com10", "console",
  ];
  for (const name of names) {
    for (const platform of ["win32", "linux", "darwin"] as const) {
      assert.equal(isSafePathSegment(name, platform), true, `${name} on ${platform}`);
    }
  }
});

test("a name with a separator is refused on every platform", () => {
  for (const separator of ["/", "\\"]) {
    for (const name of [`a${separator}b`, `${separator}a`, `a${separator}`, separator, `..${separator}a`, `a${separator}..`]) {
      for (const platform of ["win32", "linux", "darwin"] as const) {
        assert.equal(isSafePathSegment(name, platform), false, `${name} on ${platform}`);
      }
    }
  }
});

test("a name that is no folder name of its own is refused on every platform", () => {
  for (const name of ["", ".", "..", "a\0b", "a\nb"]) {
    for (const platform of ["win32", "linux", "darwin"] as const) {
      assert.equal(isSafePathSegment(name, platform), false, `${JSON.stringify(name)} on ${platform}`);
    }
  }
});

test("a name Windows reserves or rewrites is refused on Windows only", () => {
  for (const name of ["NUL", "nul", "con", "Aux", "PRN", "COM1", "lpt9", "COM¹", "CONIN$", "NUL.txt", "NUL .txt", "C:", "C:name", "a:b", "a*", "name.", "name ", "..."]) {
    assert.equal(isSafePathSegment(name, "win32"), false, `${name} on win32`);
    assert.equal(isSafePathSegment(name, "linux"), true, `${name} on linux`);
  }
});

test("a plain relative path has the same meaning on every system", () => {
  for (const value of ["a", "a/", "a/b.md", "./a", "a//b", ".gsd/workflows/reviews/", "a\\b", "..notes/a"]) assert.equal(isPlainRelativePath(value), true, value);
  for (const value of ["", ".", "./", "/", "/a", "\\a", "\\\\host\\a", "//host/a", "C:\\a", "c:/a", "C:a", "..", "../a", "a/..", "a/../../b", "a\\..\\..\\b", "a/\0", 5, null, undefined]) {
    assert.equal(isPlainRelativePath(value), false, String(value));
  }
});

test("a value inside a folder stays there, also through links", (t) => {
  const root = makeRoot(t);
  const folder = join(root, "container");
  symlinkSync(join(root, "beside"), join(folder, "out"), "junction");
  symlinkSync(join(folder, "child"), join(folder, "in"), "junction");
  symlinkSync(join(root, "missing"), join(folder, "nowhere"), "junction");
  for (const value of ["child", "child/new/file.md", "in/grandchild", "new/"]) assert.equal(isInsideFolder(folder, value), true, value);
  for (const value of ["./", "../beside", join(folder, "child"), "out", "out/new", "nowhere", "nowhere/new"]) assert.equal(isInsideFolder(folder, value), false, value);
});

test("only a path strictly below the root is below it", (t) => {
  const root = makeRoot(t);
  const container = join(root, "container");

  assert.equal(isStrictlyBelow(container, join(container, "child")), true);
  assert.equal(isStrictlyBelow(container, join(container, "child", "grandchild")), true);
  assert.equal(isStrictlyBelow(container, join(container, "..not-there")), true, "a path that does not exist yet");
  assert.equal(isStrictlyBelow(container, join(container, "missing", "leaf")), true);

  assert.equal(isStrictlyBelow(container, container), false, "the root itself");
  assert.equal(isStrictlyBelow(container, container + sep), false);
  assert.equal(isStrictlyBelow(container, `${container}/child/..`), false);
  assert.equal(isStrictlyBelow(container, root), false, "the parent");
  assert.equal(isStrictlyBelow(container, join(root, "beside")), false);
  assert.equal(isStrictlyBelow(container, `${container}-extra`), false, "a sibling with the same prefix");
  assert.equal(isStrictlyBelow(container, join(container, "a\0b")), false, "a path that cannot be read");
});

test("links are resolved on both sides", (t) => {
  const root = makeRoot(t);
  const container = join(root, "container");
  symlinkSync(join(root, "beside"), join(container, "link-out"), "junction");
  symlinkSync(container, join(root, "alias"), "junction");

  assert.equal(isStrictlyBelow(container, join(container, "link-out")), false);
  assert.equal(isStrictlyBelow(container, join(container, "link-out", "missing")), false);
  assert.equal(isStrictlyBelow(join(root, "alias"), join(container, "child")), true);
  assert.equal(isStrictlyBelow(container, join(root, "alias", "child")), true);
  assert.equal(isStrictlyBelow(container, join(root, "alias")), false);
  assert.equal(isSamePath(container, join(root, "alias")), true);
  assert.equal(isSamePath(join(container, "missing"), join(root, "alias", "missing")), true);
  assert.equal(isSamePath(container, join(container, "link-out")), false);
  assert.equal(isSamePath(join(container, "a\0b"), join(container, "a\0b")), false, "a path that cannot be read");
});

test("a folder on another drive is not below the root", (t) => {
  const root = makeRoot(t);
  const other = ["C:\\", "D:\\", "E:\\"].find((drive) => !root.startsWith(drive) && existsSync(drive));
  if (process.platform !== "win32" || !other) return t.skip("needs Windows with a second drive");
  assert.equal(isStrictlyBelow(root, other), false);
});

test(
  "case, slashes and the drive letter do not matter on Windows",
  { skip: process.platform === "win32" ? false : "Windows path spellings" },
  (t) => {
    const root = makeRoot(t);
    const container = join(root, "container");
    const otherCase = container[0]!.toLowerCase() + container.slice(1).toUpperCase();

    assert.equal(isStrictlyBelow(otherCase, join(container, "child")), true);
    assert.equal(isStrictlyBelow(container, join(otherCase, "MISSING")), true);
    assert.equal(isStrictlyBelow(container, otherCase), false);
    assert.equal(isStrictlyBelow(container, `${container}\\child`.replaceAll("\\", "/")), true);
    assert.equal(isStrictlyBelow(container, `\\\\?\\${container}`), false);
  },
);
