// Project/App: gsd-pi
// File Purpose: A state folder whose database another process has open must not be moved (#3636).

import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { migrateToExternalState } from "../migrate-external.ts";
import { ensureGsdSymlink, externalGsdRoot, moveStateDirectory, repoIdentity } from "../repo-identity.ts";
import { isWorkflowDatabaseInUse } from "../workflow-db-locks.ts";

const sqlite = createRequire(import.meta.url)("node:sqlite");
const isWindows = process.platform === "win32";
const canSeeOpenFiles = isWindows
  || ["lsof", "fuser"].some((tool) => spawnSync(tool, ["-V"], { stdio: "ignore" }).error === undefined);
const needsOpenFileCheck = { skip: canSeeOpenFiles ? false : "needs lsof or fuser" };
const windowsOnly = { skip: isWindows ? false : "Windows refuses to rename a folder with an open file" };

const HOLDER = [
  "const { DatabaseSync } = require('node:sqlite');",
  "const db = new DatabaseSync(process.argv[1]);",
  "db.exec('PRAGMA journal_mode=WAL; CREATE TABLE IF NOT EXISTS log(entry TEXT)');",
  "db.exec(\"INSERT INTO log VALUES('before')\");",
  "process.stdout.write('open');",
  "process.stdin.once('data', () => {",
  "  db.exec(\"INSERT INTO log VALUES('after')\");",
  "  db.close();",
  "  process.exit(0);",
  "});",
].join("\n");

let root: string;
let repo: string;
let savedStateDir: string | undefined;
let holders: ChildProcess[];

function git(...args: string[]): void {
  execFileSync("git", args, { cwd: repo, stdio: "ignore" });
}

async function holdOpen(database: string): Promise<ChildProcess> {
  const child = spawn(process.execPath, ["--no-warnings", "-e", HOLDER, database], {
    cwd: root,
    stdio: ["pipe", "pipe", "inherit"],
  });
  holders.push(child);
  await Promise.race([
    once(child.stdout!, "data"),
    once(child, "exit").then(() => { throw new Error("the holder process ended early"); }),
  ]);
  return child;
}

/** The other session writes once more and closes its database. */
async function finish(child: ChildProcess): Promise<void> {
  const exited = once(child, "exit");
  child.stdin!.write("go\n");
  assert.equal((await exited)[0], 0, "the other session must be able to write and close");
}

function writeState(folder: string): void {
  mkdirSync(join(folder, "activity"), { recursive: true });
  writeFileSync(join(folder, "activity", "001.jsonl"), "activity");
  writeFileSync(join(folder, "DECISIONS.md"), "decisions");
  writeFileSync(join(folder, "STATE.md"), "state");
}

function assertStateWhole(folder: string): void {
  assert.equal(readFileSync(join(folder, "activity", "001.jsonl"), "utf8"), "activity");
  assert.equal(readFileSync(join(folder, "DECISIONS.md"), "utf8"), "decisions");
  assert.equal(readFileSync(join(folder, "STATE.md"), "utf8"), "state");
}

function entries(folder: string): string[] {
  const db = new sqlite.DatabaseSync(join(folder, "gsd.db"));
  const rows = db.prepare("SELECT entry FROM log ORDER BY rowid").all() as Array<{ entry: string }>;
  db.close();
  return rows.map((row) => row.entry);
}

const projects = (): string[] => readdirSync(join(root, "state", "projects"));
const marker = (): string => readFileSync(join(repo, ".gsd-id"), "utf8").trim();

beforeEach(() => {
  holders = [];
  const created = mkdtempSync(join(tmpdir(), "gsd-in-use-"));
  root = isWindows ? realpathSync.native(created) : realpathSync(created);
  repo = join(root, "repo");
  mkdirSync(repo);
  git("init", "-b", "main");
  savedStateDir = process.env.GSD_STATE_DIR;
  process.env.GSD_STATE_DIR = join(root, "state");
});

