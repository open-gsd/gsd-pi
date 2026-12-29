import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthStorage } from "@gsd/pi-coding-agent/core/auth-storage.js";
import { ModelRegistry } from "@gsd/pi-coding-agent/core/model-registry.js";
import { SessionManager } from "@gsd/pi-coding-agent/core/session-manager.js";
import { resolvePath } from "@gsd/pi-coding-agent/utils/paths.js";
import { createAgentSession } from "./sdk.ts";
import { parseSkillBlock } from "./agent-session.ts";
import { AgentSessionExtensionsModule } from "./session/agent-session-extensions.ts";
import { AgentSessionEventsModule } from "./session/agent-session-events.ts";
import { AgentSessionModelModule } from "./session/agent-session-model.ts";
import { AgentSessionNavigationModule } from "./session/agent-session-navigation.ts";
import { AgentSessionPromptModule } from "./session/agent-session-prompt.ts";

describe("parseSkillBlock", () => {
  test("parses a valid skill block with trailing user message", () => {
    const text = `<skill name="review" location=".gsd/skills/review.md">
Follow the checklist.
</skill>

Please review the patch.`;

    const parsed = parseSkillBlock(text);
    assert.ok(parsed);
    assert.equal(parsed.name, "review");
    assert.equal(parsed.location, ".gsd/skills/review.md");
    assert.match(parsed.content, /checklist/);
    assert.equal(parsed.userMessage, "Please review the patch.");
  });

  test("returns null for malformed skill blocks", () => {
    assert.equal(parseSkillBlock("not a skill"), null);
    assert.equal(parseSkillBlock('<skill name="x" location="y">missing close'), null);
  });
});

