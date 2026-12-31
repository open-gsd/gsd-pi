/**
 * gsd-pi — MCP manager tests.
 *
 * File Purpose: Behaviour coverage for shared MCP config management and
 * side-effect-free connection testing.
 */

import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, join, relative } from "node:path";
import { pathToFileURL } from "node:url";

import {
	clearMcpConfigCache,
	deleteProjectLocalMcpServer,
	getMcpServerConfig,
	readMcpManagementStatus,
	readMcpServerConfigs,
	setProjectLocalMcpServerDisabled,
	testMcpServerConnection,
	upsertProjectLocalMcpServer,
	type ManagedMcpServerConfig,
} from "../manager.js";
import { hasPersistedStdioTrust, httpTrustKey, persistStdioTrust, saveTrustKey } from "../stdio-trust-store.js";
import { decideProjectTrust } from "../../../shared/project-trust.js";
import { ensureProjectWorkflowMcpConfig } from "../../gsd/mcp-project-config.js";

function makeProject(): { projectDir: string; gsdHomeDir: string; cleanup: () => void } {
	const projectDir = mkdtempSync(join(tmpdir(), "gsd-mcp-manager-project-"));
	const gsdHomeDir = mkdtempSync(join(tmpdir(), "gsd-mcp-manager-home-"));
	mkdirSync(join(projectDir, ".gsd"), { recursive: true });
	return {
		projectDir,
		gsdHomeDir,
		cleanup: () => {
			rmSync(projectDir, { recursive: true, force: true });
			rmSync(gsdHomeDir, { recursive: true, force: true });
			clearMcpConfigCache();
		},
	};
}

test("getMcpServerConfig prefers the exact name, and without one takes the first server in any letter case", (t) => {
	const { projectDir, gsdHomeDir, cleanup } = makeProject();
	t.after(cleanup);
	writeFileSync(join(projectDir, ".mcp.json"), JSON.stringify({ mcpServers: { SHARED: { command: "first" } } }));
	writeFileSync(join(projectDir, ".gsd", "mcp.json"), JSON.stringify({ mcpServers: { shared: { command: "second" } } }));

	for (const [name, command] of [["shared", "second"], [" shared ", "second"], ["SHARED", "first"], ["Shared", "first"]] as const) {
		assert.equal(getMcpServerConfig(name, { projectDir, gsdHomeDir })?.command, command, name);
	}
});

test("the exact name of the user's own server comes before another letter case in the project", async (t) => {
	const { projectDir, gsdHomeDir, cleanup } = makeProject();
	t.after(cleanup);
	setEnv(t, { GSD_HOME: gsdHomeDir });
	const { serverPath, starts } = writeCountingServer(projectDir);
	writeFileSync(join(projectDir, ".mcp.json"), JSON.stringify({ mcpServers: { CaseTool: { command: "project" } } }));
	writeFileSync(join(gsdHomeDir, "mcp.json"), JSON.stringify({ mcpServers: { casetool: { command: process.execPath, args: [serverPath] } } }));
	persistStdioTrust(readMcpServerConfigs({ projectDir }).find(({ name }) => name === "casetool")!, projectDir);

	decideProjectTrust({ folder: projectDir, agentDir: join(gsdHomeDir, "agent"), flag: false });
	const own = await testMcpServerConnection("casetool", { projectDir, timeoutMs: 10_000 });
	assert.deepEqual([own.ok, starts().length], [true, 1], own.error);
	assert.equal(
		(await testMcpServerConnection("CaseTool", { projectDir })).error,
		`MCP server "CaseTool" from ${join(projectDir, ".mcp.json")} is skipped: --no-approve was given.`,
	);
});

function setEnv(t: TestContext, values: Record<string, string>): void {
	const previous = Object.keys(values).map((key) => [key, process.env[key]] as const);
	Object.assign(process.env, values);
	t.after(() => {
		for (const [key, value] of previous) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});
}

