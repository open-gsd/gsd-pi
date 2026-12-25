import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { hostname } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";

import type { DoctorIssue, DoctorIssueCode } from "./doctor-types.js";
import {
  getAllMilestones,
  getMilestoneLifecycleShadowSnapshot,
  getMilestoneSlices,
  getSliceTasks,
  findWrongKindLifecycleProjectionHeads,
  getArtifact,
  isDbAvailable,
  isMemoriesFtsAvailable,
  repairWrongKindLifecycleProjections,
  _getAdapter,
  listUnappliedLegacyEscalations,
  pruneArtifactRows,
} from "./gsd-db.js";
import { moveProjectionFileToQuarantineSync } from "./atomic-write.js";
import { unparkedType } from "./db/writers/slice-artifact-names.js";
import { MEMORIES_FTS_REBUILT_KEY } from "./db-memory-fts-schema.js";
import {
  completedEventCoversDispatch,
  isAfter,
  latestExplicitReopenAt,
  legacyReopenImportGuidance,
  recordLegacyMilestoneEvents,
  unimportedLegacyMilestoneEvents,
} from "./milestone-reopen-events.js";
import {
  buildMilestoneFileName,
  buildSliceFileName,
  gsdProjectionRoot,
  gsdRoot,
  resolveGsdPathContract,
  resolveMilestoneFile,
  resolveMilestonePath,
  resolveSliceFile,
  resolveTaskFile,
} from "./paths.js";
import { isClosedStatus, isDiscardedMilestoneStatus } from "./status-guards.js";
import {
  listOrphanableRunningAttempts,
  listUnpublishedSucceededAttempts,
  type DoctorRunningAttemptRow,
  latestSliceReopenAt,
} from "./db/lifecycle-queries.js";
import { readMilestones, readSlice, readTask, type MilestoneRead } from "./db/lifecycle-read.js";
import { readProjectionWorkBacklog, repairProjectionWork } from "./projection-worker.js";
import { importFileOverrides, unimportedFileOverrides, type FileOverride } from "./overrides.js";
import { importFileCaptures, unimportedFileCaptures } from "./captures.js";
import { importFileBacklogItems, unimportedFileBacklogItems } from "./backlog.js";
import { formatCost, unimportedLedgerUnits } from "./metrics.js";
import { recordUnitMetricsRows } from "./db/writers/unit-metrics.js";
import { convertResolvedLegacyEscalation, readConvertibleLegacyEscalation } from "./escalation.js";
import { comparableProjectionContent, isUnplannedMilestone, milestoneRenderArtifactPaths } from "./markdown-renderer.js";
import { parseRoadmapSlices } from "./roadmap-slices.js";
import { parseProjectionPlan } from "./schemas/parsers.js";
import { LAYOUT_SEGMENTS } from "./layout-policy.js";
import { resolveCanonicalMilestoneRoot } from "./worktree-manager.js";
import { isCanonicalStagedTaskSummaryProjection } from "./task-summary-projection-classification.js";
import { readMilestoneCloseoutAuthorization } from "./db/milestone-closeout-readiness.js";
import { isDeadLocalAutoWorker } from "./db/auto-workers.js";
import { countUnadoptedHierarchyRows, previewLifecycleBackfill } from "./lifecycle-backfill-domain-operation.js";
import { loadEffectiveGSDPreferences } from "./preferences.js";
import {
  captureMilestoneVerificationSourceRevision,
  diagnoseMilestoneVerificationSourceDrift,
  type VerificationSourceDriftDiagnosis,
} from "./verification-source-integrity.js";
import {
  getWorkflowDatabaseStatus,
  openExistingWorkflowDatabase,
  openWorkflowDatabaseIsolated,
} from "./db-workspace.js";
import {
  describeDormantWorkflowDbLockHolderSkip,
  inspectWorkflowDbLockHolders,
  isDormantWorkflowDbLockHolderSafeToTerminate,
  terminateDormantWorkflowDbLockHolders,
} from "./workflow-db-locks.js";
import { readTerminalTaskRecoveryAbort, taskAttemptArtifactReadiness } from "./artifact-verification.js";
import { readLatestTaskAttempt } from "./task-execution-domain-operation.js";
import { applyTaskSettle } from "./task-settle.js";
import { getProjectAuthorityRow } from "./db/queries.js";

const USER_AUTHORED_ARTIFACT_TYPES = new Set(["CONTEXT", "RESEARCH"]);

/** Canonical lifecycle statuses with no forward transition (#2778): completed, cancelled, blocker-accepted. */
const TERMINAL_LIFECYCLE_STATUSES: ReadonlySet<string> = new Set([
  "completed",
  "cancelled",
  "blocker-accepted",
]);

/** Canonical lifecycle statuses that still have a forward path (#2778). */
const OPEN_LIFECYCLE_STATUSES: ReadonlySet<string> = new Set(["pending", "in_progress", "paused"]);

function isTerminalLifecycleStatus(status: string | null): boolean {
  return status !== null && TERMINAL_LIFECYCLE_STATUSES.has(status);
}

type RunningAttemptRow = DoctorRunningAttemptRow;

/**
 * A running Attempt is orphaned when no live process can settle it: its
 * milestone lease is not currently held, or the lease-holding worker's OS
 * process is gone (#1749). Mirrors the lease/liveness semantics auto-mode uses
 * for dead lease holders. Detected on every run; under `--fix` the Attempt is
 * settled as `interrupted` through applyTaskSettle (#2889) — the same
 * fail-closed gate as `gsd_task_settle`: it refuses a live worker or a
 * replacement lease, and it never publishes or reconciles the lifecycle.
 */
