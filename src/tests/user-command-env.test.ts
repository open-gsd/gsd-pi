// Commands that the user or the project wrote run in the environment that the
// user started GSD with. GSD's own process keeps its program search on PATH.

import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createBashTool } from "@gsd/pi-coding-agent";
import { createAsyncBashTool } from "../resources/extensions/async-jobs/async-bash-tool.ts";
import { AsyncJobManager } from "../resources/extensions/async-jobs/job-manager.ts";
import awsAuth from "../resources/extensions/aws-auth/index.ts";
import { cleanupAll, startProcess } from "../resources/extensions/bg-shell/process-manager.ts";
import { buildSdkOptions } from "../resources/extensions/claude-code-cli/stream-adapter.ts";
import { captureQuickTaskGitState } from "../headless-quick-result.ts";
import { detectMergedCodeFilesChanged } from "../resources/extensions/gsd/auto-worktree-merge-code-changes.ts";
import { createPreMergeStash } from "../resources/extensions/gsd/auto-worktree-merge-stash.ts";
import { generateCodebaseMap } from "../resources/extensions/gsd/codebase-generator.ts";
import { handleExtensions } from "../resources/extensions/gsd/commands-extensions.ts";
import { handlePrBranch } from "../resources/extensions/gsd/commands-pr-branch.ts";
import { classifyProject } from "../resources/extensions/gsd/detection.ts";
import { getChangedFilesWithContext } from "../resources/extensions/gsd/diff-context.ts";
import { nativeCheckoutBranch, nativeResetHard } from "../resources/extensions/gsd/native-git-bridge.ts";
import { captureRootDirtySnapshot } from "../resources/extensions/gsd/root-write-leak-guard.ts";
import { createCheckpoint, rollbackToCheckpoint } from "../resources/extensions/gsd/safety/git-checkpoint.ts";
import { runVerificationGate } from "../resources/extensions/gsd/verification-gate.ts";
import { hasUncommittedVerificationSource } from "../resources/extensions/gsd/verification-source-integrity.ts";
import { cleanupConflictState, popStashByRef } from "../resources/extensions/gsd/worktree-git-recovery.ts";
import { runWorktreePostCreateHook } from "../resources/extensions/gsd/worktree-post-create-hook.ts";
import { limitWindowsProgramSearchToPath, userCommandEnv } from "../resources/shared/windows-program-lookup.ts";
import { approvedProject } from "../resources/extensions/gsd/tests/helpers/approved-project.ts";

const VARIABLE = "NoDefaultCurrentDirectoryInExePath";
const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
const onWindows = process.platform === "win32";
const originalCwd = process.cwd();
const originalEnv = { ...process.env };

let folder: string;
let project: string;

beforeEach(() => {
	folder = realpathSync(mkdtempSync(join(tmpdir(), "user-command-env-")));
	project = join(folder, "project");
	mkdirSync(project);
	delete process.env[VARIABLE];
	delete process.env.GSD_PATH_ONLY_PROGRAM_SEARCH;
});

