import { lstatSync } from "node:fs";
import { basename, join } from "node:path";

import { verifyExpectedArtifact } from "./auto-recovery.js";
import {
  formatCrashInfo,
  isLockProcessAlive,
  readCrashLock,
  type LockData,
} from "./crash-recovery.js";
import { gsdRoot } from "./paths.js";
import { MILESTONE_ID_RE } from "./milestone-ids.js";
import { plainText } from "../../shared/plain-text.js";
import { isSamePath } from "./safe-path.js";
import { isPlaceOfWorktree, isSavedWorktreePath, savedWorktreeToEnter } from "./worktree-manager.js";
import { resolveWorktreeProjectRoot } from "./worktree-root.js";
import {
  synthesizeCrashRecovery,
  type RecoveryBriefing,
} from "./session-forensics.js";
import { deriveState } from "./state.js";
import type { GSDState } from "./types.js";
import { getRuntimeKv, deleteRuntimeKv } from "./db/runtime-kv.js";
import { isDispatchExecutionOpen } from "./db/unit-dispatches.js";
import { closeAutoPause, listOpenAutoPauseScopes, readOpenAutoPause, readOpenAutoPauseBlockerId } from "./db/writers/auto-pauses.js";
import { readDomainOperationFence } from "./db/writers/lifecycle-commands.js";
import { internalExecutionInvocation } from "./execution-invocation.js";
import { resolveAutoPauseBlockerById, resolvePauseBlockerRow } from "./pause-blocker-domain-operation.js";
import { logWarning } from "./workflow-logger.js";
import { readMilestone, readSlice } from "./db/lifecycle-read.js";
import type { AutoPauseBlockerKind } from "./recovery-policy.js";

export type InterruptedSessionClassification =
  | "none"
  | "running"
  | "recoverable"
  | "stale";

/** The Recovery Classifier action a machine_fixable pause recorded on its row. */
export type RecordedMachinePauseAction = "retry" | "escalate" | "stop";

/**
 * The action a machine_fixable pause's Recovery Classifier route recorded —
 * the `recovery:<failure-kind>/<action>` prefix of the pause reason (ADR-046).
 * Null for a human pause, a pause without a recorded route (an older row), or
 * a recorded action outside the classifier's vocabulary: all of them stay
 * human pauses.
 */
export function recordedMachinePauseAction(
  meta: Pick<PausedSessionMetadata, "blockerKind" | "pauseReason"> | null | undefined,
): RecordedMachinePauseAction | null {
  if (meta?.blockerKind !== "machine_fixable") return null;
  const match = /^recovery:[a-z0-9-]+\/(retry|escalate|stop)(?:\s|\||$)/.exec(meta.pauseReason ?? "");
  return match ? (match[1] as RecordedMachinePauseAction) : null;
}

export interface PausedSessionMetadata {
  pauseId?: string;
  pauseBlockerId?: string;
  milestoneId?: string;
  worktreePath?: string | null;
  originalBasePath?: string;
  /** A folder of the stored pause that is not one of this project. No session goes on from such a pause. */
  otherFolder?: string;
  stepMode?: boolean;
  pausedAt?: string;
  sessionFile?: string | null;
  unitType?: string;
  unitId?: string;
  activeEngineId?: string;
  activeRunDir?: string | null;
  autoStartTime?: number;
  milestoneLock?: string | null;
  pauseReason?: string;
  /** Absent on a pause that an older build stored in runtime_kv. */
  blockerKind?: AutoPauseBlockerKind;
  /** The dispatch row of the unit that was active. Null when the pause had no unit with a dispatch row. */
  dispatchId?: number | null;
}

export interface InterruptedSessionAssessment {
  classification: InterruptedSessionClassification;
  lock: LockData | null;
  pausedSession: PausedSessionMetadata | null;
  state: GSDState | null;
  recovery: RecoveryBriefing | null;
  recoveryPrompt: string | null;
  recoveryToolCallCount: number;
  artifactSatisfied: boolean;
  hasResumableDiskState: boolean;
  isBootstrapCrash: boolean;
}

const LEGACY_DEEP_SETUP_UNITS = new Set([
  "workflow-preferences:WORKFLOW-PREFS",
  "discuss-project:PROJECT",
  "discuss-requirements:REQUIREMENTS",
  "research-decision:RESEARCH-DECISION",
  "research-project:RESEARCH-PROJECT",
]);

