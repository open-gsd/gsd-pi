import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
	}, async () => {
		const cwd = mkdtempSync(join(tmpdir(), "gsd-cancelled-usage-"));
		const saved = new Map(envKeys.map(key => [key, process.env[key]]));
		process.env.GSD_CODING_AGENT_DIR = cwd;
		process.env.GSD_BIN_PATH = fixture;
		process.env.FIXTURE_CANCELLATION_DIR = cwd;
		const retry = mode === "parallel-retry";
		if (retry) process.env.FIXTURE_CANCEL_RETRY = "1"; else delete process.env.FIXTURE_CANCEL_RETRY;
		const store = new SubagentRunStore();
		const controller = new AbortController();
		let execution: Promise<any> | undefined;
		try {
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
		} finally {
			controller.abort(); await execution?.catch(() => undefined);
			resetWorkerRegistry(); rmSync(cwd, { recursive: true, force: true });
			for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
		}
	});
}
