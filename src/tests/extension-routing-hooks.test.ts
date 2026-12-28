import assert from "node:assert/strict";
import test from "node:test";
import { ALWAYS_PRESERVED_SHIM_TOOL_NAMES } from "@gsd/pi-ai";
import { createEventBus } from "../../packages/pi-coding-agent/src/core/event-bus.js";
import { createExtensionRuntime, loadExtensionFromFactory } from "../../packages/pi-coding-agent/src/core/extensions/loader.js";
import { ExtensionRunner } from "../../packages/pi-coding-agent/src/core/extensions/runner.js";
import type { ExtensionFactory, ToolInfo } from "../../packages/pi-coding-agent/src/core/extensions/types.js";
import type { ModelRegistry } from "../../packages/pi-coding-agent/src/core/model-registry.js";
import type { SessionManager } from "../../packages/pi-coding-agent/src/core/session-manager.js";
import { autoSession } from "../resources/extensions/gsd/auto-runtime-state.js";
import { registerHooks } from "../resources/extensions/gsd/bootstrap/register-hooks.js";

const tools = {
  selectedModelApi: "test",
  selectedModelProvider: "fixture",
  selectedModelId: "small",
  activeToolNames: ["read", "edit", "bash"],
  filteredTools: ["bash"],
};

async function loadHooks(...factories: ExtensionFactory[]) {
  const runtime = createExtensionRuntime();
  const bus = createEventBus();
  const cwd = process.cwd();
  const extensions = await Promise.all(factories.map((factory, i) =>
    loadExtensionFromFactory(factory, cwd, bus, runtime, `fixture-${i}`)));
  const runner = new ExtensionRunner(extensions, runtime, cwd, {} as SessionManager, {} as ModelRegistry);
  const errors: string[] = [];
  runner.onError(({ extensionPath, event }) => errors.push(`${extensionPath}: ${event}`));
  return { runtime, errors };
}

test("the runner returns GSD's adjustment for an active execute-task unit", async (t) => {
  const full = process.env.PI_GSD_FULL_TOOLS;
  delete process.env.PI_GSD_FULL_TOOLS;
  t.after(() => {
    if (full !== undefined) process.env.PI_GSD_FULL_TOOLS = full;
    autoSession.reset();
  });
  autoSession.active = true;
  autoSession.currentUnit = { type: "execute-task", id: "M001/S01/T01", startedAt: Date.now() };
  const activeToolNames = ["read", "gsd_task_complete", "gsd_slice_complete", "browser_click", "unrelated"];
  const { runtime, errors } = await loadHooks((pi) => registerHooks(pi, []));
  runtime.getAllTools = () => activeToolNames.map((name) => ({ name } as ToolInfo));
  const result = await runtime.emitAdjustToolSet({ ...tools, activeToolNames, filteredTools: [] });
  assert.deepEqual(errors, []);
  assert.deepEqual(result?.toolNames, ["read", "gsd_task_complete", ...ALWAYS_PRESERVED_SHIM_TOOL_NAMES]);
});

test("tool adjustments compose the first override, removals and deduplicated additions", async () => {
  const { runtime } = await loadHooks((pi) => {
    pi.on("adjust_tool_set", () => ({}));
    pi.on("adjust_tool_set", async () => ({ toolNames: ["read", "edit"] }));
  }, (pi) => {
    pi.on("adjust_tool_set", () => ({ toolNames: ["other"], removeTools: ["edit"], addTools: ["read", "extra"] }));
  });
  assert.deepEqual(await runtime.emitAdjustToolSet(tools), { toolNames: ["read", "extra"] });
});

test("a delta alone cannot restore tools filtered for the provider", async () => {
  const { runtime } = await loadHooks((pi) => {
    pi.on("adjust_tool_set", () => ({ removeTools: ["edit"], addTools: ["bash"] }));
  });
  assert.deepEqual(await runtime.emitAdjustToolSet(tools), { toolNames: ["read"] });
});

for (const [reason, handler] of [
  ["throw", () => { throw new Error("failed"); }],
  ["invalid list", () => ({ toolNames: ["read", 1] })],
  ["unknown field", () => ({ tools: ["read"] })],
] as const) {
  test(`tool adjustments report and ignore just the faulty listener (${reason})`, async () => {
    const { runtime, errors } = await loadHooks((pi) => {
      pi.on("adjust_tool_set", () => ({ toolNames: ["read"] }));
      pi.on("adjust_tool_set", handler as never);
      pi.on("adjust_tool_set", () => ({ addTools: ["extra"] }));
    });
    assert.deepEqual(await runtime.emitAdjustToolSet(tools), { toolNames: ["read", "extra"] });
    assert.deepEqual(errors, ["fixture-0: adjust_tool_set"]);
  });
}

test("a failed adjustment leaves provider filtering in effect", async () => {
  const { runtime, errors } = await loadHooks((pi) => {
    pi.on("adjust_tool_set", () => { throw new Error("failed"); });
  });
  assert.equal(await runtime.emitAdjustToolSet(tools), undefined);
  assert.deepEqual(errors, ["fixture-0: adjust_tool_set"]);
});

test("null and false defer to other tool listeners without reporting errors", async () => {
  const { runtime, errors } = await loadHooks((pi) => {
    pi.on("adjust_tool_set", () => null as never);
    pi.on("adjust_tool_set", () => false as never);
    pi.on("adjust_tool_set", () => ({ toolNames: ["edit"] }));
  });
  assert.deepEqual(await runtime.emitAdjustToolSet(tools), { toolNames: ["edit"] });
  assert.deepEqual(errors, []);
});

test("model routing skips failures and stops at the first valid choice", async () => {
  const { runtime, errors } = await loadHooks((pi) => {
    pi.on("before_model_select", () => undefined);
    pi.on("before_model_select", () => { throw new Error("failed"); });
    pi.on("before_model_select", () => ({ modelId: " " }));
  }, (pi) => {
    pi.on("before_model_select", async (event, ctx) => {
      assert.equal(event.type, "before_model_select");
      assert.equal(ctx.cwd, process.cwd());
      return { modelId: event.eligibleModels[1] };
    });
    pi.on("before_model_select", () => { throw new Error("unexpected call"); });
  });
  const result = await runtime.emitBeforeModelSelect({
    unitType: "execute-task", unitId: "M001/S01/T01", eligibleModels: ["small", "large"],
    classification: { tier: "standard", reason: "test", downgraded: false },
  });
  assert.deepEqual(result, { modelId: "large" });
  assert.deepEqual(errors, ["fixture-0: before_model_select", "fixture-0: before_model_select"]);
});
