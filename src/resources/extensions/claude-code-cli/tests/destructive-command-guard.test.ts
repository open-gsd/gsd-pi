// #3588. Drive the SDK options the provider actually registers. Commands are data only.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { query, type Options } from "@anthropic-ai/claude-agent-sdk";
import { runRpcMode } from "@gsd/agent-modes/modes/rpc/rpc-mode.js";
import type { ExtensionUIContext } from "@gsd/pi-coding-agent";
import { AnswerInjector } from "../../../../headless-answers.ts";
import { handleExtensionUIRequest } from "../../../../headless-ui.ts";
import askUserQuestions, { resetAskUserQuestionsCache } from "../../ask-user-questions.ts";
import { autoSession } from "../../gsd/auto-runtime-state.ts";
import { registerHooks } from "../../gsd/bootstrap/register-hooks.ts";
import { closeDatabase } from "../../gsd/gsd-db.ts";
import {
	confirmDestructiveCommand, consumeDestructiveConfirmation, peekPendingDestructiveCommand,
	requestDestructiveConfirmation, resetDestructiveConfirmation,
} from "../../gsd/safety/destructive-confirmation.ts";
import { destructiveCommandGuard } from "../destructive-command-guard.ts";
import { buildSdkOptions, streamViaClaudeCode } from "../stream-adapter.ts";
import { setClaudeCodeProjectTrusted } from "../untrusted-project.ts";

// The fixture names its workflow server in the project, which counts with a yes.
setClaudeCodeProjectTrusted(true);

const command = "echo terraform apply";
const request = {
	serverName: "workflow",
	message: "Run the command?",
	requestedSchema: {
		type: "object",
		properties: { destructive_confirm: { type: "string", oneOf: [{ const: "Yes" }, { const: "No" }] } },
	},
};

function workspace(t: TestContext) {
	const cwd = mkdtempSync(join(tmpdir(), "gsd-destructive-"));
	t.after(() => {
		resetDestructiveConfirmation(cwd);
		rmSync(cwd, { recursive: true, force: true });
	});
	writeFileSync(join(cwd, ".mcp.json"), JSON.stringify({ mcpServers: { workflow: { command: "gsd-mcp-server" } } }));
	return cwd;
}

function fixture(t: TestContext, gsdPhase?: string, extra: Options = {}) {
	const cwd = workspace(t);
	const options = buildSdkOptions("claude-sonnet-4-6", "", undefined, { cwd, gsdPhase, ...extra }) as Options;
	return { cwd, options, check: shellCheck(t, options) };
}

function shellCheck(t: TestContext, options: Options) {
	return async function check(value = command, tool = "Bash") {
		for (const entry of options.hooks?.PreToolUse ?? []) {
			if (!new RegExp(`^(?:${entry.matcher})$`).test(tool)) continue;
			for (const hook of entry.hooks) {
				const result = await hook({
					hook_event_name: "PreToolUse", tool_name: tool, tool_input: { command: value },
					cwd: options.cwd!, session_id: "fixture", transcript_path: "", tool_use_id: "test",
				}, "test", { signal: t.signal });
				if ("hookSpecificOutput" in result && result.hookSpecificOutput?.hookEventName === "PreToolUse") {
					assert.equal(result.hookSpecificOutput.permissionDecision, "deny");
					return result.hookSpecificOutput.permissionDecisionReason;
				}
			}
		}
	};
}

// Capture the provider's own elicitation callback, including the workflow server binding.
async function chat(t: TestContext, answer: string | ExtensionUIContext) {
	const cwd = workspace(t);
	let options: Options | undefined;
	const stream = streamViaClaudeCode({ id: "claude-sonnet-4-6" } as any, {
		messages: [{ role: "user", content: "Test", timestamp: 0 }],
	}, {
		cwd,
		extensionUIContext: typeof answer === "string" ? {
			custom: async () => answer === "timeout" ? { answers: {}, interrupted: true } : undefined,
			select: async () => answer === "cancel" ? undefined : answer,
		} : answer,
		async *_sdkQueryForTest(args: { options: Options }) {
			options = args.options;
			yield { type: "result", subtype: "success", result: "done", usage: {}, is_error: false };
		},
	} as any);
	await stream.result();
	assert.ok(options?.onElicitation);
	return { cwd, check: shellCheck(t, options), elicit: options.onElicitation };
}

