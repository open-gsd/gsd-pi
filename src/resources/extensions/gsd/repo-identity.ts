/**
 * GSD Repo Identity — external state directory primitives.
 *
 * Computes a stable per-repo identity hash, resolves the external
 * `~/.gsd/projects/<hash>/` state directory, and manages the
 * `<project>/.gsd → external` symlink.
 */

import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { gsdHome } from "./gsd-home.js";
import {
  isGsdWorktreePath,
  resolveExternalStateProjectGsdFromWorktreePath,
  resolveExternalStateProjectIdentityFromWorktreePath,
} from "./worktree-root.js";
import {
  canonicalizeExistingPath,
  checkStatePlace,
  externalProjectsRoot,
  getRemoteUrl as readRemoteUrl,
  identityHash,
  isRepoMeta,
  isStateFolderOf,
  readGsdIdMarker,
  readRepoMeta,
  resolveGitRoot,
  type RepoMeta,
} from "./state-folder.js";
import { isWorkflowDatabaseInUse } from "./workflow-db-locks.js";
import { logWarning } from "./workflow-logger.js";

export { externalProjectsRoot, readRepoMeta, type RepoMeta } from "./state-folder.js";

// ─── Repo Metadata ───────────────────────────────────────────────────────────

/**
 * Write (or refresh) repo metadata into the external state directory.
 * Called on open so metadata tracks repo path moves while keeping createdAt stable.
 * Non-fatal: a metadata write failure must never block project setup.
 */
function writeRepoMeta(externalPath: string, remoteUrl: string, gitRoot: string): void {
  const metaPath = join(externalPath, "repo-meta.json");
  try {
    let createdAt = new Date().toISOString();
    let existing: RepoMeta | null = null;
    if (existsSync(metaPath)) {
      try {
        const parsed = JSON.parse(readFileSync(metaPath, "utf-8"));
        if (isRepoMeta(parsed)) {
          existing = parsed;
          createdAt = parsed.createdAt;
          // Fast path: nothing changed.
          if (
            parsed.version === 1
            && parsed.hash === basename(externalPath)
            && parsed.gitRoot === gitRoot
            && parsed.remoteUrl === remoteUrl
          ) {
            return;
          }
        }
      } catch {
        // Fall through and rewrite invalid metadata.
      }
    }

    const meta: RepoMeta = {
      version: 1,
      hash: basename(externalPath),
      gitRoot,
      remoteUrl,
      createdAt,
    };
    // Keep file format stable even when refreshing.
    writeFileSync(metaPath, JSON.stringify(meta, null, 2) + "\n", "utf-8");
  } catch {
    // Non-fatal — metadata write failure should not block project setup
  }
}

// ─── Inherited-Repo Detection ───────────────────────────────────────────────

/**
 * Check whether `basePath` is inheriting a parent directory's git repo
 * rather than being the git root itself.
 *
 * Returns true when ALL of:
 *   1. basePath is inside a git repo (git rev-parse succeeds)
 *   2. The resolved git root is a proper ancestor of basePath
 *   3. There is no *project* `.gsd` directory at the git root or any
 *      intermediate ancestor (the parent project has not been
 *      initialised with GSD)
 *
 * When true, the caller should run `git init` at basePath so that
 * `repoIdentity()` produces a hash unique to this directory, preventing
 * cross-project state leaks (#1639).
 *
 * When the git root already has a project `.gsd`, the directory is a
 * legitimate subdirectory of an existing GSD project — `cd src/ && /gsd`
 * should still load the parent project's milestones.
 */
export function isInheritedRepo(basePath: string): boolean {
  try {
    const root = resolveGitRoot(basePath);
    const normalizedBase = canonicalizeExistingPath(basePath);
    const normalizedRoot = canonicalizeExistingPath(root);
    if (normalizedBase === normalizedRoot) return false; // basePath IS the root

    // The git root is a proper ancestor. Check whether it already has .gsd
    // (i.e. the parent project was initialised with GSD).
    if (isProjectGsd(join(root, ".gsd"))) return false;

    // Walk up from basePath's parent to the git root checking for .gsd.
    // Start at dirname(normalizedBase), NOT normalizedBase itself — finding
    // .gsd at basePath means GSD state is set up for THIS project, which
    // says nothing about whether the git repo is inherited from an ancestor.
    let dir = dirname(normalizedBase);
    while (dir !== normalizedRoot && dir !== dirname(dir)) {
      if (isProjectGsd(join(dir, ".gsd"))) return false;
      dir = dirname(dir);
    }

    return true;
  } catch {
    return false;
  }
}

