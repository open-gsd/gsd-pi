// Project/App: gsd-pi
// File Purpose: One-time migration from legacy nested .gsd/milestones/ to
// flat-phase .gsd/phases/. Used by startup and pre-reconciliation layout settlement.

import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { isProjectionRootIdentityLockAvailable, isSqliteFileIdentityLockAvailable } from "@gsd/native/file-identity";

import { renderAllFromDb, renderRoadmapFromDb } from "./markdown-renderer.js";
import { isDiscardedMilestoneStatus } from "./status-guards.js";
import {
  getAllMilestones,
  immediateTransaction,
  getArtifactsByPathPrefix,
  getMilestoneSlices,
  getSliceTasks,
  pruneArtifactRows,
} from "./gsd-db.js";
import { withFileLock } from "./file-lock.js";
import { loadUnboundProjectionEvidence } from "./managed-projection-history.js";
import { countDbHierarchy, scanMarkdownHierarchy } from "./migration-auto-check.js";
import { isGsdExtensionStderrEnabled, logWarning } from "./workflow-logger.js";
import { LAYOUT_SEGMENTS } from "./layout-policy.js";
import {
  asLayoutOwner, classifyNestedTrees, copyFolderStreams, earlierCopies, firstMissing, hasLegacyMilestoneSubdirs, inventory,
  holdsContent, layoutStuckReason, MIGRATION_LOCK_STALE_MS, moveLockState, recordMove, treeContent, unfinishedMove, type TreeEntry,
} from "./layout-rescue-gate.js";
import {
  canonicalPhaseDirName,
  dirIsContentBearingLegacyMilestone,
  gsdProjectionRoot,
  milestonesDir,
  resolveMilestonePath,
} from "./paths.js";
import {
  atomicWriteSync,
  copyProjectionTreeSync,
  createProjectionDirectorySync,
  removeProjectionFileSync,
  removeProjectionTreeSync,
  renameProjectionTreeSync,
  retireProjectionTreeSync,
} from "./atomic-write.js";

const LEGACY_MIGRATING_SEGMENT = "milestones.migrating";
const OLD_PLAN_FOLDER_NOT_REMOVED = `the old plan folder .gsd/${LEGACY_MIGRATING_SEGMENT} could not be removed`;
/** Released versions kept phases/ under this name inside their copy of the old plan folder. */
const OLDER_PHASES_COPY = "__phases";
const EXPLICIT_RECOVERY_REQUIRED =
  "flat-phase migration skipped: legacy markdown contains state absent from the canonical DB. " +
  "Recommended: run `/gsd recover` (or `gsd headless recover`) and approve its exact Preview hash to import explicitly.";

/**
 * The legacy tree holds state the DB lacks. Only an explicit import may bring
 * it in, so callers must not treat this as a broken migration: session start
 * has to continue so the operator can run `/gsd recover`.
 */
export class FlatPhaseRecoveryRequiredError extends Error {
  constructor() {
    super(EXPLICIT_RECOVERY_REQUIRED);
    this.name = "FlatPhaseRecoveryRequiredError";
  }
}

export const NATIVE_PART_MISSING =
  "The native part of GSD is missing on this computer, and without it GSD cannot write project files. Install GSD again, then run the command again.";

export function isNativePartMissing(): boolean {
  return process.platform === "win32" && !isSqliteFileIdentityLockAvailable();
}

/** The project is stuck. Session start goes on, so the operator can run the rescue. */
export class LayoutRescueRequiredError extends FlatPhaseRecoveryRequiredError {
  constructor(reason: string) {
    super();
    this.name = "LayoutRescueRequiredError";
    this.message = [
      `This project is stuck between two file layouts: ${reason}.`,
      ...(isNativePartMissing() ? [NATIVE_PART_MISSING] : []),
      "Run /gsd doctor rescue (without a session: gsd headless doctor rescue). It first shows what it will do and asks you.",
    ].join(" ");
  }
}

/** What start and doctor say about an unfinished move. They name the rescue only when it takes this project. */
export async function unfinishedMoveError(basePath: string, reason: string): Promise<LayoutRescueRequiredError> {
  const error = new LayoutRescueRequiredError(reason);
  const { handleDoctorRescue } = await import("./doctor-rescue.js");
  await handleDoctorRescue({ ui: { notify: (_plan, kind) => { if (kind !== "warning") error.message = `${reason}.`; } } }, basePath, "");
  return error;
}

