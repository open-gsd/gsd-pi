/**
 * OpenAI Responses API token sharing through Sign in with ChatGPT.
 *
 * This public-client flow uses no client secret and sends the resulting user
 * access token directly to api.openai.com.
 */

import { randomBytes } from "node:crypto";
import { createServer, type Server, type ServerResponse } from "node:http";
import { createLocalJWKSet, decodeProtectedHeader, jwtVerify, type JSONWebKeySet } from "jose";
import { oauthErrorHtml, oauthSuccessHtml } from "../../utils/oauth-page.js";
import { CHATGPT_TERMINAL_REFRESH_CODES, ChatGPTTerminalRefreshError, type ChatGPTTerminalRefreshCode } from "../types.js";
import type { ChatGPTPlanOAuth, ChatGPTPlanSignIn, ChatGPTReauthorize, ChatGPTReauthorizePlan, LoginOptions, OAuthAuth, OAuthCredential, ProviderAuthInteraction } from "../types.js";
import { generatePKCE } from "./pkce.js";

// every login registers a new client with this ID; OpenAI returns the issued client ID in the callback
const DYNAMIC_CLIENT_ID = "dynamic_agent_client";
const AGENT_NAME_HINT = "GSD Pi";
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const AUTHORIZE_URL = "https://auth.openai.com/api/accounts/authorize";
const TOKEN_URL = "https://auth.openai.com/api/accounts/oauth/token";
const ISSUER = "https://auth.openai.com";
const JWKS_URL = "https://auth.openai.com/.well-known/jwks.json";
const MAX_JSON_BYTES = 1_048_576;
const MAX_ID_TOKEN_BYTES = 65_536;
const RESOURCE = "https://api.openai.com/v1";
const CALLBACK_HOST = "127.0.0.1";
const CALLBACK_PORT = 1455;
const CALLBACK_PATH = "/auth/callback";
const REDIRECT_URI = `http://127.0.0.1:${CALLBACK_PORT}${CALLBACK_PATH}`;
const DIRECT_TOKEN_SCOPE = "chatgpt.tokens.use.direct";
const SCOPE = `openid profile email offline_access resource.invoke ${DIRECT_TOKEN_SCOPE}`;
// Refresh this long before the real expiry so a request never starts with a token about to expire.
const EXPIRY_MARGIN_MS = 3 * 60 * 1000;

type AuthorizationResult = {
	code: string;
	clientId: string;
};

type CallbackServer = {
	server: Server;
	result: Promise<AuthorizationResult>;
};

type TokenResponse = {
	access_token?: unknown;
	refresh_token?: unknown;
	expires_in?: unknown;
	id_token?: unknown;
	scope?: unknown;
};

function randomValue(): string {
	return randomBytes(32).toString("base64url");
}

class AuthorizationDeniedError extends Error {}

function authorizationResultFromCallback(url: URL, expectedState: string, issuedClientId?: string): AuthorizationResult {
	const states = url.searchParams.getAll("state");
	if (states.length !== 1 || !states[0]) throw new Error("Missing or ambiguous OAuth state");
	if (states[0] !== expectedState) throw new Error("OAuth state mismatch");
	// Never let an unauthenticated callback cancel a pending authorization.
	const errors = url.searchParams.getAll("error");
	if (errors.length > 0) {
		throw new AuthorizationDeniedError("ChatGPT authorization failed: " + (errors[0] === "access_denied" ? "access_denied" : "authorization_error"));
	}
	const codes = url.searchParams.getAll("code");
	if (codes.length !== 1 || !codes[0]) throw new Error("Missing or ambiguous authorization code");
	const clientIds = url.searchParams.getAll("client_id");
	const clientId = clientIds.length === 0 ? issuedClientId : clientIds[0]?.trim();
	if (issuedClientId !== undefined && (clientIds.length > 1 || clientId !== issuedClientId)) {
		throw new AuthorizationDeniedError("Returning ChatGPT callback does not match the issued client");
	}
	if (clientIds.length > 1 || !clientId || clientId === DYNAMIC_CLIENT_ID) {
		throw new Error("OpenAI OAuth registration callback did not contain an issued client ID");
	}
	return { code: codes[0], clientId };
}

function authorizationResultFromManualInput(input: string, expectedState: string): AuthorizationResult {
	let url: URL;
	try {
		url = new URL(input.trim());
	} catch {
		throw new Error("Paste the full callback URL from the browser");
	}
	const expected = new URL(REDIRECT_URI);
	if (url.origin !== expected.origin || url.pathname !== expected.pathname) {
		throw new Error(`The pasted callback URL must start with ${REDIRECT_URI}`);
	}
	return authorizationResultFromCallback(url, expectedState);
}

