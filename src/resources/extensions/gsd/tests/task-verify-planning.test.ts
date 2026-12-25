import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from "node:fs";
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
import { internalPlanningInvocation } from "../planning-invocation.ts";
import { handlePlanSlice } from "../tools/plan-slice.ts";
import { handlePlanTask } from "../tools/plan-task.ts";
import { handleReplanSlice } from "../tools/replan-slice.ts";
import { handleReplanTask } from "../tools/replan-task.ts";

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

for (const { name, taskIds, blockerTaskId, write } of writers) {
  test(`${name} rejects issue #3200's Verify command without saving any changes`, async (t) => {
    const base = setup(t, taskIds, blockerTaskId);
    const before = planningState(base);

    const result = await write(base, unsafeVerify);

    assert.ok("error" in result, `${name} accepted the unsafe Verify command`);
    assert.match(result.error, /T02/);
    assert.match(result.error, /shell control syntax/);
    assert.match(result.error, /one plain (?:shell )?command per line/i);
    assert.deepEqual(planningState(base), before);
  });

  test(`${name} saves a quoted operand whose second line starts with a GSD tool name`, async (t) => {
    const base = setup(t, taskIds, blockerTaskId);

    const result = await write(base, quotedToolNameVerify);

    assert.ok(!("error" in result), "error" in result ? result.error : undefined);
    const saved = getSliceTasks(slice.milestoneId, slice.sliceId).find(({ id }) => id === "T02");
    assert.equal(saved?.verify, quotedToolNameVerify);
  });

  test(`${name} rejects a GSD tool name on its own Verify line without saving any changes`, async (t) => {
    const base = setup(t, taskIds, blockerTaskId);
    const before = planningState(base);

    const result = await write(base, "npm test\ngsd_exec second line");

    assert.ok("error" in result, `${name} accepted a GSD tool name as a command`);
    assert.match(result.error, /T02.*GSD tool invocation/);
    assert.doesNotMatch(result.error, /as prose/);
    assert.deepEqual(planningState(base), before);
  });
}

test("gsd_plan_slice rejects an unsafe Verify line even when another line can run", async (t) => {
  const base = setup(t);
  const result = await handlePlanSlice(
    plan([task("T02", `npm test\n${unsafeVerify}`)]), base, internalPlanningInvocation(),
  );
  assert.ok("error" in result, "the runnable first line hid the unsafe second line");
  assert.match(result.error, /T02.*shell control syntax/);
  assert.deepEqual(getSliceTasks(slice.milestoneId, slice.sliceId), []);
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
