// gsd-pi + Stored retry decision on the dispatch row (ADR-048)
//
// When the host decides to run a unit again, the decision and the failure
// context the next run must get are a child row of the unit's unit_dispatches
// row. Advance and the unit prompt read the row, so a restart does the same
// work a live process does.
//
// The stored retry of a unit is the row on its newest dispatch that holds one.
// It stays until it is released: the next close-out of the unit asks for no
// retry, or the retry cap or the retry policy pauses auto-mode for a person.
// A new dispatch does not release it. Most interrupted retries run again.
// Milestone validation spends its one retry as soon as that dispatch starts.
//
// Each retry of a unit opens a new dispatch row, so the rows of the earlier
// dispatches are the failure history of the unit. The duplicate-failure check
// reads the retry before the current one from that history.
//
// State derivation selects a unit again when its verification failed, because
// the unit is not complete. Two retries are for a unit that state derivation
// does not select again, so the dispatch rules select the unit by the row:
// - a pre-execution retry (signature `pre-execution:`): the planner saved a
//   plan, and the pre-execution check refused it;
// - a git-commit repair retry (signature `git-commit:`): the task is closed,
//   and the commit hook refused its changes.
// The check that stored such a row releases it. A verification gate that
// clears the retry state of the unit does not.
//
// A unit that runs with no dispatch row has no durable identity. Nothing is
// stored for it and the caller keeps the failure context in session memory.
//
// See the 2026-10-04 amendments in ADR-048.

import { _getAdapter, isDbAvailable } from "../gsd-db.js";
import type { PendingVerificationRetry } from "../auto/session.js";
import {
  deleteUnitCommitRepairRetries,
  deleteUnitDispatchRetries,
  deleteUnitVerificationRetries,
  setDispatchRetry,
} from "./unit-dispatches.js";

interface StoredRetryRow {
  unit_id: string;
  failure_context: string;
  signature: string | null;
  attempt: number;
  verify_contract: string | null;
}

const STORED_RETRY = `SELECT dispatch.unit_id AS unit_id,
            retry.failure_context AS failure_context,
            retry.signature AS signature,
            retry.attempt AS attempt,
            retry.verify_contract AS verify_contract
     FROM unit_dispatch_retries retry
     JOIN unit_dispatches dispatch ON dispatch.id = retry.dispatch_id`;

function toRetry(row: StoredRetryRow | undefined): PendingVerificationRetry | null {
  if (!row) return null;
  return {
    unitId: row.unit_id,
    failureContext: row.failure_context,
    ...(row.signature ? { signature: row.signature } : {}),
    attempt: row.attempt,
    ...(row.verify_contract ? { verifyContract: row.verify_contract } : {}),
  };
}

/** Store the retry on the newest dispatch row of the unit. */
export function storeUnitRetry(unitType: string, retry: PendingVerificationRetry): void {
  if (!isDbAvailable()) return;
  const row = _getAdapter()!.prepare(
    `SELECT id FROM unit_dispatches
     WHERE unit_type = :unit_type AND unit_id = :unit_id
     ORDER BY id DESC
     LIMIT 1`,
  ).get({ ":unit_type": unitType, ":unit_id": retry.unitId }) as { id: number } | undefined;
  if (row) setDispatchRetry(row.id, retry);
}

/** The stored retry of the unit, or null when it has none. */
export function readStoredUnitRetry(unitType: string, unitId: string): PendingVerificationRetry | null {
  if (!isDbAvailable()) return null;
  return toRetry(_getAdapter()!.prepare(
    `${STORED_RETRY}
     WHERE dispatch.unit_type = :unit_type AND dispatch.unit_id = :unit_id
     ORDER BY dispatch.id DESC
     LIMIT 1`,
  ).get({ ":unit_type": unitType, ":unit_id": unitId }) as StoredRetryRow | undefined);
}

/** The contract of the retry recorded by this Task Attempt. */
export function readAttemptVerifyContract(attemptId: string): string | undefined {
  const row = _getAdapter()?.prepare(
    `SELECT retry.verify_contract
     FROM workflow_execution_attempts attempt
     JOIN unit_dispatch_retries retry ON retry.dispatch_id = attempt.coordination_dispatch_id
     WHERE attempt.attempt_id = :attempt_id`,
  ).get({ ":attempt_id": attemptId }) as Pick<StoredRetryRow, "verify_contract"> | undefined;
  return row?.verify_contract ?? undefined;
}

/**
 * The retry that an earlier dispatch of the unit stored: the failure before
 * the one the newest dispatch of the unit ended with. Null when there is none.
 */
export function readPreviousUnitRetry(unitType: string, unitId: string): PendingVerificationRetry | null {
  if (!isDbAvailable()) return null;
  return toRetry(_getAdapter()!.prepare(
    `${STORED_RETRY}
     WHERE dispatch.unit_type = :unit_type AND dispatch.unit_id = :unit_id
       AND dispatch.id < (
         SELECT MAX(id) FROM unit_dispatches
         WHERE unit_type = :unit_type AND unit_id = :unit_id
       )
     ORDER BY dispatch.id DESC
     LIMIT 1`,
  ).get({ ":unit_type": unitType, ":unit_id": unitId }) as StoredRetryRow | undefined);
}

