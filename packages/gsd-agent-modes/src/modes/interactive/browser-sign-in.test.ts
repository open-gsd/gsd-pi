import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { AuthStorage } from "@gsd/pi-coding-agent/core/auth-storage.js";
import { ModelRegistry } from "@gsd/pi-coding-agent/core/model-registry.js";
import { initTheme } from "@gsd/pi-coding-agent/theme/theme.js";
import { EditorKeybindingsManager, setEditorKeybindings } from "@gsd/pi-tui";
import type { LoginDialogComponent } from "./components/login-dialog.js";
import type { OAuthSelectorComponent } from "./components/oauth-selector.js";
import { showLoginDialog, showOAuthSelector } from "./interactive-selectors-auth.js";
import { dispatchSlashCommand } from "./slash-command-handlers.js";

async function fixture(t: TestContext, onRender?: (dialog: LoginDialogComponent, text: string) => void) {
	initTheme("dark", false);
	setEditorKeybindings(new EditorKeybindingsManager());
	const dir = mkdtempSync(join(tmpdir(), "login-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "auth.json");
	const storage = AuthStorage.create(path);
	const registry = await ModelRegistry.create(storage, join(dir, "models.json"));
	const messages: string[] = [];
	let dialog: LoginDialogComponent | undefined;
	let switched = false;
	const host = {
		session: {
			modelRegistry: registry,
			model: undefined as { provider: string } | undefined,
			async setModel() { switched = true; },
		},
		ui: {
			terminal: { columns: 100 },
			setFocus(component: LoginDialogComponent) { dialog = component; },
			requestRender() {
				if (!dialog) return;
				const active = dialog;
				const text = active.render(100).join("\n");
				if (onRender) return onRender(active, text);
				if (text.includes("Device code login")) {
					queueMicrotask(() => {
						active.handleInput("\x1b[B");
						active.handleInput("\r");
					});
				} else if (text.includes("Enterprise URL/domain")) {
					queueMicrotask(() => active.handleInput("\r"));
				}
			},
		},
		editorContainer: { clear() {}, addChild() {} },
		updateAvailableProviderCount: async () => {},
		showStatus: (message: string) => messages.push(message),
		showError: (message: string) => messages.push(message),
	};
	let opened = 0;
	const spawn = t.mock.method(childProcess, "spawn", () => {
		opened++;
		if (onRender) throw new Error("Browser unavailable");
		return { unref() {} };
	});
	syncBuiltinESMExports();
	t.after(() => { spawn.mock.restore(); syncBuiltinESMExports(); });
	return { host, messages, storage, registry, path, switched: () => switched, opened: () => opened };
}

const value = (part: string) => ["fixture", part, "unused"].join("-");
function device() {
	return Response.json({
		device_code: value("device"), device_auth_id: value("id"), user_code: value("user"),
		verification_uri: "https://example.org", verification_uri_complete: "https://example.org/start",
		interval: 1, expires_in: 3600,
	});
}

for (const provider of ["openai-codex", "github-copilot", "xai", "kimi-coding"]) {
	test(`terminal saves and activates ${provider} via the device code`, { timeout: 30000 }, async (t) => {
		const { host, path, messages, registry, opened, switched } = await fixture(t);
		host.session.model = { provider };
		const payload = { "https://api.openai.com/auth": { chatgpt_account_id: value("account") } };
		const access = ["prefix", Buffer.from(JSON.stringify(payload)).toString("base64"), "end"].join(".");
		t.mock.method(globalThis, "fetch", async (url: string) => {
			const path = new URL(url).pathname;
			if (/\/(device\/code|device_authorization|usercode)$/.test(path)) return device();
			if (path.endsWith("/deviceauth/token")) {
				return Response.json({ authorization_code: value("code"), code_verifier: value("verifier") });
			}
			if (path.includes("copilot_internal")) return Response.json({ token: access, expires_at: Date.now() / 1000 + 3600 });
			if (path.endsWith("/models")) return Response.json({ data: [] });
			return Response.json({ access_token: access, refresh_token: value("refresh"), expires_in: 3600 });
		});
		await showLoginDialog(host, provider);
		assert.equal(opened(), 1);
		assert.ok(messages.length === 1 && messages[0] === "Signed in.");
		assert.equal(switched(), false);
		assert.equal(AuthStorage.create(path).get(provider)?.type, "oauth");
		assert.ok(registry.isProviderRequestReady(provider));
	});
}

test("a broken provider reply stays out of terminal errors and leaves the old sign-in intact", async (t) => {
	const { host, path, messages, storage } = await fixture(t);
	storage.set("kimi-coding", { type: "oauth", access: value("old"), refresh: value("refresh"), expires: Date.now() + 3600000 });
	const before = readFileSync(path);
	const output: string[] = [];
	for (const stream of [process.stdout, process.stderr]) {
		t.mock.method(stream, "write", (chunk: unknown) => { output.push(String(chunk)); return true; });
	}
	t.mock.method(globalThis, "fetch", async (url: string) => url.endsWith("/device_authorization")
		? device()
		: Response.json({ access_token: value("sensitive"), code_verifier: value("verifier"), code: value("code") }));
	await showLoginDialog(host, "kimi-coding");
	assert.ok(readFileSync(path).equals(before));
	assert.ok(!/fixture|sensitive|verifier|unused/.test(output.join("")));
	assert.ok(messages.length === 1 && messages[0] === "Sign-in failed. Start again.");
});

test("/logout offers only signed-in providers and waits for removal and refresh", async (t) => {
	const { host, path, storage, registry } = await fixture(t);
	storage.set("xai", { type: "oauth", access: value("old"), refresh: value("refresh"), expires: Date.now() + 3600000 });
	storage.set("openai", { type: "api_key", key: value("other") });
	let selector: OAuthSelectorComponent | undefined;
	let refreshed = false;
	t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected request"); });
	const refresh = registry.refresh.bind(registry);
	t.mock.method(registry, "refresh", async () => {
		const result = await refresh({ allowNetwork: false });
		refreshed = true;
		return result;
	});
	const done = Promise.withResolvers<void>();
	const ctx = {
		...host,
		showOAuthSelector: (mode: "logout") => showOAuthSelector(ctx, mode),
		showSelector: (make: (done: () => void) => { component: OAuthSelectorComponent }) => {
			selector = make(() => {}).component;
		},
		showStatus: () => done.resolve(),
		showError: () => done.reject(new Error("Logout failed")),
	};
	assert.ok(await dispatchSlashCommand("/logout", ctx as never));
	assert.ok(selector);
	const text = selector.render(100).join("\n");
	assert.match(text, /xAI/);
	assert.doesNotMatch(text, /Copilot|Anthropic|OpenAI|Kimi/);
	selector.handleInput("\r");
	await done.promise;
	assert.ok(refreshed);
	assert.equal(AuthStorage.create(path).get("xai"), undefined);
	assert.equal(AuthStorage.create(path).get("openai")?.type, "api_key");
});

test("browser completion closes only the paste field and keeps the address visible if opening fails", async (t) => {
	let paste = false;
	const { host, registry, messages } = await fixture(t, (_, text) => {
		if (text.includes("example.org") && text.includes("paste")) paste = true;
	});
	const login = registry.getModelRuntime();
	t.mock.method(login, "login", async (_id, _method, { notify, prompt, signal }) => {
		notify({ type: "auth_url", url: "https://example.org" });
		const step = new AbortController();
		const pending = prompt({ type: "manual_code", message: "Paste", signal: step.signal });
		step.abort();
		await assert.rejects(pending);
		assert.equal(signal.aborted, false);
	});
	await showLoginDialog(host, "github-copilot");
	assert.ok(paste);
	assert.deepEqual(messages, ["Signed in."]);
});

test("escape during method selection cancels without opening a browser", async (t) => {
	const { host, messages, storage, opened } = await fixture(t, (dialog, text) => {
		if (text.includes("Device code login")) queueMicrotask(() => dialog.handleInput("\x1b"));
	});
	t.mock.method(globalThis, "fetch", async () => { throw new Error("unexpected request"); });
	await showLoginDialog(host, "openai-codex");
	assert.deepEqual(messages, ["Sign-in cancelled."]);
	assert.equal(opened(), 0);
	assert.ok(!storage.has("openai-codex"));
});

for (const [reason, expected] of [
	["access_denied", "Sign-in was refused. Nothing was changed."],
	["expired_token", "The sign-in code expired. Start again."],
	["rate_limit", "Could not reach kimi-coding (HTTP 429)."],
	["store", "Signed in, but the sign-in could not be saved. Check that auth.json can be written."],
]) {
	test(`terminal keeps the previous account on ${reason}`, async (t) => {
		const { host, path, messages, storage } = await fixture(t);
		storage.set("kimi-coding", {
			type: "oauth", access: value("old"), refresh: value("old-refresh"), expires: Date.now() + 3600000,
		});
		const before = readFileSync(path);
		if (reason === "store") {
			t.mock.method(storage, "modify", async () => { throw new Error(value("sensitive")); });
		}
		t.mock.method(globalThis, "fetch", async (url: string) => {
			if (url.endsWith("/device_authorization")) return device();
			if (reason !== "store") return Response.json({ error: reason }, { status: reason === "rate_limit" ? 429 : 400 });
			return Response.json({ access_token: value("access"), refresh_token: value("refresh"), expires_in: 3600 });
		});
		await showLoginDialog(host, "kimi-coding");
		assert.ok(readFileSync(path).equals(before));
		assert.ok(messages.length === 1 && messages[0] === expected);
	});
}
