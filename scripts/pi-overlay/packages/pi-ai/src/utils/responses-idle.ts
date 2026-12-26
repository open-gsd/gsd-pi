import type { ResponseStreamEvent } from "openai/resources/responses/responses.js";
import type { ProviderEnv } from "../types.js";
import { getProviderEnvValue } from "./provider-env.js";

/** Limit only waits for decoded SDK events. Downstream callbacks may take longer. */
export async function* withResponsesIdleDeadline(
	source: AsyncIterable<ResponseStreamEvent> & { controller: AbortController },
	provider: string,
	env?: ProviderEnv,
): AsyncGenerator<ResponseStreamEvent> {
	const raw = getProviderEnvValue("GSD_STREAM_IDLE_TIMEOUT_MS", env)?.trim();
	const parsed = raw ? Number(raw) : NaN;
	const timeoutMs = Number.isInteger(parsed) && parsed >= 0 && parsed <= 2_147_483_647 ? parsed : 600_000;
	if (timeoutMs === 0) {
		yield* source;
		return;
	}

	const iterator = source[Symbol.asyncIterator]();
	let terminal = false;
	try {
		while (true) {
			let timer!: ReturnType<typeof setTimeout>;
			const deadline = new Promise<IteratorResult<ResponseStreamEvent>>((resolve, reject) => {
				timer = setTimeout(() => {
					// A missing EOF after a terminal event must still run the parser's
					// final tool checks without retrying an already completed response.
					if (terminal) resolve({ done: true, value: undefined });
					else reject(new Error(`${provider} Responses idle timeout after ${timeoutMs}ms`));
					source.controller.abort();
				}, timeoutMs);
			});
			let next: IteratorResult<ResponseStreamEvent>;
			try {
				next = await Promise.race([iterator.next(), deadline]);
			} finally {
				clearTimeout(timer);
			}
			if (next.done) return;
			yield next.value;
			if (next.value.type === "response.completed" || next.value.type === "response.incomplete") terminal = true;
		}
	} finally {
		// A stalled SDK read can also hold up iterator cleanup.
		void iterator.return?.().catch(() => {});
	}
}