function assertNotStuck(basePath: string, duringMigrationLock: boolean): void {
  const reason = layoutStuckReason(basePath, { duringMigrationLock });
  if (reason !== null) throw new LayoutRescueRequiredError(reason);
}

const RM_RETRY_OPTIONS = { recursive: true, force: true, maxRetries: 5, retryDelay: 100 } as const;
type FlatPhaseMigrationStage = "before-remove" | "after-remove" | "before-move" | "after-move";
let flatPhaseMigrationBoundaryForTest: ((stage: FlatPhaseMigrationStage, path: string) => void) | null = null;

export function _setFlatPhaseMigrationBoundaryForTest(
  boundary: ((stage: FlatPhaseMigrationStage, path: string) => void) | null,
): void {
  flatPhaseMigrationBoundaryForTest = boundary;
}

function legacyMigratingPath(basePath: string): string {
  return join(basePath, ".gsd", LEGACY_MIGRATING_SEGMENT);
}

function ensureMigrationLockDirectory(path: string): void {
  try {
    mkdirSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }

  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`flat-phase migration lock path contains an unsupported symbolic link or non-directory: ${path}`);
  }
}

export function flatPhaseMigrationLockTarget(basePath: string): string {
  const migrationRoot = join(gsdProjectionRoot(basePath), "migration");
  ensureMigrationLockDirectory(migrationRoot);
  const lockTarget = join(migrationRoot, "flat-phase-migration");
  ensureMigrationLockDirectory(lockTarget);
  // One process at a time takes the lock of an ended one away, and it looks again: a newer lock must stay.
  // The turn is a write transaction, because that ends with its process.
  if (moveLockState(basePath) === "ended") immediateTransaction(() => {
    flatPhaseMigrationBoundaryForTest?.("before-remove", lockTarget);
    if (moveLockState(basePath) === "ended") rmdirSync(`${lockTarget}.lock`);
    flatPhaseMigrationBoundaryForTest?.("after-remove", lockTarget);
  });
  return lockTarget;
}

function removeManagedPath(path: string): void {
  flatPhaseMigrationBoundaryForTest?.("before-remove", path);
  if (!existsSync(path)) return;
  if (lstatSync(path).isDirectory()) removeProjectionTreeSync(path);
  else removeProjectionFileSync(path);
  flatPhaseMigrationBoundaryForTest?.("after-remove", path);
}

function retirePlanFolder(path: string, backup: string): void {
  flatPhaseMigrationBoundaryForTest?.("before-remove", path);
  if (!existsSync(path)) return;
  // Stay on the same volume even when .gsd is linked to another disk. A rename
  // keeps open handles attached to the user's files, including named streams.
  const kept = join(dirname(path), `plan-edits-${randomUUID()}`);
  try {
    retireProjectionTreeSync(path, kept, tree => {
      const saved = inventory(backup);
      return firstMissing(inventory(tree), saved) === null;
    });
  } catch (error) {
    if (existsSync(path) || !existsSync(kept)) {
      throw new Error(`Could not set aside ${path}. Copy it somewhere safe, close programs using it and start GSD again. ${(error as Error).message}`, { cause: error });
    }
  }
  if (existsSync(kept)) {
    const message = `GSD kept the old plan folder at ${kept}. Check it for edits made during the move.`;
    logWarning("migration", message);
    if (isGsdExtensionStderrEnabled()) process.stderr.write(`${message}\n`);
  }
  flatPhaseMigrationBoundaryForTest?.("after-remove", path);
}

function moveManagedTree(src: string, dst: string): void {
  flatPhaseMigrationBoundaryForTest?.("before-move", src);
  if (isProjectionRootIdentityLockAvailable() && existsSync(join(dirname(src), "gsd.db"))) {
    const hint = basename(src) === "milestones"
      ? "Close programs that use .gsd/milestones and start GSD again. The plan files were not changed."
      : undefined;
    renameProjectionTreeSync(src, dst, hint);
  } else {
    copyProjectionTreeSync(src, dst);
    removeProjectionTreeSync(src);
  }
  flatPhaseMigrationBoundaryForTest?.("after-move", src);
}

/** The milestones that the render projects; a discarded milestone has no files. */
function projectedMilestones() {
  return getAllMilestones().filter((milestone) => !isDiscardedMilestoneStatus(milestone.status));
}

function expectedPhaseDirs(basePath: string): string[] {
  return projectedMilestones().map((milestone) =>
    resolveMilestonePath(basePath, milestone.id) ??
      join(milestonesDir(basePath), canonicalPhaseDirName(milestone.id, milestone.title)),
  );
}

