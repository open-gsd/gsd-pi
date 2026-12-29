/**
 * Cross-platform process tree management via N-API.
 *
 * Provides efficient process tree enumeration and termination
 * using platform-native APIs (libproc on macOS, /proc on Linux,
 * Toolhelp32 on Windows).
 */

import { native } from "../native.js";

/**
 * A process and, on Windows, the time it started. Windows gives the number of
 * an ended process to a new one, so only both values together name a process.
 */
export interface DescendantProcess {
  readonly pid: number;
  /** Windows only. */
  readonly startTime?: string;
}

/**
 * On Windows an engine package older than this source compares process numbers
 * only. Its list can include processes that GSD did not start, so it is not used.
 */
function listsByStartTime(): boolean {
  return typeof native.listDescendantProcesses === "function";
}

/**
 * Kill a process tree (the process and all its descendants).
 *
 * Kills children first (bottom-up) to prevent orphan re-parenting issues.
 * @param pid - Root process ID
 * @param signal - Signal to send (e.g. 9 for SIGKILL, 15 for SIGTERM). Ignored on Windows.
 * @returns Number of processes successfully killed. On Windows 0 with an older engine package.
 */
export function killTree(pid: number, signal: number): number {
  if (process.platform === "win32" && !listsByStartTime()) return 0;
  return native.killTree(pid, signal);
}

/**
 * List all descendant PIDs of a process.
 *
 * @param pid - Parent process ID
 * @returns Array of descendant PIDs (empty if no children or process doesn't exist).
 */
export function listDescendants(pid: number): number[] {
  if (process.platform === "win32" && !listsByStartTime()) return [];
  return native.listDescendants(pid);
}

/**
 * List all descendants of a process for {@link endDescendantProcess}, parents
 * before children.
 *
 * On Windows a process is listed only if its start time shows that it was
 * started by the process with its parent number. The list is empty if the start
 * times cannot be read, or if the engine package is older than this source.
 *
 * @param startTime - Windows only: list nothing if `pid` has another start time.
 */
export function listDescendantProcesses(pid: number, startTime?: string): DescendantProcess[] {
  if (process.platform !== "win32") return native.listDescendants(pid).map((child) => ({ pid: child }));
  return native.listDescendantProcesses?.(pid, startTime) ?? [];
}

/**
 * Start time of a process on Windows. Undefined if it cannot be read, on other
 * platforms, and with an older engine package.
 */
export function processStartTime(pid: number): string | undefined {
  if (process.platform !== "win32") return undefined;
  return native.processStartTime?.(pid) ?? undefined;
}

/**
 * End a process from {@link listDescendantProcesses}.
 *
 * On Windows it is ended (whatever the signal) only if its number still belongs
 * to the listed process. On macOS and Linux this is `process.kill(pid, signal)`,
 * including the errors it throws.
 *
 * @returns true if the signal was delivered or the process was ended.
 */
export function endDescendantProcess(target: DescendantProcess, signal: NodeJS.Signals): boolean {
  if (process.platform !== "win32") return process.kill(target.pid, signal);
  if (target.startTime === undefined) return false;
  return native.terminateProcess?.(target.pid, target.startTime) ?? false;
}

/**
 * Get the process group ID for a process.
 *
 * @param pid - Process ID
 * @returns Process group ID, or null if the process doesn't exist or on Windows.
 */
export function processGroupId(pid: number): number | null {
  return native.processGroupId(pid);
}

/**
 * Kill an entire process group.
 *
 * @param pgid - Process group ID
 * @param signal - Signal to send
 * @returns true if the signal was delivered, false on failure or Windows.
 */
export function killProcessGroup(pgid: number, signal: number): boolean {
  return native.killProcessGroup(pgid, signal);
}
