// Project/App: gsd-pi
// File Purpose: Fail-closed canonical Task Attempt boundary around auto-mode unit execution.

import type {
  ClaimTaskAttemptInput,
  ClaimTaskAttemptReceipt,
  SettleTaskAttemptInput,
  SettleTaskAttemptReceipt,
  TaskExecutionAttemptSnapshot,
  TaskResultRecoveryClassification,
} from "../task-execution-domain-operation.js";
import {
  isTaskAttemptAwaitingVerification,
  readLatestTaskAttempt,
  readTaskLifecycleStatus,
} from "../task-execution-domain-operation.js";
import type {
  RouteFailureInput,
  TaskRecoveryReceipt,
  TaskRecoveryRouteSnapshot,
} from "../task-recovery-domain-operation.js";
import { classifyFailure } from "../recovery-classification.js";
import { getAttemptResultOutput } from "../db/lifecycle-queries.js";
import { readTaskEscalation } from "../escalation.js";
import { blockerStopReason } from "../out-of-surface-blocker.js";
import type { PublishVerifiedTaskCompletionInput } from "../task-completion-compatibility-adapter.js";
import { internalExecutionInvocation } from "../execution-invocation.js";
import type { TaskTechnicalVerdictSnapshot } from "../task-verification-domain-operation.js";
import {
  routeAutoTaskFailure,
  TaskRouteConflictError,
  type TaskRecoveryDecision,
} from "../auto-task-failure-route.js";
import type { UnitPhaseResult } from "./types.js";

export interface TaskExecutionCutoverInput {
  unitType: string;
  unitId: string;
  dispatchId: number | null;
  workerId: string | null;
  milestoneLeaseToken: number | null;
  traceId: string;
  turnId: string;
  markCanonicalDispatchSettled(): void;
}

export interface TaskExecutionCutoverDeps {
  readLatestTaskAttempt(task: ClaimTaskAttemptInput["task"]): TaskExecutionAttemptSnapshot | null;
  readTerminalTaskRecoveryAbort(
    task: ClaimTaskAttemptInput["task"],
  ): { recoveryActionId: string } | null;
  readTaskAttempt(attemptId: string): TaskExecutionAttemptSnapshot | null;
  readTaskRecoveryRoute(attemptId: string): Pick<
    TaskRecoveryRouteSnapshot,
    "recoveryActionId" | "action" | "recoveryOwner" | "resumeAuthorized" | "resumeEligibility"
  > | null;
  readTaskTechnicalVerdict(attemptId: string): TaskTechnicalVerdictSnapshot | null;
  /** #2416 grace bound: whether the grace was already granted for the Attempt. */
  readGrantedResumeGrace?(attemptId: string): boolean;
  /** #2416 grace bound: record that the grace was granted for the Attempt. */
  markResumeGraceGranted?(attemptId: string): void;
  /**
   * Fencing token of the lease currently held by this worker for the
   * milestone, or null when no validly held lease can be read. Optional so
   * non-loop callers and tests keep the session-cached token behavior.
   */
  resolveHeldMilestoneLeaseToken?(milestoneId: string, workerId: string): number | null;
  /**
   * #2787: the latest user-requested pause recorded for a unit (open or
   * closed), or null. Optional so non-loop callers and tests keep the
   * stale-worker classification when no pause evidence is wired.
   */
  readLatestUserPauseForUnit?(
    unitType: string,
    unitId: string,
  ): { pausedAt: string } | null;
  claimTaskAttempt(input: ClaimTaskAttemptInput): ClaimTaskAttemptReceipt;
  settleTaskAttempt(input: SettleTaskAttemptInput): SettleTaskAttemptReceipt;
  routeTaskFailure(input: RouteFailureInput): TaskRecoveryReceipt;
}

function readHistoricalTerminalAbortDecision(
  input: TaskExecutionCutoverInput,
  deps: TaskExecutionCutoverDeps,
): TaskRecoveryDecision | null {
  const terminal = deps.readTerminalTaskRecoveryAbort(parseTaskIdentity(input.unitId));
  if (!terminal) return null;
  return {
    status: "replayed",
    recoveryActionId: terminal.recoveryActionId,
    action: "abort",
    resumeAuthorized: false,
  };
}

