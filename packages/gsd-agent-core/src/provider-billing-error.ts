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

export function isHardBillingError(errorMessage: string): boolean {
	return HARD_BILLING_CODE_RE.test(errorMessage);
}
