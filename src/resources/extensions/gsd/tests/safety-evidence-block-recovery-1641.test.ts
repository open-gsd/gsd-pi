// Project/App: gsd-pi
// File Purpose: Regression for #1641 / #1649 — a blocking safety evidence
// cross-reference mismatch must carry its sanctioned exit: the Task Attempt is
// settled/routed through the canonical recovery seam (recovery action minted),
// the pause notification surfaces the recoveryActionId + resume instruction,
// and the finalize break reason never routes into the verified-task
// publication boundary.

import test from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

import {
  postUnitPreVerification,
  resolveEvidenceRoutePresentation,
  type PostUnitContext,
} from "../auto-post-unit.ts";
import { AutoSession } from "../auto/session.ts";
import { executeDomainOperation } from "../db/domain-operation.ts";
import { readDomainOperationFence } from "../db/writers/lifecycle-commands.ts";
import { decideFinalizeResult } from "../auto/workflow-kernel.ts";
import {
  _getAdapter,
  closeDatabase,
  insertMilestone,
  insertSlice,
  insertTask,
  insertVerificationEvidence,
  openDatabase,
} from "../gsd-db.ts";
import { recordToolCall, recordToolResult, resetEvidence } from "../safety/evidence-collector.ts";
import {
  claimTaskAttempt,
  isTaskAttemptAwaitingVerification,
  readLatestTaskAttempt,
  settleTaskAttempt,
} from "../task-execution-domain-operation.ts";
import { readPendingTaskRecoveryContext, readTaskRecoveryRoute, recordFailureAndSelectRecovery } from "../task-recovery-domain-operation.ts";
import { renderTaskRecoveryDispatchContext } from "../auto-prompts.ts";
import { appendNotification, initNotificationStore, readNotifications, _resetNotificationStore, type NotifySeverity } from "../notification-store.ts";
import { peekLogs, readAuditLog, setLogBasePath, _resetLogs } from "../workflow-logger.ts";
import {
  invalidateTaskTechnicalPass,
  readTaskTechnicalVerdict,
  recordTaskTechnicalVerdict,
} from "../task-verification-domain-operation.ts";
import { routeEvidenceCrossReferenceBlock } from "../auto-verification.ts";
import { cleanup, git, makeTempRepo } from "./test-utils.ts";

const TASK = { milestoneId: "M001", sliceId: "S01", taskId: "T01" } as const;

function settleCanonicalTaskForHostVerification(basePath: string): string {
  const db = _getAdapter();
  assert.ok(db, "DB should be open before claiming canonical task authority");
  const now = "2026-08-08T00:00:00.000Z";
  db.prepare(`
    INSERT INTO workers (
      worker_id, host, pid, started_at, version, last_heartbeat_at, status,
      project_root_realpath
    ) VALUES ('evidence-worker', 'test-host', 1, ?, 'test', ?, 'active', ?)
  `).run(now, now, basePath);
  db.prepare(`
    INSERT INTO milestone_leases (
      milestone_id, worker_id, fencing_token, acquired_at, expires_at, status
    ) VALUES ('M001', 'evidence-worker', 7, ?, '2099-08-08T00:00:00.000Z', 'held')
  `).run(now);
  const dispatch = db.prepare(`
    INSERT INTO unit_dispatches (
      trace_id, turn_id, worker_id, milestone_lease_token,
      milestone_id, slice_id, task_id, unit_type, unit_id,
      status, attempt_n, started_at
    ) VALUES (
      'evidence-trace', 'evidence-turn', 'evidence-worker', 7,
      'M001', 'S01', 'T01', 'execute-task', 'M001/S01/T01',
      'claimed', 1, ?
    )
  `).run(now) as { lastInsertRowid: number | bigint };
  const claim = claimTaskAttempt({
    invocation: {
      idempotencyKey: "fixture:evidence-block-1641:claim",
      sourceTransport: "internal",
      actorType: "agent",
      actorId: "evidence-worker",
    },
    task: { ...TASK },
    workerId: "evidence-worker",
    milestoneLeaseToken: 7,
    coordinationDispatchId: Number(dispatch.lastInsertRowid),
  });
  settleTaskAttempt({
    invocation: {
      idempotencyKey: "fixture:evidence-block-1641:settle",
      sourceTransport: "internal",
      actorType: "agent",
      actorId: "evidence-worker",
    },
    attemptId: claim.attemptId,
    outcome: "succeeded",
    failureClass: "none",
    summary: "Executor result is ready for host evidence verification.",
    output: { verification: "npm test" },
  });
  return claim.attemptId;
}

