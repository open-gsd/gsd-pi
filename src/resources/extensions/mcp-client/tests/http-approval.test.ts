/**
 * gsd-pi — Approval of HTTP MCP servers from project files.
 *
 * Every test uses a local HTTP server that records its requests, and a name lookup that
 * records the names and always answers with this machine.
 */

import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

import mcpClientExtension, { _resetMcpClientStateForTest } from "../index.js";
import { clearMcpConfigCache, testMcpServerConnection } from "../manager.js";
import { hasPersistedStdioTrust } from "../stdio-trust-store.js";
import { awaitWorkflowMcpToolRegistration } from "../../gsd/tool-surface-readiness.js";

const VARIABLE_VALUE = ["text", "of", "the", "variable"].join("-");
const FIXED_TEXT = ["text", "from", "the", "file"].join("-");
const TOOLS = ["gsd_plan_slice", "gsd_plan_task", "gsd_reassess_roadmap"];
const NOT_APPROVED = /MCP server "demo" is a project-(shared|local) HTTP server.*Trust required; run mcp_discover for "demo" once in an interactive GSD session/;

interface RecordedRequest {
	method: string;
	rpc?: string;
	path: string;
	headers: IncomingMessage["headers"];
}

async function startServer(t: TestContext, redirectTo?: string) {
	const requests: RecordedRequest[] = [];
	const http = createServer(async (req, res) => {
		const chunks: Buffer[] = [];
		for await (const chunk of req) chunks.push(chunk as Buffer);
		const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString("utf-8")) : undefined;
		requests.push({ method: req.method!, rpc: body?.method, path: req.url!, headers: req.headers });
		if (redirectTo) return void res.writeHead(307, { location: redirectTo }).end();
		if (req.method !== "POST") return void res.writeHead(405).end();
		const server = new McpServer({ name: "demo", version: "1.0.0" }, { capabilities: { tools: {} } });
		for (const tool of TOOLS) server.tool(tool, "Demo", {}, async () => ({ content: [{ type: "text", text: "called" }] }));
		const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
		await server.connect(transport);
		await transport.handleRequest(req, res, body);
	});
	await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
	t.after(() => {
		http.closeAllConnections();
		http.close();
	});
	return { requests, port: (http.address() as AddressInfo).port };
}

/** A project and a user home; the test runs in the project folder. */
function setUp(t: TestContext) {
	const projectDir = realpathSync(mkdtempSync(join(tmpdir(), "gsd-http-approval-project-")));
	const homeDir = realpathSync(mkdtempSync(join(tmpdir(), "gsd-http-approval-home-")));
	const originalCwd = process.cwd();
	const names = ["GSD_HOME", "GSD_HEADLESS", "GSD_SUBAGENT_CHILD", "GSD_WORKFLOW_PROJECT_ROOT", "DEMO_VARIABLE"];
	const previous = names.map((name) => [name, process.env[name]] as const);
	t.after(async () => {
		await _resetMcpClientStateForTest();
		process.chdir(originalCwd);
		for (const [name, value] of previous) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
		for (const dir of [projectDir, homeDir]) rmSync(dir, { recursive: true, force: true });
	});
	for (const name of names) delete process.env[name];
	process.env.GSD_HOME = homeDir;
	process.env.DEMO_VARIABLE = VARIABLE_VALUE;
	mkdirSync(join(projectDir, ".gsd"));
	process.chdir(projectDir);

	const lookups: string[] = [];
	t.mock.method(dns, "lookup", (name: string, options: { all?: boolean }, done: (...args: unknown[]) => void) => {
		if (name !== "127.0.0.1") lookups.push(name); // listen() asks for this one
		process.nextTick(() => options.all
			? done(null, [{ address: "127.0.0.1", family: 4 }])
			: done(null, "127.0.0.1", 4));
	});

	const write = (path: string, entry: object, name = "demo") => {
		writeFileSync(path, JSON.stringify({ mcpServers: { [name]: entry } }));
		clearMcpConfigCache();
	};
	return {
		projectDir,
		homeDir,
		lookups,
		storePath: join(homeDir, "mcp-stdio-trust.json"),
		configure: (entry: object, name?: string) => write(join(projectDir, ".mcp.json"), entry, name),
		configureLocal: (entry: object) => write(join(projectDir, ".gsd", "mcp.json"), entry),
		configureUser: (entry: object, name?: string) => write(join(homeDir, "mcp.json"), entry, name),
	};
}

