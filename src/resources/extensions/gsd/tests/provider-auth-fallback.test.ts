import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { autoSession } from "../auto-runtime-state.ts";
import { _resetPendingResolve, _setCurrentResolve } from "../auto/resolve.ts";
import { clearTemporaryModelBlocksForTest } from "../blocked-models.ts";
import { handleAgentEnd, resetTransientRetryState } from "../bootstrap/agent-end-recovery.ts";
import { dispatchHookUnit } from "../auto.ts";
import { closeDatabase, openDatabase } from "../gsd-db.ts";
import { listQueuedSidecarItems } from "../db/unit-dispatch-sidecars.ts";
import {
  checkPostUnitHooks,
  getActiveHook,
  reconcileRestoredHookDispatch,
  persistHookState,
  resetHookState,
  restoreHookState,
  triggerHookManually,
} from "../post-unit-hooks.ts";
import { selectAndApplyModel } from "../auto-model-selection.ts";
import { clearGSDPreferencesCache } from "../preferences.ts";

type TestModel = { provider: string; id: string; api?: string };
const model = (s: string): TestModel => {
  const i = s.indexOf("/");
  return { provider: s.slice(0, i), id: s.slice(i + 1), api: "openai-responses" };
};
const codex = model("openai-codex/gpt-6.2-sol");
const listed = model("openai/gpt-6.1-sol");

const start = model("claude-code/claude-opus-5-5");

const HOOK = [
  "post_unit_hooks:",
  "  - name: review",
  "    after: [plan-slice]",
  "    prompt: Review",
  "    artifact: REVIEW.md",
];
const chain = (primary: string, ...fallbacks: string[]) => [
  ...HOOK,
  "    model:",
  `      model: ${primary}`,
  ...(fallbacks.length ? ["      fallbacks:", ...fallbacks.map((f) => `        - ${f}`)] : []),
];
const execChain = (primary: string, ...fallbacks: string[]) => [
  "models:",
  "  execution:",
  `    model: ${primary}`,
  "    fallbacks:",
  ...fallbacks.map((f) => `      - ${f}`),
];

const cwd = process.cwd();

function harness(
  t: TestContext,
  prefs: string[],
  available: TestModel[],
  type = "hook/review",
  current = codex,
  startModel: TestModel | null = start,
) {
  const base = mkdtempSync(join(tmpdir(), "gsd-auth-fallback-"));
  t.after(() => {
    resetHookState();
    closeDatabase();
    _resetPendingResolve();
    autoSession.reset();
    clearTemporaryModelBlocksForTest();
    clearGSDPreferencesCache();
    process.chdir(cwd);
    rmSync(base, { recursive: true, force: true });
  });
  mkdirSync(join(base, ".gsd"), { recursive: true });
  writeFileSync(join(base, ".gsd", "PREFERENCES.md"), ["---", ...prefs, "---"].join("\n"));
  process.chdir(base);
  clearGSDPreferencesCache();
  resetTransientRetryState();
  autoSession.reset();
  autoSession.active = true;
  autoSession.basePath = base;
  autoSession.currentUnit = {
    type,
    id: type === "execute-task" ? "M001/S01/T01" : "M001/S01",
    startedAt: Date.now(),
  } as any;
  autoSession.autoModeStartModel = startModel as any;
  _setCurrentResolve(() => {});
  const notes: string[] = [];
  const set: string[] = [];
  let turns = 0;
  const registry = {
    getAvailable: () => available,
    getAll: () => available,
    isProviderRequestReady: (p: string) => available.some((x) => x.provider === p),
    getProviderAuthMode: () => "apiKey",
  };
  const ctx = {
    cwd: base,
    model: current,
    modelRegistry: registry,
    isIdle: () => true,
    abort() {},
    sessionManager: { getSessionId: () => "s", getSessionFile: () => undefined },
    ui: {
      notify: (x: string) => {
        notes.push(x);
      },
      setStatus() {},
      setWidget() {},
      setWorkingMessage() {},
    },
  } as any;
  const pi = {
    setModel: async (x: TestModel) => {
      set.push(`${x.provider}/${x.id}`);
      ctx.model = x;
      return true;
    },
    sendMessage: (_: unknown, o?: { triggerTurn?: boolean }) => {
      if (o?.triggerTurn) turns++;
    },
    getThinkingLevel: () => "medium",
    setThinkingLevel() {},
    getActiveTools: () => [],
    setActiveTools() {},
    emitBeforeModelSelect: async () => undefined,
    emitAdjustToolSet: async () => undefined,
    events: { emit() {} },
  } as any;
  const fail = async (errorMessage: string, extra: object = {}) => {
    await handleAgentEnd(
      pi,
      { messages: [{ role: "assistant", stopReason: "error", errorMessage }], ...extra } as any,
      ctx,
    );
    await new Promise((r) => setTimeout(r, 0));
  };
  const select = () =>
    selectAndApplyModel(
      ctx,
      pi,
      type,
      "M001/S01",
      base,
      undefined,
      false,
      startModel as any,
      undefined,
      true,
      null,
    );
  return { base, ctx, pi, notes, set, fail, select, turns: () => turns };
}