/** The move only takes plain files and folders. Look for links first, so that a refused move leaves nothing behind. */
function assertNoLink(path: string): void {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat?.isSymbolicLink()) {
    throw new Error(`the plan folders were not moved, because ${path} is a link. Put a plain file or folder in its place, or remove the link, and start GSD again`);
  }
  if (stat?.isDirectory()) for (const name of readdirSync(path)) assertNoLink(join(path, name));
}

/** A path in .gsd-backups that does not exist yet. */
function newBackupPath(basePath: string): string {
  mkdirSync(join(basePath, ".gsd-backups"), { recursive: true });
  const stem = join(basePath, ".gsd-backups", `migrate-${Date.now()}`);
  let path = stem;
  for (let run = 2; existsSync(path); run++) path = `${stem}-${run}`;
  return path;
}

/** Remove a copy that this run made. After a roll-back, only when `restored` has everything that it holds. */
function removeOwnCopy(copy: string, restored: string | null): void {
  try {
    // The managed copy does not take every named stream along.
    if (restored === null || firstMissing(inventory(copy), inventory(restored)) === null) rmSync(copy, { ...RM_RETRY_OPTIONS, force: true });
  } catch (cleanupErr) {
    logWarning("migration", `could not clean backup ${copy}: ${(cleanupErr as Error).message}`);
  }
}

interface SavedTree { readonly dir: string; readonly created: boolean; readonly entries: readonly TreeEntry[] }

/** The copies of earlier migrations that fit. One that cannot be read never does. */
function migrationCopies(basePath: string, fits: (path: string) => boolean): string[] {
  return earlierCopies(basePath).filter((name) => name.startsWith("migrate-"))
    .map((name) => join(basePath, ".gsd-backups", name))
    .filter((path) => { try { return fits(path); } catch { return false; } });
}

/**
 * Keep a complete copy of a plan tree. The migration can re-fire (#1292), so an equal copy of an earlier
 * run is used again. Any other copy, also one that cannot be read, stays as it is beside a new one.
 * `not` is a copy of another tree: two trees never share one.
 */
function saveTree(basePath: string, source: string, not?: string): SavedTree {
  const entries = inventory(source);
  const content = treeContent(entries);
  const [equal] = migrationCopies(basePath, (path) => path !== not && treeContent(inventory(path)) === content);
  if (equal) {
    logWarning("migration", `flat-phase migration re-fired; reused existing backup ${equal} instead of creating another (issue #1292)`);
    return { dir: equal, created: false, entries };
  }
  const dir = newBackupPath(basePath);
  mkdirSync(dir);
  try {
    cpSync(source, dir, { recursive: true });
    copyFolderStreams(entries, source, dir);
    const missing = firstMissing(entries, inventory(dir));
    if (missing !== null) throw new Error(`${missing || "a named stream"} is not complete in ${dir}`);
  } catch (err) {
    removeOwnCopy(dir, null); // The source is untouched.
    throw err;
  }
  return { dir, created: true, entries };
}

/** The copies that the running move made. It is there from the end of the backup to the end of the move or the roll-back. */
function moveRecordPath(basePath: string): string {
  return join(basePath, ".gsd-backups", "move.json");
}

function writeMoveRecord(basePath: string, old: SavedTree, phases: SavedTree | null): void {
  const record = { version: 1, old: basename(old.dir), phases: phases && basename(phases.dir) };
  atomicWriteSync(moveRecordPath(basePath), `${JSON.stringify(record)}\n`);
}

/** What phases/ was before the stopped move (`phases` is null when there was none), or null when no usable record tells it. */
function readMoveRecord(basePath: string): { readonly phases: SavedTree | null } | null {
  const path = moveRecordPath(basePath);
  const copy = (name: unknown): SavedTree => {
    if (typeof name !== "string" || !/^migrate-\d+(?:-\d+)?$/u.test(name)) throw new Error("it names no copy of a move");
    const dir = join(basePath, ".gsd-backups", name);
    return { dir, created: false, entries: inventory(dir) };
  };
  try {
    if (!existsSync(path)) return null;
    const record = (lstatSync(path).isFile() ? JSON.parse(readFileSync(path, "utf8")) : {}) as Record<string, unknown>;
    if (record["version"] !== 1 || Object.keys(record).length !== 3) throw new Error("GSD did not write it like this");
    copy(record["old"]);
    return { phases: record["phases"] === null ? null : copy(record["phases"]) };
  } catch (err) {
    logWarning("migration", `the record of the stopped move, ${path}, is not used: ${(err as Error).message}`);
    return null;
  }
}

