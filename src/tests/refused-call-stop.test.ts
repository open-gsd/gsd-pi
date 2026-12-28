import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";

const reason = "GSD ended this turn: the model repeated the same tool call 3 times although GSD refused it. Send a new message to go on.";

for (const mode of ["text", "json", "rpc"]) {
  test(`${mode} stops after four executions and three refusals without retrying`, async t => {
    const home = mkdtempSync(join(tmpdir(), "gsd-refusal-"));
    const cwd = join(home, "project");
    const agent = join(home, ".gsd", "agent");
    t.after(() => rmSync(home, { recursive: true, force: true }));
    mkdirSync(agent, { recursive: true });
    mkdirSync(join(cwd, ".gsd"), { recursive: true });

    // A bounded script also finishes on a broken build. No live provider or credentials.
    let requests = 0;
    let prompt = 1;
    const server = createServer((req, res) => {
      req.resume();
      requests++;
      if (prompt === 3) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Unsupported option" } }));
        return;
      }
      const call = prompt === 1 && requests <= 8;
      const delta = call ? { tool_calls: [{
        index: 0, id: `call-${requests}`, type: "function",
        function: { name: "bash", arguments: JSON.stringify({ command: "echo connection_error" }) },
      }] } : { content: "done" };
      const choices = [{ index: 0, delta, finish_reason: call ? "tool_calls" : "stop" }];
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ id: "reply", model: "script", choices })}\n\ndata: [DONE]\n\n`);
    });
    await once(server.listen(0, "127.0.0.1"), "listening");
    t.after(() => {
      server.closeAllConnections();
      server.close();
    });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    writeFileSync(join(agent, "models.json"), JSON.stringify({ providers: { local: {
      baseUrl: `http://127.0.0.1:${address.port}/v1`, api: "openai-completions", apiKey: "fixture",
      models: [{ id: "script", name: "Script", contextWindow: 128000, maxTokens: 4096 }],
    } } }));

    const args = ["--no-session", "--model", "local/script", "--mode", mode];
    if (mode !== "rpc") args.push("-p", "run");
    const child = spawn(process.execPath, [resolve("dist/loader.js"), ...args], {
      cwd, timeout: 60000,
      env: {
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home,
        TMPDIR: home, TMP: home, TEMP: home, GSD_HOME: join(home, ".gsd"), GSD_RTK_DISABLED: "1",
        GIT_CEILING_DIRECTORIES: home,
      },
    });
    t.after(() => { if (child.exitCode === null) child.kill(); });
    let stderr = "";
    child.stderr.on("data", chunk => { stderr += chunk; });
    const events: any[] = [];
    const send = (type: string) => child.stdin.write(JSON.stringify({ type, id: String(prompt), message: "run" }) + "\n");
    if (mode === "rpc") send("init");
    else child.stdin.end();
    const closed = once(child, "close");
    for await (const line of createInterface({ input: child.stdout })) {
      if (mode === "text") continue;
      const event = JSON.parse(line);
      events.push(event);
      if (mode !== "rpc") continue;
      if (event.type === "extensions_ready") send("prompt");
      if (event.type === "agent_end") send(++prompt <= 3 ? "prompt" : "shutdown");
    }
    const [code] = await closed;
    if (mode === "rpc") {
      assert.equal(code, 0, stderr);
      const completions = events.filter(e => e.type === "execution_complete");
      assert.deepEqual(completions.map(e => e.status), ["error", "completed", "completed"]);
      assert.equal(completions[0].reason, reason);
      const ends = events.filter(e => e.type === "agent_end");
      assert.equal(ends[0].willRetry, false);
      assert.equal(ends[1].messages.at(-1).content[0].text, "done");
      assert.equal(ends[2].messages.at(-1).stopReason, "error");
    } else {
      assert.equal(code, 1, stderr);
    }
    assert.equal(requests, mode === "rpc" ? 9 : 7);
    if (mode === "text") {
      assert.ok(stderr.includes(reason), stderr);
      return;
    }
    const results = events.filter(e => e.type === "tool_execution_end");
    assert.deepEqual(results.map(e => e.isError), [false, false, false, false, true, true, true]);
    const last = events.find(e => e.type === "agent_end").messages.at(-1);
    assert.equal(last.stopReason, "error");
    assert.equal(last.errorMessage, reason);
    assert.ok(!events.some(e => e.type === "auto_retry_start"));
  });
}
