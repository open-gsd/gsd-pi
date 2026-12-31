// gsd-pi — Two checkouts of a project can share one state folder and so one record of parallel work.
// GSD handles the record as one, but uses a folder that it names only in the checkout that has it.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";

import { withCommandCwd } from "../commands/context.ts";
import { handleParallelCommand } from "../commands/handlers/parallel.ts";
import {
  _createMilestoneWorktree, getOrchestratorState, getWorkerStatuses, resetOrchestrator, spawnWorker, startParallel,
} from "../parallel-orchestrator.ts";
import { _clearGsdRootCache } from "../paths.ts";
import type { GSDPreferences } from "../preferences.ts";
import { processScope, processStartIdentity } from "../process-start-identity.ts";
import { ensureGsdSymlink } from "../repo-identity.ts";
import {
  _createSliceWorktreeForTest, getSliceOrchestratorState, isSliceParallelActive, resetSliceOrchestrator, restoreSliceState,
  startSliceParallel, stopSliceParallel,
} from "../slice-parallel-orchestrator.ts";
import { approvedProject } from "./helpers/approved-project.ts";
import { git, makeLinkedState, setEnv } from "./helpers/linked-state.ts";

const preferences = (budget_ceiling?: number) => ({ parallel: { enabled: true, max_workers: 2, budget_ceiling } }) as GSDPreferences;

interface Row { milestoneId: string; title: string; pid: number; processStartIdentity?: string | null; processScope?: string | null; worktreePath: string; startedAt: number; state: string; cost: number }

const row = (milestoneId: string, worktreePath: string, more: Partial<Row> = {}): Row => ({
  milestoneId, title: milestoneId, pid: process.pid, processStartIdentity: processStartIdentity(process.pid), processScope: processScope(),
  worktreePath, startedAt: 1, state: "running", cost: 1, ...more,
});

/** Two checkouts, `first` and `second`, of one remote. Their `.gsd` links lead to one state folder. */
function checkouts(t: TestContext) {
  const { top, project: first } = makeLinkedState(t);
  t.after(resetOrchestrator);
  t.after(resetSliceOrchestrator);
  t.mock.method(process.stderr, "write", () => true);
  // Stands in for GSD: a worker writes down its arguments and its folder, and ends when it may.
  const started = join(top, "started");
  mkdirSync(started);
  writeFileSync(join(top, "worker.mjs"), `import { existsSync, writeFileSync } from "node:fs";
const { GSD_MILESTONE_LOCK: milestone, GSD_SLICE_LOCK: slice } = process.env;
writeFileSync(${JSON.stringify(started)} + "/" + [milestone, slice].filter(Boolean).join("-"), JSON.stringify([process.argv.slice(2), process.cwd()]));
while (slice && !existsSync(${JSON.stringify(join(top, "may-end"))})) await new Promise((resolve) => setTimeout(resolve, 20));
`);
  setEnv(t, { GSD_BIN_PATH: join(top, "worker.mjs"), GSD_PARALLEL_WORKER: undefined });
  const second = join(top, "second");
  mkdirSync(second);
  git(second, "init", "-q", "-b", "main");
  git(second, "config", "user.name", "Test");
  git(second, "config", "user.email", "test@example.com");
  git(second, "commit", "-q", "--allow-empty", "-m", "start");
  for (const folder of [first, second]) {
    git(folder, "remote", "add", "origin", "https://example.com/a/project.git");
    // Both checkouts leave the link out of Git, as GSD does.
    writeFileSync(join(folder, ".git", "info", "exclude"), ".gsd\n.gsd-worktrees\n");
  }
  const state = realpathSync.native(ensureGsdSymlink(first));
  assert.equal(realpathSync.native(ensureGsdSymlink(second)), state);
  mkdirSync(join(state, "parallel"), { recursive: true });
  for (const folder of [first, second]) approvedProject(folder);

  const record = join(state, "orchestrator.json");
  return {
    top, first, second, state, record,
    save(workers: Row[]): string {
      const text = `${JSON.stringify({ active: true, workers, totalCost: 1, startedAt: 1, configSnapshot: { max_workers: 3 } })}\n`;
      writeFileSync(record, text);
      resetOrchestrator();
      return text;
    },
    saveStatus(milestoneId: string, worktreePath: string, more: object = {}): void {
      writeFileSync(join(state, "parallel", `${milestoneId}.status.json`), JSON.stringify({
        milestoneId, pid: process.pid, state: "running", currentUnit: null, completedUnits: 0, cost: 7, lastHeartbeat: Date.now(),
        startedAt: 1, worktreePath, ...more,
      }));
      resetOrchestrator();
    },
    workers: () => Object.fromEntries(readdirSync(started).map((name) => [name, JSON.parse(readFileSync(join(started, name), "utf8"))])),
  };
}

