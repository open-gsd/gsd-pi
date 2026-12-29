import type { Agent, AgentMessage } from "@gsd/pi-agent-core";
import { isContextOverflow, type AssistantMessage } from "@gsd/pi-ai";
import { calculateContextTokens } from "../compaction/index.js";

const continuation = "length-continuation";
const halt = "[length-halt] Output limit reached. The answer is incomplete. Ask for a shorter response.";

export function isCutText(message: AgentMessage): boolean {
	return message.role === "assistant" && message.stopReason === "length" &&
		!message.content.some(p => p.type === "toolCall") && message.content.some(p => p.type === "text" && p.text.trim());
}

/** One budget per prompt, including tool turns and provider retries. */
export class LengthContinuation {
	cuts = 0;
	compacted = false;

	constructor(private readonly agent: Agent) {}

	// Keep a provider overflow's usage and report the halt on its existing error event.
	normalizeError(message: AssistantMessage): void {
		if (this.cuts && message.stopReason === "error" && isContextOverflow(message, this.agent.state.model.contextWindow)) {
			message.errorMessage = halt;
		}
	}

	reset(): void {
		this.cuts = 0;
		this.compacted = false;
	}

	/** Give turn_end listeners the first chance to stop or supply the next input. */
	afterTurn(message: AssistantMessage): void {
		const cut = isCutText(message);
		if (cut) this.cuts++;
		if (!this.cuts || message.stopReason === "error" || message.stopReason === "aborted") return;
		if (message.stopReason === "stop" && message.content.some(p => p.type === "text" && p.text.trim())) return;
		if (this.agent.peekQueuedMessages().some(m => m.role === "user")) return;
		const limit = this.agent.state.model.contextWindow;
		const full = limit > 0 && calculateContextTokens(message.usage) + message.usage.output >= limit;
		if (full || isContextOverflow(message, limit) || (cut && (this.compacted || this.cuts > 3))) throw new Error(halt);
		if (!cut || this.agent.hasQueuedMessages()) return;
		if (this.agent.signal?.aborted) throw new Error("Request aborted");
		this.agent.followUp({
			role: "custom", customType: continuation, display: false, timestamp: Date.now(),
			content: "Continue the previous answer exactly where it stopped. Do not repeat earlier text.",
		});
	}
}

/** Collect the current answer before compaction can remove its earlier messages. */
export class FinalAnswer {
	private prefix = "";
	parts: string[] = [];

	add(message: AgentMessage): void {
		if (message.role === "toolResult" || message.role === "system" || (message.role === "custom" && message.customType === continuation)) return;
		this.parts = [];
		if (message.role === "assistant" && (message.stopReason === "error" || message.stopReason === "aborted")) return;
		if (message.role !== "assistant" || message.content.some(p => p.type === "toolCall" && !p.externalResult)) {
			this.prefix = "";
			return;
		}
		this.parts = message.content.filter(p => p.type === "text").map(p => p.text);
		if (this.prefix) this.parts[0] = this.prefix + (this.parts[0] ?? "");
		this.prefix = isCutText(message) ? this.parts.join("\n") : "";
	}
}
