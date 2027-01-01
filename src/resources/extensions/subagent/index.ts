/**
 * Subagent Tool - Delegate tasks to specialized agents
 *
 * Spawns a separate `pi` process for each subagent invocation,
 * giving it an isolated context window.
 *
 * Supports three modes:
 *   - Single: { agent: "name", task: "..." }
 *   - Parallel: { tasks: [{ agent: "name", task: "..." }, ...] }
 *   - Chain: { chain: [{ agent: "name", task: "... {previous} ..." }, ...] }
 *
 * Uses JSON mode to capture structured output from subagents.
 */

import { spawn, type ChildProcess } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { FinalAnswer, isCutText } from "@gsd/agent-core";
import type { AgentToolResult } from "@gsd/pi-agent-core";
import type { Message } from "@gsd/pi-ai";
import { StringEnum, Type } from "@gsd/pi-ai";
import { type ExtensionAPI, getMarkdownTheme, terminateProcessTree } from "@gsd/pi-coding-agent";
import { Container, Markdown, Spacer, Text } from "@gsd/pi-tui";
import { formatTokenCount } from "../shared/mod.js";
import { getCurrentPhase } from "../shared/gsd-phase-state.js";
import { recordDelegation } from "../shared/gsd-session-metadata.js";
import { type AgentConfig, type AgentScope, discoverAgents } from "./agents.js";
import {
	type IsolationEnvironment,
	type IsolationMode,
	type MergeResult,
	createIsolation,
	mergeDeltaPatches,
	readIsolationMode,
} from "./isolation.js";
import {
	registerWorker,
	updateWorker,
	updateWorkerIdentity,
	formatWorkerIdentity,
	formatWorkerModelTokens,
} from "./worker-registry.js";
import { loadEffectiveGSDPreferences } from "../gsd/preferences.js";
import { emitJournalEvent } from "../gsd/journal.js";
import { CmuxClient, shellEscape } from "../cmux/index.js";
import {
	buildShellEnvAssignments,
	buildShellEnvUnsets,
	buildSubagentProcessArgs,
	createSubagentLaunchPlan,
	isSubagentChildProcess,
	resolveSubagentProjectRoot,
	type SubagentContextMode,
	type SubagentSessionArgs,
} from "./launch.js";
import { resolveSubagentWorktreeCwd } from "./worktree-cwd.js";
import { QUESTION_CHANNEL_DIR_ENV } from "../shared/question-channel.js";
import {
	startQuestionChannelWatcher,
	type ForwarderQuestionCtx,
	type QuestionChannelWatcher,
} from "./question-forwarding.js";
import {
	SubagentRunStore,
	createInitialRunRecord,
	createSubagentTrackingName,
	defaultSubagentRunStoreDir,
	deriveRunStatus,
	isProcessAlive,
	type SubagentChildArtifact,
	type SubagentRunMode,
	type SubagentRunRecord,
	type SubagentRunStatus,
} from "./run-store.js";
import { scanPersistedSubagentRuns } from "./persisted-run-scan.js";

export { buildSubagentProcessArgs } from "./launch.js";

const MAX_PARALLEL_TASKS = 8;
const MAX_CONCURRENCY = 4;
const COLLAPSED_ITEM_COUNT = 10;
// How often the direct-spawn wait revalidates the child's pid, and how long a
// suspected death is re-checked before acting (guards a racing exit write).
// Values from the #2364 report; the poll is ESRCH-only so healthy long runs —
// deliberately exempt from stall detection — are never touched.
const LIVENESS_POLL_INTERVAL_MS = 30_000;
const LIVENESS_DEATH_GRACE_MS = 5_000;
// How often the cmux-split tailer re-reads the wrapper's teed stdout (#2835).
// Same sub-300ms feel as the exit/pid wait loop's 150ms existence poll; each
// tick reads only the byte range appended since the last read, so the cost is
// one small read per tick, not a file re-scan.
const CMUX_STDOUT_TAIL_INTERVAL_MS = 250;

const liveSubagentProcesses = new Set<ChildProcess>();

async function stopLiveSubagents(): Promise<void> {
	const active = Array.from(liveSubagentProcesses);
	if (active.length === 0) return;

	for (const proc of active) {
		try {
			terminateProcessTree(proc, "SIGTERM");
		} catch {
			/* ignore */
		}
	}

	await Promise.all(
		active.map(
			(proc) =>
				new Promise<void>((resolve) => {
					const done = () => resolve();
					const timer = setTimeout(done, 500);
					proc.once("exit", () => {
						clearTimeout(timer);
						resolve();
					});
				}),
		),
	);

	for (const proc of active) {
		if (proc.exitCode === null) {
			try {
				terminateProcessTree(proc, "SIGKILL");
			} catch {
				/* ignore */
			}
		}
	}
}

function formatUsageStats(
	usage: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		cost: number;
		contextTokens?: number;
		turns?: number;
	},
	model?: string,
): string {
	const parts: string[] = [];
	if (usage.turns) parts.push(`${usage.turns} turn${usage.turns > 1 ? "s" : ""}`);
	if (usage.input) parts.push(`↑${formatTokenCount(usage.input)}`);
	if (usage.output) parts.push(`↓${formatTokenCount(usage.output)}`);
	if (usage.cacheRead) parts.push(`R${formatTokenCount(usage.cacheRead)}`);
	if (usage.cacheWrite) parts.push(`W${formatTokenCount(usage.cacheWrite)}`);
	if (usage.cost) parts.push(`$${(Number(usage.cost) || 0).toFixed(4)}`);
	if (usage.contextTokens && usage.contextTokens > 0) {
		parts.push(`ctx:${formatTokenCount(usage.contextTokens)}`);
	}
	if (model) parts.push(model);
	return parts.join(" ");
}

/**
 * Compact per-child cost token for the collapsed batch overview (#2822):
 * `$0.0123` once the provider reported billable usage, "" while usage is
 * still pending (the batch subtotal's `N pending usage` covers those) or
 * the value is not a usable positive number. Mirrors formatUsageStats's
 * cost formatting so both views read identically.
 */
function formatChildCost(usage: { cost: number } | undefined): string {
	const cost = Number(usage?.cost);
	return Number.isFinite(cost) && cost > 0 ? `$${cost.toFixed(4)}` : "";
}

/**
 * Parent-session sink for child usage (#2821): `SessionManager.addExternalUsage`.
 * Structural so tests can stub it; absent sink (stale harness, mock ctx) means
 * reconciliation is skipped — usage visibility is observability and must never
 * affect execution.
 */
type ExternalUsageSink = {
	addExternalUsage?: (
		key: string,
		usage: { input: number; output: number; cacheRead: number; cacheWrite: number; cost: number },
	) => void;
};

/** Capture the dispatch's owner before queued slots or retries can begin in a different session. */
function bindDispatchUsageSink(sessionManager: (ExternalUsageSink & { getSessionId?: () => string }) | undefined): ExternalUsageSink {
	if (!sessionManager || typeof sessionManager.addExternalUsage !== "function" || typeof sessionManager.getSessionId !== "function") return {};
	let ownerId: string;
	try { ownerId = sessionManager.getSessionId(); } catch { return {}; }
	if (!ownerId) return {};
	return {
		addExternalUsage(key, usage) {
			// The SessionManager still reconciles each attempt's high-water and generation.
			// This guard covers attempts whose keys did not exist before a session switch.
			if (sessionManager.getSessionId?.() === ownerId) sessionManager.addExternalUsage?.(key, usage);
		},
	};
}

/**
 * Reconcile a child's cumulative provider-reported usage into the parent
 * session's external-usage accumulator (#2821). The sink banks only positive
 * deltas per stable child key, so repeated or late partial updates never
 * double count and the footer total stays `parent + reconciled children`.
 */
function reconcileChildUsage(
	sink: ExternalUsageSink | undefined,
	key: string,
	usage: UsageStats,
): void {
	if (!sink || typeof sink.addExternalUsage !== "function") return;
	try {
		sink.addExternalUsage(key, {
			input: usage.input,
			output: usage.output,
			cacheRead: usage.cacheRead,
			cacheWrite: usage.cacheWrite,
			cost: usage.cost,
		});
	} catch {
		/* ignore — usage visibility is observability; execution remains authoritative */
	}
}

function formatToolCall(
	toolName: string,
	args: Record<string, unknown>,
	themeFg: (color: any, text: string) => string,
): string {
	const shortenPath = (p: string) => {
		const home = os.homedir();
		return p.startsWith(home) ? `~${p.slice(home.length)}` : p;
	};

	switch (toolName) {
		case "bash": {
			const command = (args.command as string) || "...";
			const preview = command.length > 60 ? `${command.slice(0, 60)}...` : command;
			return themeFg("muted", "$ ") + themeFg("toolOutput", preview);
		}
		case "read": {
			const rawPath = (args.file_path || args.path || "...") as string;
			const filePath = shortenPath(rawPath);
			const offset = args.offset as number | undefined;
			const limit = args.limit as number | undefined;
			let text = themeFg("accent", filePath);
			if (offset !== undefined || limit !== undefined) {
				const startLine = offset ?? 1;
				const endLine = limit !== undefined ? startLine + limit - 1 : "";
				text += themeFg("warning", `:${startLine}${endLine ? `-${endLine}` : ""}`);
			}
			return themeFg("muted", "read ") + text;
		}
		case "write": {
			const rawPath = (args.file_path || args.path || "...") as string;
			const filePath = shortenPath(rawPath);
			const content = (args.content || "") as string;
			const lines = content.split("\n").length;
			let text = themeFg("muted", "write ") + themeFg("accent", filePath);
			if (lines > 1) text += themeFg("dim", ` (${lines} lines)`);
			return text;
		}
		case "edit": {
			const rawPath = (args.file_path || args.path || "...") as string;
			return themeFg("muted", "edit ") + themeFg("accent", shortenPath(rawPath));
		}
		case "ls": {
			const rawPath = (args.path || ".") as string;
			return themeFg("muted", "ls ") + themeFg("accent", shortenPath(rawPath));
		}
		case "find": {
			const pattern = (args.pattern || "*") as string;
			const rawPath = (args.path || ".") as string;
			return themeFg("muted", "find ") + themeFg("accent", pattern) + themeFg("dim", ` in ${shortenPath(rawPath)}`);
		}
		case "grep": {
			const pattern = (args.pattern || "") as string;
			const rawPath = (args.path || ".") as string;
			return (
				themeFg("muted", "grep ") +
				themeFg("accent", `/${pattern}/`) +
				themeFg("dim", ` in ${shortenPath(rawPath)}`)
			);
		}
		default: {
			const argsStr = JSON.stringify(args);
			const preview = argsStr.length > 50 ? `${argsStr.slice(0, 50)}...` : argsStr;
			return themeFg("accent", toolName) + themeFg("dim", ` ${preview}`);
		}
	}
}

interface UsageStats {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	contextTokens: number;
	turns: number;
}

interface SingleResult {
	agent: string;
	trackingName?: string;
	agentSource: "user" | "project" | "unknown";
	task: string;
	exitCode: number;
	running?: boolean;
	messages: Message[];
	stderr: string;
	usage: UsageStats;
	model?: string;
	/** Provider-reported model when it differs from the requested `model` (#2396) */
	reportedModel?: string;
	thinking?: string;
	/** When this child started executing (#2396) */
	startedAt?: number;
	/** When this child reached a terminal state (#2396) */
	completedAt?: number;
	stopReason?: string;
	errorMessage?: string;
	sessionFile?: string;
	mergeResult?: MergeResult;
	step?: number;
}

interface SubagentDetails {
	mode: "single" | "parallel" | "chain";
	agentScope: AgentScope;
	projectAgentsDir: string | null;
	results: SingleResult[];
	/**
	 * Persisted run snapshot for action: "status" (#2928). Present only there;
	 * lets the renderer separate lifecycle facts from each child's authored
	 * report instead of flattening both into one plain-text fallback.
	 */
	runRecord?: NonNullable<ReturnType<SubagentRunStore["get"]>>;
}

function getFinalOutput(messages: Message[]): string {
	if (messages.some(isCutText)) {
		const answer = new FinalAnswer();
		for (const message of messages) answer.add(message);
		return answer.parts.join("\n");
	}
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		const text = msg.role === "assistant" && msg.content.find(p => p.type === "text");
		if (text) return text.text;
	}
	return "";
}

type DisplayItem = { type: "text"; text: string } | { type: "toolCall"; name: string; args: Record<string, any> };

function getDisplayItems(messages: Message[]): DisplayItem[] {
	const items: DisplayItem[] = [];
	for (const msg of messages) {
		if (msg.role === "assistant") {
			for (const part of msg.content) {
				if (part.type === "text") items.push({ type: "text", text: part.text });
				else if (part.type === "toolCall") items.push({ type: "toolCall", name: part.name, args: part.arguments });
			}
		}
	}
	return items;
}

async function mapWithConcurrencyLimit<TIn, TOut>(
	items: TIn[],
	concurrency: number,
	fn: (item: TIn, index: number) => Promise<TOut>,
): Promise<TOut[]> {
	if (items.length === 0) return [];
	const limit = Math.max(1, Math.min(concurrency, items.length));
	const results: TOut[] = new Array(items.length);
	let nextIndex = 0;
	const workers = new Array(limit).fill(null).map(async () => {
		while (true) {
			const current = nextIndex++;
			if (current >= items.length) return;
			results[current] = await fn(items[current], current);
		}
	});
	await Promise.all(workers);
	return results;
}

function writePromptToTempFile(agentName: string, prompt: string): { dir: string; filePath: string } {
	const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-"));
	const safeName = agentName.replace(/[^\w.-]+/g, "_");
	const filePath = path.join(tmpDir, `prompt-${safeName}.md`);
	fs.writeFileSync(filePath, prompt, { encoding: "utf-8", mode: 0o600 });
	return { dir: tmpDir, filePath };
}

function processSubagentEventLine(
	line: string,
	currentResult: SingleResult,
	emitUpdate: () => void,
): void {
	if (!line.trim()) return;
	let event: any;
	try {
		event = JSON.parse(line);
	} catch {
		return;
	}

	if (event.type === "message_end" && event.message) {
		const msg = event.message as Message;
		currentResult.messages.push(msg);

		if (msg.role === "assistant") {
			if (event.toolWarning) {
				const answer = msg.content.find(part => part.type === "text");
				if (answer?.text.trim()) answer.text = `${event.toolWarning}\n${answer.text}`;
			}
			currentResult.usage.turns++;
			const usage = msg.usage;
			if (usage) {
				currentResult.usage.input += usage.input || 0;
				currentResult.usage.output += usage.output || 0;
				currentResult.usage.cacheRead += usage.cacheRead || 0;
				currentResult.usage.cacheWrite += usage.cacheWrite || 0;
				currentResult.usage.cost += usage.cost?.total || 0;
				currentResult.usage.contextTokens = usage.totalTokens || 0;
			}
			const reportedModel = typeof msg.model === "string" ? msg.model.trim() : "";
			if (reportedModel) {
				if (!currentResult.model) currentResult.model = reportedModel;
				else currentResult.reportedModel = currentResult.model === reportedModel ? undefined : reportedModel;
			}
			if (msg.stopReason) currentResult.stopReason = msg.stopReason;
			if (msg.errorMessage) currentResult.errorMessage = msg.errorMessage;
		}
		emitUpdate();
	}

	if (event.type === "tool_result_end" && event.message) {
		currentResult.messages.push(event.message as Message);
		emitUpdate();
	}
}

