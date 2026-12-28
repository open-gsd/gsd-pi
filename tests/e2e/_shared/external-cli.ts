import assert from "node:assert/strict";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { delimiter, dirname, join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { processStartIdentity } from "../../../src/resources/extensions/gsd/process-start-identity.ts";
import { redactSecrets } from "../../../src/resources/extensions/gsd/redact-secrets.ts";
import { type AsyncChild, createTmpProject, gsdAsync, smokeBinaryAvailable, stripAnsi } from "./index.ts";

const windows = process.platform === "win32";
export const answer = "ANSWER-ONCE";

const actions = [
	{ name: "Bash", input: { command: 'echo ran >> "$HOME/marker"', description: "Mark this execution" } },
	{
		name: "mcp__gsd-workflow__gsd_decision_save",
		input: { scope: "test", decision: "Provider", choice: "Local", rationale: "Offline test" },
	},
];

type Block = { type: string; tool_use_id: string; is_error?: boolean };
type MessageRequest = {
	model: string;
	messages: { content: Block[] | string }[];
	stream?: boolean;
	tools?: { name: string }[];
};

async function messagesApi(t: TestContext) {
	const requests: string[][] = [];
	const server = createServer(async (req, res) => {
		if (req.url?.split("?")[0] !== "/v1/messages") {
			// Ollama discovery is routed here too. Report it as unavailable.
			const count = req.url?.startsWith("/v1/messages/count_tokens");
			res.writeHead(count ? 200 : 404, { "content-type": "application/json" }).end('{"input_tokens":1}');
			return;
		}
		let data = "";
		req.setEncoding("utf8");
		for await (const chunk of req) data += chunk;
		const { model, messages, stream, tools }: MessageRequest = JSON.parse(data);
		const usage = { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
		const message = { type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage };
		const results = messages.flatMap(m =>
			Array.isArray(m.content) ? m.content.filter(b => b.type === "tool_result") : [],
		);
		const main = tools?.some(tool => tool.name === "Bash");
		if (main) requests.push(results.map(b => b.is_error ? "error" : b.tool_use_id));
		// Claude Code may also request a title or other metadata without the task tools.
		if (!stream) {
			res.writeHead(200, { "content-type": "application/json" });
			res.end(JSON.stringify({ ...message, id: "metadata", content: [{ type: "text", text: "Title" }], stop_reason: "end_turn" }));
			return;
		}
		const index = results.length;
		const next = main ? actions[index] : undefined;
		const block = next ? { type: "tool_use", id: `toolu_${index}`, name: next.name, input: {} } : { type: "text", text: "" };
		const delta = next ? { type: "input_json_delta", partial_json: JSON.stringify(next.input) } : { type: "text_delta", text: answer };
		res.writeHead(200, { "content-type": "text/event-stream" });
		for (const event of [
			{ type: "message_start", message: { ...message, id: `msg_${index}` } },
			{ type: "content_block_start", index: 0, content_block: block },
			{ type: "content_block_delta", index: 0, delta },
			{ type: "content_block_stop", index: 0 },
			{ type: "message_delta", delta: { stop_reason: next ? "tool_use" : "end_turn", stop_sequence: null }, usage },
			{ type: "message_stop" },
		]) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
		res.end();
	});
	server.listen(0, "127.0.0.1").unref();
	await once(server, "listening");
	t.after(() => {
		server.close();
		server.closeAllConnections();
	});
	const address = server.address();
	assert.ok(address && typeof address === "object" && address.address === "127.0.0.1");
	return { url: `http://127.0.0.1:${address.port}`, requests };
}

// Loaded by GSD and its Node children, including the SDK's cli.js. Block TCP
// before DNS and leave evidence even if a client catches the connection error.
export function guard(url: string, home: string) {
	const identityModule = fileURLToPath(new URL("../../../src/resources/extensions/gsd/process-start-identity.ts", import.meta.url));
	return `
const fs = require("node:fs");
const { Socket } = require("node:net");
const home = ${JSON.stringify(home)};
const url = ${JSON.stringify(url)};
const pid = home + "/pid-" + process.pid;
if (require("node:worker_threads").isMainThread) {
	const identity = require(${JSON.stringify(identityModule)}).processStartIdentity(process.pid);
	fs.writeFileSync(pid + ".start", identity ?? "");
	fs.writeFileSync(pid, "");
	// Only the guarded process can signal itself. A PID can be reused
	// between checking its start time and sending a signal from the parent.
	if (identity) fs.watchFile(pid + ".stop", { persistent: false, interval: 50 }, stat => {
		if (stat.nlink) process.kill(process.pid, "SIGKILL");
	});
	process.on("exit", () => fs.writeFileSync(pid, "exiting"));
}
function reject(reason) {
	fs.appendFileSync(home + "/blocked", reason + "\\n");
	throw new Error(reason);
}
const sdk = process.argv[1]?.includes("claude-agent-sdk");
if (process.env.ANTHROPIC_BASE_URL !== url && (sdk || process.env.REAL_CLI)) {
	reject("Unexpected or missing API URL");
}
// The Agent SDK deliberately removes NODE_OPTIONS. Put the guard back on
// the actual spawn, including Windows, where GSD starts the SDK's cli.js instead of claude.cmd.
const cp = require("node:child_process");
const required = ["NODE_OPTIONS", "GIT_CEILING_DIRECTORIES", "GSD_HOME", "TMPDIR"];
const isolation = Object.fromEntries(required.map(key => [key, process.env[key]]));
for (const method of ["spawn", "spawnSync"]) {
	const spawn = cp[method];
	cp[method] = function (...args) {
		const options = args.at(-1);
		if (options?.env) args[args.length - 1] = { ...options, env: { ...options.env, ...isolation } };
		return spawn(...args);
	};
}
require("node:module").syncBuiltinESMExports();
const connect = Socket.prototype.connect;
Socket.prototype.connect = function (...args) {
	const [options, host] = Array.isArray(args[0]) ? args[0] : args;
	// Local IPC uses named pipes or Unix sockets, without a TCP port.
	if ((typeof options === "string" && !/^\\d+$/.test(options)) || (options.path && !options.port)) {
		return connect.apply(this, args);
	}
	const target = "http://" + (options.host ?? host) + ":" + (options.port ?? options);
	if (target !== url) reject("Blocked " + target);
	if (sdk) fs.writeFileSync(home + "/connected", "");
	return connect.apply(this, args);
};
`;
}

const cursor = `#!/usr/bin/env node
const assert = require("node:assert/strict");
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") console.log("2026.07.23");
else if (args[0] === "status") console.log("Logged in");
else if (args[0] === "--list-models") console.log("composer-2.5 - Composer 2.5");
else {
	assert.deepEqual(args, ["-p", args[1], "--output-format", "stream-json", "--model", "composer-2.5", "--workspace", process.cwd(), "--trust"]);
	assert.match(args[1], /Run the fixture/);
	fs.appendFileSync(process.env.HOME + "/marker", "ran\\n");
	process.stdout.write(fs.readFileSync(process.env.REPLAY));
}
`;

// Include the RPC and MCP grandchildren. A headless interrupt can return
// before RPC has stopped, and the SDK can leave a child on a failed turn.
export async function stopChildren(home: string) {
	for (const file of readdirSync(home).filter(name => /^pid-\d+$/.test(name))) {
		const pid = Number(file.slice(4));
		assert.ok(Number.isSafeInteger(pid) && pid > 1);
		const marker = join(home, file);
		const start = existsSync(marker + ".start") && readFileSync(marker + ".start", "utf8");
		// Missing start times and recycled PIDs are never evidence of ownership.
		if (start && processStartIdentity(pid) === start) {
			if (!readFileSync(marker, "utf8")) writeFileSync(marker + ".stop", "");
			const deadline = Date.now() + 5_000;
			while (processStartIdentity(pid) === start) {
				assert.ok(Date.now() < deadline, `process ${pid} did not stop`);
				await delay(20);
			}
		}
		for (const suffix of ["", ".start", ".stop"]) rmSync(marker + suffix, { force: true });
	}
}

function outputTail(text: string) {
	// Filter complete lines before truncating, so a long credential cannot lose its label.
	return stripAnsi(text).trimEnd().split(/\r?\n/).slice(-5).map(line => {
		if (/key|token|secret|passw|auth|bearer|credential|cookie|sk-|[\w+/=.-]{32,}/i.test(line)) return "[redacted]";
		return redactSecrets(line).slice(-300);
	}).join("\n") || "(empty)";
}

function diagnostics(proc: Pick<AsyncChild, "stdout" | "stderr">) {
	return `stdout:\n${outputTail(proc.stdout())}\nstderr:\n${outputTail(proc.stderr())}`;
}

export async function waitForClose(proc: Pick<AsyncChild, "child" | "stdout" | "stderr">, timeoutMs = 90_000) {
	const signal = AbortSignal.timeout(timeoutMs);
	try {
		return await once(proc.child, "close", { signal });
	} catch (error) {
		if (!signal.aborted) throw error;
		throw new Error(`CLI did not close within ${timeoutMs}ms\n${diagnostics(proc)}`);
	}
}

export async function externalCli(t: TestContext) {
	const binary = smokeBinaryAvailable();
	assert.ok(binary.ok, binary.reason);
	const sdk = createRequire(realpathSync(process.env.GSD_SMOKE_BINARY!)).resolve("@anthropic-ai/claude-agent-sdk");
	const cli = join(dirname(sdk), "cli.js");
	const { url, requests } = await messagesApi(t);
	const { dir: home, cleanup } = createTmpProject();
	t.after(async () => {
		await stopChildren(home);
		const blocked = join(home, "blocked");
		const violations = existsSync(blocked) ? readFileSync(blocked, "utf8") : "";
		cleanup();
		assert.ok(!existsSync(home), "home still exists after cleanup");
		assert.equal(violations, "");
	});

	const tmp = join(home, "tmp");
	mkdirSync(tmp);
	const preload = join(home, "guard.cjs");
	writeFileSync(preload, guard(url, home));
	if (windows) {
		writeFileSync(join(home, "cursor-agent.cmd"), "@exit /b 1\r\n");
	} else {
		writeFileSync(join(home, "cursor-agent"), cursor, { mode: 0o755 });
	}
	writeFileSync(join(home, windows ? "claude.cmd" : "claude"), windows ? `@echo off
if "%1"=="--version" (echo 2.1.83 Claude Code & exit /b 0)
if "%1 %2"=="auth status" (echo {"loggedIn":true} & exit /b 0)
exit /b 1
` : `#!/bin/sh
case "$1" in
	--version) echo "2.1.83 (Claude Code)" ;;
	auth) echo '{"loggedIn":true}' ;;
	*) exec node "$REAL_CLI" "$@" ;;
esac
`, { mode: 0o755 });

	// Replace the harness environment entirely. In particular, inherit no
	// logins, provider settings, proxies, NODE_OPTIONS or user configuration.
	// Windows prefers any native claude.exe over our .cmd shim, even later on PATH.
	const path = [dirname(process.execPath), ...(process.env.PATH ?? "").split(delimiter)]
		.filter(dir => dir && (!windows || !["claude.exe", "cursor-agent.exe"].some(name => existsSync(join(dir, name)))));
	const env: NodeJS.ProcessEnv = {
		HOME: home, USERPROFILE: home, GSD_HOME: join(home, ".gsd"), TMPDIR: tmp, TMP: tmp, TEMP: tmp,
		GIT_CEILING_DIRECTORIES: dirname(home), GSD_NON_INTERACTIVE: "1", GSD_SKIP_RTK_INSTALL: "1", PI_OFFLINE: "1",
		GSD_NATIVE_PREFER_LOCAL: process.env.GSD_NATIVE_PREFER_LOCAL,
		PATH: [home, ...path].join(delimiter),
		npm_config_offline: "true",
		SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec, PATHEXT: process.env.PATHEXT,
		SHELL: windows ? undefined : "/bin/bash",
		REAL_CLI: cli, REPLAY: fileURLToPath(new URL("../fixtures/cursor-agent.jsonl", import.meta.url)),
		NODE_OPTIONS: `--require "${preload.replaceAll("\\", "/")}"`,
		OLLAMA_HOST: url, ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: "fixture",
		// Bare mode suppresses headless plugin updates, including the GitHub blocklist fetch.
		CLAUDE_CODE_SIMPLE: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
	};
	const project = createTmpProject({ git: true, gsdSkeleton: true });
	async function run(args: string[], auto = false) {
		const proc = gsdAsync(args, { cwd: project.dir }, { env });
		proc.child.stdin?.end();
		async function interruptAfterTurn() {
			if (!auto) return;
			// One complete agent turn, including the tool results. A second
			// initial request already proves replay, so stop on that too.
			try {
				await proc.waitFor(({ stdout }) =>
					requests.length > 3 || /"type":"agent_end".*\n/.test(stdout), 70_000);
			} catch {
				// waitFor includes both raw streams in its error.
				throw new Error(`CLI exited early or did not finish its first turn within 70000ms\n${diagnostics(proc)}`);
			}
			await proc.kill();
		}
		const [[code]] = await Promise.all([waitForClose(proc), interruptAfterTurn()]);
		await stopChildren(home);
		return { code, stdout: stripAnsi(proc.stdout()), stderr: stripAnsi(proc.stderr()) };
	}
	function check(provider: "Claude" | "Cursor") {
		if (provider === "Claude") {
			assert.equal(requests.filter(ids => ids.length === 0).length, 1, "expected one initial provider request");
			assert.deepEqual(requests, [[], ["toolu_0"], ["toolu_0", "toolu_1"]]);
			assert.ok(existsSync(join(home, "connected")), "the network guard must run in the SDK CLI");
		}
		const runs = readFileSync(join(home, "marker"), "utf8").trim().split(/\r?\n/);
		assert.deepEqual(runs, ["ran"], "expected exactly one external Bash execution");
	}
	return { project, run, check };
}
