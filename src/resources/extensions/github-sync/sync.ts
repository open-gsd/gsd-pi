/**
 * Core GitHub sync engine.
 *
 * Entry point: `runGitHubSync()` — called from the GSD post-unit pipeline.
 * Routes to per-event sync functions based on the unit type, reads GSD
 * files to build GitHub entities, and persists the sync mapping.
 *
 * All errors are caught internally — sync failures never block execution.
 */

import { parseSummary } from "../gsd/files.js";
import {
  getMilestone,
  getMilestoneSlices,
  getSlice,
  getSliceTasks,
  isDbAvailable,
} from "../gsd/gsd-db.js";
import { openExistingWorkflowDatabase } from "../gsd/db-workspace.js";
import { readMilestones, readMilestoneSlices, readSliceTasks } from "../gsd/db/lifecycle-read.js";
import { normalizeLegacyLifecycleStatus } from "../gsd/status-guards.js";
import { debugLog } from "../gsd/debug-logger.js";
import { loadEffectiveGSDPreferences } from "../gsd/preferences.js";

import type { GitHubSyncConfig, SyncEntityRecord, SyncMapping } from "./types.js";
import {
  loadSyncMapping,
  saveSyncMapping,
  createEmptyMapping,
  getMilestoneRecord,
  getSliceRecord,
  getTaskRecord,
  setMilestoneRecord,
  setSliceRecord,
  setTaskRecord,
} from "./mapping.js";
import {
  ghIsAvailable,
  ghHasRateLimit,
  ghDetectRepo,
  ghCreateIssue,
  ghCloseIssue,
  ghAddComment,
  ghCreateMilestone,
  ghCloseMilestone,
  ghCreatePR,
  ghMarkPRReady,
  ghMergePR,
  ghCreateBranch,
  ghPushBranch,
  ghAddToProject,
  ghAddSubIssue,
  ghGetParentIssue,
} from "./cli.js";
import {
  formatMilestoneIssueBody,
  formatSlicePRBody,
  formatTaskIssueBody,
  formatSummaryComment,
} from "./templates.js";

type GhCloseIssue = typeof ghCloseIssue;
type GhCloseMilestone = typeof ghCloseMilestone;
type GhCreateIssue = typeof ghCreateIssue;
type GhCreateMilestone = typeof ghCreateMilestone;
type GhAddSubIssue = typeof ghAddSubIssue;
type GhGetParentIssue = typeof ghGetParentIssue;

let _ghCloseIssueImpl: GhCloseIssue = ghCloseIssue;
let _ghDetectRepoImpl = ghDetectRepo;
let _ghCloseMilestoneImpl: GhCloseMilestone = ghCloseMilestone;
let _ghCreateIssueImpl: GhCreateIssue = ghCreateIssue;
let _ghCreateMilestoneImpl: GhCreateMilestone = ghCreateMilestone;
let _ghAddSubIssueImpl: GhAddSubIssue = ghAddSubIssue;
let _ghGetParentIssueImpl: GhGetParentIssue = ghGetParentIssue;

/** Test hook: override gh close calls (reset with null). */
export function _setGhCloseOverridesForTest(overrides: {
  detectRepo?: typeof ghDetectRepo;
  closeIssue?: GhCloseIssue;
  closeMilestone?: GhCloseMilestone;
} | null): void {
  _ghCloseIssueImpl = overrides?.closeIssue ?? ghCloseIssue;
  _ghDetectRepoImpl = overrides?.detectRepo ?? ghDetectRepo;
  _ghCloseMilestoneImpl = overrides?.closeMilestone ?? ghCloseMilestone;
}

/** Test hook: override issue creation and sub-issue linking (reset with null). */
export function _setGhCreateOverridesForTest(overrides: {
  createIssue?: GhCreateIssue;
  createMilestone?: GhCreateMilestone;
  addSubIssue?: GhAddSubIssue;
  getParentIssue?: GhGetParentIssue;
} | null): void {
  _ghCreateIssueImpl = overrides?.createIssue ?? ghCreateIssue;
  _ghCreateMilestoneImpl = overrides?.createMilestone ?? ghCreateMilestone;
  _ghAddSubIssueImpl = overrides?.addSubIssue ?? ghAddSubIssue;
  _ghGetParentIssueImpl = overrides?.getParentIssue ?? ghGetParentIssue;
}

// ─── DB-Backed Sync Data ────────────────────────────────────────────────────

/**
 * Post-cutover the DB is the read authority for project state; roadmap/plan
 * markdown is a pure projection. Issue/PR body data is sourced from DB rows.
 */
function ensureSyncDb(basePath: string): void {
  if (isDbAvailable()) return;
  openExistingWorkflowDatabase(basePath);
}

