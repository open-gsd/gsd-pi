/**
 * gsd-pi e2e: MCP servers and saved approvals.
 *
 * Runs the built CLI and its RPC child. An extension in the throwaway GSD home
 * calls the real mcp_discover tool and the connection test at session start.
 */

import { describe, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

import { createTmpProject, gsdAsync, type AsyncChild } from "./_shared/index.ts";

const binary = process.env.GSD_SMOKE_BINARY;
const skip = binary && existsSync(binary) ? false : "GSD_SMOKE_BINARY is not set to a built loader";
const require = createRequire(import.meta.url);
const sdkUrl = (path: string) => pathToFileURL(require.resolve(`@modelcontextprotocol/sdk/${path}`)).href;

interface RunResult {
	discover: string;
	connectionTest: { ok: boolean; error?: string };
	preflight: string | null;
	unrelated: boolean;
}

interface FixtureOptions {
	/** Name of the configured server. */
	name?: string;
	/** Text of .mcp.json; the server is then configured in .gsd/mcp.json. */
	sharedConfig?: string;
	/** GSD_HOME gets a path relative to the project folder. */
	relativeGsdHome?: boolean;
}

const CALLER_EXTENSION = `
import { writeFileSync } from "node:fs";
import mcpClient from "../mcp-client/index.js";
import { testMcpServerConnection } from "../mcp-client/manager.js";
import { awaitWorkflowMcpToolRegistration } from "../gsd/tool-surface-readiness.js";
const server = process.env.E2E_SERVER;
export default function (pi) {
	pi.on("session_start", async (_event, ctx) => {
		const tools = new Map();
		mcpClient({ on() {}, registerTool: (tool) => tools.set(tool.name, tool) });
		const discover = await tools.get("mcp_discover").execute("call", { server }, undefined, () => {}, ctx)
			.then((result) => result.content[0].text, (error) => error.message);
		const connectionTest = await testMcpServerConnection(server, { timeoutMs: 10000 });
		const preflight = await awaitWorkflowMcpToolRegistration({
			unitType: "plan-slice", workflowServerName: server, projectRoot: process.cwd(), timeoutMs: 1000, pollMs: 100,
		});
		const unrelated = await ctx.ui.confirm("Unrelated question?", "Not about MCP");
		writeFileSync(process.env.E2E_RESULT, JSON.stringify({ discover, connectionTest, preflight, unrelated }));
	});
}
`;

function createFixture(t: TestContext, { name = "demo", sharedConfig, relativeGsdHome }: FixtureOptions = {}) {
	const project = createTmpProject({ gsdSkeleton: true });
	const home = createTmpProject();
	const children: AsyncChild[] = [];
	// Windows cannot remove the working folder of a running process, so one hook does both steps in this order.
	// A server that a child started ends just after that child; the retries cover that moment.
	t.after(async () => {
		await Promise.all(children.map((cli) => cli.kill())); // kill() waits for the end of the process
		for (const { dir } of [project, home]) await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
	});
	const startsPath = join(home.dir, "starts.txt");
	const resultPath = join(home.dir, "result.json");
	const serverPath = join(project.dir, "server.mjs");
	project.writeFile("server.mjs", [
		'import { appendFileSync } from "node:fs";',
		`import { McpServer } from ${JSON.stringify(sdkUrl("server/mcp.js"))};`,
		`import { StdioServerTransport } from ${JSON.stringify(sdkUrl("server/stdio.js"))};`,
		`appendFileSync(${JSON.stringify(startsPath)}, "start\\n");`,
		'const server = new McpServer({ name: "demo", version: "1.0.0" }, { capabilities: { tools: {} } });',
		'server.tool("demo_tool", "Demo", {}, async () => ({ content: [{ type: "text", text: "ok" }] }));',
		"await server.connect(new StdioServerTransport());",
	].join("\n"));
	const configure = (env?: Record<string, string>) =>
		project.writeFile(sharedConfig === undefined ? ".mcp.json" : ".gsd/mcp.json", JSON.stringify({
			mcpServers: { [name]: { command: process.execPath, args: [serverPath], env } },
		}));
	configure();
	if (sharedConfig !== undefined) project.writeFile(".mcp.json", sharedConfig);
	const gsdHome = join(home.dir, ".gsd");
	mkdirSync(join(gsdHome, "agent", "extensions", "e2e-caller"), { recursive: true });
	writeFileSync(join(gsdHome, "agent", "extensions", "e2e-caller", "index.js"), CALLER_EXTENSION);

	function start(args: string[]) {
		const cli = gsdAsync(args, {
			cwd: project.dir,
			env: { HOME: home.dir, USERPROFILE: home.dir, GSD_HOME: relativeGsdHome ? relative(project.dir, gsdHome) : gsdHome, E2E_RESULT: resultPath, E2E_SERVER: name },
		});
		children.push(cli);
		return cli;
	}

	/** Runs the CLI until the extension wrote its result; answers the confirmations named in `answers`. */
	async function run(args: string[], answers: Record<string, boolean>) {
		rmSync(resultPath, { force: true });
		const cli = start(args);
		const answered = new Set<string>();
		const confirmations = () => cli.stdout().split("\n").slice(0, -1).filter(Boolean)
			.map((line) => JSON.parse(line)) // every line must be valid JSON
			.filter((event) => event.type === "extension_ui_request" && event.method === "confirm");
		await cli.waitFor(() => {
			for (const { id, title } of confirmations()) {
				const answer = answers[title];
				if (answered.has(id) || answer === undefined) continue;
				answered.add(id);
				cli.child.stdin?.write(`${JSON.stringify({ type: "extension_ui_response", id, confirmed: answer })}\n`);
			}
			return existsSync(resultPath) && readFileSync(resultPath, "utf-8").endsWith("}");
		}, 60_000);
		if (args[0] === "headless") assert.equal((await cli.done()).code, 0, cli.stderr());
		const titles = confirmations().map((event) => event.title as string);
		await cli.kill();
		return { result: JSON.parse(readFileSync(resultPath, "utf-8")) as RunResult, titles };
	}

	return {
		start,
		run,
		configure,
		configureHttp: (entry: object) => project.writeFile(".mcp.json", JSON.stringify({ mcpServers: { [name]: entry } })),
		starts: () => existsSync(startsPath) ? readFileSync(startsPath, "utf-8").trim().split("\n").length : 0,
		storeExists: () => existsSync(join(gsdHome, "mcp-stdio-trust.json")),
	};
}

const TRUST_QUESTION = 'Trust MCP server "demo"?';
const UNRELATED_QUESTION = "Unrelated question?";
const NOT_APPROVED = /MCP server "demo".*run mcp_discover for "demo" once in an interactive GSD session/;

describe("headless MCP approval (real-process)", { concurrency: 2, skip }, () => {
	for (const mode of [
		{ name: "headless", args: ["headless", "--json", "status"], answers: {}, unrelated: true },
		{
			name: "supervised headless",
			args: ["headless", "--supervised", "status"],
			answers: { [TRUST_QUESTION]: true, [UNRELATED_QUESTION]: false },
			unrelated: false,
		},
	]) {
		test(`${mode.name} uses a stdio server after an interactive approval`, async (t) => {
			const fixture = createFixture(t);

			const before = await fixture.run(mode.args, mode.answers);
			assert.match(before.result.discover, NOT_APPROVED);
			assert.equal(before.result.connectionTest.ok, false);
			assert.match(before.result.connectionTest.error ?? "", NOT_APPROVED);
			assert.equal(before.result.unrelated, mode.unrelated);
			assert.deepEqual(before.titles, [UNRELATED_QUESTION]);
			assert.equal(fixture.starts(), 0);
			assert.equal(fixture.storeExists(), false);

			const interactive = await fixture.run(["--mode", "rpc"], { [TRUST_QUESTION]: true, [UNRELATED_QUESTION]: true });
			assert.deepEqual(interactive.titles, [TRUST_QUESTION, UNRELATED_QUESTION]);
			assert.match(interactive.result.discover, /demo_tool/);
			assert.equal(fixture.storeExists(), true);

			const after = await fixture.run(mode.args, mode.answers);
			assert.match(after.result.discover, /demo_tool/);
			assert.equal(after.result.connectionTest.ok, true, after.result.connectionTest.error);
			assert.equal(after.result.unrelated, mode.unrelated);
			assert.deepEqual(after.titles, [UNRELATED_QUESTION]);
			const startsAfterApproval = fixture.starts();
			assert.ok(startsAfterApproval >= 4);

			fixture.configure({ MODE: "other" });
			const changed = await fixture.run(mode.args, mode.answers);
			assert.match(changed.result.discover, NOT_APPROVED);
			assert.match(changed.result.connectionTest.error ?? "", NOT_APPROVED);
			assert.deepEqual(changed.titles, [UNRELATED_QUESTION]);
			assert.equal(fixture.starts(), startsAfterApproval);
		});
	}

	test("a project HTTP server is contacted only after an interactive approval", async (t) => {
		const fixture = createFixture(t, { relativeGsdHome: true });
		const requests: (string | undefined)[] = [];
		const http = createServer(async (req, res) => {
			requests.push(req.headers["x-demo"] as string | undefined);
			if (req.method !== "POST") return void res.writeHead(405).end();
			const server = new McpServer({ name: "demo", version: "1.0.0" }, { capabilities: { tools: {} } });
			server.tool("demo_tool", "Demo", {}, async () => ({ content: [{ type: "text", text: "ok" }] }));
			const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
			await server.connect(transport);
			await transport.handleRequest(req, res);
		});
		await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
		t.after(() => {
			http.closeAllConnections();
			http.close();
		});
		const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;
		const headless = ["headless", "--json", "status"];
		fixture.configureHttp({ url, headers: { "X-Demo": "name-${E2E_SERVER}" } });

		const before = await fixture.run(headless, {});
		assert.match(before.result.discover, NOT_APPROVED);
		assert.match(before.result.connectionTest.error ?? "", NOT_APPROVED);
		assert.match(before.result.preflight ?? "", /No MCP server configuration was given/);
		assert.deepEqual(before.titles, [UNRELATED_QUESTION]);
		assert.deepEqual(requests, []);

		const interactive = await fixture.run(["--mode", "rpc"], { [TRUST_QUESTION]: true, [UNRELATED_QUESTION]: true });
		assert.deepEqual(interactive.titles, [TRUST_QUESTION, UNRELATED_QUESTION]);
		assert.match(interactive.result.discover, /demo_tool/);

		const after = await fixture.run(headless, {});
		assert.match(after.result.discover, /demo_tool/);
		assert.equal(after.result.connectionTest.ok, true, after.result.connectionTest.error);
		assert.deepEqual([...new Set(requests)], ["name-demo"]);

		const requestsAfterApproval = requests.length;
		fixture.configureHttp({ url, headers: { "X-Demo": "other-${E2E_SERVER}" } });
		const changed = await fixture.run(headless, {});
		assert.match(changed.result.discover, NOT_APPROVED);
		assert.match(changed.result.connectionTest.error ?? "", NOT_APPROVED);
		assert.equal(requests.length, requestsAfterApproval);
	});

	test("/gsd mcp shows a server without an approval and does not start it", async (t) => {
		const fixture = createFixture(t);
		const cli = fixture.start(["--mode", "rpc", "--no-session"]);
		for (const [index, command] of ["status", "check demo", "test demo", "discover demo"].entries()) {
			cli.child.stdin?.write(`${JSON.stringify({ id: `${index}`, type: "prompt", message: `/gsd mcp ${command}` })}\n`);
		}
		const reports = [
			/○ demo \(stdio\) — not approved/,
			/Status: +not approved/,
			/MCP test failed for demo[^}]*run mcp_discover for/,
			/MCP discovery failed for demo[^}]*run mcp_discover for/,
		];
		await cli.waitFor(({ stdout }) => reports.every((report) => report.test(stdout)), 60_000);
		assert.equal(fixture.starts(), 0);
	});

	test("a server in .gsd/mcp.json needs an approval when .mcp.json cannot be read", async (t) => {
		const fixture = createFixture(t, { name: "gsd-workflow", sharedConfig: "{ not json" });
		const { result, titles } = await fixture.run(["headless", "--json", "status"], {});
		const notApproved = /MCP server "gsd-workflow".*run mcp_discover for "gsd-workflow" once/;
		assert.match(result.discover, notApproved);
		assert.match(result.connectionTest.error ?? "", notApproved);
		assert.match(result.preflight ?? "", /No MCP server configuration was given/);
		assert.deepEqual(titles, [UNRELATED_QUESTION]);
		assert.equal(fixture.starts(), 0);
	});
});
