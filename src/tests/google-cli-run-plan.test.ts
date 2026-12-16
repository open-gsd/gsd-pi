import test from "node:test";
import assert from "node:assert/strict";
import type { ModelThinkingLevel } from "@gsd/pi-ai";
import { buildGoogleCliRunPlan } from "../resources/extensions/google-cli/stream-adapter.ts";

test("antigravity uses --model and passes the requested effort", () => {
	assert.deepEqual(
		buildGoogleCliRunPlan("google-antigravity", "gemini-3-pro", "hello", "linux", "high"),
		{ command: "agy", args: ["--model", "gemini-3-pro", "--effort", "high", "-p", "hello"] },
	);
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
