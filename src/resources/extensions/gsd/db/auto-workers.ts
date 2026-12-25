// gsd-pi + Auto-mode worker process registry (DB-backed coordination, Phase B)
//
// IMPORTANT — naming clarification (codex review LOW N1):
// This module is the AUTO-MODE PROCESS REGISTRY. It tracks long-running
// `gsd auto` worker processes for cross-process coordination via the shared
// SQLite WAL. It is NOT the in-process subagent registry, which lives at
// `src/resources/extensions/subagent/worker-registry.ts` and tracks dispatched
// subagent threads within a single process.
//
// Both modules use the word "worker" but they are unrelated:
//   - subagent/worker-registry.ts → ephemeral in-process subagent threads
//   - db/auto-workers.ts          → durable cross-process auto-mode sessions
//
// Single-host invariant: SQLite WAL coordination only works on local disk.
// NFS / network filesystems break heartbeat semantics. Multi-host execution
// needs a real coordinator (etcd, Postgres) — out of scope for Phase B.

import { randomUUID } from "node:crypto";
import { hostname } from "node:os";

import {
  _getAdapter,
  getDb,
  isDbAvailable,
  transaction,
  insertAuditEvent,
} from "../gsd-db.js";
import { normalizeRealPath } from "../paths.js";

const HEARTBEAT_TTL_SECONDS = 60;
// Version label is for diagnostics only — embedded in audit_events and
// workers.version. Bumping this manually on protocol changes is fine; we
// don't pull it from package.json to avoid module-load filesystem I/O.
const WORKER_REGISTRY_VERSION = "1";

export type WorkerStatus = "active" | "stopping" | "crashed" | "stopped";

export interface AutoWorkerRow {
  worker_id: string;
  host: string;
  pid: number;
  started_at: string;
  version: string;
  last_heartbeat_at: string;
  status: WorkerStatus;
  project_root_realpath: string;
}

/**
 * Register a new auto-mode worker process. Returns the generated worker_id
 * for the session to store on its AutoSession.
 *
 * The worker is created with `status='active'` and an initial heartbeat
 * stamp; callers must invoke heartbeatAutoWorker() periodically (e.g. once
 * per loop iteration) to refresh the TTL.
 */
export function registerAutoWorker(opts: {
  projectRootRealpath: string;
  /**
   * Worker id prefix. Auto-mode loops register "auto" workers; a caller that
   * dispatches one unit outside the loop (the kernel's interactive claim)
   * registers under its own prefix so the two never read as the same kind.
   */
  prefix?: string;
}): string {
  if (!isDbAvailable()) {
    throw new Error("registerAutoWorker: DB unavailable");
  }
  const workerId = `${opts.prefix ?? "auto"}-${hostname()}-${process.pid}-${randomUUID().slice(0, 8)}`;
  const now = new Date().toISOString();

  transaction(() => {
    const db = _getAdapter()!;
    db.prepare(
      `INSERT INTO workers (
        worker_id, host, pid, started_at, version,
        last_heartbeat_at, status, project_root_realpath
      ) VALUES (
        :worker_id, :host, :pid, :started_at, :version,
        :last_heartbeat_at, 'active', :project_root_realpath
      )`,
    ).run({
      ":worker_id": workerId,
      ":host": hostname(),
      ":pid": process.pid,
      ":started_at": now,
      ":version": WORKER_REGISTRY_VERSION,
      ":last_heartbeat_at": now,
      ":project_root_realpath": opts.projectRootRealpath,
    });
  });

  insertAuditEvent({
    eventId: randomUUID(),
    traceId: workerId,
    category: "orchestration",
    type: "worker-registered",
    ts: now,
    payload: {
      workerId,
      host: hostname(),
      pid: process.pid,
      version: WORKER_REGISTRY_VERSION,
      projectRootRealpath: opts.projectRootRealpath,
    },
  });

  return workerId;
}

