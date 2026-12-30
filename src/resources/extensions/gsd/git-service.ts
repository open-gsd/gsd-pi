// Project/App: gsd-pi
// File Purpose: Git operations, commit-message formatting, and turn git actions.
/**
 * GSD Git Service
 *
 * Core git operations for GSD: types, constants, and pure helpers.
 * Higher-level operations (commit, staging, branching) build on these.
 *
 * This module centralizes the GitPreferences interface, runtime exclusion
 * paths, commit type inference, and the runGit shell helper.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { atomicWriteSync } from "./atomic-write.js";
import { isMilestoneFileId, nonPlainStatePath } from "./safe-path.js";
import type { Dirent } from "node:fs";
import { isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { gsdProjectionRoot, gsdRoot, resolveMilestonePath } from "./paths.js";
import {
  getRecordedIntegrationBranch,
  recordIntegrationBranch,
} from "./db/writers/milestone-integration-branch.js";
import { GIT_NO_PROMPT_ENV } from "./git-constants.js";
import { loadEffectiveGSDPreferences } from "./preferences.js";
import { logWarning } from "./workflow-logger.js";
import { createRepositoryRegistryFromPreferences, defaultRepositoryTargets } from "./repository-registry.js";
import { isGsdGitignored } from "./gitignore.js";


import {
  detectWorktreeName,
} from "./worktree.js";
import { SLICE_BRANCH_RE, QUICK_BRANCH_RE, WORKFLOW_BRANCH_RE } from "./branch-patterns.js";
import {
  nativeGetCurrentBranch,
  nativeDetectMainBranch,
  nativeBranchExists,
  nativeHasChanges,
  nativeAddAllWithExclusions,
  nativeResetPaths,
  nativeHasStagedChanges,
  nativeCommit,
  nativeRmCached,
  nativeUpdateRef,
  nativeAddPaths,
  nativeResetSoft,
  nativeCommitSubject,
  nativeIsIgnored,
  _resetHasChangesCache,
} from "./native-git-bridge.js";
import { GSDError, GSD_MERGE_CONFLICT, GSD_GIT_ERROR } from "./errors.js";
import { getErrorMessage } from "./error-utils.js";
import { buildScriptCommand, detectPackageManager } from "./package-manager.js";
import { isInfrastructureError } from "./auto/infra-errors.js";

// ─── Types ─────────────────────────────────────────────────────────────────

export interface GitPreferences {
  auto_push?: boolean;
  /** Retired. Has no effect; retained so that saved files keep it. */
  push_branches?: boolean;
  remote?: string;
  snapshots?: boolean;
  /** Deprecated. .gsd/ is managed externally; retained for compatibility. */
  commit_docs?: boolean;
  /** Retired. Has no effect; retained so that saved files keep it. */
  pre_merge_check?: boolean | string;
  /** Retired. Has no effect; retained so that saved files keep it. */
  commit_type?: string;
  main_branch?: string;
  merge_strategy?: "squash" | "merge";
  /** Controls auto-mode git isolation strategy.
   *  - "worktree": creates a milestone worktree for isolated work
   *  - "branch": works directly in the project root (for submodule-heavy repos)
   *  - "none": (default) no git isolation — commits land on the user's current branch directly
   */
  isolation?: "worktree" | "branch" | "none";
  /** When false, GSD will not modify .gitignore at all — no baseline patterns
   *  are added and no self-healing occurs. Use this if you manage your own
   *  .gitignore and don't want GSD touching it.
   *  Default: true (GSD ensures baseline patterns are present).
   */
  manage_gitignore?: boolean;
  /** Script to run after a worktree is created (#597).
   *  Receives SOURCE_DIR and WORKTREE_DIR as environment variables.
   *  Can be an absolute path or relative to the project root.
   *  Failure is non-fatal — logged as a warning.
   */
  worktree_post_create?: string;
  /** When true, automatically create a pull request after milestone completion.
   *  The PR targets `pr_target_branch` (default: the main branch).
   *  Pushes the milestone branch itself; needs a milestone merge, a configured remote and `gh`.
   *  Default: false.
   */
  auto_pr?: boolean;
  /** Target branch for auto-created PRs (e.g. "develop", "qa").
   *  Default: the main branch (from `main_branch` or auto-detected).
   */
  pr_target_branch?: string;
  /** Whether to squash `gsd snapshot:` commits into the next real autoCommit.
   *  Enabled by default. Set to false to keep snapshot commits in history
   *  for forensic inspection.
   */
  absorb_snapshot_commits?: boolean;
  /** #4765 — when to collapse worktree commits back to main.
   *  - "milestone" (default): existing behavior — squash-merge happens once
   *    at milestone completion or transition.
   *  - "slice": squash-merge each slice's commits to main as soon as the
   *    slice passes validation. Shrinks the orphan window from
   *    milestone-size to slice-size and surfaces merge conflicts per slice
   *    rather than all at once at milestone end.
   */
  collapse_cadence?: "milestone" | "slice";
  /** #4765 — when `collapse_cadence: "slice"`, optionally re-squash the per-
   *  slice commits on main into one milestone commit at milestone completion.
   *  Preserves the "one commit per milestone in main" history shape that
   *  `collapse_cadence: "milestone"` produces today.
   *  Default: true when collapse_cadence is "slice", ignored otherwise.
   */
  milestone_resquash?: boolean;
  /** #2888 — when true, a stop with an in-progress milestone (attempt death
   *  via liveness backstop or recovery abort, manual stop, graceful exit)
   *  leaves the milestone worktree directory on disk alongside the preserved
   *  branch instead of removing it. On the default path (false) the worktree
   *  is removed; git-visible uncommitted work is quarantined under
   *  `.gsd/quarantine/worktrees/` first. `/gsd auto` re-enters an existing
   *  worktree on resume. Default: false.
   */
  preserve_worktree_on_stop?: boolean;
}

export const VALID_BRANCH_NAME = /^[a-zA-Z0-9_\-\/.]+$/;

export interface CommitOptions {
  message: string;
  allowEmpty?: boolean;
}

export type TurnGitActionMode = "commit" | "snapshot" | "status-only";
export type TurnGitFailureClass = "transient" | "hook-content" | "unknown";

export interface TurnGitActionResult {
  action: TurnGitActionMode;
  status: "ok" | "failed";
  failureClass?: TurnGitFailureClass;
  commitMessage?: string;
  snapshotLabel?: string;
  dirty?: boolean;
  dirtyRepositories?: Record<string, boolean>;
  commitMessages?: Record<string, string>;
  commitErrors?: Record<string, string>;
  skippedRepositories?: string[];
  error?: string;
}

// ─── Meaningful Commit Message Generation ───────────────────────────────────

/** Context for generating a meaningful commit message from task execution results. */
export interface TaskCommitContext {
  taskId: string;
  taskTitle: string;
  milestoneId?: string;
  milestoneTitle?: string;
  sliceId?: string;
  sliceTitle?: string;
  taskDisplayId?: string;
  /** The one-liner from the task summary (e.g. "Added retry-aware worker status logging") */
  oneLiner?: string;
  /** Files modified by this task (from task summary frontmatter) */
  keyFiles?: string[];
  /** GitHub issue number — appends "Resolves #N" trailer when set. */
  issueNumber?: number;
}

/**
 * Build a meaningful conventional commit message from task execution context.
 * Format: `{type}: {description}` (clean conventional commit — no GSD IDs in subject).
 *
 * GSD metadata is placed in a `GSD-Task:` git trailer at the end of the body,
 * following the same convention as `Signed-off-by:` or `Co-Authored-By:`.
 *
 * The description is the task summary one-liner if available (it describes
 * what was actually built), falling back to the task title (what was planned).
 */
