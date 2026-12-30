import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SessionManager } from "../../../../../packages/pi-coding-agent/src/core/session-manager.ts";
import subagentExtension from "../index.js";
import { SubagentRunStore } from "../run-store.js";
import { resetWorkerRegistry } from "../worker-registry.js";
import { decideProjectTrust } from "../../../shared/project-trust.js";

const fixture = fileURLToPath(new URL("./fixtures/emits-usage.cjs", import.meta.url));
const envKeys = ["GSD_CODING_AGENT_DIR", "GSD_BIN_PATH", "FIXTURE_GATE_DIR", "FIXTURE_FAIL_ONCE_DIR"] as const;
async function waitFor<T>(probe: () => T | undefined, timeoutMs = 10000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = probe();
    if (result !== undefined) return result;
    if (Date.now() > deadline) throw new Error("fanout usage fixture timed out");
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
const assertCost = (actual: number, expected: number, message: string) => assert.ok(Math.abs(actual - expected) < 1e-9, `${message}: expected ${expected}, got ${actual}`);

for (const mode of ["queued-after-switch", "retry-after-switch", "same-session-resume"] as const) {
  test(`detached fanout preserves parent usage ownership: ${mode}`, async t => {
    const cwd = mkdtempSync(join(tmpdir(), "gsd-fanout-owner-"));
    const saved = new Map(envKeys.map(key => [key, process.env[key]]));
    const store = new SubagentRunStore(join(cwd, "subagent-runs"));
    let execution: Promise<any> | undefined;
    t.after(async () => {
      try {
        writeFileSync(join(cwd, "release-all"), "");
        await execution?.catch(() => undefined);
        // Detached execution resolves before its children. Do not remove their
        // files, or restore their launch environment, while the run is active.
        await waitFor(() => store.list().every(record => record.status !== "running") ? true : undefined, 30000);
        resetWorkerRegistry();
        rmSync(cwd, { recursive: true, force: true });
      } finally {
        for (const [key, value] of saved) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
      }
    });
    process.env.GSD_CODING_AGENT_DIR = cwd;
    process.env.GSD_BIN_PATH = fixture;
    process.env.FIXTURE_GATE_DIR = cwd;
    const retry = mode === "retry-after-switch";
    if (retry) {
      process.env.FIXTURE_FAIL_ONCE_DIR = join(cwd, "retry");
      mkdirSync(process.env.FIXTURE_FAIL_ONCE_DIR);
    } else delete process.env.FIXTURE_FAIL_ONCE_DIR;
    // GSD uses the agents of a project only when the user trusts it.
    decideProjectTrust({ folder: cwd, agentDir: cwd, flag: true });
    mkdirSync(join(cwd, ".gsd", "agents"), { recursive: true });
    writeFileSync(join(cwd, ".gsd", "agents", "fixture.md"), "---\nname: fixture\ndescription: controlled usage fixture\n---\n");
    resetWorkerRegistry();
    let tool: any;
    subagentExtension({
      on() {}, registerCommand() {}, registerTool(def: any) { tool = def; }, sendMessage() { return Promise.resolve(); },
    } as any);
    const sessionManager = SessionManager.create(cwd, join(cwd, "sessions"));
    sessionManager.appendMessage({ role: "user", content: "synthetic parent", timestamp: 0 });
    sessionManager.appendMessage({ role: "assistant", content: [{ type: "text", text: "synthetic parent answer" }],
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      api: "openai-responses", provider: "openai", model: "synthetic", stopReason: "stop", timestamp: 1 });
    const originalFile = sessionManager.getSessionFile()!;
    const originalId = sessionManager.getSessionId();
    const tasks = Array.from({ length: retry ? 1 : 5 }, (_, i) => ({ agent: "fixture", task: `slot-${i + 1} synthetic test` }));
    execution = tool.execute("owner-probe", { action: "launch", background: true, tasks }, undefined, undefined, { cwd, hasUI: false, sessionManager });
    await execution;
    const mid = await waitFor(() => {
      const record = store.list()[0];
      return record?.children.slice(0, retry ? 1 : 4).every(child => child.usage?.turns === 1) ? record : undefined;
    });
    const priorCost = retry ? 0.01 : 0.04;
    assertCost(sessionManager.getUsageTotals({ includeExternalUsage: true }).cost, priorCost, "initial child usage");
    if (!retry) assert.equal(existsSync(join(cwd, "attempt-5")), false, "fifth process has not started yet");
    if (mode === "same-session-resume") {
      sessionManager.setSessionFile(originalFile);
      assert.equal(sessionManager.getSessionId(), originalId);
      assertCost(sessionManager.getUsageTotals({ includeExternalUsage: true }).cost, priorCost, "resumed high-water");
    } else {
      sessionManager.newSession();
      assert.notEqual(sessionManager.getSessionId(), originalId);
      assert.equal(sessionManager.getUsageTotals({ includeExternalUsage: true }).cost, 0);
    }
    writeFileSync(join(cwd, "release-all"), "");
    const final = await waitFor(() => { const record = store.get(mid.runId); return record?.status === "succeeded" ? record : undefined; });
    const total = retry ? 0.06 : 0.15;
    assertCost(final.children.reduce((sum, child) => sum + (child.usage?.cost ?? 0), 0), total, "durable run cost includes all attempts");
    if (retry) assert.equal(readFileSync(join(cwd, "attempt-1"), "utf8"), "2", "retry really launched after switch");
    if (mode === "same-session-resume") {
      assertCost(sessionManager.getUsageTotals({ includeExternalUsage: true }).cost, total, "same session keeps all new usage");
      assertCost(SessionManager.open(originalFile).getUsageTotals({ includeExternalUsage: true }).cost, total, "restart restores completed total");
    } else {
      assert.equal(sessionManager.getUsageTotals({ includeExternalUsage: true }).cost, 0, "old batch must never bill successor session, even for newly started slots or attempts");
      assertCost(SessionManager.open(originalFile).getUsageTotals({ includeExternalUsage: true }).cost, priorCost, "original persisted prior usage remains intact");
    }
  });
}
