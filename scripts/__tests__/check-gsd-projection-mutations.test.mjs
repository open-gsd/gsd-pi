// Regression: the projection mutation gate must inspect files on Windows.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
