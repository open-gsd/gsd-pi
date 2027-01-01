// gsd-pi — When GSD does not use the `.gsd` of a project, and what it says.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { describe, test } from "node:test";

import { decideProjectTrust, projectTrustFlag } from "../../../shared/project-trust.ts";
import { saveActivityLog } from "../activity-log.ts";
import { debugLog, disableDebug, enableDebug } from "../debug-logger.ts";
import { createDebugSession } from "../debug-session-store.ts";
import { EXEC_DEFAULTS, runExecSandbox } from "../exec-sandbox.ts";
import { openWorkflowDatabase } from "../db-workspace.ts";
import { closeDatabase, insertMilestone } from "../gsd-db.ts";
import { RUNTIME_EXCLUSION_PATHS } from "../git-service.ts";
import { GSD_RUNTIME_PATTERNS } from "../gitignore.ts";
import { _clearGsdRootCache, gsdRoot, ProjectStateError, projectStateProblem, resolveGsdPathContract } from "../paths.ts";
import { clearGSDPreferencesCache, loadEffectiveGSDPreferences, loadProjectGSDPreferences } from "../preferences.ts";
import { emitJournalEvent } from "../journal.ts";
import { _resetNotificationStore, appendNotification, initNotificationStore } from "../notification-store.ts";
import { appendWorkerLog } from "../parallel-orchestrator.ts";
import { writePhaseAnchor } from "../phase-anchor.ts";
import { managedDirectories, reservedDirectories, reservedNames } from "../projection-path-policy.ts";
import { ensureGsdSymlink } from "../repo-identity.ts";
import { writeReportSnapshot } from "../reports.ts";
import { recordToolCall, resetEvidence, saveEvidenceToDisk } from "../safety/evidence-collector.ts";
import { acquireSessionLock, releaseSessionLock } from "../session-lock.ts";
import { appendSliceWorkerLog } from "../slice-parallel-orchestrator.ts";
import { isOwnStateEntry } from "../state-folder.ts";
import { writeUnitRuntimeRecord } from "../unit-runtime.ts";
import { validateDirectory } from "../validate-directory.ts";
import { writeManifestAndFlush } from "../workflow-manifest.ts";
import { approvedProject, refusedProject } from "./helpers/approved-project.ts";
import { contents, forgetDecisions, git, linkFolder, makeLinkedState, setEnv, writeRepoMeta } from "./helpers/linked-state.ts";

const rootText = (target: string) =>
  `\`.gsd\` is a link to \`${target}\`, a different folder than GSD selected for this project. GSD uses it only with your yes for the project files: ` +
  "answer with `/trust`, or put `--approve` before the command for one run. A yes moves no data. " +
  "To use a real folder, first copy the state into it, then put it in the place of the link.";
const entryText = (name: string, kind = "folder") =>
  `\`.gsd/${name}\` is a link. GSD keeps its own files inside the project's \`.gsd\` folder. ` +
  `Put the real ${kind} in its place. To keep the state on another disk, link the whole \`.gsd\` folder.`;

/** GSD does not use the state of `folder`: every way to it stops with `text`. */
function assertNotUsed(folder: string, text: string): void {
  _clearGsdRootCache();
  assert.equal(projectStateProblem(folder), text);
  for (const use of [gsdRoot, resolveGsdPathContract, openWorkflowDatabase]) {
    assert.throws(() => use(folder), (error: unknown) => error instanceof ProjectStateError && error.message === text, use.name);
  }
  const checked = validateDirectory(folder);
  assert.deepEqual([checked.safe, checked.severity, checked.reason], [false, "blocked", text]);
}

