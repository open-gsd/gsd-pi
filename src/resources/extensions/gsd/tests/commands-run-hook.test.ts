// gsd-pi — Unit tests for /gsd run-hook unit-ID validation (#2195)
// Copyright (c) 2026 Jeremy McSpadden <jeremy@fluxlabs.net>

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { PROJECT_YES_REFUSAL } from "@opengsd/contracts";

import { commandsTrust, decideProjectTrust } from "../../../shared/project-trust.ts";
import { COMMANDS_ONCE } from "../project-commands-start.ts";
import { projectYesMissingText } from "../project-commands.ts";
import { approvedProject } from "./helpers/approved-project.ts";
import { startBesideOtherProject } from "./helpers/two-projects.ts";
import { handleRunHook, validateRunHookUnitId } from "../commands-handlers.ts";
import { getActiveHook, resetHookState } from "../post-unit-hooks.ts";

const DOCUMENTED_UNIT_TYPES = "execute-task, plan-slice, research-milestone, complete-slice, complete-milestone";

function unknownUnitTypeMessage(unitType: string): string {
  return `Unknown unit type "${unitType}". Expected one of: ${DOCUMENTED_UNIT_TYPES}`;
}

// ─── validateRunHookUnitId ──────────────────────────────────────────────────

describe("validateRunHookUnitId", () => {
  test("milestone-scoped unit types accept classic and unique milestone IDs", () => {
    for (const unitType of ["research-milestone", "complete-milestone"]) {
      assert.equal(validateRunHookUnitId(unitType, "M001"), null, `${unitType} M001`);
      assert.equal(validateRunHookUnitId(unitType, "M001-abc123"), null, `${unitType} M001-abc123`);
    }
  });

  test("slice-scoped unit types accept milestone/slice IDs", () => {
    for (const unitType of ["plan-slice", "complete-slice"]) {
      assert.equal(validateRunHookUnitId(unitType, "M001/S01"), null, `${unitType} M001/S01`);
      assert.equal(validateRunHookUnitId(unitType, "M001-abc123/S01"), null, `${unitType} M001-abc123/S01`);
      assert.equal(validateRunHookUnitId(unitType, "M001/S123"), null, `${unitType} M001/S123 (100+ slices)`);
    }
  });

  test("execute-task accepts milestone/slice/task IDs", () => {
    assert.equal(validateRunHookUnitId("execute-task", "M001/S01/T01"), null);
    assert.equal(validateRunHookUnitId("execute-task", "M001-abc123/S01/T01"), null);
    assert.equal(validateRunHookUnitId("execute-task", "M001/S01/T100"), null);
    // Slice IDs are padStart(2) with no cap: 100+ slices yield S100+ (accepted before #2195).
    assert.equal(validateRunHookUnitId("execute-task", "M001/S123/T01"), null);
  });

  test("rejects an ID whose depth does not match the unit type and names the expected shape", () => {
    const cases: Array<[unitType: string, unitId: string, expected: string]> = [
      ["complete-milestone", "M001/S01", "M001"],
      ["complete-milestone", "M001/S01/T01", "M001"],
      ["research-milestone", "M001/S01", "M001"],
      ["plan-slice", "M001", "M001/S01"],
      ["plan-slice", "M001/S01/T01", "M001/S01"],
      ["complete-slice", "M001", "M001/S01"],
      ["execute-task", "M001", "M001/S01/T01"],
      ["execute-task", "M001/S01", "M001/S01/T01"],
    ];
    for (const [unitType, unitId, expected] of cases) {
      const error = validateRunHookUnitId(unitType, unitId);
      assert.ok(error, `${unitType} ${unitId} should be rejected`);
      assert.equal(error, `Invalid unit ID format: "${unitId}" for ${unitType}. Expected format: ${expected}`);
    }
  });

  test("rejects malformed segments", () => {
    const cases: Array<[unitType: string, unitId: string]> = [
      ["complete-milestone", ""],
      ["complete-milestone", "M1"],
      ["complete-milestone", "m001"],
      ["complete-milestone", "M001-ABC123"],
      ["complete-milestone", "M001-abc12"],
      ["complete-milestone", "M001/"],
      ["plan-slice", "M001/S1"],
      ["plan-slice", "M001/S1234"],
      ["plan-slice", "M001/s01"],
      ["execute-task", "M001/S01/T1"],
      ["execute-task", "M001/S01/T1234"],
      ["execute-task", "M001/S01/T01/extra"],
    ];
    for (const [unitType, unitId] of cases) {
      assert.ok(validateRunHookUnitId(unitType, unitId), `${unitType} "${unitId}" should be rejected`);
    }
  });

  test("rejects unit types the command does not document", () => {
    assert.equal(validateRunHookUnitId("run-uat", "M001/S01"), unknownUnitTypeMessage("run-uat"));
  });

  test("rejects unit types that only exist on Object.prototype", () => {
    for (const unitType of ["toString", "constructor", "hasOwnProperty", "__proto__"]) {
      assert.equal(validateRunHookUnitId(unitType, "M001"), unknownUnitTypeMessage(unitType), unitType);
    }
  });
});

