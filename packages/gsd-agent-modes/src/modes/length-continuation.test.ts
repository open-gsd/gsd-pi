import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { createAgentSession } from "@gsd/agent-core";
import {
	createAssistantMessageEventStream, fauxAssistantMessage as answer, fauxText, fauxThinking, fauxToolCall,
	type AssistantMessage,
} from "@gsd/pi-ai";
import { DefaultResourceLoader, ModelRegistry, SessionManager, SettingsManager } from "@gsd/pi-coding-agent";
import { AuthStorage } from "@gsd/pi-coding-agent/core/auth-storage.js";
import { runPrintMode } from "./print-mode.js";
import { runRpcMode } from "./rpc/rpc-mode.js";

const cut = (text = "A") => answer(text, { stopReason: "length" });
const failure = (errorMessage: string) => answer("", { stopReason: "error", errorMessage });
const invalid = () => answer(fauxToolCall("read", {}), { stopReason: "toolUse" });
function usage(message: AssistantMessage, input: number, output = 0) {
	return { ...message, usage: { ...message.usage, input, output, totalTokens: input + output } };
}

async function scripted(t: TestContext, answers: AssistantMessage[], persist = false) {
	const dir = mkdtempSync(join(tmpdir(), "output-limit-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const authStorage = AuthStorage.inMemory();
	const modelRegistry = await ModelRegistry.inMemory(authStorage);
	const requests: string[] = [];
	modelRegistry.registerProvider("fixture", {
		authMode: "externalCli", api: "length-test", baseUrl: "local://fixture", isReady: () => true,
		models: [{
			id: "local", name: "local", reasoning: false, input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024,
		}],
		streamSimple(model, context) {
			requests.push(context.messages.at(-1)!.role);
			const next = answers.shift() ?? answer("unexpected request");
			const message = { ...next, provider: model.provider, model: model.id, timestamp: Date.now() + 1 };
			const stream = createAssistantMessageEventStream();
			const reason = message.stopReason;
			if (reason === "pending") throw new Error("Expected a completed fixture message");
			if (reason === "error" || reason === "aborted") stream.push({ type: "error", reason, error: message });
			else stream.push({ type: "done", reason, message });
			return stream;
		},
	});
	await modelRegistry.refresh({ allowNetwork: false });
	const settingsManager = SettingsManager.inMemory({
		defaultProvider: "fixture", defaultModel: "local",
		compaction: { enabled: true, reserveTokens: 1000, keepRecentTokens: 4 },
		retry: { enabled: true, baseDelayMs: 1, maxRetries: 1 },
	});
	const resourceLoader = new DefaultResourceLoader({
		cwd: dir, agentDir: dir, settingsManager, noExtensions: true,
		extensionFactories: [pi => {
			pi.on("session_before_compact", ({ preparation: { firstKeptEntryId, tokensBefore } }) =>
				({ compaction: { summary: "Earlier work", firstKeptEntryId, tokensBefore } }));
		}],
	});
	await resourceLoader.reload();
	const sessionManager = persist ? SessionManager.create(dir, dir) : SessionManager.inMemory(dir);
	const { session } = await createAgentSession({
		cwd: dir, agentDir: dir, authStorage, modelRegistry, sessionManager, settingsManager, resourceLoader,
	});
	t.after(() => session.dispose());
	const ends: number[] = [];
	const halts: AssistantMessage[] = [];
	const errors: AssistantMessage[] = [];
	const compactions: string[] = [];
	session.subscribe(event => {
		if (event.type === "agent_end") ends.push(requests.length);
		if (event.type === "compaction_start") compactions.push(event.reason);
		if (event.type === "message_end" && event.message.role === "assistant" && event.message.stopReason === "error") {
			errors.push(event.message);
			if (event.message.errorMessage?.startsWith("[length-halt]")) halts.push(event.message);
		}
	});
	return { session, requests, ends, halts, errors, compactions };
}

const local = fauxToolCall("read", { path: "unused" });
const external = { ...local, externalResult: { content: [fauxText("done")], isError: false } };
for (const [name, steps] of [
	["three continuations across failed tools", [cut(), invalid(), cut(), invalid(), cut(), invalid(), cut()]],
	["full context on the next cut", [cut(), usage(cut(""), 8192)]],
	["cut text fills the remaining context", [cut(), usage(cut(), 8000, 192)]],
	["no output space on a silent stop", [cut(), usage(answer(""), 8192)]],
	["no output space after a failed tool", [cut(), usage(invalid(), 8100, 92)]],
	["failed tool before silent overflow", [cut(), invalid(), usage(answer(""), 8400)]],
	["no request after agent_end on explicit overflow", [cut(), failure("prompt is too long")]],
	["tool resends share the budget", [cut(), answer(local, { stopReason: "length" }), cut(), cut(), cut()]],
	["a provider diagnostic cannot restart a halt", [
		cut(), cut(), cut(), { ...usage(cut(), 7300), errorMessage: "prompt is too long: 9000 tokens > 8192 maximum" },
	]],
] as const) {
	test(`output limit stops once for ${name}`, async t => {
		const { session, requests, ends, halts, errors, compactions } = await scripted(t, [...steps]);
		const log = t.mock.method(console, "log", () => {});
		const error = t.mock.method(console, "error", () => {});
		const exit = t.mock.method(process, "exit", (() => undefined) as never);
		await runPrintMode(session, { mode: "text", initialMessage: "go" });
		assert.equal(requests.length, steps.length);
		assert.deepEqual(ends, [steps.length]);
		assert.deepEqual(compactions, []);
		assert.equal(halts.length, 1);
		assert.deepEqual(errors, halts);
		assert.equal(halts[0].usage.totalTokens, 0);
		assert.deepEqual(error.mock.calls.map(c => c.arguments), [[halts[0].errorMessage]]);
		assert.equal(log.mock.callCount(), 0);
		assert.deepEqual(exit.mock.calls.map(c => c.arguments), [[1]]);
	});
}

const toolCut = answer([fauxText("progress"), local], { stopReason: "length" });
const progress = answer([fauxText("progress"), fauxToolCall("read", {})], { stopReason: "toolUse" });
const thinkingCut = answer(fauxThinking("reasoning"), { stopReason: "length" });
for (const [name, steps] of [
	["a cut local call", [toolCut, answer(local, { stopReason: "toolUse" }), answer("done")]],
	["an external call and cut text", [answer([external, fauxText("partial")], { stopReason: "length" })]],
	["thinking only", [thinkingCut]],
	["whitespace only", [cut("  ")]],
] as const) {
	test(`output limit leaves ${name} to Pi`, async t => {
		const { session, requests, ends, errors } = await scripted(t, [...steps]);
		await session.prompt("go");
		assert.deepEqual(ends, [steps.length]);
		assert.deepEqual(errors, []);
		if (steps.length > 1) {
			assert.deepEqual(requests, ["user", "toolResult", "toolResult"]);
			const failed = session.state.messages.find(m => m.role === "toolResult");
			assert.match(JSON.stringify(failed), /re-issue the tool call/i);
		}
	});
}

for (const [name, steps, method] of [
	["a text cut", [cut()], "steer"],
	["a thinking cut", [thinkingCut], "steer"],
	["a tool cut", [toolCut], "steer"],
	["the fourth cut", [cut(), cut(), cut(), cut()], "followUp"],
] as const) {
	test(`output limit processes ${method} during ${name} in the same run`, async t => {
		const { session, requests, ends, errors } = await scripted(t, [...steps, answer("NEW reply")]);
		session.subscribe(async event => {
			if (event.type === "message_end" && event.message.role === "assistant" &&
				event.message.stopReason === "length" && requests.length === steps.length) await session[method]("NEW");
		});
		await session.prompt("go");
		assert.deepEqual(ends, [steps.length + 1]);
		assert.deepEqual(errors, []);
		assert.equal(requests.at(-1), "user");
		assert.match(JSON.stringify(session.state.messages.at(-1)), /NEW reply/);
		assert.equal(session.getLastAssistantText(), "NEW reply");
	});
}

test("output limit keeps a completed answer that exactly fills the context", async t => {
	const { session } = await scripted(t, [cut(), usage(answer("B"), 8000, 192)]);
	const log = t.mock.method(console, "log", () => {});
	const exit = t.mock.method(process, "exit", (() => undefined) as never);
	await runPrintMode(session, { mode: "text", initialMessage: "go" });
	assert.equal(exit.mock.callCount(), 0);
	assert.deepEqual(log.mock.calls.map(c => c.arguments), [["AB"]]);
});

test("output limit preserves text through threshold compaction", async t => {
	const { session, requests } = await scripted(t, [cut(), usage(answer("B"), 7300)]);
	const log = t.mock.method(console, "log", () => {});
	await runPrintMode(session, { mode: "text", initialMessage: "go" });
	assert.deepEqual(requests, ["user", "user"]);
	assert.ok(session.sessionManager.getEntries().some(e => e.type === "compaction"));
	assert.deepEqual(log.mock.calls.map(c => c.arguments), [["AB"]]);
});

test("output limit after overflow compaction cannot continue", async t => {
	const { session, requests, halts, compactions } = await scripted(t, [usage(answer(""), 8400), cut()]);
	await session.prompt("go");
	assert.deepEqual(compactions, ["overflow"]);
	assert.equal(requests.length, 2);
	assert.equal(halts.length, 1);
});

test("output limit keeps the prefix exactly once when the final turn has no text", async t => {
	const { session, requests } = await scripted(t, [cut(), answer(fauxThinking("done"))]);
	const log = t.mock.method(console, "log", () => {});
	await runPrintMode(session, { mode: "text", initialMessage: "go" });
	assert.equal(requests.length, 2);
	assert.deepEqual(log.mock.calls.map(c => c.arguments), [["A"]]);
});

test("output limit respects a user stop before sending a continuation", async t => {
	const { session, requests } = await scripted(t, [cut()]);
	session.subscribe(event => {
		if (event.type === "turn_end") session.agent.abort("user");
	});
	const log = t.mock.method(console, "log", () => {});
	const error = t.mock.method(console, "error", () => {});
	const exit = t.mock.method(process, "exit", (() => undefined) as never);
	await runPrintMode(session, { mode: "text", initialMessage: "go" });
	assert.equal(requests.length, 1);
	assert.equal(log.mock.callCount(), 0);
	assert.equal(error.mock.callCount(), 1);
	assert.deepEqual(exit.mock.calls.map(c => c.arguments), [[1]]);
});

test("output limit respects a stop on a full context", async t => {
	const { session, requests, compactions } = await scripted(t, [cut(), usage(answer(""), 8400)]);
	session.subscribe(event => {
		if (event.type === "turn_end" && requests.length === 2) session.agent.abort("user");
	});
	await session.prompt("go");
	assert.equal(requests.length, 2);
	assert.deepEqual(compactions, []);
});

test("output limit budget spans retries and resets on new user and custom requests", async t => {
	const { session, requests, halts } = await scripted(t, [
		cut(), cut(), failure("overloaded_error"), cut(), cut(), cut(), answer("done"), cut(), answer("done"),
	]);
	await session.prompt("one");
	assert.equal(requests.length, 5);
	assert.equal(halts.length, 1);
	await session.sendCustomMessage({ customType: "dispatch", content: "two", display: false }, { triggerTurn: true });
	await session.prompt("three");
	assert.equal(requests.length, 9);
	assert.equal(halts.length, 1);
});

test("output limit exits 1 in JSON with one terminal error message", async t => {
	const { session } = await scripted(t, [cut(), cut(), cut(), cut()]);
	const log = t.mock.method(console, "log", () => {});
	const exit = t.mock.method(process, "exit", (() => undefined) as never);
	await runPrintMode(session, { mode: "json", initialMessage: "go" });
	const events = log.mock.calls.map(c => JSON.parse(c.arguments[0]));
	assert.equal(events.filter(e => e.type === "message_end" && e.message.stopReason === "error").length, 1);
	assert.deepEqual(exit.mock.calls.map(c => c.arguments), [[1]]);
});

test("output limit joins the answer across a provider retry", async t => {
	const { session, requests } = await scripted(t, [cut(), failure("overloaded_error"), answer("B")]);
	const log = t.mock.method(console, "log", () => {});
	await runPrintMode(session, { mode: "text", initialMessage: "go" });
	assert.equal(requests.length, 3);
	assert.deepEqual(log.mock.calls.map(c => c.arguments), [["AB"]]);
});

test("output limit lets a queued prompt replace the partial answer", async t => {
	const { session, requests } = await scripted(t, [cut(), cut("new"), answer(" text")]);
	session.subscribe(async event => {
		if (event.type === "turn_end" && requests.length === 1) await session.followUp("next");
	});
	const log = t.mock.method(console, "log", () => {});
	await runPrintMode(session, { mode: "text", initialMessage: "go" });
	assert.equal(requests.length, 3);
	assert.deepEqual(log.mock.calls.map(c => c.arguments), [["new text"]]);
	assert.equal(session.getLastAssistantText(), "new text");
});

test("output limit print reports cancellation instead of the previous overload", async t => {
	const { session } = await scripted(t, [cut(), failure("overloaded_error")]);
	session.subscribe(event => {
		if (event.type === "auto_retry_start") queueMicrotask(() => session.abortRetry());
	});
	const error = t.mock.method(console, "error", () => {});
	const exit = t.mock.method(process, "exit", (() => undefined) as never);
	await runPrintMode(session, { mode: "text", initialMessage: "go" });
	assert.deepEqual(error.mock.calls.map(c => c.arguments), [["Retry cancelled"]]);
	assert.deepEqual(exit.mock.calls.map(c => c.arguments), [[1]]);
});

test("output limit fails JSON when the continuation is declined", async t => {
	const { session } = await scripted(t, [cut(), failure("declined")]);
	t.mock.method(console, "log", () => {});
	const exit = t.mock.method(process, "exit", (() => undefined) as never);
	await runPrintMode(session, { mode: "json", initialMessage: "go" });
	assert.deepEqual(exit.mock.calls.map(c => c.arguments), [[1]]);
});

function captureRpcOutput(t: TestContext) {
	const output = new PassThrough();
	let data = "";
	output.setEncoding("utf8").on("data", chunk => { data += chunk; });
	t.mock.getter(process, "stdout", () => output as unknown as typeof process.stdout);
	return () => data.trim().split("\n").map(line => JSON.parse(line));
}

for (const [steps, expected] of [
	[[cut(), answer("B")], "AB"],
	[[cut(), cut("B"), cut("C"), answer("D")], "ABCD"],
] as const) {
	for (const reopen of [false, true]) {
		for (const command of ["/copy", "get_last_assistant_text"]) {
			test(`${command} returns all ${steps.length} parts ${reopen ? "after reopening" : "live"}`, async t => {
				const { session } = await scripted(t, [...steps], reopen);
				await session.prompt("go");
				if (reopen) {
					assert.ok(session.sessionFile);
					assert.ok(await session.switchSession(session.sessionFile));
				}

				if (command === "/copy") {
					assert.equal(session.getLastAssistantText(), expected);
					return;
				}

				const input = new PassThrough();
				t.mock.getter(process, "stdin", () => input as unknown as typeof process.stdin);
				const readEvents = captureRpcOutput(t);
				void runRpcMode(session);
				const response = once(process.stdout, "data");
				input.end(JSON.stringify({ type: command }) + "\n");
				await response;
				assert.deepEqual(readEvents(), [{ type: "response", command, success: true, data: { text: expected } }]);
			});
		}
	}
}

for (const [name, steps, expected] of [
	["uncut text blocks", [answer([fauxText("A"), fauxText("B")])], "AB"],
	["a cut after a tool call", [progress, cut(), answer("B")], "AB"],
	["a tool call after a cut", [cut(), invalid(), answer("done")], "done"],
	["thinking only", [thinkingCut], undefined],
	["thinking after a cut", [cut(), thinkingCut], "A"],
	["a silent stop after a cut", [cut(), answer(fauxThinking("done"))], "A"],
	["a retry", [cut(), failure("overloaded_error"), answer("B")], "AB"],
	["compaction", [cut(), usage(answer("B"), 7300)], "AB"],
	["the fourth cut", [cut(), cut(), cut(), cut()], undefined],
	["a declined continuation", [cut(), failure("declined")], undefined],
	["a partial error", [cut(), answer("B", { stopReason: "error", errorMessage: "declined" })], "B"],
	["a partial abort", [cut(), answer("B", { stopReason: "aborted" })], "B"],
] as const) {
	test(`last assistant text handles ${name}`, async t => {
		const { session } = await scripted(t, [...steps]);
		await session.prompt("go");
		assert.equal(session.getLastAssistantText(), expected);
	});
}

for (const [name, steps, recovery] of [
	["four cuts", [cut(), cut(), cut(), cut()]],
	["a follow_up at the fourth cut", [cut(), cut(), cut(), cut(), answer("NEW reply")]],
	["a successful retry", [cut(), failure("overloaded_error"), answer("B")]],
	["successful compaction recovery", [usage(answer(""), 8400), answer("B")], "compaction_start"],
	["a retry before the fourth cut", [cut(), failure("overloaded_error"), cut(), cut(), cut()]],
	["a declined continuation", [cut(), failure("declined")]],
	["a cancelled retry", [cut(), failure("overloaded_error")]],
	["a cut after compaction", [usage(answer(""), 8400), cut()], "compaction_start"],
	["a retry before the first cut", [failure("overloaded_error"), cut(), cut(), cut(), cut()], "auto_retry_start"],
] as const) {
	test(`output limit reports one RPC v2 result for ${name}`, async t => {
		const { session, requests, errors } = await scripted(t, [...steps]);
		const input = new PassThrough();
		t.mock.getter(process, "stdin", () => input as unknown as typeof process.stdin);
		const readEvents = captureRpcOutput(t);
		const cancel = name === "a cancelled retry";
		const prompt = t.mock.method(session, "prompt");
		session.subscribe(event => {
			if (event.type === "auto_retry_start" && cancel) queueMicrotask(() => session.abortRetry());
			if (name === "a follow_up at the fourth cut" && requests.length === 4 &&
				event.type === "message_end" && event.message.role === "assistant" && event.message.stopReason === "length") {
				input.write('{"type":"follow_up","message":"NEW"}\n');
			}
		});
		void runRpcMode(session);
		input.write('{"type":"init"}\n{"type":"prompt","message":"go"}\n');
		await prompt.mock.calls[0].result;
		input.end();
		const events = readEvents();
		const completions = events.filter((e: { type: string }) => e.type === "execution_complete");
		assert.equal(completions.length, 1);
		if (name === "a follow_up at the fourth cut") {
			const queued = events.find((e: { command: string }) => e.command === "follow_up");
			assert.ok(queued, "expected follow_up to run");
			assert.equal(completions[0].runId, queued.runId);
			assert.match(JSON.stringify(session.state.messages.at(-1)), /NEW reply/);
		}
		if (recovery) {
			assert.equal(completions[0].status, "completed");
			const start = events.findIndex((e: { type: string }) => e.type === recovery);
			assert.ok(events.indexOf(completions[0]) < start, `expected completion before ${recovery}`);
		} else if (steps.at(-1)?.stopReason === "stop") {
			assert.equal(completions[0].status, "completed");
			const before = events.slice(0, events.indexOf(completions[0]));
			assert.equal(before.filter((e: { type: string }) => e.type === "cost_update").length, steps.length);
		} else {
			assert.equal(completions[0].status, "error");
			assert.equal(completions[0].reason, cancel ? "Retry cancelled" : errors.at(-1)!.errorMessage);
		}
	});
}

test("RPC v2 completes both prompts when the second arrives during an uncut retry pause", async t => {
	const { session } = await scripted(t, [failure("overloaded_error"), answer("second")]);
	const input = new PassThrough();
	t.mock.getter(process, "stdin", () => input as unknown as typeof process.stdin);
	const readEvents = captureRpcOutput(t);
	const prompt = t.mock.method(session, "prompt");
	const paused = Promise.withResolvers<void>();
	session.subscribe(event => {
		if (event.type === "auto_retry_start") paused.resolve();
	});
	t.mock.timers.enable({ apis: ["setTimeout"] });
	void runRpcMode(session);
	input.write('{"type":"init"}\n{"type":"prompt","message":"first"}\n');
	await paused.promise;
	input.write('{"type":"prompt","message":"second"}\n');
	await prompt.mock.calls[1].result;
	session.abortRetry();
	await prompt.mock.calls[0].result;
	input.end();
	const events = readEvents();
	const runs = events.filter((e: { command: string }) => e.command === "prompt");
	const done = events.filter((e: { type: string }) => e.type === "execution_complete");
	assert.equal(runs.length, 2);
	assert.notEqual(runs[0].runId, runs[1].runId);
	assert.deepEqual(done.map((e: { runId: string, status: string }) => [e.runId, e.status]),
		[[runs[0].runId, "completed"], [runs[1].runId, "completed"]]);
});
