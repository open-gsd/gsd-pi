import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { probeClaudeRuntime, resolveExecutablePath } from "../resources/shared/claude-runtime-floor.ts";
import {
	buildProgramInvocation,
	findWindowsProgram,
	findWindowsPrograms,
	limitWindowsProgramSearchToPath,
} from "../resources/shared/windows-program-lookup.ts";

const CMD = "C:\\Windows\\System32\\cmd.exe";

/** A lookup over a fixed set of files. A path without a drive is a file in the current folder. */
function files(env: NodeJS.ProcessEnv, ...paths: string[]) {
	return { env, isFile: (path: string) => paths.includes(path) };
}

test("findWindowsProgram stops at the first match", () => {
	const tried: string[] = [];
	const isFile = (path: string) => tried.push(path) === 2;
	const env = { PATH: "C:\\one;C:\\two", PATHEXT: ".EXE;.CMD" };
	assert.equal(findWindowsProgram("tool", { env, isFile }), "C:\\one\\tool.cmd");
	assert.equal(tried.length, 2);
	assert.equal(findWindowsProgram("tool", { env, isFile: () => false }), null);
});

describe("findWindowsPrograms", () => {
	test("returns the PATH matches in PATH order", () => {
		const lookup = files({ PATH: "C:\\one;D:\\two" }, "D:\\two\\tool.exe", "C:\\one\\tool.cmd");
		assert.deepEqual(findWindowsPrograms("tool", lookup), ["C:\\one\\tool.cmd", "D:\\two\\tool.exe"]);
	});

	test("skips PATH entries that do not name a full path", () => {
		const tried: string[] = [];
		const env = { PATH: ';;.;.\\bin;bin;..\\up;C:rel;\\rooted;"";" ";%TOOLS%;C:\\real;' };
		const isFile = (path: string) => {
			tried.push(path);
			return true;
		};
		assert.deepEqual(findWindowsPrograms("tool.cmd", { env, isFile }), ["C:\\real\\tool.cmd"]);
		assert.deepEqual(tried, ["C:\\real\\tool.cmd"]);
	});

	test("finds nothing when PATH is empty or missing", () => {
		assert.deepEqual(findWindowsPrograms("tool", { env: { PATH: "" }, isFile: () => true }), []);
		assert.deepEqual(findWindowsPrograms("tool", { env: {}, isFile: () => true }), []);
	});

	test("reads quoted entries, also with a semicolon inside", () => {
		const env = { PATH: '"C:\\Program Files\\a;b";"D:\\two"' };
		const lookup = files(env, "C:\\Program Files\\a;b\\tool.exe", "D:\\two\\tool.exe");
		assert.deepEqual(findWindowsPrograms("tool", lookup), ["C:\\Program Files\\a;b\\tool.exe", "D:\\two\\tool.exe"]);
	});

	test("accepts network folders", () => {
		const lookup = files({ PATH: "\\\\server\\share" }, "\\\\server\\share\\tool.exe");
		assert.deepEqual(findWindowsPrograms("tool", lookup), ["\\\\server\\share\\tool.exe"]);
	});

	test("follows the order of PATHEXT and ignores files it does not list", () => {
		const paths = ["C:\\one\\tool", "C:\\one\\tool.ps1", "C:\\one\\tool.exe", "C:\\one\\tool.cmd"];
		assert.deepEqual(findWindowsPrograms("tool", files({ PATH: "C:\\one", PATHEXT: ".CMD;.EXE" }, ...paths)), [
			"C:\\one\\tool.cmd",
			"C:\\one\\tool.exe",
		]);
		assert.equal(findWindowsPrograms("tool", files({ PATH: "C:\\one" }, ...paths))[0], "C:\\one\\tool.exe");
	});

	test("uses a name with an extension as it is, and completes a dotted name", () => {
		const env = { PATH: "C:\\one", PATHEXT: ".EXE" };
		const lookup = files(env, "C:\\one\\tool.cmd", "C:\\one\\python3.12.exe");
		assert.deepEqual(findWindowsPrograms("tool.cmd", lookup), ["C:\\one\\tool.cmd"]);
		assert.deepEqual(findWindowsPrograms("python3.12", lookup), ["C:\\one\\python3.12.exe"]);
	});

	test("reads variable names in any case", () => {
		const lookup = files({ Path: "C:\\one", PathExt: ".CMD" }, "C:\\one\\tool.cmd");
		assert.deepEqual(findWindowsPrograms("tool", lookup), ["C:\\one\\tool.cmd"]);
	});

	test("looks up bare names only", () => {
		const lookup = { env: { PATH: "C:\\one" }, isFile: () => true };
		for (const name of ["", "..\\tool.exe", "bin/tool.exe", "C:tool.exe"]) {
			assert.deepEqual(findWindowsPrograms(name, lookup), []);
		}
	});
});

