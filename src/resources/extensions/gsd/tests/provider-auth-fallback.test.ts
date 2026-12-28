import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Agent } from "@gsd/pi-agent-core";
import { createFauxCore, fauxAssistantMessage, fauxToolCall } from "@gsd/pi-ai";
import { AuthStorage } from "@gsd/pi-coding-agent/core/auth-storage.js";
import { ModelRegistry } from "@gsd/pi-coding-agent/core/model-registry.js";
import { Type } from "typebox";
import { isAuthRejection } from "../error-classifier.ts";
import { autoSession } from "../auto-runtime-state.ts";
import { _resetPendingResolve, _setCurrentResolve } from "../auto/resolve.ts";
import { blockModelUntil, clearTemporaryModelBlocksForTest, isModelBlocked, isModelTemporarilyUnavailable } from "../blocked-models.ts";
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
  openDatabase(join(h.base, ".gsd", "gsd.db"));
  blockModelUntil(h.base, start.provider, start.id, Date.now() + 60_000, "429");
  await assert.rejects(h.select(), { name: "ModelPolicyDispatchBlockedError" });
  assert.deepEqual(h.set, []);
});

test("3230 manual: /gsd run-hook does not run on the session model", async (t) => {
  const h = harness(t, chain("openai-codex/gpt-6.2-sol"), [start, model("openrouter/openai-codex/gpt-6.2-sol")], "hook/review", start);
  autoSession.reset();
  openDatabase(join(h.base, ".gsd", "gsd.db"));

  assert.ok(triggerHookManually("review", "plan-slice", "M001/S01", h.base));
  persistHookState(h.base);
  const ctx = { ...h.ctx, newSession: async () => ({ cancelled: false }) };
  const ok = await dispatchHookUnit(ctx, h.pi, "review", "plan-slice", "M001/S01", "Review", undefined, h.base);
  assert.equal(ok, false);
  assert.equal(autoSession.paused, true);
  assert.match(h.notes.join("\n"), /Hook review not started.*openrouter\/openai-codex\/gpt-6\.2-sol/);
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

const expired = "Your authentication token has expired. Please try refreshing it.";
const primary = "openai-codex/gpt-6.2-sol";
const alternative = "openai/gpt-6.1-sol";

async function failedRegistryRenewal(t: TestContext, respond = async () => new Response("invalid_grant", { status: 400 })) {
  const storage = AuthStorage.inMemory({
    [codex.provider]: [
      { type: "api_key", key: ["unused", "key"].join("-") },
      { type: "oauth", access: ["old", "access"].join("-"), refresh: ["old", "refresh"].join("-"), expires: 0 },
    ],
  });
  const refresh = t.mock.method(globalThis, "fetch", respond);
  const registry = await ModelRegistry.inMemory(storage);
  const current = registry.getAll().find(m => m.provider === codex.provider);
  assert.ok(current);
  const auth = await registry.getApiKeyAndHeaders(current);
  assert.equal(refresh.mock.callCount(), 1);
  assert.equal(auth.ok, false, "a saved key must not replace the failed sign-in");
  return { auth, current };
}

for (const type of ["hook/review", "execute-task"]) {
  for (const hasAlternative of [false, true]) {
    test(`3229: ${type} handles a failed registry renewal ${hasAlternative ? "with" : "without"} a listed alternative`, async (t) => {
      const { auth, current } = await failedRegistryRenewal(t);
      const route = `${current.provider}/${current.id}`;
      const prefs = type === "execute-task" ? execChain : chain;
      const config = hasAlternative ? prefs(route, alternative)
        : type === "execute-task" ? ["models:", `  execution: ${route}`] : chain(route);
      const h = harness(t, config, [current, listed, start], type, current);
      await h.fail(auth.error, {
        messages: [{ role: "assistant", stopReason: "error", provider: current.provider, errorMessage: auth.error }],
      });
      assert.deepEqual(h.set, hasAlternative ? [alternative] : []);
      assert.equal(h.turns(), hasAlternative ? 1 : 0);
      assert.equal(autoSession.paused, !hasAlternative);
      assert.equal(isAuthRejection(auth.error, undefined, current.provider), true);
      assert.equal(isAuthRejection(auth.error, undefined, listed.provider), false);
      assert.equal(isAuthRejection(auth.error + " More text", undefined, current.provider), false);
    });
  }
}

for (const reason of ["service unavailable", "offline"]) {
  test(`3229: the switch notice reports a failed renewal when ${reason}`, async (t) => {
    const { auth } = await failedRegistryRenewal(t, async () => {
      if (reason === "offline") throw new TypeError("fetch failed");
      return new Response(null, { status: 503 });
    });
    const h = harness(t, chain(primary, alternative), [codex, listed, start]);
    await h.fail(auth.error);
    assert.deepEqual(h.set, [alternative]);
    assert.equal(h.turns(), 1);
    assert.ok(h.notes.some(note => note.includes("openai-codex could not renew the sign-in")));
    assert.ok(h.notes.every(note => !note.includes("refused the sign-in")));
  });
}

test("3229: a renewal pause displays a short, clean provider name and keeps the login advice", async (t) => {
  const { auth } = await failedRegistryRenewal(t);
  const provider = "ab\u202ecd\u001b\n" + "x".repeat(74) + "🐋tail";
  const error = auth.error.replace(codex.provider, provider);
  const h = harness(t, [], [codex, listed, start], "execute-task");
  await h.fail(error, {
    messages: [{ role: "assistant", stopReason: "error", provider, errorMessage: error }],
  });
  assert.equal(autoSession.paused, true);
  assert.deepEqual(h.set, []);
  const name = "abcd " + "x".repeat(74);
  assert.ok(h.notes.includes(`Auto-mode paused due to provider error: Sign-in for ${name} could not be renewed. Run /login.`));
  assert.doesNotMatch(h.notes.join(""), /[\p{Bidi_Control}\p{Cs}\u001b]/u);
});

test("3229: the switch notice drops direction controls and keeps emoji pairs intact in both labels", async (t) => {
  const provider = "a".repeat(79) + "🐋tail";
  const route = "openai/\u2066" + "b".repeat(152) + "🐋tail";
  const h = harness(t, chain(primary, route), [codex, model(route), start]);
  await h.fail(expired, {
    messages: [{ role: "assistant", stopReason: "error", provider, errorMessage: expired }],
  });
  assert.deepEqual(h.set, [route]);
  const notice = h.notes.find(note => note.includes("refused the sign-in"));
  assert.ok(notice);
  assert.doesNotMatch(notice, /[\p{Bidi_Control}\p{Cs}]/u);
  assert.ok(notice.includes("a".repeat(79)) && notice.includes("openai/" + "b".repeat(152)));
  assert.ok(!notice.includes("tail"));
});

test("3229: the switch notice removes controls and limits the displayed provider name", async (t) => {
  const h = harness(t, chain(primary, alternative), [codex, listed, start]);
  const provider = "test\u001b\nprovider" + "x".repeat(200);
  await h.fail(expired, {
    messages: [{ role: "assistant", stopReason: "error", provider, errorMessage: expired }],
  });
  const name = ("test provider" + "x".repeat(200)).slice(0, 80);
  assert.ok(h.notes.includes(`${name} refused the sign-in. Switched to your listed fallback ${alternative}. Run /login to repair ${name}.`));
});

for (const type of ["hook/review", "execute-task"]) {
  test(`3229: ${type} handles a first refusal from a provider other than the current one`, async (t) => {
    const prefs = type === "execute-task" ? execChain : chain;
    const router = model("router/auto");
    const h = harness(t, prefs("router/auto", alternative), [router, listed, start], type, router);
    const event = { messages: [{ role: "assistant", stopReason: "error", provider: codex.provider, errorMessage: expired }] };
    await h.fail(expired, event);
    assert.deepEqual(h.set, [alternative]);
    assert.equal(h.turns(), 1);
    assert.ok(h.notes.some(note =>
      note.includes("openai-codex refused the sign-in") && note.includes("/login to repair openai-codex")
    ));

    await h.fail(expired, event);
    assert.deepEqual(h.set, [alternative]);
    assert.equal(h.turns(), 1);
    assert.equal(autoSession.active, true);
    assert.equal(h.notes.filter(note => note.includes("refused the sign-in")).length, 1);
  });

  test(`3229: ${type} handles a new refusal after the user switches back to the first provider`, async (t) => {
    const prefs = type === "execute-task" ? execChain : chain;
    const h = harness(t, prefs(primary, alternative), [codex, listed], type);
    const event = {
      messages: [{ role: "assistant", stopReason: "error", provider: " OpenAI-Codex ", errorMessage: expired }],
    };
    await h.fail(expired);
    await h.fail(expired, event); // Late copy while the alternative is current.
    assert.deepEqual(h.set, [alternative]);
    assert.equal(h.turns(), 1);
    assert.equal(autoSession.active, true);

    h.ctx.model = { ...codex, provider: " openai-codex " };
    await h.fail(expired, event);
    assert.deepEqual(h.set, [alternative, alternative]);
    assert.equal(h.turns(), 2);
    assert.equal(h.notes.filter(note => note.includes("refused the sign-in")).length, 2);
    assert.equal(autoSession.active, true);
  });

  test(`3229: ${type} continues on a listed provider after a sign-in expires`, async (t) => {
    const prefs = type === "execute-task" ? execChain(primary, alternative) : chain(primary, alternative);
    const h = harness(t, prefs, [codex, listed, start], type);
    await h.fail(expired);
    assert.deepEqual(h.set, [alternative]);
    assert.equal(h.turns(), 1);
    assert.equal(autoSession.active, true);
    assert.ok(h.notes.some((note) => note.includes(alternative) && note.includes("/login")));
  });
}

test("3229: a provider that refused sign-in is skipped for the rest of this run", async (t) => {
  const other = model("openai/gpt-5.6-sol");
  const h = harness(
    t,
    execChain(primary, alternative, "openai/gpt-5.6-sol"),
    [codex, listed, other, start],
    "execute-task",
  );
  await h.fail(expired);
  await h.fail("401 Unauthorized");
  assert.deepEqual(h.set, [alternative]);
  assert.equal(autoSession.paused, true);
  assert.equal(h.turns(), 1);
});

test("3229: a new run may use a repaired provider", async (t) => {
  const h = harness(t, execChain(alternative, primary), [codex, listed], "execute-task");
  await h.fail(expired);
  assert.deepEqual(h.set, [alternative]);
  assert.ok(autoSession.currentUnit);
  autoSession.currentUnit = { ...autoSession.currentUnit, startedAt: autoSession.currentUnit.startedAt + 1 };
  await h.fail(expired);
  assert.deepEqual(h.set, [alternative, primary]);
});

test("3229: a refusal requires an explicit list and never borrows the start model", async (t) => {
  for (const [prefs, expected] of [
    [[], []],
    [["models:", "  execution: " + primary], []],
    [execChain(primary, alternative), [alternative]],
  ]) {
    const h = harness(t, prefs, [codex, listed, start], "execute-task");
    await h.fail(expired);
    assert.deepEqual(h.set, expected);
    assert.equal(autoSession.paused, !expected.length);
  }
});

test("3229: skip a substitute route and an ambiguous bare id, then accept a unique bare id", async (t) => {
  const h = harness(t, chain(primary, alternative, "shared", "unique"), [
    codex,
    model("openrouter/" + alternative),
    model("a/shared"),
    model("b/shared"),
    model("google/unique"),
    start,
  ]);
  await h.fail(expired);
  assert.deepEqual(h.set, ["google/unique"]);
});

test("3229: a refused sign-in skips an entry that throws while switching", async (t) => {
  const h = harness(t, chain(primary, alternative, "google/gem"), [codex, listed, model("google/gem"), start]);
  const real = h.pi.setModel;
  h.pi.setModel = async (x: TestModel) => {
    if (x.provider === "openai") throw new Error("key store locked");
    return real(x);
  };
  await h.fail(expired);
  assert.deepEqual(h.set, ["google/gem"]);
});

test("3229: generic account errors and unknown errors do not trigger sign-in recovery", async (t) => {
  for (const message of [
    "billing error: account suspended",
    "quota exceeded",
    "provider exploded in a new way",
    "403 Unauthorized",
    "401 Unauthorized",
  ]) {
    const h = harness(t, chain(primary, alternative), [codex, listed, start]);
    await h.fail(message);
    assert.deepEqual(h.set, message.startsWith("401") ? [alternative] : [], message);
    assert.equal(autoSession.paused, !message.startsWith("401"), message);
  }
});

test("3229: core retry and assistant prose do not trigger a second turn, an adapter error does", async (t) => {
  const prefs = chain(primary, alternative);
  const retry = harness(t, prefs, [codex, listed, start]);
  await retry.fail(expired, { willRetry: true });
  assert.deepEqual(retry.set, []);
  assert.equal(retry.turns(), 0);
  for (const prefix of ["", "Provider error: "]) {
    const h = harness(t, prefs, [codex, listed, start]);
    await h.fail("", {
      messages: [{ role: "assistant", stopReason: "error", content: [{ type: "text", text: prefix + expired }] }],
    });
    assert.deepEqual(h.set, prefix ? [alternative] : []);
    assert.equal(autoSession.paused, !prefix);
  }
});

test("3229: distinguish refused sign-ins from other errors", () => {
  for (const message of [
    expired,
    "401 Unauthorized",
    "401 Incorrect API key provided",
    "Token refresh failed: 401",
    "authentication_error: invalid x-api-key",
    "OAuth token has expired",
    "Invalid access token",
    "Expired token",
    "Token has expired",
    "invalid API key",
  ]) {
    assert.equal(isAuthRejection(message), true, message);
  }
  for (const message of [
    "403 Forbidden",
    "403 authentication_error",
    "401 account suspended",
    "401 billing error",
    "401 quota exceeded",
    "429 unauthorized rate limit",
    "author field is invalid",
    "assertion failed at line 401",
    "You have hit your ChatGPT usage limit (plus plan)",
    "503 Service Unavailable",
    'workflow tool surface not ready (terminal) status is "needs-auth": 401 Unauthorized',
    "authentication is working",
    "authentication token count exceeded",
  ]) {
    assert.equal(isAuthRejection(message), false, message);
  }
});

for (const laterError of ["429 rate limit exceeded", "400 invalid argument"]) {
  test(`3229: ${laterError} after a refusal cannot add the session model`, async (t) => {
    const h = harness(t, execChain(primary, alternative), [codex, listed, start], "execute-task");
    await h.fail(expired);
    await h.fail(laterError);
    assert.deepEqual(h.set, [alternative]);
    assert.equal(h.turns(), 1);
  });

  for (const type of ["hook/review", "execute-task"]) {
    test(`3229: ${type} keeps the written route on ${laterError} after a refusal`, async (t) => {
      const prefs = type === "execute-task" ? execChain : chain;
      const h = harness(t, prefs(primary, "google/gem", alternative), [
        codex, model("google/gem"), model("openrouter/" + alternative), start,
      ], type);
      await h.fail(expired);
      await h.fail(laterError);
      assert.deepEqual(h.set, ["google/gem"]);
      assert.equal(h.turns(), 1);
    });
  }
}

test("3229: profile defaults cannot hide the written list after a refusal", async (t) => {
  // The budget profile supplies execution_simple, which normally outranks execution.
  const prefs = ["token_profile: budget", ...execChain(primary, alternative, "google/gem")];
  const h = harness(t, prefs, [codex, listed, model("google/gem"), start], "execute-task-simple");
  await h.fail(expired);
  assert.deepEqual(h.set, [alternative]);
  await h.fail("400 invalid argument");
  assert.deepEqual(h.set, [alternative, "google/gem"]);
});

for (const message of [
  "401 Your OpenAI account has been deactivated",
  "401 This organization has been disabled",
  "401 Your credit balance is too low",
  "401 Payment required",
]) {
  test(`3229: pause on ${message}`, async (t) => {
    const h = harness(t, chain(primary, alternative), [codex, listed, start]);
    await h.fail(message);
    assert.deepEqual(h.set, []);
    assert.equal(h.turns(), 0);
    assert.equal(autoSession.paused, true);
  });
}

test("3229: a late refusal from the previous provider cannot reject the new provider", async (t) => {
  const h = harness(t, chain(primary, alternative, "google/gem"), [codex, listed, model("google/gem")]);
  const event = { messages: [{ role: "assistant", stopReason: "error", provider: codex.provider, errorMessage: expired }] };
  await h.fail(expired, event);
  await h.fail(expired, event);
  assert.deepEqual(h.set, [alternative]);
  assert.equal(h.turns(), 1);
  assert.equal(autoSession.active, true);
  assert.equal(h.notes.filter(note => note.includes("refused the sign-in")).length, 1);
});

for (const type of ["hook/review", "execute-task"]) {
  test(`repeat: ${type} visits each entry once across repeated 400 errors`, async (t) => {
    const prefs = type === "execute-task" ? execChain : chain;
    const h = harness(t, prefs(primary, alternative, primary), [codex, listed, start], type);
    for (let i = 0; i < 6 && autoSession.active; i++) await h.fail("400 invalid argument");
    assert.deepEqual(h.set, [alternative, primary]);
    assert.equal(h.turns(), 2);
    assert.equal(autoSession.paused, true);
  });
}

test("repeat: recovery reaches entries after the second occurrence before pausing", async (t) => {
  const h = harness(t, chain(primary, alternative, primary, "google/gem"), [codex, listed, model("google/gem")]);
  for (let i = 0; i < 6 && autoSession.active; i++) await h.fail("400 invalid argument");
  assert.deepEqual(h.set, [alternative, primary, "google/gem"]);
  assert.equal(autoSession.paused, true);
});

test("repeat: bare and qualified names for one model cannot restart the list", async (t) => {
  const h = harness(t, chain(primary, alternative, codex.id), [codex, listed]);
  for (let i = 0; i < 6 && autoSession.active; i++) await h.fail("400 invalid argument");
  assert.deepEqual(h.set, [alternative, primary]);
  assert.equal(autoSession.paused, true);
});

test("an unavailable tier pin warns about the gateway and falls back to the configured ceiling", async (t) => {
  const ceiling = model("anthropic/claude-opus-4-6");
  const h = harness(t, [
    "token_profile: burn-max",
    "dynamic_routing:",
    "  enabled: true",
    "  tier_models:",
    "    light: openai/gpt-4o-mini",
    "    standard: openai/gpt-4o-mini",
    "    heavy: anthropic/claude-opus-4-6",
  ], [model("openrouter/openai/gpt-4o-mini"), ceiling], "execute-task", ceiling, ceiling);
  openDatabase(join(h.base, ".gsd", "gsd.db"));

  const result = await h.select();
  assert.equal(result.appliedModel?.provider, "anthropic");
  assert.match(h.notes.join("\n"), /openrouter\/openai\/gpt-4o-mini/);
});

test("a named heavy tier ceiling uses the registry spelling on its own provider", async (t) => {
  const ceiling = model("anthropic/claude-opus-4-6");
  const h = harness(t, [
    "token_profile: burn-max",
    "dynamic_routing:",
    "  enabled: true",
    "  tier_models:",
    "    heavy: anthropic/claude-opus-4.6",
  ], [model("openrouter/anthropic/claude-opus-4.6"), ceiling, start], "plan-milestone", start, start);
  openDatabase(join(h.base, ".gsd", "gsd.db"));
  const result = await h.select();
  assert.equal(result.appliedModel?.provider, "anthropic");
  assert.equal(result.appliedModel?.id, ceiling.id);
});

const session = `${start.provider}/${start.id}`;
const rejected = "400 invalid argument";
const overloaded = "503 Service Unavailable";

function taskFallback(t: TestContext, current = codex) {
  return harness(t, execChain(primary, alternative), [codex, listed, start], "execute-task", current);
}

for (const error of [
  rejected,
  "No API key for provider: openai-codex",
  "Schema overload: consecutive tool validation failures exceeded cap",
  "Model not supported on your plan",
]) {
  test(`3471: pause after the list and session model reject the request: ${error}`, async (t) => {
    const h = taskFallback(t);
    for (let i = 0; i < 3; i++) await h.fail(error);
    assert.deepEqual(h.set, [alternative, session]);
    assert.equal(h.turns(), 2);
    assert.equal(autoSession.paused, true);
    assert.ok(h.notes.some(note => note.includes(error)));
  });

  test(`3471: after a user switch, remember the model that sent the request: ${error}`, async (t) => {
    const h = taskFallback(t);
    h.ctx.model = listed;
    await h.fail(error, { messages: [{
      role: "assistant", stopReason: "error", errorMessage: error, provider: codex.provider, model: codex.id,
    }] });
    assert.deepEqual(h.set, [alternative]);
    assert.equal(isModelBlocked(h.base, listed.provider, listed.id), false);
    assert.equal(isModelBlocked(h.base, codex.provider, codex.id), error === "Model not supported on your plan");
    await h.fail(rejected);
    await h.fail(rejected);
    assert.deepEqual(h.set, [alternative, session]);
    assert.equal(autoSession.paused, true);
  });
}

test("3471: a session model that failed first is skipped after the list", async (t) => {
  const h = taskFallback(t, start);
  for (let i = 0; i < 3; i++) await h.fail(rejected);
  assert.deepEqual(h.set, [primary, alternative]);
  assert.equal(autoSession.paused, true);
});

test("3471: failed tools, prose and a previous turn's work do not reopen the list", async (t) => {
  const h = taskFallback(t);
  await h.fail(rejected);
  const error = { role: "assistant", stopReason: "error", errorMessage: rejected };
  await h.fail(rejected, { abortOrigin: "programmatic", messages: [{ role: "toolResult", isError: false }, error] });
  await h.fail(rejected, { messages: [
    { role: "toolResult", isError: true },
    { role: "assistant", content: [{ type: "text", text: "Trying again." }] },
    error,
  ] });
  await h.fail(rejected);
  assert.deepEqual(h.set, [alternative, session]);
  assert.equal(autoSession.paused, true);
});

for (const willRetry of [false, true]) {
  test(`3471: a successful tool lets the primary try again (core retry: ${willRetry})`, async (t) => {
    const h = taskFallback(t);
    await h.fail(rejected);
    const errorMessage = willRetry ? overloaded : rejected;
    await h.fail(errorMessage, { willRetry, messages: [
      { role: "toolResult", isError: false },
      { role: "assistant", stopReason: "error", errorMessage },
    ] });
    if (willRetry) await h.fail(rejected);
    await h.fail(rejected);
    assert.deepEqual(h.set, [alternative, session, primary]);
    await h.fail(rejected);
    assert.deepEqual(h.set, [alternative, session, primary]);
    assert.equal(autoSession.paused, true);
  });
}

for (const failure of ["schema overload", "400"] as const) {
  test(`3471: a good read before every ${failure} can reopen the list only once`, async (t) => {
    const h = taskFallback(t);
    let requests = 0;
    let reads = 0;
    for (let run = 0; run < 5 && autoSession.active; run++) {
      const provider = createFauxCore({ provider: h.ctx.model.provider, models: [h.ctx.model] });
      const read = (args: { path?: string }) => fauxAssistantMessage(fauxToolCall("read", args), { stopReason: "toolUse" });
      const failures = failure === "400"
        ? [fauxAssistantMessage("", { stopReason: "error", errorMessage: rejected })]
        : [read({}), read({}), read({})];
      provider.setResponses([read({ path: "file" }), ...failures]);
      const agent = new Agent({
        streamFn: provider.streamSimple,
        initialState: {
          model: provider.getModel(),
          tools: [{
            name: "read", label: "read", description: "Read a file",
            parameters: Type.Object({ path: Type.String() }),
            async execute() {
              reads++;
              return { content: [{ type: "text", text: "contents" }], details: {} };
            },
          }],
        },
      });
      agent.subscribe(event => {
        if (event.type === "agent_end") return handleAgentEnd(h.pi, event, h.ctx);
      });
      await agent.prompt("Continue");
      await new Promise(resolve => setTimeout(resolve, 0));
      requests += provider.state.callCount;
    }
    assert.equal(autoSession.paused, true);
    assert.deepEqual(h.set, [alternative, session, primary]);
    assert.equal(h.turns(), 3);
    assert.ok(h.notes.some(note => note.includes(failure === "400" ? rejected : "Schema overload")));
    assert.equal(reads, 4);
    assert.equal(requests, failure === "400" ? 8 : 16);
  });
}

test("3471: a new run of the same task starts with an empty rejection list", async (t) => {
  const h = taskFallback(t);
  await h.fail(rejected);
  await h.fail(rejected);
  assert.ok(autoSession.currentUnit);
  autoSession.currentUnit = { ...autoSession.currentUnit };
  await h.fail(rejected);
  assert.deepEqual(h.set, [alternative, session, primary]);
});

test("3471: overload waits when the session and primary models already rejected the request", async (t) => {
  const h = taskFallback(t, start);
  await h.fail(rejected);
  await h.fail(rejected);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await handleAgentEnd(h.pi, {
    willRetry: false,
    messages: [{ role: "assistant", stopReason: "error", errorMessage: overloaded }],
  }, h.ctx);
  assert.deepEqual(h.set, [primary, alternative]);
  assert.equal(autoSession.paused, true);
  assert.ok(h.notes.some(note => note.includes("Auto-resuming")));
});

test("3471: rate limits still hand the cooldown to the auto loop", async (t) => {
  const h = taskFallback(t);
  let delay: number | undefined;
  _setCurrentResolve(result => { delay = result.errorContext?.retryAfterMs; });
  for (let i = 0; i < 3; i++) await h.fail("429 rate limit exceeded");
  assert.deepEqual(h.set, [alternative, session]);
  assert.ok(delay && delay > 0);
  assert.equal(autoSession.paused, false);
});

for (const [errorMessage, attempts] of [[overloaded, 1], ["network error", 3]] as const) {
  test(`3471: ${errorMessage} keeps its retry and switch order`, async (t) => {
    const h = taskFallback(t);
    t.mock.timers.enable({ apis: ["setTimeout"] });
    for (let i = 1; i <= 3 * attempts; i++) {
      await handleAgentEnd(h.pi, {
        willRetry: false,
        messages: [{ role: "assistant", stopReason: "error", errorMessage, retryAfterMs: 100 }],
      }, h.ctx);
      t.mock.timers.tick(200);
      assert.equal(h.set.length, Math.floor(i / attempts));
      assert.equal(h.turns(), i);
    }
    assert.deepEqual(h.set, [alternative, session, primary]);
  });
}

test("3471: rejection is specific to both the provider and model id", async (t) => {
  const sameId = "openai/gpt-6.2-sol";
  const h = harness(t, execChain(primary, sameId, alternative), [codex, model(sameId), listed, start], "execute-task");
  for (let i = 0; i < 4; i++) await h.fail(rejected);
  assert.deepEqual(h.set, [sameId, alternative, session]);
  assert.equal(autoSession.paused, true);
});

test("3470/3471: repeated rejections pause without substituting a gateway or retrying the session model", async (t) => {
  const missing = "openai-codex/missing";
  const backup = "openai-codex/backup";
  const h = harness(t, execChain(primary, missing, backup), [
    codex, model("openrouter/" + missing), model(backup),
  ], "execute-task", codex, codex);

  await h.fail("400 invalid argument");
  assert.deepEqual(h.set, [backup]);
  await h.fail("400 invalid argument");
  assert.deepEqual(h.set, [backup]);
  assert.equal(h.turns(), 1);
  assert.equal(autoSession.paused, true);
});

const quota = 'OpenAI API error (429): {"code":"insufficient_quota"}';
const sibling = "openai/other";

test("billing waits for the final session retry before switching", async t => {
  const h = taskFallback(t);
  const retries: TestModel[] = [];
  const failure = { role: "assistant", stopReason: "error", errorMessage: quota, provider: codex.provider, model: codex.id };
  for (let i = 0; i < 3; i++) {
    await handleAgentEnd(h.pi, { willRetry: true, abortOrigin: "error", messages: [failure] },
      h.ctx, undefined, model => retries.push(model));
    assert.deepEqual(h.set, []);
    assert.equal(autoSession.paused, false);
    assert.equal(h.turns(), 0);
  }
  assert.deepEqual(retries, Array(3).fill({ provider: codex.provider, id: codex.id }));
  await h.fail(quota, { willRetry: false, messages: [failure] });
  assert.deepEqual(h.set, [alternative]);
  assert.equal(h.turns(), 1);
});

test("billing without a fallback waits for retries and only tracks the current model", async t => {
  const h = harness(t, chain(primary), [codex, start]);
  const failure = { role: "assistant", stopReason: "error", errorMessage: quota, provider: codex.provider };
  for (const id of [listed.id, undefined]) {
    await handleAgentEnd(h.pi, { willRetry: true, messages: [{ ...failure, model: id }] },
      h.ctx, undefined, () => assert.fail("retry model did not match"));
    assert.equal(autoSession.paused, false);
  }
  await h.fail(quota, { willRetry: false });
  assert.equal(autoSession.paused, true);
  assert.equal(h.turns(), 0);
});

test("a server error on the fallback waits instead of returning to an exhausted provider", async t => {
  const h = harness(t, execChain(alternative, sibling, primary), [listed, model(sibling), codex, start], "execute-task", listed);
  await h.fail(quota);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  await handleAgentEnd(h.pi, {
    willRetry: false,
    messages: [{ role: "assistant", stopReason: "error", errorMessage: overloaded }],
  }, h.ctx);
  assert.deepEqual(h.set, [primary]);
  assert.equal(autoSession.paused, true);
  assert.ok(h.notes.some(note => note.includes("Auto-resuming")));
});

test("billing outside the list starts at its first model and never revisits a pair", async t => {
  const h = harness(t, execChain(primary, sibling, sibling), [codex, model(sibling), listed, start], "execute-task", listed);
  await h.fail(quota);
  assert.deepEqual(h.set, [primary]);
  await h.fail(quota);
  assert.deepEqual(h.set, [primary, sibling]);
  await h.fail(quota);
  assert.equal(h.turns(), 2);
  assert.equal(autoSession.paused, true);
});

test("a late billing error cannot displace a healthy fallback at the same provider", async t => {
  const h = harness(t, execChain(alternative, sibling, "openai/last"),
    [listed, model(sibling), model("openai/last")], "execute-task", listed);
  const failure = { role: "assistant", stopReason: "error", errorMessage: quota, provider: listed.provider, model: listed.id };
  await h.fail(quota, { messages: [failure] });
  assert.deepEqual(h.set, [sibling]);
  await h.fail(quota, { messages: [failure] });
  assert.deepEqual(h.set, [sibling]);
  assert.equal(h.turns(), 1);
  assert.equal(autoSession.paused, false);
  await h.fail(quota);
  assert.deepEqual(h.set, [sibling, "openai/last"]);
});

test("billing prefers another listed provider and announces the selected model", async t => {
  const h = harness(t, execChain(alternative, sibling, primary), [listed, model(sibling), codex, start], "execute-task", listed);
  await h.fail(quota, { willRetry: false });
  assert.equal(isModelTemporarilyUnavailable(h.base, listed.provider, listed.id), false);
  assert.deepEqual(h.set, [primary]);
  assert.equal(h.turns(), 1);
  assert.equal(autoSession.paused, false);
  assert.ok(h.notes.some(note => note.includes(primary) && note.includes(listed.provider + " ") && !note.includes("/login")));
});

test("billing can switch to another listed model at the same provider for a hook", async t => {
  const h = harness(t, chain(alternative, sibling), [listed, model(sibling), start], "hook/review", listed);
  await h.fail("Error Code api_key_spend_limit_exceeded: Rate limit exceeded");
  assert.deepEqual(h.set, [sibling]);
  assert.equal(h.turns(), 1);
  assert.equal(autoSession.paused, false);
});

test("billing tries each route once across two empty accounts and a repeated list", async t => {
  const h = harness(t, execChain(primary, alternative, primary, listed.id, "third/last"),
    [codex, listed, model("third/last"), start], "execute-task");
  await h.fail(quota);
  await h.fail('429: {"type":"credit_balance_exhausted"}');
  assert.deepEqual(h.set, [alternative, "third/last"]);
  assert.equal(h.turns(), 2);
  assert.equal(autoSession.paused, false);
  await h.fail('429: {"code":"project_spend_limit_exceeded"}');
  assert.deepEqual(h.set, [alternative, "third/last"]);
  assert.equal(autoSession.paused, true);
  assert.ok(h.notes.some(note => note.includes("project_spend_limit_exceeded")));
});

test("billing keeps a deferred same-provider fallback available after a second billing error", async t => {
  const h = harness(t, execChain(alternative, sibling, primary), [listed, model(sibling), codex, start], "execute-task", listed);
  await h.fail(quota);
  await h.fail("organization_spend_limit_exceeded");
  assert.deepEqual(h.set, [primary, sibling]);
  await h.fail(quota);
  assert.equal(h.turns(), 2);
  assert.equal(autoSession.paused, true);
});

test("billing without an eligible fallback pauses with the provider error and never uses the session model", async t => {
  for (const prefs of [["models:", "  execution: " + primary], execChain(primary, primary, codex.id)]) {
    const h = harness(t, prefs, [codex, start], "execute-task");
    await h.fail(quota);
    assert.deepEqual(h.set, []);
    assert.equal(h.turns(), 0);
    assert.equal(autoSession.paused, true);
    assert.ok(h.notes.some(note => note.includes("insufficient_quota")));
  }
});

test("billing cannot substitute a different route or use an ambiguous bare id", async t => {
  const h = harness(t, chain(primary, alternative, "shared", "blocked", "last"), [
    codex, model("openrouter/" + alternative), model("a/shared"), model("b/shared"), model("third/blocked"),
    model("third/last"), start,
  ]);
  blockModelUntil(h.base, "third", "blocked", Date.now() + 60_000, "429");
  await h.fail(quota);
  assert.deepEqual(h.set, ["third/last"]);
});

test("a normal 429 keeps the configured order and cooldown", async t => {
  const h = harness(t, execChain(alternative, sibling, primary), [listed, model(sibling), codex, start], "execute-task", listed);
  await h.fail('429: {"code":"rate_limit_exceeded"}', { willRetry: true });
  assert.equal(isModelTemporarilyUnavailable(h.base, listed.provider, listed.id), true);
  assert.deepEqual(h.set, [sibling]);
  assert.equal(h.turns(), 1);
  assert.equal(autoSession.paused, false);
});

test("tool progress and a different error cannot reopen an empty account or add the session model", async t => {
  const h = harness(t, execChain(primary, alternative, primary), [codex, listed, start], "execute-task");
  await h.fail(quota);
  await h.fail(rejected, { messages: [
    { role: "toolResult", isError: false },
    { role: "assistant", stopReason: "error", errorMessage: rejected },
  ] });
  assert.deepEqual(h.set, [alternative]);
  assert.equal(autoSession.paused, true);
});

test("assistant text quoting a billing code cannot authorize a paid fallback", async t => {
  const h = taskFallback(t);
  await h.fail("", { messages: [
    { role: "assistant", stopReason: "error", content: [{ type: "text", text: quota }] },
  ] });
  assert.deepEqual(h.set, []);
  assert.equal(autoSession.paused, true);
});

for (const hasBackup of [true, false]) {
  test(`manual switch during a fallback request still lets its first billing error ${hasBackup ? "switch" : "pause"}`, async t => {
    const backups = hasBackup ? ["third/last"] : [];
    const h = harness(t, execChain(primary, alternative, ...backups), [codex, listed, model("third/last"), start], "execute-task");
    await h.fail(quota);
    assert.deepEqual(h.set, [alternative]);
    h.ctx.model = start;
    await h.fail(quota, { willRetry: false, messages: [{
      role: "assistant", stopReason: "error", errorMessage: quota, provider: listed.provider, model: listed.id,
    }] });
    assert.deepEqual(h.set, [alternative, ...backups]);
    assert.equal(autoSession.paused, !hasBackup);
    assert.equal(h.turns(), hasBackup ? 2 : 1);
  });
}

test("billing recovery tries a primary skipped at dispatch once its cooldown expires", async t => {
  const h = harness(t, chain(primary, alternative), [codex, listed, start], "hook/review", start);
  openDatabase(join(h.base, ".gsd", "gsd.db"));
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  blockModelUntil(h.base, codex.provider, codex.id, Date.now() + 1_000, "429");
  await h.select();
  assert.deepEqual(h.set, [alternative]);
  t.mock.timers.tick(1_001);
  await h.fail(quota);
  assert.deepEqual(h.set, [alternative, primary]);
  assert.equal(h.turns(), 1);
  assert.equal(autoSession.paused, false);
});
