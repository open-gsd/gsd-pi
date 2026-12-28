/**
 * Forensics detectStuckLoops tests — #1943
 *
 * Verifies that detectStuckLoops counts distinct dispatches (unique startedAt
 * values per type/id) instead of raw entry count, which produces false-positive
 * stuck-loop anomalies when idle-watchdog duplicate metrics entries exist.
 */

import test from "node:test";
import assert from "node:assert/strict";
import type { UnitMetrics } from "../metrics.js";
import type { WorktreeTelemetrySummary } from "../worktree-telemetry.js";
import { detectStuckLoops, detectWorktreeOrphans, type ForensicAnomaly } from "../forensics.js";

// ── Helpers ──────────────────────────────────────────────────────────────────

function makeUnit(overrides: Partial<UnitMetrics> = {}): UnitMetrics {
  return {
    type: "execute-task",
    id: "M001/S01/T01",
    model: "claude-sonnet-4-20250514",
    startedAt: 1000,
    finishedAt: 2000,
    tokens: { input: 1000, output: 500, cacheRead: 200, cacheWrite: 100, total: 1800 },
    cost: 0.05,
    toolCalls: 3,
    assistantMessages: 2,
    userMessages: 1,
    ...overrides,
  };
}


// ── Tests ────────────────────────────────────────────────────────────────────

test("#1943 detectStuckLoops does not flag idle-watchdog duplicates as stuck loops", () => {
  const anomalies: ForensicAnomaly[] = [];
  const startedAt = 1774011016218;

  // 20 entries with the SAME startedAt — these are idle-watchdog duplicates,
  // not real re-dispatches. They should count as 1 dispatch.
  const units: UnitMetrics[] = [];
  for (let i = 0; i < 20; i++) {
    units.push(makeUnit({
      type: "research-slice",
      id: "M009/S02",
      startedAt,
      finishedAt: startedAt + (i + 1) * 15000,
      cost: 1.50 + i * 0.05,
      toolCalls: 0,
    }));
  }

  detectStuckLoops(units, anomalies);

  // A single dispatch (same startedAt) should NOT trigger a stuck-loop anomaly
  assert.equal(
    anomalies.length, 0,
    `expected 0 anomalies for 20 watchdog snapshots of the same dispatch, got ${anomalies.length}: ${anomalies.map(a => a.summary).join(", ")}`,
  );
});

test("#1943 detectStuckLoops correctly flags real re-dispatches", () => {
  const anomalies: ForensicAnomaly[] = [];

  // 3 entries with DIFFERENT startedAt values — these are real re-dispatches
  const units: UnitMetrics[] = [
    makeUnit({ type: "execute-task", id: "M001/S01/T01", startedAt: 1000, finishedAt: 2000, cost: 0.05 }),
    makeUnit({ type: "execute-task", id: "M001/S01/T01", startedAt: 3000, finishedAt: 4000, cost: 0.06 }),
    makeUnit({ type: "execute-task", id: "M001/S01/T01", startedAt: 5000, finishedAt: 6000, cost: 0.07 }),
  ];

  detectStuckLoops(units, anomalies);

  assert.equal(anomalies.length, 1, "3 distinct dispatches of the same unit should flag 1 anomaly");
  assert.equal(anomalies[0].type, "stuck-loop");
  assert.ok(anomalies[0].summary.includes("3 times"), `summary should mention 3 dispatches: ${anomalies[0].summary}`);
});

