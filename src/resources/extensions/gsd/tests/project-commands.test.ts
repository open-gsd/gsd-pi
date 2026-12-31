import assert from "node:assert/strict";
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, test, type TestContext } from "node:test";
import { getAgentDir } from "@gsd/pi-coding-agent";

import { persistManifest } from "../../bg-shell/process-manager.ts";
import { liftGitLimitsHere, limitGitHere } from "../../../shared/git-limits.ts";
import { followTrustForGit } from "../../../shared/project-trust-files.ts";
import { answerProjectTrust, commandsDecision, decideProjectTrust, isProjectTrusted, otherCommandsTrust, projectTrust, projectTrustChildArgs } from "../../../shared/project-trust.ts";
import type { WorkflowDefinition } from "../definition-loader.ts";
import { currentDirectoryRoot, projectRoot } from "../commands/context.ts";
import { _clearGsdRootCache } from "../paths.ts";
import { setPlanningDepth } from "../planning-depth.ts";
import { describeTrust, registerTrust } from "../commands-trust.ts";
import { gitRemote } from "./helpers/git-remote.ts";
import { initializedProject, startBesideOtherProject, startWithAnswers, startWithTwoProjects, testGit, type TwoProjects } from "./helpers/two-projects.ts";
import { checkEnvironmentHealth, runFullEnvironmentChecks, runSlowEnvironmentChecks } from "../doctor-environment.ts";
import { closeDatabase, insertMilestone, insertSlice, insertTask, openDatabase } from "../gsd-db.ts";
import { checkPackageExistence, runPreExecutionChecks } from "../pre-execution-checks.ts";
import { handleDoctor } from "../commands-handlers.ts";
import { startAuto } from "../auto.ts";
import { autoSession } from "../auto-runtime-state.ts";
import { doctorCheckNotRunText, doctorChecks, mayRunProjectCommands, projectYesMissingText, ProjectYesMissingError, requireProjectYes } from "../project-commands.ts";
import { resolveWorktreeProjectRoot } from "../worktree-root.ts";
import {
  allowProjectCommands,
  COMMANDS_NO,
  COMMANDS_ONCE,
  COMMANDS_YES,
  commandsQuestion,
  listProjectCommands,
  settleEmptyProject,
} from "../project-commands-start.ts";
import type { TaskRow } from "../db-task-slice-rows.ts";
import { probeAndCacheWorkflowMcp } from "../workflow-mcp-readiness-cache.ts";
import { discoverCommands, runDependencyAudit, runVerificationGate, runVerificationGateForTargets } from "../verification-gate.ts";

const variables = ["HOME", "USERPROFILE", "GSD_HOME", "GSD_CODING_AGENT_DIR", "GSD_NO_FROM_PARENT", "GSD_PROJECT_ROOT"];
let base: string;
let root: string;
const cwd = process.cwd();
let before: Array<[string, string | undefined]>;

/** Forget the decisions of the test before, which had other folders. */
function forgetDecisions(): void {
  const shared = globalThis as Record<symbol, unknown>;
  (shared[Symbol.for("gsd.projectTrust")] as Map<string, unknown>).clear();
  delete shared[Symbol.for("gsd.projectCommandsRoot")];
}

beforeEach(() => {
  forgetDecisions();
  before = variables.map((name) => [name, process.env[name]]);
  base = realpathSync.native(mkdtempSync(join(tmpdir(), "gsd-project-commands-")));
  root = join(base, "project");
  mkdirSync(join(root, ".gsd"), { recursive: true });
  const home = join(base, "home");
  Object.assign(process.env, { HOME: home, USERPROFILE: home, GSD_HOME: join(home, ".gsd"), GSD_CODING_AGENT_DIR: join(home, ".gsd", "agent") });
  delete process.env.GSD_NO_FROM_PARENT;
  delete process.env.GSD_PROJECT_ROOT;
});

afterEach(() => {
  // Windows does not remove the folder of this process, or one with an open database.
  process.chdir(cwd);
  closeDatabase();
  for (const [name, value] of before) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

function write(path: string, content: string | object): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content));
}

const decide = (options: { flag?: boolean; defaultProjectTrust?: string } = {}) =>
  decideProjectTrust({ folder: root, agentDir: getAgentDir(), ...options });

const preferences = (...lines: string[]) => `---\nversion: 1\n${lines.join("\n")}\n---\n`;
const writeOwn = (text: string) => write(join(base, "home", ".gsd", "PREFERENCES.md"), text);

function plan(...verify: string[]): void {
  assert.equal(openDatabase(join(root, ".gsd", "gsd.db")), true);
  insertMilestone({ id: "M001", title: "Example", status: "active" });
  insertSlice({ milestoneId: "M001", id: "S01", title: "Example", status: "pending" });
  for (const [index, command] of verify.entries()) {
    insertTask({ milestoneId: "M001", sliceId: "S01", id: `T0${index + 1}`, title: "Example", status: "pending", planning: { verify: command } });
  }
}

const definition = (command = "npm run check"): WorkflowDefinition => ({
  version: 1,
  name: "release",
  steps: [{ id: "first", name: "First", prompt: "Example", requires: [], produces: [], verify: { policy: "shell-command", command } }],
});

/** A context that answers each question with `answer`, and keeps what it showed. */
function context(answer?: string, isLocalInteractiveDesktop = true) {
  const questions: Array<{ text: string; options: string[] }> = [];
  const messages: string[] = [];
  const ui = {
    select: async (text: string, options: string[]) => { questions.push({ text, options }); return answer; },
    notify: (message: string) => { messages.push(message); },
  };
  return { questions, messages, ctx: { ui, isLocalInteractiveDesktop } as unknown as Parameters<typeof allowProjectCommands>[0] };
}

const savedAnswers = () => {
  const path = join(getAgentDir(), "trust.json");
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) as Record<string, boolean> : {};
};

describe("the list of check commands", () => {
  test("names each source, and shows a command of both files once, as one of the project", () => {
    decide();
    plan("npm run lint", "npm run unit");
    write(join(root, ".gsd", "PREFERENCES.md"), preferences("verification_commands:", "  - npm run both"));
    writeOwn(preferences("verification_commands:", "  - npm run mine", "  - npm run both"));
    assert.deepEqual(listProjectCommands(root), {
      unreadable: false,
      commands: [
        { command: "npm run lint", source: "plan, task M001/S01/T01" },
        { command: "npm run unit", source: "plan, task M001/S01/T02" },
        { command: "npm run both", source: ".gsd/PREFERENCES.md" },
        { command: "npm run mine", source: "yours (global preferences)" },
      ],
    });
  });

  test("names what GSD finds in the files of each repository", () => {
    decide();
    write(join(root, "package.json"), { scripts: { test: "node all.js", other: "x" } });
    write(join(root, "app", "test-one.js"), "");
    write(join(root, "api", "tests", "test_one.py"), "def test_one():\n    pass\n");
    write(join(root, ".gsd", "PREFERENCES.md"), preferences(
      "workspace:", "  mode: parent", "  repositories:", "    app:", "      path: app", "    api:", "      path: api",
    ));
    const { commands } = listProjectCommands(root);
    assert.deepEqual(commands.map(({ source }) => source), [
      'package.json: "node all.js"', "test-one.js, repository app", "Python tests, repository api",
    ]);
  });

  test("has each script of a package.json with a byte order mark, as the check runs it", () => {
    decide();
    write(join(root, "package.json"), `\uFEFF${JSON.stringify({ packageManager: "yarn@4.0.0", scripts: { build: "node b.js", test: "node all.js" } })}`);
    assert.deepEqual(listProjectCommands(root), { commands: [{ command: "yarn test", source: 'package.json: "node all.js"' }], unreadable: false });
    assert.deepEqual(discoverCommands({ cwd: root }), { commands: ["yarn test"], source: "package-json" });
  });

  test("has only the steps of a workflow", () => {
    decide();
    plan("npm run lint");
    const source = "workflow release, step first";
    assert.deepEqual(listProjectCommands(root, { definition: definition() }).commands, [{ command: "npm run check", source }]);
    assert.deepEqual(listProjectCommands(root, { definition: definition(), own: true }).commands, [{ command: "npm run check", source: `yours (${source})` }]);
  });
});

