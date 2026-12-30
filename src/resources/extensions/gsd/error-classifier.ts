/**
 * Unified error classifier for provider/network/server errors.
 *
 * Consolidates patterns from:
 *  - isTransientNetworkError()  in preferences-models.ts
 *  - classifyProviderError()    in provider-error-pause.ts
 *
 * Single entry point: classifyError(errorMsg, retryAfterMs?)
 *
 * @see https://github.com/open-gsd/gsd-pi/issues/2577
 */

import { FOLDER_NOT_TRUSTED } from "@opengsd/contracts";
import { TOOL_SURFACE_NOT_READY, isTerminalToolSurfaceError } from "./tool-surface-readiness.js";

// ── ErrorClass discriminated union ──────────────────────────────────────────

export type ErrorClass =
  | { kind: "tool-schema";  retryAfterMs: 0 }
  | { kind: "network";      retryAfterMs: number }
  | { kind: "rate-limit";   retryAfterMs: number }
  | { kind: "server";       retryAfterMs: number }
  | { kind: "stream";       retryAfterMs: number }
  | { kind: "connection";   retryAfterMs: number }
  | { kind: "model-error" }
  | { kind: "unsupported-model" }
  | { kind: "permanent" }
  | { kind: "unknown" };

// ── RetryState ──────────────────────────────────────────────────────────────

export interface RetryState {
  networkRetryCount: number;
  consecutiveTransientCount: number;
  currentRetryModelId: string | undefined;
}

export function createRetryState(): RetryState {
  return { networkRetryCount: 0, consecutiveTransientCount: 0, currentRetryModelId: undefined };
}

export function resetRetryState(state: RetryState): void {
  state.networkRetryCount = 0;
  state.consecutiveTransientCount = 0;
  state.currentRetryModelId = undefined;
}

// ── Classification ──────────────────────────────────────────────────────────

const PERMANENT_RE = /auth|unauthorized|forbidden|invalid.*key|invalid.*api|billing|quota exceeded|account/i;
// Explicit provider billing/quota codes require account or budget changes, not
// backoff. HTTP 429 can carry these codes as well as transient throttling.
const HARD_BILLING_CODE = "(?:insufficient_quota|credit_balance_exhausted|(?:api_key|project|organization)_spend_limit_exceeded)";
// The Responses adapters expose either a structured code/type field in the
// HTTP error body, or a code-prefixed error (optionally "Error Code") from a
// failed streaming response.
const HARD_BILLING_CODE_RE = new RegExp(
  `(?:^\\s*(?:429[:\\s]+)?(?:Error Code\\s+)?${HARD_BILLING_CODE}(?:\\s*:|\\s*$)|"(?:code|type)"\\s*:\\s*"${HARD_BILLING_CODE}")`,
  "i",
);

export function isHardBillingError(errorMsg: string): boolean {
  return HARD_BILLING_CODE_RE.test(errorMsg);
}