describe("AgentSessionExtensionsModule", () => {
  test("bindExtensions forwards extension UI context into provider stream options", async () => {
    const uiContext = { notify: () => {} };
    let received: Record<string, unknown> | undefined;
    let localInteractiveDesktop = false;
    const host = {
      _extensionUIContext: undefined as typeof uiContext | undefined,
      _extensionRunner: {
        setLocalInteractiveDesktop: (value: boolean) => { localInteractiveDesktop = value; },
        setUIContext: () => { localInteractiveDesktop = false; },
        bindCommandContext: () => {},
        onError: () => () => {},
        emit: async () => {},
        hasHandlers: () => false,
      },
      _sessionStartEvent: { type: "session_start", reason: "startup" },
      repairPlaceholderModel: async () => {},
      agent: {
        streamFunction: (_model: unknown, _context: unknown, options?: Record<string, unknown>) => {
          received = options;
          return { type: "stream" } as any;
        },
      },
    };

    const mod = new AgentSessionExtensionsModule(host as any);
    await mod.bindExtensions({ uiContext: uiContext as any, localInteractiveDesktop: true });

    host.agent.streamFunction({}, {}, { maxTokens: 1 });
    assert.equal(received?.extensionUIContext, uiContext);
    assert.equal(localInteractiveDesktop, true);

    // Replacing the runner during reload must restore the persisted host signal.
    let replacementAdmission = false;
    mod.applyExtensionBindings({
      setUIContext: () => { replacementAdmission = false; },
      setLocalInteractiveDesktop: (value: boolean) => { replacementAdmission = value; },
      bindCommandContext: () => {},
    } as any);
    assert.equal(replacementAdmission, true);

    await mod.bindExtensions({});
    assert.equal(localInteractiveDesktop, false);
  });

  test("reload emits owner-generation invalidation before extension teardown", async () => {
    const emittedEvents: unknown[] = [];
    const host = {
      emit: (event: unknown) => emittedEvents.push(event),
      _extensionRunner: {
        getFlagValues: () => ({}),
        hasHandlers: () => false,
        emit: async () => {},
      },
      settingsManager: { reload: async () => {} },
      resourceLoader: { reload: async () => {} },
      modelRegistry: { settleProviderReadiness: async () => {} },
      _extensionUIContext: undefined,
      _extensionCommandContextActions: undefined,
      _extensionShutdownHandler: undefined,
      _extensionErrorListener: undefined,
      getActiveToolNames: () => [],
    };
    const mod = new AgentSessionExtensionsModule(host as any);
    (mod as any).buildRuntime = () => {};
    (mod as any).extendResourcesFromExtensions = async () => {};

    await mod.reload();

    assert.deepEqual(emittedEvents, [
      { type: "owner_generation_transition", reason: "reload", phase: "starting" },
      { type: "owner_generation_transition", reason: "reload", phase: "settled" },
    ]);
  });

  test("bindExtensions repairs the placeholder model after session_start (#2782)", async () => {
    const order: string[] = [];
    const host = {
      _extensionRunner: {
        setLocalInteractiveDesktop: (value: boolean) => { order.push(`desktop:${value}`); },
        setUIContext: () => {},
        bindCommandContext: () => {},
        onError: () => () => {},
        emit: async (event: { type: string }) => {
          if (event.type === "session_start") order.push("session_start");
        },
        hasHandlers: () => false,
      },
      _sessionStartEvent: { type: "session_start", reason: "startup" },
      repairPlaceholderModel: async () => {
        order.push("repair");
      },
    };

    await new AgentSessionExtensionsModule(host as any).bindExtensions({});

    // The host signal resets to fail-closed when the binding does not explicitly grant it.
    assert.equal(order[0], "desktop:false");
    // The repair must observe the registry AFTER session_start handlers ran.
    assert.deepEqual(order.slice(1), ["session_start", "repair"]);
  });

  test("skills are no longer embedded in the system prompt (discovered on-demand)", () => {
    const host = {
      _cwd: "/tmp/project",
      _toolRegistry: new Map([["read", {}]]),
      _toolPromptSnippets: new Map(),
      _toolPromptGuidelines: new Map(),
      _visibleSkillNames: ["review-skill"],
      resourceLoader: {
        getSystemPrompt: () => undefined,
        getAppendSystemPrompt: () => [],
        getSkills: () => ({
          skills: [
            makeSkill("Review-Skill"),
            makeSkill("other-skill"),
          ],
        }),
        getAgentsFiles: () => ({ agentsFiles: [] }),
      },
    };

    const prompt = new AgentSessionExtensionsModule(host as any).rebuildSystemPrompt(["read"]);

    // Skills are discovered on-demand via the read tool — no longer embedded
    // in the system prompt (~29KB saved per request).
    assert.doesNotMatch(prompt, /<name>Review-Skill<\/name>/);
    assert.doesNotMatch(prompt, /<name>other-skill<\/name>/);
    assert.doesNotMatch(prompt, /<available_skills>/);
  });

  test("extension usage reaches session history and listeners exactly once", () => {
    const sessionManager = SessionManager.inMemory();
    const events: unknown[] = [];
    const host = {
      sessionManager,
      emit: (event: unknown) => events.push(event),
      promptTemplates: [],
      resourceLoader: { getSkills: () => ({ skills: [] }) },
    };
    const record = {
      kind: "subagent", provider: "test", model: "local", note: "review",
      usage: { input: 3, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 5,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    };
    new AgentSessionExtensionsModule(host as any).bindExtensionCore({
      bindCore: (actions: { appendUsage: (value: typeof record) => void }) => actions.appendUsage(record),
    } as any);
    const entries = sessionManager.getEntries();
    assert.equal(entries.length, 1);
    assert.deepEqual(entries[0], { ...entries[0], type: "usage", ...record });
    assert.deepEqual(events, [{ type: "entry_appended", entry: entries[0] }]);
  });

  test("forwards setModel persistence options to the session", async () => {
    const model = { provider: "test-provider", id: "test-model" };
    let receivedOptions: { persist?: boolean } | undefined;
    let boundSetModel:
      | ((selectedModel: typeof model, options?: { persist?: boolean }) => Promise<boolean>)
      | undefined;
    const host = {
      modelRegistry: { hasConfiguredAuth: () => true },
      setModel: async (_selectedModel: typeof model, options?: { persist?: boolean }) => {
        receivedOptions = options;
      },
      promptTemplates: [],
      resourceLoader: { getSkills: () => ({ skills: [] }) },
    };
    const runner = {
      bindCore: (actions: { setModel: typeof boundSetModel }) => {
        boundSetModel = actions.setModel;
      },
    };

    new AgentSessionExtensionsModule(host as any).bindExtensionCore(runner as any);
    assert.ok(boundSetModel);
    assert.equal(await boundSetModel(model, { persist: false }), true);
    assert.deepEqual(receivedOptions, { persist: false });
  });

  test("forwards setThinkingLevel persistence options to the session (#2828)", () => {
    let received: Array<{ level: unknown; options?: { persist?: boolean } }> = [];
    let boundSetThinkingLevel: ((level: never, options?: { persist?: boolean }) => void) | undefined;
    const host = {
      thinkingLevel: "high",
      setThinkingLevel: (level: never, options?: { persist?: boolean }) => {
        received.push({ level, options });
      },
      promptTemplates: [],
      resourceLoader: { getSkills: () => ({ skills: [] }) },
    };
    const runner = {
      bindCore: (actions: { setThinkingLevel: typeof boundSetThinkingLevel }) => {
        boundSetThinkingLevel = actions.setThinkingLevel;
      },
    };

    new AgentSessionExtensionsModule(host as any).bindExtensionCore(runner as any);
    assert.ok(boundSetThinkingLevel);
    boundSetThinkingLevel("off" as never, { persist: false });
    assert.deepEqual(received, [{ level: "off", options: { persist: false } }]);
  });
});

describe("AgentSessionModelModule", () => {
  test("switches models without changing the default when persist is false", async () => {
    const { host, model, persistedModels, sessionModels } = makeModelModuleHost();

    await new AgentSessionModelModule(host as any).setModel(model as any, { persist: false });

    assert.equal(host.agent.state.model, model);
    assert.deepEqual(sessionModels, [[model.provider, model.id]]);
    assert.deepEqual(persistedModels, []);
  });

  test("persists the default model when persistence options are omitted", async () => {
    const { host, model, persistedModels } = makeModelModuleHost();

    await new AgentSessionModelModule(host as any).setModel(model as any);

    assert.deepEqual(persistedModels, [[model.provider, model.id]]);
  });

  test("persists the default thinking level when persistence options are omitted", () => {
    const { host, persistedThinkingLevels } = makeModelModuleHost();

    new AgentSessionModelModule(host as any).setThinkingLevel("high");

    assert.equal(host.agent.state.thinkingLevel, "high");
    assert.deepEqual(persistedThinkingLevels, ["high"]);
  });

  test("setThinkingLevel keeps the stored default when persist is false (#2828)", () => {
    const { host, persistedThinkingLevels } = makeModelModuleHost();

    new AgentSessionModelModule(host as any).setThinkingLevel("high", { persist: false });

    // In-memory state changes; the stored default does not.
    assert.equal(host.agent.state.thinkingLevel, "high");
    assert.deepEqual(persistedThinkingLevels, []);
  });

  test("explicitly re-selecting the session level syncs a drifted stored default (#2828)", () => {
    const { host, persistedThinkingLevels } = makeModelModuleHost();

    // A temporary (non-persisting) level leaves the stored default behind...
    new AgentSessionModelModule(host as any).setThinkingLevel("high", { persist: false });
    assert.deepEqual(persistedThinkingLevels, []);

    // ...so an explicit re-select of the same level must sync it.
    new AgentSessionModelModule(host as any).setThinkingLevel("high");

    assert.deepEqual(persistedThinkingLevels, ["high"]);
  });

  test("non-persisting model switch does not persist a re-clamped thinking level (#2828)", async () => {
    const persistedModels: string[][] = [];
    const persistedThinkingLevels: string[] = [];
    const fullModel = { provider: "test-provider", id: "full-model", reasoning: true };
    // Accepts every level except `high` — a `high` session level must clamp.
    const clampedModel = { provider: "test-provider", id: "clamped-model", reasoning: true, thinkingLevelMap: { high: null } };
    const state = { model: fullModel as unknown, thinkingLevel: "high" };
    const host: Record<string, unknown> = {
      modelRegistry: { hasConfiguredAuth: () => true },
      sessionManager: {
        appendModelChange: () => {},
        appendThinkingLevelChange: () => {},
      },
      settingsManager: {
        getDefaultThinkingLevel: () => "off",
        setDefaultModelAndProvider: (provider: string, id: string) => persistedModels.push([provider, id]),
        setDefaultThinkingLevel: (level: string) => persistedThinkingLevels.push(level),
      },
      _extensionRunner: { emit: async () => {} },
      emit: () => {},
      agent: { get state() { return state; } },
      get model() { return state.model; },
      get thinkingLevel() { return state.thinkingLevel; },
    };

    const mod = new AgentSessionModelModule(host as any);
    host.setThinkingLevel = (level: never, options?: { persist?: boolean }) => mod.setThinkingLevel(level, options);

    // Non-persisting switch to a model that rejects `high`: the level clamps
    // to `medium` in memory, and the clamp must not become the stored default.
    await mod.setModel(clampedModel as any, { persist: false });

    assert.deepEqual(persistedModels, []);
    assert.deepEqual(persistedThinkingLevels, []);
    assert.equal(state.thinkingLevel, "medium");
  });
});

describe("AgentSessionModelModule — repairPlaceholderModel (#2782)", () => {
  const PLACEHOLDER = { provider: "unknown", id: "unknown", api: "unknown" };

  function makeRepairHost(configuredModel: Record<string, unknown> | undefined) {
    const events: Array<Record<string, unknown>> = [];
    const persistedModels: string[][] = [];
    const host = {
      model: { ...PLACEHOLDER } as Record<string, unknown>,
      agent: {
        state: {
          model: undefined as Record<string, unknown> | undefined,
          thinkingLevel: "off" as string,
        },
      },
      thinkingLevel: "off",
      modelRegistry: {
        find: (provider: string, id: string) =>
          configuredModel && configuredModel.provider === provider && configuredModel.id === id
            ? configuredModel
            : undefined,
        getProviderAuthMode: () => "none",
        getAvailable: () => (configuredModel ? [configuredModel] : []),
        hasConfiguredAuth: () => true,
        getModelRuntime: () => ({
          getModel: (provider: string, id: string) =>
            configuredModel && configuredModel.provider === provider && configuredModel.id === id
              ? configuredModel
              : undefined,
          hasConfiguredAuth: () => Boolean(configuredModel),
          getAvailableSnapshot: () => (configuredModel ? [configuredModel] : []),
        }),
      },
      sessionManager: {
        buildSessionContext: () => ({ model: undefined as { provider: string; modelId: string } | undefined }),
        appendModelChange: (provider: string, id: string) => persistedModels.push([provider, id]),
      },
      settingsManager: {
        getDefaultProvider: () => "ollama",
        getDefaultModel: () => "llama3",
        getDefaultThinkingLevel: () => "high",
        setDefaultModelAndProvider: (provider: string, id: string) => persistedModels.push([provider, id]),
        setDefaultThinkingLevel: (level: string) => {
          throw new Error(`repair must not persist thinking level (got ${level})`);
        },
      },
      _extensionRunner: {
        emit: async (event: Record<string, unknown>) => {
          events.push(event);
        },
      },
    };
    return { host, events, persistedModels };
  }

  test("applies the configured default once its provider registers, without persisting", async () => {
    const ollamaModel = { provider: "ollama", id: "llama3" };
    const { host, events, persistedModels } = makeRepairHost(ollamaModel);

    await new AgentSessionModelModule(host as any).repairPlaceholderModel();

    assert.equal(host.agent.state.model, ollamaModel);
    const select = events.find((e) => e.type === "model_select") as
      | { model: unknown; previousModel: unknown; source: string }
      | undefined;
    assert.ok(select, "repair must emit model_select so the UI re-renders");
    assert.equal(select.model, ollamaModel);
    assert.equal(select.source, "set");
    // No settings writes, no session-history model entries.
    assert.deepEqual(persistedModels, []);
    // Plain non-reasoning model: thinking stays "off" (in memory only).
    assert.equal(host.agent.state.thinkingLevel, "off");
  });

  test("clamps the session thinking level in memory when the repaired model excludes off", async () => {
    const reasoningModel = {
      provider: "ollama",
      id: "reasoner",
      reasoning: true,
      thinkingLevelMap: { off: null },
    };
    const { host } = makeRepairHost(reasoningModel);

    await new AgentSessionModelModule(host as any).repairPlaceholderModel();

    assert.equal(host.agent.state.model, reasoningModel);
    // "off" is excluded by the model's thinkingLevelMap — startup clamps the
    // same way; the repair must clamp in memory without persisting.
    assert.equal(host.agent.state.thinkingLevel, "minimal");
    assert.equal(host.settingsManager.getDefaultThinkingLevel(), "high");
  });

  test("prefers the model recorded in the resumed session over the settings default", async () => {
    const recordedModel = { provider: "ollama", id: "recorded-b" };
    const { host, events } = makeRepairHost({ provider: "ollama", id: "default-a" });
    host.sessionManager.buildSessionContext = () => ({ model: { provider: "ollama", modelId: "recorded-b" } });
    host.modelRegistry.find = (provider: string, id: string) =>
      provider === recordedModel.provider && id === recordedModel.id ? recordedModel : undefined;

    await new AgentSessionModelModule(host as any).repairPlaceholderModel();

    assert.equal(host.agent.state.model, recordedModel);
    assert.ok(events.some((e) => e.type === "model_select" && e.model === recordedModel));
  });

  test("leaves an already-resolved model alone", async () => {
    const { host, events } = makeRepairHost(undefined);
    host.model = { provider: "anthropic", id: "claude" };
    let findCalls = 0;
    host.modelRegistry.find = () => {
      findCalls++;
      return undefined;
    };

    await new AgentSessionModelModule(host as any).repairPlaceholderModel();

    assert.equal(findCalls, 0);
    assert.deepEqual(events, []);
  });

  test("keeps the placeholder when no configured model is registered", async () => {
    const { host, events } = makeRepairHost(undefined);

    await new AgentSessionModelModule(host as any).repairPlaceholderModel();

    assert.deepEqual(events, []);
    assert.equal(host.agent.state.model, undefined);
  });

  test("does not overwrite a model selected while the repair was awaiting", async () => {
    const userPick = { provider: "anthropic", id: "user-pick" };
    const ollamaModel = { provider: "ollama", id: "llama3" };
    const { host, events } = makeRepairHost(ollamaModel);
    // The settings default is not registered yet; while the runtime lookup
    // awaits, the user selects a different model.
    host.modelRegistry.find = () => undefined;
    host.modelRegistry.getModelRuntime = () => ({
      getModel: () => undefined,
      hasConfiguredAuth: () => false,
      getAvailableSnapshot: () => {
        host.model = userPick;
        return [ollamaModel];
      },
    });

    await new AgentSessionModelModule(host as any).repairPlaceholderModel();

    assert.deepEqual(events, []);
    assert.equal(host.model, userPick);
  });
});
describe("AgentSessionNavigationModule", () => {
  test("a refused switch keeps queued work and writes the next rename to the saved session", async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "session-switch-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const authStorage = AuthStorage.inMemory();
    const { session } = await createAgentSession({
      cwd: dir, agentDir: dir, authStorage, modelRegistry: await ModelRegistry.inMemory(authStorage),
    });
    t.after(() => session.dispose());
    session.sessionManager.appendMessage({ role: "user", content: "saved", timestamp: Date.now() });
    const { sessionFile, sessionId } = session;
    assert.ok(sessionFile);
    await session.followUp("later");
    const notes = join(dir, "notes.txt");
    writeFileSync(notes, "plain text");

    await assert.rejects(session.switchSession(notes), /Session file is not a valid gsd session/);
    session.setSessionName("renamed");

    assert.equal(readFileSync(notes, "utf8"), "plain text");
    assert.equal(session.sessionFile, sessionFile);
    assert.equal(session.sessionId, sessionId);
    assert.equal(SessionManager.open(sessionFile).getSessionName(), "renamed");
    assert.deepEqual(session.getFollowUpMessages(), ["later"]);
  });

  test("session-transition teardown aborts with the programmatic origin", async () => {
    // #2218: the origin lets downstream classification tell an internal
    // transition teardown apart from a user cancellation.
    const aborts: Array<string | undefined> = [];
    const host = {
      agent: {
        state: { isStreaming: true },
        waitForIdle: async () => {},
      },
      abortRetry: () => {},
      abort: async (origin?: string) => {
        aborts.push(origin);
      },
    };

    await new AgentSessionNavigationModule(host as any).settleCurrentTurnForSessionTransition();

    assert.deepEqual(aborts, ["programmatic"]);
  });

  test("records workspaceRoot as the new session header cwd", async () => {
    // Canonicalize with the same resolver the session code uses so the
    // expected cwd matches on Windows too (a bare POSIX path like
    // "/tmp/..." resolves to "C:\\tmp\\..." there). No-op on POSIX.
    const projectRoot = resolvePath("/tmp/project-root");
    const worktreeRoot = resolvePath("/tmp/project-root/.gsd-worktrees/M001");
    const sessionManager = SessionManager.inMemory(projectRoot);
    const emittedEvents: Array<{ type: string; reason?: string; phase?: string }> = [];
    let sessionIdAtTransitionStart: string | undefined;
    let sessionIdAtTransitionSettled: string | undefined;
    let rebuiltRuntime = false;

    const host = {
      sessionFile: undefined,
      _extensionRunner: undefined,
      _cwd: projectRoot,
      _steeringMessages: ["old"],
      _followUpMessages: ["old"],
      _pendingNextTurnMessages: ["old"],
      thinkingLevel: "off",
      agent: {
        state: { isStreaming: false },
        sessionId: sessionManager.getSessionId(),
        waitForIdle: async () => {},
        reset: () => {},
      },
      sessionManager,
      emit: (event: { type: string; reason?: string; phase?: string }) => {
        emittedEvents.push(event);
        if (event.type === "owner_generation_transition" && event.phase === "starting") {
          sessionIdAtTransitionStart = sessionManager.getSessionId();
        }
        if (event.type === "owner_generation_transition" && event.phase === "settled") {
          sessionIdAtTransitionSettled = sessionManager.getSessionId();
        }
      },
      abortRetry: () => {},
      abort: async () => {},
      disconnectFromAgent: () => {},
      reconnectToAgent: () => {},
      getActiveToolNames: () => [],
      buildRuntime: () => {
        rebuiltRuntime = true;
      },
      refreshToolRegistry: () => {},
      emitSessionStartWithLegacySwitch: async () => {},
    };

    const result = await new AgentSessionNavigationModule(host as any).newSession({
      workspaceRoot: worktreeRoot,
    });

    assert.equal(result, true);
    assert.deepEqual(emittedEvents, [
      { type: "owner_generation_transition", reason: "new_session", phase: "starting" },
      { type: "owner_generation_transition", reason: "new_session", phase: "settled" },
    ]);
    assert.notEqual(sessionIdAtTransitionStart, sessionIdAtTransitionSettled);
    assert.equal(sessionIdAtTransitionSettled, sessionManager.getSessionId());
    assert.equal(host._cwd, worktreeRoot);
    assert.equal(sessionManager.getHeader()?.cwd, worktreeRoot);
    assert.equal(sessionManager.getCwd(), worktreeRoot);
    assert.equal(rebuiltRuntime, true);
  });
});

