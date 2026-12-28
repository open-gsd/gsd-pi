// Project/App: gsd-pi
// File Purpose: ADR-047 auto-mode liveness backstop — DB-persisted block
// signatures, trip-at-2 wedge records, and the explicit resume contract.

import { createHash, randomUUID } from 'node:crypto';

import {
  _getAdapter,
  acknowledgeLivenessWedgeRecord,
  clearLivenessBlockSignatures,
  insertLivenessWedgeRecord,
  isDbAvailable,
  reopenLivenessWedgeRecord,
  transaction,
  upsertLivenessBlockSignature,
} from './gsd-db.js';
import { readMilestone } from './db/lifecycle-read.js';
import { getLatestForUnit } from './db/unit-dispatches.js';
import type { WedgeRecheckResult } from './auto/contracts.js';
import { parseUnitId } from './unit-id.js';

/**
 * ADR-047 trip rule: a block signature may not recur with unchanged inputs.
 * There is no legitimate run in which a guard reads byte-identical inputs
 * twice with dispatches in between, so the threshold is 2 (ADR-047 §3).
 */
export const LIVENESS_TRIP_THRESHOLD = 2;

/** Signature guard id for completed-no-advance dispatches (ADR-047 §4). */
export const COMPLETED_NO_ADVANCE_GUARD_ID = 'completed-no-advance';

export interface BlockSignatureInput {
  /** Stable project scope (realpath of the project root). */
  scopeId: string;
  /** Stable guard/gate identity included in the persisted signature. */
  guardId: string;
  unitType: string;
  /** Target identity: milestone/slice/task compound id or 'orchestration'. */
  unitId: string;
  /** The raw payload the guard read; hashed to form the signature input. */
  inputPayload: string;
}

export interface WedgeRecord {
  wedgeId: string;
  scopeId: string;
  guardId: string;
  unitType: string;
  unitId: string;
  inputHash: string;
  occurrenceCount: number;
  sanctionedExit: string;
  forensicsPath: string | null;
  createdAt: string;
  acknowledgedAt: string | null;
}

export type RecordOutcomeResult =
  | { tripped: false; count: number }
  | { tripped: true; count: number; wedge: WedgeRecord }
  | { tripped: false; count: 0; error: string };

export type RecordRecurrenceResult =
  | { recurred: false; count: number }
  | { recurred: true; count: number }
  | { recurred: false; count: 0; error: string };

export type OpenWedgeResult =
  | { ok: true; wedge: WedgeRecord | null }
  | { ok: false; error: string };

export type UnitTargetSnapshotResult =
  | { ok: true; hash: string | null }
  | { ok: false; error: string };

/** Stable content hash of the inputs the guard actually read. */
export function hashBackstopInput(payload: string): string {
  return createHash('sha256').update(payload, 'utf8').digest('hex');
}

/** Stable JSON payload for typed guard evidence recorded by the liveness seam. */
export function serializeNonAdvancingEvidence(evidence: unknown): string {
  function canonical(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(canonical);
    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>)
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([key, child]) => [key, canonical(child)]),
      );
    }
    return value;
  }
  return JSON.stringify(canonical(evidence));
}

function nowIso(): string {
  return new Date().toISOString();
}

function rowToWedge(row: Record<string, unknown>): WedgeRecord {
  return {
    wedgeId: String(row['wedge_id']),
    scopeId: String(row['scope_id']),
    guardId: String(row['guard_id']),
    unitType: String(row['unit_type']),
    unitId: String(row['unit_id']),
    inputHash: String(row['input_hash']),
    occurrenceCount: Number(row['occurrence_count']),
    sanctionedExit: String(row['sanctioned_exit']),
    forensicsPath: row['forensics_path'] == null ? null : String(row['forensics_path']),
    createdAt: String(row['created_at']),
    acknowledgedAt: row['acknowledged_at'] == null ? null : String(row['acknowledged_at']),
  };
}

/**
 * Record a non-advancing dispatch outcome in the DB-persisted ledger.
 *
 * Interleaving-blind by construction: each stable guard and target owns its
 * current input-hash row. Changing that guard's hash clears the superseded row;
 * unrelated guards and targets do not disturb each other (ADR-047 §3).
 *
 * On trip, persists a wedge record carrying the sanctioned exit text. The
 * backstop never mutates workflow state (ADR-047 §2) — surfacing and the
 * exit-10 stop are the caller's job.
 */
