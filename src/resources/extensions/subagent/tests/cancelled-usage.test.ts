import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SessionManager } from "../../../../../packages/pi-coding-agent/src/core/session-manager.ts";
import subagentExtension from "../index.js";
import { createInitialRunRecord, SubagentRunStore } from "../run-store.js";
import { resetWorkerRegistry } from "../worker-registry.js";

const fixture = fileURLToPath(new URL("./fixtures/cancelled-usage.cjs", import.meta.url));
const envKeys = ["GSD_CODING_AGENT_DIR", "GSD_BIN_PATH", "FIXTURE_CANCELLATION_DIR", "FIXTURE_CANCEL_RETRY"] as const;
async function waitFor<T>(probe: () => T | undefined): Promise<T> {
	const deadline = Date.now() + 10000;
	for (;;) {
		const value = probe();
		if (value !== undefined) return value;
		if (Date.now() > deadline) throw new Error("cancelled-usage fixture timed out");
		await new Promise(resolve => setTimeout(resolve, 20));
	}
}
const assertCost = (actual: number, expected: number, message: string) => assert.ok(Math.abs(actual - expected) < 1e-9, `${message}: expected ${expected}, got ${actual}`);

for (const mode of ["single", "chain", "parallel", "parallel-retry", "resume"] as const) {
	test(`direct cancellation preserves all reported paid usage: ${mode}`, {
		skip: process.platform === "win32" ? "SIGTERM flush fixture requires POSIX signal delivery" : false,
	}, async t => {
		const cwd = mkdtempSync(join(tmpdir(), "gsd-cancelled-usage-"));
		const saved = new Map(envKeys.map(key => [key, process.env[key]]));
		const controller = new AbortController();
		let execution: Promise<any> | undefined;
		t.after(async () => {
			try {
				controller.abort(); await execution?.catch(() => undefined);
				resetWorkerRegistry(); rmSync(cwd, { recursive: true, force: true });
			} finally {
				for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
			}
		});
		process.env.GSD_CODING_AGENT_DIR = cwd;
		process.env.GSD_BIN_PATH = fixture;
		process.env.FIXTURE_CANCELLATION_DIR = cwd;
		const retry = mode === "parallel-retry";
		if (retry) process.env.FIXTURE_CANCEL_RETRY = "1"; else delete process.env.FIXTURE_CANCEL_RETRY;
		const store = new SubagentRunStore();
		mkdirSync(join(cwd, ".gsd", "agents"), { recursive: true });
		writeFileSync(join(cwd, ".gsd", "agents", "fixture.md"), "---\nname: fixture\ndescription: synthetic cancellation usage\n---\n");
		resetWorkerRegistry();
		let tool: any;
		subagentExtension({
			on() {}, registerCommand() {}, registerTool(def: any) { tool = def; }, sendMessage() { return Promise.resolve(); },
		} as any);
		const sessionManager = SessionManager.create(cwd, join(cwd, "sessions"));
		sessionManager.appendMessage({ role: "user", content: "synthetic parent", timestamp: 0 });
		sessionManager.appendMessage({
			role: "assistant", content: [{ type: "text", text: "synthetic parent response" }],
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			api: "openai-responses", provider: "openai", model: "synthetic", stopReason: "stop", timestamp: 1,
		});
		const originalFile = sessionManager.getSessionFile()!;
		const task = { agent: "fixture", task: "synthetic cancellation test" };
		let params: Record<string, unknown> = mode === "single" ? task : mode === "chain" ? { chain: [task, { ...task, task: "must not run" }] } : { tasks: [task] };
		if (mode === "resume") {
			// The recorded fork is only needed to authorize the resume; the child
			// fixture ignores --session just as it ignores provider selection.
			const record = createInitialRunRecord({ runId: "resume-fixture", mode: "single", contextMode: "fork", cwd, children: [{ ...task, cwd }] });
			const sessionFile = join(cwd, "child-session.jsonl");
			writeFileSync(sessionFile, "{}\n");
			store.create({ ...record, status: "succeeded", children: [{ ...record.children[0], status: "succeeded", sessionFile }] });
			params = { action: "resume", runId: record.runId, followUp: task.task };
		}
		execution = tool.execute("cancel-probe", { action: "launch", ...params }, controller.signal, undefined, { cwd, hasUI: false, sessionManager }).catch((error: unknown) => error);
		const mid = await waitFor(() => {
			const record = store.list()[0];
			if (mode === "resume") return Math.abs(sessionManager.getUsageTotals({ includeExternalUsage: true }).cost - 0.01) < 1e-9 ? record : undefined;
			return record?.children[0]?.usage?.turns === (retry ? 3 : 1) ? record : undefined;
		});
		assertCost(sessionManager.getUsageTotals({ includeExternalUsage: true }).cost, retry ? 0.04 : 0.01, "streaming usage before cancellation");
		const pid = Number(readFileSync(join(cwd, "pid"), "utf8"));
		controller.abort();
		const result = await execution;
		const final = await waitFor(() => { const record = store.get(mid.runId); return record && record.status !== "running" ? record : undefined; });
		const expected = retry ? 0.06 : 0.03;
		if (mode === "resume") {
			assert.equal(final.status, "succeeded", "resuming a completed run must not rewrite its prior status");
			assert.equal(result.isError, true);
			assert.match(result.content[0].text, /aborted/);
		} else {
			assert.equal(final.status, "interrupted");
			assert.equal(final.children[0].status, "interrupted");
			assert.equal(final.children[0].stopReason, "aborted");
			assert.notEqual(final.children[0].exitCode, 0);
			assertCost(final.children[0].usage!.cost, expected, "persisted interrupted child's full reported cost");
			assert.equal(final.children[0].usage!.turns, retry ? 4 : 2);
			assert.equal(final.children[0].usage!.input, retry ? 400 : 200);
		}
		assertCost(sessionManager.getUsageTotals({ includeExternalUsage: true }).cost, expected, "parent total");
		assertCost(SessionManager.open(originalFile).getUsageTotals({ includeExternalUsage: true }).cost, expected, "reopened parent total");
		assert.equal(result instanceof Error, false, "return authoritative interrupted result instead of losing usage in a thrown error");
		assert.equal(result.details.results[0].stopReason, "aborted");
		assertCost(result.details.results[0].usage.cost, expected, "card result total");
		assert.equal(readFileSync(join(cwd, "attempt-count"), "utf8"), retry ? "2" : "1", "no new attempt or chain step after cancellation");
		assert.throws(() => process.kill(pid, 0), (error: any) => error.code === "ESRCH", "child process is reaped");
	});
}


