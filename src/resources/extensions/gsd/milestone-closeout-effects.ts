// Project/App: gsd-pi
// File Purpose: Host effects of a Milestone Closeout Plan: the merge, the GitHub close and the push, and their Settlement Receipts.

import { execFileSync } from "node:child_process";

import { autoWorktreeBranch } from "./auto-worktree-branch-lifecycle.js";
import { getAutoWorktreePath, isInAutoWorktree } from "./auto-worktree-entry.js";
import {
  pendingRequiredCloseoutEffects,
  readMilestoneCloseoutPlan,
  recordSettlementReceipt,
  settleCloseout,
  supersedeCloseoutPlan,
  type CloseoutEffectInput,
} from "./closeout-domain-operation.js";
import { readUnsettledEffectsBehind } from "./db/writers/closeout.js";
import { refreshWorkflowDatabaseFromDisk } from "./db-workspace.js";
import { isDbAvailable } from "./gsd-db.js";
import { nativeBranchExists, nativeIsAncestor } from "./native-git-bridge.js";
import { getIsolationMode, loadEffectiveGSDPreferences } from "./preferences.js";
import { logWarning } from "./workflow-logger.js";
import { getMilestoneRecord, loadSyncMapping } from "../github-sync/mapping.js";
import { closeMilestoneFromRecord, milestoneCloseRepositoryWarning } from "../github-sync/sync.js";

export const MILESTONE_MERGE_EFFECT = "milestone-merge";
export const GITHUB_MILESTONE_CLOSE_EFFECT = "github-milestone-close";
export const INTEGRATION_PUSH_EFFECT = "integration-push";

/**
 * The GitHub close of a synced Milestone. The effect carries the GitHub
 * numbers, so the close does not need the mapping file of a removed worktree.
 */
function githubMilestoneCloseEffect(basePath: string, milestoneId: string, needsMerge: boolean): CloseoutEffectInput[] {
  // A removed worktree may have held the only mapping for a prepared close.
  const plan = readMilestoneCloseoutPlan(milestoneId);
  const previous = plan?.lifecycleStatus !== "completed" && plan?.effects.find(
    (effect) => effect.effectKind === GITHUB_MILESTONE_CLOSE_EFFECT && !effect.receipt,
  );
  if (!previous && (!needsMerge || !loadEffectiveGSDPreferences(basePath)?.preferences?.github?.enabled)) return [];
  const mapping = loadSyncMapping(basePath);
  const record = mapping ? getMilestoneRecord(mapping, milestoneId) : null;
  if (record?.state === "closed") return [];
  if (!mapping || !record || (!needsMerge && previous && previous.spec["afterPush"])) {
    return previous ? [{ effectKind: previous.effectKind, required: false, spec: previous.spec }] : [];
  }
  return [{
    effectKind: GITHUB_MILESTONE_CLOSE_EFFECT,
    required: false,
    spec: {
      repo: mapping.repo,
      issueNumber: record.issueNumber,
      ghMilestoneNumber: record.ghMilestoneNumber,
    },
  }];
}

/**
 * The host effects a Milestone needs before it may complete. A Milestone whose
 * work sits on its own branch needs the merge; a Milestone that ran on the
 * integration branch needs none. The list is in dependency order: receipts
 * must follow it, so the push comes before the GitHub close that can fail
 * without the push.
 */
export function milestoneCloseoutEffects(basePath: string, milestoneId: string, leftoverWork: boolean): CloseoutEffectInput[] {
  const milestoneBranch = autoWorktreeBranch(milestoneId);
  const needsMerge = nativeBranchExists(basePath, milestoneBranch) &&
    (leftoverWork || getIsolationMode(basePath) !== "none" || isInAutoWorktree(basePath) || getAutoWorktreePath(basePath, milestoneId) !== null);
  const git = loadEffectiveGSDPreferences(basePath)?.preferences?.git ?? {};
  const effects: CloseoutEffectInput[] = needsMerge
    ? [{ effectKind: MILESTONE_MERGE_EFFECT, required: true, spec: { milestoneBranch } }]
    : [];
  const githubClose = githubMilestoneCloseEffect(basePath, milestoneId, needsMerge);
  if (needsMerge && (!leftoverWork || githubClose.length > 0) && git.auto_push === true && git.auto_pr !== true) {
    effects.push({ effectKind: INTEGRATION_PUSH_EFFECT, required: false });
    if (leftoverWork && githubClose[0]) githubClose[0].spec = { ...githubClose[0].spec, afterPush: true };
  }
  effects.push(...githubClose);
  return effects;
}