test("denies classified shell commands in chat and execute-task with their native labels", async (t) => {
	for (const phase of [undefined, "execute-task"]) {
		const { check } = fixture(t, phase);
		for (const tool of ["Bash", "PowerShell", "Monitor"]) {
			assert.match(await check("rm -rf x", tool) ?? "", /recursive delete/);
			assert.match(await check("git push --force origin main", tool) ?? "", /force push/);
			assert.match(await check("git reset --hard", tool) ?? "", /hard reset/);
			assert.match(await check("terraform destroy", tool) ?? "", /IaC apply\/destroy/);
		}
	}
});

test("leaves ordinary commands and quoted text alone", async (t) => {
	const { check } = fixture(t);
	for (const value of ["git push origin main", "rm one.txt", 'grep "rm -rf"']) {
		assert.equal(await check(value), undefined);
	}
});

test("a workflow Yes allows the same command once", async (t) => {
	const { check, elicit } = await chat(t, "Yes");
	assert.match(await check() ?? "", /mcp__workflow__ask_user_questions.*destructive_confirm/);
	const answer = await elicit(request, { signal: t.signal });
	assert.deepEqual(answer, { action: "accept", content: { destructive_confirm: "Yes" } });
	assert.equal(await check(), undefined);
	assert.match(await check() ?? "", /HARD BLOCK/);
});

test("a workflow Yes counts in a project without a yes, through GSD's own server", async (t) => {
	const previous = process.env.GSD_WORKFLOW_MCP_COMMAND;
	process.env.GSD_WORKFLOW_MCP_COMMAND = "own-workflow-server";
	setClaudeCodeProjectTrusted(false);
	t.after(() => {
		setClaudeCodeProjectTrusted(true);
		if (previous === undefined) delete process.env.GSD_WORKFLOW_MCP_COMMAND;
		else process.env.GSD_WORKFLOW_MCP_COMMAND = previous;
	});
	const { check, elicit } = await chat(t, { select: async () => "Yes", custom: async () => undefined, notify() {} } as unknown as ExtensionUIContext);
	assert.match(await check() ?? "", /mcp__gsd-workflow__ask_user_questions.*destructive_confirm/);
	await elicit(request, { signal: t.signal });
	assert.match(await check() ?? "", /HARD BLOCK/);
	await elicit({ ...request, serverName: "gsd-workflow" }, { signal: t.signal });
	assert.equal(await check(), undefined);
});

for (const scenario of ["No", "cancel", "timeout", "different command", "unrelated server"]) {
	test(`keeps the command blocked after ${scenario}`, async (t) => {
		const { check, elicit } = await chat(t, ["No", "cancel", "timeout"].includes(scenario) ? scenario : "Yes");
		await check();
		const serverName = scenario === "unrelated server" ? "other" : request.serverName;
		const result = await elicit({ ...request, serverName }, { signal: t.signal });
		assert.equal(result.action, scenario === "cancel" ? "cancel" : scenario === "timeout" ? "decline" : "accept");
		if (scenario === "different command") assert.match(await check("git reset --hard") ?? "", /hard reset/);
		assert.match(await check() ?? "", /HARD BLOCK/);
	});
}

