import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { AgentSessionCompactionModule } from "@gsd/agent-core/session/agent-session-compaction.js";
import { AgentSessionEventsModule } from "@gsd/agent-core/session/agent-session-events.js";
import { AgentSessionExtensionsModule } from "@gsd/agent-core/session/agent-session-extensions.js";
import type { AgentSessionHost } from "@gsd/agent-core/session/agent-session-host.js";
import { AgentSessionPromptModule } from "@gsd/agent-core/session/agent-session-prompt.js";
import { Agent } from "@gsd/pi-agent-core";
import { createAssistantMessageEventStream, createFauxCore, fauxAssistantMessage, fauxToolCall, type AssistantMessage } from "@gsd/pi-ai";
import { SessionManager, type ExtensionAPI } from "@gsd/pi-coding-agent";
import { Type } from "typebox";
import { autoSession } from "../auto-runtime-state.ts";
import { clearTemporaryModelBlocksForTest } from "../blocked-models.ts";
import { registerDbTools } from "../bootstrap/db-tools.ts";
import { registerExecTools } from "../bootstrap/exec-tools.ts";
import { registerHooks } from "../bootstrap/register-hooks.ts";
import { getHookGateVerdict } from "../db/hook-verdicts.ts";
import { closeDatabase, getAssessment, insertGateRow, insertMilestone, insertSlice, openDatabase } from "../gsd-db.ts";
import type { ToolExecutionResult } from "../tools/workflow-tool-executors.ts";
import { clearUnitHarnessAbort, readUnitHarnessAbort, recordUnitHarnessAbort, writeUnitRuntimeRecord } from "../unit-runtime.ts";

const primary = { provider: "first", id: "primary" };
const fallback = { provider: "second", id: "backup" };
const lastModel = { provider: "third", id: "last" };
const slice = { milestoneId: "M001", sliceId: "S01" };
const assessment = ".gsd/phases/01-m001/01-01-ASSESSMENT.md";

type UnitOptions = { available?: boolean; type?: string };

