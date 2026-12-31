// Project/App: gsd-pi
// File Purpose: The artifact folder and the branch of a workflow. The folder stays inside the project, for
// workflows of every source, and GSD creates nothing when it does not.

import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { dispatchMarkdownPhasePlugin, handleStart } from "../commands-workflow-templates.ts";
import { withCommandCwd } from "../commands/context.ts";
import { _clearGsdRootCache } from "../paths.ts";
import { clearGSDPreferencesCache } from "../preferences.ts";
import { canonicalPath } from "../safe-path.ts";
import { listPluginsFormatted, resolvePlugin } from "../workflow-plugins.ts";

let top: string;
let project: string;
let outside: string;
let home: string;
const before: Record<string, string | undefined> = {};

beforeEach(() => {
  top = realpathSync.native(mkdtempSync(join(tmpdir(), "gsd-artifacts-")));
  [project, outside, home] = ["project", "outside", "home"].map((name) => join(top, name));
  for (const folder of [join(project, ".gsd"), outside, join(home, "workflows")]) mkdirSync(folder, { recursive: true });
  for (const [name, value] of Object.entries({ GSD_HOME: home, GIT_CEILING_DIRECTORIES: top })) {
    before[name] = process.env[name];
    process.env[name] = value;
  }
  _clearGsdRootCache();
  clearGSDPreferencesCache();
});

