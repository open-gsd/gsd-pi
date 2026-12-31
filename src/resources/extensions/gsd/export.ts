// GSD Extension — Session/Milestone Export
// Generate shareable reports of milestone work in JSON or markdown format.

import type { ExtensionCommandContext } from "@gsd/pi-coding-agent";
import { lstatSync, mkdirSync } from "node:fs";
import { join, basename } from "node:path";
import { execFile } from "node:child_process";
import {
  getLedger, getProjectTotals, aggregateByPhase, aggregateBySlice,
  aggregateByModel, formatCost, formatTokenCount, loadLedgerFromDisk,
} from "./metrics.js";
import type { UnitMetrics } from "./metrics.js";
import { gsdRoot } from "./paths.js";
import { isStrictlyBelow } from "./safe-path.js";
import { stateName } from "./state-name.js";
import { formatDuration, fileLink } from "../shared/format-utils.js";
import { getErrorMessage } from "./error-utils.js";
import { isDbAvailable } from "./gsd-db.js";
import { openExistingWorkflowDatabase } from "./db-workspace.js";
import { getActiveMemories, getActiveMemoriesRanked } from "./memory-store.js";
import type { MemoryInfo } from "./visualizer-data.js";
import { atomicWriteSync } from "./atomic-write.js";

const EXPORT_MEMORY_LIMIT = 20;
const EXPORT_MEMORY_CONTENT_LIMIT = 2000;

interface ExportVisualizerData {
  totals: any;
  byPhase: any[];
  bySlice: any[];
  byModel: any[];
  units: any[];
  criticalPath?: any;
  remainingSliceCount?: number;
  memories?: MemoryInfo;
}

function ensureExportDb(basePath: string): void {
  if (isDbAvailable()) return;
  openExistingWorkflowDatabase(basePath);
}

function loadExportMemories(basePath: string, visualizerData?: ExportVisualizerData): MemoryInfo {
  if (visualizerData?.memories) return limitMemoryInfo(visualizerData.memories);
  ensureExportDb(basePath);
  try {
    const allActive = getActiveMemories();
    const ranked = getActiveMemoriesRanked(EXPORT_MEMORY_LIMIT);
    return {
      totalCount: allActive.length,
      entries: ranked.map((memory) => ({
        id: memory.id,
        category: memory.category,
        content: limitMemoryContent(memory.content),
        confidence: memory.confidence,
        hitCount: memory.hit_count,
        scope: memory.scope,
        tags: memory.tags,
        updatedAt: memory.updated_at,
      })),
    };
  } catch {
    return { entries: [], totalCount: 0 };
  }
}

function limitMemoryInfo(memories: MemoryInfo): MemoryInfo {
  return {
    totalCount: memories.totalCount,
    entries: memories.entries.map((memory) => ({
      ...memory,
      content: limitMemoryContent(memory.content),
    })),
  };
}

function limitMemoryContent(content: string): string {
  if (content.length <= EXPORT_MEMORY_CONTENT_LIMIT) return content;
  return `${content.slice(0, EXPORT_MEMORY_CONTENT_LIMIT).trimEnd()}...`;
}

function formatMemoryLines(memories: MemoryInfo): string[] {
  if (memories.entries.length === 0) return [];
  return [
    `## Memories`,
    ``,
    `Active memories: ${memories.totalCount}`,
    ``,
    ...memories.entries.map((memory) => {
      const scope = memory.scope ? `, scope ${memory.scope}` : "";
      const tags = memory.tags.length > 0 ? `, tags ${memory.tags.join(", ")}` : "";
      return `- **${memory.id}** (${memory.category}, confidence ${Math.round(memory.confidence * 100)}%, hits ${memory.hitCount}${scope}${tags}): ${memory.content}`;
    }),
    ``,
  ];
}

/**
 * Open a file in the user's default browser.
 * Uses platform-specific commands: `open` (macOS), `xdg-open` (Linux), PowerShell `Start-Process` (Windows).
 * Non-blocking, non-fatal — failures are silently ignored. Opens only a regular file below
 * `stateRoot`, the state folder of the project: a link or another place opens nothing.
 */
