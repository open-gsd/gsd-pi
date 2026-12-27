// gsd-pi — Already-merged milestone merge fast path.
//
// Owns the safety invariant for milestone branches already reachable from the
// integration branch: skip the squash merge only when milestone-touched code is
// still anchored on the current integration branch, then run normal cleanup.

import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

import { debugLog } from "./debug-logger.js";
import { GSDError, GSD_GIT_ERROR } from "./errors.js";
import {
  nativeBranchExists,
  nativeDetectMainBranch,
  nativeDiffNumstat,
  nativeGetCurrentBranch,
  nativeIsAncestor,
  nativeWorktreeList,
} from "./native-git-bridge.js";
import { cleanupMergedMilestoneWorktree } from "./auto-worktree-merge-cleanup.js";
import { autoWorktreeBranch } from "./auto-worktree-branch-lifecycle.js";
import { getAutoWorktreePath } from "./auto-worktree-entry.js";
import { GIT_NO_PROMPT_ENV } from "./git-constants.js";
import { hasUnreadableIntegrationBranchRecord, resolveMilestoneIntegrationBranch } from "./git-service.js";
import { supersedeCloseoutPlan } from "./closeout-domain-operation.js";
import {
  branchTip,
  milestoneBranchMergeState,
  readSettledMilestoneMerge,
  recordMilestoneMergeReceipt,
  settleMilestoneMerge,
} from "./milestone-closeout-effects.js";
import { MILESTONE_ID_RE } from "./milestone-ids.js";
import { getIsolationMode, loadEffectiveGSDPreferences } from "./preferences.js";
import { pushIntegrationBranchIfAhead } from "./publication.js";
import { hasUncommittedVerificationSource, verificationSourceSnapshotOptions } from "./verification-source-integrity.js";
import { logWarning } from "./workflow-logger.js";

export interface AlreadyMergedMilestoneRequest {
  projectRoot: string;
  milestoneId: string;
  milestoneBranch: string;
  mainBranch: string;
  previousCwd: string;
  commitMessage: string;
}

export interface AlreadyMergedMilestoneResult {
  commitMessage: string;
  pushed: boolean;
  /** Set when the closeout auto-push was attempted and failed (#2153). */
  pushError?: string;
  prCreated: false;
  codeFilesChanged: true;
}

/**
 * True when the milestone branch tip is reachable from the integration branch.
 * Throws when it is reachable but milestone-touched code is no longer there.
 */
export function isMilestoneBranchMerged(request: {
  projectRoot: string;
  milestoneBranch: string;
  mainBranch: string;
  previousCwd: string;
}): boolean {
  if (!nativeIsAncestor(request.projectRoot, request.milestoneBranch, request.mainBranch)) {
    return false;
  }
  assertNoUnanchoredRegularMergeCodeChanges(request);
  return true;
}

/**
 * The branch the Milestone must be merged into, or null when that is in doubt.
 * The host merge may fall back to another branch when the recorded one is gone,
 * because it puts the work there itself. A proof that the work already arrived
 * may not: the work can be on the fallback branch only.
 */
function knownIntegrationBranch(projectRoot: string, milestoneId: string): string | null {
  const prefs = loadEffectiveGSDPreferences(projectRoot)?.preferences?.git ?? {};
  const resolution = resolveMilestoneIntegrationBranch(projectRoot, milestoneId, prefs);
  if (resolution.recordedBranch) {
    return resolution.status === "recorded" ? resolution.effectiveBranch : null;
  }
  if (hasUnreadableIntegrationBranchRecord(projectRoot, milestoneId)) return null;
  const branch = prefs.main_branch || nativeDetectMainBranch(projectRoot, { allowCurrentBranchFallback: false });
  return branch && nativeBranchExists(projectRoot, branch) ? branch : null;
}

