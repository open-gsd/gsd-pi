// Project/App: gsd-pi
// File Purpose: Canonical blocker completion receipts name the recorded recovery action (#2267).

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, test } from "node:test";

process.env.GSD_WORKFLOW_EXECUTORS_MODULE = fileURLToPath(
  new URL("../tools/workflow-tool-executors.ts", import.meta.url),
);

import {
  _getAdapter,
  closeDatabase,
  openDatabase,
} from "../gsd-db.ts";
import {
  claimTaskAttempt,
  settleTaskAttempt,
} from "../task-execution-domain-operation.ts";
import { runPostUnitVerification } from "../auto-verification.ts";
import { handleTaskRecoveryResume } from "../commands-task-recovery.ts";
import { openAutoPause, setAutoPauseBlockerId } from "../db/writers/auto-pauses.ts";
import { resolveEscalation } from "../escalation.ts";
import { clearPausedSession } from "../interrupted-session.ts";
import { findPauseLifecycleId, openPauseBlockerRow } from "../pause-blocker-domain-operation.ts";
import {
  readTaskRecoveryResumeEligibility,
  readTaskRecoveryRoute,
} from "../task-recovery-domain-operation.ts";
import { handleReplanTask } from "../tools/replan-task.ts";
import { executeTaskComplete } from "../tools/workflow-tool-executors.ts";
import type { ExecutionInvocation } from "../execution-invocation.ts";

// A blocker that needs a person still routes as `fatal` (abort, operator resume).
const OUT_OF_SURFACE_BLOCKER = {
  blockerDiscovered: true,
  knownIssues: "blocker category: out-of-surface-tool (needs gsd_requirement_update)",
};

const tempDirs = new Set<string>();

function db() {
  const adapter = _getAdapter();
  assert.ok(adapter);
  return adapter;
}

function row(sql: string): Record<string, unknown> {
  return db().prepare(sql).get() ?? {};
}

function invocation(key: string): ExecutionInvocation {
  return {
    idempotencyKey: key,
    sourceTransport: "pi-tool",
    actorType: "agent",
    traceId: key,
  };
}

function completionParams(): Record<string, unknown> {
  return {
    milestoneId: "M001",
    sliceId: "S01",
    taskId: "T01",
    oneLiner: "Staged the executor result",
    narrative: "The executor result is ready for independent host verification.",
    verification: "Executor reports the focused test passed.",
    deviations: "None.",
    knownIssues: "None.",
    keyFiles: ["src/task.ts"],
    keyDecisions: ["Host verification owns completion."],
    blockerDiscovered: false,
    verificationEvidence: [{
      command: "npm test",
      exitCode: 0,
      verdict: "pass",
      durationMs: 10,
    }],
  };
}

function createBase(): string {
  const basePath = mkdtempSync(join(tmpdir(), "gsd-blocker-route-2267-"));
  tempDirs.add(basePath);
  const phaseDir = join(basePath, ".gsd", "phases", "01-test");
  mkdirSync(phaseDir, { recursive: true });
  writeFileSync(join(phaseDir, "01-01-PLAN.md"), [
    "# S01: Completion identity",
    "",
    "## Tasks",
    "",
    "- [ ] **T01: Stage result** `est:10m`",
    "  - Do: Stage executor output",
    "  - Verify: npm test",
    "",
  ].join("\n"));
  assert.equal(openDatabase(join(basePath, ".gsd", "gsd.db")), true);
  db().exec(`
    INSERT INTO milestones (id, title, status, created_at)
    VALUES ('M001', 'Completion identity', 'active', '2026-07-12T00:00:00.000Z');
    INSERT INTO slices (milestone_id, id, title, status, created_at)
    VALUES ('M001', 'S01', 'Completion seam', 'active', '2026-07-12T00:00:00.000Z');
    INSERT INTO tasks (milestone_id, slice_id, id, title, status, verify, sequence)
    VALUES ('M001', 'S01', 'T01', 'Stage result', 'in_progress', 'npm test', 1);
  `);
  return basePath;
}

