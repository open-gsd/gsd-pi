// Project/App: gsd-pi
// File Purpose: Decides which projects are stuck between two file layouts, and proves that such a project is
// not changed: start and doctor name /gsd doctor rescue, and managed writes and typed resolutions are refused.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, {
  chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync,
  utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { _latchProjectionRootIdentityLockForTest, _resetProjectionRootIdentityLockHealthForTest } from "@gsd/native/file-identity";
import { atomicWriteSync } from "../atomic-write.ts";
import { handleDoctor } from "../commands-handlers.ts";
import { formatDoctorReport } from "../doctor-format.ts";
import { runGSDDoctor } from "../doctor.ts";
import { _setFlatPhaseMigrationBoundaryForTest, LayoutRescueRequiredError, migrateToFlatPhase, needsFlatPhaseMigration } from "../flat-phase-migration.ts";
import { closeDatabase, insertMilestone, openDatabase } from "../gsd-db.ts";
import * as gate from "../layout-rescue-gate.ts";
import { beginManagedProjectionMutation } from "../managed-projection-history.ts";
import { repairProjectionDrift } from "../projection-worker.ts";
import { reconcileBeforeDispatch } from "../state-reconciliation/index.ts";
import { startSession } from "./helpers/start-session.ts";
import { fileBytes, makeProject, put, putEqualTrees } from "./helpers/stuck-project.ts";

const { layoutRescueReason } = gate;
const windows = process.platform === "win32";
const UUID = "00000000-0000-4000-8000-000000000001";

const differentTrees: Record<string, (base: string) => void> = {
  "a plan file with other bytes": (base) => put(base, ".gsd/milestones.migrating/M001/note.md", "richer\n"),
  "a user file with a .gsd- prefix": (base) => put(base, ".gsd/milestones.migrating/M001/.gsd-custom.txt"),
  "a staging file with bytes that exist nowhere else": (base) =>
    put(base, `.gsd/milestones.migrating/M001/.gsd-projection-tmp-${UUID}`, "only here\n"),
  "a link": (base) => {
    mkdirSync(join(base, "outside"));
    symlinkSync(join(base, "outside"), join(base, ".gsd/milestones.migrating/M001/linked"), windows ? "junction" : "dir");
  },
  ...(windows ? {
    "a named stream on an equal file": (base: string) => writeFileSync(join(base, ".gsd/milestones.migrating/M001/note.md:extra"), "x"),
    "a named stream on a folder": (base: string) => writeFileSync(join(base, ".gsd/milestones.migrating/M001:extra"), "x"),
  } : {}),
};

for (const [name, add] of Object.entries(differentTrees)) {
  test(`two nested trees that differ by ${name} are not migrated`, async (t) => {
    const base = makeProject(t);
    putEqualTrees(base);
    add(base);
    const before = fileBytes(join(base, ".gsd"));

    assert.equal(needsFlatPhaseMigration(base), true);
    await assert.rejects(migrateToFlatPhase(base), (error: Error) =>
      error instanceof LayoutRescueRequiredError && /both exist and are not the same/u.test(error.message));

    assert.deepEqual(fileBytes(join(base, ".gsd")), before);
    assert.equal(existsSync(join(base, ".gsd-backups")), false);
  });
}

test("folders without files never win over a tree with files", async (t) => {
  const base = makeProject(t);
  mkdirSync(join(base, ".gsd/milestones/M001/slices/S01"), { recursive: true });
  put(base, ".gsd/milestones.migrating/M001/unique.md", "only here\n");

  await assert.rejects(migrateToFlatPhase(base), LayoutRescueRequiredError);

  assert.equal(readFileSync(join(base, ".gsd/milestones.migrating/M001/unique.md"), "utf8"), "only here\n");
});

test("another spelling of a nested tree is not migrated", async (t) => {
  const base = makeProject(t);
  put(base, ".gsd/milestones/M001/note.md");
  put(base, ".gsd/Milestones.migrating/M001/unique.md", "only here\n");

  await assert.rejects(migrateToFlatPhase(base), /\.gsd\/Milestones\.migrating is another spelling of milestones\.migrating/u);

  assert.equal(readFileSync(join(base, ".gsd/Milestones.migrating/M001/unique.md"), "utf8"), "only here\n");
});

test("another spelling of .gsd/phases stops the move before anything changes", async (t) => {
  const base = makeProject(t);
  put(base, ".gsd/milestones/M001/note.md");
  put(base, ".gsd/Phases/mine.md", "only here\n");
  mkdirSync(join(base, ".gsd/Phases/child"));
  // Read by path, because a listing under another spelling can miss the stream of the folder.
  const streams = windows ? ["", "/mine.md", "/child"] : [];
  for (const path of streams) writeFileSync(join(base, `.gsd/Phases${path}:private`), `on "${path}"`);
  const assertStreams = (folder: string) => {
    for (const path of streams) assert.equal(readFileSync(`${folder}${path}:private`, "utf8"), `on "${path}"`);
  };
  const before = fileBytes(join(base, ".gsd"));

  for (let start = 0; start < 2; start++) {
    await assert.rejects(migrateToFlatPhase(base), (error: Error) =>
      error instanceof LayoutRescueRequiredError && error.message.includes(".gsd/Phases is another spelling of phases; rename it first"));
  }

  assert.deepEqual(fileBytes(join(base, ".gsd")), before);
  assertStreams(join(base, ".gsd/Phases"));
  assert.equal(existsSync(join(base, ".gsd-backups")), false);

  renameSync(join(base, ".gsd/Phases"), join(base, ".gsd/p"));
  renameSync(join(base, ".gsd/p"), join(base, ".gsd/phases"));
  await migrateToFlatPhase(base);
  const copy = readdirSync(join(base, ".gsd-backups")).find((name) => existsSync(join(base, ".gsd-backups", name, "mine.md")));
  assert.equal(readFileSync(join(base, ".gsd-backups", copy!, "mine.md"), "utf8"), "only here\n");
  assertStreams(join(base, ".gsd-backups", copy!));
});

test("another spelling of .gsd/phases does not stop a project without an old plan folder", async (t) => {
  const base = makeProject(t);
  put(base, ".gsd/Phases/01-foundation/01-ROADMAP.md");

  assert.equal(layoutRescueReason(base), null);
  await migrateToFlatPhase(base);
  atomicWriteSync(join(base, ".gsd/STATE.md"), "# State\n");
});

