import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import {
  closeDatabase,
  getReplanHistory,
  getSlice,
  getSliceTasks,
  insertMilestone,
  insertSlice,
  insertTask,
  openDatabase,
  readDomainOperationFence,
} from "../gsd-db.ts";
import { discoverCommands, runVerificationGate } from "../verification-gate.ts";
import { decideVerificationVerdict } from "../verification-verdict.ts";
import { checkVerificationCommands } from "../pre-execution-checks.ts";
import { internalPlanningInvocation } from "../planning-invocation.ts";
import { handlePlanSlice } from "../tools/plan-slice.ts";
import { handlePlanTask } from "../tools/plan-task.ts";
import { handleReplanSlice } from "../tools/replan-slice.ts";
import { handleReplanTask } from "../tools/replan-task.ts";
import { approvedProject } from "./helpers/approved-project.ts";

const unsafeVerify = 'npm test && npm run lint && test -z "$(git status --porcelain -- src tests)"';
const safeVerify = "npm test\nnpm run lint";
const quotedToolNameVerify = "rg -U -q 'first line\ngsd_exec second line' docs/a.md";
const slice = { milestoneId: "M001", sliceId: "S01" };

function task(taskId: string, verify: string) {
  return {
    taskId,
    title: `Implement ${taskId}`,
    description: "Add and test the API.",
    estimate: "20m",
    files: ["src/api.ts"],
    verify,
    inputs: [],
    expectedOutput: ["src/api.ts"],
    requiredWorkflowTools: [],
  };
}

function setup(t: TestContext, taskIds: string[] = [], blockerTaskId?: string): string {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "gsd-task-verify-")));
  t.after(() => {
    closeDatabase();
    rmSync(base, { recursive: true, force: true });
  });
  mkdirSync(join(base, ".gsd", "phases", "01-test"), { recursive: true });
  assert.equal(openDatabase(join(base, ".gsd", "gsd.db")), true);
  insertMilestone({ id: slice.milestoneId, title: "Milestone", status: "active" });
  insertSlice({ id: slice.sliceId, milestoneId: slice.milestoneId, title: "Slice", status: "pending" });
  for (const id of taskIds) {
    insertTask({
      id,
      ...slice,
      title: `Original ${id}`,
      status: id === blockerTaskId ? "complete" : "pending",
      planning: { verify: "npm test" },
    });
  }
  return base;
}

function plan(tasks: ReturnType<typeof task>[]) {
  return { ...slice, goal: "Add the API.", tasks };
}

function replan(updatedTasks: ReturnType<typeof task>[]) {
  return {
    ...slice,
    blockerTaskId: "T01",
    blockerDescription: "The API contract changed.",
    whatChanged: "Update the plan for the new API contract.",
    updatedTasks,
    removedTaskIds: ["T04"],
  };
}

function planningState(base: string) {
  return {
    slice: getSlice(slice.milestoneId, slice.sliceId),
    tasks: getSliceTasks(slice.milestoneId, slice.sliceId),
    replanHistory: getReplanHistory(slice.milestoneId, slice.sliceId),
    fence: readDomainOperationFence(),
    files: readdirSync(join(base, ".gsd"), { recursive: true }).sort(),
  };
}

const writers = [
  {
    name: "gsd_plan_slice",
    taskIds: [],
    write: (base: string, verify: string) => handlePlanSlice(
      plan([task("T01", safeVerify), task("T02", verify)]), base, internalPlanningInvocation(),
    ),
  },
  {
    name: "gsd_replan_slice",
    taskIds: ["T01", "T04"],
    blockerTaskId: "T01",
    write: (base: string, verify: string) => handleReplanSlice(
      replan([task("T03", safeVerify), task("T02", verify)]), base, internalPlanningInvocation(),
    ),
  },
  {
    name: "gsd_plan_task",
    taskIds: [],
    write: (base: string, verify: string) => handlePlanTask(
      { ...slice, ...task("T02", verify) }, base, internalPlanningInvocation(),
    ),
  },
  {
    name: "gsd_replan_task",
    taskIds: ["T02"],
    write: (base: string, verify: string) => handleReplanTask(
      { ...slice, ...task("T02", verify), reworkBriefRef: "RB-001" }, base, internalPlanningInvocation(),
    ),
  },
];