function isStalePseudoMilestonePause(meta: PausedSessionMetadata): boolean {
  if (meta.activeEngineId && meta.activeEngineId !== "dev") return false;
  if (
    meta.unitType === "discuss-milestone"
    && typeof meta.unitId === "string"
    && !MILESTONE_ID_RE.test(meta.unitId)
  ) {
    return true;
  }
  if (
    typeof meta.unitType === "string"
    && typeof meta.unitId === "string"
    && LEGACY_DEEP_SETUP_UNITS.has(`${meta.unitType}:${meta.unitId}`)
  ) {
    return true;
  }
  return typeof meta.milestoneId === "string"
    && !MILESTONE_ID_RE.test(meta.milestoneId)
    && typeof meta.unitType === "string"
    && typeof meta.unitId === "string"
    && LEGACY_DEEP_SETUP_UNITS.has(`${meta.unitType}:${meta.unitId}`);
}

/**
 * Retired runtime_kv key (global scope) of the paused-session metadata. The
 * pause is the open auto_pauses row of the worker scope now. Nothing writes
 * this key; it is read only for a pause that an older build stored.
 */
export const PAUSED_SESSION_KV_KEY = "paused_session";

/**
 * Return the current active milestone when a standard auto-mode pause points
 * at a different milestone. Such metadata is stale: replaying it would pin
 * auto-mode to work that has already been superseded in the project queue.
 */
export function getSupersedingActiveMilestoneId(
  meta: PausedSessionMetadata | null,
  state: GSDState | null,
): string | null {
  if (meta?.activeEngineId && meta.activeEngineId !== "dev") return null;
  const pausedMilestoneId = meta?.milestoneId;
  const activeMilestoneId = state?.activeMilestone?.id;
  return pausedMilestoneId && activeMilestoneId && pausedMilestoneId !== activeMilestoneId
    ? activeMilestoneId
    : null;
}

/**
 * The stored pause of this worker's scope: the open pause row, or the pause an
 * older build left in runtime_kv when no row is open.
 */
export function readStoredPausedSession(): PausedSessionMetadata | null {
  return readOpenAutoPause()
    ?? getRuntimeKv<PausedSessionMetadata>("global", "", PAUSED_SESSION_KV_KEY);
}

/** The stored pause. It keeps its folders only when they are this project and a worktree of it. */
export function readPausedSessionMetadata(
  basePath: string,
): PausedSessionMetadata | null {
  const meta = readStoredPausedSession();
  if (!meta) return null;
  if (isStalePseudoMilestonePause(meta)) {
    clearPausedSession();
    return null;
  }
  const { originalBasePath: project, worktreePath } = meta;
  const isThisProject = (path: string) => [basePath, resolveWorktreeProjectRoot(basePath)].some((folder) => isSamePath(folder, path));
  // The project itself was moved: its old folder is gone, and so is the worktree in it.
  let moved = false;
  if (project && !isThisProject(project)) {
    moved = isMissing(project);
    if (!moved) meta.otherFolder = project;
    delete meta.originalBasePath;
  }
  // A worktree that is gone stays in the pause, so that the session can make it again.
  const isGone = !!worktreePath && isMissing(worktreePath) && isPlaceOfWorktree(basePath, basename(worktreePath), worktreePath);
  if (worktreePath && !isGone && !isSavedWorktreePath(basePath, basename(worktreePath), worktreePath)) {
    if (!isThisProject(worktreePath) && !(moved && isMissing(worktreePath))) meta.otherFolder ??= worktreePath;
    meta.worktreePath = null;
  }
  return meta;
}

/** True only when nothing is there. A path that cannot be read is not missing. */
function isMissing(path: string): boolean {
  try {
    return !lstatSync(path, { throwIfNoEntry: false });
  } catch {
    return false;
  }
}

export type PausedFolder =
  | { ok: true; path: string; missing?: string }
  | { ok: false; reason: string };

/**
 * The folder in which a paused session of `milestoneId` goes on. This is the worktree of the milestone
 * that the pause names, or the project when the pause names none or when that worktree does not exist
 * (`missing`). With any other folder in the pause no session goes on, also not in the project. Look
 * again before each use: the folder can change after the pause was read.
 */
