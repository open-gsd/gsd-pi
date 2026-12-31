// gsd-pi — An id or name from the project state that cannot name a file: each builder refuses it.

import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join, sep } from "node:path";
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
import { contents, linkFolder, makeLinkedState } from "./helpers/linked-state.ts";

const bad = "../../../outside/x";
const text = (value: string) => `\`${value}\` cannot be used as a file name. GSD writes no file with this name.`;
const refused = (run: () => unknown, value = bad) =>
  assert.throws(run, (error: unknown) => error instanceof UnsafeStateNameError && error.message === text(value));

const roadmaps = { flat: join(".gsd", "phases", "01-one", "01-ROADMAP.md"), legacy: join(".gsd", "milestones", "M001", "M001-ROADMAP.md") };

/**
 * A project with a `.gsd` in the layout of `kind`, and a look at all files around it. Git changes its own folder in the
 * background, so the look leaves out that folder. `prepare` runs before the first look.
 */
function project(t: TestContext, kind: "flat" | "legacy" = "flat", prepare: (base: string) => void = () => {}) {
  const { top, project: base } = makeLinkedState(t);
  _resetLogs();
  mkdirSync(join(base, ".gsd", ...(kind === "flat" ? ["phases", "01-one"] : ["milestones", "M001", "slices", "S01", "tasks"])), { recursive: true });
  writeFileSync(join(base, roadmaps[kind]), "# One\n");
  prepare(base);
  const files = () => contents(top, join(base, ".git"));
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

describe("the look at all files around a project", () => {
  /** The paths at which the look differs from the first one. */
  function changed(unchanged: () => void): string[] {
    try {
      unchanged();
    } catch (error) {
      if (!(error instanceof assert.AssertionError)) throw error;
      const [now, before] = [error.actual, error.expected] as Array<Record<string, string>>;
      return Object.keys({ ...before, ...now }).filter((name) => now![name] !== before![name]).sort();
    }
    return [];
  }

  test("is not disturbed by a file of Git that goes away", (t) => {
    const { base, unchanged } = project(t);
    // Listed, but not there for a read. Git does not use this name.
    linkFolder(join(base, ".git", "objects", "example-gone"), join(base, "missing"));
    assert.doesNotThrow(unchanged);
  });

  test("lists and reads nothing in the folder of Git", (t) => {
    const spies = (["readdirSync", "statSync", "lstatSync", "readFileSync"] as const).map((name) => t.mock.method(fs, name));
    syncBuiltinESMExports();
    t.after(() => { for (const spy of spies) spy.mock.restore(); syncBuiltinESMExports(); });
    const { base, unchanged } = project(t);
    unchanged();
    const [lists, stats, , reads] = spies.map((spy) => spy.mock.calls.map((call) => String(call.arguments[0])));
    const times = (paths: string[] | undefined, path: string) => paths!.filter((one) => one === path).length;
    for (const folder of [join(base, ".."), base]) assert.equal(times(lists, folder), 2, `both looks list ${folder}`);
    assert.equal(times(stats, join(base, ".gsd")), 2);
    assert.equal(times(reads, join(base, roadmaps.flat)), 2);
    const recursive = spies[0]!.mock.calls.filter((call) => (call.arguments[1] as { recursive?: boolean } | undefined)?.recursive);
    assert.deepEqual(recursive.map((call) => call.arguments[0]), []);
    const git = join(base, ".git");
    assert.deepEqual(spies.flatMap((spy) => spy.mock.calls.map((call) => String(call.arguments[0]))).filter((path) => path === git || path.startsWith(git + sep)), []);
  });

  test("sees each new file and folder outside the folder of Git", (t) => {
    const { base, unchanged } = project(t, "flat", (folder) => mkdirSync(join(folder, "sub")));
    const names = ["new", ".gitignore", ".gitattributes", ".github", ".git-other", join("sub", ".git")].map((name) => join("project", name));
    // Here a backslash is part of the name.
    if (process.platform !== "win32") names.push("project\\.git");
    for (const name of ["new", join("home", "new"), join("outside", "new"), ...names]) {
      const path = join(base, "..", name);
      writeFileSync(path, "");
      assert.deepEqual(changed(unchanged), [name]);
      rmSync(path);
      mkdirSync(path);
      assert.deepEqual(changed(unchanged), [name]);
      rmSync(path, { recursive: true });
      unchanged();
    }
  });

  test("sees new bytes in a file, also in another folder named .git", (t) => {
    const names = [join("project", "sub", ".git", "config"), join("home", ".git", "config"), join("outside", ".git", "config"), join("project", ".github", "workflows", "check.yml")];
    const { base, unchanged } = project(t, "flat", (folder) => {
      for (const name of names) {
        mkdirSync(join(folder, "..", name, ".."), { recursive: true });
        writeFileSync(join(folder, "..", name), "one");
      }
    });
    for (const name of names) {
      writeFileSync(join(base, "..", name), "two");
      assert.deepEqual(changed(unchanged), [name]);
      writeFileSync(join(base, "..", name), "one");
      unchanged();
    }
  });

  for (const kind of ["flat", "legacy"] as const) {
    test(`sees an edited and a deleted roadmap: ${kind}`, (t) => {
      const { base, unchanged } = project(t, kind);
      writeFileSync(join(base, roadmaps[kind]), "# Two\n");
      assert.deepEqual(changed(unchanged), [join("project", roadmaps[kind])]);
      unlinkSync(join(base, roadmaps[kind]));
      assert.deepEqual(changed(unchanged), [join("project", roadmaps[kind])]);
    });
  }

  test("names a link, does not follow it to a folder, and stops at one without a target", (t) => {
    const { base, unchanged } = project(t);
    linkFolder(join(base, "..", "outside", "alias"), base);
    assert.deepEqual(changed(unchanged), [join("outside", "alias")]);
    const gone = join(base, "..", "outside", "gone");
    linkFolder(gone, join(base, "missing"));
    assert.throws(unchanged, { code: "ENOENT", syscall: "stat", path: gone });
  });

  test("has a folder named .git when nothing is left out", (t) => {
    const outside = join(project(t).base, "..", "outside");
    mkdirSync(join(outside, ".git", "objects"), { recursive: true });
    writeFileSync(join(outside, ".git", "config"), "one");
    assert.deepEqual(contents(outside), {
      ".git": "folder", [join(".git", "config")]: Buffer.from("one").toString("base64"), [join(".git", "objects")]: "folder",
    });
  });
});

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
