import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { initTheme } from "@gsd/pi-coding-agent";
import { SessionManager } from "../../../../../packages/pi-coding-agent/src/core/session-manager.ts";
import subagentExtension from "../index.js";
import { SubagentRunStore } from "../run-store.js";
import { getActiveWorkers, resetWorkerRegistry } from "../worker-registry.js";

const fixture = fileURLToPath(new URL("./fixtures/gated-fanout.cjs", import.meta.url));
const theme = { fg: (_role: string, text: string) => text, bold: (text: string) => text };
async function waitFor<T>(probe: () => T | undefined): Promise<T> {
  const deadline = Date.now() + 10000;
  for (;;) {
    const result = probe();
    if (result !== undefined) return result;
    if (Date.now() > deadline) throw new Error("fanout fixture timed out");
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

for (const { background, firstUpdateThrows } of [
  { background: true, firstUpdateThrows: false },
  { background: false, firstUpdateThrows: false },
  { background: false, firstUpdateThrows: true },
]) {
  const name = firstUpdateThrows
    ? "foreground progress observer failure does not strand a registered worker"
    : `five ${background ? "detached" : "foreground"} slots expose four running and one queued until a slot opens`;
  test(name, async (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "gsd-fanout-queue-"));
    const savedAgentDir = process.env.GSD_CODING_AGENT_DIR;
    const savedBin = process.env.GSD_BIN_PATH;
    let execution: Promise<any> | undefined;
    const sent: any[] = [];
    const store = new SubagentRunStore(join(cwd, "subagent-runs"));
    t.after(async () => {
      try {
        // Release stdout and exit gates, including slots not yet started.
        writeFileSync(join(cwd, "release-all"), "");
        await execution?.catch(() => undefined);
        if (background && execution) {
          // The launch promise resolves before detached work finishes. Wait for
          // the terminal snapshot and its completion wake before cleanup.
          await waitFor(() => store.list().every(record => record.status !== "running")
            && (store.list().length === 0 || sent.length > 0) ? true : undefined);
        }
      } finally {
        if (savedAgentDir === undefined) delete process.env.GSD_CODING_AGENT_DIR; else process.env.GSD_CODING_AGENT_DIR = savedAgentDir;
        if (savedBin === undefined) delete process.env.GSD_BIN_PATH; else process.env.GSD_BIN_PATH = savedBin;
        resetWorkerRegistry();
        rmSync(cwd, { recursive: true, force: true });
      }
    });
    process.env.GSD_CODING_AGENT_DIR = cwd;
    process.env.GSD_BIN_PATH = fixture;
    mkdirSync(join(cwd, ".gsd", "agents"), { recursive: true });
    writeFileSync(join(cwd, ".gsd", "agents", "fixture.md"), "---\nname: fixture\ndescription: controlled local fixture\n---\n");
    resetWorkerRegistry(); initTheme("dark", false);
    let tool: any; let latest: any; let updateCalls = 0;
    subagentExtension({
      on() {}, registerCommand() {}, registerTool(def: any) { tool = def; },
      sendMessage(message: any) { sent.push(message); return Promise.resolve(); },
    } as any);
    const sessionManager = SessionManager.inMemory(cwd);
    const tasks = Array.from({ length: firstUpdateThrows ? 1 : 5 }, (_, i) => ({ agent: "fixture", task: `slot-${i + 1} full task description retained in the live observation`, model: "requested-model" }));
    if (firstUpdateThrows) writeFileSync(join(cwd, "release-all"), "");
    execution = tool.execute("queue-probe", { action: "launch", background, tasks }, undefined,
      (partial: any) => {
        updateCalls++;
        if (firstUpdateThrows && updateCalls === 1) throw new Error("progress observer failed");
        latest = structuredClone(partial);
      }, { cwd, hasUI: true, sessionManager });
    if (firstUpdateThrows) {
      // Capture the rejection so the original bug reports the stranded worker
      // itself, rather than producing a misleading test timeout.
      const outcome = await execution!.then(result => ({ result }), error => ({ error }));
      assert.deepEqual(getActiveWorkers().map(worker => worker.status), ["completed"]);
      assert.equal("error" in outcome, false);
      assert.notEqual("result" in outcome && outcome.result.isError, true);
      assert.equal(store.list()[0]?.status, "succeeded");
      assert.ok(updateCalls > 1, "later progress updates still reach the observer");
      return;
    }
    if (background) await execution;
    // Observe all four claimed slots while their real child processes are
    // alive but deliberately silent. A provider event would independently
    // replace the queued placeholder, masking a missing scheduler promotion.
    const silent = await waitFor(() => {
      return [1, 2, 3, 4].every(slot => existsSync(join(cwd, `started-${slot}`))) ? store.list()[0] : undefined;
    });
    assert.deepEqual(silent.children.map(child => child.status), ["running", "running", "running", "running", "queued"]);
    assert.ok(silent.children.every(child => (child.usage?.turns ?? 0) === 0), "no provider event has been emitted");
    assert.equal(existsSync(join(cwd, "started-5")), false);
    if (!background) {
      assert.match(latest.content[0].text, /4 running, 1 queued/);
      for (const expanded of [true, false]) {
        const text = tool.renderResult(latest, { expanded }, theme).render(400).join("\n");
        assert.match(text, /4 running, 1 queued/);
        assert.equal((text.match(/\(running\.\.\.\)/g) ?? []).length, 4);
        assert.match(text, /5 pending usage/);
      }
    }
    for (let slot = 1; slot <= 4; slot++) writeFileSync(join(cwd, `allow-stdout-${slot}`), "");
    const mid = await waitFor(() => {
      const record = store.list()[0];
      return record?.children.slice(0, 4).every(child => child.usage?.turns === 1) ? record : undefined;
    });
    assert.equal(getActiveWorkers().filter(worker => worker.status === "running").length, 4);
    assert.equal(existsSync(join(cwd, "started-5")), false, "fifth child has no process yet");
    assert.deepEqual(mid.children.map(child => child.status), ["running", "running", "running", "running", "queued"]);
    assert.equal(mid.children[4].pid, undefined);
    assert.equal(mid.children[4].startedAt, undefined);
    assert.equal(mid.children[4].completedAt, undefined);
    const status = await tool.execute("queue-status", { action: "status", runId: mid.runId }, undefined, undefined, { cwd, hasUI: false, sessionManager });
    assert.match(status.content[0].text, /\[queued\]/);
    if (!background) {
      assert.match(latest.content[0].text, /4 running, 1 queued/);
      for (const expanded of [true, false]) {
        const text = tool.renderResult(latest, { expanded }, theme).render(400).join("\n");
        assert.match(text, /4 running, 1 queued/);
        assert.match(text, /\(queued[^)]*\)/);
        assert.match(text, /\$0\.0400/);
      }
    }
    writeFileSync(join(cwd, "release-1"), "");
    // The scheduler must promote the fifth slot when the first exits,
    // not when the fifth provider eventually emits an event.
    const fifthSilent = await waitFor(() => {
      return existsSync(join(cwd, "started-5")) ? (store.get(mid.runId) ?? undefined) : undefined;
    });
    assert.deepEqual(fifthSilent.children.map(child => child.status), ["succeeded", "running", "running", "running", "running"]);
    assert.equal(fifthSilent.children[4].usage?.turns ?? 0, 0);
    assert.equal(fifthSilent.children[4].completedAt, undefined);
    if (!background) {
      assert.match(latest.content[0].text, /1\/5 done, 4 running/);
      assert.doesNotMatch(latest.content[0].text, /queued/);
      for (const expanded of [true, false]) {
        const text = tool.renderResult(latest, { expanded }, theme).render(400).join("\n");
        assert.doesNotMatch(text, /\(queued/);
        assert.match(text, /\(running\.\.\.\)/);
        assert.match(text, /1 pending usage/);
      }
    }
    writeFileSync(join(cwd, "allow-stdout-5"), "");
    const next = await waitFor(() => {
      const record = store.get(mid.runId);
      return record?.children[4].usage?.turns === 1 ? record : undefined;
    });
    assert.deepEqual(next.children.map(child => child.status), ["succeeded", "running", "running", "running", "running"]);
    writeFileSync(join(cwd, "release-all"), "");
    const final = await waitFor(() => { const record = store.get(mid.runId); return record?.status === "succeeded" ? record : undefined; });
    assert.equal(final.children.filter(child => child.status === "succeeded").length, 5);
    const result = await execution;
    assert.notEqual(result.isError, true);
    assert.equal(getActiveWorkers().filter(worker => worker.status === "running").length, 0,
      "registered workers must settle even if the progress observer throws");
    if (background) {
      await waitFor(() => sent.length === 1 ? true : undefined);
      assert.match(sent[0].content, /5 succeeded/);
    }
    const finalCost = final.children.reduce((sum, child) => sum + (child.usage?.cost ?? 0), 0);
    assert.ok(Math.abs(finalCost - 0.15) < 1e-9);
    assert.ok(Math.abs(sessionManager.getUsageTotals({ includeExternalUsage: true }).cost - finalCost) < 1e-9);
  });
}
