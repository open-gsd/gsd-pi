/**
 * Explicit ChatGPT subscription account store and catalog. Deliberately separate
 * from auth.json and the generic OpenAI/Codex model registries: connecting an
 * account here never changes paid API-key resolution or enables a login menu.
 * The future host must opt into this mode and consume only account-bound data.
 */
import {
	createAssistantMessageEventStream, normalizeContext, type AssistantMessageEventStream,
	type AssistantMessage, type Model, type ChatGPTRegistration, type ChatGPTReturningInteraction, type ChatGPTReauthorize, type ChatGPTPlanSignIn, type ChatGPTRegisterPlan, type ChatGPTReauthorizePlan, type Context, type LoginOptions, type OAuthAuth, type OAuthCredential, type ProviderAuthInteraction,
} from "@gsd/pi-ai";
import { openaiProvider, registerChatGPTPlan, reauthorizeChatGPTPlan } from "@gsd/pi-ai/providers/openai";
import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { getAgentDir } from "../config.js";
import type { AuthStorageBackend } from "./auth-storage.js";
import { AtomicChatGPTStorage } from "./siwc-storage.js";

const ISSUER = "https://auth.openai.com";
const CATALOG = "https://api.openai.com/v1/models";
const RESPONSES = "https://api.openai.com/v1/responses";
const MAX_CATALOG_BYTES = 2 * 1024 * 1024;
const INVALID = "Invalid ChatGPT account storage; reconnect only after recovery";

// Node 22's fetch declarations omit the Fetch API cache option even though
// the runtime supports it. Keep the no-store contract explicit and typed.
type ChatGPTTransport = (input: Parameters<typeof fetch>[0], init?: RequestInit & { cache?: "no-store" }) => ReturnType<typeof fetch>;

interface Account {
	id: string;
	registration?: Omit<ChatGPTRegistration, "idTokenHint">;
	credential?: OAuthCredential;
	planUsage?: "disabled";
	revocation?: { status: "revoking" | "confirmed" | "unconfirmed"; operation: string; startedAt: number };
}
type ConnectedAccount = Account & { credential: OAuthCredential };
interface State {
	version: 1;
	epoch: string;
	active: string | null;
	accounts: Account[];
}
export interface ChatGPTAccountInfo {
	id: string;
	label: string;
	connected: boolean;
	planUsage?: "disabled";
	revocation?: "revoking" | "confirmed" | "unconfirmed";
}
export interface ChatGPTCatalog {
	accountId: string;
	epoch: string;
	models: ReadonlyArray<{ slug: string; displayName: string }>;
}

function nonempty(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}
function registrationId(credential: OAuthCredential): string {
	if (credential.type !== "oauth" || credential.issuer !== ISSUER ||
		!nonempty(credential.subject) || !nonempty(credential.clientId) || credential.clientId === "dynamic_agent_client" ||
		!nonempty(credential.hostId) || !/^urn:uuid:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(credential.hostId) ||
		!nonempty(credential.idToken) || !nonempty(credential.idTokenNonce) ||
		!nonempty(credential.access) || !nonempty(credential.refresh) ||
		!Number.isFinite(credential.expires) ||
		!Array.isArray(credential.scopes) || !credential.scopes.includes("chatgpt.tokens.use.direct") ||
		!credential.scopes.includes("resource.invoke")) throw new Error(INVALID);
	return createHash("sha256").update(JSON.stringify([
		credential.issuer, credential.subject, credential.clientId, credential.hostId,
	])).digest("hex");
}
function identityId(registration: Omit<ChatGPTRegistration, "idTokenHint">): string {
	if (registration.issuer !== ISSUER || !nonempty(registration.subject) ||
		!nonempty(registration.clientId) || registration.clientId === "dynamic_agent_client" ||
		!nonempty(registration.hostId) || !/^urn:uuid:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(registration.hostId)) throw new Error(INVALID);
	return createHash("sha256").update(JSON.stringify([
		registration.issuer, registration.subject, registration.clientId, registration.hostId,
	])).digest("hex");
}
function registrationFromCredential(credential: OAuthCredential): Omit<ChatGPTRegistration, "idTokenHint"> {
	registrationId(credential);
	return {
		issuer: credential.issuer as string, subject: credential.subject as string,
		clientId: credential.clientId as string, hostId: credential.hostId as string,
		...(nonempty(credential.email) ? { email: credential.email } : {}),
	};
}
function registrationFor(account: Account): Omit<ChatGPTRegistration, "idTokenHint"> {
	// Legacy stage records have only connected credentials; migrate on write.
	const registration = account.registration ?? (account.credential && registrationFromCredential(account.credential));
	if (!registration || identityId(registration) !== account.id ||
		(account.credential && registrationId(account.credential) !== account.id)) throw new Error(INVALID);
	return { issuer: registration.issuer, subject: registration.subject,
		clientId: registration.clientId, hostId: registration.hostId,
		...(nonempty(registration.email) ? { email: registration.email } : {}) };
}
function revocationPending(account: Account): boolean {
	return account.revocation?.status === "revoking" && Date.now() - account.revocation.startedAt < 60_000;
}

