import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type AgentSession, createAgentSession } from "@gsd/agent-core";
import { runPrintMode } from "@gsd/agent-modes/modes/print-mode.js";
import { DefaultResourceLoader, ModelRegistry, SessionManager, SettingsManager } from "@gsd/pi-coding-agent";
import { AuthStorage } from "@gsd/pi-coding-agent/core/auth-storage.js";
import { emitSessionShutdownEvent } from "@gsd/pi-coding-agent/core/extensions/runner.js";
import { Type } from "@sinclair/typebox";
import { streamViaClaudeCode } from "../resources/extensions/claude-code-cli/stream-adapter.js";
import { streamViaCursorAgent } from "../resources/extensions/cursor-cli/stream-adapter.js";
import registerGsd from "../resources/extensions/gsd/index.js";
import { autoSession } from "../resources/extensions/gsd/auto-runtime-state.js";
import { closeAllDatabases, openDatabase } from "../resources/extensions/gsd/gsd-db.js";
import { makeTempRepo } from "../resources/extensions/gsd/tests/test-utils.js";

for (const { provider, mode } of [
  { provider: "claude-code", mode: "short" },
  { provider: "cursor-agent", mode: "short" },
  { provider: "claude-code", mode: "long" },
  { provider: "claude-code", mode: "auto" },
]) {
  test(`${provider} saves completed tool results once (#3459, ${mode})`, async t => {
    const dir = mode === "auto" ? makeTempRepo("external-results-") : mkdtempSync(join(tmpdir(), "external-results-"));
    const previous = process.cwd();
    let session: AgentSession | undefined;
    t.after(async () => {
      if (session) {
        await emitSessionShutdownEvent(session.extensionRunner, { type: "session_shutdown", reason: "quit" });
        session.dispose();
      }
      if (mode === "auto") {
        autoSession.reset();
        closeAllDatabases();
        process.chdir(previous);
      }
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });
    if (mode === "auto") {
      autoSession.reset();
      process.chdir(dir);
      mkdirSync(join(dir, ".gsd"));
      try {
        assert.ok(openDatabase(join(dir, ".gsd", "gsd.db")));
      } catch (error) {
        if (process.platform === "win32" && import.meta.url.endsWith(".js")
          && error instanceof Error && error.message === "native directory durability is unavailable") {
          return t.skip("The compiled Windows database fixture needs the native directory durability addon");
        }
        throw error;
      }
    }
    const authStorage = AuthStorage.inMemory();
    const registry = await ModelRegistry.inMemory(authStorage);
    const names = ["foreign", "inspect", "append"];
    const long = mode !== "short";
    const tools = long
      ? Array.from({ length: 20 }, (_, i) => ({ id: `read-${i}`, name: "inspect" }))
      : names.map(name => ({ id: name, name }));
    // Leave enough history to summarize if the session mistakes cumulative usage for overflow.
    const output = (id: string) => "external " + id + (long ? "x".repeat(12_000) : "");
    const executed: string[] = [];
    let requests = 0;
    registry.registerProvider(provider, {
      authMode: "externalCli", api: "fixture", baseUrl: "local://fixture", isReady: () => true,
      models: [{
        id: "local", name: "local", reasoning: false, input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1_000_000, maxTokens: 1024,
      }],
      streamSimple(model, context) {
        // A redundant request gets text only, so a regression cannot loop forever.
        const calls = ++requests === 1 ? tools : [];
        if (provider === "claude-code") {
          const options = {
            cwd: dir,
            _skipWorkflowMcpPreflightForTest: true,
            async *_sdkQueryForTest() {
              const usage = {
                input_tokens: 1, output_tokens: 1,
                cache_read_input_tokens: long ? 60_000 : 0, cache_creation_input_tokens: 0,
              };
              const batches = long ? calls.map(call => [call]) : [calls];
              for (const batch of batches) {
                const content = batch.map(({ id, name }) => ({ type: "tool_use", id, name, input: {} }));
                yield { type: "assistant", parent_tool_use_id: null, message: { role: "assistant", content, usage } };
                const results = batch.map(({ id }) => ({ type: "tool_result", tool_use_id: id, content: output(id) }));
                yield { type: "user", parent_tool_use_id: null, message: { role: "user", content: results } };
              }
              const content = [{ type: "text", text: "done" }];
              yield { type: "assistant", parent_tool_use_id: null, message: { role: "assistant", content, usage } };
              // The SDK sums the tool rounds and the final answer in its terminal result.
              const rounds = batches.length + 1;
              yield {
                type: "result", subtype: "success", result: "done", total_cost_usd: 0.25,
                usage: {
                  ...usage, input_tokens: rounds, output_tokens: rounds,
                  cache_read_input_tokens: rounds * usage.cache_read_input_tokens,
                },
              };
            },
          };
          return streamViaClaudeCode(model, context, options);
        }
        const lines = calls.flatMap(({ id, name }) => [
          { type: "tool_call", id, name, input: {} },
          { type: "tool_result", tool_call_id: id, content: output(id) },
        ]);
        const stdout = [...lines, { type: "assistant", message: { content: [{ type: "text", text: "done" }] } }]
          .map(line => JSON.stringify(line)).join("\n") + "\n";
        return streamViaCursorAgent(model, context, {
          projectTrusted: true,
          cwd: dir,
          _cursorAgentLookupForTest: { env: { PATH: "C:\\cursor" }, isFile: () => true },
          _cursorAgentRunnerForTest: async () => ({ stdout, stderr: "", code: 0, signal: null }),
        });
      },
    });
    await registry.refresh({ allowNetwork: false });
    const sessionManager = SessionManager.create(dir, dir);
    const settingsManager = SettingsManager.inMemory({ defaultProvider: provider, defaultModel: "local" });
    const resourceLoader = new DefaultResourceLoader({
      cwd: dir, agentDir: dir, settingsManager, noExtensions: true,
      extensionFactories: mode === "auto" ? [registerGsd] : [],
    });
    await resourceLoader.reload();
    const created = await createAgentSession({
      cwd: dir, agentDir: dir, authStorage, modelRegistry: registry, sessionManager,
      settingsManager, resourceLoader,
      customTools: names.slice(1).map(name => ({
        name, label: name, description: name, parameters: Type.Object({}),
        async execute() {
          executed.push(name);
          return { content: [], details: {} };
        },
      })),
    });
    session = created.session;
    for (const name of names.slice(1)) assert.ok(session.getActiveToolNames().includes(name));
    if (mode === "auto") {
      assert.ok(session.extensionRunner.hasHandlers("session_before_compact"));
      autoSession.active = true;
      autoSession.basePath = autoSession.originalBasePath = dir;
      autoSession.currentUnit = { type: "execute-task", id: "M001/S01/T01", startedAt: Date.now() };
    }
    const compactions: string[] = [];
    session.subscribe(event => {
      if (event.type === "compaction_start") compactions.push(event.reason);
    });
    if (mode === "short") {
      const log = t.mock.method(console, "log", () => {});
      await runPrintMode(session, { mode: "text", messages: ["Inspect and append"] });
      const printed = log.mock.calls.map(call => call.arguments[0]);
      log.mock.restore();
      assert.deepEqual(printed, ["done"]);
    } else {
      await session.prompt("Inspect and append");
    }
    await session.agent.waitForIdle();
    const { toolCalls, toolResults, cost } = session.getSessionStats();
    assert.deepEqual({ requests, executed, compactions, toolCalls, toolResults },
      { requests: 1, executed: [], compactions: [], toolCalls: tools.length, toolResults: tools.length });
    if (long) assert.equal(cost, 0.25);

    const file = sessionManager.getSessionFile();
    assert.ok(file);
    const { messages } = SessionManager.open(file).buildSessionContext();
    const assistants = messages.filter(m => m.role === "assistant");
    assert.equal(assistants.length, 1);
    if (long) {
      assert.equal(assistants[0].usage.cacheRead, 1_260_000);
      assert.equal(assistants[0].usage.cacheWrite, 0);
      assert.equal(assistants[0].usage.liveContextTokens, 60_001);
    }
    const results = messages.filter(m => m.role === "toolResult");
    assert.deepEqual(results.map(m => [m.toolCallId, m.content, m.isError]),
      tools.map(({ id }) => [id, [{ type: "text", text: output(id) }], false]));
  });
}