// Exercise the real RPC select dialog and headless responder, including the
// fallback used when a supervised run times out.
function headlessUI(t: TestContext, injector?: AnswerInjector) {
	const input = new PassThrough();
	const output = new PassThrough();
	t.mock.getter(process, "stdin", () => input as unknown as typeof process.stdin);
	t.mock.getter(process, "stdout", () => output as unknown as typeof process.stdout);
	t.after(() => { input.end(); output.end(); });
	output.on("data", (line) => {
		const event = JSON.parse(line);
		if (event.type !== "extension_ui_request") return;
		if (injector?.tryHandle(event, data => input.write(data))) return;
		handleExtensionUIRequest(event, {
			sendUIResponse(id: string, response: object) {
				input.write(JSON.stringify({ type: "extension_ui_response", id, ...response }) + "\n");
			},
		} as any);
	});
	let ui!: ExtensionUIContext;
	void runRpcMode({
		async bindExtensions(options: { uiContext: ExtensionUIContext }) { ui = options.uiContext; },
		subscribe() { return () => {}; },
	} as any);
	return ui;
}

const labels = ["Yes, abort the merge and reset", "No, keep my changes"];
const question = {
	id: "destructive_confirm_merge", header: "Merge", question: "Run the command?",
	options: labels.map(label => ({ label, description: "" })),
};

test("headless Claude Code leaves destructive confirmation pending regardless of labels", async (t) => {
	const { cwd, check, elicit } = await chat(t, headlessUI(t));
	await check();
	const field = { type: "string", title: question.header, oneOf: labels.map(label => ({ const: label })) };
	const result = await elicit({
		...request, requestedSchema: { type: "object", properties: { [question.id]: field } },
	}, { signal: t.signal });
	assert.equal(result.action, "cancel");
	assert.equal(peekPendingDestructiveCommand(cwd), command);
	assert.match(await check() ?? "", /HARD BLOCK/);
});

test("headless built-in Bash leaves destructive confirmation pending regardless of labels", async (t) => {
	const cwd = workspace(t);
	const ctx = { cwd, hasUI: true, ui: headlessUI(t) };
	type Handler = (event: unknown, ctx: unknown) => Promise<any>;
	const handlers: Record<string, Handler[]> = {};
	registerHooks({ on(name: string, handler: Handler) { (handlers[name] ??= []).push(handler); } } as any, []);
	const blocked = async () => {
		const bash = { toolName: "bash", toolCallId: "test", input: { command } };
		for (const handler of handlers.tool_call) if ((await handler(bash, ctx))?.block) return true;
		return false;
	};
	assert.equal(await blocked(), true);
	let tool: any;
	askUserQuestions({ registerTool(value: unknown) { tool = value; } } as any);
	t.after(resetAskUserQuestionsCache);
	const input = { questions: [question] };
	const result = await tool.execute("question", input, t.signal, undefined, ctx);
	for (const handler of handlers.tool_result) await handler({ toolName: tool.name, input, ...result }, ctx);
	assert.equal(result.details.cancelled, true);
	assert.equal(peekPendingDestructiveCommand(cwd), command);
	assert.equal(await blocked(), true);
});

test("headless destructive confirmation accepts only an exact answer file entry", async (t) => {
	const injector = new AnswerInjector({ questions: { destructive_confirm: labels[0] } });
	injector.observeEvent({ type: "tool_execution_start", toolName: "ask_user_questions", input: { questions: [question] } });
	const ui = headlessUI(t, injector);
	const { sequentialSelectFallback } = await import("../../shared/question-routing.ts");
	assert.equal(await sequentialSelectFallback([question], { ui }, t.signal), null);
	const exact = { ...question, id: "destructive_confirm" };
	const result = await sequentialSelectFallback([exact], { ui }, t.signal);
	assert.equal(result?.answers[exact.id].selected, labels[0]);
	assert.equal(injector.getStats().questionsAnswered, 1);
});