function unitHarness(t: TestContext, { available = true, type = "run-uat" }: UnitOptions = {}) {
  const previous = process.cwd();
  const base = mkdtempSync(join(tmpdir(), "gsd-fallback-abort-"));
  t.after(() => {
    autoSession.reset();
    clearTemporaryModelBlocksForTest();
    closeDatabase();
    process.chdir(previous);
    try { rmSync(base, { recursive: true, force: true }); } catch { /* Windows can keep a session handle briefly */ }
  });
  process.chdir(base);
  mkdirSync(".gsd");
  writeFileSync(".gsd/PREFERENCES.md", [
    "---", "models:", "  uat:", "    model: first/primary", "    fallbacks:", "      - second/backup", "      - third/last",
    "post_unit_hooks:", "  - name: review", "    after: [plan-slice]", "    prompt: Review the plan",
    "    artifact: REVIEW.md", "    criticality: blocking", "---",
  ].join("\n"));
  openDatabase(join(base, ".gsd", "gsd.db"));
  insertMilestone({ id: "M001", title: "Test", status: "active" });
  insertSlice({ id: "S01", milestoneId: "M001", title: "Test", status: "complete" });
  autoSession.reset();
  autoSession.active = true;
  autoSession.basePath = base;
  const unit = { type, id: "M001/S01", startedAt: Date.now() };
  autoSession.currentUnit = unit;
  if (type !== "run-uat") autoSession.autoModeStartModel = fallback;
  const ctx = {
    cwd: base, model: primary,
    modelRegistry: { getAvailable: () => available ? [primary, fallback, lastModel] : [primary] },
    ui: { notify() {}, setStatus() {}, setWidget() {}, setWorkingMessage() {} },
  };
  type Handler = (event: unknown, context: typeof ctx) => unknown;
  type Execute = (id: string, params: unknown, signal: undefined, update: undefined, context: typeof ctx) => Promise<ToolExecutionResult>;
  const handlers = new Map<string, Handler[]>();
  const tools = new Map<string, Execute>();
  const continuations: unknown[] = [];
  const messages: object[] = [];
  const pi = {
    on(name: string, handler: Handler) {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    },
    registerTool(tool: { name: string; execute: Execute }) { tools.set(tool.name, tool.execute); },
    async setModel(model: typeof primary) { ctx.model = model; return true; },
    sendMessage(message: object, options: unknown) { messages.push(message); continuations.push(options); },
  } as unknown as ExtensionAPI;
  registerHooks(pi, []);
  registerDbTools(pi);
  registerExecTools(pi);
  async function emit(name: string, event: unknown, context = ctx) {
    for (const handler of handlers.get(name) ?? []) {
      const result = await handler(event, context);
      if (name === "session_before_compact" && result) return result;
    }
  }
  const abort = () => readUnitHarnessAbort(base, unit.type, unit.id, unit.startedAt);
  const execute = (name: string, id: string, input: unknown) => tools.get(name)!(id, input, undefined, undefined, ctx);
  const save = (ref: string) => request("gsd_uat_result_save", {
    ...slice, uatType: "runtime-executable", verdict: "PASS",
    checks: [{ id: "UAT-01", description: "Runtime check", mode: "runtime", result: "PASS",
      evidence: [{ kind: "gsd_uat_exec", ref }] }],
    presentation: {
      surface: "mcp",
      presentedTools: ["gsd_uat_exec", "gsd_uat_result_save", "gsd_resume", "gsd_milestone_status", "gsd_journal_query"],
      blockedTools: ["gsd_exec", "gsd_summary_save", "gsd_save_gate_result"].map(name => ({ name, reason: "forbidden during run-uat" })),
    },
  });
  async function retryOnPrimary() {
    await emit("agent_end", { abortOrigin: "error", willRetry: true, messages: [
      { role: "assistant", stopReason: "error", errorMessage: "503 Service Unavailable" },
    ] });
    assert.deepEqual(ctx.model, primary);
    assert.deepEqual(continuations, []);
    assert.equal(abort()?.kind, "turn-abort");
  }
  async function rateLimit(expected = available ? fallback : primary) {
    await emit("agent_end", { abortOrigin: "error", messages: [
      { role: "assistant", stopReason: "error", errorMessage: "429 rate limit exceeded" },
    ] });
    await new Promise(resolve => setTimeout(resolve, 0));
    assert.deepEqual(ctx.model, expected);
    assert.deepEqual(continuations.splice(0), available ? [{ triggerTurn: true }] : []);
    assert.equal(abort()?.kind, "turn-abort");
    if (type === "run-uat") {
      const premature = await execute("gsd_uat_result_save", "incomplete", slice);
      assert.equal(premature.details.harnessAbortKind, "turn-abort");
      assert.ok(!getAssessment(assessment));
    }
  }
  let sequence = 0;
  async function request(name: string, input: unknown) {
    const call = { type: "toolCall", id: String(++sequence), name, arguments: input };
    await emit("message_end", { message: {
      role: "assistant", provider: ctx.model.provider, model: ctx.model.id, stopReason: "toolUse", content: [call],
    } });
    return execute(name, call.id, input);
  }
  async function check(timeout = false) {
    const input = {
      ...slice, checkId: "UAT-01", intent: "runtime", runtime: "node",
      ...(timeout ? { script: "setTimeout(() => {}, 10000)", timeout_ms: 1000 } : { script: "console.log(42)" }),
    };
    const result = await request("gsd_uat_exec", input);
    if (timeout) assert.equal(result.details.timed_out, true, JSON.stringify(result));
    else assert.equal(result.details.exit_code, 0, JSON.stringify(result));
    await emit("tool_execution_end", { toolName: "gsd_uat_exec", toolCallId: String(sequence), input, isError: result.isError, result });
    assert.equal(typeof result.details.id, "string");
    return String(result.details.id);
  }
  function restart() {
    closeDatabase();
    handlers.clear();
    openDatabase(join(base, ".gsd", "gsd.db"));
    registerHooks(pi, []);
  }
  return { emit, save, abort, request, check, base, unit, rateLimit, restart, retryOnPrimary, execute, ctx, messages };
}