function routeStoredTechnicalFailure(
  input: TaskExecutionCutoverInput,
  attempt: TaskExecutionAttemptSnapshot,
  verdict: TaskTechnicalVerdictSnapshot,
  deps: TaskExecutionCutoverDeps,
): TaskRecoveryDecision {
  if (!attempt.resultId) throw new Error("Host verification Attempt Result is missing");
  if (verdict.verdict === "pass") {
    throw new Error("Task recovery cannot route a passing Technical Verdict");
  }
  const terminal = readHistoricalTerminalAbortDecision(input, deps);
  if (terminal) return terminal;
  return routeAutoTaskFailure({
    attemptId: attempt.attemptId,
    resultId: attempt.resultId,
    verdict: { verdictId: verdict.verdictId, evidenceId: verdict.evidenceId, verdict: verdict.verdict },
    failureKind: verdict.supersedesVerdictId ? "verification-drift" : "verification-failed",
  }, deps);
}

export interface VerifiedTaskPublicationDeps {
  readLatestTaskAttempt(task: ClaimTaskAttemptInput["task"]): TaskExecutionAttemptSnapshot | null;
  /** Canonical lifecycle status; defaults to the database reader. */
  readTaskLifecycleStatus?(task: ClaimTaskAttemptInput["task"]): string | null;
  publishVerifiedTaskCompletion(input: PublishVerifiedTaskCompletionInput): Promise<unknown>;
}

export interface VerifiedTaskPublicationInput {
  unitType: string;
  unitId: string;
  workerId: string | null;
  traceId: string;
  turnId: string;
  basePath: string;
}

export interface TaskHostVerificationReadinessDeps {
  readLatestTaskAttempt(task: ClaimTaskAttemptInput["task"]): Pick<
    TaskExecutionAttemptSnapshot,
    "state" | "outcome" | "nextStage"
  > | null;
}

const DEFAULT_READINESS_DEPS: TaskHostVerificationReadinessDeps = {
  readLatestTaskAttempt,
};

const TRANSIENT_PHASE_FAILURE_REASONS = new Set([
  "api-timeout",
  "ghost-completion",
  "provider-pause",
  "rate-limit",
  "session-timeout",
  "unit-aborted-pause",
]);

// Unit-phase break reasons for a pause that the user asked for (`/gsd pause`):
// the unit was cancelled with auto-mode paused and no error context.
const USER_PAUSE_PHASE_REASONS = new Set(["pause-during-setup", "paused"]);

// #2787: recovery classification for a Task Attempt whose worker stopped
// because the user paused auto-mode — a bounded retry, not a stale-worker
// repair that terminates in an abort on its second use.
const USER_PAUSE_INTERRUPT_RECOVERY: TaskResultRecoveryClassification = {
  failureKind: "user-pause",
  action: "retry",
  rationale: "The user paused auto-mode. Run /gsd auto to run the Task again.",
};

/**
 * #2787: whether a `running` (or stale-settled) Attempt was stopped by a user
 * pause rather than a worker crash. A user-requested pause row for this unit
 * recorded at or after the Attempt's start is the durable signal — the row
 * survives both the resume that closes it and the process exit that leaves
 * the Attempt orphaned. Both timestamps are ISO strings, so the ordering is
 * plain lexicographic.
 */
function isUserPausedAttempt(
  input: TaskExecutionCutoverInput,
  predecessor: TaskExecutionAttemptSnapshot,
  deps: TaskExecutionCutoverDeps,
): boolean {
  const pause = deps.readLatestUserPauseForUnit?.(input.unitType, input.unitId);
  // A missing Attempt start (or a pause that predates it) keeps the
  // stale-worker classification: the pause belongs to an earlier attempt.
  return !!pause && !!predecessor.startedAt && pause.pausedAt >= predecessor.startedAt;
}

function parseTaskIdentity(unitId: string): ClaimTaskAttemptInput["task"] {
  const parts = unitId.split("/");
  if (parts.length !== 3 || parts.some((part) => part.trim().length === 0)) {
    throw new Error(`execute-task unit id must be milestone/slice/task, received ${unitId}`);
  }
  return {
    milestoneId: parts[0],
    sliceId: parts[1],
    taskId: parts[2],
  };
}

export function isTaskExecutionReadyForHostVerification(
  unitType: string,
  unitId: string,
  deps: TaskHostVerificationReadinessDeps = DEFAULT_READINESS_DEPS,
): boolean {
  if (unitType !== "execute-task") return false;
  try {
    return isTaskAttemptAwaitingVerification(
      deps.readLatestTaskAttempt(parseTaskIdentity(unitId)),
    );
  } catch {
    return false;
  }
}

