// gsd-pi — Behavior test: a /gsd parallel command that did nothing, or only a
// part, says so with an error notice, whichever spelling was used.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionCommandContext, RegisteredCommand } from "@gsd/pi-coding-agent";
import { PROJECT_YES_REFUSAL } from "@opengsd/contracts";

import { registerGSDCommand } from "../commands/index.ts";
import { closeDatabase, insertMilestone, insertSlice, openDatabase } from "../gsd-db.ts";
import { resetOrchestrator } from "../parallel-orchestrator.ts";
import { clearGSDPreferencesCache } from "../preferences.ts";
import { readSessionStatus } from "../session-status-io.ts";
import { resetSliceOrchestrator, startSliceParallel, stopSliceParallel } from "../slice-parallel-orchestrator.ts";
import { invalidateStateCache } from "../state.ts";
import { _resetLogs, peekLogs } from "../workflow-logger.ts";
import { worktreePath } from "../worktree-manager.ts";
import { approvedProject, refusedProject } from "./helpers/approved-project.ts";

/** A project with parallel mode on or off and the given planned milestones. */
function makeProject(t: TestContext, enabled: boolean, milestones: string[] = []): string {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "gsd-parallel-outcome-")));
  const originalEnv = process.env;
  const originalCwd = process.cwd();
  t.after(() => {
    process.env = originalEnv;
    process.chdir(originalCwd); // a merge enters the project folder
    resetOrchestrator();
    closeDatabase();
    invalidateStateCache();
    clearGSDPreferencesCache();
    rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  mkdirSync(join(base, ".gsd"));
  approvedProject(base);
  // Stands in for the CLI, so a started worker ends at once without a model.
  writeFileSync(join(base, ".gsd", "worker.mjs"), "process.exit(0);\n");
  process.env = {
    ...originalEnv,
    GSD_HOME: join(base, ".gsd", "home"),
    GSD_HEADLESS: "1",
    GSD_HEADLESS_COMMAND: "test",
    GSD_BIN_PATH: join(base, ".gsd", "worker.mjs"),
  };
  writeFileSync(join(base, ".gsd", "PREFERENCES.md"), `---\nversion: 1\nparallel:\n  enabled: ${enabled}\n  max_workers: 2\n---\n`);
  writeFileSync(join(base, ".gitignore"), ".gsd/\n.gsd-worktrees/\n");
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", ...args], { cwd: base, stdio: "ignore" });
  git("init", "-b", "main");
  git("add", ".gitignore");
  git("commit", "-m", "init");
  resetOrchestrator();
  clearGSDPreferencesCache();
  t.mock.method(process, "cwd", () => base);
  openDatabase(join(base, ".gsd", "gsd.db"));
  for (const id of milestones) {
    insertMilestone({ id, title: `${id}: Fixture`, status: "active" });
    insertSlice({ id: "S01", milestoneId: id, title: "First", status: "pending", risk: "low", depends: [], sequence: 1 });
  }
  invalidateStateCache();
  return base;
}

async function run(cwd: string, command: string) {
  let handler!: RegisteredCommand["handler"];
  const messages: string[] = [];
  const notices: Array<{ message: string; type?: string }> = [];
  const signals: string[] = [];
  registerGSDCommand({
    registerCommand(_name: string, registered: RegisteredCommand) { handler = registered.handler; },
    sendMessage(message: { customType: string; content: string }) {
      assert.equal(message.customType, "gsd-parallel");
      messages.push(message.content);
    },
  } as unknown as ExtensionAPI);
  await handler(command, {
    cwd,
    isIdle: () => true,
    hasPendingMessages: () => false,
    ui: {
      notify(message: string, type?: string) { notices.push({ message, type }); },
      setStatus(key: string) { if (key.startsWith("test:")) signals.push(key); },
    },
  } as unknown as ExtensionCommandContext);
  return { messages, notices, signals };
}

for (const [command, enabled, answer] of [
  ["parallel", false, /^Parallel mode is not enabled\./],
  ["parallel start", false, /^Parallel mode is not enabled\./],
  ["workstreams create", false, /^Parallel mode is not enabled\./],
  ["workstreams start", false, /^Parallel mode is not enabled\./],
  ["parallel merge", true, /^No parallel workers to merge\.$/],
  ["workstreams complete", true, /^No parallel workers to merge\.$/],
  ["parallel nosuch", true, /^Unknown parallel subcommand "nosuch"\. Usage:/],
] as const) {
  test(`${command} says with an error why it did nothing: ${answer.source}`, async (t) => {
    const { messages, notices, signals } = await run(makeProject(t, enabled), command);
    assert.deepEqual(messages, []);
    assert.equal(notices.length, 1, JSON.stringify(notices));
    assert.match(notices[0].message, answer);
    assert.equal(notices[0].type, "error");
    assert.deepEqual(signals, ["test:error"]);
  });
}

test("a parallel start without the yes of the project starts no worker", async (t) => {
  const base = makeProject(t, true, ["M001", "M002"]);
  refusedProject(base);
  const { messages, notices } = await run(base, "parallel start");
  assert.deepEqual(messages, []);
  assert.equal(notices.length, 1, JSON.stringify(notices));
  assert.match(notices[0].message, /this project has no yes for its commands/);
  assert.equal(existsSync(join(base, ".gsd", "parallel")), false);
});

test("a start without an eligible milestone shows the report and an error", async (t) => {
  const { messages, notices, signals } = await run(makeProject(t, true), "parallel start");
  assert.equal(messages.length, 1);
  assert.match(messages[0], /^# Parallel Eligibility Report/);
  assert.deepEqual(notices, [{ message: "No milestones are eligible for parallel execution.", type: "error" }]);
  assert.deepEqual(signals, ["test:error"]);
});

test("a start stopped by the check before it shows the report and an error", async (t) => {
  const base = makeProject(t, true, ["M001"]);
  // A plan of a slice that the database does not have.
  mkdirSync(join(base, ".gsd", "phases", "01-fixture"), { recursive: true });
  writeFileSync(join(base, ".gsd", "phases", "01-fixture", "01-04-PLAN.md"), "# Plan S04\n");
  const { messages, notices, signals } = await run(base, "parallel start");
  assert.equal(messages.length, 1);
  assert.match(messages[0], /^# Parallel Eligibility Report/);
  assert.equal(notices.length, 1, JSON.stringify(notices));
  assert.match(notices[0].message, /^Parallel orchestration aborted before spawn — /);
  assert.equal(notices[0].type, "error");
  assert.deepEqual(signals, ["test:error"]);
});

test("a start names the milestone that failed beside a worker that ran", async (t) => {
  const base = makeProject(t, true, ["M001", "M002"]);
  // A folder that is no worktree is kept, so no worker may start in it.
  mkdirSync(worktreePath(base, "M002"), { recursive: true });
  writeFileSync(join(worktreePath(base, "M002"), "keep.txt"), "own work\n");
  const { messages, notices, signals } = await run(base, "workstreams create");
  assert.equal(messages.length, 1);
  assert.match(messages[0], /Workers: M001\nErrors: M002: /);
  assert.equal(notices.length, 1, JSON.stringify(notices));
  assert.match(notices[0].message, /^Parallel workers failed to start: M002: /);
  assert.equal(notices[0].type, "error");
  assert.deepEqual(signals, ["test:error"]);
});

test("a start whose workers all ran gives no error", async (t) => {
  const { messages, notices, signals } = await run(makeProject(t, true, ["M001"]), "parallel start");
  assert.match(messages[0], /Workers: M001$/m);
  assert.deepEqual(notices, []);
  assert.deepEqual(signals, ["test:complete"]);
});

test("a failed merge shows its results and an error", async (t) => {
  const { messages, notices, signals } = await run(makeProject(t, true), "parallel merge M009");
  assert.equal(messages.length, 1);
  assert.match(messages[0], /^# Merge Results\n\n- \*\*M009\*\* — failed: /);
  assert.equal(notices.length, 1, JSON.stringify(notices));
  assert.match(notices[0].message, /^Parallel merge failed: M009: /);
  assert.equal(notices[0].type, "error");
  assert.deepEqual(signals, ["test:error"]);
});

test("a merge without a completed milestone is an error", async (t) => {
  const base = makeProject(t, true, ["M001"]);
  writeFileSync(join(base, ".gsd", "orchestrator.json"), JSON.stringify({
    active: true,
    workers: [{ milestoneId: "M001", title: "M001", pid: process.pid, worktreePath: base, startedAt: 1, state: "running", cost: 0 }],
    totalCost: 0,
    startedAt: 1,
    configSnapshot: { max_workers: 2 },
  }));
  const { messages, notices, signals } = await run(base, "parallel merge");
  assert.deepEqual(messages, []);
  assert.deepEqual(notices, [{ message: "No completed milestones to merge.", type: "error" }]);
  assert.deepEqual(signals, ["test:error"]);
});

for (const command of ["status", "stop", "pause", "resume"]) {
  test(`parallel ${command} without a run stays a plain answer`, async (t) => {
    const { messages, notices, signals } = await run(makeProject(t, true), `parallel ${command}`);
    assert.equal(messages.length, 1);
    assert.deepEqual(notices, []);
    assert.deepEqual(signals, ["test:complete"]);
  });
}

test("parallel stop reports a fixed error for an unverified worker", async (t) => {
  const base = makeProject(t, true);
  const pid = 2147483646;
  t.mock.method(process, "kill", () => true);
  writeFileSync(join(base, ".gsd", "orchestrator.json"), JSON.stringify({
    active: true, configSnapshot: { max_workers: 1 },
    workers: [{ milestoneId: "untrusted", state: "running", pid, cost: 0 }],
  }));
  await run(base, "parallel status");
  process.env.GSD_HEADLESS_COMMAND = "test";
  const { messages, notices, signals } = await run(base, "parallel stop");
  assert.deepEqual(messages, []);
  assert.equal(notices[0]?.type, "error");
  assert.match(notices[0].message, /orchestrator\.json.*\.gsd\/parallel/);
  assert.doesNotMatch(notices[0].message, /2147483646|untrusted/);
  assert.deepEqual(signals, ["test:error"]);
});

const REFUSAL = `${PROJECT_YES_REFUSAL} Folder: /srv/shop.`;

/** The worker of M002 goes on working. Every other worker refuses to start, as \`gsd headless auto\` does without a yes. */
function refuseWorkers(base: string): void {
  writeFileSync(join(base, ".gsd", "worker.mjs"), `
    if (process.env.GSD_MILESTONE_LOCK === "M002") setTimeout(() => {}, 20_000);
    else process.stdout.write(${JSON.stringify(`${JSON.stringify({ type: "extension_ui_request", id: "1", method: "notify", message: REFUSAL })}\n`)}, () => process.exit(10));
  `);
  _resetLogs();
}

async function untilState(base: string, id: string): Promise<void> {
  for (let left = 500; readSessionStatus(base, id)?.state !== "error"; left--) {
    assert.ok(left > 0, `${id} did not end`);
    await new Promise((done) => setTimeout(done, 20));
  }
}

test("a worker that refused to start shows its reason", async (t) => {
  const base = makeProject(t, true, ["M001", "M002"]);
  refuseWorkers(base);
  const start = run(base, "parallel start"); // ends with its last worker
  await untilState(base, "M001");
  assert.equal(readSessionStatus(base, "M001")?.reason, REFUSAL);
  const { messages } = await run(base, "parallel status");
  await run(base, "parallel stop");
  await start;
  const [refused, running] = ["M001", "M002"].map((id) => messages[0]!.split("\n").find((line) => line.includes(`**${id}**`))!);
  assert.ok(refused!.includes("error") && refused!.endsWith(REFUSAL), refused);
  assert.match(running!, /running — \$0\.00$/);
  assert.deepEqual(peekLogs().filter(({ message }) => message.includes(REFUSAL)).map(({ message }) => message), [`Worker M001: ${REFUSAL}`]);
});

test("a slice worker that refused to start shows its reason", async (t) => {
  const base = makeProject(t, true, ["M001"]);
  t.after(() => {
    stopSliceParallel();
    resetSliceOrchestrator();
  });
  refuseWorkers(base);
  assert.deepEqual(await startSliceParallel(base, "M001", [{ id: "S01" }]), { started: [], errors: [{ sid: "S01", error: REFUSAL }] });
  assert.equal(readSessionStatus(base, "M001/S01")?.reason, REFUSAL);
  assert.ok(peekLogs().some(({ message }) => message === `Worker S01: ${REFUSAL}`));
});