export function buildTaskCommitMessage(ctx: TaskCommitContext): string {
  const description = sanitizeCommitSubjectDescription(ctx.oneLiner || ctx.taskTitle);
  const type = inferCommitType(ctx.taskTitle, ctx.oneLiner);
  const subjectPrefix = `${type}: `;
  const maxSubjectBytes = 72;
  const ellipsis = "...";
  const maxDescBytes = maxSubjectBytes - Buffer.byteLength(subjectPrefix, "utf8");
  const maxTruncatedDescBytes = maxDescBytes - Buffer.byteLength(ellipsis, "utf8");

  let truncated = description;
  if (Buffer.byteLength(description, "utf8") > maxDescBytes) {
    let bytes = 0;
    let cut = "";
    for (const ch of description) {
      const chBytes = Buffer.byteLength(ch, "utf8");
      if (bytes + chBytes > maxTruncatedDescBytes) break;
      cut += ch;
      bytes += chBytes;
    }
    truncated = cut.trimEnd() + ellipsis;
  }

  const subject = `${subjectPrefix}${truncated}`;

  // Build body with key files if available
  const bodyParts: string[] = [];

  if (ctx.keyFiles && ctx.keyFiles.length > 0) {
    const fileLines = ctx.keyFiles
      .slice(0, 8) // cap at 8 files to keep commit concise
      .map(f => `- ${f}`)
      .join("\n");
    bodyParts.push(fileLines);
  }

  const contextLines = buildTaskCommitContextLines(ctx);
  if (contextLines.length > 0) {
    bodyParts.push(`GSD context:\n${contextLines.join("\n")}`);
  }

  // Trailers: GSD-Task first, then Resolves
  bodyParts.push(`GSD-Task: ${ctx.taskId}`);

  if (ctx.issueNumber) {
    bodyParts.push(`Resolves #${ctx.issueNumber}`);
  }

  return `${subject}\n\n${bodyParts.join("\n\n")}`;
}

function buildTaskCommitContextLines(ctx: TaskCommitContext): string[] {
  const lines: string[] = [];
  const milestone = formatNamedContext(ctx.milestoneId, ctx.milestoneTitle);
  const slice = formatNamedContext(ctx.sliceId, ctx.sliceTitle);
  const taskId = ctx.taskDisplayId ?? ctx.taskId.split("/").pop();
  const task = formatNamedContext(taskId, ctx.taskTitle);

  if (milestone) lines.push(`- Milestone: ${milestone}`);
  if (slice) lines.push(`- Slice: ${slice}`);
  if (task) lines.push(`- Task: ${task}`);
  return lines;
}

function formatNamedContext(id: string | undefined, title: string | undefined): string | null {
  const cleanId = id?.trim();
  const cleanTitle = title?.trim();
  if (!cleanId && !cleanTitle) return null;
  if (!cleanId) return cleanTitle ?? null;
  if (!cleanTitle || cleanTitle === cleanId) return cleanId;
  return `${cleanId} - ${cleanTitle}`;
}

function sanitizeCommitSubjectDescription(value: string): string {
  const cleaned = value
    .replace(/[\x00-\x1F\x7F]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned || "update task";
}

function normalizeRepoRelativePath(basePath: string, filePath: string): string | null {
  const trimmed = filePath.trim();
  if (!trimmed || trimmed.includes("\0")) return null;

  const relPath = isAbsolute(trimmed)
    ? relative(basePath, trimmed)
    : normalize(trimmed);
  if (!relPath || relPath === "." || isAbsolute(relPath) || relPath.startsWith(`..${sep}`) || relPath === "..") {
    return null;
  }

  const resolved = resolve(basePath, relPath);
  const relFromBase = relative(basePath, resolved);
  if (!relFromBase || relFromBase === "." || relFromBase.startsWith("..") || isAbsolute(relFromBase)) {
    return null;
  }

  return relFromBase;
}

function pathspecToRegex(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*/g, ".*");
  return new RegExp(`^${escaped}$`);
}

function isExcludedScopedPath(path: string, exclusions: readonly string[]): boolean {
  const normalizedPath = path.replace(/\\/g, "/");
  for (const exclusion of exclusions) {
    const normalizedExclusion = exclusion.replace(/^:!/, "").replace(/\\/g, "/");
    if (!normalizedExclusion) continue;
    if (normalizedExclusion.endsWith("/")) {
      if (normalizedPath === normalizedExclusion.slice(0, -1) || normalizedPath.startsWith(normalizedExclusion)) {
        return true;
      }
      continue;
    }
    if (normalizedExclusion.includes("*")) {
      if (pathspecToRegex(normalizedExclusion).test(normalizedPath)) return true;
      continue;
    }
    if (normalizedPath === normalizedExclusion) return true;
  }
  return false;
}

function submodulePathsFromLsFiles(output: string): Set<string> {
  const submodulePaths = new Set<string>();
  if (!output) return submodulePaths;

  for (const line of output.split("\n")) {
    const match = line.match(/^160000\s+\S+\s+\d+\t(.+)$/);
    if (!match) continue;
    submodulePaths.add(match[1].replace(/\\/g, "/").replace(/\/+$/, ""));
  }
  return submodulePaths;
}

function isInsideSubmodule(path: string, submodulePaths: ReadonlySet<string>): boolean {
  const normalizedPath = path.replace(/\\/g, "/");
  if (submodulePaths.has(normalizedPath)) return true;

  let slashIndex = normalizedPath.lastIndexOf("/");
  while (slashIndex > 0) {
    if (submodulePaths.has(normalizedPath.slice(0, slashIndex))) return true;
    slashIndex = normalizedPath.lastIndexOf("/", slashIndex - 1);
  }
  return false;
}

/**
 * Thrown when a slice merge hits code conflicts in non-.gsd files.
 * The working tree is left in a conflicted state (no reset) so the
 * caller can dispatch a fix-merge session to resolve it.
 */
export class MergeConflictError extends GSDError {
  readonly conflictedFiles: string[];
  readonly strategy: "squash" | "merge";
  readonly branch: string;
  readonly mainBranch: string;

  constructor(
    conflictedFiles: string[],
    strategy: "squash" | "merge",
    branch: string,
    mainBranch: string,
  ) {
    super(
      GSD_MERGE_CONFLICT,
      `${strategy === "merge" ? "Merge" : "Squash-merge"} of "${branch}" into "${mainBranch}" ` +
      `failed with conflicts in ${conflictedFiles.length} non-.gsd file(s): ${conflictedFiles.join(", ")}`,
    );
    this.name = "MergeConflictError";
    this.conflictedFiles = conflictedFiles;
    this.strategy = strategy;
    this.branch = branch;
    this.mainBranch = mainBranch;
  }
}

export interface PreMergeCheckResult {
  passed: boolean;
  skipped?: boolean;
  command?: string;
  error?: string;
}

// ─── Constants ─────────────────────────────────────────────────────────────

/**
 * GSD runtime paths that should be excluded from smart staging.
 * These are transient/generated artifacts that should never be committed.
 *
 * NOTE: GSD_RUNTIME_PATTERNS in gitignore.ts is the canonical source of truth.
 * This array must stay synchronized with it.
 */
