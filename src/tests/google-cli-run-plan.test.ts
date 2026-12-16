import test from "node:test";
import assert from "node:assert/strict";
import type { ModelThinkingLevel } from "@gsd/pi-ai";
import { buildGoogleCliRunPlan } from "../resources/extensions/google-cli/stream-adapter.ts";
import { GOOGLE_ANTIGRAVITY_MODELS } from "../resources/extensions/google-cli/models.ts";

test("antigravity uses --model and passes the requested effort", () => {
	assert.deepEqual(
		buildGoogleCliRunPlan("google-antigravity", "gemini-4-neon", "hello", "linux", "high"),
		{ command: "agy", args: ["--model", "gemini-4-neon", "--effort", "high", "-p", "hello"] },
	);
});

test("antigravity omits --effort for effort-suffixed model ids", () => {
	for (const suffix of ["none", "low", "medium", "high", "xhigh", "max"]) {
		assert.deepEqual(
			buildGoogleCliRunPlan("google-antigravity", `gemini-4-neon-${suffix}`, "hello", "linux", "medium"),
			{ command: "agy", args: ["--model", `gemini-4-neon-${suffix}`, "-p", "hello"] },
		);
	}
});

test("antigravity lists selectable base models with default metadata", () => {
	assert.deepEqual(GOOGLE_ANTIGRAVITY_MODELS.map(({ id }) => id), [
		"default", "gemini-4-neon", "gemini-4-carbon", "gemini-4-hydrogen", "claude-opus-5-5",
		"claude-sonnet-5-5", "gemini-pro-orchestrator-neon", "gemini-pro-orchestrator",
	]);
	for (const model of GOOGLE_ANTIGRAVITY_MODELS) {
		assert.deepEqual(
			{ reasoning: model.reasoning, input: model.input, cost: model.cost, contextWindow: model.contextWindow, maxTokens: model.maxTokens },
			{ reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1_000_000, maxTokens: 65_536 },
		);
	}
	assert.equal(GOOGLE_ANTIGRAVITY_MODELS.at(-1)?.name, "Orchestrator (Carbon)");
});

test("antigravity maps every pi thinking level to a supported effort", () => {
	const levels: [ModelThinkingLevel, string | undefined][] = [
		["off", undefined],
		["minimal", "none"],
		["low", "low"],
		["medium", "medium"],
		["high", "high"],
		["xhigh", "xhigh"],
		["max", "max"],
	];
	for (const [level, effort] of levels) {
		const args = buildGoogleCliRunPlan("google-antigravity", "default", "hello", "linux", level).args;
		assert.deepEqual(args, effort ? ["--effort", effort, "-p", "hello"] : ["-p", "hello"]);
	}
});

test("antigravity omits model and effort flags for default model and undefined reasoning", () => {
	assert.deepEqual(buildGoogleCliRunPlan("google-antigravity", "default", "hello", "linux"), {
		command: "agy", args: ["-p", "hello"],
	});
});

test("gemini-cli retains -m and ignores reasoning", () => {
	assert.deepEqual(buildGoogleCliRunPlan("google-gemini-cli", "gemini-2.5-pro", "hello", "linux", "high"), {
		command: "gemini", args: ["-m", "gemini-2.5-pro", "-p", "hello", "--output-format", "json"],
	});
});
