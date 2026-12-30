/**
 * gsd-pi e2e: MCP servers of a project and the answer for the project.
 *
 * Runs the built CLI in each kind of start. An extension in the throwaway GSD home
 * calls the real mcp_discover tool and the connection test at session start. The
 * servers of the project only count their starts and requests.
 */

import { describe, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

import { createTmpProject, gsdAsync, type AsyncChild } from "./_shared/index.ts";

const binary = process.env.GSD_SMOKE_BINARY;
const skip = binary && existsSync(binary) ? false : "GSD_SMOKE_BINARY is not set to a built loader";
const require = createRequire(import.meta.url);
const sdkUrl = (path: string) => pathToFileURL(require.resolve(`@modelcontextprotocol/sdk/${path}`)).href;

const CALLER_EXTENSION = `
import { writeFileSync } from "node:fs";
import mcpClient from "../mcp-client/index.js";
import { testMcpServerConnection } from "../mcp-client/manager.js";
export default function (pi) {
	pi.on("session_start", async (_event, ctx) => {
		const tools = new Map();
		mcpClient({ on() {}, registerTool: (tool) => tools.set(tool.name, tool) });
		const result = {};
		for (const server of ["local", "remote", "own"]) {
			const discover = await tools.get("mcp_discover").execute("call", { server }, undefined, () => {}, ctx)
				.then((answer) => answer.content[0].text, (error) => error.message);
			const test = await testMcpServerConnection(server, { timeoutMs: 10000 });
			result[server] = { discover, test: test.ok ? "ok" : test.error };
		}
		writeFileSync(process.env.E2E_RESULT, JSON.stringify(result));
	});
}
`;

type Result = Record<"local" | "remote" | "own", { discover: string; test: string }>;

async function createFixture(t: TestContext) {
	const project = createTmpProject({ gsdSkeleton: true });
	const home = createTmpProject();
	const children: AsyncChild[] = [];
	const requests = { remote: 0, own: 0 };
	const http = createServer(async (req, res) => {
		requests[req.url === "/own" ? "own" : "remote"] += 1;
		if (req.method !== "POST") return void res.writeHead(405).end();
		const server = new McpServer({ name: "demo", version: "1.0.0" }, { capabilities: { tools: {} } });
		server.tool("demo_tool", "Demo", {}, async () => ({ content: [{ type: "text", text: "ok" }] }));
		const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
		await server.connect(transport);
		await transport.handleRequest(req, res);
	});
	// The programs end before their folders go.
	t.after(async () => {
		await Promise.all(children.map((cli) => cli.kill()));
		http.closeAllConnections();
		http.close();
		for (const { dir } of [project, home]) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
	});
	await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
	const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;

	const gsdHome = join(home.dir, ".gsd");
	const agent = join(gsdHome, "agent");
	const startsPath = join(home.dir, "starts.txt");
	const resultPath = join(home.dir, "result.json");
	const storePath = join(gsdHome, "mcp-stdio-trust.json");
	project.writeFile("server.mjs", [
		'import { appendFileSync } from "node:fs";',
		`import { McpServer } from ${JSON.stringify(sdkUrl("server/mcp.js"))};`,
		`import { StdioServerTransport } from ${JSON.stringify(sdkUrl("server/stdio.js"))};`,
		`appendFileSync(${JSON.stringify(startsPath)}, "start\\n");`,
		'const server = new McpServer({ name: "demo", version: "1.0.0" }, { capabilities: { tools: {} } });',
		'server.tool("demo_tool", "Demo", {}, async () => ({ content: [{ type: "text", text: "ok" }] }));',
		'process.stdin.on("end", () => process.exit(0));',
		"await server.connect(new StdioServerTransport());",
	].join("\n"));
	project.writeFile(".mcp.json", JSON.stringify({
		mcpServers: { local: { command: process.execPath, args: [join(project.dir, "server.mjs")] }, remote: { url: `${url}/remote` } },
	}));
	mkdirSync(join(agent, "extensions", "e2e-caller"), { recursive: true });
	writeFileSync(join(agent, "extensions", "e2e-caller", "index.js"), CALLER_EXTENSION);
	writeFileSync(join(gsdHome, "mcp.json"), JSON.stringify({ mcpServers: { own: { url: `${url}/own` } } }));
	const writeSettings = (settings: object) => writeFileSync(join(agent, "settings.json"), JSON.stringify({
		defaultProvider: "local", defaultModel: "m", retry: { enabled: false }, ...settings,
	}));
	writeSettings({});
	writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { local: {
		baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "none", models: [{ id: "m", name: "m", contextWindow: 1000, maxTokens: 100 }],
	} } }));
	const env = { HOME: home.dir, USERPROFILE: home.dir, GSD_HOME: gsdHome, E2E_RESULT: resultPath, PI_OFFLINE: "1", TERM: "xterm-256color" };

	const terminalPath = join(home.dir, "terminal.mjs");
	writeFileSync(terminalPath, `import { spawnSync } from "node:child_process";
const command = ["stty cols 120 rows 40;", process.execPath, ${JSON.stringify(binary)}, ...process.argv.slice(2)].join(" ");
spawnSync("script", ["-qfec", command, "/dev/null"], { stdio: "inherit" });`);

	/** Runs the CLI until the extension wrote its result. `answer` is for each question about an MCP server. */
	async function run(args: string[], { answer, terminal }: { answer?: boolean; terminal?: boolean } = {}) {
		rmSync(resultPath, { force: true });
		rmSync(startsPath, { force: true });
		requests.remote = requests.own = 0;
		const cli = gsdAsync(args, { cwd: project.dir, env, ...(terminal ? { binary: terminalPath } : {}) }, { detached: terminal === true });
		children.push(cli);
		const questions = new Map<string, string>();
		await cli.waitFor(() => {
			for (const line of cli.stdout().split("\n").slice(0, -1)) {
				if (!line.includes('"method":"confirm"')) continue;
				const { id, title } = JSON.parse(line) as { id: string; title: string };
				if (questions.has(id)) continue;
				questions.set(id, title);
				cli.child.stdin?.write(`${JSON.stringify({ type: "extension_ui_response", id, confirmed: answer === true })}\n`);
			}
			return existsSync(resultPath) && readFileSync(resultPath, "utf-8").endsWith("}");
		}, 60_000);
		// Without its terminal, the CLI ends. Headless mode ends itself, and its own child.
		if (terminal) cli.killGroup();
		if (terminal || args.includes("headless")) await cli.done();
		else await cli.kill();
		return {
			result: JSON.parse(readFileSync(resultPath, "utf-8")) as Result,
			questions: [...questions.values()],
			starts: existsSync(startsPath) ? readFileSync(startsPath, "utf-8").trim().split("\n").length : 0,
			requests: { ...requests },
		};
	}

	return {
		run,
		writeSettings,
		/** The saved answer for the project, or none. */
		answer: (trusted?: boolean) => writeFileSync(join(agent, "trust.json"), JSON.stringify(trusted === undefined ? {} : { [project.dir]: trusted })),
		async approveServers() {
			const { questions } = await run(["--mode", "rpc"], { answer: true });
			assert.equal(questions.length, 2);
		},
		store: () => existsSync(storePath) ? readFileSync(storePath, "utf-8") : undefined,
	};
}