export const RUNTIME_EXCLUSION_PATHS: readonly string[] = [
  ".gsd-worktrees/",
  ".gsd-backups/**",
  ".gsd-migration-import-*/**",
  ".gsd/activity/",
  ".gsd/audit/",
  ".gsd/backups/**",
  ".gsd/forensics/",
  // Runtime control roots under migration/ — NOT the whole directory:
  // MIGRATION.md, manifest.json and legacy/ (preserved legacy .planning copy)
  // are one-time migration outputs a team may deliberately keep tracked.
  // Trailing-slash directory form: the native index cleanup matches literal
  // files and directory prefixes, not wildcards.
  ".gsd/migration/projection-mutations/",
  ".gsd/migration/quarantined-control-publications/",
  ".gsd/migration/native-projection-evidence/",
  ".gsd/migration/managed-outputs.json",
  ".gsd/migration/unbound-projection-evidence.json",
  ".gsd/migration-applications/**",
  ".gsd/recovery-applications/**",
  ".gsd/runtime/",
  ".gsd/worktrees/",
  ".gsd/parallel/",
  ".gsd/exec/", // gsd_exec/gsd_uat_exec stdout, stderr and meta.json evidence store
  ".gsd/safety/", // session-scoped safety evidence (evidence-*.json, blocked/)
  ".gsd/graphs/", // knowledge-graph build output (graph.json, .last-build-snapshot.json)
  ".gsd/auto.lock",
  ".gsd/metrics.json",
  ".gsd/completed-units*.json", // covers completed-units.json and archived completed-units-{MID}.json
  ".gsd/state-manifest.json",
  ".gsd/state.json",
  ".gsd/STATE.md",
  ".gsd/gsd.db*",
  ".gsd/journal/",
  ".gsd/doctor-history.jsonl",
  ".gsd/event-log.jsonl",
  ".gsd/audit-log.jsonl", // error-severity audit entries (workflow-logger)
  ".gsd/notifications.jsonl", // persistent notifications (notification-store)
  ".gsd/notifications.lock", // notification-store rewrite lock (crash remnant)
  ".gsd/notifications.jsonl.tmp.*", // atomic-rewrite temp file (crash remnant)
  ".gsd/hook-state.json", // diagnostic copy of the hook-state database row
  ".gsd/lifecycle-shadow-observation-loss.jsonl", // emergency observation-loss journal (uok/audit)
  ".gsd/git-action-failures.log", // git action retry/failure log (auto-post-unit)
  ".gsd/DISCUSSION-MANIFEST.json",
  ".gsd/.compat.json",
  ".gsd/quarantine/",
];

const runtimeFilesCleanedUpRepos = new Set<string>();

// ─── Integration Branch Metadata ───────────────────────────────────────────

/**
 * Path to the milestone integration-branch metadata file.
 * Format: .gsd/<MID>-META.json  (deliberately OUTSIDE milestones/<MID>/ so it
 * cannot poison isLegacyMilestonesLayout — see ADR-045).
 */
export function milestoneMetaPath(basePath: string, milestoneId: string): string {
  return join(gsdRoot(basePath), `${milestoneId}-META.json`);
}

/** Legacy location (pre-ADR-045). Read-only fallback for existing on-disk trees. */
function legacyMilestoneMetaPath(basePath: string, milestoneId: string): string {
  return join(gsdRoot(basePath), "milestones", milestoneId, `${milestoneId}-META.json`);
}

function validIntegrationBranch(branch: unknown): string | null {
  return typeof branch === "string" && branch.trim() !== "" && VALID_BRANCH_NAME.test(branch)
    ? branch
    : null;
}

/**
 * Read the integration branch recorded for a milestone.
 *
 * The database row is the authority; the META.json file is a rendered copy
 * and is not read when the row exists. The file is read only for a milestone
 * recorded before the row existed, or when no database is open.
 */
export function readIntegrationBranch(basePath: string, milestoneId: string): string | null {
  const recorded = getRecordedIntegrationBranch(milestoneId);
  if (recorded) return validIntegrationBranch(recorded);
  return readIntegrationBranchFile(basePath, milestoneId);
}

/**
 * True when an integration branch was recorded for the milestone but the
 * record holds no usable branch name. That is not the same as "never recorded".
 */
export function hasUnreadableIntegrationBranchRecord(basePath: string, milestoneId: string): boolean {
  if (readIntegrationBranch(basePath, milestoneId)) return false;
  return Boolean(getRecordedIntegrationBranch(milestoneId)) ||
    existsSync(milestoneMetaPath(basePath, milestoneId)) ||
    existsSync(legacyMilestoneMetaPath(basePath, milestoneId));
}

function readIntegrationBranchFile(basePath: string, milestoneId: string): string | null {
  try {
    let metaFile = milestoneMetaPath(basePath, milestoneId);
    if (!existsSync(metaFile)) {
      const legacy = legacyMilestoneMetaPath(basePath, milestoneId);
      if (!existsSync(legacy)) return null;
      metaFile = legacy;
    }
    const data = JSON.parse(readFileSync(metaFile, "utf-8"));
    return validIntegrationBranch(data?.integrationBranch);
  } catch {
    return null;
  }
}

/** Re-export for backward compatibility — canonical definitions in branch-patterns.ts */
export { QUICK_BRANCH_RE, WORKFLOW_BRANCH_RE } from "./branch-patterns.js";

/**
 * Persist the integration branch for a milestone.
 *
 * Called when auto-mode starts on a milestone. Records the branch the user
 * was on at that point, so the milestone worktree merges back to the correct
 * branch. Idempotent when the branch matches; updates the record when the
 * user starts from a different branch.
 *
 * The record is a database row. The META.json file is rendered from the same
 * value for readers that have no database.
 */
export function writeIntegrationBranch(
  basePath: string,
  milestoneId: string,
  branch: string,
): void {
  // Never persist milestone branches as integration targets.
  // They are ephemeral execution branches and can cause self-diff corruption.
  if (branch.startsWith("milestone/")) return;
  // Don't record slice branches as the integration target
  if (SLICE_BRANCH_RE.test(branch)) return;
  // Don't record quick-task branches — they are ephemeral and merge back
  // to their origin branch on completion. Recording one as the integration
  // target causes milestone merges to land on the wrong branch (#1293).
  if (QUICK_BRANCH_RE.test(branch)) return;
  // Don't record workflow-template branches (hotfix, bugfix, spike, etc.) —
  // same root cause as quick-task branches (#2498). All templates create
  // gsd/<templateId>/<slug> branches that are ephemeral.
  if (WORKFLOW_BRANCH_RE.test(branch)) return;
  // Validate
  if (!VALID_BRANCH_NAME.test(branch)) return;
  if (!isMilestoneFileId(milestoneId)) return logWarning("worktree", `Skipping invalid milestone "${milestoneId}".`);
  // Record the branch in the database: that row is what the merge reads. If a
  // different branch is recorded, update it — the user started auto-mode from
  // a new branch and expects slices to merge back there (#300).
  if (getRecordedIntegrationBranch(milestoneId) !== branch) {
    recordIntegrationBranch(milestoneId, branch);
  }
  if (nonPlainStatePath(gsdRoot(basePath), milestoneMetaPath(basePath, milestoneId))) {
    const message = `Skipping metadata copy for "${milestoneId}".`;
    logWarning("worktree", message);
    if (getRecordedIntegrationBranch(milestoneId) !== branch) throw new GSDError(GSD_GIT_ERROR, message);
    return;
  }
  // Render the file copy. Skip when it already matches (idempotent across restarts).
  if (readIntegrationBranchFile(basePath, milestoneId) === branch) return;

  const metaFile = milestoneMetaPath(basePath, milestoneId);

  // Merge with existing metadata if present
  let existing: Record<string, unknown> = {};
  try {
    if (existsSync(metaFile)) {
      existing = JSON.parse(readFileSync(metaFile, "utf-8"));
    }
  } catch { /* corrupt file — overwrite */ }

  existing.integrationBranch = branch;
  atomicWriteSync(metaFile, JSON.stringify(existing, null, 2) + "\n", "utf-8");
  // .gsd/ is managed externally (symlinked) — metadata is not committed to git.
}

export type IntegrationBranchResolutionStatus = "recorded" | "fallback" | "missing";

export interface IntegrationBranchResolution {
  recordedBranch: string | null;
  effectiveBranch: string | null;
  status: IntegrationBranchResolutionStatus;
  reason: string;
}

