/**
 * The JS side of the process list, with a stand-in for the engine. No real
 * process is listed or ended.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const nativeModule = require("../../dist/native.js");
const ps = require("../../dist/ps/index.js");

function useEngine(t, platform, engine) {
  const originalNative = nativeModule.native;
  const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform");
  const originalKill = process.kill;
  const killed = [];
  nativeModule.native = engine;
  Object.defineProperty(process, "platform", { ...originalPlatform, value: platform });
  process.kill = (pid, signal) => {
    killed.push([pid, signal]);
    return true;
  };
  t.after(() => {
    nativeModule.native = originalNative;
    Object.defineProperty(process, "platform", originalPlatform);
    process.kill = originalKill;
  });
  return killed;
}

test("Windows: an engine package without start times lists and ends nothing", (t) => {
  const killed = useEngine(t, "win32", {
    listDescendants: () => assert.fail("the older list must not be used"),
    killTree: () => assert.fail("the older tree kill must not be used"),
  });
  assert.deepEqual(ps.listDescendants(100), []);
  assert.deepEqual(ps.listDescendantProcesses(100), []);
  assert.equal(ps.processStartTime(100), undefined);
  assert.equal(ps.endDescendantProcess({ pid: 200, startTime: "1" }, "SIGKILL"), false);
  assert.equal(ps.killTree(100, 9), 0);
  assert.deepEqual(killed, []);
});

test("Windows: number and start time go to the engine together, never to process.kill", (t) => {
  const calls = [];
  const killed = useEngine(t, "win32", {
    listDescendantProcesses: (...args) => {
      calls.push(["list", ...args]);
      return [{ pid: 200, startTime: "2" }];
    },
    terminateProcess: (...args) => {
      calls.push(["end", ...args]);
      return true;
    },
    processStartTime: () => null,
  });
  const [descendant] = ps.listDescendantProcesses(100, "1");
  assert.equal(ps.endDescendantProcess(descendant, "SIGTERM"), true);
  assert.equal(ps.endDescendantProcess({ pid: 300 }, "SIGKILL"), false, "no start time, no end");
  assert.equal(ps.processStartTime(100), undefined);
  assert.deepEqual(calls, [["list", 100, "1"], ["end", 200, "2"]]);
  assert.deepEqual(killed, []);
});

for (const platform of ["linux", "darwin"]) {
  test(`${platform}: the list and process.kill are used as before`, (t) => {
    const killed = useEngine(t, platform, { listDescendants: () => [200, 300] });
    const descendants = ps.listDescendantProcesses(100);
    assert.deepEqual(descendants, [{ pid: 200 }, { pid: 300 }]);
    assert.deepEqual(ps.listDescendants(100), [200, 300]);
    assert.equal(ps.processStartTime(100), undefined);
    for (const descendant of descendants) ps.endDescendantProcess(descendant, "SIGTERM");
    assert.deepEqual(killed, [[200, "SIGTERM"], [300, "SIGTERM"]]);
  });
}
