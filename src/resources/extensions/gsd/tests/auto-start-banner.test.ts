/**
 * Guards the banner contract: a session model still on the unknown/unknown
 * placeholder (provider registration in flight) is reported as
 * unresolved, never as the model every task will use. Race background:
 * #3100.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { formatDynamicRoutingBanner, isPlaceholderSessionModel } from "../auto-start-banner.js";

const PLACEHOLDER = { provider: "unknown", id: "unknown", api: "unknown" };

test("isPlaceholderSessionModel matches the repairPlaceholderModel predicate", () => {
	assert.equal(isPlaceholderSessionModel(PLACEHOLDER), true, "the startup placeholder is a placeholder");
	assert.equal(isPlaceholderSessionModel({ provider: "ollama", id: "glm-5.3:cloud", api: "ollama-chat" }), false);
	assert.equal(isPlaceholderSessionModel(undefined), false, "no model is not a placeholder");
});

test("disabled routing with a real model keeps the exact current message", () => {
	const message = formatDynamicRoutingBanner({
		effectivelyEnabled: false,
		startModel: { provider: "ollama", id: "glm-5.3:cloud" },
		sessionModel: { provider: "ollama", id: "glm-5.3:cloud", api: "ollama-chat" },
	});
	assert.equal(message, "Dynamic routing: disabled — all tasks will use ollama/glm-5.3:cloud");
});

test("disabled routing with a placeholder session model reports unresolved, never unknown/unknown", () => {
	const message = formatDynamicRoutingBanner({
		effectivelyEnabled: false,
		startModel: null,
		sessionModel: PLACEHOLDER,
	});
	assert.ok(!message.includes("unknown/unknown"), "must not print the placeholder as the model: " + message);
	assert.match(message, /disabled — session model unresolved/, "must say the model is unresolved: " + message);
	assert.match(message, /providers may still be registering/, "must say why: " + message);
});

test("a real start-model snapshot wins over a placeholder live model", () => {
	const message = formatDynamicRoutingBanner({
		effectivelyEnabled: false,
		startModel: { provider: "ollama", id: "deepseek-v4-pro:cloud" },
		sessionModel: PLACEHOLDER,
	});
	assert.equal(message, "Dynamic routing: disabled — all tasks will use ollama/deepseek-v4-pro:cloud");
});

test("enabled routing keeps the current ceiling message", () => {
	const message = formatDynamicRoutingBanner({
		effectivelyEnabled: true,
		startModel: { provider: "ollama", id: "glm-5.3:cloud" },
		sessionModel: { provider: "ollama", id: "glm-5.3:cloud", api: "ollama-chat" },
	});
	assert.equal(message, "Dynamic routing: enabled — simple tasks may use cheaper models (ceiling: ollama/glm-5.3:cloud)");
});

test("enabled routing with a heavy pin keeps the tier in the ceiling when configured", () => {
	const message = formatDynamicRoutingBanner({
		effectivelyEnabled: true,
		heavyTierModel: "glm-5.3:cloud",
		startModel: { provider: "ollama", id: "glm-5.3-flash:cloud" },
		sessionModel: { provider: "ollama", id: "glm-5.3-flash:cloud", api: "ollama-chat" },
	});
	assert.ok(message.includes("ceiling: glm-5.3:cloud"), "tier pin must win: " + message);
});

test("an empty heavy pin falls back to the start-model label", () => {
	const message = formatDynamicRoutingBanner({
		effectivelyEnabled: true,
		heavyTierModel: "",
		startModel: { provider: "ollama", id: "glm-5.3:cloud" },
		sessionModel: { provider: "ollama", id: "glm-5.3-flash:cloud", api: "ollama-chat" },
	});
	assert.ok(message.includes("ceiling: ollama/glm-5.3:cloud"), "an empty pin must not print as the ceiling (the router ignores falsy pins): " + message);
});

test("enabled routing with a placeholder model reports the ceiling as unresolved", () => {
	const message = formatDynamicRoutingBanner({
		effectivelyEnabled: true,
		startModel: null,
		sessionModel: PLACEHOLDER,
	});
	assert.ok(!message.includes("unknown/unknown"), "must not print the placeholder as the ceiling: " + message);
	assert.match(message, /ceiling: unresolved/, "must say the ceiling is unresolved: " + message);
});

test("no model at all keeps the legacy 'default' label", () => {
	const message = formatDynamicRoutingBanner({
		effectivelyEnabled: false,
		startModel: null,
		sessionModel: undefined,
	});
	assert.equal(message, "Dynamic routing: disabled — all tasks will use default");
});