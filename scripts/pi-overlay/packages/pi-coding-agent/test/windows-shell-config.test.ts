import type * as ChildProcess from "node:child_process";
import type * as Fs from "node:fs";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DefaultPackageManager } from "../src/core/package-manager.js";
import { resolveConfigValueUncached } from "../src/core/resolve-config-value.js";
import { SettingsManager } from "../src/core/settings-manager.js";
import { createLocalShellOperations } from "../src/core/tools/bash.js";
import type * as ChildProcessUtils from "../src/utils/child-process.js";
import { spawnProcess } from "../src/utils/child-process.js";
import { getShellConfig, getShellEnv, SHELL_COMMAND_ENV_VAR, type ShellConfig } from "../src/utils/shell.js";

const { accessSyncMock, spawnSyncMock } = vi.hoisted(() => ({
	accessSyncMock: vi.fn(),
	spawnSyncMock: vi.fn(),
}));

vi.mock("node:fs", async (importOriginal) => ({
	...(await importOriginal<typeof Fs>()),
	accessSync: accessSyncMock,
}));

vi.mock("child_process", async (importOriginal) => ({
	...(await importOriginal<typeof ChildProcess>()),
	spawnSync: spawnSyncMock,
}));

vi.mock("../src/utils/child-process.js", async (importOriginal) => {
	const actual = await importOriginal<typeof ChildProcessUtils>();
	return { ...actual, spawnProcess: vi.fn(actual.spawnProcess) };
});

const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
const hostPlatform = process.platform;

beforeEach(() => {
	Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
	accessSyncMock.mockReset();
	spawnSyncMock.mockReset().mockReturnValue({ status: 1, stdout: "" });
});

afterEach(() => {
	Object.defineProperty(process, "platform", platformDescriptor);
	vi.unstubAllEnvs();
});

// #9490: identify legacy WSL launchers under the actual Windows directory.
describe("legacy WSL bash detection", () => {
	it.each([
		["D:\\WinNT\\", "d:/WINNT/System32/BASH.EXE", true],
		["D:\\WinNT", "D:\\WinNT\\Sysnative\\bash.exe", true],
		[undefined, "E:\\Windows\\System32\\bash.exe", true],
		["D:\\WinNT", "D:\\Git\\bin\\bash.exe", false],
		["D:\\WinNT", "E:\\Windows\\System32\\bash.exe", false],
		["WinNT", "C:\\Windows\\System32\\bash.exe", false],
	] as const)("resolves %j / %j to legacy WSL=%j", (systemRoot, shell, legacyWsl) => {
		vi.stubEnv("SystemRoot", systemRoot);

		expect(getShellConfig(shell).commandTransport).toBe(legacyWsl ? "stdin" : "env");
	});
});

