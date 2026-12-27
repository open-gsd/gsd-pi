// Project/App: gsd-pi
// File Purpose: Decides, with plain reads only, whether a project is stuck between the nested and the
// flat layout, so that only `/gsd doctor rescue` may change it. Imported by the projection write fence:
// keep it free of modules that write projections.

import { AsyncLocalStorage } from "node:async_hooks";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, rmSync, statSync, writeFileSync, type Dirent,
} from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, join } from "node:path";

import { isProjectionRootIdentityLockAvailable } from "@gsd/native/file-identity";

// Not from db-workspace.js: the engine loads this module, and that file would load the whole import code with it.
import { getDbPath, isDbAvailable } from "./db/engine.js";
import { getAllMilestones, getMilestoneSlices } from "./gsd-db.js";
import { gsdHome } from "./gsd-home.js";
import { loadJsonFileOrNull, writeJsonFileAtomic } from "./json-persistence.js";
import type { MilestoneRow } from "./db-milestone-artifact-rows.js";
import { dirIsContentBearingLegacyMilestone, resolveMilestonePath } from "./paths.js";
import { processStartIdentity } from "./process-start-identity.js";
import { isDiscardedMilestoneStatus, isHiddenFromRoadmap } from "./status-guards.js";

export const RESCUE_RECEIPT = "rescue-receipt.json";
export const RESCUE_COPY_ID = /^rescue-\d{8}T\d{6}Z-[0-9a-f]{8}$/u;
export const MIGRATION_LOCK_STALE_MS = 600_000;

/** The run that holds the migration lock of one project; the only writer that may see both trees. */
const layoutOwner = new AsyncLocalStorage<{ readonly root: string; live: boolean }>();
/** Projects that this session found stuck. A project that is not stuck is looked at again for every write. */
const stuckProjects = new Set<string>();

function projectKey(basePath: string): string {
  try {
    return realpathSync.native(join(basePath, ".gsd"));
  } catch {
    return join(basePath, ".gsd");
  }
}

/** Call this only with the migration lock of the project held. The permission ends with the operation. */
export async function asLayoutOwner<T>(basePath: string, operation: () => Promise<T>): Promise<T> {
  const owner = { root: projectKey(basePath), live: true };
  try {
    return await layoutOwner.run(owner, operation);
  } finally {
    owner.live = false;
  }
}

export interface RescueReceipt {
  readonly version: 1;
  readonly operation: "layout-rescue";
  readonly project: string;
  readonly database: string;
  readonly copy: string;
  /** SHA-256 of the list of files in the copy, COMPLETE.json. */
  readonly list: string;
}

export interface TreeEntry {
  readonly path: string;
  readonly kind: "file" | "folder";
  readonly size: number;
  readonly digest: string;
  /** Windows named streams as [name, digest]. */
  readonly streams: ReadonlyArray<readonly [string, string]>;
}

export function fileDigest(path: string): string {
  const hash = createHash("sha256");
  const buffer = Buffer.allocUnsafe(1 << 20);
  const descriptor = openSync(path, "r");
  try {
    for (let count = readSync(descriptor, buffer); count > 0; count = readSync(descriptor, buffer)) {
      hash.update(buffer.subarray(0, count));
    }
  } finally {
    closeSync(descriptor);
  }
  return hash.digest("hex");
}

/**
 * Names of the Windows named streams of what `dir` lists for `folder`, by the full path of their file or folder.
 * It throws unless the listing shows that folder and every line of a stream in it can be read.
 */
