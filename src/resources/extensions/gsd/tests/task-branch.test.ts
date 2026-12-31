// Project/App: gsd-pi
// File Purpose: In a project inside another repository, GSD makes the commit and the branch for a workflow or a
// quick task only with the user's yes for the project.

import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import childProcess, { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { handleWorkflowCommand } from "../commands/handlers/workflow.ts";
import { _clearGsdRootCache } from "../paths.ts";
import { clearGSDPreferencesCache } from "../preferences.ts";
import { cleanupQuickBranch, handleQuick } from "../quick.ts";
import { whyNoTaskBranch } from "../task-branch.ts";
import { decideProjectTrust, type ProjectTrustFlag } from "../../../shared/project-trust.ts";

const execFileReal = childProcess.execFileSync;
let repository: string;
let home: string;
let cwd: string;
const before: Record<string, string | undefined> = {};

beforeEach(() => {
  cwd = process.cwd();
  const top = realpathSync.native(mkdtempSync(join(tmpdir(), "gsd-task-branch-")));
  repository = join(top, "repository");
  home = join(top, "home");
  for (const folder of [repository, join(home, "agent")]) mkdirSync(folder, { recursive: true });
  for (const [name, value] of Object.entries({ GSD_HOME: home, GIT_CEILING_DIRECTORIES: top })) {
    before[name] = process.env[name];
    process.env[name] = value;
  }
  git("init", "-q", "-b", "main");
  git("config", "user.name", "T");
  git("config", "user.email", "t@example.invalid");
  git("commit", "-q", "--allow-empty", "-m", "first");
});

afterEach(() => {
  process.chdir(cwd);
  for (const [name, value] of Object.entries(before)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  forget();
  rmSync(join(repository, ".."), { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
});

const git = (...args: string[]) => execFileSync("git", args, { cwd: repository, encoding: "utf-8", stdio: "pipe" }).trim();

/** A test process has a new project for each test. A start of gsd has one. */
function forget(): void {
  const shared = globalThis as Record<symbol, unknown>;
  delete shared[Symbol.for("gsd.projectCommandsRoot")];
  (shared[Symbol.for("gsd.projectTrust")] as Map<string, unknown> | undefined)?.clear();
  _clearGsdRootCache();
  clearGSDPreferencesCache();
}

/** A project that asks for a branch for each task, and a changed file of the repository beside it. */
function makeProject(folder: string): string {
  mkdirSync(join(folder, ".gsd"), { recursive: true });
  writeFileSync(join(folder, ".gsd", "PREFERENCES.md"), "---\ngit:\n  isolation: branch\n---\n");
  writeFileSync(join(repository, "changed.txt"), "x");
  return folder;
}

const commands: Record<string, (ctx: any, pi: any) => Promise<unknown>> = {
  "/gsd start bugfix": (ctx, pi) => handleWorkflowCommand("start bugfix example", ctx, pi),
  "/gsd workflow bugfix": (ctx, pi) => handleWorkflowCommand("workflow bugfix example", ctx, pi),
  "/gsd quick": (ctx, pi) => handleQuick("example", ctx, pi),
};
const named = "/gsd workflow with a name that is no part of a branch name";

/** What a start of gsd in `folder` does first. */
function startIn(folder: string, flag?: ProjectTrustFlag): void {
  process.chdir(folder);
  forget();
  decideProjectTrust({ folder, agentDir: join(home, "agent"), flag });
}

/** Runs `command` in `folder`. Returns the messages, and what GSD made in the repository. */
async function run(command: string, folder: string, flag?: ProjectTrustFlag) {
  startIn(folder, flag);
  const messages: string[] = [];
  const prompts: string[] = [];
  const ctx = { ui: { notify: (message: string) => messages.push(message), custom: async () => {} }, sessionManager: { getSessionId: () => "example", getSessionFile: () => null } };
  const start = commands[command] ?? ((ctx, pi) => handleWorkflowCommand("workflow prüfung example", ctx, pi));
  await start(ctx, { sendMessage: ({ content }: { content: string }) => prompts.push(content), on() {} });
  assert.equal(prompts.length, 1, messages.join("\n"));
  const current = execFileSync("git", ["branch", "--show-current"], { cwd: folder, encoding: "utf-8" }).trim();
  return { messages: messages.join("\n"), current, branches: git("for-each-ref", "--format=%(refname:short)", "refs/heads"), commits: git("rev-list", "--count", "--all") };
}

for (const command of Object.keys(commands)) {
  describe(command, () => {
    for (const [title, flag] of [["no answer", () => undefined], ["a no", () => false], ["a yes for commands only", (folder: string) => ({ approveFor: `commands:${folder}` })]] as const) {
      test(`makes no commit and no branch in a repository above, with ${title}`, async () => {
        const project = makeProject(join(repository, "app"));
        const { messages, branches, commits } = await run(command, project, flag(project));
        assert.deepEqual([branches, commits], ["main", "1"]);
        assert.ok(messages.includes(`This project is inside the repository ${repository}, so GSD makes a branch only with the project's yes. Working on the current branch. Reason: `), messages);
        assert.match(messages, /Branch: main/);
      });
    }

    test("makes the branch in a repository above with a yes", async () => {
      const { current, commits } = await run(command, makeProject(join(repository, "app")), true);
      assert.match(current, /^gsd\//);
      assert.equal(commits, "2");
    });

    test("makes the branch without a yes when the project is the root of its checkout", async () => {
      makeProject(repository);
      const { current, messages } = await run(command, repository);
      assert.match(current, /^gsd\//);
      assert.doesNotMatch(messages, /is inside the repository/);
    });
  });
}

test(`${named} starts where GSD makes no branch`, async () => {
  mkdirSync(join(home, "workflows"));
  writeFileSync(join(home, "workflows", "prüfung.md"), "# Own\n\n<template_meta>\nname: own\nmode: markdown-phase\n</template_meta>\n\n<phases>\n1. one\n</phases>\n");
  const { messages, branches, commits, current } = await run(named, makeProject(join(repository, "app")));
  assert.deepEqual([branches, commits, current], ["main", "1", "main"]);
  assert.match(messages, /so GSD makes a branch only with the project's yes/);
});

test("the message shows the repository in the form of the system", (t) => {
  const project = makeProject(join(repository, "app"));
  startIn(project);
  // Git prints forward slashes on every system. The dot is a part that only another form of the path has.
  const printed = `${repository.replaceAll("\\", "/")}/.`;
  const answer = t.mock.method(childProcess, "execFileSync", (file: string, args: string[], options: object) =>
    args.includes("--show-toplevel") ? `${printed}\n` : execFileReal(file, args, options));
  syncBuiltinESMExports();
  t.after(() => {
    answer.mock.restore();
    syncBuiltinESMExports();
  });
  const message = whyNoTaskBranch(project) ?? "";
  assert.ok(answer.mock.calls.some(({ arguments: [, args] }) => args?.includes("--show-toplevel")));
  assert.ok(message.startsWith(`This project is inside the repository ${repository}, so GSD makes a branch only`), message);
});

describe("closing a quick task in a repository above", () => {
  const branch = "gsd/quick/1-example";
  /** Starts a quick task with a yes, and changes a file for it. */
  async function openTask() {
    const project = makeProject(join(repository, "app"));
    assert.equal((await run("/gsd quick", project, true)).current, branch);
    writeFileSync(join(repository, "changed.txt"), "for the task");
    const state = join(project, ".gsd", "runtime", "quick-return.json");
    const all = () => [git("branch", "--show-current"), git("for-each-ref", "--format=%(refname) %(objectname)"), git("status", "--porcelain"), existsSync(state) && readFileSync(state, "utf-8")];
    return { project, state, all };
  }
  const closed = (state: string) => {
    assert.deepEqual([git("branch", "--show-current"), git("for-each-ref", "--format=%(refname:short)")], ["main", "main"]);
    assert.equal(git("log", "-1", "--format=%s"), "quick(Q1): example");
    assert.equal(existsSync(state), false);
  };

  for (const [title, flag] of [["no answer", () => undefined], ["a no", () => false], ["a yes for commands only", (folder: string) => ({ approveFor: `commands:${folder}` })]] as const) {
    test(`GSD keeps the task as it is with ${title}, and the user can merge it`, async () => {
      const { project, state, all } = await openTask();
      const open = all();
      startIn(project, flag(project));
      let message = "";
      try {
        cleanupQuickBranch(project, { sessionId: "example" });
      } catch (error) {
        message = (error as Error).message;
      }
      assert.deepEqual(all(), open);
      assert.ok(message.startsWith(`Quick task Q1 is not closed out into main: This project is inside the repository ${repository}, so GSD commits and merges a quick task by itself only with the project's yes. Reason: `), message);
      assert.match(message, /gsd headless cleanup quick/);
      assert.equal(cleanupQuickBranch(project, { sessionId: "example", adopt: true }), true);
      closed(state);
    });
  }

  test("GSD does not go on by itself with a merge of the user that failed", async () => {
    const { project, state, all } = await openTask();
    startIn(project);
    // Another session takes over the task, and staged changes stop its merge.
    git("add", "changed.txt");
    assert.throws(() => cleanupQuickBranch(project, { sessionId: "other", adopt: true }), /has staged changes/);
    git("commit", "-q", "-m", "work");
    const open = all();
    let message = "";
    try {
      cleanupQuickBranch(project, { sessionId: "other" });
    } catch (error) {
      message = (error as Error).message;
    }
    assert.deepEqual(all(), open);
    assert.match(message, /only with the project's yes/);
    assert.equal(cleanupQuickBranch(project, { sessionId: "other", adopt: true }), true);
    closed(state);
  });

  test("GSD closes the task with a yes", async () => {
    const { project, state } = await openTask();
    startIn(project, true);
    assert.equal(cleanupQuickBranch(project, { sessionId: "example" }), true);
    closed(state);
    assert.equal(git("show", "HEAD:changed.txt"), "for the task");
  });

  test("GSD forgets a task whose branch is gone without a yes", async () => {
    const { project, state } = await openTask();
    git("checkout", "-q", "-f", "main");
    git("branch", "-q", "-D", branch);
    startIn(project);
    assert.equal(cleanupQuickBranch(project, { sessionId: "example" }), false);
    assert.equal(existsSync(state), false);
  });
});

describe("a project at the root of its checkout", () => {
  test("gets the branch also from a start in a folder below", async () => {
    makeProject(repository);
    const folder = join(repository, "src");
    mkdirSync(folder);
    assert.match((await run("/gsd start bugfix", folder)).current, /^gsd\//);
  });

  test("gets the branch in a worktree that GSD made", async () => {
    makeProject(repository);
    const worktree = join(repository, ".gsd", "worktrees", "M001");
    git("worktree", "add", "-q", "-b", "milestone/M001", worktree);
    makeProject(worktree);
    assert.match((await run("/gsd start bugfix", worktree)).current, /^gsd\//);
  });
});
