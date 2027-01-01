// gsd-pi — Behavior test: a hook retry removes only files in the milestone folder of its unit.
// Reading a hook file is not part of this check, and the preferences check names a file name that leaves the folder.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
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
import { checkPostUnitHooks, clearPersistedHookState, peekRetryTrigger, resetHookState, resolveHookArtifactPath, restoreHookState } from "../post-unit-hooks.ts";
import { writeTaskSummaryProjection } from "../markdown-renderer.ts";
import { preserveProjectionChangesBeforeDispatch } from "../projection-worker.ts";
import { reconcileBeforeDispatch, settleFlatPhaseMigration } from "../state-reconciliation/index.ts";
import { validatePreferences } from "../preferences.ts";
import { _resetLogs } from "../workflow-logger.ts";
import { approvedProject } from "./helpers/approved-project.ts";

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

const RETRY_FILES: Array<[title: string, name: string, file: string, links?: [from: string, to: string], throughLink?: boolean]> = [
  ["a plain name", "REWORK.md", `${T}/REWORK.md`],
  ["a name with the task prefix", "REWORK.md", `${T}/T01-REWORK.md`],
  ["the slice folder", "REWORK.md", `${S}/REWORK.md`],
  ["the milestone folder", "REWORK.md", `${M}/REWORK.md`],
  ["a relative name", "./reports/rework.md", `${T}/reports/rework.md`],
  ["a name that leads up inside the milestone", "../REWORK.md", `${S}/REWORK.md`],
  ["a linked folder that stays in the task folder", "reports/rework.md", `${T}/kept/rework.md`, [`${T}/reports`, `${T}/kept`], true],
  ["a linked folder that stays in the milestone", "reports/rework.md", `${M}/archive/rework.md`, [`${T}/reports`, `${M}/archive`], true],
  ["a linked tasks folder that stays in the milestone", "REWORK.md", `${M}/archive/REWORK.md`, [T, `${M}/archive`], true],
  ["the flat layout", "REWORK.md", `${F}/S01-T01-REWORK.md`],
  ["a nested file beside a flat phase", "REWORK.md", `${T}/REWORK.md`, [`${F}/unused`, `${F}/kept`]],
  ["a folder in the flat layout", "reports/rework.md", `${F}/reports/rework.md`],
  ["a linked folder in the flat layout", "reports/rework.md", `${F}/kept/rework.md`, [`${F}/reports`, `${F}/kept`], true],
];

const LINKED_GSD = ["a plain name", "a linked folder that stays in the milestone", "the flat layout"];
for (const linked of [false, true]) {
  for (const [title, name, file, links, throughLink] of RETRY_FILES) {
    if (linked && !LINKED_GSD.includes(title)) continue;
    test(`a retry ${throughLink ? "keeps a linked result" : "removes its file"}: ${title}${linked ? ", linked .gsd" : ""}`, async (t) => {
      const { cage, base, gsd } = makeProject(t);
      if (linked) {
        renameSync(gsd, join(cage, "state"));
        symlinkSync(join(cage, "state"), gsd, LINK);
        // This checkout keeps its state outside the project.
        approvedProject(base);
      }
      const path = write(cage, join(gsd, file));
      if (links) link(gsd, ...links);
      openDatabase(join(gsd, "gsd.db"));
      insertMilestone({ id: "M001", title: "Milestone", status: "active" });
      insertSlice({ id: "S01", milestoneId: "M001", title: "Slice", status: "active" });
      insertTask({ id: "T01", milestoneId: "M001", sliceId: "S01", title: "Task", status: "complete" });
      setFileName(base, name);
      if (throughLink) {
        assert.ok(links);
        await assert.rejects(retry(base), (error: Error) => error.message.includes(`\`.gsd/${links[0]}\` is a link`)
          && error.message.endsWith("then run /gsd auto."));
        assert.equal(readFileSync(path, "utf8"), "keep\n");
        assert.deepEqual([taskStatus(), peekRetryTrigger()?.retryArtifact], ["pending", name]);
        return;
      }
      assert.equal(await retry(base), "continue");
      assert.deepEqual([existsSync(path), taskStatus(), peekRetryTrigger()], [false, "pending", null]);
    });
  }
}

test("a retry removes only one hard-linked result name", async (t) => {
  const { base, cage, gsd } = retryProject(t, "REWORK.md");
  const path = write(cage, join(gsd, T, "REWORK.md"));
  const other = join(cage, "copy");
  linkSync(path, other);
  await assert.doesNotReject(() => retry(base), "remove one hook result name");
  assert.equal(existsSync(path), false);
  assert.equal(readFileSync(other, "utf8"), "keep\n");
});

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
  ["a linked phase folder", "M001/S01", "other/REWORK.md", ["phases/01-m001", "other"]],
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