export interface SettledMilestoneMerge {
  /** The work was found on the integration branch; GSD did not merge it. */
  recognized: boolean;
  commitSha: string;
  integrationBranch: string;
  /** Tip of the milestone branch that was merged. */
  milestoneBranchSha: string;
  codeFilesChanged: boolean;
}

function revParse(basePath: string, ref: string): string {
  return execFileSync("git", ["rev-parse", "--verify", ref], {
    cwd: basePath,
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf-8",
  }).trim();
}

/** Tip of a local branch. The full ref name keeps a tag with the same name out. */
export function branchTip(basePath: string, branch: string): string {
  return revParse(basePath, `refs/heads/${branch}`);
}

/** The merge receipt of the current Closeout Plan, or null when the merge has not settled. */
export function readSettledMilestoneMerge(milestoneId: string): SettledMilestoneMerge | null {
  if (!isDbAvailable()) return null;
  const receipt = readMilestoneCloseoutPlan(milestoneId)?.effects
    .find((effect) => effect.effectKind === MILESTONE_MERGE_EFFECT)?.receipt;
  if (!receipt) return null;
  const { proof } = receipt;
  return {
    recognized: receipt.outcome === "recognized",
    commitSha: String(proof["commitSha"]),
    integrationBranch: String(proof["integrationBranch"]),
    milestoneBranchSha: String(proof["milestoneBranchSha"]),
    codeFilesChanged: proof["codeFilesChanged"] === true,
  };
}

/**
 * True when GSD made the merge but its commit is no longer on the integration
 * branch (a reset or a rebase dropped it). The receipt then proves nothing:
 * the milestone branch can be the only place the work lives.
 */
export function isSettledMergeDropped(projectRoot: string, settled: SettledMilestoneMerge): boolean {
  return !settled.recognized && !nativeIsAncestor(projectRoot, settled.commitSha, `refs/heads/${settled.integrationBranch}`);
}

/**
 * What the merge Settlement Receipt says about the milestone branch.
 * `settled`: GSD merged the whole branch; the branch still points at the
 * merged commit and the merge commit is still on the integration branch. A
 * squash merge leaves no git ancestry, so the receipt is the only durable
 * record of that merge. `dropped`: the recorded merge commit left the
 * integration branch, so the merge must be finished again. `unrecorded`: the
 * receipt does not decide (none, recognized, or the branch moved on); the
 * caller inspects git.
 */
export function milestoneBranchMergeState(
  projectRoot: string,
  milestoneId: string,
  milestoneBranch: string,
): "settled" | "dropped" | "unrecorded" {
  const settled = readSettledMilestoneMerge(milestoneId);
  if (!settled || settled.recognized) return "unrecorded";
  if (isSettledMergeDropped(projectRoot, settled)) return "dropped";
  try {
    return branchTip(projectRoot, milestoneBranch) === settled.milestoneBranchSha ? "settled" : "unrecorded";
  } catch {
    // The branch cannot be read; let the caller inspect git.
    return "unrecorded";
  }
}

/**
 * The recorded merge commit left the integration branch and the milestone
 * work is on that branch again (merged by hand). Supersede the Closeout Plan
 * and record the merge as recognized at the integration branch tip. The old
 * receipt stays under the superseded plan.
 */
export function recognizeMilestoneMergeAgain(request: {
  projectRoot: string;
  milestoneId: string;
  milestoneBranch: string;
  settled: SettledMilestoneMerge;
}): SettledMilestoneMerge {
  const { projectRoot, milestoneId, settled } = request;
  supersedeCloseoutPlan(milestoneId);
  const commitSha = branchTip(projectRoot, settled.integrationBranch);
  recordSettlementReceipt({
    milestoneId,
    effectKind: MILESTONE_MERGE_EFFECT,
    outcome: "recognized",
    externalRef: commitSha,
    proof: {
      commitSha,
      integrationBranch: settled.integrationBranch,
      milestoneBranchSha: branchTip(projectRoot, request.milestoneBranch),
      codeFilesChanged: settled.codeFilesChanged,
    },
  });
  return readSettledMilestoneMerge(milestoneId)!;
}

