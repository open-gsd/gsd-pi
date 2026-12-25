// Project/App: gsd-pi
// File Purpose: Coordinates milestone closeout phases across dispatch, post-unit, and recovery.
//
// - preflight: dispatch git clean before complete-milestone agent (auto-dispatch)
// - postUnit: git commit, artifact verify, DB settle, then GitHub finalize
// - recovery: DB repair from artifacts, then GitHub finalize

import { existsSync } from "node:fs";

import {
  getMilestone,
  getLatestAssessmentByScope,
  isDbAvailable,
} from "./gsd-db.js";
import { readMilestone, readMilestoneSlices } from "./db/lifecycle-read.js";
import { isNeverWillRunSliceStatus } from "./status-guards.js";
import { resolveExpectedArtifactPath } from "./auto-artifact-paths.js";
import { repairAdoptedMilestoneSummaryProjection } from "./tools/complete-milestone.js";
import {
  readMilestoneCloseoutAuthorization,
  readMilestoneLifecycleStatus,
} from "./db/milestone-closeout-readiness.js";
import { runSafely } from "./auto-utils.js";
import { closeoutPlanClosesGitHubMilestone, completeSettledCloseout } from "./milestone-closeout-effects.js";
import { isAcceptableUatVerdict } from "./verdict-parser.js";
import { uatSignoffBlockerGuidance } from "./guidance.js";
import { logWarning } from "./workflow-logger.js";
import { hasImplementationArtifacts } from "./milestone-implementation-evidence.js";
import { buildCompleteMilestonePrompt } from "./auto-prompts.js";
import { proveMilestoneCloseout } from "./milestone-closeout-proof.js";
import { checkCloseoutConsistencyGate } from "./closeout-consistency-gate.js";
import { resolveCanonicalMilestoneRoot } from "./worktree-manager.js";
import { loadEffectiveGSDPreferences } from "./preferences.js";
import { captureMilestoneVerificationSourceRevision } from "./verification-source-integrity.js";
import type { DispatchAction, DispatchContext } from "./auto-dispatch.js";
import { uatVerdictPredatesAcceptedValidation } from "./uat-dispatch.js";
import {
  commitPendingMilestoneCloseoutChanges,
  readUatGateVerdict,
} from "./auto-dispatch.js";

const COMPLETE_MILESTONE_DB_SETTLE_MS = 1500;
const COMPLETE_MILESTONE_DB_SETTLE_POLL_MS = 100;

/**
 * True when a milestone is terminal for git cleanup (orphaned worktrees, stale branches).
 * DB-authoritative (ADR-017): closed status, or validation-pass with all slices closed.
 * When the DB is unavailable we cannot make this decision and conservatively
 * return false so callers leave the worktree/branch alone instead of cleaning
 * up based on parsed projections.
 */
export async function isCompletedMilestoneTerminal(
  basePath: string,
  milestoneId: string,
): Promise<boolean> {
  if (!isDbAvailable()) return false;

  const milestone = readMilestone(milestoneId);
  if (!milestone) return false;

  const lifecycleStatus = readMilestoneLifecycleStatus(milestoneId);
  if (lifecycleStatus) {
    if (lifecycleStatus === "completed" || lifecycleStatus === "cancelled") return true;
    const artifactBasePath = resolveCanonicalMilestoneRoot(basePath, milestoneId);
    const source = captureMilestoneVerificationSourceRevision(
      artifactBasePath,
      loadEffectiveGSDPreferences(artifactBasePath)?.preferences,
    );
    if (!source.ok || !readMilestoneCloseoutAuthorization({
      milestoneId,
      sourceRevision: source.sourceRevision,
    }).authorized) return false;
  } else {
    if (milestone.closed) return true;
    const validation = getLatestAssessmentByScope(milestoneId, "milestone-validation");
    if (validation?.status !== "pass") return false;
  }

  const slices = readMilestoneSlices(milestoneId);
  if (slices.length === 0) return false;
  return slices.every((slice) => slice.closed);
}