function namedStreams(folder: string, recursive: boolean, folders: ReadonlySet<string>): Map<string, string[]> {
  const found = new Map<string, string[]>();
  if (process.platform !== "win32") return found;
  const asked = folder.endsWith("*") ? dirname(folder) : folder;
  const incomplete = (where: string) => new Error(`the named streams in ${where} cannot all be listed; rename what has a line break in its name there. If the path is very long, shorten the name of this file or folder, and leave the project folder where it is`);
  // cmd.exe takes 8191 characters. With a longer path it lists the current folder instead, and reports no error.
  if (folder.length > 8000) throw incomplete(asked);
  // `dir` does not take the \\?\ form of a network path, also not \\?\UNC\.
  const form = folder.startsWith("\\\\") ? "" : "\\\\?\\";
  // Node has no call for this. The \\?\ form also lists paths longer than 260 characters. The command is fixed:
  // the folder is only in the environment, which has nothing else that could change what `dir` prints.
  const listing = spawnSync(
    process.env.ComSpec ?? "cmd.exe",
    ["/d", "/v:off", "/u", "/s", "/c", `"dir /a /r ${recursive ? "/s " : ""}/-c "%GSD_LISTED_FOLDER%""`],
    { windowsVerbatimArguments: true, windowsHide: true, maxBuffer: 1 << 30, env: { GSD_LISTED_FOLDER: form + folder } },
  );
  if (listing.status !== 0) throw new Error(`the named streams of ${asked} cannot be listed; close programs that use this folder and try again. If it stays, report this message and your Windows version (${listing.error?.message ?? listing.stderr.toString("utf16le").trim()})`);
  let current = "";
  let shown = false;
  for (const line of listing.stdout.toString("utf16le").split(/\r?\n/u)) {
    const stream = /^\s*\d+ (.+):([^:]+):\$DATA$/u.exec(line);
    if (stream) {
      if (stream[1] === "." || stream[1] === "..") continue;
      if (current === "") throw incomplete(asked);
      const owner = join(current, stream[1]!);
      found.set(owner, [...(found.get(owner) ?? []), stream[2]!]);
    } else if (line.includes(":$DATA")) {
      throw incomplete(current || asked); // No name can contain a colon, so this is a part of a stream line.
    } else if (line.includes(form + asked)) {
      // The words around the folder depend on the language of Windows.
      current = line.slice(line.indexOf(form + asked) + form.length);
      while (current !== "" && !folders.has(current)) current = current.slice(0, Math.max(0, current.lastIndexOf(" ")));
      shown ||= current === asked;
    }
  }
  if (!shown) throw incomplete(asked);
  return found;
}

/**
 * List `root` itself (its path is "") and everything below it. `include` selects by path relative to root.
 * A link, a special object or an unreadable entry throws: nothing may be skipped silently.
 */
export function inventory(root: string, include: (path: string) => boolean = () => true): TreeEntry[] {
  if (!lstatSync(root).isDirectory()) throw new Error(`${root} is not a plain folder`);
  const found: Array<{ path: string; full: string; kind: TreeEntry["kind"]; size: number }> = [{ path: "", full: root, kind: "folder", size: 0 }];
  const excluded = new Set<string>();
  let whole = true;
  const walk = (parent: string): void => {
    for (const name of readdirSync(join(root, parent)).sort()) {
      const path = parent === "" ? name : `${parent}/${name}`;
      if (!include(path)) {
        excluded.add(join(root, path));
        if (parent === "" && lstatSync(join(root, path)).isDirectory()) whole = false;
        continue;
      }
      const full = join(root, path);
      if (process.platform === "win32" && /[\r\n\u2028\u2029]/u.test(name)) throw new Error(`${full} has a line break in its name; rename it first`);
      // From 258 characters on, `dir` leaves out parts of a network path and reports no error.
      if (full.startsWith("\\\\") && full.length > 257) throw new Error(`${full} is too long for a network path; shorten the name of this file or folder, and leave the project folder where it is`);
      const stat = lstatSync(full);
      if (!stat.isFile() && !stat.isDirectory()) throw new Error(`${full} is a link or a special object`);
      found.push(stat.isFile() ? { path, full, kind: "file", size: stat.size } : { path, full, kind: "folder", size: 0 });
      if (stat.isDirectory()) walk(path);
    }
  };
  walk("");
  const folders = new Set(found.filter(({ kind }) => kind === "folder").map(({ full }) => full));
  // An excluded folder can be very large, so list only the others.
  const streams = namedStreams(root, whole, folders);
  // Only the listing of its parent shows the streams of the root itself.
  streams.set(root, namedStreams(`${root}*`, false, new Set([dirname(root)])).get(root) ?? []);
  // Under another spelling, that listing has its streams under the other name.
  if (process.platform === "win32" && !readdirSync(dirname(root)).includes(basename(root))) throw new Error(`${root} is not there under exactly this name; another program may have renamed it, try again`);
  for (const { path, full, kind } of found) {
    if (whole || kind !== "folder" || path === "" || path.includes("/")) continue;
    for (const [owner, names] of namedStreams(full, true, folders)) streams.set(owner, names);
  }
  const known = new Set(found.map(({ full }) => full));
  const stray = [...streams.keys()].find((owner) => !known.has(owner) && !excluded.has(owner));
  if (stray !== undefined) throw new Error(`${stray} has a named stream, but GSD did not find this file or folder; rename it, or try again if it is new`);
  return found.map(({ full, ...entry }) => ({
    ...entry,
    digest: entry.kind === "file" ? fileDigest(full) : "",
    streams: (streams.get(full) ?? []).sort().map((name) => [name, fileDigest(`${full}:${name}`)] as const),
  }));
}