function claimCanonicalAttempt(basePath: string): string {
  db().exec(`
    INSERT INTO workers (
      worker_id, host, pid, started_at, version, last_heartbeat_at, status,
      project_root_realpath
    ) VALUES (
      'worker-1', 'test-host', 1, '2026-07-12T00:00:00.000Z', 'test',
      '2026-07-12T00:00:00.000Z', 'active', '${basePath.replaceAll("'", "''")}'
    );
    INSERT INTO milestone_leases (
      milestone_id, worker_id, fencing_token, acquired_at, expires_at, status
    ) VALUES (
      'M001', 'worker-1', 7, '2026-07-12T00:00:00.000Z',
      '2099-07-12T00:00:00.000Z', 'held'
    );
    INSERT INTO unit_dispatches (
      trace_id, turn_id, worker_id, milestone_lease_token,
      milestone_id, slice_id, task_id, unit_type, unit_id,
      status, attempt_n, started_at
    ) VALUES (
      'trace-claim', 'turn-claim', 'worker-1', 7,
      'M001', 'S01', 'T01', 'execute-task', 'M001/S01/T01',
      'claimed', 1, '2026-07-12T00:00:00.000Z'
    );
  `);
  const claim = claimTaskAttempt({
    invocation: invocation("fixture/claim"),
    task: { milestoneId: "M001", sliceId: "S01", taskId: "T01" },
    workerId: "worker-1",
    milestoneLeaseToken: 7,
    coordinationDispatchId: Number(row("SELECT id FROM unit_dispatches").id),
  });
  return claim.attemptId;
}

afterEach(() => {
  closeDatabase();
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  tempDirs.clear();
});

test("a canonical blocker receipt names the recorded recovery action and the resume call", async () => {
  const basePath = createBase();
  const attemptId = claimCanonicalAttempt(basePath);
  const blockerInvocation = invocation("pi:gsd_task_complete:blocker-call");
  const first = await executeTaskComplete({
    ...completionParams(),
    ...OUT_OF_SURFACE_BLOCKER,
  } as never, basePath, blockerInvocation);
  const firstDetails = first.details as Record<string, unknown>;
  assert.equal(firstDetails.nextStage, "route");
  assert.equal(typeof firstDetails.recoveryActionId, "string");
  const routedRecoveryActionId = String(firstDetails.recoveryActionId);
  assert.ok(routedRecoveryActionId.length > 0);
  assert.equal(firstDetails.recoveryActionId, readTaskRecoveryRoute(attemptId)?.recoveryActionId);

  const replay = await executeTaskComplete({
    ...completionParams(),
    ...OUT_OF_SURFACE_BLOCKER,
  } as never, basePath, blockerInvocation);

  const details = replay.details as Record<string, unknown>;
  assert.equal(typeof details.recoveryActionId, "string");
  assert.ok((details.recoveryActionId as string).length > 0);
  assert.equal(details.recoveryActionId, routedRecoveryActionId);
  assert.equal(details.action, firstDetails.action);
  assert.equal(details.resumeEligible, true);
  assert.equal(readTaskRecoveryRoute(attemptId)?.recoveryActionId, details.recoveryActionId);
  const text = String(replay.content[0]?.text);
  assert.ok(
    text.includes(`Recovery action ${routedRecoveryActionId} (${details.action}) is eligible for resume`),
    `notification must name the recovery action: ${text}`,
  );
  assert.ok(
    text.includes(`call gsd_task_recovery_resume with recoveryActionId "${routedRecoveryActionId}"`),
    `notification must name the sanctioned resume call: ${text}`,
  );
});

test("a canonical blocker receipt routes synchronously and names the recovery action (#2267)", async () => {
  const basePath = createBase();
  const attemptId = claimCanonicalAttempt(basePath);

  const result = await executeTaskComplete({
    ...completionParams(),
    ...OUT_OF_SURFACE_BLOCKER,
  } as never, basePath, invocation("pi:gsd_task_complete:blocker-call"));

  assert.equal(result.isError, undefined);
  const details = result.details as Record<string, unknown>;
  assert.equal(details.nextStage, "route");
  assert.equal(typeof details.recoveryActionId, "string");
  assert.ok((details.recoveryActionId as string).length > 0);
  assert.equal(details.recoveryActionId, readTaskRecoveryRoute(attemptId)?.recoveryActionId);
  const text = String(result.content[0]?.text);
  assert.ok(text.includes("Recovery action"), `notification must name the recovery action: ${text}`);
  assert.ok(
    text.includes(`call gsd_task_recovery_resume with recoveryActionId "${details.recoveryActionId}"`),
    `notification must name the sanctioned resume call: ${text}`,
  );
});