// Include provider-specific quota-window phrasing like:
// - "You've hit your limit"
// - "You've reached your limit"
// - "usage limit" / "quota reached"
// - "out of extra usage"
const RATE_LIMIT_RE = /rate.?limit|too many requests|429|(?:hit|reached) your (?:\w+ )?limit|(?:usage|session|weekly|daily|monthly|quota) limit|(?:out of|from your) extra usage|claude\.ai\/settings\/usage|quota (?:reached|hit)|limit.*resets?/i;
// OpenRouter affordability-style quota errors should be treated as transient
// so core retry logic can lower maxTokens and continue in-session.
const AFFORDABILITY_RE = /requires more credits|can only afford|insufficient credits|not enough credits|fewer max_tokens/i;
// "Stream idle timeout", "partial response received", and WebSocket errors
// are emitted by SDK/harness transports for mid-stream disconnects.
// These indicate transient network-level interruptions.
// See: https://github.com/open-gsd/gsd-pi/issues/4558
// Provider "Request timed out." turn failures (e.g. "Provider error: : Request
// timed out.") are network-level interruptions, not terminal failures (#1944).
const NETWORK_RE = /network|ECONNRESET|ETIMEDOUT|ECONNREFUSED|socket hang up|web ?socket|fetch failed|connection.*reset|dns|unexpected eof|stream idle timeout|partial response received|stream ended without finish_reason|request timed out/i;
// Context overflow errors (context window/length exceeded) should be treated as server-class
// transient errors so auto-mode can retry with reduced budget or fall back to a larger-context model.
// See: https://github.com/open-gsd/gsd-pi/issues/4528
const SERVER_RE = /internal(?: server)?[ _-]?error|server[ _-]?error|500|502|503|overloaded|server_error|api_error|service.?unavailable|context (?:window|length) exceed|context window exceed/i;
// Provider adapters throw this when an upstream stop reason reaches Pi before
// the adapter knows how to map it. Keep the match scoped so plain "unknown"
// runtime errors still pause for inspection instead of being retried forever.
const PROVIDER_STOP_REASON_RE = /unhandled stop reason:\s*(?:abort|unknown)\b/i;
// ECONNRESET/ECONNREFUSED are in NETWORK_RE (same-model retry first).
const CONNECTION_RE = /terminated|\babort\b|connection.?(?:refused|error)|other side closed|EPIPE|network.?(?:is\s+)?unavailable|stream_exhausted(?:_without_result)?/i;
// Catch-all for V8 JSON.parse errors: all modern variants end with "in JSON at position \d+".
// This eliminates the need to enumerate every error message variant individually.
const STREAM_RE = /in JSON at position \d+|Unexpected end of JSON|SyntaxError.*JSON/i;
const RESET_DELAY_RE = /reset in (\d+)s/i;
const TOOL_SCHEMA_RE = /schema overload|consecutive tool validation failures/i;
// GSD tool-surface readiness abort (claude-code stream adapter): the workflow
// MCP server had not registered the Unit's required tools at SDK init. The
// server typically finishes connecting within seconds — same-model retry.
const TOOL_SURFACE_NOT_READY_RE = new RegExp(TOOL_SURFACE_NOT_READY, "i");
// Provider rejected the request shape for the selected model (400 bad request,
// grammar limits, etc.). Not transient — try a different model/fallback.
// Context-window 400s stay in SERVER_RE (checked earlier).
// Anthropic cache_control.ttl block-ordering 400s (#1709).
const MODEL_ERROR_RE =
  /\b400\b.*\binvalid argument\b|\binvalid argument\b.*\b400\b|grammar is too complex|\b400\b.*\binvalid params\b(?!.*context)|invalid json payload.*unknown name ["'](?:const|patternProperties)["']|input_schema: JSON schema is invalid|\b400\b.*\bcache_control\.ttl\b/i;
// Provider adapters throw "No API key for provider: X" at request time when a
// stored credential is expired or unrefreshable — selection-time hasAuth()
// passed, but no usable key materialized. This is exactly the condition
// fallback chains exist for, so route it through the model-error (fallback-
// attempting) branch instead of the terminal unknown pause (#1533).
// Genuine auth rejections (401 unauthorized, forbidden, …) still classify as
// permanent earlier and keep precedence.
const NO_API_KEY_RE = /no api key (?:available )?(?:for|found)(?: provider)?:?/i;
// Bare status-line 400 with no diagnostic body — the message is effectively
// "400 Bad Request" (plus whitespace/newline), OPTIONALLY wrapped by the
// provider adapter's generic "Provider error:" prefix. Gateways (observed:
// GitHub Copilot's model router, 2026-09-11) occasionally reject an otherwise-
// valid kimi-k3 request with a status-only 400 and an empty body; the identical
// request then succeeds on retry. When the turn's errorMessage is empty/useless,
// the recovery path classifies the assistant content text instead, which arrives
// as "Provider error: 400 Bad Request\n" — so the prefix (and a stray leading
// colon, as in the adapter's "Provider error: : …" timeout form) MUST be
// tolerated or the status-only 400 is misclassified as `unknown` and hard-pauses
// auto-mode. Genuine request-shape rejections carry a JSON error body, so they
// either match MODEL_ERROR_RE above or keep the conservative `unknown` pause
// below (the anchored `$` after "Bad Request" rejects any trailing body). Only
// the status-only form is treated as transient: the bounded same-model retry
// (MAX_NETWORK_RETRIES) disambiguates — a deterministic 400 re-fails cheaply and
// still reaches the fallback/pause path, while a gateway hiccup recovers on the
// first retry.
const BARE_400_STATUS_RE =
  /^\s*(?:provider error\s*:?\s*)?:?\s*400\s+Bad Request\s*$/i;

// Provider-side model entitlement rejection: the SDK accepted the model switch,
// but the provider refused at request time because the current account/plan/tier
// cannot use that model.  Must match all three of: a model/deployment token,
// a negative-entitlement indicator, and an account/plan/tier/subscription token.
// Requiring all three keeps generic "account suspended" errors in `permanent`
// (no model token) while catching the phrasings providers actually use.
// See issue #4513.
const UNSUPPORTED_MODEL_MODEL_RE = /\b(?:model|deployment)\b/i;
const UNSUPPORTED_MODEL_INDICATOR_RE =
  /\bnot support(?:ed|s)?\b|\bunsupported\b|\bnot available\b|\bunavailable\b|\bno access\b|\bdoes(?:n['’]t| not) (?:have access|support)\b|\bnot authori[sz]ed\b/i;
const UNSUPPORTED_MODEL_SCOPE_RE = /\b(?:account|plan|tier|subscription)\b/i;

/**
 * Classify an error message into one of the ErrorClass kinds.
 *
 * Classification order:
 *  1. Permanent (explicit hard billing codes; otherwise auth/billing/quota unless also rate-limited)
 *  2. Rate limit (429, rate.?limit, too many requests, hit-your-limit/quota-window phrasing)
 *  3. Network (ECONNRESET, ETIMEDOUT, socket hang up, fetch failed, dns)
 *  4. Stream truncation (malformed JSON from mid-stream cut)
 *  5. Server (500/502/503, overloaded, server_error)
 *  6. Connection (terminated, abort/unknown stop reason, ECONNREFUSED, EPIPE, other side closed)
 *  7. Model error (400 invalid argument / payload rejected for this model)
 *  8. Unknown
 */
export function classifyError(errorMsg: string, retryAfterMs?: number): ErrorClass {
  // GSD did not start the program. A retry or another model does not change the answer.
  if (errorMsg.includes(FOLDER_NOT_TRUSTED)) return { kind: "permanent" };

  // Tool-schema overload from repeated invalid tool args in preparation phase.
  // Checked early to prevent misclassification as unknown/provider error.
  if (TOOL_SCHEMA_RE.test(errorMsg)) {
    return { kind: "tool-schema", retryAfterMs: 0 };
  }

  // Terminal tool-surface failure: the workflow MCP server is in a
  // non-self-healing status (failed / needs-auth / disabled). This is NOT
  // transient — retrying the same model cannot repair a dead server, so it
  // must escalate / pause rather than retrying every ~3s into the per-unit
  // cost cap. Checked ahead of the transient readiness branch below, which
  // shares the TOOL_SURFACE_NOT_READY prefix and would otherwise collapse the
  // terminal case into a transient `network` retry. See #783.
  if (isTerminalToolSurfaceError(errorMsg)) {
    return { kind: "permanent" };
  }

  // Tool-surface readiness abort — transient; retry the same model shortly.
  // This covers the not-yet-connected variants (absent, pending, connected but
  // not registered); terminal statuses were handled by the branch above.
  if (TOOL_SURFACE_NOT_READY_RE.test(errorMsg)) {
    return { kind: "network", retryAfterMs: retryAfterMs ?? 3_000 };
  }

  // Check explicit hard billing codes before the generic 429/rate-limit rule.
  // Subscription usage windows and token-budget affordability errors remain
  // transient, so the existing model fallback/retry path still handles those.
  if (isHardBillingError(errorMsg)) {
    return { kind: "permanent" };
  }

  const isPermanent = PERMANENT_RE.test(errorMsg);
  const isRateLimit = RATE_LIMIT_RE.test(errorMsg) || AFFORDABILITY_RE.test(errorMsg);
  const isUnsupportedModel =
    UNSUPPORTED_MODEL_MODEL_RE.test(errorMsg) &&
    UNSUPPORTED_MODEL_INDICATOR_RE.test(errorMsg) &&
    UNSUPPORTED_MODEL_SCOPE_RE.test(errorMsg);

  // 0. Unsupported model (account/plan entitlement rejection) — checked before
  //    `permanent` because PERMANENT_RE also matches /account/i and would
  //    otherwise swallow these errors, blocking the blocklist-driven fallback.
  //    Rate limit still wins when both patterns appear (a throttled account is
  //    not an entitlement failure).
  if (isUnsupportedModel && !isRateLimit) {
    return { kind: "unsupported-model" };
  }

  // 1. Permanent — but rate limit takes precedence
  if (isPermanent && !isRateLimit) {
    return { kind: "permanent" };
  }

  // 2. Rate limit
  if (isRateLimit) {
    if (retryAfterMs != null && retryAfterMs > 0) {
      return { kind: "rate-limit", retryAfterMs };
    }
    const resetMatch = errorMsg.match(RESET_DELAY_RE);
    const delayMs = resetMatch ? Number(resetMatch[1]) * 1000 : 60_000;
    return { kind: "rate-limit", retryAfterMs: delayMs };
  }

  // Provider stop-reason adapter gaps are usually request/stream failures from
  // the current model. Treat the scoped adapter message as fallback-eligible,
  // but keep generic unknown errors on the indefinite pause path.
  if (PROVIDER_STOP_REASON_RE.test(errorMsg)) {
    return { kind: "connection", retryAfterMs: retryAfterMs ?? 15_000 };
  }

  // 3. Network errors — same-model retry candidate
  if (NETWORK_RE.test(errorMsg)) {
    // Exclude if also matches permanent signals (already handled above for
    // rate-limit, but double-check for non-rate-limit permanent overlap like
    // "billing" appearing alongside "network").
    return { kind: "network", retryAfterMs: retryAfterMs ?? 3_000 };
  }

  // 4. Stream truncation — downstream symptom of connection drop
  if (STREAM_RE.test(errorMsg)) {
    return { kind: "stream", retryAfterMs: retryAfterMs ?? 15_000 };
  }

  // 5. Server errors — try fallback model
  if (SERVER_RE.test(errorMsg)) {
    return { kind: "server", retryAfterMs: retryAfterMs ?? 30_000 };
  }

  // 6. Connection errors — try fallback model
  if (CONNECTION_RE.test(errorMsg)) {
    return { kind: "connection", retryAfterMs: retryAfterMs ?? 15_000 };
  }

  // 7. Model/payload errors — wrong model or incompatible request for provider,
  //    or a credential that failed to materialize at request time (#1533).
  //    Both are fallback-eligible, not same-model transient.
  if (MODEL_ERROR_RE.test(errorMsg) || NO_API_KEY_RE.test(errorMsg)) {
    return { kind: "model-error" };
  }

  // 7b. Status-only 400 (no diagnostic body) — transient gateway rejection.
  //     Bounded same-model retry disambiguates from a deterministic rejection.
  if (BARE_400_STATUS_RE.test(errorMsg)) {
    return { kind: "network", retryAfterMs: retryAfterMs ?? 3_000 };
  }

  // 8. Unknown
  return { kind: "unknown" };
}

// ── Helpers ─────────────────────────────────────────────────────────────────

// A sign-in refusal may move work to another paid provider. Require a specific
// credential failure and keep permission, account and billing errors paused.
const AUTH_REJECTION_RE =
  /(?:^|\bstatus(?: code)?|\berror|\bhttp|\bfailed)\W*401\b|\bunauthori[sz]ed\b|\bauthentication[ _](?:error|failed|failure|required)\b|\b(?:invalid|incorrect) (?:x-)?api[ -]?key\b/i;
const TOKEN_REJECTION_RE =
  /\btoken (?:has |is |was )?(?:expired|invalid|revoked)\b|\b(?:expired|invalid|revoked) (?:(?:auth(?:entication)?|access|oauth|refresh) )?token\b/i;

// ModelRegistry.getApiKeyAndHeaders hides the underlying OAuth error. Match its entire message.
export function signInRenewalMessage(provider: string): string {
  return `Sign-in for ${provider} could not be renewed. Run /login.`;
}

export function isAuthRejection(errorMsg: string, classification = classifyError(errorMsg), provider?: string): boolean {
  const failedRenewal = !!provider && errorMsg === signInRenewalMessage(provider);
  return (classification.kind === "permanent" || classification.kind === "unknown")
    && !isTerminalToolSurfaceError(errorMsg)
    && !isHardBillingError(errorMsg)
    && !/\b403\b|forbidden|billing|quota|suspended|deactivated|disabled|credit|payment/i.test(errorMsg)
    && (failedRenewal || AUTH_REJECTION_RE.test(errorMsg) || TOKEN_REJECTION_RE.test(errorMsg));
}

/** Returns true for all transient (auto-resumable) error kinds. */
export function isTransient(cls: ErrorClass): boolean {
  switch (cls.kind) {
    case "network":
    case "rate-limit":
    case "server":
    case "stream":
    case "connection":
      return true;
    default:
      return false;
  }
}

/**
 * Backward-compatible thin wrapper.
 *
 * Returns true when the error is a transient *network* error specifically
 * (worth retrying the same model). Permanent signals (auth, billing, quota)
 * cause this to return false even if a network keyword is present.
 */
export function isTransientNetworkError(errorMsg: string): boolean {
  if (!errorMsg) return false;
  const cls = classifyError(errorMsg);
  return cls.kind === "network";
}
