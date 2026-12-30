// Explicit provider billing/quota codes require account or budget changes, not
// backoff. HTTP 429 can carry these codes as well as transient throttling.
const HARD_BILLING_CODE_RE = /^(?:insufficient_quota|credit_balance_exhausted|(?:api_key|project|organization)_spend_limit_exceeded)$/i;

// Responses adapters expose either a code-prefixed streaming error or a JSON
// HTTP error body with an optional status and provider label.
const STREAM_CODE_RE = /^\s*(?:429[:\s]+)?(?:Error Code\s+)?([a-z_][\w-]*)(?:\s*:|\s*$)/i;
const HTTP_BODY_PREFIX_RE = /^\s*(?:(?:[\w .-]+ error \(\d{3}\):|\d{3}[:\s]+)\s*)?/i;

function isHardBillingCode(value: unknown): boolean {
	return typeof value === "string" && HARD_BILLING_CODE_RE.test(value);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? value as Record<string, unknown>
		: undefined;
}

export function isHardBillingError(errorMessage: string): boolean {
	// Auto-mode can recover the same provider error from rendered assistant text.
	// Strip only the exact leading provider wrapper, not arbitrary prose.
	const message = errorMessage.replace(/^\s*Provider error:\s*/i, "");
	const streamCode = STREAM_CODE_RE.exec(message);
	if (streamCode) {
		// An explicit leading stream code wins over anything quoted in its prose.
		return isHardBillingCode(streamCode[1]);
	}

	const body = message.replace(HTTP_BODY_PREFIX_RE, "");
	if (!body.startsWith("{")) return false;
	try {
		const parsed = asRecord(JSON.parse(body));
		// OpenAI's SDK exposes the inner error object, while other adapters may
		// preserve the full response envelope. Never inspect arbitrary text or
		// nested diagnostic fields for billing codes.
		// Only own fields in the parsed JSON are explicit provider evidence.
		const error = parsed && (Object.hasOwn(parsed, "error") ? asRecord(parsed.error) : parsed);
		return error !== undefined && (
			(Object.hasOwn(error, "code") && isHardBillingCode(error.code)) ||
			(Object.hasOwn(error, "type") && isHardBillingCode(error.type))
		);
	} catch {
		return false;
	}
}