export interface MilestoneSyncData {
  title: string;
  vision: string;
  successCriteria: string[];
  slices: Array<{ id: string; title: string }>;
}

/** Milestone title/vision/criteria/slice list for GitHub body rendering. */
export function loadMilestoneSyncData(mid: string): MilestoneSyncData | null {
  if (!isDbAvailable()) return null;
  const milestone = getMilestone(mid);
  if (!milestone) return null;
  return {
    title: milestone.title,
    vision: milestone.vision,
    successCriteria: milestone.success_criteria,
    slices: getMilestoneSlices(mid).map((s) => ({ id: s.id, title: s.title })),
  };
}

export interface SliceSyncTask {
  id: string;
  title: string;
  description: string;
  files?: string[];
  verify?: string;
}

export interface SliceSyncData {
  title: string;
  goal: string;
  mustHaves: string[];
  demo: string;
  tasks: SliceSyncTask[];
}

/** Slice goal/must-haves/demo plus task list for GitHub body rendering. */
export function loadSliceSyncData(mid: string, sid: string): SliceSyncData | null {
  if (!isDbAvailable()) return null;
  const slice = getSlice(mid, sid);
  if (!slice) return null;
  return {
    title: slice.title,
    goal: slice.goal,
    // The PLAN projection renders its "Must-Haves" bullets from the slice
    // success_criteria column, so those lines are the DB-side must-haves.
    mustHaves: slice.success_criteria
      .split(/\n+/)
      .map((line) => line.trim().replace(/^[-*]\s+/, ""))
      .filter(Boolean),
    demo: slice.demo,
    tasks: getSliceTasks(mid, sid).map((t) => ({
      id: t.id,
      title: t.title,
      description: t.description,
      ...(t.files.length > 0 ? { files: t.files } : {}),
      ...(t.verify ? { verify: t.verify } : {}),
    })),
  };
}

// ─── Entry Point ────────────────────────────────────────────────────────────

/**
 * Main sync entry point — called from GSD post-unit pipeline.
 * Routes to the appropriate sync function based on unit type.
 */
export async function runGitHubSync(
  basePath: string,
  unitType: string,
  unitId: string,
): Promise<void> {
  try {
    const config = loadGitHubSyncConfig(basePath);
    if (!config?.enabled) return;
    if (!ghIsAvailable()) {
      debugLog("github-sync", { skip: "gh CLI not available" });
      return;
    }

    // Resolve repo
    const repo = config.repo ?? resolveRepo(basePath);
    if (!repo) {
      debugLog("github-sync", { skip: "could not detect repo" });
      return;
    }

    // Rate limit check
    if (!ghHasRateLimit(basePath)) {
      debugLog("github-sync", { skip: "rate limit low" });
      return;
    }

    // Load or init mapping
    let mapping = loadSyncMapping(basePath) ?? createEmptyMapping(repo);
    mapping.repo = repo;

    // Parse unit ID parts
    const parts = unitId.split("/");
    const [mid, sid, tid] = parts;

    // Route by unit type
    switch (unitType) {
      case "plan-milestone":
        if (mid) await syncMilestonePlan(basePath, mapping, config, mid);
        break;
      case "plan-slice":
      case "research-slice":
        if (mid && sid) await syncSlicePlan(basePath, mapping, config, mid, sid);
        break;
      case "execute-task":
      case "reactive-execute":
        if (mid && sid && tid) await syncTaskComplete(basePath, mapping, config, mid, sid, tid);
        break;
      case "complete-slice":
        if (mid && sid) await syncSliceComplete(basePath, mapping, config, mid, sid);
        break;
      case "complete-milestone":
        if (mid) await syncMilestoneComplete(basePath, mapping, config, mid);
        break;
    }

    saveSyncMapping(basePath, mapping);
  } catch (err) {
    debugLog("github-sync", { error: String(err) });
  }
}

export function shouldCreateSlicePrForSyncEvent(
  unitType: string,
  config: Pick<GitHubSyncConfig, "slice_prs">,
): boolean {
  return unitType === "complete-slice" && config.slice_prs !== false;
}

// ─── Per-Event Sync Functions ───────────────────────────────────────────────

/**
 * Create the GitHub milestone and tracking issue for a planned milestone.
 * Returns the errors of failed creation steps (empty on success). A mapping
 * record is written only when both entities were created — mapping records
 * must only ever describe successfully created pairs.
 */
