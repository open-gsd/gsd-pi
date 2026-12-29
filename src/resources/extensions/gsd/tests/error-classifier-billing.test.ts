import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyError, isAuthRejection, isHardBillingError, isTransient } from "../error-classifier.ts";

// The OpenAI Responses adapter formats the SDK's HTTP status and parsed error
// body before handing the error message to GSD. These are explicit terminal
// quota/credit/spend codes, not a transient request or token rate limit.
for (const code of [
  "insufficient_quota",
  "credit_balance_exhausted",
  "api_key_spend_limit_exceeded",
  "project_spend_limit_exceeded",
  "organization_spend_limit_exceeded",
]) {
  test(`classifies HTTP 429 ${code} as permanent despite retry metadata`, () => {
    const result = classifyError(`429: ${JSON.stringify({ code, message: "Check billing and usage limits." })}`, 30_000);
    assert.deepEqual(result, { kind: "permanent" });
    assert.equal(isTransient(result), false);
  });
}

test("classifies a terminal provider code without HTTP status as permanent", () => {
  assert.deepEqual(classifyError("credit_balance_exhausted"), { kind: "permanent" });
  assert.deepEqual(classifyError("insufficient_quota: Your API quota is exhausted"), { kind: "permanent" });
  assert.deepEqual(classifyError('429: {"type":"insufficient_quota"}'), { kind: "permanent" });
});

test("preserves transient HTTP 429 throttling and its retry delay", () => {
  assert.deepEqual(classifyError('429: {"code":"rate_limit_exceeded"}', 45_000), {
    kind: "rate-limit", retryAfterMs: 45_000,
  });
});

test("does not mistake incidental billing-code mentions for an explicit rejection", () => {
  assert.deepEqual(classifyError('429: {"code":"rate_limit_exceeded","message":"Read the insufficient_quota documentation."}'), {
    kind: "rate-limit", retryAfterMs: 60_000,
  });
  assert.equal(classifyError("402 This request requires more credits, or fewer max_tokens (not insufficient_quota).").kind, "rate-limit");
});

test("preserves ChatGPT subscription usage limits as rate-limit failures", () => {
  const result = classifyError("You have hit your ChatGPT usage limit (plus plan). Try again in ~120 min.");
  assert.equal(result.kind, "rate-limit");
  assert.equal(isTransient(result), true);
});

test("preserves OpenRouter token-budget affordability recovery", () => {
  const result = classifyError("402 This request requires more credits, or fewer max_tokens. You requested up to 32000 tokens, but can only afford 329.");
  assert.equal(result.kind, "rate-limit");
  assert.equal(isTransient(result), true);
});

test("explicit billing failures cannot trigger authentication fallback", () => {
  const billing = '429: {"code":"project_spend_limit_exceeded","message":"Authentication failed"}';
  assert.equal(isAuthRejection(billing, { kind: "permanent" }), false);
  assert.deepEqual(classifyError(billing), { kind: "permanent" });
  assert.equal(isAuthRejection(billing), false);
  assert.equal(isAuthRejection("401 Unauthorized"), true);
});

test("explicitly prefixed Responses stream spend errors cannot trigger authentication fallback", () => {
  const billing = "Error Code project_spend_limit_exceeded: Authentication failed";
  assert.equal(isAuthRejection(billing, { kind: "permanent" }), false);
  assert.deepEqual(classifyError(billing), { kind: "permanent" });
  assert.equal(isAuthRejection(billing), false);
});

test("explicitly prefixed Responses stream quota errors override throttling wording", () => {
  assert.deepEqual(classifyError("Error Code insufficient_quota: Rate limit exceeded", 45_000), { kind: "permanent" });
});

test("preserves throttling when stream error prose only mentions a hard billing code", () => {
  assert.deepEqual(classifyError("Error Code rate_limit_exceeded: See Error Code insufficient_quota in the docs", 45_000), {
    kind: "rate-limit", retryAfterMs: 45_000,
  });
});

const quotedBillingCode = 'Too many requests. Compare with {"code":"insufficient_quota"} in the docs.';

test("preserves throttling when stream prose quotes a JSON billing code", () => {
  assert.deepEqual(classifyError(`Error Code rate_limit_exceeded: ${quotedBillingCode}`, 45_000), {
    kind: "rate-limit", retryAfterMs: 45_000,
  });
});

test("preserves throttling when HTTP error prose quotes a JSON billing code", () => {
  assert.deepEqual(classifyError(`429: ${JSON.stringify({ code: "rate_limit_exceeded", message: quotedBillingCode })}`, 45_000), {
    kind: "rate-limit", retryAfterMs: 45_000,
  });
});

test("reads only the actual HTTP error object, not unrelated JSON fields", () => {
  assert.deepEqual(classifyError('429: {"error":{"code":"rate_limit_exceeded"},"example":{"code":"insufficient_quota"}}', 45_000), {
    kind: "rate-limit", retryAfterMs: 45_000,
  });
  assert.deepEqual(classifyError('429: {"error":{"type":"insufficient_quota"}}'), { kind: "permanent" });
  assert.deepEqual(classifyError('OpenAI API error (429): {"type":"insufficient_quota"}'), { kind: "permanent" });
});

test("recognizes rendered provider errors without relaxing the billing boundary", () => {
  const hard = 'Provider error: 429: {"code":"insufficient_quota"}';
  assert.equal(isHardBillingError(hard), true);
  assert.deepEqual(classifyError(hard, 45_000), { kind: "permanent" });
  assert.equal(isHardBillingError('Provider error: 429: {"error":{"code":"rate_limit_exceeded"},"example":{"code":"insufficient_quota"}}'), false);
  assert.equal(isHardBillingError('Provider error: Error Code rate_limit_exceeded: {"code":"insufficient_quota"}'), false);
  assert.equal(isHardBillingError('Provider error: Error Code insufficient_quota: Rate limit exceeded'), true);
  assert.equal(isHardBillingError('Assistant prose about Provider error: 429: {"code":"insufficient_quota"}'), false);
});