for (const mode of ["single", "parallel-aborted", "detached-aborted", "single-failed", "single-capture-cancel", "parallel-capture-cancel", "single-merge-check-cancel", "single-success"] as const) {
	const childAbort = mode === "parallel-aborted" || mode === "detached-aborted";
	const cancelCapture = mode.endsWith("capture-cancel");
	const cancelCheck = mode === "single-merge-check-cancel";
	const finishChild = cancelCapture || cancelCheck || mode === "single-failed" || mode === "single-success";
	const isolatedTestName = `isolated child outcome preserves correct parent edits and paid usage: ${mode}`;
	test(isolatedTestName, {
		skip: process.platform === "win32" ? "SIGTERM flush fixture requires POSIX signal delivery" : false,
	}, async t => {
		const testRoot = fileURLToPath(new URL("../../../../../", import.meta.url));
		const compiled = basename(testRoot) === "dist-test";
		const repoRoot = compiled ? dirname(testRoot) : testRoot;
		if (compiled) {
			// The compiled-suite resolver redirects CommonJS package paths that
			// production jiti resolves itself. Run this one production-loader
			// regression in its own source worker, outside that conflicting hook.
			const childEnv = { ...process.env };
			// A nested test command needs its own harness rather than the parent
			// worker's test protocol context.
			delete childEnv.NODE_TEST_CONTEXT;
			const child = spawnSync(process.execPath, [
				"--import", join(repoRoot, "src/resources/extensions/gsd/tests/resolve-ts.mjs"),
				"--experimental-strip-types", "--test", "--test-reporter=tap",
				`--test-name-pattern=^${isolatedTestName}$`,
				join(repoRoot, "src/resources/extensions/subagent/tests/cancelled-usage.test.ts"),
			], { cwd: repoRoot, env: childEnv, encoding: "utf8", timeout: 120000 });
			assert.ifError(child.error);
			assert.equal(child.status, 0, child.stdout + child.stderr);
			assert.match(child.stdout, /# tests 1\b/);
			assert.match(child.stdout, /# pass 1\b/);
			assert.match(child.stdout, /# skipped 0\b/);
			return;
		}
		const dir = mkdtempSync(join(tmpdir(), "gsd-cancel-isolated-"));
		const cwd = join(dir, "repo");
		const agentDir = join(dir, "agent");
		const isolatedEnvKeys = [...envKeys, "GSD_HOME", "FIXTURE_CANCEL_EDIT_FILE", "FIXTURE_CHILD_ABORT", "FIXTURE_CHILD_FINISH", "PATH", "FIXTURE_REAL_GIT", "FIXTURE_GIT_PAUSE"] as const;
		const saved = new Map(isolatedEnvKeys.map(key => [key, process.env[key]]));
		const controller = new AbortController();
		let execution: Promise<any> | undefined;
		t.after(async () => {
			try {
				controller.abort();
				// Detached execution has no turn signal. Release the fixture and
				// wait for its terminal record before deleting the test directory.
				if ((childAbort || finishChild) && execution) writeFileSync(join(dir, "child-abort-now"), "1");
				if (cancelCapture || cancelCheck) writeFileSync(join(dir, "git-release"), "1");
				await execution?.catch(() => undefined);
				if (mode === "detached-aborted" && execution) {
					const cleanupStore = new SubagentRunStore(join(agentDir, "subagent-runs"));
					await waitFor(() => { const record = cleanupStore.list()[0]; return record && record.status !== "running" ? true : undefined; });
				}
				rmSync(dir, { recursive: true, force: true });
			} finally {
				for (const [key, value] of saved) {
					if (value === undefined) delete process.env[key]; else process.env[key] = value;
				}
			}
		});
		mkdirSync(cwd);
		mkdirSync(agentDir);
		process.env.GSD_CODING_AGENT_DIR = agentDir;
		process.env.GSD_HOME = join(dir, "gsd-home");
		process.env.GSD_BIN_PATH = fixture;
		process.env.FIXTURE_CANCELLATION_DIR = dir;
		process.env.FIXTURE_CANCEL_EDIT_FILE = "tracked.txt";
		delete process.env.FIXTURE_CANCEL_RETRY;
		if (childAbort) process.env.FIXTURE_CHILD_ABORT = "1"; else delete process.env.FIXTURE_CHILD_ABORT;
		if (finishChild) process.env.FIXTURE_CHILD_FINISH = mode === "single-failed" ? "error" : "stop"; else delete process.env.FIXTURE_CHILD_FINISH;
		if (cancelCapture || cancelCheck) {
			// Pause exactly at the real Git delta capture or dry-run. No sleeps
			// for race timing and no mocking the production isolation or merge.
			const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
			const bin = join(dir, "bin");
			mkdirSync(bin);
			const wrapper = join(bin, "git");
			writeFileSync(wrapper, `#!/bin/sh
set -eu
if { [ "$FIXTURE_GIT_PAUSE" = capture ] && [ "\${1:-}" = diff ] && [ "\${2:-}" = --cached ] && [ "\${3:-}" = --binary ] && [ "\${4:-}" = HEAD ]; } || { [ "$FIXTURE_GIT_PAUSE" = check ] && [ "\${1:-}" = apply ] && [ "\${2:-}" = --check ]; }; then
  : > "$FIXTURE_CANCELLATION_DIR/git-paused"
  i=0
  while [ ! -f "$FIXTURE_CANCELLATION_DIR/git-release" ]; do
    i=$((i + 1)); [ "$i" -lt 500 ] || exit 99; sleep 0.02
  done
fi
exec "$FIXTURE_REAL_GIT" "$@"
`);
			chmodSync(wrapper, 0o755);
			process.env.FIXTURE_REAL_GIT = realGit;
			process.env.FIXTURE_GIT_PAUSE = cancelCapture ? "capture" : "check";
			process.env.PATH = `${bin}:${process.env.PATH}`;
		}
		writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ taskIsolation: { mode: "worktree" } }));
		mkdirSync(join(cwd, ".gsd", "agents"), { recursive: true });
		writeFileSync(join(cwd, ".gsd", "agents", "fixture.md"), "---\nname: fixture\ndescription: synthetic isolated cancellation\n---\n");
		writeFileSync(join(cwd, "tracked.txt"), "original parent content\n");
		const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
		git("init", "--quiet");
		git("config", "user.name", "Synthetic Fixture");
		git("config", "user.email", "fixture@example.invalid");
		git("config", "commit.gpgsign", "false");
		git("add", ".");
		git("commit", "--quiet", "-m", "synthetic seed");

		// The production extension loader supplies the runtime's jiti module
		// resolution, including CommonJS settings reads in the isolation backend.
		// Load the shipped TypeScript extension through that source runtime
		// rather than mocking createIsolation or merging.
		const { importExtensionModule } = await import("@gsd/pi-coding-agent/core/extensions/loader.js");
		const runtime = await importExtensionModule<{ default: typeof subagentExtension }>(import.meta.url, "../index.ts");
		let tool: any;
		runtime.default({
			on() {}, registerCommand() {}, registerTool(def: any) { tool = def; }, sendMessage() { return Promise.resolve(); },
		} as any);
		assert.ok(tool);
		const store = new SubagentRunStore(join(agentDir, "subagent-runs"));
		const sessionManager = SessionManager.create(cwd, join(dir, "sessions"));
		sessionManager.appendMessage({ role: "user", content: "synthetic parent", timestamp: 0 });
		sessionManager.appendMessage({
			role: "assistant", content: [{ type: "text", text: "synthetic parent response" }],
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			api: "openai-responses", provider: "openai", model: "synthetic", stopReason: "stop", timestamp: 1,
		});
		const originalFile = sessionManager.getSessionFile()!;
		const task = { agent: "fixture", task: "edit tracked file then wait" };
		const params = mode.startsWith("parallel-") ? { tasks: [task] } : { ...task, background: mode === "detached-aborted" };
		execution = tool.execute("isolated-cancel", { action: "launch", isolated: true, ...params },
			controller.signal, undefined, { cwd, hasUI: false, sessionManager });
		const mid = await waitFor(() => {
			const record = store.list()[0];
			return record?.children[0]?.usage?.turns === 1 && existsSync(join(dir, "child-cwd")) ? record : undefined;
		});
		const worktree = readFileSync(join(dir, "child-cwd"), "utf8");
		assert.notEqual(worktree, realpathSync(cwd), "fixture really executes inside another worktree");
		assert.ok(git("worktree", "list", "--porcelain").includes(worktree), "real git worktree must exist while child is active");
		assert.equal(readFileSync(join(worktree, "tracked.txt"), "utf8"), "partial isolated child edit\n");
		assert.equal(readFileSync(join(cwd, "tracked.txt"), "utf8"), "original parent content\n");
		const pid = Number(readFileSync(join(dir, "pid"), "utf8"));
		if (childAbort || finishChild) writeFileSync(join(dir, "child-abort-now"), "1"); else controller.abort();
		if (cancelCapture || cancelCheck) {
			await waitFor(() => existsSync(join(dir, "git-paused")) ? true : undefined);
			assert.throws(() => process.kill(pid, 0), (error: any) => error.code === "ESRCH", "child already reaped at capture/merge boundary");
			controller.abort();
			writeFileSync(join(dir, "git-release"), "1");
		}
		const result = await execution;
		const final = await waitFor(() => {
			const record = store.get(mid.runId);
			return record && record.status !== "running" ? record : undefined;
		});
		if (mode === "single-failed" || mode === "single-success") {
			const success = mode === "single-success";
			assert.equal(final.status, success ? "succeeded" : "failed");
			assert.equal(final.children[0].stopReason, success ? "stop" : "error");
			assert.equal(readFileSync(join(cwd, "tracked.txt"), "utf8"), success ? "partial isolated child edit\n" : "original parent content\n", "only successful child changes merge");
			assert.equal(!!result.details.results[0].mergeResult, success);
			assertCost(final.children[0].usage!.cost, 0.03, "paid usage survives completion/failure");
			assert.equal(existsSync(worktree), false);
			return;
		}
		assert.equal(readFileSync(join(cwd, "tracked.txt"), "utf8"), "original parent content\n", "partial cancelled edit must not merge");
		if (mode.startsWith("single")) assert.equal(result.isError, true);
		if (mode.startsWith("parallel-")) {
			assert.match(result.content[0].text, /Parallel: 0\/1 succeeded/);
			assert.match(result.content[0].text, /failed/);
		}
		assert.equal(final.status, "interrupted");
		assert.equal(final.children[0].stopReason, "aborted");
		assertCost(final.children[0].usage!.cost, 0.03, "persisted interrupted worktree cost");
		if (mode !== "detached-aborted") {
			assertCost(result.details.results[0].usage.cost, 0.03, "returned interrupted card cost");
			assert.equal(result.details.results[0].mergeResult, undefined);
		}
		assertCost(SessionManager.open(originalFile).getUsageTotals({ includeExternalUsage: true }).cost, 0.03, "reopened parent cost");
		assert.equal(git("diff", "--", "tracked.txt"), "", "parent tracked file remains unchanged");
		assert.equal(final.children[0].merge, undefined);
		assert.equal(readFileSync(join(dir, "attempt-count"), "utf8"), "1", "an interrupted child is never retried");
		assert.equal(existsSync(worktree), false, "cancelled worktree directory is cleaned");
		assert.ok(!git("worktree", "list", "--porcelain").includes(worktree), "cancelled worktree registration is cleaned");
		assert.throws(() => process.kill(pid, 0), (error: any) => error.code === "ESRCH", "isolated child process is reaped");
	});
}
