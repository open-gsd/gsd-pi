/**
 * Private explicit ChatGPT subscription preview route. The release gate is
 * hard-disabled; settings, environment variables and project files cannot
 * activate it. Test callers may inject an explicit private preview config and
 * IO; the production CLI never enables it until acceptance gates are met.
 */
import type { ChatGPTAgentSession } from "@gsd/agent-core/siwc-agent-session.js";

export const SIWC_PREVIEW_COMMAND = "siwc-preview";
export interface PrivateSiwcPreviewConfig {
	/** Build-owned, never inferred from environment/user/project preferences. */
	enabled: boolean;
	localInteractiveDesktop: boolean;
}
export interface PreviewIO {
	question(title: string, signal: AbortSignal): Promise<string | undefined>;
	write(message: string): void;
}
export interface PrivateSiwcPreviewDependencies {
	io: PreviewIO;
	selectSession(signal: AbortSignal): Promise<ChatGPTAgentSession | undefined>;
	signal: AbortSignal;
}

const LIMIT_BYTES = 64 * 1024;
const HELP = "Private ChatGPT subscription preview: one in-memory session. /help or /exit. Resume, persistence, compaction, generic model switching, project extensions and automatic tools are not supported.";

/** Sanitize display only. Preserve line/tab layout, never terminal sequences or bidi controls.
 * Load the existing TUI helpers only after the release gate, not on disabled invocation. */
async function previewWriter(write: (text: string) => void): Promise<(text: string) => void> {
	const { stripTerminalSequences, replaceControlCharacters } = await import("@gsd/pi-tui");
	return (text) => write(stripTerminalSequences(text).replace(/\p{Bidi_Control}/gu, "")
		.split("\n").map((line) => line.split("\t").map(replaceControlCharacters).join("\t")).join("\n"));
}

export function isPrivateSiwcInvocation(args: readonly string[]): boolean {
	return args[0] === SIWC_PREVIEW_COMMAND;
}

/** Lightweight pre-bootstrap route recognition. Match only the first positional
 * token, not words within a prompt or values of known CLI options. Keep option
 * arity aligned with parseCliArgs; malformed prefixed preview invocations are
 * reserved too, but are never eligible for a real preview session. */
const REQUIRED_OPTION_VALUES = new Map<string, number>([
	["--mode", 1], ["--session", 1], ["--session-dir", 1], ["--resume-exact", 2],
	["--host", 1], ["--port", 1], ["--allowed-origins", 1], ["--model", 1],
	["--thinking", 1], ["--extension", 1], ["--append-system-prompt", 1], ["--tools", 1],
]);
const OPTIONAL_OPTION_VALUES = new Set(["--worktree", "-w", "--web", "--list-models"]);
export function reservedPrivateSiwcArgs(args: readonly string[]): readonly string[] | undefined {
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (arg === SIWC_PREVIEW_COMMAND) return index === 0 ? args : [SIWC_PREVIEW_COMMAND, ...args];
		if (!arg.startsWith("-")) return undefined;
		const required = REQUIRED_OPTION_VALUES.get(arg);
		if (required !== undefined) index += required;
		else if (OPTIONAL_OPTION_VALUES.has(arg) && index + 1 < args.length && !args[index + 1].startsWith("-")) index++;
	}
	return undefined;
}

/** Never route a recognized preview invocation into normal GSD on any outcome. */
export async function runPrivateSiwcPreview(
	args: readonly string[],
	config: PrivateSiwcPreviewConfig,
	dependencies: PrivateSiwcPreviewDependencies,
): Promise<number | undefined> {
	if (!isPrivateSiwcInvocation(args)) return undefined;
	const { io, signal } = dependencies;
	if (!config.enabled) {
		io.write("ChatGPT subscription preview is disabled. Normal GSD routing will not be used.\n");
		return 2;
	}
	if (!config.localInteractiveDesktop || args.length !== 1) {
		io.write("ChatGPT subscription preview requires an explicit local interactive session; flags, prompts, resume and headless modes are not supported.\n");
		return 2;
	}
	let write = io.write;
	let session: ChatGPTAgentSession | undefined;
	const lifetime = new AbortController();
	const combined = AbortSignal.any([signal, lifetime.signal]);
	const onAbort = () => session?.abort();
	combined.addEventListener("abort", onAbort, { once: true });
	try {
		combined.throwIfAborted();
		write = await previewWriter(io.write);
		combined.throwIfAborted();
		write(HELP + "\n");
		session = await dependencies.selectSession(combined);
		combined.throwIfAborted();
		if (!session) return 0;
		write(`Selected ChatGPT subscription model: ${session.modelSlug}\n`);
		for (;;) {
			combined.throwIfAborted();
			const text = await io.question("ChatGPT preview> ", combined);
			combined.throwIfAborted();
			if (text === undefined || text.trim() === "/exit") return 0;
			const prompt = text.trim();
			if (!prompt) continue;
			if (prompt === "/help") { write(HELP + "\n"); continue; }
			if (prompt.startsWith("/")) {
				write("This command is not supported in the private ChatGPT preview. No request was sent.\n");
				continue;
			}
			// There is no generic compaction or persistent session restore here.
			// Bound history before dispatch; fail closed rather than switch mode.
			const before = session.snapshot();
			if (Buffer.byteLength(JSON.stringify(before.messages), "utf8") + Buffer.byteLength(prompt, "utf8") > LIMIT_BYTES) {
				write("Preview context limit reached. Exit and explicitly select a new session; no compaction or alternate provider was used.\n");
				return 2;
			}
			await session.prompt(prompt);
			combined.throwIfAborted();
			const result = session.snapshot();
			const last = result.messages.at(-1);
			if (result.errorMessage || !last || last.role !== "assistant" ||
				last.stopReason !== "stop") {
				write("ChatGPT subscription turn did not complete successfully. Preview closed without fallback.\n");
				// Provider error strings can include sensitive text. Render only the independently
				// validated, structured SIWC diagnostic attached to the terminal assistant message.
				if (last?.role === "assistant" && "siwcDiagnostic" in last) {
					const { formatChatGPTDiagnostic } = await import("@gsd/pi-coding-agent/core/siwc-accounts.js");
					const detail = formatChatGPTDiagnostic(last.siwcDiagnostic);
					if (detail) write(detail + "\n");
				}
				return 1;
			}
			// Display final text only; do not dump model state, tokens, arbitrary
			// error bodies, tool arguments or a generic session transcript.
			for (const content of last.content) if (content.type === "text") write(content.text + "\n");
		}
	} catch {
		write(combined.aborted ? "ChatGPT preview cancelled.\n" : "ChatGPT preview failed. No alternate provider was used.\n");
		return combined.aborted ? 130 : 1;
	} finally {
		combined.removeEventListener("abort", onAbort);
		lifetime.abort();
		session?.close();
	}
}