/** The process number of a running process and the start time of an ended one that had the number before. */
async function reusedNumber(t: TestContext) {
  const start = () => spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], { stdio: "ignore" });
  const ended = start();
  const identity = processStartIdentity(ended.pid!);
  assert.ok(identity);
  ended.kill("SIGKILL");
  await once(ended, "exit");
  await new Promise((resolve) => setTimeout(resolve, 50)); // so that the next one starts at another time
  const running = start();
  t.after(() => running.kill("SIGKILL"));
  assert.notEqual(processStartIdentity(running.pid!), identity);
  return { pid: running.pid!, processStartIdentity: identity };
}

describe("a shared record is handled as one", () => {
  const saved = (workers: Row[], more: object = {}) =>
    JSON.stringify({ active: true, workers, totalCost: 1, startedAt: 1, configSnapshot: { max_workers: 3 }, ...more }, null, 2);

  test("a start takes up the running worker of the other checkout, and a later start without one writes its own record", async (t) => {
    const { first, second, record, save } = checkouts(t);
    const worker = row("M001", join(first, ".gsd-worktrees", "M001"));
    const text = save([worker]);
    assert.deepEqual(await startParallel(second, ["M002"], preferences()), { started: ["M001"], errors: [] });
    assert.equal(readFileSync(record, "utf8"), text);
    assert.equal(getWorkerStatuses(second).length, 1);
    assert.equal(readFileSync(record, "utf8"), saved([worker], { configSnapshot: { max_workers: 2 } }));

    save([{ ...worker, state: "stopped" }]);
    assert.deepEqual(await startParallel(second, ["M002"], preferences(0)), { started: [], errors: [{ mid: "M002", error: "Budget ceiling ($0) reached — skipping" }] });
    const { startedAt, ...rest } = JSON.parse(readFileSync(record, "utf8"));
    assert.ok(startedAt > 1);
    assert.deepEqual(rest, { active: false, workers: [], totalCost: 0, configSnapshot: { max_workers: 2, budget_ceiling: 0 } });
  });

  for (const from of ["first", "second"] as const) {
    test(`a start in the ${from} checkout takes up a worker whose process number another process has`, async (t) => {
      const { record, save, ...folders } = checkouts(t);
      const worker = row("M001", join(folders.first, ".gsd-worktrees", "M001"), await reusedNumber(t));
      const text = save([worker]);
      assert.deepEqual(await startParallel(folders[from], ["M002"], preferences()), { started: ["M001"], errors: [] });
      assert.equal(readFileSync(record, "utf8"), text);
      assert.equal(getWorkerStatuses(folders[from]).length, 1);
      assert.equal(readFileSync(record, "utf8"), saved([worker], { configSnapshot: { max_workers: 2 } }));
    });

    test(`a look in the ${from} checkout finds a worker by its recent status file`, async (t) => {
      const { record, saveStatus, ...folders } = checkouts(t);
      const folder = join(folders.first, ".gsd-worktrees", "M001");
      saveStatus("M001", folder);
      assert.deepEqual(getWorkerStatuses(folders[from]).map(({ milestoneId, cost }) => [milestoneId, cost]), [["M001", 7]]);
      const { processStartIdentity: _identity, processScope: _scope, ...worker } = row("M001", folder, { cost: 7 });
      const text = saved([worker], { totalCost: 7, configSnapshot: { max_workers: 2 } });
      assert.equal(readFileSync(record, "utf8"), text);
      resetOrchestrator();
      assert.deepEqual(await startParallel(folders[from], ["M002"], preferences()), { started: ["M001"], errors: [] });
      assert.equal(readFileSync(record, "utf8"), text);
    });
  }
});

