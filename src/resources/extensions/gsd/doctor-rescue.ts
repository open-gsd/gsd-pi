// Project/App: gsd-pi
// File Purpose: `/gsd doctor rescue`, the only command that changes a project stuck between two file
// layouts. It copies .gsd and .planning, checks the copy, moves the old plan folders aside without
// replaying anything, and writes the plan files again from the database.

import { createHash, randomBytes } from "node:crypto";
import {
  closeSync, constants, copyFileSync, existsSync, fsyncSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync,
  readFileSync, realpathSync, renameSync, statfsSync, unlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";

import type { ExtensionCommandContext } from "@gsd/pi-coding-agent";
import { syncDirectoryEntry } from "@gsd/native/directory-sync";

import { createProjectionDirectorySync } from "./atomic-write.js";
import { getActiveAutoWorkers } from "./db/auto-workers.js";
import type { DbAdapter } from "./db-adapter.js";
import { closeWorkflowDatabase, openWorkflowDatabase, openWorkflowDatabasePathOrNull } from "./db-workspace.js";
import { withFileLock } from "./file-lock.js";
import { flatPhaseMigrationLockTarget, isNativePartMissing, NATIVE_PART_MISSING } from "./flat-phase-migration.js";
import { _getAdapter, openExistingDatabase, withDatabaseMaintenanceClaim } from "./gsd-db.js";
import {
  asLayoutOwner, copyFolderStreams, earlierCopies, expectsPlanFiles, fileDigest, findRoadmap, firstMissing, holdsContent, inventory,
  isLayoutMigrationRunning, layoutRescueReason, MIGRATION_LOCK_STALE_MS, readRescueReceipt, recordMove, RESCUE_RECEIPT, treeContent,
  type RescueReceipt, type TreeEntry,
} from "./layout-rescue-gate.js";
import { clearPathCache, resolveGsdPathContract, resolveMilestonePath } from "./paths.js";
import { openSqliteReadOnly } from "./sqlite-readonly.js";
import { listWorkflowDbLockHolderPids } from "./workflow-db-locks.js";

const COPIES = ".gsd-backups";
const COMPLETE = "COMPLETE.json";
const REPORT = "RESCUE-REPORT.txt";
/** Exact paths that are not copied: git checkouts, which the rescue does not touch, its own record, and GSD's locks. */
const NOT_COPIED = new Set([
  RESCUE_RECEIPT, "worktrees", "gsd.db-shm", "gsd.db.maintenance.json", "gsd.db.projection.lock", "migration/flat-phase-migration.lock",
]);
const PLAN_FOLDERS = ["milestones", "milestones.migrating", "phases"];
const OPERATIONS = /^(?:projection-mutations|native-projection-evidence|unbound-projection-evidence\.json.*|\.gsd-.*)$/u;
/** Files outside the plan folders that the render can replace. */
const RENDERED = /^(?:[^/]+\.md|QUEUE-ORDER\.json|\.compat\.json|workflow-runs(?:\/.*)?)$/iu;
const movesAside = (name: string): boolean => PLAN_FOLDERS.includes(name) || name.startsWith(".gsd-");
const roots = (base: string): string[] => [".gsd", ".planning"].filter((name) => existsSync(join(base, name)));

type RescuePoint = "locked" | "copied" | "complete" | "receipt" | "moved" | "rendered" | "checked";
let testHooks: { at?: (point: RescuePoint, copy: string) => void; freeMegabytes?: number } = {};
export function _setRescueHooksForTest(hooks: typeof testHooks): void {
  testHooks = hooks;
}

interface Plan { readonly project: string; readonly revision: number; readonly milestones: number; readonly planned: string[]; readonly rows: string }
type Trees = Record<string, TreeEntry[]>;
interface Survey { readonly trees: Trees; readonly bytes: number; readonly files: number; readonly token: string }

function readPlan(db: DbAdapter): Plan {
  const check = db.prepare("PRAGMA quick_check").all();
  if (check.length !== 1 || check[0]?.["quick_check"] !== "ok") throw new Error("the project database is damaged; run /gsd db restore-backup first");
  const authority = db.prepare("SELECT project_id, revision FROM project_authority WHERE singleton = 1").get();
  const milestones = db.prepare("SELECT * FROM milestones ORDER BY id").all();
  const slices = db.prepare("SELECT * FROM slices ORDER BY milestone_id, id").all();
  const rows = [milestones, slices, db.prepare("SELECT * FROM tasks ORDER BY milestone_id, slice_id, id").all()];
  return {
    project: String(authority?.["project_id"]),
    revision: Number(authority?.["revision"]),
    milestones: milestones.length,
    planned: milestones.filter((row) => expectsPlanFiles(
      { status: String(row["status"]), vision: String(row["vision"] ?? "") },
      slices.filter((slice) => slice["milestone_id"] === row["id"]).map((slice) => ({ status: String(slice["status"]) })),
    )).map((row) => String(row["id"])),
    rows: createHash("sha256").update(JSON.stringify(rows)).digest("hex"),
  };
}

/** Opening a database the normal way can already change it. */
function readPlanWithoutChange(database: string): Plan {
  const open = openWorkflowDatabasePathOrNull();
  if (open !== null && realpathSync.native(open) === database) return readPlan(_getAdapter()!);
  // Without a log beside it, SQLite can read the one file and makes no other.
  const { db } = openSqliteReadOnly(database, { immutable: !existsSync(`${database}-wal`) });
  try {
    return readPlan(db);
  } finally {
    db.close();
  }
}

/** Refuse links at a root or parent, other spellings of a known name, other volumes and other databases. */
function checkPlaces(base: string): void {
  const root = join(base, ".gsd");
  const contract = resolveGsdPathContract(base);
  const known = [
    [base, [".gsd", ".planning", COPIES]],
    [root, [...PLAN_FOLDERS, "migration", "quarantine", "worktrees", "gsd.db"]],
    [join(root, "migration"), ["projection-mutations", "native-projection-evidence", "unbound-projection-evidence.json"]],
  ] as const;
  const volume = lstatSync(root).dev;
  for (const [folder, names] of known) {
    for (const name of existsSync(folder) ? readdirSync(folder) : []) {
      const plain = name.normalize("NFC").toLowerCase();
      const match = (names as readonly string[]).find((known) => known === plain);
      if (match === undefined) continue;
      const path = join(folder, name);
      if (match !== name) throw new Error(`${path} is another spelling of ${match}; rename it first`);
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) throw new Error(`${path} is a link`);
      if (folder !== base && stat.dev !== volume) throw new Error(`${path} is on another disk`);
    }
  }
  if (contract.isWorktree || realpathSync.native(contract.projectDb) !== join(root, "gsd.db")) {
    throw new Error("the project database is not in the .gsd folder of this project; run the command in the main project folder");
  }
}

