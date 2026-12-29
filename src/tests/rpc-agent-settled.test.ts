import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";

const filter = ["cost_update", "execution_complete", "agent_end", "auto_retry_start", "auto_retry_end", "agent_settled"];

for (const mode of ["rpc v1", "rpc v2", "json"]) {
  const json = mode === "json";
  const v2 = mode === "rpc v2";
  for (const scenario of ["normal", "retry", "abort", "follow_up"]) {
    test(`${mode} settles once after ${scenario}`, async t => {
      const home = mkdtempSync(join(tmpdir(), "gsd-settled-"));
      t.after(() => rmSync(home, { recursive: true, force: true }));
      const agent = join(home, ".gsd", "agent");
      const cwd = join(home, "project");
      mkdirSync(agent, { recursive: true });
      mkdirSync(join(cwd, ".gsd"), { recursive: true });

      const abort = scenario === "abort";
      const followUp = scenario === "follow_up";
      let requests = 0;
      let finishFirst!: () => void;
      const server = createServer((req, res) => {
        req.resume();
        requests++;
        if (requests === 1 && (abort || scenario === "retry")) {
          res.writeHead(503, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: { message: "503 unavailable" } }));
          return;
        }
        const reply = () => {
          const choices = [{ index: 0, delta: { content: "done" }, finish_reason: "stop" }];
          res.writeHead(200, { "Content-Type": "text/event-stream" });
          res.end(`data: ${JSON.stringify({ id: "reply", model: "script", choices })}\n\ndata: [DONE]\n\n`);
        };
        // Keep the model busy until the host has accepted the follow-up.
        if (!json && followUp && requests === 1) {
          finishFirst = reply;
          send("follow_up");
        } else reply();
      });
      await once(server.listen(0, "127.0.0.1"), "listening");
      t.after(() => { server.closeAllConnections(); server.close(); });
      const address = server.address();
      assert.ok(address && typeof address !== "string");
      writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { local: {
        baseUrl: `http://127.0.0.1:${address.port}/v1`, api: "openai-completions", apiKey: String(address.port),
        models: [{ id: "script", name: "Script", contextWindow: 128000, maxTokens: 4096 }],
      } } }));
      writeFileSync(join(agent, "settings.json"), JSON.stringify({
        retry: { enabled: true, maxRetries: 1, baseDelayMs: abort ? 10000 : 1, provider: { maxRetries: 0 } },
      }));

      const args = ["--no-session", "--model", "local/script", "--mode", json ? "json" : "rpc"];
      // JSON mode has no command channel. Use the public extension API to drive the session.
      if (json && (abort || followUp)) {
        const extension = join(home, "control.mjs");
        const action = abort
          ? 'pi.on("agent_end", (event, ctx) => { if (event.willRetry) setImmediate(() => ctx.abort()); });'
          : 'pi.on("agent_start", () => pi.sendUserMessage("next", { deliverAs: "followUp" }));';
        writeFileSync(extension, `export default function (pi) { ${action} }`);
        args.push("--extension", extension);
      }
      if (json) args.push("-p", "run");
      const child = spawn(process.execPath, [resolve("dist/loader.js"), ...args], {
        cwd, timeout: 60000,
        env: {
          PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home,
          TMPDIR: home, TMP: home, TEMP: home, GSD_HOME: join(home, ".gsd"), GSD_RTK_DISABLED: "1",
          GIT_CEILING_DIRECTORIES: home,
        },
      });
      t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill(); });
      const closed = once(child, "close");
      let stderr = "";
      child.stderr.on("data", chunk => { stderr += chunk; });
      function send(type: string) {
        child.stdin.write(JSON.stringify({ type, id: type, message: "run", events: filter }) + "\n");
      }
      if (json) child.stdin.end();
      const events: unknown[] = [];
      for await (const line of createInterface({ input: child.stdout })) {
        const event = JSON.parse(line);
        if (filter.includes(event.type)) {
          if (event.type === "agent_settled") events.push(event);
          else if (event.type === "agent_end") events.push(event.willRetry ? "end:retry" : "end");
          else events.push(event.type);
        }
        if (json) continue;
        if (v2) assert.notEqual(event.type, "turn_start");
        if (event.type === "extensions_ready") send(v2 ? "init" : "prompt");
        if (event.type === "response") {
          assert.equal(event.success, true, event.error);
          if (event.command === "init") send("subscribe");
          if (event.command === "subscribe") send("prompt");
          if (event.command === "follow_up") finishFirst();
          if (event.command === "get_state") send("shutdown");
        }
        if (abort && event.type === "auto_retry_start") send("abort");
        // Use a round trip so a missing event fails the assertion without hanging the host.
        if (abort ? event.type === "auto_retry_end" : event.type === "agent_end" && !event.willRetry) send("get_state");
      }
      const [code] = await closed;
      assert.equal(code, 0, stderr);
      assert.equal(requests, followUp || scenario === "retry" ? 2 : 1);
      const expected = v2 ? [...Array(followUp ? 2 : 1).fill("cost_update"), "execution_complete"] : [];
      if (abort || scenario === "retry") expected.push("end:retry", "auto_retry_start", "auto_retry_end");
      if (!abort) expected.push("end");
      assert.deepEqual(events, [...expected, { type: "agent_settled", aborted: abort }]);
    });
  }
}
