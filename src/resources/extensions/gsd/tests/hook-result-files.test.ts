// gsd-pi — Behavior test: a hook retry removes only files in the milestone folder of its unit.
// Reading a hook file is not part of this check, and the preferences check names a file name that leaves the folder.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative } from "node:path";
import { test, type TestContext } from "node:test";

import { handlePendingHookOutcome, postUnitPostVerification, type PostUnitContext } from "../auto-post-unit.ts";
import { AutoSession } from "../auto/session.ts";
import { invalidateAllCaches } from "../cache.ts";
import { upsertHookGateVerdict } from "../db/writers/hook-verdicts.ts";
import { checkRuntimeHealth } from "../doctor-runtime-checks.ts";
import { closeDatabase, getTask, insertMilestone, insertSlice, insertTask, openDatabase } from "../gsd-db.ts";
import { _clearGsdRootCache } from "../paths.ts";
import { checkPostUnitHooks, peekRetryTrigger, resetHookState, restoreHookState } from "../post-unit-hooks.ts";
import { validatePreferences } from "../preferences.ts";
import { _resetLogs } from "../workflow-logger.ts";

const LINK = process.platform === "win32" ? "junction" : "dir";
const TASK = "M001/S01/T01";
const M = "milestones/M001";
const S = `${M}/slices/S01`;
const T = `${S}/tasks`;
const F = "phases/01-one";