afterEach(() => {
	Object.defineProperty(process, "platform", platform);
	process.chdir(originalCwd);
	cleanupAll();
	for (const key of Object.keys(process.env)) if (!(key in originalEnv)) delete process.env[key];
	Object.assign(process.env, originalEnv);
	rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

/** Off Windows: act as Windows, with small stand-ins for cmd.exe and for the bash.exe of Git. */
function simulateWindows(): void {
	if (onWindows) return;
	// These are plain file names with a backslash in them.
	const root = join(folder, "win");
	const cmd = `${root}\\cmd.exe`;
	writeFileSync(cmd, `#!/bin/sh\nshift 3\nline=\${1#\\"}\nexec /bin/sh -c "\${line%\\"}"\n`);
	chmodSync(cmd, 0o755);
	process.env.ComSpec = process.env.comspec = cmd;
	process.env.ProgramFiles = root;
	symlinkSync("/bin/bash", `${root}\\Git\\bin\\bash.exe`);
	Object.defineProperty(process, "platform", { ...platform, value: "win32" });
}

describe("userCommandEnv", () => {
	test("takes out what GSD set and leaves GSD's own environment as it is", () => {
		const env: NodeJS.ProcessEnv = { PATH: "C:\\one" };
		limitWindowsProgramSearchToPath(env, "win32");
		// A GSD process that another GSD process started.
		limitWindowsProgramSearchToPath(env, "win32");
		assert.equal(env[VARIABLE], "1");
		assert.deepEqual(userCommandEnv(env, "win32"), { PATH: "C:\\one" });
		assert.equal(env[VARIABLE], "1");
	});

	test("keeps the variable when the user set it", () => {
		const env: NodeJS.ProcessEnv = { [VARIABLE]: "yes" };
		limitWindowsProgramSearchToPath(env, "win32");
		assert.deepEqual(userCommandEnv(env, "win32"), { [VARIABLE]: "yes" });
	});

	test("changes nothing outside Windows", () => {
		const env = { [VARIABLE]: "1", GSD_PATH_ONLY_PROGRAM_SEARCH: "1", PATH: "/bin" };
		for (const system of ["linux", "darwin"] as const) assert.deepEqual(userCommandEnv(env, system), env);
	});
});

describe("a script of the project, called by its bare name through cmd.exe", () => {
	// Off Windows a small script stands for cmd.exe. It follows the variable as cmd.exe does.
	beforeEach(() => {
		writeFileSync(join(project, "build.cmd"), onWindows ? "@echo built\r\n" : "#!/bin/sh\necho built\n");
		if (onWindows) return;
		chmodSync(join(project, "build.cmd"), 0o755);
		const bin = join(folder, "bin");
		mkdirSync(bin);
		writeFileSync(
			join(bin, "cmd"),
			`#!/bin/sh\nshift 3\n[ -n "\${${VARIABLE}+set}" ] || PATH=".:$PATH"\nexec /bin/sh -c "$1"\n`,
		);
		chmodSync(join(bin, "cmd"), 0o755);
		process.env.PATH = `${bin}${delimiter}${process.env.PATH}`;
		Object.defineProperty(process, "platform", { ...platform, value: "win32" });
	});

	const runGate = () => runVerificationGate({ projectFolder: approvedProject(project), cwd: project, preferenceCommands: ["build.cmd %CD%"] });

	test("runs in the verification gate", async () => {
		limitWindowsProgramSearchToPath();
		const { checks } = await runGate();
		assert.equal(checks[0]?.exitCode, 0, checks[0]?.stderr);
		assert.match(checks[0]?.stdout ?? "", /built/);
	});

	test("is not found when the user set the variable", async () => {
		process.env[VARIABLE] = "1";
		limitWindowsProgramSearchToPath();
		const { checks } = await runGate();
		assert.notEqual(checks[0]?.exitCode, 0);
	});

	test("a program start of GSD itself looks in PATH only, also after the gate ran", async () => {
		limitWindowsProgramSearchToPath();
		await runGate();
		const own = spawnSync("cmd", ["/d", "/s", "/c", "build.cmd"], { cwd: project, encoding: "utf8" });
		assert.equal(own.error, undefined);
		assert.notEqual(own.status, 0);
		assert.doesNotMatch(own.stdout, /built/);
	});
});

describe("the environment of the places that run user commands", () => {
	beforeEach(simulateWindows);

	const SCRIPT = `process.stdout.write("<" + (process.env.${VARIABLE} ?? "") + "|" + (process.env.GSD_PATH_ONLY_PROGRAM_SEARCH ?? "") + ">")`;
	let command: string;

	beforeEach(() => {
		const script = join(folder, "show.cjs");
		writeFileSync(script, SCRIPT);
		command = `"${process.execPath.replaceAll("\\", "/")}" "${script.replaceAll("\\", "/")}"`;
	});

	const places: Record<string, () => Promise<string>> = {
		"bash tool": async () => {
			const result = await createBashTool(project).execute("call", { command });
			return JSON.stringify(result.content);
		},
		"background bash tool": async () => {
			const manager = new AsyncJobManager();
			await createAsyncBashTool(() => manager, () => project).execute("call", { command }, undefined, undefined, undefined as never);
			const [job] = manager.getAllJobs();
			await job!.promise;
			return job!.resultText ?? job!.errorText ?? "";
		},
		"background shell": async () => {
			const started = startProcess({ command, cwd: project, ownerSessionFile: null });
			await new Promise((resolve) => started.proc.once("close", resolve));
			return started.output.map((entry) => entry.line).join("\n");
		},
		"worktree hook": async () => {
			const hook = join(folder, onWindows ? "hook.cmd" : "hook");
			const out = join(folder, "hook.txt");
			writeFileSync(hook, onWindows ? `@${command} > "${out}"\r\n` : `#!/bin/sh\n${command} > "${out}"\n`);
			chmodSync(hook, 0o755);
			assert.equal(runWorktreePostCreateHook(project, project, hook), null);
			return readFileSync(out, "utf8");
		},
		"credential refresh command": async () => {
			const out = join(project, "refresh.txt");
			mkdirSync(join(project, ".gsd"));
			writeFileSync(join(project, ".gsd", "settings.json"), JSON.stringify({ awsAuthRefresh: `${command} > "${out}"` }));
			process.env.PI_CONFIG_DIR = ".gsd";
			process.chdir(project);
			let onAgentEnd: ((event: unknown, ctx: unknown) => Promise<void>) | undefined;
			awsAuth({ on: (_name: string, handler: typeof onAgentEnd) => { onAgentEnd = handler; }, retryLastTurn() {} } as never);
			await onAgentEnd!({ messages: [{ role: "assistant", errorMessage: "ExpiredToken" }] }, { ui: { notify() {} }, isProjectTrusted: () => true });
			return readFileSync(out, "utf8");
		},
		"Claude Code turn": async () => {
			const env = buildSdkOptions("claude-haiku-4-5", "prompt").env as NodeJS.ProcessEnv;
			return `<${env[VARIABLE] ?? ""}|${env.GSD_PATH_ONLY_PROGRAM_SEARCH ?? ""}>`;
		},
	};

	for (const [name, run] of Object.entries(places)) {
		test(`${name}: as before GSD started`, async () => {
			limitWindowsProgramSearchToPath(process.env, "win32");
			assert.match(await run(), /<\|>/);
			assert.equal(process.env[VARIABLE], "1");
		});

		test(`${name}: with the user's own value`, async () => {
			process.env[VARIABLE] = "yes";
			limitWindowsProgramSearchToPath(process.env, "win32");
			assert.match(await run(), /<yes\|>/);
		});
	}
});

describe("Git hooks", () => {
	const HOOKS = ["post-checkout", "post-index-change", "reference-transaction"];
	let log: string;
	let git: (...args: string[]) => string;

	// A project with two commits, a branch at the first one, and hooks that write down what they see.
	beforeEach(() => {
		const identity = { GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.com", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.com" };
		Object.assign(process.env, identity);
		git = (...args) => execFileSync("git", args, { cwd: project, encoding: "utf8" }).trim();
		git("init", "-q", "-b", "main");
		for (const name of ["first", "second"]) {
			writeFileSync(join(project, "file.txt"), `${name}\n`);
			git("add", "file.txt");
			git("commit", "-q", "-m", name);
		}
		git("branch", "old", "HEAD~1");
		log = join(folder, "hooks.txt");
		mkdirSync(join(project, ".git", "hooks"), { recursive: true });
		for (const name of [...HOOKS, "fsmonitor"]) {
			const hook = join(project, ".git", "hooks", name);
			// The answer of the fsmonitor hook is "everything may have changed".
			const answer = name === "fsmonitor" ? "printf 'token\\0/\\0'\n" : "";
			writeFileSync(
				hook,
				`#!/bin/sh\necho "${name} <$${VARIABLE}|$GSD_PATH_ONLY_PROGRAM_SEARCH>" >> "${log.replaceAll("\\", "/")}"\n${answer}`,
			);
			chmodSync(hook, 0o755);
		}
		git("config", "core.fsmonitor", join(project, ".git", "hooks", "fsmonitor").replaceAll("\\", "/"));
	});

	const edit = () => writeFileSync(join(project, "file.txt"), "edited\n");
	const stash = () => {
		edit();
		git("stash", "push", "-q", "-m", "work [mark]");
	};

	/** Every place in GSD that starts Git with a command that can run a hook, by example. */
	const places: Record<string, { hook: string; prepare?: () => void; run: () => unknown }> = {
		checkout: { hook: "post-checkout", run: () => nativeCheckoutBranch(project, "old") },
		"hard reset": { hook: "post-index-change", prepare: edit, run: () => nativeResetHard(project) },
		"pull request branch that is taken back": {
			hook: "post-checkout",
			prepare: () => {
				git("checkout", "-q", "-b", "work", "old");
				edit();
				git("commit", "-q", "-am", "work");
				git("checkout", "-q", "main");
				// A checkout that a hook refuses stops the command after the switch.
				const hook = join(project, ".git", "hooks", "post-checkout");
				writeFileSync(hook, `${readFileSync(hook, "utf8")}exit 1\n`);
				git("symbolic-ref", "HEAD", "refs/heads/work");
				git("reset", "-q", "--hard");
				process.chdir(project);
			},
			run: async () => {
				const notices: string[] = [];
				await handlePrBranch("", { ui: { notify: (text: string) => notices.push(text) } } as never);
				assert.match(notices.join("\n"), /Failed to create PR branch/);
				assert.equal(git("branch", "--show-current"), "work");
				assert.equal(readFileSync(log, "utf8").match(/^post-checkout/gm)?.length, 2);
			},
		},
		"checkpoint and rollback": {
			hook: "reference-transaction",
			run: () => {
				const sha = createCheckpoint(project, "M001/S01/T01");
				edit();
				assert.equal(rollbackToCheckpoint(project, "M001/S01/T01", sha!), true);
			},
		},
		"reset after a conflict": { hook: "post-index-change", prepare: edit, run: () => cleanupConflictState(project) },
		"stash that is put back": { hook: "post-index-change", prepare: stash, run: () => popStashByRef(project, "mark") },
		"stash before a merge": {
			hook: "post-index-change",
			prepare: edit,
			run: () => createPreMergeStash(project, "M001", false).stash(),
		},
		"status of the project root": { hook: "fsmonitor", run: () => captureRootDirtySnapshot(project) },
		"files of a quick task": { hook: "fsmonitor", run: () => captureQuickTaskGitState(project) },
		"files of the project": { hook: "fsmonitor", run: () => classifyProject(project) },
		"changed files": { hook: "fsmonitor", run: () => getChangedFilesWithContext(project) },
		"files of the codebase map": { hook: "fsmonitor", run: () => generateCodebaseMap(project) },
		"clone of an extension": {
			hook: "post-checkout",
			// The hook comes from the user's Git settings. The address is that of the project.
			prepare: () => {
				const slashes = (path: string) => path.replaceAll("\\", "/");
				const config = join(folder, "gitconfig");
				const source = `file://${slashes(project).replace(/^(?!\/)/, "/")}`;
				writeFileSync(
					config,
					`[core]\n\thooksPath = "${slashes(join(project, ".git", "hooks"))}"\n[url "${source}"]\n\tinsteadOf = https://example.test/extension.git\n`,
				);
				process.env.GIT_CONFIG_GLOBAL = config;
				process.env.GSD_HOME = join(folder, "gsd-home");
			},
			run: () => handleExtensions("install https://example.test/extension.git", { ui: { notify() {} } } as never),
		},
		"files of a merge": { hook: "fsmonitor", run: () => detectMergedCodeFilesChanged(project, false) },
		"verification source": { hook: "fsmonitor", run: () => hasUncommittedVerificationSource(project, {}) },
	};

	for (const [name, { hook, prepare, run }] of Object.entries(places)) {
		test(`${name}: they run in the environment from before GSD started`, async () => {
			prepare?.();
			writeFileSync(log, "");
			simulateWindows();
			limitWindowsProgramSearchToPath();
			await run();
			const seen = readFileSync(log, "utf8").trim().split("\n");
			assert.ok(seen.some((line) => line.startsWith(hook)), `${hook} did not run: ${seen}`);
			assert.deepEqual(seen.filter((line) => !line.endsWith("<|>")), []);
			assert.equal(process.env[VARIABLE], "1");
		});
	}

	test("the shared Git environment is the one from before GSD started", () => {
		// The module builds it once, when it loads. So a new process loads it here.
		limitWindowsProgramSearchToPath(process.env, "win32");
		const constants = new URL("../resources/extensions/gsd/git-constants.ts", import.meta.url);
		if (!existsSync(constants)) constants.pathname = constants.pathname.replace(/\.ts$/, ".js");
		const child = join(folder, "print.mjs");
		writeFileSync(
			child,
			`Object.defineProperty(process, "platform", { value: "win32" });\nconst { GIT_NO_PROMPT_ENV: env } = await import(${JSON.stringify(constants.href)});\nconsole.log([env.PATH ? "path" : "", env.${VARIABLE}, env.GSD_PATH_ONLY_PROGRAM_SEARCH].join("|"));\n`,
		);
		const loader = process.execArgv.filter((arg) => !arg.includes("test-") && arg !== "--test");
		const env = { ...process.env, PATH: process.env.PATH };
		const output = execFileSync(process.execPath, [...loader, child], { cwd: originalCwd, encoding: "utf8", env });
		assert.equal(output.trim(), "path||");
	});
});