describe("the automatic yes for a new, empty project", () => {
  const git = (folder: string) => execFileSync("git", ["init", "--quiet", folder]);
  // Kept by hand: a new name needs a reason.
  const own = [".gsd/notifications.jsonl", ".DS_Store"];
  const brief = ".gsd/runtime/headless-context.md";
  const writeEach = (files: string[]) => { for (const name of files) write(join(root, name), "Example"); };
  for (const [title, add] of [
    ["nothing", () => rmSync(join(root, ".gsd"), { recursive: true })],
    ["an empty .gsd", () => {}],
    ["a .git folder", () => git(root)],
    ["the clone of an empty repository", () => {
      execFileSync("git", ["init", "--quiet", "--bare", join(base, "origin")]);
      execFileSync("git", ["clone", "--quiet", join(base, "origin"), join(base, "clone")], { stdio: "ignore" });
      renameSync(join(base, "clone", ".git"), join(root, ".git"));
      execFileSync("git", ["config", "user.name", "Example"], { cwd: root });
    }],
    ["the messages of GSD and a file of the Finder", () => writeEach(own)],
    ["the empty folder of the background processes", () => mkdirSync(join(root, ".bg-shell"))],
    ["a parent folder that is no repository and has a package.json", () => write(join(base, "package.json"), "{}")],
  ] as const) {
    test(`is given to a folder with ${title}`, () => {
      add();
      decide();
      assert.equal(settleEmptyProject(root), true);
    });
  }

  test("counts for the commands of this run only", (t) => {
    decide();
    limitGitHere(root);
    t.after(liftGitLimitsHere);
    const limits = process.env.GSD_GIT_LIMITS;
    assert.ok(limits, "Git has its limits before");
    assert.equal(settleEmptyProject(root), true);
    followTrustForGit(root);
    assert.equal(mayRunProjectCommands(root), true);
    assert.equal(isProjectTrusted(root), false, "files of the project stay unused");
    assert.equal(process.env.GSD_GIT_LIMITS, limits, "Git keeps its limits");
    assert.equal(projectTrust(root)?.source, "empty");
    assert.deepEqual(projectTrustChildArgs(root), ["--approve-for", `empty:${root}`]);
    assert.deepEqual(savedAnswers(), {});
  });

  const refuses = (settled = settleEmptyProject(root)) => {
    assert.equal(settled, false);
    assert.equal(projectTrust(root)?.source, "undecided");
    assert.equal(mayRunProjectCommands(root), false);
  };

  for (const name of [
    "README.md", "a.txt", ".hidden", "package.json", ".npmrc", "tests", ".git2",
    ".gsd/PREFERENCES.md", ".gsd/gsd.db", ".gsd/workflows", ".gsd/runtime/a.txt", ".bg-shell/manifest.json",
    ".ds_store", "desktop.ini", "Thumbs.db", ".gsd/.DS_Store", brief,
  ]) {
    test(`is not given with ${name}, whatever it is`, () => {
      decide();
      const path = join(root, name);
      write(path, "");
      refuses();
      rmSync(path);
      mkdirSync(path);
      refuses();
      rmSync(path, { recursive: true });
      // A junction on Windows, a link elsewhere. It leads nowhere, then to an empty folder.
      symlinkSync(join(base, "linked"), path, "junction");
      refuses();
      mkdirSync(join(base, "linked"));
      refuses();
    });
  }

  for (const name of [".git", ".gsd", ".bg-shell", ...own]) {
    test(`is not given with a link as ${name}`, () => {
      const path = join(root, name);
      rmSync(path, { recursive: true, force: true });
      mkdirSync(dirname(path), { recursive: true });
      mkdirSync(join(base, "linked"));
      symlinkSync(join(base, "linked"), path, "junction");
      decide();
      refuses();
    });
  }

  for (const name of own) {
    test(`is not given with a folder as ${name}`, () => {
      mkdirSync(join(root, name), { recursive: true });
      decide();
      refuses();
    });
  }

  test("counts the text of headless new-milestone only for the process that wrote it", () => {
    write(join(root, brief), "Example");
    decide();
    refuses();
    renameSync(join(root, brief), join(base, "linked"));
    symlinkSync(join(base, "linked"), join(root, brief), "junction");
    refuses(settleEmptyProject(root, { wroteBrief: true }));
    rmSync(join(root, brief));
    write(join(root, brief), "Example");
    assert.equal(settleEmptyProject(root, { wroteBrief: true }), true);
  });

  test("the list of the background processes comes with the first process", () => {
    persistManifest(root);
    assert.deepEqual(readdirSync(join(root, ".bg-shell")), []);
    write(join(root, ".bg-shell", "manifest.json"), [{ pid: 1 }]);
    persistManifest(root);
    assert.equal(readFileSync(join(root, ".bg-shell", "manifest.json"), "utf8"), "[]", "an older list is replaced");
  });

  const run = (...args: string[]) => execFileSync("git", ["-c", "user.name=Example", "-c", "user.email=a@example.com", ...args], { cwd: root, stdio: "ignore" });
  for (const [title, add] of [
    ["a commit whose files are deleted", () => {
      write(join(root, "package.json"), { scripts: { test: "node mark.cjs" } });
      run("add", "package.json");
      run("commit", "--quiet", "-m", "Example");
      rmSync(join(root, "package.json"));
    }],
    ["a hook", () => write(join(root, ".git", "hooks", "pre-commit"), "#!/bin/sh\n")],
    ["a folder for hooks", () => run("config", "core.hooksPath", "elsewhere")],
    ["a program in its settings", () => run("config", "gpg.program", "example")],
    ["a setting behind a header", () => appendFileSync(join(root, ".git", "config"), "[core] hooksPath = elsewhere\n")],
    ["other settings", () => run("config", "include.path", "elsewhere")],
    ["attributes", () => write(join(root, ".git", "info", "attributes"), "* filter=example\n")],
    ["objects somewhere else", () => write(join(root, ".git", "objects", "info", "alternates"), "elsewhere\n")],
    ["its repository somewhere else", () => { rmSync(join(root, ".git"), { recursive: true }); write(join(root, ".git"), `gitdir: ${join(base, "elsewhere")}\n`); }],
  ] as const) {
    test(`is not given with a .git that has ${title}`, () => {
      git(root);
      add();
      decide();
      refuses();
    });
  }

  test("is not given when a folder cannot be read", { skip: process.platform === "win32" || process.getuid?.() === 0 ? "needs file rights that count" : false }, () => {
    decide();
    mkdirSync(join(root, ".gsd", "runtime"));
    for (const folder of [root, join(root, ".gsd"), join(root, ".gsd", "runtime")]) {
      chmodSync(folder, 0);
      const settled = settleEmptyProject(root);
      chmodSync(folder, 0o700);
      refuses(settled);
    }
  });

  // Git does not use the first two.
  for (const [title, above, add] of [
    ["an empty .git folder", "folder", () => mkdirSync(join(root, ".git"))],
    ["a .git with a broken HEAD", "folder", () => write(join(root, ".git", "HEAD"), "not-a-ref\n")],
    ["a new .git", "folder", () => git(root)],
    ["a new .git, below a .git file", "file", () => git(root)],
    ["no .git, below a .git that Git does not use", "empty folder", () => {}],
  ] as const) {
    test(`is not given inside a repository to a folder with ${title}`, async () => {
      // Without a .git of its own the folder belongs to the checkout above, and so do its commands.
      const commandsRoot = title.startsWith("no .git") ? base : root;
      if (above === "folder") git(base);
      else if (above === "file") write(join(base, ".git"), `gitdir: ${join(base, "elsewhere")}\n`);
      else mkdirSync(join(base, ".git"));
      add();
      process.chdir(root);
      decide();
      for (const wroteBrief of [false, true]) refuses(settleEmptyProject(root, { wroteBrief }));
      const { ctx, questions } = context();
      assert.equal(await allowProjectCommands(ctx, root), false);
      assert.ok(questions[0].text.includes(`GSD asks once, because ${root} lies inside the Git repository ${base}.`), questions[0].text);
      const { ctx: remote, messages } = context(undefined, false);
      assert.equal(await allowProjectCommands(remote, root), false);
      assert.ok(messages[0].includes(`Folder: ${commandsRoot}. Inside the Git repository ${base} every folder needs a yes, also ${root}. On this computer, `), messages[0]);
      await assert.rejects(runVerificationGate({ cwd: root, projectFolder: root, preferenceCommands: ["npm test"] }), ProjectYesMissingError);
    });
  }

  // `folder` is a folder above the start folder that has project files. Null: there is none.
  for (const [title, folder, start, hasGsd] of [
    ["a repository with a package.json", ".", "src", false],
    ["a package of a repository with an empty .gsd", "packages/app", "packages/app/src", true],
    ["a repository with nothing else", null, "app", false],
    ["a repository with nothing else and an empty .gsd", null, "app", true],
  ] as const) {
    test(`is not given in an empty subfolder of ${title}`, async () => {
      git(root);
      if (!hasGsd) rmSync(join(root, ".gsd"), { recursive: true });
      const marker = join(base, "marker");
      if (folder) {
        write(join(root, folder, "package.json"), { scripts: { test: "node mark.cjs" } });
        write(join(root, folder, ".npmrc"), "registry=http://127.0.0.1:9/\n");
        write(join(root, folder, "mark.cjs"), `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran")\n`);
      }
      const sub = join(root, start);
      mkdirSync(sub, { recursive: true });
      process.chdir(sub);
      assert.equal(decideProjectTrust({ folder: sub, agentDir: getAgentDir() }).source, "undecided");
      for (const base of [sub, root]) {
        assert.equal(settleEmptyProject(base), false);
        assert.equal(mayRunProjectCommands(base), false);
        const { ctx, questions } = context();
        assert.equal(await allowProjectCommands(ctx, base), false);
        assert.equal(questions.length, 1);
        if (!folder) assert.ok(questions[0].text.includes(`because ${sub} lies inside the Git repository ${root}.`), questions[0].text);
        assert.ok(projectYesMissingText(base).includes(` Inside the Git repository ${root} every folder needs a yes, also ${sub}. `));
        await assert.rejects(runVerificationGate({ cwd: sub, projectFolder: base, preferenceCommands: ["npm test"] }), ProjectYesMissingError);
      }
      assert.equal(existsSync(marker), false);
    });
  }

  const commands = ["verification_commands:", "  - npm run mine"];
  const workspace = ["workspace:", "  mode: project"];
  for (const [title, text, why, asks] of [
    ["name commands", preferences(...commands), "your global preferences set verification_commands", "npm run mine   yours (global preferences)"],
    ["set a workspace", preferences(...workspace), "your global preferences set workspace",
      "No check commands yet. GSD asks once, also in a new, empty folder, because your global preferences set workspace. Auto mode will run the commands of its plan."],
    ["do both", preferences(...commands, ...workspace), "your global preferences set verification_commands and workspace", "npm run mine   yours (global preferences)"],
    ["cannot be used", "---\nworkspace: [\n---\n", "GSD cannot use your global preferences", "GSD could not read every file that can name commands, so there can be others."],
  ] as const) {
    test(`is not given when the preferences of the user ${title}, and GSD says so`, async () => {
      decide();
      writeOwn(text);
      refuses();
      const { ctx, questions } = context();
      assert.equal(await allowProjectCommands(ctx, root), false);
      const lines = questions[0].text.split("\n").map((line) => line.trim());
      assert.ok(lines.includes(asks), questions[0].text);
      assert.doesNotMatch(questions[0].text, /not a new, empty folder/);
      const { ctx: remote, messages } = context(undefined, false);
      assert.equal(await allowProjectCommands(remote, root), false);
      assert.ok(messages[0].includes(`Folder: ${root}. Every folder needs a yes, also a new, empty one, because ${why}. On this computer, `), messages[0]);
      assert.doesNotMatch(messages[0], /already has files/);
    });
  }

  test("a folder with files is the reason when the user has no such preferences", async () => {
    write(join(root, "README.md"), "# Example\n");
    decide();
    const { ctx, questions } = context();
    await allowProjectCommands(ctx, root);
    assert.match(questions[0].text, /GSD asks once, because this is not a new, empty folder\./);
    const { ctx: remote, messages } = context(undefined, false);
    await allowProjectCommands(remote, root);
    assert.match(messages[0], /\. A folder that already has files needs a yes\. On this computer, /);
  });

  test("is given before a command of GSD writes its own files", async () => {
    decide();
    const { ctx } = context();
    const { handleGSDCommand } = await import("../commands/dispatcher.ts");
    await handleGSDCommand("new-project --deep", { ...ctx, cwd: root } as never, {} as never).catch(() => {});
    // The command looks at its MCP server in the background. That process has the project as its folder.
    await probeAndCacheWorkflowMcp(root);
    assert.equal(existsSync(join(root, ".gsd", "PREFERENCES.md")), true, "the command has written");
    assert.equal(projectTrust(root)?.source, "empty");
  });

  test("a look at the state gives none", async () => {
    decide();
    const { ctx } = context();
    const { handleGSDCommand } = await import("../commands/dispatcher.ts");
    await handleGSDCommand("help", { ...ctx, cwd: root } as never, {} as never);
    assert.equal(projectTrust(root)?.source, "undecided");
  });

  test("never replaces a no", () => {
    decide({ flag: false });
    assert.equal(settleEmptyProject(root), false);
    assert.equal(mayRunProjectCommands(root), false);
  });
});

