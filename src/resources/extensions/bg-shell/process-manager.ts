/**
 * Process lifecycle management: start, stop, restart, signal, state tracking,
 * process registry, and persistence.
 */

import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFileSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { getShellConfig, sanitizeCommand, killProcessTree, SHELL_COMMAND_ENV_VAR } from "@gsd/pi-coding-agent";
import { rewriteCommandWithRtk } from "../shared/rtk.js";
import type {
	BgProcess,
	BgProcessInfo,
	ProcessEvent,
	ProcessManifest,
	ProcessType,
	StartOptions,
} from "./types.js";
import {
	MAX_BUFFER_LINES,
	MAX_EVENTS,
	DEAD_PROCESS_TTL,
} from "./types.js";
import { restoreWindowsVTInput, formatUptime } from "./utilities.js";
import { analyzeLine } from "./output-formatter.js";
import { startPortProbing, transitionToReady } from "./readiness-detector.js";
import { userCommandEnv } from "../../shared/windows-program-lookup.js";

// ── Process Registry ───────────────────────────────────────────────────────

export const processes = new Map<string, BgProcess>();

/** Pending alerts to inject into the next agent context */
export let pendingAlerts: string[] = [];

const MAX_PENDING_ALERTS = 50;

/** Replace the pendingAlerts array (used by the extension entry point) */
export function setPendingAlerts(alerts: string[]): void {
	pendingAlerts = alerts;
}

export function addOutputLine(bg: BgProcess, stream: "stdout" | "stderr", line: string): void {
	bg.output.push({ stream, line, ts: Date.now() });
	if (stream === "stdout") bg.stdoutLineCount++;
	else bg.stderrLineCount++;
	if (bg.output.length > MAX_BUFFER_LINES) {
		const excess = bg.output.length - MAX_BUFFER_LINES;
		bg.output.splice(0, excess);
		// Adjust the read cursor so incremental delivery stays correct
		bg.lastReadIndex = Math.max(0, bg.lastReadIndex - excess);
	}
}

export function addEvent(bg: BgProcess, event: Omit<ProcessEvent, "timestamp">): void {
	const ev: ProcessEvent = { ...event, timestamp: Date.now() };
	bg.events.push(ev);
	if (bg.events.length > MAX_EVENTS) {
		bg.events.splice(0, bg.events.length - MAX_EVENTS);
	}
}

export function pushAlert(bg: BgProcess | null, message: string): void {
	const prefix = bg ? `[bg:${bg.id} ${bg.label}] ` : "";
	pendingAlerts.push(`${prefix}${message}`);
	if (pendingAlerts.length > MAX_PENDING_ALERTS) {
		pendingAlerts.splice(0, pendingAlerts.length - MAX_PENDING_ALERTS);
	}
}

export function getInfo(p: BgProcess): BgProcessInfo {
	return {
		id: p.id,
		label: p.label,
		command: p.command,
		cwd: p.cwd,
		ownerSessionFile: p.ownerSessionFile,
		persistAcrossSessions: p.persistAcrossSessions,
		startedAt: p.startedAt,
		alive: p.alive,
		exitCode: p.exitCode,
		signal: p.signal,
		outputLines: p.output.length,
		stdoutLines: p.stdoutLineCount,
		stderrLines: p.stderrLineCount,
		status: p.status,
		processType: p.processType,
		ports: p.ports,
		urls: p.urls,
		group: p.group,
		restartCount: p.restartCount,
		uptime: formatUptime(Date.now() - p.startedAt),
		recentErrorCount: p.recentErrors.length,
		recentWarningCount: p.recentWarnings.length,
		eventCount: p.events.length,
	};
}

// ── Process Type Detection ─────────────────────────────────────────────────

export function detectProcessType(command: string): ProcessType {
	const cmd = command.toLowerCase();

	// Server patterns
	if (
		/\b(serve|server|dev|start)\b/.test(cmd) &&
		/\b(npm|yarn|pnpm|bun|node|next|vite|nuxt|astro|remix|gatsby|uvicorn|flask|django|rails|cargo)\b/.test(cmd)
	) return "server";
	if (/\b(uvicorn|gunicorn|flask\s+run|manage\.py\s+runserver|rails\s+s)\b/.test(cmd)) return "server";
	if (/\b(http-server|live-server|serve)\b/.test(cmd)) return "server";

	// Build patterns
	if (/\b(build|compile|make|tsc|webpack|rollup|esbuild|swc)\b/.test(cmd)) {
		if (/\b(watch|--watch|-w)\b/.test(cmd)) return "watcher";
		return "build";
	}

	// Test patterns
	if (/\b(test|jest|vitest|mocha|pytest|cargo\s+test|go\s+test|rspec)\b/.test(cmd)) return "test";

	// Watcher patterns
	if (/\b(watch|nodemon|chokidar|fswatch|inotifywait)\b/.test(cmd)) return "watcher";

	return "generic";
}