async function waitForFile(filePath: string, signal: AbortSignal | undefined, timeoutMs = 30 * 60 * 1000): Promise<boolean> {
	const started = Date.now();
	while (Date.now() - started < timeoutMs) {
		if (signal?.aborted) return false;
		if (fs.existsSync(filePath)) return true;
		await new Promise((resolve) => setTimeout(resolve, 150));
	}
	return false;
}

// A wrapper receipt is a single decimal integer, not a best-effort parse.
// Never turn malformed or partially published data into a successful exit.
function readCmuxReceipt(filePath: string, minimum: number, maximum: number): number | undefined {
	let value: string;
	try {
		const expected = fs.lstatSync(filePath);
		if (!expected.isFile() || expected.size > 32) return undefined;
		// POSIX nonblocking/no-follow open rejects raced FIFO and symlink
		// replacements, including a symlink to the original inode.
		// Windows uses ordinary read-only open and the identity checks below.
		const noFollow = fs.constants.O_NOFOLLOW;
		if (process.platform !== "win32" && !noFollow) return undefined;
		const flags = fs.constants.O_RDONLY | (process.platform === "win32" ? 0 : (fs.constants.O_NONBLOCK ?? 0) | noFollow);
		const fd = fs.openSync(filePath, flags);
		try {
			const opened = fs.fstatSync(fd);
			if (!opened.isFile() || opened.dev !== expected.dev || opened.ino !== expected.ino || opened.size > 32) {
				return undefined;
			}
			const bytes = Buffer.alloc(33);
			const count = fs.readSync(fd, bytes, 0, bytes.length, null);
			if (count > 32 || count !== opened.size) return undefined;
			value = bytes.subarray(0, count).toString("utf-8").trim();
		} finally {
			fs.closeSync(fd);
		}
	} catch {
		// Missing, replaced or unreadable receipts are absent evidence,
		// never a successful exit and never an exception from teardown.
		return undefined;
	}
	if (!/^(0|[1-9]\d*)$/.test(value)) return undefined;
	const parsed = Number(value);
	return Number.isSafeInteger(parsed) && parsed >= minimum && parsed <= maximum ? parsed : undefined;
}

type CmuxExitWaitOutcome =
	| { outcome: "exit" }
	| { outcome: "wrapper-died"; wrapperPid: number }
	| { outcome: "timeout" }
	| { outcome: "aborted" };

/**
 * Wait for the cmux wrapper's exit.code while revalidating the wrapper
 * shell's pid (#2652). The wrapper is the only handle this process has: it
 * owns the exit.code write, so if it dies the wait can never resolve on its
 * own and would burn the full 30-minute ceiling. Same semantics as the
 * direct-spawn poll (#2364): only ESRCH proves death (EPERM means alive,
 * pid reuse stays conservatively alive), the first check runs as soon as
 * the pid file appears, then every LIVENESS_POLL_INTERVAL_MS, and a
 * suspected death is re-checked once after LIVENESS_DEATH_GRACE_MS so a
 * racing exit write wins.
 */
async function waitForExitFileWithWrapperLiveness(
	exitPath: string,
	pidPath: string,
	signal: AbortSignal | undefined,
	onWrapperPid: (pid: number) => void,
	timeoutMs = 30 * 60 * 1000,
): Promise<CmuxExitWaitOutcome> {
	const started = Date.now();
	let wrapperPid: number | null = null;
	let lastPollAt = 0;
	while (Date.now() - started < timeoutMs) {
		// Observe a published wrapper even when cancellation raced dispatch
		// acknowledgement. Cancellation still outranks the exit/death verdict.
		if (wrapperPid === null) {
			const parsed = readCmuxReceipt(pidPath, 1, 0x7fffffff);
			if (parsed !== undefined) {
				wrapperPid = parsed;
				onWrapperPid(parsed);
			}
		}
		if (signal?.aborted) return { outcome: "aborted" };
		if (fs.existsSync(exitPath)) return { outcome: "exit" };
		if (wrapperPid !== null && Date.now() - lastPollAt >= LIVENESS_POLL_INTERVAL_MS) {
			lastPollAt = Date.now();
			if (!isProcessAlive(wrapperPid)) {
				await new Promise((resolve) => setTimeout(resolve, LIVENESS_DEATH_GRACE_MS));
				// Cancellation and the deadline outrank the death verdict after
				// the grace sleep: an abort must keep its interrupted semantics,
				// never a post-cancellation "exit".
				if (signal?.aborted) return { outcome: "aborted" };
				if (fs.existsSync(exitPath)) return { outcome: "exit" };
				if (Date.now() - started >= timeoutMs) return { outcome: "timeout" };
				if (!isProcessAlive(wrapperPid)) return { outcome: "wrapper-died", wrapperPid };
				// The pid was reused between the two checks: conservatively
				// alive; later polls keep re-checking.
			}
		}
		await new Promise((resolve) => setTimeout(resolve, 150));
	}
	return { outcome: signal?.aborted ? "aborted" : "timeout" };
}

type OnUpdateCallback = (partial: AgentToolResult<SubagentDetails>) => void;

/**
 * Incrementally tail the cmux wrapper's teed stdout while the child runs
 * (#2835). The wrapper pipeline is `node … | tee stdout.jsonl`, so child
 * events land on disk as the child emits them; complete `\n`-terminated
 * records are fed through the same processSubagentEventLine path as
 * direct-spawn children, giving live activity and per-turn usage
 * reconciliation. Exactly-once is positional, not heuristic: consumed bytes
 * are tracked by offset and never re-read, so the completion paths drain only
 * the unconsumed tail instead of re-parsing the file (a full re-read would
 * double usage and duplicate messages). The pending buffer stays raw bytes
 * until a newline arrives, so a multi-byte UTF-8 character split across reads
 * is only decoded once complete; a trailing record without a final newline is
 * processed by drain once the writer is done.
 */
