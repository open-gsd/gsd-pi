import { afterEach, expect, it, vi } from "vitest";
import { closeOpenAICodexWebSocketSessions, resetOpenAICodexWebSocketDebugStats, stream } from "../src/api/openai-codex-responses.js";
import type { Model } from "../src/types.js";
import { normalizeContext } from "../src/utils/transcript.js";

const model: Model<"openai-codex-responses"> = {
	id: "gpt-5.1-codex",
	name: "Codex",
	api: "openai-codex-responses",
	provider: "openai-codex",
	baseUrl: "https://example.invalid/backend-api",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 400000,
	maxTokens: 128000,
};

afterEach(() => {
	closeOpenAICodexWebSocketSessions();
	resetOpenAICodexWebSocketDebugStats();
	vi.unstubAllGlobals();
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

async function start(timeout?: string) {
	vi.useFakeTimers();
	vi.stubEnv("GSD_STREAM_IDLE_TIMEOUT_MS", timeout);
	const caller = new AbortController();
	const cancel = vi.fn(() => new Promise<void>(() => {}));
	let body!: ReadableStreamDefaultController<Uint8Array>;
	const payload = { "https://api.openai.com/auth": { chatgpt_account_id: "test" } };
	const response = stream(model, normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 0 }] }), {
		apiKey: `aaa.${Buffer.from(JSON.stringify(payload)).toString("base64")}.bbb`,
		transport: "sse",
		signal: caller.signal,
		fetch: async () => new Response(new ReadableStream<Uint8Array>({
			start(controller) {
				body = controller;
			},
			cancel,
		}), { headers: { "content-type": "text/event-stream" } }),
	});
	await vi.advanceTimersByTimeAsync(0);
	const send = (event: unknown) => body.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
	return { caller, cancel, response, send, body };
}

it("resets on SSE data and reports a stall even when body cancellation hangs", async () => {
	const { caller, cancel, response, send } = await start("100");
	await vi.advanceTimersByTimeAsync(75);
	send({ type: "response.created", response: { id: "test" } });
	await vi.advanceTimersByTimeAsync(99);
	expect(cancel).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(1);
	expect(cancel).toHaveBeenCalledOnce();
	expect(caller.signal.aborted).toBe(false);
	expect(await response.result()).toMatchObject({
		stopReason: "error",
		errorMessage: expect.stringMatching(/no stream data for 100ms/i),
	});
});

it.each([undefined, "invalid"])("waits ten minutes for the first SSE chunk with %s", async (timeout) => {
	const { cancel, response } = await start(timeout);
	await vi.advanceTimersByTimeAsync(599_999);
	expect(cancel).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(1);
	expect(cancel).toHaveBeenCalledOnce();
	expect((await response.result()).stopReason).toBe("error");
});

it.each(["0", "100"])("preserves caller cancellation with idle timeout %s", async (timeout) => {
	const { caller, cancel, response } = await start(timeout);
	await vi.advanceTimersByTimeAsync(timeout === "0" ? 700_000 : 50);
	expect(cancel).not.toHaveBeenCalled();
	caller.abort();
	expect((await response.result()).stopReason).toBe("aborted");
	expect(cancel).toHaveBeenCalledOnce();
});

it("clears the deadline when the SSE stream completes", async () => {
	const { response, send, body } = await start("100");
	send({ type: "response.completed", response: { status: "completed" } });
	body.close();
	expect((await response.result()).stopReason).toBe("stop");
	expect(vi.getTimerCount()).toBe(0);
});