async function rateLimitedUnit(t: TestContext, options: UnitOptions = {}) {
  const harness = unitHarness(t, options);
  await harness.rateLimit();
  return harness;
}

test("a rate-limited run-uat saves the fallback turn's evidence", async t => {
  const { check, save } = await rateLimitedUnit(t);
  const result = await save(await check());
  assert.equal(result.isError, undefined, JSON.stringify(result));
  assert.equal(getAssessment(assessment)?.status, "pass");
});

test("a later timeout on the fallback still blocks the UAT save", async t => {
  const { check, save, emit, abort } = await rateLimitedUnit(t);
  const ref = await check();
  assert.equal(abort(), null);
  await emit("agent_end", { abortOrigin: "timeout", messages: [{ role: "assistant", stopReason: "aborted" }] });
  assert.equal((await save(ref)).details.harnessAbortKind, "turn-abort");
  assert.ok(!getAssessment(assessment));
});

test("without a fallback, even a successful check cannot lift the turn abort", async t => {
  const { check, save } = await rateLimitedUnit(t, { available: false });
  assert.equal((await save(await check())).details.harnessAbortKind, "turn-abort");
  assert.ok(!getAssessment(assessment));
});

test("the auto start model can save a hook verdict as its first fallback call", async t => {
  const { request } = await rateLimitedUnit(t, { type: "hook/review" });
  const result = await request("gsd_hook_verdict_save", {
    hookName: "review", unitId: "M001/S01", verdict: "pass", rationale: "Plan verified.",
  });
  assert.equal(result.isError, undefined, JSON.stringify(result));
  assert.equal(getHookGateVerdict("review", "M001/S01")?.verdict, "pass");
});

test("a truncated fallback response cannot clear the primary abort", async t => {
  const { emit, abort } = await rateLimitedUnit(t);
  await emit("message_end", { message: {
    role: "assistant", provider: fallback.provider, model: fallback.id, stopReason: "length", content: [],
  } });
  assert.equal(abort()?.kind, "turn-abort");
});

test("a response from the primary cannot clear the abort while a fallback is pending", async t => {
  const { emit, abort } = await rateLimitedUnit(t);
  await emit("message_end", { message: {
    role: "assistant", provider: primary.provider, model: primary.id, stopReason: "toolUse",
    content: [{ type: "toolCall", id: "old", name: "read", arguments: {} }],
  } });
  assert.equal(abort()?.kind, "turn-abort");
});

test("a pending fallback cannot clear a loop guard in the same run", async t => {
  const { base, unit, check, abort } = await rateLimitedUnit(t);
  recordUnitHarnessAbort(base, unit.type, unit.id, unit.startedAt, { kind: "tool-loop-guard", reason: "Repeated call" });
  await check();
  assert.equal(abort()?.kind, "tool-loop-guard");
});

test("a pending fallback cannot clear a new run's turn abort", async t => {
  const { base, unit, check, save } = await rateLimitedUnit(t);
  const next = { ...unit, startedAt: unit.startedAt + 1 };
  autoSession.currentUnit = next;
  recordUnitHarnessAbort(base, next.type, next.id, next.startedAt, { kind: "turn-abort", reason: "Interrupted" });
  assert.equal((await save(await check())).details.harnessAbortKind, "turn-abort");
});

for (const chain of [false, true]) {
  const scenario = chain ? "two fallbacks with a restart" : "one fallback";
  test(`a timed-out check still blocks PASS after ${scenario}`, async t => {
    const { check, rateLimit, save, abort, restart } = unitHarness(t);
    const good = await check();
    await check(true);
    const timeout = abort();
    assert.equal(timeout?.kind, "tool-error");
    await rateLimit();
    if (chain) {
      restart();
      await rateLimit(lastModel);
    }
    const result = await save(good);
    assert.equal(result.details.harnessAbortKind, "tool-error", JSON.stringify(result));
    assert.deepEqual(abort(), timeout);
    assert.ok(!getAssessment(assessment));
  });
}