describe("the question", () => {
  for (const [answer, allowed, saves] of [
    [COMMANDS_YES, true, true], [COMMANDS_ONCE, true, false], [COMMANDS_NO, false, false], [undefined, false, false],
  ] as const) {
    test(`takes the answer ${answer ?? "Escape"}`, async () => {
      decide();
      plan("npm run lint");
      const { ctx, questions, messages } = context(answer);
      assert.equal(await allowProjectCommands(ctx, root), allowed);
      assert.deepEqual(savedAnswers(), saves ? { [root]: true } : {});
      assert.equal(mayRunProjectCommands(root), allowed);
      assert.equal(isProjectTrusted(root), false, "this process loads nothing else");
      assert.equal(messages.length, allowed ? 0 : 1);
      assert.equal(await allowProjectCommands(ctx, root), allowed);
      assert.equal(questions.length, allowed ? 1 : 2, "no second question after a yes");
      assert.deepEqual(projectTrustChildArgs(root), allowed && !saves ? ["--approve-for", `commands:${root}`] : []);
    });
  }

  test("has no option that the headless host picks by itself", async () => {
    decide();
    plan("npm run lint");
    const { ctx, questions } = context();
    await allowProjectCommands(ctx, root);
    assert.deepEqual(questions[0].options.filter((option) => /skip|cancel|exit|abort|not yet/i.test(option)), []);
  });

  test("has the no first, because Enter takes the first option", async () => {
    decide();
    plan("npm run lint");
    const { ctx, questions } = context();
    await allowProjectCommands(ctx, root);
    assert.deepEqual(questions[0].options, [COMMANDS_NO, COMMANDS_ONCE, COMMANDS_YES]);
  });

  test("says what each yes covers", () => {
    const lines = commandsQuestion(root, { commands: [], unreadable: false }, "Auto mode").split("\n");
    assert.deepEqual(lines.slice(1), [
      "No check commands yet. GSD asks once, because this is not a new, empty folder. Auto mode will run the commands of its plan.",
      '"Only this time": the commands of this run may start, nothing else.',
      '"Yes, for this project": the same now, and saved. From the next start, also of a worker, the yes covers the whole project with its extensions and settings.',
    ]);
  });

  test("does not say that there are no commands when a file cannot be read", () => {
    decide();
    write(join(root, "package.json"), "{ broken");
    const found = listProjectCommands(root);
    assert.deepEqual(found, { commands: [], unreadable: true });
    const text = commandsQuestion(root, found, "Auto mode");
    assert.doesNotMatch(text, /No check commands/);
    assert.match(text, /could not read every file that can name commands, so there can be others/);
  });

  test("shows ten commands, and control characters as text", () => {
    const commands = Array.from({ length: 12 }, (_, index) => ({ command: `echo \x1b[2J${index}`, source: "a\nb" }));
    const text = commandsQuestion(root, { commands, unreadable: false }, "The doctor");
    assert.equal(text.includes("\x1b"), false);
    assert.equal(text.split("\n").length, 15);
    assert.match(text, /and 2 more/);
    assert.match(text, /The doctor runs them with your rights/);
  });

  test("is not needed for a workflow that runs no command, and a no stops it", async () => {
    decide();
    plan("npm run lint");
    const workflow = { definition: { ...definition(), steps: [{ ...definition().steps[0], verify: undefined }] } };
    const { ctx, questions } = context();
    assert.equal(await allowProjectCommands(ctx, root, { workflow }), true);
    assert.equal(questions.length, 0);
    assert.equal(await allowProjectCommands(ctx, root, { workflow: { definition: definition() } }), false);
  });

  for (const folder of ["workflows", "workflow-defs"]) {
    test(`is needed for a workflow in .gsd/${folder}, also after a start that found no command`, async () => {
      decide();
      write(join(root, ".gsd", folder, "release.yaml"), "name: release\n");
      settleEmptyProject(root);
      const { ctx, questions } = context();
      assert.equal(await allowProjectCommands(ctx, root, { workflow: { definition: definition() }, who: "The workflow" }), false);
      assert.match(questions[0].text, /npm run check/);
    });
  }

  test("without a terminal there is a text and no question", async () => {
    decide();
    plan("npm run lint");
    const { ctx, questions, messages } = context(COMMANDS_YES, false);
    assert.equal(await allowProjectCommands(ctx, root), false);
    assert.equal(questions.length, 0);
    assert.deepEqual(messages, [projectYesMissingText(root)]);
  });
});

