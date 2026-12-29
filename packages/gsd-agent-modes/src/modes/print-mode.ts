/**
 * Print mode (single-shot): Send prompts, output result, exit.
 *
 * Used for:
 * - `pi -p "prompt"` - text output
 * - `pi --mode json "prompt"` - JSON event stream
 */

import { REFUSED_CALL_STOP } from "@opengsd/contracts";
import type { AssistantMessage, ImageContent } from "@gsd/pi-ai";
import type { AgentSession } from "@gsd/agent-core";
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

	if (options.tools?.length) {
		const registered = new Set(session.getAllTools().map((tool) => tool.name));
		for (const name of new Set(options.tools)) {
			if (!registered.has(name)) console.error(`Warning: --tools requested unregistered tool "${name}"`);
		}
	}

	const toolWarning = process.env.GSD_SUBAGENT_CHILD === "1" && options.tools?.length && !session.getActiveToolNames().length
		? `Warning: No GSD tools available from the requested list (${options.tools.join(", ")}).`
		: undefined;
	let exitCode = 0;
	// Always subscribe to enable session persistence via _handleAgentEvent
	const unsubscribe = session.subscribe((event) => {
		if (event.type === "message_end" && REFUSED_CALL_STOP in event.message) {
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
			await session.prompt(message);
		}

		// In text mode, output final response
		if (mode === "text") {
			const state = session.state;
			// Tool results can follow the answer when the provider ran the tools itself.
			const lastMessage = state.messages.findLast((message) => message.role !== "toolResult");

			if (lastMessage?.role === "assistant") {
				const assistantMsg = lastMessage as AssistantMessage;

				// Check for error/aborted
				if (assistantMsg.stopReason === "error" || assistantMsg.stopReason === "aborted") {
					console.error(assistantMsg.errorMessage || `Request ${assistantMsg.stopReason}`);
					exitCode = 1;
				} else if (
					assistantMsg === state.messages.at(-1) ||
					// Text before a local tool call is progress, not the answer.
					assistantMsg.content.every((content) => content.type !== "toolCall" || content.externalResult)
				) {
					// Output text content
					for (const content of assistantMsg.content) {
						if (content.type === "text") {
							console.log(content.text);
						}
					}
				}
			}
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