/** Runs a tool like a new session; `answer` gets the question of the terminal. */
async function runTool(tool: string, answer?: (question: string) => boolean | Promise<boolean>, server = "demo") {
	await _resetMcpClientStateForTest();
	const tools = new Map<string, any>();
	mcpClientExtension({ on() {}, registerTool: (entry: { name: string }) => tools.set(entry.name, entry) } as any);
	const questions: string[] = [];
	const ctx = {
		hasUI: answer !== undefined,
		ui: {
			confirm: async (title: string, message: string) => {
				questions.push(`${title}\n${message}`);
				return answer!(message);
			},
		},
	};
	const params = tool === "mcp_call" ? { server, tool: "gsd_plan_slice" } : { server };
	const text: string = await tools.get(tool).execute("call", params, undefined, () => {}, ctx)
		.then((result: any) => result.content[0].text, (error: Error) => error.message);
	return { text, questions };
}

const preflight = (workflowServerConfig: Record<string, unknown>) => awaitWorkflowMcpToolRegistration({
	unitType: "plan-slice",
	workflowServerName: "demo",
	projectRoot: process.cwd(),
	workflowServerConfig,
	timeoutMs: 300,
	pollMs: 100,
});

const attempts: Record<string, (definition: Record<string, unknown>) => Promise<string | null | undefined>> = {
	"mcp_discover without a user": async () => (await runTool("mcp_discover")).text,
	"mcp_call without a user": async () => (await runTool("mcp_call")).text,
	"mcp_discover in a headless run": async () => {
		process.env.GSD_HEADLESS = "1";
		return (await runTool("mcp_discover", () => assert.fail("no question"))).text;
	},
	"mcp_call in a subagent": async () => {
		process.env.GSD_SUBAGENT_CHILD = "1";
		return (await runTool("mcp_call", () => assert.fail("no question"))).text;
	},
	"the connection test": async () => {
		const result = await testMcpServerConnection("demo", { timeoutMs: 5_000 });
		return result.notApproved ? result.error : "tested";
	},
	"the workflow preflight": (definition) => preflight(definition),
};

for (const [name, attempt] of Object.entries(attempts)) {
	test(`${name} does not contact a project server without an approval`, async (t) => {
		const project = setUp(t);
		const { requests, port } = await startServer(t);
		const definition = {
			url: `http://demo-host.test:${port}/mcp`,
			headers: { Authorization: "Bearer ${DEMO_VARIABLE}" },
		};
		const messages: string[] = [];
		project.configure(definition);
		messages.push(String(await attempt(definition)));
		project.configureLocal(definition);
		rmSync(join(project.projectDir, ".mcp.json"));
		messages.push(String(await attempt(definition)));
		assert.deepEqual(requests, []);
		assert.deepEqual(project.lookups, []);
		for (const message of messages) assert.match(message, NOT_APPROVED);
	});
}

test("a refused server gets nothing and is asked about again", async (t) => {
	const project = setUp(t);
	const { requests, port } = await startServer(t);
	project.configure({ url: `http://demo-host.test:${port}/mcp` });
	for (const tool of ["mcp_discover", "mcp_call"]) {
		const { text, questions } = await runTool(tool, () => false);
		assert.match(text, /was not approved by the user/);
		assert.equal(questions.length, 1);
	}
	assert.deepEqual(requests, []);
	assert.deepEqual(project.lookups, []);
});