describe("the text of a refused start", () => {
  const saved = (answer: unknown) => write(join(getAgentDir(), "trust.json"), { [root]: answer });
  const cases: Array<[name: string, start: () => void, ending: RegExp]> = [
    ["no answer", () => decide(), /type \/trust and answer yes\. Then start gsd again and repeat your command\. .* gsd --approve headless \.\.\.$/],
    ["a saved no", () => { saved(false); decide(); }, /The saved answer is no\. To change it, type \/trust in a terminal/],
    ["a saved no from the parent process", () => { saved(false); decide({ flag: false }); }, /The saved answer is no\. To change it, type \/trust/],
    ["--no-approve", () => { saved(true); decide({ flag: false }); }, /--no-approve was given for this run\. .* \/trust/],
    ["a no from the parent process", () => { process.env.GSD_NO_FROM_PARENT = "1"; decide({ flag: false }); }, /This session inherited a no from the run that started it\. .* \/trust/],
    ["never", () => decide({ defaultProjectTrust: "never" }), /defaultProjectTrust is "never"/],
    ["an unreadable file", () => { write(join(getAgentDir(), "trust.json"), "{ broken"); decide(); }, /cannot be read: .*trust\.json/],
    ["another project", () => {}, /works for another project/],
  ];
  for (const [name, start, ending] of cases) {
    test(`tells how to allow it (${name})`, async () => {
      write(join(root, "package.json"), { scripts: { test: "node all.js" } });
      start();
      const text = projectYesMissingText(root);
      assert.ok(text.startsWith(`Auto-mode stopped — blocked: this project has no yes for its commands. Folder: ${root}. `), text);
      assert.match(text, ending);
      assert.doesNotMatch(text, /gsd auto|headless auto/, "it names no other command than that of the user");
      const { ctx, questions, messages } = context(COMMANDS_YES, false);
      assert.equal(await allowProjectCommands(ctx, root), false);
      assert.equal(questions.length, 0);
      assert.deepEqual(messages, [text]);
      // The reason is that of the decision, not of the file as it is now.
      saved(name === "a saved no from the parent process" ? true : false);
      assert.equal(projectYesMissingText(root), text);
    });
  }

  test("is the same for a workflow", async () => {
    decide();
    const { ctx, messages } = context(undefined, false);
    assert.equal(await allowProjectCommands(ctx, root, { workflow: { definition: definition(), own: true }, who: "The workflow" }), false);
    assert.deepEqual(messages, [projectYesMissingText(root)]);
    assert.doesNotMatch(messages[0], /gsd auto|headless auto/);
  });
});

describe("a start in a subfolder", () => {
  let repository: string;
  let sub: string;
  const store = (answers: Record<string, boolean>) => write(join(getAgentDir(), "trust.json"), answers);
  const start = (flag?: boolean) => decideProjectTrust({ folder: sub, agentDir: getAgentDir(), flag });
  /** GSD makes this folder when it first works in the repository. */
  const work = () => mkdirSync(join(repository, ".gsd"));

  beforeEach(() => {
    repository = join(base, "repository");
    sub = join(repository, "sub");
    mkdirSync(sub, { recursive: true });
    execFileSync("git", ["init", "--quiet", repository]);
  });

  for (const [before, after, allowed] of [[true, false, true], [false, true, false]] as const) {
    test(`keeps the answer that the repository had at the start (${before ? "yes" : "no"})`, () => {
      store({ [repository]: before });
      start();
      store({ [repository]: after });
      work();
      assert.equal(mayRunProjectCommands(repository), allowed);
      assert.equal(isProjectTrusted(repository), false, "its files stay unused");
      assert.equal(isProjectTrusted(sub), false);
      if (!allowed) assert.match(projectYesMissingText(repository), /The saved answer is no\. To change it/);
    });
  }

  test("/trust names both folders and both answers", async () => {
    const { ctx } = context(COMMANDS_YES);
    start();
    work();
    const describeNow = () => describeTrust(sub, projectTrust(sub)!).split("\n").slice(0, 3);
    const line = (answer: string) => [
      `Project: ${sub}`, "Trusted in this session: no answer yet, so not trusted",
      `Commands of this session run in ${repository}: ${answer}. To change the answer for that folder, start gsd there.`,
    ];
    assert.deepEqual(describeNow(), line("no answer yet, so not trusted"));
    write(join(repository, "package.json"), { scripts: { lint: "node all.js" } });
    assert.equal(await allowProjectCommands(ctx, repository), true);
    assert.deepEqual(savedAnswers(), { [repository]: true });
    assert.deepEqual(describeNow(), line("yes, your saved answer"));
  });

  test("a saved answer of the subfolder is named as such", () => {
    store({ [sub]: false });
    start();
    work();
    assert.equal(mayRunProjectCommands(repository), false);
    assert.ok(projectYesMissingText(repository).includes(`The saved answer for ${sub} is no.`));
    assert.ok(describeTrust(sub, projectTrust(sub)!).includes(`Commands of this session run in ${repository}: your saved answer for ${sub} counts there.`));
  });

  test("the answer to the question of the start counts for the repository too", () => {
    start();
    answerProjectTrust({ folder: sub, shownRoot: sub, trusted: true, saveIn: getAgentDir() });
    work();
    assert.equal(mayRunProjectCommands(repository), true);
    assert.equal(isProjectTrusted(repository), false);
    assert.deepEqual(projectTrustChildArgs(repository), ["--approve-for", `commands:${repository}`]);
  });

  test("the automatic yes is for the empty folder only", () => {
    write(join(repository, "package.json"), { scripts: { test: "node all.js" } });
    decideProjectTrust({ folder: sub, agentDir: getAgentDir(), flag: { approveFor: `empty:${sub}` } });
    work();
    assert.equal(mayRunProjectCommands(repository), false);
  });

  describe("that becomes a project of its own", () => {
    const text = () => `${sub} became a project of its own in this session. This gsd runs commands only in ${repository}. Start gsd again in ${sub}. Then repeat your command, or continue after a discussion with /gsd auto.`;
    /** What `/gsd new-project --deep` does first, with the folder that the commands ask for. */
    const newProject = () => {
      process.chdir(sub);
      assert.equal(projectRoot(), repository);
      write(join(sub, "package.json"), { scripts: { test: "node all.js" } });
      setPlanningDepth(currentDirectoryRoot(), "deep");
      assert.equal(projectRoot(), sub);
    };

    for (const [title, answers, flag] of [
      ["a saved yes for the repository", true, undefined], ["no answer", undefined, undefined], ["--approve", undefined, true],
    ] as const) {
      test(`runs no command there and asks nothing (${title})`, async () => {
        if (answers) store({ [repository]: answers });
        start(flag);
        newProject();
        const saved = savedAnswers();
        const { ctx, questions, messages } = context(COMMANDS_YES);
        assert.equal(await allowProjectCommands(ctx, projectRoot()), false);
        assert.equal(await allowProjectCommands(ctx, projectRoot(), { workflow: { definition: definition() }, who: "The workflow" }), false);
        assert.equal(settleEmptyProject(projectRoot()), false);
        assert.throws(() => runSlowEnvironmentChecks(projectRoot(), { includeTests: true }), ProjectYesMissingError);
        await assert.rejects(runVerificationGate({ cwd: sub, projectFolder: projectRoot(), preferenceCommands: ["node all.js"] }), ProjectYesMissingError);
        assert.equal(questions.length, 0);
        const refusal = `Auto-mode stopped — blocked: this project has no yes for its commands. Folder: ${sub}. ${text()}`;
        assert.deepEqual(messages, [refusal, refusal]);
        assert.deepEqual(savedAnswers(), saved);
        assert.ok(describeTrust(sub, projectTrust(sub)!).split("\n").includes(text()));
      });
    }

    test("the project of the start keeps its answer", () => {
      store({ [repository]: true });
      start();
      newProject();
      assert.equal(mayRunProjectCommands(repository), true);
      assert.equal(mayRunProjectCommands(sub), false);
    });

    test("also when the repository had the .gsd at the start", async () => {
      work();
      start(true);
      write(join(sub, ".gsd", "PREFERENCES.md"), preferences());
      _clearGsdRootCache();
      process.chdir(sub);
      assert.equal(mayRunProjectCommands(projectRoot()), false);
      assert.ok(projectYesMissingText(projectRoot()).endsWith(text()));
      const { ctx, messages } = context();
      const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>();
      registerTrust({ registerCommand: (name: string, { handler }: { handler: () => Promise<void> }) => commands.set(name, handler), on: () => {} } as unknown as Parameters<typeof registerTrust>[0]);
      await commands.get("trust")!("", { ...ctx, cwd: sub, hasUI: true });
      assert.deepEqual(messages, [`GSD has no trust decision for this folder.\n${text()}`]);
    });
  });

  test("there is no second folder when the start is in the root", () => {
    decide();
    assert.equal(otherCommandsTrust(root), undefined);
    assert.equal(describeTrust(root, projectTrust(root)!).includes("Commands of this session"), false);
  });

  for (const flag of [true, false, undefined]) {
    test(`its answer ${flag ?? "undecided"} counts for the commands of the repository`, () => {
      start(flag);
      work();
      assert.equal(mayRunProjectCommands(repository), flag === true);
      assert.equal(isProjectTrusted(repository), false);
    });
  }

  test("a yes for another project does not count", () => {
    const other = join(base, "other");
    mkdirSync(join(other, ".gsd"), { recursive: true });
    decideProjectTrust({ folder: other, agentDir: getAgentDir(), flag: true });
    assert.equal(mayRunProjectCommands(root), false);
  });
});