function sendHtml(response: ServerResponse, status: number, body: string): void {
	response.writeHead(status, { "Content-Type": "text/html; charset=utf-8" });
	response.end(body);
}

function startCallbackServer(expectedState: string, issuedClientId?: string): Promise<CallbackServer> {
	return new Promise((resolve, reject) => {
		let resolveResult!: (result: AuthorizationResult) => void;
		let rejectResult!: (error: Error) => void;
		const result = new Promise<AuthorizationResult>((resolveAuthorization, rejectAuthorization) => {
			resolveResult = resolveAuthorization;
			rejectResult = rejectAuthorization;
		});

		const server = createServer((request, response) => {
			try {
				const url = new URL(request.url || "", REDIRECT_URI);
				if (url.origin !== new URL(REDIRECT_URI).origin || url.pathname !== CALLBACK_PATH) {
					sendHtml(response, 404, oauthErrorHtml("Callback route not found."));
					return;
				}

				let authorizationResult: AuthorizationResult;
				try {
					authorizationResult = authorizationResultFromCallback(url, expectedState, issuedClientId);
				} catch (error) {
					const message = error instanceof Error ? error.message : "Invalid callback";
					sendHtml(response, 400, oauthErrorHtml(message));
					if (error instanceof AuthorizationDeniedError) rejectResult(error);
					return;
				}

				sendHtml(response, 200, oauthSuccessHtml("ChatGPT authorization received. Return to your app to finish sign-in."));
				resolveResult(authorizationResult);
			} catch {
				sendHtml(response, 500, oauthErrorHtml("Internal error while processing the callback."));
			}
		});

		server.once("error", reject);
		server.listen(CALLBACK_PORT, CALLBACK_HOST, () => {
			server.removeListener("error", reject);
			server.on("error", rejectResult);
			resolve({ server, result });
		});
	});
}

async function readBoundedJson(response: Response): Promise<unknown> {
	const reader = response.body?.getReader();
	if (!reader) throw new Error("OpenAI OAuth response has no body");
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > MAX_JSON_BYTES) throw new Error("OpenAI OAuth response exceeds the size limit");
			chunks.push(value);
		}
		return JSON.parse(Buffer.concat(chunks).toString("utf8"));
	} catch {
		void reader.cancel().catch(() => undefined);
		throw new Error("OpenAI OAuth response is invalid or too large");
	} finally {
		reader.releaseLock();
	}
}

async function requestToken(body: URLSearchParams, signal: AbortSignal): Promise<TokenResponse> {
	const response = await fetch(TOKEN_URL, {
		method: "POST",
		headers: {
			accept: "application/json",
			"content-type": "application/x-www-form-urlencoded",
		},
		body,
		redirect: "error",
		signal: AbortSignal.any([signal, AbortSignal.timeout(15_000)]),
	});
	if (!response.ok) {
		// Only a documented unusable refresh grant from the token endpoint is
		// terminal. Never log or forward response bodies, unknown codes, or
		// descriptions; infrastructure and malformed errors preserve credentials.
		if (body.get("grant_type") === "refresh_token" && response.status >= 400 && response.status < 500) {
			let data: unknown;
			try { data = await readBoundedJson(response); } catch { /* not a proven terminal grant */ }
			const code = data && typeof data === "object" && "error" in data ? data.error : undefined;
			if (CHATGPT_TERMINAL_REFRESH_CODES.some((known) => known === code)) {
				throw new ChatGPTTerminalRefreshError(code as ChatGPTTerminalRefreshCode);
			}
		} else {
			void response.body?.cancel().catch(() => undefined);
		}
		throw new Error(`OpenAI OAuth token request failed (${response.status})`);
	}
	const data = await readBoundedJson(response);
	if (typeof data !== "object" || data === null || Array.isArray(data)) {
		throw new Error("OpenAI OAuth token response must be an object");
	}
	return data as TokenResponse;
}

type VerifiedRegistration = {
	issuer: string;
	subject: string;
	clientId: string;
	idToken: string;
	idTokenNonce: string;
	hostId: string;
	email?: string;
};

