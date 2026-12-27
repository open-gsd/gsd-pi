/**
 * clean-root-preflight.ts — Preflight gate for dirty working trees before milestone merges.
 *
 * #2909: Adds a fast-path git status check before milestone completion merges.
 * When the working tree is dirty the user is warned and changes are auto-stashed
 * so the merge can proceed cleanly. After the merge completes, postflightPopStash
 * restores the stashed changes and reports whether manual recovery is needed.
 *
 * Design constraints (from Trek-e approval):
 *  - Warn the user before stashing (no silent surprises)
 *  - git stash push / git stash apply+drop for targeted restore
 *  - Stash/apply errors are logged but MUST NOT block the merge itself
 *  - Fast-path status check — clean trees pay no extra cost
 */

import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { devNull } from "node:os";
import { basename, dirname, join, matchesGlob } from "node:path";
import { GSD_RUNTIME_PATTERNS } from "./gitignore.js";
import { milestoneIdToPhaseNum } from "./layout-policy.js";
import { phaseDirMatchesMilestoneId, PLANNING_ARTIFACT_SUFFIXES } from "./paths.js";
import { isSafePathSegment, isStrictlyBelow, nonPlainStatePath } from "./safe-path.js";
import { GIT_NO_PROMPT_ENV } from "./git-constants.js";
import { logWarning } from "./workflow-logger.js";
import { nativeHasChanges } from "./native-git-bridge.js";
import { probeGitConflictState } from "./git-conflict-state.js";

const WINDOWS_RESERVED_BASENAMES = new Set([
  "con",
  "prn",
  "aux",
  "nul",
  "com1",
  "com2",
  "com3",
  "com4",
  "com5",
  "com6",
  "com7",
  "com8",
  "com9",
  "lpt1",
  "lpt2",
  "lpt3",
  "lpt4",
  "lpt5",
  "lpt6",
  "lpt7",
  "lpt8",
  "lpt9",
]);

export interface PreflightResult {
  /** true when a stash was pushed and postflightPopStash should be called */
  stashPushed: boolean;
  /** true when the merge must not start because dirty files need user action */
  blocked?: boolean;
  /** Machine-readable reason for blocked preflight. */
  blockedReason?: "dirty-overlap" | "dirty-overlap-eval-failed" | "unmerged-conflicts" | "unmerged-conflicts-eval-failed";
  /** Unique marker embedded in the stash message for targeted restoration */
  stashMarker?: string;
  /** Dirty paths that overlap the milestone branch diff and would conflict after merge */
  overlappingPaths?: string[] | null;
  /** Paths with unresolved Git conflict stages. */
  conflictedPaths?: string[] | null;
  /** human-readable summary of what happened (empty string for clean trees) */
  summary: string;
}

export interface PostflightResult {
  restored: boolean;
  needsManualRecovery: boolean;
  message: string;
  stashRef?: string;
  resolution?: "applied" | "already-present-dropped" | "already-present-preserved" | "manual-recovery";
  collidedPaths?: string[];
}

function gitText(basePath: string, args: string[], input?: string | Buffer): string {
  return execFileSync("git", args, {
    cwd: basePath,
    input, maxBuffer: 32 * 1024 * 1024,
    stdio: input === undefined ? ["ignore", "pipe", "pipe"] : "pipe",
    encoding: "utf-8",
    env: GIT_NO_PROMPT_ENV,
  });
}

export class RestoreError extends Error {}

export function stashDropWarning(id: string, err: unknown): string {
  const reason = errorText(err).match(/^error: .+/m)?.[0] ?? "git stash drop failed";
  return `Your files are back. GSD could not remove Git stash ${id} (${displayPath(reason)}). You do not need it any more. Check "git status" and stage again what is missing there.`;
}