async function syncMilestonePlan(
  basePath: string,
  mapping: SyncMapping,
  config: GitHubSyncConfig,
  mid: string,
): Promise<string[]> {
  // Skip if already synced
  if (getMilestoneRecord(mapping, mid)) return [];

  // Load milestone data from the DB (post-cutover read authority)
  ensureSyncDb(basePath);
  const roadmap = loadMilestoneSyncData(mid);
  if (!roadmap) return [];

  const title = `${mid}: ${roadmap.title || "Milestone"}`;

  // Create GitHub Milestone
  const milestoneResult = _ghCreateMilestoneImpl(
    basePath,
    mapping.repo,
    title,
    roadmap.vision || "",
  );
  if (!milestoneResult.ok) {
    debugLog("github-sync", { phase: "create-milestone", mid, error: milestoneResult.error });
    return [`milestone ${mid}: could not create GitHub milestone: ${milestoneResult.error}`];
  }
  const ghMilestoneNumber = milestoneResult.data!;

  // Create tracking issue
  const issueBody = formatMilestoneIssueBody({
    id: mid,
    title: roadmap.title || "Milestone",
    vision: roadmap.vision,
    successCriteria: roadmap.successCriteria,
    slices: roadmap.slices?.map(s => ({
      id: s.id,
      title: s.title,
    })),
  });

  const issueResult = _ghCreateIssueImpl(basePath, {
    repo: mapping.repo,
    title: `${mid}: ${roadmap.title || "Milestone"} — Tracking`,
    body: issueBody,
    labels: config.labels,
    milestone: ghMilestoneNumber,
  });
  if (!issueResult.ok) {
    debugLog("github-sync", { phase: "create-tracking-issue", mid, error: issueResult.error });
    return [`milestone ${mid}: could not create tracking issue: ${issueResult.error}`];
  }

  // Add to project if configured
  if (config.project) {
    ghAddToProject(basePath, mapping.repo, config.project, issueResult.data!);
  }

  setMilestoneRecord(mapping, mid, {
    issueNumber: issueResult.data!,
    ghMilestoneNumber,
    lastSyncedAt: new Date().toISOString(),
    state: "open",
  });

  debugLog("github-sync", {
    phase: "milestone-synced",
    mid,
    milestone: ghMilestoneNumber,
    issue: issueResult.data,
  });
  return [];
}

/**
 * Create the task sub-issues of a planned slice. Returns the errors of failed
 * creation steps (empty on success). The slice record is written only when
 * every task issue creation succeeded — a record would mark the slice synced
 * and block retries of the failed creations.
 */
async function syncSlicePlan(
  basePath: string,
  mapping: SyncMapping,
  config: GitHubSyncConfig,
  mid: string,
  sid: string,
): Promise<string[]> {
  const existingSlice = getSliceRecord(mapping, mid, sid);
  if (existingSlice) {
    // The slice is already mapped — creation is done and must not re-run
    // (that would duplicate issues). Only repair task records whose native
    // sub-issue link failed earlier.
    await reconcileTaskSubIssueLinks(basePath, mapping, mid, sid);
    return [];
  }

  // Ensure milestone is synced first
  if (!getMilestoneRecord(mapping, mid)) {
    const milestoneErrors = await syncMilestonePlan(basePath, mapping, config, mid);
    if (!getMilestoneRecord(mapping, mid)) {
      // Without the milestone record there is no tracking issue to attach the
      // task issues to — creating them would orphan them on GitHub.
      return [`milestone ${mid} is not synced (${milestoneErrors[0] ?? "no milestone data"}); skipped creating issues for slice ${mid}/${sid}`];
    }
  }
  const milestoneRecord = getMilestoneRecord(mapping, mid)!;

  // Load slice plan data from the DB (post-cutover read authority)
  ensureSyncDb(basePath);
  const plan = loadSliceSyncData(mid, sid);
  if (!plan) return [];

  const sliceBranch = `milestone/${mid}/${sid}`;

  // Create task sub-issues first (so we can link them in the PR body)
  const taskIssueNumbers: Array<{ id: string; title: string; issueNumber?: number }> = [];
  const taskErrors: string[] = [];

  for (const task of plan.tasks) {
    // Skip if already synced — but repair a pending failed sub-issue link.
    if (getTaskRecord(mapping, mid, sid, task.id)) {
      const existing = getTaskRecord(mapping, mid, sid, task.id)!;
      if (existing.lastSyncError) {
        await reconcileTaskSubIssueLink(basePath, mapping, mid, sid, task.id, existing);
      }
      taskIssueNumbers.push({ id: task.id, title: task.title, issueNumber: existing.issueNumber });
      continue;
    }

    const taskBody = formatTaskIssueBody({
      id: task.id,
      title: task.title,
      description: task.description,
      files: task.files,
      verifyCriteria: task.verify ? [task.verify] : undefined,
    });

    const taskResult = _ghCreateIssueImpl(basePath, {
      repo: mapping.repo,
      title: `${mid}/${sid}/${task.id}: ${task.title}`,
      body: taskBody,
      labels: config.labels,
      milestone: milestoneRecord?.ghMilestoneNumber,
      parentIssue: milestoneRecord?.issueNumber,
    });

    if (taskResult.ok) {
      const record: SyncEntityRecord = {
        issueNumber: taskResult.data!,
        lastSyncedAt: new Date().toISOString(),
        state: "open",
      };
      // Creation and attachment are separate outcomes: the created issue is
      // preserved even when the native link failed, and the failure is
      // persisted so a later sync retries the link instead of re-creating.
      if (taskResult.attachmentError) {
        record.lastSyncError = taskResult.attachmentError;
        debugLog("github-sync", {
          phase: "task-subissue-link-failed",
          mid,
          sid,
          tid: task.id,
          issue: taskResult.data,
          error: taskResult.attachmentError,
        });
      }
      setTaskRecord(mapping, mid, sid, task.id, record);
      taskIssueNumbers.push({ id: task.id, title: task.title, issueNumber: taskResult.data! });

      if (config.project) {
        ghAddToProject(basePath, mapping.repo, config.project, taskResult.data!);
      }
    } else {
      debugLog("github-sync", {
        phase: "task-issue-creation-failed",
        mid,
        sid,
        tid: task.id,
        error: taskResult.error,
      });
      taskErrors.push(`task ${mid}/${sid}/${task.id}: ${taskResult.error}`);
      taskIssueNumbers.push({ id: task.id, title: task.title });
    }
  }

  // A slice with failed task creations must not be marked synced — the
  // zero-record would hide the failure and block retries forever.
  if (taskErrors.length > 0) return taskErrors;

  setSliceRecord(mapping, mid, sid, {
    issueNumber: 0,
    prNumber: 0,
    branch: sliceBranch,
    lastSyncedAt: new Date().toISOString(),
    state: "open",
  });

  debugLog("github-sync", {
    phase: "slice-synced",
    mid,
    sid,
    pr: 0,
    taskIssues: taskIssueNumbers.filter(t => t.issueNumber).length,
  });
  return [];
}

