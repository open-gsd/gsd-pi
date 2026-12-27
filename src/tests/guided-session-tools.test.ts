import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createAssistantMessageEventStream, fauxAssistantMessage, getCurrentTools } from "@gsd/pi-ai";
import { Type } from "@sinclair/typebox";
import { createAgentSession } from "../../packages/gsd-agent-core/src/sdk.js";
import { AuthStorage } from "../../packages/pi-coding-agent/src/core/auth-storage.js";
import { ModelRegistry } from "../../packages/pi-coding-agent/src/core/model-registry.js";
import { DefaultResourceLoader } from "../../packages/pi-coding-agent/src/core/resource-loader.js";
import { SessionManager } from "../../packages/pi-coding-agent/src/core/session-manager.js";
import { SettingsManager } from "../../packages/pi-coding-agent/src/core/settings-manager.js";
import type { ExtensionAPI, ExtensionContext } from "../../packages/pi-coding-agent/src/core/extensions/types.js";
import { createAutoStartupOwnership } from "../resources/extensions/gsd/auto/startup-ownership.js";
import { registerHooks } from "../resources/extensions/gsd/bootstrap/register-hooks.js";
import { _dispatchWorkflowForTest } from "../resources/extensions/gsd/guided-flow.js";
import { loadPrompt } from "../resources/extensions/gsd/prompt-loader.js";

const workflowTools = [
  "gsd_plan_slice", "gsd_summary_save", "gsd_milestone_generate_id", "gsd_milestone_set_dependencies",
  "gsd_requirement_save", "gsd_decision_save", "gsd_milestone_reorder", "gsd_milestone_park", "gsd_skip_slice",
];

for (const behavior of ["healthy", "throwing", "null-returning"]) {
  test(`guided planning restores chat, queue and rethink request tools with a ${behavior} listener`, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "guided-tools-"));
    const previous = process.cwd();
    const vars = ["GSD_HOME", "GSD_WORKFLOW_PATH", "GSD_GUIDED_MCP_BLOCKING", "PI_GSD_FULL_TOOLS"];
    const saved = vars.map((key) => process.env[key]);
    t.after(() => {
      process.chdir(previous);
      vars.forEach((key, i) => {
        if (saved[i] === undefined) delete process.env[key];
        else process.env[key] = saved[i];
      });
      rmSync(dir, { recursive: true, force: true });
    });
    process.chdir(dir);
    process.env.GSD_HOME = dir;
    process.env.GSD_WORKFLOW_PATH = join(dir, "workflow.md");
    process.env.GSD_GUIDED_MCP_BLOCKING = "0";
    delete process.env.PI_GSD_FULL_TOOLS;
    writeFileSync(process.env.GSD_WORKFLOW_PATH, "# Workflow");
    mkdirSync(join(dir, ".gsd"));
    writeFileSync(join(dir, ".gsd", "PREFERENCES.md"), "---\nmodels:\n  planning: fixture/plan\n---\n");

    const requests: string[][] = [];
    const authStorage = AuthStorage.inMemory();
    const registry = await ModelRegistry.inMemory(authStorage);
    registry.registerProvider("fixture", {
      authMode: "externalCli", api: "guided-fixture", baseUrl: "local://fixture", isReady: () => true,
      models: ["chat", "plan"].map((id) => ({
        id, name: id, reasoning: false, input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 1024,
      })),
      streamSimple(_model, context) {
        requests.push(getCurrentTools(context.messages).map((tool) => tool.name).sort());
        const stream = createAssistantMessageEventStream();
        stream.push({ type: "done", reason: "stop", message: fauxAssistantMessage("Done") });
        return stream;
      },
    });
    await registry.refresh({ allowNetwork: false });
    const settingsManager = SettingsManager.inMemory({ defaultProvider: "fixture", defaultModel: "chat" });
    let pi!: ExtensionAPI;
    const resourceLoader = new DefaultResourceLoader({
      cwd: dir, agentDir: dir, settingsManager, noExtensions: true,
      extensionFactories: [(api) => {
        pi = api;
        // Keep GSD's real adjustment without starting unrelated session and turn lifecycle handlers.
        registerHooks({
          getAllTools: () => api.getAllTools(),
          on(event, handler) {
            if (event === "adjust_tool_set") return api.on(event, handler);
            return () => {};
          },
        } as ExtensionAPI, []);
        api.on("adjust_tool_set", () => {
          if (behavior === "throwing") throw new Error("fixture failure");
          if (behavior === "null-returning") return null as never;
        });
      }],
    });
    await resourceLoader.reload();
    const { session } = await createAgentSession({
      cwd: dir, agentDir: dir, authStorage, modelRegistry: registry, settingsManager, resourceLoader,
      sessionManager: SessionManager.inMemory(dir),
      customTools: workflowTools.map((name) => ({
        name, label: name, description: name, parameters: Type.Object({}),
        execute: async () => ({ content: [], details: undefined }),
      })),
    });
    t.after(() => session.dispose());
    const original = pi.getActiveTools().sort();
    for (const name of workflowTools) assert.ok(original.includes(name), name);
    const ctx = session.extensionRunner.createContext();
    const sent = await _dispatchWorkflowForTest(pi, "Plan a slice", "gsd-run", ctx, "plan-slice", {
      basePath: dir, deps: { getDispatchReadinessError: () => null },
    });
    assert.equal(sent, true);
    assert.equal(session.model?.id, "plan");
    await session.agent.waitForIdle();
    await session.prompt("What can we do next?");
    for (const name of ["queue", "rethink"]) {
      const content = loadPrompt(name, {
        preamble: "One milestone", existingMilestonesContext: "M001", inlinedTemplates: "",
        rethinkData: "M001", commitInstruction: "",
      });
      await session.sendCustomMessage({ customType: `gsd-${name}`, content, display: false }, { triggerTurn: true });
    }
    assert.equal(requests.length, 4);
    assert.ok(requests[0].includes("gsd_plan_slice"), requests[0].join(","));
    assert.deepEqual(requests.slice(1), [original, original, original]);
  });
}

for (const outcome of ["cancel", "throw"]) {
  test(`guided dispatch restores the user's tools when model selection does not finish (${outcome})`, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "guided-early-return-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const original = ["read", "gsd_summary_save"];
    let active = original;
    const pi = {
      getActiveTools: () => [...active],
      setActiveTools: (tools: string[]) => { active = tools; },
    } as ExtensionAPI;
    let current = true;
    const scope = createAutoStartupOwnership(() => current);
    const dispatch = () => scope.run(() => _dispatchWorkflowForTest(
      pi, "Plan a slice", "gsd-run", {} as ExtensionContext, "plan-slice", {
        basePath: dir,
        deps: {
          loadPreferences: () => undefined,
          selectModel: async () => {
            pi.setActiveTools(["read"]);
            if (outcome === "throw") throw new Error("selection failed");
            current = false;
            scope.cancel();
            return { routing: null, appliedModel: null };
          },
        },
      },
    ));
    if (outcome === "throw") await assert.rejects(dispatch, /selection failed/);
    else assert.equal(await dispatch(), false);
    assert.deepEqual(active, original);
  });
}
