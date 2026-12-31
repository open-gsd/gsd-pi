/**
 * GSD Quick Mode — /gsd quick <task>
 * Copyright (c) 2026 Jeremy McSpadden <jeremy@fluxlabs.net>
 *
 * Lightweight task execution with GSD guarantees (atomic commits, state
 * tracking) but without the full milestone/slice ceremony.
 *
 * Quick tasks live in `.gsd/quick/`.
 */

import type { ExtensionAPI, ExtensionCommandContext } from "@gsd/pi-coding-agent";
import { createHash } from "node:crypto";
import { hostname } from "node:os";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { isProcessAlive } from "../subagent/run-store.js";
import { withFileLockSync } from "./file-lock.js";
import { atomicWriteSync } from "./atomic-write.js";
import { QUICK_BRANCH_RE } from "./branch-patterns.js";
import { loadPrompt } from "./prompt-loader.js";
import { gsdRoot } from "./paths.js";
import { isSamePath, isStrictlyBelow } from "./safe-path.js";
import { GitServiceImpl, runGit, taskBranchArgs } from "./git-service.js";
import { loadEffectiveGSDPreferences } from "./preferences.js";
import { nativeBranchExists, nativeDetectMainBranch, nativeDiffNumstat } from "./native-git-bridge.js";
import { nativeHasStagedChanges, nativeIsRepo } from "./native-git-bridge.js";
import { whyNoTaskBranch } from "./task-branch.js";
import { resolveUokFlags } from "./uok/flags.js";

interface QuickRetry {
  pid: number;
  host: string;
  fingerprint: string;
}

interface QuickReturnState {
  retry?: QuickRetry;
  basePath: string;
  originalBranch: string;
  quickBranch: string;
  taskNum: number;
  slug: string;
  description: string;
  /** The session that owns the closeout. Absent in the state files of 1.23.0 and older. */
  sessionId?: string;
  /** What `gsd --session` needs to resume that session: it does not take an id. */
  sessionFile?: string;
  /** Reserved, but the quick branch is not made yet. */
  starting?: boolean;
  /** The user gave the task to this session: uncommitted work may be someone else's. */
  adopted?: boolean;
  /** The squash merge conflicted: the user finishes it by hand. */
  conflict?: boolean;
}

export interface QuickOptions {
  description: string;
  discuss: boolean;
  research: boolean;
  validate: boolean;
  full: boolean;
}

const QUICK_FLAG_RE = /(^|\s)--(discuss|research|validate|full)(?=\s|$)/g;

/** Parse composable right-sizing flags without including them in the task description. */
export function parseQuickArgs(raw: string): QuickOptions {
  const explicitFull = /(^|\s)--full(?=\s|$)/.test(raw);
  const discuss = explicitFull || /(^|\s)--discuss(?=\s|$)/.test(raw);
  const research = explicitFull || /(^|\s)--research(?=\s|$)/.test(raw);
  const validate = explicitFull || /(^|\s)--validate(?=\s|$)/.test(raw);
  const description = raw.replace(QUICK_FLAG_RE, " ").replace(/\s+/g, " ").trim();

  return {
    description,
    discuss,
    research,
    validate,
    full: explicitFull || (discuss && research && validate),
  };
}

/** Build the optional pipeline instructions injected into the quick-task prompt. */
export function buildQuickQualityInstructions(
  options: QuickOptions,
  taskDir: string,
  taskNum: number,
): string {
  if (!options.discuss && !options.research && !options.validate) return "";

  const planPath = `${taskDir}/${taskNum}-PLAN.md`;
  const lines = [
    "## Right-sized quality pipeline",
    "",
    "Complete the enabled pre-execution stages before editing, then complete any post-execution stage before writing the summary.",
  ];

  if (options.discuss) {
    lines.push(
      "",
      "### Discussion",
      "Before planning, identify material ambiguities or design choices. Ask focused questions and wait for the user's answers when a choice could change the outcome; otherwise state the assumptions you will use.",
    );
  }

  if (options.research) {
    lines.push(
      "",
      "### Research",
      `Before planning, use a scout subagent to investigate relevant code, implementation approaches, and pitfalls. Summarize the findings and chosen approach in \`${taskDir}/${taskNum}-RESEARCH.md\`.`,
    );
  }

  lines.push(
    "",
    "### Plan",
    `Write a concise implementation plan with verification steps to \`${planPath}\` before editing.`,
  );

  if (options.validate) {
    lines.push(
      "Use a reviewer subagent to check that plan for correctness, completeness, scope, and test coverage. Address its findings before execution.",
      "",
      "### Post-execution verification",
      "After implementation, use a tester or reviewer subagent to verify the finished work independently. Fix any findings and rerun the relevant checks before writing the quick-task summary.",
    );
  }

  return lines.join("\n");
}

const pendingQuickReturnMisses = new Map<string, string>();

// ─── Quick Task Helpers ───────────────────────────────────────────────────────

