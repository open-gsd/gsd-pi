// Project/App: gsd-pi
// File Purpose: Auto-loop execution, dispatch, recovery, and cancellation regression tests.

import test, { mock, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  resolveAgentEnd,
  resolveAgentEndCancelled,
  _resetPendingResolve,
  _hasPendingResolveForTest,
  _getCurrentResolveForTest,
  _setActiveSession,
  _setSessionSwitchInFlight,
  _markSessionSwitchAbortGraceWindow,
  _clearSessionSwitchAbortGraceWindow,
  _consumePendingSwitchCancellation,
  isSessionSwitchInFlight,
  isSessionSwitchAbortGraceActive,
} from "../auto/resolve.js";
import { runUnit, shouldDeferUnitFailsafeTimeout } from "../auto/run-unit.js";
import { consumeAutoWakeup, scheduleAutoWakeup, _resetAutoWakeupsForTest } from "../auto/schedule-wakeup.js";
import { writeUnitRuntimeRecord, readUnitRuntimeRecord } from "../unit-runtime.js";
import { queryJournal } from "../journal.js";
import { autoLoop as rawAutoLoop } from "../auto/loop.js";
import { runUnitPhase, resetSessionTimeoutState } from "../auto/unit-phase.js";
import { runPostUnitVerification, type VerificationContext } from "../auto-verification.js";
import type { UnitResult, AgentEndEvent } from "../auto/types.js";
import type { LoopDeps } from "../auto/loop-deps.js";
import type { AutoAdvanceResult, AutoOrchestrationModule, AutoStatus, UnitRef } from "../auto/contracts.js";
import { WorktreeStateProjection } from "../worktree-state-projection.js";
import { ModelPolicyDispatchBlockedError } from "../auto-model-selection.js";
import type { SessionLockStatus } from "../session-lock.js";
import { _getAdapter, openDatabase, closeDatabase, getTask, insertArtifact, insertMilestone, insertSlice, insertTask } from "../gsd-db.js";
import { getOpenWedge } from "../auto-liveness-backstop.js";
import { listQueuedSidecarItems } from "../db/unit-dispatch-sidecars.js";
import { enqueueSidecarItem } from "../db/writers/unit-dispatch-sidecars.js";
import { isBlockedStopReason, stopNoticeKind } from "../stop-notice.js";
import { mapStatusToExitCode } from "../../../../headless-events.ts";
import { getAutoWorker, registerAutoWorker } from "../db/auto-workers.js";
import { claimMilestoneLease, getMilestoneLease, milestoneLeaseTtlSeconds } from "../db/milestone-leases.js";
import { getDispatchStage, getLatestForUnit, isDispatchExecutionOpen, recordDispatchClaim, markCanceled, setDispatchStage } from "../db/unit-dispatches.js";
import { hasStoredCommitRepairRetry, hasStoredPreExecutionRetry, readStoredCommitRepairRetry, storeUnitRetry } from "../db/unit-dispatch-retries.js";
import { clearStaleWorkerLock } from "../crash-recovery.js";
import { setRuntimeKv, getRuntimeKv } from "../db/runtime-kv.js";
import { SourceObservationStore } from "../source-observations.js";
import { autoCommitCurrentBranch } from "../worktree.js";
import {
  claimTaskAttempt,
  readLatestTaskAttempt,
} from "../task-execution-domain-operation.js";
import { stageTaskCompletion } from "../task-completion-compatibility-adapter.js";
import { classifyFailure } from "../recovery-classification.js";
import { GSDError, GSD_IDEMPOTENCY_CONFLICT } from "../errors.js";
import {
  publishVerifiedTaskExecution,
  runWithTaskExecutionAttempt,
} from "../auto/task-execution-cutover.js";
import { CustomWorkflowEngine } from "../custom-workflow-engine.js";
import { appendCapture, markCaptureResolved } from "../captures.js";
import { autoSession } from "../auto-runtime-state.js";
import { readUnitBudget, spendUnitBudget } from "../db/unit-dispatch-budgets.js";
import { initMetrics, resetMetrics, snapshotUnitMetrics, loadLedgerFromDisk } from "../metrics.js";
import { detectStuckLoops, type ForensicAnomaly } from "../forensics.js";
import { closeAutoPause, openAutoPause } from "../db/writers/auto-pauses.js";
import { TASK_ROUTE_CONFLICT_PREFIX } from "../auto-task-failure-route.js";
import { recordFailureAndSelectRecovery } from "../task-recovery-domain-operation.js";
import {
  invalidateTaskTechnicalPass,
  readTaskTechnicalVerdict,
  recordTaskTechnicalVerdict,
} from "../task-verification-domain-operation.js";
import type { RuntimeError } from "../types.js";
import { registerBgShellTool } from "../../bg-shell/bg-shell-tool.js";
import { cleanupAll, processes } from "../../bg-shell/process-manager.js";
import { approvedProject } from "./helpers/approved-project.ts";

// ─── Helpers ─────────────────────────────────────────────────────────────────

const ORCHESTRATION_MISSING_REASON =
  "Auto Orchestration Module is not wired; cannot dispatch built-in GSD Unit.";

function makeEvent(
  messages: unknown[] = [{ role: "assistant" }],
): AgentEndEvent {
  return { messages };
}

async function drainMicrotasks(turns = 20): Promise<void> {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve();
  }
}

function guardedExitMilestoneForTest(
  merge: (milestoneId: string, opts: { merge: boolean }) => {
    ok: boolean;
    merged?: boolean;
    codeFilesChanged?: boolean;
    reason?: string;
    cause?: unknown;
  },
) {
  return (
    milestoneId: string,
    opts: {
      merge: boolean;
      guardedMerge?: {
        projectRoot: string;
        preflightCleanRoot: (
          basePath: string,
          milestoneId: string,
          notify: (message: string, level: "info" | "warning" | "error") => void,
        ) => { blocked?: boolean; blockedReason?: string; stashPushed: boolean; stashMarker?: string };
        postflightPopStash: (
          basePath: string,
          milestoneId: string,
          stashMarker: string | undefined,
          notify: (message: string, level: "info" | "warning" | "error") => void,
        ) => { needsManualRecovery?: boolean };
      };
    },
    ctx?: { notify: (message: string, level: "info" | "warning" | "error") => void },
  ) => {
    const notify = ctx?.notify ?? (() => {});
    const guard = opts.guardedMerge;
    if (opts.merge && guard) {
      const preflight = guard.preflightCleanRoot(guard.projectRoot, milestoneId, notify);
      if (preflight.blocked) {
        return {
          ok: false,
          reason: preflight.blockedReason?.startsWith("unmerged-conflicts")
            ? "preflight-unmerged-conflicts"
            : "preflight-dirty-overlap",
        };
      }

      const mergeResult = merge(milestoneId, { merge: true });
      const postflight = preflight.stashPushed
        ? guard.postflightPopStash(
            guard.projectRoot,
            milestoneId,
            preflight.stashMarker,
            notify,
          )
        : undefined;

      if (!mergeResult.ok) {
        return {
          ok: false,
          reason: mergeResult.reason === "merge-conflict" ? "merge-conflict" : "merge-failed",
          cause: mergeResult.cause,
          postflight,
        };
      }
      if (postflight?.needsManualRecovery) {
        return { ok: false, reason: "postflight-stash-restore-failed", postflight };
      }
      return mergeResult;
    }
    return merge(milestoneId, opts);
  };
}

async function waitForMicrotasks(
  condition: () => boolean,
  label: string,
  turns = 5000,
): Promise<void> {
  for (let i = 0; i < turns; i++) {
    if (condition()) return;
    await Promise.resolve();
    if (i % 25 === 24) {
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  assert.fail(`Timed out waiting for ${label}`);
}

function createLoopTestOrchestration(
  ctx: any,
  pi: any,
  s: any,
  deps: LoopDeps,
): AutoOrchestrationModule {
  // Production auto.ts wires the real Auto Orchestration Module before entering
  // autoLoop. These loop-mechanics tests fake that Interface from their
  // LoopDeps fixtures: derive state, resolve one dispatch, hand it to the loop.
  const status: AutoStatus = { phase: "running", transitionCount: 0 };

  function clearActiveUnit(): void {
    status.activeUnit = undefined;
  }

  async function stopWith(reason: string): Promise<AutoAdvanceResult> {
    await deps.stopAuto(ctx, pi, reason);
    clearActiveUnit();
    status.phase = "stopped";
    status.transitionCount += 1;
    return { kind: "stopped", reason };
  }

  return {
    async start() {
      status.phase = "running";
      status.transitionCount += 1;
      return { kind: "started" };
    },
    async advance() {
      const prefs = deps.loadEffectiveGSDPreferences()?.preferences;
      const state = await deps.deriveState(s.basePath);
      const mid = state.activeMilestone?.id;
      if (!mid || state.phase === "complete") {
        return stopWith("no active milestone");
      }
      const midTitle = state.activeMilestone?.title ?? mid;
      const dispatch = await deps.resolveDispatch({
        basePath: s.basePath,
        mid,
        midTitle,
        state,
        prefs,
        session: s,
      });
      if (dispatch.action === "stop") {
        return stopWith(dispatch.reason);
      }
      if (dispatch.action !== "dispatch") {
        return {
          kind: "skipped",
          code: "no-dispatch" as const,
          reason: "dispatch-skip",
          stateSnapshot: state,
        };
      }

      const unit: UnitRef = { unitType: dispatch.unitType, unitId: dispatch.unitId };
      s.pendingOrchestrationDispatch = {
        unitType: dispatch.unitType,
        unitId: dispatch.unitId,
        prompt: dispatch.prompt,
        pauseAfterUatDispatch: dispatch.pauseAfterDispatch ?? false,
        state,
        mid,
        midTitle,
      };
      status.phase = "running";
      status.activeUnit = unit;
      status.transitionCount += 1;
      // Real workers still claim in the loop. Fixture-only runs pass a
      // positive id so the loop does not open a second database claim.
      const dispatchId = s.workerId ? 0 : 1;
      s.pendingOrchestrationDispatch.dispatchId = dispatchId;
      return { kind: "advanced", unit, stateSnapshot: state, dispatchId };
    },
    async settle() {
      clearActiveUnit();
    },
    async completeActiveUnit() {
      clearActiveUnit();
    },
    async retryActiveUnit() {
      clearActiveUnit();
    },
    async abandonActiveUnit() {
      clearActiveUnit();
    },
    async resume() {
      status.phase = "running";
      status.transitionCount += 1;
      return { kind: "resumed" };
    },
    async stop(reason: string) {
      status.phase = "stopped";
      clearActiveUnit();
      status.transitionCount += 1;
      return { kind: "stopped", reason };
    },
    getStatus() {
      return {
        ...status,
        activeUnit: status.activeUnit ? { ...status.activeUnit } : undefined,
      };
    },
  };
}

async function autoLoop(
  ctx: any,
  pi: any,
  s: any,
  deps: LoopDeps,
): Promise<void> {
  // Loop-mechanics fixtures intentionally do not open the workflow database or
  // register a worker. Bypass only that unrelated coordination boundary; tests
  // that provide a real worker continue through the canonical claim adapter.
  if (!s.workerId && !deps.openDispatchClaim) {
    deps.openDispatchClaim = () => ({ kind: "opened", dispatchId: 1 });
  }
  if (!s.orchestration) {
    s.orchestration = createLoopTestOrchestration(ctx, pi, s, deps);
  }
  await rawAutoLoop(ctx, pi, s, deps);
}

/**
 * Build a minimal mock AutoSession with controllable newSession behavior.
 */
function makeMockSession(opts?: {
  newSessionResult?: { cancelled: boolean };
  newSessionThrows?: string;
  /** Reject newSession() with a specific Error instance (e.g. TypeError). */
  newSessionThrowsError?: Error;
  newSessionDelayMs?: number;
  onNewSessionStart?: (session: any) => void;
  onNewSessionSettle?: (session: any) => void;
  /** Called after the delay with the aborted state of any passed abortSignal.
   *  Used to verify that runUnit passes an aborted signal on late resolution (#3731). */
  onSignalCheck?: (aborted: boolean) => void;
}) {
  const session = {
    active: true,
    verbose: false,
    basePath: process.cwd(),
    cmdCtx: {
      newSession: (options?: { abortSignal?: AbortSignal; workspaceRoot?: string }) => {
        opts?.onNewSessionStart?.(session);
        if (opts?.newSessionThrowsError) {
          return Promise.reject(opts.newSessionThrowsError);
        }
        if (opts?.newSessionThrows) {
          return Promise.reject(new Error(opts.newSessionThrows));
        }
        const result = opts?.newSessionResult ?? { cancelled: false };
        const delay = opts?.newSessionDelayMs ?? 0;
        if (delay > 0) {
          return new Promise<{ cancelled: boolean }>((res) =>
            setTimeout(() => {
              // Simulate AgentSession.newSession() checking abortSignal after
              // its internal async work (abort()) completes — this is where the
              // real code selects a workspace root and rebuilds the tool runtime.
              // If the signal is aborted, the real code discards the session.
              opts?.onSignalCheck?.(options?.abortSignal?.aborted ?? false);
              opts?.onNewSessionSettle?.(session);
              res(result);
            }, delay),
          );
        }
        opts?.onSignalCheck?.(options?.abortSignal?.aborted ?? false);
        opts?.onNewSessionSettle?.(session);
        return Promise.resolve(result);
      },
    },
    clearTimers: () => {},
  } as any;
  return session;
}

/**
 * Build a minimal mock ExtensionContext.
 */
function makeMockCtx() {
  return {
    ui: { notify: () => {} },
    model: { id: "test-model" },
  } as any;
}

/**
 * Build a minimal mock ExtensionAPI that records sendMessage calls.
 */
function makeMockPi() {
  const calls: unknown[] = [];
  const setModelCalls: unknown[] = [];
  return {
    sendMessage: (...args: unknown[]) => {
      calls.push(args);
    },
    setModel: async (...args: unknown[]) => {
      setModelCalls.push(args);
      return true;
    },
    getThinkingLevel: () => "off",
    setThinkingLevel: () => {},
    calls,
    setModelCalls,
  } as any;
}

// ─── Tests ───────────────────────────────────────────────────────────────────

test("resolveAgentEnd resolves a pending runUnit promise", async () => {
  _resetPendingResolve();

  const ctx = {
    ...makeMockCtx(),
    ui: {
      notify: () => {},
      setStatus: () => {},
      setWorkingMessage: () => {},
    },
    sessionManager: {
      getEntries: () => [],
    },
    modelRegistry: {
      getProviderAuthMode: () => undefined,
      isProviderRequestReady: () => true,
    },
  } as any;
  const pi = makeMockPi();
  const s = makeMockSession();
  const event = makeEvent();

  // Start runUnit — it will create the promise and send a message,
  // then block awaiting agent_end
  const resultPromise = runUnit(
    ctx,
    pi,
    s,
    "task",
    "T01",
    "do stuff",
  );

  // Give the microtask queue a tick so runUnit reaches the await
  await new Promise((r) => setTimeout(r, 10));

  // Now resolve the agent_end
  resolveAgentEnd(event);

  const result = await resultPromise;
  assert.equal(result.status, "completed");
  assert.deepEqual(result.event, event);
});

for (const [unit, required] of [
  ["run-uat", "gsd_uat_result_save"],
  ["replan-task", "gsd_replan_task"],
  ["validate-milestone", "gsd_validate_milestone"],
  ["execute-task", "gsd_task_complete"],
]) {
  test(`runUnit applies the ${unit} tool policy after session and model changes`, async (t) => {
    _resetPendingResolve();
    t.after(_resetPendingResolve);
    const full = ["read", "bash", "edit", "write", "fetch_page", "get_library_docs", "mcp__docs__lookup", required];
    let active = ["read"];
    const s = makeMockSession({ onNewSessionSettle: () => { active = full; } });
    s.currentUnitModel = { provider: "local", id: "test" };
    const pi = makeMockPi();
    pi.getActiveTools = () => active;
    pi.setActiveTools = (names: string[]) => { active = names; };
    pi.setModel = async () => { active = full; return true; };
    let offered: string[] = [];
    pi.sendMessage = () => {
      offered = active;
      resolveAgentEnd(makeEvent());
    };

    const result = await runUnit(makeMockCtx(), pi, s, unit, "M001/S01/T01", "prompt");
    assert.equal(result.status, "completed");
    assert.deepEqual(active, full);
    if (unit === "execute-task") assert.deepEqual(offered, full);
    else assert.deepEqual(full.filter(name => offered.includes(name)), ["read", required]);
  });
}

for (const end of ["abort", "pause", "throw"]) {
  test(`runUnit restores tools on ${end} during run-uat`, async (t) => {
    _resetPendingResolve();
    t.after(_resetPendingResolve);
    const full = ["read", "bash", "edit", "write", "fetch_page", "gsd_uat_exec", "gsd_uat_result_save"];
    let active = full;
    const s = makeMockSession();
    const pi = makeMockPi();
    pi.getActiveTools = () => active;
    pi.setActiveTools = (names: string[]) => { active = names; };
    pi.sendMessage = () => {
      assert.ok(active.includes("gsd_uat_exec"));
      assert.ok(!active.includes("bash"));
      if (end === "throw") throw new Error("dispatch failed");
      s.paused = end === "pause";
      resolveAgentEndCancelled();
    };
    const result = runUnit(makeMockCtx(), pi, s, "run-uat", "M001/S01", "prompt");
    if (end === "throw") await assert.rejects(result, /dispatch failed/);
    else assert.equal((await result).status, "cancelled");
    assert.deepEqual(active, full);
  });
}

test("runUnit clears scoped skill visibility after a manifest-scoped unit completes", async () => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  const pi = makeMockPi();
  const skillVisibilityCalls: Array<string[] | undefined> = [];
  let visibleSkills: string[] | undefined;
  pi.setVisibleSkills = (names: string[] | undefined) => {
    visibleSkills = names;
    skillVisibilityCalls.push(names);
  };
  const s = makeMockSession();

  const resultPromise = runUnit(ctx, pi, s, "plan-slice", "M001/S01", "prompt");

  await new Promise((r) => setTimeout(r, 10));
  assert.ok(Array.isArray(visibleSkills), "unit dispatch should scope skills before the turn starts");

  resolveAgentEnd(makeEvent());

  const result = await resultPromise;
  assert.equal(result.status, "completed");
  assert.equal(visibleSkills, undefined);
  assert.equal(skillVisibilityCalls.at(-1), undefined);
});

test("runUnit honors ScheduleWakeup by continuing the same unit session", async () => {
  _resetPendingResolve();
  _resetAutoWakeupsForTest();

  const ctx = {
    ...makeMockCtx(),
    ui: {
      notify: () => {},
      setStatus: () => {},
      setWorkingMessage: () => {},
    },
    sessionManager: {
      getEntries: () => [],
    },
    modelRegistry: {
      getProviderAuthMode: () => undefined,
      isProviderRequestReady: () => true,
    },
  } as any;
  const pi = makeMockPi();
  const s = makeMockSession();
  const firstEvent = makeEvent([{ role: "assistant", content: "submitted job" }]);
  const secondEvent = makeEvent([{ role: "assistant", content: "job finished" }]);

  const resultPromise = runUnit(
    ctx,
    pi,
    s,
    "execute-task",
    "M001/S01/T01",
    "submit external job",
  );

  await waitForMicrotasks(() => pi.calls.length === 1, "initial unit dispatch");
  scheduleAutoWakeup({
    basePath: s.basePath,
    unitType: "execute-task",
    unitId: "M001/S01/T01",
    delayMs: 0,
    prompt: "check external job and write the task summary if complete",
    reason: "poll external job",
    createdAt: Date.now(),
  });
  resolveAgentEnd(firstEvent);

  await waitForMicrotasks(() => pi.calls.length === 2, "scheduled wakeup dispatch");
  assert.equal((pi.calls[1] as any[])[0].content, "check external job and write the task summary if complete");
  resolveAgentEnd(secondEvent);

  const result = await resultPromise;
  assert.equal(result.status, "completed");
  assert.deepEqual(result.event, secondEvent);
  assert.equal(pi.calls.length, 2);
});

test("runUnit clears scheduled wakeups when the unit is cancelled", async () => {
  _resetPendingResolve();
  _resetAutoWakeupsForTest();

  const ctx = {
    ...makeMockCtx(),
    ui: {
      notify: () => {},
      setStatus: () => {},
      setWorkingMessage: () => {},
    },
    sessionManager: {
      getEntries: () => [],
    },
    modelRegistry: {
      getProviderAuthMode: () => undefined,
      isProviderRequestReady: () => true,
    },
  } as any;
  const pi = makeMockPi();
  const s = makeMockSession();

  const resultPromise = runUnit(
    ctx,
    pi,
    s,
    "execute-task",
    "M001/S01/T02",
    "submit external job",
  );

  await waitForMicrotasks(() => pi.calls.length === 1, "initial unit dispatch");
  scheduleAutoWakeup({
    basePath: s.basePath,
    unitType: "execute-task",
    unitId: "M001/S01/T02",
    delayMs: 0,
    prompt: "stale prompt from cancelled unit",
    reason: "poll external job",
    createdAt: Date.now(),
  });
  resolveAgentEndCancelled({
    message: "Auto-mode paused",
    category: "aborted",
    isTransient: true,
  });

  const result = await resultPromise;
  assert.equal(result.status, "cancelled");
  assert.equal(
    consumeAutoWakeup(s.basePath, "execute-task", "M001/S01/T02"),
    null,
    "cancelled units must not leave stale ScheduleWakeup prompts for later retries",
  );
});

test("runUnit journals and notifies when a pending wakeup is discarded on a cancelled unit", async (t) => {
  _resetPendingResolve();
  _resetAutoWakeupsForTest();

  const basePath = mkdtempSync(join(tmpdir(), "wakeup-discard-journal-"));
  t.after(() => {
    rmSync(basePath, { recursive: true, force: true });
  });

  const notifications: Array<{ message: string; level: string }> = [];
  const ctx = {
    ...makeMockCtx(),
    ui: {
      notify: (message: string, level: string) => {
        notifications.push({ message, level });
      },
      setStatus: () => {},
      setWorkingMessage: () => {},
    },
    sessionManager: {
      getEntries: () => [],
    },
    modelRegistry: {
      getProviderAuthMode: () => undefined,
      isProviderRequestReady: () => true,
    },
  } as any;
  const pi = makeMockPi();
  const s = makeMockSession();
  s.basePath = basePath;

  const resultPromise = runUnit(
    ctx,
    pi,
    s,
    "execute-task",
    "M001/S01/T03",
    "submit external job",
  );

  await waitForMicrotasks(() => pi.calls.length === 1, "initial unit dispatch");
  scheduleAutoWakeup({
    basePath,
    unitType: "execute-task",
    unitId: "M001/S01/T03",
    delayMs: 0,
    prompt: "check external job and write the task summary if complete",
    reason: "poll external job",
    createdAt: Date.now(),
  });
  resolveAgentEndCancelled({
    message: "Auto-mode paused",
    category: "aborted",
    isTransient: true,
  });

  const result = await resultPromise;
  assert.equal(result.status, "cancelled");

  // Journal records the discarded wakeup with the reason and prompt that
  // would otherwise vanish with the process-local pending-wakeup Map.
  const discarded = queryJournal(basePath, { eventType: "wakeup-discarded" });
  assert.equal(discarded.length, 1, "discarded wakeup must be journaled");
  assert.equal(discarded[0].data?.unitType, "execute-task");
  assert.equal(discarded[0].data?.unitId, "M001/S01/T03");
  assert.equal(discarded[0].data?.reason, "poll external job");
  assert.equal(
    discarded[0].data?.prompt,
    "check external job and write the task summary if complete",
  );

  // Operator sees a warning naming the unit and the wakeup reason.
  assert.equal(notifications.length, 1, "discarded wakeup must notify the operator");
  assert.equal(notifications[0].level, "warning");
  assert.ok(
    notifications[0].message.includes("M001/S01/T03"),
    "notify must name the unit",
  );
  assert.ok(
    notifications[0].message.includes("poll external job"),
    "notify must name the wakeup reason",
  );

  // #1148 contract preserved: the pending wakeup is still deleted.
  assert.equal(
    consumeAutoWakeup(basePath, "execute-task", "M001/S01/T03"),
    null,
    "cancelled units must not leave stale ScheduleWakeup prompts for later retries",
  );
});

test("runUnit still clears a pending wakeup when the discard notify throws", async (t) => {
  _resetPendingResolve();
  _resetAutoWakeupsForTest();

  const basePath = mkdtempSync(join(tmpdir(), "wakeup-notify-throw-"));
  t.after(() => {
    rmSync(basePath, { recursive: true, force: true });
  });

  const ctx = {
    ...makeMockCtx(),
    ui: {
      notify: () => {
        throw new Error("notify surface exploded");
      },
      setStatus: () => {},
      setWorkingMessage: () => {},
    },
    sessionManager: {
      getEntries: () => [],
    },
    modelRegistry: {
      getProviderAuthMode: () => undefined,
      isProviderRequestReady: () => true,
    },
  } as any;
  const pi = makeMockPi();
  const s = makeMockSession();
  s.basePath = basePath;

  const resultPromise = runUnit(
    ctx,
    pi,
    s,
    "execute-task",
    "M001/S01/T05",
    "submit external job",
  );

  await waitForMicrotasks(() => pi.calls.length === 1, "initial unit dispatch");
  scheduleAutoWakeup({
    basePath,
    unitType: "execute-task",
    unitId: "M001/S01/T05",
    delayMs: 0,
    prompt: "check external job and write the task summary if complete",
    reason: "poll external job",
    createdAt: Date.now(),
  });
  resolveAgentEndCancelled({
    message: "Auto-mode paused",
    category: "aborted",
    isTransient: true,
  });

  // Reporting is best-effort: runUnit must settle normally even though
  // ui.notify throws.
  const result = await resultPromise;
  assert.equal(result.status, "cancelled");

  // The deletion still ran after the throwing notify.
  assert.equal(
    consumeAutoWakeup(basePath, "execute-task", "M001/S01/T05"),
    null,
    "a throwing notify must not leave the pending wakeup behind",
  );

  // The journal emit is best-effort and precedes the notify, so it still fired.
  const discarded = queryJournal(basePath, { eventType: "wakeup-discarded" });
  assert.equal(discarded.length, 1, "journal emit must fire independently of notify");
  assert.equal(discarded[0].data?.reason, "poll external job");
});

test("runUnit journals and notifies when a pending wakeup is discarded on an errored unit", async (t) => {
  _resetPendingResolve();
  _resetAutoWakeupsForTest();

  const basePath = mkdtempSync(join(tmpdir(), "wakeup-error-journal-"));
  t.after(() => {
    rmSync(basePath, { recursive: true, force: true });
  });

  const notifications: Array<{ message: string; level: string }> = [];
  const ctx = {
    ...makeMockCtx(),
    ui: {
      notify: (message: string, level: string) => {
        notifications.push({ message, level });
      },
      setStatus: () => {},
      setWorkingMessage: () => {},
    },
    sessionManager: {
      getEntries: () => [],
    },
    modelRegistry: {
      getProviderAuthMode: () => undefined,
      isProviderRequestReady: () => true,
    },
  } as any;
  const pi = makeMockPi();
  const s = makeMockSession();
  s.basePath = basePath;

  const resultPromise = runUnit(
    ctx,
    pi,
    s,
    "execute-task",
    "M001/S01/T06",
    "submit external job",
  );

  await waitForMicrotasks(() => pi.calls.length === 1, "initial unit dispatch");
  scheduleAutoWakeup({
    basePath,
    unitType: "execute-task",
    unitId: "M001/S01/T06",
    delayMs: 0,
    prompt: "check external job and write the task summary if complete",
    reason: "poll external job",
    createdAt: Date.now(),
  });
  const resolveUnit = _getCurrentResolveForTest();
  assert.ok(resolveUnit, "runUnit should have a pending unit resolver");
  resolveUnit({
    status: "error",
    errorContext: {
      message: "provider exploded",
      category: "provider",
      isTransient: false,
    },
  });

  const result = await resultPromise;
  assert.equal(result.status, "error");

  const discarded = queryJournal(basePath, { eventType: "wakeup-discarded" });
  assert.equal(discarded.length, 1, "discarded wakeup must be journaled on error");
  assert.equal(discarded[0].data?.unitType, "execute-task");
  assert.equal(discarded[0].data?.unitId, "M001/S01/T06");
  assert.equal(discarded[0].data?.status, "error");
  assert.equal(discarded[0].data?.reason, "poll external job");
  assert.equal(
    discarded[0].data?.prompt,
    "check external job and write the task summary if complete",
  );

  assert.equal(notifications.length, 1, "errored unit must notify the operator");
  assert.equal(notifications[0].level, "warning");
  assert.ok(notifications[0].message.includes("M001/S01/T06"));
  assert.ok(notifications[0].message.includes("poll external job"));

  assert.equal(
    consumeAutoWakeup(basePath, "execute-task", "M001/S01/T06"),
    null,
    "errored units must not leave stale ScheduleWakeup prompts for later retries",
  );
});

test("runUnit does not emit a discard notice when a wakeup is consumed normally", async (t) => {
  _resetPendingResolve();
  _resetAutoWakeupsForTest();

  const basePath = mkdtempSync(join(tmpdir(), "wakeup-consume-journal-"));
  t.after(() => {
    rmSync(basePath, { recursive: true, force: true });
  });

  const notifications: Array<{ message: string; level: string }> = [];
  const ctx = {
    ...makeMockCtx(),
    ui: {
      notify: (message: string, level: string) => {
        notifications.push({ message, level });
      },
      setStatus: () => {},
      setWorkingMessage: () => {},
    },
    sessionManager: {
      getEntries: () => [],
    },
    modelRegistry: {
      getProviderAuthMode: () => undefined,
      isProviderRequestReady: () => true,
    },
  } as any;
  const pi = makeMockPi();
  const s = makeMockSession();
  s.basePath = basePath;
  const firstEvent = makeEvent([{ role: "assistant", content: "submitted job" }]);
  const secondEvent = makeEvent([{ role: "assistant", content: "job finished" }]);

  const resultPromise = runUnit(
    ctx,
    pi,
    s,
    "execute-task",
    "M001/S01/T04",
    "submit external job",
  );

  await waitForMicrotasks(() => pi.calls.length === 1, "initial unit dispatch");
  scheduleAutoWakeup({
    basePath,
    unitType: "execute-task",
    unitId: "M001/S01/T04",
    delayMs: 0,
    prompt: "check external job and write the task summary if complete",
    reason: "poll external job",
    createdAt: Date.now(),
  });
  resolveAgentEnd(firstEvent);

  await waitForMicrotasks(() => pi.calls.length === 2, "scheduled wakeup dispatch");
  resolveAgentEnd(secondEvent);

  const result = await resultPromise;
  assert.equal(result.status, "completed");
  assert.equal(pi.calls.length, 2);

  // Consumed-as-designed wakeups must not trip the discard notice.
  assert.equal(notifications.length, 0, "completed units must not emit a discard warning");
  assert.equal(
    queryJournal(basePath, { eventType: "wakeup-discarded" }).length,
    0,
    "completed units must not journal wakeup-discarded",
  );
});

test("runUnit suppresses the global working-message loader for auto dashboard runs", async () => {
  _resetPendingResolve();
  const workingMessages: unknown[] = [];

  const ctx = {
    ...makeMockCtx(),
    ui: {
      notify: () => {},
      setStatus: () => {},
      setWorkingMessage: (message?: string | null) => {
        workingMessages.push(message);
      },
    },
    sessionManager: {
      getEntries: () => [],
    },
    modelRegistry: {
      getProviderAuthMode: () => undefined,
      isProviderRequestReady: () => true,
    },
  } as any;
  const pi = makeMockPi();
  const s = makeMockSession();
  const event = makeEvent();

  const resultPromise = runUnit(
    ctx,
    pi,
    s,
    "complete-slice",
    "M003/S01",
    "complete slice",
  );

  await waitForMicrotasks(() => pi.calls.length === 1, "unit dispatch");
  resolveAgentEnd(event);
  const result = await resultPromise;

  assert.equal(result.status, "completed");
  assert.deepEqual(workingMessages, [null, undefined]);
});

test("runUnit failsafe defers cancellation while timeout recovery is making fresh progress", async () => {
  _resetPendingResolve();
  mock.timers.enable();
  const originalCwd = process.cwd();

  try {
    mock.timers.setTime(10_000);
    const ctx = makeMockCtx();
    const pi = makeMockPi();
    const s = makeMockSession();
    s.basePath = makeLoopTestBase("gsd-rununit-recovery-");
    s.currentUnit = { type: "task", id: "T01", startedAt: 1234 };
    // The failsafe reads the runtime record from the database.
    openDatabase(":memory:");

    const resultPromise = runUnit(ctx, pi, s, "task", "T01", "prompt");
    await waitForMicrotasks(() => pi.calls.length === 1, "unit dispatch");

    writeUnitRuntimeRecord(s.basePath, "task", "T01", 1234, {
      phase: "recovered",
      recoveryAttempts: 1,
      lastProgressKind: "hard-recovery-retry",
      lastProgressAt: Date.now(),
    });
    assert.equal(
      shouldDeferUnitFailsafeTimeout(readUnitRuntimeRecord(s.basePath, "task", "T01"), {
        nowMs: Date.now(),
        currentUnitStartedAt: s.currentUnit.startedAt,
        freshProgressMs: 30_000,
      }),
      true,
      "fresh recovery runtime should defer the failsafe",
    );

    setTimeout(() => {
      writeUnitRuntimeRecord(s.basePath, "task", "T01", 1234, {
        phase: "recovered",
        recoveryAttempts: 1,
        lastProgressKind: "hard-recovery-retry",
        lastProgressAt: Date.now(),
      });
    }, (30 * 60 * 1000) + 29_000);

    mock.timers.tick((30 * 60 * 1000) + 31_000);
    await Promise.resolve();

    resolveAgentEnd(makeEvent());
    const result = await resultPromise;
    assert.equal(result.status, "completed");
  } finally {
    closeDatabase();
    mock.timers.reset();
    process.chdir(originalCwd);
  }
});

test("shouldDeferUnitFailsafeTimeout rejects stale runtime progress", () => {
  assert.equal(
    shouldDeferUnitFailsafeTimeout({
      version: 1,
      unitType: "task",
      unitId: "T01",
      startedAt: 1234,
      updatedAt: 1,
      phase: "recovered",
      wrapupWarningSent: false,
      continueHereFired: false,
      timeoutAt: 1,
      lastProgressAt: 1,
      progressCount: 1,
      lastProgressKind: "hard-recovery-retry",
      recoveryAttempts: 1,
    }, {
      nowMs: 120_000,
      currentUnitStartedAt: 1234,
      freshProgressMs: 30_000,
    }),
    false,
  );
});

test("shouldDeferUnitFailsafeTimeout rejects future runtime progress", () => {
  assert.equal(
    shouldDeferUnitFailsafeTimeout({
      version: 1,
      unitType: "task",
      unitId: "T01",
      startedAt: 1234,
      updatedAt: 1,
      phase: "recovered",
      wrapupWarningSent: false,
      continueHereFired: false,
      timeoutAt: 1,
      lastProgressAt: 150_000,
      progressCount: 1,
      lastProgressKind: "hard-recovery-retry",
      recoveryAttempts: 1,
    }, {
      nowMs: 120_000,
      currentUnitStartedAt: 1234,
      freshProgressMs: 30_000,
    }),
    false,
  );
});

test("resolveAgentEnd drops event when no promise is pending", () => {
  _resetPendingResolve();

  // Should not throw — event is dropped (logged as warning)
  assert.doesNotThrow(() => {
    resolveAgentEnd(makeEvent());
  });
});

test("double resolveAgentEnd only resolves once (second is dropped)", async () => {
  _resetPendingResolve();

  const ctx = {
    ...makeMockCtx(),
    ui: {
      notify: () => {},
      setStatus: () => {},
      setWorkingMessage: () => {},
    },
    sessionManager: {
      getEntries: () => [],
    },
    modelRegistry: {
      getProviderAuthMode: () => undefined,
      isProviderRequestReady: () => true,
    },
  } as any;
  const pi = makeMockPi();
  const s = makeMockSession();
  const event1 = makeEvent([{ id: 1 }]);
  const event2 = makeEvent([{ id: 2 }]);

  const resultPromise = runUnit(ctx, pi, s, "task", "T01", "prompt");

  await new Promise((r) => setTimeout(r, 10));

  // First resolve — should work
  resolveAgentEnd(event1);

  // Second resolve — should be dropped (no pending resolver)
  assert.doesNotThrow(() => {
    resolveAgentEnd(event2);
  });

  const result = await resultPromise;
  assert.equal(result.status, "completed");
  // Should have the first event, not the second
  assert.deepEqual(result.event, event1);
});

test("runUnit returns cancelled when session creation fails", async () => {
  _resetPendingResolve();

  const ctx = {
    ...makeMockCtx(),
    ui: {
      notify: () => {},
      setStatus: () => {},
      setWorkingMessage: () => {},
    },
    sessionManager: {
      getEntries: () => [],
    },
    modelRegistry: {
      getProviderAuthMode: () => undefined,
      isProviderRequestReady: () => true,
    },
  } as any;
  const pi = makeMockPi();
  const s = makeMockSession({ newSessionThrows: "connection refused" });

  const result = await runUnit(ctx, pi, s, "task", "T01", "prompt");

  assert.equal(result.status, "cancelled");
  assert.equal(result.event, undefined);
  // sendMessage should NOT have been called
  assert.equal(pi.calls.length, 0);
});

test("runUnit returns cancelled when command context lacks newSession", async () => {
  _resetPendingResolve();

  const ctx = {
    ...makeMockCtx(),
    ui: {
      notify: () => {},
      setStatus: () => {},
      setWorkingMessage: () => {},
    },
    sessionManager: {
      getEntries: () => [],
    },
    modelRegistry: {
      getProviderAuthMode: () => undefined,
      isProviderRequestReady: () => true,
    },
  } as any;
  const pi = makeMockPi();
  const s = makeMockSession();
  s.cmdCtx = {} as any;

  const result = await runUnit(ctx, pi, s, "task", "T01", "prompt");

  assert.equal(result.status, "cancelled");
  assert.equal(result.errorContext?.category, "session-failed");
  assert.equal(result.errorContext?.isTransient, false);
  assert.match(result.errorContext?.message ?? "", /missing newSession/);
  assert.equal(pi.calls.length, 0);
});

test("runUnit: TypeError from newSession is classified as structural (isTransient: false)", async () => {
  // Regression for #572: a TypeError thrown from newSession (e.g. "something is
  // not a function") indicates a programming error, not a transient provider
  // blip. Before the fix it was always classified isTransient: true, causing
  // auto-mode to retry indefinitely instead of surfacing the real problem.
  _resetPendingResolve();

  const baseCtx = {
    ...makeMockCtx(),
    ui: { notify: () => {}, setStatus: () => {}, setWorkingMessage: () => {} },
    sessionManager: { getEntries: () => [] },
    modelRegistry: { getProviderAuthMode: () => undefined, isProviderRequestReady: () => true },
  } as any;
  const pi = makeMockPi();
  const s = makeMockSession({
    newSessionThrowsError: new TypeError("pi.sendMessage is not a function"),
  });

  const result = await runUnit(baseCtx, pi, s, "task", "T01", "prompt");

  assert.equal(result.status, "cancelled");
  assert.equal(result.errorContext?.category, "session-failed");
  assert.equal(result.errorContext?.isTransient, false, "TypeError must be non-transient");
});

test("runUnit: 'is not a function' message from newSession is classified as structural", async () => {
  // Regression for #572: the pattern also catches errors where the thrown
  // object is not a TypeError instance but the message contains "is not a function".
  _resetPendingResolve();

  const baseCtx = {
    ...makeMockCtx(),
    ui: { notify: () => {}, setStatus: () => {}, setWorkingMessage: () => {} },
    sessionManager: { getEntries: () => [] },
    modelRegistry: { getProviderAuthMode: () => undefined, isProviderRequestReady: () => true },
  } as any;
  const pi = makeMockPi();
  const s = makeMockSession({ newSessionThrows: "pi.sendMessage is not a function" });

  const result = await runUnit(baseCtx, pi, s, "task", "T01", "prompt");

  assert.equal(result.status, "cancelled");
  assert.equal(result.errorContext?.category, "session-failed");
  assert.equal(result.errorContext?.isTransient, false, "'is not a function' errors must be non-transient");
});

test("runUnit: generic network error from newSession remains transient", async () => {
  // Confirm that non-structural session errors (e.g. 429, ECONNREFUSED) are
  // still classified as transient so auto-mode can retry them.
  _resetPendingResolve();

  const baseCtx = {
    ...makeMockCtx(),
    ui: { notify: () => {}, setStatus: () => {}, setWorkingMessage: () => {} },
    sessionManager: { getEntries: () => [] },
    modelRegistry: { getProviderAuthMode: () => undefined, isProviderRequestReady: () => true },
  } as any;
  const pi = makeMockPi();
  const s = makeMockSession({ newSessionThrows: "connection refused" });

  const result = await runUnit(baseCtx, pi, s, "task", "T01", "prompt");

  assert.equal(result.status, "cancelled");
  assert.equal(result.errorContext?.category, "session-failed");
  assert.equal(result.errorContext?.isTransient, true, "network errors must remain transient");
});

test("runUnit clears queued switch cancellation when session creation fails", async () => {
  _resetPendingResolve();

  const ctx = {
    ...makeMockCtx(),
    ui: {
      notify: () => {},
      setStatus: () => {},
      setWorkingMessage: () => {},
    },
    sessionManager: {
      getEntries: () => [],
    },
    modelRegistry: {
      getProviderAuthMode: () => undefined,
      isProviderRequestReady: () => true,
    },
  } as any;
  const pi = makeMockPi();
  const s = makeMockSession({
    newSessionThrows: "connection refused",
    onNewSessionStart: () => {
      resolveAgentEndCancelled({
        message: "Claude Code process aborted by user",
        category: "aborted",
        isTransient: false,
      });
    },
  });

  const result = await runUnit(ctx, pi, s, "task", "T01", "prompt");

  assert.equal(result.status, "cancelled");
  assert.equal(_consumePendingSwitchCancellation(), null);
});

test("runUnit returns cancelled when session creation times out", async () => {
  _resetPendingResolve();

  const ctx = {
    ...makeMockCtx(),
    ui: {
      notify: () => {},
      setStatus: () => {},
      setWorkingMessage: () => {},
    },
    sessionManager: {
      getEntries: () => [],
    },
    modelRegistry: {
      getProviderAuthMode: () => undefined,
      isProviderRequestReady: () => true,
    },
  } as any;
  const pi = makeMockPi();
  // Session returns cancelled: true (simulates the timeout race outcome)
  const s = makeMockSession({ newSessionResult: { cancelled: true } });

  const result = await runUnit(ctx, pi, s, "task", "T01", "prompt");

  assert.equal(result.status, "cancelled");
  assert.equal(result.event, undefined);
  assert.equal(pi.calls.length, 0);
});

test("runUnit consumes a cancellation queued during session switch before dispatch", async () => {
  _resetPendingResolve();

  const ctx = {
    ...makeMockCtx(),
    ui: {
      notify: () => {},
      setStatus: () => {},
      setWorkingMessage: () => {},
    },
    sessionManager: {
      getEntries: () => [],
    },
    modelRegistry: {
      getProviderAuthMode: () => undefined,
      isProviderRequestReady: () => true,
    },
  } as any;
  const pi = makeMockPi();
  let cancellationQueued = false;
  const s = makeMockSession({
    newSessionDelayMs: 10,
    onNewSessionStart: () => {
      setTimeout(() => {
        cancellationQueued = !resolveAgentEndCancelled({
          message: "Claude Code process aborted by user",
          category: "aborted",
          isTransient: false,
        });
      }, 0);
    },
  });

  const result = await runUnit(ctx, pi, s, "plan-slice", "M009/S01", "prompt");

  assert.equal(cancellationQueued, true);
  assert.equal(result.status, "cancelled");
  assert.equal(result.errorContext?.category, "aborted");
  assert.equal(result.errorContext?.message, "Claude Code process aborted by user");
  assert.equal(pi.calls.length, 0, "queued switch cancellation must prevent prompt dispatch");
});

test("runUnit keeps the session-switch guard across a late newSession settlement", async () => {
  _resetPendingResolve();
  mock.timers.enable();

  try {
    const ctx = makeMockCtx();
    const pi = makeMockPi();
    // Use delays longer than NEW_SESSION_TIMEOUT_MS (120s) so the timeout fires
    const firstSession = makeMockSession({ newSessionDelayMs: 200_000 });
    const secondSession = makeMockSession({ newSessionDelayMs: 200_000 });

    const firstRun = runUnit(ctx, pi, firstSession, "task", "T01", "prompt");

    // Tick past the 120s session timeout
    mock.timers.tick(121_000);
    await Promise.resolve();

    const firstResult = await firstRun;
    assert.equal(firstResult.status, "cancelled");
    assert.equal(isSessionSwitchInFlight(), true, "guard should remain set after the timed-out session");

    mock.timers.tick(1);
    const secondRun = runUnit(ctx, pi, secondSession, "task", "T02", "prompt");

    mock.timers.tick(100_000);
    await Promise.resolve();
    assert.equal(
      isSessionSwitchInFlight(),
      true,
      "late settlement from the first session must not clear the newer session guard",
    );

    // Tick past the second session's timeout (121s total > 120s NEW_SESSION_TIMEOUT_MS)
    mock.timers.tick(21_001);
    await Promise.resolve();

    const secondResult = await secondRun;
    assert.equal(secondResult.status, "cancelled");

    // Tick past the second session's delayed promise (200s) so .finally() fires
    mock.timers.tick(80_000);
    await Promise.resolve();
    assert.equal(isSessionSwitchInFlight(), false, "guard should clear after the newer session settles");
  } finally {
    mock.timers.reset();
  }
});

test("runUnit returns cancelled when s.active is false before sendMessage", async () => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  const pi = makeMockPi();
  const s = makeMockSession();
  s.active = false;

  const result = await runUnit(ctx, pi, s, "task", "T01", "prompt");

  assert.equal(result.status, "cancelled");
  assert.equal(pi.calls.length, 0);
});

test("runUnit only arms resolve after newSession completes", async () => {
  _resetPendingResolve();

  let sawSwitchFlag = false;

  const ctx = makeMockCtx();
  const pi = makeMockPi();
  const s = makeMockSession({
    newSessionDelayMs: 20,
    onNewSessionStart: () => {
      sawSwitchFlag = isSessionSwitchInFlight();
    },
  });

  const resultPromise = runUnit(ctx, pi, s, "task", "T01", "prompt");

  await new Promise((r) => setTimeout(r, 30));

  assert.equal(sawSwitchFlag, true, "session switch guard should be active during newSession");
  assert.equal(isSessionSwitchInFlight(), false, "session switch guard should clear after newSession settles");

  resolveAgentEnd(makeEvent());

  const result = await resultPromise;
  assert.equal(result.status, "completed");
  assert.equal(pi.calls.length, 1);
});

test("runUnit re-applies the selected unit model after newSession before dispatch", async () => {
  _resetPendingResolve();

  const callOrder: string[] = [];
  const ctx = makeMockCtx();
  const pi = makeMockPi();
  pi.setModel = async (...args: unknown[]) => {
    callOrder.push("setModel");
    pi.setModelCalls.push(args);
    return true;
  };
  pi.sendMessage = (...args: unknown[]) => {
    callOrder.push("sendMessage");
    pi.calls.push(args);
  };

  const s = makeMockSession();
  s.currentUnitModel = { provider: "anthropic", id: "claude-opus-4-6" };

  const resultPromise = runUnit(ctx, pi, s, "task", "T01", "prompt");

  await new Promise((r) => setTimeout(r, 10));
  resolveAgentEnd(makeEvent());

  const result = await resultPromise;
  assert.equal(result.status, "completed");
  assert.deepEqual(callOrder, ["setModel", "sendMessage"]);
  assert.equal(pi.setModelCalls.length, 1);
  assert.deepEqual(pi.setModelCalls[0][0], s.currentUnitModel);
  assert.equal(pi.calls.length, 1);
});

test("runUnit cancels before dispatch when model restore fails after newSession", async () => {
  _resetPendingResolve();

  const notifications: Array<{ message: string; level: string }> = [];
  const ctx = makeMockCtx();
  ctx.ui.notify = (message: string, level: string) => {
    notifications.push({ message, level });
  };

  const pi = makeMockPi();
  pi.setModel = async (...args: unknown[]) => {
    pi.setModelCalls.push(args);
    return false;
  };

  const s = makeMockSession();
  s.currentUnitModel = { provider: "openai-codex", id: "gpt-5.4" };

  const result = await runUnit(ctx, pi, s, "task", "T01", "prompt");

  assert.equal(result.status, "cancelled");
  assert.equal(result.errorContext?.category, "session-failed");
  assert.match(
    result.errorContext?.message ?? "",
    /Failed to restore configured model openai-codex\/gpt-5\.4 after session creation/,
  );
  assert.equal(pi.setModelCalls.length, 1);
  assert.equal(pi.calls.length, 0, "unit must not dispatch on the session default model");
  assert.deepEqual(notifications, [
    {
      message: "Failed to restore configured model openai-codex/gpt-5.4 after session creation. Cancelling unit before dispatch.",
      level: "warning",
    },
  ]);
});

test("runUnit cancels before dispatch when provider is not request-ready (#4555)", async () => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.model = { provider: "anthropic", id: "claude-opus-4-6" };
  ctx.modelRegistry = {
    isProviderRequestReady: (_provider: string) => false,
  };

  const pi = makeMockPi();
  const s = makeMockSession();

  const result = await runUnit(ctx, pi, s, "task", "T01", "prompt");

  assert.equal(result.status, "cancelled");
  assert.equal(result.errorContext?.category, "provider");
  assert.match(
    result.errorContext?.message ?? "",
    /Provider anthropic is not request-ready/,
  );
  assert.equal(pi.calls.length, 0, "sendMessage must not be called when provider is not ready");
  assert.equal(_hasPendingResolveForTest(), false, "provider cancellation must clear the pending resolver");
});

test("runUnit cancels before dispatch using currentUnitModel provider when set (#4555)", async () => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  // ctx.model uses "openai" which IS ready — if the code ignores currentUnitModel
  // and falls back to ctx.model.provider, the unit would NOT be cancelled. The
  // test therefore differentiates: only a bug (wrong provider lookup) would pass.
  ctx.model = { provider: "openai", id: "gpt-4o" };
  // modelRegistry says anthropic is not ready but openai is
  ctx.modelRegistry = {
    isProviderRequestReady: (provider: string) => provider === "openai",
  };

  const pi = makeMockPi();
  const s = makeMockSession();
  // currentUnitModel overrides the provider used in the readiness check
  s.currentUnitModel = { provider: "anthropic", id: "claude-opus-4-6" };

  const result = await runUnit(ctx, pi, s, "task", "T01", "prompt");

  assert.equal(result.status, "cancelled");
  assert.equal(result.errorContext?.category, "provider");
  assert.match(
    result.errorContext?.message ?? "",
    /Provider anthropic is not request-ready/,
  );
  assert.equal(pi.calls.length, 0, "sendMessage must not be called — anthropic (currentUnitModel) is not ready");
});

test("runUnit does not cancel before dispatch when provider is request-ready (#4555)", async () => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.model = { provider: "anthropic", id: "claude-opus-4-6" };
  ctx.modelRegistry = {
    isProviderRequestReady: (_provider: string) => true,
  };

  const pi = makeMockPi();
  const s = makeMockSession();

  const resultPromise = runUnit(ctx, pi, s, "task", "T01", "prompt");

  await new Promise((r) => setTimeout(r, 10));
  resolveAgentEnd(makeEvent());

  const result = await resultPromise;
  assert.equal(result.status, "completed");
  assert.equal(pi.calls.length, 1, "sendMessage must be called when provider is ready");
});

test("runUnit proceeds when modelRegistry is absent (no readiness check available) (#4555)", async () => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.model = { provider: "anthropic", id: "claude-opus-4-6" };
  // No modelRegistry on ctx — pre-check should be skipped

  const pi = makeMockPi();
  const s = makeMockSession();

  const resultPromise = runUnit(ctx, pi, s, "task", "T01", "prompt");

  await new Promise((r) => setTimeout(r, 10));
  resolveAgentEnd(makeEvent());

  const result = await resultPromise;
  assert.equal(result.status, "completed");
  assert.equal(pi.calls.length, 1);
});

test("runUnit proceeds when isProviderRequestReady throws (defensive) (#4555)", async () => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.model = { provider: "anthropic", id: "claude-opus-4-6" };
  ctx.modelRegistry = {
    isProviderRequestReady: (_provider: string) => {
      throw new Error("registry error");
    },
  };

  const pi = makeMockPi();
  const s = makeMockSession();

  const result = await runUnit(ctx, pi, s, "task", "T01", "prompt");

  // When the readyCheck throws, ready=false → unit cancelled
  assert.equal(result.status, "cancelled");
  assert.equal(result.errorContext?.category, "provider");
  assert.equal(pi.calls.length, 0);
});

test("late-resolving newSession() after timeout receives aborted signal so tool runtime is not configured with stale workspace root (#3731)", async () => {
  // When newSession() times out in runUnit(), a late resolution must not
  // configure the tool runtime against a stale workspace root.
  //
  // The fix: runUnit creates an AbortController, aborts it on timeout, and passes
  // the signal to newSession(). AgentSession.newSession() checks the signal after
  // its internal await this.abort() completes and returns early (discards) if aborted.
  //
  // This test uses mock.timers to control timing precisely.
  _resetPendingResolve();
  mock.timers.enable();

  try {
    let abortedWhenLateSessionSettled: boolean | null = null;

    // newSession mock simulates AgentSession.newSession() behavior:
    // after an internal delay (representing await this.abort()), it checks the
    // abortSignal before selecting the workspace root and calling _buildRuntime.
    // If aborted, the real code must discard the session.
    const s = makeMockSession({
      newSessionDelayMs: 200_000, // longer than NEW_SESSION_TIMEOUT_MS (120s)
      onSignalCheck: (aborted) => {
        abortedWhenLateSessionSettled = aborted;
      },
    });

    const ctx = makeMockCtx();
    const pi = makeMockPi();

    const resultPromise = runUnit(ctx, pi, s, "task", "T01", "prompt");

    // Tick past the 120s NEW_SESSION_TIMEOUT_MS — runUnit returns cancelled
    mock.timers.tick(121_000);
    await Promise.resolve();

    const result = await resultPromise;
    assert.equal(result.status, "cancelled", "runUnit must return cancelled on session timeout");

    // Tick past the delayed newSession (200s total) — the late newSession resolves
    mock.timers.tick(80_000);
    // Drain microtask queue so the .finally() and setTimeout callbacks run
    await Promise.resolve();
    await Promise.resolve();

    // The key assertion: when the late newSession() resolves, runUnit must have
    // passed an aborted AbortSignal. Without the fix, no signal is passed and
    // abortedWhenLateSessionSettled would be false (or null, if signal not passed at all).
    assert.equal(
      abortedWhenLateSessionSettled,
      true,
      "runUnit must pass an aborted AbortSignal to newSession() when it resolves after the session-creation timeout (#3731). " +
      "Without this, AgentSession.newSession() can rebuild the tool runtime with a stale workspace root.",
    );
  } finally {
    mock.timers.reset();
  }
});

// NOTE: the "while keyword", "one-shot null-before-resolve", and
// "selectAndApplyModel before updateProgressWidget" source-grep tests
// previously here were deleted as tautological (readFileSync + substring
// match). The one-shot pattern is already covered behaviourally by the
// "double resolveAgentEnd only resolves once" test above, which drives the
// real resolveAgentEnd/runUnit flow and asserts on the observable promise
// outcome. The phases.ts ordering contract is tracked via a follow-up
// issue proposing extraction of a pure `dispatchOrder` helper (per the
// #4832/PR #4859 precedent) so it can be tested behaviourally.

// ─── autoLoop tests (T02) ─────────────────────────────────────────────────

/**
 * Build a mock LoopDeps that tracks call order and allows controlling
 * behavior via overrides.
 */
function makeMockDeps(
  overrides?: Partial<LoopDeps>,
): LoopDeps & { callLog: string[] } {
  const callLog: string[] = [];

  const baseDeps: LoopDeps = {
    adjudicateNonAdvancingOutcome: () => null,
    taskExecutionBoundary: async (_input, run) => run(),
    taskPublicationBoundary: async () => {},
    lockBase: () => "/tmp/test-lock",
    buildSnapshotOpts: () => ({}),
    stopAuto: async () => {
      callLog.push("stopAuto");
    },
    pauseAuto: async () => {
      callLog.push("pauseAuto");
    },
    clearUnitTimeout: () => {},
    updateProgressWidget: () => {},
    syncCmuxSidebar: () => {},
    logCmuxEvent: () => {},
    invalidateAllCaches: () => {
      callLog.push("invalidateAllCaches");
    },
    deriveState: async () => {
      callLog.push("deriveState");
      return {
        phase: "executing",
        activeMilestone: {
          id: "M001",
          title: "Test Milestone",
          status: "active",
        },
        activeSlice: { id: "S01", title: "Test Slice" },
        activeTask: { id: "T01" },
        registry: [{ id: "M001", status: "active" }],
        blockers: [],
      } as any;
    },
    loadEffectiveGSDPreferences: () => ({
      // These loop-mechanics tests mock executing state without plan-v2 artifacts.
      // Plan-v2 default-on coverage lives in uok-plan-v2-wiring.test.ts.
      preferences: { uok: { plan_v2: { enabled: false } } },
    }),
    preDispatchHealthGate: async () => ({ proceed: true, fixesApplied: [] }),
    checkResourcesStale: () => null,
    validateSessionLock: () => ({ valid: true } as SessionLockStatus),
    updateSessionLock: () => {
      callLog.push("updateSessionLock");
    },
    handleLostSessionLock: () => {
      callLog.push("handleLostSessionLock");
    },
    sendDesktopNotification: () => {},
    setActiveMilestoneId: () => {},
    pruneQueueOrder: () => {},
    isInAutoWorktree: () => false,
    shouldUseWorktreeIsolation: () => false,
    teardownAutoWorktree: () => {},
    createAutoWorktree: () => "/tmp/wt",
    captureIntegrationBranch: () => {},
    getIsolationMode: () => "none",
    getCurrentBranch: () => "main",
    autoWorktreeBranch: () => "auto/M001",
    resolveMilestoneFile: () => null,
    reconcileMergeState: () => "clean",
    preflightCleanRoot: () => ({ stashPushed: false, summary: "" }),
    postflightPopStash: () => ({
      restored: true,
      needsManualRecovery: false,
      message: "restored",
    }),
    getLedger: () => null,
    getBudgetSpend: () => 0,
    formatCost: (c: number) => `$${c.toFixed(2)}`,
    getBudgetAlertLevel: () => 0,
    getNewBudgetAlertLevel: () => 0,
    getBudgetEnforcementAction: () => "none",
    getManifestStatus: async () => null,
    collectSecretsFromManifest: async () => null,
    resolveDispatch: async () => {
      callLog.push("resolveDispatch");
      return {
        action: "dispatch" as const,
        unitType: "execute-task",
        unitId: "M001/S01/T01",
        prompt: "do the thing",
      };
    },
    runPreDispatchHooks: () => ({ firedHooks: [], action: "proceed" }),
    getPriorSliceCompletionBlocker: () => null,
    getMainBranch: () => "main",
    closeoutUnit: async () => {},
    recordOutcome: () => {},
    writeLock: () => {},
    captureAvailableSkills: () => {},
    ensurePreconditions: () => {},
    updateSliceProgressCache: () => {},
    selectAndApplyModel: async () => ({ routing: null, appliedModel: null }),
    startUnitSupervision: () => {},
    getDeepDiagnostic: () => null,
    isDbAvailable: () => false,
    reorderForCaching: (p: string) => p,
    existsSync: (p: string) => p.endsWith(".git") || p.endsWith("package.json"),
    readFileSync: () => "",
    atomicWriteSync: () => {},
    GitServiceImpl: class {} as any,
    lifecycle: {
      enterMilestone: () => ({ ok: true, mode: "worktree", path: "/tmp/project" }),
      exitMilestone: guardedExitMilestoneForTest((_mid, opts) => ({
        ok: true,
        merged: opts.merge,
        codeFilesChanged: false,
      })),
    } as any,
    worktreeProjection: new WorktreeStateProjection(),
    postUnitPreVerification: async () => {
      callLog.push("postUnitPreVerification");
      return "continue" as const;
    },
    runPostUnitVerification: async () => {
      callLog.push("runPostUnitVerification");
      return "continue" as const;
    },
    postUnitPostVerification: async () => {
      callLog.push("postUnitPostVerification");
      return "continue" as const;
    },
    getSessionFile: () => "/tmp/session.json",
    rebuildState: async () => {},
    resolveModelId: (id: string, models: any[]) => models.find((m: any) => m.id === id),
    emitJournalEvent: () => {},
    recordVerificationPause: () => {},
  };

  const merged = { ...baseDeps, ...overrides, callLog };
  return merged;
}

/**
 * Build a mock session for autoLoop testing — needs more fields than the
 * runUnit mock (dispatch counters, milestone state, etc.).
 */
function makeLoopSession(overrides?: Partial<Record<string, unknown>>) {
  const basePath = mkdtempSync(join(tmpdir(), "gsd-auto-loop-"));
  // Plan 001 enforces worktree safety for all isolation modes. Loop-mechanics
  // tests run with getIsolationMode: () => "none", so the project root itself
  // must be a valid git working tree for source-writing Units to dispatch.
  execSync("git init --initial-branch=main", { cwd: basePath, stdio: "ignore" });
  execSync("git config user.email test@test.com", { cwd: basePath, stdio: "ignore" });
  execSync("git config user.name Test", { cwd: basePath, stdio: "ignore" });
  execSync("git commit --allow-empty -m initial", { cwd: basePath, stdio: "ignore" });
  return {
    active: true,
    verbose: false,
    stepMode: false,
    paused: false,
    basePath,
    originalBasePath: "",
    currentMilestoneId: "M001",
    currentUnit: null,
    unitExecutionInFlight: false,
    currentUnitRouting: null,
    sourceObservations: new SourceObservationStore(),
    completedUnits: [],
    resourceVersionOnStart: null,
    lastPromptCharCount: undefined,
    lastBaselineCharCount: undefined,
    lastBudgetAlertLevel: 0,
    pendingVerificationRetry: null,
    pendingCrashRecovery: null,
    autoModeStartModel: null,
    unitDispatchCount: new Map<string, number>(),
    unitLifetimeDispatches: new Map<string, number>(),
    verificationRetryCount: new Map<string, number>(),
    unclaimedUnitBudgets: new Map<string, number>(),
    gitService: null,
    lastRequestTimestamp: 0,
    autoStartTime: Date.now(),
    cmdCtx: {
      newSession: () => Promise.resolve({ cancelled: false }),
      getContextUsage: () => ({ percent: 10, tokens: 1000, limit: 10000 }),
    },
    setCurrentUnit(this: any, unit: any) {
      this.currentUnit = unit;
      this.sourceObservations.beginUnit({
        unitType: unit.type,
        unitId: unit.id,
        startedAt: unit.startedAt,
        basePath: unit.workspaceRoot ?? this.basePath,
      });
    },
    clearCurrentUnit(this: any) {
      this.currentUnit = null;
      this.sourceObservations.clear();
    },
    clearTimers: () => {},
    ...overrides,
  } as any;
}

function openLoopDatabase(t: TestContext, s: ReturnType<typeof makeLoopSession>): void {
  mkdirSync(join(s.basePath, ".gsd"), { recursive: true });
  openDatabase(join(s.basePath, ".gsd", "gsd.db"));
  t.after(() => {
    try { closeDatabase(); } catch { /* noop */ }
    rmSync(s.basePath, { recursive: true, force: true });
  });
}

/** Create a temp project root suitable for loop-mechanics tests. */
function makeLoopTestBase(prefix: string): string {
  const base = mkdtempSync(join(tmpdir(), prefix));
  execSync("git init --initial-branch=main", { cwd: base, stdio: "ignore" });
  execSync("git config user.email test@test.com", { cwd: base, stdio: "ignore" });
  execSync("git config user.name Test", { cwd: base, stdio: "ignore" });
  return base;
}

test("autoLoop exits when s.active is set to false", async (t) => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  const pi = makeMockPi();
  const s = makeLoopSession({ active: false });

  const deps = makeMockDeps();
  await autoLoop(ctx, pi, s, deps);

  // Loop body should not have executed (deriveState never called)
  assert.ok(
    !deps.callLog.includes("deriveState"),
    "loop should not have iterated",
  );
});

test("stop-guard-error is adjudicated by the shared loop liveness boundary", async (t) => {
  _resetPendingResolve();
  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  const pi = makeMockPi();
  const s = makeLoopSession();
  openLoopDatabase(t, s);
  // A stop directive whose pause fails: the guard must fail closed.
  const captureId = appendCapture(s.basePath, "stop");
  markCaptureResolved(s.basePath, captureId, "stop", "halt", "stop", "M001");
  const deps = makeMockDeps({
    adjudicateNonAdvancingOutcome: undefined,
    pauseAuto: async () => { throw new Error("pause failed"); },
  });

  await autoLoop(ctx, pi, s, deps);
  const first = getOpenWedge(realpathSync(s.basePath));
  assert.equal(first.ok, true);
  assert.equal(first.ok ? first.wedge : null, null, "first guard failure must not trip");

  await autoLoop(ctx, pi, s, deps);
  const second = getOpenWedge(realpathSync(s.basePath));
  assert.equal(second.ok, true);
  assert.equal(second.ok ? second.wedge?.guardId : null, "stop-guard-error");
  assert.equal(second.ok ? second.wedge?.occurrenceCount : null, 2);
  assert.ok(deps.callLog.includes("stopAuto"));
});

test("autoLoop aborts the active unit turn when dispatch crashes", async () => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  let abortCalls = 0;
  ctx.abort = () => {
    abortCalls += 1;
  };
  const pi = makeMockPi();
  const s = makeLoopSession();

  const deps = makeMockDeps({
    taskExecutionBoundary: async () => {
      throw new Error("dispatch crashed");
    },
    stopAuto: async () => {
      s.active = false;
    },
  });

  await autoLoop(ctx, pi, s, deps);

  assert.ok(abortCalls > 0, "crashed unit closeout must abort the active SDK turn");
});

test("a verification retry whose dispatch fails pre-claim is cleared and auto-mode pauses (#2127)", async (t) => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  const notifications: Array<{ message: string; level: string }> = [];
  ctx.ui.notify = (message: string, level: any) => {
    notifications.push({ message, level });
  };
  const pi = makeMockPi();
  const s = makeLoopSession();
  t.after(() => rmSync(s.basePath, { recursive: true, force: true }));
  s.pendingVerificationRetry = {
    unitId: "M001/S01/T01",
    failureContext: "git commit hook rejected the staged task changes",
    signature: "git-commit:1:hook rejected",
    attempt: 1,
  };

  const pauseContexts: Array<{ message?: string } | undefined> = [];
  const deps = makeMockDeps({
    // Simulate the task-attempt claim throwing before the unit starts: the
    // cutover boundary rethrows pre-claim failures untouched because there is
    // no Attempt to settle.
    taskExecutionBoundary: async () => {
      throw new Error(
        "Task Attempt claim must activate exactly one matching coordination dispatch",
      );
    },
    pauseAuto: async (_ctx, _pi, _blockerKind, errorContext) => {
      pauseContexts.push(errorContext as { message?: string } | undefined);
    },
  });

  await autoLoop(ctx, pi, s, deps);

  assert.equal(
    s.pendingVerificationRetry,
    null,
    "the retry marker must be cleared when the retried dispatch fails",
  );
  assert.equal(
    deps.callLog.filter((call) => call === "resolveDispatch").length,
    1,
    "the failed retry-bound unit must not be reselected by the next iteration",
  );
  assert.equal(pauseContexts.length, 1, "auto-mode must pause on the failed retry dispatch");
  assert.match(
    pauseContexts[0]?.message ?? "",
    /M001\/S01\/T01/,
    "the pause diagnostic must name the retried unit",
  );
  assert.match(
    pauseContexts[0]?.message ?? "",
    /must activate exactly one matching coordination dispatch/,
    "the pause diagnostic must include the underlying failure",
  );
  assert.ok(
    notifications.some((n) => n.level === "error" && n.message.includes("M001/S01/T01")),
    "the failure must be surfaced as an error notification naming the unit",
  );
});

test("a stale durable commit-repair retry whose dispatch fails pre-claim is released and auto-mode pauses (#2806)", async (t) => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  const notifications: Array<{ message: string; level: string }> = [];
  ctx.ui.notify = (message: string, level: any) => {
    notifications.push({ message, level });
  };
  const pi = makeMockPi();
  const s = makeLoopSession();
  openLoopDatabase(t, s);

  // The stale row (#2806): the git-commit repair retry of an already-settled
  // task, stored on its dispatch row and left behind by a close-out that
  // completed the task by another path. The session marker is gone (fresh
  // invocation), so only the durable row drives the reselection.
  _getAdapter()!.prepare(`
    INSERT INTO workers (
      worker_id, host, pid, started_at, version, last_heartbeat_at, status,
      project_root_realpath
    ) VALUES (
      'worker-2806', 'test-host', 1, '2026-10-01T00:00:00.000Z', 'test',
      '2026-10-01T00:00:00.000Z', 'active', '${s.basePath.replace(/'/g, "''")}'
    )
  `).run();
  _getAdapter()!.prepare(`
    INSERT INTO unit_dispatches (
      trace_id, turn_id, worker_id, milestone_lease_token,
      milestone_id, slice_id, task_id, unit_type, unit_id,
      status, attempt_n, started_at
    ) VALUES ('trace-2806-t02', 'turn-2806-t02', 'worker-2806', 0,
      'M001', 'S01', 'T02', 'execute-task', 'M001/S01/T02', 'completed', 1,
      '2026-10-01T00:00:00.000Z')
  `).run();
  storeUnitRetry("execute-task", {
    unitId: "M001/S01/T02",
    failureContext: "git commit hook rejected the staged task changes",
    signature: "git-commit:1:hook rejected T02",
    attempt: 1,
  });
  // An older dispatch of the stale unit holds a pre-execution retry: the
  // release must stay scoped to the git-commit signature.
  _getAdapter()!.prepare(`
    INSERT INTO unit_dispatches (
      trace_id, turn_id, worker_id, milestone_lease_token,
      milestone_id, slice_id, task_id, unit_type, unit_id,
      status, attempt_n, started_at
    ) VALUES ('trace-2806-t01-old', 'turn-2806-t01-old', 'worker-2806', 0,
      'M001', 'S01', 'T01', 'execute-task', 'M001/S01/T01', 'failed', 1,
      '2026-10-01T00:00:01.000Z')
  `).run();
  storeUnitRetry("execute-task", {
    unitId: "M001/S01/T01",
    failureContext: "pre-execution check: plan missing a task",
    signature: "pre-execution:1:missing task",
    attempt: 1,
  });
  _getAdapter()!.prepare(`
    INSERT INTO unit_dispatches (
      trace_id, turn_id, worker_id, milestone_lease_token,
      milestone_id, slice_id, task_id, unit_type, unit_id,
      status, attempt_n, started_at
    ) VALUES ('trace-2806-t01', 'turn-2806-t01', 'worker-2806', 0,
      'M001', 'S01', 'T01', 'execute-task', 'M001/S01/T01', 'completed', 2,
      '2026-10-01T00:00:02.000Z')
  `).run();
  storeUnitRetry("execute-task", {
    unitId: "M001/S01/T01",
    failureContext: "git commit hook rejected the staged task changes",
    signature: "git-commit:1:hook rejected",
    attempt: 1,
  });
  assert.equal(
    readStoredCommitRepairRetry("M001", "S01")?.unitId,
    "M001/S01/T01",
    "the stale row is the newest commit-repair retry, so the dispatch rule reselects the settled unit",
  );

  const pauseContexts: Array<{ message?: string } | undefined> = [];
  const pauseKinds: string[] = [];
  const deps = makeMockDeps({
    // Same pre-claim failure as #2127: the rule dispatched the stale unit and
    // the claim activated zero matching coordination dispatches.
    taskExecutionBoundary: async () => {
      throw new Error(
        "Task Attempt claim must activate exactly one matching coordination dispatch",
      );
    },
    pauseAuto: async (_ctx, _pi, blockerKind, errorContext) => {
      pauseKinds.push(blockerKind);
      pauseContexts.push(errorContext as { message?: string } | undefined);
    },
  });

  await autoLoop(ctx, pi, s, deps);

  assert.equal(
    hasStoredCommitRepairRetry("execute-task", "M001/S01/T01"),
    false,
    "the stale git-commit retry must be released when its dispatch fails pre-claim",
  );
  assert.equal(
    hasStoredPreExecutionRetry("execute-task", "M001/S01/T01"),
    true,
    "the unit's pre-execution retry on an older dispatch must survive the release",
  );
  assert.equal(
    readStoredCommitRepairRetry("M001", "S01")?.unitId,
    "M001/S01/T02",
    "the next invocation's commit-repair rule can only select the live retry, never the settled unit",
  );
  assert.equal(
    hasStoredCommitRepairRetry("execute-task", "M001/S01/T02"),
    true,
    "an unrelated unit's stored retry must be untouched",
  );
  assert.equal(
    s.pendingVerificationRetry,
    null,
    "the durable path fires without a session marker",
  );
  assert.equal(
    deps.callLog.filter((call) => call === "resolveDispatch").length,
    1,
    "the failed retry-bound unit must not be reselected by the next iteration",
  );
  assert.equal(pauseContexts.length, 1, "auto-mode must pause on the failed retry dispatch");
  assert.deepEqual(pauseKinds, ["machine_fixable"], "the pause must be machine_fixable");
  assert.match(
    pauseContexts[0]?.message ?? "",
    /M001\/S01\/T01/,
    "the pause diagnostic must name the retried unit",
  );
  assert.match(
    pauseContexts[0]?.message ?? "",
    /must activate exactly one matching coordination dispatch/,
    "the pause diagnostic must include the underlying failure",
  );
  assert.ok(
    notifications.some((n) => n.level === "error" && n.message.includes("M001/S01/T01")),
    "the failure must be surfaced as an error notification naming the unit",
  );
});

test("autoLoop stops before dispatch when command context lacks newSession", async () => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  const pi = makeMockPi();
  const s = makeLoopSession({
    cmdCtx: {
      getContextUsage: () => ({ percent: 10, tokens: 1000, limit: 10000 }),
    },
  });
  let stopReason: string | undefined;
  let preserveWorktree: boolean | undefined;
  let deriveCalled = false;

  try {
    const deps = makeMockDeps({
      stopAuto: async (_ctx, _pi, reason, options) => {
        stopReason = reason;
        preserveWorktree = options?.preserveWorktree;
        s.active = false;
      },
      deriveState: async () => {
        deriveCalled = true;
        throw new Error("deriveState should not run without command session support");
      },
    });

    await autoLoop(ctx, pi, s, deps);

    assert.equal(stopReason, "Auto-mode has no command context for dispatch.");
    assert.equal(preserveWorktree, true);
    assert.equal(deriveCalled, false);
    assert.equal(pi.calls.length, 0);
  } finally {
    rmSync(s.basePath, { recursive: true, force: true });
  }
});

test("autoLoop commits open unit work when command context lacks newSession", async () => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  const pi = makeMockPi();
  const s = makeLoopSession({
    cmdCtx: {
      getContextUsage: () => ({ percent: 10, tokens: 1000, limit: 10000 }),
    },
    currentUnit: { type: "execute-task", id: "T01", startedAt: Date.now() },
  });
  const outputPath = join(s.basePath, "executor-output.txt");
  let autoCommitArgs: { unitType: string; unitId: string } | undefined;
  let preserveWorktree: boolean | undefined;

  try {
    const deps = makeMockDeps({
      autoCommitUnit: async (basePath, unitType, unitId) => {
        autoCommitArgs = { unitType, unitId };
        return autoCommitCurrentBranch(basePath, unitType, unitId);
      },
      stopAuto: async (_ctx, _pi, _reason, options) => {
        preserveWorktree = options?.preserveWorktree;
        s.active = false;
      },
      deriveState: async () => {
        throw new Error("deriveState should not run without command session support");
      },
    });

    writeFileSync(outputPath, "open unit work before stop\n", "utf-8");

    await autoLoop(ctx, pi, s, deps);

    assert.deepEqual(autoCommitArgs, { unitType: "execute-task", unitId: "T01" });
    assert.equal(preserveWorktree, true);
    const committed = execSync("git show HEAD:executor-output.txt", {
      cwd: s.basePath,
      encoding: "utf-8",
    });
    assert.equal(committed, "open unit work before stop\n");
    assert.equal(pi.calls.length, 0);
  } finally {
    rmSync(s.basePath, { recursive: true, force: true });
  }
});

test("autoLoop snapshots dirty work when unit dispatch crashes", async () => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  const pi = makeMockPi();
  const s = makeLoopSession();
  const outputPath = join(s.basePath, "executor-output.txt");
  let autoCommitCalls = 0;

  try {
    const deps = makeMockDeps({
      ensurePreconditions: () => {
        writeFileSync(outputPath, "saved before crash\n", "utf-8");
        throw new Error("dispatch crash after file write");
      },
      autoCommitUnit: async (basePath, unitType, unitId) => {
        autoCommitCalls++;
        const commitMsg = autoCommitCurrentBranch(basePath, unitType, unitId);
        s.active = false;
        return commitMsg;
      },
    });

    await autoLoop(ctx, pi, s, deps);

    assert.equal(autoCommitCalls, 1);
    const committed = execSync("git show HEAD:executor-output.txt", {
      cwd: s.basePath,
      encoding: "utf-8",
    });
    assert.equal(committed, "saved before crash\n");
  } finally {
    rmSync(s.basePath, { recursive: true, force: true });
  }
});

test("autoLoop pauses visibly when Auto Orchestration Module is not wired", async () => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  const pi = makeMockPi();
  const s = makeLoopSession();
  let pauseContext: unknown;

  const deps = makeMockDeps({
    pauseAuto: async (_ctx, _pi, _blockerKind, errorContext) => {
      pauseContext = errorContext;
      deps.callLog.push("pauseAuto");
    },
  });

  await rawAutoLoop(ctx, pi, s, deps);

  assert.ok(deps.callLog.includes("pauseAuto"), "missing orchestration should pause auto-mode");
  assert.equal(
    (pauseContext as { message?: string } | undefined)?.message,
    ORCHESTRATION_MISSING_REASON,
  );
  assert.equal(deps.callLog.includes("deriveState"), false);
  assert.equal(deps.callLog.includes("resolveDispatch"), false);
  assert.equal(s.pendingOrchestrationDispatch, null);
});

test("autoLoop exits on terminal complete state", async (t) => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  const pi = makeMockPi();
  const s = makeLoopSession();

  const deps = makeMockDeps({
    deriveState: async () => {
      deps.callLog.push("deriveState");
      return {
        phase: "complete",
        activeMilestone: { id: "M001", title: "Test", status: "complete" },
        activeSlice: null,
        activeTask: null,
        registry: [{ id: "M001", status: "complete" }],
        blockers: [],
      } as any;
    },
  });

  await autoLoop(ctx, pi, s, deps);

  assert.ok(deps.callLog.includes("deriveState"), "should have derived state");
  assert.ok(
    deps.callLog.includes("stopAuto"),
    "should have called stopAuto for complete state",
  );
  // Should NOT have dispatched a unit
  assert.ok(
    !deps.callLog.includes("resolveDispatch"),
    "should not dispatch when complete",
  );
});

test("a custom workflow step that breaks or retries terminalizes its dispatch", async (t) => {
  t.mock.method(CustomWorkflowEngine.prototype, "deriveState", async () => ({
    phase: "executing",
    isComplete: false,
    readySteps: [],
    blockedSteps: [],
    completedSteps: [],
  }) as any);
  const unitId = "wf/2026-01-01T00-00-00/step-1";
  t.mock.method(CustomWorkflowEngine.prototype, "resolveDispatch", async () => ({
    action: "dispatch",
    step: { unitType: "custom-step", unitId, prompt: "run the step" },
  }) as any);

  for (const { action, reason } of [
    { action: "break", reason: "unit-hard-timeout" },
    { action: "break", reason: "task-recovery-conflict: Task recovery stopped for Attempt attempt-1" },
    { action: "retry", reason: "unit-retry" },
  ] as const) {
    _resetPendingResolve();
    const basePath = realpathSync(makeLoopTestBase(`gsd-custom-step-${action}-`));
    approvedProject(basePath);
    const runDir = join(basePath, ".gsd", "workflow-runs", "wf", "2026-01-01T00-00-00");
    mkdirSync(runDir, { recursive: true });
    try {
      openDatabase(join(basePath, ".gsd", "gsd.db"));
      const ctx = makeMockCtx();
      ctx.ui.setStatus = () => {};
      ctx.ui.setWidget = () => {};
      const pi = makeMockPi();
      const s = makeLoopSession({
        activeEngineId: "custom",
        activeRunDir: runDir,
        basePath,
        originalBasePath: basePath,
        canonicalProjectRoot: basePath,
        workerId: registerAutoWorker({ projectRootRealpath: basePath }),
      });
      let releaseCalls = 0;
      s.orchestration = {
        settle: async () => { releaseCalls++; },
        retryActiveUnit: async () => { releaseCalls++; },
        abandonActiveUnit: async () => { releaseCalls++; },
      };
      let dispatchAtUnit: ReturnType<typeof getLatestForUnit> | undefined;
      const pauseReasons: Array<string | undefined> = [];
      const deps = makeMockDeps({
        isDbAvailable: () => true,
        pauseAuto: async (_ctx, _pi, _kind, errorContext) => {
          pauseReasons.push(errorContext?.message);
          s.active = false;
        },
        taskExecutionBoundary: async () => {
          dispatchAtUnit = getLatestForUnit(unitId);
          if (action === "retry") s.active = false;
          return { action, reason };
        },
      });

      await rawAutoLoop(ctx, pi, s, deps);

      assert.equal(dispatchAtUnit?.status, "running", "the step is claimed before its unit runs");
      assert.equal(dispatchAtUnit?.worker_id, s.workerId);
      assert.equal(dispatchAtUnit?.milestone_id, "wf/2026-01-01T00-00-00", "the run id is the scope of the claim");
      assert.equal(
        getLatestForUnit(unitId)?.status,
        "failed",
        `${action} must not leave an active dispatch that blocks a later resume`,
      );
      if (reason === "unit-hard-timeout") {
        assert.equal(getLatestForUnit(unitId)?.exit_reason, "timeout");
      }
      if (reason.startsWith("task-recovery-conflict")) {
        assert.deepEqual(pauseReasons, [reason], "a route conflict must pause with its reason");
      }
      assert.equal(releaseCalls, 1);
      assert.equal(pi.calls.length, 0, `${action} must exit before invoking the agent`);
    } finally {
      closeDatabase();
      rmSync(basePath, { recursive: true, force: true });
    }
  }
});

test("#1769: unit recovery retry releases the active orchestration marker", async (t) => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  ctx.ui.notify = () => {};
  const pi = makeMockPi();
  let advanceCalls = 0;
  let activeMarker = false;
  const retried: UnitRef[] = [];
  const unit = { unitType: "execute-task", unitId: "M001/S01/T01" };
  const s = makeLoopSession({
    currentMilestoneId: "M001",
    orchestration: {
      start: async () => ({ kind: "stopped" as const, reason: "unused" }),
      advance: async () => {
        advanceCalls++;
        if (advanceCalls === 1) {
          activeMarker = true;
          return {
            kind: "advanced" as const,
            unit,
            stateSnapshot: await makeMockDeps().deriveState(s.basePath),
            dispatchId: 1,
          };
        }
        if (activeMarker) {
          return {
            kind: "skipped" as const,
            code: "unit-already-active" as const,
            reason: "idempotent advance: unit already active",
          };
        }
        return { kind: "stopped" as const, reason: "retry marker released" };
      },
      settle: async () => {},
      completeActiveUnit: async () => {},
      retryActiveUnit: async (retriedUnit) => {
        activeMarker = false;
        retried.push(retriedUnit);
      },
      abandonActiveUnit: async () => {},
      resume: async () => ({ kind: "stopped" as const, reason: "unused" }),
      stop: async (reason: string) => ({ kind: "stopped" as const, reason }),
      getStatus: () => ({
        phase: "running" as const,
        transitionCount: advanceCalls,
        ...(activeMarker ? { activeUnit: unit } : {}),
      }),
    } satisfies AutoOrchestrationModule,
  });
  openLoopDatabase(t, s);
  const deps = makeMockDeps({
    adjudicateNonAdvancingOutcome: undefined,
    taskExecutionBoundary: async () => ({
      action: "retry" as const,
      reason: "task-recovery-repair",
    }),
  });

  await autoLoop(ctx, pi, s, deps);

  assert.equal(advanceCalls, 2, "the next advance must run after recovery retry closeout");
  assert.deepEqual(retried, [unit]);
  const wedgeResult = getOpenWedge(realpathSync(s.basePath));
  assert.equal(wedgeResult.ok, true);
  assert.equal(wedgeResult.ok ? wedgeResult.wedge : null, null);
});

// #2198: a finalize-retry recurrence with unchanged inputs cannot succeed, so
// the retry-closeout liveness trip must pause with the concrete finalize
// failure cause instead of emitting the generic wedge stop.
test("autoLoop pauses with the finalize cause at the retry closeout when orchestration trips", async (t) => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  ctx.ui.notify = () => {};
  const pi = makeMockPi();
  const unit = { unitType: "plan-slice", unitId: "M001/S01" };
  let advanceCalls = 0;
  let orchestrationPhase: AutoStatus["phase"] = "running";
  const stopReasons: Array<string | undefined> = [];
  const pauseReasons: Array<string | undefined> = [];
  const journalEvents: Array<{ eventType: string; data?: any }> = [];
  const s = makeLoopSession({ currentMilestoneId: "M001" });
  s.orchestration = {
    start: async () => ({ kind: "stopped" as const, reason: "unused" }),
    advance: async () => {
      advanceCalls++;
      if (advanceCalls > 1) {
        s.active = false;
        return { kind: "stopped" as const, reason: "unexpected redispatch after retry trip" };
      }
      return {
        kind: "advanced" as const,
        unit,
        stateSnapshot: await makeMockDeps().deriveState(s.basePath),
        dispatchId: 1,
      };
    },
    settle: async () => {},
    completeActiveUnit: async () => {},
    retryActiveUnit: async () => {
      orchestrationPhase = "stopped";
    },
    abandonActiveUnit: async () => {},
    resume: async () => ({ kind: "stopped" as const, reason: "unused" }),
    stop: async (reason: string) => ({ kind: "stopped" as const, reason }),
    getStatus: () => ({ phase: orchestrationPhase, transitionCount: advanceCalls }),
  } satisfies AutoOrchestrationModule;
  openLoopDatabase(t, s);
  const deps = makeMockDeps({
    emitJournalEvent: (entry: any) => { journalEvents.push(entry); },
    adjudicateNonAdvancingOutcome: undefined,
    taskExecutionBoundary: async () => ({
      action: "retry" as const,
      reason: "finalize-retry: source-integrity inconclusive: host snapshot no longer matches closeout evidence",
    }),
    stopAuto: async (_ctx, _pi, reason) => {
      stopReasons.push(reason);
      s.active = false;
    },
    pauseAuto: async (_ctx, _pi, _blockerKind, errorContext) => {
      pauseReasons.push(errorContext?.message);
      s.active = false;
    },
  });

  await autoLoop(ctx, pi, s, deps);

  assert.equal(advanceCalls, 1, "the loop must not redispatch after the retry trip");
  assert.equal(stopReasons.length, 0, "the generic wedge stop must not be emitted");
  assert.equal(pauseReasons.length, 1, "auto-mode must pause with the concrete finalize cause");
  assert.match(pauseReasons[0] ?? "", /source-integrity inconclusive/);
  const iterationEnd = journalEvents.find((entry) => entry.eventType === "iteration-end");
  assert.equal(iterationEnd?.data?.status, "paused");
  assert.equal(iterationEnd?.data?.reason, pauseReasons[0]);
  assert.equal(mapStatusToExitCode(iterationEnd?.data?.status), 10);
  t.diagnostic(JSON.stringify({ scenario: "loop retry closeout", pauseReasons, iterationEnd, headlessExitCode: mapStatusToExitCode(iterationEnd?.data?.status) }));
});

test("a custom workflow step fails loudly when its dispatch cannot be terminalized", async (t) => {
  t.mock.method(CustomWorkflowEngine.prototype, "deriveState", async () => ({
    phase: "executing",
    isComplete: false,
    readySteps: [],
    blockedSteps: [],
    completedSteps: [],
  }) as any);
  t.mock.method(CustomWorkflowEngine.prototype, "resolveDispatch", async () => ({
    action: "dispatch",
    step: {
      unitType: "custom-step",
      unitId: "wf/2026-01-01T00-00-00/step-1",
      prompt: "run the step",
    },
  }) as any);

  _resetPendingResolve();
  const basePath = realpathSync(makeLoopTestBase("gsd-custom-step-terminalization-failure-"));
  approvedProject(basePath);
  const runDir = join(basePath, ".gsd", "workflow-runs", "wf", "2026-01-01T00-00-00");
  mkdirSync(runDir, { recursive: true });
  try {
    openDatabase(join(basePath, ".gsd", "gsd.db"));

    const notifications: string[] = [];
    const ctx = makeMockCtx();
    ctx.ui.notify = (message: string) => notifications.push(message);
    ctx.ui.setStatus = () => {};
    ctx.ui.setWidget = () => {};
    const s = makeLoopSession({
      activeEngineId: "custom",
      activeRunDir: runDir,
      basePath,
      originalBasePath: basePath,
      canonicalProjectRoot: basePath,
      workerId: registerAutoWorker({ projectRootRealpath: basePath }),
    });
    const deps = makeMockDeps({
      isDbAvailable: () => true,
      taskExecutionBoundary: async () => {
        s.active = false;
        closeDatabase();
        return { action: "break", reason: "unit-hard-timeout" };
      },
    });

    await rawAutoLoop(ctx, makeMockPi(), s, deps);

    assert.match(
      notifications.join("\n"),
      /could not terminalize custom-engine dispatch/i,
    );
  } finally {
    closeDatabase();
    rmSync(basePath, { recursive: true, force: true });
  }
});

test("autoLoop verifies durable Task completion after an output limit halt", () =>
  checkDurableCloseout({ errorMessage: "[length-halt] Output limit reached." }));

test("autoLoop resumes canonical closeout when a transient provider error follows durable Task completion (#1907)", () =>
  checkDurableCloseout({ errorMessage: "Provider error: Codex usage_limit_reached: The usage limit has been reached" }));

test("autoLoop finishes durable Task completion without a fallback turn after a billing error", () =>
  checkDurableCloseout({ errorMessage: '429: {"code":"insufficient_quota"}' }));

test("autoLoop finishes durable Task completion when only the rendered provider error reports billing", () =>
  checkDurableCloseout({ content: [{ type: "text", text: 'Provider error: 429: {"code":"insufficient_quota"}' }] }));

async function checkDurableCloseout(error: { errorMessage: string } | { content: { type: "text"; text: string }[] }) {
  _resetPendingResolve();

  const originalCwd = process.cwd();
  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  ctx.ui.setWidget = () => {};
  ctx.sessionManager = { getSessionFile: () => "/tmp/session.json" };
  const pi = makeMockPi();
  const basePath = realpathSync(makeLoopTestBase("gsd-canonical-task-publish-"));
  approvedProject(basePath);
  execSync("git commit --allow-empty -m initial", { cwd: basePath, stdio: "ignore" });
  const slicePath = join(basePath, ".gsd", "milestones", "M001", "slices", "S01");
  mkdirSync(join(slicePath, "tasks"), { recursive: true });
  writeFileSync(join(slicePath, "S01-PLAN.md"), "# Slice Plan\n\n- [ ] **T01:** task one\n");
  writeFileSync(join(slicePath, "tasks", "T01-PLAN.md"), "# Task Plan\n");

  try {
    openDatabase(join(basePath, ".gsd", "gsd.db"));
    insertMilestone({ id: "M001", title: "Test Milestone", status: "active" });
    insertSlice({ id: "S01", milestoneId: "M001", title: "Test Slice", status: "active" });
    insertTask({
      id: "T01",
      milestoneId: "M001",
      sliceId: "S01",
      title: "Task One",
      status: "pending",
      planning: { verify: 'node -e "process.exit(0)"' },
    });
    const workerId = registerAutoWorker({ projectRootRealpath: basePath });
    const lease = claimMilestoneLease(workerId, "M001");
    assert.equal(lease.ok, true);
    if (!lease.ok) return;

    const s = makeLoopSession({
      basePath,
      originalBasePath: basePath,
      canonicalProjectRoot: basePath,
      workerId,
      milestoneLeaseToken: lease.token,
    });
    const deps = makeMockDeps({
      isDbAvailable: () => true,
      taskExecutionBoundary: runWithTaskExecutionAttempt,
      taskPublicationBoundary: publishVerifiedTaskExecution,
      runPostUnitVerification,
      postUnitPostVerification: async () => {
        deps.callLog.push("postUnitPostVerification");
        s.active = false;
        return "continue" as const;
      },
    });

    const loopPromise = autoLoop(ctx, pi, s, deps);
    await waitForMicrotasks(
      () => readLatestTaskAttempt({ milestoneId: "M001", sliceId: "S01", taskId: "T01" })?.state === "running",
      "canonical Task Attempt claim",
    );
    await stageTaskCompletion({
      invocation: {
        idempotencyKey: "test:auto-loop:stage:T01",
        sourceTransport: "internal",
        actorType: "agent",
        actorId: workerId,
      },
      basePath,
      task: { milestoneId: "M001", sliceId: "S01", taskId: "T01" },
      completion: {
        oneLiner: "Executor candidate completed",
        narrative: "Candidate result awaiting host verification.",
        verification: "Executor reported success.",
        deviations: "None.",
        knownIssues: "None.",
        keyFiles: ["src/task.ts"],
        keyDecisions: ["Publish only after host verification."],
        blockerDiscovered: false,
        verificationEvidence: [],
      },
    });
    assert.equal(getTask("M001", "S01", "T01")?.status, "in_progress");
    await waitForMicrotasks(() => pi.calls.length === 1, "unit dispatch");

    ctx.model = { provider: "first", id: "primary" };
    ctx.modelRegistry = { getAvailable: () => [ctx.model, { provider: "second", id: "backup" }] };
    writeFileSync(join(basePath, ".gsd", "PREFERENCES.md"), [
      "---", "models:", "  execution:", "    model: first/primary", "    fallbacks:", "      - second/backup", "---",
    ].join("\n"));
    const { clearGSDPreferencesCache } = await import("../preferences.js");
    clearGSDPreferencesCache();
    autoSession.reset();
    autoSession.active = true;
    autoSession.basePath = basePath;
    autoSession.originalBasePath = basePath;
    autoSession.currentUnit = {
      type: "execute-task",
      id: "M001/S01/T01",
      startedAt: Date.now(),
    };
    const { handleAgentEnd } = await import("../bootstrap/agent-end-recovery.js");
    process.chdir(basePath);
    try {
      await handleAgentEnd(pi, {
        willRetry: false,
        messages: [{
          role: "assistant",
          stopReason: "error",
          ...error,
        }],
      } as AgentEndEvent, ctx);
    } finally {
      process.chdir(originalCwd);
    }
    // Release a stranded dispatch on regression so the test need not wait for its watchdog.
    const pending = _hasPendingResolveForTest();
    if (pending) resolveAgentEnd(makeEvent());
    await loopPromise;
    assert.deepEqual(pi.setModelCalls, [], "host verification needs no fallback");
    assert.equal(pending, false, "the closing error must settle the dispatch");

    const attempt = readLatestTaskAttempt({ milestoneId: "M001", sliceId: "S01", taskId: "T01" });
    assert.equal(
      getTask("M001", "S01", "T01")?.status,
      "complete",
      `canonical Attempt after host verification: ${JSON.stringify(attempt)}`,
    );
    assert.ok(attempt);
    assert.equal(attempt.attemptNumber, 1);
    assert.equal(attempt.state, "settled");
    assert.equal(attempt.outcome, "succeeded");
    assert.equal(attempt.nextStage, "settled");
    assert.equal(pi.calls.length, 1, "the completed executor is not re-dispatched");
    assert.equal(deps.callLog.includes("pauseAuto"), false, "durable closeout bypasses provider pause");
    assert.equal(autoSession.active, true, "provider handling does not pause the active auto session");
    assert.equal(autoSession.paused, false, "provider handling leaves no stale paused state");
    assert.equal(getLatestForUnit("M001/S01/T01")?.status, "completed");
  } finally {
    process.chdir(originalCwd);
    autoSession.reset();
    try { closeDatabase(); } catch { /* noop */ }
    rmSync(basePath, { recursive: true, force: true });
  }
}

test("autoLoop resumes host verification for a settled succeeded Attempt without rerunning the executor", async () => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  ctx.ui.setWidget = () => {};
  ctx.sessionManager = { getSessionFile: () => "/tmp/session.json" };
  const pi = makeMockPi();
  const basePath = realpathSync(makeLoopTestBase("gsd-canonical-task-resume-verify-"));
  approvedProject(basePath);
  execSync("git commit --allow-empty -m initial", { cwd: basePath, stdio: "ignore" });
  const originalBasePath = realpathSync(makeLoopTestBase("gsd-canonical-task-resume-root-"));
  execSync("git commit --allow-empty -m initial", { cwd: originalBasePath, stdio: "ignore" });
  writeFileSync(join(originalBasePath, "preexisting-root-note.txt"), "must not become a restart leak\n");
  const slicePath = join(basePath, ".gsd", "milestones", "M001", "slices", "S01");
  mkdirSync(join(slicePath, "tasks"), { recursive: true });
  writeFileSync(join(slicePath, "S01-PLAN.md"), "# Slice Plan\n\n- [ ] **T01:** task one\n");
  writeFileSync(join(slicePath, "tasks", "T01-PLAN.md"), "# Task Plan\n");

  try {
    openDatabase(join(basePath, ".gsd", "gsd.db"));
    insertMilestone({ id: "M001", title: "Test Milestone", status: "active" });
    insertSlice({ id: "S01", milestoneId: "M001", title: "Test Slice", status: "active" });
    insertTask({
      id: "T01",
      milestoneId: "M001",
      sliceId: "S01",
      title: "Task One",
      status: "pending",
      planning: { verify: 'node -e "process.exit(0)"' },
    });
    const workerId = registerAutoWorker({ projectRootRealpath: basePath });
    const lease = claimMilestoneLease(workerId, "M001");
    assert.equal(lease.ok, true);
    if (!lease.ok) return;

    const seedDispatch = recordDispatchClaim({
      traceId: "seed-resume-verification",
      workerId,
      milestoneLeaseToken: lease.token,
      milestoneId: "M001",
      sliceId: "S01",
      taskId: "T01",
      unitType: "execute-task",
      unitId: "M001/S01/T01",
    });
    assert.equal(seedDispatch.ok, true);
    if (!seedDispatch.ok) return;
    const claimed = claimTaskAttempt({
      invocation: {
        idempotencyKey: "test:auto-loop:resume-verify:claim",
        sourceTransport: "internal",
        actorType: "test",
      },
      task: { milestoneId: "M001", sliceId: "S01", taskId: "T01" },
      workerId,
      milestoneLeaseToken: lease.token,
      coordinationDispatchId: seedDispatch.dispatchId,
    });
    await stageTaskCompletion({
      invocation: {
        idempotencyKey: "test:auto-loop:resume-verify:stage",
        sourceTransport: "internal",
        actorType: "agent",
        actorId: workerId,
      },
      basePath,
      task: { milestoneId: "M001", sliceId: "S01", taskId: "T01" },
      completion: {
        oneLiner: "Executor candidate completed before restart",
        narrative: "Candidate Result awaits restarted host verification.",
        verification: "Host verification has not run yet.",
        deviations: "None.",
        knownIssues: "None.",
        keyFiles: ["src/task.ts"],
        keyDecisions: ["Resume at verification without rerunning execution."],
        blockerDiscovered: false,
        verificationEvidence: [],
      },
    });
    markCanceled(seedDispatch.dispatchId, "simulated process exit after Attempt settlement");
    assert.equal(readLatestTaskAttempt({ milestoneId: "M001", sliceId: "S01", taskId: "T01" })?.nextStage, "verify");

    const s = makeLoopSession({
      basePath,
      originalBasePath,
      canonicalProjectRoot: basePath,
      workerId,
      milestoneLeaseToken: lease.token,
    });
    let verificationCalls = 0;
    let stopReason: string | undefined;
    const deps = makeMockDeps({
      isDbAvailable: () => true,
      taskExecutionBoundary: runWithTaskExecutionAttempt,
      taskPublicationBoundary: publishVerifiedTaskExecution,
      runPostUnitVerification: async (vctx, pauseAuto) => {
        verificationCalls += 1;
        return runPostUnitVerification(vctx, pauseAuto);
      },
      postUnitPostVerification: async () => {
        s.active = false;
        return "continue" as const;
      },
      stopAuto: async (_ctx, _pi, reason) => {
        stopReason = reason;
        s.active = false;
      },
    });

    await autoLoop(ctx, pi, s, deps);

    const attempt = readLatestTaskAttempt({ milestoneId: "M001", sliceId: "S01", taskId: "T01" });
    assert.equal(attempt?.attemptId, claimed.attemptId, "restart must not claim a successor Attempt");
    assert.equal(pi.calls.length, 0, "restart must not dispatch the executor again");
    assert.equal(verificationCalls, 1);
    assert.equal(attempt?.nextStage, "settled");
    assert.equal(getTask("M001", "S01", "T01")?.status, "complete");
    assert.equal(stopReason, undefined, "pre-existing root dirt must not be reported as a resumed-unit leak");
    assert.equal(getLatestForUnit("M001/S01/T01")?.status, "completed");
  } finally {
    try { closeDatabase(); } catch { /* noop */ }
    rmSync(basePath, { recursive: true, force: true });
    rmSync(originalBasePath, { recursive: true, force: true });
  }
});

test("autoLoop refreshes its milestone lease while an execute-task call is pending and clears the heartbeat on exit", async () => {
  _resetPendingResolve();
  mock.timers.enable({ apis: ["setInterval"] });

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  ctx.ui.setWidget = () => {};
  ctx.sessionManager = { getSessionFile: () => "/tmp/session.json" };
  const pi = makeMockPi();
  const basePath = realpathSync(makeLoopTestBase("gsd-task-lease-heartbeat-"));
  execSync("git commit --allow-empty -m initial", { cwd: basePath, stdio: "ignore" });
  const slicePath = join(basePath, ".gsd", "milestones", "M001", "slices", "S01");
  mkdirSync(join(slicePath, "tasks"), { recursive: true });
  writeFileSync(join(slicePath, "S01-PLAN.md"), "# Slice Plan\n\n- [ ] **T01:** task one\n");
  writeFileSync(join(slicePath, "tasks", "T01-PLAN.md"), "# Task Plan\n");

  try {
    openDatabase(join(basePath, ".gsd", "gsd.db"));
    insertMilestone({ id: "M001", title: "Test Milestone", status: "active" });
    insertSlice({ id: "S01", milestoneId: "M001", title: "Test Slice", status: "active" });
    insertTask({
      id: "T01",
      milestoneId: "M001",
      sliceId: "S01",
      title: "Task One",
      status: "pending",
      planning: { verify: 'node -e "process.exit(0)"' },
    });
    const workerId = registerAutoWorker({ projectRootRealpath: basePath });
    const lease = claimMilestoneLease(workerId, "M001");
    assert.equal(lease.ok, true);
    if (!lease.ok) return;

    const s = makeLoopSession({
      basePath,
      originalBasePath: basePath,
      canonicalProjectRoot: basePath,
      workerId,
      milestoneLeaseToken: lease.token,
    });
    const deps = makeMockDeps({
      isDbAvailable: () => true,
      taskExecutionBoundary: runWithTaskExecutionAttempt,
      taskPublicationBoundary: publishVerifiedTaskExecution,
      runPostUnitVerification,
      postUnitPostVerification: async () => {
        s.active = false;
        return "continue" as const;
      },
    });

    const loopPromise = autoLoop(ctx, pi, s, deps);
    await waitForMicrotasks(
      () => readLatestTaskAttempt({ milestoneId: "M001", sliceId: "S01", taskId: "T01" })?.state === "running",
      "canonical Task Attempt claim",
    );
    await waitForMicrotasks(() => pi.calls.length === 1, "unit dispatch");

    const expiredAt = "1970-01-01T00:00:00.000Z";
    _getAdapter()!.prepare(
      "UPDATE milestone_leases SET expires_at = :expires_at WHERE milestone_id = :milestone_id",
    ).run({ ":expires_at": expiredAt, ":milestone_id": "M001" });
    mock.timers.tick(milestoneLeaseTtlSeconds() * 500);

    const refreshedLease = getMilestoneLease("M001");
    assert.equal(refreshedLease?.worker_id, workerId);
    assert.equal(refreshedLease?.fencing_token, lease.token);
    assert.equal(refreshedLease?.status, "held");
    const leaseWasRefreshed = Date.parse(refreshedLease?.expires_at ?? "") > Date.now();
    if (!leaseWasRefreshed) {
      _getAdapter()!.prepare(
        "UPDATE milestone_leases SET expires_at = :expires_at WHERE milestone_id = :milestone_id",
      ).run({
        ":expires_at": new Date(Date.now() + milestoneLeaseTtlSeconds() * 1000).toISOString(),
        ":milestone_id": "M001",
      });
    }

    await stageTaskCompletion({
      invocation: {
        idempotencyKey: "test:auto-loop:heartbeat-stage:T01",
        sourceTransport: "internal",
        actorType: "agent",
        actorId: workerId,
      },
      basePath,
      task: { milestoneId: "M001", sliceId: "S01", taskId: "T01" },
      completion: {
        oneLiner: "Executor candidate completed",
        narrative: "Candidate result awaiting host verification.",
        verification: "Executor reported success.",
        deviations: "None.",
        knownIssues: "None.",
        keyFiles: ["src/task.ts"],
        keyDecisions: ["Keep the lease alive while execution is pending."],
        blockerDiscovered: false,
        verificationEvidence: [],
      },
    });

    resolveAgentEnd(makeEvent());
    await loopPromise;

    const attempt = readLatestTaskAttempt({ milestoneId: "M001", sliceId: "S01", taskId: "T01" });
    assert.equal(attempt?.state, "settled");
    assert.equal(attempt?.outcome, "succeeded");
    assert.equal(getLatestForUnit("M001/S01/T01")?.status, "completed");
    assert.equal(leaseWasRefreshed, true, "the in-flight heartbeat must renew the original lease");

    _getAdapter()!.prepare(
      "UPDATE milestone_leases SET expires_at = :expires_at WHERE milestone_id = :milestone_id",
    ).run({ ":expires_at": expiredAt, ":milestone_id": "M001" });
    mock.timers.tick(milestoneLeaseTtlSeconds() * 500);
    assert.equal(getMilestoneLease("M001")?.expires_at, expiredAt);
  } finally {
    mock.timers.reset();
    try { closeDatabase(); } catch { /* noop */ }
    rmSync(basePath, { recursive: true, force: true });
  }
});

test("autoLoop keeps the worker heartbeat and the milestone lease fresh during a long finalize", async (t) => {
  _resetPendingResolve();
  mock.timers.enable({ apis: ["setInterval"] });
  t.after(() => mock.timers.reset());

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  ctx.sessionManager = { getSessionFile: () => "/tmp/session.json" };
  const pi = makeMockPi();
  const s = makeLoopSession();
  openLoopDatabase(t, s);
  insertMilestone({ id: "M001", title: "Test Milestone", status: "active" });
  const workerId = registerAutoWorker({ projectRootRealpath: s.basePath });
  const lease = claimMilestoneLease(workerId, "M001");
  assert.equal(lease.ok, true);
  if (!lease.ok) return;
  s.workerId = workerId;
  s.milestoneLeaseToken = lease.token;
  enqueueSidecarItem({
    kind: "hook" as const,
    unitType: "hook/review",
    unitId: "M001/S01/T01",
    prompt: "review the code",
  }, null);

  const past = "1970-01-01T00:00:00.000Z";
  let duringFinalize: { heartbeatAt?: string; leaseExpiresAt?: string } = {};
  const deps = makeMockDeps({
    isDbAvailable: () => true,
    postUnitPostVerification: async () => {
      // The finalize step runs longer than the heartbeat interval.
      _getAdapter()!.prepare("UPDATE workers SET last_heartbeat_at = :past").run({ ":past": past });
      _getAdapter()!.prepare("UPDATE milestone_leases SET expires_at = :past").run({ ":past": past });
      mock.timers.tick(milestoneLeaseTtlSeconds() * 500);
      duringFinalize = {
        heartbeatAt: getAutoWorker(workerId)?.last_heartbeat_at,
        leaseExpiresAt: getMilestoneLease("M001")?.expires_at,
      };
      s.active = false;
      return "continue" as const;
    },
  });

  const loopPromise = autoLoop(ctx, pi, s, deps);
  for (let i = 0; !_hasPendingResolveForTest() && i < 100; i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  resolveAgentEnd(makeEvent());
  await loopPromise;

  assert.ok(
    Date.parse(duringFinalize.heartbeatAt ?? "") > Date.parse(past),
    `the heartbeat is renewed during finalize: ${duringFinalize.heartbeatAt}`,
  );
  assert.ok(
    Date.parse(duringFinalize.leaseExpiresAt ?? "") > Date.now(),
    `the lease is renewed during finalize: ${duringFinalize.leaseExpiresAt}`,
  );
});

test("autoLoop pauses when provider readiness cancels before dispatch", async (t) => {
  _resetPendingResolve();

  const notifications: Array<{ message: string; level?: string }> = [];
  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  ctx.ui.notify = (message: string, level?: string) => {
    notifications.push({ message, level });
  };
  ctx.model = { provider: "anthropic", id: "claude-opus-4-6" };
  ctx.modelRegistry = {
    getProviderAuthMode: () => "api-key",
    isProviderRequestReady: () => false,
  };

  const pi = makeMockPi();
  const s = makeLoopSession();
  openLoopDatabase(t, s);
  const deps = makeMockDeps({
    selectAndApplyModel: async () => ({
      routing: null,
      appliedModel: { provider: "anthropic", id: "claude-opus-4-6" },
    }),
  });

  await autoLoop(ctx, pi, s, deps);

  assert.equal(pi.calls.length, 0, "provider readiness cancellation must not dispatch a message");
  assert.ok(deps.callLog.includes("pauseAuto"), "provider readiness cancellation should pause auto-mode");
  assert.ok(!deps.callLog.includes("stopAuto"), "provider readiness cancellation should not hard-stop auto-mode");
  assert.ok(
    !deps.callLog.includes("postUnitPreVerification"),
    "post-unit verification must not run after pre-dispatch provider cancellation",
  );
  assert.ok(
    notifications.some(n => /Provider anthropic is not request-ready/.test(n.message)),
    "provider pause should notify with the readiness failure",
  );
});

test("autoLoop passes structured session-lock failure details to the handler", async () => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  const pi = makeMockPi();
  const s = makeLoopSession();
  let observedLockStatus: SessionLockStatus | undefined;

  const deps = makeMockDeps({
    validateSessionLock: () =>
      ({
        valid: false,
        failureReason: "compromised",
        expectedPid: process.pid,
      }) as SessionLockStatus,
    handleLostSessionLock: (_ctx, lockStatus) => {
      observedLockStatus = lockStatus;
      deps.callLog.push("handleLostSessionLock");
    },
  });

  await autoLoop(ctx, pi, s, deps);

  assert.deepEqual(observedLockStatus, {
    valid: false,
    failureReason: "compromised",
    expectedPid: process.pid,
  });
  assert.ok(
    !deps.callLog.includes("resolveDispatch"),
    "should stop before dispatch after lock validation fails",
  );
});

// The Lifecycle Kernel selects a queued sidecar row after the session-lock
// check (ADR-048). A process that lost the lock runs nothing, so the row stays
// queued for the process that holds the lock. #5308 was the in-memory queue:
// that queue died with the process, so it was popped and journaled first.
// Covers first-iteration and mid-session.
test("autoLoop leaves a queued sidecar row for the lock holder on session-lock loss (first iteration)", async (t) => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  const pi = makeMockPi();
  const s = makeLoopSession();
  openLoopDatabase(t, s);
  enqueueSidecarItem({
    kind: "hook" as const,
    unitType: "hook/review",
    unitId: "M001/S01/T01/review",
    prompt: "review the code",
  }, null);

  const journalEvents: string[] = [];
  const deps = makeMockDeps({
    validateSessionLock: () =>
      ({
        valid: false,
        failureReason: "compromised",
        expectedPid: process.pid,
      }) as SessionLockStatus,
    handleLostSessionLock: () => {
      deps.callLog.push("handleLostSessionLock");
    },
    emitJournalEvent: (entry) => {
      journalEvents.push(entry.eventType);
    },
  });

  await autoLoop(ctx, pi, s, deps);

  assert.equal(
    listQueuedSidecarItems().length,
    1,
    "the sidecar row stays queued when this process lost the session lock",
  );
  assert.ok(
    !journalEvents.includes("sidecar-dequeue"),
    "a process that lost the lock selects no sidecar row",
  );
  assert.ok(
    deps.callLog.includes("handleLostSessionLock"),
    "session lock handler must fire",
  );
  assert.ok(!deps.callLog.includes("deriveState"), "lock loss should stop before deriving state");
});

test("autoLoop leaves a queued sidecar row for the lock holder on session-lock loss (mid-session)", async (t) => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  const pi = makeMockPi();
  const s = makeLoopSession();
  openLoopDatabase(t, s);

  const journalEvents: string[] = [];
  let lockCheckCount = 0;
  const deps = makeMockDeps({
    // First iteration: lock valid; second iteration: lock invalidates.
    validateSessionLock: () => {
      lockCheckCount += 1;
      if (lockCheckCount === 1) {
        return { valid: true } as SessionLockStatus;
      }
      return {
        valid: false,
        failureReason: "compromised",
        expectedPid: process.pid,
      } as SessionLockStatus;
    },
    handleLostSessionLock: () => {
      deps.callLog.push("handleLostSessionLock");
    },
    emitJournalEvent: (entry) => {
      journalEvents.push(entry.eventType);
    },
    // Enqueue a sidecar item at the end of iteration 1, so iteration 2 begins
    // with a non-empty queue and an invalid lock.
    postUnitPostVerification: async () => {
      deps.callLog.push("postUnitPostVerification");
      enqueueSidecarItem({
        kind: "hook" as const,
        unitType: "run-uat",
        unitId: "M001/S01/T01/review",
        prompt: "review the code",
      }, null);
      return "continue" as const;
    },
  });

  const loopPromise = autoLoop(ctx, pi, s, deps);
  // Allow the loop to reach runUnit's await on iteration 1.
  await new Promise((r) => setTimeout(r, 50));
  resolveAgentEnd(makeEvent());
  await loopPromise;

  assert.ok(lockCheckCount >= 2, "lock validator must run on iteration 2");
  assert.equal(
    listQueuedSidecarItems().length,
    1,
    "the sidecar row stays queued on the lock-loss iteration",
  );
  assert.ok(
    !journalEvents.includes("sidecar-dequeue"),
    "a process that lost the lock selects no sidecar row",
  );
  assert.ok(
    deps.callLog.includes("handleLostSessionLock"),
    "lock-loss handler must still fire on iteration 2",
  );
});

test("autoLoop calls deriveState → resolveDispatch → runUnit in sequence", async (t) => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  ctx.sessionManager = { getSessionFile: () => "/tmp/session.json" };
  const pi = makeMockPi();

  const s = makeLoopSession();

  const deps = makeMockDeps({
    deriveState: async () => {
      deps.callLog.push("deriveState");
      return {
        phase: "executing",
        activeMilestone: { id: "M001", title: "Test", status: "active" },
        activeSlice: { id: "S01", title: "Slice 1" },
        activeTask: { id: "T01" },
        registry: [{ id: "M001", status: "active" }],
        blockers: [],
      } as any;
    },
    resolveDispatch: async () => {
      deps.callLog.push("resolveDispatch");
      return {
        action: "dispatch" as const,
        unitType: "execute-task",
        unitId: "M001/S01/T01",
        prompt: "do the thing",
      };
    },
    taskPublicationBoundary: async () => {
      deps.callLog.push("publishVerifiedTaskExecution");
    },
    postUnitPostVerification: async () => {
      deps.callLog.push("postUnitPostVerification");
      // Deactivate after first iteration to exit the loop
      s.active = false;
      return "continue" as const;
    },
  });

  // Run autoLoop — it will call runUnit internally which creates a promise.
  // We need to resolve the promise from outside via resolveAgentEnd.
  const loopPromise = autoLoop(ctx, pi, s, deps);

  // Give the loop time to reach runUnit's await
  await new Promise((r) => setTimeout(r, 50));

  // Resolve the first unit's agent_end
  resolveAgentEnd(makeEvent());

  await loopPromise;

  // Verify the sequence: deriveState → resolveDispatch → then finalize callbacks
  const deriveIdx = deps.callLog.indexOf("deriveState");
  const dispatchIdx = deps.callLog.indexOf("resolveDispatch");
  const preVerIdx = deps.callLog.indexOf("postUnitPreVerification");
  const verIdx = deps.callLog.indexOf("runPostUnitVerification");
  const publishIdx = deps.callLog.indexOf("publishVerifiedTaskExecution");
  const postVerIdx = deps.callLog.indexOf("postUnitPostVerification");

  assert.ok(deriveIdx >= 0, "deriveState should have been called");
  assert.ok(
    dispatchIdx > deriveIdx,
    "resolveDispatch should come after deriveState",
  );
  assert.ok(
    preVerIdx > dispatchIdx,
    "postUnitPreVerification should come after resolveDispatch",
  );
  assert.ok(
    verIdx > preVerIdx,
    "runPostUnitVerification should come after pre-verification",
  );
  assert.ok(
    publishIdx > verIdx,
    "verified Task publication should come after verification",
  );
  assert.ok(
    postVerIdx > publishIdx,
    "postUnitPostVerification should observe the published Task",
  );
});

test("autoLoop keeps current unit available through post-unit closeout", async () => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  ctx.sessionManager = { getSessionFile: () => "/tmp/session.json" };
  const pi = makeMockPi();
  const s = makeLoopSession();
  const observedUnits: Array<string | null> = [];

  const deps = makeMockDeps({
    postUnitPreVerification: async (postUnitCtx) => {
      deps.callLog.push("postUnitPreVerification");
      const unit = postUnitCtx.s.currentUnit;
      observedUnits.push(unit ? `${unit.type}:${unit.id}` : null);
      return "continue" as const;
    },
    postUnitPostVerification: async (postUnitCtx) => {
      deps.callLog.push("postUnitPostVerification");
      const unit = postUnitCtx.s.currentUnit;
      observedUnits.push(unit ? `${unit.type}:${unit.id}` : null);
      s.active = false;
      return "continue" as const;
    },
  });

  const loopPromise = autoLoop(ctx, pi, s, deps);
  await new Promise((r) => setTimeout(r, 50));
  resolveAgentEnd(makeEvent());
  await loopPromise;

  assert.deepEqual(
    observedUnits,
    ["execute-task:M001/S01/T01", "execute-task:M001/S01/T01"],
    "pre/post closeout hooks need currentUnit so they can commit and sync the unit that just finished",
  );
  assert.equal(s.currentUnit, null, "currentUnit should clear after closeout finishes");
});

test("autoLoop dev path dispatches orchestration.advance results without legacy resolveDispatch", async () => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  ctx.sessionManager = { getSessionFile: () => "/tmp/session.json" };
  ctx.modelRegistry = {
    getAvailable: () => [{ provider: "test", id: "hook-model" }],
    getProviderAuthMode: () => undefined,
    isProviderRequestReady: () => true,
  };
  const pi = makeMockPi();
  const stateSnapshot = {
    phase: "executing",
    activeMilestone: { id: "M002", title: "Advance Milestone", status: "active" },
    activeSlice: { id: "S03", title: "Slice 3" },
    activeTask: { id: "T05" },
    registry: [{ id: "M002", status: "active" }],
    blockers: [],
  } as any;
  let advanceCalls = 0;
  const finalizedUnits: string[] = [];
  const journalEvents: any[] = [];
  let s: any;
  s = makeLoopSession({
    currentMilestoneId: "M002",
    orchestration: {
      start: async () => ({ kind: "stopped" as const, reason: "unused" }),
      advance: async () => {
        advanceCalls++;
        s.pendingOrchestrationDispatch = {
          unitType: "execute-task",
          unitId: "M002/S03/T05",
          prompt: "advance prompt",
          pauseAfterUatDispatch: false,
          state: stateSnapshot,
          mid: "M002",
          midTitle: "Advance Milestone",
        };
        return {
          kind: "advanced" as const,
          unit: { unitType: "execute-task", unitId: "M002/S03/T05" },
          stateSnapshot,
          dispatchId: 1,
        };
      },
      settle: async () => {},
      completeActiveUnit: async (unit: { unitType: string; unitId: string }) => {
        finalizedUnits.push(`${unit.unitType}:${unit.unitId}`);
      },
      retryActiveUnit: async () => {},
      abandonActiveUnit: async () => {},
      resume: async () => ({ kind: "stopped" as const, reason: "unused" }),
      stop: async () => ({ kind: "stopped" as const, reason: "unused" }),
      getStatus: () => ({ phase: "running" as const, transitionCount: 1 }),
    },
  });

  const deps = makeMockDeps({
    resolveDispatch: async () => {
      deps.callLog.push("resolveDispatch");
      throw new Error("legacy resolveDispatch must not run when orchestration is wired");
    },
    runPreDispatchHooks: () => ({
      firedHooks: ["complete-slice-policies"],
      action: "proceed",
      prompt: "hooked prompt",
      model: "hook-model",
    }),
    emitJournalEvent: (entry: any) => {
      journalEvents.push(entry);
    },
    postUnitPostVerification: async () => {
      deps.callLog.push("postUnitPostVerification");
      s.active = false;
      return "continue" as const;
    },
  });

  const loopPromise = autoLoop(ctx, pi, s, deps);
  await waitForMicrotasks(() => pi.calls.length === 1, "orchestration advance dispatch");
  resolveAgentEnd(makeEvent());
  await loopPromise;

  assert.equal(advanceCalls, 1);
  assert.equal(
    deps.callLog.includes("resolveDispatch"),
    false,
    "orchestration.advance owns dev-path dispatch",
  );
  assert.equal(
    (pi.calls[0] as any[])[0].content,
    "hooked prompt",
    "runUnit should receive the dispatch prompt after pre-dispatch hooks",
  );
  assert.deepEqual(
    pi.setModelCalls.map((call: any[]) => call[0]),
    [
      { provider: "test", id: "hook-model" },
      { provider: "test", id: "hook-model" },
    ],
    "proceed hooks should apply model overrides before dispatch",
  );
  assert.deepEqual(finalizedUnits, ["execute-task:M002/S03/T05"]);
  assert.equal(s.pendingOrchestrationDispatch, null, "pending dispatch should be one-shot");
  assert.equal(
    journalEvents.filter((entry) => entry.eventType === "pre-dispatch-hook").length,
    1,
    "hook dispatch should emit one pre-dispatch-hook journal event",
  );
});

test("autoLoop pauses once when orchestration reports reconciliation drift error", async () => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  ctx.sessionManager = { getSessionFile: () => "/tmp/session.json" };
  const pi = makeMockPi();
  let advanceCalls = 0;
  const s = makeLoopSession({
    currentMilestoneId: "M002",
    orchestration: {
      start: async () => ({ kind: "stopped" as const, reason: "unused" }),
      advance: async () => {
        advanceCalls++;
        return {
          kind: "error" as const,
          reason: "Reconciliation drift: Reconciliation repair failed in pass 0",
        };
      },
      settle: async () => {},
      completeActiveUnit: async () => {},
      retryActiveUnit: async () => {},
      abandonActiveUnit: async () => {},
      resume: async () => ({ kind: "stopped" as const, reason: "unused" }),
      stop: async () => ({ kind: "stopped" as const, reason: "unused" }),
      getStatus: () => ({ phase: "error" as const, transitionCount: 1 }),
    },
  });

  const deps = makeMockDeps({
    resolveDispatch: async () => {
      deps.callLog.push("resolveDispatch");
      throw new Error("legacy resolveDispatch must not run after orchestration error");
    },
  });

  await autoLoop(ctx, pi, s, deps);

  assert.equal(advanceCalls, 1, "orchestration error must not be retried in the same loop");
  assert.ok(deps.callLog.includes("pauseAuto"), "orchestration error should pause auto-mode");
  assert.equal(
    deps.callLog.includes("resolveDispatch"),
    false,
    "orchestration error must not fall back to legacy dispatch",
  );
  assert.equal(s.pendingOrchestrationDispatch, null, "no orchestration dispatch should remain pending");
});

test("autoLoop retries next iteration when orchestration reports paused", async (t) => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  ctx.sessionManager = { getSessionFile: () => "/tmp/session.json" };
  const pi = makeMockPi();
  let advanceCalls = 0;
  const s = makeLoopSession({
    currentMilestoneId: "M002",
    orchestration: {
      start: async () => ({ kind: "stopped" as const, reason: "unused" }),
      advance: async () => {
        advanceCalls++;
        return advanceCalls === 1
          ? { kind: "paused" as const, reason: "provider transient; retry", failureKind: "provider" as const }
          : { kind: "stopped" as const, reason: "done retrying" };
      },
      settle: async () => {},
      completeActiveUnit: async () => {},
      retryActiveUnit: async () => {},
      abandonActiveUnit: async () => {},
      resume: async () => ({ kind: "stopped" as const, reason: "unused" }),
      stop: async () => ({ kind: "stopped" as const, reason: "unused" }),
      getStatus: () => ({ phase: "running" as const, transitionCount: advanceCalls }),
    },
  });
  openLoopDatabase(t, s);

  const journalEvents: Array<{ eventType: string; data?: any }> = [];
  const deps = makeMockDeps({
    resolveDispatch: async () => {
      deps.callLog.push("resolveDispatch");
      throw new Error("legacy resolveDispatch must not run after orchestration paused");
    },
    emitJournalEvent: (entry: any) => {
      journalEvents.push(entry);
    },
  });

  await autoLoop(ctx, pi, s, deps);

  assert.equal(advanceCalls, 2, "orchestration paused should retry on the next loop iteration");
  assert.equal(deps.callLog.includes("pauseAuto"), false, "orchestration paused should not pause auto-mode");
  assert.equal(
    deps.callLog.includes("resolveDispatch"),
    false,
    "orchestration paused must not fall back to legacy dispatch",
  );
  assert.equal(s.pendingOrchestrationDispatch, null, "no orchestration dispatch should remain pending");

  const pausedIterationEnd = journalEvents.find(
    (e) => e.eventType === "iteration-end" && e.data?.status === "paused",
  );
  assert.ok(pausedIterationEnd, "orchestration paused must emit iteration-end to close the iteration journal");
});

test("#1674: unknown orchestration outcomes hash the kind the loop read", async (t) => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  ctx.sessionManager = { getSessionFile: () => "/tmp/session.json" };
  const pi = makeMockPi();
  const unexpectedKinds = ["future-a", "future-b"];
  const payloads: string[] = [];
  let advanceCalls = 0;
  const s = makeLoopSession({
    currentMilestoneId: "M002",
    orchestration: {
      start: async () => ({ kind: "stopped" as const, reason: "unused" }),
      advance: async () => {
        const kind = unexpectedKinds[advanceCalls++];
        if (kind) return { kind } as any;
        return { kind: "stopped" as const, reason: "done" };
      },
      settle: async () => {},
      completeActiveUnit: async () => {},
      retryActiveUnit: async () => {},
      abandonActiveUnit: async () => {},
      resume: async () => ({ kind: "stopped" as const, reason: "unused" }),
      stop: async () => ({ kind: "stopped" as const, reason: "unused" }),
      getStatus: () => ({ phase: "running" as const, transitionCount: advanceCalls }),
    },
  });
  t.after(() => rmSync(s.basePath, { recursive: true, force: true }));

  const deps = makeMockDeps({
    adjudicateNonAdvancingOutcome: (_session, outcome) => {
      if (outcome.guardId === "orchestration-unknown-outcome") {
        payloads.push(outcome.inputPayload);
      }
      return null;
    },
  });

  await autoLoop(ctx, pi, s, deps);

  assert.deepEqual(payloads.map((payload) => JSON.parse(payload)), [
    { kind: "future-a" },
    { kind: "future-b" },
  ]);
  assert.notEqual(payloads[0], payloads[1]);
});

test("autoLoop consumes pending orchestration dispatch without advancing twice", async () => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  ctx.sessionManager = { getSessionFile: () => "/tmp/session.json" };
  const pi = makeMockPi();
  const stateSnapshot = {
    phase: "executing",
    activeMilestone: { id: "M004", title: "Milestone 4", status: "active" },
    activeSlice: { id: "S03", title: "Slice 3" },
    activeTask: { id: "T02" },
    registry: [{ id: "M004", status: "active" }],
    blockers: [],
  } as any;
  const s = makeLoopSession({
    currentMilestoneId: "M004",
    pendingOrchestrationDispatch: {
      unitType: "execute-task",
      unitId: "M004/S03/T02",
      prompt: "pending prompt",
      pauseAfterUatDispatch: false,
      state: stateSnapshot,
      mid: "M004",
      midTitle: "Milestone 4",
    },
    orchestration: {
      start: async () => ({ kind: "stopped" as const, reason: "unused" }),
      advance: async () => {
        throw new Error("advance must not run when a pending dispatch already exists");
      },
      settle: async () => {},
      completeActiveUnit: async () => {},
      retryActiveUnit: async () => {},
      abandonActiveUnit: async () => {},
      resume: async () => ({ kind: "stopped" as const, reason: "unused" }),
      stop: async () => ({ kind: "stopped" as const, reason: "unused" }),
      getStatus: () => ({ phase: "running" as const, transitionCount: 1 }),
    },
  });

  const deps = makeMockDeps({
    resolveDispatch: async () => {
      deps.callLog.push("resolveDispatch");
      throw new Error("legacy resolveDispatch must not run when orchestration is wired");
    },
    postUnitPostVerification: async () => {
      deps.callLog.push("postUnitPostVerification");
      s.active = false;
      return "continue" as const;
    },
  });

  const loopPromise = autoLoop(ctx, pi, s, deps);
  await waitForMicrotasks(() => pi.calls.length === 1, "pending orchestration dispatch");
  resolveAgentEnd(makeEvent());
  await loopPromise;

  assert.equal((pi.calls[0] as any[])[0].content, "pending prompt");
  assert.equal(s.pendingOrchestrationDispatch, null, "pending dispatch should be consumed");
});

test("autoLoop stops orchestrator complete state through completion surface", async () => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  ctx.sessionManager = { getSessionFile: () => "/tmp/session.json" };
  const pi = makeMockPi();
  const stateSnapshot = {
    phase: "complete",
    activeMilestone: null,
    lastCompletedMilestone: { id: "M005", title: "Priority Levels" },
    activeSlice: null,
    activeTask: null,
    registry: [{ id: "M005", title: "Priority Levels", status: "complete" }],
    blockers: [],
    recentDecisions: [],
    nextAction: "All milestones complete.",
  } as any;
  const stopCalls: Array<{ reason?: string; options?: unknown }> = [];
  const s = makeLoopSession({
    currentMilestoneId: "M005",
    orchestration: {
      start: async () => ({ kind: "stopped" as const, reason: "unused" }),
      advance: async () => ({
        kind: "stopped" as const,
        reason: "legacy text not used",
        stateSnapshot,
        terminalOutcome: {
          code: "all-complete" as const,
          displayReason: "All milestones complete",
          allMilestonesComplete: true as const,
        },
      }),
      settle: async () => {},
      completeActiveUnit: async () => {},
      retryActiveUnit: async () => {},
      abandonActiveUnit: async () => {},
      resume: async () => ({ kind: "stopped" as const, reason: "unused" }),
      stop: async () => ({ kind: "stopped" as const, reason: "unused" }),
      getStatus: () => ({ phase: "running" as const, transitionCount: 1 }),
    },
  });

  const deps = makeMockDeps({
    stopAuto: async (_ctx, _pi, reason, options) => {
      stopCalls.push({ reason, options });
      s.active = false;
    },
  });

  await autoLoop(ctx, pi, s, deps);

  assert.equal(stopCalls.length, 1);
  assert.equal(stopCalls[0]?.reason, "All milestones complete");
  assert.deepEqual((stopCalls[0]?.options as any)?.completionWidget, {
    milestoneId: "M005",
    milestoneTitle: "Priority Levels",
    allMilestonesComplete: true,
  });
  assert.equal((stopCalls[0]?.options as any)?.terminalOutcome?.code, "all-complete");
  assert.equal(
    deps.callLog.includes("resolveDispatch"),
    false,
    "orchestrator completion must not fall back to legacy dispatch or a generic stop",
  );
});

test("autoLoop releases orchestration active unit before artifact retry", async () => {
  _resetPendingResolve();
  mock.timers.enable({ apis: ["Date", "setTimeout"], now: 80_000 });

  try {
    const ctx = makeMockCtx();
    ctx.ui.setStatus = () => {};
    ctx.ui.notify = () => {};
    ctx.sessionManager = { getSessionFile: () => "/tmp/session.json" };
    const pi = makeMockPi();
    const stateSnapshot = {
      phase: "summarizing",
      activeMilestone: { id: "M005", title: "Milestone 5", status: "active" },
      activeSlice: { id: "S01", title: "Slice 1" },
      activeTask: null,
      registry: [{ id: "M005", status: "active" }],
      blockers: [],
    } as any;
    const retryUnits: string[] = [];
    let preVerificationCalls = 0;
    let s: any;
    s = makeLoopSession({
      currentMilestoneId: "M005",
      orchestration: {
        start: async () => ({ kind: "stopped" as const, reason: "unused" }),
        advance: async () => {
          s.pendingOrchestrationDispatch = {
            unitType: "complete-slice",
            unitId: "M005/S01",
            prompt: "complete slice prompt",
            pauseAfterUatDispatch: false,
            state: stateSnapshot,
            mid: "M005",
            midTitle: "Milestone 5",
          };
          return {
            kind: "advanced" as const,
            unit: { unitType: "complete-slice", unitId: "M005/S01" },
            stateSnapshot,
            dispatchId: 1,
          };
        },
        settle: async () => {},
        completeActiveUnit: async () => {},
        retryActiveUnit: async (unit: { unitType: string; unitId: string }) => {
          retryUnits.push(`${unit.unitType}:${unit.unitId}`);
        },
        abandonActiveUnit: async () => {},
        resume: async () => ({ kind: "stopped" as const, reason: "unused" }),
        stop: async () => ({ kind: "stopped" as const, reason: "unused" }),
        getStatus: () => ({ phase: "running" as const, transitionCount: 1 }),
      },
    });

    const deps = makeMockDeps({
      postUnitPreVerification: async () => {
        preVerificationCalls++;
        if (preVerificationCalls === 1) {
          s.pendingVerificationRetry = {
            unitId: "M005/S01",
            failureContext: "slice summary exists but did not satisfy the completion contract",
            attempt: 1,
          };
          return "retry" as const;
        }
        return "continue" as const;
      },
      postUnitPostVerification: async () => {
        if (preVerificationCalls >= 2) s.active = false;
        return "continue" as const;
      },
    });

    const loopPromise = autoLoop(ctx, pi, s, deps);
    await waitForMicrotasks(() => pi.calls.length === 1, "initial orchestration complete-slice dispatch");
    resolveAgentEnd(makeEvent());
    await drainMicrotasks(100);
    mock.timers.tick(30_000);
    await waitForMicrotasks(() => pi.calls.length === 2, "orchestration retry dispatch");
    resolveAgentEnd(makeEvent());
    await loopPromise;

    assert.deepEqual(retryUnits, ["complete-slice:M005/S01"]);
    const retryPrompt = (pi.calls[1] as any[])[0].content;
    assert.match(retryPrompt, /VERIFICATION FAILED/);
    assert.match(retryPrompt, /complete slice prompt/);
  } finally {
    mock.timers.reset();
  }
});

test("autoLoop journals post-unit finalize stop after completed unit", async () => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  ctx.sessionManager = { getSessionFile: () => "/tmp/session.json" };
  const pi = makeMockPi();
  const s = makeLoopSession();
  const journalEvents: Array<{ eventType: string; data?: any }> = [];

  const deps = makeMockDeps({
    postUnitPreVerification: async () => {
      deps.callLog.push("postUnitPreVerification");
      s.lastGitActionFailure = "commit failed";
      return "dispatched" as const;
    },
    emitJournalEvent: (entry: any) => {
      journalEvents.push(entry);
    },
  });

  const loopPromise = autoLoop(ctx, pi, s, deps);
  await new Promise((r) => setTimeout(r, 50));
  resolveAgentEnd(makeEvent());
  await loopPromise;

  assert.ok(
    deps.callLog.includes("postUnitPreVerification"),
    "completed units must enter post-unit pre-verification before stopping",
  );
  assert.ok(
    !deps.callLog.includes("runPostUnitVerification"),
    "git-closeout stop should not run later verification phases",
  );

  const unitEndIndex = journalEvents.findIndex((e) => e.eventType === "unit-end");
  const finalizeStartIndex = journalEvents.findIndex((e) => e.eventType === "post-unit-finalize-start");
  const finalizeEndIndex = journalEvents.findIndex((e) => e.eventType === "post-unit-finalize-end");
  const iterationEndIndex = journalEvents.findIndex((e) => e.eventType === "iteration-end");

  assert.ok(unitEndIndex >= 0, "unit-end should be journaled after agent completion");
  assert.ok(finalizeStartIndex > unitEndIndex, "post-unit finalize must start after unit-end");
  assert.ok(finalizeEndIndex > finalizeStartIndex, "post-unit finalize must journal its stop result");
  assert.ok(iterationEndIndex > finalizeEndIndex, "iteration-end must be emitted even when finalize stops");

  assert.deepEqual(journalEvents[finalizeEndIndex]!.data, {
    iteration: 1,
    unitType: "execute-task",
    unitId: "M001/S01/T01",
    status: "stopped",
    action: "break",
    reason: "git-closeout-failure",
  });
  assert.deepEqual(journalEvents[iterationEndIndex]!.data, {
    iteration: 1,
    status: "stopped",
    reason: "git-closeout-failure",
    unitType: "execute-task",
    unitId: "M001/S01/T01",
    failureClass: "git",
  });
});

test("autoLoop journals iteration-end when unit phase breaks after cancelled unit", async () => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  ctx.sessionManager = { getSessionFile: () => "/tmp/session.json" };
  const pi = makeMockPi();
  const s = makeLoopSession();
  const journalEvents: Array<{ eventType: string; data?: any }> = [];

  const deps = makeMockDeps({
    emitJournalEvent: (entry: any) => {
      journalEvents.push(entry);
    },
  });

  const loopPromise = autoLoop(ctx, pi, s, deps);
  await new Promise((r) => setTimeout(r, 50));
  resolveAgentEndCancelled();
  await loopPromise;

  const unitEndIndex = journalEvents.findIndex(
    (e) => e.eventType === "unit-end" && e.data?.status === "cancelled",
  );
  const iterationEndIndex = journalEvents.findIndex((e) => e.eventType === "iteration-end");

  assert.ok(unitEndIndex >= 0, "cancelled unit should still emit unit-end");
  assert.ok(iterationEndIndex > unitEndIndex, "unit-phase break must close the iteration after unit-end");
  assert.deepEqual(journalEvents[iterationEndIndex]!.data, {
    iteration: 1,
    status: "stopped",
    reason: "unit-aborted",
    unitType: "execute-task",
    unitId: "M001/S01/T01",
    failureClass: "execution",
  });
});

test("autoLoop journals iteration-end when dispatch skips the current unit", async (t) => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  const pi = makeMockPi();
  const s = makeLoopSession();
  openLoopDatabase(t, s);
  const journalEvents: Array<{ eventType: string; data?: any }> = [];

  const deps = makeMockDeps({
    resolveDispatch: async () => {
      s.active = false;
      return { action: "skip" } as any;
    },
    emitJournalEvent: (entry: any) => {
      journalEvents.push(entry);
    },
  });

  await autoLoop(ctx, pi, s, deps);

  const iterationStartIndex = journalEvents.findIndex((e) => e.eventType === "iteration-start");
  const iterationEndIndex = journalEvents.findIndex((e) => e.eventType === "iteration-end");

  assert.ok(iterationStartIndex >= 0, "skipped dispatch should still open an iteration");
  assert.ok(iterationEndIndex > iterationStartIndex, "skipped dispatch must close the active iteration");
  assert.deepEqual(journalEvents[iterationEndIndex]!.data, {
    iteration: 1,
    skipped: true,
  });
  assert.equal(pi.calls.length, 0, "dispatch skip must not send a unit prompt");
});

test("crash lock records session file from AFTER newSession, not before (#1710)", async (t) => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};

  // Simulate newSession changing the session file path.
  // newSession() in runUnit changes the underlying session, so getSessionFile
  // returns a different path after newSession completes.
  let currentSessionFile = "/tmp/old-session.json";
  ctx.sessionManager = {
    getSessionFile: () => currentSessionFile,
  };
  const pi = makeMockPi();

  const s = makeLoopSession({
    cmdCtx: {
      newSession: () => {
        // When newSession completes, the session file changes
        currentSessionFile = "/tmp/new-session-after-newSession.json";
        return Promise.resolve({ cancelled: false });
      },
      getContextUsage: () => ({ percent: 10, tokens: 1000, limit: 10000 }),
    },
  });

  // Track all writeLock calls with their sessionFile argument
  const writeLockCalls: { sessionFile: string | undefined }[] = [];
  const updateSessionLockCalls: { sessionFile: string | undefined }[] = [];

  const deps = makeMockDeps({
    deriveState: async () => {
      deps.callLog.push("deriveState");
      return {
        phase: "executing",
        activeMilestone: { id: "M001", title: "Test", status: "active" },
        activeSlice: { id: "S01", title: "Slice 1" },
        activeTask: { id: "T01" },
        registry: [{ id: "M001", status: "active" }],
        blockers: [],
      } as any;
    },
    resolveDispatch: async () => {
      deps.callLog.push("resolveDispatch");
      return {
        action: "dispatch" as const,
        unitType: "execute-task",
        unitId: "M001/S01/T01",
        prompt: "do the thing",
      };
    },
    writeLock: (_base: string, _ut: string, _uid: string, sessionFile?: string) => {
      writeLockCalls.push({ sessionFile });
    },
    updateSessionLock: (_base: string, _ut: string, _uid: string, sessionFile?: string) => {
      updateSessionLockCalls.push({ sessionFile });
    },
    getSessionFile: (ctxArg: any) => {
      return ctxArg.sessionManager?.getSessionFile() ?? "";
    },
    postUnitPostVerification: async () => {
      deps.callLog.push("postUnitPostVerification");
      // Deactivate after first iteration to exit the loop
      s.active = false;
      return "continue" as const;
    },
  });

  const loopPromise = autoLoop(ctx, pi, s, deps);

  // Give the loop time to reach runUnit's await
  await new Promise((r) => setTimeout(r, 50));

  // Resolve the unit's agent_end
  resolveAgentEnd(makeEvent());

  await loopPromise;

  // The preliminary lock (before runUnit) should have NO session file
  assert.ok(
    writeLockCalls.length >= 2,
    `expected at least 2 writeLock calls, got ${writeLockCalls.length}`,
  );
  assert.strictEqual(
    writeLockCalls[0].sessionFile,
    undefined,
    "preliminary lock before runUnit should have no session file",
  );

  // The post-runUnit lock should have the NEW session file path
  assert.strictEqual(
    writeLockCalls[1].sessionFile,
    "/tmp/new-session-after-newSession.json",
    "post-runUnit lock should record the session file created by newSession",
  );

  // updateSessionLock should also have the new session file
  assert.ok(
    updateSessionLockCalls.length >= 1,
    "updateSessionLock should have been called at least once",
  );
  assert.strictEqual(
    updateSessionLockCalls[0].sessionFile,
    "/tmp/new-session-after-newSession.json",
    "updateSessionLock should record the session file created by newSession",
  );
});

test("autoLoop handles verification retry by continuing loop", async (t) => {
  _resetPendingResolve();
  mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });

  try {
    const ctx = makeMockCtx();
    ctx.ui.setStatus = () => {};
    ctx.sessionManager = { getSessionFile: () => "/tmp/session.json" };
    const pi = makeMockPi();

    let verifyCallCount = 0;
    let deriveCallCount = 0;
    const s = makeLoopSession();

    // Pre-queued verification actions: each entry provides a side-effect + return value
    type VerifyAction = { sideEffect?: () => void; response: "retry" | "continue" };
    const verificationActions: VerifyAction[] = [
      {
        sideEffect: () => {
          // Simulate retry — set pendingVerificationRetry on session
          s.pendingVerificationRetry = {
            unitId: "M001/S01/T01",
            failureContext: "test failed: expected X got Y",
            attempt: 1,
          };
        },
        response: "retry",
      },
      { response: "continue" },
    ];

    const deps = makeMockDeps({
      deriveState: async () => {
        deriveCallCount++;
        deps.callLog.push("deriveState");
        return {
          phase: "executing",
          activeMilestone: { id: "M001", title: "Test", status: "active" },
          activeSlice: { id: "S01", title: "Slice 1" },
          activeTask: { id: "T01" },
          registry: [{ id: "M001", status: "active" }],
          blockers: [],
        } as any;
      },
      runPostUnitVerification: async () => {
        const action = verificationActions[verifyCallCount] ?? { response: "continue" as const };
        verifyCallCount++;
        deps.callLog.push("runPostUnitVerification");
        action.sideEffect?.();
        return action.response;
      },
      postUnitPostVerification: async () => {
        deps.callLog.push("postUnitPostVerification");
        // After the retry cycle completes, deactivate.
        if (verifyCallCount >= 2) s.active = false;
        return "continue" as const;
      },
    });

    const loopPromise = autoLoop(ctx, pi, s, deps);

    // First iteration: runUnit → verification returns "retry" → loop continues
    await waitForMicrotasks(() => pi.calls.length === 1, "first dispatch");
    resolveAgentEnd(makeEvent()); // resolve first unit

    await drainMicrotasks(100);
    mock.timers.tick(30_000);
    await waitForMicrotasks(() => pi.calls.length === 2, "retry dispatch");
    resolveAgentEnd(makeEvent()); // resolve retry unit

    await loopPromise;

    // The retry cycle still completes and may re-derive after the pinned retry
    // finishes, but it must not skip the failed unit's verification pass.
    const deriveCount = deps.callLog.filter((c) => c === "deriveState").length;
    assert.ok(deriveCount >= 1, `deriveState should be called at least once (got ${deriveCount})`);

    // Verify verification was called twice
    assert.equal(
      verifyCallCount,
      2,
      "verification should have been called twice (once retry, once pass)",
    );
  } finally {
    mock.timers.reset();
  }
});

test("autoLoop leaves finalize-retry liveness to orchestration closeout", async (t) => {
  _resetPendingResolve();
  mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
  t.after(() => mock.timers.reset());

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  ctx.ui.notify = () => {};
  ctx.sessionManager = { getSessionFile: () => "/tmp/session.json" };
  const pi = makeMockPi();
  const unit = { unitType: "execute-task", unitId: "M001/S01/T01" };
  const loopLivenessGuards: string[] = [];
  let advanceCalls = 0;
  let retryCloseouts = 0;
  const s = makeLoopSession({ currentMilestoneId: "M001" });
  s.orchestration = {
    start: async () => ({ kind: "stopped" as const, reason: "unused" }),
    advance: async () => {
      advanceCalls++;
      if (advanceCalls === 1) {
        return {
          kind: "advanced" as const,
          unit,
          stateSnapshot: await makeMockDeps().deriveState(s.basePath),
          dispatchId: 1,
        };
      }
      s.active = false;
      return { kind: "stopped" as const, reason: "retry observed" };
    },
    settle: async () => {},
    completeActiveUnit: async () => {},
    retryActiveUnit: async () => { retryCloseouts++; },
    abandonActiveUnit: async () => {},
    resume: async () => ({ kind: "stopped" as const, reason: "unused" }),
    stop: async (reason: string) => ({ kind: "stopped" as const, reason }),
    getStatus: () => ({ phase: "running" as const, transitionCount: advanceCalls }),
  } satisfies AutoOrchestrationModule;
  openLoopDatabase(t, s);

  const deps = makeMockDeps({
    runPostUnitVerification: async () => {
      s.pendingVerificationRetry = {
        unitId: unit.unitId,
        failureContext: "canonical validation needs fresh objective evidence",
        attempt: 1,
      };
      return "retry" as const;
    },
    adjudicateNonAdvancingOutcome: (_session, input) => {
      loopLivenessGuards.push(input.guardId);
      return null;
    },
  });

  const loopPromise = autoLoop(ctx, pi, s, deps);
  await waitForMicrotasks(() => pi.calls.length === 1, "finalize retry dispatch");
  resolveAgentEnd(makeEvent());
  await drainMicrotasks(100);
  mock.timers.tick(30_000);
  await loopPromise;

  assert.equal(retryCloseouts, 1, "the retry must close through orchestration once");
  assert.deepEqual(
    loopLivenessGuards.filter((guardId) => guardId === "finalize-retry"),
    [],
    "orchestration owns finalize-retry liveness and the loop must not record it again",
  );
});

test("autoLoop pauses a machine-terminal verification abort with a terminal notification (#1971)", async () => {
  _resetPendingResolve();
  mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
  try {
    const ctx = makeMockCtx();
    ctx.ui.setStatus = () => {};
    ctx.sessionManager = { getSessionFile: () => "/tmp/session.json" };
    const pi = makeMockPi();
    const s = makeLoopSession();
    const pauseMessages: string[] = [];
    let postVerificationCalls = 0;
    let publicationCalls = 0;

    const deps = makeMockDeps({
      runPostUnitVerification: async () => {
        s.lastTaskRecoveryAbortId = "recovery-action-1";
        return "abort" as const;
      },
      pauseAuto: async (
        _ctx?: unknown,
        _pi?: unknown,
        _blockerKind?: unknown,
        errorContext?: { message?: string },
      ) => {
        // Production pauseAuto notifies the errorContext message itself.
        pauseMessages.push(errorContext?.message ?? "");
      },
      postUnitPostVerification: async () => {
        postVerificationCalls++;
        s.active = false;
        return "continue" as const;
      },
      taskPublicationBoundary: async () => { publicationCalls++; },
    });

    const loopPromise = autoLoop(ctx, pi, s, deps);
    await waitForMicrotasks(() => pi.calls.length === 1, "verification-abort dispatch");
    resolveAgentEnd(makeEvent());
    await drainMicrotasks(100);
    mock.timers.tick(30_000);
    await loopPromise;

    // The loop must never silent-idle after a terminal abort (#1971): auto-mode
    // pauses with a message carrying the recoveryActionId so the operator sees
    // the /gsd recover instruction and /gsd auto can resume afterwards.
    assert.equal(pauseMessages.length, 1, "verification abort must pause auto-mode");
    assert.ok(
      pauseMessages[0]?.includes("/gsd recover recovery-action-1"),
      `expected the pause message to name the recovery action, got: ${JSON.stringify(pauseMessages)}`,
    );
    assert.equal(postVerificationCalls, 0);
    assert.equal(publicationCalls, 0);
  } finally {
    mock.timers.reset();
  }
});

test("autoLoop stops an evidence-xref block before host verification or publication", async (t) => {
  _resetPendingResolve();
  mock.timers.enable({ apis: ["Date", "setTimeout"], now: 10_000 });
  t.after(() => mock.timers.reset());
  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  ctx.sessionManager = { getSessionFile: () => "/tmp/session.json" };
  const pi = makeMockPi();
  const s = makeLoopSession();
  let verificationCalls = 0;
  let publicationCalls = 0;

  const deps = makeMockDeps({
    postUnitPreVerification: async () => "evidence-xref-blocked" as const,
    runPostUnitVerification: async () => {
      verificationCalls++;
      return "continue" as const;
    },
    taskPublicationBoundary: async () => { publicationCalls++; },
  });

  const loopPromise = autoLoop(ctx, pi, s, deps);
  await waitForMicrotasks(() => pi.calls.length === 1, "evidence-xref dispatch");
  resolveAgentEnd(makeEvent());
  await drainMicrotasks(100);
  mock.timers.tick(30_000);
  await loopPromise;

  assert.equal(verificationCalls, 0);
  assert.equal(publicationCalls, 0);
});

test("autoLoop pauses a predecessor task-recovery abort before any agent turn", async () => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  const notifications: string[] = [];
  ctx.ui.notify = (message: string) => notifications.push(message);
  const pi = makeMockPi();
  const s = makeLoopSession();
  let pauseReason: string | undefined;
  let terminalAbortReads = 0;
  const abortReason =
    "task-recovery-abort (recoveryActionId: recovery-action-1; resume with /gsd recover recovery-action-1 or gsd_task_recovery_resume)";

  const deps = makeMockDeps({
    taskExecutionBoundary: async (input, run, cutoverDeps) =>
      runWithTaskExecutionAttempt({
        ...input,
        dispatchId: 41,
        workerId: "worker-1",
        milestoneLeaseToken: 7,
      }, run, {
        ...cutoverDeps,
        readLatestTaskAttempt() {
          return {
            attemptId: "attempt-1",
            resultId: "result-1",
            attemptNumber: 1,
            state: "settled",
            outcome: "succeeded",
            nextStage: "route",
            coordinationDispatchId: 40,
            workerId: "worker-1",
            milestoneLeaseToken: 7,
          };
        },
        readTerminalTaskRecoveryAbort() {
          terminalAbortReads += 1;
          return { recoveryActionId: "recovery-action-1" };
        },
        readTaskRecoveryRoute() {
          throw new Error("all-attempt terminal abort guard must run before the latest-route fallback");
        },
      }),
    pauseAuto: async (_ctx, _pi, _blockerKind, errorContext) => {
      pauseReason = errorContext?.message;
      s.active = false;
    },
  });

  await autoLoop(ctx, pi, s, deps);

  assert.equal(pi.calls.length, 0, "the predecessor abort must stop before an agent turn");
  assert.equal(terminalAbortReads, 1, "the durable predecessor abort must be read exactly once");
  assert.equal(pauseReason, abortReason);
  assert.match(notifications.join("\n"), /recoveryActionId: recovery-action-1/);
  assert.match(notifications.join("\n"), /gsd_task_recovery_resume/);
});

test("autoLoop pauses once with the reason on an attempt.route conflict (#3316)", async () => {
  _resetPendingResolve();
  const attemptId = "0a500b1c-0000-4000-8000-00000000000a";

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  const notifications: string[] = [];
  ctx.ui.notify = (message: string) => notifications.push(message);
  const pi = makeMockPi();
  const s = makeLoopSession();
  const pauses: Array<{ kind: string; message: string | undefined; action: string }> = [];
  let dispatches = 0;

  const deps = makeMockDeps({
    taskExecutionBoundary: async (input, run, cutoverDeps) => {
      dispatches += 1;
      if (dispatches > 1) s.active = false;
      return runWithTaskExecutionAttempt({
        ...input,
        dispatchId: 41,
        workerId: "worker-1",
        milestoneLeaseToken: 7,
      }, run, {
        ...cutoverDeps,
        readLatestTaskAttempt: () => ({
          attemptId,
          resultId: "0b429c1d-0000-4000-8000-00000000000b",
          attemptNumber: 1,
          state: "settled",
          outcome: "failed",
          nextStage: "route",
          coordinationDispatchId: 40,
          workerId: "worker-1",
          milestoneLeaseToken: 7,
        }),
        readTerminalTaskRecoveryAbort: () => null,
        readTaskRecoveryRoute: () => null,
        routeTaskFailure() {
          throw new GSDError(GSD_IDEMPOTENCY_CONFLICT, "domain operation idempotency conflict");
        },
      });
    },
    // The real pauseAuto shows the message of its error context to the user.
    pauseAuto: async (pauseCtx, _pi, kind, errorContext, options) => {
      const { action } = classifyFailure({ error: options?.pauseReason ?? errorContext?.message });
      pauses.push({ kind, message: errorContext?.message, action });
      pauseCtx?.ui.notify(`Auto-mode paused: ${errorContext?.message}`, "info");
      s.active = false;
    },
  });

  await autoLoop(ctx, pi, s, deps);

  assert.equal(dispatches, 1, "a conflict must not dispatch the Task again");
  assert.equal(pi.calls.length, 0, "a conflict must stop before an agent turn");
  assert.equal(pauses.length, 1);
  assert.equal(pauses[0]?.kind, "machine_fixable");
  assert.equal(pauses[0]?.action, "escalate", "digits in the ids must not make the conflict retryable");
  assert.ok(pauses[0]?.message?.includes(`Task recovery stopped for Attempt ${attemptId}`));
  assert.equal(
    notifications.filter((message) => message.includes(`Task recovery stopped for Attempt ${attemptId}`)).length,
    1,
    "the user must see the reason exactly once",
  );
});

test("autoLoop handles dispatch stop action", async (t) => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  const pi = makeMockPi();
  const s = makeLoopSession();

  const deps = makeMockDeps({
    resolveDispatch: async () => {
      deps.callLog.push("resolveDispatch");
      return {
        action: "stop" as const,
        reason: "test-stop-reason",
        level: "info" as const,
      };
    },
  });

  await autoLoop(ctx, pi, s, deps);

  assert.ok(
    deps.callLog.includes("resolveDispatch"),
    "should have called resolveDispatch",
  );
  assert.ok(
    deps.callLog.includes("stopAuto"),
    "should have stopped on dispatch stop action",
  );
});

// #2474: error-level dispatch stop should still hard-stop
test("autoLoop hard-stops for error-level dispatch stop", async (t) => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  const pi = makeMockPi();
  const s = makeLoopSession();

  const deps = makeMockDeps({
    resolveDispatch: async () => {
      deps.callLog.push("resolveDispatch");
      return {
        action: "stop" as const,
        reason: "Cannot complete milestone: missing SUMMARY files.",
        level: "error" as const,
      };
    },
  });

  await autoLoop(ctx, pi, s, deps);

  assert.ok(
    deps.callLog.includes("stopAuto"),
    "error-level stop should call stopAuto (hard stop)",
  );
  assert.ok(
    !deps.callLog.includes("pauseAuto"),
    "error-level stop should NOT call pauseAuto",
  );
});

test("autoLoop handles dispatch skip action by continuing", async (t) => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  const pi = makeMockPi();
  const s = makeLoopSession();
  openLoopDatabase(t, s);
  const journalEvents: Array<{ eventType: string; data?: any }> = [];

  let dispatchCallCount = 0;
  // Pre-queued dispatch responses: first call returns "skip", second returns "stop"
  const dispatchResponses = [
    { action: "skip" as const, reason: "already-active" as const },
    { action: "stop" as const, reason: "done", level: "info" as const },
  ];
  const deps = makeMockDeps({
    resolveDispatch: async () => {
      const response = dispatchResponses[dispatchCallCount] ?? dispatchResponses[dispatchResponses.length - 1];
      dispatchCallCount++;
      deps.callLog.push("resolveDispatch");
      return response;
    },
    emitJournalEvent: (entry: any) => {
      journalEvents.push(entry);
      deps.callLog.push(`journal:${entry.eventType}`);
    },
  });

  await autoLoop(ctx, pi, s, deps);

  // Should have called resolveDispatch twice (skip → re-derive → stop)
  const dispatchCalls = deps.callLog.filter((c) => c === "resolveDispatch");
  assert.equal(
    dispatchCalls.length,
    2,
    "resolveDispatch should be called twice (skip then stop)",
  );
  const deriveCalls = deps.callLog.filter((c) => c === "deriveState");
  assert.ok(
    deriveCalls.length >= 2,
    "deriveState should be called at least twice (one per iteration)",
  );
  assert.ok(
    !deps.callLog.includes("pauseAuto"),
    "single already-active skip should not pause auto-mode",
  );
  const skippedIterationEnd = journalEvents.find((e) => e.eventType === "iteration-end");
  assert.deepEqual(
    skippedIterationEnd?.data,
    { iteration: 1, skipped: true },
    "dispatch skip must close the skipped iteration before re-deriving state",
  );
  assert.ok(
    deps.callLog.indexOf("journal:iteration-end") < deps.callLog.lastIndexOf("deriveState"),
    "dispatch skip must journal iteration-end before the next deriveState",
  );
});

test("ADR-047: repeated orchestration skips trip the persisted backstop at the loop boundary", async (t) => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  const pi = makeMockPi();
  const s = makeLoopSession();
  mkdirSync(join(s.basePath, ".gsd"), { recursive: true });
  openDatabase(join(s.basePath, ".gsd", "gsd.db"));
  t.after(() => {
    try { closeDatabase(); } catch { /* noop */ }
    rmSync(s.basePath, { recursive: true, force: true });
  });

  const deps = makeMockDeps({
    adjudicateNonAdvancingOutcome: undefined,
    resolveDispatch: async () => {
      deps.callLog.push("resolveDispatch");
      return { action: "skip" as const, reason: "gate-marker-drift" as const };
    },
  });

  await autoLoop(ctx, pi, s, deps);

  const dispatchCalls = deps.callLog.filter((c) => c === "resolveDispatch");
  assert.equal(dispatchCalls.length, 2, "the second identical skip must trip the backstop");
  assert.equal(deps.callLog.includes("pauseAuto"), false);
  assert.equal(deps.callLog.includes("stopAuto"), true, "a tripped skip must stop through the blocked path");
  const wedgeResult = getOpenWedge(realpathSync(s.basePath));
  assert.equal(wedgeResult.ok, true);
  assert.ok(wedgeResult.ok && wedgeResult.wedge, "the skip wedge must be persisted");
});

test("#1672: dev runGuards preserves semantic ids and capture inputs through adjudication", async (t) => {
  const adjudicated: Array<{ guardId: string; inputPayload: string }> = [];

  for (const text of ["stop after first failure", "stop after second failure"]) {
    _resetPendingResolve();
    const ctx = makeMockCtx();
    ctx.ui.setStatus = () => {};
    const pi = makeMockPi();
    const s = makeLoopSession();
    openLoopDatabase(t, s);
    const captureId = appendCapture(s.basePath, text);
    markCaptureResolved(s.basePath, captureId, "stop", "halt", text, "M001");
    const deps = makeMockDeps({
      adjudicateNonAdvancingOutcome: (_session, input) => {
        adjudicated.push({ guardId: input.guardId, inputPayload: input.inputPayload });
        return null;
      },
    });

    await autoLoop(ctx, pi, s, deps);
    closeDatabase();
  }

  assert.deepEqual(adjudicated.map((entry) => entry.guardId), ["user-stop", "user-stop"]);
  assert.notEqual(
    adjudicated[0]!.inputPayload,
    adjudicated[1]!.inputPayload,
    "distinct stop captures must hash distinct guard inputs",
  );
  assert.equal(JSON.parse(adjudicated[0]!.inputPayload)[0].text, "stop after first failure");
  assert.equal(JSON.parse(adjudicated[1]!.inputPayload)[0].text, "stop after second failure");
});

test("ADR-047: pre-dispatch hook skips feed the loop-boundary ledger", async (t) => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  const pi = makeMockPi();
  const s = makeLoopSession();
  const stateSnapshot = await makeMockDeps().deriveState(s.basePath);
  s.orchestration = {
    start: async () => ({ kind: "started" as const }),
    advance: async () => ({
      kind: "advanced" as const,
      unit: { unitType: "execute-task", unitId: "M001/S01/T01" },
      stateSnapshot,
      dispatchId: 1,
    }),
    settle: async () => {},
    completeActiveUnit: async () => {},
    retryActiveUnit: async () => {},
    abandonActiveUnit: async () => {},
    resume: async () => ({ kind: "resumed" as const }),
    stop: async (reason: string) => ({ kind: "stopped" as const, reason }),
    getStatus: () => ({ phase: "running" as const, transitionCount: 1 }),
  } satisfies AutoOrchestrationModule;
  mkdirSync(join(s.basePath, ".gsd"), { recursive: true });
  openDatabase(join(s.basePath, ".gsd", "gsd.db"));
  t.after(() => {
    try { closeDatabase(); } catch { /* noop */ }
    rmSync(s.basePath, { recursive: true, force: true });
  });
  const deps = makeMockDeps({
    adjudicateNonAdvancingOutcome: undefined,
    runPreDispatchHooks: () => ({ firedHooks: ["skip-execute"], action: "skip" }),
  });

  await autoLoop(ctx, pi, s, deps);

  assert.equal(deps.callLog.includes("stopAuto"), true);
  const wedgeResult = getOpenWedge(realpathSync(s.basePath));
  assert.equal(wedgeResult.ok, true);
  assert.ok(wedgeResult.ok && wedgeResult.wedge, "the pre-dispatch hook skip wedge must be persisted");
  if (wedgeResult.ok && wedgeResult.wedge) assert.equal(wedgeResult.wedge.guardId, "pre-dispatch-hook-skip");
});

test("#1672: preflight exits persist a block signature that survives a restart", async (t) => {
  // Gap 2 (#1672): the max-iteration, memory-pressure and missing-command-context
  // exits used to run BEFORE the try whose finally adjudicates, so their pending
  // signatures were discarded and the same preflight failure recurred after every
  // restart with no persisted wedge. Each exit now trips on its second identical
  // occurrence, and the ledger is DB-persisted so a restart does not reset it.
  const preflights: Array<{
    name: string;
    guardId: string;
    exitPattern: RegExp;
    session: () => ReturnType<typeof makeLoopSession>;
    deps?: Partial<LoopDeps>;
  }> = [
    {
      name: "memory-pressure",
      guardId: "memory-pressure",
      exitPattern: /`\/gsd auto`/,
      session: () => makeLoopSession(),
      deps: {
        measureMemoryPressure: () => ({ pressured: true, heapMB: 4000, limitMB: 4096, pct: 0.976 }),
      },
    },
    {
      name: "missing-command-context",
      guardId: "missing-command-context",
      exitPattern: /gsd headless auto/,
      // No newSession() on cmdCtx — the loop has nothing to dispatch into.
      session: () => makeLoopSession({
        cmdCtx: { getContextUsage: () => ({ percent: 10, tokens: 1000, limit: 10000 }) },
      }),
    },
  ];

  for (const preflight of preflights) {
    const ctx = makeMockCtx();
    ctx.ui.setStatus = () => {};
    ctx.ui.notify = () => {};
    const pi = makeMockPi();
    const s = preflight.session();
    openLoopDatabase(t, s);
    const dbPath = join(s.basePath, ".gsd", "gsd.db");
    const stopCalls: Array<{
      active: boolean;
      reason: string | undefined;
      options: Parameters<LoopDeps["stopAuto"]>[3];
    }> = [];
    const deps = makeMockDeps({
      adjudicateNonAdvancingOutcome: undefined,
      ...preflight.deps,
      stopAuto: async (_ctx, _pi, reason, options) => {
        deps.callLog.push(`stopAuto:${reason ?? ""}`);
        stopCalls.push({ active: s.active, reason, options });
        s.active = false;
        closeDatabase();
      },
    });

    await autoLoop(ctx, pi, s, deps);
    openDatabase(dbPath);
    const first = getOpenWedge(realpathSync(s.basePath));
    assert.equal(first.ok, true);
    assert.equal(
      first.ok ? first.wedge : null,
      null,
      `${preflight.name}: the first preflight exit must not trip`,
    );

    s.active = true;

    await autoLoop(ctx, pi, s, deps);
    openDatabase(dbPath);
    const second = getOpenWedge(realpathSync(s.basePath));
    assert.equal(second.ok, true);
    const wedge = second.ok ? second.wedge : null;
    assert.ok(wedge, `${preflight.name}: the repeated preflight exit must persist a wedge`);
    assert.equal(wedge!.guardId, preflight.guardId);
    assert.equal(wedge!.occurrenceCount, 2);
    assert.match(
      wedge!.sanctionedExit,
      preflight.exitPattern,
      `${preflight.name}: the wedge must name its owning guard's real recovery command`,
    );
    assert.doesNotMatch(wedge!.sanctionedExit, /Resolve the reported condition/);
    if (preflight.name === "missing-command-context") {
      const stop = stopCalls.at(-1);
      assert.equal(stop?.active, true);
      assert.deepEqual(stop?.options, { preserveWorktree: true });
      assert.equal(isBlockedStopReason(stop?.reason), true);
      assert.equal(stopNoticeKind(stop?.reason), "blocked");
      assert.equal(mapStatusToExitCode(stopNoticeKind(stop?.reason)), 10);
      assert.match(stop?.reason ?? "", /Auto-mode has no command context for dispatch\./);
    }
    closeDatabase();
  }
});

test("#1672: the max-iteration preflight exit persists a block signature across a restart", async (t) => {
  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  ctx.ui.notify = () => {};
  const pi = makeMockPi();

  // Every iteration skips with a run-unique payload so only the terminal
  // max-iteration exit repeats identically across the two runs.
  let runTag = "run-1";
  let skipCounter = 0;
  const s = makeLoopSession({
    currentMilestoneId: "M001",
    orchestration: {
      start: async () => ({ kind: "stopped" as const, reason: "unused" }),
      advance: async () => ({
        kind: "skipped" as const,
        code: "no-dispatch" as const,
        reason: `no-op ${runTag}-${++skipCounter}`,
      }),
      settle: async () => {},
      completeActiveUnit: async () => {},
      retryActiveUnit: async () => {},
      abandonActiveUnit: async () => {},
      resume: async () => ({ kind: "stopped" as const, reason: "unused" }),
      stop: async (reason: string) => ({ kind: "stopped" as const, reason }),
      getStatus: () => ({ phase: "running" as const, transitionCount: 1 }),
    } satisfies AutoOrchestrationModule,
  });
  openLoopDatabase(t, s);
  const dbPath = join(s.basePath, ".gsd", "gsd.db");
  const deps = makeMockDeps({ adjudicateNonAdvancingOutcome: undefined });

  await autoLoop(ctx, pi, s, deps);
  const first = getOpenWedge(realpathSync(s.basePath));
  assert.equal(first.ok && first.wedge, null, "the first iteration-ceiling exit must not trip");

  closeDatabase();
  openDatabase(dbPath);
  runTag = "run-2";
  skipCounter = 0;
  s.active = true;

  await autoLoop(ctx, pi, s, deps);
  const second = getOpenWedge(realpathSync(s.basePath));
  assert.equal(second.ok, true);
  const wedge = second.ok ? second.wedge : null;
  assert.ok(wedge, "the repeated iteration-ceiling exit must persist a wedge");
  assert.equal(wedge!.guardId, "max-iterations");
  assert.match(wedge!.sanctionedExit, /`\/gsd status`/);
  assert.match(wedge!.sanctionedExit, /`\/gsd auto`/);
  assert.doesNotMatch(wedge!.sanctionedExit, /Resolve the reported condition/);
});

test("abnormal unit exit abandons the active orchestration marker before the next advance", async (t) => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  ctx.ui.notify = () => {};
  const pi = makeMockPi();
  let advanceCalls = 0;
  let executionStarted = false;
  let activeMarker = false;
  const abandoned: Array<{ unitType: string; unitId: string; reason: string }> = [];
  const currentUnitsAtAdvance: Array<string | null> = [];
  const s = makeLoopSession({
    currentMilestoneId: "M001",
    orchestration: {
      start: async () => ({ kind: "stopped" as const, reason: "unused" }),
      advance: async () => {
        advanceCalls++;
        currentUnitsAtAdvance.push(s.currentUnit?.id ?? null);
        if (advanceCalls === 1) {
          activeMarker = true;
          return {
            kind: "advanced" as const,
            unit: { unitType: "plan-slice", unitId: "M001/S01" },
            stateSnapshot: await makeMockDeps().deriveState(s.basePath),
            dispatchId: 1,
          };
        }
        if (activeMarker) {
          return { kind: "skipped" as const, code: "unit-already-active" as const, reason: "idempotent advance: unit already active" };
        }
        return { kind: "stopped" as const, reason: "no active unit" };
      },
      settle: async () => {},
      completeActiveUnit: async () => {},
      retryActiveUnit: async () => {},
      abandonActiveUnit: async (unit, reason) => {
        activeMarker = false;
        abandoned.push({ ...unit, reason });
      },
      resume: async () => ({ kind: "stopped" as const, reason: "unused" }),
      stop: async (reason: string) => ({ kind: "stopped" as const, reason }),
      getStatus: () => ({ phase: "running" as const, transitionCount: 1 }),
    } satisfies AutoOrchestrationModule,
  });
  openLoopDatabase(t, s);
  const deps = makeMockDeps({
    adjudicateNonAdvancingOutcome: undefined,
    taskExecutionBoundary: async () => {
      executionStarted = true;
      s.setCurrentUnit({ type: "plan-slice", id: "M001/S01", startedAt: Date.now() });
      throw new Error("unit execution crashed");
    },
    stopAuto: async (_ctx, _pi, reason) => {
      deps.callLog.push(`stopAuto:${reason ?? ""}`);
      s.active = false;
    },
  });

  await autoLoop(ctx, pi, s, deps);

  assert.equal(executionStarted, true);
  assert.deepEqual(
    currentUnitsAtAdvance,
    [null, null],
    "crash closeout and orchestration abandonment must both finish before the next advance",
  );
  assert.equal(advanceCalls, 2);
  assert.deepEqual(abandoned.map(({ unitType, unitId }) => ({ unitType, unitId })), [
    { unitType: "plan-slice", unitId: "M001/S01" },
  ]);
  assert.match(abandoned[0]?.reason ?? "", /unit execution crashed/);
  const wedgeResult = getOpenWedge(realpathSync(s.basePath));
  assert.equal(wedgeResult.ok, true);
  assert.equal(wedgeResult.ok ? wedgeResult.wedge : null, null);
});

test("#1721: idle unit-already-active skip without in-flight stops instead of livelocking", async (t) => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  const pi = makeMockPi();
  const unit = { unitType: "execute-task", unitId: "M001/S01/T01" };
  let advanceCalls = 0;
  const s = makeLoopSession({
    currentMilestoneId: "M001",
    orchestration: {
      start: async () => ({ kind: "stopped" as const, reason: "unused" }),
      advance: async () => {
        advanceCalls++;
        return { kind: "skipped" as const, code: "unit-already-active" as const, reason: "idempotent advance: unit already active" };
      },
      settle: async () => {},
      completeActiveUnit: async () => {},
      retryActiveUnit: async () => {},
      abandonActiveUnit: async () => {},
      resume: async () => ({ kind: "stopped" as const, reason: "unused" }),
      stop: async (reason: string) => ({ kind: "stopped" as const, reason }),
      getStatus: () => ({
        phase: "running" as const,
        transitionCount: advanceCalls,
        activeUnit: unit,
      }),
    } satisfies AutoOrchestrationModule,
  });
  openLoopDatabase(t, s);
  const deps = makeMockDeps({
    adjudicateNonAdvancingOutcome: () => null,
  });

  await autoLoop(ctx, pi, s, deps);

  assert.equal(advanceCalls, 1, "a stale skip must stop instead of re-polling");
  assert.ok(
    deps.callLog.includes("stopAuto") || deps.callLog.some(entry => entry.startsWith("stopAuto")),
    "stale skip must stop auto-mode",
  );
});

test("#1672: an unclearable active-unit marker still makes following skips ledger-visible", async (t) => {
  _resetPendingResolve();

  // Abandonment is key-matched inside the orchestrator, so a marker the loop
  // cannot clear (mismatched key, or one planted by another writer) survives
  // the abnormal exit. The stale-skip guard is the defence-in-depth behind the
  // abandon call: it must still terminate the loop through the blocked path
  // instead of re-polling an in-flight unit that is not running (#1672).
  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  ctx.ui.notify = () => {};
  const pi = makeMockPi();
  let advanceCalls = 0;
  const s = makeLoopSession({
    currentMilestoneId: "M001",
    orchestration: {
      start: async () => ({ kind: "stopped" as const, reason: "unused" }),
      advance: async () => {
        advanceCalls++;
        if (advanceCalls === 1) {
          return {
            kind: "advanced" as const,
            unit: { unitType: "plan-slice", unitId: "M001/S01" },
            stateSnapshot: await makeMockDeps().deriveState(s.basePath),
            dispatchId: 1,
          };
        }
        return { kind: "skipped" as const, code: "unit-already-active" as const, reason: "idempotent advance: unit already active" };
      },
      settle: async () => {},
      completeActiveUnit: async () => {},
      retryActiveUnit: async () => {},
      abandonActiveUnit: async () => {},
      resume: async () => ({ kind: "stopped" as const, reason: "unused" }),
      stop: async (reason: string) => ({ kind: "stopped" as const, reason }),
      getStatus: () => ({ phase: "running" as const, transitionCount: 1 }),
    } satisfies AutoOrchestrationModule,
  });
  openLoopDatabase(t, s);
  const deps = makeMockDeps({
    adjudicateNonAdvancingOutcome: undefined,
    taskExecutionBoundary: async () => {
      s.setCurrentUnit({ type: "plan-slice", id: "M001/S01", startedAt: Date.now() });
      throw new Error("unit execution crashed");
    },
    stopAuto: async (_ctx, _pi, reason) => {
      deps.callLog.push(`stopAuto:${reason ?? ""}`);
      s.active = false;
    },
  });

  await autoLoop(ctx, pi, s, deps);

  assert.equal(advanceCalls, 2, "the first stale skip must stop, not spin");
  const stopEntry = deps.callLog.find(entry => entry.startsWith("stopAuto:"));
  assert.match(stopEntry ?? "", /^stopAuto:Blocked: /, "a stale skip stops through the blocked path");
  const wedgeResult = getOpenWedge(realpathSync(s.basePath));
  assert.equal(wedgeResult.ok, true);
  // One stale skip is enough to stop; ADR-047 still trips only at occurrence 2.
});

test("finalize exceptions abandon the active orchestration marker before the next advance", async (t) => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  ctx.ui.notify = () => {};
  const pi = makeMockPi();
  let advanceCalls = 0;
  let activeMarker = false;
  const abandoned: Array<{ unitType: string; unitId: string; reason: string }> = [];
  let inFlightDuringFinalize = false;
  const inFlightAtAdvance: boolean[] = [];
  const s = makeLoopSession({
    currentMilestoneId: "M001",
    orchestration: {
      start: async () => ({ kind: "stopped" as const, reason: "unused" }),
      advance: async () => {
        advanceCalls++;
        inFlightAtAdvance.push(s.unitExecutionInFlight);
        if (advanceCalls === 1) {
          activeMarker = true;
          return {
            kind: "advanced" as const,
            unit: { unitType: "plan-slice", unitId: "M001/S01" },
            stateSnapshot: await makeMockDeps().deriveState(s.basePath),
            dispatchId: 1,
          };
        }
        if (activeMarker) {
          return { kind: "skipped" as const, code: "unit-already-active" as const, reason: "idempotent advance: unit already active" };
        }
        return { kind: "stopped" as const, reason: "no active unit" };
      },
      settle: async () => {},
      completeActiveUnit: async () => {},
      retryActiveUnit: async () => {},
      abandonActiveUnit: async (unit, reason) => {
        activeMarker = false;
        abandoned.push({ ...unit, reason });
      },
      resume: async () => ({ kind: "stopped" as const, reason: "unused" }),
      stop: async (reason: string) => ({ kind: "stopped" as const, reason }),
      getStatus: () => ({ phase: "running" as const, transitionCount: 1 }),
    } satisfies AutoOrchestrationModule,
  });
  openLoopDatabase(t, s);
  const deps = makeMockDeps({
    adjudicateNonAdvancingOutcome: undefined,
    taskExecutionBoundary: async () => {
      s.setCurrentUnit({ type: "plan-slice", id: "M001/S01", startedAt: Date.now() });
      return { action: "next" as const, data: { unitStartedAt: Date.now() } };
    },
    postUnitPreVerification: async () => {
      inFlightDuringFinalize = s.unitExecutionInFlight;
      throw new Error("post-unit verification crashed");
    },
    stopAuto: async (_ctx, _pi, reason) => {
      deps.callLog.push(`stopAuto:${reason ?? ""}`);
      s.active = false;
    },
  });

  await autoLoop(ctx, pi, s, deps);

  assert.equal(inFlightDuringFinalize, true);
  assert.deepEqual(inFlightAtAdvance, [false, false]);
  assert.equal(s.currentUnit?.id, "M001/S01", "the test must retain the stale marker from finalize failure");
  assert.equal(advanceCalls, 2);
  assert.deepEqual(abandoned.map(({ unitType, unitId }) => ({ unitType, unitId })), [
    { unitType: "plan-slice", unitId: "M001/S01" },
  ]);
  assert.match(abandoned[0]?.reason ?? "", /post-unit verification crashed/);
  const wedgeResult = getOpenWedge(realpathSync(s.basePath));
  assert.equal(wedgeResult.ok, true);
  assert.equal(wedgeResult.ok ? wedgeResult.wedge : null, null);
});

test("autoLoop does not pause on repeated idempotent advance skips while a unit is in flight", async () => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  const pi = makeMockPi();
  let advanceCalls = 0;
  const adjudicated: string[] = [];
  const s = makeLoopSession({
    currentMilestoneId: "M001",
    // A unit really is executing: re-polling is the designed no-op, so this
    // skip stays exempt from the liveness ledger (#1672).
    currentUnit: { type: "execute-task", id: "M001/S01/T01", startedAt: Date.now() },
    unitExecutionInFlight: true,
    orchestration: {
      start: async () => ({ kind: "stopped" as const, reason: "unused" }),
      advance: async () => {
        advanceCalls++;
        if (advanceCalls >= 5) s.active = false;
        return { kind: "skipped" as const, code: "unit-already-active" as const, reason: "idempotent advance: unit already active" };
      },
      settle: async () => {},
      completeActiveUnit: async () => {},
      retryActiveUnit: async () => {},
      abandonActiveUnit: async () => {},
      resume: async () => ({ kind: "stopped" as const, reason: "unused" }),
      stop: async (reason: string) => ({ kind: "stopped" as const, reason }),
      getStatus: () => ({ phase: "running" as const, transitionCount: 1 }),
    } satisfies AutoOrchestrationModule,
  });

  const deps = makeMockDeps({
    adjudicateNonAdvancingOutcome: (_session, input) => {
      adjudicated.push(input.guardId);
      return null;
    },
  });

  await autoLoop(ctx, pi, s, deps);

  assert.ok(advanceCalls >= 5, "loop should complete multiple idempotent skips before deactivating");
  assert.equal(deps.callLog.includes("pauseAuto"), false, "idempotent advance skips must not trigger the consecutive-skip pause");
  assert.equal(deps.callLog.includes("stopAuto"), false, "idempotent advance skips must not reach the max-iteration stop");
  assert.deepEqual(adjudicated, [], "re-polling a genuinely in-flight unit is not a non-advancing outcome");
});

test("ADR-047 #1655: identical transient pauses trip at the loop outcome boundary", async () => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  ctx.ui.notify = () => {};
  const pi = makeMockPi();

  const makePausedSession = () => {
    const session = makeLoopSession({ currentMilestoneId: "M001" });
    session.orchestration = {
      start: async () => ({ kind: "stopped" as const, reason: "unused" }),
      advance: async () => ({
        kind: "paused" as const,
        reason: "transient: database is locked",
        failureKind: "runtime-unknown" as const,
      }),
      settle: async () => {},
      completeActiveUnit: async () => {},
      retryActiveUnit: async () => {},
      abandonActiveUnit: async () => {},
      resume: async () => ({ kind: "stopped" as const, reason: "unused" }),
      stop: async (reason: string) => ({ kind: "stopped" as const, reason }),
      getStatus: () => ({ phase: "running" as const, transitionCount: 1 }),
    } satisfies AutoOrchestrationModule;
    return session;
  };

  const s1 = makePausedSession();
  mkdirSync(join(s1.basePath, ".gsd"), { recursive: true });
  const dbPath = join(s1.basePath, ".gsd", "gsd.db");
  openDatabase(dbPath);
  let stopReason = "";
  const deps1 = makeMockDeps({
    adjudicateNonAdvancingOutcome: undefined,
    stopAuto: async (_ctx, _pi, reason) => {
      deps1.callLog.push("stopAuto");
      stopReason = reason ?? "";
      s1.active = false;
    },
  });

  try {
    await autoLoop(ctx, pi, s1, deps1);

    assert.equal(deps1.callLog.includes("stopAuto"), true, "the second pause must stop, not loop forever");
    assert.match(stopReason, /^Blocked: /, "the stop must carry the blocked marker (exit 10 in headless)");
    const wedgeResult = getOpenWedge(realpathSync(s1.basePath));
    assert.equal(wedgeResult.ok, true);
    assert.ok(wedgeResult.ok && wedgeResult.wedge, "second identical pause must persist a wedge");
    if (wedgeResult.ok && wedgeResult.wedge) assert.equal(wedgeResult.wedge.guardId, "orchestration-transient-pause");
  } finally {
    try { closeDatabase(); } catch { /* noop */ }
    rmSync(s1.basePath, { recursive: true, force: true });
  }
});

test("#1852/#2001: projection-lock transient pauses exhaust their backoff and never wedge", async () => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  const pi = makeMockPi();
  const notices: string[] = [];
  ctx.ui.notify = (message: string) => { notices.push(message); };

  const s = makeLoopSession({ currentMilestoneId: "M001" });
  let advanceCalls = 0;
  s.orchestration = {
    start: async () => ({ kind: "stopped" as const, reason: "unused" }),
    advance: async () => {
      advanceCalls++;
      const legacyFallback = advanceCalls > 4;
      return {
        kind: "paused" as const,
        reason: legacyFallback
          ? "projection root operation failed: file in use (os error 32)"
          : "Projection root busy: native projection root identity locking failed",
        failureKind: legacyFallback
          ? "runtime-unknown" as const
          : "projection-lock-transient" as const,
        backoffMs: [1, 1, 1],
      };
    },
    settle: async () => {},
    completeActiveUnit: async () => {},
    retryActiveUnit: async () => {},
    abandonActiveUnit: async () => {},
    resume: async () => ({ kind: "stopped" as const, reason: "unused" }),
    stop: async (reason: string) => ({ kind: "stopped" as const, reason }),
    getStatus: () => ({ phase: "running" as const, transitionCount: 1 }),
  } satisfies AutoOrchestrationModule;
  mkdirSync(join(s.basePath, ".gsd"), { recursive: true });
  openDatabase(join(s.basePath, ".gsd", "gsd.db"));

  let stopReason = "";
  const deps = makeMockDeps({
    adjudicateNonAdvancingOutcome: undefined,
    stopAuto: async (_ctx, _pi, reason) => {
      deps.callLog.push("stopAuto");
      stopReason = reason ?? "";
      s.active = false;
    },
  });

  try {
    await autoLoop(ctx, pi, s, deps);

    assert.equal(advanceCalls, 4, "all three waits must run before the next pause exhausts retries");
    assert.equal(
      notices.filter((message) => /waiting \d+s before retrying/.test(message)).length,
      3,
      "every class-specific backoff entry must be reachable",
    );
    assert.equal(deps.callLog.includes("stopAuto"), true, "the class budget still stops a never-healing transient");
    assert.match(stopReason, /^Blocked: /);

    // A later manual restart from a legacy adapter without the typed
    // classification still uses the message fallback without creating a wedge.
    s.active = true;
    stopReason = "";
    await autoLoop(ctx, pi, s, deps);
    assert.equal(advanceCalls, 8);
    assert.match(stopReason, /^Blocked: /);
    const wedgeResult = getOpenWedge(realpathSync(s.basePath));
    assert.equal(wedgeResult.ok, true);
    assert.equal(
      wedgeResult.ok ? wedgeResult.wedge : null,
      null,
      "identical transient strings must not trip the strike counter",
    );
  } finally {
    try { closeDatabase(); } catch { /* noop */ }
    rmSync(s.basePath, { recursive: true, force: true });
  }
});

test("autoLoop drains sidecar queue after postUnitPostVerification enqueues items", async (t) => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  ctx.sessionManager = { getSessionFile: () => "/tmp/session.json" };
  const pi = makeMockPi();
  const s = makeLoopSession();
  openLoopDatabase(t, s);

  let postVerCallCount = 0;
  const postVerActions: Array<() => void> = [
    () => {
      // First call (main unit): enqueue a sidecar item
      enqueueSidecarItem({
        kind: "hook" as const,
        unitType: "run-uat",
        unitId: "M001/S01/T01/review",
        prompt: "review the code",
      }, null);
    },
    () => {
      // Second call (sidecar unit completed): deactivate
      s.active = false;
    },
  ];
  const deps = makeMockDeps({
    postUnitPostVerification: async () => {
      postVerActions[postVerCallCount]?.();
      postVerCallCount++;
      deps.callLog.push("postUnitPostVerification");
      return "continue" as const;
    },
  });

  const loopPromise = autoLoop(ctx, pi, s, deps);

  // Wait for main unit's runUnit to be awaiting
  for (let i = 0; !_hasPendingResolveForTest() && i < 100; i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(_hasPendingResolveForTest(), true, "main unit should be awaiting agent_end");
  resolveAgentEnd(makeEvent()); // resolve main unit

  // Wait for the sidecar unit's runUnit to be awaiting
  for (let i = 0; !_hasPendingResolveForTest() && postVerCallCount < 2 && i < 100; i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(_hasPendingResolveForTest(), true, "sidecar unit should be awaiting agent_end");
  resolveAgentEnd(makeEvent()); // resolve sidecar unit

  await loopPromise;

  // postUnitPostVerification should have been called twice (main + sidecar)
  assert.equal(
    postVerCallCount,
    2,
    "postUnitPostVerification should be called twice (main + sidecar)",
  );
});

test("autoLoop runs a hook row left queued by a killed process and closes it when the unit ends", async (t) => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  ctx.sessionManager = { getSessionFile: () => "/tmp/session.json" };
  const pi = makeMockPi();
  // A new session: the process that queued the hook is gone.
  const s = makeLoopSession();
  openLoopDatabase(t, s);
  enqueueSidecarItem({
    kind: "hook" as const,
    unitType: "hook/review",
    unitId: "M001/S01/T01",
    prompt: "review the code",
  }, null);

  const finishedUnits: string[] = [];
  const deps = makeMockDeps({
    postUnitPostVerification: async () => {
      finishedUnits.push(`${s.currentUnit?.type}:${s.currentUnit?.id}`);
      s.active = false;
      return "continue" as const;
    },
  });

  const loopPromise = autoLoop(ctx, pi, s, deps);
  for (let i = 0; !_hasPendingResolveForTest() && i < 100; i++) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.equal(_hasPendingResolveForTest(), true, "the hook unit should be awaiting agent_end");
  // Read now, assert after the loop ends: a failed assert must not leave the loop running.
  const queuedWhileRunning = listQueuedSidecarItems().length;
  resolveAgentEnd(makeEvent());
  await loopPromise;

  assert.equal(
    queuedWhileRunning,
    1,
    "the row stays queued while the hook runs, so a kill here leaves it for the next start",
  );
  assert.deepEqual(finishedUnits, ["hook/review:M001/S01/T01"], "the hook ran before any unit was selected");
  assert.ok(!deps.callLog.includes("resolveDispatch"), "no other unit was dispatched");
  assert.equal(listQueuedSidecarItems().length, 0, "the row is closed after the iteration");
});

test("autoLoop exits when no active milestone found", async (t) => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  const pi = makeMockPi();
  const s = makeLoopSession({ currentMilestoneId: null });

  const deps = makeMockDeps({
    deriveState: async () => {
      deps.callLog.push("deriveState");
      return {
        phase: "executing",
        activeMilestone: null,
        activeSlice: null,
        activeTask: null,
        registry: [],
        blockers: [],
      } as any;
    },
  });

  await autoLoop(ctx, pi, s, deps);

  assert.ok(
    deps.callLog.includes("stopAuto"),
    "should stop when no milestone and all complete",
  );
});

// NOTE: The T03 "wiring structural assertions" block (barrel re-exports,
// LoopDeps-interface-declared, while-loop keyword, UOK kernel wrapper,
// selfHeal ordering, s.active concurrent guard, agent_end handler call
// shape, runPostUnitVerification signature, auto-timeout-recovery call
// shape) was a pure source-grep chain — readFileSync + includes/indexOf —
// so it asserted on code shape rather than runtime behaviour. The symbols
// named in those assertions are ALREADY imported at the top of this file;
// if the production barrel drops any of them, this file fails to import
// and every test here fails cold. That import-time check is the real
// behavioural contract. The ordering/signature contracts (UOK dispatch,
// concurrent guard, agent_end wiring) are tracked as follow-up issues for
// pure-helper extraction per the #4832/PR #4859 precedent.

// ── Stuck counter tests ──────────────────────────────────────────────────────

test("autoLoop lifecycle: advances through research → plan → execute → verify → complete across iterations", async () => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  ctx.ui.notify = () => {};
  ctx.sessionManager = { getSessionFile: () => "/tmp/session.json" };
  const pi = makeMockPi();
  const s = makeLoopSession();

  let deriveCallCount = 0;
  let dispatchCallCount = 0;
  const dispatchedUnitTypes: string[] = [];

  // Phase sequence: each deriveState call returns a different phase.
  // The 6th entry (index 5) is the terminal "complete" phase that stops the loop.
  const phases = [
    // Call 1: researching → dispatches research-slice
    {
      phase: "researching",
      activeSlice: { id: "S01", title: "Research Slice" },
      activeTask: null,
    },
    // Call 2: planning → dispatches plan-slice
    {
      phase: "planning",
      activeSlice: { id: "S01", title: "Plan Slice" },
      activeTask: null,
    },
    // Call 3: executing → dispatches execute-task
    {
      phase: "executing",
      activeSlice: { id: "S01", title: "Execute Slice" },
      activeTask: { id: "T01" },
    },
    // Call 4: verifying → dispatches verify-slice
    {
      phase: "verifying",
      activeSlice: { id: "S01", title: "Verify Slice" },
      activeTask: null,
    },
    // Call 5: completing → dispatches complete-slice
    {
      phase: "completing",
      activeSlice: { id: "S01", title: "Complete Slice" },
      activeTask: null,
    },
    // Call 6: terminal — deactivate to exit the loop
    {
      phase: "complete",
      activeSlice: null,
      activeTask: null,
    },
  ];

  const dispatches = [
    { unitType: "research-slice", unitId: "M001/S01", prompt: "research" },
    { unitType: "plan-slice", unitId: "M001/S01", prompt: "plan" },
    { unitType: "execute-task", unitId: "M001/S01/T01", prompt: "execute" },
    { unitType: "run-uat", unitId: "M001/S01", prompt: "verify" },
    { unitType: "complete-slice", unitId: "M001/S01", prompt: "complete" },
  ];

  const deps = makeMockDeps({
    deriveState: async () => {
      const p = phases[Math.min(deriveCallCount, phases.length - 1)];
      deriveCallCount++;
      deps.callLog.push("deriveState");

      const terminalPhases: Record<string, string> = { complete: "complete" };
      s.active = p.phase !== "complete";
      const milestoneStatus = terminalPhases[p.phase] ?? "active";
      return {
        phase: p.phase,
        activeMilestone: { id: "M001", title: "Test", status: milestoneStatus },
        activeSlice: p.activeSlice ?? null,
        activeTask: p.activeTask ?? null,
        registry: [{ id: "M001", status: milestoneStatus }],
        blockers: [],
      } as any;
    },
    resolveDispatch: async () => {
      const d = dispatches[Math.min(dispatchCallCount, dispatches.length - 1)];
      dispatchCallCount++;
      deps.callLog.push("resolveDispatch");
      dispatchedUnitTypes.push(d.unitType);
      return {
        action: "dispatch" as const,
        unitType: d.unitType,
        unitId: d.unitId,
        prompt: d.prompt,
      };
    },
    postUnitPostVerification: async () => {
      deps.callLog.push("postUnitPostVerification");
      return "continue" as const;
    },
  });

  const loopPromise = autoLoop(ctx, pi, s, deps);

  // Resolve each iteration's agent_end — 5 iterations, each dispatches a unit
  for (let i = 0; i < 5; i++) {
    await new Promise((r) => setTimeout(r, 30));
    resolveAgentEnd(makeEvent());
  }

  await loopPromise;

  // Assert deriveState was called at least 5 times (once per iteration)
  assert.ok(
    deriveCallCount >= 5,
    `deriveState should be called at least 5 times (got ${deriveCallCount})`,
  );

  // Assert the dispatched unit types cover the full lifecycle sequence
  assert.ok(
    dispatchedUnitTypes.includes("research-slice"),
    `should have dispatched research-slice, got: ${dispatchedUnitTypes.join(", ")}`,
  );
  assert.ok(
    dispatchedUnitTypes.includes("plan-slice"),
    `should have dispatched plan-slice, got: ${dispatchedUnitTypes.join(", ")}`,
  );
  assert.ok(
    dispatchedUnitTypes.includes("execute-task"),
    `should have dispatched execute-task, got: ${dispatchedUnitTypes.join(", ")}`,
  );
  assert.ok(
    dispatchedUnitTypes.includes("run-uat"),
    `should have dispatched run-uat, got: ${dispatchedUnitTypes.join(", ")}`,
  );
  assert.ok(
    dispatchedUnitTypes.includes("complete-slice"),
    `should have dispatched complete-slice, got: ${dispatchedUnitTypes.join(", ")}`,
  );

  // Assert call sequence: deriveState and resolveDispatch entries are interleaved
  const deriveEntries = deps.callLog.filter((c) => c === "deriveState");
  const dispatchEntries = deps.callLog.filter((c) => c === "resolveDispatch");
  assert.ok(
    deriveEntries.length >= 5,
    `callLog should have at least 5 deriveState entries (got ${deriveEntries.length})`,
  );
  assert.ok(
    dispatchEntries.length >= 5,
    `callLog should have at least 5 resolveDispatch entries (got ${dispatchEntries.length})`,
  );

  // Verify interleaving: a deriveState must follow a resolveDispatch (confirms loop advanced)
  const firstDispatchIdx = deps.callLog.indexOf("resolveDispatch");
  const firstDeriveAfterDispatch = deps.callLog.indexOf("deriveState", firstDispatchIdx + 1);
  assert.ok(firstDispatchIdx >= 0, "resolveDispatch should appear in callLog");
  assert.ok(firstDeriveAfterDispatch > firstDispatchIdx, "deriveState should follow resolveDispatch to confirm loop advanced");

  // Assert the exact sequence of dispatched unit types
  assert.deepEqual(
    dispatchedUnitTypes,
    [
      "research-slice",
      "plan-slice",
      "execute-task",
      "run-uat",
      "complete-slice",
    ],
    "dispatched unit types should follow the full lifecycle sequence",
  );
});

// ─── resolveAgentEndCancelled tests ──────────────────────────────────────────

test("resolveAgentEndCancelled resolves a pending promise with cancelled status", async () => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  const pi = makeMockPi();
  const s = makeMockSession();

  const resultPromise = runUnit(ctx, pi, s, "task", "T01", "prompt");

  await new Promise((r) => setTimeout(r, 10));

  resolveAgentEndCancelled();

  const result = await resultPromise;
  assert.equal(result.status, "cancelled");
  assert.equal(result.event, undefined);
});

test("resolveAgentEndCancelled is a no-op when no promise is pending", () => {
  _resetPendingResolve();

  assert.doesNotThrow(() => {
    resolveAgentEndCancelled();
  });
});

test("resolveAgentEndCancelled prevents orphaned promise after abort path", async () => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  const pi = makeMockPi();
  const s = makeMockSession();

  const resultPromise = runUnit(ctx, pi, s, "task", "T01", "prompt");

  await new Promise((r) => setTimeout(r, 10));

  s.active = false;
  resolveAgentEndCancelled();

  const result = await resultPromise;
  assert.equal(result.status, "cancelled");
});

test("resolveAgentEndCancelled with errorContext passes it through to resolved promise", async () => {
  _resetPendingResolve();

  const { _setCurrentResolve } = await import("../auto/resolve.js");

  const p = new Promise<UnitResult>((r) => {
    _setCurrentResolve(r);
  });

  resolveAgentEndCancelled({ message: "test timeout", category: "timeout", isTransient: true });

  const resolved = await p;
  assert.equal(resolved.status, "cancelled");
  assert.ok(resolved.errorContext, "errorContext must be present");
  assert.equal(resolved.errorContext!.category, "timeout");
  assert.equal(resolved.errorContext!.message, "test timeout");
  assert.equal(resolved.errorContext!.isTransient, true);
});

test("runUnitPhase pauses transient aborted cancellations instead of hard-stopping", async (t) => {
  _resetPendingResolve();

  const basePath = makeLoopTestBase("gsd-aborted-cancel-");
  t.after(() => {
    rmSync(basePath, { recursive: true, force: true });
  });

  const ctx = {
    ...makeMockCtx(),
    ui: {
      notify: () => {},
      setStatus: () => {},
      setWorkingMessage: () => {},
    },
    sessionManager: {
      getEntries: () => [],
    },
    modelRegistry: {
      getProviderAuthMode: () => undefined,
      isProviderRequestReady: () => true,
    },
  } as any;
  const pi = {
    ...makeMockPi(),
    sendMessage: () => {
      queueMicrotask(() => resolveAgentEndCancelled({
        message: "Claude Code process aborted by user",
        category: "aborted",
        isTransient: true,
      }));
    },
  } as any;
  const s = makeLoopSession({
    basePath,
    canonicalProjectRoot: basePath,
    originalBasePath: basePath,
  });
  const deps = makeMockDeps();
  let seq = 0;

  const result = await runUnitPhase(
    { ctx, pi, s, deps, prefs: undefined, iteration: 1, flowId: "flow-aborted", nextSeq: () => ++seq },
    {
      unitType: "execute-task",
      unitId: "M001/S01/T01",
      prompt: "do work",
      finalPrompt: "do work",
      pauseAfterUatDispatch: false,
      state: {
        phase: "executing",
        activeMilestone: { id: "M001", title: "Milestone" },
        activeSlice: { id: "S01", title: "Slice" },
        activeTask: { id: "T01", title: "Task" },
        registry: [{ id: "M001", title: "Milestone", status: "active" }],
        recentDecisions: [],
        blockers: [],
        nextAction: "",
        progress: { milestones: { done: 0, total: 1 } },
        requirements: { active: 0, validated: 0, deferred: 0, outOfScope: 0, blocked: 0, total: 0 },
      } as any,
      mid: "M001",
      midTitle: "Milestone",
      isRetry: false,
      previousTier: undefined,
    },
    { consecutiveFinalizeTimeouts: 0 },
  );

  assert.equal(result.action, "break");
  assert.equal((result as any).reason, "unit-aborted-pause");
  assert.equal(deps.callLog.includes("pauseAuto"), true);
  assert.equal(deps.callLog.includes("stopAuto"), false);
});

test("resetSessionTimeoutState gives a new auto session a fresh session-creation timeout budget", async (t) => {
  _resetPendingResolve();

  // runUnitPhase schedules an auto-resume setTimeout on transient session
  // timeouts. Capture and clear those timers so the test process can exit
  // promptly while still exercising the real production path.
  const originalSetTimeout = globalThis.setTimeout;
  const timerHandles: ReturnType<typeof originalSetTimeout>[] = [];
  globalThis.setTimeout = ((callback: any, delay?: number, ...args: any[]) => {
    const handle = originalSetTimeout(callback, delay ?? 0, ...args);
    timerHandles.push(handle);
    return handle;
  }) as any;

  const basePath = makeLoopTestBase("gsd-session-timeout-reset-");
  execSync("git init", { cwd: basePath });
  execSync('git -c user.email=test@test.com -c user.name=Test commit --allow-empty -m init', { cwd: basePath });

  t.after(() => {
    for (const handle of timerHandles) clearTimeout(handle);
    globalThis.setTimeout = originalSetTimeout;
    rmSync(basePath, { recursive: true, force: true });
  });

  const ctx = {
    ...makeMockCtx(),
    ui: {
      notify: () => {},
      setStatus: () => {},
      setWorkingMessage: () => {},
    },
    sessionManager: {
      getEntries: () => [],
    },
    modelRegistry: {
      getProviderAuthMode: () => undefined,
      isProviderRequestReady: () => true,
    },
  } as any;
  const notifications: Array<{ message: string; level?: string }> = [];
  ctx.ui.notify = (message: string, level?: string) => {
    notifications.push({ message, level });
  };
  const pi = makeMockPi();
  const s = makeLoopSession({
    basePath,
    canonicalProjectRoot: basePath,
    originalBasePath: basePath,
  });
  const deps = makeMockDeps();

  async function runTimeoutUnit(iteration: number): Promise<string | undefined> {
    notifications.length = 0;
    const callsBefore = pi.calls.length;
    let seq = 0;
    const phasePromise = runUnitPhase(
      { ctx, pi, s, deps, prefs: undefined, iteration, flowId: `flow-${iteration}`, nextSeq: () => ++seq },
      {
        unitType: "plan-slice",
        unitId: "M001/S01",
        prompt: "plan the slice",
        finalPrompt: "plan the slice",
        pauseAfterUatDispatch: false,
        state: {
          phase: "planning",
          activeMilestone: { id: "M001", title: "Milestone" },
          activeSlice: { id: "S01", title: "Slice" },
          activeTask: null,
          registry: [{ id: "M001", title: "Milestone", status: "active" }],
          recentDecisions: [],
          blockers: [],
          nextAction: "",
          progress: { milestones: { done: 0, total: 1 } },
          requirements: { active: 0, validated: 0, deferred: 0, outOfScope: 0, blocked: 0, total: 0 },
        } as any,
        mid: "M001",
        midTitle: "Milestone",
        isRetry: false,
        previousTier: undefined,
      },
      { consecutiveFinalizeTimeouts: 0 },
    );

    // Wait until runUnit has dispatched the prompt, then resolve the unit
    // as a session-creation timeout. This avoids the 120s real timeout and
    // the mock-timer interaction that runUnitPhase's pre-flight setup makes
    // fragile.
    await new Promise<void>((resolve) => {
      const check = () => {
        if (pi.calls.length > callsBefore) return resolve();
        setTimeout(check, 5);
      };
      check();
    });
    resolveAgentEndCancelled({
      message: "Session creation timed out",
      category: "timeout",
      isTransient: true,
    });

    const result = await phasePromise;
    return (result as any).reason;
  }

  // Start from a known state in case a previous test left the counter raised.
  resetSessionTimeoutState();

  // Exhaust the per-process timeout budget in the first "session".
  for (let i = 1; i <= 4; i++) {
    const reason = await runTimeoutUnit(i);
    assert.equal(reason, "session-timeout");
  }
  const lastBudgetNotification = notifications.find((n) =>
    n.message.includes("Session creation timed out")
  );
  assert.ok(lastBudgetNotification, "expected a session-creation timeout notification");
  assert.match(
    lastBudgetNotification.message,
    /Pausing for manual review/,
    "fourth consecutive timeout should exhaust the auto-resume budget",
  );

  // Simulate a new auto-mode session starting. autoLoop() must reset the
  // module-level counter so the next timeout is treated as the first in the
  // new session rather than inheriting the exhausted budget.
  const freshSession = makeLoopSession({
    basePath,
    canonicalProjectRoot: basePath,
    originalBasePath: basePath,
    active: false,
  });
  freshSession.orchestration = createLoopTestOrchestration(ctx, pi, freshSession, deps);
  await rawAutoLoop(ctx, pi, freshSession, deps);

  const reasonAfterReset = await runTimeoutUnit(5);
  assert.equal(reasonAfterReset, "session-timeout");
  const notificationAfterReset = notifications.find((n) =>
    n.message.includes("Auto-resuming")
  );
  assert.ok(notificationAfterReset, "expected an auto-resume notification after reset");
  assert.match(
    notificationAfterReset.message,
    /Auto-resuming/,
    "after autoLoop entry the timeout budget should be fresh so the first timeout auto-resumes",
  );
});

test("runUnitPhase treats setup-race cancellations as pause-induced when session is already paused", async (t) => {
  _resetPendingResolve();

  const basePath = makeLoopTestBase("gsd-paused-setup-race-");
  mkdirSync(join(basePath, ".gsd"), { recursive: true });
  openDatabase(join(basePath, ".gsd", "gsd.db"));
  t.after(() => {
    closeDatabase();
    rmSync(basePath, { recursive: true, force: true });
  });
  insertMilestone({ id: "M001", title: "Milestone", status: "active" });
  const workerId = registerAutoWorker({ projectRootRealpath: realpathSync(basePath) });
  const lease = claimMilestoneLease(workerId, "M001");
  assert.equal(lease.ok, true);
  if (!lease.ok) return;

  const ctx = {
    ...makeMockCtx(),
    ui: {
      notify: () => {},
      setStatus: () => {},
      setWorkingMessage: () => {},
    },
    sessionManager: {
      getEntries: () => [],
    },
    modelRegistry: {
      getProviderAuthMode: () => undefined,
      isProviderRequestReady: () => true,
    },
  } as any;
  const pi = makeMockPi();
  const s = makeLoopSession({
    basePath,
    canonicalProjectRoot: basePath,
    originalBasePath: basePath,
    paused: false,
    active: true,
    currentMilestoneId: "M001",
    workerId,
    milestoneLeaseToken: lease.token,
    cmdCtx: {
      newSession: () => {
        s.paused = true;
        s.active = false;
        return Promise.resolve({ cancelled: false });
      },
      getContextUsage: () => ({ percent: 10, tokens: 1000, limit: 10000 }),
    },
  });
  const deps = makeMockDeps();
  let seq = 0;

  const result = await runUnitPhase(
    { ctx, pi, s, deps, prefs: undefined, iteration: 1, flowId: "flow-paused-setup", nextSeq: () => ++seq },
    {
      unitType: "plan-milestone",
      unitId: "M001",
      prompt: "do work",
      finalPrompt: "do work",
      pauseAfterUatDispatch: false,
      state: {
        phase: "executing",
        activeMilestone: { id: "M001", title: "Milestone" },
        activeSlice: { id: "S01", title: "Slice" },
        activeTask: { id: "T01", title: "Task" },
        registry: [{ id: "M001", title: "Milestone", status: "active" }],
        recentDecisions: [],
        blockers: [],
        nextAction: "",
        progress: { milestones: { done: 0, total: 1 } },
        requirements: { active: 0, validated: 0, deferred: 0, outOfScope: 0, blocked: 0, total: 0 },
      } as any,
      mid: "M001",
      midTitle: "Milestone",
      isRetry: false,
      previousTier: undefined,
    },
    // ADR-047 deleted the Rule 1 stuck window (`recentUnits`/`stuckRecoveryAttempts`).
    { consecutiveFinalizeTimeouts: 0 },
  );

  assert.equal(result.action, "break");
  assert.equal((result as any).reason, "pause-during-setup");
  assert.equal(deps.callLog.includes("stopAuto"), false);
  assert.equal(s.workerId, null, "setup cancellation must detach the abandoned worker from the session");
  assert.equal(s.milestoneLeaseToken, null, "setup cancellation must clear the abandoned lease token");
  assert.equal(getAutoWorker(workerId)?.status, "stopping");
  assert.equal(getMilestoneLease("M001")?.status, "released");
});

test("runUnitPhase remembers aborted milestone closeout for same-unit resume", async (t) => {
  _resetPendingResolve();

  const basePath = makeLoopTestBase("gsd-aborted-closeout-");
  // The paused runtime record is a database row.
  openDatabase(":memory:");
  t.after(() => {
    closeDatabase();
    rmSync(basePath, { recursive: true, force: true });
  });

  const ctx = {
    ...makeMockCtx(),
    ui: {
      notify: () => {},
      setStatus: () => {},
      setWorkingMessage: () => {},
    },
    sessionManager: {
      getEntries: () => [],
    },
    modelRegistry: {
      getProviderAuthMode: () => undefined,
      isProviderRequestReady: () => true,
    },
  } as any;
  const pi = {
    ...makeMockPi(),
    sendMessage: () => {
      queueMicrotask(() => resolveAgentEndCancelled({
        message: "Operation aborted",
        category: "aborted",
        isTransient: true,
      }));
    },
  } as any;
  const s = makeLoopSession({
    basePath,
    canonicalProjectRoot: basePath,
    originalBasePath: basePath,
    currentMilestoneId: "M004",
  });
  const deps = makeMockDeps();
  let seq = 0;

  const result = await runUnitPhase(
    { ctx, pi, s, deps, prefs: undefined, iteration: 1, flowId: "flow-aborted-closeout", nextSeq: () => ++seq },
    {
      unitType: "complete-milestone",
      unitId: "M004",
      prompt: "complete milestone prompt",
      finalPrompt: "complete milestone prompt",
      pauseAfterUatDispatch: false,
      state: {
        phase: "completing-milestone",
        activeMilestone: { id: "M004", title: "Milestone 4" },
        activeSlice: null,
        activeTask: null,
        registry: [{ id: "M004", title: "Milestone 4", status: "active" }],
        recentDecisions: [],
        blockers: [],
        nextAction: "",
        progress: { milestones: { done: 0, total: 1 } },
      } as any,
      mid: "M004",
      midTitle: "Milestone 4",
      isRetry: false,
      previousTier: undefined,
    },
    { consecutiveFinalizeTimeouts: 0 },
  );

  const runtime = readUnitRuntimeRecord(basePath, "complete-milestone", "M004");

  assert.equal(result.action, "break");
  assert.equal((result as any).reason, "unit-aborted-pause");
  assert.equal(runtime?.phase, "paused");
  assert.equal(runtime?.lastProgressKind, "unit-aborted-pause");
});

test("runUnitPhase routes transient usage-limit cancellations through credential cooldown", async (t) => {
  _resetPendingResolve();

  const basePath = makeLoopTestBase("gsd-provider-resume-");
  t.after(() => {
    _resetPendingResolve();
    rmSync(basePath, { recursive: true, force: true });
  });

  const originalSetTimeout = globalThis.setTimeout;
  const timers: Array<{ fn: () => void; delay: number }> = [];
  globalThis.setTimeout = ((fn: () => void, delay?: number) => {
    timers.push({ fn, delay: delay ?? 0 });
    return 0 as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;

  try {
    const notifications: Array<{ message: string; level?: string }> = [];
    const ctx = {
      ...makeMockCtx(),
      ui: {
        notify: (message: string, level?: string) => {
          notifications.push({ message, level });
        },
        setStatus: () => {},
        setWorkingMessage: () => {},
      },
      sessionManager: {
        getEntries: () => [],
      },
      modelRegistry: {
        getProviderAuthMode: () => undefined,
        isProviderRequestReady: () => true,
      },
    } as any;
    const pi = {
      ...makeMockPi(),
      sendMessage: () => {
        queueMicrotask(() => resolveAgentEndCancelled({
          message: "Provider error: Codex usage_limit_reached: The usage limit has been reached",
          category: "provider",
          isTransient: true,
          retryAfterMs: 30_000,
        }));
      },
    } as any;
    const s = makeLoopSession({
      basePath,
      canonicalProjectRoot: basePath,
      originalBasePath: basePath,
    });
    const deps = makeMockDeps();
    let seq = 0;

    const result = await runUnitPhase(
      { ctx, pi, s, deps, prefs: undefined, iteration: 1, flowId: "flow-provider-resume", nextSeq: () => ++seq },
      {
        unitType: "execute-task",
        unitId: "M001/S01/T01",
        prompt: "do work",
        finalPrompt: "do work",
        pauseAfterUatDispatch: false,
        state: {
          phase: "executing",
          activeMilestone: { id: "M001", title: "Milestone" },
          activeSlice: { id: "S01", title: "Slice" },
          activeTask: { id: "T01", title: "Task" },
          registry: [{ id: "M001", title: "Milestone", status: "active" }],
          recentDecisions: [],
          blockers: [],
          nextAction: "",
          progress: { milestones: { done: 0, total: 1 } },
          requirements: { active: 0, validated: 0, deferred: 0, outOfScope: 0, blocked: 0, total: 0 },
        } as any,
        mid: "M001",
        midTitle: "Milestone",
        isRetry: false,
        previousTier: undefined,
      },
      { consecutiveFinalizeTimeouts: 0 },
    );

    assert.deepEqual(result, {
      action: "retry",
      reason: "credential-cooldown",
      data: { retryAfterMs: 30_000 },
    });
    assert.equal(deps.callLog.includes("pauseAuto"), false);
    assert.equal(timers.some((timer) => timer.delay === 30_000), false, "the auto loop owns the bounded cooldown wait");
    assert.equal(notifications.some((n) => /pausing|provider error/i.test(n.message)), false, "no provider pause is announced for a bounded cooldown");
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }
});

test("runUnitPhase pauses ghost completions before closeout and finalize side effects", async (t) => {
  _resetPendingResolve();

  const basePath = makeLoopTestBase("gsd-ghost-completion-");
  t.after(() => {
    _resetPendingResolve();
    rmSync(basePath, { recursive: true, force: true });
  });

  let closeoutCalls = 0;
  let preVerificationCalls = 0;
  let postVerificationCalls = 0;
  const journalEvents: any[] = [];
  const deps = makeMockDeps({
    closeoutUnit: async () => {
      closeoutCalls++;
    },
    postUnitPreVerification: async () => {
      preVerificationCalls++;
      return "continue";
    },
    postUnitPostVerification: async () => {
      postVerificationCalls++;
      return "continue";
    },
    emitJournalEvent: (event: any) => {
      journalEvents.push(event);
    },
  });
  const ctx = {
    ...makeMockCtx(),
    ui: {
      notify: () => {},
      setStatus: () => {},
      setWorkingMessage: () => {},
    },
    sessionManager: {
      getEntries: () => [],
    },
    modelRegistry: {
      getProviderAuthMode: () => undefined,
      isProviderRequestReady: () => true,
    },
  } as any;
  const pi = {
    ...makeMockPi(),
    sendMessage: () => {
      queueMicrotask(() => resolveAgentEnd({ messages: [] }));
    },
  } as any;
  const s = makeLoopSession({
    basePath,
    canonicalProjectRoot: basePath,
    originalBasePath: basePath,
  });
  let seq = 0;

  const result = await runUnitPhase(
    { ctx, pi, s, deps, prefs: undefined, iteration: 1, flowId: "flow-ghost", nextSeq: () => ++seq },
    {
      unitType: "execute-task",
      unitId: "M001/S01/T01",
      prompt: "do work",
      finalPrompt: "do work",
      pauseAfterUatDispatch: false,
      state: {
        phase: "executing",
        activeMilestone: { id: "M001", title: "Milestone" },
        activeSlice: { id: "S01", title: "Slice" },
        activeTask: { id: "T01", title: "Task" },
        registry: [{ id: "M001", title: "Milestone", status: "active" }],
        recentDecisions: [],
        blockers: [],
        nextAction: "",
        progress: { milestones: { done: 0, total: 1 } },
        requirements: { active: 0, validated: 0, deferred: 0, outOfScope: 0, blocked: 0, total: 0 },
      } as any,
      mid: "M001",
      midTitle: "Milestone",
      isRetry: false,
      previousTier: undefined,
    },
    { consecutiveFinalizeTimeouts: 0 },
  );

  assert.equal(result.action, "break");
  assert.equal((result as any).reason, "ghost-completion");
  assert.equal(deps.callLog.includes("pauseAuto"), true);
  assert.equal(closeoutCalls, 0);
  assert.equal(preVerificationCalls, 0);
  assert.equal(postVerificationCalls, 0);
  assert.equal(s.currentUnit, null);
  assert.ok(
    journalEvents.some((event) =>
      event.eventType === "unit-end" &&
      event.data?.status === "cancelled" &&
      event.data?.errorContext?.message.includes("stale ghost completion")
    ),
    "ghost completion should emit a cancelled unit-end",
  );
});

test("runUnitPhase records failed routing outcome when expected artifact is missing", async (t) => {
  _resetPendingResolve();

  const basePath = makeLoopTestBase("gsd-routing-artifact-missing-");
  t.after(() => {
    _resetPendingResolve();
    rmSync(basePath, { recursive: true, force: true });
  });

  const recordedOutcomes: Array<{ unitType: string; tier: string; success: boolean }> = [];
  const deps = makeMockDeps({
    selectAndApplyModel: async () => ({
      routing: { tier: "light" } as any,
      appliedModel: null,
    }),
    recordOutcome: (unitType: string, tier: string, success: boolean) => {
      recordedOutcomes.push({ unitType, tier, success });
    },
  });
  const ctx = {
    ...makeMockCtx(),
    ui: {
      notify: () => {},
      setStatus: () => {},
      setWorkingMessage: () => {},
    },
    sessionManager: {
      getEntries: () => [],
    },
    modelRegistry: {
      getProviderAuthMode: () => undefined,
      isProviderRequestReady: () => true,
    },
  } as any;
  const pi = {
    ...makeMockPi(),
    sendMessage: () => {
      queueMicrotask(() => resolveAgentEnd({ messages: [{ role: "assistant" }] }));
    },
  } as any;
  const s = makeLoopSession({
    basePath,
    canonicalProjectRoot: basePath,
    originalBasePath: basePath,
  });
  let seq = 0;

  const result = await runUnitPhase(
    { ctx, pi, s, deps, prefs: undefined, iteration: 1, flowId: "flow-routing-outcome", nextSeq: () => ++seq },
    {
      unitType: "execute-task",
      unitId: "M001/S01/T01",
      prompt: "do work",
      finalPrompt: "do work",
      pauseAfterUatDispatch: false,
      state: {
        phase: "executing",
        activeMilestone: { id: "M001", title: "Milestone" },
        activeSlice: { id: "S01", title: "Slice" },
        activeTask: { id: "T01", title: "Task" },
        registry: [{ id: "M001", title: "Milestone", status: "active" }],
        recentDecisions: [],
        blockers: [],
        nextAction: "",
        progress: { milestones: { done: 0, total: 1 } },
        requirements: { active: 0, validated: 0, deferred: 0, outOfScope: 0, blocked: 0, total: 0 },
      } as any,
      mid: "M001",
      midTitle: "Milestone",
      isRetry: false,
      previousTier: undefined,
    },
    { consecutiveFinalizeTimeouts: 0 },
  );

  assert.equal(result.action, "next");
  assert.deepEqual(
    recordedOutcomes,
    [{ unitType: "execute-task", tier: "light", success: false }],
    "routing history must treat missing artifacts as failed outcomes so retries can escalate",
  );
});

test("runUnitPhase execute-task retry prompt instructs gsd_task_complete instead of manual summary writes", async (t) => {
  _resetPendingResolve();

  const basePath = makeLoopTestBase("gsd-execute-task-retry-prompt-");
  t.after(() => {
    _resetPendingResolve();
    rmSync(basePath, { recursive: true, force: true });
  });

  const deps = makeMockDeps({
    getDeepDiagnostic: () => "diagnostic: missing artifact",
    selectAndApplyModel: async () => ({ routing: null, appliedModel: null }),
  });
  const ctx = {
    ...makeMockCtx(),
    ui: {
      notify: () => {},
      setStatus: () => {},
      setWorkingMessage: () => {},
    },
    sessionManager: {
      getEntries: () => [],
    },
    modelRegistry: {
      getProviderAuthMode: () => undefined,
      isProviderRequestReady: () => true,
    },
  } as any;
  const pi = {
    ...makeMockPi(),
    sendMessage: (...args: unknown[]) => {
      pi.calls.push(args);
      queueMicrotask(() => resolveAgentEnd({ messages: [{ role: "assistant" }] }));
    },
  } as any;
  const s = makeLoopSession({
    basePath,
    canonicalProjectRoot: basePath,
    originalBasePath: basePath,
    unitDispatchCount: new Map([["execute-task/M001/S01/T01", 1]]),
  });
  let seq = 0;

  await runUnitPhase(
    { ctx, pi, s, deps, prefs: undefined, iteration: 1, flowId: "flow-execute-task-retry-prompt", nextSeq: () => ++seq },
    {
      unitType: "execute-task",
      unitId: "M001/S01/T01",
      prompt: "do work",
      finalPrompt: "do work",
      pauseAfterUatDispatch: false,
      state: {
        phase: "executing",
        activeMilestone: { id: "M001", title: "Milestone" },
        activeSlice: { id: "S01", title: "Slice" },
        activeTask: { id: "T01", title: "Task" },
        registry: [{ id: "M001", title: "Milestone", status: "active" }],
        recentDecisions: [],
        blockers: [],
        nextAction: "",
        progress: { milestones: { done: 0, total: 1 } },
        requirements: { active: 0, validated: 0, deferred: 0, outOfScope: 0, blocked: 0, total: 0 },
      } as any,
      mid: "M001",
      midTitle: "Milestone",
      isRetry: false,
      previousTier: undefined,
    },
    { consecutiveFinalizeTimeouts: 0 },
  );

  const dispatchedPrompt = pi.calls[0]?.[0]?.content;
  assert.equal(typeof dispatchedPrompt, "string");
  assert.match(dispatchedPrompt, /Call `gsd_task_complete`/);
  assert.match(dispatchedPrompt, /Do NOT manually write this file/);
  assert.match(dispatchedPrompt, /milestoneId/i);
  assert.match(dispatchedPrompt, /sliceId/i);
  assert.match(dispatchedPrompt, /taskId/i);
  assert.doesNotMatch(dispatchedPrompt, /Fix whatever went wrong and make sure you write the required file this time/);
});

test("runUnitPhase non-execute-task retry prompt keeps generic required-file guidance", async (t) => {
  _resetPendingResolve();

  const basePath = makeLoopTestBase("gsd-non-execute-retry-prompt-");
  t.after(() => {
    _resetPendingResolve();
    rmSync(basePath, { recursive: true, force: true });
  });

  const deps = makeMockDeps({
    getDeepDiagnostic: () => "diagnostic: missing artifact",
    selectAndApplyModel: async () => ({ routing: null, appliedModel: null }),
    resolveDispatch: async () => ({
      action: "dispatch" as const,
      unitType: "plan-slice",
      unitId: "M001/S01",
      prompt: "plan work",
    }),
  });
  const ctx = {
    ...makeMockCtx(),
    ui: {
      notify: () => {},
      setStatus: () => {},
      setWorkingMessage: () => {},
    },
    sessionManager: {
      getEntries: () => [],
    },
    modelRegistry: {
      getProviderAuthMode: () => undefined,
      isProviderRequestReady: () => true,
    },
  } as any;
  const pi = {
    ...makeMockPi(),
    sendMessage: (...args: unknown[]) => {
      pi.calls.push(args);
      queueMicrotask(() => resolveAgentEnd({ messages: [{ role: "assistant" }] }));
    },
  } as any;
  const s = makeLoopSession({
    basePath,
    canonicalProjectRoot: basePath,
    originalBasePath: basePath,
    unitDispatchCount: new Map([["plan-slice/M001/S01", 1]]),
  });
  let seq = 0;

  await runUnitPhase(
    { ctx, pi, s, deps, prefs: undefined, iteration: 1, flowId: "flow-non-execute-retry-prompt", nextSeq: () => ++seq },
    {
      unitType: "plan-slice",
      unitId: "M001/S01",
      prompt: "plan work",
      finalPrompt: "plan work",
      pauseAfterUatDispatch: false,
      state: {
        phase: "executing",
        activeMilestone: { id: "M001", title: "Milestone" },
        activeSlice: { id: "S01", title: "Slice" },
        activeTask: { id: "T01", title: "Task" },
        registry: [{ id: "M001", title: "Milestone", status: "active" }],
        recentDecisions: [],
        blockers: [],
        nextAction: "",
        progress: { milestones: { done: 0, total: 1 } },
        requirements: { active: 0, validated: 0, deferred: 0, outOfScope: 0, blocked: 0, total: 0 },
      } as any,
      mid: "M001",
      midTitle: "Milestone",
      isRetry: false,
      previousTier: undefined,
    },
    { consecutiveFinalizeTimeouts: 0 },
  );

  const dispatchedPrompt = pi.calls[0]?.[0]?.content;
  assert.equal(typeof dispatchedPrompt, "string");
  assert.match(dispatchedPrompt, /Fix whatever went wrong and make sure you write the required file this time/);
  assert.doesNotMatch(dispatchedPrompt, /Call `gsd_task_complete`/);
  assert.doesNotMatch(dispatchedPrompt, /Do NOT manually write this file/);
});

test("resolveAgentEndCancelled without args produces no errorContext field", async () => {
  _resetPendingResolve();

  const { _setCurrentResolve } = await import("../auto/resolve.js");

  const p = new Promise<UnitResult>((r) => {
    _setCurrentResolve(r);
  });

  resolveAgentEndCancelled();

  const resolved = await p;
  assert.equal(resolved.status, "cancelled");
  assert.equal(resolved.errorContext, undefined, "errorContext must not be present when no args passed");
});

test("resolveAgentEndCancelled queues cancellation that arrives during session switch", () => {
  _resetPendingResolve();

  _setSessionSwitchInFlight(true);
  const resolved = resolveAgentEndCancelled({
    message: "Claude Code process aborted by user",
    category: "aborted",
    isTransient: false,
  });

  assert.equal(resolved, false);
  const pending = _consumePendingSwitchCancellation();
  assert.ok(pending?.errorContext, "queued cancellation should preserve errorContext");
  assert.equal(pending.errorContext.category, "aborted");
  assert.equal(pending.errorContext.message, "Claude Code process aborted by user");
  assert.equal(_consumePendingSwitchCancellation(), null);
  _resetPendingResolve();
});

test("session-switch abort grace window is short-lived and resettable", () => {
  _resetPendingResolve();

  _markSessionSwitchAbortGraceWindow(1_000);

  assert.equal(isSessionSwitchAbortGraceActive(Date.now()), true);
  assert.equal(isSessionSwitchAbortGraceActive(Date.now() + 10_000), false);

  _clearSessionSwitchAbortGraceWindow();
  assert.equal(isSessionSwitchAbortGraceActive(), false);
});

// ─── #1571: artifact verification retry ──────────────────────────────────────

test("autoLoop re-iterates when postUnitPreVerification returns retry (#1571)", async () => {
  _resetPendingResolve();
  mock.timers.enable({ apis: ["Date", "setTimeout"], now: 30_000 });

  try {
    const ctx = makeMockCtx();
    ctx.ui.setStatus = () => {};
    const pi = makeMockPi();
    const s = makeLoopSession();

    let preVerifyCallCount = 0;
    const currentUnitSnapshotsAtPreVerify: Array<{ type: string; id: string; startedAt: number } | null> = [];
    // Pre-queued responses: first call returns "retry", second returns "continue"
    const preVerifyResponses = ["retry", "continue"] as const;

    const deps = makeMockDeps({
      deriveState: async () => {
        deps.callLog.push("deriveState");
        return {
          phase: "executing",
          activeMilestone: { id: "M001", title: "Test", status: "active" },
          activeSlice: { id: "S01", title: "Slice 1" },
          activeTask: { id: "T01" },
          registry: [{ id: "M001", status: "active" }],
          blockers: [],
        } as any;
      },
      postUnitPreVerification: async () => {
        deps.callLog.push("postUnitPreVerification");
        currentUnitSnapshotsAtPreVerify.push(s.currentUnit);
        const response = preVerifyResponses[preVerifyCallCount++] ?? "continue";
        if (response === "retry") {
          s.pendingVerificationRetry = {
            unitId: "M001/S01/T01",
            failureContext: "missing artifact",
            attempt: 1,
          };
        }
        return response;
      },
      postUnitPostVerification: async () => {
        deps.callLog.push("postUnitPostVerification");
        s.active = false;
        return "continue" as const;
      },
    });

    const loopPromise = autoLoop(ctx, pi, s, deps);

    await waitForMicrotasks(() => pi.calls.length === 1, "first dispatch");
    resolveAgentEnd(makeEvent());

    await drainMicrotasks(100);
    mock.timers.tick(30_000);
    await waitForMicrotasks(() => pi.calls.length === 2, "retry dispatch");
    resolveAgentEnd(makeEvent());

    await loopPromise;

    assert.equal(preVerifyCallCount, 2, "preVerification should be called twice");
    assert.deepEqual(
      currentUnitSnapshotsAtPreVerify.map((unit) => unit ? `${unit.type}:${unit.id}` : null),
      ["execute-task:M001/S01/T01", "execute-task:M001/S01/T01"],
      "preVerification needs currentUnit so closeout can commit and sync the unit that just finished",
    );
    assert.ok(
      (currentUnitSnapshotsAtPreVerify[1]?.startedAt ?? 0) > (currentUnitSnapshotsAtPreVerify[0]?.startedAt ?? 0),
      "retry dispatch should get a fresh currentUnit timestamp, not reuse stale retry scope",
    );

    const postVerifyCalls = deps.callLog.filter(
      (c: string) => c === "runPostUnitVerification",
    );
    const postPostVerifyCalls = deps.callLog.filter(
      (c: string) => c === "postUnitPostVerification",
    );

    assert.equal(postVerifyCalls.length, 1, "runPostUnitVerification should only be called once");
    assert.equal(postPostVerifyCalls.length, 1, "postUnitPostVerification should only be called once");
  } finally {
    mock.timers.reset();
  }
});

// ─── stopAuto unitPromise leak regression (#1799) ────────────────────────────

test("resolveAgentEnd unblocks pending runUnit when called before session reset (#1799)", async () => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  const pi = makeMockPi();
  const s = makeMockSession();

  const resultPromise = runUnit(ctx, pi, s, "task", "T01", "do work");

  await new Promise((r) => setTimeout(r, 10));

  resolveAgentEnd({ messages: [] });
  _resetPendingResolve();
  s.active = false;

  const result = await resultPromise;
  assert.equal(result.status, "completed", "runUnit should resolve, not hang");
});

// ─── Zero tool-call hallucination guard (#1833) ───────────────────────────

test("autoLoop rejects execute-task with 0 tool calls as hallucinated (#1833)", async () => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  ctx.sessionManager = { getSessionFile: () => "/tmp/session.json" };
  const pi = makeMockPi();

  let closeoutCount = 0;
  const notifications: string[] = [];
  ctx.ui.notify = (msg: string) => { notifications.push(msg); };

  const s = makeLoopSession();

  // Mock ledger: execute-task completed with 0 tool calls
  const mockLedger = {
    version: 1,
    projectStartedAt: Date.now(),
    units: [] as any[],
  };

  const deps = makeMockDeps({
    deriveState: async () => {
      deps.callLog.push("deriveState");
      return {
        phase: "executing",
        activeMilestone: { id: "M001", title: "Test", status: "active" },
        activeSlice: { id: "S01", title: "Slice 1" },
        activeTask: { id: "T01" },
        registry: [{ id: "M001", status: "active" }],
        blockers: [],
      } as any;
    },
    resolveDispatch: async () => {
      deps.callLog.push("resolveDispatch");
      return {
        action: "dispatch" as const,
        unitType: "execute-task",
        unitId: "M001/S01/T01",
        prompt: "implement the feature",
      };
    },
    closeoutUnit: async () => {
      closeoutCount++;
      // Simulate snapshotUnitMetrics adding a 0-toolCalls entry to ledger
      mockLedger.units.push({
        type: "execute-task",
        id: "M001/S01/T01",
        startedAt: s.currentUnit?.startedAt ?? Date.now(),
        toolCalls: 0,
        assistantMessages: 1,
        tokens: { input: 100, output: 200, total: 300, cacheRead: 0, cacheWrite: 0 },
        cost: 0.50,
      });
      if (closeoutCount >= 2) s.active = false;
    },
    getLedger: () => mockLedger,
  });

  const loopPromise = autoLoop(ctx, pi, s, deps);

  // First iteration: execute-task with 0 tool calls → rejected
  await new Promise((r) => setTimeout(r, 50));
  resolveAgentEnd(makeEvent());

  // Second iteration: same task re-dispatched, this time with tool calls
  await new Promise((r) => setTimeout(r, 50));
  mockLedger.units.length = 0; // clear previous entry
  (deps as any).closeoutUnit = async () => {
    closeoutCount++;
    mockLedger.units.push({
      type: "execute-task",
      id: "M001/S01/T01",
      startedAt: s.currentUnit?.startedAt ?? Date.now(),
      toolCalls: 5,
      assistantMessages: 3,
      tokens: { input: 500, output: 800, total: 1300, cacheRead: 0, cacheWrite: 0 },
      cost: 1.00,
    });
    if (closeoutCount >= 2) s.active = false;
  };
  resolveAgentEnd(makeEvent());

  await loopPromise;

  // The task should NOT have been added to completedUnits on the first iteration
  // (0 tool calls), but SHOULD be added on the second iteration (5 tool calls)
  const warningNotification = notifications.find(
    (n) => n.includes("0 tool calls") && n.includes("context exhaustion"),
  );
  assert.ok(
    warningNotification,
    "should notify about 0 tool calls context exhaustion",
  );

  // Verify deriveState was called at least twice (two iterations)
  const deriveCount = deps.callLog.filter((c) => c === "deriveState").length;
  assert.ok(
    deriveCount >= 2,
    `deriveState should be called at least 2 times for retry (got ${deriveCount})`,
  );
  assert.equal(
    deps.callLog.filter((c) => c === "postUnitPreVerification").length,
    1,
    "zero-tool retry should bypass finalize on the failed iteration",
  );
});

test("runUnitPhase retries 0-tool units with ordinary network-related assistant text", async (t) => {
  _resetPendingResolve();

  const basePath = makeLoopTestBase("gsd-zero-tool-network-text-");
  t.after(() => {
    rmSync(basePath, { recursive: true, force: true });
  });

  const ctx = {
    ...makeMockCtx(),
    ui: {
      notify: () => {},
      setStatus: () => {},
      setWorkingMessage: () => {},
    },
    sessionManager: {
      getEntries: () => [],
    },
    modelRegistry: {
      getProviderAuthMode: () => undefined,
      isProviderRequestReady: () => true,
    },
  } as any;
  const pi = {
    ...makeMockPi(),
    sendMessage: () => {
      queueMicrotask(() => resolveAgentEnd(makeEvent([
        {
          role: "assistant",
          content: [
            { type: "text", text: "Error: I'll investigate the network error handling next." },
          ],
        },
      ])));
    },
  } as any;
  const s = makeLoopSession({
    basePath,
    canonicalProjectRoot: basePath,
    originalBasePath: basePath,
  });
  const mockLedger = {
    version: 1,
    projectStartedAt: Date.now(),
    units: [] as any[],
  };
  const deps = makeMockDeps({
    closeoutUnit: async () => {
      mockLedger.units.push({
        type: "execute-task",
        id: "M001/S01/T01",
        startedAt: s.currentUnit?.startedAt ?? Date.now(),
        toolCalls: 0,
        assistantMessages: 1,
        tokens: { input: 100, output: 20, total: 120, cacheRead: 0, cacheWrite: 0 },
        cost: 0.01,
      });
    },
    getLedger: () => mockLedger,
  });
  let seq = 0;

  const result = await runUnitPhase(
    { ctx, pi, s, deps, prefs: undefined, iteration: 1, flowId: "flow-zero-tool-network-text", nextSeq: () => ++seq },
    {
      unitType: "execute-task",
      unitId: "M001/S01/T01",
      prompt: "do work",
      finalPrompt: "do work",
      pauseAfterUatDispatch: false,
      state: {
        phase: "executing",
        activeMilestone: { id: "M001", title: "Milestone" },
        activeSlice: { id: "S01", title: "Slice" },
        activeTask: { id: "T01", title: "Task" },
        registry: [{ id: "M001", title: "Milestone", status: "active" }],
        recentDecisions: [],
        blockers: [],
        nextAction: "",
        progress: { milestones: { done: 0, total: 1 } },
        requirements: { active: 0, validated: 0, deferred: 0, outOfScope: 0, blocked: 0, total: 0 },
      } as any,
      mid: "M001",
      midTitle: "Milestone",
      isRetry: false,
      previousTier: undefined,
    },
    { consecutiveFinalizeTimeouts: 0 },
  );

  assert.equal(result.action, "retry");
  assert.equal((result as any).reason, "zero-tool-calls");
  assert.equal(deps.callLog.includes("pauseAuto"), false);
});

test("runUnitPhase pauses 0-tool units with pseudo tool-call text as serialization drift", async (t) => {
  _resetPendingResolve();

  const basePath = makeLoopTestBase("gsd-zero-tool-pseudo-tool-");
  t.after(() => {
    rmSync(basePath, { recursive: true, force: true });
  });

  const notifications: string[] = [];
  const ctx = {
    ...makeMockCtx(),
    ui: {
      notify: (msg: string) => { notifications.push(msg); },
      setStatus: () => {},
      setWorkingMessage: () => {},
    },
    sessionManager: {
      getEntries: () => [],
    },
    modelRegistry: {
      getProviderAuthMode: () => undefined,
      isProviderRequestReady: () => true,
    },
  } as any;
  const pi = {
    ...makeMockPi(),
    sendMessage: () => {
      queueMicrotask(() => resolveAgentEnd(makeEvent([
        {
          role: "assistant",
          content: [
            {
              type: "text",
              text: 'bash<arg_key>command</arg_key><arg_value>ls -la /tmp && echo "---SRC---"</arg_value></tool_call>',
            },
          ],
        },
      ])));
    },
  } as any;
  const s = makeLoopSession({
    basePath,
    canonicalProjectRoot: basePath,
    originalBasePath: basePath,
  });
  const mockLedger = {
    version: 1,
    projectStartedAt: Date.now(),
    units: [] as any[],
  };
  const deps = makeMockDeps({
    closeoutUnit: async () => {
      mockLedger.units.push({
        type: "execute-task",
        id: "M001/S01/T01",
        startedAt: s.currentUnit?.startedAt ?? Date.now(),
        toolCalls: 0,
        assistantMessages: 1,
        tokens: { input: 100, output: 20, total: 120, cacheRead: 0, cacheWrite: 0 },
        cost: 0.01,
      });
    },
    getLedger: () => mockLedger,
  });
  let seq = 0;

  const result = await runUnitPhase(
    { ctx, pi, s, deps, prefs: undefined, iteration: 1, flowId: "flow-zero-tool-pseudo-tool", nextSeq: () => ++seq },
    {
      unitType: "execute-task",
      unitId: "M001/S01/T01",
      prompt: "do work",
      finalPrompt: "do work",
      pauseAfterUatDispatch: false,
      state: {
        phase: "executing",
        activeMilestone: { id: "M001", title: "Milestone" },
        activeSlice: { id: "S01", title: "Slice" },
        activeTask: { id: "T01", title: "Task" },
        registry: [{ id: "M001", title: "Milestone", status: "active" }],
        recentDecisions: [],
        blockers: [],
        nextAction: "",
        progress: { milestones: { done: 0, total: 1 } },
        requirements: { active: 0, validated: 0, deferred: 0, outOfScope: 0, blocked: 0, total: 0 },
      } as any,
      mid: "M001",
      midTitle: "Milestone",
      isRetry: false,
      previousTier: undefined,
    },
    { consecutiveFinalizeTimeouts: 0 },
  );

  assert.equal(result.action, "break");
  assert.equal((result as any).reason, "zero-tool-serialization-drift");
  assert.equal(deps.callLog.includes("pauseAuto"), true);
  assert.equal(
    readUnitBudget(s.unclaimedUnitBudgets, { unitType: "execute-task", unitId: "M001/S01/T01", kind: "zero-tool" }),
    0,
  );
  assert.ok(
    notifications.some((msg) => msg.includes("serialization drift") && msg.includes("bash<arg_key>command")),
    "serialization drift notification should include a snippet of the pseudo tool-call text",
  );
  assert.ok(
    !notifications.some((msg) => msg.includes("context exhaustion")),
    "pseudo tool-call text should not be labeled as context exhaustion",
  );
});

test("runUnitPhase pauses auto-mode when zero-tool-call retry is exhausted", async (t) => {
  _resetPendingResolve();

  const basePath = makeLoopTestBase("gsd-zero-tool-exhausted-");
  t.after(() => {
    rmSync(basePath, { recursive: true, force: true });
  });

  const ctx = {
    ...makeMockCtx(),
    ui: {
      notify: () => {},
      setStatus: () => {},
      setWorkingMessage: () => {},
    },
    sessionManager: {
      getEntries: () => [],
    },
    modelRegistry: {
      getProviderAuthMode: () => undefined,
      isProviderRequestReady: () => true,
    },
  } as any;
  const pi = {
    ...makeMockPi(),
    sendMessage: () => {
      queueMicrotask(() => resolveAgentEnd(makeEvent([
        {
          role: "assistant",
          content: [
            { type: "text", text: "Error: I'll investigate the network error handling next." },
          ],
        },
      ])));
    },
  } as any;
  const s = makeLoopSession({
    basePath,
    canonicalProjectRoot: basePath,
    originalBasePath: basePath,
  });
  // Pre-seed counter at MAX_ZERO_TOOL_RETRIES so the next zero-tool turn exhausts the cap
  spendUnitBudget(s.unclaimedUnitBudgets, { unitType: "execute-task", unitId: "M001/S01/T01", kind: "zero-tool" });

  const mockLedger = {
    version: 1,
    projectStartedAt: Date.now(),
    units: [] as any[],
  };
  const deps = makeMockDeps({
    closeoutUnit: async () => {
      mockLedger.units.push({
        type: "execute-task",
        id: "M001/S01/T01",
        startedAt: s.currentUnit?.startedAt ?? Date.now(),
        toolCalls: 0,
        assistantMessages: 1,
        tokens: { input: 100, output: 20, total: 120, cacheRead: 0, cacheWrite: 0 },
        cost: 0.01,
      });
    },
    getLedger: () => mockLedger,
  });
  let seq = 0;

  const result = await runUnitPhase(
    { ctx, pi, s, deps, prefs: undefined, iteration: 1, flowId: "flow-zero-tool-exhausted", nextSeq: () => ++seq },
    {
      unitType: "execute-task",
      unitId: "M001/S01/T01",
      prompt: "do work",
      finalPrompt: "do work",
      pauseAfterUatDispatch: false,
      state: {
        phase: "executing",
        activeMilestone: { id: "M001", title: "Milestone" },
        activeSlice: { id: "S01", title: "Slice" },
        activeTask: { id: "T01", title: "Task" },
        registry: [{ id: "M001", title: "Milestone", status: "active" }],
        recentDecisions: [],
        blockers: [],
        nextAction: "",
        progress: { milestones: { done: 0, total: 1 } },
        requirements: { active: 0, validated: 0, deferred: 0, outOfScope: 0, blocked: 0, total: 0 },
      } as any,
      mid: "M001",
      midTitle: "Milestone",
      isRetry: false,
      previousTier: undefined,
    },
    { consecutiveFinalizeTimeouts: 0 },
  );

  assert.equal(result.action, "break");
  assert.equal((result as any).reason, "zero-tool-calls-exhausted");
  assert.equal(deps.callLog.includes("pauseAuto"), true);
});

const RESEARCH_SLICE_ZERO_TOOL = { unitType: "research-slice", unitId: "M001/S01", kind: "zero-tool" } as const;

/**
 * Run one turn of a claimed research-slice unit whose dispatch row already
 * holds one used zero-tool retry. The process that used it is gone, so the
 * session is new and only the row holds the count.
 */
async function runClaimedResearchSliceWithUsedZeroToolRetry(
  t: TestContext,
  turn: { toolCalls: number; assistantText: string; researchSaved: boolean },
) {
  _resetPendingResolve();

  const ctx = {
    ...makeMockCtx(),
    ui: {
      notify: () => {},
      setStatus: () => {},
      setWorkingMessage: () => {},
    },
    sessionManager: {
      getEntries: () => [],
    },
    modelRegistry: {
      getProviderAuthMode: () => undefined,
      isProviderRequestReady: () => true,
    },
  } as any;
  const pi = {
    ...makeMockPi(),
    sendMessage: () => {
      queueMicrotask(() => resolveAgentEnd(makeEvent([
        {
          role: "assistant",
          content: [
            { type: "text", text: turn.assistantText },
          ],
        },
      ])));
    },
  } as any;
  const s = makeLoopSession();
  s.canonicalProjectRoot = s.basePath;
  s.originalBasePath = s.basePath;
  openLoopDatabase(t, s);
  insertMilestone({ id: "M001", title: "Milestone", status: "active" });
  insertSlice({ id: "S01", milestoneId: "M001", title: "Slice", status: "pending" });
  const workerId = registerAutoWorker({ projectRootRealpath: s.basePath });
  const lease = claimMilestoneLease(workerId, "M001");
  assert.equal(lease.ok, true);
  if (!lease.ok) throw new Error("expected test lease");
  const claim = recordDispatchClaim({
    traceId: "flow-zero-tool-restart",
    workerId,
    milestoneLeaseToken: lease.token,
    milestoneId: "M001",
    sliceId: "S01",
    unitType: "research-slice",
    unitId: "M001/S01",
  });
  assert.equal(claim.ok, true);
  spendUnitBudget(new Map<string, number>(), RESEARCH_SLICE_ZERO_TOOL);
  if (turn.researchSaved) {
    // The saved RESEARCH row is the unit's result (no RESEARCH file is written).
    insertArtifact({
      path: "milestones/M001/slices/S01/S01-RESEARCH.md",
      artifact_type: "RESEARCH",
      milestone_id: "M001",
      slice_id: "S01",
      task_id: null,
      full_content: "# Research\n",
    });
  }

  const mockLedger = {
    version: 1,
    projectStartedAt: Date.now(),
    units: [] as any[],
  };
  const deps = makeMockDeps({
    closeoutUnit: async () => {
      mockLedger.units.push({
        type: "research-slice",
        id: "M001/S01",
        startedAt: s.currentUnit?.startedAt ?? Date.now(),
        toolCalls: turn.toolCalls,
        assistantMessages: 1,
        tokens: { input: 100, output: 20, total: 120, cacheRead: 0, cacheWrite: 0 },
        cost: 0.01,
      });
    },
    getLedger: () => mockLedger,
  });
  let seq = 0;

  const result = await runUnitPhase(
    { ctx, pi, s, deps, prefs: undefined, iteration: 1, flowId: "flow-zero-tool-restart", nextSeq: () => ++seq },
    {
      unitType: "research-slice",
      unitId: "M001/S01",
      prompt: "do research",
      finalPrompt: "do research",
      pauseAfterUatDispatch: false,
      state: {
        phase: "researching",
        activeMilestone: { id: "M001", title: "Milestone" },
        activeSlice: { id: "S01", title: "Slice" },
        activeTask: null,
        registry: [{ id: "M001", title: "Milestone", status: "active" }],
        recentDecisions: [],
        blockers: [],
        nextAction: "",
        progress: { milestones: { done: 0, total: 1 } },
        requirements: { active: 0, validated: 0, deferred: 0, outOfScope: 0, blocked: 0, total: 0 },
      } as any,
      mid: "M001",
      midTitle: "Milestone",
      isRetry: false,
      previousTier: undefined,
    },
    { consecutiveFinalizeTimeouts: 0 },
  );

  // Read the count as the next process does: from the database file.
  closeDatabase();
  openDatabase(join(s.basePath, ".gsd", "gsd.db"));
  const zeroToolBudgetUsed = readUnitBudget(new Map<string, number>(), RESEARCH_SLICE_ZERO_TOOL);
  return { result, deps, zeroToolBudgetUsed };
}

test("runUnitPhase continues the zero-tool budget of a claimed research unit after a restart", async (t) => {
  const { result, deps, zeroToolBudgetUsed } = await runClaimedResearchSliceWithUsedZeroToolRetry(t, {
    toolCalls: 0,
    assistantText: "Error: I'll investigate the network error handling next.",
    researchSaved: false,
  });

  assert.equal(result.action, "break");
  assert.equal((result as any).reason, "zero-tool-calls-exhausted");
  assert.equal(deps.callLog.includes("pauseAuto"), true);
  assert.equal(zeroToolBudgetUsed, 0, "the resume after this pause starts a new budget");
});

test("runUnitPhase gives a claimed research unit a full zero-tool budget again when its artifact verifies", async (t) => {
  const { result, deps, zeroToolBudgetUsed } = await runClaimedResearchSliceWithUsedZeroToolRetry(t, {
    toolCalls: 3,
    assistantText: "Research saved.",
    researchSaved: true,
  });

  assert.equal(result.action, "next");
  assert.equal(deps.callLog.includes("pauseAuto"), false);
  assert.equal(zeroToolBudgetUsed, 0, "the stored count must not outlive the verified turn");
});

test("autoLoop pauses user-driven deep question instead of flagging 0 tool calls", async () => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  ctx.sessionManager = { getSessionFile: () => "/tmp/session.json" };
  const pi = makeMockPi();

  const notifications: string[] = [];
  ctx.ui.notify = (msg: string) => { notifications.push(msg); };

  const s = makeLoopSession();
  const mockLedger = {
    version: 1,
    projectStartedAt: Date.now(),
    units: [] as any[],
  };

  const deps = makeMockDeps({
    deriveState: async () => {
      deps.callLog.push("deriveState");
      return {
        phase: "executing",
        activeMilestone: { id: "M001", title: "Bootstrap", status: "active" },
        activeSlice: null,
        activeTask: null,
        registry: [{ id: "M001", status: "active" }],
        blockers: [],
      } as any;
    },
    resolveDispatch: async () => {
      deps.callLog.push("resolveDispatch");
      return {
        action: "dispatch" as const,
        unitType: "discuss-project",
        unitId: "PROJECT",
        prompt: "ask what to build",
      };
    },
    closeoutUnit: async () => {
      mockLedger.units.push({
        type: "discuss-project",
        id: "PROJECT",
        startedAt: s.currentUnit?.startedAt ?? Date.now(),
        toolCalls: 0,
        assistantMessages: 1,
        tokens: { input: 100, output: 20, total: 120, cacheRead: 0, cacheWrite: 0 },
        cost: 0.01,
      });
    },
    getLedger: () => mockLedger,
    postUnitPreVerification: async () => {
      deps.callLog.push("postUnitPreVerification");
      return "dispatched" as const;
    },
  });

  const loopPromise = autoLoop(ctx, pi, s, deps);

  await new Promise((r) => setTimeout(r, 50));
  resolveAgentEnd(makeEvent([
    {
      role: "assistant",
      content: [
        { type: "text", text: "What do you want to build?" },
      ],
    },
  ]));

  await loopPromise;

  assert.ok(
    deps.callLog.includes("postUnitPreVerification"),
    "questioning units should reach post-unit verification so the pause path can run",
  );
  assert.ok(
    !notifications.some((n) => n.includes("context exhaustion")),
    "questioning units should not show the context-exhaustion warning",
  );
});

test("autoLoop rejects complete-slice with 0 tool calls as context-exhausted (#2653)", async () => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  ctx.sessionManager = { getSessionFile: () => "/tmp/session.json" };
  const pi = makeMockPi();

  let closeoutCount = 0;
  const notifications: string[] = [];
  ctx.ui.notify = (msg: string) => { notifications.push(msg); };

  const s = makeLoopSession();

  const mockLedger = {
    version: 1,
    projectStartedAt: Date.now(),
    units: [] as any[],
  };

  const deps = makeMockDeps({
    deriveState: async () => {
      deps.callLog.push("deriveState");
      return {
        phase: "executing",
        activeMilestone: { id: "M001", title: "Test", status: "active" },
        activeSlice: { id: "S01", title: "Slice 1" },
        activeTask: { id: "T01" },
        registry: [{ id: "M001", status: "active" }],
        blockers: [],
      } as any;
    },
    resolveDispatch: async () => {
      deps.callLog.push("resolveDispatch");
      return {
        action: "dispatch" as const,
        unitType: "complete-slice",
        unitId: "M001/S01",
        prompt: "complete the slice",
      };
    },
    closeoutUnit: async () => {
      closeoutCount++;
      // complete-slice with 0 tool calls — context exhausted, no progress
      mockLedger.units.push({
        type: "complete-slice",
        id: "M001/S01",
        startedAt: s.currentUnit?.startedAt ?? Date.now(),
        toolCalls: 0,
        assistantMessages: 1,
        tokens: { input: 50, output: 100, total: 150, cacheRead: 0, cacheWrite: 0 },
        cost: 0.10,
      });
      if (closeoutCount >= 2) s.active = false;
    },
    getLedger: () => mockLedger,
  });

  const loopPromise = autoLoop(ctx, pi, s, deps);

  // First iteration: complete-slice with 0 tool calls → rejected
  await new Promise((r) => setTimeout(r, 50));
  resolveAgentEnd(makeEvent());

  // Second iteration: re-dispatched, this time with tool calls
  await new Promise((r) => setTimeout(r, 50));
  mockLedger.units.length = 0;
  (deps as any).closeoutUnit = async () => {
    closeoutCount++;
    mockLedger.units.push({
      type: "complete-slice",
      id: "M001/S01",
      startedAt: s.currentUnit?.startedAt ?? Date.now(),
      toolCalls: 3,
      assistantMessages: 2,
      tokens: { input: 200, output: 400, total: 600, cacheRead: 0, cacheWrite: 0 },
      cost: 0.30,
    });
    if (closeoutCount >= 2) s.active = false;
  };
  resolveAgentEnd(makeEvent());

  await loopPromise;

  // Should have a warning about 0 tool calls for complete-slice
  const warningNotification = notifications.find(
    (n) => n.includes("0 tool calls"),
  );
  assert.ok(
    warningNotification,
    "should flag complete-slice with 0 tool calls as failed (#2653)",
  );

  // Verify deriveState was called at least twice (two iterations: rejected + retry)
  const deriveCount = deps.callLog.filter((c) => c === "deriveState").length;
  assert.ok(
    deriveCount >= 2,
    `deriveState should be called at least 2 times for retry (got ${deriveCount})`,
  );
  assert.equal(
    deps.callLog.filter((c) => c === "postUnitPreVerification").length,
    1,
    "zero-tool retry should bypass finalize on the failed iteration",
  );
});

test("autoLoop pauses on zero-tool-call rate-limit assistant messages instead of immediate retry", async (t) => {
  _resetPendingResolve();

  const basePath = makeLoopTestBase("gsd-zero-tool-rate-limit-");
  t.after(() => {
    _resetPendingResolve();
    rmSync(basePath, { recursive: true, force: true });
  });

  const originalSetTimeout = globalThis.setTimeout;
  const timers: Array<{ fn: () => void; delay: number }> = [];
  globalThis.setTimeout = ((fn: () => void, delay?: number) => {
    timers.push({ fn, delay: delay ?? 0 });
    return 0 as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;

  try {
    const ctx = makeMockCtx();
    ctx.ui.setStatus = () => {};
    const notifications: string[] = [];
    ctx.ui.notify = (msg: string) => { notifications.push(msg); };
    ctx.sessionManager = { getSessionFile: () => "/tmp/session.json" };
    ctx.modelRegistry = {
      getProviderAuthMode: () => undefined,
      isProviderRequestReady: () => true,
    };
    const pi = makeMockPi();
    const s = makeLoopSession({
      basePath,
      canonicalProjectRoot: basePath,
      originalBasePath: basePath,
    });

    const mockLedger = {
      version: 1,
      projectStartedAt: Date.now(),
      units: [] as any[],
    };

    const deps = makeMockDeps({
      closeoutUnit: async () => {
        mockLedger.units.push({
          type: "execute-task",
          id: "M001/S01/T01",
          startedAt: s.currentUnit?.startedAt ?? Date.now(),
          toolCalls: 0,
          assistantMessages: 1,
          tokens: { input: 100, output: 100, total: 200, cacheRead: 0, cacheWrite: 0 },
          cost: 0.05,
        });
      },
      getLedger: () => mockLedger,
    });

    const loopPromise = autoLoop(ctx as any, pi as any, s, deps);

    await new Promise((r) => originalSetTimeout(r, 50));
    resolveAgentEnd(makeEvent([
      {
        role: "assistant",
        content: [{ type: "text", text: "You've hit your limit · resets Jun 1 at 8am" }],
      },
    ]));

    await loopPromise;

    assert.equal(deps.callLog.includes("pauseAuto"), true);
    assert.ok(
      timers.some((timer) => timer.delay === 60_000),
      "rate-limit message should schedule delayed auto-resume instead of immediate retry",
    );
    assert.ok(
      notifications.some((msg) => msg.includes("Auto-resuming in 60s")),
      "rate-limit pause should announce delayed resume",
    );
    assert.ok(
      !notifications.some((msg) => msg.includes("context exhaustion")),
      "rate-limit message should not be classified as context exhaustion",
    );
    const deriveCount = deps.callLog.filter((entry) => entry === "deriveState").length;
    assert.equal(deriveCount, 1, "loop should pause after first iteration instead of redispatching");
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }
});

// ─── Worktree health check (#1833) ────────────────────────────────────────

test("autoLoop stops when Worktree Safety finds no .git marker for execute-task (#1833)", async (t) => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  ctx.sessionManager = { getSessionFile: () => "/tmp/session.json" };
  const pi = makeMockPi();

  const notifications: string[] = [];
  ctx.ui.notify = (msg: string) => { notifications.push(msg); };

  const projectRoot = mkdtempSync(join(tmpdir(), "gsd-wt-safety-loop-"));
  const worktreeRoot = join(projectRoot, ".gsd", "worktrees", "M001");
  mkdirSync(worktreeRoot, { recursive: true });
  t.after(() => rmSync(projectRoot, { recursive: true, force: true }));

  const s = makeLoopSession({
    basePath: worktreeRoot,
    originalBasePath: projectRoot,
    canonicalProjectRoot: projectRoot,
  });

  const deps = makeMockDeps({
    deriveState: async () => {
      deps.callLog.push("deriveState");
      return {
        phase: "executing",
        activeMilestone: { id: "M001", title: "Test", status: "active" },
        activeSlice: { id: "S01", title: "Slice 1" },
        activeTask: { id: "T01" },
        registry: [{ id: "M001", status: "active" }],
        blockers: [],
      } as any;
    },
    getIsolationMode: () => "worktree",
  });

  await autoLoop(ctx, pi, s, deps);

  assert.ok(
    deps.callLog.includes("stopAuto"),
    "should stop auto-mode when worktree is invalid",
  );
  const healthNotification = notifications.find(
    (n) => n.includes("Worktree Safety failed") && n.includes("worktree-git-marker-missing"),
  );
  assert.ok(
    healthNotification,
    "should notify about missing worktree .git marker",
  );
});

test("autoLoop warns but proceeds for greenfield project (no project files) (#1833)", async (t) => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  ctx.sessionManager = { getSessionFile: () => "/tmp/session.json" };
  const pi = makeMockPi();

  const notifications: string[] = [];
  const basePath = makeLoopTestBase("gsd-greenfield-");
  t.after(() => rmSync(basePath, { recursive: true, force: true }));
  const s = makeLoopSession({ basePath });

  ctx.ui.notify = (msg: string) => {
    notifications.push(msg);
    // Terminate the loop after the greenfield warning fires,
    // so we don't hang waiting for dispatch resolution.
    if (msg.includes("greenfield")) {
      s.active = false;
    }
  };

  const deps = makeMockDeps({
    deriveState: async () => {
      deps.callLog.push("deriveState");
      return {
        phase: "executing",
        activeMilestone: { id: "M001", title: "Test", status: "active" },
        activeSlice: { id: "S01", title: "Slice 1" },
        activeTask: { id: "T01" },
        registry: [{ id: "M001", status: "active" }],
        blockers: [],
      } as any;
    },
  });

  await autoLoop(ctx, pi, s, deps);

  // Should NOT have stopped auto-mode due to health check — greenfield is allowed
  const stoppedForHealth = notifications.find(
    (n) => n.includes("Worktree health check failed"),
  );
  assert.ok(
    !stoppedForHealth,
    "should not stop with health check failure for greenfield project",
  );
  const greenfieldWarning = notifications.find(
    (n) => n.includes("no project content yet") && n.includes("greenfield"),
  );
  assert.ok(
    greenfieldWarning,
    "should warn about greenfield project (no project files)",
  );
});

// ── Proactive rate limiting (#2996) ──────────────────────────────────────────

test("autoLoop enforces min_request_interval_ms delay between LLM dispatches (#2996)", async () => {
  _resetPendingResolve();
  mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000 });

  try {
    const ctx = makeMockCtx();
    ctx.ui.setStatus = () => {};
    ctx.sessionManager = { getSessionFile: () => "/tmp/session.json" };
    const pi = makeMockPi();
    const originalSendMessage = pi.sendMessage;
    const dispatchTimestamps: number[] = [];
    pi.sendMessage = (...args: unknown[]) => {
      dispatchTimestamps.push(Date.now());
      return originalSendMessage(...args);
    };

    let iterCount = 0;

    const s = makeLoopSession();

    const deps = makeMockDeps({
      loadEffectiveGSDPreferences: () => ({
        preferences: {
          min_request_interval_ms: 300,
          uok: { plan_v2: { enabled: false } },
        },
      }),
      deriveState: async () => {
        iterCount++;
        deps.callLog.push("deriveState");
        return {
          phase: "executing",
          activeMilestone: { id: "M001", title: "Test", status: "active" },
          activeSlice: { id: "S01", title: "Slice" },
          activeTask: { id: "T01" },
          registry: [{ id: "M001", status: "active" }],
          blockers: [],
        } as any;
      },
      postUnitPostVerification: async () => {
        deps.callLog.push("postUnitPostVerification");
        if (iterCount >= 2) {
          s.active = false;
        }
        return "continue" as const;
      },
    });

    const loopPromise = autoLoop(ctx, pi, s, deps);

    await waitForMicrotasks(() => dispatchTimestamps.length === 1, "first dispatch");
    resolveAgentEnd(makeEvent());
    await waitForMicrotasks(
      () => deps.callLog.filter((entry) => entry === "resolveDispatch").length >= 2,
      "second dispatch planning",
    );

    await drainMicrotasks(100);
    mock.timers.tick(299);
    await drainMicrotasks(100);
    assert.equal(dispatchTimestamps.length, 1, "second dispatch should wait for the configured interval");

    mock.timers.tick(1);
    await waitForMicrotasks(() => dispatchTimestamps.length === 2, "second dispatch");
    resolveAgentEnd(makeEvent());

    await loopPromise;

    assert.ok(iterCount >= 2, `expected at least 2 iterations, got ${iterCount}`);
    assert.ok(dispatchTimestamps.length >= 2, `expected at least 2 dispatches, got ${dispatchTimestamps.length}`);

    assert.equal(
      (s as any).lastRequestTimestamp,
      dispatchTimestamps[1],
      "lastRequestTimestamp should record the actual dispatch time",
    );

    const gap = dispatchTimestamps[1]! - dispatchTimestamps[0]!;
    assert.equal(
      gap,
      300,
      `gap between dispatches should match min_request_interval_ms=300 (got ${gap}ms)`,
    );
  } finally {
    mock.timers.reset();
  }
});

test("autoLoop skips rate-limit delay when min_request_interval_ms is 0 (default)", async () => {
  _resetPendingResolve();
  mock.timers.enable({ apis: ["Date", "setTimeout"], now: 2_000 });

  try {
    const ctx = makeMockCtx();
    ctx.ui.setStatus = () => {};
    ctx.sessionManager = { getSessionFile: () => "/tmp/session.json" };
    const pi = makeMockPi();
    const originalSendMessage = pi.sendMessage;
    const dispatchTimestamps: number[] = [];
    pi.sendMessage = (...args: unknown[]) => {
      dispatchTimestamps.push(Date.now());
      return originalSendMessage(...args);
    };

    let iterCount = 0;

    const s = makeLoopSession();

    const deps = makeMockDeps({
      loadEffectiveGSDPreferences: () => ({
        preferences: { uok: { plan_v2: { enabled: false } } },
      }),
      deriveState: async () => {
        iterCount++;
        deps.callLog.push("deriveState");
        return {
          phase: "executing",
          activeMilestone: { id: "M001", title: "Test", status: "active" },
          activeSlice: { id: "S01", title: "Slice" },
          activeTask: { id: "T01" },
          registry: [{ id: "M001", status: "active" }],
          blockers: [],
        } as any;
      },
      postUnitPostVerification: async () => {
        deps.callLog.push("postUnitPostVerification");
        if (iterCount >= 3) {
          s.active = false;
        }
        return "continue" as const;
      },
    });

    const loopPromise = autoLoop(ctx, pi, s, deps);

    for (let i = 1; i <= 3; i++) {
      await waitForMicrotasks(() => dispatchTimestamps.length === i, `dispatch ${i}`);
      resolveAgentEnd(makeEvent());
    }

    await loopPromise;

    assert.ok(iterCount >= 3, `expected at least 3 iterations, got ${iterCount}`);
    assert.ok(dispatchTimestamps.length >= 3, `expected at least 3 dispatches, got ${dispatchTimestamps.length}`);

    const gap = dispatchTimestamps[2]! - dispatchTimestamps[1]!;
    assert.equal(
      gap,
      0,
      `gap should be 0ms under mocked time without rate limiting (got ${gap}ms)`,
    );
  } finally {
    mock.timers.reset();
  }
});

// ─── #4850: pre-send model-policy block is non-retryable ────────────────────
test("autoLoop classifies ModelPolicyDispatchBlockedError as blocked, not a retryable error", async (t) => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  const notifications: Array<{ message: string; level?: string }> = [];
  ctx.ui.notify = (m: string, l?: string) => { notifications.push({ message: m, level: l }); };

  const pi = makeMockPi();
  const s = makeLoopSession();
  openLoopDatabase(t, s);

  const journalEvents: Array<{ eventType: string; data?: any }> = [];
  let pauseAutoCalls = 0;
  let stopAutoCalls = 0;
  // Capture onTurnResult to assert blocked-unit identity is propagated to
  // the uokObserver. Without the fix, observedUnitType/Id are unset because
  // the throw happens inside dispatch before the success-path assignments
  // at loop.ts:453/631/647 (#4959).
  const turnResults: Array<{ unitType?: string; unitId?: string; status: string }> = [];

  const deps = makeMockDeps({
    selectAndApplyModel: async () => {
      throw new ModelPolicyDispatchBlockedError(
        "research-slice",
        "M001/S01",
        [{ provider: "openai", modelId: "gpt-4o", reason: "tool policy denied (web_search) for openai-completions" }],
      );
    },
    pauseAuto: async () => { pauseAutoCalls++; },
    stopAuto: async () => { stopAutoCalls++; },
    emitJournalEvent: (entry: any) => { journalEvents.push(entry); },
    uokObserver: {
      onTurnStart: () => {},
      onPhaseResult: () => {},
      onTurnResult: (res: any) => { turnResults.push({ unitType: res.unitType, unitId: res.unitId, status: res.status }); },
    } as any,
  });

  await autoLoop(ctx, pi, s, deps);

  // The unit-end event with status: "blocked" must be emitted.
  const unitEnd = journalEvents.find(
    e => e.eventType === "unit-end" && e.data?.status === "blocked",
  );
  assert.ok(unitEnd, "should emit unit-end with status=blocked");
  assert.equal(unitEnd!.data.reason, "model-policy-dispatch-blocked");
  const unitEndIndex = journalEvents.findIndex(
    e => e.eventType === "unit-end" && e.data?.status === "blocked",
  );
  const iterationEndIndex = journalEvents.findIndex(
    e => e.eventType === "iteration-end" && e.data?.status === "blocked",
  );
  assert.ok(iterationEndIndex > unitEndIndex, "blocked policy iterations must close after unit-end");

  // Loop must pause for manual attention, NOT retry until 3-strike hard stop.
  assert.equal(pauseAutoCalls, 1, "should pause once on policy block");
  assert.equal(stopAutoCalls, 0, "should NOT call stopAuto — pre-send block is not a retryable iteration error");

  // The notification should surface the per-model deny reason from the typed error.
  const blockedNotice = notifications.find(
    n => n.message.includes("model-policy denied dispatch")
      && n.message.includes("tool policy denied (web_search)"),
  );
  assert.ok(blockedNotice, "user-facing notification should name the policy block + deny reason");

  // Blocked-unit identity must reach uokObserver.onTurnResult — the typed
  // error already carries it, the loop must thread it into observedUnitType/Id
  // before finishTurn is called (#4959).
  const pausedTurn = turnResults.find(r => r.status === "paused");
  assert.ok(pausedTurn, "uokObserver should observe a paused turn for the blocked unit");
  assert.equal(pausedTurn!.unitType, "research-slice", "onTurnResult must receive the blocked unitType from the typed error");
  assert.equal(pausedTurn!.unitId, "M001/S01", "onTurnResult must receive the blocked unitId from the typed error");
});

// ─── #2385: cooldown retries must not feed the ADR-047 liveness backstop ─────

/**
 * The bounded cooldown wait must not run in real time: resolve every wait on
 * the next microtask so the loop proceeds immediately.
 */
function stubCooldownWaitImmediate(t: TestContext): void {
  const originalSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((fn: () => void) => {
    queueMicrotask(fn);
    return 0 as unknown as ReturnType<typeof setTimeout>;
  }) as typeof setTimeout;
  t.after(() => {
    globalThis.setTimeout = originalSetTimeout;
  });
}

function loopSignatureRows(
  scope: string,
): Array<{ guard_id: string; occurrence_count: number }> {
  return _getAdapter()!.prepare(
    "SELECT guard_id, occurrence_count FROM liveness_block_signatures WHERE scope_id = :scope",
  ).all({ ":scope": scope }) as Array<{ guard_id: string; occurrence_count: number }>;
}

interface CooldownRig {
  orchestration: AutoOrchestrationModule;
  advanceCalls: () => number;
  notifications: string[];
  stopReasons: Array<string | undefined>;
}

/**
 * Orchestration fixture that dispatches the same unit every iteration until
 * `maxAdvances` dispatches, then winds the loop down. Pair it with a
 * `taskExecutionBoundary` override that returns the per-call unit-phase result.
 */
function makeCooldownLoopRig(
  s: any,
  opts: { maxAdvances: number },
): CooldownRig {
  const unit = { unitType: "execute-task", unitId: "M001/S01/T01" };
  const stateSnapshot = {
    phase: "executing",
    activeMilestone: { id: "M001", title: "Test Milestone", status: "active" },
    activeSlice: { id: "S01", title: "Test Slice" },
    activeTask: { id: "T01" },
    registry: [{ id: "M001", status: "active" }],
    blockers: [],
  } as any;
  let advanceCalls = 0;
  const notifications: string[] = [];
  const stopReasons: Array<string | undefined> = [];
  const orchestration = {
    start: async () => ({ kind: "stopped" as const, reason: "unused" }),
    advance: async () => {
      advanceCalls++;
      if (advanceCalls > opts.maxAdvances) {
        s.active = false;
        return { kind: "stopped" as const, reason: "test wind-down" };
      }
      return { kind: "advanced" as const, unit, stateSnapshot, dispatchId: 1 };
    },
    settle: async () => {},
    completeActiveUnit: async () => {},
    retryActiveUnit: async () => {},
    abandonActiveUnit: async () => {},
    resume: async () => ({ kind: "stopped" as const, reason: "unused" }),
    stop: async (reason: string) => ({ kind: "stopped" as const, reason }),
    getStatus: () => ({ phase: "running" as const, transitionCount: advanceCalls }),
  } satisfies AutoOrchestrationModule;
  return { orchestration, advanceCalls: () => advanceCalls, notifications, stopReasons };
}

test("#2385: two budgeted credential-cooldown retries never mint a liveness wedge", async (t) => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  const pi = makeMockPi();
  const s = makeLoopSession({ currentMilestoneId: "M001" });
  const rig = makeCooldownLoopRig(s, { maxAdvances: 2 });
  s.orchestration = rig.orchestration;
  openLoopDatabase(t, s);
  stubCooldownWaitImmediate(t);
  const deps = makeMockDeps({
    adjudicateNonAdvancingOutcome: undefined,
    taskExecutionBoundary: async () => ({
      action: "retry" as const,
      reason: "credential-cooldown",
      data: { retryAfterMs: 30_000 },
    }),
    stopAuto: async (_ctx, _pi, reason) => {
      rig.stopReasons.push(reason);
      s.active = false;
    },
  });
  ctx.ui.notify = (message: string) => rig.notifications.push(message);

  await autoLoop(ctx, pi, s, deps);

  // Both cooldowns stayed inside the sanctioned budget and were announced as
  // budgeted retries — the protocol the user sees ("(1/5)", "(2/5)").
  assert.match(rig.notifications.join("\n"), /Credentials in cooldown \(1\/5\)/);
  assert.match(rig.notifications.join("\n"), /Credentials in cooldown \(2\/5\)/);
  // The loop retried after BOTH cooldowns: the third dispatch attempt is the
  // wind-down advance. Pre-fix, the second cooldown's constant signature
  // tripped the backstop and killed the loop here.
  assert.equal(rig.advanceCalls(), 3, "both budgeted cooldown retries must redispatch the unit");
  // A budgeted cooldown retry is not a non-advancing outcome: no trip notice,
  // no wedge record, no signature row for the cooldown retry path.
  assert.equal(
    rig.notifications.some((n) => /liveness backstop tripped/.test(n)),
    false,
    "the second cooldown must not trip the liveness backstop",
  );
  const wedge = getOpenWedge(realpathSync(s.basePath));
  assert.equal(wedge.ok, true);
  assert.equal(wedge.ok ? wedge.wedge : null, null, "no wedge may exist for budgeted cooldown retries");
  const cooldownSigRows = loopSignatureRows(realpathSync(s.basePath)).filter(
    (row) => row.guard_id === "credential-cooldown",
  );
  assert.deepEqual(cooldownSigRows, [], "the cooldown retry path must not record a liveness signature");
});

test("#2385: the exhausted cooldown terminal still records credential-cooldown-exhausted", async (t) => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  const pi = makeMockPi();
  const s = makeLoopSession({ currentMilestoneId: "M001" });
  const rig = makeCooldownLoopRig(s, { maxAdvances: 10 });
  s.orchestration = rig.orchestration;
  openLoopDatabase(t, s);
  stubCooldownWaitImmediate(t);
  const deps = makeMockDeps({
    adjudicateNonAdvancingOutcome: undefined,
    taskExecutionBoundary: async () => ({
      action: "retry" as const,
      reason: "credential-cooldown",
      data: { retryAfterMs: 30_000 },
    }),
    stopAuto: async (_ctx, _pi, reason) => {
      rig.stopReasons.push(reason);
      s.active = false;
    },
  });
  ctx.ui.notify = (message: string) => rig.notifications.push(message);

  await autoLoop(ctx, pi, s, deps);

  // The full budget was advertised to the user, then the terminal fired.
  assert.match(rig.notifications.join("\n"), /Credentials in cooldown \(5\/5\)/);
  assert.match(rig.notifications.join("\n"), /Auto-mode stopped: 6 consecutive credential cooldowns/);
  assert.deepEqual(
    rig.stopReasons.filter((reason) => /consecutive credential cooldowns exceeded retry budget/.test(reason ?? "")),
    ["6 consecutive credential cooldowns exceeded retry budget"],
    "the sanctioned exhausted-budget stop must fire",
  );
  // The exhausted terminal is the one liveness signature this failure family
  // produces: recorded once, without tripping, and the retry path contributes
  // no signature rows at all.
  assert.equal(
    rig.notifications.some((n) => /liveness backstop tripped/.test(n)),
    false,
    "a single exhausted budget must not mint a wedge",
  );
  const rows = loopSignatureRows(realpathSync(s.basePath));
  assert.deepEqual(
    rows.filter((row) => row.guard_id === "credential-cooldown"),
    [],
    "budgeted cooldown retries must leave no signature rows",
  );
  assert.deepEqual(
    rows.filter((row) => row.guard_id === "credential-cooldown-exhausted"),
    [{ guard_id: "credential-cooldown-exhausted", occurrence_count: 1 }],
    "the exhausted terminal must record its signature",
  );
  const wedge = getOpenWedge(realpathSync(s.basePath));
  assert.equal(wedge.ok, true);
  assert.equal(wedge.ok ? wedge.wedge : null, null);
});

test("#2385: the adjacent unit-retry guard still trips on unchanged payloads", async (t) => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  const pi = makeMockPi();
  const s = makeLoopSession({ currentMilestoneId: "M001" });
  const rig = makeCooldownLoopRig(s, { maxAdvances: 5 });
  s.orchestration = rig.orchestration;
  openLoopDatabase(t, s);
  const deps = makeMockDeps({
    adjudicateNonAdvancingOutcome: undefined,
    taskExecutionBoundary: async () => ({
      action: "retry" as const,
      reason: "unit-retry-boom",
    }),
    stopAuto: async (_ctx, _pi, reason) => {
      rig.stopReasons.push(reason);
      s.active = false;
    },
  });
  ctx.ui.notify = (message: string) => rig.notifications.push(message);

  await autoLoop(ctx, pi, s, deps);

  // The nearest sibling finishTurn("retry", …) call site is unchanged: a
  // non-advancing retry with a constant payload still trips at 2.
  const wedge = getOpenWedge(realpathSync(s.basePath));
  assert.equal(wedge.ok, true);
  assert.ok(wedge.ok && wedge.wedge, "the unit-retry guard must still mint a wedge");
  if (wedge.ok && wedge.wedge) {
    assert.equal(wedge.wedge.guardId, "unit-retry");
    assert.equal(wedge.wedge.occurrenceCount, 2);
  }
  assert.ok(
    rig.stopReasons.some((reason) => /liveness backstop tripped: unit-retry/.test(reason ?? "")),
    "the unit-retry wedge must surface as the blocked stop reason",
  );
});

/**
 * Run one unit through autoLoop with a claimed dispatch row. Returns the id of
 * the row and the stage a restarted process reads when the process is killed
 * in each phase.
 */
async function runUnitWithDispatchRow(
  t: TestContext,
  unit: { unitType: string; unitId: string },
  overrides: Parameters<typeof makeMockDeps>[0] = {},
): Promise<{ dispatchId: number; stageAt: Record<string, string> }> {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  const pi = makeMockPi();
  const s = makeLoopSession({ currentMilestoneId: "M001" });
  openLoopDatabase(t, s);
  insertMilestone({ id: "M001", title: "Test Milestone", status: "active" });
  insertSlice({ id: "S01", milestoneId: "M001", title: "Test Slice", status: "active" });
  insertTask({ id: "T01", sliceId: "S01", milestoneId: "M001", title: "Test Task", status: "pending" });
  const workerId = registerAutoWorker({ projectRootRealpath: s.basePath });
  const lease = claimMilestoneLease(workerId, "M001");
  if (!lease.ok) throw new Error("expected test lease");
  const [, sliceId = null, taskId = null] = unit.unitId.split("/");
  const claim = recordDispatchClaim({
    traceId: "flow-stage-checkpoint",
    workerId,
    milestoneLeaseToken: lease.token,
    milestoneId: "M001",
    sliceId,
    taskId,
    unitType: unit.unitType,
    unitId: unit.unitId,
  });
  if (!claim.ok) throw new Error(`expected dispatch claim: ${claim.error}`);
  const dispatchId = claim.dispatchId;

  const stageAt: Record<string, string> = {};
  let advanceCalls = 0;
  s.orchestration = {
    start: async () => ({ kind: "stopped" as const, reason: "unused" }),
    advance: async () => {
      advanceCalls++;
      if (advanceCalls > 1) {
        s.active = false;
        return { kind: "stopped" as const, reason: "test wind-down" };
      }
      return {
        kind: "advanced" as const,
        unit,
        stateSnapshot: {
          phase: taskId ? "executing" : "planning",
          activeMilestone: { id: "M001", title: "Test Milestone", status: "active" },
          activeSlice: { id: "S01", title: "Test Slice" },
          activeTask: taskId ? { id: taskId, title: "Test Task" } : null,
          registry: [{ id: "M001", status: "active" }],
          blockers: [],
        } as any,
        dispatchId,
      };
    },
    settle: async () => {},
    completeActiveUnit: async () => {},
    retryActiveUnit: async () => {},
    abandonActiveUnit: async () => {},
    resume: async () => ({ kind: "stopped" as const, reason: "unused" }),
    stop: async (reason: string) => ({ kind: "stopped" as const, reason }),
    getStatus: () => ({ phase: "running" as const, transitionCount: advanceCalls }),
  } satisfies AutoOrchestrationModule;
  const deps = makeMockDeps({
    taskExecutionBoundary: async () => {
      stageAt.execute = getDispatchStage(dispatchId);
      return { action: "next" as const, data: {} };
    },
    postUnitPreVerification: async () => {
      stageAt.preVerification = getDispatchStage(dispatchId);
      return "continue" as const;
    },
    runPostUnitVerification: async () => {
      stageAt.verification = getDispatchStage(dispatchId);
      return "continue" as const;
    },
    ...overrides,
  });

  await autoLoop(ctx, pi, s, deps);

  return { dispatchId, stageAt };
}

test("autoLoop stores the stage of the unit on its dispatch row", async (t) => {
  const { dispatchId, stageAt } = await runUnitWithDispatchRow(t, { unitType: "plan-slice", unitId: "M001/S01" });

  assert.deepEqual(stageAt, { execute: "execute", preVerification: "execute", verification: "verify" });
  assert.equal(getDispatchStage(dispatchId), "closeout", "a completed iteration reached the closeout stage");
});

test("a pause in pre-verification for unfinished work leaves the unit in the execute stage", async (t) => {
  // The per-unit cost cap: pre-verification pauses and the unit did not finish its work.
  const { dispatchId } = await runUnitWithDispatchRow(t, { unitType: "execute-task", unitId: "M001/S01/T01" }, {
    postUnitPreVerification: async (postUnitCtx) => {
      await postUnitCtx.pauseAuto(postUnitCtx.ctx, postUnitCtx.pi, "user_limit");
      return "dispatched" as const;
    },
  });

  assert.equal(getDispatchStage(dispatchId), "execute");
  assert.equal(isDispatchExecutionOpen(dispatchId), true, "the resume replays the tool calls of the unit");
});

test("a pause in verification after pre-verification passed leaves the unit in the verify stage", async (t) => {
  const { dispatchId } = await runUnitWithDispatchRow(t, { unitType: "execute-task", unitId: "M001/S01/T01" }, {
    runPostUnitVerification: async (vctx, pauseAuto) => {
      await pauseAuto(vctx.ctx, vctx.pi, "machine_fixable");
      return "pause" as const;
    },
  });

  assert.equal(getDispatchStage(dispatchId), "verify");
  assert.equal(isDispatchExecutionOpen(dispatchId), false, "the resume does not replay");
});

test("restart after a kill in the verify stage continues the unit at verification with its stored budget", async (t) => {
  _resetPendingResolve();

  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  const pi = makeMockPi();
  const s = makeLoopSession({ currentMilestoneId: "M001" });
  openLoopDatabase(t, s);
  insertMilestone({ id: "M001", title: "Test Milestone", status: "active" });
  insertSlice({ id: "S01", milestoneId: "M001", title: "Test Slice", status: "active" });
  const unit = { unitType: "plan-slice", unitId: "M001/S01" };
  const budget = { ...unit, kind: "zero-tool" } as const;

  // The process that was killed: it ran the planner, spent one retry of a
  // budget, passed pre-verification, and died in the verification gate.
  const deadWorkerId = registerAutoWorker({ projectRootRealpath: s.basePath });
  const deadLease = claimMilestoneLease(deadWorkerId, "M001");
  if (!deadLease.ok) throw new Error("expected test lease");
  const killed = recordDispatchClaim({
    traceId: "flow-killed",
    workerId: deadWorkerId,
    milestoneLeaseToken: deadLease.token,
    milestoneId: "M001",
    sliceId: "S01",
    unitType: unit.unitType,
    unitId: unit.unitId,
  });
  if (!killed.ok) throw new Error(`expected dispatch claim: ${killed.error}`);
  spendUnitBudget(new Map(), budget);
  setDispatchStage(killed.dispatchId, "verify");
  _getAdapter()!.prepare(
    "UPDATE workers SET pid = 99999, last_heartbeat_at = '1970-01-01T00:00:00.000Z' WHERE worker_id = :worker_id",
  ).run({ ":worker_id": deadWorkerId });

  // The next start: the crash sweep cancels the row, and a new worker runs the loop.
  clearStaleWorkerLock(s.basePath);
  const workerId = registerAutoWorker({ projectRootRealpath: s.basePath });
  const lease = claimMilestoneLease(workerId, "M001");
  if (!lease.ok) throw new Error("expected test lease for the restarted worker");
  (s as any).workerId = workerId;
  (s as any).milestoneLeaseToken = lease.token;

  const phases: string[] = [];
  s.orchestration = {
    start: async () => ({ kind: "stopped" as const, reason: "unused" }),
    advance: async () => {
      phases.push("select-from-state");
      s.active = false;
      return { kind: "stopped" as const, reason: "test wind-down" };
    },
    settle: async () => {},
    completeActiveUnit: async () => {},
    retryActiveUnit: async () => {},
    abandonActiveUnit: async () => {},
    resume: async () => ({ kind: "stopped" as const, reason: "unused" }),
    stop: async (reason: string) => ({ kind: "stopped" as const, reason }),
    getStatus: () => ({ phase: "running" as const, transitionCount: 0 }),
  } satisfies AutoOrchestrationModule;
  const deps = makeMockDeps({
    postUnitPreVerification: async () => {
      phases.push("pre-verification");
      return "continue" as const;
    },
    runPostUnitVerification: async (vctx) => {
      phases.push(`verification:${vctx.s.currentUnit?.type} ${vctx.s.currentUnit?.id}`);
      return "continue" as const;
    },
    postUnitPostVerification: async () => {
      phases.push("post-verification");
      return "continue" as const;
    },
  });

  await autoLoop(ctx, pi, s, deps);

  assert.deepEqual(
    phases,
    ["verification:plan-slice M001/S01", "post-verification", "select-from-state"],
    "the unit continues at the verification gate; pre-verification passed before the kill",
  );
  assert.equal(pi.calls.length, 0, "the planner does not run again");
  const continued = getLatestForUnit(unit.unitId)!;
  assert.notEqual(continued.id, killed.dispatchId, "the continuation is a new dispatch row");
  assert.equal(continued.status, "completed");
  assert.equal(continued.attempt_n, 2);
  assert.equal(getDispatchStage(continued.id), "closeout");
  assert.equal(readUnitBudget(new Map(), budget), 1, "the budget the killed process spent is still spent");
});

// ─── Ledger outcomes for forensics (#3317) ────────────────────────────────

const OUTCOME_UNIT = { unitType: "plan-slice", unitId: "M001/S01" };

function outcomeSessionEntries() {
  return [
    {
      type: "message",
      id: "entry-0",
      parentId: null,
      timestamp: new Date().toISOString(),
      message: {
        role: "assistant",
        content: [{ type: "toolCall", name: "read", id: "t1" }],
        usage: {
          input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150,
          cost: { total: 0.02 },
        },
      },
    },
  ];
}

function makeOutcomeCtx() {
  const ctx = makeMockCtx();
  ctx.ui.setStatus = () => {};
  ctx.sessionManager = {
    getSessionFile: () => "/tmp/session.json",
    getEntries: () => outcomeSessionEntries(),
  };
  return ctx;
}

async function waitForUnitStart(): Promise<void> {
  for (let i = 0; !_hasPendingResolveForTest() && i < 1000; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(_hasPendingResolveForTest(), true, "unit should be awaiting agent_end");
}

type OutcomePauseMode = "normal" | "refused-route" | "missing-row" | "user-request" | "other-unit" | "earlier-start";

function writePauseRow(s: ReturnType<typeof makeLoopSession>, pauseReason: string, mode?: OutcomePauseMode): void {
  openAutoPause({
    blockerKind: mode === "user-request" ? "user_request" : "machine_fixable",
    dispatchId: null,
    milestoneId: "M001",
    unitType: mode === "other-unit" ? "research-slice" : s.currentUnit?.type,
    unitId: s.currentUnit?.id,
    worktreePath: s.basePath,
    originalBasePath: s.basePath,
    stepMode: false,
    sessionFile: null,
    activeRunDir: null,
    autoStartTime: s.autoStartTime,
    milestoneLock: null,
    pauseReason,
    pausedAt: new Date(mode === "earlier-start" ? s.currentUnit.startedAt - 1 : Date.now()).toISOString(),
  });
}

async function runOutcomeLoop(
  t: TestContext,
  opts: {
    dispatches: number;
    onVerification: (n: number, s: ReturnType<typeof makeLoopSession>) => Promise<"continue" | "retry" | "pause" | "abort"> | "continue" | "retry" | "pause" | "abort";
    pauseMode?: OutcomePauseMode;
    projectSetup?: boolean;
    retryStops?: boolean;
    stopDuringFinalize?: boolean;
    userPauseDuringFinalize?: boolean;
    userStopDuringFinalize?: boolean;
    milestoneComplete?: boolean;
    hangPreVerificationOn?: number;
    sessionKey?: string;
    basePath?: string;
    now?: number;
  },
): Promise<ReturnType<typeof makeLoopSession>> {
  _resetPendingResolve();
  mock.timers.enable({ apis: ["Date"], now: opts.now ?? 10_000 });
  t.after(() => {
    mock.timers.reset();
    resetMetrics();
  });

  const ctx = makeOutcomeCtx();
  const pi = makeMockPi();
  const s = makeLoopSession({
    currentMilestoneId: opts.projectSetup ? null : "M001",
    ...(opts.basePath ? { basePath: opts.basePath } : {}),
  });
  if (opts.milestoneComplete) {
    s.milestoneMergedInPhases = true;
  }
  if (!opts.basePath) {
    openLoopDatabase(t, s);
    if (!opts.projectSetup) {
      insertMilestone({ id: "M001", title: "Test Milestone", status: "active" });
      insertSlice({ id: "S01", milestoneId: "M001", title: "Test Slice", status: "pending" });
    }
  } else {
    openDatabase(join(s.basePath, ".gsd", "gsd.db"));
    closeAutoPause();
    t.after(() => {
      try { closeDatabase(); } catch { /* noop */ }
    });
  }
  initMetrics(s.basePath);
  const sessionKey = opts.sessionKey ?? "session-a";

  let verificationCalls = 0;
  let preVerificationCalls = 0;
  const deps = makeMockDeps({
    postUnitPreVerification: async () => {
      preVerificationCalls++;
      if (opts.hangPreVerificationOn === preVerificationCalls) {
        await new Promise(() => {});
      }
      return "continue" as const;
    },
    deriveState: async () => ({
      phase: opts.milestoneComplete ? "completing-milestone" : "planning",
      activeMilestone: { id: "M001", title: "Test Milestone", status: "active" },
      activeSlice: opts.milestoneComplete ? null : { id: "S01", title: "Test Slice" },
      registry: [{ id: "M001", status: "active" }],
      blockers: [],
    } as any),
    resolveDispatch: async () => ({
      action: "dispatch" as const,
      unitType: opts.milestoneComplete ? "complete-milestone" : OUTCOME_UNIT.unitType,
      unitId: opts.milestoneComplete ? "M001" : OUTCOME_UNIT.unitId,
      prompt: opts.milestoneComplete ? "complete the milestone" : "plan the slice",
    }),
    closeoutUnit: async (_ctx, _base, unitType, unitId, startedAt) => {
      snapshotUnitMetrics(ctx, unitType, unitId, startedAt, "test-model", { autoSessionKey: sessionKey });
    },
    getLedger: () => loadLedgerFromDisk(s.basePath),
    runPostUnitVerification: async (_vctx, pauseAuto) => {
      verificationCalls++;
      if (opts.stopDuringFinalize) {
        s.active = false;
        return "abort" as const;
      }
      if (opts.userPauseDuringFinalize) {
        await pauseAuto(ctx, pi, "user_request", { message: "user paused", category: "unknown" });
        return "continue" as const;
      }
      if (opts.userStopDuringFinalize && verificationCalls >= 2) {
        // resetAfterStop also clears the turn that was being finalized.
        s.currentTurnId = null;
        s.active = false;
        s.paused = false;
        s.currentMilestoneId = null;
        s.clearCurrentUnit();
        return "continue" as const;
      }
      const result = await opts.onVerification(verificationCalls, s);
      if (result === "pause") {
        await pauseAuto(ctx, pi, "machine_fixable", { message: "verification needs a person", category: "unknown" });
      }
      return result;
    },
    pauseAuto: async () => {
      deps.callLog.push("pauseAuto");
      mock.timers.tick(1000);
      if (s.currentUnit) {
        snapshotUnitMetrics(ctx, s.currentUnit.type, s.currentUnit.id, s.currentUnit.startedAt, "test-model");
        if (opts.pauseMode !== "missing-row") {
          writePauseRow(
            s,
            opts.pauseMode === "refused-route"
              ? `${TASK_ROUTE_CONFLICT_PREFIX}another stored operation holds the route`
              : "verification needs a person",
            opts.pauseMode,
          );
        }
        s.clearCurrentUnit();
      }
      s.active = false;
      s.paused = true;
    },
  });

  if (opts.projectSetup) {
    s.orchestration = {
      ...createLoopTestOrchestration(ctx, pi, s, deps),
      advance: async () => ({
        kind: "advanced",
        unit: { unitType: "research-project", unitId: "RESEARCH-PROJECT" },
        stateSnapshot: { phase: "pre-planning", activeMilestone: null, registry: [], blockers: [] },
        dispatchId: 1,
      }),
    };
  }
  if (opts.retryStops) {
    s.orchestration = {
      start: async () => ({ kind: "started" as const }),
      advance: async () => {
        const state = await deps.deriveState(s.basePath);
        return {
          kind: "advanced" as const,
          unit: OUTCOME_UNIT,
          stateSnapshot: state,
          dispatchId: 1,
        };
      },
      settle: async () => {},
      completeActiveUnit: async () => {},
      retryActiveUnit: async () => {},
      abandonActiveUnit: async () => {},
      resume: async () => ({ kind: "resumed" as const }),
      stop: async (reason: string) => ({ kind: "stopped" as const, reason }),
      getStatus: () => ({ phase: verificationCalls > 0 ? "stopped" as const : "running" as const, transitionCount: 1 }),
    };
  }

  const loopPromise = autoLoop(ctx, pi, s, deps);
  for (let i = 0; i < opts.dispatches; i++) {
    mock.timers.tick(1000);
    await waitForUnitStart();
    resolveAgentEnd(makeEvent([{
      role: "assistant",
      content: [{ type: "toolCall", name: "read", id: "t1" }],
    }]));
  }
  await loopPromise;
  mock.timers.reset();
  return s;
}

function ledgerOutcomes(basePath: string): Array<string | undefined> {
  return (loadLedgerFromDisk(basePath)?.units ?? []).map((unit) => unit.outcome);
}

test("#3317 retry then success records retry and completed", async (t) => {
  const s = await runOutcomeLoop(t, {
    dispatches: 2,
    onVerification: (n, session) => {
      if (n === 1) {
        session.pendingVerificationRetry = {
          unitId: OUTCOME_UNIT.unitId,
          failureContext: "slice plan missing a task",
          attempt: 1,
        };
        mock.timers.tick(3000);
        return "retry";
      }
      session.active = false;
      return "continue";
    },
  });
  assert.deepEqual(ledgerOutcomes(s.basePath), ["retry", "completed"]);
});

test("#3317 a normal verification pause records paused", async (t) => {
  const s = await runOutcomeLoop(t, {
    dispatches: 1,
    onVerification: () => "pause",
  });
  assert.deepEqual(ledgerOutcomes(s.basePath), ["paused"]);
});

test("#3317 a refused recovery route leaves the outcome absent", async (t) => {
  const s = await runOutcomeLoop(t, {
    dispatches: 1,
    pauseMode: "refused-route",
    onVerification: () => "pause",
  });
  assert.deepEqual(ledgerOutcomes(s.basePath), [undefined]);
});

test("#3317 a verification pause without a pause row leaves the outcome absent", async (t) => {
  const s = await runOutcomeLoop(t, {
    dispatches: 1,
    pauseMode: "missing-row",
    onVerification: () => "pause",
  });
  assert.deepEqual(ledgerOutcomes(s.basePath), [undefined]);
});

test("#3317 a stop during finalize leaves the outcome absent", async (t) => {
  const s = await runOutcomeLoop(t, {
    dispatches: 1,
    stopDuringFinalize: true,
    onVerification: () => "abort",
  });
  assert.deepEqual(ledgerOutcomes(s.basePath), [undefined]);
});

test("#3317 a retry stopped by the guard leaves the outcome absent", async (t) => {
  const s = await runOutcomeLoop(t, {
    dispatches: 1,
    retryStops: true,
    onVerification: (n, session) => {
      session.pendingVerificationRetry = {
        unitId: OUTCOME_UNIT.unitId,
        failureContext: "slice plan missing a task",
        attempt: 1,
      };
      return "retry";
    },
  });
  assert.deepEqual(ledgerOutcomes(s.basePath), [undefined]);
});

function markRetry(session: ReturnType<typeof makeLoopSession>, attempt: number, label: string): void {
  session.pendingVerificationRetry = {
    unitId: OUTCOME_UNIT.unitId,
    failureContext: `${label} attempt ${attempt}`,
    attempt,
  };
  mock.timers.tick(3000);
}

function stuckFindings(basePath: string): ForensicAnomaly[] {
  const anomalies: ForensicAnomaly[] = [];
  detectStuckLoops(loadLedgerFromDisk(basePath)?.units ?? [], anomalies);
  return anomalies;
}

test("#3317 retry retry abort stays reported after a pause rewrite", async (t) => {
  const s = await runOutcomeLoop(t, {
    dispatches: 3,
    onVerification: (n, session) => {
      if (n < 3) {
        markRetry(session, n, "abort-chain");
        return "retry";
      }
      return "abort";
    },
  });
  const rows = loadLedgerFromDisk(s.basePath)?.units ?? [];
  assert.equal(rows.length, 3);
  assert.equal(rows[2]?.autoSessionKey, undefined, "the abort pause must rewrite the last row without a session id");
  assert.equal(rows[2]?.outcome, undefined);
  const findings = stuckFindings(s.basePath);
  assert.equal(findings.length, 1, `abort after retries should stay reported: ${findings.map((a) => a.summary).join(", ")}`);
});

test("#3317 six resumed retry and pause starts stay reported", async (t) => {
  let basePath: string | undefined;
  for (let round = 0; round < 3; round++) {
    const s = await runOutcomeLoop(t, {
      dispatches: 2,
      sessionKey: "session-a",
      basePath,
      now: 10_000 + round * 100_000,
      onVerification: (n, session) => {
        if (n === 1) {
          markRetry(session, 1, `resume-${round}`);
          return "retry";
        }
        return "pause";
      },
    });
    basePath = s.basePath;
    if (round < 2) closeDatabase();
  }
  const rows = loadLedgerFromDisk(basePath!)?.units ?? [];
  assert.equal(rows.length, 6);
  const findings = stuckFindings(basePath!);
  assert.equal(findings.length, 1, `six unfinished starts should stay reported: ${findings.map((a) => a.summary).join(", ")}`);
});

test("#3317 nine starts across three retry retry pause sessions stay reported", async (t) => {
  let basePath: string | undefined;
  for (let round = 0; round < 3; round++) {
    const s = await runOutcomeLoop(t, {
      dispatches: 3,
      sessionKey: `session-${round}`,
      basePath,
      now: 10_000 + round * 100_000,
      onVerification: (n, session) => {
        if (n < 3) {
          markRetry(session, n, `session-${round}`);
          return "retry";
        }
        return "pause";
      },
    });
    basePath = s.basePath;
    if (round < 2) closeDatabase();
  }
  const rows = loadLedgerFromDisk(basePath!)?.units ?? [];
  assert.equal(rows.length, 9);
  const findings = stuckFindings(basePath!);
  assert.equal(findings.length, 1, `nine unfinished starts should stay reported: ${findings.map((a) => a.summary).join(", ")}`);
});

test("#3317 a finalize timeout after retries stays reported", { timeout: 120_000 }, async (t) => {
  const s = await runOutcomeLoop(t, {
    dispatches: 3,
    hangPreVerificationOn: 3,
    onVerification: (n, session) => {
      markRetry(session, n, "timeout-chain");
      return "retry";
    },
  });
  const rows = loadLedgerFromDisk(s.basePath)?.units ?? [];
  assert.equal(rows.length, 3);
  assert.equal(rows[2]?.outcome, undefined);
  const findings = stuckFindings(s.basePath);
  assert.equal(findings.length, 1, `timeout after retries should stay reported: ${findings.map((a) => a.summary).join(", ")}`);
});

test("#3317 a user pause during finalize leaves the outcome absent", async (t) => {
  const s = await runOutcomeLoop(t, {
    dispatches: 1,
    userPauseDuringFinalize: true,
    onVerification: () => "continue",
  });
  assert.deepEqual(ledgerOutcomes(s.basePath), [undefined]);
});

test("#3317 retry pause three times then completed then pause stays reported with 4", async (t) => {
  let basePath: string | undefined;
  for (let round = 0; round < 3; round++) {
    const s = await runOutcomeLoop(t, {
      dispatches: 2,
      sessionKey: "session-a",
      basePath,
      now: 10_000 + round * 100_000,
      onVerification: (n, session) => {
        if (n === 1) {
          markRetry(session, 1, `shown-${round}`);
          return "retry";
        }
        return "pause";
      },
    });
    basePath = s.basePath;
    closeDatabase();
  }
  {
    const s = await runOutcomeLoop(t, {
      dispatches: 1,
      sessionKey: "session-a",
      basePath,
      now: 10_000 + 3 * 100_000,
      onVerification: (_n, session) => {
        session.active = false;
        return "continue";
      },
    });
    basePath = s.basePath;
    const shown = stuckFindings(basePath!);
    assert.equal(shown.length, 1, `the finding must be shown before the last pause: ${shown.map((a) => a.summary).join(", ")}`);
    assert.ok(shown[0]?.summary.includes("4 times"), shown[0]?.summary);
    closeDatabase();
  }
  const s = await runOutcomeLoop(t, {
    dispatches: 1,
    sessionKey: "session-a",
    basePath,
    now: 10_000 + 4 * 100_000,
    onVerification: () => "pause",
  });
  const findings = stuckFindings(s.basePath);
  assert.equal(findings.length, 1, `a later pause must not hide the finding: ${findings.map((a) => a.summary).join(", ")}`);
  assert.ok(findings[0]?.summary.includes("4 times"), findings[0]?.summary);
});

test("#3317 a user stop during finalize leaves the outcome absent", async (t) => {
  const s = await runOutcomeLoop(t, {
    dispatches: 2,
    onVerification: (n, session) => {
      if (n === 1) {
        markRetry(session, 1, "stop-during-finalize");
        return "retry";
      }
      return "continue";
    },
    userStopDuringFinalize: true,
  });
  assert.deepEqual(ledgerOutcomes(s.basePath), ["retry", undefined]);
});

test("#3317 a finished milestone still records completed", async (t) => {
  const s = await runOutcomeLoop(t, {
    dispatches: 1,
    milestoneComplete: true,
    onVerification: () => "continue",
  });
  assert.deepEqual(ledgerOutcomes(s.basePath), ["completed"]);
});

test("#3317 project setup can finish before the first milestone", async (t) => {
  const s = await runOutcomeLoop(t, {
    dispatches: 1,
    projectSetup: true,
    onVerification: (_n, session) => {
      session.active = false;
      return "continue";
    },
  });
  assert.equal(s.currentMilestoneId, null);
  assert.deepEqual(ledgerOutcomes(s.basePath), ["completed"]);
});

test("#3317 a stop in progress before milestone cleanup keeps a repeated unit visible", async (t) => {
  const s = await runOutcomeLoop(t, {
    dispatches: 2,
    onVerification: (n, session) => {
      if (n === 1) {
        markRetry(session, n, "stop-in-progress");
        return "retry";
      }
      session.stopInProgress = true;
      session.active = false;
      return "continue";
    },
  });
  assert.equal(s.currentMilestoneId, "M001");
  assert.deepEqual(ledgerOutcomes(s.basePath), ["retry", undefined]);
  assert.equal(stuckFindings(s.basePath).length, 1);
});

test("#3317 a stop during retry closeout leaves the outcome absent", async (t) => {
  const s = await runOutcomeLoop(t, {
    dispatches: 1,
    onVerification: (n, session) => {
      markRetry(session, n, "interrupted-retry");
      session.stopInProgress = true;
      session.active = false;
      return "retry";
    },
  });
  assert.deepEqual(ledgerOutcomes(s.basePath), [undefined]);
});

for (const pauseMode of ["user-request", "other-unit", "earlier-start"] as const) {
  test(`#3317 verification cannot claim this pause (${pauseMode})`, async (t) => {
    const s = await runOutcomeLoop(t, {
      dispatches: 1,
      pauseMode,
      onVerification: () => "pause",
    });
    assert.deepEqual(ledgerOutcomes(s.basePath), [undefined]);
  });
}

// ─── Background jobs that ended before the current Attempt ───────────────────

type BgShell = (params: Record<string, unknown>, cwd?: string) => Promise<unknown>;
type AttemptTurn = (bgShell: BgShell, basePath: string) => Promise<void> | void;

const JOB_TASK = { milestoneId: "M001", sliceId: "S01", taskId: "T01" };
const JOB_VERIFY = `node -e "process.exit(require('fs').existsSync('broken')?1:0)"`;
const crashingJob = (label: string) => ({ action: "start", label, command: 'node -e "process.exit(1)"' });
/** A server that prints "port <name>" once a file <name> exists, and fails once a file "stop" exists. */
const runningServer = (label: string, extra: Record<string, unknown> = {}) => ({
  action: "start",
  label,
  command: `node -e "setInterval(()=>{const f=require('fs');for(const m of ['up','plain','4100'])if(f.existsSync(m)){f.rmSync(m);console.log('port '+m)}if(f.existsSync('stop')){f.writeFileSync('stopped','');process.exit(1)}},20)"`,
  ready_pattern: "port up",
  ...extra,
});
/**
 * The limit also covers a cold start from source: the first dispatch loads the
 * whole extension, which can take more than 30 seconds on a slow machine. The
 * clock is monotonic, because some cases freeze Date.
 */
const waitFor = async (condition: () => boolean, description: string) => {
  const deadline = performance.now() + 120_000;
  while (!condition()) {
    if (performance.now() > deadline) assert.fail(`timed out waiting for ${description}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
};
/**
 * Await work under the same limit. The helper below awaits nothing in another
 * way, so a failed case always reaches its clean-up. `stuck` ends the wait early.
 */
const within = async (work: Promise<unknown> | void, description: string, stuck = () => false) => {
  let settled = false;
  const result = Promise.resolve(work).finally(() => { settled = true; });
  result.catch(() => {}); // Reported by the return below, or too late to matter.
  await waitFor(() => settled || stuck(), description);
  assert.ok(settled, `stuck while waiting for ${description}`);
  await result;
};
const onlyJob = () => {
  assert.equal(processes.size, 1);
  return [...processes.values()][0];
};
const serverPrints = async (basePath: string, name: string) => {
  writeFileSync(join(basePath, name), "");
  await waitFor(() => onlyJob().output.some(({ line }) => line === `port ${name}`), `the server to print ${name}`);
};
const jobsExited = () => waitFor(
  () => [...processes.values()].every(({ proc, alive }) =>
    !alive && (!proc?.pid || proc.exitCode !== null || proc.signalCode !== null)),
  "background jobs to exit",
);
const stopServers = async (basePath: string) => {
  writeFileSync(join(basePath, "stop"), "");
  await jobsExited();
};

/**
 * Drive one model turn per Attempt through the real loop, Attempt claim and
 * verification gate. A passed gate moves on to T02. Jobs start through the
 * registered bg_shell tool. Returns what each gate run did with the ended jobs,
 * by job label.
 */
async function runAttemptsWithJobs(t: TestContext, turns: AttemptTurn[], opts: {
  beforeLoop?: AttemptTurn;
  /** The only Attempt was claimed and settled elsewhere: the loop resumes at verification. */
  verifyOnly?: boolean;
  /** Auto mode pauses between the last turn and its gate, and resumes at verification. */
  pauseBeforeLastGate?: boolean;
  boundary?: LoopDeps["taskExecutionBoundary"];
  taskAuthority?: VerificationContext["taskAuthority"];
} = {}) {
  _resetPendingResolve();
  const s = makeLoopSession();
  const basePath = realpathSync(s.basePath);
  approvedProject(basePath);
  const tasksDir = join(basePath, ".gsd", "milestones", "M001", "slices", "S01", "tasks");
  mkdirSync(tasksDir, { recursive: true });
  writeFileSync(join(tasksDir, "..", "S01-PLAN.md"), "# Slice Plan\n\n- [ ] **T01:** task one\n- [ ] **T02:** task two\n");
  t.after(async () => {
    await stopServers(basePath).finally(cleanupAll);
    closeDatabase();
    rmSync(basePath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  openDatabase(join(basePath, ".gsd", "gsd.db"));
  insertMilestone({ id: "M001", title: "Test Milestone", status: "active" });
  insertSlice({ id: "S01", milestoneId: "M001", title: "Test Slice", status: "active" });
  for (const id of ["T01", "T02"]) {
    writeFileSync(join(tasksDir, `${id}-PLAN.md`), "# Task Plan\n");
    insertTask({
      id, milestoneId: "M001", sliceId: "S01", title: `Task ${id}`, status: "pending",
      planning: { verify: JOB_VERIFY },
    });
  }
  const workerId = registerAutoWorker({ projectRootRealpath: basePath });
  const lease = claimMilestoneLease(workerId, "M001");
  if (!lease.ok) throw new Error("fixture lease claim failed");

  const sessionManager = { getSessionFile: () => join(basePath, "session.json") };
  let execute: (...args: unknown[]) => Promise<unknown> = async () => assert.fail("bg_shell is not registered");
  registerBgShellTool(
    { registerTool: (tool: { execute: typeof execute }) => { execute = tool.execute; } } as never,
    { latestCtx: null, refreshWidget: () => {} },
  );
  const bgShell: BgShell = (params, cwd = basePath) =>
    execute("call", params, undefined, undefined, { cwd, sessionManager });
  let taskId = "T01";
  const runTurn = async (turn: AttemptTurn, index: number) => {
    await within(turn(bgShell, basePath), `turn ${index + 1}`);
    await within(stageTaskCompletion({
      invocation: { idempotencyKey: `test:ended-jobs:stage:${index}`, sourceTransport: "internal", actorType: "agent", actorId: workerId },
      basePath,
      task: { ...JOB_TASK, taskId },
      completion: {
        oneLiner: "Task completed", narrative: "Awaits host verification.", verification: "Not run yet.",
        deviations: "None.", knownIssues: "None.", keyFiles: [], keyDecisions: [],
        blockerDiscovered: false, verificationEvidence: [],
      },
    }), `the completion of turn ${index + 1}`);
  };

  await within(opts.beforeLoop?.(bgShell, basePath), "the jobs before the loop");
  if (opts.verifyOnly) {
    const dispatch = recordDispatchClaim({
      traceId: "seed-ended-jobs", workerId, milestoneLeaseToken: lease.token,
      ...JOB_TASK, unitType: "execute-task", unitId: "M001/S01/T01",
    });
    if (!dispatch.ok) throw new Error("fixture dispatch claim failed");
    claimTaskAttempt({
      invocation: { idempotencyKey: "test:ended-jobs:claim", sourceTransport: "internal", actorType: "test" },
      task: JOB_TASK, workerId, milestoneLeaseToken: lease.token, coordinationDispatchId: dispatch.dispatchId,
    });
    await runTurn(turns[0], 0);
    markCanceled(dispatch.dispatchId, "paused after the Attempt settled");
  }

  const ctx = makeMockCtx();
  ctx.ui = { notify: () => {}, setStatus: () => {}, setWidget: () => {} };
  ctx.sessionManager = sessionManager;
  const pi = makeMockPi();
  Object.assign(s, {
    basePath, originalBasePath: basePath, canonicalProjectRoot: basePath,
    workerId, milestoneLeaseToken: lease.token,
  });
  const gates: Array<{ outcome: string; blocking: string[]; ignored: string[] }> = [];
  const retryContexts: string[] = [];
  let pausePending = opts.pauseBeforeLastGate === true;
  const deps = makeMockDeps({
    isDbAvailable: () => true,
    deriveState: async (path) => ({
      ...await makeMockDeps().deriveState(path),
      activeTask: { id: taskId, title: `Task ${taskId}` },
    }),
    resolveDispatch: async () => ({
      action: "dispatch", unitType: "execute-task", unitId: `M001/S01/${taskId}`, prompt: "do the thing",
    }),
    taskExecutionBoundary: opts.boundary ?? runWithTaskExecutionAttempt,
    taskPublicationBoundary: publishVerifiedTaskExecution,
    runPostUnitVerification: async (vctx, pauseAuto) => {
      if (pausePending && pi.calls.length === turns.length) {
        pausePending = false;
        s.active = false;
        return "pause";
      }
      const outcome = await runPostUnitVerification({ ...vctx, taskAuthority: opts.taskAuthority }, pauseAuto);
      const evidence = JSON.parse(readFileSync(join(tasksDir, `${taskId}-VERIFY.json`), "utf8")) as { runtimeErrors?: RuntimeError[] };
      const jobs = (blocking: boolean) => (evidence.runtimeErrors ?? [])
        .filter((error) => error.source === "bg-shell" && error.blocking === blocking)
        .map((error) => /^\[(.+?)\]/.exec(error.message)?.[1] ?? error.message);
      gates.push({ outcome, blocking: jobs(true), ignored: jobs(false) });
      retryContexts.push(s.pendingVerificationRetry?.failureContext ?? "");
      if (outcome === "continue") taskId = "T02";
      if (gates.length < turns.length) return outcome;
      s.active = false;
      // The gate has answered. A last retry would only wait for its backoff.
      return outcome === "retry" ? "pause" : outcome;
    },
    postUnitPostVerification: async () => "continue" as const,
  });

  let ended = true;
  const startLoop = () => {
    ended = false;
    const loop = autoLoop(ctx, pi, s, deps).finally(() => { ended = true; });
    loop.catch(() => {}); // The caller awaits it later, or never when a turn fails.
    return loop;
  };
  // No turn is left, so a loop that asks for one would wait for it forever.
  const loopEnds = (loop: Promise<void>) => within(loop, "the loop to end after the last turn", _hasPendingResolveForTest);
  try {
    const loop = startLoop();
    if (!opts.verifyOnly) {
      for (const [index, turn] of turns.entries()) {
        await waitFor(
          () => ended || (pi.calls.length === index + 1 && _hasPendingResolveForTest()),
          `dispatch of Attempt ${index + 1}`,
        );
        if (ended) break;
        await runTurn(turn, index);
        resolveAgentEnd(makeEvent());
      }
    }
    await loopEnds(loop);
    if (opts.pauseBeforeLastGate) {
      assert.equal(gates.length, turns.length - 1, "the pause must come before the last gate");
      s.active = true;
      await loopEnds(startLoop());
    }
  } finally {
    // When a case fails, the loop may still wait for its agent. Cancel until it has ended.
    t.mock.timers.reset();
    s.active = false;
    await waitFor(() => {
      if (!ended) resolveAgentEndCancelled();
      return ended;
    }, "the loop to end");
  }
  assert.equal(pi.calls.length, opts.verifyOnly ? 0 : turns.length, "each turn must run the model once");
  return { gates, retryContexts };
}

const crashOld: AttemptTurn = async (bgShell) => {
  await bgShell(crashingJob("old"));
  await jobsExited();
};
const cleanTurn: AttemptTurn = () => {};
/** Try 1 leaves a server running and fails on its Verify command. */
const leaveServer = (extra?: Record<string, unknown>): AttemptTurn => async (bgShell, basePath) => {
  await bgShell(runningServer("old", extra));
  writeFileSync(join(basePath, "broken"), "");
};
const FAILED_BY_OLD = { outcome: "retry", blocking: ["old"], ignored: [] };
const FAILED_BY_VERIFY = { outcome: "retry", blocking: [], ignored: [] };
const PASSED_DESPITE_OLD = { outcome: "continue", blocking: [], ignored: ["old"] };

for (const [ending, turn] of [
  ["crashed", crashOld],
  ["could not start", async (bgShell, basePath) => {
    await bgShell(crashingJob("old"), join(basePath, "missing-folder"));
    await jobsExited();
    assert.equal(onlyJob().proc.pid, undefined, "the spawn itself must fail");
  }],
  ["was stopped by a signal", async (bgShell) => {
    await bgShell(runningServer("old"));
    const { id } = onlyJob();
    await bgShell({ action: "signal", id, signal_name: "SIGKILL" });
    await jobsExited();
    assert.ok(processes.has(id), "bg_shell must still remember the job");
  }],
] satisfies Array<[string, AttemptTurn]>) {
  test(`ended jobs: a job that ${ending} in an earlier Attempt does not fail a clean retry`, async (t) => {
    const { gates } = await runAttemptsWithJobs(t, [turn, cleanTurn]);
    assert.deepEqual(gates, [FAILED_BY_OLD, PASSED_DESPITE_OLD]);
  });
}

test("ended jobs: an old crash fails neither the clean retry nor the next task", async (t) => {
  const { gates } = await runAttemptsWithJobs(t, [crashOld, cleanTurn, cleanTurn]);
  assert.deepEqual(gates, [FAILED_BY_OLD, PASSED_DESPITE_OLD, PASSED_DESPITE_OLD]);
  assert.ok(readLatestTaskAttempt({ ...JOB_TASK, taskId: "T02" }), "the last turn must run T02");
});

test("ended jobs: a job that crashed before the first Attempt does not fail it", async (t) => {
  const { gates } = await runAttemptsWithJobs(t, [cleanTurn], { beforeLoop: crashOld });
  assert.deepEqual(gates, [PASSED_DESPITE_OLD]);
});

test("ended jobs: a retry with an old and a new crash fails and names only the new job", async (t) => {
  const { gates, retryContexts } = await runAttemptsWithJobs(t, [crashOld, async (bgShell) => {
    await bgShell(crashingJob("new"));
    await jobsExited();
  }]);
  assert.deepEqual(gates, [FAILED_BY_OLD, { outcome: "retry", blocking: ["new"], ignored: ["old"] }]);
  assert.match(retryContexts[1], /\[new\]/);
  assert.doesNotMatch(retryContexts[1], /\[old\]/);
});

test("ended jobs: a job that reports something after its end does not fail a clean retry", async (t) => {
  const { gates } = await runAttemptsWithJobs(t, [crashOld, () => {
    onlyJob().proc.stdout!.emit("data", Buffer.from("Listening on port 4321\n"));
    assert.equal(onlyJob().events.at(-1)!.type, "port_open");
  }]);
  assert.deepEqual(gates, [FAILED_BY_OLD, PASSED_DESPITE_OLD]);
});

test("ended jobs: a job that crashes in the current Attempt fails verification", async (t) => {
  const { gates } = await runAttemptsWithJobs(t, [crashOld]);
  assert.deepEqual(gates, [FAILED_BY_OLD]);
});

for (const persist of [false, true]) {
  test(`ended jobs: a server from an earlier Attempt that fails now fails verification (persistent: ${persist})`, async (t) => {
    const { gates } = await runAttemptsWithJobs(t, [
      leaveServer({ persist_across_sessions: persist }),
      async (_bgShell, basePath) => {
        rmSync(join(basePath, "broken"));
        await stopServers(basePath);
      },
    ]);
    assert.deepEqual(gates, [FAILED_BY_VERIFY, FAILED_BY_OLD]);
  });
}

test("ended jobs: an old job that is restarted and crashes again fails verification", async (t) => {
  const { gates } = await runAttemptsWithJobs(t, [crashOld, async (bgShell) => {
    const { id } = onlyJob();
    await bgShell({ action: "restart", id });
    await jobsExited();
    assert.equal(onlyJob().restartCount, 1);
  }]);
  assert.deepEqual(gates, [FAILED_BY_OLD, FAILED_BY_OLD]);
});

test("ended jobs: a job whose kill was refused fails verification when it ends later", async (t) => {
  const { gates } = await runAttemptsWithJobs(t, [
    async (bgShell) => {
      await bgShell(runningServer("old"));
      // Node reports a kill that the system refused this way; the job itself runs on.
      onlyJob().proc.emit("error", new Error("kill EPERM"));
    },
    async (_bgShell, basePath) => {
      await stopServers(basePath);
      assert.equal(onlyJob().events.filter(({ type }) => type === "crashed").length, 2);
    },
  ]);
  assert.deepEqual(gates, [FAILED_BY_OLD, FAILED_BY_OLD]);
});

test("ended jobs: an end that Node reports after the claim counts for the current Attempt", async (t) => {
  const { gates } = await runAttemptsWithJobs(t, [jobsExited, cleanTurn], {
    beforeLoop: async (bgShell) => { await bgShell(runningServer("old")); },
    boundary: (input, run, deps) => runWithTaskExecutionAttempt(input, run, {
      ...deps,
      readLatestTaskAttempt: (task) => {
        const { cwd, proc } = onlyJob();
        if (!existsSync(join(cwd, "stop"))) {
          // Hold the event loop until the job has ended, directly before the claim.
          const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
          writeFileSync(join(cwd, "stop"), "");
          for (let i = 0; i < 1_000 && !existsSync(join(cwd, "stopped")); i++) pause(10);
          pause(300);
          assert.ok(existsSync(join(cwd, "stopped")));
          assert.equal(proc.exitCode, null, "Node must not know about the end yet");
        }
        return deps.readLatestTaskAttempt(task);
      },
    }),
  });
  assert.deepEqual(gates, [FAILED_BY_OLD, PASSED_DESPITE_OLD]);
});

test("ended jobs: a replayed claim does not hide a crash of its Attempt", async (t) => {
  const claims: string[] = [];
  let bgShell: BgShell;
  const { gates } = await runAttemptsWithJobs(t, [cleanTurn], {
    beforeLoop: async (shell, basePath) => {
      bgShell = shell;
      await crashOld(shell, basePath);
    },
    boundary: (input, run, deps) => {
      const recorded = {
        ...deps,
        claimTaskAttempt: (claim: Parameters<typeof claimTaskAttempt>[0]) => {
          const receipt = deps.claimTaskAttempt(claim);
          claims.push(receipt.status);
          return receipt;
        },
      };
      return runWithTaskExecutionAttempt(input, async () => {
        await bgShell(crashingJob("new"));
        await jobsExited();
        return runWithTaskExecutionAttempt(input, run, recorded);
      }, recorded);
    },
  });
  assert.deepEqual(claims, ["committed", "replayed"]);
  assert.deepEqual(gates, [{ outcome: "retry", blocking: ["new"], ignored: ["old"] }]);
});

test("ended jobs: a resume that only verifies still ignores an old crash", async (t) => {
  const { gates } = await runAttemptsWithJobs(t, [crashOld, cleanTurn], { pauseBeforeLastGate: true });
  assert.deepEqual(gates, [FAILED_BY_OLD, PASSED_DESPITE_OLD]);
});

test("ended jobs: a resume that only verifies fails on a crash of its Attempt", async (t) => {
  const { gates } = await runAttemptsWithJobs(t, [crashOld], { pauseBeforeLastGate: true });
  assert.deepEqual(gates, [FAILED_BY_OLD]);
});

for (const [when, turn, beforeLoop] of [
  ["during", crashOld, undefined],
  ["before", cleanTurn, crashOld],
] satisfies Array<[string, AttemptTurn, AttemptTurn | undefined]>) {
  test(`ended jobs: a crash ${when} an Attempt that was claimed elsewhere fails verification`, async (t) => {
    const { gates } = await runAttemptsWithJobs(t, [turn], { beforeLoop, verifyOnly: true });
    assert.deepEqual(gates, [FAILED_BY_OLD]);
  });
}

test("ended jobs: a crash recorded before its own job started fails verification", async (t) => {
  const { gates } = await runAttemptsWithJobs(t, [async (bgShell, basePath) => {
    await bgShell(runningServer("old"));
    // The system clock is set back while the job ends, and then corrected.
    const claimedAt = Date.parse(readLatestTaskAttempt(JOB_TASK)!.startedAt!);
    t.mock.timers.enable({ apis: ["Date"], now: claimedAt - 10 });
    await stopServers(basePath);
    t.mock.timers.reset();
    assert.ok(onlyJob().events.at(-1)!.timestamp < onlyJob().startedAt);
  }]);
  assert.deepEqual(gates, [FAILED_BY_OLD]);
});

for (const [earlier, beforeClockChange, afterClockChange] of [
  ["its own ready event", async (basePath) => {
    await serverPrints(basePath, "up");
    assert.equal(onlyJob().events.at(-1)!.type, "ready");
  }],
  ["an earlier end", () => { onlyJob().proc.emit("error", new Error("kill EPERM")); }],
  ["its own output", (basePath) => serverPrints(basePath, "plain"), (basePath) => serverPrints(basePath, "4100")],
] satisfies Array<[string, (basePath: string) => Promise<void> | void, ((basePath: string) => Promise<void>)?]>) {
  test(`ended jobs: a crash recorded before ${earlier} fails verification`, async (t) => {
    const { gates } = await runAttemptsWithJobs(t, [
      leaveServer({ persist_across_sessions: true }),
      async (_bgShell, basePath) => {
        rmSync(join(basePath, "broken"));
        await beforeClockChange(basePath);
        const claimedAt = Date.parse(readLatestTaskAttempt(JOB_TASK)!.startedAt!);
        t.mock.timers.enable({ apis: ["Date"], now: claimedAt - 10 });
        await afterClockChange?.(basePath);
        await stopServers(basePath);
        t.mock.timers.reset();
        assert.equal(onlyJob().events.at(-1)!.timestamp, claimedAt - 10);
      },
    ]);
    assert.deepEqual(gates, [FAILED_BY_VERIFY, FAILED_BY_OLD]);
  });
}

for (const [oddity, clockAtClaim, taskAuthority] of [
  ["in the millisecond of the Attempt claim", (endedAt) => endedAt],
  ["after an Attempt claim whose clock was set back", (endedAt) => endedAt - 10],
  ["without a recorded end", () => { onlyJob().events.length = 0; }],
  ["before an Attempt without a recorded start", () => {}, {
    readLatestTaskAttempt: (task) => {
      const attempt = readLatestTaskAttempt(task);
      return attempt && { ...attempt, startedAt: undefined };
    },
    readTaskTechnicalVerdict,
    recordTaskTechnicalVerdict,
    invalidateTaskTechnicalPass,
    routeTaskFailure: recordFailureAndSelectRecovery,
  }],
] satisfies Array<[string, (endedAt: number) => number | void, VerificationContext["taskAuthority"]?]>) {
  test(`ended jobs: a job that ended ${oddity} does not fail a clean Attempt`, async (t) => {
    let now: number | undefined;
    const { gates } = await runAttemptsWithJobs(t, [() => {
      t.mock.timers.reset();
      const claimedAt = Date.parse(readLatestTaskAttempt(JOB_TASK)!.startedAt!);
      if (now !== undefined) assert.equal(claimedAt, now);
    }], {
      beforeLoop: async (bgShell, basePath) => {
        await crashOld(bgShell, basePath);
        now = clockAtClaim(onlyJob().events.at(-1)!.timestamp) ?? undefined;
        if (now !== undefined) t.mock.timers.enable({ apis: ["Date"], now });
      },
      taskAuthority,
    });
    assert.deepEqual(gates, [PASSED_DESPITE_OLD]);
  });
}

test("ended jobs: a crashed job without a child process fails verification", async (t) => {
  let child: ReturnType<typeof onlyJob>["proc"];
  const { gates } = await runAttemptsWithJobs(t, [() => { onlyJob().proc = child; }], {
    beforeLoop: async (bgShell, basePath) => {
      await crashOld(bgShell, basePath);
      child = onlyJob().proc;
      Reflect.deleteProperty(onlyJob(), "proc");
    },
  });
  assert.deepEqual(gates, [FAILED_BY_OLD]);
});
