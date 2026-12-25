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
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { atomicWriteSync } from "./atomic-write.js";
import { QUICK_BRANCH_RE } from "./branch-patterns.js";
import { parseUtcPsStart } from "./coordination-same-machine-facts.js";
import { isLockProcessAlive } from "./crash-recovery.js";
import { withFileLockSync } from "./file-lock.js";
import { processStartIdentity } from "./process-start-identity.js";
import { loadPrompt } from "./prompt-loader.js";
import { gsdRoot } from "./paths.js";
import { GitServiceImpl, runGit, taskBranchArgs } from "./git-service.js";
import { loadEffectiveGSDPreferences } from "./preferences.js";
import { nativeBranchExists, nativeDetectMainBranch, nativeDiffNumstat } from "./native-git-bridge.js";
import { nativeHasStagedChanges, nativeIsRepo } from "./native-git-bridge.js";
import { resolveUokFlags } from "./uok/flags.js";

interface QuickOwner {
  pid: number;
  /** Tells the owner from a later process with the same pid. */
  identity: string | null;
  /** Lets the resumed session of a dead process close out as the owner. */
  sessionId?: string;
  claimedAt: number;
}

interface QuickReturnState {
  basePath: string;
  originalBranch: string;
  quickBranch: string;
  taskNum: number;
  slug: string;
  description: string;
  /** Absent in the state files of 1.23.0 and older. */
  owner?: QuickOwner;
  /** A session other than the one that started the task owns the closeout. */
  recovered?: boolean;
  /** The state that this claim replaced. Absent when it was inferred from the branch. */
  before?: QuickReturnState;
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

let pendingQuickReturn: QuickReturnState | null = null;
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

export function detectStrandedQuickBranch(basePath: string): StrandedQuickBranch | null {
  // A state file without an owner waits for the user's decision (#3307).
  const inferred = existsSync(quickReturnStatePath(basePath))
    ? readPendingReturn(basePath)
    : inferQuickReturnFromBranch(basePath);
  if (!inferred || inferred.owner) return null;
  return {
    quickBranch: inferred.quickBranch,
    originalBranch: inferred.originalBranch,
    taskNum: inferred.taskNum,
    slug: inferred.slug,
  };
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

function isQuickOwnerAlive(owner: QuickOwner | undefined): boolean {
  if (!owner || !isLockProcessAlive(owner)) return false;
  const current = processStartIdentity(owner.pid);
  if (current) return !owner.identity || current === owner.identity;
  if (process.platform !== "darwin") return true;
  // macOS hides the identity of another user's process, but ps shows its start.
  try {
    const env = { TZ: "UTC", LC_ALL: "C" };
    const started = execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(owner.pid)], { encoding: "utf-8", env });
    return parseUtcPsStart(started.trim()).startedLowerBoundMs <= owner.claimedAt;
  } catch {
    return true;
  }
}

function isOwnedHere(state: QuickReturnState): boolean {
  return state.owner?.pid === process.pid && isQuickOwnerAlive(state.owner);
}

/** Read and change the state file as one step. The lock is held only for that. */
function withQuickStateLock<T>(basePath: string, fn: () => T): T {
  const runtimeDir = join(gsdRoot(basePath), "runtime");
  mkdirSync(runtimeDir, { recursive: true });
  return withFileLockSync(runtimeDir, fn);
}

function writePendingReturn(basePath: string, state: QuickReturnState, sessionId?: string): QuickReturnState {
  const owner = { pid: process.pid, identity: processStartIdentity(process.pid), sessionId, claimedAt: Date.now() };
  pendingQuickReturn = { ...state, owner };
  pendingQuickReturnMisses.delete(basePath);
  atomicWriteSync(quickReturnStatePath(basePath), JSON.stringify(pendingQuickReturn) + "\n");
  return pendingQuickReturn;
}

/** A state file of 1.23.0 or older may belong to a live session: only the user can tell. */
function assertOwnerKnown(basePath: string, state: QuickReturnState): void {
  if (state.owner || !existsSync(quickReturnStatePath(basePath))) return;
  if (!nativeBranchExists(state.basePath, state.quickBranch)) return;
  throw new Error(
    `Quick task Q${state.taskNum} on ${state.quickBranch} has no recorded owner (an older gsd started it), `
    + "so gsd cannot tell if it still runs. Nothing was changed. "
    + `When no other session runs it, use /gsd and select "Merge quick task".`,
  );
}

/** While the branch of a conflicted merge exists, gsd leaves the checkout to the user. */
function assertNoConflict(state: QuickReturnState): void {
  if (!state.conflict || !nativeBranchExists(state.basePath, state.quickBranch)) return;
  throw new Error(
    `The merge of quick task Q${state.taskNum} into ${state.originalBranch} has a conflict in ${state.basePath}. First solve `
    + `the conflict and commit the result. After that, delete the quick branch: git branch -D ${state.quickBranch}`,
  );
}

/**
 * Take the project's quick-task slot before the checkout moves. Throws when
 * another session has it. Returns the unfinished task that it replaces.
 */
