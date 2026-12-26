// Blocking plan hooks with retry_on must continue after a later advisory
// verdict, matching the documented pass-and-advisory continue rule.

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  checkPostUnitHooks,
  getActiveHook,
  resetHookState,
  consumeGateBlock,
  resolveHookArtifactPath,
  persistHookState,
  restoreHookState,
  reconcileRestoredGateBlock,
} from "../post-unit-hooks.ts";
import { invalidateAllCaches } from "../cache.ts";
import { closeDatabase, insertMilestone, insertSlice, openDatabase } from "../gsd-db.ts";
import { upsertHookGateVerdict } from "../db/writers/hook-verdicts.ts";
import { getHookGateVerdict } from "../db/hook-verdicts.ts";

function createFixtureBase(): string {
  const base = mkdtempSync(join(tmpdir(), "gsd-advisory-hook-"));
  mkdirSync(join(base, ".gsd", "milestones", "M001", "slices", "S01", "tasks"), { recursive: true });
  closeDatabase();
  openDatabase(":memory:");
  insertMilestone({ id: "M001", title: "Test", status: "active" });
  insertSlice({ id: "S01", milestoneId: "M001", title: "Slice" });
  return base;
}

function writeHookPreferences(base: string, type: string): void {
  writeFileSync(
    join(base, ".gsd", "PREFERENCES.md"),
    `---\npost_unit_hooks:\n  - name: review\n    after: [${type}]\n    criticality: blocking\n    artifact: REVIEW.md\n    retry_on: CHANGES.md\n    max_cycles: 2\n    prompt: Review plan\n---\n`,
    "utf-8",
  );
  invalidateAllCaches();
}

function recordGateVerdict(hookName: string, unitId: string, verdict: string): void {
  const parts = unitId.split("/");
  upsertHookGateVerdict({
    hookName,
    unitId,
    milestoneId: parts[0] ?? "",
    sliceId: parts[1] ?? null,
    taskId: parts[2] ?? null,
    verdict,
    rationale: `recorded ${verdict} in test`,
  });
}

function pauseAfterRetryFile(base: string, type: string, id: string): void {
  writeHookPreferences(base, type);
  assert.ok(checkPostUnitHooks(type, id, base), "the blocking hook dispatches");
  writeFileSync(resolveHookArtifactPath(base, id, "CHANGES.md"), "Fix the plan");
  assert.equal(checkPostUnitHooks("hook/review", id, base), null);
  persistHookState(base);
  const block = consumeGateBlock();
  assert.equal(block?.retryArtifact, "CHANGES.md");
  assert.match(block?.reason ?? "", /CHANGES\.md requested rework/);
}

function resumeHook(base: string): void {
  resetHookState();
  restoreHookState(base);
  reconcileRestoredGateBlock(base);
  assert.equal(getActiveHook()?.hookName, "review");
}

after(() => closeDatabase());

for (const [type, id] of [
  ["plan-slice", "M001/S01"],
  ["plan-milestone", "M001"],
] as const) {
  test(`blocking ${type} retry_on continues after a later advisory verdict`, t => {
    resetHookState();
    const base = createFixtureBase();
    t.after(() => {
      resetHookState();
      invalidateAllCaches();
      closeDatabase();
      rmSync(base, { recursive: true, force: true });
    });

    pauseAfterRetryFile(base, type, id);
    resumeHook(base);
    recordGateVerdict("review", id, "advisory");
    writeFileSync(resolveHookArtifactPath(base, id, "REVIEW.md"), "Reviewed with notes");
    assert.equal(checkPostUnitHooks("hook/review", id, base), null);
    assert.equal(consumeGateBlock(), null, "advisory continues after pause and resume");
    assert.equal(getHookGateVerdict("review", id)?.verdict, "advisory");
    assert.ok(existsSync(resolveHookArtifactPath(base, id, "CHANGES.md")));
  });

  test(`blocking ${type} retry_on still pauses after needs-rework`, t => {
    resetHookState();
    const base = createFixtureBase();
    t.after(() => {
      resetHookState();
      invalidateAllCaches();
      closeDatabase();
      rmSync(base, { recursive: true, force: true });
    });

    pauseAfterRetryFile(base, type, id);
    resumeHook(base);
    recordGateVerdict("review", id, "needs-rework");
    writeFileSync(resolveHookArtifactPath(base, id, "REVIEW.md"), "Still needs work");
    assert.equal(checkPostUnitHooks("hook/review", id, base), null);
    const block = consumeGateBlock();
    assert.ok(block, "needs-rework still pauses");
    assert.match(block?.reason ?? "", /CHANGES\.md requested rework/);
  });

  test(`blocking ${type} retry_on still pauses after needs-attention`, t => {
    resetHookState();
    const base = createFixtureBase();
    t.after(() => {
      resetHookState();
      invalidateAllCaches();
      closeDatabase();
      rmSync(base, { recursive: true, force: true });
    });

    pauseAfterRetryFile(base, type, id);
    resumeHook(base);
    recordGateVerdict("review", id, "needs-attention");
    writeFileSync(resolveHookArtifactPath(base, id, "REVIEW.md"), "Needs attention");
    assert.equal(checkPostUnitHooks("hook/review", id, base), null);
    const block = consumeGateBlock();
    assert.ok(block, "needs-attention still pauses");
    assert.match(block?.reason ?? "", /CHANGES\.md requested rework/);
  });

  test(`blocking ${type} retry_on still pauses when the later verdict is missing`, t => {
    resetHookState();
    const base = createFixtureBase();
    t.after(() => {
      resetHookState();
      invalidateAllCaches();
      closeDatabase();
      rmSync(base, { recursive: true, force: true });
    });

    pauseAfterRetryFile(base, type, id);
    resumeHook(base);
    writeFileSync(resolveHookArtifactPath(base, id, "REVIEW.md"), "No verdict recorded");
    assert.equal(checkPostUnitHooks("hook/review", id, base), null);
    const block = consumeGateBlock();
    assert.ok(block, "a missing verdict still pauses");
    assert.match(block?.reason ?? "", /CHANGES\.md requested rework/);
  });

  test(`blocking ${type} retry_on ignores an advisory verdict from the earlier cycle`, t => {
    resetHookState();
    const base = createFixtureBase();
    t.after(() => {
      resetHookState();
      invalidateAllCaches();
      closeDatabase();
      rmSync(base, { recursive: true, force: true });
    });

    writeHookPreferences(base, type);
    assert.ok(checkPostUnitHooks(type, id, base), "the blocking hook dispatches");
    recordGateVerdict("review", id, "advisory");
    writeFileSync(resolveHookArtifactPath(base, id, "CHANGES.md"), "Fix the plan");
    assert.equal(checkPostUnitHooks("hook/review", id, base), null);
    persistHookState(base);
    assert.equal(consumeGateBlock()?.retryArtifact, "CHANGES.md");
    assert.equal(getHookGateVerdict("review", id), null, "the earlier advisory row is cleared");
    resumeHook(base);
    writeFileSync(resolveHookArtifactPath(base, id, "REVIEW.md"), "Older advisory must not return");
    assert.equal(checkPostUnitHooks("hook/review", id, base), null);
    const block = consumeGateBlock();
    assert.ok(block, "an older advisory does not release the retry_on pause");
    assert.match(block?.reason ?? "", /CHANGES\.md requested rework/);
  });
}
