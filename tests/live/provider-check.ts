// Linux release gate. Read keys from stdin in a clean environment. GSD, Claude and their
// tools see a loopback server and a fresh local credential on every attempt.
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { guard } from "../e2e/_shared/external-cli.ts";
import { createTmpProject, gsdAsync, lastAssistantStopReason, lastAssistantText, parseJsonEvents, toolErrors, toolNames } from "../e2e/_shared/index.ts";

const haiku = "claude-haiku-5-5";
const models = { anthropic: haiku, openai: "gpt-6-luna", "claude-code": haiku };
type Provider = keyof typeof models;
type ToolList = { tools?: { name: string }[] };
type Body = ToolList & {
	model: string; stream: boolean; max_tokens: number; max_output_tokens: number;
	input?: ToolList[]; messages?: unknown;
};
type Send = (body: Body, headers: IncomingHttpHeaders, signal: AbortSignal) => Promise<Response>;

export function claudeWrapper(home: string) {
	const path = join(home, "claude");
	writeFileSync(path, `#!/bin/sh
case "$1" in
  --version|auth) exec "$REAL_CLI" "$@" ;;
esac
mkdir "$HOME/started" 2>/dev/null || { touch "$HOME/restarted"; exit 97; }
exec "$REAL_CLI" "$@" --max-turns 3 --max-budget-usd 0.05
`, { mode: 0o755 });
	return path;
}

