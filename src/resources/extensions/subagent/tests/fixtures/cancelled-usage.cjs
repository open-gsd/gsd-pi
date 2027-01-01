// Synthetic child with a billable first turn and a final SIGTERM-flush event.
// It never invokes a provider. The optional first-attempt failure drives retry.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const dir = process.env.FIXTURE_CANCELLATION_DIR;
const countFile = path.join(dir, "attempt-count");
const attempt = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, "utf8")) + 1 : 1;
fs.writeFileSync(countFile, String(attempt));
fs.writeFileSync(path.join(dir, "pid"), String(process.pid));
// The isolated launch regression needs a real uncommitted tracked edit.
const editFile = process.env.FIXTURE_CANCEL_EDIT_FILE;
if (editFile) {
	fs.writeFileSync(path.join(process.cwd(), editFile), "partial isolated child edit\n");
	fs.writeFileSync(path.join(dir, "child-cwd"), fs.realpathSync(process.cwd()));
}

function emit(text, cost, stopReason) {
	process.stdout.write(JSON.stringify({
		type: "message_end",
		message: {
			role: "assistant", content: [{ type: "text", text }],
			usage: { input: 100, output: 50, cacheRead: 10, cacheWrite: 5, cost: { total: cost }, totalTokens: 165 },
			model: "synthetic-cancel-model", stopReason,
		},
	}) + "\n");
}

const deadline = setTimeout(() => process.exit(2), 10000);
process.on("SIGTERM", () => {
	clearTimeout(deadline);
	// A provider event can flush while the process exits with code zero; the
	// parent's explicit cancellation must still override its old stopReason.
	emit("last provider event", 0.02, "stop");
	process.exitCode = 0;
});
emit("partial turn", 0.01, "toolUse");
if (process.env.FIXTURE_CANCEL_RETRY === "1" && attempt === 1) {
	clearTimeout(deadline);
	emit("first attempt failed", 0.02, "error");
	process.exitCode = 1;
}

if (process.env.FIXTURE_CHILD_ABORT === "1") {
	const poll = setInterval(() => {
		if (!fs.existsSync(path.join(dir, "child-abort-now"))) return;
		clearInterval(poll);
		clearTimeout(deadline);
		emit("child reported interruption", 0.02, "aborted");
		process.exitCode = 0;
	}, 20);
}

if (process.env.FIXTURE_CHILD_FINISH) {
	const poll = setInterval(() => {
		if (!fs.existsSync(path.join(dir, "child-abort-now"))) return;
		clearInterval(poll);
		clearTimeout(deadline);
		const reason = process.env.FIXTURE_CHILD_FINISH;
		emit("child finished", 0.02, reason);
		process.exitCode = reason === "error" ? 1 : 0;
	}, 20);
}
