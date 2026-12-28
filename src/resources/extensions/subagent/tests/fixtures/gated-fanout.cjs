// A real child process controlled by files in the test cwd, never a provider.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const task = (process.argv.find(arg => arg.startsWith("Task: ")) || "").slice(6);
const slot = /^slot-(\d+)\b/.exec(task)?.[1];
if (!slot) process.exit(2);
const marker = path.join(process.cwd(), `started-${slot}`);
fs.writeFileSync(marker, String(process.pid));
function emit(text, cost, tool = false) {
  process.stdout.write(JSON.stringify({ type: "message_end", message: {
    role: "assistant", model: "synthetic-model", stopReason: tool ? "toolUse" : "stop",
    content: [{ type: "text", text }, ...(tool ? [{ type: "toolCall", id: `tool-${slot}`, name: "read", arguments: { path: `/synthetic/slot-${slot}.txt` } }] : [])],
    usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, cost: { total: cost }, totalTokens: 110 },
  } }) + "\n");
}
let emitted = false;
const deadline = Date.now() + 15000;
const timer = setInterval(() => {
  const releaseAll = fs.existsSync(path.join(process.cwd(), "release-all"));
  if (!emitted && (releaseAll || fs.existsSync(path.join(process.cwd(), `allow-stdout-${slot}`)))) {
    emitted = true;
    emit(`working slot-${slot}`, 0.01, true);
  }
  if (emitted && (releaseAll || fs.existsSync(path.join(process.cwd(), `release-${slot}`)))) {
    clearInterval(timer);
    emit(`finished slot-${slot}`, 0.02);
    process.exitCode = 0;
  } else if (Date.now() > deadline) {
    clearInterval(timer);
    process.exitCode = 2;
  }
}, 15);