describe("AgentSessionEventsModule", () => {
  test("forwards abortOrigin on the extension agent_end event", async () => {
    // #2218: a timeout kill must reach extension handlers with its origin.
    const emitted: Array<Record<string, unknown>> = [];
    const host = {
      _extensionRunner: {
        emit: async (event: Record<string, unknown>) => {
          emitted.push(event);
        },
      },
    };

    await new AgentSessionEventsModule(host as any).emitExtensionEvent({
      type: "agent_end",
      messages: [{ role: "assistant", stopReason: "aborted" }],
      abortOrigin: "timeout",
    } as any, false);

    assert.equal(emitted.length, 1);
    assert.equal(emitted[0]?.type, "agent_end");
    assert.equal(emitted[0]?.abortOrigin, "timeout");
    assert.equal(emitted[0]?.willRetry, false);
  });

  test("omits abortOrigin when the run ends normally", async () => {
    const emitted: Array<Record<string, unknown>> = [];
    const host = {
      _extensionRunner: {
        emit: async (event: Record<string, unknown>) => {
          emitted.push(event);
        },
      },
    };

    await new AgentSessionEventsModule(host as any).emitExtensionEvent({
      type: "agent_end",
      messages: [{ role: "assistant", stopReason: "stop" }],
    } as any, false);

    assert.equal(emitted.length, 1);
    assert.equal("abortOrigin" in emitted[0], false);
  });
});