type Run = Awaited<ReturnType<Awaited<ReturnType<typeof createFixture>>["run"]>>;

function assertUsed({ result, questions, starts, requests }: Run, title: string): void {
	for (const server of ["local", "remote", "own"] as const) {
		assert.match(result[server].discover, /demo_tool/, `${title}: ${server}`);
		assert.equal(result[server].test, "ok", `${title}: ${server}`);
	}
	assert.equal(starts, 2, title);
	assert.ok(requests.remote > 0, title);
	assert.deepEqual(questions, [], title);
}

function assertRefused({ result, starts, requests }: Run, reason: RegExp, title: string): void {
	for (const server of ["local", "remote"] as const) {
		assert.match(result[server].discover, reason, `${title}: ${server}`);
		assert.match(result[server].test, reason, `${title}: ${server}`);
	}
	assert.equal(starts, 0, title);
	assert.equal(requests.remote, 0, title);
	assert.equal(result.own.test, "ok", `${title}: the user's own server`);
	assert.ok(requests.own > 0, title);
}

const SAVED_NO = /is skipped: you answered no for .*type \/trust in gsd there, or use gsd --approve \.\.\. for one run\./;
const PARENT_NO = /is skipped: This session inherited a no from the run that started it\./;
const NOT_APPROVED = /Trust required; run mcp_discover/;
const HEADLESS = ["headless", "--json", "status"];
const RPC = ["--mode", "rpc"];

