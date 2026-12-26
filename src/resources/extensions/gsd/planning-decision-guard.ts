// Project/App: gsd-pi
// File Purpose: Validate task Verify commands and cite active decisions on failure (#2248).

import { deriveSliceScope } from "./slice-scope.js";
import { queryDecisionsFromMemories } from "./context-store.js";
import { getSlice } from "./gsd-db.js";
import type { Decision } from "./types.js";
import { assertVerifyIsShellCheckable, taskPlanVerifyProblem, validateVerificationCommand, taskPlanVerifyCandidates } from "./verification-gate.js";

const VERIFY_DECISION_SCOPE_RE = /verify/i;
const VERIFY_DECISION_TEXT_RE = /\bverify\b/i;

/** Whether a decision governs the task `verify` field. */
export function isVerifyFieldDecision(decision: Decision): boolean {
  return VERIFY_DECISION_SCOPE_RE.test(decision.scope)
    || VERIFY_DECISION_TEXT_RE.test(decision.decision)
    || VERIFY_DECISION_TEXT_RE.test(decision.choice);
}

function uniqueDecisions(decisions: readonly Decision[]): Decision[] {
  const byId = new Map<string, Decision>();
  for (const decision of decisions) {
    byId.set(decision.id, decision);
  }
  return [...byId.values()];
}

/** Active verify-field decisions visible to a planning write for this milestone/slice. */
export function activeVerifyFieldDecisions(
  milestoneId: string,
  sliceScope?: string,
): Decision[] {
  const milestoneDecisions = queryDecisionsFromMemories({ milestoneId });
  const scopedDecisions = sliceScope
    ? queryDecisionsFromMemories({ milestoneId, scope: sliceScope })
    : [];
  return uniqueDecisions([...milestoneDecisions, ...scopedDecisions])
    .filter(isVerifyFieldDecision);
}

function derivePlanningDecisionScope(
  milestoneId: string,
  sliceId: string,
): string | undefined {
  const slice = getSlice(milestoneId, sliceId);
  if (!slice) return undefined;
  const sliceDescription = slice.goal || slice.demo;
  return deriveSliceScope(slice.title, sliceDescription || undefined);
}

/** The individual task tools also accept commands supported by their original whole-field validator. */
function individualTaskVerifyProblem(verify: string): string | null {
  try {
    assertVerifyIsShellCheckable(verify);
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }

  if (validateVerificationCommand(verify).ok) return null;
  const candidates = taskPlanVerifyCandidates(verify);
  if (!candidates.length) return "does not look like a runnable command";
  for (const command of candidates) {
    const validation = validateVerificationCommand(command);
    if (!validation.ok) return validation.reason;
  }
  return null;
}

/** Validate newly authored Verify commands before any part of the plan is saved. */
export function assertPlanningTaskVerify(
  verify: string,
  { milestoneId, sliceId, taskId }: { milestoneId: string; sliceId: string; taskId: string },
  scope: "task" | "slice" = "task",
): void {
  const problem = taskPlanVerifyProblem(verify, taskId) ?? (scope === "task" ? individualTaskVerifyProblem(verify) : null);
  if (!problem) return;

  const decisions = activeVerifyFieldDecisions(milestoneId, derivePlanningDecisionScope(milestoneId, sliceId));
  const decisionContext = decisions.length > 0
    ? ` violates active decision(s) ${decisions.map(({ id, scope }) => `${id} (${scope})`).join(", ")}`
    : "";
  throw new Error(`Task ${taskId} Verify${decisionContext}: ${problem}`);
}
