// Project/App: gsd-pi
// File Purpose: The one auto-mode request that routes a failed Task Result to its recovery action.

import { getDb, isDbAvailable } from "./db/engine.js";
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

function storedAgentRoute(attemptId: string, deps: AutoTaskFailureRouteDeps): TaskRecoveryDecision | null {
  const stored = deps.readTaskRecoveryRoute(attemptId);
  if (stored?.recoveryOwner !== "agent") return null;
  const { recoveryActionId, action, resumeAuthorized } = stored;
  return { status: "replayed", recoveryActionId, action, resumeAuthorized };
}

/** Name the operation that holds a request key. Never add its contents: they can hold user text. */
function describeKeyHolder(idempotencyKey: string): string {
  const holder = isDbAvailable() ? getDb().prepare(`
    SELECT operation_id, operation_type, created_at FROM workflow_operations
    WHERE project_id = (SELECT project_id FROM project_authority WHERE singleton = 1)
      AND idempotency_key = :idempotency_key
  `).get({ ":idempotency_key": idempotencyKey }) : undefined;
  return holder
    ? `id ${holder["operation_id"]}, type ${holder["operation_type"]}, stored at ${holder["created_at"]}`
    : "its details could not be read";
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
  const stored = storedAgentRoute(failure.attemptId, deps);
  if (stored) return stored;
  const request = routeRequest(failure);
  try {
    return deps.routeTaskFailure(request);
  } catch (error) {
    if (!(error instanceof GSDError) || error.code !== GSD_IDEMPOTENCY_CONFLICT) throw error;
    // Another process can store the route between the read above and this write.
    const storedMeanwhile = storedAgentRoute(failure.attemptId, deps);
    if (storedMeanwhile) return storedMeanwhile;
    const key = request.invocation.idempotencyKey;
    throw new TaskRouteConflictError(
      GSD_IDEMPOTENCY_CONFLICT,
      `${TASK_ROUTE_CONFLICT_PREFIX}Task recovery stopped for Attempt ${failure.attemptId}: another stored operation ` +
        `holds the key ${key} (${describeKeyHolder(key)}), and there is no recovery route that auto-mode can use. ` +
        "Auto-mode did not run the task again. If you start auto-mode again, also with --resume-wedge, it stops at the same place. " +
        "Do not reset or undo the task to get past this stop. Report it as a GSD issue with the details in this message.",
      { cause: error },
    );
  }
}
