import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fauxAssistantMessage, getApiKeyEnvVars, streamSimple } from "@gsd/pi-ai";
import { AuthStorage, ReadOnlyAuthStorage } from "@gsd/pi-coding-agent/core/auth-storage.js";
import { ModelRegistry } from "@gsd/pi-coding-agent/core/model-registry.js";
import { SessionManager } from "@gsd/pi-coding-agent/core/session-manager.js";
import { SettingsManager } from "@gsd/pi-coding-agent/core/settings-manager.js";
import { createAgentSession } from "./sdk.ts";

const provider = "github-copilot";
const business = ["proxy-ep", "proxy.business.githubcopilot.com"].join("=");
const saved = {
	type: "oauth" as const,
	access: business,
	refresh: ["saved", "refresh"].join("-"),
	expires: Date.now() + 3_600_000,
};
const key = { type: "api_key" as const, key: ["saved", "key"].join("-") };

function copilotModel(registry: ModelRegistry) {
	const model = registry.getAll().find((m) => m.provider === provider && m.api === "openai-completions");
	assert.ok(model);
	return model;
}

test("login offers a first API key without making the provider ready", async (t) => {
	const env = process.env;
	t.after(() => { process.env = env; });
	process.env = { ...env };
	for (const name of getApiKeyEnvVars("openai")!) delete process.env[name];
	const registry = await ModelRegistry.inMemory(AuthStorage.inMemory());
	assert.equal(registry.isProviderRequestReady("openai"), false);
	assert.equal(registry.getProviderAuthMode("openai"), "apiKey");
	assert.equal(registry.getProviderAuthMode("gsd-fake"), "none");
	assert.equal(registry.getProviderAuthMode(provider), "oauth");
});

test("hasAuth recognizes an environment key without saving it", (t) => {
	const storage = AuthStorage.inMemory();
	const [name] = getApiKeyEnvVars("openai")!;
	const env = process.env;
	t.after(() => { process.env = env; });
	process.env = { ...env, [name]: key.key };
	assert.equal(storage.hasAuth("openai"), true);
	assert.deepEqual(storage.listSync(), []);
});

test("quota backoff ends after one minute", (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: 1000 });
	const storage = AuthStorage.inMemory();
	storage.markProviderExhausted(provider);
	t.mock.timers.tick(59_999);
	assert.equal(storage.isProviderAvailable(provider), false);
	const remaining = storage.getProviderBackoffRemaining(provider);
	t.mock.timers.tick(1);
	assert.equal(storage.isProviderAvailable(provider), true);
	assert.equal(remaining, 1);
	assert.equal(storage.getProviderBackoffRemaining(provider), 0);
});

test("a new sign-in keeps existing keys and replaces only the previous sign-in", async () => {
	const storage = AuthStorage.inMemory({ [provider]: key });
	await storage.modify(provider, async () => saved);
	const replacement = { ...saved, refresh: ["new", "refresh"].join("-") };
	await storage.modify(provider, async () => replacement);
	storage.reload();
	assert.deepEqual(storage.getCredentialsForProvider(provider), [key, replacement]);
	await storage.delete(provider);
	assert.deepEqual(storage.getCredentialsForProvider(provider), []);
});

test("requests refresh the saved sign-in ahead of a key and preserve both keys", async (t) => {
	const other = { ...key, key: ["another", "key"].join("-") };
	const storage = AuthStorage.inMemory({ [provider]: [key, { ...saved, expires: 0 }, other] });
	t.mock.method(globalThis, "fetch", async (input: string) =>
		Response.json(input.endsWith("/models") ? { data: [] } : { token: business, expires_at: saved.expires / 1000 }),
	);
	const registry = await ModelRegistry.inMemory(storage);
	const result = await registry.getApiKeyAndHeaders(copilotModel(registry));
	assert.ok(result.ok && result.apiKey === business);
	storage.reload();
	assert.equal(storage.get(provider)?.type, "oauth");
	const entries = storage.getCredentialsForProvider(provider);
	assert.deepEqual(entries.filter((entry) => entry.type === "api_key"), [key, other]);
	assert.equal(entries.length, 3);
	const unsupported = AuthStorage.inMemory({ openai: [saved, key] });
	assert.equal((await unsupported.read("openai"))?.type, "api_key");
	const renewed = await storage.read(provider);
	assert.ok(renewed?.type === "oauth" && renewed.access === business);
});

test("failed renewal hides the provider response and keeps the old sign-in", async (t) => {
	const expired = { ...saved, expires: 0 };
	const storage = AuthStorage.inMemory({ [provider]: expired });
	t.mock.method(globalThis, "fetch", async () => new Response(["private", "answer"].join("-"), { status: 401 }));
	const registry = await ModelRegistry.inMemory(storage);
	const result = await registry.getApiKeyAndHeaders(copilotModel(registry));
	assert.deepEqual(result, { ok: false, error: `Sign-in for ${provider} could not be renewed. Run /login.` });
	storage.reload();
	assert.deepEqual(await storage.read(provider), expired);
});

