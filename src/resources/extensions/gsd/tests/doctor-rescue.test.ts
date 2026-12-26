// Project/App: gsd-pi
// File Purpose: /gsd doctor rescue on real projects: the plan and its consent, the checked copy, the refusals,
// and every stop. No test may end with a user file that exists nowhere.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { atomicWriteSync } from "../atomic-write.ts";
import { handleDoctor } from "../commands-handlers.ts";
import { registerAutoWorker } from "../db/auto-workers.ts";
import { _setRescueHooksForTest, handleDoctorRescue } from "../doctor-rescue.ts";
import { runGSDDoctor } from "../doctor.ts";
import { migrateToFlatPhase, needsFlatPhaseMigration } from "../flat-phase-migration.ts";
import { _getAdapter, closeDatabase, insertMilestone, insertSlice, isDbAvailable, openDatabase } from "../gsd-db.ts";
import { layoutRescueReason } from "../layout-rescue-gate.ts";
import { fileBytes, makeProject, put, putEqualTrees } from "./helpers/stuck-project.ts";

const windows = process.platform === "win32";
const resolver = new URL("./resolve-ts.mjs", import.meta.url).href;

/** Both nested trees with different files, an open record, a journal and a planning file. */
function makeStuck(t: TestContext, options?: { bound?: boolean; folder?: string }): string {
  const base = makeProject(t, options);
  t.after(() => _setRescueHooksForTest({}));
  putEqualTrees(base);
  put(base, ".gsd/milestones.migrating/M001/richer.md", "only in the second tree\n");
  put(base, ".gsd/milestones/M001/mine.md", "only in the first tree\n");
  put(base, ".gsd/notes/mine.md", "a note\n");
  put(base, ".gsd/.gsd-projection-remove-x/left.md", "in a leftover folder\n");
  put(base, ".gsd/migration/unbound-projection-evidence.json", JSON.stringify([
    { logicalPath: "milestones.migrating", evidencePath: ".gsd-projection-remove-x", transition: "retained" },
  ]));
  put(base, ".gsd/migration/projection-mutations/old.json", JSON.stringify({ operation: "remove-file", logicalPath: "notes/mine.md" }));
  put(base, ".planning/notes/plan.md", "a planning note\n");
  return base;
}

/** Run a script in another process. `url` finds a file of the extension. */
function runElsewhere(script: string, env: NodeJS.ProcessEnv = {}): string {
  const start = `const url = (path) => new URL(path, ${JSON.stringify(new URL("../", import.meta.url).href)}).href;`;
  const { stdout, stderr } = spawnSync(process.execPath, [
    "--no-warnings", "--import", resolver, "--experimental-strip-types", "--input-type=module", "-e", `${start}\n${script}`,
  ], { encoding: "utf8", cwd: fileURLToPath(new URL("../../../../../", import.meta.url)), env: { ...process.env, ...env } });
  return stdout + stderr;
}

async function rescue(base: string, args = ""): Promise<{ ok: boolean; text: string; token: string }> {
  let text = "";
  const ok = await handleDoctorRescue({ ui: { notify: (message) => { text = message; } } }, base, args);
  return { ok, text, token: /--consent=\S+/u.exec(text)?.[0] ?? "" };
}

async function rescueWithConsent(base: string): Promise<{ ok: boolean; text: string }> {
  const plan = await rescue(base);
  assert.notEqual(plan.token, "", plan.text);
  return rescue(base, plan.token);
}

const copies = (base: string): string[] => (existsSync(join(base, ".gsd-backups")) ? readdirSync(join(base, ".gsd-backups")) : [])
  .filter((name) => name.startsWith("rescue-")).sort();
const complete = (base: string): string[] => copies(base).filter((name) => existsSync(join(base, ".gsd-backups", name, "COMPLETE.json")));

function userFiles(base: string): Record<string, string> {
  return { ...fileBytes(join(base, ".gsd")), ...Object.fromEntries(Object.entries(fileBytes(join(base, ".planning"))).map(([path, bytes]) => [`../.planning/${path}`, bytes])) };
}

function assertCopied(base: string, copy: string, before: Record<string, string>): void {
  for (const [path, bytes] of Object.entries(before)) {
    assert.equal(readFileSync(join(base, ".gsd-backups", copy, ".gsd", path), "base64"), bytes, path);
  }
}

async function assertWorks(base: string): Promise<void> {
  for (let start = 0; start < 2; start++) {
    closeDatabase();
    openDatabase(join(base, ".gsd", "gsd.db"));
    assert.equal(needsFlatPhaseMigration(base), false);
    await migrateToFlatPhase(base);
    atomicWriteSync(join(base, ".gsd", "STATE.md"), `# State ${start}\n`);
  }
  const report = await runGSDDoctor(base);
  assert.deepEqual(report.issues.filter((issue) => /rescue|projection/u.test(issue.code)), []);
  assert.ok(existsSync(join(base, ".gsd/phases/01-foundation/01-ROADMAP.md")));
  assert.equal(existsSync(join(base, ".gsd/rescue-receipt.json")), false);
}

/** The refusal must leave every file and folder where it was. */
async function assertRefused(base: string, expected: RegExp, args?: string): Promise<string> {
  const before = userFiles(base);
  const result = args === undefined ? await rescueWithConsent(base) : await rescue(base, args);
  assert.equal(result.ok, false);
  assert.match(result.text, expected);
  assert.deepEqual(userFiles(base), before);
  assert.deepEqual(complete(base), []);
  return result.text;
}

test("the plan changes nothing and says what is not merged", async (t) => {
  const base = makeStuck(t);
  const before = userFiles(base);

  const plan = await rescue(base);

  assert.equal(plan.ok, false);
  assert.match(plan.text, /both exist and are not the same/u);
  assert.ok(plan.text.includes(`Project: ${base}`));
  assert.ok(plan.text.includes(`Database: ${join(base, ".gsd", "gsd.db")} (1 milestones`));
  assert.match(plan.text, /exist only in files are not merged into the database/u);
  assert.doesNotMatch(plan.text, /deleted/u, "the render replaces files");
  assert.deepEqual(userFiles(base), before);
  assert.deepEqual(copies(base), []);
  assert.equal((await rescue(base)).token, plan.token, "the same state gives the same consent");
});

