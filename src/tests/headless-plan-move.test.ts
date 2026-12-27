import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import lockfile from "proper-lockfile";
import { RpcClient } from "@gsd/agent-modes/modes/rpc/rpc-client.js";
import { parseHeadlessArgs, runHeadless } from "../headless.js";
import { registerHooks } from "../resources/extensions/gsd/bootstrap/register-hooks.js";
import { registerGSDCommand } from "../resources/extensions/gsd/commands/index.js";
import { _setFlatPhaseMigrationBoundaryForTest, flatPhaseMigrationLockTarget } from "../resources/extensions/gsd/flat-phase-migration.js";
import { closeDatabase } from "../resources/extensions/gsd/gsd-db.js";
import { makeProject, put } from "../resources/extensions/gsd/tests/helpers/stuck-project.js";

test("registration consumes both headless signals even if setup fails before session start", (t) => {
  const env = process.env;
  t.after(() => { process.env = env; });
  process.env = { ...env, GSD_HEADLESS: "1", GSD_HEADLESS_COMMAND: "command", GSD_HEADLESS_MOVE: "move" };
  assert.throws(() => registerGSDCommand({
    registerCommand() { throw new Error("registration stopped"); },
  } as never), /registration stopped/);
  assert.equal(process.env.GSD_HEADLESS_COMMAND, undefined);
  assert.equal(process.env.GSD_HEADLESS_MOVE, undefined);
});

test("headless status retries a child that already exited with code zero before answering", { timeout: 30_000 }, async (t) => {
  const base = makeProject(t);
  process.chdir(base);
  closeDatabase();
  const rpc = RpcClient.prototype;
  const starts = t.mock.method(rpc, "start", async function (this: RpcClient) {
    Reflect.set(this, "process", Object.assign(new EventEmitter(), { exitCode: 0 }));
  });
  t.mock.method(rpc, "init", async () => { throw new Error("child exited"); });
  t.mock.method(rpc, "stop", async () => {});
  const prompts = t.mock.method(rpc, "prompt", async () => {});
  t.mock.method(process, "exit", (code: number) => { throw new Error(`exit ${code}`); });

  const args = ["node", "gsd", "headless", "status", "--max-restarts", "1", "--timeout", "0"];
  await assert.rejects(runHeadless(parseHeadlessArgs(args)), { message: "exit 1" });
  assert.equal(starts.mock.callCount(), 2);
  assert.equal(prompts.mock.callCount(), 0);
});

