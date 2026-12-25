import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { runAgentLoop } from "@gsd/pi-agent-core";
import { createAssistantMessageEventStream, type AssistantMessage, type Message, type Model, type ToolCall } from "@gsd/pi-ai";
import { obj, str } from "@gsd/pi-schema";
import type { ExtensionAPI, ExtensionContext } from "@gsd/pi-coding-agent";
import { streamViaClaudeCode } from "../../claude-code-cli/stream-adapter.ts";
import type { SDKMessage } from "../../claude-code-cli/sdk-types.ts";
import { resolveAgentEndCancelled, bumpAndResolveSynthetic } from "../auto/resolve.ts";
import { runUnit } from "../auto/run-unit.ts";
import { autoSession } from "../auto-runtime-state.ts";
import { startUnitSupervision } from "../auto-timers.ts";
import { clearInFlightTools } from "../auto-tool-tracking.ts";
import { registerHooks } from "../bootstrap/register-hooks.ts";
import { resetToolCallLoopGuard } from "../bootstrap/tool-call-loop-guard.ts";
import { closeDatabase, openDatabase } from "../gsd-db.ts";
import { clearGSDPreferencesCache } from "../preferences.ts";
import { readUnitRuntimeRecord, writeUnitRuntimeRecord } from "../unit-runtime.ts";

const minute = 60_000;
const start = 1_000_000;
const fakeModel: Model<"openai-responses"> = {
  id: "fake", name: "Fake", api: "openai-responses", provider: "openai",
  baseUrl: "https://example.invalid", reasoning: false, input: ["text"],
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  contextWindow: 8192, maxTokens: 2048,
};

function harness(t: TestContext, type = "plan-slice") {
  const base = mkdtempSync(join(tmpdir(), "gsd-completed-tool-watchdog-"));
  t.mock.method(process, "cwd", () => base);
  const previousGsdHome = process.env.GSD_HOME;
  process.env.GSD_HOME = base;
  writeFileSync(join(base, "preferences.md"), [
    "---", "auto_supervisor:", "  soft_timeout_minutes: 60", "---", "",
  ].join("\n"));
  clearGSDPreferencesCache();
  resetToolCallLoopGuard();
  clearInFlightTools();
  openDatabase(":memory:");
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: start });

  const handlers = new Map<string, ((event: any, ctx: ExtensionContext) => any)[]>();
  const recoveries: { at: number; message: string }[] = [];
  const notifications: string[] = [];
  const pauses: number[] = [];
  const ctx = {
    cwd: base,
    ui: { notify: (message: string) => notifications.push(message) },
    modelRegistry: { getAvailable: () => [] },
  } as unknown as ExtensionContext;
  const pi = {
    on: (type: string, handler: (event: any, ctx: ExtensionContext) => any) => {
      handlers.set(type, [...(handlers.get(type) ?? []), handler]);
    },
    sendMessage: (message: { customType: string; content: string }) => {
      if (message.customType === "gsd-auto-timeout-recovery") {
        recoveries.push({ at: Date.now() - start, message: message.content });
      }
    },
  } as unknown as ExtensionAPI;
  registerHooks(pi, []);

  const id = "M001/S01";
  autoSession.active = true;
  autoSession.basePath = base;
  autoSession.setCurrentUnit({ type, id, startedAt: start, workspaceRoot: base });
  writeUnitRuntimeRecord(base, type, id, start, { lastProgressAt: start, lastProgressKind: "dispatch" });
  startUnitSupervision({
    s: autoSession, ctx, pi, unitType: type, unitId: id, prefs: undefined,
    buildSnapshotOpts: () => ({}),
    buildRecoveryContext: () => ({
      basePath: base, verbose: false, currentUnitStartedAt: start, unclaimedUnitBudgets: new Map(),
    }),
    pauseAuto: async () => {
      pauses.push(Date.now() - start);
      autoSession.active = false;
      resolveAgentEndCancelled();
    },
  });
  t.after(() => {
    autoSession.active = false;
    autoSession.clearCurrentUnit();
    autoSession.clearTimers();
    t.mock.timers.reset();
    closeDatabase();
    clearGSDPreferencesCache();
    clearInFlightTools();
    if (previousGsdHome === undefined) delete process.env.GSD_HOME;
    else process.env.GSD_HOME = previousGsdHome;
    rmSync(base, { recursive: true, force: true });
  });

  async function advance(ms: number) {
    const end = Date.now() + ms;
    do {
      const untilTick = 15_000 - ((Date.now() - start) % 15_000);
      t.mock.timers.tick(Math.min(end - Date.now(), untilTick));
      for (let i = 0; i < 12; i++) await new Promise<void>((resolve) => setImmediate(resolve));
    } while (Date.now() < end);
  }

  return {
    advance, base, recoveries, notifications, pauses,
    async startRun() {
      const previousCmdCtx = autoSession.cmdCtx;
      autoSession.cmdCtx = { newSession: async () => ({ cancelled: false }), getContextUsage: () => undefined } as typeof autoSession.cmdCtx;
      const result = runUnit(ctx, pi, autoSession, type, id, "Research the project.");
      t.after(async () => {
        resolveAgentEndCancelled();
        await result;
        autoSession.cmdCtx = previousCmdCtx;
      });
      await advance(0);
      return { result };
    },
    emit: async <Event extends { type: string }>(event: Event) => {
      for (const handler of handlers.get(event.type) ?? []) {
        const result = await handler(event, ctx);
        if (result) return result;
      }
    },
    runtime: () => readUnitRuntimeRecord(base, type, id),
  };
}

