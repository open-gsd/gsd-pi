import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { SessionManager } from "../../../../../packages/pi-coding-agent/src/core/session-manager.ts";
import { CmuxClient } from "../../cmux/index.js";
import subagentExtension from "../index.js";
import { SubagentRunStore } from "../run-store.js";
import { getActiveWorkers, resetWorkerRegistry } from "../worker-registry.js";

const fixture = fileURLToPath(new URL("./fixtures/gated-fanout.cjs", import.meta.url));

function harness(t: TestContext, splits: boolean) {
  const cwd = mkdtempSync(join(tmpdir(), "gsd-fanout-cancel-"));
  const oldAgentDir = process.env.GSD_CODING_AGENT_DIR;
  const oldBin = process.env.GSD_BIN_PATH;
  process.env.GSD_CODING_AGENT_DIR = cwd;
  process.env.GSD_BIN_PATH = fixture;
  mkdirSync(join(cwd, ".gsd", "agents"), { recursive: true });
  writeFileSync(join(cwd, ".gsd", "agents", "fixture.md"), "---\nname: fixture\ndescription: local fixture\n---\n");
  resetWorkerRegistry();
  t.after(() => {
    if (oldAgentDir === undefined) delete process.env.GSD_CODING_AGENT_DIR;
    else process.env.GSD_CODING_AGENT_DIR = oldAgentDir;
    if (oldBin === undefined) delete process.env.GSD_BIN_PATH;
    else process.env.GSD_BIN_PATH = oldBin;
    resetWorkerRegistry();
    rmSync(cwd, { recursive: true, force: true });
  });
  const calls: string[] = [];
  const client = {
    getConfig: () => ({ splits }),
    createGridLayout: async () => { calls.push("grid"); return []; },
    createSplit: async () => { calls.push("split"); return null; },
    sendSurface: async () => { calls.push("send"); return false; },
    sendInterrupt: async () => { calls.push("interrupt"); return true; },
  } as unknown as CmuxClient;
  t.mock.method(CmuxClient, "fromPreferences", () => client);
  let tool: any;
  subagentExtension({ on() {}, registerCommand() {}, registerTool(def: any) { tool = def; } } as any);
  const sessionManager = SessionManager.inMemory(cwd);
  const store = new SubagentRunStore(join(cwd, "subagent-runs"));
  const tasks = Array.from({ length: 5 }, (_, i) => ({ agent: "fixture", task: `slot-${i + 1} local fixture`, model: "selected-model" }));
  return {
    cwd, calls, store, tasks,
    execute: (params: Record<string, unknown>, signal: AbortSignal, update?: (partial: any) => void) =>
      tool.execute("cancel-probe", { action: "launch", ...params }, signal, update, { cwd, hasUI: false, sessionManager }),
  };
}

for (const splits of [false, true]) {
  test(`pre-canceled foreground fanout claims no workers and no panes (cmux=${splits})`, async t => {
    const h = harness(t, splits);
    const signal = AbortSignal.abort();
    const updates: any[] = [];
    await h.execute({ tasks: h.tasks }, signal, partial => updates.push(structuredClone(partial)));
    const record = h.store.list()[0];
    assert.ok(record);
    assert.deepEqual(h.calls, [], "no cmux command before dispatch");
    assert.deepEqual(getActiveWorkers(), [], "never promote already canceled slots");
    assert.equal(record.status, "interrupted");
    assert.ok(record.children.every(child => child.status === "interrupted" && child.pid === undefined && child.startedAt === undefined));
    assert.ok(updates.every(update => update.details.results.every((slot: any) => !slot.running)));
  });
}

test("a pre-canceled direct foreground child never acquires an OS PID", async t => {
  const h = harness(t, false);
  await assert.rejects(h.execute(h.tasks[0], AbortSignal.abort()), /aborted/);
  const record = h.store.list()[0];
  assert.ok(record);
  assert.equal(record.status, "interrupted");
  assert.equal(record.children[0].pid, undefined);
  assert.equal(existsSync(join(h.cwd, "started-1")), false);
});

test("pre-canceled cmux single keeps its structured interrupted result", async t => {
  const h = harness(t, true);
  const result = await h.execute(h.tasks[0], AbortSignal.abort());
  assert.equal(result.isError, true);
  assert.equal(result.details.results[0].stopReason, "aborted");
  const record = h.store.list()[0];
  assert.ok(record);
  assert.equal(record.status, "interrupted");
  assert.equal(record.children[0].pid, undefined);
  assert.deepEqual(h.calls, []);
});

test("canceling the first active slot before execution never promotes its queued siblings", async t => {
  const h = harness(t, false);
  const controller = new AbortController();
  await h.execute({ tasks: h.tasks }, controller.signal, () => controller.abort());
  const record = h.store.list()[0];
  assert.ok(record);
  assert.equal(record.status, "interrupted");
  assert.ok(record.children.every(child => child.status === "interrupted" && child.pid === undefined));
  assert.deepEqual(getActiveWorkers().map(worker => worker.index), [0], "only the already claimed worker existed");
});

test("real grid planner stops after cancellation of the first in-flight split", async t => {
  const controller = new AbortController();
  const client = new CmuxClient({ splits: true, surfaceId: "root" } as any);
  const calls: string[] = [];
  t.mock.method(client, "createSplitFrom", async (_source: string, direction: string) => {
    calls.push(direction);
    controller.abort();
    return "created";
  });
  const surfaces = await client.createGridLayout(4, controller.signal);
  assert.deepEqual(calls, ["right"]);
  assert.deepEqual(surfaces, ["created"]);
});


test("after four real local children start, cancellation never promotes the fifth slot", async t => {
  const h = harness(t, false);
  const controller = new AbortController();
  const execution = h.execute({ tasks: h.tasks }, controller.signal);
  try {
    const until = Date.now() + 10_000;
    while (![1, 2, 3, 4].every(slot => existsSync(join(h.cwd, `started-${slot}`)))) {
      if (Date.now() > until) throw new Error("local fixture children failed to start");
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    const before = h.store.list()[0];
    assert.deepEqual(before.children.map(c => c.status), ["running", "running", "running", "running", "queued"]);
    controller.abort();
    await execution;
    const after = h.store.list()[0];
    assert.equal(after.status, "interrupted");
    assert.ok(after.children.every(child => child.status === "interrupted"));
    assert.equal(after.children[4].pid, undefined);
    assert.equal(after.children[4].startedAt, undefined);
    assert.equal(existsSync(join(h.cwd, "started-5")), false);
    assert.equal(getActiveWorkers().some(worker => worker.index === 4), false);
  } finally {
    controller.abort();
    writeFileSync(join(h.cwd, "release-all"), "");
    await execution.catch(() => undefined);
  }
});

test("canceling during surface discovery does not issue new-split RPC", async t => {
  const controller = new AbortController();
  const client = new CmuxClient({ splits: true, surfaceId: "root" } as any);
  t.mock.method(client as any, "listSurfaceIds", async () => {
    controller.abort();
    return ["root"];
  });
  const commands: unknown[] = [];
  t.mock.method(client as any, "runAsync", async (args: unknown) => { commands.push(args); return null; });
  assert.equal(await client.createSplit("right", controller.signal), null);
  assert.deepEqual(commands, []);
});
