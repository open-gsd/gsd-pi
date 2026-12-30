/**
 * Private explicit ChatGPT-plan agent entry point. Uses the real Pi agent loop,
 * but not the generic GSD ModelRegistry or its API-key, virtual-model, external
 * CLI, fallback, compaction or provider-routing paths. No default/menu activation.
 */
import { Agent, type AgentEvent, type AgentState, type AgentTool } from "@gsd/pi-agent-core";
import { ChatGPTAccounts, type ChatGPTCatalog } from "@gsd/pi-coding-agent/core/siwc-accounts.js";

export interface CreateChatGPTAgentSessionOptions {
	accounts: ChatGPTAccounts;
	accountId: string;
	modelSlug: string;
	signal: AbortSignal;
	/** Optional current catalog explicitly selected in the account picker. */
	catalog?: ChatGPTCatalog;
	/** Private preview may impose a smaller bound than model capability. */
	maxContextBytes?: number;
	/** Explicit tools only, never automatic project/extension tool discovery. */
	tools?: readonly AgentTool[];
	systemPrompt?: string;
}
export interface ChatGPTAgentSession {
	readonly accountId: string;
	readonly modelSlug: string;
	prompt(text: string): Promise<void>;
	abort(): void;
	subscribe(listener: (event: AgentEvent, signal: AbortSignal) => void | Promise<void>): () => void;
	snapshot(): Pick<AgentState, "messages" | "isStreaming" | "errorMessage">;
	close(): void;
}

/** Call only after explicit account and model selection by the user. */
export async function createExplicitChatGPTAgentSession(options: CreateChatGPTAgentSessionOptions): Promise<ChatGPTAgentSession> {
	const { accounts, accountId, modelSlug, signal } = options;
	signal.throwIfAborted();
	const selected = await accounts.snapshot(signal);
	if (selected.active !== accountId || !selected.accounts.some((account) => account.id === accountId && account.connected)) {
		throw new Error("Select the connected ChatGPT subscription account explicitly");
	}
	const catalog = options.catalog ?? await accounts.catalog(signal);
	if (catalog.accountId !== accountId) throw new Error("ChatGPT account changed; create another session");
	const model = await accounts.modelForSelection(catalog, modelSlug, signal);
	const lifecycle = new AbortController();
	const sessionSignal = AbortSignal.any([signal, lifecycle.signal]);
	const agent = new Agent({
		initialState: { model, systemPrompt: options.systemPrompt ?? "", tools: [...(options.tools ?? [])], thinkingLevel: "off" },
		cacheRetention: "none",
		streamFn: async (requested, context, requestOptions) => {
			if (requested.provider !== model.provider || requested.api !== model.api || requested.id !== modelSlug || requested.baseUrl !== model.baseUrl) {
				throw new Error("ChatGPT session model changed; select a new session");
			}
			const requestSignal = requestOptions?.signal ? AbortSignal.any([sessionSignal, requestOptions.signal]) : sessionSignal;
			const limit = options.maxContextBytes;
			if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 ||
				Buffer.byteLength(JSON.stringify(context), "utf8") > limit)) {
				throw new Error("ChatGPT preview context limit reached; no compaction or alternate provider was used");
			}
			// Only the internal selected-account path consumes the context.
			// No request option, API key, caller header, payload transform,
			// environment, provider override, retry or fallback is forwarded.
			return accounts.streamSelected(catalog, modelSlug, context, requestSignal);
		},
		beforeToolCall: async (_context, toolSignal) => {
			const effective = toolSignal ? AbortSignal.any([sessionSignal, toolSignal]) : sessionSignal;
			try {
				await accounts.assertCurrentCatalog(catalog, effective);
				effective.throwIfAborted();
				return undefined;
			} catch {
				lifecycle.abort();
				agent.abort("programmatic");
				return { block: true, reason: "ChatGPT account changed or session closed" };
			}
		},
	});
	const onAbort = () => agent.abort("programmatic");
	sessionSignal.addEventListener("abort", onAbort, { once: true });
	let busy = false;
	return {
		accountId, modelSlug,
		async prompt(text: string) {
			sessionSignal.throwIfAborted();
			if (busy) throw new Error("ChatGPT session is busy");
			busy = true;
			let ended = false;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const watch = () => {
				timer = setTimeout(async () => {
					if (ended) return;
					try {
						await accounts.assertCurrentCatalog(catalog, sessionSignal);
						if (!ended) watch();
					} catch {
						lifecycle.abort();
					}
				}, 250);
			};
			try {
				await accounts.assertCurrentCatalog(catalog, sessionSignal);
				watch();
				await agent.prompt(text);
			} finally {
				ended = true;
				clearTimeout(timer);
				busy = false;
			}
		},
		abort() { agent.abort("user"); },
		subscribe(listener) { return agent.subscribe(listener); },
		snapshot() { const { messages, isStreaming, errorMessage } = agent.state; return structuredClone({ messages, isStreaming, errorMessage }); },
		close() {
			lifecycle.abort();
			sessionSignal.removeEventListener("abort", onAbort);
		},
	};
}