/** The copy of phases/ that a stopped released version left. Only when exactly one backup has one and equals the old folder. */
function olderPhasesCopy(basePath: string, old: readonly TreeEntry[]): string | null {
  const [found, second] = migrationCopies(basePath, (path) => inventory(join(path, OLDER_PHASES_COPY)).length > 1
    && treeContent(inventory(path, (entry) => entry.split("/", 1)[0] !== OLDER_PHASES_COPY)) === treeContent(old));
  return found && !second ? join(found, OLDER_PHASES_COPY) : null;
}

function milestoneIdFromLegacyDirName(name: string): string | null {
  if (/^\d+$/.test(name)) return name;
  return name.match(/^(M\d{3}(?:-[a-z0-9]{6})?)(?:-|$)/)?.[1] ?? null;
}

function canonicalLegacyMilestoneId(
  legacyId: string,
  dbMilestones: ReadonlySet<string>,
): string | null {
  if (dbMilestones.has(legacyId)) return legacyId;
  const bare = legacyId.match(/^M(\d{3})$/);
  if (!bare) return null;

  const candidates = new Set<string>();
  const suffixedIdPattern = new RegExp(`^${legacyId}-[a-z0-9]{6}$`);
  for (const dbId of dbMilestones) {
    if (/^\d+$/.test(dbId) && `M${dbId.padStart(3, "0")}` === legacyId) candidates.add(dbId);
    if (suffixedIdPattern.test(dbId)) candidates.add(dbId);
  }
  return candidates.size === 1 ? [...candidates][0]! : null;
}

function alignLegacyHierarchyIdentity(
  identity: string,
  milestoneAliases: ReadonlyMap<string, string>,
): string | null {
  const [milestoneId, ...rest] = identity.split("/");
  const canonicalMilestoneId = milestoneAliases.get(milestoneId!);
  return canonicalMilestoneId ? [canonicalMilestoneId, ...rest].join("/") : null;
}

function legacyHierarchyContainsUnknownIdentity(basePath: string, legacyRoot: string): boolean {
  const milestones = getAllMilestones();
  const dbMilestones = new Set(milestones.map((milestone) => milestone.id));
  const dbSlices = new Set<string>();
  const dbTasks = new Set<string>();

  for (const milestone of milestones) {
    for (const slice of getMilestoneSlices(milestone.id)) {
      dbSlices.add(`${milestone.id}/${slice.id}`);
      for (const task of getSliceTasks(milestone.id, slice.id)) {
        dbTasks.add(`${milestone.id}/${slice.id}/${task.id}`);
      }
    }
  }

  const milestoneAliases = new Map<string, string>();
  for (const milestoneEntry of readdirSync(legacyRoot, { withFileTypes: true })) {
    if (!milestoneEntry.isDirectory()) continue;
    const milestonePath = join(legacyRoot, milestoneEntry.name);
    if (!dirIsContentBearingLegacyMilestone(milestonePath)) continue;

    const legacyMilestoneId = milestoneIdFromLegacyDirName(milestoneEntry.name);
    if (!legacyMilestoneId) return true;
    const milestoneId = canonicalLegacyMilestoneId(legacyMilestoneId, dbMilestones);
    if (!milestoneId) return true;
    milestoneAliases.set(legacyMilestoneId, milestoneId);
    milestoneAliases.set(milestoneId, milestoneId);

    const slicesPath = join(milestonePath, "slices");
    if (!existsSync(slicesPath)) continue;
    for (const sliceEntry of readdirSync(slicesPath, { withFileTypes: true })) {
      if (!sliceEntry.isDirectory()) continue;
      const sliceId = sliceEntry.name.match(/^(S\d+)(?:-|$)/i)?.[1]?.toUpperCase();
      if (!sliceId || !dbSlices.has(`${milestoneId}/${sliceId}`)) return true;

      const tasksPath = join(slicesPath, sliceEntry.name, "tasks");
      if (!existsSync(tasksPath)) continue;
      for (const taskEntry of readdirSync(tasksPath, { withFileTypes: true })) {
        const taskId = taskEntry.name.match(/^(T\d+)(?:-|$)/i)?.[1]?.toUpperCase();
        if (taskId && !dbTasks.has(`${milestoneId}/${sliceId}/${taskId}`)) return true;
        if (!taskId && taskEntry.isDirectory()) return true;
      }
    }
  }

  const markdown = scanMarkdownHierarchy(basePath);
  return (
    [...markdown.milestones].some((id) => {
      const aligned = alignLegacyHierarchyIdentity(id, milestoneAliases);
      return aligned !== null && !dbMilestones.has(aligned);
    }) ||
    [...markdown.slices].some((id) => {
      const aligned = alignLegacyHierarchyIdentity(id, milestoneAliases);
      return aligned !== null && !dbSlices.has(aligned);
    }) ||
    [...markdown.tasks].some((id) => {
      const aligned = alignLegacyHierarchyIdentity(id, milestoneAliases);
      return aligned !== null && !dbTasks.has(aligned);
    })
  );
}

