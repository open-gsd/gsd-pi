// Starts of other programs, taken at the real call sites on the Windows branch.
// A bare name is started by the full path that PATH gives, and a path is never
// text in a command line. It runs on every host: the functions of child_process
// are recorders, and off Windows a file with a Windows path as its name stands
// for the installed program.

import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { registerManagedGsdBrowserTools } from "../resources/extensions/browser-tools/engine/managed-gsd-browser.ts";
import { buildCursorAgentRunPlan, streamViaCursorAgent } from "../resources/extensions/cursor-cli/stream-adapter.ts";
import { generateCodebaseMap } from "../resources/extensions/gsd/codebase-generator.ts";
import { handleUpdate } from "../resources/extensions/gsd/commands-handlers.ts";
import { openInBrowser } from "../resources/extensions/gsd/export.ts";
import { checkPackageExistence } from "../resources/extensions/gsd/pre-execution-checks.ts";
import { awaitWorkflowMcpToolRegistration } from "../resources/extensions/gsd/tool-surface-readiness.ts";
import { approvedProject } from "../resources/extensions/gsd/tests/helpers/approved-project.ts";
import { runUpdate } from "../update-cmd.ts";

interface Start {
	command: string;
	args: string[];
	options: { shell?: unknown; env?: NodeJS.ProcessEnv; windowsVerbatimArguments?: boolean };
}

const NAMES = ["npm.cmd", "workflow-server.cmd", "browser-server.cmd"];
const RECORDED = ["spawn", "execFile", "execFileSync", "execSync"] as const;
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const patchable = childProcess as unknown as Record<(typeof RECORDED)[number], unknown>;