test("blocking evidence-xref settles and routes the Attempt with a surfaced recoveryActionId (#1641/#1649)", async () => {
  const base = makeTempRepo("gsd-evidence-block-1641-");

  try {
    writeFileSync(join(base, ".gitignore"), ".gsd/\n");
    git(base, "add", ".gitignore");
    git(base, "commit", "-m", "chore: ignore gsd runtime");

    openDatabase(":memory:");
    insertMilestone({ id: "M001", title: "Milestone", status: "active" });
    insertSlice({ id: "S01", milestoneId: "M001", title: "Slice", status: "active" });
    insertTask({
      id: "T01",
      sliceId: "S01",
      milestoneId: "M001",
      title: "Add app entrypoint",
      status: "complete",
      oneLiner: "Added app entrypoint",
      keyFiles: ["app.js"],
      planning: {
        description: "Create app entrypoint",
        estimate: "small",
        files: ["app.js"],
        verify: "npm test",
        inputs: [],
        expectedOutput: ["app.js"],
        observabilityImpact: "none",
      },
    });
    insertVerificationEvidence({
      taskId: "T01",
      sliceId: "S01",
      milestoneId: "M001",
      command: "npm test",
      exitCode: 0,
      verdict: "passed",
      durationMs: 10,
    });
    const attemptId = settleCanonicalTaskForHostVerification(base);
    assert.equal(
      isTaskAttemptAwaitingVerification(readLatestTaskAttempt({ ...TASK })),
      true,
      "fixture Attempt must start in the awaiting-verification state",
    );

    writeFileSync(join(base, "app.js"), "console.log('ready');\n");
    resetEvidence();
    recordToolCall("call-1", "bash", { command: "npm test" });
    recordToolResult("call-1", "bash", "Command exited with code 1\nfailed\n", true);

    const s = new AutoSession();
    s.active = true;
    s.basePath = base;
    s.currentUnit = { type: "execute-task", id: "M001/S01/T01", startedAt: Date.now() };

    let pauseCalled = false;
    const notifications: string[] = [];
    const pctx: PostUnitContext = {
      s,
      ctx: {
        ui: { notify: (message: string) => notifications.push(message) },
      } as unknown as PostUnitContext["ctx"],
      pi: {} as PostUnitContext["pi"],
      buildSnapshotOpts: () => ({}),
      lockBase: () => base,
      stopAuto: async () => {},
      pauseAuto: async () => {
        pauseCalled = true;
      },
      updateProgressWidget: () => {},
    };

    const result = await postUnitPreVerification(pctx, {
      skipSettleDelay: true,
      skipWorktreeSync: true,
    });

    // The blocking branch returns the dedicated evidence-xref-blocked signal and pauses.
    assert.equal(result, "evidence-xref-blocked");
    assert.equal(pauseCalled, true);

    // The withheld verdict is durably recorded and the Attempt is routed out of
    // the awaiting-verification wedge — a resume no longer replays the
    // identical finalize sequence.
    const verdict = readTaskTechnicalVerdict(attemptId);
    assert.ok(verdict, "a host Technical Verdict must be recorded");
    assert.equal(verdict.verdict, "fail");
    assert.equal(
      isTaskAttemptAwaitingVerification(readLatestTaskAttempt({ ...TASK })),
      false,
      "the Attempt must leave the awaiting-verification state",
    );

    // The recovery action row exists — the sanctioned exit was minted.
    const route = readTaskRecoveryRoute(attemptId);
    assert.ok(route, "a recovery route must exist for the blocked Attempt");
    assert.ok(route.recoveryActionId.length > 0, "recoveryActionId must be minted");
    assert.equal(route.recoveryOwner, "agent");
    assert.deepEqual(s.lastSafetyBlockRecovery, {
      recoveryActionId: route.recoveryActionId,
      resumeInstruction: 'resume with /gsd auto to re-run the task',
    });

    // The pause notification carries the recoveryActionId and a resume
    // instruction, so the first pause already contains its sanctioned exit.
    const blockingNotification = notifications.find((message) =>
      message.includes("claimed passing verification"),
    );
    assert.ok(blockingNotification, `expected evidence-xref notification, got: ${notifications.join("\n")}`);
    assert.ok(
      blockingNotification.includes(route.recoveryActionId),
      `notification must surface the recoveryActionId: ${blockingNotification}`,
    );
    assert.match(blockingNotification, /resume with (\/gsd auto|gsd_task_recovery_resume)/);
    // The offending mismatch is surfaced (claimed vs recorded exit code).
    assert.match(blockingNotification, /Claimed exitCode=0 but actual exitCode=1/);

    // Finalize maps "evidence-xref-blocked" to a break reason that is NOT
    // complete-and-break, so the loop stops before the verified-task
    // publication boundary — the "Verified Task publication requires a passing
    // host Technical Verdict" throw is unreachable on this path.
    const safetyReason = `safety-evidence-block (recoveryActionId: ${route.recoveryActionId}; resume with /gsd auto to re-run the task)`;
    const decision = decideFinalizeResult({ action: "break", reason: safetyReason });
    assert.equal(decision.action, "stop");
  } finally {
    resetEvidence();
    closeDatabase();
    cleanup(base);
  }
});

