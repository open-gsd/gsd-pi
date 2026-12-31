// gsd-pi — An id or name from the project state that cannot name a file: each builder refuses it.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";

import { ensurePreconditions } from "../auto.ts";
import { withCommandCwd } from "../commands/context.ts";
import { buildLearningsOutputPath } from "../commands-extract-learnings.ts";
import { handleDoctor } from "../commands-handlers.ts";
import { runGSDDoctor } from "../doctor.ts";
import type { DoctorIssue } from "../doctor-types.ts";
import { handleExport } from "../export.ts";
import { insertMilestone, insertSlice, insertTask, openDatabase } from "../gsd-db.ts";
import { renderAllFromDb } from "../markdown-renderer.ts";
import { appendWorkerLog } from "../parallel-orchestrator.ts";
import {
  buildFlatTaskFileName, buildSliceFileName, buildTaskFileName, relSliceFile, relSlicePath, relTaskFile, resolveSliceFile,
  resolveTaskFile, targetMilestoneFile, targetSliceFile, targetTaskFile,
} from "../paths.ts";
import { unimportedLegacyMilestoneEvents } from "../milestone-reopen-events.ts";
import { readPhaseAnchor, writePhaseAnchor } from "../phase-anchor.ts";
import { writeReportSnapshot } from "../reports.ts";
import { loadEvidenceFromDisk, recordToolCall, resetEvidence, saveEvidenceToDisk } from "../safety/evidence-collector.ts";
import { appendSliceWorkerLog } from "../slice-parallel-orchestrator.ts";
import { UnsafeStateNameError } from "../state-name.ts";
import { deriveState, invalidateStateCache } from "../state.ts";
import { resolveTaskSummaryPath } from "../tools/complete-task.ts";
import { executeInject, executeReplan } from "../triage-resolution.ts";
import { verificationFileName, writePreExecutionEvidence, writeVerificationJSON } from "../verification-evidence.ts";
import { workflowEventArchivePath } from "../workflow-event-ledger.ts";
import { _resetLogs, peekLogs } from "../workflow-logger.ts";
import { contents, makeLinkedState } from "./helpers/linked-state.ts";

const bad = "../../../outside/x";
const text = (value: string) => `\`${value}\` cannot be used as a file name. GSD writes no file with this name.`;
const refused = (run: () => unknown, value = bad) =>
  assert.throws(run, (error: unknown) => error instanceof UnsafeStateNameError && error.message === text(value));

/** A project with a `.gsd` in the layout of `kind`, and a look at all files around it. */
function project(t: TestContext, kind: "flat" | "legacy" = "flat") {
  const { top, project: base } = makeLinkedState(t);
  _resetLogs();
  mkdirSync(join(base, ".gsd", ...(kind === "flat" ? ["phases", "01-one"] : ["milestones", "M001", "slices", "S01", "tasks"])), { recursive: true });
  writeFileSync(kind === "flat" ? join(base, ".gsd", "phases", "01-one", "01-ROADMAP.md") : join(base, ".gsd", "milestones", "M001", "M001-ROADMAP.md"), "# One\n");
  const files = () => Object.fromEntries(Object.entries(contents(top)).filter(([name]) => !/^project[\\/]\.git([\\/]|$)/.test(name)));
  const before = files();
  return { base, unchanged: () => assert.deepEqual(files(), before) };
}

const report = (basePath: string, milestoneId: string) => writeReportSnapshot({
  basePath, html: "", milestoneId, milestoneTitle: "One", kind: "manual", projectName: "", projectPath: basePath, gsdVersion: "",
  totalCost: 0, totalTokens: 0, totalDuration: 0, doneSlices: 0, totalSlices: 0, doneMilestones: 0, totalMilestones: 1, phase: "",
});
const anchor = (phase: string) => ({ phase, milestoneId: "M001", generatedAt: "", intent: "", decisions: [], blockers: [], nextSteps: [] });
const capture = { id: "CAP-1", text: "Example", timestamp: "", status: "resolved" } as never;
const result = { passed: true, checks: [], discoverySource: "none", timestamp: 1 } as never;