describe("buildProgramInvocation", () => {
	const env = { PATH: "C:\\Program Files (x86)\\npm;D:\\R&D", ComSpec: CMD };

	test("leaves the command unchanged outside Windows", () => {
		assert.deepEqual(buildProgramInvocation("tool", ["a b"], "linux"), { command: "tool", args: ["a b"] });
		assert.deepEqual(buildProgramInvocation("tool", ["a b"], "darwin"), { command: "tool", args: ["a b"] });
	});

	test("starts an .exe directly by its full path", () => {
		assert.deepEqual(buildProgramInvocation("tool", ["a b"], "win32", files(env, "D:\\R&D\\tool.exe")), {
			command: "D:\\R&D\\tool.exe",
			args: ["a b"],
		});
	});

	test("starts a shim through cmd.exe with the path and the arguments quoted", () => {
		const lookup = files(env, "C:\\Program Files (x86)\\npm\\tool.cmd");
		assert.deepEqual(buildProgramInvocation("tool", ["--flag", "a b", "", "x&y", 'say "hi"', "dir \\"], "win32", lookup), {
			command: CMD,
			args: [
				"/d",
				"/e:on",
				"/v:off",
				"/s",
				"/c",
				'""C:\\Program Files (x86)\\npm\\tool.cmd" --flag "a b" "" "x&y" "say ""hi""" "dir \\\\""',
			],
			windowsVerbatimArguments: true,
		});
	});

	test("keeps every argument one quoted value, whatever the others contain", () => {
		const lookup = files(env, "D:\\R&D\\tool.cmd");
		const folder = "C:\\work\\a&b %TEMP% (x)";
		const { args } = buildProgramInvocation("tool", ['one " quote', "--workspace", folder], "win32", lookup);
		const line = args.at(-1)!.slice(1, -1);
		// cmd.exe: every quote toggles, and a special character counts only outside quotes.
		const outside = line.split('"').filter((_part, index) => index % 2 === 0).join("");
		assert.doesNotMatch(outside, /[&|<>()]/);
		// cmd.exe: %cd:~,% is an empty text and a % before it stays.
		assert.ok(line.replaceAll("%cd:~,%", "").includes(`"${folder}"`), line);
		assert.doesNotMatch(line.replaceAll("%%cd:~,%", ""), /%/);
	});

	test("takes cmd.exe from the Windows folder when ComSpec is not a full path", () => {
		const lookup = files({ PATH: "C:\\one", ComSpec: "cmd.exe", SystemRoot: "E:\\WinNT" }, "C:\\one\\tool.cmd");
		assert.equal(buildProgramInvocation("tool", [], "win32", lookup).command, "E:\\WinNT\\System32\\cmd.exe");
	});

	test("throws E2BIG for a line that cmd.exe cannot read, before anything starts", () => {
		const shim = files({ PATH: "C:\\one", ComSpec: CMD }, "C:\\one\\tool.cmd");
		const build = (length: number) => buildProgramInvocation("tool", ["x".repeat(length)], "win32", shim);
		const { command, args } = build(1);
		const room = 8191 - [command, ...args].join(" ").length + 1;
		assert.equal([command, ...build(room).args].join(" ").length, 8191);
		assert.throws(() => build(room + 1), {
			code: "E2BIG", lineLength: 8192, longestArgument: room + 1,
			message: "tool was not started: its command line is longer than Windows accepts for a .cmd program.",
		});

		const program = files({ PATH: "C:\\one" }, "C:\\one\\tool.exe");
		assert.equal(buildProgramInvocation("tool", ["x".repeat(9000)], "win32", program).args[0]!.length, 9000);
		assert.equal(buildProgramInvocation("tool", ["x".repeat(9000)], "linux").args[0]!.length, 9000);
	});

	test("throws ENOENT when PATH has no match", () => {
		assert.throws(() => buildProgramInvocation("tool", [], "win32", files(env, "tool.cmd", ".\\tool.cmd")), {
			code: "ENOENT",
		});
	});

	test("uses a command with a folder part as given", () => {
		const { command } = buildProgramInvocation("E:\\own\\tool.exe", [], "win32", files(env));
		assert.equal(command, "E:\\own\\tool.exe");
	});
});

test("resolveExecutablePath uses the PATH entries on Windows", () => {
	const isFile = (path: string) => path === "C:\\one\\claude.cmd" || path === "claude.cmd";
	const env = { PATH: ";.;C:\\one" };
	assert.equal(resolveExecutablePath("claude", env, "win32", isFile as never), "C:\\one\\claude.cmd");
	assert.equal(resolveExecutablePath("claude", { PATH: ";." }, "win32", isFile as never), null);
});

test("the Claude Code version check passes over a folder with the name of the program", (t) => {
	const folder = mkdtempSync(join(tmpdir(), "windows-lookup-"));
	const cwd = process.cwd();
	t.after(() => {
		process.chdir(cwd);
		rmSync(folder, { recursive: true, force: true });
	});
	process.chdir(folder);
	// Off Windows a path with a drive is a plain file name in the current folder.
	const root = process.platform === "win32" ? folder : "C:\\bin";
	const program = (entry: string) => `${root}\\${entry}\\claude.cmd`;
	mkdirSync(program("one"), { recursive: true });
	if (process.platform === "win32") mkdirSync(join(folder, "two"));
	writeFileSync(program("two"), "");
	const env = { PATH: `${root}\\one;${root}\\two` };

	assert.equal(resolveExecutablePath("claude", env, "win32"), program("two"));
	const lines: string[] = [];
	const execFileSync = (_command: string, args: string[]) => {
		lines.push(args.join(" "));
		return "2.1.168 (Claude Code)";
	};
	const probe = probeClaudeRuntime({ env, platform: "win32", execFileSync: execFileSync as never });
	assert.equal(probe?.displayPath, program("two"));
	assert.ok(lines[0]?.includes(program("two")), lines[0]);
});

test("limitWindowsProgramSearchToPath sets the variable on Windows and keeps an existing value", () => {
	const key = "NoDefaultCurrentDirectoryInExePath";
	const unset: NodeJS.ProcessEnv = {};
	limitWindowsProgramSearchToPath(unset, "win32");
	assert.equal(unset[key], "1");

	const existing: NodeJS.ProcessEnv = { [key]: "yes" };
	limitWindowsProgramSearchToPath(existing, "win32");
	assert.equal(existing[key], "yes");

	const other: NodeJS.ProcessEnv = {};
	limitWindowsProgramSearchToPath(other, "linux");
	assert.deepEqual(other, {});
});