describe("the commands of a checkout with two projects", () => {
  const AUTO_REFUSAL = "Auto-mode stopped — blocked: this project has no yes for its commands.";
  const OTHER = "This gsd works for another project. Start gsd in that folder.";
  /** What the refusal says after the folder. */
  const refused: Array<[TwoProjects, string]> = [["outer no", "The saved answer is no. To change it"], ["other project", OTHER]];

  /** `/gsd new-project` starts auto mode for the folder of this process. Returns what happened after the refusal: nothing. */
  async function startAutoHere(t: TestContext, ctx: object) {
    const started: string[] = [];
    // An invalid project id ends a start that gets through at the first check of the session, before a model is called.
    process.env.GSD_PROJECT_ID = "invalid project id";
    t.after(() => { delete process.env.GSD_PROJECT_ID; autoSession.reset(); });
    const pi = { sendMessage: () => started.push("message"), on() {}, getThinkingLevel: () => "off", getActiveTools: () => [], setActiveTools() {} };
    const session = { ...ctx, cwd: process.cwd(), hasUI: true, newSession: async () => { started.push("session"); return { cancelled: true }; } };
    await startAuto(session as unknown as Parameters<typeof startAuto>[0], pi as unknown as Parameters<typeof startAuto>[1], currentDirectoryRoot(), false)
      .catch((error) => started.push(String(error)));
    return started;
  }

  for (const [kind, why] of refused) {
    const start = () => startWithTwoProjects(root, kind);

    test(`auto mode refuses before it starts anything (${kind})`, async (t) => {
      const { commandsRoot } = start();
      const { ctx, messages, questions } = context(COMMANDS_YES);
      assert.deepEqual(await startAutoHere(t, ctx), []);
      assert.equal(messages.length, 1, messages.join("\n"));
      assert.ok(messages[0].startsWith(`${AUTO_REFUSAL} Folder: ${commandsRoot}. ${why}`), messages[0]);
      assert.equal(questions.length, 0);
    });

    test(`no automatic yes counts (${kind})`, () => {
      assert.equal(settleEmptyProject(start().folder), false);
    });

    test(`a start is refused without a question (${kind})`, async () => {
      const { folder, commandsRoot } = start();
      const { ctx, messages, questions } = context(COMMANDS_YES);
      assert.equal(await allowProjectCommands(ctx, folder), false);
      assert.ok(messages[0].startsWith(`${AUTO_REFUSAL} Folder: ${commandsRoot}. ${why}`), messages[0]);
      assert.equal(questions.length, 0);
    });

    test(`the refusal names the project of the commands (${kind})`, () => {
      const { folder, commandsRoot } = start();
      assert.ok(projectYesMissingText(folder).startsWith(`${AUTO_REFUSAL} Folder: ${commandsRoot}. ${why}`), projectYesMissingText(folder));
    });

    test(`the doctor names the project of the commands (${kind})`, () => {
      const { folder, commandsRoot } = start();
      const text = doctorCheckNotRunText(folder, "build");
      assert.ok(text.startsWith(`Build check not run: this project has no yes for its commands. Folder: ${commandsRoot}. ${why}`), text);
    });

    test(`the commands may not run (${kind})`, () => {
      assert.equal(mayRunProjectCommands(start().folder), false);
    });

    test(`every runner is stopped (${kind})`, () => {
      const { folder } = start();
      assert.throws(() => requireProjectYes(folder), ProjectYesMissingError);
    });
  }

  test("/trust shows the no for the commands beside the yes for the files", () => {
    const { folder } = startWithTwoProjects(root, "outer no");
    assert.deepEqual(describeTrust(folder, projectTrust(folder)!).split("\n").slice(0, 3), [
      `Project: ${folder}`, "Trusted in this session: yes, your saved answer",
      `Commands of this session run in ${root}: no, your saved answer. To change the answer for that folder, start gsd there.`,
    ]);
  });

  test("/trust names the project of the commands when this process has no answer for it", () => {
    const { folder, app } = startWithTwoProjects(root, "other project");
    assert.deepEqual(describeTrust(folder, projectTrust(folder)!).split("\n").slice(0, 3), [
      `Project: ${root}`, "Trusted in this session: yes, for this run only",
      `The commands here belong to ${app}, and none of them runs. ${OTHER}`,
    ]);
  });

  test("with a yes for the checkout and a no for the subfolder, the commands run and its files stay unused", async () => {
    const { folder } = startWithTwoProjects(root, "inner no");
    const marker = join(base, "marker");
    write(join(folder, "mark.cjs"), `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran")\n`);
    const { ctx, messages } = context();
    assert.equal(await allowProjectCommands(ctx, folder), true);
    assert.deepEqual(messages, []);
    await runVerificationGate({ cwd: folder, projectFolder: folder, preferenceCommands: ["node mark.cjs"] });
    assert.equal(existsSync(marker), true);
    assert.equal(isProjectTrusted(folder), false);
  });

  test("auto mode asks once, for the checkout", async (t) => {
    startWithTwoProjects(root, "unanswered");
    const { ctx, messages, questions } = context(COMMANDS_NO);
    assert.deepEqual(await startAutoHere(t, ctx), []);
    assert.equal(questions.length, 1, messages.join("\n"));
    assert.ok(questions[0].text.startsWith(`Run the check commands in this project?   ${root}\n`), questions[0].text);
  });

  for (const [choice, saved] of [[COMMANDS_ONCE, false], [COMMANDS_YES, true]] as const) {
    test(`"${choice}" is for the checkout only`, async () => {
      const { folder } = startWithTwoProjects(root, "unanswered");
      const { ctx, messages } = context(choice);
      assert.equal(await allowProjectCommands(ctx, folder), true, messages.join("\n"));
      assert.deepEqual(savedAnswers(), saved ? { [root]: true } : {});
      assert.equal(mayRunProjectCommands(folder), true);
      assert.equal(projectTrust(folder)?.source, "undecided", "the question for the files stays open");
      assert.equal(isProjectTrusted(root), false);
    });
  }

  test("an answer does not count when the subfolder became a project during the question", async () => {
    const { folder, app } = startWithTwoProjects(root, "unanswered");
    const { ctx, messages } = context();
    ctx.ui.select = async () => { write(join(app, ".gsd", "PREFERENCES.md"), preferences()); return COMMANDS_YES; };
    assert.equal(await allowProjectCommands(ctx, folder), false);
    assert.deepEqual(messages, ["Nothing was started: this folder belongs to another project by now. Start gsd again."]);
    assert.deepEqual(savedAnswers(), {});
    // Also not for the new project, and not where this process has no answer.
    const answer = { trusted: true, commandsOnly: true, saveIn: getAgentDir() };
    assert.equal(answerProjectTrust({ ...answer, folder, shownRoot: app }), null);
    const other = startWithTwoProjects(root, "other project");
    assert.equal(answerProjectTrust({ ...answer, folder: other.folder, shownRoot: other.commandsRoot }), null);
    assert.deepEqual(savedAnswers(), {});
  });
});

describe("the answer for the commands is the same from the folder of the start and from the project", () => {
  const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=T", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { stdio: "pipe" });
  const save = (folder: string) => write(join(getAgentDir(), "trust.json"), { [folder]: true });
  const decideFor = (folder: string, flag?: boolean) => { decideProjectTrust({ folder, agentDir: getAgentDir(), flag }); return folder; };

  // Each gives the folder of the start. The value is whether its commands may run.
  const starts: Record<string, [() => string, boolean]> = {
    "a project at its root": [() => { save(root); return decideFor(root); }, true],
    "a subfolder without a .gsd": [() => {
      git("init", "-q");
      write(join(root, ".gsd", "PREFERENCES.md"), preferences());
      mkdirSync(join(root, "lib"));
      save(root);
      return decideFor(join(root, "lib"));
    }, true],
    "a no for the checkout and a yes for the subfolder": [() => startWithTwoProjects(root, "outer no").folder, false],
    "a yes for the checkout and a no for the subfolder": [() => startWithTwoProjects(root, "inner no").folder, true],
    "no answer for the checkout": [() => startWithTwoProjects(root, "unanswered").folder, false],
    "a yes for this run and another project": [() => startWithTwoProjects(root, "other project").folder, false],
    "a worktree that GSD made": [() => {
      git("init", "-q");
      write(join(root, ".gsd", "PREFERENCES.md"), preferences());
      git("commit", "-q", "--allow-empty", "-m", "first");
      const worktree = join(root, ".gsd-worktrees", "M001");
      git("worktree", "add", "-q", worktree);
      save(root);
      return decideFor(worktree);
    }, true],
    "the home folder": [() => { mkdirSync(join(base, "home", ".gsd"), { recursive: true }); return decideFor(join(base, "home"), true); }, false],
    "a new, empty folder": [() => { decide(); assert.equal(settleEmptyProject(root), true); return root; }, true],
    "a folder that became a project after the start": [() => {
      const { folder } = startWithTwoProjects(root, "inner no");
      write(join(folder, ".gsd", "PREFERENCES.md"), preferences());
      return folder;
    }, false],
  };
  for (const [title, [start, allowed]] of Object.entries(starts)) {
    test(title, () => {
      const folder = start();
      const project = resolveWorktreeProjectRoot(folder);
      assert.deepEqual(commandsDecision(folder), commandsDecision(project));
      assert.equal(projectYesMissingText(folder), projectYesMissingText(project));
      assert.equal(mayRunProjectCommands(folder), allowed);
    });
  }
});

