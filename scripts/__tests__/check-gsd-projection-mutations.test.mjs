// Regression: the projection mutation gate must inspect files on Windows.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import ts from "typescript";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

const repoRoot = resolve(import.meta.dirname, "../..");
const checker = join(repoRoot, "scripts/check-gsd-projection-mutations.mjs");

function runChecker(sourceRoot) {
  return spawnSync(process.execPath, [checker, sourceRoot], {
    cwd: repoRoot,
    encoding: "utf8",
  });
}

test("projection mutation gate finds a forbidden write", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gsd-projection-forbidden-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "unsafe.ts"), [
    'import { writeFileSync } from "node:fs";',
    'import { join } from "node:path";',
    "export function publish(base) {",
    '  writeFileSync(join(base, ".gsd", "STATE.md"), "unsafe");',
    "}",
    "",
  ].join("\n"));

  const result = runChecker(dir);

  assert.equal(result.status, 1, result.stderr || result.stdout);
  assert.match(result.stderr, /unsafe\.ts:\d+/);
});

test("projection mutation gate allows a write outside managed paths", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gsd-projection-allowed-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "safe.ts"), [
    'import { writeFileSync } from "node:fs";',
    'import { join } from "node:path";',
    "export function publish(base) {",
    '  writeFileSync(join(base, "notes.txt"), "ok");',
    "}",
    "",
  ].join("\n"));

  const result = runChecker(dir);

  assert.equal(result.status, 0, result.stderr || result.stdout);
});

test("projection mutation gate fails when it finds no source files", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gsd-projection-empty-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "tests"));

  const result = runChecker(dir);

  assert.notEqual(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stderr, /no source files/i);
});

function writeForbidden(dir, name) {
  writeFileSync(join(dir, name), [
    'import { writeFileSync } from "node:fs";',
    'writeFileSync(".gsd/STATE.md", "x");',
    "",
  ].join("\n"));
}

test("projection mutation gate finds a write imported with another drive letter case", {
  skip: process.platform !== "win32",
}, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gsd-projection-drive-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeForbidden(dir, "z.ts");
  const resolved = resolve(dir);
  const upperImport = `${resolved[0].toUpperCase()}${resolved.slice(1).replaceAll("\\", "/")}/z.js`;
  writeFileSync(join(dir, "a.ts"), `import "${upperImport}";\n`);
  const lowerRoot = `${resolved[0].toLowerCase()}${resolved.slice(1)}`;

  const result = runChecker(lowerRoot);

  assert.equal(result.status, 1, result.stderr || result.stdout);
  assert.match(result.stderr, /z\.ts:\d+/);
});

test("projection mutation gate finds a write imported with another file name case", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gsd-projection-case-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeForbidden(dir, "z.ts");
  if (!existsSync(join(dir, "Z.ts"))) {
    t.skip("file system is case-sensitive");
    return;
  }
  writeFileSync(join(dir, "a.ts"), 'import "./Z.js";\n');

  const result = runChecker(dir);

  assert.equal(result.status, 1, result.stderr || result.stdout);
  assert.match(result.stderr, /z\.ts:\d+/i);
});

test("projection mutation gate fails when two collected files share one source", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gsd-projection-dup-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const kelvin = "\u212A.ts";
  writeFileSync(join(dir, "k.ts"), "export const k = 1;\n");
  writeForbidden(dir, kelvin);
  const names = readdirSync(dir);
  if (!names.includes("k.ts") || !names.includes(kelvin)) {
    t.skip("file system keeps k and Kelvin sign apart");
    return;
  }
  const files = [join(dir, "k.ts"), join(dir, kelvin)];
  const program = ts.createProgram(files, {
    allowJs: false,
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    target: ts.ScriptTarget.ESNext,
  });
  if (program.getSourceFile(files[0]) !== program.getSourceFile(files[1])) {
    t.skip("TypeScript keeps k and Kelvin sign apart");
    return;
  }

  const result = runChecker(dir);

  assert.equal(result.status, 1, result.stderr || result.stdout);
  assert.match(result.stderr, /k\.ts/);
  assert.match(result.stderr, /\u212A\.ts/);
});