function accountFromOutcome(outcome: ChatGPTPlanSignIn): Account {
	if (outcome.status === "connected") {
		const registration = registrationFromCredential(outcome.credential);
		return { id: identityId(registration), registration, credential: outcome.credential };
	}
	const id = identityId(outcome.registration);
	// Copy only immutable identity fields; never persist opaque tokens or hints.
	const registration = registrationFor({ id, registration: outcome.registration });
	return { id, registration, planUsage: "disabled" };
}

function empty(): State {
	return { version: 1, epoch: randomUUID(), active: null, accounts: [] };
}
function parse(content: string | undefined): State {
	if (!content || content === "{}") return empty();
	try {
		const state = JSON.parse(content) as State;
		if (state.version !== 1 || !nonempty(state.epoch) ||
			(state.active !== null && !nonempty(state.active)) || !Array.isArray(state.accounts)) throw new Error();
		const ids = new Set<string>();
		for (const account of state.accounts) {
			if (!account || ids.has(account.id)) throw new Error();
			registrationFor(account);
			if (account.planUsage !== undefined && (account.planUsage !== "disabled" || account.credential)) throw new Error();
			if (account.revocation && (!["revoking", "confirmed", "unconfirmed"].includes(account.revocation.status) ||
				!nonempty(account.revocation.operation) || !Number.isFinite(account.revocation.startedAt) || account.credential)) throw new Error();
			ids.add(account.id);
		}
		if (state.active !== null && !state.accounts.some((account) => account.id === state.active && account.credential)) throw new Error();
		return state;
	} catch {
		throw new Error(INVALID);
	}
}
function accountInfo(account: Account): ChatGPTAccountInfo {
	const registration = registrationFor(account);
	const revocation = account.revocation?.status === "revoking" && !revocationPending(account) ? "unconfirmed" : account.revocation?.status;
	return { id: account.id, label: `${registration.email ?? "ChatGPT account"} · ${account.id.slice(0, 8)}`,
		connected: account.credential !== undefined,
		...(account.planUsage ? { planUsage: account.planUsage } : {}), ...(revocation ? { revocation } : {}) };
}
function activeAccount(state: State): ConnectedAccount {
	const account = state.accounts.find(({ id }) => id === state.active);
	if (!account?.credential) throw new Error("No ChatGPT subscription account selected");
	return account as ConnectedAccount;
}
async function readCatalog(response: Response): Promise<ChatGPTCatalog["models"]> {
	// Never surface response bodies or tokens in errors.
	if (!response.ok || !response.body) {
		await response.body?.cancel();
		throw new Error("ChatGPT model catalog unavailable");
	}
	const reader = response.body.getReader();
	const chunks: Uint8Array[] = [];
	let size = 0;
	try {
		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > MAX_CATALOG_BYTES) {
				await reader.cancel();
				throw new Error("ChatGPT model catalog too large");
			}
			chunks.push(value);
		}
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { models?: unknown };
		if (!Array.isArray(body.models)) throw new Error();
		const seen = new Set<string>();
		const result: Array<{ slug: string; displayName: string }> = [];
		for (const row of body.models) {
			if (!row || typeof row.visibility !== "string") throw new Error();
			if (row.visibility !== "list") continue;
			if (!nonempty(row.slug) || row.slug.length > 256 || !nonempty(row.display_name) ||
				row.display_name.length > 512 || seen.has(row.slug)) throw new Error();
			seen.add(row.slug);
			result.push({ slug: row.slug, displayName: row.display_name });
		}
		return result;
	} catch {
		throw new Error("Invalid ChatGPT model catalog");
	} finally {
		reader.releaseLock();
	}
}