// #12340: the Cygwin runtime of Windows bash builds silently cuts quoted argv arguments after
// about 8 KB and splits unquoted ones at newlines.
describe("Windows bash command transport", () => {
	it.each([
		["C:\\Program Files\\Git\\bin\\bash.exe", "env"],
		["C:\\msys64\\usr\\bin\\bash", "env"],
		["C:\\Users\\me\\AppData\\Local\\Microsoft\\WindowsApps\\bash.exe", undefined],
		[
			"C:\\Users\\me\\AppData\\Local\\Microsoft\\WindowsApps\\CanonicalGroupLimited.Ubuntu_79rhkp1fndgsc\\bash.exe",
			undefined,
		],
		["C:\\Program Files\\Git\\usr\\bin\\dash.exe", undefined],
		["C:\\Program Files\\PowerShell\\7\\pwsh.exe", undefined],
	] as const)("resolves %j to transport %j", (shell, transport) => {
		expect(getShellConfig(shell).commandTransport).toBe(transport);
	});

	it.skipIf(hostPlatform === "win32")("keeps argv transport off Windows", () => {
		Object.defineProperty(process, "platform", platformDescriptor);

		expect(getShellConfig("/usr/bin/bash")).toEqual({ shell: "/usr/bin/bash", args: ["-c"] });
	});

	const hostBash = hostPlatform === "win32" ? `${process.env.ProgramFiles}\\Git\\bin\\bash.exe` : "/bin/bash";

	async function runCommand(
		command: string,
		config?: ShellConfig,
	): Promise<{ exitCode: number | null; output: string }> {
		const shellConfig = config ?? getShellConfig(hostBash);
		Object.defineProperty(process, "platform", platformDescriptor);
		const chunks: Buffer[] = [];
		const operations = createLocalShellOperations("bash", () => shellConfig);
		const { exitCode } = await operations.exec(command, tmpdir(), { onData: (data) => chunks.push(data) });
		return { exitCode, output: Buffer.concat(chunks).toString("utf8") };
	}

	it.skipIf(!existsSync(hostBash))("runs commands longer than the argv truncation limit in full", async () => {
		const command = `printf 'START\\n'; # ${"a ".repeat(10_000)}\nprintf 'DONE\\n'`;

		expect(await runCommand(command)).toEqual({ exitCode: 0, output: "START\nDONE\n" });
	});

	it.skipIf(!existsSync(hostBash))("runs newline-separated commands without spaces in full", async () => {
		// Split at the newline, `bash -c true` would run with `$0` set to `false` and exit 0.
		expect(await runCommand("true\nfalse")).toEqual({ exitCode: 1, output: "" });
	});

	it.skipIf(!existsSync(hostBash))("runs commands that start with a dash as commands", async () => {
		const result = await runCommand("--");

		expect(result.exitCode).toBe(127);
		expect(result.output).toContain("--: command not found");
	});

	it.skipIf(!existsSync(hostBash))("keeps argv command semantics for status, stdin and exit", async () => {
		const command = `printf 'status=%s\\n' "$?"; [ -c /dev/stdin ] && echo stdin=device\nexit 7`;

		expect(await runCommand(command)).toEqual({ exitCode: 7, output: "status=0\nstdin=device\n" });
	});

	it.skipIf(!existsSync(hostBash))("hides the command variable from the command and its children", async () => {
		const command = `printf '%s\\n' "\${${SHELL_COMMAND_ENV_VAR}-unset}"; env | grep -c ${SHELL_COMMAND_ENV_VAR}`;

		expect(await runCommand(command)).toEqual({ exitCode: 1, output: "unset\n0\n" });
	});

	it.skipIf(!existsSync(hostBash))("fails when a caller appends the command to args instead", async () => {
		const config = getShellConfig(hostBash);
		const argvConfig: ShellConfig = { ...config, commandTransport: "argv" };

		expect((await runCommand("echo appended", argvConfig)).exitCode).not.toBe(0);
	});
});

// #12408: find Git Bash of a Git for Windows installed outside Program Files through git on PATH.
describe("Git Bash discovery through git on PATH", () => {
	const git = "G:\\Programmi Aggiuntivi\\Git\\cmd\\git.exe";
	const gitBash = "G:\\Programmi Aggiuntivi\\Git\\bin\\bash.exe";
	const wslBash = "C:\\Windows\\System32\\bash.exe";

	beforeEach(() => {
		vi.stubEnv("ProgramFiles", "C:\\Program Files");
		vi.stubEnv("ProgramFiles(x86)", "C:\\Program Files (x86)");
		vi.stubEnv("SystemRoot", "C:\\Windows");
	});

	function installed(...paths: string[]): void {
		accessSyncMock.mockImplementation((path: string) => {
			if (!paths.includes(path)) throw Object.assign(new Error("not found"), { code: "ENOENT" });
		});
	}

	function onPath(gitShellPath: string | null): void {
		vi.stubEnv("PATH", `;.;tools;"G:\\Programmi Aggiuntivi\\Git\\cmd";C:\\Windows\\System32`);
		spawnSyncMock.mockImplementation((command: string, args: string[]) => {
			if (command === git && args.join(" ") === "var GIT_SHELL_PATH") {
				return gitShellPath === null ? { status: 1, stdout: "" } : { status: 0, stdout: `${gitShellPath}\n` };
			}
			throw new Error(`unexpected spawn: ${command} ${args.join(" ")}`);
		});
	}

	it("prefers Git Bash of git on PATH over the WSL launcher on PATH", () => {
		installed(git, gitBash, wslBash);
		onPath("G:/Programmi Aggiuntivi/Git/usr/bin/sh.exe");

		expect(getShellConfig()).toMatchObject({ shell: gitBash, commandTransport: "env" });
	});

	it("keeps Git Bash under ProgramFiles first without running git", () => {
		const programFilesBash = "C:\\Program Files\\Git\\bin\\bash.exe";
		installed(programFilesBash, git, gitBash);
		onPath("G:/Programmi Aggiuntivi/Git/usr/bin/sh.exe");

		expect(getShellConfig()).toMatchObject({ shell: programFilesBash, commandTransport: "env" });
		expect(spawnSyncMock).not.toHaveBeenCalled();
	});

	it("uses only PATH entries that name a full path", () => {
		installed("git.exe", ".\\git.exe", "tools\\git.exe", "bash.exe", "tools\\bash.exe", wslBash);
		onPath(null);

		expect(getShellConfig()).toMatchObject({ shell: wslBash });
		expect(spawnSyncMock).not.toHaveBeenCalled();
	});

	it.each([
		["git without GIT_SHELL_PATH (before 2.47)", null],
		["a shell outside a Git for Windows layout", "G:/Tools/sh.exe"],
		["a Git for Windows root without its Bash launcher", "G:/Programmi Aggiuntivi/Other/usr/bin/sh.exe"],
	])("falls back to bash.exe on PATH for %s", (_name, gitShellPath) => {
		installed(git, gitBash, wslBash);
		onPath(gitShellPath);

		expect(getShellConfig()).toEqual({ shell: wslBash, args: ["-s"], commandTransport: "stdin" });
	});
});