describe("the folder of a saved milestone worker", () => {
  /** Workers M001 of the first and M003 of the second checkout, each with its worktree. The second has a worktree M001 too. */
  function worktrees(t: TestContext) {
    const shared = checkouts(t);
    _createMilestoneWorktree(shared.second, "M001");
    return { ...shared, foreign: _createMilestoneWorktree(shared.first, "M001"), own: _createMilestoneWorktree(shared.second, "M003") };
  }

  const inputs: Record<string, (shared: ReturnType<typeof worktrees>) => unknown> = {
    "in the record, at a start": async ({ second, foreign, own, save }) => {
      save([row("M001", foreign), row("M003", own)]);
      assert.deepEqual(await startParallel(second, ["M002"], preferences()), { started: ["M001", "M003"], errors: [] });
    },
    "in a status file beside the record": ({ second, foreign, own, save, saveStatus }) => {
      save([row("M001", join(second, ".gsd-worktrees", "M001")), row("M003", own)]);
      saveStatus("M001", foreign);
      assert.equal(getWorkerStatuses(second).length, 2);
    },
    "in a status file without a record": ({ second, foreign, own, saveStatus }) => {
      saveStatus("M001", foreign);
      saveStatus("M003", own);
      assert.equal(getWorkerStatuses(second).length, 2);
    },
  };
  for (const [title, load] of Object.entries(inputs)) {
    test(`${title}, is used only in its checkout`, async (t) => {
      const shared = worktrees(t);
      const { second, foreign, own, workers } = shared;
      await load(shared);
      const rows = getOrchestratorState()!.workers;
      assert.equal(rows.get("M001")!.worktreePath, foreign, "the row keeps the folder");
      const results = ["M001", "M003"].map((id) => spawnWorker(second, id));
      const children = [...rows.values()].flatMap(({ process: child }) => child ?? []);
      await Promise.all(children.map((child) => once(child, "exit")));
      assert.deepEqual(workers(), { M003: [["--approve-for", second, "headless", "--json", "auto"], own] });
      assert.deepEqual([results, children.length], [[false, true], 1]);
    });
  }

  test("is the worktree of the milestone when the record has none", async (t) => {
    const { second, own, save, workers } = worktrees(t);
    save([row("M003", "")]);
    await startParallel(second, ["M002"], preferences());
    assert.equal(spawnWorker(second, "M003"), true);
    await once(getOrchestratorState()!.workers.get("M003")!.process!, "exit");
    assert.deepEqual(workers(), { M003: [["--approve-for", second, "headless", "--json", "auto"], own] });
  });

  test("in the shared state folder is used only in the checkout whose Git has it", async (t) => {
    const { first, second, state, save, workers } = checkouts(t);
    const folder = join(state, "worktrees", "M001");
    git(first, "worktree", "add", "-q", "-b", "milestone/M001", folder);
    for (const checkout of [second, first]) {
      save([row("M001", folder)]);
      await startParallel(checkout, ["M002"], preferences());
      assert.equal(spawnWorker(checkout, "M001"), checkout === first);
      const child = getOrchestratorState()!.workers.get("M001")!.process;
      if (child) await once(child, "exit");
      assert.deepEqual(Object.values(workers()).map(([, cwd]) => realpathSync.native(cwd)), checkout === first ? [folder] : []);
    }
  });

  test("with a milestone that is no folder name starts nothing", async (t) => {
    const { second, save, workers } = checkouts(t);
    mkdirSync(join(second, "elsewhere"));
    save([row("../elsewhere", "")]);
    await startParallel(second, ["M002"], preferences());
    assert.equal(spawnWorker(second, "../elsewhere"), false);
    assert.deepEqual(workers(), {});
  });

  test("gets one line in the status when it is of another checkout", async (t) => {
    const { second, foreign, own, save } = worktrees(t);
    save([row("M001", foreign), row("M003", own), row("M004", join(second, ".gsd-worktrees", "M004")), row("a/b", "")]);
    const messages: string[] = [];
    await withCommandCwd(second, () => handleParallelCommand("parallel status", {} as never, { sendMessage: ({ content }: { content: string }) => { messages.push(content); } } as never));
    assert.deepEqual(messages, [[
      "# Parallel Workers\n",
      "- **M001** (M001) — running — $1.00",
      `  M001 is saved for another checkout: ${foreign}`,
      "- **M003** (M003) — running — $1.00",
      "- **M004** (M004) — running — $1.00",
      "- **a/b** (a/b) — running — $1.00",
      "\nTotal cost: $4.00",
    ].join("\n")]);
  });
});