test("#1943 detectStuckLoops ignores watchdog duplicates but flags real re-dispatches in mixed data", () => {
  const anomalies: ForensicAnomaly[] = [];

  const units: UnitMetrics[] = [
    // 5 watchdog duplicates for dispatch 1 (same startedAt = 1000)
    ...Array.from({ length: 5 }, (_, i) =>
      makeUnit({ type: "execute-task", id: "M001/S01/T01", startedAt: 1000, finishedAt: 1000 + (i + 1) * 15000, cost: 0.05 + i * 0.01 }),
    ),
    // 3 watchdog duplicates for dispatch 2 (same startedAt = 100000)
    ...Array.from({ length: 3 }, (_, i) =>
      makeUnit({ type: "execute-task", id: "M001/S01/T01", startedAt: 100000, finishedAt: 100000 + (i + 1) * 15000, cost: 0.08 + i * 0.01 }),
    ),
    // 1 entry for dispatch 3 (startedAt = 200000)
    makeUnit({ type: "execute-task", id: "M001/S01/T01", startedAt: 200000, finishedAt: 260000, cost: 0.10 }),
    // Different unit — only 1 dispatch, should NOT be flagged
    makeUnit({ type: "plan-slice", id: "M001/S01", startedAt: 500, finishedAt: 1500, cost: 0.02 }),
  ];

  detectStuckLoops(units, anomalies);

  // M001/S01/T01 has 3 distinct dispatches (startedAt: 1000, 100000, 200000) — should be flagged
  // M001/S01 has 1 dispatch — should NOT be flagged
  assert.equal(anomalies.length, 1, `expected 1 anomaly (for the 3x dispatched task), got ${anomalies.length}`);
  assert.ok(anomalies[0].summary.includes("3 times"));
});

test("#3760 detectStuckLoops ignores cross-session recovery re-dispatches", () => {
  const anomalies: ForensicAnomaly[] = [];

  const units: UnitMetrics[] = [
    makeUnit({
      type: "plan-slice",
      id: "M001/S02",
      startedAt: 1000,
      finishedAt: 2000,
      autoSessionKey: "session-a",
    }),
    makeUnit({
      type: "plan-slice",
      id: "M001/S02",
      startedAt: 5000,
      finishedAt: 6000,
      autoSessionKey: "session-b",
    }),
  ];

  detectStuckLoops(units, anomalies);

  assert.equal(anomalies.length, 0, "cross-session recovery should not be flagged as a stuck loop");
});

test("#3760 detectStuckLoops still flags repeated dispatches within one auto session", () => {
  const anomalies: ForensicAnomaly[] = [];

  const units: UnitMetrics[] = [
    makeUnit({
      type: "complete-slice",
      id: "M011/S02",
      startedAt: 1000,
      finishedAt: 2000,
      autoSessionKey: "session-a",
    }),
    makeUnit({
      type: "complete-slice",
      id: "M011/S02",
      startedAt: 5000,
      finishedAt: 6000,
      autoSessionKey: "session-a",
    }),
    makeUnit({
      type: "complete-slice",
      id: "M011/S02",
      startedAt: 9000,
      finishedAt: 10000,
      autoSessionKey: "session-b",
    }),
  ];

  detectStuckLoops(units, anomalies);

  assert.equal(anomalies.length, 1, "within-session retries should still be flagged");
  assert.ok(anomalies[0].summary.includes("2 times"), `summary should reflect the worst same-session loop: ${anomalies[0].summary}`);
  assert.ok(
    anomalies[0].details.includes("Cross-session recovery runs are ignored"),
    `details should explain the session-aware rule: ${anomalies[0].details}`,
  );
});

const at = (startedAt: number, autoSessionKey?: string) => makeUnit({ startedAt, finishedAt: startedAt + 500, autoSessionKey });
const REPEATS: Record<string, { units: UnitMetrics[]; count: number; severity: string; scope: RegExp }> = {
  "two keyed rows": { units: [at(1000, "a"), at(2000, "a")], count: 2, severity: "warning", scope: /^Counted within one auto session\./ },
  "three keyed rows": { units: [at(1000, "a"), at(2000, "a"), at(3000, "a"), at(4000, "b")], count: 3, severity: "error", scope: /^Counted within one auto session\./ },
  "two unkeyed rows": { units: [at(1000), at(2000)], count: 2, severity: "warning", scope: /^Counted in rows without a session id\./ },
  "three unkeyed rows": { units: [at(1000), at(2000), at(3000)], count: 3, severity: "error", scope: /^Counted in rows without a session id\./ },
  "mixed rows, more keyed": { units: [at(1000), at(2000, "a"), at(3000, "a")], count: 2, severity: "warning", scope: /^Counted within one auto session\./ },
  "mixed rows, more unkeyed": { units: [at(1000), at(2000), at(3000), at(4000, "a")], count: 3, severity: "error", scope: /^Counted in rows without a session id\./ },
};

