// gsd-pi — Behavior test: doctor, the start of auto mode, the clean-up of empty
// worktree folders and the creation of a worktree remove a leftover folder that
// holds nothing to lose. One with files stays as it is, and the user reads why.
//
// Every project lies six folders deep in its own temporary folder, and each
// place that a call could reach is checked to be in there before the call.

import assert from "node:assert/strict";
import childProcess, { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs, {
  existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync,
  symlinkSync, writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { test, type TestContext } from "node:test";

import { autoResumeEnterFailureStop } from "../auto/phase-helpers.ts";
import { formatWorktreeSafetyStopReason } from "../auto/worktree-safety-phase.ts";
import { AutoSession } from "../auto/session.ts";
import { auditOrphanedMilestoneBranches } from "../auto-start.ts";
import { runGSDDoctor } from "../doctor.ts";
import { checkGitHealth } from "../doctor-git-checks.ts";
import type { DoctorIssue, DoctorIssueCode } from "../doctor-types.ts";
import { closeDatabase, insertMilestone, insertSlice, openDatabase } from "../gsd-db.ts";
import {
  nativeBranchDelete, nativeBranchForceReset, nativeCheckoutBranch, nativeCheckoutNewBranch, nativeCommitCountBetween, nativeCommitSubject,
  nativeDiffContent, nativeDiffNameStatus, nativeDiffNumstat, nativeDiffStat, nativeIsAncestor, nativeLastCommitEpoch,
  nativeLogOneline, nativeMergeRegular, nativeMergeSquash, nativeResetSoft, nativeUnpushedCount, nativeUpdateRef, nativeWorktreeAdd,
} from "../native-git-bridge.ts";
import { _createMilestoneWorktree, getWorkerStatuses, resetOrchestrator, startParallel, stopParallel } from "../parallel-orchestrator.ts";
import { resetSliceOrchestrator, startSliceParallel } from "../slice-parallel-orchestrator.ts";
import { _resetLogs, peekLogs } from "../workflow-logger.ts";
import { type EnterResult, WorktreeLifecycle, type WorktreeLifecycleDeps } from "../worktree-lifecycle.ts";
import { createWorktree, pruneEphemeralGhostWorktreeDirectories } from "../worktree-manager.ts";
import { createWorktreeSafetyModule } from "../worktree-safety.ts";
import { WorktreeStateProjection } from "../worktree-state-projection.ts";
import { approvedProject } from "./helpers/approved-project.ts";

const LINK = process.platform === "win32" ? "junction" : "dir";
const CAGE_PREFIX = "gsd-worktree-cleanup-";
const NAMES_IN_USE = ["S-BASE", "S01-replan", "parallel-research", "M001-abc123", "15", "_milestone"];

interface Project {
  cage: string;
  base: string;
  beside: string;
  container: string;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** Git as it was before 2.24: it does not know `--end-of-options`. Returns the arguments of every call. */
function useOlderGit(t: TestContext): string[][] {
  const calls: string[][] = [];
  const real = childProcess.execFileSync;
  t.after(() => {
    childProcess.execFileSync = real;
    syncBuiltinESMExports();
  });
  childProcess.execFileSync = ((file: string, args: string[], options: object) => {
    if (file === "git") {
      calls.push(args);
      if (args.includes("--end-of-options")) throw new Error("error: unknown option `end-of-options'");
    }
    return real(file, args, options);
  }) as typeof real;
  syncBuiltinESMExports();
  return calls;
}

function setEnv(t: TestContext, values: Record<string, string | undefined>): void {
  const before = Object.keys(values).map((key) => [key, process.env[key]] as const);
  const apply = (entries: Iterable<readonly [string, string | undefined]>): void => {
    for (const [key, value] of entries) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  t.after(() => apply(before));
  apply(Object.entries(values));
}

function makeProject(t: TestContext): Project {
  const cage = realpathSync.native(mkdtempSync(join(tmpdir(), CAGE_PREFIX)));
  const parent = join(cage, "d1", "d2", "d3", "d4", "d5");
  setEnv(t, {
    GSD_PROJECT_ROOT: undefined, GSD_PROJECT_ID: undefined, GSD_STATE_DIR: undefined, GSD_HOME: join(parent, "home"),
  });
  t.after(() => {
    closeDatabase();
    assert.equal(dirname(cage), realpathSync.native(tmpdir()), "the cage lies directly in the temporary folder");
    assert.ok(basename(cage).startsWith(CAGE_PREFIX), "the cage is a folder of this test");
    rmSync(cage, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  });
  const base = join(parent, "project");
  const beside = join(parent, "beside");
  mkdirSync(join(base, ".gsd"), { recursive: true });
  mkdirSync(beside);
  git(base, "init", "-b", "main");
  git(base, "config", "user.name", "Test");
  git(base, "config", "user.email", "test@example.invalid");
  git(base, "config", "commit.gpgsign", "false");
  git(base, "config", "core.autocrlf", "false");
  writeFileSync(join(base, ".gitignore"), ".gsd/\n.gsd-worktrees/\n.env\n");
  writeFileSync(join(base, "README.md"), "init\n");
  git(base, "add", ".");
  git(base, "commit", "-m", "init");
  openDatabase(join(base, ".gsd", "gsd.db"));
  _resetLogs();
  return { cage, base, beside, container: join(base, ".gsd-worktrees") };
}

function assertInCage({ cage }: Project, path: string): void {
  let existing = path;
  while (!existsSync(existing)) existing = dirname(existing);
  assert.ok((realpathSync.native(existing) + sep).startsWith(cage + sep), `${path} leads to a place in the cage`);
}

function write(project: Project, path: string, content = "work\n"): string {
  assertInCage(project, path);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
  return path;
}

function link(project: Project, target: string, path: string): void {
  assertInCage(project, target);
  assertInCage(project, path);
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(target, path, LINK);
}

/** A worktree that Git made at `path` on the milestone branch of `id`. */
function addWorktree(project: Project, path: string, id: string, ...options: string[]): string {
  assertInCage(project, path);
  git(project.base, "worktree", "add", ...options, "-b", `milestone/${id}`, path);
  return path;
}

function addCompleted(...ids: string[]): void {
  for (const id of ids) {
    insertMilestone({ id, title: id, status: "complete" });
    insertSlice({ id: "S01", milestoneId: id, title: "Delivered", status: "complete" });
  }
}

/** Every file, folder and link below `root`, with the content of each file. */
function snapshot(root: string): Record<string, string> {
  const found: Record<string, string> = {};
  for (const entry of readdirSync(root)) {
    const path = join(root, entry);
    const stat = lstatSync(path);
    if (stat.isDirectory()) {
      found[path] = "folder";
      Object.assign(found, snapshot(path));
    } else found[path] = stat.isSymbolicLink() ? "link" : readFileSync(path, "base64");
  }
  return found;
}

const ONLY_WINDOWS_HOLDS = process.platform === "win32" ? false : "only Windows refuses to move or delete a folder in use";

/** Starts a program in a folder. Call before makeProject, so that the program has ended when the cage is removed. */
function folderHolder(t: TestContext): (cwd: string) => Promise<void> {
  let holder: ChildProcess | undefined;
  t.after(async () => {
    if (holder?.kill()) await once(holder, "exit");
  });
  return async (cwd) => {
    holder = spawn(process.execPath, ["-e", "console.log('ready'); setInterval(() => {}, 1000)"], {
      cwd, stdio: ["ignore", "pipe", "ignore"],
    });
    await once(holder.stdout!, "data");
  };
}

interface DoctorRun {
  issues: DoctorIssue[];
  fixes: string[];
  /** Everything the user reads that names `text`. */
  linesAbout(text: string): string[];
}

async function runDoctor(
  project: Project,
  codes: DoctorIssueCode[],
  mode: "none" | "worktree" = "worktree",
): Promise<DoctorRun> {
  const issues: DoctorIssue[] = [];
  const fixes: string[] = [];
  await checkGitHealth(project.base, issues, fixes, (code) => codes.includes(code), mode);
  return { issues, fixes, linesAbout: (text) => [...issues.map((i) => i.message), ...fixes].filter((l) => l.includes(text)) };
}

function assertToldOnce(run: DoctorRun, code: DoctorIssueCode, id: string, reason: RegExp): void {
  const found = run.issues.filter((issue) => issue.code === code && issue.unitId === id);
  assert.equal(found.length, 1, `${id} is reported once`);
  assert.equal(run.linesAbout("Doctor keeps it").filter((line) => line.includes(id)).length, 1, `${id} is told once`);
  assert.match(found[0]!.message, reason);
  assert.equal(found[0]!.fixable, false, `${id} is not offered as a repair`);
  assert.deepEqual(run.fixes.filter((line) => line.includes(id)), [], `${id} is not listed under the repairs`);
}

const NOT_OURS = /not the worktree folder/;
const UNCOMMITTED = /uncommitted changes/;
const UNKNOWN_FILES = /files that Git does not track/;

// ─── Doctor: registered worktrees ───────────────────────────────────────────

for (const place of ["beside", ".gsd-worktrees", ".gsd/worktrees"] as const) {
  test(`doctor keeps an empty worktree in another folder (${place})`, async (t) => {
    const project = makeProject(t);
    if (place !== "beside") link(project, project.beside, join(project.base, place));
    const path = addWorktree(project, join(project.beside, "M008"), "M008", "--no-checkout");
    const before = [snapshot(project.beside), git(project.base, "worktree", "list")];

    const run = await runDoctor(project, ["worktree_empty_with_project_content"]);

    assert.deepEqual([snapshot(project.beside), git(project.base, "worktree", "list")], before);
    assertToldOnce(run, "worktree_empty_with_project_content", "M008", NOT_OURS);
    assert.equal(existsSync(join(path, ".git")), true);
  });
}

test("doctor keeps the worktree of a completed milestone in another folder and goes on with the next one", async (t) => {
  const project = makeProject(t);
  addCompleted("M009", "M010");
  const elsewhere = addWorktree(project, join(project.beside, "M009"), "M009");
  const own = addWorktree(project, join(project.container, "M010"), "M010");
  const before = snapshot(project.beside);

  const run = await runDoctor(project, ["orphaned_auto_worktree", "worktree_branch_merged"]);

  assert.deepEqual(snapshot(project.beside), before);
  assert.equal(existsSync(elsewhere), true);
  assertToldOnce(run, "orphaned_auto_worktree", "M009", NOT_OURS);
  assert.equal(existsSync(own), false);
  assert.equal(run.fixes.filter((line) => line.startsWith("removed orphaned worktree") && line.includes("M010")).length, 1);
});

test("doctor keeps a completed milestone's worktree that has the folder name of another milestone", async (t) => {
  const project = makeProject(t);
  addCompleted("M009");
  insertMilestone({ id: "M001", title: "Open", status: "active" });
  const path = addWorktree(project, join(project.container, "M001"), "M009");

  const run = await runDoctor(project, ["orphaned_auto_worktree"]);

  assert.equal(existsSync(join(path, "README.md")), true);
  assertToldOnce(run, "orphaned_auto_worktree", "M009", NOT_OURS);
});

const UNSAVED: Record<string, { change: (path: string) => void; reason: RegExp }> = {
  "a new file": { change: (path) => writeFileSync(join(path, "notes.txt"), "work\n"), reason: UNCOMMITTED },
  "a changed file": { change: (path) => writeFileSync(join(path, "README.md"), "work\n"), reason: UNCOMMITTED },
  "a staged file": {
    change: (path) => { writeFileSync(join(path, "notes.txt"), "work\n"); git(path, "add", "notes.txt"); },
    reason: UNCOMMITTED,
  },
  "a new file and no Git pointer": {
    change: (path) => { writeFileSync(join(path, "notes.txt"), "work\n"); rmSync(join(path, ".git"), { force: true }); },
    reason: UNKNOWN_FILES,
  },
};

for (const [kind, { change, reason }] of Object.entries(UNSAVED)) {
  test(`doctor keeps a completed milestone's worktree with ${kind}`, async (t) => {
    const project = makeProject(t);
    addCompleted("M009");
    const path = addWorktree(project, join(project.container, "M009"), "M009");
    change(path);
    const before = snapshot(path);

    const run = await runDoctor(project, ["orphaned_auto_worktree", "worktree_directory_orphaned"]);

    assert.deepEqual(snapshot(path), before);
    assertToldOnce(run, "orphaned_auto_worktree", "M009", reason);
  });
}

test("doctor reports a worktree as removed only when it is gone", async (t) => {
  const project = makeProject(t);
  addCompleted("M009");
  const path = addWorktree(project, join(project.container, "M009"), "M009");
  git(project.base, "worktree", "lock", path);

  const locked = await runDoctor(project, ["orphaned_auto_worktree"]);
  assert.equal(existsSync(join(path, "README.md")), true);
  assert.deepEqual(locked.fixes.filter((line) => line.startsWith("removed")), []);
  assert.equal(locked.fixes.filter((line) => line.includes("M009")).length, 1);
  assert.deepEqual(locked.issues.filter((issue) => issue.code === "worktree_branch_merged"), [], "it is reported once");

  git(project.base, "worktree", "unlock", path);
  const unlocked = await runDoctor(project, ["orphaned_auto_worktree"]);
  assert.equal(existsSync(path), false);
  assert.equal(unlocked.fixes.filter((line) => line.startsWith("removed") && line.includes("M009")).length, 1);
});

test("doctor keeps a worktree with a submodule, because Git stores the submodule's commits with the worktree", async (t) => {
  const project = makeProject(t);
  addCompleted("M009");
  const path = addWorktree(project, join(project.container, "M009"), "M009");
  const library = join(project.beside, "library");
  git(project.base, "clone", project.base, library);
  git(path, "-c", "protocol.file.allow=always", "submodule", "add", library, "library");
  git(path, "commit", "-m", "add library");
  const before = snapshot(path);

  const run = await runDoctor(project, ["orphaned_auto_worktree"]);

  assert.deepEqual(snapshot(path), before);
  assert.deepEqual(run.fixes.filter((line) => line.startsWith("removed")), []);
  assert.match(run.fixes.find((line) => line.includes("M009")) ?? "", /could not be deleted/);
});

test("doctor repairs an emptied worktree and keeps one with content that is not committed", async (t) => {
  const project = makeProject(t);
  for (const id of ["M001", "M002", "M003"]) {
    insertMilestone({ id, title: id, status: "active" });
    const path = addWorktree(project, join(project.container, id), id);
    if (id === "M002") {
      writeFileSync(join(path, "README.md"), "staged work\n");
      git(path, "add", "README.md");
    }
    if (id === "M003") writeFileSync(join(path, ".env"), "local\n");
    rmSync(join(path, "README.md"));
  }

  const run = await runDoctor(project, ["worktree_empty_with_project_content"]);

  assert.equal(readFileSync(join(project.container, "M001", "README.md"), "utf-8"), "init\n");
  assert.equal(run.fixes.filter((line) => line.startsWith("recreated") && line.includes("M001")).length, 1);
  assert.equal(git(join(project.container, "M002"), "show", ":README.md"), "staged work");
  assertToldOnce(run, "worktree_empty_with_project_content", "M002", UNCOMMITTED);
  assert.equal(readFileSync(join(project.container, "M003", ".env"), "utf-8"), "local\n");
  assertToldOnce(run, "worktree_empty_with_project_content", "M003", /files that Git ignores/);
});

test("the advice for an emptied worktree with changes leads out: once the project files are back, doctor has nothing to repair", async (t) => {
  const project = makeProject(t);
  insertMilestone({ id: "M001", title: "M001", status: "active" });
  const path = addWorktree(project, join(project.container, "M001"), "M001");
  git(path, "rm", "README.md");
  writeFileSync(join(path, ".gitignore"), ".gsd/\nmy rule\n");
  const advice = /save the changes in it and restore its project files first/i;

  const run = await runDoctor(project, ["worktree_empty_with_project_content"]);

  assertToldOnce(run, "worktree_empty_with_project_content", "M001", UNCOMMITTED);
  assert.match(run.issues[0]!.message, advice);
  const stop = formatWorktreeSafetyStopReason({ ok: false, kind: "empty-worktree-with-project-content", reason: "", remediation: "" });
  assert.match(stop, advice);
  git(path, "restore", "--staged", "--worktree", "README.md");
  const again = await runDoctor(project, ["worktree_empty_with_project_content"]);
  assert.deepEqual([again.issues.filter((issue) => issue.code === "worktree_empty_with_project_content"), again.fixes], [[], []]);
  assert.equal(readFileSync(join(path, ".gitignore"), "utf-8"), ".gsd/\nmy rule\n");
});

// ─── Doctor: folders that Git does not list ─────────────────────────────────

test("doctor removes leftover folders that are empty or have a dead Git pointer and keeps those with notes, a live one or a link", async (t) => {
  const project = makeProject(t);
  const { container } = project;
  write(project, join(container, "M001", ".bg-shell", "manifest.json"), "[]\n");
  mkdirSync(join(container, "M002"));
  write(project, join(container, "M003", "notes.txt"));
  write(project, join(container, "M004", ".gsd", "milestones", "M004", "notes.md"));
  write(project, join(container, "M005", ".git"), "gitdir: ../../.git\n");
  write(project, join(container, "M007", ".git"), "gitdir: missing\r\n");
  write(project, join(container, "M008", ".git"), "gitdir: missing");
  link(project, write(project, join(project.beside, "target", "notes.txt")).replace(/.notes\.txt$/, ""), join(container, "M006"));

  const run = await runDoctor(project, ["worktree_directory_orphaned"], "none");

  assert.deepEqual(readdirSync(container).sort(), ["M003", "M004", "M005", "M006"]);
  assert.equal(readFileSync(join(container, "M003", "notes.txt"), "utf-8"), "work\n");
  assert.equal(existsSync(join(container, "M004", ".gsd", "milestones", "M004", "notes.md")), true);
  assert.equal(existsSync(join(project.beside, "target", "notes.txt")), true);
  for (const id of ["M003", "M004", "M005"]) assertToldOnce(run, "worktree_directory_orphaned", id, UNKNOWN_FILES);
  assertToldOnce(run, "worktree_directory_orphaned", "M006", NOT_OURS);
  for (const id of ["M001", "M002", "M007", "M008"]) {
    assert.equal(run.fixes.filter((line) => line.startsWith("removed") && line.includes(id)).length, 1, id);
  }
});

test("doctor does not report an empty folder in use as removed", { skip: ONLY_WINDOWS_HOLDS }, async (t) => {
  const hold = folderHolder(t);
  const project = makeProject(t);
  const path = join(project.container, "M001");
  mkdirSync(path, { recursive: true });
  git(project.base, "branch", "milestone/M001");
  await hold(path);

  const run = await runDoctor(project, ["worktree_directory_orphaned", "worktree_branch_merged"], "none");

  assert.equal(existsSync(path), true);
  assert.equal(run.fixes.length, 1);
  assert.match(run.fixes[0]!, /^kept .*M001: it could not be deleted/);
});

test("a full doctor repair keeps five kinds of folders with work and their branches, and tells each once", async (t) => {
  const project = makeProject(t);
  const { base, container } = project;
  addCompleted("M001", "M002", "M003");
  for (const id of ["M004", "M005", "M006"]) insertMilestone({ id, title: id, status: "active" });
  for (const id of ["M001", "M002", "M003", "M005"]) git(base, "branch", `milestone/${id}`);
  // Folders that Git does not list, each with a merged branch. M002 also has a roadmap, M003 has no files.
  write(project, join(container, "M001", "notes.txt"));
  write(project, join(container, "M002", "notes.txt"));
  write(project, join(base, ".gsd", "milestones", "M002", "M002-ROADMAP.md"), "# M002\n");
  mkdirSync(join(container, "M003"));
  // Worktrees of open milestones: one without its Git pointer, one with a commit on no branch, one with ignored files only.
  const pointerless = addWorktree(project, join(container, "M004"), "M004");
  write(project, join(pointerless, "notes.txt"));
  rmSync(join(pointerless, ".git"));
  const ahead = join(container, "M005");
  git(base, "worktree", "add", "--detach", ahead);
  write(project, join(ahead, "notes.txt"));
  git(ahead, "add", "notes.txt");
  git(ahead, "commit", "-m", "work");
  const emptied = addWorktree(project, join(container, "M006"), "M006");
  write(project, join(emptied, ".env"), "local\n");
  rmSync(join(emptied, "README.md"));
  const kept = ["M001", "M002", "M004", "M005", "M006"];
  const state = (): unknown => kept.map((id) => [snapshot(join(container, id)), git(base, "rev-parse", `milestone/${id}`)]);
  const before = state();

  const report = await runGSDDoctor(base, { fix: true, isolationMode: "worktree" });

  assert.deepEqual(state(), before);
  for (const id of kept) {
    const told = report.issues.filter((issue) => issue.unitId === id && /worktree|branch/.test(issue.code));
    assert.equal(told.length, 1, `${id} is told once: ${JSON.stringify(told)}`);
    assert.match(told[0]!.message, /Doctor keeps it: it (holds|has) /);
    assert.equal(told[0]!.fixable, false, id);
    assert.deepEqual(report.fixesApplied.filter((line) => [join(container, id), `milestone/${id}`, `"${id}"`].some((text) => line.includes(text))), [], id);
  }
  assert.equal(existsSync(join(container, "M003")), false);
  assert.equal(git(base, "branch", "--list", "milestone/M003"), "");
});

test("doctor removes a merged branch whose folder is gone, also with a linked worktrees container", async (t) => {
  const project = makeProject(t);
  addCompleted("M001");
  git(project.base, "branch", "milestone/M001");
  link(project, project.beside, project.container);
  write(project, join(project.base, ".gsd", "milestones", "M001", "M001-ROADMAP.md"), "# M001\n");

  const run = await runDoctor(project, ["stale_milestone_branch"]);

  assert.deepEqual(run.fixes, ["deleted stale branch milestone/M001"]);
});

test("doctor keeps the folders in a worktrees container that is a link", async (t) => {
  const project = makeProject(t);
  mkdirSync(join(project.beside, "M001"));
  link(project, project.beside, project.container);

  const run = await runDoctor(project, ["worktree_directory_orphaned"], "none");

  assert.equal(existsSync(join(project.beside, "M001")), true);
  assertToldOnce(run, "worktree_directory_orphaned", "M001", NOT_OURS);
});

test(
  "doctor knows a listed worktree when the project path has another case",
  { skip: process.platform === "win32" ? false : "path case is ignored only on Windows" },
  async (t) => {
    const project = makeProject(t);
    const path = addWorktree(project, join(project.container, "M001"), "M001");

    const run = await runDoctor({ ...project, base: project.base.toUpperCase() }, ["worktree_directory_orphaned"], "none");

    assert.equal(existsSync(join(path, "README.md")), true);
    assert.deepEqual(run.issues.filter((issue) => issue.code === "worktree_directory_orphaned"), []);

    write(project, join(project.container, "m002", "notes.txt"));
    git(project.base, "branch", "milestone/M002");
    const kept = await runDoctor(project, ["worktree_directory_orphaned", "worktree_branch_merged"], "none");
    assert.equal(existsSync(join(project.container, "m002", "notes.txt")), true);
    assert.equal(kept.linesAbout("Doctor keeps it").length, 1);
  },
);

// ─── Start of auto mode ─────────────────────────────────────────────────────

/** Both passes: the milestone branch still exists, or it is gone. */
for (const branchKept of [true, false]) {
  const pass = branchKept ? "with its branch" : "without its branch";

  test(`the start of auto mode keeps leftover folders with work and removes the others (${pass})`, (t) => {
    const project = makeProject(t);
    const { base, container } = project;
    const ids = ["M001", "M002", "M003", "M004", "M005", "M006", "M007", "M008"];
    addCompleted(...ids);
    for (const id of ids) if (branchKept) git(base, "branch", `milestone/${id}`);
    const checkout = (id: string): string => {
      git(base, "worktree", "add", "--detach", join(container, id));
      return join(container, id);
    };
    write(project, join(container, "M001", "notes.txt"));
    write(project, join(checkout("M002"), "notes.txt"));
    const ahead = checkout("M003");
    write(project, join(ahead, "notes.txt"));
    git(ahead, "add", "notes.txt");
    git(ahead, "commit", "-m", "work");
    git(base, "worktree", "lock", checkout("M004"));
    checkout("M005");
    write(project, join(container, "M007", ".bg-shell", "manifest.json"), "[]\n");
    const clean = checkout("M008");
    link(project, clean, join(container, "M006"));
    const kept = ["M001", "M002", "M003", "M004"].map((id) => snapshot(join(container, id)));

    const result = auditOrphanedMilestoneBranches(base, "worktree");

    assert.deepEqual(["M001", "M002", "M003", "M004"].map((id) => snapshot(join(container, id))), kept);
    assert.equal(lstatSync(join(container, "M006")).isSymbolicLink(), true);
    for (const [id, reason] of [
      ["M001", UNKNOWN_FILES], ["M002", UNCOMMITTED], ["M003", /commits that are on no branch/],
      ["M004", /could not be deleted/], ["M006", NOT_OURS],
    ] as const) {
      const about = result.warnings.filter((warning) => warning.includes(id));
      assert.equal(about.length, 1, `${id} is told once: ${JSON.stringify(result.warnings)}`);
      assert.match(about[0]!, reason);
      assert.deepEqual(result.recovered.filter((line) => line.includes(id)), [], `${id} is not reported as cleaned up`);
    }
    for (const id of ["M005", "M007", "M008"]) {
      assert.equal(existsSync(join(container, id)), false, id);
      assert.equal(result.recovered.filter((line) => line.includes(`worktree directory for ${id}`)).length, 1, id);
      assert.equal(git(base, "branch", "--list", `milestone/${id}`), "", id);
    }
    assert.equal(existsSync(clean), false);
  });

  test(`the start of auto mode keeps folders behind a linked container (${pass})`, (t) => {
    const project = makeProject(t);
    addCompleted("M009");
    if (branchKept) git(project.base, "branch", "milestone/M009");
    git(project.base, "worktree", "add", "--detach", join(project.beside, "M009"));
    link(project, project.beside, project.container);
    const before = snapshot(project.beside);

    const result = auditOrphanedMilestoneBranches(project.base, "worktree");

    assert.deepEqual(snapshot(project.beside), before);
    assert.equal(result.warnings.filter((warning) => warning.includes("M009")).length, 1);
    assert.match(result.warnings.join("\n"), NOT_OURS);
  });
}

test("the start of auto mode goes on after a stored id that names no folder", (t) => {
  const project = makeProject(t);
  addCompleted("..", "M002");
  mkdirSync(join(project.container, "M002"), { recursive: true });
  const before = readdirSync(project.base).sort();

  const result = auditOrphanedMilestoneBranches(project.base, "worktree");

  assert.deepEqual(readdirSync(project.base).sort(), before);
  assert.equal(existsSync(join(project.base, "README.md")), true);
  const about = result.warnings.filter((warning) => warning.includes("milestone .. "));
  assert.equal(about.length, 1);
  assert.match(about[0]!, NOT_OURS);
  assert.equal(existsSync(join(project.container, "M002")), false);
});

// ─── Clean-up of empty worktree folders ─────────────────────────────────────

test("the clean-up of empty folders keeps files in .gsd and tells it once", (t) => {
  const project = makeProject(t);
  const { base, container } = project;
  const notes = write(project, join(container, "M001", ".gsd", "milestones", "notes.md"));
  const history = write(project, join(container, "M002", ".gsd", "doctor-history.jsonl"), JSON.stringify({ ts: new Date().toISOString(), ok: true }) + "\n");
  link(project, project.beside, join(container, "M003", ".gsd"));
  write(project, join(project.beside, "state.txt"));

  const removed = [...pruneEphemeralGhostWorktreeDirectories(base), ...pruneEphemeralGhostWorktreeDirectories(base)];

  assert.deepEqual(removed.map((path) => basename(path)), ["M002", "M003"]);
  assert.equal(existsSync(notes), true);
  assert.equal(existsSync(history), false);
  assert.equal(existsSync(join(project.beside, "state.txt")), true, "the state a linked .gsd leads to is kept");
  const told = peekLogs().filter((entry) => entry.message.includes(join(container, "M001")));
  assert.equal(told.length, 1);
  assert.match(told[0]!.message, UNKNOWN_FILES);
});

test("the clean-up of empty folders keeps a linked container and a linked folder", (t) => {
  const project = makeProject(t);
  mkdirSync(join(project.beside, "M001"));
  mkdirSync(join(project.container, "M002"), { recursive: true });
  link(project, join(project.beside, "M001"), join(project.container, "M003"));
  link(project, project.beside, join(project.base, ".gsd", "worktrees"));

  assert.deepEqual(pruneEphemeralGhostWorktreeDirectories(project.base).map((path) => basename(path)), ["M002"]);

  assert.equal(existsSync(join(project.beside, "M001")), true);
  assert.equal(existsSync(join(project.container, "M003")), true);
});

// ─── Creation ───────────────────────────────────────────────────────────────

test("creation refuses an unusable start point or a branch with a leading dash before it touches a leftover folder", (t) => {
  const project = makeProject(t);
  const { base, container } = project;
  write(project, join(container, "M001", ".bg-shell", "manifest.json"), "[]\n");
  write(project, join(base, ".gsd", "worktrees", "M001", ".bg-shell", "manifest.json"), "[]\n");
  const state = (): unknown => [snapshot(container), snapshot(join(base, ".gsd", "worktrees")), git(base, "for-each-ref")];
  const before = state();

  for (const [opts, named] of [
    [{ startPoint: "--orphan" }, "--orphan"], [{ startPoint: "-f", branch: "milestone/M001" }, "-f"],
    [{ startPoint: "no-such-branch" }, "no-such-branch"],
    [{ branch: "--detach" }, "--detach"], [{ branch: "--detach", startPoint: "main" }, "--detach"], [{ branch: "" }, ""],
  ] as const) {
    assert.throws(
      () => createWorktree(base, "M001", opts),
      (error: Error) => error.message.includes(`"${named}"`),
      JSON.stringify(opts),
    );
    assert.deepEqual(state(), before, JSON.stringify(opts));
  }
});

test("creation accepts a branch, a tag, HEAD~1 and a hash as start point with an older Git", (t) => {
  const project = makeProject(t);
  const { base } = project;
  git(base, "branch", "release/1.2.3");
  git(base, "tag", "v1");
  git(base, "commit", "--allow-empty", "-m", "second");
  useOlderGit(t);

  for (const [index, startPoint] of ["main", "release/1.2.3", "v1", "HEAD~1", git(base, "rev-parse", "HEAD")].entries()) {
    const { path } = createWorktree(base, `M00${index}`, { branch: `milestone/M00${index}`, startPoint });
    assert.equal(git(path, "rev-parse", "HEAD"), git(base, "rev-parse", startPoint), startPoint);
  }
});

test("creation removes leftover folders that are empty or hold only runtime files", (t) => {
  const project = makeProject(t);
  mkdirSync(join(project.container, "M001"), { recursive: true });
  write(project, join(project.container, "M002", ".bg-shell", "manifest.json"), "[]\n");

  for (const name of ["M001", "M002"]) {
    assert.equal(existsSync(join(createWorktree(project.base, name).path, "README.md")), true);
  }
});

/** Leaves only the `.git` file and a runtime file of a worktree, whose record and branch Git no longer has. */
function leaveDeadPointer(project: Project, id: string): string {
  const path = addWorktree(project, join(project.container, id), id);
  rmSync(join(path, "README.md"));
  rmSync(join(path, ".gitignore"));
  rmSync(join(project.base, ".git", "worktrees", id), { recursive: true });
  git(project.base, "branch", "-D", `milestone/${id}`);
  write(project, join(path, ".bg-shell", "manifest.json"), "[]\n");
  return path;
}

test("a folder with only a dead Git pointer is replaced by creation and auto mode, and removed by the check before a unit and the start of auto mode", (t) => {
  const cwd = process.cwd();
  t.after(() => process.chdir(cwd)); // before the hook that removes the cage
  const project = makeProject(t);
  const { base } = project;
  write(project, join(base, ".gsd", "preferences.md"), "## Git\n- isolation: worktree\n");

  leaveDeadPointer(project, "M001");
  assert.equal(existsSync(join(createWorktree(base, "M001").path, "README.md")), true);

  const unitRoot = leaveDeadPointer(project, "M002");
  const result = createWorktreeSafetyModule().validateUnitRoot({
    unitType: "execute-task", unitId: "S01/T01", writeScope: "source-writing", projectRoot: base, unitRoot, milestoneId: "M002", isolationMode: "worktree",
  });
  assert.deepEqual([!result.ok && result.kind, existsSync(unitRoot)], ["worktree-missing", false]);

  const finished = leaveDeadPointer(project, "M003");
  addCompleted("M003");
  assert.deepEqual(auditOrphanedMilestoneBranches(base, "worktree").warnings, []);
  assert.equal(existsSync(finished), false);

  const path = leaveDeadPointer(project, "M004");
  const { enter, told } = makeLifecycle(base);
  assert.equal(enter("M004").ok, true, told.join());
  assert.equal(existsSync(join(path, "README.md")), true);
});

const OTHER_KINDS: Record<string, (project: Project, path: string) => void> = {
  "a folder in place of the doctor history": (project, path) => write(project, join(path, ".gsd", "doctor-history.jsonl", "notes.txt")),
  "a link in place of the doctor history": (project, path) => link(project, project.beside, join(path, ".gsd", "doctor-history.jsonl")),
  "a folder in place of .DS_Store": (project, path) => write(project, join(path, ".DS_Store", "notes.txt")),
  "a file in place of .bg-shell": (project, path) => write(project, join(path, ".bg-shell")),
  "a link in place of .bg-shell": (project, path) => link(project, project.beside, join(path, ".bg-shell")),
};
for (const [kind, arrange] of Object.entries(OTHER_KINDS)) {
  test(`creation stops at a leftover folder with ${kind}`, (t) => {
    const project = makeProject(t);
    const path = join(project.container, "M001");
    arrange(project, path);
    const before = everything(project);

    assert.throws(() => createWorktree(project.base, "M001"), isKept(path));

    assert.deepEqual(everything(project), before);
  });
}

test("creation removes a leftover folder with the runtime files as they are made", (t) => {
  const project = makeProject(t);
  const path = join(project.container, "M001");
  write(project, join(path, ".gsd", "doctor-history.jsonl"), JSON.stringify({ ts: new Date().toISOString(), ok: true }) + "\n");
  write(project, join(path, ".DS_Store"));
  write(project, join(path, ".bg-shell", "manifest.json"), "[]\n");

  assert.equal(existsSync(join(createWorktree(project.base, "M001").path, "README.md")), true);
  assert.equal(existsSync(join(path, ".DS_Store")), false);
});

/** Each gets the folder of M001 and gives the content of its `.git` file, or null when it made the `.git` itself. */
const GIT_ENTRIES_THAT_STAY: Record<string, (project: Project, path: string) => string | null> = {
  "is a folder": (_, path) => { mkdirSync(join(path, ".git")); return null; },
  "is a link": (project, path) => { link(project, project.beside, join(path, ".git")); return null; },
  "is no pointer": () => "my notes\n",
  "names no folder": () => "gitdir: \n",
  "has a second line": () => "gitdir: missing\nmy notes\n",
  "has a second line that a path would swallow": () => "gitdir: a\nx/../gone\n",
  "has a blank second line": () => "gitdir: missing\n\n",
  "has a space after the path": () => "gitdir: missing \n",
  "points to an existing folder": (project) => `gitdir: ${project.beside}\n`,
  "points to an existing folder by a relative path": () => "gitdir: ../../../beside\n",
  "points to a place that cannot be read": () => "gitdir: a\0b\n",
  "is dead, but the folder has notes": (project, path) => { write(project, join(path, "notes.txt")); return "gitdir: missing\n"; },
  "is dead, but the folder has notes in .gsd": (project, path) => { write(project, join(path, ".gsd", "notes.md")); return "gitdir: missing\n"; },
};
for (const [kind, arrange] of Object.entries(GIT_ENTRIES_THAT_STAY)) {
  test(`creation stops at a leftover folder whose .git ${kind}`, (t) => {
    const project = makeProject(t);
    const path = join(project.container, "M001");
    mkdirSync(path, { recursive: true });
    const content = arrange(project, path);
    if (content !== null) write(project, join(path, ".git"), content);
    const before = everything(project);

    assert.throws(() => createWorktree(project.base, "M001"), isKept(path));

    assert.deepEqual(everything(project), before);
  });
}

test("creation stops at a leftover folder whose .git is a link to a dead pointer", (t) => {
  const project = makeProject(t);
  const path = join(project.container, "M001");
  const pointer = write(project, join(project.beside, "pointer"), "gitdir: missing\n");
  mkdirSync(path, { recursive: true });
  if (process.platform === "win32") {
    // A link to a file needs special rights there: an ordinary file for which lstat answers as for a link.
    write(project, join(path, ".git"), "gitdir: missing\n");
    link(project, project.beside, join(project.beside, "link"));
    const real = fs.lstatSync;
    const asLink = real(join(project.beside, "link"));
    t.after(() => {
      Object.assign(fs, { lstatSync: real });
      syncBuiltinESMExports();
    });
    Object.assign(fs, { lstatSync: (at: string, options?: object) => at === join(path, ".git") ? asLink : real(at, options) });
    syncBuiltinESMExports();
  } else symlinkSync(pointer, join(path, ".git"));

  assert.throws(() => createWorktree(project.base, "M001"), isKept(path));

  assert.equal(readFileSync(join(path, ".git"), "utf-8"), "gitdir: missing\n");
});

test("creation stops at a relative Git pointer that is live only from the real place of a linked .gsd", (t) => {
  const project = makeProject(t);
  const { base, beside } = project;
  closeDatabase();
  renameSync(join(base, ".gsd"), join(beside, "state"));
  link(project, join(beside, "state"), join(base, ".gsd"));
  mkdirSync(join(beside, "target"));
  write(project, join(base, ".gsd", "worktrees", "M001", ".git"), "gitdir: ../../../target\n");
  const before = snapshot(beside);

  assert.throws(() => createWorktree(base, "M001"), isKept(join(base, ".gsd", "worktrees", "M001")));

  assert.deepEqual(snapshot(beside), before);
});

test("creation, doctor and auto mode stop at a Git pointer to a network or device path and do not ask for it", async (t) => {
  const cwd = process.cwd();
  t.after(() => process.chdir(cwd)); // before the hook that removes the cage
  const project = makeProject(t);
  write(project, join(project.base, ".gsd", "preferences.md"), "## Git\n- isolation: worktree\n");
  const targets = ["\\\\server.invalid\\share\\gone", "//server.invalid/share/gone", "\\\\?\\C:\\gone", "\\\\.\\C:\\gone", "/\\server.invalid/share/gone"];
  targets.forEach((target, n) => write(project, join(project.container, `M00${n + 1}`, ".git"), `gitdir: ${target}\n`));
  // Answers for such a path by itself, as for a share that is there without the folder. Nothing leaves this process.
  const asked: string[] = [];
  const real = { existsSync: fs.existsSync, lstatSync: fs.lstatSync, statSync: fs.statSync };
  t.after(() => {
    Object.assign(fs, real);
    syncBuiltinESMExports();
  });
  const answer = (name: keyof typeof real, there: unknown) => (at: string, options?: object): unknown => {
    if (!/^[\\/]{2}/.test(String(at))) return (real[name] as (at: string, options?: object) => unknown)(at, options);
    asked.push(`${name} ${at}`);
    return there;
  };
  Object.assign(fs, { existsSync: answer("existsSync", true), lstatSync: answer("lstatSync", undefined), statSync: answer("statSync", undefined) });
  syncBuiltinESMExports();
  const before = snapshot(project.container);
  const { enter } = makeLifecycle(project.base);

  for (const [n, target] of targets.entries()) {
    const path = join(project.container, `M00${n + 1}`);
    assert.throws(() => createWorktree(project.base, basename(path)), isKept(path), target);
    const result = enter(basename(path));
    assert.equal(!result.ok && result.reason, "worktree-folder-kept", target);
  }
  await runDoctor(project, ["worktree_directory_orphaned"]);

  assert.deepEqual(asked, []);
  assert.deepEqual(snapshot(project.container), before);
});

const missingDrive = [..."ZYXWVUTSRQPONM"].find((letter) => process.platform === "win32" && !existsSync(`${letter}:\\`));
test("creation stops at a Git pointer to a drive that is not there", { skip: missingDrive ? false : "needs Windows and a free drive letter" }, (t) => {
  const project = makeProject(t);
  const path = join(project.container, "M001");
  write(project, join(path, ".git"), `gitdir: ${missingDrive}:/project/.git/worktrees/M001\n`);

  assert.throws(() => createWorktree(project.base, "M001"), isKept(path));

  assert.deepEqual(readdirSync(path), [".git"]);
});

/** Files with their link counts and Git's references of the whole project and everything beside it. The open database is left out. */
function everything({ base, beside }: Project): unknown {
  const files = Object.entries({ ...snapshot(base), ...snapshot(beside) }).filter(([path]) => !/gsd\.db|[\\/]\.git[\\/]/.test(path));
  // On Linux a folder counts its subfolders, and Git's prune removes an empty `.git/worktrees`.
  return [files, files.map(([path, content]) => content === "folder" ? 0 : lstatSync(path).nlink), git(base, "for-each-ref"), git(base, "worktree", "list")];
}

/** The message names the folder, what is in it and what to do. */
function isKept(path: string, reason = UNKNOWN_FILES): (error: Error) => boolean {
  return (error) => error.message.includes(`${path} stays where it is: `) && reason.test(error.message)
    && /Save or move the folder away, then try again\.$/.test(error.message);
}

for (const container of [".gsd-worktrees", ".gsd/worktrees"]) {
  test(`creation stops at a leftover folder with files, changes nothing, and works once it is moved away (${container})`, (t) => {
    const project = makeProject(t);
    const { base, beside } = project;
    const path = join(base, container, "M001");
    write(project, join(path, "notes.txt"), "keep me\n");
    write(project, join(path, ".gsd-quarantine.json"), "my own file\n");
    linkSync(write(project, join(beside, "shared.txt"), "shared\n"), join(path, "shared.txt"));
    write(project, join(base, ".gsd-worktrees", "M002", ".bg-shell", "manifest.json"), "[]\n");
    const before = everything(project);

    for (let attempt = 0; attempt < 2; attempt++) {
      assert.throws(() => createWorktree(base, "M001", { branch: "milestone/M001" }), isKept(path));
      assert.deepEqual(everything(project), before);
    }

    renameSync(path, join(beside, "saved"));
    assert.equal(existsSync(join(createWorktree(base, "M001", { branch: "milestone/M001" }).path, "README.md")), true);
    assert.equal(readFileSync(join(beside, "saved", "notes.txt"), "utf-8"), "keep me\n");
  });
}

test("creation looks at both containers before it removes an empty folder", (t) => {
  const project = makeProject(t);
  mkdirSync(join(project.base, ".gsd", "worktrees", "M001"), { recursive: true });
  write(project, join(project.container, "M001", "notes.txt"));
  const before = everything(project);

  assert.throws(() => createWorktree(project.base, "M001"), isKept(join(project.container, "M001")));

  assert.deepEqual(everything(project), before);
});

test("creation stops at a link to a worktree of this project", (t) => {
  const project = makeProject(t);
  const path = join(project.container, "M001");
  link(project, addWorktree(project, join(project.beside, "M001"), "M001"), path);
  const before = everything(project);

  assert.throws(() => createWorktree(project.base, "M001"), isKept(path, NOT_OURS));

  assert.deepEqual(everything(project), before);
});

test("creation stops in the project it is called for, also when GSD_PROJECT_ROOT names another one", (t) => {
  const project = makeProject(t);
  const other = join(project.beside, "other");
  git(project.base, "clone", project.base, other);
  mkdirSync(join(other, ".gsd"));
  link(project, join(other, ".gsd"), join(project.base, ".gsd", "quarantine"));
  write(project, join(project.container, "M001", "notes.txt"));
  setEnv(t, { GSD_PROJECT_ROOT: other });
  const before = everything(project);

  assert.throws(() => createWorktree(project.base, "M001"), /stays where it is/);

  assert.deepEqual(everything(project), before);
});

test("creation stops before the clean-up when the detected main branch cannot be used", (t) => {
  const project = makeProject(t);
  const { base, container } = project;
  git(base, "branch", "milestone/M002");
  write(project, join(container, "M001", ".bg-shell", "manifest.json"), "[]\n");
  for (const branch of ["missing", "--list"]) {
    git(base, "symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${branch}`);
    const before = everything(project);
    for (const opts of [{}, { branch: "milestone/M001", reuseExistingBranch: true }]) {
      assert.throws(() => createWorktree(base, "M001", opts), (error: Error) => error.message.startsWith(`"${branch}" cannot be used as a start point.`));
    }
    assert.deepEqual(everything(project), before);
  }

  const { path } = createWorktree(base, "M002", { branch: "milestone/M002", reuseExistingBranch: true });
  assert.equal(existsSync(join(path, "README.md")), true, "an existing branch needs no start point");
});

// ─── The ways into creation ─────────────────────────────────────────────────

function makeLifecycle(base: string): { session: AutoSession; enter(id: string): EnterResult; told: string[] } {
  const session = new AutoSession();
  session.basePath = session.originalBasePath = base;
  const told: string[] = [];
  const lifecycle = new WorktreeLifecycle(session, {
    gitServiceFactory: () => ({}) as ReturnType<WorktreeLifecycleDeps["gitServiceFactory"]>,
    worktreeProjection: new WorktreeStateProjection(),
    mergeMilestone: () => ({ pushed: false, codeFilesChanged: false }),
  });
  return { session, enter: (id) => lifecycle.enterMilestone(id, { notify: (message) => { told.push(message); } }), told };
}

/** The checkout of another project, locked and with a new file, reached through a link at the worktree's place. */
function linkForeignCheckout(project: Project, id: string): string {
  const other = join(project.beside, "other");
  git(project.base, "clone", project.base, other);
  const checkout = join(project.beside, id);
  git(other, "worktree", "add", "--detach", checkout);
  git(other, "worktree", "lock", checkout);
  write(project, join(checkout, "notes.txt"));
  link(project, checkout, join(project.container, id));
  return checkout;
}

for (const [kind, arrange] of Object.entries({
  "notes": (project: Project) => write(project, join(project.container, "M001", "notes.txt")),
  "notes in .gsd": (project: Project) => write(project, join(project.container, "M001", ".gsd", "notes.md")),
  "a dead Git pointer and notes in place of the doctor history": (project: Project) => {
    write(project, join(project.container, "M001", ".git"), "gitdir: ../missing\n");
    write(project, join(project.container, "M001", ".gsd", "doctor-history.jsonl", "notes.txt"));
  },
  "a checkout that Git no longer lists": (project: Project) => {
    write(project, join(addWorktree(project, join(project.container, "M001"), "M001"), "notes.txt"));
    rmSync(join(project.base, ".git", "worktrees", "M001"), { recursive: true });
  },
  "a link to a checkout of another project": (project: Project) => linkForeignCheckout(project, "M001"),
})) {
  test(`auto mode stops at a leftover folder with ${kind}, tells it once and does not go on in the project folder`, (t) => {
    const cwd = process.cwd();
    t.after(() => process.chdir(cwd)); // before the hook that removes the cage
    const project = makeProject(t);
    write(project, join(project.base, ".gsd", "preferences.md"), "## Git\n- isolation: worktree\n");
    arrange(project);
    const path = join(project.container, "M001");
    const kept = (): unknown => [snapshot(project.container), snapshot(project.beside), git(project.base, "branch", "--show-current")];
    const before = kept();
    const { session, enter, told } = makeLifecycle(project.base);

    for (let start = 1; start <= 2; start++) {
      const result = enter("M001");
      assert.equal(result.ok, false);
      assert.equal(!result.ok && result.reason, "worktree-folder-kept");
      assert.equal(told.length, start, "each start tells it once");
      assert.ok(told[start - 1]!.startsWith(`Worktree folder ${path} stays where it is: it `), told[start - 1]);
      assert.match(autoResumeEnterFailureStop(result, "M001")?.notify ?? "", /^Cannot resume milestone M001/);
      assert.equal(session.isolationDegraded, false);
      assert.equal(session.basePath, project.base);
      assert.deepEqual(kept(), before);
    }

    assert.equal(enter("M002").ok, true, "another milestone goes on");
    assert.equal(existsSync(join(project.container, "M002", "README.md")), true);
  });
}

for (const [kind, reason] of Object.entries({
  "with notes that Git no longer lists": UNKNOWN_FILES,
  "of another project behind a linked folder": /it leads to another folder/,
  "of another project behind a linked container": /it leads to another folder/,
})) {
  test(`the check before a unit keeps a checkout ${kind}`, (t) => {
    const project = makeProject(t);
    if (kind.startsWith("with notes")) {
      write(project, join(addWorktree(project, join(project.container, "M001"), "M001"), "notes.txt"));
      rmSync(join(project.base, ".git", "worktrees", "M001"), { recursive: true });
      git(project.base, "branch", "-D", "milestone/M001");
    } else if (kind.endsWith("folder")) linkForeignCheckout(project, "M001");
    else {
      git(project.base, "clone", project.base, join(project.beside, "other"));
      git(join(project.beside, "other"), "worktree", "add", "--detach", join(project.beside, "M001"));
      link(project, project.beside, project.container);
    }
    const path = join(project.container, "M001");
    const before = everything(project);

    const result = createWorktreeSafetyModule().validateUnitRoot({
      unitType: "execute-task", unitId: "S01/T01", writeScope: "source-writing", projectRoot: project.base, unitRoot: path,
      milestoneId: "M001", isolationMode: "worktree",
    });

    assert.deepEqual(everything(project), before);
    assert.equal(!result.ok && result.kind, "worktree-unregistered");
    assert.ok(!result.ok && isKept(path, reason)(new Error(result.reason)), JSON.stringify(result));
    assert.match(!result.ok ? result.remediation : "", /^Save what you need/);
  });
}

test("a stop at a leftover folder does not move the milestone branch, and creation after it does", (t) => {
  const cwd = process.cwd();
  t.after(() => process.chdir(cwd)); // before the hook that removes the cage
  const project = makeProject(t);
  const { base, beside, container } = project;
  write(project, join(base, ".gsd", "preferences.md"), "## Git\n- isolation: worktree\n");
  for (const id of ["M001", "M002"]) {
    git(base, "branch", `milestone/${id}`);
    write(project, join(container, id, "notes.txt"));
  }
  git(base, "commit", "--allow-empty", "-m", "next");
  const state = (): unknown => [snapshot(container), git(base, "for-each-ref")];
  const before = state();
  const { enter } = makeLifecycle(base);

  const result = enter("M001");
  assert.equal(!result.ok && result.reason, "worktree-folder-kept");
  assert.throws(() => _createMilestoneWorktree(base, "M002"), isKept(join(container, "M002")));
  assert.deepEqual(state(), before);

  for (const id of ["M001", "M002"]) renameSync(join(container, id), join(beside, id));
  _createMilestoneWorktree(base, "M002");
  assert.equal(enter("M001").ok, true);
  for (const id of ["M001", "M002"]) assert.equal(git(base, "rev-parse", `milestone/${id}`), git(base, "rev-parse", "main"), id);
});

test("doctor does not remove an emptied worktree when the second container holds a leftover with files", async (t) => {
  const project = makeProject(t);
  insertMilestone({ id: "M001", title: "M001", status: "active" });
  const path = addWorktree(project, join(project.base, ".gsd", "worktrees", "M001"), "M001");
  rmSync(join(path, "README.md"));
  write(project, join(project.container, "M001", ".gsd", "notes.md"));
  const before = everything(project);

  const run = await runDoctor(project, ["worktree_empty_with_project_content"]);

  assert.deepEqual(everything(project), before);
  assert.deepEqual(run.fixes.filter((line) => line.includes("worktree")), [`failed to recreate empty worktree ${path}`]);
});

/** Uses a program as worker that only writes down the folder it runs in. Returns the file it writes. */
function useTestWorker(t: TestContext, project: Project): string {
  const started = join(project.beside, "worker-started");
  const program = write(project, join(project.beside, "worker.cjs"), `require("node:fs").writeFileSync(${JSON.stringify(started)}, process.cwd());\n`);
  setEnv(t, { GSD_BIN_PATH: program, GSD_PARALLEL_WORKER: undefined });
  return started;
}

test("parallel milestones: one with a leftover folder is refused, gets no worker, and the other one starts", async (t) => {
  const project = makeProject(t);
  const started = useTestWorker(t, project);
  t.after(() => resetOrchestrator());
  write(project, join(project.container, "M001", "notes.txt"));
  const before = snapshot(join(project.container, "M001"));

  const alone = await startParallel(project.base, ["M001"], undefined);
  assert.deepEqual(alone.started, []);
  assert.deepEqual(alone.errors.map(({ mid }) => mid), ["M001"]);
  assert.ok(isKept(join(project.container, "M001"))(new Error(alone.errors[0]!.error)), alone.errors[0]!.error);
  assert.deepEqual(getWorkerStatuses(), []);

  const both = await startParallel(project.base, ["M001", "M002"], undefined);
  assert.deepEqual([both.started, both.errors.map(({ mid }) => mid)], [["M002"], ["M001"]]);
  assert.deepEqual(getWorkerStatuses().map(({ milestoneId }) => milestoneId), ["M002"]);
  for (let waited = 0; !existsSync(started) && waited < 100; waited++) await new Promise((done) => setTimeout(done, 100));
  assert.equal(readFileSync(started, "utf-8").endsWith("M002"), true, "the only worker runs in the other worktree");
  await stopParallel(project.base);

  assert.deepEqual(snapshot(join(project.container, "M001")), before);
});

for (const kind of ["leftover folder", "checkout without its .git file"]) test(`parallel slices: one with a ${kind} is refused, gets no worker, and its folder stays`, async (t) => {
  const project = makeProject(t);
  const started = useTestWorker(t, project);
  t.after(() => resetSliceOrchestrator());
  insertMilestone({ id: "M001", title: "M001", status: "active" });
  for (const id of ["S01", "S02"]) write(project, join(project.base, ".gsd", "milestones", "M001", "slices", id, `${id}-PLAN.md`), "# Plan\n");
  if (kind !== "leftover folder") rmSync(join(createWorktree(project.base, "M001-S01", { branch: "slice/M001/S01" }).path, ".git"));
  write(project, join(project.container, "M001-S01", "notes.txt"));
  const before = everything(project);

  const alone = await startSliceParallel(project.base, "M001", [{ id: "S01" }]);
  assert.deepEqual([alone.started, alone.errors.map(({ sid }) => sid)], [[], ["S01"]]);
  assert.ok(isKept(join(project.container, "M001-S01"))(new Error(alone.errors[0]!.error)), alone.errors[0]!.error);
  assert.deepEqual(everything(project), before);
  assert.equal(existsSync(started), false);

  await startSliceParallel(project.base, "M001", [{ id: "S01" }, { id: "S02" }]);
  for (let waited = 0; !existsSync(started) && waited < 100; waited++) await new Promise((done) => setTimeout(done, 100));
  assert.equal(readFileSync(started, "utf-8").endsWith("M001-S02"), true, "the only worker runs in the other worktree");
  assert.equal(readFileSync(join(project.container, "M001-S01", "notes.txt"), "utf-8"), "work\n");
});

// ─── Git cannot list the worktrees ──────────────────────────────────────────

/** Lets `git worktree list` fail while `fails` says so. */
function failWorktreeList(t: TestContext, fails: (calls: string[][]) => boolean): void {
  const calls: string[][] = [];
  const real = childProcess.execFileSync;
  t.after(() => {
    childProcess.execFileSync = real;
    syncBuiltinESMExports();
  });
  childProcess.execFileSync = ((file: string, args: string[], options: object) => {
    if (file === "git") {
      calls.push(args);
      if (args.slice(0, 2).join(" ") === "worktree list" && fails(calls)) throw new Error("fatal: cannot read the list");
    }
    return real(file, args, options);
  }) as typeof real;
  syncBuiltinESMExports();
}

test("doctor keeps a locked worktree when the list fails after the refused removal", async (t) => {
  const project = makeProject(t);
  addCompleted("M009");
  const path = addWorktree(project, join(project.container, "M009"), "M009");
  write(project, join(path, ".env"), "local\n");
  git(project.base, "worktree", "lock", path);
  const before = snapshot(path);
  let failures = 0;
  failWorktreeList(t, (calls) => calls.some((args) => args[1] === "remove") && failures++ === 0);

  const report = await runGSDDoctor(project.base, { fix: true, isolationMode: "worktree" });

  assert.ok(failures > 0, "the list failed once");
  assert.deepEqual(snapshot(path), before);
  assert.deepEqual(report.fixesApplied.filter((line) => /^(removed|deleted).*M009/.test(line)), []);
});

test("an empty folder stays when the native engine fails to list the worktrees", (t) => {
  const project = makeProject(t);
  const path = join(project.container, "M001");
  mkdirSync(path, { recursive: true });
  // The engine is chosen once per process, so a stand-in for it needs a process of its own.
  const program = `
    globalThis.require = () => ({ gitCurrentBranch() {}, gitHasChanges() {}, gitWorktreeList() { throw new Error("cannot read the list"); } });
    const { removeWorktreeFolder } = await import(${JSON.stringify(new URL("../worktree-manager.ts", import.meta.url).href)});
    console.log(removeWorktreeFolder(...${JSON.stringify([project.base, "M001", path])}));`;
  const told = execFileSync(process.execPath, [
    "--import", new URL("./resolve-ts.mjs", import.meta.url).href, "--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", program,
  ], { encoding: "utf-8", env: { ...process.env, GSD_ENABLE_NATIVE_GSD_GIT: "1" } });

  assert.equal(told.trim(), "Git could not list the worktrees");
  assert.equal(existsSync(path), true);
});

test("creation, doctor, the start audit and the clean-up of empty folders keep an empty folder and a clean worktree while Git cannot list the worktrees", async (t) => {
  const project = makeProject(t);
  const { base, container } = project;
  addCompleted("M001", "M002");
  mkdirSync(join(container, "M001"), { recursive: true });
  git(base, "worktree", "add", "--detach", join(container, "M002"));
  const state = (): unknown => [snapshot(container), git(base, "for-each-ref"), git(base, "worktree", "list")];
  const before = state();
  let failing = true;
  failWorktreeList(t, () => failing);

  assert.throws(() => createWorktree(base, "M001"), isKept(join(container, "M001"), /Git could not list the worktrees/));
  const doctor = await runDoctor(project, ["worktree_directory_orphaned", "orphaned_auto_worktree", "worktree_branch_merged"]);
  assert.deepEqual(doctor.issues.filter((issue) => issue.code === "worktree_directory_orphaned"), []);
  const audit = auditOrphanedMilestoneBranches(base, "worktree");
  assert.deepEqual(pruneEphemeralGhostWorktreeDirectories(base), []);

  failing = false;
  assert.deepEqual(state(), before);
  for (const id of ["M001", "M002"]) {
    assert.equal(audit.warnings.filter((line) => line.includes(id) && line.includes("Git could not list the worktrees")).length, 1, id);
  }
});

test("creation and clean-up work for the names in use", async (t) => {
  const project = makeProject(t);
  git(project.base, "branch", "release/1.2.3");
  for (const name of NAMES_IN_USE) {
    const { path } = createWorktree(project.base, name, { branch: `milestone/${name}`, startPoint: "release/1.2.3" });
    assert.equal(existsSync(join(path, "README.md")), true, name);
  }
  createWorktree(project.base, "M001-S01", { branch: "slice/M001/S01", startPoint: git(project.base, "rev-parse", "HEAD") });
  addCompleted(...NAMES_IN_USE);

  const run = await runDoctor(project, ["orphaned_auto_worktree"]);

  assert.deepEqual(readdirSync(project.container), ["M001-S01"]);
  assert.equal(run.fixes.filter((line) => line.startsWith("removed")).length, NAMES_IN_USE.length);
});

test("clean-up works when .gsd as a whole is a link", async (t) => {
  const project = makeProject(t);
  const { cage, base } = project;
  closeDatabase();
  renameSync(join(base, ".gsd"), join(cage, "state"));
  link(project, join(cage, "state"), join(base, ".gsd"));
  approvedProject(base);
  openDatabase(join(base, ".gsd", "gsd.db"));
  addCompleted("M004", "M005");
  addWorktree(project, join(base, ".gsd", "worktrees", "M004"), "M004");
  mkdirSync(join(base, ".gsd", "worktrees", "M005"));

  await runDoctor(project, ["orphaned_auto_worktree"]);
  assert.equal(existsSync(join(cage, "state", "worktrees", "M004")), false);
  const result = auditOrphanedMilestoneBranches(base, "worktree");
  assert.equal(existsSync(join(cage, "state", "worktrees", "M005")), false);
  assert.deepEqual(result.warnings, []);
});

// ─── Branch names and start points in Git calls ─────────────────────────────

test("a branch or start point with a leading dash is refused by name and changes nothing", (t) => {
  const project = makeProject(t);
  const { base, container } = project;
  git(base, "checkout", "-b", "topic");
  write(project, join(base, "topic.txt"));
  git(base, "add", "topic.txt");
  git(base, "commit", "-m", "topic");
  git(base, "checkout", "main");
  git(base, "branch", "--set-upstream-to=topic"); // what Git merges when it gets no branch name
  writeFileSync(join(base, "README.md"), "not committed\n");
  const state = (): unknown => [
    git(base, "for-each-ref"), git(base, "status", "--porcelain"), git(base, "branch", "--show-current"),
    git(base, "worktree", "list"), readFileSync(join(base, "README.md"), "utf-8"),
  ];
  const before = state();
  const path = join(container, "M001");
  const gitCalls = useOlderGit(t);
  const calls: [string, () => unknown][] = [
    ["-f", () => nativeCheckoutBranch(base, "-f")],
    ["--detach", () => nativeCheckoutBranch(base, "--detach")],
    ["--force", () => nativeBranchDelete(base, "--force")],
    ["--list", () => nativeBranchForceReset(base, "topic", "--list")],
    ["--list", () => nativeBranchForceReset(base, "--list", "main")],
    ["-d", () => nativeUpdateRef(base, "refs/heads/topic", "-d")],
    ["--stdin", () => nativeUpdateRef(base, "--stdin", "main")],
    ["--orphan", () => nativeWorktreeAdd(base, path, "milestone/M001", true, "--orphan")],
    ["--detach", () => nativeWorktreeAdd(base, path, "--detach")],
    ["--ff", () => nativeMergeSquash(base, "--ff")],
    ["--ff", () => nativeMergeRegular(base, "--ff")],
    ["--detach", () => nativeCheckoutNewBranch(base, "--detach")],
    ["--hard", () => nativeResetSoft(base, "--hard")],
  ];
  for (const [value, call] of calls) {
    assert.throws(call, (error: Error) => error.message.startsWith(`"${value}" cannot be used as `), `${value} in ${call}`);
    assert.deepEqual(gitCalls.filter((args) => args.includes(value)), [], `${value} in ${call}`);
    assert.deepEqual(state(), before, `${value} in ${call}`);
  }
});

test("reading history with a leading dash finds nothing and asks Git nothing", (t) => {
  const project = makeProject(t);
  const { base } = project;
  const files = readdirSync(base).sort();
  const gitCalls = useOlderGit(t);

  for (const [from, to] of [["--output=out.txt", "main"], ["main", "--output=out.txt"], ["--all", "main"], ["main", "--all"]] as const) {
    assert.equal(nativeCommitCountBetween(base, from, to), 0);
    assert.equal(nativeDiffStat(base, from, to).summary, "");
    assert.deepEqual(nativeDiffNameStatus(base, from, to), []);
    assert.deepEqual(nativeDiffNameStatus(base, from, to, undefined, true), []);
    assert.deepEqual(nativeDiffNumstat(base, from, to), []);
    assert.deepEqual(nativeDiffNumstat(base, from, to, true), []);
    assert.equal(nativeDiffContent(base, from, to, undefined, undefined, true), "");
    assert.deepEqual(nativeLogOneline(base, from, to), []);
    assert.equal(nativeIsAncestor(base, from, to), false);
  }
  for (const value of ["--output=out.txt", "--all"]) {
    assert.equal(nativeCommitSubject(base, value), "");
    assert.equal(nativeLastCommitEpoch(base, value), 0);
    assert.equal(nativeUnpushedCount(base, value), -1);
  }

  assert.deepEqual(gitCalls, []);
  assert.deepEqual(readdirSync(base).sort(), files);
});

test("reading history and changing branches work for ordinary names, also with an older Git", (t) => {
  const project = makeProject(t);
  const { base } = project;
  useOlderGit(t);
  for (const branch of ["feature/foo", "release/1.2.3", "_foo"]) {
    git(base, "branch", branch);
    nativeCheckoutBranch(base, branch);
    write(project, join(base, "file.txt"), `${branch}\n`);
    git(base, "add", "file.txt");
    git(base, "commit", "-m", `work on ${branch}`);

    assert.equal(nativeCommitCountBetween(base, "main", branch), 1);
    assert.equal(nativeDiffStat(base, "main", branch).filesChanged, 1);
    assert.deepEqual(nativeDiffNameStatus(base, "main", branch), [{ status: "A", path: "file.txt" }]);
    assert.deepEqual(nativeDiffNameStatus(base, "main", branch, "file.txt", true), [{ status: "A", path: "file.txt" }]);
    assert.deepEqual(nativeDiffNumstat(base, "main", branch), [{ added: 1, removed: 0, path: "file.txt" }]);
    assert.match(nativeDiffContent(base, "main", branch, undefined, ".gsd/", true), /\+/);
    assert.equal(nativeLogOneline(base, "main", branch).length, 1);
    assert.equal(nativeCommitSubject(base, branch), `work on ${branch}`);
    assert.equal(nativeIsAncestor(base, "main", branch), true);
    assert.equal(nativeIsAncestor(base, branch, "main"), false);
    assert.ok(nativeLastCommitEpoch(base, branch) > 0);
    assert.equal(nativeUnpushedCount(base, branch), 2);

    nativeCheckoutBranch(base, "main");
    assert.equal(nativeMergeSquash(base, branch).success, true);
    git(base, "reset", "--hard");
    assert.equal(nativeMergeRegular(base, branch).success, true);
    git(base, "merge", "--abort");
    nativeUpdateRef(base, "refs/heads/copy", branch);
    nativeBranchForceReset(base, "copy", "main");
    assert.equal(git(base, "rev-parse", "copy"), git(base, "rev-parse", "main"));
    nativeBranchDelete(base, "copy");
    nativeBranchDelete(base, branch);
  }
  assert.equal(git(base, "branch", "--format=%(refname:short)"), "main");
});
