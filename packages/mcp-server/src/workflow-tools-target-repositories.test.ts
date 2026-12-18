// Project/App: gsd-pi
// File Purpose: Regression tests for targetRepositories on the MCP planning tools
// (gsd_plan_slice incl. per-task, gsd_plan_task, gsd_replan_task and aliases).
//
// The native tools (bootstrap/db-tools.ts) accept slice- and task-level
// `targetRepositories`, and the plan-slice prompt tells planners to set them in
// a parent workspace. The MCP Zod schemas did not declare the field, so Zod
// stripped it and every slice and task fell back to all declared child
// repositories. These tests drive the registered MCP handlers end to end and
// read the persisted rows back.

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

import { _getAdapter, closeDatabase } from "../../../src/resources/extensions/gsd/mcp-bridge.ts";
import { invalidateAllCaches } from "../../../src/resources/extensions/gsd/cache.ts";
import { registerWorkflowTools } from "./workflow-tools.ts";

const workflowBridgeExtension = import.meta.url.includes("/dist-test/") ? "js" : "ts";
process.env.GSD_WORKFLOW_EXECUTORS_MODULE ??= fileURLToPath(new URL(
  `../../../src/resources/extensions/gsd/tools/workflow-tool-executors.${workflowBridgeExtension}`,
  import.meta.url,
));
process.env.GSD_WORKFLOW_WRITE_GATE_MODULE ??= fileURLToPath(new URL(
  `../../../src/resources/extensions/gsd/bootstrap/write-gate.${workflowBridgeExtension}`,
  import.meta.url,
));

type ToolHandler = (args: Record<string, unknown>, extra?: Record<string, unknown>) => Promise<unknown>;
type RegisteredTool = { name: string; params: Record<string, unknown>; handler: ToolHandler };

function makeMockServer() {
  const tools: RegisteredTool[] = [];
  let callSequence = 0;
  return {
    tools,
    tool(name: string, _description: string, params: Record<string, unknown>, handler: ToolHandler) {
      tools.push({
        name,
        params,
        handler: (args, extra) => handler(args, extra ?? {
          _meta: { "io.opengsd/idempotency-key": `target-repositories-test:${name}:${++callSequence}` },
        }),
      });
    },
  };
}

function getTool(server: ReturnType<typeof makeMockServer>, name: string): RegisteredTool {
  const tool = server.tools.find((t) => t.name === name);
  assert.ok(tool, `${name} should be registered`);
  return tool;
}

function makeParentWorkspace(): string {
  const base = mkdtempSync(join(tmpdir(), "gsd-mcp-target-repos-"));
  mkdirSync(join(base, ".gsd"), { recursive: true });
  mkdirSync(join(base, "frontend"), { recursive: true });
  mkdirSync(join(base, "backend"), { recursive: true });
  writeFileSync(
    join(base, ".gsd", "PREFERENCES.md"),
    [
      "---",
      "workspace:",
      "  mode: parent",
      "  repositories:",
      "    frontend:",
      "      path: frontend",
      "    backend:",
      "      path: backend",
      "---",
    ].join("\n"),
    "utf-8",
  );
  return base;
}

function cleanup(base: string): void {
  try {
    closeDatabase();
  } catch {
    // swallow
  }
  invalidateAllCaches();
  rmSync(base, { recursive: true, force: true });
}

function errorText(result: unknown): string | null {
  const record = result as { isError?: boolean; content?: Array<{ text?: string }> };
  return record?.isError ? String(record.content?.[0]?.text ?? "") : null;
}

