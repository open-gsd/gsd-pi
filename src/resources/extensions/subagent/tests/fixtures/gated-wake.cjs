// Synthetic child, released by its parent test only after a session transition.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const dir = process.env.FIXTURE_WAKE_GATE_DIR;
fs.writeFileSync(path.join(dir, "child-started"), "");
const deadline = Date.now() + 10000;
const timer = setInterval(() => {
    if (Date.now() > deadline) { clearInterval(timer); process.exitCode = 1; return; }
    if (!fs.existsSync(path.join(dir, "release-child"))) return;
    clearInterval(timer);
    process.stdout.write(JSON.stringify({
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text: "synthetic final answer" }], stopReason: "stop" },
    }) + "\n");
}, 20);
