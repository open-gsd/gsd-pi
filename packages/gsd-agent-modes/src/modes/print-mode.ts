/**
 * Print mode (single-shot): Send prompts, output result, exit.
 *
 * Used for:
 * - `pi -p "prompt"` - text output
 * - `pi --mode json "prompt"` - JSON event stream
 */

import { executionResult } from "./shared/execution-result.js";
import type { ImageContent } from "@gsd/pi-ai";
import { type AgentSession, FinalAnswer } from "@gsd/agent-core";
import { createDefaultCommandContextActions } from "./shared/command-context-actions.js";

/**
 * Options for print mode.
 */
export interface PrintModeOptions {
	/** Output mode: "text" for final response only, "json" for all events */
	mode: "text" | "json";
	/** Explicit allowlist to check once session_start has registered extension tools. */
	tools?: string[];
	/** Array of additional prompts to send after initialMessage */
	messages?: string[];
	/** First message to send (may contain @file content) */
	initialMessage?: string;
	/** Images to attach to the initial message */
	initialImages?: ImageContent[];
}

function formatToolNames(names: string[]): string {
	const valid = names.filter((name) => /^[A-Za-z0-9_.:-]{1,64}$/.test(name));
	const invalid = names.length - valid.length;
	const parts = valid.slice(0, 10);
	if (invalid) parts.push(invalid === 1 ? "1 name that is not valid" : `${invalid} names that are not valid`);
	if (valid.length > 10) parts.push(`and ${valid.length - 10} more`);
	return parts.join(", ");
}

/**
 * Run in print (single-shot) mode.
 * Sends prompts to the agent and outputs the result.
 */
export async function runPrintMode(session: AgentSession, options: PrintModeOptions): Promise<void> {
	const { mode, messages = [], initialMessage, initialImages } = options;
	if (mode === "json") {
		const header = session.sessionManager.getHeader();
		if (header) {
			console.log(JSON.stringify(header));
		}
	}
	// Set up extensions for print mode (no UI)
	await session.bindExtensions({
		localInteractiveDesktop: false,
		commandContextActions: createDefaultCommandContextActions(session),
		onError: (err) => {
			console.error(`Extension error (${err.extensionPath}): ${err.error}`);
		},
	});

	let toolWarning: string | undefined;
	if (options.tools?.length) {
		const requested = [...new Set(options.tools)];
		const registered = new Set(session.getAllTools().map((tool) => tool.name));
		const missing = requested.filter((name) => !registered.has(name));
		if (missing.length) console.error(`Warning: --tools requested unregistered tools: ${formatToolNames(missing)}`);
		if (process.env.GSD_SUBAGENT_CHILD === "1" && !session.getActiveToolNames().length) {
			toolWarning = `Warning: No GSD tools available from the requested list (${formatToolNames(requested)}).`;
		}
	}

	let exitCode = 0;
	const answer = mode === "text" ? new FinalAnswer() : undefined;
	// Always subscribe to enable session persistence via _handleAgentEvent
	const unsubscribe = session.subscribe((event) => {
		if (event.type === "message_end") answer?.add(event.message);
		const result = executionResult(event, session.hasCutAnswer);
		if (result?.status === "error") {
			if (answer && session.hasCutAnswer && !exitCode) console.error(result.reason);
			exitCode = 1;
		}
		// In JSON mode, output all events
		if (mode === "json") {
			console.log(JSON.stringify(toolWarning && event.type === "message_end" ? { ...event, toolWarning } : event));
		}
	});

	try {
		// Send initial message with attachments
		if (initialMessage) {
			await session.prompt(initialMessage, { images: initialImages });
		}

		// Send remaining messages
		for (const message of messages) {
			if (exitCode && session.hasCutAnswer) break;
			await session.prompt(message);
		}

		if (answer && !session.hasCutAnswer) {
			const { messages } = session.state;
			const last = messages.findLast(m => m.role !== "toolResult");
			if (last?.role === "assistant") {
				if (last.stopReason === "error" || last.stopReason === "aborted") {
					console.error(last.errorMessage || `Request ${last.stopReason}`);
					exitCode = 1;
				} else if (last === messages.at(-1) || last.content.every(p => p.type !== "toolCall" || p.externalResult)) {
					for (const part of last.content) if (part.type === "text") console.log(part.text);
				}
			}
		} else if (answer && !exitCode) {
			for (const part of answer.parts) console.log(part);
		}

		// Ensure stdout is fully flushed before returning
		// This prevents race conditions where the process exits before all output is written
		await new Promise<void>((resolve, reject) => {
			process.stdout.write("", (err) => {
				if (err) reject(err);
				else resolve();
			});
		});
	} finally {
		unsubscribe();
	}

	if (exitCode !== 0) {
		process.exit(exitCode);
	}
}
