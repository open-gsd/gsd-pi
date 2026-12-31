import type { DoctorIssue, DoctorIssueCode, DoctorReport, DoctorSummary, DoctorSeverity } from "./doctor-types.js";
import { doctorFixHint } from "./guidance.js";

function severityTag(severity: DoctorSeverity): string {
  return severity === "error" ? "ERROR" : severity === "warning" ? "WARN" : "INFO";
}

function matchesScope(unitId: string, scope?: string): boolean {
  if (!scope) return true;
  if (unitId === "project" || unitId === "environment") return true;
  return unitId === scope || unitId.startsWith(`${scope}/`) || unitId.startsWith(`${scope}`);
}

export function summarizeDoctorIssues(issues: DoctorIssue[]): DoctorSummary {
  const errors = issues.filter(issue => issue.severity === "error").length;
  const warnings = issues.filter(issue => issue.severity === "warning").length;
  const infos = issues.filter(issue => issue.severity === "info").length;
  const fixable = issues.filter(issue => issue.fixable).length;
  const byCodeMap = new Map<DoctorIssueCode, number>();
  for (const issue of issues) {
    byCodeMap.set(issue.code, (byCodeMap.get(issue.code) ?? 0) + 1);
  }
  const byCode = [...byCodeMap.entries()]
    .map(([code, count]) => ({ code, count }))
    .sort((a, b) => b.count - a.count || a.code.localeCompare(b.code));
  return { total: issues.length, errors, warnings, infos, fixable, byCode };
}

export function filterDoctorIssues(issues: DoctorIssue[], options?: { scope?: string; includeWarnings?: boolean; includeHistorical?: boolean }): DoctorIssue[] {
  let filtered = issues;
  // An un-imported override, capture, backlog item, metrics ledger or milestone event is not read until the operator acts, so its warning is always reported, in any scope.
  // So is a build or test check that did not run: it is not a pass.
  const alwaysReported = (issue: DoctorIssue) =>
    issue.code === "env_check_not_run" ||
    issue.code === "override_file_block_unimported" ||
    issue.code === "capture_file_entry_unimported" ||
    issue.code === "backlog_file_item_unimported" ||
    issue.code === "metrics_ledger_units_unimported" ||
    issue.code === "legacy_milestone_event_unimported";
  // The unusable id of a milestone or slice also stops the files of the units below it.
  const namesParent = (issue: DoctorIssue) => issue.code === "unusable_name" && options?.scope?.startsWith(`${issue.unitId}/`);
  if (options?.scope) filtered = filtered.filter(issue => alwaysReported(issue) || namesParent(issue) || matchesScope(issue.unitId, options.scope));
  if (!options?.includeWarnings) {
    filtered = filtered.filter(issue => issue.severity === "error" || alwaysReported(issue));
  }
  return filtered;
}

export function formatDoctorReport(
  report: DoctorReport,
  options?: { scope?: string; includeWarnings?: boolean; maxIssues?: number; title?: string },
): string {
  const scopedIssues = filterDoctorIssues(report.issues, {
    scope: options?.scope,
    includeWarnings: options?.includeWarnings ?? true,
  });
  const summary = summarizeDoctorIssues(scopedIssues);
  const maxIssues = options?.maxIssues ?? 12;
  const lines: string[] = [];
  lines.push(options?.title ?? (summary.errors > 0 ? "GSD doctor found blocking issues." : "GSD doctor report."));
  lines.push(`Scope: ${options?.scope ?? "all milestones"}`);
  lines.push(`Issues: ${summary.total} total · ${summary.errors} error(s) · ${summary.warnings} warning(s) · ${summary.fixable} fixable`);

  if (summary.byCode.length > 0) {
    lines.push("Top issue types:");
    for (const item of summary.byCode.slice(0, 5)) {
      lines.push(`- ${item.code}: ${item.count}`);
    }
  }

  if (scopedIssues.length > 0) {
    lines.push("Priority issues:");
    for (const issue of scopedIssues.slice(0, maxIssues)) {
      lines.push(`- [${severityTag(issue.severity)}] ${issue.unitId}: ${issue.message}${issue.file ? ` (${issue.file})` : ""}`);
      const hint = doctorFixHint(issue.code);
      if (hint && issue.severity !== "info") lines.push(`  Fix: ${hint}`);
    }
    if (scopedIssues.length > maxIssues) {
      lines.push(`- ...and ${scopedIssues.length - maxIssues} more in scope`);
    }
  }

  if (report.fixesApplied.length > 0) {
    lines.push("Fixes applied:");
    for (const fix of report.fixesApplied.slice(0, maxIssues)) lines.push(`- ${fix}`);
    if (report.fixesApplied.length > maxIssues) lines.push(`- ...and ${report.fixesApplied.length - maxIssues} more`);
  }

  return lines.join("\n");
}

export function formatDoctorIssuesForPrompt(issues: DoctorIssue[]): string {
  if (issues.length === 0) return "- No remaining issues in scope.";
  return issues.map(issue =>
    `- [${severityTag(issue.severity)}] ${issue.unitId} | ${issue.code} | ${issue.message}${issue.file ? ` | file: ${issue.file}` : ""} | fixable: ${issue.fixable ? "yes" : "no"}`
  ).join("\n");
}

/**
 * Serialize a doctor report to JSON — suitable for CI/tooling integration.
 * Usage: /gsd doctor --json
 */
export function formatDoctorReportJson(report: DoctorReport): string {
  return JSON.stringify(
    {
      ok: report.ok,
      basePath: report.basePath,
      generatedAt: new Date().toISOString(),
      summary: summarizeDoctorIssues(report.issues),
      issues: report.issues,
      fixesApplied: report.fixesApplied,
      ...(report.timing ? { timing: report.timing } : {}),
    },
    null,
    2,
  );
}