export function stagedRecovery(id: string, err: unknown, restored = false, solved = false): string {
  if (err instanceof RestoreError) return err.message;
  const lines = errorText(err).trim().split(/\r?\n/);
  const reason = displayPath(lines.find(line => /CONFLICT|index\.lock|already exists|trailing whitespace/.test(line)) ?? lines[0]);
  const view = `To see what you had staged, run git diff "${id}^1" "${id}^2". When you have everything back, run git stash list --format="%gd %H", find this ID and run git stash drop with the name in front of it.`;
  if (solved) return `GSD solved a conflict in its own files. Your other files are back. GSD kept Git stash ${id} because it has your version of them. What you had staged may be only in this stash. ${view}`;
  if (restored) return `Your files are back on disk. GSD could not fully restore what you staged, so it kept Git stash ${id} (${reason}). ${view}`;
  if (/CONFLICT/.test(reason)) return `Open the files that "git status" lists as unmerged and choose the text you want, then run git add on them (${reason}). GSD kept Git stash ${id}. ${view}`;
  if (/index\.lock/.test(reason)) return `Your uncommitted files are not back on disk yet (${reason}). They are safe in Git stash ${id}. Solve that problem first, then run git stash apply --index ${id}.`;
  if (/already exists/.test(reason)) return `Only some of your uncommitted files are back (${reason}). To see the full list, run git stash show --include-untracked ${id}. ${view}`;
  return `GSD could not finish restoring your uncommitted files (${reason}). They are safe in Git stash ${id}. Check "git status" before you apply it. ${view}`;
}

/** Copy only entries whose base survived the milestone. A second merge could run a driver that writes working files. */
export function applyStagedStash(basePath: string, ref: string, id: string): boolean {
  const base = `${id}^1`, index = `${id}^2`, quiet = ["-c", `core.hooksPath=${devNull}`];
  const records = (...args: string[]) => readZeroDelimitedPaths(gitBuffer(basePath, [...quiet, "-c", "diff.relative=false",
    "diff", "--no-renames", "--no-ext-diff", "--ignore-submodules=none", "-z", ...args], 32 * 1024 * 1024).toString("latin1"));
  const diff = (...args: string[]) => new Set(records("--name-only", ...args));
  const staged: string[] = [], added: string[] = [], modeChanges = new Set<string>();
  const entries = records("--raw", base, index);
  for (let i = 0; i < entries.length; i += 2) {
    const [before, after] = entries[i].slice(1).split(" "), path = entries[i + 1];
    staged.push(path);
    if (before === "000000") added.push(path);
    else if (before !== after && after !== "000000") modeChanges.add(path);
  }
  if (!staged.length) return false;
  gitText(basePath, ["stash", "apply", ref]);
  try {
    const changed = diff(base, "HEAD");
    // The working restore may have moved a new path or merged a milestone edit into it.
    if (added.length) {
      const merged = diff("--cached", id);
      for (const path of added) if (merged.has(path)) changed.add(path);
    }
    const paths = staged.filter(path => !changed.has(path));
    if (paths.length) {
      const root = gitText(basePath, ["rev-parse", "--show-toplevel"]).replace(/\r?\n$/, "");
      gitText(root, [...quiet, "--literal-pathspecs", "restore", "--staged", `--source=${index}`,
        "--pathspec-from-file=-", "--pathspec-file-nul"], Buffer.from(paths.join("\0") + "\0", "latin1"));
      const different = diff("--cached", index);
      if (paths.some(path => different.has(path))) throw new Error("the index changed during restore");
    }
    if (paths.length !== staged.length) {
      const split = diff(index, id);
      // A clean content merge can still lose the executable bit on a mode-insensitive filesystem.
      const raw = records("--raw", index);
      for (let i = 0; i < raw.length; i += 2) {
        const [saved, current] = raw[i].slice(1).split(" "), path = raw[i + 1];
        // A moved path disappears under its old name. Keep an explicit mode change there.
        if (saved !== current && (current !== "000000" || modeChanges.has(path))) split.add(path);
      }
      if (staged.some(p => changed.has(p) && split.has(p))) throw new Error("the milestone changed a file you had staged");
    }
    if (gitText(basePath, ["rev-parse", ref]).trim() !== id) throw new Error("stash reference changed");
  } catch (err) { throw new RestoreError(stagedRecovery(id, err, true)); }
  return true;
}

function gitBuffer(basePath: string, args: string[], maxBuffer = 1024 * 1024): Buffer {
  return execFileSync("git", args, {
    cwd: basePath,
    maxBuffer,
    stdio: ["ignore", "pipe", "pipe"],
    env: GIT_NO_PROMPT_ENV,
  });
}