test("a guard error denies the command without exposing the exception", async (t) => {
	const hook = destructiveCommandGuard(workspace(t), null).hooks[0];
	const result = await hook({
		hook_event_name: "PreToolUse", tool_name: "Bash",
		tool_input: { get command() { throw new Error("internal details"); } },
		cwd: process.cwd(), session_id: "fixture", transcript_path: "", tool_use_id: "test",
	}, "test", { signal: t.signal });
	assert.ok("hookSpecificOutput" in result && result.hookSpecificOutput?.hookEventName === "PreToolUse");
	assert.equal(result.hookSpecificOutput.permissionDecision, "deny");
	assert.match(result.hookSpecificOutput.permissionDecisionReason ?? "", /guard failed/i);
	assert.doesNotMatch(result.hookSpecificOutput.permissionDecisionReason ?? "", /internal details/);
});

test("Claude Code accepts an exact answer file entry but no first-option default", async (t) => {
	const path = join(workspace(t), "answers.json");
	writeFileSync(path, JSON.stringify({ defaults: { strategy: "first_option" } }));
	const previous = process.env.GSD_HEADLESS_ANSWERS_PATH;
	t.after(() => {
		if (previous === undefined) delete process.env.GSD_HEADLESS_ANSWERS_PATH;
		else process.env.GSD_HEADLESS_ANSWERS_PATH = previous;
	});
	process.env.GSD_HEADLESS_ANSWERS_PATH = path;
	const { check, elicit } = await chat(t, "Yes");
	await check();
	assert.equal((await elicit(request, { signal: t.signal })).action, "cancel");
	assert.match(await check() ?? "", /HARD BLOCK/);
	const exactPath = join(workspace(t), "exact.json");
	writeFileSync(exactPath, JSON.stringify({ questions: { destructive_confirm: "Yes" } }));
	process.env.GSD_HEADLESS_ANSWERS_PATH = exactPath;
	assert.equal((await elicit(request, { signal: t.signal })).action, "accept");
	assert.equal(await check(), undefined);
});

test("confirmation keys follow the native resolver for folder and drive-letter case", (t) => {
	const stored = String.raw`C:\WorkerTree`;
	const alias = String.raw`c:\workerTree`;
	const native = realpathSync.native;
	t.mock.method(realpathSync, "native", (path: string) => path === alias || path === stored ? stored : native(path));
	t.after(() => resetDestructiveConfirmation(stored));
	requestDestructiveConfirmation(command, stored);
	assert.equal(peekPendingDestructiveCommand(alias), command);
	confirmDestructiveCommand(alias);
	assert.equal(consumeDestructiveConfirmation(command, stored), true);
	assert.equal(consumeDestructiveConfirmation(command, alias), false);
});

test("distinct folders differing only in case never share approval", (t) => {
	const root = workspace(t);
	const first = join(root, "WorkerTree");
	const second = join(root, "workerTree");
	mkdirSync(first);
	if (existsSync(second)) return t.skip("temporary filesystem ignores case");
	mkdirSync(second);
	t.after(() => {
		resetDestructiveConfirmation(first);
		resetDestructiveConfirmation(second);
	});
	requestDestructiveConfirmation(command, first);
	confirmDestructiveCommand(first);
	assert.equal(consumeDestructiveConfirmation(command, second), false);
	assert.equal(consumeDestructiveConfirmation(command, first), true);
});

test("an unresolved Claude Code block pauses auto mode only at agent_end", t => checkPause(t, "original"));
test("agent_end finds the same request through a linked .gsd folder", t => checkPause(t, "linked"));
test("agent_end pauses for a case-only spelling of the same folder", t => checkPause(t, "case"));

