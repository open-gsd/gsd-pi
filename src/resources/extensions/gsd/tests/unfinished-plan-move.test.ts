// Project/App: gsd-pi
// File Purpose: A start either finishes the move from .gsd/milestones to .gsd/phases, or says that it did not and
// names a way that works. Doctor and the rescue then know the same state.

import assert from "node:assert/strict";
import { execFile, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { runGSDDoctor } from "../doctor.ts";
import { handleDoctorRescue } from "../doctor-rescue.ts";
import { _setFlatPhaseMigrationBoundaryForTest, flatPhaseMigrationLockTarget, migrateToFlatPhase, needsFlatPhaseMigration } from "../flat-phase-migration.ts";
import { closeDatabase, openDatabase } from "../gsd-db.ts";
import { isLayoutMigrationRunning, layoutRescueReason, layoutStuckReason, moveLockIdentity, moveRecordPath } from "../layout-rescue-gate.ts";
import { processStartIdentity } from "../process-start-identity.ts";
import { startSession } from "./helpers/start-session.ts";
import { fileBytes, makeProject, put } from "./helpers/stuck-project.ts";

const LOCK = ".gsd/migration/flat-phase-migration.lock";
const ENDED = `sha256:${"0".repeat(64)}`;
const UNFINISHED = /GSD did not finish the move of the plan files to \.gsd\/phases \((.+)\)/u;
// A start that waits for a dead process would wait for minutes.
const SOON = { timeout: 120_000 };

const homeBefore = process.env["GSD_HOME"];
const home = mkdtempSync(join(tmpdir(), "gsd-moves-"));
process.env["GSD_HOME"] = home;
after(() => {
  if (homeBefore === undefined) delete process.env["GSD_HOME"]; else process.env["GSD_HOME"] = homeBefore;
  rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
});

/** A project from before the move, with files of the user in both plan folders. */
function makeNested(t: TestContext): { base: string; before: Record<string, string> } {
  const base = makeProject(t);
  t.after(() => _setFlatPhaseMigrationBoundaryForTest(null));
  put(base, ".gsd/milestones/M001/note.md", "of the old folder\n");
  put(base, ".gsd/phases/loose.md", "only in phases\n");
  return { base, before: planFiles(base) };
}

const planFiles = (base: string): Record<string, string> => Object.fromEntries(["milestones", "phases"].filter((tree) => existsSync(join(base, ".gsd", tree))).flatMap((tree) =>
  Object.entries(fileBytes(join(base, ".gsd", tree))).map(([path, bytes]) => [`${tree}/${path}`, bytes])));

/** The arguments and options of a process that moves the plan files, after `first`. */
function mover(base: string, first: string): [string[], { encoding: "utf8"; cwd: string }] {
  const script = `
    const url = (path) => new URL(path, ${JSON.stringify(new URL("../", import.meta.url).href)}).href;
    const { openDatabase } = await import(url("gsd-db.ts"));
    const { _setFlatPhaseMigrationBoundaryForTest, migrateToFlatPhase } = await import(url("flat-phase-migration.ts"));
    openDatabase(${JSON.stringify(join(base, ".gsd/gsd.db"))});
    ${first}
    await migrateToFlatPhase(${JSON.stringify(base)});
    console.log("moved");`;
  return [
    ["--no-warnings", "--import", new URL("./resolve-ts.mjs", import.meta.url).href, "--experimental-strip-types", "--input-type=module", "-e", script],
    { encoding: "utf8", cwd: fileURLToPath(new URL("../../../../../", import.meta.url)) },
  ];
}

/** Run the move in another process, and end that process the hard way at `stage` of `folder`. Its lock stays. */
function killMove(base: string, stage: string, folder: string, lockStays = true): void {
  closeDatabase();
  const { stdout, stderr } = spawnSync(process.execPath, ...mover(base, `_setFlatPhaseMigrationBoundaryForTest((stage, path) => {
      if (stage === ${JSON.stringify(stage)} && path === ${JSON.stringify(join(base, ".gsd", folder))}) process.kill(process.pid, "SIGKILL");
    });`));
  assert.equal(stdout, "", stderr);
  assert.equal(existsSync(join(base, LOCK)), lockStays, "the lock of the killed process");
  openDatabase(join(base, ".gsd/gsd.db"));
}

function assertMoved(base: string, before: Record<string, string>): void {
  assert.equal(needsFlatPhaseMigration(base), false);
  assert.ok(existsSync(join(base, ".gsd/phases/01-foundation/01-ROADMAP.md")));
  for (const left of [".gsd/milestones.migrating", ".gsd-backups/move.json", LOCK]) assert.equal(existsSync(join(base, left)), false, left);
  assert.equal(existsSync(moveRecordPath(base)), false, "the record");
  assertKept(base, before);
}

/** Every plan file from before is in a backup with the same bytes. */
function assertKept(base: string, before: Record<string, string>): void {
  const kept = new Set(Object.values(fileBytes(join(base, ".gsd-backups"))));
  for (const [path, bytes] of Object.entries(before)) assert.ok(kept.has(bytes), path);
}

async function rescue(base: string, args = ""): Promise<{ ok: boolean; text: string }> {
  let text = "";
  const ok = await handleDoctorRescue({ ui: { notify: (message) => { text = message; } } }, base, args);
  return { ok, text };
}

/** Doctor names the rescue, and the rescue takes the project and makes it work. */
async function assertRescueWorks(base: string, before: Record<string, string>, why: RegExp): Promise<void> {
  const [issue, ...more] = (await runGSDDoctor(base)).issues.filter(({ code }) => code === "layout_rescue_required");
  assert.match(issue?.message ?? "", why);
  assert.match(issue!.message, /Run \/gsd doctor rescue/u);
  assert.deepEqual(more, []);
  const plan = await rescue(base);
  assert.match(plan.text, why);
  const result = await rescue(base, /--consent=\S+/u.exec(plan.text)![0]);
  assert.equal(result.ok, true, result.text);
  assert.equal(existsSync(moveRecordPath(base)), false, "the record");
  assert.equal(needsFlatPhaseMigration(base), false);
  assert.ok(existsSync(join(base, ".gsd/phases/01-foundation/01-ROADMAP.md")));
  assertKept(base, before);
  assert.match((await rescue(base)).text, /does not need a rescue/u);
  assert.deepEqual((await runGSDDoctor(base)).issues.filter(({ code }) => code === "layout_rescue_required"), []);
}

test("the first start finishes the move, and the second start changes no plan file", SOON, async (t) => {
  const { base, before } = makeNested(t);

  assert.deepEqual((await startSession(base)).filter((message) => /two file layouts|the plan files/u.test(message)), []);

  assertMoved(base, before);
  const after = planFiles(base);
  assert.deepEqual((await startSession(base)).filter((message) => /two file layouts|the plan files/u.test(message)), []);
  assert.deepEqual(planFiles(base), after);
});

for (const [name, stage, folder] of [
  ["when the old folder is aside", "after-move", "milestones"],
  ["when phases/ is gone", "after-remove", "phases"],
  ["after the render", "before-remove", "milestones.migrating"],
] as const) {
  test(`a move that was killed ${name} is finished by the next start`, SOON, async (t) => {
    const { base, before } = makeNested(t);
    killMove(base, stage, folder);
    assert.equal(isLayoutMigrationRunning(base), false, "the process has ended");

    await migrateToFlatPhase(base);

    assertMoved(base, before);
  });

  test(`doctor and the rescue know a move that was killed ${name}`, SOON, async (t) => {
    const { base, before } = makeNested(t);
    killMove(base, stage, folder);
    assert.equal(layoutStuckReason(base), null, "the next start may go on with it");

    await assertRescueWorks(base, before, UNFINISHED);
  });
}

test("two starts at once after a kill finish one move", SOON, async (t) => {
  const { base, before } = makeNested(t);
  killMove(base, "after-remove", "phases");
  closeDatabase();
  // Both are ready before one of them looks at the old lock.
  const ready = `
    const fs = await import("node:fs");
    fs.writeFileSync(${JSON.stringify(base)} + "/ready-" + process.pid, "");
    while (fs.readdirSync(${JSON.stringify(base)}).filter((name) => name.startsWith("ready-")).length < 2);`;

  const both = await Promise.all([0, 1].map(() => promisify(execFile)(process.execPath, ...mover(base, ready))));

  assert.deepEqual(both.map(({ stdout }) => stdout), ["moved\n", "moved\n"]);
  openDatabase(join(base, ".gsd/gsd.db"));
  assertMoved(base, before);
});

test("a start that cannot finish the move says so once, and doctor and the rescue know it", SOON, async (t) => {
  const { base, before } = makeNested(t);
  _setFlatPhaseMigrationBoundaryForTest((stage, path) => {
    if (stage === "before-remove" && path === join(base, ".gsd/phases")) throw new Error("the disk is full");
  });

  for (let start = 0; start < 2; start++) {
    const shown = (await startSession(base)).filter((message) => /the disk is full/u.test(message));
    assert.equal(shown.length, 1, shown.join("\n"));
    assert.match(shown[0]!, UNFINISHED);
    assert.match(shown[0]!, /Run \/gsd doctor rescue \(without a session: gsd headless doctor rescue\)/u);
    assert.deepEqual(planFiles(base), before, "the roll-back brought both folders back");
  }
  _setFlatPhaseMigrationBoundaryForTest(null);

  await assertRescueWorks(base, before, /the disk is full/u);
});

test("a start that cannot remove the old folder at the end says so, and the next start finishes", SOON, async (t) => {
  const { base, before } = makeNested(t);
  _setFlatPhaseMigrationBoundaryForTest((stage, path) => {
    if (stage === "before-remove" && path === join(base, ".gsd/milestones.migrating")) throw new Error("in use");
  });

  await assert.rejects(migrateToFlatPhase(base), /did not finish.*milestones\.migrating could not be removed.*Run \/gsd doctor rescue/u);
  _setFlatPhaseMigrationBoundaryForTest(null);
  await migrateToFlatPhase(base);

  assertMoved(base, before);
});

test("a start that failed once is finished by the next one", SOON, async (t) => {
  const { base, before } = makeNested(t);
  _setFlatPhaseMigrationBoundaryForTest(() => { throw new Error("the disk is full"); });
  await startSession(base);
  _setFlatPhaseMigrationBoundaryForTest(null);

  await startSession(base);

  assertMoved(base, before);
});

/** A new lock, and the record that its process left. */
function lockOf(base: string, change: (record: Record<string, unknown>) => unknown): void {
  mkdirSync(join(base, LOCK), { recursive: true });
  const { pid } = spawnSync(process.execPath, ["-e", ""]);
  const record = change({ pid, lock: moveLockIdentity(base), started: ENDED });
  mkdirSync(join(moveRecordPath(base), ".."), { recursive: true });
  if (record) writeFileSync(moveRecordPath(base), JSON.stringify(record));
}

for (const [name, running, change] of [
  ["the process that ended", false, (record) => record],
  ["an ended process whose number another process has now", false, (record) => ({ ...record, pid: process.pid })],
  ["a process that still runs", true, (record) => ({ ...record, pid: process.pid, started: processStartIdentity(process.pid) })],
  ["a later process, which made a new lock", true, (record) => ({ ...record, lock: ENDED })],
  ["a process that nobody can tell", true, (record) => ({ ...record, started: null })],
  ["a list in the place of the start", true, (record) => ({ ...record, started: [ENDED] })],
  ["a text in the place of the number", true, (record) => ({ ...record, pid: String(record["pid"]) })],
  ["a number that is no process", true, (record) => ({ ...record, pid: -1 })],
  ["a process that left no record", true, () => null],
] as ReadonlyArray<readonly [string, boolean, (record: Record<string, unknown>) => unknown]>) {
  test(`a new lock of ${name} ${running ? "still counts as a" : "is no"} running move, and is ${running ? "kept" : "taken away"}`, (t) => {
    const base = makeProject(t);
    lockOf(base, change);

    assert.equal(isLayoutMigrationRunning(base), running);
    flatPhaseMigrationLockTarget(base);
    assert.equal(existsSync(join(base, LOCK)), running);
  });
}

test("a lock that another start made in the meantime stays", (t) => {
  const { base } = makeNested(t);
  lockOf(base, (record) => record);
  _setFlatPhaseMigrationBoundaryForTest((stage) => {
    if (stage !== "before-remove") return;
    rmSync(join(base, LOCK), { recursive: true });
    mkdirSync(join(base, LOCK));
  });

  flatPhaseMigrationLockTarget(base);

  assert.equal(existsSync(join(base, LOCK)), true);
  assert.equal(isLayoutMigrationRunning(base), true);
});

for (const stage of ["before-remove", "after-remove"] as const) {
  test(`a start that is killed while it takes an old lock away (${stage}) holds nothing up`, SOON, async (t) => {
    const { base, before } = makeNested(t);
    lockOf(base, (record) => record);
    killMove(base, stage, "migration/flat-phase-migration", stage === "before-remove");
    assert.equal(isLayoutMigrationRunning(base), false);

    await migrateToFlatPhase(base);

    assertMoved(base, before);
  });
}

test("an error while an old lock is taken away is said, and the next start and the rescue still work", SOON, async (t) => {
  const { base, before } = makeNested(t);
  lockOf(base, (record) => record);
  _setFlatPhaseMigrationBoundaryForTest((stage, path) => {
    if (stage === "before-remove" && path === join(base, ".gsd/migration/flat-phase-migration")) throw new Error("the lock is in use");
  });

  assert.equal((await startSession(base)).filter((message) => /did not finish the move.*the lock is in use/u.test(message)).length, 1);

  _setFlatPhaseMigrationBoundaryForTest(null);
  assert.equal(isLayoutMigrationRunning(base), false);
  await assertRescueWorks(base, before, UNFINISHED);
});

test("a copy of a stopped project carries no record", SOON, async (t) => {
  const { base } = makeNested(t);
  killMove(base, "after-move", "milestones");
  closeDatabase();
  const copy = `${base}/copy`;
  cpSync(join(base, ".gsd"), join(copy, ".gsd"), { recursive: true });
  openDatabase(join(copy, ".gsd/gsd.db"));

  assert.equal(isLayoutMigrationRunning(copy), true, "a new lock that nobody knows");
  rmSync(join(copy, LOCK), { recursive: true });
  assert.equal(layoutRescueReason(copy), null);
});

for (const database of ["closed", "missing", "empty", "damaged"]) {
  test(`doctor does not name the rescue for a stopped move with a ${database} database`, SOON, async (t) => {
    const { base } = makeNested(t);
    killMove(base, "after-move", "milestones");
    closeDatabase();
    const path = join(base, ".gsd/gsd.db");
    if (database !== "closed") for (const end of ["", "-wal", "-shm"]) rmSync(path + end, { force: true });
    if (database === "empty") { openDatabase(path); closeDatabase(); }
    if (database === "damaged") writeFileSync(path, "no database");

    assert.equal(layoutRescueReason(base), null);
    // Doctor opens the database itself. A damaged one stays in use on Windows, and the clean-up would wait for it.
    if (database === "missing" || database === "empty") assert.deepEqual((await runGSDDoctor(base)).issues.filter(({ code }) => code === "layout_rescue_required"), []);
  });
}

test("a link stops the move: start and doctor give the reason, and do not name the rescue, which refuses links", SOON, async (t) => {
  const { base } = makeNested(t);
  mkdirSync(join(base, "elsewhere"));
  symlinkSync(join(base, "elsewhere"), join(base, ".gsd/milestones/M001/shared"), "junction");

  const shown = (await startSession(base)).filter((message) => UNFINISHED.test(message));
  const issues = (await runGSDDoctor(base)).issues.filter(({ code }) => code === "layout_rescue_required").map(({ message }) => message);

  assert.equal(shown.length, 1);
  assert.match(shown[0]!, /shared is a link.*It tries again at every start\.$/u);
  assert.deepEqual(issues, shown);
  assert.match((await rescue(base)).text, /did not start:.*shared is a link/u);
});

test("the reason is one line of limited length", SOON, async (t) => {
  const { base } = makeNested(t);
  _setFlatPhaseMigrationBoundaryForTest(() => { throw new Error(`first\nsecond\u001b[31m\u2028${"x".repeat(5_000)}`); });

  const shown = (await startSession(base)).filter((message) => UNFINISHED.test(message));

  assert.equal(shown.length, 1);
  assert.match(shown[0]!, /\(first second \[31m x+\)/u);
  assert.ok(shown[0]!.length < 1_000);
  assert.ok(layoutRescueReason(base)!.length < 700);
});

for (const [name, block] of [
  ["the folder of the records", () => writeFileSync(join(process.env["GSD_HOME"]!, "moves"), "a file")],
  ["the record", (base: string) => mkdirSync(join(moveRecordPath(base), "in the way"), { recursive: true })],
] as ReadonlyArray<readonly [string, (base: string) => void]>) {
  test(`the move works when ${name} cannot be written, and a failure is said without the rescue`, SOON, async (t) => {
    const { base, before } = makeNested(t);
    rmSync(join(process.env["GSD_HOME"]!, "moves"), { recursive: true, force: true });
    t.after(() => rmSync(join(process.env["GSD_HOME"]!, "moves"), { recursive: true, force: true }));
    block(base);
    _setFlatPhaseMigrationBoundaryForTest(() => { throw new Error("in use"); });
    const shown = (await startSession(base)).filter((message) => UNFINISHED.test(message));
    assert.equal(shown.length, 1);
    assert.match(shown[0]!, /\(in use\)\. It tries again at every start\.$/u);
    assert.match((await rescue(base)).text, /does not need a rescue/u);
    _setFlatPhaseMigrationBoundaryForTest(null);

    await migrateToFlatPhase(base);

    assert.equal(needsFlatPhaseMigration(base), false);
    assertKept(base, before);
  });
}

test("a start that waits for another process says so", SOON, async (t) => {
  const { base, before } = makeNested(t);
  mkdirSync(join(base, LOCK), { recursive: true });
  const release = setTimeout(() => rmSync(join(base, LOCK), { recursive: true }), 6_000);
  t.after(() => clearTimeout(release));

  const shown = await startSession(base);

  assert.equal(shown.filter((message) => /Another GSD process is moving the plan files/u.test(message)).length, 1);
  assertMoved(base, before);
});