for (const text of [
  "429 rate limit exceeded",
  "Schema overload: consecutive tool validation failures exceeded cap",
  "No API key for provider: openai-codex",
  "400 invalid argument",
]) {
  test(`3230: exhausted hook chain never takes the start model: ${text}`, async (t) => {
    const h = harness(
      t,
      chain("openai-codex/gpt-6.2-sol", "openai/gpt-6.1-sol"),
      [listed, start],
      "hook/review",
      listed,
    );
    await h.fail(text);
    assert.deepEqual(h.set, []);
  });
}

test("3230 dispatch: blocked hook is queued again on /gsd auto", async (t) => {
  const h = harness(
    t,
    chain("openai-codex/gpt-6.2-sol", "openai/gpt-6.1-sol"),
    [start, model("openrouter/paid-model")],
    "hook/review",
    start,
  );
  openDatabase(join(h.base, ".gsd", "gsd.db"));
  assert.ok(checkPostUnitHooks("plan-slice", "M001/S01", h.base));
  persistHookState(h.base);
  await assert.rejects(h.select(), { name: "ModelPolicyDispatchBlockedError" });
  assert.deepEqual(h.set, []);

  // Resume follows the same restore and reconcile steps as /gsd auto.
  resetHookState();
  closeDatabase();
  openDatabase(join(h.base, ".gsd", "gsd.db"));
  restoreHookState(h.base);
  reconcileRestoredHookDispatch(h.base);
  assert.deepEqual(
    listQueuedSidecarItems().map((item) => [item.unitType, item.unitId]),
    [["hook/review", "M001/S01"]],
  );
});

test("repeat: same model id at two providers does not retry the failed one", async (t) => {
  const a = model("openai-codex/gpt-6.2-sol"),
    b = model("openai/gpt-6.2-sol"),
    c = model("google/gem");
  const h = harness(
    t,
    execChain("openai-codex/gpt-6.2-sol", "openai/gpt-6.2-sol", "google/gem"),
    [a, b, c],
    "execute-task",
    b,
    null,
  );
  await h.fail("400 invalid argument");
  assert.deepEqual(h.set, ["google/gem"]);
});

test("repeat: a chain that names one model twice ends", async (t) => {
  const h = harness(
    t,
    execChain("openai-codex/gpt-6.2-sol", "openai/gpt-6.1-sol", "openai-codex/gpt-6.2-sol"),
    [codex, start],
    "execute-task",
  );
  await h.fail("429 rate limit exceeded");
  assert.deepEqual(h.set, ["claude-code/claude-opus-5-5"]);
});

test("3230 dispatch: a blocked start model is not replaced by any paid model", async (t) => {
  const h = harness(
    t,
    chain("openai-codex/gpt-6.2-sol"),
    [start, model("openrouter/paid-model")],
    "hook/review",
    start,
  );
  const { blockModelUntil } = await import("../blocked-models.ts");
  openDatabase(join(h.base, ".gsd", "gsd.db"));
  blockModelUntil(h.base, start.provider, start.id, Date.now() + 60_000, "429");
  await assert.rejects(h.select(), { name: "ModelPolicyDispatchBlockedError" });
  assert.deepEqual(h.set, []);
});

test("3230 manual: /gsd run-hook does not run on the session model", async (t) => {
  const h = harness(t, chain("openai-codex/gpt-6.2-sol"), [start], "hook/review", start);
  autoSession.reset();
  openDatabase(join(h.base, ".gsd", "gsd.db"));

  assert.ok(triggerHookManually("review", "plan-slice", "M001/S01", h.base));
  persistHookState(h.base);
  const ctx = { ...h.ctx, newSession: async () => ({ cancelled: false }) };
  const ok = await dispatchHookUnit(ctx, h.pi, "review", "plan-slice", "M001/S01", "Review", undefined, h.base);
  assert.equal(ok, false);
  assert.equal(autoSession.paused, true);
  assert.equal(h.turns(), 0);
  restoreHookState(h.base);
  assert.equal(getActiveHook()?.hookName, "review", "saved hook state must survive the refusal");
});

test("3230: only hooks with an explicit model lose the session fallback", async (t) => {
  for (const [prefs, type, expected] of [
    [HOOK, "hook/review", [start]],
    [execChain("openai-codex/gpt-6.2-sol", "openai/gpt-6.1-sol"), "execute-task", [start]],
    [chain("openai-codex/gpt-6.2-sol"), "hook/review", []],
  ] as const) {
    const h = harness(t, prefs, [codex, start], type);
    await h.fail("429 rate limit exceeded");
    assert.deepEqual(
      h.set,
      expected.map((model) => model.provider + "/" + model.id),
    );
  }
});

test("a failed model switch skips to the next entry", async (t) => {
  const h = harness(t, chain("openai-codex/gpt-6.2-sol", "openai/gpt-6.1-sol", "google/gem"), [
    codex,
    listed,
    model("google/gem"),
    start,
  ]);
  const real = h.pi.setModel;
  h.pi.setModel = async (x: TestModel) => {
    if (x.provider === "openai") throw new Error("key store locked");
    return real(x);
  };
  await h.fail("400 invalid argument");
  assert.deepEqual(h.set, ["google/gem"]);
});