export function recordNonAdvancingOutcome(
  input: BlockSignatureInput,
  options?: { sanctionedExit?: string; forensicsPath?: string | null },
): RecordOutcomeResult {
  if (!isDbAvailable()) {
    return { tripped: false, count: 0, error: 'workflow database unavailable' };
  }
  const inputHash = hashBackstopInput(input.inputPayload);
  try {
    return transaction(() => {
      const db = _getAdapter()!;
      const now = nowIso();
      const count = upsertLivenessBlockSignature(
        {
          scopeId: input.scopeId,
          guardId: input.guardId,
          unitType: input.unitType,
          unitId: input.unitId,
          inputHash,
        },
        now,
      );

      if (count < LIVENESS_TRIP_THRESHOLD) return { tripped: false, count };

      // Reuse the wedge for this signature rather than minting a duplicate.
      // An acknowledged wedge represents a one-shot re-entry probe: if the
      // originating guard reads the same input again, reopen that same record.
      const existing = db.prepare(
        `SELECT * FROM liveness_wedge_records
         WHERE scope_id = :scope AND guard_id = :guard
           AND unit_type = :utype AND unit_id = :uid
           AND input_hash = :hash
         ORDER BY created_at DESC LIMIT 1`,
      ).get({
        ':scope': input.scopeId,
        ':guard': input.guardId,
        ':utype': input.unitType,
        ':uid': input.unitId,
        ':hash': inputHash,
      }) as Record<string, unknown> | undefined;
      if (existing) {
        const wedge = rowToWedge(existing);
        if (wedge.acknowledgedAt) reopenLivenessWedgeRecord(wedge.wedgeId, count);
        return {
          tripped: true,
          count,
          wedge: { ...wedge, occurrenceCount: count, acknowledgedAt: null },
        };
      }

      const wedge: WedgeRecord = {
        wedgeId: `W-${randomUUID().slice(0, 8)}`,
        scopeId: input.scopeId,
        guardId: input.guardId,
        unitType: input.unitType,
        unitId: input.unitId,
        inputHash,
        occurrenceCount: count,
        sanctionedExit: options?.sanctionedExit ?? input.inputPayload,
        forensicsPath: options?.forensicsPath ?? null,
        createdAt: now,
        acknowledgedAt: null,
      };
      insertLivenessWedgeRecord(wedge);
      return { tripped: true, count, wedge };
    });
  } catch (err) {
    return {
      tripped: false,
      count: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Count-only variant of recordNonAdvancingOutcome for guards whose trip
 * converts to a deterministic pause-with-cause instead of a wedge (#2198):
 * the same ADR-047 signature ledger and trip-at-2 threshold, but no wedge
 * record is minted, so plain `/gsd auto` re-entry is not gated behind
 * `--resume-wedge` acknowledgement. An unchanged re-entry after the pause
 * trips again; changed input supersedes the row as usual (ADR-047 §3).
 */
export function recordNonAdvancingRecurrence(
  input: BlockSignatureInput,
): RecordRecurrenceResult {
  if (!isDbAvailable()) {
    return { recurred: false, count: 0, error: 'workflow database unavailable' };
  }
  try {
    return transaction(() => {
      const count = upsertLivenessBlockSignature(
        {
          scopeId: input.scopeId,
          guardId: input.guardId,
          unitType: input.unitType,
          unitId: input.unitId,
          inputHash: hashBackstopInput(input.inputPayload),
        },
        nowIso(),
      );
      return { recurred: count >= LIVENESS_TRIP_THRESHOLD, count };
    });
  } catch (err) {
    return {
      recurred: false,
      count: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Guards whose recurrence counters reset when a unit closeout is abandoned. */
export const ABANDONED_CLOSEOUT_SIGNATURE_GUARDS = [
  'finalize-retry',
  'finalize-break',
] as const;

export type GarbageCollectWedgesResult =
  | { ok: true; acknowledged: WedgeRecord[] }
  | { ok: false; error: string };

/**
 * Re-evaluate a completed-no-advance wedge against current target rows.
 * Exported so entry gates can GC stale wedges without a live orchestrator.
 */
export function recheckCompletedNoAdvanceWedge(
  wedge: Pick<WedgeRecord, 'guardId' | 'unitType' | 'unitId' | 'inputHash'>,
): { blocking: boolean; reason?: string } {
  const current = snapshotUnitTargetRows(wedge.unitType, wedge.unitId);
  if (!current.ok) return { blocking: true, reason: current.error };
  const blocking = current.hash !== null && hashBackstopInput(current.hash) === wedge.inputHash;
  return {
    blocking,
    ...(blocking ? { reason: `state did not advance for ${wedge.unitType} ${wedge.unitId}` } : {}),
  };
}

/**
 * Clear finalize-retry / finalize-break recurrence counters after a unit
 * closeout is abandoned (worker kill, heartbeat loss). The killed attempt must
 * not count toward trip-at-2 for the retried closeout (#2159).
 */
export function clearAbandonedCloseoutSignatures(
  scopeId: string,
  unitType: string,
  unitId: string,
): void {
  for (const guardId of ABANDONED_CLOSEOUT_SIGNATURE_GUARDS) {
    clearLivenessBlockSignatures({ scopeId, guardId, unitType, unitId });
  }
}

function listOpenWedges(scopeId: string): WedgeRecord[] {
  const rows = _getAdapter()!.prepare(
    `SELECT * FROM liveness_wedge_records
     WHERE scope_id = :scope AND acknowledged_at IS NULL
     ORDER BY created_at ASC`,
  ).all({ ':scope': scopeId }) as Record<string, unknown>[];
  return rows.map(rowToWedge);
}

/**
 * Auto-acknowledge open wedges whose originating guard no longer blocks.
 * Unlike explicit `--resume-wedge`, this only runs after a successful recheck
 * proves the blocker cleared — typically because the unit later reached
 * terminal success (#2159).
 */
export async function garbageCollectResolvedWedges(
  scopeId: string,
  recheck: WedgeBlockerRecheck,
): Promise<GarbageCollectWedgesResult> {
  if (!isDbAvailable()) {
    return { ok: false, error: 'workflow database unavailable' };
  }
  try {
    const acknowledged: WedgeRecord[] = [];
    for (const wedge of listOpenWedges(scopeId)) {
      const blocker = await recheck(wedge);
      if (blocker.blocking) continue;
      const now = nowIso();
      acknowledgeLivenessWedgeRecord(wedge.wedgeId, now);
      acknowledged.push({ ...wedge, acknowledgedAt: now });
    }
    return { ok: true, acknowledged };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** Oldest unacknowledged wedge record for the project scope, if any. */
export function getOpenWedge(scopeId: string): OpenWedgeResult {
  if (!isDbAvailable()) return { ok: false, error: 'workflow database unavailable' };
  try {
    const row = _getAdapter()!.prepare(
      `SELECT * FROM liveness_wedge_records
       WHERE scope_id = :scope AND acknowledged_at IS NULL
       ORDER BY created_at ASC LIMIT 1`,
    ).get({ ':scope': scopeId }) as Record<string, unknown> | undefined;
    return { ok: true, wedge: row ? rowToWedge(row) : null };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export type ParkedMilestoneWedgeSweep
  = { ok: true; acknowledged: WedgeRecord[] }
  | { ok: false; error: string };

/**
 * Acknowledge open wedges whose unit belongs to a parked milestone (#2991).
 *
 * Parking is the user's explicit abandonment of the milestone's units: the
 * dispatcher skips parked milestones (milestone-readiness), so a wedge scoped
 * to a parked unit can no longer protect anything while it still gates the
 * whole project at auto-start. Park status is read through the same
 * `readMilestone().parked` semantics the dispatcher uses. Wedges are
 * acknowledged, not deleted, so the ADR-047 ledger stays intact — and if the
 * milestone is later unparked with the unit still stuck, the retained block
 * signature re-trips and reopens the wedge on unchanged input.
 *
 * `milestoneIdFilter` restricts the sweep to one milestone (the park-time
 * call); omit it to reconcile every open wedge (the auto-start sweep, which
 * also repairs projects that parked a milestone before this rule existed).
 */
export function acknowledgeWedgesForParkedMilestones(
  scopeId: string,
  milestoneIdFilter?: string,
): ParkedMilestoneWedgeSweep {
  if (!isDbAvailable()) return { ok: false, error: 'workflow database unavailable' };
  try {
    const parkedCache = new Map<string, boolean>();
    const acknowledged: WedgeRecord[] = [];
    for (const wedge of listOpenWedges(scopeId)) {
      // Milestone identity is established by the lifecycle reader: unknown
      // first segments (non-milestone units) read as null and are skipped.
      // This covers every supported id grammar — M###, suffixed M###-abc123,
      // and legacy numeric ids.
      const milestoneId = wedge.unitId.split('/')[0] ?? '';
      if (milestoneIdFilter !== undefined && milestoneId !== milestoneIdFilter) continue;
      let parked = parkedCache.get(milestoneId);
      if (parked === undefined) {
        parked = readMilestone(milestoneId)?.parked === true;
        parkedCache.set(milestoneId, parked);
      }
      if (!parked) continue;
      const now = nowIso();
      acknowledgeLivenessWedgeRecord(wedge.wedgeId, now);
      acknowledged.push({ ...wedge, acknowledgedAt: now });
    }
    return { ok: true, acknowledged };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

export type AcknowledgeResult =
  | { ok: true; wedge: WedgeRecord; checked: boolean }
  | { ok: false; reason: string };

export type WedgeBlockerRecheck = (
  wedge: WedgeRecord,
) => Promise<WedgeRecheckResult> | WedgeRecheckResult;

/**
 * Acknowledge a wedge only after its originating guard has been re-evaluated.
 * A still-live blocker leaves the wedge and its signature counter intact.
 * Otherwise the record is acknowledged and one re-entry probe is permitted;
 * the tripped signature is deliberately retained so unchanged guard input
 * immediately reopens the same wedge, while changed input supersedes the old
 * signature during adjudication. Acknowledgment is always explicit (ADR-047 §5).
 */
export async function acknowledgeWedge(
  scopeId: string,
  wedgeId: string,
  recheck: WedgeBlockerRecheck,
): Promise<AcknowledgeResult> {
  if (!isDbAvailable()) return { ok: false, reason: 'workflow database unavailable' };
  try {
    const stored = _getAdapter()!.prepare(
      `SELECT * FROM liveness_wedge_records WHERE wedge_id = :wid AND scope_id = :scope`,
    ).get({ ':wid': wedgeId, ':scope': scopeId }) as Record<string, unknown> | undefined;
    if (!stored) return { ok: false, reason: `no wedge record ${wedgeId} for this project` };
    const currentWedge = rowToWedge(stored);
    if (currentWedge.acknowledgedAt) return { ok: true, wedge: currentWedge, checked: false };

    const blocker = await recheck(currentWedge);
    if (blocker.blocking) {
      const reason = blocker.reason
        ? `originating guard ${currentWedge.guardId} still blocks: ${blocker.reason}`
        : `originating guard ${currentWedge.guardId} still blocks ${currentWedge.unitType} ${currentWedge.unitId}`;
      return { ok: false, reason: reason + reconciliationRepairHint(currentWedge.guardId) };
    }

    return transaction(() => {
      const db = _getAdapter()!;
      const row = db.prepare(
        `SELECT * FROM liveness_wedge_records WHERE wedge_id = :wid AND scope_id = :scope`,
      ).get({ ':wid': wedgeId, ':scope': scopeId }) as Record<string, unknown> | undefined;
      if (!row) return { ok: false, reason: `no wedge record ${wedgeId} for this project` };
      const wedge = rowToWedge(row);
      if (wedge.acknowledgedAt) return { ok: true, wedge, checked: blocker.checked !== false };
      const now = nowIso();
      acknowledgeLivenessWedgeRecord(wedgeId, now);
      return { ok: true, wedge: { ...wedge, acknowledgedAt: now }, checked: blocker.checked !== false };
    });
  } catch (err) {
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

export function isStateReconciliationGuard(guardId: string): boolean {
  return guardId.startsWith('state-reconciliation:');
}

/**
 * Guard ids whose recheck in orchestrator.recheckWedge needs a live
 * orchestrator (state derivation / dispatch re-selection). Step mode has no
 * orchestrator, so `/gsd wedge ack` refuses these and points at the
 * orchestrator-driven `--resume-wedge` path, which runs the full recheck.
 * Keep in sync with orchestrator.recheckWedge's handled branches.
 */
const ORCHESTRATOR_ONLY_RECHECK_GUARD_IDS: ReadonlySet<string> = new Set([
  'orphaned-active-unit',
  'dispatch-rule-stop',
  'dispatch-authority',
  'no-active-milestone',
]);

function needsOrchestratorRecheck(guardId: string): boolean {
  return isStateReconciliationGuard(guardId) || ORCHESTRATOR_ONLY_RECHECK_GUARD_IDS.has(guardId);
}

function reconciliationRepairHint(guardId: string): string {
  return isStateReconciliationGuard(guardId) ? ' Try `/gsd doctor fix` before resuming.' : '';
}

/**
 * `/gsd wedge ack <id>` (#2159) — the step-mode acknowledgment surface, for
 * workflows that never enter auto-mode. Reuses acknowledgeWedge with the
 * recheck branches that do not need a live orchestrator: completed-no-advance
 * wedges are re-probed against current target rows, and one-shot guards follow
 * the orchestrator's fallback semantics (explicit ack permitted; the retained
 * signature re-trips unchanged input immediately). No wedge records are
 * minted or altered here (ADR-047 §5).
 */
export async function acknowledgeWedgeStepMode(
  scopeId: string,
  wedgeId: string,
): Promise<AcknowledgeResult> {
  return acknowledgeWedge(scopeId, wedgeId, (wedge) => {
    if (wedge.guardId === COMPLETED_NO_ADVANCE_GUARD_ID) {
      return recheckCompletedNoAdvanceWedge(wedge);
    }
    if (needsOrchestratorRecheck(wedge.guardId)) {
      return {
        blocking: true,
        reason: `${wedge.guardId} needs a live orchestrator recheck; use \`/gsd auto --resume-wedge ${wedge.wedgeId}\``,
      };
    }
    return { blocking: false, checked: false };
  });
}

/**
 * Hash the DB rows a unit was dispatched to move (its target identity's
 * milestone/slice/task rows, plus unit-specific durable verdict rows). Used to detect completed-no-advance dispatches:
 * a unit that returns while this hash is unchanged did zero target work
 * (ADR-047 §4 — the #1626 zero-work re-dispatch class). Timestamp columns are
 * excluded so bookkeeping touches don't mask a semantic no-advance.
 */
export function snapshotUnitTargetRows(unitType: string, unitId: string): UnitTargetSnapshotResult {
  if (!isDbAvailable()) return { ok: false, error: 'workflow database unavailable' };
  try {
    const db = _getAdapter()!;
    const { milestone, slice, task } = parseUnitId(unitId);
    if (!milestone) return { ok: true, hash: null };
    const rows: unknown[] = [];
    const strip = (r: Record<string, unknown>): Record<string, unknown> => {
      const { created_at: _c, updated_at: _u, ...rest } = r;
      return rest;
    };
    const collect = (sql: string, params: Record<string, unknown>): void => {
      for (const r of db.prepare(sql).all(params) as Record<string, unknown>[]) {
        rows.push(strip(r));
      }
    };
    const collectGateEvaluateRows = (gateScope: string): void => {
      const gateIds = gateScope.slice('gates+'.length).split(',').filter(Boolean);
      if (gateIds.length === 0) return;
      const placeholders = gateIds.map((_, index) => `:g${index}`).join(', ');
      const params: Record<string, unknown> = { ':m': milestone, ':s': slice };
      for (const [index, gateId] of gateIds.entries()) {
        params[`:g${index}`] = gateId;
      }
      collect(
        `SELECT milestone_id, slice_id, gate_id, scope, task_id, status, verdict
           FROM quality_gates
          WHERE milestone_id = :m AND slice_id = :s AND gate_id IN (${placeholders})
          ORDER BY gate_id, task_id`,
        params,
      );
    };

    collect('SELECT * FROM milestones WHERE id = :m', { ':m': milestone });
    if (unitType === 'research-slice' && slice === 'parallel-research') {
      // sentinel parallel-research unit id — no real slice row; advance is any
      // slice-level RESEARCH artifact appearing (matching the special cases at
      // artifact-verification.ts / auto-post-unit.ts). Task-level RESEARCH
      // rows are excluded: they are not this unit's deliverable.
      collect('SELECT * FROM slices WHERE milestone_id = :m ORDER BY id', { ':m': milestone });
      collect(
        `SELECT path, artifact_type, slice_id, content_hash
           FROM artifacts
          WHERE milestone_id = :m AND artifact_type = 'RESEARCH'
            AND slice_id IS NOT NULL AND task_id IS NULL
          ORDER BY path`,
        { ':m': milestone },
      );
    } else if (slice && task && unitType === 'gate-evaluate' && task.startsWith('gates+')) {
      // gate-evaluate unit ids encode scoped gate ids in the third segment
      // (e.g. M001/S01/gates+Q3,Q4) — not a real task row.
      collect('SELECT * FROM slices WHERE milestone_id = :m AND id = :s ORDER BY id', { ':m': milestone, ':s': slice });
      collect('SELECT * FROM tasks WHERE milestone_id = :m AND slice_id = :s ORDER BY id', { ':m': milestone, ':s': slice });
      collectGateEvaluateRows(task);
    } else if (slice && task) {
      collect('SELECT * FROM slices WHERE milestone_id = :m AND id = :s ORDER BY id', { ':m': milestone, ':s': slice });
      collect('SELECT * FROM tasks WHERE milestone_id = :m AND slice_id = :s AND id = :t ORDER BY id', { ':m': milestone, ':s': slice, ':t': task });
    } else if (slice) {
      collect('SELECT * FROM slices WHERE milestone_id = :m AND id = :s ORDER BY id', { ':m': milestone, ':s': slice });
      collect('SELECT * FROM tasks WHERE milestone_id = :m AND slice_id = :s ORDER BY id', { ':m': milestone, ':s': slice });
      if (unitType === 'research-slice' || unitType === 'discuss-slice') {
        // #2384 stage 1 — artifact-only units: a research/discuss slice writes
        // its RESEARCH/CONTEXT artifact without transitioning slice or task
        // rows, so the row-only hash never moved and every completed dispatch
        // accrued a completed-no-advance recurrence. The unit's own artifact
        // row is its advance (same explicit-column shape as the
        // parallel-research branch above; task-level rows are not this unit's
        // deliverable).
        collect(
          `SELECT path, artifact_type, slice_id, content_hash
             FROM artifacts
            WHERE milestone_id = :m AND artifact_type = :type
              AND slice_id = :s AND task_id IS NULL
            ORDER BY path`,
          { ':m': milestone, ':s': slice, ':type': unitType === 'research-slice' ? 'RESEARCH' : 'CONTEXT' },
        );
      }
      if (unitType === 'run-uat') {
        collect(
          `SELECT milestone_id, slice_id, scope, status
             FROM assessments
            WHERE milestone_id = :m AND slice_id = :s AND scope = 'run-uat'
            ORDER BY created_at DESC, ROWID DESC
            LIMIT 1`,
          { ':m': milestone, ':s': slice },
        );
        collect(
          `SELECT milestone_id, slice_id, gate_id, scope, task_id, status, verdict
             FROM quality_gates
            WHERE milestone_id = :m AND slice_id = :s AND gate_id = 'UAT'
            ORDER BY task_id`,
          { ':m': milestone, ':s': slice },
        );
      }
      if (unitType === 'reassess-roadmap') {
        // reassess-roadmap upserts one roadmap-scoped assessment per milestone
        // (its projection path is deterministic per milestone), so a re-run with
        // an identical verdict rewrites the row without moving any status column.
        // created_at is refreshed on every insert (tools/reassess-roadmap.ts never
        // passes one), making it the only per-run proof of a fresh run (#2344) —
        // aliased so strip() keeps it in the hash.
        collect(
          `SELECT milestone_id, slice_id, scope, status, created_at AS persisted_at
             FROM assessments
            WHERE milestone_id = :m AND slice_id = :s AND scope = 'roadmap'
            ORDER BY created_at DESC, ROWID DESC
            LIMIT 1`,
          { ':m': milestone, ':s': slice },
        );
      }
    } else {
      collect('SELECT * FROM slices WHERE milestone_id = :m ORDER BY id', { ':m': milestone });
      if (unitType === 'validate-milestone') {
        collect(
          `SELECT milestone_id, slice_id, scope, status
             FROM assessments
            WHERE milestone_id = :m AND scope = 'milestone-validation'
            ORDER BY created_at DESC, ROWID DESC
            LIMIT 1`,
          { ':m': milestone },
        );
        collect(
          `SELECT milestone_id, slice_id, gate_id, scope, task_id, status, verdict
             FROM quality_gates
            WHERE milestone_id = :m AND gate_id LIKE 'MV%'
            ORDER BY gate_id, slice_id`,
          { ':m': milestone },
        );
      }
      if (unitType === 'research-milestone' || unitType === 'discuss-milestone') {
        // #2384 stage 1 — milestone-level artifact-only units: research/
        // discuss-milestone writes its RESEARCH/CONTEXT artifact and moves no
        // milestone/slice row at all, so the row-only hash never changed and
        // the second completed dispatch tripped completed-no-advance with a
        // wedge its recheck could never clear (#2384 second repro). The
        // milestone-level artifact row is the unit's advance; slice/task-level
        // rows are not this unit's deliverable.
        collect(
          `SELECT path, artifact_type, content_hash
             FROM artifacts
            WHERE milestone_id = :m AND artifact_type = :type
              AND slice_id IS NULL AND task_id IS NULL
            ORDER BY path`,
          { ':m': milestone, ':type': unitType === 'research-milestone' ? 'RESEARCH' : 'CONTEXT' },
        );
      }
    }
    return { ok: true, hash: hashBackstopInput(`${unitType}\n${JSON.stringify(rows)}`) };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Latest dispatch-ledger error for a unit — the canonical failure payload the
 * loop settled before routing a retry. The ledger keys rows by bare unit id
 * with the unit type in its own column, so the lookup must use the bare id
 * and require a unit_type match (another unit type's error on the same id
 * must never feed this unit's signature).
 */
export function lookupLatestLedgerError(unitType: string, unitId: string): string | undefined {
  try {
    const row = getLatestForUnit(unitId);
    if (!row || row.unit_type !== unitType) return undefined;
    return row.error_summary ?? undefined;
  } catch {
    return undefined;
  }
}

/** The resume command for a wedge — the single sanctioned re-entry (ADR-047 §5). */
export function wedgeResumeCommand(wedge: WedgeRecord): string {
  return `/gsd auto --resume-wedge ${wedge.wedgeId}`;
}

/** The step-mode acknowledgment command for a wedge (#2159) — no auto re-entry. */
export function wedgeAckCommand(wedge: WedgeRecord): string {
  return `/gsd wedge ack ${wedge.wedgeId}`;
}

/**
 * Terminal notice emitted when the backstop trips. Routed through
 * markBlockedStopReason → "Auto-mode blocked — …" so the headless host exits
 * 10 and the acceptance-bed classifier reads it as a wedge.
 */
export function formatWedgeTripNotice(wedge: WedgeRecord): string {
  return (
    `liveness backstop tripped: ${wedge.guardId} recurred ${wedge.occurrenceCount}x with unchanged inputs ` +
    `for ${wedge.unitType} ${wedge.unitId} (wedge ${wedge.wedgeId}). ` +
    `Sanctioned exit: ${wedge.sanctionedExit} ` +
    `After resolving, acknowledge with \`${wedgeResumeCommand(wedge)}\` to re-enter auto-mode` +
    (needsOrchestratorRecheck(wedge.guardId)
      ? '.'
      : `, or, in a step-mode workflow, with \`${wedgeAckCommand(wedge)}\` without re-entering auto-mode.`)
  );
}

/**
 * Refusal notice reprinted while an unacknowledged wedge record exists.
 * Deliberately prefix-free: callers compose it under the canonical blocked
 * stop-notice prefix ("Auto-mode blocked — …") so the headless host and the
 * acceptance-bed classifier read the refusal as a blocked terminal notice.
 */
export function formatWedgeRefusalNotice(wedge: WedgeRecord): string {
  return (
    `wedged (${wedge.wedgeId}): ${wedge.guardId} recurred ${wedge.occurrenceCount}x with unchanged inputs ` +
    `for ${wedge.unitType} ${wedge.unitId}. ` +
    `Sanctioned exit: ${wedge.sanctionedExit} ` +
    `Auto-mode will not re-enter until you acknowledge with \`${wedgeResumeCommand(wedge)}\`` +
    (needsOrchestratorRecheck(wedge.guardId)
      ? '.' + reconciliationRepairHint(wedge.guardId)
      : ` (step-mode alternative: \`${wedgeAckCommand(wedge)}\`).`)
  );
}
