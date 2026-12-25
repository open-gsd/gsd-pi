import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAssistantMessageEventStream, fauxAssistantMessage } from "@gsd/pi-ai";
import { AuthStorage } from "@gsd/pi-coding-agent/core/auth-storage.js";
import { ModelRegistry } from "@gsd/pi-coding-agent/core/model-registry.js";
import { SessionManager } from "@gsd/pi-coding-agent/core/session-manager.js";
import { SettingsManager } from "@gsd/pi-coding-agent/core/settings-manager.js";
import { formatNoModelsAvailableMessage } from "@gsd/pi-coding-agent/core/auth-guidance.js";
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  createCodingTools,
  createReadOnlyTools,
  createAgentSession,
} from "./sdk.ts";
import { AgentSession } from "./agent-session.ts";

describe("@gsd/agent-core sdk exports", () => {
  test("exports session factory and tool factories", () => {
    assert.equal(typeof createAgentSession, "function");
    assert.equal(typeof AgentSession, "function");
    assert.equal(typeof createCodingTools, "function");
    assert.equal(typeof createReadOnlyTools, "function");
  });

  test("createReadOnlyTools excludes mutating tools by default", () => {
    const tools = createReadOnlyTools("/tmp");
    const names = tools.map((tool) => tool.name);
    assert.ok(names.includes("read"));
    assert.ok(names.includes("grep"));
    assert.equal(names.includes("write"), false);
    assert.equal(names.includes("edit"), false);
  });
});

test("a signed-in CLI works as the saved default and picker choice without an API key", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gsd-cli-model-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const authStorage = AuthStorage.inMemory();
  const registry = await ModelRegistry.inMemory(authStorage);
  let ready = false;
  registry.registerProvider("test-cli", {
    authMode: "externalCli",
    api: "test-cli-stream",
    baseUrl: "local://test-cli",
    isReady: () => ready,
    settleReadiness: async () => { ready = true; },
    models: ["first", "second"].map((id) => ({
      id, name: id, reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      contextWindow: 8192, maxTokens: 1024,
    })),
    streamSimple(model, _context, options) {
      assert.equal(options?.apiKey, undefined);
      const stream = createAssistantMessageEventStream();
      stream.push({ type: "done", reason: "stop", message: fauxAssistantMessage(model.id) });
      return stream;
    },
  });
  await registry.refresh({ allowNetwork: false });
  const { session } = await createAgentSession({
    cwd: dir, agentDir: dir, authStorage, modelRegistry: registry,
    sessionManager: SessionManager.inMemory(),
    settingsManager: SettingsManager.inMemory({ defaultProvider: "test-cli", defaultModel: "first" }),
  });
  t.after(() => session.dispose());
  assert.equal(session.model?.id, "first");
  assert.equal(registry.getProviderAuthMode("test-cli"), "externalCli");
  const choice = registry.getAvailable().find((m) => m.provider === "test-cli" && m.id === "second");
  assert.ok(choice);
  await session.setModel(choice);
  assert.equal(session.model?.id, "second");
  const response = await session.agent.streamFunction(choice, { messages: [] });
  assert.deepEqual((await response.result()).content, [{ type: "text", text: "second" }]);
  ready = false;
  await assert.rejects(session.setModel(choice));
  await assert.rejects(async () => session.agent.streamFunction(choice, { messages: [] }), /CLI provider is unavailable/);
  ready = true;
  registry.setDisabledModelProviders(["test-cli"]);
  assert.equal(registry.hasConfiguredAuth(choice), false);
});

for (const { name, ready, savedId } of [
  { name: "signed out", ready: false, savedId: "first" },
  { name: "no longer listed", ready: true, savedId: "retired" },
]) {
  test(`a saved CLI model that is ${name} stays selected and is named at startup`, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "gsd-cli-unavailable-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const authStorage = AuthStorage.inMemory({ anthropic: { type: "api_key", key: "test-key" } });
    const registry = await ModelRegistry.inMemory(authStorage);
    registry.registerProvider("test-cli", {
      authMode: "externalCli",
      api: "test-cli-stream",
      baseUrl: "local://test-cli",
      isReady: () => ready,
      settleReadiness: async () => {},
      models: [{
        id: "first", name: "first", reasoning: false, input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 8192, maxTokens: 1024,
      }],
      streamSimple() { throw new Error("no provider calls in this test"); },
    });
    await registry.refresh({ allowNetwork: false });
    assert.ok(registry.getAvailable().some((m) => m.provider === "anthropic"));
    const settingsManager = SettingsManager.inMemory({ defaultProvider: "test-cli", defaultModel: savedId });
    const { session, modelFallbackMessage } = await createAgentSession({
      cwd: dir, agentDir: dir, authStorage, modelRegistry: registry,
      sessionManager: SessionManager.inMemory(), settingsManager,
    });
    t.after(() => session.dispose());
    assert.equal(session.model?.provider, "unknown");
    assert.equal(modelFallbackMessage, `Saved model test-cli/${savedId} is unavailable. Use /model to choose another model.`);
    assert.equal(settingsManager.getDefaultProvider(), "test-cli");
    assert.equal(settingsManager.getDefaultModel(), savedId);
  });
}

test("without a saved CLI model the startup message stays the generic one", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "gsd-no-models-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env };
  t.after(() => { process.env = env; });
  process.env = { PATH: env.PATH, HOME: dir, USERPROFILE: dir };
  const authStorage = AuthStorage.inMemory();
  const registry = await ModelRegistry.inMemory(authStorage);
  await registry.refresh({ allowNetwork: false });
  const { session, modelFallbackMessage } = await createAgentSession({
    cwd: dir, agentDir: dir, authStorage, modelRegistry: registry,
    sessionManager: SessionManager.inMemory(),
    settingsManager: SettingsManager.inMemory({ defaultProvider: "anthropic", defaultModel: "claude-sonnet-4-5" }),
  });
  t.after(() => session.dispose());
  assert.equal(session.model?.provider, "unknown");
  assert.equal(modelFallbackMessage, formatNoModelsAvailableMessage());
});
