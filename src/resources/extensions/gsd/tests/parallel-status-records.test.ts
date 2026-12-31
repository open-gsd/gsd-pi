// gsd-pi — Behavior test: parallel worker status and signal files stay in
// this project's parallel folder. Reading, showing, stopping and merging
// stay as they are when a record id is unusual.

import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync,
  renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { hostname, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { test, type TestContext } from "node:test";

import { processStartIdentity } from "../process-start-identity.ts";
import { withCommandCwd } from "../commands/context.ts";
import { handleParallelCommand } from "../commands/handlers/parallel.ts";
import { checkRuntimeHealth } from "../doctor-runtime-checks.ts";
import { closeDatabase, openDatabase } from "../gsd-db.ts";
import { determineMergeOrder } from "../parallel-merge.ts";
import {
  getOrchestratorState,
  getWorkerStatuses,
  prepareParallelStart,
  resetOrchestrator,
  startParallel,
  stopParallel,
} from "../parallel-orchestrator.ts";
import {
  cleanupStaleSessions,
  consumeSignal,
  readAllSessionStatuses,
  readSessionStatus,
  removeSessionStatus,
  writeSessionStatus,
  type SessionStatus,
} from "../session-status-io.ts";
import { resetSliceOrchestrator, startSliceParallel, stopSliceParallel } from "../slice-parallel-orchestrator.ts";
import { _resetLogs, peekLogs } from "../workflow-logger.ts";
import { approvedProject } from "./helpers/approved-project.ts";

const CAGE_PREFIX = "gsd-parallel-status-";

interface Fixture {
  cage: string;
  base: string;
  beside: string;
}

function status(id: string, extra: Partial<SessionStatus> = {}): SessionStatus {
  return {
    milestoneId: id,
    pid: extra.pid ?? 2147483646,
    state: extra.state ?? "running",
    currentUnit: extra.currentUnit ?? null,
    completedUnits: extra.completedUnits ?? 0,
    cost: extra.cost ?? 0,
    lastHeartbeat: extra.lastHeartbeat ?? 0,
    startedAt: extra.startedAt ?? 1,
    worktreePath: extra.worktreePath ?? "",
  };
}

function liveStatus(id: string, extra: Partial<SessionStatus> = {}): SessionStatus {
  const now = Date.now();
  return status(id, { pid: extra.pid ?? process.pid, lastHeartbeat: extra.lastHeartbeat ?? now, startedAt: extra.startedAt ?? now, state: extra.state ?? "running", ...extra });
}

function makeFixture(t: TestContext): Fixture {
  const cage = realpathSync.native(mkdtempSync(join(tmpdir(), CAGE_PREFIX)));
  const parent = join(cage, "d1", "d2", "d3", "d4", "d5");
  const base = join(parent, "project");
  const beside = join(parent, "beside");
  mkdirSync(join(base, ".gsd"), { recursive: true });
  mkdirSync(beside, { recursive: true });
  t.after(async () => {
    try { await stopParallel(base); } catch { /* already stopped */ }
    stopSliceParallel();
    resetOrchestrator();
    resetSliceOrchestrator();
    closeDatabase();
    const real = realpathSync.native(cage);
    assert.equal(dirname(real), realpathSync.native(tmpdir()));
    assert.ok(basename(real).startsWith(CAGE_PREFIX));
    rmSync(real, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  return { cage, base, beside };
}

function linkFolder(fixture: Fixture, target: string, path: string): void {
  assertInCage(fixture.cage, target);
  assertInCage(fixture.cage, path);
  symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");
}

function assertInCage(cage: string, path: string): void {
  const resolved = resolve(path);
  const rest = relative(cage, resolved);
  assert.ok(rest === "" || (!rest.startsWith("..") && rest !== ""), `${path} stays in the test folder`);
}

function resolvedOrSelf(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

function snapshot(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const out: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const next = join(current, entry.name);
      if (entry.isDirectory()) walk(next);
      else out.push(`${relative(dir, next)}:${readFileSync(next, "utf-8")}`);
    }
  };
  walk(dir);
  return out.sort();
}

function warnings(): string[] {
  return peekLogs().filter((entry) => entry.severity === "warn").map((entry) => entry.message);
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function sleepChild(t: TestContext): ChildProcess {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
  t.after(() => {
    if (child.pid && pidAlive(child.pid)) {
      try { child.kill(); } catch { /* already stopped */ }
    }
  });
  assert.ok(child.pid && child.pid !== process.pid);
  return child;
}

async function parallelCommand(base: string, action: string): Promise<string[]> {
  const messages: string[] = [];
  await withCommandCwd(base, async () => {
    await handleParallelCommand(`parallel ${action}`, {} as never, {
      sendMessage(message: { content: string }) { messages.push(message.content); },
    } as never);
  });
  return messages;
}

function clearSnapshot(base: string): void {
  rmSync(join(base, ".gsd", "orchestrator.json"), { force: true });
}

function initRepo(base: string): void {
  execFileSync("git", ["init", "-b", "main"], { cwd: base, stdio: "ignore" });
  execFileSync("git", ["-c", "user.name=test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-m", "init"], { cwd: base, stdio: "ignore" });
}

function verified(pid: number) {
  return { pid, processStartIdentity: processStartIdentity(pid),
    processScope: process.platform === "linux" ? `${hostname()}:${readlinkSync("/proc/self/ns/pid")}` : hostname() };
}

function writeSnapshot(base: string, workers: unknown[]): void {
  writeFileSync(join(base, ".gsd", "orchestrator.json"), JSON.stringify({
    active: true,
    workers,
    totalCost: 0,
    startedAt: 1,
    configSnapshot: { max_workers: 3, budget_ceiling: 0 },
  }));
}

test("status files stay in the project parallel folder", (t) => {
  const fixture = makeFixture(t);
  const { base, beside } = fixture;
  mkdirSync(beside, { recursive: true });
  writeFileSync(join(beside, "keep.txt"), "keep\n");
  linkFolder(fixture, beside, join(base, ".gsd", "parallel"));

  const writeTarget = resolvedOrSelf(join(base, ".gsd", "parallel", "M002.status.json"));
  assertInCage(fixture.cage, writeTarget);
  const before = snapshot(beside);

  writeSessionStatus(base, liveStatus("M002"));
  writeFileSync(join(beside, "M001.status.json"), JSON.stringify(status("M001")));
  writeFileSync(join(beside, "M001.signal.json"), JSON.stringify({ signal: "stop", sentAt: 1, from: "coordinator" }));

  const removeStatus = resolvedOrSelf(join(base, ".gsd", "parallel", "M001.status.json"));
  const removeSignal = resolvedOrSelf(join(base, ".gsd", "parallel", "M001.signal.json"));
  assertInCage(fixture.cage, removeStatus);
  assertInCage(fixture.cage, removeSignal);

  const seeded = snapshot(beside);
  assert.equal(readSessionStatus(base, "M001")?.milestoneId, "M001");
  openDatabase(join(base, ".gsd", "gsd.db"));
  assert.equal(consumeSignal("M001", base), null);
  removeSessionStatus(base, "M001");
  assert.equal(readAllSessionStatuses(base).some((row) => row.milestoneId === "M001"), true);

  assert.equal(existsSync(join(beside, "M002.status.json")), false, "no status file is written beside the project");
  assert.deepEqual(snapshot(beside).filter((row) => !row.startsWith("M001.")), before);
  assert.equal(readFileSync(join(beside, "keep.txt"), "utf-8"), "keep\n");
  assert.equal(existsSync(join(beside, "M001.status.json")), true);
  assert.equal(existsSync(join(beside, "M001.signal.json")), true);
  assert.deepEqual(snapshot(beside), seeded);
});

test("slice status files stay in the project parallel folder", (t) => {
  const fixture = makeFixture(t);
  const parallel = join(fixture.base, ".gsd", "parallel");
  mkdirSync(parallel, { recursive: true });
  writeFileSync(join(fixture.beside, "keep.txt"), "keep\n");
  linkFolder(fixture, fixture.beside, join(parallel, "M001"));
  const target = resolvedOrSelf(join(parallel, "M001", "S01.status.json"));
  assertInCage(fixture.cage, target);
  writeSessionStatus(fixture.base, liveStatus("M001/S01"));
  assert.equal(existsSync(join(fixture.beside, "S01.status.json")), false);
  assert.equal(readFileSync(join(fixture.beside, "keep.txt"), "utf-8"), "keep\n");
});

test("a linked .gsd folder still keeps status files", (t) => {
  const fixture = makeFixture(t);
  const { base, beside } = fixture;
  rmSync(join(base, ".gsd"), { recursive: true, force: true });
  const state = join(beside, "state");
  mkdirSync(state, { recursive: true });
  linkFolder(fixture, state, join(base, ".gsd"));
  approvedProject(base);

  writeSessionStatus(base, liveStatus("M001"));
  const written = resolvedOrSelf(join(base, ".gsd", "parallel", "M001.status.json"));
  assertInCage(fixture.cage, written);
  assert.equal(existsSync(join(state, "parallel", "M001.status.json")), true);
  assert.equal(readSessionStatus(base, "M001")?.milestoneId, "M001");
  removeSessionStatus(base, "M001");
  assert.equal(existsSync(join(state, "parallel", "M001.status.json")), false);
});

test("status files stay when the parallel folder points at another state folder", (t) => {
  const fixture = makeFixture(t);
  const other = join(fixture.base, ".gsd", "elsewhere");
  mkdirSync(other, { recursive: true });
  writeFileSync(join(other, "keep.txt"), "keep\n");
  writeFileSync(join(other, "M001.status.json"), JSON.stringify(status("M001")));
  writeFileSync(join(other, "M001.signal.json"), JSON.stringify({ signal: "stop", sentAt: 1, from: "coordinator" }));
  linkFolder(fixture, other, join(fixture.base, ".gsd", "parallel"));

  const writeTarget = resolvedOrSelf(join(fixture.base, ".gsd", "parallel", "M002.status.json"));
  assertInCage(fixture.cage, writeTarget);
  const before = snapshot(other);

  writeSessionStatus(fixture.base, liveStatus("M002"));
  openDatabase(join(fixture.base, ".gsd", "gsd.db"));
  assert.equal(consumeSignal("M001", fixture.base), null);
  removeSessionStatus(fixture.base, "M001");

  assert.equal(existsSync(join(other, "M002.status.json")), false);
  assert.equal(existsSync(join(other, "M001.status.json")), true);
  assert.equal(existsSync(join(other, "M001.signal.json")), true);
  assert.equal(readFileSync(join(other, "keep.txt"), "utf-8"), "keep\n");
  assert.deepEqual(snapshot(other), before);
});

test("a linked state folder still writes, takes a signal and removes the record", (t) => {
  const fixture = makeFixture(t);
  const { base, beside } = fixture;
  rmSync(join(base, ".gsd"), { recursive: true, force: true });
  const state = join(beside, "state");
  mkdirSync(state, { recursive: true });
  linkFolder(fixture, state, join(base, ".gsd"));
  approvedProject(base);

  openDatabase(join(base, ".gsd", "gsd.db"));
  writeSessionStatus(base, liveStatus("M001"));
  const written = resolvedOrSelf(join(base, ".gsd", "parallel", "M001.status.json"));
  assertInCage(fixture.cage, written);
  assert.equal(existsSync(join(state, "parallel", "M001.status.json")), true);
  writeFileSync(join(state, "parallel", "M001.signal.json"), JSON.stringify({ signal: "stop", sentAt: 1, from: "coordinator" }));
  assert.equal(consumeSignal("M001", base)?.signal, "stop");
  assert.equal(existsSync(join(state, "parallel", "M001.signal.json")), false);
  removeSessionStatus(base, "M001");
  assert.equal(existsSync(join(state, "parallel", "M001.status.json")), false);
});

test("slice worker ids with two parts still write in the existing layout", (t) => {
  const fixture = makeFixture(t);
  writeSessionStatus(fixture.base, liveStatus("M001/S01"));
  const nested = join(fixture.base, ".gsd", "parallel", "M001", "S01.status.json");
  assert.equal(existsSync(nested), true);
  assert.equal(readSessionStatus(fixture.base, "M001/S01")?.milestoneId, "M001/S01");

  for (const id of ["M001-abc123", "15", "S-BASE", "S01-replan", "parallel-research", "_milestone"]) {
    writeSessionStatus(fixture.base, liveStatus(id));
    assert.equal(readSessionStatus(fixture.base, id)?.milestoneId, id, id);
  }
});

test("a numeric id beside other records still shows and stops the later worker", async (t) => {
  const fixture = makeFixture(t);
  const parallel = join(fixture.base, ".gsd", "parallel");
  mkdirSync(parallel, { recursive: true });
  writeFileSync(join(parallel, "A.status.json"), JSON.stringify({ ...liveStatus("A"), milestoneId: 15 }));
  writeFileSync(join(parallel, "Z.status.json"), JSON.stringify(liveStatus("Z")));

  for (const id of [null, { id: "A" }, ["A"]]) {
    writeFileSync(join(parallel, "A.status.json"), JSON.stringify({ ...liveStatus("A"), milestoneId: id }));
    clearSnapshot(fixture.base);
    resetOrchestrator();
    const shown = await parallelCommand(fixture.base, "status");
    assert.equal(shown.some((message) => message.includes("**Z**")), true, String(id));
  }

  writeFileSync(join(parallel, "A.status.json"), JSON.stringify({ ...liveStatus("A"), milestoneId: 15 }));
  writeFileSync(join(parallel, "Z.status.json"), JSON.stringify(liveStatus("Z")));
  clearSnapshot(fixture.base);
  resetOrchestrator();
  const shownStatus = await parallelCommand(fixture.base, "status");
  assert.equal(shownStatus.some((message) => message.includes("**15**")), true, shownStatus.join("\n"));
  assert.equal(shownStatus.some((message) => message.includes("**Z**")), true, shownStatus.join("\n"));
  await parallelCommand(fixture.base, "stop Z");
  assert.equal(existsSync(join(parallel, "Z.status.json")), false);

  writeFileSync(join(parallel, "A.status.json"), JSON.stringify({ ...status("A"), milestoneId: 15 }));
  writeFileSync(join(parallel, "Z.status.json"), JSON.stringify(status("Z")));
  clearSnapshot(fixture.base);
  resetOrchestrator();
  const prepared = await prepareParallelStart(fixture.base, undefined);
  assert.ok(prepared);
  assert.equal(existsSync(join(parallel, "Z.status.json")), false);

  writeFileSync(join(parallel, "A.status.json"), JSON.stringify({ ...status("A"), milestoneId: 15 }));
  writeFileSync(join(parallel, "Z.status.json"), JSON.stringify(status("Z")));
  clearSnapshot(fixture.base);
  resetOrchestrator();
  const issues: Array<{ code: string; unitId: string }> = [];
  await checkRuntimeHealth(fixture.base, issues as never, [], (code) => code === "stale_parallel_session");
  assert.ok(issues.some((issue) => issue.code === "stale_parallel_session" && issue.unitId === "Z"));
  assert.equal(existsSync(join(parallel, "Z.status.json")), false);

  writeSnapshot(fixture.base, [
    { milestoneId: 15, title: "A", pid: process.pid, worktreePath: "", startedAt: 1, state: "running", cost: 0 },
    { milestoneId: "Y", title: "Y", pid: process.pid, worktreePath: "", startedAt: 1, state: "running", cost: 0 },
    { milestoneId: "Z", title: "Z", pid: process.pid, worktreePath: "", startedAt: 1, state: "running", cost: 0 },
  ]);
  writeFileSync(join(parallel, "A.status.json"), JSON.stringify({ ...liveStatus("A"), milestoneId: 15 }));
  writeFileSync(join(parallel, "Y.status.json"), JSON.stringify(liveStatus("Y")));
  writeFileSync(join(parallel, "Z.status.json"), JSON.stringify(liveStatus("Z", { state: "stopped" })));
  resetOrchestrator();
  assert.deepEqual(determineMergeOrder(getWorkerStatuses(fixture.base)), ["Z"]);

  clearSnapshot(fixture.base);
  resetOrchestrator();
  initRepo(fixture.base);
  const started = await startParallel(fixture.base, [{ toString: "legacy" }, "Z"] as unknown as string[], undefined);
  assert.equal(started.started.includes("Z"), true);
  assert.equal(started.errors.length > 0, true);
  const worker = getOrchestratorState()?.workers.get("Z");
  assert.ok(worker && worker.pid > 0);
  await stopParallel(fixture.base);
});

test("a saved worker without an id is still shown and stopped", async (t) => {
  const fixture = makeFixture(t);
  const child = sleepChild(t);
  writeSnapshot(fixture.base, [
    { title: "A", ...verified(child.pid!), worktreePath: "", startedAt: 1, state: "running", cost: 0 },
  ]);
  resetOrchestrator();
  const status = await parallelCommand(fixture.base, "status");
  assert.equal(status.some((message) => message.includes("**undefined**")), true);
  assert.equal(existsSync(join(fixture.base, ".gsd", "orchestrator.json")), true);
  await parallelCommand(fixture.base, "stop");
  assert.equal(pidAlive(child.pid!), false);

  const other = makeFixture(t);
  writeSnapshot(other.base, [
    { title: "A", pid: process.pid, worktreePath: "", startedAt: 1, state: "running", cost: 0 },
    { milestoneId: "Z", title: "Z", pid: process.pid, worktreePath: "", startedAt: 1, state: "running", cost: 0 },
  ]);
  mkdirSync(join(other.base, ".gsd", "parallel"), { recursive: true });
  writeFileSync(join(other.base, ".gsd", "parallel", "Z.status.json"), JSON.stringify(liveStatus("Z")));
  resetOrchestrator();
  const workers = getWorkerStatuses(other.base);
  assert.equal(workers.some((worker) => worker.milestoneId === "Z"), true);
  assert.equal(workers.length, 2);
});

test("stop by name and an old heartbeat cannot verify a status file alone", async (t) => {
  const named = makeFixture(t);
  const namedChild = sleepChild(t);
  mkdirSync(join(named.base, ".gsd", "parallel"), { recursive: true });
  writeFileSync(join(named.base, ".gsd", "parallel", "R.status.json"), JSON.stringify(liveStatus("M002", { pid: namedChild.pid })));
  resetOrchestrator();
  const status = await parallelCommand(named.base, "status");
  assert.equal(status.some((message) => message.includes("**M002**")), true);
  await assert.rejects(parallelCommand(named.base, "stop M002"), /orchestrator\.json/);
  assert.equal(pidAlive(namedChild.pid!), true);
  assert.equal(existsSync(join(named.base, ".gsd", "parallel", "R.status.json")), true);

  const stale = makeFixture(t);
  const staleChild = sleepChild(t);
  mkdirSync(join(stale.base, ".gsd", "parallel"), { recursive: true });
  writeFileSync(join(stale.base, ".gsd", "parallel", "R.status.json"), JSON.stringify(liveStatus("M002", { pid: staleChild.pid, lastHeartbeat: 1 })));
  resetOrchestrator();
  const staleStatus = await parallelCommand(stale.base, "status");
  assert.equal(staleStatus.some((message) => message.includes("**M002**")), true);
  await assert.rejects(parallelCommand(stale.base, "stop"), /orchestrator\.json/);
  assert.equal(pidAlive(staleChild.pid!), true);
});

test("a file in the place of the parallel folder still shows and stops the worker", async (t) => {
  const fixture = makeFixture(t);
  const child = sleepChild(t);
  writeFileSync(join(fixture.base, ".gsd", "parallel"), "not a folder\n");
  writeSnapshot(fixture.base, [
    { milestoneId: "Z", title: "Z", ...verified(child.pid!), worktreePath: "", startedAt: 1, state: "running", cost: 0 },
  ]);
  resetOrchestrator();
  const status = await parallelCommand(fixture.base, "status");
  assert.equal(status.some((message) => message.includes("**Z**")), true);
  await parallelCommand(fixture.base, "stop");
  assert.equal(pidAlive(child.pid!), false);
});

test("a record whose id differs from its file name is still read", (t) => {
  const fixture = makeFixture(t);
  const parallel = join(fixture.base, ".gsd", "parallel");
  mkdirSync(parallel, { recursive: true });
  writeFileSync(join(parallel, "Z.status.json"), JSON.stringify(liveStatus("Z")));
  writeFileSync(join(parallel, "A.status.json"), JSON.stringify(liveStatus("Z")));
  assert.equal(readSessionStatus(fixture.base, "A")?.milestoneId, "Z");
  assert.deepEqual(readAllSessionStatuses(fixture.base).map((row) => row.milestoneId), ["Z", "Z"]);
  assert.equal(readSessionStatus(fixture.base, 15 as never)?.milestoneId, undefined);
  assert.equal(readSessionStatus(fixture.base, null as never), null);
  assert.doesNotThrow(() => removeSessionStatus(fixture.base, { id: "A" } as never));

  writeFileSync(join(parallel, "m001.status.json"), JSON.stringify(liveStatus("M001")));
  if (process.platform === "win32") {
    assert.equal(readSessionStatus(fixture.base, "M001")?.milestoneId, "M001");
  }
});

test("slice workers check the file place before a process is started", async (t) => {
  const fixture = makeFixture(t);
  initRepo(fixture.base);
  const unused = "../../beside";
  const result = await startSliceParallel(fixture.base, "M001", [{ id: unused }, { id: "S01" }], { maxWorkers: 2 });
  assert.equal(result.started.includes(unused), false);
  assert.ok(result.errors.some((error) => error.sid === unused && error.error.includes("M001/../../beside")));
  stopSliceParallel();
  const kept = await startSliceParallel(fixture.base, "M001", [{ id: "S01" }]);
  assert.equal(kept.started.includes("S01"), true);
  stopSliceParallel();
});

test("parallel start checks the file place before a process is started", async (t) => {
  const fixture = makeFixture(t);
  initRepo(fixture.base);
  resetOrchestrator();
  const result = await startParallel(fixture.base, ["../beside", "Z"], undefined);
  assert.equal(result.started.includes("../beside"), false);
  assert.ok(result.errors.some((error) => error.mid === "../beside" && error.error.includes("../beside")));
  assert.equal(result.started.includes("Z"), true);
  const worker = getOrchestratorState()?.workers.get("Z");
  assert.ok(worker && worker.pid > 0);
  const saved = JSON.parse(readFileSync(join(fixture.base, ".gsd", "orchestrator.json"), "utf8")).workers[0];
  const identity = verified(worker.pid);
  assert.ok(identity.processStartIdentity);
  assert.equal(saved.processStartIdentity, identity.processStartIdentity);
  assert.equal(saved.processScope, identity.processScope);
  await stopParallel(fixture.base);
});

test("a linked parallel folder still shows and stops a running worker", async (t) => {
  const fixture = makeFixture(t);
  const child = sleepChild(t);
  mkdirSync(fixture.beside, { recursive: true });
  linkFolder(fixture, fixture.beside, join(fixture.base, ".gsd", "parallel"));
  writeFileSync(join(fixture.beside, "M002.status.json"), JSON.stringify(liveStatus("M002", { pid: child.pid })));
  writeSnapshot(fixture.base, [{ ...liveStatus("M002"), ...verified(child.pid!) }]);
  resetOrchestrator();
  const shown = await parallelCommand(fixture.base, "status");
  assert.equal(shown.some((message) => message.includes("**M002**")), true, shown.join("\n"));
  await parallelCommand(fixture.base, "stop M002");
  assert.equal(pidAlive(child.pid!), false);
  const again = await parallelCommand(fixture.base, "status");
  assert.equal(again.some((message) => message.includes("**M002**")), false, again.join("\n"));
});

async function deadChild(t: TestContext): Promise<number> {
  const child = sleepChild(t);
  child.kill();
  const pid = child.pid!;
  for (let i = 0; i < 50 && pidAlive(pid); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(pidAlive(pid), false);
  return pid;
}

async function restartShowsIdle(t: TestContext, linked: boolean, database: boolean): Promise<void> {
  const fixture = makeFixture(t);
  const child = sleepChild(t);
  const parallel = join(fixture.base, ".gsd", "parallel");
  if (linked) {
    mkdirSync(fixture.beside, { recursive: true });
    linkFolder(fixture, fixture.beside, parallel);
    writeFileSync(join(fixture.beside, "M002.status.json"), JSON.stringify(liveStatus("M002", { pid: child.pid })));
  } else {
    mkdirSync(parallel, { recursive: true });
    writeFileSync(join(parallel, "M002.status.json"), JSON.stringify(liveStatus("M002", { pid: child.pid })));
  }
  if (database) openDatabase(join(fixture.base, ".gsd", "gsd.db"));
  else closeDatabase();
  writeSnapshot(fixture.base, [{ ...liveStatus("M002"), ...verified(child.pid!) }]);
  resetOrchestrator();
  const shown = await parallelCommand(fixture.base, "status");
  assert.equal(shown.some((message) => message.includes("**M002**")), true, shown.join("\n"));
  await parallelCommand(fixture.base, "stop");
  assert.equal(pidAlive(child.pid!), false);
  resetOrchestrator();
  const again = await parallelCommand(fixture.base, "status");
  assert.equal(again.some((message) => message.includes("No parallel orchestration is currently active.")), true, again.join("\n"));
  assert.equal(again.some((message) => message.includes("**M002**")), false, again.join("\n"));
  const record = linked ? join(fixture.beside, "M002.status.json") : join(parallel, "M002.status.json");
  assert.equal(existsSync(record), linked);
}

test("after a restart a stopped worker stays idle in a linked folder", async (t) => {
  await restartShowsIdle(t, true, false);
  await restartShowsIdle(t, true, true);
});

test("after a restart a stopped worker stays idle in an ordinary folder", async (t) => {
  await restartShowsIdle(t, false, false);
  await restartShowsIdle(t, false, true);
});

async function namedStopBesideLive(t: TestContext, linked: boolean, database: boolean, restart: boolean): Promise<void> {
  const fixture = makeFixture(t);
  const child = sleepChild(t);
  const parallel = join(fixture.base, ".gsd", "parallel");
  const folder = linked ? fixture.beside : parallel;
  mkdirSync(parallel, { recursive: true });
  writeSessionStatus(fixture.base, liveStatus("M001", { pid: child.pid, cost: 2 }));
  writeSessionStatus(fixture.base, liveStatus("M002", { pid: process.pid, cost: 1 }));
  if (linked) {
    mkdirSync(fixture.beside, { recursive: true });
    for (const name of ["M001.status.json", "M002.status.json"]) {
      writeFileSync(join(fixture.beside, name), readFileSync(join(parallel, name)));
    }
    rmSync(parallel, { recursive: true, force: true });
    linkFolder(fixture, fixture.beside, parallel);
  }
  if (database) openDatabase(join(fixture.base, ".gsd", "gsd.db"));
  else closeDatabase();
  writeSnapshot(fixture.base, [{ ...liveStatus("M001"), ...verified(child.pid!) }, liveStatus("M002")]);
  resetOrchestrator();
  const first = await parallelCommand(fixture.base, "status");
  assert.equal(first.some((message) => message.includes("**M001**")), true, first.join("\n"));
  assert.equal(first.some((message) => message.includes("**M002**")), true, first.join("\n"));
  await parallelCommand(fixture.base, "stop M001");
  assert.equal(pidAlive(child.pid!), false);
  await parallelCommand(fixture.base, "status");
  const second = await parallelCommand(fixture.base, "status");
  const workers = getWorkerStatuses(fixture.base);
  const stopped = workers.find((worker) => worker.milestoneId === "M001");
  assert.equal(stopped?.state, "stopped", second.join("\n"));
  assert.equal(workers.find((worker) => worker.milestoneId === "M002")?.state, "running", second.join("\n"));
  assert.equal(second.some((message) => message.includes("**M001**") && message.includes("stopped")), true, second.join("\n"));
  assert.deepEqual(determineMergeOrder(workers, "sequential", fixture.base), ["M001"]);
  assert.equal(existsSync(join(folder, "M001.status.json")), linked);
  if (!restart) return;
  resetOrchestrator();
  const after = await parallelCommand(fixture.base, "status");
  const restored = getWorkerStatuses(fixture.base);
  assert.equal(restored.some((worker) => worker.milestoneId === "M001"), false, after.join("\n"));
  assert.equal(restored.find((worker) => worker.milestoneId === "M002")?.state, "running", after.join("\n"));
  assert.deepEqual(determineMergeOrder(restored, "sequential", fixture.base), []);
}

async function endedBesideLive(t: TestContext, linked: boolean, database: boolean): Promise<void> {
  const fixture = makeFixture(t);
  const child = sleepChild(t);
  const parallel = join(fixture.base, ".gsd", "parallel");
  mkdirSync(parallel, { recursive: true });
  writeSessionStatus(fixture.base, liveStatus("M001", { pid: child.pid, cost: 2 }));
  writeSessionStatus(fixture.base, liveStatus("M002", { pid: process.pid, cost: 1 }));
  if (linked) {
    mkdirSync(fixture.beside, { recursive: true });
    for (const name of ["M001.status.json", "M002.status.json"]) {
      writeFileSync(join(fixture.beside, name), readFileSync(join(parallel, name)));
    }
    rmSync(parallel, { recursive: true, force: true });
    linkFolder(fixture, fixture.beside, parallel);
  }
  if (database) openDatabase(join(fixture.base, ".gsd", "gsd.db"));
  else closeDatabase();
  resetOrchestrator();
  await parallelCommand(fixture.base, "status");
  child.kill();
  for (let i = 0; i < 50 && pidAlive(child.pid!); i++) await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(pidAlive(child.pid!), false);
  const shown = await parallelCommand(fixture.base, "status");
  const workers = getWorkerStatuses(fixture.base);
  assert.equal(workers.find((worker) => worker.milestoneId === "M001")?.state, "error", shown.join("\n"));
  assert.equal(workers.find((worker) => worker.milestoneId === "M002")?.state, "running", shown.join("\n"));
  assert.deepEqual(determineMergeOrder(workers, "sequential", fixture.base), []);
}

test("a named stop stays stopped beside a live worker", async (t) => {
  for (const linked of [false, true]) {
    for (const database of [false, true]) {
      await namedStopBesideLive(t, linked, database, false);
      await namedStopBesideLive(t, linked, database, true);
      await endedBesideLive(t, linked, database);
    }
  }
});

async function waitForWorkers(ids: string[]): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const workers = getOrchestratorState()?.workers;
    if (ids.every((id) => (workers?.get(id)?.pid ?? 0) > 0)) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.fail(`workers did not start: ${ids.join(",")}`);
}

async function cleanExitAfterFolderMove(t: TestContext, code: number): Promise<void> {
  const fixture = makeFixture(t);
  initRepo(fixture.base);
  const cli = join(fixture.cage, "inert.mjs");
  const flag = join(fixture.cage, "exit-m001");
  writeFileSync(cli, "import { existsSync } from 'node:fs';\nconst id = process.env.GSD_MILESTONE_LOCK;\nconst flag = process.env.GSD_TEST_EXIT_FLAG;\nsetInterval(() => { if (id === 'M001' && flag && existsSync(flag)) process.exit(Number(process.env.GSD_TEST_EXIT_CODE || '0')); }, 40);\n");
  const previousBin = process.env.GSD_BIN_PATH;
  const previousFlag = process.env.GSD_TEST_EXIT_FLAG;
  const previousCode = process.env.GSD_TEST_EXIT_CODE;
  process.env.GSD_BIN_PATH = cli;
  process.env.GSD_TEST_EXIT_FLAG = flag;
  process.env.GSD_TEST_EXIT_CODE = String(code);
  t.after(() => {
    if (previousBin === undefined) delete process.env.GSD_BIN_PATH; else process.env.GSD_BIN_PATH = previousBin;
    if (previousFlag === undefined) delete process.env.GSD_TEST_EXIT_FLAG; else process.env.GSD_TEST_EXIT_FLAG = previousFlag;
    if (previousCode === undefined) delete process.env.GSD_TEST_EXIT_CODE; else process.env.GSD_TEST_EXIT_CODE = previousCode;
  });
  resetOrchestrator();
  const started = await startParallel(fixture.base, ["M001", "M002"], undefined);
  assert.deepEqual(started.started.slice().sort(), ["M001", "M002"]);
  await waitForWorkers(["M001", "M002"]);
  const parallel = join(fixture.base, ".gsd", "parallel");
  const moved = join(fixture.base, "..", "moved-parallel");
  renameSync(parallel, moved);
  linkFolder(fixture, moved, parallel);
  writeFileSync(flag, "exit\n");
  const child = getOrchestratorState()?.workers.get("M001")?.process;
  for (let i = 0; i < 100 && child && child.exitCode === null; i++) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(child?.exitCode, code);
  await parallelCommand(fixture.base, "status");
  const shown = await parallelCommand(fixture.base, "status");
  const workers = getWorkerStatuses(fixture.base);
  assert.equal(workers.find((worker) => worker.milestoneId === "M001")?.state, "error", shown.join("\n"));
  assert.equal(workers.find((worker) => worker.milestoneId === "M002")?.state, "running", shown.join("\n"));
  assert.deepEqual(determineMergeOrder(workers, "sequential", fixture.base), []);
  await stopParallel(fixture.base);
}

test("a clean exit stays out of merge selection after the folder moves", async (t) => {
  await cleanExitAfterFolderMove(t, 0);
  await cleanExitAfterFolderMove(t, 7);
});

function useInertWorker(t: TestContext, fixture: Fixture) {
  const cli = join(fixture.cage, "inert.mjs");
  writeFileSync(cli, "setInterval(() => {}, 1000);\n");
  const previousBin = process.env.GSD_BIN_PATH;
  process.env.GSD_BIN_PATH = cli;
  t.after(() => {
    if (previousBin === undefined) delete process.env.GSD_BIN_PATH; else process.env.GSD_BIN_PATH = previousBin;
  });
}

test("a worker started again has no requested-stop mark", async (t) => {
  const fixture = makeFixture(t);
  initRepo(fixture.base);
  useInertWorker(t, fixture);
  resetOrchestrator();
  await startParallel(fixture.base, ["M001", "M002"], undefined);
  await waitForWorkers(["M001", "M002"]);
  await stopParallel(fixture.base, "M001");
  assert.equal(getOrchestratorState()?.workers.get("M001")?.stopRequested, true);
  await stopParallel(fixture.base);
  resetOrchestrator();
  await startParallel(fixture.base, ["M001"], undefined);
  await waitForWorkers(["M001"]);
  assert.equal(getOrchestratorState()?.workers.get("M001")?.stopRequested, undefined);
  await stopParallel(fixture.base);
});

test("a record that stays is not reported as cleaned up", async (t) => {
  for (const linked of [true, false]) {
    for (const database of [false, true]) {
      const fixture = makeFixture(t);
      const pid = await deadChild(t);
      const parallel = join(fixture.base, ".gsd", "parallel");
      const record = linked ? join(fixture.beside, "M002.status.json") : join(parallel, "M002.status.json");
      if (linked) {
        mkdirSync(fixture.beside, { recursive: true });
        linkFolder(fixture, fixture.beside, parallel);
      } else {
        mkdirSync(parallel, { recursive: true });
      }
      writeFileSync(record, JSON.stringify(liveStatus("M002", { pid, lastHeartbeat: 1 })));
      if (database) openDatabase(join(fixture.base, ".gsd", "gsd.db"));
      else closeDatabase();
      _resetLogs();
      const removed = cleanupStaleSessions(fixture.base);
      if (linked) {
        assert.equal(removed.includes("M002"), false);
        assert.equal(existsSync(record), true);
        writeFileSync(record, JSON.stringify(liveStatus("M002", { pid, lastHeartbeat: 1 })));
      } else {
        assert.equal(removed.includes("M002"), true);
        assert.equal(existsSync(record), false);
        writeFileSync(record, JSON.stringify(liveStatus("M002", { pid, lastHeartbeat: 1 })));
      }
      const fixes: string[] = [];
      await checkRuntimeHealth(fixture.base, [], fixes, (code) => code === "stale_parallel_session");
      if (linked) {
        assert.equal(fixes.some((line) => line.includes("cleaned up stale parallel session for M002")), false, fixes.join("\n"));
        assert.equal(existsSync(record), true);
        assert.equal(warnings().filter((message) => message.includes("M002")).length, 1);
        const again: string[] = [];
        await checkRuntimeHealth(fixture.base, [], again, (code) => code === "stale_parallel_session");
        assert.equal(again.some((line) => line.includes("cleaned up stale parallel session for M002")), false, again.join("\n"));
        assert.equal(warnings().filter((message) => message.includes("M002")).length, 1);
      } else {
        assert.equal(fixes.some((line) => line.includes("cleaned up stale parallel session for M002")), true, fixes.join("\n"));
        assert.equal(existsSync(record), false);
      }
    }
  }
});

test("a linked last part under an ordinary parent is refused", (t) => {
  const fixture = makeFixture(t);
  const parallel = join(fixture.base, ".gsd", "parallel");
  mkdirSync(parallel, { recursive: true });
  mkdirSync(fixture.beside, { recursive: true });
  writeFileSync(join(fixture.beside, "keep.txt"), "keep\n");
  const leaf = join(parallel, "M002.status.json");
  try {
    linkFolder(fixture, fixture.beside, leaf);
  } catch {
    writeSessionStatus(fixture.base, liveStatus("../beside"));
    assert.equal(existsSync(join(fixture.beside, ".status.json")), false);
    return;
  }
  _resetLogs();
  writeSessionStatus(fixture.base, liveStatus("M002"));
  assert.equal(warnings().some((message) => message.includes("M002")), true);
  assert.equal(readdirSync(parallel).some((name) => name.includes(".tmp.")), false);
  assert.equal(existsSync(join(fixture.beside, "keep.txt")), true);
  assert.equal(readdirSync(fixture.beside).some((name) => name.endsWith(".status.json") || name.includes(".tmp.")), false);
  assert.equal(readFileSync(join(fixture.beside, "keep.txt"), "utf-8"), "keep\n");
});

test("a direct write with an id that cannot become text is refused", (t) => {
  const fixture = makeFixture(t);
  mkdirSync(join(fixture.base, ".gsd", "parallel"), { recursive: true });
  _resetLogs();
  const id = { toString() { throw new Error("no text"); } };
  const record = { ...liveStatus("M002"), milestoneId: id as never };
  assert.doesNotThrow(() => writeSessionStatus(fixture.base, record));
  assert.equal(warnings().filter((message) => message.includes("session")).length, 1);
  writeSessionStatus(fixture.base, record);
  assert.equal(warnings().filter((message) => message.includes("session")).length, 1);
  assert.deepEqual(readdirSync(join(fixture.base, ".gsd", "parallel")), []);
});

test("a refused file place is told once", (t) => {
  const fixture = makeFixture(t);
  mkdirSync(join(fixture.base, ".gsd", "parallel"), { recursive: true });
  _resetLogs();
  writeSessionStatus(fixture.base, liveStatus("../beside"));
  writeSessionStatus(fixture.base, liveStatus("../beside"));
  assert.equal(warnings().filter((message) => message.includes("../beside")).length, 1);
  assert.equal(existsSync(join(fixture.beside, ".status.json")), false);
});

test("a nested folder link is refused before the temporary file is written", (t) => {
  const fixture = makeFixture(t);
  const parallel = join(fixture.base, ".gsd", "parallel");
  const inside = join(parallel, "kept");
  mkdirSync(parallel, { recursive: true });
  mkdirSync(inside, { recursive: true });
  mkdirSync(fixture.beside, { recursive: true });
  writeFileSync(join(fixture.beside, "keep.txt"), "keep\n");
  linkFolder(fixture, fixture.beside, join(parallel, "M"));
  linkFolder(fixture, inside, join(fixture.beside, "Z.status.json"));
  const parent = resolvedOrSelf(join(parallel, "M"));
  assertInCage(fixture.cage, parent);
  writeSessionStatus(fixture.base, liveStatus("M/Z"));
  assert.equal(readdirSync(fixture.beside).some((name) => name.includes(".tmp.")), false);
  assert.equal(existsSync(join(inside, "Z.status.json")), false);
  assert.equal(readFileSync(join(fixture.beside, "keep.txt"), "utf-8"), "keep\n");

  const dangling = makeFixture(t);
  const danglingParallel = join(dangling.base, ".gsd", "parallel");
  mkdirSync(danglingParallel, { recursive: true });
  mkdirSync(dangling.beside, { recursive: true });
  linkFolder(dangling, dangling.beside, join(danglingParallel, "M001"));
  rmSync(dangling.beside, { recursive: true, force: true });
  _resetLogs();
  writeSessionStatus(dangling.base, liveStatus("M001/S01"));
  assert.equal(warnings().some((message) => message.includes("M001/S01")), true);
  assert.equal(existsSync(join(dangling.beside, "S01.status.json")), false);
});

test("a refused folder is told once per project", (t) => {
  const first = makeFixture(t);
  const second = makeFixture(t);
  writeFileSync(join(first.beside, "keep.txt"), "keep\n");
  writeFileSync(join(second.beside, "keep.txt"), "keep\n");
  linkFolder(first, first.beside, join(first.base, ".gsd", "parallel"));
  linkFolder(second, second.beside, join(second.base, ".gsd", "parallel"));
  _resetLogs();
  writeSessionStatus(first.base, liveStatus("M002"));
  writeSessionStatus(first.base, liveStatus("M002"));
  assert.equal(warnings().filter((message) => message.includes("parallel")).length, 1);
  _resetLogs();
  writeSessionStatus(second.base, liveStatus("M002"));
  assert.equal(warnings().filter((message) => message.includes("parallel")).length, 1);
});

test("a dangling parallel folder and a slice folder linked inside the state folder stay unused", (t) => {
  const dangling = makeFixture(t);
  mkdirSync(dangling.beside, { recursive: true });
  linkFolder(dangling, dangling.beside, join(dangling.base, ".gsd", "parallel"));
  rmSync(dangling.beside, { recursive: true, force: true });
  const danglingTarget = resolvedOrSelf(join(dangling.base, ".gsd", "parallel", "M002.status.json"));
  assertInCage(dangling.cage, danglingTarget);
  writeSessionStatus(dangling.base, liveStatus("M002"));
  assert.equal(existsSync(join(dangling.beside, "M002.status.json")), false);

  const nested = makeFixture(t);
  const parallel = join(nested.base, ".gsd", "parallel");
  const inside = join(nested.base, ".gsd", "elsewhere");
  mkdirSync(parallel, { recursive: true });
  mkdirSync(inside, { recursive: true });
  writeFileSync(join(inside, "keep.txt"), "keep\n");
  linkFolder(nested, inside, join(parallel, "M001"));
  const nestedTarget = resolvedOrSelf(join(parallel, "M001", "S01.status.json"));
  assertInCage(nested.cage, nestedTarget);
  writeSessionStatus(nested.base, liveStatus("M001/S01"));
  assert.equal(existsSync(join(inside, "S01.status.json")), false);
  assert.equal(readFileSync(join(inside, "keep.txt"), "utf-8"), "keep\n");
});

const MAIN_STATUS_TABLE = `
number-alive	fresh	ordinary	alone	same	A	A	kept
number-alive	fresh	ordinary	alone	restart	A	A	kept
number-alive	fresh	ordinary	beside	same	A+Z	A+Z	kept
number-alive	fresh	ordinary	beside	restart	A+Z	A+Z	kept
number-alive	fresh	linked	alone	same	A	A	kept
number-alive	fresh	linked	alone	restart	A	A	kept
number-alive	fresh	linked	beside	same	A+Z	A+Z	kept
number-alive	fresh	linked	beside	restart	A+Z	A+Z	kept
number-alive	expired	ordinary	alone	same	idle	idle	gone
number-alive	expired	ordinary	alone	restart	idle	idle	gone
number-alive	expired	ordinary	beside	same	Z	Z	gone
number-alive	expired	ordinary	beside	restart	Z	Z	gone
number-alive	expired	linked	alone	same	idle	idle	gone
number-alive	expired	linked	alone	restart	idle	idle	gone
number-alive	expired	linked	beside	same	Z	Z	gone
number-alive	expired	linked	beside	restart	Z	Z	gone
number-dead	fresh	ordinary	alone	same	idle	idle	gone
number-dead	fresh	ordinary	alone	restart	idle	idle	gone
number-dead	fresh	ordinary	beside	same	Z	Z	gone
number-dead	fresh	ordinary	beside	restart	Z	Z	gone
number-dead	fresh	linked	alone	same	idle	idle	gone
number-dead	fresh	linked	alone	restart	idle	idle	gone
number-dead	fresh	linked	beside	same	Z	Z	gone
number-dead	fresh	linked	beside	restart	Z	Z	gone
number-dead	expired	ordinary	alone	same	idle	idle	gone
number-dead	expired	ordinary	alone	restart	idle	idle	gone
number-dead	expired	ordinary	beside	same	Z	Z	gone
number-dead	expired	ordinary	beside	restart	Z	Z	gone
number-dead	expired	linked	alone	same	idle	idle	gone
number-dead	expired	linked	alone	restart	idle	idle	gone
number-dead	expired	linked	beside	same	Z	Z	gone
number-dead	expired	linked	beside	restart	Z	Z	gone
text-alive	fresh	ordinary	alone	same	A	A	kept
text-alive	fresh	ordinary	alone	restart	A	A	kept
text-alive	fresh	ordinary	beside	same	A+Z	A+Z	kept
text-alive	fresh	ordinary	beside	restart	A+Z	Z	kept
text-alive	fresh	linked	alone	same	A	A	kept
text-alive	fresh	linked	alone	restart	A	A	kept
text-alive	fresh	linked	beside	same	A+Z	A+Z	kept
text-alive	fresh	linked	beside	restart	A+Z	Z	kept
text-alive	expired	ordinary	alone	same	idle	idle	gone
text-alive	expired	ordinary	alone	restart	idle	idle	gone
text-alive	expired	ordinary	beside	same	Z	Z	gone
text-alive	expired	ordinary	beside	restart	Z	Z	gone
text-alive	expired	linked	alone	same	idle	idle	gone
text-alive	expired	linked	alone	restart	idle	idle	gone
text-alive	expired	linked	beside	same	Z	Z	gone
text-alive	expired	linked	beside	restart	Z	Z	gone
text-dead	fresh	ordinary	alone	same	idle	idle	gone
text-dead	fresh	ordinary	alone	restart	idle	idle	gone
text-dead	fresh	ordinary	beside	same	Z	Z	gone
text-dead	fresh	ordinary	beside	restart	Z	Z	gone
text-dead	fresh	linked	alone	same	idle	idle	gone
text-dead	fresh	linked	alone	restart	idle	idle	gone
text-dead	fresh	linked	beside	same	Z	Z	gone
text-dead	fresh	linked	beside	restart	Z	Z	gone
text-dead	expired	ordinary	alone	same	idle	idle	gone
text-dead	expired	ordinary	alone	restart	idle	idle	gone
text-dead	expired	ordinary	beside	same	Z	Z	gone
text-dead	expired	ordinary	beside	restart	Z	Z	gone
text-dead	expired	linked	alone	same	idle	idle	gone
text-dead	expired	linked	alone	restart	idle	idle	gone
text-dead	expired	linked	beside	same	Z	Z	gone
text-dead	expired	linked	beside	restart	Z	Z	gone
missing	fresh	ordinary	alone	same	idle	idle	kept
missing	fresh	ordinary	alone	restart	idle	idle	kept
missing	fresh	ordinary	beside	same	Z	Z	kept
missing	fresh	ordinary	beside	restart	Z	Z	kept
missing	fresh	linked	alone	same	idle	idle	kept
missing	fresh	linked	alone	restart	idle	idle	kept
missing	fresh	linked	beside	same	Z	Z	kept
missing	fresh	linked	beside	restart	Z	Z	kept
missing	expired	ordinary	alone	same	idle	idle	kept
missing	expired	ordinary	alone	restart	idle	idle	kept
missing	expired	ordinary	beside	same	Z	Z	kept
missing	expired	ordinary	beside	restart	Z	Z	kept
missing	expired	linked	alone	same	idle	idle	kept
missing	expired	linked	alone	restart	idle	idle	kept
missing	expired	linked	beside	same	Z	Z	kept
missing	expired	linked	beside	restart	Z	Z	kept
zero	fresh	ordinary	alone	same	A	A	kept
zero	fresh	ordinary	alone	restart	A	A	kept
zero	fresh	ordinary	beside	same	A+Z	A+Z	kept
zero	fresh	ordinary	beside	restart	A+Z	Z	kept
zero	fresh	linked	alone	same	A	A	kept
zero	fresh	linked	alone	restart	A	A	kept
zero	fresh	linked	beside	same	A+Z	A+Z	kept
zero	fresh	linked	beside	restart	A+Z	Z	kept
zero	expired	ordinary	alone	same	idle	idle	gone
zero	expired	ordinary	alone	restart	idle	idle	gone
zero	expired	ordinary	beside	same	Z	Z	gone
zero	expired	ordinary	beside	restart	Z	Z	gone
zero	expired	linked	alone	same	idle	idle	gone
zero	expired	linked	alone	restart	idle	idle	gone
zero	expired	linked	beside	same	Z	Z	gone
zero	expired	linked	beside	restart	Z	Z	gone
`.trim().split("\n");

function shownWorkers(messages: string[]): string {
  const text = messages.join("\n");
  return ["A", "Z"].filter((id) => text.includes(`**${id}**`)).join("+") || "idle";
}

test("status matches main for live and stale records", async (t) => {
  const live = sleepChild(t);
  const deadPid = await deadChild(t);
  const kinds: Array<[string, number | string | undefined]> = [
    ["number-alive", live.pid],
    ["number-dead", deadPid],
    ["text-alive", String(live.pid)],
    ["text-dead", String(deadPid)],
    ["missing", undefined],
    ["zero", 0],
  ];
  const rows: string[] = [];
  for (const [kind, pid] of kinds) {
    for (const beat of ["fresh", "expired"] as const) {
      for (const linked of [false, true]) {
        for (const beside of [false, true]) {
          for (const restart of [false, true]) {
            const cage = realpathSync.native(mkdtempSync(join(tmpdir(), CAGE_PREFIX)));
            const base = join(cage, "project");
            const besideDir = join(cage, "beside");
            mkdirSync(join(base, ".gsd"), { recursive: true });
            mkdirSync(besideDir, { recursive: true });
            const parallel = join(base, ".gsd", "parallel");
            const folder = linked ? besideDir : parallel;
            if (linked) symlinkSync(besideDir, parallel, process.platform === "win32" ? "junction" : "dir");
            else mkdirSync(parallel, { recursive: true });
            const heartbeat = beat === "fresh" ? Date.now() : 1;
            const record = (id: string, workerPid: number | string | undefined, beatAt: number) => {
              const row: Record<string, unknown> = {
                milestoneId: id, state: "running", currentUnit: null, completedUnits: 0,
                cost: id === "A" ? 2 : 1, lastHeartbeat: beatAt, startedAt: Date.now(), worktreePath: "",
              };
              if (workerPid !== undefined) row.pid = workerPid;
              return row;
            };
            writeFileSync(join(folder, "A.status.json"), JSON.stringify(record("A", pid, heartbeat)));
            if (beside) writeFileSync(join(folder, "Z.status.json"), JSON.stringify(record("Z", live.pid, Date.now())));
            resetOrchestrator();
            closeDatabase();
            const first = shownWorkers(await parallelCommand(base, "status"));
            if (restart) resetOrchestrator();
            const second = shownWorkers(await parallelCommand(base, "status"));
            const kept = existsSync(join(folder, "A.status.json")) ? "kept" : "gone";
            rows.push([kind, beat, linked ? "linked" : "ordinary", beside ? "beside" : "alone", restart ? "restart" : "same", first, second, kept].join("\t"));
            resetOrchestrator();
            closeDatabase();
            rmSync(cage, { recursive: true, force: true });
          }
        }
      }
    }
  }
  assert.equal(rows.length, MAIN_STATUS_TABLE.length);
  for (let i = 0; i < MAIN_STATUS_TABLE.length; i++) {
    const expected = MAIN_STATUS_TABLE[i].split("\t");
    const actual = rows[i].split("\t");
    const label = expected.slice(0, 5).join(" ");
    assert.equal(actual[5], expected[5], `${label} first status`);
    assert.equal(actual[6], expected[6], `${label} second status`);
    if (expected[2] === "ordinary") assert.equal(actual[7], expected[7], `${label} file`);
    else assert.equal(actual[7], "kept", `${label} file stays`);
  }
});

test("a legacy signal file is read only from the project parallel folder", (t) => {
  const fixture = makeFixture(t);
  const parallel = join(fixture.base, ".gsd", "parallel");
  mkdirSync(parallel, { recursive: true });
  openDatabase(join(fixture.base, ".gsd", "gsd.db"));
  writeFileSync(join(parallel, "Z.signal.json"), JSON.stringify({ signal: "stop", sentAt: 1, from: "coordinator" }));
  assert.equal(consumeSignal("Z", fixture.base)?.signal, "stop");
  assert.equal(existsSync(join(parallel, "Z.signal.json")), false);
  assert.equal(cleanupStaleSessions(fixture.base).includes("Z"), false);
});

test("a worker that exited normally cannot signal a new owner of its number", async (t) => {
  const { base, cage } = makeFixture(t);
  initRepo(base);
  const cli = join(cage, "exit.mjs");
  writeFileSync(cli, "process.exit(0);\n");
  const previous = process.env.GSD_BIN_PATH;
  process.env.GSD_BIN_PATH = cli;
  t.after(() => {
    if (previous === undefined) delete process.env.GSD_BIN_PATH; else process.env.GSD_BIN_PATH = previous;
  });
  await startParallel(base, ["M001"], undefined);
  const worker = getOrchestratorState()!.workers.get("M001")!;
  assert.ok(worker.process);
  await new Promise(resolve => worker.process!.once("exit", resolve));
  assert.equal(worker.process, null);
  assert.equal(worker.state, "stopped");
  const signals: number[] = [];
  let now = Date.now();
  t.mock.method(Date, "now", () => now += 4000);
  t.mock.method(process, "kill", (pid: number, signal: number) => {
    if (signal !== 0) signals.push(pid);
    return true;
  });
  await stopParallel(base, undefined, () => ({ identity: `sha256:${"b".repeat(64)}` }));
  assert.deepEqual(signals, []);
});

test("parallel start can still stop a live adopted child", async (t) => {
  const { base } = makeFixture(t);
  const child = sleepChild(t);
  writeSnapshot(base, [{ ...liveStatus("M001"), ...verified(child.pid!) }]);
  assert.deepEqual((await startParallel(base, ["M002"], undefined)).started, ["M001"]);
  await stopParallel(base);
  assert.equal(pidAlive(child.pid!), false);
});

test("parallel start skips a saved worker whose PID probe returns EPERM", async (t) => {
  const fixture = makeFixture(t);
  const { base } = fixture;
  initRepo(base);
  useInertWorker(t, fixture);
  const denied = 2147483646;
  writeSnapshot(base, [liveStatus("M001", { pid: denied })]);
  const kill = process.kill;
  t.mock.method(process, "kill", (pid: number, signal: number) => {
    if (pid === denied) throw Object.assign(new Error("permission denied"), { code: "EPERM" });
    return kill(pid, signal);
  });
  assert.deepEqual((await startParallel(base, ["M002"], undefined)).started, ["M002"]);
  assert.ok(getOrchestratorState()?.workers.get("M002")?.process);
});

test("refusing a named stop still saves updates from other workers", async (t) => {
  const { base } = makeFixture(t);
  const child = sleepChild(t);
  const refused = liveStatus("M001", { pid: child.pid });
  writeSnapshot(base, [refused, { ...liveStatus("M002"), ...verified(process.pid) }]);
  getWorkerStatuses(base);
  await assert.rejects(stopParallel(base, "M001"), /orchestrator\.json/);
  writeSessionStatus(base, liveStatus("M002", { cost: 9 }));
  getWorkerStatuses(base);
  const snapshot = () => JSON.parse(readFileSync(join(base, ".gsd", "orchestrator.json"), "utf8")).workers;
  const workers = snapshot();
  const peer = workers.find((w: SessionStatus) => w.milestoneId === "M002");
  assert.equal(peer.cost, 9);
  assert.equal(peer.processStartIdentity, processStartIdentity(process.pid));
  assert.equal(workers.find((w: SessionStatus) => w.milestoneId === "M001").pid, child.pid);
  clearSnapshot(base);
  getWorkerStatuses(base);
  assert.deepEqual(snapshot(), [peer]);
});

for (const phase of ["restore", "refresh"]) {
  test(`a new PID in status drops the saved identity during ${phase}`, async (t) => {
    const { base } = makeFixture(t);
    const child = sleepChild(t);
    writeSnapshot(base, [{ ...liveStatus("M001"), ...verified(process.pid) }]);
    if (phase === "refresh") assert.ok(getWorkerStatuses(base)[0].processStartIdentity);
    writeSessionStatus(base, liveStatus("M001", { pid: child.pid }));
    const [worker] = getWorkerStatuses(base);
    assert.equal(worker.pid, child.pid);
    assert.equal(worker.processStartIdentity, null);
    await assert.rejects(stopParallel(base), /orchestrator\.json/);
    assert.ok(pidAlive(child.pid!));
  });
}

test("a refused status write warns once and leaves the session running", (t) => {
  const fixture = makeFixture(t);
  const dir = join(fixture.base, ".gsd", "parallel");
  const target = join(dir, "other");
  mkdirSync(target, { recursive: true });
  linkFolder(fixture, target, join(dir, "M001.status.json"));
  _resetLogs();
  t.after(_resetLogs);
  for (let i = 0; i < 2; i++) {
    assert.doesNotThrow(() => writeSessionStatus(fixture.base, status("M001")), "keep the session running");
  }
  assert.equal(peekLogs().filter(entry => entry.message.includes(".gsd/parallel/M001.status.json")).length, 1, "warn once for this entry");
  assert.deepEqual(readdirSync(target), []);
});