for (const [name, file] of [["milestones", "other/M001/slices/S01/REWORK.md"], ["phases", "other/01-one/REWORK.md"]] as const) {
  test(`no hook runs and nothing is removed when .gsd/${name} is a link`, (t) => {
    const { cage, base, gsd } = makeProject(t);
    const path = write(cage, join(gsd, file));
    writePreferences(base, "post_unit_hooks:\n  - name: notes\n    after: [plan-slice]\n    prompt: Notes\n    retry_on: REWORK.md\n    max_cycles: 2\n");
    link(gsd, name, "other");
    _clearGsdRootCache();
    assert.equal(checkPostUnitHooks("plan-slice", "M001/S01", base), null);
    assert.equal(readFileSync(path, "utf-8"), "keep\n");
  });
}

// ─── A folder in place of the file ─────────────────────────────────────────

test("a folder in place of the file fails as before, also after a restart, until it is moved", async (t) => {
  const { cage, base, gsd } = retryProject(t, "reports");
  const note = write(cage, join(gsd, T, "reports", "note.md"));
  await assert.rejects(retry(base), /tasks\/reports` is not a plain file/);
  restart(base);
  await assert.rejects(retryAgain(base), /tasks\/reports` is not a plain file/);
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

for (const folder of [".gsd-worktrees", ".gsd/worktrees"]) {
  test(`retry removes the signal from the active Git worktree under ${folder}`, async (t) => {
    const name = "reports/file.md";
    const { cage, base, gsd } = retryProject(t, name);
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture",
      "-c", "user.email=fixture@example.invalid", ...args], { cwd: base, timeout: 10000, encoding: "utf8" });
    git("init", "-q");
    git("commit", "--allow-empty", "-qm", "fixture");
    const wt = join(base, folder, "M001");
    git("worktree", "add", "-q", "--detach", wt, "HEAD");
    const original = write(cage, join(gsd, T, name), "project");
    const signal = write(cage, join(wt, ".gsd", T, name), "worktree");
    const summary = write(cage, join(gsd, T, "T01-SUMMARY.md"));
    const copy = write(cage, join(wt, ".gsd", T, "T01-SUMMARY.md"));
    const yaml = `post_unit_hooks:
  - name: review
    after: [execute-task]
    prompt: Review
    retry_on: reports/file.md
    max_cycles: 3
`;
    writePreferences(base, yaml);
    writePreferences(wt, yaml);
    let calls = 0;
    const context = retryContext(wt, TASK, async () => { calls++; });
    context.s.originalBasePath = base;
    assert.equal(context.s.canonicalProjectRoot, base);
    assert.equal(checkPostUnitHooks("execute-task", TASK, wt)?.hookName, "review");
    assert.equal(resolveHookArtifactPath(wt, TASK, name), signal);
    assert.equal(await postUnitPostVerification(context), "continue");
    assert.equal(calls, 1);
    assert.equal(taskStatus(), "pending");
    assert.deepEqual([existsSync(original), existsSync(signal)], [true, false]);
    assert.equal(readFileSync(original, "utf8"), "project");
    assert.equal(existsSync(summary), false);
    assert.equal(readFileSync(copy, "utf8"), "keep\n");
  });
}

for (const dir of [S, F]) {
  test(`retry leaves a bare SUMMARY.md in ${dir} and continues`, async (t) => {
    const { cage, base, gsd } = retryProject(t, "absent.md");
    const path = write(cage, join(gsd, dir, "SUMMARY.md"));
    let calls = 0;
    assert.equal(await retry(base, async () => { calls++; }), "continue");
    assert.equal(readFileSync(path, "utf8"), "keep\n");
    assert.equal(calls, 1);
    assert.equal(peekRetryTrigger(), null);
  });
}

