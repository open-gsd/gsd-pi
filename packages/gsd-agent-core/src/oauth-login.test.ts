import assert from "node:assert/strict";
import test from "node:test";
import type { AuthInteraction } from "@gsd/pi-ai";
import type { ModelRuntime } from "@gsd/pi-coding-agent";

function runtime(flow: (interaction: AuthInteraction) => Promise<void>) {
	return {
		async login(provider: string, method: string, interaction: AuthInteraction) {
			assert.equal(provider, "openai-codex");
			assert.equal(method, "oauth");
			assert.ok(interaction.signal);
			await flow(interaction);
		},
	} as unknown as ModelRuntime;
}

test("browser login forwards prompts, events and prompt-only cancellation", async () => {
	const { loginWithBrowser } = await import("./oauth-login.js");
	const seen: string[] = [];
	const modelRuntime = runtime(async ({ prompt, notify, signal }) => {
		notify({ type: "auth_url", url: "https://example.org", instructions: "Open" });
		notify({ type: "device_code", userCode: ["abc", "def"].join("-"), verificationUri: "https://example.org" });
		notify({ type: "progress", message: "Waiting" });
		notify({ type: "info", message: "Ready" });
		assert.equal(await prompt({ type: "text", message: "Domain" }), "");
		assert.equal(await prompt({ type: "secret", message: "Input" }), "answer");
		const options = ["one", "two"].map((id) => ({ id, label: id.toUpperCase() }));
		assert.equal(await prompt({ type: "select", message: "Choose", options }), "two");
		const step = new AbortController();
		const pending = prompt({ type: "manual_code", message: "Paste", signal: step.signal });
		step.abort();
		await assert.rejects(pending);
		assert.equal(signal?.aborted, false);
	});
	const result = await loginWithBrowser(modelRuntime, "openai-codex", {
		onAuth: ({ instructions }) => seen.push(instructions!),
		onDeviceCode: ({ verificationUri }) => seen.push(verificationUri),
		onProgress: (message) => seen.push(message),
		onPrompt: async ({ allowEmpty }) => allowEmpty ? "" : "answer",
		onSelect: async ({ options }) => options[1].id,
		onManualCodeInput: (signal) => new Promise((_, reject) => {
			signal.addEventListener("abort", () => reject(new Error("closed")));
		}),
	});
	assert.deepEqual(result, { status: "ok" });
	assert.deepEqual(seen, ["Open", "https://example.org", "Waiting", "Ready"]);
});

for (const [failure, kind, message] of [
	["OpenAI authorization failed: access_denied", "refused", "Sign-in was refused. Nothing was changed."],
	["Device flow timed out", "timeout", "The sign-in code expired. Start again."],
	["State mismatch", "failed", "That address does not belong to this sign-in. Start again."],
	["fetch failed", "network", "Could not reach openai-codex."],
	["OpenAI Codex token exchange failed (503):", "network", "Could not reach openai-codex (HTTP 503)."],
	["Credential store modify failed for openai-codex", "store", "Signed in, but the sign-in could not be saved. Check that auth.json can be written."],
	["Invalid response", "failed", "Sign-in failed. Start again."],
]) {
	test(`browser login replaces ${failure} with safe text and drops the cause`, async () => {
		const { loginWithBrowser } = await import("./oauth-login.js");
		const sensitive = ["unprinted", "private", "data"].join("-");
		const modelRuntime = runtime(async () => {
			throw new Error(failure + " " + sensitive, { cause: new Error(sensitive) });
		});
		await assert.rejects(loginWithBrowser(modelRuntime, "openai-codex", {}), (error: Error) => {
			assert.equal(error.cause, undefined);
			assert.equal(error.message, message);
			assert.equal((error as Error & { kind: string }).kind, kind);
			return true;
		});
	});
}

test("browser login refuses blocked providers and missing prompts, and respects cancelled selections", async () => {
	const { loginWithBrowser } = await import("./oauth-login.js");
	const modelRuntime = runtime(async ({ prompt }) => {
		await prompt({ type: "select", message: "Choose", options: [] });
	});
	await assert.rejects(loginWithBrowser(modelRuntime, "anthropic", {}), { kind: "blocked" });
	await assert.rejects(loginWithBrowser(modelRuntime, "openai-codex", {}), { kind: "failed", message: "Sign-in requires a choice." });
	await assert.rejects(loginWithBrowser(modelRuntime, "openai-codex", { onSelect: async () => undefined }),
		{ kind: "cancelled", message: "Sign-in cancelled." });
});

test("browser login aborts after 15 minutes", async (t) => {
	const { loginWithBrowser } = await import("./oauth-login.js");
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const pending = loginWithBrowser(runtime(async ({ signal }) => {
		await new Promise((_, reject) => signal!.addEventListener("abort", () => reject(signal!.reason)));
	}), "openai-codex", {});
	t.mock.timers.tick(15 * 60 * 1000);
	await assert.rejects(pending, { kind: "timeout", message: "Sign-in timed out. Start again." });
});

test("a committed sign-in with a failed model update needs a restart", async () => {
	const { loginWithBrowser } = await import("./oauth-login.js");
	const modelRuntime = runtime(async () => {
		throw Object.assign(new Error(), { name: "CredentialSynchronizationError", operation: "login" });
	});
	assert.deepEqual(await loginWithBrowser(modelRuntime, "openai-codex", {}), { status: "saved_needs_restart" });
});