test("evidence routing failure surfaces a supported retry instruction", (t) => {
  const base = makeTempRepo("gsd-evidence-route-rollback-");
  t.after(() => {
    closeDatabase();
    cleanup(base);
  });
  openDatabase(":memory:");
  insertMilestone({ id: "M001", title: "Milestone", status: "active" });
  insertSlice({ id: "S01", milestoneId: "M001", title: "Slice", status: "active" });
  insertTask({ id: "T01", sliceId: "S01", milestoneId: "M001", title: "Task", status: "complete" });
  const attemptId = settleCanonicalTaskForHostVerification(base);
  const attempt = readLatestTaskAttempt({ ...TASK });
  assert.ok(attempt);

  assert.throws(() => routeEvidenceCrossReferenceBlock({
    attempt: attempt!,
    basePath: base,
    mismatch: {
      command: "npm test",
      claimedExitCode: 0,
      actualExitCode: 1,
      reason: "Claimed exitCode=0 but actual exitCode=1",
    },
    taskAuthority: {
      readLatestTaskAttempt,
      readTaskTechnicalVerdict,
      recordTaskTechnicalVerdict,
      invalidateTaskTechnicalPass,
      routeTaskFailure: ((..._args: Parameters<typeof recordFailureAndSelectRecovery>) => {
        throw new Error("injected route failure");
      }) as typeof recordFailureAndSelectRecovery,
    },
  }), /injected route failure/);

  const verdict = readTaskTechnicalVerdict(attemptId);
  assert.ok(verdict, "the failing verdict remains durable when routing fails");
  assert.equal(
    isTaskAttemptAwaitingVerification(readLatestTaskAttempt({ ...TASK })),
    false,
    "the persisted failing verdict must advance the Attempt out of verification",
  );
  const presentation = resolveEvidenceRoutePresentation(null, "injected route failure");
  assert.deepEqual(presentation.recovery, {
    resumeInstruction: "resume with /gsd auto to retry evidence recovery routing",
  });
  assert.match(presentation.exitInstruction, /injected route failure/);
  assert.match(presentation.exitInstruction, /resume with \/gsd auto/);
});

