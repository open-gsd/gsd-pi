import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { checkRemoteAutoSession, forceStopAutoRemote, stopAutoRemote } from "../auto.ts";
import { readCrashLock, writeLock } from "../crash-recovery.ts";
import { handleDoctor } from "../commands-handlers.ts";
import { withCommandCwd } from "../commands/context.ts";
import { runGSDDoctor } from "../doctor.ts";
import { getAutoWorker, registerAutoWorker } from "../db/auto-workers.ts";
import { _getAdapter, closeDatabase, openDatabase } from "../gsd-db.ts";
import { normalizeRealPath } from "../paths.ts";
import { getWorkerStatuses, resetOrchestrator, startParallel, stopParallel } from "../parallel-orchestrator.ts";
import { handleAutoCommand } from "../commands/handlers/auto.ts";
import { processStartIdentity } from "../process-start-identity.ts";
import { acquireSessionLock, readSessionLockData, releaseSessionLock, updateSessionLock } from "../session-lock.ts";

const pid = 2_147_483_646;
const first = { identity: `sha256:${"a".repeat(64)}`, startedAt: 1000 };
const other = { identity: `sha256:${"b".repeat(64)}`, startedAt: 1500 };
const old = { pid, startedAt: new Date(2000).toISOString(), unitType: "starting", unitId: "bootstrap" };
const processScope = process.platform === "linux" ? `${hostname()}:${readlinkSync("/proc/self/ns/pid")}` : hostname();
const current = { ...old, processStartIdentity: first.identity, processScope };

function project(t: TestContext) {
  const base = mkdtempSync(join(tmpdir(), "gsd-stop-"));
  mkdirSync(join(base, ".gsd"));
  t.after(() => {
    resetOrchestrator();
    closeDatabase();
    rmSync(base, { recursive: true, force: true });
  });
  return { base, path: join(base, ".gsd", "auto.lock") };
}

function remote(t: TestContext, lock: object, absent = false) {
  const { base, path } = project(t);
  writeFileSync(path, JSON.stringify(lock));
  const signals: Array<string | number> = [];
  t.mock.method(process, "kill", (target: number, signal: string | number) => {
    assert.equal(target, pid);
    if (absent) throw Object.assign(new Error("gone"), { code: "ESRCH" });
    if (signal !== 0) signals.push(signal);
    return true;
  });
  return { base, path, signals };
}

test("acquire, update and crash recovery all save the original process identity", (t) => {
  const { base } = project(t);
  const identity = processStartIdentity(process.pid);
  assert.ok(identity);
  assert.ok(acquireSessionLock(base).acquired);
  t.after(() => releaseSessionLock(base));
  assert.equal(readSessionLockData(base)?.processStartIdentity, identity);
  assert.equal(readSessionLockData(base)?.processScope, processScope);
  updateSessionLock(base, "plan-slice", "M001/S01");
  assert.equal(readCrashLock(base)?.processStartIdentity, identity);
  assert.equal(readCrashLock(base)?.processScope, processScope);
  writeLock(base, "execute-task", "M001/S01/T01");
  assert.equal(readSessionLockData(base)?.processStartIdentity, identity);
  assert.equal(readSessionLockData(base)?.processScope, processScope);
});

for (const lock of [old, current]) {
  test(`force stop checks the original ${lock === old ? "legacy" : "stored"} identity again before escalation`, (t) => {
    const { base, signals, path } = remote(t, lock);
    let now = Date.now();
    t.mock.method(Date, "now", () => now += 4000);
    forceStopAutoRemote(base, () => signals.length ? other : first);
    assert.deepEqual(signals, ["SIGTERM"]);
    assert.equal(existsSync(path), false);
  });
}

test("loss of identity during the grace period keeps the lock", (t) => {
  const { base, signals, path } = remote(t, current);
  let now = Date.now();
  t.mock.method(Date, "now", () => now += 4000);
  const result = forceStopAutoRemote(base, () => signals.length ? null : first);
  assert.deepEqual(signals, ["SIGTERM"]);
  assert.match(result.error ?? "", /auto\.lock/);
  assert.ok(existsSync(path));
});

