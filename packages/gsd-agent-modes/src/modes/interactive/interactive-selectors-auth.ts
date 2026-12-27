// Project/App: gsd-pi
// File Purpose: Extracted from interactive-selectors-session.ts (Phase E2 seam remediation).

import { loginWithBrowser, OAuthLoginError } from "@gsd/agent-core/oauth-login.js";
import type { ModelRegistry } from "@gsd/pi-coding-agent/core/model-registry.js";
import { getApiKeyEnvVars } from "@gsd/pi-ai";
import { getAuthPath } from "@gsd/pi-coding-agent/config.js";
import { BUILT_IN_PROVIDER_DISPLAY_NAMES } from "@gsd/pi-coding-agent/core/provider-display-names.js";
import { LoginDialogComponent } from "./components/login-dialog.js";
import { type AuthSelectorProvider, OAuthSelectorComponent } from "./components/oauth-selector.js";
import type { InteractiveModeDelegateHost } from "./interactive-mode-delegate-host.js";

const BLOCKED_BROWSER_OAUTH_PROVIDERS = new Set(["anthropic"]);

function isBrowserOAuthProviderAllowed(providerId: string): boolean {
	return !BLOCKED_BROWSER_OAUTH_PROVIDERS.has(providerId);
}

function uniqueProviders(providers: AuthSelectorProvider[]): AuthSelectorProvider[] {
	const seen = new Set<string>();
	const unique: AuthSelectorProvider[] = [];
	for (const provider of providers) {
		if (seen.has(provider.id)) continue;
		seen.add(provider.id);
		unique.push(provider);
	}
	return unique;
}

function formatAuthStatus(status: { source?: string; label?: string } | undefined): string | undefined {
	if (!status?.source) return undefined;
	if (status.source === "stored") return "✓ configured";
	if (status.source === "environment" && status.label) return `✓ env: ${status.label}`;
	if (status.source === "runtime" && status.label) return `✓ ${status.label}`;
	if (status.source === "models_json_command") return "✓ command in models.json";
	if (status.source === "models_json_key") return "✓ key in models.json";
	if (status.source === "fallback") return "✓ configured";
	return undefined;
}

function formatEnvHint(envVars: readonly string[] | undefined): string {
	if (!envVars || envVars.length === 0) return "";
	return ` (or set ${envVars.join(" / ")})`;
}

function apiKeyCredentialLabel(providerId: string): string {
	if (providerId === "huggingface") return "user access token";
	return "API key";
}

function apiKeyPlaceholder(providerId: string): string | undefined {
	if (providerId === "huggingface") return "hf_...";
	return undefined;
}

export function buildApiKeyLoginPrompt(providerId: string, providerName: string): {
	message: string;
	placeholder?: string;
} {
	const credentialLabel = apiKeyCredentialLabel(providerId);
	const envHint = formatEnvHint(getApiKeyEnvVars(providerId));
	return {
		message: `Paste your ${providerName} ${credentialLabel}${envHint}:`,
		placeholder: apiKeyPlaceholder(providerId),
	};
}

function getApiKeyProviderDisplayName(host: InteractiveModeDelegateHost, providerId: string): string {
	return BUILT_IN_PROVIDER_DISPLAY_NAMES[providerId] ?? host.session.modelRegistry.getProviderDisplayName(providerId);
}

export function buildLoginProviderOptions(host: InteractiveModeDelegateHost): AuthSelectorProvider[] {
	const modelRegistry: ModelRegistry = host.session.modelRegistry;
	const allOAuthProviders = modelRegistry.authStorage.getOAuthProviders();
	const oauthProviders = allOAuthProviders.filter((provider) => isBrowserOAuthProviderAllowed(provider.id));
	const oauthProviderIds = new Set(oauthProviders.map((provider) => provider.id));
	// Always include blocked browser-OAuth providers (e.g. anthropic) even when
	// the OAuth registry stub is empty under Pi v1.6.1 — they must still appear
	// as API-key login options with plain provider naming.
	const apiKeyOnlyOAuthProviderIds = new Set([
		...allOAuthProviders
			.filter((provider) => !isBrowserOAuthProviderAllowed(provider.id))
			.map((provider) => provider.id),
		...BLOCKED_BROWSER_OAUTH_PROVIDERS,
	]);
	const modelProviderIds = Array.from(new Set(modelRegistry.getAll().map((model) => model.provider))).sort();

	const externalCliProviders = modelProviderIds
		.filter((providerId) => modelRegistry.getProviderAuthMode(providerId) === "externalCli")
		.map((providerId) => ({
			id: providerId,
			name: modelRegistry.getProviderDisplayName(providerId),
			authType: "external_cli" as const,
			statusLabel: modelRegistry.isProviderRequestReady(providerId) ? "✓ ready" : undefined,
		}));

	const apiKeyProviders = modelProviderIds
		.filter(
			(providerId) =>
				modelRegistry.getProviderAuthMode(providerId) === "apiKey" || apiKeyOnlyOAuthProviderIds.has(providerId),
		)
		.filter((providerId) => !oauthProviderIds.has(providerId))
		.map((providerId) => ({
			id: providerId,
			name: getApiKeyProviderDisplayName(host, providerId),
			authType: "api_key" as const,
			statusLabel: formatAuthStatus(modelRegistry.getProviderAuthStatus(providerId)),
		}));

	const browserOAuthProviders = oauthProviders.map((provider) => ({
		...provider,
		authType: "oauth" as const,
		statusLabel: formatAuthStatus(modelRegistry.getProviderAuthStatus(provider.id)),
	}));

	return uniqueProviders([
		...externalCliProviders,
		...apiKeyProviders,
		...browserOAuthProviders,
	]);
}