function requireTaskClaimIdentity(input: TaskExecutionCutoverInput): {
  dispatchId: number;
  workerId: string;
  milestoneLeaseToken: number;
} {
  if (!Number.isSafeInteger(input.dispatchId) || Number(input.dispatchId) <= 0) {
    throw new Error("execute-task requires a positive coordination dispatch identity");
  }
  if (typeof input.workerId !== "string" || input.workerId.trim().length === 0) {
    throw new Error("execute-task requires a worker identity");
  }
  if (!Number.isSafeInteger(input.milestoneLeaseToken) || Number(input.milestoneLeaseToken) <= 0) {
    throw new Error("execute-task requires a positive milestone lease identity");
  }
  return {
    dispatchId: input.dispatchId as number,
    workerId: input.workerId,
    milestoneLeaseToken: input.milestoneLeaseToken as number,
  };
}

function failureReason(result: UnitPhaseResult): string {
  if (result.action === "break" || result.action === "retry") return result.reason;
  if (result.action === "continue") return "unit requested continuation without an executor Result";
  return "unit ended without an executor Result";
}

function interruptStaleAttempt(
  input: TaskExecutionCutoverInput,
  predecessor: TaskExecutionAttemptSnapshot,
  identity: ReturnType<typeof requireTaskClaimIdentity>,
  deps: TaskExecutionCutoverDeps,
): TaskRecoveryDecision {
  if (identity.milestoneLeaseToken < predecessor.milestoneLeaseToken) {
    // A strictly older token means the running Attempt belongs to a newer
    // session; this stale session must not settle it, only refuse.
    throw new Error("execute-task cannot replace an active running Attempt without a newer milestone lease");
  }
  const sameSession = identity.milestoneLeaseToken === predecessor.milestoneLeaseToken;
  // #2787: a pause the user asked for must settle as the budgeted user-pause
  // retry, not as a stale-worker crash that aborts on its second use.
  const userPaused = isUserPausedAttempt(input, predecessor, deps);
  const summary = userPaused
    ? "Replaced Task Attempt paused by the user"
    : sameSession
    ? "Replaced stale Task Attempt during same-session re-dispatch"
    : "Replaced stale Task Attempt after milestone lease takeover";
  const recovery = userPaused
    ? USER_PAUSE_INTERRUPT_RECOVERY
    : taskRecoveryClassification(input, "stale-worker", new Error(summary));
  const settlement = deps.settleTaskAttempt({
    invocation: internalExecutionInvocation(
      sameSession
        ? `internal:auto:attempt.settle:${predecessor.attemptId}:same-session`
        : `internal:auto:attempt.interrupt:${predecessor.attemptId}:${identity.workerId}:${identity.milestoneLeaseToken}`,
      { actorId: identity.workerId },
    ),
    attemptId: predecessor.attemptId,
    outcome: "interrupted",
    failureClass: userPaused ? "user-pause" : "stale-worker",
    summary,
    output: {
      unitType: input.unitType,
      unitId: input.unitId,
      staleDispatchId: predecessor.coordinationDispatchId,
      staleWorkerId: predecessor.workerId,
      staleMilestoneLeaseToken: predecessor.milestoneLeaseToken,
      replacementDispatchId: identity.dispatchId,
      replacementWorkerId: identity.workerId,
      replacementMilestoneLeaseToken: identity.milestoneLeaseToken,
      recoveryClassification: {
        failureKind: recovery.failureKind,
        action: recovery.action,
        rationale: recovery.rationale,
      },
    },
    ...(sameSession
      ? {}
      : {
          recovery: {
            workerId: identity.workerId,
            milestoneLeaseToken: identity.milestoneLeaseToken,
          },
        }),
  });
  return routeTaskFailure(
    input,
    predecessor.attemptId,
    settlement.resultId,
    summary,
    recovery,
    deps,
  );
}

function isClaimReplay(
  predecessor: TaskExecutionAttemptSnapshot,
  identity: ReturnType<typeof requireTaskClaimIdentity>,
): boolean {
  return predecessor.coordinationDispatchId === identity.dispatchId &&
    predecessor.workerId === identity.workerId &&
    predecessor.milestoneLeaseToken === identity.milestoneLeaseToken;
}

