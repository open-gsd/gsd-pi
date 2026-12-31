import { existsSync, mkdirSync, lstatSync, readdirSync, rmSync } from "node:fs";
import { join, relative, sep } from "node:path";

import { loadFile, parseSummary, parseTaskPlanMustHaves, countMustHavesMentionedInSummary } from "./files.js";
import { getActiveRequirements, getAllMilestones, getMilestone, getMilestoneSlices, getSliceTasks, getPlanMilestoneRecoveryBlock } from "./gsd-db.js";
import { readMilestone, readMilestoneSlices, readSliceTasks } from "./db/lifecycle-read.js";
import { readMilestoneCompletionProjection } from "./milestone-summary-projection.js";
import { statePath, StatePathError } from "./safe-path.js";
import { gsdProjectionRoot, resolveMilestoneFile, resolveMilestonePath, resolveSliceFile, resolveSlicePath, resolveTaskFile, resolveTasksDir, legacyMilestonesDir, relMilestoneFile, relSliceFile, relTaskFile, relSlicePath, relGsdRootFile, relMilestonePath } from "./paths.js";
import { findMilestoneIds } from "./milestone-ids.js";
import { deriveState } from "./state.js";
import { isSkippedForDispatch, toStatus } from "./status-guards.js";

import type { DoctorIssue, DoctorIssueCode } from "./doctor-types.js";
import type { Requirement, RoadmapSliceEntry } from "./types.js";
import { runProviderChecksAsync } from "./doctor-providers.js";
import { stateNameProblem } from "./state-name.js";
import { validateTitle } from "./validation.js";

function matchesScope(unitId: string, scope?: string): boolean {
  if (!scope) return true;
  return unitId === scope || unitId.startsWith(`${scope}/`);
}

/** Audit the requirement rows of the database. REQUIREMENTS.md is a projection and is not read. */
function auditRequirements(requirements: readonly Requirement[]): DoctorIssue[] {
  const issues: DoctorIssue[] = [];

  for (const requirement of requirements) {
    const requirementId = requirement.id;
    const status = requirement.status.trim().toLowerCase();
    const owner = requirement.primary_owner.trim().toLowerCase();
    const notes = requirement.notes.trim();

    if (status === "active" && (!owner || owner === "none" || owner === "none yet")) {
      // #4414: Downgrade to warning. A newly-created requirement has
      // primary_owner='' by default until the planning agent wires it to
      // a slice via gsd_requirement_update. Flagging this as an error
      // during normal planning is noisy — the real failure mode is when
      // it persists past milestone completion, which is covered by other
      // audits. Keep the signal but don't treat it as a blocker.
      issues.push({
        severity: "warning",
        code: "active_requirement_missing_owner",
        scope: "project",
        unitId: requirementId,
        message: `${requirementId} is Active but has no primary owning slice`,
        file: relGsdRootFile("REQUIREMENTS"),
        fixable: false,
      });
    }

    if (status === "blocked" && !notes) {
      issues.push({
        severity: "warning",
        code: "blocked_requirement_missing_reason",
        scope: "project",
        unitId: requirementId,
        message: `${requirementId} is Blocked but has no reason in Notes`,
        file: relGsdRootFile("REQUIREMENTS"),
        fixable: false,
      });
    }
  }

  return issues;
}

// ── Helper: circular dependency detection ──────────────────────────────────
function detectCircularDependencies(slices: RoadmapSliceEntry[]): string[][] {
  const known = new Set(slices.map(s => s.id));
  const adj = new Map<string, string[]>();
  for (const s of slices) adj.set(s.id, s.depends.filter(d => known.has(d)));
  const state = new Map<string, "unvisited" | "visiting" | "done">();
  for (const s of slices) state.set(s.id, "unvisited");
  const cycles: string[][] = [];
  function dfs(id: string, path: string[]): void {
    const st = state.get(id);
    if (st === "done") return;
    if (st === "visiting") { cycles.push([...path.slice(path.indexOf(id)), id]); return; }
    state.set(id, "visiting");
    for (const dep of adj.get(id) ?? []) dfs(dep, [...path, id]);
    state.set(id, "done");
  }
  for (const s of slices) if (state.get(s.id) === "unvisited") dfs(s.id, []);
  return cycles;
}

