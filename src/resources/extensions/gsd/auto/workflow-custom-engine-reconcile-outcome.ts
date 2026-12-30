// Project/App: gsd-pi
// File Purpose: Applies custom-engine reconcile outcomes to auto-mode loop side effects.

import type { CustomEngineReconcileOutcome } from "./workflow-custom-engine-reconcile.js";
import type { StopAutoOptions } from "./loop-deps.js";

export interface HandleCustomEngineReconcileOutcomeDeps {
  stopAuto: (reason: string, options?: StopAutoOptions) => Promise<void>;
  pauseAuto: () => Promise<void>;
  report: (
    action: "milestone-complete" | "pause" | "stop" | "continue",
    details: { unitType: string; unitId: string; reason?: string },
  ) => void;
  finishTurn: (
    status: "completed" | "paused" | "stopped",
    failureClass: "none" | "manual-attention",
    error: string | undefined,
    guardId: string | null,
    inputPayload?: string,
  ) => void;
}

export type CustomEngineReconcileFlow = { action: "break" } | { action: "continue" };

export async function handleCustomEngineReconcileOutcome(input: {
  outcome: CustomEngineReconcileOutcome;
  unitType: string;
  unitId: string;
  deps: HandleCustomEngineReconcileOutcomeDeps;
}): Promise<CustomEngineReconcileFlow> {
  const details = {
    unitType: input.unitType,
    unitId: input.unitId,
  };
  const decision = input.outcome.decision;
  if (decision.action === "complete-workflow") {
    await input.deps.stopAuto(decision.stopReason, { desktopNotification: "complete" });
    input.deps.report("milestone-complete", details);
    input.deps.finishTurn("completed", "none", undefined, null);
    return { action: "break" };
  }
  if (decision.action === "pause") {
    await input.deps.pauseAuto();
    input.deps.report("pause", details);
    input.deps.finishTurn("paused", "manual-attention", input.outcome.reason, "custom-engine-reconcile", input.outcome.reason);
    return { action: "break" };
  }
  if (decision.action === "stop") {
    await input.deps.stopAuto(decision.reason);
    input.deps.report("stop", {
      ...details,
      reason: input.outcome.reason,
    });
    input.deps.finishTurn("stopped", "manual-attention", input.outcome.reason, "custom-engine-reconcile", input.outcome.reason);
    return { action: "break" };
  }

  input.deps.report("continue", details);
  input.deps.finishTurn("completed", "none", undefined, null);
  return { action: "continue" };
}