test("a canonical non-blocker completion stays on the verification notice without recovery fields", async () => {
  const basePath = createBase();
  claimCanonicalAttempt(basePath);

  const result = await executeTaskComplete(
    completionParams() as never,
    basePath,
    invocation("pi:gsd_task_complete:verify-call"),
  );

  assert.equal(result.isError, undefined);
  const details = result.details as Record<string, unknown>;
  assert.equal(details.nextStage, "verify");
  assert.equal("recoveryActionId" in details, false);
  assert.equal("action" in details, false);
  assert.equal(
    String(result.content[0]?.text),
    "Staged task T01; awaiting host verification before completion.",
  );
});

test("a plain blocker routes to the agent-owned replan and names the orchestrator exit", async () => {
  const basePath = createBase();
  const attemptId = claimCanonicalAttempt(basePath);

  const result = await executeTaskComplete({
    ...completionParams(),
    blockerDiscovered: true,
    narrative: "The Verify grep also matches the class this plan creates; it cannot pass as written.",
  } as never, basePath, invocation("pi:gsd_task_complete:plain-blocker"));

  const details = result.details as Record<string, unknown>;
  assert.equal(details.nextStage, "route");
  assert.equal(details.action, "replan");
  assert.equal(details.resumeEligible, undefined, "a replan has no operator resume");
  const route = readTaskRecoveryRoute(attemptId);
  assert.equal(route?.action, "replan");
  assert.equal(route?.recoveryOwner, "agent");
  assert.equal(route?.failureKind, "plan-invalid");
  assert.equal(route?.rationale, "The task plan cannot run as written.");
  const text = String(result.content[0]?.text);
  assert.ok(
    text.includes("the orchestrator dispatches the replan-task unit"),
    `notification must name the replan-task exit: ${text}`,
  );
});

// ── Blockers that still stop for a person: the reason and the commands ──────

const ESCALATION = {
  question: "Which Verify should the task use?",
  options: [
    { id: "A", label: "Scope the grep", tradeoffs: "Keeps the check." },
    { id: "B", label: "Drop the grep", tradeoffs: "Loses the check." },
  ],
  recommendation: "A",
  recommendationRationale: "Keeps the absence check.",
  continueWithDefault: true,
};

async function recordBlocker(basePath: string, key: string, extra: Record<string, unknown> = {}): Promise<void> {
  const result = await executeTaskComplete({
    ...completionParams(),
    oneLiner: "The Verify command cannot pass as written",
    blockerDiscovered: true,
    ...extra,
  } as never, basePath, invocation(key));
  assert.equal(result.isError, undefined, JSON.stringify(result.content));
}

/** Replan the blocked Task and claim the successor, the way auto-mode does. */
async function replanAndClaimSuccessor(basePath: string, predecessorId: string): Promise<string> {
  const replanned = await handleReplanTask({
    milestoneId: "M001", sliceId: "S01", taskId: "T01",
    title: "Stage result", description: "Same work with a corrected Verify.", estimate: "10m",
    files: ["src/task.ts"], verify: "npm test", inputs: ["blocker evidence"], expectedOutput: ["src/task.ts"],
    triggerReason: "durable recovery replan",
  }, basePath, invocation("fixture/replan"));
  assert.ok(!("error" in replanned), JSON.stringify(replanned));
  db().exec(`
    INSERT INTO unit_dispatches (
      trace_id, turn_id, worker_id, milestone_lease_token, milestone_id, slice_id, task_id,
      unit_type, unit_id, status, attempt_n, started_at
    ) VALUES ('trace-2', 'turn-2', 'worker-1', 7, 'M001', 'S01', 'T01',
      'execute-task', 'M001/S01/T01', 'claimed', 2, '2026-07-12T00:01:00.000Z');
  `);
  return claimTaskAttempt({
    invocation: invocation("fixture/claim-2"),
    task: { milestoneId: "M001", sliceId: "S01", taskId: "T01" },
    workerId: "worker-1",
    milestoneLeaseToken: 7,
    coordinationDispatchId: Number(row("SELECT MAX(id) AS id FROM unit_dispatches").id),
    retryOfAttemptId: predecessorId,
  }).attemptId;
}

