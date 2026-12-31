// gsd-pi — GSD opens only its own files in the browser: a regular file below the state folder of the project.

import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { existsSync, mkdirSync, readdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { afterEach, beforeEach, describe, test, type TestContext } from "node:test";

import { handleContext } from "../commands-context.ts";
import { handleExport, openInBrowser } from "../export.ts";
import { insertMilestone, openDatabase } from "../gsd-db.ts";
import { ensureGsdSymlink } from "../repo-identity.ts";
import { linkFolder, makeLinkedState } from "./helpers/linked-state.ts";

const original = childProcess.execFile;
let opened: string[];

beforeEach(() => {
  opened = [];
  // Only the program that opens a file: the path is an argument, or a variable on Windows.
  (childProcess as { execFile: unknown }).execFile = (command: string, args: string[], options: { env?: NodeJS.ProcessEnv }, ...rest: unknown[]) => {
    if (!["open", "xdg-open", "powershell"].includes(command)) return (original as (...all: unknown[]) => unknown)(command, args, options, ...rest);
    opened.push(options.env?.GSD_OPEN_FILE ?? args[0]!);
  };
  syncBuiltinESMExports();
});
afterEach(() => {
  childProcess.execFile = original;
  syncBuiltinESMExports();
});

function project(t: TestContext) {
  const { project: base, outside } = makeLinkedState(t);
  const state = join(base, ".gsd");
  mkdirSync(join(state, "reports"), { recursive: true });
  return { base, outside, state };
}
const context = (cwd: string) => {
  const notices: string[] = [];
  const ctx = {
    cwd, ui: { notify: (message: string) => { notices.push(message); } },
    sessionManager: { getEntries: () => [], getBranch: () => [] }, getSystemPrompt: () => "",
  };
  return { notices, ctx: ctx as never };
};

describe("openInBrowser", () => {
  test("opens a file below the state folder", (t) => {
    const { state } = project(t);
    const file = join(state, "reports", "one.html");
    writeFileSync(file, "");
    openInBrowser(file, state);
    assert.deepEqual(opened, [file]);
  });

  test("opens no other place", { skip: process.platform === "win32" ? "file links need a special right" : false }, (t) => {
    const { state, base, outside } = project(t);
    writeFileSync(join(outside, "one.html"), "");
    writeFileSync(join(base, "one.html"), "");
    symlinkSync(join(outside, "one.html"), join(state, "reports", "file-link.html"));
    for (const file of [
      join(outside, "one.html"), join(base, "one.html"), join(state, "..", "one.html"), join(state, "reports", "file-link.html"),
      join(state, "reports", "missing.html"), join(state, "reports"), state, "https://example.com/one.html",
    ]) openInBrowser(file, state);
    assert.deepEqual(opened, []);
  });

  test("opens no file below a link to another folder", (t) => {
    const { state, outside } = project(t);
    writeFileSync(join(outside, "one.html"), "");
    linkFolder(join(state, "reports", "linked"), outside);
    openInBrowser(join(state, "reports", "linked", "one.html"), state);
    assert.deepEqual(opened, []);
  });
});

describe("a command that opens a report", () => {
  function withMilestone(t: TestContext, id = "M001") {
    const { project: base } = makeLinkedState(t);
    const state = ensureGsdSymlink(base); // the state folder is a link of GSD
    assert.equal(openDatabase(join(base, ".gsd", "gsd.db")), true);
    insertMilestone({ id, title: "One", status: "active" });
    return { base, reports: join(state, "reports") };
  }
  const names = (files: string[]) => files.map((file) => file.split(/[\\/]/).at(-1));

  test("opens it: export and context", async (t) => {
    const { base, reports } = withMilestone(t);
    const { ctx, notices } = context(base);
    await handleExport("--html", ctx, base);
    await handleExport("--html --all", ctx, base);
    await handleContext("--open", ctx, base);
    const [report, chart] = [/^M001-.*\.html$/, /^context-.*\.html$/].map((name) => readdirSync(reports).find((file) => name.test(file)));
    assert.deepEqual(names(opened), [report, "index.html", chart], notices.join("\n"));
  });

  test("opens nothing for a milestone whose id cannot be a file name", async (t) => {
    const { base, reports } = withMilestone(t, "../../outside/M001");
    const { ctx } = context(base);
    await handleExport("--html", ctx, base);
    await handleExport("--html --all", ctx, base);
    assert.deepEqual(opened, []);
    assert.equal(existsSync(reports), false);
  });

  test("does not open an index that is a link", { skip: process.platform === "win32" ? "file links need a special right" : false }, async (t) => {
    const { base, reports } = withMilestone(t);
    const { ctx } = context(base);
    await handleExport("--html --all", ctx, base);
    assert.deepEqual(names(opened), ["index.html"]);
    opened = [];
    const outside = join(base, "..", "outside", "index.html");
    renameSync(join(reports, "index.html"), outside);
    symlinkSync(outside, join(reports, "index.html"));
    await handleExport("--html --all", ctx, base);
    assert.deepEqual(opened, []);
  });
});