// ─── Sub-Issue Link Reconciliation ──────────────────────────────────────────

/**
 * Repair a task record whose native sub-issue link failed after creation.
 * The child's current parent is checked first: an already-correct parent is
 * idempotent success, a different parent is reported as a conflict without
 * reparenting, and an unparented issue gets the link retried. Never
 * re-creates the issue and never deletes the mapping record. Returns true
 * when the record ends up with a confirmed or restored link.
 */
async function reconcileTaskSubIssueLink(
  basePath: string,
  mapping: SyncMapping,
  mid: string,
  sid: string,
  tid: string,
  record: SyncEntityRecord,
): Promise<boolean> {
  if (!record.lastSyncError) return false;
  const milestone = getMilestoneRecord(mapping, mid);
  if (!milestone) return false; // no known parent to link to; keep the pending error

  const parentResult = _ghGetParentIssueImpl(basePath, mapping.repo, record.issueNumber);
  if (!parentResult.ok) {
    // Parent lookup failed (API unavailable etc.) — keep the pending error.
    debugLog("github-sync", {
      phase: "task-subissue-reconcile-lookup-failed",
      mid, sid, tid,
      error: parentResult.error,
    });
    return false;
  }

  if (parentResult.data != null) {
    // Compare repository-qualified identity: a same-numbered issue in another
    // repository (GitHub allows cross-repo sub-issues) is a conflict, not a
    // confirmed link. A parent whose repository cannot be determined is also
    // treated as unconfirmed rather than silently accepted.
    const confirmed =
      parentResult.data.repo !== null &&
      parentResult.data.repo === mapping.repo &&
      parentResult.data.number === milestone.issueNumber;
    if (confirmed) {
      // Already correctly linked (e.g. the original mutation landed despite
      // a lost response) — clear the stale error.
      delete record.lastSyncError;
      record.lastSyncedAt = new Date().toISOString();
      setTaskRecord(mapping, mid, sid, tid, record);
      debugLog("github-sync", {
        phase: "task-subissue-already-linked",
        mid, sid, tid, issue: record.issueNumber,
      });
      return true;
    }
    // Conflicting parent: surface it, never silently reparent.
    const actual = parentResult.data.repo
      ? `${parentResult.data.repo}#${parentResult.data.number}`
      : `#${parentResult.data.number} (repository unknown)`;
    const conflict =
      `native sub-issue link for #${record.issueNumber} points at parent ${actual}, ` +
      `expected ${mapping.repo}#${milestone.issueNumber}; manual reparent required`;
    record.lastSyncError = conflict;
    record.lastSyncedAt = new Date().toISOString();
    setTaskRecord(mapping, mid, sid, tid, record);
    debugLog("github-sync", {
      phase: "task-subissue-parent-conflict",
      mid, sid, tid, error: conflict,
    });
    return false;
  }

  const linkResult = _ghAddSubIssueImpl(basePath, mapping.repo, milestone.issueNumber, record.issueNumber);
  if (!linkResult.ok) {
    record.lastSyncError =
      `issue created, but native sub-issue link to #${milestone.issueNumber} failed: ${linkResult.error}`;
    record.lastSyncedAt = new Date().toISOString();
    setTaskRecord(mapping, mid, sid, tid, record);
    debugLog("github-sync", {
      phase: "task-subissue-retry-failed",
      mid, sid, tid, error: record.lastSyncError,
    });
    return false;
  }

  delete record.lastSyncError;
  record.lastSyncedAt = new Date().toISOString();
  setTaskRecord(mapping, mid, sid, tid, record);
  debugLog("github-sync", {
    phase: "task-subissue-reconciled",
    mid, sid, tid, issue: record.issueNumber, parent: milestone.issueNumber,
  });
  return true;
}

