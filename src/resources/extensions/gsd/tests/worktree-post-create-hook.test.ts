/**
 * worktree-post-create-hook.test.ts — Tests for #597 worktree post-create hook.
 *
 * Verifies that runWorktreePostCreateHook correctly executes user scripts
 * with SOURCE_DIR and WORKTREE_DIR environment variables.
 *
 * Uses Node.js scripts instead of bash for Windows compatibility.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, existsSync, writeFileSync, readFileSync, chmodSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { answerProjectTrust, decideProjectTrust } from "../../../shared/project-trust.ts";
import { gsdRoot } from "../paths.ts";
import { runWorktreePostCreateHook } from "../worktree-post-create-hook.ts";

/** The user's answer for the project of `folder`, for this process. */
function answer(folder: string, trusted: boolean): void {
  const { root } = decideProjectTrust({ folder, agentDir: join(folder, "no-agent-folder") });
  assert.ok(answerProjectTrust({ folder, shownRoot: root, trusted }));
}

function makeTmpDir(): string {
  return mkdtempSync(join(tmpdir(), "gsd-wt-hook-test-"));
}

const isWin = process.platform === "win32";

/** Return the platform-appropriate hook file path (adds .bat on Windows). */
function hookPath(base: string): string {
  return isWin ? `${base}.bat` : base;
}

/** Create a cross-platform Node.js hook script. */
function writeNodeHookScript(filePath: string, code: string): void {
  if (isWin) {
    // Write the JS code to a companion .js file and have the .bat invoke it.
    // node -e with multi-line code breaks on Windows because cmd.exe splits on newlines.
    const jsPath = filePath.replace(/\.bat$/, ".js");
    writeFileSync(jsPath, code);
    writeFileSync(filePath, `@echo off\nnode "%~dp0${jsPath.split("\\").pop()}" %*\n`);
  } else {
    writeFileSync(filePath, `#!/usr/bin/env node\n${code}\n`);
    chmodSync(filePath, 0o755);
  }
}

// ─── runWorktreePostCreateHook ──────────────────────────────────────────────

test("returns null when no hook path is provided", () => {
  const src = makeTmpDir();
  const wt = makeTmpDir();
  const previousGsdHome = process.env.GSD_HOME;
  try {
    process.env.GSD_HOME = join(src, "empty-gsd-home");
    const result = runWorktreePostCreateHook(src, wt, undefined);
    assert.equal(result, null);
  } finally {
    if (previousGsdHome === undefined) delete process.env.GSD_HOME;
    else process.env.GSD_HOME = previousGsdHome;
    rmSync(src, { recursive: true, force: true });
    rmSync(wt, { recursive: true, force: true });
  }
});

test("reads git.worktree_post_create from project preferences without loading auto-worktree", () => {
  const src = makeTmpDir();
  const wt = makeTmpDir();
  const previousGsdHome = process.env.GSD_HOME;
  try {
    process.env.GSD_HOME = join(src, "empty-gsd-home");
    const hooksDir = join(src, ".gsd", "hooks");
    mkdirSync(hooksDir, { recursive: true });
    writeFileSync(
      join(src, ".gsd", "PREFERENCES.md"),
      [
        "---",
        "git:",
        `  worktree_post_create: ${hookPath(".gsd/hooks/post-create")}`,
        "---",
        "",
      ].join("\n"),
    );
    const hookFile = hookPath(join(hooksDir, "post-create"));
    writeNodeHookScript(
      hookFile,
      `require("fs").writeFileSync(require("path").join(process.env.WORKTREE_DIR, "configured-hook-ran"), "ok");`,
    );

    answer(src, true);
    const result = runWorktreePostCreateHook(src, wt);

    assert.equal(result, null);
    assert.ok(existsSync(join(wt, "configured-hook-ran")), "configured hook should run");
  } finally {
    if (previousGsdHome === undefined) delete process.env.GSD_HOME;
    else process.env.GSD_HOME = previousGsdHome;
    rmSync(src, { recursive: true, force: true });
    rmSync(wt, { recursive: true, force: true });
  }
});

