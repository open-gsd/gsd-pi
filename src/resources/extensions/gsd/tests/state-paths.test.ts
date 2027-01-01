// gsd-pi — Folders that the project state names: GSD uses them only when they belong to this project.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { delimiter, join } from "node:path";
import { describe, test, type TestContext } from "node:test";

import { openAutoPause } from "../db/writers/auto-pauses.ts";
import { closeDatabase, openDatabase } from "../gsd-db.ts";
import { assessInterruptedSession, readPausedSessionMetadata } from "../interrupted-session.ts";
import { cleanupQuickBranch, detectStrandedQuickBranch, refreshQuickOwner } from "../quick.ts";
import { git, linkFolder, makeLinkedState } from "./helpers/linked-state.ts";

/** Another repository with the branch of a quick task. */
function anotherRepository(folder: string, branch?: string): void {
  mkdirSync(folder, { recursive: true });
  git(folder, "init", "-q", "-b", "main");
  git(folder, "config", "user.name", "Test");
  git(folder, "config", "user.email", "test@example.com");
  git(folder, "commit", "-q", "--allow-empty", "-m", "start");
  if (branch) git(folder, "branch", branch);
}

describe("a saved quick task", () => {
  const branch = "gsd/quick/1-example";

  function saveTask(project: string, folder: string, more: object = {}): string {
    const file = join(project, ".gsd", "runtime", "quick-return.json");
    mkdirSync(join(project, ".gsd", "runtime"), { recursive: true });
    mkdirSync(join(project, ".gsd", "quick"), { recursive: true });
    writeFileSync(file, JSON.stringify({
      basePath: folder, originalBranch: "main", quickBranch: branch, taskNum: 1, slug: "example", description: "example", sessionId: "one", ...more,
    }));
    return file;
  }

  /**
   * Looks at the task of `project`, closes it out and refreshes its owner, in a process of its own: with
   * a stand-in for Git that keeps the folder of each call and starts the real one.
   */
  function lookAt(top: string, project: string): { found?: string; messages: string[]; folders: string[] } {
    const bin = join(top, "bin");
    const log = join(top, "git-folders");
    mkdirSync(bin);
    writeFileSync(join(bin, "git"), `#!/bin/sh\n{ pwd -P; for arg; do echo "$arg"; done; } >> '${log}'\nPATH="\${PATH#*:}" exec git "$@"\n`, { mode: 0o755 });
    const quick = new URL(`../quick${import.meta.url.slice(import.meta.url.lastIndexOf("."))}`, import.meta.url).href;
    const script = join(top, "look.mjs");
    writeFileSync(script, `import { cleanupQuickBranch, detectStrandedQuickBranch, refreshQuickOwner } from ${JSON.stringify(quick)};
const project = ${JSON.stringify(project)};
const messages = [];
const found = detectStrandedQuickBranch(project)?.quickBranch;
for (const options of [{ sessionId: "one" }, { sessionId: "two" }, { adopt: true }]) {
  try { cleanupQuickBranch(project, options); messages.push("closed out"); } catch (error) { messages.push(error.message); }
}
refreshQuickOwner(project, "one");
console.log(JSON.stringify({ found, messages }));
`);
    const output = execFileSync(process.execPath, [...process.execArgv, script], {
      env: { ...process.env, PATH: `${bin}${delimiter}${process.env.PATH}` }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    });
    return { ...JSON.parse(output.trim().split("\n").at(-1)!), folders: readFileSync(log, "utf8").split("\n").filter((line) => line.startsWith(top)) };
  }

  const cases: Array<[title: string, more: object, make: (top: string, project: string) => string]> = [
    ["another repository", {}, (top) => join(top, "other")],
    ["another repository, with a conflict", { conflict: true }, (top) => join(top, "other")],
    ["another repository, before its branch is there", { starting: true }, (top) => join(top, "other")],
    ["a repository inside this one", {}, (_top, project) => join(project, "vendor", "other")],
    ["a folder in another repository", {}, (top) => join(top, "other", "app")],
  ];
  for (const [title, more, make] of cases) {
    test(`in ${title} stays open, and GSD starts no Git there`, { skip: process.platform === "win32" ? "the stand-in is a shell script" : false }, (t) => {
      const { top, project } = makeLinkedState(t);
      const folder = make(top, project);
      anotherRepository(title.startsWith("a folder") ? join(top, "other") : folder);
      mkdirSync(folder, { recursive: true });
      const file = saveTask(project, folder, more);
      const before = readFileSync(file, "utf8");
      const { found, messages, folders } = lookAt(top, project);
      assert.equal(found, branch);
      assert.equal(messages.length, 3);
      for (const message of messages) {
        assert.ok(message.includes(`Do that in ${folder}. If that is not a checkout of this project, delete ${file}.`), message);
      }
      assert.equal(readFileSync(file, "utf8"), before);
      assert.ok(folders.includes(project), "the stand-in was used");
      assert.deepEqual(folders.filter((used) => used !== project && !used.startsWith(join(project, ".git"))), []);
    });
  }

  test("of another repository keeps its owner", (t) => {
    const { top, project } = makeLinkedState(t);
    anotherRepository(join(top, "other"), branch);
    const file = saveTask(project, join(top, "other"), { retry: { pid: 999_999_999, host: hostname(), fingerprint: "a".repeat(64) } });
    const before = readFileSync(file, "utf8");
    refreshQuickOwner(project, "one");
    assert.equal(readFileSync(file, "utf8"), before);
  });

  test("in a folder that is gone stays open", (t) => {
    const { top, project } = makeLinkedState(t);
    const file = saveTask(project, join(top, "gone"));
    assert.throws(() => cleanupQuickBranch(project, { adopt: true }), /is not a checkout of this project, delete/);
    assert.equal(existsSync(file), true);
  });

  test("in this checkout and in a worktree of it is looked at there", (t) => {
    const { top, project } = makeLinkedState(t);
    const worktree = join(top, "worktree");
    git(project, "worktree", "add", "-q", "--detach", worktree);
    linkFolder(join(top, "linked"), project);
    mkdirSync(join(project, "app"));
    for (const folder of [project, join(top, "linked"), join(project, "app"), worktree]) {
      // The branch is not there any more, so nothing is left to do.
      const file = saveTask(project, folder);
      assert.equal(detectStrandedQuickBranch(project), null, folder);
      assert.equal(existsSync(file), false, folder);
      git(project, "branch", branch);
      saveTask(project, folder);
      assert.equal(detectStrandedQuickBranch(project)?.quickBranch, branch, folder);
      git(project, "branch", "-D", branch);
    }
  });

  test("of this repository is found from a worktree", (t) => {
    const { top, project } = makeLinkedState(t);
    const worktree = join(top, "worktree");
    git(project, "worktree", "add", "-q", "--detach", worktree);
    const file = saveTask(worktree, project);
    assert.equal(detectStrandedQuickBranch(worktree), null);
    assert.equal(existsSync(file), false);
  });
});

