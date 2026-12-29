import type { Agent, AgentMessage } from "@gsd/pi-agent-core";
import { isContextOverflow, type AssistantMessage } from "@gsd/pi-ai";
import { calculateContextTokens } from "../compaction/index.js";

const continuation = "length-continuation";
const halt = "[length-halt] Output limit reached. The answer is incomplete. Ask for a shorter response.";

/** One budget per prompt, including tool turns and provider retries. */
export class LengthContinuation {
	cuts = 0;
	private pending = false;
	compacted = false;

	constructor(private readonly agent: Agent) {
		const finish = agent.finishTurn;
		agent.finishTurn = async (turn, signal) => {
			const decision = await finish?.(turn, signal);
			const { message } = turn;
			// Throw before agent_end so Pi delivers one ordinary, zero-cost terminal error.
			if (message.stopReason === "length") this.cuts++;
			if (!this.cuts || message.stopReason === "error" || message.stopReason === "aborted") return decision || undefined;
			const limit = agent.state.model.contextWindow;
			const full = limit > 0 && calculateContextTokens(message.usage) + message.usage.output >= limit;
			if (full || isContextOverflow(message, limit)) throw new Error(halt);
			if (message.stopReason === "length") {
				const hasText = message.content.some(part => part.type === "text" && part.text.trim());
				if (this.compacted || this.cuts > 3 || turn.toolResults.length || !hasText || decision?.action === "end") {
					throw new Error(halt);
				}
				this.pending = true;
			}
			return decision || undefined;
		};
	}

	// Keep a provider overflow's usage and report the halt on its existing error event.
	normalizeError(message: AssistantMessage): void {
		if (this.cuts && message.stopReason === "error" && isContextOverflow(message, this.agent.state.model.contextWindow)) {
			message.errorMessage = halt;
		}
	}

	reset(): void {
		this.cuts = 0;
		this.compacted = this.pending = false;
	}

	/** Give turn_end listeners the first chance to stop or supply the next input. */
	afterTurn(): void {
		if (!this.pending) return;
		this.pending = false;
		if (this.agent.signal?.aborted) throw new Error("Request aborted");
		if (this.agent.hasQueuedMessages()) return;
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
	error?: string;

	add(message: AgentMessage): void {
		if (message.role === "toolResult" || message.role === "system") return;
		if (message.role === "custom" && message.customType === continuation) return;
		this.error = undefined;
		this.parts = message.role === "assistant" ? message.content.filter(p => p.type === "text").map(p => p.text) : [];
		if (message.role === "assistant" && (message.stopReason === "error" || message.stopReason === "aborted")) {
			this.error = message.errorMessage || `Request ${message.stopReason}`;
			return;
		}
		if (message.role !== "assistant" || message.content.some(p => p.type === "toolCall" && !p.externalResult)) {
			this.parts = [];
			this.prefix = "";
			return;
		}
		if (this.prefix) this.parts[0] = this.prefix + (this.parts[0] ?? "");
		this.prefix = message.stopReason === "length" ? this.parts.join("\n") : "";
	}
}