export function openInBrowser(filePath: string, stateRoot: string): void {
  if (!lstatSync(filePath, { throwIfNoEntry: false })?.isFile() || !isStrictlyBelow(stateRoot, filePath, "read")) return;
  if (process.platform === "win32") {
    // PowerShell gets the path as a value in the environment, never as text of the command.
    execFile(
      "powershell",
      ["-c", "Start-Process -FilePath $env:GSD_OPEN_FILE"],
      { env: { ...process.env, GSD_OPEN_FILE: filePath } },
      () => {},
    );
  } else {
    const cmd = process.platform === "darwin" ? "open" : "xdg-open";
    execFile(cmd, [filePath], () => {});
  }
}

/**
 * Write an export file directly, without requiring an ExtensionCommandContext.
 * Used by the visualizer overlay export tab.
 * Returns the output file path, or null on failure.
 */
export function writeExportFile(
  basePath: string,
  format: "markdown" | "json",
  visualizerData?: ExportVisualizerData,
): string | null {
  const ledger = getLedger();
  let units: UnitMetrics[];

  if (visualizerData && visualizerData.units.length > 0) {
    units = visualizerData.units;
  } else if (ledger && ledger.units.length > 0) {
    units = ledger.units;
  } else {
    const diskLedger = loadLedgerFromDisk(basePath);
    if (!diskLedger || diskLedger.units.length === 0) return null;
    units = diskLedger.units;
  }

  const projectName = basename(basePath);
  const exportDir = gsdRoot(basePath);
  mkdirSync(exportDir, { recursive: true });
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);

  if (format === "json") {
    const memories = loadExportMemories(basePath, visualizerData);
    const report = {
      exportedAt: new Date().toISOString(),
      project: projectName,
      totals: visualizerData?.totals ?? getProjectTotals(units),
      byPhase: visualizerData?.byPhase ?? aggregateByPhase(units),
      bySlice: visualizerData?.bySlice ?? aggregateBySlice(units),
      byModel: visualizerData?.byModel ?? aggregateByModel(units),
      memories,
      units,
    };
    const outPath = join(exportDir, `export-${timestamp}.json`);
    atomicWriteSync(outPath, JSON.stringify(report, null, 2) + "\n", "utf-8");
    return outPath;
  } else {
    const totals = visualizerData?.totals ?? getProjectTotals(units);
    const phases = visualizerData?.byPhase ?? aggregateByPhase(units);
    const slices = visualizerData?.bySlice ?? aggregateBySlice(units);

    const memories = loadExportMemories(basePath, visualizerData);

    const md = [
      `# GSD Session Report — ${projectName}`,
      ``,
      `**Generated**: ${new Date().toISOString()}`,
      `**Units completed**: ${totals.units}`,
      `**Total cost**: ${formatCost(totals.cost)}`,
      `**Total tokens**: ${formatTokenCount(totals.tokens.total)}`,
      `**Total duration**: ${formatDuration(totals.duration)}`,
      `**Tool calls**: ${totals.toolCalls}`,
      ``,
      `## Cost by Phase`,
      ``,
      `| Phase | Units | Cost | Tokens | Duration |`,
      `|-------|-------|------|--------|----------|`,
      ...phases.map((p: any) =>
        `| ${p.phase} | ${p.units} | ${formatCost(p.cost)} | ${formatTokenCount(p.tokens.total)} | ${formatDuration(p.duration)} |`,
      ),
      ``,
      `## Cost by Slice`,
      ``,
      `| Slice | Units | Cost | Tokens | Duration |`,
      `|-------|-------|------|--------|----------|`,
      ...slices.map((s: any) =>
        `| ${s.sliceId} | ${s.units} | ${formatCost(s.cost)} | ${formatTokenCount(s.tokens.total)} | ${formatDuration(s.duration)} |`,
      ),
      ``,
      ...formatMemoryLines(memories),
    ].join("\n");

    const outPath = join(exportDir, `export-${timestamp}.md`);
    atomicWriteSync(outPath, md, "utf-8");
    return outPath;
  }
}

/**
 * Export session/milestone data to JSON, markdown, or HTML.
 */
