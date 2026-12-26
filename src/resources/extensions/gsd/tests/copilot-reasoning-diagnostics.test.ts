import assert from "node:assert/strict";
import test from "node:test";
import {
  getModel,
  getSupportedThinkingLevels,
  normalizeContext,
  streamOpenAIResponses,
  streamSimpleAnthropic,
  streamSimpleOpenAICompletions,
  streamSimpleOpenAIResponses,
} from "@gsd/pi-ai";
import type { Api, Context, Model, SimpleStreamOptions, StreamFunction } from "@gsd/pi-ai";
import { sanitizeGitHubCopilotModels } from "../copilot-model-catalog.js";

const context: Context = {
  systemPrompt: "Diagnostic",
  messages: [{ role: "user", content: "Diagnostic", timestamp: 0 }],
};
const transcript = normalizeContext(context);

function assertModelApi<T extends Api>(model: Model<Api>, api: T): asserts model is Model<T> {
  assert.equal(model.api, api);
}

async function capture<T extends Api>(
  stream: StreamFunction<T, SimpleStreamOptions>,
  model: Model<T>,
  reasoning?: SimpleStreamOptions["reasoning"],
): Promise<Record<string, unknown>> {
  let payload: Record<string, unknown> | undefined;
  const result = await stream(model, transcript, {
    apiKey: "test-key",
    reasoning,
    onPayload(value) {
      assert.ok(value && typeof value === "object" && !Array.isArray(value));
      payload = structuredClone(value) as Record<string, unknown>;
      throw new Error("DIAGNOSTIC_PAYLOAD_CAPTURE");
    },
  }).result();
  assert.ok(payload, result.errorMessage);
  assert.match(result.errorMessage ?? "", /DIAGNOSTIC_PAYLOAD_CAPTURE/);
  return payload;
}

function record(id: string, overrides: Record<string, unknown> = {}) {
  const [value] = sanitizeGitHubCopilotModels({ data: [{
    id, name: id, tool_call: true, supported_endpoints: ["/responses"],
    vision: false, reasoning: true, limit: { context: 400000, output: 128000 },
    cost: { input: 0.2, output: 1.2, cache_read: 0, cache_write: 0 }, ...overrides,
  }] });
  assert.ok(value);
  return value;
}

