import assert from "node:assert/strict";
import { existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { pruneActivityLogs, saveActivityLog } from "../activity-log.ts";
import { buildForensicsContextInjection } from "../bootstrap/system-context.ts";
import { handleLogs } from "../commands-logs.ts";
import { GSDNoProjectError, withCommandCwd } from "../commands/context.ts";
import { runGSDDoctor } from "../doctor.ts";
import { checkRuntimeHealth } from "../doctor-runtime-checks.ts";
import type { DoctorIssue } from "../doctor-types.ts";
import { clearForensicsMarker, writeForensicsMarker } from "../forensics.ts";
import { gsdRoot } from "../paths.ts";
import { setUnifiedAuditSuppressedForBasePath } from "../uok/audit-toggle.ts";
import { drainLogs } from "../workflow-logger.ts";
import { approvedProject } from "./helpers/approved-project.ts";
import { linkFolder, stateProject } from "./helpers/state-project.ts";

function logs(dir: string, kind: "activity" | "debug", count: number): string {
  mkdirSync(dir, { recursive: true });
  const name = (n: number) => join(dir, kind === "activity" ? `${n}-execute-task-M001.jsonl` : `${n}.log`);
  for (let n = 1; n <= count; n++) writeFileSync(name(n), "log");
  utimesSync(name(1), 1, 1);
  return name(1);
}

async function clear(base: string) {
  const messages: string[] = [];
  const ctx = { ui: { notify: (message: string) => messages.push(message) } };
  try {
    await withCommandCwd(base, () => handleLogs("clear", ctx as unknown as Parameters<typeof handleLogs>[1]));
  } catch (error) {
    if (!(error instanceof GSDNoProjectError)) throw error;
    return error.message;
  }
  return messages.join("\n");
}

async function fix(base: string) {
  const issues: DoctorIssue[] = [];
  const fixes: string[] = [];
  await checkRuntimeHealth(base, issues, fixes, code => ["activity_log_bloat", "legacy_hook_state_file"].includes(code));
  return { messages: issues.map(issue => issue.message).join("\n"), fixes, issues };
}

function save(base: string) {
  const ctx = { sessionManager: { getEntries: () => [{ text: "entry" }] } };
  return saveActivityLog(ctx as unknown as Parameters<typeof saveActivityLog>[0], base, "execute-task", "M001");
}

for (const kind of ["activity", "debug"] as const) {
  for (const operation of ["logs clear", "doctor --fix"]) {
    test(`${operation} leaves linked ${kind} alone and names it`, async (t) => {
      const { base, root, other } = stateProject(t);
      const old = logs(other, kind, operation === "doctor --fix" && kind === "activity" ? 501 : 6);
      gsdRoot(base);
      linkFolder(other, join(root, kind));
      const message = operation === "logs clear" ? await clear(base)
        : (await runGSDDoctor(base, { fix: true })).issues.map(issue => issue.message).join("\n");
      assert.ok(existsSync(old), "keep the old log in the linked folder");
      assert.ok(message.includes("`.gsd/" + kind + "` is a link"), "name the linked log folder");
    });
  }

  test(`logs clear checks empty ${kind} before deleting other logs`, async (t) => {
    const { base, root, other } = stateProject(t);
    const plain = kind === "debug" ? "activity" : "debug";
    const file = logs(join(root, plain), plain, 6);
    gsdRoot(base);
    linkFolder(other, join(root, kind));
    assert.ok((await clear(base)).includes(`.gsd/${kind}`), "name the empty linked folder");
    assert.ok(existsSync(file), "leave the other logs alone");
  });

  test(`logs clear removes only one hard-linked ${kind} name`, async (t) => {
    const { base, root, other } = stateProject(t);
    const old = logs(join(root, kind), kind, 6);
    linkSync(old, join(other, "copy"));
    const message = await clear(base);
    assert.ok(!existsSync(old), "remove the old log name");
    assert.equal(readFileSync(join(other, "copy"), "utf8"), "log");
    assert.match(message, /Cleared/);
  });
}

test("doctor names a linked activity folder before checking its size", async (t) => {
  const { base, root, other } = stateProject(t);
  gsdRoot(base);
  linkFolder(other, join(root, "activity"));
  const { messages, issues } = await fix(base);
  assert.match(messages, /\.gsd\/activity.*is a link/);
  assert.equal(issues.find(issue => issue.message.includes(".gsd/activity"))?.fixable, false, "leave the linked folder for the user");
});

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

test("activity retention checks an empty folder", (t) => {
  const { root, other } = stateProject(t);
  const dir = join(root, "activity");
  linkFolder(other, dir);
  assert.throws(() => pruneActivityLogs(dir, 0), /\.gsd\/activity.*is a link/);
});

test("activity retention checks the folder even at zero days", (t) => {
  const { root, other } = stateProject(t);
  const old = logs(other, "activity", 2);
  const folder = join(root, "activity");
  linkFolder(other, folder);
  assert.throws(() => pruneActivityLogs(folder, 0), /\.gsd\/activity.*is a link/);
  assert.ok(existsSync(old));
});

test("activity retention removes one hard-linked name", (t) => {
  const { root, other } = stateProject(t);
  const folder = join(root, "activity");
  const old = logs(folder, "activity", 2);
  linkSync(old, join(other, "copy"));
  assert.doesNotThrow(() => pruneActivityLogs(folder, 7), "remove just one activity name");
  assert.ok(!existsSync(old));
  assert.equal(readFileSync(join(other, "copy"), "utf8"), "log");
});

test("activity save names a linked folder", (t) => {
  const { base, root, other } = stateProject(t);
  gsdRoot(base);
  linkFolder(other, join(root, "activity"));
  drainLogs();
  assert.equal(save(base), null, "decline to save through the link");
  assert.deepEqual(readdirSync(other), []);
  assert.ok(drainLogs().some(entry => entry.message.includes(".gsd/activity")), "report the folder");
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
  test(`logs clear and activity save support ${layout}`, async (t) => {
    const { base, root } = stateProject(t, linked);
    setUnifiedAuditSuppressedForBasePath(base, true);
    t.after(() => setUnifiedAuditSuppressedForBasePath(base, false));
    const activity = logs(join(root, "activity"), "activity", 6);
    const debug = logs(join(root, "debug"), "debug", 3);
    assert.match(await clear(base), /Cleared 1 activity log.*and 1 debug log/);
    assert.ok(!existsSync(activity) && !existsSync(debug));
    assert.ok(existsSync(save(base)!));
  });

  test(`doctor prunes activity and removes legacy hook state in ${layout}`, async (t) => {
    const { base, root } = stateProject(t, linked);
    const old = logs(join(root, "activity"), "activity", 501);
    const file = join(root, "hook-state.json");
    writeFileSync(file, "{}");
    await fix(base);
    assert.ok(!existsSync(old), "remove the old log");
    assert.ok(!existsSync(file), "remove the old hook state");
    assert.equal(readdirSync(join(root, "activity")).length, 500);
  });

  test(`forensics writes, resumes and clears a marker in ${layout}`, (t) => {
    const { base, root } = stateProject(t, linked);
    writeForensicsMarker(base, "report.md", "review");
    assert.equal(buildForensicsContextInjection(base, "continue"), "review");
    assert.equal(buildForensicsContextInjection(base, "new topic"), null);
    assert.equal(existsSync(join(root, "runtime", "active-forensics.json")), false, "remove the marker");
  });
}

test("logs clear names the linked log folders one after the other", async (t) => {
  const { base, root, other } = stateProject(t);
  const linked = logs(other, "activity", 6);
  for (const folder of ["activity", "debug"]) linkFolder(other, join(root, folder));
  assert.match(await clear(base), /[.]gsd\/activity` is a link/);
  unlinkSync(join(root, "activity"));
  const old = logs(join(root, "activity"), "activity", 6);
  assert.match(await clear(base), /[.]gsd\/debug` is a link/);
  assert.ok(existsSync(old) && existsSync(linked), "remove nothing while a log folder is a link");
});

for (const operation of ["logs clear", "doctor"]) {
  for (const links of ["folders", "files"]) {
    // The check of the whole `.gsd` stops the command at the first linked folder.
    if (operation === "logs clear" && links === "folders") continue;
    test(`${operation} names all linked log ${links}`, async (t) => {
      const { base, root, other } = stateProject(t);
      gsdRoot(base);
      const names = links === "folders" ? ["activity", "debug"] : ["activity/1-execute-task-M001.jsonl", "debug/1.log"];
      if (links === "files") {
        mkdirSync(join(root, "activity"));
        mkdirSync(join(root, "debug"));
      }
      for (const name of names) linkFolder(other, join(root, name));
      const message = operation === "doctor" ? (await fix(base)).messages : await clear(base);
      for (const name of names) assert.ok(message.includes(`.gsd/${name}`), `report ${name}`);
      assert.deepEqual(readdirSync(other), []);
    });
  }
}

test("doctor checks ordinary activity while debug is linked", async (t) => {
  const { base, root, other } = stateProject(t);
  gsdRoot(base);
  linkFolder(other, join(root, "debug"));
  const old = logs(join(root, "activity"), "activity", 501);
  const { messages } = await fix(base);
  assert.match(messages, /[.]gsd\/debug.*is a link/);
  assert.ok(!existsSync(old), "continue with ordinary activity");
});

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

for (const operation of ["doctor", "logs clear"]) {
  test(`${operation} limits linked log reports to ten names and a count`, async (t) => {
    const { base, root, other } = stateProject(t);
    gsdRoot(base);
    const folders = ["activity", "debug"];
    for (const folder of folders) {
      mkdirSync(join(root, folder));
      for (let i = 0; i < 30; i++) linkFolder(other, join(root, folder, String(i).padStart(2, "0") + ".log"));
    }
    const messages = operation === "doctor"
      ? (await fix(base)).issues.filter(issue => issue.code === "unsupported_projection_root_node").map(issue => issue.message)
      : [await clear(base)];
    const perFolder = operation === "doctor";
    assert.equal(messages.length, perFolder ? 2 : 1, "report one issue per affected folder");
    for (const folder of perFolder ? folders : ["activity"]) {
      const message = messages.find(text => text.includes(`.gsd/${folder}/`));
      assert.ok(message, `report ${folder}`);
      assert.equal(message.match(/is a link/g)?.length, 10, "name exactly ten links");
      for (let i = 0; i < 10; i++) assert.ok(message.includes(`.gsd/${folder}/0${i}.log`), "name the first ten links");
      assert.ok(message.endsWith(perFolder ? "and 20 more" : "and 50 more"), "count every remaining link");
    }
    assert.deepEqual(readdirSync(other), []);
  });
}