test("a saved pause keeps only folders of this project", async (t) => {
  const { top, project } = makeLinkedState(t);
  mkdirSync(join(project, ".gsd"));
  const own = join(project, ".gsd-worktrees", "M001");
  mkdirSync(own, { recursive: true });
  anotherRepository(join(top, "other"));
  mkdirSync(join(top, "other", ".gsd-worktrees", "M001"), { recursive: true });
  for (const [originalBasePath, worktreePath, expected] of [
    [project, own, [project, own]],
    [join(top, "other"), join(top, "other", ".gsd-worktrees", "M001"), [undefined, null]],
    [project, join(top, "outside"), [project, null]],
    [project, null, [project, null]],
  ] as const) {
    assert.equal(openDatabase(join(project, ".gsd", "gsd.db")), true);
    openAutoPause({
      blockerKind: "subjective_uat", dispatchId: null, milestoneId: "M001", worktreePath, originalBasePath, stepMode: false,
      pausedAt: "2026-01-01T00:00:00.000Z", sessionFile: undefined, activeEngineId: "dev", activeRunDir: null, pauseReason: "Example",
    } as never);
    const read = [readPausedSessionMetadata(project), readPausedSessionMetadata(own), (await assessInterruptedSession(project)).pausedSession];
    for (const pause of read) assert.deepEqual([pause?.originalBasePath, pause?.worktreePath], expected);
    closeDatabase();
  }
});