function reservePendingReturn(state: QuickReturnState, sessionId?: string): QuickReturnState | null {
  const { basePath } = state;
  return withQuickStateLock(basePath, () => {
    const statePath = quickReturnStatePath(basePath);
    const other = existsSync(statePath) ? readPendingReturn(basePath) : null;
    if (other) assertNoConflict(other);
    if (other && !isOwnedHere(other)) {
      assertOwnerKnown(basePath, other);
      if (isQuickOwnerAlive(other.owner)) {
        throw new Error(
          `quick task Q${other.taskNum} still runs on ${other.quickBranch} in process ${other.owner?.pid}. `
          + `Try again when it ends. If that process is not gsd, delete ${statePath}.`,
        );
      }
    }
    writePendingReturn(basePath, state, sessionId);
    return other && nativeBranchExists(other.basePath, other.quickBranch) ? other : null;
  });
}

/**
 * Return the pending state when this process may close it out, else null.
 * A dead owner is replaced under the lock, so only one session recovers.
 */
function claimPendingReturn(basePath: string, { sessionId, adopt }: QuickCleanupOptions): QuickReturnState | null {
  const seen = readPendingReturn(basePath);
  if (!seen || isOwnedHere(seen)) return seen;
  if (isQuickOwnerAlive(seen.owner)) return null;

  return withQuickStateLock(basePath, () => {
    const state = readPendingReturn(basePath);
    if (!state || isQuickOwnerAlive(state.owner)) return null;
    assertNoConflict(state);
    if (!adopt) assertOwnerKnown(basePath, state);
    const resumed = !!sessionId && sessionId === state.owner?.sessionId;
    const before = existsSync(quickReturnStatePath(basePath)) ? state : undefined;
    return writePendingReturn(basePath, { ...state, recovered: state.recovered || !resumed, before }, sessionId);
  });
}

function readPendingReturn(basePath: string): QuickReturnState | null {
  if (pendingQuickReturn && pendingQuickReturn.basePath === basePath) {
    return pendingQuickReturn;
  }
  if (pendingQuickReturnMisses.has(basePath)) {
    const statePath = quickReturnStatePath(basePath);
    if (!existsSync(statePath) && readHeadBranchName(basePath) === pendingQuickReturnMisses.get(basePath)) {
      return null;
    }
    pendingQuickReturnMisses.delete(basePath);
  }

  try {
    const raw = readFileSync(quickReturnStatePath(basePath), "utf-8");
    const parsed = JSON.parse(raw) as Partial<QuickReturnState>;
    if (
      typeof parsed.basePath === "string"
      && typeof parsed.originalBranch === "string"
      && typeof parsed.quickBranch === "string"
      && typeof parsed.taskNum === "number"
      && typeof parsed.slug === "string"
      && typeof parsed.description === "string"
    ) {
      pendingQuickReturnMisses.delete(basePath);
      return parsed as QuickReturnState;
    }
  } catch {
    // No persisted quick-return state
  }

  const inferred = inferQuickReturnFromBranch(basePath);
  if (inferred) {
    pendingQuickReturnMisses.delete(basePath);
    return inferred;
  }

  const branchAtMiss = readHeadBranchName(basePath);
  if (branchAtMiss) {
    pendingQuickReturnMisses.set(basePath, branchAtMiss);
  }
  return null;
}

function clearPendingReturn(basePath: string): void {
  if (pendingQuickReturn?.basePath === basePath) {
    pendingQuickReturn = null;
  }
  const branchAtMiss = readHeadBranchName(basePath);
  if (branchAtMiss) {
    pendingQuickReturnMisses.set(basePath, branchAtMiss);
  }
  rmSync(quickReturnStatePath(basePath), { force: true });
}

function hasStagedChanges(basePath: string): boolean {
  return nativeHasStagedChanges(basePath);
}

function isGitOpsEnabled(): boolean {
  const prefs = loadEffectiveGSDPreferences()?.preferences;
  return resolveUokFlags(prefs).gitops;
}

/** `adopt`: the user confirmed that no session runs a task without a recorded owner. */
type QuickCleanupOptions = { sessionId?: string; adopt?: boolean };

/**
 * Squash-merge the pending quick task. No-op while another live session owns it
 * (#3307). Throws, and keeps the branch and the state, when it cannot finish.
 */
export function cleanupQuickBranch(basePath = process.cwd(), options: QuickCleanupOptions = {}): boolean {
  const state = claimPendingReturn(basePath, options);
  if (!state) return false;
  const unmerged = () => runGit(state.basePath, ["ls-files", "-u", ":/"], { allowFailure: true }) !== "";
  const unmergedBefore = unmerged();
  try {
    return closeOutQuickBranch(state);
  } catch (err) {
    // Unmerged paths from before the closeout are not this task's conflict.
    state.conflict ||= !unmergedBefore && unmerged();
    // A recovery that failed does not own the task: put the replaced state back.
    withQuickStateLock(basePath, () => {
      pendingQuickReturn = null;
      const owner = readPendingReturn(basePath)?.owner;
      if (owner?.pid !== state.owner?.pid || owner?.claimedAt !== state.owner?.claimedAt) return;
      const kept = state.recovered ? state.before : state;
      if (!kept) return rmSync(quickReturnStatePath(basePath), { force: true });
      atomicWriteSync(quickReturnStatePath(basePath), JSON.stringify({ ...kept, conflict: state.conflict }) + "\n");
    });
    assertNoConflict(state);
    throw err;
  }
}

