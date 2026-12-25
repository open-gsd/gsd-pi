/**
 * gsd-pi e2e: only the owner closes out a quick task (#3307).
 *
 * Real `gsd` processes with the fake LLM provider: other sessions next to a
 * headless quick task that still runs, and the ways of a user after a crash:
 * merge without a screen, also in a GSD worktree, or resume the session.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { createTmpProject, gsdAsync, gsdSync, runWithFakeLlm, writeTranscript } from "./_shared/index.ts";

const bin = process.env.GSD_SMOKE_BINARY;
const skip = bin && existsSync(bin) ? false : "GSD_SMOKE_BINARY not set; build with `pnpm run build:core`.";

const branch = "gsd/quick/1-add-one";

function createProject() {
	const project = createTmpProject({ git: true, gsdSkeleton: true, files: {
		".gitignore": ".gsd/\n.bg-shell/\n",
		".gsd/PREFERENCES.md": "---\ngit:\n  isolation: branch\n---\n",
	} });
	const git = (...args: string[]) => execFileSync("git", args, { cwd: project.dir, encoding: "utf8" }).trim();
	git("add", ".gitignore");
	git("commit", "-m", "chore: ignore gsd state");
	return { project, git };
}

function headless(cwd: string, ...command: string[]) {
	return gsdSync(["headless", "--timeout", "60000", "--model", "gsd-fake-model", ...command], {
		cwd,
		timeoutMs: 90_000,
		env: { GSD_FAKE_LLM_TRANSCRIPT: writeTranscript([{ turn: 1, emit: { kind: "text", text: "not expected" } }]) },
	});
}

test("other sessions leave a running headless quick task alone", { skip }, async (t) => {
	const { project, git } = createProject();
	const go = join(project.dir, ".gsd", "go");

	const quick = gsdAsync(["headless", "--timeout", "120000", "--model", "gsd-fake-model", "quick", "add one"], {
		cwd: project.dir,
		env: {
			GSD_TOOL_APPROVAL: "auto",
			GSD_FAKE_LLM_TRANSCRIPT: writeTranscript([
				{
					turn: 1,
					emit: {
						kind: "tool_use",
						calls: [{
							name: "bash",
							input: {
								command: "echo one > one.txt && git add one.txt && git commit -qm 'feat: one' && echo two > two.txt"
									+ " && echo done > .gsd/quick/1-add-one/1-SUMMARY.md && touch .gsd/started"
									+ " && while [ ! -e .gsd/go ]; do sleep 0.2; done && git add two.txt && git commit -qm 'feat: two'",
							},
						}],
					},
				},
				{ turn: 2, emit: { kind: "text", text: "quick task done" } },
			]),
		},
	});
	t.after(async () => {
		writeFileSync(go, "");
		await quick.kill();
		project.cleanup();
	});
	await quick.waitFor(() => existsSync(join(project.dir, ".gsd", "started")), 90_000);
	const before = git("rev-parse", "HEAD", "main");
	assert.equal(git("branch", "--show-current"), branch, "the quick task runs on its branch");

	const chat = runWithFakeLlm(
		writeTranscript([{ turn: 1, emit: { kind: "text", text: "hello" } }]),
		{ cwd: project.dir, prompt: "hi", mode: "json", timeoutMs: 90_000 },
	);
	assert.equal(chat.code, 0, chat.stderrClean.slice(0, 800));

	const second = headless(project.dir, "quick", "another task");
	assert.equal(second.code, 10, second.stderrClean.slice(-800));
	assert.match(second.stderrClean, /did not start: Quick task Q1 .* is not finished/);

	assert.equal(git("branch", "--show-current"), branch, "the checkout stays on the quick branch");
	assert.equal(git("rev-parse", "HEAD", "main"), before, "nothing was committed or merged");
	assert.ok(existsSync(join(project.dir, ".gsd", "runtime", "quick-return.json")), "the state file stays");

	writeFileSync(go, "");
	const { code } = await quick.done();
	assert.equal(code, 0, quick.stderr().slice(-800));
	assert.equal(git("branch", "--show-current"), "main");
	assert.equal(git("log", "-1", "--format=%s"), "quick(Q1): add-one");
	assert.deepEqual(git("show", "--name-only", "--format=", "HEAD").split("\n").sort(), ["one.txt", "two.txt"]);
	assert.equal(git("branch", "--list", branch), "");
});

test("headless cleanup quick merges the task of a lost session", { skip }, (t) => {
	const { project, git } = createProject();
	t.after(() => project.cleanup());
	git("checkout", "-q", "-b", branch);
	writeFileSync(join(project.dir, "one.txt"), "one\n");
	git("add", "one.txt");
	git("commit", "-qm", "feat: one");
	const statePath = join(project.dir, ".gsd", "runtime", "quick-return.json");
	mkdirSync(join(project.dir, ".gsd", "runtime"), { recursive: true });
	writeFileSync(statePath, JSON.stringify({
		basePath: project.dir, originalBranch: "main", quickBranch: branch,
		taskNum: 1, slug: "add-one", description: "add one", sessionId: "lost",
	}));

	writeFileSync(join(project.dir, "two.txt"), "staged by the user\n");
	git("add", "two.txt");
	const blocked = headless(project.dir, "cleanup", "quick");
	assert.equal(blocked.code, 10, blocked.stderrClean.slice(-800));
	assert.match(blocked.stderrClean, /Quick task merge blocked: .*staged changes/);
	assert.equal(git("branch", "--show-current"), branch);

	git("reset", "-q", "two.txt");
	const merged = headless(project.dir, "cleanup", "quick");
	assert.equal(merged.code, 0, merged.stderrClean.slice(-800));
	assert.match(merged.stderrClean, /Merged quick task Q1 into main/);
	assert.equal(git("branch", "--show-current"), "main");
	assert.deepEqual(git("show", "--name-only", "--format=", "HEAD").split("\n"), ["one.txt"]);
	assert.equal(git("status", "--porcelain", "two.txt"), "?? two.txt");
	assert.equal(git("branch", "--list", branch), "");
	assert.equal(existsSync(statePath), false);
});

test("headless cleanup quick works in the GSD worktree that the root names", { skip }, (t) => {
	const { project, git } = createProject();
	t.after(() => project.cleanup());
	// With this isolation gsd enters the worktree at start, also when the user is in the root.
	writeFileSync(join(project.dir, ".gsd", "PREFERENCES.md"), "---\ngit:\n  isolation: worktree\n---\n");
	const worktree = join(project.dir, ".gsd-worktrees", "M001");
	git("worktree", "add", "-q", "-b", "milestone/M001", worktree);
	symlinkSync(join(project.dir, ".gsd"), join(worktree, ".gsd"), process.platform === "win32" ? "junction" : "dir");
	const inWorktree = (...args: string[]) => git("-C", worktree, ...args);
	inWorktree("checkout", "-q", "-b", branch);
	writeFileSync(join(worktree, "one.txt"), "one\n");
	inWorktree("add", "one.txt");
	inWorktree("commit", "-qm", "feat: one");
	mkdirSync(join(project.dir, ".gsd", "runtime"), { recursive: true });
	writeFileSync(join(project.dir, ".gsd", "runtime", "quick-return.json"), JSON.stringify({
		basePath: worktree, originalBranch: "milestone/M001", quickBranch: branch,
		taskNum: 1, slug: "add-one", description: "add one", sessionId: "lost",
	}));

	const fromRoot = headless(project.dir, "cleanup", "quick");
	assert.equal(fromRoot.code, 10, fromRoot.stderrClean.slice(-800));
	assert.ok(fromRoot.stderrClean.includes(`Do that in ${worktree}.`), fromRoot.stderrClean.slice(-800));
	assert.equal(inWorktree("branch", "--show-current"), branch);

	const merged = headless(worktree, "cleanup", "quick");
	assert.equal(merged.code, 0, merged.stderrClean.slice(-800));
	assert.equal(inWorktree("branch", "--show-current"), "milestone/M001");
	assert.equal(inWorktree("log", "-1", "--format=%s"), "quick(Q1): add-one");
	assert.equal(git("branch", "--list", branch), "");
});

for (const scenario of ["branch", "none", "none with untracked MCP files", "linked checkout"]) {
	const linked = scenario === "linked checkout";
	const recovery = linked || scenario === "none with untracked MCP files";
	const isolation = recovery ? "none" : scenario;
	test(`headless quick retries a killed run in place (${scenario})`, { skip }, async (t) => {
		const { project, git: rootGit } = createProject();
		const cwd = linked ? join(project.dir, "linked checkout") : project.dir;
		if (linked) {
			rootGit("worktree", "add", "-q", "-b", "linked", cwd);
			mkdirSync(join(cwd, ".gsd"));
		}
		const git = (...args: string[]) => rootGit("-C", cwd, ...args);
		const originalBranch = git("branch", "--show-current");
		writeFileSync(join(cwd, ".gsd", "PREFERENCES.md"), `---\ngit:\n  isolation: ${isolation}\n---\n`);
		const excludeLocalConfig = (path: string) => writeFileSync(path,
			".mcp.json\n.claude/settings.local.json\n", { flag: "a" });
		if (!recovery) excludeLocalConfig(join(project.dir, ".git", "info", "exclude"));
		const args = ["headless", "--timeout", "120000", "--model", "gsd-fake-model", "quick"];
		const task = ".gsd/quick/1-add-one";
		const quick = gsdAsync([...args, "add one"], {
			cwd,
			env: {
				GSD_TOOL_APPROVAL: "auto",
				GSD_FAKE_LLM_TRANSCRIPT: writeTranscript([
					{ turn: 1, emit: { kind: "tool_use", calls: [{
						name: "write", input: { path: task + "/1-PLAN.md", content: "partial plan" },
					}] } },
					{ turn: 2, emit: { kind: "timeout", delayMs: 120000 } },
				]),
			},
		}, { detached: process.platform !== "win32" });
		t.after(async () => { await quick.kill(); project.cleanup(); });
		const plan = join(cwd, task, "1-PLAN.md");
		await quick.waitFor(() => existsSync(plan), 90_000);
		assert.equal(git("branch", "--show-current"), isolation === "branch" ? branch : originalBranch);
		if (process.platform === "win32") {
			// A short-lived descendant may already be gone when taskkill reaches it.
			// Verify the headless process actually exits below and the retry succeeds.
			const stopped = spawnSync("taskkill", ["/PID", String(quick.child.pid), "/T", "/F"]);
			assert.ifError(stopped.error);
			if (stopped.status !== 0) await quick.kill();
		} else {
			process.kill(-quick.child.pid!, "SIGKILL");
		}
		assert.notEqual((await quick.done()).code, 0);
		if (recovery) {
			const marker = join(git("rev-parse", "--absolute-git-dir"), "gsd-quick-1.json");
			const before = readFileSync(marker, "utf8");
			const blocked = headless(cwd, "quick", "--resume-task", "1", "add one");
			assert.equal(blocked.code, 10, blocked.stderrClean.slice(-1000));
			for (const detail of [".mcp.json", ".claude/settings.local.json", "same command"]) {
				assert.ok(blocked.stderrClean.includes(detail), blocked.stderrClean.slice(-1200));
			}
			assert.equal(readFileSync(marker, "utf8"), before);
			const printed = /add their paths to "([^"]+)"/.exec(blocked.stderrClean)?.[1];
			assert.ok(printed, blocked.stderrClean.slice(-1200));
			assert.equal(printed, rootGit("rev-parse", "--path-format=absolute", "--git-path", "info/exclude"));
			excludeLocalConfig(printed);
		}
		assert.equal(git("status", "--porcelain"), "");

		const retry = gsdSync([...args, "--resume-task", "1", "add one"], {
			cwd,
			timeoutMs: 150_000,
			env: {
				GSD_TOOL_APPROVAL: "auto",
				GSD_FAKE_LLM_TRANSCRIPT: writeTranscript([
					{ turn: 1, emit: { kind: "tool_use", calls: [{
						name: "bash",
						input: { command: "echo one > one.txt && git add one.txt && git commit -qm 'feat: one'"
							+ " && echo done > .gsd/quick/1-add-one/1-SUMMARY.md" },
					}] } },
					{ turn: 2, emit: { kind: "text", text: "done" } },
				]),
			},
		});
		assert.equal(retry.code, 0, retry.stderrClean.slice(-1000));
		assert.equal(readFileSync(plan, "utf8"), "partial plan");
		assert.ok(existsSync(join(cwd, task, "1-SUMMARY.md")));
		assert.equal(existsSync(join(cwd, ".gsd", "quick", "2-add-one")), false);
		assert.equal(git("branch", "--show-current"), originalBranch);
		assert.equal(git("log", "-1", "--format=%s"), isolation === "branch" ? "quick(Q1): add-one" : "feat: one");
		assert.equal(headless(cwd, "quick", "--resume-task", "1", "add one").code, 10);
	});
}

for (const isolation of ["branch", "worktree"]) {
	test(`the printed command resumes a killed headless quick task (${isolation})`, { skip: skip || process.platform === "win32" }, async (t) => {
		const { project, git } = createProject();
		const checkout = isolation === "worktree" ? join(project.dir, ".gsd-worktrees", "M001") : project.dir;
		if (isolation === "worktree") {
			writeFileSync(join(project.dir, ".gsd", "PREFERENCES.md"), "---\ngit:\n  isolation: worktree\n---\n");
			git("worktree", "add", "-q", "-b", "milestone/M001", checkout);
			symlinkSync(join(project.dir, ".gsd"), join(checkout, ".gsd"));
		}
		const started = join(project.dir, ".gsd", "started");
		const quick = gsdAsync(["headless", "--timeout", "120000", "--model", "gsd-fake-model", "quick", "add one"], {
			cwd: project.dir,
			env: {
				GSD_TOOL_APPROVAL: "auto",
				GSD_FAKE_LLM_TRANSCRIPT: writeTranscript([{
					turn: 1,
					emit: { kind: "tool_use", calls: [{
						name: "bash",
						input: { command: "touch .gsd/started && sleep 30" },
					}] },
				}]),
			},
		}, { detached: true });
		t.after(async () => {
			await quick.kill();
			project.cleanup();
		});
		await quick.waitFor(() => existsSync(started), 90_000);
		assert.equal(git("-C", checkout, "branch", "--show-current"), branch);
		process.kill(-quick.child.pid!, "SIGKILL");
		await quick.done();

		const marker = join(project.dir, ".gsd", "runtime", "quick-return.json");
		const killedPid = JSON.parse(readFileSync(marker, "utf8")).retry.pid;
		const refused = headless(project.dir, "quick", "another task");
		assert.equal(refused.code, 10, refused.stderrClean.slice(-800));
		const file = /resume it: gsd --session "([^"]+)"/.exec(refused.stderrClean)?.[1];
		assert.ok(file, refused.stderrClean.slice(-800));

		const go = join(project.dir, ".gsd", "go");
		const resumed = gsdAsync(["--print", "finish", "--model", "gsd-fake-model", "--session", file], {
			cwd: project.dir,
			env: {
				GSD_TOOL_APPROVAL: "auto",
				GSD_FAKE_LLM_TRANSCRIPT: writeTranscript([
					{ turn: 1, emit: { kind: "tool_use", calls: [{
						name: "bash",
						input: { command: "touch .gsd/resumed && while [ ! -e .gsd/go ]; do sleep 0.2; done"
							+ " && if [ -d .gsd-worktrees/M001 ]; then cd .gsd-worktrees/M001; fi && echo one > one.txt && git add one.txt && git commit -qm 'feat: one'" },
					}] } },
					{ turn: 2, emit: { kind: "text", text: "done" } },
				]),
			},
		});
		t.after(async () => { if (existsSync(project.dir)) writeFileSync(go, ""); await resumed.kill(); });
		await resumed.waitFor(() => existsSync(join(project.dir, ".gsd", "resumed")), 90_000);
		const before = readFileSync(marker, "utf8");
		assert.notEqual(JSON.parse(before).retry.pid, killedPid);
		const retry = headless(project.dir, "quick", "--resume-task", "1", "add one");
		assert.equal(retry.code, 10, retry.stderrClean.slice(-800));
		assert.equal(readFileSync(marker, "utf8"), before);
		writeFileSync(go, "");
		assert.equal((await resumed.done()).code, 0, resumed.stderr().slice(-800));
		assert.equal(git("-C", checkout, "branch", "--show-current"), isolation === "worktree" ? "milestone/M001" : "main");
		assert.equal(git("-C", checkout, "log", "-1", "--format=%s"), "quick(Q1): add-one");
		assert.equal(git("branch", "--list", branch), "");
	});
}