/** A newer validation dispatch spends the retry, even if it never finishes. */
export function readMilestoneValidationRetryState(milestoneId: string): "waiting" | "interrupted" | null {
  if (!isDbAvailable()) return null;
  const latest = _getAdapter()!.prepare(
    `SELECT dispatch.status, retry.dispatch_id
     FROM unit_dispatches dispatch
     LEFT JOIN unit_dispatch_retries retry ON retry.dispatch_id = dispatch.id
     WHERE dispatch.unit_type = 'validate-milestone' AND dispatch.unit_id = :mid
     ORDER BY dispatch.id DESC LIMIT 1`,
  ).get({ ":mid": milestoneId }) as { status: string; dispatch_id: number | null } | undefined;
  if (!latest) return null;
  if (!readPreviousUnitRetry("validate-milestone", milestoneId)) {
    return latest.dispatch_id != null ? "waiting" : null;
  }
  // A new retry row means verification finished, even if the verdict changed.
  return latest.dispatch_id == null && ["canceled", "paused", "stuck", "failed"].includes(latest.status)
    ? "interrupted" : null;
}

/** True when the pre-execution check refused the plan of the unit and the retry is not released. */
export function hasStoredPreExecutionRetry(unitType: string, unitId: string): boolean {
  if (!isDbAvailable()) return false;
  return _getAdapter()!.prepare(
    `${STORED_RETRY}
     WHERE dispatch.unit_type = :unit_type AND dispatch.unit_id = :unit_id
       AND retry.signature LIKE 'pre-execution:%'
     LIMIT 1`,
  ).get({ ":unit_type": unitType, ":unit_id": unitId }) !== undefined;
}

/** True when the unit holds a stored git-commit repair retry that is not released. */
export function hasStoredCommitRepairRetry(unitType: string, unitId: string): boolean {
  if (!isDbAvailable()) return false;
  return _getAdapter()!.prepare(
    `${STORED_RETRY}
     WHERE dispatch.unit_type = :unit_type AND dispatch.unit_id = :unit_id
       AND retry.signature LIKE 'git-commit:%'
     LIMIT 1`,
  ).get({ ":unit_type": unitType, ":unit_id": unitId }) !== undefined;
}

/** The newest stored git-commit repair retry of a task of the slice, or null. */
export function readStoredCommitRepairRetry(
  milestoneId: string,
  sliceId: string,
): PendingVerificationRetry | null {
  if (!isDbAvailable()) return null;
  return toRetry(_getAdapter()!.prepare(
    `${STORED_RETRY}
     WHERE dispatch.unit_type = 'execute-task'
       AND substr(dispatch.unit_id, 1, length(:prefix)) = :prefix
       AND retry.signature LIKE 'git-commit:%'
     ORDER BY dispatch.id DESC
     LIMIT 1`,
  ).get({ ":prefix": `${milestoneId}/${sliceId}/` }) as StoredRetryRow | undefined);
}

/** Release every stored retry of the unit, and its failure history. */
export function releaseUnitRetry(unitType: string, unitId: string): void {
  if (isDbAvailable()) deleteUnitDispatchRetries(unitType, unitId);
}

/**
 * Release the stored retries of the unit that a verification gate made. A
 * pre-execution retry and a git-commit repair retry stay.
 */
export function releaseVerificationRetry(unitType: string, unitId: string): void {
  if (isDbAvailable()) deleteUnitVerificationRetries(unitType, unitId);
}

/**
 * Return the current Verify field when it supersedes a stored contract.
 * Legacy rows without a contract keep their retry guidance. The diagnostic
 * text can name individual checks, repository labels, or host-owned checks.
 */
export function getSupersedingVerifyContract(
  storedVerifyContract: string | null | undefined,
  currentVerify: string | null | undefined,
): string | null {
  const stored = storedVerifyContract?.trim();
  const current = currentVerify?.trim();
  return stored && current && stored !== current ? current : null;
}

/**
 * Release the stored git-commit repair retries of the unit: its commit
 * succeeded, or its repair dispatch failed and the loop abandoned the retry
 * so the unit is not reselected (#2806). A retry that another check stored
 * stays.
 */
export function releaseCommitRepairRetry(unitType: string, unitId: string): void {
  if (isDbAvailable()) deleteUnitCommitRepairRetries(unitType, unitId);
}

// ── Closeout refusal (#2046) ──────────────────────────────────────────────
//
// A unit that deliberately declines closeout writes its `*VERIFICATION-FAILED`
// report. The report on disk is the agent's channel and a render for the
// operator; the refusal a decision reads is the row this module stores on the
// unit's newest dispatch. A verification gate that clears the retry state of
// the unit releases the refusal with it, so a close-out that passes clears it.

/** Signature prefix of a stored closeout refusal. */
export const CLOSEOUT_REFUSAL_SIGNATURE_PREFIX = "closeout-refusal:";

/**
 * Store the deliberate closeout refusal of the unit on its newest dispatch
 * row (#2046). The relative report path rides on the signature so the
 * operator notice names the report without reading the file again.
 *
 * The retry row is a single slot per dispatch: storing the refusal clobbers
 * any retry state the newest dispatch already holds, and a retry another
 * check stores on that dispatch later clobbers the refusal.
 */
export function storeCloseoutRefusal(unitType: string, unitId: string, markerRelPath: string): void {
  storeUnitRetry(unitType, {
    unitId,
    failureContext: `${unitType} ${unitId} declined closeout (see ${markerRelPath})`,
    signature: `${CLOSEOUT_REFUSAL_SIGNATURE_PREFIX}${markerRelPath}`,
    attempt: 1,
  });
}

/**
 * The relative report path of the closeout refusal the unit's newest dispatch
 * row holds, or null when it has none. The report file on disk is not read.
 */
export function readStoredCloseoutRefusal(unitType: string, unitId: string): string | null {
  const retry = readStoredUnitRetry(unitType, unitId);
  if (!retry?.signature?.startsWith(CLOSEOUT_REFUSAL_SIGNATURE_PREFIX)) return null;
  return retry.signature.slice(CLOSEOUT_REFUSAL_SIGNATURE_PREFIX.length);
}