const SAFE_ERROR_CODES = new Set([
	"subscription_sharing_user_not_eligible", "subscription_sharing_usage_limit_exceeded",
	"subscription_sharing_usage_unavailable", "subscription_sharing_unsupported_capability",
	"subscription_sharing_route_not_supported", "subscription_sharing_invalid_user",
	"chatpass_v2_scope_not_authorized", "chatpass_v2_invalid_authorization_context",
	"subscription_sharing_user_unavailable",
]);

async function safeAdmissionDiagnostic(response: Response): Promise<string> {
	const fields = [`HTTP ${response.status}`];
	const id = response.headers.get("x-request-id");
	if (id && /^req_[a-zA-Z0-9_-]{1,128}$/.test(id)) fields.push(`request ${id}`);
	const reader = response.body?.getReader();
	if (!reader) return fields.join("; ");
	try {
		const chunks: Uint8Array[] = [];
		let size = 0;
		while (true) {
			const { value, done } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > 64 * 1024) { await reader.cancel(); return fields.join("; "); }
			chunks.push(value);
		}
		const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		if (body && typeof body === "object" && body.error && typeof body.error === "object") {
			fields.push("Responses error");
			const code = body.error.code;
			if (SAFE_ERROR_CODES.has(code)) {
				fields.push(code);
				if (code === "subscription_sharing_usage_limit_exceeded") fields.push("Review ChatGPT usage at https://chatgpt.com/settings/usage");
			}
			// Only known field identifiers, no arbitrary provider text or credentials.
			if (typeof body.error.param === "string" && /^(input|model|tools|service_tier|reasoning|store|stream)([.][a-z_]{1,24})?$/.test(body.error.param)) {
				fields.push(`field ${body.error.param}`);
			}
		} else if (body && typeof body === "object" && "detail" in body) {
			fields.push("direct admission detail");
		}
	} catch { /* untrusted diagnostic remains suppressed */ }
	finally { reader.releaseLock(); }
	return fields.join("; ");
}

export class ChatGPTAccounts {
	private issuedCatalogs = new WeakMap<ChatGPTCatalog, { slugs: ReadonlySet<string>; tokenHash: string }>();
	private catalogGeneration = 0;

	private readonly oauth: OAuthAuth;
	private readonly registerOutcome: ChatGPTRegisterPlan;
	private readonly reauthorizeOutcome: ChatGPTReauthorizePlan;

	constructor(
		private readonly backend: AuthStorageBackend = new AtomicChatGPTStorage(join(getAgentDir(), "chatgpt-accounts.json")),
		oauth?: OAuthAuth,
		private readonly transport: ChatGPTTransport = globalThis.fetch,
		reauthorize?: ChatGPTReauthorize,
		registerOutcome?: ChatGPTRegisterPlan,
		reauthorizeOutcome?: ChatGPTReauthorizePlan,
	) {
		this.oauth = oauth ?? openaiProvider().auth.oauth!;
		this.registerOutcome = registerOutcome ?? (oauth ? async (interaction, options) => ({
			status: "connected", credential: await oauth.login(interaction, options),
		}) : registerChatGPTPlan);
		this.reauthorizeOutcome = reauthorizeOutcome ?? (reauthorize ? async (registration, interaction) => ({
			status: "connected", credential: await reauthorize(registration, interaction),
		}) : reauthorizeChatGPTPlan);
	}