/**
 * Generate a URL-friendly slug from a description.
 * Lowercase, hyphens, max 40 chars.
 */
function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40)
    .replace(/-$/, "");
}

/**
 * Determine the next quick task number by scanning existing directories.
 */
function getNextTaskNum(quickDir: string): number {
  if (!existsSync(quickDir)) return 1;
  try {
    const entries = readdirSync(quickDir, { withFileTypes: true });
    let max = 0;
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const match = entry.name.match(/^(\d+)-/);
      if (match) {
        const num = parseInt(match[1], 10);
        if (num > max) max = num;
      }
    }
    return max + 1;
  } catch {
    return 1;
  }
}

/**
 * Ensure the quick task directory structure exists.
 * Returns the task directory path.
 */
function ensureQuickDir(basePath: string, taskNum: number, slug: string): string {
  const quickDir = join(gsdRoot(basePath), "quick");
  const taskDir = join(quickDir, `${taskNum}-${slug}`);
  mkdirSync(taskDir, { recursive: true });
  return taskDir;
}

function isRuntimePath(path: string): boolean {
  return path === ".gsd" || path.startsWith(".gsd/");
}

export function parseQuickBranchName(branch: string): { taskNum: number; slug: string } | null {
  if (!QUICK_BRANCH_RE.test(branch)) return null;
  const rest = branch.slice("gsd/quick/".length);
  const match = rest.match(/^(\d+)-(.+)$/);
  if (!match) return null;
  return { taskNum: Number.parseInt(match[1], 10), slug: match[2] };
}

function resolveQuickReturnTargetBranch(basePath: string): string | null {
  try {
    const detected = nativeDetectMainBranch(basePath);
    if (detected && nativeBranchExists(basePath, detected)) return detected;
  } catch {
    // Fall through to conventional branch names.
  }
  for (const candidate of ["main", "master"]) {
    if (nativeBranchExists(basePath, candidate)) return candidate;
  }
  return null;
}

function quickBranchHasProductDiff(basePath: string, originalBranch: string, quickBranch: string): boolean {
  return nativeDiffNumstat(basePath, originalBranch, quickBranch)
    .map((entry) => entry.path)
    .some((path) => path && !isRuntimePath(path));
}

export function inferQuickReturnFromBranch(basePath: string): QuickReturnState | null {
  try {
    const gitPrefs = loadEffectiveGSDPreferences(basePath)?.preferences?.git ?? {};
    const git = new GitServiceImpl(basePath, gitPrefs);
    const quickBranch = git.getCurrentBranch();
    const parsed = parseQuickBranchName(quickBranch);
    if (!parsed) return null;

    const originalBranch = resolveQuickReturnTargetBranch(basePath);
    if (!originalBranch || originalBranch === quickBranch) return null;
    if (!quickBranchHasProductDiff(basePath, originalBranch, quickBranch)) return null;

    return {
      basePath,
      originalBranch,
      quickBranch,
      taskNum: parsed.taskNum,
      slug: parsed.slug,
      description: parsed.slug.replace(/-/g, " "),
    };
  } catch {
    return null;
  }
}

export interface StrandedQuickBranch {
  quickBranch: string;
  originalBranch: string;
  taskNum: number;
  slug: string;
}

/** The task that "Merge quick task" would close out. A session may still run it. */
export function detectStrandedQuickBranch(basePath: string): StrandedQuickBranch | null {
  return readOpenState(basePath) ?? inferQuickReturnFromBranch(basePath);
}

function isPathInside(parent: string, child: string): boolean {
  const rel = relative(parent, child);
  return rel === "" || (!!rel && !rel.startsWith("..") && !isAbsolute(rel));
}

function isExternalGsdRoot(basePath: string, root: string): boolean {
  try {
    return !isPathInside(realpathSync(basePath), realpathSync(root));
  } catch {
    return !isPathInside(basePath, root);
  }
}

export function buildQuickCommitInstruction(basePath: string, root: string): string {
  const externalState = isExternalGsdRoot(basePath, root);
  if (externalState) {
    return [
      "Commit repo changes atomically, but do not stage or commit `.gsd/quick/...`:",
      "   - `.gsd/` resolves outside this git repository, so Git cannot stage quick-task summary files from the project repo.",
      "   - Write the quick summary file directly at the requested path; that file is persisted by GSD external state.",
      "   - Stage and commit only implementation/test/docs files that live inside the repository.",
      "   - If the task only writes quick-task research/summary files and no repository files changed, do not run `git commit`; report that there was nothing in the project repo to commit.",
    ].join("\n");
  }

  return [
    "Commit your changes atomically:",
    "   - Use conventional commit messages (feat:, fix:, refactor:, etc.)",
    "   - Stage only relevant files — never commit secrets or runtime files.",
    "   - Commit logical units separately if the task involves distinct changes.",
    "   - Quick tasks run outside the auto-mode lifecycle — there is no system auto-commit, so commit directly here.",
  ].join("\n");
}

