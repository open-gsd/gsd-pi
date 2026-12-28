/**
 * Regression tests for the readiness gate's termination race: a prompt
 * must not be dispatched into a run that has already terminated, and a
 * wait that loses the race must be cancelled, not left dangling.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RpcClient } from "@gsd/agent-modes/modes/rpc/rpc-client.js";
import { parseHeadlessArgs, runHeadless, waitForExtensionReadiness } from "../headless.ts";

function abortOnlyWaitForEvent(): {
	waitForEvent: (timeoutMs: number, signal: AbortSignal) => Promise<boolean>;
	aborted: () => boolean;
} {
	let signal: AbortSignal | null = null;
	return {
		waitForEvent: (_timeoutMs, theSignal) => {
			signal = theSignal;
			return new Promise((resolve) => {
				if (theSignal.aborted) {
					resolve(false);
					return;
				}
				theSignal.addEventListener("abort", () => resolve(false));
			});
		},
		aborted: () => signal?.aborted === true,
	};
}

function makeGate(overrides: Partial<Parameters<typeof waitForExtensionReadiness>[0]> = {}) {
	const calls: { onTimeout: number } = { onTimeout: 0 };
	const opts = {
		waitForEvent: async () => true,
		termination: new Promise<never>(() => {}), // never settles by default
		isTerminated: () => false,
		waitMs: 10_000,
		onTimeout: () => {
			calls.onTimeout++;
		},
		...overrides,
	};
	return { opts, calls };
}

test('observed readiness resolves "ready" without a timeout breadcrumb', async () => {
	const { opts, calls } = makeGate({ waitForEvent: async () => true });
	assert.equal(await waitForExtensionReadiness(opts), "ready");
	assert.equal(calls.onTimeout, 0);
});

test('a bounded-wait timeout with a live run resolves "timeout" with the breadcrumb', async () => {
	const { opts, calls } = makeGate({ waitForEvent: async () => false });
	assert.equal(await waitForExtensionReadiness(opts), "timeout");
	assert.equal(calls.onTimeout, 1, "the timeout breadcrumb must fire exactly once");
});

test('run termination wins the race: "terminated", no breadcrumb, wait cancelled', async () => {
	const fake = abortOnlyWaitForEvent();
	const { opts, calls } = makeGate({
		waitForEvent: fake.waitForEvent,
		termination: Promise.resolve(),
	});
	assert.equal(await waitForExtensionReadiness(opts), "terminated");
	assert.equal(calls.onTimeout, 0, "a terminated run must not emit a timeout breadcrumb");
	assert.equal(fake.aborted(), true, "the pending wait must be cancelled, not left dangling");
});

test('a settled wait is re-checked against termination before dispatching', async () => {
	// The wait resolves false at the same moment the run terminates — the
	// race winner may be either — the gate must not send into a dead run.
	let terminated = false;
	const { opts, calls } = makeGate({
		waitForEvent: async () => false,
		termination: new Promise<never>(() => {}),
		isTerminated: () => terminated,
	});
	terminated = true;
	assert.equal(await waitForExtensionReadiness(opts), "terminated");
	assert.equal(calls.onTimeout, 0);
});

test("--model waits for delayed provider registration before lookup and dispatch", async (t) => {
	const project = mkdtempSync(join(tmpdir(), "headless-readiness-"));
	t.after(() => rmSync(project, { recursive: true, force: true }));
	mkdirSync(join(project, ".gsd"));
	t.mock.method(process, "cwd", () => project);
	t.mock.method(process, "exit", (code: number) => { throw new Error(`exit ${code}`); });

	const calls: string[] = [];
	const rpc = RpcClient.prototype;
	t.mock.method(rpc, "start", async () => {});
	t.mock.method(rpc, "stop", async () => {});
	t.mock.method(rpc, "init", async function (this: RpcClient) {
		setImmediate(() => {
			calls.push("registered");
			this["handleLine"](JSON.stringify({ type: "extensions_ready" }));
		});
	});
	t.mock.method(rpc, "getAvailableModels", async () => {
		calls.push("lookup");
		return calls.includes("registered") ? [{ provider: "ollama", id: "local" }] : [];
	});
	t.mock.method(rpc, "setModel", async (provider: string, id: string, opts: { persist: boolean }) => {
		assert.equal(opts.persist, false);
		calls.push(`${provider}/${id}`);
	});
	t.mock.method(rpc, "prompt", async function (this: RpcClient) {
		calls.push("prompt");
		this["handleLine"](JSON.stringify({ type: "agent_end", messages: [] }));
	});

	const options = parseHeadlessArgs(["node", "gsd", "headless", "status", "--model", "ollama/local", "--timeout", "5000"]);
	await assert.rejects(runHeadless(options), { message: "exit 0" });
	assert.deepEqual(calls, ["registered", "lookup", "ollama/local", "prompt"]);
});

test("headless rejects a gateway match for an unavailable custom provider before dispatch", async (t) => {
	const project = mkdtempSync(join(tmpdir(), "headless-model-"));
	const env = process.env;
	t.after(() => {
		process.env = env;
		rmSync(project, { recursive: true, force: true });
	});
	process.env = { ...env, GSD_HOME: project };
	mkdirSync(join(project, ".gsd"));
	mkdirSync(join(project, "agent"));
	writeFileSync(join(project, "agent", "models.json"), JSON.stringify({ providers: { qwen: {} } }));
	t.mock.method(process, "cwd", () => project);
	t.mock.method(process, "exit", (code: number) => { throw new Error(`exit ${code}`); });
	let error = "";
	t.mock.method(process.stderr, "write", (text: string) => { error += text; return true; });

	const rpc = RpcClient.prototype;
	t.mock.method(rpc, "start", async () => {});
	t.mock.method(rpc, "stop", async () => {});
	t.mock.method(rpc, "init", async function (this: RpcClient) {
		setImmediate(() => this["handleLine"](JSON.stringify({ type: "extensions_ready" })));
	});
	t.mock.method(rpc, "getAvailableModels", async () => [{ provider: "openrouter", id: "qwen/x" }]);
	const set = t.mock.method(rpc, "setModel", async () => assert.fail("unexpected route"));
	const options = parseHeadlessArgs(["node", "gsd", "headless", "status", "--model", "qwen/x", "--timeout", "5000"]);
	await assert.rejects(runHeadless(options), { message: "exit 1" });
	assert.equal(set.mock.callCount(), 0);
	assert.match(error, /Model not found: qwen\/x.*openrouter\/qwen\/x/);
});