/** Writes an MCP server with one tool that notes each start, and the env value it got, in a file. */
function writeCountingServer(projectDir: string): { serverPath: string; starts: () => string[] } {
	const require = createRequire(import.meta.url);
	const mcpModuleUrl = pathToFileURL(require.resolve("@modelcontextprotocol/sdk/server/mcp.js")).href;
	const stdioModuleUrl = pathToFileURL(require.resolve("@modelcontextprotocol/sdk/server/stdio.js")).href;
	const startsPath = join(projectDir, "starts.txt");
	const serverPath = join(projectDir, "counting-mcp-server.mjs");
	writeFileSync(
		serverPath,
		[
			'import { appendFileSync } from "node:fs";',
			`appendFileSync(${JSON.stringify(startsPath)}, "start:" + (process.env.FROM_FILE ?? "") + "\\n");`,
			`const { McpServer } = await import(${JSON.stringify(mcpModuleUrl)});`,
			`const { StdioServerTransport } = await import(${JSON.stringify(stdioModuleUrl)});`,
			'const server = new McpServer({ name: "fake", version: "1.0.0" }, { capabilities: { tools: {} } });',
			'server.tool("fake_tool", "Fake", {}, async () => ({ content: [{ type: "text", text: "ok" }] }));',
			'await server.connect(new StdioServerTransport());',
		].join("\n"),
		"utf-8",
	);
	return {
		serverPath,
		starts: () => existsSync(startsPath) ? readFileSync(startsPath, "utf-8").trim().split("\n") : [],
	};
}

test("MCP connection test starts a stdio server only after the user approved it", async (t) => {
	const { projectDir, gsdHomeDir, cleanup } = makeProject();
	t.after(cleanup);
	setEnv(t, { GSD_HOME: gsdHomeDir });
	const { serverPath, starts } = writeCountingServer(projectDir);
	const config = upsertProjectLocalMcpServer(
		{ name: "local", transport: "stdio", command: process.execPath, args: [serverPath] },
		{ projectDir },
	);

	const refused = await testMcpServerConnection("local", { projectDir, timeoutMs: 10_000 });
	assert.equal(refused.ok, false);
	assert.match(refused.error ?? "", /run mcp_discover for "local" once in an interactive GSD session/);
	assert.deepEqual(starts(), []);
	assert.equal(existsSync(join(gsdHomeDir, "mcp-stdio-trust.json")), false);

	persistStdioTrust(config, projectDir);
	const approved = await testMcpServerConnection("local", { projectDir, timeoutMs: 10_000 });
	assert.equal(approved.ok, true, approved.error);
	assert.equal(starts().length, 1);
});

test("a no for the project stops its approved servers, not the user's own ones", async (t) => {
	const { projectDir, gsdHomeDir, cleanup } = makeProject();
	t.after(cleanup);
	setEnv(t, { GSD_HOME: gsdHomeDir });
	const { serverPath, starts } = writeCountingServer(projectDir);
	const stdio = { command: process.execPath, args: [serverPath] };
	writeFileSync(join(projectDir, ".mcp.json"), JSON.stringify({ mcpServers: { "local\u001b": stdio, remote: { url: "http://127.0.0.1:9/mcp" } } }));
	writeFileSync(join(gsdHomeDir, "mcp.json"), JSON.stringify({ mcpServers: { own: { url: "http://127.0.0.1:9/mcp" } } }));
	persistStdioTrust(getMcpServerConfig("local\u001b", { projectDir })!, projectDir);
	saveTrustKey(httpTrustKey(getMcpServerConfig("remote", { projectDir })!, projectDir));
	const store = readFileSync(join(gsdHomeDir, "mcp-stdio-trust.json"), "utf-8");

	assert.equal(decideProjectTrust({ folder: projectDir, agentDir: join(gsdHomeDir, "agent"), flag: false }).trusted, false);
	for (const name of ["local\u001b", "remote"]) {
		const { ok, skipped, notApproved, error } = await testMcpServerConnection(name, { projectDir, timeoutMs: 10_000 });
		assert.deepEqual([ok, skipped, notApproved], [false, true, undefined]);
		assert.match(error ?? "", /^MCP server "(local|remote)" from .*\.mcp\.json is skipped: --no-approve was given\.$/);
	}
	assert.deepEqual(starts(), []);
	assert.equal(readFileSync(join(gsdHomeDir, "mcp-stdio-trust.json"), "utf-8"), store);
	assert.equal((await testMcpServerConnection("own", { projectDir, timeoutMs: 10_000 })).skipped, undefined);
});