test("offline reasoning diagnostics preserve working paths and correct the characterized bugs", async (t) => {
  let fetchCalls = 0;
  t.mock.method(globalThis, "fetch", async () => {
    fetchCalls++;
    throw new Error("NETWORK DISABLED");
  });

  await t.test("Responses forwards low through max", async () => {
    for (const effort of ["low", "medium", "high", "xhigh", "max"] as const) {
      assert.deepEqual((await capture(streamSimpleOpenAIResponses, getModel("github-copilot", "gpt-5.6-sol"), effort)).reasoning,
        { effort, summary: "auto" });
    }
  });
  await t.test("Responses without effort leaves reasoning absent", async () => {
    assert.equal((await capture(streamOpenAIResponses, getModel("github-copilot", "gpt-5.6-sol"))).reasoning, undefined);
  });
  await t.test("MAI Flash maps xhigh to high", () => {
    const normalized = record("mai-code-1.1-flash", {
      supported_endpoints: ["/responses"],
      supported_reasoning_efforts: ["low", "medium", "high", "xhigh"],
    });
    assert.equal(normalized.execution.api, "openai-responses");
    assert.equal(normalized.execution.reasoningLevelMap?.xhigh, "high");
  });
  await t.test("gpt-6.1-sol remains Responses-routed and forwards effort", async () => {
    const model = getModel("github-copilot", "gpt-6.1-sol");
    assertModelApi(model, "openai-responses");
    const payload = await capture(streamSimpleOpenAIResponses, model, "xhigh");
    assert.deepEqual(payload.reasoning, { effort: "medium", summary: "auto" });
    assert.deepEqual((payload.input as unknown[]).at(-1), { type: "configuration_update", reasoning: { effort: "xhigh" } });
  });
  await t.test("gpt-6-astra remains Responses-routed and forwards effort", async () => {
    const model = getModel("github-copilot", "gpt-6-astra");
    assertModelApi(model, "openai-responses");
    const payload = await capture(streamSimpleOpenAIResponses, model, "xhigh");
    assert.deepEqual(payload.reasoning, { effort: "medium", summary: "auto" });
    assert.deepEqual((payload.input as unknown[]).at(-1), { type: "configuration_update", reasoning: { effort: "xhigh" } });
  });
  await t.test("Completions models without compatible endpoints disable reasoning effort", () => {
    const normalized = record("gemini-4-carbon", {
      supported_endpoints: ["/embeddings"],
      supported_reasoning_efforts: ["high"],
    });
    assert.equal(normalized.execution.api, "openai-completions");
    assert.equal(normalized.execution.reasoningEffortCompatible, false);
  });
  await t.test("Completions effort metadata stays disabled without compatible endpoints", () => {
    for (const effort of ["low", "high"] as const) {
      const normalized = record("gemini-4-hydrogen", {
        supported_endpoints: ["/embeddings"],
        supported_reasoning_efforts: [effort],
      });
      assert.equal(normalized.execution.api, "openai-completions");
      assert.equal(normalized.execution.reasoningEffortCompatible, false);
    }
  });
  await t.test("explicit custom compatibility still transmits xhigh", async () => {
    const staticModel = getModel("github-copilot", "gemini-4-hydrogen") as Model<"openai-completions">;
    assert.equal((await capture(streamSimpleOpenAICompletions, {
      ...staticModel,
      thinkingLevelMap: { xhigh: "xhigh" },
      compat: { ...staticModel.compat, supportsReasoningEffort: true },
    }, "xhigh")).reasoning_effort, "xhigh");
  });
  await t.test("Claude Fable uses adaptive Anthropic effort, not Completions reasoning_effort", async () => {
    const model = getModel("github-copilot", "claude-fable-5.2");
    assertModelApi(model, "anthropic-messages");
    assert.ok(getSupportedThinkingLevels(model).includes("xhigh"));
    const payload = await capture(streamSimpleAnthropic, model, "xhigh");
    assert.equal((payload.output_config as Record<string, unknown>)?.effort, "low");
    assert.deepEqual((payload.messages as unknown[]).at(-1), {
      role: "system", content: [], output_config: { effort: "xhigh" },
    });
    assert.equal(payload.reasoning_effort, undefined);
  });
  await t.test("camelCase effort metadata is recognized", () => {
    assert.deepEqual(record("diagnostic-camel-case", { supportedReasoningEfforts: ["low", "xhigh"] }).execution.reasoningLevels, ["low", "xhigh"]);
  });
  await t.test("nested effort metadata is recognized", () => {
    assert.deepEqual(record("diagnostic-nested-effort", { capabilities: { supports: { reasoning_effort: ["low", "high", "xhigh"] } } }).execution.reasoningLevels,
      ["low", "high", "xhigh"]);
  });
  await t.test("snake-case effort metadata remains recognized", () => {
    assert.deepEqual(record("diagnostic-snake-case", { supported_reasoning_efforts: ["low", "high"] }).execution.reasoningLevels, ["low", "high"]);
  });
  await t.test("matching Completions live metadata enables xhigh", () => {
    const normalized = record("diagnostic-completions-effort", {
      supported_endpoints: ["/chat/completions"], supported_reasoning_efforts: ["low", "high", "xhigh"],
    });
    assert.equal(normalized.execution.api, "openai-completions");
    assert.equal(normalized.execution.reasoningEffortCompatible, true);
    assert.equal(normalized.execution.reasoningLevelMap?.xhigh, "xhigh");
  });
  await t.test("empty live lists suppress static fallback", () => {
    assert.deepEqual(record("gpt-5.6-sol", { supported_reasoning_efforts: [] }).execution.reasoningLevels, []);
  });
  await t.test("Opus adaptive aliases survive normalization, including implicit minimal-to-low", () => {
    const staticModel = getModel("github-copilot", "claude-opus-4.8");
    const normalized = record(staticModel.id, { supported_endpoints: ["/v1/messages"] });
    assert.equal(normalized.execution.api, "anthropic-messages");
    assert.equal(normalized.execution.reasoningLevelMap?.minimal, "low");
    assert.equal(normalized.execution.reasoningLevelMap?.high, "high");
    assert.equal(normalized.execution.reasoningLevelMap?.xhigh, "xhigh");
  });
  await t.test("Haiku still uses budgets, not adaptive effort", async () => {
    const payload = await capture(streamSimpleAnthropic, getModel("github-copilot", "claude-haiku-4.5"), "high");
    assert.deepEqual(payload.thinking, { type: "enabled", budget_tokens: 16384, display: "summarized" });
    assert.equal(payload.output_config, undefined);
  });
  await t.test("no network calls were made", () => assert.equal(fetchCalls, 0));
});