/**
 * Reports each milestone, slice and task of the database whose id cannot name a file, also when
 * there is no file for it. With a `scope`, only the rows in it and above it.
 */
export function checkStateNames(issues: DoctorIssue[], scope?: string): void {
  const check = (id: string, kind: "milestone" | "slice" | "task", unitId: string) => {
    const message = stateNameProblem(id);
    if (!message || !(matchesScope(unitId, scope) || scope?.startsWith(`${unitId}/`))) return;
    issues.push({ severity: "error", code: "unusable_name", scope: kind, unitId, message, fixable: false });
  };
  try {
    for (const milestone of getAllMilestones()) {
      check(milestone.id, "milestone", milestone.id);
      for (const slice of getMilestoneSlices(milestone.id)) {
        check(slice.id, "slice", `${milestone.id}/${slice.id}`);
        for (const task of getSliceTasks(milestone.id, slice.id)) check(task.id, "task", `${milestone.id}/${slice.id}/${task.id}`);
      }
    }
  } catch {
    // The checks of the database report one that cannot be read.
  }
}

export async function checkGsdStateHealth(
  basePath: string,
  issues: DoctorIssue[],
  fixesApplied: string[],
  options: {
    fix: boolean;
    shouldFix: (code: DoctorIssueCode) => boolean;
    scope?: string;
  },
): Promise<void> {
  const { fix, shouldFix, scope } = options;
  const root = gsdProjectionRoot(basePath);
  function checkedPath(path: string, kind: "directory" | "entry"): string | undefined {
    const file = relative(root, path);
    try {
      return statePath(root, kind, ...file.split(sep));
    } catch (error) {
      if (!(error instanceof StatePathError)) throw error;
      if (!issues.some(issue => issue.message === error.message)) {
        issues.push({
          severity: "error", code: "unsupported_projection_root_node", scope: "project",
          unitId: "project", message: error.message, file: join(".gsd", file), fixable: false,
        });
      }
      return undefined;
    }
  }

  issues.push(...auditRequirements(getActiveRequirements()));

  const state = await deriveState(basePath);

  // Provider / auth health checks — only relevant when there is active work to dispatch.
  // Skipped for idle projects (no active milestone) to avoid noise in environments
  // where CI/test runners have no API key configured.
  if (state.activeMilestone) {
    try {
      const providerResults = await runProviderChecksAsync();
      for (const result of providerResults) {
        if (!result.required) continue;
        if (result.status === "error") {
          issues.push({
            severity: "warning",
            code: "provider_key_missing",
            scope: "project",
            unitId: "project",
            message: result.message + (result.detail ? ` — ${result.detail}` : ""),
            fixable: false,
          });
        } else if (result.status === "warning") {
          issues.push({
            severity: "warning",
            code: "provider_key_backedoff",
            scope: "project",
            unitId: "project",
            message: result.message + (result.detail ? ` — ${result.detail}` : ""),
            fixable: false,
          });
        }
      }
    } catch {
      // Non-fatal — provider check failure should not block other checks
    }
  }

  // When DB is unavailable, state.registry is empty. Fall back to a direct
  // filesystem scan so the doctor can still report issues (e.g. missing ROADMAP)
  // for milestone dirs that exist on disk.
  const milestoneEntries: Array<{ id: string; title: string }> =
    state.registry.length > 0
      ? state.registry
      : findMilestoneIds(basePath).map(id => ({ id, title: id }));

  for (const milestone of milestoneEntries) {
    const milestoneId = milestone.id;
    if (stateNameProblem(milestoneId)) continue; // see `checkStateNames`
    const milestonePath = resolveMilestonePath(basePath, milestoneId);

    // Validate milestone title for delimiter characters that break state documents.
    // The title is a database value; an edit of the ROADMAP projection would
    // not change it, so doctor only reports.
    const milestoneTitleIssue = validateTitle(milestone.title);
    if (milestoneTitleIssue) {
      issues.push({
        severity: "warning",
        code: "delimiter_in_title",
        scope: "milestone",
        unitId: milestoneId,
        message: `Milestone ${milestoneId} ${milestoneTitleIssue}. Rename the milestone to remove these characters to prevent state corruption.`,
        file: relMilestoneFile(basePath, milestoneId, "ROADMAP"),
        fixable: false,
      });
    }

    const roadmapPath = resolveMilestoneFile(basePath, milestoneId, "ROADMAP");
    const roadmapContent = roadmapPath ? await loadFile(roadmapPath) : null;
    // The legacy row: the missing-ROADMAP branch below reads the same rows as
    // the ROADMAP renderer (isRoadmapRenderable).
    const dbMilestone = getMilestone(milestoneId);
    const milestoneRead = readMilestone(milestoneId);

    // #2510: a recorded plan-milestone-recovery gate means milestone planning
    // failed fail-closed and auto-mode is gated on a real plan being persisted.
    // Surface it as its own issue independent of ROADMAP presence: the missing-
    // roadmap branch below does not describe a blocked plan. Eligibility mirrors
    // derive: the gate only blocks while the milestone has zero slices (a
    // persisted plan supersedes it), and only for live milestones.
    if (
      milestoneRead !== null
      && !isSkippedForDispatch(milestoneRead.status)
      && readMilestoneSlices(milestoneId).length === 0
    ) {
      const planningBlocker = getPlanMilestoneRecoveryBlock(milestoneId);
      if (planningBlocker) {
        issues.push({
          severity: "error",
          code: "planning_blocked",
          scope: "milestone",
          unitId: milestoneId,
          message: `Milestone ${milestoneId} planning failed fail-closed and auto-mode is blocked until a plan is persisted: ${planningBlocker.reason} Re-run milestone planning (/gsd dispatch plan-milestone or gsd_plan_milestone); a successful plan supersedes the recovery gate.`,
          fixable: false,
        });
        continue;
      }
    }

    if (!roadmapContent) {
      // #1634: a missing ROADMAP with intact DB planning data is projection
      // drift, not data loss — the DB is the authority. Repair by re-rendering,
      // sharing the same predicate and repair as the roadmap-missing drift
      // handler so doctor and reconciliation agree on what is fixable.
      const { isRoadmapRenderable } = await import("./state-reconciliation/drift/roadmap.js");
      const renderable = dbMilestone !== null && isRoadmapRenderable(dbMilestone);
      if (renderable && fix && shouldFix("missing_roadmap")) {
        try {
          const { renderRoadmapFromDb } = await import("./markdown-renderer.js");
          const rendered = await renderRoadmapFromDb(basePath, milestoneId);
          if (!("skipped" in rendered)) {
            fixesApplied.push(`re-rendered missing ROADMAP.md for ${milestoneId} from the DB`);
            continue;
          }
        } catch { /* non-fatal — report the issue below */ }
      }
      if (dbMilestone !== null && !renderable) {
        // #2510: known-unplanned — the DB row exists but has no renderable plan
        // (no slices, empty vision) and no recovery gate. This is the normal
        // pre-planning state of a queued milestone; the roadmap-missing drift
        // handler skips exactly these milestones, so a blocking non-fixable
        // missing_roadmap here is a false positive.
        continue;
      }
      issues.push({
        severity: "error",
        code: "missing_roadmap",
        scope: "milestone",
        unitId: milestoneId,
        // dbMilestone === null means the row is unknown (DB unavailable, or a
        // filesystem-discovered milestone dir) — preserve the legacy diagnostic
        // rather than assuming the milestone was never planned.
        message: dbMilestone !== null
          ? `Milestone ${milestoneId} is missing its ROADMAP.md file. Its plan is intact in the DB — run /gsd sync (or gsd doctor --fix) to re-render it.`
          : `Milestone ${milestoneId} is missing its ROADMAP.md file.`,
        fixable: dbMilestone !== null,
      });
      continue;
    }
    if (!milestonePath) continue;

    // Slices come from the read interface (ADR-017, ADR-046): the roadmap
    // projection is display only.
    type NormSlice = RoadmapSliceEntry & { pending?: boolean; skipped?: boolean };
    const slices: NormSlice[] = readMilestoneSlices(milestoneId).map(s => ({
      id: s.id,
      title: s.title,
      done: s.done,
      pending: s.status === "pending",
      skipped: s.status === "skipped",
      risk: (s.risk || "medium") as RoadmapSliceEntry["risk"],
      depends: s.depends,
      demo: s.demo,
    }));
    // Wrap in Roadmap-compatible shape for detectCircularDependencies
    const roadmap = { slices };

    // ── Circular dependency detection ──────────────────────────────────────
    for (const cycle of detectCircularDependencies(roadmap.slices)) {
      issues.push({
        severity: "error",
        code: "circular_slice_dependency",
        scope: "milestone",
        unitId: milestoneId,
        message: `Circular dependency detected: ${cycle.join(" → ")}`,
        file: relMilestoneFile(basePath, milestoneId, "ROADMAP"),
        fixable: false,
      });
    }

    // ── Orphaned slice directories ─────────────────────────────────────────
    try {
      const slicesDir = join(milestonePath, "slices");
      if (existsSync(slicesDir)) {
        const knownSliceIds = new Set(roadmap.slices.map(s => s.id));
        for (const entry of readdirSync(slicesDir)) {
          try {
            if (!lstatSync(join(slicesDir, entry)).isDirectory()) continue;
          } catch { continue; }
          if (entry === "parallel-research") continue;
          if (!knownSliceIds.has(entry)) {
            const quarantineExample = `.gsd/quarantine/milestones/${milestoneId}/slices/${entry}-manual-review`;
            issues.push({
              severity: "warning",
              code: "orphaned_slice_directory",
              scope: "milestone",
              unitId: milestoneId,
              message:
                `Directory "${entry}" exists in ${milestoneId}/slices/ but is not referenced in the roadmap or DB. ` +
                `Review it; if stale, move or delete it. To preserve it, move it under ${quarantineExample}. ` +
                "If it contains work to keep, copy or merge that content into a DB-backed slice before resuming.",
              file: `${relMilestonePath(basePath, milestoneId)}/slices/${entry}`,
              fixable: false,
            });
          }
        }
      }
    } catch { /* non-fatal */ }

    for (const slice of roadmap.slices) {
      const unitId = `${milestoneId}/${slice.id}`;
      if (scope && !matchesScope(unitId, scope) && scope !== milestoneId) continue;
      if (stateNameProblem(slice.id)) continue;

      // Validate slice title for delimiter characters.
      const sliceTitleIssue = validateTitle(slice.title);
      if (sliceTitleIssue) {
        issues.push({
          severity: "warning",
          code: "delimiter_in_title",
          scope: "slice",
          unitId,
          message: `Slice ${unitId} ${sliceTitleIssue}. Rename the slice to remove these characters to prevent state corruption.`,
          file: relMilestoneFile(basePath, milestoneId, "ROADMAP"),
          fixable: false,
        });
      }

      // Check for unresolvable dependency IDs
      const knownSliceIds = new Set(roadmap.slices.map(s => s.id));
      for (const dep of slice.depends) {
        if (!knownSliceIds.has(dep)) {
          issues.push({
            severity: "warning",
            code: "unresolvable_dependency",
            scope: "slice",
            unitId,
            message: `Slice ${unitId} depends on "${dep}" which is not a slice ID in this roadmap. This permanently blocks the slice. Use comma-separated IDs: \`depends:[S01,S02]\``,
            file: relMilestoneFile(basePath, milestoneId, "ROADMAP"),
            fixable: false,
          });
        }
      }

      const slicePath = resolveSlicePath(basePath, milestoneId, slice.id);
      if (!slicePath) {
        // Pending slices haven't been planned yet — directories are created
        // lazily by ensurePreconditions() at dispatch time. Skipped slices are
        // intentionally allowed to remain summary-less and directory-less.
        if (slice.pending || slice.skipped) continue;
        const expectedPath = relSlicePath(basePath, milestoneId, slice.id);
        issues.push({
          severity: slice.done ? "warning" : "error",
          code: "missing_slice_dir",
          scope: "slice",
          unitId,
          message: slice.done
            ? `Missing slice directory for ${unitId} (slice is complete — cosmetic only)`
            : `Missing slice directory for ${unitId}`,
          file: expectedPath,
          fixable: true,
        });
        if (fix) {
          const absoluteSliceDir = checkedPath(join(milestonePath, "slices", slice.id), "directory");
          if (!absoluteSliceDir) continue;
          mkdirSync(absoluteSliceDir, { recursive: true });
          fixesApplied.push(`created ${absoluteSliceDir}`);
        }
        continue;
      }

      const tasksDir = resolveTasksDir(basePath, milestoneId, slice.id);
      // True when resolveSlicePath() fell back to the phase dir (flat-phase, no
      // slices/<SID>/ subdir), which makes tasksDir a single directory shared by
      // every slice in the milestone rather than this slice's own.
      const tasksDirIsShared = !!slicePath && !!milestonePath && slicePath === milestonePath;

      // ── Leftover T##-REOPEN.json from a build that kept the reopen reason in a file ──
      // The reopen reason is the task.reopened DB event; this file is never read.
      for (const dir of new Set([tasksDir, slicePath])) {
        if (!dir || !checkedPath(dir, "directory")) continue;
        let names: string[] = [];
        try { names = readdirSync(dir); } catch { /* non-fatal */ }
        for (const f of names) {
          if (!f.endsWith("-REOPEN.json")) continue;
          const reopenPath = join(dir, f);
          const relReopenPath = relative(basePath, reopenPath);
          if (issues.some(i => i.code === "orphan_reopen_reason_file" && i.file === relReopenPath)) continue;
          const diskTaskId = f.replace(/-REOPEN\.json$/, "");
          issues.push({ severity: "info", code: "orphan_reopen_reason_file", scope: "task",
            unitId: `${unitId}/${diskTaskId}`,
            message: `Task ${unitId}/${diskTaskId} has a leftover ${f} from an older build — the reopen reason is a database row now and this file is not read`,
            file: relReopenPath, fixable: true });
          if (shouldFix("orphan_reopen_reason_file")) {
            const file = checkedPath(reopenPath, "entry");
            if (!file) continue;
            rmSync(file, { force: true });
            fixesApplied.push(`removed leftover ${f} for ${unitId}/${diskTaskId}`);
          }
        }
      }
      if (!tasksDir) {
        // Pending slices haven't been planned yet — tasks/ is created on demand.
        // Skipped slices may legitimately never create tasks/.
        if (slice.pending || slice.skipped) continue;
        // Flat-phase: tasks are embedded in plan files; no tasks/ subdir expected.
        if (!existsSync(legacyMilestonesDir(basePath))) continue;
        issues.push({
          severity: slice.done ? "warning" : "error",
          code: "missing_tasks_dir",
          scope: "slice",
          unitId,
          message: slice.done
            ? `Missing tasks directory for ${unitId} (slice is complete \u2014 cosmetic only)`
            : `Missing tasks directory for ${unitId}`,
          file: relSlicePath(basePath, milestoneId, slice.id),
          fixable: true,
        });
        if (fix) {
          const tasks = checkedPath(join(slicePath, "tasks"), "directory");
          if (!tasks) continue;
          mkdirSync(tasks, { recursive: true });
          fixesApplied.push(`created ${tasks}`);
        }
      }

      // Plan tasks come from the DB (ADR-017): the PLAN projection is display only.
      let plan: { tasks: Array<{ id: string; done: boolean; title: string; estimate?: string }> } | null = null;
      const dbTasks = readSliceTasks(milestoneId, slice.id);
      if (dbTasks.length > 0) {
        plan = { tasks: dbTasks.map(t => ({ id: t.id, done: t.done, title: t.title, estimate: t.estimate || undefined })) };
      }
      if (!plan) {
        if (!slice.done) {
          issues.push({
            severity: "warning",
            code: "missing_slice_plan",
            scope: "slice",
            unitId,
            message: `Slice ${unitId} has no plan file`,
            file: relSliceFile(basePath, milestoneId, slice.id, "PLAN"),
            fixable: false,
          });
        }
        continue;
      }

      // ── Duplicate task IDs ───────────────────────────────────────────────
      const taskIdCounts = new Map<string, number>();
      for (const task of plan.tasks) taskIdCounts.set(task.id, (taskIdCounts.get(task.id) ?? 0) + 1);
      for (const [taskId, count] of taskIdCounts) {
        if (count > 1) {
          issues.push({ severity: "error", code: "duplicate_task_id", scope: "slice", unitId,
            message: `Task ID "${taskId}" appears ${count} times in ${slice.id}-PLAN.md — duplicate IDs cause dispatch failures`,
            file: relSliceFile(basePath, milestoneId, slice.id, "PLAN"), fixable: false });
        }
      }

      // ── Task files on disk not in plan ────────────────────────────────────
      try {
        if (tasksDir) {
          const planTaskIds = new Set(plan.tasks.map(t => t.id));
          for (const f of readdirSync(tasksDir)) {
            if (!f.endsWith("-SUMMARY.md")) continue;
            const diskTaskId = f.replace(/-SUMMARY\.md$/, "");
            // In flat-phase layouts resolveSlicePath() falls back to the phase
            // dir when no slices/<SID>/ subdir exists, so resolveTasksDir()
            // hands back ONE shared <phase>/tasks/ for every slice. Its listing
            // then holds every slice's task summaries, and comparing all of them
            // against a single slice's plan reports each foreign summary as
            // missing from every slice that does not own it.
            //
            // Only attribute a summary to this slice when we can actually prove
            // ownership. A slice-qualified id ("S06.T02") names its owner. An
            // unqualified id ("T02") in a shared dir is unattributable from the
            // filename alone, so skip it rather than guess — a missed finding is
            // better than one false positive per sibling slice. In a genuine
            // per-slice tasks/ dir every file does belong to this slice, so the
            // original unfiltered behavior is preserved there.
            if (tasksDirIsShared) {
              const dot = diskTaskId.indexOf(".");
              if (dot <= 0 || diskTaskId.slice(0, dot) !== slice.id) continue;
            }
            if (!planTaskIds.has(diskTaskId)) {
              issues.push({ severity: "info", code: "task_file_not_in_plan", scope: "slice", unitId,
                message: `Task summary "${f}" exists on disk but "${diskTaskId}" is not in ${slice.id}-PLAN.md`,
                file: relTaskFile(basePath, milestoneId, slice.id, diskTaskId, "SUMMARY"), fixable: false });
            }
          }
        }
      } catch { /* non-fatal */ }

      let allTasksDone = plan.tasks.length > 0;
      for (const task of plan.tasks) {
        const taskUnitId = `${unitId}/${task.id}`;
        const summaryPath = resolveTaskFile(basePath, milestoneId, slice.id, task.id, "SUMMARY");
        const hasSummary = !!(summaryPath && await loadFile(summaryPath));

        // Must-have verification
        if (task.done && hasSummary) {
          const taskPlanPath = resolveTaskFile(basePath, milestoneId, slice.id, task.id, "PLAN");
          if (taskPlanPath) {
            const taskPlanContent = await loadFile(taskPlanPath);
            if (taskPlanContent) {
              const mustHaves = parseTaskPlanMustHaves(taskPlanContent);
              if (mustHaves.length > 0) {
                const summaryContent = await loadFile(summaryPath!);
                const mentionedCount = summaryContent
                  ? countMustHavesMentionedInSummary(mustHaves, summaryContent)
                  : 0;
                if (mentionedCount < mustHaves.length) {
                  issues.push({
                    severity: "warning",
                    code: "task_done_must_haves_not_verified",
                    scope: "task",
                    unitId: taskUnitId,
                    message: `Task ${task.id} has ${mustHaves.length} must-haves but summary addresses only ${mentionedCount}`,
                    file: relTaskFile(basePath, milestoneId, slice.id, task.id, "SUMMARY"),
                    fixable: false,
                  });
                }
              }
            }
          }
        }

        // ── Future timestamp check ─────────────────────────────────────
        if (task.done && hasSummary && summaryPath) {
          try {
            const rawSummary = await loadFile(summaryPath);
            const m = rawSummary?.match(/^completed_at:\s*(.+)$/m);
            if (m) {
              const ts = new Date(m[1].trim());
              if (!isNaN(ts.getTime()) && ts.getTime() > Date.now() + 24 * 60 * 60 * 1000) {
                issues.push({ severity: "warning", code: "future_timestamp", scope: "task", unitId: taskUnitId,
                  message: `Task ${task.id} has completed_at "${m[1].trim()}" which is more than 24h in the future`,
                  file: relTaskFile(basePath, milestoneId, slice.id, task.id, "SUMMARY"), fixable: false });
              }
            }
          } catch { /* non-fatal */ }
        }

        allTasksDone = allTasksDone && task.done;
      }

      // Blocker-without-replan detection
      // Skip when all tasks are done — the blocker was implicitly resolved
      // within the task and the slice is not stuck (#3105 Bug 2).
      const replanPath = resolveSliceFile(basePath, milestoneId, slice.id, "REPLAN");
      if (!replanPath && !allTasksDone) {
        for (const task of plan.tasks) {
          if (!task.done) continue;
          const summaryPath = resolveTaskFile(basePath, milestoneId, slice.id, task.id, "SUMMARY");
          if (!summaryPath) continue;
          const summaryContent = await loadFile(summaryPath);
          if (!summaryContent) continue;
          const summary = parseSummary(summaryContent);
          if (summary.frontmatter.blocker_discovered) {
            issues.push({
              severity: "warning",
              code: "blocker_discovered_no_replan",
              scope: "slice",
              unitId,
              message: `Task ${task.id} reported blocker_discovered but no REPLAN.md exists for ${slice.id} \u2014 slice may be stuck`,
              file: relSliceFile(basePath, milestoneId, slice.id, "REPLAN"),
              fixable: false,
            });
            break;
          }
        }
      }

      // ── Stale REPLAN: exists but all tasks done ────────────────────────
      if (replanPath && allTasksDone) {
        issues.push({ severity: "info", code: "stale_replan_file", scope: "slice", unitId,
          message: `${slice.id} has a REPLAN.md but all tasks are done — REPLAN.md may be stale`,
          file: relSliceFile(basePath, milestoneId, slice.id, "REPLAN"), fixable: false });
      }

    }

    // Milestone-level check: all slices done but no validation file
    const milestoneComplete = roadmap.slices.length > 0 && roadmap.slices.every(s => s.done);
    if (milestoneComplete && !resolveMilestoneFile(basePath, milestoneId, "VALIDATION") && !resolveMilestoneFile(basePath, milestoneId, "SUMMARY")) {
      issues.push({
        severity: "info",
        code: "all_slices_done_missing_milestone_validation",
        scope: "milestone",
        unitId: milestoneId,
        message: `All slices are done but the milestone VALIDATION.md is missing \u2014 milestone is in validating-milestone phase`,
        file: relMilestoneFile(basePath, milestoneId, "VALIDATION"),
        fixable: false,
      });
    }

    // Milestone-level check: all slices done but no milestone summary
    if (milestoneComplete && !resolveMilestoneFile(basePath, milestoneId, "SUMMARY")) {
      // A milestone the database records as complete without a completion
      // event (bulk import, or a database that predates the Domain Operation
      // cutover) has no closeout to render a SUMMARY from: the milestone is
      // not stuck, the closeout is simply absent (#2729).
      const importedComplete = toStatus(dbMilestone?.status ?? "") === "complete"
        && readMilestoneCompletionProjection(milestoneId) === null;
      issues.push({
        severity: importedComplete ? "info" : "warning",
        code: "all_slices_done_missing_milestone_summary",
        scope: "milestone",
        unitId: milestoneId,
        message: importedComplete
          ? `All slices are done and ${milestoneId} is complete in the database, but no completion closeout is recorded (imported or pre-cutover milestone), so no SUMMARY.md can be rendered — save one with gsd_summary_save if wanted`
          : `All slices are done but ${milestoneId}-SUMMARY.md is missing \u2014 milestone is stuck in completing-milestone phase`,
        file: relMilestoneFile(basePath, milestoneId, "SUMMARY"),
        fixable: false,
      });
    }
  }
}