const streamsBelow = (base: string): string[] => readdirSync(base, { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isDirectory()).map((entry) => join(entry.parentPath, entry.name))
  .filter((path) => existsSync(`${path}:private`)).map((path) => readFileSync(`${path}:private`, "utf8"));

for (const [name, build, folder] of [
  ["one tree", (base) => put(base, ".gsd/milestones/M001/note.md"), "milestones/M001"],
  ["one tree, on the tree itself", (base) => put(base, ".gsd/milestones/M001/note.md"), "milestones"],
  ["two equal trees", putEqualTrees, "milestones/M001"],
  ["an interrupted tree", (base) => put(base, ".gsd/milestones.migrating/M001/note.md"), "milestones.migrating/M001"],
  ["one tree with an older backup", (base) => {
    put(base, ".gsd/milestones/M001/note.md", "same\n");
    put(base, ".gsd-backups/migrate-1/M001/note.md", "same\n");
  }, "milestones/M001"],
] as Array<[string, (base: string) => void, string]>) {
  test(`the backup of ${name} keeps a named stream of a folder`, { skip: !windows }, async (t) => {
    const base = makeProject(t);
    build(base);
    writeFileSync(join(base, ".gsd", `${folder}:private`), "on a folder");

    await migrateToFlatPhase(base);

    assert.ok(existsSync(join(base, ".gsd/phases/01-foundation")));
    assert.deepEqual(streamsBelow(join(base, ".gsd-backups")), ["on a folder"]);
  });
}

/** Each folder of .gsd-backups with its files and their text. */
const backups = (base: string): Record<string, Record<string, string>> => {
  const root = join(base, ".gsd-backups");
  return Object.fromEntries((existsSync(root) ? readdirSync(root) : []).map((name) => [name, Object.fromEntries(
    Object.entries(fileBytes(join(root, name))).map(([path, bytes]) => [path, Buffer.from(bytes, "base64").toString("utf8")]),
  )]));
};

/** Everyone may not read this file or folder until the returned function runs. */
function denyRead(t: TestContext, path: string): () => void {
  const user = "*S-1-1-0"; // Everyone, in every language of Windows.
  if (windows) execFileSync("icacls", [path, "/deny", `${user}:(R)`]); else chmodSync(path, 0);
  let allow = () => {
    allow = () => {};
    if (windows) execFileSync("icacls", [path, "/remove:d", user]); else chmodSync(path, 0o700);
  };
  t.after(() => allow());
  return () => allow();
}
const root = !windows && process.getuid?.() === 0;

for (const [name, folder] of [["the project", "a %OS% & b ^ !OS! 100%"], ["a backup", ""]] as const) {
  test(`the ordinary move works with special characters in the path of ${name}`, async (t) => {
    const base = makeProject(t, { folder });
    const older = `.gsd-backups/migrate-${folder || "%OS% & b ^ !OS! 100%"}`;
    put(base, ".gsd/milestones/M001/note.md", "same\n");
    put(base, `${older}/M001/note.md`, "same\n");
    if (windows) for (const tree of [".gsd/milestones", older]) writeFileSync(join(base, tree, "M001:private"), "on a folder");

    await migrateToFlatPhase(base);

    assert.ok(existsSync(join(base, ".gsd/phases/01-foundation")));
    assert.deepEqual(Object.keys(backups(base)).map((copy) => `.gsd-backups/${copy}`), [older], "the equal backup was read and used again");
  });
}

/** The files of the plan folders; GSD's own log can grow. */
const planFiles = (base: string) => ["milestones", "phases"].map((tree) => fileBytes(join(base, ".gsd", tree)));

for (const [name, mark] of [["U+2028", "\u2028"], ["U+2029", "\u2029"]] as const) {
  test(`a folder with ${name} in its name stops the move, and its named stream is still there`, { skip: !windows }, async (t) => {
    const base = makeProject(t);
    put(base, ".gsd/milestones/M001/note.md");
    const folder = join(base, `.gsd/phases/A${mark}B`);
    put(folder, "mine.md");
    writeFileSync(`${folder}:one`, "only-value");
    const before = planFiles(base);

    await assert.rejects(migrateToFlatPhase(base), (error: Error) => error.message.includes(`(${folder.replace(mark, " ")} has a line break in its name; rename it first)`));

    assert.equal(readFileSync(`${folder}:one`, "utf8"), "only-value");
    assert.deepEqual(planFiles(base), before);
    renameSync(folder, join(base, ".gsd/phases/AB"));
    await migrateToFlatPhase(base);
    const copy = readdirSync(join(base, ".gsd-backups")).find((entry) => existsSync(join(base, ".gsd-backups", entry, "AB")));
    assert.equal(readFileSync(join(base, ".gsd-backups", copy!, "AB:one"), "utf8"), "only-value");
  });
}

test("a line break in the name of a stream stops the move, and every stream is still there", { skip: !windows }, async (t) => {
  const base = makeProject(t);
  put(base, ".gsd/milestones/M001/note.md");
  put(base, ".gsd/phases/ordinary/note.md");
  const folder = join(base, ".gsd/phases/ordinary");
  const streams = ["standard", "A\nB", "A\r\nB"];
  for (const stream of streams) writeFileSync(`${folder}:${stream}`, `value of ${stream}`);
  const before = planFiles(base);

  await assert.rejects(migrateToFlatPhase(base), (error: Error) =>
    error.message.includes(`(the named streams in ${join(base, ".gsd/phases")} cannot all be listed; rename what has a line break in its name there`));

  for (const stream of streams) assert.equal(readFileSync(`${folder}:${stream}`, "utf8"), `value of ${stream}`);
  assert.deepEqual(planFiles(base), before);
});

test("a plan folder that gets another spelling during the backup stops the move, and its stream is still there", { skip: !windows }, async (t) => {
  const base = makeProject(t);
  put(base, ".gsd/milestones/M001/note.md");
  put(base, ".gsd/phases/draft/mine.md");
  writeFileSync(join(base, ".gsd/phases:only"), "only-value");
  const copy = fs.cpSync;
  const restore = () => {
    fs.cpSync = copy;
    syncBuiltinESMExports();
  };
  t.after(restore);
  fs.cpSync = (...args) => {
    restore();
    renameSync(join(base, ".gsd/phases"), join(base, ".gsd/Phases"));
    copy(...args);
  };
  syncBuiltinESMExports();

  await assert.rejects(migrateToFlatPhase(base), (error: Error) =>
    error.message.includes(`(${join(base, ".gsd/phases")} is not there under exactly this name`) && /try again/u.test(error.message));

  assert.ok(readdirSync(join(base, ".gsd")).includes("Phases"), "the folder was renamed during the backup");
  assert.equal(readFileSync(join(base, ".gsd/Phases:only"), "utf8"), "only-value");
  assert.equal(readFileSync(join(base, ".gsd/Phases/draft/mine.md"), "utf8"), ".gsd/phases/draft/mine.md\n");
  assert.equal(readFileSync(join(base, ".gsd/milestones/M001/note.md"), "utf8"), ".gsd/milestones/M001/note.md\n");
});

test("a listing command that fails says what to do next", { skip: !windows }, (t) => {
  const root = join(makeProject(t), ".gsd");
  const command = process.env.ComSpec;
  t.after(() => {
    if (command === undefined) delete process.env.ComSpec;
    else process.env.ComSpec = command;
  });
  process.env.ComSpec = join(root, "missing.exe");

  assert.throws(() => gate.inventory(root), (error: Error) => error.message.includes(`${root} cannot be listed`)
    && /close programs that use this folder and try again.*report this message.*ENOENT/u.test(error.message));
});

test("a folder whose path is too long for the listing is refused", { skip: !windows }, (t) => {
  const base = makeProject(t);
  const small = join(base, "small");
  mkdirSync(small);
  process.chdir(small); // The listing of a path that is too long shows this folder.
  let folder = join(base, "long");
  while (folder.length < 8250) folder = join(folder, "x".repeat(200));
  mkdirSync(folder, { recursive: true });
  writeFileSync(`${folder}:one`, "only-value");

  assert.throws(() => gate.inventory(folder), (error: Error) => error.message.includes(folder) && /cannot all be listed.*shorten the name.*leave the project folder where it is/u.test(error.message));

  assert.equal(readFileSync(`${folder}:one`, "utf8"), "only-value");
});

test("a stream of a file that is not in the inventory is refused, unless the caller left that file out", { skip: !windows }, (t) => {
  const base = makeProject(t);
  put(base, "tree/kept.md");
  put(base, "tree/other.md");
  writeFileSync(join(base, "tree/other.md:one"), "x");
  const entries = gate.inventory(join(base, "tree"), (path) => path !== "other.md");
  assert.deepEqual(entries.map(({ path }) => path), ["", "kept.md"]);
  const { readdirSync: original } = fs;
  t.after(() => {
    fs.readdirSync = original;
    syncBuiltinESMExports();
  });
  // As if another program makes the file after GSD looked.
  fs.readdirSync = ((...args: Parameters<typeof original>) =>
    (Reflect.apply(original, fs, args) as unknown as string[]).filter((name) => name !== "other.md")) as unknown as typeof fs.readdirSync;
  syncBuiltinESMExports();

  assert.throws(() => gate.inventory(join(base, "tree")), (error: Error) => error.message.startsWith(`${join(base, "tree", "other.md")} has a named stream, but GSD did not find`));
});

test("ordinary names in any language move with their streams, and streams beside the plan folder stop nothing", async (t) => {
  const base = makeProject(t);
  const names = ["\u8a08\u753b \u306e\u30c7\u30a3\u30ec\u30af\u30c8\u30ea", "\u062e\u0637\u0629", "\u043f\u043b\u0430\u043d", "pl\u00e0n \u{1f680}", " leading", "$DATA", "R\u00e9pertoire de x"];
  put(base, ".gsd/milestones/M001/note.md");
  for (const name of names) put(base, `.gsd/phases/${name}/${name}.md`, "mine\n");
  put(base, ".gsd/phases-mine/note.md");
  if (windows) {
    for (const name of names) writeFileSync(join(base, `.gsd/phases/${name}:one`), name);
    writeFileSync(join(base, ".gsd/phases-mine:A\u2028B"), "beside");
  }

  await migrateToFlatPhase(base);

  const copy = join(base, ".gsd-backups", readdirSync(join(base, ".gsd-backups")).find((entry) => existsSync(join(base, ".gsd-backups", entry, names[0]!)))!);
  for (const name of names) {
    assert.equal(readFileSync(join(copy, name, `${name}.md`), "utf8"), "mine\n");
    if (windows) assert.equal(readFileSync(join(copy, `${name}:one`), "utf8"), name);
  }
});

/** The same place over the share that Windows makes for administrators. */
const overNetwork = (path: string): string => path.replace(/^([a-z]):/iu, "\\\\localhost\\$1$");
const noShare = windows && existsSync(overNetwork(tmpdir())) ? false : "this account cannot open its temporary folder over the network";

test("the listing of a network path has every named stream", { skip: noShare }, (t) => {
  const root = join(makeProject(t, { folder: "my project" }), ".gsd/milestones");
  put(root, "M001/note.md", "mine\n");
  put(root, "M001/a folder/plain.md", "also mine\n");
  const streams = { "": "tree", "M001": "folder", "M001/a folder": "inner folder", "M001/note.md": "file" };
  for (const [path, name] of Object.entries(streams)) writeFileSync(`${join(root, path)}:${name}`, `value of ${name}`);

  const listed = gate.inventory(overNetwork(root));

  assert.deepEqual(listed.map(({ path }) => path).sort(), ["", "M001", "M001/a folder", "M001/a folder/plain.md", "M001/note.md"]);
  for (const { path, streams: found } of listed) {
    const name = streams[path as keyof typeof streams];
    assert.deepEqual(found, name === undefined ? [] : [[name, gate.fileDigest(`${join(root, path)}:${name}`)]], path);
  }
  assert.deepEqual(listed, gate.inventory(root), "the drive letter gives the same list");
});

test("a network path that is too long to be listed is refused", { skip: noShare }, (t) => {
  const root = join(makeProject(t), ".gsd/milestones");
  const folder = join(root, "x".repeat(100));
  const longest = join(folder, "y".repeat(257 - overNetwork(folder).length - 1));
  mkdirSync(folder, { recursive: true });
  writeFileSync(longest, "mine");
  writeFileSync(`${longest}:private`, "on a file");
  const streamsOf = (tree: string) => gate.inventory(tree).flatMap(({ streams }) => streams.map(([name]) => name));
  assert.deepEqual(streamsOf(overNetwork(root)), ["private"]);

  writeFileSync(`${longest}y`, "mine");
  writeFileSync(`${longest}y:private`, "on a file");

  assert.throws(() => gate.inventory(overNetwork(root)), /is too long for a network path; shorten the name.*leave the project folder where it is/u);
  assert.deepEqual(streamsOf(root), ["private", "private"], "the drive letter has no such limit");
});

test("the name of a folder is never read as a command", async (t) => {
  const base = makeProject(t);
  const marker = join(base, "marker.txt");
  assert.equal(realpathSync.native(join(marker, "..")), base, "only this throwaway project may get the file");
  process.env["GSD_TEST_FOLDER"] = `x" & echo made> "${marker}" & rem `;
  t.after(() => { delete process.env["GSD_TEST_FOLDER"]; });
  put(base, ".gsd/milestones/M001/note.md");
  put(base, ".gsd-backups/migrate-%GSD_TEST_FOLDER%/M001/note.md");

  await migrateToFlatPhase(base);

  assert.equal(existsSync(marker), false);
  assert.ok(existsSync(join(base, ".gsd/phases/01-foundation")));
});

for (const tree of ["milestones", "milestones.migrating"]) {
  test(`the move of .gsd/${tree} stops before it writes when .gsd-backups is a link`, async (t) => {
    const base = makeProject(t);
    const outside = realpathSync.native(mkdtempSync(join(tmpdir(), "gsd-rescue-outside-")));
    t.after(() => rmSync(outside, { recursive: true, force: true }));
    put(outside, "migrate-1/mine.md", "of the user\n");
    put(base, `.gsd/${tree}/M001/note.md`);
    const link = join(base, ".gsd-backups");
    symlinkSync(outside, link, windows ? "junction" : "dir");
    assert.equal(realpathSync.native(link), outside, "the test may only reach its own folder");
    const before = fileBytes(join(base, ".gsd"));

    await assert.rejects(migrateToFlatPhase(base), /\.gsd-backups is a link or a file; put a plain folder in its place first/u);

    assert.deepEqual(fileBytes(join(base, ".gsd")), before);
    assert.equal(existsSync(join(base, ".gsd/migration")), false);
    assert.deepEqual(readdirSync(outside, { recursive: true }).length, 2);
    assert.equal(readFileSync(join(outside, "migrate-1/mine.md"), "utf8"), "of the user\n");
    unlinkSync(link);
    await migrateToFlatPhase(base);
    assert.equal(Object.keys(backups(base)).length, 1);
  });
}

test("an older backup that cannot be read completely stays as it is, beside a new one", { skip: !windows }, async (t) => {
  const base = makeProject(t);
  put(base, ".gsd/milestones/M001/note.md", "same\n");
  put(base, ".gsd-backups/migrate-1/M001/note.md", "same\n");
  writeFileSync(join(base, ".gsd/milestones/M001:private"), "newer");
  writeFileSync(join(base, ".gsd-backups/migrate-1/M001:private"), "older");
  mkdirSync(join(base, "elsewhere"));
  symlinkSync(join(base, "elsewhere"), join(base, ".gsd-backups/migrate-1/linked"), "junction");

  await migrateToFlatPhase(base);

  assert.equal(readFileSync(join(base, ".gsd-backups/migrate-1/M001:private"), "utf8"), "older");
  const [created] = readdirSync(join(base, ".gsd-backups")).filter((name) => name !== "migrate-1");
  assert.equal(readFileSync(join(base, ".gsd-backups", created!, "M001:private"), "utf8"), "newer");
});

for (const [name, path] of [["a file that the tree does not have", "M001/old.md"], ["a file under the reserved name", "__phases/unique.md"]] as const) {
  test(`an older backup with ${name} is not used again and not changed`, async (t) => {
    const base = makeProject(t);
    put(base, ".gsd/milestones/M001/note.md", "same\n");
    put(base, ".gsd/phases/old.md");
    put(base, ".gsd-backups/migrate-1/M001/note.md", "same\n");
    put(base, `.gsd-backups/migrate-1/${path}`, "only here\n");

    await migrateToFlatPhase(base);

    const { "migrate-1": older, ...others } = backups(base);
    assert.deepEqual(older, { "M001/note.md": "same\n", [path]: "only here\n" });
    assert.deepEqual(Object.values(others), [{ "M001/note.md": "same\n" }, { "old.md": ".gsd/phases/old.md\n" }]);
  });
}

test("the ordinary move keeps a checked copy of .gsd/phases, and changes no older one", async (t) => {
  const base = makeProject(t);
  put(base, ".gsd/milestones/M001/note.md");
  put(base, ".gsd/phases/01-foundation/mine.md", "only here\n");
  put(base, ".gsd/phases/loose.md", "also only here\n");
  mkdirSync(join(base, ".gsd/phases/empty"));
  put(base, ".gsd-backups/migrate-1-phases/loose.md", "of an earlier run\n");
  if (windows) writeFileSync(join(base, ".gsd/phases:private"), "on the folder");

  await migrateToFlatPhase(base);

  const saved = backups(base);
  assert.deepEqual(saved["migrate-1-phases"], { "loose.md": "of an earlier run\n" });
  const copy = Object.keys(saved).find((name) => saved[name]!["01-foundation/mine.md"] === "only here\n");
  assert.ok(copy, "the files that existed only in .gsd/phases");
  assert.deepEqual(saved[copy], { "01-foundation/mine.md": "only here\n", "loose.md": "also only here\n" });
  assert.ok(existsSync(join(base, ".gsd-backups", copy, "empty")));
  if (windows) assert.equal(readFileSync(join(base, `.gsd-backups/${copy}:private`), "utf8"), "on the folder");
  await migrateToFlatPhase(base);
  assert.deepEqual(backups(base), saved, "a healthy start adds none");
});

test("a write in .gsd/phases that the start finishes is in the copy too", async (t) => {
  const base = makeProject(t);
  put(base, ".gsd/milestones/M001/note.md");
  put(base, ".gsd/phases/before.md", "before\n");
  beginManagedProjectionMutation(join(base, ".gsd/phases/pending.md"), "write", "new text\n", "utf8")!.handle.close();

  await migrateToFlatPhase(base);

  const kept = Object.values(backups(base));
  assert.ok(kept.some((files) => files["before.md"] === "before\n" && files["pending.md"] === "new text\n"), JSON.stringify(kept));
});

for (const [name, path, content] of [
  ["an empty file where the other tree has the full one", "note.md", ""],
  ["an empty file that the other tree does not have", "empty.md", ""],
  ["a staging file with the bytes of another file", `.gsd-projection-tmp-${UUID}`, "same\n"],
  ["a second copy under another name", "note-of-mine.md", "same\n"],
] as const) {
  test(`a tree with ${name} is saved as a whole before it goes`, async (t) => {
    const base = makeProject(t);
    put(base, ".gsd/milestones/M001/note.md", "same\n");
    put(base, ".gsd/milestones.migrating/M001/other.md", "same\n");
    put(base, `.gsd/milestones.migrating/M001/${path}`, content);

    await migrateToFlatPhase(base);

    assert.equal(existsSync(join(base, ".gsd/milestones.migrating")), false);
    assert.deepEqual(Object.values(backups(base)), [{ "M001/note.md": "same\n" }, { "M001/other.md": "same\n", [`M001/${path}`]: content }]);
  });
}

for (const tree of ["milestones", "milestones.migrating"]) {
  for (const path of ["__phases", "__phases/note.md"]) {
    test(`.gsd/${tree}/${path} is refused before the first write`, async (t) => {
      const base = makeProject(t);
      put(base, `.gsd/${tree}/M001/note.md`);
      put(base, `.gsd/${tree}/${path}`, "only here\n");
      const before = fileBytes(base);

      await assert.rejects(migrateToFlatPhase(base), (error: Error) => error.message.includes(`.gsd/${tree}/__phases has a name that is reserved for compatibility with older backups`));

      assert.deepEqual(fileBytes(base), before);
      assert.equal(existsSync(join(base, ".gsd-backups")), false);
    });
  }
}

test("a tree that an unfinished write changes after the backup stops the start, and the next start saves it", async (t) => {
  const base = makeProject(t);
  put(base, ".gsd/milestones/M001/note.md", "same\n");
  const pending = join(base, ".gsd/milestones/M001/pending.md");
  beginManagedProjectionMutation(pending, "write", "new text\n", "utf8")!.handle.close();

  await assert.rejects(migrateToFlatPhase(base), /an unfinished move changed the plan folders after the backup/u);

  assert.equal(readFileSync(pending, "utf8"), "new text\n");
  assert.equal(existsSync(join(base, ".gsd/phases")), false);
  await migrateToFlatPhase(base);
  assert.deepEqual(Object.values(backups(base)), [{ "M001/note.md": "same\n" }, { "M001/note.md": "same\n", "M001/pending.md": "new text\n" }]);
});

for (const mode of ["rename", "changed stream", "copy"] as const) {
  test(`a migration that is rolled back keeps the only copy of a named stream (${mode})`, { skip: !windows }, async (t) => {
    t.after(() => _setFlatPhaseMigrationBoundaryForTest(null));
    const base = makeProject(t);
    put(base, ".gsd/milestones/M001/note.md");
    put(base, ".gsd/phases/old.md");
    const stream = join(base, ".gsd/milestones/M001:private");
    writeFileSync(stream, "on a folder");
    if (mode === "copy") {
      t.after(_resetProjectionRootIdentityLockHealthForTest);
      _latchProjectionRootIdentityLockForTest();
    }
    let failed = false;
    _setFlatPhaseMigrationBoundaryForTest((stage, path) => {
      if (mode === "changed stream" && stage === "after-move" && path.endsWith("milestones.migrating")) {
        writeFileSync(stream, "changed");
      }
      if (failed || stage !== "before-remove" || !path.endsWith("phases")) return;
      failed = true; // Only once, so that the roll-back gets to its last step.
      throw new Error("disk full");
    });

    await assert.rejects(migrateToFlatPhase(base), /disk full/u);

    assert.ok(existsSync(join(base, ".gsd/milestones/M001/note.md")));
    assert.ok(existsSync(join(base, ".gsd/phases/old.md")), "the roll-back got to its last step");
    const copies = Object.keys(backups(base));
    const savedStream = (name: string) => join(base, ".gsd-backups", name, "M001:private");
    if (mode === "copy") assert.equal(existsSync(stream), false);
    else assert.equal(readFileSync(stream, "utf8"), mode === "rename" ? "on a folder" : "changed");
    assert.equal(copies.length, mode === "rename" ? 0 : 1);
    if (mode !== "rename") assert.equal(readFileSync(savedStream(copies[0]!), "utf8"), "on a folder");

    await migrateToFlatPhase(base);
    const saved = Object.keys(backups(base)).map(savedStream).filter(existsSync).map((path) => readFileSync(path, "utf8"));
    assert.deepEqual(saved.sort(), mode === "changed stream" ? ["changed", "on a folder"] : ["on a folder"]);
  });
}

test("phase files that cannot all be copied stop the migration before anything moves", { skip: root }, async (t) => {
  const base = makeProject(t);
  put(base, ".gsd/milestones/M001/note.md");
  put(base, ".gsd/phases/a.md");
  put(base, ".gsd/phases/b.md");
  const before = fileBytes(join(base, ".gsd"));
  const allow = denyRead(t, join(base, ".gsd/phases/b.md"));

  await assert.rejects(migrateToFlatPhase(base));

  allow();
  const after = fileBytes(join(base, ".gsd"));
  for (const [file, bytes] of Object.entries(before)) assert.equal(after[file], bytes, file);
  assert.deepEqual(Object.values(backups(base)).filter((files) => "a.md" in files), [], "no half copy stays");
});

const ordinary: Record<string, (base: string) => void> = {
  "one nested tree": (base) => put(base, ".gsd/milestones/M001/note.md"),
  "one interrupted tree": (base) => put(base, ".gsd/milestones.migrating/M001/note.md"),
  "one nested tree beside empty folders": (base) => {
    put(base, ".gsd/milestones/M001/note.md");
    mkdirSync(join(base, ".gsd/milestones.migrating/M001"), { recursive: true });
  },
  "two equal trees": putEqualTrees,
  "an interrupted copy with a staging file": (base) => {
    putEqualTrees(base);
    put(base, ".gsd/milestones/M001/later.md", "not copied yet\n");
    put(base, `.gsd/milestones.migrating/M001/.gsd-projection-tmp-${UUID}`, "not copied yet\n");
  },
};

for (const [name, build] of Object.entries(ordinary)) {
  test(`${name}: the ordinary migration still runs`, async (t) => {
    const base = makeProject(t);
    build(base);

    await migrateToFlatPhase(base);

    assert.ok(existsSync(join(base, ".gsd/phases/01-foundation")));
    assert.equal(needsFlatPhaseMigration(base), false);
  });
}

test("a healthy flat project with git metadata and an open record is not stuck", (t) => {
  const base = makeProject(t);
  put(base, ".gsd/phases/01-foundation/01-ROADMAP.md");
  put(base, ".gsd/milestones/M001/M001-META.json", "{}");
  put(base, ".gsd/migration/unbound-projection-evidence.json", JSON.stringify([{ logicalPath: "phases/01-foundation", evidencePath: "phases/x" }]));

  assert.equal(layoutRescueReason(base), null);
});

for (const [name, path, content] of [
  ["a recovery record", "unbound-projection-evidence.json", [{ logicalPath: "milestones.migrating", evidencePath: ".gsd-projection-exchange-x" }]],
  ["an unfinished move of an older version", `projection-mutations/${UUID}.json`, { operation: "remove-tree", logicalPath: "milestones.migrating" }],
  ["a damaged record", "unbound-projection-evidence.json", "{"],
] as const) {
  test(`${name} for a nested tree needs the rescue`, async (t) => {
    const base = makeProject(t);
    put(base, ".gsd/milestones/M001/note.md");
    put(base, `.gsd/migration/${path}`, typeof content === "string" ? content : JSON.stringify(content));
    const before = fileBytes(join(base, ".gsd"));

    await assert.rejects(migrateToFlatPhase(base), LayoutRescueRequiredError);

    assert.deepEqual(fileBytes(join(base, ".gsd")), before);
  });
}

test("git metadata that differs in both nested trees of a healthy flat project is no reason to stop", (t) => {
  const base = makeProject(t);
  put(base, ".gsd/phases/01-foundation/01-ROADMAP.md");
  put(base, ".gsd/milestones/M001/M001-META.json", "{}");
  put(base, ".gsd/milestones.migrating/M001/M001-META.json", "{ }");

  assert.equal(layoutRescueReason(base), null);
});

const odd: Record<string, (base: string, t: TestContext) => void | (() => void)> = {
  "with a file named .gsd/milestones": (base) => put(base, ".gsd/milestones", "a file of the user\n"),
  "with a folder named like a roadmap": (base) => put(base, ".gsd/phases/01-foundation/00-ROADMAP.md/mine.md"),
  "with only git metadata under another spelling": (base) => put(base, ".gsd/Milestones/M001/M001-META.json", "{}"),
  "with a .gsd-backups that is a link": (base) => {
    mkdirSync(join(base, "elsewhere"));
    symlinkSync(join(base, "elsewhere"), join(base, ".gsd-backups"), windows ? "junction" : "dir");
  },
  ...(root ? {} : {
    "with a .gsd/milestones that cannot be read": (base: string, t: TestContext) => {
      put(base, ".gsd/milestones/M001/M001-META.json", "{}");
      const allow = denyRead(t, join(base, ".gsd/milestones"));
      assert.throws(() => readdirSync(join(base, ".gsd/milestones")), "the test needs a folder that cannot be read");
      return allow;
    },
  }),
};
for (const [name, build] of Object.entries(odd)) {
  test(`a healthy flat project ${name} starts and writes`, async (t) => {
    let allow: void | (() => void);
    t.after(() => allow?.()); // Before the project is removed.
    const base = makeProject(t);
    put(base, ".gsd/phases/01-foundation/01-ROADMAP.md");
    allow = build(base, t);

    assert.equal(layoutRescueReason(base), null);
    assert.equal(needsFlatPhaseMigration(base), false);
    await migrateToFlatPhase(base);
    atomicWriteSync(join(base, ".gsd/STATE.md"), "# State\n");
  });
}

test("a folder named like the only roadmap is no roadmap and no crash", async (t) => {
  const base = makeProject(t);
  put(base, ".gsd-backups/migrate-1/M001/note.md");
  put(base, ".gsd/phases/01-foundation/01-ROADMAP.md/mine.md");

  assert.match(layoutRescueReason(base) ?? "", /the database expects plan files/u);
  await migrateToFlatPhase(base);
});

test("another spelling with plan files still stops a flat project", async (t) => {
  const base = makeProject(t);
  put(base, ".gsd/phases/01-foundation/01-ROADMAP.md");
  put(base, ".gsd/Milestones/M001/note.md", "only here\n");

  await assert.rejects(migrateToFlatPhase(base), /\.gsd\/Milestones is another spelling of milestones; rename it first/u);
  assert.throws(() => atomicWriteSync(join(base, ".gsd/STATE.md"), "# State\n"), /stuck between two file layouts/u);
});

test("a recovery record without any plan folder needs the rescue only when the database expects plan files", async (t) => {
  const base = makeProject(t);
  put(base, ".gsd/migration/unbound-projection-evidence.json", JSON.stringify([
    { logicalPath: "milestones", evidencePath: ".gsd-projection-exchange-x" },
  ]));

  await assert.rejects(migrateToFlatPhase(base), /an earlier move left recovery records/u);
  assert.throws(() => atomicWriteSync(join(base, ".gsd/STATE.md"), "# State\n"), /stuck between two file layouts/u);
  closeDatabase();
  assert.equal(needsFlatPhaseMigration(base), false, "the start does not open the database to find out");
  assert.equal(layoutRescueReason(base), null, "reading goes on while nobody can tell");
});

test("lost plan files are named only when the database expects them and a backup exists", (t) => {
  const base = makeProject(t);
  const lost = /the database expects plan files/u;
  assert.equal(layoutRescueReason(base), null, "a new project without a backup");

  put(base, ".gsd-backups/migrate-1/M001/note.md", "only here\n");
  assert.match(layoutRescueReason(base) ?? "", lost);
  assert.ok(layoutRescueReason(base)!.endsWith("Possible copies, not checked: .gsd-backups/migrate-1. Commands that write files still work"));
  mkdirSync(join(base, ".gsd/phases"));
  assert.match(layoutRescueReason(base) ?? "", lost, "an empty folder is no layout");
  put(base, ".gsd/phases/scratch.md");
  assert.match(layoutRescueReason(base) ?? "", lost, "a stray file is no layout");
  put(base, ".gsd/phases/01-foundation/01-ROADMAP.md", "\n");
  assert.match(layoutRescueReason(base) ?? "", lost, "an empty roadmap is no layout");
  put(base, ".gsd/phases/01-foundation/01-ROADMAP.md");
  assert.equal(layoutRescueReason(base), null, "a flat project that kept its backup");
});

test("lost plan files are only a warning: nothing is refused, and GSD writes the roadmap again", async (t) => {
  const base = makeProject(t);
  put(base, ".gsd-backups/migrate-1/M001/note.md", "only here\n");

  assert.equal(needsFlatPhaseMigration(base), false);
  await migrateToFlatPhase(base);
  atomicWriteSync(join(base, ".gsd/STATE.md"), "# State\n");
  put(base, ".gsd/migration/unbound-projection-evidence.json", "{");
  const { issues } = await runGSDDoctor(base);
  assert.equal(issues.filter((issue) => issue.code === "layout_rescue_required").length, 1, "doctor names it");
  assert.ok(issues.some((issue) => issue.code === "unresolved_projection_evidence"), "and makes its other checks");
  rmSync(join(base, ".gsd/migration/unbound-projection-evidence.json"));
  await reconcileBeforeDispatch(base);
  const roadmap = join(base, ".gsd/phases/01-foundation/01-ROADMAP.md");
  await repairProjectionDrift(base);
  assert.ok(existsSync(roadmap), "the repair before a dispatch");
  rmSync(join(base, ".gsd/phases"), { recursive: true });
  await runGSDDoctor(base, { fix: true });

  assert.ok(existsSync(roadmap), "the repair of doctor");
  assert.equal(layoutRescueReason(base), null);
  assert.deepEqual(backups(base), { "migrate-1": { "M001/note.md": "only here\n" } });
});

for (const [name, path] of [["an old backup", ".gsd-backups/migrate-1/M001/note.md"], ["the record of a rescue", ".gsd/rescue-receipt.json"]] as const) {
  test(`the start makes no database for a project that has only ${name}`, async (t) => {
    const base = makeProject(t);
    closeDatabase();
    rmSync(join(base, ".gsd"), { recursive: true });
    mkdirSync(join(base, ".gsd"));
    put(base, path);

    assert.deepEqual((await startSession(base)).filter((message) => /file layouts/u.test(message)), []);

    assert.equal(existsSync(join(base, ".gsd/gsd.db")), false);
  });
}

/** A flat project with its roadmap: nothing to move and nothing lost. */
const makeHealthy = (t: TestContext): string => {
  const base = makeProject(t);
  put(base, ".gsd/phases/01-foundation/01-ROADMAP.md");
  return base;
};

test("a healthy project starts although .gsd-backups is a file", async (t) => {
  const base = makeHealthy(t);
  put(base, ".gsd-backups", "a file of the user\n");

  assert.equal(layoutRescueReason(base), null);
  assert.equal(needsFlatPhaseMigration(base), false);
  await migrateToFlatPhase(base);
  atomicWriteSync(join(base, ".gsd/STATE.md"), "# State\n");
});

test("a healthy project starts although .gsd-backups cannot be read", { skip: root }, async (t) => {
  const base = makeHealthy(t);
  put(base, ".gsd-backups/migrate-1/M001/note.md");
  const allow = denyRead(t, join(base, ".gsd-backups"));
  assert.throws(() => readdirSync(join(base, ".gsd-backups")), "the test needs a folder that cannot be read");

  assert.equal(layoutRescueReason(base), null);
  assert.equal(needsFlatPhaseMigration(base), false);
  await migrateToFlatPhase(base);
  atomicWriteSync(join(base, ".gsd/STATE.md"), "# State\n");
  allow();
});

test("a healthy start does not list .gsd-backups", (t) => {
  const base = makeHealthy(t);
  put(base, ".gsd-backups/migrate-1/M001/note.md");
  const listed: string[] = [];
  const { readdirSync: original } = fs;
  t.after(() => {
    fs.readdirSync = original;
    syncBuiltinESMExports();
  });
  fs.readdirSync = ((path: fs.PathLike, ...rest: unknown[]) => {
    listed.push(String(path));
    return Reflect.apply(original, fs, [path, ...rest]);
  }) as typeof fs.readdirSync;
  syncBuiltinESMExports();

  assert.equal(layoutRescueReason(base), null);
  assert.equal(needsFlatPhaseMigration(base), false);

  assert.ok(listed.length > 0, "the test sees what the product lists");
  assert.deepEqual(listed.filter((path) => path.includes(".gsd-backups")), []);
});

test("a migrated project can plan its next milestone", (t) => {
  const base = makeProject(t, { bound: false });
  put(base, ".gsd-backups/migrate-1/M001/note.md");
  put(base, ".gsd/phases/01-foundation/01-ROADMAP.md");
  insertMilestone({ id: "M002", title: "Next", status: "active", planning: { vision: "More" } });

  assert.equal(layoutRescueReason(base), null, "one missing roadmap is repaired by the ordinary render");
  atomicWriteSync(join(base, ".gsd/phases/02-next/02-ROADMAP.md"), "# M002: Next\n");
  rmSync(join(base, ".gsd/phases"), { recursive: true });
  atomicWriteSync(join(base, ".gsd/phases/01-foundation/01-ROADMAP.md"), "# M001: Foundation\n");
});

test("lost plan files do not stop a project whose database expects none", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "gsd-rescue-gate-"));
  t.after(() => {
    closeDatabase();
    rmSync(base, { recursive: true, force: true });
  });
  put(base, ".gsd-backups/migrate-1/M001/note.md");
  mkdirSync(join(base, ".gsd"));
  openDatabase(join(base, ".gsd", "gsd.db"));
  insertMilestone({ id: "M001", title: "Not planned yet", status: "queued" });

  await migrateToFlatPhase(base);
  atomicWriteSync(join(base, ".gsd", "STATE.md"), "# State\n");
});

