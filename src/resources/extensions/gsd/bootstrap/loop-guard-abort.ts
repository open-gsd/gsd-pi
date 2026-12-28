import type { ExtensionAPI, ExtensionContext } from "@gsd/pi-coding-agent";

import { logWarning } from "../workflow-logger.js";

/**
 * Turn-abort escalation for the tool-call loop guard (#2877).
 *
 * A loop-guard block is normally returned to the model as an error toolResult.
 * Observed in the field: a model that ignores that signal re-issues the
 * blocked tool 425+ times in one turn (~24 minutes of unbounded cost) because
 * nothing ever ends the turn. When `checkToolCallLoop` flags a block as
 * `escalate` (a repeat block of the same tool after a new model response —
 * see tool-call-loop-guard.ts), this module ends the turn through the
 * sanctioned pause path instead: `pauseAuto(..., "machine_fixable",
 * { abortActiveTurn: true })` aborts the agent turn, closes the unit into the
 * pause/repair state (auto_pauses row + cancelled unit end), and shows the
 * resume command for the current mode. The guard passes its reason via
 * PauseAutoOptions.loopGuard without an ErrorContext, so the
 * unit resolves as a bare pause-origin cancellation.
 *
 * Auto-mode only: interactive sessions have no unit to land in a repair
 * state, so they keep the plain block-as-error behavior.
 */

let abortInFlight = false;

/** Reset the one-shot guard. Call at agent turn boundaries. */
export function resetLoopGuardAbortGuard(): void {
  abortInFlight = false;
}

/**
 * Abort the active auto-mode unit turn because the loop guard blocked the
 * same tool again after an explicit refusal. Returns true when the sanctioned
 * pause ran; false leaves the caller with the plain block-as-error result.
 */
export async function maybeAbortAutoUnitForLoopGuard(
  ctx: ExtensionContext | undefined,
  pi: ExtensionAPI | undefined,
  toolName: string,
  blockReason: string,
  kind: "loop" | "forbidden" | "missing",
): Promise<boolean> {
  const { isAutoActive } = await import("../auto-runtime-state.js");
  if (!isAutoActive()) return false;
  if (abortInFlight) return false;
  abortInFlight = true;

  const reason = kind === "missing"
    ? `${blockReason}. This step repeatedly requested an unavailable tool.`
    : `Tool loop guard escalation: "${toolName}" was refused again after an explicit refusal. ${blockReason}`;
  const remediation = kind === "missing"
    ? "Check the tool registration or reconnect the workflow server."
    : kind === "forbidden"
      ? "Change the step instructions to use an allowed tool."
      : "Check the repeated call and change the step instructions or the loop limit.";

  try {
    const { pauseAuto } = await import("../auto.js");
    await pauseAuto(ctx, pi, "machine_fixable", undefined, {
      abortActiveTurn: true,
      loopGuard: { reason, remediation },
    });
  } catch (err) {
    abortInFlight = false;
    logWarning(
      "engine",
      `loop-guard turn abort failed: ${err instanceof Error ? err.message : String(err)}`,
      { file: "bootstrap/loop-guard-abort.ts" },
    );
    // Fall back to the plain block-as-error result; the turn keeps today's
    // behavior instead of dying on a failed pause.
    return false;
  }
  return true;
}
