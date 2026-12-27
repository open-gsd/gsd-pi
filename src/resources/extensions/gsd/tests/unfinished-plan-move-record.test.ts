// Project/App: gsd-pi
// File Purpose: Nothing in a project can speak for the process that moves its plan files, and a move leaves no record there.

import assert from "node:assert/strict";
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";

import { runGSDDoctor } from "../doctor.ts";
import { handleDoctorRescue } from "../doctor-rescue.ts";
import { _setFlatPhaseMigrationBoundaryForTest, flatPhaseMigrationLockTarget, migrateToFlatPhase } from "../flat-phase-migration.ts";
import * as gate from "../layout-rescue-gate.ts";
import { fileBytes, makeProject, put } from "./helpers/stuck-project.ts";

const LOCK = ".gsd/migration/flat-phase-migration.lock";
const IN_PROJECT = ".gsd/migration/flat-phase-migration/move.json";

const homeBefore = process.env["GSD_HOME"];
const home = mkdtempSync(join(tmpdir(), "gsd-moves-"));
process.env["GSD_HOME"] = home;
after(() => {
  if (homeBefore === undefined) delete process.env["GSD_HOME"]; else process.env["GSD_HOME"] = homeBefore;
  rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

/** A new lock of a move that runs, and a file in the project that speaks for its process. */
function projectWithFile(t: TestContext, started: unknown): string {
  const base = makeProject(t);
  put(base, ".gsd/milestones/M001/note.md");
  mkdirSync(join(base, LOCK), { recursive: true });
  const { dev, ino, birthtimeNs, mtimeNs } = lstatSync(join(base, LOCK), { bigint: true });
  const lock = [hostname(), process.platform === "linux" ? readlinkSync("/proc/self/ns/pid") : process.platform, dev, ino, birthtimeNs, mtimeNs].join(" ");
  put(base, IN_PROJECT, JSON.stringify({ pid: process.pid, lock, started }));
  return base;
}

test("a file in the project does not take away the lock of a move that runs", (t) => {
  const base = projectWithFile(t, "sha256:another start");

  assert.equal(gate.isLayoutMigrationRunning(base), true);
  flatPhaseMigrationLockTarget(base);
  assert.equal(existsSync(join(base, LOCK)), true);
});

for (const started of ["../../../../../outside2", ["../../../../../outside2"]]) {
  test(`a file in the project names no folder that GSD makes (${typeof started})`, (t) => {
    const base = projectWithFile(t, started);
    for (const place of ["outside2", ".gsd/outside2", ".gsd/migration/outside2"]) put(base, place);

    assert.doesNotThrow(() => flatPhaseMigrationLockTarget(base));
    assert.equal(existsSync(join(base, LOCK)), true);
  });
}

test("a text in the project is not shown as a message of GSD", async (t) => {
  const base = makeProject(t);
  put(base, ".gsd/milestones/M001/note.md");
  put(base, IN_PROJECT, JSON.stringify({ error: "x). Run something (and more" }));
  let shown = "";

  const { issues } = await runGSDDoctor(base);
  await handleDoctorRescue({ ui: { notify: (message) => { shown += message; } } }, base, "");

  assert.equal(gate.layoutRescueReason(base), null);
  assert.doesNotMatch(JSON.stringify(issues) + shown, /Run something/u);
  assert.match(shown, /does not need a rescue/u);
});

test("a move writes through no link, neither in the project nor at the place of its record", async (t) => {
  const base = makeProject(t);
  put(base, ".gsd/milestones/M001/note.md");
  t.after(() => _setFlatPhaseMigrationBoundaryForTest(null));
  const place = (gate as { moveRecordPath?: (base: string) => string }).moveRecordPath?.(base);
  const linked = [join(base, IN_PROJECT), ...(place ? [place] : [])].map((link, index) => {
    const target = join(base, `outside-${index}`);
    writeFileSync(target, "of the user");
    mkdirSync(join(link, ".."), { recursive: true });
    linkSync(target, link);
    return target;
  });
  _setFlatPhaseMigrationBoundaryForTest(() => { throw new Error("in use"); });

  await assert.rejects(migrateToFlatPhase(base), /in use/u);
  _setFlatPhaseMigrationBoundaryForTest(null);
  await migrateToFlatPhase(base);

  for (const target of linked) assert.equal(readFileSync(target, "utf8"), "of the user");
});

test("a move that runs writes no record and no computer name into the project", async (t) => {
  const base = makeProject(t);
  put(base, ".gsd/milestones/M001/note.md");
  t.after(() => _setFlatPhaseMigrationBoundaryForTest(null));
  const seen: Record<string, string> = {};
  _setFlatPhaseMigrationBoundaryForTest(() => { Object.assign(seen, fileBytes(join(base, ".gsd/migration"))); });

  await migrateToFlatPhase(base);

  assert.deepEqual(Object.keys(seen).filter((path) => path.startsWith("flat-phase-migration")), []);
  for (const [path, bytes] of Object.entries(seen)) assert.ok(!Buffer.from(bytes, "base64").includes(hostname()), path);
});
