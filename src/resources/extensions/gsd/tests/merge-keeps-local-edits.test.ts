// Regression: a milestone merge must not commit the user's own uncommitted files, or drop a stash that still has them.

import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { peekLogs } from "../workflow-logger.ts";
import { createMergeProject, finishMilestone, git, LAYOUTS, onDisk, ROUTES, stashes, write } from "./helpers/local-edits-fixture.ts";

for (const [r, route] of ROUTES.entries()) {
  for (const [l, layout] of LAYOUTS.entries()) {
    const autocrlf = (r + l) % 2 === 0;
    test(`${route} commits none of the user's files when .gsd is ${layout} (autocrlf ${autocrlf})`, async (t) => {
      const project = createMergeProject(t, layout, route, ["edited.txt", "partial.txt", "deleted.txt", "staged-deleted.txt", "renamed.txt"], { autocrlf });
      const { repo } = project;
      write(repo, "edited.txt", "local edit\n");
      write(repo, "partial.txt", "staged version\n");
      git(repo, "rm", "-q", "staged-deleted.txt");
      git(repo, "mv", "renamed.txt", "new-name.txt");
      git(repo, "add", "partial.txt");
      write(repo, "partial.txt", "version on disk\n");
      write(repo, "new-name.txt", "renamed and edited\n");
      rmSync(join(repo, "deleted.txt"));
      mkdirSync(join(repo, "drafts"));
      write(repo, "drafts/note.md", "local note\n");

      assert.equal(await project.merge(), null);

      assert.deepEqual(project.committed(), ["app.ts"]);
      const files = { "edited.txt": "local edit\n", "partial.txt": "version on disk\n", "new-name.txt": "renamed and edited\n", "drafts/note.md": "local note\n", "renamed.txt": null, "deleted.txt": null, "staged-deleted.txt": null };
      for (const [path, content] of Object.entries(files)) assert.equal(onDisk(repo, path), content, path);
    });
  }

  test(`${route} keeps the stash when the milestone adds a file that the user has untracked`, async (t) => {
    const project = createMergeProject(t, "default", route, ["a.txt"]);
    const { repo } = project;
    write(repo, "app.ts", "my own app\n");
    write(repo, "a.txt", "local a\n");

    assert.equal(await project.merge(), null);

    assert.deepEqual(project.committed(), ["app.ts"]);
    assert.equal(git(repo, "show", "main:app.ts"), "export const app = true;");
    assert.equal(onDisk(repo, "a.txt"), "local a\n");
    const [id, ...more] = stashes(repo);
    assert.deepEqual(more, []);
    assert.equal(git(repo, "show", `${id}^3:app.ts`), "my own app");
    assert.ok(peekLogs().some(({ message }) => message === `Git stash ${id} stays in the list, because it has your own files.`));
  });

  test(`${route} keeps the stash when only a .gsd file conflicts beside a staged file`, async (t) => {
    const project = createMergeProject(t, "tracked", route, ["a.txt"], { milestoneFiles: { ".gsd/NOTES.md": "milestone state\n" } });
    const { repo } = project;
    write(repo, ".gsd/NOTES.md", "local state\n");
    write(repo, "a.txt", "staged version\n");
    git(repo, "add", "a.txt");
    write(repo, "a.txt", "version on disk\n");

    assert.equal(await project.merge(), null);

    assert.deepEqual(project.committed(), ["app.ts"]);
    assert.equal(onDisk(repo, "a.txt"), "version on disk\n");
    const [id, ...more] = stashes(repo);
    assert.deepEqual(more, []);
    assert.equal(git(repo, "show", `${id}^2:a.txt`), "staged version");
    const messages = peekLogs().map(entry => entry.message);
    assert.ok(messages.some(m => m.includes("GSD solved a conflict in its own files") &&
      m.includes("What you had staged may be only in this stash.") && m.includes(`git diff "${id}^1" "${id}^2"`)), messages.join("\n"));
  });
}

test("three milestones in a row merge without a stop beside local edits, also after a stash was kept", async (t) => {
  const project = createMergeProject(t, "default", "closeout", ["a.txt"]);
  const { repo } = project;
  write(repo, "a.txt", "local a\n");
  write(repo, "app.ts", "my own app\n");

  assert.equal(await project.merge(), null);
  const kept = stashes(repo);
  assert.equal(kept.length, 1);
  for (const id of ["M002", "M003"]) {
    finishMilestone(repo, id, "closeout", { [`${id}.ts`]: `export const ${id} = true;\n` });
    assert.equal(await project.merge(id), null, id);
    assert.deepEqual(stashes(repo), kept, "the kept stash is not used or repeated");
    assert.equal(onDisk(repo, "a.txt"), "local a\n");
  }

  assert.deepEqual(project.committed(), ["M003.ts", "M002.ts", "app.ts"]);
});