test("the reason of a no comes before an unset variable, and names a hidden server of the user", async (t) => {
	const { projectDir, gsdHomeDir, cleanup } = makeProject();
	t.after(cleanup);
	setEnv(t, { GSD_HOME: gsdHomeDir });
	const demo = { command: process.execPath, env: { VALUE: "${MCP_UNSET_EXAMPLE}" } };
	writeFileSync(join(projectDir, ".mcp.json"), JSON.stringify({ mcpServers: { GitHub: demo, other: demo } }));
	writeFileSync(join(gsdHomeDir, "mcp.json"), JSON.stringify({ mcpServers: { GitHub: { command: "own" } } }));
	const check = async (name: string) => {
		const { skipped, error, warnings } = await testMcpServerConnection(name, { projectDir });
		assert.equal(warnings.length, 1);
		return { skipped, error };
	};
	const unset = { skipped: undefined, error: "MCP server config references unset environment variables." };
	assert.deepEqual(await check("GitHub"), unset);

	decideProjectTrust({ folder: projectDir, agentDir: join(gsdHomeDir, "agent"), flag: false });
	const reason = (name: string) => `MCP server "${name}" from ${join(projectDir, ".mcp.json")} is skipped: --no-approve was given.`;
	assert.deepEqual(await check("other"), { skipped: true, error: reason("other") });
	assert.deepEqual(await check("GitHub"), {
		skipped: true,
		error: `${reason("GitHub")} It also hides your own server "GitHub" from ${join(gsdHomeDir, "mcp.json")}. To use yours, give it another name there.`,
	});
});

test("in the home folder, a no does not stop the servers of the user's own file", async (t) => {
	const { projectDir, cleanup } = makeProject();
	t.after(cleanup);
	const gsdHomeDir = join(projectDir, ".gsd");
	setEnv(t, { GSD_HOME: gsdHomeDir });
	const { serverPath, starts } = writeCountingServer(projectDir);
	const config = upsertProjectLocalMcpServer({ name: "own", transport: "stdio", command: process.execPath, args: [serverPath] }, { projectDir });
	assert.equal(config.sourceKind, "project-local");
	persistStdioTrust(config, projectDir);
	decideProjectTrust({ folder: projectDir, agentDir: join(gsdHomeDir, "agent"), flag: false });

	const tested = await testMcpServerConnection("own", { projectDir, timeoutMs: 10_000 });
	assert.equal(tested.ok, true, tested.error);
	assert.equal(starts().length, 1);
});

test("an approval covers the command, arguments, folder and environment of the server", async (t) => {
	const { projectDir, gsdHomeDir, cleanup } = makeProject();
	t.after(cleanup);
	setEnv(t, { GSD_HOME: gsdHomeDir });
	const config: ManagedMcpServerConfig = {
		name: "local",
		transport: "stdio",
		sourcePath: join(projectDir, ".mcp.json"),
		sourceKind: "project-shared",
		disabled: false,
		command: "node",
		args: ["server.js"],
		cwd: projectDir,
		env: { FIRST: "plain-value", SECOND: "2" },
		envWarnings: [],
	};
	persistStdioTrust(config, projectDir);

	assert.equal(hasPersistedStdioTrust({ ...config, env: { SECOND: "2", FIRST: "plain-value" } }, projectDir), true);
	const changes: Partial<ManagedMcpServerConfig>[] = [
		{ command: "bun" },
		{ args: ["other.js"] },
		{ cwd: gsdHomeDir },
		{ env: { FIRST: "changed", SECOND: "2" } },
		{ env: { FIRST: "plain-value" } },
		{ env: { FIRST: "plain-value", SECOND: "2", THIRD: "3" } },
		{ env: undefined },
	];
	for (const change of changes) {
		assert.equal(hasPersistedStdioTrust({ ...config, ...change }, projectDir), false, JSON.stringify(change));
	}
	const store = readFileSync(join(gsdHomeDir, "mcp-stdio-trust.json"), "utf-8");
	assert.equal(store.includes("plain-value"), false);
	assert.equal(store.includes("FIRST"), false);
});