function closeOutQuickBranch(state: QuickReturnState): boolean {
  const repoPath = state.basePath;
  const gitPrefs = loadEffectiveGSDPreferences()?.preferences?.git ?? {};
  const git = new GitServiceImpl(repoPath, gitPrefs);
  // No branch: killed after the branch delete, or before the branch was made.
  if (!isGitOpsEnabled() || !nativeBranchExists(repoPath, state.quickBranch)) {
    clearPendingReturn(repoPath);
    return false;
  }
  assertNoConflict(state);

  // Killed between merge and commit: the index already holds the squash.
  const staged = hasStagedChanges(repoPath);
  const squashed = staged && git.getCurrentBranch() === state.originalBranch
    && runGit(repoPath, ["merge-tree", "--write-tree", "HEAD", state.quickBranch], { allowFailure: true })
      === (runGit(repoPath, ["write-tree"], { allowFailure: true }) || null);

  // Uncommitted work may be anyone's after a crash: a recovery never commits it.
  if (state.recovered && staged && !squashed) {
    throw new Error(
      `Quick task Q${state.taskNum} did not finish. Its work is on ${state.quickBranch}. `
      + `Commit or unstage the staged changes in ${repoPath}, and gsd then merges it into ${state.originalBranch}.`,
    );
  }

  if (!state.recovered && git.getCurrentBranch() === state.quickBranch) {
    try {
      git.autoCommit("quick-task", `Q${state.taskNum}`, []);
    } catch {
      // Best-effort: quick work may already be committed.
    }
  }

  if (git.getCurrentBranch() !== state.originalBranch) {
    runGit(repoPath, ["checkout", state.originalBranch]);
  }

  if (!squashed) runGit(repoPath, ["merge", "--squash", state.quickBranch]);

  if (hasStagedChanges(repoPath)) {
    runGit(repoPath, ["commit", "-m", `quick(Q${state.taskNum}): ${state.slug}`]);
  }

  runGit(repoPath, ["branch", "-D", state.quickBranch], { allowFailure: true });
  clearPendingReturn(repoPath);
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
  const quickOptions = parseQuickArgs(args);
  const { description } = quickOptions;
  if (!description) {
    ctx.ui.notify(
      "Usage: /gsd quick [--discuss] [--research] [--validate] [--full] <task description>\n\nExample: /gsd quick --validate fix login button not responding on mobile",
      "info",
    );
    return;
  }

  // Setup
  const quickDir = join(root, "quick");
  const taskNum = getNextTaskNum(quickDir);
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
  const usesBranch = wantsBranch && isRepo;

  // Probe once, guarded (#2678): getCurrentBranch throws outside a repository,
  // and the old code called it unconditionally before the usesBranch check.
  let originalBranch = "";
  if (isRepo) {
    try {
      originalBranch = git.getCurrentBranch();
    } catch { /* keep "" — recorded as "(detached)" below */ }
  }

  const sessionId = ctx.sessionManager?.getSessionId?.();
  const pending = { basePath, originalBranch, quickBranch: branchName, taskNum, slug, description };
  if (usesBranch && originalBranch !== branchName) {
    try {
      const left = reservePendingReturn(pending, sessionId);
      if (left) ctx.ui.notify(`Quick task Q${left.taskNum} did not finish. Its work stays on ${left.quickBranch}.`, "warning");
    } catch (err) {
      // "did not start:" ends a headless run at once as blocked.
      ctx.ui.notify(`Quick task did not start: ${err instanceof Error ? err.message : String(err)}`, "error");
      return;
    }
  }
  ensureQuickDir(basePath, taskNum, slug);

  let branchCreated = false;
  if (usesBranch) {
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
        if (startPoint) writePendingReturn(basePath, { ...pending, originalBranch: startPoint }, sessionId);
        runGit(basePath, branchArgs);
        branchCreated = true;
      }
    } catch (err) {
      // Branch creation failed — continue on current branch
      clearPendingReturn(basePath);
      const message = err instanceof Error ? err.message : String(err);
      ctx.ui.notify(`Could not create branch ${branchName}: ${message}. Working on current branch.`, "warning");
    }
  }

  // Never re-run the call that failed inside the fallback (#2678):
  // getCurrentBranch itself throws outside a repository.
  const actualBranch = branchCreated ? branchName : (originalBranch || "(detached)");

  // Notify user
  ctx.ui.notify(
    `Quick task ${taskNum}: ${description}\nDirectory: ${taskDirRel}\nBranch: ${actualBranch}`,
    "info",
  );

  // Build and dispatch the quick task prompt
  const summaryPath = `${taskDirRel}/${taskNum}-SUMMARY.md`;
  const prompt = loadPrompt("quick-task", {
    description,
    qualityInstructions: buildQuickQualityInstructions(quickOptions, taskDirRel, taskNum),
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