/** Reconcile every task of a slice that carries a pending sub-issue link error. */
async function reconcileTaskSubIssueLinks(
  basePath: string,
  mapping: SyncMapping,
  mid: string,
  sid: string,
): Promise<number> {
  const prefix = `${mid}/${sid}/`;
  let reconciled = 0;
  for (const [key, record] of Object.entries(mapping.tasks)) {
    if (!key.startsWith(prefix) || !record.lastSyncError) continue;
    if (await reconcileTaskSubIssueLink(basePath, mapping, mid, sid, key.slice(prefix.length), record)) {
      reconciled++;
    }
  }
  return reconciled;
}

async function ensureSlicePullRequest(
  basePath: string,
  mapping: SyncMapping,
  mid: string,
  sid: string,
): Promise<number | null> {
  const sliceRecord = getSliceRecord(mapping, mid, sid);
  if (!sliceRecord) return null;
  if (sliceRecord.prNumber) return sliceRecord.prNumber;

  ensureSyncDb(basePath);
  const plan = loadSliceSyncData(mid, sid);
  if (!plan) return null;

  const sliceBranch = sliceRecord.branch || `milestone/${mid}/${sid}`;
  const milestoneBranch = `milestone/${mid}`;

  const branchResult = ghCreateBranch(basePath, sliceBranch, milestoneBranch);
  if (!branchResult.ok) {
    debugLog("github-sync", { phase: "create-slice-branch", error: branchResult.error });
  }

  const pushResult = ghPushBranch(basePath, sliceBranch);
  if (!pushResult.ok) {
    debugLog("github-sync", { phase: "push-slice-branch", error: pushResult.error });
    return null;
  }

  const tasks = (plan.tasks ?? []).map((task) => ({
    id: task.id,
    title: task.title,
    issueNumber: getTaskRecord(mapping, mid, sid, task.id)?.issueNumber,
  }));

  const prResult = ghCreatePR(basePath, {
    repo: mapping.repo,
    base: milestoneBranch,
    head: sliceBranch,
    title: `${sid}: ${plan.title || sid}`,
    body: formatSlicePRBody({
      id: sid,
      title: plan.title || sid,
      goal: plan.goal,
      mustHaves: plan.mustHaves,
      demoCriterion: plan.demo,
      tasks,
    }),
    draft: true,
  });

  if (!prResult.ok) {
    debugLog("github-sync", { phase: "create-slice-pr", error: prResult.error });
    return null;
  }

  sliceRecord.prNumber = prResult.data!;
  sliceRecord.lastSyncedAt = new Date().toISOString();
  setSliceRecord(mapping, mid, sid, sliceRecord);
  return sliceRecord.prNumber;
}

