import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentMessage } from "@gsd/pi-agent-core";
import { complete, getModels } from "@gsd/pi-ai/compat";
import type { AssistantMessage, UserMessage } from "@gsd/pi-ai";
import { AgentSessionPromptModule } from "./agent-session-prompt.js";
import type { AgentSessionHost } from "./agent-session-host.js";

// Exercise the real session prompt/continue retry loop and Responses adapter.
// Only the provider transport and unrelated host services are synthetic.
async function runWithProviderError(status: number, code: string, message: string, cancelRetry = false, details?: Record<string, unknown>) {
  const model = getModels("openai").find((candidate) => candidate.api === "openai-responses");
  assert.ok(model);
  const localModel = { ...model, baseUrl: "http://127.0.0.1:31001/v1" };
  const user: UserMessage = { role: "user", content: [{ type: "text", text: "Synthetic retry test" }], timestamp: 1 };
  const events: Array<{ type: string; finalError?: string }> = [];
  let requests = 0;
  const state: { last?: AssistantMessage } = {};
  const mockFetch: typeof fetch = async (input) => {
    assert.equal(new URL(typeof input === "string" || input instanceof URL ? input : input.url).hostname, "127.0.0.1");
    requests++;
    if (status === 200) {
      return new Response(`data: ${JSON.stringify({ type: "error", code, message, param: null, sequence_number: 1 })}\n\n`, {
        status, headers: { "content-type": "text/event-stream" },
      });
    }
    return new Response(JSON.stringify({ error: { code, type: code, message, ...details } }), {
      status,
      headers: { "content-type": "application/json" },
    });
  };
  const host = {
    model: localModel,
    _retryAttempt: 0,
    _retryAbortController: undefined as AbortController | undefined,
    _lastAssistantMessage: undefined as AssistantMessage | undefined,
    _inAutoRetry: false,
    settingsManager: { getRetrySettings: () => ({ enabled: true, maxRetries: 3, baseDelayMs: cancelRetry ? 1000 : 0 }) },
    emit(event: { type: string; finalError?: string }) {
      events.push(event);
      if (cancelRetry && event.type === "auto_retry_start") queueMicrotask(() => host._retryAbortController?.abort());
    },
    markFirstStreamActivity() {}, markTurnLatency() {}, flushPendingBashMessages() {},
    async checkCompaction() { return false; },
    agent: {
      latencyMark: undefined,
      state: { messages: [] as AgentMessage[] },
      async prompt(messages: AgentMessage | AgentMessage[]) {
        this.state.messages = Array.isArray(messages) ? [...messages] : [messages];
        await request();
      },
      async continue() { await request(); },
    },
  };
  async function request() {
    const last = await complete(localModel, { systemPrompt: "Synthetic", messages: [user] }, {
      apiKey: "synthetic-test", fetch: mockFetch, maxRetries: 0,
    });
    state.last = last;
    host._lastAssistantMessage = last;
    host.agent.state.messages.push(last);
  }
  await new AgentSessionPromptModule(host as unknown as AgentSessionHost).runAgentPrompt(user);
  return { requests, events, last: state.last, retryAttempt: host._retryAttempt };
}

for (const code of ["insufficient_quota", "credit_balance_exhausted", "api_key_spend_limit_exceeded", "project_spend_limit_exceeded", "organization_spend_limit_exceeded"]) {
  test(`session stops after one HTTP 429 for ${code}`, async () => {
    const result = await runWithProviderError(429, code, "Rate limit reached; account action required");
    assert.equal(result.last?.stopReason, "error");
    assert.match(result.last?.errorMessage ?? "", new RegExp(code));
    assert.equal(result.requests, 1);
    assert.equal(result.events.filter((event) => event.type === "auto_retry_start").length, 0);
  });
}

test("session still retries genuine HTTP 429 throttling, even with incidental code mentions", async () => {
  const result = await runWithProviderError(429, "rate_limit_exceeded", "Read the insufficient_quota documentation");
  assert.equal(result.requests, 4);
  assert.equal(result.events.filter((event) => event.type === "auto_retry_start").length, 3);
  assert.equal(result.retryAttempt, 0);
});

for (const status of [200, 429]) {
  test(`session retries genuine throttling with quoted JSON billing code (HTTP ${status})`, async () => {
    const result = await runWithProviderError(status, "rate_limit_exceeded", 'Too many requests. Compare with {"code":"insufficient_quota"} in the docs.');
    assert.equal(result.requests, 4);
    assert.equal(result.events.filter((event) => event.type === "auto_retry_start").length, 3);
    assert.equal(result.retryAttempt, 0);
  });
}

test("session retries HTTP throttling with unrelated nested billing metadata", async () => {
  const result = await runWithProviderError(429, "rate_limit_exceeded", "Too many requests.", false, {
    example: { code: "insufficient_quota" },
  });
  assert.equal(result.requests, 4);
  assert.equal(result.events.filter((event) => event.type === "auto_retry_start").length, 3);
});

test("session does not retry an ordinary HTTP 401 auth rejection", async () => {
  const result = await runWithProviderError(401, "invalid_api_key", "Invalid API key");
  assert.equal(result.requests, 1);
  assert.equal(result.events.filter((event) => event.type === "auto_retry_start").length, 0);
});

test("cancelling a genuine throttling backoff prevents another provider request", async () => {
  const result = await runWithProviderError(429, "rate_limit_exceeded", "Too many requests", true);
  assert.equal(result.requests, 1);
  assert.equal(result.retryAttempt, 0);
  assert.ok(result.events.some((event) => event.type === "auto_retry_end" && event.finalError === "Retry cancelled"));
});

test("session does not retry an explicit hard billing code from a Responses stream error", async () => {
  const result = await runWithProviderError(200, "credit_balance_exhausted", "Rate limit reached");
  assert.match(result.last?.errorMessage ?? "", /credit_balance_exhausted/);
  assert.equal(result.requests, 1);
  assert.equal(result.events.filter((event) => event.type === "auto_retry_start").length, 0);
});

test("the existing subscription usage-limit retry policy is unchanged", async () => {
  const result = await runWithProviderError(429, "usage_limit_reached", "You have hit your ChatGPT usage limit");
  assert.equal(result.requests, 4);
  assert.equal(result.events.filter((event) => event.type === "auto_retry_start").length, 3);
});
