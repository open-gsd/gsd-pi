import assert from "node:assert/strict";
import { test } from "node:test";
import { buildCatalog } from "../../packages/pi-ai/catalog/build.ts";
import copilot from "../../packages/pi-ai/catalog/providers/github-copilot.ts";
import openai from "../../packages/pi-ai/catalog/providers/openai.ts";
import type { CatalogSources } from "../../packages/pi-ai/catalog/sources/index.ts";
import type { ModelsDevV2Model } from "../../packages/pi-ai/catalog/sources/models-dev.ts";
import { applyCopilotGpt6ResponsesRouting } from "../../packages/pi-ai/scripts/copilot-gpt6-routing.ts";
import bundledCopilot from "../../packages/pi-ai/src/providers/data/github-copilot.json" with { type: "json" };

function sourceModel(id: string): ModelsDevV2Model {
	return {
		id,
		name: id,
		type: "chat",
		modalities: { input: ["text", "image"], output: ["text"] },
		capabilities: {
			tools: { supported: true },
			reasoning: { supported: true, effort: ["none", "low", "medium", "high", "xhigh", "max"] },
		},
		limit: { context: 1050000, output: 256000 },
		api: { responses: { base_url: "https://example.invalid" } },
	};
}

function catalog() {
	const terra = sourceModel("gpt-6.1-terra");
	const sol = sourceModel("gpt-6.1-sol");
	const preview = sourceModel("gpt-6-luna-preview");
	const sources: CatalogSources = {
		modelsDev: {
			"github-copilot": { models: { [terra.id]: terra, [sol.id]: sol, [preview.id]: preview } },
			openai: { models: { [terra.id]: terra } },
		},
		modelsDevDecisions: {},
		openRouter: { chat: [], images: [], classifiers: [] },
		aiGateway: { chat: [], classifiers: [] },
		nvidiaModelIds: new Map(),
		radius: [],
	};
	return buildCatalog([copilot, openai], sources, true);
}

test("Copilot Terra uses Responses with its served limits and reasoning levels", () => {
	const model = catalog()["github-copilot"].chat.find((entry) => entry.id === "gpt-6.1-terra");
	assert.ok(model);
	assert.equal(model.api, "openai-responses");
	assert.equal(model.contextWindow, 400000);
	assert.equal(model.maxTokens, 128000);
	assert.deepEqual(model.thinkingLevelMap, {
		off: null, minimal: null, low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "max",
	});
	assert.equal(model.headers?.["Copilot-Integration-Id"], "vscode-chat");
	assert.ok(!Object.hasOwn(model.compat ?? {}, "supportsStore"));
	assert.ok(!Object.hasOwn(model.compat ?? {}, "supportsReasoningEffort"));
	assert.ok(!Object.hasOwn(model.compat ?? {}, "supportsDeveloperRole"));
});

test("Terra corrections preserve the current direct OpenAI and other Copilot models", () => {
	const models = catalog();
	const direct = models.openai.chat.find((entry) => entry.id === "gpt-6.1-terra");
	assert.ok(direct);
	assert.equal(direct.contextWindow, 272000);
	assert.equal(direct.thinkingLevelMap?.off, "none");
	for (const id of ["gpt-6.1-sol", "gpt-6-luna-preview"]) {
		const model = models["github-copilot"].chat.find((entry) => entry.id === id);
		assert.ok(model);
		assert.equal(model.api, "openai-responses");
		assert.equal(model.contextWindow, 1050000);
		assert.equal(model.maxTokens, 256000);
	}
});

test("the bundled Terra catalog matches the provider correction", () => {
	const model = bundledCopilot["openai-responses"]["chat:gpt-6.1-terra"];
	assert.equal(model.api, "openai-responses");
	assert.equal(model.contextWindow, 400000);
	assert.equal(model.maxTokens, 128000);
	assert.equal(model.thinkingLevelMap.off, null);
	assert.equal(model.thinkingLevelMap.max, "max");
});

test("the legacy generator routes only Copilot Terra, preserving its preview exception", () => {
	const terra = { id: "gpt-6.1-terra", provider: "github-copilot", api: "openai-completions", compat: { supportsStore: false } };
	applyCopilotGpt6ResponsesRouting(terra);
	assert.equal(terra.api, "openai-responses");
	assert.equal(terra.compat, undefined);
	for (const [provider, id] of [["openai", "gpt-6.1-terra"], ["github-copilot", "gpt-6-luna-preview"]]) {
		const model = { provider, id, api: "openai-completions" };
		applyCopilotGpt6ResponsesRouting(model);
		assert.equal(model.api, "openai-completions");
	}
});
