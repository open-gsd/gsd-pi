import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createAgentSession } from "@gsd/agent-core";
import { ModelRegistry, SessionManager, SettingsManager } from "@gsd/pi-coding-agent";
import { AuthStorage } from "@gsd/pi-coding-agent/core/auth-storage.js";
import { Type } from "@sinclair/typebox";
import { streamViaClaudeCode } from "../resources/extensions/claude-code-cli/stream-adapter.js";
import { streamViaCursorAgent } from "../resources/extensions/cursor-cli/stream-adapter.js";

for (const provider of ["claude-code", "cursor-agent"]) {
  test(`${provider} saves completed tool results without running tools or repeating the turn (#3459)`, async t => {
    const dir = mkdtempSync(join(tmpdir(), "external-results-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const authStorage = AuthStorage.inMemory();
    const registry = await ModelRegistry.inMemory(authStorage);
    const names = ["foreign", "inspect", "append"];
    const executed: string[] = [];
    let requests = 0;
    registry.registerProvider(provider, {
      authMode: "externalCli", api: "fixture", baseUrl: "local://fixture", isReady: () => true,
      models: [{
        id: "local", name: "local", reasoning: false, input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 1024,
      }],
      streamSimple(model, context) {
        // A redundant request gets text only, so a regression cannot loop forever.
        const calls = ++requests === 1 ? names : [];
        if (provider === "claude-code") {
          const options = {
            cwd: dir,
            _skipWorkflowMcpPreflightForTest: true,
            async *_sdkQueryForTest() {
              const content = calls.map(name => ({ type: "tool_use", id: name, name, input: {} }));
              yield { type: "assistant", parent_tool_use_id: null, message: { role: "assistant", content } };
              const results = calls.map(id => ({ type: "tool_result", tool_use_id: id, content: "external " + id }));
              yield { type: "user", parent_tool_use_id: null, message: { role: "user", content: results } };
              yield { type: "result", subtype: "success", result: "done", usage: { input_tokens: 1, output_tokens: 1 } };
            },
          };
          return streamViaClaudeCode(model, context, options);
        }
        const lines = calls.flatMap(name => [
          { type: "tool_call", id: name, name, input: {} },
          { type: "tool_result", tool_call_id: name, content: "external " + name },
        ]);
        const stdout = [...lines, { type: "assistant", message: { content: [{ type: "text", text: "done" }] } }]
          .map(line => JSON.stringify(line)).join("\n") + "\n";
        return streamViaCursorAgent(model, context, {
          cwd: dir,
          _cursorAgentRunnerForTest: async () => ({ stdout, stderr: "", code: 0, signal: null }),
        });
      },
    });
    await registry.refresh({ allowNetwork: false });
    const sessionManager = SessionManager.create(dir, dir);
    const { session } = await createAgentSession({
      cwd: dir, agentDir: dir, authStorage, modelRegistry: registry, sessionManager,
      settingsManager: SettingsManager.inMemory({ defaultProvider: provider, defaultModel: "local" }),
      customTools: names.slice(1).map(name => ({
        name, label: name, description: name, parameters: Type.Object({}),
        async execute() {
          executed.push(name);
          return { content: [], details: {} };
        },
      })),
    });
    t.after(() => session.dispose());
    for (const name of names.slice(1)) assert.ok(session.getActiveToolNames().includes(name));
    await session.prompt("Inspect and append");
    await session.agent.waitForIdle();
    assert.deepEqual({ requests, executed }, { requests: 1, executed: [] });

    const file = sessionManager.getSessionFile();
    assert.ok(file);
    const { messages } = SessionManager.open(file).buildSessionContext();
    assert.equal(messages.filter(m => m.role === "assistant").length, 1);
    const results = messages.filter(m => m.role === "toolResult");
    assert.deepEqual(results.map(m => [m.toolCallId, m.content, m.isError]),
      names.map(name => [name, [{ type: "text", text: "external " + name }], false]));
  });
}
