import { generateKeyPairSync, sign } from "node:crypto";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatGPTTerminalRefreshError, type OAuthAuth, type OAuthCredential, type ProviderAuthInteraction } from "@gsd/pi-ai";
import { EventEmitter } from "node:events";
import { Writable } from "node:stream";
import type { ChildProcess } from "node:child_process";
import { Type } from "@sinclair/typebox";
import { setDefaultStreamFn } from "@gsd/pi-agent-core";
import { createExplicitChatGPTAgentSession } from "../../gsd-agent-core/src/siwc-agent-session.js";
import { selectExplicitChatGPTSession, enableExplicitChatGPTPlanUsage } from "../../gsd-agent-modes/src/modes/interactive/siwc-session-selector.js";
import { runPrivateSiwcPreview, isPrivateSiwcInvocation, runPrivateSiwcCli } from "../../../src/siwc-preview-cli.js";
import { createProtectedChatGPTBrowserHandoff } from "../src/core/siwc-browser.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AuthStorage, InMemoryAuthStorageBackend } from "../src/core/auth-storage.js";
import { AtomicChatGPTStorage } from "../src/core/siwc-storage.js";
import { ChatGPTAccounts } from "../src/core/siwc-accounts.js";

const DEVICE = "e61bbe28-07ef-466d-8e5d-a344f94ab305";
const signal = new AbortController().signal;
const interaction: ProviderAuthInteraction = { signal, notify: () => {}, prompt: async () => { throw new Error("unexpected prompt"); } };
const options = { getDeviceId: () => DEVICE, agentName: "GSD Pi" };
function credential(subject: string, clientId = "fixture-client", expires = Date.now() + 3600000): OAuthCredential {
	return {
		type: "oauth", access: `fixture-access-${subject}`, refresh: `fixture-refresh-${subject}`, expires,
		issuer: "https://auth.openai.com", subject, clientId, hostId: `urn:uuid:${DEVICE}`,
		idToken: "fixture-verified-id", idTokenNonce: "fixture-nonce", email: "same@example.invalid",
		scopes: ["chatgpt.tokens.use.direct", "resource.invoke"],
	};
}
function oauthFixture(): OAuthAuth {
	return {
		name: "Synthetic ChatGPT",
		login: vi.fn(async () => credential("a")),
		refresh: vi.fn(async (value) => ({ ...value, access: "rotated", expires: Date.now() + 3600000 })),
		toAuth: vi.fn(async (value) => ({ apiKey: value.access })),
	};
}
function catalogResponse(): Response {
	return new Response(JSON.stringify({ models: [
		{ slug: "model-b", display_name: "Model B", visibility: "list" },
		{ slug: "internal", display_name: "Not Listed", visibility: "hidden" },
		{ slug: "model-a", display_name: "Model A", visibility: "list" },
	] }));
}
function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => { resolve = done; });
	return { promise, resolve };
}

describe("explicit ChatGPT account mode", () => {
	let directory: string;
	let path: string;
	let oauth: OAuthAuth;
	let transport: ReturnType<typeof vi.fn<typeof fetch>>;
	let accounts: ChatGPTAccounts;
	beforeEach(() => {
		directory = mkdtempSync(join(tmpdir(), "siwc-accounts-"));
		path = join(directory, "chatgpt-accounts.json");
		oauth = oauthFixture();
		transport = vi.fn(async () => catalogResponse());
		accounts = new ChatGPTAccounts(new AtomicChatGPTStorage(path), oauth, transport, undefined, undefined, undefined, () => DEVICE);
		vi.stubEnv("OPENAI_API_KEY", "fixture-ambient-paid-key");
		// Any accidental global transport call is a test failure, never live.
		vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("global transport forbidden"); }));
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.unstubAllEnvs();
		rmSync(directory, { recursive: true, force: true });
	});

	it("copied account records cannot authorize catalog, refresh, reselect, or revoke on another installation", async () => {
		const saved = await accounts.connect(interaction, options);
		await accounts.select(saved.id);
		const copiedHost = new ChatGPTAccounts(new AtomicChatGPTStorage(path), oauth, transport,
			undefined, undefined, undefined, () => "f71bbe28-07ef-466d-8e5d-a344f94ab305");
		const original = readFileSync(path, "utf8");
		expect(await copiedHost.snapshot()).toEqual({ active: null, accounts: [{ ...saved, connected: false }] });
		await expect(copiedHost.select(saved.id)).rejects.toThrow("another installation");
		await expect(copiedHost.catalog(signal)).rejects.toThrow("another installation");
		await expect(copiedHost.signOut(saved.id, signal)).rejects.toThrow("another installation");
		expect(oauth.refresh).not.toHaveBeenCalled();
		expect(transport).not.toHaveBeenCalled();
		expect(readFileSync(path, "utf8")).toBe(original);
	});

	it("a catalog cannot authorize an inference after runtime host identity changes", async () => {
		let host = DEVICE;
		accounts = new ChatGPTAccounts(new AtomicChatGPTStorage(path), oauth, transport,
			undefined, undefined, undefined, () => host);
		const { catalog } = await selectedCatalog();
		expect(transport).toHaveBeenCalledTimes(1);
		host = "f71bbe28-07ef-466d-8e5d-a344f94ab305";
		await expect(accounts.streamSelected(catalog, "gpt-5.4", promptContext, signal)).rejects.toThrow("another installation");
		expect(transport).toHaveBeenCalledTimes(1);
	});

	it.each([undefined, () => "not-a-uuid"])("missing or malformed runtime identity fails closed", async (supplier) => {
		const saved = await accounts.connect(interaction, options);
		await accounts.select(saved.id);
		const unknown = new ChatGPTAccounts(new AtomicChatGPTStorage(path), oauth, transport,
			undefined, undefined, undefined, supplier);
		await expect(unknown.snapshot()).rejects.toThrow("trusted persisted installation identity");
		await expect(unknown.catalog(signal)).rejects.toThrow("trusted persisted installation identity");
		expect(transport).not.toHaveBeenCalled();
	});

	it("persists registrations separately, same email distinct IDs, explicit selection survives restart", async () => {
		const generic = AuthStorage.create(join(directory, "auth.json"));
		generic.set("openai", { type: "api_key", key: "fixture-paid" });
		const a = await accounts.connect(interaction, options);
		vi.mocked(oauth.login).mockResolvedValueOnce(credential("b"));
		const b = await accounts.connect(interaction, options);
		expect(a.id).not.toBe(b.id);
		expect(a.label).not.toBe(b.label);
		expect(await accounts.snapshot()).toEqual({ active: null, accounts: [a, b] });
		await expect(accounts.catalog(signal)).rejects.toThrow("No ChatGPT subscription");
		expect(transport).not.toHaveBeenCalled();
		await accounts.select(b.id);
		const restarted = new ChatGPTAccounts(new AtomicChatGPTStorage(path), oauth, transport, undefined, undefined, undefined, () => DEVICE);
		expect(await restarted.snapshot()).toEqual({ active: b.id, accounts: [a, b] });
		expect(await generic.read("openai")).toEqual({ type: "api_key", key: "fixture-paid" });
		if (process.platform !== "win32") expect(statSync(path).mode & 0o777).toBe(0o600);
		const result = await restarted.catalog(signal);
		expect(result.models).toEqual([{ slug: "model-b", displayName: "Model B" }, { slug: "model-a", displayName: "Model A" }]);
		expect(result.accountId).toBe(b.id);
		expect(transport).toHaveBeenCalledWith("https://api.openai.com/v1/models", expect.objectContaining({
			headers: { Authorization: "Bearer fixture-access-b", Accept: "application/json" }, redirect: "error", cache: "no-store",
		}));
	});

	it("never silently overwrites duplicate registration, rejects missing resource grant and host mismatch", async () => {
		const a = await accounts.connect(interaction, options);
		await expect(accounts.connect(interaction, options)).rejects.toThrow("already exists");
		vi.mocked(oauth.login).mockResolvedValueOnce({ ...credential("b"), scopes: ["chatgpt.tokens.use.direct"] });
		await expect(accounts.connect(interaction, options)).rejects.toThrow("Invalid ChatGPT");
		vi.mocked(oauth.login).mockResolvedValueOnce({ ...credential("b"), hostId: "urn:uuid:11111111-2222-3333-4444-555555555555" });
		await expect(accounts.connect(interaction, options)).rejects.toThrow("another installation");
		expect(await accounts.snapshot()).toEqual({ active: null, accounts: [a] });
	});

	it("rejects stale connect after selection or logout", async () => {
		const a = await accounts.connect(interaction, options);
		const entered = deferred<void>();
		const gate = deferred<OAuthCredential>();
		vi.mocked(oauth.login).mockImplementationOnce(async () => { entered.resolve(); return gate.promise; });
		const pending = accounts.connect(interaction, options);
		await entered.promise;
		await accounts.forgetLocal(a.id);
		gate.resolve(credential("b"));
		await expect(pending).rejects.toThrow("selection changed");
		expect(await accounts.snapshot()).toEqual({ active: null, accounts: [] });
	});

	it("rotates the selected token under the cross-process lock only once and commits on catalog failure", async () => {
		vi.mocked(oauth.login).mockResolvedValueOnce(credential("a", "fixture-client", 0));
		const a = await accounts.connect(interaction, options);
		await accounts.select(a.id);
		const other = new ChatGPTAccounts(new AtomicChatGPTStorage(path), oauth, transport, undefined, undefined, undefined, () => DEVICE);
		transport.mockResolvedValueOnce(new Response("secret error body", { status: 401 }));
		const results = await Promise.allSettled([accounts.catalog(signal), other.catalog(signal)]);
		expect(results.filter((x) => x.status === "rejected")).toHaveLength(1);
		expect(oauth.refresh).toHaveBeenCalledTimes(1);
		expect(JSON.parse(readFileSync(path, "utf8")).accounts[0].credential.access).toBe("rotated");
		expect(transport.mock.calls.every(([, init]) => new Headers(init?.headers).get("Authorization") === "Bearer rotated")).toBe(true);
	});

	it("commits terminal refresh disconnection, retains issued registration and other accounts", async () => {
	vi.mocked(oauth.login).mockResolvedValueOnce(credential("a", "fixture-client", 0));
	const a = await accounts.connect(interaction, options);
	vi.mocked(oauth.login).mockResolvedValueOnce(credential("b"));
	const b = await accounts.connect(interaction, options);
	await accounts.select(a.id);
	vi.mocked(oauth.refresh).mockRejectedValueOnce(new ChatGPTTerminalRefreshError("invalid_grant"));
	await expect(accounts.catalog(signal)).rejects.toThrow("must be reconnected");
	await expect(accounts.catalog(signal)).rejects.toThrow("No ChatGPT subscription account selected");
	expect(oauth.refresh).toHaveBeenCalledTimes(1);
	expect(transport).not.toHaveBeenCalled();
	expect(await accounts.snapshot()).toEqual({ active: null, accounts: [{ ...a, connected: false }, b] });
	const persisted = JSON.parse(readFileSync(path, "utf8"));
	expect(persisted.accounts[0].registration).toMatchObject({ subject: "a", clientId: "fixture-client" });
	expect(persisted.accounts[0]).not.toHaveProperty("credential");
	expect(persisted.accounts[1].credential.access).toBe("fixture-access-b");
});