test("an empty database keeps the way over /gsd recover", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "gsd-rescue-gate-"));
  t.after(() => {
    closeDatabase();
    rmSync(base, { recursive: true, force: true });
  });
  putEqualTrees(base);
  put(base, ".gsd/milestones.migrating/M001/more.md");
  put(base, `.gsd/migration/projection-mutations/${UUID}.json`, JSON.stringify({ operation: "remove-tree", logicalPath: "notes" }));
  openDatabase(join(base, ".gsd", "gsd.db"));

  await assert.rejects(migrateToFlatPhase(base), /\/gsd recover/u);

  assert.equal(layoutRescueReason(base), null);
  assert.ok(existsSync(join(base, ".gsd/milestones.migrating/M001/more.md")));
});

test("a migration that runs elsewhere is not a stuck project, but managed writes wait for it", async (t) => {
  const base = makeProject(t);
  putEqualTrees(base);
  put(base, ".gsd/milestones.migrating/M001/more.md");
  const lock = join(base, ".gsd/migration/flat-phase-migration.lock");
  mkdirSync(lock, { recursive: true });
  assert.equal(layoutRescueReason(base), null);
  const state = join(base, ".gsd/STATE.md");
  const write = () => atomicWriteSync(state, "# State\n");
  assert.throws(write, /Try again in a moment/u);
  await gate.asLayoutOwner(join(base, "elsewhere"), async () => assert.throws(write, /Try again in a moment/u, "the owner of another project"));
  let late: Promise<void> | undefined;
  await gate.asLayoutOwner(base, async () => { late = new Promise((done) => setTimeout(done, 50)).then(write); });
  await assert.rejects(late!, /Try again in a moment/u, "work that outlives the run");
  assert.equal(existsSync(state), false);
  await gate.asLayoutOwner(base, async () => write());
  assert.ok(existsSync(state), "the run that holds the lock");

  const old = new Date(Date.now() - 11 * 60_000);
  utimesSync(lock, old, old);
  assert.match(layoutRescueReason(base) ?? "", /not the same/u);
});

