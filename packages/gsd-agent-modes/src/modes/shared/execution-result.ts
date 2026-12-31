import type { AgentSessionEvent } from "@gsd/agent-core";
import { FOLDER_NOT_TRUSTED, REFUSED_CALL_STOP } from "@opengsd/contracts";

/** Print and RPC share terminal status. A cancelled retry has no further agent_end. */
export function executionResult(event: AgentSessionEvent, afterCut: boolean) {
	if (afterCut && event.type === "auto_retry_end" && !event.success) {
		return { status: "error" as const, reason: event.finalError ?? "Retry cancelled" };
	}
	if (event.type !== "agent_end" || (afterCut && event.willRetry)) return;
	const last = event.messages.findLast(m => m.role === "assistant");
	const refusedFolder = last?.stopReason === "error" && last.errorMessage?.includes(FOLDER_NOT_TRUSTED);
	if (last && (refusedFolder || REFUSED_CALL_STOP in last || (afterCut && (last.stopReason === "error" || last.stopReason === "aborted")))) {
		return { status: "error" as const, reason: last.errorMessage || `Request ${last.stopReason}` };
	}
	return { status: "completed" as const };
}