async function checkPause(t: TestContext, spelling: "original" | "linked" | "case") {
	const previous = process.cwd();
	t.after(() => {
		process.chdir(previous);
		closeDatabase();
		autoSession.reset();
	});
	const { cwd, check } = fixture(t, "execute-task");
	let contextPath = cwd;
	if (spelling === "linked") {
		contextPath = join(workspace(t), ".gsd");
		symlinkSync(cwd, contextPath, "junction");
	} else if (spelling === "case") {
		contextPath = join(dirname(cwd), basename(cwd).toUpperCase());
		if (!existsSync(contextPath)) return t.skip("temporary filesystem distinguishes case");
		contextPath = contextPath.replace(/^[A-Za-z]:/, drive =>
			drive === drive.toUpperCase() ? drive.toLowerCase() : drive.toUpperCase());
	}
	const messages: string[] = [];
	const ui = { notify: (message: string) => messages.push(message), setStatus() {}, setWidget() {} };
	const end: Array<(event: unknown, ctx: unknown) => Promise<void>> = [];
	const pi = { on(name: string, handler: typeof end[number]) { if (name === "agent_end") end.push(handler); } };
	mkdirSync(join(cwd, ".gsd"));
	autoSession.reset();
	autoSession.active = true;
	autoSession.basePath = contextPath;
	registerHooks(pi as any, []);
	assert.match(await check() ?? "", /HARD BLOCK/);
	assert.equal(autoSession.active, true);
	for (const handler of end) await handler({ messages: [] }, { cwd: contextPath, ui });
	assert.match(messages.join("\n"), /Destructive-command confirmation/);
	assert.equal(autoSession.paused, true);
}

test("execute-task without the question tool tells the model to end the turn", async (t) => {
	const { check, options } = fixture(t, "execute-task", { onElicitation: async () => ({ action: "cancel" }) });
	assert.ok(!options.allowedTools?.includes("mcp__workflow__ask_user_questions"));
	const reason = await check() ?? "";
	assert.match(reason, /do not retry/i);
	assert.match(reason, /end the turn.*pause/i);
	assert.doesNotMatch(reason, /ask_user_questions/);
});

test("caller hooks compose with the projection guard", async (t) => {
	const caller = t.mock.fn(async () => ({}));
	const { check } = fixture(t, undefined, { hooks: { PreToolUse: [{ matcher: "Bash", hooks: [caller] }] } });
	await check("echo hello");
	assert.equal(caller.mock.callCount(), 1);
	assert.match(await check("echo hello > .gsd/milestones/M001/M001-ROADMAP.md") ?? "", /gsd_plan_milestone/);
});

test("the SDK delivers the denial to the CLI before it would run Bash", { timeout: 15_000 }, async (t) => {
	const { cwd, options } = fixture(t, "execute-task");
	const path = join(cwd, "claude.mjs");
	// Speak stream-json over stdio. Only a result is emitted, even if no hook denies.
	writeFileSync(path, `
		import { createInterface } from "node:readline";
		const send = value => console.log(JSON.stringify(value));
		let callbacks = [];
		for await (const line of createInterface({ input: process.stdin })) {
			const { request, request_id, response } = JSON.parse(line);
			if (request?.subtype === "initialize") {
				callbacks = request.hooks.PreToolUse.filter(h => new RegExp(h.matcher).test("Bash")).flatMap(h => h.hookCallbackIds);
				send({ type: "control_response", response: { subtype: "success", request_id, response: {} } });
			} else if (!response) continue;
			const decision = response?.response?.hookSpecificOutput;
			const callback_id = callbacks.shift();
			if (decision?.permissionDecision === "deny" || !callback_id) {
				send({ type: "result", subtype: "success", session_id: "fixture", is_error: false,
					result: decision?.permissionDecision === "deny" ? decision.permissionDecisionReason : "would run" });
				break;
			}
			send({ type: "control_request", request_id: callback_id, request: { subtype: "hook_callback", callback_id,
				tool_use_id: "test", input: { hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "${command}" } } } });
		}
	`);
	const abortController = new AbortController();
	t.after(() => abortController.abort());
	const stream = query({ prompt: "test", options: { ...options, pathToClaudeCodeExecutable: path, abortController } });
	let reason = "";
	for await (const message of stream) {
		if (message.type === "result" && message.subtype === "success") reason = message.result;
	}
	assert.match(reason, /IaC apply\/destroy/);
});
