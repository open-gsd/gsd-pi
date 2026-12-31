import { existsSync } from "node:fs";
import { join } from "node:path";

import { _getAdapter, isDbAvailable } from "./gsd-db.js";
import { readMilestoneSlices } from "./db/lifecycle-read.js";
import {
  openExistingWorkflowDatabase,
  openWorkflowDatabaseIsolated,
  resolveWorkflowDatabaseLocation,
} from "./db-workspace.js";
import { hasRequiredSchemaFeature } from "./db-required-schema.js";
import { milestonesDir, legacyMilestonesDir, gsdRoot, projectStateProblem } from "./paths.js";
import { deriveState } from "./state.js";
import { invalidateAllCaches } from "./cache.js";
import { renderStateProjection } from "./workflow-projections.js";
import { loadEffectiveGSDPreferences, type GSDPreferences } from "./preferences.js";
import { appendDoctorHistory } from "./doctor-history.js";
import { checkWorkspaceRepositoryHealth } from "./doctor-workspace-checks.js";
import { collectPreferenceDiagnostics, formatPreferenceDiagnosticDetail } from "./preferences-diagnostics.js";

import type { DoctorIssue, DoctorIssueCode, DoctorReport } from "./doctor-types.js";
import { GLOBAL_STATE_CODES } from "./doctor-types.js";
import { layoutStuckReason } from "./layout-rescue-gate.js";
import { checkGitHealth, checkRuntimeHealth, checkGlobalHealth, checkEngineHealth } from "./doctor-checks.js";
import { checkLifecycleShadowObservationLoss } from "./doctor-engine-checks.js";
import { checkEnvironmentHealth, type SlowCheckOptions } from "./doctor-environment.js";
import { checkGsdStateHealth, checkStateNames } from "./doctor-state-checks.js";
import { validateTitle } from "./validation.js";

// ── Re-exports ─────────────────────────────────────────────────────────────
// All public types and functions from extracted modules are re-exported here
// so that existing imports from "./doctor.js" continue to work unchanged.
export type { DoctorSeverity, DoctorIssueCode, DoctorIssue, DoctorReport, DoctorSummary } from "./doctor-types.js";
export { summarizeDoctorIssues, filterDoctorIssues, formatDoctorReport, formatDoctorIssuesForPrompt, formatDoctorReportJson } from "./doctor-format.js";
export { readDoctorHistory, type DoctorHistoryEntry } from "./doctor-history.js";
export { runEnvironmentChecks, runFullEnvironmentChecks, formatEnvironmentReport, type EnvironmentCheckResult } from "./doctor-environment.js";
export { computeProgressScore, computeProgressScoreWithContext, formatProgressLine, formatProgressReport, type ProgressScore, type ProgressLevel } from "./progress-score.js";

export { validateTitle } from "./validation.js";

function inspectLivenessBackstopSchema(basePath: string): boolean | undefined {
  const databasePath = resolveWorkflowDatabaseLocation(basePath).projectDb;
  if (!existsSync(databasePath)) return undefined;
  const db = openWorkflowDatabaseIsolated(databasePath);
  if (!db) return undefined;
  try {
    return hasRequiredSchemaFeature(db, "liveness-backstop");
  } catch {
    return undefined;
  } finally {
    db.close();
  }
}

function recordLivenessBackstopStartupRepair(
  wasComplete: boolean | undefined,
  issues: DoctorIssue[],
  fixesApplied: string[],
): void {
  if (wasComplete !== false) return;
  const repaired = isDbAvailable() && hasRequiredSchemaFeature(_getAdapter()!, "liveness-backstop");
  issues.push({
    severity: repaired ? "info" : "error",
    code: "liveness_backstop_schema_missing",
    scope: "project",
    unitId: "project",
    message: repaired
      ? "The ADR-047 liveness backstop schema was missing when doctor started and was repaired through guarded database startup maintenance."
      : "The ADR-047 liveness backstop schema is missing. Run `/gsd doctor --fix` to repair it before starting auto-mode.",
    file: ".gsd/gsd.db",
    fixable: true,
  });
  if (repaired) fixesApplied.push("repaired liveness backstop schema through guarded startup maintenance");
}

