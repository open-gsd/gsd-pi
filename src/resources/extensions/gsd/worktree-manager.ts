// Project/App: gsd-pi
// File Purpose: Creates, resolves, and reconciles GSD milestone worktrees.

/**
 * GSD Worktree Manager
 *
 * Creates and manages git worktrees under .gsd-worktrees/<name>/ (canonical;
 * legacy .gsd/worktrees/<name>/ stays recognized — see worktree-placement.ts).
 * Each worktree gets its own branch (worktree/<name>) and a full
 * working copy of the project, enabling parallel work streams.
 *
 * The merge helper compares .gsd/ artifacts between a worktree and
 * the main branch, then dispatches an LLM-guided merge flow.
 *
 * Flow:
 *   1. create()  — git worktree add .gsd-worktrees/<name> -b worktree/<name>
 *   2. user works in the worktree (new plans, milestones, etc.)
 *   3. merge()   — LLM-guided reconciliation of .gsd/ artifacts back to main
 *   4. remove()  — git worktree remove + branch cleanup
 */

import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { GSDError, GSD_PARSE_ERROR, GSD_STALE_STATE, GSD_LOCK_HELD, GSD_GIT_ERROR, GSD_MERGE_CONFLICT } from "./errors.js";
import { GIT_NO_PROMPT_ENV } from "./git-constants.js";
import { logError, logWarning, logWarningOnce } from "./workflow-logger.js";
import {
  assertGitOperand,
  nativeBranchList,
  nativeBranchDelete,
  nativeBranchExists,
  nativeBranchForceReset,
  nativeCommit,
  nativeDetectMainBranch,
  nativeDiffContent,
  nativeDiffNameStatus,
  nativeDiffNumstat,
  nativeGetCurrentBranch,
  nativeHasStagedChanges,
  nativeHeadIsOnNoBranch,
  nativeIsAncestor,
  nativeLogOneline,
  nativeMergeAbort,
  nativeMergeSquash,
  nativeWorktreeAdd,
  nativeWorktreeList,
  nativeWorktreePrune,
  nativeWorktreeRemove,
} from "./native-git-bridge.js";
import { emitCanonicalRootRedirect } from "./worktree-telemetry.js";
import {
  isGsdWorktreePath,
  normalizeWorktreePathForCompare,
  resolveWorktreeProjectRoot,
} from "./worktree-root.js";
import { MILESTONE_ID_RE } from "./milestone-ids.js";
import { externalProjectsRoot, repoIdentity, validateProjectId } from "./repo-identity.js";
import { canonicalPath, isSafePathSegment, isSamePath, isStrictlyBelow } from "./safe-path.js";
import { canonicalWorktreesDir, worktreePathFor, worktreesDirs } from "./worktree-placement.js";
import { userCommandEnv } from "../../shared/windows-program-lookup.js";

// ─── Types ─────────────────────────────────────────────────────────────────

export interface WorktreeInfo {
  name: string;
  path: string;
  branch: string;
  exists: boolean;
  orphan?: boolean;
}

/** Per-file line change stats from git diff --numstat. */
export interface FileLineStat {
  file: string;
  added: number;
  removed: number;
}

export interface WorktreeDiffSummary {
  /** Files only in the worktree .gsd/ (new artifacts) */
  added: string[];
  /** Files in both but with different content */
  modified: string[];
  /** Files only in main .gsd/ (deleted in worktree) */
  removed: string[];
}

function deleteBranchIfPresent(basePath: string, branch: string, warningPrefix: string): void {
  try {
    if (!nativeBranchExists(basePath, branch)) return;
    nativeBranchDelete(basePath, branch, true);
  } catch (e) {
    logWarning("worktree", `${warningPrefix}: ${(e as Error).message}`);
  }
}

function cleanupFailedSquashMergeState(basePath: string): void {
  try {
    nativeMergeAbort(basePath);
  } catch (e) {
    // Squash conflicts may not create MERGE_HEAD; this is expected.
    logWarning("worktree", `merge abort skipped: ${(e as Error).message}`);
  }
  try {
    execFileSync("git", ["reset", "--merge"], {
      cwd: basePath,
      env: userCommandEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf-8",
    });
  } catch (e) {
    logWarning("worktree", `failed squash merge reset failed: ${(e as Error).message}`);
  }

  const gitDir = resolveGitDir(basePath);
  for (const marker of ["SQUASH_MSG", "MERGE_MSG", "MERGE_MODE", "MERGE_HEAD", "AUTO_MERGE"]) {
    try {
      const markerPath = join(gitDir, marker);
      if (existsSync(markerPath)) unlinkSync(markerPath);
    } catch (e) {
      logWarning("worktree", `failed squash merge marker cleanup failed (${marker}): ${(e as Error).message}`);
    }
  }
}

// ─── Path Helpers ──────────────────────────────────────────────────────────

