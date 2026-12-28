import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import { autoSession, isAutoActive } from "../auto-runtime-state.ts";
import { postUnitPreVerification } from "../auto-post-unit.ts";
import { registerHooks } from "../bootstrap/register-hooks.ts";
import { configureToolCallLoopGuard, resetToolCallLoopGuard } from "../bootstrap/tool-call-loop-guard.ts";
import { resetLoopGuardAbortGuard } from "../bootstrap/loop-guard-abort.ts";
import { closeDatabase, openDatabase } from "../gsd-db.ts";
import { setGuidedUnitContext, clearGuidedUnitContext } from "../guided-unit-context.ts";
import { clearDiscussionFlowState, clearPendingGate, setPendingGate } from "../bootstrap/write-gate.ts";
import { resetPendingGatePauseGuard } from "../bootstrap/pending-gate-pause.ts";
import { drainLogs } from "../workflow-logger.ts";
import { closeAutoPause, readOpenAutoPause } from "../db/writers/auto-pauses.ts";
import { readUnitHarnessAbort } from "../unit-runtime.ts";
import { makeTempRepo } from "./test-utils.ts";

type Handler = (event: any, ctx?: any) => Promise<any> | any;

// pauseAuto anchors the process cwd to the paused base path. Captured at
// module load, before any test can move it, so cleanup always has a directory
// that exists to chdir back to.
const initialCwd = process.cwd();

// agent_end reads the write gate, and that read opens the project database of
// `cwd`. A test that asserts on database rows after agent_end passes its own
// base, so a database in the process working directory cannot replace its own.
function makeHookHarness(cwd: string = process.cwd(), ctxExtra: Record<string, unknown> = {}): {
  emitToolCall: (toolName: string, input: Record<string, unknown>) => Promise<any>;
  emitMessageStart: (role?: string) => Promise<void>;
  emitToolResult: (event: Record<string, unknown>) => Promise<void>;
  emitToolExecutionEnd: (event: Record<string, unknown>) => Promise<void>;
  emitTurnEnd: (otherResults?: string[]) => Promise<void>;
  emitMessageEnd: (message: any) => Promise<any>;
  emitAgentEnd: (event: Record<string, unknown>) => Promise<void>;
} {
  const handlers = new Map<string, Handler[]>();
  const pi = {
    on(event: string, handler: Handler) {
      const existing = handlers.get(event) ?? [];
      existing.push(handler);
      handlers.set(event, existing);
    },
  };
  const ctx = {
    cwd,
    ui: { notify: () => undefined, setStatus: () => undefined, setWidget: () => undefined },
    ...ctxExtra,
  };
  let callId = 0;
  const callsInResponse: string[] = [];

  registerHooks(pi as any, []);

  return {
    async emitToolCall(toolName: string, input: Record<string, unknown>): Promise<any> {
      callId += 1;
      callsInResponse.push(`loop-${callId}`);
      const calls = handlers.get("tool_call");
      assert.ok(calls?.length, "tool_call handlers should be registered");
      for (const handler of calls) {
        const result = await handler({ toolCallId: `loop-${callId}`, toolName, input }, ctx);
        if (result?.block) return result;
      }
    },
    async emitMessageStart(role: string = "assistant"): Promise<void> {
      // A new conversation message started. Only ASSISTANT messages advance
      // the loop guard's escalation streak (#2877) — tool-result messages
      // (role "toolResult") are emitted between the calls of one response's
      // sequential batch and must not.
      for (const handler of handlers.get("message_start") ?? []) {
        await handler({ message: { role } }, ctx);
      }
    },
    async emitToolResult(event: Record<string, unknown>): Promise<void> {
      callId += 1;
      for (const handler of handlers.get("tool_result") ?? []) {
        await handler({
          toolCallId: `result-${callId}`,
          ...event,
        }, ctx);
      }
    },
    async emitToolExecutionEnd(event: Record<string, unknown>): Promise<void> {
      callId += 1;
      for (const handler of handlers.get("tool_execution_end") ?? []) {
        await handler({
          toolCallId: `exec-${callId}`,
          ...event,
        }, ctx);
      }
    },
    async emitTurnEnd(otherResults = []) {
      const toolResults = [...callsInResponse.splice(0), ...otherResults].map(toolCallId => ({ toolCallId }));
      for (const handler of handlers.get("turn_end") ?? []) await handler({ toolResults }, ctx);
    },
    async emitMessageEnd(message) {
      for (const handler of handlers.get("message_end") ?? []) {
        message = (await handler({ message }, ctx))?.message ?? message;
      }
      return message;
    },
    async emitAgentEnd(event: Record<string, unknown>): Promise<void> {
      for (const handler of handlers.get("agent_end") ?? []) {
        await handler(event, ctx);
      }
    },
  };
}

function makeRuntimeBase(): string {
  const base = join(tmpdir(), `gsd-hook-runtime-${randomUUID()}`);
  mkdirSync(join(base, ".gsd"), { recursive: true });
  // The harness abort is a database row. Without an open database nothing is
  // recorded, and a "no abort recorded" assertion would prove nothing.
  openDatabase(":memory:");
  return base;
}

test.after(() => closeDatabase());

test("register-hooks keeps loop-guard block reason interactive outside auto-mode", async (t) => {
  autoSession.reset();
  resetToolCallLoopGuard();
  t.after(() => {
    autoSession.reset();
    resetToolCallLoopGuard();
  });

  const { emitToolCall } = makeHookHarness();

  for (let i = 0; i < 4; i += 1) {
    await emitToolCall("web_search", { query: "same query" });
  }
  const block = await emitToolCall("web_search", { query: "same query" });

  assert.equal(block?.block, true);
  assert.match(block.reason, /respond to the user in text/);
  assert.doesNotMatch(block.reason, /auto-mode recovery\/replan path/);
});

for (const tool of ["web_search", "read", "gsd_project_snapshot"]) {
  test(`auto-mode returns control to recovery after identical ${tool} calls`, async (t) => {
    autoSession.reset();
    resetToolCallLoopGuard();
    autoSession.active = true;
    t.after(() => {
      autoSession.reset();
      resetToolCallLoopGuard();
    });

    const { emitToolCall } = makeHookHarness();
    for (let i = 0; i < 4; i++) await emitToolCall(tool, {});
    const block = await emitToolCall(tool, {});

    assert.equal(block?.block, true);
    assert.ok(block.reason.includes(`Tool loop detected (identical args): ${tool}`));
    assert.match(block.reason, /Do not re-issue this blocked tool/);
    assert.match(block.reason, /stop tool calls for this turn and return control to the auto-mode recovery\/replan path/i);
    assert.doesNotMatch(block.reason, /in text|other tools stay open|stale view/i);
  });
}

test("register-hooks rewrites loop-guard block reason for auto-mode per-tool blocks", async (t) => {
  autoSession.reset();
  resetToolCallLoopGuard();
  autoSession.active = true;
  t.after(() => {
    autoSession.reset();
    resetToolCallLoopGuard();
  });

  const { emitToolCall } = makeHookHarness();

  for (let i = 0; i < 6; i += 1) {
    await emitToolCall("gsd_complete_milestone", { milestone: `M${i}` });
  }
  const block = await emitToolCall("gsd_complete_milestone", { milestone: "M7" });

  assert.equal(block?.block, true);
  assert.match(block.reason, /Tool loop detected \(repeated tool\): gsd_complete_milestone/);
  assert.match(block.reason, /Do not re-issue this blocked tool/);
  assert.match(block.reason, /auto-mode recovery\/replan path/);
  assert.doesNotMatch(block.reason, /respond to the user in text/);
});

