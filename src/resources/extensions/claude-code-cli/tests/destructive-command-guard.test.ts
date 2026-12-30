// #3588. Drive the SDK options the provider actually registers. Commands are data only.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { query, type Options } from "@anthropic-ai/claude-agent-sdk";
import { autoSession } from "../../gsd/auto-runtime-state.ts";
import { registerHooks } from "../../gsd/bootstrap/register-hooks.ts";
import { closeDatabase } from "../../gsd/gsd-db.ts";
import { resetDestructiveConfirmation } from "../../gsd/safety/destructive-confirmation.ts";
import { buildSdkOptions, streamViaClaudeCode } from "../stream-adapter.ts";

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
async function chat(t: TestContext, answer: string) {
	const cwd = workspace(t);
	let options: Options | undefined;
	const stream = streamViaClaudeCode({ id: "claude-sonnet-4-6" } as any, {
		messages: [{ role: "user", content: "Test", timestamp: 0 }],
	}, {
		cwd,
		extensionUIContext: {
			custom: async () => answer === "timeout" ? { answers: {}, interrupted: true } : undefined,
			select: async () => answer === "cancel" ? undefined : answer,
		},
		async *_sdkQueryForTest(args: { options: Options }) {
			options = args.options;
			yield { type: "result", subtype: "success", result: "done", usage: {}, is_error: false };
		},
	} as any);
	await stream.result();
	assert.ok(options?.onElicitation);
	return { check: shellCheck(t, options), elicit: options.onElicitation };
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

test("a headless first-option default is not a destructive confirmation", async (t) => {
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
});

test("an unresolved Claude Code block pauses auto mode only at agent_end", async (t) => {
	const previous = process.cwd();
	t.after(() => {
		process.chdir(previous);
		closeDatabase();
		autoSession.reset();
	});
	const { cwd, check } = fixture(t, "execute-task");
	const messages: string[] = [];
	const ui = { notify: (message: string) => messages.push(message), setStatus() {}, setWidget() {} };
	const end: Array<(event: unknown, ctx: unknown) => Promise<void>> = [];
	const pi = { on(name: string, handler: typeof end[number]) { if (name === "agent_end") end.push(handler); } };
	mkdirSync(join(cwd, ".gsd"));
	autoSession.reset();
	autoSession.active = true;
	autoSession.basePath = cwd;
	registerHooks(pi as any, []);
	await check();
	assert.equal(autoSession.active, true);
	for (const handler of end) await handler({ messages: [] }, { cwd, ui });
	assert.match(messages.join("\n"), /Destructive-command confirmation/);
	assert.equal(autoSession.paused, true);
});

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