/** A project eight folders deep, so every path in this file stays below `cage`. */
function makeProject(t: TestContext): { cage: string; base: string; gsd: string } {
  const cage = realpathSync.native(mkdtempSync(join(tmpdir(), "gsd-hook-files-")));
  const base = join(cage, "d1", "d2", "d3", "d4", "d5", "d6", "d7", "project");
  const gsd = join(base, ".gsd");
  mkdirSync(gsd, { recursive: true });
  const originalHome = process.env.GSD_HOME;
  process.env.GSD_HOME = join(cage, "home");
  const clear = (): void => {
    closeDatabase();
    resetHookState();
    invalidateAllCaches();
    _clearGsdRootCache();
    _resetLogs();
  };
  clear();
  t.after(() => {
    clear();
    if (originalHome === undefined) delete process.env.GSD_HOME;
    else process.env.GSD_HOME = originalHome;
    rmSync(cage, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });
  return { cage, base, gsd };
}

function write(cage: string, path: string, content = "keep\n"): string {
  const rest = relative(cage, path);
  assert.ok(rest !== "" && !isAbsolute(rest) && !rest.startsWith(".."), `fixture path stays in the test folder: ${path}`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

function writePreferences(base: string, yaml: string): void {
  writeFileSync(join(base, ".gsd", "PREFERENCES.md"), `---\n${yaml}---\n`);
  invalidateAllCaches();
}

function retryContext(base: string, unitId: string, retryActiveUnit: () => Promise<void>): PostUnitContext {
  const session = new AutoSession();
  session.basePath = base;
  session.active = true;
  session.currentUnit = { type: "hook/review", id: unitId, startedAt: Date.now() };
  session.orchestration = {
    start: async () => ({ kind: "started" }),
    advance: async () => ({ kind: "stopped", reason: "unused" }),
    settle: async () => {},
    completeActiveUnit: async () => {},
    retryActiveUnit,
    abandonActiveUnit: async () => {},
    resume: async () => ({ kind: "resumed" }),
    stop: async (reason: string) => ({ kind: "stopped", reason }),
    getStatus: () => ({ phase: "running", transitionCount: 0 }),
  };
  return {
    s: session,
    ctx: {
      ui: { notify: () => {}, setStatus: () => {}, setWidget: () => {}, setFooter: () => {} },
      model: { id: "test-model" },
    } as any,
    pi: { sendMessage: async () => {}, setModel: async () => true } as any,
    buildSnapshotOpts: () => ({}),
    lockBase: () => base,
    stopAuto: async () => {},
    pauseAuto: async () => {},
    updateProgressWidget: () => {},
  };
}

/** A completed M001/S01/T01 whose review asks for rework and names `name` as the file to remove. */
function retryProject(t: TestContext, name: string): ReturnType<typeof makeProject> {
  const project = makeProject(t);
  openDatabase(join(project.gsd, "gsd.db"));
  insertMilestone({ id: "M001", title: "Milestone", status: "active" });
  insertSlice({ id: "S01", milestoneId: "M001", title: "Slice", status: "active" });
  insertTask({ id: "T01", milestoneId: "M001", sliceId: "S01", title: "Task", status: "complete" });
  setFileName(project.base, name);
  return project;
}

function setFileName(base: string, name: string): void {
  writePreferences(base, `post_unit_hooks:
  - name: review
    after: [execute-task]
    prompt: Review
    criticality: blocking
    artifact: REVIEW.md
    max_cycles: 3
    on_block:
      action: retry-task
      artifact: ${name}
`);
}

/** Runs the review, records its verdict and lets auto mode handle the retry. */
async function retry(base: string, retryActiveUnit = async (): Promise<void> => {}): Promise<string> {
  assert.equal(checkPostUnitHooks("execute-task", TASK, base)?.hookName, "review");
  upsertHookGateVerdict({
    hookName: "review", unitId: TASK, milestoneId: "M001", sliceId: "S01", taskId: "T01", verdict: "needs-rework", rationale: "test",
  });
  return postUnitPostVerification(retryContext(base, TASK, retryActiveUnit));
}

const retryAgain = (base: string): ReturnType<typeof handlePendingHookOutcome> =>
  handlePendingHookOutcome(retryContext(base, TASK, async () => {}));

function restart(base: string): void {
  closeDatabase();
  resetHookState();
  invalidateAllCaches();
  openDatabase(join(base, ".gsd", "gsd.db"));
  restoreHookState(base);
}

const taskStatus = (): string | undefined => getTask("M001", "S01", "T01")?.status;

function link(gsd: string, from: string, to: string): void {
  mkdirSync(dirname(join(gsd, from)), { recursive: true });
  symlinkSync(join(gsd, to), join(gsd, from), LINK);
}

// ─── Files of the unit ─────────────────────────────────────────────────────

const REMOVED: Array<[title: string, name: string, file: string, links?: [from: string, to: string]]> = [
  ["a plain name", "REWORK.md", `${T}/REWORK.md`],
  ["a name with the task prefix", "REWORK.md", `${T}/T01-REWORK.md`],
  ["the slice folder", "REWORK.md", `${S}/REWORK.md`],
  ["the milestone folder", "REWORK.md", `${M}/REWORK.md`],
  ["a relative name", "./reports/rework.md", `${T}/reports/rework.md`],
  ["a name that leads up inside the milestone", "../REWORK.md", `${S}/REWORK.md`],
  ["a linked folder that stays in the task folder", "reports/rework.md", `${T}/kept/rework.md`, [`${T}/reports`, `${T}/kept`]],
  ["a linked folder that stays in the milestone", "reports/rework.md", `${M}/archive/rework.md`, [`${T}/reports`, `${M}/archive`]],
  ["a linked tasks folder that stays in the milestone", "REWORK.md", `${M}/archive/REWORK.md`, [T, `${M}/archive`]],
  ["the flat layout", "REWORK.md", `${F}/S01-T01-REWORK.md`],
  ["a nested file beside a flat phase", "REWORK.md", `${T}/REWORK.md`, [`${F}/unused`, `${F}/kept`]],
  ["a folder in the flat layout", "reports/rework.md", `${F}/reports/rework.md`],
  ["a linked folder in the flat layout", "reports/rework.md", `${F}/kept/rework.md`, [`${F}/reports`, `${F}/kept`]],
];

const LINKED_GSD = ["a plain name", "a linked folder that stays in the milestone", "the flat layout"];
for (const linked of [false, true]) {
  for (const [title, name, file, links] of REMOVED) {
    if (linked && !LINKED_GSD.includes(title)) continue;
    test(`a retry removes its file: ${title}${linked ? ", linked .gsd" : ""}`, async (t) => {
      const { cage, base, gsd } = makeProject(t);
      if (linked) {
        renameSync(gsd, join(cage, "state"));
        symlinkSync(join(cage, "state"), gsd, LINK);
      }
      const path = write(cage, join(gsd, file));
      if (links) link(gsd, ...links);
      openDatabase(join(gsd, "gsd.db"));
      insertMilestone({ id: "M001", title: "Milestone", status: "active" });
      insertSlice({ id: "S01", milestoneId: "M001", title: "Slice", status: "active" });
      insertTask({ id: "T01", milestoneId: "M001", sliceId: "S01", title: "Task", status: "complete" });
      setFileName(base, name);
      assert.equal(await retry(base), "continue");
      assert.deepEqual([existsSync(path), taskStatus(), peekRetryTrigger()], [false, "pending", null]);
    });
  }
}

test("a retry goes on when its file is not there", async (t) => {
  const { base } = retryProject(t, "../../../../elsewhere/REWORK.md");
  assert.equal(await retry(base), "continue");
  assert.equal(taskStatus(), "pending");
});

// ─── Files that are not part of the unit ───────────────────────────────────

const REFUSED: Array<[title: string, name: string, file: string, links?: [from: string, to: string]]> = [
  ["a rooted name", "/../REWORK.md", "milestones/REWORK.md"],
  ["a rooted name inside the milestone", "/REWORK.md", `${T}/REWORK.md`],
  ["a name that leads to the milestones folder", "../REWORK.md", "milestones/REWORK.md"],
  ["a name that leads to another milestone", "../M002/REWORK.md", "milestones/M002/REWORK.md"],
  ["a name that leads to another phase", "../02-two/REWORK.md", "phases/02-two/REWORK.md", [`${F}/unused`, "other"]],
  ["a linked folder", "reports/rework.md", "other/rework.md", [`${T}/reports`, "other"]],
  ["a linked folder of another milestone", "reports/rework.md", "milestones/M002/rework.md", [`${T}/reports`, "milestones/M002"]],
  ["a linked folder in the flat layout", "reports/rework.md", "other/rework.md", [`${F}/reports`, "other"]],
];

for (const [title, name, file, links] of REFUSED) {
  test(`a retry leaves a file that is not part of its unit: ${title}`, async (t) => {
    const { cage, base, gsd } = retryProject(t, name);
    const path = write(cage, join(gsd, file));
    if (links) link(gsd, ...links);
    const refused = (error: Error): boolean =>
      error.message.includes(TASK) && error.message.includes(`"${name}"`) && error.message.includes("post_unit_hooks");
    await assert.rejects(retry(base), refused);
    restart(base);
    await assert.rejects(retryAgain(base), refused);
    assert.equal(readFileSync(path, "utf-8"), "keep\n");
    assert.deepEqual([taskStatus(), peekRetryTrigger()?.retryArtifact], ["pending", name]);

    renameSync(path, `${path}.moved`);
    assert.equal(await retryAgain(base), null, "the retry goes on once the file is no longer selected");
    assert.equal(peekRetryTrigger(), null);
  });
}

const NOT_OWN: Array<[title: string, unitId: string, file: string, links?: [from: string, to: string]]> = [
  ["a linked milestone folder", "M001/S01", "other/slices/S01/REWORK.md", [M, "other"]],
  ["a linked milestones folder", "M001/S01", "other/M001/slices/S01/REWORK.md", ["milestones", "other"]],
  ["a linked phase folder", "M001/S01", "other/REWORK.md", ["phases/01-m001", "other"]],
  ["a linked phases folder", "M001/S01", "other/01-one/REWORK.md", ["phases", "other"]],
  ["a unit ID that leads up", "..", "REWORK.md"],
  ["a unit ID without a folder name", ".", "milestones/REWORK.md"],
];

for (const [title, unitId, file, links] of NOT_OWN) {
  test(`a retry removes nothing when the milestone folder is not the unit's own: ${title}`, async (t) => {
    const { cage, base, gsd } = makeProject(t);
    openDatabase(join(gsd, "gsd.db"));
    const path = write(cage, join(gsd, file));
    if (links) link(gsd, ...links);
    writePreferences(base, "post_unit_hooks:\n  - name: notes\n    after: [plan-slice]\n    prompt: Notes\n    retry_on: REWORK.md\n    max_cycles: 2\n");
    assert.equal(checkPostUnitHooks("plan-slice", unitId, base)?.hookName, "notes");
    await assert.rejects(postUnitPostVerification(retryContext(base, unitId, async () => {})), /does not remove "REWORK\.md"/);
    assert.equal(readFileSync(path, "utf-8"), "keep\n");
  });
}

// ─── A folder in place of the file ─────────────────────────────────────────

test("a folder in place of the file fails as before, also after a restart, until it is moved", async (t) => {
  const { cage, base, gsd } = retryProject(t, "reports");
  const note = write(cage, join(gsd, T, "reports", "note.md"));
  await assert.rejects(retry(base), /obstructed by a directory|EPERM|EISDIR/);
  restart(base);
  await assert.rejects(retryAgain(base), /obstructed by a directory|EPERM|EISDIR/);
  assert.equal(readFileSync(note, "utf-8"), "keep\n");
  assert.deepEqual([taskStatus(), peekRetryTrigger()?.retryArtifact], ["pending", "reports"]);
  renameSync(join(gsd, T, "reports"), join(gsd, T, "moved"));
  assert.equal(await retryAgain(base), null);
  assert.equal(peekRetryTrigger(), null);
});

for (const [title, name, file] of [["a folder", "reports", `${T}/reports/note.md`], ["another file", "/../REWORK.md", "milestones/REWORK.md"]] as const) {
  test(`the task stays open after the repair of stale hook state: ${title}`, async (t) => {
    const { cage, base, gsd } = retryProject(t, name);
    const path = write(cage, join(gsd, file));
    await assert.rejects(retry(base));
    const fixes: string[] = [];
    await checkRuntimeHealth(base, [], fixes, (code) => code === "stale_hook_state");
    assert.deepEqual(fixes, ["cleared stale hook state"]);
    restart(base);
    assert.equal(await retryAgain(base), null);
    assert.equal(taskStatus(), "pending", "the task runs again");
    assert.equal(readFileSync(path, "utf-8"), "keep\n");
  });
}

// ─── Preferences ───────────────────────────────────────────────────────────

test("preferences name the hook and a file name that is rooted or leads up, and keep the hook", () => {
  const post = { after: ["execute-task"], prompt: "Review" };
  const pre = { before: ["research-slice"], action: "skip" };
  const { preferences, errors } = validatePreferences({
    post_unit_hooks: [
      { ...post, name: "a", artifact: "../A.md", criticality: "blocking" },
      { ...post, name: "b", retry_on: "/B.md", on_block: { action: "retry-task", artifact: "/B.md" } },
      { ...post, name: "c", on_block: { action: "retry-task", artifact: "reports/../../C.md" } },
      { ...post, name: "d", artifact: "reports/review.md", retry_on: "./REWORK.md", on_block: { action: "retry-task", artifact: "reports/../D.md" } },
      { ...post, name: "e" },
    ],
    pre_dispatch_hooks: [
      { ...pre, name: "f", skip_if: "/../F.md" }, { ...pre, name: "g", skip_if: "C:\\G.md" }, { ...pre, name: "h", skip_if: "..\\H.md" },
      { ...pre, name: "i", skip_if: "C:I.md" }, { ...pre, name: "j", skip_if: "notes/research.md" }, { ...pre, name: "k" },
    ],
  } as any);
  assert.deepEqual(errors.map((error) => /"(\w)" file must be .*folder: (.+)$/.exec(error)?.slice(1)), [
    ["a", "../A.md"], ["b", "/B.md"], ["c", "reports/../../C.md"],
    ["f", "/../F.md"], ["g", "C:\\G.md"], ["h", "..\\H.md"], ["i", "C:I.md"],
  ]);
  assert.deepEqual(preferences.post_unit_hooks?.map((hook) => hook.name), ["a", "b", "c", "d", "e"]);
  assert.equal(preferences.post_unit_hooks?.[0]?.artifact, "../A.md");
  assert.deepEqual(preferences.pre_dispatch_hooks?.map((hook) => hook.skip_if), [
    "/../F.md", "C:\\G.md", "..\\H.md", "C:I.md", "notes/research.md", undefined,
  ]);
});