test("a route conflict after an evidence block does not tell the user to run auto again (#3316)", async (t) => {
  const base = makeTempRepo("gsd-evidence-route-conflict-");
  t.after(() => {
    resetEvidence();
    closeDatabase();
    cleanup(base);
  });
  openDatabase(":memory:");
  insertMilestone({ id: "M001", title: "Milestone", status: "active" });
  insertSlice({ id: "S01", milestoneId: "M001", title: "Slice", status: "active" });
  insertTask({ id: "T01", sliceId: "S01", milestoneId: "M001", title: "Task", status: "complete" });
  insertVerificationEvidence({
    taskId: "T01", sliceId: "S01", milestoneId: "M001",
    command: "npm test", exitCode: 0, verdict: "passed", durationMs: 10,
  });
  settleCanonicalTaskForHostVerification(base);
  const { resultId } = readLatestTaskAttempt({ ...TASK })!;
  const fence = readDomainOperationFence();
  const foreign = executeDomainOperation({
    operationType: "test.foreign", idempotencyKey: `internal:auto:attempt.route:${resultId}`,
    expectedRevision: fence.revision, expectedAuthorityEpoch: fence.authorityEpoch,
    actorType: "test", sourceTransport: "test", payload: {},
  }, () => ({
    events: [{ eventType: "test.foreign", entityType: "task", entityId: "M001/S01/T01", payload: {}, destinations: ["test"] }],
    projections: [{ projectionKey: "test/foreign", projectionKind: "test", rendererVersion: "1" }],
  }));
  resetEvidence();
  recordToolCall("call-1", "bash", { command: "npm test" });
  recordToolResult("call-1", "bash", "Command exited with code 1\nfailed\n", true);

  const s = new AutoSession();
  s.active = true;
  s.basePath = base;
  s.currentUnit = { type: "execute-task", id: "M001/S01/T01", startedAt: Date.now() };
  const notifications: string[] = [];
  const pauses: Array<string | undefined> = [];
  const result = await postUnitPreVerification({
    s,
    ctx: { ui: { notify: (message: string) => notifications.push(message) } } as unknown as PostUnitContext["ctx"],
    pi: {} as PostUnitContext["pi"],
    buildSnapshotOpts: () => ({}),
    lockBase: () => base,
    stopAuto: async () => {},
    pauseAuto: async (_ctx, _pi, _kind, errorContext) => {
      pauses.push(errorContext?.message);
    },
    updateProgressWidget: () => {},
  }, { skipSettleDelay: true, skipWorktreeSync: true });

  assert.equal(result, "evidence-xref-blocked");
  const blocked = notifications.find((message) => message.includes("claimed passing verification")) ?? "";
  assert.ok(blocked.includes(foreign.operationId), blocked);
  // Without a message of its own, the real pauseAuto prints "/gsd auto to resume".
  assert.equal(pauses.length, 1);
  assert.match(pauses[0] ?? "", /report the task recovery conflict/);
  for (const text of [blocked, pauses[0] ?? "", s.lastSafetyBlockRecovery?.resumeInstruction ?? ""]) {
    assert.doesNotMatch(text, /resume with \/gsd auto|to retry evidence recovery routing/);
  }
  assert.match(s.lastSafetyBlockRecovery?.resumeInstruction ?? "", /report the task recovery conflict/);
});

const lint = "bin/lint app/a.rb app/b.rb test/a_test.rb";
const missing = "bundle exec rspec spec/never_spec.rb";