/** True while the current Closeout Plan still waits for a required host effect. */
export function hasPendingCloseoutEffect(milestoneId: string): boolean {
  if (!isDbAvailable()) return false;
  const plan = readMilestoneCloseoutPlan(milestoneId);
  return Boolean(plan && plan.lifecycleStatus !== "completed" && pendingRequiredCloseoutEffects(plan).length > 0);
}

interface MilestoneMergeRequest {
  projectRoot: string;
  milestoneId: string;
  milestoneBranch: string;
  integrationBranch: string;
  /** The merge found the work already on the integration branch. */
  recognized: boolean;
  codeFilesChanged: boolean;
}

/** Record only the proof when the calling tool owns completion and projection. */
export function recordMilestoneMergeReceipt(request: MilestoneMergeRequest): void {
  const commitSha = revParse(request.projectRoot, "HEAD");
  recordSettlementReceipt({
    milestoneId: request.milestoneId,
    effectKind: MILESTONE_MERGE_EFFECT,
    outcome: request.recognized ? "recognized" : "performed",
    externalRef: commitSha,
    proof: {
      commitSha,
      integrationBranch: request.integrationBranch,
      milestoneBranchSha: nativeBranchExists(request.projectRoot, request.milestoneBranch)
        ? branchTip(request.projectRoot, request.milestoneBranch)
        : commitSha,
      codeFilesChanged: request.codeFilesChanged,
    },
  });
}

/**
 * Record the merge receipt and complete the Milestone in the settle
 * transaction. No-op for a Milestone without a Closeout Plan.
 */
export function settleMilestoneMerge(request: MilestoneMergeRequest): void {
  // The merge stash can move an untracked database file away and back, which
  // leaves the open handle on the old inode. Re-attach before reading.
  if (!isDbAvailable()) return;
  refreshWorkflowDatabaseFromDisk();
  const plan = readMilestoneCloseoutPlan(request.milestoneId);
  if (!plan?.effects.some((effect) => effect.effectKind === MILESTONE_MERGE_EFFECT)) return;
  recordMilestoneMergeReceipt(request);
  completeSettledCloseout(request.projectRoot, request.milestoneId);
}

/** True when the Closeout Plan owns the GitHub close of the Milestone. */
export function closeoutPlanClosesGitHubMilestone(milestoneId: string): boolean {
  return isDbAvailable() && Boolean(
    readMilestoneCloseoutPlan(milestoneId)?.effects
      .some((effect) => effect.effectKind === GITHUB_MILESTONE_CLOSE_EFFECT),
  );
}

type GitHubCloseResult = ReturnType<typeof closeMilestoneFromRecord>;

/**
 * Close the Milestone on GitHub once it is completed and every effect ahead of
 * the close has a receipt. The receipt makes the close run once; a failed
 * close keeps no receipt and never fails the closeout.
 */