describe("a name that leads to another folder is refused, and nothing is written", () => {
  const throwing: Record<string, (base: string) => unknown> = {
    "the report of a milestone": (base) => report(base, bad),
    "the anchor of a milestone": (base) => writePhaseAnchor(base, bad, anchor("plan")),
    "the anchor of a phase": (base) => writePhaseAnchor(base, "M001", anchor(bad)),
    "the event archive": (base) => workflowEventArchivePath(base, bad),
    "the learnings of a milestone": (base) => buildLearningsOutputPath(base, bad),
    "a milestone file": (base) => targetMilestoneFile(base, bad, "SUMMARY"),
    "the name of a slice file": () => buildSliceFileName(bad, "PLAN"),
    "a slice file": (base) => targetSliceFile(base, "M001", bad, "SUMMARY"),
    "a slice file for a prompt": (base) => relSliceFile(base, "M001", bad, "SUMMARY"),
    "the name of a task file": () => buildTaskFileName(bad, "SUMMARY"),
    "the name of a flat task file, by the task": () => buildFlatTaskFileName("S01", bad, "SUMMARY"),
    "the name of a flat task file, by the slice": () => buildFlatTaskFileName(bad, "T01", "SUMMARY"),
    "a task file": (base) => targetTaskFile(base, "M001", "S01", bad, "SUMMARY"),
    "a task file for a prompt": (base) => relTaskFile(base, "M001", "S01", bad, "SUMMARY"),
    "the summary of a task, by the milestone": (base) => resolveTaskSummaryPath(base, bad, "S01", "T01"),
    "the summary of a task, by the slice": (base) => resolveTaskSummaryPath(base, "M001", bad, "T01"),
    "the summary of a task, by the task": (base) => resolveTaskSummaryPath(base, "M001", "S01", bad),
    "the checks of a task": (base) => writeVerificationJSON(result, base, bad),
    "the checks of a task, by the slice": (base) => writeVerificationJSON(result, base, "T01", undefined, undefined, undefined, bad),
    "the name of the checks of a task": () => verificationFileName("T01", bad),
    "the checks before a slice": (base) => writePreExecutionEvidence({ status: "pass", checks: [], durationMs: 0 }, base, "M001", bad),
  };
  for (const [title, run] of Object.entries(throwing)) {
    test(title, (t) => {
      const { base, unchanged } = project(t);
      refused(() => run(base));
      unchanged();
    });
  }

  const legacy: Record<string, (base: string) => unknown> = {
    "a milestone file": (base) => targetMilestoneFile(base, bad, "SUMMARY"),
    "a slice file": (base) => targetSliceFile(base, "M001", bad, "SUMMARY"),
    "the folder of a slice for a prompt": (base) => relSlicePath(base, "M001", bad),
    "a task file, by the slice": (base) => targetTaskFile(base, "M001", bad, "T01", "SUMMARY"),
    "a task file, by the task": (base) => targetTaskFile(base, "M001", "S01", bad, "SUMMARY"),
    "a task file for a prompt": (base) => relTaskFile(base, "M001", "S01", bad, "SUMMARY"),
    "the summary of a task": (base) => resolveTaskSummaryPath(base, "M001", "S01", bad),
  };
  for (const [title, run] of Object.entries(legacy)) {
    test(`${title}, in the older layout`, (t) => {
      const { base, unchanged } = project(t, "legacy");
      refused(() => run(base));
      unchanged();
    });
  }

  // These go on without the file. The log shows the value.
  const logging: Record<string, (base: string, name: string) => unknown> = {
    "the evidence of a task, by the milestone": (base, name) => saveEvidenceToDisk(base, name, "S01", "T01"),
    "the evidence of a task, by the slice": (base, name) => saveEvidenceToDisk(base, "M001", name, "T01"),
    "the evidence of a task, by the task": (base, name) => saveEvidenceToDisk(base, "M001", "S01", name),
    "the log of a worker": (base, name) => appendWorkerLog(base, name, "text\n"),
    "the log of a slice worker, by the milestone": (base, name) => appendSliceWorkerLog(base, name, "S01", "text\n"),
    "the log of a slice worker, by the slice": (base, name) => appendSliceWorkerLog(base, "M001", name, "text\n"),
    "a task from a capture, by the milestone": (base, name) => assert.equal(executeInject(base, name, "S01", capture), null),
    "a task from a capture": (base, name) => assert.equal(executeInject(base, "M001", name, capture), null),
    "a new plan from a capture, by the slice": (base, name) => assert.equal(executeReplan(base, "M001", name, capture), false),
    "a new plan from a capture, by the milestone": (base, name) => assert.equal(executeReplan(base, name, "S01", capture), false),
  };
  for (const [title, run] of Object.entries(logging)) {
    test(title, (t) => {
      t.mock.method(process.stderr, "write", () => true);
      const { base, unchanged } = project(t);
      resetEvidence();
      t.after(resetEvidence);
      recordToolCall("one", "bash", { command: "true" });
      const name = `${bad}-${title}`; // the log shows a text once
      run(base, name);
      unchanged();
      assert.equal(peekLogs().filter(({ message }) => message.includes(text(name))).length, 1, JSON.stringify(peekLogs()));
    });
  }
});

test("other names that are no file name are refused, with the value shown", (t) => {
  const { base } = project(t);
  for (const value of ["", ".", "..", "a/b", "a\\b"]) refused(() => report(base, value), value);
  assert.throws(() => report(base, "a\u001b[31m"), { message: text("a?[31m") });
  assert.throws(() => report(base, undefined as never), { message: text("undefined") });
});