function settleRunningAttempt(
  input: TaskExecutionCutoverInput,
  attemptId: string,
  failureClass: string,
  summary: string,
  deps: TaskExecutionCutoverDeps,
  error: unknown = new Error(summary),
): TaskRecoveryDecision {
  const attempt = deps.readTaskAttempt(attemptId);
  let resultId = attempt?.resultId;
  const recovery = attempt?.resultRecovery ?? taskRecoveryClassification(
    input,
    attempt?.resultFailureClass ?? failureClass,
    error,
  );
  if (attempt?.state !== "settled") {
    resultId = deps.settleTaskAttempt({
      invocation: internalExecutionInvocation(`internal:auto:attempt.settle:${attemptId}`),
      attemptId,
      outcome: "failed",
      failureClass: recovery.failureKind,
      summary,
      output: {
        unitType: input.unitType,
        unitId: input.unitId,
        rawFailureClass: failureClass,
        recoveryClassification: {
          failureKind: recovery.failureKind,
          action: recovery.action,
          rationale: recovery.rationale,
        },
      },
    }).resultId;
  }
  input.markCanonicalDispatchSettled();
  if (!resultId) throw new Error("Task recovery requires the settled Attempt Result identity");
  return routeTaskFailure(input, attemptId, resultId, summary, recovery, deps);
}

function taskRecoveryClassification(
  input: TaskExecutionCutoverInput,
  failureClass: string,
  error: unknown,
): TaskResultRecoveryClassification {
  const reason = error instanceof Error ? error.message : String(error);
  if (
    failureClass === "executor-retry" ||
    failureClass === "transient-execution" ||
    TRANSIENT_PHASE_FAILURE_REASONS.has(reason)
  ) {
    return {
      failureKind: "transient-execution",
      action: "retry",
      rationale: "Retry the bounded transient Task execution failure.",
    };
  }
  if (
    // #2787: a persisted user-pause failure class (settlement or route)
    // re-classifies as the same bounded retry instead of falling through to
    // the generic failure classifier.
    failureClass === "user-pause" ||
    (failureClass === "executor-break" && USER_PAUSE_PHASE_REASONS.has(reason))
  ) {
    return USER_PAUSE_INTERRUPT_RECOVERY;
  }
  if (failureClass === "verification-failed") {
    return {
      failureKind: "verification-failed",
      action: "escalate",
      rationale: "Repair the failed host verification evidence before retrying the Task.",
    };
  }
  const classified = classifyFailure({
    error,
    unitType: input.unitType,
    unitId: input.unitId,
    ...(failureClass === "stale-worker"
      ? { failureKind: "stale-worker" as const }
      : failureClass === "missing-executor-result"
        ? { failureKind: "lifecycle-progression" as const }
        : {}),
  });
  return {
    failureKind: classified.failureKind,
    action: classified.action,
    rationale: classified.remediation,
  };
}

function routeTaskFailure(
  input: TaskExecutionCutoverInput,
  attemptId: string,
  resultId: string,
  summary: string,
  recovery: TaskResultRecoveryClassification,
  deps: TaskExecutionCutoverDeps,
  blockerReport?: Record<string, string>,
): TaskRecoveryDecision {
  const terminal = readHistoricalTerminalAbortDecision(input, deps);
  if (terminal) return terminal;
  return routeAutoTaskFailure({
    attemptId,
    resultId,
    recovery,
    unitType: input.unitType,
    unitId: input.unitId,
    summary,
    blockerReport,
  }, deps);
}

// The terminal abort is resumable by design via the operator-facing `/gsd recover`
// bridge (or the equivalent agent tool). Carry the exact id in the break reason so
// it reaches the journal, dispatch ledger, and operator instead of being discarded.
function taskRecoveryAbortResult(recoveryActionId: string): UnitPhaseResult {
  return {
    action: "break",
    reason:
      `task-recovery-abort (recoveryActionId: ${recoveryActionId}; resume with /gsd recover ${recoveryActionId} or gsd_task_recovery_resume)`,
  };
}

function applyRecoveryDecision(
  recovery: TaskRecoveryDecision,
): UnitPhaseResult {
  switch (recovery.action) {
    case "retry":
    case "repair":
    case "remediate":
    case "replan":
      return { action: "retry", reason: `task-recovery-${recovery.action}` };
    case "abort":
      if (recovery.status === "replayed" && recovery.resumeAuthorized) {
        return { action: "retry", reason: "task-recovery-resumed" };
      }
      return taskRecoveryAbortResult(recovery.recoveryActionId);
    case "clarify":
    case "pause":
      throw new Error("Agent-owned Task recovery cannot return a human-owned action");
  }
}