function errorText(err: unknown): string {
  if (!err || typeof err !== "object") return String(err);
  const parts: string[] = [];
  const stderr = (err as { stderr?: unknown }).stderr;
  const stdout = (err as { stdout?: unknown }).stdout;
  for (const value of [stderr, stdout]) {
    if (typeof value === "string") parts.push(value);
    else if (value instanceof Uint8Array) parts.push(Buffer.from(value).toString("utf-8"));
  }
  parts.push(err instanceof Error ? err.message : String(err));
  return parts.filter(Boolean).join("\n");
}

function parseAlreadyExistsNoCheckoutPaths(text: string): string[] {
  const paths: string[] = [];
  for (const line of text.split(/\r?\n/)) {
    const match = /^(.+?) already exists, no checkout$/i.exec(line.trim());
    if (match?.[1]) paths.push(match[1]);
  }
  return [...new Set(paths)];
}

function readZeroDelimitedPaths(output: string): string[] {
  return output.split("\0").filter(Boolean);
}

function isGsdOwnedPath(path: string): boolean {
  return path === ".gsd" || path.startsWith(".gsd/");
}

function hasStashUntrackedParent(basePath: string, stashRef: string): boolean | null {
  try {
    execFileSync("git", ["rev-parse", "--verify", "-q", `${stashRef}^3`], {
      cwd: basePath,
      stdio: ["ignore", "ignore", "ignore"],
      env: GIT_NO_PROMPT_ENV,
    });
    return true;
  } catch (err) {
    const status = typeof err === "object" && err && "status" in err ? (err as { status?: unknown }).status : null;
    if (typeof status === "number" && status === 1) return false;
    return null;
  }
}

function listDirtyPaths(basePath: string): string[] | null {
  try {
    const paths = new Set<string>();
    for (const args of [
      ["diff", "--name-only", "-z"],
      ["diff", "--cached", "--name-only", "-z"],
      ["ls-files", "--others", "--exclude-standard", "-z"],
    ]) {
      for (const path of readZeroDelimitedPaths(gitText(basePath, args))) {
        paths.add(path);
      }
    }
    return [...paths];
  } catch {
    return null;
  }
}

function listMilestoneChangedPaths(basePath: string, milestoneId: string): string[] | null {
  const milestoneBranch = `milestone/${milestoneId}`;
  try {
    gitText(basePath, ["rev-parse", "--verify", "--quiet", `refs/heads/${milestoneBranch}`]);
  } catch {
    return [];
  }
  try {
    const mergeBase = gitText(basePath, ["merge-base", "HEAD", milestoneBranch]).trim();
    if (!mergeBase) return null;
    return readZeroDelimitedPaths(gitText(basePath, ["diff", "--name-only", "-z", mergeBase, milestoneBranch]));
  } catch {
    return null;
  }
}

function findOverlappingDirtyMilestonePaths(basePath: string, milestoneId: string): string[] | null {
  const dirtyPaths = listDirtyPaths(basePath);
  const changedPaths = listMilestoneChangedPaths(basePath, milestoneId);
  if (!dirtyPaths || !changedPaths) return null;

  const changedPathSet = new Set(changedPaths.filter((path) => !path.startsWith(".gsd/")));
  return dirtyPaths
    .filter((path) => !path.startsWith(".gsd/") && changedPathSet.has(path))
    .sort();
}

function listUntrackedPaths(basePath: string): string[] {
  try {
    const output = gitText(basePath, ["status", "--porcelain", "-z", "--untracked-files=all"]);
    const entries = output.split("\0").filter(Boolean);
    const untracked: string[] = [];
    for (const entry of entries) {
      if (entry.startsWith("?? ")) untracked.push(entry.slice(3));
    }
    return untracked;
  } catch {
    return [];
  }
}

function hasWindowsReservedBasename(path: string): boolean {
  const normalized = path.replace(/\\/g, "/");
  const base = normalized.split("/").pop() ?? normalized;
  const [name] = base.split(".", 1);
  return WINDOWS_RESERVED_BASENAMES.has(name.toLowerCase());
}