test("a fallback can rerun a timed-out check and save its fresh evidence", async t => {
  const { check, rateLimit, save, abort } = unitHarness(t);
  const timedOut = await check(true);
  assert.equal(abort()?.kind, "tool-error");
  await rateLimit();
  assert.equal((await save(timedOut)).details.harnessAbortKind, "tool-error");
  const ref = await check();
  assert.equal(abort(), null);
  assert.equal((await save(ref)).isError, undefined);
  assert.equal(getAssessment(assessment)?.status, "pass");
});

test("a new run does not inherit a covered error", async t => {
  const { base, unit, rateLimit } = unitHarness(t);
  recordUnitHarnessAbort(base, unit.type, unit.id, unit.startedAt, { kind: "tool-error", reason: "Timeout" });
  await rateLimit();
  const next = { ...unit, startedAt: unit.startedAt + 1 };
  autoSession.currentUnit = next;
  const record = writeUnitRuntimeRecord(base, next.type, next.id, next.startedAt);
  assert.equal(record.harnessAbort, undefined);
  recordUnitHarnessAbort(base, next.type, next.id, next.startedAt, { kind: "turn-abort", reason: "429" });
  clearUnitHarnessAbort(base, next.type, next.id, next.startedAt, "turn-abort");
  assert.equal(readUnitHarnessAbort(base, next.type, next.id, next.startedAt), null);
});

test("a loop guard before a rate limit still blocks a hook verdict", async t => {
  const { emit, rateLimit, request, abort } = unitHarness(t, { type: "hook/review" });
  for (let i = 0; i < 5; i++) {
    await emit("tool_call", { toolName: "read", toolCallId: String(i), input: { path: "review.md" } });
  }
  const guard = abort();
  assert.equal(guard?.kind, "tool-loop-guard");
  await rateLimit();
  const result = await request("gsd_hook_verdict_save", {
    hookName: "review", unitId: "M001/S01", verdict: "pass", rationale: "Plan verified.",
  });
  assert.equal(result.details.harnessAbortKind, "tool-loop-guard", JSON.stringify(result));
  assert.deepEqual(abort(), guard);
  assert.ok(!getHookGateVerdict("review", "M001/S01"));
});

test("a fallback can save a gate result as its first request", async t => {
  const { request } = await rateLimitedUnit(t, { type: "gate-evaluate" });
  insertGateRow({ ...slice, gateId: "Q3", scope: "slice" });
  const result = await request("gsd_save_gate_result", {
    ...slice, gateId: "Q3", verdict: "pass", rationale: "Gate verified.", findings: "No findings.",
  });
  assert.equal(result.isError, undefined, JSON.stringify(result));
  assert.equal(result.details.operation, "save_gate_result");
});

test("a check timeout during a same-model retry still blocks PASS after fallback", async t => {
  const { check, retryOnPrimary, rateLimit, save, abort } = unitHarness(t);
  const good = await check();
  await retryOnPrimary();
  await check(true);
  assert.equal(abort()?.kind, "turn-abort");
  await rateLimit();
  const result = await save(good);
  assert.equal(result.details.harnessAbortKind, "tool-error", JSON.stringify(result));
  assert.ok(!getAssessment(assessment));
});

test("a loop guard during a same-model retry stays covered until fallback", async t => {
  const { emit, retryOnPrimary, rateLimit, request, abort } = unitHarness(t, { type: "hook/review" });
  await retryOnPrimary();
  for (let i = 0; i < 5; i++) {
    await emit("tool_call", { toolName: "read", toolCallId: String(i), input: { path: "review.md" } });
  }
  assert.equal(abort()?.kind, "turn-abort");
  assert.equal(abort()?.covered?.kind, "tool-loop-guard");
  await rateLimit();
  const result = await request("gsd_hook_verdict_save", {
    hookName: "review", unitId: "M001/S01", verdict: "pass", rationale: "Plan verified.",
  });
  assert.equal(result.details.harnessAbortKind, "tool-loop-guard");
  assert.ok(!getHookGateVerdict("review", "M001/S01"));
});

