import { afterEach, describe, expect, it, vi } from "vitest";
import { stream as google } from "../src/api/google-interactions.js";
import { stream as pi } from "../src/api/pi-messages.js";
import { GOOGLE_AI_ULTRA_MODELS } from "../src/providers/google-ai-ultra.models.js";
import type { Model } from "../src/types.js";
import { isRetryableAssistantError } from "../src/utils/retry.js";
import { normalizeContext } from "../src/utils/transcript.js";

const context = normalizeContext({ messages: [{ role: "user", content: "Hi", timestamp: 0 }] });
const piModel: Model<"pi-messages"> = {
	id: "auto",
	name: "Pi",
	api: "pi-messages",
	provider: "radius",
	baseUrl: "https://example.invalid/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128000,
	maxTokens: 16384,
};

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

describe.each(["Google Interactions", "Pi Messages"])("%s raw SSE", (provider) => {
	const isGoogle = provider === "Google Interactions";
	const first = isGoogle ? { event_type: "step.start", index: 0, step: { type: "model_output" } } : { type: "start" };
	const done = isGoogle
		? { event_type: "interaction.completed", interaction: { status: "completed" } }
		: { type: "done", reason: "stop", usage: { input: 1, output: 1, totalTokens: 2 } };

	async function start(timeout?: string, onProviderStreamEvent?: () => Promise<void>) {
		vi.useFakeTimers();
		vi.stubEnv("GSD_STREAM_IDLE_TIMEOUT_MS", undefined);
		const caller = new AbortController();
		const cancel = vi.fn(() => new Promise<void>(() => {}));
		let body!: ReadableStreamDefaultController<Uint8Array>;
		const fetch = vi.fn(async () => new Response(new ReadableStream<Uint8Array>({
			start(controller) {
				body = controller;
			},
			cancel,
		}), { headers: { "content-type": "text/event-stream" } }));
		const options = {
			apiKey: "test",
			headers: { Authorization: "Bearer test" },
			signal: caller.signal,
			env: timeout === undefined ? undefined : { GSD_STREAM_IDLE_TIMEOUT_MS: timeout },
			fetch,
			onProviderStreamEvent,
		};
		const response = isGoogle
			? google(GOOGLE_AI_ULTRA_MODELS["gemini-4-hydrogen"], context, options)
			: pi(piModel, context, options);
		await vi.advanceTimersByTimeAsync(0);
		expect(fetch).toHaveBeenCalledOnce();
		const send = (event: object) => body.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
		return { caller, cancel, response, body, send, fetch };
	}

	it.each([undefined, "invalid", "-1", "2147483648"])("defaults to ten minutes before first data with %s", async (value) => {
		const { cancel, response } = await start(value);
		await vi.advanceTimersByTimeAsync(599_999);
		expect(cancel).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(cancel).toHaveBeenCalledOnce();
		expect((await response.result()).stopReason).toBe("error");
	});

	it("resets on comments and reports idle timeout despite hanging cancellation", async () => {
		const { caller, cancel, response, body, send, fetch } = await start("100");
		send(first);
		await vi.advanceTimersByTimeAsync(80);
		body.enqueue(new TextEncoder().encode(": ping\n\n"));
		await vi.advanceTimersByTimeAsync(99);
		expect(cancel).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		expect(cancel).toHaveBeenCalledOnce();
		expect(caller.signal.aborted).toBe(false);
		const result = await response.result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain(`${provider} idle timeout after 100ms`);
		expect(isRetryableAssistantError(result)).toBe(true);
		expect(fetch).toHaveBeenCalledOnce();
	});

	it.each(["0", "100"])("preserves caller abort with timeout %s", async (timeout) => {
		const { caller, cancel, response } = await start(timeout);
		await vi.advanceTimersByTimeAsync(timeout === "0" ? 700_000 : 50);
		expect(cancel).not.toHaveBeenCalled();
		caller.abort();
		expect(cancel).toHaveBeenCalledOnce();
		expect((await response.result()).stopReason).toBe("aborted");
		expect(vi.getTimerCount()).toBe(0);
	});

	it("excludes slow consumers and stops at the terminal event without EOF", async () => {
		const gate = Promise.withResolvers<void>();
		const { response, send, cancel } = await start("100", () => gate.promise);
		send(first);
		await vi.advanceTimersByTimeAsync(200);
		expect(cancel).not.toHaveBeenCalled();
		gate.resolve();
		send(done);
		await vi.advanceTimersByTimeAsync(0);
		expect((await response.result()).stopReason).toBe("stop");
		expect(vi.getTimerCount()).toBe(0);
	});
});