for (const clear of [false, true]) {
  const state = clear ? "cleared" : "restored";
  for (const linked of [false, true]) {
    test(`retry refuses a ${linked ? "linked" : "bare"} task summary, then resumes with the trigger ${state}`, async (t) => {
      const { cage, base, gsd } = retryProject(t, "extra.md");
      const tasks = join(gsd, T);
      const other = "milestones/M002/slices/S02/tasks";
      const file = linked ? "T01-SUMMARY.md" : "SUMMARY.md";
      const summary = write(cage, join(gsd, linked ? other : T, file));
      const result = write(cage, join(gsd, S, "extra.md"));
      if (linked) link(gsd, T, other);
      let calls = 0;
      const start = async () => { calls++; };
      const advice = linked
        ? `Replace the link ${tasks} with a real folder that does not contain ${file}, then run /gsd auto.`
        : "Move it out of the tasks folder, then run /gsd auto.";
      await assert.rejects(retry(base, start), (error: Error) =>
        error.message.includes(TASK) && error.message.includes(join(tasks, file)) && error.message.endsWith(advice));
      assert.equal(readFileSync(summary, "utf8"), "keep\n");
      assert.equal(readFileSync(result, "utf8"), "keep\n");
      assert.equal(taskStatus(), "pending");
      assert.equal(calls, 0);
      assert.equal(peekRetryTrigger()?.retryArtifact, "extra.md");

      if (clear) clearPersistedHookState(base);
      restart(base);
      assert.equal(!!peekRetryTrigger(), !clear);
      const kept = join(cage, "kept.md");
      if (linked) {
        unlinkSync(tasks);
        mkdirSync(tasks);
      } else {
        renameSync(summary, kept);
      }
      assert.equal(await handlePendingHookOutcome(retryContext(base, TASK, start)), null);
      assert.equal(readFileSync(linked ? summary : kept, "utf8"), "keep\n");
      assert.equal(existsSync(result), clear);
      assert.equal(calls, clear ? 0 : 1);
      assert.equal(peekRetryTrigger(), null);
      assert.equal(taskStatus(), "pending");
    });
  }

  test(`retry refuses a summary file link, then resumes with the trigger ${state}`, async (t) => {
    const { cage, base, gsd } = retryProject(t, "extra.md");
    const target = write(cage, join(gsd, F, "other.md"));
    const file = join(gsd, F, "S01-T01-SUMMARY.md");
    try {
      symlinkSync(target, file, "file");
    } catch (error) {
      if (process.platform === "win32" && (error as NodeJS.ErrnoException).code === "EPERM") {
        return t.skip("Creating a file symlink requires permission on Windows");
      }
      throw error;
    }
    const result = write(cage, join(gsd, F, "extra.md"));
    await assert.rejects(retry(base), (error: Error) =>
      error.message.includes(TASK) && error.message.includes(file) && error.message.endsWith("Move it out of the way, then run /gsd auto."));
    assert.equal(readFileSync(result, "utf8"), "keep\n");
    assert.equal(peekRetryTrigger()?.retryArtifact, "extra.md");
    if (clear) clearPersistedHookState(base);
    restart(base);
    renameSync(file, join(cage, "kept.md"));
    assert.equal(await retryAgain(base), null);
    assert.equal(taskStatus(), "pending");
    assert.equal(readFileSync(target, "utf8"), "keep\n");
    assert.equal(existsSync(result), clear);
    assert.equal(peekRetryTrigger(), null);
  });

  test(`retry after fixing a result link has no dispatch blocker with the trigger ${state}`, async (t) => {
    const { cage, base, gsd } = retryProject(t, "reports/file.md");
    write(cage, join(gsd, F, "01-ROADMAP.md"));
    await writeTaskSummaryProjection(base, "M001", "S01", "T01", "done");
    const summary = join(gsd, F, "S01-T01-SUMMARY.md");
    assert.ok(existsSync(summary));
    const result = write(cage, join(gsd, "other/file.md"));
    link(gsd, `${F}/reports`, "other");
    let calls = 0;
    const start = async () => { calls++; };
    await assert.rejects(retry(base, start), {
      message: `Hook retry of ${TASK} does not remove "reports/file.md": not in the folder of M001. Correct the file name in post_unit_hooks or the link that leads there, then run /gsd auto.`,
    });
    assert.equal(existsSync(summary), false);
    assert.equal(calls, 0);
    assert.equal(taskStatus(), "pending");
    assert.equal(peekRetryTrigger()?.retryArtifact, "reports/file.md");

    if (clear) clearPersistedHookState(base);
    restart(base);
    assert.equal(!!peekRetryTrigger(), !clear);
    const reports = join(gsd, F, "reports");
    unlinkSync(reports);
    mkdirSync(reports);
    assert.equal(await handlePendingHookOutcome(retryContext(base, TASK, start)), null);
    assert.equal(calls, clear ? 0 : 1);
    assert.equal(peekRetryTrigger(), null);
    assert.equal(readFileSync(result, "utf8"), "keep\n");
    await settleFlatPhaseMigration(base);
    assert.deepEqual((await preserveProjectionChangesBeforeDispatch(base)).held, []);
    const dispatch = await reconcileBeforeDispatch(base);
    assert.deepEqual(dispatch.blockers, []);
    assert.equal(dispatch.stateSnapshot.activeTask?.id, "T01");
  });
}

test("retry replay after a crash keeps the bare summary beside a removed task summary", async (t) => {
  const { cage, base, gsd } = retryProject(t, "extra.md");
  const own = write(cage, join(gsd, T, "T01-SUMMARY.md"));
  const bare = write(cage, join(gsd, T, "SUMMARY.md"));
  const result = write(cage, join(gsd, T, "extra.md"));
  await assert.rejects(retry(base, async () => { throw new Error("lost response"); }), /lost response/);
  assert.equal(existsSync(own), false);
  assert.equal(existsSync(result), false);
  restart(base);
  await assert.rejects(retryAgain(base), /Move it out of the tasks folder/);
  assert.equal(peekRetryTrigger()?.retryArtifact, "extra.md");
  const kept = join(cage, "kept.md");
  renameSync(bare, kept);
  let calls = 0;
  await handlePendingHookOutcome(retryContext(base, TASK, async () => { calls++; }));
  assert.equal(readFileSync(kept, "utf8"), "keep\n");
  assert.equal(calls, 1);
  assert.equal(peekRetryTrigger(), null);
});