async function syncTaskComplete(
  basePath: string,
  mapping: SyncMapping,
  config: GitHubSyncConfig,
  mid: string,
  sid: string,
  tid: string,
): Promise<void> {
  const taskRecord = getTaskRecord(mapping, mid, sid, tid);
  if (!taskRecord) return;

  // Repair a pending failed native sub-issue link first — execute-task is the
  // recurring sync event for this task and the repair is independent of the
  // record's state.
  if (taskRecord.lastSyncError) {
    await reconcileTaskSubIssueLink(basePath, mapping, mid, sid, tid, taskRecord);
  }
  if (taskRecord.state === "closed") return;

  // The database decides whether the Task is complete. An execute-task unit
  // whose Task is not complete there (its verification failed or has not run)
  // posts nothing.
  ensureSyncDb(basePath);
  const task = isDbAvailable() ? readSliceTasks(mid, sid).find((t) => t.id === tid) : undefined;
  if (!task || normalizeLegacyLifecycleStatus(task.status) !== "completed") {
    debugLog("github-sync", { skip: "task is not complete in the database", mid, sid, tid });
    return;
  }

  // Post the task summary. The summary is the one stored on the task row; the
  // SUMMARY.md projection is not read.
  let commentOk = true;
  if (task.full_summary_md) {
    const summary = parseSummary(task.full_summary_md);
    const comment = formatSummaryComment({
      oneLiner: summary.oneLiner,
      body: summary.whatHappened,
      frontmatter: summary.frontmatter as unknown as Record<string, unknown>,
    });
    const commentResult = ghAddComment(basePath, mapping.repo, taskRecord.issueNumber, comment);
    commentOk = commentResult.ok;
    if (!commentResult.ok) {
      debugLog("github-sync", { phase: "task-comment-failed", mid, sid, tid, error: commentResult.error });
    }
  }

  if (!commentOk) return;

  // Do not close the GitHub issue here. The task commit may still be local-only;
  // closing before the commit/PR reaches GitHub breaks the remote audit trail.
  // Commit trailers / PR merge should close linked issues once code is delivered.
  taskRecord.state = "open";
  taskRecord.lastSyncedAt = new Date().toISOString();
  setTaskRecord(mapping, mid, sid, tid, taskRecord);

  debugLog("github-sync", { phase: "task-complete-commented", mid, sid, tid, issue: taskRecord.issueNumber });
}

async function syncSliceComplete(
  basePath: string,
  mapping: SyncMapping,
  config: GitHubSyncConfig,
  mid: string,
  sid: string,
): Promise<void> {
  // The database decides whether the Slice is complete. A complete-slice unit
  // that ended without completing its Slice must not publish or merge the PR.
  ensureSyncDb(basePath);
  const slice = isDbAvailable() ? readMilestoneSlices(mid).find((s) => s.id === sid) : undefined;
  if (!slice || normalizeLegacyLifecycleStatus(slice.status) !== "completed") {
    debugLog("github-sync", { skip: "slice is not complete in the database", mid, sid });
    return;
  }

  let sliceRecord = getSliceRecord(mapping, mid, sid);
  if (!sliceRecord) {
    await syncSlicePlan(basePath, mapping, config, mid, sid);
    sliceRecord = getSliceRecord(mapping, mid, sid);
  }
  if (!sliceRecord || sliceRecord.state === "closed") return;
  if (!sliceRecord.prNumber && shouldCreateSlicePrForSyncEvent("complete-slice", config)) {
    await ensureSlicePullRequest(basePath, mapping, mid, sid);
    sliceRecord = getSliceRecord(mapping, mid, sid);
    if (!sliceRecord || !sliceRecord.prNumber) return;
  }

  // Post the slice summary as a PR comment. The summary is the one stored on
  // the slice row; the SUMMARY.md projection is not read.
  if (slice.full_summary_md && sliceRecord.prNumber) {
    const summary = parseSummary(slice.full_summary_md);
    const comment = formatSummaryComment({
      oneLiner: summary.oneLiner,
      body: summary.whatHappened,
      frontmatter: summary.frontmatter as unknown as Record<string, unknown>,
    });
    ghAddComment(basePath, mapping.repo, sliceRecord.prNumber, comment);
  }

  // Mark PR ready for review, then merge
  if (sliceRecord.prNumber) {
    ghMarkPRReady(basePath, mapping.repo, sliceRecord.prNumber);
    // Merge honors the git.merge_strategy preference (#2279); squash is the default.
    const gitPrefs = loadEffectiveGSDPreferences(basePath)?.preferences?.git ?? {};
    const effectiveStrategy = gitPrefs.merge_strategy === "merge" ? "merge" : "squash";
    ghMergePR(basePath, mapping.repo, sliceRecord.prNumber, effectiveStrategy);
  }

  sliceRecord.state = "closed";
  sliceRecord.lastSyncedAt = new Date().toISOString();
  setSliceRecord(mapping, mid, sid, sliceRecord);

  debugLog("github-sync", { phase: "slice-completed", mid, sid, pr: sliceRecord.prNumber });
}

/**
 * Close the GitHub tracking issue and milestone for a completed GSD milestone.
 * Only marks the sync mapping closed when both API calls succeed.
 */
