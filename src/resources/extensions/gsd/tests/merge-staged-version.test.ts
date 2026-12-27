// A successful restore must account for both versions before consuming a milestone stash.

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { createPreMergeStash } from "../auto-worktree-merge-stash.ts";
import { postflightPopStash, preflightCleanRoot } from "../clean-root-preflight.ts";
import { drainLogs, peekLogs } from "../workflow-logger.ts";
import { createMergeProject, createProject, git, isolate, onDisk, stashes, status, write } from "./helpers/local-edits-fixture.ts";

function stagePart(repo: string) {
  write(repo, "half.txt", "in index\n");
  git(repo, "add", "half.txt");
  write(repo, "half.txt", "on disk\n");
}

test("closeout restores the staged version separately from the working file", async (t) => {
  const project = createMergeProject(t, "default", "closeout", ["half.txt"]);
  const { repo } = project;
  stagePart(repo);

  assert.equal(await project.merge(), null);
  assert.deepEqual(project.committed(), ["app.ts"]);
  assert.equal(onDisk(repo, "half.txt"), "on disk\n");
  assert.deepEqual(stashes(repo), []);
  assert.equal(git(repo, "show", ":half.txt"), "in index");
});

test("parallel merge preserves staged edits, additions, deletions, renames, mode, unstaged and untracked files", async (t) => {
  const project = createMergeProject(t, "ignored-folder", "parallel merge", ["half.txt", "edit", "gone", "old", "mode", "disk"]);
  const { repo } = project;
  git(repo, "config", "core.filemode", "false");
  stagePart(repo);
  write(repo, "edit", "staged\n");
  write(repo, "new", "added\n");
  git(repo, "add", "edit", "new");
  git(repo, "rm", "gone");
  git(repo, "mv", "old", "renamed");
  git(repo, "update-index", "--chmod=+x", "mode");
  write(repo, "disk", "unstaged\n");
  write(repo, "note", "untracked\n");
  const before = status(repo);

  assert.equal(await project.merge(), null);
  assert.deepEqual(project.committed(), ["app.ts"]);
  assert.deepEqual(status(repo).filter(line => !line.endsWith("\tapp.ts")), before);
  for (const [path, content] of Object.entries({ "half.txt": "on disk\n", edit: "staged\n", new: "added\n", gone: null, old: null, renamed: "base old\n", disk: "unstaged\n", note: "untracked\n" })) {
    assert.equal(onDisk(repo, path), content, path);
  }
  assert.deepEqual(stashes(repo), []);
});

test("intent-to-add still stops the merge before touching a partial edit", async (t) => {
  const project = createMergeProject(t, "default", "closeout", ["half.txt"]);
  const { repo } = project;
  stagePart(repo);
  write(repo, "plan", "draft\n");
  git(repo, "add", "-N", "plan");
  const before = status(repo);
  assert.match(await project.merge() ?? "", /Merge not started.*plan/s);
  assert.deepEqual(project.committed(), []);
  assert.deepEqual(status(repo), before);
  assert.equal(onDisk(repo, "plan"), "draft\n");
  assert.equal(onDisk(repo, "half.txt"), "on disk\n");
});

test("a locked stash reports the completed restore and failed drop", (t) => {
  isolate(t);
  drainLogs();
  const repo = createProject(t, ["half.txt"], false);
  stagePart(repo);
  const stash = createPreMergeStash(repo, "M001", false);
  stash.stash();
  const [id] = stashes(repo);
  write(repo, ".git/refs/stash.lock", "");
  stash.restoreAfterCommit();
  assert.equal(git(repo, "show", ":half.txt"), "in index");
  assert.equal(onDisk(repo, "half.txt"), "on disk\n");
  assert.deepEqual(stashes(repo), [id]);
  const warning = peekLogs().find(({ message }) => message.includes(`could not remove Git stash ${id}`))?.message;
  assert.match(warning ?? "", /^Your files are back\..*\(error: .*Check "git status" and stage again/);
  assert.doesNotMatch(warning ?? "", /\n|Command failed/);
});

test("a rejected merge restores the index and working file", (t) => {
  isolate(t);
  const repo = createProject(t, ["half.txt"], false);
  stagePart(repo);
  const stash = createPreMergeStash(repo, "M001", false);
  stash.stash();
  stash.restoreForMergeFailure();
  assert.equal(git(repo, "show", ":half.txt"), "in index");
  assert.equal(onDisk(repo, "half.txt"), "on disk\n");
  assert.deepEqual(stashes(repo), []);
});

test("guarded state-only restore keeps the staged copy behind a different working file", (t) => {
  isolate(t);
  const repo = createProject(t, ["base"], false);
  mkdirSync(join(repo, ".gsd"));
  write(repo, ".gsd/note", "base\n");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "state");
  write(repo, ".gsd/note", "staged\n");
  git(repo, "add", ".gsd/note");
  write(repo, ".gsd/note", "draft\n");
  const pre = preflightCleanRoot(repo, "M001", () => {});
  assert.ok(pre.stashPushed);
  const result = postflightPopStash(repo, "M001", pre.stashMarker, () => {});
  assert.equal(onDisk(repo, ".gsd/note"), "draft\n");
  assert.ok(result.needsManualRecovery);
  const [id] = stashes(repo);
  assert.equal(git(repo, "show", `${id}^2:.gsd/note`), "staged");
  assert.ok(result.message.includes(`git diff "${id}^1" "${id}^2"`));
});

