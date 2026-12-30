// gsd-pi — Pre-merge stash handling for auto-worktree merge closeout.
//
// Owns the local-work protection around milestone merge: stash before merge,
// DB handle cycling for Windows, restoring on merge failures, and post-commit
// stash-pop conflict recovery.

import { execFileSync } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, openSync, unlinkSync } from "node:fs";
import { join } from "node:path";

import {
  closeWorkflowDatabase,
  getWorkflowDatabasePath,
  openWorkflowDatabasePath,
} from "./db-workspace.js";
import {
  nativeAddPaths,
  nativeConflictFiles,
  nativeLsFiles,
  nativeResetPaths,
} from "./native-git-bridge.js";
import {
  gsdJsonlFilesWithConflictMarkers,
  hasConflictMarkers,
  popStashByRef,
  stashAlreadyExistsFilesFromError,
} from "./worktree-git-recovery.js";
import { logWarning } from "./workflow-logger.js";
import { checkpointDatabase } from "./gsd-db.js";
import { applyStagedStash, RestoreError, stagedRecovery, stashDropWarning } from "./clean-root-preflight.js";
import { userCommandEnv } from "../../shared/windows-program-lookup.js";

export interface PreMergeStash {
  stash(): void;
  reopenDbAfterMerge(): void;
  restoreBeforeAutoCommit(): void;
  restoreForMergeFailure(): void;
  restoreAfterCommit(): void;
}

export interface PreMergeStashOptions {
  excludeGsdState?: boolean;
}