function normalizeLocalBranchRef(branch: string): string {
  return branch.replace(/^refs\/heads\//, "");
}

/**
 * Resolve a milestone's recorded integration branch into an actionable status.
 *
 * This helper is intentionally scoped to milestones that already have recorded
 * metadata. If no integration branch is recorded, it returns `missing` with no
 * effective branch so callers can continue with their existing non-milestone
 * fallback logic (for example worktree/current-branch detection in getMainBranch).
 */
export function resolveMilestoneIntegrationBranch(
  basePath: string,
  milestoneId: string,
  prefs: GitPreferences = {},
): IntegrationBranchResolution {
  const recordedBranch = readIntegrationBranch(basePath, milestoneId);
  if (!recordedBranch) {
    return {
      recordedBranch: null,
      effectiveBranch: null,
      status: "missing",
      reason: `Milestone ${milestoneId} has no recorded integration branch metadata.`,
    };
  }

  const normalizedRecordedBranch = normalizeLocalBranchRef(recordedBranch);
  const isRecordedMilestoneBranch = normalizedRecordedBranch.startsWith("milestone/");
  const recordedBranchUsable = !isRecordedMilestoneBranch;
  const recordedBranchStateMessage = isRecordedMilestoneBranch
    ? `Recorded integration branch "${recordedBranch}" for milestone ${milestoneId} is invalid (milestone branches cannot be merge targets)`
    : `Recorded integration branch "${recordedBranch}" for milestone ${milestoneId} no longer exists`;

  if (recordedBranchUsable && nativeBranchExists(basePath, recordedBranch)) {
    return {
      recordedBranch,
      effectiveBranch: recordedBranch,
      status: "recorded",
      reason: `Using recorded integration branch "${recordedBranch}" for milestone ${milestoneId}.`,
    };
  }

  const configuredBranch = prefs.main_branch && VALID_BRANCH_NAME.test(prefs.main_branch)
    ? prefs.main_branch
    : null;

  if (configuredBranch) {
    if (nativeBranchExists(basePath, configuredBranch)) {
      return {
        recordedBranch,
        effectiveBranch: configuredBranch,
        status: "fallback",
        reason: `${recordedBranchStateMessage}; using configured git.main_branch "${configuredBranch}" instead.`,
      };
    }

    return {
      recordedBranch,
      effectiveBranch: null,
      status: "missing",
      reason: `${recordedBranchStateMessage}, and configured git.main_branch "${configuredBranch}" is unavailable.`,
    };
  }

  try {
    const detectedBranch = nativeDetectMainBranch(basePath);
    if (detectedBranch && VALID_BRANCH_NAME.test(detectedBranch) && nativeBranchExists(basePath, detectedBranch)) {
      return {
        recordedBranch,
        effectiveBranch: detectedBranch,
        status: "fallback",
        reason: `${recordedBranchStateMessage}; using detected fallback branch "${detectedBranch}" instead.`,
      };
    }
  } catch {
    // Fall through to the explicit missing result below.
  }

  return {
    recordedBranch,
    effectiveBranch: null,
    status: "missing",
    reason: `${recordedBranchStateMessage}, and no safe fallback branch could be determined.`,
  };
}

// ─── Pre-Merge Command Tokenizer ──────────────────────────────────────────

/**
 * Tokenize a user-supplied pre-merge command string into argv form, with
 * minimal support for double- and single-quoted strings. Designed to be
 * sufficient for typical commands ("npm test", `npm run lint:ci`,
 * `pnpm run tsc --noEmit`) without spawning a shell.
 *
 * Returns [] when the input is empty or whitespace-only.
 * Throws when quoting is malformed.
 *
 * Used by GitServiceImpl.runPreMergeCheck to eliminate the shell-injection
 * surface that running an arbitrary user string through a shell would create.
 * (Issue #4980 HIGH-2)
 */
export function tokenizePreMergeCommand(input: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let i = 0;
  let quote: "" | "'" | '"' = "";
  let hasContent = false;

  while (i < input.length) {
    const ch = input[i]!;
    if (quote) {
      if (ch === quote) {
        quote = "";
      } else if (ch === "\\" && quote === '"' && i + 1 < input.length) {
        current += input[i + 1];
        i += 2;
        continue;
      } else {
        current += ch;
      }
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasContent = true;
      i++;
      continue;
    }
    if (ch === " " || ch === "\t") {
      if (hasContent) {
        tokens.push(current);
        current = "";
        hasContent = false;
      }
      i++;
      continue;
    }
    if (ch === "\\" && i + 1 < input.length) {
      current += input[i + 1];
      i += 2;
      hasContent = true;
      continue;
    }
    current += ch;
    hasContent = true;
    i++;
  }

  if (quote) {
    throw new Error(`Unterminated ${quote === '"' ? "double" : "single"} quote in pre-merge command`);
  }
  if (hasContent) tokens.push(current);
  return tokens;
}

function containsUnquotedShellControl(input: string): boolean {
  let i = 0;
  let quote: "" | "'" | '"' = "";

  while (i < input.length) {
    const ch = input[i]!;
    if (quote) {
      if (ch === quote) {
        quote = "";
      } else if (ch === "\\" && quote === '"' && i + 1 < input.length) {
        i += 2;
        continue;
      }
      i++;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      i++;
      continue;
    }
    if (ch === "\\" && i + 1 < input.length) {
      i += 2;
      continue;
    }
    if (ch === ";" || ch === "&" || ch === "|" || ch === "`" || ch === "$" || ch === "<" || ch === ">") {
      return true;
    }
    i++;
  }

  return false;
}

// ─── Git Helper ────────────────────────────────────────────────────────────


/**
 * Strip git-svn noise from error messages.
 * Some systems (notably Arch Linux) have a buggy git-svn Perl module that
 * emits warnings on every git invocation, confusing users. See #404.
 */
function filterGitSvnNoise(message: string): string {
  return message
    .replace(/Duplicate specification "[^"]*" for option "[^"]*"\n?/g, "")
    .replace(/Unable to determine upstream SVN information from .*\n?/g, "")
    .replace(/Perhaps the repository is empty\. at .*git-svn.*\n?/g, "")
    .trim();
}

/**
 * Run a git command in the given directory.
 * Returns trimmed stdout. Throws on non-zero exit unless allowFailure is set.
 * When `input` is provided, it is piped to stdin.
 */
export function runGit(basePath: string, args: string[], options: { allowFailure?: boolean; input?: string } = {}): string {
  try {
    return execFileSync("git", args, {
      cwd: basePath,
      stdio: [options.input != null ? "pipe" : "ignore", "pipe", "pipe"],
      encoding: "utf-8",
      env: GIT_NO_PROMPT_ENV,
      ...(options.input != null ? { input: options.input } : {}),
    }).trim();
  } catch (error) {
    if (options.allowFailure) return "";
    const message = getErrorMessage(error);
    throw new GSDError(GSD_GIT_ERROR, `git ${args.join(" ")} failed in ${basePath}: ${filterGitSvnNoise(message)}`);
  }
}

/**
 * Arguments for creating a task/workflow branch.
 *
 * When the current branch is a leftover GSD task branch (workflow template,
 * quick task, or slice), the new branch starts from `baseBranch` — the
 * caller's resolved integration branch, normally `GitServiceImpl.getMainBranch()`
 * so `main_branch` preference, milestone integration branch, and worktree base
 * all take priority over repo-default detection. Branching from HEAD there
 * silently stacks consecutive workflow branches on top of each other, so every
 * new gsd/* branch (and its eventual PR) drags along the previous workflow's
 * commits.
 *
 * On any other branch (a user's feature branch, a worktree base, the main
 * branch itself) the legacy branch-from-HEAD behavior is kept: basing new work
 * on the branch the user chose to stand on is intentional there.
 *
 * Falls back to branch-from-HEAD, with a logged warning, when the base branch
 * has no local ref or the working tree is still dirty (a start point that
 * changes the tree would abort the checkout or strand in-flight changes).
 * The base is the local ref — deliberately no fetch, so branch creation stays
 * offline-safe even if the local base is behind its remote.
 */
export function taskBranchArgs(basePath: string, branchName: string, currentBranch: string, baseBranch: string): string[] {
  const args = ["checkout", "-b", branchName];
  const onTaskBranch =
    WORKFLOW_BRANCH_RE.test(currentBranch) ||
    QUICK_BRANCH_RE.test(currentBranch) ||
    SLICE_BRANCH_RE.test(currentBranch);
  if (!onTaskBranch || !baseBranch || baseBranch === currentBranch) return args;
  try {
    if (!nativeBranchExists(basePath, baseBranch)) {
      logWarning(
        "engine",
        `taskBranchArgs: base branch "${baseBranch}" has no local ref — branching ${branchName} from HEAD (${currentBranch})`,
        { file: "git-service.ts" },
      );
      return args;
    }
    if (nativeHasChanges(basePath)) {
      logWarning(
        "engine",
        `taskBranchArgs: working tree still dirty after auto-commit — branching ${branchName} from HEAD (${currentBranch}) to preserve in-flight changes`,
        { file: "git-service.ts" },
      );
      return args;
    }
  } catch {
    return args;
  }
  args.push(baseBranch);
  return args;
}

// ─── Commit Type Inference ─────────────────────────────────────────────────

/**
 * Keyword-to-commit-type mapping. Order matters — first match wins.
 * Each entry: [keywords[], commitType]
 */
const COMMIT_TYPE_RULES: [string[], string][] = [
  [["fix", "fixed", "fixes", "bug", "patch", "hotfix", "repair", "correct"], "fix"],
  [["refactor", "restructure", "reorganize"], "refactor"],
  [["doc", "docs", "documentation", "readme", "changelog"], "docs"],
  [["test", "tests", "testing", "spec", "coverage"], "test"],
  [["perf", "performance", "optimize", "speed", "cache"], "perf"],
  [["chore", "cleanup", "clean up", "dependencies", "deps", "bump", "config", "ci", "archive", "remove", "delete"], "chore"],
];

// ─── GitServiceImpl ────────────────────────────────────────────────────

export class GitServiceImpl {
  readonly basePath: string;
  readonly prefs: GitPreferences;

  /** Active milestone ID — used to resolve the integration branch. */
  private _milestoneId: string | null = null;

  constructor(basePath: string, prefs: GitPreferences = {}) {
    this.basePath = basePath;
    this.prefs = prefs;
  }

  /**
   * Set the active milestone ID for integration branch resolution.
   * When set, getMainBranch() will check the milestone's metadata file
   * for a recorded integration branch before falling back to repo defaults.
   */
  setMilestoneId(milestoneId: string | null): void {
    this._milestoneId = milestoneId;
  }

  /**
   * Smart staging: `git add -A` excluding GSD runtime paths via pathspec.
   * Falls back to plain `git add -A` if the exclusion pathspec fails.
   * @param extraExclusions Additional pathspec exclusions beyond RUNTIME_EXCLUSION_PATHS.
   */
  private smartStage(extraExclusions: readonly string[] = []): void {
    // One-time cleanup: if runtime files are already tracked in the index
    // (from older versions where the fallback bug staged them), untrack them
    // in a dedicated commit. This must happen as a separate commit because
    // the git reset HEAD step below would otherwise undo the rm --cached.
    //
    // SAFETY: Only untrack the specific RUNTIME paths (activity/, runtime/,
    // auto.lock, etc.) — NOT all of .gsd/. If .gsd/milestones/ files were
    // previously tracked, they stay tracked until the milestone completes
    // and the worktree is torn down. This prevents a mid-execution behavioral
    // discontinuity where the first half of a milestone has .gsd/ artifacts
    // committed but the second half doesn't (#1326).
    const cleanupRepoKey = resolve(this.basePath);
    if (!runtimeFilesCleanedUpRepos.has(cleanupRepoKey)) {
      const removed = nativeRmCached(this.basePath, [...RUNTIME_EXCLUSION_PATHS]);
      if (removed.length > 0) {
        nativeCommit(this.basePath, "chore: untrack .gsd/ runtime files from git index", { allowEmpty: false });
      }
      runtimeFilesCleanedUpRepos.add(cleanupRepoKey);
    }

    // Stage everything using pathspec exclusions so excluded paths are never
    // hashed by git. The old approach of `git add -A` followed by unstaging
    // hangs indefinitely on repos with large untracked artifact trees (#1605).
    //
    // Exclude only RUNTIME paths from staging — not the entire .gsd/ directory.
    // When .gsd/milestones/ files are already tracked in the index (projects
    // where .gsd/ is not gitignored, or Windows junctions that git sees as
    // real directories), they should continue to be committed. Excluding the
    // entire .gsd/ directory mid-milestone causes silent commit failure where
    // the second half of a milestone's artifacts are never committed (#1326).
    //
    // If .gsd/ IS in .gitignore (the default for external state projects),
    // git add -A already skips it and the exclusions are harmless no-ops.
    const allExclusions = [
      ...RUNTIME_EXCLUSION_PATHS,
      ...(isGsdGitignored(this.basePath) ? [".gsd/**"] : []),
      ...extraExclusions,
    ];

    // ── Parallel worker milestone scope (#1991) ──
    // When GSD_MILESTONE_LOCK is set, this process is a parallel worker that
    // must only commit files belonging to its own milestone. Exclude all other
    // milestone directories from staging to prevent cross-milestone pollution
    // (e.g., an M033 worker fabricating M032 artifacts in the same commit).
    // The directories are read from the tree that this commit stages (the
    // worktree's `.gsd` in a worktree), in both the legacy `milestones/`
    // layout and the flat `phases/` layout.
    const milestoneLock = process.env.GSD_MILESTONE_LOCK;
    if (milestoneLock) {
      const projectionRoot = gsdProjectionRoot(this.basePath);
      const ownDir = resolveMilestonePath(this.basePath, milestoneLock);
      for (const layout of ["milestones", "phases"] as const) {
        const layoutDir = join(projectionRoot, layout);
        if (!existsSync(layoutDir)) continue;
        try {
          for (const entry of readdirSync(layoutDir, { withFileTypes: true })) {
            if (!entry.isDirectory()) continue;
            const own = layout === "milestones"
              ? entry.name === milestoneLock
              : join(layoutDir, entry.name) === ownDir;
            if (!own) allExclusions.push(`.gsd/${layout}/${entry.name}/`);
          }
        } catch {
          // Best-effort — if we can't read the layout dir, proceed without scoping
        }
      }
    }

    nativeAddAllWithExclusions(this.basePath, allExclusions);
  }

  private scopedStageTaskFiles(
    taskContext: TaskCommitContext,
    extraExclusions: readonly string[] = [],
  ): boolean {
    const keyFiles = taskContext.keyFiles ?? [];
    if (keyFiles.length === 0) return false;

    const allExclusions = [
      ...RUNTIME_EXCLUSION_PATHS,
      ...(isGsdGitignored(this.basePath) ? [".gsd/**"] : []),
      ...extraExclusions,
    ];
    const normalized = keyFiles
      .map(file => normalizeRepoRelativePath(this.basePath, file))
      .filter((file): file is string => file !== null)
      .filter(file => !nativeIsIgnored(this.basePath, file))
      .filter(file => !isExcludedScopedPath(file, allExclusions));

    const scopedPaths: string[] = [];
    const submodulePaths: string[] = [];
    const repoSubmodules = submodulePathsFromLsFiles(
      runGit(this.basePath, ["ls-files", "--stage"], { allowFailure: true }),
    );
    for (const path of normalized) {
      if (isInsideSubmodule(path, repoSubmodules)) {
        submodulePaths.push(path);
      } else {
        scopedPaths.push(path);
      }
    }
    if (submodulePaths.length > 0) {
      logWarning(
        "engine",
        `scoped stage: dropping ${submodulePaths.length} keyFile(s) inside git submodule(s): ${submodulePaths.join(", ")}`,
        { file: "git-service.ts" },
      );
    }

    // Drop entries that don't exist on disk. The LLM occasionally lists files
    // it intended to write but didn't (or names them with wrong casing/path).
    // Pre-`b304f738b` `git add -A` swallowed these silently; the scoped
    // pathspec form passes each path explicitly, so a single bad entry made
    // the whole commit fail (see #5500). Filter so valid paths still commit.
    const missing: string[] = [];
    const existing: string[] = [];
    for (const path of scopedPaths) {
      if (existsSync(join(this.basePath, path))) {
        existing.push(path);
      } else {
        missing.push(path);
      }
    }
    if (missing.length > 0) {
      logWarning(
        "engine",
        `scoped stage: dropping ${missing.length} non-existent keyFile(s) from task commit: ${missing.join(", ")}`,
        { file: "git-service.ts" },
      );
    }

    const paths = Array.from(new Set(existing));
    if (paths.length === 0) return false;

    try {
      nativeAddPaths(this.basePath, paths);
      return true;
    } catch (err) {
      // Defense-in-depth: even after existence filtering, libgit2/git can
      // still reject paths (gitignore matches, case-only differences on
      // case-insensitive FS, submodule boundaries). Returning false lets
      // autoCommit fall through to smartStage so the commit still goes out
      // — restoring the resilience the unscoped path used to provide.
      const msg = err instanceof Error ? err.message : String(err);
      logWarning(
        "engine",
        `scoped stage failed (${msg}); falling back to smartStage`,
        { file: "git-service.ts" },
      );
      return false;
    }
  }

  /**
   * Stage files (smart staging) and commit.
   * Returns the commit message string on success, or null if nothing to commit.
   * Uses `git commit -F -` with stdin pipe for safe multi-line message handling.
   */
  commit(opts: CommitOptions): string | null {
    this.smartStage();

    // Check if anything was actually staged
    if (!nativeHasStagedChanges(this.basePath) && !opts.allowEmpty) return null;

    nativeCommit(this.basePath, opts.message, { allowEmpty: opts.allowEmpty ?? false });
    return opts.message;
  }

  /**
   * Auto-commit dirty working tree.
   *
   * When `taskContext` is provided, generates a meaningful conventional commit
   * message from the task execution results (one-liner, title, inferred type).
   * Falls back to a generic `chore()` message when no context is available
   * (e.g. pre-switch commits, stop commits, state rebuild commits).
   *
   * Returns the commit message on success, or null if nothing to commit.
   * @param extraExclusions Additional paths to exclude from staging (e.g. [".gsd/"] for pre-switch commits).
   * @param knownDirty Fresh caller-provided dirty status; when omitted, autoCommit probes the tree.
   */
  autoCommit(
    unitType: string,
    unitId: string,
    extraExclusions: readonly string[] = [],
    taskContext?: TaskCommitContext,
    knownDirty?: boolean,
  ): string | null {
    // Quick check: is there anything dirty at all?
    // Native path uses libgit2 (single syscall), fallback spawns git.
    if (knownDirty === false) return null;
    if (knownDirty !== true && !nativeHasChanges(this.basePath)) return null;

    const scoped = taskContext
      ? this.scopedStageTaskFiles(taskContext, extraExclusions)
      : false;
    if (!scoped) this.smartStage(extraExclusions);

    // After smart staging, check if anything was actually staged
    // (all changes might have been runtime files that got excluded)
    if (!nativeHasStagedChanges(this.basePath)) return null;

    const message = taskContext
      ? buildTaskCommitMessage(taskContext)
      : `chore: auto-commit after ${unitType}\n\nGSD-Unit: ${unitId}`;
    try {
      nativeCommit(this.basePath, message, { allowEmpty: false });
    } catch (err) {
      // Some pre-commit hooks intentionally rewrite files and fail the first
      // commit to force a re-stage + retry.
      if (!nativeHasChanges(this.basePath)) throw err;
      const retriedScoped = taskContext
        ? this.scopedStageTaskFiles(taskContext, extraExclusions)
        : false;
      if (!retriedScoped) this.smartStage(extraExclusions);
      if (!nativeHasStagedChanges(this.basePath)) throw err;
      nativeCommit(this.basePath, message, { allowEmpty: false });
    }
    // nativeHasChanges() uses a short TTL cache in fallback mode; invalidate it
    // after a successful commit so post-commit checks observe a clean tree.
    _resetHasChangesCache();

    // Absorb any preceding gsd snapshot commits into this real commit.
    // Walk backwards from HEAD~1 counting consecutive snapshot subjects,
    // then soft-reset to before them and re-commit with the same message.
    this.absorbSnapshotCommits(message);

    return message;
  }

  /**
   * Squash consecutive `gsd snapshot:` commits that sit immediately below
   * HEAD into the current HEAD commit. This keeps the git history clean
   * after automated snapshot commits are superseded by real work.
   *
   * Guards:
   * - Honors the `absorb_snapshot_commits` opt-out.
   * - Preserves snapshots reachable from any remote-tracking ref.
   * - Saves HEAD SHA before reset; restores it if the re-commit fails.
   *
   * Does nothing if there are no snapshot commits to absorb.
   */
  private absorbSnapshotCommits(headMessage: string): void {
    try {
      if (this.prefs.absorb_snapshot_commits === false) return;

      const GSD_SNAPSHOT_PREFIX = "gsd snapshot:";
      let count = 0;

      // Walk back from HEAD~1 counting consecutive snapshot commits (cap at 10)
      for (let i = 1; i <= 10; i++) {
        const subject = nativeCommitSubject(this.basePath, `HEAD~${i}`);
        if (!subject.startsWith(GSD_SNAPSHOT_PREFIX)) break;
        count = i;
      }

      if (count === 0) return;

      // Every newer snapshot descends from the oldest one, even if only
      // part of the batch was pushed. A failed lookup exits before the reset.
      const published = runGit(this.basePath, [
        "for-each-ref", "--count=1", "--contains", `HEAD~${count}`, "refs/remotes/",
      ]);
      if (published) return;

      const resetTarget = `HEAD~${count + 1}`;
      // Save HEAD SHA so we can restore if the re-commit fails
      const savedHead = execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: this.basePath,
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf-8",
      }).trim();

      nativeResetSoft(this.basePath, resetTarget);

      // Re-run smartStage so the same RUNTIME_EXCLUSION_PATHS apply.
      // Snapshot commits used nativeAddTracked (git add -u) which stages
      // ALL tracked modifications including .gsd/ state files. Without
      // re-staging, those .gsd/ changes leak into the absorbed commit.
      this.smartStage();

      try {
        nativeCommit(this.basePath, headMessage, { allowEmpty: false });
      } catch {
        // Re-commit failed — restore original HEAD to avoid leaving the
        // repo in a partially-reset state with no commit
        nativeResetSoft(this.basePath, savedHead);
      }
    } catch {
      // Non-fatal — if squash fails, the commits remain unsquashed
    }
  }

  // ─── Branch Queries ────────────────────────────────────────────────────

  /**
   * Get the integration branch for this repo — the branch that slice
   * branches are created from and merged back into.
   *
   * This is often `main` or `master`, but not necessarily. When a user
   * starts GSD on a feature branch like `f-123-new-thing`, that branch
   * is recorded as the integration target, and all slice branches merge
   * back into it — not the repo's default branch. The name "main branch"
   * in variable names is historical; think of it as "integration branch".
   *
   * Resolution order:
   * 1. Explicit `main_branch` preference (user override, highest priority)
   * 2. Milestone integration branch from metadata file (recorded at milestone start)
   * 3. Worktree base branch (worktree/<name>)
   * 4. origin/HEAD symbolic-ref → main/master fallback → current branch
   */
  getMainBranch(): string {
    // Explicit preference takes priority (double-check validity as defense-in-depth)
    if (this.prefs.main_branch && VALID_BRANCH_NAME.test(this.prefs.main_branch)) {
      return this.prefs.main_branch;
    }

    // Check milestone integration branch — recorded when auto-mode starts
    if (this._milestoneId) {
      const resolved = resolveMilestoneIntegrationBranch(this.basePath, this._milestoneId);
      if (resolved.effectiveBranch) {
        return resolved.effectiveBranch;
      }
    }

    const wtName = detectWorktreeName(this.basePath);
    if (wtName) {
      // Auto-mode worktrees use milestone/<MID> branches (wtName = milestone ID)
      const milestoneBranch = `milestone/${wtName}`;
      const currentBranch = nativeGetCurrentBranch(this.basePath);

      // If we're on a milestone/<MID> branch, use it (auto-mode case)
      if (currentBranch.startsWith("milestone/")) {
        return currentBranch;
      }

      // Otherwise check for manual worktree branch (worktree/<name>)
      const wtBranch = `worktree/${wtName}`;
      if (nativeBranchExists(this.basePath, wtBranch)) return wtBranch;

      return currentBranch;
    }

    // Repo-level default detection: origin/HEAD → main → master → current branch.
    // Native path uses libgit2 (single call), fallback spawns multiple git processes.
    return nativeDetectMainBranch(this.basePath);
  }

  /** Get the current branch name. Native libgit2 when available, execSync fallback. */
  getCurrentBranch(): string {
    return nativeGetCurrentBranch(this.basePath);
  }

  /**
   * Create a snapshot ref for the given label (typically a slice branch name).
   * Enabled by default; opt out with prefs.snapshots === false.
   * Ref path: refs/gsd/snapshots/<label>/<timestamp>
   * The ref points at HEAD, capturing the current commit before destructive operations.
   */
  createSnapshot(label: string): void {
    if (this.prefs.snapshots === false) return;

    const now = new Date();
    const ts = now.getFullYear().toString()
      + String(now.getMonth() + 1).padStart(2, "0")
      + String(now.getDate()).padStart(2, "0")
      + "-"
      + String(now.getHours()).padStart(2, "0")
      + String(now.getMinutes()).padStart(2, "0")
      + String(now.getSeconds()).padStart(2, "0");

    const refPath = `refs/gsd/snapshots/${label}/${ts}`;
    nativeUpdateRef(this.basePath, refPath, "HEAD");
  }

  /**
   * Run pre-merge verification check. Auto-detects test runner from project
   * files, or uses custom command from prefs.pre_merge_check.
   * Gated on prefs.pre_merge_check (false = skip, string = custom command).
   */
  runPreMergeCheck(): PreMergeCheckResult {
    if (this.prefs.pre_merge_check === false) {
      return { passed: true, skipped: true };
    }

    // Determine command: explicit string or auto-detect from package.json
    let command: string;
    if (typeof this.prefs.pre_merge_check === "string") {
      command = this.prefs.pre_merge_check;
    } else {
      // Auto-detect: look for package.json with a test script, then build the
      // command with the project's own package manager (lockfile /
      // packageManager detection — same helper as verification-gate, #2870).
      try {
        const pkg = readFileSync(join(this.basePath, "package.json"), "utf-8");
        const parsed = JSON.parse(pkg);
        if (parsed.scripts?.test) {
          const pm = detectPackageManager(this.basePath) ?? "npm";
          command = buildScriptCommand(pm, "test");
        } else {
          return { passed: true, skipped: true };
        }
      } catch {
        return { passed: true, skipped: true };
      }
    }

    // Tokenize and run via execFileSync (no shell). Shell metacharacters in
    // user-supplied prefs.pre_merge_check would otherwise be interpreted as
    // chaining/redirection (e.g. `;`, `&&`, `|`, backticks) — a privesc
    // surface in repos with a checked-in `.gsd/PREFERENCES.md`.
    // (Issue #4980 HIGH-2)
    if (containsUnquotedShellControl(command)) {
      return {
        passed: false,
        skipped: false,
        command,
        error:
          "pre_merge_check contains shell metacharacters (;, &&, |, $, backticks, redirects). " +
          "Put complex commands in a script file (e.g. './scripts/pre-merge.sh') and reference the script path instead.",
      };
    }

    const tokens = tokenizePreMergeCommand(command);
    if (tokens.length === 0) {
      return { passed: true, skipped: true };
    }

    try {
      execFileSync(tokens[0]!, tokens.slice(1), {
        cwd: this.basePath,
        stdio: "pipe",
        encoding: "utf-8",
        env: GIT_NO_PROMPT_ENV,
      });
      return { passed: true, skipped: false, command };
    } catch (err) {
      const msg = getErrorMessage(err);
      return { passed: false, skipped: false, command, error: msg };
    }
  }

}

