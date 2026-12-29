import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import test, { type TestContext } from "node:test";

type RecordEvent = { type: string; id?: string; command?: string; success?: boolean; aborted?: boolean; willRetry?: boolean; message?: { role: string; customType?: string }; data?: { isStreaming?: boolean; isCompacting?: boolean; retryInProgress?: boolean; pendingMessageCount?: number } };

async function fixture(t: TestContext, version: 1 | 2) {
  const home = mkdtempSync(join(tmpdir(), "gsd-agent-settled-rpc-"));
  const cwd = join(home, "project");
  const agentDir = join(home, ".gsd", "agent");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(join(cwd, ".gsd"), { recursive: true });
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({
    retry: { enabled: true, maxRetries: 1, baseDelayMs: 2000, provider: { maxRetries: 0 } },
    compaction: { enabled: false },
  }));
  const extension = join(home, "fixture.mjs");
  writeFileSync(extension, `export default function(pi) {
    pi.registerCommand("handled-fixture", { description: "Fixture no run", handler() { pi.sendMessage({ customType: "handled-fixture", content: "Handled", display: false }); } });
    pi.registerCommand("trigger-fixture", { description: "Fixture extension-triggered run", handler() { pi.sendUserMessage("fixture-extension-run"); } });
  }`);
  let requests = 0;
  let scenario: "ok" | "retry" | "queue" = "ok";
  let held: (() => void) | undefined;
  let observedRequest: (() => void) | undefined;
  let holdNext = false;
  const server = createServer((req, res) => {
    req.resume();
    requests++;
    if (scenario === "retry") {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "server error" } }));
      return;
    }
    const reply = () => {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ id: "reply", model: "script", choices: [{ index: 0, delta: { content: "OK" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
    };
    if (scenario === "queue" && holdNext) {
      holdNext = false;
      held = reply;
      observedRequest?.();
    } else reply();
  });
  await once(server.listen(0, "127.0.0.1"), "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: { local: {
    baseUrl: `http://127.0.0.1:${address.port}/v1`, api: "openai-completions", apiKey: "fixture",
    models: [{ id: "script", name: "Script", contextWindow: 128000, maxTokens: 4096 }],
  } } }));
  const child = spawn(process.execPath, [resolve("dist/bootstrap.js"), "--mode", "rpc", "--no-session", "--model", "local/script", "--extension", extension], {
    cwd, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home,
      TMPDIR: home, TMP: home, TEMP: home, GSD_HOME: join(home, ".gsd"), GSD_RTK_DISABLED: "1", GIT_CEILING_DIRECTORIES: home },
  });
  let stderr = "";
  child.stderr.on("data", chunk => { stderr += chunk; });
  const closed = once(child, "close");
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await closed;
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(home, { recursive: true, force: true });
  });
  const records: RecordEvent[] = [];
  let notify: (() => void) | undefined;
  let parseFailure: unknown;
  createInterface({ input: child.stdout }).on("line", line => {
    try { records.push(JSON.parse(line)); } catch (error) { parseFailure = error; }
    notify?.();
  });
  child.once("close", () => notify?.());
  async function wait(predicate: (event: RecordEvent) => boolean, from = 0): Promise<RecordEvent> {
    const expiry = Date.now() + 15_000;
    while (true) {
      if (parseFailure) throw parseFailure;
      const match = records.slice(from).find(predicate);
      if (match) return match;
      assert.equal(child.exitCode, null, stderr);
      assert.ok(Date.now() < expiry, `RPC event not observed; received ${records.map(e => e.type).join(", ")}`);
      await new Promise<void>(resolve => {
        const timeout = setTimeout(() => { notify = undefined; resolve(); }, Math.min(100, Math.max(1, expiry - Date.now())));
        notify = () => { clearTimeout(timeout); notify = undefined; resolve(); };
      });
    }
  }
  let id = 0;
  function send(type: string, extra: Record<string, unknown> = {}) {
    const next = `command-${++id}`;
    child.stdin.write(JSON.stringify({ type, id: next, ...extra }) + "\n");
    return next;
  }
  async function command(type: string, extra: Record<string, unknown> = {}) {
    const commandId = send(type, extra);
    const response = await wait(event => event.type === "response" && event.id === commandId);
    assert.equal(response.success, true, `${type} failed`);
    return response;
  }
  if (version === 2) await command("init");
  await wait(event => event.type === "extensions_ready");
  const mark = () => records.length;
  const settlement = (from: number) => wait(event => event.type === "agent_settled", from);
  async function idle() {
    const result = await command("get_state");
    assert.deepEqual([result.data?.isStreaming, result.data?.isCompacting, result.data?.retryInProgress, result.data?.pendingMessageCount], [false, false, false, 0]);
  }
  return { records, wait, command, mark, settlement, idle, requests: () => requests, retry: () => { scenario = "retry"; }, ok: () => { scenario = "ok"; },
    queue: () => { scenario = "queue"; holdNext = true; return new Promise<void>(resolve => { observedRequest = resolve; }); },
    release: () => { assert.ok(held); held(); held = undefined; } };
}