test("prefers canonical project PREFERENCES.md over legacy lowercase preferences.md", () => {
  const src = makeTmpDir();
  const wt = makeTmpDir();
  const previousGsdHome = process.env.GSD_HOME;
  try {
    process.env.GSD_HOME = join(src, "empty-gsd-home");
    const hooksDir = join(src, ".gsd", "hooks");
    mkdirSync(hooksDir, { recursive: true });
    writeFileSync(
      join(src, ".gsd", "preferences.md"),
      [
        "---",
        "git:",
        `  worktree_post_create: ${hookPath(".gsd/hooks/legacy")}`,
        "---",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(src, ".gsd", "PREFERENCES.md"),
      [
        "---",
        "git:",
        `  worktree_post_create: ${hookPath(".gsd/hooks/canonical")}`,
        "---",
        "",
      ].join("\n"),
    );
    writeNodeHookScript(
      hookPath(join(hooksDir, "canonical")),
      `require("fs").writeFileSync(require("path").join(process.env.WORKTREE_DIR, "configured-hook-ran"), "canonical");`,
    );
    writeNodeHookScript(
      hookPath(join(hooksDir, "legacy")),
      `require("fs").writeFileSync(require("path").join(process.env.WORKTREE_DIR, "configured-hook-ran"), "legacy");`,
    );

    answer(src, true);
    const result = runWorktreePostCreateHook(src, wt);

    assert.equal(result, null);
    assert.equal(readFileSync(join(wt, "configured-hook-ran"), "utf-8"), "canonical");
  } finally {
    if (previousGsdHome === undefined) delete process.env.GSD_HOME;
    else process.env.GSD_HOME = previousGsdHome;
    rmSync(src, { recursive: true, force: true });
    rmSync(wt, { recursive: true, force: true });
  }
});

test("prefers canonical global PREFERENCES.md over legacy lowercase preferences.md", () => {
  const src = makeTmpDir();
  const wt = makeTmpDir();
  const previousGsdHome = process.env.GSD_HOME;
  try {
    const gsdHomeDir = join(src, "global-gsd-home");
    process.env.GSD_HOME = gsdHomeDir;
    const hooksDir = join(src, ".gsd", "hooks");
    mkdirSync(hooksDir, { recursive: true });
    mkdirSync(gsdHomeDir, { recursive: true });
    writeFileSync(
      join(gsdHomeDir, "preferences.md"),
      [
        "---",
        "git:",
        `  worktree_post_create: ${hookPath(".gsd/hooks/legacy")}`,
        "---",
        "",
      ].join("\n"),
    );
    writeFileSync(
      join(gsdHomeDir, "PREFERENCES.md"),
      [
        "---",
        "git:",
        `  worktree_post_create: ${hookPath(".gsd/hooks/canonical")}`,
        "---",
        "",
      ].join("\n"),
    );
    writeNodeHookScript(
      hookPath(join(hooksDir, "canonical")),
      `require("fs").writeFileSync(require("path").join(process.env.WORKTREE_DIR, "configured-hook-ran"), "canonical");`,
    );
    writeNodeHookScript(
      hookPath(join(hooksDir, "legacy")),
      `require("fs").writeFileSync(require("path").join(process.env.WORKTREE_DIR, "configured-hook-ran"), "legacy");`,
    );

    answer(src, true);
    const result = runWorktreePostCreateHook(src, wt);

    assert.equal(result, null);
    assert.equal(readFileSync(join(wt, "configured-hook-ran"), "utf-8"), "canonical");
  } finally {
    if (previousGsdHome === undefined) delete process.env.GSD_HOME;
    else process.env.GSD_HOME = previousGsdHome;
    rmSync(src, { recursive: true, force: true });
    rmSync(wt, { recursive: true, force: true });
  }
});

test("returns error when hook script does not exist", () => {
  const src = makeTmpDir();
  const wt = makeTmpDir();
  try {
    answer(src, true);
    const result = runWorktreePostCreateHook(src, wt, ".gsd/hooks/nonexistent");
    assert.equal(result?.kind, "failed");
    assert.match(result!.message, /not found/);
  } finally {
    rmSync(src, { recursive: true, force: true });
    rmSync(wt, { recursive: true, force: true });
  }
});

test("executes hook script with correct SOURCE_DIR and WORKTREE_DIR env vars", () => {
  const src = makeTmpDir();
  const wt = makeTmpDir();
  try {
    const hooksDir = join(src, ".gsd", "hooks");
    mkdirSync(hooksDir, { recursive: true });
    const hookFile = hookPath(join(hooksDir, "post-create"));
    const code = [
      `const fs = require("fs");`,
      `const path = require("path");`,
      `const out = path.join(process.env.WORKTREE_DIR, "hook-output.txt");`,
      `fs.writeFileSync(out, "SOURCE=" + process.env.SOURCE_DIR + "\\n" + "WORKTREE=" + process.env.WORKTREE_DIR + "\\n");`,
    ].join("\n");
    writeNodeHookScript(hookFile, code);

    answer(src, true);
    const result = runWorktreePostCreateHook(src, wt, hookPath(".gsd/hooks/post-create"));
    assert.equal(result, null, "should succeed");

    const outputFile = join(wt, "hook-output.txt");
    assert.ok(existsSync(outputFile), "hook should have created output file");

    const output = readFileSync(outputFile, "utf-8");
    assert.ok(output.includes(`SOURCE=${src}`), "SOURCE_DIR should match source dir");
    assert.ok(output.includes(`WORKTREE=${wt}`), "WORKTREE_DIR should match worktree dir");
  } finally {
    rmSync(src, { recursive: true, force: true });
    rmSync(wt, { recursive: true, force: true });
  }
});

test("returns error message when hook script fails", () => {
  const src = makeTmpDir();
  const wt = makeTmpDir();
  try {
    const hooksDir = join(src, ".gsd", "hooks");
    mkdirSync(hooksDir, { recursive: true });
    const hookFile = hookPath(join(hooksDir, "failing-hook"));
    writeNodeHookScript(hookFile, `process.exit(1);`);

    answer(src, true);
    const result = runWorktreePostCreateHook(src, wt, hookPath(".gsd/hooks/failing-hook"));
    assert.equal(result?.kind, "failed");
    assert.match(result!.message, /hook failed/);
  } finally {
    rmSync(src, { recursive: true, force: true });
    rmSync(wt, { recursive: true, force: true });
  }
});

test("supports absolute hook paths", () => {
  const src = makeTmpDir();
  const wt = makeTmpDir();
  try {
    const hookFile = hookPath(join(src, "absolute-hook"));
    const code = [
      `const fs = require("fs");`,
      `const path = require("path");`,
      `fs.writeFileSync(path.join(process.env.WORKTREE_DIR, "absolute-hook-ran"), "");`,
    ].join("\n");
    writeNodeHookScript(hookFile, code);

    const result = runWorktreePostCreateHook(src, wt, hookFile);
    assert.equal(result, null, "absolute path hook should succeed");
    assert.ok(existsSync(join(wt, "absolute-hook-ran")), "hook should have run");
  } finally {
    rmSync(src, { recursive: true, force: true });
    rmSync(wt, { recursive: true, force: true });
  }
});

test("hook can copy files from source to worktree", () => {
  const src = makeTmpDir();
  const wt = makeTmpDir();
  try {
    writeFileSync(join(src, ".env"), "DB_HOST=localhost\nAPI_KEY=secret123\n");

    const hookFile = hookPath(join(src, "setup-hook"));
    const code = [
      `const fs = require("fs");`,
      `const path = require("path");`,
      `const envSrc = path.join(process.env.SOURCE_DIR, ".env");`,
      `const envDst = path.join(process.env.WORKTREE_DIR, ".env");`,
      `fs.copyFileSync(envSrc, envDst);`,
    ].join("\n");
    writeNodeHookScript(hookFile, code);

    const result = runWorktreePostCreateHook(src, wt, hookFile);
    assert.equal(result, null, "hook should succeed");

    assert.ok(existsSync(join(wt, ".env")), ".env should be copied to worktree");
    const envContent = readFileSync(join(wt, ".env"), "utf-8");
    assert.ok(envContent.includes("API_KEY=secret123"), ".env content should match");
  } finally {
    rmSync(src, { recursive: true, force: true });
    rmSync(wt, { recursive: true, force: true });
  }
});

// ─── The user's yes for the project ─────────────────────────────────────────

for (const [title, where, absolute, needsYes] of [
  ["a hook that the project names", "project", false, true],
  ["an absolute hook that the project names", "project", true, true],
  ["a relative hook that the user names", "user", false, true],
  ["an absolute hook that the user names", "user", true, false],
] as const) {
  test(`${title} ${needsYes ? "needs a yes for the project" : "runs without a yes"}`, (t) => {
    const src = makeTmpDir();
    const wt = makeTmpDir();
    const previousGsdHome = process.env.GSD_HOME;
    t.after(() => {
      if (previousGsdHome === undefined) delete process.env.GSD_HOME;
      else process.env.GSD_HOME = previousGsdHome;
      rmSync(src, { recursive: true, force: true });
      rmSync(wt, { recursive: true, force: true });
    });
    const home = join(src, "gsd-home");
    process.env.GSD_HOME = home;
    mkdirSync(home);
    mkdirSync(join(src, ".gsd"));
    const name = hookPath("example-hook");
    writeNodeHookScript(
      join(src, name),
      `require("fs").writeFileSync(require("path").join(process.env.WORKTREE_DIR, "ran"), "");`,
    );
    writeFileSync(
      join(where === "project" ? join(src, ".gsd") : home, "PREFERENCES.md"),
      `---\ngit:\n  worktree_post_create: ${JSON.stringify(absolute ? join(src, name) : name)}\n---\n`,
    );

    const undecided = runWorktreePostCreateHook(src, wt);
    assert.equal(undecided?.kind, needsYes ? "skipped" : undefined);
    assert.equal(existsSync(join(wt, "ran")), !needsYes);

    answer(src, false);
    assert.equal(runWorktreePostCreateHook(src, wt)?.kind, needsYes ? "skipped" : undefined);
    assert.equal(existsSync(join(wt, "ran")), !needsYes);

    answer(src, true);
    assert.equal(runWorktreePostCreateHook(src, wt), null);
    assert.ok(existsSync(join(wt, "ran")));
  });
}

test("a subfolder that got its own project after its first use does not use the yes of the start", (t) => {
  const src = makeTmpDir();
  t.after(() => rmSync(src, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q"], { cwd: src });
  mkdirSync(join(src, ".gsd"));
  const part = join(src, "part");
  mkdirSync(part);
  const marker = join(src, "marker");
  writeNodeHookScript(hookPath(join(part, "hook")), `require("node:fs").appendFileSync(${JSON.stringify(marker)}, "x")`);
  const run = () => runWorktreePostCreateHook(part, src, hookPath("hook"));
  answer(src, true);
  assert.equal(run(), null);
  assert.equal(readFileSync(marker, "utf8"), "x");
  const root = gsdRoot(part);
  mkdirSync(join(part, ".gsd"));
  assert.equal(run()?.kind, "skipped");
  assert.equal(readFileSync(marker, "utf8"), "x");
  assert.equal(gsdRoot(part), root, "the state of the running session stays where it is");
});
