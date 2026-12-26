import {
  constants,
  copyFileSync,
  existsSync,
  lstatSync,
  readFileSync,
  renameSync,
  unlinkSync,
} from "node:fs";

import {
  computeProjectionSha,
  deriveCompatProjectionKey,
  readCompatMarker,
  writeCompatMarker,
} from "./compat/compat-marker.js";
import { deleteArtifactByPath, getArtifact } from "./gsd-db.js";
import { gsdProjectionRoot, gsdRoot, resolveGsdPathContract } from "./paths.js";
import { withProjectionMutationSync } from "./database-maintenance-fence.js";
import { recordManagedProjectionFile } from "./managed-projection-history.js";
import { removeProjectionFileSync } from "./atomic-write.js";
import { preserveManagedProjectionBeforeMutation } from "./projection-mutation-guard.js";

export interface OperationFencedProjectionCleanupInput {
  artifactPath: string;
  operationId: string;
  isCurrent: () => boolean;
}

let cleanupInterleaveForTest: (() => void) | null = null;

export function _setProjectionCleanupInterleaveForTest(hook: (() => void) | null): void {
  cleanupInterleaveForTest = hook;
}

function restoreTombstone(tombstonePath: string, artifactPath: string): void {
  try {
    copyFileSync(tombstonePath, artifactPath, constants.COPYFILE_EXCL);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  try {
    unlinkSync(tombstonePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/**
 * The roots whose readable projections a reopen removes. Completion renders
 * at the project root and, in a milestone worktree, at the worktree too
 * (#1763), and the next dispatch runs its drift guard at the project root.
 * The abandoned staged task SUMMARY drift repair reads the same roots (#2714).
 */
export function reopenProjectionRoots(basePath: string): string[] {
  return [...new Set([basePath, resolveGsdPathContract(basePath).projectRoot])];
}

export function removeProjectionIfCurrent(input: OperationFencedProjectionCleanupInput): boolean {
  const { artifactPath, operationId, isCurrent } = input;
  return withProjectionMutationSync(artifactPath, () => {
    const tombstonePath = `${artifactPath}.reopen-${operationId}.pending`;
    if (existsSync(tombstonePath)) {
      recordManagedProjectionFile(artifactPath);
      if (!isCurrent()) {
        restoreTombstone(tombstonePath, artifactPath);
        return false;
      }
      unlinkSync(tombstonePath);
    }
    if (!isCurrent()) return false;
    if (!existsSync(artifactPath)) return true;
    if (lstatSync(artifactPath).isDirectory()) {
      throw new Error(`reopen projection cleanup path is a directory: ${artifactPath}`);
    }
    cleanupInterleaveForTest?.();
    recordManagedProjectionFile(artifactPath);
    preserveManagedProjectionBeforeMutation(artifactPath, null);
    try {
      renameSync(artifactPath, tombstonePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return isCurrent();
      throw error;
    }
    if (!isCurrent()) {
      restoreTombstone(tombstonePath, artifactPath);
      return false;
    }
    unlinkSync(tombstonePath);
    return true;
  });
}

export function removeOwnedPlanProjection(basePath: string, planPath: string): boolean {
  const projectionKey = deriveCompatProjectionKey(planPath, [gsdProjectionRoot(basePath), gsdRoot(basePath)]);
  const artifact = getArtifact(projectionKey);
  const marker = readCompatMarker(basePath);

  if (existsSync(planPath)) {
    const content = readFileSync(planPath, "utf8");
    const contentSha = computeProjectionSha(content);
    const markerOwnsCurrentContent = marker.projections[projectionKey]?.sha === contentSha;
    const artifactOwnsCurrentContent = artifact?.artifact_type === "PLAN" &&
      computeProjectionSha(artifact.full_content) === contentSha;
    if (!markerOwnsCurrentContent && !artifactOwnsCurrentContent) return false;
    removeProjectionFileSync(planPath);
  } else if (artifact?.artifact_type !== "PLAN") {
    return false;
  }

  if (artifact?.artifact_type === "PLAN") deleteArtifactByPath(projectionKey);
  if (marker.projections[projectionKey]) {
    delete marker.projections[projectionKey];
    writeCompatMarker(basePath, marker);
  }
  return true;
}
