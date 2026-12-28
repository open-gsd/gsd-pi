import assert from "node:assert/strict";
import { test } from "node:test";
import { fauxAssistantMessage, isContextOverflow } from "@gsd/pi-ai";
import { clampMaxTokensToContext } from "@gsd/pi-ai/api/simple-options";
import { getModel } from "@gsd/pi-ai/compat";
import { normalizeContext } from "@gsd/pi-ai/utils/transcript";

// The terminal result sums four calls, each reading about 51k from cache (#2358).
const message = {
	...fauxAssistantMessage("done"),
	provider: "claude-code",
	usage: {
		input: 240,
		output: 800,
		cacheRead: 204_000,
		cacheWrite: 5_200,
		totalTokens: 6_240,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
};

test("cumulative cache reads do not overflow the live context", () => {
	const usage = { ...message.usage, liveContextTokens: 52_440 };
	assert.equal(isContextOverflow({ ...message, usage }, 200_000), false);
});

test("a full live context overflows even when input and cache reads alone fit", () => {
	const usage = { ...message.usage, cacheRead: 199_000, liveContextTokens: 204_440 };
	assert.equal(isContextOverflow({ ...message, usage }, 200_000), true);
});

test("an explicit overflow error still wins over a small live count", () => {
	const usage = { ...message.usage, liveContextTokens: 52_440 };
	const error = { ...message, usage, stopReason: "error" as const, errorMessage: "prompt is too long" };
	assert.equal(isContextOverflow(error, 200_000), true);
});

test("nonpositive live usage falls back to input and cache reads", () => {
	for (const liveContextTokens of [0, -1]) {
		const usage = { ...message.usage, liveContextTokens };
		assert.equal(isContextOverflow({ ...message, usage }, 200_000), true);
	}
});

test("a provider without live usage or a token total can still overflow silently", () => {
	const usage = { ...message.usage, input: 190_000, cacheRead: 11_000, totalTokens: 0 };
	assert.equal(isContextOverflow({ ...message, provider: "zai", usage }, 200_000), true);
});

test("switching models after a long turn preserves room for the next answer", () => {
	const model = { ...getModel("openai", "gpt-4o-mini")!, contextWindow: 200_000 };
	for (const liveContextTokens of [90_000, 0, -1, undefined]) {
		const usage = { ...message.usage, cacheWrite: 249_000, totalTokens: 250_040, liveContextTokens };
		const context = normalizeContext({ messages: [{ ...message, usage }] });
		assert.equal(clampMaxTokensToContext(model, context, 32_000), liveContextTokens === 90_000 ? 32_000 : 1);
	}
});