test("the rescue copies every file, moves the old ones aside, and the project works", async (t) => {
  const base = makeStuck(t);
  const before = userFiles(base);

  const result = await rescueWithConsent(base);

  assert.equal(result.ok, true, result.text);
  const [copy] = complete(base);
  assertCopied(base, copy!, before);
  const aside = join(base, ".gsd/quarantine", copy!, "1");
  assert.equal(readFileSync(join(aside, "milestones.migrating/M001/richer.md"), "utf8"), "only in the second tree\n");
  assert.equal(readFileSync(join(aside, "milestones/M001/mine.md"), "utf8"), "only in the first tree\n");
  assert.equal(readFileSync(join(aside, ".gsd-projection-remove-x/left.md"), "utf8"), "in a leftover folder\n");
  assert.equal(readFileSync(join(base, ".gsd/notes/mine.md"), "utf8"), "a note\n", "an unfinished removal is not carried out");
  assert.match(result.text, /The version in the database is now active/u);
  assert.ok(result.text.includes(`Unfinished operations of GSD were not carried out. They are in .gsd/quarantine/${copy}/1/migration.`));
  assert.ok(existsSync(join(aside, "migration/projection-mutations/old.json")));
  assert.ok(existsSync(join(aside, "migration/unbound-projection-evidence.json")));
  assert.ok(result.text.includes(`.gsd-backups/${copy}`));
  assert.ok(existsSync(join(base, ".gsd-backups", copy!, "RESCUE-REPORT.txt")));
  await assertWorks(base);
  assert.match((await rescue(base)).text, /does not need a rescue/u);
  assert.deepEqual(copies(base), [copy]);
});

test("the plan does not change a closed database, and its consent stays valid", async (t) => {
  const base = makeStuck(t, { bound: false });
  closeDatabase();
  const database = readFileSync(join(base, ".gsd/gsd.db"));

  const { token } = await rescue(base);

  assert.deepEqual(readFileSync(join(base, ".gsd/gsd.db")), database);
  const result = await rescue(base, token);
  assert.equal(result.ok, true, result.text);
  await assertWorks(base);
});

test("the copied database opens alone and holds the plan", async (t) => {
  const base = makeStuck(t);
  assert.equal((await rescueWithConsent(base)).ok, true);

  const database = new DatabaseSync(join(base, ".gsd-backups", copies(base)[0]!, ".gsd/gsd.db"));
  const task = database.prepare("SELECT title FROM tasks WHERE id = 'T01'").get();
  database.close(); // Before the cleanup hook: Windows does not remove a folder with an open file.

  assert.equal(task?.["title"], "Init");
});

const changes: Record<string, (base: string) => void> = {
  "a changed plan file": (base) => put(base, ".gsd/milestones/M001/mine.md", "changed\n"),
  "a new journal": (base) => put(base, ".gsd/migration/projection-mutations/new.json", "{}"),
  "a new planning file": (base) => put(base, ".planning/new.md"),
  "a changed root document": (base) => put(base, ".gsd/ROADMAP.md", "my own words\n"),
  "a file beside GSD's own lock": (base) => put(base, ".gsd/migration/flat-phase-migration-notes.md"),
  ...(windows ? { "a named stream on .gsd": (base: string) => writeFileSync(join(base, ".gsd:mine"), "x") } : {}),
  "a changed task in the database": () => _getAdapter()!.exec("UPDATE tasks SET title = 'Changed' WHERE id = 'T01'"),
};
for (const [name, change] of Object.entries(changes)) {
  test(`${name} needs a new consent`, async (t) => {
    const base = makeStuck(t);
    const { token } = await rescue(base);
    change(base);

    const text = await assertRefused(base, /The project changed after you saw the plan/u, token);

    assert.match(text, /--consent=/u);
    assert.deepEqual(copies(base), []);
  });
}

test("a change after the first check is seen under the lock", async (t) => {
  const base = makeStuck(t);
  const { token } = await rescue(base);
  _setRescueHooksForTest({ at: (point) => { if (point === "locked") put(base, ".gsd/milestones/M001/late.md"); } });

  const result = await rescue(base, token);

  assert.equal(result.ok, false);
  assert.match(result.text, /the project changed after you saw the plan\. Run \/gsd doctor rescue again\. This run moved no project file/u);
  assert.deepEqual(copies(base), []);
  assert.ok(existsSync(join(base, ".gsd/milestones/M001/late.md")));
});

const otherWriter = (base: string): void => {
  const other = new DatabaseSync(join(base, ".gsd/gsd.db"));
  other.exec("UPDATE tasks SET title = 'Changed elsewhere' WHERE id = 'T01'");
  other.close();
};
const beforeTheMove: Record<string, (base: string) => void> = {
  "a root document": (base) => put(base, ".gsd/ROADMAP.md", "late words\n"),
  "a plan file": (base) => put(base, ".gsd/milestones/M001/late.md"),
  "a file of the copy": (base) => put(base, `.gsd-backups/${copies(base)[0]}/.gsd/notes/mine.md`, "damaged copy\n"),
  "the database": otherWriter,
};
for (const point of ["complete", "receipt"]) {
  for (const [name, change] of Object.entries(beforeTheMove)) {
    test(`${name} that changes at "${point}" stops the rescue before the first move`, async (t) => {
      const base = makeStuck(t);
      _setRescueHooksForTest({ at: (at) => { if (at === point) change(base); } });

      const result = await rescueWithConsent(base);

      assert.equal(result.ok, false);
      assert.match(result.text, /changed/u);
      assert.ok(existsSync(join(base, ".gsd/milestones/M001/mine.md")));
      assert.ok(existsSync(join(base, ".gsd/milestones.migrating/M001/richer.md")));
      assert.equal(existsSync(join(base, ".gsd/phases")), false);
      if (name === "a file of the copy") return; // The next run says which file of the first copy is wrong.
      _setRescueHooksForTest({});
      const again = await rescueWithConsent(base);
      assert.equal(again.ok, true, again.text);
      await assertWorks(base);
    });
  }
}

test("another program that changes the database after GSD closed it stops the rescue", async (t) => {
  const base = makeStuck(t);
  const { token } = await rescue(base);
  _setRescueHooksForTest({ at: (point) => { if (point === "locked") otherWriter(base); } });

  const result = await rescue(base, token);

  assert.equal(result.ok, false);
  assert.match(result.text, /the project changed after you saw the plan/u);
  assert.deepEqual(copies(base), []);
  assert.ok(existsSync(join(base, ".gsd/milestones/M001/mine.md")));
});

