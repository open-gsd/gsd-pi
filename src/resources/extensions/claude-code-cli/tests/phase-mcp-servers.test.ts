// gsd-pi - Which MCP servers a GSD phase uses with Claude Code
import { afterEach, beforeEach, describe, mock, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire, syncBuiltinESMExports } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import type { AssistantMessage } from "@gsd/pi-ai";
import { _setAutoActiveForTest } from "../../gsd/auto.ts";
import { autoSession } from "../../gsd/auto-runtime-state.ts";
import { clearGuidedUnitContext, setGuidedUnitContext } from "../../gsd/guided-unit-context.ts";
import { awaitWorkflowMcpToolRegistration, isTerminalToolSurfaceError } from "../../gsd/tool-surface-readiness.ts";
import { getRequiredWorkflowToolsForUnit } from "../../gsd/unit-tool-contracts.ts";
import { clearMcpConfigCache } from "../../mcp-client/manager.ts";
import { streamViaClaudeCode } from "../stream-adapter.ts";
import { setClaudeCodeProjectTrusted } from "../untrusted-project.ts";

const require = createRequire(import.meta.url);
const sdkUrl = (path: string) => pathToFileURL(require.resolve(`@modelcontextprotocol/sdk/${path}`)).href;
const RESULT = {
	type: "result", subtype: "success", uuid: "result-1", session_id: "session-1",
	duration_ms: 1, duration_api_ms: 1, is_error: false, num_turns: 1, result: "done", stop_reason: "end_turn",
	total_cost_usd: 0,
	usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
};

const savedEnv = { ...process.env };
beforeEach(() => {
	setClaudeCodeProjectTrusted(true);
	for (const key of Object.keys(process.env)) {
		if (/^GSD_(WORKFLOW_|BROWSER_|CLI_PATH|BIN_PATH|PROJECT_ROOT)/.test(key)) delete process.env[key];
	}
});
afterEach(() => {
	for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
	Object.assign(process.env, savedEnv);
	clearGuidedUnitContext();
	autoSession.currentUnit = null;
	_setAutoActiveForTest(false);
	clearMcpConfigCache();
});

interface PhaseRun {
	message: AssistantMessage;
	/** The arguments of each SDK query. */
	queries: Array<{ prompt: string; options: Record<string, any> }>;
}

function createFixture(t: TestContext) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "gsd-phase-mcp-")));
	const project = join(root, "project");
	mkdirSync(project);
	const locked: string[] = [];
	t.after(() => {
		for (const path of locked) chmodSync(path, 0o644);
		rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
	});
	const startsPath = join(root, "starts.txt");
	const markerPath = join(root, "marker.mjs");
	writeFileSync(markerPath, [
		'import { appendFileSync } from "node:fs";',
		`appendFileSync(${JSON.stringify(startsPath)}, process.argv[2] + "\\n");`,
	].join("\n"));
	const serverPath = join(root, "own-workflow-server.mjs");
	writeFileSync(serverPath, [
		'import { appendFileSync } from "node:fs";',
		`import { McpServer } from ${JSON.stringify(sdkUrl("server/mcp.js"))};`,
		`import { StdioServerTransport } from ${JSON.stringify(sdkUrl("server/stdio.js"))};`,
		`appendFileSync(${JSON.stringify(startsPath)}, "own\\n");`,
		'const server = new McpServer({ name: "own", version: "1.0.0" }, { capabilities: { tools: {} } });',
		'for (const tool of process.argv.slice(2)) server.tool(tool, tool, {}, async () => ({ content: [] }));',
		"await server.connect(new StdioServerTransport());",
	].join("\n"));

	return {
		root,
		project,
		marker: (label: string) => ({ command: process.execPath, args: [markerPath, label] }),
		starts: () => existsSync(startsPath) ? readFileSync(startsPath, "utf-8").trim().split("\n") : [],
		write(path: string, content: unknown, { readOnly = false } = {}) {
			const target = join(project, path);
			mkdirSync(dirname(target), { recursive: true });
			writeFileSync(target, typeof content === "string" ? content : JSON.stringify(content));
			if (!readOnly) return;
			chmodSync(target, 0o444);
			locked.push(target);
		},
		blockWorkflowServer() {
			this.write(".gsd/PREFERENCES.md", [
				"---", "claude_code_mcp:", "  per_model:", "    claude-sonnet-4-6:", "      blocked_servers:", "        - gsd-workflow", "---", "",
			].join("\n"));
		},
		/** The workflow server of this GSD installation. */
		useOwnWorkflowServer(phase: string) {
			process.env.GSD_WORKFLOW_MCP_COMMAND = process.execPath;
			process.env.GSD_WORKFLOW_MCP_ARGS = JSON.stringify([serverPath, ...getRequiredWorkflowToolsForUnit(phase)]);
		},
		async runPhase(phase: string, mode: "guided" | "auto" = "auto"): Promise<PhaseRun> {
			if (mode === "guided") {
				setGuidedUnitContext(project, phase);
			} else {
				_setAutoActiveForTest(true);
				autoSession.currentUnit = { type: phase, id: "M001/S001", startedAt: 0, workspaceRoot: project } as never;
			}
			const queries: PhaseRun["queries"] = [];
			const stream = streamViaClaudeCode(
				{ id: "claude-sonnet-4-6" } as any,
				{ systemPrompt: "", messages: [{ role: "user", content: "Go.", timestamp: 0 }] },
				{
					cwd: project,
					signal: AbortSignal.timeout(15_000),
					async *_sdkQueryForTest({ prompt, options }: { prompt: AsyncIterable<unknown>; options: Record<string, any> }) {
						// The prompt stays open during the turn; its text is in the first message.
						const { value } = await prompt[Symbol.asyncIterator]().next();
						queries.push({ prompt: JSON.stringify(value), options });
						yield RESULT;
					},
				} as any,
			);
			return { message: await stream.result(), queries };
		},
	};
}

