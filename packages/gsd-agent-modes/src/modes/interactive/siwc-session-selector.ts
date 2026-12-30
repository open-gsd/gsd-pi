/**
 * Private local interactive selection route. Not registered as a slash command,
 * menu, onboarding choice or default. A caller must explicitly opt in and
 * host the returned dedicated session; never replace the generic model.
 */
import type { LoginOptions } from "@gsd/pi-ai";
import type { AgentTool } from "@gsd/pi-agent-core";
import { ChatGPTAccounts } from "@gsd/pi-coding-agent/core/siwc-accounts.js";
import { createExplicitChatGPTAgentSession, type ChatGPTAgentSession } from "@gsd/agent-core/siwc-agent-session.js";

/** Structural subset of the existing GSD ExtensionUIContext dialog API. */
interface SelectorUI {
	select(title: string, options: string[]): Promise<string | undefined>;
	confirm(title: string, message: string): Promise<boolean>;
	notify(message: string, type?: "info" | "warning" | "error" | "success"): void;
}
export interface ExplicitChatGPTSelectorOptions {
	ui: SelectorUI;
	accounts: ChatGPTAccounts;
	signal: AbortSignal;
	/** The runtime, not a remote request, must establish local desktop ownership. */
	isLocalInteractiveDesktop: boolean;
	tools?: readonly AgentTool[];
	systemPrompt?: string;
	maxContextBytes?: number;
}

export async function selectExplicitChatGPTSession(options: ExplicitChatGPTSelectorOptions): Promise<ChatGPTAgentSession | undefined> {
	const { accounts, ui, signal } = options;
	if (!options.isLocalInteractiveDesktop) throw new Error("ChatGPT subscription session selection is local-interactive only");
	signal.throwIfAborted();
	const snapshot = await accounts.snapshot(signal);
	const choices = new Map(snapshot.accounts.map((account) => [
		`${account.label}${account.id === snapshot.active ? " (active)" : ""}${account.connected ? "" :
			account.planUsage === "disabled" ? " (plan use disabled)" : " (disconnected)"}`,
		account,
	]));
	if (choices.size === 0) { ui.notify("No ChatGPT registrations are saved", "info"); return undefined; }
	const selected = await ui.select("Select a ChatGPT subscription account", [...choices.keys()]);
	signal.throwIfAborted();
	if (selected === undefined) return undefined;
	const account = choices.get(selected);
	if (!account) throw new Error("Unknown ChatGPT account selection");
	if (!account.connected) {
		ui.notify(account.planUsage === "disabled" ? "ChatGPT plan usage is disabled. Enable it explicitly before inference." :
			"Reconnect this ChatGPT account before starting a session.", "warning");
		return undefined;
	}
	if (!await ui.confirm("ChatGPT subscription mode", "Use this selected ChatGPT account only. No API-key or alternate-provider fallback.")) return undefined;
	signal.throwIfAborted();
	await accounts.select(account.id, signal);
	const catalog = await accounts.catalog(signal);
	if (catalog.accountId !== account.id) throw new Error("ChatGPT account changed; select again");
	const models = new Map(catalog.models.map((model) => [`${model.displayName} · ${model.slug}`, model.slug]));
	if (models.size === 0) { ui.notify("No models available for this ChatGPT account", "warning"); return undefined; }
	const chosen = await ui.select("Select an available ChatGPT model", [...models.keys()]);
	signal.throwIfAborted();
	if (chosen === undefined) return undefined;
	const modelSlug = models.get(chosen);
	if (!modelSlug) throw new Error("Unknown ChatGPT model selection");
	// This returns the isolated session to the owning UI; it does not start
	// an inference or mutate the existing generic GSD session.
	return createExplicitChatGPTAgentSession({
		accounts, accountId: account.id, modelSlug, signal, catalog,
		tools: options.tools, systemPrompt: options.systemPrompt, maxContextBytes: options.maxContextBytes,
	});
}

/** Separate explicit consent action; no automatic auth, no generic launch. */
export async function enableExplicitChatGPTPlanUsage(options: {
	ui: SelectorUI;
	accounts: ChatGPTAccounts;
	accountId: string;
	signal: AbortSignal;
	isLocalInteractiveDesktop: boolean;
	loginOptions: LoginOptions;
	openProtectedBrowser: (url: URL, signal: AbortSignal) => Promise<void>;
}): Promise<void> {
	if (!options.isLocalInteractiveDesktop) throw new Error("Protected ChatGPT sign-in requires local desktop ownership");
	const { ui, accounts, accountId, signal } = options;
	const state = await accounts.snapshot(signal);
	const account = state.accounts.find((entry) => entry.id === accountId && entry.planUsage === "disabled");
	if (!account) throw new Error("ChatGPT account is not awaiting plan consent");
	if (!await ui.confirm("Enable ChatGPT plan usage", `Authorize plan usage for ${account.label} in your browser. This does not select or start a session.`)) return;
	signal.throwIfAborted();
	const updated = await accounts.enablePlanUsage(accountId, {
		signal, openProtectedBrowser: options.openProtectedBrowser,
		notifyProgress: (message) => ui.notify(message, "info"),
	}, options.loginOptions);
	ui.notify(updated.connected ? "ChatGPT plan usage authorized; select a session to start." : "ChatGPT plan usage remains disabled.", updated.connected ? "success" : "warning");
}