// ─── handleRunHook wiring ───────────────────────────────────────────────────

describe("handleRunHook", () => {
  type Notification = { message: string; level: string };

  // Sentinel thrown from the mock notify when the hook has been triggered. The
  // next statement in handleRunHook is dispatchHookUnit, which starts auto-mode,
  // so aborting here keeps the success path side-effect free.
  const HOOK_TRIGGERED = new Error("hook triggered — stop before dispatch");

  function setupHookProject(t: any): { ctx: any; notifications: Notification[] } {
    const shared = globalThis as Record<symbol, unknown>;
    delete shared[Symbol.for("gsd.projectCommandsRoot")];
    (shared[Symbol.for("gsd.projectTrust")] as Map<string, unknown>).clear();
    const prevCwd = process.cwd();
    const prevHome = process.env.GSD_HOME;
    const project = mkdtempSync(join(tmpdir(), "gsd-run-hook-"));
    const home = mkdtempSync(join(tmpdir(), "gsd-run-hook-home-"));
    t.after(() => {
      resetHookState();
      process.chdir(prevCwd);
      if (prevHome === undefined) delete process.env.GSD_HOME;
      else process.env.GSD_HOME = prevHome;
      rmSync(project, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    });

    mkdirSync(join(project, ".gsd"), { recursive: true });
    writeFileSync(
      join(project, ".gsd", "PREFERENCES.md"),
      [
        "---",
        "version: 1",
        "post_unit_hooks:",
        "  - name: review",
        "    after: [execute-task, plan-slice, complete-milestone]",
        "    prompt: Review {milestoneId}",
        "---",
      ].join("\n"),
      "utf-8",
    );
    process.env.GSD_HOME = home;
    process.chdir(project);

    const notifications: Notification[] = [];
    const ctx = {
      ui: {
        notify(message: string, level: string) {
          notifications.push({ message, level });
          if (message.startsWith("Manually triggering hook:")) throw HOOK_TRIGGERED;
        },
      },
    };
    return { ctx, notifications };
  }

  async function runHook(t: any, args: string): Promise<Notification[]> {
    const { ctx, notifications } = setupHookProject(t);
    await handleRunHook(args, ctx, {} as any);
    return notifications;
  }

  async function assertRejectedBeforeTrigger(t: any, args: string, expectedMessage: string): Promise<void> {
    assert.deepEqual(await runHook(t, args), [{ message: expectedMessage, level: "warning" }]);
    assert.equal(getActiveHook(), null, "no hook may be triggered for a rejected invocation");
  }

  async function assertHookTriggered(t: any, args: string): Promise<void> {
    const [, unitType, unitId] = args.split(" ");
    const { ctx, notifications } = setupHookProject(t);
    approvedProject(process.cwd());
    await assert.rejects(handleRunHook(args, ctx, {} as any), HOOK_TRIGGERED);
    assert.deepEqual(notifications, [
      { message: `Manually triggering hook: review for ${unitType} ${unitId}`, level: "info" },
    ]);
    const active = getActiveHook();
    assert.equal(active?.hookName, "review");
    assert.equal(active?.triggerUnitType, unitType);
    assert.equal(active?.triggerUnitId, unitId);
  }

  for (const flag of [undefined, false]) {
    test(`a noninteractive hook leaves state unchanged with ${flag === false ? "a no" : "no answer"}`, async (t) => {
      const { ctx, notifications } = setupHookProject(t);
      const folder = process.cwd();
      decideProjectTrust({ folder, agentDir: join(process.env.GSD_HOME!, "agent"), flag });
      ctx.newSession = t.mock.fn();
      await handleRunHook("review plan-slice M001/S01", ctx, {} as any).catch(error => {
        if (error !== HOOK_TRIGGERED) throw error;
      });
      assert.equal(getActiveHook(), null, "a refusal leaves the hook inactive");
      assert.equal(ctx.newSession.mock.callCount(), 0);
      assert.deepEqual(notifications, [{ message: projectYesMissingText(folder), level: "error" }]);
    });
  }

  /** Runs a hook of the user in `start`, below a checkout with a project. `app` has a `.gsd` of its own. */
  async function runInCheckout(t: any, start: string, options: { answers?: (repo: string, app: string) => object; flag?: true; initialized?: boolean }) {
    const { ctx, notifications } = setupHookProject(t);
    const home = process.env.GSD_HOME!;
    const repo = realpathSync.native(process.cwd());
    const app = join(repo, "app");
    const preferences = join(repo, ".gsd", "PREFERENCES.md");
    execFileSync("git", ["init", "-q"], { cwd: repo });
    for (const folder of [join(app, ".gsd"), join(app, "src"), join(home, "agent")]) mkdirSync(folder, { recursive: true });
    renameSync(preferences, join(home, "PREFERENCES.md"));
    writeFileSync(preferences, "---\nversion: 1\n---\n");
    if (options.initialized) writeFileSync(join(app, ".gsd", "PREFERENCES.md"), "---\nversion: 1\n---\n");
    writeFileSync(join(home, "agent", "trust.json"), JSON.stringify(options.answers?.(repo, app) ?? {}));
    process.chdir(join(repo, start));
    decideProjectTrust({ folder: process.cwd(), agentDir: join(home, "agent"), flag: options.flag });
    ctx.newSession = t.mock.fn();
    await handleRunHook("review plan-slice M001/S01", ctx, {} as any).catch(error => {
      if (error !== HOOK_TRIGGERED) throw error;
    });
    return { repo, app, notifications, sessions: ctx.newSession.mock.callCount() };
  }

  function assertHookRefused({ notifications, sessions }: { notifications: Notification[]; sessions: number }, folder: string): void {
    assert.equal(getActiveHook(), null, "a refusal leaves the hook inactive");
    assert.equal(sessions, 0);
    assert.deepEqual(notifications.map(({ level }) => level), ["error"]);
    assert.ok(notifications[0]!.message.startsWith(`${PROJECT_YES_REFUSAL} Folder: ${folder}. `), notifications[0]!.message);
  }

  test("a hook in a subfolder follows a saved no for the checkout, also with a yes for the subfolder", async (t) => {
    const result = await runInCheckout(t, "app", { answers: (repo, app) => ({ [repo]: false, [app]: true }) });
    assertHookRefused(result, result.repo);
  });

  test("a hook does not start when the commands belong to another project than the yes for this run", async (t) => {
    const result = await runInCheckout(t, join("app", "src"), { flag: true, initialized: true });
    assertHookRefused(result, result.app);
  });

  test("a hook in a subfolder follows a saved yes for the checkout", async (t) => {
    await runInCheckout(t, "app", { answers: (repo) => ({ [repo]: true }) });
    assert.equal(getActiveHook()?.hookName, "review");
  });

  test("a hook in a worktree of another project does not follow the yes for the project of the start", async (t) => {
    const { ctx, notifications } = setupHookProject(t);
    const base = realpathSync.native(process.cwd());
    const home = process.env.GSD_HOME!;
    renameSync(join(base, ".gsd", "PREFERENCES.md"), join(home, "PREFERENCES.md"));
    const { other, worktree } = startBesideOtherProject(t, base, {}, join(home, "agent"));
    process.chdir(worktree);
    ctx.newSession = t.mock.fn();
    await handleRunHook("review plan-slice M001/S01", ctx, {} as any).catch(error => {
      if (error !== HOOK_TRIGGERED) throw error;
    });
    assertHookRefused({ notifications, sessions: ctx.newSession.mock.callCount() }, other);
  });

  test("the hook asks for the commands and follows a yes for this run", async (t) => {
    const { ctx } = setupHookProject(t);
    const folder = process.cwd();
    writeFileSync(join(folder, "package.json"), JSON.stringify({ scripts: { test: "node test.js" } }));
    decideProjectTrust({ folder, agentDir: join(process.env.GSD_HOME!, "agent") });
    ctx.isLocalInteractiveDesktop = true;
    ctx.ui.select = t.mock.fn(async () => COMMANDS_ONCE);
    await assert.rejects(handleRunHook("review plan-slice M001/S01", ctx, {} as any), HOOK_TRIGGERED);
    assert.equal(ctx.ui.select.mock.callCount(), 1);
    assert.match(ctx.ui.select.mock.calls[0].arguments[0], /The hook sends its prompt to the model\./);
    assert.match(ctx.ui.select.mock.calls[0].arguments[0], /The hook runs them with your rights/);
    assert.equal(commandsTrust(folder)?.trusted, true);
  });

  test("an empty project runs a user hook with the automatic yes and no question", async (t) => {
    const { ctx } = setupHookProject(t);
    const folder = process.cwd();
    const home = process.env.GSD_HOME!;
    renameSync(join(folder, ".gsd", "PREFERENCES.md"), join(home, "PREFERENCES.md"));
    decideProjectTrust({ folder, agentDir: join(home, "agent") });
    ctx.isLocalInteractiveDesktop = true;
    ctx.ui.select = t.mock.fn();
    await assert.rejects(handleRunHook("review plan-slice M001/S01", ctx, {} as any), HOOK_TRIGGERED);
    assert.equal(commandsTrust(folder)?.source, "empty");
    assert.equal(ctx.ui.select.mock.callCount(), 0);
  });

  test("triggers a milestone-scoped hook for a milestone ID", async (t) => {
    await assertHookTriggered(t, "review complete-milestone M001");
  });

  test("triggers a slice-scoped hook for a milestone/slice ID", async (t) => {
    await assertHookTriggered(t, "review plan-slice M001/S01");
  });

  test("rejects a slice ID for a milestone-scoped hook", async (t) => {
    await assertRejectedBeforeTrigger(
      t,
      "review complete-milestone M001/S01",
      'Invalid unit ID format: "M001/S01" for complete-milestone. Expected format: M001',
    );
  });

  test("rejects a milestone ID for a slice-scoped hook", async (t) => {
    await assertRejectedBeforeTrigger(
      t,
      "review plan-slice M001",
      'Invalid unit ID format: "M001" for plan-slice. Expected format: M001/S01',
    );
  });

  test("rejects a slice ID for a task-scoped hook", async (t) => {
    await assertRejectedBeforeTrigger(
      t,
      "review execute-task M001/S01",
      'Invalid unit ID format: "M001/S01" for execute-task. Expected format: M001/S01/T01',
    );
  });

  test("rejects an undocumented unit type before looking at the ID", async (t) => {
    await assertRejectedBeforeTrigger(t, "review run-uat M001/S01", unknownUnitTypeMessage("run-uat"));
  });

  test("rejects a unit type that names an Object.prototype member", async (t) => {
    await assertRejectedBeforeTrigger(t, "review constructor M001", unknownUnitTypeMessage("constructor"));
  });
});
