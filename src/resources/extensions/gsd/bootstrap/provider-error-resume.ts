import { basename } from "node:path";

import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@gsd/pi-coding-agent";

import { getAutoDashboardData, startAuto, type AutoDashboardData } from "../auto.js";
import { resetTransientRetryState } from "./agent-end-recovery.js";
import { sendDesktopNotification } from "../notifications.js";

type AutoResumeSnapshot = Pick<AutoDashboardData, "active" | "paused" | "stepMode" | "basePath">;

export interface ProviderErrorResumeDeps {
  getSnapshot(): AutoResumeSnapshot;
  resetTransientRetryState(): void;
  startAuto(
    ctx: ExtensionCommandContext,
    pi: ExtensionAPI,
    base: string,
    verboseMode: boolean,
    options?: { step?: boolean },
  ): Promise<boolean>;
}

const defaultDeps: ProviderErrorResumeDeps = {
  getSnapshot: () => getAutoDashboardData(),
  resetTransientRetryState,
  startAuto,
};

/** The pause sent no notification, because auto-mode was about to resume. */
function notifyResumeFailed(basePath: string, detail: string): void {
  sendDesktopNotification("GSD", `Auto-mode paused: ${detail}`, "warning", "attention", basename(basePath) || undefined);
}

export async function resumeAutoAfterProviderDelay(
  pi: ExtensionAPI,
  ctx: ExtensionContext,
  deps: ProviderErrorResumeDeps = defaultDeps,
): Promise<"resumed" | "refused" | "already-active" | "not-paused" | "missing-base"> {
  const snapshot = deps.getSnapshot();

  if (snapshot.active) return "already-active";
  if (!snapshot.paused) return "not-paused";

  if (!snapshot.basePath) {
    ctx.ui.notify(
      "Provider error recovery delay elapsed, but no paused auto-mode base path was available. Leaving auto-mode paused.",
      "warning",
    );
    notifyResumeFailed("", "the automatic resume could not start.");
    return "missing-base";
  }

  // Reset provider-error retry state before restarting. Session-creation
  // timeout state intentionally survives delayed resumes so the bounded
  // auto-resume limit cannot be reset into an infinite pause/resume loop.
  deps.resetTransientRetryState();

  let accepted: boolean;
  try {
    accepted = await deps.startAuto(
      ctx as ExtensionCommandContext,
      pi,
      snapshot.basePath,
      false,
      { step: snapshot.stepMode },
    );
  } catch (err) {
    notifyResumeFailed(snapshot.basePath, `the automatic resume failed: ${err instanceof Error ? err.message : String(err)}`);
    throw err;
  }
  if (accepted) return "resumed";
  // A start that is refused tells the user why, but only in the terminal. Another start or a stop needs nobody.
  const now = deps.getSnapshot();
  if (now.paused && !now.active) notifyResumeFailed(snapshot.basePath, "the automatic resume was refused.");
  return "refused";
}