/** False when phases/ is not as it was before the move. */
function restoreFlatProjection(phasesPath: string, phasesCopy: SavedTree | null): boolean {
  try {
    if (existsSync(phasesPath)) {
      // It was locked, but nothing is missing.
      if (phasesCopy && firstMissing(phasesCopy.entries, inventory(phasesPath)) === null) return true;
      removeManagedPath(phasesPath);
    }
    if (phasesCopy && existsSync(phasesCopy.dir)) copyProjectionTreeSync(phasesCopy.dir, phasesPath);
    return true;
  } catch (restoreErr) {
    logWarning(
      "migration",
      `rollback: could not restore ${LAYOUT_SEGMENTS.level1}/ ${phasesCopy ? `from its copy ${phasesCopy.dir}` : "(there was none before the move)"}: ${(restoreErr as Error).message}`,
    );
    return false;
  }
}

function staleFlatPhaseArtifactPaths(basePath: string): string[] {
  const projectionRoot = gsdProjectionRoot(basePath);
  const paths: string[] = [];
  for (const row of getArtifactsByPathPrefix(`${LAYOUT_SEGMENTS.level1}/`)) {
    if (existsSync(join(projectionRoot, row.path))) continue;
    const staleTaskPlan = row.artifact_type.toUpperCase() === "PLAN" && Boolean(row.task_id);
    const skippedEmptyArtifact = row.full_content.trim() === "";
    if (!staleTaskPlan && !skippedEmptyArtifact) continue;
    paths.push(row.path);
  }
  return paths;
}

function rollbackPartialMigration(
  basePath: string,
  backupDir: string,
  migratingPath: string,
  backupCreatedThisRun: boolean,
  phasesCopy: SavedTree | null,
): void {
  // Remove the partially-written phases/ dir.
  const phasesPath = join(basePath, ".gsd", LAYOUT_SEGMENTS.level1);
  try {
    removeManagedPath(phasesPath);
  } catch (removeErr) {
    logWarning(
      "migration",
      `rollback: could not remove partial ${LAYOUT_SEGMENTS.level1}/: ${(removeErr as Error).message}`,
    );
  }
  const milestonesPath = join(basePath, ".gsd", "milestones");
  // First phases/. When that fails, the old folder stays aside, and the next start resumes with the record.
  if (!restoreFlatProjection(phasesPath, phasesCopy) && existsSync(migratingPath) && !existsSync(milestonesPath)) return;
  // Deleting the backup after a successful rollback keeps the gate from leaking
  // one .gsd-backups/migrate-<ts>/ per session_start. An older one stays.
  const finishRestore = (): void => {
    if (backupCreatedThisRun) removeOwnCopy(backupDir, milestonesPath);
    if (phasesCopy?.created) removeOwnCopy(phasesCopy.dir, phasesPath);
    removeOwnCopy(moveRecordPath(basePath), null);
  };

  // Restore milestones/ — prefer renaming the preserved migrating copy back.
  try {
    if (existsSync(migratingPath)) {
      if (existsSync(milestonesPath)) retirePlanFolder(milestonesPath, backupDir);
      moveManagedTree(migratingPath, milestonesPath);
      finishRestore();
      return;
    }
    if (existsSync(backupDir)) {
      if (!existsSync(milestonesPath)) copyProjectionTreeSync(backupDir, milestonesPath);
      finishRestore();
    }
  } catch (restoreErr) {
    logWarning(
      "migration",
      `rollback: could not restore milestones/: ${(restoreErr as Error).message}`,
    );
    // Non-fatal: backup still exists at backupDir for manual recovery.
  }
}

/**
 * Detect whether the project uses the legacy nested layout.
 * True when .gsd/milestones/ exists AND contains at least one milestone
 * subdirectory. An empty milestones/ dir (created by old bootstrap code
 * before it was fixed) is not a real legacy layout and must not trigger
 * a migration that would thrash the reconciler.
 */