// ── Process Start ──────────────────────────────────────────────────────────

export function startProcess(opts: StartOptions): BgProcess {
	const id = randomUUID().slice(0, 8);
	const processType = opts.type || detectProcessType(opts.command);

	const env = { ...userCommandEnv(), ...(opts.env || {}) };

	const { shell, args: shellArgs, commandTransport } = getShellConfig();
	// Shell sessions default to the user's shell if no command specified
	const command = processType === "shell" && !opts.command
		? shell
		: rewriteCommandWithRtk(opts.command);
	const shellCommand = sanitizeCommand(command);
	const commandInEnv = commandTransport === "env";
	const proc = spawn(shell, commandInEnv ? shellArgs : [...shellArgs, shellCommand], {
		cwd: opts.cwd,
		stdio: ["pipe", "pipe", "pipe"],
		env: commandInEnv ? { ...env, [SHELL_COMMAND_ENV_VAR]: shellCommand } : env,
		detached: process.platform !== "win32",
	});

	const bg: BgProcess = {
		id,
		label: opts.label || command.slice(0, 60),
		command,
		cwd: opts.cwd,
		ownerSessionFile: opts.ownerSessionFile ?? null,
		persistAcrossSessions: opts.persistAcrossSessions ?? false,
		startedAt: Date.now(),
		proc,
		output: [],
		exitCode: null,
		signal: null,
		alive: true,
		lastReadIndex: 0,
		processType,
		status: "starting",
		ports: [],
		urls: [],
		recentErrors: [],
		recentWarnings: [],
		events: [],
		readyPattern: opts.readyPattern || null,
		readyPort: opts.readyPort || null,
		wasReady: false,
		group: opts.group || null,
		lastErrorCount: 0,
		lastWarningCount: 0,
		stdoutLineCount: 0,
		stderrLineCount: 0,
		restartCount: 0,
		startConfig: {
			command,
			cwd: opts.cwd,
			label: opts.label || command.slice(0, 60),
			processType,
			ownerSessionFile: opts.ownerSessionFile ?? null,
			persistAcrossSessions: opts.persistAcrossSessions ?? false,
			readyPattern: opts.readyPattern || null,
			readyPort: opts.readyPort || null,
			group: opts.group || null,
		},
	};

	addEvent(bg, { type: "started", detail: `Process started: ${command.slice(0, 100)}` });

	proc.stdout?.on("data", (chunk: Buffer) => {
		const lines = chunk.toString().split("\n");
		for (const line of lines) {
			if (line.length > 0) {
				addOutputLine(bg, "stdout", line);
				analyzeLine(bg, line, "stdout");
			}
		}
	});

	proc.stderr?.on("data", (chunk: Buffer) => {
		const lines = chunk.toString().split("\n");
		for (const line of lines) {
			if (line.length > 0) {
				addOutputLine(bg, "stderr", line);
				analyzeLine(bg, line, "stderr");
			}
		}
	});

	proc.on("exit", (code, sig) => {
		restoreWindowsVTInput();
		bg.alive = false;
		bg.exitCode = code;
		bg.signal = sig ?? null;

		if (code === 0) {
			bg.status = "exited";
			addEvent(bg, { type: "exited", detail: `Exited cleanly (code 0)` });
		} else {
			bg.status = "crashed";
			const lastErrors = bg.recentErrors.slice(-3).join("; ");
			const detail = `Crashed with code ${code}${sig ? ` (signal ${sig})` : ""}${lastErrors ? ` — ${lastErrors}` : ""}`;
			addEvent(bg, {
				type: "crashed",
				detail,
				data: { exitCode: code, signal: sig, lastErrors: bg.recentErrors.slice(-5) },
			});
			pushAlert(bg, `CRASHED (code ${code})${lastErrors ? `: ${lastErrors.slice(0, 120)}` : ""}`);
		}
	});

	proc.on("error", (err) => {
		bg.alive = false;
		bg.status = "crashed";
		addOutputLine(bg, "stderr", `[spawn error] ${err.message}`);
		addEvent(bg, { type: "crashed", detail: `Spawn error: ${err.message}` });
		pushAlert(bg, `spawn error: ${err.message}`);
	});

	// Port probing for server-type processes
	if (bg.readyPort) {
		startPortProbing(bg, bg.readyPort, opts.readyTimeout);
	}

	// Shell sessions are ready immediately after spawn
	if (bg.processType === "shell") {
		setTimeout(() => {
			if (bg.alive && bg.status === "starting") {
				transitionToReady(bg, "Shell session initialized");
			}
		}, 200);
	}

	processes.set(id, bg);
	return bg;
}

