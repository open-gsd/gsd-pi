// Project/App: gsd-pi
// File Purpose: Operation-fenced projection cleanup preserves newer readable output.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { internalExecutionInvocation } from "../execution-invocation.ts";
import { closeDatabase, insertMilestone, insertSlice, insertTask, openDatabase } from "../gsd-db.ts";
import { clearPathCache } from "../paths.ts";
import {
  _setProjectionCleanupInterleaveForTest,
  removeProjectionIfCurrent,
} from "../projection-cleanup.ts";
import { flushWorkflowProjections } from "../projection-flush.ts";
import { handleCompleteMilestone } from "../tools/complete-milestone.ts";
import { handleCompleteSlice } from "../tools/complete-slice.ts";
import { handleReopenMilestone } from "../tools/reopen-milestone.ts";
import { handleReopenSlice } from "../tools/reopen-slice.ts";
import { handleValidateMilestone } from "../tools/validate-milestone.ts";
import { seedSliceCompletionAuthority } from "./slice-completion-fixture.ts";

test("operation-fenced cleanup removes a projection while the operation stays current", (t) => {
  const base = mkdtempSync(join(tmpdir(), "gsd-projection-cleanup-current-"));
  const artifactPath = join(base, "SUMMARY.md");
  t.after(() => rmSync(base, { recursive: true, force: true }));
  writeFileSync(artifactPath, "# Superseded summary\n");

  const removed = removeProjectionIfCurrent({
    artifactPath,
    operationId: "operation-1",
    isCurrent: () => true,
  });

  assert.equal(removed, true);
  assert.equal(existsSync(artifactPath), false);
  assert.equal(existsSync(`${artifactPath}.reopen-operation-1.pending`), false);
});

test("operation-fenced cleanup preserves a newer projection when ownership changes mid-delete", (t) => {
  const base = mkdtempSync(join(tmpdir(), "gsd-projection-cleanup-race-"));
  const artifactPath = join(base, "SUMMARY.md");
  let current = true;
  t.after(() => {
    _setProjectionCleanupInterleaveForTest(null);
    rmSync(base, { recursive: true, force: true });
  });
  writeFileSync(artifactPath, "# Old summary\n");
  _setProjectionCleanupInterleaveForTest(() => {
    current = false;
    writeFileSync(artifactPath, "# New summary\n");
  });

  const removed = removeProjectionIfCurrent({
    artifactPath,
    operationId: "operation-1",
    isCurrent: () => current,
  });

  assert.equal(removed, false);
  assert.equal(readFileSync(artifactPath, "utf8"), "# New summary\n");
  assert.equal(existsSync(`${artifactPath}.reopen-operation-1.pending`), false);
});

test("superseded cleanup restores an interrupted tombstone", (t) => {
  const base = mkdtempSync(join(tmpdir(), "gsd-projection-cleanup-restart-"));
  const artifactPath = join(base, "SUMMARY.md");
  const tombstonePath = `${artifactPath}.reopen-operation-1.pending`;
  t.after(() => rmSync(base, { recursive: true, force: true }));
  writeFileSync(tombstonePath, "# Preserved summary\n");

  const removed = removeProjectionIfCurrent({
    artifactPath,
    operationId: "operation-1",
    isCurrent: () => false,
  });

  assert.equal(removed, false);
  assert.equal(readFileSync(artifactPath, "utf8"), "# Preserved summary\n");
  assert.equal(existsSync(tombstonePath), false);
});

function quarantinedFiles(base: string): string[] {
  const quarantine = join(base, ".gsd", "quarantine", "projections");
  if (!existsSync(quarantine)) return [];
  return readdirSync(quarantine, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}

/** A real project whose Slice, and for `milestone` also its Milestone, the real tools completed. */
async function completedProject(t: TestContext, scope: "milestone" | "slice"): Promise<string> {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "gsd-projection-cleanup-reopen-")));
  t.after(() => {
    closeDatabase();
    clearPathCache();
    rmSync(base, { recursive: true, force: true });
  });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: base, stdio: "pipe" });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test User");
  writeFileSync(join(base, ".gitignore"), ".gsd/\n");
  writeFileSync(join(base, "feature.ts"), "export {};\n");
  git("add", ".");
  git("commit", "-qm", "fixture");
  mkdirSync(join(base, ".gsd", "phases", "01-test"), { recursive: true });

  assert.equal(openDatabase(join(base, ".gsd", "gsd.db")), true);
  insertMilestone({ id: "M001", title: "Test", status: "active" });
  insertSlice({ id: "S01", milestoneId: "M001", title: "Test Slice", sequence: 1 });
  insertTask({
    id: "T01", sliceId: "S01", milestoneId: "M001", title: "Task One", status: "complete",
    fullSummaryMd: "---\nid: T01\n---\n# T01 summary\n",
  });
  seedSliceCompletionAuthority({ milestoneId: "M001", sliceId: "S01", completedTaskIds: ["T01"] });
  const slice = await handleCompleteSlice({
    sliceId: "S01", milestoneId: "M001", sliceTitle: "Test Slice",
    oneLiner: "Completed the slice", narrative: "Built it.", verification: "All checks pass.",
    deviations: "None.", knownLimitations: "None.", followUps: "None.",
    keyFiles: [], keyDecisions: [], patternsEstablished: [], observabilitySurfaces: [], provides: [],
    requirementsSurfaced: [], drillDownPaths: [], affects: [], requirementsAdvanced: [],
    requirementsValidated: [], requirementsInvalidated: [], filesModified: [], requires: [],
    uatContent: "## Smoke Test\n\nRun the suite.\n",
  }, base, internalExecutionInvocation("test/projection-cleanup/complete-slice"));
  assert.ok(!("error" in slice), JSON.stringify(slice));
  if (scope === "milestone") {
    const validation = await handleValidateMilestone({
      milestoneId: "M001", verdict: "pass", remediationRound: 0,
      successCriteriaChecklist: "- [x] Works", sliceDeliveryAudit: "| S01 | delivered |",
      crossSliceIntegration: "Works", requirementCoverage: "Covered",
      verificationClasses: "| Class | Evidence | Verdict |\n| --- | --- | --- |\n| Contract | test | PASS |",
      verdictRationale: "Works",
    }, base, { invocation: internalExecutionInvocation("test/projection-cleanup/validate") });
    assert.ok(!("error" in validation), JSON.stringify(validation));
    const milestone = await handleCompleteMilestone({
      milestoneId: "M001", title: "Test", oneLiner: "Done", narrative: "Delivered.", verificationPassed: true,
    }, base, internalExecutionInvocation("test/projection-cleanup/complete-milestone"));
    assert.ok(!("error" in milestone), JSON.stringify(milestone));
  }
  await flushWorkflowProjections(base, { milestoneId: "M001" });
  return base;
}