test("a successful same-model rerun removes only the covered timeout", async t => {
  const { check, retryOnPrimary, rateLimit, save, abort } = unitHarness(t);
  await check(true);
  await retryOnPrimary();
  assert.equal(abort()?.covered?.kind, "tool-error");
  const fresh = await check();
  assert.equal(abort()?.kind, "turn-abort");
  assert.equal(abort()?.covered, undefined);
  await rateLimit();
  assert.equal((await save(fresh)).isError, undefined);
  assert.equal(getAssessment(assessment)?.status, "pass");
});

test("every abort state handles each possible next mark, turn clear and successful rerun", t => {
  const { base, unit } = unitHarness(t);
  // Each row starts with the visible mark followed by any covered mark.
  // The six states are closed under all five events, including repeated events.
  const kinds = { T: "turn-abort", E: "tool-error", G: "tool-loop-guard" } as const;
  const events = ["T", "E", "G", "clear", "rerun"] as const;
  const transitions = [
    // start   T     E     G     clear  rerun
    ["",      "T",  "E",  "G",  "",    ""],
    ["E",     "TE", "E",  "G",  "E",   ""],
    ["G",     "TG", "G",  "G",  "G",   "G"],
    ["T",     "T",  "TE", "TG", "",    "T"],
    ["TE",    "TE", "TE", "TG", "E",   "T"],
    ["TG",    "TG", "TG", "TG", "G",   "TG"],
  ];
  let startedAt = unit.startedAt;
  for (const [start, ...expected] of transitions) {
    for (const [i, event] of events.entries()) {
      const run = [base, unit.type, unit.id, ++startedAt] as const;
      for (const step of [...start].reverse().concat(event)) {
        if (step === "clear" || step === "rerun") {
          clearUnitHarnessAbort(...run, step === "clear" ? "turn-abort" : "tool-error");
        } else {
          recordUnitHarnessAbort(...run, { kind: kinds[step as keyof typeof kinds], reason: step });
        }
      }
      const mark = readUnitHarnessAbort(...run);
      const end = [...expected[i]].map(code => kinds[code as keyof typeof kinds]);
      assert.deepEqual([mark?.kind, mark?.covered?.kind].filter(Boolean), end, `${start || "empty"} + ${event}`);
    }
  }
});

test("the fallback continuation message before the first answer still permits a verdict", async t => {
  const { emit, messages, request } = await rateLimitedUnit(t, { type: "hook/review" });
  const message = { role: "custom", ...messages[0] };
  await emit("agent_start", {});
  await emit("message_start", { message });
  await emit("message_end", { message });
  const result = await request("gsd_hook_verdict_save", {
    hookName: "review", unitId: "M001/S01", verdict: "pass", rationale: "Plan verified.",
  });
  assert.equal(result.isError, undefined);
  assert.equal(getHookGateVerdict("review", "M001/S01")?.verdict, "pass");
});

test("a fallback that answers with only text cannot save on its next answer", async t => {
  const { emit, request } = await rateLimitedUnit(t, { type: "hook/review" });
  await emit("message_end", { message: {
    ...fauxAssistantMessage("Checking"), provider: fallback.provider, model: fallback.id,
  } });
  const result = await request("gsd_hook_verdict_save", {
    hookName: "review", unitId: "M001/S01", verdict: "pass", rationale: "Plan verified.",
  });
  assert.equal(result.details.harnessAbortKind, "turn-abort");
  assert.ok(!getHookGateVerdict("review", "M001/S01"));
});