function settlements(records: RecordEvent[], from: number) {
  return records.slice(from).filter(event => event.type === "agent_settled").map(event => event.aborted);
}

test("real v1 RPC reports exactly one logical settlement, including cancelled retry, queued and extension-triggered work", { timeout: 60_000 }, async t => {
  const h = await fixture(t, 1);
  let from = h.mark();
  await h.command("prompt", { message: "Reply OK" });
  assert.equal((await h.settlement(from)).aborted, false);
  await h.idle();
  assert.deepEqual(settlements(h.records, from), [false]);
  assert.equal(h.requests(), 1);

  from = h.mark();
  h.retry();
  await h.command("prompt", { message: "Retry fixture" });
  await h.wait(event => event.type === "auto_retry_start", from);
  await h.command("abort");
  assert.equal((await h.settlement(from)).aborted, true);
  await h.idle();
  assert.deepEqual(h.records.slice(from).filter(e => e.type === "agent_end").map(e => e.willRetry), [true]);
  assert.deepEqual(settlements(h.records, from), [true]);
  assert.equal(h.requests(), 2);

  from = h.mark();
  const held = h.queue();
  await h.command("prompt", { message: "Queued fixture" });
  await held;
  await h.command("follow_up", { message: "Follow up fixture" });
  h.release();
  assert.equal((await h.settlement(from)).aborted, false);
  await h.idle();
  assert.deepEqual(settlements(h.records, from), [false]);
  assert.equal(h.requests(), 4);

  // Owner replacement must cancel and drain retry work before the new
  // session can accept an independent prompt; no stale settlement follows.
  from = h.mark();
  h.retry();
  await h.command("prompt", { message: "Owner transition fixture" });
  await h.wait(event => event.type === "auto_retry_start", from);
  await h.command("new_session");
  assert.equal((await h.settlement(from)).aborted, true);
  await h.idle();
  assert.deepEqual(settlements(h.records, from), [true]);
  assert.equal(h.requests(), 5);

  from = h.mark();
  h.ok();
  const invalid = await h.command("prompt", { message: null });
  await h.wait(e => e.type === "response" && e.id === invalid.id && e.success === false, from);
  await h.idle();
  assert.deepEqual(settlements(h.records, from), []);
  assert.equal(h.requests(), 5);

  from = h.mark();
  await h.command("prompt", { message: "/handled-fixture" });
  await h.wait(event => event.type === "message_end" && event.message?.customType === "handled-fixture", from);
  await h.idle();
  assert.deepEqual(settlements(h.records, from), []);
  assert.equal(h.requests(), 5);

  from = h.mark();
  await h.command("prompt", { message: "/trigger-fixture" });
  assert.equal((await h.settlement(from)).aborted, false);
  await h.idle();
  assert.deepEqual(settlements(h.records, from), [false]);
  assert.equal(h.requests(), 6);
});

test("real v2 RPC forwards agent_settled through normal subscription filtering", { timeout: 60_000 }, async t => {
  const h = await fixture(t, 2);
  await h.command("subscribe", { events: ["agent_settled"] });
  let from = h.mark();
  await h.command("prompt", { message: "Filtered fixture" });
  assert.equal((await h.settlement(from)).aborted, false);
  await h.idle();
  assert.deepEqual(settlements(h.records, from), [false]);
  assert.equal(h.records.slice(from).some(e => e.type === "agent_end"), false);
  await h.command("subscribe", { events: ["agent_end"] });
  from = h.mark();
  await h.command("prompt", { message: "Excluded fixture" });
  await h.wait(event => event.type === "agent_end", from);
  // Re-enable settlement only via a new subscription after the preceding run
  // has had its idle observation. Do not rely on an arbitrary fixed delay.
  for (let i = 0; i < 50; i++) {
    const response = await h.command("get_state");
    if (!response.data?.isStreaming && !response.data?.isCompacting && !response.data?.retryInProgress) break;
    await new Promise<void>(resolve => setTimeout(resolve, 10));
  }
  assert.deepEqual(settlements(h.records, from), []);
  assert.equal(h.requests(), 2);
});