// Only the documented public OpenAI issuer/JWKS is trusted. The token must not
// choose its own key URL. Each token-bearing response uses a fresh bounded key set.
async function verifyIdToken(
	value: unknown,
	clientId: string,
	nonce: string,
	hostId: string,
	signal: AbortSignal,
	expectedSubject?: string,
): Promise<VerifiedRegistration> {
	if (typeof value !== "string" || !value.trim() || Buffer.byteLength(value) > MAX_ID_TOKEN_BYTES) {
		throw new Error("OpenAI OAuth token response did not contain a valid bounded ID token");
	}
	try {
		const header = decodeProtectedHeader(value);
		if (header.alg !== "RS256" || typeof header.kid !== "string" || !header.kid.trim() ||
			header.jku !== undefined || header.x5u !== undefined || header.jwk !== undefined) throw new Error();
		const response = await fetch(JWKS_URL, {
			method: "GET", headers: { accept: "application/json" }, redirect: "error",
			signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
		});
		if (!response.ok) {
			void response.body?.cancel().catch(() => undefined);
			throw new Error();
		}
		const keys = await readBoundedJson(response) as JSONWebKeySet;
		if (!keys || !Array.isArray(keys.keys) || keys.keys.length > 100) throw new Error();
		const matches = keys.keys.filter(key => key && key.kid === header.kid);
		const key = matches[0];
		if (matches.length !== 1 || key.kty !== "RSA" || key.d !== undefined ||
			(key.alg !== undefined && key.alg !== "RS256") || (key.use !== undefined && key.use !== "sig") ||
			(key.key_ops !== undefined && (!Array.isArray(key.key_ops) || !key.key_ops.includes("verify")))) throw new Error();
		const { payload } = await jwtVerify(value, createLocalJWKSet({ keys: [key] }), {
			issuer: ISSUER, audience: clientId, algorithms: ["RS256"], clockTolerance: 5,
			requiredClaims: ["sub", "exp", "iat", ...(expectedSubject === undefined ? ["nonce"] : [])],
		});
		// An ID token returned during refresh may omit nonce, but if present it
		// must match the original authorization. Refresh may never change identity.
		if (typeof payload.sub !== "string" || !payload.sub.trim() ||
			(expectedSubject !== undefined && payload.sub !== expectedSubject) ||
			(expectedSubject === undefined ? payload.nonce !== nonce : payload.nonce !== undefined && payload.nonce !== nonce) ||
			typeof payload.iat !== "number" || !Number.isFinite(payload.iat) || payload.iat > Date.now() / 1000 + 5 ||
			typeof payload.exp !== "number" || !Number.isFinite(payload.exp) || payload.exp <= payload.iat ||
			(Array.isArray(payload.aud) && payload.aud.length > 1 && payload.azp !== clientId) ||
			(payload.azp !== undefined && payload.azp !== clientId) ||
			(payload.sid !== undefined && (typeof payload.sid !== "string" || !payload.sid.trim()))) throw new Error();
		signal.throwIfAborted();
		return {
			issuer: ISSUER, subject: payload.sub, clientId, idToken: value, idTokenNonce: nonce, hostId,
			...(payload.email_verified === true && typeof payload.email === "string" && payload.email.trim() ? { email: payload.email } : {}),
		};
	} catch {
		// JOSE errors can carry the decoded token. Do not retain or log them.
		throw new Error("OpenAI ID token verification failed");
	}
}

function storedRegistration(credential: OAuthCredential): VerifiedRegistration {
	const { issuer, subject, idToken, idTokenNonce, hostId, email, clientId, scopes } = credential;
	if (issuer !== ISSUER || typeof subject !== "string" || !subject.trim() ||
		typeof idToken !== "string" || !idToken || Buffer.byteLength(idToken) > MAX_ID_TOKEN_BYTES ||
		typeof idTokenNonce !== "string" || !idTokenNonce || typeof hostId !== "string" ||
		!hostId.startsWith("urn:uuid:") || !UUID_PATTERN.test(hostId.slice(9)) ||
		typeof clientId !== "string" || !clientId.trim() || clientId === DYNAMIC_CLIENT_ID ||
		!Array.isArray(scopes) || !scopes.includes(DIRECT_TOKEN_SCOPE) || !scopes.includes("resource.invoke")) {
		throw new Error("Stored OpenAI OAuth registration is not verified; reconnect ChatGPT");
	}
	return { issuer, subject, clientId, idToken, idTokenNonce, hostId, ...(typeof email === "string" ? { email } : {}) };
}