async function checkClaims(
  t: test.TestContext,
  claims: string[],
  recording: string | null = lint,
  tools = ["bash"],
) {
  const base = makeTempRepo("gsd-claims-3397-");
  initNotificationStore(base);
  setLogBasePath(base);
  _resetLogs();
  t.after(() => {
    _resetNotificationStore();
    setLogBasePath("");
    _resetLogs();
    resetEvidence();
    closeDatabase();
    cleanup(base);
  });
  openDatabase(":memory:");
  insertMilestone({ id: "M001", title: "Milestone", status: "active" });
  insertSlice({ id: "S01", milestoneId: "M001", title: "Slice", status: "active" });
  insertTask({ id: "T01", sliceId: "S01", milestoneId: "M001", title: "Task", status: "complete" });
  for (const command of claims) {
    insertVerificationEvidence({ ...TASK, command, exitCode: 0, verdict: "passed", durationMs: 10 });
  }
  // All claims must belong to the same latest batch, even across a clock tick.
  _getAdapter()!.prepare("UPDATE verification_evidence SET created_at = ?").run("2026-08-08T00:00:00.000Z");
  settleCanonicalTaskForHostVerification(base);
  resetEvidence();
  if (recording !== null) {
    recordToolCall("call-0", "bash", { command: recording });
    recordToolResult("call-0", "bash", "Command exited with code 1\nfailed\n", true);
  }
  const s = new AutoSession();
  s.active = true;
  s.basePath = base;
  s.currentUnit = { type: "execute-task", id: "M001/S01/T01", startedAt: Date.now() };
  const notices: string[] = [];
  let paused = false;
  const notify = (message: string, level: NotifySeverity) => {
    appendNotification(message, level);
    if (message.startsWith("Safety:")) notices.push(level + " " + message);
  };
  const result = await postUnitPreVerification({
    s,
    ctx: { ui: { notify } } as unknown as PostUnitContext["ctx"],
    pi: {} as PostUnitContext["pi"],
    buildSnapshotOpts: () => ({}),
    lockBase: () => base,
    stopAuto: async () => {},
    pauseAuto: async () => { paused = true; },
    updateProgressWidget: () => {},
  }, {
    skipSettleDelay: true,
    skipWorktreeSync: true,
    agentEndMessages: [{ role: "assistant", content: tools.map((name, i) => ({ type: "toolCall", id: "call-" + i, name })) }],
  });
  return { result, paused, notices, base };
}

test("#3397 surface the missing second check before the first check pauses", async (t) => {
  const { result, paused, notices } = await checkClaims(t, [lint + " test/never.rb", missing]);
  assert.equal(result, "evidence-xref-blocked");
  assert.equal(paused, true);
  assert.equal(notices.length, 2);
  assert.match(notices[0], /^warning .*"bundle exec"/);
  assert.doesNotMatch(notices[0], /never_spec/);
  assert.match(notices[1], /^error .*no recorded run of that exact command .*test\/never\.rb.*recoveryActionId/);
  assert.doesNotMatch(notices[1], /failed in recorded execution/);
});

test("#3397 an unrelated run leaves one visible warning without pausing", async (t) => {
  const { result, paused, notices } = await checkClaims(t, [missing]);
  assert.equal(result, "continue");
  assert.equal(paused, false);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /^warning .*no recorded run in this attempt.*"bundle exec"/);
});

for (const [name, claim, recording, tools] of [
  ["background shell", missing, lint, ["bash", "bg_shell"]],
  ["subagent", missing, lint, ["bash", "subagent"]],
  ["missing recording", missing, lint, ["bash", "bash"]],
  ["blank recording", missing, " ", ["bash"]],
  ["prose", "Manual review of README", lint, ["bash"]],
  ["workflow tool", "gsd_complete_task", lint, ["bash"]],
] as const) {
  test("#3397 suppress a new warning for " + name, async (t) => {
    const { notices, result } = await checkClaims(t, [claim], recording, [...tools]);
    assert.equal(result, "continue");
    assert.deepEqual(notices, []);
  });
}

test("#3397 explain when no commands were recorded", async (t) => {
  const { notices } = await checkClaims(t, ["npm test"], null, []);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /^warning .*recorded no commands.*could not check.*npm test/);
});