export function needsFlatPhaseMigration(basePath: string): boolean {
  if (hasLegacyMilestoneSubdirs(join(basePath, ".gsd", "milestones"))) return true;
  // Resume an interrupted migration where the legacy tree was renamed aside.
  if (hasLegacyMilestoneSubdirs(legacyMigratingPath(basePath))) return true;
  // The caller opens the database, which makes a missing one. No other stuck project needs that.
  return existsSync(join(basePath, ".gsd", "gsd.db")) && layoutStuckReason(basePath) !== null;
}

/**
 * Is a flat-phase migration mid-flight right now?
 *
 * True only while the legacy tree sits at `.gsd/milestones.migrating` — the
 * window between moving it aside and rendering `.gsd/phases/`, during which the
 * slice plans exist in neither layout. Distinct from `needsFlatPhaseMigration`,
 * which is also true for a settled legacy project that has not started
 * migrating: callers that must not misread a transient gap want this one.
 */
export function isFlatPhaseMigrationInFlight(basePath: string): boolean {
  return hasLegacyMilestoneSubdirs(legacyMigratingPath(basePath));
}

/**
 * Migrate from legacy nested .gsd/milestones/ to flat-phase .gsd/phases/.
 *
 * Steps:
 * 1. Backup .gsd/milestones/ to .gsd-backups/migrate-<ts>/
 * 2. Rename .gsd/milestones/ aside so path resolvers target phases/
 * 3. Render flat-phase from the DB (which already has the data)
 * 4. Verify counts match
 * 5. Prune legacy milestones/ artifact rows
 * 6. Remove the renamed legacy tree
 *
 * Idempotent and resumable: no-ops when migration is complete and resumes an
 * interrupted `.gsd/milestones.migrating/` tree when present.
 */
export async function migrateToFlatPhase(basePath: string): Promise<void> {
  if (!needsFlatPhaseMigration(basePath)) return;
  assertNotStuck(basePath, false);

  // With no milestone rows, every content-bearing legacy milestone is outside
  // database authority. Refuse before creating the persistent lock anchors so
  // an implicit migration attempt remains read-only.
  if (getAllMilestones().length === 0) {
    throw new FlatPhaseRecoveryRequiredError();
  }

  // Headless runs the gsd extension in two processes (host + RPC child) and both
  // fire session_start, so two migrations race over the same tree: one moves
  // milestones/ aside or clears phases/ while the other is mid-render, and the
  // loser dies on ENOENT. A whole-migration cross-process lock is the only
  // ordering that helps — the steps are not individually idempotent.
  // Stale window is well above file-lock's 10s default: migration renders the
  // entire projection and can legitimately run for minutes on a large project.
  try {
    await withFileLock(
      flatPhaseMigrationLockTarget(basePath),
      async () => {
        // Re-check under the lock: the winner may have completed the migration
        // while this process was waiting, which makes the loser a clean no-op
        // rather than a second destructive pass.
        recordMove(basePath, "running");
        let failed: { error: string } | null = null;
        try {
          if (!needsFlatPhaseMigration(basePath)) return;
          assertNotStuck(basePath, true);
          await asLayoutOwner(basePath, () => migrateToFlatPhaseLocked(basePath));
          if (isFlatPhaseMigrationInFlight(basePath)) throw new Error(OLD_PLAN_FOLDER_NOT_REMOVED);
        } catch (err) {
          if (!(err instanceof FlatPhaseRecoveryRequiredError)) failed = { error: (err as Error).message };
          throw err;
        } finally { recordMove(basePath, failed); }
      },
      // Migration is mostly synchronous fs work, so it blocks the event loop and
      // proper-lockfile's mtime keepalive timer cannot fire while it runs. The
      // stale window therefore has to exceed the whole migration, not the gap
      // between keepalives, or a waiting process declares the lock dead and
      // steals it mid-render.
      { realpath: false, retries: 30, stale: MIGRATION_LOCK_STALE_MS },
    );
  } catch (err) {
    // If the lock was stolen anyway, the holder's release() throws even though
    // its migration finished. Outcome decides: a completed migration makes that
    // release error noise, an incomplete one is a real failure.
    const message = (err as Error)?.message ?? "";
    if (err instanceof FlatPhaseRecoveryRequiredError) throw err;
    if (!/already released|compromised/i.test(message) || needsFlatPhaseMigration(basePath)) throw await unfinishedMoveError(basePath, unfinishedMove(message));
    logWarning("migration", `flat-phase migration lock released early but migration completed: ${message}`);
  }
}

