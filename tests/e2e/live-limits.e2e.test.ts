// The release check's loopback server answers real GSD clients without credentials.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
	["anthropic", "wrong word", "wrong word", 2],
	["anthropic", "extra text", "passed", 2],
	["anthropic", "two words", "wrong word", 2],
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
			assert.ok(Buffer.byteLength(JSON.stringify(body)) <= 98_304);
			const tools = [body, ...(body.input ?? [])].flatMap(item => item.tools ?? []);
			assert.deepEqual(tools.map(tool => tool.name.toLowerCase()), ["bash"]);
			if (scenario === "retry then loop" && requests === 1) return new Response("busy", { status: 529 });
			if (scenario === "lost connection" && requests === 1) throw new TypeError("fetch failed", { cause: { code: "ECONNRESET" } });
			if (scenario === "after command" && requests === 2) return new Response("busy", { status: 529 });
			if (requests === 1 && /^\d+$/.test(scenario)) return new Response(scenario === "429" ? "insufficient_quota" : "overloaded", { status: Number(scenario) });
			const word = JSON.stringify(body.input ?? body.messages).match(/mark[a-f0-9]{16}/)?.[0];
			let answer = scenario.endsWith("loop") ? undefined : word;
			if (word && scenario === "wrong word") answer = word.slice(0, -1) + (word.endsWith("0") ? "1" : "0");
			if (word && scenario === "extra text") answer = "The word is `" + word + "`.";
			if (word && scenario === "two words") answer = word + " " + word;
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

test("main rejects a failed provider task", { skip: !linux }, async t => {
	const send = t.mock.method(globalThis, "fetch", async () => new Response("denied", { status: 401 }));
	await assert.rejects(main({
		LIVE_TEST_OPENAI_API_KEY: randomUUID(), LIVE_TEST_ANTHROPIC_API_KEY: randomUUID(), CLAUDE_BINARY: "/bin/false",
	}), /provider failed/);
	assert.equal(send.mock.callCount(), 1);
});

// Drive the loopback relay directly to reach limits a well-behaved CLI never hits.
for (const [scenario, expected, count] of [
	["two attempts", "request limit", 4], ["total size", "input limit", 2], ["large", "input limit", 0], ["growth", "passed", 2],
	["timeout", "timeout", 0], ["credential", "wrong client", 0], ["request model", "wrong model", 0],
	["second start", "second start", 2], ["assistant model", "wrong client", 2], ["assistant provider", "wrong client", 2],
] as const) {
	test(`relay stops on ${scenario}`, { skip: !linux }, async t => {
		const dir = mkdtempSync(join(tmpdir(), "relay-"));
		t.after(() => { process.env.GSD_SMOKE_BINARY = binary; rmSync(dir, { recursive: true, force: true }); });
		process.env.GSD_SMOKE_BINARY = join(dir, "client.mjs");
		writeFileSync(process.env.GSD_SMOKE_BINARY, `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const { ANTHROPIC_BASE_URL, ANTHROPIC_API_KEY, HOME } = process.env;
const scenario = ${JSON.stringify(scenario)};
const model = "claude-haiku-5-5";
if (scenario === "timeout") { setTimeout(() => {}, 3000); } else {
  for (let i = 0; i < 3; ++i) {
    const response = await fetch(ANTHROPIC_BASE_URL + "/v1/messages", {
      method: "POST", headers: { "x-api-key": scenario === "credential" ? "x" + ANTHROPIC_API_KEY : ANTHROPIC_API_KEY },
      body: JSON.stringify({ model: scenario === "request model" ? "other" : model, stream: true,
        messages: "a".repeat(scenario === "large" ? 100000 : scenario === "two attempts" ? 100 : 80000) }),
    });
    await response.text();
    if (!response.ok || (i === 1 && scenario !== "two attempts" && scenario !== "total size")) break;
  }
  if (scenario === "growth") spawn("bash", ["-c", 'sleep 0.3 && touch "$1"', "_", process.argv[1] + ".late"], { stdio: "inherit" }).unref();
  if (scenario === "second start") writeFileSync(HOME + "/restarted", "");
  const word = "mark0123456789abcdef";
  if (scenario !== "two attempts") writeFileSync("marker", word + "\\n");
  console.log(JSON.stringify({ type: "tool_execution_end", toolName: "bash", isError: false }));
  console.log(JSON.stringify({ type: "agent_end", messages: [{ role: "assistant", stopReason: "stop",
    provider: scenario === "assistant provider" ? "other" : "anthropic", model: scenario === "assistant model" ? "other" : model,
    content: [{ type: "text", text: word }] }] }));
}
`);
		let requests = 0;
		if (scenario === "timeout") {
			const schedule = globalThis.setTimeout;
			t.mock.method(globalThis, "setTimeout", (fn: () => void, ms: number, ...args: unknown[]) =>
				schedule(fn, ms === 120_000 ? 100 : ms, ...args));
		}
		const result = await checkProvider("anthropic", "/bin/false", async body => {
			requests++;
			return scenario === "two attempts" && requests === 2 ? new Response("busy", { status: 529 }) : messages(body.model, "ok");
		}, 0);
		assert.equal(result, expected);
		assert.ok(!existsSync(process.env.GSD_SMOKE_BINARY + ".late"), "a child outlived the attempt");
		assert.equal(requests, count);
	});
}