function validatePreferenceShape(preferences: GSDPreferences): string[] {
  const issues: string[] = [];
  const listFields = ["always_use_skills", "prefer_skills", "avoid_skills", "custom_instructions"] as const;
  for (const field of listFields) {
    const value = preferences[field];
    if (value !== undefined && !Array.isArray(value)) {
      issues.push(`${field} must be a list`);
    }
  }

  if (preferences.skill_rules !== undefined) {
    if (!Array.isArray(preferences.skill_rules)) {
      issues.push("skill_rules must be a list");
    } else {
      for (const [index, rule] of preferences.skill_rules.entries()) {
        if (!rule || typeof rule !== "object") {
          issues.push(`skill_rules[${index}] must be an object`);
          continue;
        }
        if (typeof rule.when !== "string") {
          issues.push(`skill_rules[${index}].when must be a string`);
        }
        for (const key of ["use", "prefer", "avoid"] as const) {
          const value = (rule as unknown as Record<string, unknown>)[key];
          if (value !== undefined && !Array.isArray(value)) {
            issues.push(`skill_rules[${index}].${key} must be a list`);
          }
        }
      }
    }
  }

  return issues;
}

async function updateStateFile(basePath: string, fixesApplied: string[]): Promise<void> {
  const { stale } = await renderStateProjection(basePath);
  if (!stale) fixesApplied.push(`updated ${join(gsdRoot(basePath), "STATE.md")}`);
}

/** Rebuild STATE.md from the DB. Exported for auto-mode post-hooks. */
export async function rebuildState(basePath: string): Promise<void> {
  invalidateAllCaches();
  await renderStateProjection(basePath);
}

export async function selectDoctorScope(basePath: string, requestedScope?: string): Promise<string | undefined> {
  if (requestedScope) return requestedScope;

  const state = await deriveState(basePath);
  if (state.activeMilestone?.id && state.activeSlice?.id) {
    return `${state.activeMilestone.id}/${state.activeSlice.id}`;
  }
  if (state.activeMilestone?.id) {
    return state.activeMilestone.id;
  }

  const milestonesPath = milestonesDir(basePath);
  const legacyMilestonesPath = legacyMilestonesDir(basePath);
  if (!existsSync(milestonesPath) && !existsSync(legacyMilestonesPath)) return undefined;

  // Slice rows decide: a milestone with no slice rows is not planned, and a
  // rendered ROADMAP file is not read.
  for (const milestone of state.registry) {
    if (readMilestoneSlices(milestone.id).some(s => !s.done)) return milestone.id;
  }

  return state.registry[0]?.id;
}