/** Write a missing milestone SUMMARY projection when canonical DB closeout already settled. */
export async function repairMissingMilestoneSummaryProjection(
  basePath: string,
  milestoneId: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const milestone = getMilestone(milestoneId);
  if (!milestone) {
    return { ok: false, error: `milestone not found: ${milestoneId}` };
  }

  const artifactBasePath = resolveCanonicalMilestoneRoot(basePath, milestoneId);
  const summaryPath = resolveExpectedArtifactPath("complete-milestone", milestoneId, artifactBasePath);
  if (summaryPath && existsSync(summaryPath)) {
    return { ok: true };
  }

  try {
    const repaired = await repairAdoptedMilestoneSummaryProjection(
      artifactBasePath,
      milestoneId,
    );
    return repaired
      ? { ok: true }
      : { ok: false, error: "milestone SUMMARY projection write failed" };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * True when the milestone is closed in the DB and the closeout proof holds.
 * Polls briefly so post-unit verification can observe the tool's DB write.
 */
export async function isMilestoneCloseoutSettled(mid: string, basePath: string): Promise<boolean> {
  const deadline = Date.now() + COMPLETE_MILESTONE_DB_SETTLE_MS;
  while (Date.now() < deadline) {
    if (isDbAvailable()) {
      if (readMilestone(mid)?.closed) {
        const artifactBasePath = resolveCanonicalMilestoneRoot(basePath, mid);
        const closeoutProof = proveMilestoneCloseout(mid, {
          refreshFromDisk: true,
          artifactBasePath,
          implementationEvidence: {
            basePath,
            requirement: "not-absent",
          },
        });
        if (closeoutProof.ok) {
          return true;
        }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, COMPLETE_MILESTONE_DB_SETTLE_POLL_MS));
  }
  return false;
}

/** Non-blocking GitHub milestone close after local closeout has settled. */
export async function runMilestoneCloseoutGitHub(basePath: string, mid: string): Promise<void> {
  // A prepared Closeout Plan is not completion: the Milestone closes on GitHub
  // only after the settle transaction completed it in the database. A plan
  // that carries the GitHub close runs it at settlement.
  if (isDbAvailable() && !readMilestone(mid)?.closed) return;
  await runSafely("postUnit", "github-sync", async () => {
    if (closeoutPlanClosesGitHubMilestone(mid)) {
      completeSettledCloseout(basePath, mid);
      return;
    }
    const { finalizeMilestoneGitHubSync } = await import("../github-sync/sync.js");
    await finalizeMilestoneGitHubSync(basePath, mid);
  });
}

/**
 * Dispatch policy for completing-milestone → complete-milestone.
 * Returns null when the phase does not match or guards do not apply.
 */
export async function evaluateCompleteMilestoneDispatch(
  ctx: DispatchContext,
): Promise<DispatchAction | null> {
  if (ctx.state.phase !== "completing-milestone") return null;
  return evaluateGuardedCompleteMilestoneDispatch(ctx);
}

/** Run the complete-milestone guards independently of legacy state derivation. */
export async function evaluateGuardedCompleteMilestoneDispatch(
  ctx: DispatchContext,
  opts: { assumeValidationWaived?: boolean } = {},
): Promise<DispatchAction> {
  const { mid, midTitle, basePath, prefs } = ctx;

  if (isDbAvailable()) {
    if (readMilestone(mid)?.closed) {
      const artifactBasePath = resolveCanonicalMilestoneRoot(basePath, mid);
      const summaryPath = resolveExpectedArtifactPath("complete-milestone", mid, artifactBasePath);
      const summaryMissing = !summaryPath || !existsSync(summaryPath);
      if (summaryMissing) {
        // Preview must not persist dispatch effects (#2230): report the skip
        // without writing the projection.
        if (ctx.preview) return { action: "skip" };
        // The closed DB row is the completion. A missing SUMMARY is projection
        // work: a failed repair is logged and never re-dispatches the unit.
        const repair = await repairMissingMilestoneSummaryProjection(basePath, mid);
        if (!repair.ok) {
          logWarning(
            "dispatch",
            `Milestone ${mid} is closed in DB but SUMMARY repair failed: ${repair.error}.`,
          );
        }
      }
      return { action: "skip" };
    }
  }

  // Preview must never commit from a read-only query (#2230): skip the
  // closeout preflight commit and continue evaluating the guards.
  // Failure-path divergence (accepted): when the commit would fail or the
  // tree has unresolved conflicts, the real turn stops here while preview
  // continues to the guards below — a preview cannot commit. If the commit
  // SUCCEEDS it advances HEAD before the consistency gate captures its source
  // revision, so a dirty tree can make the real turn stop with a revision
  // mismatch that the preview (evaluated against the uncommitted tree) did
  // not see.
  if (!ctx.preview) {
    const closeoutGitStop = commitPendingMilestoneCloseoutChanges(basePath, mid);
    if (closeoutGitStop) return closeoutGitStop;
  }

  if (prefs?.uat_dispatch) {
    // DB-authoritative (ADR-017): UAT sign-off gating never parses the
    // ROADMAP projection. Without a DB we cannot verify — stop conservatively.
    if (!isDbAvailable()) {
      return {
        action: "stop",
        reason: `Cannot complete milestone ${mid}: unable to verify UAT verdicts because the workflow DB is not accessible.`,
        level: "warning",
      };
    }
    // #3292: a skipped/deferred slice did no work and has no UAT to sign off.
    const uatSliceIds = readMilestoneSlices(mid)
      .filter((slice) => slice.closed && !isNeverWillRunSliceStatus(slice.status))
      .map((slice) => slice.id);
    for (const sliceId of uatSliceIds) {
      const result = readUatGateVerdict(mid, sliceId);
      if (!result) {
        return {
          action: "stop",
          reason: uatSignoffBlockerGuidance(mid, sliceId),
          level: "warning",
        };
      }
      const { verdict, uatType } = result;
      if (!isAcceptableUatVerdict(verdict, uatType)) {
        // #2770: a historical non-PASS verdict that strictly predates the
        // milestone's current accepted validation receipt was already in
        // front of the validator when it accepted the remediation; that
        // acceptance governs closure the same way it governs UAT retry
        // dispatch (#2347). The check is indeterminate-false: without an
        // accepted receipt newer than the verdict, the failure still blocks.
        if (await uatVerdictPredatesAcceptedValidation(
          mid,
          sliceId,
          { assumeValidationWaived: opts.assumeValidationWaived },
        )) continue;
        return {
          action: "stop",
          reason: uatSignoffBlockerGuidance(mid, sliceId, verdict),
          level: "warning",
        };
      }
    }
  }

  if (isDbAvailable()) {
    const consistency = checkCloseoutConsistencyGate(mid, {
      allowOpenMilestone: true,
      artifactBasePath: resolveCanonicalMilestoneRoot(basePath, mid),
      assumeValidationWaived: opts.assumeValidationWaived,
    });
    if (!consistency.ok) {
      return {
        action: "stop",
        reason: consistency.message,
        level: "warning",
      };
    }
  }

  const artifactCheck = hasImplementationArtifacts(basePath, mid);
  if (artifactCheck === "absent") {
    logWarning("dispatch", `Milestone ${mid} has no implementation files outside .gsd/ — continuing complete-milestone dispatch (planning-only/documentation-only milestone).`);
  }
  if (artifactCheck === "unknown") {
    logWarning("dispatch", `Implementation artifact check inconclusive for ${mid} — proceeding (git context unavailable)`);
  }

  return {
    action: "dispatch",
    unitType: "complete-milestone",
    unitId: mid,
    prompt: await buildCompleteMilestonePrompt(mid, midTitle, basePath),
  };
}