test("register-hooks does not record normal product tool failures as harness aborts", async (t) => {
  const base = makeRuntimeBase();
  const startedAt = Date.now();
  autoSession.reset();
  resetToolCallLoopGuard();
  autoSession.active = true;
  autoSession.basePath = base;
  autoSession.currentUnit = { type: "gate-evaluate", id: "M001/S01/gates+Q3", startedAt };
  t.after(() => {
    autoSession.reset();
    resetToolCallLoopGuard();
    rmSync(base, { recursive: true, force: true });
  });

  const { emitToolExecutionEnd } = makeHookHarness();
  await emitToolExecutionEnd({
    toolName: "mcp__gsd-workflow__browser_click",
    isError: true,
    result: {
      content: [{ type: "text", text: "Element not found: #submit" }],
    },
  });

  const abort = readUnitHarnessAbort(base, "gate-evaluate", "M001/S01/gates+Q3", startedAt);
  assert.equal(abort, null);
});

test("tool_execution_end latches a failed ScheduleWakeup across unrelated tool success", async (t) => {
  const base = makeRuntimeBase();
  mkdirSync(join(base, ".gsd", "milestones", "M001"), { recursive: true });
  openDatabase(join(base, ".gsd", "gsd.db"));
  autoSession.reset();
  autoSession.active = true;
  autoSession.basePath = base;
  autoSession.currentUnit = { type: "discuss-milestone", id: "M001", startedAt: Date.now() };
  t.after(() => {
    closeDatabase();
    autoSession.reset();
    rmSync(base, { recursive: true, force: true });
  });

  const { emitToolExecutionEnd } = makeHookHarness();
  const error = "`prompt` is required when `stop` is not true";

  await emitToolExecutionEnd({
    toolName: "ScheduleWakeup",
    isError: true,
    result: error,
  });
  assert.equal(autoSession.lastToolInvocationError, `ScheduleWakeup: ${error}`);

  await emitToolExecutionEnd({
    toolName: "read",
    isError: false,
    result: "file contents",
  });
  assert.equal(
    autoSession.lastToolInvocationError,
    `ScheduleWakeup: ${error}`,
    "an unrelated success must not erase a failed continuation before the unit boundary",
  );

  await emitToolExecutionEnd({
    toolName: "parse_payload",
    isError: true,
    result: "Unexpected end of JSON input",
  });
  assert.equal(
    autoSession.lastToolInvocationError,
    `ScheduleWakeup: ${error}`,
    "a later invocation error must not replace the failed continuation",
  );

  let pauseCalled = false;
  const notifications: Array<{ message: string; severity?: string }> = [];
  const result = await postUnitPreVerification(
    {
      s: autoSession,
      ctx: {
        ui: {
          notify: (message: string, severity?: string) => notifications.push({ message, severity }),
        },
      } as any,
      pi: {} as any,
      buildSnapshotOpts: () => ({}) as any,
      lockBase: () => base,
      stopAuto: async () => {},
      pauseAuto: async () => { pauseCalled = true; },
      updateProgressWidget: () => {},
    },
    { skipSettleDelay: true, skipWorktreeSync: true },
  );

  assert.equal(result, "dispatched");
  assert.equal(pauseCalled, true);
  assert.equal(autoSession.pendingVerificationRetry, null);
  assert.ok(
    notifications.some(({ message, severity }) => severity === "error" && message.includes(error)),
    "the unit boundary must surface the rejected continuation",
  );
  assert.equal(autoSession.lastToolInvocationError, null);

  await emitToolExecutionEnd({
    toolName: "ScheduleWakeup",
    isError: true,
    result: error,
  });
  await emitToolExecutionEnd({
    toolName: "ScheduleWakeup",
    isError: false,
    result: "Wakeup scheduled",
  });
  assert.equal(autoSession.lastToolInvocationError, null);
});

test("tool_execution_end ignores ScheduleWakeup-shaped business validation from other tools", async (t) => {
  autoSession.reset();
  autoSession.active = true;
  t.after(() => autoSession.reset());

  const { emitToolExecutionEnd } = makeHookHarness();
  await emitToolExecutionEnd({
    toolName: "submit_review",
    isError: true,
    result: "`prompt` is required when `stop` is not true",
  });

  assert.equal(autoSession.lastToolInvocationError, null);
});

test("register-hooks does not classify normal gsd_uat_exec nonzero exits as harness aborts", async (t) => {
  const base = makeRuntimeBase();
  const startedAt = Date.now();
  autoSession.reset();
  resetToolCallLoopGuard();
  autoSession.active = true;
  autoSession.basePath = base;
  autoSession.currentUnit = { type: "run-uat", id: "M001/S01", startedAt };
  t.after(() => {
    autoSession.reset();
    resetToolCallLoopGuard();
    rmSync(base, { recursive: true, force: true });
  });

  const { emitToolExecutionEnd } = makeHookHarness();
  await emitToolExecutionEnd({
    toolName: "gsd_uat_exec",
    isError: true,
    result: {
      content: [{ type: "text", text: "gsd_exec[exec-1] runtime=bash exit=1 duration=12ms" }],
      details: {
        operation: "gsd_uat_exec",
        exit_code: 1,
        aborted: false,
        force_resolved: false,
      },
    },
  });

  const abort = readUnitHarnessAbort(base, "run-uat", "M001/S01", startedAt);
  assert.equal(abort, null);
});

test("register-hooks does not record schema-invalid gsd_uat_exec as a harness abort", async (t) => {
  const base = makeRuntimeBase();
  const startedAt = Date.now();
  autoSession.reset();
  resetToolCallLoopGuard();
  autoSession.active = true;
  autoSession.basePath = base;
  autoSession.currentUnit = { type: "run-uat", id: "M001/S01", startedAt };
  t.after(() => {
    autoSession.reset();
    resetToolCallLoopGuard();
    rmSync(base, { recursive: true, force: true });
  });

  const { emitToolExecutionEnd } = makeHookHarness();
  await emitToolExecutionEnd({
    toolName: "gsd_uat_exec",
    isError: true,
    result: {
      content: [{
        type: "text",
        text: 'Validation failed for tool "gsd_uat_exec": - milestoneId: must have required properties milestoneId, sliceId, checkId',
      }],
      details: { operation: "uat_exec" },
    },
  });

  assert.equal(
    readUnitHarnessAbort(base, "run-uat", "M001/S01", startedAt),
    null,
    "model-fixable schema errors must not poison the unit run",
  );
});

test("register-hooks records exec deadline timeouts as harness aborts", async () => {
  for (const scenario of [
    { toolName: "gsd_exec", unitType: "gate-evaluate", unitId: "M001/S01/gates+Q3" },
    { toolName: "gsd_uat_exec", unitType: "run-uat", unitId: "M001/S01" },
  ]) {
    const base = makeRuntimeBase();
    const startedAt = Date.now();
    autoSession.reset();
    resetToolCallLoopGuard();
    autoSession.active = true;
    autoSession.basePath = base;
    autoSession.currentUnit = { type: scenario.unitType, id: scenario.unitId, startedAt };

    try {
      const { emitToolExecutionEnd } = makeHookHarness();
      await emitToolExecutionEnd({
        toolName: scenario.toolName,
        isError: true,
        result: {
          content: [{ type: "text", text: "gsd_exec[exec-timeout] runtime=bash timeout duration=600000ms" }],
          details: {
            operation: scenario.toolName,
            exit_code: null,
            aborted: false,
            force_resolved: false,
            timed_out: true,
          },
        },
      });

      const abort = readUnitHarnessAbort(base, scenario.unitType, scenario.unitId, startedAt);
      assert.equal(abort?.kind, "tool-error");
      assert.equal(abort?.toolName, scenario.toolName);
      assert.match(abort?.reason ?? "", /timeout/);
    } finally {
      autoSession.reset();
      resetToolCallLoopGuard();
      rmSync(base, { recursive: true, force: true });
    }
  }
});