function listStashUntrackedPaths(basePath: string, stashRef: string): string[] | null {
  const hasUntrackedParent = hasStashUntrackedParent(basePath, stashRef);
  if (hasUntrackedParent === false) return [];
  if (hasUntrackedParent === null) return null;
  try {
    const output = gitText(basePath, ["ls-tree", "-r", "-z", "--name-only", `${stashRef}^3`]);
    return readZeroDelimitedPaths(output);
  } catch {
    return null;
  }
}

function listStashTrackedPaths(basePath: string, stashRef: string): string[] | null {
  try {
    const output = gitText(basePath, ["diff", "--name-only", "-z", `${stashRef}^1`, stashRef]);
    return readZeroDelimitedPaths(output);
  } catch {
    return null;
  }
}

function isWorktreeClean(basePath: string): boolean | null {
  try {
    return gitText(basePath, ["status", "--porcelain"]).trim() === "";
  } catch {
    return null;
  }
}

function stashBlobEqualsWorktreeFile(basePath: string, stashRef: string, path: string): boolean | null {
  try {
    const worktreePath = join(basePath, path);
    if (!existsSync(worktreePath)) return false;
    const worktreeContent = readFileSync(worktreePath);
    const stashContent = gitBuffer(basePath, ["show", `${stashRef}^3:${path}`]);
    return Buffer.compare(worktreeContent, stashContent) === 0;
  } catch {
    return null;
  }
}

function reconcileAlreadyPresentUntrackedStash(
  basePath: string,
  milestoneId: string,
  stashRef: string,
  err: unknown,
): PostflightResult | null {
  const text = errorText(err);
  const collidedPaths = parseAlreadyExistsNoCheckoutPaths(text);
  if (collidedPaths.length === 0) return null;

  const untrackedPaths = listStashUntrackedPaths(basePath, stashRef);
  if (!untrackedPaths || untrackedPaths.length === 0) return null;

  const trackedPaths = listStashTrackedPaths(basePath, stashRef);
  if (trackedPaths === null || trackedPaths.length > 0) return null;

  const untrackedPathSet = new Set(untrackedPaths);
  if (!collidedPaths.every((path) => untrackedPathSet.has(path))) return null;
  if (!untrackedPaths.every((path) => existsSync(join(basePath, path)))) return null;
  if (isWorktreeClean(basePath) !== true) return null;

  const blobComparisons = untrackedPaths.map((path) => stashBlobEqualsWorktreeFile(basePath, stashRef, path));
  if (blobComparisons.some((result) => result === null)) return null;
  const allIdentical = blobComparisons.every(Boolean);
  if (allIdentical) {
    let dropped = true;
    try {
      execFileSync("git", ["stash", "drop", stashRef], {
        cwd: basePath,
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf-8",
        env: GIT_NO_PROMPT_ENV,
      });
    } catch (err) {
      dropped = false;
      logWarning("preflight", `git stash drop ${stashRef} failed after identical preflight stash reconciliation: ${err instanceof Error ? err.message : String(err)}`);
    }
    return {
      restored: true,
      needsManualRecovery: false,
      message: dropped
        ? `Preflight stash for milestone ${milestoneId} contained files already present after merge; identical stash dropped.`
        : `Preflight stash for milestone ${milestoneId} contained files already present after merge, but ${stashRef} could not be dropped and remains as a backup.`,
      stashRef,
      resolution: dropped ? "already-present-dropped" : "already-present-preserved",
      collidedPaths,
    };
  }

  return {
    restored: false,
    needsManualRecovery: false,
    message: `Preflight stash for milestone ${milestoneId} contained untracked files already present after merge. Keeping merged files and preserving ${stashRef} as a backup.`,
    stashRef,
    resolution: "already-present-preserved",
    collidedPaths,
  };
}

function findPreflightStashRef(basePath: string, milestoneId: string, stashMarker?: string): string | null {
  const markerPrefix = `gsd-preflight-stash:${milestoneId}:`;
  let fallbackRef: string | null = null;
  try {
    const list = execFileSync("git", ["stash", "list", "--format=%gd%x00%s"], {
      cwd: basePath,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf-8",
      env: GIT_NO_PROMPT_ENV,
    });
    for (const line of list.split("\n")) {
      const [ref, subject] = line.split("\x00");
      if (!ref || !subject) continue;
      if (stashMarker && subject.includes(stashMarker)) return ref;
      if (!fallbackRef && subject.includes(markerPrefix)) fallbackRef = ref;
    }
  } catch (err) {
    logWarning("preflight", `stash list failed before restore: ${err instanceof Error ? err.message : String(err)}`);
  }
  return fallbackRef;
}