test("the names in use stay as they are", (t) => {
  const { base } = project(t);
  for (const id of ["M001", "M001-abc123", "manual", "final", "Release 2.0 (β)"]) {
    assert.ok(existsSync(report(base, id)), id);
  }
  assert.equal(buildSliceFileName("R01", "PLAN"), "R01-PLAN.md");
  assert.equal(buildFlatTaskFileName("S01", "S01-T01", "SUMMARY"), "S01-T01-SUMMARY.md");
  assert.equal(verificationFileName("T01"), "T01-VERIFY.json");
  writePhaseAnchor(base, "M001", anchor("plan"));
  assert.equal(readPhaseAnchor(base, "M001", "plan")?.phase, "plan");
});

test("readers find no file for such a name", (t) => {
  const { base } = project(t);
  const outside = join(base, "..", "outside");
  for (const name of ["x-SUMMARY.md", "x.json"]) writeFileSync(join(outside, name), "{}");
  for (const name of [bad, "../../../../outside/x"]) assert.equal(resolveSliceFile(base, "M001", name, "SUMMARY"), null);
  assert.equal(resolveTaskFile(base, "M001", bad, "T01", "SUMMARY"), null);
  assert.equal(resolveTaskFile(base, "M001", "S01", bad, "SUMMARY"), null);
  assert.equal(readPhaseAnchor(base, "M001", bad), null);
  assert.equal(readPhaseAnchor(base, bad, "plan"), null);
  assert.doesNotThrow(() => loadEvidenceFromDisk(base, "M001", "S01", bad));
});