	async snapshot(signal?: AbortSignal): Promise<{ active: string | null; accounts: ChatGPTAccountInfo[] }> {
		return this.backend.withLockAsync(async (content) => {
			const state = parse(content);
			return { result: { active: state.active, accounts: state.accounts.map(accountInfo) } };
		}, { signal });
	}

	/** New registration only. Reauthentication with an issued ID is a separate lifecycle operation. */
	async connect(interaction: ProviderAuthInteraction, options: LoginOptions): Promise<ChatGPTAccountInfo> {
		const signal = interaction.signal;
		const initialEpoch = await this.backend.withLockAsync(async (content) => {
			const state = parse(content);
			// Initialize the epoch durably even on first use; detect logout/account changes during flow.
			return { result: state.epoch, next: JSON.stringify(state) };
		}, { signal });
		const deviceId = options.getDeviceId?.();
		const account = accountFromOutcome(await this.registerOutcome(interaction, { ...options, getDeviceId: () => deviceId ?? "" }));
		signal.throwIfAborted();
		const id = account.id;
		if (account.registration?.hostId !== `urn:uuid:${deviceId?.toLowerCase()}`) throw new Error("ChatGPT registration belongs to another installation");
		return this.backend.withLockAsync(async (content) => {
			const state = parse(content);
			if (state.epoch !== initialEpoch) throw new Error("ChatGPT account selection changed; connect again");
			if (state.accounts.some((entry) => entry.id === id)) throw new Error("Registration already exists; use reconnect");
			state.accounts.push(account);
			// Explicit selection of subscription mode is independent of connecting an account.
			state.epoch = randomUUID();
			return { result: accountInfo(account), next: JSON.stringify(state) };
		}, { signal });
	}

	async select(accountId: string | null, signal?: AbortSignal): Promise<void> {
		await this.backend.withLockAsync(async (content) => {
			const state = parse(content);
			if (accountId !== null && !state.accounts.some(({ id, credential }) => id === accountId && credential)) throw new Error("ChatGPT account is not connected");
			state.active = accountId;
			state.epoch = randomUUID();
			return { result: undefined, next: JSON.stringify(state) };
		}, { signal });
	}

	/** Reconnect the same issued client. No generic URL event is ever emitted. */
	async reconnect(accountId: string, interaction: ChatGPTReturningInteraction, options: LoginOptions): Promise<ChatGPTAccountInfo> {
		return this.reconnectRegistration(accountId, interaction, options, false);
	}

	/** Explicit user action only; ordinary sign-in never forces consent. */
	async enablePlanUsage(accountId: string, interaction: ChatGPTReturningInteraction, options: LoginOptions): Promise<ChatGPTAccountInfo> {
		return this.reconnectRegistration(accountId, interaction, options, true);
	}