// ─── Draft PR Creation ─────────────────────────────────────────────────────

/**
 * Create a draft pull request for a completed milestone using `gh pr create`.
 * Returns the PR URL on success, or null on failure.
 * Non-fatal: callers should treat failure as best-effort.
 */
export function createDraftPR(
  basePath: string,
  milestoneId: string,
  title: string,
  body: string,
  opts?: { head?: string; base?: string; env?: NodeJS.ProcessEnv },
): string | null {
  try {
    const args = [
      "pr", "create", "--draft",
      "--title", title,
      "--body", body,
    ];
    if (opts?.head) args.push("--head", opts.head);
    if (opts?.base) args.push("--base", opts.base);
    const result = execFileSync("gh", args, {
      cwd: basePath,
      encoding: "utf8",
      timeout: 30000,
      env: opts?.env ?? GIT_NO_PROMPT_ENV,
    });
    return result.trim();
  } catch {
    return null;
  }
}

// ─── Factory ───────────────────────────────────────────────────────────────

/** Create a GitServiceImpl with the current effective git preferences. */
export function createGitService(basePath: string): GitServiceImpl {
  const gitPrefs = loadEffectiveGSDPreferences()?.preferences?.git ?? {};
  return new GitServiceImpl(basePath, gitPrefs);
}