/** Build-owned release gate. No environment variable or preference can enable it. */
const PRIVATE_SIWC_RELEASE_ENABLED = false;
export function isPrivateSiwcReleaseEnabled(): boolean { return PRIVATE_SIWC_RELEASE_ENABLED; }

/**
 * Actual CLI adapter. Imports account/session runtime and creates readline
 * only after build-owned acceptance is enabled. In the current private build,
 * the reserved command exits before generic parsing with no auth/model access.
 */
export async function runPrivateSiwcCli(args: readonly string[]): Promise<number | undefined> {
	if (!isPrivateSiwcInvocation(args)) return undefined;
	const local = process.platform === "darwin" && Boolean(process.stdin.isTTY && process.stdout.isTTY) &&
		!process.env.SSH_CONNECTION && !process.env.SSH_TTY;
	if (!PRIVATE_SIWC_RELEASE_ENABLED || !local || args.length !== 1) {
		return runPrivateSiwcPreview(args, { enabled: PRIVATE_SIWC_RELEASE_ENABLED, localInteractiveDesktop: local }, {
			signal: new AbortController().signal,
			io: {
				question: async () => { throw new Error("Disabled preview"); },
				write: (message) => { process.stderr.write(message); },
			},
			selectSession: async () => { throw new Error("Disabled preview"); },
		});
	}
	// The production launcher remains unavailable until desktop ownership,
	// native handoff and service acceptance are verified. No auth menu.
	const [{ createInterface }, { ChatGPTAccounts }, { selectExplicitChatGPTSession }] = await Promise.all([
		import("node:readline/promises"),
		import("@gsd/pi-coding-agent/core/siwc-accounts.js"),
		import("@gsd/agent-modes/modes/interactive/siwc-session-selector.js"),
	]);
	const write = await previewWriter((value) => { process.stdout.write(value); });
	const controller = new AbortController();
	const readline = createInterface({ input: process.stdin, output: process.stdout });
	const cancel = () => controller.abort();
	readline.on("SIGINT", cancel);
	process.once("SIGTERM", cancel);

	const question = async (title: string, signal: AbortSignal) => {
		try { return await readline.question(title, { signal }); }
		catch { return undefined; }
	};
	try {
		const accounts = new ChatGPTAccounts();
		return await runPrivateSiwcPreview(args, { enabled: PRIVATE_SIWC_RELEASE_ENABLED, localInteractiveDesktop: local }, {
			signal: controller.signal, io: { question, write },
			selectSession: (signal) => selectExplicitChatGPTSession({
				accounts, signal, isLocalInteractiveDesktop: local, maxContextBytes: LIMIT_BYTES,
				ui: {
					async select(title, choices) {
						write(title + "\n");
						for (let i = 0; i < choices.length; i++) write(`  ${i + 1}. ${choices[i]}\n`);
						const input = await question("Choose a number (blank cancels): ", signal);
						if (!input?.trim() || !/^[0-9]+$/.test(input.trim())) return undefined;
						return choices[Number(input.trim()) - 1];
					},
					async confirm(title, message) {
						write(title + "\n" + message + "\n");
						return (await question("Continue? [y/N] ", signal))?.trim().toLowerCase() === "y";
					},
					notify(message) { write(message + "\n"); },
				},
			}),
		});
	} finally {
		controller.abort();
		process.removeListener("SIGTERM", cancel);
		readline.close();
	}
}