for (const [name, { units, count, severity, scope }] of Object.entries(REPEATS)) {
  test(`#3317 the count and level stay the same: ${name}`, () => {
    const anomalies: ForensicAnomaly[] = [];
    detectStuckLoops(units, anomalies);
    assert.deepEqual(anomalies.map(({ details: _details, ...rest }) => rest), [{
      type: "stuck-loop",
      severity,
      unitType: "execute-task",
      unitId: "M001/S01/T01",
      summary: `Unit execute-task/M001/S01/T01 was dispatched ${count} times`,
    }]);
  });

  test(`#3317 the text gives the scope without an unchecked cause: ${name}`, () => {
    const anomalies: ForensicAnomaly[] = [];
    detectStuckLoops(units, anomalies);
    const details = anomalies[0]?.details ?? "";
    assert.match(details, scope);
    assert.match(details, /Verification retries and pauses are included, so read the journal first\.$/);
    assert.doesNotMatch(details, /artifacts|state machine/);
  });
}

test("#3317 rows of different sessions, one each, are still no finding", () => {
  const anomalies: ForensicAnomaly[] = [];
  detectStuckLoops([at(1000), at(2000, "a"), at(3000, "b")], anomalies);
  assert.deepEqual(anomalies, []);
});

test("#5072 detectStuckLoops allows two parallel-research sentinel dispatches", () => {
  const anomalies: ForensicAnomaly[] = [];

  const units: UnitMetrics[] = [
    makeUnit({
      type: "research-slice",
      id: "M052/parallel-research",
      startedAt: 1000,
      finishedAt: 2000,
      autoSessionKey: "session-a",
    }),
    makeUnit({
      type: "research-slice",
      id: "M052/parallel-research",
      startedAt: 5000,
      finishedAt: 6000,
      autoSessionKey: "session-a",
    }),
  ];

  detectStuckLoops(units, anomalies);

  assert.equal(anomalies.length, 0, "two parallel-research sentinel dispatches should not be flagged as a stuck loop");
});

const withOutcome = (
  startedAt: number,
  outcome: NonNullable<UnitMetrics["outcome"]>,
  autoSessionKey?: string,
) => makeUnit({ startedAt, finishedAt: startedAt + 500, autoSessionKey, outcome });

test("#3317 retry then completed in one session is not a stuck loop", () => {
  const anomalies: ForensicAnomaly[] = [];
  detectStuckLoops([
    withOutcome(1000, "retry", "session-a"),
    withOutcome(2000, "completed", "session-a"),
  ], anomalies);
  assert.equal(anomalies.length, 0, `retry then success should not be reported: ${anomalies.map(a => a.summary).join(", ")}`);
});

test("#3317 three retries then completed is not a stuck loop", () => {
  const anomalies: ForensicAnomaly[] = [];
  detectStuckLoops([
    withOutcome(1000, "retry", "session-a"),
    withOutcome(2000, "retry", "session-a"),
    withOutcome(3000, "retry", "session-a"),
    withOutcome(4000, "completed", "session-a"),
  ], anomalies);
  assert.equal(anomalies.length, 0, `three retries then success should not be reported: ${anomalies.map(a => a.summary).join(", ")}`);
});

test("#3317 two pauses without a session id are not a stuck loop", () => {
  const anomalies: ForensicAnomaly[] = [];
  detectStuckLoops([
    withOutcome(1000, "paused"),
    withOutcome(2000, "paused"),
  ], anomalies);
  assert.equal(anomalies.length, 0, `two normal pauses should not be reported: ${anomalies.map(a => a.summary).join(", ")}`);
});