function retryHarness(t: TestContext, compact = false, identity = primary) {
  const harness = unitHarness(t, { type: "hook/review", available: false });
  const { emit, execute, ctx } = harness;
  autoSession.autoModeStartModel = null;
  const provider = createFauxCore({ provider: identity.provider, models: [{ ...identity, contextWindow: 128000 }] });
  const backupProvider = createFauxCore({ provider: fallback.provider, models: [{ ...fallback, contextWindow: 128000 }] });
  const job = { role: "custom" as const, customType: "job", content: "Job done", display: false, timestamp: Date.now() };
  const name = "gsd_hook_verdict_save";
  const input = { hookName: "review", unitId: "M001/S01", verdict: "pass", rationale: "Plan verified." };
  const failure = fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service Unavailable" });
  const response = fauxAssistantMessage(fauxToolCall(name, input), { stopReason: "toolUse" });
  let saved: ToolExecutionResult | undefined;
  let activeStream = provider.streamSimple;
  const agent = new Agent({
    streamFn: (model, context, options) => activeStream(model, context, options),
    initialState: {
      model: provider.getModel(),
      tools: [{
        name, label: name, description: "Save the verdict",
        parameters: Type.Object({ hookName: Type.String(), unitId: Type.String(), verdict: Type.String(), rationale: Type.String() }),
        async execute(id, args) {
          saved = await execute(name, id, args);
          return saved;
        },
      }, {
        name: "read", label: "read", description: "Fill context", parameters: Type.Object({}),
        async execute() { return { content: [{ type: "text", text: "word ".repeat(90500) }], details: {} }; },
      }],
    },
  });
  let firstSignal: AbortSignal | undefined;
  const forward = (event: { type: string }) => {
    firstSignal ??= agent.signal;
    const context = { ...ctx, signal: agent.signal, getContextUsage: () => ({ percent: 88 }) };
    return emit(event.type, event, context);
  };
  // Use the session's own retry decision, backoff and continuation. Forward
  // extension events into the same registered hooks as the fallback tests.
  const host = {
    agent, sessionManager: SessionManager.inMemory(), _retryAttempt: 0,
    _steeringMessages: [], _followUpMessages: [], _eventListeners: [],
    _extensionRunner: {
      emit: forward, emitMessageEnd: forward, emitToolCall: forward, emitToolResult: forward,
      emitBoundary() {}, hasHandlers: () => true,
    },
    settingsManager: {
      getRetrySettings: () => ({ enabled: true, maxRetries: 1, baseDelayMs: 1 }),
      getCompactionSettings: () => ({ enabled: compact, reserveTokens: 16384, keepRecentTokens: 20000 }),
    },
    markFirstStreamActivity() {}, markTurnLatency() {}, flushPendingBashMessages() {},
    get model() { return agent.state.model; }, getCompactionRequestAuth: async () => ({}),
  } as unknown as AgentSessionHost;
  const compaction = new AgentSessionCompactionModule(host);
  host.checkCompaction = compaction.checkCompaction.bind(compaction);
  const prompt = new AgentSessionPromptModule(host);
  const events = new AgentSessionEventsModule(host);
  host.canPrepareRetry = prompt.canPrepareRetry.bind(prompt);
  host.emit = events.emit.bind(events);
  new AgentSessionExtensionsModule(host).installAgentToolHooks();
  agent.subscribe(events.handleAgentEvent);
  function switchModel(target: typeof primary, spoof = false) {
    const previous = ctx.model;
    ctx.model = target;
    agent.state.model = target === fallback ? backupProvider.getModel() : provider.getModel();
    activeStream = spoof ? provider.streamSimple : target === fallback ? backupProvider.streamSimple : provider.streamSimple;
    void emit("model_select", { type: "model_select", model: target, previousModel: previous, source: "set" });
  }
  const run = () => prompt.runAgentPrompt({ role: "user", content: "Review", timestamp: Date.now() });
  return { ...harness, agent, provider, backupProvider, job, name, input, failure, response, prompt, events, run,
    saved: () => saved, firstSignal: () => firstSignal, switchModel };
}

const outcomes = ["success", "exhausted", "cancel", "stop", "compact after cancel", "text then save",
  "length then save", "stop at agent_end", "steering before answer"] as const;

