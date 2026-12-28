// Exercise the registered command and the headless event loop without a provider.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerHooks } from "node:module";
import { test } from "node:test";
import { REFUSED_CALL_REASON } from "@opengsd/contracts";
import { RpcClient } from "@gsd/agent-modes/modes/rpc/rpc-client.js";
import type { ExtensionAPI, ExtensionCommandContext, RegisteredCommand } from "@gsd/pi-coding-agent";
import { type CommandAPI, registerGSDCommand } from "../resources/extensions/gsd/commands/index.js";
import { parseHeadlessArgs, runHeadless } from "../headless.js";

for (const [command, outcome, code] of [
  ["worktree remove foo", "warning", 1],
  ["undo", "warning", 0],
  ["ship --dry-run", "warning and answer", 0],
  ["parallel start", "early worker failure", 1],
  ["parallel status", "earlier worker failure", 0],
  ["db bind", "complete", 0],
  ["db bind", "error", 1],
  ["status", "complete", 0],
  ["status", "error", 1],
  ["status", "refused call", 1],
  ["auto", "refused call", 1],
  ["next", "refused call", 1],
  ["fast status", "throw", 1],
  ["brief", "turn", 1],
  ["scan", "custom turn", 1],
  ["auto", "active auto", 10],
  ["workflow resume", "pending auto", 10],
  ["auto", "refused start", 1],
  ["next --dry-run", "preview", 0],
  ["parallel start", "worker failure", 1],
  ["parallel status", "foreign worker", 0],
  ["db bind", "command block", 10],
  ["status", "fixed key", 1],
  ["workflow run", "no work", 1],
  ["fast status", "stalled stderr", 0],
] as const) {
  test(`headless ${command} waits for ${outcome}`, { timeout: 5000 }, async (t) => {
    const project = mkdtempSync(join(tmpdir(), "headless-command-"));
    t.after(() => rmSync(project, { recursive: true, force: true }));
    mkdirSync(join(project, ".gsd"));
    t.mock.method(process, "cwd", () => project);
    const hooks = registerHooks({
      resolve(specifier, context, next) {
        if (specifier === "./dispatcher.js" && context.parentURL?.includes("/gsd/commands/index.")) {
          return { shortCircuit: true, url: "data:text/javascript,export const handleGSDCommand = (args, ctx, pi) => ctx.run(pi, ctx)" };
        }
        if (specifier === "../auto.js" && context.parentURL?.includes("/gsd/commands/index.")) {
          return { shortCircuit: true, url: `data:text/javascript,export const isAutoActive = () => ${outcome === "active auto"}, isAutoStartPending = () => ${outcome === "pending auto"}` };
        }
        if (specifier === "../parallel-orchestrator.js" && context.parentURL?.includes("/gsd/commands/index.")) {
          const child = outcome === "worker failure" ? 'spawn(process.execPath, ["-e", "process.exit(1)"])' : "null";
          // A worker that ended before the handler looks has no process handle any more.
          const ended = outcome === "early worker failure" ? 'state: "error", startedAt: Date.now()' : outcome === "earlier worker failure" ? 'state: "error", startedAt: 1' : "";
          return { shortCircuit: true, url: `data:text/javascript,import {spawn} from "node:child_process"; export const getWorkerStatuses = () => [{pid: process.pid, process: ${child}, ${ended}}]` };
        }
        return next(specifier, context);
      },
    });
    t.after(() => hooks.deregister());
    let stderr = "";
    let commandSignal = "";
    t.mock.method(process.stderr, "write", (s: string, cb?: () => void) => {
      stderr += s;
      if (outcome !== "stalled stderr" || s) cb?.();
      return true;
    });
    t.mock.method(process, "exit", (n: number) => { throw new Error(`exit ${n}`); });
    const rpc = RpcClient.prototype;
    t.mock.method(rpc, "start", async () => {});
    t.mock.method(rpc, "stop", async () => {});
    t.mock.method(rpc, "init", async () => {});
    t.mock.method(rpc, "waitForEvent", async () => true);
    t.mock.method(rpc, "sendUIResponse", () => {});
    t.mock.method(rpc, "prompt", async function (this: RpcClient) {
      const emit = (event: object) => this["handleLine"](JSON.stringify(event));
      if (outcome === "fixed key") emit({ type: "extension_ui_request", method: "setStatus", statusKey: "gsd-headless-command:complete" });
      emit({ type: "extension_ui_request", method: "notify", message: "unrelated notice", notifyType: "error" });
      const pi = {
        registerCommand(_name: string, cmd: RegisteredCommand) { handler = cmd.handler; },
        sendUserMessage() {},
        async sendMessage(message: object) {
          emit({ type: "message_start", message });
          emit({ type: "message_end", message });
        },
      };
      let handler!: RegisteredCommand["handler"];
      const original = process.env;
      process.env = { ...original, ...this["options"].env };
      commandSignal = process.env.GSD_HEADLESS_COMMAND ?? "";
      t.after(() => { process.env = original; });
      registerGSDCommand(pi as unknown as ExtensionAPI);
      const ctx = {
        isIdle: () => true,
        hasPendingMessages: () => false,
        ui: {
          notify: (message: string, notifyType: string) =>
            emit({ type: "extension_ui_request", method: "notify", message, notifyType }),
          setStatus: (statusKey: string) => emit({ type: "extension_ui_request", method: "setStatus", statusKey }),
        },
        async run(api: CommandAPI, context: ExtensionCommandContext) {
          await Promise.resolve();
          if (outcome === "warning and answer") context.ui.notify("No evaluation yet", "warning");
          context.ui.notify("last line of answer", outcome === "error" || outcome === "fixed key" ? "error" : outcome === "warning" ? "warning" : "info");
          if (outcome === "refused start") api.onAutoStart?.(new Promise(resolve => setImmediate(() => resolve(false))));
          if (outcome === "active auto") api.onAutoStart?.(Promise.resolve(true));
          if (outcome === "command block") await api.sendMessage({ customType: "gsd-command-block", content: "Resolve Git conflicts first.", display: true });
          if (outcome === "no work") {
            for (const method of ["select", "input"]) emit({ type: "extension_ui_request", method, title: "Prompt" });
            context.ui.notify("Cancelled", "info");
          }
          if (outcome === "throw") throw new Error("command failed");
          if (outcome === "turn" || outcome === "refused call") api.sendUserMessage("start");
          if (outcome === "custom turn") await api.sendMessage({ customType: "test", content: "start", display: false }, { triggerTurn: true });
        },
      };
      try {
        await handler(command, ctx as unknown as ExtensionCommandContext);
      } catch (error) {
        // The session catches command exceptions instead of rejecting the RPC prompt.
        assert.equal((error as Error).message, "command failed");
      }
      if (outcome === "active auto" || outcome === "pending auto") emit({ type: "workflow_outcome", status: "blocked", exitCode: 10 });
      if (outcome === "refused call") {
        // Enough events for crash recovery to restart a normal failure.
        for (let i = 0; i < 7; i++) emit({ type: "tool_execution_start", toolName: "bash" });
        emit({ type: "execution_complete", status: "error", reason: REFUSED_CALL_REASON });
        emit({ type: "extension_ui_request", method: "setStatus", statusKey: "cleanup" });
      }
      if (outcome.endsWith("turn")) emit({ type: "execution_complete", status: "error" });
    });
    const args = ["node", "gsd", "headless", "--timeout", "2000", ...command.split(" ")];
    if (command === "next") args.push("--verbose");
    await assert.rejects(runHeadless(parseHeadlessArgs(args)), { message: `exit ${code}` });
    assert.match(stderr, /last line of answer/);
    assert.equal(stderr.split(REFUSED_CALL_REASON).length - 1, outcome === "refused call" ? 1 : 0);
    if (outcome === "refused call") assert.doesNotMatch(stderr, /Restarting/);
    if (outcome === "fixed key") assert.match(commandSignal, /^gsd-headless-command-.+/);
    assert.ok(!stderr.includes(commandSignal));
    if (outcome === "command block") assert.equal(stderr.split("Resolve Git conflicts first.").length, 2);
    const status = outcome === "no work" ? "no-work-deterministic" : code === 0 ? "complete" : code === 10 ? "blocked" : "error";
    assert.ok(stderr.includes(`Status: ${status}`), stderr);
  });
}
