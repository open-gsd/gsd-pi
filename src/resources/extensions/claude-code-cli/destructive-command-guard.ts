// Claude Code executes shell tools before GSD receives their results.
// Run the native destructive-command gate while the SDK can still deny them.
import type { HookCallbackMatcher } from "@anthropic-ai/claude-agent-sdk";
import { gateDestructiveCommand } from "../gsd/safety/destructive-confirmation.js";

export function destructiveCommandGuard(basePath: string, questionTool: string | null): HookCallbackMatcher {
	return {
		matcher: "Bash|PowerShell|Monitor",
		hooks: [async (input) => {
			let reason: string | null;
			try {
				if (input.hook_event_name !== "PreToolUse") return {};
				const command = (input.tool_input as { command?: unknown } | null)?.command;
				if (typeof command !== "string") return {};
				reason = gateDestructiveCommand(command, basePath, questionTool);
				if (!reason) return {};
			} catch {
				reason = "Destructive command guard failed. Command denied.";
			}
			return {
				hookSpecificOutput: {
					hookEventName: "PreToolUse",
					permissionDecision: "deny",
					permissionDecisionReason: reason,
				},
			};
		}],
	};
}