/** Run the verification gate on the blocked Task and store the pause rows that pauseAuto stores. */
async function stopAtVerificationGate(basePath: string): Promise<string> {
  let message = "";
  const unit = { milestoneId: "M001", unitType: "execute-task", unitId: "M001/S01/T01" };
  const result = await runPostUnitVerification({
    s: {
      basePath,
      canonicalProjectRoot: basePath,
      currentUnit: { type: unit.unitType, id: unit.unitId },
      lastTaskRecoveryAbortId: null,
      pendingVerificationRetry: null,
      unclaimedUnitBudgets: new Map<string, number>(),
    },
    ctx: { ui: { notify() {} } },
    pi: {},
  } as never, async (_ctx, _pi, blockerKind, errorContext) => {
    message = errorContext?.message ?? "";
    openAutoPause({ ...unit, blockerKind, pausedAt: new Date().toISOString(), pauseReason: message });
    const lifecycleId = findPauseLifecycleId(unit);
    assert.ok(lifecycleId);
    setAutoPauseBlockerId(openPauseBlockerRow({
      lifecycleId, blockerKind, description: message, requestedAction: "Run /gsd auto.", idempotencyKey: "fixture/pause",
    }).blockerId);
  });
  assert.equal(result, "pause");
  return message;
}

for (const { label, extra, escalationEnabled, second, reason } of [
  {
    label: "a second blocker after the automatic replan",
    second: true,
    reason: "The task plan was already replanned once automatically, and the new plan is blocked too.",
  },
  {
    label: "a tool outside the task contract",
    extra: { knownIssues: "blocker category: out-of-surface-tool" },
    reason: "The task needs a tool that it is not allowed to use.",
  },
  {
    label: "an escalation while escalations are off",
    extra: { escalation: ESCALATION },
    reason: "The task asks for a decision that only you can make.",
  },
  {
    label: "an open escalation",
    extra: { escalation: ESCALATION },
    escalationEnabled: true,
    reason: "The task asks for a decision that only you can make.",
  },
]) {
  test(`stop for ${label}: the message gives the reason and commands that work`, async () => {
    const basePath = createBase();
    if (escalationEnabled) {
      writeFileSync(join(basePath, ".gsd", "PREFERENCES.md"), "---\nphases:\n  mid_execution_escalation: true\n---\n");
    }
    let attemptId = claimCanonicalAttempt(basePath);
    if (second) {
      await recordBlocker(basePath, "blocker-1");
      attemptId = await replanAndClaimSuccessor(basePath, attemptId);
    }
    await recordBlocker(basePath, "blocker-last", extra);
    const route = readTaskRecoveryRoute(attemptId);
    assert.equal(route?.action, "abort", "this blocker must stop for a person");

    const message = await stopAtVerificationGate(basePath);

    assert.ok(message.includes("Blocker: The Verify command cannot pass as written"), message);
    assert.ok(message.includes(`Why it stopped: ${reason}`), message);
    assert.equal(message.includes("Which Verify should the task use?"), escalationEnabled === true, message);
    const recoverId = /Run \/gsd recover (\S+) and/.exec(message)?.[1];
    assert.equal(recoverId, route.recoveryActionId);
    assert.ok(
      message.indexOf("Run /gsd auto. It closes this pause and stops again.") < message.indexOf("Run /gsd recover"),
      message,
    );

    // The steps must work in the printed order, and only in that order.
    if (escalationEnabled) {
      assert.equal(resolveEscalation(basePath, "M001", "S01", "T01", "A", "").status, "resolved");
    }
    assert.equal(readTaskRecoveryResumeEligibility(recoverId!).failedGuard, "open-blockers");
    clearPausedSession(); // the first thing /gsd auto does when it resumes
    assert.equal(readTaskRecoveryRoute(attemptId)?.resumeAuthorized, false, "/gsd auto alone does not continue the Task");
    const notes: string[] = [];
    await handleTaskRecoveryResume(recoverId!, {
      cwd: basePath,
      ui: { notify: (note: string) => notes.push(note), input: async () => "Corrected the Verify command" },
    } as never, basePath);
    assert.equal(readTaskRecoveryRoute(attemptId)?.resumeAuthorized, true, notes.join("\n"));
  });
}

test("a blocker without a stored route names only /gsd auto", async () => {
  const basePath = createBase();
  const attemptId = claimCanonicalAttempt(basePath);
  settleTaskAttempt({
    invocation: invocation("fixture/settle"),
    attemptId,
    outcome: "failed",
    failureClass: "blocker-discovered",
    summary: "The Verify command cannot pass as written",
    output: {},
  });

  const message = await stopAtVerificationGate(basePath);

  assert.ok(!message.includes("/gsd recover"), message);
  assert.ok(!message.includes("Why it stopped"), message);
  assert.ok(message.includes("1. Run /gsd auto. It replans the task once, or it stops again"), message);
});
