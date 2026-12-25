import { afterEach, expect, it, vi } from "vitest";
import { streamSimple } from "../src/api/openai-completions.js";
import type { Model } from "../src/types.js";
import { normalizeContext } from "../src/utils/transcript.js";

const model: Model<"openai-completions"> = {
	id: "local",
	name: "Local",
	api: "openai-completions",
	provider: "openai",
	baseUrl: "http://127.0.0.1:1/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 8192,
	maxTokens: 128,
};

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

async function start(timeout?: string) {
	vi.useFakeTimers();
	vi.stubEnv("GSD_STREAM_IDLE_TIMEOUT_MS", timeout);
	const caller = new AbortController();
	let body!: ReadableStreamDefaultController<Uint8Array>;
	let request!: AbortSignal;
	const response = streamSimple(model, normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 0 }] }), {
		apiKey: "test",
		signal: caller.signal,
		fetch: async (_, init) => {
			request = init!.signal!;
			return new Response(new ReadableStream<Uint8Array>({
				start(controller) {
					body = controller;
					request.addEventListener("abort", () => controller.error(request.reason), { once: true });
				},
			}), { headers: { "content-type": "text/event-stream" } });
		},
	});
	await vi.advanceTimersByTimeAsync(0);
	const send = (finish_reason: "stop" | null = null) => {
		const chunk = { id: "test", choices: [{ index: 0, finish_reason, delta: { content: "x" } }] };
		body.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(chunk)}\n\n`));
	};
	return { response, request, caller, send, body };
}

it("resets the deadline on data and reports a stall as a provider error", async () => {
	const { response, caller, request, send } = await start("100");
	await vi.advanceTimersByTimeAsync(75);
	send();
	await vi.advanceTimersByTimeAsync(75);
	expect(request.aborted).toBe(false);
	await vi.advanceTimersByTimeAsync(26);
	expect(request.aborted).toBe(true);
	expect(caller.signal.aborted).toBe(false);
	expect(await response.result()).toMatchObject({
		stopReason: "error",
		errorMessage: expect.stringMatching(/no stream data/i),
	});
});

it.each(["0", "100"])("preserves user cancellation with idle timeout %s", async (timeout) => {
	const { response, caller, request } = await start(timeout);
	await vi.advanceTimersByTimeAsync(timeout === "0" ? 700_000 : 50);
	expect(request.aborted).toBe(false);
	caller.abort();
	expect((await response.result()).stopReason).toBe("aborted");
});

it("defaults to ten minutes of silence before the first chunk", async () => {
	const { response, request } = await start();
	await vi.advanceTimersByTimeAsync(599_999);
	expect(request.aborted).toBe(false);
	await vi.advanceTimersByTimeAsync(1);
	expect(request.aborted).toBe(true);
	expect((await response.result()).stopReason).toBe("error");
});

it("clears the pending deadline after a successful stream", async () => {
	const { response, request, send, body } = await start("100");
	send("stop");
	body.enqueue(new TextEncoder().encode("data: [DONE]\n\n"));
	body.close();
	expect((await response.result()).stopReason).toBe("stop");
	await vi.advanceTimersByTimeAsync(150);
	expect(request.aborted).toBe(false);
});
