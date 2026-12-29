// gsd-pi + Cmux-split wrapper liveness (#2652).

import assert from "node:assert/strict";
import fs, { mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { afterEach, describe, it } from "node:test";

import { runSingleAgentInCmuxSplit } from "../index.js";
import { isProcessAlive } from "../run-store.js";
import type { AgentConfig } from "../agents.js";
import type { CmuxClient } from "../../cmux/index.js";

function makeAgent(dir: string): AgentConfig {
	return {
		name: "cmux-agent",
		description: "drives the cmux liveness tests",
		systemPrompt: "",
		source: "project",
		filePath: join(dir, ".gsd", "agents", "cmux-agent.md"),
	};
}

/** Dead pid that stays dead (reaped), the same way child-liveness.test.ts proves it. */
async function spawnDeadPid(): Promise<number> {
	const pid = await new Promise<number>((resolve, reject) => {
		const proc = spawn(process.execPath, ["-e", ""]);
		proc.on("exit", () => resolve(proc.pid!));
		proc.on("error", reject);
	});
	assert.equal(isProcessAlive(pid), false);
	return pid;
}

interface FakeSurface {
	script: string | null;
	interrupted: boolean;
}

function makeFakeCmuxClient(surface: FakeSurface, onScript: (script: string) => void): CmuxClient {
	return {
		createSplit: async () => "surface-under-test",
		sendSurface: async (_surfaceId: string, command: string) => {
			surface.script = command;
			onScript(command);
			return true;
		},
		sendInterrupt: async () => {
			surface.interrupted = true;
		},
	} as unknown as CmuxClient;
}

/** Resolve the PID receipt alongside the actual launched wrapper. */
function pidPathFromScript(command: string): string {
	const launchPath = command.match(/^bash -l '([^']*)'$/);
	assert.ok(launchPath, `wrapper bootstrap must invoke its script file, got: ${command}`);
	return join(launchPath[1]!, "..", "pid");
}

function exitPathFor(pidPath: string): string {
	return join(pidPath, "..", "exit.code");
}