// A terminal event or mapped provider error ends the parser without an EOF.
// The response result must not remain blocked on transport cleanup.
it.each([
	{
		name: "completed response",
		event: { type: "response.completed", response: { status: "completed" } },
		stopReason: "stop",
		rejectCleanup: false,
	},
	{
		name: "token-limited response",
		event: {
			type: "response.incomplete",
			response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } },
		},
		stopReason: "length",
		rejectCleanup: true,
	},
	{
		name: "provider error",
		event: { type: "error", error: { code: "invalid_request", type: "invalid_request_error", message: "Bad request" } },
		stopReason: "error",
		rejectCleanup: false,
	},
])("returns a $name before pending SSE cancellation finishes", async ({ event, stopReason, rejectCleanup }) => {
	const cleanupStarted = Promise.withResolvers<void>();
	const cleanup = Promise.withResolvers<void>();
	const cancel = vi.fn(() => {
		cleanupStarted.resolve();
		return cleanup.promise;
	});
	const body = new ReadableStream<Uint8Array>({
		start(controller) {
			controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
			// Deliberately leave the body open after the terminal event.
		},
		cancel,
	});
	const payload = { "https://api.openai.com/auth": { chatgpt_account_id: "test" } };
	const response = stream(model, normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 0 }] }), {
		apiKey: `aaa.${Buffer.from(JSON.stringify(payload)).toString("base64")}.bbb`,
		transport: "sse",
		fetch: async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
	});
	const caller = response.result();
	let settled = false;
	void caller.then(() => {
		settled = true;
	});
	await cleanupStarted.promise;
	// Allow the result to settle with cleanup still pending, without depending on wall-clock delays.
	await new Promise<void>((resolve) => setImmediate(resolve));
	const settledBeforeCleanup = settled;
	const lockedBeforeCleanup = body.locked;
	// Release the test's artificial cleanup gate even on the pre-fix implementation.
	if (rejectCleanup) cleanup.reject(new Error("Transport cleanup failed"));
	else cleanup.resolve();
	const result = await caller;
	expect(settledBeforeCleanup).toBe(true);
	expect(lockedBeforeCleanup).toBe(false);
	expect(cancel).toHaveBeenCalledOnce();
	expect(result.stopReason).toBe(stopReason);
	if (stopReason === "error") expect(result.errorMessage).toContain("Bad request");
});

function fakeToken(): string {
	const payload = { "https://api.openai.com/auth": { chatgpt_account_id: "test" } };
	return `aaa.${Buffer.from(JSON.stringify(payload)).toString("base64")}.bbb`;
}

const context = normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 0 }] });

it.each([
	{ name: "default", idle: undefined, deadline: 600_000 },
	{ name: "configured", idle: "100", deadline: 100 },
	{ name: "invalid configuration", idle: "invalid", deadline: 600_000 },
	{ name: "explicit timeout", idle: "100", timeoutMs: 50, deadline: 50 },
	{ name: "disabled configuration", idle: "0", deadline: 700_000, disabled: true },
	{ name: "explicit opt-out", idle: "100", timeoutMs: 0, deadline: 700_000, disabled: true },
])("handles an idle reused websocket with the $name deadline", async ({ idle, deadline, timeoutMs, disabled }) => {
	vi.useFakeTimers();
	vi.stubEnv("GSD_STREAM_IDLE_TIMEOUT_MS", idle);
	const caller = new AbortController();
	let sent = 0;
	let closed = 0;
	let constructed = 0;
	const completed = { type: "response.completed", response: { status: "completed" } };
	class MockWebSocket extends EventTarget {
		readyState = 1;
		constructor() {
			super();
			constructed++;
			queueMicrotask(() => this.dispatchEvent(new Event("open")));
		}
		send(): void {
			if (++sent === 1) {
				queueMicrotask(() => this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(completed) })));
			}
			// The second request's already-open socket never returns a frame.
		}
		close(): void {
			closed++;
			this.readyState = 3;
		}
	}
	vi.stubGlobal("WebSocket", MockWebSocket);
	const fetch = vi.fn(async () => new Response(`data: ${JSON.stringify(completed)}\n\n`, {
		headers: { "content-type": "text/event-stream" },
	}));
	const options = {
		apiKey: fakeToken(),
		transport: "websocket-cached" as const,
		sessionId: "idle-test",
		signal: caller.signal,
		timeoutMs,
		fetch,
	};
	const warm = await stream(model, context, options).result();
	expect(warm.stopReason).toBe("stop");
	const stalled = stream(model, context, options).result();
	await vi.advanceTimersByTimeAsync(0);
	expect(constructed).toBe(1);
	expect(sent).toBe(2);
	await vi.advanceTimersByTimeAsync(deadline - 1);
	expect(fetch).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(1);
	const fellBackBeforeAbort = fetch.mock.calls.length;
	const closedBeforeAbort = closed;
	if (!fellBackBeforeAbort) caller.abort(); // release the pre-fix stalled stream too
	const result = await stalled;
	expect(fellBackBeforeAbort).toBe(disabled ? 0 : 1);
	if (disabled) {
		expect(closedBeforeAbort).toBe(0);
		expect(result.stopReason).toBe("aborted");
	} else {
		expect(closedBeforeAbort).toBeGreaterThan(0);
		expect(result.stopReason).toBe("stop");
		expect(caller.signal.aborted).toBe(false);
	}
});