describe("MCP servers of a project and its answer (real-process)", { concurrency: 2, skip }, () => {
	for (const [kind, args] of [
		["terminal", []],
		["print", ["-p", "hello"]],
		["JSON", ["--mode", "json", "-p", "hello"]],
		["RPC", RPC],
		["headless", HEADLESS],
	] as const) {
		const terminal = kind === "terminal";
		test(`a no for the project stops its approved servers, and a later yes uses them without a question (${kind})`, {
			skip: terminal && process.platform !== "linux" ? "needs the Linux script command" : false,
		}, async (t) => {
			const fixture = await createFixture(t);
			await fixture.approveServers();
			const approvals = fixture.store();

			fixture.answer(false);
			const refused = await fixture.run([...args], { terminal });
			assertRefused(refused, kind === "headless" ? PARENT_NO : SAVED_NO, kind);
			assert.deepEqual(refused.questions, []);
			assert.equal(fixture.store(), approvals);

			fixture.answer(true);
			assertUsed(await fixture.run([...args], { terminal }), kind);
		});
	}

	test("--no-approve and defaultProjectTrust \"never\" stop approved servers too", async (t) => {
		const fixture = await createFixture(t);
		await fixture.approveServers();
		fixture.answer(true);
		assertRefused(await fixture.run(["--no-approve", ...RPC]), /is skipped: --no-approve was given\./, "RPC");
		assertRefused(await fixture.run(["--no-approve", ...HEADLESS]), PARENT_NO, "headless");
		fixture.answer();
		fixture.writeSettings({ defaultProjectTrust: "never" });
		for (const args of [RPC, HEADLESS]) {
			assertRefused(await fixture.run(args), /is skipped: there is no answer for .* your setting defaultProjectTrust is "never"/, args.join(" "));
		}
		assertUsed(await fixture.run(["--approve", ...HEADLESS]), "--approve");
	});

	test("without an answer and with a yes for the project, each server needs its own approval", async (t) => {
		const fixture = await createFixture(t);
		for (const trusted of [undefined, true]) {
			fixture.answer(trusted);
			const headless = await fixture.run(HEADLESS);
			assertRefused(headless, NOT_APPROVED, `headless, ${trusted}`);
			assert.deepEqual(headless.questions, []);
			const asked = await fixture.run(RPC, { answer: false });
			assert.deepEqual(asked.questions, ['Trust MCP server "local"?', 'Trust MCP server "remote"?']);
			assert.match(asked.result.local.discover, /was not approved by the user/);
			assert.equal(asked.starts + asked.requests.remote, 0);
		}
		// After a no, a yes for one server would change nothing, so GSD does not ask.
		fixture.answer(false);
		const refused = await fixture.run(RPC, { answer: true });
		assertRefused(refused, SAVED_NO, "no, not approved");
		assert.deepEqual(refused.questions, []);

		fixture.answer();
		await fixture.approveServers();
		for (const args of [RPC, HEADLESS]) assertUsed(await fixture.run(args), `no answer, ${args.join(" ")}`);
	});
});