function requireTokenString(value: unknown, field: "access_token" | "refresh_token" | "scope"): string {
	if (typeof value !== "string" || value.trim().length === 0) {
		throw new Error(`OpenAI OAuth token response has invalid ${field}`);
	}
	return value;
}

function credentialFromTokenResponse(token: TokenResponse, clientId: string, strict = true): OAuthCredential {
	const access = requireTokenString(token.access_token, "access_token");
	const refresh = requireTokenString(token.refresh_token, "refresh_token");
	const scope = requireTokenString(token.scope, "scope");
	if (typeof token.expires_in !== "number" || !Number.isFinite(token.expires_in) || token.expires_in <= 0) {
		throw new Error("OpenAI OAuth token response has invalid expires_in");
	}
	const expires = Date.now() + token.expires_in * 1000 - EXPIRY_MARGIN_MS;
	if (!Number.isSafeInteger(Math.floor(expires))) throw new Error("OpenAI OAuth token response has invalid expires_in");
	const scopes = scope.trim().split(/\s+/).filter(Boolean);
	if (!scopes.includes(DIRECT_TOKEN_SCOPE) || (strict && !scopes.includes("resource.invoke"))) {
		throw new Error(`OpenAI OAuth grant did not include ${DIRECT_TOKEN_SCOPE}${strict ? " and resource.invoke" : ""}`);
	}
	return {
		type: "oauth",
		access,
		refresh,
		expires,
		clientId,
		scopes,
	};
}

async function exchangeAuthorizationCode(
	code: string,
	verifier: string,
	clientId: string,
	nonce: string,
	hostId: string,
	signal: AbortSignal,
): Promise<ChatGPTPlanSignIn> {
	const token = await requestToken(
		new URLSearchParams({
			grant_type: "authorization_code",
			client_id: clientId,
			code,
			code_verifier: verifier,
			redirect_uri: REDIRECT_URI,
			resource: RESOURCE,
		}),
		signal,
	);
	const identity = await verifyIdToken(token.id_token, clientId, nonce, hostId, signal);
	const scopes = requireTokenString(token.scope, "scope").trim().split(/\s+/);
	if (!scopes.includes(DIRECT_TOKEN_SCOPE) || !scopes.includes("resource.invoke")) {
		// The signed identity is still valid, but no plan use. Do not retain
		// access/refresh/ID tokens or create an inference credential.
		return { status: "plan_disabled", registration: {
			issuer: identity.issuer, subject: identity.subject, clientId: identity.clientId, hostId: identity.hostId,
			...(identity.email ? { email: identity.email } : {}),
		} };
	}
	const credential = credentialFromTokenResponse(token, clientId);
	return { status: "connected", credential: { ...credential, ...identity } };
}

async function refreshAccessToken(credential: OAuthCredential, signal: AbortSignal): Promise<OAuthCredential> {
	const registration = storedRegistration(credential);
	const clientId = registration.clientId;
	const token = await requestToken(
		new URLSearchParams({
			grant_type: "refresh_token",
			client_id: clientId,
			refresh_token: credential.refresh,
			resource: RESOURCE,
		}),
		signal,
	);
	const refreshed = credentialFromTokenResponse(token, clientId);
	const identity = token.id_token === undefined ? registration : await verifyIdToken(
		token.id_token, clientId, registration.idTokenNonce, registration.hostId, signal, registration.subject,
	);
	signal.throwIfAborted();
	return { ...refreshed, ...identity };
}

/** Legacy generic OpenAI auth storage predates verified ID-token metadata. */
function isLegacyGenericCredential(credential: OAuthCredential): boolean {
	return ["issuer", "subject", "idToken", "idTokenNonce", "hostId", "email"].every((field) => credential[field] === undefined);
}
function legacyClientId(credential: OAuthCredential): string {
	const id = credential.clientId;
	if (typeof id !== "string" || !id.trim() || id === DYNAMIC_CLIENT_ID || !Array.isArray(credential.scopes) ||
		!credential.scopes.includes(DIRECT_TOKEN_SCOPE)) {
		throw new Error("Stored OpenAI OAuth credential does not contain an issued client ID and scope; reconnect ChatGPT");
	}
	return id;
}
async function refreshLegacyGenericCredential(credential: OAuthCredential, signal: AbortSignal): Promise<OAuthCredential> {
	const clientId = legacyClientId(credential);
	const token = await requestToken(new URLSearchParams({ grant_type: "refresh_token", client_id: clientId,
		refresh_token: credential.refresh, resource: RESOURCE }), signal);
	// Preserve the base generic credential format; it is not an account-verified
	// preview registration and must never be promoted without a fresh sign-in.
	return credentialFromTokenResponse(token, clientId, false);
}

