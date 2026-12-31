// Cursor turns through the real session recovery and the real agent_end recovery of
// auto-mode. A turn whose command line is too long for Windows fails once, whatever
// its length. An error that the CLI itself prints is sorted by its text.

import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { AuthStorage } from "@gsd/pi-coding-agent/core/auth-storage.js";
import { DefaultResourceLoader, ModelRegistry, SessionManager, SettingsManager } from "@gsd/pi-coding-agent";
import { createAgentSession } from "../../packages/gsd-agent-core/src/sdk.js";
import { buildCursorAgentRunPlan, buildCursorPrompt, streamViaCursorAgent } from "../resources/extensions/cursor-cli/stream-adapter.js";
import { autoSession } from "../resources/extensions/gsd/auto-runtime-state.js";
import { _resetPendingResolve, _setCurrentResolve } from "../resources/extensions/gsd/auto/resolve.js";
import { clearTemporaryModelBlocksForTest, isModelTemporarilyUnavailable } from "../resources/extensions/gsd/blocked-models.js";
import { handleAgentEnd, resetTransientRetryState } from "../resources/extensions/gsd/bootstrap/agent-end-recovery.js";
import { classifyError } from "../resources/extensions/gsd/error-classifier.js";

const PROJECT = "C:\\work\\shop";
const env = { PATH: "C:\\tools", PATHEXT: ".CMD", ComSpec: "C:\\Windows\\System32\\cmd.exe" };
const installed = { env, isFile: (path: string) => path === "C:\\tools\\cursor-agent.cmd" };
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const TOO_LONG =
	"The prompt does not fit in one Cursor CLI turn on Windows. cursor-agent was not started: " +
	"the command line is longer than Windows accepts for a .cmd program.";
const userContext = (content: string) => ({ messages: [{ role: "user", content, timestamp: 0 }] }) as never;

/** A user text for which the whole command line has `length` characters. */
function textFor(length: number): string {
	const measure = (text: string) => {
		const prompt = buildCursorPrompt(userContext(text));
		const { command, args } = buildCursorAgentRunPlan("auto", prompt, PROJECT, "win32", installed);
		return [command, ...args].join(" ").length;
	};
	return "x".repeat(1000 + length - measure("x".repeat(1000)));
}

/** A session that sends its turns to the adapter: on the Windows branch, or to a real `cli`. */
async function open(t: TestContext, { auto = false, cli }: { auto?: boolean; cli?: string } = {}) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "cursor-turn-")));
	const cwd = process.cwd();
	mkdirSync(join(dir, ".gsd"));
	process.chdir(dir);
	resetTransientRetryState();
	autoSession.reset();
	t.after(() => {
		_resetPendingResolve();
		autoSession.reset();
		clearTemporaryModelBlocksForTest();
		process.chdir(cwd);
		rmSync(dir, { recursive: true, force: true });
	});

	const seen = { turns: 0, starts: 0, events: [] as string[], errors: [] as string[], notices: [] as string[] };
	const settingsManager = SettingsManager.inMemory({
		defaultProvider: "cursor-agent",
		defaultModel: "auto",
		retry: { enabled: true, maxRetries: 3, baseDelayMs: 1 },
		compaction: { enabled: true, reserveTokens: 1000, keepRecentTokens: 4 },
	});
	const authStorage = AuthStorage.inMemory();
	const modelRegistry = await ModelRegistry.inMemory(authStorage);
	modelRegistry.registerProvider("cursor-agent", {
		authMode: "externalCli", api: "cursor-stream-json", baseUrl: "local://cursor-agent", isReady: () => true,
		models: [{
			id: "auto", name: "auto", reasoning: false, input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024,
		}],
		streamSimple(model, context, options) {
			seen.turns++;
			const last = context.messages.at(-1)!;
			if (cli) return streamViaCursorAgent(model, { messages: [last] }, { ...options, cwd: dir });
			// The adapter builds the command line in its first microtask.
			Object.defineProperty(process, "platform", { ...platform, value: "win32" });
			const stream = streamViaCursorAgent(model, { messages: [last] }, {
				...options, cwd: PROJECT, _cursorAgentLookupForTest: installed,
				_cursorAgentRunnerForTest: async () => { seen.starts++; return { stdout: '{"type":"text","text":"done"}', stderr: "", code: 0, signal: null }; },
			} as never);
			queueMicrotask(() => Object.defineProperty(process, "platform", platform));
			return stream;
		},
	});
	await modelRegistry.refresh({ allowNetwork: false });
	const resourceLoader = new DefaultResourceLoader({
		cwd: dir, agentDir: dir, settingsManager, noExtensions: true,
		extensionFactories: [(pi) => {
			pi.on("session_before_compact", ({ preparation: { firstKeptEntryId, tokensBefore } }) =>
				({ compaction: { summary: "Earlier work", firstKeptEntryId, tokensBefore } }));
			if (!auto) return;
			autoSession.active = true;
			autoSession.basePath = dir;
			autoSession.currentUnit = { type: "plan-slice", id: "M001/S01", startedAt: Date.now() };
			_setCurrentResolve((result) => {
				if (result.errorContext?.isTransient) seen.events.push(`wait ${result.errorContext.retryAfterMs}`);
			});
			pi.on("agent_end", (event, ctx) => {
				const ui = { ...ctx.ui, notify: (text: string) => { seen.notices.push(text); } };
				return handleAgentEnd(pi, event, Object.create(ctx, { ui: { value: ui } }));
			});
		}],
	});
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd: dir, agentDir: dir, authStorage, modelRegistry, settingsManager, resourceLoader,
		sessionManager: SessionManager.inMemory(dir),
	});
	t.after(() => session.dispose());
	session.subscribe((event) => {
		if (event.type === "auto_retry_start" || event.type === "compaction_start") seen.events.push(event.type);
		if (event.type === "agent_end" && event.willRetry) seen.events.push("willRetry");
		if (event.type === "message_end" && event.message.role === "assistant" && event.message.stopReason === "error") {
			seen.errors.push(event.message.errorMessage!);
		}
	});
	return { dir, seen, session };
}