// GSD: a user's command gets the program search variable only if the user set it.
describe("environment of user commands", () => {
	const variable = "NoDefaultCurrentDirectoryInExePath";

	it.each([
		["GSD set the variable", "1", undefined],
		["the user set the variable", undefined, "1"],
	])("%s", (_name, marker, expected) => {
		vi.stubEnv(variable, "1");
		vi.stubEnv("GSD_PATH_ONLY_PROGRAM_SEARCH", marker);
		vi.stubEnv("ProgramFiles", "C:\\Program Files");
		accessSyncMock.mockReturnValue(undefined);
		spawnSyncMock.mockReturnValue({ status: 0, stdout: "value\n" });

		expect(getShellEnv()[variable]).toBe(expected);
		expect(resolveConfigValueUncached("!op read item")).toBe("value");
		const { env } = spawnSyncMock.mock.lastCall![2];
		expect(env[variable]).toBe(expected);
		expect(env.GSD_PATH_ONLY_PROGRAM_SEARCH).toBeUndefined();
		expect(process.env[variable]).toBe("1");
	});

	it("is the environment of git, but not of npm, in the package manager", async () => {
		vi.stubEnv(variable, "1");
		vi.stubEnv("GSD_PATH_ONLY_PROGRAM_SEARCH", "1");
		const packages = new DefaultPackageManager({
			cwd: tmpdir(),
			agentDir: tmpdir(),
			settingsManager: SettingsManager.inMemory(),
		});
		const start = async (run: "runCommand" | "runCommandCapture" | "runCommandCaptured", command: string) => {
			vi.mocked(spawnProcess).mockImplementationOnce(() => {
				throw new Error("recorded");
			});
			await expect((packages as any)[run](command, ["--version"])).rejects.toThrow("recorded");
			return vi.mocked(spawnProcess).mock.lastCall![2].env!;
		};

		for (const run of ["runCommand", "runCommandCapture", "runCommandCaptured"] as const) {
			const env = await start(run, "git");
			expect(env[variable]).toBeUndefined();
			expect(env.GSD_PATH_ONLY_PROGRAM_SEARCH).toBeUndefined();
			expect((await start(run, "npm"))[variable]).toBe("1");
		}
	});

	it("is not changed outside Windows", () => {
		Object.defineProperty(process, "platform", { configurable: true, value: "linux" });
		vi.stubEnv(variable, "1");
		vi.stubEnv("GSD_PATH_ONLY_PROGRAM_SEARCH", "1");

		expect(getShellEnv()).toMatchObject({ [variable]: "1", GSD_PATH_ONLY_PROGRAM_SEARCH: "1" });
	});
});
