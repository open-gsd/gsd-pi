// Project/App: gsd-pi
// File Purpose: `gsd headless doctor rescue` shows the plan, and with the printed consent repairs the project.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { closeDatabase } from "../resources/extensions/gsd/gsd-db.ts";
import { makeProject, put, putEqualTrees } from "../resources/extensions/gsd/tests/helpers/stuck-project.ts";

const resolver = new URL("../resources/extensions/gsd/tests/resolve-ts.mjs", import.meta.url).href;

function headless(base: string, ...args: string[]): { status: number | null; stdout: string } {
  const script = `
    const { parseHeadlessArgs, runHeadless } = await import(${JSON.stringify(new URL("../headless.ts", import.meta.url).href)});
    await runHeadless(parseHeadlessArgs(["node", "gsd", "headless", "doctor", "rescue", ...${JSON.stringify(args)}]));`;
  return spawnSync(process.execPath, [
    "--no-warnings", "--import", resolver, "--experimental-strip-types", "--input-type=module", "-e", script,
  ], { cwd: base, encoding: "utf8" });
}

test("gsd headless doctor rescue repairs a stuck project only with the printed consent", async (t) => {
  const base = makeProject(t);
  putEqualTrees(base);
  put(base, ".gsd/milestones.migrating/M001/richer.md");
  closeDatabase();

  const plan = headless(base);
  const consent = /--consent=\S+/u.exec(plan.stdout)?.[0] ?? "";

  assert.equal(plan.status, 1);
  assert.notEqual(consent, "", plan.stdout);
  assert.ok(plan.stdout.includes(`  gsd headless doctor rescue ${consent}`), plan.stdout);
  assert.doesNotMatch(plan.stdout, /\/gsd doctor rescue/u);
  assert.ok(existsSync(join(base, ".gsd/milestones/M001/note.md")));

  const repair = headless(base, consent);

  assert.equal(repair.status, 0, repair.stdout);
  assert.match(repair.stdout, /The project works again/u);
  assert.ok(existsSync(join(base, ".gsd/phases/01-foundation/01-ROADMAP.md")));
});