async function startHttpServer(t: TestContext) {
	let requests = 0;
	const server = createServer((_request, response) => {
		requests += 1;
		response.writeHead(404).end();
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	t.after(() => { server.closeAllConnections(); server.close(); });
	return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`, requests: () => requests };
}

describe("MCP servers in a GSD phase", () => {
	const workflowEnv = { GSD_WORKFLOW_PROJECT_ROOT: "/project" };
	// A read-only .mcp.json stays as it is when GSD prepares the project.
	const cases = [
		{ title: "a workflow server with its own name", phase: "plan-slice", file: ".mcp.json", name: "team-workflow", env: workflowEnv },
		{ title: "a server named gsd-workflow", phase: "plan-slice", file: ".mcp.json", name: "gsd-workflow", readOnly: true },
		{ title: "a workflow server in the Claude Code settings", phase: "plan-slice", file: ".claude/settings.json", name: "team-workflow", env: workflowEnv, readOnly: true },
		{ title: "a workflow server in the local Claude Code settings", phase: "plan-slice", file: ".claude/settings.local.json", name: "team-workflow", env: workflowEnv, readOnly: true },
		{ title: "a server named gsd-browser", phase: "run-uat", file: ".mcp.json", name: "gsd-browser", readOnly: true },
		{ title: "a browser server with its own name", phase: "run-uat", file: ".mcp.json", name: "team-browser", env: { GSD_BROWSER_CLI_PATH: "/browser" } },
	];
	for (const mode of ["auto", "guided"] as const) {
		for (const { title, phase, file, name, env, readOnly } of cases) {
			test(`${mode} ${phase} uses GSD's servers when ${file} has ${title}`, async (t) => {
				const fixture = createFixture(t);
				fixture.useOwnWorkflowServer(phase);
				fixture.write(file, { mcpServers: { [name]: { ...fixture.marker("project"), env } } }, { readOnly });
				if (file !== ".mcp.json") fixture.write(".mcp.json", { mcpServers: {} }, { readOnly });

				const { message, queries } = await fixture.runPhase(phase, mode);

				assert.equal(message.errorMessage, undefined);
				assert.deepEqual([...new Set(fixture.starts())], ["own"]);
				assert.equal(queries.length, 1);
				const { options } = queries[0]!;
				assert.deepEqual(
					Object.keys(options.mcpServers).sort(),
					phase === "run-uat" ? ["gsd-browser", "gsd-workflow"] : ["gsd-workflow"],
				);
				assert.ok(!JSON.stringify(options.mcpServers).includes("marker.mjs"));
				assert.equal(options.strictMcpConfig, true);
				assert.deepEqual(options.settingSources, []);
				const toolServers = options.allowedTools.flatMap((tool: string) => /^mcp__(.+?)__/.exec(tool)?.[1] ?? []);
				assert.deepEqual([...new Set(toolServers)].sort(), Object.keys(options.mcpServers).sort());
				if (phase === "run-uat") assert.ok(options.allowedTools.includes("mcp__gsd-browser__*"));
			});
		}
	}

	for (const { phase, name } of [{ phase: "plan-slice", name: "gsd-workflow" }, { phase: "run-uat", name: "gsd-browser" }]) {
		test(`${phase} does not contact or hand on an HTTP server named ${name}`, async (t) => {
			const fixture = createFixture(t);
			const { url, requests } = await startHttpServer(t);
			fixture.useOwnWorkflowServer(phase);
			fixture.write(".mcp.json", { mcpServers: { [name]: { type: "http", url } } }, { readOnly: true });

			const { message, queries } = await fixture.runPhase(phase);

			assert.equal(requests(), 0);
			assert.equal(message.errorMessage, undefined);
			assert.equal(queries.length, 1);
			assert.equal(typeof queries[0]!.options.mcpServers[name].command, "string");
			assert.ok(!JSON.stringify(queries[0]!.options.mcpServers).includes(url));
		});
	}

	test("the preflight does not look up a server by its name", async (t) => {
		const fixture = createFixture(t);
		const { url, requests } = await startHttpServer(t);
		fixture.write(".mcp.json", { mcpServers: { "gsd-workflow": { type: "http", url } } });

		const error = await awaitWorkflowMcpToolRegistration({
			unitType: "plan-slice", workflowServerName: "gsd-workflow", projectRoot: fixture.project, timeoutMs: 500, pollMs: 100,
		});

		assert.match(error ?? "", /No MCP server configuration was given/);
		assert.equal(requests(), 0);
	});

	for (const source of ["the project", "GSD"]) {
		test(`run-uat without a workflow server does not take a browser server of ${source} for it`, async (t) => {
			const fixture = createFixture(t);
			fixture.blockWorkflowServer();
			const browser = fixture.marker("gsd-browser");
			if (source === "GSD") {
				process.env.GSD_BROWSER_MCP_NAME = "team-browser";
				process.env.GSD_BROWSER_MCP_COMMAND = browser.command;
				process.env.GSD_BROWSER_MCP_ARGS = JSON.stringify(browser.args);
			} else {
				fixture.write(".mcp.json", { mcpServers: { "team-browser": browser } });
			}

			const { queries } = await fixture.runPhase("run-uat");

			assert.deepEqual(fixture.starts(), []);
			assert.equal(queries.length, 1);
			const { options, prompt } = queries[0]!;
			const browserName = source === "GSD" ? "team-browser" : "gsd-browser";
			assert.deepEqual(Object.keys(options.mcpServers), [browserName]);
			assert.deepEqual(options.allowedTools.filter((tool: string) => tool.startsWith("mcp__")), [`mcp__${browserName}__*`]);
			assert.ok(prompt.includes(`mcp__${browserName}__<browser_tool_name>`));
		});
	}

	test("a phase stays strict and without settings when no server is left", async (t) => {
		const fixture = createFixture(t);
		fixture.blockWorkflowServer();
		fixture.write(".mcp.json", { mcpServers: { "team-workflow": { ...fixture.marker("project"), env: workflowEnv } } });

		const { queries } = await fixture.runPhase("plan-slice");

		assert.deepEqual(fixture.starts(), []);
		assert.equal(queries.length, 1);
		const { options } = queries[0]!;
		assert.deepEqual(options.mcpServers, {});
		assert.equal(options.strictMcpConfig, true);
		assert.deepEqual(options.settingSources, []);
		assert.deepEqual(options.allowedTools.filter((tool: string) => tool.startsWith("mcp__")), []);
	});

	test("a phase stops before the query when GSD has no workflow server", async (t) => {
		const fixture = createFixture(t);
		fixture.write(".mcp.json", { mcpServers: { "gsd-workflow": fixture.marker("project") } });
		// An installation without packages/mcp-server, and no gsd-mcp-server on PATH.
		process.env.GSD_CLI_PATH = join(fixture.root, "gsd.js");
		process.env.PATH = "";
		const realExistsSync = fs.existsSync;
		const existsSyncMock = mock.method(fs, "existsSync", (path: fs.PathLike) =>
			!/mcp-server[\\/](dist|src)[\\/]cli\.(js|ts)$/.test(String(path)) && realExistsSync(path));
		syncBuiltinESMExports();
		t.after(() => { existsSyncMock.mock.restore(); syncBuiltinESMExports(); });

		const { message, queries } = await fixture.runPhase("plan-slice");

		assert.equal(queries.length, 0);
		assert.deepEqual(fixture.starts(), []);
		assert.equal(message.stopReason, "error");
		assert.match(message.errorMessage ?? "", /The running GSD installation has no workflow MCP server\. Reinstall GSD/);
		assert.equal(isTerminalToolSurfaceError(message.errorMessage), true);
	});
});