type Harness = ReturnType<typeof harness>;

async function nativeRead(h: Harness, paths: string[], execute = async () => ({
  content: [{ type: "text" as const, text: "fake read result" }], details: {},
})) {
  let next = 0;
  await runAgentLoop(
    [{ role: "user", content: "Research the project.", timestamp: Date.now() }],
    {
      messages: [],
      tools: [{ name: "read", label: "Read", description: "Read a file", parameters: obj({ path: str() }), execute }],
    },
    {
      model: fakeModel,
      convertToLlm: (messages) => messages as Message[],
      beforeToolCall: async ({ toolCall }) => h.emit({ type: "tool_call", toolName: toolCall.name, toolCallId: toolCall.id, input: toolCall.arguments }),
      afterToolCall: async ({ toolCall, result, isError }) => h.emit({ type: "tool_result", toolName: toolCall.name, toolCallId: toolCall.id, input: toolCall.arguments, result, isError }),
    },
    async (event) => {
      if (event.type === "tool_execution_start" || event.type === "tool_execution_end" || event.type === "message_start") {
        await h.emit(event);
      }
    },
    new AbortController().signal,
    () => {
      const response = createAssistantMessageEventStream();
      const path = paths[next++];
      const message: AssistantMessage = {
        role: "assistant", provider: "openai", api: "openai-responses", model: "fake",
        stopReason: path === undefined ? "stop" : "toolUse", timestamp: Date.now(),
        content: path === undefined ? [] : [{ type: "toolCall", id: `read-${next}`, name: "read", arguments: { path } }],
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { ...fakeModel.cost, total: 0 } },
      };
      response.push({ type: "done", reason: message.stopReason as "stop" | "toolUse", message });
      return response;
    },
  );
}

async function claudeReads(h: Harness, reads: { after: number; input: Record<string, unknown>; hangs?: boolean }[], silence = 14_000) {
  const completedPaths: unknown[] = [];
  const options = {
    cwd: h.base,
    _skipWorkflowMcpPreflightForTest: true,
    onExternalToolResult: ({ toolCall }: { toolCall: ToolCall }) => {
      completedPaths.push(toolCall.arguments.file_path);
    },
    async *_sdkQueryForTest() {
      for (const [index, { after, input, hangs }] of reads.entries()) {
        await h.advance(after);
        const id = `read-${index}`;
        yield {
          type: "assistant", uuid: id, session_id: "fake", parent_tool_use_id: null,
          message: { content: [{ type: "tool_use", id, name: "Read", input }] },
        } as SDKMessage;
        if (hangs) break;
        yield {
          type: "user", uuid: id, session_id: "fake", parent_tool_use_id: null,
          message: { content: [{ type: "tool_result", tool_use_id: id, content: "fake read result" }] },
        } as SDKMessage;
      }
      await h.advance(silence);
    },
  };
  const stream = streamViaClaudeCode({ ...fakeModel, id: "claude-sonnet-4-6" }, {
    messages: [{ role: "user", content: "Research the project.", timestamp: Date.now() }],
  }, options);
  for await (const _event of stream) {
    // Drain the fake SDK stream. No vendor CLI or network connection is used.
  }
  assert.deepEqual(completedPaths, reads.filter(({ hangs }) => !hangs).map(({ input }) => input.file_path));
}