export function pausedFolder(
  projectRoot: string,
  milestoneId: string | null | undefined,
  pause: Pick<PausedSessionMetadata, "worktreePath" | "otherFolder"> | null,
): PausedFolder {
  const named = pause?.worktreePath;
  if (!pause?.otherFolder) {
    if (!named) return { ok: true, path: projectRoot };
    const path = milestoneId ? savedWorktreeToEnter(projectRoot, milestoneId, named) : undefined;
    if (path !== undefined) return path === null ? { ok: true, path: projectRoot, missing: named } : { ok: true, path };
  }
  const id = plainText(milestoneId || "this session");
  return {
    ok: false,
    reason: `Auto-mode blocked — the saved pause of ${id} names ${plainText(String(pause?.otherFolder ?? named))}. `
      + `GSD cannot confirm that this folder belongs to ${id} in this project, so it works neither there nor in another folder. The pause stays saved. `
      + `Put the right folder in its place and try again. Or give the pause up: run /gsd park ${id}, then /gsd auto, then /gsd unpark ${id}.`,
  };
}

/**
 * Close the pause of this worker's scope and delete the retired runtime_kv
 * key. Throws when no database is open.
 */
export function clearPausedSession(): void {
  const blockerId = readOpenAutoPauseBlockerId();
  const legacyBlockerId = readStoredPausedSession()?.pauseBlockerId;
  const associatedBlockerId = blockerId ?? legacyBlockerId;
  if (blockerId) {
    resolvePauseBlockerRow({
      blockerId,
      disposition: "resolved",
      resolution: "pause closed: the blocked work resumed or was discarded",
      idempotencyKey: `pause-blocker-resolve-close:${blockerId}`,
      closeCurrentPause: true,
    });
  } else if (associatedBlockerId) {
    const fence = readDomainOperationFence();
    const result = resolveAutoPauseBlockerById({
      blockerId: associatedBlockerId,
      rationale: "pause closed: the blocked work resumed or was discarded",
      invocation: internalExecutionInvocation(`pause-clear:${associatedBlockerId}`),
      expectedRevision: fence.revision,
      expectedAuthorityEpoch: fence.authorityEpoch,
    });
    if (!result.resolved) {
      throw new Error(`Could not close pause blocker ${associatedBlockerId}: ${result.failure ?? "unknown"}`);
    }
  } else {
    closeAutoPause();
  }
  deleteRuntimeKv("global", "", PAUSED_SESSION_KV_KEY);
}

/**
 * The open pauses of a milestone or slice scope whose item is closed or no
 * longer exists. No worker starts for such an item again, so no resume closes
 * the pause.
 */
export function findStaleScopedPauses(): string[] {
  return listOpenAutoPauseScopes().filter((scope) => {
    const [milestoneId, sliceId] = scope.split("/");
    if (!milestoneId) return false;
    const milestone = readMilestone(milestoneId);
    if (!milestone || milestone.closed || milestone.discarded) return true;
    if (!sliceId) return false;
    const slice = readSlice(milestoneId, sliceId);
    return !slice || slice.closed;
  });
}