/**
 * Check the working tree for dirty files before a milestone merge.
 *
 * Clean tree path: O(1) — returns immediately with stashPushed=false.
 *
 * Dirty tree path:
 *  1. Emits a warning notification via the provided `notify` callback.
 *  2. Runs `git stash push --include-untracked -m "gsd-preflight-stash"`.
 *  3. Returns stashPushed=true so the caller knows to call postflightPopStash.
 *
 * Any stash error is logged but does NOT throw — the merge proceeds regardless.
 */
export function preflightCleanRoot(
  basePath: string,
  milestoneId: string,
  notify: (message: string, level: "info" | "warning" | "error") => void,
): PreflightResult {
  // Fast-path: clean tree — nothing to do
  let isDirty = false;
  try {
    isDirty = nativeHasChanges(basePath);
  } catch (err) {
    // If the status check itself fails, treat as clean and let the merge decide
    logWarning("preflight", `clean-root status check failed: ${err instanceof Error ? err.message : String(err)}`);
    return { stashPushed: false, summary: "" };
  }

  if (!isDirty) {
    return { stashPushed: false, summary: "" };
  }

  const conflictProbe = probeGitConflictState(basePath);
  if (conflictProbe.status === "unknown") {
    const msg =
      `Unable to verify unresolved Git conflicts before milestone ${milestoneId} merge. ` +
      `Resolve Git/worktree state manually before resuming auto-mode.`;
    notify(msg, "error");
    return {
      stashPushed: false,
      blocked: true,
      blockedReason: "unmerged-conflicts-eval-failed",
      conflictedPaths: null,
      summary: msg,
    };
  }
  if (conflictProbe.status === "dirty" && conflictProbe.unmerged.length > 0) {
    const conflictedPaths = conflictProbe.unmerged;
    const msg =
      `Working tree has unresolved Git conflicts before milestone ${milestoneId} merge: ` +
      `${conflictedPaths.join(", ")}. Resolve these files manually before resuming auto-mode.`;
    notify(msg, "error");
    return {
      stashPushed: false,
      blocked: true,
      blockedReason: "unmerged-conflicts",
      conflictedPaths,
      summary: msg,
    };
  }

  const overlappingPaths = findOverlappingDirtyMilestonePaths(basePath, milestoneId);
  if (overlappingPaths === null) {
    const msg =
      `Unable to verify dirty-path overlap for milestone ${milestoneId}. ` +
      `Resolve Git/worktree state manually before resuming auto-mode.`;
    notify(msg, "error");
    return {
      stashPushed: false,
      blocked: true,
      blockedReason: "dirty-overlap-eval-failed",
      overlappingPaths: null,
      summary: msg,
    };
  }
  if (overlappingPaths && overlappingPaths.length > 0) {
    const msg =
      `Working tree has uncommitted files that overlap milestone ${milestoneId} changes: ` +
      `${overlappingPaths.join(", ")}. Commit, stash, or discard those files before resuming auto-mode.`;
    notify(msg, "error");
    return {
      stashPushed: false,
      blocked: true,
      blockedReason: "dirty-overlap",
      overlappingPaths,
      summary: msg,
    };
  }

  if (process.platform === "win32") {
    const reservedUntracked = listUntrackedPaths(basePath).filter(hasWindowsReservedBasename);
    if (reservedUntracked.length > 0) {
      const reservedList = reservedUntracked.join(", ");
      const msg = `Auto-stash blocked before milestone ${milestoneId} merge: untracked Windows reserved device name(s): ${reservedList}`;
      logWarning("preflight", msg);
      notify(`Auto-stash skipped before milestone ${milestoneId} merge — reserved Windows device name(s) detected: ${reservedList}`, "warning");
      return { stashPushed: false, summary: `stash-skipped-reserved-device-names: ${reservedList}` };
    }
  }

  // Warn the user before stashing
  const warnMsg = `Working tree has uncommitted changes before milestone ${milestoneId} merge. Auto-stashing to allow clean merge (stash will be restored after merge).`;
  notify(warnMsg, "warning");

  // Push the stash
  try {
    const stashMarker = `gsd-preflight-stash:${milestoneId}:${process.pid}:${Date.now()}:${process.hrtime.bigint().toString(36)}`;
    execFileSync("git", ["stash", "push", "--include-untracked", "-m", `gsd-preflight-stash [${stashMarker}]`], {
      cwd: basePath,
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf-8",
      env: GIT_NO_PROMPT_ENV,
    });
    const stashCreated = findPreflightStashRef(basePath, milestoneId, stashMarker) !== null;
    return {
      stashPushed: stashCreated,
      stashMarker: stashCreated ? stashMarker : undefined,
      summary: stashCreated
        ? `Stashed uncommitted changes before merge (milestone ${milestoneId}).`
        : `No stashable changes found before merge (milestone ${milestoneId}).`,
    };
  } catch (err) {
    // Stash failure is non-fatal — log and let the merge attempt proceed
    const msg = `git stash push failed before merge of milestone ${milestoneId}: ${err instanceof Error ? err.message : String(err)}`;
    logWarning("preflight", msg);
    notify(`Auto-stash failed before milestone ${milestoneId} merge — proceeding anyway. ${msg}`, "warning");
    return { stashPushed: false, summary: `stash-push-failed: ${msg}` };
  }
}

