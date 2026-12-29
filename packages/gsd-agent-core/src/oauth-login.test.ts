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

test("provider text is cleaned before display without changing ordinary device codes", async () => {
	const { loginWithBrowser } = await import("./oauth-login.js");
	const seen: string[] = [];
	const printable = ["", ["a", "B!?/9"].join(" "), ["カナ", "★"].join(" ")];
	const controls = String.fromCharCode(0, 7, 10, 13, 27, 127, 155);
	const dirty = "a" + controls + "b";
	const modelRuntime = runtime(async ({ notify, prompt }) => {
		notify({ type: "auth_url", url: "https://example.org", instructions: dirty });
		notify({ type: "progress", message: dirty });
		notify({ type: "info", message: dirty });
		await prompt({ type: "text", message: dirty, placeholder: dirty });
		await prompt({ type: "secret", message: dirty, placeholder: dirty });
		await prompt({ type: "select", message: dirty, options: [{ id: "first", label: dirty }] });
		for (const userCode of [dirty, ...printable]) {
			notify({ type: "device_code", userCode, verificationUri: "http://localhost:1455/device" });
		}
	});
	await loginWithBrowser(modelRuntime, "openai-codex", {
		onAuth: ({ instructions }) => seen.push(instructions!),
		onProgress: (message) => seen.push(message),
		onPrompt: async ({ message, placeholder }) => { seen.push(message, placeholder!); return ""; },
		onSelect: async ({ message, options }) => { seen.push(message, options[0].label); return options[0].id; },
		onDeviceCode: ({ userCode }) => seen.push(userCode),
	});
	assert.ok(JSON.stringify(seen) === JSON.stringify([...Array(10).fill("ab"), ...printable]));
});

for (const type of ["auth_url", "device_code"] as const) {
	test(`${type} accepts HTTPS or local HTTP and rejects other addresses before display`, async () => {
		const { loginWithBrowser } = await import("./oauth-login.js");
		const shown: string[] = [];
		function run(url: string) {
			const modelRuntime = runtime(async ({ notify }) => {
				if (type === "auth_url") notify({ type, url });
				else notify({ type, userCode: "", verificationUri: url });
			});
			return loginWithBrowser(modelRuntime, "openai-codex", {
				onAuth: (info) => shown.push(info.url),
				onDeviceCode: (info) => shown.push(info.verificationUri),
			});
		}
		const allowed = ["https://example.org/device", "http://127.0.0.1:1455", "http://[::1]/", "http://localhost/"];
		for (const url of allowed) await run(url);
		for (const url of ["http://example.org", "http://localhost.example.org", "file:///tmp/item", "bad", "https://example.org/\n"]) {
			await assert.rejects(run(url), { kind: "failed", message: "Sign-in failed. Start again." });
		}
		assert.deepEqual(shown, allowed);
	});
}

test("browser login forwards app-owned host identity to the OpenAI ChatGPT OAuth provider", async () => {
	const { loginWithBrowser } = await import("./oauth-login.js");
	const options = {
		getDeviceId: () => "e61bbe28-07ef-466d-8e5d-a344f94ab305",
		agentName: "GSD Pi",
	};
	const modelRuntime = {
		async login(provider: string, method: string, interaction: AuthInteraction, loginOptions?: typeof options) {
			assert.equal(provider, "openai");
			assert.equal(method, "oauth");
			assert.ok(interaction.signal);
			assert.strictEqual(loginOptions, options);
			assert.equal(loginOptions?.getDeviceId(), options.getDeviceId());
			assert.equal(loginOptions?.agentName, "GSD Pi");
		},
	} as unknown as ModelRuntime;
	assert.deepEqual(await loginWithBrowser(modelRuntime, "openai", {}, options), { status: "ok" });
});

test("host context is OpenAI-only, persisted before browser login and stable across calls", async () => {
	const { createOpenAIHostLoginOptions, loginWithBrowser } = await import("./oauth-login.js");
	const calls: string[] = [];
	const deviceId = "e61bbe28-07ef-466d-8e5d-a344f94ab305";
	const factory = async () => ({
		getOrCreateDeviceId() { calls.push("device-id"); return deviceId; },
		async flush() { calls.push("flush"); },
		drainErrors() { calls.push("read-errors"); return []; },
	});
	for (const provider of ["openai-codex", "github-copilot", "anthropic"]) {
		assert.equal(await createOpenAIHostLoginOptions(provider, async () => { throw new Error("must not create settings"); }), undefined);
	}
	assert.deepEqual(calls, []);
	const options = await createOpenAIHostLoginOptions("openai", factory);
	assert.deepEqual(calls, ["device-id", "flush", "read-errors"]);
	const modelRuntime = {
		async login(provider: string, method: string, _interaction: AuthInteraction, loginOptions?: typeof options) {
			assert.equal(provider, "openai");
			assert.equal(method, "oauth");
			assert.deepEqual(calls, ["device-id", "flush", "read-errors"]);
			assert.equal(loginOptions?.getDeviceId?.(), deviceId);
			assert.equal(loginOptions?.agentName, "GSD Pi");
		},
	} as unknown as ModelRuntime;
	assert.deepEqual(await loginWithBrowser(modelRuntime, "openai", {}, options), { status: "ok" });
	const later = await createOpenAIHostLoginOptions("openai", factory);
	assert.equal(later?.getDeviceId?.(), deviceId);
});

test("OpenAI host login fails closed on malformed or unsaved installation identity", async () => {
	const { createOpenAIHostLoginOptions } = await import("./oauth-login.js");
	const uuid = "e61bbe28-07ef-466d-8e5d-a344f94ab305";
	for (const [deviceId, scope] of [["not-a-uuid", undefined], [uuid, "global"]] as const) {
		await assert.rejects(createOpenAIHostLoginOptions("openai", async () => ({
			getOrCreateDeviceId: () => deviceId,
			flush: async () => {},
			drainErrors: () => scope ? [{ scope }] : [],
		})), { kind: "store" });
	}
});
