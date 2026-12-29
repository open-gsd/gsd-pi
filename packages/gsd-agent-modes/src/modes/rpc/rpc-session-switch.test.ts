import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { createAgentSession } from "@gsd/agent-core";
import { ModelRegistry } from "@gsd/pi-coding-agent";
import { AuthStorage } from "@gsd/pi-coding-agent/core/auth-storage.js";
import { runRpcMode, type RpcCommand, type RpcResponse } from "./rpc-mode.js";

test("get_state still names the saved session after switch_session rejects a text file", { timeout: 5000 }, async t => {
	const dir = mkdtempSync(join(tmpdir(), "rpc-switch-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const authStorage = AuthStorage.inMemory();
	const { session } = await createAgentSession({
		cwd: dir, agentDir: dir, authStorage, modelRegistry: await ModelRegistry.inMemory(authStorage),
	});
	t.after(() => session.dispose());
	session.sessionManager.appendMessage({ role: "user", content: "saved", timestamp: Date.now() });
	const { sessionFile, sessionId } = session;
	assert.ok(sessionFile);
	const notes = join(dir, "notes.txt");
	writeFileSync(notes, "plain text");

	const input = new PassThrough();
	const output = new PassThrough();
	t.mock.getter(process, "stdin", () => input as unknown as typeof process.stdin);
	t.mock.getter(process, "stdout", () => output as unknown as typeof process.stdout);
	const lines = createInterface({ input: output });
	t.after(() => { input.end(); lines.close(); });
	void runRpcMode(session);

	const replies = lines[Symbol.asyncIterator]();
	async function send(command: RpcCommand): Promise<RpcResponse> {
		input.write(JSON.stringify(command) + "\n");
		while (true) {
			const line = await replies.next();
			assert.ok(!line.done, "RPC output ended before the response");
			const event = JSON.parse(line.value);
			if (event.type === "response") return event;
		}
	}

	const failed = await send({ type: "switch_session", sessionPath: notes });
	assert.equal(failed.success, false);
	assert.match(failed.error, /Session file is not a valid gsd session/);
	const state = await send({ type: "get_state" });
	assert.ok(state.success && state.command === "get_state");
	assert.equal(state.data.sessionFile, sessionFile);
	assert.equal(state.data.sessionId, sessionId);
});