function settleGitHubMilestoneClose(projectRoot: string, milestoneId: string): GitHubCloseResult | undefined {
  const plan = readMilestoneCloseoutPlan(milestoneId);
  const effect = plan?.effects.find((candidate) => candidate.effectKind === GITHUB_MILESTONE_CLOSE_EFFECT);
  if (plan?.lifecycleStatus !== "completed" || !effect || effect.receipt) return;
  // A manual merge and fresh validation can remove the push from a retained close's plan.
  if (effect.spec["afterPush"] && !plan.effects.some((item) => item.effectKind === INTEGRATION_PUSH_EFFECT && item.receipt)) return;
  if (plan.effects.some((earlier) => earlier.ordinal < effect.ordinal && !earlier.receipt)) return;
  let result: GitHubCloseResult | undefined;
  try {
    const repo = String(effect.spec["repo"]);
    const issueNumber = Number(effect.spec["issueNumber"]);
    const ghMilestoneNumber = Number(effect.spec["ghMilestoneNumber"]);
    result = closeMilestoneFromRecord(projectRoot, repo, milestoneId, { issueNumber, ghMilestoneNumber });
    if (!result.closed) {
      logWarning("worktree", `GitHub milestone for ${milestoneId} was not closed; it stays open on ${repo}.`);
      return result;
    }
    recordSettlementReceipt({
      milestoneId,
      effectKind: GITHUB_MILESTONE_CLOSE_EFFECT,
      outcome: "performed",
      externalRef: `${repo}#${issueNumber}`,
      proof: { repo, issueNumber, ghMilestoneNumber },
    });
  } catch (err) {
    logWarning(
      "worktree",
      `GitHub milestone close for ${milestoneId} failed: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return result;
}

/**
 * Report on the host effects a completed Milestone still waits for, or
 * null when nothing is open. A push of the integration branch settles the push
 * effect and then runs the GitHub close; a close that failed has no retry.
 */
export function describeOpenCloseoutEffects(
  basePath: string, milestoneId: string, githubEnabled: boolean, githubClose?: GitHubCloseResult,
): string | null {
  const plan = readMilestoneCloseoutPlan(milestoneId);
  if (plan?.lifecycleStatus !== "completed") return null;
  const open = plan.effects
    .filter((effect) => !effect.receipt && (githubEnabled || effect.effectKind !== GITHUB_MILESTONE_CLOSE_EFFECT))
    .map((effect) => effect.effectKind);
  if (open.length === 0) return null;
  if (open.includes(GITHUB_MILESTONE_CLOSE_EFFECT)) {
    const close = plan.effects.find((effect) => effect.effectKind === GITHUB_MILESTONE_CLOSE_EFFECT);
    // Only a replay or a deferred close needs its own repository check.
    const warning = githubClose
      ? githubClose.warning
      : milestoneCloseRepositoryWarning(basePath, String(close?.spec["repo"] ?? ""));
    if (warning) return `${open.join(", ")} still open. ${warning}`;
  }
  const next = open.includes(INTEGRATION_PUSH_EFFECT)
    ? `The next GSD push of ${readSettledMilestoneMerge(milestoneId)?.integrationBranch} settles publication`
    : "Close the milestone on GitHub by hand";
  return `${open.join(", ")} still open. ${next}.`;
}

/**
 * Complete the Milestone when its required effects have receipts, then run the
 * follow-on effects that wait for completion. No-op without a Closeout Plan.
 */
export function completeSettledCloseout(projectRoot: string, milestoneId: string): GitHubCloseResult | undefined {
  settleCloseout(milestoneId);
  return settleGitHubMilestoneClose(projectRoot, milestoneId);
}

function pendingIntegrationPushes(integrationBranch: string): Array<{ milestoneId: string; commitSha: string }> {
  if (!isDbAvailable()) return [];
  // Superseded plans can also have open pushes. Use only the live plan's merge proof.
  const pending = readUnsettledEffectsBehind(INTEGRATION_PUSH_EFFECT, MILESTONE_MERGE_EFFECT);
  return [...new Set(pending.map((row) => row.milestoneId))].flatMap((milestoneId) => {
    const merge = readSettledMilestoneMerge(milestoneId);
    return merge?.integrationBranch === integrationBranch ? [{ milestoneId, commitSha: merge.commitSha }] : [];
  });
}

/** True when a merged Milestone on this branch still waits for its push. */
export function hasPendingIntegrationPush(integrationBranch: string): boolean {
  return pendingIntegrationPushes(integrationBranch).length > 0;
}

/**
 * Record a successful push of the integration branch. One push carries every
 * merge commit below it, so it settles the push effect of each Milestone
 * already merged to that branch — this is how a failed push is retried by the
 * next closeout. The GitHub close that waited for the push runs after it.
 */
export function settleIntegrationPush(request: {
  projectRoot: string;
  remote: string;
  integrationBranch: string;
}): void {
  for (const pending of pendingIntegrationPushes(request.integrationBranch)) {
    recordSettlementReceipt({
      milestoneId: pending.milestoneId,
      effectKind: INTEGRATION_PUSH_EFFECT,
      outcome: "performed",
      externalRef: `${request.remote}/${request.integrationBranch}`,
      proof: {
        remote: request.remote,
        integrationBranch: request.integrationBranch,
        commitSha: pending.commitSha,
      },
    });
    settleGitHubMilestoneClose(request.projectRoot, pending.milestoneId);
  }
}
