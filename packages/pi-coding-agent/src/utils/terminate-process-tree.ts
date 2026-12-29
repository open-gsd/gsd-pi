import { ChildProcess } from "node:child_process";
import {
	type DescendantProcess,
	endDescendantProcess,
	listDescendantProcesses,
	processStartTime,
} from "@gsd/native";

/** The part of a child-process handle that {@link terminateProcessTree} uses. */
export interface TerminableChild {
	readonly pid?: number;
	readonly exitCode: number | null;
	readonly signalCode?: NodeJS.Signals | null;
	kill(signal?: NodeJS.Signals | number): boolean;
}

export interface TerminateProcessTreeOptions {
	/** Defaults to `process.platform`. */
	platform?: NodeJS.Platform;
	/**
	 * Descendants of `pid`, parents before children, or none if `pid` no longer
	 * has the given start time. Defaults to the native engine.
	 */
	listDescendants?: (pid: number, startTime?: string) => DescendantProcess[];
	/** Ends one descendant if it is still the listed process. Defaults to the native engine. */
	killDescendant?: (descendant: DescendantProcess) => void;
	/**
	 * Treat a handle target as a real child process even when it is not a
	 * `ChildProcess` instance. Only for tests that drive the Windows path with
	 * a fake handle.
	 */
	trustHandle?: boolean;
}

// Processes started while the first pass runs are caught by one more pass.
const DESCENDANT_SWEEPS = 2;

/**
 * Stop a process that GSD started, together with every process it started.
 *
 * On macOS and Linux this is exactly `child.kill(signal)` or
 * `process.kill(pid, signal)`: the target's own signal handling (or its
 * process group) takes its children down, as before.
 *
 * On Windows those calls end only the target (TerminateProcess). Anything it
 * started, such as an agent's shell tool running a script, keeps running with
 * its working directory inside the project or milestone worktree, and holds
 * that directory open until someone ends it (#3121). Here the descendants are
 * listed before the target is killed, the same kill call is made, and then
 * each descendant is ended.
 *
 * Windows gives the number of an ended process to a new one. Descendants are
 * therefore listed and ended by number and start time. If that is not possible,
 * for example with an older engine package, only the target is ended.
 *
 * The target kill is the same call as before on every platform, so its return
 * value and any error it throws (for a PID target) reach the caller unchanged.
 *
 * Descendants of a handle target are only walked while it is a live
 * `ChildProcess`: once it has exited its PID may belong to another process.
 */
export function terminateProcessTree(
	target: TerminableChild | number,
	signal: NodeJS.Signals = "SIGTERM",
	options: TerminateProcessTreeOptions = {},
): boolean {
	const platform = options.platform ?? process.platform;
	const killTarget = (): boolean => {
		if (typeof target === "number") {
			process.kill(target, signal);
			return true;
		}
		return target.kill(signal);
	};
	if (platform !== "win32") return killTarget();

	const rootPid = windowsTreeRoot(target, options.trustHandle === true);
	if (rootPid === undefined) return killTarget();

	const list = options.listDescendants ?? listDescendantProcesses;
	const killDescendant = options.killDescendant ?? ((descendant: DescendantProcess) => {
		endDescendantProcess(descendant, "SIGKILL");
	});
	const ended = new Set<string>();
	const endDescendants = (descendants: DescendantProcess[]): void => {
		for (const descendant of descendants) {
			if (descendant.pid === rootPid || descendant.pid === process.pid) continue;
			const key = `${descendant.pid} ${descendant.startTime}`;
			if (ended.has(key)) continue;
			ended.add(key);
			try {
				killDescendant(descendant);
			} catch {
				// Already gone, or not ours to end.
			}
		}
	};

	const rootStartTime = safeStartTime(rootPid);
	const before = safeList(list, rootPid, rootStartTime);
	const result = killTarget();
	endDescendants(before);
	// Nothing keeps the number of a PID target once it is ended. Without its
	// start time a later list could belong to another process.
	if (typeof target === "number" && rootStartTime === undefined) return result;
	for (let sweep = 1; sweep < DESCENDANT_SWEEPS; sweep++) {
		endDescendants(safeList(list, rootPid, rootStartTime));
	}
	return result;
}

function windowsTreeRoot(target: TerminableChild | number, trustHandle: boolean): number | undefined {
	if (typeof target === "number") {
		return Number.isInteger(target) && target > 0 && target !== process.pid ? target : undefined;
	}
	if (!trustHandle && !(target instanceof ChildProcess)) return undefined;
	if (target.exitCode !== null || (target.signalCode ?? null) !== null) return undefined;
	const pid = target.pid;
	return typeof pid === "number" && pid > 0 && pid !== process.pid ? pid : undefined;
}

function safeStartTime(pid: number): string | undefined {
	try {
		return processStartTime(pid);
	} catch {
		return undefined;
	}
}

function safeList(
	list: (pid: number, startTime?: string) => DescendantProcess[],
	pid: number,
	startTime: string | undefined,
): DescendantProcess[] {
	try {
		return list(pid, startTime);
	} catch {
		// Native engine unavailable on this platform build: fall back to the
		// target-only kill rather than failing the stop.
		return [];
	}
}
