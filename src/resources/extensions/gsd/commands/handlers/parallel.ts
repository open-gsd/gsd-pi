import type { ExtensionAPI, ExtensionCommandContext } from "@gsd/pi-coding-agent";

import {
  getOrchestratorState,
  getWorkerStatuses,
  isParallelActive,
  pauseWorker,
  prepareParallelStart,
  refreshWorkerStatuses,
  resumeWorker,
  startParallel,
  stopParallel,
} from "../../parallel-orchestrator.js";
import { formatEligibilityReport } from "../../parallel-eligibility.js";
import { formatMergeResults, mergeAllCompleted, mergeCompletedMilestone, type MergeResult } from "../../parallel-merge.js";
import { loadEffectiveGSDPreferences, resolveParallelConfig } from "../../preferences.js";
import { reconcileBeforeSpawn } from "../../state-reconciliation.js";
import { ensureDbOpen } from "../../bootstrap/dynamic-tools.js";
import { allowProjectCommands } from "../../project-commands-start.js";
import { ownWorktreeOfSaved } from "../../worktree-manager.js";
import { plainText } from "../../../../shared/plain-text.js";
import { projectRoot } from "../context.js";
function emitParallelMessage(pi: ExtensionAPI, content: string): void {
  pi.sendMessage({ customType: "gsd-parallel", content, display: true });
}

function emitMergeResults(ctx: ExtensionCommandContext, pi: ExtensionAPI, results: MergeResult[]): void {
  if (results.length === 0) return ctx.ui.notify(formatMergeResults(results), "error");
  emitParallelMessage(pi, formatMergeResults(results));
  const failed = results.filter((result) => !result.success);
  if (failed.length > 0) {
    ctx.ui.notify(`Parallel merge failed: ${failed.map((result) => `${result.milestoneId}: ${result.error}`).join("; ")}`, "error");
  }
}

export async function handleParallelCommand(trimmed: string, _ctx: ExtensionCommandContext, pi: ExtensionAPI): Promise<boolean> {
  if (!trimmed.startsWith("parallel")) return false;

  const parallelArgs = trimmed.slice("parallel".length).trim();
  const [subcommand = "", ...restParts] = parallelArgs.split(/\s+/);
  const rest = restParts.join(" ");

  if (subcommand === "start" || subcommand === "") {
    const root = projectRoot();
    const loaded = loadEffectiveGSDPreferences();
    const config = resolveParallelConfig(loaded?.preferences);
    if (!config.enabled) {
      _ctx.ui.notify("Parallel mode is not enabled. Set `parallel.enabled: true` in your preferences.", "error");
      return true;
    }
    // The workers cannot ask.
    await ensureDbOpen(root);
    if (!(await allowProjectCommands(_ctx, root))) return true;
    const candidates = await prepareParallelStart(root, loaded?.preferences);
    const report = formatEligibilityReport(candidates);
    if (candidates.eligible.length === 0) {
      emitParallelMessage(pi, report);
      _ctx.ui.notify("No milestones are eligible for parallel execution.", "error");
      return true;
    }
    // ADR-017 #5707: reconcile before spawning so workers don't independently
    // race on the same drift. Failures abort the spawn with an actionable
    // user-visible message.
    const gate = await reconcileBeforeSpawn(root);
    if (!gate.ok) {
      emitParallelMessage(pi, report);
      _ctx.ui.notify(`Parallel orchestration aborted before spawn — ${gate.reason}`, "error");
      return true;
    }
    const result = await startParallel(
      root,
      candidates.eligible.map((candidate) => candidate.milestoneId),
      loaded?.preferences,
    );
    const lines = ["Parallel orchestration started.", `Workers: ${result.started.join(", ")}`];
    const errors = result.errors.map((entry) => `${entry.mid}: ${entry.error}`).join("; ");
    if (errors) lines.push(`Errors: ${errors}`);
    // Names the repaired drift and each preserved copy of a projection changed outside GSD.
    if (gate.reason) lines.push(gate.reason);
    emitParallelMessage(pi, `${report}\n\n${lines.join("\n")}`);
    if (errors) _ctx.ui.notify(`Parallel workers failed to start: ${errors}`, "error");
    return true;
  }

  if (subcommand === "status") {
    const root = projectRoot();
    refreshWorkerStatuses(root, { restoreIfNeeded: true });
    const workers = getWorkerStatuses(root);
    if (workers.length === 0 || !isParallelActive()) {
      emitParallelMessage(pi, "No parallel orchestration is currently active.");
      return true;
    }
    const lines = ["# Parallel Workers\n"];
    for (const worker of workers) {
      lines.push(`- **${worker.milestoneId}** (${worker.title}) — ${worker.state} — $${worker.cost.toFixed(2)}${worker.reason ? ` — ${worker.reason}` : ""}`);
      if (worker.worktreePath && !ownWorktreeOfSaved(root, worker.milestoneId, worker.worktreePath)) {
        lines.push(`  ${plainText(`${worker.milestoneId} is saved for another checkout: ${worker.worktreePath}`)}`);
      }
    }
    const state = getOrchestratorState();
    if (state) {
      lines.push(`\nTotal cost: $${state.totalCost.toFixed(2)}`);
    }
    emitParallelMessage(pi, lines.join("\n"));
    return true;
  }

  if (subcommand === "stop") {
    const milestoneId = rest.trim() || undefined;
    await stopParallel(projectRoot(), milestoneId);
    emitParallelMessage(pi, milestoneId ? `Stopped worker for ${milestoneId}.` : "All parallel workers stopped.");
    return true;
  }

  if (subcommand === "pause") {
    const milestoneId = rest.trim() || undefined;
    pauseWorker(projectRoot(), milestoneId);
    emitParallelMessage(pi, milestoneId ? `Paused worker for ${milestoneId}.` : "All parallel workers paused.");
    return true;
  }

  if (subcommand === "resume") {
    const milestoneId = rest.trim() || undefined;
    resumeWorker(projectRoot(), milestoneId);
    emitParallelMessage(pi, milestoneId ? `Resumed worker for ${milestoneId}.` : "All parallel workers resumed.");
    return true;
  }

  if (subcommand === "merge") {
    const milestoneId = rest.trim() || undefined;
    if (milestoneId) {
      const result = await mergeCompletedMilestone(projectRoot(), milestoneId);
      emitMergeResults(_ctx, pi, [result]);
      return true;
    }
    const workers = getWorkerStatuses(projectRoot());
    if (workers.length === 0) {
      _ctx.ui.notify("No parallel workers to merge.", "error");
      return true;
    }
    const results = await mergeAllCompleted(projectRoot(), workers);
    emitMergeResults(_ctx, pi, results);
    return true;
  }

  if (subcommand === "watch") {
    const root = projectRoot();
    const { ParallelMonitorOverlay } = await import("../../parallel-monitor-overlay.js");
    await _ctx.ui.custom<void>(
      (tui, theme, _kb, done) => new ParallelMonitorOverlay(tui, theme, () => done(), root),
      {
        overlay: true,
        overlayOptions: {
          width: "90%",
          minWidth: 80,
          maxHeight: "92%",
          anchor: "center",
        },
      },
    );
    return true;
  }

  _ctx.ui.notify(`Unknown parallel subcommand "${subcommand}". Usage: /gsd parallel [start|status|stop|pause|resume|merge|watch]`, "error");
  return true;
}