	private async reconnectRegistration(accountId: string, interaction: ChatGPTReturningInteraction, options: LoginOptions, requestPlanConsent: boolean): Promise<ChatGPTAccountInfo> {
		const signal = interaction.signal;
		const session = await this.backend.withLockAsync(async (content) => {
			const state = parse(content);
			const account = state.accounts.find(({ id }) => id === accountId);
			if (!account || revocationPending(account)) throw new Error("ChatGPT registration unavailable for reconnect");
			if (requestPlanConsent && account.planUsage !== "disabled") throw new Error("ChatGPT plan usage is not awaiting explicit consent");
			const registration = registrationFor(account);
			if (registration.hostId !== `urn:uuid:${options.getDeviceId?.()?.toLowerCase()}`) throw new Error("ChatGPT registration belongs to another installation");
			return { result: { epoch: state.epoch, registration: {
				...registration, ...(nonempty(account.credential?.idToken) ? { idTokenHint: account.credential.idToken } : {}),
			} } };
		}, { signal });
		const returned = accountFromOutcome(await this.reauthorizeOutcome(session.registration, interaction, requestPlanConsent));
		signal.throwIfAborted();
		if (returned.id !== accountId) throw new Error("Returning ChatGPT account identity mismatch");
		return this.backend.withLockAsync(async (content) => {
			const state = parse(content);
			const account = state.accounts.find(({ id }) => id === accountId);
			if (!account || state.epoch !== session.epoch || revocationPending(account)) {
				throw new Error("ChatGPT account selection changed; connect again");
			}
			account.registration = returned.registration;
			if (returned.credential) {
				account.credential = returned.credential;
				delete account.planUsage;
			} else {
				delete account.credential;
				account.planUsage = "disabled";
				if (state.active === accountId) state.active = null;
			}
			delete account.revocation;
			state.epoch = randomUUID();
			return { result: accountInfo(account), next: JSON.stringify(state) };
		}, { signal });
	}

	/**
	 * Block and clear local secrets before remote revocation. Keep only the
	 * immutable issued registration and a non-secret attempt marker on disk.
	 * A crash leaves a disconnected, unconfirmed registration, never usable
	 * tokens; only this bounded operation holds the old refresh token in memory.
	 */
	async signOut(accountId: string, signal: AbortSignal): Promise<{ remoteRevocationConfirmed: boolean }> {
		const operation = randomUUID();
		const revoke = await this.backend.withLockAsync<{ token: string | undefined; clientId: string; confirmed: boolean }>(async (content) => {
			const state = parse(content);
			const account = state.accounts.find(({ id }) => id === accountId);
			if (!account) throw new Error("Unknown ChatGPT account");
			if (!account.credential) {
				if (revocationPending(account)) throw new Error("ChatGPT sign-out already pending");
				return { result: { token: undefined, clientId: registrationFor(account).clientId,
					confirmed: account.revocation?.status === "confirmed" } };
			}
			const registration = registrationFor(account);
			const token = account.credential.refresh;
			account.registration = registration;
			delete account.credential;
			account.revocation = { status: "revoking", operation, startedAt: Date.now() };
			if (state.active === accountId) state.active = null;
			state.epoch = randomUUID();
			return { result: { token, clientId: registration.clientId, confirmed: false }, next: JSON.stringify(state) };
		}, { signal });
		this.issuedCatalogs = new WeakMap();
		this.catalogGeneration++;
		if (!revoke.token) return { remoteRevocationConfirmed: revoke.confirmed };
		let confirmed = false;
		try {
			confirmed = await this.revokeRemote(revoke.token, revoke.clientId, signal);
		} catch { /* local tokens are already gone; remote result unconfirmed */ }
		await this.backend.withLockAsync(async (content) => {
			const state = parse(content);
			const account = state.accounts.find(({ id }) => id === accountId);
			if (!account || account.revocation?.operation !== operation || account.credential) return { result: undefined };
			account.revocation.status = confirmed ? "confirmed" : "unconfirmed";
			return { result: undefined, next: JSON.stringify(state) };
		});
		return { remoteRevocationConfirmed: confirmed };
	}