export async function showOAuthSelector(host: InteractiveModeDelegateHost, mode: "login" | "logout"): Promise<void> {
	const registry: ModelRegistry = host.session.modelRegistry;
	const storage = registry.authStorage;
	let providers: AuthSelectorProvider[];
	if (mode === "login") {
		providers = buildLoginProviderOptions(host);
	} else {
		const known = storage.getOAuthProviders();
		providers = storage.listProviders()
			.filter((id) => storage.getCredentialsForProvider(id).some((entry) => entry.type === "oauth"))
			.map((id) => known.find((provider) => provider.id === id) ?? { id, name: id });
		if (providers.length === 0) {
			host.showStatus("No OAuth providers logged in. Use /login first.");
			return;
		}
	}

	host.showSelector((done: () => void) => {
		const selector = new OAuthSelectorComponent(
			mode,
			storage,
			(providerId: string) => {
				done();

				const handleAsync = async () => {
					if (mode === "login") {
						await handleLoginProviderSelection(host, providerId);
					} else {
						const providerName = providers.find((p) => p.id === providerId)?.name ?? providerId;
						try {
							await registry.getModelRuntime().logout(providerId);
							await registry.refresh({ allowNetwork: false });
							await host.updateAvailableProviderCount();

							const currentModel = host.session.model;
							if (currentModel?.provider === providerId) {
								try {
									const available = registry.getAvailable();
									const fallback = available.find((m) => m.provider !== providerId);
									if (fallback) {
										await host.session.setModel(fallback);
									}
								} catch {
									// Model switch failed — user can manually switch via /model
								}
							}

							host.showStatus(`Logged out of ${providerName}`);
						} catch {
							host.showError("Could not sign out. Check auth.json and try again.");
						}
					}
				};
				handleAsync().catch(() => {
					// Swallow — showLoginDialog already handles its own errors.
				});
			},
			() => {
				done();
				host.ui.requestRender();
			},
			providers,
		);
		return { component: selector, focus: selector };
	});
}

export async function handleLoginProviderSelection(host: InteractiveModeDelegateHost, providerId: string): Promise<void> {
	const modelRegistry: ModelRegistry = host.session.modelRegistry;
	const authMode = modelRegistry.getProviderAuthMode(providerId);

	if (authMode === "externalCli") {
		await activateExternalCliProvider(host, providerId);
		return;
	}

	const oauthProvider = modelRegistry.authStorage.getOAuthProviders().find((provider) => provider.id === providerId);
	if (oauthProvider && isBrowserOAuthProviderAllowed(providerId)) {
		await host.showLoginDialog(providerId);
		return;
	}

	await showApiKeyLoginDialog(host, providerId);
}

async function activateExternalCliProvider(host: InteractiveModeDelegateHost, providerId: string): Promise<void> {
	const modelRegistry: ModelRegistry = host.session.modelRegistry;
	const providerName = modelRegistry.getProviderDisplayName(providerId);

	// The user typically arrives here right after running the CLI's own login,
	// so the cached answer may predate it. Re-probe (asynchronously) first.
	await modelRegistry.settleProviderReadiness(providerId);
	if (!modelRegistry.isProviderRequestReady(providerId)) {
		host.showError(`${providerName} is not ready. Run the provider's own login command, then try /login again.`);
		return;
	}

	modelRegistry.authStorage.set(providerId, { type: "api_key", key: "cli" });
	modelRegistry.refresh();
	await host.updateAvailableProviderCount();

	const targetModel = modelRegistry.getAvailable().find((model) => model.provider === providerId);
	if (targetModel) {
		await host.session.setModel(targetModel);
		host.showStatus(`Using ${providerName}: ${providerId}/${targetModel.id}`);
	} else {
		host.showStatus(`${providerName} is ready. Use /model to choose a model.`);
	}
}