function safeRestorePath(root: string, path: string): boolean {
  if (!path.split("/").every(part => isSafePathSegment(part)) || /[\u0085\u2028\u2029]/.test(path)) return false;
  const file = join(root, path);
  return !nonPlainStatePath(root, file) && isStrictlyBelow(join(root, ".gsd"), file);
}

const displayPath = (path: string, keepLayout = false) => path.replace(/[\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]/gu,
  c => keepLayout && (c === "\n" || c === "\t") ? c : `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
const databaseFamily = (name: string) => /^(.*\.db)(?:-(?:wal|shm|journal))?$/i.exec(name)?.[1].toLowerCase();

function mergedPlanningFile(path: string, milestoneId: string): boolean {
  const [, layout, dir = ""] = path.split("/");
  const own = layout === "milestones" ? dir === milestoneId
    : layout === "phases" && phaseDirMatchesMilestoneId(dir, milestoneId, milestoneIdToPhaseNum(milestoneId));
  return own && PLANNING_ARTIFACT_SUFFIXES.some(s => path.endsWith(`-${s}.md`));
}

/**
 * Restore stashed changes after a milestone merge completes.
 *
 * Only called when preflightCleanRoot returned stashPushed=true.
 * Any pop error (e.g. conflict) is logged and notified but does NOT throw —
 * the merge already completed successfully. Callers must treat
 * needsManualRecovery=true as a dirty workspace stop, not a clean completion.
 */
export function postflightPopStash(
  basePath: string,
  milestoneId: string,
  stashMarker: string | undefined,
  notify: (message: string, level: "info" | "warning" | "error") => void,
): PostflightResult {
  let stashRef: string | null = null;
  let stagedId: string | undefined;
  try {
    stashRef = findPreflightStashRef(basePath, milestoneId, stashMarker);
    if (!stashRef) {
      const msg = `No matching GSD preflight stash found for milestone ${milestoneId}; leaving stash list untouched.`;
      logWarning("preflight", msg);
      notify(msg, "warning");
      return {
        restored: false,
        needsManualRecovery: true,
        message: msg,
      };
    }
    const [id, parent, index, untracked] = gitText(basePath, ["rev-list", "--parents", "-1", stashRef]).trim().split(" ");
    stagedId = id;
    if (parent && index) {
      let partial = false;
      const files = new Map<string, { source: string; oid: string }>();
      const original = new Map<string, string>();
      // Raw records give the exact path and both blob IDs. The working copy takes precedence over the index.
      for (const source of [index, id]) {
        const raw = readZeroDelimitedPaths(gitText(basePath, ["-c", "diff.relative=false", "diff", "--raw", "--no-renames", "--no-abbrev", "-z", parent, source]));
        if (source === index && !raw.length) stagedId = undefined;
        for (let i = 0; i < raw.length; i += 2) {
          const [oldMode, mode, old, oid] = raw[i].split(" "), path = raw[i + 1];
          if (source === id && files.has(path) && files.get(path)?.oid !== oid) partial = true;
          original.set(path, oldMode.startsWith(":100") ? old : "");
          if (mode !== "000000") files.set(path, { source, oid: mode.startsWith("100") ? oid : "" });
        }
      }
      const extra = untracked ? gitText(basePath, ["ls-tree", "--full-tree", "-rz", untracked]) : "";
      for (const entry of readZeroDelimitedPaths(extra)) {
        const tab = entry.indexOf("\t"), [mode, , oid] = entry.slice(0, tab).split(" ");
        files.set(entry.slice(tab + 1), { source: untracked, oid: mode.startsWith("100") ? oid : "" });
      }
      const stashPaths = [...files.keys(), ...original.keys()];
      if (stashPaths.length > 0 && stashPaths.every(isGsdOwnedPath) && !gitText(basePath, ["rev-parse", "--show-prefix"]).trim()) {
        const groups = new Map<string, string[]>();
        for (const path of files.keys()) {
          const key = databaseFamily(path) ?? path;
          groups.set(key, [...(groups.get(key) ?? []), path]);
        }
        // Accept a database family only as a unit, from one source, into an empty destination.
        const tracked = new Set(readZeroDelimitedPaths(gitText(basePath, ["ls-files", "-z", "--", ".gsd"])));
        const kept: string[] = [];
        let failed: string | undefined;
        const eligible = (paths: string[]) => {
          const first = paths[0], source = files.get(first)!.source;
          const unsafe = paths.find(p => !safeRestorePath(basePath, p) || !files.get(p)!.oid);
          if (unsafe) { failed ??= unsafe; return false; }
          const family = databaseFamily(basename(first)), dir = dirname(join(basePath, first));
          if (family && existsSync(dir) && readdirSync(dir).some(name => databaseFamily(name) === family)) {
            kept.push(...paths);
            return false;
          }
          if (paths.some(p => files.get(p)!.source !== source || dirname(p) !== dirname(first))) { failed ??= first; return false; }
          return true;
        };
        const stamp = (p: string) => {
          const s = lstatSync(join(basePath, p), { bigint: true, throwIfNoEntry: false });
          return s && `${s.ino}:${s.mtimeNs}:${s.size}`;
        };
        const candidates = [...groups.values()].filter(eligible);
        const before = new Map(candidates.flat().map(p => [p, stamp(p)]));
        const existing = [...before.keys()].filter(p => before.get(p));
        const hash = (...flags: string[]) => existing.length ? gitText(basePath, ["hash-object", ...flags, "--stdin-paths"],
          existing.map(p => JSON.stringify(p)).join("\n") + "\n").trim().split(/\r?\n/) : [];
        const filtered = hash(), raw = hash("--no-filters");
        for (const [i, path] of existing.entries()) {
          const disk = [filtered[i], raw[i]], same = disk.includes(files.get(path)!.oid);
          if (!same && disk.includes(original.get(path) ?? "")) continue;
          before.delete(path);
          if (!same) kept.push(path);
        }
        for (const source of [index, id, untracked]) {
          const paths = candidates.filter(g => before.has(g[0]) && files.get(g[0])!.source === source && eligible(g)).flat();
          if (failed || !paths.length) continue;
          const changed = paths.find(p => stamp(p) !== before.get(p));
          if (changed) { failed = changed; break; }
          try {
            gitText(basePath, ["-c", `core.hooksPath=${devNull}`, "--literal-pathspecs", "restore", "--worktree",
              `--source=${source}`, "--pathspec-from-file=-", "--pathspec-file-nul"], paths.join("\0") + "\0");
          } catch { failed = paths[0]; }
          failed = paths.find(p => !existsSync(join(basePath, p)) || stamp(p) === before.get(p)) ?? failed;
        }
        if (partial) throw new RestoreError(stagedRecovery(id, "different staged and working copies", !kept.length && !failed));
        if (failed) {
          const message = `Could not restore "${displayPath(failed)}" after milestone ${milestoneId} merge. ` +
            `Kept ${stashRef} for manual recovery. Run "git stash apply ${id}".`;
          logWarning("preflight", message);
          notify(message, "warning");
          return { restored: false, needsManualRecovery: true, message, stashRef, resolution: "manual-recovery" };
        }
        const conflicts = kept.filter(path => !(tracked.has(path) && mergedPlanningFile(path, milestoneId))
          && ![".gsd/gsd.db", ".gsd/unit-claims.db"].includes(databaseFamily(path) ?? "")
          && !GSD_RUNTIME_PATTERNS.some(p => p.endsWith("/") ? path.startsWith(p) : matchesGlob(path, p)));
        if (conflicts.length) {
          const [first] = conflicts, count = conflicts.length === 1 ? "one file" : `${conflicts.length} files (stash ${id})`;
          notify(`Kept the current version of ${count}. View the first local copy of "${displayPath(first)}" with git show ${files.get(first)!.oid}`, "info");
        }
        let dropped = true;
        try {
          execFileSync("git", ["stash", "drop", stashRef], {
            cwd: basePath,
            stdio: ["ignore", "pipe", "pipe"],
            encoding: "utf-8",
            env: GIT_NO_PROMPT_ENV,
          });
        } catch (err) {
          dropped = false;
          logWarning("preflight", `git stash drop ${stashRef} failed after skipping GSD metadata-only restore: ${err instanceof Error ? err.message : String(err)}`);
        }
        const msg = dropped
          ? `Skipped restoring GSD metadata-only preflight stash after milestone ${milestoneId} merge.`
          : `Skipped restoring GSD metadata-only preflight stash after milestone ${milestoneId} merge, but ${stashRef} could not be dropped and remains as a backup.`;
        notify(msg, dropped ? "info" : "warning");
        return {
          restored: true,
          needsManualRecovery: false,
          message: msg,
          stashRef,
          resolution: dropped ? "already-present-dropped" : "already-present-preserved",
        };
      }
    }
    if (!stagedId || !applyStagedStash(basePath, stashRef, stagedId)) gitText(basePath, ["stash", "apply", stashRef]);
    let dropWarning: string | null = null;
    try {
      execFileSync("git", ["stash", "drop", stashRef], {
        cwd: basePath,
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf-8",
        env: GIT_NO_PROMPT_ENV,
      });
    } catch (err) {
      dropWarning = stashDropWarning(id, err);
      logWarning("preflight", dropWarning.trim());
    }
    const msg = dropWarning ?? `Restored stashed changes after milestone ${milestoneId} merge.`;
    notify(msg, dropWarning ? "warning" : "info");
    return {
      restored: true,
      needsManualRecovery: false,
      message: msg,
      stashRef,
      resolution: "applied",
    };
  } catch (err) {
    if (stashRef && !stagedId) {
      const reconciled = reconcileAlreadyPresentUntrackedStash(basePath, milestoneId, stashRef, err);
      if (reconciled) {
        logWarning("preflight", reconciled.message);
        notify(reconciled.message, reconciled.resolution === "already-present-preserved" ? "warning" : "info");
        return reconciled;
      }
    }
    // Apply conflicts mean the merged code collides with the stashed changes.
    // Log a warning — the user needs to resolve manually, but the merge succeeded.
    const restoreHint = stashRef
      ? `Run "git stash apply ${stashRef}" manually to restore the correct stash, then "git stash drop ${stashRef}" after recovery.`
      : `Run "git stash list" to find the matching GSD preflight stash before restoring manually.`;
    const msg = stagedId ? stagedRecovery(stagedId, err) : `git stash apply ${stashRef ?? ""}`.trim() + ` failed after merge of milestone ${milestoneId}: ${displayPath(err instanceof Error ? err.message : String(err), true)}. ${restoreHint}`;
    logWarning("preflight", msg);
    notify(msg, "warning");
    return {
      restored: false,
      needsManualRecovery: true,
      message: msg,
      ...(stashRef ? { stashRef } : {}),
      resolution: "manual-recovery",
    };
  }
}