test("identical untracked collision cannot consume an index-only edit", (t) => {
  isolate(t);
  const repo = createProject(t, ["half.txt"], false);
  stagePart(repo);
  write(repo, "half.txt", "base half.txt\n");
  write(repo, "app.ts", "same\n");
  const pre = preflightCleanRoot(repo, "M001", () => {});
  assert.ok(pre.stashPushed);
  write(repo, "app.ts", "same\n");
  git(repo, "add", "app.ts");
  git(repo, "commit", "-m", "milestone");
  const result = postflightPopStash(repo, "M001", pre.stashMarker, () => {});
  assert.ok(result.needsManualRecovery);
  const [id] = stashes(repo);
  assert.equal(git(repo, "show", `${id}^2:half.txt`), "in index");
  assert.ok(result.message.includes(`git diff "${id}^1" "${id}^2"`));
});

function checkRecovery(repo: string, messages: string[]) {
  const [id, ...others] = stashes(repo);
  assert.ok(id);
  assert.deepEqual(others, []);
  assert.equal(git(repo, "show", `${id}^2:half.txt`), "in index");
  assert.equal(git(repo, "show", `${id}:half.txt`), "on disk");
  assert.ok(messages.some(message => message.includes(`Git stash ${id}`)), messages.join("\n"));
}

test("a merge changing the same line keeps both versions and explains recovery", async (t) => {
  const project = createMergeProject(t, "default", "closeout", ["half.txt", "third"], { milestoneFiles: { "half.txt": "milestone\n" } });
  const { repo } = project;
  stagePart(repo);
  write(repo, "third", "unrelated edit\n");
  write(repo, "note", "untracked\n");
  assert.equal(await project.merge(), null);
  assert.equal(git(repo, "show", "main:half.txt"), "milestone");
  assert.match(onDisk(repo, "half.txt")!, /<<<<<<< .*\nmilestone\n=======\non disk\n>>>>>>> /);
  assert.ok(git(repo, "ls-files", "-u", "half.txt"));
  assert.equal(onDisk(repo, "third"), "unrelated edit\n");
  assert.equal(onDisk(repo, "note"), "untracked\n");
  const messages = peekLogs().map(entry => entry.message);
  checkRecovery(repo, messages);
  assert.match(messages.join("\n"), /git status.*unmerged.*git add.*CONFLICT.*git diff/);
  assert.doesNotMatch(messages.join("\n"), /git stash pop failed without|git stash apply /);
});

for (const scenario of ["clean", "hook", "locked index"]) {
  test(`guarded merge restores or retains the staged version with ${scenario}`, (t) => {
    isolate(t);
    const repo = createProject(t, ["half.txt"], false);
    stagePart(repo);
    const messages: string[] = [];
    const notify = (message: string) => { messages.push(message); };
    const pre = preflightCleanRoot(repo, "M001", notify);
    assert.ok(pre.stashPushed);
    write(repo, "app.ts", "milestone\n");
    git(repo, "add", "app.ts");
    git(repo, "commit", "-m", "milestone");
    if (scenario === "hook") {
      write(repo, ".git/hooks/post-index-change", '#!/bin/sh\nif test "$(git show :half.txt)" = "in index"; then git reset -q HEAD -- half.txt && echo changed >.git/hook-fired; fi\n');
      chmodSync(join(repo, ".git/hooks/post-index-change"), 0o755);
    }
    if (scenario === "locked index") write(repo, ".git/index.lock", "");
    const result = postflightPopStash(repo, "M001", pre.stashMarker, notify);
    assert.equal(git(repo, "show", "HEAD:half.txt"), "base half.txt");
    if (scenario !== "locked index") {
      assert.equal(result.restored, true);
      assert.equal(git(repo, "show", ":half.txt"), "in index");
      assert.equal(onDisk(repo, "half.txt"), "on disk\n");
      assert.deepEqual(stashes(repo), []);
      assert.equal(onDisk(repo, ".git/hook-fired"), null);
    } else {
      assert.equal(result.needsManualRecovery, true);
      checkRecovery(repo, messages);
      const [id] = stashes(repo);
      assert.equal(onDisk(repo, "half.txt"), "base half.txt\n");
      assert.ok(result.message.includes(`git stash apply --index ${id}`));
      assert.match(result.message, /not back on disk.*index\.lock/);
    }
  });
}

