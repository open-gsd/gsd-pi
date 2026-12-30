import test from "node:test";
import assert from "node:assert/strict";

import {
  createAndEnterWorktree,
  type WorktreeCreateDependencies,
  type WorktreeCreateRuntime,
} from "../worktree-cli-create.ts";

function makeRuntime(): WorktreeCreateRuntime & { cwd: string | null; output: string; env: Record<string, string | undefined> } {
  const runtime = {
    cwd: null as string | null,
    output: "",
    env: {} as Record<string, string | undefined>,
    chdir(path: string): void {
      runtime.cwd = path;
    },
    writeStderr(message: string): void {
      runtime.output += message;
    },
  };
  return runtime;
}

function makeDeps(hookError: string | null = null): WorktreeCreateDependencies {
  return {
    createWorktree: (basePath, name) => {
      assert.equal(basePath, "/repo");
      assert.equal(name, "alpha");
      return { path: "/repo/.gsd-worktrees/alpha", branch: "worktree/alpha" };
    },
    runWorktreePostCreateHook: (basePath, wtPath) => {
      assert.equal(basePath, "/repo");
      assert.equal(wtPath, "/repo/.gsd-worktrees/alpha");
      return hookError === null ? null : { message: hookError };
    },
  };
}

test("createAndEnterWorktree creates, runs the hook, and enters the session", async () => {
  const runtime = makeRuntime();

  await createAndEnterWorktree(makeDeps(), "/repo", "alpha", undefined, runtime);

  assert.equal(runtime.cwd, "/repo/.gsd-worktrees/alpha");
  assert.equal(runtime.env.GSD_CLI_WORKTREE, "alpha");
  assert.equal(runtime.env.GSD_CLI_WORKTREE_BASE, "/repo");
  assert.match(runtime.output, /Created worktree/);
  assert.match(runtime.output, /alpha/);
});

test("createAndEnterWorktree surfaces post-create hook warnings before entering", async () => {
  const runtime = makeRuntime();

  await createAndEnterWorktree(makeDeps("hook skipped"), "/repo", "alpha", undefined, runtime);

  assert.match(runtime.output, /\[gsd\] hook skipped/);
  assert.match(runtime.output, /Created worktree/);
  assert.ok(runtime.output.indexOf("hook skipped") < runtime.output.indexOf("Created worktree"));
});

test("createAndEnterWorktree waits for beforeHook between the worktree and its hook", async () => {
  const steps: string[] = [];
  const deps: WorktreeCreateDependencies = {
    createWorktree: () => {
      steps.push("created");
      return { path: "/repo/.gsd-worktrees/alpha", branch: "worktree/alpha" };
    },
    runWorktreePostCreateHook: () => {
      steps.push("hook");
      return null;
    },
  };
  await createAndEnterWorktree(deps, "/repo", "alpha", async (path) => {
    await Promise.resolve();
    steps.push(`before the hook of ${path}`);
  }, makeRuntime());
  assert.deepEqual(steps, ["created", "before the hook of /repo/.gsd-worktrees/alpha", "hook"]);
});