afterEach(async () => {
  for (const child of holders) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    const exited = once(child, "exit");
    child.kill("SIGKILL");
    await exited;
  }
  if (savedStateDir === undefined) delete process.env.GSD_STATE_DIR;
  else process.env.GSD_STATE_DIR = savedStateDir;
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe("a changed remote while another session has the database open", () => {
  test("ensureGsdSymlink keeps the folder and moves it at a later start", needsOpenFileCheck, async () => {
    const before = ensureGsdSymlink(repo);
    writeState(before);
    const other = await holdOpen(join(before, "gsd.db"));
    git("remote", "add", "origin", "https://example.com/acme/demo.git");

    const messages: string[] = [];
    assert.equal(ensureGsdSymlink(repo, (message) => messages.push(message)), before);

    assertStateWhole(before);
    assert.deepEqual(projects(), [basename(before)], "no second state folder");
    assert.equal(realpathSync(join(repo, ".gsd")), realpathSync(before));
    assert.equal(marker(), basename(before));
    assert.equal(messages.length, 1);
    assert.match(messages[0]!, /in use/);

    await finish(other);
    const after = ensureGsdSymlink(repo, (message) => messages.push(message));

    assert.notEqual(after, before);
    assertStateWhole(after);
    assert.deepEqual(entries(after), ["before", "after"]);
    assert.deepEqual(projects(), [basename(after)]);
    assert.equal(realpathSync(join(repo, ".gsd")), realpathSync(after));
    assert.equal(marker(), basename(after));
    assert.equal(messages.length, 1, "a move that works says nothing");
  });

  test("externalGsdRoot answers with the folder in use", needsOpenFileCheck, async () => {
    const before = ensureGsdSymlink(repo);
    writeState(before);
    await holdOpen(join(before, "gsd.db"));
    git("remote", "add", "origin", "https://example.com/acme/demo.git");

    assert.equal(externalGsdRoot(repo), before);
    assertStateWhole(before);
    assert.deepEqual(projects(), [basename(before)]);
  });

  test("the link follows a move that could not delete the whole old folder", windowsOnly, (t) => {
    const before = ensureGsdSymlink(repo);
    writeState(before);
    writeFileSync(join(before, "gsd.db"), "db");
    git("remote", "add", "origin", "https://example.com/acme/demo.git");
    // A destination that has metadata only is filled by copy, then delete.
    const computed = join(root, "state", "projects", repoIdentity(repo));
    mkdirSync(computed);
    writeFileSync(join(computed, "repo-meta.json"), "{}");
    const open = openSync(join(before, "STATE.md"), "r");
    t.after(() => closeSync(open));

    assert.equal(ensureGsdSymlink(repo), computed);
    assertStateWhole(computed);
    assert.equal(realpathSync(join(repo, ".gsd")), realpathSync(computed));
    assert.equal(marker(), basename(computed));
  });
});

describe("moveStateDirectory", () => {
  test("refuses to copy a database in use into a folder that has files", needsOpenFileCheck, async () => {
    const [from, to] = [join(root, "from"), join(root, "to")];
    writeState(from);
    mkdirSync(to);
    writeFileSync(join(to, "repo-meta.json"), "{}");
    await holdOpen(join(from, "gsd.db"));

    assert.throws(() => moveStateDirectory(from, to), /database open/);
    assertStateWhole(from);
    assert.deepEqual(readdirSync(to), ["repo-meta.json"]);
  });

  test("leaves nothing in the destination when the copy fails", () => {
    const [from, to] = [join(root, "from"), join(root, "to")];
    writeState(from);
    // A folder where the source has a file makes the copy fail part-way.
    mkdirSync(join(to, "STATE.md"), { recursive: true });

    assert.throws(() => moveStateDirectory(from, to));
    assertStateWhole(from);
    assert.deepEqual(readdirSync(to), ["STATE.md"]);
  });

  test("replaces an empty destination folder", () => {
    const [from, to] = [join(root, "from"), join(root, "to")];
    writeState(from);
    mkdirSync(to);

    moveStateDirectory(from, to);
    assert.equal(existsSync(from), false);
    assertStateWhole(to);
  });

  test("another open file in the folder stops the move", windowsOnly, (t) => {
    const [from, to] = [join(root, "from"), join(root, "to")];
    writeState(from);
    writeFileSync(join(from, "gsd.db"), "db");
    const open = openSync(join(from, "STATE.md"), "r");
    t.after(() => closeSync(open));

    assert.throws(() => moveStateDirectory(from, to));
    assertStateWhole(from);
    assert.equal(existsSync(join(from, "gsd.db")), true);
    assert.equal(existsSync(to), false);
  });
});

describe("the first move of a local .gsd folder", () => {
  test("does not start while another session has the database open", needsOpenFileCheck, async () => {
    const local = join(repo, ".gsd");
    writeState(local);
    const other = await holdOpen(join(local, "gsd.db"));

    const refused = migrateToExternalState(repo);
    assert.equal(refused.migrated, false);
    assert.match(refused.error ?? "", /in use/);
    assertStateWhole(local);
    assert.equal(existsSync(join(repo, ".gsd.migrating")), false);

    await finish(other);
    assert.deepEqual(migrateToExternalState(repo), { migrated: true });
    assertStateWhole(local);
    assert.deepEqual(entries(local), ["before", "after"]);
  });

  test("puts every file back when a part of the folder cannot be deleted", windowsOnly, async () => {
    const local = join(repo, ".gsd");
    writeState(local);
    // Not gsd.db: the database check passes, and the delete stops part-way.
    await holdOpen(join(local, "other.db"));

    const result = migrateToExternalState(repo);
    assert.equal(result.migrated, false);
    assertStateWhole(local);
    assert.equal(existsSync(join(repo, ".gsd.migrating")), false);
  });
});

test("isWorkflowDatabaseInUse sees an open database, also one of this process", needsOpenFileCheck, () => {
  const path = join(root, "gsd.db");
  assert.equal(isWorkflowDatabaseInUse(path), false, "a missing database is not in use");
  const db = new sqlite.DatabaseSync(path);
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE log(entry TEXT)");
  assert.equal(isWorkflowDatabaseInUse(path), true);
  db.close();
  assert.equal(isWorkflowDatabaseInUse(path), false);
});