describe("a .gsd link that needs a yes", () => {
  test("is not used without an answer, and its target stays as it is", (t) => {
    const { project, outside } = makeLinkedState(t);
    writeFileSync(join(outside, "PREFERENCES.md"), "---\nmodels:\n  research: a/b\n---\n");
    const before = contents(outside);
    linkFolder(join(project, ".gsd"), outside);
    assertNotUsed(project, rootText(outside));
    decideProjectTrust({ folder: project, agentDir: join(outside, "..", "home", "agent") });
    assertNotUsed(project, rootText(outside));
    assert.equal(loadProjectGSDPreferences(project), null);
    assert.equal(loadEffectiveGSDPreferences(project), null);
    assert.deepEqual(contents(outside), before);
  });

  test("is not used from a subfolder of the project either", (t) => {
    const { project, outside } = makeLinkedState(t);
    linkFolder(join(project, ".gsd"), outside);
    const part = join(project, "part");
    mkdirSync(part);
    assertNotUsed(part, rootText(outside));
    // A subfolder can have its own link.
    unlinkSync(join(project, ".gsd"));
    mkdirSync(join(project, ".gsd"));
    linkFolder(join(part, ".gsd"), outside);
    assertNotUsed(part, rootText(outside));
  });

  test("is used with a yes, and no longer after a no", (t) => {
    const { project, outside } = makeLinkedState(t);
    writeFileSync(join(outside, "PREFERENCES.md"), "---\nmodels:\n  research: a/b\n---\n");
    linkFolder(join(project, ".gsd"), outside);
    approvedProject(project);
    assert.equal(projectStateProblem(project), undefined);
    assert.equal(realpathSync.native(gsdRoot(project)), outside);
    clearGSDPreferencesCache();
    assert.ok(loadProjectGSDPreferences(project));
    // The paths are in the cache now. The answer still counts each time.
    refusedProject(project);
    assert.throws(() => gsdRoot(project), ProjectStateError);
    assert.throws(() => resolveGsdPathContract(project), ProjectStateError);
  });

  test("is not used with a yes for the commands only", (t) => {
    const { home, project, outside } = makeLinkedState(t);
    linkFolder(join(project, ".gsd"), outside);
    decideProjectTrust({ folder: project, agentDir: join(home, "agent"), flag: projectTrustFlag({ approveFor: `commands:${project}` }) });
    assertNotUsed(project, rootText(outside));
  });

  test("also counts in a worktree of GSD, where the project has to have the yes", (t) => {
    const { project, outside } = makeLinkedState(t);
    linkFolder(join(project, ".gsd"), outside);
    const worktree = join(project, ".gsd-worktrees", "M001");
    git(project, "worktree", "add", "-q", "--detach", worktree);
    linkFolder(join(worktree, ".gsd"), outside);
    assertNotUsed(worktree, rootText(outside));
    approvedProject(project);
    assert.equal(projectStateProblem(worktree), undefined);
  });

  test("in a worktree of GSD whose project has a real folder", (t) => {
    const { project, outside } = makeLinkedState(t);
    mkdirSync(join(project, ".gsd"));
    const worktree = join(project, ".gsd-worktrees", "M001");
    git(project, "worktree", "add", "-q", "--detach", worktree);
    linkFolder(join(worktree, ".gsd"), outside);
    assertNotUsed(worktree, rootText(outside));
    assert.equal(projectStateProblem(project), undefined);
    approvedProject(project);
    assert.equal(projectStateProblem(worktree), undefined);
  });

  for (const saved of [false, true]) {
    const give = (home: string, folder: string) => {
      if (!saved) return void approvedProject(folder);
      mkdirSync(join(home, "agent"));
      writeFileSync(join(home, "agent", "trust.json"), JSON.stringify({ [folder]: true }));
    };
    const answer = saved ? "a saved yes" : "a yes for this run";

    test(`in a repository inside a worktree of GSD, ${answer} for the project does not count`, (t) => {
      const { home, project, outside } = makeLinkedState(t);
      mkdirSync(join(project, ".gsd"));
      const worktree = join(project, ".gsd-worktrees", "M001");
      git(project, "worktree", "add", "-q", "--detach", worktree);
      const part = join(worktree, "vendor", "part");
      linkFolder(join(part, ".gsd"), outside);
      give(home, project);
      assert.equal(projectStateProblem(part), undefined, "a plain folder of the worktree belongs to the project");
      git(part, "init", "-q", "-b", "main");
      assertNotUsed(part, rootText(outside));
      assert.equal(projectStateProblem(worktree), undefined);
    });

    test(`in a repository that only the copy of a subagent has, ${answer} for the folder in the project does not count`, (t) => {
      const { home, project, outside } = makeLinkedState(t);
      const app = join(project, "app");
      mkdirSync(join(app, ".gsd"), { recursive: true });
      const copy = join(home, "wt", Buffer.from(project).toString("base64url"), "task-1");
      git(project, "worktree", "add", "-q", "--detach", copy);
      const part = join(copy, "app");
      give(home, app);
      for (const target of [outside, join(app, ".gsd")]) {
        linkFolder(join(part, ".gsd"), target);
        _clearGsdRootCache();
        assert.equal(projectStateProblem(part), undefined, "a plain folder of the copy counts as the one in the project");
        git(part, "init", "-q", "-b", "main");
        assertNotUsed(part, rootText(target));
        // A repository that the project has too counts as the one in the project.
        git(app, "init", "-q", "-b", "main");
        _clearGsdRootCache();
        assert.equal(projectStateProblem(part), undefined);
        for (const folder of [app, part]) rmSync(join(folder, ".git"), { recursive: true });
        unlinkSync(join(part, ".gsd"));
      }
    });
  }

  test("names the target in the project and one that does not exist", (t) => {
    const { top, project } = makeLinkedState(t);
    const inside = join(project, "src");
    mkdirSync(inside);
    linkFolder(join(project, ".gsd"), inside);
    assertNotUsed(project, rootText(inside));
    unlinkSync(join(project, ".gsd"));
    linkFolder(join(project, ".gsd"), join(top, "missing", "folder"));
    assertNotUsed(project, rootText(join(top, "missing", "folder")));
    assert.equal(existsSync(join(top, "missing")), false);
  });

  test("shows a target without characters that control the terminal", { skip: process.platform === "win32" }, (t) => {
    const { top, project } = makeLinkedState(t);
    const target = join(top, "a\u001b[31mb");
    mkdirSync(target);
    linkFolder(join(project, ".gsd"), target);
    assertNotUsed(project, rootText(join(top, "a?[31mb")));
  });
});

