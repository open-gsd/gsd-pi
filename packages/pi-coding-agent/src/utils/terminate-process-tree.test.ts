import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type DescendantProcess, endDescendantProcess, listDescendantProcesses, processStartTime } from "@gsd/native";
import { type TerminableChild, terminateProcessTree } from "./terminate-process-tree.js";

// No test here may end a process by number alone: on Windows the number can
// belong to another program by then. Made-up processes only ever reach the
// killDescendant stand-in, and real ones are ended by handle or start time.
function processes(...pids: number[]): DescendantProcess[] {
	return pids.map((pid) => ({ pid, startTime: `start of ${pid}` }));
}

function fakeChild(pid: number, calls: string[], state: { exitCode?: number | null } = {}): TerminableChild {
	return {
		pid,
		exitCode: state.exitCode ?? null,
		signalCode: null,
		kill(signal) {
			calls.push(`kill ${pid} ${String(signal)}`);
			return true;
		},
	};
}

describe("terminateProcessTree off Windows", () => {
	for (const platform of ["linux", "darwin"] as const) {
		test(`${platform}: a handle gets exactly child.kill(signal) and nothing else`, () => {
			const calls: string[] = [];
			const result = terminateProcessTree(fakeChild(4242, calls), "SIGTERM", {
				platform,
				trustHandle: true,
				listDescendants: () => {
					calls.push("list");
					return processes(5000);
				},
				killDescendant: ({ pid }) => calls.push(`descendant ${pid}`),
			});
			assert.equal(result, true);
			assert.deepEqual(calls, ["kill 4242 SIGTERM"]);
		});
	}

	test("linux: a PID gets exactly process.kill(pid, signal), and its error reaches the caller", (t) => {
		const calls: Array<[number, unknown]> = [];
		const originalKill = process.kill;
		process.kill = ((pid: number, signal?: NodeJS.Signals | number) => {
			calls.push([pid, signal]);
			const error = new Error("no such process") as NodeJS.ErrnoException;
			error.code = "ESRCH";
			throw error;
		}) as typeof process.kill;
		t.after(() => {
			process.kill = originalKill;
		});
		assert.throws(
			() => terminateProcessTree(424_242, "SIGKILL", { platform: "linux", listDescendants: () => processes(1) }),
			{ code: "ESRCH" },
		);
		assert.deepEqual(calls, [[424_242, "SIGKILL"]]);
	});
});

describe("terminateProcessTree on Windows", () => {
	test("lists descendants before the kill, makes the same kill call, then ends each descendant", () => {
		const calls: string[] = [];
		const result = terminateProcessTree(fakeChild(100, calls), "SIGTERM", {
			platform: "win32",
			trustHandle: true,
			listDescendants: (pid) => {
				calls.push(`list ${pid}`);
				return processes(200, 300, 400);
			},
			killDescendant: ({ pid, startTime }) => calls.push(`descendant ${pid}, ${startTime}`),
		});
		assert.equal(result, true);
		assert.deepEqual(calls, [
			"list 100",
			"kill 100 SIGTERM",
			"descendant 200, start of 200",
			"descendant 300, start of 300",
			"descendant 400, start of 400",
			"list 100",
		]);
	});

	test("a second pass ends processes started while the first pass ran", () => {
		const ended: number[] = [];
		let listCalls = 0;
		terminateProcessTree(fakeChild(100, []), "SIGKILL", {
			platform: "win32",
			trustHandle: true,
			listDescendants: () => (++listCalls === 1 ? processes(200) : processes(200, 201)),
			killDescendant: ({ pid }) => ended.push(pid),
		});
		assert.deepEqual(ended, [200, 201]);
	});

	test("the second pass knows a process by number and start time", () => {
		const ended: DescendantProcess[] = [];
		const first = { pid: 200, startTime: "1" };
		const second = { pid: 200, startTime: "2" };
		let listCalls = 0;
		terminateProcessTree(fakeChild(100, []), "SIGKILL", {
			platform: "win32",
			trustHandle: true,
			listDescendants: () => (++listCalls === 1 ? [first] : [first, second]),
			killDescendant: (descendant) => ended.push(descendant),
		});
		assert.deepEqual(ended, [first, second]);
	});

	test("never ends the current process or the target as a descendant, even if listed", () => {
		const ended: number[] = [];
		terminateProcessTree(fakeChild(100, []), "SIGTERM", {
			platform: "win32",
			trustHandle: true,
			listDescendants: () => processes(process.pid, 100, 200),
			killDescendant: ({ pid }) => ended.push(pid),
		});
		assert.deepEqual(ended, [200]);
	});

	test("a descendant that is already gone does not stop the others", () => {
		const ended: number[] = [];
		terminateProcessTree(fakeChild(100, []), "SIGTERM", {
			platform: "win32",
			trustHandle: true,
			listDescendants: () => processes(200, 300),
			killDescendant: ({ pid }) => {
				if (pid === 200) throw Object.assign(new Error("gone"), { code: "ESRCH" });
				ended.push(pid);
			},
		});
		assert.deepEqual(ended, [300]);
	});

	test("an unavailable native engine falls back to the target-only kill", () => {
		const calls: string[] = [];
		const result = terminateProcessTree(fakeChild(100, calls), "SIGTERM", {
			platform: "win32",
			trustHandle: true,
			listDescendants: () => {
				throw new Error("native engine unavailable");
			},
			killDescendant: ({ pid }) => calls.push(`descendant ${pid}`),
		});
		assert.equal(result, true);
		assert.deepEqual(calls, ["kill 100 SIGTERM"]);
	});

	test("a child that already exited is not walked: its PID may belong to another process now", () => {
		const calls: string[] = [];
		terminateProcessTree(fakeChild(100, calls, { exitCode: 0 }), "SIGTERM", {
			platform: "win32",
			trustHandle: true,
			listDescendants: () => {
				calls.push("list");
				return processes(200);
			},
			killDescendant: ({ pid }) => calls.push(`descendant ${pid}`),
		});
		assert.deepEqual(calls, ["kill 100 SIGTERM"]);
	});

	test("a handle that is not a real ChildProcess only gets its own kill", () => {
		const calls: string[] = [];
		terminateProcessTree(fakeChild(100, calls), "SIGTERM", {
			platform: "win32",
			listDescendants: () => {
				calls.push("list");
				return processes(200);
			},
			killDescendant: ({ pid }) => calls.push(`descendant ${pid}`),
		});
		assert.deepEqual(calls, ["kill 100 SIGTERM"]);
	});

	test("a PID target keeps its process.kill call and also loses its descendants", (t) => {
		const calls: string[] = [];
		const originalKill = process.kill;
		process.kill = ((pid: number, signal?: NodeJS.Signals | number) => {
			calls.push(`process.kill ${pid} ${String(signal)}`);
			return true;
		}) as typeof process.kill;
		t.after(() => {
			process.kill = originalKill;
		});
		let listCalls = 0;
		terminateProcessTree(424_244, "SIGTERM", {
			platform: "win32",
			listDescendants: (pid) => {
				listCalls++;
				return pid === 424_244 ? processes(424_248) : [];
			},
			killDescendant: ({ pid }) => calls.push(`descendant ${pid}`),
		});
		assert.deepEqual(calls, ["process.kill 424244 SIGTERM", "descendant 424248"]);
		assert.equal(listCalls, 1, "a number without a known start time is not listed again after the kill");
	});
});

