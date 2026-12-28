/**
 * Ledger outcome recording — #3317
 *
 * The forensics detector can leave out a normal retry or pause only when the
 * metrics row stores how that start ended.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
} from "../metrics.js";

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
