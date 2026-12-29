import { spawnSync } from "node:child_process";
import http, { request, type Server } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { generateKeyPair, exportJWK, SignJWT, type JWK, type JWTPayload } from "jose";
import { openaiChatGPTOAuth } from "../src/auth/oauth/openai-chatgpt.js";
import { ChatGPTTerminalRefreshError, type OAuthCredential, type ProviderAuthInteraction } from "../src/auth/types.js";
import { InMemoryCredentialStore } from "../src/auth/credential-store.js";
import { createModels } from "../src/models.js";
import { openaiProvider } from "../src/providers/openai.js";

const ISSUER = "https://auth.openai.com";
const JWKS_URL = "https://auth.openai.com/.well-known/jwks.json";
const TOKEN_URL = "https://auth.openai.com/api/accounts/oauth/token";
const REQUIRED_SCOPE = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
const neverAbortedSignal = new AbortController().signal;
const DEVICE_ID = "e61bbe28-07ef-466d-8e5d-a344f94ab305";
const SUBJECT = "fixture-account";
const SAVED_NONCE = "fixture-nonce";
let activeNonce: string | undefined;
let pair: Awaited<ReturnType<typeof generateKeyPair>>;
let otherPair: Awaited<ReturnType<typeof generateKeyPair>>;
let fixtureJwk: JWK;

it("loads the terminal refresh error through native strip-only TypeScript and retains its exact code", () => {
	const typesUrl = new URL("../src/auth/types.ts", import.meta.url).href;
	const script = `
		const { ChatGPTTerminalRefreshError } = await import(${JSON.stringify(typesUrl)});
		const error = new ChatGPTTerminalRefreshError("invalid_grant");
		console.log(JSON.stringify({ name: error.name, code: error.code, message: error.message, isError: error instanceof Error }));
	`;
	const result = spawnSync(process.execPath, ["--experimental-strip-types", "--input-type=module", "--eval", script], {
		encoding: "utf8", timeout: 10000,
	});
	expect(result.error).toBeUndefined();
	expect(result.status, result.stderr).toBe(0);
	expect(JSON.parse(result.stdout)).toEqual({
		name: "ChatGPTTerminalRefreshError", code: "invalid_grant",
		message: "ChatGPT session must be reconnected", isError: true,
	});
});

beforeAll(async () => {
	pair = await generateKeyPair("RS256", { extractable: true });
	otherPair = await generateKeyPair("RS256");
	fixtureJwk = { ...await exportJWK(pair.publicKey), alg: "RS256", use: "sig", kid: "fixture-key" };
});

async function signedIdentity(audience: string, nonce: string | undefined, changes: JWTPayload = {}, key = pair.privateKey, kid = "fixture-key") {
	const now = Math.floor(Date.now() / 1000);
	return new SignJWT({ iss: ISSUER, aud: audience, sub: SUBJECT, iat: now, exp: now + 60,
		...(nonce === undefined ? {} : { nonce }), email: "fixture@example.invalid", email_verified: true, ...changes })
		.setProtectedHeader({ alg: "RS256", kid }).sign(key);
}


function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function tokenResponse(scope = REQUIRED_SCOPE) {
	return {
		access_token: "access-token",
		refresh_token: "refresh-token",
		expires_in: 3600,
		id_token: "id-token",
		scope,
	};
}

function stubTokenEndpoint(response: unknown | ((body: URLSearchParams) => Promise<unknown>), inspect?: (body: URLSearchParams) => void, keys: unknown = { keys: [fixtureJwk] }) {
	const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
		const url = input instanceof Request ? input.url : String(input);
		expect(init?.redirect).toBe("error");
		if (url === JWKS_URL) {
			expect(init?.method).toBe("GET");
			expect(new Headers(init?.headers).get("authorization")).toBeNull();
			return jsonResponse(keys);
		}
		expect(url).toBe(TOKEN_URL);
		const body = new URLSearchParams(String(init?.body));
		inspect?.(body);
		let data = typeof response === "function" ? await response(body) : response;
		if (body.get("grant_type") === "authorization_code" && data && typeof data === "object" && "id_token" in data && data.id_token === "id-token") {
			data = { ...data, id_token: await signedIdentity(body.get("client_id")!, activeNonce) };
		}
		return jsonResponse(data);
	});
	vi.stubGlobal("fetch", fetchMock);
	return fetchMock;
}

