// gsd-pi — Sessions, /gsd commands and the doctor in a project whose `.gsd` GSD may not use.

import assert from "node:assert/strict";
import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, test, type TestContext } from "node:test";

import { projectNotice, skippedProjectFiles } from "../../../shared/project-notice.ts";
import { protectedProjectFiles } from "../../../shared/project-trust-files.ts";
import { registerHooks } from "../bootstrap/register-hooks.ts";
import { handleGSDCommand } from "../commands/dispatcher.ts";
import { runGSDDoctor } from "../doctor.ts";
import { _resetNotificationStore } from "../notification-store.ts";
import { projectStateProblem } from "../paths.ts";
import { mayRunProjectCommands } from "../project-commands.ts";
import { ensureGsdSymlink } from "../repo-identity.ts";
import { isDestructiveConfirmationBlocking } from "../safety/destructive-confirmation.ts";
import { _resetLogs, peekLogs } from "../workflow-logger.ts";
import { approvedProject, refusedProject } from "./helpers/approved-project.ts";
import { contents, forgetDecisions, linkFolder, makeLinkedState, type LinkedStateFixture } from "./helpers/linked-state.ts";
import { startWithTwoProjects } from "./helpers/two-projects.ts";

const rootText = (target: string) =>
  `\`.gsd\` is a link to \`${target}\`, a different folder than GSD selected for this project. GSD uses it only with your yes for the project files: ` +
  "answer with `/trust`, or put `--approve` before the command for one run. A yes moves no data. " +
  "To use a real folder, first copy the state into it, then put it in the place of the link.";
const activityText = "`.gsd/activity` is a link. GSD keeps its own files inside the project's `.gsd` folder. " +
  "Put the real folder in its place. To keep the state on another disk, link the whole `.gsd` folder.";

/** A project whose `.gsd` leads to a folder with a file, and no answer of the user. */
function linkedProject(t: TestContext): LinkedStateFixture {
  const fixture = makeLinkedState(t);
  writeFileSync(join(fixture.outside, "note.md"), "note\n");
  linkFolder(join(fixture.project, ".gsd"), fixture.outside);
  return fixture;
}

interface Notice { message: string; level: string }

function context(cwd: string, hasUI = true) {
  const notices: Notice[] = [];
  const ui = new Proxy({ notify: (message: string, level = "info") => { notices.push({ message, level }); } } as Record<string, unknown>, {
    get: (target, name) => target[name as string] ?? (() => undefined),
  });
  const ctx = {
    cwd, hasUI, ui, isIdle: () => true, abort: () => undefined, getContextUsage: () => undefined,
    sessionManager: { getSessionId: () => "one", getEntries: () => [], getBranch: () => [], getCwd: () => cwd },
    modelRegistry: { getAvailable: () => [], getAll: () => [], find: () => undefined, isProviderRequestReady: () => false },
  };
  return { ctx: ctx as never, notices };
}

/** The handlers of the GSD extension, called one after the other as a session does. */
function session(t: TestContext) {
  const handlers = new Map<string, Array<(event: unknown, ctx: unknown) => unknown>>();
  const pi = new Proxy({
    on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) => { handlers.set(name, [...handlers.get(name) ?? [], handler]); },
    getActiveTools: () => [], getAllTools: () => [],
  } as Record<string, unknown>, { get: (target, name) => target[name as string] ?? (() => undefined) });
  registerHooks(pi as never, []);
  t.after(_resetNotificationStore);
  return async (name: string, event: object, ctx: unknown) => {
    const results = [];
    for (const handler of handlers.get(name) ?? []) results.push(await handler({ type: name, ...event }, ctx));
    return results.filter((result) => result !== undefined) as Array<{ block?: boolean; reason?: string }>;
  };
}

describe("a checkout where the files and the commands belong to different projects", () => {
  // `app` in `project` has the linked `.gsd`; its commands belong to `project`.
  for (const [kind, usable, runsCommands] of [["inner no", false, true], ["outer no", true, false], ["unanswered", false, false]] as const) {
    test(`the link needs the yes of its own folder: ${kind}`, async (t) => {
      const cwd = process.cwd();
      t.after(() => process.chdir(cwd));
      const { project, outside } = makeLinkedState(t);
      linkFolder(join(project, "app", ".gsd"), outside);
      const { folder } = startWithTwoProjects(project, kind);
      const text = usable ? undefined : rootText(outside);
      assert.equal(projectStateProblem(folder), text);
      assert.equal(mayRunProjectCommands(folder), runsCommands);
      const { issues } = await runGSDDoctor(folder);
      assert.deepEqual(issues.filter(({ code }) => code === "state_folder_not_usable").map(({ message }) => message), usable ? [] : [text]);
    });
  }
});