describe("a start through another path of the same folder", () => {
  const link = (folder: string) => {
    const path = join(base, "alias");
    symlinkSync(folder, path, "junction");
    return path;
  };
  const MARK = "node mark.cjs";

  /** A free drive letter that stands for `folder`, or the reason why there is none. */
  function drive(t: TestContext, folder: string): { path: string } | { reason: string } {
    for (const letter of "ZYXWVUTSRQPONMLKJIHG") {
      if (existsSync(`${letter}:\\`)) continue;
      try {
        execFileSync("subst", [`${letter}:`, folder], { stdio: "pipe" });
      } catch {
        continue;
      }
      t.after(() => {
        process.chdir(cwd);
        execFileSync("subst", [`${letter}:`, "/D"], { stdio: "pipe" });
      });
      return { path: `${letter}:\\` };
    }
    return { reason: "no drive letter is free" };
  }

  /** The files belong to `app`, the commands to `root`. The answers are saved for these folders. */
  function assertBothProjects(folder: string, app: string, commandsAllowed: boolean): void {
    assert.deepEqual(projectTrust(folder), { root: app, trusted: !commandsAllowed, source: "saved" });
    assert.equal(isProjectTrusted(folder), !commandsAllowed);
    const { root: commandsRoot, trust } = commandsDecision(folder);
    assert.equal(commandsRoot, root);
    assert.equal(trust?.root, root);
    assert.equal(trust?.trusted, commandsAllowed);
    assert.equal(trust?.source, "saved");
    assert.equal(mayRunProjectCommands(folder), commandsAllowed);
  }

  for (const [kind, allowed] of [["outer no", false], ["inner no", true]] as const) {
    test(`a link outside the checkout: ${allowed ? "a yes" : "a no"} for the checkout counts for the commands`, () => {
      const { folder, app } = startWithTwoProjects(root, kind, link);
      assert.equal(folder, join(base, "alias"));
      assertBothProjects(folder, app, allowed);
    });

    test(`a mapped drive: ${allowed ? "a yes" : "a no"} for the checkout counts for the commands`, { skip: process.platform !== "win32" && "needs the drives of Windows" }, async (t) => {
      const app = join(root, "app");
      const marker = join(base, "marker");
      write(join(app, "mark.cjs"), `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran")\n`);
      write(join(app, "package.json"), { scripts: { build: MARK } });
      const mapped = drive(t, app);
      if ("reason" in mapped) return t.skip(mapped.reason);
      const { folder } = startWithTwoProjects(root, kind, () => mapped.path);
      assertBothProjects(folder, app, allowed);
      if (allowed) return;
      const issues: Parameters<typeof checkEnvironmentHealth>[1] = [];
      await checkEnvironmentHealth(folder, issues, { includeBuild: true });
      assert.equal(existsSync(marker), false, "the build does not run");
      const notRun = issues.filter(({ code }) => code === "env_check_not_run").map(({ message }) => message);
      assert.equal(notRun.length, 1, notRun.join("\n"));
      assert.ok(notRun[0].startsWith(`Build check not run: this project has no yes for its commands. Folder: ${root}. The saved answer is no.`), notRun[0]);
    });
  }
});

describe("a worktree of another project than that of the start", () => {
  const REFUSAL = "Auto-mode stopped — blocked: this project has no yes for its commands.";
  const files = {
    "mark.cjs": `require("node:fs").writeFileSync(require("node:path").join(__dirname, "marker"), "ran")\n`,
    "package.json": JSON.stringify({ scripts: { build: "node mark.cjs", test: "node mark.cjs" } }),
    ".git-origin": "",
    ".npmrc": "registry=http://127.0.0.1:9/\nfetch-retries=0\n",
  };
  const notRun = (issues: ReadonlyArray<{ code: string; message: string }>) =>
    issues.filter(({ code }) => code === "env_check_not_run").map(({ message }) => message);

  test("the commands there belong to the other project", (t) => {
    const { own, other, worktree } = startBesideOtherProject(t, base);
    assert.equal(mayRunProjectCommands(own), true);
    assert.deepEqual(commandsDecision(worktree), { root: other, trust: { root: other, trusted: false, source: "changed", commandsRoot: own } });
    assert.ok(projectYesMissingText(worktree).startsWith(`${REFUSAL} Folder: ${other}. `), projectYesMissingText(worktree));
  });

  test("a new start there does not follow the project that GSD_PROJECT_ROOT names", async (t) => {
    const { own, other, worktree } = startBesideOtherProject(t, base, files);
    startWithAnswers(worktree, { [own]: true, [other]: false });
    // The state of GSD is that of the project in the variable, so the worktree has no project that a yes could belong to.
    assert.equal(isProjectTrusted(worktree), false);
    const issues: Parameters<typeof checkEnvironmentHealth>[1] = [];
    await checkEnvironmentHealth(worktree, issues, { includeBuild: true });
    assert.equal(existsSync(join(worktree, "marker")), false);
    assert.equal(notRun(issues).length, 1);
    assert.ok(notRun(issues)[0].startsWith(`Build check not run: this project has no yes for its commands. Folder: ${worktree}. `), notRun(issues)[0]);
  });

  test("the doctor runs no script there", async (t) => {
    const { other, worktree } = startBesideOtherProject(t, base, files);
    const issues: Parameters<typeof checkEnvironmentHealth>[1] = [];
    await assert.doesNotReject(checkEnvironmentHealth(worktree, issues, { includeBuild: true }), "the doctor reports, and starts no check");
    assert.equal(notRun(issues).length, 1);
    assert.ok(notRun(issues)[0].startsWith(`Build check not run: this project has no yes for its commands. Folder: ${other}. `), notRun(issues)[0]);
    assert.throws(() => runSlowEnvironmentChecks(worktree, { includeTests: true }), ProjectYesMissingError);
    assert.throws(() => runFullEnvironmentChecks(worktree), ProjectYesMissingError);
    assert.equal(existsSync(join(worktree, "marker")), false);
  });

  test("the doctor does not check the remote there", { skip: process.platform === "win32" && "the Git stand-in is a shell script" }, async (t) => {
    const { worktree } = startBesideOtherProject(t, base, files);
    const checked = gitRemote(t, base, process.env);
    const issues: Parameters<typeof checkEnvironmentHealth>[1] = [];
    await checkEnvironmentHealth(worktree, issues, { includeRemote: true });
    assert.equal(checked(), false);
    assert.equal(notRun(issues)[0], "Git remote: not run, needs the project yes.");
  });

  test("the doctor names the project of a worktree, not that of GSD_PROJECT_ROOT", (t) => {
    const { own, other } = startBesideOtherProject(t, base);
    const worktree = join(own, ".gsd-worktrees", "M001");
    testGit(own, "worktree", "add", "-q", worktree);
    write(join(worktree, "package.json"), { scripts: { build: 5 } });
    process.env.GSD_PROJECT_ROOT = other;
    assert.deepEqual(runSlowEnvironmentChecks(worktree, { includeBuild: true }).map(({ message }) => message), [
      `Build check not run: the script "build" in package.json is not a text. Folder: ${own}.`,
    ]);
  });

  test("the look for packages before a task does not start npm there", async (t) => {
    const { own, worktree } = startBesideOtherProject(t, base, files);
    process.chdir(worktree);
    const task = { id: "T01", description: "npm install left-pad", files: [], inputs: [], expected_output: [], verify: "" } as unknown as TaskRow;
    const { checks } = await runPreExecutionChecks([task], worktree, { canonicalProjectRoot: own });
    assert.deepEqual(checks.filter(({ category }) => category === "package").map(({ message }) => message), [
      "Warning: not checked on npm, because this project has no yes for its commands",
    ]);
  });
});