// Run the real startup hook and migration. Advance the RPC readiness deadline
// at a known point in the move instead of sleeping for ten seconds.
for (const scenario of ["slow move", "failed move", "child exit", "exit before deadline", "foreign lock", "hung extension", "ready without end notice"] as const) {
  test(`headless status during startup: ${scenario}`, { timeout: 30_000 }, async (t) => {
    let release: (() => Promise<void>) | undefined;
    t.after(() => release?.());
    const base = makeProject(t);
    process.chdir(base);
    put(base, ".gsd/milestones/M001/note.md");
    closeDatabase();
    const target = flatPhaseMigrationLockTarget(base);
    const foreign = scenario === "foreign lock";
    const moving = !foreign && scenario !== "hung extension";
    const died = scenario === "child exit" || scenario === "exit before deadline";
    const child = new EventEmitter();
    const order: string[] = [];
    const env = process.env;
    t.after(() => { process.env = env; });
    let stderr = "";
    t.mock.method(process.stderr, "write", (text: string, cb?: () => void) => {
      stderr += text;
      cb?.();
      return true;
    });
    t.mock.method(process, "exit", (code: number) => { throw new Error(`exit ${code}`); });

    const rpc = RpcClient.prototype;
    let moveSignal: string | undefined;
    t.mock.method(rpc, "start", async function (this: RpcClient) {
      process.env = { ...env, ...this["options"].env };
      moveSignal = registerGSDCommand({ registerCommand() {} } as never);
      Reflect.set(this, "process", child);
    });
    t.mock.method(rpc, "init", async () => {});
    t.mock.method(rpc, "stop", async () => { order.push("stop"); });
    t.mock.method(rpc, "prompt", async function (this: RpcClient, command: string) {
      order.push(command);
      if (moving && existsSync(target + ".lock")) order.push("still moving");
      this["handleLine"](JSON.stringify({ type: "extension_ui_request", method: "setStatus",
        statusKey: this["options"].env!.GSD_HEADLESS_COMMAND + ":complete" }));
    });

    const deadline = Promise.withResolvers<boolean>();
    if (foreign) {
      release = await lockfile.lock(target, { realpath: false });
      const lock = lockfile.lock;
      t.mock.method(lockfile, "lock", (path: string, options: object) => {
        if (path !== target) return lock(path, options);
        deadline.resolve(false);
        return lock(path, { ...options, retries: 0 });
      });
    }
    _setFlatPhaseMigrationBoundaryForTest((step, path) => {
      if (step !== "before-remove" || path !== join(base, ".gsd/phases")) return;
      _setFlatPhaseMigrationBoundaryForTest(null);
      if (scenario === "exit before deadline") {
        // The RPC waiter resolves false on child exit as well as on timeout.
        Reflect.set(child, "exitCode", 7);
        child.emit("exit", 7);
      }
      deadline.resolve(false);
      if (scenario === "child exit") setImmediate(() => child.emit("exit", 7));
      if (scenario === "failed move") throw new Error("disk full");
    });
    t.after(() => _setFlatPhaseMigrationBoundaryForTest(null));

    let startup: Promise<void> | undefined;
    let failure: unknown;
    const notices: string[] = [];
    const waits: number[] = [];
    t.mock.method(rpc, "waitForEvent", function (this: RpcClient, type: string, ms: number) {
      assert.equal(type, "extensions_ready");
      waits.push(ms);
      if (waits.length === 2) {
        assert.equal(existsSync(target + ".lock"), false);
        return startup!.then(() => scenario !== "failed move");
      }
      if (scenario === "hung extension") return Promise.resolve(false);
      const notify = (message: string) => {
        notices.push(message);
        this["handleLine"](JSON.stringify({ type: "extension_ui_request", method: "notify", message }));
      };
      if (scenario === "ready without end notice") {
        notify(this["options"].env!.GSD_HEADLESS_MOVE + ":start");
        startup = new Promise<void>(resolve => setImmediate(() => {
          this["handleLine"](JSON.stringify({ type: "extensions_ready" }));
          resolve();
        }));
        // Bound a regression even with the command deadline disabled.
        const watchdog = setTimeout(() => child.emit("exit", 7), 1000);
        t.after(() => clearTimeout(watchdog));
        return Promise.resolve(false);
      }
      const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<void>>();
      registerHooks({ on: (event: string, handler: never) => handlers.set(event, handler) } as never, [], moveSignal);
      const noop = () => {};
      startup = handlers.get("session_start")!({}, {
        cwd: base, hasUI: false, model: null, setCompactionThresholdOverride: noop,
        ui: { notify, setStatus: noop, setWidget: noop, setWorkingMessage: noop, onTerminalInput: () => noop },
        modelRegistry: { setDisabledModelProviders: noop }, sessionManager: { getSessionId: () => null },
      }).catch(error => { failure = error; }).finally(() => deadline.resolve(false));
      return deadline.promise;
    });

    const args = ["node", "gsd", "headless", "status", "--max-restarts", "0", "--timeout", "0"];
    await assert.rejects(runHeadless(parseHeadlessArgs(args)), { message: died ? "exit 1" : "exit 0" });
    await startup;
    assert.deepEqual(waits, moving && !died ? [10_000, 10_000] : [10_000]);
    assert.deepEqual(order, died ? ["stop"] : ["/gsd status", "stop"], String(failure));
    if (scenario === "failed move") assert.match(notices.join("\n"), /disk full/);
    if (scenario === "slow move") {
      assert.ifError(failure);
      assert.ok(readdirSync(join(base, ".gsd/phases"), { recursive: true }).some(file => file.endsWith("ROADMAP.md")));
      assert.equal(existsSync(join(base, ".gsd/milestones.migrating")), false);
    }
    assert.equal(stderr.match(/waiting.*plan files/gi)?.length ?? 0, moving && scenario !== "exit before deadline" ? 1 : 0, stderr);
    assert.equal(stderr.includes("extensions not ready after 10s; sending command anyway"), !moving || scenario === "failed move");
  });
}
