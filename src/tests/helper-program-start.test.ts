// The helper programs of the providers and of the browser tools are started by
// the full path that the Windows PATH gives. The Windows branch runs on every
// host: child_process.execFile is a recorder, and off Windows a file with a
// Windows path as its name stands for the installed program.

import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { isClaudeBinaryInstalled } from "../claude-cli-check.ts";
import { clearReadinessCache, settleClaudeCodeReadiness } from "../resources/extensions/claude-code-cli/readiness.ts";
import {
	clearCursorAgentReadinessCache,
	settleCursorAgentReadiness,
} from "../resources/extensions/cursor-cli/readiness.ts";
import { clearGoogleCliReadinessCache, settleGeminiCliReadiness } from "../resources/extensions/google-cli/readiness.ts";
import { resolveGsdBrowserMcpLaunchConfig } from "../resources/extensions/shared/gsd-browser-cli.ts";

const NAMES = ["claude.cmd", "cursor-agent.cmd", "gemini.cmd", "gsd-browser.cmd"];
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const patchable = childProcess as unknown as Record<"execFile", unknown>;

describe("helper programs on Windows", () => {
	const originalExecFile = patchable.execFile;
	const originalCwd = process.cwd();
	const saved = { PATH: process.env.PATH, ComSpec: process.env.ComSpec, CURSOR_API_KEY: process.env.CURSOR_API_KEY };
	let started: string[];
	let folder: string;
	let tools: string;

	beforeEach(() => {
		folder = realpathSync(mkdtempSync(join(tmpdir(), "helper-program-start-")));
		tools = platform.value === "win32" ? join(folder, "tools") : "C:\\tools";
		process.chdir(folder);
		// Same names in the current folder: they are no PATH entry.
		for (const name of NAMES) writeFileSync(name, "");

		started = [];
		patchable.execFile = (command: string, args: string[], _options: unknown, done: (error: Error) => void) => {
			started.push([command, ...args].join(" "));
			queueMicrotask(() => done(new Error("recorded")));
			return { unref() {} };
		};
		syncBuiltinESMExports();
		Object.defineProperty(process, "platform", { ...platform, value: "win32" });
		process.env.PATH = `;.;"${tools}"`;
		process.env.ComSpec = "C:\\Windows\\System32\\cmd.exe";
		delete process.env.CURSOR_API_KEY;
		clearCaches();
	});

	afterEach(() => {
		Object.defineProperty(process, "platform", platform);
		patchable.execFile = originalExecFile;
		syncBuiltinESMExports();
		process.chdir(originalCwd);
		for (const [key, value] of Object.entries(saved)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		clearCaches();
		rmSync(folder, { recursive: true, force: true });
	});

	function clearCaches(): void {
		clearReadinessCache();
		clearCursorAgentReadinessCache();
		clearGoogleCliReadinessCache();
	}

	/** Put a program on PATH and return its full path. */
	function install(name: string): string {
		const path = win32.join(tools, name);
		if (platform.value === "win32") mkdirSync(tools, { recursive: true });
		writeFileSync(path, "");
		return path;
	}

	test("no program is started when PATH has none", async () => {
		assert.equal(await settleClaudeCodeReadiness(), false);
		assert.equal(await isClaudeBinaryInstalled(), false);
		assert.equal(await settleCursorAgentReadiness(), false);
		assert.equal(await settleGeminiCliReadiness(), false);
		assert.deepEqual(started, []);
	});

	test("the readiness probes start the program on PATH by its full path", async () => {
		const claude = install("claude.cmd");
		const cursor = install("cursor-agent.cmd");

		await settleClaudeCodeReadiness();
		await isClaudeBinaryInstalled();
		await settleCursorAgentReadiness();

		assert.ok(started.length >= 3);
		const expected = [claude, cursor].map((path) => `C:\\Windows\\System32\\cmd.exe /d /e:on /v:off /s /c ""${path}" --version"`);
		assert.deepEqual([...new Set(started)], expected);
	});

	test("the Gemini CLI is ready when it is on PATH", async () => {
		install("gemini.cmd");
		assert.equal(await settleGeminiCliReadiness(), true);
		assert.deepEqual(started, []);
	});

	test("the browser server is launched by its full path", () => {
		const browser = install("gsd-browser.cmd");
		const env = { ...process.env, GSD_BROWSER_PATH_VERSION: "999.0.0" };
		assert.equal(resolveGsdBrowserMcpLaunchConfig(folder, env).command, browser);
	});
});
