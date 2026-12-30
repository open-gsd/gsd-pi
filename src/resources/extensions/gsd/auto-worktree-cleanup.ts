// gsd-pi — Auto-worktree cleanup helpers.
//
// Owns shared cleanup primitives used by teardown and merge cleanup paths:
// the worktree-local DB check, transient project-root state removal,
// git pathspec conversion for externally-rooted .gsd paths, and expected
// unlink error classification.

import { execFileSync } from "node:child_process";
import { existsSync, realpathSync, unlinkSync } from "node:fs";
import { isAbsolute, join, relative } from "node:path";

import { gsdRoot, normalizeRealPath } from "./paths.js";
import { milestoneMetaPath } from "./git-service.js";
import { isMilestoneFileId, isStrictlyBelow, nonPlainStatePath } from "./safe-path.js";
import { logWarning } from "./workflow-logger.js";
import { userCommandEnv } from "../../shared/windows-program-lookup.js";

function isSamePath(a: string, b: string): boolean {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
    logWarning("worktree", `isSamePath failed: ${(e as Error).message}`);
    return false;
  }
}

export function _isSamePath(a: string, b: string): boolean {
  return isSamePath(a, b);
}

/**
 * True when the worktree holds its own gsd.db, a file other than the project
 * database. Worktrees share the project database, so such a file comes from
 * an older release, a manual copy, or a git-tracked gsd.db.
 */
export function _hasWorktreeLocalDb(
  worktreeDbPath: string,
  mainDbPath: string,
  pathExists: (path: string) => boolean = existsSync,
  samePath: (a: string, b: string) => boolean = isSamePath,
): boolean {
  return pathExists(worktreeDbPath) && !samePath(worktreeDbPath, mainDbPath);
}

/**
 * The path where a worktree holds a gsd.db of its own, or null when the
 * worktree `.gsd` resolves outside the worktree directory. That layout is
 * shared external state: a gsd.db there is project state, not a worktree-local
 * file, also when the project `.gsd` no longer points at the same directory.
 */
export function worktreeOwnDbPath(worktreeRoot: string): string | null {
  const ownGsd = join(normalizeRealPath(worktreeRoot), ".gsd");
  return normalizeRealPath(ownGsd) === ownGsd ? join(ownGsd, "gsd.db") : null;
}

/**
 * The stop message for a worktree-local gsd.db. GSD never merges such a file
 * into the project database on its own: the operator imports it explicitly.
 */
export function worktreeLocalDbInstruction(worktreeDbPath: string, worktreeName: string): string {
  return `worktree-local database found at ${worktreeDbPath}. ` +
    `GSD does not merge it into the project database automatically. ` +
    `Run /worktree import-db ${worktreeName} to preview and import its rows, ` +
    `or delete the file when its rows are not needed.`;
}

export function _isExpectedWorktreeUnlinkError(
  code: string | undefined,
): boolean {
  return code === "ENOENT" || code === "EISDIR";
}

function gitPathspecForWorktreePath(
  basePath: string,
  targetPath: string,
): string | null {
  let base = basePath;
  let target = targetPath;
  try {
    base = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: basePath,
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf-8",
    }).trim() || basePath;
  } catch {
    /* keep original */
    void base;
  }
  try {
    base = realpathSync.native(base);
  } catch {
    /* keep original */
    void base;
  }
  try {
    target = realpathSync.native(targetPath);
  } catch {
    /* keep original */
    void target;
  }

  const rel = relative(base, target);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel)) return null;
  return rel.replaceAll("\\", "/");
}

export function _gitPathspecForWorktreePath(
  basePath: string,
  targetPath: string,
): string | null {
  return gitPathspecForWorktreePath(basePath, targetPath);
}