test("a real child survives a wrong identity and stops with its own", { timeout: 10000 }, async (t) => {
  const { base, path } = project(t);
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill(); });
  await once(child, "spawn");
  const childPid = child.pid!;
  const identity = processStartIdentity(childPid);
  assert.ok(identity);
  writeFileSync(path, JSON.stringify({ ...current, pid: childPid }));
  assert.deepEqual(stopAutoRemote(base), { found: false });
  assert.equal(process.kill(childPid, 0), true);
  writeFileSync(path, JSON.stringify({ ...current, pid: childPid, processStartIdentity: identity }));
  const exited = once(child, "exit");
  assert.deepEqual(stopAutoRemote(base), { found: true, pid: childPid });
  await exited;
});

test("a replacement lock written during force stop survives cleanup", (t) => {
  const { base, signals, path } = remote(t, current);
  let now = Date.now();
  t.mock.method(Date, "now", () => now += 4000);
  const next = { ...current, processStartIdentity: other.identity };
  forceStopAutoRemote(base, () => {
    if (!signals.length) return first;
    writeFileSync(path, JSON.stringify(next));
    return other;
  });
  assert.deepEqual(signals, ["SIGTERM"]);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), next);
});

function row(base: string, host: string, fresh = false) {
  openDatabase(join(base, ".gsd", "gsd.db"));
  const id = registerAutoWorker({ projectRootRealpath: normalizeRealPath(base) });
  _getAdapter()!.prepare("UPDATE workers SET pid = :pid, host = :host, last_heartbeat_at = :ts WHERE worker_id = :id")
    .run({ ":pid": pid, ":host": host, ":ts": fresh ? new Date().toISOString() : old.startedAt, ":id": id });
  return id;
}

for (const stop of [stopAutoRemote, forceStopAutoRemote]) {
  test(`${stop.name} retires the expired row for a reused local number`, (t) => {
    const { base, path, signals } = remote(t, current);
    const id = row(base, hostname());
    assert.deepEqual(stop(base, () => other), { found: false });
    assert.deepEqual(signals, []);
    assert.equal(existsSync(path), false);
    assert.equal(getAutoWorker(id)?.status, "stopping");
  });

  test(`${stop.name} accepts the same identity after a hostname change`, (t) => {
    const { base, signals } = remote(t, { ...current, processScope: "renamed-" + processScope });
    row(base, "previous-host");
    let now = Date.now();
    t.mock.method(Date, "now", () => now += 4000);
    const read = t.mock.fn(() => first);
    assert.deepEqual(stop(base, read), { found: true, pid });
    assert.deepEqual(signals, stop === stopAutoRemote ? ["SIGTERM"] : ["SIGTERM", "SIGKILL"]);
    assert.equal(read.mock.callCount(), signals.length);
  });
}

for (const [reason, record, start] of [
  ["unreadable start", current, null],
  ["other host", { ...current, processScope: "foreign" }, other],
  ["bad identity", { ...current, processStartIdentity: "bad\x1b" }, first],
  ["missing time", { pid }, first],
  ["broken time", { ...old, startedAt: "bad\x1b" }, first],
  ["later process", old, { ...first, startedAt: 2100 }],
  ["equal time", old, { ...first, startedAt: 2000 }],
  ["missing process time", old, { identity: first.identity }],
] as const) {
  test(`refuse ${reason} without echoing file data and allow manual recovery`, (t) => {
    const { base, path, signals } = remote(t, record);
    for (const stop of [stopAutoRemote, forceStopAutoRemote]) {
      const msg = stop(base, () => start).error ?? "";
      assert.match(msg, /close.*auto\.lock/i);
      assert.doesNotMatch(msg, /2147483646|bad|foreign|\x1b/);
      assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), record);
    }
    assert.deepEqual(signals, []);
    rmSync(path);
    assert.deepEqual(stopAutoRemote(base), { found: false });
  });
}

test("a process older than a legacy file may stop unless its worker heartbeat expired", (t) => {
  const { base, signals } = remote(t, old);
  assert.equal(stopAutoRemote(base, () => first).found, true);
  row(base, hostname());
  assert.ok(stopAutoRemote(base, () => first).error);
  assert.deepEqual(signals, ["SIGTERM"]);
});