async function showApiKeyLoginDialog(host: InteractiveModeDelegateHost, providerId: string): Promise<void> {
	const registry: ModelRegistry = host.session.modelRegistry;
	const providerName = registry.getProviderDisplayName(providerId);
	const dialog = new LoginDialogComponent(host.ui, providerId, (_success, _message) => {}, providerName);

	host.editorContainer.clear();
	host.editorContainer.addChild(dialog);
	host.ui.setFocus(dialog);
	host.ui.requestRender();

	const restoreEditor = () => {
		dialog.dispose();
		host.editorContainer.clear();
		host.editorContainer.addChild(host.editor);
		host.ui.setFocus(host.editor);
		host.ui.requestRender();
	};

	try {
		const prompt = buildApiKeyLoginPrompt(providerId, providerName);
		const apiKey = (await dialog.showPrompt(prompt.message, prompt.placeholder)).trim();
		if (!apiKey) {
			throw new Error("API key is required");
		}

		registry.authStorage.set(providerId, { type: "api_key", key: apiKey });
		restoreEditor();
		registry.refresh();
		await host.updateAvailableProviderCount();

		const targetModel = registry.getAvailable().find((model) => model.provider === providerId);
		if (targetModel) {
			await host.session.setModel(targetModel);
		}

		host.showStatus(`Saved ${providerName} API key to ${getAuthPath()}`);
	} catch (error: unknown) {
		restoreEditor();
		const errorMsg = error instanceof Error ? error.message : String(error);
		if (errorMsg !== "Login cancelled" && !errorMsg.includes("Superseded") && !errorMsg.includes("disposed")) {
			host.showError(`Failed to save ${providerName} API key: ${errorMsg}`);
		}
	}
}

export async function showLoginDialog(host: InteractiveModeDelegateHost, providerId: string): Promise<void> {
	if (!isBrowserOAuthProviderAllowed(providerId)) {
		await showApiKeyLoginDialog(host, providerId);
		return;
	}

	const registry: ModelRegistry = host.session.modelRegistry;
	const dialog = new LoginDialogComponent(host.ui, providerId, (_success, _message) => {});

	host.editorContainer.clear();
	host.editorContainer.addChild(dialog);
	host.ui.setFocus(dialog);
	host.ui.requestRender();

	const restoreEditor = () => {
		dialog.dispose();
		host.editorContainer.clear();
		host.editorContainer.addChild(host.editor);
		host.ui.setFocus(host.editor);
		host.ui.requestRender();
	};

	let result;
	try {
		result = await loginWithBrowser(registry.getModelRuntime(), providerId, {
			signal: dialog.signal,
			onAuth: ({ url, instructions }) => dialog.showAuth(url, instructions),
			onPrompt: ({ message, placeholder, allowEmpty }) => dialog.showPrompt(message, placeholder, { allowEmpty }),
			onProgress: (message) => dialog.showProgress(message),
			onManualCodeInput: (signal) => dialog.showManualInput(
				"If the browser cannot connect, paste the full address from the browser here.", signal,
			),
			onDeviceCode: (info) => {
				dialog.showDeviceCode(info);
				dialog.showWaiting("Waiting for browser authentication...");
			},
			onSelect: (prompt) => dialog.showSelect(prompt),
		});
	} catch (error) {
		if (error instanceof OAuthLoginError && error.kind === "cancelled") host.showStatus(error.message);
		else host.showError(error instanceof OAuthLoginError ? error.message : "Sign-in failed. Start again.");
		return;
	} finally {
		restoreEditor();
	}

	const restart = "Signed in. Restart GSD to see the models.";
	if (result.status === "saved_needs_restart") {
		host.showStatus(restart);
		return;
	}
	try {
		await registry.refresh({ allowNetwork: false });
		await host.updateAvailableProviderCount();

		try {
			const currentModel = host.session.model;
			if (currentModel && !registry.isProviderRequestReady(currentModel.provider)) {
				const available = registry.getAvailable();
				const newProviderModel = available.find((m) => m.provider === providerId);
				if (newProviderModel) {
					await host.session.setModel(newProviderModel);
				} else if (available.length > 0) {
					await host.session.setModel(available[0]);
				}
			}
		} catch {
			// Model switch failed — user can manually switch via /model
		}

		host.showStatus("Signed in.");
	} catch {
		host.showStatus(restart);
	}
}