test("register-hooks preserves retryable harness abort after later successful tools", async (t) => {
  const base = makeRuntimeBase();
  const startedAt = Date.now();
  autoSession.reset();
  resetToolCallLoopGuard();
  autoSession.active = true;
  autoSession.basePath = base;
  autoSession.currentUnit = { type: "run-uat", id: "M001/S01", startedAt };
  t.after(() => {
    autoSession.reset();
    resetToolCallLoopGuard();
    rmSync(base, { recursive: true, force: true });
  });

  const { emitToolExecutionEnd, emitToolResult } = makeHookHarness();
  await emitToolExecutionEnd({
    toolName: "mcp__gsd-workflow__browser_click",
    isError: true,
    result: {
      content: [{ type: "text", text: "No such tool available: browser_click" }],
    },
  });

  const recorded = readUnitHarnessAbort(base, "run-uat", "M001/S01", startedAt);
  assert.equal(recorded?.kind, "tool-error");

  await emitToolResult({
    toolName: "read",
    isError: false,
    input: { path: "README.md" },
    result: {
      content: [{ type: "text", text: "file contents" }],
    },
  });
  assert.equal(
    readUnitHarnessAbort(base, "run-uat", "M001/S01", startedAt)?.kind,
    "tool-error",
    "successful native tool_result must not clear the harness abort",
  );

  await emitToolExecutionEnd({
    toolName: "read",
    isError: false,
    result: {
      content: [{ type: "text", text: "file contents" }],
    },
  });
  assert.equal(
    readUnitHarnessAbort(base, "run-uat", "M001/S01", startedAt)?.kind,
    "tool-error",
    "successful universal tool_execution_end must not clear the harness abort",
  );
});

test("register-hooks clears a stale tool-error abort after successful execution", async (t) => {
  const base = makeRuntimeBase();
  const startedAt = Date.now();
  autoSession.reset();
  resetToolCallLoopGuard();
  autoSession.active = true;
  autoSession.basePath = base;
  autoSession.currentUnit = { type: "run-uat", id: "M001/S01", startedAt };
  t.after(() => {
    autoSession.reset();
    resetToolCallLoopGuard();
    rmSync(base, { recursive: true, force: true });
  });

  const { emitToolExecutionEnd } = makeHookHarness();
  await emitToolExecutionEnd({
    toolName: "gsd_uat_exec",
    isError: true,
    result: {
      content: [{ type: "text", text: "No such tool available: gsd_uat_exec" }],
      details: {},
    },
  });
  assert.equal(readUnitHarnessAbort(base, "run-uat", "M001/S01", startedAt)?.kind, "tool-error");

  await emitToolExecutionEnd({
    toolName: "gsd_uat_exec",
    isError: false,
    result: {
      content: [{ type: "text", text: "evidence captured" }],
      details: { exit_code: 0, aborted: false, force_resolved: false, timed_out: false },
    },
  });

  assert.equal(
    readUnitHarnessAbort(base, "run-uat", "M001/S01", startedAt),
    null,
    "successful execution proves a tool-error abort is stale",
  );
});

test("register-hooks heals an exec deadline timeout abort after subsequent successful execution", async (t) => {
  const base = makeRuntimeBase();
  const startedAt = Date.now();
  autoSession.reset();
  resetToolCallLoopGuard();
  autoSession.active = true;
  autoSession.basePath = base;
  autoSession.currentUnit = { type: "run-uat", id: "M001/S01", startedAt };
  t.after(() => {
    autoSession.reset();
    resetToolCallLoopGuard();
    rmSync(base, { recursive: true, force: true });
  });

  const { emitToolExecutionEnd } = makeHookHarness();
  await emitToolExecutionEnd({
    toolName: "gsd_uat_exec",
    isError: true,
    result: {
      content: [{ type: "text", text: "Execution timed out" }],
      details: { timed_out: true, aborted: true, operation: "uat_exec" },
    },
  });
  assert.equal(readUnitHarnessAbort(base, "run-uat", "M001/S01", startedAt)?.kind, "tool-error");

  await emitToolExecutionEnd({
    toolName: "gsd_uat_exec",
    isError: false,
    result: {
      content: [{ type: "text", text: "all checks passed on retry" }],
      details: { exit_code: 0, aborted: false, force_resolved: false, timed_out: false },
    },
  });

  assert.equal(
    readUnitHarnessAbort(base, "run-uat", "M001/S01", startedAt),
    null,
    "subsequent successful execution supersedes prior exec deadline timeout abort",
  );
});

test("register-hooks allows cross-tool execution success (gsd_exec) to heal a gsd_uat_exec abort", async (t) => {
  const base = makeRuntimeBase();
  const startedAt = Date.now();
  autoSession.reset();
  resetToolCallLoopGuard();
  autoSession.active = true;
  autoSession.basePath = base;
  autoSession.currentUnit = { type: "run-uat", id: "M001/S01", startedAt };
  t.after(() => {
    autoSession.reset();
    resetToolCallLoopGuard();
    rmSync(base, { recursive: true, force: true });
  });

  const { emitToolExecutionEnd } = makeHookHarness();
  await emitToolExecutionEnd({
    toolName: "gsd_uat_exec",
    isError: true,
    result: {
      content: [{ type: "text", text: "No such tool available: gsd_uat_exec" }],
      details: {},
    },
  });
  assert.equal(readUnitHarnessAbort(base, "run-uat", "M001/S01", startedAt)?.kind, "tool-error");

  await emitToolExecutionEnd({
    toolName: "gsd_exec",
    isError: false,
    result: {
      content: [{ type: "text", text: "command output" }],
      details: { exit_code: 0, aborted: false, force_resolved: false, timed_out: false },
    },
  });

  assert.equal(
    readUnitHarnessAbort(base, "run-uat", "M001/S01", startedAt),
    null,
    "gsd_exec success clears same-run tool-error abort from gsd_uat_exec",
  );
});

test("register-hooks preserves a turn-abort and does not overwrite it with a subsequent tool-error or clear it on tool success", async (t) => {
  const base = makeRuntimeBase();
  const startedAt = Date.now();
  autoSession.reset();
  resetToolCallLoopGuard();
  autoSession.active = true;
  autoSession.basePath = base;
  autoSession.currentUnit = { type: "run-uat", id: "M001/S01", startedAt };
  t.after(() => {
    closeDatabase();
    autoSession.reset();
    resetToolCallLoopGuard();
    process.chdir(initialCwd);
    rmSync(base, { recursive: true, force: true });
  });

  const { emitAgentEnd, emitToolExecutionEnd } = makeHookHarness(base);
  await emitAgentEnd({
    messages: [{ role: "assistant", stopReason: "aborted", errorMessage: "context truncated" }],
  });
  assert.equal(readUnitHarnessAbort(base, "run-uat", "M001/S01", startedAt)?.kind, "turn-abort");

  // Subsequent tool error in the same run must not downgrade the turn-abort
  await emitToolExecutionEnd({
    toolName: "gsd_uat_exec",
    isError: true,
    result: {
      content: [{ type: "text", text: "No such tool available: gsd_uat_exec" }],
      details: {},
    },
  });
  assert.equal(
    readUnitHarnessAbort(base, "run-uat", "M001/S01", startedAt)?.kind,
    "turn-abort",
    "turn-abort must not be overwritten by tool-error",
  );

  // Subsequent tool success must not clear the genuine turn-abort
  await emitToolExecutionEnd({
    toolName: "gsd_exec",
    isError: false,
    result: {
      content: [{ type: "text", text: "command output" }],
      details: { exit_code: 0, aborted: false, force_resolved: false, timed_out: false },
    },
  });
  assert.equal(
    readUnitHarnessAbort(base, "run-uat", "M001/S01", startedAt)?.kind,
    "turn-abort",
    "genuine turn-abort must remain protected across tool success",
  );
});