export function createPreMergeStash(
  basePath: string,
  milestoneId: string,
  cycleDbHandles: boolean,
  options: PreMergeStashOptions = {},
): PreMergeStash {
  let stashed = false;
  let marker: string | null = null;
  const dbPathToReopen = cycleDbHandles ? getWorkflowDatabasePath() : null;

  return {
    stash(): void {
      closeDbBeforeStashIfNeeded(cycleDbHandles);
      try {
        const status = execFileSync("git", ["status", "--porcelain"], {
          cwd: basePath,
          env: userCommandEnv(),
          stdio: ["ignore", "pipe", "pipe"],
          encoding: "utf-8",
        }).trim();
        if (!status) return;

        marker = createStashMarker(milestoneId);
        const stashOutput = execFileSync(
          "git",
          [
            "stash",
            "push",
            "--include-untracked",
            "-m",
            `gsd: pre-merge stash for ${milestoneId} [${marker}]`,
            "--",
            ".",
            // Git stops half way when an exclusion names an ignored path.
            ...(options.excludeGsdState || gitOutput(basePath, "ls-files", "-z", "-co", "--exclude-standard", "--", ".gsd/.milestone-shelter") ? [":(exclude).gsd/.milestone-shelter", ":(exclude,glob).gsd/.milestone-shelter/**"] : []),
            ...(options.excludeGsdState
              ? [":(exclude).gsd", ":(exclude,glob).gsd/**"]
              : []),
          ],
          { cwd: basePath, env: userCommandEnv(), stdio: ["ignore", "pipe", "pipe"], encoding: "utf-8" },
        );
        stashed = stashOutput.includes(marker);
        // Exit status 1 means that something is still staged. That and every other failure stops the merge.
        if (!options.excludeGsdState) gitOutput(basePath, "diff-index", "--cached", "--quiet", "--ignore-submodules=none", "HEAD");
      } catch (err) {
        if (!options.excludeGsdState) throw mergeStop(basePath, marker, err as Error);
        // Stash failure is non-fatal — proceed without stash and let the merge
        // report the dirty tree if it fails.
        logWarning("worktree", `git stash failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },

    reopenDbAfterMerge(): void {
      if (!cycleDbHandles || !dbPathToReopen) return;
      try {
        openWorkflowDatabasePath(dbPathToReopen);
      } catch (err) {
        logWarning("worktree", `post-merge db reopen failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },

    restoreBeforeAutoCommit(): void {
      if (!stashed) return;
      const restoredRef = popStashByRef(basePath, marker);
      if (!restoredRef) {
        throw new Error("pre-merge authorization stash could not be restored");
      }
      stashed = false;
    },

    restoreForMergeFailure(): void {
      if (!stashed) return;
      try {
        if (options.excludeGsdState) popStashByRef(basePath, marker);
        else restoreMergeStash(basePath, marker, false);
        stashed = false;
      } catch (err) {
        logWarning("worktree", `git stash pop failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    },

    restoreAfterCommit(): void {
      if (!stashed) return;
      restoreMergeStash(basePath, marker, true);
      stashed = false;
    },
  };
}

function closeDbBeforeStashIfNeeded(cycleDbHandles: boolean): void {
  if (!cycleDbHandles) return;
  try {
    const databasePath = getWorkflowDatabasePath();
    if (!databasePath) throw new Error("active workflow database path is unavailable");
    checkpointDatabase();
    closeWorkflowDatabase();
    removeCheckpointedSqliteSidecars(databasePath);
  } catch (err) {
    logWarning("worktree", `pre-stash db close failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function removeCheckpointedSqliteSidecars(databasePath: string): void {
  for (const suffix of ["-wal", "-shm"]) {
    const path = `${databasePath}${suffix}`;
    let descriptor: number;
    try {
      descriptor = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    try {
      const opened = fstatSync(descriptor, { bigint: true });
      const live = lstatSync(path, { bigint: true });
      if (!opened.isFile() || live.isSymbolicLink() || opened.dev !== live.dev || opened.ino !== live.ino) {
        throw new Error(`SQLite ${suffix} sidecar identity changed after checkpoint`);
      }
      if (suffix === "-wal" && opened.size !== 0n) {
        throw new Error("SQLite WAL remained non-empty after checkpoint");
      }
    } finally {
      closeSync(descriptor);
    }
    unlinkSync(path);
  }
}

/** Git's output as it is: a file name can be white space only, so nothing is trimmed here. */
function gitOutput(basePath: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd: basePath, env: userCommandEnv(), stdio: ["ignore", "pipe", "pipe"], encoding: "utf-8" });
}

/** The merge would commit what is still in the index, so it stops and leaves everything as Git left it. */
function mergeStop(basePath: string, marker: string | null, err: Error & { status?: number; stderr?: string; stdout?: string }): Error {
  let id: string | undefined;
  try { id = gitOutput(basePath, "stash", "list", "--format=%H %s").split("\n").find((line) => marker && line.includes(marker))?.split(" ")[0]; } catch (listErr) { const { status } = listErr as { status?: unknown }; logWarning("worktree", `git stash list failed${typeof status === "number" ? ` (exit ${status})` : ""}, so the stop message names no stash`); }
  const reason = ([err.stderr, err.stdout].join("") || (err.status === 1 ? "something is still staged after git stash" : err.message)).replace(/^(?:hint:|warning: in the working copy of ).*\n?/gm, "").trim();
  return new Error(`Merge not started: Git could not set aside the uncommitted files in ${basePath}: ${reason}\n${id ? `Your files may be partly in Git stash ${id}. ` : ""}Before you try again, in that folder, check with:\ngit status${id ? `\ngit stash show --include-untracked ${id}` : ""}`
    .replace(/(?!\r?\n|\t)[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/gu, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`));
}

function createStashMarker(milestoneId: string): string {
  return `gsd-pre-merge:${milestoneId}:${process.pid}:${Date.now()}:${process.hrtime.bigint().toString(36)}`;
}

function restoreMergeStash(basePath: string, marker: string | null, committed: boolean): void {
  let stashRefForDrop: string | null = null;
  let id: string | undefined;
  try {
    const entry = gitOutput(basePath, "stash", "list", "--format=%gd %H %s").split("\n").find(line => marker && line.includes(marker));
    const [ref, hash] = entry?.split(" ") ?? [];
    if (!ref || !hash) throw new Error("Missing merge stash");
    id = hash;
    if (applyStagedStash(basePath, ref, id)) {
      try { return void gitOutput(basePath, "stash", "drop", ref); }
      catch (err) { return logWarning("worktree", stashDropWarning(id, err)); }
    }
    stashRefForDrop = ref;
    gitOutput(basePath, "stash", "pop", ref);
  } catch (e) {
    if (!id) return logWarning("worktree", 'GSD could not find the stash with your uncommitted files. Run "git stash list" and look for "gsd: pre-merge stash".');
    const solved = committed && !(e instanceof RestoreError) && resolveStashPopConflict(basePath, e, stashRefForDrop);
    logWarning("worktree", !stashRefForDrop ? stagedRecovery(id, e, false, !!solved) : `git stash pop failed: ${(e as Error).message}`);
  }
}

function resolveStashPopConflict(basePath: string, error: unknown, stashRefForDrop: string | null): boolean | void {
  const uu = nativeConflictFiles(basePath);
  const gsdUU = uu.filter((f) => f.startsWith(".gsd/"));
  const nonGsdUU = uu.filter((f) => !f.startsWith(".gsd/"));
  const stashPopMessage = error instanceof Error ? error.message : String(error);
  const isUntrackedRestoreFailure = stashPopMessage.includes("could not restore untracked files from stash");
  const gsdContentConflicts: string[] = [];
  const alreadyExists = stashAlreadyExistsFilesFromError(error);

  if (isUntrackedRestoreFailure) {
    gsdContentConflicts.push(...gsdJsonlFilesWithConflictMarkers(basePath));
  }

  const gsdConflictFiles = [...new Set([...gsdUU, ...gsdContentConflicts])];
  resolveGsdConflictFiles(basePath, gsdConflictFiles);
  if (!stashRefForDrop) return gsdUU.length > 0 && !nonGsdUU.length && alreadyExists.every(path => path.startsWith(".gsd/"))
    && !nativeConflictFiles(basePath).length;

  if (gsdConflictFiles.length > 0 && nonGsdUU.length === 0) {
    dropStashIfNoNonGsdConflictsRemain(basePath, stashRefForDrop);
    return;
  }

  if (gsdUU.length === 0 && nonGsdUU.length === 0 && alreadyExists.length > 0) {
    dropRecordedStash(basePath, stashRefForDrop);
    return;
  }

  if (nonGsdUU.length > 0) {
    logWarning("reconcile", "Stash pop conflict on non-.gsd files after merge", {
      files: nonGsdUU.join(", "),
    });
    return;
  }

  logWarning(
    "worktree",
    "git stash pop failed without resolvable conflict files; leaving stash for manual recovery",
  );
}

function resolveGsdConflictFiles(basePath: string, conflictFiles: string[]): void {
  for (const file of conflictFiles) {
    try {
      // Accept the committed (HEAD) version of the state file.
      execFileSync("git", ["checkout", "HEAD", "--", file], {
        cwd: basePath,
        env: userCommandEnv(),
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf-8",
      });
      nativeAddPaths(basePath, [file]);
    } catch (err) {
      // HEAD does not have the file. Clear the conflict from the index and
      // keep the file on disk: a `.gsd` projection is never removed to end a
      // conflict, and the post-merge rebuild renders it from the database.
      logWarning("worktree", `checkout HEAD failed for ${file}, keeping the file untracked: ${(err as Error).message}`);
      nativeResetPaths(basePath, [file]);
    }
  }
}

function dropStashIfNoNonGsdConflictsRemain(basePath: string, stashRefForDrop: string | null): void {
  const remainingUnmerged = nativeConflictFiles(basePath);
  const nonGsdUnmerged = remainingUnmerged.filter((f) => !f.startsWith(".gsd/"));
  const markerCandidates = Array.from(new Set([
    ...nonGsdUnmerged,
    ...nativeLsFiles(basePath, "."),
  ])).filter((f) => !f.startsWith(".gsd/"));
  const nonGsdMarkerConflicts = markerCandidates.filter((f) =>
    hasConflictMarkers(join(basePath, f)),
  );
  const hasRemainingNonGsdConflicts = nonGsdUnmerged.length > 0 || nonGsdMarkerConflicts.length > 0;
  if (hasRemainingNonGsdConflicts) {
    const files = Array.from(new Set([...nonGsdUnmerged, ...nonGsdMarkerConflicts]));
    logWarning("reconcile", "Leaving stash because non-.gsd conflicts remain after auto-resolution", {
      files: files.join(", "),
    });
    return;
  }

  dropRecordedStash(basePath, stashRefForDrop);
}

function dropRecordedStash(basePath: string, stashRefForDrop: string | null): void {
  if (!stashRefForDrop) {
    logWarning("worktree", "recorded stash entry could not be resolved; skipping automatic drop");
    return;
  }
  try {
    // The stash commits themselves tell whether it has staged, edited or untracked files outside `.gsd/`.
    const userFiles = gitOutput(basePath, "-c", "log.showRoot=true", "log", "-z", "--format=", "--name-only", "--full-history", "--diff-merges=first-parent", "--ignore-submodules=none", stashRefForDrop, `^${stashRefForDrop}^1`, "--", ".", ":(exclude).gsd");
    if (userFiles) return logWarning("worktree", `Git stash ${gitOutput(basePath, "rev-parse", stashRefForDrop).trim()} stays in the list, because it has your own files.`);
    execFileSync("git", ["stash", "drop", stashRefForDrop], {
      cwd: basePath,
      env: userCommandEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf-8",
    });
  } catch (err) {
    logWarning("worktree", `git stash drop failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}