/** The content of a listing: what must be equal between an original and its copy. */
export function treeContent(entries: readonly TreeEntry[]): string {
  return JSON.stringify(entries.map(({ path, kind, size, digest, streams }) => [path, kind, size, digest, streams]));
}

/** The path of the first wanted entry that is missing or has other content, or null. */
export function firstMissing(wanted: readonly TreeEntry[], actual: readonly TreeEntry[]): string | null {
  const known = new Set(actual.map((entry) => treeContent([entry])));
  return wanted.find((entry) => !known.has(treeContent([entry])))?.path ?? null;
}

/** Windows copies the named streams of files, not those of folders. */
export function copyFolderStreams(entries: readonly TreeEntry[], from: string, to: string): void {
  for (const { path, kind, streams } of entries) {
    if (kind !== "folder") continue;
    for (const [stream] of streams) writeFileSync(`${join(to, path)}:${stream}`, readFileSync(`${join(from, path)}:${stream}`));
  }
}

/** A file, a link, or something that cannot be read. Empty folders are no content. */
export function holdsContent(path: string): boolean {
  let entries: Dirent[];
  try {
    entries = readdirSync(path, { withFileTypes: true });
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ENOENT";
  }
  return entries.some((entry) => !entry.isDirectory() || holdsContent(join(path, entry.name)));
}

export function hasLegacyMilestoneSubdirs(dirPath: string, counts: (name: string) => boolean = () => true): boolean {
  if (!existsSync(dirPath)) return false;
  try {
    return readdirSync(dirPath).some(
      (e) => statSync(join(dirPath, e)).isDirectory() && dirIsContentBearingLegacyMilestone(join(dirPath, e)) && counts(e),
    );
  } catch {
    return false;
  }
}

const NESTED_TREES = ["milestones", "milestones.migrating"] as const;

/** Older versions kept a temporary copy of .gsd/phases under this name in their backup, and removed it. */
const RESERVED = "__phases";

export const NESTED_TREES_DIFFER = ".gsd/milestones and .gsd/milestones.migrating both exist and are not the same";

/**
 * The nested tree that the migration reads, and whether the other one has bytes or a stream that it lacks.
 * Then only the user may decide. The migration and the gate both ask here.
 * An interrupted copy leaves empty files and second copies of the same bytes. Those are no reason to ask;
 * the migration saves them before a tree goes.
 */
export function classifyNestedTrees(root: string): { readonly source: typeof NESTED_TREES[number] | null; readonly differ: boolean } {
  const source = NESTED_TREES.find((tree) => hasLegacyMilestoneSubdirs(join(root, tree))) ?? null;
  const other = join(root, source === "milestones" ? "milestones.migrating" : "milestones");
  if (source === null || !existsSync(other)) return { source, differ: false };
  try {
    const known = inventory(join(root, source));
    const digests = new Set(known.map(({ digest }) => digest));
    const unique = inventory(other).filter(({ size, digest, streams }) => streams.length > 0 || (size > 0 && !digests.has(digest)));
    return { source, differ: firstMissing(unique, known) !== null };
  } catch {
    // A link or an unreadable entry: not proven equal.
    return { source, differ: true };
  }
}

const MIGRATION_LOCK = join(".gsd", "migration", "flat-phase-migration.lock");
const sha256 = (...parts: unknown[]): string => `sha256:${createHash("sha256").update(parts.join("\n")).digest("hex")}`;

/** What a move notes about itself: who runs it, then why it failed. */
type MoveRecord = { readonly pid: number; readonly lock: string; readonly started: string } | { readonly error: string };
function isMoveRecord(value: unknown): value is MoveRecord {
  const { pid, lock, started, error } = Object(value) as Record<string, unknown>;
  const isHash = (text: unknown) => typeof text === "string" && /^sha256:[0-9a-f]{64}$/u.test(text);
  return typeof error === "string" || (Number.isSafeInteger(pid) && Number(pid) > 0 && isHash(lock) && isHash(started));
}