test("register-hooks does not record save-tool validation errors as harness aborts", async (t) => {
  const base = makeRuntimeBase();
  const startedAt = Date.now();
  autoSession.reset();
  resetToolCallLoopGuard();
  autoSession.active = true;
  autoSession.basePath = base;
  autoSession.currentUnit = { type: "run-uat", id: "M001/S01", startedAt };
  t.after(() => {
    autoSession.reset();
    resetToolCallLoopGuard();
    rmSync(base, { recursive: true, force: true });
  });

  const { emitToolExecutionEnd } = makeHookHarness();
  await emitToolExecutionEnd({
    toolName: "gsd_uat_result_save",
    isError: true,
    result: {
      content: [{ type: "text", text: "Error: UAT Assessment requires at least one fresh gsd_uat_exec evidence reference" }],
      details: { operation: "save_uat_result", error: "uat_missing_fresh_evidence" },
    },
  });

  const abort = readUnitHarnessAbort(base, "run-uat", "M001/S01", startedAt);
  assert.equal(abort, null);
});

test("register-hooks does not record pending approval hard-blocks as harness aborts", async (t) => {
  const base = makeRuntimeBase();
  const startedAt = Date.now();
  autoSession.reset();
  resetToolCallLoopGuard();
  autoSession.active = true;
  autoSession.basePath = base;
  autoSession.currentUnit = { type: "gate-evaluate", id: "M001/S01/gates+Q3", startedAt };
  t.after(() => {
    autoSession.reset();
    resetToolCallLoopGuard();
    rmSync(base, { recursive: true, force: true });
  });

  const { emitToolExecutionEnd } = makeHookHarness();
  await emitToolExecutionEnd({
    toolName: "gsd_summary_save",
    isError: true,
    result: {
      content: [{
        type: "text",
        text: 'HARD BLOCK: Discussion gate "depth:M001" has not been confirmed by the user.',
      }],
    },
  });

  const abort = readUnitHarnessAbort(base, "gate-evaluate", "M001/S01/gates+Q3", startedAt);
  assert.equal(abort, null);
});

test("register-hooks only records agent_end turn aborts for aborted or error stop reasons", async (t) => {
  const base = makeRuntimeBase();
  const startedAt = Date.now();
  autoSession.reset();
  resetToolCallLoopGuard();
  autoSession.active = true;
  autoSession.basePath = base;
  autoSession.currentUnit = { type: "gate-evaluate", id: "M001/S01/gates+Q3", startedAt };
  t.after(() => {
    autoSession.reset();
    resetToolCallLoopGuard();
    rmSync(base, { recursive: true, force: true });
  });

  const { emitAgentEnd } = makeHookHarness(base);
  await emitAgentEnd({
    abortOrigin: "auto-context",
    messages: [{ stopReason: "stop" }],
  });

  const abort = readUnitHarnessAbort(base, "gate-evaluate", "M001/S01/gates+Q3", startedAt);
  assert.equal(abort, null);
});

// ─── #2877: post-cap consecutive blocks escalate to the sanctioned pause ───

test("register-hooks escalates the second consecutive loop-guard block to a sanctioned auto pause (#2877)", async (t) => {
  const base = makeTempRepo("gsd-loop-guard-abort-");
  mkdirSync(join(base, ".gsd"), { recursive: true });
  openDatabase(join(base, ".gsd", "gsd.db"));
  const startedAt = Date.now();
  const abortCalls: string[] = [];
  autoSession.reset();
  resetToolCallLoopGuard();
  resetLoopGuardAbortGuard();
  autoSession.active = true;
  autoSession.basePath = base;
  // complete-milestone owns gsd_complete_milestone in its Tool Contract, so
  // the scope guard passes it and only the loop guard can block these calls.
  autoSession.currentUnit = { type: "complete-milestone", id: "M001", startedAt };
  t.after(() => {
    closeDatabase();
    autoSession.reset();
    resetToolCallLoopGuard();
    resetLoopGuardAbortGuard();
    process.chdir(initialCwd);
    rmSync(base, { recursive: true, force: true });
  });

  const { emitToolCall, emitMessageStart } = makeHookHarness(base, {
    isIdle: () => false,
    abort: () => abortCalls.push("abort"),
    sessionManager: { getSessionFile: () => null },
  });

  // Calls 1-6 are allowed: legitimate varied-arg calls keep working.
  for (let i = 0; i < 6; i += 1) {
    const allowed = await emitToolCall("gsd_complete_milestone", { milestone: `M${i}` });
    assert.equal(allowed?.block ?? false, false, `call ${i} should pass the loop guard`);
  }

  // Call 7: the FIRST block stays a plain error toolResult and must not touch
  // auto-mode state — the model gets its explicit signal first.
  const firstBlock = await emitToolCall("gsd_complete_milestone", { milestone: "M6" });
  assert.equal(firstBlock?.block, true);
  assert.match(firstBlock.reason, /Tool loop detected \(repeated tool\): gsd_complete_milestone/);
  assert.match(firstBlock.reason, /Do not re-issue this blocked tool/);
  assert.equal(isAutoActive(), true, "the first block must not pause auto-mode");
  assert.equal(abortCalls.length, 0, "the first block must not abort the turn");

  // Same-response blocks never escalate: an adjacent retry inside one model
  // response proves only that the batch blew the cap — the model has not seen
  // any block yet (codex batch repro, #2877). Sequential execution emits each
  // tool result as its own (role "toolResult") message_start between the
  // calls; those must not advance the response boundary either.
  await emitMessageStart("toolResult");
  const sameResponseBlock = await emitToolCall("gsd_complete_milestone", { milestone: "M6b" });
  assert.equal(sameResponseBlock?.block, true);
  await emitMessageStart("toolResult");
  const sameResponseBlock2 = await emitToolCall("gsd_complete_milestone", { milestone: "M6c" });
  assert.equal(sameResponseBlock2?.block, true);
  assert.equal(isAutoActive(), true, "a same-response block must not pause auto-mode");
  assert.equal(abortCalls.length, 0);

  // The model responds (new message_start) and re-issues the blocked tool
  // anyway — the second post-response block escalates through pauseAuto (the
  // sanctioned interrupt: turn aborted, unit closed into the pause/repair
  // state, reason carried).
  await emitMessageStart();
  const escalated = await emitToolCall("gsd_complete_milestone", { milestone: "M7" });
  assert.equal(escalated?.block, true);
  assert.match(escalated.reason, /Auto-mode paused/);
  assert.match(escalated.reason, /Tool loop detected \(repeated tool\): gsd_complete_milestone/,
    "the abort result must carry the guard's reason");
  assert.equal(isAutoActive(), false, "auto-mode must be paused through pauseAuto");
  assert.equal(autoSession.paused, true);
  assert.equal(autoSession.currentUnit, null, "the unit must be closed into the pause/repair state");
  assert.equal(abortCalls.length, 1, "the active turn must be aborted exactly once");

  // The pause row is the durable repair state: it must carry the machine
  // blocker, the unit identity, and the guard's reason classified as a
  // deterministic-policy stop (repair before resume, not an automatic retry).
  const pauseRow = readOpenAutoPause();
  assert.equal(pauseRow?.blockerKind, "machine_fixable");
  assert.equal(pauseRow?.unitType, "complete-milestone");
  assert.equal(pauseRow?.unitId, "M001");
  assert.match(pauseRow?.pauseReason ?? "", /recovery:deterministic-policy\/stop/);
  assert.match(pauseRow?.pauseReason ?? "", /Tool loop guard escalation: "gsd_complete_milestone" was refused again after an explicit refusal/);
  assert.match(pauseRow?.pauseReason ?? "", /Tool loop detected \(repeated tool\)/,
    "the row must carry the underlying guard reason");

  // A post-pause retry of the blocked tool must stay a plain error result:
  // auto is inactive, so the escalation can neither double-abort the turn
  // nor re-pause the already-paused session (codex review, #2877).
  await emitMessageStart();
  const postPause = await emitToolCall("gsd_complete_milestone", { milestone: "M8" });
  assert.equal(postPause?.block, true);
  assert.doesNotMatch(postPause.reason, /Auto-mode paused/, "no second pause after the first");
  assert.equal(abortCalls.length, 1, "the turn must never be aborted twice");
});

