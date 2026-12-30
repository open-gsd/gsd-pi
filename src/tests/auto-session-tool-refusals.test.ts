import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxToolCall, getCurrentTools } from "@gsd/pi-ai";
import { Type } from "@sinclair/typebox";
import { createAgentSession } from "../../packages/gsd-agent-core/src/sdk.js";
import { AuthStorage } from "@gsd/pi-coding-agent/core/auth-storage.js";
import { DefaultResourceLoader, ModelRegistry, SessionManager, SettingsManager, type ExtensionAPI } from "@gsd/pi-coding-agent";
import { startAuto } from "../resources/extensions/gsd/auto.js";
import { autoSession } from "../resources/extensions/gsd/auto-runtime-state.js";
import { registerHooks } from "../resources/extensions/gsd/bootstrap/register-hooks.js";
import { readOpenAutoPause } from "../resources/extensions/gsd/db/writers/auto-pauses.js";
import { closeDatabase, openDatabase } from "../resources/extensions/gsd/gsd-db.js";
import { makeTempRepo } from "../resources/extensions/gsd/tests/test-utils.js";
import { approvedProject } from "../resources/extensions/gsd/tests/helpers/approved-project.ts";

async function autoFixture(t: TestContext, unit: string, registered: string[], step = false) {
  const dir = makeTempRepo("auto-tools-");
  const previous = process.cwd();
  // Resume reloads bundled resources. Stub only that sync inside the fixture.
  const vars = ["GSD_PKG_ROOT", "GSD_HOME", "GSD_CODING_AGENT_DIR", "PI_GSD_FULL_TOOLS"];
  const saved = vars.map(key => process.env[key]);
  process.env.GSD_PKG_ROOT = dir;
  process.env.GSD_HOME = join(dir, ".gsd-home");
  process.env.GSD_CODING_AGENT_DIR = join(dir, ".gsd-home", "agent");
  delete process.env.PI_GSD_FULL_TOOLS;
  mkdirSync(join(dir, "dist"));
  writeFileSync(join(dir, "dist", "resource-loader.js"), "exports.initResources = () => {};");
  process.chdir(dir);
  mkdirSync(join(dir, ".gsd"));
  approvedProject(dir);
  writeFileSync(join(dir, "notes.md"), "ready");
  autoSession.reset();
  t.after(() => {
    autoSession.reset();
    closeDatabase();
    vars.forEach((key, i) => {
      if (saved[i] === undefined) delete process.env[key];
      else process.env[key] = saved[i];
    });
    process.chdir(previous);
    rmSync(dir, { recursive: true, force: true });
  });
  assert.ok(openDatabase(join(dir, ".gsd", "gsd.db")));
  const authStorage = AuthStorage.inMemory();
  const registry = await ModelRegistry.inMemory(authStorage);
  const answers: string[][] = [];
  let cuts = 0;
  const offers: string[][] = [];
  registry.registerProvider("fixture", {
    authMode: "externalCli", api: "auto-fixture", baseUrl: "local://fixture", isReady: () => true,
    models: [{
      id: "local", name: "local", reasoning: false, input: ["text"],
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 1024,
    }],
    streamSimple(_model, context) {
      offers.push(getCurrentTools(context.messages).map(tool => tool.name));
      const calls = answers.shift()?.map(name => fauxToolCall(name, name === "read" ? { path: "notes.md", limit: offers.length } : {}));
      const stream = createAssistantMessageEventStream();
      const reason = calls ? "toolUse" : cuts > 0 ? "length" : "stop";
      if (reason === "length") cuts--;
      stream.push({ type: "done", reason, message: fauxAssistantMessage(calls ?? "Done", { stopReason: reason }) });
      return stream;
    },
  });
  await registry.refresh({ allowNetwork: false });
  const settingsManager = SettingsManager.inMemory({ defaultProvider: "fixture", defaultModel: "local" });
  let pi!: ExtensionAPI;
  const resourceLoader = new DefaultResourceLoader({
    cwd: dir, agentDir: dir, settingsManager, noExtensions: true,
    extensionFactories: [(api) => {
      pi = api;
      registerHooks(api, []);
    }],
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd: dir, agentDir: dir, authStorage, modelRegistry: registry, settingsManager, resourceLoader,
    sessionManager: SessionManager.inMemory(dir),
    customTools: registered.map(name => ({
      name, label: name, description: name, parameters: Type.Object({}),
      execute: async () => ({ content: [], details: undefined }),
    })),
  });
  t.after(() => session.dispose());
  const results: string[] = [];
  session.subscribe(event => {
    if (event.type === "tool_execution_end") {
      results.push(event.isError ? event.result.content[0].text : event.toolName);
    }
  });
  return async (script: string[][], cutReplies = 0) => {
    cuts = cutReplies;
    if (autoSession.paused) {
      // Exercise the /gsd next and /gsd auto resume path. The fixture has
      // no queued units, so the next unit is supplied below.
      const ctx = session.extensionRunner.createCommandContext();
      const notices: string[] = [];
      t.mock.method(ctx.ui, "notify", (message: string) => notices.push(message));
      await startAuto(ctx, pi, dir, false, { step });
      assert.ok(notices.includes(step ? "Step-mode resumed." : "Auto-mode resumed."), notices.join(" | "));
      assert.equal(readOpenAutoPause(), null);
    }
    autoSession.active = true;
    autoSession.paused = false;
    autoSession.stepMode = step;
    autoSession.basePath = dir;
    autoSession.originalBasePath = dir;
    autoSession.currentUnit = { type: unit, id: "M001", startedAt: Date.now() };
    offers.length = results.length = 0;
    answers.push(...script);
    await session.prompt("Run the step");
    await session.agent.waitForIdle();
    assert.deepEqual(results, script.flat().map(name => name === "read" ? "read" : `Tool ${name} not found`));
    assert.ok(offers.length >= script.length);
    const hidden = new Set(script.flat().filter(name => name !== "read"));
    for (const names of offers) {
      assert.ok(names.includes("read"));
      for (const name of hidden) assert.ok(!names.includes(name), name);
    }
    for (const name of ["bash", ...registered]) {
      assert.ok(pi.getAllTools().some(tool => tool.name === name), name);
    }
    const pause = readOpenAutoPause();
    assert.equal(autoSession.paused, !!pause);
    return pause?.pauseReason;
  };
}