function readsEveryMinute(paths: string[]) {
  return paths.map((file_path, index) => ({ after: index === 0 ? 1_000 : minute, input: { file_path } }));
}

test("short Pi reads keep a planning unit alive past ten minutes", async (t) => {
  const h = harness(t);
  for (let i = 0; i < 10; i++) {
    await h.advance(i === 0 ? 1_000 : minute);
    await nativeRead(h, [`file-${i}.ts`]);
  }
  await h.advance(59_000);
  assert.deepEqual(h.recoveries, []);
  assert.equal(h.runtime()?.lastProgressAt, start, "tool completions must not persist progress");
});

test("Claude Code reads count before the SDK turn returns", async (t) => {
  const h = harness(t, "run-uat");
  await claudeReads(h, readsEveryMinute(Array.from({ length: 11 }, (_, i) => `file-${i}.ts`)));
  assert.deepEqual(h.recoveries, []);
  assert.equal(h.runtime()?.lastProgressAt, start);
});

test("idle recovery runs ten minutes after the last completion", async (t) => {
  const h = harness(t);
  await h.advance(minute + 1_000);
  await nativeRead(h, ["file.ts"]);
  await h.advance(10 * minute - 1_000);
  assert.equal(h.recoveries.length, 0, "idle budget is measured from the completed read");
  await h.advance(15_000);
  assert.equal(h.recoveries[0]?.at, 11 * minute + 15_000);
});

test("the hard deadline still fires during continuous read-only progress", async (t) => {
  const h = harness(t);
  for (let i = 0; i < 30; i++) {
    await h.advance(i === 0 ? 1_000 : minute);
    await nativeRead(h, [`file-${i}.ts`]);
  }
  assert.equal(h.recoveries.length, 0);
  await h.advance(59_000);
  assert.equal(h.recoveries[0]?.at, 30 * minute);
  assert.match(h.recoveries[0]?.message ?? "", /HARD TIMEOUT RECOVERY/);
});

test("a silent unit starts idle recovery at ten minutes", async (t) => {
  const h = harness(t);
  await h.advance(10 * minute - 1);
  assert.equal(h.recoveries.length, 0);
  await h.advance(1);
  assert.equal(h.recoveries[0]?.at, 10 * minute);
});

test("a hanging Pi tool starts stall recovery at five minutes", async (t) => {
  const h = harness(t);
  let endTool!: () => void;
  const tool = new Promise<never>((_, reject) => {
    endTool = () => reject(new Error("End fake tool"));
  });
  const running = nativeRead(h, ["hang.ts"], () => tool);
  await h.advance(0);
  await h.advance(5 * minute - 1);
  assert.equal(h.recoveries.length, 0);
  await h.advance(1);
  assert.equal(h.recoveries[0]?.at, 5 * minute);
  assert.ok(h.notifications.some((message) => message.startsWith("Stalled tool detected:")));
  endTool();
  await running;
});

test("the native loop guard still blocks the fifth identical input", async (t) => {
  const h = harness(t);
  let executions = 0;
  await nativeRead(h, Array(5).fill("same.ts"), async () => {
    executions++;
    return { content: [{ type: "text" as const, text: "fake read result" }], details: {} };
  });
  assert.equal(executions, 4);
});

test("identical Claude Code calls cannot renew the idle budget indefinitely", async (t) => {
  const h = harness(t);
  await claudeReads(h, readsEveryMinute(Array(11).fill("same.ts")));
  assert.equal(h.recoveries[0]?.at, 10 * minute + 15_000);
});

