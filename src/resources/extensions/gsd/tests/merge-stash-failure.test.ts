// When Git cannot set the user's files aside, the milestone merge stops before it starts.

import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { bringBackDatabase, createMergeProject, git, holdOpen, LAYOUTS, onDisk, ROUTES, stashes, status, stopMessage, write, type MergeProject } from "./helpers/local-edits-fixture.ts";

const windowsOnly = { skip: process.platform !== "win32" };

/** The second try after the cause is gone: only the milestone's file is committed, no older stash is lost. */
async function assertSecondTry(project: MergeProject): Promise<void> {
  const before = stashes(project.repo);
  assert.deepEqual(project.committed(), []);
  assert.equal(await project.merge(), null);
  assert.deepEqual(project.committed(), ["app.ts"]);
  assert.deepEqual(stashes(project.repo).slice(-before.length || Infinity), before);
}

/** Stages a repository inside the project, which `git stash` alone does not set aside. */
function stageInnerRepository(repo: string, name = "sm"): void {
  mkdirSync(join(repo, name));
  git(join(repo, name), "init", "-b", "main");
  git(join(repo, name), "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "--allow-empty", "-m", "inner");
  git(repo, "add", name);
}

for (const [r, route] of ROUTES.entries()) {
  for (const [l, layout] of LAYOUTS.entries()) {
    const autocrlf = (r + l) % 2 === 1;
    test(`${route} stops when a file is held open and .gsd is ${layout} (autocrlf ${autocrlf})`, windowsOnly, async (t) => {
      const project = createMergeProject(t, layout, route, ["a.txt", "log.txt", "partial.txt"], { autocrlf });
      const { repo } = project;
      write(repo, "a.txt", "my own stash\n");
      git(repo, "stash", "push", "-m", "my own stash");
      const own = stashes(repo);
      write(repo, "partial.txt", "staged version\n");
      git(repo, "add", "partial.txt");
      for (const path of ["a.txt", "log.txt", "partial.txt", "note.md"]) write(repo, path, `local ${path}\n`);
      const close = await holdOpen(t, join(repo, "log.txt"));
      const cwd = process.cwd();

      const message = await project.merge() ?? "";

      const [id, ...older] = stashes(repo);
      assert.deepEqual(older, own);
      assert.match(message, stopMessage(repo, ".*unable to write file 'log\\.txt'.*", id));
      assert.equal(git(repo, "show", `${id}^2:partial.txt`), "staged version");
      assert.match(git(repo, "stash", "show", "--include-untracked", "--name-only", id!), /^a\.txt$[^]*^note\.md$/m);
      if (route === "closeout") assert.equal(process.cwd(), cwd);

      await close();
      bringBackDatabase(repo, id!);
      await assertSecondTry(project);
    });
  }

  for (const [variant, name, hidden] of [["", "sm", false], [" that the settings hide", "sm", true], [" with a name of white space", "\u00a0", true]] as const) {
    test(`${route} stops at a staged inner repository${variant}`, async (t) => {
      const project = createMergeProject(t, "default", route, ["a.txt"]);
      const { repo } = project;
      git(repo, "config", "core.quotePath", "false");
      stageInnerRepository(repo, name);
      if (hidden) git(repo, "config", "diff.ignoreSubmodules", "all");
      const before = status(repo);

      assert.match(await project.merge() ?? "", stopMessage(repo, "something is still staged after git stash"));

      assert.deepEqual(status(repo), before);
      assert.deepEqual(stashes(repo), []);
      git(repo, "rm", "-q", "-f", "--cached", name);
      await assertSecondTry(project);
    });
  }
}

test("closeout stops at an unresolved conflict and leaves it as it is", async (t) => {
  const project = createMergeProject(t, "ignored-link", "closeout", ["conflict.txt"]);
  const { repo } = project;
  write(repo, "conflict.txt", "local side\n");
  git(repo, "stash");
  const own = stashes(repo);
  write(repo, "conflict.txt", "committed side\n");
  git(repo, "commit", "-am", "other side");
  assert.throws(() => git(repo, "stash", "pop"));
  write(repo, "note.md", "local note\n");
  const before = [...status(repo), onDisk(repo, "conflict.txt")];

  for (const attempt of ["first", "second"]) {
    assert.match(await project.merge() ?? "", stopMessage(repo, ".*conflict\\.txt.*"), attempt);
    assert.deepEqual([...status(repo), onDisk(repo, "conflict.txt")], before, attempt);
    assert.deepEqual(stashes(repo), own, attempt);
  }

  write(repo, "conflict.txt", "resolved\n");
  git(repo, "add", "conflict.txt");
  assert.equal(await project.merge(), null);
  assert.equal(git(repo, "show", "main:conflict.txt"), "committed side");
  assert.equal(onDisk(repo, "conflict.txt"), "resolved\n");
});

test("closeout stops at a file added with --intent-to-add", async (t) => {
  const project = createMergeProject(t, "default", "closeout", ["partial.txt"]);
  const { repo } = project;
  stageInnerRepository(repo);
  write(repo, "partial.txt", "staged version\n");
  git(repo, "add", "partial.txt");
  write(repo, "partial.txt", "version on disk\n");
  write(repo, "planned.txt", "local plan\n");
  git(repo, "add", "--intent-to-add", "planned.txt");
  const before = status(repo);

  assert.match(await project.merge() ?? "", stopMessage(repo, ".*planned\\.txt.*"));

  assert.deepEqual(status(repo), before);
  assert.deepEqual(stashes(repo), []);
  git(repo, "reset", "--", "planned.txt");
  await assertSecondTry(project);
  assert.equal(onDisk(repo, "partial.txt"), "version on disk\n");
  assert.equal(onDisk(repo, "planned.txt"), "local plan\n");
});

test("closeout stops at a locked index and works on the second try", async (t) => {
  const project = createMergeProject(t, "ignored-link", "closeout", ["a.txt", "staged.txt"]);
  const { repo } = project;
  write(repo, "a.txt", "local a\n");
  write(repo, "staged.txt", "local staged\n");
  git(repo, "add", "staged.txt");
  const before = status(repo);
  write(repo, ".git/index.lock", "");

  assert.match(await project.merge() ?? "", stopMessage(repo, ".*index\\.lock.*"));

  assert.equal(onDisk(repo, ".git/index.lock"), "", "the lock belongs to someone else");
  rmSync(join(repo, ".git/index.lock"));
  assert.deepEqual(status(repo), before);
  await assertSecondTry(project);
  assert.equal(onDisk(repo, "a.txt"), "local a\n");
  assert.equal(onDisk(repo, "staged.txt"), "local staged\n");
});

test("closeout stops once when a staged version has no difference on disk", async (t) => {
  const project = createMergeProject(t, "default", "closeout", ["a.txt"]);
  const { repo } = project;
  write(repo, "a.txt", "staged version\n");
  git(repo, "add", "a.txt");
  write(repo, "a.txt", "base a.txt\n");

  const message = await project.merge() ?? "";

  const [id] = stashes(repo);
  assert.match(message, stopMessage(repo, ".+", id));
  assert.equal(git(repo, "show", `${id}^2:a.txt`), "staged version");
  await assertSecondTry(project);
});

test("closeout stops at a file named nul", windowsOnly, async (t) => {
  const project = createMergeProject(t, "ignored-link", "closeout", ["a.txt"]);
  const { repo } = project;
  const nul = `\\\\?\\${join(repo, "nul")}`;
  write(repo, "a.txt", "local a\n");
  writeFileSync(nul, "x\n");
  t.after(() => rmSync(nul, { force: true }));

  const message = await project.merge() ?? "";

  assert.match(message, stopMessage(repo, ".*nul.*", stashes(repo)[0]));
  rmSync(nul);
  await assertSecondTry(project);
});