/**
 * Distinguish a *project* `.gsd` from the global `~/.gsd` state directory.
 *
 * A project `.gsd` is either:
 *   - A symlink to an external state directory (normal post-migration layout)
 *   - A legacy real directory that is NOT the global GSD home
 *
 * When the user's home directory is itself a git repo (e.g. dotfile managers),
 * `~/.gsd` exists but is the global state directory — not a project `.gsd`.
 * Treating it as a project `.gsd` would cause isInheritedRepo() to wrongly
 * conclude that subdirectories are part of the home "project" (#2393).
 */
function isProjectGsd(gsdPath: string): boolean {
  if (!existsSync(gsdPath)) return false;

  try {
    const stat = lstatSync(gsdPath);

    // Symlinks are always project .gsd (created by ensureGsdSymlink).
    if (stat.isSymbolicLink()) return true;

    // For real directories, check that this isn't the global GSD home.
    // Recompute gsdHome dynamically so env overrides (GSD_HOME) are
    // picked up at call time, not just at module load time.
    if (stat.isDirectory()) {
      const currentGsdHome = gsdHome();
      const normalizedGsdPath = canonicalizeExistingPath(gsdPath);
      const normalizedGsdHome = canonicalizeExistingPath(currentGsdHome);
      if (normalizedGsdPath === normalizedGsdHome) return false;
      return true;
    }
  } catch {
    // lstat failed — treat as no .gsd present
  }

  return false;
}

// ─── Repo Identity ──────────────────────────────────────────────────────────

function getRemoteUrl(basePath: string): string | null {
  return readRemoteUrl(basePath, (_, error) => {
    logWarning("state", "repo-identity: failed to resolve remote.origin.url", {
      basePath,
      error: String(error),
    });
  });
}

/**
 * Validate a GSD_PROJECT_ID value.
 *
 * Must contain only alphanumeric characters, hyphens, and underscores.
 * Call this once at startup so the user gets immediate feedback on bad values.
 */
export function validateProjectId(id: string): boolean {
  return /^[a-zA-Z0-9_-]+$/.test(id);
}

/**
 * Compute a stable identity for a repository.
 *
 * If `GSD_PROJECT_ID` is set, returns it directly (validation is expected
 * to have already happened at startup via `validateProjectId`).
 *
 * For repos with a remote URL, returns SHA-256 of the remote URL only —
 * this makes the identity stable across directory moves/renames (#2750).
 *
 * For local-only repos (no remote), includes the git root in the hash.
 * Local repos use a `.gsd-id` marker file for recovery after moves.
 *
 * Deterministic: same repo always produces the same hash regardless of
 * which worktree the caller is inside.
 */
export function repoIdentity(basePath: string): string {
  const projectId = process.env.GSD_PROJECT_ID;
  if (projectId) {
    return projectId;
  }
  const remoteUrl = getRemoteUrl(basePath);
  if (remoteUrl) {
    // Remote URL alone uniquely identifies the repo — path is redundant.
    // This makes moves transparent for repos with remotes (#2750).
    return identityHash(remoteUrl, "");
  }
  if (remoteUrl === null) {
    // Unknown remote status (transient git failure): prefer persisted identity.
    const markerRoot = resolveGitRoot(basePath);
    const markerId = readGsdIdMarker(markerRoot);
    if (markerId) {
      const markerPath = join(process.env.GSD_STATE_DIR || gsdHome(), "projects", markerId);
      if (hasProjectState(markerPath) || readRepoMeta(markerPath)) return markerId;
    }
  }
  // Local-only repo: include git root since there's no remote to anchor identity.
  return identityHash(null, resolveGitRoot(basePath));
}

// ─── External State Directory ───────────────────────────────────────────────

/**
 * Compute the external GSD state directory for a repository.
 *
 * Returns `$GSD_STATE_DIR/projects/<hash>` if `GSD_STATE_DIR` is set,
 * otherwise `~/.gsd/projects/<hash>`.
 */
export function externalGsdRoot(basePath: string): string {
  return resolveExternalPathWithRecovery(basePath).path;
}

/**
 * Check whether this project already has authoritative external state.
 *
 * Used by legacy `.gsd/` migration to avoid re-copying a re-materialized local
 * directory over newer state when an already-migrated symlink was replaced.
 */