test("#3317 a new real loop is the first stuck-loop finding", () => {
  const anomalies: ForensicAnomaly[] = [];
  detectStuckLoops([
    makeUnit({ type: "execute-task", id: "M001/S01/T01", startedAt: 1000, finishedAt: 1500, autoSessionKey: "old" }),
    makeUnit({ type: "execute-task", id: "M001/S01/T01", startedAt: 2000, finishedAt: 2500, autoSessionKey: "old" }),
    makeUnit({ type: "execute-task", id: "M002/S01/T01", startedAt: 9000, finishedAt: 9500, autoSessionKey: "new" }),
    makeUnit({ type: "execute-task", id: "M002/S01/T01", startedAt: 10000, finishedAt: 10500, autoSessionKey: "new" }),
  ], anomalies);
  assert.equal(anomalies.length, 2);
  assert.equal(anomalies[0]?.unitId, "M002/S01/T01", `newest loop should be first, got ${anomalies[0]?.unitId}`);
  assert.equal(anomalies[1]?.unitId, "M001/S01/T01");
});

test("#3317 completed then completed stays reported", () => {
  const anomalies: ForensicAnomaly[] = [];
  detectStuckLoops([
    withOutcome(1000, "completed", "session-a"),
    withOutcome(2000, "completed", "session-a"),
  ], anomalies);
  assert.equal(anomalies.length, 1);
  assert.ok(anomalies[0]?.summary.includes("2 times"));
});

test("#3317 retry then unknown stays reported", () => {
  const anomalies: ForensicAnomaly[] = [];
  detectStuckLoops([
    withOutcome(1000, "retry", "session-a"),
    makeUnit({ startedAt: 2000, finishedAt: 2500, autoSessionKey: "session-a" }),
  ], anomalies);
  assert.equal(anomalies.length, 1);
  assert.ok(anomalies[0]?.summary.includes("2 times"));
});

test("#3317 an older duplicate cannot hide a newer unknown outcome", () => {
  const newer = makeUnit({ startedAt: 2000, finishedAt: 3000 });
  const older = withOutcome(2000, "completed");
  for (const snapshots of [[newer, older], [older, newer]]) {
    const anomalies: ForensicAnomaly[] = [];
    detectStuckLoops([withOutcome(1000, "retry"), ...snapshots], anomalies);
    assert.equal(anomalies.length, 1);
    assert.match(anomalies[0].summary, /2 times/);
  }
});

test("#3317 four retries then completed stays reported", () => {
  const anomalies: ForensicAnomaly[] = [];
  detectStuckLoops([
    withOutcome(1000, "retry", "session-a"),
    withOutcome(2000, "retry", "session-a"),
    withOutcome(3000, "retry", "session-a"),
    withOutcome(4000, "retry", "session-a"),
    withOutcome(5000, "completed", "session-a"),
  ], anomalies);
  assert.equal(anomalies.length, 1);
  assert.ok(anomalies[0]?.summary.includes("5 times"));
  assert.equal(anomalies[0]?.severity, "error");
});

test("#3317 fourteen pauses stay reported with count 14", () => {
  const anomalies: ForensicAnomaly[] = [];
  const units = Array.from({ length: 14 }, (_, i) => withOutcome(1000 + i * 1000, "paused"));
  detectStuckLoops(units, anomalies);
  assert.equal(anomalies.length, 1);
  assert.ok(anomalies[0]?.summary.includes("14 times"), anomalies[0]?.summary);
  assert.equal(anomalies[0]?.severity, "error");
});

test("#3317 old rows without an outcome stay reported", () => {
  const anomalies: ForensicAnomaly[] = [];
  detectStuckLoops([at(1000, "session-a"), at(2000, "session-a")], anomalies);
  assert.equal(anomalies.length, 1);
  assert.ok(anomalies[0]?.summary.includes("2 times"));
});

test("#3317 one old row and one new row in the same group stay reported", () => {
  const anomalies: ForensicAnomaly[] = [];
  detectStuckLoops([
    makeUnit({ startedAt: 1000, finishedAt: 1500, autoSessionKey: "session-a" }),
    withOutcome(2000, "completed", "session-a"),
  ], anomalies);
  assert.equal(anomalies.length, 1);
  assert.ok(anomalies[0]?.summary.includes("2 times"));
});