function isNewlyRecordedBlocker(
  attempt: TaskExecutionAttemptSnapshot | null,
): boolean {
  return attempt?.state === "settled" &&
    attempt.outcome === "failed" &&
    attempt.nextStage === "route" &&
    attempt.resultFailureClass === "blocker-discovered";
}

async function classifyRecordedBlocker(
  task: ClaimTaskAttemptInput["task"],
  attempt: TaskExecutionAttemptSnapshot,
): Promise<TaskResultRecoveryClassification & { report?: Record<string, string> }> {
  try {
    const output = JSON.parse(getAttemptResultOutput(attempt.attemptId) ?? "null");
    if (output?.blockerDiscovered !== true) throw new Error("not a blocker Result");
    const { narrative = "", knownIssues = "", deviations = "" } = output;
    const escalation = readTaskEscalation(task.milestoneId, task.sliceId, task.taskId);
    const { classifyBlocker } = await import("../tools/workflow-tool-executors.js");
    return {
      action: "escalate",
      report: { narrative, knownIssues, deviations },
      ...classifyBlocker({
        ...output,
        oneLiner: attempt.resultSummary,
        escalation: escalation?.respondedAt ? undefined : escalation,
      }),
    };
  } catch {
    return { action: "stop", failureKind: "fatal", rationale: "The saved report of the blocker cannot be read." };
  }
}

function isAgentReplan(route: Pick<TaskRecoveryRouteSnapshot, "recoveryOwner" | "action"> | null): boolean {
  return route?.recoveryOwner === "agent" && route.action === "replan";
}

// gsd_task_complete already routed the blocker. A first plain blocker routes to
// the agent-owned replan, so it skips the verification gate's operator pause.
// Any other phase result (a pause, a stop, a cooldown) wins: the durable route
// makes the next dispatch replan the Task.
function recordedBlockerResult(
  attemptId: string,
  result: UnitPhaseResult,
  deps: TaskExecutionCutoverDeps,
): UnitPhaseResult {
  if (result.action !== "next") return result;
  return isAgentReplan(deps.readTaskRecoveryRoute(attemptId))
    ? { action: "retry", reason: "task-recovery-replan" }
    : result;
}

/**
 * #2416: the running Attempt is the direct successor claimed by an authorized
 * recovery resume — its predecessor's abort route still carries the
 * already-resumed marker. The resume's one-shot successor authorization is
 * consumed by the claim itself, so settling this Attempt as
 * missing-executor-result on its first reconcile pass would convert a
 * resumable state into a terminal lifecycle-progression route with the
 * authorization already spent, stranding the task (no running Attempt to
 * close, no re-issuable recovery action).
 */