const windowsOnly = process.platform === "win32" ? false : "Windows process-tree behaviour";

// The number alone could be a new process, and an ended process keeps its start
// time while a handle is open.
function isRunning({ pid, startTime }: DescendantProcess): boolean {
	try {
		process.kill(pid, 0);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "EPERM") return false;
	}
	return processStartTime(pid) === startTime;
}

async function waitFor(check: () => boolean, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (check()) return true;
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	return check();
}

test("Windows: a process is listed and ended only with its own start time", { skip: windowsOnly }, async (t) => {
	const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore", windowsHide: true });
	t.after(() => child.kill("SIGKILL"));
	const exited = new Promise((resolve) => child.once("exit", resolve));
	const pid = child.pid;
	assert.ok(pid, "child started");
	const listed = listDescendantProcesses(process.pid).find((descendant) => descendant.pid === pid);
	assert.ok(listed?.startTime, "the child is listed with its start time");
	assert.equal(listed.startTime, processStartTime(pid));

	const other = String(BigInt(listed.startTime) + 1n);
	assert.deepEqual(listDescendantProcesses(process.pid, other), [], "another process with this number has other descendants");
	assert.equal(endDescendantProcess({ pid, startTime: other }, "SIGKILL"), false);
	assert.equal(endDescendantProcess({ pid }, "SIGKILL"), false);
	assert.ok(isRunning(listed), "the child still runs");

	assert.equal(endDescendantProcess(listed, "SIGKILL"), true);
	await exited;
	assert.equal(endDescendantProcess(listed, "SIGKILL"), false, "an ended process is not ended again");
});

test("Windows: stopping an agent leaves none of its tool processes holding the directory (#3121)", { skip: windowsOnly }, async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "gsd-terminate-tree-"));
	// Stands in for an agent CLI whose shell tool runs a native program in the
	// worktree. ping keeps running on its own, as the reported python3 did, and
	// its output file shows when it has started.
	const agentScript = [
		"const { spawn } = require('node:child_process');",
		"spawn('cmd.exe', ['/d', '/c', 'ping -n 120 127.0.0.1 > ping.out'], { stdio: 'ignore', windowsHide: true });",
		"setInterval(() => {}, 1000);",
	].join("\n");
	const pingOutput = join(dir, "ping.out");
	const agent = spawn(process.execPath, ["-e", agentScript], { cwd: dir, stdio: "ignore", windowsHide: true });
	let seen: DescendantProcess[] = [];
	t.after(() => {
		agent.kill("SIGKILL");
		for (const descendant of seen) endDescendantProcess(descendant, "SIGKILL");
		rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
	});

	const pid = agent.pid;
	assert.ok(pid, "agent started");
	assert.ok(
		await waitFor(() => existsSync(pingOutput) && statSync(pingOutput).size > 0, 15_000),
		"the agent's tool process started",
	);
	seen = listDescendantProcesses(pid);
	assert.ok(seen.length >= 2, "the agent has a shell and a tool process");

	const exited = new Promise((resolve) => agent.once("exit", resolve));
	terminateProcessTree(agent, "SIGTERM");
	await exited;

	assert.ok(await waitFor(() => !seen.some(isRunning), 10_000), "no tool process survives");
	rmSync(dir, { recursive: true, force: true });
	assert.equal(existsSync(dir), false, "the directory can be removed");
});