const cases = [
  { label: "command beside prose", verify: "true\nManual review: the page loads without errors.", commands: ["true"], sliceSaves: true, taskSaves: false },
  { label: "label above command", verify: "Run:\ntrue", commands: ["true"], sliceSaves: true, taskSaves: false },
  { label: "fenced command", verify: "```bash\ntrue\n```", commands: ["true"], sliceSaves: true, taskSaves: false },
  { label: "directory chain", verify: "cd web && npm test", source: "preference", commands: ["true"], sliceSaves: true, taskSaves: false },
  { label: "command beside CJK prose", verify: "true\nManual review。", commands: ["true"], sliceSaves: true, taskSaves: false },
  { label: "command beside workflow tool", verify: "true\ngsd_exec second line", commands: ["true"], sliceSaves: true, taskSaves: false },
  { label: "command beside unsafe line", verify: `true\n${unsafeVerify}`, commands: ["true"], sliceSaves: true, taskSaves: false },
  { label: "main-compatible later unclosed quote", verify: "npm test\nRun:'test", commands: ["npm test"], sliceSaves: true, taskSaves: true },
  { label: "multiple commands", verify: safeVerify, commands: ["npm test", "npm run lint"], sliceSaves: true, taskSaves: true },
  { label: "CRLF commands", verify: "npm test\r\nnpm run lint", commands: ["npm test", "npm run lint"], sliceSaves: true, taskSaves: true },
  { label: "item wrappers", verify: "<item>npm test</item><item>npm run lint</item>", commands: ["npm test", "npm run lint"], sliceSaves: true, taskSaves: true },
  { label: "quoted workflow tool name", verify: quotedToolNameVerify, commands: [quotedToolNameVerify], sliceSaves: true, taskSaves: true },
  { label: "workflow tool as prose", verify: "npm test\ngsd_exec second line", commands: ["npm test"], sliceSaves: true, taskSaves: false },
  { label: "issue #3200 command", verify: unsafeVerify, source: "task-plan-unsafe", commands: [], sliceSaves: false, taskSaves: false },
  { label: "unsafe redirect", verify: "npm test 2>&1", source: "task-plan-unsafe", commands: [], sliceSaves: false, taskSaves: false },
  { label: "unsafe fallback", verify: "npm test || npm run lint", source: "task-plan-unsafe", commands: [], sliceSaves: false, taskSaves: false },
] as const;

for (const { name, taskIds, blockerTaskId, write } of writers) {
  for (const entry of cases) {
    test(`${name} handles ${entry.label}`, async (t) => {
      const base = setup(t, taskIds, blockerTaskId);
      const before = planningState(base);
      const source = "source" in entry ? entry.source : "task-plan";
      assert.deepEqual(discoverCommands({
        cwd: base,
        preferenceCommands: ["true"],
        taskPlanVerify: entry.verify,
      }), { source, commands: entry.commands });

      const result = await write(base, entry.verify);
      if (name.endsWith("_slice") ? entry.sliceSaves : entry.taskSaves) {
        assert.ok(!("error" in result), "error" in result ? result.error : undefined);
        const saved = getSliceTasks(slice.milestoneId, slice.sliceId).find(({ id }) => id === "T02");
        assert.equal(saved?.verify, entry.verify);
        assert.deepEqual(checkVerificationCommands([saved!]), []);
      } else {
        assert.ok("error" in result, `${name} accepted ${entry.label}`);
        assert.match(result.error, /T02/);
        if (source === "task-plan-unsafe") assert.ok(result.error.includes(entry.verify));
        assert.deepEqual(planningState(base), before);
      }
    });
  }
}