describe("the worktree of a saved slice worker", () => {
  const saveSlice = (state: string, basePath: string, worktreePath: string, workerState: string) =>
    writeFileSync(join(state, "slice-orchestrator.json"), JSON.stringify({
      active: true, totalCost: 0, maxWorkers: 1, startedAt: 1, basePath,
      // Without a token the process is not the worker, so a running one has ended.
      workers: [{ milestoneId: "M001", sliceId: "S01", pid: process.pid, worktreePath, startedAt: 1, state: workerState, completedUnits: 0, cost: 0 }],
    }));

  const cleanups: Record<string, [workerState: string, run: (basePath: string) => void]> = {
    "the look for ended workers": ["running", (basePath) => assert.equal(restoreSliceState(basePath), null)],
    "a stop": ["stopped", (basePath) => {
      assert.equal(isSliceParallelActive(basePath), false);
      assert.equal(getSliceOrchestratorState()?.workers.size, 1);
      stopSliceParallel();
    }],
  };
  for (const [title, [workerState, run]] of Object.entries(cleanups)) {
    test(`is removed by ${title} only when the project and the folder are of this checkout`, (t) => {
      const { first, second, state } = checkouts(t);
      const folders = [first, second].map((folder) => _createSliceWorktreeForTest(folder, "M001", "S01"));
      for (const folder of folders) writeFileSync(join(folder, "work.txt"), "own work\n");
      const [foreign, own] = folders as [string, string];
      for (const [basePath, folder] of [[first, foreign], [first, own], [second, foreign]] as const) {
        saveSlice(state, basePath, folder, workerState);
        run(second);
        resetSliceOrchestrator();
        for (const kept of folders) assert.equal(existsSync(join(kept, "work.txt")), true, `${kept} with the record of ${basePath}, ${folder}`);
        assert.equal(existsSync(join(state, "slice-orchestrator.json")), false);
      }
      saveSlice(state, second, own, workerState);
      run(second);
      assert.deepEqual(folders.map((folder) => existsSync(folder)), [true, false]);
    });

    test(`in the shared state folder is removed by ${title} only in the checkout whose Git has it`, (t) => {
      const { first, second, state } = checkouts(t);
      const folder = join(state, "worktrees", "M001-S01");
      git(first, "worktree", "add", "-q", "-b", "slice/M001/S01", folder);
      for (const checkout of [second, first]) {
        saveSlice(state, checkout, folder, workerState);
        run(checkout);
        resetSliceOrchestrator();
        assert.equal(existsSync(folder), checkout === second);
      }
    });
  }

  test("does not decide where the state is saved and removed", async (t) => {
    const { top, first, second, state } = checkouts(t);
    // The other project has a state folder of its own with a record.
    rmSync(join(first, ".gsd"), { recursive: true });
    mkdirSync(join(first, ".gsd"));
    _clearGsdRootCache();
    const other = join(first, ".gsd", "slice-orchestrator.json");
    writeFileSync(other, "{}");
    const record = join(state, "slice-orchestrator.json");

    assert.deepEqual((await startSliceParallel(second, "M001", [{ id: "S01" }])).started, ["S01"]);
    const child = getSliceOrchestratorState()!.workers.get("S01")!.process!;
    t.after(() => child.kill("SIGKILL"));
    getSliceOrchestratorState()!.active = false; // so that the next look reads the record
    saveSlice(state, first, join(first, ".gsd-worktrees", "M001-S01"), "error");
    assert.equal(isSliceParallelActive(second), false);
    assert.equal(existsSync(record), false, "removed here");
    writeFileSync(join(top, "may-end"), "");
    await once(child, "exit");
    const saved = JSON.parse(readFileSync(record, "utf8"));
    assert.deepEqual([saved.basePath, saved.workers[0].state], [first, "stopped"], "saved here, with the project that it named");
    stopSliceParallel();
    assert.equal(existsSync(record), false);
    assert.equal(readFileSync(other, "utf8"), "{}");
  });
});