export function describeLeftoverMilestoneWork(root: string, id: string): { pending?: string; note?: string } {
  const branch = autoWorktreeBranch(id);
  const git = (...args: string[]) => spawnSync("git", args, { cwd: root, encoding: "utf8", env: GIT_NO_PROMPT_ENV });
  const missing = (name: string) => git("show-ref", "--verify", "--quiet", `refs/heads/${name}`).status === 1;
  if (getIsolationMode(root) !== "none" || getAutoWorktreePath(root, id) || missing(branch) ||
      milestoneBranchMergeState(root, id, branch) === "settled") return {};
  const unknown = (why: string) => ({ note: `GSD could not check whether ${branch} has unmerged work (${why}), so compare it before deleting the branch.` });
  if (git("rev-parse", "--is-shallow-repository").stdout !== "false\n") return unknown("shallow or unreadable history");
  const targets = [...new Set([knownIntegrationBranch(root, id), nativeGetCurrentBranch(root)])]
    .filter((name): name is string => !!name && name !== branch && !missing(name));
  let reason = targets.length ? "" : "no known target";
  for (const target of targets.map((name) => `refs/heads/${name}`)) {
    const merge = git("merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", target, `refs/heads/${branch}`);
    if (merge.error || (merge.status !== 0 && merge.status !== 1)) { reason = "merge-tree failed"; continue; }
    const [tree = "", ...conflicts] = merge.stdout.split("\0");
    const diff = git("diff-tree", "-r", "--name-only", "--no-renames", "--ignore-submodules=none", "-z", target, tree, "--");
    if (diff.error || diff.status !== 0) { reason = diff.error ? "diff-tree output unavailable" : "diff-tree failed"; continue; }
    if (![...conflicts, ...diff.stdout.split("\0")].some((path) => path && !path.startsWith(".gsd/"))) return {};
  }
  if (reason) return unknown(reason);
  return { pending: `${branch} has unmerged work against ${targets.join(" and ")}. Merge the branch into the intended destination, validate that checkout and call gsd_complete_milestone again. ` +
    `Only if the user says that this work is not needed or was squash-merged, ${MILESTONE_ID_RE.test(id) ? `run \`git branch -m ${branch} unneeded/${id}\`` : "rename the branch"}, which keeps the commits, then call gsd_complete_milestone again.` };
}

/**
 * Settle the merge effect of a Milestone that was merged outside GSD and has
 * no worktree left, so gsd_complete_milestone can go on without the auto loop.
 * Records the merge receipt and returns null when git proves the merge.
 * Otherwise records nothing and returns what has to happen next.
 */
export function recognizeDirectMilestoneMerge(projectRoot: string, milestoneId: string): string | null {
  const milestoneBranch = autoWorktreeBranch(milestoneId);

  const callAgain = "then call gsd_complete_milestone again";
  try {
    // A removed worktree directory stays in the list until `git worktree prune`.
    if (getAutoWorktreePath(projectRoot, milestoneId) ||
        nativeWorktreeList(projectRoot).some((entry) => entry.branch === milestoneBranch && existsSync(entry.path))) {
      return `The system merges ${milestoneBranch}. Do not merge it yourself. ` +
        `If auto-mode is stopped, run /gsd auto to finish.`;
    }
    const integrationBranch = knownIntegrationBranch(projectRoot, milestoneId);
    if (!integrationBranch) {
      return `The integration branch of ${milestoneId} is missing or cannot be read, so the merge cannot be checked. ` +
        `Restore that branch, ${callAgain}. Keep ${milestoneBranch}.`;
    }
    // The validated source is the tree of the project root. It says something
    // about the integration branch only when that branch is checked out clean.
    if (nativeGetCurrentBranch(projectRoot) !== integrationBranch) {
      return `Check out ${integrationBranch} in the project root, ${callAgain}.`;
    }
    if (hasUncommittedVerificationSource(
      projectRoot,
      verificationSourceSnapshotOptions(loadEffectiveGSDPreferences(projectRoot)?.preferences),
    )) {
      return `The project root has uncommitted changes. Commit or remove them, ${callAgain}.`;
    }
    // A performed squash can prove integration only on its recorded target.
    const settled = readSettledMilestoneMerge(milestoneId);
    if (settled?.integrationBranch === integrationBranch &&
        milestoneBranchMergeState(projectRoot, milestoneId, milestoneBranch) === "settled") return null;
    // Full ref names: a tag with the same name must not stand in for a branch.
    // Plain reachability is enough: nothing is torn down here, and completion
    // needs a current validation of the tree on the integration branch.
    if (!nativeIsAncestor(projectRoot, `refs/heads/${milestoneBranch}`, `refs/heads/${integrationBranch}`)) {
      return `${milestoneBranch} has commits that are not on ${integrationBranch}. Run /gsd auto to merge them. ` +
        `This is also the way to go after a squash merge by hand, which git cannot prove. Keep ${milestoneBranch}.`;
    }
    if (settled && (
      settled.integrationBranch !== integrationBranch ||
      settled.commitSha !== branchTip(projectRoot, integrationBranch) ||
      settled.milestoneBranchSha !== branchTip(projectRoot, milestoneBranch)
    )) {
      supersedeCloseoutPlan(milestoneId);
    }
    recordMilestoneMergeReceipt({
      projectRoot, milestoneId, milestoneBranch, integrationBranch, recognized: true, codeFilesChanged: true,
    });
    return null;
  } catch (err) {
    return `The merge of ${milestoneBranch} could not be confirmed: ${err instanceof Error ? err.message : String(err)} ` +
      `Repair this, ${callAgain}. Keep ${milestoneBranch}.`;
  }
}

export function finalizeAlreadyMergedMilestoneIfReachable(
  request: AlreadyMergedMilestoneRequest,
): AlreadyMergedMilestoneResult | null {
  const {
    projectRoot,
    milestoneId,
    milestoneBranch,
    mainBranch,
    previousCwd,
    commitMessage,
  } = request;

  if (!isMilestoneBranchMerged({ projectRoot, milestoneBranch, mainBranch, previousCwd })) {
    return null;
  }

  // The work is already on the integration branch: recognize the merge effect
  // of the Closeout Plan and complete the Milestone before the branch goes.
  try {
    settleMilestoneMerge({
      projectRoot,
      milestoneId,
      milestoneBranch,
      integrationBranch: mainBranch,
      recognized: true,
      codeFilesChanged: true,
    });
  } catch (err) {
    process.chdir(previousCwd);
    throw err;
  }

  debugLog("mergeMilestoneToMain", {
    action: "skip-squash-already-merged",
    milestoneId,
    milestoneBranch,
    mainBranch,
  });
  cleanupMergedMilestoneWorktree({
    projectRoot,
    milestoneId,
    milestoneBranch,
    previousCwd,
    clearProjectRootState: true,
    chdirWarningContext: "after already-merged cleanup",
  });
  // #2153: the fast path skipped publication entirely, so a re-run after a
  // manual merge never published. Push when auto_push is on and the
  // integration branch is ahead of its upstream; failure is non-fatal.
  const gitPrefs = loadEffectiveGSDPreferences(projectRoot)?.preferences?.git ?? {};
  const publication = pushIntegrationBranchIfAhead({
    basePath: projectRoot,
    branch: mainBranch,
    milestoneId,
    prefs: {
      autoPush: gitPrefs.auto_push === true,
      autoPr: gitPrefs.auto_pr === true,
      remote: gitPrefs.remote,
    },
  });
  return {
    commitMessage,
    pushed: publication.pushed,
    ...(publication.pushError ? { pushError: publication.pushError } : {}),
    prCreated: false,
    codeFilesChanged: true,
  };
}

function assertNoUnanchoredRegularMergeCodeChanges(request: {
  projectRoot: string;
  milestoneBranch: string;
  mainBranch: string;
  previousCwd: string;
}): void {
  const { projectRoot, milestoneBranch, mainBranch, previousCwd } = request;
  const codeChanges = nativeDiffNumstat(
    projectRoot,
    mainBranch,
    milestoneBranch,
  ).filter((entry) => !entry.path.startsWith(".gsd/"));
  if (codeChanges.length === 0) return;

  const regularMergeChangedPaths = findRegularMergeChangedPaths(
    projectRoot,
    milestoneBranch,
    mainBranch,
  );
  const unanchoredCodeChanges = codeChanges.filter((entry) =>
    regularMergeChangedPaths.has(entry.path)
  );
  if (unanchoredCodeChanges.length === 0) return;

  process.chdir(previousCwd);
  throw new GSDError(
    GSD_GIT_ERROR,
    `Milestone branch "${milestoneBranch}" is reachable from "${mainBranch}" ` +
      `but has ${unanchoredCodeChanges.length} milestone-touched code file(s) not on current "${mainBranch}". ` +
      `Aborting worktree teardown to prevent data loss.`,
  );
}

function findRegularMergeChangedPaths(
  basePath: string,
  milestoneBranch: string,
  mainBranch: string,
): Set<string> {
  const changedPaths = new Set<string>();
  let mergeLog = "";
  try {
    mergeLog = execFileSync(
      "git",
      ["rev-list", "--merges", "--parents", mainBranch],
      {
        cwd: basePath,
        stdio: ["ignore", "pipe", "pipe"],
        encoding: "utf-8",
      },
    ).trim();
  } catch (err) {
    logWarning("worktree", `regular merge lookup failed: ${err instanceof Error ? err.message : String(err)}`);
    return changedPaths;
  }

  for (const line of mergeLog.split("\n").filter(Boolean)) {
    const [mergeCommit, firstParent, ...otherParents] = line.split(" ");
    if (!mergeCommit || !firstParent || otherParents.length === 0) continue;
    const mergedMilestone = otherParents.some((parent) => {
      try {
        return nativeIsAncestor(basePath, milestoneBranch, parent);
      } catch {
        return false;
      }
    });
    if (!mergedMilestone) continue;

    try {
      const output = execFileSync(
        "git",
        ["diff", "--name-only", firstParent, mergeCommit],
        {
          cwd: basePath,
          stdio: ["ignore", "pipe", "pipe"],
          encoding: "utf-8",
        },
      ).trim();
      for (const path of output.split("\n").filter(Boolean)) {
        if (!path.startsWith(".gsd/")) changedPaths.add(path);
      }
    } catch (err) {
      logWarning("worktree", `regular merge diff lookup failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    return changedPaths;
  }

  return changedPaths;
}