/** OpenAI identifies each installation ("agent host") by a stable URI such as `urn:uuid:<uuid>`. */
function agentHostId(deviceId: string | undefined): string {
	if (!deviceId || !UUID_PATTERN.test(deviceId)) {
		throw new Error("Sign in with ChatGPT requires a device ID (UUID) for this installation");
	}
	return `urn:uuid:${deviceId.toLowerCase()}`;
}

async function registerOpenAIChatGPT(
	interaction: ProviderAuthInteraction,
	options?: LoginOptions,
): Promise<ChatGPTPlanSignIn> {
	interaction.signal.throwIfAborted();
	const hostId = agentHostId(options?.getDeviceId?.());
	const { verifier, challenge } = await generatePKCE();
	const state = randomValue();
	const nonce = randomValue();
	// Without this server, the browser's callback would reach whatever else holds the port (another
	// pending login or the Codex CLI), which rejects it as a state mismatch. Fail with a clear error instead.
	const callback = await startCallbackServer(state).catch((error: unknown) => {
		if (!(error instanceof Error && "code" in error && error.code === "EADDRINUSE")) throw error;
		throw new Error(
			`Port ${CALLBACK_PORT} is in use, probably by an unfinished login in another pi session or by the Codex CLI. Cancel that login and try again.`,
		);
	});

	const signal = AbortSignal.any([interaction.signal, AbortSignal.timeout(5 * 60_000)]);
	const manualAbort = new AbortController();
	// Host notification/prompt can throw or ignore cancellation. Own the
	// callback listener and bound its lifetime independently of the host UI.
	void callback.result.catch(() => {});
	let rejectAbort!: () => void;
	const aborted = new Promise<never>((_resolve, reject) => {
		rejectAbort = () => reject(new Error("Login cancelled or timed out"));
		signal.addEventListener("abort", rejectAbort, { once: true });
		if (signal.aborted) rejectAbort();
	});
	void aborted.catch(() => {});
	try {
		signal.throwIfAborted();
		const authorizationUrl = new URL(AUTHORIZE_URL);
		authorizationUrl.search = new URLSearchParams({
			client_id: DYNAMIC_CLIENT_ID,
			agent_name_hint: options?.agentName ?? AGENT_NAME_HINT,
			ext_agent_host_id: hostId,
			response_type: "code",
			redirect_uri: REDIRECT_URI,
			resource: RESOURCE,
			scope: SCOPE,
			state,
			code_challenge: challenge,
			code_challenge_method: "S256",
			nonce,
		}).toString();
		interaction.notify({
			type: "auth_url",
			url: authorizationUrl.toString(),
			instructions:
				"Complete sign-in in your browser. If the callback does not complete, paste the final redirect URL here.",
		});
		signal.throwIfAborted();
		const manualCode = Promise.resolve().then(() => interaction.prompt({
			type: "manual_code",
			message: "Complete login in your browser, or paste the final redirect URL here:",
			placeholder: REDIRECT_URI,
			signal: AbortSignal.any([manualAbort.signal, signal]),
		})).then((input) => authorizationResultFromManualInput(input, state));
		const result = await Promise.race([callback.result, manualCode, aborted]);
		signal.throwIfAborted();
		interaction.notify({ type: "progress", message: "Exchanging authorization code for tokens..." });
		return await exchangeAuthorizationCode(result.code, verifier, result.clientId, nonce, hostId, signal);
	} catch (error) {
		if (signal.aborted) throw new Error("Login cancelled or timed out");
		throw error;
	} finally {
		signal.removeEventListener("abort", rejectAbort);
		manualAbort.abort();
		callback.server.close();
		// Close idle browser preconnects as well as the listener, so later
		// authorizations cannot reach a stale callback on the same port.
		callback.server.closeAllConnections();
	}
}