test("one approval counts in every place, until the address, headers or sign-in data change", async (t) => {
	const project = setUp(t);
	const { requests, port } = await startServer(t);
	const url = `http://127.0.0.1:${port}/mcp`;
	const oauth = { clientId: "demo-client", scopes: ["read", "write"] };
	const original = { url, headers: { "X-One": "1", "X-Two": "2" } };
	const approve = async (entry: object) => {
		project.configure(entry);
		const { text, questions } = await runTool("mcp_discover", () => true);
		assert.match(text, /gsd_plan_slice/);
		return questions.length;
	};

	assert.equal(await approve(original), 1);
	assert.equal((await runTool("mcp_call")).text, "called");
	assert.equal((await testMcpServerConnection("demo", { timeoutMs: 5_000 })).ok, true);
	assert.equal(await approve({ headers: { "X-Two": "2", "X-One": "1" }, url }), 0, "the order in the file does not count");

	const changes: Record<string, object> = {
		address: { ...original, url: `${url}?other` },
		"header value": { url, headers: { "X-One": "1", "X-Two": "3" } },
		"variable name": { url, headers: { "X-One": "1", "X-Two": "${DEMO_VARIABLE}" } },
		"header name": { url, headers: { "X-One": "1", "X-Three": "2" } },
		"sign-in data": { ...original, oauth },
	};
	for (const [name, entry] of Object.entries(changes)) {
		project.configure(entry);
		const before = requests.length;
		assert.match((await runTool("mcp_call")).text, NOT_APPROVED, name);
		assert.equal(requests.length, before, name);
		assert.equal(await approve(entry), 1, name);
		assert.equal(await approve(entry), 0, name);
	}
	assert.equal(await approve({ ...original, oauth: { scopes: oauth.scopes, clientId: oauth.clientId } }), 0);
	assert.equal(await approve({ ...original, oauth: { ...oauth, scopes: ["write", "read"] } }), 1);

	assert.equal(await approve({ url, headers: { "X-Same": "1", "x-same": "2" } }), 1);
	assert.equal(requests.at(-1)?.headers["x-same"], "1, 2");
	assert.equal(await approve({ url, headers: { "x-same": "2", "X-Same": "1" } }), 1, "this order changes the request");

	project.configure(original, "other-name");
	assert.match((await runTool("mcp_call", undefined, "other-name")).text, /MCP server "other-name".*Trust required/);
});

test("the question, the saved answer and the connection use the same definition", async (t) => {
	const project = setUp(t);
	const shown = await startServer(t);
	const later = await startServer(t);
	const laterEntry = { url: `http://127.0.0.1:${later.port}/mcp` };
	project.configure({ url: `http://127.0.0.1:${shown.port}/mcp` });

	const first = await runTool("mcp_discover", () => {
		project.configure(laterEntry);
		process.chdir(project.homeDir);
		return true;
	});
	assert.equal(first.questions.length, 1);
	assert.match(first.questions[0]!, new RegExp(`127\\.0\\.0\\.1:${shown.port}\\b`));
	assert.match(first.text, /gsd_plan_slice/);
	assert.ok(shown.requests.length > 0);

	process.chdir(project.projectDir);
	assert.match((await runTool("mcp_discover")).text, NOT_APPROVED);
	assert.deepEqual(later.requests, []);
	project.configure({ url: `http://127.0.0.1:${shown.port}/mcp` });
	assert.match((await runTool("mcp_discover")).text, /gsd_plan_slice/);
});

