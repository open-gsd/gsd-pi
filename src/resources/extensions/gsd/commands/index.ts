import type { ExtensionAPI, ExtensionCommandContext } from "@gsd/pi-coding-agent";

import { GSD_COMMAND_DESCRIPTION, getGsdArgumentCompletions } from "./catalog.js";

export type CommandAPI = ExtensionAPI & { onAutoStart?: (accepted: Promise<boolean>) => void };

export function registerGSDCommand(pi: ExtensionAPI): string | undefined {
  const signal = process.env.GSD_HEADLESS === "1" && process.env.GSD_HEADLESS_COMMAND;
  const moveSignal = process.env.GSD_HEADLESS === "1" ? process.env.GSD_HEADLESS_MOVE : undefined;
  delete process.env.GSD_HEADLESS_COMMAND;
  delete process.env.GSD_HEADLESS_MOVE;
  pi.registerCommand("gsd", {
    description: GSD_COMMAND_DESCRIPTION,
    getArgumentCompletions: getGsdArgumentCompletions,
    handler: async (args: string, ctx: ExtensionCommandContext) => {
      async function dispatch(context: ExtensionCommandContext, api: ExtensionAPI) {
        const { handleGSDCommand } = await import("./dispatcher.js");
        const { setStderrLoggingEnabled } = await import("../workflow-logger.js");
        const previousStderrSetting = setStderrLoggingEnabled(false);
        try {
          await handleGSDCommand(args, context, api);
        } finally {
          setStderrLoggingEnabled(previousStderrSetting);
        }
      }

      if (!signal) return dispatch(ctx, pi);
      const began = Date.now();
      const notices = new Set<string>();
      let failed = false;
      let requestedTurn = false;
      let blocked = false;
      let autoStart: Promise<boolean> | undefined;
      try {
        // A turn can be requested before isIdle() changes. Observe this invocation
        // only, without replacing the shared API or counting startup notices.
        const api: CommandAPI = Object.create(pi);
        api.onAutoStart = accepted => { autoStart = accepted; };
        api.sendUserMessage = (...args) => { requestedTurn = true; pi.sendUserMessage(...args); };
        api.sendMessage = (message, options) => {
          requestedTurn ||= !!options?.triggerTurn;
          blocked ||= message.customType === "gsd-command-block";
          return pi.sendMessage(message, options);
        };
        const ui: ExtensionCommandContext["ui"] = Object.create(ctx.ui);
        ui.notify = (message, type) => {
          notices.add(type ?? "info");
          failed ||= type === "error";
          ctx.ui.notify(message, type);
        };
        await dispatch(Object.create(ctx, { ui: { value: ui } }), api);
      } catch (error) {
        failed = true;
        ctx.ui.notify(error instanceof Error ? error.message : String(error), "error");
      }
      if (autoStart && !(await autoStart)) failed = true;
      // Restored workers have PIDs but no local child handles.
      const { getWorkerStatuses } = await import("../parallel-orchestrator.js");
      await Promise.all(getWorkerStatuses().map(async ({ process: child, state, startedAt }) => {
        if (!child) {
          failed ||= state === "error" && startedAt >= began;
          return;
        }
        if (child.exitCode === null && child.signalCode === null) {
          await new Promise<void>(resolve => child.once("exit", () => resolve()));
        }
        failed ||= child.exitCode !== 0;
      }));
      const { isAutoActive, isAutoStartPending } = await import("../auto.js");
      if (blocked || requestedTurn || !ctx.isIdle() || ctx.hasPendingMessages() || isAutoActive() || isAutoStartPending()) return;
      // Only warnings: most likely nothing was done.
      const refused = notices.size === 1 && notices.has("warning");
      // Clear a reserved, never displayed status. RPC sends this after the answer.
      ctx.ui.setStatus(`${signal}:${failed ? "error" : refused ? "warning" : "complete"}`, undefined);
    },
  });
  return moveSignal;
}
