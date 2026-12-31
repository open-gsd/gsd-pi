import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { buildForensicsContextInjection } from "../bootstrap/system-context.ts";
import { checkRuntimeHealth } from "../doctor-runtime-checks.ts";
import type { DoctorIssue } from "../doctor-types.ts";
import { clearForensicsMarker, writeForensicsMarker } from "../forensics.ts";
import { gsdRoot } from "../paths.ts";
import { drainLogs } from "../workflow-logger.ts";
import { approvedProject } from "./helpers/approved-project.ts";
import { linkFolder, stateProject } from "./helpers/state-project.ts";

async function fix(base: string) {
  const issues: DoctorIssue[] = [];
  const fixes: string[] = [];
  await checkRuntimeHealth(base, issues, fixes, code => ["activity_log_bloat", "legacy_hook_state_file"].includes(code));
  return { messages: issues.map(issue => issue.message).join("\n"), fixes, issues };
}

test("doctor rechecks the legacy milestone folder before cleanup", async (t) => {
  const { base, root, other } = stateProject(t);
  const stub = join(root, "milestones", "M003");
  mkdirSync(join(stub, "slices"), { recursive: true });
  const issues: DoctorIssue[] = [];
  const fixes: string[] = [];
  await checkRuntimeHealth(base, issues, fixes, code => {
    if (code !== "orphan_milestone_dir") return false;
    renameSync(stub, join(root, "saved"));
    linkFolder(other, stub);
    return true;
  });
  assert.ok(issues.some(issue => issue.message.includes(".gsd/milestones/M003` is a link")), "name the linked milestone");
  assert.ok(existsSync(stub));
  assert.deepEqual(readdirSync(other), []);
});

test("doctor removes one hard-linked hook state name", async (t) => {
  const { base, root, other } = stateProject(t);
  const file = join(root, "hook-state.json");
  writeFileSync(file, "{}");
  linkSync(file, join(other, "copy"));
  const { fixes } = await fix(base);
  assert.ok(!existsSync(file), "remove the old hook name");
  assert.equal(readFileSync(join(other, "copy"), "utf8"), "{}");
  assert.ok(fixes.includes("removed legacy hook-state.json"));
});

test("forensics refuses to write in linked runtime", (t) => {
  const { base, root, other } = stateProject(t);
  gsdRoot(base);
  linkFolder(other, join(root, "runtime"));
  assert.throws(() => writeForensicsMarker(base, "report.md", "review"), /\.gsd\/runtime.*is a link/);
  assert.deepEqual(readdirSync(other), []);
});

test("forensics refuses to write through a linked runtime in approved external state", (t) => {
  const { base, local, other } = stateProject(t);
  const state = join(base, "state");
  mkdirSync(state);
  rmdirSync(local);
  linkFolder(state, local);
  approvedProject(base);
  gsdRoot(base);
  linkFolder(other, join(state, "runtime"));
  assert.throws(() => writeForensicsMarker(base, "report.md", "review"), /\.gsd\/runtime.*is a link/);
  assert.deepEqual(readdirSync(other), []);
});

for (const action of ["clear", "follow-up", "change topic"]) {
  test(`forensics ${action} leaves the marker in linked runtime alone`, (t) => {
    const { base, root, other } = stateProject(t);
    approvedProject(base);
    const file = join(other, "active-forensics.json");
    const marker = JSON.stringify({ createdAt: new Date().toISOString(), promptContent: "review" });
    writeFileSync(file, marker);
    gsdRoot(base);
    linkFolder(other, join(root, "runtime"));
    drainLogs();
    if (action === "clear") clearForensicsMarker(base);
    else assert.equal(buildForensicsContextInjection(base, action === "follow-up" ? "continue" : "new topic"), null);
    assert.ok(existsSync(file), "keep the marker in the linked folder");
    assert.equal(readFileSync(file, "utf8"), marker);
    assert.ok(drainLogs().some(entry => entry.message.includes(".gsd/runtime")), "report the linked runtime folder");
  });
}

for (const linked of [false, true]) {
  const layout = linked ? "linked state" : "local state";
  test(`forensics writes, resumes and clears a marker in ${layout}`, (t) => {
    const { base, root } = stateProject(t, linked);
    writeForensicsMarker(base, "report.md", "review");
    assert.equal(buildForensicsContextInjection(base, "continue"), "review");
    assert.equal(buildForensicsContextInjection(base, "new topic"), null);
    assert.equal(existsSync(join(root, "runtime", "active-forensics.json")), false, "remove the marker");
  });
}

test("forensics can replace or unlink a hard-linked marker but cannot read it", (t) => {
  const { base, root, other } = stateProject(t);
  const file = join(root, "runtime", "active-forensics.json");
  writeForensicsMarker(base, "report.md", "review");
  const copy = join(other, "copy");
  linkSync(file, copy);
  const text = readFileSync(copy, "utf8");
  drainLogs();
  assert.equal(buildForensicsContextInjection(base, "continue"), null);
  assert.ok(drainLogs().some(entry => entry.message.includes("has a second name (hard link)")), "name the hard link on read");
  assert.doesNotThrow(() => writeForensicsMarker(base, "report.md", "replacement"), "replace one marker name");
  linkSync(file, join(other, "second"));
  clearForensicsMarker(base);
  assert.ok(!existsSync(file), "unlink one marker name");
  assert.equal(readFileSync(copy, "utf8"), text);
});