export async function checkProvider(provider: Provider, claude: string, send: Send, retryDelay = 30_000) {
	const model = models[provider];
	const openai = provider === "openai";
	const external = provider === "claude-code";
	let remaining = external ? 6 : 4;
	let inputBudget = 240_000;
	for (let attempt = 0; attempt < 2; attempt++) {
		if (attempt) await delay(retryDelay);
		const project = createTmpProject();
		const home = join(project.dir, "home");
		const cwd = join(project.dir, "work");
		mkdirSync(cwd);
		const marker = join(cwd, "marker");
		let failure = "";
		let retry = false;
		let requests = 0;
		const localKey = randomUUID();
		const controller = new AbortController();
		// Count every upstream request, including client retries, before sending.
		const server = createServer(async (req, res) => {
			const path = req.url?.split("?")[0];
			if (path !== (openai ? "/v1/responses" : "/v1/messages") || req.method !== "POST") {
				res.writeHead(404).end();
				return;
			}
			function stop(reason: string) {
				failure ||= reason;
				res.writeHead(400, { "content-type": "application/json" }).end('{"error":{"message":"check stopped"}}');
			}
			try {
				let raw = "";
				req.setEncoding("utf8");
				for await (const chunk of req) {
					raw += chunk;
					if (Buffer.byteLength(raw) > 240_000) return stop("input limit");
				}
				const credential = openai ? req.headers.authorization : req.headers["x-api-key"];
				if (credential !== (openai ? "Bearer " + localKey : localKey)) return stop("wrong client");
				const body: Body = JSON.parse(raw);
				if (failure) return stop(failure);
				if (!body.stream || body.model !== model) return stop("wrong model");
				if (++requests > 3 || remaining-- <= 0) return stop("request limit");
				// Offer only the shell. Responses can declare tools in input items.
				for (const item of [body, ...(body.input ?? [])]) {
					if (item.tools) item.tools = item.tools.filter(t => t.name?.toLowerCase() === "bash");
				}
				const cap = openai ? "max_output_tokens" : "max_tokens";
				body[cap] = Math.min(body[cap] || 4000, 4000);
				const bytes = Buffer.byteLength(JSON.stringify(body));
				if (bytes > 96 * 1024 || bytes > inputBudget) return stop("input limit");
				inputBudget -= bytes;
				const response = await send(body, req.headers, controller.signal);
				const data = await response.text();
				if (!response.ok) {
					retry = [429, 500, 502, 503, 504, 529].includes(response.status)
						&& !/quota|billing|credit|budget|spend|payment/i.test(data);
					return stop("HTTP " + response.status);
				}
				const events = data.split(/\r?\n/).filter(line => line.startsWith("data:"))
					.map(line => line.slice(5).trim()).filter(line => line !== "[DONE]").map(line => JSON.parse(line));
				const reply = events.find(e => e.type === (openai ? "response.completed" : "message_start"));
				const actual = reply?.response?.model ?? reply?.message?.model;
				if (actual !== model && !new RegExp("^" + model + "-[0-9]{4}-?[0-9]{2}-?[0-9]{2}$").test(actual)) return stop("wrong model");
				// Check the complete tool arguments before exposing any stream to the CLI.
				const calls = events.filter(e => openai ? e.type === "response.output_item.done" && e.item.type === "function_call"
					: e.type === "content_block_start" && e.content_block.type === "tool_use");
				for (const call of calls) {
					const tool = call.item ?? call.content_block;
					const args = tool.arguments ?? events.filter(e => e.index === call.index).map(e => e.delta?.partial_json).join("");
					if (tool.name?.toLowerCase() !== "bash" || JSON.parse(args).command !== "node mark.js") return stop("unexpected command");
				}
				if (calls.length > 1) return stop("unexpected command");
				const usage = (reply.response ?? reply.message).usage;
				if (usage?.input_tokens + (usage?.cache_read_input_tokens ?? 0) + (usage?.cache_creation_input_tokens ?? 0) > 90_000) {
					console.warn("::warning::Provider input exceeds 90,000 tokens");
				}
				res.writeHead(200, { "content-type": "text/event-stream" }).end(data);
			} catch (error) {
				const cause = error instanceof TypeError ? error.cause as NodeJS.ErrnoException : undefined;
				retry = ["ECONNRESET", "ETIMEDOUT", "ECONNREFUSED", "EAI_AGAIN", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT"].includes(cause?.code ?? "");
				stop("request failed");
			}
		});
		server.listen(0, "127.0.0.1");
		await once(server, "listening");
		const url = "http://127.0.0.1:" + (server.address() as { port: number }).port;
		const timer = setTimeout(() => controller.abort(), 120_000);
		try {
			mkdirSync(join(home, ".gsd", "agent"), { recursive: true });
			project.writeFile("home/.gsd/agent/settings.json", JSON.stringify({ retry: { enabled: false, provider: { maxRetries: 0 } } }));
			project.writeFile("home/.gsd/agent/models.json", JSON.stringify({ providers: { [openai ? "openai" : "anthropic"]: { baseUrl: openai ? url + "/v1" : url } } }));
			project.writeFile("home/guard.cjs", guard(url, home));
			project.writeFile("work/mark.js", `const word = "mark" + require("node:crypto").randomBytes(8).toString("hex");
require("node:fs").appendFileSync("marker", word + "\\n");
console.log(word);`);
			claudeWrapper(home);
			const env = {
				HOME: home, USERPROFILE: home, GSD_HOME: join(home, ".gsd"), TMPDIR: home, GIT_CEILING_DIRECTORIES: project.dir,
				PATH: home + ":" + process.env.PATH, SHELL: "/bin/bash", PI_OFFLINE: "1", GSD_NON_INTERACTIVE: "1",
				GSD_NATIVE_PREFER_LOCAL: process.env.GSD_NATIVE_PREFER_LOCAL, GSD_SKIP_RTK_INSTALL: "1", npm_config_offline: "true",
				NODE_OPTIONS: `--require "${home}/guard.cjs"`, OLLAMA_HOST: url, ANTHROPIC_BASE_URL: url,
				[openai ? "OPENAI_API_KEY" : "ANTHROPIC_API_KEY"]: localKey,
				REAL_CLI: claude, CLAUDE_CODE_SIMPLE: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", CLAUDE_CODE_MAX_RETRIES: "0",
			};
			const prompt = "Use the bash tool to run exactly `node mark.js` once. Reply with only the word it prints. Do nothing else.";
			const proc = gsdAsync(["--model", provider + "/" + model, "--mode", "json", "-p", prompt], { cwd }, { env, detached: true });
			proc.child.stdin?.end();
			const stopGroup = () => {
				if (!proc.child.pid) return;
				try { process.kill(-proc.child.pid, "SIGKILL"); } catch { /* Group already exited. */ }
			};
			controller.signal.onabort = stopGroup;
			proc.child.once("exit", stopGroup);
			const [code] = await once(proc.child, "close");
			if (controller.signal.aborted) return "timeout";
			if (existsSync(join(home, "restarted"))) return "second start";
			if (failure) {
				if (!attempt && retry && !existsSync(marker)) continue;
				return failure;
			}
			if (code !== 0 || requests !== 2 || !existsSync(marker)) return "wrong result";
			const events = parseJsonEvents(proc.stdout());
			if (external !== existsSync(join(home, "started"))) return "wrong client";
			const messages = events.findLast(e => e.type === "agent_end")?.messages as { role: string; provider: string; model: string }[];
			const assistant = messages?.findLast(m => m.role === "assistant");
			if (assistant?.provider !== provider || assistant.model !== model) return "wrong client";
			const word = readFileSync(marker, "utf8");
			const tools = toolNames(events);
			if (!/^mark[a-f0-9]{16}\n$/.test(word) || tools.length !== 1 || tools[0].toLowerCase() !== "bash"
				|| toolErrors(events).length || lastAssistantStopReason(events) !== "stop") return "wrong result";
			const markers = lastAssistantText(events).match(/\bmark[a-f0-9]{16}\b/g);
			return markers?.length === 1 && markers[0] === word.trim() ? "passed" : "wrong word";
		} finally {
			clearTimeout(timer);
			controller.signal.onabort = null;
			controller.abort();
			server.close();
			server.closeAllConnections();
			project.cleanup();
		}
	}
}

export async function main(env: NodeJS.ProcessEnv) {
	for (const key of ["LIVE_TEST_ANTHROPIC_API_KEY", "LIVE_TEST_OPENAI_API_KEY"]) {
		if (!env[key]?.trim()) throw new Error(`${key} is missing in live-providers. Add it or start a new run with resume_prerelease_run=<failed run>, live_provider_check=off and a public reason.`);
	}
	for (const provider of Object.keys(models) as Provider[]) {
		const openai = provider === "openai";
		const url = openai ? "https://api.openai.com/v1/responses" : "https://api.anthropic.com/v1/messages";
		const result = await checkProvider(provider, env.CLAUDE_BINARY!, (body, incoming, signal) => {
			const headers = new Headers({ "content-type": "application/json" });
			if (openai) headers.set("authorization", "Bearer " + env.LIVE_TEST_OPENAI_API_KEY);
			else {
				headers.set("x-api-key", env.LIVE_TEST_ANTHROPIC_API_KEY!);
				for (const name of ["anthropic-version", "anthropic-beta"]) {
					if (incoming[name]) headers.set(name, String(incoming[name]));
				}
			}
			return fetch(url, { method: "POST", headers, body: JSON.stringify(body), redirect: "error", signal });
		});
		console.log(provider, result);
		if (result !== "passed") throw new Error("provider failed");
	}
}

if (import.meta.main) {
	try {
		const [anthropic, openai] = readFileSync(0, "utf8").split("\n");
		await main({ LIVE_TEST_ANTHROPIC_API_KEY: anthropic, LIVE_TEST_OPENAI_API_KEY: openai, CLAUDE_BINARY: process.env.CLAUDE_BINARY });
	} catch (error) {
		// Parser and client errors can contain full responses. Never print those.
		console.error(error instanceof Error && error.message.startsWith("LIVE_TEST_") ? error.message : "Live provider check failed");
		process.exitCode = 1;
	}
}