describe("cmux-split wrapper liveness", () => {
	const savedBinPath = process.env.GSD_BIN_PATH;
	let dir: string | undefined;

	afterEach(() => {
		if (dir) rmSync(dir, { recursive: true, force: true });
		dir = undefined;
		if (savedBinPath === undefined) delete process.env.GSD_BIN_PATH;
		else process.env.GSD_BIN_PATH = savedBinPath;
	});

	it("fails the dispatch when the wrapper shell dies without writing exit.code", async () => {
		dir = mkdtempSync(join(tmpdir(), "gsd-cmux-liveness-"));
		process.env.GSD_BIN_PATH = join(dir, "never-executed-bin");
		const surface: FakeSurface = { script: null, interrupted: false };
		const client = makeFakeCmuxClient(surface, () => {});

		const waitPromise = runSingleAgentInCmuxSplit(
			client,
			"right",
			dir,
			[makeAgent(dir)],
			"cmux-agent",
			"outlive the wrapper",
			undefined,
			undefined,
			AbortSignal.timeout(60_000),
			undefined,
			() => ({}) as never,
			{ contextMode: "fresh" },
		);
		// The wrapper publishes its pid, then dies before its pipeline
		// completes — the exact no-exit-file condition.
		await new Promise((resolve) => setTimeout(resolve, 100));
		const pidPath = pidPathFromScript(surface.script!);
		const deadPid = await spawnDeadPid();
		const startedAt = Date.now();
		writeFileSync(join(pidPath, "..", "stdout.jsonl"), JSON.stringify({
			type: "message_end",
			message: {
				role: "assistant", stopReason: "error", errorMessage: "provider diagnostic",
				content: [{ type: "text", text: "partial output" }],
				usage: { input: 7, output: 3, cost: { total: 0.02 } },
			},
		}) + "\n", "utf-8");
		writeFileSync(join(pidPath, "..", "stderr.log"), "child stderr", "utf-8");
		writeFileSync(pidPath, String(deadPid), "utf-8");
		const failed = await waitPromise;
		const elapsedMs = Date.now() - startedAt;

		assert.equal(failed.exitCode, 1);
		assert.match(failed.stderr ?? "", /child stderr/);
		assert.match(failed.stderr ?? "", /died without writing an exit code/);
		assert.match(failed.stderr ?? "", /descendant termination is unconfirmed/i);
		assert.match(failed.errorMessage ?? "", /provider diagnostic/);
		assert.match(failed.errorMessage ?? "", /died without writing an exit code/);
		assert.match(failed.errorMessage ?? "", /descendant termination is unconfirmed/i);
		assert.equal(failed.stopReason, "error");
		assert.equal(failed.usage.cost, 0.02);
		assert.ok(elapsedMs > 4_000, `wait should have elapsed the death grace, took ${elapsedMs}ms`);
		assert.ok(elapsedMs < 15_000, `wait should resolve long before the ceiling, took ${elapsedMs}ms`);
		assert.equal(surface.interrupted, true, "the surface is interrupted best-effort after death");
	});

	it("retains the wrapper death failure even if interrupt publishes a late valid exit receipt", async () => {
		dir = mkdtempSync(join(tmpdir(), "gsd-cmux-liveness-"));
		process.env.GSD_BIN_PATH = join(dir, "never-executed-bin");
		const surface: FakeSurface = { script: null, interrupted: false };
		const deadPid = await spawnDeadPid();
		const client = makeFakeCmuxClient(surface, (script) => {
			writeFileSync(pidPathFromScript(script), String(deadPid), "utf-8");
		});
		client.sendInterrupt = async () => {
			surface.interrupted = true;
			writeFileSync(exitPathFor(pidPathFromScript(surface.script!)), "0", "utf-8");
			return true;
		};
		const result = await runSingleAgentInCmuxSplit(
			client, "right", dir, [makeAgent(dir)], "cmux-agent", "late terminal receipt",
			undefined, undefined, AbortSignal.timeout(60_000), undefined, () => ({}) as never,
			{ contextMode: "fresh" },
		);
		assert.equal(surface.interrupted, true);
		assert.equal(result.exitCode, 1);
		assert.equal(result.stopReason, "error");
		assert.match(result.stderr, /died without writing an exit code/);
		assert.match(result.errorMessage ?? "", /died without writing an exit code/);
		assert.doesNotMatch(result.stderr, /descendant termination is unconfirmed/i);
		assert.doesNotMatch(result.errorMessage ?? "", /descendant termination is unconfirmed/i);
	});

	it("resolves with the real exit code when the wrapper completes normally", async () => {
		dir = mkdtempSync(join(tmpdir(), "gsd-cmux-liveness-"));
		process.env.GSD_BIN_PATH = join(dir, "never-executed-bin");
		const surface: FakeSurface = { script: null, interrupted: false };
		const client = makeFakeCmuxClient(surface, (script) => {
			const pidPath = pidPathFromScript(script);
			// Wrapper alive (our pid) and its pipeline finished: exit.code lands.
			writeFileSync(pidPath, String(process.pid), "utf-8");
			writeFileSync(exitPathFor(pidPath), "3", "utf-8");
		});

		const result = await runSingleAgentInCmuxSplit(
			client,
			"right",
			dir,
			[makeAgent(dir)],
			"cmux-agent",
			"finish normally",
			undefined,
			undefined,
			AbortSignal.timeout(60_000),
			undefined,
			() => ({}) as never,
			{ contextMode: "fresh" },
		);

		assert.equal(result.exitCode, 3, "the wrapper's real exit code is honored");
		assert.doesNotMatch(result.stderr ?? "", /died without writing an exit code/);
		assert.equal(surface.interrupted, false);
	});

	it("publishes the wrapper pid through onChildSpawned so status can revalidate it", async () => {
		dir = mkdtempSync(join(tmpdir(), "gsd-cmux-liveness-"));
		process.env.GSD_BIN_PATH = join(dir, "never-executed-bin");
		const surface: FakeSurface = { script: null, interrupted: false };
		const client = makeFakeCmuxClient(surface, (script) => {
			const pidPath = pidPathFromScript(script);
			writeFileSync(pidPath, String(process.pid), "utf-8");
			writeFileSync(exitPathFor(pidPath), "1", "utf-8");
		});
		const observed: number[] = [];

		const result = await runSingleAgentInCmuxSplit(
			client,
			"right",
			dir,
			[makeAgent(dir)],
			"cmux-agent",
			"publish pid",
			undefined,
			undefined,
			AbortSignal.timeout(60_000),
			undefined,
			() => ({}) as never,
			{ contextMode: "fresh", onChildSpawned: (pid) => { if (pid !== undefined) observed.push(pid); } },
		);

		assert.deepEqual(observed, [process.pid], "the wrapper pid is reported exactly once");
		assert.ok(isProcessAlive(observed[0]!));
		assert.equal(result.running, false);
	});

	it("reports interruption when no pid file ever appears and the signal aborts", async () => {
		dir = mkdtempSync(join(tmpdir(), "gsd-cmux-liveness-"));
		process.env.GSD_BIN_PATH = join(dir, "never-executed-bin");
		const surface: FakeSurface = { script: null, interrupted: false };
		const client = makeFakeCmuxClient(surface, () => {});

		const result = await runSingleAgentInCmuxSplit(
			client,
			"right",
			dir,
			[makeAgent(dir)],
			"cmux-agent",
			"never writes anything",
			undefined,
			undefined,
			AbortSignal.timeout(300),
			undefined,
			() => ({}) as never,
			{ contextMode: "fresh" },
		);

		assert.equal(result.exitCode, 1);
		assert.match(result.stderr, /descendant termination is unconfirmed/i);
		assert.match(result.errorMessage ?? "", /descendant termination is unconfirmed/i);
		assert.equal(result.stopReason, "aborted", "a parent abort is interrupted, not a failed child");
		assert.equal(surface.interrupted, true);
	});

	it("publishes an already-started wrapper PID even when send acknowledgement races cancellation", async () => {
		dir = mkdtempSync(join(tmpdir(), "gsd-cmux-liveness-"));
		process.env.GSD_BIN_PATH = join(dir, "never-executed-bin");
		const surface: FakeSurface = { script: null, interrupted: false };
		const controller = new AbortController();
		const observed: number[] = [];
		const client = makeFakeCmuxClient(surface, (script) => {
			writeFileSync(pidPathFromScript(script), String(process.pid), "utf-8");
			controller.abort();
		});
		client.sendInterrupt = async () => {
			writeFileSync(exitPathFor(pidPathFromScript(surface.script!)), "130", "utf-8");
			return true;
		};
		const result = await runSingleAgentInCmuxSplit(
			client, "right", dir, [makeAgent(dir)], "cmux-agent", "cancel after dispatch",
			undefined, undefined, controller.signal, undefined, () => ({}) as never,
			{ contextMode: "fresh", onChildSpawned: (pid) => { if (pid !== undefined) observed.push(pid); } },
		);
		assert.deepEqual(observed, [process.pid], "retain the wrapper's published liveness evidence");
		assert.equal(result.stopReason, "aborted");
	});

	it("does not interpret a malformed wrapper exit receipt as success", async () => {
		dir = mkdtempSync(join(tmpdir(), "gsd-cmux-liveness-"));
		process.env.GSD_BIN_PATH = join(dir, "never-executed-bin");
		const surface: FakeSurface = { script: null, interrupted: false };
		const client = makeFakeCmuxClient(surface, (script) => {
			const pidPath = pidPathFromScript(script);
			writeFileSync(pidPath, String(process.pid), "utf-8");
			writeFileSync(join(pidPath, "..", "stdout.jsonl"), JSON.stringify({
				type: "message_end",
				message: {
					role: "assistant", stopReason: "stop", content: [{ type: "text", text: "partial output" }],
					usage: { input: 7, output: 3, cost: { total: 0.02 } },
				},
			}) + "\n", "utf-8");
			writeFileSync(exitPathFor(pidPath), "not-an-exit-code", "utf-8");
		});
		const result = await runSingleAgentInCmuxSplit(
			client, "right", dir, [makeAgent(dir)], "cmux-agent", "malformed exit",
			undefined, undefined, AbortSignal.timeout(10_000), undefined, () => ({}) as never,
			{ contextMode: "fresh" },
		);
		assert.equal(result.exitCode, 1);
		assert.equal(result.stopReason, "error");
		assert.match(result.stderr, /invalid exit code/i);
		assert.match(result.errorMessage ?? "", /invalid exit code/i);
		assert.equal(result.usage.cost, 0.02, "retain observed usage despite bad exit receipt");
	});

	it("rejects a receipt replaced by a symlink to the same inode between lstat and open", { skip: process.platform === "win32" }, async (t) => {
		dir = mkdtempSync(join(tmpdir(), "gsd-cmux-liveness-"));
		process.env.GSD_BIN_PATH = join(dir, "never-executed-bin");
		const surface: FakeSurface = { script: null, interrupted: false };
		let exitPath: string | undefined;
		let raced = false;
		const open = fs.openSync;
		const intercepted = t.mock.method(fs, "openSync", (...args: Parameters<typeof open>) => {
			if (!raced && exitPath !== undefined && args[0] === exitPath) {
				const saved = `${exitPath}.original`;
				renameSync(exitPath, saved);
				symlinkSync(saved, exitPath);
				raced = true;
			}
			return open(...args);
		});
		syncBuiltinESMExports();
		t.after(() => {
			intercepted.mock.restore();
			syncBuiltinESMExports();
		});
		const client = makeFakeCmuxClient(surface, (script) => {
			const pidPath = pidPathFromScript(script);
			writeFileSync(pidPath, String(process.pid), "utf-8");
			exitPath = exitPathFor(pidPath);
			writeFileSync(exitPath, "0", "utf-8");
			writeFileSync(join(pidPath, "..", "stdout.jsonl"), JSON.stringify({
				type: "message_end",
				message: {
					role: "assistant", stopReason: "stop", content: [{ type: "text", text: "completed" }],
					usage: { input: 7, output: 3, cost: { total: 0.02 } },
				},
			}) + "\n", "utf-8");
		});
		const result = await runSingleAgentInCmuxSplit(
			client, "right", dir, [makeAgent(dir)], "cmux-agent", "raced receipt",
			undefined, undefined, AbortSignal.timeout(10_000), undefined, () => ({}) as never,
			{ contextMode: "fresh" },
		);
		assert.equal(raced, true, "replace the real receipt exactly at open");
		assert.equal(result.exitCode, 1);
		assert.equal(result.stopReason, "error");
		assert.match(result.errorMessage ?? "", /invalid exit code/i);
		assert.equal(result.usage.cost, 0.02);
	});

	it("fails closed when the wrapper exit receipt is a directory rather than readable regular data", async () => {
		dir = mkdtempSync(join(tmpdir(), "gsd-cmux-liveness-"));
		process.env.GSD_BIN_PATH = join(dir, "never-executed-bin");
		const surface: FakeSurface = { script: null, interrupted: false };
		const client = makeFakeCmuxClient(surface, (script) => {
			const pidPath = pidPathFromScript(script);
			writeFileSync(pidPath, String(process.pid), "utf-8");
			mkdirSync(exitPathFor(pidPath));
		});
		const result = await runSingleAgentInCmuxSplit(
			client, "right", dir, [makeAgent(dir)], "cmux-agent", "invalid receipt type",
			undefined, undefined, AbortSignal.timeout(10_000), undefined, () => ({}) as never,
			{ contextMode: "fresh" },
		);
		assert.equal(result.exitCode, 1);
		assert.equal(result.stopReason, "error");
		assert.match(result.errorMessage ?? "", /invalid exit code/i);
	});

	it("retains cancellation status and usage when the interrupt flushes a final provider event", async () => {
		dir = mkdtempSync(join(tmpdir(), "gsd-cmux-liveness-"));
		process.env.GSD_BIN_PATH = join(dir, "never-executed-bin");
		const surface: FakeSurface = { script: null, interrupted: false };
		const controller = new AbortController();
		const client = makeFakeCmuxClient(surface, (script) => {
			writeFileSync(pidPathFromScript(script), String(process.pid), "utf-8");
			controller.abort();
		});
		client.sendInterrupt = async () => {
			surface.interrupted = true;
			const pidPath = pidPathFromScript(surface.script!);
			writeFileSync(join(pidPath, "..", "stdout.jsonl"), JSON.stringify({
				type: "message_end",
				message: {
					role: "assistant",
					stopReason: "stop",
					content: [{ type: "text", text: "last turn" }],
					usage: { input: 7, output: 3, cost: { total: 0.02 } },
				},
			}) + "\n", "utf-8");
			writeFileSync(exitPathFor(pidPath), "0", "utf-8");
			return true;
		};

		const result = await runSingleAgentInCmuxSplit(
			client, "right", dir, [makeAgent(dir)], "cmux-agent", "cancel while flushing",
			undefined, undefined, controller.signal, undefined, () => ({}) as never,
			{ contextMode: "fresh" },
		);

		assert.equal(surface.interrupted, true);
		assert.equal(result.exitCode, 1);
		assert.equal(result.running, false);
		assert.equal(result.stopReason, "aborted");
		assert.equal(result.usage.input, 7);
		assert.equal(result.usage.cost, 0.02);
		assert.equal(result.messages.length, 1);
	});

	for (const scenario of ["pre-aborted direction", "pre-aborted surface", "cancel during split", "cancel during failed split", "cancel during failed send"] as const) {
		it(`does not dispatch another child: ${scenario}`, async () => {
			dir = mkdtempSync(join(tmpdir(), "gsd-cmux-liveness-"));
			process.env.GSD_BIN_PATH = join(dir, "never-executed-bin");
			const controller = new AbortController();
			let splitCalls = 0;
			let sendCalls = 0;
			let interruptCalls = 0;
			let launchPath: string | undefined;
			const spawned: number[] = [];
			if (scenario.startsWith("pre-aborted")) controller.abort();
			const client = {
				createSplit: async () => {
					splitCalls++;
					if (scenario.startsWith("cancel during") && scenario !== "cancel during failed send") controller.abort();
					return scenario === "cancel during failed split" ? null : "surface-under-test";
				},
				sendSurface: async (_id: string, command: string) => {
					sendCalls++;
					launchPath = pidPathFromScript(command);
					controller.abort();
					return scenario !== "cancel during failed send";
				},
				sendInterrupt: async () => {
					interruptCalls++;
					if (launchPath) writeFileSync(exitPathFor(launchPath), "1", "utf-8");
					return true;
				},
			} as unknown as CmuxClient;
			const result = await runSingleAgentInCmuxSplit(
				client, scenario === "pre-aborted surface" ? "pre-created-surface" : "right",
				dir, [makeAgent(dir)], "cmux-agent", "cancel before execution",
				undefined, undefined, controller.signal, undefined, () => ({}) as never,
				{ contextMode: "fresh", onChildSpawned: (pid) => { if (pid !== undefined) spawned.push(pid); } },
			);
			assert.equal(splitCalls, scenario.startsWith("pre-aborted") ? 0 : 1);
			assert.equal(sendCalls, scenario === "cancel during failed send" ? 1 : 0);
			assert.equal(interruptCalls, scenario === "cancel during failed send" ? 1 : 0);
			assert.deepEqual(spawned, [], "no second direct child is launched");
			assert.equal(result.exitCode, 1);
			assert.equal(result.running, false);
			assert.equal(result.stopReason, "aborted");
			assert.equal(result.usage.cost, 0);
		});
	}

	it("reports a deadline as a failure rather than a parent cancellation", async (t) => {
		t.mock.timers.enable({ apis: ["Date"] });
		dir = mkdtempSync(join(tmpdir(), "gsd-cmux-liveness-"));
		process.env.GSD_BIN_PATH = join(dir, "never-executed-bin");
		const surface: FakeSurface = { script: null, interrupted: false };
		const client = makeFakeCmuxClient(surface, () => {
			// Advance only the deadline clock after the wait starts; real timers
			// still drive the production poll loop.
			const timer = setTimeout(() => t.mock.timers.tick(30 * 60 * 1000), 25);
			t.after(() => clearTimeout(timer));
		});
		client.sendInterrupt = async () => {
			surface.interrupted = true;
			writeFileSync(exitPathFor(pidPathFromScript(surface.script!)), "1", "utf-8");
			return true;
		};

		const result = await runSingleAgentInCmuxSplit(
			client, "right", dir, [makeAgent(dir)], "cmux-agent", "deadline",
			undefined, undefined, undefined, undefined, () => ({}) as never,
			{ contextMode: "fresh" },
		);

		assert.equal(surface.interrupted, true);
		assert.equal(result.exitCode, 1);
		assert.equal(result.running, false);
		assert.equal(result.stopReason, "error");
	});

});
