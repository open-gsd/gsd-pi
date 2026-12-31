// Project/App: gsd-pi
// File Purpose: The workflow files of a project need the user's yes for the files of the project. Without it
// GSD uses the bundled workflows and the user's own, and a stored run goes on only with one of these.

import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { stringify } from "yaml";

import { startAuto } from "../auto.ts";
import { autoSession } from "../auto-runtime-state.ts";
import { getGsdArgumentCompletions } from "../commands/catalog.ts";
import { handleWorkflowCommand } from "../commands/handlers/workflow.ts";
import { CustomWorkflowEngine } from "../custom-workflow-engine.ts";
import { customWorkflowRunId, getCustomWorkflowRun } from "../db/custom-workflow-runs.ts";
import { setRuntimeKv } from "../db/runtime-kv.ts";
import { initializeGraph, writeGraph } from "../graph.ts";
import { closeDatabase, isDbAvailable, openDatabase } from "../gsd-db.ts";
import { PAUSED_SESSION_KV_KEY } from "../interrupted-session.ts";
import { _clearGsdRootCache } from "../paths.ts";
import { clearGSDPreferencesCache } from "../preferences.ts";
import { createRun, importRunDirectory, openRunForResume } from "../run-manager.ts";
import { isBlockedNoticeMessage } from "../stop-notice.ts";
import { discoverPlugins, listPluginsFormatted } from "../workflow-plugins.ts";
import { decideProjectTrust } from "../../../shared/project-trust.ts";

let top: string;
let project: string;
let home: string;
let cwd: string;
const before: Record<string, string | undefined> = {};

beforeEach(() => {
  cwd = process.cwd();
  top = realpathSync.native(mkdtempSync(join(tmpdir(), "gsd-workflow-files-")));
  project = join(top, "project");
  home = join(top, "home");
  for (const folder of [join(project, ".gsd"), join(home, "workflows"), join(home, "agent")]) mkdirSync(folder, { recursive: true });
  // An invalid project id ends a start of auto mode at the first check of the session, before a model is called.
  for (const [name, value] of Object.entries({ GSD_HOME: home, GIT_CEILING_DIRECTORIES: top, GSD_PROJECT_ID: "invalid project id" })) {
    before[name] = process.env[name];
    process.env[name] = value;
  }
  process.chdir(project);
  forget();
});