export function externalStateAlreadyExistsForProject(basePath: string): boolean {
  const base = process.env.GSD_STATE_DIR || gsdHome();
  const computedPath = join(base, "projects", repoIdentity(basePath));
  if (hasProjectState(computedPath)) return true;

  const markerId = readGsdIdMarker(resolveGitRoot(basePath));
  if (!markerId) return false;

  return hasProjectState(join(base, "projects", markerId));
}

// ─── Numbered Variant Cleanup ────────────────────────────────────────────────

/**
 * macOS collision pattern: `.gsd 2`, `.gsd 3`, `.gsd 4`, etc.
 *
 * When `symlinkSync` (or Finder) tries to create `.gsd` but a real directory
 * already exists at that path, macOS APFS silently renames the new entry to
 * `.gsd 2`, then `.gsd 3`, and so on. These numbered variants confuse GSD
 * because the canonical `.gsd` path no longer resolves to the external state
 * directory, making tracked planning files appear deleted.
 *
 * This helper scans the project root for entries matching `.gsd <digits>` and
 * removes them. It is called early in `ensureGsdSymlink()` so that the
 * canonical `.gsd` path is always the one in use.
 */
const GSD_NUMBERED_VARIANT_RE = /^\.gsd \d+$/;

export function cleanNumberedGsdVariants(projectPath: string): string[] {
  const removed: string[] = [];
  try {
    const entries = readdirSync(projectPath);
    for (const entry of entries) {
      if (GSD_NUMBERED_VARIANT_RE.test(entry)) {
        const fullPath = join(projectPath, entry);
        try {
          rmSync(fullPath, { recursive: true, force: true });
          removed.push(entry);
        } catch {
          // Best-effort: if removal fails (e.g. permissions), continue with next
        }
      }
    }
  } catch {
    // Non-fatal: readdir failure should not block symlink creation
  }
  return removed;
}

// ─── .gsd-id Marker ─────────────────────────────────────────────────────────

/**
 * Write a `.gsd-id` marker file in the project root.
 *
 * This file records the identity hash used for the external state directory.
 * For local-only repos (no remote), this marker survives directory moves and
 * enables automatic recovery of orphaned state (#2750).
 *
 * The marker is gitignored by ensureGitignore(). Non-fatal: failure to write
 * the marker must never block project setup.
 */
function writeGsdIdMarker(projectPath: string, identity: string): void {
  try {
    const markerPath = join(projectPath, ".gsd-id");
    // Only write if content differs to avoid unnecessary disk writes.
    if (existsSync(markerPath)) {
      try {
        if (readFileSync(markerPath, "utf-8").trim() === identity) return;
      } catch { /* fall through and overwrite */ }
    }
    writeFileSync(markerPath, identity + "\n", "utf-8");
  } catch {
    // Non-fatal — marker write failure should not block project setup
  }
}

/**
 * Check whether an external state directory has meaningful content.
 * Returns true if the directory contains any files or subdirectories
 * beyond just repo-meta.json.
 */
function hasProjectState(externalPath: string): boolean {
  try {
    if (!existsSync(externalPath)) return false;
    const entries = readdirSync(externalPath);
    return entries.some(e => e !== "repo-meta.json");
  } catch {
    return false;
  }
}

/** The entries of a directory, or null when there is no such directory. */
function listDirectory(path: string): string[] | null {
  try {
    return readdirSync(path);
  } catch {
    return null;
  }
}

/**
 * Move a state directory as a whole, or throw with the source intact. A
 * directory whose database is open is not moved: the process that has it open
 * would lose its database or go on writing to an abandoned copy (#3636).
 *
 * The source is deleted only after every entry reached the destination, so
 * gsd.db is never separated from its -wal/-shm sidecars or lost. Once gsd.db is
 * gone from the source, the destination is the state directory, so a failed
 * cleanup of the rest is logged, not thrown.
 */