function isResumedSuccessorClaim(
  attempt: TaskExecutionAttemptSnapshot,
  deps: TaskExecutionCutoverDeps,
): boolean {
  if (!attempt.retryOfAttemptId) return false;
  const predecessorRoute = deps.readTaskRecoveryRoute(attempt.retryOfAttemptId);
  return predecessorRoute?.recoveryOwner === "agent"
    && predecessorRoute.action === "abort"
    && predecessorRoute.resumeEligibility?.failedGuard === "already-resumed";
}
function reconcileNext(
  input: TaskExecutionCutoverInput,
  attemptId: string,
  result: UnitPhaseResult,
  deps: TaskExecutionCutoverDeps,
): UnitPhaseResult {
  const attempt = deps.readTaskAttempt(attemptId);
  if (isTaskAttemptAwaitingVerification(attempt)) {
    input.markCanonicalDispatchSettled();
    return result;
  }
  if (attempt?.state === "settled") {
    input.markCanonicalDispatchSettled();
    if ((attempt.outcome === "failed" || attempt.outcome === "interrupted") && attempt.nextStage === "route") {
      if (isNewlyRecordedBlocker(attempt)) return recordedBlockerResult(attemptId, result, deps);
      if (!attempt.resultId) throw new Error("Task recovery requires the settled Attempt Result identity");
      const summary = attempt.resultSummary ?? "Task executor recorded a failed Result";
      return applyRecoveryDecision(routeTaskFailure(
        input,
        attemptId,
        attempt.resultId,
        summary,
        attempt.resultRecovery ?? taskRecoveryClassification(
          input,
          attempt.resultFailureClass ?? "executor-result-failed",
          new Error(summary),
        ),
        deps,
      ));
    }
    throw new Error("execute-task next requires a succeeded Result at the verify stage");
  }

  // #2416 grace window: a just-claimed resumed successor whose executor turn
  // ended without staging a succeeded Result has had no reconcile judgment
  // yet. Leave it running and re-dispatch instead of settling it
  // missing-executor-result; the next pass's same-session interrupt yields a
  // bounded, repairable stale-worker recovery rather than a terminal
  // lifecycle-progression route over a consumed authorization. The grace is
  // bounded to one pass per Attempt with a durable attempt-scoped marker, so
  // a same-dispatch claim replay re-enters the ordinary settlement instead of
  // looping the grace.
  if (
    attempt
    && isResumedSuccessorClaim(attempt, deps)
    && deps.readGrantedResumeGrace
    && deps.markResumeGraceGranted
    && deps.readGrantedResumeGrace(attempt.attemptId) !== true
  ) {
    deps.markResumeGraceGranted(attempt.attemptId);
    // #2889: the retry reason reaches the dispatch ledger and the operator as
    // a bare token today; name the likely cause and the sanctioned remedies
    // the way taskRecoveryAbortResult names its resume exit.
    return {
      action: "retry",
      reason:
        "task-recovery-resumed-claim-grace (one resume-grace pass granted for this Attempt; " +
        "a recurrence usually means an orphaned running Attempt from a dead worker still holds " +
        "the task — settle it with /gsd doctor --fix or gsd_task_settle)",
    };
  }

  const recovery = settleRunningAttempt(
    input,
    attemptId,
    "missing-executor-result",
    "execute-task ended without a succeeded executor Result",
    deps,
  );
  return applyRecoveryDecision(recovery);
}

/** The last Attempt this process claimed, with the bg_shell job records that had ended by then. */
let lastClaim: { attemptId: string; endedJobs: WeakSet<object> } | undefined;

/** Undefined when this process did not claim the Attempt, or has claimed another one since. */
export function jobsEndedBeforeAttempt(attemptId: string): WeakSet<object> | undefined {
  return lastClaim?.attemptId === attemptId ? lastClaim.endedJobs : undefined;
}

export async function runWithTaskExecutionAttempt(
  input: TaskExecutionCutoverInput,
  run: () => Promise<UnitPhaseResult>,
  deps: TaskExecutionCutoverDeps,
): Promise<UnitPhaseResult> {
  try {
    return await runTaskExecutionAttempt(input, run, deps);
  } catch (error) {
    // The loop retries an unknown error. This one gives the same result each
    // time, so it stops the loop with its reason.
    if (error instanceof TaskRouteConflictError) return { action: "break", reason: error.message };
    throw error;
  }
}