test("a session keeps the decision that a project is stuck, and never the decision that it is not", (t) => {
  const base = makeProject(t);
  const write = () => atomicWriteSync(join(base, ".gsd/STATE.md"), "# State\n");
  write();
  putEqualTrees(base);
  put(base, ".gsd/milestones.migrating/M001/more.md");
  assert.throws(write, /stuck between two file layouts/u);
  rmSync(join(base, ".gsd/milestones.migrating"), { recursive: true });
  assert.throws(write, /stuck between two file layouts/u, "the trees are not read again for each write");

  assert.equal(layoutRescueReason(base), null, "a new check, as at a start or by doctor");

  write();
});

test("a stuck project refuses managed writes and typed resolutions, and doctor names the rescue first", async (t) => {
  const base = makeProject(t);
  putEqualTrees(base);
  put(base, ".gsd/milestones.migrating/M001/more.md");
  put(base, ".gsd/notes/.gsd-projection-remove-x/later.md");
  put(base, ".gsd/migration/unbound-projection-evidence.json", JSON.stringify([
    { evidencePath: "notes/.gsd-projection-remove-x", evidenceIdentity: null, kind: "quarantine", logicalPath: "notes/result.md", scope: "tree", transition: "retained" },
  ]));
  const before = fileBytes(join(base, ".gsd"));

  assert.throws(() => atomicWriteSync(join(base, ".gsd", "STATE.md"), "# State\n"), /stuck between two file layouts.*\/gsd doctor rescue/u);
  process.chdir(base);
  const id = `evidence:sha256:${"0".repeat(64)}`;
  await assert.rejects(
    handleDoctor(`resolve-evidence ${id} --action=discard --consent=discard:sha256:${"0".repeat(64)}`, { ui: { notify() {} } } as never, {} as never),
    /stuck between two file layouts.*\/gsd doctor rescue/u,
  );
  for (const fix of [false, true]) {
    const report = await runGSDDoctor(base, { fix });
    assert.equal(report.issues.filter((issue) => issue.code === "layout_rescue_required").length, 1);
    assert.equal(report.issues.some((issue) => issue.code === "unresolved_projection_evidence"), false, "no single steps are offered");
    const crowded = { ...report, issues: [...report.issues, ...Array.from({ length: 20 }, () => ({ ...report.issues.at(-1)!, severity: "error" as const }))] };
    const text = formatDoctorReport(crowded, { maxIssues: 1 });
    assert.match(text, /ERROR\] project: This project is stuck.*Run \/gsd doctor rescue.*gsd headless doctor rescue/u);
    assert.doesNotMatch(text, /not lost/u, "nobody checked that");
  }
  const after = fileBytes(join(base, ".gsd"));
  for (const path of Object.keys(before)) assert.equal(after[path], before[path], path);
  assert.equal(existsSync(join(base, ".gsd/phases")), false);
});