test("different blocked arguments stay error results outside auto-mode (#2877)", async (t) => {
  autoSession.reset();
  resetToolCallLoopGuard();
  resetLoopGuardAbortGuard();
  t.after(() => {
    autoSession.reset();
    resetToolCallLoopGuard();
    resetLoopGuardAbortGuard();
  });

  const abortCalls: string[] = [];
  const { emitToolCall, emitMessageStart, emitTurnEnd } = makeHookHarness(process.cwd(), {
    isIdle: () => false,
    abort: () => abortCalls.push("abort"),
    sessionManager: { getSessionFile: () => null },
  });

  // Each blocked call has different arguments, even after the tool cap.
  for (let i = 0; i < 9; i += 1) {
    await emitMessageStart();
    const result = await emitToolCall("gsd_complete_milestone", { milestone: `M${i}` });
    if (i < 6) {
      assert.equal(result?.block ?? false, false);
    } else {
      assert.equal(result?.block, true, `call ${i} should be blocked`);
      assert.match(result.reason, /respond to the user in text/);
      assert.doesNotMatch(result.reason, /Auto-mode paused/);
    }
    await emitTurnEnd();
  }
  assert.equal(abortCalls.length, 0, "interactive sessions must never abort via the auto pause path");
});

test("a throwing turn-abort still completes the sanctioned pause (#2877 codex review)", async (t) => {
  const base = makeTempRepo("gsd-loop-guard-abort-throw-");
  mkdirSync(join(base, ".gsd"), { recursive: true });
  openDatabase(join(base, ".gsd", "gsd.db"));
  const startedAt = Date.now();
  autoSession.reset();
  resetToolCallLoopGuard();
  resetLoopGuardAbortGuard();
  autoSession.active = true;
  autoSession.basePath = base;
  autoSession.currentUnit = { type: "complete-milestone", id: "M001", startedAt };
  t.after(() => {
    closeDatabase();
    autoSession.reset();
    resetToolCallLoopGuard();
    resetLoopGuardAbortGuard();
    process.chdir(initialCwd);
    rmSync(base, { recursive: true, force: true });
  });

  const { emitToolCall, emitMessageStart } = makeHookHarness(base, {
    isIdle: () => false,
    // The engine abort call fails (dead transport). pauseAuto flags the pause
    // BEFORE aborting, so a throw here must not strand the half-paused state:
    // cancellation resolution, pause row, and unit closeout still run.
    abort: () => {
      throw new Error("abort transport dead");
    },
    sessionManager: { getSessionFile: () => null },
  });

  for (let i = 0; i < 6; i += 1) {
    await emitToolCall("gsd_complete_milestone", { milestone: `M${i}` });
  }
  await emitToolCall("gsd_complete_milestone", { milestone: "M6" });
  await emitMessageStart();
  const escalated = await emitToolCall("gsd_complete_milestone", { milestone: "M7" });

  // The pause itself completed: durable row, unit closed into repair state.
  assert.equal(autoSession.paused, true, "the pause must complete despite the abort failure");
  assert.equal(autoSession.currentUnit, null, "the unit must not stay dispatched");
  const pauseRow = readOpenAutoPause();
  assert.equal(pauseRow?.blockerKind, "machine_fixable");
  assert.match(pauseRow?.pauseReason ?? "", /Tool loop guard escalation: "gsd_complete_milestone"/);
  assert.match(escalated.reason, /Auto-mode paused/,
    "the escalation result must still report the sanctioned pause");
  assert.equal(isAutoActive(), false);
});

test("exempt read-only query tools never reach the auto escalation (#2877, #2753)", async (t) => {
  const base = makeRuntimeBase();
  autoSession.reset();
  resetToolCallLoopGuard();
  resetLoopGuardAbortGuard();
  autoSession.active = true;
  autoSession.basePath = base;
  autoSession.currentUnit = { type: "plan-milestone", id: "M001", startedAt: Date.now() };
  t.after(() => {
    autoSession.reset();
    resetToolCallLoopGuard();
    resetLoopGuardAbortGuard();
    rmSync(base, { recursive: true, force: true });
  });

  const abortCalls: string[] = [];
  const { emitToolCall } = makeHookHarness(base, {
    isIdle: () => false,
    abort: () => abortCalls.push("abort"),
  });

  // The #2753 pattern: a planning turn legitimately looks up many different
  // decisions. Exempt tools skip Guard 2 entirely, so no block — and no
  // escalation — ever fires.
  for (let i = 0; i < 30; i += 1) {
    const result = await emitToolCall("gsd_decision_get", { id: `D${i}` });
    assert.equal(result?.block ?? false, false, `exempt lookup ${i} must not be blocked`);
  }
  assert.equal(isAutoActive(), true, "exempt lookups must not pause auto-mode");
  assert.equal(abortCalls.length, 0);
});

function refusalHarness(t: test.TestContext) {
  const base = makeTempRepo("gsd-forbidden-tool-");
  mkdirSync(join(base, ".gsd"), { recursive: true });
  assert.ok(openDatabase(join(base, ".gsd", "gsd.db")));
  let aborts = 0;
  const start = () => {
    autoSession.active = true;
    autoSession.paused = false;
    autoSession.basePath = base;
    autoSession.currentUnit = { type: "execute-task", id: "M001/S01/T01", startedAt: Date.now() };
  };
  autoSession.reset();
  resetToolCallLoopGuard();
  resetLoopGuardAbortGuard();
  start();
  t.after(() => {
    clearGuidedUnitContext(base);
    clearDiscussionFlowState(base);
    resetPendingGatePauseGuard();
    configureToolCallLoopGuard();
    resetToolCallLoopGuard();
    resetLoopGuardAbortGuard();
    autoSession.reset();
    closeDatabase();
    process.chdir(initialCwd);
    rmSync(base, { recursive: true, force: true });
  });
  const notices: string[] = [];
  const hooks = makeHookHarness(base, {
    ui: {
      notify: (message: string) => notices.push(message),
      setStatus: () => undefined,
      setWidget: () => undefined,
    },
    isIdle: () => false,
    abort: () => { aborts++; },
    sessionManager: { getSessionFile: () => null },
  });
  let attempt = 0;
  async function refusal(name = "gsd_capture_resolve") {
    await hooks.emitMessageStart();
    const result = await hooks.emitToolCall(name, { id: String(++attempt) });
    assert.equal(result?.block, true);
    return result.reason;
  }
  return { ...hooks, base, notices, start, refusal, aborts: () => aborts };
}