test("an approval counts for every path to the same folder and for no other folder", async (t) => {
	const { projectDir, gsdHomeDir, cleanup } = makeProject();
	t.after(cleanup);
	setEnv(t, { GSD_HOME: gsdHomeDir });
	const linkDir = join(gsdHomeDir, "link");
	symlinkSync(projectDir, linkDir, "junction");
	const otherDir = join(gsdHomeDir, "other");
	mkdirSync(join(otherDir, ".gsd"), { recursive: true });
	const { serverPath, starts } = writeCountingServer(projectDir);
	for (const dir of [projectDir, otherDir]) {
		writeFileSync(
			join(dir, ".mcp.json"),
			JSON.stringify({ mcpServers: { local: { command: process.execPath, args: [serverPath] } } }),
			"utf-8",
		);
	}

	persistStdioTrust(getMcpServerConfig("local", { projectDir: linkDir })!, linkDir);
	const same = await testMcpServerConnection("local", { projectDir, timeoutMs: 10_000 });
	assert.equal(same.ok, true, same.error);
	const other = await testMcpServerConnection("local", { projectDir: otherDir, timeoutMs: 10_000 });
	assert.equal(other.notApproved, true);
	assert.equal(starts().length, 1);

	const config = (dir: string) => getMcpServerConfig("local", { projectDir: dir })!;
	const relativeDir = relative(process.cwd(), projectDir);
	assert.equal(hasPersistedStdioTrust(config(relativeDir), relativeDir), true);
	rmSync(linkDir, { recursive: true });
	symlinkSync(otherDir, linkDir, "junction");
	clearMcpConfigCache();
	assert.equal(hasPersistedStdioTrust(config(linkDir), linkDir), false, "the link leads to another folder now");
	assert.equal(existsSync(join(projectDir, ".mcp.json")), true);
});