const readTrees = (base: string): Trees => Object.fromEntries(roots(base).map((name) =>
  [name, inventory(join(base, name), (path) => name !== ".gsd" || !NOT_COPIED.has(path))]));

function survey(base: string, plan: Plan, reason: string, receipt: string): Survey {
  const trees = readTrees(base);
  const backups = earlierCopies(base).filter((name) => name.startsWith("migrate-"))
    .map((name) => [name, treeContent(inventory(join(base, COPIES, name)))]);
  const reviewed = trees[".gsd"]!.filter(({ path }) => {
    const top = path.split("/", 1)[0]!;
    // GSD makes the last two itself when it takes the lock.
    return path === "" || RENDERED.test(path) || movesAside(top)
      || (top === "migration" && path !== "migration" && path !== "migration/flat-phase-migration");
  });
  const all = Object.values(trees).flat();
  const token = createHash("sha256")
    .update(JSON.stringify([2, base, plan, reason, receipt, treeContent(reviewed), treeContent(trees[".planning"] ?? []), backups]))
    .digest("hex");
  return { trees, bytes: all.reduce((sum, { size }) => sum + size, 0), files: all.filter(({ kind }) => kind === "file").length, token: `proceed:layout-rescue:sha256:${token}` };
}

function writeDurable(path: string, content: string): void {
  const temporary = `${path}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(temporary, content, { flag: "wx", flush: true });
  try {
    linkSync(temporary, path); // Fails when the name exists: nothing is replaced.
  } finally {
    unlinkSync(temporary);
  }
}

const IN_USE = "another program has the project database open; close all other GSD windows of this project";

/**
 * SQLite leaves WAL mode only for the last connection, so this shows that there is no other. The close
 * folds the log into gsd.db: the one file is complete, in the mode that it had.
 */
function closeOnlyConnection(): void {
  const journal = (change = ""): unknown => _getAdapter()!.prepare(`PRAGMA journal_mode${change}`).get()?.["journal_mode"];
  const before = journal();
  let changed: unknown;
  try {
    changed = journal("=DELETE");
  } catch { /* busy */ }
  if (changed !== "delete") throw new Error(IN_USE);
  if (before !== "delete") journal(`=${String(before)}`);
  closeWorkflowDatabase();
}

/** Our own connection is closed here, so any open handle belongs to somebody else, even an idle one. */
function assertDatabaseUnused(database: string): void {
  let used = false;
  if (process.platform === "win32") {
    try {
      renameSync(database, database); // Windows refuses this while any connection is open.
    } catch {
      used = true;
    }
  } else {
    used = listWorkflowDbLockHolderPids(database).length > 0;
  }
  if (used) throw new Error(IN_USE);
}

/** Read the project and its copy again. Both must have the content that the user agreed to. */
function assertUnchanged(base: string, target: string, before: Trees): void {
  for (const folder of [base, target]) {
    const now = readTrees(folder);
    for (const name of new Set([...Object.keys(before), ...Object.keys(now)])) {
      const [wanted, actual] = [before[name] ?? [], now[name] ?? []];
      const path = firstMissing(wanted, actual) ?? firstMissing(actual, wanted);
      if (path !== null) throw new Error(`${join(folder, name, path)} changed; close other programs that write to this project`);
    }
  }
}

function makeCheckedCopy(base: string, target: string, before: Trees): void {
  writeFileSync(join(target, ".gitignore"), "*\n", { flag: "wx" });
  for (const [name, entries] of Object.entries(before)) {
    for (const { path, kind } of entries) {
      const [from, to] = [join(base, name, path), join(target, name, path)];
      if (kind === "folder") {
        mkdirSync(to);
        continue;
      }
      copyFileSync(from, to, constants.COPYFILE_EXCL);
      if ((lstatSync(to).mode & 0o200) === 0) continue; // A read-only file cannot be opened to flush it.
      const descriptor = openSync(to, "r+");
      try { fsyncSync(descriptor); } finally { closeSync(descriptor); }
    }
    copyFolderStreams(entries, join(base, name), join(target, name));
  }
  testHooks.at?.("copied", target);
  assertUnchanged(base, target, before);
  writeDurable(join(target, COMPLETE), JSON.stringify({ version: 1, project: base, trees: before }));
  testHooks.at?.("complete", target);
}

/** The trees in the list of a copy, or null when no rescue of this project can have written that list. */
function listedTrees(path: string, base: string): Trees | null {
  try {
    const { version, project, trees } = JSON.parse(readFileSync(path, "utf8")) as { version: unknown; project: unknown; trees: Trees };
    const wellFormed = Object.entries(trees).every(([name, entries]) =>
      [".gsd", ".planning"].includes(name) && Array.isArray(entries) && entries.every((entry) => typeof entry?.path === "string"));
    // Every rescue copies the database, so a list without it is not from a rescue.
    return version === 1 && project === base && wellFormed && trees[".gsd"]!.some(({ path, kind }) => path === "gsd.db" && kind === "file") ? trees : null;
  } catch {
    return null;
  }
}

/** The first copy is the only one from before any move, so a retry needs all of it. */
function assertFirstCopyComplete(base: string, { copy, list }: RescueReceipt): void {
  const folder = join(base, COPIES, copy);
  const listed = join(folder, COMPLETE);
  for (const path of [folder, listed]) {
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`${path} is a link`);
  }
  let lacks: string | undefined = COMPLETE;
  const trees = existsSync(listed) && lstatSync(listed).isFile() && fileDigest(listed) === list ? listedTrees(listed, base) : null;
  if (trees) {
    lacks = Object.entries(trees).map(([name, entries]) => [name, firstMissing(entries, existsSync(join(folder, name)) ? inventory(join(folder, name)) : [])] as const)
      .filter(([, path]) => path !== null).map(([name, path]) => `${name}/${path}`)[0];
  }
  if (lacks !== undefined) throw new Error(`the first copy, ${COPIES}/${copy}, is not complete: ${lacks} is missing or changed. Put it back, then run the command again`);
}

const numberedRuns = (parent: string): string[] => readdirSync(parent).filter((name) => /^\d+$/u.test(name));

/** Move whole entries into a new numbered folder of this rescue, and return it. Nothing is replaced, replayed or deleted. */
function moveAside(root: string, id: string): string {
  const parent = join(root, "quarantine", id);
  mkdirSync(parent, { recursive: true });
  const aside = join(parent, String(Math.max(0, ...numberedRuns(parent).map(Number)) + 1));
  mkdirSync(aside);
  mkdirSync(join(aside, "migration"));
  for (const name of readdirSync(root).filter(movesAside)) {
    renameSync(join(root, name), join(aside, name));
    testHooks.at?.("moved", id);
  }
  const migration = join(root, "migration");
  for (const name of existsSync(migration) ? readdirSync(migration).filter((entry) => OPERATIONS.test(entry)) : []) {
    renameSync(join(migration, name), join(aside, "migration", name));
  }
  if (process.platform === "win32") [aside, join(aside, "migration"), root].forEach(syncDirectoryEntry);
  return aside;
}

/** Reads only: the database is unchanged, every planned milestone has its files, and nothing is left open. */
function checkResult(base: string, plan: Plan): void {
  const root = join(base, ".gsd");
  if (readPlan(_getAdapter()!).rows !== plan.rows) throw new Error("the plan in the database changed during the rescue");
  for (const name of [...PLAN_FOLDERS.slice(0, 2), "migration/projection-mutations", "migration/unbound-projection-evidence.json"]) {
    const path = join(root, name);
    if (existsSync(path) && (lstatSync(path).isDirectory() ? readdirSync(path).length > 0 : readFileSync(path, "utf8").trim() !== "[]")) {
      throw new Error(`.gsd/${name} is not empty after the rescue`);
    }
  }
  for (const id of plan.planned) {
    const rows = _getAdapter()!.prepare("SELECT path, artifact_type AS type, task_id, full_content AS content FROM artifacts WHERE path LIKE 'phases/%' AND milestone_id = ?").all(id);
    const roadmap = findRoadmap(resolveMilestonePath(base, id));
    if (roadmap === null || !rows.some(({ type, content }) => type === "ROADMAP" && content === readFileSync(roadmap, "utf8"))) {
      throw new Error(`the roadmap of ${id} is not as the database has it`);
    }
    // GSD writes no file for an empty text, nor for the plan of a single task.
    const missing = rows.find(({ path, type, task_id: task, content }) =>
      String(content).trim() !== "" && !(type === "PLAN" && task) && !existsSync(join(root, String(path))));
    if (missing) throw new Error(`.gsd/${missing["path"]} is missing`);
  }
}

/** Returns false when nothing was repaired. `args` is everything after `rescue`, and `command` is what the user types. */
export async function handleDoctorRescue(
  ctx: { readonly ui: Pick<ExtensionCommandContext["ui"], "notify"> },
  basePath: string,
  args: string,
  command = "/gsd doctor rescue",
): Promise<boolean> {
  const consent = /^--consent=(proceed:layout-rescue:sha256:[0-9a-f]{64})$/u.exec(args.trim())?.[1];
  let base = basePath;
  let first = "";
  let made = "";
  const openBefore = openWorkflowDatabasePathOrNull();
  try {
    if (args.trim() !== "" && !consent) throw new Error(`unknown option. Use ${command}, or the exact command that it prints`);
    base = realpathSync.native(basePath);
    const root = join(base, ".gsd");
    checkPlaces(base);
    const database = join(root, "gsd.db");
    if (isNativePartMissing()) throw new Error(NATIVE_PART_MISSING);
    const plan = readPlanWithoutChange(database);
    if (plan.milestones === 0) throw new Error("the database has no milestones to write plan files from. Run /gsd recover first");
    const reasonNow = () => layoutRescueReason(base, { duringMigrationLock: true, planned: plan.planned });
    const reason = reasonNow();
    if (!reason) {
      ctx.ui.notify("This project does not need a rescue. Nothing was changed.", "info");
      return true;
    }
    if (isLayoutMigrationRunning(base)) throw new Error("GSD is moving the plan files of this project now, or was stopped less than 10 minutes ago. Try again later");
    const receipt = readRescueReceipt(base);
    if (receipt === "damaged" || receipt === "foreign" || (receipt && receipt.database !== plan.project)) {
      const possible = earlierCopies(base).map((name) => `${COPIES}/${name}`);
      throw new Error(`.gsd/${RESCUE_RECEIPT} is damaged or belongs to another project, so GSD does not know which copy an earlier rescue made. The file stays where it is${possible.length > 0 ? `. Possible copies, not checked: ${possible.join(", ")}` : ""}`);
    }
    first = receipt?.copy ?? "";
    if (receipt) assertFirstCopyComplete(base, receipt);
    const receiptPath = join(root, RESCUE_RECEIPT);
    let receiptText = receipt ? readFileSync(receiptPath, "utf8") : "";
    const seen = survey(base, plan, reason, receiptText);
    const disk = statfsSync(existsSync(join(base, COPIES)) ? join(base, COPIES) : base);
    const [need, free] = [Math.ceil((seen.bytes * 1.1) / 1e6) + 50, testHooks.freeMegabytes ?? Math.floor((disk.bavail * disk.bsize) / 1e6)];
    if (free < need) {
      throw new Error(`the copy needs ${need} MB, and this disk has ${free} MB free`);
    }
    if (consent !== seen.token) {
      ctx.ui.notify([
        ...(consent ? ["The project changed after you saw the plan. Nothing was done. Please read the new plan."] : []),
        `This project is stuck: ${reason}.`,
        `Project: ${base}`,
        `Database: ${database} (${plan.milestones} milestones, revision ${plan.revision})`,
        "What the rescue does:",
        `  1. Copy .gsd and .planning (${seen.files} files, ${Math.ceil(seen.bytes / 1e6)} MB) to a new folder in ${COPIES}/ and compare every file.${existsSync(join(root, "worktrees")) ? " .gsd/worktrees is not copied and not changed." : ""}`,
        "  2. Move the old plan folders and unfinished operations to .gsd/quarantine/.",
        "  3. Write the plan files again from the database. This can replace .md files directly in .gsd; the copy has the old ones.",
        "Plans or text that exist only in files are not merged into the database. You find them in the copy.",
        ...earlierCopies(base).map((name) => `${name === first ? "First copy, checked" : "Possible earlier copy, not checked"}, stays as it is: ${COPIES}/${name}`),
        "Close all other GSD windows of this project. Then run:",
        `  ${command} --consent=${seen.token}`,
      ].join("\n"), "warning");
      return false;
    }

    // From here on the project may change.
    const opened = openWorkflowDatabase(base);
    if (!opened.ok) throw opened.error ?? new Error(`the project database cannot be opened (${opened.reason})`);
    if (getActiveAutoWorkers().length > 0) throw new Error("auto mode is running for this project; stop it with /gsd stop");
    await withFileLock(flatPhaseMigrationLockTarget(base), async () => {
      let aside = "";
      await withDatabaseMaintenanceClaim(async () => {
        // The first open by GSD can raise the revision without a change of the plan.
        const { revision } = readPlan(_getAdapter()!);
        closeOnlyConnection();
        testHooks.at?.("locked", "");
        assertDatabaseUnused(database);
        checkPlaces(base);
        const now = readPlanWithoutChange(database);
        const { trees, token } = survey(base, { ...now, revision: plan.revision }, reasonNow() ?? "", receiptText);
        if (token !== consent || now.revision !== revision) throw new Error(`the project changed after you saw the plan. Run ${command} again`);
        const id = first || `rescue-${new Date().toISOString().replace(/[-:]|\.\d+/gu, "")}-${randomBytes(4).toString("hex")}`;
        mkdirSync(join(base, COPIES), { recursive: true });
        for (let run = 1; made === ""; run++) {
          const name = run === 1 ? id : `${id}-${run}`;
          if (existsSync(join(base, COPIES, name))) continue;
          mkdirSync(join(base, COPIES, name));
          made = name;
        }
        const target = join(base, COPIES, made);
        makeCheckedCopy(base, target, trees);
        if (!first) {
          const value: RescueReceipt = { version: 1, operation: "layout-rescue", project: base, database: now.project, copy: id, list: fileDigest(join(target, COMPLETE)) };
          receiptText = JSON.stringify(value);
          writeDurable(join(target, RESCUE_RECEIPT), receiptText);
          writeDurable(receiptPath, receiptText);
          first = id;
        }
        testHooks.at?.("receipt", made);
        // Everything once more, directly before the first move.
        checkPlaces(base);
        assertDatabaseUnused(database);
        assertUnchanged(base, target, trees);
        if (JSON.stringify(readPlanWithoutChange(join(target, ".gsd", "gsd.db"))) !== JSON.stringify(now)) throw new Error("the copied database does not hold the plan");
        if (receipt) assertFirstCopyComplete(base, receipt);
        aside = moveAside(root, id);
      });
      await asLayoutOwner(base, async () => {
        if (!openExistingDatabase(database)) throw new Error("the project database does not open again");
        clearPathCache();
        createProjectionDirectorySync(join(root, "phases"));
        // On Windows the helper also accepts a file, and a link to a folder in .gsd.
        if (!lstatSync(join(root, "phases")).isDirectory()) throw new Error(".gsd/phases is not a plain folder; another program may have made it");
        const { rebuildMarkdownProjectionsFromDb } = await import("./projection-worker.js");
        const rendered = await rebuildMarkdownProjectionsFromDb(base);
        if (rendered.errors.length > 0) throw new Error(rendered.errors.slice(0, 3).join("; "));
        testHooks.at?.("rendered", made);
        clearPathCache();
        checkResult(base, plan);
        testHooks.at?.("checked", made);
      });
      // Every run has its own folder. After a stop the originals can be in more than one.
      const runs = numberedRuns(join(root, "quarantine", first)).map((run) => `.gsd/quarantine/${first}/${run}`).filter((run) => holdsContent(join(base, run)));
      const operations = runs.map((run) => `${run}/migration`).filter((folder) => holdsContent(join(base, folder)));
      const report = [
        `Checked copy of .gsd and .planning from before the rescue: ${COPIES}/${first}${made === first ? "" : ` (this run: ${COPIES}/${made})`}. GSD never removes it.`,
        ...(runs.length > 0 ? [`The old plan folders are in ${runs.join(" and ")}.`] : []),
        "Plans or text that existed only in files were not merged. Compare the old files with .gsd/phases, and copy what you miss to a new folder.",
        ...(operations.length > 0
          ? [`Unfinished operations of GSD were not carried out. They are in ${operations.join(" and ")}.`]
          : []),
      ];
      if (readFileSync(receiptPath, "utf8") !== receiptText) throw new Error(`.gsd/${RESCUE_RECEIPT} changed during the rescue, so it stays`);
      writeDurable(join(base, COPIES, made, REPORT), `${report.join("\n")}\nIf .gsd/${RESCUE_RECEIPT} exists, the repair is not finished. Run ${command} again.\n`);
      renameSync(receiptPath, join(aside, RESCUE_RECEIPT)); // With everything that somebody added to it.
      recordMove(base, null);
      const left = layoutRescueReason(base, { duringMigrationLock: true });
      if (left) throw new Error(left);
      ctx.ui.notify(["The project works again. The version in the database is now active.", ...report, `These places are also in ${COPIES}/${made}/${REPORT}.`].join("\n"), "success");
    }, { realpath: false, retries: 0, stale: MIGRATION_LOCK_STALE_MS });
    return true;
  } catch (error) {
    const message = (error instanceof Error ? error.message : String(error)).replace(/\.$/u, "");
    ctx.ui.notify(first !== "" && made !== ""
      ? `The rescue stopped: ${message}. The first copy is ${COPIES}/${first}. Run ${command} again to continue.`
      : `The rescue did not start: ${message}. This run moved no project file.${first && !made ? ` An earlier run can have moved files to .gsd/quarantine/${first}.` : ""}${made ? ` ${COPIES}/${made} holds ${existsSync(join(base, COPIES, made, COMPLETE)) ? "a checked copy" : "an unfinished copy"} of this run.` : ""}`, "error");
    return false;
  } finally {
    if (openWorkflowDatabasePathOrNull() !== openBefore) {
      try {
        closeWorkflowDatabase();
        if (openBefore !== null) openExistingDatabase(openBefore);
      } catch { /* the next command reports it */ }
    }
  }
}