test("57 successful edits keep auto running across three refusals in 60 responses", async (t) => {
  const h = refusalHarness(t);
  for (let response = 1; response <= 60; response++) {
    if (response % 20 === 0) {
      await h.refusal("gsd_milestone_status");
    } else {
      await h.emitMessageStart();
      const input = { path: join(h.base, `file-${response}.ts`) };
      assert.ok(!(await h.emitToolCall("edit", input))?.block);
      await h.emitToolResult({ toolName: "edit", input, isError: false });
    }
  }
  assert.equal(h.aborts(), 0);
  assert.equal(isAutoActive(), true);
  assert.equal(readOpenAutoPause(), null);
});

for (const toolName of ["edit", "bash"]) {
  test(`a successful ${toolName} starts the refusal count again`, async (t) => {
    const h = refusalHarness(t);
    await h.refusal();
    await h.refusal();
    await h.emitMessageStart();
    await h.emitToolResult({ toolName, isError: false });
    await h.refusal();
    await h.refusal();
    assert.equal(h.aborts(), 0);
    await h.refusal();
    assert.equal(h.aborts(), 1);
  });
}

test("reads between refusals still pause on the third refusal and resume starts fresh", async (t) => {
  const h = refusalHarness(t);
  for (let turn = 1; turn <= 2; turn++) {
    for (let count = 1; count <= 3; count++) {
      assert.match(await h.refusal(), /Tool Contract/);
      if (count < 3) {
        assert.equal(isAutoActive(), true);
        await h.emitMessageStart();
        const input = { path: join(h.base, "file.ts") };
        assert.ok(!(await h.emitToolCall("read", input))?.block);
        await h.emitToolResult({ toolName: "read", input, isError: false });
      }
    }
    assert.equal(h.aborts(), turn);
    assert.equal(autoSession.paused, true);
    const pause = readOpenAutoPause();
    assert.equal(pause?.blockerKind, "machine_fixable");
    assert.match(pause?.pauseReason ?? "", /recovery:deterministic-policy\/stop/);
    assert.match(pause?.pauseReason ?? "", /kept asking for "gsd_capture_resolve".*may not use/);
    for (const text of [pause?.pauseReason ?? "", h.notices.join(" ")]) {
      assert.match(text, /Run \/gsd auto to try again\. If it happens again, report it\./);
      assert.doesNotMatch(text, /change .*instructions/i);
    }
    assert.doesNotMatch(pause?.pauseReason ?? "", /retrying the same Unit|\/gsd next/);
    if (turn === 1) {
      await h.emitAgentEnd({ messages: [] });
      closeAutoPause();
      h.start();
    }
  }
});

test("a missing tool from the real agent loop pauses after three assistant responses", async (t) => {
  const { agentLoop } = await import("@gsd/pi-agent-core");
  const { createFauxCore, fauxAssistantMessage, fauxToolCall } = await import("@gsd/pi-ai");
  const h = refusalHarness(t);
  const model = createFauxCore({});
  const name = "gsd_capture_thought";
  model.setResponses([
    ...Array.from({ length: 3 }, () => fauxAssistantMessage(fauxToolCall(name, {}), { stopReason: "toolUse" })),
    fauxAssistantMessage("done"),
  ]);
  const stream = agentLoop([{ role: "user", content: "run", timestamp: Date.now() }], { messages: [], tools: [] }, {
    model: model.getModel(),
    convertToLlm: (messages) => messages as import("@gsd/pi-ai").Message[],
  }, undefined, model.streamSimple);
  let calls = 0;
  for await (const event of stream) {
    if (event.type === "message_start") await h.emitMessageStart(event.message.role);
    if (event.type === "tool_execution_end") {
      assert.equal(event.isError, true);
      await h.emitToolExecutionEnd(event);
      assert.equal(h.aborts(), ++calls === 3 ? 1 : 0);
    }
  }
  assert.equal(calls, 3);
  assert.match(readOpenAutoPause()?.pauseReason ?? "", /Tool gsd_capture_thought not found/);
});

test("one batch counts once per tool and a gate redirect counts separately", async (t) => {
  const h = refusalHarness(t);
  await h.emitMessageStart();
  for (let i = 0; i < 8; i++) {
    assert.ok((await h.emitToolCall("gsd_capture_resolve", {}))?.block);
    await h.emitMessageStart("toolResult");
  }
  assert.equal(h.aborts(), 0);
  await h.emitMessageStart();
  assert.match((await h.emitToolCall("gsd_capture_resolve", {})).reason, /Tool Contract/);
  assert.equal(h.aborts(), 0);
  await h.refusal("gsd_save_gate_result");
  await h.refusal("gsd_save_gate_result");
  assert.equal(h.aborts(), 0);
  await h.refusal("gsd_save_gate_result");
  assert.equal(h.aborts(), 1);
  assert.match(readOpenAutoPause()?.pauseReason ?? "", /gsd_save_gate_result/);
});

test("task IDs, pending depth and destructive confirmation keep their own recovery paths", async (t) => {
  const h = refusalHarness(t);
  for (let i = 0; i < 3; i++) {
    await h.emitMessageStart();
    const wrong = await h.emitToolCall("gsd_task_complete", { milestoneId: "M001", sliceId: "S01", taskId: "T02" });
    assert.match(wrong?.reason, /active task/);
    const destructive = await h.emitToolCall("bash", { command: "terraform destroy" });
    assert.match(destructive?.reason, /requires explicit human confirmation/);
  }
  assert.equal(readOpenAutoPause(), null);
  setPendingGate("depth_verification_M001_confirm", h.base);
  for (let i = 0; i < 3; i++) {
    assert.match(await h.refusal(), /Discussion gate/);
  }
  // The existing approval gate can pause for the user, never for policy repair.
  assert.equal(readOpenAutoPause()?.blockerKind, "ambiguous_intent");
  assert.equal(h.aborts(), 0);
  clearPendingGate(h.base);
  closeAutoPause();
  h.start();
  await h.refusal();
  await h.refusal();
  assert.equal(h.aborts(), 0);
  await h.refusal();
  assert.equal(h.aborts(), 1);
});

test("disabled, guided and interactive refusals do not carry into an active auto unit", async (t) => {
  const h = refusalHarness(t);
  configureToolCallLoopGuard({ enabled: false });
  for (let i = 0; i < 3; i++) await h.refusal();
  assert.equal(h.aborts(), 0);
  configureToolCallLoopGuard();
  autoSession.active = false;
  autoSession.currentUnit = null;
  setGuidedUnitContext(h.base, "execute-task");
  for (let i = 0; i < 3; i++) await h.refusal();
  clearGuidedUnitContext(h.base);
  for (let i = 0; i < 3; i++) {
    await h.emitMessageStart();
    await h.emitToolExecutionEnd({ toolName: "gsd_capture_resolve", isError: true, result: "Tool gsd_capture_resolve not found" });
  }
  assert.equal(readOpenAutoPause(), null);
  h.start();
  await h.refusal();
  await h.refusal();
  assert.equal(h.aborts(), 0);
  await h.refusal();
  assert.equal(h.aborts(), 1);
});