/** Close every stale scoped pause and return the scopes. The rows stay in the table. */
export function closeStaleScopedPauses(): string[] {
  const stale = findStaleScopedPauses();
  for (const scope of stale) {
    // The item of a stale scoped pause is closed or gone: its human blocker
    // resolves as dismissed (ADR-046). Best-effort — the pause closes anyway.
    const blockerId = readOpenAutoPauseBlockerId(scope);
    closeAutoPause(scope);
    if (blockerId) {
      try {
        resolvePauseBlockerRow({
          blockerId,
          disposition: "dismissed",
          resolution: "stale scoped pause closed: the blocked item no longer exists",
          idempotencyKey: `pause-blocker-resolve-stale:${blockerId}`,
        });
      } catch (err) {
        logWarning("engine", `stale pause blocker resolve failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  return stale;
}

export function isBootstrapCrashLock(lock: LockData | null): boolean {
  return !!(
    lock &&
    lock.unitType === "starting" &&
    lock.unitId === "bootstrap"
  );
}

export function hasResumableDerivedState(state: GSDState | null): boolean {
  return !!(state?.activeMilestone && state.phase !== "complete");
}

export async function assessInterruptedSession(
  basePath: string,
): Promise<InterruptedSessionAssessment> {
  const pausedSession = readPausedSessionMetadata(basePath);
  const folder = pausedFolder(basePath, pausedSession?.milestoneId, pausedSession);
  const assessmentBasePath = folder.ok ? folder.path : basePath;
  const lock = readCrashLock(basePath);

  if (!lock && !pausedSession) {
    return {
      classification: "none",
      lock: null,
      pausedSession: null,
      state: null,
      recovery: null,
      recoveryPrompt: null,
      recoveryToolCallCount: 0,
      artifactSatisfied: false,
      hasResumableDiskState: false,
      isBootstrapCrash: false,
    };
  }

  if (lock && lock.pid !== process.pid && isLockProcessAlive(lock)) {
    return {
      classification: "running",
      lock,
      pausedSession,
      state: null,
      recovery: null,
      recoveryPrompt: null,
      recoveryToolCallCount: 0,
      artifactSatisfied: false,
      hasResumableDiskState: false,
      isBootstrapCrash: false,
    };
  }

  const isBootstrapCrash = isBootstrapCrashLock(lock);
  const state = await deriveState(assessmentBasePath);
  const hasResumableDiskState = hasResumableDerivedState(state);
  // The dispatch row decides first: a unit that left the execute stage has no
  // agent session to continue, so its session file is not replayed.
  const executionEnded = lock?.dispatchId != null && !isDispatchExecutionOpen(lock.dispatchId);
  const artifactSatisfied = !!(
    lock &&
    !isBootstrapCrash &&
    (executionEnded || verifyExpectedArtifact(lock.unitType, lock.unitId, assessmentBasePath))
  );

  let recovery: RecoveryBriefing | null = null;
  if (lock && !isBootstrapCrash && !artifactSatisfied) {
    recovery = synthesizeCrashRecovery(
      assessmentBasePath,
      lock.unitType,
      lock.unitId,
      lock.sessionFile,
      join(gsdRoot(assessmentBasePath), "activity"),
    );
  }

  const recoveryToolCallCount = recovery?.trace.toolCallCount ?? 0;
  const recoveryPrompt = recoveryToolCallCount > 0 ? recovery!.prompt : null;

  if (isBootstrapCrash) {
    return {
      classification: pausedSession ? "recoverable" : "stale",
      lock,
      pausedSession,
      state,
      recovery,
      recoveryPrompt,
      recoveryToolCallCount,
      artifactSatisfied,
      hasResumableDiskState,
      isBootstrapCrash: true,
    };
  }

  if (!hasResumableDiskState && pausedSession && !lock && recoveryToolCallCount === 0) {
    return {
      classification: "stale",
      lock,
      pausedSession,
      state,
      recovery,
      recoveryPrompt,
      recoveryToolCallCount,
      artifactSatisfied,
      hasResumableDiskState,
      isBootstrapCrash: false,
    };
  }

  if (lock && artifactSatisfied && !hasResumableDiskState && recoveryToolCallCount === 0) {
    return {
      classification: "stale",
      lock,
      pausedSession,
      state,
      recovery,
      recoveryPrompt,
      recoveryToolCallCount,
      artifactSatisfied,
      hasResumableDiskState,
      isBootstrapCrash: false,
    };
  }

  const hasStrongRecoverySignal =
    hasResumableDiskState || recoveryToolCallCount > 0;

  return {
    classification: hasStrongRecoverySignal ? "recoverable" : "stale",
    lock,
    pausedSession,
    state,
    recovery,
    recoveryPrompt,
    recoveryToolCallCount,
    artifactSatisfied,
    hasResumableDiskState,
    isBootstrapCrash: false,
  };
}

export function formatInterruptedSessionSummary(
  assessment: InterruptedSessionAssessment,
): string[] {
  if (assessment.lock) return [formatCrashInfo(assessment.lock)];

  if (assessment.pausedSession?.milestoneId) {
    return [
      `Paused auto-mode session detected for ${assessment.pausedSession.milestoneId}.`,
    ];
  }

  return ["Paused auto-mode session detected."];
}

export function formatInterruptedSessionRunningMessage(
  assessment: InterruptedSessionAssessment,
): string {
  const pid = assessment.lock?.pid;
  return pid
    ? `Another auto-mode session (PID ${pid}) appears to be running.\nStop it with \`kill ${pid}\` before starting a new session.`
    : "Another auto-mode session appears to be running.";
}
