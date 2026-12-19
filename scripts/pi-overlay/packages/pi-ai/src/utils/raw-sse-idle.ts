import type { StreamOptions } from "../types.js";
import { getProviderEnvValue } from "./provider-env.js";
import { type ServerSentEvent, SseDecoder } from "./sse.js";

/** Only pending body reads are timed. Even comment frames reset the deadline. */
export async function* readSseWithIdleDeadline(
	body: ReadableStream<Uint8Array>,
	provider: string,
	options?: StreamOptions,
): AsyncGenerator<ServerSentEvent> {
	const signal = options?.signal;
	const raw = getProviderEnvValue("GSD_STREAM_IDLE_TIMEOUT_MS", options?.env)?.trim();
	const parsed = raw ? Number(raw) : NaN;
	const idleMs = Number.isInteger(parsed) && parsed >= 0 && parsed <= 2_147_483_647 ? parsed : 600_000;
	const reader = body.getReader();
	const sse = new SseDecoder();
	const cancelRead = () => {
		// Cancellation closes the pending read even if transport cleanup never settles.
		void reader.cancel().catch(() => {});
	};
	signal?.addEventListener("abort", cancelRead, { once: true });

	try {
		while (true) {
			signal?.throwIfAborted();
			let expired = false;
			let timer: ReturnType<typeof setTimeout> | undefined;
			if (idleMs > 0) {
				timer = setTimeout(() => {
					expired = true;
					cancelRead();
				}, idleMs);
			}
			const { value, done } = await reader.read().finally(() => clearTimeout(timer));
			signal?.throwIfAborted();
			if (expired) throw new Error(`${provider} idle timeout after ${idleMs}ms`);
			if (done) break;
			yield* sse.push(value);
		}
		yield* sse.end();
	} finally {
		signal?.removeEventListener("abort", cancelRead);
		reader.releaseLock();
	}
}