async function runProviderRetry(t: TestContext, outcome: typeof outcomes[number]) {
  const compact = outcome === "compact after cancel";
  const delayedSave = outcome === "text then save" || outcome === "length then save";
  const h = retryHarness(t, compact);
  const { emit, execute, abort, ctx, base, unit, agent, provider, job, name, input, failure, response, prompt, events } = h;
  const decisions: boolean[] = [];
  let cancelledCompaction = false;
  events.subscribe(event => {
    if (event.type === "agent_end") {
      decisions.push(event.willRetry);
      if (event.willRetry && outcome === "stop at agent_end") agent.abort("user");
    }
    if (event.type === "compaction_end" && event.reason === "threshold" && event.aborted) cancelledCompaction = true;
    if (event.type === "auto_retry_start") {
      if (compact || outcome === "cancel") queueMicrotask(() => prompt.abortRetry());
      if (outcome === "steering before answer") agent.steer(job);
    }
  });
  const stale = { message: { ...response, provider: primary.provider, model: primary.id } };
  let late: ToolExecutionResult | undefined;
  async function firstAnswer() {
    // Replay the failed run's response after the retry has already started.
    const oldContext = { ...ctx, signal: h.firstSignal() };
    await emit("message_end", stale, oldContext);
    late = await execute(name, "old", input);
    if (outcome === "stop") agent.abort("user");
    if (outcome === "text then save") {
      agent.steer(job);
      return fauxAssistantMessage("Checking the result.");
    }
    if (outcome === "length then save") return fauxAssistantMessage(fauxToolCall(name, input), { stopReason: "length" });
    return outcome === "exhausted"
      ? fauxAssistantMessage("", { stopReason: "error", errorMessage: "429 rate limit exceeded" })
      : response;
  }
  let abortBeforeSave: string | undefined;
  provider.setResponses([
    // Put the session over the core threshold but below GSD's 90% threshold.
    ...(compact ? [fauxAssistantMessage(fauxToolCall("read", {}), { stopReason: "toolUse" })] : []),
    () => {
      if (compact) agent.followUp(job);
      return failure;
    },
    firstAnswer,
    ...(delayedSave ? [() => {
      abortBeforeSave = abort()?.kind;
      return response;
    }] : []),
    fauxAssistantMessage("done"), fauxAssistantMessage("done"),
  ]);
  await h.run();
  const saved = h.saved();
  assert.deepEqual(decisions, outcome === "cancel" ? [true] : [true, false]);
  if (outcome !== "cancel") assert.equal(late?.details.harnessAbortKind, "turn-abort");
  if (outcome === "success" || delayedSave) {
    if (delayedSave) assert.equal(abortBeforeSave, "turn-abort");
    assert.ok(saved);
    assert.equal(saved.details.harnessAbortKind, undefined);
    assert.equal(getHookGateVerdict("review", "M001/S01")?.verdict, "pass");
  } else {
    if (compact) assert.ok(cancelledCompaction);
    if (compact || outcome === "stop at agent_end" || outcome === "steering before answer") {
      assert.equal(saved?.details.harnessAbortKind, "turn-abort");
    } else {
      assert.equal(provider.state.callCount, outcome === "cancel" ? 1 : 2);
    }
    assert.equal(abort()?.kind, "turn-abort");
    // A user stop pauses auto mode. Probe the same unit run with its guard active.
    Object.assign(autoSession, { active: true, basePath: base, currentUnit: unit });
    const oldContext = { ...ctx, signal: h.firstSignal() };
    await emit("message_end", stale, oldContext);
    assert.equal((await execute(name, "late", input)).details.harnessAbortKind, "turn-abort");
    if (outcome === "cancel") {
      // A new prompt also starts an agent run, but cannot inherit the retry.
      provider.setResponses([response, fauxAssistantMessage("done")]);
      await agent.prompt("New request");
      assert.equal(h.saved()?.details.harnessAbortKind, "turn-abort");
    }
    assert.ok(!getHookGateVerdict("review", "M001/S01"));
  }
}

for (const outcome of outcomes) {
  test(`same-model retry after 503: ${outcome}`, t => runProviderRetry(t, outcome));
}

