import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { processStartIdentity } from "../../src/resources/extensions/gsd/process-start-identity.ts";
import { guard, stopChildren, waitForClose } from "./_shared/external-cli.ts";
import { createTmpProject } from "./_shared/index.ts";

async function startProgram(t: TestContext, preload?: string) {
	const args = preload ? ["--require", preload] : [];
	const child = spawn(process.execPath, [...args, "-e", "console.log('ready'); process.stdin.resume()"]);
	const closed = once(child, "close");
	t.after(async () => {
		child.stdin.end();
		await closed;
	});
	await once(child.stdout, "data", { signal: AbortSignal.timeout(5_000) });
	return child;
}

for (const [reason, state, start] of [
	["a reused PID with an exiting marker", "exiting", processStartIdentity(process.pid)],
	["a reused PID with an empty marker", "", processStartIdentity(process.pid)],
	["a PID without a start time", "", null],
] as const) {
	test(`cleanup ignores ${reason}`, async t => {
		const home = createTmpProject();
		t.after(home.cleanup);
		const stranger = await startProgram(t);
		// Simulate a marker from an older process with the same PID.
		const file = `pid-${stranger.pid}`;
		home.writeFile(file, state);
		home.writeFile(file + ".start", start ?? "");

		await stopChildren(home.dir);
		assert.equal(stranger.exitCode, null);
		assert.equal(stranger.signalCode, null);
	});
}

test("cleanup stops a live guarded child", async t => {
	const home = createTmpProject();
	t.after(home.cleanup);
	home.writeFile("guard.cjs", guard("http://127.0.0.1:1", home.dir));
	const child = await startProgram(t, join(home.dir, "guard.cjs"));
	const closed = once(child, "close", { signal: AbortSignal.timeout(6_000) });
	await stopChildren(home.dir);
	await closed;
});

test("a close timeout shows only the last safe lines of each stream", async t => {
	const child = await startProgram(t);
	const stdout = () => 'old line\n1\n2\n3\n{"api_key":"hidden"}\nwaiting for tools\n';
	const stderr = () => "Authorization: Bearer hidden\naccess_token=hidden\nwaiting for RPC\n";
	await assert.rejects(waitForClose({ child, stdout, stderr }, 10), (error: Error) => {
		assert.match(error.message, /stdout:\n1\n2\n3\n\[redacted\]\nwaiting for tools/);
		assert.match(error.message, /stderr:\n\[redacted\]\n\[redacted\]\nwaiting for RPC/);
		assert.doesNotMatch(error.message, /old line|hidden/);
		return true;
	});
});