for (const point of ["locked", "receipt"]) {
  test(`a backup folder that becomes a link at "${point}" is refused`, async (t) => {
    const base = makeStuck(t);
    put(base, ".gsd-backups/migrate-1/M001/note.md");
    const { token } = await rescue(base);
    _setRescueHooksForTest({ at: (at) => {
      if (at !== point) return;
      renameSync(join(base, ".gsd-backups"), join(base, "elsewhere"));
      symlinkSync(join(base, "elsewhere"), join(base, ".gsd-backups"), windows ? "junction" : "dir");
    } });

    const result = await rescue(base, token);

    assert.equal(result.ok, false);
    assert.match(result.text, /\.gsd-backups is a link/u);
    assert.ok(existsSync(join(base, ".gsd/milestones/M001/mine.md")));
    if (point === "locked") assert.deepEqual(readdirSync(join(base, "elsewhere")), ["migrate-1"]);
  });
}

for (const mode of ["wal", "delete"]) {
  test(`a plan and a rescue leave a ${mode} database in that mode, and as open or closed as before`, async (t) => {
    const base = makeStuck(t);
    const database = join(base, ".gsd/gsd.db");
    closeDatabase();
    const onDisk = (change = ""): string => {
      const raw = new DatabaseSync(database);
      const { journal_mode: found } = raw.prepare(`PRAGMA journal_mode${change}`).get()!;
      raw.close();
      return String(found);
    };
    onDisk(`=${mode}`);
    const before = [readFileSync(database), readdirSync(join(base, ".gsd")).sort()];

    const { token } = await rescue(base);

    assert.equal(isDbAvailable(), false, "the plan opens nothing");
    assert.deepEqual([readFileSync(database), readdirSync(join(base, ".gsd")).sort()], before);
    for (const fail of [true, false]) {
      _setRescueHooksForTest({ at: (point) => { if (fail && point === "copied") throw new Error("disk full"); } });
      const { ok, text } = await rescue(base, token);
      assert.equal(ok, !fail, text);
      assert.equal(isDbAvailable(), false);
      assert.equal(onDisk(), mode, fail ? "after a failure" : "after success");
    }
    openDatabase(database);
    await rescue(base);
    assert.equal(isDbAvailable(), true, "an open database stays open");
  });
}

test("a plan does not fill an empty database file", async (t) => {
  const base = makeStuck(t);
  closeDatabase();
  writeFileSync(join(base, ".gsd/gsd.db"), "");

  const { ok } = await rescue(base);

  assert.equal(ok, false);
  assert.equal(isDbAvailable(), false);
  assert.equal(readFileSync(join(base, ".gsd/gsd.db")).length, 0);
});

test("a damaged database is refused and nothing moves", async (t) => {
  const base = makeStuck(t);
  closeDatabase();
  writeFileSync(join(base, ".gsd/gsd.db"), Buffer.alloc(8192, 7));
  const before = userFiles(base);

  const output = runElsewhere(`
    const { handleDoctorRescue } = await import(url("doctor-rescue.ts"));
    await handleDoctorRescue({ ui: { notify: console.log } }, ${JSON.stringify(base)}, "");`);

  assert.match(output, /The rescue did not start: .*This run moved no project file/u);
  assert.deepEqual(userFiles(base), before);
  assert.deepEqual(copies(base), []);
});

test("GSD's own lock folder is not a change", async (t) => {
  const base = makeStuck(t);
  const { token } = await rescue(base);
  const lock = join(base, ".gsd/migration/flat-phase-migration");
  mkdirSync(lock);

  const { ok } = await rescue(base, token);

  assert.equal(ok, true);
});

for (const args of ["now", "--consent=proceed", "--undo=rescue-1", "TOKEN extra"]) {
  test(`the option "${args}" is refused`, async (t) => {
    const base = makeStuck(t);
    const { token } = await rescue(base);
    await assertRefused(base, /unknown option/u, args.replace("TOKEN", token));
  });
}

const duringCopy: Record<string, (base: string) => void> = {
  "a .gsd file": (base) => put(base, ".gsd/notes/mine.md", "changed while copying\n"),
  "a planning file": (base) => put(base, ".planning/notes/plan.md", "changed while copying\n"),
  "a new file": (base) => put(base, ".gsd/notes/new.md"),
  "a file of the copy": (base) => put(base, `.gsd-backups/${copies(base)[0]}/.gsd/notes/mine.md`, "damaged copy\n"),
  ...(windows ? { "a named stream": (base: string) => writeFileSync(join(base, ".gsd/notes/mine.md:extra"), "x") } : {}),
};
for (const [name, change] of Object.entries(duringCopy)) {
  test(`${name} that changes during the copy stops the rescue before anything moves`, async (t) => {
    const base = makeStuck(t);
    _setRescueHooksForTest({ at: (point) => { if (point === "copied") change(base); } });

    const result = await rescueWithConsent(base);

    assert.equal(result.ok, false);
    assert.match(result.text, /changed.*This run moved no project file.*unfinished copy/u);
    assert.doesNotMatch(result.text, /may delete/u);
    assert.deepEqual(complete(base), []);
    assert.ok(existsSync(join(base, ".gsd/milestones/M001/mine.md")));
    assert.ok(existsSync(join(base, ".gsd/milestones.migrating/M001/richer.md")));

    _setRescueHooksForTest({});
    const plan = await rescue(base);
    assert.ok(plan.text.includes(`Possible earlier copy, not checked, stays as it is: .gsd-backups/${copies(base)[0]}`));
    assert.equal((await rescue(base, plan.token)).ok, true);
    await assertWorks(base);
  });
}

test("named streams of files and folders are in the copy", { skip: !windows }, async (t) => {
  const base = makeStuck(t);
  writeFileSync(join(base, ".gsd/milestones/M001/mine.md:file"), "on a file");
  writeFileSync(join(base, ".gsd/milestones/M001:folder"), "on a folder");
  writeFileSync(join(base, ".planning/notes:folder"), "on a planning folder");
  writeFileSync(join(base, ".gsd:root"), "on .gsd itself");

  assert.equal((await rescueWithConsent(base)).ok, true);

  const copy = join(base, ".gsd-backups", copies(base)[0]!);
  assert.equal(readFileSync(join(copy, ".gsd/milestones/M001/mine.md:file"), "utf8"), "on a file");
  assert.equal(readFileSync(join(copy, ".gsd/milestones/M001:folder"), "utf8"), "on a folder");
  assert.equal(readFileSync(join(copy, ".planning/notes:folder"), "utf8"), "on a planning folder");
  assert.equal(readFileSync(join(copy, ".gsd:root"), "utf8"), "on .gsd itself");
});