for (const [kind, tool] of [
  ["empty", ""], ["unknown", "unknown_tool"], ["invalid arguments", "gsd_hook_verdict_save"],
] as const) {
  test(`retry guard: ${kind} tool request cannot authorize a later save`, async t => {
    const h = retryHarness(t);
    const call = fauxToolCall(tool, {}, { id: tool ? "bad" : "" });
    h.provider.setResponses([h.failure, fauxAssistantMessage(call, { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
    await h.run();
    assert.ok(h.agent.state.messages.some(m => m.role === "toolResult" && m.isError));
    h.provider.setResponses([h.response, fauxAssistantMessage("done")]);
    await h.agent.prompt("New request");
    assert.equal(h.saved()?.details.harnessAbortKind, "turn-abort");
    assert.ok(!getHookGateVerdict("review", "M001/S01"));
  });
}

for (const change of ["manual continuation", "session_switch", "session_start"] as const) {
  test(`retry guard: ${change} after cancelling backoff cannot save`, async t => {
    const h = retryHarness(t);
    h.events.subscribe(event => {
      if (event.type === "auto_retry_start") queueMicrotask(() => h.prompt.abortRetry());
    });
    h.provider.setResponses([h.failure, h.response, fauxAssistantMessage("done")]);
    await h.run();
    assert.equal(h.provider.state.callCount, 1);
    if (change !== "manual continuation") await h.emit(change, { type: change, reason: "new" });
    await h.agent.continue();
    assert.equal(h.saved()?.details.harnessAbortKind, "turn-abort");
    assert.ok(!getHookGateVerdict("review", "M001/S01"));
  });
}

for (const change of ["round trip", "spoofed primary", "empty provider", "empty model"] as const) {
  test(`retry guard: ${change} cannot authorize the save`, async t => {
    const identity = change === "empty provider" ? { ...primary, provider: "" }
      : change === "empty model" ? { ...primary, id: "" } : primary;
    const h = retryHarness(t, false, identity);
    if (change === "spoofed primary") {
      const queue: AssistantMessage[] = [
        { ...h.failure, provider: primary.provider, model: primary.id },
        { ...h.response, provider: primary.provider, model: primary.id },
        { ...fauxAssistantMessage("done"), provider: primary.provider, model: primary.id },
      ];
      h.agent.streamFn = ((model, _context, options) => {
        const stream = createAssistantMessageEventStream();
        queueMicrotask(() => {
          const raw = queue.shift() ?? fauxAssistantMessage("done");
          const msg = { ...raw, api: raw.api || model.api };
          if (options?.signal?.aborted) {
            stream.push({ type: "error", reason: "aborted", error: msg });
          } else if (msg.stopReason === "error" || msg.stopReason === "aborted") {
            stream.push({ type: "error", reason: msg.stopReason, error: msg });
          } else {
            stream.push({ type: "done", reason: msg.stopReason as "stop" | "toolUse", message: msg });
          }
          stream.end(msg);
        });
        return stream;
      }) as typeof h.agent.streamFn;
    }
    h.events.subscribe(event => {
      if (event.type !== "auto_retry_start" || change.startsWith("empty")) return;
      if (change === "round trip") {
        h.switchModel(fallback);
        h.switchModel(primary);
      } else {
        h.switchModel(fallback, true);
      }
    });
    h.provider.setResponses([h.failure, h.response, fauxAssistantMessage("done")]);
    await h.run();
    assert.equal(h.saved()?.details.harnessAbortKind, "turn-abort");
    assert.ok(!getHookGateVerdict("review", "M001/S01"));
  });
}

for (const when of ["follow-up during wait", "steering after text", "queued before immediate save"] as const) {
  test(`retry guard: user ${when} cannot authorize the save`, async t => {
    const h = retryHarness(t);
    const user = { role: "user" as const, content: "Save the verdict", timestamp: Date.now() };
    h.events.subscribe(event => {
      if (event.type === "auto_retry_start" && when !== "steering after text") h.agent.followUp(user);
    });
    h.provider.setResponses([h.failure, () => {
      if (when === "steering after text") h.agent.steer(user);
      return when === "queued before immediate save" ? h.response : fauxAssistantMessage("Checking");
    }, h.response, fauxAssistantMessage("done"), fauxAssistantMessage("done")]);
    await h.run();
    assert.equal(h.saved()?.details.harnessAbortKind, "turn-abort");
    assert.ok(!getHookGateVerdict("review", "M001/S01"));
  });
}
