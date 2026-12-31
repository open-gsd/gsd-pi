/**
 * GSD Activity Log — Save raw chat sessions to .gsd/activity/
 *
 * Before each context wipe in auto-mode, dumps the full session
 * as JSONL. No formatting, no truncation, no information loss.
 * These are debug artifacts — only read when summaries aren't enough.
 *
 * Diagnostic extraction is handled by session-forensics.ts.
 */

import { writeSync, mkdirSync, readdirSync, unlinkSync, statSync, openSync, closeSync, constants } from "node:fs";
import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { statePath } from "./safe-path.js";
import { GSDError, GSD_IO_ERROR } from "./errors.js";

const SEQ_PREFIX_RE = /^(\d+)-/;
import type { ExtensionContext } from "@gsd/pi-coding-agent";
import { gsdRoot } from "./paths.js";
import { redactSecrets } from "./redact-secrets.js";
import { buildAuditEnvelope, emitUokAuditEvent } from "./uok/audit.js";
import { isUnifiedAuditEnabled } from "./uok/audit-toggle.js";
import { unitFileStem } from "./unit-file-name.js";
import { logWarning } from "./workflow-logger.js";

interface ActivityLogState {
  nextSeq: number;
  lastSnapshotKeyByUnit: Map<string, string>;
}

const activityLogState = new Map<string, ActivityLogState>();
/** Last snapshot whose failed save was reported, by project and unit. */
const reportedFailureKeyByUnit = new Map<string, string>();

/**
 * Clear accumulated activity log state (#611).
 * Call when auto-mode stops to prevent unbounded memory growth
 * from lastSnapshotKeyByUnit maps accumulating across units.
 */
export function clearActivityLogState(): void {
  activityLogState.clear();
  reportedFailureKeyByUnit.clear();
}

function scanNextSequence(activityDir: string): number {
  let maxSeq = 0;
  try {
    for (const f of readdirSync(activityDir)) {
      const match = f.match(SEQ_PREFIX_RE);
      if (match) maxSeq = Math.max(maxSeq, parseInt(match[1], 10));
    }
  } catch (e) {
    void e; /* directory not readable — start at 1 */
    return 1;
  }
  return maxSeq + 1;
}

function getActivityState(activityDir: string): ActivityLogState {
  let state = activityLogState.get(activityDir);
  if (!state) {
    state = { nextSeq: scanNextSequence(activityDir), lastSnapshotKeyByUnit: new Map() };
    activityLogState.set(activityDir, state);
  }
  return state;
}

/**
 * Build a lightweight dedup key from session entries without serializing
 * the entire content to a string (#611). Uses entry count + hash of
 * the last few entries as a fingerprint instead of hashing megabytes.
 */
function snapshotKey(unitType: string, unitId: string, entries: unknown[]): string {
  const hash = createHash("sha1");
  hash.update(`${unitType}\0${unitId}\0${entries.length}\0`);
  // Hash only the last 3 entries as a fingerprint — if the session grew,
  // the count change alone detects it; if content changed, the tail hash catches it.
  const tail = entries.slice(-3);
  for (const entry of tail) {
    hash.update(JSON.stringify(entry));
  }
  return hash.digest("hex");
}

function openNextActivityFile(
  activityDir: string,
  state: ActivityLogState,
  stem: string,
): { filePath: string; fd: number } {
  // Use O_CREAT | O_EXCL for atomic "create if absent" — no directory scan needed.
  for (let attempts = 0; attempts < 1000; attempts++) {
    const seq = String(state.nextSeq).padStart(3, "0");
    const filePath = join(activityDir, `${seq}-${stem}.jsonl`);
    try {
      const fd = openSync(filePath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY);
      return { filePath, fd };
    } catch (err: any) {
      if (err?.code === "EEXIST") {
        state.nextSeq++;
        continue;
      }
      throw err;
    }
  }
  // Fallback: should never reach here in practice
  throw new GSDError(GSD_IO_ERROR, `Failed to find available activity log sequence in ${activityDir}`);
}

export function saveActivityLog(
  ctx: ExtensionContext,
  basePath: string,
  unitType: string,
  unitId: string,
): string | null {
  const failureUnit = `${basePath}\0${unitType}\0${unitId}`;
  let key: string | undefined;
  try {
    const entries = ctx.sessionManager.getEntries();
    if (!entries || entries.length === 0) return null;

    // Use lightweight fingerprint instead of serializing all entries (#611)
    key = snapshotKey(unitType, unitId, entries);
    const activityDir = statePath(gsdRoot(basePath), "directory", "activity");
    mkdirSync(activityDir, { recursive: true });

    const stem = unitFileStem(unitType, unitId);
    const state = getActivityState(activityDir);
    if (state.lastSnapshotKeyByUnit.get(stem) === key) return null;

    const { filePath, fd } = openNextActivityFile(activityDir, state, stem);
    state.nextSeq += 1;
    // Stream entries to disk line-by-line instead of building one massive string (#611).
    // For large sessions, the single-string approach allocated hundreds of MB.
    try {
      for (const entry of entries) {
        // Redact secret-shaped substrings before persisting; .gsd/ is skipped by
        // the secret scanner, so raw LLM/tool content could otherwise leak keys.
        writeSync(fd, redactSecrets(JSON.stringify(entry)) + "\n");
      }
    } finally {
      closeSync(fd);
    }
    state.lastSnapshotKeyByUnit.set(stem, key);
    reportedFailureKeyByUnit.delete(failureUnit);

    if (isUnifiedAuditEnabled(basePath)) {
      try {
        emitUokAuditEvent(
          basePath,
          buildAuditEnvelope({
            traceId: `activity:${unitType}:${unitId}`,
            turnId: unitId,
            category: "execution",
            type: "activity-log-saved",
            payload: {
              unitType,
              unitId,
              filePath,
              entryCount: entries.length,
            },
          }),
        );
      } catch (e) {
        logWarning("db", redactSecrets(
          `Activity log saved for ${unitType} ${unitId}, but its audit event was not recorded: ${e instanceof Error ? e.message : String(e)}`,
        ));
      }
    }

    return filePath;
  } catch (e) {
    // Closeout can run twice for one unit. Retry the save, but report it once.
    if (key !== undefined) {
      if (reportedFailureKeyByUnit.get(failureUnit) === key) return null;
      reportedFailureKeyByUnit.set(failureUnit, key);
    }
    logWarning("fs", redactSecrets(
      `Could not save activity log for ${unitType} ${unitId}: ${e instanceof Error ? e.message : String(e)}`,
    ));
    return null;
  }
}

export function pruneActivityLogs(activityDir: string, retentionDays: number): void {
  const root = dirname(activityDir);
  const folder = basename(activityDir);
  const dir = statePath(root, "directory", folder);
  let files: string[];
  try { files = readdirSync(dir); } catch { return; }
  const entries: { seq: number; file: string }[] = [];
  for (const file of files) {
    const match = file.match(SEQ_PREFIX_RE);
    if (match) entries.push({ seq: parseInt(match[1], 10), file });
  }
  if (entries.length === 0) return;
  const maxSeq = Math.max(...entries.map(e => e.seq));
  const cutoff = Date.now() - retentionDays * 86_400_000;
  for (const entry of entries) {
    if (entry.seq === maxSeq) continue;  // always preserve highest-seq
    const file = statePath(root, "entry", folder, entry.file);
    try {
      if (retentionDays === 0 || Math.floor(statSync(file).mtimeMs) <= cutoff) unlinkSync(file);
    } catch { /* file vanished or stat failed — skip */ }
  }
}