for (const [unit, name, step] of [
  ["plan-milestone", "subagent", false],
  ["validate-milestone", "bash", true],
  ["execute-task", "gsd_capture_resolve", false],
  ["validate-milestone", "mcp__project__capture_thought", true],
] as const) {
  test(`${unit} pauses on the third response requesting withheld ${name}`, async t => {
    const run = await autoFixture(t, unit, name === "bash" ? [] : [name], step);
    for (let turn = 0; turn < 2; turn++) {
      const batch = turn === 0 ? [name] : Array(8).fill(name);
      const reason = await run([batch, ["read"], [name], ["read"], [name]]);
      assert.ok(reason?.includes(name));
      assert.match(reason ?? "", /recovery:deterministic-policy\/stop/);
      assert.match(reason ?? "", /to try again\. If it happens again, report it\./);
      assert.doesNotMatch(reason ?? "", /change .*instructions/i);
      assert.doesNotMatch(reason ?? "", /registration/i);
      assert.deepEqual(reason?.match(/\/gsd (auto|next)/g), [step ? "/gsd next" : "/gsd auto"]);
    }
  });
}

test("unregistered typos and foreign names leave productive work running", async t => {
  const run = await autoFixture(t, "execute-task", []);
  const names = ["Bash", "read_file", "gsd_task_compelte", "mcp__other__bash"];
  const script = names.flatMap(name => [[name], ["read"], [name], ["read"], [name], ["read"]]);
  assert.equal(await run(script), undefined);
});

test("an unregistered workflow name gets registration advice", async t => {
  const run = await autoFixture(t, "execute-task", []);
  const name = "mcp__workflow__gsd_capture_thought";
  const foreign = "mcp__other__gsd_lookup";
  const reason = await run([
    [foreign], ["read"], [foreign], ["read"], [foreign], ["read"],
    [name], ["read"], [name], ["read"], [name],
  ]);
  assert.ok(reason?.includes(name));
  assert.match(reason ?? "", /recovery:tool-unavailable\/retry/);
  assert.match(reason ?? "", /check .*registration/i);
  assert.doesNotMatch(reason ?? "", /change .*instructions/i);
});

test("auto mode pauses on the output limit without a recorded Task result", async t => {
  const run = await autoFixture(t, "execute-task", []);
  assert.match(await run([], 4) ?? "", /length-halt/);
});

test("auto mode pauses a plan-slice unit after the output limit budget is exhausted", async t => {
  const run = await autoFixture(t, "plan-slice", []);
  const reason = await run([], 4) ?? "";
  assert.match(reason, /length-halt/);
  assert.doesNotMatch(reason, /dedicated recovery classification/);
});