for (const [label, verify] of [
  ["label and redirect", "Run:\nnpm test 2>&1 | tail -5"],
  ["label and fallback", "Unit tests:\nnpm test || true"],
  ["redirect and prose", "npm test > log.txt\nThe log shows no errors."],
]) {
  test(`pre-execution blocks ${label} when the host has no runnable command`, async (t) => {
    const base = setup(t);
    const result = await handlePlanSlice(plan([task("T02", verify)]), base, internalPlanningInvocation());
    assert.ok(!("error" in result), "error" in result ? result.error : undefined);
    const saved = getSliceTasks(slice.milestoneId, slice.sliceId);
    assert.equal(saved[0]?.verify, verify);

    const checks = checkVerificationCommands(saved);
    const gate = await runVerificationGate({
      projectFolder: approvedProject(base),
      cwd: base,
      taskPlanVerify: verify,
      taskEvidence: [{ command: "npm test", exitCode: 0, verdict: "pass", durationMs: 1 }],
    });
    assert.equal(gate.discoverySource, "none");
    const verdict = decideVerificationVerdict(gate);
    assert.equal(verdict.reason, "no-host-checks");
    assert.equal(verdict.retryable, false);
    assert.equal(checks.length, 1);
    assert.equal(checks[0]?.blocking, true);
    assert.match(checks[0]?.message ?? "", /Set Verify to: sh \.\/verify-T02\.sh/);
  });
}

test("refusals in one slice name distinct shell-safe script paths", async (t) => {
  const base = setup(t);
  const getScript = (message: string) =>
    message.match(/Set Verify to: sh (\.\/verify-[A-Za-z0-9_-]+\.sh)/)?.[1];
  const mixedVerify = "Run:\nnpm test 2>&1 | tail -5";
  const saved = await handlePlanSlice(
    plan([task("T01", mixedVerify), task("T02", mixedVerify)]), base, internalPlanningInvocation(),
  );
  assert.ok(!("error" in saved));
  const checks = checkVerificationCommands(getSliceTasks(slice.milestoneId, slice.sliceId));
  assert.deepEqual(checks.map(({ message }) => getScript(message)), ["./verify-T01.sh", "./verify-T02.sh"]);

  for (const [taskId, path] of [
    ["T01", "./verify-T01.sh"],
    ["T02", "./verify-T02.sh"],
    ["T02;", "./verify-_5400300032003b00.sh"],
  ]) {
    const result = await handlePlanSlice(plan([task(taskId, unsafeVerify)]), base, internalPlanningInvocation());
    assert.ok("error" in result);
    assert.equal(getScript(result.error), path);
    assert.ok(result.error.includes(`Name ${path} in the task description and expectedOutput so the task creates it.`));
  }
});

test("the issue command runs when moved to the script named in the refusal", async (t) => {
  const base = setup(t);
  const rejected = await handlePlanSlice(plan([task("T02", unsafeVerify)]), base, internalPlanningInvocation());
  assert.ok("error" in rejected);
  const replacement = rejected.error.match(/Verify to: (sh \.\/verify-T02\.sh)/)?.[1];
  assert.ok(replacement);

  execFileSync("git", ["init", "-q"], { cwd: base });
  writeFileSync(join(base, "package.json"), JSON.stringify({ scripts: { test: "node --version", lint: "node --version" } }));
  writeFileSync(join(base, "verify-T02.sh"), `#!/bin/sh\n${unsafeVerify}\n`);
  const saved = await handlePlanSlice(plan([task("T02", replacement)]), base, internalPlanningInvocation());
  assert.ok(!("error" in saved), "error" in saved ? saved.error : undefined);
  assert.deepEqual(checkVerificationCommands(getSliceTasks(slice.milestoneId, slice.sliceId)), []);
  const gate = await runVerificationGate({ projectFolder: approvedProject(base), cwd: base, taskPlanVerify: replacement });
  assert.equal(gate.discoverySource, "task-plan");
  assert.deepEqual(gate.checks.map(({ command, exitCode }) => ({ command, exitCode })), [
    { command: replacement, exitCode: 0 },
  ]);
});

test("gsd_plan_slice saves a Verify block with two plain commands", async (t) => {
  const base = setup(t);
  const result = await handlePlanSlice(
    plan([task("T02", safeVerify)]), base, internalPlanningInvocation(),
  );
  assert.ok(!("error" in result), "error" in result ? result.error : undefined);
  assert.equal(getSliceTasks(slice.milestoneId, slice.sliceId)[0]?.verify, safeVerify);
});

test("gsd_replan_slice still saves an empty Verify", async (t) => {
  const base = setup(t, ["T01", "T02", "T04"], "T01");
  const result = await handleReplanSlice(
    replan([task("T02", "")]), base, internalPlanningInvocation(),
  );
  assert.ok(!("error" in result), "error" in result ? result.error : undefined);
  assert.equal(getSliceTasks(slice.milestoneId, slice.sliceId).find(({ id }) => id === "T02")?.verify, "");
});
