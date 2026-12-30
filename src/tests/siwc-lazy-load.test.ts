import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("compiled SDK loads SIWC session and OAuth implementation only on explicit use", (t) => {
  const home = mkdtempSync(join(tmpdir(), "gsd-siwc-load-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const script = `
    import assert from "node:assert/strict";
    import { registerHooks } from "node:module";
    const seen = new Set();
    registerHooks({ load(url, context, next) { seen.add(url); return next(url, context); } });
    const has = (pattern) => [...seen].some((url) => pattern.test(url));
    const session = /\\/siwc-agent-session\\.js$/;
    const accounts = /\\/siwc-(accounts|storage)\\.js$/;
    const auth = /\\/auth\\/oauth\\/openai-chatgpt\\.js$/;
    const jose = /\\/node_modules\\/jose\\//;
    const sdk = /\\/node_modules\\/openai\\//;
    const responses = /\\/api\\/openai-responses\\.js$/;
    globalThis.fetch = () => { throw new Error("Unexpected network attempt"); };
    const agent = await import("@gsd/agent-core");
    const providers = await import("@gsd/pi-ai/compat");
    providers.getModel("anthropic", "claude-sonnet-4-6");
    assert.equal(typeof agent.createExplicitChatGPTAgentSession, "function");
    for (const [label, pattern] of Object.entries({ session, accounts, auth, jose, sdk, responses })) {
      assert.equal(has(pattern), false, label + " loaded prior to explicit selection");
    }
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(() => agent.createExplicitChatGPTAgentSession({ signal: controller.signal }), { name: "AbortError" });
    assert.equal(has(session), true);
    assert.equal(has(accounts), false);
    assert.equal(has(auth), false);
    const { strictChatGPTPlanAuth } = await import("@gsd/pi-ai/providers/openai");
    const oauth = strictChatGPTPlanAuth();
    assert.equal(has(auth), false, "construction is metadata only");
    await assert.rejects(() => oauth.refresh({ type: "oauth", access: "synthetic", refresh: "synthetic", expires: 0 }, controller.signal));
    assert.equal(has(auth), true);
    assert.equal(has(jose), true);
    assert.equal(has(sdk), false);
    assert.equal(has(responses), false);
    console.log("SIWC-LAZY-PASS");
  `;
  const result = spawnSync(process.execPath, ["--input-type=module", "--eval", script], {
    cwd: process.cwd(), encoding: "utf8", timeout: 30_000,
    env: { PATH: process.env.PATH ?? "", ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}), HOME: home, USERPROFILE: home, GSD_HOME: join(home, ".gsd") },
  });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /SIWC-LAZY-PASS/);
});