describe("another state folder in the home of GSD", () => {
  const meta = { gitRoot: "/another/place", remoteUrl: "https://example.com/another/project.git" };
  const cases: Array<[title: string, names?: Parameters<typeof writeRepoMeta>[1], marker?: boolean, remote?: boolean]> = [
    ["without a record"],
    ["of another repository", meta],
    ["of another repository that .gsd-id names", meta, true],
    ["with empty names", {}],
    ["with empty names that .gsd-id names", {}, true],
    ["without a record that .gsd-id names", undefined, true],
    ["of a checkout that is gone", { gitRoot: meta.gitRoot }],
    ["of a checkout that is gone, for a project with a remote", { gitRoot: meta.gitRoot }, true, true],
  ];
  for (const [title, names, marker, remote] of cases) {
    test(`needs a yes: ${title}`, (t) => {
      const { home, project } = makeLinkedState(t);
      const other = join(home, "projects", "other");
      mkdirSync(other, { recursive: true });
      writeFileSync(join(other, "note.md"), "note\n");
      if (remote) git(project, "remote", "add", "origin", "https://example.com/a/project.git");
      if (names) writeRepoMeta(other, names);
      if (marker) writeFileSync(join(project, ".gsd-id"), "other\n");
      const before = contents(join(home, "projects"));
      linkFolder(join(project, ".gsd"), other);
      assertNotUsed(project, rootText(other));
      assert.throws(() => ensureGsdSymlink(project), { message: rootText(other) });
      assert.deepEqual(contents(join(home, "projects")), before);
    });
  }

  test("needs a yes when .gsd-id names the state of a checkout that is still there", (t) => {
    const { top, home, project } = makeLinkedState(t);
    const state = ensureGsdSymlink(project);
    const second = join(top, "second");
    mkdirSync(second);
    git(second, "init", "-q");
    writeFileSync(join(second, ".gsd-id"), `${basename(state)}\n`);
    linkFolder(join(second, ".gsd"), state);
    assertNotUsed(second, rootText(state));
    assert.equal(dirname(state), join(home, "projects"));
  });

  test("a record in a folder outside the home of GSD does not count", (t) => {
    const { project, outside } = makeLinkedState(t);
    writeRepoMeta(outside, { gitRoot: project });
    linkFolder(join(project, ".gsd"), outside);
    assertNotUsed(project, rootText(outside));
  });

  test("the home of GSD itself and the folder of all states need a yes", (t) => {
    const { home, project } = makeLinkedState(t);
    mkdirSync(join(home, "projects"));
    for (const target of [home, join(home, "projects")]) {
      linkFolder(join(project, ".gsd"), target);
      assertNotUsed(project, rootText(target));
      unlinkSync(join(project, ".gsd"));
    }
  });

  test("a project gets its own state folder and never the one that .gsd-id names for another repository", (t) => {
    const { home, project } = makeLinkedState(t);
    const other = join(home, "projects", "other");
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, "note.md"), "note\n");
    writeRepoMeta(other, meta);
    writeFileSync(join(project, ".gsd-id"), "other\n");
    const before = contents(other);
    const state = ensureGsdSymlink(project);
    assert.notEqual(basename(state), "other");
    assert.deepEqual(contents(other), before);
    assert.equal(existsSync(join(state, "note.md")), false);
    assert.equal(readFileSync(join(project, ".gsd-id"), "utf8").trim(), basename(state));
    assert.equal(projectStateProblem(project), undefined);
  });

  test("with a yes, GSD keeps the link and moves nothing", (t) => {
    const { project, outside, home } = makeLinkedState(t);
    writeFileSync(join(outside, "PROJECT.md"), "# Project\n");
    linkFolder(join(project, ".gsd"), outside);
    approvedProject(project);
    const before = contents(outside);
    assert.equal(ensureGsdSymlink(project), outside);
    assert.deepEqual(contents(outside), before);
    assert.equal(existsSync(join(home, "projects")), false);
  });
});