test("files with special names are copied, and only the git worktrees of .gsd are left out", async (t) => {
  const base = makeStuck(t);
  put(base, ".planning/worktrees/mine.md");
  put(base, ".gsd/gsd.db.maintenance.json.notes");
  put(base, ".gsd/worktrees/M001/file.md");

  const plan = await rescue(base);
  assert.match(plan.text, /\.gsd\/worktrees is not copied and not changed/u);
  assert.equal((await rescue(base, plan.token)).ok, true);

  const copy = join(base, ".gsd-backups", copies(base)[0]!);
  assert.ok(existsSync(join(copy, ".planning/worktrees/mine.md")));
  assert.ok(existsSync(join(copy, ".gsd/gsd.db.maintenance.json.notes")));
  assert.equal(existsSync(join(copy, ".gsd/worktrees")), false);
  assert.ok(existsSync(join(base, ".gsd/worktrees/M001/file.md")));
});

const link = (base: string, path: string): void => {
  mkdirSync(join(base, "outside"), { recursive: true });
  put(base, "outside/theirs.md", "not part of the project\n");
  symlinkSync(join(base, "outside"), join(base, path), windows ? "junction" : "dir");
};
const places: Record<string, [RegExp, (base: string) => void]> = {
  "a link inside a tree": [/is a link or a special object/u, (base) => link(base, ".gsd/notes/linked")],
  "a linked quarantine folder": [/quarantine is a link/u, (base) => link(base, ".gsd/quarantine")],
  "a linked backup folder": [/\.gsd-backups is a link/u, (base) => link(base, ".gsd-backups")],
  "a linked planning folder": [/\.planning is a link/u, (base) => {
    renameSync(join(base, ".planning"), join(base, "planning"));
    link(base, ".planning");
  }],
  "another spelling of a plan folder": [/is another spelling of milestones/u, (base) => {
    renameSync(join(base, ".gsd/milestones"), join(base, ".gsd/m"));
    renameSync(join(base, ".gsd/m"), join(base, ".gsd/Milestones"));
  }],
};
for (const [name, [expected, change]] of Object.entries(places)) {
  test(`${name} is refused`, async (t) => {
    const base = makeStuck(t);
    change(base);
    await assertRefused(base, expected, "");
    if (existsSync(join(base, "outside"))) assert.deepEqual(readdirSync(join(base, "outside")), ["theirs.md"]);
  });
}

test("a file that cannot be read is refused", { skip: !windows && process.getuid?.() === 0 }, async (t) => {
  let path = "";
  t.after(() => { if (existsSync(path)) allow(); }); // Before the project is removed.
  const base = makeStuck(t);
  path = join(base, ".gsd/notes/mine.md");
  const user = "*S-1-1-0"; // Everyone, in every language of Windows.
  if (windows) execFileSync("icacls", [path, "/deny", `${user}:(R)`]); else chmodSync(path, 0);
  const allow = () => { if (windows) execFileSync("icacls", [path, "/remove:d", user]); else chmodSync(path, 0o600); };

  const result = await rescue(base);

  assert.equal(result.ok, false);
  assert.equal(result.token, "");
  assert.match(result.text, /mine\.md.*This run moved no project file/u);
  assert.deepEqual(copies(base), []);
  allow();
  assert.equal((await rescueWithConsent(base)).ok, true);
});

for (const mode of ["WAL", "DELETE"]) {
  test(`another process with an idle ${mode} connection is refused`, { skip: mode === "DELETE" && !windows && spawnSync("lsof", ["-v"]).error !== undefined }, async (t) => {
    let other: ChildProcess | undefined;
    t.after(() => other?.kill()); // Before the project is removed: the process holds its database.
    const base = makeStuck(t);
    const database = join(base, ".gsd/gsd.db");
    const plan = await rescue(base);
    closeDatabase();
    other = spawn(process.execPath, ["--no-warnings", "-e", `
      const { DatabaseSync } = require("node:sqlite");
      const db = new DatabaseSync(${JSON.stringify(database)});
      db.exec("PRAGMA journal_mode=${mode}");
      db.prepare("SELECT * FROM milestones").all();
      console.log("open");
      setInterval(() => {}, 1000);
    `], { stdio: ["ignore", "pipe", "inherit"] });
    await once(other.stdout!, "data");

    await assertRefused(base, /another program has the project database open/u, plan.token);
    other.kill();
    await once(other, "exit");
    assert.equal((await rescue(base, (await rescue(base)).token)).ok, true);
    await assertWorks(base);
  });
}

test("a running auto worker is refused", async (t) => {
  const base = makeStuck(t);
  registerAutoWorker({ projectRootRealpath: base });
  await assertRefused(base, /auto mode is running/u);
});

test("a database outside the copied folder is refused", async (t) => {
  const base = makeStuck(t);
  const worktree = join(base, ".gsd/worktrees/M001");
  put(worktree, ".gsd/milestones/M001/note.md");
  put(worktree, ".gsd/milestones.migrating/M001/other.md");

  const result = await rescue(worktree);

  assert.equal(result.ok, false);
  assert.match(result.text, /the project database is not in the \.gsd folder of this project/u);
});

test("too little space is refused before the copy, and nobody is told to delete a folder", async (t) => {
  const base = makeStuck(t);
  put(base, ".gsd-backups/rescue-personal/note.txt", "my own work\n");
  const { text: plan } = await rescue(base);
  assert.match(plan, /Possible earlier copy, not checked, stays as it is: \.gsd-backups\/rescue-personal/u);
  assert.doesNotMatch(plan, /may delete/u);
  _setRescueHooksForTest({ freeMegabytes: 10 });
  const text = await assertRefused(base, /the copy needs \d+ MB, and this disk has 10 MB free/u, "");
  assert.doesNotMatch(text, /may delete/u);
  assert.equal(copies(base).length, 1);
});