export function moveStateDirectory(from: string, to: string): void {
  const database = join(from, "gsd.db");
  if (isWorkflowDatabaseInUse(database)) {
    throw new Error("another program has the project database open; close all other GSD windows of this project");
  }
  mkdirSync(dirname(to), { recursive: true });
  let present = listDirectory(to);
  if (process.platform === "win32" && present?.length === 0) {
    rmdirSync(to); // Windows does not rename onto a directory, not even an empty one.
    present = null;
  }
  try {
    renameSync(from, to); // atomic when the destination is absent or empty
    return;
  } catch (err) {
    // Windows also refuses while any file in the source is open. A copy would
    // then be followed by a delete that stops part-way.
    const code = (err as NodeJS.ErrnoException).code;
    if (process.platform === "win32" && present === null && (code === "EPERM" || code === "EACCES" || code === "EBUSY")) {
      throw err;
    }
    // Cross-device or non-empty destination: copy everything, then delete.
  }
  try {
    cpSync(from, to, { recursive: true, force: true });
    // First, because Windows refuses it when the database was opened during the copy.
    rmSync(database, { force: true });
  } catch (err) {
    // A partial or outdated copy must not be taken for the state directory.
    for (const name of listDirectory(to) ?? []) {
      if (present?.includes(name)) continue;
      try {
        rmSync(join(to, name), { recursive: true, force: true });
      } catch (cleanupErr) {
        logWarning("migration", `the incomplete copy ${join(to, name)} could not be removed: ${(cleanupErr as Error).message}`);
      }
    }
    throw err;
  }
  try {
    rmSync(from, { recursive: true, force: true });
  } catch (err) {
    logWarning("migration", `state moved to ${to}, but the old directory ${from} could not be removed: ${(err as Error).message}`);
  }
}

function reportKeptStateDirectory(path: string, err: unknown, onKept?: (message: string) => void): void {
  const message = `The project identity changed, but its state folder ${path} stays in use: ${err instanceof Error ? err.message : String(err)}. GSD tries to move it at the next start.`;
  logWarning("migration", message);
  onKept?.(message);
}

/**
 * Resolve the external state directory, with recovery for relocated projects.
 *
 * For local-only repos where the computed identity produces an empty state dir,
 * checks the `.gsd-id` marker for the original identity hash and recovers
 * the old state directory if it still exists and contains data (#2750).
 *
 * Returns the resolved external path (may differ from the computed identity),
 * and the old directory when this call moved the state out of it.
 */
function resolveExternalPathWithRecovery(
  projectPath: string,
  onKept?: (message: string) => void,
): { path: string; identity: string; movedFrom?: string } {
  // External-state worktrees (`~/.gsd/projects/<hash>/worktrees/<MID>/`) are
  // often standalone git repos with a `.git` directory, not a `gitdir:` file.
  // repoIdentity() would hash the worktree path and create a split-brain store.
  const externalProjectGsd = resolveExternalStateProjectGsdFromWorktreePath(projectPath);
  if (externalProjectGsd) {
    const identity = resolveExternalStateProjectIdentityFromWorktreePath(projectPath);
    if (identity) {
      return { path: externalProjectGsd, identity };
    }
  }

  const base = process.env.GSD_STATE_DIR || gsdHome();
  const computedId = repoIdentity(projectPath);
  const computedPath = join(base, "projects", computedId);
  const computedHasState = hasProjectState(computedPath);
  const markerId = readGsdIdMarker(projectPath);
  const markerPath = markerId ? join(base, "projects", markerId) : null;
  // The marker is a file of the checkout. Only a state folder of this project counts.
  const markerHasState = markerPath !== null && markerId !== computedId
    && hasProjectState(markerPath) && isStateFolderOf(projectPath, markerPath);

  // Split-brain guard: when marker and computed identities disagree and both
  // directories contain state, prefer the marker-backed directory. This keeps
  // all writers anchored to a single canonical project identity even if a
  // transient identity computation produced a stale computed hash.
  if (
    markerId
    && markerPath
    && markerId !== computedId
    && markerHasState
    && computedHasState
  ) {
    return { path: markerPath, identity: markerId };
  }

  // Check if computed path already has state — fast path, no recovery needed.
  if (computedHasState) {
    return { path: computedPath, identity: computedId };
  }

  // Check for .gsd-id marker from a previous location.
  if (markerId && markerPath && markerId !== computedId) {
    // The marker points to a different identity — the repo was likely moved.
    if (markerHasState) {
      // Recover: use the old state directory and update the marker to the new identity.
      // Move the state from the old hash dir to the new one so future lookups work
      // without the marker.
      try {
        moveStateDirectory(markerPath, computedPath);
      } catch (err) {
        // If migration fails, just point at the old directory. The next call tries again.
        reportKeptStateDirectory(markerPath, err, onKept);
        return { path: markerPath, identity: markerId };
      }
      writeGsdIdMarker(projectPath, computedId);
      return { path: computedPath, identity: computedId, movedFrom: markerPath };
    }
  }

  return { path: computedPath, identity: computedId };
}