function untrackedFiles(basePath: string, ...paths: string[]): string[] {
  return execFileSync("git", ["ls-files", "-z", "--others", "--exclude-standard", "--", ...paths.map(p => (process.platform === "win32" ? ":(literal,icase)" : ":(literal)") + p)],
    { cwd: basePath, env: userCommandEnv(), maxBuffer: 32 << 20, encoding: "utf-8" }).split("\0").filter(f => f && !f.endsWith("/")).map(f => join(basePath, f));
}

export function assertMergeStateReady(project: string, id: string, worktree = process.cwd()): void {
  const paths = [".gsd/runtime/units"];
  if (isMilestoneFileId(id)) paths.push(`.gsd/milestones/${id}`, `.gsd/${id}-META.json`);
  for (const base of new Set([project, worktree])) {
    if (!existsSync(join(base, ".gsd"))) continue;
    for (const file of untrackedFiles(base, ...paths)) {
      const link = nonPlainStatePath(join(base, ".gsd"), file, "links");
      if (link) throw new Error(`Replace the link at "${link}" with a plain folder containing the files you want to keep, then try again.`);
    }
  }
}

export function clearProjectRootStateFiles(
  basePath: string,
  milestoneId: string,
): void {
  const gsdDir = gsdRoot(basePath);
  // auto.lock is not in this list: the session lock owns that file and
  // releases it. The remaining transient file ({MID}-META.json) is still
  // worth removing on teardown. STATE.md is a DB projection and is never
  // deleted here.
  const valid = isMilestoneFileId(milestoneId);
  if (!valid) logWarning("worktree", `Skipping cleanup for invalid milestone "${milestoneId}".`);
  const allowed = (path: string, root = gsdDir, kind: "file" | "directory" = "file"): boolean => {
    if (!nonPlainStatePath(gsdDir, path, kind) && isStrictlyBelow(root, path)) return true;
    logWarning("worktree", `Skipping cleanup of "${path}".`);
    return false;
  };
  const transientFiles = valid ? [
    // Integration-branch META now lives flat at .gsd/<MID>-META.json (ADR-045).
    milestoneMetaPath(basePath, milestoneId),
    // Legacy location — still cleaned for pre-migration trees.
    join(gsdDir, "milestones", milestoneId, `${milestoneId}-META.json`),
  ] : [];

  for (const file of transientFiles.filter(path => allowed(path))) {
    if (!allowed(file)) continue;
    try {
      unlinkSync(file);
    } catch (err) {
      // ENOENT is expected — file may not exist (#3597)
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        logWarning(
          "worktree",
          `file unlink failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  // Clean up legacy synced milestone directories and runtime/units.
  // Older versions copied these into the project root during execution.
  // If they remain as untracked files when we attempt
  // `git merge --squash`, git rejects the merge with "local changes would
  // be overwritten", causing silent data loss (#1738).
  const syncedDirs = [
    ...(valid ? [join(gsdDir, "milestones", milestoneId)] : []),
    join(gsdDir, "runtime", "units"),
  ];

  for (const dir of syncedDirs) {
    try {
      if (!allowed(dir, gsdDir, "directory") || !existsSync(dir)) continue;

      const pathspec = gitPathspecForWorktreePath(basePath, dir);
      if (!pathspec) continue;

      // Only remove files that are untracked by git — tracked files are
      // managed by the branch checkout and should not be deleted.
      for (const target of untrackedFiles(basePath, pathspec)) {
        if (transientFiles.some(meta => relative(meta, target) === "") || !allowed(target, dir)) continue;
        try {
          unlinkSync(target);
        } catch (err) {
          // ENOENT/EISDIR are expected for already-removed or
          // directory entries (#3597).
          const code = (err as NodeJS.ErrnoException).code;
          if (!_isExpectedWorktreeUnlinkError(code)) {
            logWarning(
              "worktree",
              `untracked file unlink failed: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
      }
    } catch (err) {
      /* non-fatal — git command may fail if not in repo */
      logWarning(
        "worktree",
        `untracked file cleanup failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}