/** Not in the project, so no copy or clone brings one; and not in externalGsdRoot(), which two clones share. */
export function moveRecordPath(basePath: string): string {
  const root = projectKey(basePath);
  return join(gsdHome(), "moves", `${sha256(root, statSync(root, { bigint: true, throwIfNoEntry: false })?.ino).slice(7)}.json`);
}

/** Call this only with the migration lock of the project held. Without a record a stopped move costs ten minutes. */
export function recordMove(basePath: string, record: "running" | { readonly error: string } | null): void {
  try {
    if (record === null) rmSync(moveRecordPath(basePath), { force: true });
    else writeJsonFileAtomic(moveRecordPath(basePath), record === "running" ? { pid: process.pid, lock: moveLockIdentity(basePath), started: processStartIdentity(process.pid) } : record);
  } catch { /* The move itself does not need it. */ }
}

/** Exactly this lock. A process number means something only on one computer, and on Linux only in one container. */
export function moveLockIdentity(basePath: string): string {
  const { dev, ino, birthtimeNs, mtimeNs } = lstatSync(join(basePath, MIGRATION_LOCK), { bigint: true });
  return sha256(hostname(), process.platform === "linux" ? readlinkSync("/proc/self/ns/pid") : process.platform, dev, ino, birthtimeNs, mtimeNs);
}

/** "ended": the process that made exactly this lock is certainly gone. "none": no lock, or one that is too old to count. */
export function moveLockState(basePath: string): "none" | "running" | "ended" {
  const lock = lstatSync(join(basePath, MIGRATION_LOCK), { throwIfNoEntry: false });
  if (!lock || Date.now() - lock.mtimeMs >= MIGRATION_LOCK_STALE_MS) return "none";
  const record = loadJsonFileOrNull(moveRecordPath(basePath), isMoveRecord);
  try {
    if (!record || "error" in record || record.lock !== moveLockIdentity(basePath)) return "running";
    const started = processStartIdentity(record.pid);
    process.kill(record.pid, 0);
    return started !== null && started !== record.started ? "ended" : "running"; // Another process can have the number now.
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH" ? "ended" : "running";
  }
}
/** Another process is migrating now, or stopped less than ten minutes ago and nobody can prove that it ended. */
export const isLayoutMigrationRunning = (basePath: string): boolean => moveLockState(basePath) === "running";
/** One line without control characters, because the text can hold names of files. */
export const unfinishedMove = (why: string): string =>
  `GSD did not finish the move of the plan files to .gsd/phases (${why.replace(/[\p{C}\p{Z}]+/gu, " ").slice(0, 500)}). It tries again at every start`;

/** The last try to move the plan files on this computer did not end well. Null when no database can tell what to move. */
export function unfinishedReason(basePath: string, options: LayoutCheckOptions = {}): string | null {
  const record = loadJsonFileOrNull(moveRecordPath(basePath), isMoveRecord);
  if (!record || !hasNestedLayout(basePath, options) || !(options.planned || databaseMilestones(basePath)?.length)) return null;
  return unfinishedMove("error" in record ? record.error : "it was stopped");
}

export function readRescueReceipt(basePath: string): RescueReceipt | "damaged" | "foreign" | null {
  const path = join(basePath, ".gsd", RESCUE_RECEIPT);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) return "damaged";
  try {
    const value = JSON.parse(readFileSync(path, "utf8")) as RescueReceipt;
    if (
      value.version !== 1 || value.operation !== "layout-rescue"
      || typeof value.project !== "string" || typeof value.database !== "string"
      || typeof value.copy !== "string" || !RESCUE_COPY_ID.test(value.copy)
      || typeof value.list !== "string" || Object.keys(value).length !== 6
    ) return "damaged";
    return value.project === realpathSync.native(basePath) ? value : "foreign";
  } catch {
    return "damaged";
  }
}

/** Folders of `.gsd-backups` that an earlier migration or rescue can have left. */
export function earlierCopies(basePath: string): string[] {
  const backups = join(basePath, ".gsd-backups");
  if (!existsSync(backups)) return [];
  return readdirSync(backups).filter((name) => /^(?:migrate|rescue)-/u.test(name) && holdsContent(join(backups, name))).sort();
}

/** GSD writes no plan files for a discarded milestone, nor for one without a goal and a visible slice. */
export function expectsPlanFiles(
  milestone: { readonly status: string; readonly vision: string },
  slices: ReadonlyArray<{ readonly status: string }>,
): boolean {
  return !isDiscardedMilestoneStatus(milestone.status)
    && (milestone.vision.trim() !== "" || slices.some((slice) => !isHiddenFromRoadmap(slice.status)));
}

