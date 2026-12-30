import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { createAgentSession } from "@gsd/agent-core";
import { ModelRegistry } from "@gsd/pi-coding-agent";
import { AuthStorage } from "@gsd/pi-coding-agent/core/auth-storage.js";
import { runRpcMode } from "./rpc-mode.js";

test("an extension confirmation is yes only for confirmed: true", { timeout: 10000 }, async t => {
	const dir = mkdtempSync(join(tmpdir(), "rpc-confirm-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const authStorage = AuthStorage.inMemory();
	const { session } = await createAgentSession({
		cwd: dir, agentDir: dir, authStorage, modelRegistry: await ModelRegistry.inMemory(authStorage),
	});
	t.after(() => session.dispose());

	const input = new PassThrough();
	const output = new PassThrough();
	t.mock.getter(process, "stdin", () => input as unknown as typeof process.stdin);
	t.mock.getter(process, "stdout", () => output as unknown as typeof process.stdout);
	const lines = createInterface({ input: output });
	t.after(() => { input.end(); lines.close(); });
	const bind = t.mock.method(session, "bindExtensions");
	void runRpcMode(session);
	const ui = bind.mock.calls[0].arguments[0].uiContext;
	assert.ok(ui);

	let answer: Record<string, unknown> | undefined;
	lines.on("line", line => {
		const { type, method, id } = JSON.parse(line);
		if (type !== "extension_ui_request" || method !== "confirm" || !answer) return;
		input.write(JSON.stringify({ type: "extension_ui_response", id, ...answer }) + "\n");
	});

	answer = { confirmed: true };
	assert.equal(await ui.confirm("Clean up", "Continue?"), true);
	for (answer of [
		{ confirmed: false }, { cancelled: true }, { confirmed: true, cancelled: true },
		{ confirmed: "true" }, { confirmed: "false" }, { confirmed: 1 }, { value: true }, {},
	]) {
		assert.equal(await ui.confirm("Clean up", "Continue?"), false, JSON.stringify(answer));
	}
	answer = undefined;
	assert.equal(await ui.confirm("Clean up", "Continue?", { timeout: 20 }), false, "timeout");
});
