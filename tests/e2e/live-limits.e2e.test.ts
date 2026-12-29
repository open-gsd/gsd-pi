// The release check's loopback server answers real GSD clients without credentials.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { checkProvider, claudeWrapper, main } from "../live/provider-check.ts";

const linux = process.platform === "linux";
const binary = process.env.GSD_SMOKE_BINARY!;
const command = { command: "node mark.js" };

function stream(...events: ({ type: string } & Record<string, unknown>)[]) {
	return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""));
}

function messages(model: string, word?: string) {
	const usage = { input_tokens: 100, output_tokens: 10 };
	const message = { id: "msg_1", type: "message", role: "assistant", model, content: [], usage, stop_reason: null };
	const block = word ? { type: "text", text: "" } : { type: "tool_use", id: "toolu_1", name: "Bash", input: {} };
	const delta = word ? { type: "text_delta", text: word } : { type: "input_json_delta", partial_json: JSON.stringify(command) };
	return stream(
		{ type: "message_start", message },
		{ type: "content_block_start", index: 0, content_block: block },
		{ type: "content_block_delta", index: 0, delta },
		{ type: "content_block_stop", index: 0 },
		{ type: "message_delta", delta: { stop_reason: word ? "end_turn" : "tool_use" }, usage },
		{ type: "message_stop" },
	);
}

function responses(model: string, word?: string) {
	const item = word
		? { type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: word }] }
		: { type: "function_call", id: "fc_1", call_id: "call_1", name: "bash", arguments: JSON.stringify(command) };
	const response = { id: "resp_1", model, output: [item], status: "completed", usage: { input_tokens: 100, output_tokens: 10 } };
	return stream(
		{ type: "response.created", response },
		{ type: "response.output_item.added", output_index: 0, item },
		{ type: "response.output_item.done", output_index: 0, item },
		{ type: "response.completed", response },
	);
}

for (const [provider, scenario, expected, count] of [
	["claude-code", "good", "passed", 2],
	["anthropic", "good", "passed", 2],
	["openai", "good", "passed", 2],
	["anthropic", "wrong word", "wrong result", 2],
	["anthropic", "loop", "request limit", 3],
	["anthropic", "retry then loop", "request limit", 4],
	["anthropic", "timeout answer", "wrong result", 2],
	["anthropic", "529", "passed", 3],
	["openai", "401", "HTTP 401", 1],
	["openai", "429", "HTTP 429", 1],
	["anthropic", "after command", "HTTP 529", 2],
	["anthropic", "lost connection", "passed", 3],
	["anthropic", "wrong command", "unexpected command", 1],
	["anthropic", "wrong model", "wrong model", 1],
] as const) {
	test(`live check: ${provider} ${scenario}`, { skip: !linux }, async () => {
		let requests = 0;
		const sdk = createRequire(realpathSync(binary)).resolve("@anthropic-ai/claude-agent-sdk");
		const claude = process.env.GSD_TEST_CLAUDE ?? join(dirname(sdk), "cli.js");
		const result = await checkProvider(provider, claude, async body => {
			requests++;
			const openai = provider === "openai";
			assert.equal(body.model, openai ? "gpt-6-luna" : "claude-haiku-5-5");
			assert.ok((openai ? body.max_output_tokens : body.max_tokens) <= 4000);
			assert.ok(Buffer.byteLength(JSON.stringify(body)) <= 65_536);
			const tools = [body, ...(body.input ?? [])].flatMap(item => item.tools ?? []);
			assert.deepEqual(tools.map(tool => tool.name.toLowerCase()), ["bash"]);
			if (scenario === "retry then loop" && requests === 1) return new Response("busy", { status: 529 });
			if (scenario === "lost connection" && requests === 1) throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
			if (scenario === "after command" && requests === 2) return new Response("busy", { status: 529 });
			if (requests === 1 && /^\d+$/.test(scenario)) return new Response(scenario === "429" ? "insufficient_quota" : "overloaded", { status: Number(scenario) });
			const word = JSON.stringify(body.input ?? body.messages).match(/mark[a-f0-9]{16}/)?.[0];
			const answer = scenario.endsWith("loop") ? undefined : word && scenario === "wrong word" ? "wrong" : word;
			if (openai) return responses(body.model, answer);
			const reply = messages(scenario === "wrong model" ? "other" : body.model, answer);
			if (provider === "claude-code") return reply;
			const text = (await reply.text()).replace('"Bash"', '"bash"');
			if (scenario === "timeout answer") return new Response(text.replace("end_turn", "max_tokens"));
			return new Response(scenario === "wrong command" ? text.replace("node mark.js", "echo wrong") : text);
		}, 0);
		assert.equal(result, expected);
		assert.equal(requests, count);
	});
}

test("Claude Code cannot start twice", { skip: !linux }, t => {
	const home = mkdtempSync(join(tmpdir(), "claude-start-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const start = () => spawnSync(claudeWrapper(home), ["-p"], { env: { HOME: home, REAL_CLI: "/bin/echo" }, encoding: "utf8" });
	assert.match(start().stdout, /--max-turns 3 --max-budget-usd 0.05/);
	assert.equal(start().status, 97);
});

test("missing keys stop the check before starting GSD", async () => {
	const run = spawnSync(process.execPath, ["tests/live/provider-check.ts"], { env: {}, encoding: "utf8" });
	assert.equal(run.status, 1);
	assert.match(run.stderr, /LIVE_TEST_ANTHROPIC_API_KEY.*live-providers/);
	await assert.rejects(main({ LIVE_TEST_ANTHROPIC_API_KEY: String(1) }), /LIVE_TEST_OPENAI_API_KEY.*live-providers/);
});