// ── Process Kill ───────────────────────────────────────────────────────────

/**
 * Gracefully terminate a process and its tree using the shared killProcessTree
 * ladder (SIGTERM → grace window → SIGKILL), the same path bash/async_bash/exec
 * use. This is the "I want it dead, cleanly" intent — use it for the `kill`
 * action, `restart`, and session cleanup. For sending a SPECIFIC signal the
 * agent chose on purpose (SIGINT, SIGHUP, …) use killProcess(), which delivers
 * that exact signal once and does not escalate.
 *
 * `graceMs` overrides the SIGTERM→SIGKILL window (default: killProcessTree's 5s);
 * session cleanup passes a shorter grace so it stays snappy between units.
 *
 * Returns false only when the process is unknown/already dead; the actual
 * SIGKILL escalation fires asynchronously after the grace window, so callers
 * should not assume the process is dead the instant this returns.
 */
export function terminateProcess(id: string, graceMs?: number): boolean {
	const bg = processes.get(id);
	if (!bg) return false;
	if (!bg.alive) return true;
	if (!bg.proc.pid) {
		// No pid to target a tree; fall back to a direct graceful signal.
		try { bg.proc.kill("SIGTERM"); } catch { /* already gone */ }
		return true;
	}
	killProcessTree(bg.proc.pid, graceMs !== undefined ? { graceMs } : undefined);
	return true;
}

export function killProcess(id: string, sig: NodeJS.Signals = "SIGTERM"): boolean {
	const bg = processes.get(id);
	if (!bg) return false;
	if (!bg.alive) return true;
	try {
		if (process.platform === "win32") {
			// Windows: use taskkill /F /T to force-kill the entire process tree.
			// process.kill(-pid) (Unix process groups) does not work on Windows.
			if (bg.proc.pid) {
				const result = spawnSync("taskkill", ["/F", "/T", "/PID", String(bg.proc.pid)], {
					timeout: 5000,
					encoding: "utf-8",
				});
				if (result.status !== 0 && result.status !== 128) {
					// taskkill failed — try the direct kill as fallback
					bg.proc.kill(sig);
				}
			} else {
				bg.proc.kill(sig);
			}
		} else {
			// Unix/macOS: kill the process group via negative PID
			if (bg.proc.pid) {
				try {
					process.kill(-bg.proc.pid, sig);
				} catch {
					bg.proc.kill(sig);
				}
			} else {
				bg.proc.kill(sig);
			}
		}
		return true;
	} catch {
		return false;
	}
}

// ── Process Restart ────────────────────────────────────────────────────────

export async function restartProcess(id: string): Promise<BgProcess | null> {
	const old = processes.get(id);
	if (!old) return null;

	const config = old.startConfig;
	const restartCount = old.restartCount + 1;

	// Kill old process via the graceful ladder, then wait for it to actually die.
	// killProcessTree escalates SIGTERM → grace → SIGKILL asynchronously, so poll
	// for death rather than assuming a fixed sleep is enough.
	if (old.alive) {
		terminateProcess(id);
		const deadline = Date.now() + 6_000; // grace (5s) + slack
		while (old.alive && Date.now() < deadline) {
			await new Promise(r => setTimeout(r, 100));
		}
	}
	processes.delete(id);

	// Start new one
	const newBg = startProcess({
		command: config.command,
		cwd: config.cwd,
		label: config.label,
		type: config.processType,
		ownerSessionFile: config.ownerSessionFile,
		persistAcrossSessions: config.persistAcrossSessions,
		readyPattern: config.readyPattern || undefined,
		readyPort: config.readyPort || undefined,
		group: config.group || undefined,
	});
	newBg.restartCount = restartCount;

	return newBg;
}

// ── Group Operations ───────────────────────────────────────────────────────

