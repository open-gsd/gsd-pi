import { afterEach, expect, it, vi } from "vitest";
import { stream } from "../src/api/anthropic-messages.js";
import { getModel, normalizeContext } from "../src/compat.js";

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

async function start(timeout?: string, onProviderStreamEvent?: () => Promise<void>) {
	vi.useFakeTimers();
	vi.stubEnv("GSD_STREAM_IDLE_TIMEOUT_MS", timeout);
	const caller = new AbortController();
	const cancel = vi.fn(() => new Promise<void>(() => {}));
	let body!: ReadableStreamDefaultController<Uint8Array>;
	const response = stream(
		getModel("anthropic", "claude-haiku-4-5"),
		normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 0 }] }),
		{
			apiKey: "test",
			signal: caller.signal,
			onProviderStreamEvent,
			fetch: async () => new Response(new ReadableStream<Uint8Array>({
				start(controller) {
					body = controller;
				},
				cancel,
			}), { headers: { "content-type": "text/event-stream" } }),
		},
	);
	await vi.advanceTimersByTimeAsync(0);
	const send = (type: string, data = {}) =>
		body.enqueue(new TextEncoder().encode(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`));
	return { caller, cancel, response, body, send };
}

it("resets on Anthropic pings and surfaces a provider error even when cancellation hangs", async () => {
	const { caller, cancel, response, send } = await start("100");
	await vi.advanceTimersByTimeAsync(75);
	send("ping");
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

it.each([undefined, "invalid"])("defaults to ten minutes before the first chunk with %s", async (timeout) => {
	const { cancel, response } = await start(timeout);
	await vi.advanceTimersByTimeAsync(599_999);
	expect(cancel).not.toHaveBeenCalled();
	await vi.advanceTimersByTimeAsync(1);
	expect(cancel).toHaveBeenCalledOnce();
	expect((await response.result()).stopReason).toBe("error");
});

it.each(["0", "100"])("preserves caller abort with idle timeout %s", async (timeout) => {
	const { caller, cancel, response } = await start(timeout);
	await vi.advanceTimersByTimeAsync(timeout === "0" ? 700_000 : 50);
	expect(cancel).not.toHaveBeenCalled();
	caller.abort();
	expect(cancel).toHaveBeenCalledOnce();
	expect((await response.result()).stopReason).toBe("aborted");
});

it("excludes consumer work and clears the deadline after completion", async () => {
	const gate = Promise.withResolvers<void>();
	const { cancel, response, send, body } = await start("100", () => gate.promise);
	send("message_start", { message: { id: "test", usage: { input_tokens: 1, output_tokens: 0 } } });
	await vi.advanceTimersByTimeAsync(200);
	expect(cancel).not.toHaveBeenCalled();
	gate.resolve();
	send("message_delta", { delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } });
	send("message_stop");
	body.close();
	expect((await response.result()).stopReason).toBe("stop");
	expect(vi.getTimerCount()).toBe(0);
});
