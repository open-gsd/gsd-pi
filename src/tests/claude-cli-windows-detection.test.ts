import test from "node:test";
import assert from "node:assert/strict";
import {
	buildClaudeSpawnInvocation as buildCliSpawnInvocation,
	getClaudeCommand as getCliCommand,
} from "../claude-cli-check.ts";
import {
	buildClaudeSpawnInvocation as buildReadinessSpawnInvocation,
	getClaudeCommand as getReadinessCommand,
} from "../resources/extensions/claude-code-cli/readiness.ts";

const windowsPath = {
	env: { PATH: "C:\\tools", ComSpec: "C:\\Windows\\System32\\cmd.exe" },
	isFile: (path: string) => path.startsWith("C:\\tools\\"),
};

test("claude-cli-check selects claude.cmd and starts it by its full path on win32", () => {
	assert.equal(getCliCommand("win32"), "claude.cmd");
	assert.deepEqual(buildCliSpawnInvocation("claude.cmd", ["--version"], "win32", windowsPath), {
		command: "C:\\Windows\\System32\\cmd.exe",
		args: ["/d", "/e:on", "/v:off", "/s", "/c", '""C:\\tools\\claude.cmd" --version"'],
		windowsVerbatimArguments: true,
	});
});

test("readiness selects claude.cmd and starts it by its full path on win32", () => {
	assert.equal(getReadinessCommand("win32"), "claude.cmd");
	assert.deepEqual(buildReadinessSpawnInvocation("claude.cmd", ["--version"], "win32", windowsPath), {
		command: "C:\\Windows\\System32\\cmd.exe",
		args: ["/d", "/e:on", "/v:off", "/s", "/c", '""C:\\tools\\claude.cmd" --version"'],
		windowsVerbatimArguments: true,
	});
});

test("non-Windows probes invoke claude directly", () => {
	assert.equal(getCliCommand("darwin"), "claude");
	assert.deepEqual(buildReadinessSpawnInvocation("claude", ["auth", "status"], "darwin"), {
		command: "claude",
		args: ["auth", "status"],
	});
});
