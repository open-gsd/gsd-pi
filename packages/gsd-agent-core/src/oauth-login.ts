import type { AuthInteraction, LoginOptions, OAuthLoginCallbacks, OAuthPrompt, OAuthSelectPrompt } from "@gsd/pi-ai";
import type { ModelRuntime } from "@gsd/pi-coding-agent/core/model-runtime.js";

type LoginErrorKind = "cancelled" | "refused" | "timeout" | "network" | "store" | "blocked" | "failed";

export class OAuthLoginError extends Error {
	readonly kind: LoginErrorKind;

	constructor(kind: LoginErrorKind, message: string) {
		super(message);
		this.name = "OAuthLoginError";
		this.kind = kind;
	}
}

// A browser callback can close just the paste prompt while login continues.
type LoginUI = Partial<Omit<OAuthLoginCallbacks, "onManualCodeInput" | "onPrompt" | "onSelect">> & {
	onManualCodeInput?(signal: AbortSignal): Promise<string>;
	onPrompt?(prompt: OAuthPrompt, signal: AbortSignal): Promise<string>;
	onSelect?(prompt: OAuthSelectPrompt, signal: AbortSignal): Promise<string | undefined>;
};

// Only errors created by this adapter can cross the runtime boundary unchanged.
class InteractionError extends OAuthLoginError {}

function cancelled(): OAuthLoginError {
	return new InteractionError("cancelled", "Sign-in cancelled.");
}

function displayText(value: string): string {
	return value.replace(/[\p{Cc}\p{Bidi_Control}]/gu, "");
}

function signInUrl(value: string): string {
	if (value !== displayText(value) || !/^https?:\/\//i.test(value)) throw new Error();
	const url = new URL(value);
	const local = url.hostname === "localhost" || url.hostname === "[::1]" || /^127(?:\.\d+){3}$/.test(url.hostname);
	if (url.protocol !== "https:" && !(url.protocol === "http:" && local)) throw new Error();
	return value;
}

function interaction(ui: LoginUI, signal: AbortSignal): AuthInteraction {
	return {
		signal,
		notify(event) {
			signal.throwIfAborted();
			switch (event.type) {
				case "auth_url":
					if (!ui.onAuth) throw new InteractionError("failed", "Sign-in requires a browser link.");
					ui.onAuth({
						url: signInUrl(event.url),
						instructions: event.instructions && displayText(event.instructions),
					});
					break;
				case "device_code":
					if (!ui.onDeviceCode) throw new InteractionError("failed", "Sign-in requires a device code.");
					ui.onDeviceCode({
						...event,
						userCode: displayText(event.userCode),
						verificationUri: signInUrl(event.verificationUri),
					});
					break;
				default:
					ui.onProgress?.(displayText(event.message));
			}
		},
		async prompt(prompt) {
			const step = prompt.signal ? AbortSignal.any([signal, prompt.signal]) : signal;
			step.throwIfAborted();
			switch (prompt.type) {
				case "manual_code":
					if (!ui.onManualCodeInput) throw new InteractionError("failed", "Sign-in requires a paste prompt.");
					return ui.onManualCodeInput(step);
				case "select": {
					if (!ui.onSelect) throw new InteractionError("failed", "Sign-in requires a choice.");
					const id = await ui.onSelect({
						message: displayText(prompt.message),
						options: prompt.options.map(({ id, label }) => ({ id, label: displayText(label) })),
					}, step);
					if (id === undefined) throw cancelled();
					return id;
				}
				default:
					if (!ui.onPrompt) throw new InteractionError("failed", "Sign-in requires an input prompt.");
					return ui.onPrompt({
						message: displayText(prompt.message),
						placeholder: prompt.placeholder && displayText(prompt.placeholder),
						allowEmpty: prompt.type === "text",
					}, step);
			}
		},
	};
}

// Provider exceptions can include whole token responses. Never forward the text or cause.
function safeFailure(provider: string, error: unknown): OAuthLoginError {
	const message = error instanceof Error ? error.message : "";
	if (message === "Login cancelled") return cancelled();
	if (/^Credential store modify failed/.test(message)) {
		return new OAuthLoginError("store", "Signed in, but the sign-in could not be saved. Check that auth.json can be written.");
	}
	if (/^OpenAI authorization failed:|access_denied|authorization_denied|was denied/i.test(message)) {
		return new OAuthLoginError("refused", "Sign-in was refused. Nothing was changed.");
	}
	if (/expired_token|device (?:code|authorization) expired|^Device flow timed out/i.test(message)) {
		return new OAuthLoginError("timeout", "The sign-in code expired. Start again.");
	}
	if (/^(?:State mismatch|Missing authorization code)/i.test(message)) {
		return new OAuthLoginError("failed", "That address does not belong to this sign-in. Start again.");
	}
	// Copilot starts with the status line. Other providers include it after "failed".
	const status = /^([45]\d\d) [^:\n]*:/.exec(message)?.[1]
		?? /^(?:OpenAI Codex|xAI OAuth|Kimi Code) [^:\n]*?failed (?:\((?:HTTP |status )?|with status )([45]\d\d)\b/.exec(message)?.[1];
	if (status || /^fetch failed|^network error/i.test(message)) {
		return new OAuthLoginError("network", `Could not reach ${provider}${status ? ` (HTTP ${status})` : ""}.`);
	}
	return new OAuthLoginError("failed", "Sign-in failed. Start again.");
}

/** The existing OpenAI provider needs an app-owned, persisted host ID. Do not
 * create a device ID for other providers or allow project settings to supply it. */
export async function createOpenAIHostLoginOptions(
	providerId: string,
	createSettings: () => Promise<{
		getOrCreateDeviceId(): string;
		flush(): Promise<void>;
		drainErrors(): { scope: string }[];
	}>,
): Promise<LoginOptions | undefined> {
	if (providerId !== "openai") return undefined;
	const settings = await createSettings();
	const deviceId = settings.getOrCreateDeviceId();
	await settings.flush();
	if (settings.drainErrors().some(({ scope }) => scope === "global") ||
		!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(deviceId)) {
		throw new OAuthLoginError("store", "Could not save this installation's sign-in identity. Check that settings.json can be written.");
	}
	return { getDeviceId: () => deviceId, agentName: "GSD Pi" };
}

export async function loginWithBrowser(
	runtime: ModelRuntime,
	providerId: string,
	ui: LoginUI,
	options?: LoginOptions,
): Promise<{ status: "ok" | "saved_needs_restart" }> {
	if (providerId === "anthropic") {
		throw new OAuthLoginError("blocked", "Browser sign-in is unavailable for Anthropic. Use the Claude CLI or an API key.");
	}
	const timeout = new AbortController();
	const timer = setTimeout(() => timeout.abort(), 15 * 60 * 1000);
	const signal = ui.signal ? AbortSignal.any([ui.signal, timeout.signal]) : timeout.signal;
	try {
		signal.throwIfAborted();
		await runtime.login(providerId, "oauth", interaction(ui, signal), options);
		return { status: "ok" };
	} catch (error) {
		if (error instanceof Error && error.name === "CredentialSynchronizationError" &&
			"operation" in error && error.operation === "login") {
			return { status: "saved_needs_restart" };
		}
		if (timeout.signal.aborted) throw new OAuthLoginError("timeout", "Sign-in timed out. Start again.");
		if (signal.aborted) throw cancelled();
		if (error instanceof InteractionError) throw error;
		throw safeFailure(providerId, error);
	} finally {
		clearTimeout(timer);
	}
}