function readHeadBranchName(basePath: string): string | null {
  try {
    const gitPath = join(basePath, ".git");
    if (!existsSync(gitPath)) return null;

    let headPath: string;
    if (lstatSync(gitPath).isDirectory()) {
      headPath = join(gitPath, "HEAD");
    } else {
      const gitFile = readFileSync(gitPath, "utf-8").trim();
      if (!gitFile.startsWith("gitdir: ")) return null;
      headPath = join(resolve(basePath, gitFile.slice("gitdir: ".length)), "HEAD");
    }

    const head = readFileSync(headPath, "utf-8").trim();
    if (!head.startsWith("ref: refs/heads/")) return null;
    return head.slice("ref: refs/heads/".length);
  } catch {
    return null;
  }
}

function quickReturnStatePath(basePath: string): string {
  return join(gsdRoot(basePath), "runtime", "quick-return.json");
}

function writeReturnState(state: QuickReturnState): void {
  atomicWriteSync(quickReturnStatePath(state.basePath), JSON.stringify(state) + "\n");
}

/** The state file still holds what this session wrote. */
function holdsReturnState(state: QuickReturnState): boolean {
  return readReturnState(state.basePath)?.sessionId === state.sessionId;
}

function clearReturnState(state: QuickReturnState): void {
  if (!holdsReturnState(state)) return;
  rmSync(quickReturnStatePath(state.basePath), { force: true });
  if (state.retry && state.sessionId) retireRetryVeto(state.basePath, state.sessionId, state.retry);
}

/**
 * True when the saved task belongs to the Git repository of `basePath`, in this checkout or in a
 * worktree. Several clones can share one state folder, so the task can also belong to another one:
 * then GSD starts no Git in its folder and leaves the state as it is. Starts Git only in `basePath`.
 */
