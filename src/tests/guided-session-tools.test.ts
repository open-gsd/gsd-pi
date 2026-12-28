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
import { BRAVE_TOOL_NAMES, registerNativeSearchHooks } from "../resources/extensions/search-the-web/native-search.js";

const workflowTools = [
  "gsd_plan_slice", "gsd_summary_save", "gsd_milestone_generate_id", "gsd_milestone_set_dependencies",
  "gsd_requirement_save", "gsd_decision_save", "gsd_milestone_reorder", "gsd_milestone_park", "gsd_skip_slice",
];

for (const { scenario, listener, claude, lateTool, outcome } of [
  { scenario: "healthy listener" },
  { scenario: "throwing listener", listener: "throw" },
  { scenario: "null-returning listener", listener: "null" },
  { scenario: "switch from Claude", claude: "chat" },
  { scenario: "switch to Claude", claude: "plan" },
  { scenario: "late tool", lateTool: true },
  { scenario: "late tool and failed step", lateTool: true, outcome: "fail" },
  { scenario: "late tool and cancelled step", lateTool: true, outcome: "cancel" },
]) {
  test(`guided planning preserves chat, queue and rethink request tools (${scenario})`, async (t) => {
    const searchKey = ["BRAVE", "API", "KEY"].join("_");
    const dir = mkdtempSync(join(tmpdir(), "guided-tools-"));
    const previous = process.cwd();
    const vars = ["GSD_HOME", "GSD_WORKFLOW_PATH", "GSD_GUIDED_MCP_BLOCKING", "PI_GSD_FULL_TOOLS", searchKey, "PREFER_BRAVE_SEARCH"];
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
    if (claude) {
      process.env[searchKey] = ["test", "search"].join("-");
      delete process.env.PREFER_BRAVE_SEARCH;
    }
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
        if (claude) {
          // Give the real search listener a Claude model while keeping both transports local.
          registerNativeSearchHooks({
            getActiveTools: () => api.getActiveTools(),
            setActiveTools: (names) => api.setActiveTools(names),
            on(event, handler) {
              if (event !== "model_select") return;
              api.on(event, (selection, ctx) => {
                const model = selection.model.id === claude
                  ? { ...selection.model, api: "anthropic-messages", provider: "anthropic" }
                  : selection.model;
                return handler({ ...selection, model }, ctx);
              });
            },
          });
        }
        api.on("adjust_tool_set", () => {
          if (listener === "throw") throw new Error("fixture failure");
          if (listener === "null") return null as never;
        });
      }],
    });
    await resourceLoader.reload();
    const { session } = await createAgentSession({
      cwd: dir, agentDir: dir, authStorage, modelRegistry: registry, settingsManager, resourceLoader,
      sessionManager: SessionManager.inMemory(dir),
      customTools: [...workflowTools, ...(claude ? BRAVE_TOOL_NAMES : [])].map((name) => ({
        name, label: name, description: name, parameters: Type.Object({}),
        execute: async () => ({ content: [], details: undefined }),
      })),
    });
    t.after(() => session.dispose());
    if (claude) {
      await session.extensionRunner.emit({ type: "model_select", model: session.model!, source: "restore" });
    }
    const original = pi.getActiveTools().sort();
    const expected = new Set(original);
    if (claude) {
      for (const name of BRAVE_TOOL_NAMES) {
        assert.equal(original.includes(name), claude === "plan");
        if (claude === "chat") expected.add(name);
        else expected.delete(name);
      }
    }
    if (lateTool) expected.add("late_tool");
    for (const name of workflowTools) assert.ok(original.includes(name), name);
    const ctx = session.extensionRunner.createContext();
    let current = true;
    const scope = createAutoStartupOwnership(() => current);
    const dispatch = () => scope.run(() => _dispatchWorkflowForTest(pi, "Plan a slice", "gsd-run", ctx, "plan-slice", {
      basePath: dir,
      deps: {
        getDispatchReadinessError() {
          if (lateTool) {
            pi.registerTool({
              name: "late_tool", label: "Late", description: "Late", parameters: Type.Object({}),
              execute: async () => ({ content: [], details: undefined }),
            });
            assert.ok(pi.getActiveTools().includes("late_tool"));
          }
          if (outcome === "cancel") {
            current = false;
            scope.cancel();
          }
          return null;
        },
      },
    }));
    if (outcome === "fail") {
      process.env.GSD_WORKFLOW_PATH = join(dir, "missing.md");
      await assert.rejects(dispatch, { code: "ENOENT" });
    } else {
      assert.equal(await dispatch(), outcome !== "cancel");
    }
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
    const sent = outcome === undefined;
    assert.equal(requests.length, sent ? 4 : 3);
    if (sent) assert.ok(requests[0].includes("gsd_plan_slice"), requests[0].join(","));
    for (const request of requests.slice(-3)) assert.deepEqual(request, [...expected].sort());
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