describe("a session in a project with a .gsd that needs a yes", () => {
  test("handles a message, writes nothing in the target and tells it once", async (t) => {
    const { project, outside } = linkedProject(t);
    const before = contents(outside);
    _resetLogs();
    const { ctx, notices } = context(project);
    const run = session(t);
    const call = { toolCallId: "one", toolName: "bash", input: { command: "echo ok" } };
    const answer = { role: "assistant", content: [{ type: "text", text: "Done." }], stopReason: "stop" };
    await run("session_start", { reason: "startup" }, ctx);
    for (let turn = 0; turn < 2; turn += 1) {
      await run("before_agent_start", { prompt: "Hello", systemPrompt: "" }, ctx);
      await run("message_update", { message: answer, assistantMessageEvent: { type: "text_delta" } }, ctx);
      assert.deepEqual(await run("tool_call", call, ctx), []);
      await run("tool_execution_start", { ...call, args: call.input }, ctx);
      await run("tool_result", { ...call, content: [], isError: false }, ctx);
      await run("tool_execution_end", { ...call, result: { content: [] }, isError: false }, ctx);
      await run("agent_end", { messages: [answer] }, ctx);
    }
    await run("session_before_compact", { preparation: { messagesToSummarize: [answer], turnPrefixMessages: [] } }, ctx);
    assert.deepEqual(peekLogs().filter(({ message }) => message.includes("snapshot")), []);
    await run("session_compact", {}, ctx);
    await run("session_switch", { reason: "new" }, ctx);
    await run("session_shutdown", {}, ctx);
    assert.deepEqual(notices.filter(({ message }) => message.includes(".gsd")), [{ message: rootText(outside), level: "warning" }]);
    assert.deepEqual(contents(outside), before);
  });

  test("names a linked entry in the same way", async (t) => {
    const { project, outside } = makeLinkedState(t);
    mkdirSync(join(project, ".gsd"));
    linkFolder(join(project, ".gsd", "activity"), outside);
    const { ctx, notices } = context(project);
    await session(t)("session_start", { reason: "startup" }, ctx);
    assert.deepEqual(notices.filter(({ message }) => message.includes(".gsd")), [{ message: activityText, level: "warning" }]);
    assert.deepEqual(contents(outside), {});
  });

  test("writes the notice to the error output without a screen", async (t) => {
    const { project, outside } = linkedProject(t);
    const lines: string[] = [];
    t.mock.method(process.stderr, "write", (text: string | Uint8Array) => { lines.push(String(text)); return true; });
    const { ctx, notices } = context(project, false);
    const run = session(t);
    await run("session_start", { reason: "startup" }, ctx);
    await run("before_agent_start", { prompt: "Hello", systemPrompt: "" }, ctx);
    assert.deepEqual(lines.filter((line) => line.includes(".gsd")), [`[gsd] ${rootText(outside)}\n`]);
    assert.deepEqual(notices, []);
  });

  test("uses the folder after a yes, and says it again after a no", async (t) => {
    const { project, outside } = linkedProject(t);
    const { ctx, notices } = context(project);
    const run = session(t);
    const told = () => notices.filter(({ message }) => message === rootText(outside)).length;
    await run("session_start", { reason: "startup" }, ctx);
    approvedProject(project);
    await run("before_agent_start", { prompt: "Hello", systemPrompt: "" }, ctx);
    assert.equal(told(), 1);
    (ctx as { ui: { notify: (text: string) => void } }).ui.notify("Example notice");
    assert.match(readFileSync(join(outside, "notifications.jsonl"), "utf8"), /Example notice/);
    await run("agent_end", { messages: [] }, ctx);
    refusedProject(project);
    await run("before_agent_start", { prompt: "Hello", systemPrompt: "" }, ctx);
    assert.equal(told(), 2);
    await run("session_shutdown", {}, ctx);
  });

  test("still blocks writes to the files of GSD and asks before a destructive command", async (t) => {
    const { project } = linkedProject(t);
    const { ctx } = context(project);
    const run = session(t);
    await run("session_start", { reason: "startup" }, ctx);
    const blocked = async (toolName: string, input: object) => (await run("tool_call", { toolCallId: `${toolName}-${JSON.stringify(input)}`, toolName, input }, ctx)).some(({ block }) => block);
    assert.equal(await blocked("write", { path: join(project, ".gsd", "STATE.md"), content: "x" }), true);
    assert.equal(await blocked("bash", { command: "echo x > .gsd/gsd.db" }), true);
    assert.equal(await blocked("write", { path: join(project, "file.txt"), content: "x" }), false);

    const command = { command: "rm -rf build" };
    assert.equal(await blocked("bash", command), true);
    assert.equal(isDestructiveConfirmationBlocking(project), true);
    await run("tool_result", {
      toolCallId: "question", toolName: "ask_user_questions", isError: false, content: [],
      input: { questions: [{ id: "destructive_confirm", options: [{ label: "Run it" }, { label: "Do not run it" }] }] },
      details: { response: { answers: { destructive_confirm: { selected: "Run it" } } } },
    }, ctx);
    assert.equal(await blocked("bash", command), false, "after the yes of the user it runs once");
    assert.equal(await blocked("bash", command), true);
    await run("agent_end", { messages: [] }, ctx);
    assert.equal(isDestructiveConfirmationBlocking(project), false, "the question ends with the turn");
  });
});