/** Run a handler and return its error text (isError result or thrown error), or null on success. */
async function callForError(tool: RegisteredTool, args: Record<string, unknown>): Promise<string | null> {
  try {
    return errorText(await tool.handler(args));
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

function sliceTargets(milestoneId: string, sliceId: string): unknown {
  const row = _getAdapter()!
    .prepare("SELECT target_repositories FROM slices WHERE milestone_id = ? AND id = ?")
    .get(milestoneId, sliceId) as { target_repositories: string } | undefined;
  return row ? JSON.parse(row.target_repositories) : undefined;
}

function taskTargets(milestoneId: string, sliceId: string): Record<string, unknown> {
  const rows = _getAdapter()!
    .prepare("SELECT id, target_repositories FROM tasks WHERE milestone_id = ? AND slice_id = ? ORDER BY id")
    .all(milestoneId, sliceId) as Array<{ id: string; target_repositories: string }>;
  return Object.fromEntries(rows.map((row) => [row.id, JSON.parse(row.target_repositories)]));
}

function task(taskId: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    taskId,
    title: `Task ${taskId}`,
    description: `Do the ${taskId} work.`,
    estimate: "5m",
    files: [],
    verify: "node --test",
    inputs: [],
    expectedOutput: [],
    requiredWorkflowTools: [],
    ...extra,
  };
}

async function planMilestone(server: ReturnType<typeof makeMockServer>, base: string): Promise<void> {
  const result = await getTool(server, "gsd_plan_milestone").handler({
    projectDir: base,
    milestoneId: "M001",
    title: "Target repositories",
    vision: "Assign work to the repositories it touches.",
    slices: [
      {
        sliceId: "S01",
        title: "Repo targeting",
        risk: "low",
        depends: [],
        demo: "Tasks persist the repositories the planner chose.",
        goal: "Persist targetRepositories through MCP.",
        successCriteria: "Rows carry the requested targets.",
        proofLevel: "integration",
        integrationClosure: "MCP and native tools share the handlers.",
        observabilityImpact: "Target rows are readable in gsd.db.",
      },
    ],
  });
  assert.equal(errorText(result), null, `milestone planning failed: ${errorText(result)}`);
}

describe("MCP planning tools: targetRepositories", () => {
  it("declares targetRepositories on the planning tool schemas and aliases", () => {
    const server = makeMockServer();
    registerWorkflowTools(server as any);
    for (const name of ["gsd_plan_slice", "gsd_slice_plan", "gsd_plan_task", "gsd_task_plan", "gsd_replan_task"]) {
      assert.ok(getTool(server, name).params.targetRepositories, `${name} must declare targetRepositories`);
    }
    const tasksSchema = getTool(server, "gsd_plan_slice").params.tasks as any;
    const taskShape = tasksSchema.unwrap().element.shape;
    assert.ok(taskShape.targetRepositories, "gsd_plan_slice tasks[] must declare targetRepositories");
  });

  it("gsd_plan_slice persists slice-wide and per-task targets instead of fanning out to every child", async () => {
    const base = makeParentWorkspace();
    try {
      const server = makeMockServer();
      registerWorkflowTools(server as any);
      await planMilestone(server, base);

      const result = await getTool(server, "gsd_plan_slice").handler({
        projectDir: base,
        milestoneId: "M001",
        sliceId: "S01",
        goal: "Persist targetRepositories through MCP.",
        targetRepositories: ["frontend"],
        tasks: [task("T01"), task("T02", { targetRepositories: ["backend"] })],
      });
      assert.equal(errorText(result), null, `plan_slice failed: ${errorText(result)}`);
      assert.deepEqual(sliceTargets("M001", "S01"), ["frontend"]);
      assert.deepEqual(taskTargets("M001", "S01"), { T01: ["frontend"], T02: ["backend"] });
    } finally {
      cleanup(base);
    }
  });

  it("gsd_plan_slice without targetRepositories keeps the declared-children default", async () => {
    const base = makeParentWorkspace();
    try {
      const server = makeMockServer();
      registerWorkflowTools(server as any);
      await planMilestone(server, base);

      const result = await getTool(server, "gsd_plan_slice").handler({
        projectDir: base,
        milestoneId: "M001",
        sliceId: "S01",
        goal: "Default targets stay unchanged.",
        tasks: [task("T01")],
      });
      assert.equal(errorText(result), null, `plan_slice failed: ${errorText(result)}`);
      assert.deepEqual(sliceTargets("M001", "S01"), ["frontend", "backend"]);
      assert.deepEqual(taskTargets("M001", "S01"), { T01: ["frontend", "backend"] });
    } finally {
      cleanup(base);
    }
  });

  it("gsd_plan_task and gsd_replan_task persist explicit task targets", async () => {
    const base = makeParentWorkspace();
    try {
      const server = makeMockServer();
      registerWorkflowTools(server as any);
      await planMilestone(server, base);
      const sliceResult = await getTool(server, "gsd_plan_slice").handler({
        projectDir: base,
        milestoneId: "M001",
        sliceId: "S01",
        goal: "Slice metadata first, then tasks one by one.",
        targetRepositories: ["frontend"],
      });
      assert.equal(errorText(sliceResult), null, `plan_slice failed: ${errorText(sliceResult)}`);

      const planned = await getTool(server, "gsd_plan_task").handler({
        projectDir: base,
        milestoneId: "M001",
        sliceId: "S01",
        ...task("T01", { targetRepositories: ["backend"] }),
      });
      assert.match((planned as any).content[0].text as string, /Planned task T01/);
      assert.deepEqual(taskTargets("M001", "S01"), { T01: ["backend"] });

      const replanned = await getTool(server, "gsd_replan_task").handler({
        projectDir: base,
        milestoneId: "M001",
        sliceId: "S01",
        ...task("T01", { title: "Replanned T01", targetRepositories: ["frontend", "backend"] }),
      });
      assert.equal(errorText(replanned), null, `replan_task failed: ${errorText(replanned)}`);
      assert.deepEqual(taskTargets("M001", "S01"), { T01: ["frontend", "backend"] });
    } finally {
      cleanup(base);
    }
  });

  it("rejects unknown repository ids instead of defaulting, and rejects an empty list", async () => {
    const base = makeParentWorkspace();
    try {
      const server = makeMockServer();
      registerWorkflowTools(server as any);
      await planMilestone(server, base);
      const sliceTool = getTool(server, "gsd_plan_slice");

      const unknownSlice = await callForError(sliceTool, {
        projectDir: base,
        milestoneId: "M001",
        sliceId: "S01",
        goal: "Unknown slice target.",
        targetRepositories: ["nope"],
        tasks: [task("T01")],
      });
      assert.match(String(unknownSlice), /unknown targetRepositories: nope/);
      const unknownTask = await callForError(sliceTool, {
        projectDir: base,
        milestoneId: "M001",
        sliceId: "S01",
        goal: "Unknown task target.",
        tasks: [task("T01", { targetRepositories: ["nope"] })],
      });
      assert.match(String(unknownTask), /unknown targetRepositories: nope/);
      assert.deepEqual(taskTargets("M001", "S01"), {}, "rejected plans must not persist tasks");

      const empty = await callForError(sliceTool, {
        projectDir: base,
        milestoneId: "M001",
        sliceId: "S01",
        goal: "Empty target list.",
        targetRepositories: [],
      });
      assert.match(String(empty), /targetRepositories must include at least one repository id/);

      const okSlice = await sliceTool.handler({
        projectDir: base,
        milestoneId: "M001",
        sliceId: "S01",
        goal: "Valid slice for the task-level checks.",
        targetRepositories: ["frontend"],
        tasks: [task("T01")],
      });
      assert.equal(errorText(okSlice), null, `plan_slice failed: ${errorText(okSlice)}`);

      const unknownPlanTask = await callForError(getTool(server, "gsd_plan_task"), {
        projectDir: base,
        milestoneId: "M001",
        sliceId: "S01",
        ...task("T02", { targetRepositories: ["nope"] }),
      });
      assert.match(String(unknownPlanTask), /unknown targetRepositories: nope/);

      const unknownReplan = await callForError(getTool(server, "gsd_replan_task"), {
        projectDir: base,
        milestoneId: "M001",
        sliceId: "S01",
        ...task("T01", { targetRepositories: ["nope"] }),
      });
      assert.match(String(unknownReplan), /unknown targetRepositories: nope/);
      assert.deepEqual(taskTargets("M001", "S01"), { T01: ["frontend"] }, "rejected calls must not change stored targets");
    } finally {
      cleanup(base);
    }
  });
});