async function startErrorBody(timeoutMs?: number) {
	vi.useFakeTimers();
	vi.stubEnv("GSD_STREAM_IDLE_TIMEOUT_MS", "100");
	const caller = new AbortController();
	const cancel = vi.fn(() => new Promise<void>(() => {}));
	let controller!: ReadableStreamDefaultController<Uint8Array>;
	const body = new ReadableStream<Uint8Array>({
		start(c) {
			controller = c;
		},
		cancel,
	});
	const fetch = vi.fn(async () => new Response(body, { status: 503 }));
	const promise = stream(model, context, {
		apiKey: fakeToken(),
		transport: "sse",
		signal: caller.signal,
		timeoutMs,
		fetch,
	}).result();
	let settled = false;
	void promise.then(() => {
		settled = true;
	});
	await vi.advanceTimersByTimeAsync(0);
	expect(body.locked).toBe(true);
	return {
		cancel,
		caller,
		fetch,
		send: (s: string) => controller.enqueue(new TextEncoder().encode(s)),
		async finish() {
			await vi.advanceTimersByTimeAsync(0);
			const settledBeforeClose = settled;
			const lockedBeforeClose = body.locked;
			if (!settled) controller.close(); // baseline response.text() waits for EOF
			return { result: await promise, settledBeforeClose, lockedBeforeClose };
		},
	};
}

it("returns caller cancellation while an HTTP error body and its cleanup are pending", async () => {
	const fixture = await startErrorBody(1000);
	fixture.caller.abort();
	const { result, settledBeforeClose, lockedBeforeClose } = await fixture.finish();
	expect(settledBeforeClose).toBe(true);
	expect(lockedBeforeClose).toBe(false);
	expect(fixture.cancel).toHaveBeenCalledOnce();
	expect(fixture.fetch).toHaveBeenCalledOnce();
	expect(result.stopReason).toBe("aborted");
});

it("resets the HTTP error-body idle deadline on bytes and does not wait for cleanup", async () => {
	const fixture = await startErrorBody();
	await vi.advanceTimersByTimeAsync(75);
	fixture.send("partial error");
	await vi.advanceTimersByTimeAsync(99);
	expect(fixture.cancel).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(1);
	const { result, settledBeforeClose, lockedBeforeClose } = await fixture.finish();
	expect(settledBeforeClose).toBe(true);
	expect(lockedBeforeClose).toBe(false);
	expect(fixture.cancel).toHaveBeenCalledOnce();
	expect(fixture.fetch).toHaveBeenCalledOnce();
	expect(fixture.caller.signal.aborted).toBe(false);
	expect(result.stopReason).toBe("error");
	expect(result.errorMessage).toMatch(/HTTP error body.*100ms/i);
});

it.each([200, 503])("cancels the HTTP %i body when onResponse aborts before the first read", async (status) => {
	vi.useFakeTimers();
	const caller = new AbortController();
	const cancel = vi.fn(() => new Promise<void>(() => {}));
	const body = new ReadableStream<Uint8Array>({ cancel });
	const fetch = vi.fn(async () => new Response(body, { status }));
	const resultPromise = stream(model, context, {
		apiKey: fakeToken(),
		transport: "sse",
		timeoutMs: 1000,
		signal: caller.signal,
		fetch,
		onResponse: () => { caller.abort(); },
	}).result();
	let settled = false;
	void resultPromise.then(() => { settled = true; });
	await vi.advanceTimersByTimeAsync(0);
	expect(settled).toBe(true);
	expect((await resultPromise).stopReason).toBe("aborted");
	expect(body.locked).toBe(false);
	expect(cancel).toHaveBeenCalledOnce();
	expect(fetch).toHaveBeenCalledOnce();
});