function loginInteraction(options?: {
	callbackClientId?: string;
	onAuthorize?: (url: URL) => void;
	callbackState?: string;
	callbackError?: string;
}): ProviderAuthInteraction {
	let authorizeUrl: URL | undefined;
	return {
		signal: neverAbortedSignal,
		notify: (event) => {
			if (event.type !== "auth_url") return;
			authorizeUrl = new URL(event.url);
			activeNonce = authorizeUrl.searchParams.get("nonce") ?? undefined;
			options?.onAuthorize?.(authorizeUrl);
		},
		prompt: async (prompt) => {
			if (prompt.type !== "manual_code") throw new Error(`Unexpected prompt: ${prompt.type}`);
			if (!authorizeUrl) throw new Error("Authorization URL was not emitted before the callback prompt");
			const callback = new URL(authorizeUrl.searchParams.get("redirect_uri") ?? "");
			callback.searchParams.set("code", "authorization-code");
			callback.searchParams.set("state", options?.callbackState ?? authorizeUrl.searchParams.get("state") ?? "");
			if (options?.callbackError) callback.searchParams.set("error", options.callbackError);
			if (options?.callbackClientId) callback.searchParams.set("client_id", options.callbackClientId);
			return callback.toString();
		},
	};
}

async function connectedCredential(): Promise<OAuthCredential> {
	return {
		type: "oauth",
		access: "old-access",
		refresh: "old-refresh",
		expires: 0,
		clientId: "oaiapp_existing",
		scopes: REQUIRED_SCOPE.split(" "),
		issuer: ISSUER, subject: SUBJECT, idToken: await signedIdentity("oaiapp_existing", SAVED_NONCE),
		idTokenNonce: SAVED_NONCE, hostId: `urn:uuid:${DEVICE_ID}`, email: "fixture@example.invalid",
	};
}