for (const file of [false, true]) {
  test(`dead local row with legacy file = ${file} still reports idle`, async (t) => {
    const { base, path } = project(t);
    const id = row(base, hostname());
    if (file) writeFileSync(path, JSON.stringify(old));
    const messages: string[] = [];
    const ctx = { ui: { notify: (msg: string) => messages.push(msg) } };
    await withCommandCwd(base, () => handleAutoCommand("stop", ctx as never, {} as never));
    assert.deepEqual(messages, ["Auto-mode is not running."]);
    assert.equal(existsSync(path), false);
    assert.equal(getAutoWorker(id)?.status, "stopping");
  });
}

for (const scenario of ["fresh", "expired", "matching file", "absent locally", "fresh absent locally", "unrelated file"]) {
  test(`foreign worker recovery with /gsd doctor --fix (${scenario})`, async (t) => {
    const absent = scenario.endsWith("absent locally");
    const fresh = scenario.startsWith("fresh");
    const { base, path, signals } = remote(t, { ...current, processScope: "foreign" }, absent);
    if (scenario === "unrelated file") writeFileSync(path, JSON.stringify({ ...current, pid: process.pid }));
    else if (scenario !== "matching file") rmSync(path);
    const id = row(base, "previous-host", fresh);
    if (!absent) assert.ok(checkRemoteAutoSession(base).running);
    for (const stop of [stopAutoRemote, forceStopAutoRemote]) {
      assert.match(stop(base, () => other).error ?? "", scenario === "matching file" ? /auto\.lock/ : /\/gsd doctor --fix/);
    }
    await runGSDDoctor(base, { fix: true, automatic: true });
    assert.equal(getAutoWorker(id)?.status, "active");
    await withCommandCwd(base, async () => {
      await handleDoctor("--fix --json", { ui: { notify() {} } } as never, {} as never);
    });
    const keep = fresh || scenario === "matching file";
    assert.equal(getAutoWorker(id)?.status, keep ? "active" : "stopping");
    if (!absent || !keep) assert.equal(checkRemoteAutoSession(base).running, keep);
    if (scenario === "unrelated file") assert.ok(existsSync(path));
    if (scenario === "matching file") {
      rmSync(path);
      assert.match(stopAutoRemote(base).error ?? "", /doctor --fix/);
      await withCommandCwd(base, () => handleDoctor("--fix --json", { ui: { notify() {} } } as never, {} as never));
      assert.deepEqual(stopAutoRemote(base), { found: false });
    }
    assert.deepEqual(signals, []);
  });
}

for (const [name, next, expected] of [
  ["reused", other, []], ["changed", other, ["SIGTERM"]], ["same", first, ["SIGTERM", "SIGKILL"]],
] as const) {
  test(`adopted worker checks its identity before both signals (${name})`, async (t) => {
    const { base, signals } = remote(t, current);
    const path = join(base, ".gsd", "orchestrator.json");
    const worker = { ...current, milestoneId: "M001", state: "running" };
    writeFileSync(path, JSON.stringify({ active: true, workers: [worker], configSnapshot: { max_workers: 1 } }));
    assert.deepEqual((await startParallel(base, ["M002"], undefined)).started, ["M001"]);
    let now = Date.now();
    t.mock.method(Date, "now", () => now += 4000);
    const read = t.mock.fn(() => name === "reused" || signals.length ? next : first);
    await stopParallel(base, undefined, read);
    assert.deepEqual(signals, expected);
    assert.ok(read.mock.callCount() >= expected.length);
  });
}