describe("a row of the database with such an id", () => {
  function rows(t: TestContext) {
    const { base } = project(t);
    assert.equal(openDatabase(join(base, ".gsd", "gsd.db")), true);
    insertMilestone({ id: "M001", title: "One", status: "active" });
    insertSlice({ milestoneId: "M001", id: "S01", title: "One", status: "pending" });
    insertTask({ milestoneId: "M001", sliceId: "S01", id: "T01", title: "One", status: "pending" });
    insertTask({ milestoneId: "M001", sliceId: "S01", id: `${bad}t`, title: "Task", status: "complete" });
    insertSlice({ milestoneId: "M001", id: `${bad}s`, title: "Slice", status: "pending" });
    insertMilestone({ id: `${bad}m`, title: "Milestone", status: "queued" });
    return base;
  }

  test("does not stop the state, the files of the others and the doctor, which names it", async (t) => {
    const base = rows(t);
    invalidateStateCache();
    assert.equal((await deriveState(base)).activeMilestone?.id, "M001");
    assert.deepEqual(unimportedLegacyMilestoneEvents(base), []);
    const rendered = await renderAllFromDb(base);
    assert.ok(rendered.rendered > 0);
    for (const fix of [false, true]) {
      const { issues } = await runGSDDoctor(base, { fix });
      assert.deepEqual(issues.filter(({ code }) => code === "unusable_name").map(({ message }) => message).sort(), ["m", "s", "t"].map((end) => text(bad + end)));
    }
    assert.deepEqual(contents(join(base, "..", "outside")), {});
  });

  const layouts = [
    ["without any milestone folder", (base: string) => rmSync(join(base, ".gsd", "phases"), { recursive: true })],
    ["without a roadmap", (base: string) => rmSync(join(base, ".gsd", "phases", "01-one", "01-ROADMAP.md"))],
    ["with a roadmap and a folder of tasks", (base: string) => mkdirSync(join(base, ".gsd", "phases", "01-one", "tasks"))],
  ] as const;
  for (const [title, prepare] of layouts) {
    for (const fix of [false, true]) {
      test(`is named once by the doctor ${title}, ${fix ? "with" : "without"} a repair`, async (t) => {
        const base = rows(t);
        insertSlice({ milestoneId: "M001", id: "S02", title: "Two", status: "pending" });
        insertTask({ milestoneId: "M001", sliceId: "S02", id: `${bad}u`, title: "Task", status: "pending" });
        insertTask({ milestoneId: "M001", sliceId: `${bad}s`, id: `${bad}v`, title: "Task", status: "pending" });
        insertSlice({ milestoneId: "M001", id: `${bad}w`, title: "Slice without a task", status: "pending" });
        insertSlice({ milestoneId: `${bad}m`, id: "S01", title: "One", status: "pending" });
        prepare(base);
        invalidateStateCache();
        const names = async (scope?: string) => {
          const { issues } = await runGSDDoctor(base, { fix, scope });
          // No other check looks for the files of such a row.
          assert.deepEqual(issues.filter(({ code, unitId }) => code !== "unusable_name" && unitId.includes(bad)), []);
          assert.equal(issues.some(({ code, unitId }) => code === "missing_slice_plan" && unitId === "M001/S02"), false, "it has a task");
          return issues.filter(({ code }) => code === "unusable_name");
        };
        const slice = `M001/${bad}s`;
        const scoped = [await names("M001/S02"), await names(`${slice}/T01`)];
        const all = await names();
        assert.deepEqual(all.map(({ unitId, scope, message }) => [unitId, scope, message]).sort(), [
          [`${bad}m`, "milestone", text(`${bad}m`)],
          [slice, "slice", text(`${bad}s`)],
          [`M001/${bad}w`, "slice", text(`${bad}w`)],
          [`${slice}/${bad}v`, "task", text(`${bad}v`)],
          [`M001/S01/${bad}t`, "task", text(`${bad}t`)],
          [`M001/S02/${bad}u`, "task", text(`${bad}u`)],
        ].sort());
        assert.ok(all.every(({ severity, fixable }) => severity === "error" && !fixable));
        assert.deepEqual(scoped.map((issues) => issues.map(({ unitId }) => unitId)), [[`M001/S02/${bad}u`], [slice]]);
      });
    }
  }

  for (const [title, prepare] of layouts) {
    for (const [kind, milestone, slice, unusable] of [
      ["milestone", "M004\\notes", "S04", "M004\\notes"],
      ["slice", "M004", "S04\\notes", "M004/S04\\notes"],
    ] as const) {
      test(`shows in the text of the doctor as in its JSON when the ${kind} above has it, ${title}`, async (t) => {
        const { base } = project(t);
        assert.equal(openDatabase(join(base, ".gsd", "gsd.db")), true);
        insertMilestone({ id: milestone, title: "Four", status: "active" });
        insertSlice({ milestoneId: milestone, id: slice, title: "Four", status: "pending" });
        insertTask({ milestoneId: milestone, sliceId: slice, id: "T01", title: "One", status: "pending" });
        insertSlice({ milestoneId: milestone, id: "S05\\other", title: "Not in the scope", status: "pending" });
        prepare(base);
        invalidateStateCache();
        const doctor = async (args: string) => {
          const notices: string[] = [];
          const ctx = { cwd: base, ui: { notify: (message: string) => { notices.push(message); } } };
          await withCommandCwd(base, () => handleDoctor(args, ctx as never, {} as never));
          assert.equal(notices.length, 1);
          return notices[0]!;
        };
        for (const repair of ["", "fix "]) {
          for (const scope of ["", `${milestone}/${slice}`, `${milestone}/${slice}/T01`]) {
            const issues: DoctorIssue[] = JSON.parse(await doctor(`${repair}${scope} --json`)).issues;
            const shown = await doctor(`${repair}${scope}`);
            // A missing roadmap of the milestone above the scope is only in the JSON.
            const errors = issues.filter(({ severity, code }) => severity === "error" && code !== "missing_roadmap");
            assert.deepEqual(errors.map(({ code, unitId }) => [code, unitId]), [["unusable_name", unusable]]);
            assert.ok(shown.split("\n").includes(`Scope: ${scope || `${milestone}/${slice}`}`), shown);
            assert.ok(shown.includes(` · ${errors.length} error(s) · `), shown);
            for (const { unitId, message } of errors) assert.ok(shown.includes(`- [ERROR] ${unitId}: ${message}`), shown);
          }
        }
      });
    }
  }

  test("gets no folder at a dispatch in the older layout", (t) => {
    const { base, unchanged } = project(t, "legacy");
    refused(() => ensurePreconditions("plan-slice", "M001/..", base, {} as never), "..");
    refused(() => ensurePreconditions("plan-milestone", "..", base, {} as never), "..");
    unchanged();
  });

  for (const args of ["--html --all", "--html"]) {
    test(`gets no report: export ${args}`, async (t) => {
      const { base } = project(t);
      assert.equal(openDatabase(join(base, ".gsd", "gsd.db")), true);
      // The other milestone comes first: GSD writes no report for it either.
      const id = args === "--html --all" ? `M002/${bad}` : `${bad}m`;
      if (args === "--html --all") insertMilestone({ id: "M001", title: "One", status: "complete" });
      insertMilestone({ id, title: "Milestone", status: "active" });
      invalidateStateCache();
      const notices: string[] = [];
      await handleExport(args, { cwd: base, ui: { notify: (message: string) => { notices.push(message); } } } as never, base);
      assert.deepEqual(notices, [`HTML export failed: ${text(id)}`]);
      assert.equal(existsSync(join(base, ".gsd", "reports")), false);
      assert.deepEqual(contents(join(base, "..", "outside")), {});
    });
  }
});
