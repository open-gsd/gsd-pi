import assert from "node:assert/strict";
import { test } from "node:test";
import { isHardBillingError } from "./provider-billing-error.js";

// A polluted consumer runtime must not turn a genuine retryable error into an
// account-action failure. JSON.parse itself does not mutate Object.prototype.
function withInheritedField(key: string, value: unknown, run: () => void): void {
  const previous = Object.getOwnPropertyDescriptor(Object.prototype, key);
  try {
    Object.defineProperty(Object.prototype, key, { value, configurable: true, writable: true });
    run();
  } finally {
    if (previous) Object.defineProperty(Object.prototype, key, previous);
    else Reflect.deleteProperty(Object.prototype, key);
  }
}

for (const field of ["code", "type"]) {
  test(`HTTP classification ignores inherited ${field} on direct and enveloped errors`, () => {
    withInheritedField(field, "insufficient_quota", () => {
      assert.equal(isHardBillingError('429: {"message":"Rate limited"}'), false);
      assert.equal(isHardBillingError('429: {"error":{"message":"Rate limited"}}'), false);
      assert.equal(isHardBillingError(`429: {"error":{"${field}":"rate_limit_exceeded"}}`), false);
      assert.equal(isHardBillingError(`429: {"error":{"${field}":"insufficient_quota"}}`), true);
    });
  });
}

test("HTTP classification ignores inherited envelope but preserves explicit own envelope precedence", () => {
  withInheritedField("error", { code: "insufficient_quota" }, () => {
    assert.equal(isHardBillingError('429: {"code":"rate_limit_exceeded"}'), false);
    assert.equal(isHardBillingError('429: {"code":"credit_balance_exhausted"}'), true);
    assert.equal(isHardBillingError('429: {"code":"insufficient_quota","error":{"code":"rate_limit_exceeded"}}'), false);
    assert.equal(isHardBillingError('429: {"error":{"code":"project_spend_limit_exceeded"}}'), true);
  });
  withInheritedField("error", { code: "rate_limit_exceeded" }, () => {
    assert.equal(isHardBillingError('429: {"code":"insufficient_quota"}'), true);
  });
});

test("only own explicit provider fields count; arbitrary envelopes and prose do not", () => {
  for (const body of [
    '{"__proto__":{"code":"insufficient_quota"},"message":"Rate limited"}',
    '{"error":{"__proto__":{"type":"insufficient_quota"}}}',
    '{"error":null,"code":"credit_balance_exhausted"}',
    '{"error":[{"code":"insufficient_quota"}]}',
    '{"error":{"example":{"type":"insufficient_quota"}}}',
    '{"error":{"message":"Error Code insufficient_quota"}}',
  ]) assert.equal(isHardBillingError(`429: ${body}`), false, body);
  assert.equal(isHardBillingError('429: {"code":"insufficient_quota"}'), true);
  assert.equal(isHardBillingError('429: {"error":{"type":"credit_balance_exhausted"}}'), true);
  assert.equal(isHardBillingError('429: {"code":"rate_limit_exceeded"}'), false);
  assert.equal(isHardBillingError('Error Code insufficient_quota: Rate limited'), true);
  assert.equal(isHardBillingError('Error Code rate_limit_exceeded: insufficient_quota docs'), false);
});