test("a refused worker leaves its files, allows other stops and can be cleared by hand", async (t) => {
  const { base } = project(t);
  const path = join(base, ".gsd", "orchestrator.json");
  const workers = [{ pid, milestoneId: "bad\x1b", state: "running" },
    { ...current, pid: pid - 1, milestoneId: "M002", state: "running" }];
  writeFileSync(path, JSON.stringify({ active: true, workers, configSnapshot: { max_workers: 2 } }));
  const signals: number[] = [];
  t.mock.method(process, "kill", (target: number, signal: number) => {
    if (signal !== 0) signals.push(target);
    return true;
  });
  getWorkerStatuses(base);
  const saved = readFileSync(path, "utf8");
  let now = Date.now();
  t.mock.method(Date, "now", () => now += 4000);
  await assert.rejects(stopParallel(base, undefined, () => first), (err: Error) => {
    assert.match(err.message, /orchestrator\.json.*\.gsd\/parallel/);
    assert.doesNotMatch(err.message, /bad|\x1b|2147483646/);
    return true;
  });
  assert.deepEqual(signals, [pid - 1, pid - 1]);
  assert.equal(readFileSync(path, "utf8"), saved);
  rmSync(path);
  await stopParallel(base);
  assert.equal(existsSync(path), false);
});

test("equal Linux start ticks cannot identify a process in a different PID namespace", { skip: process.platform !== "linux" }, (t) => {
  const { base, path, signals } = remote(t, { ...current, processScope: `${hostname()}:pid:[0]` });
  assert.ok(stopAutoRemote(base, () => first).error);
  assert.deepEqual(signals, []);
  assert.ok(existsSync(path));
});

test("a real child can stop through an older lock after its start tick", { timeout: 10000 }, async (t) => {
  const { base, path } = project(t);
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill(); });
  await once(child, "spawn");
  await new Promise(resolve => setTimeout(resolve, 100));
  writeFileSync(path, JSON.stringify({ ...old, pid: child.pid, startedAt: new Date().toISOString() }));
  const exited = once(child, "exit");
  assert.equal(stopAutoRemote(base).found, true);
  await exited;
});

for (const hasLock of [false, true]) {
  test(`doctor reports the recorded PID of an expired foreign worker (matching lock: ${hasLock})`, async (t) => {
    const { base, path } = project(t);
    row(base, `other-${hostname()}`);
    if (hasLock) writeFileSync(path, JSON.stringify(old));

    const report = await runGSDDoctor(base);
    const issue = report.issues.find(issue => issue.code === "stale_crash_lock");
    assert.ok(issue);
    assert.ok(issue.message.includes(`PID ${pid}`), issue.message);
    assert.equal(issue.fixable, !hasLock);
  });
}

test("doctor keeps a foreign worker with a milestone lock even if its PID is absent locally", async (t) => {
  const { base } = project(t);
  const id = row(base, "previous-host");
  writeFileSync(join(base, ".gsd", "auto-M001.lock"), JSON.stringify(current));
  await withCommandCwd(base, async () => {
    await handleDoctor("--fix --json", { ui: { notify() {} } } as never, {} as never);
  });
  assert.equal(getAutoWorker(id)?.status, "active");
});

for (const [name, content] of [
  ["milestone", JSON.stringify(current)], ["empty", ""], ["broken", "{bad"], ["missing PID", "{}"],
]) {
  test(`doctor explains how to free a foreign worker (lock: ${name})`, async (t) => {
    const { base, path, signals } = remote(t, current);
    const id = row(base, "previous-host");
    rmSync(path);
    const file = name === "milestone" ? join(base, ".gsd", "auto-M001.lock") : path;
    writeFileSync(file, content);
    for (const stop of [stopAutoRemote, forceStopAutoRemote]) {
      assert.match(stop(base).error ?? "", /\/gsd doctor --fix/);
    }
    const messages: string[] = [];
    const fix = () => withCommandCwd(base, () => handleDoctor("--fix", {
      ui: { notify: (text: string) => messages.push(text) },
    } as never, {} as never));
    await fix();
    assert.equal(getAutoWorker(id)?.status, "active");
    assert.equal(readFileSync(file, "utf8"), content);
    assert.match(messages.join("\n"), /lock.*no .*session.*delete \.gsd\/auto\.lock.*\.gsd\/auto-\*\.lock.*\/gsd doctor --fix/i);
    rmSync(file);
    await fix();
    assert.equal(getAutoWorker(id)?.status, "stopping");
    assert.equal(checkRemoteAutoSession(base).running, false);
    assert.deepEqual(signals, []);
  });
}