for (const point of ["complete", "receipt", "moved", "rendered", "checked"] as const) {
  test(`a stop at "${point}" ends in one more run of the same command`, async (t) => {
    const base = makeStuck(t);
    const before = userFiles(base);
    const { token } = await rescue(base);
    closeDatabase();
    const output = runElsewhere(`
      const { _setRescueHooksForTest, handleDoctorRescue } = await import(url("doctor-rescue.ts"));
      _setRescueHooksForTest({ at: (point) => { if (point === ${JSON.stringify(point)}) process.kill(process.pid, "SIGKILL"); } });
      await handleDoctorRescue({ ui: { notify: console.log } }, ${JSON.stringify(base)}, ${JSON.stringify(token)});
      console.log("not stopped");`);
    assert.doesNotMatch(output, /not stopped|The rescue/u);
    openDatabase(join(base, ".gsd/gsd.db"));
    // The stopped process leaves its migration lock. It expires after ten minutes.
    const waiting = await rescue(base);
    assert.match(waiting.text, /stopped less than 10 minutes ago/u);
    rmSync(join(base, ".gsd/migration/flat-phase-migration.lock"), { recursive: true });
    const [first] = complete(base);
    assertCopied(base, first!, before);
    await assert.rejects(migrateToFlatPhase(base), point === "complete" ? /not the same/u : /an earlier rescue did not finish/u);
    assert.throws(() => atomicWriteSync(join(base, ".gsd/STATE.md"), "# State\n"), /stuck between two file layouts/u);

    const result = await rescueWithConsent(base);

    assert.equal(result.ok, true, result.text);
    if (point !== "complete") {
      assert.ok(result.text.includes(`Checked copy of .gsd and .planning from before the rescue: .gsd-backups/${first} (this run: .gsd-backups/${first}-2)`));
      assert.ok(result.text.includes(`These places are also in .gsd-backups/${first}-2/RESCUE-REPORT.txt`));
      assert.ok(existsSync(join(base, `.gsd-backups/${first}-2/RESCUE-REPORT.txt`)));
    }
    assertCopied(base, first!, before);
    await assertWorks(base);
  });
}

test("a failure in the middle names the first copy through every retry", async (t) => {
  const base = makeStuck(t);
  _setRescueHooksForTest({ at: (point) => { if (point === "rendered") throw new Error("disk full"); } });
  const texts = [(await rescueWithConsent(base)).text, (await rescueWithConsent(base)).text];
  const first = complete(base)[0]!;
  for (const text of texts) assert.ok(text.includes(`disk full. The first copy is .gsd-backups/${first}. Run /gsd doctor rescue again`), text);

  _setRescueHooksForTest({});
  await assert.rejects(migrateToFlatPhase(base), (error: Error) =>
    error.message.includes(`it can have moved files to .gsd/quarantine/${first}`) && !/before it moved/u.test(error.message));
  _setRescueHooksForTest({ freeMegabytes: 10 });
  assert.match((await rescue(base)).text, new RegExp(`This run moved no project file\\. An earlier run can have moved files to \\.gsd/quarantine/${first}\\.`, "u"));
  _setRescueHooksForTest({});
  const plan = await rescue(base);
  assert.ok(plan.text.includes(`First copy, checked, stays as it is: .gsd-backups/${first}\n`), plan.text);
  const result = await rescue(base, plan.token);
  assert.equal(result.ok, true);
  const runs = [1, 2, 3].map((run) => `.gsd/quarantine/${first}/${run}`);
  assert.ok(result.text.includes(`The old plan folders are in ${runs.join(" and ")}.`), result.text);
  assert.ok(result.text.includes(`${runs[0]}/migration`), "the operations of the first run are still named");
  assert.deepEqual(complete(base), [first, `${first}-2`, `${first}-3`]);
  await assertWorks(base);
});

const receipts: Record<string, (receipt: Record<string, unknown>) => string> = {
  damaged: () => "{",
  "from another version": (receipt) => JSON.stringify({ ...receipt, version: 2 }),
  "with a path instead of an ID": (receipt) => JSON.stringify({ ...receipt, copy: "../../elsewhere" }),
  "from another folder": (receipt) => JSON.stringify({ ...receipt, project: join(String(receipt["project"]), "x") }),
  "from another database": (receipt) => JSON.stringify({ ...receipt, database: "x" }),
};
for (const [name, change] of Object.entries(receipts)) {
  test(`a receipt ${name} stops with a clear text`, async (t) => {
    const base = makeStuck(t);
    _setRescueHooksForTest({ at: (point) => { if (point === "moved") throw new Error("stop"); } });
    await rescueWithConsent(base);
    _setRescueHooksForTest({});
    const path = join(base, ".gsd/rescue-receipt.json");
    const receipt = readFileSync(path, "utf8");
    writeFileSync(path, change(JSON.parse(receipt)));
    const before = userFiles(base);

    const result = await rescue(base);

    assert.equal(result.token, "");
    const original = `.gsd-backups/${complete(base)[0]}/rescue-receipt.json`;
    assert.match(result.text, /rescue-receipt\.json is damaged or belongs to another project.*The file stays where it is/u);
    assert.ok(result.text.includes(`Possible copies, not checked: .gsd-backups/${complete(base)[0]}`), result.text);
    assert.doesNotMatch(result.text, /original|copy that file/u);
    assert.deepEqual(userFiles(base), before);
    assert.throws(() => atomicWriteSync(join(base, ".gsd/STATE.md"), "# State\n"), /stuck between two file layouts/u);
    assert.equal(readFileSync(join(base, original), "utf8"), receipt);
    writeFileSync(path, readFileSync(join(base, original)));
    assert.equal((await rescueWithConsent(base)).ok, true);
    await assertWorks(base);
  });
}

test("a missing first copy stops with a clear text", async (t) => {
  const base = makeStuck(t);
  _setRescueHooksForTest({ at: (point) => { if (point === "rendered") throw new Error("stop"); } });
  await rescueWithConsent(base);
  _setRescueHooksForTest({});
  const first = join(base, ".gsd-backups", complete(base)[0]!);
  renameSync(first, `${base}/away`);
  assert.match((await rescue(base)).text, /the first copy, .* is not complete: COMPLETE\.json is missing or changed\. Put it back/u);
  renameSync(`${base}/away`, first);
  assert.equal((await rescueWithConsent(base)).ok, true);
});