export function closeMilestoneOnGitHub(
  basePath: string,
  mapping: SyncMapping,
  mid: string,
): boolean {
  const record = getMilestoneRecord(mapping, mid);
  if (!record || record.state === "closed") return false;

  const issueResult = _ghCloseIssueImpl(
    basePath,
    mapping.repo,
    record.issueNumber,
    `Milestone ${mid} completed.`,
  );
  if (!issueResult.ok) {
    record.lastSyncError = issueResult.error ?? "failed to close tracking issue";
    record.lastSyncedAt = new Date().toISOString();
    setMilestoneRecord(mapping, mid, record);
    debugLog("github-sync", { phase: "milestone-close-issue-failed", mid, error: record.lastSyncError });
    return false;
  }

  const milestoneResult = _ghCloseMilestoneImpl(basePath, mapping.repo, record.ghMilestoneNumber);
  if (!milestoneResult.ok) {
    record.lastSyncError = milestoneResult.error ?? "failed to close GitHub milestone";
    record.lastSyncedAt = new Date().toISOString();
    setMilestoneRecord(mapping, mid, record);
    debugLog("github-sync", { phase: "milestone-close-gh-milestone-failed", mid, error: record.lastSyncError });
    return false;
  }

  delete record.lastSyncError;
  record.state = "closed";
  record.lastSyncedAt = new Date().toISOString();
  setMilestoneRecord(mapping, mid, record);
  debugLog("github-sync", { phase: "milestone-completed", mid });
  return true;
}

/**
 * Idempotent post-closeout GitHub sync for a completed milestone.
 * Loads config/mapping, closes remote entities, and persists mapping on success.
 */
export async function finalizeMilestoneGitHubSync(basePath: string, mid: string): Promise<void> {
  try {
    const config = loadGitHubSyncConfig(basePath);
    if (!config?.enabled) return;
    if (!ghIsAvailable()) {
      debugLog("github-sync", { skip: "gh CLI not available", mid });
      return;
    }

    const repo = config.repo ?? resolveRepo(basePath);
    if (!repo) {
      debugLog("github-sync", { skip: "could not detect repo", mid });
      return;
    }

    if (!ghHasRateLimit(basePath)) {
      debugLog("github-sync", { skip: "rate limit low", mid });
      return;
    }

    const mapping = loadSyncMapping(basePath) ?? createEmptyMapping(repo);
    mapping.repo = repo;
    const record = getMilestoneRecord(mapping, mid);
    if (!record || record.state === "closed") return;

    closeMilestoneOnGitHub(basePath, mapping, mid);
    saveSyncMapping(basePath, mapping);
  } catch (err) {
    debugLog("github-sync", { error: String(err) });
  }
}

/** A copied mapping or a prepared close can refer to a former project. */
export function milestoneCloseRepositoryWarning(
  basePath: string,
  recordRepo: string,
  mapping = loadSyncMapping(basePath),
): string | null {
  const config = loadEffectiveGSDPreferences(basePath)?.preferences?.github;
  const current = config?.repo ?? resolveRepo(basePath);
  if (current == null) {
    return "GSD could not ask GitHub which repository this is. Check your connection and run gh auth status.";
  }
  if (typeof current === "string" && current && recordRepo.toLowerCase() === current.toLowerCase() &&
      (!mapping || (typeof mapping.repo === "string" && mapping.repo.toLowerCase() === current.toLowerCase()))) return null;
  return `GitHub close skipped. The project repository is ${current || "unknown"}, ` +
    `the close record names ${recordRepo || "no repository"}, and the mapping names ${mapping?.repo || "no repository"}. ` +
    "Verify github.repo and the issue and milestone numbers in the sync mapping before closing them on GitHub.";
}

/**
 * Close a milestone on GitHub from a record carried outside the mapping file,
 * and store the result in the mapping under `basePath`. Return the repository
 * check with the outcome so the caller can explain a skipped close without another lookup.
 */
export function closeMilestoneFromRecord(
  basePath: string,
  repo: string,
  mid: string,
  numbers: { issueNumber: number; ghMilestoneNumber: number },
): { closed: boolean; warning: string | null } {
  const mapping = loadSyncMapping(basePath) ?? createEmptyMapping(repo);
  const warning = milestoneCloseRepositoryWarning(basePath, repo, mapping);
  if (warning) {
    debugLog("github-sync", { skip: warning, mid });
    return { closed: false, warning };
  }
  if (!ghIsAvailable() || !ghHasRateLimit(basePath)) return { closed: false, warning };
  if (!getMilestoneRecord(mapping, mid)) {
    setMilestoneRecord(mapping, mid, { ...numbers, lastSyncedAt: new Date().toISOString(), state: "open" });
  }
  closeMilestoneOnGitHub(basePath, mapping, mid);
  saveSyncMapping(basePath, mapping);
  return { closed: getMilestoneRecord(mapping, mid)?.state === "closed", warning };
}