for (const route of ["inner", "preflight"]) {
  for (const scenario of ["staged rename", "moved folder", "staged mode", "staged mode on a renamed file"]) {
    test(`${route} preserves the milestone and staged changes after a ${scenario}`, (t) => {
      isolate(t);
      drainLogs();
      const repo = createProject(t, ["f.txt"], false);
      git(repo, "config", "core.filemode", "false");
      if (scenario === "moved folder") {
        git(repo, "config", "merge.directoryRenames", "true");
        mkdirSync(join(repo, "d"));
        write(repo, "d/a", "base\n");
        git(repo, "add", "d");
        git(repo, "commit", "-m", "directory");
        write(repo, "d/n", "staged\n");
        git(repo, "add", "d/n");
        write(repo, "d/n", "draft\n");
      } else if (scenario === "staged rename") git(repo, "mv", "f.txt", "g.txt");
      else git(repo, "update-index", "--chmod=+x", "f.txt");

      const stash = createPreMergeStash(repo, "M001", false);
      const pre = route === "preflight" ? preflightCleanRoot(repo, "M001", () => {}) : null;
      if (pre) assert.ok(pre.stashPushed);
      else stash.stash();
      const renamed = scenario === "staged mode on a renamed file";
      if (scenario === "moved folder") git(repo, "mv", "d", "e");
      else if (renamed) git(repo, "mv", "f.txt", "g.txt");
      else write(repo, "f.txt", "milestone\n");
      git(repo, "commit", "-am", "milestone");
      const messages: string[] = [];
      if (pre) postflightPopStash(repo, "M001", pre.stashMarker, message => messages.push(message));
      else {
        stash.restoreAfterCommit();
        messages.push(...peekLogs().map(entry => entry.message));
      }

      if (scenario === "staged rename") {
        assert.equal(onDisk(repo, "g.txt"), "milestone\n");
        const staged = git(repo, "show", ":g.txt");
        git(repo, "rm", "--cached", "f.txt");
        git(repo, "commit", "-m", "finish rename");
        assert.deepEqual([staged, git(repo, "show", "HEAD:g.txt")], ["milestone", "milestone"]);
        assert.deepEqual(stashes(repo), []);
        return;
      }
      const [id, ...others] = stashes(repo);
      if (scenario === "moved folder") {
        assert.equal(onDisk(repo, "d/n"), null);
        assert.equal(onDisk(repo, "e/n"), "draft\n");
        assert.equal(git(repo, "ls-files", "d/n", "e/n"), "e/n");
        assert.equal(git(repo, "show", ":e/n"), "draft");
        assert.equal(git(repo, "show", `${id}^2:d/n`), "staged");
      } else {
        const file = renamed ? "g.txt" : "f.txt";
        assert.equal(onDisk(repo, file), renamed ? "base f.txt\n" : "milestone\n");
        assert.match(git(repo, "ls-files", "--stage", file), /^100644 /);
        assert.ok(id, "the staged executable bit needs a recovery copy");
        assert.match(git(repo, "ls-tree", `${id}^2`, "f.txt"), /^100755 /);
      }
      assert.deepEqual(others, []);
      assert.match(messages.join("\n"), /the milestone changed a file you had staged.*git diff/);
      assert.doesNotMatch(messages.join("\n"), /git stash list --format|git stash drop/);
    });
  }

  test(`${route} runs the working-file merge driver only once and keeps the staged copy`, (t) => {
    isolate(t);
    drainLogs();
    const repo = createProject(t, ["f.txt"], false);
    const lines = (first = "base", fifth = "five", ninth = "nine") =>
      [first, "two", "three", "four", fifth, "six", "seven", "eight", ninth, ""].join("\n");
    write(repo, ".gitattributes", "f.txt merge=lock\n");
    git(repo, "config", "merge.lock.driver", "echo called >>.git/calls; git merge-file -p %A %O %B > %P; cat %P > %A");
    write(repo, "f.txt", lines());
    git(repo, "add", ".");
    git(repo, "commit", "-m", "initial file");
    write(repo, "f.txt", lines("IDX"));
    git(repo, "add", "f.txt");
    write(repo, "f.txt", lines("IDX", "DISK"));

    const stash = createPreMergeStash(repo, "M001", false);
    const pre = route === "preflight" ? preflightCleanRoot(repo, "M001", () => {}) : null;
    if (pre) assert.ok(pre.stashPushed);
    else stash.stash();
    write(repo, "f.txt", lines("base", "five", "MS"));
    git(repo, "add", "f.txt");
    git(repo, "commit", "-m", "milestone");
    const messages: string[] = [];
    if (pre) postflightPopStash(repo, "M001", pre.stashMarker, message => messages.push(message));
    else {
      stash.restoreAfterCommit();
      messages.push(...peekLogs().map(entry => entry.message));
    }

    assert.equal(onDisk(repo, "f.txt"), lines("IDX", "DISK", "MS"));
    assert.equal(onDisk(repo, ".git/calls"), "called\n");
    assert.equal(git(repo, "show", ":f.txt"), lines("base", "five", "MS").trimEnd());
    const [id, ...others] = stashes(repo);
    assert.ok(id, "the milestone changed a file you had staged");
    assert.deepEqual(others, []);
    assert.equal(git(repo, "show", `${id}^2:f.txt`), lines("IDX").trimEnd());
    assert.equal(messages.filter(m => m.includes(`Git stash ${id}`)).length, 1);
    assert.match(messages.join("\n"), /changed a file you had staged.*git diff/);
    assert.doesNotMatch(messages.join("\n"), /git stash list --format|git stash drop/);
  });

  for (const conflict of [false, true]) {
    test(`${route} index restore with ${conflict ? "a staged-only conflict" : "a nearby milestone edit"}`, (t) => {
      isolate(t);
      drainLogs();
      const repo = createProject(t, ["other"], false);
      const lines = (first: string, third = "three", last = "last") => `${first}\ntwo\n${third}\nfour\nfive\n${last}\n`;
      write(repo, "file", lines("one"));
      git(repo, "add", "file");
      git(repo, "commit", "-m", "initial file");
      write(repo, "file", lines("staged"));
      write(repo, "other", "staged other\n");
      writeFileSync(join(repo, "new"), Buffer.from([0, 128, 255]));
      git(repo, "add", "file", "other", "new");
      const stagedNew = git(repo, "rev-parse", ":new");
      if (conflict) write(repo, "file", lines("one", "three", "draft"));
      write(repo, "other", "draft other\n");
      writeFileSync(join(repo, "new"), Buffer.from([0, 2, 255]));
      const stash = createPreMergeStash(repo, "M001", false);
      const pre = route === "preflight" ? preflightCleanRoot(repo, "M001", () => {}) : null;
      if (pre) assert.ok(pre.stashPushed);
      else stash.stash();
      const milestone = conflict ? lines("milestone") : lines("one", "milestone");
      write(repo, "file", milestone);
      git(repo, "add", "file");
      git(repo, "commit", "-m", "milestone");
      const messages: string[] = [];
      if (pre) postflightPopStash(repo, "M001", pre.stashMarker, message => messages.push(message));
      else {
        stash.restoreAfterCommit();
        messages.push(...peekLogs().map(entry => entry.message));
      }
      assert.equal(onDisk(repo, "file"), conflict ? lines("milestone", "three", "draft") : lines("staged", "milestone"));
      assert.equal(onDisk(repo, "other"), "draft other\n");
      assert.deepEqual(readFileSync(join(repo, "new")), Buffer.from([0, 2, 255]));
      assert.equal(git(repo, "show", ":file"), milestone.trimEnd());
      assert.equal(git(repo, "show", ":other"), "staged other");
      assert.equal(git(repo, "rev-parse", ":new"), stagedNew);
      if (conflict) {
        const [id] = stashes(repo);
        assert.equal(git(repo, "show", `${id}^2:file`), lines("staged").trimEnd());
        assert.match(messages.join("\n"), /files are back on disk.*git diff/);
        assert.doesNotMatch(messages.join("\n"), /git stash apply/);
      } else assert.deepEqual(stashes(repo), []);
    });
  }

  for (const scenario of ["same content", "same addition", "whitespace", "partial whitespace", "untracked collision", "other lines"]) {
    test(`${route} restore after ${scenario}`, (t) => {
      isolate(t);
      drainLogs();
      const repo = createProject(t, ["third"], false);
      const file = "half.txt";
      const lines = Array.from({ length: 13 }, (_, i) => `line ${i}\n`);
      const multiline = scenario === "other lines";
      const whitespace = scenario.endsWith("whitespace");
      const collision = scenario === "untracked collision";
      const partial = collision || scenario === "partial whitespace";
      if (scenario !== "same addition") {
        write(repo, file, multiline ? lines.join("") : "base\n");
        git(repo, "add", file);
        git(repo, "commit", "-m", "initial file");
      }
      if (whitespace) git(repo, "config", "apply.whitespace", "error");
      const staged = whitespace ? "staged  \n" : "staged\n";
      write(repo, file, multiline ? staged + lines.slice(1).join("") : staged);
      git(repo, "add", file);
      const stagedBlob = git(repo, "rev-parse", ":half.txt");
      if (partial) write(repo, file, "draft\n");
      write(repo, "third", "unrelated edit\n");
      write(repo, "note", "untracked\n");
      if (collision) write(repo, "added", "private\n");

      for (const line of multiline ? [4, 8, 11] : [1]) {
        const id = `M${String(line).padStart(3, "0")}`;
        const stash = createPreMergeStash(repo, id, false);
        const pre = route === "preflight" ? preflightCleanRoot(repo, id, () => {}) : null;
        if (pre) assert.ok(pre.stashPushed);
        else stash.stash();
        lines[line] = `milestone ${line}\n`;
        if (multiline) write(repo, file, lines.join(""));
        else if (scenario.startsWith("same")) {
          write(repo, file, staged);
          write(repo, "app.ts", "milestone\n");
        }
        else write(repo, "added", "milestone\n");
        git(repo, "add", ".");
        git(repo, "commit", "-m", id);
        const messages: string[] = [];
        if (pre) postflightPopStash(repo, id, pre.stashMarker, message => messages.push(message));
        else {
          stash.restoreAfterCommit();
          messages.push(...peekLogs().map(entry => entry.message));
        }
        const expected = multiline ? staged + lines.slice(1).join("") : staged;
        assert.equal(onDisk(repo, file), partial ? "draft\n" : expected);
        assert.equal(onDisk(repo, "third"), "unrelated edit\n");
        assert.equal(onDisk(repo, "note"), "untracked\n");
        if (collision) assert.equal(onDisk(repo, "added"), "milestone\n");
        if (!collision) {
          assert.equal(git(repo, "show", ":half.txt"), (multiline ? lines.join("") : expected).trimEnd());
          if (whitespace) assert.equal(git(repo, "rev-parse", ":half.txt"), stagedBlob);
          assert.deepEqual(stashes(repo), []);
          continue;
        }
        const [saved, ...others] = stashes(repo);
        assert.deepEqual(others, []);
        assert.equal(git(repo, "show", `${saved}^2:half.txt`), "staged");
        assert.equal(git(repo, "show", `${saved}^3:added`), "private");
        assert.match(messages.join("\n"), /Only some.*already exists/);
        assert.doesNotMatch(messages.join("\n"), /git stash apply |git stash pop failed/);
      }
    });
  }
}

test("big file outside a subfolder does not block the working or staged restore", (t) => {
  isolate(t);
  const root = createProject(t, ["big.bin"], false);
  const repo = join(root, "sub");
  mkdirSync(repo);
  write(repo, "half.txt", "base\n");
  git(repo, "add", ".");
  git(repo, "commit", "-m", "subfolder");
  const outside = randomBytes(40 * 1024 * 1024);
  writeFileSync(join(root, "big.bin"), outside);
  stagePart(repo);
  write(repo, "note", "untracked\n");
  const stash = createPreMergeStash(repo, "M001", false);
  stash.stash();
  write(repo, "app.ts", "milestone\n");
  git(repo, "add", "app.ts");
  git(repo, "commit", "-m", "milestone");
  stash.restoreAfterCommit();
  assert.ok(outside.equals(readFileSync(join(root, "big.bin"))));
  assert.equal(onDisk(repo, "note"), "untracked\n");
  assert.equal(onDisk(repo, "half.txt"), "on disk\n");
  assert.equal(git(repo, "show", ":sub/half.txt"), "in index");
  assert.deepEqual(stashes(repo), []);
});