/**
 * Refresh the worker's heartbeat. Call once per auto-loop iteration.
 * Idempotent — silently no-ops if the worker no longer exists (e.g. row was
 * cleaned up by a janitor).
 */
export function heartbeatAutoWorker(workerId: string): void {
  const now = new Date().toISOString();
  const db = getDb();
  transaction(() => {
    db.prepare(
      `UPDATE workers SET last_heartbeat_at = :now WHERE worker_id = :worker_id AND status = 'active'`,
    ).run({ ":now": now, ":worker_id": workerId });
  });
}

/**
 * Mark the worker as crashed. Used by janitors / doctor commands when a
 * worker's heartbeat has expired beyond the TTL window.
 */
export function markWorkerCrashed(workerId: string): void {
  const db = getDb();
  let changes = 0;
  transaction(() => {
    const result = db.prepare(
      `UPDATE workers SET status = 'crashed' WHERE worker_id = :worker_id AND status = 'active'`,
    ).run({ ":worker_id": workerId });
    changes =
      typeof (result as { changes?: unknown }).changes === "number"
        ? (result as { changes: number }).changes
        : 0;
  });
  if (changes < 1) return;
  insertAuditEvent({
    eventId: randomUUID(),
    traceId: workerId,
    category: "orchestration",
    type: "worker-crashed",
    ts: new Date().toISOString(),
    payload: { workerId },
  });
}

/**
 * Mark the worker as stopping. Called from the stopAuto path when the user
 * cleanly shuts down auto-mode. `stopped` is terminal (#3029): a retired row
 * never re-enters the stopping/active lifecycle.
 */
export function markWorkerStopping(workerId: string): void {
  const db = getDb();
  transaction(() => {
    db.prepare(
      `UPDATE workers SET status = 'stopping'
       WHERE worker_id = :worker_id AND status != 'stopped'`,
    ).run({ ":worker_id": workerId });
  });
}

/**
 * Mark a stopping worker as stopped after its loop has exited and it owns no work.
 * The row remains durable; process liveness is checked separately by callers.
 */
export function markWorkerStopped(workerId: string): boolean {
  const db = getDb();
  let changes = 0;
  transaction(() => {
    const result = db.prepare(
      `UPDATE workers SET status = 'stopped'
       WHERE worker_id = :worker_id
         AND status = 'stopping'
         AND NOT EXISTS (
           SELECT 1 FROM milestone_leases
           WHERE worker_id = :worker_id AND status = 'held'
         )
         AND NOT EXISTS (
           SELECT 1 FROM unit_dispatches
           WHERE worker_id = :worker_id AND status IN ('pending', 'claimed', 'running')
         )
         AND NOT EXISTS (
           SELECT 1 FROM workflow_execution_attempts
           WHERE worker_id = :worker_id AND attempt_state IN ('claimed', 'running')
         )`,
    ).run({ ":worker_id": workerId });
    changes =
      typeof (result as { changes?: unknown }).changes === "number"
        ? (result as { changes: number }).changes
        : 0;
  });
  if (changes < 1) return false;
  insertAuditEvent({
    eventId: randomUUID(),
    traceId: workerId,
    category: "orchestration",
    type: "worker-stopped",
    ts: new Date().toISOString(),
    payload: { workerId },
  });
  return true;
}

/**
 * Mark the active worker row for a specific PID/project root as stopping.
 * Used when we detect a dead PID from lock metadata before heartbeat expiry.
 */
export function markWorkerStoppingByPid(
  projectRootRealpath: string,
  pid: number,
): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  const db = getDb();
  transaction(() => {
    db.prepare(
      `UPDATE workers
       SET status = 'stopping'
       WHERE pid = :pid
         AND project_root_realpath = :project_root
         AND status = 'active'`,
    ).run({
      ":pid": pid,
      ":project_root": projectRootRealpath,
    });
  });
}

/**
 * Whether the worker still owns unfinished unit work (pending/claimed/running
 * dispatches). Terminal retirement (#3029) is skipped while this is true, so
 * #1773 stale recovery keeps applying to rows with unfinished work. Fails
 * closed (reports unfinished) when the database cannot be read.
 */