test("#3397 show at most three masked claims and count the rest", async (t) => {
  const claims = Array.from({ length: 5 }, (_, i) => "npm test --token hidden\u202e" + i + " test-" + i);
  const { notices } = await checkClaims(t, claims);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /claimed 5 command.*and 2 more/);
  assert.equal(notices[0].match(/npm test/g)?.length, 3);
  assert.doesNotMatch(notices[0], /hidden|[\p{Cc}\p{Cf}]/u);
});

test("#3397 unmatched notices use short labels and logs keep the original prefix limit", async (t) => {
  const command = "npm test --other=" + "a".repeat(70) + " finalOption";
  const { notices, base } = await checkClaims(t, [command, "curl -u sample:exampleValue"]);
  assert.equal(notices.length, 1);
  const logs = peekLogs().filter(entry => entry.component === "safety");
  assert.equal(logs.length, 2);
  const stored = readNotifications(base);
  assert.ok(stored.some(entry => entry.source === "notify" && entry.message.includes("npm test")));
  assert.ok(stored.some(entry => entry.source === "workflow-logger" && entry.message.includes("npm test")));
  const hasExtra = (entry: { message: string }) => /finalOption|exampleValue/.test(entry.message);
  assert.deepEqual({
    screen: /other|exampleValue|finalOption/.test(notices[0]),
    log: logs.some(hasExtra),
    store: stored.some(hasExtra),
  }, { screen: false, log: false, store: false });
  assert.match(notices[0], /"npm test"/);
  assert.match(notices[0], /"curl"/);
});

test("#3397 a pause and its recovery context use bounded command prefixes", async (t) => {
  const run = "npm test " + "a".repeat(73) + " afterClaimLimit " + "b".repeat(65) + " afterRunLimit";
  const { notices, base, result } = await checkClaims(t, [run + " claimOnly"], run);
  assert.equal(result, "evidence-xref-blocked");
  const recovery = readPendingTaskRecoveryContext(TASK);
  assert.ok(recovery);
  const verdict = _getAdapter()!.prepare("SELECT rationale FROM workflow_technical_verdicts").get();
  assert.ok(verdict != null);
  const prompt = renderTaskRecoveryDispatchContext(recovery);
  const logs = peekLogs().filter(entry => entry.component === "safety");
  const audit = readAuditLog(base).filter(entry => entry.component === "safety");
  const stored = readNotifications(base).filter(entry => entry.message.includes("Claimed exitCode"));
  assert.ok(logs.length && audit.length && stored.length);
  const texts = {
    screen: notices[0],
    log: logs.map(entry => entry.message).join(" "),
    audit: audit.map(entry => entry.message).join(" "),
    store: stored.map(entry => entry.message).join(" "),
    verdict: String(verdict.rationale),
    recovery: recovery.rationale,
    prompt,
  };
  const extended = Object.entries(texts).filter(([, text]) => /claimOnly|afterRunLimit/.test(text));
  assert.deepEqual(extended.map(([place]) => place), []);
  assert.match(notices[0], /no recorded run of that exact command \("npm test a+\.\.\."/);
  assert.doesNotMatch(notices[0].split(" — ")[0], /afterClaimLimit/);
  for (const message of [texts.verdict, recovery.rationale, prompt]) {
    assert.match(message, /Closest recorded command \(exit code 1\): npm test/);
  }
});

test("#3397 the short claim stays in the pause while the rationale describes the recording", async (t) => {
  const run = "curl --pass exampleValue";
  const { notices, base } = await checkClaims(t, ["curl claimOnly " + run], run);
  const recovery = readPendingTaskRecoveryContext(TASK);
  assert.ok(recovery);
  assert.match(notices[0], /curl claimOnly/);
  assert.doesNotMatch(renderTaskRecoveryDispatchContext(recovery), /claimOnly|exampleValue/);
  for (const { message } of [...peekLogs(), ...readAuditLog(base), ...readNotifications(base)]) {
    assert.doesNotMatch(message, /exampleValue/);
  }
});