const firstCopy: Record<string, [string, (first: string) => void]> = {
  "a missing file": [".gsd/milestones.migrating/M001/richer.md", (first) => renameSync(join(first, ".gsd/milestones.migrating/M001/richer.md"), join(first, "away.md"))],
  "a changed file": [".gsd/notes/mine.md", (first) => writeFileSync(join(first, ".gsd/notes/mine.md"), "other words\n")],
  "a changed list": ["COMPLETE.json", (first) => writeFileSync(join(first, "COMPLETE.json"), "{}")],
  ...(windows ? { "a missing named stream": [".gsd/notes/mine.md", (first: string) => rmSync(join(first, ".gsd/notes/mine.md:extra"))] as [string, (first: string) => void] } : {}),
};
for (const [name, [path, change]] of Object.entries(firstCopy)) {
  for (const when of ["before", "during"]) {
    test(`${name} in the first copy ${when} a retry stops it and is named`, async (t) => {
      const base = makeStuck(t);
      if (windows) writeFileSync(join(base, ".gsd/notes/mine.md:extra"), "x");
      _setRescueHooksForTest({ at: (point) => { if (point === "rendered") throw new Error("stop"); } });
      await rescueWithConsent(base);
      const first = complete(base)[0]!;
      const damage = () => change(join(base, ".gsd-backups", first));
      _setRescueHooksForTest({ at: (point) => { if (when === "during" && point === "receipt") damage(); } });
      if (when === "before") damage();

      const result = when === "before" ? await rescue(base) : await rescueWithConsent(base);

      assert.equal(result.ok, false);
      assert.ok(result.text.includes(`the first copy, .gsd-backups/${first}, is not complete: ${path} is missing or changed`), result.text);
      assert.ok(existsSync(join(base, ".gsd/rescue-receipt.json")));
      assert.ok(existsSync(join(base, ".gsd/phases")), "nothing moved");
    });
  }
}

/** A folder outside the project that no run may read or change. */
function makeOutside(t: TestContext): string {
  const outside = realpathSync.native(mkdtempSync(join(tmpdir(), "gsd-rescue-outside-")));
  t.after(() => rmSync(outside, { recursive: true, force: true }));
  put(outside, "mine.md", "of the user\n");
  return outside;
}

/** A project whose first rescue stopped, and the ID of its first copy. */
async function makeStopped(t: TestContext): Promise<{ base: string; first: string }> {
  const base = makeStuck(t);
  _setRescueHooksForTest({ at: (point) => { if (point === "rendered") throw new Error("stop"); } });
  await rescueWithConsent(base);
  _setRescueHooksForTest({});
  return { base, first: complete(base)[0]! };
}

type List = { version: number; project: string; trees: Record<string, Array<{ path: string; kind: string }>> };
const lists: Record<string, (list: List, folder: string, outside: string) => unknown> = {
  "that is null": () => null,
  "of another version": (list) => ({ ...list, version: 2 }),
  "of another project": (list) => ({ ...list, project: join(list.project, "x") }),
  "without trees": (list) => ({ ...list, trees: null }),
  "with no tree": (list) => ({ ...list, trees: {} }),
  "with an empty .gsd": (list) => ({ ...list, trees: { ...list.trees, ".gsd": [] } }),
  "without the database": (list) => ({ ...list, trees: { ".gsd": list.trees[".gsd"]!.filter(({ path }) => path !== "gsd.db") } }),
  "with an entry that is no object": (list) => ({ ...list, trees: { ".gsd": [...list.trees[".gsd"]!, null] } }),
  "with a folder elsewhere": (list, folder, outside) => ({ ...list, trees: { ...list.trees, [relative(folder, outside)]: [] } }),
};
for (const [name, change] of Object.entries(lists)) {
  test(`a list of the first copy ${name} is refused`, async (t) => {
    const { base, first } = await makeStopped(t);
    const outside = makeOutside(t);
    const folder = join(base, ".gsd-backups", first);
    const listed = join(folder, "COMPLETE.json");
    const receipt = join(base, ".gsd/rescue-receipt.json");
    const [list, record] = [readFileSync(listed, "utf8"), readFileSync(receipt, "utf8")];
    const changed = JSON.stringify(change(JSON.parse(list), folder, outside));
    writeFileSync(listed, changed);
    writeFileSync(receipt, JSON.stringify({ ...JSON.parse(record), list: createHash("sha256").update(changed).digest("hex") }));
    const before = userFiles(base);

    const result = await rescue(base);

    assert.equal(result.token, "", result.text);
    assert.ok(result.text.includes(`the first copy, .gsd-backups/${first}, is not complete: COMPLETE.json is missing or changed. Put it back`), result.text);
    assert.deepEqual(userFiles(base), before);
    writeFileSync(listed, list);
    writeFileSync(receipt, record);
    assert.equal((await rescueWithConsent(base)).ok, true);
  });
}

for (const [name, path, skip] of [["", "", false], ["the list of ", "COMPLETE.json", windows]] as const) {
  test(`a link in the place of ${name}the first copy is refused`, { skip }, async (t) => {
    const { base, first } = await makeStopped(t);
    const outside = makeOutside(t);
    const place = join(base, ".gsd-backups", first, path);
    renameSync(place, join(outside, "moved"));
    symlinkSync(join(outside, "moved"), place, windows ? "junction" : path ? "file" : "dir");
    assert.equal(realpathSync.native(place), join(outside, "moved"), "the test may only reach its own folder");
    const before = userFiles(base);

    const result = await rescue(base);

    assert.equal(result.token, "", result.text);
    assert.match(result.text, /is a link/u);
    assert.deepEqual(userFiles(base), before);
    unlinkSync(place);
    renameSync(join(outside, "moved"), place);
    assert.equal((await rescueWithConsent(base)).ok, true);
  });
}

test("a folder in the place of the receipt counts as a damaged receipt and stays", async (t) => {
  const base = makeStuck(t);
  put(base, ".gsd/rescue-receipt.json/mine.md");
  const before = userFiles(base);

  assert.match((await rescue(base)).text, /rescue-receipt\.json is damaged or belongs to another project/u);

  assert.deepEqual(userFiles(base), before);
});

test("a name that cannot be listed completely stops the rescue before it starts", { skip: !windows }, async (t) => {
  const base = makeStuck(t);
  const note = join(base, ".gsd/notes/mine.md");
  writeFileSync(`${note}:A\nB`, "only-value");
  const before = userFiles(base);

  const { token, text } = await rescue(base);

  assert.equal(token, "");
  assert.ok(text.startsWith(`The rescue did not start: the named streams in ${join(base, ".gsd/notes")} cannot all be listed; rename`), text);
  assert.equal(readFileSync(`${note}:A\nB`, "utf8"), "only-value");
  assert.deepEqual(userFiles(base), before);
});

