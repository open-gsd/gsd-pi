import { afterEach, describe, expect, it, vi } from "vitest";
import { stream as azure } from "../src/api/azure-openai-responses.js";
import { stream as openai } from "../src/api/openai-responses.js";
import type { StreamOptions } from "../src/types.js";
import { isRetryableAssistantError } from "../src/utils/retry.js";
import { normalizeContext } from "../src/utils/transcript.js";

const model = {
	id: "gpt-5-mini",
	name: "GPT-5 Mini",
	baseUrl: "http://127.0.0.1:1/v1",
	reasoning: false,
	input: ["text" as const],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 8192,
	maxTokens: 128,
};
const created = { type: "response.created", response: { id: "r" } };
const completed = { type: "response.completed", response: { id: "r", status: "completed" } };
const incomplete = {
	type: "response.incomplete",
	response: { id: "r", status: "incomplete", incomplete_details: { reason: "max_output_tokens" } },
};

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllEnvs();
});

describe.each(["OpenAI", "Azure OpenAI"])("%s Responses idle deadline", (provider) => {
	async function start(timeout: string | undefined, onProviderStreamEvent?: StreamOptions["onProviderStreamEvent"]) {
		vi.useFakeTimers();
		vi.stubEnv("GSD_STREAM_IDLE_TIMEOUT_MS", undefined);
		const caller = new AbortController();
		let body!: ReadableStreamDefaultController<Uint8Array>;
		let request!: AbortSignal;
		const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
			request = init!.signal!;
			return new Response(new ReadableStream<Uint8Array>({
				start(controller) {
					body = controller;
				},
				// A stuck transport may never acknowledge SDK cancellation.
				cancel: () => new Promise<void>(() => {}),
			}), { headers: { "content-type": "text/event-stream" } });
		});
		const options = {
			apiKey: "test",
			signal: caller.signal,
			env: timeout === undefined ? undefined : { GSD_STREAM_IDLE_TIMEOUT_MS: timeout },
			onProviderStreamEvent,
			fetch,
		};
		const context = normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 0 }] });
		const result = provider === "OpenAI"
			? openai({ ...model, api: "openai-responses", provider: "openai" }, context, options)
			: azure({ ...model, api: "azure-openai-responses", provider: "azure-openai" }, context, options);
		await vi.advanceTimersByTimeAsync(0);
		expect(fetch).toHaveBeenCalledTimes(1);
		function send(event: object) {
			body.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`));
		}
		return { result, send, request, caller, body, fetch };
	}

	it.each([undefined, "", "x", "-1", "0.5", "2147483648"])("defaults to ten minutes for %s", async (value) => {
		const { result, request } = await start(value);
		await vi.advanceTimersByTimeAsync(599_999);
		expect(request.aborted).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(request.aborted).toBe(true);
		expect((await result.result()).stopReason).toBe("error");
	});

	it("resets on decoded events and times out without retrying or cancelling the caller", async () => {
		const { result, request, send, caller, fetch } = await start("100");
		await vi.advanceTimersByTimeAsync(80);
		send(created);
		await vi.advanceTimersByTimeAsync(99);
		expect(request.aborted).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(request.aborted).toBe(true);
		expect(caller.signal.aborted).toBe(false);
		const message = await result.result();
		expect(message.stopReason).toBe("error");
		expect(message.errorMessage).toContain(`${provider} Responses`);
		expect(message.errorMessage).toMatch(/idle timeout/i);
		expect(isRetryableAssistantError(message)).toBe(true);
		expect(fetch).toHaveBeenCalledTimes(1);
	});

	it("excludes a slow event callback and clears the deadline on EOF", async () => {
		const { result, send, request, body } = await start("100", () => new Promise<void>((resolve) => setTimeout(resolve, 200)));
		send(completed);
		body.close();
		await vi.advanceTimersByTimeAsync(400);
		expect((await result.result()).stopReason).toBe("stop");
		expect(request.aborted).toBe(false);
	});

	it.each(["0", "100"])("keeps caller abort distinct with timeout %s", async (value) => {
		const { result, request, caller } = await start(value);
		await vi.advanceTimersByTimeAsync(value === "0" ? 700_000 : 50);
		expect(request.aborted).toBe(false);
		caller.abort();
		await vi.advanceTimersByTimeAsync(0);
		expect((await result.result()).stopReason).toBe("aborted");
	});

	it.each([[completed, "stop"], [incomplete, "length"]] as const)("preserves %j without EOF", async (event, reason) => {
		const { result, send, request } = await start("100");
		send(event);
		await vi.advanceTimersByTimeAsync(100);
		expect(request.aborted).toBe(true);
		expect((await result.result()).stopReason).toBe(reason);
	});

	it("times out on a provisional final answer without a terminal event", async () => {
		const { result, send, request } = await start("100");
		send({
			type: "response.output_item.done",
			output_index: 0,
			item: { type: "message", id: "item", phase: "final_answer", content: [] },
		});
		await vi.advanceTimersByTimeAsync(100);
		expect(request.aborted).toBe(true);
		expect((await result.result()).errorMessage).toMatch(/idle timeout/i);
	});

	it("keeps processing events after a terminal response", async () => {
		const { result, send, body } = await start("100");
		send(completed);
		send({ type: "error", code: "late", message: "trailing failure" });
		body.close();
		expect((await result.result()).errorMessage).toMatch(/trailing failure/);
	});

	it("still rejects an unfinished tool call after terminal idle", async () => {
		const { result, send, request } = await start("100");
		send({
			type: "response.output_item.added",
			output_index: 0,
			item: { type: "function_call", id: "item", call_id: "call", name: "read", arguments: "" },
		});
		send(completed);
		await vi.advanceTimersByTimeAsync(100);
		expect(request.aborted).toBe(true);
		expect((await result.result()).errorMessage).toMatch(/unfinished tool call/);
	});

	it("rejects EOF before the terminal event", async () => {
		const { result, send, body } = await start("100");
		send(created);
		body.close();
		expect((await result.result()).errorMessage).toMatch(/before a terminal response event/);
	});
});