test("doctor heal does not hand a stuck project to a model", async (t) => {
  const base = makeProject(t);
  const sent: unknown[] = [];
  const workflow = process.env["GSD_WORKFLOW_PATH"];
  t.after(() => { if (workflow === undefined) delete process.env["GSD_WORKFLOW_PATH"]; else process.env["GSD_WORKFLOW_PATH"] = workflow; });
  put(base, "workflow.md");
  process.env["GSD_WORKFLOW_PATH"] = join(base, "workflow.md");
  process.chdir(base);
  putEqualTrees(base);
  put(base, ".gsd/milestones.migrating/M001/more.md");
  let shown = "";

  await handleDoctor("heal", { ui: { notify: (message: string) => { shown += message; } } } as never, {
    sendMessage: (message: unknown) => sent.push(message), getActiveTools: () => [], setActiveTools() {},
  } as never);

  assert.match(shown, /Run \/gsd doctor rescue/u);
  assert.deepEqual(sent, []);
});

test("the session starts on a stuck project and shows the message once", async (t) => {
  const base = makeProject(t);
  putEqualTrees(base);
  put(base, ".gsd/milestones.migrating/M001/more.md");
  const trees = join(base, "before");
  cpSync(join(base, ".gsd"), trees, { recursive: true, filter: (path) => !/gsd\.db/u.test(path) });
  closeDatabase();

  const shown = await startSession(base);

  assert.equal(shown.filter((message) => /stuck between two file layouts.*Run \/gsd doctor rescue/u.test(message)).length, 1);
  for (const tree of ["milestones", "milestones.migrating"]) {
    assert.deepEqual(readdirSync(join(base, ".gsd", tree), { recursive: true }).sort(), readdirSync(join(trees, tree), { recursive: true }).sort());
  }
});