/** Null when the project database is not open, so nobody can tell. */
function databaseMilestones(basePath: string): MilestoneRow[] | null {
  const path = isDbAvailable() ? getDbPath() : null;
  try {
    if (path === null || realpathSync.native(dirname(path)) !== realpathSync.native(join(basePath, ".gsd"))) return null;
  } catch {
    return null;
  }
  return getAllMilestones();
}

/** The IDs of the milestones that must have a roadmap, or null when the project database is not open. */
export function plannedMilestones(basePath: string): string[] | null {
  return databaseMilestones(basePath)
    ?.filter((milestone) => expectsPlanFiles(milestone, getMilestoneSlices(milestone.id))).map(({ id }) => id) ?? null;
}

/** False while the database is closed: nobody can tell. */
const expectsPhases = (basePath: string, options: LayoutCheckOptions): boolean =>
  (options.planned ?? plannedMilestones(basePath) ?? []).length > 0;

/**
 * The nested layout: git metadata alone (`*-META.json`) also exists in healthy flat projects.
 * GSD's own staging folder is no milestone, unless the database expects plan files.
 */
const hasNestedLayout = (basePath: string, options: LayoutCheckOptions): boolean => NESTED_TREES.some((tree) =>
  hasLegacyMilestoneSubdirs(join(basePath, ".gsd", tree), (name) => !name.startsWith(".gsd-projection-") || expectsPhases(basePath, options)));

/** The roadmap in this folder of a milestone, or null when there is none or it is empty. */
export function findRoadmap(folder: string | null): string | null {
  if (folder === null || !lstatSync(folder).isDirectory()) return null;
  const name = readdirSync(folder).find((entry) => entry.endsWith("-ROADMAP.md") && statSync(join(folder, entry)).isFile());
  return name !== undefined && readFileSync(join(folder, name), "utf8").trim() !== "" ? join(folder, name) : null;
}

export interface LayoutCheckOptions {
  readonly duringMigrationLock?: boolean;
  /** The milestones that must have a roadmap, when the caller has read them. */
  readonly planned?: readonly string[];
}

/** What makes an ordinary write dangerous: it could remove the only copy of a user file. */
function stuckReason(basePath: string, options: LayoutCheckOptions): string | null {
  const root = join(basePath, ".gsd");
  const receipt = readRescueReceipt(basePath);
  if (receipt === "damaged" || receipt === "foreign") {
    return `the record of an earlier rescue, .gsd/${RESCUE_RECEIPT}, ${receipt === "damaged" ? "is damaged" : "belongs to another project folder"}`;
  }
  if (receipt) return `an earlier rescue did not finish; its first copy is .gsd-backups/${receipt.copy}, and it can have moved files to .gsd/quarantine/${receipt.copy}`;
  if (!existsSync(root) || (!options.duringMigrationLock && isLayoutMigrationRunning(basePath))) return null;
  const present = readdirSync(root);
  const { source, differ } = classifyNestedTrees(root);
  for (const name of present) {
    const known = NESTED_TREES.find((tree) => tree === name.toLowerCase());
    if (known && known !== name && (source || hasLegacyMilestoneSubdirs(join(root, name)))) return `.gsd/${name} is another spelling of ${known}; rename it first`;
  }
  // An empty database has nothing to write plan files from. The way out stays `/gsd recover`.
  const isDatabaseEmpty = () => databaseMilestones(basePath)?.length === 0;
  const reserved = source && NESTED_TREES.map((tree) => `${tree}/${RESERVED}`).find((path) => existsSync(join(root, path)));
  if (differ || reserved) return isDatabaseEmpty() ? null : differ ? NESTED_TREES_DIFFER : `.gsd/${reserved} has a name that is reserved for compatibility with older backups`;
  // The migration replaces phases/ too, and a listing under another spelling misses the named streams of the folder.
  const phases = source && present.find((name) => name !== "phases" && name.toLowerCase() === "phases");
  if (phases && !isDatabaseEmpty()) return `.gsd/${phases} is another spelling of phases; rename it first`;
  // The migration writes its backups there, and removes its own ones again.
  const backups = source && lstatSync(join(basePath, ".gsd-backups"), { throwIfNoEntry: false });
  if (backups && !backups.isDirectory() && !isDatabaseEmpty()) return ".gsd-backups is a link or a file; put a plain folder in its place first";

  const nested = hasNestedLayout(basePath, options);
  if (nested ? isDatabaseEmpty() : existsSync(join(root, "phases")) || !expectsPhases(basePath, options)) return null;
  const trees = nested ? /^(?:milestones|milestones\.migrating|phases)(?:\/|$)/iu : /^milestones(?:\.migrating)?(?:\/|$)/iu;
  const names = (entry: Record<string, unknown> | null) =>
    trees.test(String(entry?.["logicalPath"])) || trees.test(String(entry?.["evidencePath"]));
  try {
    const records = join(root, "migration", "unbound-projection-evidence.json");
    // Without a database there is nothing to rescue from: the user reviews each record with `/gsd doctor`.
    if (existsSync(records) && existsSync(join(root, "gsd.db")) && (JSON.parse(readFileSync(records, "utf8")) as Array<Record<string, unknown>>).some(names)) {
      return "an earlier move left recovery records for the plan folders";
    }
    // This version backs the nested tree up before it finishes its own ("v2-") operations.
    const journals = join(root, "migration", "projection-mutations");
    if (existsSync(journals) && readdirSync(journals).filter((name) => name.endsWith(".json"))
      .map((name) => JSON.parse(readFileSync(join(journals, name), "utf8")) as Record<string, unknown>)
      .some((entry) => names(entry) && !String(entry["operation"]).startsWith("v2-"))) {
      return "an older version left an unfinished move of the plan folders";
    }
  } catch (error) {
    // Without the native lock GSD does not read them, and without a nested tree doctor's own report is more exact.
    if (nested && isProjectionRootIdentityLockAvailable()) return `the recovery records cannot be read (${(error as Error).message})`;
  }
  return null;
}

