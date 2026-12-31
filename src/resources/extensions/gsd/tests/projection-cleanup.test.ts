// Project/App: gsd-pi
// File Purpose: Operation-fenced projection cleanup preserves newer readable output.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";

import { internalExecutionInvocation } from "../execution-invocation.ts";
import { atomicWriteSync } from "../atomic-write.ts";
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
import { executeMilestoneReopen, executeSliceReopen } from "../tools/workflow-tool-executors.ts";
import { _resetLogs, peekLogs } from "../workflow-logger.ts";
import { seedSliceCompletionAuthority } from "./slice-completion-fixture.ts";
import { approvedProject } from "./helpers/approved-project.ts";

const MILESTONE_SUMMARY = "phases/01-test/01-SUMMARY.md";
const SLICE_SUMMARY = "phases/01-test/01-01-SUMMARY.md";

test("operation-fenced cleanup removes a projection while the operation stays current", (t) => {
  const base = mkdtempSync(join(tmpdir(), "gsd-projection-cleanup-current-"));
  const artifactPath = join(base, ".gsd", MILESTONE_SUMMARY);
  mkdirSync(dirname(artifactPath), { recursive: true });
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
  const artifactPath = join(base, ".gsd", MILESTONE_SUMMARY);
  mkdirSync(dirname(artifactPath), { recursive: true });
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
  const artifactPath = join(base, ".gsd", MILESTONE_SUMMARY);
  mkdirSync(dirname(artifactPath), { recursive: true });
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

/** Run `action` directly before the real file system call `name` acts on `path`. */
function beforeFileCall(t: TestContext, name: "renameSync" | "unlinkSync", path: string, action: () => void): void {
  const original = fs[name] as (...args: unknown[]) => void;
  const intercepted = t.mock.method(fs, name, (...args: unknown[]) => {
    if (args[0] === path) action();
    return original(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    intercepted.mock.restore();
    syncBuiltinESMExports();
  });
}

/** A lone managed summary with no recorded baseline, so its text counts as edited. */
function editedSummary(t: TestContext, text: string) {
  const base = mkdtempSync(join(tmpdir(), "gsd-projection-cleanup-edited-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const artifactPath = join(base, ".gsd", MILESTONE_SUMMARY);
  mkdirSync(join(artifactPath, ".."), { recursive: true });
  writeFileSync(artifactPath, text);
  return { base, artifactPath, tombstonePath: `${artifactPath}.reopen-operation-1.pending` };
}

/** A real project whose Slice, and for `milestone` also its Milestone, the real tools completed. */
async function completedProject(t: TestContext, scope: "milestone" | "slice"): Promise<string> {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "gsd-projection-cleanup-reopen-")));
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
  const { base, artifactPath, tombstonePath } = editedSummary(t, "# Edited summary\n");
  let stopped = false;
  beforeFileCall(t, "unlinkSync", tombstonePath, () => {
    if (stopped) return;
    stopped = true;
    throw new Error("stopped before the removal");
  });
  const input = { artifactPath, operationId: "operation-1", isCurrent: () => true };

  assert.throws(() => removeProjectionIfCurrent(input), /stopped before the removal/);
  assert.equal(readFileSync(tombstonePath, "utf8"), "# Edited summary\n");
  const [copy, ...others] = quarantinedFiles(base);
  assert.ok(copy, "the copy was made before the removal");
  assert.deepEqual(others, []);

  assert.equal(removeProjectionIfCurrent(input), true);
  assert.equal(existsSync(artifactPath), false);
  assert.equal(existsSync(tombstonePath), false);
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

for (const [scope, edited] of [["milestone", true], ["slice", false]] as const) {
  test(`${scope} reopen keeps a save made right before the move of an ${edited ? "edited" : "untouched"} summary`, async (t) => {
    const base = await completedProject(t, scope);
    const relPath = scope === "milestone" ? MILESTONE_SUMMARY : SLICE_SUMMARY;
    const summaryPath = join(base, ".gsd", relPath);
    if (edited) writeFileSync(summaryPath, "# First edit\n");
    const before = quarantinedFiles(base);
    beforeFileCall(t, "renameSync", summaryPath, () => writeFileSync(summaryPath, "# Saved later\n"));

    const invocation = internalExecutionInvocation(`test/projection-cleanup/late-save-${scope}`);
    const result = scope === "milestone"
      ? await executeMilestoneReopen({ milestoneId: "M001", reason: "Redo" }, base, invocation)
      : await executeSliceReopen({ milestoneId: "M001", sliceId: "S01", reason: "Redo" }, base, invocation);

    assert.equal(result.isError, undefined, JSON.stringify(result));
    assert.equal(existsSync(summaryPath), false, "the reopened unit has no summary");
    const added = quarantinedFiles(base).filter((path) => !before.includes(path));
    assert.deepEqual(added.map((path) => readFileSync(path, "utf8")), ["# Saved later\n"]);
    assert.ok(added[0]!.endsWith(join("gsd", relPath)), added[0]);
    assert.match(String(result.content[0]?.text), /\.gsd\/quarantine\/projections/);
  });
}

test("a retry keeps the bytes of a pending file that changed after the earlier stop", (t) => {
  const { base, artifactPath, tombstonePath } = editedSummary(t, "# Written after the stop\n");
  writeFileSync(tombstonePath, "# Changed while pending\n");

  assert.equal(removeProjectionIfCurrent({ artifactPath, operationId: "operation-1", isCurrent: () => true }), true);

  assert.equal(existsSync(artifactPath), false);
  assert.equal(existsSync(tombstonePath), false);
  assert.deepEqual(
    quarantinedFiles(base).map((path) => readFileSync(path, "utf8")).sort(),
    ["# Changed while pending\n", "# Written after the stop\n"],
  );
});

test("a superseded retry keeps a pending file whose place is taken", (t) => {
  const { base, artifactPath, tombstonePath } = editedSummary(t, "# Newer summary\n");
  writeFileSync(tombstonePath, "# Pending edit\n");

  assert.equal(removeProjectionIfCurrent({ artifactPath, operationId: "operation-1", isCurrent: () => false }), false);

  assert.equal(readFileSync(artifactPath, "utf8"), "# Newer summary\n");
  assert.equal(existsSync(tombstonePath), false);
  assert.deepEqual(quarantinedFiles(base).map((path) => readFileSync(path, "utf8")), ["# Pending edit\n"]);
});

test("cleanup superseded during the move restores the summary and leaves no copy", (t) => {
  const { base, artifactPath, tombstonePath } = editedSummary(t, "# Edited summary\n");
  let current = true;
  beforeFileCall(t, "renameSync", artifactPath, () => { current = false; });

  assert.equal(removeProjectionIfCurrent({ artifactPath, operationId: "operation-1", isCurrent: () => current }), false);

  assert.equal(readFileSync(artifactPath, "utf8"), "# Edited summary\n");
  assert.equal(existsSync(tombstonePath), false);
  assert.deepEqual(quarantinedFiles(base), []);
});

test("a failed copy puts the summary that was saved last back in place", (t) => {
  const { base, artifactPath, tombstonePath } = editedSummary(t, "# Edited summary\n");
  writeFileSync(join(base, ".gsd", "quarantine"), "a file where the folder belongs\n");
  writeFileSync(tombstonePath, "# Pending edit\n");
  rmSync(artifactPath);

  assert.throws(() => removeProjectionIfCurrent({ artifactPath, operationId: "operation-1", isCurrent: () => true }));

  assert.equal(readFileSync(artifactPath, "utf8"), "# Pending edit\n");
  assert.equal(existsSync(tombstonePath), false);
});

for (const kind of ["folder", "link"] as const) {
  test(`a pending ${kind} goes back in place unread`, (t) => {
    const { base, artifactPath, tombstonePath } = editedSummary(t, "# Edited summary\n");
    rmSync(artifactPath);
    const target = kind === "folder" ? tombstonePath : join(base, "elsewhere");
    mkdirSync(target);
    writeFileSync(join(target, "note.md"), "# Not a summary\n");
    if (kind === "link") symlinkSync(target, tombstonePath, "junction");

    assert.throws(
      () => removeProjectionIfCurrent({ artifactPath, operationId: "operation-1", isCurrent: () => true }),
      /not a regular file/,
    );

    assert.equal(lstatSync(artifactPath).isSymbolicLink(), kind === "link");
    assert.equal(readFileSync(join(artifactPath, "note.md"), "utf8"), "# Not a summary\n");
    assert.equal(lstatSync(tombstonePath, { throwIfNoEntry: false }), undefined);
    assert.deepEqual(quarantinedFiles(base), []);
  });
}

// A junction needs no extra rights on Windows; Linux and macOS ignore the type and make a symlink.
function linkFolder(target: string, path: string): void {
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(target, path, "junction");
}

const NOT_KEPT = /01-SUMMARY\.md was left in place because no copy could be kept/;

for (const linked of ["quarantine", "quarantine/projections"]) {
  test(`cleanup keeps the summary in place when .gsd/${linked} leads out of the project`, (t) => {
    const { base, artifactPath, tombstonePath } = editedSummary(t, "# Edited summary\n");
    const elsewhere = mkdtempSync(join(tmpdir(), "gsd-projection-cleanup-elsewhere-"));
    t.after(() => rmSync(elsewhere, { recursive: true, force: true }));
    linkFolder(elsewhere, join(base, ".gsd", linked));
    const input = { artifactPath, operationId: "operation-1", isCurrent: () => true };

    assert.throws(() => removeProjectionIfCurrent(input), NOT_KEPT);
    assert.equal(readFileSync(artifactPath, "utf8"), "# Edited summary\n");
    assert.equal(existsSync(tombstonePath), false);
    assert.deepEqual(readdirSync(elsewhere), []);

    assert.throws(() => atomicWriteSync(artifactPath, "# Generated summary\n"), NOT_KEPT);
    assert.equal(readFileSync(artifactPath, "utf8"), "# Edited summary\n");
    assert.deepEqual(readdirSync(elsewhere), []);
  });
}

test("cleanup keeps the summary in place when the quarantine folder leads nowhere", (t) => {
  const { base, artifactPath } = editedSummary(t, "# Edited summary\n");
  const gone = join(base, "gone");
  mkdirSync(gone);
  linkFolder(gone, join(base, ".gsd", "quarantine"));
  rmSync(gone, { recursive: true });

  assert.throws(
    () => removeProjectionIfCurrent({ artifactPath, operationId: "operation-1", isCurrent: () => true }),
    NOT_KEPT,
  );

  assert.equal(readFileSync(artifactPath, "utf8"), "# Edited summary\n");
  assert.equal(existsSync(gone), false);
});

test("cleanup keeps the copy in the real folder of a linked .gsd", (t) => {
  const { base, artifactPath } = editedSummary(t, "# Edited summary\n");
  const project = mkdtempSync(join(tmpdir(), "gsd-projection-cleanup-linked-"));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  linkFolder(join(base, ".gsd"), join(project, ".gsd"));

  assert.equal(removeProjectionIfCurrent({
    artifactPath: join(project, ".gsd", MILESTONE_SUMMARY),
    operationId: "operation-1",
    isCurrent: () => true,
  }), true);

  assert.equal(existsSync(artifactPath), false);
  assert.deepEqual(quarantinedFiles(base).map((path) => readFileSync(path, "utf8")), ["# Edited summary\n"]);
});

for (const scope of ["milestone", "slice"] as const) {
  test(`${scope} reopen keeps the edited summary and says so once when no copy can stay in the project`, async (t) => {
    const base = await completedProject(t, scope);
    const summaryPath = join(base, ".gsd", scope === "milestone" ? MILESTONE_SUMMARY : SLICE_SUMMARY);
    writeFileSync(summaryPath, "# Edited summary\n");
    const elsewhere = mkdtempSync(join(tmpdir(), "gsd-projection-cleanup-elsewhere-"));
    t.after(() => rmSync(elsewhere, { recursive: true, force: true }));
    rmSync(join(base, ".gsd", "quarantine"), { recursive: true, force: true });
    linkFolder(elsewhere, join(base, ".gsd", "quarantine"));
    _resetLogs();

    const invocation = internalExecutionInvocation(`test/projection-cleanup/no-copy-${scope}`);
    const result = scope === "milestone"
      ? await executeMilestoneReopen({ milestoneId: "M001", reason: "Redo" }, base, invocation)
      : await executeSliceReopen({ milestoneId: "M001", sliceId: "S01", reason: "Redo" }, base, invocation);

    assert.equal(result.details.stale, true, JSON.stringify(result));
    assert.equal(readFileSync(summaryPath, "utf8"), "# Edited summary\n");
    assert.deepEqual(readdirSync(elsewhere), []);
    assert.equal(peekLogs().filter((entry) => NOT_KEPT.test(entry.message)).length, 1);
  });
}

const UNKNOWN_FOLDER = /SUMMARY\.md was left in place because its folder does not belong to a known project/;

// A folder without `.gsd` in its path or a database in it, and one that only lies inside another project folder.
for (const folder of ["local-projections", ".gsd/local-projections"]) {
  const inUnknownFolder = (t: TestContext) => {
    const base = mkdtempSync(join(tmpdir(), "gsd-projection-cleanup-unknown-"));
    t.after(() => rmSync(base, { recursive: true, force: true }));
    const artifactPath = join(base, folder, MILESTONE_SUMMARY);
    mkdirSync(dirname(artifactPath), { recursive: true });
    return {
      base,
      artifactPath,
      tombstonePath: `${artifactPath}.reopen-operation-1.pending`,
      cleanup: (current: boolean) =>
        removeProjectionIfCurrent({ artifactPath, operationId: "operation-1", isCurrent: () => current }),
    };
  };

  test(`cleanup leaves a summary in ${folder}, which belongs to no known project`, (t) => {
    const { base, artifactPath, cleanup } = inUnknownFolder(t);
    assert.equal(cleanup(true), true, "nothing to remove");
    writeFileSync(artifactPath, "# Edited summary\n");
    beforeFileCall(t, "renameSync", artifactPath, () => assert.fail("the summary was moved"));

    assert.throws(() => cleanup(true), UNKNOWN_FOLDER);

    assert.equal(readFileSync(artifactPath, "utf8"), "# Edited summary\n");
    assert.deepEqual(quarantinedFiles(base), []);
  });

  for (const current of [true, false]) {
    test(`a ${current ? "current" : "superseded"} retry keeps a pending file in ${folder}`, (t) => {
      const { base, artifactPath, tombstonePath, cleanup } = inUnknownFolder(t);
      const attempt = () => {
        try {
          return cleanup(current);
        } catch (error) {
          return (error as Error).message;
        }
      };
      writeFileSync(artifactPath, "# Newer summary\n");
      writeFileSync(tombstonePath, "# Pending edit\n");

      const taken = attempt();
      assert.equal(existsSync(tombstonePath) && readFileSync(tombstonePath, "utf8"), "# Pending edit\n");
      assert.equal(readFileSync(artifactPath, "utf8"), "# Newer summary\n");
      assert.match(String(taken), UNKNOWN_FOLDER);

      rmSync(artifactPath);
      assert.match(String(attempt()), UNKNOWN_FOLDER);
      assert.equal(readFileSync(artifactPath, "utf8"), "# Pending edit\n");
      assert.equal(existsSync(tombstonePath), false);
      assert.deepEqual(quarantinedFiles(base), []);
    });
  }
}

test("cleanup still removes files the guard keeps no copy of in a known project folder", (t) => {
  const { base } = editedSummary(t, "# Edited summary\n");
  for (const path of [".gsd/phases/01-test/01-SUMMARY.txt", ".gsd/other.md", ".planning/codebase/other.md"]) {
    const artifactPath = join(base, path);
    mkdirSync(dirname(artifactPath), { recursive: true });
    writeFileSync(artifactPath, "other\n");

    assert.equal(removeProjectionIfCurrent({ artifactPath, operationId: "operation-1", isCurrent: () => true }), true, path);

    assert.equal(existsSync(artifactPath), false, path);
  }
  assert.deepEqual(quarantinedFiles(base), []);
});

test("cleanup knows a state folder with another name by its database", (t) => {
  const base = mkdtempSync(join(tmpdir(), "gsd-projection-cleanup-state-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const artifactPath = join(base, "state", MILESTONE_SUMMARY);
  mkdirSync(dirname(artifactPath), { recursive: true });
  writeFileSync(join(base, "state", "gsd.db"), "");
  writeFileSync(artifactPath, "# Edited summary\n");

  assert.equal(removeProjectionIfCurrent({ artifactPath, operationId: "operation-1", isCurrent: () => true }), true);

  assert.equal(existsSync(artifactPath), false);
  const [stamp] = readdirSync(join(base, "state", "quarantine", "projections"));
  assert.equal(
    readFileSync(join(base, "state", "quarantine", "projections", stamp!, "gsd", MILESTONE_SUMMARY), "utf8"),
    "# Edited summary\n",
  );
});

for (const shared of [false, true]) {
  test(`slice reopen in a worktree whose .gsd is a link to ${shared ? "the project state" : "a folder without a database"}`, async (t) => {
    const base = await completedProject(t, "slice");
    const worktree = join(base, ".gsd-worktrees", "M001");
    execFileSync("git", ["worktree", "add", "-q", "--detach", worktree], { cwd: base, stdio: "pipe" });
    const target = join(base, shared ? ".gsd" : "local-projections");
    const summaryPath = join(target, SLICE_SUMMARY);
    mkdirSync(dirname(summaryPath), { recursive: true });
    writeFileSync(summaryPath, "# Edited summary\n");
    linkFolder(target, join(worktree, ".gsd"));
    approvedProject(base);
    clearPathCache();
    _resetLogs();
    const before = quarantinedFiles(base);

    const result = await executeSliceReopen(
      { milestoneId: "M001", sliceId: "S01", reason: "Redo" },
      worktree,
      internalExecutionInvocation(`test/projection-cleanup/linked-worktree-${shared}`),
    );

    assert.equal(result.isError, undefined, JSON.stringify(result));
    const copies = quarantinedFiles(base).filter((path) => !before.includes(path));
    if (shared) {
      assert.equal(existsSync(summaryPath), false);
      assert.deepEqual(copies.map((path) => readFileSync(path, "utf8")), ["# Edited summary\n"]);
    } else {
      assert.equal(existsSync(summaryPath) && readFileSync(summaryPath, "utf8"), "# Edited summary\n");
      assert.equal(result.details.stale, true);
      assert.deepEqual(readdirSync(dirname(summaryPath)), ["01-01-SUMMARY.md"], "no pending file is left");
    }
    assert.equal(peekLogs().filter((entry) => UNKNOWN_FOLDER.test(entry.message)).length, shared ? 0 : 1);
  });
}