async function runTaskExecutionAttempt(
  input: TaskExecutionCutoverInput,
  run: () => Promise<UnitPhaseResult>,
  deps: TaskExecutionCutoverDeps,
): Promise<UnitPhaseResult> {
  if (input.unitType !== "execute-task") return run();

  const task = parseTaskIdentity(input.unitId);
  const identity = requireTaskClaimIdentity(input);
  // Loaded before the state reads, so that nothing waits between them and the claim.
  const bgShell = await import("../../bg-shell/process-manager.js").catch(() => undefined);
  const predecessor = deps.readLatestTaskAttempt(task);
  if (isTaskAttemptAwaitingVerification(predecessor)) {
    return { action: "next", data: {} };
  }
  const terminalAbort = deps.readTerminalTaskRecoveryAbort(task);
  if (terminalAbort) return taskRecoveryAbortResult(terminalAbort.recoveryActionId);
  // #2443: re-read the currently held lease token immediately before the
  // claim path. The session-cached token can lag the database once the lease
  // TTL (60s) elapses during a long unit turn + finalize, and an Attempt
  // claimed under a stale token aborts on every later state transition
  // (attempt fencing trigger), orphaning the task in_progress with the
  // artifact already on disk. When a validly held token resolves, the
  // interrupt settlement and the claim carry it; when nothing valid is held,
  // the cached token is kept so the claim fails closed exactly as before.
  const heldLeaseToken = deps.resolveHeldMilestoneLeaseToken?.(task.milestoneId, identity.workerId);
  const claimIdentity = typeof heldLeaseToken === "number" && heldLeaseToken > 0
    ? { ...identity, milestoneLeaseToken: heldLeaseToken }
    : identity;
  let claim: ClaimTaskAttemptReceipt | undefined;
  let result: UnitPhaseResult;
  try {
    let retryOfAttemptId: string | undefined;
    if (predecessor?.state === "running") {
      if (isClaimReplay(predecessor, identity)) {
        retryOfAttemptId = predecessor.retryOfAttemptId;
      } else {
        const recovery = interruptStaleAttempt(input, predecessor, claimIdentity, deps);
        const decision = applyRecoveryDecision(recovery);
        if (decision.action === "break" || recovery.status === "committed") return decision;
        retryOfAttemptId = predecessor.attemptId;
      }
    } else if (predecessor) {
      const terminalRecovery = deps.readTaskRecoveryRoute(predecessor.attemptId);
      // Only a live route head carries an operative abort; a lineage closed by
      // task reopen is history and must not advertise a dead resume (#1948).
      // A consumed resume is likewise historical even though its one-shot
      // authorization now reads false; eligibility distinguishes that state
      // from a current abort that still needs operator repair (#2112). The
      // already-resumed handling is evaluated independently of the
      // resumeAuthorized flag: a freshly authorized resume carries the same
      // marker while the kernel still parks at route, so its re-entry must
      // fall through to the successor claim instead of re-routing the
      // already-routed Result (#2188).
      if (
        predecessor.nextStage === "route" &&
        terminalRecovery?.recoveryOwner === "agent" &&
        terminalRecovery.action === "abort"
      ) {
        if (terminalRecovery.resumeEligibility?.failedGuard === "already-resumed") {
          // The resume event may still await a claim or already be consumed.
          // Refresh in case a successor committed after the predecessor read,
          // avoiding the stale finalize/retry abort lever (#2112).
          const refreshed = deps.readLatestTaskAttempt(task);
          if (refreshed && refreshed.attemptId !== predecessor.attemptId) {
            return runTaskExecutionAttempt(input, run, deps);
          }
        }
        if (!terminalRecovery.resumeAuthorized) {
          return taskRecoveryAbortResult(terminalRecovery.recoveryActionId);
        }
      } else if (predecessor.nextStage === "route") {
        if (predecessor.outcome === "succeeded") {
          const recovery = terminalRecovery;
          if (!recovery) {
            const verdict = deps.readTaskTechnicalVerdict(predecessor.attemptId);
            if (!verdict) {
              throw new Error("Task recovery route is missing its failed Technical Verdict");
            }
            return applyRecoveryDecision(routeStoredTechnicalFailure(input, predecessor, verdict, deps));
          }
          if (recovery.recoveryOwner !== "agent") {
            return { action: "next", data: {} };
          }
        } else if (terminalRecovery?.recoveryOwner !== "agent") {
          // An agent route that is already stored (by this boundary, by host
          // verification, or by gsd_task_complete for a blocker) decides this
          // Result: continue to the successor claim. The claim checks that a
          // stored replan landed.
          if (!predecessor.resultId) {
            throw new Error("Task recovery requires the predecessor Result identity");
          }
          const summary = predecessor.resultSummary ?? "Task executor recorded a failed Result";
          const blocker = isNewlyRecordedBlocker(predecessor) && !terminalRecovery
            ? await classifyRecordedBlocker(task, predecessor)
            : null;
          const recovery = routeTaskFailure(
            input,
            predecessor.attemptId,
            predecessor.resultId,
            summary,
            blocker ?? predecessor.resultRecovery ?? (
              // #2787: a stale-worker settlement from crash recovery carries
              // no stored recovery classification; a user pause behind that
              // orphan must route as the budgeted user-pause retry, not the
              // one-shot stale-worker repair that aborts on its second use.
              predecessor.resultFailureClass === "stale-worker" &&
                isUserPausedAttempt(input, predecessor, deps)
                ? USER_PAUSE_INTERRUPT_RECOVERY
                : taskRecoveryClassification(
                  input,
                  predecessor.resultFailureClass ?? "executor-result-failed",
                  new Error(summary),
                )
            ),
            deps,
            blocker?.report,
          );
          const decision = applyRecoveryDecision(recovery);
          if (blocker && decision.action === "break") {
            return { ...decision, reason: `${decision.reason}. ${blockerStopReason(blocker)}` };
          }
          if (decision.action === "break" || recovery.status === "committed") return decision;
        }
      }
      retryOfAttemptId = predecessor.attemptId;
    }
    // The child decides, not the job status: a refused kill marks a running job as crashed.
    const endedJobs = new WeakSet<object>([...(bgShell?.processes.values() ?? [])]
      .filter(({ proc }) => proc?.exitCode != null || proc?.signalCode != null));
    claim = deps.claimTaskAttempt({
      invocation: internalExecutionInvocation(
        `internal:auto:attempt.claim:${claimIdentity.dispatchId}`,
        {
          actorId: claimIdentity.workerId,
        },
      ),
      task,
      workerId: claimIdentity.workerId,
      milestoneLeaseToken: claimIdentity.milestoneLeaseToken,
      coordinationDispatchId: claimIdentity.dispatchId,
      ...(retryOfAttemptId ? { retryOfAttemptId } : {}),
    });

    // A replayed claim keeps the first set: a job may have crashed during the Attempt since.
    if (claim.status === "committed") lastClaim = { attemptId: claim.attemptId, endedJobs };

    result = await run();
  } catch (error) {
    const summary = error instanceof Error ? error.message : String(error);
    // Once an Attempt is claimed, every executor failure must settle it before
    // returning. Failures before a claim exists keep propagating untouched.
    const attemptId = claim?.attemptId
      ?? (predecessor?.state === "running" && isClaimReplay(predecessor, identity)
        ? predecessor.attemptId
        : undefined);
    if (!attemptId) throw error;
    if (isNewlyRecordedBlocker(deps.readTaskAttempt(attemptId))) {
      input.markCanonicalDispatchSettled();
      return recordedBlockerResult(attemptId, { action: "next", data: {} }, deps);
    }
    return applyRecoveryDecision(
      settleRunningAttempt(input, attemptId, "executor-error", summary, deps, error),
    );
  }

  // Every pre-claim path returns from inside the try and the catch always
  // returns or rethrows, so reaching here means the claim exists.
  if (!claim) throw new Error("execute-task lost its claimed Attempt");

  if (result.action === "next") {
    return reconcileNext(input, claim.attemptId, result, deps);
  }

  if (isNewlyRecordedBlocker(deps.readTaskAttempt(claim.attemptId))) {
    input.markCanonicalDispatchSettled();
    return recordedBlockerResult(claim.attemptId, result, deps);
  }

  const recovery = settleRunningAttempt(
    input,
    claim.attemptId,
    `executor-${result.action}`,
    failureReason(result),
    deps,
  );
  const decision = applyRecoveryDecision(recovery);
  // A user pause must stop the loop. Its durable retry route only authorizes
  // the Attempt that the next `/gsd auto` claims; a loop-level retry would
  // also count as a finalize-retry recurrence.
  if (
    decision.action === "retry" &&
    result.action === "break" &&
    USER_PAUSE_PHASE_REASONS.has(result.reason)
  ) {
    return result;
  }
  return decision;
}