function buildTurnSnapshotLabel(unitType: string, unitId: string): string {
  const raw = `${unitType}/${unitId}`.trim();
  if (!raw) return "turn";
  return raw
    .replace(/[^a-zA-Z0-9._/-]/g, "-")
    .replace(/\/{2,}/g, "/")
    .replace(/-{2,}/g, "-")
    .replace(/^[-/]+|[-/]+$/g, "") || "turn";
}

export function handleTurnGitActionError(action: TurnGitActionMode, err: unknown): TurnGitActionResult {
  if (isInfrastructureError(err)) {
    throw err;
  }
  const errorWithStreams = err as { stderr?: string; message?: string };
  return {
    action,
    status: "failed",
    failureClass: classifyTurnGitActionFailure(action, err),
    error: errorWithStreams.stderr?.trim() || errorWithStreams.message || getErrorMessage(err),
  };
}

const TRANSIENT_GIT_FAILURE_PATTERNS: readonly RegExp[] = [
  /index\.lock/i,
  /another git process/i,
  /unable to create ['"].*\.lock['"]/i,
  /could not lock/i,
  /cannot lock ref/i,
  /resource temporarily unavailable/i,
];

const GIT_OWNED_TRANSIENT_GIT_FAILURE_PATTERNS: readonly RegExp[] = [
  /(?:^|\n)(?:fatal|error):[^\n]*index\.lock/i,
  /(?:^|\n)(?:fatal|error):[^\n]*another git process/i,
  /(?:^|\n)(?:fatal|error):[^\n]*unable to create ['"].*\.lock['"]/i,
  /(?:^|\n)(?:fatal|error):[^\n]*could not lock/i,
  /(?:^|\n)(?:fatal|error):[^\n]*cannot lock ref/i,
  /(?:^|\n)(?:fatal|error):[^\n]*resource temporarily unavailable/i,
  /(?:^|\n)another git process seems to be running/i,
];

function classifyTurnGitActionFailure(action: TurnGitActionMode, err: unknown): TurnGitFailureClass {
  const errorWithStreams = err as { stderr?: string; message?: string; status?: number };
  const stderr = errorWithStreams.stderr?.trim() ?? "";
  const message = errorWithStreams.message ?? getErrorMessage(err);
  const combined = `${stderr}\n${message}`;
  // A clean exit-1 is git's canonical "a hook rejected the commit" signal, but the
  // numeric status can be missing or rewritten (wrapped errors, signal kills). When
  // status is absent, fall back to output shape: git announces its own commit
  // failures with a leading `fatal:`/`error:` diagnostic, whereas hooks emit
  // arbitrary stderr. This keeps hook rejections whose status was dropped routing
  // into bounded git-commit remediation instead of silently pausing as `unknown`.
  const status = errorWithStreams.status;
  const isCommitHookRejection =
    action === "commit" &&
    stderr !== "" &&
    (status === 1 || (status == null && !/(?:^|\n)(?:fatal|error):/i.test(stderr)));
  if (isCommitHookRejection) {
    if (GIT_OWNED_TRANSIENT_GIT_FAILURE_PATTERNS.some((pattern) => pattern.test(stderr))) {
      return "transient";
    }
    return "hook-content";
  }
  if (TRANSIENT_GIT_FAILURE_PATTERNS.some((pattern) => pattern.test(combined))) {
    return "transient";
  }
  return "unknown";
}

function mergeTurnGitFailureClasses(classes: readonly TurnGitFailureClass[]): TurnGitFailureClass {
  if (classes.includes("hook-content")) return "hook-content";
  if (classes.includes("unknown")) return "unknown";
  if (classes.includes("transient")) return "transient";
  return "unknown";
}

export function isRepositoryDirty(repoRoot: string): boolean {
  try {
    return runGit(repoRoot, ["status", "--porcelain"]).length > 0;
  } catch {
    // Fallback preserves legacy behavior if explicit status probing fails.
    return nativeHasChanges(repoRoot);
  }
}

function collectRepositoryDirtyStatus(basePath: string): Record<string, boolean> {
  const preferences = loadEffectiveGSDPreferences(basePath)?.preferences;
  const registry = createRepositoryRegistryFromPreferences(basePath, preferences);
  const dirtyByRepository: Record<string, boolean> = {};
  const registeredRoots = new Set(registry.repositories.map((repo) => resolve(repo.root)));
  for (const repo of registry.repositories) {
    dirtyByRepository[repo.id] = isRepositoryDirty(repo.root);
  }
  for (const repoRoot of findUndeclaredNestedGitRepositories(registry.projectRoot, registeredRoots)) {
    const dirty = isRepositoryDirty(repoRoot);
    if (!dirty) continue;

    const relPath = relative(registry.projectRoot, repoRoot).split(sep).join("/") || repoRoot;
    const label = `${relPath} (undeclared)`;
    dirtyByRepository[label] = true;
    logWarning(
      "engine",
      `undeclared dirty nested git repo ${relPath}; declare it under workspace.repositories or commit manually`,
      { file: "git-service.ts" },
    );
  }
  return dirtyByRepository;
}

const UNDECLARED_NESTED_REPO_SCAN_MAX_DEPTH = 4;
const UNDECLARED_NESTED_REPO_SKIP_DIRS = new Set([
  ".git",
  ".gsd",
  ".gsd-worktrees",
  "node_modules",
  "dist",
  "dist-test",
]);

function findUndeclaredNestedGitRepositories(projectRoot: string, registeredRoots: ReadonlySet<string>): string[] {
  const found: string[] = [];

  function visit(dir: string, depth: number): void {
    if (depth >= UNDECLARED_NESTED_REPO_SCAN_MAX_DEPTH) return;

    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (UNDECLARED_NESTED_REPO_SKIP_DIRS.has(entry.name)) continue;

      const child = join(dir, entry.name);
      const childRoot = resolve(child);
      const hasGitDir = existsSync(join(child, ".git"));
      const isRegistered = registeredRoots.has(childRoot);
      if (hasGitDir && !isRegistered) {
        found.push(childRoot);
        continue;
      }
      visit(child, depth + 1);
    }
  }

  visit(projectRoot, 0);
  return found;
}

function runPerRepositoryCommitAction(args: {
  basePath: string;
  unitType: string;
  unitId: string;
  taskContext?: TaskCommitContext;
  targetRepositories?: string[];
  dirtyRepositories?: Record<string, boolean>;
}): {
  commitMessages: Record<string, string>;
  commitErrors: Record<string, string>;
  commitFailureClasses: Record<string, TurnGitFailureClass>;
  skippedRepositories: string[];
} {
  const preferences = loadEffectiveGSDPreferences(args.basePath)?.preferences;
  const registry = createRepositoryRegistryFromPreferences(args.basePath, preferences);
  const repoIds = args.targetRepositories?.length ? args.targetRepositories : defaultRepositoryTargets(registry);
  const gitPrefs = preferences?.git ?? {};
  const commitMessages: Record<string, string> = {};
  const commitErrors: Record<string, string> = {};
  const commitFailureClasses: Record<string, TurnGitFailureClass> = {};
  const skippedRepositories: string[] = [];

  for (const repoId of repoIds) {
    const repo = registry.byId.get(repoId);
    if (!repo) {
      commitErrors[repoId] = `unknown repository target: ${repoId}`;
      commitFailureClasses[repoId] = "unknown";
      continue;
    }
    if (repo.commitPolicy === "skip") {
      skippedRepositories.push(repo.id);
      continue;
    }

    try {
      const message =
        new GitServiceImpl(repo.root, gitPrefs).autoCommit(
          args.unitType,
          args.unitId,
          [],
          args.taskContext,
          args.dirtyRepositories?.[repo.id],
        ) ?? "";
      if (message) {
        commitMessages[repo.id] = message;
      }
    } catch (err) {
      commitErrors[repo.id] = getErrorMessage(err);
      commitFailureClasses[repo.id] = classifyTurnGitActionFailure("commit", err);
    }
  }

  return { commitMessages, commitErrors, commitFailureClasses, skippedRepositories };
}

export function runTurnGitAction(args: {
  basePath: string;
  action: TurnGitActionMode;
  unitType: string;
  unitId: string;
  taskContext?: TaskCommitContext;
  targetRepositories?: string[];
}): TurnGitActionResult {
  try {
    // Force fresh working-tree status per turn; nativeHasChanges caches briefly.
    _resetHasChangesCache();
    const dirtyRepositories = collectRepositoryDirtyStatus(args.basePath);
    const dirty = Object.values(dirtyRepositories).some(Boolean);
    if (args.action === "status-only") {
      return {
        action: args.action,
        status: "ok",
        dirty,
        dirtyRepositories,
      };
    }

    const git = createGitService(args.basePath);
    if (args.action === "snapshot") {
      const label = buildTurnSnapshotLabel(args.unitType, args.unitId);
      git.createSnapshot(label);
      return {
        action: args.action,
        status: "ok",
        snapshotLabel: label,
        dirty,
        dirtyRepositories,
      };
    }

    const repoCommitResult = runPerRepositoryCommitAction({ ...args, dirtyRepositories });
    if (Object.keys(repoCommitResult.commitErrors).length > 0) {
      return {
        action: args.action,
        status: "failed",
        failureClass: mergeTurnGitFailureClasses(Object.values(repoCommitResult.commitFailureClasses)),
        error: Object.entries(repoCommitResult.commitErrors)
          .map(([repoId, msg]) => `${repoId}: ${msg}`)
          .join("; "),
        dirty,
        dirtyRepositories,
        commitMessages: repoCommitResult.commitMessages,
        commitErrors: repoCommitResult.commitErrors,
        skippedRepositories: repoCommitResult.skippedRepositories,
      };
    }

    const primaryMessage = Object.values(repoCommitResult.commitMessages)[0];
    return {
      action: args.action,
      status: "ok",
      commitMessage: primaryMessage,
      dirty,
      dirtyRepositories,
      commitMessages: repoCommitResult.commitMessages,
      skippedRepositories: repoCommitResult.skippedRepositories,
    };
  } catch (err) {
    return handleTurnGitActionError(args.action, err);
  }
}

// ─── Commit Type Inference ─────────────────────────────────────────────────

/**
 * Infer a conventional commit type from a title (and optional one-liner).
 * Uses case-insensitive word-boundary matching against known keywords.
 * Returns "feat" when no keywords match.
 *
 * Used for both slice squash-merge titles and task commit messages.
 */
export function inferCommitType(title: string, oneLiner?: string): string {
  const lower = `${title} ${oneLiner || ""}`.toLowerCase();

  for (const [keywords, commitType] of COMMIT_TYPE_RULES) {
    for (const keyword of keywords) {
      // "clean up" is multi-word — use indexOf for it
      if (keyword.includes(" ")) {
        if (lower.includes(keyword)) return commitType;
      } else {
        // Word boundary match: keyword must not be surrounded by word chars
        const re = new RegExp(`\\b${keyword}\\b`, "i");
        if (re.test(lower)) return commitType;
      }
    }
  }

  return "feat";
}