async function migrateToFlatPhaseLocked(basePath: string): Promise<void> {
  const milestonesPath = join(basePath, ".gsd", "milestones");
  const migratingPath = legacyMigratingPath(basePath);
  const phasesPath = join(basePath, ".gsd", LAYOUT_SEGMENTS.level1);
  const resumingInterrupted = classifyNestedTrees(join(basePath, ".gsd")).source === LEGACY_MIGRATING_SEGMENT;

  for (const tree of [milestonesPath, migratingPath, phasesPath]) assertNoLink(tree);

  // Markdown is a projection, never startup authority. Refuse the layout
  // conversion before touching disk only when the legacy tree contains identities
  // the canonical DB does not hold; explicit recovery owns that import. Content
  // for known identities is archived in the migration backup, then rebuilt from DB.
  const legacySource = resumingInterrupted ? migratingPath : milestonesPath;
  if (legacyHierarchyContainsUnknownIdentity(basePath, legacySource)) {
    throw new FlatPhaseRecoveryRequiredError();
  }

  const milestonesBefore = getAllMilestones().length;
  if (milestonesBefore === 0) {
    logWarning(
      "migration",
      "flat-phase migration skipped: legacy milestones/ exists but DB has no milestone rows — will retry when DB is populated",
    );
    return;
  }

  let saved: SavedTree[];
  let phasesCopy: SavedTree | null;
  let onDisk: SavedTree | null;
  // After a stop phases/ on disk can be gone or half-written. Then a copy from before the stop tells what it was.
  const recorded = resumingInterrupted ? readMoveRecord(basePath) : null;
  let older: string | null = null;
  const phasesToSave = () => (recorded || older ? holdsContent(phasesPath) : existsSync(phasesPath));
  try {
    saved = [saveTree(basePath, legacySource)];
    // The other tree goes too. Keep all of it when it has any entry that the source does not have like that.
    const other = resumingInterrupted ? milestonesPath : migratingPath;
    if (existsSync(other) && firstMissing(inventory(other), saved[0]!.entries) !== null) saved.push(saveTree(basePath, other));
    if (!recorded && !holdsContent(phasesPath)) older = olderPhasesCopy(basePath, saved[0]!.entries);
    onDisk = phasesToSave() ? saveTree(basePath, phasesPath, saved[0]!.dir) : null;
    phasesCopy = recorded ? recorded.phases : older ? saveTree(basePath, older, saved[0]!.dir) : onDisk;
    if (!recorded) writeMoveRecord(basePath, saved[0]!, phasesCopy);
  } catch (err) {
    logWarning("migration", `flat-phase migration backup failed: ${(err as Error).message}`);
    throw err;
  }
  const backupDir = saved[0]!.dir;

  // Replay may retire either legacy folder. Back up first and keep that
  // copy through rollback if replay consumed the original milestones.
  if (isProjectionRootIdentityLockAvailable()) loadUnboundProjectionEvidence(basePath);
  // It can also have changed them, so look again before a tree goes.
  const kept = saved.flatMap(({ entries }) => entries);
  for (const tree of [milestonesPath, migratingPath]) {
    if (existsSync(tree) && firstMissing(inventory(tree), kept) !== null) {
      throw new Error("an unfinished move changed the plan folders after the backup; start GSD again");
    }
  }
  const nestedRemains = hasLegacyMilestoneSubdirs(milestonesPath);
  const backupCreatedThisRun = saved[0]!.created && (resumingInterrupted || nestedRemains);
  // phases/ goes too. Replay can finish a write in it, and then the copy from before is not enough.
  if (phasesToSave() && treeContent(inventory(phasesPath)) !== treeContent(onDisk?.entries ?? [])) {
    const late = saveTree(basePath, phasesPath, backupDir);
    if (!recorded && !older) writeMoveRecord(basePath, saved[0]!, phasesCopy = late);
  }
  if (nestedRemains) {
    if (existsSync(migratingPath)) {
      retirePlanFolder(migratingPath, saved[1]?.dir ?? backupDir);
    }

    // 3. Move the legacy tree aside before rendering so path resolvers target
    // phases/ instead of writing back into the nested milestones/ layout.
    // Keep the full tree on disk until render+verify succeed.
    try {
      moveManagedTree(milestonesPath, migratingPath);
    } catch (err) {
      logWarning("migration", `failed to move legacy milestones/ before render: ${(err as Error).message}`);
      throw err;
    }
  }

  // Clear any stale or partially-rendered flat projection before this run
  // writes. Verification below checks the current DB render, not leftovers.
  try {
    removeManagedPath(phasesPath);
  } catch (err) {
    logWarning("migration", `failed to clear stale phases/ before render: ${(err as Error).message}`);
    rollbackPartialMigration(basePath, backupDir, migratingPath, backupCreatedThisRun, phasesCopy);
    throw err;
  }

  // 4. Render flat-phase from DB
  let renderResult: { rendered: number; skipped: number; errors: string[] };
  try {
    renderResult = await renderAllFromDb(basePath);
    // Slice-less milestones still need a phase directory for flat-phase layout.
    for (const milestone of projectedMilestones()) {
      if (getMilestoneSlices(milestone.id).length > 0) continue;
      const roadmapResult = await renderRoadmapFromDb(basePath, milestone.id);
      if ("skipped" in roadmapResult) {
        const phaseDir = resolveMilestonePath(basePath, milestone.id) ??
          join(milestonesDir(basePath), canonicalPhaseDirName(milestone.id, milestone.title));
        createProjectionDirectorySync(phaseDir);
        continue;
      }
      renderResult.rendered++;
    }
  } catch (err) {
    logWarning("migration", `flat-phase render failed: ${(err as Error).message}`);
    rollbackPartialMigration(basePath, backupDir, migratingPath, backupCreatedThisRun, phasesCopy);
    throw err;
  }

  // 5. Verify render succeeded and flat-phase projection was written
  if (renderResult.errors.length > 0) {
    logWarning(
      "migration",
      `flat-phase render had ${renderResult.errors.length} error(s): ${renderResult.errors.join("; ")}`,
    );
    rollbackPartialMigration(basePath, backupDir, migratingPath, backupCreatedThisRun, phasesCopy);
    throw new Error(
      `flat-phase migration render failed: ${renderResult.errors.slice(0, 3).join("; ")}`,
    );
  }

  const db = countDbHierarchy();
  const missingPhaseDirs = expectedPhaseDirs(basePath).filter((phaseDir) => !existsSync(phaseDir));
  if (db.milestones > 0 && missingPhaseDirs.length > 0) {
    logWarning(
      "migration",
      `flat-phase migration missing ${missingPhaseDirs.length} expected phase dir(s): ${missingPhaseDirs.join(", ")}`,
    );
    rollbackPartialMigration(basePath, backupDir, migratingPath, backupCreatedThisRun, phasesCopy);
    throw new Error("flat-phase migration verification failed: missing rendered phase directories");
  }
  if (db.slices > 0 && renderResult.rendered === 0) {
    logWarning(
      "migration",
      "flat-phase migration verification failed: render produced no artifacts for populated DB",
    );
    rollbackPartialMigration(basePath, backupDir, migratingPath, backupCreatedThisRun, phasesCopy);
    throw new Error("flat-phase migration verification failed: no artifacts rendered");
  }

  // 6. Verified — prune legacy artifact rows now that renderAllFromDb has
  // re-inserted flat-phase rows for artifacts that still have files. The rows
  // of a discarded milestone are kept: the render does not re-insert them, so
  // they are the only copy of that content in the database. Also
  // prune flat-phase rows whose files the renderer intentionally no longer
  // materializes, such as task PLAN files and empty-content artifacts.
  try {
    const discardedIds = new Set(
      getAllMilestones()
        .filter((milestone) => isDiscardedMilestoneStatus(milestone.status))
        .map((milestone) => milestone.id),
    );
    const legacyPaths = getArtifactsByPathPrefix("milestones/")
      .filter((row) => !(row.milestone_id && discardedIds.has(row.milestone_id)))
      .map((row) => row.path);
    // One Domain Operation deletes both sets, so the prune has an operation row and a revision.
    pruneArtifactRows(
      { name: "flat-phase-migration", actorType: "system" },
      [...legacyPaths, ...staleFlatPhaseArtifactPaths(basePath)],
    );
  } catch (err) {
    logWarning("migration", `flat-phase migration could not prune legacy artifact rows: ${(err as Error).message}`);
    rollbackPartialMigration(basePath, backupDir, migratingPath, backupCreatedThisRun, phasesCopy);
    throw err;
  }

  // 7. Discard only files that are still covered by the verified backup.
  try {
    retirePlanFolder(migratingPath, backupDir);
  } catch (error) {
    throw new Error(`${OLD_PLAN_FOLDER_NOT_REMOVED}: ${(error as Error).message}`, { cause: error });
  }
  removeOwnCopy(moveRecordPath(basePath), null);
}