describe("OpenAI ChatGPT OAuth", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		activeNonce = undefined;
	});

	function captureCallbackListener() {
		const original = http.createServer;
		let server: Server | undefined;
		const spy = vi.spyOn(http, "createServer").mockImplementation(((...args: Parameters<typeof original>) => {
			server = original(...args);
			return server;
		}) as typeof original);
		syncBuiltinESMExports();
		return { get server() { return server; }, close() { server?.close(); server?.closeAllConnections(); spy.mockRestore(); syncBuiltinESMExports(); } };
	}

	it("closes initial callback listener if notifying the host throws synchronously", async () => {
		const capture = captureCallbackListener();
		const fetchMock = stubTokenEndpoint(tokenResponse());
		try {
			await expect(openaiChatGPTOAuth.login({ signal: neverAbortedSignal,
				notify() { throw new Error("fixture notification failed"); },
				prompt: async () => { throw new Error("unexpected prompt"); },
			}, { getDeviceId: () => DEVICE_ID })).rejects.toThrow("fixture notification failed");
			expect(capture.server).toBeDefined();
			expect(capture.server!.listening).toBe(false);
			expect(fetchMock).not.toHaveBeenCalled();
		} finally { capture.close(); }
	});

	it("initial cancel closes listener even when the prompt ignores its abort signal", async () => {
		const capture = captureCallbackListener();
		const fetchMock = stubTokenEndpoint(tokenResponse());
		const controller = new AbortController();
		let timeout: ReturnType<typeof setTimeout> | undefined;
		try {
			const login = openaiChatGPTOAuth.login({ signal: controller.signal,
				notify() {}, prompt: async () => { controller.abort(); return new Promise<string>(() => {}); },
			}, { getDeviceId: () => DEVICE_ID });
			const fallback = new Promise((resolve) => { timeout = setTimeout(() => resolve("timeout"), 500); });
			const result = await Promise.race([login.catch((error) => error), fallback]);
			expect(result).toBeInstanceOf(Error);
			expect((result as Error).message).toContain("Login cancelled");
			expect(capture.server).toBeDefined();
			expect(capture.server!.listening).toBe(false);
			expect(fetchMock).not.toHaveBeenCalled();
		} finally { clearTimeout(timeout); capture.close(); }
	});

	it("registers a user-owned client and stores its issued ID and granted scopes", async () => {
		let authorizeUrl: URL | undefined;
		let exchangeBody: URLSearchParams | undefined;
		stubTokenEndpoint(tokenResponse(), (body) => {
			exchangeBody = body;
		});

		const credential = await openaiChatGPTOAuth.login(
			loginInteraction({
				callbackClientId: "oaiapp_issued",
				onAuthorize: (url) => {
					authorizeUrl = url;
				},
			}),
			{ getDeviceId: () => DEVICE_ID },
		);

		expect(authorizeUrl?.searchParams.get("client_id")).toBe("dynamic_agent_client");
		expect(authorizeUrl?.searchParams.get("agent_name_hint")).toBe("GSD Pi");
		expect(authorizeUrl?.searchParams.get("ext_agent_host_id")).toBe(`urn:uuid:${DEVICE_ID}`);
		expect(authorizeUrl?.searchParams.get("scope")).toBe(REQUIRED_SCOPE);
		expect(authorizeUrl?.searchParams.get("redirect_uri")).toBe("http://127.0.0.1:1455/auth/callback");
		expect(authorizeUrl?.searchParams.get("resource")).toBe("https://api.openai.com/v1");
		expect(authorizeUrl?.searchParams.get("code_challenge_method")).toBe("S256");
		expect(exchangeBody?.get("client_id")).toBe("oaiapp_issued");
		expect(exchangeBody?.get("code")).toBe("authorization-code");
		expect(exchangeBody?.get("resource")).toBe("https://api.openai.com/v1");
		expect(exchangeBody?.get("code_verifier")).toBeTruthy();
		expect(credential).toMatchObject({
			type: "oauth",
			access: "access-token",
			refresh: "refresh-token",
			clientId: "oaiapp_issued",
			scopes: REQUIRED_SCOPE.split(" "),
			issuer: ISSUER, subject: SUBJECT, hostId: `urn:uuid:${DEVICE_ID}`,
			idTokenNonce: authorizeUrl?.searchParams.get("nonce"), email: "fixture@example.invalid",
		});
		await expect(openaiChatGPTOAuth.toAuth(credential)).resolves.toEqual({ apiKey: "access-token" });
	});

	it("commits only a verified registration through the real Models login path", async () => {
		const credentials = new InMemoryCredentialStore();
		const models = createModels({ credentials });
		models.setProvider(openaiProvider());
		stubTokenEndpoint(tokenResponse());
		const options = { getDeviceId: () => DEVICE_ID };
		const verified = await models.login("openai", "oauth", loginInteraction({ callbackClientId: "oaiapp_issued" }), options);
		expect(await credentials.read("openai")).toEqual(verified);
		expect(verified).toMatchObject({ issuer: ISSUER, subject: SUBJECT });
		stubTokenEndpoint(async () => ({ ...tokenResponse(), id_token: "unsigned-identity" }));
		await expect(models.login("openai", "oauth", loginInteraction({ callbackClientId: "oaiapp_other" }), options)).rejects.toThrow("ID token verification failed");
		expect(await credentials.read("openai")).toEqual(verified);
	});

	it("uses the app's agent name as the name hint", async () => {
		let authorizeUrl: URL | undefined;
		stubTokenEndpoint(tokenResponse());

		await openaiChatGPTOAuth.login(
			loginInteraction({
				callbackClientId: "oaiapp_issued",
				onAuthorize: (url) => {
					authorizeUrl = url;
				},
			}),
			{ getDeviceId: () => DEVICE_ID, agentName: "my-app" },
		);

		expect(authorizeUrl?.searchParams.get("agent_name_hint")).toBe("my-app");
	});

	it("rejects registration without an issued client ID", async () => {
		const fetchMock = stubTokenEndpoint(tokenResponse());

		await expect(openaiChatGPTOAuth.login(loginInteraction(), { getDeviceId: () => DEVICE_ID })).rejects.toThrow(
			"registration callback did not contain an issued client ID",
		);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("rejects a token response that did not grant direct token use", async () => {
		stubTokenEndpoint(tokenResponse("openid profile email offline_access resource.invoke"));

		await expect(
			openaiChatGPTOAuth.login(loginInteraction({ callbackClientId: "oaiapp_issued" }), {
				getDeviceId: () => DEVICE_ID,
			}),
		).rejects.toThrow("grant did not include chatgpt.tokens.use.direct");
	});

	it("requires a device ID before starting authorization", async () => {
		let authorizationStarted = false;
		const interaction = loginInteraction({
			onAuthorize: () => {
				authorizationStarted = true;
			},
		});

		await expect(openaiChatGPTOAuth.login(interaction)).rejects.toThrow("requires a device ID");
		await expect(openaiChatGPTOAuth.login(interaction, { getDeviceId: () => "not-a-uuid" })).rejects.toThrow(
			"requires a device ID",
		);
		expect(authorizationStarted).toBe(false);
	});

	it("requires refresh responses to rotate the refresh token", async () => {
		const { refresh_token: _refreshToken, ...responseWithoutRefresh } = tokenResponse();
		stubTokenEndpoint(responseWithoutRefresh);

		await expect(openaiChatGPTOAuth.refresh(await connectedCredential(), neverAbortedSignal)).rejects.toThrow(
			"token response has invalid refresh_token",
		);
	});

	it("refreshes with the credential's issued client ID and stores replacement scopes", async () => {
		let refreshBody: URLSearchParams | undefined;
		const { id_token: _omitted, ...response } = tokenResponse();
		stubTokenEndpoint({ ...response, access_token: "new-access", refresh_token: "new-refresh" }, (body) => {
			refreshBody = body;
		});

		const before = Date.now();
		const original = await connectedCredential();
		const credential = await openaiChatGPTOAuth.refresh(original, neverAbortedSignal);

		// expires_in is 3600 seconds; the credential expires 3 minutes early so it is refreshed in time.
		expect(credential.expires).toBeGreaterThanOrEqual(before + (3600 - 180) * 1000);
		expect(credential.expires).toBeLessThanOrEqual(Date.now() + (3600 - 180) * 1000);

		expect(refreshBody?.get("grant_type")).toBe("refresh_token");
		expect(refreshBody?.get("client_id")).toBe("oaiapp_existing");
		expect(refreshBody?.get("refresh_token")).toBe("old-refresh");
		expect(refreshBody?.get("resource")).toBe("https://api.openai.com/v1");
		expect(refreshBody?.has("scope")).toBe(false);
		expect(credential).toMatchObject({
			access: "new-access",
			refresh: "new-refresh",
			clientId: "oaiapp_existing",
			scopes: REQUIRED_SCOPE.split(" "),
			issuer: ISSUER, subject: SUBJECT, idToken: original.idToken, hostId: original.hostId,
		});
	});

	it("rejects non-JWT ID token instead of persisting an unsigned identity", async () => {
		const fetchMock = vi.fn(async (input: string | URL | Request) => {
			expect(String(input)).toBe(TOKEN_URL);
			return jsonResponse(tokenResponse()); // The old presence-only check accepted this unsigned value.
		});
		vi.stubGlobal("fetch", fetchMock);
		await expect(openaiChatGPTOAuth.login(loginInteraction({ callbackClientId: "oaiapp_issued" }), { getDeviceId: () => DEVICE_ID })).rejects.toThrow("ID token verification failed");
		expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([TOKEN_URL]);
	});

	it.each(["issuer", "audience", "nonce", "expired", "future iat", "inverted lifetime", "empty subject", "missing nonce", "wrong authorized party", "ambiguous audience", "wrong key", "unknown kid", "tampered payload"])(
		"rejects an ID token with invalid %s before establishing a registration", async (mode) => {
			const fetchMock = stubTokenEndpoint(async (body: URLSearchParams) => {
				const audience = body.get("client_id")!;
				const now = Math.floor(Date.now() / 1000);
				const changesByMode: Record<string, JWTPayload> = {
					issuer: { iss: "https://example.invalid" }, audience: { aud: "oaiapp_other" }, nonce: { nonce: "other" },
					expired: { exp: now - 60 }, "future iat": { iat: now + 60 }, "inverted lifetime": { exp: now + 2, iat: now + 3 }, "empty subject": { sub: "" },
					"wrong authorized party": { azp: "oaiapp_other" }, "ambiguous audience": { aud: [audience, "oaiapp_other"] },
				};
				const changes = changesByMode[mode] ?? {};
				let id_token = await signedIdentity(audience, mode === "missing nonce" ? undefined : activeNonce, changes,
					mode === "wrong key" ? otherPair.privateKey : pair.privateKey, mode === "unknown kid" ? "unknown" : "fixture-key");
				if (mode === "tampered payload") {
					const parts = id_token.split(".");
					const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
					parts[1] = Buffer.from(JSON.stringify({ ...payload, email: "other@example.invalid" })).toString("base64url");
					id_token = parts.join(".");
				}
				return { ...tokenResponse(), id_token };
			});
			await expect(openaiChatGPTOAuth.login(loginInteraction({ callbackClientId: "oaiapp_issued" }), { getDeviceId: () => DEVICE_ID })).rejects.toThrow("ID token verification failed");
			expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([TOKEN_URL, JWKS_URL]);
		},
	);

	it("rejects ambiguous JWKS keys and never selects a token-supplied key URL", async () => {
		const fetchMock = stubTokenEndpoint(tokenResponse(), undefined, { keys: [fixtureJwk, fixtureJwk] });
		await expect(openaiChatGPTOAuth.login(loginInteraction({ callbackClientId: "oaiapp_issued" }), { getDeviceId: () => DEVICE_ID })).rejects.toThrow("ID token verification failed");
		expect(fetchMock.mock.calls.map(([url]) => String(url))).toEqual([TOKEN_URL, JWKS_URL]);
		const externalKeyAttempt = stubTokenEndpoint(async () => ({ ...tokenResponse(),
			id_token: await new SignJWT({ sub: SUBJECT }).setProtectedHeader({ alg: "RS256", kid: "fixture-key", jku: "https://example.invalid/keys" }).sign(pair.privateKey),
		}));
		await expect(openaiChatGPTOAuth.login(loginInteraction({ callbackClientId: "oaiapp_issued" }), { getDeviceId: () => DEVICE_ID })).rejects.toThrow("ID token verification failed");
		expect(externalKeyAttempt.mock.calls.map(([url]) => String(url))).toEqual([TOKEN_URL]);
	});

	it("rejects the registration sentinel and validates state before callback denial", async () => {
		const fetchMock = stubTokenEndpoint(tokenResponse());
		await expect(openaiChatGPTOAuth.login(loginInteraction({ callbackClientId: "dynamic_agent_client" }), { getDeviceId: () => DEVICE_ID })).rejects.toThrow("issued client ID");
		await expect(openaiChatGPTOAuth.login(loginInteraction({ callbackError: "access_denied", callbackState: "invalid" }), { getDeviceId: () => DEVICE_ID })).rejects.toThrow("state mismatch");
		await expect(openaiChatGPTOAuth.login(loginInteraction({ callbackError: "access_denied" }), { getDeviceId: () => DEVICE_ID })).rejects.toThrow("access_denied");
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("an invalid-state denial on the real loopback callback cannot cancel a valid attempt", async () => {
		stubTokenEndpoint(tokenResponse());
		const localStatus = (url: URL) => new Promise<number>((resolve, reject) => {
			const req = request(url, (response) => {
				response.resume();
				response.once("end", () => resolve(response.statusCode ?? 0));
			});
			req.once("error", reject);
			req.end();
		});
		let callbacks: Promise<number[]> | undefined;
		const interaction: ProviderAuthInteraction = {
			signal: neverAbortedSignal,
			notify(event) {
				if (event.type !== "auth_url") return;
				const url = new URL(event.url);
				activeNonce = url.searchParams.get("nonce") ?? undefined;
				const callback = new URL(url.searchParams.get("redirect_uri")!);
				const invalid = new URL(callback);
				invalid.searchParams.set("state", "not-the-issued-state");
				invalid.searchParams.set("error", "access_denied");
				callback.searchParams.set("state", url.searchParams.get("state")!);
				callback.searchParams.set("code", "fixture-code");
				callback.searchParams.set("client_id", "oaiapp_issued");
				callbacks = (async () => [await localStatus(invalid), await localStatus(callback)])();
			},
			prompt(prompt) {
				return new Promise((_resolve, reject) => prompt.signal?.addEventListener("abort", () => reject(new Error("cancelled")), { once: true }));
			},
		};
		const credential = await openaiChatGPTOAuth.login(interaction, { getDeviceId: () => DEVICE_ID });
		expect(await callbacks).toEqual([400, 200]);
		expect(credential.subject).toBe(SUBJECT);
	});

	it("strict preview refuses legacy generic credentials, while the existing generic route remains usable", async () => {
		const fetchMock = stubTokenEndpoint(tokenResponse());
		const legacy: OAuthCredential = { type: "oauth", access: "old-access", refresh: "old-refresh", expires: 0, clientId: "oaiapp_existing", scopes: REQUIRED_SCOPE.split(" ") };
		await expect(openaiChatGPTOAuth.strictAuth.refresh(legacy, neverAbortedSignal)).rejects.toThrow("registration is not verified");
		await expect(openaiChatGPTOAuth.strictAuth.toAuth(legacy)).rejects.toThrow("registration is not verified");
		expect(fetchMock).not.toHaveBeenCalled();
		const generic = openaiProvider().auth.oauth!;
		await expect(generic.toAuth(legacy)).resolves.toEqual({ apiKey: "old-access" });
		const refreshed = await generic.refresh(legacy, neverAbortedSignal);
		expect(refreshed).toMatchObject({ access: "access-token", refresh: "refresh-token", clientId: "oaiapp_existing" });
		expect(refreshed).not.toHaveProperty("subject");
		await expect(openaiChatGPTOAuth.strictAuth.toAuth(refreshed)).rejects.toThrow("registration is not verified");
		expect(fetchMock).toHaveBeenCalledTimes(1);
		const damaged = { ...legacy, subject: "fixture-subject" };
		await expect(generic.toAuth(damaged)).rejects.toThrow("registration is not verified");
		await expect(generic.refresh(damaged, neverAbortedSignal)).rejects.toThrow("registration is not verified");
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it.each(["invalid_grant", "invalid_refresh_token", "token_expired", "refresh_token_expired", "refresh_token_invalidated", "refresh_token_reused"])("classifies documented terminal refresh %s without exposing description", async (code) => {
	const original = await connectedCredential();
	vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ error: code, error_description: "dummy-secret-description" }, 400)));
	const error = await openaiChatGPTOAuth.refresh(original, neverAbortedSignal).catch((err) => err);
	expect(error).toBeInstanceOf(ChatGPTTerminalRefreshError);
	expect(error.code).toBe(code);
	expect(error.message).not.toContain("dummy-secret-description");
});

it.each([["invalid_client", 400], ["unknown", 400], ["invalid_grant", 503], ["invalid_grant", 200]])("does not infer terminal refresh from %s HTTP %s", async (code, status) => {
	const original = await connectedCredential();
	vi.stubGlobal("fetch", vi.fn(async () => jsonResponse({ error: code }, Number(status))));
	const error = await openaiChatGPTOAuth.refresh(original, neverAbortedSignal).catch((err) => err);
	expect(error).toBeInstanceOf(Error);
	expect(error).not.toBeInstanceOf(ChatGPTTerminalRefreshError);
});

it("validates a replacement refresh ID token without a required nonce and cannot switch accounts", async () => {
		const original = await connectedCredential();
		const response = { ...tokenResponse(), id_token: await signedIdentity("oaiapp_existing", undefined) };
		stubTokenEndpoint(response);
		const refreshed = await openaiChatGPTOAuth.refresh(original, neverAbortedSignal);
		expect(refreshed).toMatchObject({ subject: SUBJECT, idToken: response.id_token, idTokenNonce: SAVED_NONCE });
		stubTokenEndpoint({ ...response, id_token: await signedIdentity("oaiapp_existing", undefined, { sub: "other-account" }) });
		await expect(openaiChatGPTOAuth.refresh(original, neverAbortedSignal)).rejects.toThrow("ID token verification failed");
	});
	const localStatus = (url: URL) => new Promise<number>((resolve, reject) => {
		const call = request(url, (response) => {
			response.resume();
			response.once("end", () => resolve(response.statusCode ?? 0));
		});
		call.once("error", reject);
		call.end();
	});
	const returningRegistration = {
		issuer: ISSUER, subject: SUBJECT, clientId: "oaiapp_existing", hostId: `urn:uuid:${DEVICE_ID}`,
		email: "fixture@example.invalid", idTokenHint: "retained-local-hint",
	};
	function returningInteraction(callbackClientId?: string, omitHint = false) {
		const progress: string[] = [];
		const urls: URL[] = [];
		return {
			progress, urls,
			interaction: {
				signal: neverAbortedSignal,
				notifyProgress: (message: string) => progress.push(message),
				openProtectedBrowser: async (url: URL) => {
					urls.push(url);
					expect(url.origin).toBe(ISSUER);
					expect(url.searchParams.get("client_id")).toBe("oaiapp_existing");
					expect(url.searchParams.get("ext_agent_host_id")).toBe(`urn:uuid:${DEVICE_ID}`);
					expect(url.searchParams.has("agent_name_hint")).toBe(false);
					expect(url.searchParams.get("id_token_hint")).toBe(omitHint ? null : "retained-local-hint");
					expect(url.searchParams.get("login_hint")).toBe("fixture@example.invalid");
					activeNonce = url.searchParams.get("nonce")!;
					const callback = new URL(url.searchParams.get("redirect_uri")!);
					callback.searchParams.set("state", url.searchParams.get("state")!);
					callback.searchParams.set("code", "fixture-returning-code");
					if (callbackClientId !== undefined) callback.searchParams.set("client_id", callbackClientId);
					await localStatus(callback);
				},
			},
		};
	}
	it("returning authorization binds issued client even when callback omits it, hint is browser-only", async () => {
		const first = returningInteraction();
		const exchanges: URLSearchParams[] = [];
		stubTokenEndpoint(tokenResponse(), (body) => exchanges.push(body));
		const result = await openaiChatGPTOAuth.reauthorize(returningRegistration, first.interaction);
		expect(result).toMatchObject({ clientId: "oaiapp_existing", subject: SUBJECT, hostId: returningRegistration.hostId });
		expect(exchanges[0].get("client_id")).toBe("oaiapp_existing");
		expect(exchanges[0].get("redirect_uri")).toBe(first.urls[0].searchParams.get("redirect_uri"));
		expect(JSON.stringify(first.progress)).not.toContain("retained-local-hint");
		expect(JSON.stringify(first.progress)).not.toContain("https://");
		const second = returningInteraction("oaiapp_existing", true);
		await openaiChatGPTOAuth.reauthorize({ ...returningRegistration, idTokenHint: undefined }, second.interaction);
		for (const key of ["state", "nonce", "code_challenge"]) expect(first.urls[0].searchParams.get(key)).not.toBe(second.urls[0].searchParams.get(key));
		expect(exchanges[0].get("code_verifier")).not.toBe(exchanges[1].get("code_verifier"));
	});

	it("rejects returning callback with different client before token exchange", async () => {
		const fetchMock = stubTokenEndpoint(tokenResponse());
		await expect(openaiChatGPTOAuth.reauthorize(returningRegistration, returningInteraction("oaiapp_other").interaction)).rejects.toThrow("does not match the issued client");
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("rejects signed returning ID token for different subject or missing fresh nonce", async () => {
		stubTokenEndpoint(async () => ({ ...tokenResponse(), id_token: await signedIdentity("oaiapp_existing", activeNonce, { sub: "wrong-subject" }) }));
		await expect(openaiChatGPTOAuth.reauthorize(returningRegistration, returningInteraction().interaction)).rejects.toThrow("identity mismatch");
		stubTokenEndpoint(async () => ({ ...tokenResponse(), id_token: await signedIdentity("oaiapp_existing", undefined) }));
		await expect(openaiChatGPTOAuth.reauthorize(returningRegistration, returningInteraction().interaction)).rejects.toThrow("ID token verification failed");
	});

	it("redacts failed protected browser handoff and never sends hint to generic notification or exchange", async () => {
		const fetchMock = stubTokenEndpoint(tokenResponse());
		await expect(openaiChatGPTOAuth.reauthorize(returningRegistration, {
			signal: neverAbortedSignal, openProtectedBrowser: async (url) => { throw new Error(url.toString()); },
		})).rejects.toThrow("Could not open protected ChatGPT sign-in browser");
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("retains only cryptographically verified identity for missing direct or resource grant", async () => {
		for (const scope of ["openid profile email resource.invoke", "openid profile email chatgpt.tokens.use.direct"]) {
			stubTokenEndpoint(tokenResponse(scope));
			const outcome = await openaiChatGPTOAuth.registerPlan(loginInteraction({ callbackClientId: "oaiapp_issued" }), { getDeviceId: () => DEVICE_ID });
			expect(outcome).toEqual({ status: "plan_disabled", registration: {
				issuer: ISSUER, subject: SUBJECT, clientId: "oaiapp_issued", hostId: `urn:uuid:${DEVICE_ID}`, email: "fixture@example.invalid",
			} });
			expect(JSON.stringify(outcome)).not.toContain("access-token");
			expect(JSON.stringify(outcome)).not.toContain("refresh-token");
		}
		stubTokenEndpoint(async () => ({ ...tokenResponse("openid"), id_token: await signedIdentity("oaiapp_issued", activeNonce, {}, otherPair.privateKey) }));
		await expect(openaiChatGPTOAuth.registerPlan(loginInteraction({ callbackClientId: "oaiapp_issued" }), { getDeviceId: () => DEVICE_ID })).rejects.toThrow("ID token verification failed");
	});

	it("requests explicit plan consent only on user-directed returning authorization", async () => {
		stubTokenEndpoint(tokenResponse("openid resource.invoke"));
		const ordinary = returningInteraction();
		const disabled = await openaiChatGPTOAuth.reauthorizePlan(returningRegistration, ordinary.interaction);
		expect(disabled.status).toBe("plan_disabled");
		expect(ordinary.urls[0].searchParams.has("prompt")).toBe(false);
		stubTokenEndpoint(tokenResponse());
		const explicit = returningInteraction();
		const connected = await openaiChatGPTOAuth.reauthorizePlan(returningRegistration, explicit.interaction, true);
		expect(connected.status).toBe("connected");
		expect(explicit.urls[0].searchParams.get("prompt")).toBe("consent");
		expect(explicit.urls[0].searchParams.has("force_reconsent")).toBe(false);
	});

});