test("a failed pause keeps the refusal and retries on the next response", async (t) => {
  const h = refusalHarness(t);
  // Fail the first transition inside pauseAuto, before it changes the unit.
  let active = true;
  let attempts = 0;
  Object.defineProperty(autoSession, "active", {
    configurable: true,
    get: () => active,
    set(value: boolean) {
      if (!value && ++attempts === 1) throw new Error("pause failed");
      active = value;
    },
  });
  t.after(() => { Object.defineProperty(autoSession, "active", { value: false, writable: true }); });
  drainLogs();
  await h.refusal();
  await h.refusal();
  assert.match(await h.refusal(), /Tool Contract/);
  assert.equal(h.aborts(), 0);
  assert.ok(drainLogs().some((entry) => entry.message.includes("loop-guard turn abort failed: pause failed")));
  await h.emitToolCall("gsd_capture_resolve", {});
  assert.equal(attempts, 1);
  await h.refusal();
  assert.equal(h.aborts(), 1);
});

for (const typo of ["Bash", "read_file"]) {
  test(`unknown ${typo} between good calls does not pause the real agent loop`, async (t) => {
    const { agentLoop } = await import("@gsd/pi-agent-core");
    const { createFauxCore, fauxAssistantMessage, fauxToolCall } = await import("@gsd/pi-ai");
    const { Type } = await import("@sinclair/typebox");
    const h = refusalHarness(t);
    const model = createFauxCore({});
    model.setResponses([
      ...Array.from({ length: 3 }, (_, turn) => [
        fauxAssistantMessage(fauxToolCall(typo, {}), { stopReason: "toolUse" }),
        ...Array.from({ length: 5 }, (_, i) =>
          fauxAssistantMessage(fauxToolCall("bash", { command: `echo ${turn}-${i}` }), { stopReason: "toolUse" })),
      ]).flat(),
      fauxAssistantMessage("done"),
    ]);
    let good = 0;
    const tools = [{
      name: "bash", label: "bash", description: "test", parameters: Type.Object({ command: Type.String() }),
      async execute() {
        good++;
        return { content: [{ type: "text" as const, text: "ok" }], details: {} };
      },
    }];
    const stream = agentLoop([{ role: "user", content: "run", timestamp: Date.now() }], { messages: [], tools }, {
      model: model.getModel(),
      convertToLlm: (messages) => messages as import("@gsd/pi-ai").Message[],
      beforeToolCall: ({ toolCall, args }) => h.emitToolCall(toolCall.name, args as Record<string, unknown>),
    }, undefined, model.streamSimple);
    let errors = 0;
    for await (const event of stream) {
      if (event.type === "message_start") await h.emitMessageStart(event.message.role);
      if (event.type === "tool_execution_end") {
        if (event.isError) errors++;
        await h.emitToolExecutionEnd(event);
        assert.equal(h.aborts(), 0);
      }
    }
    assert.equal(errors, 3);
    assert.equal(good, 15);
    assert.equal(readOpenAutoPause(), null);
  });
}

for (const [unit, tool] of [
  ["plan-milestone", "subagent"],
  ["replan-slice", "subagent"],
  ["validate-milestone", "capture_thought"],
  ["replan-task", "capture_thought"],
]) {
  test(`${unit} pauses only after three responses using forbidden ${tool}`, async (t) => {
    const h = refusalHarness(t);
    autoSession.currentUnit!.type = unit;
    for (let i = 0; i < 3; i++) {
      await h.emitMessageStart();
      if (unit === "plan-milestone") {
        assert.match((await h.emitToolCall("write", { path: "src/main.ts" }))?.reason, /writes are restricted/);
        assert.match((await h.emitToolCall("bash", { command: "terraform destroy" }))?.reason, /read-only/);
      }
      assert.ok(!(await h.emitToolCall("read", { path: "README.md" }))?.block);
      await h.emitToolResult({ toolName: "read", isError: false });
      assert.equal(h.aborts(), 0);
      assert.match((await h.emitToolCall(tool, { agent: "scout" }))?.reason, /tools-policy/);
    }
    assert.equal(h.aborts(), 1);
    assert.match(readOpenAutoPause()?.pauseReason ?? "", /recovery:deterministic-policy\/stop/);
    assert.ok(readOpenAutoPause()?.pauseReason?.includes(tool));
  });
}

test("a batch of policy refusals counts once and correctable agent names never count", async (t) => {
  const h = refusalHarness(t);
  autoSession.currentUnit!.type = "plan-slice";
  for (let i = 0; i < 3; i++) {
    await h.emitMessageStart();
    assert.match((await h.emitToolCall("subagent", { agent: "worker" }))?.reason, /read-only specialists/);
    assert.ok(!(await h.emitToolCall("subagent", { agent: "scout" }))?.block);
    assert.equal(h.aborts(), 0);
  }
  await h.emitAgentEnd({ messages: [] });
  h.start();
  autoSession.currentUnit!.type = "plan-milestone";
  for (const size of [8, 1, 1]) {
    await h.emitMessageStart();
    assert.equal(h.aborts(), 0);
    for (let i = 0; i < size; i++) {
      assert.match((await h.emitToolCall("subagent", { agent: "scout" }))?.reason, /tools-policy/);
    }
  }
  assert.equal(h.aborts(), 1);
});

for (const [step, name] of [[false, "mcp__schema__gsd_capture_thought"], [true, "mcp__enum__gsd_capture_thought"]] as const) {
  test(`missing ${name} keeps its retry classification and gives one way to resume`, async (t) => {
    const h = refusalHarness(t);
    autoSession.stepMode = step;
    for (let i = 0; i < 3; i++) {
      await h.emitMessageStart();
      await h.emitToolExecutionEnd({ toolName: name, isError: true, result: `Tool ${name} not found` });
    }
    assert.equal(h.aborts(), 1);
    const row = readOpenAutoPause()?.pauseReason ?? "";
    assert.match(row, /recovery:tool-unavailable\/retry/);
    for (const text of [row, h.notices.join(" ")]) {
      assert.ok(text.includes(`Tool ${name} not found`));
      assert.match(text, /check .*registration/i);
      assert.doesNotMatch(text, /policy rejection|blocked tool|was refused|retrying the same Unit/i);
      assert.deepEqual(text.match(/\/gsd (auto|next)/g), [step ? "/gsd next" : "/gsd auto"]);
    }
  });
}

test("loop pauses and the unit log show a bounded tool label without splitting emoji", async t => {
  const h = refusalHarness(t);
  const { type, id, startedAt } = autoSession.currentUnit!;
  const name = "tool\u202e\u200f\n\u001b[31m" + "👩‍💻".repeat(800);
  for (let i = 0; i < 8; i++) {
    await h.emitMessageStart();
    await h.emitToolCall(name, { id: i });
  }
  const abort = readUnitHarnessAbort(h.base, type, id, startedAt);
  assert.equal(h.aborts(), 1);
  for (const text of [abort?.toolName, abort?.reason, readOpenAutoPause()?.pauseReason, ...h.notices]) {
    assert.match(text ?? "", /tool(?:👩‍💻){1,60}…/u);
    assert.doesNotMatch(text ?? "", /[\p{Cc}\p{Bidi_Control}]/u);
    assert.ok((text ?? "").length < 1000);
  }
});