it("preserves refresh credentials and selection on a temporary failure", async () => {
	vi.mocked(oauth.login).mockResolvedValueOnce(credential("a", "fixture-client", 0));
	const a = await accounts.connect(interaction, options);
	await accounts.select(a.id);
	const before = readFileSync(path, "utf8");
	vi.mocked(oauth.refresh).mockRejectedValueOnce(new Error("temporary transport failure"));
	await expect(accounts.catalog(signal)).rejects.toThrow("temporary transport failure");
	expect(readFileSync(path, "utf8")).toBe(before);
	expect((await accounts.snapshot()).active).toBe(a.id);
	await expect(accounts.catalog(signal)).resolves.toMatchObject({ accountId: a.id });
});

it("rejects account-changing refresh, without using API key, previous auth or catalog", async () => {
		vi.mocked(oauth.login).mockResolvedValueOnce(credential("a", "fixture-client", 0));
		const a = await accounts.connect(interaction, options);
		await accounts.select(a.id);
		vi.mocked(oauth.refresh).mockResolvedValueOnce(credential("b"));
		await expect(accounts.catalog(signal)).rejects.toThrow("did not preserve");
		expect(transport).not.toHaveBeenCalled();
		expect(JSON.parse(readFileSync(path, "utf8")).accounts[0].credential.subject).toBe("a");
	});

	it("rejects a catalog arriving after account switch, and rejects old selection on later use", async () => {
		const a = await accounts.connect(interaction, options);
		vi.mocked(oauth.login).mockResolvedValueOnce(credential("b"));
		const b = await accounts.connect(interaction, options);
		await accounts.select(a.id);
		const previous = await accounts.catalog(signal);
		const entered = deferred<void>(); const gate = deferred<Response>();
		transport.mockImplementationOnce(async () => { entered.resolve(); return gate.promise; });
		const pending = accounts.catalog(signal);
		await entered.promise;
		await accounts.select(b.id);
		gate.resolve(catalogResponse());
		await expect(pending).rejects.toThrow("selection changed");
		await expect(accounts.assertCurrentCatalog(previous, signal)).rejects.toThrow("selection changed");
		await accounts.forgetLocal(b.id);
		await expect(accounts.catalog(signal)).rejects.toThrow("No ChatGPT subscription");
		expect((await accounts.snapshot()).accounts).toEqual([a]);
	});

	it("commits refresh even on cancellation after started rotation, never fetches catalog", async () => {
		vi.mocked(oauth.login).mockResolvedValueOnce(credential("a", "fixture-client", 0));
		const a = await accounts.connect(interaction, options);
		await accounts.select(a.id);
		const entered = deferred<void>(); const gate = deferred<OAuthCredential>();
		vi.mocked(oauth.refresh).mockImplementationOnce(async () => { entered.resolve(); return gate.promise; });
		const controller = new AbortController();
		const pending = accounts.catalog(controller.signal);
		await entered.promise;
		controller.abort();
		gate.resolve({ ...credential("a"), access: "rotated-on-cancel" });
		await expect(pending).rejects.toThrow();
		expect(transport).not.toHaveBeenCalled();
		expect(JSON.parse(readFileSync(path, "utf8")).accounts[0].credential.access).toBe("rotated-on-cancel");
	});

	it("fails closed on duplicate listed slugs, malformed and oversized response; not generic static models", async () => {
		const a = await accounts.connect(interaction, options);
		await accounts.select(a.id);
		const row = { slug: "duplicate", display_name: "Duplicate", visibility: "list" };
		for (const body of [ { models: [row, row] }, { models: [{ visibility: "list" }] }, { data: [] } ]) {
			transport.mockResolvedValueOnce(new Response(JSON.stringify(body)));
			await expect(accounts.catalog(signal)).rejects.toThrow("Invalid ChatGPT model catalog");
		}
		transport.mockResolvedValueOnce(new Response("x".repeat(2 * 1024 * 1024 + 1)));
		await expect(accounts.catalog(signal)).rejects.toThrow("Invalid ChatGPT model catalog");
	});

	it("fails closed on corrupt persisted identity rather than falling back to another auth source", async () => {
		const a = await accounts.connect(interaction, options);
		await accounts.select(a.id);
		const raw = JSON.parse(readFileSync(path, "utf8"));
		raw.accounts[0].credential.subject = "changed";
		writeFileSync(path, JSON.stringify(raw));
		await expect(accounts.catalog(signal)).rejects.toThrow("Invalid ChatGPT account storage");
		expect(transport).not.toHaveBeenCalled();
	});

	it("uses actual hardened OAuth provider through host, verified callback to persistent account and catalog", async () => {
		const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
		const jwk = { ...publicKey.export({ format: "jwk" }), alg: "RS256", use: "sig", kid: "local-key" };
		let authUrl: URL | undefined;
		const mockFetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
			expect(init?.redirect).toBe("error");
			switch (String(url)) {
				case "https://auth.openai.com/.well-known/jwks.json":
					return new Response(JSON.stringify({ keys: [jwk] }));
				case "https://auth.openai.com/api/accounts/oauth/token": {
					const request = new URLSearchParams(String(init?.body));
					expect(request.get("client_id")).toBe("issued-local-client");
					const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString("base64url");
					const now = Math.floor(Date.now() / 1000);
					const unsigned = encode({ alg: "RS256", kid: "local-key" }) + "." + encode({
						iss: "https://auth.openai.com", sub: "real-provider-fixture", aud: "issued-local-client",
						iat: now, exp: now + 900, nonce: authUrl?.searchParams.get("nonce"),
					});
					const idToken = unsigned + "." + sign("RSA-SHA256", Buffer.from(unsigned), privateKey).toString("base64url");
					return new Response(JSON.stringify({
						access_token: "fixture-real-provider-access", refresh_token: "fixture-real-provider-refresh",
						expires_in: 3600, id_token: idToken, scope: "openid resource.invoke chatgpt.tokens.use.direct",
					}));
				}
				case "https://api.openai.com/v1/models":
					expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer fixture-real-provider-access");
					return catalogResponse();
				default:
					throw new Error("Unrecognized fixture endpoint");
			}
		});
		vi.stubGlobal("fetch", mockFetch);
		// No network: token, JWKS and catalog endpoints are controlled by the local fixture.
		const host = new ChatGPTAccounts(new AtomicChatGPTStorage(path), undefined, undefined, undefined, undefined, undefined, () => DEVICE);
		const a = await host.connect({
			signal,
			notify: (event) => {
				if (event.type === "auth_url") {
					authUrl = new URL(event.url);
					expect(authUrl.searchParams.get("agent_name_hint")).toBe("GSD Pi");
				}
			},
			prompt: async () => {
				const callback = new URL(authUrl!.searchParams.get("redirect_uri")!);
				callback.searchParams.set("state", authUrl!.searchParams.get("state")!);
				callback.searchParams.set("code", "fixture-code");
				callback.searchParams.set("client_id", "issued-local-client");
				return callback.toString();
			},
		}, options);
		expect((await host.snapshot()).active).toBeNull();
		await host.select(a.id);
		expect((await host.catalog(signal)).models).toHaveLength(2);
		expect(mockFetch).toHaveBeenCalledTimes(3);
		const raw = JSON.parse(readFileSync(path, "utf8"));
		expect(raw.accounts[0].credential.subject).toBe("real-provider-fixture");
	});

	const promptContext = { messages: [{ role: "user" as const, content: "fixture prompt", timestamp: 0 }] };
	const inferenceCatalog = () => new Response(JSON.stringify({ models: [
		{ slug: "gpt-5.4", display_name: "Fixture model", visibility: "list" },
		{ slug: "unknown-model", display_name: "Unknown metadata", visibility: "list" },
		{ slug: "gpt-5.5", display_name: "Hidden", visibility: "hidden" },
	] }));
	function successfulResponse() {
		const item = { type: "message", id: "fixture-msg", role: "assistant", status: "completed", content: [{ type: "output_text", text: "Hello" }] };
		const events = [
			{ type: "response.output_item.added", item: { ...item, status: "in_progress", content: [] } },
			{ type: "response.content_part.added", part: { type: "output_text", text: "" } },
			{ type: "response.output_text.delta", delta: "Hello" },
			{ type: "response.output_item.done", item },
			{ type: "response.completed", response: { status: "completed", usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8, input_tokens_details: { cached_tokens: 0 } } } },
		];
		return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n",
			{ headers: { "content-type": "text/event-stream" } });
	}
	async function selectedCatalog() {
		const a = await accounts.connect(interaction, options);
		await accounts.select(a.id);
		transport.mockResolvedValueOnce(inferenceCatalog());
		return { a, catalog: await accounts.catalog(signal) };
	}

	async function selectedPlanModel(slug: string) {
		const a = await accounts.connect(interaction, options);
		await accounts.select(a.id);
		transport.mockResolvedValueOnce(new Response(JSON.stringify({ models: [{ slug, display_name: "Fixture", visibility: "list" }] })));
		return { a, catalog: await accounts.catalog(signal) };
	}

	it("maps direct subscription system instructions to developer without changing generic paid Responses", async () => {
		const { catalog } = await selectedPlanModel("gpt-4.1");
		transport.mockResolvedValueOnce(successfulResponse());
		await (await accounts.streamSelected(catalog, "gpt-4.1", { ...promptContext, systemPrompt: "fixture system instruction" }, signal)).result();
		const payload = JSON.parse(String(transport.mock.calls[1][1]?.body));
		expect(payload.input).toContainEqual(expect.objectContaining({ role: "developer", content: "fixture system instruction" }));
		expect(payload.input).not.toContainEqual(expect.objectContaining({ role: "system" }));
		const { openaiProvider } = await import("@gsd/pi-ai/providers/openai");
		const { normalizeContext } = await import("@gsd/pi-ai");
		const provider = openaiProvider();
		const generic = provider.getModels().find((model) => model.id === "gpt-4.1" && model.api === "openai-responses")!;
		const genericFetch = vi.fn<typeof fetch>(async () => successfulResponse());
		const result = await provider.streamSimple(generic, normalizeContext({ ...promptContext, systemPrompt: "fixture system instruction" }), {
			apiKey: "sk-fixture-only", fetch: genericFetch, signal, maxRetries: 0,
		}).result();
		expect(result.stopReason).toBe("stop");
		const request = new Request(genericFetch.mock.calls[0][0], genericFetch.mock.calls[0][1]);
		expect(JSON.parse(await request.text()).input).toContainEqual(expect.objectContaining({ role: "system" }));
	});

	it("clamps the native tool_search capability for GPT-6 while keeping additional_tools and generic capabilities", async () => {
		const { catalog } = await selectedPlanModel("gpt-6.2-sol");
		const model = await accounts.modelForSelection(catalog, "gpt-6.2-sol", signal);
		expect(model.compat?.supportsToolSearch).toBe(false);
		const { openaiProvider } = await import("@gsd/pi-ai/providers/openai");
		const generic = openaiProvider().getModels().find((candidate) => candidate.id === "gpt-6.2-sol" && candidate.api === "openai-responses");
		expect(generic?.compat?.supportsToolSearch).toBe(true);
		transport.mockResolvedValueOnce(successfulResponse());
		await (await accounts.streamSelected(catalog, "gpt-6.2-sol", {
			...promptContext, tools: [{ name: "echo_fixture", description: "synthetic", parameters: Type.Object({ value: Type.String() }) }],
		}, signal)).result();
		const payload = JSON.parse(String(transport.mock.calls[1][1]?.body));
		expect(payload.input).toContainEqual(expect.objectContaining({ type: "additional_tools" }));
		expect(JSON.stringify(payload)).not.toContain("tool_search_call");
		expect(JSON.stringify(payload)).not.toContain("tool_search_output");
	});

	it("keeps safe structured streamed errors, invalidates the plan catalog, and never forwards raw text", async () => {
		const { catalog } = await selectedCatalog();
		const event = { type: "response.failed", response: { status: "failed", error: {
			code: "subscription_sharing_usage_limit_exceeded", message: "fixture-access-a must remain private", param: "input[0].role",
		} } };
		transport.mockResolvedValueOnce(new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, {
			headers: { "content-type": "text/event-stream", "x-request-id": "req_audit_fixture" },
		}));
		const result = await (await accounts.streamSelected(catalog, "gpt-5.4", promptContext, signal)).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("subscription_sharing_usage_limit_exceeded");
		expect(result.errorMessage).toContain("req_audit_fixture");
		expect(result.errorMessage).toContain("https://chatgpt.com/settings/usage");
		expect(result.errorMessage).toContain("field input[0].role");
		expect(result).toMatchObject({ siwcDiagnostic: { status: 200, requestId: "req_audit_fixture", terminal: "response.failed" } });
		expect(JSON.stringify(result)).not.toContain("fixture-access-a");
		await expect(accounts.streamSelected(catalog, "gpt-5.4", promptContext, signal)).rejects.toThrow("not in this");
		expect(transport).toHaveBeenCalledTimes(2);
	});

	it("preserves safe named SSE errors consumed internally by the OpenAI SDK", async () => {
		const { catalog } = await selectedCatalog();
		const body = { type: "error", code: "subscription_sharing_unsupported_capability", param: "tools[0].type", message: "fixture-access-a must remain private" };
		transport.mockResolvedValueOnce(new Response(`event: error\ndata: ${JSON.stringify(body)}\n\n`, {
			headers: { "content-type": "text/event-stream", "x-request-id": "req_named_fixture" },
		}));
		const result = await (await accounts.streamSelected(catalog, "gpt-5.4", promptContext, signal)).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("subscription_sharing_unsupported_capability");
		expect(result.errorMessage).toContain("field tools[0].type");
		expect(result.errorMessage).toContain("req_named_fixture");
		expect(JSON.stringify(result)).not.toContain("fixture-access-a");
		expect(transport).toHaveBeenCalledTimes(2);
		// The generic paid provider with no observer retains its existing SDK error path.
		const { openaiProvider } = await import("@gsd/pi-ai/providers/openai");
		const { normalizeContext } = await import("@gsd/pi-ai");
		const provider = openaiProvider();
		const generic = provider.getModels().find((model) => model.id === "gpt-5.4" && model.api === "openai-responses")!;
		const genericFetch = vi.fn<typeof fetch>(async () => new Response(`event: error\ndata: ${JSON.stringify({ ...body, message: "generic fixture provider error" })}\n\n`, {
			headers: { "content-type": "text/event-stream", "x-request-id": "req_named_fixture" },
		}));
		const genericResult = await provider.streamSimple(generic, normalizeContext(promptContext), {
			apiKey: "sk-fixture-only", fetch: genericFetch, signal, maxRetries: 0,
		}).result();
		expect(genericResult.stopReason).toBe("error");
		expect(genericResult.errorMessage).toBe("generic fixture provider error");
		expect(genericFetch).toHaveBeenCalledTimes(1);
	});

	it("stops an incomplete streamed tool call without executing a tool or requesting another inference", async () => {
		const { a, catalog } = await selectedCatalog();
		const execute = vi.fn(async () => ({ content: [{ type: "text" as const, text: "fixture" }], details: undefined }));
		const session = await createExplicitChatGPTAgentSession({ accounts, accountId: a.id, modelSlug: "gpt-5.4", signal, catalog,
			tools: [{ name: "echo_fixture", label: "Echo", description: "synthetic only", parameters: Type.Object({ value: Type.String() }), execute }] });
		const item = { type: "function_call", id: "fc_fixture", call_id: "call_fixture", name: "echo_fixture", arguments: "", status: "in_progress" };
		const events = [{ type: "response.output_item.added", output_index: 0, item },
			{ type: "response.function_call_arguments.delta", output_index: 0, delta: '{"value":"te' },
			{ type: "response.incomplete", response: { status: "incomplete", incomplete_details: { reason: "max_output_tokens" } } }];
		transport.mockResolvedValueOnce(new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n", {
			headers: { "content-type": "text/event-stream" },
		}));
		transport.mockResolvedValueOnce(successfulResponse());
		try {
			await session.prompt("fixture");
			expect(execute).not.toHaveBeenCalled();
			expect(transport).toHaveBeenCalledTimes(2);
			expect(session.snapshot().messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "error", siwcDiagnostic: { terminal: "response.incomplete", incompleteReason: "max_output_tokens" } });
		} finally { session.close(); }
	});

	it("renders only safe HTTP admission diagnostics in the actual preview console", async () => {
		const a = await accounts.connect(interaction, options);
		await accounts.select(a.id);
		transport.mockResolvedValueOnce(inferenceCatalog());
		transport.mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: "subscription_sharing_usage_limit_exceeded", message: "fixture-access-a is private", param: null } }), {
			status: 429, headers: { "x-request-id": "req_audit_fixture" },
		}));
		const messages: string[] = [];
		const code = await runPrivateSiwcPreview(["siwc-preview"], { enabled: true, localInteractiveDesktop: true }, {
			signal, io: { question: async () => "fixture prompt", write: (message) => messages.push(message) },
			selectSession: (runSignal) => createExplicitChatGPTAgentSession({ accounts, accountId: a.id, modelSlug: "gpt-5.4", signal: runSignal }),
		});
		expect(code).toBe(1);
		const rendered = messages.join("");
		expect(rendered).toContain("req_audit_fixture");
		expect(rendered).toContain("https://chatgpt.com/settings/usage");
		expect(rendered).not.toContain("fixture-access-a");
	});

	it("strips terminal control sequences from preview output while preserving visible lines and tabs", async () => {
		const a = await accounts.connect(interaction, options);
		await accounts.select(a.id);
		transport.mockResolvedValueOnce(inferenceCatalog());
		const text = "Hello\x1b[31mworld\x1b[0m\nline\tok\u0007";
		const item = { type: "message", id: "fixture-msg", role: "assistant", status: "completed", content: [{ type: "output_text", text }] };
		const events = [{ type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } },
			{ type: "response.output_item.done", output_index: 0, item }, { type: "response.completed", response: { status: "completed" } }];
		transport.mockResolvedValueOnce(new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n", {
			headers: { "content-type": "text/event-stream" },
		}));
		const messages: string[] = [];
		const question = vi.fn(async () => "/exit").mockResolvedValueOnce("fixture prompt");
		const code = await runPrivateSiwcPreview(["siwc-preview"], { enabled: true, localInteractiveDesktop: true }, {
			signal, io: { question, write: (message) => messages.push(message) },
			selectSession: (runSignal) => createExplicitChatGPTAgentSession({ accounts, accountId: a.id, modelSlug: "gpt-5.4", signal: runSignal }),
		});
		expect(code).toBe(0);
		const rendered = messages.join("");
		expect(rendered).toContain("Helloworld\nline\tok");
		expect(rendered).not.toMatch(/[\x00-\x08\x0e-\x1f\x7f-\x9f]/);
	});

	it("streams actual Responses with selected account only, explicit model and restricted direct request", async () => {
		const { catalog } = await selectedCatalog();
		vi.stubEnv("OPENAI_ORG_ID", "unrelated-org");
		vi.stubEnv("OPENAI_PROJECT_ID", "unrelated-project");
		transport.mockResolvedValueOnce(successfulResponse());
		const response = await accounts.streamSelected(catalog, "gpt-5.4", promptContext, signal);
		const result = await response.result();
		expect(result.stopReason).toBe("stop");
		expect(result.content).toEqual(expect.arrayContaining([expect.objectContaining({ type: "text", text: "Hello" })]));
		expect(result.model).toBe("gpt-5.4");
		expect(result.usage.totalTokens).toBe(8);
		expect(result.usage.cost.total).toBe(0);
		expect(transport).toHaveBeenCalledTimes(2);
		const [url, init] = transport.mock.calls[1];
		expect(url).toBe("https://api.openai.com/v1/responses");
		expect(init).toMatchObject({ method: "POST", redirect: "error", cache: "no-store",
			headers: { Authorization: "Bearer fixture-access-a", "Content-Type": "application/json", Accept: "text/event-stream" } });
		expect(JSON.parse(String(init?.body))).toMatchObject({ model: "gpt-5.4", store: false, stream: true });
		expect(init?.body).toContain("fixture prompt");
		for (const field of ["previous_response_id", "max_output_tokens", "temperature", "service_tier", "prompt_cache_options"]) {
			expect(JSON.parse(String(init?.body))).not.toHaveProperty(field);
		}
	});

	it("rejects forged, unlisted, hidden and unknown-capability models, also catalog from another instance", async () => {
		const { catalog } = await selectedCatalog();
		const forged = { ...catalog, models: [...catalog.models, { slug: "gpt-5.5", displayName: "Forged" }] };
		await expect(accounts.streamSelected(forged, "gpt-5.5", promptContext, signal)).rejects.toThrow("not in this");
		await expect(accounts.streamSelected(catalog, "gpt-5.5", promptContext, signal)).rejects.toThrow("not in this");
		await expect(accounts.streamSelected(catalog, "unknown-model", promptContext, signal)).rejects.toThrow("capabilities");
		const other = new ChatGPTAccounts(new AtomicChatGPTStorage(path), oauth, transport, undefined, undefined, undefined, () => DEVICE);
		await expect(other.streamSelected(catalog, "gpt-5.4", promptContext, signal)).rejects.toThrow("not in this");
		expect(transport).toHaveBeenCalledTimes(1);
	});

	it("invalidates old catalog on a failed refresh, never dispatches using stale entitlement", async () => {
		const { catalog } = await selectedCatalog();
		transport.mockResolvedValueOnce(new Response(null, { status: 401 }));
		await expect(accounts.catalog(signal)).rejects.toThrow("unavailable");
		await expect(accounts.streamSelected(catalog, "gpt-5.4", promptContext, signal)).rejects.toThrow("not in this");
		expect(transport).toHaveBeenCalledTimes(2);
	});

	it("requires fresh catalog when token rotates after catalog issuance", async () => {
		const { catalog } = await selectedCatalog();
		const raw = JSON.parse(readFileSync(path, "utf8"));
		raw.accounts[0].credential.expires = 0;
		writeFileSync(path, JSON.stringify(raw));
		await expect(accounts.streamSelected(catalog, "gpt-5.4", promptContext, signal)).rejects.toThrow("token changed");
		expect(transport).toHaveBeenCalledTimes(1);
		transport.mockResolvedValueOnce(inferenceCatalog());
		const fresh = await accounts.catalog(signal);
		transport.mockResolvedValueOnce(successfulResponse());
		expect((await (await accounts.streamSelected(fresh, "gpt-5.4", promptContext, signal)).result()).stopReason).toBe("stop");
		expect(new Headers(transport.mock.calls[2][1]?.headers).get("authorization")).toBe("Bearer rotated");
	});

	it("fails closed on stale catalog after account switch, and rejects API-key shaped token", async () => {
		const { catalog } = await selectedCatalog();
		vi.mocked(oauth.login).mockResolvedValueOnce({ ...credential("b"), access: "sk-fixture-paid" });
		const b = await accounts.connect(interaction, options);
		await accounts.select(b.id);
		await expect(accounts.streamSelected(catalog, "gpt-5.4", promptContext, signal)).rejects.toThrow("selection changed");
		await expect(accounts.catalog(signal)).rejects.toThrow("Invalid ChatGPT subscription auth");
		expect(transport).toHaveBeenCalledTimes(1);
	});

	it("rejects API failure once, sanitizes failure and does not retry or fall back", async () => {
		const { catalog } = await selectedCatalog();
		transport.mockResolvedValueOnce(new Response(JSON.stringify({ error: {
			message: "fixture-access-a echoed", code: "subscription_sharing_usage_limit_exceeded", param: null,
		} }), { status: 429, headers: { "x-request-id": "req_fixture" } }));
		const result = await (await accounts.streamSelected(catalog, "gpt-5.4", promptContext, signal)).result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("no alternate provider");
		expect(result.errorMessage).toContain("HTTP 429");
		expect(result.errorMessage).toContain("req_fixture");
		expect(result.errorMessage).toContain("subscription_sharing_usage_limit_exceeded");
		expect(result.errorMessage).toContain("https://chatgpt.com/settings/usage");
		expect(JSON.stringify(result)).not.toContain("fixture-access-a");
		await expect(accounts.streamSelected(catalog, "gpt-5.4", promptContext, signal)).rejects.toThrow("not in this");
		expect(transport).toHaveBeenCalledTimes(2);
	});

	it("cancels further in-flight streaming after another process selects another account", async () => {
		const a = await accounts.connect(interaction, options);
		vi.mocked(oauth.login).mockResolvedValueOnce(credential("b"));
		const b = await accounts.connect(interaction, options);
		await accounts.select(a.id);
		transport.mockResolvedValueOnce(inferenceCatalog());
		const catalog = await accounts.catalog(signal);
		const entered = deferred<void>();
		const abortSeen = deferred<void>();
		transport.mockImplementationOnce(async (_url, init) => {
			entered.resolve();
			return new Promise<Response>((_resolve, reject) => {
				init!.signal!.addEventListener("abort", () => { abortSeen.resolve(); reject(new Error("aborted")); }, { once: true });
			});
		});
		const stream = await accounts.streamSelected(catalog, "gpt-5.4", promptContext, signal);
		await entered.promise;
		const other = new ChatGPTAccounts(new AtomicChatGPTStorage(path), oauth, transport, undefined, undefined, undefined, () => DEVICE);
		await other.select(b.id);
		await abortSeen.promise;
		expect((await stream.result()).stopReason).toBe("aborted");
		expect(transport).toHaveBeenCalledTimes(2);
	});

	it("prevents dispatch when async auth resolved prior to selection change", async () => {
		const { catalog } = await selectedCatalog();
		const entered = deferred<void>(); const gate = deferred<{ apiKey: string }>();
		vi.mocked(oauth.toAuth).mockImplementationOnce(async () => { entered.resolve(); return gate.promise; });
		const pending = accounts.streamSelected(catalog, "gpt-5.4", promptContext, signal);
		await entered.promise;
		await accounts.select(null);
		gate.resolve({ apiKey: "fixture-access-a" });
		await expect(pending).rejects.toThrow("selection changed");
		expect(transport).toHaveBeenCalledTimes(1);
	});

	const DISCOVERY = "https://auth.openai.com/.well-known/openid-configuration";
	const REVOKE = "https://auth.openai.com/api/accounts/oauth/revoke";
	const discovered = () => new Response(JSON.stringify({ issuer: "https://auth.openai.com", revocation_endpoint: REVOKE }));
	const returning = { signal, openProtectedBrowser: async () => { throw new Error("unexpected browser"); } };

	it("atomically clears selected secrets before remote revoke, preserves other account and issued mapping", async () => {
		const a = await accounts.connect(interaction, options);
		vi.mocked(oauth.login).mockResolvedValueOnce(credential("b"));
		const b = await accounts.connect(interaction, options);
		await accounts.select(a.id);
		transport.mockImplementationOnce(async (url, init) => {
			expect(url).toBe(DISCOVERY);
			expect(init?.redirect).toBe("error");
			const raw = JSON.parse(readFileSync(path, "utf8"));
			expect(raw.active).toBeNull();
			expect(raw.accounts[0].credential).toBeUndefined();
			expect(raw.accounts[0].registration.clientId).toBe("fixture-client");
			expect(raw.accounts[1].credential.access).toBe("fixture-access-b");
			expect(JSON.stringify(raw.accounts[0])).not.toContain("fixture-refresh-a");
			return discovered();
		});
		transport.mockImplementationOnce(async (url, init) => {
			expect(url).toBe(REVOKE);
			expect(init?.method).toBe("POST");
			expect(init?.redirect).toBe("error");
			expect(new URLSearchParams(String(init?.body))).toEqual(new URLSearchParams({
				token: "fixture-refresh-a", token_type_hint: "refresh_token", client_id: "fixture-client",
			}));
			return new Response(null, { status: 200 });
		});
		expect(await accounts.signOut(a.id, signal)).toEqual({ remoteRevocationConfirmed: true });
		expect(await accounts.snapshot()).toEqual({ active: null, accounts: [{ ...a, connected: false, revocation: "confirmed" }, b] });
		await expect(accounts.select(a.id)).rejects.toThrow("not connected");
		await accounts.select(b.id);
		expect((await accounts.snapshot()).active).toBe(b.id);
		expect(transport).toHaveBeenCalledTimes(2);
	});

	it("rejects untrusted revocation metadata, erases local tokens with unconfirmed status", async () => {
		const a = await accounts.connect(interaction, options);
		await accounts.select(a.id);
		transport.mockResolvedValueOnce(new Response(JSON.stringify({
			issuer: "https://auth.openai.com", revocation_endpoint: "https://attacker.invalid/revoke",
		})));
		expect(await accounts.signOut(a.id, signal)).toEqual({ remoteRevocationConfirmed: false });
		expect((await accounts.snapshot()).accounts[0]).toMatchObject({ connected: false, revocation: "unconfirmed" });
		expect(transport).toHaveBeenCalledTimes(1);
	});

	it("bounded revocation retries temporary failures, never restores secrets", async () => {
		const a = await accounts.connect(interaction, options);
		transport.mockResolvedValueOnce(discovered());
		transport.mockResolvedValueOnce(new Response(null, { status: 503 }));
		transport.mockRejectedValueOnce(new Error("network fixture"));
		transport.mockResolvedValueOnce(new Response(null, { status: 200 }));
		expect(await accounts.signOut(a.id, signal)).toEqual({ remoteRevocationConfirmed: true });
		expect(transport).toHaveBeenCalledTimes(4);
		expect(JSON.stringify(await accounts.snapshot())).not.toContain("fixture-refresh");
	});

	it("reconnect reuses issued registration; retained hint only while connected, no hint after signout", async () => {
		const a = await accounts.connect(interaction, options);
		const reauthorize = vi.fn<import("@gsd/pi-ai").ChatGPTReauthorize>(async () => credential("a"));
		const host = new ChatGPTAccounts(new AtomicChatGPTStorage(path), oauth, transport, reauthorize, undefined, undefined, () => DEVICE);
		expect(await host.reconnect(a.id, returning, options)).toMatchObject({ connected: true, id: a.id });
		expect(reauthorize).toHaveBeenCalledWith(expect.objectContaining({
			clientId: "fixture-client", subject: "a", hostId: `urn:uuid:${DEVICE}`, idTokenHint: "fixture-verified-id",
		}), returning);
		transport.mockResolvedValueOnce(discovered());
		transport.mockResolvedValueOnce(new Response(null, { status: 200 }));
		await host.signOut(a.id, signal);
		await host.reconnect(a.id, returning, options);
		expect(reauthorize.mock.calls[1][0]).not.toHaveProperty("idTokenHint");
		expect(await host.snapshot()).toMatchObject({ active: null, accounts: [expect.objectContaining({ id: a.id, connected: true })] });
	});

	it("rejects different returning identity and late completion after selection change", async () => {
		const a = await accounts.connect(interaction, options);
		const reauthorize = vi.fn<import("@gsd/pi-ai").ChatGPTReauthorize>(async () => credential("b"));
		const host = new ChatGPTAccounts(new AtomicChatGPTStorage(path), oauth, transport, reauthorize, undefined, undefined, () => DEVICE);
		await expect(host.reconnect(a.id, returning, options)).rejects.toThrow("identity mismatch");
		const entered = deferred<void>(); const gate = deferred<OAuthCredential>();
		reauthorize.mockImplementationOnce(async () => { entered.resolve(); return gate.promise; });
		const pending = host.reconnect(a.id, returning, options);
		await entered.promise;
		await accounts.select(a.id);
		gate.resolve(credential("a"));
		await expect(pending).rejects.toThrow("selection changed");
		expect((await host.snapshot()).accounts).toEqual([a]);
	});

	it("atomic storage uses protected file replacement and never rewrites incomplete callback", async () => {
		const a = await accounts.connect(interaction, options);
		const before = readFileSync(path, "utf8");
		const storage = new AtomicChatGPTStorage(path);
		await expect(storage.withLockAsync(async () => { throw new Error("fixture mutation failed"); })).rejects.toThrow("fixture mutation failed");
		expect(readFileSync(path, "utf8")).toBe(before);
		await accounts.select(a.id);
		expect(JSON.parse(readFileSync(path, "utf8")).active).toBe(a.id);
		expect(readdirSync(directory).filter((entry) => entry.endsWith(".tmp"))).toEqual([]);
		if (process.platform !== "win32") {
			expect(statSync(path).mode & 0o777).toBe(0o600);
			chmodSync(path, 0o644);
			await expect(accounts.snapshot()).rejects.toThrow("permissions");
			chmodSync(path, 0o600);
			const other = join(directory, "symlink.json");
			symlinkSync(path, other);
			const viaLink = new ChatGPTAccounts(new AtomicChatGPTStorage(other), oauth, transport, undefined, undefined, undefined, () => DEVICE);
			await expect(viaLink.snapshot()).rejects.toThrow("permissions");
		}
	});

	it("rejects oversize account reads and writes without replacing the existing record", async () => {
		const storage = new AtomicChatGPTStorage(path);
		const original = "{}";
		await storage.withLockAsync(async () => ({ result: undefined, next: original }));
		const oversized = "x".repeat(4 * 1024 * 1024 + 1);
		await expect(storage.withLockAsync(async () => ({ result: undefined, next: oversized }))).rejects.toThrow("size limit");
		expect(readFileSync(path, "utf8")).toBe(original);
		writeFileSync(path, oversized, { mode: 0o600 });
		const operation = vi.fn(async () => ({ result: undefined }));
		await expect(storage.withLockAsync(operation)).rejects.toThrow("size limit");
		expect(operation).not.toHaveBeenCalled();
	});

	it.skipIf(process.platform === "win32")("rejects an unsafe directory or symlinked lock anchor before running any operation", async () => {
		const external = join(directory, "sentinel");
		writeFileSync(external, "unchanged", { mode: 0o600 });
		const anchor = path + ".anchor";
		symlinkSync(external, anchor);
		const storage = new AtomicChatGPTStorage(path);
		const operation = vi.fn(async () => ({ result: undefined }));
		await expect(storage.withLockAsync(operation)).rejects.toThrow("permissions");
		expect(operation).not.toHaveBeenCalled();
		expect(readFileSync(external, "utf8")).toBe("unchanged");
		rmSync(anchor);
		chmodSync(directory, 0o777);
		try {
			await expect(storage.withLockAsync(operation)).rejects.toThrow("permissions");
			expect(operation).not.toHaveBeenCalled();
			expect(readdirSync(directory)).not.toContain("chatgpt-accounts.json.anchor");
		} finally { chmodSync(directory, 0o700); }
	});

	it.skipIf(process.platform === "win32")("rejects a symlink swapped in after lstat but before descriptor open", () => {
		class InspectableStorage extends AtomicChatGPTStorage { read() { return this.readCurrent(); } }
		const storage = new InspectableStorage(path);
		const external = join(directory, "replacement");
		writeFileSync(path, "original", { mode: 0o600 });
		writeFileSync(external, "unrelated fixture", { mode: 0o600 });
		const original = fs.lstatSync;
		let swapped = false;
		const spy = vi.spyOn(fs, "lstatSync").mockImplementation(((name: Parameters<typeof original>[0], opts?: unknown) => {
			const stat = original(name, opts as never);
			if (name === path && !swapped) {
				swapped = true;
				rmSync(path); symlinkSync(external, path);
			}
			return stat;
		}) as typeof original);
		syncBuiltinESMExports();
		try {
			expect(() => storage.read()).toThrow("permissions");
			expect(swapped).toBe(true);
		} finally { spy.mockRestore(); syncBuiltinESMExports(); }
	});

	it.skipIf(process.platform === "win32")("rejects account pathname replaced by a symlink during another lock holder", async () => {
		const storage = new AtomicChatGPTStorage(path);
		await storage.withLockAsync(async () => ({ result: undefined, next: "{}" }));
		const external = join(directory, "replacement");
		writeFileSync(external, "unrelated fixture", { mode: 0o600 });
		const entered = deferred<void>(); const release = deferred<void>();
		const first = storage.withLockAsync(async () => { entered.resolve(); await release.promise; return { result: undefined }; });
		await entered.promise;
		const operation = vi.fn(async () => ({ result: undefined }));
		const second = new AtomicChatGPTStorage(path).withLockAsync(operation);
		try {
			rmSync(path); symlinkSync(external, path);
		} finally { release.resolve(); await first; }
		await expect(second).rejects.toThrow("permissions");
		expect(operation).not.toHaveBeenCalled();
		expect(readFileSync(external, "utf8")).toBe("unrelated fixture");
	});

	function toolCallResponse() {
		const item = { type: "function_call", id: "fixture-tool-id", call_id: "fixture-tool-call", name: "echo_fixture",
			arguments: JSON.stringify({ value: "test" }), status: "completed" };
		const events = [
			{ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "", status: "in_progress" } },
			{ type: "response.function_call_arguments.delta", output_index: 0, delta: item.arguments },
			{ type: "response.output_item.done", output_index: 0, item },
			{ type: "response.completed", response: { status: "completed", usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8, input_tokens_details: { cached_tokens: 0 } } } },
		];
		return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("") + "data: [DONE]\n\n",
			{ headers: { "content-type": "text/event-stream" } });
	}

	it("runs real Pi agent loop with selected account/model and tool exchange, never uses default routing", async () => {
		const a = await accounts.connect(interaction, options);
		await accounts.select(a.id);
		const fallback = vi.fn(() => { throw new Error("generic default forbidden"); });
		setDefaultStreamFn(fallback);
		transport.mockResolvedValueOnce(inferenceCatalog());
		const execute = vi.fn(async () => ({ content: [{ type: "text" as const, text: "fixture tool output" }], details: undefined }));
		const session = await createExplicitChatGPTAgentSession({
			accounts, accountId: a.id, modelSlug: "gpt-5.4", signal,
			tools: [{ name: "echo_fixture", label: "Echo", description: "Synthetic only", parameters: Type.Object({ value: Type.String() }), execute }],
		});
		transport.mockResolvedValueOnce(toolCallResponse());
		transport.mockResolvedValueOnce(successfulResponse());
		try {
			await session.prompt("Run the synthetic tool");
			expect(execute).toHaveBeenCalledTimes(1);
			expect(session.snapshot().messages).toEqual(expect.arrayContaining([
				expect.objectContaining({ role: "toolResult", content: [expect.objectContaining({ text: "fixture tool output" })] }),
				expect.objectContaining({ role: "assistant", stopReason: "stop", content: expect.arrayContaining([expect.objectContaining({ text: "Hello" })]) }),
			]));
			expect(transport).toHaveBeenCalledTimes(3);
			for (const [url, init] of transport.mock.calls.slice(1)) {
				expect(url).toBe("https://api.openai.com/v1/responses");
				expect(new Headers(init?.headers).get("authorization")).toBe("Bearer fixture-access-a");
			}
			expect(transport.mock.calls[2][1]?.body).toContain("fixture tool output");
			expect(fallback).not.toHaveBeenCalled();
		} finally { session.close(); }
	});

	it("explicit session rejects no selection, wrong model, switched account and no generic fallback", async () => {
		const a = await accounts.connect(interaction, options);
		await expect(createExplicitChatGPTAgentSession({ accounts, accountId: a.id, modelSlug: "gpt-5.4", signal })).rejects.toThrow("Select");
		expect(transport).not.toHaveBeenCalled();
		await accounts.select(a.id);
		transport.mockResolvedValueOnce(inferenceCatalog());
		await expect(createExplicitChatGPTAgentSession({ accounts, accountId: a.id, modelSlug: "gpt-5.5", signal })).rejects.toThrow("not in this");
		transport.mockResolvedValueOnce(inferenceCatalog());
		const session = await createExplicitChatGPTAgentSession({ accounts, accountId: a.id, modelSlug: "gpt-5.4", signal });
		await accounts.select(null);
		try { await expect(session.prompt("must not dispatch")).rejects.toThrow("selection changed"); }
		finally { session.close(); }
		expect(transport).toHaveBeenCalledTimes(2);
	});

	it("protected Mac browser launcher keeps hint out of argv and diagnostics via stdin only", async () => {
		const child = new EventEmitter() as ChildProcess;
		const chunks: string[] = [];
		child.stdin = new Writable({ write(chunk, _encoding, done) { chunks.push(String(chunk)); done(); } }) as ChildProcess["stdin"];
		child.stdin!.on("finish", () => child.emit("exit", 0));
		child.kill = vi.fn(() => true);
		const launch = vi.fn(() => child);
		const handoff = createProtectedChatGPTBrowserHandoff("darwin", launch);
		const url = new URL("https://auth.openai.com/api/accounts/authorize?id_token_hint=synthetic-secret");
		await handoff(url, signal);
		expect(launch).toHaveBeenCalledWith("/usr/bin/osascript", ["-"], { stdio: ["pipe", "ignore", "ignore"], shell: false, cwd: "/" });
		expect(JSON.stringify(launch.mock.calls)).not.toContain("synthetic-secret");
		expect(chunks.join("")).toContain("id_token_hint=synthetic-secret");
		await expect(handoff(new URL("https://attacker.invalid/authorize?id_token_hint=synthetic-secret"), signal)).rejects.toThrow("destination");
		await expect(createProtectedChatGPTBrowserHandoff("linux", launch)(url, signal)).rejects.toThrow("unavailable");
		expect(launch).toHaveBeenCalledTimes(1);
	});

	const disabledRegistration = { issuer: "https://auth.openai.com", subject: "a", clientId: "fixture-client",
		hostId: `urn:uuid:${DEVICE}`, email: "same@example.invalid" };

	it("persists identity-only account without tokens, blocks selection/catalog until explicit verified plan consent", async () => {
		const register = vi.fn<import("@gsd/pi-ai").ChatGPTRegisterPlan>(async () => ({ status: "plan_disabled", registration: disabledRegistration }));
		const reauthorize = vi.fn<import("@gsd/pi-ai").ChatGPTReauthorizePlan>(async () => ({ status: "connected", credential: credential("a") }));
		const host = new ChatGPTAccounts(new AtomicChatGPTStorage(path), oauth, transport, undefined, register, reauthorize, () => DEVICE);
		const identity = await host.connect(interaction, options);
		expect(identity).toMatchObject({ connected: false, planUsage: "disabled" });
		expect(JSON.stringify(readFileSync(path, "utf8"))).not.toContain("fixture-refresh");
		expect(await host.snapshot()).toEqual({ active: null, accounts: [identity] });
		await expect(host.select(identity.id)).rejects.toThrow("not connected");
		await expect(host.catalog(signal)).rejects.toThrow("No ChatGPT subscription");
		expect(transport).not.toHaveBeenCalled();
		const enabled = await host.enablePlanUsage(identity.id, returning, options);
		expect(enabled).toMatchObject({ connected: true, id: identity.id });
		expect(reauthorize.mock.calls[0][0]).not.toHaveProperty("idTokenHint");
		expect(reauthorize.mock.calls[0][2]).toBe(true);
		expect((await host.snapshot()).active).toBeNull();
		await expect(host.enablePlanUsage(identity.id, returning, options)).rejects.toThrow("not awaiting");
		await host.select(identity.id);
		transport.mockResolvedValueOnce(inferenceCatalog());
		expect((await host.catalog(signal)).accountId).toBe(identity.id);
	});

	it("clears active credential when ordinary reauthorization returns verified identity without direct grant", async () => {
		const reauthorize = vi.fn<import("@gsd/pi-ai").ChatGPTReauthorizePlan>(async () => ({ status: "plan_disabled", registration: disabledRegistration }));
		const host = new ChatGPTAccounts(new AtomicChatGPTStorage(path), oauth, transport, undefined, undefined, reauthorize, () => DEVICE);
		const connected = await host.connect(interaction, options);
		await host.select(connected.id);
		expect(await host.reconnect(connected.id, returning, options)).toMatchObject({ connected: false, planUsage: "disabled" });
		expect(reauthorize.mock.calls[0][2]).toBe(false);
		expect((await host.snapshot()).active).toBeNull();
		expect(readFileSync(path, "utf8")).not.toContain("fixture-access");
		await expect(host.catalog(signal)).rejects.toThrow("No ChatGPT subscription");
	});

	it("private local UI selects account and model with explicit confirmation; cancel and remote do not dispatch", async () => {
		const a = await accounts.connect(interaction, options);
		const ui = { select: vi.fn(async (_title: string, choices: string[]) => choices[0]), confirm: vi.fn(async () => true), notify: vi.fn() };
		await expect(selectExplicitChatGPTSession({ ui, accounts, signal, isLocalInteractiveDesktop: false })).rejects.toThrow("local-interactive");
		ui.confirm.mockResolvedValueOnce(false);
		expect(await selectExplicitChatGPTSession({ ui, accounts, signal, isLocalInteractiveDesktop: true })).toBeUndefined();
		expect(transport).not.toHaveBeenCalled();
		expect((await accounts.snapshot()).active).toBeNull();
		transport.mockResolvedValueOnce(inferenceCatalog());
		const session = await selectExplicitChatGPTSession({ ui, accounts, signal, isLocalInteractiveDesktop: true });
		expect(session?.accountId).toBe(a.id);
		expect(session?.modelSlug).toBe("gpt-5.4");
		// Choosing a session fetches catalog only, and never opens inference.
		expect(transport).toHaveBeenCalledTimes(1);
		session?.close();
	});

	it("private UI refuses disabled account and requires user consent action without auto-selecting", async () => {
		const register = vi.fn<import("@gsd/pi-ai").ChatGPTRegisterPlan>(async () => ({ status: "plan_disabled", registration: disabledRegistration }));
		const reauthorize = vi.fn<import("@gsd/pi-ai").ChatGPTReauthorizePlan>(async () => ({ status: "connected", credential: credential("a") }));
		const host = new ChatGPTAccounts(new AtomicChatGPTStorage(path), oauth, transport, undefined, register, reauthorize, () => DEVICE);
		const a = await host.connect(interaction, options);
		const ui = { select: vi.fn(async (_title: string, choices: string[]) => choices[0]), confirm: vi.fn(async () => false), notify: vi.fn() };
		expect(await selectExplicitChatGPTSession({ ui, accounts: host, signal, isLocalInteractiveDesktop: true })).toBeUndefined();
		expect(ui.notify).toHaveBeenCalledWith(expect.stringContaining("disabled"), "warning");
		expect(reauthorize).not.toHaveBeenCalled();
		await enableExplicitChatGPTPlanUsage({ ui, accounts: host, accountId: a.id, signal, isLocalInteractiveDesktop: true, loginOptions: options, openProtectedBrowser: returning.openProtectedBrowser });
		expect(reauthorize).not.toHaveBeenCalled();
		ui.confirm.mockResolvedValueOnce(true);
		await enableExplicitChatGPTPlanUsage({ ui, accounts: host, accountId: a.id, signal, isLocalInteractiveDesktop: true, loginOptions: options, openProtectedBrowser: returning.openProtectedBrowser });
		expect(reauthorize.mock.calls[0][2]).toBe(true);
		expect((await host.snapshot()).active).toBeNull();
		expect(transport).not.toHaveBeenCalled();
	});

	it("top-level disabled route reserves command and never loads selected session or generic provider", async () => {
		const selectSession = vi.fn(async () => { throw new Error("forbidden session"); });
		const question = vi.fn(async () => { throw new Error("forbidden question"); });
		const write = vi.fn();
		const io = { question, write };
		expect(isPrivateSiwcInvocation(["siwc-preview"])).toBe(true);
		expect(await runPrivateSiwcPreview(["ordinary"], { enabled: false, localInteractiveDesktop: false }, { io, selectSession, signal })).toBeUndefined();
		expect(await runPrivateSiwcPreview(["siwc-preview"], { enabled: false, localInteractiveDesktop: true }, { io, selectSession, signal })).toBe(2);
		expect(await runPrivateSiwcPreview(["siwc-preview", "--continue"], { enabled: true, localInteractiveDesktop: true }, { io, selectSession, signal })).toBe(2);
		expect(await runPrivateSiwcPreview(["siwc-preview"], { enabled: true, localInteractiveDesktop: false }, { io, selectSession, signal })).toBe(2);
		expect(selectSession).not.toHaveBeenCalled();
		expect(question).not.toHaveBeenCalled();
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		try {
			vi.stubEnv("GSD_PRIVATE_SIWC_PREVIEW", "1");
			expect(await runPrivateSiwcCli(["siwc-preview"])).toBe(2);
			expect(stderr).toHaveBeenCalledWith(expect.stringContaining("disabled"));
		} finally { stderr.mockRestore(); }
	});

	it("injected preview route owns real account/model Agent session, blocks compaction and closes on exit", async () => {
		const a = await accounts.connect(interaction, options);
		const ui = { select: vi.fn(async (_title: string, choices: string[]) => choices[0]), confirm: vi.fn(async () => true), notify: vi.fn() };
		const prompts = ["/compact", "synthetic prompt", "/exit"];
		const write = vi.fn();
		const io = { question: vi.fn(async () => prompts.shift()), write };
		transport.mockResolvedValueOnce(inferenceCatalog());
		transport.mockResolvedValueOnce(successfulResponse());
		let ownedSession: Awaited<ReturnType<typeof selectExplicitChatGPTSession>>;
		const code = await runPrivateSiwcPreview(["siwc-preview"], { enabled: true, localInteractiveDesktop: true }, {
			signal, io,
			selectSession: async (runSignal) => {
				ownedSession = await selectExplicitChatGPTSession({ accounts, ui, signal: runSignal, isLocalInteractiveDesktop: true, maxContextBytes: 64 * 1024 });
				return ownedSession;
			},
		});
		expect(code).toBe(0);
		expect((await accounts.snapshot()).active).toBe(a.id);
		expect(transport).toHaveBeenCalledTimes(2);
		expect(transport.mock.calls[1][1]?.body).toContain("synthetic prompt");
		expect(JSON.stringify(write.mock.calls)).toContain("command is not supported");
		expect(JSON.stringify(write.mock.calls)).toContain("Hello");
		await expect(ownedSession!.prompt("post-close")).rejects.toThrow();
	});

	it("preview context limit closes before dispatch and does not compact or fall back", async () => {
		const a = await accounts.connect(interaction, options);
		await accounts.select(a.id);
		transport.mockResolvedValueOnce(inferenceCatalog());
		const write = vi.fn();
		const code = await runPrivateSiwcPreview(["siwc-preview"], { enabled: true, localInteractiveDesktop: true }, {
			signal, io: { question: async () => "x".repeat(65 * 1024), write },
			selectSession: (runSignal) => createExplicitChatGPTAgentSession({ accounts, accountId: a.id, modelSlug: "gpt-5.4", signal: runSignal }),
		});
		expect(code).toBe(2);
		expect(transport).toHaveBeenCalledTimes(1);
		expect(JSON.stringify(write.mock.calls)).toContain("context limit reached");
	});

	it("preview incomplete turn closes with failure instead of retrying another provider", async () => {
		const a = await accounts.connect(interaction, options);
		await accounts.select(a.id);
		transport.mockResolvedValueOnce(inferenceCatalog());
		transport.mockResolvedValueOnce(new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } }));
		const write = vi.fn();
		const code = await runPrivateSiwcPreview(["siwc-preview"], { enabled: true, localInteractiveDesktop: true }, {
			signal, io: { question: async () => "synthetic incomplete", write },
			selectSession: (runSignal) => createExplicitChatGPTAgentSession({ accounts, accountId: a.id, modelSlug: "gpt-5.4", signal: runSignal }),
		});
		expect(code).toBe(1);
		expect(transport).toHaveBeenCalledTimes(2);
		expect(JSON.stringify(write.mock.calls)).toContain("without fallback");
	});

	it("dedicated Agent enforces provider-context preview cap independently of console", async () => {
		const a = await accounts.connect(interaction, options);
		await accounts.select(a.id);
		transport.mockResolvedValueOnce(inferenceCatalog());
		const session = await createExplicitChatGPTAgentSession({ accounts, accountId: a.id, modelSlug: "gpt-5.4", signal, maxContextBytes: 1 });
		try {
			await session.prompt("must fail closed");
			expect(session.snapshot().errorMessage).toContain("context limit reached");
			expect(transport).toHaveBeenCalledTimes(1);
		} finally { session.close(); }
	});

	it("supports isolated test backend with account labels not token disclosure", async () => {
		const isolated = new ChatGPTAccounts(new InMemoryAuthStorageBackend(), oauth, transport, undefined, undefined, undefined, () => DEVICE);
		const account = await isolated.connect(interaction, options);
		expect(Object.keys(account).sort()).toEqual(["connected", "id", "label"]);
		expect(JSON.stringify(await isolated.snapshot())).not.toContain("fixture-access");
	});
});