// ─── Symlink Management ─────────────────────────────────────────────────────

/**
 * Ensure the `<project>/.gsd` symlink points to the external state directory.
 *
 * 1. Clean up any macOS numbered collision variants (`.gsd 2`, `.gsd 3`, etc.)
 * 2. Resolve external dir (with relocation recovery via `.gsd-id` marker)
 * 3. mkdir -p the external dir
 * 4. If `<project>/.gsd` doesn't exist → create symlink
 * 5. If `<project>/.gsd` is already the correct symlink → no-op
 * 6. If `<project>/.gsd` is a real directory → return as-is (migration handles later)
 * 7. Write `.gsd-id` marker for future relocation recovery
 *
 * `onKept` gets a message for the user when the state had to stay in its old
 * directory, for example because another session has the database open.
 *
 * Returns the resolved external path.
 */
export function ensureGsdSymlink(projectPath: string, onKept?: (message: string) => void): string {
  const { path: result, identity } = ensureGsdSymlinkCore(projectPath, onKept);

  // Write .gsd-id marker so future relocations can recover this state (#2750).
  // Only write for the project root (not subdirectories or worktrees that
  // delegate to a parent .gsd).
  if (!isInsideWorktree(projectPath) && !isGsdWorktreePath(projectPath)) {
    writeGsdIdMarker(projectPath, identity);
  }

  return result;
}