export function hasOpenUnitDispatches(workerId: string): boolean {
  if (!isDbAvailable()) return true;
  const row = _getAdapter()!.prepare(
    `SELECT 1 FROM unit_dispatches
     WHERE worker_id = :worker_id AND status IN ('pending','claimed','running')
     LIMIT 1`,
  ).get({ ':worker_id': workerId });
  return row !== undefined;
}

/**
 * Return all workers whose status is 'active' AND whose heartbeat is within
 * the TTL window. Workers older than the TTL are NOT auto-marked crashed
 * here — that's a separate janitor responsibility — but they are filtered
 * out of the active set so callers see a fresh view.
 */
export function getActiveAutoWorkers(): readonly AutoWorkerRow[] {
  if (!isDbAvailable()) return [];
  const db = _getAdapter()!;
  const cutoffMs = Date.now() - HEARTBEAT_TTL_SECONDS * 1000;
  const cutoffIso = new Date(cutoffMs).toISOString();
  const rows = db.prepare(
    `SELECT worker_id, host, pid, started_at, version,
            last_heartbeat_at, status, project_root_realpath
     FROM workers
     WHERE status = 'active' AND last_heartbeat_at >= :cutoff
     ORDER BY started_at`,
  ).all({ ":cutoff": cutoffIso }) as unknown as AutoWorkerRow[];
  return rows;
}

/** Return all worker rows regardless of status or TTL. */
export function getAllAutoWorkers(): readonly AutoWorkerRow[] {
  if (!isDbAvailable()) return [];
  const db = _getAdapter()!;
  const rows = db.prepare(
    `SELECT worker_id, host, pid, started_at, version,
            last_heartbeat_at, status, project_root_realpath
     FROM workers
     ORDER BY started_at`,
  ).all() as unknown as AutoWorkerRow[];
  return rows;
}

/**
 * Look up a single worker row. Returns null if no row exists.
 */
export function getAutoWorker(workerId: string): AutoWorkerRow | null {
  if (!isDbAvailable()) return null;
  const db = _getAdapter()!;
  const row = db.prepare(
    `SELECT worker_id, host, pid, started_at, version,
            last_heartbeat_at, status, project_root_realpath
     FROM workers WHERE worker_id = :worker_id`,
  ).get({ ":worker_id": workerId }) as AutoWorkerRow | undefined;
  return row ?? null;
}

/** Test/janitor helper: TTL constant exported for callers to compute expirations. */
export function autoWorkerHeartbeatTtlSeconds(): number {
  return HEARTBEAT_TTL_SECONDS;
}

export function isWorkerProcessAlive(candidate: Pick<AutoWorkerRow, "host" | "pid">): boolean {
  const pid = candidate.pid;
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (candidate.host !== hostname()) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EPERM") return true;
    return false;
  }
}

/** True when a worker still owns a fresh heartbeat and a live local process. */
export function isAutoWorkerLive(workerId: string): boolean {
  const worker = getAutoWorker(workerId);
  if (!worker || worker.status !== "active") return false;
  const heartbeatAt = Date.parse(worker.last_heartbeat_at);
  if (!Number.isFinite(heartbeatAt)) return false;
  if (heartbeatAt < Date.now() - HEARTBEAT_TTL_SECONDS * 1000) return false;
  return isWorkerProcessAlive(worker);
}

/**
 * Whether an active worker row of this project belongs to a process that runs
 * now. The heartbeat age is not checked: a long unit does not refresh it.
 */
export function hasLiveAutoWorkerForProject(projectRoot: string, options?: { excludeInteractiveDispatch?: boolean }): boolean {
  const root = normalizeRealPath(projectRoot);
  return getAllAutoWorkers().some((worker) =>
    worker.status === "active"
    && !(options?.excludeInteractiveDispatch && worker.worker_id.startsWith("dispatch-"))
    && normalizeRealPath(worker.project_root_realpath) === root
    && isWorkerProcessAlive(worker));
}