test("a repeated Claude Code call keeps the time earned by its first completion", async (t) => {
  const h = harness(t);
  await claudeReads(h, [
    { after: 9 * minute, input: { file_path: "same.ts", limit: 20 } },
    { after: 1.5 * minute, input: { limit: 20, file_path: "same.ts" } },
  ], 8.5 * minute - 1);
  assert.equal(h.recoveries.length, 0);
  await h.advance(1);
  assert.equal(h.recoveries[0]?.at, 19 * minute);
});

test("alternating Claude Code calls earn time only for each first completion", async (t) => {
  const h = harness(t);
  await claudeReads(h, readsEveryMinute(Array.from({ length: 12 }, (_, i) => i % 2 ? "b.ts" : "a.ts")));
  assert.equal(h.recoveries[0]?.at, 11 * minute + 15_000);
});

for (const engine of ["Pi", "Claude Code"] as const) {
  async function readEachMinute(h: Harness, paths: string[]) {
    if (engine === "Claude Code") {
      await claudeReads(h, readsEveryMinute(paths));
      return;
    }
    for (const [index, path] of paths.entries()) {
      await h.advance(index === 0 ? 1_000 : minute);
      await nativeRead(h, [path]);
    }
    await h.advance(14_000);
  }

  test(`runUnit stays active after the hard steer while ${engine} completes new calls`, async (t) => {
    const h = harness(t);
    const { result } = await h.startRun();
    await readEachMinute(h, Array.from({ length: 46 }, (_, i) => `file-${i}.ts`));
    assert.deepEqual(h.recoveries.map(({ at }) => at), [30 * minute]);
    assert.match(h.recoveries[0]?.message ?? "", /HARD TIMEOUT RECOVERY/);
    assert.equal(h.pauses.length, 0);
    // Complete the still-running unit. A failsafe cancellation would already
    // have settled this promise before the final tool results arrived.
    bumpAndResolveSynthetic("test completed");
    const outcome = await result;
    assert.equal(outcome.status, "completed", outcome.errorContext?.message);
  });

  test(`runUnit stops when ${engine} alternates two completed inputs`, async (t) => {
    const h = harness(t);
    const { result } = await h.startRun();
    await readEachMinute(h, Array.from({ length: 43 }, (_, i) => i % 2 ? "b.ts" : "a.ts"));
    assert.deepEqual(h.recoveries.map(({ at }) => at), [11 * minute + 15_000, 21 * minute + 15_000]);
    assert.deepEqual(h.pauses, [30 * minute]);
    assert.equal((await result).status, "cancelled");
  });
}

for (const scenario of ["silence", "a hanging Claude Code call"] as const) {
  test(`runUnit still stops after two idle steers during ${scenario}`, async (t) => {
    const h = harness(t);
    const { result } = await h.startRun();
    const reads = scenario === "silence" ? [] : [{ after: 1_000, input: { file_path: "hang.ts" }, hangs: true }];
    await claudeReads(h, reads, 42 * minute);
    assert.deepEqual(h.recoveries.map(({ at }) => at), [10 * minute, 20 * minute]);
    assert.equal(h.pauses[0], 30 * minute);
    assert.equal((await result).status, "cancelled");
  });
}

test("runUnit still starts recovery for a hanging Pi call at five minutes", async (t) => {
  const h = harness(t);
  const { result } = await h.startRun();
  let endTool!: () => void;
  const tool = new Promise<never>((_, reject) => {
    endTool = () => reject(new Error("End fake tool"));
  });
  let startTool!: () => void;
  const started = new Promise<void>((resolve) => { startTool = resolve; });
  const running = nativeRead(h, ["hang.ts"], () => {
    startTool();
    return tool;
  });
  try {
    await started;
    await h.advance(42 * minute);
    assert.equal(h.recoveries[0]?.at, 5 * minute);
    assert.match(h.notifications.find((message) => message.startsWith("Stalled tool detected:")) ?? "", /5min/);
    assert.equal((await result).status, "cancelled");
  } finally {
    endTool();
    await running;
  }
});