	private async revokeRemote(token: string, clientId: string, signal: AbortSignal): Promise<boolean> {
		const discovery = await this.transport(`${ISSUER}/.well-known/openid-configuration`, {
			method: "GET", headers: { Accept: "application/json" }, redirect: "error", cache: "no-store",
			signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
		});
		if (!discovery.ok || !discovery.body) { await discovery.body?.cancel(); return false; }
		const reader = discovery.body.getReader();
		const chunks: Uint8Array[] = [];
		let size = 0;
		try {
			for (;;) {
				const { value, done } = await reader.read();
				if (done) break;
				size += value.byteLength;
				if (size > 64 * 1024) { await reader.cancel(); return false; }
				chunks.push(value);
			}
		} finally { reader.releaseLock(); }
		const metadata = JSON.parse(Buffer.concat(chunks).toString("utf8"));
		if (metadata?.issuer !== ISSUER || !nonempty(metadata.revocation_endpoint)) return false;
		const endpoint = new URL(metadata.revocation_endpoint);
		if (endpoint.origin !== ISSUER || endpoint.username || endpoint.password || endpoint.search || endpoint.hash) return false;
		for (let attempt = 0; attempt < 3; attempt++) {
			signal.throwIfAborted();
			try {
				const response = await this.transport(endpoint.toString(), {
					method: "POST",
					headers: { "Content-Type": "application/x-www-form-urlencoded" },
					body: new URLSearchParams({ token, token_type_hint: "refresh_token", client_id: clientId }),
					redirect: "error", cache: "no-store", signal: AbortSignal.any([signal, AbortSignal.timeout(5_000)]),
				});
				await response.body?.cancel();
				if (response.status === 200) return true;
				if (response.status < 500) return false;
			} catch { if (signal.aborted) return false; }
			if (attempt < 2) await new Promise<void>((resolve) => setTimeout(resolve, 100 * 2 ** attempt));
		}
		return false;
	}

	/** Local disconnection only, not remote sign-out/revocation. */
	async forgetLocal(accountId: string, signal?: AbortSignal): Promise<void> {
		await this.backend.withLockAsync(async (content) => {
			const state = parse(content);
			state.accounts = state.accounts.filter(({ id }) => id !== accountId);
			if (state.active === accountId) state.active = null;
			state.epoch = randomUUID();
			return { result: undefined, next: JSON.stringify(state) };
		}, { signal });
	}

	private async resolveSession(signal: AbortSignal, expected?: Pick<ChatGPTCatalog, "accountId" | "epoch">) {
		signal.throwIfAborted();
		// Once token refresh begins, persist rotation even if the caller cancels.
		// Refresh and commit under the existing cross-process auth lock.
		return this.backend.withLockAsync(async (content) => {
			signal.throwIfAborted();
			const state = parse(content);
			const account = activeAccount(state);
			if (expected && (expected.accountId !== account.id || expected.epoch !== state.epoch)) {
				throw new Error("ChatGPT account selection changed; refresh catalog");
			}
			let next: string | undefined;
			if (account.credential.expires <= Date.now() + 5 * 60_000) {
				const credential = await this.oauth.refresh(account.credential, AbortSignal.timeout(15_000));
				if (registrationId(credential) !== account.id || credential.expires <= Date.now()) {
					throw new Error("ChatGPT refresh did not preserve the selected account");
				}
				account.credential = credential;
				next = JSON.stringify(state);
			}
			return { result: { id: account.id, epoch: state.epoch, credential: account.credential }, next };
		});
	}

	async catalog(signal: AbortSignal): Promise<ChatGPTCatalog> {
		// Invalidate older entitlement snapshots even if refresh fails.
		const generation = ++this.catalogGeneration;
		this.issuedCatalogs = new WeakMap();
		const session = await this.resolveSession(signal);
		signal.throwIfAborted();
		const auth = await this.oauth.toAuth(session.credential);
		if (!nonempty(auth.apiKey) || auth.apiKey !== session.credential.access || auth.apiKey.startsWith("sk-")) throw new Error("Invalid ChatGPT subscription auth");
		await this.assertCurrentCatalog({ accountId: session.id, epoch: session.epoch }, signal);
		const response = await this.transport(CATALOG, {
			method: "GET",
			headers: { Authorization: `Bearer ${auth.apiKey}`, Accept: "application/json" },
			redirect: "error", cache: "no-store",
			signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
		}).catch(() => { throw new Error("ChatGPT model catalog unavailable"); });
		const models = await readCatalog(response);
		const result = Object.freeze({ accountId: session.id, epoch: session.epoch,
			models: Object.freeze(models.map((model) => Object.freeze(model))) });
		await this.assertCurrentCatalog(result, signal);
		if (generation !== this.catalogGeneration) throw new Error("ChatGPT catalog refresh superseded");
		this.issuedCatalogs.set(result, { slugs: new Set(models.map(({ slug }) => slug)),
			tokenHash: createHash("sha256").update(auth.apiKey).digest("hex") });
		return result;
	}