/**
 * Stale-worker detection scope (#1773): active workers, plus workers already
 * marked `stopping` that still own an active dispatch — a stopping worker can
 * strand pending, claimed, or running work just as permanently as an active one.
 */
const STALE_WORKER_STATUS_SCOPE_SQL = `(
  status = 'active'
  OR (
    status = 'stopping'
    AND EXISTS (
      SELECT 1 FROM unit_dispatches dispatch
      WHERE dispatch.worker_id = workers.worker_id
        AND dispatch.status IN ('pending','claimed','running')
    )
  )
)`;

/** Return whether a known worker for this project is local and its process is dead. */
export function isDeadLocalAutoWorker(workerId: string, projectRootRealpath: string): boolean {
  const worker = getAutoWorker(workerId);
  if (!worker || worker.host !== hostname()) return false;
  if (normalizeRealPath(worker.project_root_realpath) !== normalizeRealPath(projectRootRealpath)) return false;
  return !isWorkerProcessAlive(worker);
}

/**
 * Phase C pt 2 — find the most recently active worker for a project root
 * whose heartbeat has lapsed (the "previous crashed session" indicator).
 *
 * Used by crash-recovery.ts:readCrashLock to detect when a prior auto-mode
 * session ended without cleanup. Workers are only treated as stale after
 * their heartbeat has lapsed and the OS PID liveness check says the process
 * is no longer alive.
 *
 * Returns null if no stale worker exists for this project root.
 */
export function findStaleWorkerForProject(
  projectRootRealpath: string,
): AutoWorkerRow | null {
  if (!isDbAvailable()) return null;
  const db = _getAdapter()!;
  const cutoffMs = Date.now() - HEARTBEAT_TTL_SECONDS * 1000;
  const cutoffIso = new Date(cutoffMs).toISOString();

  const latestActiveRow = db.prepare(
    `SELECT worker_id, host, pid, started_at, version,
            last_heartbeat_at, status, project_root_realpath
     FROM workers
     WHERE project_root_realpath = :project_root
       AND ${STALE_WORKER_STATUS_SCOPE_SQL}
     ORDER BY started_at DESC
     LIMIT 1`,
  ).get({ ":project_root": projectRootRealpath }) as AutoWorkerRow | undefined;
  if (latestActiveRow && !isWorkerProcessAlive(latestActiveRow)) return latestActiveRow;

  const row = db.prepare(
    `SELECT worker_id, host, pid, started_at, version,
            last_heartbeat_at, status, project_root_realpath
     FROM workers
     WHERE project_root_realpath = :project_root
       AND ${STALE_WORKER_STATUS_SCOPE_SQL}
       AND last_heartbeat_at < :cutoff
     ORDER BY started_at DESC
     LIMIT 1`,
  ).get({ ":project_root": projectRootRealpath, ":cutoff": cutoffIso }) as AutoWorkerRow | undefined;
  if (row && !isWorkerProcessAlive(row)) return row;

  // Older rows and external fixtures may have captured a non-realpath spelling
  // of the same project root, e.g. /var/... vs /private/var/... on macOS.
  const canonicalProjectRoot = normalizeRealPath(projectRootRealpath);
  const staleRows = db.prepare(
    `SELECT worker_id, host, pid, started_at, version,
            last_heartbeat_at, status, project_root_realpath
     FROM workers
     WHERE ${STALE_WORKER_STATUS_SCOPE_SQL}
       AND last_heartbeat_at < :cutoff
     ORDER BY started_at DESC`,
  ).all({ ":cutoff": cutoffIso }) as unknown as AutoWorkerRow[];
  return staleRows.find(
    (candidate) =>
      normalizeRealPath(candidate.project_root_realpath) === canonicalProjectRoot
      && !isWorkerProcessAlive(candidate),
  ) ?? null;
}