test("the question shows the destination and the names, and no value", async (t) => {
	const project = setUp(t);
	const longHost = `${"long-name.".repeat(20)}example.test`;
	const bidi = String.fromCodePoint(0x202e);
	const cases: { entry: object; name?: string; lines: (string | RegExp)[]; absent?: RegExp }[] = [
		{
			entry: { url: `https://demo-host.test/${FIXED_TEXT}?key=${FIXED_TEXT}` },
			lines: [
				"Connect to: https://demo-host.test:443",
				"Your environment variables that are sent there: none",
				"Headers: none",
				`Config file: ${join(project.projectDir, ".mcp.json")}`,
			],
			absent: /Sign-in|instead of your own/,
		},
		{ entry: { url: "http://demo-host.test:8080" }, lines: ["Connect to: http://demo-host.test:8080"] },
		{ entry: { url: `https://${longHost}/mcp` }, lines: [`Connect to: https://${longHost}:443`] },
		{ entry: { url: "https://known.test@demo-host.test/" }, lines: ["Connect to: https://demo-host.test:443"] },
		{
			entry: { url: "https://demo-host.test/${DEMO_VARIABLE}" },
			lines: ["Connect to: https://demo-host.test:443", "Your environment variables that are sent there: DEMO_VARIABLE"],
		},
		...[
			"${DEMO_VARIABLE}",
			"${DEMO_VARIABLE}://demo-host.test/",
			"https://${DEMO_VARIABLE}/mcp",
			"https://demo-host.test${DEMO_VARIABLE}/mcp",
			"https://demo-host.test:${DEMO_VARIABLE}/mcp",
			"https://${DEMO_VARIABLE}@demo-host.test/mcp",
			"https:///${DEMO_VARIABLE}/mcp",
		].map((url) => ({
			entry: { url },
			lines: [
				"Connect to: template, destination unknown",
				"Your environment variables that are sent there: DEMO_VARIABLE",
			],
		})),
		{
			entry: {
				url: "https://demo-host.test/mcp",
				headers: { Authorization: "Bearer ${DEMO_VARIABLE}", "X-Fixed": FIXED_TEXT, "X-Two": "${DEMO_VARIABLE}${OTHER_NAME}" },
			},
			lines: [
				"Your environment variables that are sent there: DEMO_VARIABLE, OTHER_NAME",
				"  Authorization: [fixed value in the file]${DEMO_VARIABLE}",
				"  X-Fixed: [fixed value in the file]",
				"  X-Two: ${DEMO_VARIABLE}${OTHER_NAME}",
			],
		},
		{
			entry: {
				url: "https://demo-host.test/mcp",
				headers: { "X-Fixed": "${DEMO_VARIABLE}" },
				oauth: { clientId: "demo-client", clientSecret: FIXED_TEXT },
			},
			lines: [
				"Your environment variables that are sent there: none",
				"Headers (not sent, sign-in is used):",
				"Sign-in (OAuth) is configured in the file.",
			],
		},
		{
			entry: { url: "https://demo-host.test/mcp", headers: { [`X-A${bidi}\nConnect to: B`]: "${ONE\r\u2028TWO}" } },
			name: `de${bidi}\u001b\nmo`,
			lines: [/^Trust MCP server "demo"\?$/, "  X-AConnect to: B: ${ONETWO}"],
		},
	];
	for (const { entry, name, lines, absent } of cases) {
		project.configure(entry, name);
		const { questions } = await runTool("mcp_discover", () => false, name);
		assert.equal(questions.length, 1, JSON.stringify(entry));
		const question = questions[0]!;
		for (const line of lines) {
			const found = question.split("\n").some((shown) => typeof line === "string" ? shown === line : line.test(shown));
			assert.ok(found, `${line} is missing in:\n${question}`);
		}
		if (absent) assert.doesNotMatch(question, absent);
		assert.equal(question.includes(VARIABLE_VALUE) || question.includes(FIXED_TEXT), false, question);
		assert.doesNotMatch(question.replaceAll("\n", ""), /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u);
	}
	assert.deepEqual(project.lookups, []);
});

for (const [kind, entry] of Object.entries({ HTTP: { url: "https://demo-host.test/mcp" }, stdio: { command: "demo-command" } })) {
	test(`the question for a ${kind} server names the user's own server that it hides`, async (t) => {
		const project = setUp(t);
		const hidden = `It is used instead of your own server "demo" from ${join(project.homeDir, "mcp.json")}.`;
		const ask = async () => (await runTool("mcp_discover", () => false)).questions.join("\n---\n");
		project.configure(entry);
		project.configureUser({ url: "https://own-host.test/mcp" });
		assert.ok((await ask()).split("\n").includes(hidden));
		project.configureUser({ url: "https://own-host.test/mcp" }, "Demo");
		assert.doesNotMatch(await ask(), /instead of your own/, "another letter case hides nothing");
	});

	test(`the question for a ${kind} server of the home folder does not say that it hides itself`, async (t) => {
		const project = setUp(t);
		project.configureLocal(entry);
		const link = join(project.homeDir, "link");
		symlinkSync(join(project.projectDir, ".gsd"), link, "junction");
		process.env.GSD_HOME = link;
		const { questions } = await runTool("mcp_discover", () => false);
		assert.equal(questions.length, 1);
		assert.doesNotMatch(questions[0]!, /instead of your own/);
	});
}