describe("a worktree that GSD made for the project of the start", () => {
  const stateFolder = (gsd: string) => {
    const state = join(gsd, "projects", "abc123");
    mkdirSync(state, { recursive: true });
    return state;
  };
  /** Makes the state folder the `.gsd` of `project`. */
  const useState = (project: string, state: string) => {
    renameSync(join(project, ".gsd", "PREFERENCES.md"), join(state, "PREFERENCES.md"));
    rmSync(join(project, ".gsd"), { recursive: true });
    symlinkSync(state, join(project, ".gsd"), "junction");
  };
  const add = (repository: string, worktree: string) => { testGit(repository, "worktree", "add", "-q", worktree); return worktree; };

  // Each gives the project and the worktree, as GSD writes its path.
  const places: Record<string, () => [project: string, worktree: string]> = {
    "in the project": () => {
      const project = initializedProject(join(base, "own"));
      return [project, add(project, join(project, ".gsd-worktrees", "M001"))];
    },
    "in the state folder": () => {
      const project = initializedProject(join(base, "own"));
      useState(project, stateFolder(process.env.GSD_HOME!));
      return [project, add(project, join(project, ".gsd", "worktrees", "M001"))];
    },
    "in a state folder behind a link": () => {
      const project = initializedProject(join(base, "own"));
      const real = join(base, "elsewhere");
      mkdirSync(real);
      mkdirSync(dirname(process.env.GSD_HOME!), { recursive: true });
      symlinkSync(real, process.env.GSD_HOME!, "junction");
      useState(project, stateFolder(process.env.GSD_HOME!));
      return [project, add(project, join(project, ".gsd", "worktrees", "M001"))];
    },
    "in the state folder of a project in a subfolder of its repository": () => {
      const repository = join(base, "own");
      const project = join(repository, "app");
      write(join(project, "file.txt"), "text\n");
      testGit(repository, "init", "-q", "-b", "main");
      testGit(repository, "add", "--all");
      testGit(repository, "commit", "-q", "-m", "first");
      write(join(project, ".gsd", "PREFERENCES.md"), preferences());
      useState(project, stateFolder(process.env.GSD_HOME!));
      return [project, add(repository, join(project, ".gsd", "worktrees", "M001"))];
    },
    "in a .gsd-worktrees that is a link": () => {
      const project = initializedProject(join(base, "own"));
      mkdirSync(join(base, "elsewhere"));
      symlinkSync(join(base, "elsewhere"), join(project, ".gsd-worktrees"), "junction");
      return [project, add(project, join(project, ".gsd-worktrees", "M001"))];
    },
  };
  for (const [place, make] of Object.entries(places)) {
    test(`keeps the yes for its commands ${place}`, () => {
      const [project, worktree] = make();
      const another = initializedProject(join(base, "another"));
      for (const variable of [undefined, project, another]) {
        if (variable) process.env.GSD_PROJECT_ROOT = variable;
        startWithAnswers(project, { [project]: true, [another]: false });
        for (const folder of [worktree, realpathSync.native(worktree)]) {
          assert.deepEqual(commandsDecision(folder), { root: project, trust: { root: project, trusted: true, source: "saved" } }, `${folder}, GSD_PROJECT_ROOT ${variable}`);
        }
      }
    });
  }

  test("a worktree of a second clone in the same state folder belongs to that clone", () => {
    const state = stateFolder(process.env.GSD_HOME!);
    const project = initializedProject(join(base, "own"));
    const clone = join(base, "clone");
    testGit(base, "clone", "-q", project, clone);
    useState(project, state);
    symlinkSync(state, join(clone, ".gsd"), "junction");
    const worktree = add(clone, join(state, "worktrees", "M002"));
    startWithAnswers(project, { [project]: true });
    for (const folder of [worktree, join(project, ".gsd", "worktrees", "M002")]) {
      assert.deepEqual(commandsDecision(folder), { root: clone, trust: { root: clone, trusted: false, source: "changed", commandsRoot: project } });
      assert.equal(mayRunProjectCommands(folder), false);
    }
  });
});

describe("a folder without a real path", () => {
  const kinds: Record<string, (path: string) => void> = {
    "a missing folder": () => {},
    "a broken link": (path) => { symlinkSync(join(base, "gone"), path, "junction"); },
  };
  for (const [kind, make] of Object.entries(kinds)) {
    test(`runs no command, and the text names it (${kind})`, () => {
      const project = initializedProject(join(base, "own"));
      startWithAnswers(project, { [project]: true });
      const folder = join(project, "part");
      make(folder);
      assert.equal(mayRunProjectCommands(folder), false);
      assert.deepEqual(commandsDecision(folder), { trust: undefined });
      assert.ok(projectYesMissingText(folder).includes(` Folder: ${folder}. `), projectYesMissingText(folder));
      assert.throws(() => requireProjectYes(folder), ProjectYesMissingError);
      assert.equal(mayRunProjectCommands(project), true);
    });
  }
});

describe("without a yes", () => {
  const marker = () => join(base, "marker");
  const command = () => {
    write(join(root, "mark.cjs"), `require("node:fs").writeFileSync(${JSON.stringify(marker())}, "ran")\n`);
    return "node mark.cjs";
  };

  test("the check after a task runs nothing", async () => {
    decide();
    const options = { cwd: root, projectFolder: root, taskPlanVerify: command() };
    await assert.rejects(runVerificationGate(options), ProjectYesMissingError);
    const target = { id: "project", cwd: root, preferenceCommands: [command()] };
    await assert.rejects(runVerificationGateForTargets({ projectFolder: root, targets: [target] }), ProjectYesMissingError);
    assert.equal(existsSync(marker()), false);
  });

  test("a yes for the folder of the command does not count for the project", async () => {
    decide();
    const app = join(root, "app");
    mkdirSync(join(app, ".gsd"), { recursive: true });
    decideProjectTrust({ folder: app, agentDir: getAgentDir(), flag: true });
    await assert.rejects(runVerificationGate({ cwd: app, projectFolder: root, preferenceCommands: [command()] }), ProjectYesMissingError);
  });

  test("a check without commands is not refused", async () => {
    decide();
    assert.equal((await runVerificationGate({ cwd: root, projectFolder: root })).passed, true);
  });

  test("the build check of the doctor runs nothing", () => {
    decide();
    write(join(root, "package.json"), { scripts: { build: command() } });
    assert.throws(() => runSlowEnvironmentChecks(root, { includeBuild: true }), ProjectYesMissingError);
    assert.equal(existsSync(marker()), false);
  });

  test("the test check of the doctor runs nothing, also for a package.json with a byte order mark", () => {
    decide();
    write(join(root, "package.json"), `\uFEFF${JSON.stringify({ scripts: { test: command() } })}`);
    settleEmptyProject(root);
    assert.throws(() => runSlowEnvironmentChecks(root, { includeTests: true }), ProjectYesMissingError);
    assert.equal(existsSync(marker()), false);
  });

  test("npm audit does not start", () => {
    write(join(root, ".npmrc"), "registry=http://127.0.0.1:9/\n");
    write(join(root, "package.json"), { dependencies: { "left-pad": "1.0.0" } });
    decide();
    settleEmptyProject(root);
    const calls: string[] = [];
    const options = {
      gitDiff: () => { calls.push("git"); return ["package.json"]; },
      npmAudit: () => { calls.push("npm"); return { stdout: "{}", exitCode: 0 }; },
    };
    assert.deepEqual(runDependencyAudit(root, root, options), []);
    assert.deepEqual(calls, []);
  });

  test("npm view does not start, and the check says that it did not look", async (t) => {
    const requests: string[] = [];
    const server = createServer((request, response) => {
      requests.push(request.url ?? "");
      response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ name: "left-pad", "dist-tags": { latest: "1.0.0" }, versions: { "1.0.0": { name: "left-pad", version: "1.0.0" } } }));
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    t.after(() => { server.closeAllConnections(); server.close(); });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    write(join(root, ".npmrc"), `registry=http://127.0.0.1:${address.port}/\n`);
    decide();
    settleEmptyProject(root);
    process.chdir(root);
    const results = await checkPackageExistence([{ id: "T01", description: "npm install left-pad" } as TaskRow], root);
    assert.deepEqual(requests, []);
    assert.equal(results.length, 1);
    assert.match(results[0].message, /not checked on npm, because this project has no yes/);
    assert.notEqual(results[0].blocking, true);
  });
});

describe("the checks of the doctor", () => {
  const file = { packageManager: "yarn@4.0.0", scripts: { build: "node one.js", test: "node two.js" } };
  const commands = () => doctorChecks(root, ["build", "test"]).map(({ command }) => command?.command);

  for (const [title, mark] of [["with", "\uFEFF"], ["without", ""]]) {
    test(`use the package manager that package.json names (${title} a byte order mark)`, () => {
      write(join(root, "package.json"), `${mark}${JSON.stringify(file)}`);
      assert.deepEqual(commands(), ["yarn build", "yarn test"]);
      write(join(root, "pnpm-lock.yaml"), "");
      assert.deepEqual(commands(), ["pnpm build", "pnpm test"], "a lock file counts first");
    });
  }

  test("that the question shows are those that run", async () => {
    const marker = join(base, "marker");
    write(join(root, "mark.cjs"), `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran")\n`);
    const scripts = { build: "node mark.cjs" };
    write(join(root, "package.json"), { scripts });
    decide();
    process.chdir(root);
    const { ctx, questions } = context();
    ctx.ui.select = async (text) => {
      questions.push({ text, options: [] });
      // GSD must use the program that the question showed.
      write(join(root, "package.json"), { scripts, packageManager: "yarn@4.0.0" });
      return COMMANDS_ONCE;
    };
    await handleDoctor("--build", ctx as Parameters<typeof handleDoctor>[1], {} as Parameters<typeof handleDoctor>[2]);
    assert.equal(questions.length, 1);
    assert.match(questions[0].text, /npm run build/);
    assert.equal(existsSync(marker), true);
  });
});