/**
 * No planned milestone has its roadmap in any layout, and there is a folder that an earlier run can have left.
 * One missing roadmap among others is not this: the ordinary render writes it, also for a new plan.
 */
function lostReason(basePath: string, options: LayoutCheckOptions): string | null {
  const planned = options.planned ?? plannedMilestones(basePath) ?? [];
  if (planned.length === 0 || hasNestedLayout(basePath, options)) return null;
  let copies: string[];
  try {
    if (planned.some((id) => findRoadmap(resolveMilestonePath(basePath, id)) !== null)) return null; // A healthy project never needs its backups.
    copies = earlierCopies(basePath).map((name) => `.gsd-backups/${name}`);
  } catch {
    return null; // A warning needs facts.
  }
  if (copies.length === 0) return null;
  return `the database expects plan files, but .gsd/phases has no roadmap for them. Possible copies, not checked: ${copies.join(", ")}. Commands that write files still work`;
}

/**
 * Why only `/gsd doctor rescue` may change this project, or null. Changes nothing.
 * One nested tree without an old unfinished move is the ordinary migration, not a stuck project.
 */
export function layoutStuckReason(basePath: string, options: LayoutCheckOptions = {}): string | null {
  const reason = stuckReason(basePath, options);
  if (reason !== null) stuckProjects.add(projectKey(basePath));
  else stuckProjects.delete(projectKey(basePath));
  return reason;
}

/** Why `/gsd doctor rescue` has work here: also for an unfinished move and for lost plan files, which stop nothing. */
export function layoutRescueReason(basePath: string, options: LayoutCheckOptions = {}): string | null {
  const reason = layoutStuckReason(basePath, options);
  if (reason !== null || (!options.duringMigrationLock && isLayoutMigrationRunning(basePath))) return reason;
  return unfinishedReason(basePath, options) ?? lostReason(basePath, options);
}

export const LAYOUT_WRITE_REFUSED =
  "This project is stuck between two file layouts, so GSD does not change its files until you run /gsd doctor rescue.";
export const LAYOUT_WRITE_WAITS =
  "Another GSD process is moving the plan files of this project. Try again in a moment. If that process was stopped, this can take 10 minutes.";

/** Refuse a managed write on a stuck project, and during a migration that somebody else runs. */
export function assertLayoutAllowsWrite(basePath: string): void {
  const key = projectKey(basePath);
  const owner = layoutOwner.getStore();
  if (owner?.live && owner.root === key) return;
  if (isLayoutMigrationRunning(basePath)) throw new Error(LAYOUT_WRITE_WAITS);
  // Reading both trees takes seconds in a large project, so a session does it once.
  if (!stuckProjects.has(key) && stuckReason(basePath, {}) === null) return;
  stuckProjects.add(key);
  throw new Error(LAYOUT_WRITE_REFUSED);
}
