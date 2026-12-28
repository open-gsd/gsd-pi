/**
 * Ledger outcome recording — #3317
 *
 * The forensics detector can leave out a normal retry or pause only when the
 * metrics row stores how that start ended.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, closeSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  initMetrics,
  resetMetrics,
  getLedger,
  snapshotUnitMetrics,
  recordUnitOutcome,
  loadLedgerFromDisk,
  type MetricsLedger,
  type UnitMetrics,
} from "../metrics.js";
import { drainLogs } from "../workflow-logger.js";

function mockCtx(): any {
  return {
    sessionManager: {
      getEntries: () => [
        {
          type: "message",
          id: "entry-0",
          parentId: null,
          timestamp: new Date().toISOString(),
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Done" }],
            usage: {
              input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150,
              cost: { total: 0.05 },
            },
          },
        },
      ],
    },
    model: { id: "test-model" },
  };
}

function makeProject(): string {
  const base = mkdtempSync(join(tmpdir(), "gsd-metrics-outcome-"));
  mkdirSync(join(base, ".gsd"), { recursive: true });
  return base;
}

test("#3317 recordUnitOutcome writes the outcome and keeps it after the next save", () => {
  const base = makeProject();
  try {
    resetMetrics();
    initMetrics(base);
    const first = snapshotUnitMetrics(mockCtx(), "execute-task", "M001/S01/T01", 1000, "test-model");
    assert.ok(first);
    recordUnitOutcome({ type: "execute-task", id: "M001/S01/T01", startedAt: 1000 }, "retry");

    const afterRecord = loadLedgerFromDisk(base);
    assert.equal(afterRecord?.units[0]?.outcome, "retry");

    snapshotUnitMetrics(mockCtx(), "plan-slice", "M001/S01", 2000, "test-model");
    const afterNext = loadLedgerFromDisk(base);
    const row = afterNext?.units.find((unit) => unit.id === "M001/S01/T01");
    assert.equal(row?.outcome, "retry", "the next save must keep the recorded outcome");
  } finally {
    resetMetrics();
    rmSync(base, { recursive: true, force: true });
  }
});

test("#3317 a peer old copy of the row does not erase the outcome", () => {
  const base = makeProject();
  try {
    resetMetrics();
    initMetrics(base);
    snapshotUnitMetrics(mockCtx(), "execute-task", "M001/S01/T01", 1000, "test-model");
    recordUnitOutcome({ type: "execute-task", id: "M001/S01/T01", startedAt: 1000 }, "completed");

    const disk = JSON.parse(readFileSync(join(base, ".gsd", "metrics.json"), "utf8")) as MetricsLedger;
    const row = disk.units.find((unit) => unit.id === "M001/S01/T01");
    assert.ok(row);
    delete row!.outcome;
    writeFileSync(join(base, ".gsd", "metrics.json"), `${JSON.stringify(disk)}\n`);

    snapshotUnitMetrics(mockCtx(), "plan-slice", "M001/S01", 3000, "test-model");
    const merged = loadLedgerFromDisk(base);
    const kept = merged?.units.find((unit) => unit.id === "M001/S01/T01");
    assert.equal(kept?.outcome, "completed", "the row with an outcome must win a finishedAt tie");
  } finally {
    resetMetrics();
    rmSync(base, { recursive: true, force: true });
  }
});

test("#3317 recordUnitOutcome is a no-op without a ledger, without a row, or when the folder cannot be made", () => {
  resetMetrics();
  assert.doesNotThrow(() => {
    recordUnitOutcome({ type: "execute-task", id: "M001/S01/T01", startedAt: 1000 }, "retry");
  });

  const base = makeProject();
  try {
    initMetrics(base);
    const unit = snapshotUnitMetrics(mockCtx(), "execute-task", "M001/S01/T01", 1000, "test-model");
    assert.ok(unit);
    const cost = unit!.cost;
    const finishedAt = unit!.finishedAt;

    assert.doesNotThrow(() => {
      recordUnitOutcome({ type: "execute-task", id: "missing", startedAt: 1 }, "paused");
    });
    assert.equal(getLedger()?.units[0]?.cost, cost);
    assert.equal(getLedger()?.units[0]?.finishedAt, finishedAt);
    assert.equal(getLedger()?.units[0]?.outcome, undefined);

    rmSync(join(base, ".gsd", "runtime"), { recursive: true, force: true });
    chmodSync(join(base, ".gsd"), 0o555);
    assert.doesNotThrow(() => {
      recordUnitOutcome({ type: "execute-task", id: "M001/S01/T01", startedAt: 1000 }, "completed");
    });
    chmodSync(join(base, ".gsd"), 0o755);
    assert.equal(getLedger()?.units[0]?.cost, cost);
    assert.equal(getLedger()?.units[0]?.finishedAt, finishedAt);
  } finally {
    try { chmodSync(join(base, ".gsd"), 0o755); } catch { /* restored in finally of the project */ }
    resetMetrics();
    rmSync(base, { recursive: true, force: true });
  }
});