function isTaskOfRepository(state: QuickReturnState, basePath: string): boolean {
  if (isSamePath(state.basePath, basePath)) return true;
  try {
    let top = realpathSync.native(state.basePath);
    while (!lstatSync(join(top, ".git"), { throwIfNoEntry: false })) {
      if (dirname(top) === top) return false;
      top = dirname(top);
    }
    const git = join(top, ".git");
    const link = lstatSync(git).isFile() ? /^gitdir: (.+?)\s*$/.exec(readFileSync(git, "utf8")) : null;
    const gitDir = link ? resolve(top, link[1]!) : git;
    const common = runGit(basePath, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    return isSamePath(gitDir, common) || isStrictlyBelow(join(common, "worktrees"), gitDir, "read");
  } catch {
    return false; // The folder is gone or cannot be read, or this is no repository.
  }
}

function isInCheckout(state: QuickReturnState, basePath: string): boolean {
  if (!isTaskOfRepository(state, basePath)) return false;
  const [here, saved] = [basePath, state.basePath]
    .map((dir) => runGit(dir, ["rev-parse", "--show-toplevel"], { allowFailure: true }));
  return here !== "" && here === saved;
}

/** What a session that must leave the task alone tells the user (#3307). */
function openTaskMessage(state: QuickReturnState, basePath: string): string {
  if (state.conflict && isTaskOfRepository(state, basePath) && nativeBranchExists(state.basePath, state.quickBranch)) {
    return `The merge of quick task Q${state.taskNum} into ${state.originalBranch} has a conflict in ${state.basePath}. First solve `
      + `the conflict and commit the result. After that, delete the quick branch: git branch -D ${state.quickBranch}`;
  }
  return `Quick task Q${state.taskNum} on ${state.quickBranch} is not finished. Nothing was changed. If its session no longer runs, `
    + (state.sessionFile && existsSync(state.sessionFile) ? `resume it: gsd --session "${state.sessionFile}", or ` : "")
    + `merge the task: /gsd and "Merge quick task", or without a screen: gsd headless cleanup quick.`
    + (isInCheckout(state, basePath) ? "" : ` Do that in ${state.basePath}. If that is not a checkout of this project, `
      + `delete ${quickReturnStatePath(basePath)}.`);
}

/** Take the project's only quick-task slot before the checkout moves. */
function reserveReturnState(state: QuickReturnState): void {
  if (!state.originalBranch) throw new Error("the checkout is not on a branch. Switch to a branch first.");
  const statePath = quickReturnStatePath(state.basePath);
  const inferred = readOpenState(state.basePath) || existsSync(statePath) ? null : inferQuickReturnFromBranch(state.basePath);
  if (inferred) throw new Error(openTaskMessage(inferred, state.basePath));
  mkdirSync(join(gsdRoot(state.basePath), "runtime"), { recursive: true });
  try {
    writeFileSync(statePath, JSON.stringify(state) + "\n", { flag: "wx" });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    const open = readReturnState(state.basePath);
    throw new Error(open ? openTaskMessage(open, state.basePath) : `cannot read ${statePath}. Delete it when no quick task runs.`);
  }
}

function readReturnState(basePath: string): QuickReturnState | null {
  try {
    const parsed = JSON.parse(readFileSync(quickReturnStatePath(basePath), "utf-8")) as Partial<QuickReturnState>;
    if (
      typeof parsed.basePath === "string"
      && typeof parsed.originalBranch === "string"
      && typeof parsed.quickBranch === "string"
      && typeof parsed.taskNum === "number"
      && typeof parsed.slug === "string"
      && typeof parsed.description === "string"
    ) {
      return parsed as QuickReturnState;
    }
  } catch {
    // No persisted quick-return state
  }
  return null;
}

/** A task whose quick branch is gone has nothing left to merge: whoever comes next clears its state. */
function readOpenState(basePath: string): QuickReturnState | null {
  const state = readReturnState(basePath);
  if (!state || state.starting || !isTaskOfRepository(state, basePath)) return state;
  try {
    // Throws when the saved folder cannot be read: then nobody knows.
    if (runGit(state.basePath, ["for-each-ref", `refs/heads/${state.quickBranch}`])) return state;
  } catch {
    return state;
  }
  // A new task can have taken the slot since the read above.
  if (JSON.stringify(readReturnState(basePath)) === JSON.stringify(state)) {
    rmSync(quickReturnStatePath(basePath), { force: true });
  }
  return null;
}

function readPendingReturn(basePath: string): QuickReturnState | null {
  const saved = readOpenState(basePath);
  if (saved) return saved;
  const branch = readHeadBranchName(basePath);
  if (branch && branch === pendingQuickReturnMisses.get(basePath)) return null;

  const inferred = inferQuickReturnFromBranch(basePath);
  if (!inferred && branch) pendingQuickReturnMisses.set(basePath, branch);
  return inferred;
}

function hasStagedChanges(basePath: string): boolean {
  return nativeHasStagedChanges(basePath);
}

function isGitOpsEnabled(): boolean {
  const prefs = loadEffectiveGSDPreferences()?.preferences;
  return resolveUokFlags(prefs).gitops;
}

// An isolated task has one owner in quick-return.json. Without a quick
// branch, keep a per-task claim in the worktree's Git directory instead.
const localClaims = new Map<string, { basePath: string; marker: string; contents: string }>();

/** Preserve all 64 bits of NTFS file IDs in the retry fingerprint. */
export function quickDirectoryIdentity({ dev, ino }: { dev: bigint; ino: bigint }): string {
  return `${dev}:${ino}`;
}

function canonicalQuickPath(path: string): string {
  const resolved = realpathSync.native(path);
  return process.platform === "win32" ? resolved.replace(/^[a-z]:/, drive => drive.toUpperCase()) : resolved;
}

function retryVeto(gitDir: string, sessionId: string, retry: QuickRetry): string {
  const key = createHash("sha256").update(JSON.stringify([sessionId, retry.fingerprint])).digest("hex");
  return join(gitDir, "gsd-quick-disabled-" + key);
}

function retireRetryVeto(basePath: string, sessionId: string, retry: QuickRetry): void {
  const gitDir = runGit(basePath, ["rev-parse", "--absolute-git-dir"], { allowFailure: true });
  if (!gitDir) return;
  const veto = retryVeto(gitDir, sessionId, retry);
  if (lstatSync(veto, { throwIfNoEntry: false })?.isFile() && readFileSync(veto, "utf8") === retry.fingerprint) {
    rmSync(veto, { force: true });
  }
}

/** A saved session can reopen under another PID before the next agent_end. */
export function refreshQuickOwner(basePath: string, sessionId: string | undefined): void {
  if (!sessionId) return;
  let root: string;
  try {
    root = gsdRoot(basePath);
  } catch {
    // A session may start outside a project, including in the user's home.
    return;
  }
  if (!existsSync(join(root, "quick"))) return;
  const gitDir = runGit(basePath, ["rev-parse", "--absolute-git-dir"], { allowFailure: true });
  if (!gitDir) return;
  const returnPath = quickReturnStatePath(basePath);
  const markers = readdirSync(gitDir).filter(name => /^gsd-quick-\d+\.json$/.test(name)).map(name => join(gitDir, name));
  for (const marker of [returnPath, ...markers]) {
    const isolated = marker === returnPath;
    const read = () => {
      try {
        if (!lstatSync(marker).isFile()) return;
        const contents = readFileSync(marker, "utf8");
        const record = JSON.parse(contents);
        // The session may start at the project root before worktree re-entry.
        if (record.sessionId !== sessionId || (isolated && !isTaskOfRepository(record, basePath))) return;
        const retry = isolated ? record.retry : record;
        if (retry?.host !== hostname()) return;
        if (retry.pid === process.pid) {
          // Reload discarded the in-memory claim, but not the process.
          if (!isolated) localClaims.set(sessionId, { basePath, marker, contents });
          return;
        }
        return { record, retry, contents };
      } catch { /* missing or unreadable records cannot authorize a retry */ }
    };
    const saved = read();
    if (!saved) continue;
    try {
      withFileLockSync(marker, () => {
        const current = read();
        if (!current) return; // A retry won. Only its new session may close out.
        const { record, retry } = current;
        if (isProcessAlive(retry.pid)) throw new Error("More than one process owns this session.");
        retry.pid = process.pid;
        const contents = JSON.stringify(record) + "\n";
        atomicWriteSync(marker, contents);
        if (!isolated) localClaims.set(sessionId, { basePath, marker, contents });
      }, { retries: 60 });
    } catch {
      // A failed refresh must never leave a dead PID as permission to retry.
      // Keep the branch return record intact, even if it cannot be replaced.
      const ownerDir = isolated ? runGit(saved.record.basePath, ["rev-parse", "--absolute-git-dir"]) : gitDir;
      const veto = retryVeto(ownerDir, sessionId, saved.retry);
      if (!existsSync(veto)) writeFileSync(veto, saved.retry.fingerprint, { flag: "wx" });
      if (!isolated) localClaims.set(sessionId, { basePath, marker, contents: saved.contents });
    }
  }
}

function readInactiveOwner(marker: string, isolated: boolean, gitDir: string, sessionId: string) {
  if (!lstatSync(marker, { throwIfNoEntry: false })?.isFile()) throw new Error("Missing quick task owner.");
  const current = JSON.parse(readFileSync(marker, "utf8"));
  const owner: QuickRetry | undefined = isolated ? current.retry : current;
  if (typeof current.sessionId !== "string" || !current.sessionId || current.sessionId === sessionId
    || !owner || !/^[a-f0-9]{64}$/.test(owner.fingerprint) || owner.host !== hostname()
    || isProcessAlive(owner.pid) || existsSync(retryVeto(gitDir, current.sessionId, owner))) {
    throw new Error("The previous owner is active or its status is unknown.");
  }
  return { current, owner };
}

function claimHeadlessQuick(
  pending: QuickReturnState,
  taskDir: string,
  branch: string,
  request: QuickOptions,
  isolated: boolean,
  resume: boolean,
): void {
  const { basePath, taskNum, sessionId, sessionFile } = pending;
  if (!sessionId) throw new Error("Missing quick session.");
  const gitDir = runGit(basePath, ["rev-parse", "--absolute-git-dir"]);
  const returnPath = quickReturnStatePath(basePath);
  const marker = isolated ? returnPath : join(gitDir, `gsd-quick-${taskNum}.json`);
  // Do not contend with a live owner's closeout. Recheck under the lock.
  const previous = resume ? readInactiveOwner(marker, isolated, gitDir, sessionId) : undefined;

  withFileLockSync(marker, () => {
    const checkout = canonicalQuickPath(basePath);
    const repo = lstatSync(gitDir, { bigint: true });
    const dir = lstatSync(taskDir, { bigint: true });
    if (!dir.isDirectory() || runGit(basePath, ["symbolic-ref", "--short", "HEAD"]) !== branch) {
      throw new Error("An attached branch and original task directory are required.");
    }
    const state = isolated ? readReturnState(basePath) : null;
    if (isolated) {
      if (!state || !state.sessionId || (resume && state.sessionId === sessionId) || state.starting || state.conflict || canonicalQuickPath(state.basePath) !== checkout
        || state.taskNum !== taskNum || state.slug !== pending.slug || state.description !== request.description
        || state.quickBranch !== branch || branch !== pending.quickBranch || state.originalBranch === branch
        || (!resume && (state.sessionId !== sessionId || state.retry))) {
        throw new Error("Inconsistent quick branch return state.");
      }
    } else if (QUICK_BRANCH_RE.test(branch) || lstatSync(returnPath, { throwIfNoEntry: false })) {
      throw new Error("An isolated quick task may still be open.");
    }

    const head = runGit(basePath, ["rev-parse", "HEAD"]);
    const target = state && runGit(basePath, ["rev-parse", "--verify", `refs/heads/${state.originalBranch}`]);
    const fingerprint = (record: QuickReturnState | null) => createHash("sha256").update(JSON.stringify([
      checkout, canonicalQuickPath(gitDir), quickDirectoryIdentity(repo), canonicalQuickPath(taskDir), quickDirectoryIdentity(dir),
      taskNum, branch, head, request, target,
      record && { ...record, basePath: checkout, retry: undefined },
    ])).digest("hex");

    if (previous) {
      const matches = readdirSync(join(gsdRoot(basePath), "quick")).filter(name => name.startsWith(`${taskNum}-`));
      if (matches.length !== 1) throw new Error("Ambiguous quick task directory.");
      if (lstatSync(join(taskDir, `${taskNum}-SUMMARY.md`), { throwIfNoEntry: false })) throw new Error("A summary already exists.");
      const status = ["status", "--porcelain", "--untracked-files=all", "--", ":/"];
      const top = canonicalQuickPath(runGit(basePath, ["rev-parse", "--show-toplevel"]));
      const taskPath = canonicalQuickPath(taskDir);
      if (isPathInside(top, taskPath)) {
        status.push(`:(top,exclude,literal)${relative(top, taskPath).replaceAll("\\", "/")}/`);
      }
      const changes = runGit(basePath, status);
      if (changes) {
        const exclude = runGit(basePath, ["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"]);
        throw new Error(`Review uncommitted changes before retrying:\n${changes}\n`
          + `Keep HEAD unchanged. For untracked local files you want Git to ignore, add their paths to "${exclude}". `
          + "Preserve any other changes outside this checkout, then run the same command again.");
      }
      const { current, owner } = readInactiveOwner(marker, isolated, gitDir, sessionId);
      if (current.sessionId !== previous.current.sessionId || owner.pid !== previous.owner.pid
        || (state && JSON.stringify(current) !== JSON.stringify(state)) || owner.fingerprint !== fingerprint(state)) {
        throw new Error("The previous owner is active or the host, task, flags, branch or commit changed.");
      }
      // Transfer closeout together with the new retry details in one atomic
      // write. As with manual adoption, never auto-commit someone else's edits.
      if (state) {
        state.sessionId = sessionId;
        state.sessionFile = sessionFile;
        state.adopted = true;
      }
    }
    const retry = { pid: process.pid, host: hostname(), fingerprint: fingerprint(state) };
    if (state) {
      writeReturnState({ ...state, retry });
    } else {
      const contents = JSON.stringify({ ...retry, sessionId });
      if (resume) atomicWriteSync(marker, contents);
      else writeFileSync(marker, contents, { flag: "wx", mode: 0o600 });
      localClaims.set(sessionId, { basePath, marker, contents });
    }
  }, { retries: 0 });
}

/**
 * Squash-merge the pending quick task. Only the session that owns it does so by
 * itself; `adopt` is the user's word that the owner is gone. Throws, and keeps
 * the branch and the state, when the task is not closed out (#3307).
 */
export function cleanupQuickBranch(
  basePath = process.cwd(),
  { sessionId, adopt }: { sessionId?: string; adopt?: boolean } = {},
): boolean {
  const claim = sessionId && localClaims.get(sessionId);
  if (sessionId && claim && canonicalQuickPath(claim.basePath) === canonicalQuickPath(basePath)) {
    localClaims.delete(sessionId);
    if (lstatSync(claim.marker, { throwIfNoEntry: false })?.isFile()
      && readFileSync(claim.marker, "utf8") === claim.contents) {
      rmSync(claim.marker, { force: true });
      retireRetryVeto(basePath, sessionId, JSON.parse(claim.contents));
    }
  }
  // Serialize a manual merge or an old session's closeout with a retry.
  const close = () => finishPendingQuick(basePath, sessionId, adopt);
  return readReturnState(basePath)?.retry
    ? withFileLockSync(quickReturnStatePath(basePath), close, { retries: 60 })
    : close();
}

function finishPendingQuick(basePath: string, sessionId?: string, adopt?: boolean): boolean {
  let state = readPendingReturn(basePath);
  if (!state) return false;
  const here = isInCheckout(state, basePath);
  if (!here || !sessionId || state.sessionId !== sessionId) {
    if (!here || !adopt) throw new Error(openTaskMessage(state, basePath));
    const previous = state;
    state = { ...state, sessionId, sessionFile: undefined, starting: undefined, retry: undefined, adopted: true };
    mkdirSync(join(gsdRoot(state.basePath), "runtime"), { recursive: true });
    writeReturnState(state);
    if (previous.retry && previous.sessionId) retireRetryVeto(previous.basePath, previous.sessionId, previous.retry);
  }

  const { basePath: repoPath, taskNum, quickBranch, originalBranch } = state;
  const unmerged = () => runGit(repoPath, ["ls-files", "-u", ":/"], { allowFailure: true }) !== "";
  const unmergedBefore = unmerged();
  try {
    return closeOutQuickBranch(state, adopt ? undefined : () =>
      whyNoTaskBranch(basePath, "commits and merges a quick task by itself only with the project's yes."));
  } catch (err) {
    // Unmerged paths from before the closeout are not this task's conflict.
    state.conflict ||= !unmergedBefore && unmerged();
    if (state.conflict && holdsReturnState(state)) writeReturnState(state);
    throw new Error(state.conflict ? openTaskMessage(state, basePath)
      : `Quick task Q${taskNum} is not closed out into ${originalBranch}: ${err instanceof Error ? err.message : String(err)} `
        + "Solve this, and gsd tries again at the end of the next turn of this session. You can also merge "
        + `the task again (/gsd and "Merge quick task", or gsd headless cleanup quick), or merge ${quickBranch} yourself and then delete it.`);
  }
}

/** `whyNot` gives the reason to leave an open branch as it is. The user's own merge has none. */
function closeOutQuickBranch(state: QuickReturnState, whyNot?: () => string | undefined): boolean {
  const repoPath = state.basePath;
  const gitPrefs = loadEffectiveGSDPreferences()?.preferences?.git ?? {};
  const git = new GitServiceImpl(repoPath, gitPrefs);
  // No branch: killed after the branch delete, or before the branch was made.
  if (!isGitOpsEnabled() || !nativeBranchExists(repoPath, state.quickBranch)) {
    clearReturnState(state);
    return false;
  }
  if (state.conflict) throw new Error("conflict");
  const reason = whyNot?.();
  if (reason) throw new Error(reason);

  // Killed between merge and commit: the index already holds the squash.
  const squashed = hasStagedChanges(repoPath) && git.getCurrentBranch() === state.originalBranch
    && runGit(repoPath, ["merge-tree", "--write-tree", "HEAD", state.quickBranch], { allowFailure: true })
      === (runGit(repoPath, ["write-tree"], { allowFailure: true }) || null);

  // Uncommitted work may be anyone's after a crash: a takeover never commits it.
  if (!state.adopted && git.getCurrentBranch() === state.quickBranch) {
    try {
      git.autoCommit("quick-task", `Q${state.taskNum}`, []);
    } catch {
      // Best-effort: quick work may already be committed.
    }
  }
  if (!squashed && hasStagedChanges(repoPath)) {
    throw new Error(`${repoPath} has staged changes. Commit or unstage them.`);
  }

  if (git.getCurrentBranch() !== state.originalBranch) {
    runGit(repoPath, ["checkout", state.originalBranch]);
  }

  if (!squashed) runGit(repoPath, ["merge", "--squash", state.quickBranch]);

  if (hasStagedChanges(repoPath)) {
    runGit(repoPath, ["commit", "-m", `quick(Q${state.taskNum}): ${state.slug}`]);
  }

  runGit(repoPath, ["branch", "-D", state.quickBranch]);
  clearReturnState(state);
  return true;
}

// ─── Main Handler ─────────────────────────────────────────────────────────────

export async function handleQuick(
  args: string,
  ctx: ExtensionCommandContext,
  pi: ExtensionAPI,
): Promise<void> {
  const basePath = process.cwd();
  const root = gsdRoot(basePath);

  // Validate: .gsd/ must exist
  if (!existsSync(root)) {
    ctx.ui.notify(
      "No .gsd/ directory found. Run /gsd to initialize a project first.",
      "error",
    );
    return;
  }

  // Parse description and optional right-sizing flags from args
  const headless = process.env.GSD_HEADLESS === "1";
  const resume = /^--resume-task\s+([1-9]\d*)\s+(.+)$/s.exec(args);
  // Headless serializes a single multi-word argument with JSON quotes. An
  // option swallowed by those quotes must not silently start a fresh task.
  const hasRetryOption = /^"?(?:--(?:discuss|research|validate|full)\s+)*--resume-task(?=\s|=|"|$)/.test(args);
  if (hasRetryOption && (!headless || !resume || !Number.isSafeInteger(Number(resume[1])))) {
    ctx.ui.notify("Quick task did not start: use gsd headless quick --resume-task N [original flags] <original task>.", "error");
    return;
  }
  const quickOptions = parseQuickArgs(resume ? resume[2] : args);
  const { description } = quickOptions;
  if (resume && !description) {
    ctx.ui.notify("Quick task did not start: repeat the original task description.", "error");
    return;
  }
  if (!description) {
    ctx.ui.notify(
      "Usage: /gsd quick [--discuss] [--research] [--validate] [--full] <task description>\n\nExample: /gsd quick --validate fix login button not responding on mobile",
      "info",
    );
    return;
  }

  // Setup
  const quickDir = join(root, "quick");
  let taskNum = resume ? Number(resume[1]) : getNextTaskNum(quickDir);
  // Deleting .gsd/quick does not free numbers still claimed in this worktree.
  if (headless && !resume) {
    const gitDir = runGit(basePath, ["rev-parse", "--absolute-git-dir"], { allowFailure: true });
    while (gitDir && lstatSync(join(gitDir, `gsd-quick-${taskNum}.json`), { throwIfNoEntry: false })) {
      if (!Number.isSafeInteger(++taskNum)) {
        ctx.ui.notify("Quick task did not start: invalid quick task number.", "error");
        return;
      }
    }
  }
  const slug = slugify(description);
  const taskDirRel = `.gsd/quick/${taskNum}-${slug}`;
  const date = new Date().toISOString().split("T")[0];

  // Create git branch for the quick task (unless isolation:none — #3337)
  const gitPrefs = loadEffectiveGSDPreferences()?.preferences?.git ?? {};
  const git = new GitServiceImpl(basePath, gitPrefs);
  const branchName = `gsd/quick/${taskNum}-${slug}`;

  const { getIsolationMode } = await import("./preferences.js");
  const wantsBranch = getIsolationMode(basePath) !== "none" && isGitOpsEnabled();
  const isRepo = nativeIsRepo(basePath);
  if (wantsBranch && !isRepo) {
    ctx.ui.notify(
      "Branch isolation is enabled, but this directory is not a git repository. Working on the current branch. Run /gsd doctor to check your project setup.",
      "warning",
    );
  }
  const noBranch = wantsBranch && isRepo ? whyNoTaskBranch(basePath) : undefined;
  if (noBranch) ctx.ui.notify(noBranch, "warning");
  const usesBranch = wantsBranch && isRepo && noBranch === undefined;

  // Probe once, guarded (#2678): getCurrentBranch throws outside a repository,
  // and the old code called it unconditionally before the usesBranch check.
  let originalBranch = "";
  if (isRepo) {
    try {
      originalBranch = git.getCurrentBranch();
    } catch { /* keep "" — recorded as "(detached)" below */ }
  }

  const pending: QuickReturnState = {
    basePath, originalBranch, quickBranch: branchName, taskNum, slug, description,
    sessionId: ctx.sessionManager?.getSessionId?.(),
    sessionFile: ctx.sessionManager?.getSessionFile?.(),
    starting: true,
  };
  if (usesBranch && !resume) {
    try {
      reserveReturnState(pending);
    } catch (err) {
      // "did not start:" ends a headless run at once as blocked.
      ctx.ui.notify(`Quick task did not start: ${err instanceof Error ? err.message : String(err)}`, "error");
      return;
    }
  }
  const taskDir = resume ? join(quickDir, `${taskNum}-${slug}`) : ensureQuickDir(basePath, taskNum, slug);

  let branchCreated = false;
  if (usesBranch && !resume) {
    try {
      if (originalBranch !== branchName) {
        // Auto-commit any dirty state before switching
        try {
          if (isGitOpsEnabled()) {
            git.autoCommit("quick-task", `Q${taskNum}`, []);
          }
        } catch { /* nothing to commit — fine */ }

        const branchArgs = taskBranchArgs(basePath, branchName, originalBranch, git.getMainBranch());
        const startPoint = branchArgs[3];
        // When the quick branch is redirected off a stale task branch, the
        // squash-merge on closeout must return to the same base — merging a
        // base-branch-rooted quick branch back into the stale task branch
        // would drag the base's newer history into it.
        if (startPoint) {
          pending.originalBranch = startPoint;
          writeReturnState(pending);
        }
        runGit(basePath, branchArgs);
        writeReturnState({ ...pending, starting: undefined });
        branchCreated = true;
      }
    } catch (err) {
      // Branch creation failed — continue on current branch
      clearReturnState(pending);
      const message = err instanceof Error ? err.message : String(err);
      ctx.ui.notify(`Could not create branch ${branchName}: ${message}. Working on current branch.`, "warning");
    }
  }

  // Never re-run the call that failed inside the fallback (#2678):
  // getCurrentBranch itself throws outside a repository.
  const actualBranch = branchCreated ? branchName : (originalBranch || "(detached)");

  if (headless && (isRepo || resume)) {
    try {
      if (resume && usesBranch !== (actualBranch === branchName)) throw new Error("Branch isolation changed.");
      claimHeadlessQuick(pending, taskDir, actualBranch, quickOptions, usesBranch, !!resume);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      if (resume) {
        ctx.ui.notify(`Quick task ${taskNum} did not start: ${reason}`, "error");
        return;
      }
      ctx.ui.notify(`Quick task ${taskNum} cannot be resumed if interrupted: ${reason}`, "warning");
    }
  }

  // Notify user
  ctx.ui.notify(
    `Quick task ${taskNum}: ${description}\nDirectory: ${taskDirRel}\nBranch: ${actualBranch}`,
    "info",
  );

  // Build and dispatch the quick task prompt
  const summaryPath = `${taskDirRel}/${taskNum}-SUMMARY.md`;
  const prompt = loadPrompt("quick-task", {
    description,
    qualityInstructions: [
      resume ? "Resume the interrupted task. Inspect existing task artifacts before continuing. Preserve prior work and repeat all required checks." : "",
      buildQuickQualityInstructions(quickOptions, taskDirRel, taskNum),
    ].filter(Boolean).join("\n\n"),
    taskDir: taskDirRel,
    branch: actualBranch,
    summaryPath,
    commitInstruction: buildQuickCommitInstruction(basePath, root),
    date,
    taskNum: String(taskNum),
    slug,
  });

  pi.sendMessage(
    {
      customType: "gsd-quick-task",
      content: prompt,
      display: false,
    },
    { triggerTurn: true },
  );
}
