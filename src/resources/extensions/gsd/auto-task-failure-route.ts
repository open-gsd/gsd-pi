// Project/App: gsd-pi
// File Purpose: The one auto-mode request that routes a failed Task Result to its recovery action.

import { GSDError, GSD_IDEMPOTENCY_CONFLICT } from "./errors.js";
import { internalExecutionInvocation } from "./execution-invocation.js";
import type { TaskResultRecoveryClassification } from "./task-execution-domain-operation.js";
import type {
  RouteFailureInput,
  TaskRecoveryReceipt,
  TaskRecoveryRouteSnapshot,
} from "./task-recovery-domain-operation.js";
import { describeHostVerificationRationale } from "./verification-verdict.js";

export interface FailedTaskVerdict {
  verdictId: string;
  evidenceId: string;
  verdict: "fail" | "inconclusive";
  /** Without it, the rationale describes a stored verdict that has no route yet. */
  rationale?: string;
}

export type AutoTaskFailure = { attemptId: string; resultId: string } & (
  | { verdict: FailedTaskVerdict; failureKind: "verification-failed" | "verification-drift" }
  | {
      recovery: TaskResultRecoveryClassification;
      unitType: string;
      unitId: string;
      summary: string;
      blockerReport?: Record<string, string>;
    }
);

export type TaskRecoveryDecision = Pick<
  TaskRecoveryReceipt,
  "status" | "recoveryActionId" | "action" | "resumeAuthorized"
>;

export interface AutoTaskFailureRouteDeps {
  readTaskRecoveryRoute(attemptId: string): Pick<
    TaskRecoveryRouteSnapshot,
    "recoveryActionId" | "action" | "recoveryOwner" | "resumeAuthorized"
  > | null;
  routeTaskFailure(input: RouteFailureInput): TaskRecoveryReceipt;
}

/** Starts the reason of every route conflict, so the auto loop can recognize it. */
export const TASK_ROUTE_CONFLICT_PREFIX = "task-recovery-conflict: ";

/**
 * Pause options of every task recovery stop. The pause is classified from this
 * text, because random digits in the ids of the full reason can look like a
 * provider status code and start an automatic retry.
 */
export const TASK_RECOVERY_STOP_PAUSE = { pauseReason: "Task recovery stopped" } as const;

/** The route request key holds different contents and no route is stored to use instead. */
export class TaskRouteConflictError extends GSDError {}

function storedVerdictRationale(verdict: FailedTaskVerdict): string {
  return describeHostVerificationRationale({
    verdict: verdict.verdict,
    checkName: "stored-host-verdict",
    observed: verdict.verdict,
    expected: "pass",
    evidenceRef: `${verdict.evidenceId} (verdict ${verdict.verdictId})`,
    nextAction: verdict.verdict === "inconclusive"
      ? "To become conclusive, inspect that evidence and resume with matching verification."
      : undefined,
  });
}

function routeRequest(failure: AutoTaskFailure): RouteFailureInput {
  const { attemptId, resultId } = failure;
  const identity = {
    invocation: internalExecutionInvocation(`internal:auto:attempt.route:${resultId}`),
    attemptId,
    resultId,
    owner: "agent" as const,
  };
  if ("verdict" in failure) {
    const { verdictId, evidenceId, verdict, rationale } = failure.verdict;
    return {
      ...identity,
      classification: { failureKind: failure.failureKind },
      summary: failure.failureKind === "verification-drift"
        ? "Stored host verification pass no longer matches the current source"
        : `Host verification ${verdict} for ${verdictId}`,
      evidence: { verdictId, evidenceId, verdict },
      rationale: rationale ?? storedVerdictRationale(failure.verdict),
    };
  }
  return {
    ...identity,
    classification: { failureKind: failure.recovery.failureKind, action: failure.recovery.action },
    summary: failure.summary,
    evidence: {
      unitType: failure.unitType,
      unitId: failure.unitId,
      resultId,
      ...failure.blockerReport,
    },
    rationale: failure.recovery.rationale,
  };
}

/**
 * Route one failed Task Result. An Attempt has exactly one Result, so an
 * agent-owned route that is already stored for the Attempt is the decision for
 * this Result: use it. The request key covers the full contents, and a later
 * caller can describe the same failure in other words, so a second request
 * would be refused as an idempotency conflict (#3316).
 */
export function routeAutoTaskFailure(
  failure: AutoTaskFailure,
  deps: AutoTaskFailureRouteDeps,
): TaskRecoveryDecision {
  const stored = deps.readTaskRecoveryRoute(failure.attemptId);
  if (stored?.recoveryOwner === "agent") {
    return {
      status: "replayed",
      recoveryActionId: stored.recoveryActionId,
      action: stored.action,
      resumeAuthorized: stored.resumeAuthorized,
    };
  }
  const request = routeRequest(failure);
  try {
    return deps.routeTaskFailure(request);
  } catch (error) {
    if (!(error instanceof GSDError) || error.code !== GSD_IDEMPOTENCY_CONFLICT) throw error;
    throw new TaskRouteConflictError(
      GSD_IDEMPOTENCY_CONFLICT,
      `${TASK_ROUTE_CONFLICT_PREFIX}Task recovery stopped for Attempt ${failure.attemptId}: the database already holds the request ` +
        `${request.invocation.idempotencyKey} with different contents, but no recovery route for this Attempt. ` +
        "A retry sends the same request, so auto-mode does not retry, and it changed nothing. " +
        "Inspect the stored request with /gsd forensics before you run /gsd auto again.",
      { cause: error },
    );
  }
}