afterEach(() => {
  for (const [name, value] of Object.entries(before)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  _clearGsdRootCache();
  clearGSDPreferencesCache();
  rmSync(top, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
});

const git = (...args: string[]) => execFileSync("git", args, { cwd: project, encoding: "utf-8" }).trim();
/** Every path below the test folder. */
const allPaths = () => (readdirSync(top, { recursive: true }) as string[]).sort();
/** The name of the first artifact folder of today. */
const firstFolder = () => {
  const day = new Date();
  return [day.getFullYear() % 100, day.getMonth() + 1, day.getDate()].map((part) => String(part).padStart(2, "0")).join("") + "-1-example";
};
const link = (path: string, target: string) => symlinkSync(target, path, "junction");

/** Runs `start` in the project. Returns the prompts and the messages. */
async function inProject(start: (ctx: any, pi: any) => void | Promise<void>) {
  const prompts: string[] = [];
  const messages: string[] = [];
  const ctx = { ui: { notify: (message: string) => messages.push(message), custom: async () => {} } };
  await withCommandCwd(project, async () => start(ctx, { sendMessage: ({ content }: { content: string }) => prompts.push(content) }));
  return { prompts, messages };
}

/** Makes the project a repository with one commit, and with a setting for the branches of tasks. */
function repository(isolation: string) {
  git("init", "-q", "-b", "main");
  git("config", "user.name", "T");
  git("config", "user.email", "t@example.invalid");
  writeFileSync(join(project, ".gsd", "PREFERENCES.md"), `---\ngit:\n  isolation: ${isolation}\n---\n`);
  git("add", "-A", "-f");
  git("commit", "-q", "-m", "first");
  clearGSDPreferencesCache();
}

/** Starts a `markdown-phase` workflow of the user. */
function startOwn(name: string, artifactDir: string, phases = "<phases>\n1. one\n</phases>") {
  writeFileSync(join(home, "workflows", `${name}.md`),
    `# Own\n\n<template_meta>\nname: own\nmode: markdown-phase\nartifact_dir: ${artifactDir}\n</template_meta>\n\n${phases}\n`);
  return inProject((ctx, pi) => dispatchMarkdownPhasePlugin(resolvePlugin(project, name)!, "example", ctx, pi));
}

describe("artifact folders stay inside the project", () => {
  test("a folder in the project is created with its state", async () => {
    const { prompts } = await startOwn("own", "docs/reviews/");
    assert.equal(prompts.length, 1);
    const [folder] = readdirSync(join(project, "docs", "reviews"));
    assert.equal(existsSync(join(project, "docs", "reviews", folder, "STATE.json")), true);
  });

  const values = ["TOP/outside/x/", "../outside/x/", "a/../../outside/x/", "C:\\x\\", "C:x/", "\\\\host\\x\\", "..\\outside\\x\\"];
  for (const value of values) {
    test(`artifact_dir ${value} creates nothing`, async () => {
      const artifactDir = value.replace("TOP", top);
      writeFileSync(join(home, "workflows", "own.md"), "");
      const paths = allPaths();
      const { prompts, messages } = await startOwn("own", artifactDir);
      assert.deepEqual(allPaths(), paths);
      assert.equal(prompts.length, 0);
      assert.deepEqual(messages, [`Workflow "own" did not start: its artifact folder is not inside the project: ${artifactDir}`]);
      assert.match(resolvePlugin(project, "own")!.error ?? "", /artifact_dir must be a folder inside the project/);
      assert.match(listPluginsFormatted(project), /own .*artifact_dir must be a folder inside the project/);
    });
  }

  for (const [title, target] of [["a link to a folder outside", "outside"], ["a link without a target", "missing"]]) {
    test(`artifact_dir through ${title} creates nothing`, async () => {
      link(join(project, "docs"), join(top, target));
      writeFileSync(join(home, "workflows", "own.md"), "");
      const paths = allPaths();
      const { prompts, messages } = await startOwn("own", "docs/reviews/");
      assert.deepEqual(allPaths(), paths);
      assert.equal(prompts.length, 0);
      assert.match(messages.join("\n"), /did not start: its artifact folder is not inside the project/);
    });
  }

  test("/gsd start creates nothing through a link to a folder outside", async () => {
    link(join(project, ".gsd", "workflows"), outside);
    const preview = await inProject((ctx, pi) => handleStart("--dry-run bugfix example", ctx, pi));
    assert.match(preview.messages.join("\n"), /^Artifact dir: \.gsd\/workflows\/bugfixes\/ \(not inside the project\)$/m);
    const { prompts, messages } = await inProject((ctx, pi) => handleStart("bugfix example", ctx, pi));
    assert.deepEqual(readdirSync(outside), []);
    assert.equal(prompts.length, 0);
    assert.match(messages.join("\n"), /Workflow "bugfix" did not start: its artifact folder is not inside the project/);
  });

  test("a folder outside is not listed", async (t) => {
    link(join(project, "docs"), outside);
    const list = t.mock.method(fs, "readdirSync");
    syncBuiltinESMExports();
    t.after(() => {
      list.mock.restore();
      syncBuiltinESMExports();
    });
    const { prompts } = await startOwn("own", "docs/");
    assert.equal(prompts.length, 0);
    const listed = list.mock.calls.map((call) => canonicalPath(String(call.arguments[0])));
    assert.ok(listed.length > 0, "the workflow folders are listed");
    assert.ok(!listed.includes(outside), "the folder outside is listed");
  });

  test("the state file is not written through a link", async () => {
    mkdirSync(join(project, "docs"));
    link(join(project, "docs", firstFolder()), outside);
    // Without phases there is no state file, and the prompt names the folder.
    for (const phases of [undefined, ""]) {
      const { prompts } = await startOwn("own", "docs/", phases);
      assert.deepEqual(readdirSync(outside), []);
      assert.equal(prompts.length, 0);
    }
  });

  for (const [title, linked, start] of [
    ["/gsd start", ".gsd/workflows", () => inProject((ctx, pi) => handleStart("bugfix example", ctx, pi))],
    ["/gsd workflow", "docs", () => startOwn("own", "docs/")],
  ] as const) {
    test(`${title} writes no state through a link that the new branch brings`, { skip: process.platform === "win32" && "Git does not keep a junction as a link" }, async () => {
      for (const folder of [firstFolder(), join("bugfixes", firstFolder())]) mkdirSync(join(outside, folder), { recursive: true });
      const paths = readdirSync(outside, { recursive: true });
      link(join(project, linked), outside);
      repository("branch");
      // The new branch starts from main, which has the link. The branch of the last task does not.
      git("checkout", "-q", "-b", "gsd/bugfix/earlier");
      git("rm", "-q", linked);
      git("commit", "-q", "-m", "second");
      const { prompts, messages } = await start();
      assert.match(git("branch", "--show-current"), /example$/);
      assert.equal(realpathSync.native(join(project, linked)), outside);
      assert.deepEqual(readdirSync(outside, { recursive: true }), paths);
      assert.equal(prompts.length, 0);
      assert.match(messages.join("\n"), /did not start: its artifact folder is not inside the project/);
    });
  }

  test("a bundled workflow starts when .gsd leads to the state folder in the home of GSD", async () => {
    const state = join(home, "projects", "example");
    mkdirSync(state, { recursive: true });
    writeFileSync(join(state, "repo-meta.json"), JSON.stringify({ version: 1, hash: "example", gitRoot: project, remoteUrl: "", createdAt: "" }));
    rmSync(join(project, ".gsd"), { recursive: true });
    link(join(project, ".gsd"), state);
    const { prompts, messages } = await inProject((ctx, pi) => handleStart("bugfix example", ctx, pi));
    assert.equal(prompts.length, 1, messages.join("\n"));
    const [folder] = readdirSync(join(state, "workflows", "bugfixes"));
    assert.equal(existsSync(join(state, "workflows", "bugfixes", folder, "STATE.json")), true);

    const spellings = [".gsd/workflows/reviews/", "./.gsd/workflows/reviews/", "././.gsd/workflows/reviews/", ".//.gsd/workflows/reviews/"];
    for (const [index, artifactDir] of spellings.entries()) {
      const own = await startOwn("own", artifactDir);
      assert.equal(own.prompts.length, 1, own.messages.join("\n"));
      const reviews = join(state, "workflows", "reviews");
      const folders = readdirSync(reviews);
      assert.equal(folders.length, index + 1);
      assert.ok(folders.every((name) => existsSync(join(reviews, name, "STATE.json"))));
    }

    rmSync(join(state, "workflows", "reviews"), { recursive: true });
    link(join(state, "workflows", "reviews"), outside);
    for (const artifactDir of spellings) {
      assert.equal((await startOwn("own", artifactDir)).prompts.length, 0, artifactDir);
      assert.deepEqual(readdirSync(outside), []);
    }
  });
});

describe("/gsd start resume", () => {
  const resume = async (fields: { artifactDir: string; branch: string }) => {
    await inProject((ctx, pi) => handleStart("bugfix example", ctx, pi));
    const bugfixes = join(project, ".gsd", "workflows", "bugfixes");
    const file = join(bugfixes, readdirSync(bugfixes)[0], "STATE.json");
    const state = JSON.parse(readFileSync(file, "utf-8"));
    writeFileSync(file, JSON.stringify({ ...state, ...fields }));
    return { state, ...(await inProject((ctx, pi) => handleStart("resume", ctx, pi))) };
  };

  test("names the stored folder and branch", async () => {
    const artifactDir = join(project, ".gsd", "workflows", "bugfixes", "one");
    const { prompts, messages } = await resume({ artifactDir, branch: "gsd/bugfix/example" });
    assert.ok(messages[0].endsWith(`Branch: gsd/bugfix/example\nArtifacts: ${artifactDir}`), messages[0]);
    assert.ok(prompts[0].includes(artifactDir));
  });

  test("names no folder outside the project, and no text that is no branch name", async () => {
    const { prompts, messages } = await resume({ artifactDir: join(outside, "x"), branch: "main --example" });
    assert.ok(messages[0].endsWith("Branch: (none)\nArtifacts: (none)"), messages[0]);
    assert.ok(!prompts[0].includes(outside) && !prompts[0].includes("--example"));
  });
});

describe("the file name of a workflow in a branch name", () => {
  for (const name of ["a..b", "-x", "x.lock", "a.", "a b", "ü"]) {
    test(`"${name}" makes no commit, no branch and no folder`, { skip: process.platform === "win32" && name.endsWith(".") }, async () => {
      repository("branch");
      writeFileSync(join(project, "changed.txt"), "x");
      const { prompts, messages } = await startOwn(name, "docs/");
      assert.equal(git("rev-list", "--count", "--all"), "1");
      assert.equal(git("for-each-ref", "--format=%(refname:short)"), "main");
      assert.equal(existsSync(join(project, "docs")), false);
      assert.equal(prompts.length, 0);
      assert.match(messages.join("\n"), /did not start: its file name cannot be part of a branch name/);
    });
  }

  test("a plain name gets its branch, and without a branch every name starts", async () => {
    repository("branch");
    assert.equal((await startOwn("own-1.x", "docs/")).prompts.length, 1);
    assert.equal(git("branch", "--show-current"), "gsd/own-1.x/example");
    writeFileSync(join(project, ".gsd", "PREFERENCES.md"), "---\ngit:\n  isolation: none\n---\n");
    clearGSDPreferencesCache();
    assert.equal((await startOwn("a b", "docs/")).prompts.length, 1);
  });
});