test("a long missing workflow tool label is cleaned in the pause and notice", async t => {
  const h = refusalHarness(t);
  const name = "mcp__team\u2067\u0007" + "🧑🏽‍🔧".repeat(800) + "__gsd_capture_thought";
  for (let i = 0; i < 3; i++) {
    await h.emitMessageStart();
    await h.emitToolExecutionEnd({ toolName: name, isError: true, result: `Tool ${name} not found` });
  }
  assert.equal(h.aborts(), 1);
  for (const text of [readOpenAutoPause()?.pauseReason, ...h.notices]) {
    assert.match(text ?? "", /Tool mcp__team(?:🧑🏽‍🔧){1,60}… not found/u);
    assert.doesNotMatch(text ?? "", /[\p{Cc}\p{Bidi_Control}]/u);
    assert.ok((text ?? "").length < 1000);
  }
});

function interactiveHarness(t: test.TestContext, pending = false) {
  const base = makeRuntimeBase();
  autoSession.reset();
  resetToolCallLoopGuard();
  const controller = new AbortController();
  const h = makeHookHarness(base, {
    signal: controller.signal,
    abort: () => controller.abort(),
    hasPendingMessages: () => pending,
  });
  t.after(() => {
    clearDiscussionFlowState(base);
    closeDatabase();
    rmSync(base, { recursive: true, force: true });
    configureToolCallLoopGuard(null);
    resetToolCallLoopGuard();
  });
  return {
    ...h, base, signal: controller.signal, cancel: () => controller.abort(),
    async refuse(...names: string[]) {
      await h.emitMessageStart();
      for (const name of names) {
        const result = name === "write"
          ? await h.emitToolCall("write", { path: ".gsd/STATE.md", content: "a" })
          : await h.emitToolCall("bash", { command: `echo ${name} > .gsd/STATE.md` });
        assert.equal(result?.block, true);
      }
      await h.emitTurnEnd();
    },
  };
}

for (const sequence of [["a"], ["a", "b"], ["a", "b", "c"], ["a", "write"]]) {
  test(`three refused answers for the same call stop the turn: ${sequence.join(", ")}`, async t => {
    const h = interactiveHarness(t);
    for (const name of [...sequence, ...sequence]) {
      await h.refuse(name);
      assert.equal(h.signal.aborted, false);
    }
    await h.refuse("a");
    assert.equal(h.signal.aborted, true);
  });
}

test("three refusals in auto mode leave the turn to auto recovery", async t => {
  const h = interactiveHarness(t);
  autoSession.active = true;
  t.after(() => autoSession.reset());
  for (let i = 0; i < 3; i++) await h.refuse("a");
  assert.equal(h.signal.aborted, false);
});

test("three refusals of the same destructive command stop the turn", async t => {
  const h = interactiveHarness(t);
  for (let i = 1; i <= 3; i++) {
    await h.emitMessageStart();
    const result = await h.emitToolCall("bash", { command: "terraform destroy" });
    assert.match(result?.reason, /requires explicit human confirmation/);
    await h.emitTurnEnd();
    assert.equal(h.signal.aborted, i === 3);
  }
});

test("a queued follow-up cannot keep refused calls running indefinitely", async t => {
  const h = interactiveHarness(t, true);
  for (let i = 0; i < 3; i++) await h.refuse("a");
  assert.equal(h.signal.aborted, false, "allow steering to arrive");
  await h.refuse("a");
  assert.equal(h.signal.aborted, true);
});

test("alternating failed commands stop only after reaching the tool cap and repeating a refusal", async t => {
  const h = interactiveHarness(t);
  for (let i = 0; i < 20; i++) {
    await h.emitMessageStart();
    const input = { command: `test ${i % 2}` };
    const result = await h.emitToolCall("bash", input);
    assert.equal(!!result?.block, i >= 15);
    if (!result?.block) await h.emitToolResult({ toolName: "bash", input, isError: true });
    await h.emitTurnEnd();
    assert.equal(h.signal.aborted, i === 19);
  }
});

test("a batch counts each signature once and a user message resets the counts", async t => {
  const h = interactiveHarness(t);
  await h.refuse("a", "a", "a", "a", "a");
  await h.refuse("a");
  await h.emitMessageStart("user");
  await h.refuse("a");
  await h.refuse("a");
  assert.equal(h.signal.aborted, false);
  const answer = { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] };
  assert.deepEqual(await h.emitMessageEnd(answer), answer);
});

test("an executed call in the same answer clears earlier refusals, even on failure", async t => {
  const h = interactiveHarness(t);
  for (const isError of [true, false]) {
    await h.refuse("a");
    await h.refuse("a");
    await h.emitMessageStart();
    assert.ok((await h.emitToolCall("bash", { command: "echo a > .gsd/STATE.md" }))?.block);
    assert.ok(!(await h.emitToolCall("read", { path: "file" }))?.block);
    await h.emitToolResult({ toolName: "read", input: { path: "file" }, isError });
    await h.emitTurnEnd();
    assert.equal(h.signal.aborted, false);
  }
});

test("twenty failed commands interleaved with edits can continue", async t => {
  const h = interactiveHarness(t);
  for (let i = 0; i < 20; i++) {
    for (const [toolName, input] of [["bash", { command: "test" }], ["edit", { path: "file" }]] as const) {
      await h.emitMessageStart();
      assert.ok(!(await h.emitToolCall(toolName, input))?.block);
      await h.emitToolResult({ toolName, input, isError: toolName === "bash" });
      await h.emitTurnEnd();
    }
  }
  assert.equal(h.signal.aborted, false);
});

test("provider-run and invalid calls prevent a batch from counting as entirely refused", async t => {
  const h = interactiveHarness(t);
  for (let i = 0; i < 5; i++) {
    await h.emitMessageStart();
    assert.ok((await h.emitToolCall("bash", { command: "echo a > .gsd/STATE.md" }))?.block);
    await h.emitTurnEnd(["external", "invalid"]);
  }
  assert.equal(h.signal.aborted, false);
});

test("a disabled guard keeps returning policy refusals without stopping", async t => {
  const h = interactiveHarness(t);
  configureToolCallLoopGuard({ enabled: false });
  for (let i = 0; i < 5; i++) await h.refuse("a");
  assert.equal(h.signal.aborted, false);
});

const aborted = { role: "assistant", content: [], stopReason: "aborted", errorMessage: "Operation aborted" };

test("ordinary cancellation keeps Operation aborted", async t => {
  const h = interactiveHarness(t);
  await h.refuse("a");
  await h.refuse("a");
  h.cancel();
  await h.refuse("a");
  assert.deepEqual(await h.emitMessageEnd({ ...aborted }), aborted);
});

test("headless leaves the pending approval abort for the blocked exit code", async t => {
  const h = interactiveHarness(t);
  const previous = process.env.GSD_HEADLESS;
  process.env.GSD_HEADLESS = "1";
  t.after(() => {
    if (previous === undefined) delete process.env.GSD_HEADLESS;
    else process.env.GSD_HEADLESS = previous;
  });
  setPendingGate("depth_verification_M001_confirm", h.base);
  for (let i = 0; i < 3; i++) await h.refuse("a");
  assert.deepEqual(await h.emitMessageEnd({ ...aborted }), aborted);
});