async function copilotSession(t: TestContext, credential = saved) {
	const dir = mkdtempSync(join(tmpdir(), "copilot-session-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const hosts: string[] = [];
	t.mock.method(globalThis, "fetch", async (input: Request | URL | string) => {
		hosts.push(new URL(input instanceof Request ? input.url : input).host);
		return new Response(null, { status: 400 });
	});
	const authStorage = AuthStorage.inMemory({ [provider]: credential });
	const modelRegistry = await ModelRegistry.inMemory(authStorage);
	const model = { ...copilotModel(modelRegistry), baseUrl: "https://model.invalid" };
	const sessionManager = SessionManager.inMemory();
	const { session } = await createAgentSession({
		cwd: dir, agentDir: dir, model, authStorage, modelRegistry, sessionManager,
		settingsManager: SettingsManager.inMemory({ compaction: { keepRecentTokens: 1 } }),
	});
	t.after(() => session.dispose());
	return { session, sessionManager, model, hosts };
}

test("Copilot session requests use the Business account host even with a model override", async (t) => {
	const { session, model, hosts } = await copilotSession(t);
	const stream = await session.agent.streamFunction(model, { messages: [] });
	await stream.result();
	assert.deepEqual(hosts, ["api.business.githubcopilot.com"]);
	assert.equal(model.baseUrl, "https://model.invalid");
});

test("direct compaction uses the saved Copilot Enterprise domain", async (t) => {
	const enterprise = { ...saved, access: ["enterprise", "access"].join("-"), enterpriseUrl: "example.org" };
	const { session, sessionManager, hosts } = await copilotSession(t, enterprise);
	session.agent.streamFunction = streamSimple;
	for (const content of ["first turn", "last turn"]) {
		sessionManager.appendMessage({ role: "user", content, timestamp: Date.now() });
	}
	await assert.rejects(session.compact());
	assert.deepEqual(hosts, ["copilot-api.example.org"]);
});

test("branch summaries use the Copilot account host even with a model override", async (t) => {
	const { session, sessionManager, hosts } = await copilotSession(t);
	const target = sessionManager.appendMessage({ role: "user", content: "first turn", timestamp: Date.now() });
	sessionManager.appendMessage({ role: "user", content: "last turn", timestamp: Date.now() });
	await assert.rejects(session.navigateTree(target, { summarize: true }));
	assert.deepEqual(hosts, ["api.business.githubcopilot.com"]);
});

test("automatic compaction uses the Copilot account host", async (t) => {
	const { session, sessionManager, model, hosts } = await copilotSession(t);
	session.agent.streamFunction = streamSimple;
	for (const content of ["first turn", "last turn"]) {
		sessionManager.appendMessage({ role: "user", content, timestamp: Date.now() });
	}
	const message = fauxAssistantMessage("ready");
	message.usage.input = model.contextWindow;
	await session.checkCompaction(message);
	assert.deepEqual(hosts, ["api.business.githubcopilot.com"]);
});

test("read-only storage chooses the sign-in over a saved key", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "readonly-auth-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "auth.json");
	writeFileSync(path, JSON.stringify({ [provider]: [key, saved] }));
	assert.equal((await new ReadOnlyAuthStorage(path).read(provider))?.type, "oauth");
});

test("a damaged credential file produces a fixed message", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "damaged-auth-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "auth.json");
	const registry = await ModelRegistry.inMemory(AuthStorage.create(path));
	writeFileSync(path, ["sample", "broken", "data"].join("-"));
	const auth = await registry.getApiKeyAndHeaders(copilotModel(registry));
	assert.deepEqual(auth, { ok: false, error: "Could not read auth.json. Check the file format." });
	await assert.rejects(new ReadOnlyAuthStorage(path).read(provider), {
		message: "Could not read auth.json. Check the file format.",
	});
});

test("empty keys are skipped before choosing a stored key", async () => {
	const storage = AuthStorage.inMemory({ openai: [{ type: "api_key", key: "  " }, key] });
	const registry = await ModelRegistry.inMemory(storage);
	assert.ok((await registry.getApiKey("openai")) === key.key);
	assert.ok(storage.get("openai")?.type === "api_key");
	const blank = AuthStorage.inMemory({ openai: { type: "api_key", key: " " } });
	assert.equal(await blank.read("openai"), undefined);
	assert.equal(blank.has("openai"), true);
});

test("a registered extension uses its sign-in ahead of a saved key", async () => {
	const id = "sample-extension";
	const storage = AuthStorage.inMemory({ [id]: [key, saved] });
	const registry = await ModelRegistry.inMemory(storage);
	registry.registerProvider(id, {
		baseUrl: "https://extension.invalid",
		oauth: {
			name: "Sample",
			login: async () => { throw new Error("unexpected login"); },
			refreshToken: async () => { throw new Error("unexpected refresh"); },
			getApiKey: (credential) => credential.access,
		},
	});
	assert.ok((await registry.getApiKey(id)) === saved.access);
	registry.unregisterProvider(id);
	assert.equal((await storage.read(id))?.type, "api_key");
});

test("xAI sign-ins use the xAI host even when a custom server is configured for keys", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "xai-session-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = join(dir, "models.json");
	const baseUrl = "https://model.invalid/v1";
	writeFileSync(path, JSON.stringify({ providers: { xai: { baseUrl } } }));
	const authStorage = AuthStorage.inMemory({ xai: saved });
	const modelRegistry = await ModelRegistry.create(authStorage, path);
	const model = modelRegistry.getAll().find((m) => m.provider === "xai");
	assert.ok(model);
	const hosts: string[] = [];
	t.mock.method(globalThis, "fetch", async (input: Request | URL | string) => {
		hosts.push(new URL(input instanceof Request ? input.url : input).host);
		return new Response(null, { status: 400 });
	});
	const { session } = await createAgentSession({
		cwd: dir, agentDir: dir, model, authStorage, modelRegistry,
		sessionManager: SessionManager.inMemory(), settingsManager: SettingsManager.inMemory(),
	});
	t.after(() => session.dispose());
	await (await session.agent.streamFunction(model, { messages: [] })).result();
	await modelRegistry.streamSimple(model, { messages: [] }).result();
	authStorage.set("xai", key);
	await (await session.agent.streamFunction(model, { messages: [] })).result();
	assert.deepEqual(hosts, ["api.x.ai", "api.x.ai", "model.invalid"]);
});