test("the rescue works with special characters in the names of folders", async (t) => {
  const special = "a %OS% & b ^ !OS! 100%";
  const base = makeStuck(t, { folder: special });
  put(base, `.gsd/${special}/mine.md`, "a note\n");
  put(base, ".gsd/worktrees/x/file.txt"); // Then every other folder is listed alone.
  put(base, `.gsd-backups/migrate-${special}/M001/note.md`);
  if (windows) writeFileSync(join(base, ".gsd", `${special}:private`), "on a folder");

  const result = await rescueWithConsent(base);

  assert.equal(result.ok, true, result.text);
  const copy = join(base, ".gsd-backups", complete(base)[0]!, ".gsd", special);
  assert.equal(readFileSync(join(copy, "mine.md"), "utf8"), "a note\n");
  if (windows) assert.equal(readFileSync(`${copy}:private`, "utf8"), "on a folder");
  await assertWorks(base);
});

test("the plan never reads the name of a folder as a command", async (t) => {
  const base = makeStuck(t);
  const marker = join(base, "marker.txt");
  assert.equal(realpathSync.native(join(marker, "..")), base, "only this throwaway project may get the file");
  process.env["GSD_TEST_FOLDER"] = `x" & echo made> "${marker}" & rem `;
  t.after(() => { delete process.env["GSD_TEST_FOLDER"]; });
  put(base, ".gsd/worktrees/x/file.txt");
  put(base, ".gsd/%GSD_TEST_FOLDER%/mine.md");

  const plan = await rescue(base);

  assert.equal(existsSync(marker), false);
  assert.notEqual(plan.token, "", plan.text);
});

test("a receipt that somebody replaced during the run is not removed", async (t) => {
  const base = makeStuck(t);
  _setRescueHooksForTest({ at: (point) => { if (point === "checked") put(base, ".gsd/rescue-receipt.json", "not from this run\n"); } });

  const result = await rescueWithConsent(base);

  assert.equal(result.ok, false);
  assert.equal(readFileSync(join(base, ".gsd/rescue-receipt.json"), "utf8"), "not from this run\n");
});

test("the receipt goes to the archive of the run, with a named stream that somebody added", async (t) => {
  const base = makeStuck(t);
  _setRescueHooksForTest({ at: (point) => { if (point === "rendered") throw new Error("stop"); } });
  await rescueWithConsent(base);
  _setRescueHooksForTest({});
  const receipt = join(base, ".gsd/rescue-receipt.json");
  const text = readFileSync(receipt, "utf8");
  const { token } = await rescue(base);
  if (windows) writeFileSync(`${receipt}:private`, "user added data");

  assert.equal((await rescue(base, token)).ok, true);

  const kept = join(base, ".gsd/quarantine", complete(base)[0]!, "2/rescue-receipt.json");
  assert.equal(readFileSync(kept, "utf8"), text);
  if (windows) assert.equal(readFileSync(`${kept}:private`, "utf8"), "user added data");
  await assertWorks(base);
});

test("the report on disk does not say that the project works while the receipt is still there", async (t) => {
  const base = makeStuck(t);
  const blocker = () => join(base, ".gsd/quarantine", complete(base)[0]!, "1/rescue-receipt.json");
  _setRescueHooksForTest({ at: (point) => { if (point === "checked") put(blocker(), "in-the-way.txt"); } });

  const stopped = await rescueWithConsent(base);

  _setRescueHooksForTest({});
  const first = complete(base)[0]!;
  const report = (copy: string) => readFileSync(join(base, ".gsd-backups", copy, "RESCUE-REPORT.txt"), "utf8");
  assert.equal(stopped.ok, false);
  assert.ok(existsSync(join(base, ".gsd/rescue-receipt.json")));
  assert.doesNotMatch(report(first), /works again|now active/u);
  assert.match(report(first), /If \.gsd\/rescue-receipt\.json exists, the repair is not finished\. Run \/gsd doctor rescue again\./u);
  assert.ok(report(first).includes(`The old plan folders are in .gsd/quarantine/${first}/1.`));
  assert.match(layoutRescueReason(base) ?? "", /an earlier rescue did not finish/u);

  const finished = await rescueWithConsent(base);

  assert.equal(finished.ok, true, finished.text);
  assert.match(finished.text, /^The project works again\. The version in the database is now active\./u);
  assert.doesNotMatch(report(`${first}-2`), /works again|now active/u);
  await assertWorks(base);
});

test("a plan tree with the reserved name is repaired", async (t) => {
  const base = makeProject(t);
  put(base, ".gsd/milestones/M001/note.md");
  put(base, ".gsd/milestones/__phases", "only here\n");

  assert.equal((await rescueWithConsent(base)).ok, true);

  assert.equal(readFileSync(join(base, ".gsd/quarantine", complete(base)[0]!, "1/milestones/__phases"), "utf8"), "only here\n");
  await assertWorks(base);
});

test("a receipt that is gone after the move does not hide the stop", async (t) => {
  const base = makeStuck(t);
  _setRescueHooksForTest({ at: (point) => { if (point === "moved" && !existsSync(join(base, ".gsd/milestones.migrating"))) throw new Error("stop"); } });
  await rescueWithConsent(base);
  _setRescueHooksForTest({});
  const first = complete(base)[0]!;
  rmSync(join(base, ".gsd/rescue-receipt.json"));

  assert.match(layoutRescueReason(base) ?? "", /the database expects plan files|left recovery records/u);
  const { ok, text } = await rescueWithConsent(base);
  assert.equal(ok, true, text);
  assert.ok(existsSync(join(base, ".gsd-backups", first, "COMPLETE.json")));
  await assertWorks(base);
});

for (const [name, content] of [["an empty", ""], ["another", "# M009: Not this one\n"]] as const) {
  test(`${name} roadmap after the render is no success`, async (t) => {
    const base = makeStuck(t);
    _setRescueHooksForTest({ at: (point) => { if (point === "rendered") writeFileSync(join(base, ".gsd/phases/01-foundation/01-ROADMAP.md"), content); } });

    const result = await rescueWithConsent(base);

    assert.equal(result.ok, false);
    assert.match(result.text, /the roadmap of M001 is not as the database has it/u);
    assert.ok(existsSync(join(base, ".gsd/rescue-receipt.json")));
    _setRescueHooksForTest({});
    assert.equal((await rescueWithConsent(base)).ok, true);
    await assertWorks(base);
  });
}