test("#3317 retry retry abort stays reported when the last row has no session id", () => {
  const anomalies: ForensicAnomaly[] = [];
  detectStuckLoops([
    withOutcome(1000, "retry", "session-a"),
    withOutcome(2000, "retry", "session-a"),
    makeUnit({ startedAt: 3000, finishedAt: 3500 }),
  ], anomalies);
  assert.equal(anomalies.length, 1, `abort after retries should stay reported: ${anomalies.map(a => a.summary).join(", ")}`);
  assert.ok(anomalies[0]?.summary.includes("2 times"), anomalies[0]?.summary);
});

test("#3317 six starts of retry then pause stay reported", () => {
  const anomalies: ForensicAnomaly[] = [];
  detectStuckLoops([
    withOutcome(1000, "retry", "session-a"),
    withOutcome(2000, "paused"),
    withOutcome(3000, "retry", "session-a"),
    withOutcome(4000, "paused"),
    withOutcome(5000, "retry", "session-a"),
    withOutcome(6000, "paused"),
  ], anomalies);
  assert.equal(anomalies.length, 1, `six unfinished starts should stay reported: ${anomalies.map(a => a.summary).join(", ")}`);
  assert.equal(anomalies[0]?.severity, "error");
});

test("#3317 nine starts of retry retry pause stay reported", () => {
  const anomalies: ForensicAnomaly[] = [];
  detectStuckLoops([
    withOutcome(1000, "retry", "session-a"),
    withOutcome(2000, "retry", "session-a"),
    withOutcome(3000, "paused"),
    withOutcome(4000, "retry", "session-b"),
    withOutcome(5000, "retry", "session-b"),
    withOutcome(6000, "paused"),
    withOutcome(7000, "retry", "session-c"),
    withOutcome(8000, "retry", "session-c"),
    withOutcome(9000, "paused"),
  ], anomalies);
  assert.equal(anomalies.length, 1, `nine unfinished starts should stay reported: ${anomalies.map(a => a.summary).join(", ")}`);
  assert.equal(anomalies[0]?.severity, "error");
});

test("#3317 retry pause three times then completed then pause stays reported", () => {
  const anomalies: ForensicAnomaly[] = [];
  detectStuckLoops([
    withOutcome(1000, "retry", "session-a"),
    withOutcome(2000, "paused"),
    withOutcome(3000, "retry", "session-a"),
    withOutcome(4000, "paused"),
    withOutcome(5000, "retry", "session-a"),
    withOutcome(6000, "paused"),
    withOutcome(7000, "completed", "session-a"),
    withOutcome(8000, "paused"),
  ], anomalies);
  assert.equal(anomalies.length, 1, `a later pause must not hide the finding: ${anomalies.map(a => a.summary).join(", ")}`);
  assert.ok(anomalies[0]?.summary.includes("4 times"), anomalies[0]?.summary);
});

test("#3317 a finalize timeout after retries stays reported", () => {
  const anomalies: ForensicAnomaly[] = [];
  detectStuckLoops([
    withOutcome(1000, "retry", "session-a"),
    withOutcome(2000, "retry", "session-a"),
    makeUnit({ startedAt: 3000, finishedAt: 3500 }),
  ], anomalies);
  assert.equal(anomalies.length, 1, `timeout after retries should stay reported: ${anomalies.map(a => a.summary).join(", ")}`);
  assert.ok(anomalies[0]?.summary.includes("2 times"), anomalies[0]?.summary);
});

test("#4711 detectWorktreeOrphans suggests doctor fix for completed unmerged branches", () => {
  const anomalies: ForensicAnomaly[] = [];
  const summary: WorktreeTelemetrySummary = {
    worktreesCreated: 0,
    worktreesMerged: 0,
    orphansDetected: 1,
    orphansByReason: { "complete-unmerged": 1 },
    mergeDurationsMs: [],
    mergeConflicts: 0,
    exitsByReason: {},
    exitsWithUnmergedWork: 0,
    canonicalRedirects: 0,
    slicesMerged: 0,
    sliceMergeConflicts: 0,
    milestoneResquashes: 0,
  };

  detectWorktreeOrphans(summary, anomalies);

  assert.equal(anomalies.length, 1);
  assert.match(anomalies[0]!.details, /\/gsd doctor fix/);
  assert.doesNotMatch(anomalies[0]!.details, /\/gsd health --fix/);
});
