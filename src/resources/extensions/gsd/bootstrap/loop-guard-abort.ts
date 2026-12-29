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
 * Only auto mode has a unit to pause. Outside auto mode register-hooks
 * checks the whole response for repeated refusals at turn_end.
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
    ? `${blockReason}. Check the tool registration or reconnect the workflow server.`
    : kind === "forbidden"
      ? `This step kept asking for "${toolName}", which it may not use.`
      : `Tool loop guard escalation: "${toolName}" was refused again after an explicit refusal. ${blockReason}`;

  try {
    const { pauseAuto } = await import("../auto.js");
    await pauseAuto(ctx, pi, "machine_fixable", undefined, {
      abortActiveTurn: true,
      loopGuard: { reason, failureKind: kind === "missing" ? "tool-unavailable" : "deterministic-policy" },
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