	/** Selected model metadata for the dedicated agent loop; not a generic provider registration. */
	async modelForSelection(catalog: ChatGPTCatalog, slug: string, signal: AbortSignal): Promise<Model<"openai-responses">> {
		if (!this.issuedCatalogs.get(catalog)?.slugs.has(slug)) throw new Error("Model is not in this ChatGPT account's issued catalog");
		await this.assertCurrentCatalog(catalog, signal);
		const known = openaiProvider().getModels().find((model) => model.id === slug && model.api === "openai-responses" &&
			model.provider === "openai" && model.baseUrl === "https://api.openai.com/v1");
		if (!known) throw new Error("ChatGPT model capabilities are not known; update model metadata");
		return { ...known, name: catalog.models.find((entry) => entry.slug === slug)!.displayName,
			headers: undefined, providerOptions: undefined, samplingParams: undefined, samplingParamsByThinkingLevel: undefined,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } };
	}

	/**
	 * Explicit subscription inference entry point. It is not registered in the
	 * generic routing chain. Only an unmodified catalog issued by this instance
	 * for the selected registration can authorize a model; unknown capabilities
	 * fail closed, never substitute a legacy Codex or paid API-key model.
	 */
	async streamSelected(catalog: ChatGPTCatalog, slug: string, context: Context, signal: AbortSignal): Promise<AssistantMessageEventStream> {
		const issued = this.issuedCatalogs.get(catalog);
		if (!issued?.slugs.has(slug)) throw new Error("Model is not in this ChatGPT account's issued catalog");
		const provider = openaiProvider();
		const model = await this.modelForSelection(catalog, slug, signal);
		const session = await this.resolveSession(signal, catalog);
		const auth = await this.oauth.toAuth(session.credential);
		if (!nonempty(auth.apiKey) || auth.apiKey !== session.credential.access || auth.apiKey.startsWith("sk-")) {
			throw new Error("Invalid ChatGPT subscription auth");
		}
		const token = auth.apiKey;
		if (issued.tokenHash !== createHash("sha256").update(token).digest("hex")) {
			this.issuedCatalogs.delete(catalog);
			throw new Error("ChatGPT token changed; refresh account catalog");
		}
		await this.assertCurrentCatalog(catalog, signal);

		// Freeze endpoint/model and supply only subscription token. Caller
		// cannot provide request overrides, transport, headers, API key, model
		// object, sampling params or fallback policy.
		const sessionAbort = new AbortController();
		const effectiveSignal = AbortSignal.any([signal, sessionAbort.signal]);
		let dispatched = false;
		let admissionDiagnostic: string | undefined;
		const guardedFetch: typeof fetch = async (input, init) => {
			effectiveSignal.throwIfAborted();
			const request = new Request(input, init);
			if (request.url !== RESPONSES || request.method !== "POST" ||
				request.headers.get("authorization") !== `Bearer ${token}`) {
				throw new Error("ChatGPT subscription transport rejected unexpected request");
			}
			const body = await request.text();
			const requestSignal = AbortSignal.any([effectiveSignal, request.signal, AbortSignal.timeout(10 * 60_000)]);
			requestSignal.throwIfAborted();
			const payload = JSON.parse(body);
			if (!payload || payload.model !== slug || payload.stream !== true || payload.store !== false ||
				["previous_response_id", "background", "service_tier", "max_output_tokens", "temperature",
					"prompt_cache_retention", "prompt_cache_options"].some((key) => key in payload)) {
				throw new Error("ChatGPT subscription transport rejected unexpected payload");
			}
			// Start transport while the cross-process lock still validates the
			// epoch. A concurrent selection can abort an already-started request,
			// but cannot initiate an additional request using a stale selection.
			const started = await this.backend.withLockAsync(async (content) => {
				requestSignal.throwIfAborted();
				const state = parse(content);
				const account = activeAccount(state);
				if (state.active !== catalog.accountId || state.epoch !== catalog.epoch ||
					account.credential.access !== token || dispatched || !this.issuedCatalogs.get(catalog)?.slugs.has(slug)) {
					throw new Error("ChatGPT request no longer authorized");
				}
				dispatched = true;
				const response = this.transport(RESPONSES, {
					method: "POST", body,
					headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "text/event-stream" },
					redirect: "error", cache: "no-store", signal: requestSignal,
				});
				void response.catch(() => {});
				return { result: { response } };
			}, { signal: requestSignal });
			const response = await started.response;
			requestSignal.throwIfAborted();
			if (!response.ok) {
				if ([401, 403, 429].includes(response.status)) {
					this.issuedCatalogs = new WeakMap();
					this.catalogGeneration++;
				}
				admissionDiagnostic = await safeAdmissionDiagnostic(response);
				throw new Error("ChatGPT subscription request was rejected");
			}
			return response;
		};
		const output = createAssistantMessageEventStream();
		let finished = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const checkSelection = () => {
			timer = setTimeout(async () => {
				if (finished) return;
				try {
					await this.assertCurrentCatalog(catalog, effectiveSignal);
					if (!finished) checkSelection();
				} catch {
					sessionAbort.abort();
				}
			}, 250);
		};
		checkSelection();
		const failure = (reason: "error" | "aborted"): AssistantMessage => ({
			role: "assistant", content: [], api: model.api, provider: model.provider, model: slug,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: reason, errorMessage: reason === "aborted" ? "ChatGPT account selection changed or request cancelled" :
				`ChatGPT subscription request failed; no alternate provider was used${admissionDiagnostic ? ` (${admissionDiagnostic})` : ""}`, timestamp: Date.now(),
		});
		void (async () => {
			try {
				const source = provider.streamSimple(model, normalizeContext(context), {
					apiKey: token, fetch: guardedFetch, signal: effectiveSignal, cacheRetention: "none", maxRetries: 0,
				});
				for await (const event of source) {
					effectiveSignal.throwIfAborted();
					await this.assertCurrentCatalog(catalog, effectiveSignal);
					// Never forward arbitrary provider error text that might contain credentials.
					if (event.type === "error") throw new Error("ChatGPT subscription request failed");
					// The provider mutates shared partial messages while streaming.
					// Snapshot each event so an already-forwarded object cannot
					// acquire stale content after account change.
					output.push(structuredClone(event));
					if (event.type === "done") return;
				}
				throw new Error("ChatGPT subscription stream ended without completion");
			} catch {
				const reason = effectiveSignal.aborted ? "aborted" : "error";
				output.push({ type: "error", reason, error: failure(reason) });
			} finally {
				finished = true;
				clearTimeout(timer);
				sessionAbort.abort();
				output.end();
			}
		})();
		return output;
	}

	/** Revalidate the selected registration before dispatch and while receiving catalog/inference results. */
	async assertCurrentCatalog(catalog: Pick<ChatGPTCatalog, "accountId" | "epoch">, signal?: AbortSignal): Promise<void> {
		await this.backend.withLockAsync(async (content) => {
			const state = parse(content);
			if (state.active !== catalog.accountId || state.epoch !== catalog.epoch) throw new Error("ChatGPT account selection changed; refresh catalog");
			return { result: undefined };
		}, { signal });
	}
}
