import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ExtensionAPI } from "@gsd/pi-coding-agent";
import { autoSession } from "../auto-runtime-state.ts";
import { clearTemporaryModelBlocksForTest } from "../blocked-models.ts";
import { registerDbTools } from "../bootstrap/db-tools.ts";
import { registerExecTools } from "../bootstrap/exec-tools.ts";
import { registerHooks } from "../bootstrap/register-hooks.ts";
import { getHookGateVerdict } from "../db/hook-verdicts.ts";
import { closeDatabase, getAssessment, insertMilestone, insertSlice, openDatabase } from "../gsd-db.ts";
import type { ToolExecutionResult } from "../tools/workflow-tool-executors.ts";
import { readUnitHarnessAbort, recordUnitHarnessAbort } from "../unit-runtime.ts";

const primary = { provider: "first", id: "primary" };
const fallback = { provider: "second", id: "backup" };
const slice = { milestoneId: "M001", sliceId: "S01" };
const assessment = ".gsd/phases/01-m001/01-01-ASSESSMENT.md";

async function rateLimitedUnit(t: TestContext, { available = true, type = "run-uat" } = {}) {
  const previous = process.cwd();
  const base = mkdtempSync(join(tmpdir(), "gsd-fallback-abort-"));
  t.after(() => {
    autoSession.reset();
    clearTemporaryModelBlocksForTest();
    closeDatabase();
    process.chdir(previous);
    rmSync(base, { recursive: true, force: true });
  });
  process.chdir(base);
  mkdirSync(".gsd");
  writeFileSync(".gsd/PREFERENCES.md", [
    "---", "models:", "  uat:", "    model: first/primary", "    fallbacks:", "      - second/backup",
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
  if (type === "hook/review") autoSession.autoModeStartModel = fallback;
  const ctx = {
    cwd: base, model: primary,
    modelRegistry: { getAvailable: () => available ? [primary, fallback] : [primary] },
    ui: { notify() {}, setStatus() {}, setWidget() {}, setWorkingMessage() {} },
  };
  type Handler = (event: unknown, context: typeof ctx) => unknown;
  type Execute = (id: string, params: unknown, signal: undefined, update: undefined, context: typeof ctx) => Promise<ToolExecutionResult>;
  const handlers = new Map<string, Handler[]>();
  const tools = new Map<string, Execute>();
  const continuations: unknown[] = [];
  const pi = {
    on(name: string, handler: Handler) {
      handlers.set(name, [...(handlers.get(name) ?? []), handler]);
    },
    registerTool(tool: { name: string; execute: Execute }) { tools.set(tool.name, tool.execute); },
    async setModel(model: typeof primary) { ctx.model = model; return true; },
    sendMessage(_message: unknown, options: unknown) { continuations.push(options); },
  } as unknown as ExtensionAPI;
  registerHooks(pi, []);
  registerDbTools(pi);
  registerExecTools(pi);
  async function emit(name: string, event: unknown) {
    for (const handler of handlers.get(name) ?? []) await handler(event, ctx);
  }
  const abort = () => readUnitHarnessAbort(base, unit.type, unit.id, unit.startedAt);
  const execute = (name: string, id: string, input: unknown) => tools.get(name)!(id, input, undefined, undefined, ctx);
  const save = (ref: string) => execute("gsd_uat_result_save", ref, {
    ...slice, uatType: "runtime-executable", verdict: "PASS",
    checks: [{ id: "UAT-01", description: "Runtime check", mode: "runtime", result: "PASS",
      evidence: [{ kind: "gsd_uat_exec", ref }] }],
    presentation: {
      surface: "mcp",
      presentedTools: ["gsd_uat_exec", "gsd_uat_result_save", "gsd_resume", "gsd_milestone_status", "gsd_journal_query"],
      blockedTools: ["gsd_exec", "gsd_summary_save", "gsd_save_gate_result"].map(name => ({ name, reason: "forbidden during run-uat" })),
    },
  });
  await emit("agent_end", { abortOrigin: "error", messages: [
    { role: "assistant", stopReason: "error", errorMessage: "429 rate limit exceeded" },
  ] });
  await new Promise(resolve => setTimeout(resolve, 0));
  assert.deepEqual(ctx.model, available ? fallback : primary);
  assert.deepEqual(continuations, available ? [{ triggerTurn: true }] : []);
  assert.equal(abort()?.kind, "turn-abort");
  if (type === "run-uat") {
    assert.equal((await save("incomplete")).details.harnessAbortKind, "turn-abort");
    assert.ok(!getAssessment(assessment));
  }
  async function request(name: string, input: unknown) {
    const call = { type: "toolCall", id: "check", name, arguments: input };
    await emit("message_end", { message: {
      role: "assistant", provider: ctx.model.provider, model: ctx.model.id, stopReason: "toolUse", content: [call],
    } });
    return execute(name, call.id, input);
  }
  async function check() {
    const input = { ...slice, checkId: "UAT-01", intent: "runtime", runtime: "node", script: "console.log(42)" };
    const result = await request("gsd_uat_exec", input);
    assert.equal(result.details.exit_code, 0, JSON.stringify(result));
    await emit("tool_result", { toolName: "gsd_uat_exec", toolCallId: "check", input, ...result });
    assert.equal(typeof result.details.id, "string");
    return String(result.details.id);
  }
  return { emit, save, abort, request, check, base, unit };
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