function createCmuxStdoutTailer(
	stdoutPath: string,
	currentResult: SingleResult,
	emitUpdate: () => void,
) {
	let readOffset = 0;
	let pending: Buffer = Buffer.alloc(0);

	const consume = (chunk: Buffer) => {
		pending = pending.length === 0 ? chunk : Buffer.concat([pending, chunk]);
		while (true) {
			const newline = pending.indexOf(0x0a);
			if (newline === -1) break;
			const line = pending.subarray(0, newline).toString("utf-8");
			pending = pending.subarray(newline + 1);
			processSubagentEventLine(line, currentResult, emitUpdate);
		}
	};

	const readNewBytes = (flush: boolean) => {
		let size: number;
		try {
			size = fs.statSync(stdoutPath).size;
		} catch (err) {
			if (flush && (err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
			return; // tee has not created the file yet; nothing to tail
		}
		if (size < readOffset) {
			// The private tmp output was truncated or replaced: already
			// processed events stay authoritative and the lost region is
			// skipped rather than re-processed (no double count); a child
			// that lost its whole transcript is surfaced at completion by
			// markMissingFinalResponse / the real exit code.
			readOffset = size;
			pending = Buffer.alloc(0);
		}
		// Read through the size captured above: a single readSync may return
		// short, and drain has no next tick to pick up the remainder.
		while (readOffset < size) {
			const fd = fs.openSync(stdoutPath, "r");
			try {
				const chunk = Buffer.alloc(size - readOffset);
				const bytesRead = fs.readSync(fd, chunk, 0, chunk.length, readOffset);
				if (bytesRead <= 0) break; // zero-progress guard: never spin
				readOffset += bytesRead;
				consume(chunk.subarray(0, bytesRead));
			} finally {
				fs.closeSync(fd);
			}
		}
		if (flush && pending.length > 0) {
			// The writer has exited, so a buffered record without a trailing
			// newline is complete; process and reset — even when this drain
			// saw no new bytes.
			const line = pending.toString("utf-8");
			pending = Buffer.alloc(0);
			processSubagentEventLine(line, currentResult, emitUpdate);
		}
	};

	return {
		poll: () => {
			try {
				readNewBytes(false);
			} catch {
				/* transient read failure (e.g. EBUSY/EACCES): retry next tick */
			}
		},
		/** Final pass after the exit file exists (tee has flushed by then): process every remaining byte. */
		drain: () => readNewBytes(true),
	};
}

interface TaskParam {
	agent: string;
	task: string;
	cwd?: string;
	model?: string;
	thinking?: string;
	context?: SubagentContextMode;
}

interface ChainParam extends TaskParam {}

function resultStatus(result: SingleResult): SubagentRunStatus {
	if (result.stopReason === "aborted") return "interrupted";
	return result.exitCode === 0 ? "succeeded" : "failed";
}

function resultToChildArtifact(result: SingleResult, index: number, cwd?: string): SubagentChildArtifact {
	const running = result.running === true || result.exitCode === -1;
	return {
		index,
		agent: result.agent,
		trackingName: result.trackingName,
		task: result.task,
		status: running ? "running" : resultStatus(result),
		exitCode: result.exitCode,
		cwd,
		sessionFile: result.sessionFile,
		completedAt: running ? undefined : new Date().toISOString(),
		output: getFinalOutput(result.messages),
		stderr: result.stderr || undefined,
		errorMessage: result.errorMessage,
		stopReason: result.stopReason,
		model: result.model,
		reportedModel: result.reportedModel,
		...(result.thinking !== undefined ? { thinking: result.thinking } : {}),
		usage: result.usage,
		merge: result.mergeResult
			? {
					success: result.mergeResult.success,
					appliedPatches: result.mergeResult.appliedPatches,
					failedPatches: result.mergeResult.failedPatches,
					error: result.mergeResult.error,
				}
			: undefined,
	};
}

// Exported for tests (missing-final-response.test.ts).
export function markMissingFinalResponse(result: SingleResult): void {
	if (result.exitCode !== 0) return;
	if (result.messages.some(isCutText) && (result.stopReason === "error" || result.stopReason === "aborted" || result.stopReason === "length")) {
		result.exitCode = 1;
		return;
	}
	if (getFinalOutput(result.messages).trim()) return;
	const originalStopReason = result.stopReason;
	result.exitCode = 1;
	result.stopReason = "error";
	const detail = [
		`model: ${result.model ?? "unknown"}`,
		`stopReason: ${originalStopReason ?? "unknown"}`,
	].join(", ");
	const diagnostic = `Subagent produced no valid final response (child exited 0; ${detail}).`;
	result.errorMessage = result.errorMessage ? `${result.errorMessage}\n${diagnostic}` : diagnostic;
	result.stderr = result.stderr || diagnostic;
}

function effectiveThinkingForAgent(
	agents: AgentConfig[],
	agentName: string,
	thinkingOverride?: string,
): string | undefined {
	return thinkingOverride ?? agents.find((a) => a.name === agentName)?.thinking;
}

function formatAgentLabel(agent: string, trackingName?: string): string {
	return trackingName ? `${trackingName} / ${agent}` : agent;
}

export type ResumePreflight =
	| { ok: true; child: SubagentChildArtifact; sessionFile: string }
	| {
		ok: false;
		reason:
			| "no_children"
			| "unknown_agent"
			| "no_persisted_child_session"
			| "selected_child_sessionless"
			| "missing_session_file"
			| "ambiguous_selector";
		message: string;
	};

const RESUME_FRESH_GUIDANCE =
	'Fresh-context children run with --no-session by design and cannot be resumed; launch new work with context: "fork" when a resumable child session is needed.';

/**
 * Resume preflight (#2973): every rejection names its actual cause instead of
 * collapsing into the generic agent-selector error. Fresh children are
 * launched with `--no-session` on purpose, so "no recorded child session" is a
 * design fact — the sessionless reasons never prescribe a selector that cannot
 * repair the state. Only the genuinely ambiguous case keeps the selector
 * wording. An otherwise eligible child still wins when a selector matches both
 * resumable and sessionless siblings (pre-existing behavior), and a recorded
 * session file that vanished from disk is its own diagnostic rather than a
 * downstream child-CLI failure.
 */
export function resolveResumeChild(record: SubagentRunRecord, agentSelector?: string): ResumePreflight {
	const label = (child: SubagentChildArtifact) => formatAgentLabel(child.agent, child.trackingName);
	const children = record.children;
	if (children.length === 0) {
		return {
			ok: false,
			reason: "no_children",
			message: `Run ${record.runId} has no recorded children to resume. (reason: no_children)`,
		};
	}
	if (agentSelector && !children.some((child) => child.agent === agentSelector)) {
		return {
			ok: false,
			reason: "unknown_agent",
			message: `Run ${record.runId} has no child agent "${agentSelector}". Recorded children: ${
				children.map(label).join(", ")
			}. (reason: unknown_agent)`,
		};
	}
	// Recorded = a session file path is on the child artifact; eligible = that
	// file also still exists on disk. Availability, not the recorded path,
	// decides resumability — and availability lists in messages must not name
	// sessions that are gone (#2973 codex finding).
	const recorded = children.filter((child) => child.sessionFile && (!agentSelector || child.agent === agentSelector));
	const eligible = recorded.filter((child) => fs.existsSync(child.sessionFile!));
	if (recorded.length === 1) {
		const child = recorded[0]!;
		const sessionFile = child.sessionFile!;
		if (eligible.length === 0) {
			return {
				ok: false,
				reason: "missing_session_file",
				message: `Child ${label(child)} in run ${record.runId} recorded session file ${sessionFile}, which no longer exists on disk and cannot be resumed. (reason: missing_session_file)`,
			};
		}
		return { ok: true, child, sessionFile };
	}
	if (recorded.length > 1) {
		if (eligible.length === 0) {
			return {
				ok: false,
				reason: "missing_session_file",
				message: `Children ${
					recorded.map(label).join(", ")
				} in run ${record.runId} recorded session files that no longer exist on disk and cannot be resumed. (reason: missing_session_file)`,
			};
		}
		if (eligible.length === 1) {
			const child = eligible[0]!;
			return { ok: true, child, sessionFile: child.sessionFile! };
		}
		const missingCount = recorded.length - eligible.length;
		const missingNote = missingCount > 0
			? ` ${missingCount} other recorded session ${missingCount === 1 ? "file no longer exists" : "files no longer exist"} on disk.`
			: "";
		const names = eligible.map(label).join(", ");
		return {
			ok: false,
			reason: "ambiguous_selector",
			message: agentSelector
				? `Agent "${agentSelector}" matches ${eligible.length} persisted child sessions in run ${record.runId} (${names}); resume cannot distinguish multiple sessions of one agent, so launch new forked work per continuation instead.${missingNote} (reason: ambiguous_selector)`
				: `Resume requires exactly one child session or an agent selector. Available resumable agents: ${names}.${missingNote} (reason: ambiguous_selector)`,
		};
	}
	if (agentSelector) {
		const matched = children.filter((child) => child.agent === agentSelector);
		return {
			ok: false,
			reason: "selected_child_sessionless",
			message: `Child ${matched.map(label).join(", ")} in run ${record.runId} recorded no persisted session. ${RESUME_FRESH_GUIDANCE} (reason: selected_child_sessionless)`,
		};
	}
	return {
		ok: false,
		reason: "no_persisted_child_session",
		message: `Run ${record.runId} has no persisted child session to resume (children: ${
			children.map(label).join(", ")
		}). ${RESUME_FRESH_GUIDANCE} (reason: no_persisted_child_session)`,
	};
}

/**
 * Self-heal a record still marked `running` whose active children are provably
 * dead: every active child must carry a persisted pid, all of them gone —
 * confirmed twice, grace apart, against a fresh read — and the record must
 * have been silent well past one poll interval, so nothing (funnel work like
 * isolation capture/merge included) is likely to still own it. The record
 * then gets a terminal status (#2364). Cmux children participate too: their
 * persisted pid is the wrapper shell that owns the exit.code write (#2652),
 * and a live dispatch's own watchdog resolves the record long before the
 * silence gate could. The accepted residual (same as #2364): funnel work
 * silent for longer than one poll interval with a dead child pid can be
 * condemned once; the finishing dispatch overwrites the healed record with
 * the true outcome. Anything less — unknown pids, mixed dispatches, fresh
 * records, pid reuse — keeps the record untouched: never invents a death for
 * healthy work.
 */
async function revalidateRunningRecord(
	runStore: SubagentRunStore,
	record: NonNullable<ReturnType<SubagentRunStore["get"]>>,
): Promise<SubagentRunRecord | null> {
	const deadActivePids = (candidate: SubagentRunRecord): number[] | null => {
		if (candidate.status !== "running") return null;
		const active = candidate.children.filter(
			(child) => child.status === "queued" || child.status === "running",
		);
		if (active.length === 0) return null;
		const pids = active
			.map((child) => child.pid)
			.filter((pid): pid is number => typeof pid === "number");
		if (pids.length !== active.length) return null;
		if (pids.some((pid) => isProcessAlive(pid))) return null;
		return pids.sort((a, b) => a - b);
	};
	const firstPids = deadActivePids(record);
	if (!firstPids) return null;
	await new Promise((resolve) => setTimeout(resolve, LIVENESS_DEATH_GRACE_MS));
	const latest = runStore.get(record.runId);
	if (!latest) return null;
	if (latest.status !== "running") return latest;
	// Silence is part of the death evidence: a dispatch in post-exit funnel
	// work (capture/merge) updates its record and must never be condemned by a
	// mid-flight status probe.
	const staleForMs = Date.now() - Date.parse(latest.updatedAt);
	if (!(staleForMs > LIVENESS_POLL_INTERVAL_MS + LIVENESS_DEATH_GRACE_MS)) return latest;
	const pids = deadActivePids(latest);
	// Same children must be dead in both reads — a retry rewriting pids in
	// between restarts the confirmation.
	if (!pids || pids.join(",") !== firstPids.join(",")) return latest;

	const message =
		`Subagent process ${pids.join(", ")} is gone and no completion was ever persisted; ` +
		"run marked failed by pid liveness revalidation.";
	try {
		return runStore.update(latest.runId, (current) => {
			const children = current.children.map((child) =>
				child.status === "queued" || child.status === "running"
					? {
						...child,
						status: "failed" as const,
						completedAt: new Date().toISOString(),
						errorMessage: child.errorMessage ?? message,
					}
					: child,
			);
			return {
				...current,
				children,
				status: deriveRunStatus(children),
				completedAt: new Date().toISOString(),
				failure: { type: "child-failed" as const, message },
			};
		});
	} catch {
		return null;
	}
}

// Shared lifecycle-fact formatters for persisted run records (#2928). The
// model-facing formatRunRecord text and the TUI status view must not drift:
// both build on the same header/bullet/meta lines, and the authored report
// content stays OUT of these facts so the renderer can present it separately.
function runRecordHeaderLines(record: NonNullable<ReturnType<SubagentRunStore["get"]>>): string[] {
	return [
		`Run ${record.runId}: ${record.status}`,
		`Mode: ${record.mode}`,
		`Context: ${record.contextMode}`,
		`Updated: ${record.updatedAt}`,
	];
}

function runRecordChildBullet(child: NonNullable<ReturnType<SubagentRunStore["get"]>>["children"][number]): string {
	const facts = [
		child.pid !== undefined ? `pid ${child.pid}` : undefined,
		child.exitCode !== undefined ? `exit ${child.exitCode}` : undefined,
	].filter(Boolean).join(", ");
	const suffix = facts ? ` (${facts})` : "";
	return `- [${child.status}] ${formatAgentLabel(child.agent, child.trackingName)}${suffix}`;
}

function runRecordChildMetaLines(child: NonNullable<ReturnType<SubagentRunStore["get"]>>["children"][number]): string[] {
	const lines: string[] = [];
	const modelIdentity = formatWorkerModelTokens({
		model: child.model,
		reportedModel: child.reportedModel,
	});
	if (modelIdentity) lines.push(`  model: ${modelIdentity}`);
	if (child.thinking) lines.push(`  thinking: ${child.thinking}`);
	// #2973: resumability must be stated, not inferred from an omitted field —
	// including a recorded session file that has vanished from disk.
	if (child.sessionFile) {
		lines.push(
			fs.existsSync(child.sessionFile)
				? `  session: ${child.sessionFile}`
				: `  session: ${child.sessionFile} (missing on disk; not resumable)`,
		);
	} else {
		lines.push("  session: none (no persisted child session on record; fresh children run with --no-session)");
	}
	return lines;
}

function formatRunRecord(record: ReturnType<SubagentRunStore["get"]>): string {
	if (!record) return "Subagent run not found.";
	const lines = runRecordHeaderLines(record);
	for (const child of record.children) {
		lines.push(`${runRecordChildBullet(child)}: ${child.output || child.errorMessage || child.stderr || child.task}`);
		lines.push(...runRecordChildMetaLines(child));
	}
	if (record.failure) lines.push(`Failure: ${record.failure.message}`);
	return lines.join("\n");
}

/**
 * TUI view of a persisted run record for action: "status" (#2928). Lifecycle
 * facts (status bullets, model/session identity, failure) render as plain
 * text; each child's authored report renders through the same Markdown
 * renderer ordinary results use, so headings/lists/code present identically.
 * Raw sources — errorMessage and stderr — stay plain text, never reinterpreted
 * as Markdown.
 */
/**
 * Readable measure (display cells) for authored report prose in the background
 * status view (#2931). A proposal value chosen against representative widths;
 * not an accepted standard and not a user setting.
 */
const AUTHORED_PROSE_MEASURE = 88;

function renderRunRecordReport(
	record: NonNullable<ReturnType<SubagentRunStore["get"]>>,
	theme: { fg: (color: any, text: string) => string },
): Container {
	const container = new Container();
	container.addChild(new Text(runRecordHeaderLines(record).join("\n"), 0, 0));
	for (const child of record.children) {
		container.addChild(new Text([runRecordChildBullet(child), ...runRecordChildMetaLines(child)].join("\n"), 0, 0));
		// Outcome diagnostics stay lifecycle facts beside the bullet, even when a
		// partial authored report exists below — the report must not swallow them.
		if (child.errorMessage) container.addChild(new Text(theme.fg("error", child.errorMessage), 0, 0));
		if (child.output?.trim()) {
			container.addChild(
				new Text(theme.fg("muted", `─── Report: ${formatAgentLabel(child.agent, child.trackingName)} ───`), 0, 0),
			);
			// The authored source goes to the renderer unchanged (trim is only the
			// emptiness check): leading indentation is meaningful markdown and must
			// survive verbatim (#2928).
			const authored = new Markdown(child.output, 0, 0, getMarkdownTheme());
			// Readable measure for authored prose only (#2931). Code, tables and
			// lists keep host width inside the component; the measure is a
			// proposal value (88) chosen against representative widths, not a
			// settled standard. Raw stderr/error paths never reach this branch.
			authored.proseMeasure = AUTHORED_PROSE_MEASURE;
			container.addChild(authored);
		} else if (child.stderr) {
			// Raw logs stay plain text — source, never reinterpreted as report
			// markdown (#2928).
			container.addChild(new Text(theme.fg("toolOutput", child.stderr), 0, 0));
		} else if (!child.errorMessage && child.task) {
			container.addChild(new Text(theme.fg("dim", child.task), 0, 0));
		}
	}
	if (record.failure) container.addChild(new Text(theme.fg("error", `Failure: ${record.failure.message}`), 0, 0));
	return container;
}

interface SubagentRunOptions {
	modelOverride?: string;
	contextMode: SubagentContextMode;
	parentSessionManager?: Parameters<typeof createSubagentLaunchPlan>[0]["parentSessionManager"];
	/** Usage sink bound to the owning session at dispatch, before any child can be queued. */
	boundUsageSink?: ExternalUsageSink;
	sessionOverride?: SubagentSessionArgs;
	trackingName?: string;
	thinkingOverride?: string;
	projectRoot?: string;
	projectRootSourceCwd?: string;
	/**
	 * Observability hook fired once when the child's OS pid becomes known:
	 * at direct-spawn spawn, or when the cmux wrapper shell publishes its
	 * pid file (#2652). Persisted so action: "status" can revalidate.
	 */
	onChildSpawned?: (pid: number | undefined) => void;
	/**
	 * The dispatching session's context slice, when available. When present,
	 * the child gets a question channel and its ask_user_questions calls are
	 * routed to this session's UI / remote channels (#2713).
	 */
	questionCtx?: ForwarderQuestionCtx;
}

async function runSingleAgent(
	defaultCwd: string,
	agents: AgentConfig[],
	agentName: string,
	task: string,
	cwd: string | undefined,
	step: number | undefined,
	signal: AbortSignal | undefined,
	onUpdate: OnUpdateCallback | undefined,
	makeDetails: (results: SingleResult[]) => SubagentDetails,
	options: SubagentRunOptions,
): Promise<SingleResult> {
	const {
		modelOverride,
		contextMode,
		parentSessionManager,
		sessionOverride,
		trackingName,
		thinkingOverride,
		projectRoot,
		projectRootSourceCwd,
	} = options;
	const agent = agents.find((a) => a.name === agentName);

	if (!agent) {
		const available = agents.map((a) => `"${a.name}"`).join(", ") || "none";
		return {
			agent: agentName,
			trackingName,
			agentSource: "unknown",
			task,
			exitCode: 1,
			messages: [],
			stderr: `Unknown agent: "${agentName}". Available agents: ${available}.`,
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
			step,
			thinking: thinkingOverride,
		};
	}
	const effectiveThinking = thinkingOverride ?? agent.thinking;

	// GSD phase guard: block agents that conflict with the active GSD phase
	if (agent.conflictsWith && agent.conflictsWith.length > 0) {
		const activePhase = getCurrentPhase();
		if (activePhase && agent.conflictsWith.includes(activePhase)) {
			return {
				agent: agentName,
				trackingName,
				agentSource: agent.source,
				task,
				exitCode: 1,
				messages: [],
				stderr: `Agent "${agentName}" is blocked: it conflicts with the active GSD phase "${activePhase}". Use the built-in GSD workflow instead.`,
				usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
				step,
				thinking: effectiveThinking,
			};
		}
	}

	let tmpPromptDir: string | null = null;
	let tmpPromptPath: string | null = null;
	// #2713: question channel state (function scope for the finally cleanup).
	let questionWatcher: QuestionChannelWatcher | null = null;
	let questionChannelDir: string | null = null;

	const currentResult: SingleResult = {
		agent: agentName,
		trackingName,
		agentSource: agent.source,
		task,
		exitCode: -1,
		running: true,
		messages: [],
		stderr: "",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
		model: modelOverride ?? agent.model,
		thinking: effectiveThinking,
		startedAt: Date.now(),
		step,
	};

	// Stable identity for this child attempt (#2821): every cumulative usage
	// snapshot reported through emitUpdate reconciles against this key. A retry
	// of the same slot is a fresh attempt with a fresh key, so its spend is
	// added on top of the failed attempt's banked usage instead of colliding.
	const externalUsageKey = `subagent:${trackingName ?? agentName}:${crypto.randomUUID()}`;
	const externalUsageSink = options.boundUsageSink ?? (options.parentSessionManager as ExternalUsageSink | undefined);

	const emitUpdate = () => {
		reconcileChildUsage(externalUsageSink, externalUsageKey, currentResult.usage);
		if (onUpdate) {
			onUpdate({
				content: [{ type: "text", text: getFinalOutput(currentResult.messages) || "(running...)" }],
				details: makeDetails([currentResult]),
			});
		}
	};

	try {
		// Bind the key to the current session generation before any await: if
		// the user switches sessions while this child is still launching, its
		// first real report must not bill the new session for old work.
		reconcileChildUsage(externalUsageSink, externalUsageKey, currentResult.usage);
		if (agent.systemPrompt.trim()) {
			const tmp = writePromptToTempFile(agent.name, agent.systemPrompt);
			tmpPromptDir = tmp.dir;
			tmpPromptPath = tmp.filePath;
		}
		const launch = createSubagentLaunchPlan({
			agent,
			task,
			tmpPromptPath,
			modelOverride,
			thinkingOverride,
			contextMode,
			parentSessionManager,
			session: sessionOverride,
			cwd,
			defaultCwd,
			projectRoot,
			projectRootSourceCwd,
		});
		if (launch.session.mode === "fork") currentResult.sessionFile = launch.session.sessionFile;
		// #2713: export a question channel so the headless child forwards its
		// ask_user_questions calls to this session's UI / remote channels.
		if (options.questionCtx) {
			try {
				questionChannelDir = fs.mkdtempSync(path.join(os.tmpdir(), "gsd-questions-"));
				launch.env[QUESTION_CHANNEL_DIR_ENV] = questionChannelDir;
				questionWatcher = startQuestionChannelWatcher({
					channelDir: questionChannelDir,
					agentName,
					questionCtx: options.questionCtx,
					signal,
				});
			} catch {
				// Non-fatal: without a channel the child keeps its headless behavior.
				questionWatcher = null;
				questionChannelDir = null;
			}
		}
		let wasAborted = false;

		const exitCode = await new Promise<number>((resolve) => {
			const bundledPaths = (process.env.GSD_BUNDLED_EXTENSION_PATHS ?? "").split(path.delimiter).map(s => s.trim()).filter(Boolean);
			const extensionArgs = bundledPaths.flatMap(p => ["--extension", p]);
			const proc = spawn(
				process.execPath,
				[process.env.GSD_BIN_PATH!, ...extensionArgs, ...launch.args],
				{ cwd: launch.cwd, env: launch.env, shell: false, stdio: ["ignore", "pipe", "pipe"] },
			);
			liveSubagentProcesses.add(proc);
			options.onChildSpawned?.(proc.pid);
			let buffer = "";
			let settled = false;
			let exitSeen = false;
			let livenessTimer: NodeJS.Timeout | undefined;
			let graceTimer: NodeJS.Timeout | undefined;
			const onStdoutData = (data: Buffer) => {
				buffer += data.toString();
				const lines = buffer.split("\n");
				buffer = lines.pop() || "";
				for (const line of lines) processSubagentEventLine(line, currentResult, emitUpdate);
			};
			const onStderrData = (data: Buffer) => {
				currentResult.stderr += data.toString();
			};
			const settle = (code: number, drainBuffer: boolean) => {
				if (settled) return;
				settled = true;
				clearInterval(livenessTimer);
				clearTimeout(graceTimer);
				liveSubagentProcesses.delete(proc);
				if (drainBuffer && buffer.trim()) processSubagentEventLine(buffer, currentResult, emitUpdate);
				// Detach and release the pipes: a surviving descendant must not
				// keep feeding updates (which would resurrect a terminal record
				// as `running`) or hold the parent's resources (#2364 review).
				proc.stdout?.removeListener("data", onStdoutData);
				proc.stderr?.removeListener("data", onStderrData);
				proc.stdout?.destroy();
				proc.stderr?.destroy();
				resolve(code);
			};

			proc.stdout.on("data", onStdoutData);

			proc.stderr.on("data", onStderrData);

			proc.on("close", (code) => {
				settle(code ?? 0, true);
			});

			proc.on("error", () => {
				settle(1, false);
			});

			// "exit" fires when the child dies even if a surviving descendant still
			// holds the stdio pipes — the only thing "close" waits on (#2364). Give
			// the pipes a short grace to drain the trailing output, then resolve
			// with the child's real exit status so a dead child cannot leave the
			// dispatch pending forever. A prompt close still wins the race.
			proc.on("exit", (code, signal) => {
				if (settled) return;
				exitSeen = true;
				clearTimeout(graceTimer);
				graceTimer = setTimeout(() => {
					settle(code ?? (signal ? 1 : 0), true);
				}, LIVENESS_DEATH_GRACE_MS);
			});

			// Belt-and-suspenders pid revalidation for the window before "exit"
			// fires: only ESRCH proves death (EPERM means alive — Windows reports
			// existence through err.code), and a suspected death is confirmed once
			// more after a grace before failing the dispatch.
			livenessTimer = setInterval(() => {
				if (settled || exitSeen || isProcessAlive(proc.pid)) return;
				clearTimeout(graceTimer);
				graceTimer = setTimeout(() => {
					if (settled || exitSeen || isProcessAlive(proc.pid)) return;
					currentResult.stderr += `\nSubagent process ${proc.pid} disappeared without an exit event.`;
					settle(1, true);
				}, LIVENESS_DEATH_GRACE_MS);
			}, LIVENESS_POLL_INTERVAL_MS);

			if (signal) {
				const killProc = () => {
					wasAborted = true;
					terminateProcessTree(proc, "SIGTERM");
					setTimeout(() => {
						if (!proc.killed) terminateProcessTree(proc, "SIGKILL");
					}, 5000);
				};
				if (signal.aborted) killProc();
				else signal.addEventListener("abort", killProc, { once: true });
			}
		});

		currentResult.exitCode = exitCode;
		currentResult.running = false;
		currentResult.completedAt = Date.now();
		if (wasAborted) throw new Error("Subagent was aborted");
		markMissingFinalResponse(currentResult);
		return currentResult;
	} finally {
		// #2713: close any forwarded-question dialog the child left open, drain
		// in-flight routing, then remove the channel.
		if (questionWatcher) {
			try {
				await questionWatcher.stop();
			} catch { /* ignore — best-effort teardown */ }
		}
		if (questionChannelDir) {
			try {
				fs.rmSync(questionChannelDir, { recursive: true, force: true });
			} catch { /* ignore */ }
		}
		if (tmpPromptPath)
			try {
				fs.unlinkSync(tmpPromptPath);
			} catch {
				/* ignore */
			}
		if (tmpPromptDir)
			try {
				fs.rmdirSync(tmpPromptDir);
			} catch {
				/* ignore */
			}
	}
}

/** Exported for tests (cmux-wrapper-liveness.test.ts drives the cmux path directly). */
export async function runSingleAgentInCmuxSplit(
	cmuxClient: CmuxClient,
	directionOrSurfaceId: "right" | "down" | string,
	defaultCwd: string,
	agents: AgentConfig[],
	agentName: string,
	task: string,
	cwd: string | undefined,
	step: number | undefined,
	signal: AbortSignal | undefined,
	onUpdate: OnUpdateCallback | undefined,
	makeDetails: (results: SingleResult[]) => SubagentDetails,
	options: SubagentRunOptions,
): Promise<SingleResult> {
	const {
		modelOverride,
		contextMode,
		parentSessionManager,
		sessionOverride,
		trackingName,
		thinkingOverride,
		projectRoot,
		projectRootSourceCwd,
	} = options;
	const agent = agents.find((a) => a.name === agentName);
	if (!agent) {
		return runSingleAgent(defaultCwd, agents, agentName, task, cwd, step, signal, onUpdate, makeDetails, options);
	}
	const effectiveThinking = thinkingOverride ?? agent.thinking;

	let tmpPromptDir: string | null = null;
	let tmpPromptPath: string | null = null;
	let tmpOutputDir: string | null = null;
	// #2713: question channel state (function scope for the finally cleanup).
	let questionWatcher: QuestionChannelWatcher | null = null;
	let questionChannelDir: string | null = null;
	// Function scope, not try-block scope: the finally clause must be able to
	// clear the tail interval on every path (try-block declarations are
	// invisible to the finally clause).
	let tailTimer: NodeJS.Timeout | undefined;

	const currentResult: SingleResult = {
		agent: agentName,
		trackingName,
		agentSource: agent.source,
		task,
		exitCode: -1,
		running: true,
		messages: [],
		stderr: "",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
		model: modelOverride ?? agent.model,
		thinking: effectiveThinking,
		startedAt: Date.now(),
		step,
	};

	// Same per-attempt usage reconciliation as the direct-spawn path (#2821).
	const externalUsageKey = `subagent:${trackingName ?? agentName}:${crypto.randomUUID()}`;
	const externalUsageSink = options.boundUsageSink ?? (options.parentSessionManager as ExternalUsageSink | undefined);

	const emitUpdate = () => {
		reconcileChildUsage(externalUsageSink, externalUsageKey, currentResult.usage);
		if (onUpdate) {
			onUpdate({
				content: [{ type: "text", text: getFinalOutput(currentResult.messages) || "(running...)" }],
				details: makeDetails([currentResult]),
			});
		}
	};

	const abortBeforeDispatch = (): SingleResult => {
		currentResult.exitCode = 1;
		currentResult.running = false;
		currentResult.completedAt = Date.now();
		currentResult.stderr = "cmux split execution timed out or was aborted";
		currentResult.stopReason = "aborted";
		return currentResult;
	};

	try {
		// Cancellation may arrive while the split RPC is in flight. Never
		// launch a child or send an interrupt to an idle, undispatched surface.
		if (signal?.aborted) return abortBeforeDispatch();
		// Bind before any await — see the direct-spawn path.
		reconcileChildUsage(externalUsageSink, externalUsageKey, currentResult.usage);
		if (agent.systemPrompt.trim()) {
			const tmp = writePromptToTempFile(agent.name, agent.systemPrompt);
			tmpPromptDir = tmp.dir;
			tmpPromptPath = tmp.filePath;
		}
		tmpOutputDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-subagent-cmux-"));
		const stdoutPath = path.join(tmpOutputDir, "stdout.jsonl");
		const stderrPath = path.join(tmpOutputDir, "stderr.log");
		const exitPath = path.join(tmpOutputDir, "exit.code");
		const pidPath = path.join(tmpOutputDir, "pid");
		// Live tail of the teed child stdout (#2835): the poller owns consumed
		// bytes, so the completion paths below drain only the unconsumed tail.
		const stdoutTailer = createCmuxStdoutTailer(stdoutPath, currentResult, emitUpdate);
		// Accept either a pre-created surface ID or a direction to create a new split
		const isDirection = directionOrSurfaceId === "right" || directionOrSurfaceId === "down"
			|| directionOrSurfaceId === "left" || directionOrSurfaceId === "up";
		const cmuxSurfaceId = isDirection
			? await cmuxClient.createSplit(directionOrSurfaceId as "right" | "down" | "left" | "up")
			: directionOrSurfaceId;
		if (signal?.aborted) return abortBeforeDispatch();
		if (!cmuxSurfaceId) {
			return runSingleAgent(defaultCwd, agents, agentName, task, cwd, step, signal, onUpdate, makeDetails, options);
		}

		const bundledPaths = (process.env.GSD_BUNDLED_EXTENSION_PATHS ?? "").split(path.delimiter).map((s) => s.trim()).filter(Boolean);
		const extensionArgs = bundledPaths.flatMap((p) => ["--extension", p]);
		const launch = createSubagentLaunchPlan({
			agent,
			task,
			tmpPromptPath,
			modelOverride,
			thinkingOverride,
			contextMode,
			parentSessionManager,
			session: sessionOverride,
			cwd,
			defaultCwd,
			projectRoot,
			projectRootSourceCwd,
		});
		if (launch.session.mode === "fork") currentResult.sessionFile = launch.session.sessionFile;
		// #2713: export a question channel so the headless child inside the
		// split forwards its ask_user_questions calls to this session. The
		// wrapper shell only forwards allowlisted env assignments
		// (buildShellEnvAssignments), so the channel var is appended explicitly
		// to the command prefix below.
		if (options.questionCtx) {
			try {
				questionChannelDir = fs.mkdtempSync(path.join(os.tmpdir(), "gsd-questions-"));
				launch.env[QUESTION_CHANNEL_DIR_ENV] = questionChannelDir;
			} catch {
				// Non-fatal: without a channel the child keeps its headless behavior.
				questionChannelDir = null;
			}
		}
		const processArgs = [process.env.GSD_BIN_PATH!, ...extensionArgs, ...launch.args];
		// Normalize all paths to forward slashes before embedding in bash strings.
		// On Windows, backslashes are interpreted as escape characters by bash,
		// mangling paths like C:\Users\user into C:Useruser (#1436).
		const bashPath = (p: string) => shellEscape(p.replaceAll("\\", "/"));
		const envUnsets = buildShellEnvUnsets(process.env).map(shellEscape);
		const envAssignments = buildShellEnvAssignments(launch.env);
		if (questionChannelDir) {
			envAssignments.push(`${QUESTION_CHANNEL_DIR_ENV}=${shellEscape(questionChannelDir)}`);
		}
		const envPrefix = [...envUnsets, ...envAssignments].join(" ");
		const commandPrefix = envPrefix ? `/usr/bin/env ${envPrefix} ` : "";
		const innerScript = [
			// Publish the wrapper shell's pid first (#2652): it is the process
			// that owns the exit.code write, so its death is exactly the
			// no-exit-file condition the wait must not sit on for 30 minutes.
			`printf '%s' "$$" > ${bashPath(pidPath + ".tmp")} && mv -f ${bashPath(pidPath + ".tmp")} ${bashPath(pidPath)} || exit 1`,
			`cd ${bashPath(launch.cwd)}`,
			"set -o pipefail",
			`${commandPrefix}${bashPath(process.execPath)} ${processArgs.map(a => bashPath(a)).join(" ")} 2> >(tee ${bashPath(stderrPath)} >&2) | tee ${bashPath(stdoutPath)}`,
			"status=${PIPESTATUS[0]}",
			`printf '%s' "$status" > ${bashPath(exitPath + ".tmp")} && mv -f ${bashPath(exitPath + ".tmp")} ${bashPath(exitPath)}`,
		].join("; ");

		// Keep the terminal input bounded: tasks and launch env can exceed its
		// line limit even when sendSurface acknowledges the transport write.
		const launchScriptPath = path.join(tmpOutputDir, "launch.sh");
		fs.writeFileSync(launchScriptPath, innerScript, { mode: 0o600 });
		if (signal?.aborted) return abortBeforeDispatch();
		const sent = await cmuxClient.sendSurface(cmuxSurfaceId, `bash -l ${bashPath(launchScriptPath)}`);
		// A failed transport acknowledgement during cancellation does not prove
		// that dispatch was never received; do not spawn a second direct child.
		// Retain the existing interrupt/drain path for the attempted dispatch.
		if (!sent && !signal?.aborted) {
			return runSingleAgent(defaultCwd, agents, agentName, task, cwd, step, signal, onUpdate, makeDetails, options);
		}
		// #2713: the child is live in the split — start routing its forwarded
		// questions (kept after the fallback returns so they never double-start).
		if (options.questionCtx && questionChannelDir) {
			try {
				questionWatcher = startQuestionChannelWatcher({
					channelDir: questionChannelDir,
					agentName,
					questionCtx: options.questionCtx,
					signal,
				});
			} catch {
				questionWatcher = null;
			}
		}
		tailTimer = setInterval(() => stdoutTailer.poll(), CMUX_STDOUT_TAIL_INTERVAL_MS);

		let observedWrapperPid: number | undefined;
		const reportWrapperPid = (pid: number) => {
			if (observedWrapperPid !== undefined) return;
			observedWrapperPid = pid;
			options.onChildSpawned?.(pid);
		};
		const finished = await waitForExitFileWithWrapperLiveness(
			exitPath,
			pidPath,
			signal,
			reportWrapperPid,
		);
		if (finished.outcome === "timeout" || finished.outcome === "aborted") {
			// Terminate the child running inside the cmux split: send Ctrl-C
			// so bash interrupts the pipeline and writes the exit code, instead
			// of leaving an orphaned subagent that can keep editing after cancel.
			try {
				await cmuxClient.sendInterrupt(cmuxSurfaceId);
			} catch {
				/* ignore — best-effort */
			}
			// Give the wrapper a brief window to finish and publish its evidence.
			await waitForFile(exitPath, undefined, 5000);
			const lateWrapperPid = readCmuxReceipt(pidPath, 1, 0x7fffffff);
			if (lateWrapperPid !== undefined) reportWrapperPid(lateWrapperPid);
			currentResult.exitCode = 1;
			currentResult.running = false;
			currentResult.completedAt = Date.now();
			currentResult.stderr = "cmux split execution timed out or was aborted";
			stdoutTailer.drain();
			if (readCmuxReceipt(exitPath, 0, 255) === undefined) {
				// An interrupt is best effort; absence of a terminal receipt
				// does not prove that the wrapper or its descendants stopped.
				const diagnostic = "No valid wrapper exit receipt was observed; descendant termination is unconfirmed.";
				currentResult.stderr += `\n${diagnostic}`;
				// Keep the warning visible even when the child already emitted
				// an authored report or provider diagnostic before cancellation.
				currentResult.errorMessage = currentResult.errorMessage ? `${currentResult.errorMessage}\n${diagnostic}` : diagnostic;
			}
			// Parent cancellation/deadline is authoritative after draining any
			// final provider event, whose stopReason may belong to a prior turn.
			currentResult.stopReason = finished.outcome === "aborted" ? "aborted" : "error";
			return currentResult;
		}
		if (finished.outcome === "wrapper-died") {
			// The wrapper shell died without writing exit.code, so the normal
			// completion can never land. Fail the dispatch now (#2652) and
			// interrupt the surface best-effort. The dead wrapper alone does not
			// establish that any surviving pipeline members have stopped.
			try {
				await cmuxClient.sendInterrupt(cmuxSurfaceId);
			} catch {
				/* ignore — best-effort */
			}
			currentResult.exitCode = 1;
			currentResult.running = false;
			currentResult.completedAt = Date.now();
			stdoutTailer.drain();
			if (fs.existsSync(stderrPath)) {
				currentResult.stderr = fs.readFileSync(stderrPath, "utf-8");
			}
			const deathNotice = `cmux wrapper shell (pid ${finished.wrapperPid}) died without writing an exit code`;
			const diagnostic = readCmuxReceipt(exitPath, 0, 255) === undefined
				? `${deathNotice}\nNo valid wrapper exit receipt was observed; descendant termination is unconfirmed.`
				: deathNotice;
			currentResult.stderr = currentResult.stderr ? `${currentResult.stderr}\n${diagnostic}` : diagnostic;
			currentResult.errorMessage = currentResult.errorMessage ? `${currentResult.errorMessage}\n${diagnostic}` : diagnostic;
			currentResult.stopReason = "error";
			return currentResult;
		}

		stdoutTailer.drain();
		if (fs.existsSync(stderrPath)) {
			currentResult.stderr = fs.readFileSync(stderrPath, "utf-8");
		}
		const receipt = readCmuxReceipt(exitPath, 0, 255);
		currentResult.exitCode = receipt ?? 1;
		currentResult.running = false;
		currentResult.completedAt = Date.now();
		if (receipt === undefined) {
			const diagnostic = "cmux wrapper wrote an invalid exit code.";
			currentResult.stderr = currentResult.stderr ? `${currentResult.stderr}\n${diagnostic}` : diagnostic;
			currentResult.errorMessage = currentResult.errorMessage ? `${currentResult.errorMessage}\n${diagnostic}` : diagnostic;
			currentResult.stopReason = "error";
		}
		markMissingFinalResponse(currentResult);
		return currentResult;
	} finally {
		if (tailTimer) clearInterval(tailTimer);
		// #2713: close any forwarded-question dialog, drain routing, remove channel.
		if (questionWatcher) {
			try {
				await questionWatcher.stop();
			} catch { /* ignore — best-effort teardown */ }
		}
		if (questionChannelDir) {
			try {
				fs.rmSync(questionChannelDir, { recursive: true, force: true });
			} catch { /* ignore */ }
		}
		if (tmpPromptPath)
			try {
				fs.unlinkSync(tmpPromptPath);
			} catch {
				/* ignore */
			}
		if (tmpPromptDir)
			try {
				fs.rmdirSync(tmpPromptDir);
			} catch {
				/* ignore */
			}
		if (tmpOutputDir)
			try {
				fs.rmSync(tmpOutputDir, { recursive: true, force: true });
			} catch {
				/* ignore */
			}
	}
}

const ThinkingLevelSchema = StringEnum(["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const, {
	description:
		"Reasoning effort override for the subagent (forwarded as --thinking). " +
		"Independent of model choice; unsupported levels are clamped to the model at dispatch.",
});

const TaskItem = Type.Object({
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task to delegate to the agent" }),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
	model: Type.Optional(Type.String({ description: "Model override for this task (e.g. 'claude-sonnet-4-6')" })),
	thinking: Type.Optional(ThinkingLevelSchema),
	context: Type.Optional(StringEnum(["fresh", "fork"] as const, {
		description: 'Context mode for this task (see context field on the top-level params).',
		default: "fresh",
	})),
});

const ChainItem = Type.Object({
	agent: Type.String({ description: "Name of the agent to invoke" }),
	task: Type.String({ description: "Task with optional {previous} placeholder for prior step output" }),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process" })),
	model: Type.Optional(Type.String({ description: "Model override for this step (e.g. 'claude-sonnet-4-6')" })),
	thinking: Type.Optional(ThinkingLevelSchema),
	context: Type.Optional(StringEnum(["fresh", "fork"] as const, {
		description: 'Context mode for this step (see context field on the top-level params).',
		default: "fresh",
	})),
});

const AgentScopeSchema = StringEnum(["user", "project", "both"] as const, {
	description: 'Which agent directories to use. Default: "both" (user + project-local).',
	default: "both",
});

const ContextModeSchema = StringEnum(["fresh", "fork"] as const, {
	description: 'Context mode for delegated work. "fresh" is the default existing behavior and is ephemeral; "fork" branches the parent session. Only "fork" children record a session that action: "resume" can continue.',
	default: "fresh",
});

const SubagentActionSchema = StringEnum(["launch", "status", "resume"] as const, {
	description: 'Run action. "launch" starts delegated work, "status" inspects a persisted run, and "resume" follows up a child session from a run. Only children launched with context: "fork" record a resumable session; fresh children (default) run with --no-session and cannot be resumed.',
	default: "launch",
});

const SubagentParams = Type.Object({
	action: Type.Optional(SubagentActionSchema),
	runId: Type.Optional(Type.String({ description: "Persisted subagent run id for status or resume actions" })),
	agent: Type.Optional(Type.String({ description: "Name of the agent to invoke (for single mode)" })),
	task: Type.Optional(Type.String({ description: "Task to delegate (for single mode)" })),
	tasks: Type.Optional(Type.Array(TaskItem, { description: "Array of {agent, task} for parallel execution" })),
	chain: Type.Optional(Type.Array(ChainItem, { description: "Array of {agent, task} for sequential execution" })),
	agentScope: Type.Optional(AgentScopeSchema),
	context: Type.Optional(ContextModeSchema),
	background: Type.Optional(Type.Boolean({ description: "Return immediately after starting the run and keep status in the persisted run record. Supported for every valid dispatch mode: single ({ agent, task }), parallel ({ tasks }), and chain ({ chain }). Default: false.", default: false })),
	followUp: Type.Optional(Type.String({ description: "Follow-up instruction for resume action. Falls back to task when omitted." })),
	confirmProjectAgents: Type.Optional(
		Type.Boolean({ description: "Prompt before running project-local agents. Default: false.", default: false }),
	),
	cwd: Type.Optional(Type.String({ description: "Working directory for the agent process (single mode)" })),
	model: Type.Optional(Type.String({ description: "Model override for the subagent (e.g. 'claude-sonnet-4-6'). Takes precedence over the agent's frontmatter model." })),
	thinking: Type.Optional(ThinkingLevelSchema),
	isolated: Type.Optional(
		Type.Boolean({
			description:
				"Run the subagent in an isolated filesystem (git worktree). " +
				"Changes are captured as patches and merged back. " +
				"Only available when taskIsolation.mode is configured in settings.",
			default: false,
		}),
	),
});

export default function (pi: ExtensionAPI) {
	// Host-only read snapshot (#2936). Pure read of persisted run records: never
	// creates the directory, never writes, never revalidates or probes PIDs.
	// Some host harnesses expose a partial ExtensionAPI without runtime reads.
	// Registration is optional there; the tool surface must still register.
	if (typeof pi.registerRuntimeRead === "function") {
		pi.registerRuntimeRead("subagent_runs_snapshot", async () => {
			return scanPersistedSubagentRuns(defaultSubagentRunStoreDir(), new Date().toISOString());
		});
	}
	if (isSubagentChildProcess()) return;

	pi.on("session_shutdown", async () => {
		await stopLiveSubagents();
	});

	// /subagent command - list available agents
	pi.registerCommand("subagent", {
		description: "List available subagents",
		handler: async (_args, ctx) => {
			const discovery = discoverAgents(ctx.cwd, "both");
			if (discovery.agents.length === 0) {
				ctx.ui.notify("No agents found. Add .md files to ~/.gsd/agent/agents/ or .gsd/agents/", "warning");
				return;
			}
			const lines = discovery.agents.map(
				(a) => `  ${a.name} [${a.source}]${a.model ? ` (${a.model})` : ""}: ${a.description}`,
			);
			ctx.ui.notify(`Available agents (${discovery.agents.length}):\n${lines.join("\n")}`, "info");
		},
	});

	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: [
			"Delegate tasks to specialized subagents, each a separate pi process with its own isolated context window, tools, model, and system prompt.",
			"Modes: single ({ agent, task }), parallel ({ tasks: [{agent, task},...] }), chain ({ chain: [{agent, task},...] } where each step's {previous} placeholder receives the prior output).",
			"Agents are defined as .md files in ~/.gsd/agent/agents/ (user) or .gsd/agents/ (project); list them with the /subagent command.",
			"background: true returns immediately after starting the run — single ({ agent, task }), parallel ({ tasks }), or chain ({ chain }) — and keeps status in the persisted run record.",
		].join(" "),
		promptGuidelines: [
			"Prefer subagent dispatch over inline work for self-contained tasks (recon, planning, review, refactor, test writing, security audit, docs); each dispatch gets a fresh context window so the main session stays focused on synthesis.",
			"You MUST use parallel mode when ≥2 ready tasks are independent of each other's output. Do not serialize independent tasks manually — that wastes wall time and context.",
			"Check available agents with /subagent before choosing one — there are bundled specialists plus any project-scoped agents.",
		],
		parameters: SubagentParams,

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const agentScope: AgentScope = params.agentScope ?? "both";
			const discovery = discoverAgents(ctx.cwd, agentScope);
			const agents = discovery.agents;
			const confirmProjectAgents = params.confirmProjectAgents ?? false;
			const cmuxClient = CmuxClient.fromPreferences(loadEffectiveGSDPreferences()?.preferences);
			const cmuxSplitsEnabled = cmuxClient.getConfig().splits;
			const runStore = new SubagentRunStore();
			const action = params.action ?? "launch";
			const contextMode: SubagentContextMode = params.context ?? "fresh";
			const taskParams: TaskParam[] = Array.isArray(params.tasks) ? params.tasks as TaskParam[] : [];
			const chainParams: ChainParam[] = Array.isArray(params.chain) ? params.chain as ChainParam[] : [];

			// Resolve isolation mode
			const isolationMode = readIsolationMode();
			const useIsolation = Boolean(params.isolated) && isolationMode !== "none";

			const hasChain = chainParams.length > 0;
			const hasTasks = taskParams.length > 0;
			const hasSingle = Boolean(params.agent && params.task);
			const modeCount = Number(hasChain) + Number(hasTasks) + Number(hasSingle);

			const makeDetails =
				(mode: "single" | "parallel" | "chain") =>
				(results: SingleResult[]): SubagentDetails => ({
					mode,
					agentScope,
					projectAgentsDir: discovery.projectAgentsDir,
					results,
				});

			if (action === "status") {
				if (!params.runId) {
					return {
						content: [{ type: "text", text: "Status requires runId." }],
						details: makeDetails("single")([]),
						isError: true,
					};
				}
				let record = runStore.get(params.runId);
				if (record && record.status === "running") {
					// A record can outlive its process (harness restart, silent child
					// death): revalidate persisted pids before reporting `running`.
					record = await revalidateRunningRecord(runStore, record) ?? record;
				}
				return {
					content: [{ type: "text", text: formatRunRecord(record) }],
					// The snapshot rides the details (#2928) so the renderer can
					// present authored reports as Markdown while the content text
					// above stays the model-facing record dump.
					details: record ? { ...makeDetails("single")([]), runRecord: record } : makeDetails("single")([]),
					...(record ? {} : { isError: true }),
				};
			}

			const boundUsageSink = bindDispatchUsageSink(ctx.sessionManager);

			if (action === "resume") {
				if (!params.runId) {
					return {
						content: [{ type: "text", text: "Resume requires runId." }],
						details: makeDetails("single")([]),
						isError: true,
					};
				}
				const record = runStore.get(params.runId);
				if (!record) {
					return {
						content: [{ type: "text", text: `Subagent run not found: ${params.runId}` }],
						details: makeDetails("single")([]),
						isError: true,
					};
				}
				const followUp = params.followUp ?? params.task;
				if (!followUp) {
					return {
						content: [{ type: "text", text: "Resume requires followUp or task." }],
						details: makeDetails("single")([]),
						isError: true,
					};
				}
				const preflight = resolveResumeChild(record, params.agent);
				if (!preflight.ok) {
					return {
						content: [{ type: "text", text: preflight.message }],
						details: makeDetails("single")([]),
						isError: true,
					};
				}
				const selected = preflight.child;
				const settleDelegation = recordDelegation(pi, () => ctx.sessionManager.getSessionId(), {
					id: crypto.randomUUID(), mode: "single", count: 1, forkCount: 1, background: false,
				});
				const result = await runSingleAgent(
					ctx.cwd,
					agents,
					selected.agent,
					followUp,
					selected.cwd,
					undefined,
					signal,
					onUpdate,
					makeDetails("single"),
					{
						modelOverride: params.model,
						contextMode: "fresh",
						parentSessionManager: ctx.sessionManager,
						boundUsageSink,
						sessionOverride: { mode: "fork", sessionFile: preflight.sessionFile, sessionDir: path.dirname(preflight.sessionFile) },
						trackingName: selected.trackingName,
						thinkingOverride: params.thinking,
						questionCtx: ctx,
					},
				);
				const delegationSucceeded = result.exitCode === 0 && result.stopReason !== "error" && result.stopReason !== "aborted";
				settleDelegation(delegationSucceeded ? 1 : 0, delegationSucceeded ? 0 : 1);
				return {
					content: [{ type: "text", text: getFinalOutput(result.messages) || result.errorMessage || result.stderr || "(no output)" }],
					details: makeDetails("single")([result]),
					...(result.exitCode === 0 ? {} : { isError: true }),
				};
			}

			if (modeCount !== 1) {
				const available = agents.map((a) => `${a.name} (${a.source})`).join(", ") || "none";
				return {
					content: [
						{
							type: "text",
							text: `Invalid parameters. Provide exactly one mode.\nAvailable agents: ${available}`,
						},
					],
					details: makeDetails("single")([]),
				};
			}

			// Dispatch telemetry — emit invoked once per dispatch and completed before each return.
			// Fresh flowId per dispatch (subagent runs aren't currently plumbed with the parent
			// auto-mode flowId; per-dispatch ids still let us measure frequency, batch size, mode).
			const dispatchMode: "single" | "parallel" | "chain" = hasChain ? "chain" : hasTasks ? "parallel" : "single";
			const dispatchAgents = hasChain
				? chainParams.map((s) => s.agent)
				: hasTasks
					? taskParams.map((t) => t.agent)
					: params.agent
						? [params.agent]
						: [];
			const dispatchTasks = hasChain
				? chainParams.map((s) => s.task)
				: hasTasks
					? taskParams.map((t) => t.task)
					: params.task
						? [params.task]
						: [];
			const dispatchId = crypto.randomUUID();
			const dispatchStartMs = Date.now();
			// Detached completion can outlive a session switch. Only the original
			// dispatch owner may receive the turn-starting notification.
			let dispatchSessionId: string | undefined;
			try { dispatchSessionId = ctx.sessionManager.getSessionId(); } catch { /* Stale runtime. */ }
			let finalResults: SingleResult[] = [];
			let dispatchCompletedEmitted = false;
			const usedTrackingNames = new Set<string>();
			const dispatchTrackingNames = dispatchAgents.map(() => {
				const trackingName = createSubagentTrackingName(usedTrackingNames);
				usedTrackingNames.add(trackingName);
				return trackingName;
			});
			const dispatchContextMode: SubagentContextMode =
				hasChain && chainParams.some((step) => (step.context ?? contextMode) === "fork")
					? "fork"
					: hasTasks && taskParams.some((task) => (task.context ?? contextMode) === "fork")
						? "fork"
						: contextMode;
			const forkCount = hasChain
				? chainParams.filter((step) => (step.context ?? contextMode) === "fork").length
				: hasTasks
					? taskParams.filter((task) => (task.context ?? contextMode) === "fork").length
					: contextMode === "fork" ? 1 : 0;
			const settleDelegation = recordDelegation(pi, () => ctx.sessionManager.getSessionId(), {
				id: dispatchId, mode: dispatchMode, count: dispatchAgents.length,
				forkCount, background: params.background === true,
			});
			const dispatchChildren = dispatchAgents.map((agent, index) => {
				const rawCwd = hasChain
					? chainParams[index]?.cwd
					: hasTasks
						? taskParams[index]?.cwd
						: params.cwd;
				return {
					agent,
					trackingName: dispatchTrackingNames[index],
					task: dispatchTasks[index] ?? "",
					cwd: resolveSubagentWorktreeCwd(ctx.cwd, rawCwd),
					thinking: effectiveThinkingForAgent(
						agents,
						agent,
						hasChain
							? chainParams[index]?.thinking ?? params.thinking
							: hasTasks
								? taskParams[index]?.thinking ?? params.thinking
								: params.thinking,
					),
				};
			});
			try {
				runStore.create(createInitialRunRecord({
					runId: dispatchId,
					mode: dispatchMode as SubagentRunMode,
					contextMode: dispatchContextMode,
					cwd: ctx.cwd,
					children: dispatchChildren,
				}));
			} catch {
				// Persistence is observability; execution remains authoritative.
			}

			const persistRunResults = (results: SingleResult[], completed = false): void => {
				try {
					runStore.update(dispatchId, (record) => {
						const children = [...record.children];
						for (let index = 0; index < results.length; index++) {
							const result = results[index];
							if (!result) continue;
							children[index] = {
								...children[index],
								...resultToChildArtifact(result, index, children[index]?.cwd),
							};
						}
						if (completed) {
							for (let index = 0; index < children.length; index++) {
								const child = children[index];
								if (child.status === "queued" || child.status === "running") {
									children[index] = {
										...child,
										status: "failed",
										completedAt: new Date().toISOString(),
										errorMessage: "Subagent run ended before this child completed.",
									};
								}
							}
						}
						const status = completed ? deriveRunStatus(children) : "running";
						const failed = children.find((child) => child.status === "failed");
						const interrupted = children.find((child) => child.status === "interrupted");
						return {
							...record,
							children,
							status,
							...(completed && status !== "running" ? { completedAt: new Date().toISOString() } : {}),
							...(interrupted
								? { failure: { type: "interrupted" as const, message: interrupted.errorMessage || interrupted.stderr || "Subagent run was interrupted" } }
								: failed
									? { failure: { type: failed.merge?.success === false ? "merge-failed" as const : "child-failed" as const, message: failed.errorMessage || failed.stderr || `Subagent ${failed.agent} failed` } }
									: {}),
						};
					});
				} catch {
					// Persistence is observability; execution remains authoritative.
				}
			};

			// Persist the child's OS pid so action: "status" can revalidate a run
			// left `running` by a harness restart or a silent child death (#2364).
			const noteChildPid = (index: number) => (pid: number | undefined): void => {
				if (pid === undefined) return;
				try {
					runStore.update(dispatchId, (record) => {
						if (!record.children[index]) return record;
						const children = [...record.children];
						children[index] = { ...children[index], pid };
						return { ...record, children };
					});
				} catch {
					// Persistence is observability; execution remains authoritative.
				}
			};

			emitJournalEvent(ctx.cwd, {
				ts: new Date().toISOString(),
				flowId: dispatchId,
				seq: 0,
				eventType: "subagent-invoked",
				data: {
					dispatchId,
					mode: dispatchMode,
					agents: dispatchAgents,
					batchSize: dispatchAgents.length,
					unitType: getCurrentPhase() ?? null,
					isolated: useIsolation,
				},
			});

			const zeroUsage = (): UsageStats => ({
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				cost: 0,
				contextTokens: 0,
				turns: 0,
			});
			const errorMessageFor = (err: unknown): string =>
				err instanceof Error ? err.message : String(err || "subagent dispatch failed");
			// Failure attribution uses the signal the executor actually ran under:
			// detached batches run with no signal, so a launch failure after the
			// dispatching turn was canceled is an error, not an abort (#2820).
			// failureSignal is always passed explicitly (no default): an explicit
			// `undefined` must mean "ran detached", not "fall back to the turn".
			const makeFailureResult = (
				err: unknown,
				agent: string,
				task: string,
				step: number | undefined,
				trackingName: string | undefined,
				failureSignal: AbortSignal | undefined,
			): SingleResult => {
				const message = errorMessageFor(err);
				const dispatchIndex = dispatchAgents.findIndex((dispatchAgent, index) =>
					dispatchAgent === agent && dispatchTasks[index] === task
				);
				return {
					agent,
					trackingName: trackingName ?? (dispatchIndex >= 0 ? dispatchTrackingNames[dispatchIndex] : undefined),
					agentSource: "unknown",
					task,
					exitCode: 1,
					messages: [],
					stderr: message,
					usage: zeroUsage(),
					stopReason: failureSignal?.aborted ? "aborted" : "error",
					errorMessage: message,
					thinking: dispatchIndex >= 0 ? dispatchChildren[dispatchIndex]?.thinking : undefined,
					...(step !== undefined ? { step } : {}),
				};
			};
			const synthesizeFailureResults = (err: unknown, failureSignal: AbortSignal | undefined): SingleResult[] => {
				if (finalResults.length > 0) {
					let patchedRunning = false;
					const patched = finalResults.map((result) => {
						if (result.exitCode !== -1) return result;
						patchedRunning = true;
						const message = errorMessageFor(err);
						return {
							...result,
							exitCode: 1,
							stderr: result.stderr || message,
							stopReason: failureSignal?.aborted ? "aborted" : "error",
							errorMessage: result.errorMessage || message,
							usage: result.usage ?? zeroUsage(),
							// Freeze elapsed display at the failure moment (#2396)
							completedAt: Date.now(),
						};
					});
					if (patchedRunning || patched.some((result) => result.exitCode !== 0)) return patched;

					const nextIndex = finalResults.length < dispatchAgents.length ? finalResults.length : 0;
					if (nextIndex > 0) {
						return [
							...finalResults,
							makeFailureResult(
								err,
								dispatchAgents[nextIndex] ?? "unknown",
								dispatchTasks[nextIndex] ?? "",
								dispatchMode === "chain" ? nextIndex + 1 : undefined,
								dispatchTrackingNames[nextIndex],
								failureSignal,
							),
						];
					}
				}

				const agentsForFailure = dispatchAgents.length > 0 ? dispatchAgents : ["unknown"];
				return agentsForFailure.map((agent, index) =>
					makeFailureResult(
						err,
						agent,
						dispatchTasks[index] ?? "",
						dispatchMode === "chain" ? index + 1 : undefined,
						dispatchTrackingNames[index],
						failureSignal,
					),
				);
			};
			const finishDispatch = (results: SingleResult[]): void => {
				if (dispatchCompletedEmitted) return;
				finalResults = results;
				dispatchCompletedEmitted = true;
				persistRunResults(results, true);
				const successCount = results.filter((r) => r.exitCode === 0).length;
				const failureCount = results.filter((r) => r.exitCode !== 0).length;
				const observedSuccesses = results.filter((r) => r.exitCode === 0 && r.stopReason !== "error" && r.stopReason !== "aborted").length;
				settleDelegation(observedSuccesses, results.length - observedSuccesses);
				const totalCost = results.reduce((s, r) => s + (r.usage?.cost ?? 0), 0);
				const totalInputTokens = results.reduce((s, r) => s + (r.usage?.input ?? 0), 0);
				const totalOutputTokens = results.reduce((s, r) => s + (r.usage?.output ?? 0), 0);
				emitJournalEvent(ctx.cwd, {
					ts: new Date().toISOString(),
					flowId: dispatchId,
					seq: 1,
					eventType: "subagent-completed",
					data: {
						dispatchId,
						mode: dispatchMode,
						agents: dispatchAgents,
						successCount,
						failureCount,
						totalCost,
						totalInputTokens,
						totalOutputTokens,
						wallTimeMs: Date.now() - dispatchStartMs,
					},
				});
			};

			// A detached run's completion is otherwise invisible: the journal event
		// has no turn-starting consumer, so the session idles until the model
		// happens to poll action: "status" (#2363). Re-invoke it with a short
		// summary. One wake per dispatch, interactive sessions only, and fully
		// defensive — a wake failure must never affect persistence or escape
		// the unobserved IIFE (ctx.hasUI itself can throw on a stale runtime).
		let backgroundWakeSent = false;
		const wakeSessionAfterDetachedCompletion = (results: SingleResult[]): void => {
			try {
				if (!ctx.hasUI || backgroundWakeSent || !dispatchSessionId || ctx.sessionManager.getSessionId() !== dispatchSessionId) return;
				backgroundWakeSent = true;
				const successCount = results.filter((r) => r.exitCode === 0).length;
				const failureCount = results.length - successCount;
				const totalCost = results.reduce((s, r) => s + (r.usage?.cost ?? 0), 0);
				const wallSeconds = ((Date.now() - dispatchStartMs) / 1000).toFixed(1);
				// The host renders this message as Markdown (#2928): keep it to the
				// aggregate completion facts plus the inspection pointer. Per-agent
				// outcomes and raw diagnostics live in the status report — repeating
				// them here would both duplicate facts and reinterpret source.
				void pi.sendMessage(
					{
						customType: "subagent_completed",
						content: [
							`Background subagent run ${dispatchId} finished in ${wallSeconds}s: ${successCount} succeeded, ${failureCount} failed (cost $${totalCost.toFixed(4)}).`,
							`Full output is persisted. Inspect it with the subagent tool, action: "status", runId: "${dispatchId}", and process the results in this turn.`,
						].join("\n"),
						display: true,
						details: { dispatchId, mode: dispatchMode, agents: dispatchAgents, successCount, failureCount },
					},
					{ triggerTurn: true },
				).catch(() => {
					// Wake delivery is best-effort; persistence above is authoritative.
				});
			} catch {
				// A wake failure must never affect persistence.
			}
		};

			// Batch executors shared by the synchronous dispatch paths and detached
			// background runs (#2820): a background batch must not drift from
			// synchronous semantics, so ordering, {previous} handoff, concurrency,
			// per-task overrides, retry, worker identity, isolation, cmux splits,
			// and run-record persistence live here once. Detached runs pass no
			// signal (children must outlive the dispatching turn) and no update
			// forwarding (the tool call has returned; the persisted run record and
			// action: "status" are the observation surface).
			const runChainBatch = async (
				batchSignal: AbortSignal | undefined,
				batchOnUpdate: OnUpdateCallback | undefined,
			): Promise<SingleResult[]> => {
				const results: SingleResult[] = [];
				finalResults = results;
				let previousOutput = "";

				for (let i = 0; i < chainParams.length; i++) {
					const step = chainParams[i];
					const taskWithContext = step.task.replace(/\{previous\}/g, previousOutput);

					// Create update callback that includes all previous results
					const chainUpdate: OnUpdateCallback = (partial) => {
						// Combine completed results with current streaming result
						const currentResult = partial.details?.results[0];
						if (currentResult) {
							const allResults = [...results, currentResult];
							persistRunResults(allResults);
							if (batchOnUpdate) {
								batchOnUpdate({
									content: partial.content,
									details: makeDetails("chain")(allResults),
								});
							}
						}
					};

					const stepCwd = resolveSubagentWorktreeCwd(ctx.cwd, step.cwd);
					const result = await runSingleAgent(
						ctx.cwd,
						agents,
						step.agent,
						taskWithContext,
						stepCwd,
						i + 1,
						batchSignal,
						chainUpdate,
						makeDetails("chain"),
						{
							modelOverride: step.model || params.model,
							contextMode: step.context ?? contextMode,
							parentSessionManager: ctx.sessionManager,
							boundUsageSink,
							trackingName: dispatchTrackingNames[i],
							thinkingOverride: step.thinking ?? params.thinking,
							onChildSpawned: noteChildPid(i),
							questionCtx: ctx,
						},
					);
					results.push(result);
					persistRunResults(results);

					const isError =
						result.exitCode !== 0 || result.stopReason === "error" || result.stopReason === "aborted";
					// A failed step stops the chain; it is the last entry. The caller
					// formats the stop (synchronous) or the aggregate wake (background).
					if (isError) return results;
					previousOutput = getFinalOutput(result.messages);
				}
				return results;
			};

			const runParallelBatch = async (
				batchSignal: AbortSignal | undefined,
				batchOnUpdate: OnUpdateCallback | undefined,
			): Promise<SingleResult[]> => {
				// Track all results for streaming updates
				const allResults: SingleResult[] = new Array(taskParams.length);

				// Requested identity per child: task override → tool default → agent frontmatter,
				// resolved with the same precedence execution uses (#2396). Display-only:
				// execution overrides below stay `t.* || params.*` so argv is unchanged.
				const workerIdentities = taskParams.map((t) => {
					const taskAgent = agents.find((a) => a.name === t.agent);
					return {
						model: t.model || params.model || taskAgent?.model,
						thinking: t.thinking ?? params.thinking ?? taskAgent?.thinking,
					};
				});

				// Initialize placeholder results
				for (let i = 0; i < taskParams.length; i++) {
					allResults[i] = {
						agent: taskParams[i].agent,
						trackingName: dispatchTrackingNames[i],
						agentSource: "unknown",
						task: taskParams[i].task,
						exitCode: -1, // -1 = still running
						messages: [],
						stderr: "",
						usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, contextTokens: 0, turns: 0 },
						// Identity is known before the child's first event; timing starts at execution
						...(workerIdentities[i].model !== undefined ? { model: workerIdentities[i].model } : {}),
						...(workerIdentities[i].thinking !== undefined ? { thinking: workerIdentities[i].thinking } : {}),
					};
				}
				finalResults = allResults;

				const emitParallelUpdate = () => {
					if (batchOnUpdate) {
						const running = allResults.filter((r) => r.exitCode === -1).length;
						const done = allResults.filter((r) => r.exitCode !== -1).length;
						batchOnUpdate({
							content: [
								{ type: "text", text: `Parallel: ${done}/${allResults.length} done, ${running} running...` },
							],
							details: makeDetails("parallel")([...allResults]),
						});
					}
				};

				const MAX_RETRIES = 1; // Retry failed tasks once
				const batchId = crypto.randomUUID();
				const batchSize = taskParams.length;
				// Pre-create a grid layout for cmux splits so agents get a clean tiled arrangement
				const gridSurfaces = cmuxSplitsEnabled
					? await cmuxClient.createGridLayout(Math.min(batchSize, MAX_CONCURRENCY))
					: [];
				const results = await mapWithConcurrencyLimit(taskParams, MAX_CONCURRENCY, async (t, index) => {
					const taskModel = t.model || params.model;
					const taskThinking = t.thinking ?? params.thinking;
					const workerId = registerWorker(t.agent, t.task, index, batchSize, batchId, workerIdentities[index]);
					const syncWorkerIdentity = (result: SingleResult) => {
						updateWorkerIdentity(workerId, {
							...(result.model !== undefined ? { model: result.model } : {}),
							reportedModel: result.reportedModel,
							...(result.thinking !== undefined ? { thinking: result.thinking } : {}),
						});
					};
					// A retry supersedes the failed attempt's result object, which
					// would silently drop its billable usage from the card and the
					// run record (#2821). Bank the replaced attempt and fold it into
					// every later view of this slot; the parent-session accumulator
					// already banks each attempt separately under its own key.
					let bankedUsage: UsageStats | undefined;
					const withBankedUsage = (usage: UsageStats): UsageStats => {
						if (!bankedUsage) return usage;
						return {
							input: bankedUsage.input + usage.input,
							output: bankedUsage.output + usage.output,
							cacheRead: bankedUsage.cacheRead + usage.cacheRead,
							cacheWrite: bankedUsage.cacheWrite + usage.cacheWrite,
							cost: bankedUsage.cost + usage.cost,
							contextTokens: usage.contextTokens,
							turns: bankedUsage.turns + usage.turns,
						};
					};
					const updateParallelResult = (partial: AgentToolResult<SubagentDetails>) => {
						if (partial.details?.results[0]) {
							const raw = partial.details.results[0];
							syncWorkerIdentity(raw);
							allResults[index] = bankedUsage ? { ...raw, usage: withBankedUsage(raw.usage) } : raw;
							persistRunResults([...allResults]);
							emitParallelUpdate();
						}
					};
					const executeOnce = (
						runCwd: string | undefined,
						projectRoot?: string,
						projectRootSourceCwd?: string,
					) => {
						const runOptions: SubagentRunOptions = {
							modelOverride: taskModel,
							contextMode: t.context ?? contextMode,
							parentSessionManager: ctx.sessionManager,
							boundUsageSink,
							trackingName: dispatchTrackingNames[index],
							thinkingOverride: taskThinking,
							projectRoot,
							projectRootSourceCwd,
							onChildSpawned: noteChildPid(index),
							questionCtx: ctx,
						};
						return cmuxSplitsEnabled
							? runSingleAgentInCmuxSplit(
								cmuxClient,
								gridSurfaces[index] ?? (index % 2 === 0 ? "right" : "down"),
								ctx.cwd,
								agents,
								t.agent,
								t.task,
								runCwd,
								undefined,
								batchSignal,
								updateParallelResult,
								makeDetails("parallel"),
								runOptions,
							)
							: runSingleAgent(
								ctx.cwd,
								agents,
								t.agent,
								t.task,
								runCwd,
								undefined,
								batchSignal,
								updateParallelResult,
								makeDetails("parallel"),
								runOptions,
							);
					};
					const runTask = async () => {
						let isolation: IsolationEnvironment | null = null;
						const effectiveCwd = resolveSubagentWorktreeCwd(ctx.cwd, t.cwd);
						try {
							if (useIsolation) {
								const taskId = crypto.randomUUID();
								isolation = await createIsolation(effectiveCwd, taskId, isolationMode);
							}

							const projectRoot = isolation
								? resolveSubagentProjectRoot(ctx.cwd, effectiveCwd)
								: undefined;
							const result = await executeOnce(
								isolation ? isolation.workDir : effectiveCwd,
								projectRoot,
								isolation ? effectiveCwd : undefined,
							);
							if (isolation && result.exitCode === 0) {
								const patches = await isolation.captureDelta();
								const mergeResult = patches.length > 0
									? await mergeDeltaPatches(effectiveCwd, patches)
									: { success: true, appliedPatches: [], failedPatches: [] };
								result.mergeResult = mergeResult;
								if (!mergeResult.success) {
									result.exitCode = 1;
									result.stopReason = "error";
									result.errorMessage = `Patch merge failed: ${mergeResult.error || "unknown error"}`;
									result.stderr = result.stderr || result.errorMessage;
								}
							}
							return result;
						} finally {
							if (isolation) await isolation.cleanup();
						}
					};
					let result: SingleResult;
					try {
						result = await runTask();

						// Auto-retry failed tasks (likely API rate limit or transient error)
						const isFailed = result.exitCode !== 0 || (result.messages.length === 0 && !batchSignal?.aborted);
						if (isFailed && MAX_RETRIES > 0 && !batchSignal?.aborted && !result.messages.some(isCutText)) {
							// The superseded attempt's billable usage must not vanish
							// from the card or run record (#2821): bank it and fold it
							// into every later view of this slot. The parent-session
							// accumulator already banked it under the attempt's own key.
							bankedUsage = result.usage;
							result = await runTask();
							result.usage = withBankedUsage(result.usage);
						}
					} catch (err) {
						// A thrown launch (isolation, fork setup) fails this child, not
						// the batch: the executor must await every worker before the
						// batch finalizes, or a detached run would complete early and
						// the stragglers' progress writes would resurrect the terminal
						// record as `running` (#2820 review).
						result = makeFailureResult(err, t.agent, t.task, undefined, dispatchTrackingNames[index], batchSignal);
					}

					syncWorkerIdentity(result);
					updateWorker(workerId, result.exitCode === 0 ? "completed" : "failed");
					allResults[index] = result;
					persistRunResults([...allResults]);
					emitParallelUpdate();
					return result;
				});
				finalResults = results;
				return results;
			};

			try {
			if ((agentScope === "project" || agentScope === "both") && confirmProjectAgents && ctx.hasUI) {
				const requestedAgentNames = new Set<string>();
				if (hasChain) for (const step of chainParams) requestedAgentNames.add(step.agent);
				if (hasTasks) for (const t of taskParams) requestedAgentNames.add(t.agent);
				if (params.agent) requestedAgentNames.add(params.agent);

				const projectAgentsRequested = Array.from(requestedAgentNames)
					.map((name) => agents.find((a) => a.name === name))
					.filter((a): a is AgentConfig => a?.source === "project");

				if (projectAgentsRequested.length > 0) {
					const names = projectAgentsRequested.map((a) => a.name).join(", ");
					const dir = discovery.projectAgentsDir ?? "(unknown)";
					const ok = await ctx.ui.confirm(
						"Run project-local agents?",
						`Agents: ${names}\nSource: ${dir}\n\nProject agents are repo-controlled. Only continue for trusted repositories.`,
					);
					if (!ok) {
						finishDispatch([]);
						return {
							content: [{ type: "text", text: "Canceled: project-local agents not approved." }],
							details: makeDetails(hasChain ? "chain" : hasTasks ? "parallel" : "single")([]),
						};
					}
				}
			}

			// Batch-size validation must fail before any launch, synchronous or
			// detached (#2820).
			if (taskParams.length > MAX_PARALLEL_TASKS) {
				finishDispatch([]);
				return {
					content: [
						{
							type: "text",
							text: `Too many parallel tasks (${taskParams.length}). Max is ${MAX_PARALLEL_TASKS}.`,
						},
					],
					details: makeDetails("parallel")([]),
				};
			}

			if (params.background) {
				// Detached single-child body (isolation + run + merge). Throws on
				// abort or funnel failure; the IIFE below synthesizes failures.
				const runSingleDetached = async (): Promise<SingleResult> => {
					let isolation: IsolationEnvironment | null = null;
					try {
						const effectiveCwd = resolveSubagentWorktreeCwd(ctx.cwd, params.cwd);
						if (useIsolation) {
							const taskId = crypto.randomUUID();
							isolation = await createIsolation(effectiveCwd, taskId, isolationMode);
						}
						const projectRoot = isolation
							? resolveSubagentProjectRoot(ctx.cwd, effectiveCwd)
							: undefined;
						const result = await runSingleAgent(
							ctx.cwd,
							agents,
							params.agent!,
							params.task!,
							isolation ? isolation.workDir : effectiveCwd,
							undefined,
							undefined,
							(partial) => {
								if (partial.details?.results[0]) persistRunResults([partial.details.results[0]]);
							},
							makeDetails("single"),
							{
								modelOverride: params.model,
								contextMode,
								parentSessionManager: ctx.sessionManager,
								boundUsageSink,
								trackingName: dispatchTrackingNames[0],
								thinkingOverride: params.thinking,
								projectRoot,
								projectRootSourceCwd: isolation ? effectiveCwd : undefined,
								onChildSpawned: noteChildPid(0),
								questionCtx: ctx,
							},
						);
						if (isolation && result.exitCode === 0) {
							const patches = await isolation.captureDelta();
							if (patches.length > 0) {
								const mergeResult = await mergeDeltaPatches(effectiveCwd, patches);
								result.mergeResult = mergeResult;
								if (!mergeResult.success) {
									result.exitCode = 1;
									result.stopReason = "error";
									result.errorMessage = `Patch merge failed: ${mergeResult.error || "unknown error"}`;
									result.stderr = result.stderr || result.errorMessage;
								}
							}
						}
						return result;
					} finally {
						if (isolation) await isolation.cleanup();
					}
				};

				// Every valid mode launches detached through the same executors the
				// synchronous paths use (#2820); only completion differs: the run
				// record goes terminal and one aggregate wake re-invokes the session.
				void (async () => {
					let results: SingleResult[];
					try {
						if (hasChain) results = await runChainBatch(undefined, undefined);
						else if (hasTasks) results = await runParallelBatch(undefined, undefined);
						else results = [await runSingleDetached()];
						finishDispatch(results);
						wakeSessionAfterDetachedCompletion(results);
				} catch (err) {
					// The detached run executed with no signal, so failure synthesis
					// must not attribute the dispatching turn's cancellation (#2820).
					const failures = synthesizeFailureResults(err, undefined);
					finishDispatch(failures);
					wakeSessionAfterDetachedCompletion(failures);
				}
				})();

				return {
					content: [{
						type: "text",
						text: `Started background subagent run ${dispatchId}. Use action: "status" with runId: "${dispatchId}" to inspect it.`,
					}],
					details: makeDetails(dispatchMode)([]),
				};
			}

			if (chainParams.length > 0) {
				const results = await runChainBatch(signal, onUpdate);
				const last = results[results.length - 1];
				const isError =
					last.exitCode !== 0 || last.stopReason === "error" || last.stopReason === "aborted";
				if (isError) {
					const errorMsg =
						last.errorMessage || last.stderr || getFinalOutput(last.messages) || "(no output)";
					return {
						content: [{ type: "text", text: `Chain stopped at step ${results.length} (${last.agent}): ${errorMsg}` }],
						details: makeDetails("chain")(results),
						isError: true,
					};
				}
				return {
					content: [{ type: "text", text: getFinalOutput(last.messages) || "(no output)" }],
					details: makeDetails("chain")(results),
				};
			}

			if (taskParams.length > 0) {
				const results = await runParallelBatch(signal, onUpdate);

				const successCount = results.filter((r) => r.exitCode === 0).length;
				const summaries = results.map((r) => {
					const isError = r.exitCode !== 0 || r.stopReason === "error" || r.stopReason === "aborted";
					const output = isError
						? (r.errorMessage || r.stderr || getFinalOutput(r.messages) || "(no output)")
						: getFinalOutput(r.messages);
					return `[${formatAgentLabel(r.agent, r.trackingName)}] ${r.exitCode === 0 ? "completed" : `failed (exit ${r.exitCode})`}: ${output || "(no output)"}`;
				});
				finishDispatch(results);
				return {
					content: [
						{
							type: "text",
							text: `Parallel: ${successCount}/${results.length} succeeded\n\n${summaries.join("\n\n")}`,
						},
					],
					details: makeDetails("parallel")(results),
					...(results.some(r => r.exitCode !== 0 && r.messages.some(isCutText)) ? { isError: true } : {}),
				};
			}

			if (params.agent && params.task) {
				let isolation: IsolationEnvironment | null = null;
				let mergeResult: MergeResult | undefined;
				try {
					const effectiveCwd = resolveSubagentWorktreeCwd(ctx.cwd, params.cwd);

					if (useIsolation) {
						const taskId = crypto.randomUUID();
						isolation = await createIsolation(effectiveCwd, taskId, isolationMode);
					}
					const projectRoot = isolation
						? resolveSubagentProjectRoot(ctx.cwd, effectiveCwd)
						: undefined;

					const singleUpdate: OnUpdateCallback = (partial) => {
						if (partial.details?.results[0]) persistRunResults([partial.details.results[0]]);
						if (onUpdate) onUpdate(partial);
					};
					const runOptions: SubagentRunOptions = {
						modelOverride: params.model,
						contextMode,
						parentSessionManager: ctx.sessionManager,
						boundUsageSink,
						trackingName: dispatchTrackingNames[0],
						thinkingOverride: params.thinking,
						projectRoot,
						projectRootSourceCwd: isolation ? effectiveCwd : undefined,
						onChildSpawned: noteChildPid(0),
						questionCtx: ctx,
					};
					const result = cmuxSplitsEnabled
						? await runSingleAgentInCmuxSplit(
							cmuxClient,
							"right",
							ctx.cwd,
							agents,
							params.agent,
							params.task,
							isolation ? isolation.workDir : effectiveCwd,
							undefined,
							signal,
							singleUpdate,
							makeDetails("single"),
							runOptions,
						)
						: await runSingleAgent(
							ctx.cwd,
							agents,
							params.agent,
							params.task,
							isolation ? isolation.workDir : effectiveCwd,
							undefined,
							signal,
							singleUpdate,
							makeDetails("single"),
							runOptions,
						);
					finalResults = [result];

					// Capture and merge delta if isolated
					if (isolation) {
						const patches = await isolation.captureDelta();
						if (patches.length > 0) {
							mergeResult = await mergeDeltaPatches(effectiveCwd, patches);
							result.mergeResult = mergeResult;
							if (!mergeResult.success) {
								result.exitCode = 1;
								result.stopReason = "error";
								result.errorMessage = `Patch merge failed: ${mergeResult.error || "unknown error"}`;
								result.stderr = result.stderr || result.errorMessage;
							}
						}
					}

					const isError = result.exitCode !== 0 || result.stopReason === "error" || result.stopReason === "aborted";
					if (isError) {
						const errorMsg =
							result.errorMessage || result.stderr || getFinalOutput(result.messages) || "(no output)";
						finishDispatch([result]);
						return {
							content: [{ type: "text", text: `Agent ${result.stopReason || "failed"}: ${errorMsg}` }],
							details: makeDetails("single")([result]),
							isError: true,
						};
					}

					let outputText = getFinalOutput(result.messages) || "(no output)";
					if (mergeResult && !mergeResult.success) {
						outputText += `\n\n⚠ Patch merge failed: ${mergeResult.error || "unknown error"}`;
					}
					finishDispatch([result]);
					return {
						content: [{ type: "text", text: outputText }],
						details: makeDetails("single")([result]),
					};
				} finally {
					if (isolation) {
						await isolation.cleanup();
					}
				}
			}

			finishDispatch([]);
			const available = agents.map((a) => `${a.name} (${a.source})`).join(", ") || "none";
			return {
				content: [{ type: "text", text: `Invalid parameters. Available agents: ${available}` }],
				details: makeDetails("single")([]),
			};
			} catch (err) {
				if (!dispatchCompletedEmitted) finalResults = synthesizeFailureResults(err, signal);
				throw err;
			} finally {
				if (!params.background) finishDispatch(finalResults);
			}
		},

		renderCall(args, theme, context) {
			// Ctrl+O exposes the complete untruncated assignment for every entry
			// (#2834); the collapsed overview stays compact (40-char previews,
			// first three entries). The Text component wraps long lines
			// ANSI-safely at terminal width, so full tasks need no slicing here.
			const expanded = context?.expanded ?? false;
			const scope: AgentScope = args.agentScope ?? "both";
			if (args.chain && args.chain.length > 0) {
				const listedCount = expanded ? args.chain.length : Math.min(args.chain.length, 3);
				let text =
					theme.fg("toolTitle", theme.bold("subagent ")) +
					theme.fg("accent", `chain (${args.chain.length} steps)`) +
					theme.fg("muted", ` [${scope}]`);
				for (let i = 0; i < listedCount; i++) {
					const step = args.chain[i];
					// Args may still be streaming: never assume task is present.
					const rawTask: string = step.task ?? "";
					// Clean up {previous} placeholder for display (the executed
					// task, with the placeholder substituted, renders in full in
					// the result detail); fall back to the raw task when cleanup
					// would blank the entry.
					const cleanTask = rawTask.replace(/\{previous\}/g, "").trim() || rawTask;
					const preview = expanded || cleanTask.length <= 40 ? cleanTask : `${cleanTask.slice(0, 40)}...`;
					text +=
						"\n  " +
						theme.fg("muted", `${i + 1}.`) +
						" " +
						theme.fg("accent", step.agent) +
						theme.fg("dim", ` ${preview}`);
				}
				if (!expanded && args.chain.length > 3) {
					text += `\n  ${theme.fg("muted", `... +${args.chain.length - 3} more`)}`;
				}
				return new Text(text, 0, 0);
			}
			if (args.tasks && args.tasks.length > 0) {
				const listedTasks = expanded ? args.tasks : args.tasks.slice(0, 3);
				let text =
					theme.fg("toolTitle", theme.bold("subagent ")) +
					theme.fg("accent", `parallel (${args.tasks.length} tasks)`) +
					theme.fg("muted", ` [${scope}]`);
				for (const t of listedTasks) {
					// Args may still be streaming: never render a bare undefined.
					const taskText: string = t.task ?? "";
					const preview = expanded || taskText.length <= 40 ? taskText : `${taskText.slice(0, 40)}...`;
					text += `\n  ${theme.fg("accent", t.agent)}${theme.fg("dim", ` ${preview}`)}`;
				}
				if (!expanded && args.tasks.length > 3) {
					text += `\n  ${theme.fg("muted", `... +${args.tasks.length - 3} more`)}`;
				}
				return new Text(text, 0, 0);
			}
			const agentName = args.agent || "...";
			const preview = args.task ? (args.task.length > 60 ? `${args.task.slice(0, 60)}...` : args.task) : "...";
			let text =
				theme.fg("toolTitle", theme.bold("subagent ")) +
				theme.fg("accent", agentName) +
				theme.fg("muted", ` [${scope}]`);
			text += `\n  ${theme.fg("dim", preview)}`;
			return new Text(text, 0, 0);
		},

		renderResult(result, { expanded }, theme) {
			const details = result.details as SubagentDetails | undefined;
			if (!details || details.results.length === 0) {
				// Background status reports (#2928): the run-record snapshot drives a
				// structured view that renders authored reports as Markdown while
				// lifecycle facts and raw diagnostics stay plain text. The same view
				// serves collapsed and expanded (status is an explicit inspection
				// action; truncating it would regress today's full-report fallback).
				if (details?.runRecord) {
					return renderRunRecordReport(details.runRecord, theme);
				}
				const text = result.content[0];
				return new Text(text?.type === "text" ? text.text : "(no output)", 0, 0);
			}

			const mdTheme = getMarkdownTheme();

			const renderDisplayItems = (items: DisplayItem[], limit?: number) => {
				const toShow = limit ? items.slice(-limit) : items;
				const skipped = limit && items.length > limit ? items.length - limit : 0;
				let text = "";
				if (skipped > 0) text += theme.fg("muted", `... ${skipped} earlier items\n`);
				for (const item of toShow) {
					if (item.type === "text") {
						const preview = expanded ? item.text : item.text.split("\n").slice(0, 3).join("\n");
						text += `${theme.fg("toolOutput", preview)}\n`;
					} else {
						text += `${theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme))}\n`;
					}
				}
				return text.trimEnd();
			};

			if (details.mode === "single" && details.results.length === 1) {
				const r = details.results[0];
				// A running child (live partial update) is in progress, never a
				// terminal failure (#3044): `toolUse` is an ordinary assistant
				// stop reason mid-turn, not an error.
				const isRunning = r.running === true || r.exitCode === -1;
				const isError = !isRunning && (r.exitCode !== 0 || r.stopReason === "error" || r.stopReason === "aborted");
				const icon = isRunning
					? theme.fg("warning", "⏳")
					: isError
						? theme.fg("error", "✗")
						: theme.fg("success", "✓");
				const displayItems = getDisplayItems(r.messages);
				const finalOutput = getFinalOutput(r.messages);
				const identity = formatWorkerIdentity(
					r,
					r.exitCode === -1 ? "running" : r.exitCode === 0 ? "completed" : "failed",
				);

				if (expanded) {
					const container = new Container();
					let header = `${icon} ${theme.fg("toolTitle", theme.bold(formatAgentLabel(r.agent, r.trackingName)))}${theme.fg("muted", ` (${r.agentSource})`)}`;
					if (isError && r.stopReason) header += ` ${theme.fg("error", `[${r.stopReason}]`)}`;
					container.addChild(new Text(header, 0, 0));
					if (isError && r.errorMessage)
						container.addChild(new Text(theme.fg("error", `Error: ${r.errorMessage}`), 0, 0));
					if (identity) container.addChild(new Text(theme.fg("dim", identity), 0, 0));
					container.addChild(new Spacer(1));
					container.addChild(new Text(theme.fg("muted", "─── Task ───"), 0, 0));
					container.addChild(new Text(theme.fg("dim", r.task), 0, 0));
					container.addChild(new Spacer(1));
					container.addChild(new Text(theme.fg("muted", "─── Output ───"), 0, 0));
					if (displayItems.length === 0 && !finalOutput) {
						container.addChild(new Text(theme.fg("muted", "(no output)"), 0, 0));
					} else {
						for (const item of displayItems) {
							if (item.type === "toolCall")
								container.addChild(
									new Text(
										theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)),
										0,
										0,
									),
								);
						}
						if (finalOutput) {
							container.addChild(new Spacer(1));
							container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
						}
					}
					const usageStr = formatUsageStats(r.usage, r.model);
					if (usageStr) {
						container.addChild(new Spacer(1));
						container.addChild(new Text(theme.fg("dim", usageStr), 0, 0));
					}
					return container;
				}

				let text = `${icon} ${theme.fg("toolTitle", theme.bold(formatAgentLabel(r.agent, r.trackingName)))}${theme.fg("muted", ` (${r.agentSource})`)}`;
				if (isError && r.stopReason) text += ` ${theme.fg("error", `[${r.stopReason}]`)}`;
				if (identity) text += `\n${theme.fg("dim", identity)}`;
				if (isError && r.errorMessage) text += `\n${theme.fg("error", `Error: ${r.errorMessage}`)}`;
				else if (displayItems.length === 0) text += `\n${theme.fg("muted", "(no output)")}`;
				else {
					text += `\n${renderDisplayItems(displayItems, COLLAPSED_ITEM_COUNT)}`;
					if (displayItems.length > COLLAPSED_ITEM_COUNT) text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
				}
				const usageStr = formatUsageStats(r.usage, r.model);
				if (usageStr) text += `\n${theme.fg("dim", usageStr)}`;
				return new Text(text, 0, 0);
			}

			const aggregateUsage = (results: SingleResult[]) => {
				const total = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 };
				for (const r of results) {
					total.input += r.usage.input;
					total.output += r.usage.output;
					total.cacheRead += r.usage.cacheRead;
					total.cacheWrite += r.usage.cacheWrite;
					total.cost += r.usage.cost;
					total.turns += r.usage.turns;
				}
				return total;
			};

			if (details.mode === "chain") {
				const successCount = details.results.filter((r) => r.exitCode === 0).length;
				const icon = successCount === details.results.length ? theme.fg("success", "✓") : theme.fg("error", "✗");

				if (expanded) {
					const container = new Container();
					container.addChild(
						new Text(
							icon +
								" " +
								theme.fg("toolTitle", theme.bold("chain ")) +
								theme.fg("accent", `${successCount}/${details.results.length} steps`),
							0,
							0,
						),
					);

					for (const r of details.results) {
						const rIcon = r.exitCode === 0 ? theme.fg("success", "✓") : theme.fg("error", "✗");
						const displayItems = getDisplayItems(r.messages);
						const finalOutput = getFinalOutput(r.messages);

						container.addChild(new Spacer(1));
						container.addChild(
							new Text(
								`${theme.fg("muted", `─── Step ${r.step}: `) + theme.fg("accent", formatAgentLabel(r.agent, r.trackingName))} ${rIcon}`,
								0,
								0,
							),
						);
						container.addChild(new Text(theme.fg("muted", "Task: ") + theme.fg("dim", r.task), 0, 0));
						const identity = formatWorkerIdentity(
							r,
							r.exitCode === -1 ? "running" : r.exitCode === 0 ? "completed" : "failed",
						);
						if (identity) container.addChild(new Text(theme.fg("dim", identity), 0, 0));

						// Show tool calls
						for (const item of displayItems) {
							if (item.type === "toolCall") {
								container.addChild(
									new Text(
										theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)),
										0,
										0,
									),
								);
							}
						}

						// Show final output as markdown
						if (finalOutput) {
							container.addChild(new Spacer(1));
							container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
						}

						const stepUsage = formatUsageStats(r.usage, r.model);
						if (stepUsage) container.addChild(new Text(theme.fg("dim", stepUsage), 0, 0));
					}

					const usageStr = formatUsageStats(aggregateUsage(details.results));
					if (usageStr) {
						container.addChild(new Spacer(1));
						container.addChild(new Text(theme.fg("dim", `Total: ${usageStr}`), 0, 0));
					}
					return container;
				}

				// Collapsed view
				let text =
					icon +
					" " +
					theme.fg("toolTitle", theme.bold("chain ")) +
					theme.fg("accent", `${successCount}/${details.results.length} steps`);
				for (const r of details.results) {
					const rIcon = r.exitCode === 0 ? theme.fg("success", "✓") : theme.fg("error", "✗");
					const displayItems = getDisplayItems(r.messages);
					text += `\n\n${theme.fg("muted", `─── Step ${r.step}: `)}${theme.fg("accent", formatAgentLabel(r.agent, r.trackingName))} ${rIcon}`;
					const identity = formatWorkerIdentity(
						r,
						r.exitCode === -1 ? "running" : r.exitCode === 0 ? "completed" : "failed",
					);
					if (identity) text += `\n${theme.fg("dim", identity)}`;
					if (displayItems.length === 0) text += `\n${theme.fg("muted", "(no output)")}`;
					else text += `\n${renderDisplayItems(displayItems, 5)}`;
				}
				const usageStr = formatUsageStats(aggregateUsage(details.results));
				if (usageStr) text += `\n\n${theme.fg("dim", `Total: ${usageStr}`)}`;
				text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
				return new Text(text, 0, 0);
			}

			if (details.mode === "parallel") {
				const running = details.results.filter((r) => r.exitCode === -1).length;
				const successCount = details.results.filter((r) => r.exitCode === 0).length;
				const failCount = details.results.filter((r) => r.exitCode > 0).length;
				const isRunning = running > 0;
				const icon = isRunning
					? theme.fg("warning", "⏳")
					: failCount > 0
						? theme.fg("warning", "◐")
						: theme.fg("success", "✓");
				const status = isRunning
					? `${successCount + failCount}/${details.results.length} done, ${running} running`
					: `${successCount}/${details.results.length} tasks`;

				if (expanded) {
					// Ctrl+O opens the detail container while the batch runs too
					// (#2834): running children show the live activity tail, done
					// children keep the completed-result rendering.
					const container = new Container();
					container.addChild(
						new Text(
							`${icon} ${theme.fg("toolTitle", theme.bold("parallel "))}${theme.fg("accent", status)}`,
							0,
							0,
						),
					);

					for (const r of details.results) {
						const rIcon =
							r.exitCode === -1
								? theme.fg("warning", "⏳")
								: r.exitCode === 0
									? theme.fg("success", "✓")
									: theme.fg("error", "✗");
						const displayItems = getDisplayItems(r.messages);
						const finalOutput = getFinalOutput(r.messages);

						container.addChild(new Spacer(1));
						container.addChild(
							new Text(`${theme.fg("muted", "─── ") + theme.fg("accent", formatAgentLabel(r.agent, r.trackingName))} ${rIcon}`, 0, 0),
						);
						container.addChild(new Text(theme.fg("muted", "Task: ") + theme.fg("dim", r.task), 0, 0));
						// Per-child identity in every state, running included (#2396)
						const identity = formatWorkerIdentity(
							r,
							r.exitCode === -1 ? "running" : r.exitCode === 0 ? "completed" : "failed",
						);
						if (identity) container.addChild(new Text(theme.fg("dim", identity), 0, 0));

						if (r.exitCode === -1) {
							// Live child: the running view's recent-item tail, at
							// expanded fidelity, inside the detail container (#2834).
							if (displayItems.length === 0) {
								container.addChild(new Text(theme.fg("muted", "(running...)"), 0, 0));
							} else {
								container.addChild(new Text(renderDisplayItems(displayItems, 5), 0, 0));
							}
						} else {
							// Terminal child keeps its identity attribution (#2396)
							// and completed-result rendering.
							// Show tool calls
							for (const item of displayItems) {
								if (item.type === "toolCall") {
									container.addChild(
										new Text(
											theme.fg("muted", "→ ") + formatToolCall(item.name, item.args, theme.fg.bind(theme)),
											0,
											0,
										),
									);
								}
							}

							// Show final output as markdown
							if (finalOutput) {
								container.addChild(new Spacer(1));
								container.addChild(new Markdown(finalOutput.trim(), 0, 0, mdTheme));
							}
						}

						const taskUsage = formatUsageStats(r.usage, r.model);
						if (taskUsage) container.addChild(new Text(theme.fg("dim", taskUsage), 0, 0));
					}

					// Aggregate subtotal: while the batch runs, keep the latest
					// known subtotal with the pending-usage suffix (#2821).
					const totalUsage = aggregateUsage(details.results);
					const usageStr = formatUsageStats(totalUsage);
					if (isRunning) {
						const pendingUsage = details.results.filter((r) => !r.usage || r.usage.turns === 0).length;
						const subtotalParts = [
							usageStr,
							pendingUsage > 0 ? `${pendingUsage} pending usage` : undefined,
						].filter(Boolean);
						if (subtotalParts.length > 0) {
							container.addChild(new Spacer(1));
							container.addChild(new Text(theme.fg("dim", `Total: ${subtotalParts.join(" · ")}`), 0, 0));
						}
					} else if (usageStr) {
						container.addChild(new Spacer(1));
						container.addChild(new Text(theme.fg("dim", `Total: ${usageStr}`), 0, 0));
					}
					return container;
				}

				// Collapsed overview: compact batch summary in every state
				// (running included — Ctrl+O opens the live detail above)
				let text = `${icon} ${theme.fg("toolTitle", theme.bold("parallel "))}${theme.fg("accent", status)}`;
				for (const r of details.results) {
					const rIcon =
						r.exitCode === -1
							? theme.fg("warning", "⏳")
							: r.exitCode === 0
								? theme.fg("success", "✓")
								: theme.fg("error", "✗");
					const displayItems = getDisplayItems(r.messages);
					text += `\n\n${theme.fg("muted", "─── ")}${theme.fg("accent", formatAgentLabel(r.agent, r.trackingName))} ${rIcon}`;
					// Per-child identity + live cost: model · thinking · elapsed · $X
					// (#2396, #2822). The cost token rides the same per-child usage
					// the #2826 accumulator reconciles; children without a first
					// provider report stay blank here (the batch subtotal counts
					// them as pending usage).
					const identity = formatWorkerIdentity(
						r,
						r.exitCode === -1 ? "running" : r.exitCode === 0 ? "completed" : "failed",
					);
					const meta = [identity, formatChildCost(r.usage)].filter(Boolean).join(" · ");
					if (meta) text += `\n${theme.fg("dim", meta)}`;
					if (displayItems.length === 0)
						text += `\n${theme.fg("muted", r.exitCode === -1 ? "(running...)" : "(no output)")}`;
					else text += `\n${renderDisplayItems(displayItems, 5)}`;
				}
				// Latest known aggregate subtotal, shown while the batch runs too
				// (#2821). Children without a first provider report count as
				// pending usage instead of silently reading as zero.
				const totalUsage = aggregateUsage(details.results);
				const usageStr = formatUsageStats(totalUsage);
				const pendingUsage = details.results.filter((r) => !r.usage || r.usage.turns === 0).length;
				if (isRunning) {
					const subtotalParts = [
						usageStr,
						pendingUsage > 0 ? `${pendingUsage} pending usage` : undefined,
					].filter(Boolean);
					if (subtotalParts.length > 0) text += `\n\n${theme.fg("dim", `Total: ${subtotalParts.join(" · ")}`)}`;
				} else if (usageStr) {
					text += `\n\n${theme.fg("dim", `Total: ${usageStr}`)}`;
				}
				if (!expanded) text += `\n${theme.fg("muted", "(Ctrl+O to expand)")}`;
				return new Text(text, 0, 0);
			}

			const text = result.content[0];
			return new Text(text?.type === "text" ? text.text : "(no output)", 0, 0);
		},
	});
}