export async function publishVerifiedTaskExecution(
  input: VerifiedTaskPublicationInput,
  deps: VerifiedTaskPublicationDeps,
): Promise<void> {
  if (input.unitType !== "execute-task") {
    throw new Error("Verified Task publication requires an execute-task unit");
  }
  const task = parseTaskIdentity(input.unitId);
  const attempt = deps.readLatestTaskAttempt(task);
  // A reopened Task voids its prior lineage to `settled` without publishing
  // (#1948); its `ready` lifecycle has nothing to replay. A committed
  // publication whose projection failed stays replayable (lifecycle completed).
  const publicationReplayCandidate = attempt?.state === "settled" &&
    attempt.outcome === "succeeded" && attempt.nextStage === "settled" &&
    (deps.readTaskLifecycleStatus ?? readTaskLifecycleStatus)(task) !== "ready";
  const resolvedHumanReviewCandidate = attempt?.state === "settled" &&
    attempt.outcome === "succeeded" && attempt.nextStage === "route";
  if (!isTaskAttemptAwaitingVerification(attempt) &&
      !resolvedHumanReviewCandidate &&
      !publicationReplayCandidate) {
    throw new Error("Verified Task publication requires a succeeded Attempt at the verify stage");
  }
  await deps.publishVerifiedTaskCompletion({
    invocation: internalExecutionInvocation(`internal:auto:task.publish:${attempt.attemptId}`),
    basePath: input.basePath,
    task,
    attemptId: attempt.attemptId,
  });
}