describe("a process that decides about no project", () => {
  test("uses the saved answer", (t) => {
    const { home, project, outside } = makeLinkedState(t);
    linkFolder(join(project, ".gsd"), outside);
    mkdirSync(join(home, "agent"));
    const save = (answers: unknown) => writeFileSync(join(home, "agent", "trust.json"), JSON.stringify(answers));
    save({ [project]: true });
    assert.equal(projectStateProblem(project), undefined);
    for (const answers of [{ [project]: false }, { [dirname(project)]: true }, {}]) {
      save(answers);
      assertNotUsed(project, rootText(outside));
    }
  });

  test("uses the answer that its host passes", (t) => {
    const { home, project, outside } = makeLinkedState(t);
    linkFolder(join(project, ".gsd"), outside);
    const pass = (value: string) => setEnv(t, { GSD_HOST_TRUST_ARGS: value });
    pass(JSON.stringify(["--approve-for", project]));
    assert.equal(projectStateProblem(project), undefined);
    for (const value of [["--approve-for", outside], ["--approve-for"], ["--approve-for", `commands:${project}`], []]) {
      pass(JSON.stringify(value));
      assertNotUsed(project, rootText(outside));
    }
    mkdirSync(join(home, "agent"));
    writeFileSync(join(home, "agent", "trust.json"), JSON.stringify({ [project]: true }));
    for (const value of ["[\"--no-approve\"]", "{"]) {
      pass(value);
      assertNotUsed(project, rootText(outside));
    }
    pass("[]");
    assert.equal(projectStateProblem(project), undefined);
  });

  test("uses only its own decisions once it made one", (t) => {
    const { top, home, project, outside } = makeLinkedState(t);
    linkFolder(join(project, ".gsd"), outside);
    mkdirSync(join(home, "agent"));
    writeFileSync(join(home, "agent", "trust.json"), JSON.stringify({ [project]: true }));
    mkdirSync(join(top, "other", ".gsd"), { recursive: true });
    decideProjectTrust({ folder: join(top, "other"), agentDir: join(home, "agent") });
    assertNotUsed(project, rootText(outside));
  });
});