describe("programs that GSD starts on Windows", () => {
	const originals = Object.fromEntries(RECORDED.map((name) => [name, patchable[name]]));
	const originalCwd = process.cwd();
	const originalEnv = { ...process.env };
	const originalArgv1 = process.argv[1]!;
	const originalFetch = globalThis.fetch;
	const originalWrite = process.stdout.write;
	let started: Start[];
	let output: string;
	let folder: string;
	let tools: string;

	beforeEach(() => {
		folder = realpathSync(mkdtempSync(join(tmpdir(), "windows-program-start-")));
		tools = platform.value === "win32" ? join(folder, "tools") : "C:\\tools";
		process.chdir(folder);
		// Same names in the current folder: they are no PATH entry.
		for (const name of NAMES) writeFileSync(name, "");

		started = [];
		output = "";
		const record = (command: string, args: unknown, options: unknown) => {
			started.push({ command, args: (args ?? []) as string[], options: (options ?? {}) as Start["options"] });
		};
		patchable.spawn = (command: string, args: string[], options: unknown) => {
			record(command, args, options);
			const pipe = () => Object.assign(new EventEmitter(), { setEncoding() {} });
			const child = Object.assign(new EventEmitter(), { stdout: pipe(), stderr: pipe(), kill() {} });
			queueMicrotask(() => {
				child.emit("error", new Error("recorded"));
				child.emit("close", 1);
			});
			return child;
		};
		patchable.execFile = record;
		patchable.execFileSync = (command: string, args: string[], options: unknown) => {
			record(command, args, options);
			return output;
		};
		patchable.execSync = (command: string, options: Start["options"]) => {
			record(command, [], { ...options, shell: true });
			return output;
		};
		syncBuiltinESMExports();
		Object.defineProperty(process, "platform", { ...platform, value: "win32" });
		process.env.PATH = `;.;"${tools}"`;
		// The update commands use the package manager that runs this test, unless nothing names it.
		for (const name of ["npm_config_user_agent", "npm_execpath", "PNPM_HOME", "BUN_INSTALL"]) delete process.env[name];
		process.argv[1] = join(folder, "loader.js");
		process.env.ComSpec = "C:\\Windows\\System32\\cmd.exe";
	});

	afterEach(() => {
		Object.defineProperty(process, "platform", platform);
		Object.assign(patchable, originals);
		syncBuiltinESMExports();
		globalThis.fetch = originalFetch;
		process.stdout.write = originalWrite;
		process.chdir(originalCwd);
		for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
		Object.assign(process.env, originalEnv);
		process.argv[1] = originalArgv1;
		rmSync(folder, { recursive: true, force: true });
	});

	/** Put a program on PATH and return its full path. */
	function install(name: string): string {
		const path = win32.join(tools, name);
		if (platform.value === "win32") mkdirSync(tools, { recursive: true });
		writeFileSync(path, "");
		return path;
	}

	const lines = () => started.map(({ command, args }) => [command, ...args].join(" "));

	const servers: Record<string, () => Promise<unknown>> = {
		"workflow-server": () =>
			awaitWorkflowMcpToolRegistration({
				unitType: "run-uat",
				workflowServerName: "gsd-workflow",
				projectRoot: folder,
				workflowServerConfig: { command: "workflow-server", args: ["--stdio"], cwd: folder },
				timeoutMs: 20,
				pollMs: 50,
			}),
		"browser-server": async () => {
			process.env.GSD_BROWSER_MCP_COMMAND = "browser-server";
			type Tool = { name: string; execute: (...args: unknown[]) => Promise<unknown> };
			const registered: Tool[] = [];
			registerManagedGsdBrowserTools({ registerTool: (tool: Tool) => registered.push(tool), on() {} } as never);
			const tool = registered.find(({ name }) => name === "browser_navigate")!;
			await tool.execute("call", { url: "about:blank" }, undefined, undefined, { cwd: folder }).catch(() => {});
		},
	};

	for (const [name, start] of Object.entries(servers)) {
		test(`${name} is started by its full path`, async () => {
			const path = install(`${name}.cmd`);
			await start();
			assert.ok(started.length > 0);
			for (const line of lines()) assert.ok(line.includes(path), line);
			for (const { options } of started) assert.equal(options.env?.NoDefaultCurrentDirectoryInExePath, "1");
		});

		test(`${name} is not started when PATH has none`, async () => {
			await start();
			assert.deepEqual(lines(), []);
		});
	}

	test("the package check starts npm by its full path", async () => {
		const tasks = [{ id: "T01", description: "npm install left-pad" }] as never;
		approvedProject(folder);
		started.length = 0;
		await checkPackageExistence(tasks, folder);
		assert.deepEqual(lines(), []);

		const npm = install("npm.cmd");
		await checkPackageExistence(tasks, folder);
		assert.deepEqual(started.map(({ command }) => command), [process.env.ComSpec]);
		assert.ok(started[0]!.args.at(-1)!.startsWith(`""${npm}" view left-pad name`));
		assert.equal(started[0]!.options.windowsVerbatimArguments, true);
		assert.ok(!started[0]!.options.shell);
	});

	test("a Cursor turn whose command line is too long for cmd.exe starts nothing and says why", async () => {
		install("cursor-agent.cmd");
		const turn = (prompt: string) => {
			const model = { id: "auto", api: "cursor-stream-json", provider: "cursor-agent" } as never;
			return streamViaCursorAgent(model, { messages: [{ role: "user", content: prompt }] } as never, { cwd: folder, projectTrusted: true }).result();
		};
		await turn("Task 042 is 42% ok ".repeat(200));
		assert.equal(started.length, 1);

		const { stopReason, errorMessage } = await turn("Task 042 is 42% ok ".repeat(335));
		assert.equal(started.length, 1);
		assert.equal(stopReason, "error");
		assert.match(errorMessage!, /^The prompt does not fit\D*cursor-agent was not started\D*$/);
	});

	test("the file list comes from git without a shell", () => {
		output = "src/a.ts\n";
		generateCodebaseMap(folder);
		const list = started.filter((start) => [start.command, ...start.args].join(" ").includes("ls-files"));
		assert.deepEqual(list.map(({ command, args }) => [command, args]), [["git", ["ls-files"]]]);
		assert.ok(!list[0]!.options.shell);
	});

	test("both update commands start npm by its full path", async () => {
		const npm = install("npm.cmd");
		process.env.GSD_VERSION = "1.0.0";
		globalThis.fetch = (async () => Response.json({ version: "999.0.0" })) as typeof fetch;
		const installs = () => started.filter(({ command, args }) => [command, ...args].join(" ").includes("install -g"));

		await handleUpdate({ ui: { notify() {} } } as never);
		assert.equal(installs().length, 1);

		process.stdout.write = (() => true) as typeof process.stdout.write;
		await runUpdate({ target: "browser" });
		process.stdout.write = originalWrite;
		assert.equal(installs().length, 2);
		for (const { command, args } of installs()) {
			assert.equal(command, process.env.ComSpec);
			assert.ok(args.at(-1)!.startsWith(`""${npm}" `), args.at(-1));
		}
	});

	test("the path of an export is a value, not PowerShell text", () => {
		const file = join(folder, "it\u2019s $(x) 'one' report.html");
		writeFileSync(file, "");
		openInBrowser(file, folder);
		assert.equal(started.length, 1);
		const { args, options } = started[0]!;
		assert.ok(!args.join(" ").includes("report.html"));
		const variable = /\$env:(\w+)/.exec(args.at(-1)!)?.[1];
		assert.equal(options.env?.[variable!], file);
	});

	test("the project folder of a Cursor turn is one quoted value", () => {
		install("cursor-agent.cmd");
		const { args } = buildCursorAgentRunPlan("auto", 'one " quote', "C:\\work\\a&b", "win32");
		// cmd.exe: every quote toggles, and & ends the command only outside quotes.
		const outside = args.at(-1)!.slice(1, -1).split('"').filter((_part, index) => index % 2 === 0).join("");
		assert.doesNotMatch(outside, /&/);
		assert.match(args.at(-1)!, /--workspace "C:\\work\\a&b" --trust/);
	});
});
