import type { ProviderStreams } from "../types.js";
import type { AnthropicMessagesSettings } from "./anthropic-messages.js";
import { lazyApi } from "./lazy.js";

/** The Anthropic Messages API, loaded on its first request; `settings` apply to every request. */
export const anthropicMessagesApi = (settings?: AnthropicMessagesSettings): ProviderStreams => {
	if (settings === undefined) return lazyApi(() => import("./anthropic-messages.js"));
	let streams: ProviderStreams | undefined;
	return lazyApi(async () => {
		streams ??= (await import("./anthropic-messages.js")).anthropicMessagesStreams(settings);
		return streams;
	});
};
