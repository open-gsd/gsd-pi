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
import { isInKnownProjectionFolder, preserveManagedProjectionBeforeMutation } from "./projection-mutation-guard.js";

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
  if (!lstatSync(tombstonePath).isFile()) {
    // A link or a folder goes back as it is; when its place is taken it stays pending.
    if (!lstatSync(artifactPath, { throwIfNoEntry: false })) renameSync(tombstonePath, artifactPath);
    return;
  }
  try {
    copyFileSync(tombstonePath, artifactPath, constants.COPYFILE_EXCL);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    // A newer file took the place, so the pending bytes have no other home.
    if (!isInKnownProjectionFolder(artifactPath)) return;
    preserveManagedProjectionBeforeMutation(artifactPath, null, tombstonePath);
  }
  try {
    unlinkSync(tombstonePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

/**
 * Remove the pending file of a cleanup. Nothing writes to its private name, so
 * the bytes checked here are the bytes removed: known as generated, or copied
 * to quarantine first. Otherwise the file goes back in place.
 */
function removeTombstoneIfCurrent(
  tombstonePath: string,
  { artifactPath, isCurrent }: OperationFencedProjectionCleanupInput,
): boolean {
  if (!lstatSync(tombstonePath).isFile()) {
    restoreTombstone(tombstonePath, artifactPath);
    throw new Error(`reopen projection cleanup path is not a regular file: ${artifactPath}`);
  }
  if (!isCurrent()) {
    restoreTombstone(tombstonePath, artifactPath);
    return false;
  }
  try {
    preserveManagedProjectionBeforeMutation(artifactPath, null, tombstonePath);
  } catch (error) {
    restoreTombstone(tombstonePath, artifactPath);
    throw error;
  }
  unlinkSync(tombstonePath);
  return true;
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
    const pending = lstatSync(tombstonePath, { throwIfNoEntry: false });
    if (!isInKnownProjectionFolder(artifactPath)) {
      if (pending) restoreTombstone(tombstonePath, artifactPath);
      if (!lstatSync(artifactPath, { throwIfNoEntry: false })) return isCurrent();
      throw new Error(`${artifactPath} was left in place because its folder does not belong to a known project.`);
    }
    if (pending) {
      recordManagedProjectionFile(artifactPath);
      if (!removeTombstoneIfCurrent(tombstonePath, input)) return false;
    }
    if (!isCurrent()) return false;
    if (!existsSync(artifactPath)) return true;
    if (!lstatSync(artifactPath).isFile()) {
      throw new Error(`reopen projection cleanup path is not a regular file: ${artifactPath}`);
    }
    cleanupInterleaveForTest?.();
    recordManagedProjectionFile(artifactPath);
    try {
      renameSync(artifactPath, tombstonePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return isCurrent();
      throw error;
    }
    return removeTombstoneIfCurrent(tombstonePath, input);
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