describe("a /gsd command in a project with a .gsd that GSD may not use", () => {
  const pi = new Proxy({}, { get: () => () => undefined }) as never;

  for (const command of ["status", "next", "auto", "quick fix it", "export --html", "config"]) {
    test(`stops and names the folder: ${command}`, async (t) => {
      const { project, outside } = linkedProject(t);
      const before = contents(outside);
      const { ctx, notices } = context(project);
      await handleGSDCommand(command, ctx, pi);
      assert.deepEqual(notices, [{ message: rootText(outside), level: "error" }]);
      assert.deepEqual(contents(outside), before);
    });
  }

  test("stops and names a linked entry, in a state folder in the home of GSD too", async (t) => {
    const { project, outside } = makeLinkedState(t);
    linkFolder(join(ensureGsdSymlink(project), "activity"), outside);
    const { ctx, notices } = context(project);
    await handleGSDCommand("status", ctx, pi);
    assert.deepEqual(notices, [{ message: activityText, level: "error" }]);
    assert.deepEqual(contents(outside), {});
  });

  test("the doctor reports the folder and nothing else", async (t) => {
    const { project, outside } = linkedProject(t);
    const before = contents(outside);
    const { ctx, notices } = context(project);
    await handleGSDCommand("doctor", ctx, pi);
    await handleGSDCommand("doctor --json", ctx, pi);
    assert.equal(notices.length, 2);
    assert.equal(notices[0]!.level, "warning");
    assert.ok(notices[0]!.message.includes(rootText(outside)), notices[0]!.message);
    const { ok, issues } = JSON.parse(notices[1]!.message) as { ok: boolean; issues: Array<{ code: string; message: string; severity: string }> };
    assert.equal(ok, false);
    assert.deepEqual(issues.map(({ code, message, severity }) => [code, message, severity]), [["state_folder_not_usable", rootText(outside), "error"]]);
    await runGSDDoctor(project, { fix: true });
    assert.deepEqual(contents(outside), before);
  });
});

describe("the question at the start", () => {
  test("names the folder that .gsd leads to, and the list of skipped files does not repeat it", (t) => {
    const { project, outside } = linkedProject(t);
    mkdirSync(join(outside, "skills"));
    const names = [`.gsd (a link to ${outside})`, ".gsd/skills"];
    assert.deepEqual(protectedProjectFiles(project), names);
    writeFileSync(join(outside, "PREFERENCES.md"), "---\ngit:\n  worktree_post_create: ./hook.sh\n---\n");
    assert.deepEqual(protectedProjectFiles(project), [...names, "git.worktree_post_create"]);
    refusedProject(project);
    const notice = projectNotice(skippedProjectFiles(project)) ?? "";
    assert.ok(notice.includes(".gsd/skills"), notice);
    assert.equal(notice.includes("a link to"), false, notice);
  });

  test("does not name a state folder of the project", (t) => {
    const { project } = makeLinkedState(t);
    ensureGsdSymlink(project);
    forgetDecisions();
    assert.deepEqual(protectedProjectFiles(project), []);
    unlinkSync(join(project, ".gsd"));
    assert.deepEqual(protectedProjectFiles(project), []);
  });
});