describe("a link in .gsd", () => {
  test("in place of a folder of GSD stops, also with a yes", (t) => {
    const { project, outside } = makeLinkedState(t);
    const gsd = join(project, ".gsd");
    mkdirSync(gsd);
    for (const name of ["activity", "debug", "runtime", "milestones", "phases", "quick", "exec", "safety"]) {
      linkFolder(join(gsd, name), outside);
      forgetDecisions();
      assertNotUsed(project, entryText(name));
      approvedProject(project);
      assertNotUsed(project, entryText(name));
      unlinkSync(join(gsd, name));
    }
    assertUsedAgain(project);
    assert.deepEqual(contents(outside), {});
  });

  function assertUsedAgain(project: string): void {
    _clearGsdRootCache();
    assert.equal(projectStateProblem(project), undefined);
    assert.equal(realpathSync.native(gsdRoot(project)), join(project, ".gsd"));
  }

  test("in the state folder of the project stops too", (t) => {
    const { project, outside } = makeLinkedState(t);
    linkFolder(join(ensureGsdSymlink(project), "activity"), outside);
    assertNotUsed(project, entryText("activity"));
  });

  test("at .gsd/parallel gets no log and no lock of a worker, and the project can still be used", (t) => {
    const { project, outside } = makeLinkedState(t);
    mkdirSync(join(project, ".gsd"));
    linkFolder(join(project, ".gsd", "parallel"), outside);
    assertUsedAgain(project);
    appendWorkerLog(project, "M001", "text\n");
    appendSliceWorkerLog(project, "M001", "S01", "text\n");
    setEnv(t, { GSD_PARALLEL_WORKER: "1", GSD_MILESTONE_LOCK: "M001" });
    const lock = acquireSessionLock(project);
    t.after(() => releaseSessionLock(project));
    assert.deepEqual(lock, { acquired: false, reason: entryText("parallel") });
    assert.deepEqual(contents(outside), {});
    unlinkSync(join(project, ".gsd", "parallel"));
    appendWorkerLog(project, "M001", "text\n");
    appendSliceWorkerLog(project, "M001", "S01", "text\n");
    assert.equal(acquireSessionLock(project).acquired, true);
    assert.deepEqual(readdirSync(join(project, ".gsd", "parallel")).filter((name) => name.endsWith(".log")).sort(), ["M001.stderr.log"]);
  });

  test("in place of a database never advises a folder", (t) => {
    const { top, project, outside } = makeLinkedState(t);
    mkdirSync(join(project, ".gsd"));
    for (const name of ["gsd.db", "gsd.db-wal", "unit-claims.db"]) {
      for (const target of [outside, join(top, "missing")]) {
        linkFolder(join(project, ".gsd", name), target);
        assertNotUsed(project, entryText(name, "file"));
        unlinkSync(join(project, ".gsd", name));
      }
    }
  });

  test("counts in every letter case and with a missing target", (t) => {
    const { top, project } = makeLinkedState(t);
    mkdirSync(join(project, ".gsd"));
    linkFolder(join(project, ".gsd", "Activity"), join(top, "missing"));
    assertNotUsed(project, entryText("Activity", "file or folder"));
  });

  test("in place of a file is named as a file", { skip: process.platform === "win32" ? "file links need a special right" : false }, (t) => {
    const { project, outside } = makeLinkedState(t);
    mkdirSync(join(project, ".gsd"));
    writeFileSync(join(outside, "log"), "");
    linkFolder(join(project, ".gsd", "event-log.jsonl"), join(outside, "log"));
    assertNotUsed(project, entryText("event-log.jsonl", "file"));
  });
});