function holdMetricsLock(base: string): string {
  const runtime = join(base, ".gsd", "runtime");
  mkdirSync(runtime, { recursive: true });
  const lock = join(runtime, "metrics.lock");
  const fd = openSync(lock, "w");
  closeSync(fd);
  writeFileSync(lock, `99999\n${new Date().toISOString()}\n`);
  return lock;
}

function peerRow(): UnitMetrics {
  return {
    type: "plan-slice",
    id: "M001/S02",
    model: "test-model",
    startedAt: 4000,
    finishedAt: 4500,
    tokens: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, total: 2 },
    cost: 0.01,
    toolCalls: 1,
    assistantMessages: 1,
    userMessages: 0,
  };
}

test("#3317 a held lock keeps the peer row and stores the outcome on the next save", { timeout: 10_000 }, () => {
  const base = makeProject();
  let lock = "";
  try {
    resetMetrics();
    initMetrics(base);
    snapshotUnitMetrics(mockCtx(), "execute-task", "M001/S01/T01", 1000, "test-model");

    const disk = JSON.parse(readFileSync(join(base, ".gsd", "metrics.json"), "utf8")) as MetricsLedger;
    disk.units.push(peerRow());
    writeFileSync(join(base, ".gsd", "metrics.json"), `${JSON.stringify(disk)}\n`);

    lock = holdMetricsLock(base);
    recordUnitOutcome({ type: "execute-task", id: "M001/S01/T01", startedAt: 1000 }, "completed");

    const duringLock = loadLedgerFromDisk(base);
    assert.ok(
      duringLock?.units.some((unit) => unit.id === "M001/S02"),
      "the row of the other session must still be on disk",
    );

    rmSync(lock, { force: true });
    snapshotUnitMetrics(mockCtx(), "plan-slice", "M001/S01", 5000, "test-model");
    const afterNext = loadLedgerFromDisk(base);
    assert.ok(afterNext?.units.some((unit) => unit.id === "M001/S02"), "the peer row must survive the next save");
    assert.equal(
      afterNext?.units.find((unit) => unit.id === "M001/S01/T01")?.outcome,
      "completed",
      "the next ordinary save must store the outcome",
    );
  } finally {
    try { rmSync(lock, { force: true }); } catch { /* already released */ }
    resetMetrics();
    rmSync(base, { recursive: true, force: true });
  }
});

test("#3317 a failed folder write logs a warning with no path", () => {
  const base = makeProject();
  try {
    resetMetrics();
    initMetrics(base);
    snapshotUnitMetrics(mockCtx(), "execute-task", "M001/S01/T01", 1000, "test-model");
    drainLogs();
    rmSync(join(base, ".gsd", "runtime"), { recursive: true, force: true });
    chmodSync(join(base, ".gsd"), 0o555);
    recordUnitOutcome({ type: "execute-task", id: "M001/S01/T01", startedAt: 1000 }, "completed");
    chmodSync(join(base, ".gsd"), 0o755);

    const warnings = drainLogs().filter((entry) => entry.message.includes("recordUnitOutcome"));
    assert.ok(warnings.length > 0, "a failed save must log a warning");
    for (const warning of warnings) {
      assert.equal(warning.message.includes(base), false, warning.message);
      assert.equal(warning.message.includes("/"), false, warning.message);
      assert.match(warning.message, /EACCES|EPERM|EROFS|ENOENT|unknown/);
    }
  } finally {
    try { chmodSync(join(base, ".gsd"), 0o755); } catch { /* restored before cleanup */ }
    resetMetrics();
    rmSync(base, { recursive: true, force: true });
  }
});
