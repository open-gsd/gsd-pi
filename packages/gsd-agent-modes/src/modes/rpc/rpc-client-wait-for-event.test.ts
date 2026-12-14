/**
 * Tests the bounded wait behind the headless extensions_ready gate: an
 * early event must not be missed, and a wedged session_start handler
 * must not stall the first command invisibly. Race background:
 * #3100.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";

import { RpcClient } from "./rpc-client.js";

/**
 * Drive the same JSONL path a spawned child's stdout would take.
 * handleLine is private; the test reaches it the way the line reader does.
 */
function feed(client: RpcClient, line: unknown): void {
	(client as unknown as { handleLine: RpcClient["handleLine"] }).handleLine(JSON.stringify(line));
}

test("waitForEvent resolves immediately when the event was already observed", async () => {
	const client = new RpcClient();
	feed(client, { type: "extensions_ready" });

	const seen = await client.waitForEvent("extensions_ready", 1_000);
	assert.equal(seen, true, "an already-arrived event must resolve from the buffer");
});

test("waitForEvent resolves when the event arrives after the wait starts", async () => {
	const client = new RpcClient();
	const seenPromise = client.waitForEvent("extensions_ready", 1_000);

	feed(client, { type: "message_start" });
	let resolved = false;
	seenPromise.then(() => {
		resolved = true;
	});
	await new Promise((resolve) => setTimeout(resolve, 20));
	assert.equal(resolved, false, "unrelated events must not resolve the wait");

	feed(client, { type: "extensions_ready" });
	assert.equal(await seenPromise, true, "the matching event must resolve the wait");
});

test("waitForEvent resolves false on timeout and stays resolved", async () => {
	const client = new RpcClient();
	const seen = await client.waitForEvent("extensions_ready", 50);
	assert.equal(seen, false, "a timeout must resolve false, never reject");

	// A late event after the timeout must not resurrect the settled wait.
	feed(client, { type: "extensions_ready" });
	assert.equal(await client.waitForEvent("extensions_ready", 50), true, "later waiters see the buffered event");
});

test("waitForEvent does not mistake a correlated response for an event", async () => {
	const client = new RpcClient();
	// Install a pending request through the same seam the fake process test
	// uses, so the correlated response exercises the response branch: it
	// resolves the request and must not be recorded as an event type.
	const resolved: { response?: unknown } = {};
	(client as unknown as { pendingRequests: unknown }).pendingRequests = new Map([
		["req_1", { resolve: (response: unknown) => { resolved.response = response; } }],
	]);
	feed(client, { type: "response", id: "req_1", success: true, data: {} });

	assert.equal(typeof resolved.response, "object", "the pending request must have resolved");
	const seen = await client.waitForEvent("extensions_ready", 50);
	assert.equal(seen, false, "a correlated response must not be recorded as an event type");
});

test("concurrent waiters both resolve when the event arrives", async () => {
	const client = new RpcClient();
	const first = client.waitForEvent("extensions_ready", 1_000);
	const second = client.waitForEvent("extensions_ready", 1_000);

	feed(client, { type: "extensions_ready" });
	assert.equal(await first, true, "the first waiter must resolve");
	assert.equal(await second, true, "a waiter unsubsribed during dispatch must not skip the second");
});

test("stop() clears the observed-event buffer for the next child", async () => {
	const client = new RpcClient();
	feed(client, { type: "extensions_ready" });
	assert.equal(await client.waitForEvent("extensions_ready", 1_000), true, "buffered event resolves");

	await client.stop();
	assert.equal(
		await client.waitForEvent("extensions_ready", 50),
		false,
		"buffered readiness must not survive stop() — a replacement child starts with a fresh buffer",
	);
});

test("waitForEvent resolves false when the child process exits", async () => {
	const client = new RpcClient();
	const fakeProcess = new EventEmitter();
	(client as unknown as { process: unknown }).process = fakeProcess;

	const startedAt = Date.now();
	const seen = client.waitForEvent("extensions_ready", 5_000);
	fakeProcess.emit("exit");
	assert.equal(await seen, false, "a dead child must resolve the wait instead of hanging");
	assert.ok(Date.now() - startedAt < 1_000, "the exit must not wait out the full timeout");
});

test("waitForEvent aborts promptly when the signal fires", async () => {
	const client = new RpcClient();
	const controller = new AbortController();

	const startedAt = Date.now();
	const seen = client.waitForEvent("extensions_ready", 5_000, { signal: controller.signal });
	controller.abort();
	assert.equal(await seen, false, "an aborted wait must resolve false");
	assert.ok(Date.now() - startedAt < 1_000, "the abort must not wait out the full timeout");

	// A late event is still buffered for subsequent waiters.
	feed(client, { type: "extensions_ready" });
	assert.equal(await client.waitForEvent("extensions_ready", 50), true);
});