describe("AgentSessionPromptModule", () => {
  test("prompt repairs the placeholder model before anything else (#2782)", async () => {
    const order: string[] = [];
    const host = {
      repairPlaceholderModel: async () => {
        order.push("repair");
        throw new Error("repair-ran-first sentinel");
      },
      beginTurnLatency: () => {
        order.push("latency");
        return undefined;
      },
    };

    await assert.rejects(
      new AgentSessionPromptModule(host as any).prompt("hi"),
      /repair-ran-first sentinel/,
    );
    assert.deepEqual(order, ["repair"]);
  });

  test("keeps no-progress terminal fingerprint across other retryable errors", async () => {
    const userMessage = {
      role: "user",
      content: [{ type: "text", text: "do the work" }],
      timestamp: 1,
    };
    const events: Array<{ type: string }> = [];
    const host = {
      _retryAttempt: 0,
      _retryAbortController: undefined,
      settingsManager: {
        getRetrySettings: () => ({
          enabled: true,
          maxRetries: 5,
          baseDelayMs: 0,
        }),
      },
      emit: (event: { type: string }) => {
        events.push(event);
      },
      agent: {
        state: {
          messages: [] as any[],
        },
      },
    };
    const mod = new AgentSessionPromptModule(host as any);

    const firstTerminalFailure = makeAssistantError("terminated before any output");
    host.agent.state.messages = [userMessage, firstTerminalFailure];
    assert.equal(await mod.prepareRetry(firstTerminalFailure as any), true);

    const unrelatedRetryableFailure = makeAssistantError("overloaded_error: provider is busy");
    host.agent.state.messages = [userMessage, unrelatedRetryableFailure];
    assert.equal(await mod.prepareRetry(unrelatedRetryableFailure as any), true);

    const repeatedTerminalFailure = makeAssistantError("terminated before any output");
    host.agent.state.messages = [userMessage, repeatedTerminalFailure];
    assert.equal(mod.canPrepareRetry(repeatedTerminalFailure as any), false);
    assert.equal(await mod.prepareRetry(repeatedTerminalFailure as any), false);
    assert.equal(host._retryAttempt, 2);
    assert.equal(events.filter((event) => event.type === "auto_retry_start").length, 2);
  });
});