for (const length of [8192, 8429, 8500, 8502, 8503, 8529, 15040]) {
	test(`a command line of ${length} characters ends one turn, without a retry or a wait`, async (t) => {
		const { dir, seen, session } = await open(t, { auto: true });
		await session.prompt(textFor(length));
		await session.agent.waitForIdle();

		assert.deepEqual(seen.errors, [TOO_LONG]);
		assert.doesNotMatch(TOO_LONG, /\d/);
		assert.deepEqual([seen.turns, seen.starts, seen.events], [1, 0, []]);
		for (const text of [TOO_LONG, `Provider error: ${TOO_LONG}`]) assert.deepEqual(classifyError(text), { kind: "unknown" });
		assert.equal(isModelTemporarilyUnavailable(dir, "cursor-agent", "auto"), false);
		// Auto-mode stops with the reason and plans no return.
		assert.equal(autoSession.paused, true);
		assert.match(seen.notices.join("\n"), /cursor-agent was not started/);
		assert.doesNotMatch(seen.notices.join("\n"), /auto-resum|retry|rate limit/i);
	});
}

test("a turn that is too long does not compact the turns before it", async (t) => {
	const { seen, session } = await open(t);
	await session.prompt("Hello");
	assert.deepEqual([seen.turns, seen.starts, seen.errors], [1, 1, []]);
	await session.prompt(textFor(8503));
	assert.deepEqual(seen.errors, [TOO_LONG]);
	assert.deepEqual([seen.turns, seen.starts, seen.events], [2, 1, []]);
});

test("the lengths are debug output, not part of the message", (t) => {
	const { mock: printed } = t.mock.method(console, "warn", () => {});
	const before = process.env.GSD_DEBUG;
	t.after(() => {
		if (before === undefined) delete process.env.GSD_DEBUG;
		else process.env.GSD_DEBUG = before;
	});
	const prompt = buildCursorPrompt(userContext(textFor(8503)));
	const build = () => buildCursorAgentRunPlan("auto", prompt, PROJECT, "win32", installed);
	delete process.env.GSD_DEBUG;
	assert.throws(build, { message: TOO_LONG });
	assert.equal(printed.callCount(), 0);
	process.env.GSD_DEBUG = "1";
	assert.throws(build, { message: TOO_LONG });
	assert.deepEqual(printed.calls.map(({ arguments: [text] }) => text), [
		`[cursor-cli] command line of 8503 characters, longest argument ${prompt.length}`,
	]);
});

test("a server error that the CLI prints is tried again, whatever stands in front of it", async (t) => {
	const folder = realpathSync(mkdtempSync(join(tmpdir(), "cursor-cli-")));
	const windows = platform.value === "win32";
	const cli = join(folder, windows ? "cursor-agent.cmd" : "cursor-agent");
	const script = join(folder, "cli.mjs");
	const firstRun = join(folder, "first-run");
	writeFileSync(script, `import { existsSync, writeFileSync } from "node:fs";
if (existsSync(${JSON.stringify(firstRun)})) console.log(JSON.stringify({ type: "text", text: "done" }));
else {
	writeFileSync(${JSON.stringify(firstRun)}, "");
	console.error("[not-started] 503 Service unavailable");
	process.exitCode = 1;
}
`);
	writeFileSync(cli, windows ? `@"${process.execPath}" "${script}"\r\n` : `#!/bin/sh\nexec "${process.execPath}" "${script}"\n`, { mode: 0o755 });
	const before = process.env.CURSOR_AGENT_BIN;
	process.env.CURSOR_AGENT_BIN = cli;
	t.after(() => {
		if (before === undefined) delete process.env.CURSOR_AGENT_BIN;
		else process.env.CURSOR_AGENT_BIN = before;
		rmSync(folder, { recursive: true, force: true });
	});

	const { seen, session } = await open(t, { cli });
	await session.prompt("Hello");
	await session.agent.waitForIdle();
	assert.ok(existsSync(firstRun));
	assert.deepEqual(seen.errors, ["[not-started] 503 Service unavailable"]);
	assert.deepEqual([seen.turns, seen.events], [2, ["willRetry", "auto_retry_start"]]);
	assert.match(JSON.stringify(session.messages.at(-1)), /done/);
	assert.deepEqual(classifyError(seen.errors[0]!), { kind: "server", retryAfterMs: 30_000 });
});
