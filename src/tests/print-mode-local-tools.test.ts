import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createAgentSession } from "@gsd/agent-core";
import { runPrintMode } from "@gsd/agent-modes/modes/print-mode.js";
import type { AssistantMessage } from "@gsd/pi-ai";
import { DefaultResourceLoader, ModelRegistry, SessionManager, SettingsManager } from "@gsd/pi-coding-agent";
import { AuthStorage } from "@gsd/pi-coding-agent/core/auth-storage.js";
import { Type } from "@sinclair/typebox";

const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

for (const { name, prompt, printed, executed, requests } of [
  { name: "a blocked local tool", prompt: "blocked", printed: [], executed: 0, requests: 1 },
  { name: "a local tool that ends the run", prompt: "terminate", printed: [], executed: 1, requests: 1 },
  { name: "a second reply that is still pending", prompt: "/later", printed: [], executed: 1, requests: 2 },
  { name: "a local tool with a later answer", prompt: "normal", printed: ["SECOND"], executed: 1, requests: 2 },
  { name: "a command that waits for the answer", prompt: "/later wait", printed: ["SECOND"], executed: 1, requests: 2 },
]) {
  test(`print mode never prints progress text as the answer: ${name}`, async t => {
    const dir = mkdtempSync(join(tmpdir(), "print-local-tools-"));
    t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
    const seen = { executed: 0, requests: 0 };
    const secondRequest = Promise.withResolvers<void>();
    const secondReply = Promise.withResolvers<void>();
    if (prompt !== "/later") secondReply.resolve();

    const authStorage = AuthStorage.inMemory();
    const modelRegistry = await ModelRegistry.inMemory(authStorage);
    modelRegistry.registerProvider("local-provider", {
      authMode: "externalCli", api: "fixture", baseUrl: "local://fixture", isReady: () => true,
      models: [{ id: "local", name: "local", reasoning: false, input: ["text"], cost, contextWindow: 100_000, maxTokens: 1024 }],
      streamSimple() {
        const first = ++seen.requests === 1;
        const message: AssistantMessage = {
          role: "assistant", api: "fixture", provider: "local-provider", model: "local", timestamp: 0,
          content: first
            ? [{ type: "text", text: "Checking now." }, { type: "toolCall", id: "a", name: "inspect", arguments: {} }]
            : [{ type: "text", text: "SECOND" }],
          stopReason: first ? "toolUse" : "stop",
          usage: { ...cost, totalTokens: 0, cost: { ...cost, total: 0 } },
        };
        return {
          result: async () => message,
          async *[Symbol.asyncIterator]() {
            if (!first) {
              secondRequest.resolve();
              await secondReply.promise;
            }
            yield { type: "done", reason: first ? "toolUse" : "stop", message };
          },
        } as never;
      },
    });
    await modelRegistry.refresh({ allowNetwork: false });
    const settingsManager = SettingsManager.inMemory({ defaultProvider: "local-provider", defaultModel: "local" });
    const resourceLoader = new DefaultResourceLoader({
      cwd: dir, agentDir: dir, settingsManager, noExtensions: true,
      extensionFactories: [pi => {
        pi.on("tool_call", () => (prompt === "blocked" ? { block: true, terminate: true, reason: "denied" } : undefined));
        pi.registerCommand("later", {
          async handler(args, ctx) {
            pi.sendMessage({ customType: "sample", content: "check", display: false }, { triggerTurn: true });
            await secondRequest.promise;
            if (args === "wait") await ctx.waitForIdle();
          },
        });
      }],
    });
    await resourceLoader.reload();
    const { session } = await createAgentSession({
      cwd: dir, agentDir: dir, authStorage, modelRegistry, settingsManager, resourceLoader,
      sessionManager: SessionManager.inMemory(dir),
      customTools: [{
        name: "inspect", label: "inspect", description: "inspect", parameters: Type.Object({}),
        async execute() {
          seen.executed++;
          return { content: [{ type: "text", text: "output" }], details: {}, terminate: prompt === "terminate" };
        },
      }],
    });
    t.after(() => session.dispose());

    const log = t.mock.method(console, "log", () => {});
    const error = t.mock.method(console, "error", () => {});
    await runPrintMode(session, { mode: "text", messages: [prompt] });
    const out = log.mock.calls.map(call => call.arguments[0]);
    const err = error.mock.calls.map(call => call.arguments[0]);
    secondReply.resolve();
    await session.agent.waitForIdle();

    assert.deepEqual({ out, err, ...seen }, { out: printed, err: [], executed, requests });
  });
}