function makeSkill(name: string) {
  return {
    name,
    description: `${name} description`,
    filePath: `/skills/${name}/SKILL.md`,
    baseDir: `/skills/${name}`,
    sourceInfo: { kind: "test" },
    source: "test",
    disableModelInvocation: false,
  };
}

function makeModelModuleHost() {
  const model = { provider: "test-provider", id: "test-model", reasoning: false };
  const persistedModels: string[][] = [];
  const persistedThinkingLevels: string[] = [];
  const sessionModels: string[][] = [];
  const host = {
    model: undefined,
    thinkingLevel: "off",
    agent: { state: { model: undefined, thinkingLevel: "off" } },
    modelRegistry: { hasConfiguredAuth: () => true },
    sessionManager: {
      appendModelChange: (provider: string, id: string) => sessionModels.push([provider, id]),
      appendThinkingLevelChange: () => {},
    },
    settingsManager: {
      getDefaultThinkingLevel: () => "off",
      setDefaultModelAndProvider: (provider: string, id: string) => persistedModels.push([provider, id]),
      setDefaultThinkingLevel: (level: string) => persistedThinkingLevels.push(level),
    },
    setThinkingLevel: () => {},
    emit: () => {},
    _extensionRunner: { emit: async () => {} },
  };

  return { host, model, persistedModels, persistedThinkingLevels, sessionModels };
}

function makeAssistantError(errorMessage: string) {
  return {
    role: "assistant",
    content: [],
    api: "test",
    provider: "test",
    model: "test-model",
    usage: {
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      cost: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        total: 0,
      },
    },
    stopReason: "error",
    errorMessage,
    timestamp: 1,
  };
}
