import { afterEach, expect, it, vi } from "vitest";
import { stream } from "../src/api/openai-codex-responses.js";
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