/** Lets the writers of GSD put their files into the `.gsd` of `project`. */
async function writeEverywhere(project: string): Promise<void> {
  enableDebug(project);
  debugLog("test");
  disableDebug();
  createDebugSession(project, { issue: "A test" });
  saveActivityLog({ sessionManager: { getEntries: () => [{ type: "test" }] } } as never, project, "execute-task", "M001/S01/T01");
  writeUnitRuntimeRecord(project, "execute-task", "M001/S01/T01", 1);
  writePhaseAnchor(project, "M001", { phase: "plan", milestoneId: "M001", generatedAt: "", intent: "", decisions: [], blockers: [], nextSteps: [] });
  resetEvidence();
  recordToolCall("one", "bash", { command: "true" });
  saveEvidenceToDisk(project, "M001", "S01", "T01");
  resetEvidence();
  emitJournalEvent(project, { ts: "2026-01-01T00:00:00.000Z", flowId: "one", seq: 1, eventType: "iteration-start" });
  writeReportSnapshot({
    basePath: project, html: "", milestoneId: "M001", milestoneTitle: "One", kind: "manual", projectName: "", projectPath: project,
    gsdVersion: "", totalCost: 0, totalTokens: 0, totalDuration: 0, doneSlices: 0, totalSlices: 0, doneMilestones: 0,
    totalMilestones: 1, phase: "",
  });
  await runExecSandbox({ runtime: "node", script: "" }, {
    baseDir: project, clamp_timeout_ms: 30_000, default_timeout_ms: 30_000, stdout_cap_bytes: 1_000, stderr_cap_bytes: 1_000,
    digest_chars: 100, env_allowlist: EXEC_DEFAULTS.envAllowlist,
  });
  initNotificationStore(project);
  appendNotification("A test", "info");
  _resetNotificationStore();
  await writeManifestAndFlush(project);
  // Looked at while it is held: the release removes the lock.
  assert.equal(acquireSessionLock(project).acquired, true);
}

describe("the names that GSD writes directly in .gsd", () => {
  // Their own code checks these, or the user fills them.
  const others = new Set(["worktrees", "parallel", "workflows"]);

  test("contain each name of the lists for Git and for projections", () => {
    const ofGit = [...RUNTIME_EXCLUSION_PATHS, ...GSD_RUNTIME_PATTERNS]
      .filter((pattern) => pattern.startsWith(".gsd/"))
      .map((pattern) => pattern.split("/")[1]!.replaceAll("*", "-x"));
    const names = [...ofGit, ...reservedNames, ...reservedDirectories, ...managedDirectories]
      .filter((name) => !name.endsWith(".md") && !name.endsWith(".MD") && !others.has(name));
    assert.ok(names.length > 50);
    assert.deepEqual(names.filter((name) => !isOwnStateEntry(name)), []);
  });

  test("do not contain what the user fills, or what has its own check", () => {
    for (const name of [...others, "skills", "extensions", "agents", "workflow-defs", "prompts", "rules", "themes", "settings.json", "KNOWLEDGE.md", "PREFERENCES.md", "M001-META.json"]) {
      assert.equal(isOwnStateEntry(name), false, name);
    }
  });

  test("contain the names with a changing part", () => {
    for (const name of [
      "gsd.db-wal", "gsd.db.backup", "unit-claims.db-shm", "auto-M001.lock", "completed-units-M001.json",
      "event-log-M001.jsonl.archived", "notifications.jsonl.tmp", "metrics.json.tmp", "METRICS.json.tmp",
    ]) assert.equal(isOwnStateEntry(name), true, name);
  });

  test("contain what the writers of GSD create", async (t) => {
    const { project } = makeLinkedState(t);
    const gsd = join(project, ".gsd");
    mkdirSync(gsd);
    assert.equal(openWorkflowDatabase(project).ok, true);
    insertMilestone({ id: "M001", title: "One", status: "active" });
    await writeEverywhere(project);
    const written = readdirSync(gsd).filter((name) => !name.endsWith(".md"));
    releaseSessionLock(project);
    closeDatabase();
    for (const name of ["activity", "debug", "runtime", "safety", "journal", "reports", "exec", "gsd.db", "notifications.jsonl", "state-manifest.json", "auto.lock"]) {
      assert.ok(written.includes(name), `${name} was not written: ${written.join(", ")}`);
    }
    assert.deepEqual(written.filter((name) => !isOwnStateEntry(name)), []);
  });
});