/** Returning sign-in uses an issued client; sensitive hints never enter generic auth URL events. */
const reauthorizeOpenAIChatGPTPlan: ChatGPTReauthorizePlan = async (registration, interaction, requestPlanConsent = false) => {
	interaction.signal.throwIfAborted();
	const { issuer, subject, clientId, hostId, email, idTokenHint } = registration;
	if (issuer !== ISSUER || !subject.trim() || !clientId.trim() || clientId === DYNAMIC_CLIENT_ID ||
		!hostId.startsWith("urn:uuid:") || !UUID_PATTERN.test(hostId.slice(9)) ||
		(idTokenHint !== undefined && (!idTokenHint || Buffer.byteLength(idTokenHint) > MAX_ID_TOKEN_BYTES))) {
		throw new Error("Invalid ChatGPT returning registration");
	}
	const { verifier, challenge } = await generatePKCE();
	const state = randomValue();
	const nonce = randomValue();
	const signal = AbortSignal.any([interaction.signal, AbortSignal.timeout(5 * 60_000)]);
	const callback = await startCallbackServer(state, clientId);
	void callback.result.catch(() => {});
	let rejectAbort!: () => void;
	const aborted = new Promise<never>((_resolve, reject) => {
		rejectAbort = () => reject(new Error("ChatGPT reauthorization cancelled"));
		signal.addEventListener("abort", rejectAbort, { once: true });
		if (signal.aborted) rejectAbort();
	});
	void aborted.catch(() => {});
	try {
		const url = new URL(AUTHORIZE_URL);
		url.search = new URLSearchParams({
			client_id: clientId, ext_agent_host_id: hostId, response_type: "code", redirect_uri: REDIRECT_URI,
			resource: RESOURCE, scope: SCOPE, state, nonce, code_challenge: challenge, code_challenge_method: "S256",
			...(idTokenHint === undefined ? {} : { id_token_hint: idTokenHint }),
			...(email ? { login_hint: email } : {}),
			...(requestPlanConsent ? { prompt: "consent" } : {}),
		}).toString();
		// Only the trusted local handoff receives the full URL. Do not copy it
		// into a generic notification or use manual-code prompts with a hint.
		await Promise.race([
			Promise.resolve().then(() => interaction.openProtectedBrowser(url, signal)).catch(() => {
				throw new Error("Could not open protected ChatGPT sign-in browser");
			}),
			aborted,
		]);
		const result = await Promise.race([callback.result, aborted]);
		signal.throwIfAborted();
		interaction.notifyProgress?.("Validating returning ChatGPT account");
		const outcome = await exchangeAuthorizationCode(result.code, verifier, clientId, nonce, hostId, signal);
		const verified = outcome.status === "connected" ? outcome.credential : outcome.registration;
		// Code exchange requires the fresh nonce and verified audience. Only
		// then compare the verified subject of the returning account.
		if (verified.subject !== subject || verified.clientId !== clientId || verified.hostId !== hostId) {
			throw new Error("Returning ChatGPT account identity mismatch");
		}
		return outcome;
	} finally {
		signal.removeEventListener("abort", rejectAbort);
		callback.server.close();
		callback.server.closeAllConnections();
	}
};

function requireConnected(outcome: ChatGPTPlanSignIn): OAuthCredential {
	if (outcome.status !== "connected") throw new Error(`OpenAI OAuth grant did not include ${DIRECT_TOKEN_SCOPE} and resource.invoke`);
	return outcome.credential;
}
const reauthorizeOpenAIChatGPT: ChatGPTReauthorize = async (registration, interaction) =>
	requireConnected(await reauthorizeOpenAIChatGPTPlan(registration, interaction));

const strictChatGPTPlanAuth: OAuthAuth = {
	name: "OpenAI (ChatGPT subscription)",
	isSubscription: true,
	loginLabel: "Sign in with ChatGPT",
	login: async (interaction, options) => requireConnected(await registerOpenAIChatGPT(interaction, options)),
	refresh: refreshAccessToken,
	async toAuth(credential) {
		storedRegistration(credential);
		return { apiKey: credential.access };
	},
};

export const openaiChatGPTOAuth: ChatGPTPlanOAuth = {
	...strictChatGPTPlanAuth,
	strictAuth: strictChatGPTPlanAuth,
	reauthorize: reauthorizeOpenAIChatGPT,
	registerPlan: registerOpenAIChatGPT,
	reauthorizePlan: reauthorizeOpenAIChatGPTPlan,
	refresh: (credential, signal) => isLegacyGenericCredential(credential)
		? refreshLegacyGenericCredential(credential, signal) : strictChatGPTPlanAuth.refresh(credential, signal),
	async toAuth(credential) {
		if (isLegacyGenericCredential(credential)) {
			legacyClientId(credential);
			return { apiKey: credential.access };
		}
		return strictChatGPTPlanAuth.toAuth(credential);
	},
};