function ensureGsdSymlinkCore(
  projectPath: string,
  onKept?: (message: string) => void,
): { path: string; identity: string } {
  const localGsd = join(projectPath, ".gsd");
  const inWorktree = isInsideWorktree(projectPath) || isGsdWorktreePath(projectPath);
  // First the look at `.gsd`: the recovery can move the state folder that it leads to.
  const { problem, yesOf } = inWorktree ? {} : checkStatePlace(localGsd);
  const resolved = resolveExternalPathWithRecovery(projectPath, onKept);
  const externalPath = resolved.path;

  // Guard: Never create a symlink at ~/.gsd — that's the user-level GSD home,
  // not a project .gsd. This can happen if resolveProjectRoot() or
  // escapeStaleWorktree() returned ~ as the project root (#1676).
  // Canonical normalization: resolve symlinks, trim trailing slashes, case-fold on Windows.
  const normalizeForGuard = (p: string): string => {
    let resolved: string;
    try { resolved = realpathSync(p); } catch { resolved = resolve(p); }
    const s = resolved.replaceAll("\\", "/").replace(/\/+$/, "");
    return process.platform === "win32" ? s.toLowerCase() : s;
  };
  const localGsdNormalized = normalizeForGuard(localGsd);
  const gsdHomeNorm = normalizeForGuard(gsdHome());
  if (localGsdNormalized === gsdHomeNorm) {
    return { path: localGsd, identity: resolved.identity };
  }

  // Guard: If projectPath is a plain subdirectory (not a worktree) of a git
  // repo that already has a .gsd at the git root, do not create a duplicate
  // symlink in the subdirectory — that causes `.gsd 2` collision variants on
  // macOS (#2380). Worktrees are excluded because they legitimately need their
  // own .gsd symlink pointing at the shared external state dir.
  if (!inWorktree) {
    try {
      const gitRoot = resolveGitRoot(projectPath);
      const normalizedProject = canonicalizeExistingPath(projectPath);
      const normalizedRoot = canonicalizeExistingPath(gitRoot);
      if (normalizedProject !== normalizedRoot) {
        const rootGsd = join(gitRoot, ".gsd");
        if (existsSync(rootGsd)) {
          try {
            const rootStat = lstatSync(rootGsd);
            if (rootStat.isSymbolicLink() || rootStat.isDirectory()) {
              return {
                path: rootStat.isSymbolicLink() ? realpathSync(rootGsd) : rootGsd,
                identity: resolved.identity,
              };
            }
          } catch {
            // Fall through to normal logic if we can't stat root .gsd
          }
        }
      }
    } catch {
      // If git root detection fails, fall through to normal logic
    }
  }

  // Guard: another folder than a state folder of this project is not GSD's to move or to replace.
  if (problem) throw new Error(problem);
  if (yesOf) return { path: canonicalizeExistingPath(localGsd), identity: resolved.identity };

  // Clean up macOS numbered collision variants (.gsd 2, .gsd 3, etc.) before
  // any existence checks — otherwise they accumulate and confuse state (#2205).
  cleanNumberedGsdVariants(projectPath);

  // Ensure external directory exists
  mkdirSync(externalPath, { recursive: true });

  // Write repo metadata once so cleanup commands can identify this directory later.
  // Skip refresh for external-state worktrees — parent store already has metadata.
  if (!(isGsdWorktreePath(projectPath) && resolveExternalStateProjectGsdFromWorktreePath(projectPath))) {
    writeRepoMeta(externalPath, getRemoteUrl(projectPath) ?? "", resolveGitRoot(projectPath));
  }

  const replaceWithSymlink = (): { path: string; identity: string } => {
    rmSync(localGsd, { recursive: true, force: true });
    // Defensive: remove any residual entry (e.g. dangling symlink) before creating.
    try { unlinkSync(localGsd); } catch { /* already gone */ }
    symlinkSync(externalPath, localGsd, "junction");
    return resolved;
  };

  // Check for dangling symlinks (e.g. after relocation recovery removed the old
  // state dir). existsSync follows symlinks, so it returns false for dangling ones.
  // lstatSync does NOT follow, so we can detect the dangling symlink and replace it.
  if (!existsSync(localGsd)) {
    try {
      const stat = lstatSync(localGsd);
      if (stat.isSymbolicLink()) {
        // Dangling symlink — replace with correct one (#2750).
        return replaceWithSymlink();
      }
    } catch {
      // lstat also failed — nothing exists at this path
    }
    // Nothing exists yet — create symlink.
    // Defensive: remove any residual entry to avoid EEXIST race (#2750).
    try { unlinkSync(localGsd); } catch { /* nothing to remove */ }
    symlinkSync(externalPath, localGsd, "junction");
    return resolved;
  }

  try {
    const stat = lstatSync(localGsd);

    if (stat.isSymbolicLink()) {
      // Already a symlink — verify it points to the right place
      const target = realpathSync(localGsd);
      if (target === externalPath) {
        return resolved; // correct symlink, no-op
      }
      // In a worktree, mismatched symlinks are always stale. Heal them so
      // the worktree points at the same external state dir as the main repo.
      // So is a link to the directory that the state was just moved out of,
      // which is still there when its cleanup was incomplete.
      if (inWorktree || (resolved.movedFrom && target === realpathSync(resolved.movedFrom))) {
        return replaceWithSymlink();
      }
      // After identity hash change (e.g. upgrade from path-based to remote-only
      // hash, or relocation recovery), migrate data from old target to new path
      // and update the symlink (#2750).
      if (!hasProjectState(externalPath) && hasProjectState(target)) {
        try {
          moveStateDirectory(target, externalPath);
          return replaceWithSymlink();
        } catch (err) {
          // Migration failed — preserve old symlink
          reportKeptStateDirectory(target, err, onKept);
          return { path: target, identity: resolved.identity };
        }
      }
      // Outside worktrees, preserve custom overrides or legacy symlinks.
      return { path: target, identity: resolved.identity };
    }

    if (stat.isDirectory()) {
      // Real directory in the main repo — migration will handle this later.
      // In worktrees, keep the directory in place and let syncGsdStateToWorktree
      // refresh its contents. Replacing a git-tracked .gsd directory with a
      // symlink makes git think tracked planning files were deleted.
      return { path: localGsd, identity: resolved.identity };
    }
  } catch {
    // lstat failed — path exists but we can't stat it
  }

  return { path: localGsd, identity: resolved.identity };
}

// ─── Worktree Detection ─────────────────────────────────────────────────────

/**
 * Check if the given directory is a git worktree (not the main repo).
 *
 * Git worktrees have a `.git` *file* (not directory) containing a
 * `gitdir:` pointer. This is git's native worktree indicator — no
 * string marker parsing needed.
 */
export function isInsideWorktree(cwd: string): boolean {
  const gitPath = join(cwd, ".git");
  try {
    const stat = lstatSync(gitPath);
    if (!stat.isFile()) return false;
    const content = readFileSync(gitPath, "utf-8").trim();
    return content.startsWith("gitdir:");
  } catch {
    return false;
  }
}