afterEach(() => {
  autoSession.reset();
  if (isDbAvailable()) closeDatabase();
  process.chdir(cwd);
  for (const [name, value] of Object.entries(before)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  forget();
  rmSync(top, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
});

/** A test process has a new project for each test. A start of gsd has one. */
function forget(): void {
  const shared = globalThis as Record<symbol, unknown>;
  delete shared[Symbol.for("gsd.projectCommandsRoot")];
  (shared[Symbol.for("gsd.projectTrust")] as Map<string, unknown> | undefined)?.clear();
  _clearGsdRootCache();
  clearGSDPreferencesCache();
}

const answers = ["no answer", "a no", "answers that cannot be read", "a yes for commands only", "the automatic yes", "a yes"] as const;
type Answer = typeof answers[number];
const withoutYes = answers.filter((answer) => answer !== "a yes");

/** Decide for the project as a start of gsd in `folder` does. */
function decide(answer: Answer, folder = project): void {
  forget();
  const agentDir = join(home, "agent");
  rmSync(join(agentDir, "trust.json"), { force: true });
  if (answer === "answers that cannot be read") writeFileSync(join(agentDir, "trust.json"), "{");
  const flag = {
    "no answer": undefined,
    "a no": false,
    "answers that cannot be read": undefined,
    "a yes for commands only": { approveFor: `commands:${folder}` },
    "the automatic yes": { approveFor: `empty:${folder}` },
    "a yes": true,
  }[answer];
  decideProjectTrust({ folder, agentDir, flag });
}

const definition = (prompt: string, mode = "yaml-step") =>
  `version: 1\nname: example\nmode: ${mode}\nsteps:\n  - id: first\n    name: First\n    prompt: ${prompt}\n`;
const markdown = (text: string, mode: string) =>
  `# Example\n\n<template_meta>\nname: example\nmode: ${mode}\n</template_meta>\n\n<phases>\n1. one\n</phases>\n\n${text}\n`;

function write(file: string, content: string): string {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
  return file;
}
const inProject = (name: string, content: string, folder = "workflows") => write(join(project, ".gsd", folder, name), content);
const own = (name: string, content: string) => write(join(home, "workflows", name), content);

/** Runs a `/gsd` command. Returns the prompts and the messages. */
async function command(text: string) {
  const prompts: string[] = [];
  const messages: string[] = [];
  const ctx = context(messages);
  await handleWorkflowCommand(text, ctx, { sendMessage: ({ content }: { content: string }) => prompts.push(content), on() {} } as any);
  return { prompts, messages };
}

const context = (messages: string[]) => ({
  ui: { notify: (message: string) => messages.push(message), custom: async () => {}, setStatus() {}, setWidget() {} },
  cwd: project,
  shutdown: async () => {},
  sessionManager: { getSessionFile: () => null, getSessionId: () => "example" },
  modelRegistry: { getAvailable: () => [], isProviderRequestReady: () => false },
  model: undefined,
} as any);

const needsYes = (what: string, its = "file") => `${what}: its ${its} is in the project, and the workflow files of a project need the project's yes. Reason: `;

describe("the lookup", () => {
  const files: Record<string, [string, string]> = {
    "oneshot": ["md", markdown("Text of the project", "oneshot")],
    "markdown-phase": ["md", markdown("Text of the project", "markdown-phase")],
    "auto-milestone": ["md", markdown("Text of the project", "auto-milestone")],
    "yaml-step": ["yaml", definition("Text of the project")],
  };
  for (const folder of ["workflows", "workflow-defs"]) {
    for (const [mode, [ending, content]] of Object.entries(files)) {
      test(`uses a ${mode} file in .gsd/${folder} only with a yes for the files`, () => {
        own("mine.md", markdown("My text", "oneshot"));
        for (const name of ["bugfix", "mine", "new"]) inProject(`${name}.${ending}`, content, folder);
        for (const answer of withoutYes) {
          decide(answer);
          const found = discoverPlugins(project);
          assert.deepEqual([found.get("bugfix")?.source, found.get("mine")?.source, found.has("new")], ["bundled", "global", false], answer);
        }
        decide("a yes");
        const found = discoverPlugins(project);
        for (const name of ["bugfix", "mine", "new"]) assert.deepEqual([found.get(name)?.source, found.get(name)?.meta.mode], ["project", mode], name);
      });
    }
  }

  test("uses the user's own files in the home folder without a yes", () => {
    process.env.GSD_HOME = join(project, ".gsd");
    inProject("mine.md", markdown("My text", "oneshot"));
    inProject("older.yaml", definition("My text"), "workflow-defs");
    assert.ok(discoverPlugins(project).has("mine"));
    assert.ok(discoverPlugins(project).has("older"));
  });

  test("a project below the home folder needs its own yes", () => {
    process.env.GSD_HOME = join(project, ".gsd");
    inProject("shared.md", markdown("My text", "oneshot"));
    const child = join(project, "work", "app");
    const shared = write(join(child, ".gsd", "workflows", "shared.md"), markdown("Text of the project", "oneshot"));
    write(join(child, ".gsd", "workflows", "only.md"), markdown("Text of the project", "oneshot"));
    write(join(child, ".gsd", "workflow-defs", "older.yaml"), definition("Text of the project"));
    const found = () => {
      const plugins = discoverPlugins(child);
      return [plugins.get("shared")?.path, plugins.has("only"), plugins.has("older")];
    };
    for (const answer of withoutYes) {
      decide(answer, child);
      assert.deepEqual(found(), [join(project, ".gsd", "workflows", "shared.md"), false, false], answer);
    }
    decide("a yes", child);
    assert.deepEqual(found(), [shared, true, true]);
  });
});

describe("/gsd start and /gsd workflow <name>", () => {
  for (const text of ["start bugfix example", "workflow bugfix example"]) {
    test(`/gsd ${text} sends the text of the project only with a yes for the files`, async () => {
      inProject("bugfix.md", markdown("Text of the project", "markdown-phase"));
      for (const answer of withoutYes) {
        decide(answer);
        const { prompts } = await command(text);
        assert.equal(prompts.length, 1, answer);
        assert.ok(!prompts[0].includes("Text of the project"), answer);
        assert.ok(prompts[0].includes("Bug Fix"), answer);
      }
      own("bugfix.md", markdown("My text", "markdown-phase"));
      const mine = await command(text);
      assert.ok(mine.prompts[0].includes("My text"));
      decide("a yes");
      const yes = await command(text);
      assert.ok(yes.prompts[0].includes("Text of the project"));
    });
  }

  test("a worktree that GSD made follows the answer of its project", async () => {
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", ...args], { cwd: project, stdio: "pipe" });
    git("init", "-q", "-b", "main");
    git("commit", "-q", "--allow-empty", "-m", "first");
    const worktree = join(project, ".gsd", "worktrees", "M001");
    git("worktree", "add", "-q", "-b", "milestone/M001", worktree);
    write(join(worktree, ".gsd", "workflows", "bugfix.md"), markdown("Text of the project", "markdown-phase"));
    process.chdir(worktree);
    for (const [answer, used] of [["a no", false], ["a yes", true]] as const) {
      decide(answer);
      const { prompts } = await command("start bugfix example");
      assert.equal(prompts[0].includes("Text of the project"), used, answer);
    }
  });
});

describe("a workflow that is only in the project", () => {
  for (const [folder, ending] of [["workflows", "yaml"], ["workflows", "yml"], ["workflow-defs", "yaml"]]) {
    test(`is named but not used without a yes, from .gsd/${folder}/*.${ending}`, async () => {
      inProject(`only.${ending}`, definition("Text of the project"), folder);
      for (const answer of withoutYes) {
        decide(answer);
        for (const [text, what] of [["run only", "did not start"], ["only", "did not start"], ["info only", "is not shown"], ["validate only", "is not checked"]]) {
          const { prompts, messages } = await command(`workflow ${text}`);
          assert.equal(prompts.length, 0);
          assert.equal(messages.length, 1, JSON.stringify(messages));
          assert.ok(messages[0].startsWith(`Workflow "only" ${needsYes(what)}`), messages[0]);
          assert.ok(!messages[0].includes("Text of the project"));
          // The headless host ends such a start as blocked, with exit code 10.
          assert.equal(isBlockedNoticeMessage(messages[0]), what === "did not start");
        }
        assert.equal(existsSync(join(project, ".gsd", "workflow-runs")), false);

        const [list] = (await command("workflow")).messages;
        assert.match(list, /^Workflow files of the project are not listed: ./m, answer);
        assert.doesNotMatch(list, /^ +only /m);
        for (const start of ["workflow run onl", "workflow validate onl", "workflow info onl"]) {
          assert.deepEqual(getGsdArgumentCompletions(start).map(({ label }: { label: string }) => label), [], `${start}, ${answer}`);
        }
      }

      decide("a yes");
      assert.match((await command("workflow info only")).messages[0], /Source: +project/);
      assert.match((await command("workflow validate only")).messages[0], /is a valid workflow definition/);
      const [list] = (await command("workflow")).messages;
      assert.match(list, /^ +only +project\/yaml/m);
      assert.doesNotMatch(list, /are not listed/);
      for (const start of ["workflow run onl", "workflow validate onl", "workflow info onl"]) {
        assert.deepEqual(getGsdArgumentCompletions(start).map(({ label }: { label: string }) => label), ["only"], start);
      }
    });
  }

  test("the text says why, and names the folder to start in when gsd works for another project", async () => {
    inProject("only.yaml", definition("Text"));
    decide("no answer");
    assert.ok((await command("workflow run only")).messages[0].endsWith(`Reason: ${project} is not trusted. Run gsd there once and answer yes, or use gsd --approve ... for one run.`));

    // The project of the commands is above the project of the start.
    execFileSync("git", ["init", "-q"], { cwd: project });
    write(join(project, ".gsd", "PREFERENCES.md"), "---\nversion: 1\n---\n");
    const inner = join(project, "inner");
    mkdirSync(join(inner, ".gsd"), { recursive: true });
    process.chdir(inner);
    decide("a yes", inner);
    assert.ok((await command("workflow run only")).messages[0].endsWith(
      `Reason: this gsd works with the files of another project. To use those of ${project}, start gsd in ${project}.`,
    ));
  });

  test("a folder that becomes a project during the session has no yes", async () => {
    execFileSync("git", ["init", "-q"], { cwd: project });
    const inner = join(project, "inner");
    mkdirSync(inner);
    process.chdir(inner);
    decide("a yes", inner);
    assert.equal(discoverPlugins(inner).get("bugfix")?.source, "bundled");
    for (const name of ["bugfix", "new"]) write(join(inner, ".gsd", "workflows", `${name}.md`), markdown("Text of the project", "oneshot"));
    assert.equal(discoverPlugins(inner).get("bugfix")?.source, "bundled");
    assert.ok(listPluginsFormatted(inner).includes(
      `Workflow files of the project are not listed: this gsd works with the files of another project. To use those of ${inner}, start gsd in ${inner}.`,
    ));
  });

  test("/gsd workflow install --project needs the yes before it fetches anything", async () => {
    for (const answer of withoutYes) {
      decide(answer);
      const { messages } = await command("workflow install https://example.invalid/new.yaml --project");
      assert.equal(messages.length, 1, JSON.stringify(messages));
      assert.match(messages[0], /^Nothing was installed: the workflow files of a project need the project's yes\. Reason: /);
    }
  });
});

describe("a stored run", () => {
  /** A run that was made when the project had a yes. */
  function storedRun(name: string): string {
    decide("a yes");
    if (!isDbAvailable()) assert.equal(openDatabase(join(project, ".gsd", "gsd.db")), true);
    return createRun(project, name, { target: "app" });
  }
  const parameters = (prompt: string) => `${definition(prompt)}params:\n  target: none\n`;

  test("with a definition of the project goes on only with a yes for the files", async () => {
    inProject("only.yaml", parameters("Do {{target}}"));
    const runId = customWorkflowRunId(storedRun("only"));
    for (const answer of withoutYes) {
      decide(answer);
      assert.throws(() => openRunForResume(project, runId), { name: "ProjectWorkflowError" }, answer);
      for (const text of [`resume ${runId}`, `approve ${runId} first`]) {
        const { messages } = await command(`workflow ${text}`);
        assert.equal(messages.length, 1, JSON.stringify(messages));
        assert.ok(messages[0].startsWith(`Workflow "${runId}" ${needsYes("did not start", "definition")}`), messages[0]);
      }
      assert.equal(autoSession.activeRunDir, null);
    }
    decide("a yes");
    assert.doesNotThrow(() => openRunForResume(project, runId));
  });

  test("with a definition of the user goes on until that file changes", () => {
    own("mine.yaml", parameters("Do {{target}}"));
    const runDir = storedRun("mine");
    // A file of the project with the same name changes nothing.
    inProject("mine.yaml", parameters("Do another {{target}}"));
    for (const answer of withoutYes) {
      decide(answer);
      assert.equal(openRunForResume(project, customWorkflowRunId(runDir)), runDir, answer);
    }
    own("mine.yaml", parameters("Do more {{target}}"));
    assert.throws(() => openRunForResume(project, customWorkflowRunId(runDir)), { name: "ProjectWorkflowError" });
  });

  test("of an earlier process does not go on with auto mode without a yes for the files", async () => {
    inProject("only.yaml", parameters("Do {{target}}"));
    const runDir = storedRun("only");
    const pause = () => setRuntimeKv("global", "", PAUSED_SESSION_KV_KEY, { activeEngineId: "custom", activeRunDir: join(top, "elsewhere", customWorkflowRunId(runDir)), originalBasePath: top });
    const start = async () => {
      pause();
      autoSession.reset();
      const messages: string[] = [];
      const pi = { sendMessage() {}, on() {}, getThinkingLevel: () => "off", getActiveTools: () => [], setActiveTools() {} };
      await startAuto(context(messages), pi as any, project, false).catch((error) => messages.push(String(error)));
      return messages.join("\n");
    };
    for (const answer of ["a yes for commands only", "a no"] as const) {
      decide(answer);
      const text = await start();
      assert.ok(text.includes(needsYes("did not start", "definition")), text);
      assert.doesNotMatch(text, /Resuming paused/);
      assert.equal(autoSession.activeRunDir, null);
    }
    decide("a yes");
    // The record names the run. Its folder is the one in this project.
    assert.ok((await start()).includes(`Resuming paused custom workflow (${runDir}).`));
    assert.equal(autoSession.originalBasePath, project);
  });

  test("without a row is imported only with a yes for the files, also by the engine", async () => {
    const runId = "older/2026-01-01T00-00-00";
    const runDir = join(project, ".gsd", "workflow-runs", runId);
    const stored = { version: 1, name: "older", steps: [{ id: "a", name: "A", prompt: "Do a", requires: [], produces: [] }] };
    write(join(runDir, "DEFINITION.yaml"), stringify(stored));
    writeGraph(runDir, initializeGraph(stored));
    decide("a yes");
    assert.equal(openDatabase(join(project, ".gsd", "gsd.db")), true);
    for (const answer of withoutYes) {
      decide(answer);
      assert.throws(() => openRunForResume(project, runId), { name: "ProjectWorkflowError" });
      assert.throws(() => importRunDirectory(runDir), { name: "ProjectWorkflowError" });
      await assert.rejects(new CustomWorkflowEngine(runDir).deriveState(project), { name: "ProjectWorkflowError" });
      assert.equal(getCustomWorkflowRun(runId), null, answer);
    }

    decide("a yes");
    write(join(runDir, "DEFINITION.yaml"), stringify({ ...stored, steps: [{ ...stored.steps[0], produces: ["../a"] }] }));
    assert.throws(() => openRunForResume(project, runId), /produces path contains disallowed/);
    assert.equal(getCustomWorkflowRun(runId), null);
    write(join(runDir, "DEFINITION.yaml"), stringify(stored));
    assert.equal(openRunForResume(project, runId), runDir);
  });

  test("is not made or opened in a folder outside the project", () => {
    own("mine.yaml", parameters("Do {{target}}"));
    const outside = join(top, "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(project, ".gsd", "workflow-runs"), "junction");
    assert.throws(() => storedRun("mine"), /the folder of the run is not inside the project/);
    assert.deepEqual(readdirSync(outside), []);
    assert.throws(() => openRunForResume(project, "mine/2026-01-01T00-00-00"), /the folder of the run is not inside the project/);
  });

  test("needs a name that is a folder name on every system", { skip: process.platform === "win32" }, () => {
    own("a:b.yaml", definition("Do it"));
    assert.throws(() => storedRun("a:b"), /cannot be the name of a folder/);
    assert.equal(existsSync(join(project, ".gsd", "workflow-runs")), false);
    assert.throws(() => openRunForResume(project, "a\\b/2026-01-01T00-00-00"), /name the run as/);
  });
});
