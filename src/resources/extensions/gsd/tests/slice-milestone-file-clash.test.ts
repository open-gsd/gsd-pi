// Project/App: gsd-pi
// File Purpose: Regression test — on flat-phase projects, slice S<NN> of the
// milestone whose phase number is NN must not resolve to (and save over) the
// milestone's own NN-SUFFIX.md artifact.

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";

import { relSliceFile, resolveMilestoneFile, resolveSliceFile } from "../paths.ts";

function makeFixture(): { basePath: string; phaseDir: string; cleanup: () => void } {
  const basePath = mkdtempSync(join(tmpdir(), "slice-milestone-clash-"));
  const phaseDir = join(basePath, ".gsd", "phases", "02-m002");
  mkdirSync(phaseDir, { recursive: true });
  writeFileSync(join(phaseDir, "02-CONTEXT.md"), "# M002 milestone context\n", "utf-8");
  writeFileSync(join(phaseDir, "02-ROADMAP.md"), "# M002\n", "utf-8");
  return { basePath, phaseDir, cleanup: () => rmSync(basePath, { recursive: true, force: true }) };
}

test("flat-phase: slice S02 of M002 does not resolve to the milestone's 02-CONTEXT.md", (t) => {
  const { basePath, cleanup } = makeFixture();
  t.after(cleanup);

  assert.equal(resolveMilestoneFile(basePath, "M002", "CONTEXT"), join(basePath, ".gsd/phases/02-m002/02-CONTEXT.md"));
  assert.equal(resolveSliceFile(basePath, "M002", "S02", "CONTEXT"), null);
});

test("flat-phase: slice-scoped save path for S02 of M002 is 02-02-CONTEXT.md", (t) => {
  const { basePath, cleanup } = makeFixture();
  t.after(cleanup);

  assert.equal(relSliceFile(basePath, "M002", "S02", "CONTEXT"), ".gsd/phases/02-m002/02-02-CONTEXT.md");
});

test("flat-phase: an existing NN-MM slice file still wins", (t) => {
  const { basePath, phaseDir, cleanup } = makeFixture();
  t.after(cleanup);
  writeFileSync(join(phaseDir, "02-02-CONTEXT.md"), "# S02 context\n", "utf-8");

  assert.equal(resolveSliceFile(basePath, "M002", "S02", "CONTEXT"), join(phaseDir, "02-02-CONTEXT.md"));
});

test("flat-phase: a genuine plan-number-only legacy slice file still resolves", (t) => {
  const { basePath, phaseDir, cleanup } = makeFixture();
  t.after(cleanup);
  writeFileSync(join(phaseDir, "03-PLAN.md"), "# legacy S03 plan\n", "utf-8");

  assert.equal(resolveSliceFile(basePath, "M002", "S03", "PLAN"), join(phaseDir, "03-PLAN.md"));
});
