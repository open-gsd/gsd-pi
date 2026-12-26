import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { createTempWithGsd, runGsd } from "./cli-process.ts";

// Stand in for the RPC child so no failure can send a real prompt.
for (const model of ["local/missing", "local/broken", "local/ready", "ready", undefined]) {
  test(`headless model selection before dispatch: ${model ?? "default"}`, async (t) => {
    const cwd = createTempWithGsd("gsd-headless-model-");
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const child = join(cwd, "rpc.cjs");
    writeFileSync(child, `
      console.error("unrelated RPC diagnostic");
      console.error("[gsd] Bedrock profile for vendor.model in ca-central-1: global.vendor.model. Requests may be processed in any region.");
      const models = ["ready", "broken"].map(id => ({provider: "local", id}));
      const lines = require("node:readline").createInterface({ input: process.stdin });
      lines.on("line", line => {
        const { id, type, provider, modelId, level } = JSON.parse(line);
        require("node:fs").appendFileSync("requests", type + (provider ? " " + provider + "/" + modelId : level ? " " + level : "") + "\\n");
        const success = modelId !== "broken";
        console.log(JSON.stringify({ type: "response", command: type, id, success,
          data: { models }, error: success ? undefined : "activation refused" }));
        if (type === "init") console.log(JSON.stringify({ type: "extensions_ready" }));
        if (type === "prompt") console.log(JSON.stringify({type:"agent_end", messages:[]}));
      });
    `);
    const args = ["headless", "--output-format", "json", "--max-restarts", "0"];
    if (model) args.push("--model", model);
    if (model === "local/ready") args.push("--thinking", "high");
    const result = await runGsd([...args, "status"], 20000, { GSD_BIN_PATH: child }, cwd);
    assert.equal(result.timedOut, false, result.stderr);
    const requests = readFileSync(join(cwd, "requests"), "utf8");
    if (model === "local/missing" || model === "local/broken") {
      assert.doesNotMatch(requests, /prompt/);
      assert.equal(result.code, 1);
      assert.match(result.stderr, model === "local/missing" ? /not found.*local\/missing/i : /activation refused/);
      assert.equal(JSON.parse(result.stdout).status, "error");
    } else {
      assert.equal(result.code, 0, result.stderr);
      assert.match(requests, /prompt/);
      if (model === "local/ready") assert.match(requests, /set_model local\/ready\nset_thinking_level high\nprompt/);
      else if (model) assert.match(requests, /set_model local\/ready\nprompt/);
      else {
        assert.doesNotMatch(requests, /set_model/);
        assert.match(result.stderr, /Requests may be processed in any region/);
        assert.doesNotMatch(result.stderr, /unrelated RPC diagnostic/);
        assert.doesNotMatch(result.stdout, /Bedrock profile/);
      }
    }
  });
}