export function getGroupProcesses(group: string): BgProcess[] {
	return Array.from(processes.values()).filter(p => p.group === group);
}

export function getGroupStatus(group: string): {
	group: string;
	healthy: boolean;
	processes: { id: string; label: string; status: import("./types.js").ProcessStatus; alive: boolean }[];
} {
	const procs = getGroupProcesses(group);
	const healthy = procs.length > 0 && procs.every(p => p.alive && (p.status === "ready" || p.status === "starting"));
	return {
		group,
		healthy,
		processes: procs.map(p => ({
			id: p.id,
			label: p.label,
			status: p.status,
			alive: p.alive,
		})),
	};
}

// ── Cleanup ────────────────────────────────────────────────────────────────

export function pruneDeadProcesses(): void {
	const now = Date.now();
	for (const [id, bg] of processes) {
		if (!bg.alive) {
			const ttl = bg.processType === "shell" ? DEAD_PROCESS_TTL * 6 : DEAD_PROCESS_TTL;
			if (now - bg.startedAt > ttl) {
				processes.delete(id);
			}
		}
	}
}

export function cleanupAll(): void {
	// Deliberately a bare, synchronous SIGKILL — not the graceful ladder. This runs
	// from process 'exit'/signal handlers where timers no longer fire, so a deferred
	// SIGKILL would never be delivered and children would be orphaned when we vanish.
	// Immediate force-kill is the correct teardown semantics here.
	for (const [id, bg] of processes) {
		if (bg.alive) killProcess(id, "SIGKILL");
	}
	processes.clear();
}

async function waitForProcessExit(bg: BgProcess, timeoutMs: number): Promise<boolean> {
	if (!bg.alive) return true;
	await new Promise<void>((resolve) => {
		const done = () => resolve();
		const timer = setTimeout(done, timeoutMs);
		bg.proc.once("exit", () => {
			clearTimeout(timer);
			resolve();
		});
	});
	return !bg.alive;
}

/**
 * Terminate the alive, non-persistent processes owned by a session, gracefully.
 * Routes through the shared killProcessTree ladder (SIGTERM → grace → SIGKILL)
 * via terminateProcess, with a short grace (default 300ms) so cleanup between
 * units stays snappy; killProcessTree handles the SIGKILL escalation itself, so
 * there is no separate force-kill pass here.
 */
export async function cleanupSessionProcesses(
	sessionFile: string,
	options?: { graceMs?: number },
): Promise<string[]> {
	const graceMs = Math.max(0, options?.graceMs ?? 300);
	const matches = Array.from(processes.values()).filter(
		(bg) => bg.alive && !bg.persistAcrossSessions && bg.ownerSessionFile === sessionFile,
	);
	if (matches.length === 0) return [];

	for (const bg of matches) {
		terminateProcess(bg.id, graceMs);
	}
	if (graceMs > 0) {
		// Wait past the grace so the SIGKILL escalation has fired and exits are observed.
		await Promise.all(matches.map((bg) => waitForProcessExit(bg, graceMs + 200)));
	}
	return matches.map((bg) => bg.id);
}

// ── Persistence ────────────────────────────────────────────────────────────

export function getManifestPath(cwd: string): string {
	const dir = join(cwd, ".bg-shell");
	if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
	return join(dir, "manifest.json");
}

export function persistManifest(cwd: string): void {
	try {
		const manifest: ProcessManifest[] = Array.from(processes.values())
			.filter(p => p.alive)
			.map(p => ({
				id: p.id,
				label: p.label,
				command: p.command,
				cwd: p.cwd,
				ownerSessionFile: p.ownerSessionFile,
				persistAcrossSessions: p.persistAcrossSessions,
				startedAt: p.startedAt,
				processType: p.processType,
				group: p.group,
				readyPattern: p.readyPattern,
				readyPort: p.readyPort,
				pid: p.proc.pid,
			}));
		const path = getManifestPath(cwd);
		// A list without processes is needed only to replace an older one.
		if (manifest.length === 0 && !existsSync(path)) return;
		writeFileSync(path, JSON.stringify(manifest, null, 2));
	} catch { /* best effort */ }
}

export function loadManifest(cwd: string): ProcessManifest[] {
	try {
		const path = getManifestPath(cwd);
		if (existsSync(path)) {
			return JSON.parse(readFileSync(path, "utf-8"));
		}
	} catch { /* best effort */ }
	return [];
}