function normalizePathForComparison(path: string): string {
  const normalized = path
    .replaceAll("\\", "/")
    .replace(/^\/\/\?\//, "")
    .replace(/\/+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function normalizeBasePathForWorktreeOps(basePath: string): string {
  const resolved = resolveWorktreeProjectRoot(basePath);
  if (
    isGsdWorktreePath(basePath) &&
    normalizeWorktreePathForCompare(resolved) === normalizeWorktreePathForCompare(basePath)
  ) {
    throw new GSDError(
      GSD_GIT_ERROR,
      `Cannot resolve project root from worktree path: ${basePath}. Run the command from the project root or set GSD_PROJECT_ROOT.`,
    );
  }
  return resolved;
}

// ─── resolveGitDir ─────────────────────────────────────────────────────────

/**
 * Resolve the actual git directory for a given repository path.
 *
 * In a normal repo, .git is a directory → returns `<basePath>/.git`.
 * In a worktree, .git is a file containing `gitdir: <path>` → resolves
 * and returns that path.
 *
 * This is critical for operations that reference git metadata files like
 * MERGE_HEAD, SQUASH_MSG, etc. — these live in the git directory, not
 * in the working tree root. Without this, worktree merges fail because
 * they look for MERGE_HEAD in the wrong location.
 */
export function resolveGitDir(basePath: string): string {
  const gitPath = join(basePath, ".git");
  if (!existsSync(gitPath)) return gitPath;
  // In a normal repo .git is a directory — skip the file read (#3597)
  if (lstatSync(gitPath).isDirectory()) return gitPath;
  try {
    const content = readFileSync(gitPath, "utf-8").trim();
    if (content.startsWith("gitdir: ")) {
      return resolve(basePath, content.slice(8));
    }
  } catch (e) {
    logWarning("worktree", `.git file read failed: ${(e as Error).message}`);
  }
  return gitPath;
}

/** Canonical container for new worktrees. For scans that must also see legacy
 *  worktrees, use allWorktreesDirs(). */
export function worktreesDir(basePath: string): string {
  return canonicalWorktreesDir(resolveWorktreeProjectRoot(basePath));
}

/** Every container a GSD worktree may live in (canonical + legacy), canonical first. */
export function allWorktreesDirs(basePath: string): string[] {
  return worktreesDirs(resolveWorktreeProjectRoot(basePath));
}

/** Path for worktree `name` — an existing legacy worktree keeps its location. */
export function worktreePath(basePath: string, name: string): string {
  return worktreePathFor(resolveWorktreeProjectRoot(basePath), name);
}

/**
 * True when `saved`, a path from a state file, is the folder of worktree `name`, or when the file
 * names no folder.
 */
export function isPathOfWorktree(basePath: string, name: string, saved: unknown): boolean {
  if (saved === undefined || saved === null || saved === "") return true;
  return typeof saved === "string" && typeof name === "string" && isSafePathSegment(name) && isSamePath(worktreePath(basePath, name), saved);
}

/** As `isPathOfWorktree`. The log names a record with another folder: it is not used, because it belongs to another project. */
export function isSavedWorktreePath(basePath: string, name: string, saved: unknown): boolean {
  const own = isPathOfWorktree(basePath, name, saved);
  if (!own) logWarningOnce("worktree", `A saved state names another folder for worktree ${name}: ${String(saved)}. GSD does not use it.`);
  return own;
}

/** True when `saved` is a place of worktree `name` in this project, the old or the new one. Nothing has to be there. */
export function isPlaceOfWorktree(basePath: string, name: string, saved: string): boolean {
  return isSafePathSegment(name) && isWorktreeFolder(allWorktreesDirs(basePath), name, saved);
}

/**
 * The folder of worktree `name` in this checkout, or null when `saved`, a path from a state file, is
 * another one. Checkouts can share a container, for example in `.gsd`. A worktree in such a one is of
 * this checkout only when its Git has it.
 */
export function ownWorktreeOfSaved(basePath: string, name: string, saved: unknown): string | null {
  if (typeof name !== "string" || !isSafePathSegment(name) || !isPathOfWorktree(basePath, name, saved)) return null;
  const path = worktreePath(basePath, name);
  return isWorktreeFolder([worktreesDir(basePath)], name, path) || isRegisteredGitWorktreeAtPath(basePath, path) ? path : null;
}

/**
 * The folder of worktree `name` for a run that goes on in it. `saved`, a path from a state file, must
 * be this folder itself, in a container of `projectRoot` that is no link, and Git must record the two
 * as one repository, in both directions. Null when nothing is there. Undefined when one of the rules
 * does not hold, or when nobody can tell.
 */
export function savedWorktreeToEnter(projectRoot: string, name: string, saved: string): string | null | undefined {
  if (!isSafePathSegment(name)) return undefined;
  const container = worktreesDirs(projectRoot).find((dir) => isWorktreeFolder([dir], name, saved));
  if (!container) return undefined;
  const path = join(container, name);
  try {
    if (!lstatSync(path, { throwIfNoEntry: false })) return null;
  } catch {
    return undefined;
  }
  return hasMatchingWorktreeRecord(projectRoot, path) ? path : undefined;
}

export function worktreeBranchName(name: string): string {
  return `worktree/${name}`;
}

/**
 * A link above a container, such as `.gsd`, only moves the project's state, but a
 * container that is a link itself holds folders of someone else.
 */
function isOwnContainer(wtDir: string): boolean {
  try {
    return !lstatSync(wtDir, { throwIfNoEntry: false })?.isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * The container git recorded for older worktrees while `.gsd` was a link to this
 * project's state folder. Only looks: externalGsdRoot() can move that folder.
 */
function stateWorktreesDirs(basePath: string): string[] {
  const id = repoIdentity(basePath);
  return validateProjectId(id) ? [join(externalProjectsRoot(), id, "worktrees")] : [];
}

/**
 * Validate that a path is inside a GSD worktrees container (canonical
 * .gsd-worktrees/ or legacy .gsd/worktrees/). The container itself is not
 * inside. Resolves symlinks and normalizes ".." traversals before comparison
 * so that a symlink-resolved or crafted path cannot escape containment.
 *
 * Used as a safety gate before any destructive operation (rmSync,
 * nativeWorktreeRemove --force) to prevent #2365-style data loss.
 */
export function isInsideWorktreesDir(basePath: string, targetPath: string, use: "read" | "mutation" = "mutation"): boolean {
  return allWorktreesDirs(basePath).some((wtDir) => isOwnContainer(wtDir) && isStrictlyBelow(wtDir, targetPath, use));
}

/** True when `targetPath` really is the folder `name` in one of the containers, not a link to another folder. */
function isWorktreeFolder(containers: string[], name: string, targetPath: string): boolean {
  try {
    const realPath = canonicalPath(targetPath);
    return containers.some((wtDir) => isOwnContainer(wtDir) && relative(join(canonicalPath(wtDir), name), realPath) === "");
  } catch {
    return false; // the path cannot be resolved, for example a link that leads back to itself
  }
}

/** The stop for a leftover folder that holds something to keep: the user has to act, no other folder is used instead. */
export class KeptWorktreeFolderError extends GSDError {
  constructor(wtPath: string, reason = "it holds files that Git does not track") {
    super(GSD_STALE_STATE, `Worktree folder ${wtPath} stays where it is: ${reason}. Save or move the folder away, then try again.`);
  }
}

/** Throws unless `name` can name a new worktree and its folder is free to be cleaned up. Call before any delete. */
export function assertWorktreeCreatable(basePath: string, name: string): void {
  // Alphanumeric, hyphens, underscores only
  if (!/^[a-zA-Z0-9_-]+$/.test(name) || !isSafePathSegment(name)) {
    throw new GSDError(GSD_PARSE_ERROR, `Invalid worktree name "${name}". Use only letters, numbers, hyphens, and underscores.`);
  }
  for (const path of [worktreePath(basePath, name), join(worktreesDir(basePath), name)]) {
    if (isWorktreeFolder(allWorktreesDirs(basePath), name, path) && isRegisteredGitWorktreeAtPath(basePath, path)) continue;
    const reason = worktreeKeepReason(basePath, name, path);
    if (reason) throw new KeptWorktreeFolderError(path, reason);
  }
}

/** Git's record `.git/worktrees/<name>`, or null when it does not belong to the worktree at `wtPath`. */
function ownGitWorktreeRecord(basePath: string, name: string, wtPath: string): string | null {
  const records = join(basePath, ".git", "worktrees");
  const record = join(records, name);
  if (!isStrictlyBelow(records, record)) return null;
  try {
    const recordedPath = dirname(resolve(record, readFileSync(join(record, "gitdir"), "utf-8").trim()));
    return isSamePath(recordedPath, wtPath) ? record : null;
  } catch {
    return null; // no readable record; the prune after the removal clears it
  }
}

/** Null when Git cannot say: its list always has at least the project itself. */
export function isRegisteredGitWorktreeAtPath(basePath: string, wtPath: string): boolean | null {
  try {
    const entries = nativeWorktreeList(basePath);
    return entries.length === 0 ? null : entries.some((entry) => !!entry.path && isSamePath(entry.path, wtPath));
  } catch {
    return null;
  }
}

export function inspectUncommittedWorktreeState(wtPath: string): { dirty: boolean; status: string } {
  try {
    const status = execFileSync(
      "git",
      ["status", "--porcelain=v1", "--untracked-files=all"],
      { cwd: wtPath, env: GIT_NO_PROMPT_ENV, stdio: ["ignore", "pipe", "pipe"], encoding: "utf-8" },
    ).trimEnd();
    return { dirty: status.length > 0, status };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    logWarning(
      "worktree",
      `dirty worktree inspection failed for ${wtPath}: ${message}`,
    );
    // Fail closed: unknown state must quarantine rather than force-remove.
    return { dirty: true, status: `git status failed: ${message}` };
  }
}

function timestampForPath(): string {
  return new Date().toISOString().replace(/[:.]/g, "-");
}

function uniqueQuarantinePath(basePath: string, name: string): string {
  const root = join(basePath, ".gsd", "quarantine", "worktrees");
  const baseName = `${name}-${timestampForPath()}`;
  let candidate = join(root, baseName);
  let suffix = 2;
  while (existsSync(candidate)) {
    candidate = join(root, `${baseName}-${suffix}`);
    suffix++;
  }
  return candidate;
}

function quarantineDirtyWorktree(
  basePath: string,
  name: string,
  branch: string,
  wtPath: string,
  status: string,
): string | null {
  const quarantinePath = uniqueQuarantinePath(basePath, name);
  mkdirSync(join(basePath, ".gsd", "quarantine", "worktrees"), { recursive: true });

  let moved = false;
  try {
    renameSync(wtPath, quarantinePath);
    moved = true;
  } catch (renameErr) {
    logWarning(
      "worktree",
      `dirty worktree rename quarantine failed for ${name}: ${renameErr instanceof Error ? renameErr.message : String(renameErr)}; trying copy snapshot`,
    );
    try {
      cpSync(wtPath, quarantinePath, { recursive: true, force: false, errorOnExist: true });
    } catch (copyErr) {
      logWarning(
        "reconcile",
        `Dirty worktree quarantine failed; preserving original worktree ${wtPath}: ${copyErr instanceof Error ? copyErr.message : String(copyErr)}`,
        { worktree: name, path: wtPath },
      );
      return null;
    }
  }

  try {
    const gitFile = join(quarantinePath, ".git");
    if (existsSync(gitFile) && lstatSync(gitFile).isFile()) {
      unlinkSync(gitFile);
    }
  } catch (err) {
    logWarning(
      "worktree",
      `failed to remove quarantined worktree git pointer: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  try {
    writeFileSync(
      join(quarantinePath, ".gsd-quarantine.json"),
      JSON.stringify({
        kind: "dirty-worktree",
        worktree: name,
        branch,
        originalPath: wtPath,
        moved,
        quarantinedAt: new Date().toISOString(),
        status,
      }, null, 2) + "\n",
      "utf-8",
    );
  } catch (err) {
    logWarning(
      "worktree",
      `failed to write worktree quarantine metadata: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  logError(
    "worktree",
    `Quarantined dirty worktree ${name} at ${quarantinePath} before removal. ` +
      `Branch ${branch} was preserved. Recover by checking out ${branch} and copying files from ${quarantinePath} ` +
      `(exclude .git, .gsd, and .gsd-quarantine.json).`,
    { worktree: name, path: quarantinePath, branch },
  );
  return quarantinePath;
}

/** True when `wtPath` has a git worktree checkout marker (`.git` file with gitdir pointer). */
export function isLiveGitWorktreeCheckout(wtPath: string): boolean {
  const gitPath = join(wtPath, ".git");
  if (!existsSync(gitPath)) return false;
  try {
    return lstatSync(gitPath).isFile();
  } catch {
    return false;
  }
}

/** Confirm both directions of the checkout link and the owning repository. */
function hasMatchingWorktreeRecord(basePath: string, wtPath: string): boolean {
  if (!isLiveGitWorktreeCheckout(wtPath)) return false;
  try {
    const commonDir = (cwd: string) => resolve(cwd, execFileSync("git", ["rev-parse", "--git-common-dir"], {
      cwd, env: GIT_NO_PROMPT_ENV, encoding: "utf8", stdio: "pipe",
    }).trimEnd());
    const record = realpathSync.native(resolveGitDir(wtPath));
    const marker = resolve(record, readFileSync(join(record, "gitdir"), "utf8").trimEnd());
    const common = commonDir(basePath);
    const same = (a: string, b: string) => {
      const x = statSync(a, { bigint: true }), y = statSync(b, { bigint: true });
      return !!x.dev && !!x.ino && x.dev === y.dev && x.ino === y.ino;
    };
    // A hard link can give two checkouts the same marker file, but not the same directory.
    return relative(join(dirname(marker), ".git"), marker) === "" && same(dirname(marker), wtPath)
      && same(dirname(record), join(common, "worktrees")) && same(common, commonDir(wtPath));
  } catch { return false; }
}

/** True when a worktree directory should count toward idle milestone residue detection. */
export function isMilestoneWorktreeResidueCandidate(basePath: string, wtPath: string): boolean {
  return isRegisteredGitWorktreeAtPath(basePath, wtPath) || isLiveGitWorktreeCheckout(wtPath);
}

/** True when `.git` is one line that names a Git folder which does not exist. Throws when that cannot be read; a missing drive is no answer. */
function hasDeadGitPointer(dirPath: string): boolean {
  // The text as it is: a network or device path is no answer either, and nobody asks for it.
  const pointer = /^gitdir: (?![\\/]{2})(\S(?:.*\S)?)(?:\r?\n)?$/.exec(readFileSync(join(dirPath, ".git"), "utf-8"))?.[1];
  if (!pointer) return false;
  const target = resolve(realpathSync(dirPath), pointer);
  return existsSync(resolve(target, "/")) && !lstatSync(target, { throwIfNoEntry: false });
}

/** True when the folder holds only runtime entries, each of the kind that is made there. An entry that cannot be read keeps it. */
export function isEphemeralGhostWorktreeContents(dirPath: string): boolean {
  try {
    return readdirSync(dirPath).every((entry) => {
      const path = join(dirPath, entry);
      const stat = lstatSync(path);
      if (entry === ".bg-shell") return stat.isDirectory() && readdirSync(path).every(e => e === "manifest.json" && lstatSync(join(path, e)).isFile());
      if (entry === ".DS_Store") return stat.isFile();
      if (entry === ".git") return stat.isFile() && hasDeadGitPointer(dirPath);
      if (entry === ".gsd" && stat.isSymbolicLink()) return true;
      return entry === ".gsd" && stat.isDirectory() && readdirSync(path).every(e =>
        e === "doctor-history.jsonl" && lstatSync(join(path, e)).isFile() &&
        readFileSync(join(path, e), "utf8").trimEnd().split("\n").every(line => line.startsWith('{"ts":"') && typeof JSON.parse(line).ok === "boolean"));
    });
  } catch {
    return false;
  }
}

// A failed delete may lose its Git record. Retry only the same folder and unchanged surviving entries.
function cleanSnapshot(root: string, before?: Map<string, string>) {
  try {
    const files = new Map<string, string>(), paths = [root];
    for (const path of paths) {
      const s = lstatSync(path, { bigint: true });
      // The empty key checks the root's identity even when the project was opened through an alias.
      const key = relative(root, path);
      const id = `${s.dev}:${s.ino}:${s.birthtimeNs}` + (s.isDirectory() ? "" : `:${s.size}:${s.mtimeNs}`);
      if (!s.dev || !s.ino || (before && before.get(key) !== id)) return;
      files.set(key, id);
      if (s.isDirectory()) for (const name of readdirSync(path)) paths.push(join(path, name));
    }
    return files;
  } catch { return undefined; }
}
let pendingRemoval: ReturnType<typeof cleanSnapshot>;
export function canFinishWorktreeRemoval(root: string): boolean {
  return !!(pendingRemoval && cleanSnapshot(root, pendingRemoval)) || isEphemeralGhostWorktreeContents(root);
}
/** Why the worktree folder `name` must stay, or null. Files that Git ignores do not count; `emptied` accepts missing tracked files. */
export function worktreeKeepReason(basePath: string, name: string, wtPath: string, emptied = false): string | null {
  if (!isSafePathSegment(name) || !isWorktreeFolder(allWorktreesDirs(basePath), name, wtPath)) {
    return `it is not the worktree folder of this project for "${name}"`;
  }
  if (!existsSync(wtPath)) return null;
  const listed = isRegisteredGitWorktreeAtPath(basePath, wtPath);
  if (listed === null) return "Git could not list the worktrees";
  // Without its own .git file, Git would answer for the project around the folder.
  if (!listed || !isLiveGitWorktreeCheckout(wtPath)) return isEphemeralGhostWorktreeContents(wtPath) ? null : "it holds files that Git does not track";
  const { dirty, status } = inspectUncommittedWorktreeState(wtPath);
  if (dirty && !(emptied && status.split("\n").every((line) => /^(?: D|D ) /.test(line)))) return "it has uncommitted changes, or Git cannot read it";
  return nativeHeadIsOnNoBranch(wtPath) ? "it has commits that are on no branch" : null;
}

/** Removes the worktree folder `name` at `wtPath`. Returns null when it is gone, otherwise why it stays. */
export function removeWorktreeFolder(basePath: string, name: string, wtPath: string): string | null {
  const reason = worktreeKeepReason(basePath, name, wtPath);
  if (reason) return reason;
  try {
    // Without force, so that git still refuses a worktree that is locked or has submodules.
    if (isRegisteredGitWorktreeAtPath(basePath, wtPath)) nativeWorktreeRemove(basePath, wtPath);
    if (isRegisteredGitWorktreeAtPath(basePath, wtPath) === false) rmSync(wtPath, { recursive: true, force: true });
  } catch (err) {
    logWarning("worktree", `worktree folder removal failed for ${wtPath}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return existsSync(wtPath) ? "it could not be deleted; it may be locked, in use or have submodules" : null;
}

const toldGhostWorktrees = new Set<string>();

/**
 * Remove milestone worktree directories that are not registered with git and
 * contain only ephemeral runtime content (e.g. bg-shell manifests recreated
 * after teardown). Returns removed directory paths.
 */
export function pruneEphemeralGhostWorktreeDirectories(basePath: string): string[] {
  const removed: string[] = [];
  for (const container of allWorktreesDirs(basePath)) {
    if (!existsSync(container)) continue;
    let entries: string[];
    try {
      entries = readdirSync(container);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!MILESTONE_ID_RE.test(entry)) continue;
      const fullPath = join(container, entry);
      try {
        if (!statSync(fullPath).isDirectory()) continue;
      } catch {
        continue;
      }
      if (isRegisteredGitWorktreeAtPath(basePath, fullPath)) continue;
      if (isLiveGitWorktreeCheckout(fullPath)) continue;
      const reason = worktreeKeepReason(basePath, entry, fullPath);
      if (reason) {
        if (!toldGhostWorktrees.has(fullPath)) logWarning("reconcile", `Kept worktree folder ${fullPath}: ${reason}.`, { worktree: entry });
        toldGhostWorktrees.add(fullPath);
        continue;
      }
      try {
        rmSync(fullPath, { recursive: true, force: true });
        logWarning(
          "reconcile",
          `Removed ephemeral ghost worktree directory (not registered with git): ${fullPath}`,
          { worktree: entry },
        );
        removed.push(fullPath);
      } catch (err) {
        logWarning(
          "worktree",
          `ghost worktree directory removal failed for ${fullPath}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }
  return removed;
}

const STALE_WORKTREE_REMOVE_RETRY_DELAYS_MS = [20, 50, 100];
const STALE_WORKTREE_SLEEP_VIEW = new Int32Array(new SharedArrayBuffer(4));

function sleepStaleWorktreeRetry(ms: number): void {
  Atomics.wait(STALE_WORKTREE_SLEEP_VIEW, 0, 0, ms);
}

export function removeStaleWorktreeDirectory(
  wtPath: string,
  name: string,
  removeDirectory: typeof rmSync = rmSync,
  sleep: (ms: number) => void = sleepStaleWorktreeRetry,
): void {
  if (!isOwnContainer(wtPath) || !isOwnContainer(dirname(wtPath))) throw new KeptWorktreeFolderError(wtPath, "it leads to another folder");
  if (existsSync(wtPath) && !isEphemeralGhostWorktreeContents(wtPath)) throw new KeptWorktreeFolderError(wtPath);
  logWarning(
    "reconcile",
    `Removing stale worktree directory (not registered with git): ${wtPath}`,
    { worktree: name },
  );
  const attempts = STALE_WORKTREE_REMOVE_RETRY_DELAYS_MS.length + 1;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      removeDirectory(wtPath, { recursive: true, force: true });
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      // Windows/OneDrive lock errors are routinely transient (#1987).
      if ((code === "EPERM" || code === "EBUSY") && attempt < STALE_WORKTREE_REMOVE_RETRY_DELAYS_MS.length) {
        sleep(STALE_WORKTREE_REMOVE_RETRY_DELAYS_MS[attempt]!);
        continue;
      }
      throwStaleWorktreeRemovalError(wtPath, error);
    }
  }
}

function throwStaleWorktreeRemovalError(wtPath: string, error: unknown): never {
  const code = (error as NodeJS.ErrnoException)?.code;
  if (code === "EACCES") {
    throw new GSDError(
      GSD_GIT_ERROR,
      `Cannot remove stale worktree directory at ${wtPath} (EACCES: permission denied). It may contain files owned by another user, such as files created with sudo or by a container. Fix the directory ownership or permissions, or remove it manually, then retry.`,
      { cause: error as Error },
    );
  }
  if (code === "EPERM" || code === "EBUSY") {
    throw new GSDError(
      GSD_GIT_ERROR,
      `Cannot remove stale worktree directory at ${wtPath} (${code}: directory may be locked by another process). Close editors/antivirus/git tools using this path, and end any leftover shell or tool process (for example bash, cmd, python) whose working directory is inside it, then retry.`,
      { cause: error as Error },
    );
  }
  throw error;
}

/**
 * Return the canonical path from which a milestone's artifacts should be read.
 *
 * If a live git worktree exists for this milestone at `.gsd/worktrees/<MID>/`
 * (directory present AND a `.git` file indicating a registered worktree),
 * returns that worktree path. Otherwise returns `basePath` unchanged.
 *
 * Readers that cross the session/worktree boundary (validators, the bootstrap
 * audit, cross-session state queries) should route through this helper so they
 * don't silently read stale project-root state while live work sits in the
 * worktree. Workflow artifact writers may also use it when their contract is
 * to update the live milestone projection; generic path-local tools should
 * preserve "operate on the path I was given" behavior.
 *
 * A stale worktree directory (no `.git` file) is treated as absent. The
 * createWorktree() path already cleans these up, but readers must not trust
 * them in the window before cleanup runs.
 *
 * Fixes #4761. Used by the #4762 audit for the pre-completion orphan case.
 */
/**
 * Whether milestone validation must refuse to run from `basePath` (#2997):
 * the milestone has a `milestone/<id>` branch — worktree isolation — while
 * the worktree directory is absent, so every `resolveCanonicalMilestoneRoot`
 * consumer would silently hash and label the project root, a checkout that
 * holds none of the milestone's code; closeout would later block on
 * validation-source-revision-mismatch against the real tree. Returns the
 * human-readable reason, or null when validation may proceed (worktree
 * present, or no milestone branch — never isolated, or fully torn down).
 */
export async function milestoneWorktreeAbsentForValidation(
  basePath: string,
  milestoneId: string,
): Promise<string | null> {
  if (!milestoneId || /[\/\\]|\.\./.test(milestoneId)) return null;
  // Only worktree isolation makes the worktree the only home of the
  // milestone's code: under none/branch isolation the project root (or its
  // checked-out milestone branch) is the tree, and validation from the root
  // is legitimate (the closeout flow depends on it after a worktree is
  // removed). Degraded sessions work at the root on the milestone branch —
  // their effective mode is branch, visible here as the root's current
  // branch, since the session's in-memory degradation flag is not.
  // getIsolationMode is imported lazily: a static edge from this module to
  // the preferences stack breaks the built worktree CLI's module graph
  // (e2e: "gsd worktree list loads the built worktree CLI").
  const { getIsolationMode } = await import("./preferences.js");
  if (getIsolationMode(basePath) !== "worktree") return null;
  const wtPath = worktreePath(basePath, milestoneId);
  // Proceed whenever validation would hash the milestone worktree itself:
  // dispatched from the project root with the worktree present, or from
  // inside the worktree (basePath already is the canonical root).
  if (resolveCanonicalMilestoneRoot(basePath, milestoneId) === wtPath) return null;
  if (nativeGetCurrentBranch(basePath) === `milestone/${milestoneId}`) return null;
  // Any other project-root fallback under worktree isolation — absent,
  // stale, or unregistered worktree directory — means the root does not
  // hold the milestone's code; hashing it labels the wrong revision (#2997)
  // and closeout blocks on validation-source-revision-mismatch afterwards.
  return `Milestone ${milestoneId} runs under worktree isolation but its worktree is not present; run \`/gsd auto\` to re-enter it before validating.`;
}

export function resolveCanonicalMilestoneRoot(
  basePath: string,
  milestoneId: string,
): string {
  if (!milestoneId || /[\/\\]|\.\./.test(milestoneId)) return basePath;

  const wtPath = worktreePath(basePath, milestoneId);
  if (!existsSync(wtPath)) return basePath;

  // A registered git worktree has a .git *file* (not directory) containing
  // "gitdir: <path>". A standalone .git directory indicates a copied repo
  // or nested standalone repo — not a worktree registered with this project —
  // and must not be treated as the canonical root.
  const gitPath = join(wtPath, ".git");
  if (!existsSync(gitPath)) return basePath;
  try {
    const stat = lstatSync(gitPath);
    if (!stat.isFile()) return basePath;
  } catch {
    return basePath;
  }

  // #4764 — record the redirect so we can measure how often the #4761 fix
  // would have mattered. Best-effort; emit is silent on any failure.
  try {
    emitCanonicalRootRedirect(basePath, milestoneId, wtPath);
  } catch (err) {
    logWarning("worktree", `canonical-root-redirect telemetry failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  return wtPath;
}

/**
 * Build human-facing guidance for manually validating a milestone's work.
 *
 * When a milestone runs in a git worktree, its checkout lives under the hidden
 * `.gsd/worktrees/<MID>/` path that a human can't easily discover. The UAT
 * pause/handoff and the saved assessment use this to tell the human exactly
 * where to `cd` to run or inspect the app before signing off on NEEDS-HUMAN
 * checks, rather than leaving them to hunt for a buried path.
 *
 * Returns null when no milestone id is available.
 */
export function buildManualValidationGuidance(
  basePath: string,
  milestoneId: string,
  opts: { uatPath?: string } = {},
): string | null {
  if (!milestoneId) return null;
  const validationRoot = resolveCanonicalMilestoneRoot(basePath, milestoneId);
  const inWorktree = isGsdWorktreePath(validationRoot);
  const lines: string[] = [`Validate the work here: ${validationRoot}`];
  if (inWorktree) {
    lines.push(
      "This milestone runs in a git worktree, so the code lives under the " +
        `GSD worktrees directory. Open it with: cd "${validationRoot}"`,
    );
  }
  if (opts.uatPath) {
    lines.push(`Follow the UAT checklist at: ${opts.uatPath}`);
  }
  return lines.join("\n");
}

// ─── Core Operations ───────────────────────────────────────────────────────

/**
 * Verify the target branch/path is actually free before `git worktree add`.
 *
 * After removing a stale worktree directory, git's `.git/worktrees/<name>`
 * admin metadata can still claim the branch (e.g. a locked entry the prune
 * skips). The add then fails with "already in use" and callers degrade to
 * project-root, silently routing every subsequent operation for the milestone
 * to the wrong base (#2317). Any stale registration (directory missing)
 * triggers one prune retry — prune is idempotent and harmless, and libgit2's
 * list can report an empty branch for a missing directory, so the trigger
 * must not pre-filter by branch/path. Only a surviving registration that can
 * still block THIS add fails loud: our branch, our canonical path, or an
 * undeterminable registration inside the GSD worktrees containers. Live
 * worktrees (directory present) keep their existing handling in
 * createWorktree.
 *
 * `bridge` is injectable for tests; defaults to the same native-git bridge
 * used by prune/add.
 */
export function verifyBranchFreeForWorktreeAdd(
  basePath: string,
  name: string,
  branch: string,
  wtPath: string,
  bridge: { list: typeof nativeWorktreeList; prune: typeof nativeWorktreePrune } = {
    list: nativeWorktreeList,
    prune: nativeWorktreePrune,
  },
): void {
  const staleRegistrations = (): { path: string; branch: string }[] =>
    bridge
      .list(basePath)
      .filter((entry) => !existsSync(entry.path))
      .map((entry) => ({ path: entry.path, branch: entry.branch }));

  if (staleRegistrations().length === 0) return;

  bridge.prune(basePath);

  const blocking = staleRegistrations().find((entry) =>
    entry.branch === branch ||
    normalizePathForComparison(entry.path) === normalizePathForComparison(wtPath) ||
    (entry.branch === "" && isInsideWorktreesDir(basePath, entry.path, "read")),
  );
  if (!blocking) return; // the retry prune cleared everything that could block this add

  const unlockFirst = `git worktree unlock ${blocking.path}`;
  const clearRegistration = `git worktree prune (or git worktree remove --force ${blocking.path})`;
  logError(
    "worktree",
    `Worktree creation blocked for ${name}: stale git worktree registration at ${blocking.path} survived a prune retry. ` +
      `Remediation: ${unlockFirst}, then ${clearRegistration}, then re-enter the milestone.`,
    { worktree: name, branch, path: blocking.path },
  );
  throw new GSDError(
    GSD_LOCK_HELD,
    `Branch "${branch}" is still claimed by a stale worktree registration at "${blocking.path}" ` +
      `(directory missing; prune did not clear it — the entry may be locked). ` +
      `Fix: ${unlockFirst}, then ${clearRegistration}, then re-enter the milestone.`,
  );
}

/** True when err is the fail-loud stale-registration error from verifyBranchFreeForWorktreeAdd (#2317). */
export function isStaleWorktreeRegistrationError(err: unknown): boolean {
  return err instanceof GSDError
    && err.code === GSD_LOCK_HELD
    && err.message.includes("stale worktree registration");
}

/** Opt-in allowlist file listing repo-relative paths copied into new worktrees (#2386). */
const WORKTREE_FILES_ALLOWLIST = join(".gsd", "worktree-files.json");

export interface WorktreeFileCopyOutcome {
  copied: string[];
  skipped: { path: string; reason: string }[];
}

/**
 * Read the opt-in `.gsd/worktree-files.json` allowlist (#2386): an array of
 * repo-relative paths copied from the main checkout into each new worktree.
 * Returns null when the file is absent (no behavior change), [] when present
 * but empty or invalid (invalid shape is warned, never fatal).
 */
export function readWorktreeFilesAllowlist(basePath: string): string[] | null {
  const configPath = join(basePath, WORKTREE_FILES_ALLOWLIST);
  if (!existsSync(configPath)) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(configPath, "utf-8"));
  } catch (err) {
    logWarning(
      "worktree",
      `.gsd/worktree-files.json is not valid JSON; ignoring allowlist: ${(err as Error).message}`,
      { file: WORKTREE_FILES_ALLOWLIST },
    );
    return [];
  }
  if (parsed === null || !Array.isArray(parsed) || parsed.some((entry) => typeof entry !== "string")) {
    logWarning(
      "worktree",
      ".gsd/worktree-files.json must be an array of repo-relative path strings; ignoring allowlist",
      { file: WORKTREE_FILES_ALLOWLIST },
    );
    return [];
  }
  return parsed as string[];
}

/**
 * Copy allowlisted files from the main checkout into a freshly created
 * worktree (#2386). `git worktree add` only populates tracked files, so
 * gitignored-but-required config never reaches the worktree; the repo owner
 * opts in per path via .gsd/worktree-files.json. GSD never provisions secrets
 * on its own — nothing is hardcoded here. Paths must be repo-relative and
 * stay inside the repository (source and destination are both contained);
 * symlinked sources are skipped (use the post-create hook for symlink
 * fan-out). Missing sources and copy failures are warned and skipped — a
 * bad entry never fails worktree creation and never aborts later entries.
 */
export function copyWorktreeFilesIntoWorktree(basePath: string, wtPath: string, allowlist: string[]): WorktreeFileCopyOutcome {
  const outcome: WorktreeFileCopyOutcome = { copied: [], skipped: [] };
  const resolvedBase = resolve(basePath);
  const resolvedWt = resolve(wtPath);

  for (const rawEntry of allowlist) {
    const rel = rawEntry.trim();
    if (!rel) continue;

    if (isAbsolute(rel)) {
      outcome.skipped.push({ path: rel, reason: "absolute path" });
      logWarning("worktree", ".gsd/worktree-files.json entry is absolute; must be repo-relative; skipped", { file: rel });
      continue;
    }

    const source = resolve(resolvedBase, rel);
    const sourceInsideRepo = source !== resolvedBase && source.startsWith(resolvedBase + sep);
    const dest = join(resolvedWt, rel);
    const destInsideWorktree = dest.startsWith(resolvedWt + sep);
    if (!sourceInsideRepo || !destInsideWorktree) {
      outcome.skipped.push({ path: rel, reason: "outside repository" });
      logWarning("worktree", ".gsd/worktree-files.json entry resolves outside the repository; skipped", { file: rel });
      continue;
    }

    let sourceStat;
    try {
      sourceStat = lstatSync(source);
    } catch {
      outcome.skipped.push({ path: rel, reason: "source missing" });
      logWarning("worktree", ".gsd/worktree-files.json source missing; skipped", { file: rel });
      continue;
    }
    if (sourceStat.isSymbolicLink()) {
      outcome.skipped.push({ path: rel, reason: "symlinked source" });
      logWarning("worktree", ".gsd/worktree-files.json source is a symlink; skipped", { file: rel });
      continue;
    }
    if (!sourceStat.isFile()) {
      outcome.skipped.push({ path: rel, reason: "source missing" });
      logWarning("worktree", ".gsd/worktree-files.json source missing; skipped", { file: rel });
      continue;
    }

    try {
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(source, dest);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      outcome.skipped.push({ path: rel, reason: `copy failed: ${msg}` });
      logWarning("worktree", `.gsd/worktree-files.json copy failed; skipped: ${msg}`, { file: rel });
      continue;
    }
    outcome.copied.push(rel);
    logWarning("worktree", "copied allowlisted file into new worktree", { file: rel, worktree: wtPath });
  }

  return outcome;
}

/**
 * Create a new git worktree under .gsd/worktrees/<name>/ with branch worktree/<name>.
 * The branch is created from the current HEAD of the main branch.
 *
 * @param opts.branch — override the default `worktree/<name>` branch name
 */
export function createWorktree(basePath: string, name: string, opts: { branch?: string; startPoint?: string; reuseExistingBranch?: boolean } = {}): WorktreeInfo {
  basePath = normalizeBasePathForWorktreeOps(basePath);
  assertWorktreeCreatable(basePath, name);

  const existingPath = worktreePath(basePath, name);
  const branch = opts.branch ?? worktreeBranchName(name);

  // Checked before the clean-up, so that a refusal leaves every folder as it is.
  assertGitOperand(branch, "branch");
  const startPoint = opts.startPoint ?? nativeDetectMainBranch(basePath);
  if (!startPoint) throw new GSDError(GSD_GIT_ERROR, "Repository has no commits yet (unborn branch). Make an initial commit before creating worktrees.");
  // A commit is its own ancestor; anything else is no start point. A reused branch needs none.
  if (!(opts.reuseExistingBranch && nativeBranchExists(basePath, branch)) && !nativeIsAncestor(basePath, startPoint, startPoint)) throw new GSDError(GSD_GIT_ERROR, `"${startPoint}" cannot be used as a start point. Nothing was changed.`);

  if (existsSync(existingPath)) {
    // A valid git worktree is registered in `git worktree list` and has a .git
    // *file* with a gitdir: pointer. Leftover directories (no .git, a standalone
    // .git directory from accidental `git init`, or an orphan pointer) block
    // creation unless removed.
    if (isRegisteredGitWorktreeAtPath(basePath, existingPath)) {
      throw new GSDError(GSD_STALE_STATE, `Worktree "${name}" already exists at ${existingPath}`);
    }
    removeStaleWorktreeDirectory(existingPath, name);
  }

  // New worktrees always land in the canonical container, even when a stale
  // legacy directory was just cleaned up.
  const wtDir = worktreesDir(basePath);
  const wtPath = join(wtDir, name);
  mkdirSync(wtDir, { recursive: true });

  // When existingPath resolved to a legacy location, the canonical target may
  // still hold a stale directory from a prior aborted creation (no .git marker).
  // Remove it so git worktree add does not fail with "path already exists".
  if (existingPath !== wtPath && existsSync(wtPath) && !isRegisteredGitWorktreeAtPath(basePath, wtPath)) {
    removeStaleWorktreeDirectory(wtPath, name);
  }

  // Prune any stale worktree entries from a previous removal
  nativeWorktreePrune(basePath);

  // #2317 — the prune above is not guaranteed to clear git's worktree admin
  // metadata. Verify the branch/path is actually free before the add so a
  // lingering registration fails loudly here instead of the add failing and
  // the session silently degrading to project-root.
  verifyBranchFreeForWorktreeAdd(basePath, name, branch, wtPath);

  // Check if the branch already exists (leftover from a previous worktree)
  const branchAlreadyExists = nativeBranchExists(basePath, branch);

  if (branchAlreadyExists) {
    // Check if the branch is actively used by an existing worktree.
    const worktreeEntries = nativeWorktreeList(basePath);
    const branchInUse = worktreeEntries.some(entry => entry.branch === branch);

    if (branchInUse) {
      throw new GSDError(
        GSD_LOCK_HELD,
        `Branch "${branch}" is already in use by another worktree. ` +
        `Remove the existing worktree first with /worktree remove ${name}.`,
      );
    }

    if (opts.reuseExistingBranch) {
      // Attach worktree to the existing branch as-is (preserving commits).
      // Used when resuming auto-mode: the milestone branch has valid work
      // from prior sessions that must not be reset.
      nativeWorktreeAdd(basePath, wtPath, branch);
    } else {
      // Ancestry guard: refuse to force-reset a branch that has commits not
      // reachable from startPoint. A crash-then-resume cycle that didn't
      // write the resume file would silently orphan prior-session commits
      // (recoverable from reflog for 90d, then gone — branch is also
      // deleted at teardown). (Issue #4980 HIGH-3)
      const branchIsAncestor = nativeIsAncestor(basePath, branch, startPoint);
      if (!branchIsAncestor) {
        throw new GSDError(
          GSD_GIT_ERROR,
          `Branch "${branch}" already exists with commits not reachable from "${startPoint}". ` +
          `Refusing to force-reset — would orphan prior work. ` +
          `If you intend to keep those commits, retry with reuseExistingBranch=true. ` +
          `If you intend to discard, run \`git branch -D ${branch}\` manually first.`,
        );
      }
      // Reset the stale branch to the start point, then attach worktree to it
      nativeBranchForceReset(basePath, branch, startPoint);
      try {
        nativeWorktreeAdd(basePath, wtPath, branch);
      } catch (error) {
        // If add fails after reset, the branch now exists without a worktree.
        // Clean it up so we do not accumulate orphan branches.
        deleteBranchIfPresent(basePath, branch, "nativeBranchDelete failed after worktree add failure");
        throw error;
      }
    }
  } else {
    nativeWorktreeAdd(basePath, wtPath, branch, true, startPoint);
  }

  // #2386 — copy the opt-in .gsd/worktree-files.json allowlist from the main
  // checkout into the fresh worktree. Absent/empty allowlist → no behavior
  // change; copy problems are warned, never fatal to creation.
  const allowlist = readWorktreeFilesAllowlist(basePath);
  if (allowlist && allowlist.length > 0) {
    copyWorktreeFilesIntoWorktree(basePath, wtPath, allowlist);
  }

  return {
    name,
    path: wtPath,
    branch,
    exists: true,
  };
}

/**
 * List all GSD-managed worktrees.
 * Uses native worktree list and filters to those under a GSD worktrees
 * container (canonical .gsd-worktrees/ or legacy .gsd/worktrees/).
 */
export function listWorktrees(basePath: string): WorktreeInfo[] {
  basePath = normalizeBasePathForWorktreeOps(basePath);

  const baseVariants = [resolve(basePath)];
  if (existsSync(basePath)) {
    baseVariants.push(realpathSync(basePath));
  }
  const seenRoots = new Set<string>();
  const worktreeRoots = baseVariants
    .flatMap(baseVariant => worktreesDirs(baseVariant))
    .map(path => ({ normalized: normalizePathForComparison(path) }))
    .filter(root => {
      if (seenRoots.has(root.normalized)) return false;
      seenRoots.add(root.normalized);
      return true;
    });

  const entries = nativeWorktreeList(basePath);

  const worktrees: WorktreeInfo[] = [];

  for (const entry of entries) {
    if (entry.isBare) continue;

    const entryPath = entry.path;
    const branch = entry.branch;

    if (!branch) continue;

    const branchWorktreeName = branch.startsWith("worktree/")
      ? branch.slice("worktree/".length)
      : branch.startsWith("milestone/")
        ? branch.slice("milestone/".length)
        : null;

    const entryVariants = [resolve(entryPath)];
    if (existsSync(entryPath)) {
      entryVariants.push(realpathSync(entryPath));
    }
    const normalizedEntryVariants = [...new Set(entryVariants.map(normalizePathForComparison))];
    // The comparison form is lower-cased on Windows. The name is read from
    // the path as git registered it, so `M007` is not listed as `m007`.
    const registeredLeaf = entryVariants[0].replaceAll("\\", "/").replace(/\/+$/, "").split("/").pop() ?? "";
    const matchedRoot = worktreeRoots.find(root =>
      normalizedEntryVariants.some(entryVariant => entryVariant.startsWith(`${root.normalized}/`)),
    );
    const normalizedBranchLeaf = branchWorktreeName ? normalizePathForComparison(branchWorktreeName) : null;
    const matchesBranchLeaf = normalizedBranchLeaf
      ? normalizedEntryVariants.some(entryVariant => entryVariant.split("/").pop() === normalizedBranchLeaf)
      : false;

    // Only include worktrees under .gsd/worktrees/
    if (!matchedRoot && !matchesBranchLeaf) continue;

    const matchedEntryPath = normalizedEntryVariants.find(entryVariant =>
      matchedRoot ? entryVariant.startsWith(`${matchedRoot.normalized}/`) : false,
    );
    let name = matchedRoot ? matchedEntryPath?.slice(matchedRoot.normalized.length + 1) ?? "" : "";

    // Git on Windows can report a path form that does not map cleanly back to the
    // repo root even when the branch naming is still authoritative.
    if ((!name || name.includes("/")) && branchWorktreeName && matchesBranchLeaf) {
      name = branchWorktreeName;
    }

    if (!name || name.includes("/")) continue;
    if (normalizePathForComparison(registeredLeaf) === name) name = registeredLeaf;

    const resolvedEntryPath = existsSync(entryPath) ? realpathSync(entryPath) : resolve(entryPath);

    worktrees.push({
      name,
      path: resolvedEntryPath,
      branch,
      exists: existsSync(resolvedEntryPath),
    });
  }

  const registeredBranches = new Set(
    entries
      .filter(entry => !entry.isBare && !!entry.branch)
      .map(entry => entry.branch as string),
  );
  const orphanMilestoneBranches = nativeBranchList(basePath, "milestone/*")
    .filter(branch => !registeredBranches.has(branch));

  for (const branch of orphanMilestoneBranches) {
    const name = branch.slice("milestone/".length);
    if (!name || name.includes("/")) continue;
    worktrees.push({
      name,
      path: worktreePath(basePath, name),
      branch,
      exists: false,
      orphan: true,
    });
  }

  return worktrees;
}

// ─── Nested .git Detection (#2616) ──────────────────────────────────────
//
// Scaffolding tools (create-next-app, cargo init, etc.) create nested .git
// directories inside worktrees. Git records these as gitlinks (mode 160000)
// without a .gitmodules entry — so worktree cleanup destroys the only copy
// of their object database, causing permanent silent data loss.

/** Directories to skip when scanning for nested .git dirs. */
const NESTED_GIT_SKIP_DIRS = new Set([
  ".git", ".gsd", ".bg-shell", "node_modules", ".next", ".nuxt", "dist", "build",
  "__pycache__", ".tox", ".venv", "venv", "target", "vendor",
]);

/**
 * Recursively find nested .git directories inside a worktree root.
 * Returns paths to directories that contain their own .git (directory, not file).
 * Skips node_modules, .gsd, and other non-project directories for performance.
 *
 * A nested .git *directory* (not a .git file — which is a legitimate worktree
 * pointer) indicates a scaffolded repo that will become an orphaned gitlink.
 */
export function findNestedGitDirs(rootPath: string): string[] {
  const results: string[] = [];

  function walk(dir: string, depth: number): void {
    // Cap recursion depth to avoid runaway scanning
    if (depth > 10) return;

    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch (e) {
      logWarning("worktree", `readdirSync failed: ${(e as Error).message}`);
      return;
    }

    for (const entry of entries) {
      if (NESTED_GIT_SKIP_DIRS.has(entry)) continue;

      const fullPath = join(dir, entry);

      // Only follow real directories, not symlinks
      let stat;
      try {
        stat = lstatSync(fullPath);
      } catch (e) {
        logWarning("worktree", `lstatSync failed for ${fullPath}: ${(e as Error).message}`);
        continue;
      }
      if (!stat.isDirectory()) continue;

      // Check if this directory contains a .git *directory* (not a .git file).
      // A .git file is a worktree pointer and is legitimate.
      // A .git directory is a standalone repo created by scaffolding.
      const innerGit = join(fullPath, ".git");
      if (!existsSync(innerGit)) {
        walk(fullPath, depth + 1);
        continue;
      }
      try {
        const innerStat = lstatSync(innerGit);
        if (innerStat.isDirectory()) {
          results.push(fullPath);
          // Don't recurse into the nested repo — we found what we need
          continue;
        }
      } catch (e) {
        logWarning("worktree", `.git check failed for ${fullPath}: ${(e as Error).message}`);
      }

      walk(fullPath, depth + 1);
    }
  }

  walk(rootPath, 0);
  return results;
}

export interface RemoveWorktreeOptions {
  deleteBranch?: boolean;
  force?: boolean;
  branch?: string;
}

/**
 * Outcome of a worktree removal.
 *   - `removed`: git no longer tracks the worktree and its directory is gone.
 *   - `preserved`: the worktree holds uncommitted work that could not be
 *     quarantined, so nothing was removed.
 *   - `partial`: the directory is still on disk after every removal attempt.
 *     Windows refuses to delete a directory that is the working directory of
 *     a running process or holds an open file. `cleanupCommand` is absent
 *     when the name leads to a folder that is not this worktree, where nothing
 *     is deleted (#2365).
 */
export type WorktreeRemovalResult =
  | { status: "removed"; path: string }
  | { status: "preserved"; path: string }
  | { status: "partial"; path: string; cleanupCommand?: string };

/** Shell command that deletes a leftover worktree directory on this platform. */
export function worktreeManualCleanupCommand(
  dirPath: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform === "win32") {
    return `Remove-Item -Recurse -Force -LiteralPath '${dirPath.replaceAll("'", "''")}'`;
  }
  return `rm -rf "${dirPath}"`;
}

function defaultRemoveDirectoryTree(dirPath: string): void {
  rmSync(dirPath, { recursive: true, force: true });
}

let removeDirectoryTree = defaultRemoveDirectoryTree;

/** Test-only seam for a directory the operating system refuses to delete. */
export function _setRemoveDirectoryTreeForTests(override: ((dirPath: string) => void) | null): void {
  removeDirectoryTree = override ?? defaultRemoveDirectoryTree;
}

/**
 * Remove a worktree and optionally delete its branch.
 * If the process is currently inside the worktree, chdir out first.
 *
 * Returns false only when the worktree was kept to preserve uncommitted work.
 * A true result does not say the directory is gone: use
 * `removeWorktreeDetailed` to tell a full removal from a partial one.
 */
export function removeWorktree(
  basePath: string,
  name: string,
  opts: RemoveWorktreeOptions = {},
): boolean {
  return removeWorktreeDetailed(basePath, name, opts).status !== "preserved";
}

/**
 * Remove a worktree and optionally delete its branch, and report whether the
 * directory is really gone.
 */
export function removeWorktreeDetailed(
  basePath: string,
  name: string,
  opts: RemoveWorktreeOptions = {},
): WorktreeRemovalResult {
  basePath = normalizeBasePathForWorktreeOps(basePath);
  if (!isSafePathSegment(name)) {
    throw new GSDError(GSD_PARSE_ERROR, `Invalid worktree name "${name}". Nothing was removed.`);
  }

  let wtPath = worktreePath(basePath, name);
  const branch = opts.branch ?? worktreeBranchName(name);
  const { deleteBranch = true, force = true } = opts;
  let deleteBranchAfterRemoval = deleteBranch;

  // Resolve the ACTUAL worktree path from git's worktree list.
  // The computed path may differ when .gsd/ is (or was) a symlink to an
  // external state directory — git resolves symlinks at worktree creation
  // time, so its registered path points to the resolved external location.
  // If a real .gsd/ directory later shadows the symlink, the computed path
  // diverges from git's record.
  // The branch can also be checked out in a worktree elsewhere (#2365): that one
  // is never removed here.
  const containers = allWorktreesDirs(basePath);
  let branchPath: string | undefined;
  try {
    branchPath = nativeWorktreeList(basePath).find(e => e.branch === branch)?.path;
    if (branchPath && isWorktreeFolder(containers, name, branchPath)) {
      wtPath = branchPath;
    } else if (branchPath && isWorktreeFolder(stateWorktreesDirs(basePath), name, branchPath) && hasMatchingWorktreeRecord(basePath, branchPath)) {
      // Without force, so that git keeps it when it holds uncommitted work.
      try { nativeWorktreeRemove(basePath, branchPath, false); } catch (e) { logWarning("worktree", `non-force worktree remove failed for ${branchPath}: ${e instanceof Error ? e.message : String(e)}`); }
    }
  } catch (e) { logWarning("worktree", `nativeWorktreeList parse failed: ${(e as Error).message}`); }

  const resolvedWtPath = existsSync(wtPath) ? canonicalPath(wtPath) : wtPath;

  // Double-check: the resolved path (after symlink resolution) must still be
  // this worktree — a symlink could point out or at another worktree.
  const resolvedPathSafe = isWorktreeFolder(containers, name, resolvedWtPath);

  // If we're inside the worktree, move out first — git can't remove an in-use directory
  let cwd: string;
  try {
    cwd = process.cwd();
  } catch {
    cwd = basePath;
  }
  if (isSamePath(cwd, resolvedWtPath) || isStrictlyBelow(resolvedWtPath, cwd)) {
    process.chdir(basePath);
  }

  if (resolvedPathSafe && !existsSync(wtPath)) {
    nativeWorktreePrune(basePath);
    if (branchPath && existsSync(branchPath)) {
      console.error(
        `[GSD] WARNING: Worktree "${name}" has no folder in this project, and its branch ${branch} is checked out at ${branchPath}\n` +
          `  Nothing was removed.`,
      );
      return { status: "partial", path: branchPath };
    }
    if (deleteBranchAfterRemoval) {
      deleteBranchIfPresent(basePath, branch, "nativeBranchDelete failed");
    }
    return { status: "removed", path: resolvedWtPath };
  }

  const verified = resolvedPathSafe && hasMatchingWorktreeRecord(basePath, resolvedWtPath);
  if (resolvedPathSafe && !verified && !canFinishWorktreeRemoval(resolvedWtPath)) {
    // Move the entire folder. Even .git and quarantine metadata may belong to the user.
    const saved = uniqueQuarantinePath(basePath, name);
    try {
      mkdirSync(dirname(saved), { recursive: true });
      renameSync(resolvedWtPath, saved);
    } catch (err) {
      logError("worktree", new KeptWorktreeFolderError(resolvedWtPath, `quarantine failed (${(err as NodeJS.ErrnoException).code ?? "I/O error"}). Please close programs that use it`).message);
      return { status: "preserved", path: resolvedWtPath };
    }
    logError("worktree", `Kept worktree folder ${resolvedWtPath} at ${saved}: Git cannot confirm this worktree. Do not run Git in the kept folder.`);
    nativeWorktreePrune(basePath);
    return { status: "removed", path: resolvedWtPath };
  }

  // Submodule safety (#2337): detect submodules with uncommitted changes
  // before force-removing the worktree. Force removal destroys all uncommitted
  // state, which is especially destructive for submodule directories.
  let hasSubmoduleChanges = false;
  const gitmodulesPath = join(resolvedWtPath, ".gitmodules");
  if (resolvedPathSafe && existsSync(gitmodulesPath)) {
    try {
      const submoduleStatus = execFileSync(
        "git", ["submodule", "status"], 
        { cwd: resolvedWtPath, env: userCommandEnv(), stdio: ["ignore", "pipe", "pipe"], encoding: "utf-8" },
      ).trim();
      // Lines starting with '+' indicate uncommitted submodule changes
      hasSubmoduleChanges = submoduleStatus.split("\n").some(
        (line: string) => line.startsWith("+") || line.startsWith("-"),
      );
      if (hasSubmoduleChanges) {
        // Save submodule changes to a labeled rescue branch instead of the
        // shared stash list. Stash is per-repo (not per-worktree), so an
        // entry created here would appear in the user's main-tree stash
        // list and reference paths that disappear after worktree removal.
        // A branch persists in the shared .git refs after worktree removal
        // and is discoverable via `git branch --list 'gsd/submodule-rescue/*'`.
        // (Issue #4980 HIGH-11)
        const rescueBranch = `gsd/submodule-rescue/${name}-${Date.now()}`;
        try {
          execFileSync(
            "git", ["add", "-A"],
            { cwd: resolvedWtPath, env: userCommandEnv(), stdio: ["ignore", "pipe", "pipe"], encoding: "utf-8" },
          );
          execFileSync(
            "git", ["commit", "-m", `gsd: rescue submodule changes from worktree ${name}`, "--allow-empty"],
            { cwd: resolvedWtPath, stdio: ["ignore", "pipe", "pipe"], encoding: "utf-8", env: userCommandEnv() },
          );
          execFileSync(
            "git", ["branch", rescueBranch, "HEAD"],
            { cwd: resolvedWtPath, env: userCommandEnv(), stdio: ["ignore", "pipe", "pipe"], encoding: "utf-8" },
          );
          logWarning(
            "reconcile",
            `Saved uncommitted submodule changes to rescue branch ${rescueBranch}`,
            { worktree: name, path: resolvedWtPath, rescueBranch },
          );
        } catch (err) {
          logWarning(
            "reconcile",
            `Submodule rescue branch creation failed — changes may be lost during force removal: ${err instanceof Error ? err.message : String(err)}`,
            { worktree: name, path: resolvedWtPath },
          );
        }
      }
    } catch (e) {
      logWarning("worktree", `submodule status check failed: ${(e as Error).message}`);
    }
  }

  // Nested .git safety (#2616): detect nested .git directories created by
  // scaffolding tools (create-next-app, cargo init, etc.). These produce
  // gitlink entries (mode 160000) without .gitmodules — cleanup would destroy
  // the only copy of the nested object database, causing permanent data loss.
  // Fix: remove the nested .git dirs so git tracks the files as regular content.
  const nestedGitDirs = resolvedPathSafe ? findNestedGitDirs(resolvedWtPath) : [];
  if (nestedGitDirs.length > 0) {
    for (const nestedDir of nestedGitDirs) {
      const nestedGitPath = join(nestedDir, ".git");
      try {
        rmSync(nestedGitPath, { recursive: true, force: true });
        logWarning("reconcile",
          `Removed nested .git directory from scaffolded project to prevent data loss`,
          { worktree: name, nestedRepo: nestedDir },
        );
      } catch {
        logWarning("reconcile",
          `Failed to remove nested .git directory — files may be lost as orphaned gitlink`,
          { worktree: name, nestedRepo: nestedDir },
        );
      }
    }
  }

  // After rescue, quarantine remaining changes in a verified checkout (#2365).
  if (force && verified) {
    const dirtyState = inspectUncommittedWorktreeState(resolvedWtPath);
    if (dirtyState.dirty) {
      const quarantinePath = quarantineDirtyWorktree(
        basePath,
        name,
        branch,
        resolvedWtPath,
        dirtyState.status,
      );
      if (!quarantinePath) {
        return { status: "preserved", path: resolvedWtPath };
      }

      deleteBranchAfterRemoval = false;
      if (!existsSync(resolvedWtPath)) {
        nativeWorktreePrune(basePath);
        return { status: "removed", path: resolvedWtPath };
      }
    } else pendingRemoval = cleanSnapshot(resolvedWtPath);
  }

  // Remove worktree — only use force/rmSync when the path is safely contained
  if (resolvedPathSafe) {
    // Remove worktree: try non-force first when submodules have changes,
    // falling back to force only after submodule state has been preserved.
    const useForce = hasSubmoduleChanges ? false : force;
    try { nativeWorktreeRemove(basePath, resolvedWtPath, useForce); } catch (e) { logWarning("worktree", `nativeWorktreeRemove failed: ${(e as Error).message}`); }

    // If the directory is still there (e.g. locked), try harder with force
    if (existsSync(resolvedWtPath)) {
      try { nativeWorktreeRemove(basePath, resolvedWtPath, true); } catch (e) { logWarning("worktree", `nativeWorktreeRemove (force) failed: ${(e as Error).message}`); }
    }

    // (#2821) If the worktree directory STILL exists after both native removal
    // attempts (e.g. untracked files like ASSESSMENT/UAT-RESULT prevent git
    // worktree remove), force-remove the git internal worktree metadata first,
    // then remove the filesystem directory. Without this, the .git/worktrees/<name>
    // lock prevents rmSync from cleaning up, and the orphaned worktree directory
    // causes every subsequent `/gsd auto` to re-enter the stale worktree.
    if (existsSync(resolvedWtPath)) {
      try {
        const wtInternalDir = ownGitWorktreeRecord(basePath, name, resolvedWtPath);
        if (wtInternalDir) {
          rmSync(wtInternalDir, { recursive: true, force: true });
        }
        removeDirectoryTree(resolvedWtPath);
        if (wtPath !== resolvedWtPath && existsSync(wtPath)) {
          removeDirectoryTree(wtPath);
        }
      } catch (e) {
        logWarning(
          "reconcile",
          `Worktree directory could not be removed after git internal cleanup: ${resolvedWtPath} ` +
            `(${e instanceof Error ? e.message : String(e)}). ` +
            `Manual cleanup: ${worktreeManualCleanupCommand(resolvedWtPath)}`,
          { worktree: name },
        );
      }
    }
  } else {
    // The path leads to a folder that is not this worktree — leave it alone.
    console.error(
      `[GSD] WARNING: Worktree "${name}" resolves to another folder: ${resolvedWtPath}\n` +
        `  Nothing was removed.`,
    );
    return { status: "partial", path: resolvedWtPath };
  }

  // Prune stale entries so git knows the worktree is gone
  nativeWorktreePrune(basePath);

  const leftoverPath = [resolvedWtPath, wtPath].find((candidate) => existsSync(candidate));
  if (leftoverPath) {
    return {
      status: "partial",
      path: leftoverPath,
      cleanupCommand: worktreeManualCleanupCommand(leftoverPath),
    };
  }
  pendingRemoval = undefined;
  if (deleteBranchAfterRemoval) deleteBranchIfPresent(basePath, branch, "final branch delete failed");
  return { status: "removed", path: resolvedWtPath };
}

/**
 * Paths to skip in all worktree diffs (internal/runtime artifacts).
 *
 * NOTE: These arrays must stay synchronized with GSD_RUNTIME_PATTERNS in gitignore.ts.
 * That file is the canonical source of truth for runtime ignore patterns.
 * This module uses a split representation (paths/exact/prefixes) for efficient matching.
 */
const SKIP_PATHS = [
  ".gsd-worktrees/",
  ".gsd/worktrees/",
  ".gsd/runtime/",
  ".gsd/activity/",
  ".gsd/audit/",
  ".gsd/forensics/",
  ".gsd/parallel/",
  ".gsd/journal/",
  ".gsd/exec/",
  ".gsd/safety/",
  ".gsd/graphs/",
  ".gsd/migration/projection-mutations/",
  ".gsd/migration/quarantined-control-publications/",
  ".gsd/migration/native-projection-evidence/",
];
const SKIP_EXACT = [
  ".gsd/STATE.md",
  ".gsd/auto.lock",
  ".gsd/metrics.json",
  ".gsd/state-manifest.json",
  ".gsd/state.json",
  ".gsd/doctor-history.jsonl",
  ".gsd/event-log.jsonl",
  ".gsd/notifications.jsonl",
  ".gsd/notifications.lock",
  ".gsd/hook-state.json",
  ".gsd/audit-log.jsonl",
  ".gsd/lifecycle-shadow-observation-loss.jsonl",
  ".gsd/git-action-failures.log",
  ".gsd/migration/managed-outputs.json",
  ".gsd/migration/unbound-projection-evidence.json",
];
/** File prefixes to skip (for wildcard patterns like completed-units*.json, gsd.db*). */
const SKIP_PREFIXES = [
  ".gsd/completed-units",
  ".gsd/gsd.db",
  ".gsd/notifications.jsonl.tmp.",
];

function shouldSkipPath(filePath: string): boolean {
  if (SKIP_PATHS.some(p => filePath.startsWith(p))) return true;
  if (SKIP_EXACT.includes(filePath)) return true;
  if (SKIP_PREFIXES.some(p => filePath.startsWith(p))) return true;
  return false;
}

function parseDiffNameStatus(entries: { status: string; path: string }[]): WorktreeDiffSummary {
  const added: string[] = [];
  const modified: string[] = [];
  const removed: string[] = [];

  for (const { status, path } of entries) {
    if (shouldSkipPath(path)) continue;

    switch (status) {
      case "A": added.push(path); break;
      case "M": modified.push(path); break;
      case "D": removed.push(path); break;
      default:
        // Renames, copies — treat as modified
        if (status?.startsWith("R") || status?.startsWith("C")) {
          modified.push(path);
        }
    }
  }

  return { added, modified, removed };
}

/**
 * Diff the .gsd/ directory between the worktree branch and main branch.
 * Returns a summary of added, modified, and removed GSD artifacts.
 */
export function diffWorktreeGSD(basePath: string, name: string, mainBranchOverride?: string): WorktreeDiffSummary {
  basePath = normalizeBasePathForWorktreeOps(basePath);

  const branch = worktreeBranchName(name);
  const mainBranch = mainBranchOverride ?? nativeDetectMainBranch(basePath);

  const entries = nativeDiffNameStatus(basePath, mainBranch, branch, ".gsd/", true);

  return parseDiffNameStatus(entries);
}

/**
 * Diff ALL files between the worktree branch and main branch.
 * Uses direct diff (no merge-base) to show what will actually change
 * on main when the merge is applied. If both branches have identical
 * content, this correctly returns an empty diff.
 */
export function diffWorktreeAll(
  basePath: string,
  name: string,
  branchOverride?: string,
  mainBranchOverride?: string,
): WorktreeDiffSummary {
  basePath = normalizeBasePathForWorktreeOps(basePath);

  const branch = branchOverride ?? worktreeBranchName(name);
  const mainBranch = mainBranchOverride ?? nativeDetectMainBranch(basePath);

  const entries = nativeDiffNameStatus(basePath, mainBranch, branch);

  return parseDiffNameStatus(entries);
}

/**
 * Get per-file line addition/deletion stats for what will change on main.
 * Uses direct diff (not merge-base) so the preview matches the actual merge outcome.
 */
export function diffWorktreeNumstat(
  basePath: string,
  name: string,
  branchOverride?: string,
  mainBranchOverride?: string,
): FileLineStat[] {
  basePath = normalizeBasePathForWorktreeOps(basePath);

  const branch = branchOverride ?? worktreeBranchName(name);
  const mainBranch = mainBranchOverride ?? nativeDetectMainBranch(basePath);

  const rawStats = nativeDiffNumstat(basePath, mainBranch, branch);

  const stats: FileLineStat[] = [];
  for (const entry of rawStats) {
    if (shouldSkipPath(entry.path)) continue;
    stats.push({ file: entry.path, added: entry.added, removed: entry.removed });
  }
  return stats;
}

/**
 * Get the full diff content for non-.gsd/ files between the worktree branch and main.
 * Returns the raw unified diff for LLM consumption.
 */
export function getWorktreeCodeDiff(basePath: string, name: string, mainBranchOverride?: string): string {
  basePath = normalizeBasePathForWorktreeOps(basePath);

  const branch = worktreeBranchName(name);
  const mainBranch = mainBranchOverride ?? nativeDetectMainBranch(basePath);

  return nativeDiffContent(basePath, mainBranch, branch, undefined, ".gsd/", true);
}

/**
 * Get commit log for the worktree branch since it diverged from main.
 */
export function getWorktreeLog(basePath: string, name: string, mainBranchOverride?: string): string {
  basePath = normalizeBasePathForWorktreeOps(basePath);

  const branch = worktreeBranchName(name);
  const mainBranch = mainBranchOverride ?? nativeDetectMainBranch(basePath);

  const entries = nativeLogOneline(basePath, mainBranch, branch);

  return entries.map(e => `${e.sha} ${e.message}`).join("\n");
}

// The displayed diff filters paths such as .gsd/STATE.md. Never use it alone to authorize removal.
function isWorktreeMerged(basePath: string, branch: string, mainBranch: string): boolean {
  const source = `refs/heads/${branch}`;
  const target = `refs/heads/${mainBranch}`;
  if (nativeIsAncestor(basePath, source, target)) return true;
  const [from, to] = execFileSync("git", ["rev-parse", `${source}^{tree}`, `${target}^{tree}`], {
    cwd: basePath, env: GIT_NO_PROMPT_ENV, encoding: "utf8", stdio: "pipe",
  }).trim().split(/\r?\n/);
  return !!from && from === to;
}

interface WorktreeMergeCheck {
  empty: boolean;
  error?: string;
}

/** Check the main index before either command auto-commits work in the source. */
export function checkWorktreeMerge(
  basePath: string,
  status: { branch: string; filesChanged: number; uncommitted: boolean },
  mainBranch: string,
): WorktreeMergeCheck {
  const staged = execFileSync("git", ["diff", "--cached", "--name-only", "--ignore-submodules=none", "--"], {
    cwd: basePath, env: GIT_NO_PROMPT_ENV, encoding: "utf8", stdio: "pipe",
  }).split(/\r?\n/).filter(Boolean);
  if (!status.uncommitted && (status.filesChanged === 0 || staged.length > 0)) {
    try {
      if (isWorktreeMerged(basePath, status.branch, mainBranch)) return { empty: true };
    } catch (error) {
      if (nativeBranchExists(basePath, mainBranch)) throw error;
      return {
        empty: false,
        error: `There is no local ${mainBranch} branch. Create it from origin/${mainBranch} and check it out, then run the same command again.`,
      };
    }
  }
  if (staged.length) {
    return {
      empty: false,
      error: `Staged or unmerged files in the main checkout: ${staged.slice(0, 5).join(", ")}. Commit or unstage them, then run the same command again.`,
    };
  }
  return { empty: false };
}

/**
 * Merge the worktree branch into main using squash merge.
 * Must be called from the main working tree (not the worktree itself).
 * Returns the merge commit message.
 */
export function mergeWorktreeToMain(
  basePath: string,
  name: string,
  commitMessage: string,
  branchOverride?: string,
  mainBranchOverride?: string,
  check?: WorktreeMergeCheck,
): string {
  basePath = normalizeBasePathForWorktreeOps(basePath);

  const branch = branchOverride ?? worktreeBranchName(name);
  const mainBranch = mainBranchOverride ?? nativeDetectMainBranch(basePath);
  const current = nativeGetCurrentBranch(basePath);

  if (current !== mainBranch) {
    throw new GSDError(GSD_GIT_ERROR, `Must be on ${mainBranch} to merge. Currently on ${current}.`);
  }

  const result = nativeMergeSquash(basePath, branch);
  if (!result.success) {
    const dirtyWorkingTree = result.conflicts.includes("__dirty_working_tree__");
    if (!dirtyWorkingTree) {
      cleanupFailedSquashMergeState(basePath);
    }
    throw new GSDError(GSD_MERGE_CONFLICT, `Merge conflicts detected in: ${result.conflicts.join(", ")}`);
  }

  let commit: string | null;
  try {
    commit = nativeCommit(basePath, commitMessage);
  } catch (error) {
    // Only the two manual commands checked the index before starting this squash.
    if (!check || check.error || check.empty) throw error;
    const detail = error instanceof Error ? error.message : String(error);
    const hint = nativeHasStagedChanges(basePath)
      ? "\n\nThe merge result is still staged in the main checkout. Fix the cause. If a merged file needs a change, make and commit it in the worktree, not in the main checkout. Unstage any file there that is not part of the merge, run `git reset --merge` in the main checkout, then run the same command again."
      : "";
    throw new GSDError(GSD_STALE_STATE, detail + hint, { cause: error });
  }

  if (commit === null && !isWorktreeMerged(basePath, branch, mainBranch)) {
    throw new GSDError(GSD_STALE_STATE,
      `No squash commit was made. Kept worktree ${name} and branch ${branch}.\n\n` +
      `In the worktree, merge ${mainBranch} into ${branch}, check the result, then run the same command again.`,
    );
  }

  return commitMessage;
}