for (const [name, folder] of [["between two new folders", "1"], ["after a numbered folder was taken away", "2"]] as const) {
  test(`a stop ${name} does not block the next run`, async (t) => {
    const base = makeStuck(t);
    let id = "";
    _setRescueHooksForTest({ at: (point, copy) => {
      if (point !== "receipt") return;
      id = copy;
      put(base, `.gsd/quarantine/${copy}/${folder}/milestones/old.md`, "from before\n");
      throw new Error("disk full");
    } });
    await rescueWithConsent(base);
    _setRescueHooksForTest({});

    const result = await rescueWithConsent(base);

    assert.equal(result.ok, true, result.text);
    assert.equal(readFileSync(join(base, `.gsd/quarantine/${id}/${folder}/milestones/old.md`), "utf8"), "from before\n");
    assert.ok(existsSync(join(base, `.gsd/quarantine/${id}/${Number(folder) + 1}/milestones/M001/mine.md`)));
    await assertWorks(base);
  });
}

test("an existing file with the receipt's name is never replaced", async (t) => {
  const base = makeStuck(t);
  _setRescueHooksForTest({ at: (point) => { if (point === "complete") put(base, ".gsd/rescue-receipt.json", "a user file\n"); } });
  const result = await rescueWithConsent(base);
  assert.equal(result.ok, false);
  assert.equal(readFileSync(join(base, ".gsd/rescue-receipt.json"), "utf8"), "a user file\n");
  assert.ok(existsSync(join(base, ".gsd/milestones/M001/mine.md")), "nothing moved");
});

test("lost plan files are written again and the old backup stays as it is", async (t) => {
  const base = makeProject(t);
  put(base, ".gsd-backups/migrate-1/M001/note.md", "only here\n");
  const plan = await rescue(base);
  assert.match(plan.text, /the database expects plan files/u);
  assert.match(plan.text, /Possible earlier copy, not checked, stays as it is: \.gsd-backups\/migrate-1/u);
  put(base, ".gsd-backups/migrate-1/M001/note.md", "changed\n");
  assert.match((await rescue(base, plan.token)).text, /The project changed after you saw the plan/u);

  assert.equal((await rescueWithConsent(base)).ok, true);

  assert.deepEqual(Object.keys(fileBytes(join(base, ".gsd-backups/migrate-1"))), ["M001/note.md"]);
  assert.equal(readFileSync(join(base, ".gsd-backups/migrate-1/M001/note.md"), "utf8"), "changed\n");
  await assertWorks(base);
});

test("milestones without a plan have no plan files and do not stop the rescue", async (t) => {
  const base = makeStuck(t, { bound: false });
  insertMilestone({ id: "M002", title: "Later", status: "queued" });
  insertMilestone({ id: "M003", title: "Given up", status: "active" });
  insertSlice({ milestoneId: "M003", id: "S01", title: "None", status: "skipped", risk: "low", depends: [], demo: "none", sequence: 1 });
  // Finished work of an older version: GSD opens such a database, and waits for `/gsd db adopt`.
  insertMilestone({ id: "M004", title: "Finished", status: "complete" });
  insertSlice({ milestoneId: "M004", id: "S01", title: "Old", status: "complete", risk: "low", depends: [], demo: "done", sequence: 1 });
  closeDatabase();

  const result = await rescueWithConsent(base);

  assert.equal(result.ok, true, result.text);
  await assertWorks(base);
});

for (const late of ["file", "link to a folder in .gsd"]) {
  test(`a ${late} that appears as .gsd/phases during the rescue stops it, also with an empty plan`, async (t) => {
    const base = makeStuck(t, { bound: false });
    closeDatabase();
    for (const name of readdirSync(join(base, ".gsd")).filter((name) => name.startsWith("gsd.db"))) rmSync(join(base, ".gsd", name));
    openDatabase(join(base, ".gsd", "gsd.db"));
    insertMilestone({ id: "M001", title: "Foundation", status: "queued" });
    closeDatabase();
    const phases = join(base, ".gsd/phases");
    _setRescueHooksForTest({
      at: (point) => {
        if (point !== "moved" || existsSync(phases)) return;
        if (late === "file") writeFileSync(phases, "mine");
        else symlinkSync(join(base, ".gsd/notes"), phases, windows ? "junction" : "dir");
      },
    });

    const result = await rescueWithConsent(base);

    assert.equal(result.ok, false, result.text);
    assert.match(result.text, /^The rescue stopped: .*Run \/gsd doctor rescue again to continue/su);
    assert.ok(existsSync(join(base, ".gsd/rescue-receipt.json")));
    if (late === "file") assert.equal(readFileSync(phases, "utf8"), "mine");
    else unlinkSync(phases);
    assert.deepEqual(readdirSync(join(base, ".gsd/notes")), ["mine.md"]);
    _setRescueHooksForTest({});
    const next = await rescueWithConsent(base);
    assert.equal(next.ok, true, next.text);
    assert.ok(lstatSync(phases).isDirectory());
  });
}

test("/gsd doctor rescue reaches the command with its option", async (t) => {
  const base = makeStuck(t);
  process.chdir(base);
  const said: string[] = [];
  const command = (args: string) => handleDoctor(args, { ui: { notify: (message: string) => said.push(message) } } as never, {} as never);

  await command("rescue");
  await command(`rescue ${/--consent=\S+/u.exec(said[0]!)?.[0]}`);

  assert.match(said[1]!, /The project works again/u);
});

test("a healthy project is not touched", async (t) => {
  const base = makeProject(t);
  put(base, ".gsd/milestones/M001/note.md");
  await migrateToFlatPhase(base);
  const before = fileBytes(join(base, ".gsd"));
  const result = await rescue(base);
  assert.equal(result.ok, true);
  assert.match(result.text, /does not need a rescue/u);
  assert.deepEqual(fileBytes(join(base, ".gsd")), before);
  assert.deepEqual(copies(base), []);
});

test("without the native part the message says to install GSD again", { skip: !windows }, async (t) => {
  const base = makeStuck(t);
  const before = userFiles(base);
  closeDatabase();
  const output = runElsewhere(`
    const { LayoutRescueRequiredError } = await import(url("flat-phase-migration.ts"));
    const { handleDoctorRescue } = await import(url("doctor-rescue.ts"));
    console.log(new LayoutRescueRequiredError("x").message);
    await handleDoctorRescue({ ui: { notify: console.log } }, ${JSON.stringify(base)}, "");`, { GSD_NATIVE_DISABLE: "1" });
  assert.equal(output.match(/The native part of GSD is missing on this computer.*Install GSD again/gu)?.length, 2, output);
  assert.match(output, /The rescue did not start/u);
  assert.deepEqual(userFiles(base), before);
});