export async function handleExport(args: string, ctx: ExtensionCommandContext, basePath: string): Promise<void> {
  // HTML report — delegates to the full visualizer-data pipeline
  if (args.includes("--html")) {
    const generateAll = args.includes("--all");
    try {
      const { loadVisualizerData } = await import("./visualizer-data.js");
      const { generateHtmlReport } = await import("./export-html.js");
      const { writeReportSnapshot, loadReportsIndex } = await import("./reports.js");
      const { basename: bn } = await import("node:path");
      const data = await loadVisualizerData(basePath);
      const projName = basename(basePath);
      const gsdVersion = process.env.GSD_VERSION ?? "0.0.0";
      const doneMilestones = data.milestones.filter(m => m.status === "complete").length;

      const htmlOpts = {
        projectName: projName,
        projectPath: basePath,
        gsdVersion,
        indexRelPath: "index.html",
      };

      if (generateAll) {
        // Generate a report snapshot for every milestone
        const existing = loadReportsIndex(basePath);
        const existingIds = new Set(existing?.entries.map(e => e.milestoneId) ?? []);

        const targets = data.milestones.filter(m => !existingIds.has(m.id));
        const indexPath = join(gsdRoot(basePath), "reports", "index.html");
        if (targets.length === 0) {
          if (existing && existing.entries.length > 0) {
            ctx.ui.notify(
              "All milestones already have report snapshots. Opening reports index in browser...",
              "info",
            );
            openInBrowser(indexPath, gsdRoot(basePath));
            return;
          }
          ctx.ui.notify(
            "No milestones found to report.",
            "info",
          );
          return;
        }

        // Before the first file: a refused name leaves nothing behind.
        for (const { id } of targets) stateName(id);
        const html = generateHtmlReport(data, htmlOpts);
        const paths: string[] = [];

        for (const ms of targets) {
          const msSlicesDone = ms.slices.filter(sl => sl.done).length;
          const msSlicesTotal = ms.slices.length;

          // Accumulate project-wide progress up to and including this milestone
          const msIdx = data.milestones.indexOf(ms);
          let cumulativeDone = 0;
          let cumulativeTotal = 0;
          for (let i = 0; i <= msIdx; i++) {
            cumulativeDone += data.milestones[i].slices.filter(sl => sl.done).length;
            cumulativeTotal += data.milestones[i].slices.length;
          }

          const outPath = writeReportSnapshot({
            basePath,
            html,
            milestoneId: ms.id,
            milestoneTitle: ms.title,
            kind: ms.status === "complete" ? "milestone" : "manual",
            projectName: projName,
            projectPath: basePath,
            gsdVersion,
            totalCost: data.totals?.cost ?? 0,
            totalTokens: data.totals?.tokens.total ?? 0,
            totalDuration: data.totals?.duration ?? 0,
            doneSlices: cumulativeDone,
            totalSlices: cumulativeTotal,
            doneMilestones: data.milestones.slice(0, msIdx + 1).filter(m => m.status === "complete").length,
            totalMilestones: data.milestones.length,
            phase: ms.status === "complete" ? "complete" : data.phase,
          });
          paths.push(bn(outPath));
        }

        ctx.ui.notify(
          `Generated ${paths.length} report snapshot${paths.length !== 1 ? "s" : ""}:\n${paths.map(p => `  ${p}`).join("\n")}\nOpening reports index in browser...`,
          "success",
        );
        openInBrowser(indexPath, gsdRoot(basePath));
      } else {
        // Single report for the active milestone (existing behavior)
        const doneSlices = data.milestones.reduce((s, m) => s + m.slices.filter(sl => sl.done).length, 0);
        const totalSlices = data.milestones.reduce((s, m) => s + m.slices.length, 0);
        const outPath = writeReportSnapshot({
          basePath,
          html: generateHtmlReport(data, htmlOpts),
          milestoneId: data.milestones.find(m => m.status === "active")?.id ?? "manual",
          milestoneTitle: data.milestones.find(m => m.status === "active")?.title ?? "",
          kind: "manual",
          projectName: projName,
          projectPath: basePath,
          gsdVersion,
          totalCost: data.totals?.cost ?? 0,
          totalTokens: data.totals?.tokens.total ?? 0,
          totalDuration: data.totals?.duration ?? 0,
          doneSlices,
          totalSlices,
          doneMilestones,
          totalMilestones: data.milestones.length,
          phase: data.phase,
        });
        ctx.ui.notify(
          `HTML report saved: .gsd/reports/${bn(outPath)}\nOpening in browser...`,
          "success",
        );
        openInBrowser(outPath, gsdRoot(basePath));
      }
    } catch (err) {
      ctx.ui.notify(
        `HTML export failed: ${getErrorMessage(err)}`,
        "error",
      );
    }
    return;
  }

  const format = args.includes("--json") ? "json" : "markdown";

  const ledger = getLedger();
  let units: UnitMetrics[];

  if (ledger && ledger.units.length > 0) {
    units = ledger.units;
  } else {
    const { loadLedgerFromDisk } = await import("./metrics.js");
    const diskLedger = loadLedgerFromDisk(basePath);
    if (!diskLedger || diskLedger.units.length === 0) {
      ctx.ui.notify("Nothing to export — no units executed yet.", "info");
      return;
    }
    units = diskLedger.units;
  }

  const projectName = basename(basePath);
  const exportDir = gsdRoot(basePath);
  mkdirSync(exportDir, { recursive: true });
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);

  if (format === "json") {
    const memories = loadExportMemories(basePath);
    const report = {
      exportedAt: new Date().toISOString(),
      project: projectName,
      totals: getProjectTotals(units),
      byPhase: aggregateByPhase(units),
      bySlice: aggregateBySlice(units),
      byModel: aggregateByModel(units),
      memories,
      units,
    };
    const outPath = join(exportDir, `export-${timestamp}.json`);
    atomicWriteSync(outPath, JSON.stringify(report, null, 2) + "\n", "utf-8");
    ctx.ui.notify(`Exported to ${fileLink(outPath)}`, "success");
  } else {
    const totals = getProjectTotals(units);
    const phases = aggregateByPhase(units);
    const slices = aggregateBySlice(units);
    const memories = loadExportMemories(basePath);

    const md = [
      `# GSD Session Report — ${projectName}`,
      ``,
      `**Generated**: ${new Date().toISOString()}`,
      `**Units completed**: ${totals.units}`,
      `**Total cost**: ${formatCost(totals.cost)}`,
      `**Total tokens**: ${formatTokenCount(totals.tokens.total)}`,
      `**Total duration**: ${formatDuration(totals.duration)}`,
      `**Tool calls**: ${totals.toolCalls}`,
      ``,
      `## Cost by Phase`,
      ``,
      `| Phase | Units | Cost | Tokens | Duration |`,
      `|-------|-------|------|--------|----------|`,
      ...phases.map(p =>
        `| ${p.phase} | ${p.units} | ${formatCost(p.cost)} | ${formatTokenCount(p.tokens.total)} | ${formatDuration(p.duration)} |`,
      ),
      ``,
      `## Cost by Slice`,
      ``,
      `| Slice | Units | Cost | Tokens | Duration |`,
      `|-------|-------|------|--------|----------|`,
      ...slices.map(s =>
        `| ${s.sliceId} | ${s.units} | ${formatCost(s.cost)} | ${formatTokenCount(s.tokens.total)} | ${formatDuration(s.duration)} |`,
      ),
      ``,
      ...formatMemoryLines(memories),
      `## Unit History`,
      ``,
      `| Type | ID | Model | Cost | Tokens | Duration |`,
      `|------|-----|-------|------|--------|----------|`,
      ...units.map(u =>
        `| ${u.type} | ${u.id} | ${u.model.replace(/^claude-/, "")} | ${formatCost(u.cost)} | ${formatTokenCount(u.tokens.total)} | ${formatDuration(u.finishedAt - u.startedAt)} |`,
      ),
      ``,
    ].join("\n");

    const outPath = join(exportDir, `export-${timestamp}.md`);
    atomicWriteSync(outPath, md, "utf-8");
    ctx.ui.notify(`Exported to ${fileLink(outPath)}`, "success");
  }
}