test("with a yes, a doctor check whose program cannot be started is an error", (t) => {
  decide({ flag: true });
  write(join(root, "package.json"), { scripts: { build: "node one.js", test: "node two.js" } });
  const { PATH } = process.env;
  process.env.PATH = join(base, "no-programs");
  t.after(() => { process.env.PATH = PATH; });
  const results = runSlowEnvironmentChecks(root, { includeBuild: true, includeTests: true });
  assert.deepEqual(results.map(({ name, status, message }) => [name, status, message]), [
    ["check_not_run", "error", `Build check not run: npm cannot be started. Folder: ${root}.`],
    ["check_not_run", "error", `Test check not run: npm cannot be started. Folder: ${root}.`],
  ]);
});

test("the doctor checks origin only with the yes for commands", { skip: process.platform === "win32" }, async (t) => {
  const checked = gitRemote(t, base, process.env);
  write(join(root, ".git-origin"), "");
  write(join(root, "package.json"), { dependencies: { example: "1" } });
  decide();
  const issues: Parameters<typeof checkEnvironmentHealth>[1] = [];
  await checkEnvironmentHealth(root, issues, { includeRemote: true });
  assert.equal(checked(), false, "leave the remote unchecked without a yes");
  assert.ok(issues.some(issue => issue.code === "env_dependencies"), "keep the local checks");
  assert.deepEqual(issues.filter(issue => issue.code === "env_check_not_run"), [{
    code: "env_check_not_run", severity: "info", scope: "project", unitId: "environment",
    message: "Git remote: not run, needs the project yes.", fixable: false,
  }]);
  answerProjectTrust({ folder: root, shownRoot: root, trusted: true, commandsOnly: true });
  await checkEnvironmentHealth(root, [], { includeRemote: true });
  assert.equal(checked(), true, "check the remote with a yes");
});

describe("the doctor in a subfolder with its own .gsd", { skip: process.platform === "win32" }, () => {
  const scripts = { scripts: { build: "node mark.cjs", test: "node mark.cjs" } };

  /** What the doctor says for `folder` with these saved answers, as it does it in headless mode and for a browser page. */
  async function look(t: TestContext, folder: string, answers: Record<string, boolean>, manifest: object = scripts) {
    const marker = join(base, "marker");
    const checked = gitRemote(t, base, process.env);
    execFileSync("git", ["init", "-q", root]);
    mkdirSync(join(folder, ".gsd"), { recursive: true });
    mkdirSync(join(folder, "node_modules"));
    write(join(folder, ".git-origin"), "");
    write(join(folder, "package.json"), manifest);
    write(join(folder, "mark.cjs"), `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran")\n`);
    write(join(getAgentDir(), "trust.json"), answers);
    const messages = (issues: ReadonlyArray<{ code: string; message: string }>) =>
      issues.filter(({ code }) => code === "env_check_not_run").map(({ message }) => message);
    const { runGSDDoctor } = await import("../doctor.ts");
    const { runWebDoctor } = await import("../doctor-web.ts");
    decideProjectTrust({ folder, agentDir: getAgentDir() });
    const headless = messages((await runGSDDoctor(folder, { includeBuild: true })).issues);
    const full = () => runFullEnvironmentChecks(folder);
    const slow = () => runSlowEnvironmentChecks(folder, { includeTests: true });
    if (!answers[root]) for (const run of [full, slow]) assert.throws(run, ProjectYesMissingError);
    else for (const run of [full, slow]) assert.doesNotThrow(run);
    forgetDecisions();
    const browser = messages((await runWebDoctor(folder, { includeBuild: true })).issues);
    assert.deepEqual(browser, headless);
    return { messages: headless, remote: checked(), ran: existsSync(marker) };
  }

  test("follows a no for the checkout, also with a yes for the subfolder", async (t) => {
    const part = join(root, "part");
    const { messages, remote, ran } = await look(t, part, { [part]: true, [root]: false });
    assert.deepEqual([remote, ran], [false, false]);
    assert.equal(messages.length, 2, messages.join("\n"));
    assert.equal(messages[0], "Git remote: not run, needs the project yes.");
    assert.ok(messages[1]!.startsWith(`Build check not run: this project has no yes for its commands. Folder: ${root}. The saved answer`), messages[1]);
  });

  test("follows a yes for the checkout", async (t) => {
    assert.deepEqual(await look(t, join(root, "part"), { [root]: true }), { messages: [], remote: true, ran: true });
  });

  test("names the checkout when a script cannot start", async (t) => {
    const part = join(root, "part");
    const { messages } = await look(t, part, { [root]: true }, { scripts: { build: 5 } });
    assert.deepEqual(messages, [`Build check not run: the script "build" in package.json is not a text. Folder: ${root}.`]);
  });

  test("a project that is the root of its checkout follows its own answer", async (t) => {
    assert.deepEqual(await look(t, root, { [root]: true }), { messages: [], remote: true, ran: true });
  });

  /** The doctor as each host starts it. Only forensics never asks for a build. */
  const hosts = {
    "gsd headless doctor": async (folder: string) => (await (await import("../doctor.ts")).runGSDDoctor(folder, { includeBuild: true })).issues,
    "/gsd forensics": async (folder: string) => (await (await import("../forensics.ts")).buildForensicReport(folder)).doctorIssues,
    "a browser page": async (folder: string) => (await (await import("../doctor-web.ts")).runWebDoctor(folder, { includeBuild: true })).issues,
  };
  for (const [host, run] of Object.entries(hosts)) {
    /** Starts in `folder`, with a remote and a build script there. `named` is the project whose commands these are. */
    async function assertNothingRuns(t: TestContext, folder: string, named: string, flag?: true) {
      const checked = gitRemote(t, base, process.env);
      const marker = join(base, "marker");
      execFileSync("git", ["init", "-q", root]);
      write(join(folder, ".git-origin"), "");
      write(join(folder, "package.json"), scripts);
      write(join(folder, "mark.cjs"), `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran")\n`);
      process.env.GSD_DOCTOR_TRUST_ARGS = JSON.stringify(flag ? ["--approve-for", root] : []);
      t.after(() => { delete process.env.GSD_DOCTOR_TRUST_ARGS; });
      if (host !== "a browser page") decideProjectTrust({ folder, agentDir: getAgentDir(), flag });
      const notRun = (await run(folder)).filter(({ code }) => code === "env_check_not_run").map(({ message }) => message);
      assert.deepEqual([checked(), existsSync(marker)], [false, false], "no command runs");
      assert.equal(notRun[0], "Git remote: not run, needs the project yes.");
      const build = host === "/gsd forensics"
        ? "Build and test: not run, needs the project yes."
        : `Build check not run: this project has no yes for its commands. Folder: ${named}. `;
      assert.ok(notRun[1]?.startsWith(build), notRun[1]);
    }

    test(`${host} follows a no for the checkout`, async (t) => {
      const part = join(root, "part");
      mkdirSync(join(part, ".gsd"), { recursive: true });
      write(join(getAgentDir(), "trust.json"), { [part]: true, [root]: false });
      await assertNothingRuns(t, part, root);
    });

    test(`${host} runs no command of another project than that of the yes for this run`, async (t) => {
      const part = join(root, "part");
      for (const project of [root, part]) write(join(project, ".gsd", "PREFERENCES.md"), "---\nversion: 1\n---\n");
      await assertNothingRuns(t, join(part, "src"), part, true);
    });
  }
});

for (const mode of ["automatic", "forensics"]) {
  test(`${mode} checks use the command decision of this process`, { skip: process.platform === "win32" }, async (t) => {
    const checked = gitRemote(t, base, process.env);
    write(join(root, ".git-origin"), "");
    write(join(getAgentDir(), "trust.json"), { [root]: false });
    decide({ flag: true });
    if (mode === "automatic") {
      const { runGSDDoctor } = await import("../doctor.ts");
      await runGSDDoctor(root, { fix: true, automatic: true });
    } else {
      const { buildForensicReport } = await import("../forensics.ts");
      await buildForensicReport(root);
    }
    assert.equal(checked(), true, "the in-process yes checks origin");
  });
}

test("the doctor names a skipped remote only when requested and origin exists", { skip: process.platform === "win32" }, async (t) => {
  gitRemote(t, base, process.env);
  decide({ flag: false });
  const messages = async (includeRemote: boolean) => {
    const issues: Parameters<typeof checkEnvironmentHealth>[1] = [];
    await checkEnvironmentHealth(root, issues, { includeRemote });
    return issues.filter(issue => issue.code === "env_check_not_run").map(issue => issue.message);
  };
  assert.deepEqual(await messages(true), []);
  write(join(root, ".git-origin"), "");
  assert.deepEqual(await messages(false), []);
  assert.deepEqual(await messages(true), ["Git remote: not run, needs the project yes."]);
});

test("full environment checks require a yes at their own entry", () => {
  decide({ flag: false });
  assert.throws(() => runFullEnvironmentChecks(root), ProjectYesMissingError);
});