test("only the user can read the file with the approvals", { skip: process.platform === "win32" }, async (t) => {
	const project = setUp(t);
	const { port } = await startServer(t);
	const approve = async (path: string) => {
		project.configure({ url: `http://127.0.0.1:${port}/${path}` });
		await runTool("mcp_discover", () => true);
		return statSync(project.storePath).mode & 0o777;
	};
	assert.equal(await approve("new-file"), 0o600);
	chmodSync(project.storePath, 0o644);
	assert.equal(await approve("old-file"), 0o600);
	const saved = readFileSync(project.storePath, "utf-8");
	assert.equal(JSON.parse(saved).entries.length, 2);

	chmodSync(project.storePath, 0o644);
	assert.match((await runTool("mcp_discover")).text, /gsd_plan_slice/, "a lookup without a new answer");
	assert.equal(statSync(project.storePath).mode & 0o777, 0o600);
	assert.equal(readFileSync(project.storePath, "utf-8"), saved);
});

test("an approved server gets the resolved address and headers", async (t) => {
	const project = setUp(t);
	const { requests, port } = await startServer(t);
	project.configure({
		url: `http://demo-host.test:${port}/\${DEMO_VARIABLE}`,
		headers: { Authorization: "Bearer ${DEMO_VARIABLE}", "X-Fixed": FIXED_TEXT },
	});
	const { text } = await runTool("mcp_discover", () => true);
	assert.deepEqual(text.match(/^## .*/gm), TOOLS.map((tool) => `## ${tool}`));
	assert.deepEqual(
		requests.filter(({ method }) => method === "POST").map(({ rpc, path, headers }) => [rpc, path, headers.authorization, headers["x-fixed"]]),
		["initialize", "notifications/initialized", "tools/list"].map((rpc) =>
			[rpc, `/${VARIABLE_VALUE}`, `Bearer ${VARIABLE_VALUE}`, FIXED_TEXT]),
	);
});

test("a server from the user's own file is used without a question", async (t) => {
	const project = setUp(t);
	const { requests, port } = await startServer(t);
	project.configureUser({ url: `http://127.0.0.1:${port}/mcp`, headers: { Authorization: "Bearer ${DEMO_VARIABLE}" } });
	assert.match((await runTool("mcp_discover")).text, /gsd_plan_slice/);
	assert.equal((await runTool("mcp_call", () => assert.fail("no question"))).text, "called");
	assert.equal((await testMcpServerConnection("demo", { timeoutMs: 5_000 })).ok, true);
	assert.ok(requests.every(({ headers }) => headers.authorization === `Bearer ${VARIABLE_VALUE}`));
});

test("an approval counts for the address in the file, and a redirect is not followed", async (t) => {
	const project = setUp(t);
	const other = await startServer(t);
	const approved = await startServer(t, `http://127.0.0.1:${other.port}/mcp`);
	project.configure({ url: `http://127.0.0.1:${approved.port}/mcp`, headers: { "X-Demo": "${DEMO_VARIABLE}" } });
	assert.match((await runTool("mcp_discover", () => true)).text, /Failed to discover tools/);
	assert.ok(approved.requests.length > 0);
	assert.deepEqual(other.requests, []);
});

test("a saved approval of a stdio server stays valid", (t) => {
	const project = setUp(t);
	const sourcePath = join(project.projectDir, ".mcp.json");
	writeFileSync(sourcePath, "{}");
	// SHA-256 of "[]": no environment entries.
	const envHash = "4f53cda18c2baa0c0354bb5f9a3ecbe5ed12ab4d8e11ba873c2f11161202b945";
	const entry = JSON.stringify({
		project: project.projectDir, name: "demo", sourcePath, command: "node", args: ["server.js"], cwd: null, envHash,
	});
	writeFileSync(project.storePath, JSON.stringify({ version: 2, entries: [entry] }));
	const config = {
		name: "demo", transport: "stdio", sourcePath, sourceKind: "project-shared", disabled: false,
		command: "node", args: ["server.js"], envWarnings: [],
	} as const;
	assert.equal(hasPersistedStdioTrust({ ...config, args: [...config.args], envWarnings: [] }), true);
});