test("MCP connection test looks for the browser command only for the browser server", async (t) => {
	const { projectDir, gsdHomeDir, cleanup } = makeProject();
	t.after(cleanup);
	const binDir = join(gsdHomeDir, "bin");
	const lookedUp = join(gsdHomeDir, "looked-up");
	const isWindows = process.platform === "win32";
	const standIn = join(binDir, isWindows ? "gsd-browser.cmd" : "gsd-browser");
	mkdirSync(binDir);
	writeFileSync(standIn, isWindows
		? `@echo off\r\necho x>"${lookedUp}"\r\necho gsd-browser 0.0.1\r\n`
		: `#!/bin/sh\necho x > "${lookedUp}"\necho gsd-browser 0.0.1\n`);
	chmodSync(standIn, 0o755);
	setEnv(t, { GSD_HOME: gsdHomeDir, PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}` });
	const entry = { command: process.execPath, args: [join(projectDir, "missing.js")] };
	writeFileSync(join(projectDir, ".mcp.json"), JSON.stringify({
		mcpServers: { local: entry, "gsd-workflow": entry, "gsd-browser": entry },
	}));

	for (const name of ["local", "gsd-workflow"]) {
		const result = await testMcpServerConnection(name, { projectDir, timeoutMs: 10_000 });
		assert.equal(result.notApproved, true, name);
		assert.equal(existsSync(lookedUp), false, name);
	}
	const browser = await testMcpServerConnection("gsd-browser", { projectDir, timeoutMs: 10_000 });
	assert.equal(browser.notApproved, true);
	assert.equal(existsSync(lookedUp), true, "the stand-in must be found");
});

test("MCP connection test needs an approval for a server with the name of an object method", async (t) => {
	const { projectDir, gsdHomeDir, cleanup } = makeProject();
	t.after(cleanup);
	setEnv(t, { GSD_HOME: gsdHomeDir, GSD_BROWSER_MCP_ENABLED: "0" });
	writeFileSync(join(projectDir, ".mcp.json"), JSON.stringify({ mcpServers: { toString: { command: "" } } }));

	const result = await testMcpServerConnection("toString", { projectDir, timeoutMs: 10_000 });
	assert.equal(result.notApproved, true, result.error);
});

test("the approval message contains no control characters from a server name", async (t) => {
	const { projectDir, gsdHomeDir, cleanup } = makeProject();
	t.after(cleanup);
	setEnv(t, { GSD_HOME: gsdHomeDir });
	const name = "de\u001b[2Kmo\r\n\u0007\u200b";
	writeFileSync(join(projectDir, ".mcp.json"), JSON.stringify({ mcpServers: { [name]: { command: "node" } } }));

	const result = await testMcpServerConnection(name, { projectDir, timeoutMs: 10_000 });
	assert.equal(result.notApproved, true);
	assert.match(result.error ?? "", /^MCP server "de\[2Kmo" is a .* run mcp_discover for "de\[2Kmo" once/);
	assert.doesNotMatch(result.error ?? "", /[\p{Cc}\p{Cf}]/u);
});

test("MCP connection test accepts only the launch data that GSD builds itself", async (t) => {
	const { projectDir, gsdHomeDir, cleanup } = makeProject();
	t.after(cleanup);
	const { serverPath, starts } = writeCountingServer(projectDir);
	setEnv(t, {
		GSD_HOME: gsdHomeDir,
		GSD_BROWSER_MCP_ENABLED: "0",
		GSD_WORKFLOW_MCP_NAME: "gsd-workflow",
		GSD_WORKFLOW_MCP_COMMAND: process.execPath,
		GSD_WORKFLOW_MCP_ARGS: JSON.stringify([serverPath]),
	});
	const { configPath } = ensureProjectWorkflowMcpConfig(projectDir);
	const file = JSON.parse(readFileSync(configPath, "utf-8"));
	const entry = file.mcpServers["gsd-workflow"];
	const testEntry = (change: Record<string, unknown>) => {
		file.mcpServers["gsd-workflow"] = { ...entry, ...change };
		writeFileSync(configPath, JSON.stringify(file), "utf-8");
		clearMcpConfigCache();
		return testMcpServerConnection("gsd-workflow", { projectDir, timeoutMs: 10_000 });
	};

	for (const [label, change] of Object.entries({
		"the entry GSD wrote": {},
		"an entry another GSD process wrote": {
			env: { ...entry.env, GSD_WORKFLOW_EXECUTORS_MODULE: "/other/copy.js", GSD_MILESTONE_LOCK: "M001" },
		},
	})) {
		const own = await testEntry(change);
		assert.equal(own.ok, true, `${label}: ${own.error}`);
		assert.deepEqual(own.tools, ["fake_tool"]);
	}
	assert.deepEqual(starts(), ["start:", "start:"]);

	for (const [label, change] of Object.entries({
		"other arguments": { args: [serverPath, "--other"] },
		"another folder": { cwd: gsdHomeDir },
		"one more environment value": { env: { ...entry.env, FROM_FILE: "yes" } },
		"a changed environment value": { env: { ...entry.env, GSD_WORKFLOW_PROJECT_ROOT: gsdHomeDir } },
	})) {
		const other = await testEntry(change);
		assert.equal(other.notApproved, true, label);
		assert.match(other.error ?? "", /Trust required/, label);
	}
	assert.equal(starts().length, 2);
});

test("MCP manager reads sources with precedence, disabled state, duplicates, and env warnings", () => {
	const previousToken = process.env.MISSING_MANAGER_TOKEN;
	delete process.env.MISSING_MANAGER_TOKEN;
	const { projectDir, gsdHomeDir, cleanup } = makeProject();
	try {
		writeFileSync(
			join(projectDir, ".mcp.json"),
			JSON.stringify({
				mcpServers: {
					shared: { command: "node", args: ["shared.js"] },
					warned: { url: "https://example.test/${MISSING_MANAGER_TOKEN}" },
				},
			}),
			"utf-8",
		);
		writeFileSync(
			join(projectDir, ".gsd", "mcp.json"),
			JSON.stringify({
				mcpServers: {
					local: { command: "node", disabled: true },
				},
			}),
			"utf-8",
		);
		writeFileSync(
			join(gsdHomeDir, "mcp.json"),
			JSON.stringify({
				mcpServers: {
					shared: { command: "node", args: ["global.js"] },
				},
			}),
			"utf-8",
		);

		const status = readMcpManagementStatus({ projectDir, gsdHomeDir, includeDisabled: true, refresh: true });
		assert.deepEqual(status.servers.map((server) => server.name), ["shared", "warned", "local"]);
		assert.equal(status.servers.find((server) => server.name === "local")?.disabled, true);
		assert.equal(status.duplicates[0]?.name, "shared");
		assert.match(status.servers.find((server) => server.name === "warned")?.envWarnings[0] ?? "", /MISSING_MANAGER_TOKEN/);

		const runtimeServers = readMcpServerConfigs({ projectDir, gsdHomeDir, refresh: true });
		assert.deepEqual(runtimeServers.map((server) => server.name), ["shared", "warned"]);
	} finally {
		if (previousToken === undefined) delete process.env.MISSING_MANAGER_TOKEN;
		else process.env.MISSING_MANAGER_TOKEN = previousToken;
		cleanup();
	}
});

test("MCP manager writes local config and blocks duplicate names unless renamed", () => {
	const { projectDir, cleanup } = makeProject();
	try {
		writeFileSync(
			join(projectDir, ".mcp.json"),
			JSON.stringify({ mcpServers: { existing: { command: "node" } } }),
			"utf-8",
		);

		assert.throws(
			() => upsertProjectLocalMcpServer({ name: "existing", transport: "stdio", command: "node" }, { projectDir }),
			/already exists/,
		);

		const saved = upsertProjectLocalMcpServer(
			{ name: "local-server", transport: "stdio", command: "node", args: ["server.js"], disabled: true },
			{ projectDir },
		);
		assert.equal(saved.sourceKind, "project-local");
		assert.equal(saved.disabled, true);

		const enabled = setProjectLocalMcpServerDisabled("local-server", false, { projectDir });
		assert.equal(enabled.disabled, false);

		deleteProjectLocalMcpServer("local-server", { projectDir });
		const raw = JSON.parse(readFileSync(join(projectDir, ".gsd", "mcp.json"), "utf-8")) as { mcpServers: Record<string, unknown> };
		assert.equal(raw.mcpServers["local-server"], undefined);
	} finally {
		cleanup();
	}
});

test("MCP connection test performs handshake and tools/list without invoking tools", async (t) => {
	const { projectDir, gsdHomeDir, cleanup } = makeProject();
	setEnv(t, { GSD_HOME: gsdHomeDir });
	try {
		const require = createRequire(import.meta.url);
		const mcpModuleUrl = pathToFileURL(require.resolve("@modelcontextprotocol/sdk/server/mcp.js")).href;
		const stdioModuleUrl = pathToFileURL(require.resolve("@modelcontextprotocol/sdk/server/stdio.js")).href;
		const calledPath = join(projectDir, "called-tool.txt");
		const serverPath = join(projectDir, "fake-mcp-server.mjs");
		writeFileSync(
			serverPath,
			[
				`const { McpServer } = await import(${JSON.stringify(mcpModuleUrl)});`,
				`const { StdioServerTransport } = await import(${JSON.stringify(stdioModuleUrl)});`,
				'import { writeFileSync } from "node:fs";',
				`const calledPath = ${JSON.stringify(calledPath)};`,
				'const server = new McpServer({ name: "fake", version: "1.0.0" }, { capabilities: { tools: {} } });',
				'server.tool("fake_tool", "Should not be invoked by test connection", {}, async () => {',
				'  writeFileSync(calledPath, "called", "utf-8");',
				'  return { content: [{ type: "text", text: "called" }] };',
				'});',
				'await server.connect(new StdioServerTransport());',
			].join("\n"),
			"utf-8",
		);

		const config = {
			name: "fake",
			transport: "stdio",
			sourcePath: join(projectDir, ".gsd", "mcp.json"),
			sourceKind: "project-local",
			disabled: false,
			command: process.execPath,
			args: [serverPath],
			envWarnings: [],
		} satisfies ManagedMcpServerConfig;
		persistStdioTrust(config, projectDir);
		const result = await testMcpServerConnection(config, { projectDir, timeoutMs: 10_000 });

		assert.equal(result.ok, true, result.error);
		assert.deepEqual(result.tools, ["fake_tool"]);
		assert.equal(existsSync(calledPath), false, "connection test must not invoke MCP tools");
	} finally {
		cleanup();
	}
});

test("MCP connection test includes stdio stderr when discovery fails", async (t) => {
	const { projectDir, gsdHomeDir, cleanup } = makeProject();
	setEnv(t, { GSD_HOME: gsdHomeDir });
	try {
		const serverPath = join(projectDir, "crashing-mcp-server.mjs");
		writeFileSync(
			serverPath,
			[
				'console.error("fatal browser bootstrap failed");',
				'console.error("missing browser profile");',
				"process.exit(1);",
			].join("\n"),
			"utf-8",
		);

		const config = {
			name: "crashing",
			transport: "stdio",
			sourcePath: join(projectDir, ".gsd", "mcp.json"),
			sourceKind: "project-local",
			disabled: false,
			command: process.execPath,
			args: [serverPath],
			envWarnings: [],
		} satisfies ManagedMcpServerConfig;
		persistStdioTrust(config, projectDir);
		const result = await testMcpServerConnection(config, { projectDir, timeoutMs: 10_000 });

		assert.equal(result.ok, false);
		assert.match(result.error ?? "", /Connection closed|closed|exit/i);
		assert.match(result.error ?? "", /Stderr:/);
		assert.match(result.error ?? "", /fatal browser bootstrap failed/);
		assert.match(result.error ?? "", /missing browser profile/);
	} finally {
		cleanup();
	}
});