async function syncMilestoneComplete(
  basePath: string,
  mapping: SyncMapping,
  _config: GitHubSyncConfig,
  mid: string,
): Promise<void> {
  closeMilestoneOnGitHub(basePath, mapping, mid);
}

// ─── Bootstrap ──────────────────────────────────────────────────────────────

/**
 * Walk the Milestones and Slices of the database and create GitHub entities
 * for any that are missing from the sync mapping. A discarded Milestone is
 * skipped. Safe to run multiple times.
 *
 * Counters only include creations that were verified written to the mapping
 * (records exist only for successfully created entities). Failed creations
 * are aggregated in `errors` and recorded nowhere — they retry on the next
 * bootstrap.
 */
export async function bootstrapSync(basePath: string): Promise<{
  milestones: number;
  slices: number;
  tasks: number;
  errors: string[];
}> {
  const config = loadGitHubSyncConfig(basePath);
  if (!config?.enabled) return { milestones: 0, slices: 0, tasks: 0, errors: [] };
  if (!ghIsAvailable()) return { milestones: 0, slices: 0, tasks: 0, errors: [] };

  const repo = config.repo ?? resolveRepo(basePath);
  if (!repo) return { milestones: 0, slices: 0, tasks: 0, errors: [] };

  let mapping = loadSyncMapping(basePath) ?? createEmptyMapping(repo);
  mapping.repo = repo;

  const taskCountBefore = Object.keys(mapping.tasks).length;
  const counts = { milestones: 0, slices: 0, tasks: 0, errors: [] as string[] };
  ensureSyncDb(basePath);
  if (!isDbAvailable()) return counts;

  for (const { id: mid } of readMilestones().filter((milestone) => !milestone.discarded)) {
    if (!getMilestoneRecord(mapping, mid)) {
      counts.errors.push(...await syncMilestonePlan(basePath, mapping, config, mid));
      // A milestone record is written only when both the GitHub milestone and
      // its tracking issue were created — its presence is the verification.
      if (getMilestoneRecord(mapping, mid)) counts.milestones++;
    }

    for (const { id: sid } of readMilestoneSlices(mid)) {
      if (!getSliceRecord(mapping, mid, sid)) {
        counts.errors.push(...await syncSlicePlan(basePath, mapping, config, mid, sid));
        if (getSliceRecord(mapping, mid, sid)) counts.slices++;
      } else {
        // Already-synced slice: only repair failed native sub-issue links.
        await reconcileTaskSubIssueLinks(basePath, mapping, mid, sid);
      }
    }
  }

  counts.tasks = Object.keys(mapping.tasks).length - taskCountBefore;
  saveSyncMapping(basePath, mapping);
  return counts;
}

// ─── Config Loading ─────────────────────────────────────────────────────────

const _cachedConfigByBasePath = new Map<string, GitHubSyncConfig | null>();

function loadGitHubSyncConfig(basePath: string): GitHubSyncConfig | null {
  if (_cachedConfigByBasePath.has(basePath)) return _cachedConfigByBasePath.get(basePath)!;
  try {
    const prefs = loadEffectiveGSDPreferences(basePath);
    const github = (prefs?.preferences as Record<string, unknown>)?.github;
    if (!github || typeof github !== "object") {
      _cachedConfigByBasePath.set(basePath, null);
      return null;
    }
    const config = github as GitHubSyncConfig;
    _cachedConfigByBasePath.set(basePath, config);
    return config;
  } catch {
    _cachedConfigByBasePath.set(basePath, null);
    return null;
  }
}

/** Reset config cache (for testing). */
export function _resetConfigCache(): void {
  _cachedConfigByBasePath.clear();
}

function resolveRepo(basePath: string): string | null {
  const result = _ghDetectRepoImpl(basePath);
  return result.ok ? result.data! : null;
}

// ─── Commit Linking ─────────────────────────────────────────────────────────

/**
 * Look up the GitHub issue number for a task so the commit message
 * can include `Resolves #N`. Called from git-service commit building.
 */
export function getTaskIssueNumberForCommit(
  basePath: string,
  mid: string,
  sid: string,
  tid: string,
): number | null {
  try {
    const config = loadGitHubSyncConfig(basePath);
    if (!config?.enabled) return null;
    if (config.auto_link_commits === false) return null;

    const mapping = loadSyncMapping(basePath);
    if (!mapping) return null;

    const record = getTaskRecord(mapping, mid, sid, tid);
    return record?.issueNumber ?? null;
  } catch {
    return null;
  }
}