async function reportOrphanedRunningAttempts(
  adapter: ReturnType<typeof _getAdapter> & object,
  basePath: string,
  issues: DoctorIssue[],
  fixesApplied: string[],
  repair: boolean,
): Promise<void> {
  const running = listOrphanableRunningAttempts(adapter);
  if (running.length === 0) return;

  let projectRoot = basePath;
  try {
    projectRoot = realpathSync(basePath);
  } catch {
    // keep the unresolved basePath
  }

  for (const attempt of running) {
    const lease = attempt.worker_id === null || attempt.milestone_lease_token === null
      ? undefined
      : adapter.prepare(`
          SELECT 1 AS held
          FROM milestone_leases
          WHERE milestone_id = :milestone_id
            AND worker_id = :worker_id
            AND fencing_token = :fencing_token
            AND status = 'held'
            AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
        `).get({
          ":milestone_id": attempt.milestone_id,
          ":worker_id": attempt.worker_id,
          ":fencing_token": attempt.milestone_lease_token,
        });
    if (lease) {
      const worker = adapter.prepare(`
        SELECT pid, status, project_root_realpath
        FROM workers WHERE worker_id = :worker_id
      `).get({ ":worker_id": attempt.worker_id }) as
        | { pid: number; status: string; project_root_realpath: string }
        | undefined;
      const processDead = worker !== undefined &&
        worker.status === "active" &&
        worker.project_root_realpath === projectRoot &&
        Number.isInteger(worker.pid) && worker.pid > 0 &&
        worker.pid !== process.pid &&
        (() => {
          try {
            process.kill(worker.pid, 0);
            return false;
          } catch (err) {
            return (err as NodeJS.ErrnoException).code !== "EPERM";
          }
        })();
      if (!processDead) continue;
    }
    const unitId = `${attempt.milestone_id}/${attempt.slice_id}/${attempt.task_id}`;
    const detected =
      `Task ${unitId} has an orphaned running Attempt (${attempt.attempt_id}) with no live process or lease.`;
    if (!repair) {
      issues.push({
        severity: "error",
        code: "orphaned_running_attempt",
        scope: "task",
        unitId,
        message:
          detected +
          " Run `/gsd doctor --fix` to settle it as interrupted, or settle it with " +
          "gsd_task_settle (dry-run first, then apply: true).",
        file: ".gsd/gsd.db",
        fixable: true,
      });
      continue;
    }
    // #2889: the operator consented via --fix; the settle itself is the
    // operator tool's own writer, so a live worker or a replacement lease is
    // refused and the Attempt is only ever settled, never published.
    try {
      const result = await applyTaskSettle({
        invocation: {
          idempotencyKey: `cli:doctor:task.settle:${attempt.attempt_id}`,
          sourceTransport: "internal",
          actorType: "user",
        },
        task: {
          milestoneId: attempt.milestone_id,
          sliceId: attempt.slice_id,
          taskId: attempt.task_id,
        },
        reason: "doctor --fix: orphaned running Attempt with no live process or lease",
        basePath,
      });
      if (result.settled) {
        fixesApplied.push(
          `settled orphaned running Attempt ${attempt.attempt_id} as interrupted (${unitId})`,
        );
        continue;
      }
      issues.push({
        severity: "error",
        code: "orphaned_running_attempt",
        scope: "task",
        unitId,
        message:
          detected + " Automatic settle found no running Attempt to settle (state changed during the run); " +
          "re-run doctor or settle it with gsd_task_settle (dry-run first, then apply: true).",
        file: ".gsd/gsd.db",
        fixable: false,
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      issues.push({
        severity: "error",
        code: "orphaned_running_attempt",
        scope: "task",
        unitId,
        message:
          detected + ` Automatic settle refused: ${detail} Settle it with ` +
          "gsd_task_settle (dry-run first, then apply: true).",
        file: ".gsd/gsd.db",
        fixable: false,
      });
    }
  }
}

/**
 * A settled succeeded Attempt at the verify stage whose Task is not terminal
 * (#2417): the durable success never published, and with no running Attempt
 * and no recovery route head nothing re-drives publication on its own.
 * Reports the wedge; re-entering `/gsd auto` resumes publication, and
 * `gsd_task_settle` apply publishes the verified completion. Auto-fix must
 * never publish — publication is evidence-gated, not a repair judgment call.
 */
function reportUnpublishedSucceededAttempts(
  adapter: ReturnType<typeof _getAdapter> & object,
  issues: DoctorIssue[],
): void {
  const stranded = listUnpublishedSucceededAttempts(adapter);

  for (const row of stranded) {
    // The read interface answers whether the Task is terminal: from the
    // legacy row before the Cutover, from the lifecycle row after it.
    if (readTask(row.milestone_id, row.slice_id, row.task_id)?.done) continue;
    const unitId = `${row.milestone_id}/${row.slice_id}/${row.task_id}`;
    issues.push({
      severity: "warning",
      code: "unpublished_succeeded_attempt",
      scope: "task",
      unitId,
      message:
        `Task ${unitId} has a settled succeeded Attempt (${row.attempt_id}) at the verify stage but is not ` +
        `terminal (lifecycle ${row.lifecycle_status}, tasks.status ${row.legacy_status || "unknown"}). If auto-mode ` +
        "is not mid-publication this is a stranded success: re-enter `/gsd auto` to resume publication, or " +
        "apply gsd_task_settle (dry-run first) to publish — it fails closed until a passing host Technical " +
        "Verdict is recorded.",
      file: ".gsd/gsd.db",
      fixable: false,
    });
  }
}

/**
 * A held, non-expired milestone lease whose holder worker's local process is
 * verifiably dead blocks gsd_plan_milestone with no live reclaimer (#2375).
 * Reports the wedge; re-running gsd_plan_milestone reclaims the lease via the
 * dead-holder reclaim path.
 */
function reportOrphanedMilestoneLeases(
  adapter: ReturnType<typeof _getAdapter> & object,
  basePath: string,
  issues: DoctorIssue[],
): void {
  const held = adapter.prepare(`
    SELECT milestone_id, worker_id
    FROM milestone_leases
    WHERE status = 'held'
      AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
    ORDER BY milestone_id
  `).all() as unknown as Array<{ milestone_id: string; worker_id: string }>;

  for (const lease of held) {
    if (!isDeadLocalAutoWorker(lease.worker_id, basePath)) continue;
    issues.push({
      severity: "error",
      code: "orphaned_milestone_lease",
      scope: "milestone",
      unitId: lease.milestone_id,
      message:
        `Milestone ${lease.milestone_id} is leased by worker ${lease.worker_id} whose local process is dead. ` +
        "Re-running gsd_plan_milestone for this milestone reclaims the lease automatically.",
      file: ".gsd/gsd.db",
      fixable: false,
    });
  }
}


function relativeFile(basePath: string, filePath: string): string {
  return relative(basePath, filePath).split("\\").join("/");
}

function normalizedArtifactType(artifactType: string): string {
  return artifactType.trim().toUpperCase();
}

function isUserAuthoredArtifactType(artifactType: string): boolean {
  return USER_AUTHORED_ARTIFACT_TYPES.has(normalizedArtifactType(artifactType));
}

function userContentRecoveryCommand(artifactType: string): string {
  return normalizedArtifactType(artifactType) === "CONTEXT" ? "/gsd discuss" : "/gsd auto";
}

function userContentMissingMessage(path: string, artifactType: string): string {
  const type = normalizedArtifactType(artifactType) || "UNKNOWN";
  return `Artifact \`${path}\` is a user-authored ${type} file recorded in the database but missing from disk. Re-run \`${userContentRecoveryCommand(type)}\` in this milestone to regenerate it.`;
}

function artifactPathRelativeToGsd(artifactPath: string): string {
  const parts = artifactPath.split(/[\\/]+/);
  const gsdIndex = parts.lastIndexOf(".gsd");
  if (gsdIndex < 0 || gsdIndex === parts.length - 1) return artifactPath;
  return parts.slice(gsdIndex + 1).join("/");
}

function isPathInside(basePath: string, candidatePath: string): boolean {
  const rel = relative(basePath, candidatePath);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function reportCheckboxDbStatusDivergence(
  issues: DoctorIssue[],
  basePath: string,
  filePath: string,
  scope: "slice" | "task",
  unitId: string,
  status: string,
  checkboxDone: boolean,
): void {
  const dbDone = isClosedStatus(status);
  if (checkboxDone === dbDone) return;

  issues.push({
    severity: "error",
    code: "checkbox_db_status_divergence",
    scope,
    unitId,
    message: `${scope === "slice" ? "Slice" : "Task"} ${unitId} is ${dbDone ? "closed" : "open"} in the database (status: ${status}) but the markdown checkbox is ${checkboxDone ? "checked" : "unchecked"}.`,
    file: relativeFile(basePath, filePath),
    fixable: false,
  });
}

/** Every Milestone of the read interface (db/lifecycle-read.ts) by id. */
function readMilestonesById(): Map<string, MilestoneRead> {
  return new Map(readMilestones().map((milestone) => [milestone.id, milestone]));
}

function bareDuplicateMilestoneId(milestoneId: string): string | null {
  const match = milestoneId.match(/^(M\d{3})-[a-z0-9]{6}$/i);
  return match?.[1]?.toUpperCase() ?? null;
}

function checkboxDbStatusMilestoneIds(basePath: string, milestoneIds: string[]): string[] {
  if (!hasFlatPhaseLayout(basePath)) return milestoneIds;

  // Flat-phase directories are keyed by phase number. A restored
  // M003-xxxxxx row alongside M003 is a stale duplicate for the same
  // phases/03-* projection, so checking both can compare DB status against two
  // competing PLAN files and report a persistent false divergence.
  const allIds = new Set(milestoneIds.map((id) => id.toUpperCase()));
  return milestoneIds.filter((milestoneId) => {
    const bareId = bareDuplicateMilestoneId(milestoneId);
    return !bareId || !allIds.has(bareId);
  });
}

function checkProjectionCheckboxDbStatus(basePath: string, milestoneIds: string[], issues: DoctorIssue[]): void {
  for (const milestoneId of milestoneIds) {
    const artifactBasePath = resolveCanonicalMilestoneRoot(basePath, milestoneId);
    const roadmapPath = resolveMilestoneFile(artifactBasePath, milestoneId, "ROADMAP");
    const slices = getMilestoneSlices(milestoneId);

    if (roadmapPath && existsSync(roadmapPath)) {
      try {
        const roadmap = readFileSync(roadmapPath, "utf-8");
        const sliceDoneById = new Map(parseRoadmapSlices(roadmap).map((entry) => [entry.id, entry.done]));
        for (const slice of slices) {
          const checkboxDone = sliceDoneById.get(slice.id);
          if (checkboxDone === undefined) continue;
          reportCheckboxDbStatusDivergence(
            issues,
            basePath,
            roadmapPath,
            "slice",
            `${milestoneId}/${slice.id}`,
            slice.status,
            checkboxDone,
          );
        }
      } catch {
        // Non-fatal — checkbox drift diagnostics must never block doctor.
      }
    }

    for (const slice of slices) {
      const planPath = resolveSliceFile(artifactBasePath, milestoneId, slice.id, "PLAN");
      if (!planPath || !existsSync(planPath)) continue;
      try {
        const plan = readFileSync(planPath, "utf-8");
        // parseProjectionPlan reads the projection's task checkboxes (the flat-phase
        // <tasks> block / ## Tasks section), so a stray task-style checkbox
        // line elsewhere in PLAN.md (e.g. a Must-Haves or Verification bullet
        // above <tasks>) can no longer hide real drift or fake a divergence.
        const taskDoneById = new Map(parseProjectionPlan(plan).tasks.map((entry) => [entry.id, entry.done]));
        for (const task of getSliceTasks(milestoneId, slice.id)) {
          const checkboxDone = taskDoneById.get(task.id);
          if (checkboxDone === undefined) continue;
          reportCheckboxDbStatusDivergence(
            issues,
            basePath,
            planPath,
            "task",
            `${milestoneId}/${slice.id}/${task.id}`,
            task.status,
            checkboxDone,
          );
        }
      } catch {
        // Non-fatal — checkbox drift diagnostics must never block doctor.
      }
    }
  }
}

function isClearedByMilestoneReRender(
  basePath: string,
  issue: DoctorIssue,
  reRenderedMilestoneIds: Set<string>,
): boolean {
  if (issue.code === "artifact_file_missing") {
    return Boolean(issue.file) && artifactExistsOnDisk(basePath, issue.file!);
  }
  if (issue.code !== "checkbox_db_status_divergence" || issue.scope !== "slice") return false;
  const milestoneId = issue.unitId.split("/")[0] ?? "";
  if (!reRenderedMilestoneIds.has(milestoneId)) return false;
  const roadmapPath = resolveMilestoneFile(basePath, milestoneId, "ROADMAP");
  return Boolean(roadmapPath && issue.file) && issue.file === relativeFile(basePath, roadmapPath!);
}

function artifactExistsOnDisk(basePath: string, artifactPath: string, row?: ArtifactRow): boolean {
  return resolveArtifactDiskPath(basePath, artifactPath, row) !== null;
}

/**
 * Move a divergent artifact file into `.gsd/quarantine/artifacts/<stamp>/`
 * before its DB row is pruned, so the file's evidence survives the repair.
 * Returns the quarantine path, or null when the file is already gone.
 */
function quarantineArtifactFile(basePath: string, artifactPath: string, row?: ArtifactRow): string[] {
  // A save from a worktree writes project and worktree projections: every
  // existing copy must move, or the survivors keep tripping the disk-only
  // drift guard after the shared row is pruned (#2994).
  const destinations: string[] = [];
  for (const abs of resolveAllArtifactDiskPaths(basePath, artifactPath, row)) {
    const dest = moveProjectionFileToQuarantineSync(abs, join(basePath, ".gsd", "quarantine", "artifacts"));
    if (dest) destinations.push(dest);
  }
  return destinations;
}

/** Every existing on-disk copy of the artifact, across all candidate roots. */
function resolveAllArtifactDiskPaths(basePath: string, artifactPath: string, row?: ArtifactRow): string[] {
  const relativeArtifactPath = artifactPathRelativeToGsd(artifactPath);
  const found = new Set<string>();
  if (isAbsolute(relativeArtifactPath)) {
    if (existsSync(relativeArtifactPath)) found.add(relativeArtifactPath);
    return [...found];
  }
  const roots = [gsdProjectionRoot(basePath), gsdRoot(basePath)];
  if (row?.milestone_id) {
    const artifactBasePath = resolveCanonicalMilestoneRoot(basePath, row.milestone_id);
    if (artifactBasePath !== basePath) roots.push(gsdProjectionRoot(artifactBasePath), gsdRoot(artifactBasePath));
  }
  for (const root of roots) {
    const candidate = join(root, relativeArtifactPath);
    if (isPathInside(root, candidate) && existsSync(candidate)) found.add(candidate);
  }
  if (row && isMilestonesArtifactPath(row.path)) {
    const flatPath = resolveFlatPhaseArtifactDiskPath(basePath, row);
    if (flatPath && existsSync(flatPath)) found.add(flatPath);
  }
  return [...found];
}

function resolveLiteralArtifactDiskPath(basePath: string, artifactPath: string, row?: ArtifactRow): string | null {
  const relativeArtifactPath = artifactPathRelativeToGsd(artifactPath);
  if (isAbsolute(relativeArtifactPath)) {
    return existsSync(relativeArtifactPath) ? relativeArtifactPath : null;
  }
  for (const root of [gsdProjectionRoot(basePath), gsdRoot(basePath)]) {
    const candidate = join(root, relativeArtifactPath);
    if (isPathInside(root, candidate) && existsSync(candidate)) return candidate;
  }
  if (row?.milestone_id) {
    const artifactBasePath = resolveCanonicalMilestoneRoot(basePath, row.milestone_id);
    if (artifactBasePath !== basePath) {
      for (const root of [gsdProjectionRoot(artifactBasePath), gsdRoot(artifactBasePath)]) {
        const candidate = join(root, relativeArtifactPath);
        if (isPathInside(root, candidate) && existsSync(candidate)) return candidate;
      }
    }
  }
  return null;
}

function relativeToGsdRoot(basePath: string, diskPath: string): string | null {
  for (const root of [gsdProjectionRoot(basePath), gsdRoot(basePath)]) {
    if (!isPathInside(root, diskPath)) continue;
    return relative(root, diskPath).split("\\").join("/");
  }
  return null;
}

function isFlatPhaseDiskPath(basePath: string, diskPath: string): boolean {
  return relativeToGsdRoot(basePath, diskPath)?.startsWith(`${LAYOUT_SEGMENTS.level1}/`) ?? false;
}

function hasFlatPhaseLayout(basePath: string): boolean {
  return existsSync(join(gsdProjectionRoot(basePath), LAYOUT_SEGMENTS.level1));
}

function resolveFlatPhaseArtifactDiskPath(basePath: string, row: ArtifactRow): string | null {
  if (!hasFlatPhaseLayout(basePath)) return null;
  if (!row.milestone_id) return null;
  const artifactType = normalizedArtifactType(row.artifact_type);
  if (!artifactType) return null;

  if (row.slice_id && row.task_id) {
    const candidate = resolveTaskFile(basePath, row.milestone_id, row.slice_id, row.task_id, artifactType);
    return candidate && isFlatPhaseDiskPath(basePath, candidate) ? candidate : null;
  }

  const candidate = row.slice_id
    ? resolveSliceFile(basePath, row.milestone_id, row.slice_id, artifactType)
    : resolveMilestoneFile(basePath, row.milestone_id, artifactType);

  return candidate && isFlatPhaseDiskPath(basePath, candidate) ? candidate : null;
}

function resolveArtifactDiskPath(basePath: string, artifactPath: string, row?: ArtifactRow): string | null {
  if (row && isMilestonesArtifactPath(row.path)) {
    const flatPath = resolveFlatPhaseArtifactDiskPath(basePath, row);
    if (flatPath) return flatPath;
  }
  return resolveLiteralArtifactDiskPath(basePath, artifactPath, row);
}

function artifactUnitId(row: { milestone_id: string | null; slice_id: string | null; task_id: string | null }): string {
  if (!row.milestone_id) return "project";
  if (row.slice_id && row.task_id) return `${row.milestone_id}/${row.slice_id}/${row.task_id}`;
  if (row.slice_id) return `${row.milestone_id}/${row.slice_id}`;
  return row.milestone_id;
}

function artifactScope(row: { milestone_id: string | null; slice_id: string | null; task_id: string | null }): DoctorIssue["scope"] {
  if (row.task_id) return "task";
  if (row.slice_id) return "slice";
  if (row.milestone_id) return "milestone";
  return "project";
}

type ArtifactRow = {
  path: string;
  artifact_type: string;
  milestone_id: string | null;
  slice_id: string | null;
  task_id: string | null;
};

function sameArtifactIdentity(left: ArtifactRow, right: ArtifactRow): boolean {
  return left.artifact_type === right.artifact_type &&
    left.milestone_id === right.milestone_id &&
    left.slice_id === right.slice_id &&
    left.task_id === right.task_id;
}

function isMilestonesArtifactPath(artifactPath: string): boolean {
  return artifactPathRelativeToGsd(artifactPath).startsWith("milestones/");
}

function expectedMilestonesArtifactPath(row: ArtifactRow): string | null {
  if (!row.milestone_id) return null;
  const artifactType = normalizedArtifactType(row.artifact_type);
  if (!artifactType) return null;
  if (row.slice_id && row.task_id) {
    return `milestones/${row.milestone_id}/slices/${row.slice_id}/tasks/${row.task_id}-${artifactType}.md`;
  }
  if (row.slice_id) {
    return `milestones/${row.milestone_id}/slices/${row.slice_id}/${row.slice_id}-${artifactType}.md`;
  }
  return `milestones/${row.milestone_id}/${row.milestone_id}-${artifactType}.md`;
}

function hasPresentMilestonesReplacement(basePath: string, row: ArtifactRow, artifactRows: ArtifactRow[]): boolean {
  const expectedPath = expectedMilestonesArtifactPath(row);
  if (expectedPath && artifactExistsOnDisk(basePath, expectedPath)) return true;

  return artifactRows.some(
    (other) =>
      other.path !== row.path &&
      isMilestonesArtifactPath(other.path) &&
      sameArtifactIdentity(row, other) &&
      artifactExistsOnDisk(basePath, other.path),
  );
}

function hasPresentFlatPhaseReplacement(basePath: string, row: ArtifactRow, artifactRows: ArtifactRow[]): boolean {
  if (resolveFlatPhaseArtifactDiskPath(basePath, row)) return true;

  return artifactRows.some(
    (other) =>
      other.path !== row.path &&
      !isMilestonesArtifactPath(other.path) &&
      sameArtifactIdentity(row, other) &&
      artifactExistsOnDisk(basePath, other.path, other),
  );
}

function hasNoFlatPhaseFileEquivalent(row: ArtifactRow): boolean {
  const artifactType = normalizedArtifactType(row.artifact_type);
  if (row.slice_id && row.task_id) {
    return artifactType === "PLAN" || artifactType === "SUMMARY";
  }
  return Boolean(row.slice_id && !row.task_id && artifactType === "SUMMARY");
}

function staleMilestonesArtifactRowFixable(basePath: string, row: ArtifactRow, artifactRows: ArtifactRow[]): boolean {
  if (!isMilestonesArtifactPath(row.path)) return false;
  if (!hasFlatPhaseLayout(basePath)) return false;
  if (hasPresentFlatPhaseReplacement(basePath, row, artifactRows)) return true;
  return hasNoFlatPhaseFileEquivalent(row) && !resolveLiteralArtifactDiskPath(basePath, row.path);
}

function stalePhasesArtifactRowFixable(basePath: string, row: ArtifactRow, artifactRows: ArtifactRow[]): boolean {
  const issuePath = artifactPathRelativeToGsd(row.path);
  return issuePath.startsWith(`${LAYOUT_SEGMENTS.level1}/`) &&
    (hasPresentFlatPhaseReplacement(basePath, row, artifactRows) ||
      hasPresentMilestonesReplacement(basePath, row, artifactRows));
}

function staleArtifactRowFixable(basePath: string, row: ArtifactRow, artifactRows: ArtifactRow[]): boolean {
  return staleMilestonesArtifactRowFixable(basePath, row, artifactRows) ||
    stalePhasesArtifactRowFixable(basePath, row, artifactRows);
}

/** Artifact types that only a slice has, so a milestone cannot save one. */
const SLICE_ONLY_ARTIFACT_TYPES = new Set(["PLAN", "REPLAN", "UAT"]);

/**
 * Older releases wrote S02 of M002 to the milestone's file 02-RESEARCH.md
 * (#3237). The database step gave the row its own name; the old file stays and
 * reads as research of the milestone. Reports it only while the milestone has
 * no row at that name and the text is still the slice's text.
 */
function checkSliceCopiesUnderMilestoneName(
  basePath: string,
  artifactRows: ArtifactRow[],
  issues: DoctorIssue[],
  fixesApplied: string[],
  repair: boolean,
): void {
  const paths = new Set(artifactRows.map((row) => row.path));
  for (const row of artifactRows) {
    if (!row.milestone_id || !row.slice_id || row.task_id) continue;
    if (!row.path.startsWith(`${LAYOUT_SEGMENTS.level1}/`)) continue;
    const type = unparkedType(normalizedArtifactType(row.artifact_type));
    const copyPath = `${dirname(row.path)}/${buildMilestoneFileName(row.milestone_id, type)}`;
    if (buildSliceFileName(row.slice_id, type) !== basename(copyPath) || paths.has(copyPath)) continue;
    const text = comparableProjectionContent(getArtifact(row.path)?.full_content ?? "");
    const copies = resolveAllArtifactDiskPaths(basePath, copyPath, row)
      .filter((file) => comparableProjectionContent(readFileSync(file, "utf-8")) === text);
    if (copies.length === 0) continue;
    if (repair) {
      for (const file of copies) {
        moveProjectionFileToQuarantineSync(file, join(basePath, ".gsd", "quarantine", "artifacts"));
      }
      fixesApplied.push(`moved ${copyPath}, an old copy of the ${row.slice_id} ${type}, to .gsd/quarantine/artifacts`);
      continue;
    }
    issues.push({
      severity: "warning",
      code: "slice_copy_under_milestone_name",
      scope: "milestone",
      unitId: row.milestone_id,
      message: `${copyPath} is a copy of the ${row.slice_id} ${type} that an older release wrote under the ${row.milestone_id} name. ` +
        `${row.milestone_id} has no ${type} of its own in the database. Repair removes the copy.` +
        (SLICE_ONLY_ARTIFACT_TYPES.has(type)
          ? ""
          : ` If ${row.milestone_id} had its own ${type}, restore it from Git history and save it again for ${row.milestone_id}.`),
      file: copyPath,
      fixable: true,
    });
  }
}

function staleArtifactPruneMessage(row: ArtifactRow): string {
  return isMilestonesArtifactPath(row.path)
    ? `pruned stale legacy artifact row ${row.path}`
    : `pruned stale flat-phase artifact row ${row.path}`;
}

/**
 * Detects (and under repair, heals) lifecycle/* projection heads that carry a
 * non-canonical kind — the durable signature of a project imported by a build
 * older than the #1659 fix, which enqueued every imported projection as
 * "markdown". trg_workflow_projection_lineage makes kind immutable per chain,
 * so such a head wedges slice/task closeout ("projection work must extend the
 * current logical target head") until the kind is rewritten (#1661).
 * Exported for direct testing.
 */
export function checkLifecycleProjectionKinds(
  issues: DoctorIssue[],
  fixesApplied: string[],
  repair: boolean,
): void {
  let heads = findWrongKindLifecycleProjectionHeads();
  if (heads.length === 0) return;
  if (repair) {
    try {
      for (const repaired of repairWrongKindLifecycleProjections()) {
        fixesApplied.push(
          `rewrote projection kind for ${repaired.projectionKey} (${repaired.projectionKind} → ${repaired.expectedKind}) — pre-#1659 legacy import remediation`,
        );
      }
      heads = findWrongKindLifecycleProjectionHeads();
    } catch {
      // Non-fatal — fall through and report the unrepaired heads below.
    }
  }
  for (const head of heads) {
    issues.push({
      severity: "error",
      code: "lifecycle_projection_wrong_kind",
      scope: "project",
      unitId: head.projectionKey,
      message:
        `Projection head ${head.projectionKey} carries kind "${head.projectionKind}" but the canonical lifecycle writer enqueues "${head.expectedKind}". ` +
        `This project was imported by a pre-#1659 build; slice/task closeout will abort with "projection work must extend the current logical target head" until repaired. ` +
        `Run \`gsd doctor --fix\` to rewrite the projection chain to its canonical kind.`,
      file: ".gsd/gsd.db",
      fixable: true,
    });
  }
}

export function createValidationSourceDriftDoctorIssue(
  milestoneId: string,
  mismatch: { expectedSourceRevision: string; testedSourceRevision: string },
  drift: VerificationSourceDriftDiagnosis,
): DoctorIssue {
  const paths = drift.paths.length > 0
    ? ` Offending source paths: ${drift.paths.join(", ")}.`
    : " Inspect `git status` and the latest commit for the offending source paths.";
  const recovery = drift.autoCommitDetected
    ? " GSD's pre-merge auto-commit is the current HEAD. If it captured unintended files, run `git reset --mixed HEAD^` to preserve them as working-tree changes, remove or ignore unwanted files, then retry."
    : " Restore or remove unintended working-tree changes before retrying.";
  // The only caller, reportMilestoneValidationSourceDrift, inspects closed
  // milestones only — but /gsd validate-milestone requires a ready or
  // in_progress lifecycle, so the old "run /gsd validate-milestone, then
  // /gsd auto" remediation was unexecutable by construction (#2439). State the
  // truth: the pinned receipt is unreachable for a terminal milestone until a
  // re-pin path exists, so the issue is not doctor-fixable.
  return {
    severity: "error",
    code: "validation_source_revision_mismatch",
    scope: "milestone",
    unitId: milestoneId,
    message:
      `Milestone ${milestoneId} validation source revision does not match the current tree ` +
      `(expected ${mismatch.expectedSourceRevision}; tested ${mismatch.testedSourceRevision}).${paths}${recovery} ` +
      `The milestone is closed, so its pinned validation receipt is unreachable: \`/gsd validate-milestone ${milestoneId}\` requires a ready or in_progress lifecycle, and no re-pin path for closed milestones exists yet.`,
    file: drift.paths[0],
    fixable: false,
  };
}

export function reportMilestoneValidationSourceDrift(
  basePath: string,
  issues: DoctorIssue[],
  capture = captureMilestoneVerificationSourceRevision,
): void {
  // Merged milestones often share the project root. Reuse its stable snapshot
  // only within this scan, while checking each milestone's own receipt.
  const snapshot = (root: string) => {
    const preferences = loadEffectiveGSDPreferences(root)?.preferences;
    return { preferences, source: capture(root, preferences) };
  };
  const snapshots = new Map<string, ReturnType<typeof snapshot>>();
  for (const milestone of readMilestones()) {
    if (!milestone.closed) continue;
    const sourceRoot = resolveCanonicalMilestoneRoot(basePath, milestone.id);
    let current = snapshots.get(sourceRoot);
    if (!current) {
      current = snapshot(sourceRoot);
      snapshots.set(sourceRoot, current);
    }
    const { preferences, source } = current;
    if (!source.ok) continue;
    const authorization = readMilestoneCloseoutAuthorization({
      milestoneId: milestone.id,
      sourceRevision: source.sourceRevision,
    });
    if (authorization.authorized) continue;
    const mismatch = authorization.blockers.find(
      (blocker) => blocker.kind === "validation-source-revision-mismatch",
    );
    if (!mismatch || mismatch.kind !== "validation-source-revision-mismatch") continue;
    issues.push(createValidationSourceDriftDoctorIssue(
      milestone.id,
      mismatch,
      diagnoseMilestoneVerificationSourceDrift(sourceRoot, preferences),
    ));
  }
}

/**
 * #2440: legacy/canonical lifecycle shadow drift was invisible — a hierarchy
 * row whose legacy status went terminal while its canonical lifecycle row stayed
 * `ready` fails every terminal-parity check (complete/validate/reopen) with an
 * opaque "canonical and legacy lifecycle mismatch", and doctor reported nothing.
 * This check surfaces the drift itself via the engine's own comparator.
 * Evidence-backed drift converges through the shadow repair on the reopen path;
 * unverifiable drift must be resolved by an operator (#2313 tracks the
 * free-text verification-result classification gap).
 *
 * #2778: the comparison alone cannot distinguish harmful from benign drift.
 * Task claim moves the canonical lifecycle to `in_progress` without writing
 * legacy `tasks.status`, so every claimed-but-unclosed task reads legacy
 * `pending` vs canonical `in_progress` — the normal shape of an in-flight
 * attempt, and of a resumable recovery abort that the dispatch guard already
 * routes through `/gsd recover`. Only the legacy-terminal direction (the #2440
 * shape) lacks a forward-convergence writer; canonical-ahead task drift is
 * downgraded when attempt/recovery state proves the path forward.
 */
export function reportMilestoneLifecycleShadowDrift(issues: DoctorIssue[]): void {
  if (!isDbAvailable()) return;
  // Attempt/recovery evidence lookups must not read a foreign project's
  // imported rows that happen to share the milestone/slice/task identity (#2778).
  const projectId = getProjectAuthorityRow()?.projectId;
  const evidenceScope = projectId ? { projectId } : undefined;
  for (const milestone of getAllMilestones()) {
    const snapshot = getMilestoneLifecycleShadowSnapshot(milestone.id);
    if (snapshot.queryError) continue;
    for (const item of snapshot.items) {
      if (item.classification !== "status_mismatch") continue;
      const identity = item.itemIdentity;
      const { taskId, sliceId } = identity;
      const unitId = [
        identity.milestoneId,
        sliceId,
        taskId,
      ].filter(Boolean).join("/");
      const statusPair =
        `Legacy status "${item.rawLegacyStatus ?? "null"}" does not match canonical lifecycle ` +
        `"${item.rawCanonicalStatus ?? "null"}" for ${unitId}.`;
      const canonicalAheadTask = taskId !== null && sliceId !== null &&
        OPEN_LIFECYCLE_STATUSES.has(item.normalizedLegacyStatus ?? "") &&
        !isTerminalLifecycleStatus(item.normalizedCanonicalStatus) &&
        (item.normalizedCanonicalStatus === "in_progress" || item.normalizedCanonicalStatus === "paused");
      if (taskId !== null && sliceId !== null && canonicalAheadTask) {
        // Same signal the dispatch guard refuses re-dispatch on (#1622/#1754):
        // an agent-owned abort that is still resume-eligible and unresumed.
        const terminalAbort = readTerminalTaskRecoveryAbort(
          identity.milestoneId,
          sliceId,
          taskId,
          evidenceScope,
        );
        if (terminalAbort) {
          issues.push({
            severity: "warning",
            code: "lifecycle_shadow_mismatch",
            scope: "task",
            unitId,
            message:
              `${statusPair} The canonical Task Attempt recovery has aborted ` +
              `(recoveryActionId: ${terminalAbort.recoveryActionId}) and the dispatch guard refuses ` +
              `re-dispatch until it is resumed. After repairing the recorded failure, run \`/gsd recover ${terminalAbort.recoveryActionId}\` ` +
              `or use gsd_task_recovery_resume with concrete repair evidence. Rewriting plans or rebuilding projections ` +
              `does not authorize a new Attempt; the recovery fence remains in force.`,
            file: ".gsd/gsd.db",
            fixable: false,
          });
          continue;
        }
        const attempt = readLatestTaskAttempt(
          { milestoneId: identity.milestoneId, sliceId, taskId },
          evidenceScope,
        );
        if (attempt?.state === "running") continue;
        const readiness = taskAttemptArtifactReadiness(attempt);
        if (readiness) {
          issues.push({
            severity: "warning",
            code: "lifecycle_shadow_mismatch",
            scope: "task",
            unitId,
            message:
              `${statusPair} The latest canonical Task Attempt has a settled Result awaiting ` +
              `${readiness === "verify" ? "verification publication" : "a recovery route"}, which ` +
              `converges the drift when the normal task flow continues.`,
            file: ".gsd/gsd.db",
            fixable: false,
          });
          continue;
        }
        issues.push({
          severity: "error",
          code: "lifecycle_shadow_mismatch",
          scope: "task",
          unitId,
          message:
            `${statusPair} ` +
            (attempt
              ? `The latest Task Attempt (#${attempt.attemptNumber}) is settled with no actionable ` +
                `verification or route head`
              : `No Task Attempt evidence backs the canonical state`) +
            `, so no forward path converges the drift; resolve it manually.`,
          file: ".gsd/gsd.db",
          fixable: false,
        });
        continue;
      }
      issues.push({
        severity: "error",
        code: "lifecycle_shadow_mismatch",
        scope: identity.taskId ? "task" : identity.sliceId ? "slice" : "milestone",
        unitId,
        message:
          `${statusPair} Terminal-parity checks refuse ` +
          `completion, validation, and reopen for this row. Reopen path converges drift backed by ` +
          `durable completion evidence via the lifecycle shadow repair; drift without evidence ` +
          `must be resolved manually.`,
        file: ".gsd/gsd.db",
        fixable: false,
      });
    }
  }
}

export async function checkEngineHealth(
  basePath: string,
  issues: DoctorIssue[],
  fixesApplied: string[],
  options?: {
    repair?: boolean;
    repairDbLock?: boolean;
    /** With `repair`: import OVERRIDES.md blocks, CAPTURES.md sections, BACKLOG.md items and event-log.jsonl milestone events the database does not hold. Set only for a doctor run the operator asked for. */
    importFileOverrides?: boolean;
    lockRecovery?: {
      inspectHolders: typeof inspectWorkflowDbLockHolders;
      terminateHolders: typeof terminateDormantWorkflowDbLockHolders;
      reopen: typeof openExistingWorkflowDatabase;
    };
  },
): Promise<void> {
  const dbPath = resolveGsdPathContract(basePath).projectDb;

  if (!isDbAvailable() && existsSync(dbPath)) {
    const status = getWorkflowDatabaseStatus();
    if (status.lastPhase === "locked") {
      const readOnly = openWorkflowDatabaseIsolated(dbPath);
      // #3052: partition the workers registry by heartbeat freshness. Only a
      // row with a fresh heartbeat is treated as a live session; stale,
      // terminal, and never-registered holders are exactly the orphans this
      // repair exists to release.
      const workerSnapshot: {
        staleStartedAtByPid: Map<number, number>;
        livePids: Set<number>;
      } = { staleStartedAtByPid: new Map(), livePids: new Set() };
      if (readOnly) {
        try {
          const cutoffMs = Date.now() - 5 * 60_000;
          const rows = readOnly.prepare(
            `SELECT pid, started_at, last_heartbeat_at FROM workers
             WHERE host = :host
               AND status IN ('active', 'stopping')`,
          ).all({ ":host": hostname() });
          for (const row of rows) {
            const pid = Number(row["pid"]);
            const startedAtMs = Date.parse(String(row["started_at"]));
            const heartbeatMs = Date.parse(String(row["last_heartbeat_at"]));
            if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isFinite(startedAtMs)) continue;
            // An unparsable heartbeat is ambiguous evidence — treat the row as
            // live (fail closed) rather than routable to the terminable bucket.
            if (!Number.isFinite(heartbeatMs) || heartbeatMs >= cutoffMs) {
              workerSnapshot.livePids.add(pid);
            } else {
              workerSnapshot.staleStartedAtByPid.set(
                pid,
                Math.max(workerSnapshot.staleStartedAtByPid.get(pid) ?? 0, startedAtMs),
              );
            }
          }
        } catch {
          // Older schemas may not have the worker registry; report holders but do not terminate them.
        }
      }
      const readOnlyProbeSucceeded = readOnly !== null;
      readOnly?.close();
      const lockRecovery = options?.lockRecovery;
      const holders = (lockRecovery?.inspectHolders ?? inspectWorkflowDbLockHolders)(dbPath);
      let repaired = false;
      let remainingAfterFix: number[] = [];
      let signaledPids: number[] = [];
      let fixRan = false;
      if (options?.repairDbLock && readOnlyProbeSucceeded) {
        fixRan = true;
        const result = await (lockRecovery?.terminateHolders ?? terminateDormantWorkflowDbLockHolders)(
          holders,
          workerSnapshot,
        );
        remainingAfterFix = result.remaining;
        signaledPids = result.signaled;
        if (result.signaled.length > 0 && (lockRecovery?.reopen ?? openExistingWorkflowDatabase)(basePath).ok) {
          fixesApplied.push(`released workflow database lock held by dormant PID(s): ${result.signaled.join(", ")}`);
          repaired = true;
        }
      }

      if (!repaired) {
        const pids = holders.map((holder) => holder.pid);
        const killablePids = holders
          .filter((holder) => holder.sameUser)
          .map((holder) => holder.pid);
        const holderDetail = pids.length > 0
          ? ` Lock-holder PID(s): ${pids.join(", ")}.`
          : process.platform === "win32"
            ? " Automatic holder discovery is unavailable on Windows; use Resource Monitor to identify the process using gsd.db."
            : " No lock-holder PID could be discovered with lsof/fuser.";
        const killDetail = remainingAfterFix.length > 0
          ? ` SIGTERM did not stop PID(s) ${remainingAfterFix.join(", ")}; stop them manually: ${remainingAfterFix.map((pid) => `kill ${pid}`).join("; ")}.`
          : killablePids.length > 0
            ? ` Stop them manually if active: ${killablePids.map((pid) => `kill ${pid}`).join("; ")}.`
            : "";
        // #3052: `fixable` must reflect what --fix can actually do, and a
        // --fix run that signaled nobody must say why instead of implying
        // only the manual-kill branch applies. A failed read-only probe
        // blocks the repair, so the issue is not fixable in that case either.
        const fixable = process.platform !== "win32"
          && readOnlyProbeSucceeded
          && holders.some((holder) => isDormantWorkflowDbLockHolderSafeToTerminate(holder, workerSnapshot));
        const skipDetail = fixRan
          ? holders
            .filter((holder) => !signaledPids.includes(holder.pid))
            .filter((holder) => !remainingAfterFix.includes(holder.pid))
            .map((holder) =>
              describeDormantWorkflowDbLockHolderSkip(holder, workerSnapshot)
                ?? `PID ${holder.pid}: start-identity recheck failed at signal time`
            )
            .join("; ")
          : "";
        const skippedDetail = fixRan && pids.length > 0 && skipDetail
          ? ` Automated fix skipped — ${skipDetail}.`
          : "";
        issues.push({
          severity: "error",
          code: "db_locked",
          scope: "project",
          unitId: "project",
          message:
            `Workflow database is write-locked by another process; the read-only probe ${readOnlyProbeSucceeded ? "succeeded" : "also failed"}.` +
            holderDetail + skippedDetail + killDetail,
          file: ".gsd/gsd.db",
          fixable,
        });
      }
    } else {
      issues.push({
        severity: "warning",
        code: "db_unavailable",
        scope: "project",
        unitId: "project",
        message: "Database unavailable — using filesystem state derivation (degraded mode). State queries may be slower and less reliable.",
        file: ".gsd/gsd.db",
        fixable: false,
      });
    }
  }

  // Before the reopen checks below, so that they read what this run imports.
  try {
    if (isDbAvailable()) {
      checkUnimportedLegacyMilestoneEvents(
        basePath,
        issues,
        fixesApplied,
        options?.repair === true && options.importFileOverrides === true,
      );
    }
  } catch {
    // Non-fatal — the legacy milestone event check must never block doctor
  }

  // ── DB constraint violation detection (full doctor only, not pre-dispatch per D-10) ──
  try {
    if (isDbAvailable()) {
      const adapter = _getAdapter()!;

      try {
        if (isMemoriesFtsAvailable(adapter)) {
          const runtimeKv = adapter
            .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='runtime_kv'")
            .get();
          const marker = runtimeKv
            ? adapter.prepare(
                "SELECT 1 as present FROM runtime_kv WHERE scope = 'global' AND scope_id = '' AND key = :key",
              ).get({ ":key": MEMORIES_FTS_REBUILT_KEY })
            : undefined;
          if (!marker) {
            issues.push({
              severity: "warning",
              code: "memories_fts_rebuild_missing",
              scope: "project",
              unitId: "project",
              message: `Memory full-text index exists but runtime_kv has no ${MEMORIES_FTS_REBUILT_KEY} marker. The index may be stale or incomplete, so memory search can silently degrade to the LIKE fallback.`,
              file: ".gsd/gsd.db",
              fixable: false,
            });
          }
        }
      } catch {
        // Non-fatal — memory FTS health check failed
      }

      // Pre-#1659 legacy import remediation (#1661): wrong-kind lifecycle
      // projection heads wedge closeout; detect always, rewrite under --fix.
      try {
        checkLifecycleProjectionKinds(issues, fixesApplied, options?.repair === true);
      } catch {
        // Non-fatal — lifecycle projection kind check failed
      }

      try {
        reportMilestoneValidationSourceDrift(basePath, issues);
      } catch {
        // Non-fatal — closeout source drift diagnostics failed
      }

      try {
        reportMilestoneLifecycleShadowDrift(issues);
      } catch {
        // Non-fatal — lifecycle shadow drift diagnostics failed
      }

      try {
        const unadopted = countUnadoptedHierarchyRows();
        if (unadopted > 0) {
          issues.push({
            severity: "warning",
            code: "lifecycle_missing_shadow",
            scope: "project",
            unitId: "project",
            message:
              `${unadopted} milestone, slice or task row(s) have no canonical lifecycle row. ` +
              "Run /gsd db adopt to preview the one-time backfill, then /gsd db adopt --apply.",
            file: ".gsd/gsd.db",
            fixable: false,
          });
        }
        // /gsd db adopt and the opt-in Authority Epoch cutover on open stop on these rows.
        const unmappable = previewLifecycleBackfill().unknownStatuses;
        if (unmappable.length > 0) {
          issues.push({
            severity: "error",
            code: "lifecycle_unmappable_status",
            scope: "project",
            unitId: "project",
            message:
              `${unmappable.length} milestone, slice or task row(s) have a legacy status with no lifecycle mapping, ` +
              "so the lifecycle backfill and the Authority Epoch cutover cannot run: " +
              `${unmappable.map((entry) => `${entry.row}=${JSON.stringify(entry.rawStatus)}`).join(", ")}. ` +
              "Fix each status, then run /gsd db adopt.",
            file: ".gsd/gsd.db",
            fixable: false,
          });
        }
      } catch {
        // Non-fatal — lifecycle coverage diagnostics failed
      }

      // a. Orphaned tasks (task.slice_id points to non-existent slice)
      try {
        const orphanedTasks = adapter
          .prepare(
            `SELECT t.id, t.slice_id, t.milestone_id
             FROM tasks t
             LEFT JOIN slices s ON t.milestone_id = s.milestone_id AND t.slice_id = s.id
             WHERE s.id IS NULL`,
          )
          .all() as Array<{ id: string; slice_id: string; milestone_id: string }>;

        for (const row of orphanedTasks) {
          issues.push({
            severity: "error",
            code: "db_orphaned_task",
            scope: "task",
            unitId: `${row.milestone_id}/${row.slice_id}/${row.id}`,
            message: `Task ${row.id} references slice ${row.slice_id} in milestone ${row.milestone_id} but no such slice exists in the database`,
            fixable: false,
          });
        }
      } catch {
        // Non-fatal — orphaned task check failed
      }

      // b. Orphaned slices (slice.milestone_id points to non-existent milestone)
      try {
        const orphanedSlices = adapter
          .prepare(
            `SELECT s.id, s.milestone_id
             FROM slices s
             LEFT JOIN milestones m ON s.milestone_id = m.id
             WHERE m.id IS NULL`,
          )
          .all() as Array<{ id: string; milestone_id: string }>;

        for (const row of orphanedSlices) {
          issues.push({
            severity: "error",
            code: "db_orphaned_slice",
            scope: "slice",
            unitId: `${row.milestone_id}/${row.id}`,
            message: `Slice ${row.id} references milestone ${row.milestone_id} but no such milestone exists in the database`,
            fixable: false,
          });
        }
      } catch {
        // Non-fatal — orphaned slice check failed
      }

      // d. Duplicate entity IDs (safety check)
      try {
        const dupMilestones = adapter
          .prepare("SELECT id, COUNT(*) as cnt FROM milestones GROUP BY id HAVING cnt > 1")
          .all() as Array<{ id: string; cnt: number }>;
        for (const row of dupMilestones) {
          issues.push({
            severity: "error",
            code: "db_duplicate_id",
            scope: "milestone",
            unitId: row.id,
            message: `Duplicate milestone ID "${row.id}" appears ${row.cnt} times in the database`,
            fixable: false,
          });
        }

        const dupSlices = adapter
          .prepare("SELECT id, milestone_id, COUNT(*) as cnt FROM slices GROUP BY id, milestone_id HAVING cnt > 1")
          .all() as Array<{ id: string; milestone_id: string; cnt: number }>;
        for (const row of dupSlices) {
          issues.push({
            severity: "error",
            code: "db_duplicate_id",
            scope: "slice",
            unitId: `${row.milestone_id}/${row.id}`,
            message: `Duplicate slice ID "${row.id}" in milestone ${row.milestone_id} appears ${row.cnt} times`,
            fixable: false,
          });
        }

        const dupTasks = adapter
          .prepare("SELECT id, slice_id, milestone_id, COUNT(*) as cnt FROM tasks GROUP BY id, slice_id, milestone_id HAVING cnt > 1")
          .all() as Array<{ id: string; slice_id: string; milestone_id: string; cnt: number }>;
        for (const row of dupTasks) {
          issues.push({
            severity: "error",
            code: "db_duplicate_id",
            scope: "task",
            unitId: `${row.milestone_id}/${row.slice_id}/${row.id}`,
            message: `Duplicate task ID "${row.id}" in slice ${row.slice_id} appears ${row.cnt} times`,
            fixable: false,
          });
        }
      } catch {
        // Non-fatal — duplicate ID check failed
      }

      // e. Orphaned running Task Attempts (#1749): a running Attempt whose
      // milestone lease is gone or whose worker process is dead wedges every
      // downstream lifecycle operation ("running Attempt descendant").
      // Detected always; under --fix it is settled as interrupted through
      // applyTaskSettle (#2889) — the operator tool's own fail-closed writer,
      // so a live worker or a replacement lease is never disturbed.
      try {
        await reportOrphanedRunningAttempts(
          adapter,
          basePath,
          issues,
          fixesApplied,
          options?.repair === true,
        );
      } catch {
        // Non-fatal — orphaned running Attempt check failed
      }

      // Settled succeeded Attempts stranded before publication (#2417): the
      // Task is not terminal and nothing re-drives the verify→publish chain.
      try {
        reportUnpublishedSucceededAttempts(adapter, issues);
      } catch {
        // Non-fatal — unpublished succeeded Attempt check failed
      }

      // Held, non-expired milestone leases whose holder worker process is
      // dead (#2375): report only — the planning tool reclaims on its next run.
      try {
        reportOrphanedMilestoneLeases(adapter, basePath, issues);
      } catch {
        // Non-fatal — orphaned milestone lease check failed
      }

      // e. Completed milestone dispatch history but DB reopened without an explicit reopen event.
      try {
        const reopened = adapter
          .prepare(
            `SELECT m.id, ud.started_at, ud.ended_at
             FROM milestones m
             JOIN unit_dispatches ud ON ud.milestone_id = m.id
             WHERE ud.unit_type = 'complete-milestone'
               AND ud.unit_id = m.id
               AND ud.status = 'completed'
             ORDER BY m.id, COALESCE(ud.ended_at, ud.started_at) DESC, ud.id DESC`,
          )
          .all() as Array<{ id: string; started_at: string | null; ended_at: string | null }>;

        // #2398: the dispatch row alone is not completion proof — require a
        // covering milestone.completed event (mirrors the drift detector gate
        // in state-reconciliation/drift/artifact-db.ts). Evaluate every
        // completed dispatch newest-first so a later receiptless row cannot
        // hide an earlier event-backed completion; at most one issue per
        // milestone.
        const milestoneReads = readMilestonesById();
        const flagged = new Set<string>();
        for (const row of reopened) {
          if (flagged.has(row.id)) continue;
          const milestone = milestoneReads.get(row.id);
          if (!milestone || milestone.closed) continue;
          const completedAt = row.ended_at ?? row.started_at ?? null;
          if (!completedEventCoversDispatch(row.id, row.started_at)) continue;
          const reopenAt = latestExplicitReopenAt(row.id);
          if (reopenAt && (!completedAt || Date.parse(reopenAt) > Date.parse(completedAt))) continue;
          flagged.add(row.id);
          issues.push({
            severity: "error",
            code: "completed_milestone_reopened",
            scope: "milestone",
            unitId: row.id,
            message: `Milestone ${row.id} has completed complete-milestone dispatch history but DB status is ${milestone.status}. Explicitly reopen or recover before planning it again.`,
            fixable: false,
          });
        }
      } catch {
        // Non-fatal — completed-milestone reopen check failed
      }

      // f. Artifact rows reference files that no longer exist on disk.
      const missingUserContentArtifacts: Array<{ path: string; artifactType: string }> = [];
      try {
        const artifactRows = adapter
          .prepare(
            `SELECT path, artifact_type, milestone_id, slice_id, task_id
             FROM artifacts
             WHERE path != ''
             ORDER BY path`,
          )
          .all() as ArtifactRow[];

        checkSliceCopiesUnderMilestoneName(basePath, artifactRows, issues, fixesApplied, options?.repair === true);

        const discardedMilestoneIds = new Set(
          readMilestones()
            .filter((milestone) => milestone.discarded)
            .map((milestone) => milestone.id),
        );
        const staleRows: ArtifactRow[] = [];
        for (const row of artifactRows) {
          if (row.milestone_id && discardedMilestoneIds.has(row.milestone_id)) continue;
          const unitId = artifactUnitId(row);
          const issuePath = artifactPathRelativeToGsd(row.path);
          if (artifactExistsOnDisk(basePath, row.path)) continue;
          if (options?.repair && staleArtifactRowFixable(basePath, row, artifactRows)) {
            staleRows.push(row);
            continue;
          }
          if (artifactExistsOnDisk(basePath, row.path, row)) continue;
          if (isUserAuthoredArtifactType(row.artifact_type)) {
            const artifactType = normalizedArtifactType(row.artifact_type);
            missingUserContentArtifacts.push({ path: issuePath, artifactType });
            issues.push({
              severity: "warning",
              code: "artifact_user_content_missing",
              scope: artifactScope(row),
              unitId,
              message: userContentMissingMessage(issuePath, artifactType),
              file: issuePath,
              fixable: false,
            });
            continue;
          }
          issues.push({
            severity: "error",
            code: "artifact_file_missing",
            scope: artifactScope(row),
            unitId,
            message: `Artifact ${issuePath} is recorded in the database as ${row.artifact_type || "UNKNOWN"} but no matching file exists on disk`,
            file: issuePath,
            fixable: staleArtifactRowFixable(basePath, row, artifactRows),
          });
        }
        // One Domain Operation deletes every stale row, so the prune has an
        // operation row and a revision.
        try {
          pruneArtifactRows({ name: "doctor", actorType: "operator" }, staleRows.map((row) => row.path));
          fixesApplied.push(...staleRows.map(staleArtifactPruneMessage));
        } catch (err) {
          // A refused prune (stale view, revision conflict) leaves the rows: report each one.
          for (const row of staleRows) {
            const issuePath = artifactPathRelativeToGsd(row.path);
            issues.push({
              severity: "error",
              code: "artifact_file_missing",
              scope: artifactScope(row),
              unitId: artifactUnitId(row),
              message: `Artifact ${issuePath} has a stale database row and the prune was refused: ${err instanceof Error ? err.message : String(err)}`,
              file: issuePath,
              fixable: true,
            });
          }
        }
      } catch {
        // Non-fatal — artifact file existence check failed
      }
      if (options?.repair) {
        for (const artifact of missingUserContentArtifacts) {
          fixesApplied.push(
            `skipped user-authored ${artifact.artifactType} artifact ${artifact.path} (content cannot be regenerated from the database)`,
          );
        }
      }

      // g. Completion artifacts disagree with open DB hierarchy rows.
      try {
        const rows = adapter
          .prepare(
            `SELECT a.path, a.artifact_type, a.milestone_id, a.slice_id, a.task_id,
                    a.full_content, a.imported_at,
                    (SELECT COUNT(*) FROM tasks tt WHERE tt.milestone_id = a.milestone_id AND tt.slice_id = a.slice_id) AS task_count
             FROM artifacts a
             WHERE a.artifact_type = 'SUMMARY'`,
          )
          .all() as Array<{
            path: string;
            artifact_type: string;
            milestone_id: string;
            slice_id: string | null;
            task_id: string | null;
            full_content: string;
            imported_at: string | null;
            task_count: number;
          }>;

        const milestoneReads = readMilestonesById();
        const seen = new Set<string>();
        const divergentSliceSummaryRows: ArtifactRow[] = [];
        for (const row of rows) {
          const milestone = milestoneReads.get(row.milestone_id);
          if (!milestone || milestone.closed) continue;
          if (!artifactExistsOnDisk(basePath, row.path, row)) continue;
          const reopenAt = latestExplicitReopenAt(row.milestone_id);
          if (!isAfter(row.imported_at, reopenAt)) continue;
          const slice = row.slice_id ? readSlice(row.milestone_id, row.slice_id) : null;
          const task = row.slice_id && row.task_id ? readTask(row.milestone_id, row.slice_id, row.task_id) : null;
          // Doctor's vocabulary contract: report a completion artifact only
          // for a slice that still needs work (`!done`; deferred is done for
          // every reader). The tool gate (#2994) is stricter than this — it
          // also rejects deferred saves — because the runtime dispatch guard
          // flags on `!slice.closed`, which still treats deferred as open.
          const isSliceSummary = row.slice_id && !row.task_id && slice && !slice.done;
          const isTaskSummary = row.slice_id && row.task_id && !task?.done;
          const isTaskArtifactWithoutDbTasks = row.slice_id && row.task_id && Number(row.task_count) === 0;
          if (
            isTaskSummary &&
            task &&
            row.slice_id &&
            row.task_id &&
            isCanonicalStagedTaskSummaryProjection(basePath, {
              path: row.path,
              milestoneId: row.milestone_id,
              sliceId: row.slice_id,
              taskId: row.task_id,
              fullContent: row.full_content,
            }, {
              milestoneId: row.milestone_id,
              sliceId: row.slice_id,
              taskId: row.task_id,
              status: task.status,
              fullSummaryMd: task.full_summary_md ?? "",
            })
          ) {
            continue;
          }
          if (!isSliceSummary && !isTaskSummary && !isTaskArtifactWithoutDbTasks) continue;

          const unitId = row.task_id
            ? `${row.milestone_id}/${row.slice_id}/${row.task_id}`
            : row.slice_id
              ? `${row.milestone_id}/${row.slice_id}`
              : row.milestone_id;
          if (seen.has(unitId)) continue;
          seen.add(unitId);
          // A slice-scoped SUMMARY row on a non-terminal slice is the
          // tool-mistake class (#2994): the save itself should have been
          // rejected, and the sanctioned repair is quarantine + row prune —
          // the file's evidence is preserved, the slice can be completed
          // legitimately afterwards. Task/milestone classes keep their own
          // reconciliation flows and stay unfixable here.
          const divergentSliceSummaryPath = isSliceSummary ? row.path : null;
          if (divergentSliceSummaryPath) {
            divergentSliceSummaryRows.push(row);
            // Sibling rows for the same slice (legacy + flat-path layouts)
            // wedge the runtime guard just the same: collect every class row
            // of the unit, or the survivors keep blocking after the prune.
            for (const sibling of rows) {
              if (sibling === row) continue;
              if (
                sibling.artifact_type === "SUMMARY"
                && !sibling.task_id
                && sibling.slice_id === row.slice_id
                && sibling.milestone_id === row.milestone_id
              ) divergentSliceSummaryRows.push(sibling);
            }
          }
          issues.push({
            severity: "error",
            code: "artifact_db_status_divergence",
            scope: row.task_id ? "task" : row.slice_id ? "slice" : "milestone",
            unitId,
            message: `Completion artifact ${row.path} exists while DB state for ${unitId} is still open or missing. ${
              legacyReopenImportGuidance(basePath, row.milestone_id, row.imported_at) ??
              "Runtime will not import it silently; run explicit recovery/repair after review."
            }${divergentSliceSummaryPath ? " For this slice-scoped SUMMARY row, `/gsd doctor --fix` clears it after review: the file is moved to .gsd/quarantine/artifacts/ and the row is pruned; re-complete the slice to record the work legitimately." : ""}`,
            fixable: divergentSliceSummaryPath !== null,
          });
        }
        // Row-only divergence: a slice-scoped SUMMARY row whose file is
        // already gone (typically quarantined by /gsd rebuild markdown) still
        // trips the runtime row-record guard while the main loop above skips
        // missing files — report and repair the row too (#2994). Pre-reopen
        // rows stay exempt (dead bookkeeping, same as the runtime guard).
        for (const row of rows) {
          if (row.artifact_type !== "SUMMARY" || !row.slice_id || row.task_id) continue;
          if (artifactExistsOnDisk(basePath, row.path, row)) continue;
          const milestone = milestoneReads.get(row.milestone_id);
          if (!milestone || milestone.closed) continue;
          if (!isAfter(row.imported_at, latestExplicitReopenAt(row.milestone_id))) continue;
          const slice = readSlice(row.milestone_id, row.slice_id);
          if (!slice || slice.done) continue;
          // Mirror the runtime guard's slice-reopen exemption: a missing-file
          // row predating the slice's latest explicit reopen is dead
          // bookkeeping from the pre-reopen completion, not a live wedge.
          const latestSliceReopen = latestSliceReopenAt(row.milestone_id, row.slice_id);
          if (latestSliceReopen !== null && !isAfter(row.imported_at, latestSliceReopen)) continue;
          const unitId = artifactUnitId(row);
          if (!seen.has(unitId)) {
            seen.add(unitId);
            issues.push({
              severity: "error",
              code: "artifact_db_status_divergence",
              scope: "slice",
              unitId,
              message: `Completion artifact row ${row.path} exists in the database while slice ${row.slice_id} is ${slice.status} and its file is absent (typically left behind by /gsd rebuild markdown). \`/gsd doctor --fix\` clears it after review by pruning the row; re-complete the slice to record the work legitimately.`,
              fixable: true,
            });
          } else {
            // A missing-file sibling of an already-reported unit still needs
            // its row pruned, but no duplicate diagnostic.
          }
          divergentSliceSummaryRows.push(row);
        }
        // Operator-gated repair for the slice-scoped SUMMARY mistake class
        // (#2994): quarantine the file (evidence preserved), prune the row in
        // one audited Domain Operation. The drift cannot recur — the tool now
        // rejects SUMMARY saves against non-terminal slices.
        if (options?.repair && divergentSliceSummaryRows.length > 0) {
          const quarantined: Array<{ path: string; quarantinePaths: string[] }> = [];
          for (const row of divergentSliceSummaryRows) {
            quarantined.push({ path: row.path, quarantinePaths: quarantineArtifactFile(basePath, row.path, row) });
          }
          try {
            pruneArtifactRows({ name: "doctor", actorType: "operator" }, divergentSliceSummaryRows.map((row) => row.path));
            for (const entry of quarantined) {
              fixesApplied.push(
                entry.quarantinePaths.length > 0
                  ? `Quarantined divergent slice SUMMARY ${artifactPathRelativeToGsd(entry.path)} (${entry.quarantinePaths.length} file${entry.quarantinePaths.length === 1 ? "" : "s"}) and pruned its DB row — re-complete the slice to record the work legitimately.`
                  : `Pruned divergent slice SUMMARY row ${artifactPathRelativeToGsd(entry.path)} (no file on disk).`,
              );
            }
          } catch (err) {
            const first = divergentSliceSummaryRows[0]!;
            // Every collected row is slice-scoped (isSliceSummary gate).
            const refusedUnitId = `${first.milestone_id}/${first.slice_id}`;
            issues.push({
              severity: "error",
              code: "artifact_db_status_divergence",
              scope: "slice",
              unitId: refusedUnitId,
              message: `Divergent slice SUMMARY repair refused (stale view or revision conflict): ${err instanceof Error ? err.message : String(err)}`,
              fixable: true,
            });
          }
        }
      } catch {
        // Non-fatal — artifact/DB status drift check failed
      }
    }
  } catch {
    // Non-fatal — DB constraint checks failed entirely
  }

  // Checkbox-vs-DB divergence detection runs before Projection Work repair
  // so stale re-renders cannot overwrite manually edited markdown first. Runs
  // inside its own try/catch: getAllMilestones / getMilestoneSlices /
  // getSliceTasks issue prepared queries that can throw on a corrupt or locked
  // DB, and like every other DB-touching check here this diagnostic must never
  // block doctor.
  try {
    if (isDbAvailable()) {
      checkProjectionCheckboxDbStatus(
        basePath,
        checkboxDbStatusMilestoneIds(basePath, getAllMilestones().map((milestone) => milestone.id)),
        issues,
      );
    }
  } catch {
    // Non-fatal: checkbox-vs-DB divergence check must never block doctor
  }

  // ── Projection Work ─────────────────────────────────────────────────────
  // Durable Projection Work is the staleness record, not file times. Repair
  // wakes the Projection Worker; then every current row that is not rendered
  // is reported.
  try {
    if (isDbAvailable()) {
      await checkProjectionWork(basePath, issues, fixesApplied, options?.repair === true);
    }
  } catch {
    // Non-fatal — the Projection Work check must never block doctor
  }

  if (isDbAvailable()) {
    checkUnimportedOverrides(
      basePath,
      issues,
      fixesApplied,
      options?.repair === true && options.importFileOverrides === true,
    );
    const importFileRows = options?.repair === true && options.importFileOverrides === true;
    const captures = unimportedFileCaptures(basePath);
    checkUnimportedFileRows(issues, fixesApplied, importFileRows, {
      file: "CAPTURES.md",
      code: "capture_file_entry_unimported",
      rows: captures.map((capture) => ({ id: capture.id, label: `capture ${capture.id} ("${capture.text}", ${capture.status})` })),
      unread: "is not read by triage or the stop guard",
      importRows: () => importFileCaptures(basePath, captures),
    });
    const backlogItems = unimportedFileBacklogItems(basePath);
    checkUnimportedFileRows(issues, fixesApplied, importFileRows, {
      file: "BACKLOG.md",
      code: "backlog_file_item_unimported",
      rows: backlogItems.map((item) => ({ id: item.id, label: `item ${item.id} ("${item.title}")` })),
      unread: "is not listed and cannot be promoted",
      importRows: () => importFileBacklogItems(basePath, backlogItems),
    });
    const ledgerUnits = unimportedLedgerUnits(basePath);
    const ledgerCost = ledgerUnits.reduce((sum, unit) => sum + unit.cost, 0);
    checkUnimportedFileRows(issues, fixesApplied, importFileRows, {
      file: "metrics.json",
      code: "metrics_ledger_units_unimported",
      rows: ledgerUnits.length === 0 ? [] : [{
        id: `${ledgerUnits.length} unit run(s)`,
        label: `ledger of ${ledgerUnits.length} unit run(s) (${formatCost(ledgerCost)})`,
      }],
      unread: "is not counted by the budget ceiling",
      importRows: () => recordUnitMetricsRows(ledgerUnits),
    });
    checkUnappliedLegacyEscalations(basePath, issues, fixesApplied, options?.repair === true);
  }
}

/** Rows of a rendered file that the database does not hold are not read. Report each one; import them on request. */
function checkUnimportedFileRows(
  issues: DoctorIssue[],
  fixesApplied: string[],
  doImport: boolean,
  source: {
    file: string;
    code: DoctorIssueCode;
    rows: Array<{ id: string; label: string }>;
    /** What the workflow does not do with a row while it is not imported. */
    unread: string;
    importRows: () => void;
  },
): void {
  if (source.rows.length === 0) return;
  let importError = "";
  if (doImport) {
    try {
      source.importRows();
      fixesApplied.push(`imported ${source.rows.length} row(s) from ${source.file}: ${source.rows.map((row) => row.id).join(", ")}`);
      return;
    } catch (err) {
      importError = ` The import failed: ${(err as Error).message}.`;
    }
  }
  for (const row of source.rows) {
    issues.push({
      severity: "warning",
      code: source.code,
      scope: "project",
      unitId: "project",
      message: `${source.file} ${row.label} is not in the database and ${source.unread}. Run \`/gsd doctor --fix\` to import it.${importError}`,
      file: `.gsd/${source.file}`,
      fixable: true,
    });
  }
}

/**
 * An escalation the user resolved before the database stored escalations has
 * its response only in a T##-ESCALATION.json file, so the next task does not
 * receive it. Report each one; under repair, store it in the database.
 */
function checkUnappliedLegacyEscalations(
  basePath: string,
  issues: DoctorIssue[],
  fixesApplied: string[],
  repair: boolean,
): void {
  for (const task of listUnappliedLegacyEscalations()) {
    const unitId = `${task.milestone_id}/${task.slice_id}/${task.id}`;
    const legacy = readConvertibleLegacyEscalation(basePath, task);
    let convertError = "";
    if (repair && legacy) {
      try {
        convertResolvedLegacyEscalation(basePath, legacy);
        fixesApplied.push(`stored the escalation response of ${unitId} in the database; the next task of ${task.slice_id} receives it`);
        continue;
      } catch (err) {
        convertError = ` The conversion failed: ${(err as Error).message}.`;
      }
    }
    issues.push({
      severity: "warning",
      code: "escalation_legacy_response_unapplied",
      scope: "task",
      unitId,
      message: legacy
        ? `The user's response to the escalation of ${unitId} is from before escalations were stored in the database and is not carried into the next task. Run \`/gsd doctor --fix\` to store it.${convertError}`
        : `The user's response to the escalation of ${unitId} is from before escalations were stored in the database and is not carried into the next task. It cannot be converted: the file is missing or has no valid response. Give the decision to the next task yourself.`,
      ...(task.escalation_artifact_path ? { file: task.escalation_artifact_path } : {}),
      fixable: legacy !== null,
    });
  }
}

/** OVERRIDES.md blocks the database does not hold are not active. Report each one; import the valid ones on request. */
function checkUnimportedOverrides(
  basePath: string,
  issues: DoctorIssue[],
  fixesApplied: string[],
  doImport: boolean,
): void {
  const importable = (block: FileOverride) => block.scope === "active" || block.scope === "resolved";
  const blocks = unimportedFileOverrides(basePath);
  let imported: FileOverride[] = [];
  let importError = "";
  if (doImport) {
    try {
      imported = blocks.filter(importable);
      importFileOverrides(basePath, imported);
      if (imported.length > 0) {
        fixesApplied.push(`imported ${imported.length} override(s) from OVERRIDES.md: ${imported.map((block) => block.timestamp).join(", ")}`);
      }
    } catch (err) {
      imported = [];
      importError = ` The import failed: ${(err as Error).message}.`;
    }
  }
  for (const block of blocks) {
    if (imported.includes(block)) continue;
    issues.push({
      severity: "warning",
      code: "override_file_block_unimported",
      scope: "project",
      unitId: "project",
      message: importable(block)
        ? `OVERRIDES.md override ${block.timestamp} ("${block.change}", ${block.scope}) is not in the database and is not active. Run \`/gsd doctor --fix\` to import it.${importError}`
        : `OVERRIDES.md override ${block.timestamp} ("${block.change}") has unknown scope "${block.scope}" and cannot be imported. Set its scope to active or resolved, then run \`/gsd doctor --fix\`.`,
      file: ".gsd/OVERRIDES.md",
      fixable: importable(block),
    });
  }
}

/**
 * Milestone reopens and completions that only event-log.jsonl holds are not
 * read by drift detection. Report each one; import them on request.
 */
function checkUnimportedLegacyMilestoneEvents(
  basePath: string,
  issues: DoctorIssue[],
  fixesApplied: string[],
  doImport: boolean,
): void {
  const events = unimportedLegacyMilestoneEvents(basePath);
  if (events.length === 0) return;
  let importError = "";
  if (doImport) {
    try {
      recordLegacyMilestoneEvents(events, "operator");
      fixesApplied.push(
        `imported ${events.length} milestone event(s) from event-log.jsonl: ${events.map((event) => `${event.milestoneId} ${event.kind}`).join(", ")}`,
      );
      return;
    } catch (err) {
      importError = ` The import failed: ${(err as Error).message}.`;
    }
  }
  for (const event of events) {
    issues.push({
      severity: "warning",
      code: "legacy_milestone_event_unimported",
      scope: "milestone",
      unitId: event.milestoneId,
      message: `event-log.jsonl says milestone ${event.milestoneId} was ${event.kind} at ${event.occurredAt}, but the database has no such event and the file is not read. Run \`/gsd doctor --fix\` to import it.${importError}`,
      file: ".gsd/event-log.jsonl",
      fixable: true,
    });
  }
}

function roadmapOnDisk(basePath: string, milestoneId: string): boolean {
  const roadmapPath = resolveMilestoneFile(basePath, milestoneId, "ROADMAP");
  return Boolean(roadmapPath) && existsSync(roadmapPath!);
}

/** The missing-artifact issues of the milestone whose file the milestone render writes. */
function restorableArtifactIssues(basePath: string, issues: DoctorIssue[], milestoneId: string): DoctorIssue[] {
  const missing = issues.filter((issue) =>
    issue.code === "artifact_file_missing" && issue.unitId.split("/")[0] === milestoneId);
  if (missing.length === 0) return missing;
  const rendered = milestoneRenderArtifactPaths(basePath, milestoneId);
  return missing.filter((issue) => Boolean(issue.file) && rendered.has(issue.file!));
}

/**
 * Milestones with a file that the milestone render restores: an open, planned
 * milestone whose ROADMAP file is not on disk, or a milestone that owns a
 * database artifact whose missing file the render writes. Any other missing
 * artifact stays reported and is not a reason to render.
 */
function milestonesWithMissingFiles(
  basePath: string,
  issues: DoctorIssue[],
): Array<{ id: string; roadmapMissing: boolean; restorable: DoctorIssue[] }> {
  return getAllMilestones()
    .filter((milestone) => !isDiscardedMilestoneStatus(milestone.status))
    .map((milestone) => ({
      id: milestone.id,
      roadmapMissing: !isClosedStatus(milestone.status)
        && !isUnplannedMilestone(milestone)
        && !roadmapOnDisk(basePath, milestone.id),
      restorable: restorableArtifactIssues(basePath, issues, milestone.id),
    }))
    .filter(({ roadmapMissing, restorable }) => roadmapMissing || restorable.length > 0);
}

/**
 * Report current Projection Work that is not rendered. Under repair, first
 * requeue dead-lettered work and the file set of each milestone with a missing
 * file, drain, and clear the issues the render fixed. Exported for direct testing.
 */
export async function checkProjectionWork(
  basePath: string,
  issues: DoctorIssue[],
  fixesApplied: string[],
  repair: boolean,
): Promise<void> {
  if (repair) {
    const missing = milestonesWithMissingFiles(basePath, issues);
    const drained = await repairProjectionWork(basePath, missing.map(({ id }) => id));
    if (drained.delivered > 0) fixesApplied.push(`delivered ${drained.delivered} Projection Work row(s)`);
    const reRendered = new Set(missing
      .filter(({ id, roadmapMissing, restorable }) =>
        (roadmapMissing && roadmapOnDisk(basePath, id))
        || restorable.some((issue) => artifactExistsOnDisk(basePath, issue.file!)))
      .map(({ id }) => id));
    for (const id of reRendered) fixesApplied.push(`re-rendered missing projections for ${id}`);
    for (let i = issues.length - 1; i >= 0; i--) {
      if (isClearedByMilestoneReRender(basePath, issues[i]!, reRendered)) issues.splice(i, 1);
    }
  }
  const unowned = new Map<string, number>();
  for (const entry of readProjectionWorkBacklog(basePath)) {
    const where = entry.root ? ` at ${entry.root}` : "";
    if (!entry.hasRenderer) {
      unowned.set(entry.projectionKind, (unowned.get(entry.projectionKind) ?? 0) + 1);
      continue;
    }
    if (entry.deliveryState === "dead_letter") {
      issues.push({
        severity: "warning",
        code: "projection_work_dead_letter",
        scope: "project",
        unitId: entry.projectionKey,
        message: `Projection ${entry.projectionKey} (${entry.projectionKind})${where} stopped retrying after ${entry.attemptCount} failed attempt(s): ${entry.lastError}. Its files stay stale until the next change to it, a doctor repair, or \`/gsd rebuild markdown\`.`,
        file: ".gsd/gsd.db",
        fixable: true,
      });
      continue;
    }
    issues.push({
      severity: entry.attemptCount > 0 ? "warning" : "info",
      code: "projection_work_pending",
      scope: "project",
      unitId: entry.projectionKey,
      message: entry.attemptCount > 0
        ? `Projection ${entry.projectionKey} (${entry.projectionKind})${where} failed ${entry.attemptCount} time(s): ${entry.lastError}. Next attempt at ${entry.nextAttemptAt}.`
        : `Projection ${entry.projectionKey} (${entry.projectionKind}) is ${entry.deliveryState} and not rendered yet.`,
      file: ".gsd/gsd.db",
      fixable: entry.attemptCount === 0,
    });
  }
  if (unowned.size > 0) {
    const kinds = [...unowned].map(([kind, count]) => `${kind}: ${count}`).join(", ");
    issues.push({
      severity: "info",
      code: "projection_work_unrendered",
      scope: "project",
      unitId: "projection-work",
      message: `Projection Work with no registered renderer stays pending (${kinds}). These rows are never reported as rendered.`,
      file: ".gsd/gsd.db",
      fixable: false,
    });
  }
}

/**
 * Surface lifecycle-shadow observation-loss audit events whose loss accounting
 * names `primary_sink_failed` (#2442). When the canonical lifecycle shadow
 * cannot be persisted to its primary sink, the loss event is written outside
 * the DB (audit projection, retry spool, or emergency journal) and nothing
 * else in doctor looked at it — a run could lose shadow observations
 * silently. The incident audit lived in the milestone WORKTREE projection, so
 * every on-disk worktree audit projection is scanned too, registered or not.
 * Matching is structural: only the loss accounting fields decide. Best-effort:
 * missing files, unreadable lines, and a closed database are all skipped;
 * events seen on several surfaces (projection mirrors the DB) count once.
 */
export function checkLifecycleShadowObservationLoss(basePath: string, issues: DoctorIssue[]): void {
  const projectGsd = gsdRoot(basePath);
  const surfaces: Array<{ label: string; path: string }> = [
    { label: "audit projection", path: join(projectGsd, "audit", "events.jsonl") },
    { label: "loss retry spool", path: join(projectGsd, "runtime", "lifecycle-shadow-observation-loss.jsonl") },
    { label: "emergency loss journal", path: join(projectGsd, "lifecycle-shadow-observation-loss.jsonl") },
  ];
  // Milestone worktrees keep their own audit projections (the #2442 incident
  // recorded its loss event in .gsd-worktrees/<MID>/.gsd/audit/events.jsonl).
  // Scan the on-disk containers directly so unregistered directories count.
  for (const container of [join(basePath, ".gsd-worktrees"), join(basePath, ".gsd", "worktrees")]) {
    let entries: string[] = [];
    try {
      entries = readdirSync(container);
    } catch {
      continue;
    }
    for (const entry of entries) {
      surfaces.push({
        label: `worktree ${entry} audit projection`,
        path: join(container, entry, ".gsd", "audit", "events.jsonl"),
      });
    }
  }

  const seenEventIds = new Set<string>();
  let total = 0;
  let latestTs = "";
  let firstHitPath = "";
  const surfacesHit: string[] = [];
  for (const surface of surfaces) {
    if (!existsSync(surface.path)) continue;
    let content: string;
    try {
      content = readFileSync(surface.path, "utf-8");
    } catch {
      continue;
    }
    let count = 0;
    for (const line of content.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("{")) continue;
      let event: { eventId?: unknown; type?: unknown; ts?: unknown; payload?: unknown };
      try {
        event = JSON.parse(trimmed) as typeof event;
      } catch {
        continue;
      }
      if (event.type !== "lifecycle-shadow-observation-loss") continue;
      if (!primarySinkLossReason(event.payload)) continue;
      const dedupeKey = typeof event.eventId === "string" ? event.eventId : "";
      if (dedupeKey && seenEventIds.has(dedupeKey)) continue;
      if (dedupeKey) seenEventIds.add(dedupeKey);
      count += 1;
      if (typeof event.ts === "string" && event.ts > latestTs) latestTs = event.ts;
      if (!firstHitPath) firstHitPath = surface.path;
    }
    if (count > 0) {
      total += count;
      surfacesHit.push(`${count} in ${surface.label} (${surface.path})`);
    }
  }

  if (isDbAvailable()) {
    try {
      const adapter = _getAdapter();
      const rows = adapter?.prepare(`
        SELECT event_id, ts, payload_json
        FROM audit_events
        WHERE type = 'lifecycle-shadow-observation-loss'
          AND payload_json LIKE '%primary_sink_failed%'
      `)?.all() as Array<{ event_id?: unknown; ts?: unknown; payload_json?: unknown }> | undefined;
      for (const row of rows ?? []) {
        let payload: unknown;
        try {
          payload = JSON.parse(String(row.payload_json ?? "null"));
        } catch {
          continue;
        }
        if (!primarySinkLossReason(payload)) continue;
        const dedupeKey = typeof row.event_id === "string" ? row.event_id : "";
        if (dedupeKey && seenEventIds.has(dedupeKey)) continue;
        if (dedupeKey) seenEventIds.add(dedupeKey);
        total += 1;
        if (typeof row.ts === "string" && row.ts > latestTs) latestTs = row.ts;
        if (!firstHitPath) firstHitPath = ".gsd/gsd.db";
      }
    } catch {
      // Older schemas may not carry the audit_events table; the file surfaces
      // above still cover the outside-the-DB loss paths.
    }
  }

  if (total > 0) {
    issues.push({
      severity: "error",
      code: "lifecycle_shadow_observation_loss",
      scope: "project",
      unitId: "project",
      message:
        `${total} lifecycle-shadow observation${total === 1 ? " was" : "s were"} lost to a failed primary sink` +
        `${latestTs ? ` (latest at ${latestTs})` : ""}: ${surfacesHit.join("; ")}. ` +
        "Canonical shadow observations could not be persisted — inspect the loss accounting for the underlying sink error.",
      file: firstHitPath || ".gsd/audit/events.jsonl",
      fixable: false,
    });
  }
}

/**
 * Structural match on the loss accounting only: the top-level reason or any
 * recorded cause must name the primary sink. A payload that merely mentions
 * "primary_sink_failed" in unrelated content must not match.
 */
function primarySinkLossReason(payload: unknown): boolean {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return false;
  const accounting = (payload as { observationLossAccounting?: unknown }).observationLossAccounting;
  if (!accounting || typeof accounting !== "object" || Array.isArray(accounting)) return false;
  const record = accounting as { reason?: unknown; causes?: unknown };
  if (record.reason === "primary_sink_failed") return true;
  if (!Array.isArray(record.causes)) return false;
  return record.causes.some((cause) =>
    Boolean(cause) && typeof cause === "object" &&
    (cause as { reason?: unknown }).reason === "primary_sink_failed",
  );
}
