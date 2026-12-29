/**
 * Tests for hook model resolution (#1720).
 *
 * Verifies that resolveModelId handles all model ID formats correctly,
 * including OpenRouter-style "org/model" IDs, provider-prefixed IDs,
 * and bare IDs.
 */

import test from "node:test";
import assert from "node:assert/strict";

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveModelId } from "../auto-model-selection.js";
import { getEligibleModels } from "../model-router.js";

// ─── Test Models ─────────────────────────────────────────────────────────────

type TestModel = { id: string; provider: string };

const AVAILABLE_MODELS: TestModel[] = [
  { id: "claude-sonnet-4-6", provider: "anthropic" },
  { id: "claude-opus-4-6", provider: "anthropic" },
  { id: "claude-haiku-4-5", provider: "anthropic" },
  { id: "openai/gpt-5.4-codex", provider: "openrouter" },
  { id: "google/gemini-2.5-pro", provider: "openrouter" },
  { id: "gpt-4o", provider: "openai" },
  { id: "gpt-4o", provider: "azure" },
];

// ─── Bare model ID ───────────────────────────────────────────────────────────

test("resolveModelId: bare ID resolves to current provider first", () => {
  const match = resolveModelId("gpt-4o", AVAILABLE_MODELS, "openai");
  assert.ok(match);
  assert.equal(match.provider, "openai");
  assert.equal(match.id, "gpt-4o");
});

test("resolveModelId: bare ID falls back to first available when no current provider match", () => {
  const match = resolveModelId("claude-sonnet-4-6", AVAILABLE_MODELS, "openai");
  assert.ok(match);
  assert.equal(match.provider, "anthropic");
  assert.equal(match.id, "claude-sonnet-4-6");
});

// ─── Provider-prefixed ID ────────────────────────────────────────────────────

test("resolveModelId: provider/model resolves correctly", () => {
  const match = resolveModelId("anthropic/claude-opus-4-6", AVAILABLE_MODELS, undefined);
  assert.ok(match);
  assert.equal(match.provider, "anthropic");
  assert.equal(match.id, "claude-opus-4-6");
});

test("resolveModelId: provider/model case-insensitive", () => {
  const match = resolveModelId("Anthropic/Claude-Sonnet-4-6", AVAILABLE_MODELS, undefined);
  assert.ok(match);
  assert.equal(match.provider, "anthropic");
});

// ─── OpenRouter-style model IDs (org/model as the ID) ───────────────────────

test("resolveModelId: openrouter/org/model resolves full string as ID", () => {
  const match = resolveModelId("openrouter/openai/gpt-5.4-codex", AVAILABLE_MODELS, undefined);
  assert.ok(match, "should find the OpenRouter model with org/model ID");
  assert.equal(match.provider, "openrouter");
  assert.equal(match.id, "openai/gpt-5.4-codex");
});

for (const provider of ["openrouter", "vercel-ai-gateway"]) {
  test(`resolveModelId: signed-out OpenAI cannot be replaced by ${provider}`, () => {
    const models = [{ provider, id: "openai/x" }];
    assert.equal(resolveModelId("OpenAI/X", models, provider), undefined);
    assert.equal(resolveModelId(`${provider}/openai/x`, models, undefined), models[0]);
  });
}

test("resolveModelId: a known provider without the requested model stays unavailable", () => {
  assert.equal(resolveModelId("openai/gpt-5.4-codex", AVAILABLE_MODELS, "openrouter"), undefined);
  const models = [{ provider: "local", id: "y" }, { provider: "openrouter", id: "local/x" }];
  assert.equal(resolveModelId("local/x", models, undefined), undefined);
});

test("resolveModelId: organization IDs still work unless models.json names a provider", (t) => {
  const home = mkdtempSync(join(tmpdir(), "gsd-provider-"));
  const env = process.env;
  t.after(() => {
    process.env = env;
    rmSync(home, { recursive: true, force: true });
  });
  process.env = { ...env, HOME: home, USERPROFILE: home, GSD_HOME: home };
  for (const id of ["x-ai/x", "qwen/x", "meta-llama/x"]) {
    const model = { provider: "openrouter", id };
    assert.equal(resolveModelId(id, [model], undefined), model);
  }
  mkdirSync(join(home, "agent"));
  writeFileSync(join(home, "agent", "models.json"), JSON.stringify({ providers: { Qwen: {} } }));
  for (const id of ["qwen/x", "Qwen/X"]) {
    assert.equal(resolveModelId(id, [{ provider: "openrouter", id: "qwen/x" }], undefined), undefined);
    assert.deepEqual(getEligibleModels("light", ["openrouter/qwen/x"], { tier_models: { light: id } }), []);
  }
});

test("resolveModelId: IDs that repeat the provider stay on that provider", () => {
  for (const id of ["openrouter/auto", "nvidia/x"]) {
    const model = { provider: id.split("/")[0], id };
    assert.equal(resolveModelId(id, [{ provider: "other", id }, model], undefined), model);
  }
});

// ─── Disambiguation with multiple providers ──────────────────────────────────

test("resolveModelId: azure/gpt-4o resolves to azure provider", () => {
  const match = resolveModelId("azure/gpt-4o", AVAILABLE_MODELS, undefined);
  assert.ok(match);
  assert.equal(match.provider, "azure");
  assert.equal(match.id, "gpt-4o");
});

// ─── Missing model ───────────────────────────────────────────────────────────

test("resolveModelId: returns undefined for unknown model", () => {
  const match = resolveModelId("nonexistent-model", AVAILABLE_MODELS, "anthropic");
  assert.equal(match, undefined);
});

test("resolveModelId: returns undefined for missing model ID", () => {
  const match = resolveModelId(undefined, AVAILABLE_MODELS, "anthropic");
  assert.equal(match, undefined);
});

test("resolveModelId: returns undefined for unknown provider/model combo", () => {
  const match = resolveModelId("fakeprovider/fake-model", AVAILABLE_MODELS, undefined);
  assert.equal(match, undefined);
});

test("signed-out bundled providers keep their names in workflows and on the CLI", async () => {
  const { findModelOverride } = await import("../../../../cli-model-override.js");
  for (const provider of ["claude-code", "cursor-agent", "google-gemini-cli", "google-antigravity", "ollama"]) {
    const id = provider + "/x";
    const models = [{ provider: "openrouter", id }];
    assert.equal(resolveModelId(id, models, "openrouter"), undefined, provider);
    assert.equal(findModelOverride(models, id), undefined, provider);
  }
});