const MILESTONE_SUMMARY = "phases/01-test/01-SUMMARY.md";
const SLICE_SUMMARY = "phases/01-test/01-01-SUMMARY.md";

for (const scope of ["milestone", "slice"] as const) {
  for (const edited of [true, false]) {
    test(`${scope} reopen ${edited ? "keeps a copy of an edited summary" : "leaves no copy of an unedited summary"}`, async (t) => {
      const base = await completedProject(t, scope);
      const relPath = scope === "milestone" ? MILESTONE_SUMMARY : SLICE_SUMMARY;
      const summaryPath = join(base, ".gsd", relPath);
      const generated = readFileSync(summaryPath, "utf8");
      const text = edited ? `${generated}\nA note the user added.\n` : generated;
      if (edited) writeFileSync(summaryPath, text);
      // Completion can leave copies of its own, so count only what the reopen adds.
      const before = quarantinedFiles(base);

      const invocation = internalExecutionInvocation(`test/projection-cleanup/reopen-${scope}`);
      const result = scope === "milestone"
        ? await handleReopenMilestone({ milestoneId: "M001", reason: "Redo" }, base, invocation)
        : await handleReopenSlice({ milestoneId: "M001", sliceId: "S01", reason: "Redo" }, base, invocation);

      assert.ok(!("error" in result), JSON.stringify(result));
      assert.equal(existsSync(summaryPath), false, "the reopened unit has no summary");
      const added = quarantinedFiles(base).filter((path) => !before.includes(path));
      assert.deepEqual(added.map((path) => readFileSync(path, "utf8")), edited ? [text] : []);
      assert.ok(added.every((path) => path.endsWith(join("gsd", relPath))), added.join());
    });
  }
}

test("cleanup that stops after the copy keeps the edited summary and finishes on retry", (t) => {
  const base = mkdtempSync(join(tmpdir(), "gsd-projection-cleanup-stop-"));
  const artifactPath = join(base, ".gsd", MILESTONE_SUMMARY);
  const tombstonePath = `${artifactPath}.reopen-operation-1.pending`;
  t.after(() => {
    _setProjectionCleanupInterleaveForTest(null);
    rmSync(base, { recursive: true, force: true });
  });
  mkdirSync(join(artifactPath, ".."), { recursive: true });
  writeFileSync(artifactPath, "# Edited summary\n");
  // A directory at the tombstone path makes the removal fail after the copy.
  _setProjectionCleanupInterleaveForTest(() => mkdirSync(tombstonePath));
  const input = { artifactPath, operationId: "operation-1", isCurrent: () => true };

  assert.throws(() => removeProjectionIfCurrent(input));
  assert.equal(readFileSync(artifactPath, "utf8"), "# Edited summary\n");
  const [copy, ...others] = quarantinedFiles(base);
  assert.ok(copy, "the copy was made before the removal");
  assert.deepEqual(others, []);

  rmSync(tombstonePath, { recursive: true });
  _setProjectionCleanupInterleaveForTest(null);
  assert.equal(removeProjectionIfCurrent(input), true);
  assert.equal(existsSync(artifactPath), false);
  assert.equal(readFileSync(copy, "utf8"), "# Edited summary\n");
});

test("cleanup leaves an edited summary in place when no copy can be made", (t) => {
  const base = mkdtempSync(join(tmpdir(), "gsd-projection-cleanup-no-copy-"));
  const artifactPath = join(base, ".gsd", MILESTONE_SUMMARY);
  t.after(() => rmSync(base, { recursive: true, force: true }));
  mkdirSync(join(artifactPath, ".."), { recursive: true });
  writeFileSync(artifactPath, "# Edited summary\n");
  writeFileSync(join(base, ".gsd", "quarantine"), "a file where the folder belongs\n");

  assert.throws(() => removeProjectionIfCurrent({
    artifactPath,
    operationId: "operation-1",
    isCurrent: () => true,
  }));

  assert.equal(readFileSync(artifactPath, "utf8"), "# Edited summary\n");
});