export async function runGSDDoctor(basePath: string, options?: { fix?: boolean; automatic?: boolean; dryRun?: boolean; scope?: string; fixLevel?: "task" | "all"; isolationMode?: "none" | "worktree" | "branch"; importFileOverrides?: boolean } & SlowCheckOptions): Promise<DoctorReport> {
  const stateProblem = projectStateProblem(basePath);
  if (stateProblem) {
    // Every other check looks into that folder.
    const issue: DoctorIssue = { severity: "error", code: "state_folder_not_usable", scope: "project", unitId: "project", message: stateProblem, file: ".gsd", fixable: false };
    return { ok: false, basePath, issues: [issue], fixesApplied: [] };
  }
  const issues: DoctorIssue[] = [];
  const fixesApplied: string[] = [];
  // A project that is stuck between two layouts is changed only by `/gsd doctor rescue`.
  const fix = options?.fix === true && layoutStuckReason(basePath) === null;
  const dryRun = options?.dryRun === true;
  const fixLevel = options?.fixLevel ?? "all";

  const livenessBackstopSchemaWasComplete = inspectLivenessBackstopSchema(basePath);

  // CLI doctor can run before any tool handler has opened the DB. Runtime
  // health checks need the existing project DB to surface DB-backed crash
  // locks, paused sessions, and coordination rows.
  openExistingWorkflowDatabase(basePath);
  recordLivenessBackstopStartupRepair(livenessBackstopSchemaWasComplete, issues, fixesApplied);

  // Issue codes that represent completion state transitions — creating summary
  // stubs, marking slices/milestones done in the roadmap. These belong to the
  // dispatch lifecycle (complete-slice, complete-milestone units), not to
  // mechanical post-hook bookkeeping. When fixLevel is "task", these are
  // detected and reported but never auto-fixed.

  /** Whether a given issue code should be auto-fixed at the current fixLevel. */
  const shouldFix = (code: DoctorIssueCode): boolean => {
    if (!fix || dryRun) return false;
    if (fixLevel === "task" && GLOBAL_STATE_CODES.has(code)) return false;
    return true;
  };

  const prefs = loadEffectiveGSDPreferences(basePath);
  for (const diagnostic of collectPreferenceDiagnostics(basePath)) {
    issues.push({
      severity: diagnostic.severity,
      code: "invalid_preferences",
      scope: diagnostic.scope,
      unitId: "project",
      message: `GSD preferences ${diagnostic.kind}: ${formatPreferenceDiagnosticDetail(diagnostic)}`,
      file: diagnostic.path,
      fixable: false,
    });
  }
  if (prefs) {
    const prefIssues = validatePreferenceShape(prefs.preferences);
    for (const issue of prefIssues) {
      issues.push({
        severity: "warning",
        code: "invalid_preferences",
        scope: "project",
        unitId: "project",
        message: `GSD preferences invalid: ${issue}`,
        file: prefs.path,
        fixable: false,
      });
    }
  }

  // Git health checks — timed
  const t0git = Date.now();
  const isolationMode: "none" | "worktree" | "branch" = options?.isolationMode ??
    (prefs?.preferences?.git?.isolation === "worktree" ? "worktree" :
    prefs?.preferences?.git?.isolation === "branch" ? "branch" : "none");
  await checkGitHealth(basePath, issues, fixesApplied, shouldFix, isolationMode);
  checkWorkspaceRepositoryHealth(basePath, prefs?.preferences, issues);
  const gitMs = Date.now() - t0git;

  // Runtime health checks — timed
  const t0runtime = Date.now();
  await checkRuntimeHealth(basePath, issues, fixesApplied, shouldFix, !options?.automatic);
  const runtimeMs = Date.now() - t0runtime;

  // Global health checks — cross-project state (e.g. orphaned project state dirs)
  await checkGlobalHealth(issues, fixesApplied, shouldFix);

  // Environment health checks — timed
  const t0env = Date.now();
  await checkEnvironmentHealth(basePath, issues, {
    includeRemote: !options?.scope,
    includeBuild: options?.includeBuild,
    includeTests: options?.includeTests,
    slowChecks: options?.slowChecks,
  });
  const envMs = Date.now() - t0env;

  // Engine health checks — DB constraints and projection drift
  await checkEngineHealth(basePath, issues, fixesApplied, {
    repair: fix && !dryRun,
    repairDbLock: shouldFix("db_locked"),
    importFileOverrides: options?.importFileOverrides,
  });

  // Lifecycle shadow observation-loss accounting (#2442): surface audit events
  // whose primary sink failed — otherwise lost shadow observations are silent.
  checkLifecycleShadowObservationLoss(basePath, issues);

  checkStateNames(issues, options?.scope);

  const milestonesPath = milestonesDir(basePath);
  const legacyMilestonesPath2 = legacyMilestonesDir(basePath);
  if (!existsSync(milestonesPath) && !existsSync(legacyMilestonesPath2)) {
    const report: DoctorReport = { ok: issues.every(i => i.severity !== "error"), basePath, issues, fixesApplied, timing: { git: gitMs, runtime: runtimeMs, environment: envMs, gsdState: 0 } };
    await appendDoctorHistory(basePath, report);
    return report;
  }

  await checkGsdStateHealth(basePath, issues, fixesApplied, {
    fix,
    shouldFix,
    scope: options?.scope,
  });

  if (fix && !dryRun && fixesApplied.length > 0) {
    await updateStateFile(basePath, fixesApplied);
  }

  const report: DoctorReport = {
    ok: issues.every(issue => issue.severity !== "error"),
    basePath,
    issues,
    fixesApplied,
    timing: { git: gitMs, runtime: runtimeMs, environment: envMs, gsdState: Math.max(0, Date.now() - t0env - envMs) },
  };
  await appendDoctorHistory(basePath, report);
  return report;
}
