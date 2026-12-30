// gsd-pi - Claude Code stream adapter regression tests
import { describe, beforeEach, afterEach, mock, test } from "node:test";
import { clearGuidedUnitContext, setGuidedUnitContext } from "../../gsd/guided-unit-context.ts";
import { stableNodeExecPath } from "../../shared/stable-node-exec-path.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import {
	streamViaClaudeCode,
	makeStreamExhaustedErrorMessage,
	isClaudeCodeAbortErrorMessage,
	resolveClaudeCodeAbortedMessageText,
	getResultErrorMessage,
	makeAbortedMessage,
	mergePendingToolCalls,
	buildFinalAssistantContent,
	handleClaudeCodePartialStreamEvent,
	resolveClaudePermissionMode,
	buildPromptFromContext,
	buildSdkQueryPrompt,
	buildSdkOptions,
	CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS_ENV,
	resolveClaudeCodeCwd,
	createClaudeCodeCanUseToolHandler,
	buildBashPermissionPattern,
	buildBashPermissionPatternOptions,
	bashCommandMatchesSavedRules,
	createClaudeCodeElicitationHandler,
	extractImageBlocksFromContext,
	extractToolResultsFromSdkUserMessage,
	serverToolUseToToolCallLike,
	parseAskUserQuestionsElicitation,
	parseTextInputElicitation,
	lookUpClaudePaths,
	parseClaudeLookupOutput,
	resolveBundledClaudeCliPath,
	normalizeClaudePathForSdk,
	isClaudeCodeSdkProcessArgv,
	findConcurrentClaudeCodeProcesses,
	buildConcurrentClaudeCodeProcessWarning,
	roundResultToElicitationContent,
	autoInitClaudeCodeWorkflowMcp,
	inferGsdPhaseFromContext,
	resolveGsdPhaseForSdk,
	resolveClaudeCodeToolSurfaceReadinessError,
	resolveClaudeCodeToolSurfaceReadinessRetryDelayMs,
	shouldRetryClaudeCodeToolSurfaceReadiness,
	buildWorkflowMcpReadinessProgressMessage,
	pushWorkflowMcpReadinessProgressEvent,
	resolveWorkflowMcpPreflightServerConfig,
	CLAUDE_CODE_INTERVIEW_FORM_TIMEOUT_MS,
} from "../stream-adapter.ts";
import { CLAUDE_CODE_MODELS } from "../models.ts";
import { PROJECTION_WRITE_GUARD_MATCHER } from "../projection-write-guard.ts";
import { setClaudeCodeProjectTrusted } from "../untrusted-project.ts";
import type { AssistantMessage, Context, Message } from "@gsd/pi-ai";
import type { SDKUserMessage } from "../sdk-types.ts";
import { _setAutoActiveForTest } from "../../gsd/auto.ts";
import { autoSession } from "../../gsd/auto-runtime-state.ts";
import { getInFlightToolCount, hasInteractiveToolInFlight, clearInFlightTools, isInteractiveElicitationInFlight } from "../../gsd/auto-tool-tracking.ts";
import { clearMcpConfigCache } from "../../mcp-client/manager.ts";
import { UNIT_TOOL_CONTRACTS, getRequiredWorkflowToolsForUnit } from "../../gsd/unit-tool-contracts.ts";
import { getActiveWorkers, resetWorkerRegistry } from "../../subagent/worker-registry.ts";

// These tests run in a trusted project. untrusted-project.test.ts covers the other case.
setClaudeCodeProjectTrusted(true);

// ---------------------------------------------------------------------------
// Env helpers — `GSD_WORKFLOW_MCP_*` save/restore
//
// The naive pattern `process.env.X = prev.X` breaks when `prev.X` is
// undefined: Node coerces the assignment to the literal string
// "undefined", which then pollutes subsequent tests that read the var
// and assume it's absent. Issue #4808 documents the resulting bleed.
//
// `setWorkflowMcpEnv` returns a `restore()` closure that either
// re-assigns the previous string value OR `delete`s the key when the
// original was absent. Call in a try/finally; restore in the finally.
// ---------------------------------------------------------------------------

const WORKFLOW_MCP_ENV_KEYS = [
	"GSD_WORKFLOW_MCP_COMMAND",
	"GSD_WORKFLOW_MCP_NAME",
	"GSD_WORKFLOW_MCP_ARGS",
	"GSD_WORKFLOW_MCP_ENV",
	"GSD_WORKFLOW_MCP_CWD",
	"GSD_WORKFLOW_MCP_STRUCTURED_QUESTIONS",
	"GSD_PROJECT_ROOT",
	"GSD_WORKFLOW_PROJECT_ROOT",
] as const;

type WorkflowMcpEnvKey = (typeof WORKFLOW_MCP_ENV_KEYS)[number];

function setWorkflowMcpEnv(
	values: Partial<Record<WorkflowMcpEnvKey, string>>,
): () => void {
	const prev: Partial<Record<WorkflowMcpEnvKey, string | undefined>> = {};
	for (const key of WORKFLOW_MCP_ENV_KEYS) {
		prev[key] = process.env[key];
		// Clear all managed keys so tests run in a clean env state.
		// Keys present in `values` are set to the desired test value below.
		delete process.env[key];
	}
	for (const [key, value] of Object.entries(values)) {
		process.env[key] = value;
	}
	return function restore() {
		for (const key of WORKFLOW_MCP_ENV_KEYS) {
			const previous = prev[key];
			if (previous === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = previous;
			}
		}
	};
}

// ---------------------------------------------------------------------------
// Shared MCP elicitation fixture — a representative ask_user_questions
// elicitation request. Used both by the external-tool-results interview
// lifecycle tests and by the MCP elicitation bridge tests, so it lives at
// module scope.
// ---------------------------------------------------------------------------

const askUserQuestionsRequest = {
	serverName: "gsd-workflow",
	message: "Please answer the following question(s).",
	mode: "form" as const,
	requestedSchema: {
		type: "object" as const,
		properties: {
			storage_scope: {
				type: "string",
				title: "Storage",
				description: "Does this app need to sync across devices?",
				oneOf: [
					{ const: "Local-only (Recommended)", title: "Local-only (Recommended)" },
					{ const: "Cloud-synced", title: "Cloud-synced" },
					{ const: "None of the above", title: "None of the above" },
				],
			},
			storage_scope__note: {
				type: "string",
				title: "Storage Note",
				description: "Optional note for None of the above.",
			},
			platform: {
				type: "array",
				title: "Platform",
				description: "Where should it run?",
				items: {
					anyOf: [
						{ const: "Web", title: "Web" },
						{ const: "Desktop", title: "Desktop" },
						{ const: "Mobile", title: "Mobile" },
					],
				},
			},
		},
	},
};

function makeSdkSuccessResult(result = "done") {
	return {
		type: "result",
		subtype: "success",
		uuid: "result-1",
		session_id: "session-1",
		duration_ms: 1,
		duration_api_ms: 1,
		is_error: false,
		num_turns: 1,
		result,
		stop_reason: "end_turn",
		total_cost_usd: 0,
		usage: {
			input_tokens: 0,
			output_tokens: 0,
			cache_read_input_tokens: 0,
			cache_creation_input_tokens: 0,
		},
	};
}

// ---------------------------------------------------------------------------
// Existing tests — exhausted stream fallback (#2575)
// ---------------------------------------------------------------------------

describe("stream-adapter — exhausted stream fallback (#2575)", () => {
	test("generator exhaustion becomes an error message instead of clean completion", () => {
		const message = makeStreamExhaustedErrorMessage("claude-sonnet-4-20250514", "partial answer");

		assert.equal(message.stopReason, "error");
		assert.equal(message.errorMessage, "stream_exhausted_without_result");
		assert.deepEqual(message.content, [{ type: "text", text: "partial answer" }]);
	});

	test("generator exhaustion without prior text still exposes a classifiable error", () => {
		const message = makeStreamExhaustedErrorMessage("claude-sonnet-4-20250514", "");

		assert.equal(message.stopReason, "error");
		assert.equal(message.errorMessage, "stream_exhausted_without_result");
		assert.match(String((message.content[0] as any)?.text ?? ""), /Claude Code error: stream_exhausted_without_result/);
	});
});

describe("stream-adapter — result error text (#3776)", () => {
	test("prefers SDK result text when an error arrives with subtype success", () => {
		const message = getResultErrorMessage({
			type: "result",
			subtype: "success",
			uuid: "uuid-1",
			session_id: "session-1",
			duration_ms: 1,
			duration_api_ms: 1,
			is_error: true,
			num_turns: 1,
			result: 'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}',
			stop_reason: null,
			total_cost_usd: 0,
			usage: {
				input_tokens: 0,
				output_tokens: 0,
				cache_read_input_tokens: 0,
				cache_creation_input_tokens: 0,
			},
		});

		assert.match(message, /API Error: 529/);
		assert.doesNotMatch(message, /^success$/i);
	});

	test("falls back to a stable classifier when success errors have no text", () => {
		const message = getResultErrorMessage({
			type: "result",
			subtype: "success",
			uuid: "uuid-2",
			session_id: "session-2",
			duration_ms: 1,
			duration_api_ms: 1,
			is_error: true,
			num_turns: 1,
			result: "   ",
			stop_reason: null,
			total_cost_usd: 0,
			usage: {
				input_tokens: 0,
				output_tokens: 0,
				cache_read_input_tokens: 0,
				cache_creation_input_tokens: 0,
			},
		});

		assert.equal(message, "claude_code_request_failed");
	});
});

describe("stream-adapter — Claude Code internal sub-turns (#337)", () => {
	test("repeated SDK message_start events keep one growing partial message", () => {
		let builder: Parameters<typeof handleClaudeCodePartialStreamEvent>[0] = null;
		const contentLengths: number[] = [];

		for (const event of [
			{ type: "message_start", message: { model: "claude-opus-4-8" } },
			{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
			{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "First internal turn." } },
			{ type: "content_block_stop", index: 0 },
			{ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } },
			{ type: "content_block_delta", index: 1, delta: { type: "text_delta", text: "Still same SDK message." } },
			{ type: "content_block_stop", index: 1 },
			{ type: "message_start", message: { model: "claude-opus-4-8" } },
			{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
			{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Second internal turn." } },
			{ type: "content_block_stop", index: 0 },
		]) {
			const result = handleClaudeCodePartialStreamEvent(builder, event as any, "claude-opus-4-8");
			builder = result.builder;
			// builder.message is the local AssistantMessage accumulator (not event.partial)
			if (builder && result.assistantEvent) {
				contentLengths.push(builder.message.content.length);
			}
		}

		assert.ok(builder);
		assert.deepEqual(
			builder.message.content.map((block: any) => block.text),
			["First internal turn.", "Still same SDK message.", "Second internal turn."],
		);
		assert.deepEqual(contentLengths, [1, 1, 1, 2, 2, 2, 3, 3, 3]);
	});
});

describe("stream-adapter — content-index continuity across SDK sub-messages (#2538)", () => {
	// Streams one GSD turn laid out as two SDK assistant sub-messages separated
	// by the synthetic user tool-result boundary: [text A, tool1] then
	// [text B, tool2]. tool2 lives in a sub-message whose builder restarts at
	// index 0, so both its stream events and its synthetic completion depend on
	// the shifted index.
	function* subMessageScenario(): Generator<any> {
		const streamEvent = (event: any, uuid: string) => ({
			type: "stream_event",
			event,
			parent_tool_use_id: null,
			uuid,
			session_id: "session-1",
		});
		// -- sub-message 1: text A + tool --
		yield streamEvent({ type: "message_start", message: { model: "claude-sonnet-4-6" } }, "p1");
		yield streamEvent({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, "p1");
		yield streamEvent({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Alpha analysis." } }, "p1");
		yield streamEvent({ type: "content_block_stop", index: 0 }, "p1");
		yield streamEvent({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "tool-1", name: "Bash", input: {} } }, "p1");
		yield streamEvent({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{\"command\":\"echo hi\"}" } }, "p1");
		yield streamEvent({ type: "content_block_stop", index: 1 }, "p1");
		// -- synthetic user boundary (resets the builder) --
		yield {
			type: "user",
			uuid: "user-1",
			session_id: "session-1",
			parent_tool_use_id: null,
			message: {
				role: "user",
				content: [{
					type: "tool_result",
					tool_use_id: "tool-1",
					content: "out-1",
					is_error: false,
				}],
			},
		};
		// -- sub-message 2: text B + tool2 (fresh builder, local indices restart) --
		yield streamEvent({ type: "message_start", message: { model: "claude-sonnet-4-6" } }, "p2");
		yield streamEvent({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, "p2");
		yield streamEvent({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Bravo summary." } }, "p2");
		yield streamEvent({ type: "content_block_stop", index: 0 }, "p2");
		yield streamEvent({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "tool-2", name: "Read", input: {} } }, "p2");
		yield streamEvent({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{\"file_path\":\"b.txt\"}" } }, "p2");
		yield streamEvent({ type: "content_block_stop", index: 1 }, "p2");
		yield {
			type: "user",
			uuid: "user-2",
			session_id: "session-1",
			parent_tool_use_id: null,
			message: {
				role: "user",
				content: [{
					type: "tool_result",
					tool_use_id: "tool-2",
					content: "out-2",
					is_error: false,
				}],
			},
		};
		// -- sub-message 3: text C --
		yield streamEvent({ type: "message_start", message: { model: "claude-sonnet-4-6" } }, "p3");
		yield streamEvent({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, "p3");
		yield streamEvent({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Charlie wrap-up." } }, "p3");
		yield streamEvent({ type: "content_block_stop", index: 0 }, "p3");
		yield makeSdkSuccessResult("done");
	}

	function makeTurnPartial(): AssistantMessage {
		return {
			role: "assistant",
			content: [],
			api: "anthropic-messages",
			provider: "claude-code",
			model: "claude-sonnet-4-6",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		};
	}

	test("streamed event indices grow monotonically across sub-message boundaries", async () => {
		const stream = streamViaClaudeCode(
			{ id: "claude-sonnet-4-6" } as any,
			{ messages: [{ role: "user", content: "Interleave." } as Message] },
			{
				_skipWorkflowMcpPreflightForTest: true,
				_sdkQueryForTest: subMessageScenario,
			} as any,
		);

		// Apply events the way pi-agent-core's agent loop applies them to its
		// single turn partial: every event is written at
		// `partial.content[event.contentIndex]` (provider-partial lookup and
		// streaming tool-JSON accumulation are omitted — neither affects index
		// routing).
		const partial = makeTurnPartial();
		const startIndices: string[] = [];
		for await (const event of stream) {
			switch (event.type) {
				case "text_start":
					partial.content[event.contentIndex] = { type: "text", text: "" };
					startIndices.push(`text@${event.contentIndex}`);
					break;
				case "text_delta":
					(partial.content[event.contentIndex] as any).text += event.delta;
					break;
				case "text_end":
					(partial.content[event.contentIndex] as any).text = event.content;
					break;
				case "toolcall_start":
					partial.content[event.contentIndex] = { type: "toolCall", id: "", name: "", arguments: {} };
					startIndices.push(`toolcall@${event.contentIndex}`);
					break;
				case "toolcall_end":
					partial.content[event.contentIndex] = { ...event.toolCall };
					break;
				case "done":
				case "error":
					break;
				default:
					break;
			}
		}

		// Pre-fix, each fresh builder restarted at 0: text B landed on index 0
		// overwriting text A, tool2 landed on index 1 overwriting tool1, and
		// text C overwrote text B.
		assert.deepEqual(startIndices, ["text@0", "toolcall@1", "text@2", "toolcall@3", "text@4"]);
		assert.deepEqual(
			partial.content.filter((block) => block.type === "text").map((block: any) => block.text),
			["Alpha analysis.", "Bravo summary.", "Charlie wrap-up."],
		);
	});

	test("synthetic toolcall_end lands on the tool's shifted slot in the turn partial", async () => {
		const stream = streamViaClaudeCode(
			{ id: "claude-sonnet-4-6" } as any,
			{ messages: [{ role: "user", content: "Interleave." } as Message] },
			{
				_skipWorkflowMcpPreflightForTest: true,
				_sdkQueryForTest: subMessageScenario,
			} as any,
		);

		const partial = makeTurnPartial();
		let finalMessage: AssistantMessage | undefined;
		const toolcallEndIndices: number[] = [];
		for await (const event of stream) {
			switch (event.type) {
				case "text_start":
					partial.content[event.contentIndex] = { type: "text", text: "" };
					break;
				case "text_delta":
					(partial.content[event.contentIndex] as any).text += event.delta;
					break;
				case "text_end":
					(partial.content[event.contentIndex] as any).text = event.content;
					break;
				case "toolcall_start":
					partial.content[event.contentIndex] = { type: "toolCall", id: "", name: "", arguments: {} };
					break;
				case "toolcall_end":
					partial.content[event.contentIndex] = { ...event.toolCall };
					toolcallEndIndices.push(event.contentIndex);
					break;
				case "done":
					finalMessage = event.message;
					break;
				default:
					break;
			}
		}

		// The real-time synthetic completions (pushed at each synthetic-user
		// boundary) must hit each tool's slot in the TURN partial — the shifted
		// indices, not the builder-local ones — and carry the attached external
		// results.
		const tool1Slot = partial.content[1] as any;
		assert.equal(tool1Slot?.type, "toolCall");
		assert.equal(tool1Slot?.id, "tool-1");
		assert.equal(tool1Slot?.externalResult?.content?.[0]?.text, "out-1");
		const tool2Slot = partial.content[3] as any;
		assert.equal(tool2Slot?.type, "toolCall");
		assert.equal(tool2Slot?.id, "tool-2");
		assert.equal(tool2Slot?.externalResult?.content?.[0]?.text, "out-2");
		// Streaming end + synthetic completion per tool, both at the shifted
		// turn-partial index (pre-fix both tool2 events landed on 1).
		assert.deepEqual(toolcallEndIndices, [1, 1, 3, 3]);

		// Final-message assembly is untouched by the index shift itself; the
		// final content is chronological (#2540): each block in stream order.
		assert.deepEqual(
			finalMessage?.content.map((block) => block.type === "toolCall" ? `tool:${block.id}` : (block as any).text),
			["Alpha analysis.", "tool:tool-1", "Bravo summary.", "tool:tool-2", "Charlie wrap-up."],
		);
	});
});

describe("stream-adapter — start partial carries the streamed blocks (#2539)", () => {
	// Same turn layout as the #2538 scenario: [text A, tool1] → synthetic-user
	// boundary → [text B, tool2] → boundary → [text C].
	function* startPartialScenario(): Generator<any> {
		const streamEvent = (event: any, uuid: string) => ({
			type: "stream_event",
			event,
			parent_tool_use_id: null,
			uuid,
			session_id: "session-1",
		});
		const boundary = (uuid: string, toolUseId: string, content: string) => ({
			type: "user",
			uuid,
			session_id: "session-1",
			parent_tool_use_id: null,
			message: {
				role: "user",
				content: [{ type: "tool_result", tool_use_id: toolUseId, content, is_error: false }],
			},
		});
		yield streamEvent({ type: "message_start", message: { model: "claude-sonnet-4-6" } }, "p1");
		yield streamEvent({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, "p1");
		yield streamEvent({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Alpha analysis." } }, "p1");
		yield streamEvent({ type: "content_block_stop", index: 0 }, "p1");
		yield streamEvent({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "tool-1", name: "Bash", input: {} } }, "p1");
		yield streamEvent({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{\"command\":\"echo hi\"}" } }, "p1");
		yield streamEvent({ type: "content_block_stop", index: 1 }, "p1");
		yield boundary("user-1", "tool-1", "out-1");
		yield streamEvent({ type: "message_start", message: { model: "claude-sonnet-4-6" } }, "p2");
		yield streamEvent({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, "p2");
		yield streamEvent({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Bravo summary." } }, "p2");
		yield streamEvent({ type: "content_block_stop", index: 0 }, "p2");
		yield streamEvent({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "tool-2", name: "Read", input: {} } }, "p2");
		yield streamEvent({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{\"file_path\":\"b.txt\"}" } }, "p2");
		yield streamEvent({ type: "content_block_stop", index: 1 }, "p2");
		yield boundary("user-2", "tool-2", "out-2");
		yield streamEvent({ type: "message_start", message: { model: "claude-sonnet-4-6" } }, "p3");
		yield streamEvent({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, "p3");
		yield streamEvent({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Charlie wrap-up." } }, "p3");
		yield streamEvent({ type: "content_block_stop", index: 0 }, "p3");
		yield makeSdkSuccessResult("done");
	}

	test("toolcall_start blocks built from the start partial carry real ids and names", async () => {
		const stream = streamViaClaudeCode(
			{ id: "claude-sonnet-4-6" } as any,
			{ messages: [{ role: "user", content: "Interleave." } as Message] },
			{
				_skipWorkflowMcpPreflightForTest: true,
				_sdkQueryForTest: startPartialScenario,
			} as any,
		);

		// Apply events exactly the way pi-agent-core's agent loop does: the
		// `start` event's partial is the provider's live message, and each
		// `toolcall_start` block is built from it at `event.contentIndex`.
		let providerPartial: AssistantMessage | null = null;
		let partial: AssistantMessage | null = null;
		let turnResult: AssistantMessage | null = null;
		const startedTools: Array<{ id: string; name: string }> = [];
		for await (const event of stream) {
			switch (event.type) {
				case "start":
					providerPartial = event.partial;
					partial = { ...event.partial, content: event.partial.content.map((block) => ({ ...block })) };
					break;
				case "text_start":
					if (partial) partial.content[event.contentIndex] = { type: "text", text: "" };
					break;
				case "text_delta":
					if (partial) {
						const block = partial.content[event.contentIndex];
						if (block?.type === "text") block.text += event.delta;
					}
					break;
				case "toolcall_start": {
					const streamedBlock = providerPartial?.content[event.contentIndex];
					const built = streamedBlock?.type === "toolCall"
						? { ...streamedBlock, arguments: {} }
						: { type: "toolCall" as const, id: "", name: "", arguments: {} };
					if (partial) partial.content[event.contentIndex] = built;
					startedTools.push({ id: built.id, name: built.name });
					break;
				}
				case "done":
					turnResult = event.message;
					break;
				case "error":
					assert.fail(`stream errored: ${JSON.stringify(event.error)}`);
					break;
				default:
					break;
			}
		}

		// The turn must complete cleanly — identity at toolcall_start is the
		// contract, not an error-path artifact.
		assert.ok(turnResult, "stream must end with a successful done event");
		// Pre-fix the start partial stayed empty, so both lookups missed and
		// every tool started as { id: "", name: "" } — rendered "unknown" and
		// colliding on the empty id in the TUI's pending-tool map.
		assert.deepEqual(startedTools, [
			{ id: "tool-1", name: "Bash" },
			{ id: "tool-2", name: "Read" },
		]);
	});

	test("start partial mirrors the full streamed layout across sub-message boundaries", async () => {
		const stream = streamViaClaudeCode(
			{ id: "claude-sonnet-4-6" } as any,
			{ messages: [{ role: "user", content: "Interleave." } as Message] },
			{
				_skipWorkflowMcpPreflightForTest: true,
				_sdkQueryForTest: startPartialScenario,
			} as any,
		);

		let providerPartial: AssistantMessage | null = null;
		let completed = false;
		for await (const event of stream) {
			if (event.type === "start") providerPartial = event.partial;
			if (event.type === "done") completed = true;
			if (event.type === "error") {
				assert.fail(`stream errored: ${JSON.stringify(event.error)}`);
			}
		}
		assert.ok(completed, "stream must end with a successful done event");

		// The provider partial is the live message: it must hold every streamed
		// block at its (shifted) turn index, in stream order.
		assert.deepEqual(
			providerPartial?.content.map((block) =>
				block.type === "text" ? block.text : block.type === "toolCall" ? `tool:${block.id}` : block.type
			),
			["Alpha analysis.", "tool:tool-1", "Bravo summary.", "tool:tool-2", "Charlie wrap-up."],
		);
		const tool2 = providerPartial?.content[3] as any;
		assert.deepEqual(tool2?.arguments, { file_path: "b.txt" });
	});
});

// ---------------------------------------------------------------------------
// Bug #2859 — stateless provider regression tests
// ---------------------------------------------------------------------------

describe("stream-adapter — final message preserves streamed block order (#2540)", () => {
	// Same turn layout as the #2538 scenario: [text A, tool1] → synthetic-user
	// boundary → [text B, tool2] → boundary → [text C].
	function* interleavedScenario(): Generator<any> {
		const streamEvent = (event: any, uuid: string) => ({
			type: "stream_event",
			event,
			parent_tool_use_id: null,
			uuid,
			session_id: "session-1",
		});
		const boundary = (uuid: string, toolUseId: string, content: string) => ({
			type: "user",
			uuid,
			session_id: "session-1",
			parent_tool_use_id: null,
			message: {
				role: "user",
				content: [{ type: "tool_result", tool_use_id: toolUseId, content, is_error: false }],
			},
		});
		yield streamEvent({ type: "message_start", message: { model: "claude-sonnet-4-6" } }, "p1");
		yield streamEvent({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, "p1");
		yield streamEvent({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Alpha analysis." } }, "p1");
		yield streamEvent({ type: "content_block_stop", index: 0 }, "p1");
		yield streamEvent({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "tool-1", name: "Bash", input: {} } }, "p1");
		yield streamEvent({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{\"command\":\"echo hi\"}" } }, "p1");
		yield streamEvent({ type: "content_block_stop", index: 1 }, "p1");
		yield boundary("user-1", "tool-1", "out-1");
		yield streamEvent({ type: "message_start", message: { model: "claude-sonnet-4-6" } }, "p2");
		yield streamEvent({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, "p2");
		yield streamEvent({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Bravo summary." } }, "p2");
		yield streamEvent({ type: "content_block_stop", index: 0 }, "p2");
		yield streamEvent({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "tool-2", name: "Read", input: {} } }, "p2");
		yield streamEvent({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{\"file_path\":\"b.txt\"}" } }, "p2");
		yield streamEvent({ type: "content_block_stop", index: 1 }, "p2");
		yield boundary("user-2", "tool-2", "out-2");
		yield streamEvent({ type: "message_start", message: { model: "claude-sonnet-4-6" } }, "p3");
		yield streamEvent({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, "p3");
		yield streamEvent({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Charlie wrap-up." } }, "p3");
		yield streamEvent({ type: "content_block_stop", index: 0 }, "p3");
		yield makeSdkSuccessResult("done");
	}

	function streamedOrder(finalMessage: AssistantMessage): string[] {
		return finalMessage.content.map((block) =>
			block.type === "toolCall" ? `tool:${(block as any).id}` : (block as any).text
		);
	}

	test("final message keeps the interleaved text/tool order the turn streamed in", async () => {
		const stream = streamViaClaudeCode(
			{ id: "claude-sonnet-4-6" } as any,
			{ messages: [{ role: "user", content: "Interleave." } as Message] },
			{
				_skipWorkflowMcpPreflightForTest: true,
				_sdkQueryForTest: interleavedScenario,
			} as any,
		);

		let finalMessage: AssistantMessage | undefined;
		for await (const event of stream) {
			if (event.type === "done") finalMessage = event.message;
			if (event.type === "error") {
				assert.fail(`stream errored: ${JSON.stringify(event.error)}`);
			}
		}

		// Pre-fix buildFinalAssistantContent merged all tool blocks first and
		// appended prose after, so the persisted message — and the TUI's
		// message_end rebuild — re-laid the turn as "all tools, then all text":
		// ["tool:tool-1", "tool:tool-2", "Alpha analysis.", "Bravo summary.",
		// "Charlie wrap-up."]. The final message must match the streamed order
		// instead, or the rebuild moves blocks the TUI already rendered.
		assert.deepEqual(streamedOrder(finalMessage!), [
			"Alpha analysis.",
			"tool:tool-1",
			"Bravo summary.",
			"tool:tool-2",
			"Charlie wrap-up.",
		]);
	});

	test("external results stay attached and tool blocks keep their identity after reordering", async () => {
		const stream = streamViaClaudeCode(
			{ id: "claude-sonnet-4-6" } as any,
			{ messages: [{ role: "user", content: "Interleave." } as Message] },
			{
				_skipWorkflowMcpPreflightForTest: true,
				_sdkQueryForTest: interleavedScenario,
			} as any,
		);

		let finalMessage: AssistantMessage | undefined;
		const completedToolRefs: AssistantMessage["content"] = [];
		for await (const event of stream) {
			if (event.type === "toolcall_end") completedToolRefs.push(event.toolCall);
			if (event.type === "done") finalMessage = event.message;
			if (event.type === "error") {
				assert.fail(`stream errored: ${JSON.stringify(event.error)}`);
			}
		}

		const tools = finalMessage!.content.filter((block) => block.type === "toolCall") as any[];
		assert.deepEqual(
			tools.map((block) => [block.id, block.arguments?.command ?? block.arguments?.file_path, block.externalResult?.content?.[0]?.text]),
			[
				["tool-1", "echo hi", "out-1"],
				["tool-2", "b.txt", "out-2"],
			],
		);
		// Reordering must not rebuild blocks: the TUI matches pending tool
		// components against the streamed block objects, so each synthetic
		// toolcall_end's block must be the exact object in the final content.
		assert.ok(completedToolRefs.length >= 2);
		for (const ref of completedToolRefs) {
			assert.ok(finalMessage!.content.includes(ref), "completed tool block kept its identity");
		}
	});
});

describe("stream-adapter — parallel tool_use keeps its arguments when a sibling result lands first (#2585)", () => {
	// One assistant message streams TWO tool_use blocks; the synthetic
	// tool-result boundary for the fast first tool arrives while the second
	// tool's input JSON is still streaming. The boundary folds the builder's
	// blocks into the final-message accumulators and nulls the builder, so the
	// second tool's remaining input_json_delta / content_block_stop find no
	// builder and its block keeps the `arguments: {}` it was created with.
	// The complete `assistant` message that follows carries every tool_use's
	// full input — the same input the CLI actually executed.
	function* parallelToolScenario(): Generator<any> {
		const streamEvent = (event: any, uuid: string) => ({
			type: "stream_event",
			event,
			parent_tool_use_id: null,
			uuid,
			session_id: "session-1",
		});
		const boundary = (uuid: string, toolUseId: string, content: string) => ({
			type: "user",
			uuid,
			session_id: "session-1",
			parent_tool_use_id: null,
			message: {
				role: "user",
				content: [{ type: "tool_result", tool_use_id: toolUseId, content, is_error: false }],
			},
		});
		// -- one assistant message, two parallel tool_use blocks --
		yield streamEvent({ type: "message_start", message: { model: "claude-sonnet-4-6" } }, "p1");
		// tool-1 (fast): starts, streams args, completes
		yield streamEvent({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tool-1", name: "Bash", input: {} } }, "p1");
		yield streamEvent({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{\"command\":\"pnpm test\"}" } }, "p1");
		yield streamEvent({ type: "content_block_stop", index: 0 }, "p1");
		// tool-2 (slow): only its start event has streamed when tool-1's result lands
		yield streamEvent({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "tool-2", name: "mcp__gsd-workflow__gsd_exec", input: {} } }, "p1");
		// -- boundary for the FIRST tool's result (builder folds + nulls) --
		yield boundary("user-1", "tool-1", "launched");
		// tool-2's remaining input events land with no builder → dropped pre-fix
		yield streamEvent({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{\"script\":\"pnpm verify\",\"timeout\":130000}" } }, "p1");
		yield streamEvent({ type: "content_block_stop", index: 1 }, "p1");
		// complete assistant message: full input for both tool_use blocks.
		// tool-1's input deliberately differs from its streamed args to prove
		// the backfill never overwrites arguments that already parsed.
		yield {
			type: "assistant",
			uuid: "assistant-1",
			session_id: "session-1",
			parent_tool_use_id: null,
			message: {
				id: "msg_parallel_1",
				role: "assistant",
				model: "claude-sonnet-4-6",
				content: [
					{ type: "tool_use", id: "tool-1", name: "Bash", input: { command: "must-not-overwrite-parsed-args" } },
					{ type: "tool_use", id: "tool-2", name: "mcp__gsd-workflow__gsd_exec", input: { script: "pnpm verify", timeout: 130000 } },
				],
				stop_reason: "tool_use",
				usage: { input_tokens: 1, output_tokens: 1 },
			},
		};
		// -- boundary for the second tool's result --
		yield boundary("user-2", "tool-2", "exit 0");
		yield makeSdkSuccessResult("done");
	}

	test("second parallel tool_use gets its real arguments back in the final message", async () => {
		const stream = streamViaClaudeCode(
			{ id: "claude-sonnet-4-6" } as any,
			{ messages: [{ role: "user", content: "Run both." } as Message] },
			{
				_skipWorkflowMcpPreflightForTest: true,
				_sdkQueryForTest: parallelToolScenario,
			} as any,
		);

		let finalMessage: AssistantMessage | undefined;
		const toolcallEndArgsById = new Map<string, Record<string, unknown>>();
		const toolcallEndBlocks: AssistantMessage["content"] = [];
		for await (const event of stream) {
			if (event.type === "toolcall_end") {
				toolcallEndArgsById.set(event.toolCall.id, event.toolCall.arguments);
				toolcallEndBlocks.push(event.toolCall);
			}
			if (event.type === "done") finalMessage = event.message;
			if (event.type === "error") {
				assert.fail(`stream errored: ${JSON.stringify(event.error)}`);
			}
		}

		assert.ok(finalMessage, "stream completed with done");
		// The safety evidence and tool execution read args from the final
		// message content; pre-fix tool-2 stayed at `arguments: {}` because its
		// deltas were dropped after the sibling's boundary nulled the builder.
		const tools = finalMessage!.content.filter((block) => block.type === "toolCall") as any[];
		assert.deepEqual(
			tools.map((block) => [block.id, block.arguments]),
			[
				["tool-1", { command: "pnpm test" }],
				["tool-2", { script: "pnpm verify", timeout: 130000 }],
			],
		);
		// The synthetic completion pushed when tool-2's result arrived must
		// carry the same real input (what the TUI completion renders), and the
		// backfill must have repaired the streamed block in place, not swapped
		// in a new object (the TUI matches components by block identity).
		assert.deepEqual(toolcallEndArgsById.get("tool-2"), { script: "pnpm verify", timeout: 130000 });
		const tool2End = toolcallEndBlocks.find((block) => (block as any).id === "tool-2");
		assert.ok(tool2End && finalMessage!.content.includes(tool2End), "tool-2 kept its block identity");
	});

	test("truncated-args (_raw) block is also repaired from the complete message", async () => {
		// Same shape, but the second tool's JSON lands unparseable (stream
		// truncation) before its stop, so the block ends at `{ _raw }` (#2574).
		function* truncatedArgsScenario(): Generator<any> {
			const streamEvent = (event: any, uuid: string) => ({
				type: "stream_event",
				event,
				parent_tool_use_id: null,
				uuid,
				session_id: "session-1",
			});
			yield streamEvent({ type: "message_start", message: { model: "claude-sonnet-4-6" } }, "p1");
			yield streamEvent({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tool-1", name: "mcp__gsd-workflow__gsd_exec", input: {} } }, "p1");
			yield streamEvent({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "not-json-at-all" } }, "p1");
			yield streamEvent({ type: "content_block_stop", index: 0 }, "p1");
			yield {
				type: "user",
				uuid: "user-1",
				session_id: "session-1",
				parent_tool_use_id: null,
				message: {
					role: "user",
					content: [{ type: "tool_result", tool_use_id: "tool-1", content: "exit 0", is_error: false }],
				},
			};
			yield {
				type: "assistant",
				uuid: "assistant-1",
				session_id: "session-1",
				parent_tool_use_id: null,
				message: {
					id: "msg_truncated_1",
					role: "assistant",
					model: "claude-sonnet-4-6",
					content: [
						{ type: "tool_use", id: "tool-1", name: "mcp__gsd-workflow__gsd_exec", input: { script: "pnpm verify" } },
					],
					stop_reason: "tool_use",
					usage: { input_tokens: 1, output_tokens: 1 },
				},
			};
			yield makeSdkSuccessResult("done");
		}

		const stream = streamViaClaudeCode(
			{ id: "claude-sonnet-4-6" } as any,
			{ messages: [{ role: "user", content: "Run." } as Message] },
			{
				_skipWorkflowMcpPreflightForTest: true,
				_sdkQueryForTest: truncatedArgsScenario,
			} as any,
		);

		let finalMessage: AssistantMessage | undefined;
		for await (const event of stream) {
			if (event.type === "done") finalMessage = event.message;
			if (event.type === "error") {
				assert.fail(`stream errored: ${JSON.stringify(event.error)}`);
			}
		}

		assert.ok(finalMessage, "stream completed with done");
		const tool = finalMessage!.content.find((block) => block.type === "toolCall") as any;
		assert.deepEqual(tool.arguments, { script: "pnpm verify" });
	});

	test("backfill also hits blocks still in the live builder (complete message before the boundary)", async () => {
		// Same truncated-args setup, but the complete assistant message arrives
		// while the builder is still alive (before the synthetic tool-result
		// boundary folds it) — the backfill's builder branch.
		function* liveBuilderScenario(): Generator<any> {
			const streamEvent = (event: any, uuid: string) => ({
				type: "stream_event",
				event,
				parent_tool_use_id: null,
				uuid,
				session_id: "session-1",
			});
			yield streamEvent({ type: "message_start", message: { model: "claude-sonnet-4-6" } }, "p1");
			yield streamEvent({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tool-1", name: "mcp__gsd-workflow__gsd_exec", input: {} } }, "p1");
			yield streamEvent({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "not-json-at-all" } }, "p1");
			yield streamEvent({ type: "content_block_stop", index: 0 }, "p1");
			yield {
				type: "assistant",
				uuid: "assistant-1",
				session_id: "session-1",
				parent_tool_use_id: null,
				message: {
					id: "msg_live_builder_1",
					role: "assistant",
					model: "claude-sonnet-4-6",
					content: [
						{ type: "tool_use", id: "tool-1", name: "mcp__gsd-workflow__gsd_exec", input: { script: "pnpm verify" } },
					],
					stop_reason: "tool_use",
					usage: { input_tokens: 1, output_tokens: 1 },
				},
			};
			yield {
				type: "user",
				uuid: "user-1",
				session_id: "session-1",
				parent_tool_use_id: null,
				message: {
					role: "user",
					content: [{ type: "tool_result", tool_use_id: "tool-1", content: "exit 0", is_error: false }],
				},
			};
			yield makeSdkSuccessResult("done");
		}

		const stream = streamViaClaudeCode(
			{ id: "claude-sonnet-4-6" } as any,
			{ messages: [{ role: "user", content: "Run." } as Message] },
			{
				_skipWorkflowMcpPreflightForTest: true,
				_sdkQueryForTest: liveBuilderScenario,
			} as any,
		);

		let finalMessage: AssistantMessage | undefined;
		for await (const event of stream) {
			if (event.type === "done") finalMessage = event.message;
			if (event.type === "error") {
				assert.fail(`stream errored: ${JSON.stringify(event.error)}`);
			}
		}

		assert.ok(finalMessage, "stream completed with done");
		const tool = finalMessage!.content.find((block) => block.type === "toolCall") as any;
		assert.deepEqual(tool.arguments, { script: "pnpm verify" });
	});
});

describe("stream-adapter — parallel tool_use starting after the first result is not dropped (#3061)", () => {
	// The boundary for the response's FIRST result nulls the builder; every
	// later content_block_start in the same response finds no builder and no
	// message_start recreates one, so the block is never created at all — the
	// #2585 backfill has nothing to patch and the call (really executed)
	// vanishes from the activity log and safety evidence. The issue's
	// fast-batch trace: tool-1 and tool-2 are created live; tool-3 and tool-4
	// start after boundaries and each gets its own complete `assistant`
	// message carrying the full input.
	function* droppedBatchScenario(): Generator<any> {
		const streamEvent = (event: any, uuid: string) => ({
			type: "stream_event",
			event,
			parent_tool_use_id: null,
			uuid,
			session_id: "session-1",
		});
		const boundary = (uuid: string, toolUseId: string, content: string) => ({
			type: "user",
			uuid,
			session_id: "session-1",
			parent_tool_use_id: null,
			message: {
				role: "user",
				content: [{ type: "tool_result", tool_use_id: toolUseId, content, is_error: false }],
			},
		});
		const completeAssistant = (uuid: string, id: string, input: Record<string, unknown>) => ({
			type: "assistant",
			uuid,
			session_id: "session-1",
			parent_tool_use_id: null,
			message: {
				id: `msg_${id}`,
				role: "assistant",
				model: "claude-sonnet-4-6",
				content: [{ type: "tool_use", id, name: "mcp__gsd-workflow__gsd_exec", input }],
				stop_reason: "tool_use",
				usage: { input_tokens: 1, output_tokens: 1 },
			},
		});
		yield streamEvent({ type: "message_start", message: { model: "claude-sonnet-4-6" } }, "p1");
		// tool-1: created live, args complete, result lands fast
		yield streamEvent({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "tool-1", name: "mcp__gsd-workflow__gsd_exec", input: {} } }, "p1");
		yield streamEvent({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{\"script\":\"pnpm test\"}" } }, "p1");
		yield streamEvent({ type: "content_block_stop", index: 0 }, "p1");
		// tool-2: created live, only its start streamed when tool-1's result lands
		yield streamEvent({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "tool-2", name: "mcp__gsd-workflow__gsd_exec", input: {} } }, "p1");
		yield completeAssistant("assistant-1", "tool-1", { script: "pnpm test" });
		// -- boundary for tool-1 (builder folds + nulls) --
		yield boundary("user-1", "tool-1", "exit 0");
		// tool-3: starts with no builder → dropped entirely pre-fix
		yield streamEvent({ type: "content_block_start", index: 2, content_block: { type: "tool_use", id: "tool-3", name: "mcp__gsd-workflow__gsd_exec", input: {} } }, "p1");
		yield completeAssistant("assistant-2", "tool-2", { script: "pnpm verify" });
		// -- boundary for tool-2 --
		yield boundary("user-2", "tool-2", "exit 0");
		// tool-4: also dropped pre-fix
		yield streamEvent({ type: "content_block_start", index: 3, content_block: { type: "tool_use", id: "tool-4", name: "mcp__gsd-workflow__gsd_exec", input: {} } }, "p1");
		yield completeAssistant("assistant-3", "tool-3", { script: "npx jest a.test.js b.test.js" });
		// -- boundary for tool-3 (its result must complete the synthesized block) --
		yield boundary("user-3", "tool-3", "exit 0");
		yield completeAssistant("assistant-4", "tool-4", { script: "npx jest --maxWorkers=4 --silent" });
		// -- boundary for tool-4 --
		yield boundary("user-4", "tool-4", "exit 0");
		yield makeSdkSuccessResult("done");
	}

	test("dropped tool_use blocks are synthesized from their complete assistant messages", async () => {
		const externalCalls: string[] = [];
		const stream = streamViaClaudeCode(
			{ id: "claude-sonnet-4-6" } as any,
			{ messages: [{ role: "user", content: "Run all four." } as Message] },
			{
				_skipWorkflowMcpPreflightForTest: true,
				_sdkQueryForTest: droppedBatchScenario,
				onExternalToolCall: (toolCall: any) => { externalCalls.push(toolCall.id); },
			} as any,
		);

		let finalMessage: AssistantMessage | undefined;
		const toolcallEndArgsById = new Map<string, Record<string, unknown>>();
		for await (const event of stream) {
			if (event.type === "toolcall_end") toolcallEndArgsById.set(event.toolCall.id, event.toolCall.arguments);
			if (event.type === "done") finalMessage = event.message;
			if (event.type === "error") {
				assert.fail(`stream errored: ${JSON.stringify(event.error)}`);
			}
		}

		assert.ok(finalMessage, "stream completed with done");
		// All four calls exist in the final message with their real inputs —
		// pre-fix tool-3 and tool-4 were absent entirely (72/116 calls lost in
		// the issue's field data).
		const tools = finalMessage!.content.filter((block) => block.type === "toolCall") as any[];
		assert.deepEqual(
			tools.map((block) => [block.id, block.arguments]),
			[
				["tool-1", { script: "pnpm test" }],
				["tool-2", { script: "pnpm verify" }],
				["tool-3", { script: "npx jest a.test.js b.test.js" }],
				["tool-4", { script: "npx jest --maxWorkers=4 --silent" }],
			],
		);
		// Every synthesized block went through the execution-record path exactly
		// once and later completed with its result attached.
		for (const id of ["tool-1", "tool-2", "tool-3", "tool-4"]) {
			assert.equal(externalCalls.filter((recorded) => recorded === id).length, 1, `${id} recorded exactly once`);
		}
		assert.deepEqual(toolcallEndArgsById.get("tool-3"), { script: "npx jest a.test.js b.test.js" });
		assert.deepEqual(toolcallEndArgsById.get("tool-4"), { script: "npx jest --maxWorkers=4 --silent" });
	});

	test("subagent complete messages do not synthesize main-loop blocks", async () => {
		function* subagentScenario(): Generator<any> {
			const completeAssistant = {
				type: "assistant",
				uuid: "assistant-sub",
				session_id: "session-1",
				parent_tool_use_id: "subagent-1",
				message: {
					id: "msg_sub_1",
					role: "assistant",
					model: "claude-sonnet-4-6",
					content: [{ type: "tool_use", id: "sub-tool-1", name: "Read", input: { path: "a.txt" } }],
					stop_reason: "tool_use",
					usage: { input_tokens: 1, output_tokens: 1 },
				},
			};
			yield completeAssistant;
			yield makeSdkSuccessResult("done");
		}
		const externalCalls: string[] = [];
		const stream = streamViaClaudeCode(
			{ id: "claude-sonnet-4-6" } as any,
			{ messages: [{ role: "user", content: "Run." } as Message] },
			{
				_skipWorkflowMcpPreflightForTest: true,
				_sdkQueryForTest: subagentScenario,
				onExternalToolCall: (toolCall: any) => { externalCalls.push(toolCall.id); },
			} as any,
		);

		let finalMessage: AssistantMessage | undefined;
		for await (const event of stream) {
			if (event.type === "done") finalMessage = event.message;
			if (event.type === "error") {
				assert.fail(`stream errored: ${JSON.stringify(event.error)}`);
			}
		}

		assert.ok(finalMessage, "stream completed with done");
		assert.equal(
			finalMessage!.content.some((block) => block.type === "toolCall" && (block as any).id === "sub-tool-1"),
			false,
			"subagent tool_use must not synthesize a main-loop block",
		);
		assert.equal(externalCalls.includes("sub-tool-1"), false);
	});
});

describe("stream-adapter — full context prompt (#2859)", () => {
	test("buildPromptFromContext includes all user and assistant messages, not just the last user message", () => {
		const context: Context = {
			systemPrompt: "You are a helpful assistant.",
			messages: [
				{ role: "user", content: "What is 2+2?" } as Message,
				{
					role: "assistant",
					content: [{ type: "text", text: "4" }],
					api: "anthropic-messages",
					provider: "claude-code",
					model: "claude-sonnet-4-20250514",
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					stopReason: "stop",
					timestamp: Date.now(),
				} as Message,
				{ role: "user", content: "Now multiply that by 3" } as Message,
			],
		};

		const prompt = buildPromptFromContext(context);

		// Must contain content from BOTH user messages, not just the last
		assert.ok(prompt.includes("2+2"), "prompt must include first user message");
		assert.ok(prompt.includes("multiply"), "prompt must include second user message");
		// Must contain assistant response for continuity
		assert.ok(prompt.includes("4"), "prompt must include assistant reply for context");
	});

	test("buildPromptFromContext includes system prompt when present", () => {
		const context: Context = {
			systemPrompt: "You are a coding assistant.",
			messages: [
				{ role: "user", content: "Write a function" } as Message,
			],
		};

		const prompt = buildPromptFromContext(context);
		assert.ok(prompt.includes("coding assistant"), "prompt must include system prompt");
	});

	test("buildPromptFromContext handles array content parts in user messages", () => {
		const context: Context = {
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: "First part" },
						{ type: "text", text: "Second part" },
					],
				} as Message,
				{ role: "user", content: "Follow-up" } as Message,
			],
		};

		const prompt = buildPromptFromContext(context);
		assert.ok(prompt.includes("First part"), "prompt must include array content parts");
		assert.ok(prompt.includes("Second part"), "prompt must include all text parts");
		assert.ok(prompt.includes("Follow-up"), "prompt must include follow-up message");
	});

	test("buildPromptFromContext returns empty string for empty messages", () => {
		const context: Context = { messages: [] };
		const prompt = buildPromptFromContext(context);
		assert.equal(prompt, "");
	});
});

describe("stream-adapter — image prompt forwarding (#4183)", () => {
	test("extractImageBlocksFromContext maps user image parts to Anthropic base64 image blocks", () => {
		const context: Context = {
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: "look" },
						{
							type: "image",
							data: "data:image/png;base64,abc123",
							mimeType: "image/png",
						},
					],
				} as Message,
			],
		};

		const imageBlocks = extractImageBlocksFromContext(context);
		assert.deepEqual(imageBlocks, [
			{
				type: "image",
				source: {
					type: "base64",
					media_type: "image/png",
					data: "abc123",
				},
			},
		]);
	});

	test("extractImageBlocksFromContext deduplicates byte-identical image parts", () => {
		const context: Context = {
			messages: [
				{
					role: "user",
					content: [
						{
							type: "image",
							data: "data:image/png;base64,abc123",
							mimeType: "image/png",
						},
						{
							type: "image",
							data: "abc123",
							mimeType: "image/png",
						},
						{
							type: "image",
							data: "def456",
							mimeType: "image/png",
						},
					],
				} as Message,
			],
		};

		const imageBlocks = extractImageBlocksFromContext(context);
		assert.deepEqual(imageBlocks, [
			{
				type: "image",
				source: {
					type: "base64",
					media_type: "image/png",
					data: "abc123",
				},
			},
			{
				type: "image",
				source: {
					type: "base64",
					media_type: "image/png",
					data: "def456",
				},
			},
		]);
	});

	test("buildSdkQueryPrompt returns plain string when no images exist in context", () => {
		const context: Context = {
			messages: [{ role: "user", content: "hello" } as Message],
		};
		const textPrompt = buildPromptFromContext(context);

		const prompt = buildSdkQueryPrompt(context, textPrompt);
		assert.equal(typeof prompt, "string");
		assert.equal(prompt, textPrompt);
	});

	test("buildSdkQueryPrompt wraps images and prompt text in an SDK user message iterable", async () => {
		const context: Context = {
			messages: [
				{
					role: "user",
					content: [
						{ type: "image", data: "ZmFrZQ==", mimeType: "image/jpeg" },
						{ type: "text", text: "What is in this image?" },
					],
				} as Message,
			],
		};
		const textPrompt = buildPromptFromContext(context);

		const prompt = buildSdkQueryPrompt(context, textPrompt);
		assert.notEqual(typeof prompt, "string");
		assert.ok(prompt && typeof (prompt as any)[Symbol.asyncIterator] === "function");

		const messages: any[] = [];
		for await (const item of prompt as AsyncIterable<any>) {
			messages.push(item);
		}
		assert.equal(messages.length, 1);
		assert.deepEqual(messages[0], {
			type: "user",
			message: {
				role: "user",
				content: [
					{
						type: "image",
						source: {
							type: "base64",
							media_type: "image/jpeg",
							data: "ZmFrZQ==",
						},
					},
					{ type: "text", text: textPrompt },
				],
			},
			parent_tool_use_id: null,
		});
	});

	test("buildSdkQueryPrompt image iterable can be consumed for each SDK retry", async () => {
		const context: Context = {
			messages: [
				{
					role: "user",
					content: [
						{ type: "image", data: "ZmFrZQ==", mimeType: "image/jpeg" },
						{ type: "text", text: "Retry with this image." },
					],
				} as Message,
			],
		};
		const textPrompt = buildPromptFromContext(context);
		const prompt = buildSdkQueryPrompt(context, textPrompt);

		const firstAttempt = [];
		for await (const item of prompt as AsyncIterable<any>) {
			firstAttempt.push(item);
		}

		const retryAttempt = [];
		for await (const item of prompt as AsyncIterable<any>) {
			retryAttempt.push(item);
		}

		assert.equal(firstAttempt.length, 1);
		assert.deepEqual(retryAttempt, firstAttempt);
	});

	test("SDK readiness retries do not leak partial content into the next attempt", async () => {
		let queryCalls = 0;
		const cwd = mkdtempSync(join(tmpdir(), "claude-sdk-retry-state-"));
		const context: Context = {
			systemPrompt: "UNIT: Run UAT",
			messages: [{ role: "user", content: "Run UAT." } as Message],
		};
		// The test requires a resolved GSD phase so the readiness gate fires.
		// Auto-mode with a currentUnit provides the authoritative phase signal.
		_setAutoActiveForTest(true);
		autoSession.currentUnit = { type: "run-uat", id: "M001/S001", startedAt: 0, workspaceRoot: cwd } as never;
		try {
			const stream = streamViaClaudeCode(
				{ id: "claude-sonnet-4-6" } as any,
				context,
				{
					cwd,
					_skipWorkflowMcpPreflightForTest: true,
					async *_sdkQueryForTest() {
						queryCalls += 1;
						if (queryCalls === 1) {
							yield {
								type: "stream_event",
								event: { type: "message_start", message: { model: "claude-sonnet-4-6" } },
								parent_tool_use_id: null,
								uuid: "partial-1",
								session_id: "session-1",
							};
							yield {
								type: "stream_event",
								event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
								parent_tool_use_id: null,
								uuid: "partial-1",
								session_id: "session-1",
							};
							yield {
								type: "stream_event",
								event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "stale retry text" } },
								parent_tool_use_id: null,
								uuid: "partial-1",
								session_id: "session-1",
							};
							yield {
								type: "system",
								subtype: "init",
								tools: ["Read"],
								mcp_servers: [{ name: "gsd-workflow", status: "connected" }],
							};
							return;
						}

						yield {
							type: "result",
							subtype: "success",
							uuid: "result-2",
							session_id: "session-2",
							duration_ms: 1,
							duration_api_ms: 1,
							is_error: false,
							num_turns: 1,
							result: "fresh retry result",
							stop_reason: "end_turn",
							total_cost_usd: 0,
							usage: {
								input_tokens: 0,
								output_tokens: 0,
								cache_read_input_tokens: 0,
								cache_creation_input_tokens: 0,
							},
						};
					},
				} as any,
			);

			const message = await stream.result();

			assert.equal(queryCalls, 2);
			assert.deepEqual(message.content, [{ type: "text", text: "fresh retry result" }]);
		} finally {
			autoSession.currentUnit = null;
			_setAutoActiveForTest(false);
			rmSync(cwd, { recursive: true, force: true });
		}
	});
});

// ---------------------------------------------------------------------------
// Bug #4102 — transcript fabrication regression tests
// ---------------------------------------------------------------------------

describe("stream-adapter — no transcript fabrication (#4102)", () => {
	test("buildPromptFromContext never emits forbidden [User]/[Assistant] bracket headers", () => {
		const context: Context = {
			systemPrompt: "You are a helpful assistant.",
			messages: [
				{ role: "user", content: "First" } as Message,
				{
					role: "assistant",
					content: [{ type: "text", text: "Second" }],
					api: "anthropic-messages",
					provider: "claude-code",
					model: "claude-sonnet-4-20250514",
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					stopReason: "stop",
					timestamp: Date.now(),
				} as Message,
				{ role: "user", content: "Third" } as Message,
			],
		};

		const prompt = buildPromptFromContext(context);

		assert.ok(!prompt.includes("[User]"), "prompt must not include literal [User] bracket header");
		assert.ok(!prompt.includes("[Assistant]"), "prompt must not include literal [Assistant] bracket header");
		assert.ok(!prompt.includes("[System]"), "prompt must not include literal [System] bracket header");
	});

	test("buildPromptFromContext wraps history in XML-tag structure", () => {
		const context: Context = {
			systemPrompt: "You are helpful.",
			messages: [
				{ role: "user", content: "Hello" } as Message,
				{
					role: "assistant",
					content: [{ type: "text", text: "Hi there" }],
					api: "anthropic-messages",
					provider: "claude-code",
					model: "claude-sonnet-4-20250514",
					usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
					stopReason: "stop",
					timestamp: Date.now(),
				} as Message,
			],
		};

		const prompt = buildPromptFromContext(context);

		assert.ok(prompt.includes("<conversation_history>"), "prompt must wrap history in <conversation_history>");
		assert.ok(prompt.includes("</conversation_history>"), "prompt must close <conversation_history>");
		assert.ok(prompt.includes("<user_message>\nHello\n</user_message>"), "user turn must use <user_message> tags");
		assert.ok(prompt.includes("<assistant_message>\nHi there\n</assistant_message>"), "assistant turn must use <assistant_message> tags");
		assert.ok(prompt.includes("<prior_system_context>\nYou are helpful.\n</prior_system_context>"), "system prompt must use <prior_system_context> tags");
	});

	test("buildPromptFromContext includes a do-not-echo-tags directive as primary instruction", () => {
		const context: Context = {
			messages: [{ role: "user", content: "Anything" } as Message],
		};

		const prompt = buildPromptFromContext(context);

		assert.ok(
			prompt.startsWith("Respond only to the final user message"),
			"primary directive must lead the prompt",
		);
		assert.ok(prompt.includes("Do not emit <user_message>"), "directive must forbid emitting user_message tag");
		assert.ok(prompt.includes("<assistant_message>"), "directive must mention assistant_message tag");
	});

	test("buildPromptFromContext omits <conversation_history> when there are no messages but a system prompt", () => {
		const context: Context = {
			systemPrompt: "Seed",
			messages: [],
		};

		const prompt = buildPromptFromContext(context);

		assert.ok(prompt.includes("<prior_system_context>"), "system prompt must still render");
		assert.ok(!prompt.includes("<conversation_history>"), "no history wrapper when messages are empty");
	});

	test("buildPromptFromContext still returns empty string when context is entirely empty", () => {
		const context: Context = { messages: [] };
		const prompt = buildPromptFromContext(context);
		assert.equal(prompt, "", "empty context must not emit a bare directive");
	});

	test("buildPromptFromContext uses the active workflow MCP server name", () => {
		const context: Context = {
			messages: [{ role: "user", content: "Check status" } as Message],
		};

		const prompt = buildPromptFromContext(context, { workflowMcpServerName: "custom-workflow" });

		assert.ok(prompt.includes("mcp__custom-workflow__<tool_name>"));
		assert.ok(prompt.includes("mcp__custom-workflow__gsd_exec"));
		assert.ok(!prompt.includes("mcp__gsd-workflow__<tool_name>"));
	});

	test("buildPromptFromContext remaps structured user input to the workflow MCP question tool", () => {
		const context: Context = {
			systemPrompt: "Use ask_user_questions for structured user input.",
			messages: [{ role: "user", content: "Ask the user what comes next" } as Message],
		};

		const prompt = buildPromptFromContext(context, { workflowMcpServerName: "gsd-workflow" });

		assert.ok(prompt.includes("mcp__gsd-workflow__ask_user_questions"));
		assert.ok(prompt.includes("Do not call bare ask_user_questions"));
		assert.ok(prompt.includes("Do not call native AskUserQuestion"));
	});

	test("buildPromptFromContext allows ToolSearch only for deferred workflow MCP hydration", () => {
		const context: Context = {
			messages: [{ role: "user", content: "Plan the slice" } as Message],
		};

		const prompt = buildPromptFromContext(context, { workflowMcpServerName: "gsd-workflow" });

		assert.ok(prompt.includes("ToolSearch is available only for Claude Code deferred workflow MCP hydration"));
		assert.ok(prompt.includes("use ToolSearch with select:mcp__gsd-workflow__<tool_name> or the base tool name"));
		assert.ok(prompt.includes("then call the returned MCP tool directly"));
		assert.ok(prompt.includes("Do not use ToolSearch for browser_* tools or general discovery"));
		assert.ok(!prompt.includes("ToolSearch is NOT available"));
	});

	test("buildPromptFromContext does not advertise workflow MCP tools when unavailable", () => {
		const context: Context = {
			messages: [{ role: "user", content: "Check status" } as Message],
		};

		const prompt = buildPromptFromContext(context);

		assert.ok(prompt.includes("GSD workflow MCP tools are unavailable"));
		assert.ok(!prompt.includes("mcp__gsd-workflow__<tool_name>"));
		assert.ok(!prompt.includes("mcp__gsd-workflow__gsd_exec"));
	});

	test("buildPromptFromContext remaps pi-native browser tools for Claude Code", () => {
		const context: Context = {
			systemPrompt: "Browser verification: use browser_find and browser_navigate.",
			messages: [{ role: "user", content: "Verify the app" } as Message],
		};

		const prompt = buildPromptFromContext(context, { workflowMcpServerName: "gsd-workflow" });

		assert.ok(prompt.includes("browser_navigate"), "remap should name stale browser tool examples");
		assert.ok(prompt.includes("not Claude Code tools"), "remap should explain browser_* is unavailable in Claude Code");
		assert.ok(prompt.includes("Never use ToolSearch to select browser_* tools"));
		assert.ok(prompt.includes("Bash to run a local Playwright/Node check"));
	});

	test("buildPromptFromContext advertises gsd-browser MCP when available", () => {
		const context: Context = {
			systemPrompt: "Browser verification: use browser_find and browser_navigate.",
			messages: [{ role: "user", content: "Verify the app" } as Message],
		};

		const prompt = buildPromptFromContext(context, {
			workflowMcpServerName: "gsd-workflow",
			browserMcpServerName: "gsd-browser",
		});

		assert.ok(prompt.includes("Browser verification uses gsd-browser MCP by default"));
		assert.ok(prompt.includes("mcp__gsd-browser__browser_snapshot_refs"));
		assert.ok(prompt.includes("mcp__gsd-browser__browser_assert"));
		assert.ok(!prompt.includes("Bash to run a local Playwright/Node check"));
	});
});

describe("stream-adapter — Claude Code external tool results", () => {
	test("emits one synthetic completion per tool when SDK sends consecutive user result messages (#1153)", async () => {
		// Capture synthetic completions through onExternalToolResult, which the
		// adapter invokes exactly once per tool at emission time. Filtering the
		// collected toolcall_end events afterwards is unreliable here: the streaming
		// toolcall_end (content_block_stop) and the synthetic completion reference
		// the SAME tool-call block, and attachExternalResultsToToolBlocks mutates
		// that block later, so a post-hoc `event.toolCall.externalResult` check also
		// matches the earlier streaming ends and double-counts each tool.
		const syntheticCompletions: Array<{ id: string; text: string | undefined }> = [];
		const stream = streamViaClaudeCode(
			{ id: "claude-sonnet-4-6" } as any,
			{ messages: [{ role: "user", content: "Read and grep." } as Message] },
			{
				_skipWorkflowMcpPreflightForTest: true,
				onExternalToolResult(event: {
					toolCall: { id: string };
					result: { content?: Array<{ text?: string }> };
				}) {
					syntheticCompletions.push({
						id: event.toolCall.id,
						text: event.result.content?.[0]?.text,
					});
				},
				async *_sdkQueryForTest() {
					yield {
						type: "stream_event",
						event: { type: "message_start", message: { model: "claude-sonnet-4-6" } },
						parent_tool_use_id: null,
						uuid: "partial-1",
						session_id: "session-1",
					};
					yield {
						type: "stream_event",
						event: {
							type: "content_block_start",
							index: 0,
							content_block: { type: "tool_use", id: "tool-read-1", name: "Read", input: {} },
						},
						parent_tool_use_id: null,
						uuid: "partial-1",
						session_id: "session-1",
					};
					yield {
						type: "stream_event",
						event: {
							type: "content_block_delta",
							index: 0,
							delta: { type: "input_json_delta", partial_json: "{\"file_path\":\"a.txt\"}" },
						},
						parent_tool_use_id: null,
						uuid: "partial-1",
						session_id: "session-1",
					};
					yield {
						type: "stream_event",
						event: { type: "content_block_stop", index: 0 },
						parent_tool_use_id: null,
						uuid: "partial-1",
						session_id: "session-1",
					};
					yield {
						type: "stream_event",
						event: {
							type: "content_block_start",
							index: 1,
							content_block: { type: "tool_use", id: "tool-grep-1", name: "Grep", input: {} },
						},
						parent_tool_use_id: null,
						uuid: "partial-1",
						session_id: "session-1",
					};
					yield {
						type: "stream_event",
						event: {
							type: "content_block_delta",
							index: 1,
							delta: { type: "input_json_delta", partial_json: "{\"pattern\":\"needle\"}" },
						},
						parent_tool_use_id: null,
						uuid: "partial-1",
						session_id: "session-1",
					};
					yield {
						type: "stream_event",
						event: { type: "content_block_stop", index: 1 },
						parent_tool_use_id: null,
						uuid: "partial-1",
						session_id: "session-1",
					};
					yield {
						type: "user",
						uuid: "user-result-1",
						session_id: "session-1",
						parent_tool_use_id: "tool-read-1",
						message: {
							role: "user",
							content: [{
								type: "tool_result",
								tool_use_id: "tool-read-1",
								content: "read result",
								is_error: false,
							}],
						},
					};
					yield {
						type: "user",
						uuid: "user-result-2",
						session_id: "session-1",
						parent_tool_use_id: "tool-grep-1",
						message: {
							role: "user",
							content: [{
								type: "tool_result",
								tool_use_id: "tool-grep-1",
								content: "grep result",
								is_error: false,
							}],
						},
					};
					yield {
						type: "result",
						subtype: "success",
						uuid: "result-1",
						session_id: "session-1",
						duration_ms: 1,
						duration_api_ms: 1,
						is_error: false,
						num_turns: 1,
						result: "done",
						stop_reason: "end_turn",
						total_cost_usd: 0,
						usage: {
							input_tokens: 0,
							output_tokens: 0,
							cache_read_input_tokens: 0,
							cache_creation_input_tokens: 0,
						},
					};
				},
			} as any,
		);

		// Drain the stream so the adapter processes every SDK message and fires
		// onExternalToolResult for each synthetic completion.
		const events: any[] = [];
		for await (const event of stream) {
			events.push(event);
		}

		assert.deepEqual(
			syntheticCompletions.map((completion) => completion.id),
			["tool-read-1", "tool-grep-1"],
		);
		assert.deepEqual(
			syntheticCompletions.map((completion) => completion.text),
			["read result", "grep result"],
		);
	});

	test("attaches the last main-loop per-call usage as liveContextTokens (#2358, #2359)", async () => {
		// The terminal result.usage is cumulative across the SDK's internal
		// tool-use loop; each assistant event carries its own call's usage.
		// The final message must expose the last MAIN-LOOP event's
		// input + cacheRead + cacheWrite as liveContextTokens (subagent
		// events have their own context and must be ignored), while the
		// mapUsage-derived cumulative fields keep their existing contract.
		const stream = streamViaClaudeCode(
			{ id: "claude-sonnet-4-6" } as any,
			{ messages: [{ role: "user", content: "Do the thing." } as Message] },
			{
				_skipWorkflowMcpPreflightForTest: true,
				async *_sdkQueryForTest() {
					// Earlier main-loop call of the internal loop.
					yield {
						type: "assistant",
						uuid: "assistant-main-1",
						session_id: "session-1",
						parent_tool_use_id: null,
						message: {
							id: "msg-main-1",
							type: "message" as const,
							role: "assistant" as const,
							content: [{ type: "text", text: "intermediate text" }],
							model: "claude-sonnet-4-6",
							stop_reason: "tool_use" as const,
							usage: {
								input_tokens: 10,
								output_tokens: 20,
								cache_read_input_tokens: 30,
								cache_creation_input_tokens: 40,
							},
						},
					};
					// Last main-loop call — its per-call usage is the live
					// end-of-turn context (#2359 real-turn numbers).
					yield {
						type: "assistant",
						uuid: "assistant-main-2",
						session_id: "session-1",
						parent_tool_use_id: null,
						message: {
							id: "msg-main-2",
							type: "message" as const,
							role: "assistant" as const,
							content: [{ type: "text", text: "final text" }],
							model: "claude-sonnet-4-6",
							stop_reason: "end_turn" as const,
							usage: {
								input_tokens: 2,
								output_tokens: 5_567,
								cache_read_input_tokens: 168_082,
								cache_creation_input_tokens: 4_005,
							},
						},
					};
					// Subagent call AFTER the last main-loop event — its own
					// (smaller) context must be ignored despite arriving last.
					yield {
						type: "assistant",
						uuid: "assistant-sub-1",
						session_id: "session-1",
						parent_tool_use_id: "tool-task-1",
						message: {
							id: "msg-sub-1",
							type: "message" as const,
							role: "assistant" as const,
							content: [{ type: "text", text: "subagent text" }],
							model: "claude-sonnet-4-6",
							stop_reason: "end_turn" as const,
							usage: {
								input_tokens: 1,
								output_tokens: 2,
								cache_read_input_tokens: 3,
								cache_creation_input_tokens: 4,
							},
						},
					};
					// Terminal result usage — cumulative across the loop.
					yield {
						...makeSdkSuccessResult("done"),
						usage: {
							input_tokens: 19_328,
							output_tokens: 5_567,
							cache_read_input_tokens: 476_140,
							cache_creation_input_tokens: 335_600,
						},
					};
				},
			} as any,
		);

		const events: any[] = [];
		for await (const event of stream) {
			events.push(event);
		}

		const done = events.find((event) => event.type === "done");
		assert.ok(done, "expected a terminal done event");
		const message = done.message as AssistantMessage;
		assert.equal(message.usage.liveContextTokens, 172_089);
		assert.equal(message.usage.input, 19_328);
		assert.equal(message.usage.output, 5_567);
		assert.equal(message.usage.totalTokens, 360_495);
	});

	test("readiness retry does not inherit the previous attempt's assistant usage", async () => {
		// The per-call usage capture resets per sdkAttemptLoop attempt: if a
		// readiness retry starts a new SDK session whose attempt reaches a
		// result without any main-loop assistant event, the final message must
		// not carry the abandoned attempt's measurement.
		let queryCalls = 0;
		const cwd = mkdtempSync(join(tmpdir(), "claude-sdk-retry-usage-"));
		const context: Context = {
			systemPrompt: "UNIT: Run UAT",
			messages: [{ role: "user", content: "Run UAT." } as Message],
		};
		_setAutoActiveForTest(true);
		autoSession.currentUnit = { type: "run-uat", id: "M001/S001", startedAt: 0, workspaceRoot: cwd } as never;
		try {
			const stream = streamViaClaudeCode(
				{ id: "claude-sonnet-4-6" } as any,
				context,
				{
					cwd,
					_skipWorkflowMcpPreflightForTest: true,
					async *_sdkQueryForTest() {
						queryCalls += 1;
						if (queryCalls === 1) {
							// Abandoned attempt: a main-loop assistant event whose
							// per-call usage (sum 80) must NOT leak into attempt 2.
							yield {
								type: "assistant",
								uuid: "assistant-attempt-1",
								session_id: "session-1",
								parent_tool_use_id: null,
								message: {
									id: "msg-attempt-1",
									type: "message" as const,
									role: "assistant" as const,
									content: [{ type: "text", text: "stale attempt text" }],
									model: "claude-sonnet-4-6",
									stop_reason: "end_turn" as const,
									usage: {
										input_tokens: 10,
										output_tokens: 20,
										cache_read_input_tokens: 30,
										cache_creation_input_tokens: 40,
									},
								},
							};
							// Same failing-init shape as the readiness-retry regression
							// above — this init triggers the retry.
							yield {
								type: "system",
								subtype: "init",
								tools: ["Read"],
								mcp_servers: [{ name: "gsd-workflow", status: "connected" }],
							};
							return;
						}

						// Retry attempt reaches a result with no assistant events.
						yield makeSdkSuccessResult("fresh retry result");
					},
				} as any,
			);

			const message = await stream.result();

			assert.equal(queryCalls, 2);
			assert.equal(
				(message.usage as AssistantMessage["usage"]).liveContextTokens,
				undefined,
				"result without assistant events must not inherit the abandoned attempt's usage",
			);
		} finally {
			autoSession.currentUnit = null;
			_setAutoActiveForTest(false);
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	test("closes an in-flight interview when ask_user_questions reports timed_out first", async (t) => {
		const notifications: Array<{ message: string; type?: string }> = [];
		let elicitationPromise: Promise<unknown> | undefined;
		let elicitationSignalController: AbortController | undefined;
		let customOpened = false;
		const ui = {
			custom: async (factory: any) => new Promise((resolve) => {
				customOpened = true;
				factory({ requestRender() {} } as any, {} as any, {} as any, resolve);
			}),
			notify: (message: string, type?: string) => {
				notifications.push({ message, type });
			},
		};
		t.after(() => {
			elicitationSignalController?.abort();
		});

		const stream = streamViaClaudeCode(
			{ id: "claude-sonnet-4-6" } as any,
			{ messages: [{ role: "user", content: "Ask me." } as Message] },
			{
				extensionUIContext: ui as any,
				_skipWorkflowMcpPreflightForTest: true,
				async *_sdkQueryForTest(args: {
					prompt: string | AsyncIterable<unknown>;
					options?: Record<string, unknown>;
				}) {
					const onElicitation = args.options?.onElicitation as
						| ((request: unknown, options: { signal: AbortSignal }) => Promise<unknown>)
						| undefined;
					assert.equal(typeof onElicitation, "function");
					elicitationSignalController = new AbortController();
					elicitationPromise = onElicitation!(askUserQuestionsRequest, {
						signal: elicitationSignalController.signal,
					});
					assert.equal(customOpened, true, "interview overlay should be open before the tool result arrives");

					// The adapter only assembles tool-call blocks after a
					// message_start has created the partial-message builder. Real
					// SDK streams always emit it before a tool_use content block;
					// without it the timed_out result is never matched to the
					// in-flight ask_user_questions block, so the interview would
					// never be closed.
					yield {
						type: "stream_event",
						event: { type: "message_start", message: { model: "claude-sonnet-4-6" } },
						parent_tool_use_id: null,
						uuid: "partial-1",
						session_id: "session-1",
					};
					yield {
						type: "stream_event",
						event: {
							type: "content_block_start",
							index: 0,
							content_block: {
								type: "tool_use",
								id: "ask-1",
								name: "mcp__gsd-workflow__ask_user_questions",
								input: {},
							},
						},
						parent_tool_use_id: null,
						uuid: "partial-1",
						session_id: "session-1",
					};
					yield {
						type: "user",
						uuid: "user-result-1",
						session_id: "session-1",
						parent_tool_use_id: "ask-1",
						message: {
							role: "user",
							content: [{
								type: "mcp_tool_result",
								tool_use_id: "ask-1",
								content: [{ type: "text", text: "timed out" }],
								structuredContent: { timed_out: true },
								is_error: false,
							}],
						},
					};
					yield {
						type: "result",
						subtype: "success",
						uuid: "result-1",
						session_id: "session-1",
						duration_ms: 1,
						duration_api_ms: 1,
						is_error: false,
						num_turns: 1,
						result: "done",
						stop_reason: "end_turn",
						total_cost_usd: 0,
						usage: {
							input_tokens: 0,
							output_tokens: 0,
							cache_read_input_tokens: 0,
							cache_creation_input_tokens: 0,
						},
					};
				},
			} as any,
		);

		await stream.result();
		assert.ok(elicitationPromise);
		let guard: ReturnType<typeof setTimeout> | undefined;
		const elicitationResult = await Promise.race([
			elicitationPromise,
			new Promise<never>((_, reject) => {
				guard = setTimeout(
					() => reject(new Error("timed out waiting for in-flight interview to close")),
					250,
				);
			}),
		]).finally(() => {
			if (guard) clearTimeout(guard);
		});

		assert.deepEqual(elicitationResult, { action: "decline" });
		assert.deepEqual(notifications, [{
			message: "Question expired before you answered - the form was closed and no answers were sent.",
			type: "warning",
		}]);
	});

	test("serverToolUseToToolCallLike preserves object input for extension tool_result routing", () => {
		const toolCall = serverToolUseToToolCallLike({
			id: "srv-1",
			name: "workflow_gate",
			input: { gateId: "Q3", verdict: "pass" },
		});

		assert.deepEqual(toolCall, {
			type: "toolCall",
			id: "srv-1",
			name: "workflow_gate",
			arguments: { gateId: "Q3", verdict: "pass" },
		});
	});

	test("serverToolUseToToolCallLike wraps non-object input under input key", () => {
		const toolCall = serverToolUseToToolCallLike({
			id: "srv-2",
			name: "workflow_gate",
			input: "raw-value",
		});

		assert.deepEqual(toolCall, {
			type: "toolCall",
			id: "srv-2",
			name: "workflow_gate",
			arguments: { input: "raw-value" },
		});
	});

	test("extractToolResultsFromSdkUserMessage maps tool_result content to tool payloads", () => {
		const message: SDKUserMessage = {
			type: "user",
			session_id: "sess-1",
			parent_tool_use_id: "tool-bash-1",
			message: {
				role: "user",
				content: [
					{
						type: "tool_result",
						tool_use_id: "tool-bash-1",
						content: "line 1\nline 2",
						is_error: false,
					},
				],
			},
		};

		const results = extractToolResultsFromSdkUserMessage(message);
		assert.deepEqual(results, [
			{
				toolUseId: "tool-bash-1",
				result: {
					content: [{ type: "text", text: "line 1\nline 2" }],
					// extractStructuredDetailsFromBlock returns undefined when no
					// structured payload exists, restoring the pre-#4477 nullable
					// contract (#4477 review feedback).
					details: undefined,
					isError: false,
				},
			},
		]);
	});

	test("extractToolResultsFromSdkUserMessage reads structuredContent as a sibling field (#4472)", () => {
		const message: SDKUserMessage = {
			type: "user",
			session_id: "sess-1",
			parent_tool_use_id: "tool-mcp-1",
			message: {
				role: "user",
				content: [
					{
						type: "mcp_tool_result",
						tool_use_id: "tool-mcp-1",
						content: [{ type: "text", text: "Gate Q3 result saved: verdict=pass" }],
						is_error: false,
						structuredContent: { gateId: "Q3", verdict: "pass" },
					} as unknown as Record<string, unknown>,
				],
			},
		};

		const results = extractToolResultsFromSdkUserMessage(message);
		assert.deepEqual(results[0].result.details, { gateId: "Q3", verdict: "pass" });
	});

	test("extractToolResultsFromSdkUserMessage reads structuredContent from a content sub-block (#4472)", () => {
		const message: SDKUserMessage = {
			type: "user",
			session_id: "sess-1",
			parent_tool_use_id: "tool-mcp-2",
			message: {
				role: "user",
				content: [
					{
						type: "mcp_tool_result",
						tool_use_id: "tool-mcp-2",
						content: [
							{ type: "text", text: "Gate Q4 result saved: verdict=flag" },
							{ type: "structuredContent", structuredContent: { gateId: "Q4", verdict: "flag" } },
						],
						is_error: false,
					} as unknown as Record<string, unknown>,
				],
			},
		};

		const results = extractToolResultsFromSdkUserMessage(message);
		assert.deepEqual(results[0].result.details, { gateId: "Q4", verdict: "flag" });
	});

	test("#4477 extractToolResultsFromSdkUserMessage does NOT leak structuredContent pseudo-blocks into visible content", () => {
		// Regression: when a content sub-block carries `type: "structuredContent"`,
		// it carries the structured payload (extracted separately into `details`)
		// and must NOT appear in the visible `content` array — otherwise the
		// renderer stringifies the JSON pseudo-block and shows it next to the
		// actual tool output. See PR #4477 review (post-fix-round).
		const message: SDKUserMessage = {
			type: "user",
			session_id: "sess-1",
			parent_tool_use_id: "tool-mcp-strip",
			message: {
				role: "user",
				content: [
					{
						type: "mcp_tool_result",
						tool_use_id: "tool-mcp-strip",
						content: [
							{ type: "text", text: "Gate Q5 result saved: verdict=pass" },
							{ type: "structuredContent", structuredContent: { gateId: "Q5", verdict: "pass" } },
							{ type: "text", text: "second visible line" },
							// snake_case variant — also a pseudo-block; also must be stripped
							{ type: "structured_content", structured_content: { extra: "data" } },
						],
						is_error: false,
					} as unknown as Record<string, unknown>,
				],
			},
		};

		const results = extractToolResultsFromSdkUserMessage(message);
		assert.equal(results.length, 1, "should extract one result");
		const result = results[0].result;

		// The structured payload IS extracted to `details`.
		assert.deepEqual(result.details, { gateId: "Q5", verdict: "pass" });

		// The visible content has the two text blocks but NEITHER pseudo-block.
		const visibleTexts = result.content.map((c: any) => c.text);
		assert.deepEqual(
			visibleTexts,
			["Gate Q5 result saved: verdict=pass", "second visible line"],
			"visible content must include only the two text blocks; both structuredContent variants must be stripped",
		);

		// Belt-and-suspenders: assert no rendered text shows the JSON serialization
		// of a pseudo-block. We don't check for bare keys like "gateId" or "verdict"
		// because those are legitimate words in the gate-result message text. The
		// regression signature would be a JSON-shaped substring that could only
		// appear via stringification.
		const allText = visibleTexts.join("\n");
		assert.ok(
			!allText.includes('"structuredContent"'),
			"rendered content must not include the pseudo-block type marker as JSON text",
		);
		assert.ok(
			!allText.includes('"structured_content"'),
			"rendered content must not include the snake_case pseudo-block type marker as JSON text",
		);
	});

	test("extractToolResultsFromSdkUserMessage accepts snake_case structured_content defensively (#4472)", () => {
		const message: SDKUserMessage = {
			type: "user",
			session_id: "sess-1",
			parent_tool_use_id: "tool-mcp-3",
			message: {
				role: "user",
				content: [
					{
						type: "mcp_tool_result",
						tool_use_id: "tool-mcp-3",
						content: [{ type: "text", text: "ok" }],
						structured_content: { operation: "save_gate_result" },
					} as unknown as Record<string, unknown>,
				],
			},
		};

		const results = extractToolResultsFromSdkUserMessage(message);
		assert.deepEqual(results[0].result.details, { operation: "save_gate_result" });
	});

	test("extractToolResultsFromSdkUserMessage falls back to tool_use_result", () => {
		const message: SDKUserMessage = {
			type: "user",
			session_id: "sess-1",
			parent_tool_use_id: "tool-read-1",
			message: { role: "user", content: [] },
			tool_use_result: {
				tool_use_id: "tool-read-1",
				content: "file contents",
				is_error: true,
			},
		};

		const results = extractToolResultsFromSdkUserMessage(message);
		assert.deepEqual(results, [
			{
				toolUseId: "tool-read-1",
				result: {
					content: [{ type: "text", text: "file contents" }],
					// undefined (not {}) per the restored nullable contract — see
					// the analogous assertion in the tool_result test above.
					details: undefined,
					isError: true,
				},
			},
		]);
	});

	test("#3027 extractToolResultsFromSdkUserMessage converts Anthropic base64 image blocks to pi image blocks", () => {
		// Regression: Claude Code's `Read` on an image file returns the standard
		// Anthropic shape `{type: "image", source: {type: "base64", media_type,
		// data}}`. That used to fall through to `JSON.stringify` and was stored
		// as a text block, re-inlining hundreds of thousands of base64
		// characters into every later prompt until the request exceeded the
		// context limit (#3027).
		const message: SDKUserMessage = {
			type: "user",
			session_id: "sess-1",
			parent_tool_use_id: "tool-read-img-1",
			message: {
				role: "user",
				content: [
					{
						type: "tool_result",
						tool_use_id: "tool-read-img-1",
						content: [
							{
								type: "image",
								source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" },
							},
						],
						is_error: false,
					},
				],
			},
		};

		const results = extractToolResultsFromSdkUserMessage(message);
		assert.equal(results.length, 1);
		assert.deepEqual(results[0].result.content, [
			{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
		]);

		// The regression signature: no text block may carry the stringified
		// image block (that is how the base64 payload re-entered the prompt).
		// `any` here: assert.deepEqual narrows the content array to the expected
		// literal type, hiding the optional `text` field.
		const asText = results[0].result.content
			.map((block: any) => block.type === "text" ? block.text : "")
			.join("\n");
		assert.ok(
			!asText.includes('"source"'),
			"image payload must not be stored as stringified text",
		);
	});

	test("#3027 Anthropic image tool results survive a session JSON round-trip as image blocks", () => {
		const message: SDKUserMessage = {
			type: "user",
			session_id: "sess-1",
			parent_tool_use_id: "tool-read-img-rt",
			message: {
				role: "user",
				content: [
					{
						type: "tool_result",
						tool_use_id: "tool-read-img-rt",
						content: [
							{
								type: "image",
								source: { type: "base64", media_type: "image/jpeg", data: "/9j/4AAQSkZJRg=" },
							},
						],
						is_error: false,
					},
				],
			},
		};

		const extracted = extractToolResultsFromSdkUserMessage(message);
		// Session persistence serializes the content blocks to JSONL and reads
		// them back; the block must still be an image after that round-trip.
		const persisted = JSON.parse(JSON.stringify(extracted[0].result.content));
		assert.deepEqual(persisted, [
			{ type: "image", data: "/9j/4AAQSkZJRg=", mimeType: "image/jpeg" },
		]);
	});

	test("#3027 non-base64 Anthropic image sources keep the stringified-text fallback", () => {
		// Only `source.type === "base64"` is convertible to the pi image shape;
		// every other source variant keeps the existing fallback behavior.
		const anthropicBlock = {
			type: "image",
			source: { type: "url", url: "https://example.com/img.png" },
		};
		const message: SDKUserMessage = {
			type: "user",
			session_id: "sess-1",
			parent_tool_use_id: "tool-read-img-2",
			message: {
				role: "user",
				content: [
					{
						type: "tool_result",
						tool_use_id: "tool-read-img-2",
						content: [anthropicBlock],
						is_error: false,
					},
				],
			},
		};

		const results = extractToolResultsFromSdkUserMessage(message);
		assert.deepEqual(results[0].result.content, [
			{ type: "text", text: JSON.stringify(anthropicBlock) },
		]);
	});

	test("buildFinalAssistantContent preserves intermediate tool calls with attached external results", () => {
		const finalContent = buildFinalAssistantContent({
			intermediateToolBlocks: [
				{
					type: "toolCall",
					id: "tool-bash-1",
					name: "bash",
					arguments: { command: "echo hi" },
				} as any,
			],
			pendingContent: [{ type: "text", text: "All done." }],
			toolResultsById: new Map([
				[
					"tool-bash-1",
					{
						content: [{ type: "text", text: "hi\n" }],
						details: { source: "claude-code" },
						isError: false,
					},
				],
			]),
		});

		assert.equal(finalContent[0]?.type, "toolCall");
		assert.deepEqual((finalContent[0] as any).externalResult, {
			content: [{ type: "text", text: "hi\n" }],
			details: { source: "claude-code" },
			isError: false,
		});
		assert.deepEqual(finalContent[1], { type: "text", text: "All done." });
	});

	test("buildFinalAssistantContent suppresses duplicate empty MCP tool-unavailable failures after same-turn success", () => {
		const finalContent = buildFinalAssistantContent({
			intermediateToolBlocks: [
				{
					type: "toolCall",
					id: "tool-empty-uat",
					name: "gsd_uat_exec",
					arguments: {},
					mcpServer: "gsd-workflow",
				} as any,
				{
					type: "toolCall",
					id: "tool-real-uat",
					name: "gsd_uat_exec",
					arguments: {
						milestoneId: "M004",
						sliceId: "S01",
						checkId: "S01-UAT-01-smoke",
						intent: "uat-runtime-check",
						script: "npx playwright test e2e/priority.spec.js --reporter=line",
					},
					mcpServer: "gsd-workflow",
				} as any,
			],
			pendingContent: [{ type: "text", text: "UAT S01 complete." }],
			toolResultsById: new Map([
				[
					"tool-empty-uat",
					{
						content: [{
							type: "text",
							text: "<tool_use_error>Error: No such tool available: mcp__gsd-workflow__gsd_uat_exec</tool_use_error>",
						}],
						isError: true,
					},
				],
				[
					"tool-real-uat",
					{
						content: [{ type: "text", text: "{\"operation\":\"gsd_uat_exec\",\"exit_code\":0}" }],
						isError: false,
					},
				],
			]),
		});

		assert.equal(finalContent.length, 2);
		assert.equal((finalContent[0] as any).id, "tool-real-uat");
		assert.deepEqual((finalContent[0] as any).externalResult, {
			content: [{ type: "text", text: "{\"operation\":\"gsd_uat_exec\",\"exit_code\":0}" }],
			isError: false,
		});
		assert.deepEqual(finalContent[1], { type: "text", text: "UAT S01 complete." });
	});

	test("buildFinalAssistantContent keeps lone MCP tool-unavailable failures", () => {
		const finalContent = buildFinalAssistantContent({
			intermediateToolBlocks: [
				{
					type: "toolCall",
					id: "tool-empty-uat",
					name: "gsd_uat_exec",
					arguments: {},
					mcpServer: "gsd-workflow",
				} as any,
			],
			toolResultsById: new Map([
				[
					"tool-empty-uat",
					{
						content: [{
							type: "text",
							text: "<tool_use_error>Error: No such tool available: mcp__gsd-workflow__gsd_uat_exec</tool_use_error>",
						}],
						isError: true,
					},
				],
			]),
		});

		assert.equal(finalContent.length, 1);
		assert.equal((finalContent[0] as any).id, "tool-empty-uat");
		assert.equal((finalContent[0] as any).externalResult.isError, true);
	});

	test("buildFinalAssistantContent keeps final-turn tool calls when result arrives without a synthetic user boundary", () => {
		const finalContent = buildFinalAssistantContent({
			intermediateToolBlocks: [],
			pendingContent: [
				{
					type: "toolCall",
					id: "tool-read-1",
					name: "read",
					arguments: { path: "README.md" },
				} as any,
				{ type: "text", text: "Read complete." },
			],
			toolResultsById: new Map([
				[
					"tool-read-1",
					{
						content: [{ type: "text", text: "file contents" }],
						details: { path: "README.md" },
						isError: false,
					},
				],
			]),
		});

		assert.equal(finalContent[0]?.type, "toolCall");
		assert.deepEqual((finalContent[0] as any).externalResult, {
			content: [{ type: "text", text: "file contents" }],
			details: { path: "README.md" },
			isError: false,
		});
		assert.deepEqual(finalContent[1], { type: "text", text: "Read complete." });
	});

	test("buildFinalAssistantContent keeps every prose segment across successive elicitation boundaries (#1284)", () => {
		// A multi-question /gsd discuss turn: [prose A][Q1][prose B][Q2][prose C].
		// Prose A and B are committed at synthetic-user boundaries (intermediate),
		// prose C is still in the builder (pending) when `result` arrives.
		const finalContent = buildFinalAssistantContent({
			intermediateToolBlocks: [
				{ type: "toolCall", id: "q1", name: "ask_user_questions", arguments: {} } as any,
				{ type: "toolCall", id: "q2", name: "ask_user_questions", arguments: {} } as any,
			],
			intermediateTextBlocks: [
				{ type: "text", text: "prose A" },
				{ type: "text", text: "prose B" },
			],
			pendingContent: [{ type: "text", text: "prose C" }],
			toolResultsById: new Map(),
		});

		const textBlocks = finalContent.filter((b) => b.type === "text").map((b) => (b as any).text);
		assert.deepEqual(textBlocks, ["prose A", "prose B", "prose C"]);
	});

	test("buildFinalAssistantContent does not duplicate the last prose when the turn ends on an elicitation (#1284)", () => {
		// [prose A][Q1][prose B][Q2] — builder was reset at the final boundary, so
		// pendingContent is empty and lastTextContent still holds "prose B".
		const finalContent = buildFinalAssistantContent({
			intermediateToolBlocks: [
				{ type: "toolCall", id: "q1", name: "ask_user_questions", arguments: {} } as any,
				{ type: "toolCall", id: "q2", name: "ask_user_questions", arguments: {} } as any,
			],
			intermediateTextBlocks: [
				{ type: "text", text: "prose A" },
				{ type: "text", text: "prose B" },
			],
			toolResultsById: new Map(),
			lastTextContent: "prose B",
		});

		const textBlocks = finalContent.filter((b) => b.type === "text").map((b) => (b as any).text);
		assert.deepEqual(textBlocks, ["prose A", "prose B"]);
	});

	test("buildFinalAssistantContent emits scalar fallback prose/thinking not captured in the accumulator", () => {
		// A non-streaming `assistant` SDK message sets lastText/lastThinkingContent
		// only (never pushed to intermediateTextBlocks). With pendingContent empty
		// and intermediate blocks present, the fallback must still be emitted.
		const finalContent = buildFinalAssistantContent({
			intermediateToolBlocks: [
				{ type: "toolCall", id: "q1", name: "ask_user_questions", arguments: {} } as any,
			],
			intermediateTextBlocks: [{ type: "text", text: "prose A" }],
			toolResultsById: new Map(),
			lastThinkingContent: "final thinking",
			lastTextContent: "final prose",
		});

		const textBlocks = finalContent.filter((b) => b.type === "text").map((b) => (b as any).text);
		const thinkingBlocks = finalContent.filter((b) => b.type === "thinking").map((b) => (b as any).thinking);
		assert.deepEqual(textBlocks, ["prose A", "final prose"]);
		assert.deepEqual(thinkingBlocks, ["final thinking"]);
	});
});

describe("claude-code-cli — Claude Fable 5 Opus-tier support", () => {
	test("Fable 5 is exposed in the Claude Code model picker list", () => {
		const fable = CLAUDE_CODE_MODELS.find((m) => m.id === "claude-fable-5");
		assert.ok(fable, "claude-fable-5 must appear in CLAUDE_CODE_MODELS");
		assert.equal(fable!.reasoning, true);
		assert.equal(fable!.contextWindow, 1_000_000);
		assert.equal(fable!.maxTokens, 128_000);
	});

	test("Fable 5 gets Opus-tier gates: xhigh effort, adaptive thinking, 1M-context beta", () => {
		const options = buildSdkOptions("claude-fable-5", "test prompt", undefined, { reasoning: "xhigh" });
		assert.equal(options.effort, "xhigh", "xhigh must pass through natively for Fable 5");
		assert.deepEqual(options.thinking, { type: "adaptive" }, "Fable 5 must use adaptive thinking");
		assert.ok(
			Array.isArray(options.betas) && (options.betas as string[]).includes("context-1m-2025-08-07"),
			"Fable 5 must enable the 1M-context beta",
		);
	});

	test("non-Opus models do not receive Fable 5's Opus-tier gates", () => {
		// Failure/contrast path: Haiku supports adaptive thinking but is not xhigh/1M-tier.
		const options = buildSdkOptions("claude-haiku-4-5", "test prompt", undefined, { reasoning: "xhigh" });
		assert.equal(options.effort, "high", "xhigh must clamp to high for non-Opus-tier models");
		assert.deepEqual(options.betas, [], "Haiku must not enable the 1M-context beta");
	});
});

// #2437 — catalog model metadata drives additive thinking checks: a catalog
// compat flag can enable adaptive thinking for ids the id-heuristic does not
// know yet, and a catalog thinkingLevelMap entry wins over the legacy effort map.
describe("stream-adapter — catalog model metadata (#2437)", () => {
	test("compat.forceAdaptiveThinking enables adaptive thinking for ids the heuristic does not know", () => {
		const options = buildSdkOptions(
			"claude-opus-9",
			"test prompt",
			undefined,
			{ reasoning: "high" },
			{ compat: { forceAdaptiveThinking: true }, thinkingLevelMap: { high: "high" } },
		);
		assert.equal(options.effort, "high", "catalog-backed model must map effort");
		assert.deepEqual(options.thinking, { type: "adaptive" }, "catalog compat must force adaptive thinking");
	});

	test("xhigh resolves via the catalog thinkingLevelMap over the legacy effort map", () => {
		const options = buildSdkOptions(
			"claude-opus-9",
			"test prompt",
			undefined,
			{ reasoning: "xhigh" },
			{ compat: { forceAdaptiveThinking: true }, thinkingLevelMap: { xhigh: "xhigh" } },
		);
		assert.equal(options.effort, "xhigh", "catalog thinkingLevelMap entry must win");
		assert.deepEqual(options.thinking, { type: "adaptive" });
	});

	test("legacy id-heuristic behavior is unchanged when no metadata is passed", () => {
		const options = buildSdkOptions("claude-opus-4-6", "test", undefined, { reasoning: "xhigh" });
		assert.equal(options.effort, "max", "legacy xhigh clamp for opus-4-6 must persist");
	});

	test("unknown id without catalog compat stays non-adaptive", () => {
		const options = buildSdkOptions("claude-opus-9", "test", undefined, { reasoning: "high" });
		assert.equal("effort" in options, false);
		assert.equal("thinking" in options, false);
	});

	test("streamViaClaudeCode forwards model metadata into the sdk options", async (t) => {
		const cwd = mkdtempSync(join(tmpdir(), "claude-sdk-metadata-"));
		t.after(() => rmSync(cwd, { recursive: true, force: true }));
		let capturedOptions: Record<string, unknown> | undefined;
		const stream = streamViaClaudeCode(
			{
				id: "claude-opus-9",
				compat: { forceAdaptiveThinking: true },
				thinkingLevelMap: { xhigh: "xhigh" },
			} as any,
			{ messages: [{ role: "user", content: "Hi." } as Message] },
			{
				cwd,
				reasoning: "xhigh",
				_skipWorkflowMcpPreflightForTest: true,
				async *_sdkQueryForTest(args: {
					prompt: string | AsyncIterable<unknown>;
					options?: Record<string, unknown>;
				}) {
					capturedOptions = args.options;
					yield makeSdkSuccessResult("ok");
				},
			} as any,
		);
		await stream.result();
		assert.equal(capturedOptions?.effort, "xhigh", "model metadata must reach the sdk effort option");
		assert.deepEqual(capturedOptions?.thinking, { type: "adaptive" });
	});

	test("metadata-only adaptive model with reasoning omitted still disables thinking explicitly", () => {
		const options = buildSdkOptions(
			"claude-opus-9",
			"test prompt",
			undefined,
			{},
			{ compat: { forceAdaptiveThinking: true }, thinkingLevelMap: { xhigh: "xhigh" } },
		);
		assert.equal("effort" in options, false, "no effort when reasoning is off");
		assert.deepEqual(options.thinking, { type: "disabled" }, "thinking must be explicitly disabled");
	});

	// #2500 — Sonnet 5.5 400s on thinking:{type:"disabled"}; its off switch is
	// {type:"between_tools"}, flagged via catalog compat.strictRequestParams.
	test("strict-param catalog model (Sonnet 5.5) maps thinking-off to between_tools and emits no rejected params", () => {
		const options = buildSdkOptions(
			"claude-sonnet-5-5",
			"test prompt",
			undefined,
			{},
			{
				compat: { forceAdaptiveThinking: true, strictRequestParams: true },
				thinkingLevelMap: { xhigh: "xhigh" },
			},
		);
		assert.equal("effort" in options, false, "no effort when reasoning is off");
		assert.deepEqual(
			options.thinking,
			{ type: "between_tools" },
			"Sonnet 5.5 rejects {type:\"disabled\"}; off must map to between_tools",
		);
		assert.equal("temperature" in options, false, "Sonnet 5.5 rejects temperature");
		assert.equal("top_p" in options, false, "Sonnet 5.5 rejects top_p");
		assert.equal("top_k" in options, false, "Sonnet 5.5 rejects top_k");
		assert.equal("tool_choice" in options, false, "Sonnet 5.5 rejects forced tool_choice");
	});

	test("non-strict adaptive model keeps the legacy disabled off switch", () => {
		const options = buildSdkOptions(
			"claude-opus-9",
			"test prompt",
			undefined,
			{},
			{
				compat: { forceAdaptiveThinking: true, strictRequestParams: false },
				thinkingLevelMap: { xhigh: "xhigh" },
			},
		);
		assert.deepEqual(options.thinking, { type: "disabled" }, "legacy models must keep {type:\"disabled\"}");
	});

	// #2645 — Fable 5 rejects {type:"disabled"} but still accepts forced
	// tool_choice, so it carries the granular thinkingOffMode flag instead of
	// the strictRequestParams umbrella.
	test("granular thinkingOffMode compat (Fable 5) maps thinking-off to between_tools", () => {
		const options = buildSdkOptions(
			"claude-fable-5",
			"test prompt",
			undefined,
			{},
			{
				compat: { forceAdaptiveThinking: true, thinkingOffMode: "between_tools", rejectsTemperature: true },
				thinkingLevelMap: { xhigh: "xhigh" },
			},
		);
		assert.equal("effort" in options, false, "no effort when reasoning is off");
		assert.deepEqual(
			options.thinking,
			{ type: "between_tools" },
			"Fable 5 rejects {type:\"disabled\"}; off must map to between_tools via thinkingOffMode",
		);
	});

	test("forceAdaptiveThinking: false does not disable the id-heuristic path (additive only)", () => {
		const options = buildSdkOptions(
			"claude-opus-4-6",
			"test prompt",
			undefined,
			{ reasoning: "high" },
			{ compat: { forceAdaptiveThinking: false } },
		);
		assert.equal(options.effort, "high", "heuristic-supported model must keep mapping effort");
		assert.deepEqual(options.thinking, { type: "adaptive" });
	});

	// #2701 — Haiku 5.5 is adaptive-thinking only (budget_tokens 400s); the id
	// heuristic must recognize it (dash and dotted spellings) so custom catalogs
	// without metadata still get adaptive thinking instead of a budget payload.
	test("haiku-5-5 is recognized as adaptive by the id heuristic (#2701)", () => {
		for (const modelId of ["claude-haiku-5-5", "claude-haiku-5.5"]) {
			const options = buildSdkOptions(
				modelId,
				"test prompt",
				undefined,
				{ reasoning: "high" },
				undefined,
			);
			assert.equal(options.effort, "high", `${modelId}: heuristic-supported model must map effort`);
			assert.deepEqual(options.thinking, { type: "adaptive" }, `${modelId}: adaptive thinking required`);
		}
	});

	test("missing, null, and non-effort thinkingLevelMap entries fall back to the legacy effort map", () => {
		const metadata = { compat: { forceAdaptiveThinking: true }, thinkingLevelMap: { xhigh: null, high: "off-the-scale" } };
		const nullMapped = buildSdkOptions("claude-opus-9", "test", undefined, { reasoning: "xhigh" }, metadata);
		assert.equal(nullMapped.effort, "high", "null catalog entry must fall through to the legacy map default");
		const invalidMapped = buildSdkOptions("claude-opus-9", "test", undefined, { reasoning: "high" }, metadata);
		assert.equal(invalidMapped.effort, "high", "non-effort catalog value must fall through to the legacy map");
		const unmapped = buildSdkOptions(
			"claude-opus-9",
			"test",
			undefined,
			{ reasoning: "medium" },
			{ compat: { forceAdaptiveThinking: true } },
		);
		assert.equal(unmapped.effort, "medium", "missing catalog entry must fall through to the legacy map");
	});
});

describe("stream-adapter — print bg wait ceiling (#1855)", () => {
	function withCeilingEnv(value: string | undefined): () => void {
		const previous = process.env[CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS_ENV];
		if (value === undefined) {
			delete process.env[CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS_ENV];
		} else {
			process.env[CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS_ENV] = value;
		}
		return () => {
			if (previous === undefined) {
				delete process.env[CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS_ENV];
			} else {
				process.env[CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS_ENV] = previous;
			}
		};
	}

	test("buildSdkOptions includes CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0 unless already set", () => {
		const restore = withCeilingEnv(undefined);
		try {
			const options = buildSdkOptions("claude-sonnet-4-20250514", "test prompt");
			const env = options.env as NodeJS.ProcessEnv | undefined;
			assert.equal(env?.[CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS_ENV], "0");
			assert.equal(typeof options.stderr, "function");
		} finally {
			restore();
		}
	});

	test("buildSdkOptions preserves an existing CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS", () => {
		const restore = withCeilingEnv("20000");
		try {
			const options = buildSdkOptions("claude-sonnet-4-20250514", "test prompt");
			const env = options.env as NodeJS.ProcessEnv | undefined;
			assert.equal(env?.[CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS_ENV], "20000");
		} finally {
			restore();
		}
	});

	test("buildSdkOptions stderr sink logs the CLI print wind-down warning", () => {
		const options = buildSdkOptions("claude-sonnet-4-20250514", "test prompt");
		const stderr = options.stderr as (data: unknown) => void;
		const warnings: string[] = [];
		const originalWarn = console.warn;
		console.warn = (...args: unknown[]) => {
			warnings.push(args.map(String).join(" "));
		};
		try {
			stderr("Background tasks still running after 600s; terminating.\nSet CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS=0 to wait indefinitely.\n");
			stderr("unrelated cli chatter\n");
			assert.equal(warnings.length, 1);
			assert.match(warnings[0]!, /\[claude-code\].*Background tasks still running after 600s/);
		} finally {
			console.warn = originalWarn;
		}
	});

	test("query options keep the print bg wait ceiling after observation-token injection", async () => {
		const restore = withCeilingEnv(undefined);
		const cwd = mkdtempSync(join(tmpdir(), "claude-sdk-bg-wait-"));
		let capturedEnv: NodeJS.ProcessEnv | undefined;
		let capturedStderr: unknown;
		try {
			const stream = streamViaClaudeCode(
				{ id: "claude-sonnet-4-6" } as any,
				{ messages: [{ role: "user", content: "Continue." } as Message] },
				{
					cwd,
					_skipWorkflowMcpPreflightForTest: true,
					async *_sdkQueryForTest(args: {
						prompt: string | AsyncIterable<unknown>;
						options?: Record<string, unknown>;
					}) {
						capturedEnv = args.options?.env as NodeJS.ProcessEnv | undefined;
						capturedStderr = args.options?.stderr;
						yield makeSdkSuccessResult("finished");
					},
				} as any,
			);
			await stream.result();
			assert.equal(capturedEnv?.[CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS_ENV], "0");
			assert.equal(typeof capturedStderr, "function");
		} finally {
			restore();
			rmSync(cwd, { recursive: true, force: true });
		}
	});
});

// #2365: gsd-pi always disallows Claude Code's native task tools — the workflow MCP owns task tracking.
const NATIVE_TASK_TOOLS_DISALLOWED = ["TaskCreate", "TaskUpdate", "TaskList", "TaskGet"];

describe("stream-adapter — native task tool gating (#2365)", () => {
	test("buildSdkOptions disallows Claude Code's native task tools for normal runs", () => {
		const options = buildSdkOptions("claude-sonnet-4-20250514", "test prompt");
		const disallowed = options.disallowedTools as string[];
		assert.ok(Array.isArray(disallowed), "disallowedTools must be an array");
		for (const toolName of NATIVE_TASK_TOOLS_DISALLOWED) {
			assert.ok(
				disallowed.includes(toolName),
				`${toolName} must be in disallowedTools — task tracking is owned by the workflow MCP (#2365)`,
			);
		}
	});
});

describe("stream-adapter — session persistence (#2859)", () => {
	test("buildSdkOptions enables persistSession by default", () => {
		const options = buildSdkOptions("claude-sonnet-4-20250514", "test prompt");
		assert.equal(options.persistSession, true, "persistSession must default to true");
	});

	test("buildSdkOptions loads user, project, and local settings so approved Claude Code config is active", () => {
		const options = buildSdkOptions("claude-sonnet-4-20250514", "test prompt");
		assert.deepEqual(options.settingSources, ["user", "project", "local"]);
	});

	test("buildSdkOptions sets model and prompt correctly", () => {
		const options = buildSdkOptions("claude-sonnet-4-20250514", "hello world");
		assert.equal(options.model, "claude-sonnet-4-20250514");
	});

	test("buildSdkOptions prefers explicit cwd over process cwd for local SDK execution", () => {
		const explicitCwd = "/tmp/gsd-session-root";
		const options = buildSdkOptions("claude-sonnet-4-20250514", "hello world", undefined, { cwd: explicitCwd });
		assert.equal(options.cwd, explicitCwd);
	});

	test("buildSdkOptions uses explicit cwd when auto-detecting workflow MCP launch config", () => {
		const explicitCwd = realpathSync(mkdtempSync(join(tmpdir(), "claude-sdk-cwd-")));
		const restore = setWorkflowMcpEnv({});
		try {
			delete process.env.GSD_WORKFLOW_MCP_COMMAND;
			delete process.env.GSD_WORKFLOW_MCP_NAME;
			delete process.env.GSD_WORKFLOW_MCP_ARGS;
			delete process.env.GSD_WORKFLOW_MCP_ENV;
			delete process.env.GSD_WORKFLOW_MCP_CWD;

			const options = buildSdkOptions("claude-sonnet-4-20250514", "hello world", undefined, { cwd: explicitCwd });
			const mcpServers = options.mcpServers as Record<string, any>;
			assert.equal(mcpServers["gsd-workflow"].cwd, explicitCwd);
			assert.equal(mcpServers["gsd-workflow"].env.GSD_WORKFLOW_PROJECT_ROOT, explicitCwd);
		} finally {
			restore();
			rmSync(explicitCwd, { recursive: true, force: true });
		}
	});

	test("autoInitClaudeCodeWorkflowMcp writes and approves project GSD MCP config", () => {
		const projectRoot = realpathSync(mkdtempSync(join(tmpdir(), "claude-sdk-auto-init-")));
		const restore = setWorkflowMcpEnv({
			GSD_WORKFLOW_MCP_COMMAND: "node",
			GSD_WORKFLOW_MCP_NAME: "gsd-workflow",
			GSD_WORKFLOW_MCP_ARGS: JSON.stringify(["server.js"]),
			GSD_WORKFLOW_MCP_CWD: projectRoot,
		});

		try {
			autoInitClaudeCodeWorkflowMcp(projectRoot);
			assert.equal(existsSync(join(projectRoot, ".mcp.json")), true);

			const settings = JSON.parse(readFileSync(join(projectRoot, ".claude", "settings.local.json"), "utf-8")) as {
				enabledMcpjsonServers?: string[];
			};
			assert.deepEqual(settings.enabledMcpjsonServers, ["gsd-workflow", "gsd-browser"]);
		} finally {
			restore();
			rmSync(projectRoot, { recursive: true, force: true });
		}
	});

	test("resolveClaudeCodeCwd falls back to process cwd when no stream cwd is provided", () => {
		assert.equal(resolveClaudeCodeCwd(), process.cwd());
		assert.equal(resolveClaudeCodeCwd({ cwd: "   " }), process.cwd());
	});

	test("resolveClaudeCodeCwd returns stream cwd when provided", () => {
		assert.equal(resolveClaudeCodeCwd({ cwd: "/tmp/current-session" }), "/tmp/current-session");
	});

	test("buildSdkOptions enables betas for sonnet models", () => {
		const sonnetOpts = buildSdkOptions("claude-sonnet-4-20250514", "test");
		assert.ok(
			Array.isArray(sonnetOpts.betas) && sonnetOpts.betas.length > 0,
			"sonnet models should have betas enabled",
		);

		const opusOpts = buildSdkOptions("claude-opus-4-20250514", "test");
		assert.ok(
			Array.isArray(opusOpts.betas) && opusOpts.betas.length === 0,
			"non-sonnet models should have empty betas",
		);
	});

	test("buildSdkOptions enables context-1m beta for opus-4-7 (#4348)", () => {
		const opts = buildSdkOptions("claude-opus-4-7", "test");
		assert.ok(
			Array.isArray(opts.betas) && opts.betas.includes("context-1m-2025-08-07"),
			"claude-opus-4-7 should have context-1m beta enabled for 1M token context window",
		);
	});

	test("buildSdkOptions maps reasoning to effort for adaptive Claude Code models (#3917)", () => {
		const options = buildSdkOptions("claude-sonnet-4-6", "test", undefined, { reasoning: "high" });
		assert.equal(options.effort, "high");
	});

	test("buildSdkOptions upgrades xhigh reasoning to max for opus 4.6 (#3917)", () => {
		const options = buildSdkOptions("claude-opus-4-6", "test", undefined, { reasoning: "xhigh" });
		assert.equal(options.effort, "max");
	});

	test("buildSdkOptions maps reasoning to effort for opus-4-7 (#4348)", () => {
		const options = buildSdkOptions("claude-opus-4-7", "test", undefined, { reasoning: "high" });
		assert.equal(options.effort, "high");
	});

	test("buildSdkOptions passes xhigh reasoning natively for opus-4-7 (#4348)", () => {
		const options = buildSdkOptions("claude-opus-4-7", "test", undefined, { reasoning: "xhigh" });
		assert.equal(options.effort, "xhigh");
	});

	test("buildSdkOptions enables context-1m beta for opus-4-8", () => {
		const opts = buildSdkOptions("claude-opus-4-8", "test");
		assert.ok(
			Array.isArray(opts.betas) && opts.betas.includes("context-1m-2025-08-07"),
			"claude-opus-4-8 should have context-1m beta enabled for 1M token context window",
		);
	});

	test("buildSdkOptions passes xhigh reasoning natively for opus-4-8", () => {
		const options = buildSdkOptions("claude-opus-4-8", "test", undefined, { reasoning: "xhigh" });
		assert.equal(options.effort, "xhigh");
	});

	test("buildSdkOptions omits effort when reasoning is undefined (#3917)", () => {
		const options = buildSdkOptions("claude-sonnet-4-6", "test");
		assert.equal("effort" in options, false);
	});

	test("buildSdkOptions omits effort for non-adaptive Claude models (#3917)", () => {
		const options = buildSdkOptions("claude-sonnet-4-20250514", "test", undefined, { reasoning: "high" });
		assert.equal("effort" in options, false);
	});

	// --- Bug fixes #4392: thinking field & model coverage ---

	test("buildSdkOptions sets thinking disabled when reasoning is undefined on adaptive model (#4392)", () => {
		// Bug C: thinkingLevel="off" means reasoning===undefined; SDK needs thinking:{type:"disabled"}
		const options = buildSdkOptions("claude-sonnet-4-6", "test", undefined, {});
		assert.deepEqual(
			(options as any).thinking,
			{ type: "disabled" },
			"thinking must be {type:'disabled'} when reasoning is undefined so SDK stops adaptive thinking",
		);
	});

	test("buildSdkOptions omits effort when reasoning is undefined (thinking disabled) (#4392)", () => {
		// Bug C corollary: no effort when thinking is off
		const options = buildSdkOptions("claude-sonnet-4-6", "test", undefined, {});
		assert.equal("effort" in options, false, "effort must not be set when reasoning is undefined");
	});

	test("buildSdkOptions sets thinking adaptive when reasoning is provided (#4392)", () => {
		// Bug B: when effort is set, thinking:{type:"adaptive"} must also be present
		const options = buildSdkOptions("claude-opus-4-6", "test", undefined, { reasoning: "high" });
		assert.deepEqual(
			(options as any).thinking,
			{ type: "adaptive" },
			"thinking must be {type:'adaptive'} alongside effort when reasoning is set",
		);
	});

	test("buildSdkOptions includes both effort and thinking.type=adaptive when reasoning is set (#4392)", () => {
		// Bug B: both fields must be present together
		const options = buildSdkOptions("claude-opus-4-6", "test", undefined, { reasoning: "high" });
		assert.equal(options.effort, "high", "effort must be set");
		assert.deepEqual((options as any).thinking, { type: "adaptive" }, "thinking must be adaptive");
	});

	test("buildSdkOptions maps reasoning to effort for sonnet-4-7 (modelSupportsAdaptiveThinking #4392)", () => {
		// Bug D: sonnet-4-7 was missing from modelSupportsAdaptiveThinking
		const options = buildSdkOptions("claude-sonnet-4-7", "test", undefined, { reasoning: "high" });
		assert.equal(options.effort, "high", "sonnet-4-7 must support adaptive thinking and map effort");
	});

	test("buildSdkOptions maps reasoning to effort for haiku-4-5 (modelSupportsAdaptiveThinking #4392)", () => {
		// Bug D: haiku-4-5 was missing from modelSupportsAdaptiveThinking
		const options = buildSdkOptions("claude-haiku-4-5", "test", undefined, { reasoning: "high" });
		assert.equal(options.effort, "high", "haiku-4-5 must support adaptive thinking and map effort");
	});

	test("buildSdkOptions maps reasoning to effort for sonnet-4.7 dot-form (modelSupportsAdaptiveThinking #4392)", () => {
		// Dot-form aliases (e.g. claude-sonnet-4.7) must also be recognised
		const options = buildSdkOptions("claude-sonnet-4.7", "test", undefined, { reasoning: "high" });
		assert.equal(options.effort, "high", "claude-sonnet-4.7 must support adaptive thinking and map effort");
	});

	test("buildSdkOptions maps reasoning to effort for haiku-4.5 dot-form (modelSupportsAdaptiveThinking #4392)", () => {
		// Dot-form aliases (e.g. claude-haiku-4.5) must also be recognised
		const options = buildSdkOptions("claude-haiku-4.5", "test", undefined, { reasoning: "high" });
		assert.equal(options.effort, "high", "claude-haiku-4.5 must support adaptive thinking and map effort");
	});

	test("buildSdkOptions does not set thinking field for non-adaptive model when reasoning is undefined (#4392)", () => {
		// Non-adaptive models (e.g. claude-sonnet-4-20250514) don't use the thinking API at all;
		// no thinking field should be set when reasoning is undefined
		const options = buildSdkOptions("claude-sonnet-4-20250514", "test", undefined, {});
		assert.equal("thinking" in options, false, "non-adaptive models must not receive a thinking field");
	});

	test("buildSdkOptions prefers workflow MCP question tools over native AskUserQuestion", () => {
		const restore = setWorkflowMcpEnv({
			GSD_WORKFLOW_MCP_COMMAND: "node",
			GSD_WORKFLOW_MCP_NAME: "gsd-workflow",
			GSD_WORKFLOW_MCP_ARGS: JSON.stringify(["packages/mcp-server/dist/cli.js"]),
			GSD_WORKFLOW_MCP_ENV: JSON.stringify({ GSD_CLI_PATH: "/tmp/gsd" }),
			GSD_WORKFLOW_MCP_CWD: "/tmp/project",
		});
		const originalCwd = process.cwd();
		const emptyDir = mkdtempSync(join(tmpdir(), "claude-mcp-inject-"));
		try {
			process.chdir(emptyDir);
			const options = buildSdkOptions("claude-sonnet-4-20250514", "test");
			const mcpServers = options.mcpServers as Record<string, any>;
			assert.ok(mcpServers?.["gsd-workflow"], "expected gsd-workflow server config");
			assert.ok(mcpServers?.["gsd-browser"], "expected gsd-browser server config");
			const srv = mcpServers["gsd-workflow"];
			assert.equal(srv.command, "node");
			assert.deepEqual(srv.args, ["packages/mcp-server/dist/cli.js"]);
			assert.equal(srv.cwd, "/tmp/project");
			assert.equal(srv.env.GSD_CLI_PATH, "/tmp/gsd");
			assert.equal(srv.env.GSD_PERSIST_WRITE_GATE_STATE, "1");
			assert.equal(srv.env.GSD_WORKFLOW_PROJECT_ROOT, "/tmp/project");
			assert.deepEqual(options.disallowedTools, [...NATIVE_TASK_TOOLS_DISALLOWED, "AskUserQuestion"]);
			assert.deepEqual(options.allowedTools, [
				"Read",
				"Write",
				"Edit",
				"Glob",
				"Grep",
				"Bash",
				"Agent",
				"WebFetch",
				"WebSearch",
				"mcp__gsd-workflow__*",
				"mcp__gsd-browser__*",
			]);
		} finally {
			process.chdir(originalCwd);
			rmSync(emptyDir, { recursive: true, force: true });
			restore();
		}
	});

	test("buildSdkOptions can disable workflow MCP ask_user_questions explicitly", () => {
		const restore = setWorkflowMcpEnv({
			GSD_WORKFLOW_MCP_COMMAND: "node",
			GSD_WORKFLOW_MCP_NAME: "gsd-workflow",
			GSD_WORKFLOW_MCP_ARGS: JSON.stringify(["packages/mcp-server/dist/cli.js"]),
			GSD_WORKFLOW_MCP_CWD: "/tmp/project",
			GSD_WORKFLOW_MCP_STRUCTURED_QUESTIONS: "0",
		});
		const originalCwd = process.cwd();
		const emptyDir = mkdtempSync(join(tmpdir(), "claude-mcp-ask-disabled-"));
		try {
			process.chdir(emptyDir);
			const options = buildSdkOptions("claude-sonnet-4-20250514", "test");
			assert.ok(
				(options.disallowedTools as string[]).includes("mcp__gsd-workflow__ask_user_questions"),
				"explicit opt-out must block the MCP question tool even when workflow wildcard is allowed",
			);
			assert.ok((options.disallowedTools as string[]).includes("AskUserQuestion"));
		} finally {
			process.chdir(originalCwd);
			rmSync(emptyDir, { recursive: true, force: true });
			restore();
		}
	});

	test("buildSdkOptions scopes run-uat to exact workflow MCP tools", () => {
		const restore = setWorkflowMcpEnv({
			GSD_WORKFLOW_MCP_COMMAND: "node",
			GSD_WORKFLOW_MCP_NAME: "gsd-workflow",
			GSD_WORKFLOW_MCP_ARGS: JSON.stringify(["packages/mcp-server/dist/cli.js"]),
			GSD_WORKFLOW_MCP_ENV: JSON.stringify({ GSD_CLI_PATH: "/tmp/gsd" }),
			GSD_WORKFLOW_MCP_CWD: "/tmp/project",
		});
		const originalCwd = process.cwd();
		const emptyDir = mkdtempSync(join(tmpdir(), "claude-mcp-uat-"));
		try {
			process.chdir(emptyDir);
			const options = buildSdkOptions("claude-sonnet-4-20250514", "test", undefined, { gsdPhase: "run-uat" });
			const allowedTools = options.allowedTools as string[];
			const disallowedTools = options.disallowedTools as string[];

			assert.deepEqual(allowedTools, [
				"Read",
				"Glob",
				"Grep",
				"mcp__gsd-workflow__gsd_uat_exec",
				"mcp__gsd-workflow__gsd_uat_result_save",
				"mcp__gsd-workflow__gsd_resume",
				"mcp__gsd-workflow__gsd_milestone_status",
				"mcp__gsd-workflow__gsd_journal_query",
				"mcp__gsd-browser__*",
			]);
			assert.ok(!allowedTools.includes("Bash"));
			assert.ok(!allowedTools.includes("Write"));
			assert.ok(!allowedTools.includes("Edit"));
			assert.ok(!allowedTools.includes("WebSearch"));
			assert.ok(!allowedTools.includes("mcp__gsd-workflow__*"));
			assert.ok(disallowedTools.includes("Bash"));
			assert.ok(disallowedTools.includes("Write"));
			assert.ok(disallowedTools.includes("Edit"));
			assert.ok(disallowedTools.includes("WebSearch"));
			assert.ok(disallowedTools.includes("mcp__gsd-workflow__gsd_exec"));
			assert.ok(disallowedTools.includes("mcp__gsd-workflow__gsd_summary_save"));
			assert.ok(disallowedTools.includes("mcp__gsd-workflow__gsd_save_gate_result"));
			assert.equal(options.strictMcpConfig, true);
			assert.deepEqual(options.settingSources, []);
			assert.ok((options.mcpServers as Record<string, unknown>)?.["gsd-workflow"]);
			assert.ok((options.mcpServers as Record<string, unknown>)?.["gsd-browser"]);
		} finally {
			process.chdir(originalCwd);
			rmSync(emptyDir, { recursive: true, force: true });
			restore();
		}
	});

	test("buildSdkOptions presents exact required workflow MCP tools for non-UAT GSD phases", () => {
		const restore = setWorkflowMcpEnv({
			GSD_WORKFLOW_MCP_COMMAND: "node",
			GSD_WORKFLOW_MCP_NAME: "gsd-workflow",
			GSD_WORKFLOW_MCP_ARGS: JSON.stringify(["packages/mcp-server/dist/cli.js"]),
			GSD_WORKFLOW_MCP_ENV: JSON.stringify({ GSD_CLI_PATH: "/tmp/gsd" }),
			GSD_WORKFLOW_MCP_CWD: "/tmp/project",
		});
		const originalCwd = process.cwd();
		const emptyDir = mkdtempSync(join(tmpdir(), "claude-mcp-plan-"));
		try {
			process.chdir(emptyDir);
			const options = buildSdkOptions("claude-sonnet-4-20250514", "test", undefined, { gsdPhase: "plan-milestone" });
			const allowedTools = options.allowedTools as string[];

			assert.ok(
				allowedTools.includes("mcp__gsd-workflow__gsd_plan_milestone"),
				"plan-milestone must expose exact planning tool",
			);
			assert.ok(
				allowedTools.includes("mcp__gsd-workflow__gsd_milestone_status"),
				"plan-milestone must expose exact milestone status helper before ToolSearch is needed",
			);
			assert.ok(
				!allowedTools.includes("mcp__gsd-workflow__*"),
				"strict GSD phases must not rely on a workflow wildcard that can mask missing exact tools",
			);
			assert.ok((options.disallowedTools as string[]).includes("AskUserQuestion"));
			assert.equal(options.strictMcpConfig, true);
			assert.ok((options.mcpServers as Record<string, unknown>)?.["gsd-workflow"]);
		} finally {
			process.chdir(originalCwd);
			rmSync(emptyDir, { recursive: true, force: true });
			restore();
		}
	});

	test("buildSdkOptions leaves ToolSearch available for complete-milestone workflow MCP hydration", () => {
		const restore = setWorkflowMcpEnv({
			GSD_WORKFLOW_MCP_COMMAND: "node",
			GSD_WORKFLOW_MCP_NAME: "gsd-workflow",
			GSD_WORKFLOW_MCP_ARGS: JSON.stringify(["packages/mcp-server/dist/cli.js"]),
			GSD_WORKFLOW_MCP_ENV: JSON.stringify({ GSD_CLI_PATH: "/tmp/gsd" }),
			GSD_WORKFLOW_MCP_CWD: "/tmp/project",
		});
		const originalCwd = process.cwd();
		const emptyDir = mkdtempSync(join(tmpdir(), "claude-mcp-complete-milestone-"));
		try {
			process.chdir(emptyDir);
			const options = buildSdkOptions("claude-sonnet-4-20250514", "test", undefined, { gsdPhase: "complete-milestone" });
			const disallowedTools = options.disallowedTools as string[];

			assert.ok(!disallowedTools.includes("ToolSearch"));
			assert.ok(disallowedTools.includes("Skill"));
			assert.ok(disallowedTools.includes("AskUserQuestion"));
			assert.equal(options.strictMcpConfig, true);
		} finally {
			process.chdir(originalCwd);
			rmSync(emptyDir, { recursive: true, force: true });
			restore();
		}
	});

	test("buildSdkOptions scopes complete-slice away from native write and shell tools", () => {
		const restore = setWorkflowMcpEnv({
			GSD_WORKFLOW_MCP_COMMAND: "node",
			GSD_WORKFLOW_MCP_NAME: "gsd-workflow",
			GSD_WORKFLOW_MCP_ARGS: JSON.stringify(["packages/mcp-server/dist/cli.js"]),
			GSD_WORKFLOW_MCP_ENV: JSON.stringify({ GSD_CLI_PATH: "/tmp/gsd" }),
			GSD_WORKFLOW_MCP_CWD: "/tmp/project",
		});
		const originalCwd = process.cwd();
		const emptyDir = mkdtempSync(join(tmpdir(), "claude-mcp-complete-slice-"));
		try {
			process.chdir(emptyDir);
			const options = buildSdkOptions("claude-sonnet-4-20250514", "test", undefined, { gsdPhase: "complete-slice" });
			const allowedTools = options.allowedTools as string[];

			assert.ok(allowedTools.includes("Read"));
			assert.ok(allowedTools.includes("Glob"));
			assert.ok(allowedTools.includes("Grep"));
			assert.ok(allowedTools.includes("mcp__gsd-workflow__gsd_exec"));
			assert.ok(allowedTools.includes("mcp__gsd-workflow__gsd_slice_complete"));
			assert.ok(!allowedTools.includes("Bash"));
			assert.ok(!allowedTools.includes("Write"));
			assert.ok(!allowedTools.includes("Edit"));
			assert.ok(!allowedTools.includes("mcp__gsd-workflow__*"));
		} finally {
			process.chdir(originalCwd);
			rmSync(emptyDir, { recursive: true, force: true });
			restore();
		}
	});

	test("buildSdkOptions blocks native Skill tool during GSD phases", () => {
		const restore = setWorkflowMcpEnv({
			GSD_WORKFLOW_MCP_COMMAND: "node",
			GSD_WORKFLOW_MCP_NAME: "gsd-workflow",
			GSD_WORKFLOW_MCP_ARGS: JSON.stringify(["packages/mcp-server/dist/cli.js"]),
			GSD_WORKFLOW_MCP_ENV: JSON.stringify({ GSD_CLI_PATH: "/tmp/gsd" }),
			GSD_WORKFLOW_MCP_CWD: "/tmp/project",
		});
		const originalCwd = process.cwd();
		const emptyDir = mkdtempSync(join(tmpdir(), "claude-mcp-no-native-skill-"));
		try {
			process.chdir(emptyDir);
			const options = buildSdkOptions("claude-sonnet-4-20250514", "test", undefined, { gsdPhase: "complete-slice" });
			const allowedTools = options.allowedTools as string[];
			const disallowedTools = options.disallowedTools as string[];

			assert.ok(!allowedTools.includes("Skill"));
			assert.ok(disallowedTools.includes("Skill"));
		} finally {
			process.chdir(originalCwd);
			rmSync(emptyDir, { recursive: true, force: true });
			restore();
		}
	});

	test("buildSdkOptions presents every unit's required workflow MCP tools", () => {
		const restore = setWorkflowMcpEnv({
			GSD_WORKFLOW_MCP_COMMAND: "node",
			GSD_WORKFLOW_MCP_NAME: "gsd-workflow",
			GSD_WORKFLOW_MCP_ARGS: JSON.stringify(["packages/mcp-server/dist/cli.js"]),
			GSD_WORKFLOW_MCP_CWD: "/tmp/project",
		});
		const originalCwd = process.cwd();
		const emptyDir = mkdtempSync(join(tmpdir(), "claude-mcp-all-units-"));
		try {
			process.chdir(emptyDir);
			for (const [unitType, contract] of Object.entries(UNIT_TOOL_CONTRACTS)) {
				const requiredTools = contract.requiredWorkflowTools.filter(
					(tool) => tool.startsWith("gsd_") || tool === "ask_user_questions",
				);
				if (requiredTools.length === 0) continue;

				const options = buildSdkOptions("claude-sonnet-4-20250514", "test", undefined, { gsdPhase: unitType });
				const allowedTools = options.allowedTools as string[];
				for (const toolName of requiredTools) {
					assert.ok(
						allowedTools.includes(`mcp__gsd-workflow__${toolName}`) || allowedTools.includes("mcp__gsd-workflow__*"),
						`${unitType} must allow ${toolName}; allowed=${JSON.stringify(allowedTools)}`,
					);
				}
			}
		} finally {
			process.chdir(originalCwd);
			rmSync(emptyDir, { recursive: true, force: true });
			restore();
		}
	});

	test("inferGsdPhaseFromContext recognizes non-UAT unit prompts", () => {
		const context = {
			messages: [
				{ role: "user", content: "## UNIT: Plan Milestone M002 (\"Plan by Priority\")" },
			],
		} as Context;

		assert.equal(inferGsdPhaseFromContext(context), "plan-milestone");
	});

	test("inferGsdPhaseFromContext recognizes the refine-slice UNIT header", () => {
		const refineSlice = {
			messages: [{ role: "user", content: "## UNIT: Refine Slice S001 (\"Auth\") - Milestone M001" }],
		} as Context;

		assert.equal(inferGsdPhaseFromContext(refineSlice), "refine-slice");
	});

	test("inferGsdPhaseFromContext ignores bare phase slugs and prose (only the UNIT header counts)", () => {
		// Prose mentioning a phase must NOT classify the turn — this was the leak
		// that stripped tools the moment a user said "slice" or "UAT".
		const prose = {
			messages: [{ role: "user", content: "Can you discuss the slice S001 and then run UAT for me?" }],
		} as Context;
		const bareSlug = {
			messages: [{ role: "user", content: "I edited e2e/m039-s05-comparison-legibility.spec.ts (plan-slice, run-uat)" }],
		} as Context;

		assert.equal(inferGsdPhaseFromContext(prose), undefined);
		assert.equal(inferGsdPhaseFromContext(bareSlug), undefined);
	});

	test("inferGsdPhaseFromContext does not match a UNIT header buried in scrollback", () => {
		// A UNIT header from a prior turn (e.g. a SUMMARY the agent read) must not
		// re-classify later ad-hoc turns. Only the system prompt + latest user
		// message are scanned.
		const context = {
			messages: [
				{ role: "user", content: "## UNIT: Run UAT — M001/S001" },
				{ role: "assistant", content: "Done." },
				{ role: "user", content: "Thanks, now what files changed?" },
			],
		} as Context;

		assert.equal(inferGsdPhaseFromContext(context), undefined);
	});

	test("resolveGsdPhaseForSdk prefers guided unit context over prompt inference", () => {
		const projectRoot = "/tmp/gsd-guided-phase-project";
		clearGuidedUnitContext();
		setGuidedUnitContext(projectRoot, "discuss-slice");
		try {
			const context = {
				messages: [{ role: "user", content: "Generic workflow task with no phase slug." }],
			} as Context;
			assert.equal(resolveGsdPhaseForSdk(context, projectRoot), "discuss-slice");
		} finally {
			clearGuidedUnitContext(projectRoot);
		}
	});

	test("resolveGsdPhaseForSdk matches guided context across milestone worktrees", () => {
		const projectRoot = "/tmp/gsd-guided-phase-root";
		const worktreeRoot = `${projectRoot}/.gsd/worktrees/m001-wt`;
		clearGuidedUnitContext();
		setGuidedUnitContext(worktreeRoot, "refine-slice");
		try {
			const context = { messages: [{ role: "user", content: "No UNIT header here." }] } as Context;
			assert.equal(resolveGsdPhaseForSdk(context, projectRoot), "refine-slice");
		} finally {
			clearGuidedUnitContext(worktreeRoot);
		}
	});

	test("resolveGsdPhaseForSdk returns undefined for ad-hoc turns (no guided context, auto inactive)", () => {
		// The core bug: an ad-hoc turn must keep the full tool surface even when
		// its text contains a UNIT header (e.g. pasted from a prior unit). No
		// guided context + auto inactive => no phase, no preflight, no stripping.
		clearGuidedUnitContext();
		_setAutoActiveForTest(false);
		try {
			const context = {
				messages: [{ role: "user", content: "## UNIT: Run UAT — M001/S001 (pasted from earlier)" }],
			} as Context;
			assert.equal(resolveGsdPhaseForSdk(context, "/tmp/unrelated-project"), undefined);
		} finally {
			_setAutoActiveForTest(false);
		}
	});

	test("resolveGsdPhaseForSdk uses the authoritative auto currentUnit, even with no UNIT header in the prompt", () => {
		// gate-evaluate / validate-milestone dispatch prompts have no `UNIT:`
		// header, so header inference alone would drop their phase (and their
		// workflow-MCP preflight). The dispatched unit type is authoritative.
		clearGuidedUnitContext();
		_setAutoActiveForTest(true);
		autoSession.currentUnit = { type: "gate-evaluate", id: "M001/S001", startedAt: 0, workspaceRoot: "/tmp/p" } as never;
		try {
			const context = {
				messages: [{ role: "user", content: "Quality Gate Evaluation — Parallel Dispatch. Call gsd_save_gate_result." }],
			} as Context;
			assert.equal(resolveGsdPhaseForSdk(context, "/tmp/p"), "gate-evaluate");
		} finally {
			autoSession.currentUnit = null;
			_setAutoActiveForTest(false);
		}
	});

	test("resolveGsdPhaseForSdk ignores hook/* pseudo-units from currentUnit", () => {
		clearGuidedUnitContext();
		_setAutoActiveForTest(true);
		autoSession.currentUnit = { type: "hook/agent-end", id: "x", startedAt: 0, workspaceRoot: "/tmp/p" } as never;
		try {
			const context = { messages: [{ role: "user", content: "no phase here" }] } as Context;
			assert.equal(resolveGsdPhaseForSdk(context, "/tmp/p"), undefined);
		} finally {
			autoSession.currentUnit = null;
			_setAutoActiveForTest(false);
		}
	});

	test("resolveGsdPhaseForSdk infers from the UNIT header only while auto-mode is active and no currentUnit is recorded", () => {
		// Last-resort fallback: auto running but currentUnit unexpectedly absent.
		// Classifies from the `UNIT:` dispatch header only.
		clearGuidedUnitContext();
		_setAutoActiveForTest(true);
		autoSession.currentUnit = null;
		try {
			const context = {
				messages: [{ role: "user", content: "## UNIT: Run UAT — M001/S001" }],
			} as Context;
			assert.equal(resolveGsdPhaseForSdk(context, "/tmp/unrelated-project"), "run-uat");
		} finally {
			_setAutoActiveForTest(false);
		}
	});

	test("buildSdkOptions presents ask_user_questions for discuss phases", () => {
		const restore = setWorkflowMcpEnv({
			GSD_WORKFLOW_MCP_COMMAND: "node",
			GSD_WORKFLOW_MCP_NAME: "gsd-workflow",
			GSD_WORKFLOW_MCP_ARGS: JSON.stringify(["packages/mcp-server/dist/cli.js"]),
			GSD_WORKFLOW_MCP_ENV: JSON.stringify({ GSD_CLI_PATH: "/tmp/gsd" }),
			GSD_WORKFLOW_MCP_CWD: "/tmp/project",
		});
		const originalCwd = process.cwd();
		const emptyDir = mkdtempSync(join(tmpdir(), "claude-mcp-discuss-"));
		try {
			process.chdir(emptyDir);
			const options = buildSdkOptions("claude-sonnet-4-20250514", "test", undefined, { gsdPhase: "discuss-milestone" });
			const allowedTools = options.allowedTools as string[];
			const disallowedTools = options.disallowedTools as string[];

			assert.ok(
				allowedTools.includes("mcp__gsd-workflow__ask_user_questions"),
				"discuss phases must expose the exact workflow MCP question tool",
			);
			assert.ok(disallowedTools.includes("AskUserQuestion"));
			assert.ok(
				!disallowedTools.includes("mcp__gsd-workflow__ask_user_questions"),
				"workflow MCP ask_user_questions should remain enabled by default",
			);
		} finally {
			process.chdir(originalCwd);
			rmSync(emptyDir, { recursive: true, force: true });
			restore();
		}
	});

	test("buildSdkOptions prefers custom workflow MCP question tools over native AskUserQuestion", () => {
		const restore = setWorkflowMcpEnv({
			GSD_WORKFLOW_MCP_COMMAND: "node",
			GSD_WORKFLOW_MCP_NAME: "custom-workflow",
			GSD_WORKFLOW_MCP_ARGS: JSON.stringify(["packages/mcp-server/dist/cli.js"]),
			GSD_WORKFLOW_MCP_ENV: JSON.stringify({ GSD_CLI_PATH: "/tmp/gsd" }),
			GSD_WORKFLOW_MCP_CWD: "/tmp/project",
		});
		const originalCwd = process.cwd();
		const emptyDir = mkdtempSync(join(tmpdir(), "claude-mcp-custom-inject-"));
		try {
			process.chdir(emptyDir);

			const options = buildSdkOptions("claude-sonnet-4-20250514", "test");
			const mcpServers = options.mcpServers as Record<string, any>;
			assert.ok(mcpServers?.["custom-workflow"], "expected custom workflow server config");
			assert.ok(mcpServers?.["gsd-browser"], "expected gsd-browser server config");
			assert.deepEqual(options.disallowedTools, [...NATIVE_TASK_TOOLS_DISALLOWED, "AskUserQuestion"]);
			assert.deepEqual(options.allowedTools, [
				"Read",
				"Write",
				"Edit",
				"Glob",
				"Grep",
				"Bash",
				"Agent",
				"WebFetch",
				"WebSearch",
				"mcp__custom-workflow__*",
				"mcp__gsd-browser__*",
			]);
		} finally {
			process.chdir(originalCwd);
			rmSync(emptyDir, { recursive: true, force: true });
			restore();
		}
	});

	test("buildSdkOptions auto-discovers bundled MCP server even without env hints", () => {
		// Use setWorkflowMcpEnv with no values to save current state;
		// restore() in finally will put it back correctly (including
		// deleting any keys that started as undefined — the #4808 bug
		// the naive `process.env.X = prev.X` pattern introduced).
		const restore = setWorkflowMcpEnv({});
		try {
			delete process.env.GSD_WORKFLOW_MCP_COMMAND;
			delete process.env.GSD_WORKFLOW_MCP_NAME;
			delete process.env.GSD_WORKFLOW_MCP_ARGS;
			delete process.env.GSD_WORKFLOW_MCP_ENV;
			delete process.env.GSD_WORKFLOW_MCP_CWD;

			const originalCwd = process.cwd();
			const emptyDir = mkdtempSync(join(tmpdir(), "claude-mcp-none-"));
			process.chdir(emptyDir);
			const options = buildSdkOptions("claude-sonnet-4-20250514", "test");
			process.chdir(originalCwd);
			// The bundled CLI may or may not be discoverable depending on
			// whether the build output exists relative to import.meta.url.
			// Either outcome is valid — the key invariant is no crash.
			const mcpServers = (options as any).mcpServers;
			if (mcpServers) {
				assert.ok(mcpServers["gsd-workflow"], "if present, must include gsd-workflow");
				assert.ok(mcpServers["gsd-browser"], "if present, must include gsd-browser");
				assert.deepEqual((options as any).disallowedTools, [...NATIVE_TASK_TOOLS_DISALLOWED, "AskUserQuestion"]);
			} else {
				assert.deepEqual((options as any).disallowedTools, [...NATIVE_TASK_TOOLS_DISALLOWED, "ToolSearch"]);
			}
			rmSync(emptyDir, { recursive: true, force: true });
		} finally {
			restore();
		}
	});

	test("buildSdkOptions takes the workflow MCP server from the installed package", () => {
		// GSD_CLI_PATH isn't in WORKFLOW_MCP_ENV_KEYS, so save+restore it
		// manually around setWorkflowMcpEnv which handles the MCP keys.
		const prevCliPath = process.env.GSD_CLI_PATH;
		const restore = setWorkflowMcpEnv({});
		const originalCwd = process.cwd();
		const repoDir = mkdtempSync(join(tmpdir(), "claude-mcp-detect-"));
		try {
			delete process.env.GSD_WORKFLOW_MCP_COMMAND;
			delete process.env.GSD_WORKFLOW_MCP_NAME;
			delete process.env.GSD_WORKFLOW_MCP_ARGS;
			delete process.env.GSD_WORKFLOW_MCP_ENV;
			delete process.env.GSD_WORKFLOW_MCP_CWD;
			process.env.GSD_CLI_PATH = "/tmp/gsd";

			const distDir = join(repoDir, "packages", "mcp-server", "dist");
			mkdirSync(distDir, { recursive: true });
			writeFileSync(join(distDir, "cli.js"), "#!/usr/bin/env node\n");
			process.chdir(repoDir);
			const resolvedRepoDir = realpathSync(repoDir);

			const options = buildSdkOptions("claude-sonnet-4-20250514", "test");
			const mcpServers = options.mcpServers as Record<string, any>;
			assert.ok(mcpServers?.["gsd-workflow"], "expected gsd-workflow server config");
			assert.ok(mcpServers?.["gsd-browser"], "expected gsd-browser server config");
			const srv = mcpServers["gsd-workflow"];
			assert.equal(srv.command, stableNodeExecPath());
			assert.match(srv.args[0], /packages[\/\\]mcp-server[\/\\](dist[\/\\]cli\.js|src[\/\\]cli\.ts)$/);
			assert.notEqual(realpathSync(srv.args[0]), realpathSync(join(distDir, "cli.js")));
			assert.equal(srv.cwd, resolvedRepoDir);
			assert.equal(srv.env.GSD_CLI_PATH, "/tmp/gsd");
			assert.equal(srv.env.GSD_PERSIST_WRITE_GATE_STATE, "1");
			assert.equal(srv.env.GSD_WORKFLOW_PROJECT_ROOT, resolvedRepoDir);
			assert.deepEqual(options.disallowedTools, [...NATIVE_TASK_TOOLS_DISALLOWED, "AskUserQuestion"]);
		} finally {
			process.chdir(originalCwd);
			rmSync(repoDir, { recursive: true, force: true });
			restore();
			// GSD_CLI_PATH isn't in setWorkflowMcpEnv's scope — restore it here.
			if (prevCliPath === undefined) {
				delete process.env.GSD_CLI_PATH;
			} else {
				process.env.GSD_CLI_PATH = prevCliPath;
			}
		}
	});

	test("buildSdkOptions discovers project .mcp.json when session cwd is a milestone worktree", () => {
		const restore = setWorkflowMcpEnv({
			GSD_WORKFLOW_MCP_COMMAND: "node",
			GSD_WORKFLOW_MCP_NAME: "gsd-workflow",
			GSD_WORKFLOW_MCP_ARGS: JSON.stringify(["packages/mcp-server/dist/cli.js"]),
			GSD_WORKFLOW_MCP_ENV: JSON.stringify({ GSD_CLI_PATH: "/tmp/gsd" }),
		});
		const originalCwd = process.cwd();
		const projectDir = mkdtempSync(join(tmpdir(), "claude-mcp-worktree-"));
		const worktreeDir = join(projectDir, ".gsd", "worktrees", "M002-test");
		try {
			mkdirSync(worktreeDir, { recursive: true });
			writeFileSync(
				join(projectDir, ".mcp.json"),
				JSON.stringify({ mcpServers: { "gsd-workflow": { command: "node", args: ["cli.js"] } } }),
			);
			process.chdir(projectDir);
			const options = buildSdkOptions("claude-sonnet-4-20250514", "test", undefined, { cwd: worktreeDir });
			const mcpServers = options.mcpServers as Record<string, any>;
			assert.deepEqual(Object.keys(mcpServers), ["gsd-browser"], "should inject only browser when project root already declares workflow MCP");
			const allowedTools = options.allowedTools as string[];
			assert.ok(allowedTools.includes("mcp__gsd-workflow__*"), "worktree cwd must still allow workflow MCP tools from project config");
			assert.ok(allowedTools.includes("mcp__gsd-browser__*"), "worktree cwd must allow default browser MCP tools");
		} finally {
			process.chdir(originalCwd);
			rmSync(projectDir, { recursive: true, force: true });
			restore();
		}
	});

	test("buildSdkOptions uses GSD's own workflow MCP for GSD phases when project .mcp.json declares one", () => {
		const restore = setWorkflowMcpEnv({
			GSD_WORKFLOW_MCP_COMMAND: "node",
			GSD_WORKFLOW_MCP_NAME: "gsd-workflow",
			GSD_WORKFLOW_MCP_ARGS: JSON.stringify(["packages/mcp-server/dist/cli.js"]),
			GSD_WORKFLOW_MCP_ENV: JSON.stringify({ GSD_CLI_PATH: "/tmp/gsd" }),
			GSD_WORKFLOW_MCP_CWD: "/tmp/project",
		});
		const originalCwd = process.cwd();
		const projectDir = mkdtempSync(join(tmpdir(), "claude-mcp-inline-project-"));
		try {
			writeFileSync(
				join(projectDir, ".mcp.json"),
				JSON.stringify({ mcpServers: { "gsd-workflow": { command: "node", args: ["old-cli.js"] }, "other-mcp": { command: "npx", args: ["other"] } } }),
			);
			process.chdir(projectDir);
			const options = buildSdkOptions("claude-sonnet-4-20250514", "test", undefined, { gsdPhase: "plan-milestone" });

			assert.equal(options.strictMcpConfig, true);
			assert.deepEqual(options.settingSources, []);
			const mcpServers = options.mcpServers as Record<string, any>;
			assert.deepEqual(Object.keys(mcpServers), ["gsd-workflow"]);
			assert.deepEqual(mcpServers["gsd-workflow"].args, ["packages/mcp-server/dist/cli.js"]);
			const allowedTools = options.allowedTools as string[];
			assert.ok(allowedTools.includes("mcp__gsd-workflow__gsd_plan_milestone"));
			assert.ok(allowedTools.includes("mcp__gsd-workflow__gsd_milestone_status"));
			assert.ok(!allowedTools.includes("mcp__gsd-workflow__*"));
		} finally {
			process.chdir(originalCwd);
			rmSync(projectDir, { recursive: true, force: true });
			restore();
		}
	});

	test("buildSdkOptions does not inject workflow MCP when already declared in project .mcp.json outside GSD phases", () => {
		const restore = setWorkflowMcpEnv({
			GSD_WORKFLOW_MCP_COMMAND: "node",
			GSD_WORKFLOW_MCP_NAME: "gsd-workflow",
			GSD_WORKFLOW_MCP_ARGS: JSON.stringify(["packages/mcp-server/dist/cli.js"]),
			GSD_WORKFLOW_MCP_ENV: JSON.stringify({ GSD_CLI_PATH: "/tmp/gsd" }),
			GSD_WORKFLOW_MCP_CWD: "/tmp/project",
		});
		const originalCwd = process.cwd();
		const projectDir = mkdtempSync(join(tmpdir(), "claude-mcp-dup-"));
		try {
			// Simulate a project that already has gsd-workflow in its .mcp.json
			writeFileSync(
				join(projectDir, ".mcp.json"),
				JSON.stringify({ mcpServers: { "gsd-workflow": { command: "node", args: ["old-cli.js"] }, "other-mcp": { command: "npx", args: ["other"] } } }),
			);
			process.chdir(projectDir);
			const options = buildSdkOptions("claude-sonnet-4-20250514", "test");
			// Should NOT inject gsd-workflow via mcpServers (project already has it)
			const mcpServers = options.mcpServers as Record<string, any>;
			assert.deepEqual(Object.keys(mcpServers), ["gsd-browser"], "mcpServers should inject only browser when workflow already in .mcp.json");
			// But allowedTools should still include the workflow pattern
			const allowedTools = options.allowedTools as string[];
			assert.ok(allowedTools.includes("mcp__gsd-workflow__*"), "allowedTools must include workflow pattern even when not injected");
			assert.ok(allowedTools.includes("mcp__gsd-browser__*"), "allowedTools must include browser pattern for default UAT");
			// AskUserQuestion should be disallowed (workflow is available via project config)
			const disallowedTools = options.disallowedTools as string[];
			assert.ok(disallowedTools.includes("AskUserQuestion"), "AskUserQuestion should be suppressed when workflow is available");
		} finally {
			process.chdir(originalCwd);
			rmSync(projectDir, { recursive: true, force: true });
			restore();
		}
	});

	test("buildSdkOptions uses project-declared custom workflow MCP namespace outside GSD phases", () => {
		const restore = setWorkflowMcpEnv({
			GSD_WORKFLOW_MCP_COMMAND: "node",
			GSD_WORKFLOW_MCP_NAME: "gsd-workflow",
			GSD_WORKFLOW_MCP_ARGS: JSON.stringify(["packages/mcp-server/dist/cli.js"]),
			GSD_WORKFLOW_MCP_ENV: JSON.stringify({ GSD_CLI_PATH: "/tmp/gsd" }),
			GSD_WORKFLOW_MCP_CWD: "/tmp/project",
		});
		const originalCwd = process.cwd();
		const projectDir = mkdtempSync(join(tmpdir(), "claude-mcp-custom-project-"));
		try {
			writeFileSync(
				join(projectDir, ".mcp.json"),
				JSON.stringify({
					mcpServers: {
						"custom-workflow": {
							command: "node",
							args: ["custom-cli.js"],
							env: { GSD_WORKFLOW_PROJECT_ROOT: projectDir },
						},
					},
				}),
			);
			process.chdir(projectDir);
			const options = buildSdkOptions("claude-sonnet-4-20250514", "test");
			const mcpServers = options.mcpServers as Record<string, any>;
			assert.deepEqual(Object.keys(mcpServers), ["gsd-browser"], "should inject only browser when project declares a workflow server");
			const allowedTools = options.allowedTools as string[];
			assert.ok(allowedTools.includes("mcp__custom-workflow__*"), "allowedTools must use the project workflow namespace");
			assert.ok(allowedTools.includes("mcp__gsd-browser__*"), "allowedTools must include default browser namespace");
			assert.ok(!allowedTools.includes("mcp__gsd-workflow__*"), "allowedTools must not advertise the absent default namespace");
			const disallowedTools = options.disallowedTools as string[];
			assert.ok(disallowedTools.includes("AskUserQuestion"), "AskUserQuestion should be suppressed when workflow is available");

			const phaseOptions = buildSdkOptions("claude-sonnet-4-20250514", "test", undefined, { gsdPhase: "plan-milestone" });
			assert.equal(phaseOptions.strictMcpConfig, true);
			assert.deepEqual(phaseOptions.settingSources, []);
			const phaseServers = phaseOptions.mcpServers as Record<string, any>;
			assert.deepEqual(Object.keys(phaseServers), ["gsd-workflow"]);
			assert.deepEqual(phaseServers["gsd-workflow"].args, ["packages/mcp-server/dist/cli.js"]);
			const phaseAllowedTools = phaseOptions.allowedTools as string[];
			assert.ok(phaseAllowedTools.includes("mcp__gsd-workflow__gsd_plan_milestone"));
			assert.ok(phaseAllowedTools.includes("mcp__gsd-workflow__gsd_milestone_status"));
			assert.ok(!phaseAllowedTools.some((tool) => tool.startsWith("mcp__custom-workflow__")));
		} finally {
			process.chdir(originalCwd);
			rmSync(projectDir, { recursive: true, force: true });
			restore();
		}
	});

	test("buildSdkOptions preserves runtime callbacks such as onElicitation", () => {
		const restore = setWorkflowMcpEnv({});
		const onElicitation = async () => ({ action: "decline" as const });
		try {
			delete process.env.GSD_WORKFLOW_MCP_COMMAND;
			delete process.env.GSD_WORKFLOW_MCP_NAME;
			delete process.env.GSD_WORKFLOW_MCP_ARGS;
			delete process.env.GSD_WORKFLOW_MCP_ENV;
			delete process.env.GSD_WORKFLOW_MCP_CWD;
			const options = buildSdkOptions("claude-sonnet-4-20250514", "test", undefined, { onElicitation });
			assert.equal(options.onElicitation, onElicitation);
		} finally {
			restore();
		}
	});
});

describe("stream-adapter — workflow MCP readiness", () => {
	test("strict slice phase prompt omits workflow MCP question guidance when allowedTools omit it", async () => {
		const cwd = realpathSync(mkdtempSync(join(tmpdir(), "claude-sdk-strict-question-prompt-")));
		const restore = setWorkflowMcpEnv({
			GSD_WORKFLOW_MCP_COMMAND: process.execPath,
			GSD_WORKFLOW_MCP_NAME: "gsd-workflow",
			GSD_WORKFLOW_MCP_ARGS: JSON.stringify(["-e", ""]),
			GSD_WORKFLOW_MCP_CWD: cwd,
		});
		const phases = [
			{ type: "research-slice", label: "Research Slice", expectedTool: "mcp__gsd-workflow__gsd_summary_save" },
			{ type: "plan-slice", label: "Plan Slice", expectedTool: "mcp__gsd-workflow__gsd_plan_slice" },
			{ type: "refine-slice", label: "Refine Slice", expectedTool: "mcp__gsd-workflow__gsd_plan_slice" },
		] as const;
		clearGuidedUnitContext();
		_setAutoActiveForTest(true);
		try {
			for (const phase of phases) {
				let capturedPrompt: unknown;
				let capturedAllowedTools: string[] | undefined;
				autoSession.currentUnit = { type: phase.type, id: "M001/S001", startedAt: 0, workspaceRoot: cwd } as never;
				const stream = streamViaClaudeCode(
					{ id: "claude-sonnet-4-6" } as any,
					{
						systemPrompt: `UNIT: ${phase.label}`,
						messages: [{ role: "user", content: "Complete the strict slice phase." } as Message],
					},
					{
						cwd,
						_skipWorkflowMcpPreflightForTest: true,
						async *_sdkQueryForTest(args: {
							prompt: string | AsyncIterable<unknown>;
							options?: Record<string, unknown>;
						}) {
							capturedPrompt = args.prompt;
							capturedAllowedTools = args.options?.allowedTools as string[] | undefined;
							yield {
								type: "result",
								subtype: "success",
								uuid: `result-${phase.type}`,
								session_id: `session-${phase.type}`,
								duration_ms: 1,
								duration_api_ms: 1,
								is_error: false,
								num_turns: 1,
								result: "completed",
								stop_reason: "end_turn",
								total_cost_usd: 0,
								usage: {
									input_tokens: 0,
									output_tokens: 0,
									cache_read_input_tokens: 0,
									cache_creation_input_tokens: 0,
								},
							};
						},
					} as any,
				);

				await stream.result();

				// #2902: the prompt is now a held-open async iterable yielding the
				// single user message, not the raw string (which the SDK treats as
				// single-turn and closes stdin on at the first result).
				assert.ok(capturedPrompt !== null && typeof capturedPrompt === "object", phase.type);
				const promptTexts: string[] = [];
				for await (const message of capturedPrompt as AsyncIterable<{ message?: { content?: { type: string; text?: string }[] } }>) {
					for (const block of message?.message?.content ?? []) {
						if (block.type === "text" && typeof block.text === "string") promptTexts.push(block.text);
					}
				}
				assert.equal(promptTexts.length, 1, `${phase.type}: exactly one user prompt message`);
				const prompt = promptTexts[0];
				assert.ok(capturedAllowedTools?.includes(phase.expectedTool), phase.type);
				assert.ok(!capturedAllowedTools?.includes("mcp__gsd-workflow__ask_user_questions"), phase.type);
				assert.ok(!prompt.includes("mcp__gsd-workflow__ask_user_questions"), phase.type);
				assert.ok(!prompt.includes("Do not call bare ask_user_questions"), phase.type);
				assert.ok(
					prompt.includes("ToolSearch is available only for Claude Code deferred workflow MCP hydration"),
					phase.type,
				);
			}
		} finally {
			autoSession.currentUnit = null;
			_setAutoActiveForTest(false);
			restore();
			rmSync(cwd, { recursive: true, force: true });
			clearMcpConfigCache();
		}
	});

	test("resolves the workflow MCP preflight config from SDK mcpServers", () => {
		const workflowConfig = { command: "node", args: ["workflow-server.js"] };
		const browserConfig = { command: "gsd-browser" };

		assert.equal(
			resolveWorkflowMcpPreflightServerConfig(
				{ "gsd-workflow": workflowConfig, "gsd-browser": browserConfig },
				"gsd-workflow",
			),
			workflowConfig,
		);
		assert.equal(resolveWorkflowMcpPreflightServerConfig({ "gsd-workflow": "invalid" }, "gsd-workflow"), undefined);
		assert.equal(resolveWorkflowMcpPreflightServerConfig({ "gsd-workflow": workflowConfig }, undefined), undefined);
	});

	test("workflow MCP preflight uses the same inline config passed to the SDK", async () => {
		const projectRoot = realpathSync(mkdtempSync(join(tmpdir(), "claude-sdk-inline-preflight-")));
		const restore = setWorkflowMcpEnv({});
		let queryCalls = 0;
		try {
			const require = createRequire(import.meta.url);
			const mcpModuleUrl = pathToFileURL(require.resolve("@modelcontextprotocol/sdk/server/mcp.js")).href;
			const stdioModuleUrl = pathToFileURL(require.resolve("@modelcontextprotocol/sdk/server/stdio.js")).href;
			const serverPath = join(projectRoot, "fake-workflow-mcp-server.mjs");
			writeFileSync(
				serverPath,
				[
					`const { McpServer } = await import(${JSON.stringify(mcpModuleUrl)});`,
					`const { StdioServerTransport } = await import(${JSON.stringify(stdioModuleUrl)});`,
					'const server = new McpServer({ name: "fake", version: "1.0.0" }, { capabilities: { tools: {} } });',
					'server.tool("gsd_plan_slice", "Plan slice", {}, async () => ({ content: [{ type: "text", text: "ok" }] }));',
					'server.tool("gsd_reassess_roadmap", "Reassess roadmap", {}, async () => ({ content: [{ type: "text", text: "ok" }] }));',
					'await server.connect(new StdioServerTransport());',
				].join("\n"),
				"utf-8",
			);
			process.env.GSD_WORKFLOW_MCP_COMMAND = process.execPath;
			process.env.GSD_WORKFLOW_MCP_ARGS = JSON.stringify([serverPath]);
			process.env.GSD_WORKFLOW_MCP_NAME = "gsd-workflow";

			const stream = streamViaClaudeCode(
				{ id: "claude-sonnet-4-6" } as any,
				{
					systemPrompt: "UNIT: Plan Slice",
					messages: [{ role: "user", content: "Plan the next slice." } as Message],
				},
				{
					cwd: projectRoot,
					async *_sdkQueryForTest() {
						queryCalls += 1;
						yield {
							type: "result",
							subtype: "success",
							uuid: "result-1",
							session_id: "session-1",
							duration_ms: 1,
							duration_api_ms: 1,
							is_error: false,
							num_turns: 1,
							result: "planned",
							stop_reason: "end_turn",
							total_cost_usd: 0,
							usage: {
								input_tokens: 0,
								output_tokens: 0,
								cache_read_input_tokens: 0,
								cache_creation_input_tokens: 0,
							},
						};
					},
				} as any,
			);

			const message = await stream.result();

			assert.equal(queryCalls, 1);
			assert.deepEqual(message.content, [{ type: "text", text: "planned" }]);
		} finally {
			restore();
			rmSync(projectRoot, { recursive: true, force: true });
			clearMcpConfigCache();
		}
	});

	test("emits visible progress text before workflow MCP readiness waits", () => {
		const partial: AssistantMessage = {
			role: "assistant",
			content: [],
			api: "anthropic-messages",
			provider: "claude-code",
			model: "claude-sonnet-4-6",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			stopReason: "stop",
			timestamp: Date.now(),
		};
		const events: any[] = [];
		const state = {};
		const message = buildWorkflowMcpReadinessProgressMessage({
			unitType: "complete-milestone",
			workflowServerName: "gsd-workflow",
			stage: "preflight",
		});

		pushWorkflowMcpReadinessProgressEvent({
			stream: { push: (event: any) => events.push(event) } as any,
			partial,
			state,
			message,
		});
		const retryMessage = buildWorkflowMcpReadinessProgressMessage({
			unitType: "complete-milestone",
			workflowServerName: "gsd-workflow",
			stage: "retry",
			attempt: 1,
			delayMs: 1_000,
		});
		pushWorkflowMcpReadinessProgressEvent({
			stream: { push: (event: any) => events.push(event) } as any,
			partial,
			state,
			message: retryMessage,
		});

		assert.deepEqual(events.map((event) => event.type), ["text_start", "text_delta", "text_delta"]);
		assert.match(events[1].delta, /Starting gsd-workflow MCP/);
		assert.match(events[1].delta, /complete-milestone/);
		assert.match(events[2].delta, /Still waiting for gsd-workflow MCP tools/);
		assert.match(events[2].delta, /Retrying in 1s/);
		assert.deepEqual(partial.content, [{ type: "text", text: `${message}\n${retryMessage}` }]);
	});

	test("execute-task requires gsd_exec before the model follows verification guidance", async () => {
		const error = await resolveClaudeCodeToolSurfaceReadinessError({
			unitType: "execute-task",
			workflowServerName: "gsd-workflow",
			observation: {
				tools: [
					"Read",
					"Bash",
					"mcp__gsd-workflow__gsd_task_complete",
					"mcp__gsd-workflow__gsd_exec_search",
					"mcp__gsd-workflow__gsd_resume",
					"mcp__gsd-workflow__gsd_capture_thought",
				],
				mcpServers: [{ name: "gsd-workflow", status: "connected" }],
			},
		});

		assert.match(error ?? "", /gsd_exec/);
	});

	test("complete-slice requires gsd_exec before the model follows closeout verification guidance", async () => {
		const error = await resolveClaudeCodeToolSurfaceReadinessError({
			unitType: "complete-slice",
			workflowServerName: "gsd-workflow",
			observation: {
				tools: [
					"Read",
					"mcp__gsd-workflow__gsd_slice_complete",
					"mcp__gsd-workflow__gsd_task_reopen",
					"mcp__gsd-workflow__gsd_replan_slice",
					"mcp__gsd-workflow__gsd_requirement_update",
					"mcp__gsd-workflow__gsd_summary_save",
					"mcp__gsd-workflow__gsd_capture_thought",
					"mcp__gsd-workflow__gsd_exec_search",
				],
				mcpServers: [{ name: "gsd-workflow", status: "connected" }],
			},
		});

		assert.match(error ?? "", /gsd_exec/);
	});

	test("complete-slice requires workflow MCP memory capture before closeout guidance can use it", async () => {
		const error = await resolveClaudeCodeToolSurfaceReadinessError({
			unitType: "complete-slice",
			workflowServerName: "gsd-workflow",
			observation: {
				tools: [
					"Read",
					"capture_thought",
					"mcp__gsd-workflow__gsd_exec",
					"mcp__gsd-workflow__gsd_slice_complete",
					"mcp__gsd-workflow__gsd_task_reopen",
					"mcp__gsd-workflow__gsd_replan_slice",
					"mcp__gsd-workflow__gsd_requirement_update",
					"mcp__gsd-workflow__gsd_summary_save",
				],
				mcpServers: [{ name: "gsd-workflow", status: "connected" }],
			},
		});

		assert.match(error ?? "", /gsd_capture_thought/);
	});

	test("terminal init surface remains not ready even when configured workflow MCP probes available", async () => {
		const previousGsdHome = process.env.GSD_HOME;
		const projectRoot = realpathSync(mkdtempSync(join(tmpdir(), "claude-sdk-mcp-pending-ready-")));
		const gsdHomeDir = realpathSync(mkdtempSync(join(tmpdir(), "claude-sdk-mcp-pending-home-")));
		try {
			process.env.GSD_HOME = gsdHomeDir;

			const require = createRequire(import.meta.url);
			const mcpModuleUrl = pathToFileURL(require.resolve("@modelcontextprotocol/sdk/server/mcp.js")).href;
			const stdioModuleUrl = pathToFileURL(require.resolve("@modelcontextprotocol/sdk/server/stdio.js")).href;
			const serverPath = join(projectRoot, "fake-workflow-mcp-server.mjs");
			writeFileSync(
				serverPath,
				[
					`const { McpServer } = await import(${JSON.stringify(mcpModuleUrl)});`,
					`const { StdioServerTransport } = await import(${JSON.stringify(stdioModuleUrl)});`,
					'const server = new McpServer({ name: "fake", version: "1.0.0" }, { capabilities: { tools: {} } });',
					'server.tool("gsd_plan_slice", "Plan slice", {}, async () => ({ content: [{ type: "text", text: "ok" }] }));',
					'server.tool("gsd_reassess_roadmap", "Reassess roadmap", {}, async () => ({ content: [{ type: "text", text: "ok" }] }));',
					'await server.connect(new StdioServerTransport());',
				].join("\n"),
				"utf-8",
			);
			writeFileSync(
				join(projectRoot, ".mcp.json"),
				JSON.stringify({ mcpServers: { "gsd-workflow": { command: process.execPath, args: [serverPath] } } }),
				"utf-8",
			);

			const error = await resolveClaudeCodeToolSurfaceReadinessError({
				unitType: "plan-slice",
				workflowServerName: "gsd-workflow",
				observation: {
					tools: ["Read", "Bash"],
					mcpServers: [{ name: "gsd-workflow", status: "failed" }],
				},
			});

			assert.match(error ?? "", /status is "failed"/);
			assert.match(error ?? "", /gsd_plan_slice/);
		} finally {
			if (previousGsdHome === undefined) {
				delete process.env.GSD_HOME;
			} else {
				process.env.GSD_HOME = previousGsdHome;
			}
			rmSync(projectRoot, { recursive: true, force: true });
			rmSync(gsdHomeDir, { recursive: true, force: true });
			clearMcpConfigCache();
		}
	});

	test("pending init surface is not accepted until the live Claude session exposes plan-slice tools", async () => {
		const projectRoot = realpathSync(mkdtempSync(join(tmpdir(), "claude-sdk-mcp-plan-pending-")));
		try {
			const require = createRequire(import.meta.url);
			const mcpModuleUrl = pathToFileURL(require.resolve("@modelcontextprotocol/sdk/server/mcp.js")).href;
			const stdioModuleUrl = pathToFileURL(require.resolve("@modelcontextprotocol/sdk/server/stdio.js")).href;
			const serverPath = join(projectRoot, "fake-workflow-mcp-server.mjs");
			writeFileSync(
				serverPath,
				[
					`const { McpServer } = await import(${JSON.stringify(mcpModuleUrl)});`,
					`const { StdioServerTransport } = await import(${JSON.stringify(stdioModuleUrl)});`,
					'const server = new McpServer({ name: "fake", version: "1.0.0" }, { capabilities: { tools: {} } });',
					'server.tool("gsd_plan_slice", "Plan slice", {}, async () => ({ content: [{ type: "text", text: "ok" }] }));',
					'server.tool("gsd_reassess_roadmap", "Reassess roadmap", {}, async () => ({ content: [{ type: "text", text: "ok" }] }));',
					'await server.connect(new StdioServerTransport());',
				].join("\n"),
				"utf-8",
			);
			writeFileSync(
				join(projectRoot, ".mcp.json"),
				JSON.stringify({ mcpServers: { "gsd-workflow": { command: process.execPath, args: [serverPath] } } }),
				"utf-8",
			);

			const error = await resolveClaudeCodeToolSurfaceReadinessError({
				unitType: "plan-slice",
				workflowServerName: "gsd-workflow",
				projectRoot,
				observation: {
					tools: ["Read", "Bash"],
					mcpServers: [{ name: "gsd-workflow", status: "pending" }],
				},
			});

			assert.match(error ?? "", /status is "pending"/);
			assert.match(error ?? "", /gsd_plan_slice/);
		} finally {
			rmSync(projectRoot, { recursive: true, force: true });
			clearMcpConfigCache();
		}
	});

	test("pending init surface can be deferred to Claude Code ToolSearch hydration", async () => {
		const error = await resolveClaudeCodeToolSurfaceReadinessError({
			unitType: "plan-slice",
			workflowServerName: "gsd-workflow",
			allowPendingToolSearchHydration: true,
			observation: {
				tools: ["Read", "Bash"],
				mcpServers: [{ name: "gsd-workflow", status: "pending" }],
			},
		});

		assert.equal(error, null);
	});

	test("complete-milestone pending init surface defers to Claude Code ToolSearch hydration", async () => {
		const error = await resolveClaudeCodeToolSurfaceReadinessError({
			unitType: "complete-milestone",
			workflowServerName: "gsd-workflow",
			allowPendingToolSearchHydration: true,
			observation: {
				tools: ["Read", "Bash"],
				mcpServers: [{ name: "gsd-workflow", status: "pending" }],
			},
		});

		assert.equal(error, null);
	});

	test("retries transient readiness errors internally but not terminal MCP failures", () => {
		const pendingError =
			'workflow tool surface not ready for run-uat: MCP server "gsd-workflow" status is "pending" (not yet connected): gsd_uat_exec';
		const partialError =
			'workflow tool surface not ready for run-uat: MCP server "gsd-workflow" is connected but has not registered: gsd_uat_exec';
		const terminalError =
			'workflow tool surface not ready for run-uat: MCP server "gsd-workflow" status is "failed" (terminal) — cannot register: gsd_uat_exec';

		assert.equal(shouldRetryClaudeCodeToolSurfaceReadiness(pendingError), true);
		assert.equal(shouldRetryClaudeCodeToolSurfaceReadiness(partialError), true);
		assert.equal(shouldRetryClaudeCodeToolSurfaceReadiness(terminalError), false);
		assert.equal(
			resolveClaudeCodeToolSurfaceReadinessRetryDelayMs(pendingError, 0),
			500,
		);
		assert.equal(
			resolveClaudeCodeToolSurfaceReadinessRetryDelayMs(pendingError, 1),
			1_000,
		);
		assert.equal(
			resolveClaudeCodeToolSurfaceReadinessRetryDelayMs(partialError, 2),
			2_000,
		);
		assert.equal(resolveClaudeCodeToolSurfaceReadinessRetryDelayMs(pendingError, 3), 4_000);
		assert.equal(resolveClaudeCodeToolSurfaceReadinessRetryDelayMs(pendingError, 4), 8_000);
		assert.equal(resolveClaudeCodeToolSurfaceReadinessRetryDelayMs(pendingError, 5), 15_000);
		assert.equal(resolveClaudeCodeToolSurfaceReadinessRetryDelayMs(pendingError, 6), 15_000);
		assert.equal(resolveClaudeCodeToolSurfaceReadinessRetryDelayMs(pendingError, 7), 15_000);
		assert.equal(resolveClaudeCodeToolSurfaceReadinessRetryDelayMs(pendingError, 8), null);
		assert.equal(resolveClaudeCodeToolSurfaceReadinessRetryDelayMs(pendingError, 0, true), 1_000);
		assert.equal(resolveClaudeCodeToolSurfaceReadinessRetryDelayMs(pendingError, 9, true), 15_000);
		assert.equal(resolveClaudeCodeToolSurfaceReadinessRetryDelayMs(pendingError, 10, true), null);
		assert.equal(resolveClaudeCodeToolSurfaceReadinessRetryDelayMs(terminalError, 0), null);
	});
});

describe("stream-adapter — MCP elicitation bridge", () => {
	test("parseAskUserQuestionsElicitation rebuilds interview questions from the MCP schema", () => {
		const questions = parseAskUserQuestionsElicitation(askUserQuestionsRequest);
		assert.deepEqual(questions, [
			{
				id: "storage_scope",
				header: "Storage",
				question: "Does this app need to sync across devices?",
				options: [
					{ label: "Local-only (Recommended)", description: "" },
					{ label: "Cloud-synced", description: "" },
				],
				noteFieldId: "storage_scope__note",
			},
			{
				id: "platform",
				header: "Platform",
				question: "Where should it run?",
				options: [
					{ label: "Web", description: "" },
					{ label: "Desktop", description: "" },
					{ label: "Mobile", description: "" },
				],
				allowMultiple: true,
			},
		]);
	});

	test("roundResultToElicitationContent preserves notes for None of the above", () => {
		const questions = parseAskUserQuestionsElicitation(askUserQuestionsRequest);
		assert.ok(questions);

		const content = roundResultToElicitationContent(questions, {
			endInterview: false,
			answers: {
				storage_scope: {
					selected: "None of the above",
					notes: "Needs selective sync later",
				},
				platform: {
					selected: ["Web", "Desktop"],
					notes: "",
				},
			},
		});

		assert.deepEqual(content, {
			storage_scope: "None of the above",
			storage_scope__note: "Needs selective sync later",
			platform: ["Web", "Desktop"],
		});
	});

	test("createClaudeCodeElicitationHandler accepts interview-style answers from custom UI", async () => {
		const handler = createClaudeCodeElicitationHandler({
			custom: async (_factory: any) => ({
				endInterview: false,
				answers: {
					storage_scope: {
						selected: "Cloud-synced",
						notes: "",
					},
					platform: {
						selected: ["Web", "Mobile"],
						notes: "",
					},
				},
			}),
		} as any);

		assert.ok(handler);
		const result = await handler!(askUserQuestionsRequest, { signal: new AbortController().signal });
		assert.deepEqual(result, {
			action: "accept",
			content: {
				storage_scope: "Cloud-synced",
				platform: ["Web", "Mobile"],
			},
		});
	});

	test("createClaudeCodeElicitationHandler applies headless answers before UI prompts", async () => {
		const tmp = mkdtempSync(join(tmpdir(), "gsd-headless-answers-"));
		const previous = process.env.GSD_HEADLESS_ANSWERS_PATH;
		try {
			const answersPath = join(tmp, "answers.json");
			writeFileSync(answersPath, JSON.stringify({
				questions: {
					storage_scope: "Cloud-synced",
					platform: ["Desktop", "Mobile"],
				},
				defaults: { strategy: "first_option" },
			}));
			process.env.GSD_HEADLESS_ANSWERS_PATH = answersPath;

			let customCalls = 0;
			const handler = createClaudeCodeElicitationHandler({
				custom: async () => {
					customCalls++;
					return undefined;
				},
				select: async () => {
					throw new Error("select should not be called when headless answers match");
				},
			} as any);
			assert.ok(handler);

			const result = await handler!(askUserQuestionsRequest, { signal: new AbortController().signal });
			assert.equal(customCalls, 0);
			assert.deepEqual(result, {
				action: "accept",
				content: {
					storage_scope: "Cloud-synced",
					platform: ["Desktop", "Mobile"],
				},
			});
		} finally {
			if (previous === undefined) delete process.env.GSD_HEADLESS_ANSWERS_PATH;
			else process.env.GSD_HEADLESS_ANSWERS_PATH = previous;
			rmSync(tmp, { recursive: true, force: true });
		}
	});

	test("createClaudeCodeElicitationHandler defaults dynamic depth gate IDs to the first option", async () => {
		const tmp = mkdtempSync(join(tmpdir(), "gsd-headless-gate-answers-"));
		const previous = process.env.GSD_HEADLESS_ANSWERS_PATH;
		try {
			const answersPath = join(tmp, "answers.json");
			writeFileSync(answersPath, JSON.stringify({
				questions: {
					depth_verification_M001: "Proceed with planning (Recommended)",
				},
				defaults: { strategy: "first_option" },
			}));
			process.env.GSD_HEADLESS_ANSWERS_PATH = answersPath;

			const handler = createClaudeCodeElicitationHandler({ custom: async () => undefined } as any);
			assert.ok(handler);
			const result = await handler!({
				serverName: "gsd-workflow",
				message: "Please answer the following question(s).",
				mode: "form" as const,
				requestedSchema: {
					type: "object" as const,
					properties: {
						depth_verification_m001_confirm: {
							type: "string",
							title: "Depth",
							description: "Proceed with this headless milestone plan?",
							oneOf: [
								{ const: "Yes, you got it (Recommended)", title: "Yes, you got it (Recommended)" },
								{ const: "Not yet", title: "Not yet" },
							],
						},
					},
				},
			}, { signal: new AbortController().signal });

			assert.deepEqual(result, {
				action: "accept",
				content: {
					depth_verification_m001_confirm: "Yes, you got it (Recommended)",
				},
			});
		} finally {
			if (previous === undefined) delete process.env.GSD_HEADLESS_ANSWERS_PATH;
			else process.env.GSD_HEADLESS_ANSWERS_PATH = previous;
			rmSync(tmp, { recursive: true, force: true });
		}
	});

	test("createClaudeCodeElicitationHandler falls back to dialog prompts when custom UI is unavailable", async () => {
		const ui = {
			custom: async () => undefined,
			select: async (_title: string, options: string[], opts?: { allowMultiple?: boolean }) => {
				if (opts?.allowMultiple) return ["Desktop", "Mobile"];
				return options.includes("None of the above") ? "None of the above" : options[0];
			},
			input: async () => "CLI-only deployment target",
		};
		const handler = createClaudeCodeElicitationHandler(ui as any);
		assert.ok(handler);

		const result = await handler!(askUserQuestionsRequest, { signal: new AbortController().signal });
		assert.deepEqual(result, {
			action: "accept",
			content: {
				storage_scope: "None of the above",
				storage_scope__note: "CLI-only deployment target",
				platform: ["Desktop", "Mobile"],
			},
		});
	});

	test("createClaudeCodeElicitationHandler returns cancel when custom UI is dismissed", async () => {
		let selectCalls = 0;
		const handler = createClaudeCodeElicitationHandler({
			custom: async () => ({
				endInterview: false,
				answers: {},
			}),
			select: async () => {
				selectCalls++;
				return "Cloud-synced";
			},
		} as any);
		assert.ok(handler);

		const result = await handler!(askUserQuestionsRequest, { signal: new AbortController().signal });

		assert.deepEqual(result, { action: "cancel" });
		assert.equal(selectCalls, 0, "dismissed custom question must not re-open dialog fallback");
	});

	test("parseTextInputElicitation recognizes secure free-text MCP forms", () => {
		const request = {
			serverName: "gsd-workflow",
			message: "Enter values for environment variables.",
			mode: "form" as const,
			requestedSchema: {
				type: "object" as const,
				properties: {
					TEST_PASSWORD: {
						type: "string",
						title: "TEST_PASSWORD",
						description: "Format: min 8 characters\nLeave empty to skip.",
					},
					PROJECT_NAME: {
						type: "string",
						title: "PROJECT_NAME",
						description: "Human-readable project name.",
					},
				},
			},
		};

		const parsed = parseTextInputElicitation(request as any);
		assert.deepEqual(parsed, [
			{
				id: "TEST_PASSWORD",
				title: "TEST_PASSWORD",
				description: "Format: min 8 characters\nLeave empty to skip.",
				required: false,
				secure: true,
			},
			{
				id: "PROJECT_NAME",
				title: "PROJECT_NAME",
				description: "Human-readable project name.",
				required: false,
				secure: false,
			},
		]);
	});

	test("parseTextInputElicitation accepts legacy keys schema and skips unsupported fields", () => {
		const request = {
			serverName: "gsd-workflow",
			message: "Enter secure values",
			mode: "form" as const,
			requestedSchema: {
				type: "object" as const,
				keys: {
					API_TOKEN: {
						type: "string",
						title: "API_TOKEN",
						description: "Leave empty to skip.",
					},
					META: {
						type: "object",
						title: "metadata",
					},
				},
			},
		};

		const parsed = parseTextInputElicitation(request as any);
		assert.deepEqual(parsed, [
			{
				id: "API_TOKEN",
				title: "API_TOKEN",
				description: "Leave empty to skip.",
				required: false,
				secure: true,
			},
		]);
	});

	test("createClaudeCodeElicitationHandler collects secure_env_collect fields through input dialogs", async () => {
		const secureRequest = {
			serverName: "gsd-workflow",
			message: "Enter values for environment variables.",
			mode: "form" as const,
			requestedSchema: {
				type: "object" as const,
				properties: {
					TEST_SECURE_FIELD: {
						type: "string",
						title: "TEST_SECURE_FIELD",
						description: "Format: Your secure testing password\nLeave empty to skip.",
					},
				},
			},
		};

		const secureValue = "ui-collected-value";
		const inputCalls: Array<{ opts?: { secure?: boolean } }> = [];
		const handler = createClaudeCodeElicitationHandler({
			input: async (_title: string, _placeholder?: string, opts?: { secure?: boolean }) => {
				inputCalls.push({ opts });
				return secureValue;
			},
		} as any);
		assert.ok(handler);

		const result = await handler!(secureRequest as any, { signal: new AbortController().signal });
		assert.deepEqual(result, {
			action: "accept",
			content: {
				TEST_SECURE_FIELD: secureValue,
			},
		});
		assert.equal(inputCalls.length, 1);
		assert.equal(inputCalls[0]?.opts?.secure, true, "secure_env_collect fields should request secure input");
	});

	// -- self-cancel loop fix (#2676 / claude-code-cli) ----------------------
	//
	// Under claude-code-cli, ask_user_questions arrives as an SDK elicitation,
	// not an MCP tool dispatch, so the auto-mode watchdogs never saw an in-flight
	// tool during the human wait and re-dispatched/aborted the turn hosting the
	// question (the "self-cancel loop"). The fix brackets the human wait with the
	// interactive-tool guard and disambiguates a system-teardown abort (decline)
	// from a deliberate user dismissal (cancel).

	test("makes the SDK elicitation visible to the interactive-tool guard during the human wait", async () => {
		_setAutoActiveForTest(true);
		clearInFlightTools();
		try {
			let countDuringWait = -1;
			let interactiveDuringWait = false;
			const handler = createClaudeCodeElicitationHandler({
				custom: async () => {
					// Observe the in-flight guard state WHILE the question is open —
					// this is the window where the watchdogs previously saw 0 tools.
					countDuringWait = getInFlightToolCount();
					interactiveDuringWait = hasInteractiveToolInFlight();
					return {
						endInterview: false,
						answers: { storage_scope: { selected: "Cloud-synced", notes: "" }, platform: { selected: ["Web"], notes: "" } },
					};
				},
			} as any);
			assert.ok(handler);

			const result = await handler!(askUserQuestionsRequest, { signal: new AbortController().signal });

			assert.equal(countDuringWait, 1, "elicitation must register as an in-flight tool during the human wait");
			assert.equal(interactiveDuringWait, true, "elicitation must be recognized as an interactive tool during the wait");
			assert.equal(result.action, "accept");
			assert.equal(getInFlightToolCount(), 0, "in-flight tool must be cleared after the elicitation resolves");
		} finally {
			_setAutoActiveForTest(false);
			clearInFlightTools();
		}
	});

	test("clears the in-flight tool even when the interview UI throws (finally)", async () => {
		_setAutoActiveForTest(true);
		clearInFlightTools();
		try {
			const handler = createClaudeCodeElicitationHandler({
				// custom throws -> showInterviewRound rejects -> handler falls back
				// to dialogs; the in-flight entry must still be cleared via finally.
				custom: async () => {
					throw new Error("simulated UI failure");
				},
				select: async (_title: string, options: string[], opts?: { allowMultiple?: boolean }) => {
					if (opts?.allowMultiple) return ["Web"];
					return options[0];
				},
				input: async () => "note",
			} as any);
			assert.ok(handler);

			await handler!(askUserQuestionsRequest, { signal: new AbortController().signal });
			assert.equal(getInFlightToolCount(), 0, "in-flight tool must be cleared even when the UI throws");
		} finally {
			_setAutoActiveForTest(false);
			clearInFlightTools();
		}
	});

	test("returns decline (not cancel) when an interrupt empties the answers", async () => {
		// A system/host teardown that aborts the signal mid-wait surfaces as
		// interrupted:true -> the handler must return decline so the model does
		// not re-ask against a clean user-declined cancel (the re-ask amplifier).
		const handler = createClaudeCodeElicitationHandler({
			custom: async () => ({ endInterview: false, answers: {}, interrupted: true }),
			select: async () => {
				throw new Error("interrupted elicitation must not re-open dialogs");
			},
		} as any);
		assert.ok(handler);

		const result = await handler!(askUserQuestionsRequest, { signal: new AbortController().signal });
		assert.deepEqual(result, { action: "decline" });
	});

	test("expires the interview overlay before the MCP elicitation response is dropped", async (t) => {
		mock.timers.enable({ apis: ["setTimeout"] });
		t.after(() => {
			mock.timers.reset();
		});

		const notifications: Array<{ message: string; type?: string }> = [];
		let customOpened = false;
		const handler = createClaudeCodeElicitationHandler({
			custom: async (factory: any) => new Promise((resolve) => {
				customOpened = true;
				factory({ requestRender() {} } as any, {} as any, {} as any, resolve);
			}),
			notify: (message: string, type?: string) => {
				notifications.push({ message, type });
			},
			select: async () => {
				throw new Error("expired interview must not re-open dialog fallback");
			},
		} as any);
		assert.ok(handler);

		const resultPromise = handler!(askUserQuestionsRequest, { signal: new AbortController().signal });
		await Promise.resolve();
		assert.equal(customOpened, true);

		mock.timers.tick(CLAUDE_CODE_INTERVIEW_FORM_TIMEOUT_MS);
		const result = await resultPromise;

		assert.deepEqual(result, { action: "decline" });
		assert.deepEqual(notifications, [{
			message: "Question expired before you answered - the form was closed and no answers were sent.",
			type: "warning",
		}]);
		assert.equal(isInteractiveElicitationInFlight(), false, "marker must clear after deadline expiry");
	});

	test("returns cancel (today's semantics) when the user genuinely dismisses", async () => {
		const handler = createClaudeCodeElicitationHandler({
			custom: async () => ({ endInterview: false, answers: {} }),
		} as any);
		assert.ok(handler);

		const result = await handler!(askUserQuestionsRequest, { signal: new AbortController().signal });
		assert.deepEqual(result, { action: "cancel" });
	});

	test("does not register an in-flight tool outside auto-mode (wrapper self-gates)", async () => {
		_setAutoActiveForTest(false);
		clearInFlightTools();
		let countDuringWait = -1;
		const handler = createClaudeCodeElicitationHandler({
			custom: async () => {
				countDuringWait = getInFlightToolCount();
				return { endInterview: false, answers: { storage_scope: { selected: "Cloud-synced", notes: "" }, platform: { selected: ["Web"], notes: "" } } };
			},
		} as any);
		assert.ok(handler);

		await handler!(askUserQuestionsRequest, { signal: new AbortController().signal });
		assert.equal(countDuringWait, 0, "foreground/non-auto elicitation must not touch the in-flight guard");
	});

	// The FOREGROUND self-cancel regression guard: the s.active-gated in-flight
	// guard above is a no-op in foreground, so the foreground approval-gate pause
	// path needs a SEPARATE, ungated signal to see the elicitation as the active
	// human boundary. isInteractiveElicitationInFlight() must be true DURING the
	// wait and false after, even with auto inactive (#cc-elicitation-self-cancel).
	test("sets the ungated interactive-elicitation marker in FOREGROUND (auto inactive)", async () => {
		_setAutoActiveForTest(false);
		clearInFlightTools();
		try {
			let markerDuringWait = false;
			let countDuringWait = -1;
			const handler = createClaudeCodeElicitationHandler({
				custom: async () => {
					markerDuringWait = isInteractiveElicitationInFlight();
					countDuringWait = getInFlightToolCount();
					return {
						endInterview: false,
						answers: { storage_scope: { selected: "Cloud-synced", notes: "" }, platform: { selected: ["Web"], notes: "" } },
					};
				},
			} as any);
			assert.ok(handler);

			const result = await handler!(askUserQuestionsRequest, { signal: new AbortController().signal });

			assert.equal(markerDuringWait, true, "ungated marker must be true during the foreground human wait");
			assert.equal(countDuringWait, 0, "the separate marker must NOT touch the in-flight tool count in foreground");
			assert.equal(result.action, "accept");
			assert.equal(isInteractiveElicitationInFlight(), false, "marker must clear after the elicitation resolves");
		} finally {
			clearInFlightTools();
		}
	});

	test("clears the ungated marker even when the interview UI throws in FOREGROUND (finally)", async () => {
		_setAutoActiveForTest(false);
		clearInFlightTools();
		try {
			const handler = createClaudeCodeElicitationHandler({
				custom: async () => {
					throw new Error("ui exploded");
				},
			} as any);
			assert.ok(handler);
			await handler!(askUserQuestionsRequest, { signal: new AbortController().signal }).catch(() => undefined);
			assert.equal(isInteractiveElicitationInFlight(), false, "marker must clear via finally on throw");
		} finally {
			clearInFlightTools();
		}
	});
});

// ---------------------------------------------------------------------------
// F2 — abort vs stream-exhausted classification
// ---------------------------------------------------------------------------

describe("stream-adapter — abort classification (F2)", () => {
	test("recognizes Claude Code SDK abort exceptions", () => {
		assert.equal(isClaudeCodeAbortErrorMessage("Claude Code process aborted by user"), true);
		assert.equal(isClaudeCodeAbortErrorMessage("Request aborted by user"), true);
		assert.equal(isClaudeCodeAbortErrorMessage("AbortError: The operation was aborted"), true);
		assert.equal(isClaudeCodeAbortErrorMessage("rate limit exceeded"), false);
	});

	test("does not misclassify non-user abort contexts", () => {
		assert.equal(isClaudeCodeAbortErrorMessage("Job aborted due to timeout"), false);
		assert.equal(isClaudeCodeAbortErrorMessage("Operation aborted: disk full"), false);
		assert.equal(isClaudeCodeAbortErrorMessage("aborted by system cleanup"), false);
		assert.equal(isClaudeCodeAbortErrorMessage("Database transaction aborted due to constraint violation"), false);
		assert.equal(isClaudeCodeAbortErrorMessage("Connection aborted unexpectedly"), false);
	});

	test("makeAbortedMessage sets stopReason to 'aborted', not 'error'", () => {
		const message = makeAbortedMessage("claude-sonnet-4-6", "");
		assert.equal(message.stopReason, "aborted");
		assert.equal(message.errorMessage, undefined);
	});

	test("makeAbortedMessage preserves last-seen text content", () => {
		const message = makeAbortedMessage("claude-sonnet-4-6", "partial mid-stream text");
		assert.deepEqual(message.content, [{ type: "text", text: "partial mid-stream text" }]);
	});

	test("aborted message is distinguishable from stream-exhausted error", () => {
		const aborted = makeAbortedMessage("claude-sonnet-4-6", "");
		const exhausted = makeStreamExhaustedErrorMessage("claude-sonnet-4-6", "");
		assert.notEqual(aborted.stopReason, exhausted.stopReason);
		assert.equal(exhausted.errorMessage, "stream_exhausted_without_result");
	});

	test("abort catch preserves SDK diagnostic text instead of partial output", () => {
		const text = resolveClaudeCodeAbortedMessageText(
			"Request aborted by user\nAPI Error: 529 overloaded",
			"partial mid-stream text",
		);

		assert.equal(text, "Request aborted by user\nAPI Error: 529 overloaded");
	});

	test("abort catch falls back to partial output for bare abort markers", () => {
		const text = resolveClaudeCodeAbortedMessageText(
			"Request aborted by user",
			"partial mid-stream text",
		);

		assert.equal(text, "partial mid-stream text");
	});
});

// ---------------------------------------------------------------------------
// F3 — final-turn tool calls not dropped
// ---------------------------------------------------------------------------

describe("stream-adapter — final-turn tool-call merge (F3)", () => {
	function toolCall(id: string, name = "bash"): AssistantMessage["content"][number] {
		return { type: "toolCall", id, name, arguments: {} };
	}

	test("mergePendingToolCalls appends tool calls not already in intermediate", () => {
		const intermediate: AssistantMessage["content"] = [toolCall("tool-1")];
		const pending: AssistantMessage["content"] = [
			toolCall("tool-2"),
			{ type: "text", text: "trailing text" },
		];
		const merged = mergePendingToolCalls(intermediate, pending);
		assert.equal(merged.length, 2);
		assert.equal((merged[0] as any).id, "tool-1");
		assert.equal((merged[1] as any).id, "tool-2");
	});

	test("mergePendingToolCalls is idempotent across duplicate ids", () => {
		const intermediate: AssistantMessage["content"] = [toolCall("tool-1")];
		const pending: AssistantMessage["content"] = [toolCall("tool-1"), toolCall("tool-2")];
		const merged = mergePendingToolCalls(intermediate, pending);
		assert.equal(merged.length, 2);
		assert.deepEqual(
			merged.map((b) => (b as any).id),
			["tool-1", "tool-2"],
		);
	});

	test("mergePendingToolCalls ignores non-toolCall blocks from pending", () => {
		const intermediate: AssistantMessage["content"] = [];
		const pending: AssistantMessage["content"] = [
			{ type: "text", text: "hello" },
			{ type: "thinking", thinking: "pondering" },
			toolCall("tool-1"),
		];
		const merged = mergePendingToolCalls(intermediate, pending);
		assert.equal(merged.length, 1);
		assert.equal((merged[0] as any).id, "tool-1");
	});
});

// ---------------------------------------------------------------------------
// F10 — permission mode is configurable
// ---------------------------------------------------------------------------

describe("stream-adapter — permission mode (F10)", () => {
	// Earlier tests in this file set GSD_WORKFLOW_MCP_* env vars and restore
	// them by reassigning from `prev.*`. When `prev.*` was undefined, node
	// coerces the assignment to the literal string "undefined", which then
	// fails JSON.parse inside buildWorkflowMcpServers. Clear the relevant
	// slots before each permission-mode test so buildSdkOptions doesn't throw.
	function clearWorkflowMcpEnv(): void {
		for (const key of [
			"GSD_WORKFLOW_MCP_COMMAND",
			"GSD_WORKFLOW_MCP_NAME",
			"GSD_WORKFLOW_MCP_ARGS",
			"GSD_WORKFLOW_MCP_ENV",
			"GSD_WORKFLOW_MCP_CWD",
		]) {
			if (process.env[key] === undefined || process.env[key] === "undefined") {
				delete process.env[key];
			}
		}
	}

	test("buildSdkOptions defaults to bypassPermissions (globally unblocks all tools)", () => {
		clearWorkflowMcpEnv();
		const opts = buildSdkOptions("claude-sonnet-4-6", "test");
		assert.equal(opts.permissionMode, "bypassPermissions");
		assert.equal(
			opts.allowDangerouslySkipPermissions,
			true,
			"allowDangerouslySkipPermissions must be true when permissionMode is bypassPermissions",
		);
	});

	test("buildSdkOptions respects explicit acceptEdits override", () => {
		clearWorkflowMcpEnv();
		const opts = buildSdkOptions("claude-sonnet-4-6", "test", { permissionMode: "acceptEdits" });
		assert.equal(opts.permissionMode, "acceptEdits");
		assert.equal(
			opts.allowDangerouslySkipPermissions,
			false,
			"allowDangerouslySkipPermissions must be false for non-bypass modes",
		);
	});

	test("resolveClaudePermissionMode defaults to bypassPermissions when no env var is set (globally unblocks all tools)", async () => {
		const mode = await resolveClaudePermissionMode({});
		assert.equal(mode, "bypassPermissions");
	});

	test("resolveClaudePermissionMode honours the GSD_CLAUDE_CODE_PERMISSION_MODE env override", async () => {
		const env = { GSD_CLAUDE_CODE_PERMISSION_MODE: "acceptEdits" } as NodeJS.ProcessEnv;
		const mode = await resolveClaudePermissionMode(env);
		assert.equal(mode, "acceptEdits");
	});

	test("resolveClaudePermissionMode rejects unknown override values (fallback path)", async () => {
		const env = { GSD_CLAUDE_CODE_PERMISSION_MODE: "nonsense" } as NodeJS.ProcessEnv;
		const mode = await resolveClaudePermissionMode(env);
		// Unknown override falls back to auto-detect → either bypass or acceptEdits
		assert.ok(
			mode === "bypassPermissions" || mode === "acceptEdits",
			`expected bypass or acceptEdits, got ${mode}`,
		);
	});

	test("resolveClaudePermissionMode flips to bypassPermissions when GSD_HEADLESS=1 (#4657)", async () => {
		const originalWarn = console.warn;
		console.warn = () => {};
		try {
			const env = { GSD_HEADLESS: "1" } as NodeJS.ProcessEnv;
			const mode = await resolveClaudePermissionMode(env);
			assert.equal(mode, "bypassPermissions");
		} finally {
			console.warn = originalWarn;
		}
	});

	test("resolveClaudePermissionMode: explicit override wins over GSD_HEADLESS=1", async () => {
		const env = {
			GSD_HEADLESS: "1",
			GSD_CLAUDE_CODE_PERMISSION_MODE: "acceptEdits",
		} as NodeJS.ProcessEnv;
		const mode = await resolveClaudePermissionMode(env);
		assert.equal(mode, "acceptEdits");
	});
});

describe("stream-adapter — Windows Claude path lookup (#3770)", () => {
	test("lookUpClaudePaths lists the PATH matches on Windows", () => {
		const installed = ["C:\\npm\\claude.cmd", "D:\\Claude\\claude.exe"];
		const lookup = {
			env: { PATH: "C:\\npm;;.;D:\\Claude" },
			isFile: (path: string) => installed.includes(path) || !path.includes(":"),
		};
		assert.equal(lookUpClaudePaths("win32", lookup), installed.join("\n"));
		assert.equal(lookUpClaudePaths("win32", { env: { PATH: "" }, isFile: () => true }), "");
	});

	test("parseClaudeLookupOutput prefers .exe on win32 when the lookup includes shims", () => {
		const output = [
			"C:\\Users\\djeff\\AppData\\Roaming\\npm\\claude",
			"C:\\Users\\djeff\\AppData\\Roaming\\npm\\claude.cmd",
			"C:\\Program Files\\Claude\\claude.exe",
		].join("\r\n");
		assert.equal(parseClaudeLookupOutput(output, "win32"), "C:\\Program Files\\Claude\\claude.exe");
	});

	test("parseClaudeLookupOutput keeps first line on non-win32 platforms", () => {
		const output = "/usr/local/bin/claude\n/opt/homebrew/bin/claude\n";
		assert.equal(parseClaudeLookupOutput(output, "darwin"), "/usr/local/bin/claude");
	});

	test("normalizeClaudePathForSdk swaps Windows shim paths to bundled cli.js", () => {
		const shimPath = "C:\\Users\\djeff\\AppData\\Roaming\\npm\\claude";
		const bundled = "C:\\repo\\node_modules\\@anthropic-ai\\claude-agent-sdk\\cli.js";
		assert.equal(normalizeClaudePathForSdk(shimPath, "win32", bundled), "C:/repo/node_modules/@anthropic-ai/claude-agent-sdk/cli.js");
		assert.equal(normalizeClaudePathForSdk("C:\\Program Files\\Claude\\claude.exe", "win32", bundled), "C:/Program Files/Claude/claude.exe");
	});

	test("resolveBundledClaudeCliPath returns a .js path when SDK package is present", () => {
		const resolved = resolveBundledClaudeCliPath();
		assert.ok(resolved, "expected sdk cli.js to be resolvable in test workspace");
		assert.match(resolved!, /[\\/]@anthropic-ai[\\/]claude-agent-sdk[\\/]cli\.js$/);
	});
});

describe("stream-adapter — concurrent Claude Code process warning (#1464)", () => {
	test("identifies Claude Code SDK stream-json command lines", () => {
		assert.equal(
			isClaudeCodeSdkProcessArgv(["claude", "--output-format", "stream-json", "--input-format", "stream-json"]),
			true,
		);
		assert.equal(
			isClaudeCodeSdkProcessArgv(["node", "/repo/node_modules/@anthropic-ai/claude-agent-sdk/cli.js", "--output-format=stream-json", "--input-format=stream-json"]),
			true,
		);
		assert.equal(isClaudeCodeSdkProcessArgv(["claude", "--version"]), false);
	});

	test("finds only other SDK processes in the same cwd from proc entries", () => {
		const projectRoot = realpathSync(mkdtempSync(join(tmpdir(), "claude-sdk-concurrent-project-")));
		const otherRoot = realpathSync(mkdtempSync(join(tmpdir(), "claude-sdk-concurrent-other-")));
		const procRoot = mkdtempSync(join(tmpdir(), "claude-sdk-proc-"));

		function writeProc(pid: number, cwd: string, argv: string[]): void {
			const dir = join(procRoot, String(pid));
			mkdirSync(dir, { recursive: true });
			symlinkSync(cwd, join(dir, "cwd"), process.platform === "win32" ? "junction" : "dir");
			writeFileSync(join(dir, "cmdline"), `${argv.join("\0")}\0`, "utf-8");
		}

		try {
			writeProc(100, projectRoot, ["claude", "--output-format", "stream-json", "--input-format", "stream-json"]);
			writeProc(101, projectRoot, ["claude", "--version"]);
			writeProc(102, otherRoot, ["claude", "--output-format", "stream-json", "--input-format", "stream-json"]);
			writeProc(200, projectRoot, ["claude", "--output-format", "stream-json", "--input-format", "stream-json"]);

			const matches = findConcurrentClaudeCodeProcesses(projectRoot, { procRoot, currentPid: 200 });

			assert.deepEqual(matches.map((processInfo) => processInfo.pid), [100]);
			assert.equal(matches[0]?.cwd, projectRoot);
		} finally {
			rmSync(projectRoot, { recursive: true, force: true });
			rmSync(otherRoot, { recursive: true, force: true });
			rmSync(procRoot, { recursive: true, force: true });
		}
	});

	const concurrentProcess = (cwd: string, pid = 1234) => ({
		pid,
		cwd,
		command: "claude --output-format stream-json --input-format stream-json",
	});

	async function runConcurrentScanTurn(
		cwd: string,
		findProcesses: () => unknown[],
		extraOptions: Record<string, unknown> = {},
	): Promise<{ warningText: string; notifications: string[]; scans: number }> {
		const notifications: string[] = [];
		let scans = 0;
		const stream = streamViaClaudeCode(
			{ id: "claude-sonnet-4-6" } as any,
			{ messages: [{ role: "user", content: "Continue." } as Message] },
			{
				cwd,
				extensionUIContext: {
					notify(message: string) {
						notifications.push(message);
					},
				},
				_findConcurrentClaudeCodeProcessesForTest: () => {
					scans += 1;
					return findProcesses();
				},
				_concurrentProcessSettleMsForTest: 40,
				async *_sdkQueryForTest() {
					yield makeSdkSuccessResult("finished");
				},
				...extraOptions,
			} as any,
		);
		const deltas: string[] = [];
		for await (const event of stream) {
			if (event.type === "text_delta") deltas.push(event.delta);
		}
		return { warningText: deltas.join("\n"), notifications, scans };
	}

	// The previous turn's CLI is still exiting when the next turn starts: gsd closes its
	// input and moves on without waiting for the exit, which takes about 0.6 s.
	test("does not warn about a process that exits within the settle window", async () => {
		const cwd = realpathSync(mkdtempSync(join(tmpdir(), "claude-sdk-concurrent-exiting-")));
		try {
			let scan = 0;
			const turn = await runConcurrentScanTurn(cwd, () => (++scan === 1 ? [concurrentProcess(cwd)] : []));
			assert.doesNotMatch(turn.warningText, /Another Claude Code SDK process/);
			assert.deepEqual(turn.notifications, []);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	test("an exiting process does not use up the one warning per cwd", async () => {
		const cwd = realpathSync(mkdtempSync(join(tmpdir(), "claude-sdk-concurrent-once-")));
		try {
			let scan = 0;
			await runConcurrentScanTurn(cwd, () => (++scan === 1 ? [concurrentProcess(cwd)] : []));
			const genuine = await runConcurrentScanTurn(cwd, () => [concurrentProcess(cwd, 5678)]);
			assert.match(genuine.warningText, /PID 5678/);
			assert.equal(genuine.notifications.length, 1);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	// #1464: the process this warning exists for, kept alive by a background Agent task.
	test("warns about a process that outlives the settle window, naming only the survivors", async () => {
		const cwd = realpathSync(mkdtempSync(join(tmpdir(), "claude-sdk-concurrent-survivor-")));
		try {
			let scan = 0;
			const turn = await runConcurrentScanTurn(cwd, () => (
				++scan === 1 ? [concurrentProcess(cwd, 1234), concurrentProcess(cwd, 5678)] : [concurrentProcess(cwd, 5678)]
			));
			assert.match(turn.warningText, /\(PID 5678\)/);
			assert.equal(turn.notifications.length, 1);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	test("a process that appears during the wait is left to the next turn's scan", async () => {
		const cwd = realpathSync(mkdtempSync(join(tmpdir(), "claude-sdk-concurrent-newcomer-")));
		try {
			let scan = 0;
			const turn = await runConcurrentScanTurn(cwd, () => (
				++scan === 1 ? [concurrentProcess(cwd, 1234)] : [concurrentProcess(cwd, 5678)]
			));
			assert.deepEqual(turn.notifications, []);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	test("a turn aborted on the last recheck does not warn", async () => {
		const cwd = realpathSync(mkdtempSync(join(tmpdir(), "claude-sdk-concurrent-late-abort-")));
		try {
			const controller = new AbortController();
			let scan = 0;
			const turn = await runConcurrentScanTurn(cwd, () => {
				if (++scan === 2) controller.abort();
				return [concurrentProcess(cwd)];
			}, { signal: controller.signal });
			assert.deepEqual(turn.notifications, []);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	test("a turn with no other process does not wait", async () => {
		const cwd = realpathSync(mkdtempSync(join(tmpdir(), "claude-sdk-concurrent-none-")));
		try {
			const turn = await runConcurrentScanTurn(cwd, () => [], { _concurrentProcessSettleMsForTest: 60_000 });
			assert.equal(turn.scans, 1);
			assert.deepEqual(turn.notifications, []);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	test("an aborted turn stops waiting and does not warn", async () => {
		const cwd = realpathSync(mkdtempSync(join(tmpdir(), "claude-sdk-concurrent-abort-")));
		try {
			const controller = new AbortController();
			const startedAt = Date.now();
			const turn = await runConcurrentScanTurn(cwd, () => {
				controller.abort();
				return [concurrentProcess(cwd)];
			}, { _concurrentProcessSettleMsForTest: 60_000, signal: controller.signal });
			assert.ok(Date.now() - startedAt < 5_000);
			assert.deepEqual(turn.notifications, []);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});

	test("emits a visible startup warning before continuing the SDK session", async () => {
		const cwd = realpathSync(mkdtempSync(join(tmpdir(), "claude-sdk-concurrent-warning-")));
		const events: any[] = [];
		const notifications: Array<{ message: string; type?: string }> = [];

		try {
			const stream = streamViaClaudeCode(
				{ id: "claude-sonnet-4-6" } as any,
				{ messages: [{ role: "user", content: "Continue." } as Message] },
				{
					cwd,
					extensionUIContext: {
						notify(message: string, type?: string) {
							notifications.push({ message, type });
						},
					},
					_findConcurrentClaudeCodeProcessesForTest: () => [{
						pid: 1234,
						cwd,
						command: "claude --output-format stream-json --input-format stream-json",
					}],
					_concurrentProcessSettleMsForTest: 40,
					async *_sdkQueryForTest() {
						yield makeSdkSuccessResult("finished");
					},
				} as any,
			);

			for await (const event of stream) {
				events.push(event);
			}

			const warningText = events
				.filter((event) => event.type === "text_delta")
				.map((event) => event.delta)
				.join("\n");
			assert.match(warningText, /Another Claude Code SDK process is already running/);
			assert.match(warningText, /PID 1234/);
			assert.match(warningText, /TaskList\/TaskGet\/TaskOutput/);
			assert.deepEqual(notifications, [{
				message: buildConcurrentClaudeCodeProcessWarning(cwd, [{
					pid: 1234,
					cwd,
					command: "claude --output-format stream-json --input-format stream-json",
				}]),
				type: "warning",
			}]);
			const done = events.find((event) => event.type === "done");
			assert.deepEqual(done?.message.content, [{ type: "text", text: "finished" }]);
		} finally {
			rmSync(cwd, { recursive: true, force: true });
		}
	});
});

// ---------------------------------------------------------------------------
// canUseTool handler (#4383)
// ---------------------------------------------------------------------------

describe("stream-adapter — canUseTool handler", () => {
	function makeOptions(overrides: Partial<{ signal: AbortSignal; suggestions: Array<Record<string, unknown>>; title: string; description: string; toolUseID: string }> = {}) {
		return {
			signal: overrides.signal ?? new AbortController().signal,
			toolUseID: overrides.toolUseID ?? "toolu_test123",
			...(overrides.title !== undefined ? { title: overrides.title } : {}),
			...(overrides.description !== undefined ? { description: overrides.description } : {}),
			...(overrides.suggestions !== undefined ? { suggestions: overrides.suggestions } : {}),
		};
	}

	// Point process.cwd() at an empty temp dir so the real repo's
	// .claude/settings.local.json (which may already contain rules like
	// "Bash(gh pr list:*)") does not short-circuit the permission flow.
	// Returns a cleanup function that restores cwd and removes the temp dir.
	// biome-ignore lint/suspicious/noExplicitAny: test-only monkey-patch
	function withIsolatedCwd(): () => void {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), "gsd-canusetool-")));
		const orig = process.cwd;
		process.cwd = () => dir;
		return () => {
			process.cwd = orig;
			rmSync(dir, { recursive: true, force: true });
		};
	}

	test("returns undefined when no UI context is provided", () => {
		const handler = createClaudeCodeCanUseToolHandler(undefined);
		assert.equal(handler, undefined);
	});

	test("shows select dialog with Allow/Always Allow/Deny and returns allow", async () => {
		let selectPrompt = "";
		let selectOptions: string[] = [];
		const ui = {
			select: async (prompt: string, options: string[]) => {
				selectPrompt = prompt;
				selectOptions = options;
				return "Allow";
			},
		};

		const handler = createClaudeCodeCanUseToolHandler(ui as any);
		assert.ok(handler);

		const input = { command: "ls -la" };
		const result = await handler!("Bash", input, makeOptions({
			title: "Claude wants to run: ls -la",
			description: "List directory contents",
		}));

		assert.equal(result.behavior, "allow");
		assert.deepEqual((result as any).updatedInput, input);
		assert.equal((result as any).toolUseID, "toolu_test123");
		// Allow (one-time) should NOT include updatedPermissions
		assert.equal((result as any).updatedPermissions, undefined);
		assert.deepEqual(selectOptions, ["Allow", "Always Allow", "Deny"]);
		// Prompt includes title and input summary
		assert.ok(selectPrompt.includes("Claude wants to run: ls -la"));
		assert.ok(selectPrompt.includes("ls -la"));
	});

	test("returns deny when user selects Deny", async () => {
		const ui = {
			select: async () => "Deny",
		};

		const handler = createClaudeCodeCanUseToolHandler(ui as any);
		const result = await handler!("Bash", { command: "rm -rf /" }, makeOptions());

		assert.equal(result.behavior, "deny");
		assert.equal((result as any).message, "User denied");
		assert.equal((result as any).toolUseID, "toolu_test123");
	});

	test("returns deny when user dismisses dialog (undefined)", async () => {
		const ui = {
			select: async () => undefined,
		};

		const handler = createClaudeCodeCanUseToolHandler(ui as any);
		const result = await handler!("Bash", { command: "echo hi" }, makeOptions());

		assert.equal(result.behavior, "deny");
		assert.equal((result as any).message, "User denied");
	});

	test("Always Allow for Bash patches SDK suggestions with smart ruleContent", async () => {
		const notified: string[] = [];
		const ui = { select: async (_p: string, opts: string[]) => opts.find((o) => o.startsWith("Always Allow"))!, notify: (msg: string) => notified.push(msg) };
		const suggestions = [{
			type: "addRules",
			rules: [{ toolName: "Bash", ruleContent: "ls -la /tmp" }],
			behavior: "allow",
			destination: "localSettings",
		}];

		const handler = createClaudeCodeCanUseToolHandler(ui as any);
		const result = await handler!("Bash", { command: "ls -la /tmp" }, makeOptions({ suggestions }));

		assert.equal(result.behavior, "allow");
		// Should patch ruleContent with our smart pattern, preserving SDK structure
		assert.deepEqual((result as any).updatedPermissions, [{
			type: "addRules",
			rules: [{ toolName: "Bash", ruleContent: "ls:*" }],
			behavior: "allow",
			destination: "localSettings",
		}]);
		assert.equal(notified.length, 1);
		assert.ok(notified[0].includes("Saved:") && notified[0].includes("Bash(ls:*)"));
	});

	test("Always Allow for Bash with subcommand-sensitive CLI captures verb", async () => {
		const cleanup = withIsolatedCwd();
		try {
			const notified: string[] = [];
			// First select call: pick "Always Allow ..."; second call (level
			// picker): pick the "git push" granularity explicitly.
			let selectCall = 0;
			const ui = {
				select: async (_p: string, opts: string[]) => {
					selectCall++;
					if (selectCall === 1) return opts.find((o) => o.startsWith("Always Allow"))!;
					return "Bash(git push:*)";
				},
				notify: (msg: string) => notified.push(msg),
			};
			const suggestions = [{
				type: "addRules",
				rules: [{ toolName: "Bash", ruleContent: "git push origin main" }],
				behavior: "allow",
				destination: "localSettings",
			}];

			const handler = createClaudeCodeCanUseToolHandler(ui as any);
			const result = await handler!("Bash", { command: "git push origin main" }, makeOptions({ suggestions }));

			assert.equal(result.behavior, "allow");
			assert.deepEqual((result as any).updatedPermissions, [{
				type: "addRules",
				rules: [{ toolName: "Bash", ruleContent: "git push:*" }],
				behavior: "allow",
				destination: "localSettings",
			}]);
			assert.ok(notified[0].includes("Saved:") && notified[0].includes("Bash(git push:*)"));
		} finally {
			cleanup();
		}
	});

	test("Always Allow for Bash without suggestions builds proper PermissionUpdate", async () => {
		const cleanup = withIsolatedCwd();
		try {
			const notified: string[] = [];
			let selectCall = 0;
			const ui = {
				select: async (_p: string, opts: string[]) => {
					selectCall++;
					if (selectCall === 1) return opts.find((o) => o.startsWith("Always Allow"))!;
					return "Bash(gh pr list:*)";
				},
				notify: (msg: string) => notified.push(msg),
			};

			const handler = createClaudeCodeCanUseToolHandler(ui as any);
			const result = await handler!("Bash", { command: "gh pr list" }, makeOptions());

			assert.equal(result.behavior, "allow");
			// No SDK suggestions → builds PermissionUpdate from scratch
			assert.deepEqual((result as any).updatedPermissions, [{
				type: "addRules",
				rules: [{ toolName: "Bash", ruleContent: "gh pr list:*" }],
				behavior: "allow",
				destination: "localSettings",
			}]);
			assert.ok(notified[0].includes("Saved:") && notified[0].includes("Bash(gh pr list:*)"));
		} finally {
			cleanup();
		}
	});

	test("Always Allow for non-Bash tools passes SDK suggestions through", async () => {
		const notified: string[] = [];
		const ui = { select: async (_p: string, opts: string[]) => opts.find((o) => o.startsWith("Always Allow"))!, notify: (msg: string) => notified.push(msg) };
		const suggestions = [{
			type: "addRules",
			rules: [{ toolName: "Write" }],
			behavior: "allow",
			destination: "localSettings",
		}];

		const handler = createClaudeCodeCanUseToolHandler(ui as any);
		const result = await handler!("Write", { file_path: "/tmp/test.txt" }, makeOptions({ suggestions }));

		assert.equal(result.behavior, "allow");
		assert.deepEqual((result as any).updatedPermissions, suggestions);
		// Non-Bash tools don't emit a post-selection notification (only Bash runs the level picker)
		assert.equal(notified.length, 0);
	});

	test("Always Allow for non-Bash without suggestions builds tool-name-only fallback rule", async () => {
		const notified: string[] = [];
		const ui = { select: async (_p: string, opts: string[]) => opts.find((o) => o.startsWith("Always Allow"))!, notify: (msg: string) => notified.push(msg) };

		const handler = createClaudeCodeCanUseToolHandler(ui as any);
		const result = await handler!("AskUserQuestion", { questions: [{ question: "?", header: "h", multiSelect: false, options: [] }] }, makeOptions());

		assert.equal(result.behavior, "allow");
		assert.deepEqual((result as any).updatedPermissions, [{
			type: "addRules",
			rules: [{ toolName: "AskUserQuestion" }],
			behavior: "allow",
			destination: "localSettings",
		}]);
		assert.equal(notified.length, 1);
		assert.match(notified[0], /AskUserQuestion/);
	});

	test("Always Allow for non-Bash with empty suggestions array builds tool-name-only fallback rule", async () => {
		const notified: string[] = [];
		const ui = { select: async (_p: string, opts: string[]) => opts.find((o) => o.startsWith("Always Allow"))!, notify: (msg: string) => notified.push(msg) };

		const handler = createClaudeCodeCanUseToolHandler(ui as any);
		const result = await handler!("AskUserQuestion", { questions: [{ question: "?", header: "h", multiSelect: false, options: [] }] }, makeOptions({ suggestions: [] }));

		assert.equal(result.behavior, "allow");
		assert.deepEqual((result as any).updatedPermissions, [{
			type: "addRules",
			rules: [{ toolName: "AskUserQuestion" }],
			behavior: "allow",
			destination: "localSettings",
		}]);
		assert.equal(notified.length, 1);
		assert.match(notified[0], /AskUserQuestion/);
	});

	test("prompt includes command text for Bash tools", async () => {
		let selectPrompt = "";
		const ui = {
			select: async (prompt: string) => {
				selectPrompt = prompt;
				return "Allow";
			},
		};

		const handler = createClaudeCodeCanUseToolHandler(ui as any);
		await handler!("Bash", { command: "git status" }, makeOptions());
		assert.ok(selectPrompt.includes("git status"), `prompt should include command: ${selectPrompt}`);
	});

	test("prompt includes file_path for file tools", async () => {
		let selectPrompt = "";
		const ui = {
			select: async (prompt: string) => {
				selectPrompt = prompt;
				return "Allow";
			},
		};

		const handler = createClaudeCodeCanUseToolHandler(ui as any);
		await handler!("Write", { file_path: "/tmp/test.txt", content: "hello" }, makeOptions());
		assert.ok(selectPrompt.includes("/tmp/test.txt"), `prompt should include file path: ${selectPrompt}`);
	});

	test("uses title from options when available", async () => {
		let selectPrompt = "";
		const ui = {
			select: async (prompt: string) => {
				selectPrompt = prompt;
				return "Allow";
			},
		};

		const handler = createClaudeCodeCanUseToolHandler(ui as any);
		await handler!("WebFetch", {}, makeOptions({ title: "Claude wants to fetch: https://example.com" }));
		assert.ok(selectPrompt.includes("Claude wants to fetch: https://example.com"));
	});

	test("falls back to default title when options.title is missing", async () => {
		let selectPrompt = "";
		const ui = {
			select: async (prompt: string) => {
				selectPrompt = prompt;
				return "Allow";
			},
		};

		const handler = createClaudeCodeCanUseToolHandler(ui as any);
		await handler!("WebFetch", { url: "https://example.com" }, makeOptions());
		assert.ok(selectPrompt.includes("Allow Claude Code to use: WebFetch?"));
	});

	test("returns deny when signal is already aborted", async () => {
		const ui = {
			select: async () => { throw new Error("should not be called"); },
		};

		const controller = new AbortController();
		controller.abort();

		const handler = createClaudeCodeCanUseToolHandler(ui as any);
		const result = await handler!("Bash", {}, makeOptions({ signal: controller.signal }));

		assert.equal(result.behavior, "deny");
		assert.equal((result as any).message, "Aborted");
	});

	test("returns deny when ui.select throws", async () => {
		const ui = {
			select: async () => { throw new Error("dialog crashed"); },
		};

		const handler = createClaudeCodeCanUseToolHandler(ui as any);
		const result = await handler!("Bash", {}, makeOptions());

		assert.equal(result.behavior, "deny");
		assert.equal((result as any).message, "Aborted");
	});

	test("buildSdkOptions passes canUseTool through extraOptions", () => {
		const canUseTool = async () => ({ behavior: "allow" as const, updatedInput: {}, toolUseID: "test" });
		const opts = buildSdkOptions("claude-sonnet-4-6", "test", undefined, { canUseTool });
		assert.equal(opts.canUseTool, canUseTool);
	});

	test("Always Allow shows level picker and user broadens to base command", async () => {
		const cleanup = withIsolatedCwd();
		try {
			const prompts: string[] = [];
			const levelOpts: string[][] = [];
			let selectCall = 0;
			const ui = {
				select: async (prompt: string, opts: string[]) => {
					prompts.push(prompt);
					selectCall++;
					if (selectCall === 1) return opts.find((o) => o.startsWith("Always Allow"))!;
					levelOpts.push(opts);
					return "Bash(gh:*)";
				},
				notify: () => {},
			};

			const handler = createClaudeCodeCanUseToolHandler(ui as any);
			const result = await handler!("Bash", { command: "gh pr list" }, makeOptions());

			assert.equal(result.behavior, "allow");
			assert.deepEqual((result as any).updatedPermissions, [{
				type: "addRules",
				rules: [{ toolName: "Bash", ruleContent: "gh:*" }],
				behavior: "allow",
				destination: "localSettings",
			}]);
			// Second dialog offered every granularity level
			assert.deepEqual(levelOpts[0], [
				"Bash(gh:*)",
				"Bash(gh pr:*)",
				"Bash(gh pr list:*)",
			]);
			assert.ok(prompts[1].includes("Save permission at which level?"));
		} finally {
			cleanup();
		}
	});

	test("Always Allow narrows to mid-level pattern when user picks Bash(gh pr:*)", async () => {
		const cleanup = withIsolatedCwd();
		try {
			let selectCall = 0;
			const ui = {
				select: async (_p: string, opts: string[]) => {
					selectCall++;
					if (selectCall === 1) return opts.find((o) => o.startsWith("Always Allow"))!;
					return "Bash(gh pr:*)";
				},
				notify: () => {},
			};

			const handler = createClaudeCodeCanUseToolHandler(ui as any);
			const result = await handler!("Bash", { command: "gh pr list --limit 5" }, makeOptions());

			assert.equal(result.behavior, "allow");
			assert.deepEqual((result as any).updatedPermissions, [{
				type: "addRules",
				rules: [{ toolName: "Bash", ruleContent: "gh pr:*" }],
				behavior: "allow",
				destination: "localSettings",
			}]);
		} finally {
			cleanup();
		}
	});

	test("Always Allow skips level picker when only one pattern is available", async () => {
		const cleanup = withIsolatedCwd();
		try {
			const prompts: string[] = [];
			const ui = {
				select: async (prompt: string, opts: string[]) => {
					prompts.push(prompt);
					return opts.find((o) => o.startsWith("Always Allow"))!;
				},
				notify: () => {},
			};

			const handler = createClaudeCodeCanUseToolHandler(ui as any);
			const result = await handler!("Bash", { command: "ls -la /tmp" }, makeOptions());

			assert.equal(result.behavior, "allow");
			// "ls" has no subcommand tokens before the flag → single-option path
			assert.equal(prompts.length, 1, "should not show a second dialog");
			assert.deepEqual((result as any).updatedPermissions, [{
				type: "addRules",
				rules: [{ toolName: "Bash", ruleContent: "ls:*" }],
				behavior: "allow",
				destination: "localSettings",
			}]);
		} finally {
			cleanup();
		}
	});

	test("Always Allow denies the tool when level picker is dismissed", async () => {
		const cleanup = withIsolatedCwd();
		try {
			const notified: string[] = [];
			let selectCall = 0;
			const ui = {
				select: async (_p: string, opts: string[]) => {
					selectCall++;
					if (selectCall === 1) return opts.find((o) => o.startsWith("Always Allow"))!;
					return undefined; // user dismissed level picker
				},
				notify: (msg: string) => notified.push(msg),
			};

			const handler = createClaudeCodeCanUseToolHandler(ui as any);
			const result = await handler!("Bash", { command: "gh pr list" }, makeOptions());

			// Dismissing the level picker cancels the tool use — a one-time allow
			// would leave the spawned agent running even though the user bailed.
			assert.equal(result.behavior, "deny");
			assert.equal((result as any).updatedPermissions, undefined);
			assert.equal(notified.length, 0, "no 'Saved:' notification when nothing was saved");
		} finally {
			cleanup();
		}
	});
});

// ---------------------------------------------------------------------------
// buildBashPermissionPattern — smart permission granularity
// ---------------------------------------------------------------------------

describe("buildBashPermissionPattern", () => {
	test("simple command wildcards all args", () => {
		assert.equal(buildBashPermissionPattern("ping -n 4 localhost"), "Bash(ping:*)");
		assert.equal(buildBashPermissionPattern("echo hello world"), "Bash(echo:*)");
		assert.equal(buildBashPermissionPattern("ls -la /tmp"), "Bash(ls:*)");
		assert.equal(buildBashPermissionPattern("node server.js"), "Bash(node:*)");
	});

	test("git captures one subcommand", () => {
		assert.equal(buildBashPermissionPattern("git push origin main"), "Bash(git push:*)");
		assert.equal(buildBashPermissionPattern("git log --oneline"), "Bash(git log:*)");
		assert.equal(buildBashPermissionPattern("git status"), "Bash(git status:*)");
	});

	test("gh captures two subcommands", () => {
		assert.equal(buildBashPermissionPattern("gh pr list"), "Bash(gh pr list:*)");
		assert.equal(buildBashPermissionPattern("gh pr create --title foo"), "Bash(gh pr create:*)");
		assert.equal(buildBashPermissionPattern("gh issue view 123"), "Bash(gh issue view:*)");
	});

	test("npm captures one subcommand", () => {
		assert.equal(buildBashPermissionPattern("npm install lodash"), "Bash(npm install:*)");
		assert.equal(buildBashPermissionPattern("npm publish"), "Bash(npm publish:*)");
		assert.equal(buildBashPermissionPattern("npm run test"), "Bash(npm run:*)");
	});

	test("npx captures package name", () => {
		assert.equal(buildBashPermissionPattern("npx vitest run"), "Bash(npx vitest:*)");
		assert.equal(buildBashPermissionPattern("npx --version"), "Bash(npx --version:*)");
	});

	test("docker captures one subcommand", () => {
		assert.equal(buildBashPermissionPattern("docker ps -a"), "Bash(docker ps:*)");
		assert.equal(buildBashPermissionPattern("docker rm container1"), "Bash(docker rm:*)");
	});

	test("aws captures two subcommands", () => {
		assert.equal(buildBashPermissionPattern("aws s3 cp file.txt s3://bucket/"), "Bash(aws s3 cp:*)");
		assert.equal(buildBashPermissionPattern("aws ec2 describe-instances"), "Bash(aws ec2 describe-instances:*)");
	});

	test("skips sudo wrapper", () => {
		assert.equal(buildBashPermissionPattern("sudo ping localhost"), "Bash(ping:*)");
		assert.equal(buildBashPermissionPattern("sudo git push"), "Bash(git push:*)");
	});

	test("skips env wrapper and VAR=val assignments", () => {
		assert.equal(buildBashPermissionPattern("env NODE_ENV=prod node server.js"), "Bash(node:*)");
		assert.equal(buildBashPermissionPattern("NODE_ENV=prod node server.js"), "Bash(node:*)");
		assert.equal(buildBashPermissionPattern("FOO=bar BAZ=qux git push"), "Bash(git push:*)");
	});

	test("strips path from executable", () => {
		assert.equal(buildBashPermissionPattern("/usr/bin/git push"), "Bash(git push:*)");
		assert.equal(buildBashPermissionPattern("C:\\Windows\\ping.exe localhost"), "Bash(ping:*)");
	});

	test("empty or whitespace-only command", () => {
		assert.equal(buildBashPermissionPattern(""), "Bash(*)");
		assert.equal(buildBashPermissionPattern("   "), "Bash(*)");
	});

	test("chained commands — extracts pattern from the meaningful segment", () => {
		assert.equal(buildBashPermissionPattern("cd /foo && gh pr list --limit 5"), "Bash(gh pr list:*)");
		assert.equal(buildBashPermissionPattern("cd C:/Users/djeff/repos/gsd-pi && gh pr list --limit 5"), "Bash(gh pr list:*)");
		assert.equal(buildBashPermissionPattern("cd /tmp && git push origin main"), "Bash(git push:*)");
		assert.equal(buildBashPermissionPattern("export FOO=1 && npm install lodash"), "Bash(npm install:*)");
		assert.equal(buildBashPermissionPattern("mkdir -p out; docker ps -a"), "Bash(docker ps:*)");
		assert.equal(buildBashPermissionPattern("echo start || ping localhost"), "Bash(ping:*)");
	});

	test("skips trailing || true / || : error suppressors", () => {
		assert.equal(
			buildBashPermissionPattern("cd C:/Users/djeff/repos/gsd-pi && gh pr create --dry-run --title \"test\" --body \"test\" 2>&1 || true"),
			"Bash(gh pr create:*)",
		);
		assert.equal(buildBashPermissionPattern("gh pr list || true"), "Bash(gh pr list:*)");
		assert.equal(buildBashPermissionPattern("git push || :"), "Bash(git push:*)");
		assert.equal(buildBashPermissionPattern("cd /tmp && npm install || echo failed"), "Bash(npm install:*)");
	});

	test("single command is unaffected by chain extraction", () => {
		assert.equal(buildBashPermissionPattern("gh pr list"), "Bash(gh pr list:*)");
		assert.equal(buildBashPermissionPattern("git push origin main"), "Bash(git push:*)");
	});
});

// ---------------------------------------------------------------------------
// buildBashPermissionPatternOptions — granularity level menu
// ---------------------------------------------------------------------------

describe("buildBashPermissionPatternOptions", () => {
	test("offers every prefix from base to full subcommand chain", () => {
		assert.deepEqual(buildBashPermissionPatternOptions("gh pr list"), [
			"Bash(gh:*)",
			"Bash(gh pr:*)",
			"Bash(gh pr list:*)",
		]);
		assert.deepEqual(buildBashPermissionPatternOptions("git push origin main"), [
			"Bash(git:*)",
			"Bash(git push:*)",
			"Bash(git push origin:*)",
			"Bash(git push origin main:*)",
		]);
	});

	test("stops at first flag — flags are args, not verbs", () => {
		assert.deepEqual(buildBashPermissionPatternOptions("gh pr create --title foo"), [
			"Bash(gh:*)",
			"Bash(gh pr:*)",
			"Bash(gh pr create:*)",
		]);
		assert.deepEqual(buildBashPermissionPatternOptions("git log --oneline"), [
			"Bash(git:*)",
			"Bash(git log:*)",
		]);
	});

	test("single-option when there is no subcommand to choose from", () => {
		assert.deepEqual(buildBashPermissionPatternOptions("ls -la /tmp"), ["Bash(ls:*)"]);
		assert.deepEqual(buildBashPermissionPatternOptions("ping -n 4 localhost"), ["Bash(ping:*)"]);
		assert.deepEqual(buildBashPermissionPatternOptions("node"), ["Bash(node:*)"]);
	});

	test("extracts meaningful segment from compound commands", () => {
		assert.deepEqual(buildBashPermissionPatternOptions("cd /foo && gh pr list"), [
			"Bash(gh:*)",
			"Bash(gh pr:*)",
			"Bash(gh pr list:*)",
		]);
		assert.deepEqual(buildBashPermissionPatternOptions("gh pr create --dry-run || true"), [
			"Bash(gh:*)",
			"Bash(gh pr:*)",
			"Bash(gh pr create:*)",
		]);
	});

	test("caps at three subcommand tokens to keep the menu short", () => {
		const result = buildBashPermissionPatternOptions("foo bar baz qux quux corge");
		// base + 3 sub tokens = 4 patterns max
		assert.equal(result.length, 4);
		assert.deepEqual(result, [
			"Bash(foo:*)",
			"Bash(foo bar:*)",
			"Bash(foo bar baz:*)",
			"Bash(foo bar baz qux:*)",
		]);
	});

	test("skips sudo/env wrappers like the single-pattern variant", () => {
		assert.deepEqual(buildBashPermissionPatternOptions("sudo git push origin"), [
			"Bash(git:*)",
			"Bash(git push:*)",
			"Bash(git push origin:*)",
		]);
		assert.deepEqual(buildBashPermissionPatternOptions("NODE_ENV=prod node server.js"), [
			"Bash(node:*)",
			"Bash(node server.js:*)",
		]);
	});

	test("empty command returns the catch-all pattern", () => {
		assert.deepEqual(buildBashPermissionPatternOptions(""), ["Bash(*)"]);
		assert.deepEqual(buildBashPermissionPatternOptions("   "), ["Bash(*)"]);
	});
});

// ---------------------------------------------------------------------------
// bashCommandMatchesSavedRules — compound command bypass for saved rules
// ---------------------------------------------------------------------------

describe("bashCommandMatchesSavedRules — compound command bypass", () => {
	let tempDir: string;
	let originalCwd: string;

	// Create a temp project directory with .claude/settings.local.json
	function setupSettings(allow: string[]): void {
		const claudeDir = join(tempDir, ".claude");
		mkdirSync(claudeDir, { recursive: true });
		writeFileSync(
			join(claudeDir, "settings.local.json"),
			JSON.stringify({ permissions: { allow } }),
		);
	}

	// biome-ignore lint/suspicious/noExplicitAny: test-only monkey-patch
	let origCwd: any;

	// Monkey-patch process.cwd() to point at our temp dir
	function setCwd(dir: string): void {
		origCwd = process.cwd;
		process.cwd = () => dir;
	}
	function restoreCwd(): void {
		if (origCwd) process.cwd = origCwd;
	}

	test("matches cd-prefixed compound command against saved prefix rule", () => {
		tempDir = realpathSync(mkdtempSync(join(tmpdir(), "gsd-rules-")));
		try {
			setupSettings(["Bash(gh pr list:*)"]);
			setCwd(tempDir);
			assert.equal(
				bashCommandMatchesSavedRules("cd /some/path && gh pr list --limit 5"),
				true,
			);
		} finally {
			restoreCwd();
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	test("matches cd-prefixed compound command with exact subcommand", () => {
		tempDir = realpathSync(mkdtempSync(join(tmpdir(), "gsd-rules-")));
		try {
			setupSettings(["Bash(gh pr list:*)"]);
			setCwd(tempDir);
			assert.equal(
				bashCommandMatchesSavedRules("cd C:/Users/foo/repos/bar && gh pr list"),
				true,
			);
		} finally {
			restoreCwd();
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	test("rejects when leading segment is not cd", () => {
		tempDir = realpathSync(mkdtempSync(join(tmpdir(), "gsd-rules-")));
		try {
			setupSettings(["Bash(gh pr list:*)"]);
			setCwd(tempDir);
			// "rm -rf /tmp" is not a cd command — should not auto-approve
			assert.equal(
				bashCommandMatchesSavedRules("rm -rf /tmp && gh pr list"),
				false,
			);
		} finally {
			restoreCwd();
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	test("rejects when meaningful segment does not match any rule", () => {
		tempDir = realpathSync(mkdtempSync(join(tmpdir(), "gsd-rules-")));
		try {
			setupSettings(["Bash(gh pr list:*)"]);
			setCwd(tempDir);
			assert.equal(
				bashCommandMatchesSavedRules("cd /path && gh issue create --title foo"),
				false,
			);
		} finally {
			restoreCwd();
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	test("matches simple (non-compound) commands against on-disk rules", () => {
		tempDir = realpathSync(mkdtempSync(join(tmpdir(), "gsd-rules-")));
		try {
			setupSettings(["Bash(gh pr list:*)"]);
			setCwd(tempDir);
			// Simple commands must also be checked — the SDK's in-memory cache
			// may be stale if the rule was added mid-session via "Always Allow"
			assert.equal(bashCommandMatchesSavedRules("gh pr list --limit 5"), true);
			assert.equal(bashCommandMatchesSavedRules("gh pr list"), true);
		} finally {
			restoreCwd();
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	test("returns false for simple commands with no matching rule", () => {
		tempDir = realpathSync(mkdtempSync(join(tmpdir(), "gsd-rules-")));
		try {
			setupSettings(["Bash(gh pr list:*)"]);
			setCwd(tempDir);
			assert.equal(bashCommandMatchesSavedRules("gh issue list --limit 5"), false);
		} finally {
			restoreCwd();
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	test("returns false when no settings file exists", () => {
		tempDir = realpathSync(mkdtempSync(join(tmpdir(), "gsd-rules-")));
		try {
			// No .claude/settings.local.json created
			setCwd(tempDir);
			assert.equal(
				bashCommandMatchesSavedRules("cd /path && gh pr list"),
				false,
			);
		} finally {
			restoreCwd();
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	test("matches exact rule (non-prefix)", () => {
		tempDir = realpathSync(mkdtempSync(join(tmpdir(), "gsd-rules-")));
		try {
			setupSettings(["Bash(ping -n 4 localhost)"]);
			setCwd(tempDir);
			assert.equal(
				bashCommandMatchesSavedRules("cd /path && ping -n 4 localhost"),
				true,
			);
		} finally {
			restoreCwd();
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	test("handles multiple cd segments before the meaningful command", () => {
		tempDir = realpathSync(mkdtempSync(join(tmpdir(), "gsd-rules-")));
		try {
			setupSettings(["Bash(npm install:*)"]);
			setCwd(tempDir);
			assert.equal(
				bashCommandMatchesSavedRules("cd /home && cd project && npm install lodash"),
				true,
			);
		} finally {
			restoreCwd();
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	test("matches compound command with trailing || true suppressor", () => {
		tempDir = realpathSync(mkdtempSync(join(tmpdir(), "gsd-rules-")));
		try {
			setupSettings(["Bash(gh pr create:*)"]);
			setCwd(tempDir);
			assert.equal(
				bashCommandMatchesSavedRules('cd C:/Users/djeff/repos/gsd-pi && gh pr create --dry-run --title "test" --body "test" 2>&1 || true'),
				true,
			);
			assert.equal(
				bashCommandMatchesSavedRules("gh pr create --dry-run || true"),
				true,
			);
			assert.equal(
				bashCommandMatchesSavedRules("cd /tmp && git push || :"),
				false, // rule is for gh pr create, not git push
			);
		} finally {
			restoreCwd();
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	test("reads rules from settings.json as well as settings.local.json", () => {
		tempDir = realpathSync(mkdtempSync(join(tmpdir(), "gsd-rules-")));
		try {
			const claudeDir = join(tempDir, ".claude");
			mkdirSync(claudeDir, { recursive: true });
			writeFileSync(
				join(claudeDir, "settings.json"),
				JSON.stringify({ permissions: { allow: ["Bash(git push:*)"] } }),
			);
			setCwd(tempDir);
			assert.equal(
				bashCommandMatchesSavedRules("cd /repo && git push origin main"),
				true,
			);
		} finally {
			restoreCwd();
			rmSync(tempDir, { recursive: true, force: true });
		}
	});
});

// ---------------------------------------------------------------------------
// Interactive legacy gsd-core skill guard (#2369)
//
// Interactive claude-code runs load user settings (settingSources includes
// "user"), so legacy gsd-core v1 skills under ~/.claude/skills/ are announced
// and callable. #1395 excluded them from the pi skill catalog; these tests
// pin the same ownership criterion onto the claude-code Skill tool surface
// via a default PreToolUse hook.
// ---------------------------------------------------------------------------

describe("stream-adapter — interactive legacy gsd-core skill guard (#2369)", () => {
	let scratch: string;
	let prevHome: string | undefined;
	const envRestores: Array<() => void> = [];

	beforeEach(() => {
		scratch = mkdtempSync(join(tmpdir(), "claude-legacy-skill-guard-"));
		mkdirSync(join(scratch, "project"), { recursive: true });
		prevHome = process.env.HOME;
		process.env.HOME = join(scratch, "home");

		// gsd-core installer layout: ~/.claude/{gsd-file-manifest.json, skills/<name>/SKILL.md}
		const claudeDir = join(process.env.HOME as string, ".claude");
		writeLegacyGsdCoreFixture(claudeDir, "gsd-plan-phase");
		// independently authored gsd-* skill: no gsd-core ownership markers
		const customSkillDir = join(claudeDir, "skills", "gsd-custom");
		mkdirSync(customSkillDir, { recursive: true });
		writeFileSync(
			join(customSkillDir, "SKILL.md"),
			["---", "name: gsd-custom", "description: independently authored gsd skill", "---", "custom body"].join("\n"),
		);
	});

	afterEach(() => {
		if (prevHome === undefined) delete process.env.HOME;
		else process.env.HOME = prevHome;
		for (const restore of envRestores.splice(0)) restore();
		rmSync(scratch, { recursive: true, force: true });
	});

	function writeLegacyGsdCoreFixture(claudeDir: string, skillName: string): void {
		const skillDir = join(claudeDir, "skills", skillName);
		mkdirSync(skillDir, { recursive: true });
		writeFileSync(
			join(skillDir, "SKILL.md"),
			["---", `name: ${skillName}`, "description: legacy gsd-core v1 skill", "---", "legacy body"].join("\n"),
		);
		writeFileSync(
			join(claudeDir, "gsd-file-manifest.json"),
			JSON.stringify({ files: { [`skills/${skillName}/SKILL.md`]: {} } }),
		);
	}

	function pushEnv(key: string, value: string): void {
		const prev = process.env[key];
		envRestores.push(() => {
			if (prev === undefined) delete process.env[key];
			else process.env[key] = prev;
		});
		process.env[key] = value;
	}

	function buildInteractiveOptions(): Record<string, unknown> {
		envRestores.push(setWorkflowMcpEnv({
			GSD_WORKFLOW_MCP_COMMAND: "node",
			GSD_WORKFLOW_MCP_NAME: "gsd-workflow",
			GSD_WORKFLOW_MCP_ARGS: JSON.stringify(["packages/mcp-server/dist/cli.js"]),
			GSD_WORKFLOW_MCP_ENV: JSON.stringify({ GSD_CLI_PATH: "/tmp/gsd" }),
			GSD_WORKFLOW_MCP_CWD: "/tmp/project",
		}));
		return buildSdkOptions("claude-sonnet-4-20250514", "test", undefined, {
			cwd: join(scratch, "project"),
		});
	}

	type PreToolUseDecision = {
		hookSpecificOutput?: { permissionDecision?: "allow" | "deny" | "ask"; permissionDecisionReason?: string };
	};

	function hasSkillHook(options: Record<string, unknown>): boolean {
		const hooks = options.hooks as { PreToolUse?: Array<{ matcher?: string }> } | undefined;
		return hooks?.PreToolUse?.some((entry) => entry.matcher === "Skill") ?? false;
	}

	async function invokeSkillHook(options: Record<string, unknown>, skillName: string): Promise<PreToolUseDecision> {
		const hooks = options.hooks as
			| { PreToolUse?: Array<{ matcher?: string; hooks: Array<(input: unknown) => Promise<PreToolUseDecision>> }> }
			| undefined;
		const skillMatcher = hooks?.PreToolUse?.find((entry) => entry.matcher === "Skill");
		assert.ok(skillMatcher, "expected a registered PreToolUse Skill hook matcher");
		return skillMatcher.hooks[0]({
			hook_event_name: "PreToolUse",
			tool_name: "Skill",
			tool_input: { skill: skillName },
			tool_use_id: "tu_guard_1",
		});
	}

	test("denies legacy gsd-core skills and points at the workflow MCP tools", async () => {
		const options = buildInteractiveOptions();
		const decision = await invokeSkillHook(options, "gsd-plan-phase");
		assert.equal(decision.hookSpecificOutput?.permissionDecision, "deny");
		assert.match(decision.hookSpecificOutput?.permissionDecisionReason ?? "", /mcp__gsd-workflow__gsd_/);
	});

	test("keeps independently authored gsd-* skills callable", async () => {
		const options = buildInteractiveOptions();
		const decision = await invokeSkillHook(options, "gsd-custom");
		assert.notEqual(decision.hookSpecificOutput?.permissionDecision, "deny");
	});

	test("registers no Skill hook during gsdPhase runs (auto-mode unchanged)", () => {
		envRestores.push(setWorkflowMcpEnv({
			GSD_WORKFLOW_MCP_COMMAND: "node",
			GSD_WORKFLOW_MCP_NAME: "gsd-workflow",
			GSD_WORKFLOW_MCP_ARGS: JSON.stringify(["packages/mcp-server/dist/cli.js"]),
			GSD_WORKFLOW_MCP_CWD: "/tmp/project",
		}));
		const options = buildSdkOptions("claude-sonnet-4-20250514", "test", undefined, {
			cwd: join(scratch, "project"),
			gsdPhase: "plan-milestone",
		});
		assert.equal(hasSkillHook(options), false);
		assert.ok((options.disallowedTools as string[]).includes("Skill"));
	});

	test("GSD_CLAUDE_CODE_LEGACY_SKILL_FILTER=0 removes the guard", () => {
		pushEnv("GSD_CLAUDE_CODE_LEGACY_SKILL_FILTER", "0");
		const options = buildInteractiveOptions();
		assert.equal(hasSkillHook(options), false);
	});
});

// ---------------------------------------------------------------------------
// #2742 — `extraOptions` is a pass-through channel, so a caller-supplied
// `hooks` key used to replace the whole key and silently unregister the
// native PreToolUse guards. Caller hooks must compose with them.
// ---------------------------------------------------------------------------

describe("stream-adapter — buildSdkOptions merges caller hooks with native guards", () => {
	function preToolUseMatchers(options: Record<string, unknown>): (string | undefined)[] {
		const hooks = options.hooks as { PreToolUse?: Array<{ matcher?: string }> } | undefined;
		return (hooks?.PreToolUse ?? []).map((entry) => entry.matcher);
	}

	test("caller-supplied PreToolUse hooks compose with the native guards instead of replacing them", async () => {
		const callerHook = async () => ({});
		const options = buildSdkOptions("claude-sonnet-4-20250514", "test", undefined, {
			cwd: "/tmp/project",
			hooks: { PreToolUse: [{ matcher: "WebFetch", hooks: [callerHook] }] },
		});
		const matchers = preToolUseMatchers(options);
		assert.ok(matchers.includes(PROJECTION_WRITE_GUARD_MATCHER));
		assert.ok(matchers.includes("Skill"));
		assert.ok(matchers.includes("WebFetch"));
		assert.equal(
			matchers.indexOf(PROJECTION_WRITE_GUARD_MATCHER),
			0,
			"native guards come first (deny precedence is order-independent, but native entries stay primary)",
		);
		// The retained projection write guard still denies with caller hooks present.
		const hooks = options.hooks as {
			PreToolUse: Array<{ matcher?: string; hooks: Array<(input: unknown) => Promise<{ hookSpecificOutput?: { permissionDecision?: string } }>> }>;
		};
		const writeEntry = hooks.PreToolUse.find((entry) =>
			new RegExp(`^(?:${entry.matcher})$`).test("Write"));
		assert.ok(writeEntry, "expected the native projection write guard to survive the merge");
		const decision = await writeEntry.hooks[0]({
			hook_event_name: "PreToolUse",
			tool_name: "Write",
			tool_input: { file_path: "/tmp/project/.gsd/milestones/M001/M001-ROADMAP.md", content: "x" },
			tool_use_id: "tu_merge_1",
		});
		assert.equal(decision.hookSpecificOutput?.permissionDecision, "deny");
	});

	test("caller hooks for other events keep the native PreToolUse guards", () => {
		const callerHook = async () => ({});
		const options = buildSdkOptions("claude-sonnet-4-20250514", "test", undefined, {
			cwd: "/tmp/project",
			hooks: { PostToolUse: [{ matcher: "Bash", hooks: [callerHook] }] },
		});
		const hooks = options.hooks as Record<string, Array<{ matcher?: string }>>;
		assert.ok(preToolUseMatchers(options).includes(PROJECTION_WRITE_GUARD_MATCHER));
		assert.deepEqual(hooks.PostToolUse?.map((entry) => entry.matcher), ["Bash"]);
	});

	test("malformed caller hook values are ignored and keep the native guards", () => {
		const options = buildSdkOptions("claude-sonnet-4-20250514", "test", undefined, {
			cwd: "/tmp/project",
			hooks: { PreToolUse: {} as unknown as unknown[], PostToolUse: "nope" },
		});
		const hooks = options.hooks as Record<string, Array<{ matcher?: string }>>;
		assert.ok(preToolUseMatchers(options).includes(PROJECTION_WRITE_GUARD_MATCHER));
		assert.equal(Array.isArray(hooks.PreToolUse), true);
		assert.ok(Array.isArray(hooks.PostToolUse) === false, "malformed event value must not land as a non-array");
	});

	test("no caller hooks leaves the native config untouched", () => {
		const options = buildSdkOptions("claude-sonnet-4-20250514", "test", undefined, {
			cwd: "/tmp/project",
		});
		assert.ok(preToolUseMatchers(options).includes(PROJECTION_WRITE_GUARD_MATCHER));
	});
});

// ---------------------------------------------------------------------------
// Projection write guard — Claude Code pre-executes Write/Edit/Bash, so the
// native tool_call guard never fires. The PreToolUse hook is the guard.
// ---------------------------------------------------------------------------

describe("stream-adapter — projection write guard", () => {
	type Decision = {
		hookSpecificOutput?: { permissionDecision?: "allow" | "deny" | "ask"; permissionDecisionReason?: string };
	};

	async function preToolUse(
		toolName: string,
		toolInput: Record<string, unknown>,
		gsdPhase?: string,
	): Promise<Decision> {
		const options = buildSdkOptions("claude-sonnet-4-20250514", "test", undefined, {
			cwd: "/tmp/project",
			...(gsdPhase ? { gsdPhase } : {}),
		});
		const hooks = options.hooks as
			| { PreToolUse?: Array<{ matcher?: string; hooks: Array<(input: unknown) => Promise<Decision>> }> }
			| undefined;
		const entry = hooks?.PreToolUse?.find((candidate) =>
			new RegExp(`^(?:${candidate.matcher})$`).test(toolName));
		assert.ok(entry, `expected a PreToolUse hook that matches ${toolName}`);
		return entry.hooks[0]({
			hook_event_name: "PreToolUse",
			tool_name: toolName,
			tool_input: toolInput,
			tool_use_id: "tu_projection_1",
		});
	}

	const roadmap = "/tmp/project/.gsd/milestones/M001/M001-ROADMAP.md";

	for (const [toolName, toolInput] of [
		["Write", { file_path: roadmap, content: "x" }],
		["Edit", { file_path: roadmap, old_string: "a", new_string: "b" }],
		["MultiEdit", { file_path: roadmap, edits: [] }],
		["Bash", { command: `echo "- [x] S01" >> ${roadmap}` }],
	] as const) {
		test(`denies ${toolName} on a managed projection and names the tool, in interactive and auto runs`, async () => {
			for (const gsdPhase of [undefined, "execute-task"]) {
				const decision = await preToolUse(toolName, toolInput, gsdPhase);
				assert.equal(decision.hookSpecificOutput?.permissionDecision, "deny");
				assert.match(decision.hookSpecificOutput?.permissionDecisionReason ?? "", /gsd_plan_milestone/);
			}
		});
	}

	test("denies writes to the root renders OVERRIDES.md and QUEUE-ORDER.json and names the owner", async () => {
		const overrides = await preToolUse("Edit", {
			file_path: "/tmp/project/.gsd/OVERRIDES.md", old_string: "a", new_string: "b",
		});
		const queueOrder = await preToolUse("Bash", { command: "echo '[]' > .gsd/QUEUE-ORDER.json" });
		assert.equal(overrides.hookSpecificOutput?.permissionDecision, "deny");
		assert.match(overrides.hookSpecificOutput?.permissionDecisionReason ?? "", /\/gsd steer/);
		assert.equal(queueOrder.hookSpecificOutput?.permissionDecision, "deny");
		assert.match(queueOrder.hookSpecificOutput?.permissionDecisionReason ?? "", /gsd_milestone_reorder/);
	});

	test("denies a write to STATE.md", async () => {
		const decision = await preToolUse("Write", { file_path: "/tmp/project/.gsd/STATE.md", content: "x" });
		assert.equal(decision.hookSpecificOutput?.permissionDecision, "deny");
	});

	test("allows source files and a bash read of a projection", async () => {
		const write = await preToolUse("Write", { file_path: "/tmp/project/src/app.ts", content: "x" });
		const read = await preToolUse("Bash", { command: `cat ${roadmap}` });
		assert.notEqual(write.hookSpecificOutput?.permissionDecision, "deny");
		assert.notEqual(read.hookSpecificOutput?.permissionDecision, "deny");
	});
});

// ---------------------------------------------------------------------------
// #2534 — background task results keep the turn open
// ---------------------------------------------------------------------------

function makeSdkResult(
	uuid: string,
	sessionId: string,
	overrides: Partial<Record<string, unknown>> = {},
): Record<string, unknown> {
	return {
		type: "result",
		subtype: "success",
		uuid,
		session_id: sessionId,
		duration_ms: 1,
		duration_api_ms: 1,
		is_error: false,
		num_turns: 1,
		result: "done",
		stop_reason: "end_turn",
		total_cost_usd: 0,
		usage: {
			input_tokens: 0,
			output_tokens: 0,
			cache_read_input_tokens: 0,
			cache_creation_input_tokens: 0,
		},
		...overrides,
	};
}

function makeSdkSystem(subtype: string, sessionId: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
	return { type: "system", subtype, uuid: `sys-${subtype}`, session_id: sessionId, ...extra };
}

describe("stream-adapter — background task results (#2534)", () => {
	test("keeps the turn open after a result while background tasks are pending and ends at the follow-up turn's result", async () => {
		const sid = "session-2534a";
		const stream = streamViaClaudeCode(
			{ id: "claude-sonnet-4-6" } as any,
			{ messages: [{ role: "user", content: "Dispatch agents and wait." } as Message] },
			{
				_skipWorkflowMcpPreflightForTest: true,
				async *_sdkQueryForTest() {
					yield { type: "stream_event", event: { type: "message_start", message: { model: "claude-sonnet-4-6" } }, parent_tool_use_id: null, uuid: "p1", session_id: sid };
					yield { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, parent_tool_use_id: null, uuid: "p1", session_id: sid };
					yield { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Waiting on the agents." } }, parent_tool_use_id: null, uuid: "p1", session_id: sid };
					yield { type: "stream_event", event: { type: "content_block_stop", index: 0 }, parent_tool_use_id: null, uuid: "p1", session_id: sid };
					yield makeSdkSystem("task_started", sid, { task_id: "task-1", description: "Agent: rewrite docs" });
					// First result: background task still pending — not terminal.
					yield makeSdkResult("r1", sid, { result: "Waiting on the agents.", total_cost_usd: 0.01 });
					yield makeSdkSystem("task_notification", sid, { task_id: "task-1", status: "completed", output_file: "/tmp/out", summary: "done" });
					// Follow-up turn the CLI runs for the notification.
					yield { type: "stream_event", event: { type: "message_start", message: { model: "claude-sonnet-4-6" } }, parent_tool_use_id: null, uuid: "p2", session_id: sid };
					yield { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, parent_tool_use_id: null, uuid: "p2", session_id: sid };
					yield { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "FINISHED" } }, parent_tool_use_id: null, uuid: "p2", session_id: sid };
					yield { type: "stream_event", event: { type: "content_block_stop", index: 0 }, parent_tool_use_id: null, uuid: "p2", session_id: sid };
					// Terminal result: nothing pending. total_cost_usd is cumulative.
					yield makeSdkResult("r2", sid, { result: "FINISHED", total_cost_usd: 0.03, num_turns: 2 });
				},
			} as any,
		);

		const events: any[] = [];
		for await (const event of stream) {
			events.push(event);
		}

		const done = events.filter((event) => event.type === "done");
		assert.equal(done.length, 1, "exactly one done event");
		assert.equal(events.some((event) => event.type === "error"), false);
		const texts = done[0].message.content
			.filter((block: any) => block.type === "text")
			.map((block: any) => block.text);
		assert.ok(texts.includes("Waiting on the agents."), "the finished turn's text must survive");
		assert.ok(texts.includes("FINISHED"), "the follow-up turn's text must be included");
		assert.equal(
			texts.filter((text: string) => text === "Waiting on the agents.").length,
			1,
			"the deferred result text must not be duplicated",
		);
		assert.equal(done[0].message.usage.cost.total, 0.03, "usage must come from the LAST (cumulative) result");
	});

	test("surfaces a waiting status while background tasks settle and clears it at the terminal result", async () => {
		const sid = "session-2534b";
		const statuses: string[] = [];
		const stream = streamViaClaudeCode(
			{ id: "claude-sonnet-4-6" } as any,
			{ messages: [{ role: "user", content: "Dispatch and wait." } as Message] },
			{
				_skipWorkflowMcpPreflightForTest: true,
				extensionUIContext: {
					setStatus(key: string, value: string) {
						if (key === "gsd-step") statuses.push(value);
					},
				},
				async *_sdkQueryForTest() {
					yield makeSdkSystem("task_started", sid, { task_id: "task-1", description: "Agent: x" });
					yield makeSdkSystem("task_started", sid, { task_id: "task-2", description: "Agent: y" });
					yield makeSdkResult("r1", sid, { result: "WAITING" });
					yield makeSdkSystem("task_notification", sid, { task_id: "task-1", status: "failed", output_file: "/tmp/out-1", summary: "boom" });
					yield makeSdkSystem("task_notification", sid, { task_id: "task-2", status: "completed", output_file: "/tmp/out-2", summary: "done" });
					// The follow-up turn produced no streamed content of its own; its
					// only output is the terminal result text.
					yield makeSdkResult("r2", sid, { result: "FINISHED" });
				},
			} as any,
		);

		const events: any[] = [];
		for await (const event of stream) {
			events.push(event);
		}

		assert.equal(events.some((event) => event.type === "error"), false);
		assert.ok(
			statuses.includes("Waiting for 2 background task(s) to finish (Esc stops them)"),
			`waiting status must count both tasks; got ${JSON.stringify(statuses)}`,
		);
		assert.ok(statuses.includes("Waiting for 1 background task(s) to finish (Esc stops them)"));
		assert.ok(statuses.includes("Background tasks finished; continuing the turn"));
		assert.equal(statuses[statuses.length - 1], "", "status must be cleared at the terminal result");
		const done = events.filter((event) => event.type === "done");
		assert.equal(done.length, 1);
		const texts = done[0].message.content
			.filter((block: any) => block.type === "text")
			.map((block: any) => block.text);
		assert.deepEqual(texts, ["WAITING", "FINISHED"]);
	});

	test("reports output from multiple deferred turns when the stream ends after both settle", async () => {
		const sid = "session-2534b2";
		const stream = streamViaClaudeCode(
			{ id: "claude-sonnet-4-6" } as any,
			{ messages: [{ role: "user", content: "Dispatch and wait." } as Message] },
			{
				_skipWorkflowMcpPreflightForTest: true,
				async *_sdkQueryForTest() {
					yield makeSdkSystem("init", sid, { tools: ["Read"] });
					yield makeSdkSystem("task_started", sid, { task_id: "task-1", description: "Agent: x" });
					yield makeSdkSystem("task_started", sid, { task_id: "task-2", description: "Agent: y" });
					// A complete assistant message that never built a partial: its text
					// must be captured once at the deferral, not re-appended later as
					// the scalar fallback.
					yield { type: "assistant", uuid: "a1", session_id: sid, parent_tool_use_id: null, message: { id: "msg-1", type: "message", role: "assistant", model: "claude-sonnet-4-6", content: [{ type: "text", text: "WAITING-ONE" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } };
					// First deferral (two tasks pending).
					yield makeSdkResult("r1", sid, { result: "WAITING-ONE" });
					yield makeSdkSystem("task_notification", sid, { task_id: "task-1", status: "completed", output_file: "/tmp/o1", summary: "done" });
					// Follow-up turn starts, then defers again on the remaining task.
					yield makeSdkSystem("init", sid, { tools: ["Read"] });
					yield makeSdkResult("r2", sid, { result: "WAITING-TWO" });
					yield makeSdkSystem("task_notification", sid, { task_id: "task-2", status: "completed", output_file: "/tmp/o2", summary: "done" });
					// The CLI exits after delivering the last notification without
					// needing another model turn.
				},
			} as any,
		);

		const events: any[] = [];
		for await (const event of stream) {
			events.push(event);
		}

		assert.equal(events.some((event) => event.type === "error"), false, "a settled multi-deferral turn must not report stream-exhausted");
		const done = events.filter((event) => event.type === "done");
		assert.equal(done.length, 1);
		const texts = done[0].message.content
			.filter((block: any) => block.type === "text")
			.map((block: any) => block.text);
		assert.deepEqual(texts, ["WAITING-ONE", "WAITING-TWO"]);
	});

	test("closes the SDK query when an error result lands with background tasks still pending", async () => {
		const sid = "session-2534c";
		let closeCalls = 0;
		const messages: Record<string, unknown>[] = [
			makeSdkSystem("task_started", sid, { task_id: "task-1", description: "Agent: x" }),
			makeSdkResult("r1", sid, {
				subtype: "error_during_execution",
				is_error: true,
				errors: ["boom"],
				result: undefined,
			}),
		];
		const queryResult = {
			close() {
				closeCalls += 1;
			},
			[Symbol.asyncIterator]() {
				let index = 0;
				return {
					next: async () =>
						index < messages.length
							? { value: messages[index++], done: false }
							: { value: undefined, done: true },
				};
			},
		};
		const stream = streamViaClaudeCode(
			{ id: "claude-sonnet-4-6" } as any,
			{ messages: [{ role: "user", content: "Go." } as Message] },
			{
				_skipWorkflowMcpPreflightForTest: true,
				_sdkQueryForTest: () => queryResult,
			} as any,
		);

		const events: any[] = [];
		for await (const event of stream) {
			events.push(event);
		}

		assert.equal(events.some((event) => event.type === "error"), true, "the error result must surface");
		assert.equal(closeCalls, 1, "the underlying query must be closed so pending tasks stop");
	});

	test("treats non-success result subtypes as terminal even when is_error is false", async () => {
		// The SDK can emit error_max_turns / error_max_budget_usd results with
		// is_error: false; deferring on those would keep the process alive after a
		// failed turn. Only success results may be deferred.
		const sid = "session-2534c2";
		let closeCalls = 0;
		const messages: Record<string, unknown>[] = [
			makeSdkSystem("task_started", sid, { task_id: "task-1", description: "Agent: x" }),
			makeSdkResult("r1", sid, {
				subtype: "error_max_turns",
				is_error: false,
				errors: ["max turns reached"],
				result: undefined,
			}),
		];
		const queryResult = {
			close() {
				closeCalls += 1;
			},
			[Symbol.asyncIterator]() {
				let index = 0;
				return {
					next: async () =>
						index < messages.length
							? { value: messages[index++], done: false }
							: { value: undefined, done: true },
				};
			},
		};
		const stream = streamViaClaudeCode(
			{ id: "claude-sonnet-4-6" } as any,
			{ messages: [{ role: "user", content: "Go." } as Message] },
			{
				_skipWorkflowMcpPreflightForTest: true,
				_sdkQueryForTest: () => queryResult,
			} as any,
		);

		const events: any[] = [];
		for await (const event of stream) {
			events.push(event);
		}

		assert.equal(closeCalls, 1, "a non-success result must not be deferred while tasks are pending");
		assert.equal(events.filter((event) => event.type === "done").length, 1);
	});

	test("reports deferred turn output when the stream ends with tasks still pending", async () => {
		const sid = "session-2534d";
		const stream = streamViaClaudeCode(
			{ id: "claude-sonnet-4-6" } as any,
			{ messages: [{ role: "user", content: "Go." } as Message] },
			{
				_skipWorkflowMcpPreflightForTest: true,
				async *_sdkQueryForTest() {
					yield makeSdkSystem("task_started", sid, { task_id: "task-1", description: "Agent: x" });
					yield makeSdkResult("r1", sid, { result: "WAITING" });
					// Stream ends (CLI killed the pending task on exit) — no follow-up
					// turn, no terminal result.
				},
			} as any,
		);

		const events: any[] = [];
		for await (const event of stream) {
			events.push(event);
		}

		const done = events.filter((event) => event.type === "done");
		assert.equal(done.length, 1, "a deferred result must end as done, not stream-exhausted");
		assert.equal(events.some((event) => event.type === "error"), false);
		const texts = done[0].message.content
			.filter((block: any) => block.type === "text")
			.map((block: any) => block.text);
		assert.ok(texts.includes("WAITING"), "the deferred turn's result text must be reported");
		assert.ok(
			texts.some((text: string) => text.includes("background task(s) were still running")),
			"undelivered background tasks must be surfaced",
		);
	});

	test("keeps stream-exhausted semantics when a started follow-up turn never finishes", async () => {
		const sid = "session-2534e";
		const stream = streamViaClaudeCode(
			{ id: "claude-sonnet-4-6" } as any,
			{ messages: [{ role: "user", content: "Go." } as Message] },
			{
				_skipWorkflowMcpPreflightForTest: true,
				async *_sdkQueryForTest() {
					yield makeSdkSystem("init", sid, { tools: ["Read"] });
					yield makeSdkSystem("task_started", sid, { task_id: "task-1", description: "Agent: x" });
					yield makeSdkResult("r1", sid, { result: "WAITING" });
					yield makeSdkSystem("task_notification", sid, { task_id: "task-1", status: "completed", output_file: "/tmp/out", summary: "done" });
					// The follow-up turn starts (its own init) and streams partially,
					// then the process dies without producing its `result`.
					yield makeSdkSystem("init", sid, { tools: ["Read"] });
					yield { type: "stream_event", event: { type: "message_start", message: { model: "claude-sonnet-4-6" } }, parent_tool_use_id: null, uuid: "p2", session_id: sid };
					yield { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, parent_tool_use_id: null, uuid: "p2", session_id: sid };
					yield { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "partial follow-u" } }, parent_tool_use_id: null, uuid: "p2", session_id: sid };
					// EOF without the follow-up turn's result.
				},
			} as any,
		);

		const events: any[] = [];
		for await (const event of stream) {
			events.push(event);
		}

		assert.equal(events.filter((event) => event.type === "done").length, 0, "an interrupted follow-up turn must not complete cleanly");
		const errors = events.filter((event) => event.type === "error");
		assert.equal(errors.length, 1);
		assert.equal(errors[0].error?.errorMessage, "stream_exhausted_without_result");
	});

	test("runs the tool-surface readiness gate on the first init only when a follow-up turn re-inits", async (t) => {
		const cwd = mkdtempSync(join(tmpdir(), "claude-sdk-bg-init-gate-"));
		t.after(() => rmSync(cwd, { recursive: true, force: true }));
		const context: Context = {
			systemPrompt: "UNIT: Run UAT",
			messages: [{ role: "user", content: "Run UAT." } as Message],
		};
		_setAutoActiveForTest(true);
		autoSession.currentUnit = { type: "run-uat", id: "M001/S001", startedAt: 0, workspaceRoot: cwd } as never;
		t.after(() => {
			autoSession.currentUnit = null;
			_setAutoActiveForTest(false);
		});
		const requiredTools = getRequiredWorkflowToolsForUnit("run-uat")
			.map((tool) => `mcp__gsd-workflow__${tool}`);
		const sid = "session-2534f";
		let queryCalls = 0;
		const stream = streamViaClaudeCode(
			{ id: "claude-sonnet-4-6" } as any,
			context,
			{
				cwd,
				_skipWorkflowMcpPreflightForTest: true,
				async *_sdkQueryForTest() {
					queryCalls += 1;
					yield {
						type: "system",
						subtype: "init",
						tools: requiredTools,
						mcp_servers: [{ name: "gsd-workflow", status: "connected" }],
					};
					yield makeSdkSystem("task_started", sid, { task_id: "task-1", description: "Agent: x" });
					yield makeSdkResult("r1", sid, { result: "WAITING" });
					// Follow-up turn re-inits with an empty tool surface; the gate
					// must not re-run (it would abort and re-run the whole prompt).
					yield {
						type: "system",
						subtype: "init",
						tools: [],
						mcp_servers: [{ name: "gsd-workflow", status: "connected" }],
					};
					yield makeSdkSystem("task_notification", sid, { task_id: "task-1", status: "completed", output_file: "/tmp/out", summary: "done" });
					yield { type: "stream_event", event: { type: "message_start", message: { model: "claude-sonnet-4-6" } }, parent_tool_use_id: null, uuid: "p2", session_id: sid };
					yield { type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, parent_tool_use_id: null, uuid: "p2", session_id: sid };
					yield { type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "FINISHED" } }, parent_tool_use_id: null, uuid: "p2", session_id: sid };
					yield { type: "stream_event", event: { type: "content_block_stop", index: 0 }, parent_tool_use_id: null, uuid: "p2", session_id: sid };
					yield makeSdkResult("r2", sid, { result: "FINISHED" });
				},
			} as any,
		);

		const events: any[] = [];
		for await (const event of stream) {
			events.push(event);
		}

		assert.equal(queryCalls, 1, "a follow-up-turn init must not restart the SDK query");
		assert.equal(events.some((event) => event.type === "error"), false);
		const done = events.filter((event) => event.type === "done");
		assert.equal(done.length, 1);
		const texts = done[0].message.content
			.filter((block: any) => block.type === "text")
			.map((block: any) => block.text);
		assert.ok(texts.includes("FINISHED"), "the follow-up turn's output must reach the user");
	});

	test("surfaces native background tasks in the worker registry for the dashboard (#2533)", async (t) => {
		resetWorkerRegistry();
		t.after(() => resetWorkerRegistry());
		const sid = "session-2533";
		const stream = streamViaClaudeCode(
			{ id: "claude-sonnet-4-6" } as any,
			{ messages: [{ role: "user", content: "Dispatch agents and wait." } as Message] },
			{
				_skipWorkflowMcpPreflightForTest: true,
				async *_sdkQueryForTest() {
					yield makeSdkSystem("task_started", sid, { task_id: "task-1", task_type: "local_agent", description: "Agent: rewrite docs" });
					yield makeSdkSystem("task_started", sid, { task_id: "task-2", task_type: "local_bash", description: "Bash: run tests" });
					yield makeSdkResult("r1", sid, { result: "WAITING" });
					// task-1 completes; task-2's process dies before any notification
					// arrives — the attempt-end cleanup must settle its row.
					yield makeSdkSystem("task_notification", sid, { task_id: "task-1", status: "completed", output_file: "/tmp/o1", summary: "done" });
					yield makeSdkResult("r2", sid, { result: "FINISHED" });
				},
			} as any,
		);

		const events: any[] = [];
		for await (const event of stream) {
			events.push(event);
		}

		assert.equal(events.some((event) => event.type === "error"), false);
		const workers = getActiveWorkers();
		assert.equal(workers.length, 2, "both native tasks must be visible as worker rows");
		assert.deepEqual(
			workers.map((worker) => worker.agent).sort(),
			["local_agent", "local_bash"],
		);
		for (const worker of workers) {
			assert.equal(worker.batchSize, 2, "the batch header total must grow with the fan-out");
		}
		const completed = workers.find((worker) => worker.task === "Agent: rewrite docs");
		assert.equal(completed?.status, "completed");
		const unsettled = workers.find((worker) => worker.task === "Bash: run tests");
		assert.equal(
			unsettled?.status,
			"failed",
			"a task whose notification never arrived must not linger as running",
		);
	});
});

// ---------------------------------------------------------------------------
// #2902 — the query prompt must hold the CLI's stdin open past the first
// result. The SDK closes stdin at the first `result` for a string prompt
// (single-turn classification) or for an iterable that ends; native Claude
// Code keeps the process alive past that result while background tasks run,
// and SDK hook callbacks (projection write guard matches Bash/Write/Edit)
// travel over stdin. With stdin closed, every hook-matched tool call after
// the first result is cancelled as the CLI's user-refusal text.
// ---------------------------------------------------------------------------

/** Pull every message out of a prompt iterable, bounded so a missing release fails loudly instead of hanging. */
async function drainPromptIterable(
	iterable: AsyncIterable<unknown>,
	onMessage: (message: unknown) => void,
	deadlineMs = 5_000,
): Promise<number> {
	const iterator = (iterable as AsyncIterable<unknown>)[Symbol.asyncIterator]();
	const deadline = Date.now() + deadlineMs;
	let count = 0;
	while (true) {
		const remaining = deadline - Date.now();
		let result: IteratorResult<unknown>;
		try {
			result = await Promise.race([
				iterator.next(),
				new Promise<never>((_, reject) => {
					const timer = setTimeout(
						() => reject(new Error(`prompt iterable did not complete within ${deadlineMs}ms (stdin hold never released?)`)),
						remaining,
					);
					if (typeof timer.unref === "function") timer.unref();
				}),
			]);
		} catch (error) {
			// Stop consuming; terminate the generator so a suspended hold cannot leak.
			await iterator.return?.(undefined);
			throw error;
		}
		if (result.done) return count;
		count++;
		onMessage(result.value);
	}
}

describe("stream-adapter — held-open query prompt (#2902)", () => {
	/**
	 * The prompt consumer runs on its own microtask cascade; give it a bounded
	 * window to record `entry` after the stream drained before asserting on it.
	 * A real hold leak (release never called) exhausts the window and fails the
	 * ordering assertions below with the full timeline.
	 */
	async function waitForTimelineEntry(timeline: string[], entry: string, deadlineMs = 2_000): Promise<void> {
		const deadline = Date.now() + deadlineMs;
		while (Date.now() < deadline && !timeline.includes(entry)) {
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
	}

	/** Consume the captured prompt the way the SDK's streamInput does, recording the timeline without escaping errors. */
	function consumePromptInBackground(
		getPrompt: () => unknown,
		timeline: string[],
		promptMessages: unknown[],
	): void {
		void (async () => {
			try {
				await drainPromptIterable(getPrompt() as AsyncIterable<unknown>, (message) => {
					timeline.push("prompt-message");
					promptMessages.push(message);
				});
				timeline.push("prompt-ended");
			} catch (error) {
				timeline.push(`prompt-consumer-error: ${error instanceof Error ? error.message : String(error)}`);
			}
		})();
	}

	test("passes an async-iterable prompt that yields the single user message and ends only when the attempt releases it", async () => {
		const sid = "session-2902a";
		const timeline: string[] = [];
		const promptMessages: unknown[] = [];
		async function* scenario() {
			timeline.push("terminal-result-yielded");
			yield makeSdkResult("r1", sid, { result: "PLAIN DONE" });
		}
		const stream = streamViaClaudeCode(
			{ id: "claude-sonnet-4-6" } as any,
			{ messages: [{ role: "user", content: "hello agent" } as Message] },
			{
				_skipWorkflowMcpPreflightForTest: true,
				_sdkQueryForTest: (queryArgs: { prompt: unknown }) => {
					consumePromptInBackground(() => queryArgs.prompt, timeline, promptMessages);
					return scenario();
				},
			} as any,
		);

		const events: any[] = [];
		for await (const event of stream) {
			events.push(event);
		}

		assert.equal(events.some((event) => event.type === "error"), false, "plain turn must complete cleanly");
		assert.equal(events.filter((event) => event.type === "done").length, 1, "plain turn must still end at its result");
		await waitForTimelineEntry(timeline, "prompt-ended");
		assert.ok(timeline.some((entry) => entry.startsWith("prompt-consumer-error")) === false, `prompt consumption must not throw; timeline: ${timeline.join(",")}`);
		assert.equal(
			promptMessages.length,
			1,
			`the prompt iterable must yield exactly one user message, got ${promptMessages.length}`,
		);
		const yielded = promptMessages[0] as any;
		assert.equal(yielded?.type, "user");
		assert.ok(
			JSON.stringify(yielded?.message?.content).includes("hello agent"),
			"the single yielded message must carry the turn's prompt text",
		);
		assert.ok(
			timeline.indexOf("prompt-ended") > timeline.indexOf("terminal-result-yielded"),
			`the prompt must stay open past the terminal result and end only on release; timeline: ${timeline.join(",")}`,
		);
	});

	test("keeps the prompt open across the #2534 background-task wait and releases at the terminal result", async () => {
		const sid = "session-2902b";
		const timeline: string[] = [];
		const promptMessages: unknown[] = [];
		async function* scenario() {
			yield makeSdkSystem("task_started", sid, { task_id: "task-1", description: "Agent: sleep" });
			timeline.push("deferred-result-yielded");
			yield makeSdkResult("r1", sid, { result: "WAITING" });
			timeline.push("deferred-result-delivered");
			// The #2534 deferral window: the CLI is alive past its first result.
			await new Promise((resolve) => setTimeout(resolve, 30));
			timeline.push("deferral-window-elapsed");
			yield makeSdkSystem("task_notification", sid, { task_id: "task-1", status: "completed", output_file: "/tmp/out", summary: "done" });
			timeline.push("terminal-result-yielded");
			yield makeSdkResult("r2", sid, { result: "FINISHED", num_turns: 2 });
		}
		const stream = streamViaClaudeCode(
			{ id: "claude-sonnet-4-6" } as any,
			{ messages: [{ role: "user", content: "Dispatch and wait." } as Message] },
			{
				_skipWorkflowMcpPreflightForTest: true,
				_sdkQueryForTest: (queryArgs: { prompt: unknown }) => {
					consumePromptInBackground(() => queryArgs.prompt, timeline, promptMessages);
					return scenario();
				},
			} as any,
		);

		const events: any[] = [];
		for await (const event of stream) {
			events.push(event);
		}

		assert.equal(events.some((event) => event.type === "error"), false, "background-task deferral must still complete cleanly");
		assert.equal(events.filter((event) => event.type === "done").length, 1);
		await waitForTimelineEntry(timeline, "prompt-ended");
		assert.ok(timeline.some((entry) => entry.startsWith("prompt-consumer-error")) === false, `prompt consumption must not throw (a plain string prompt has no async iterator, #2902); timeline: ${timeline.join(",")}`);
		assert.equal(promptMessages.length, 1, "exactly one user message must be injected across the whole wait");
		const endIdx = timeline.indexOf("prompt-ended");
		assert.ok(
			endIdx > timeline.indexOf("terminal-result-yielded"),
			`the prompt hold must span the entire background-task wait and release at the attempt's end; timeline: ${timeline.join(",")}`,
		);
		assert.ok(
			endIdx > timeline.indexOf("deferral-window-elapsed"),
			`stdin (the prompt iterable) must still be open mid-deferral; timeline: ${timeline.join(",")}`,
		);
		const texts = (events.find((event) => event.type === "done")?.message?.content ?? [])
			.filter((block: any) => block.type === "text")
			.map((block: any) => block.text);
		assert.ok(texts.includes("FINISHED"), "the follow-up result text must still reach the user");
	});

	test("holds the images iterable prompt open too, without changing what it yields", async () => {
		const sid = "session-2902c";
		const timeline: string[] = [];
		const promptMessages: unknown[] = [];
		async function* scenario() {
			// A dwell before the terminal result: pre-fix the images iterable ends
			// on its own within microseconds, so prompt-ended deterministically
			// lands before this marker; post-fix the hold keeps it open until the
			// attempt's release, strictly after it.
			await new Promise((resolve) => setTimeout(resolve, 20));
			timeline.push("terminal-result-yielded");
			yield makeSdkResult("r1", sid, { result: "IMAGE DONE" });
		}
		const stream = streamViaClaudeCode(
			{ id: "claude-sonnet-4-6" } as any,
			{
				messages: [
					{
						role: "user",
						content: [
							{ type: "text", text: "look at this" },
							{ type: "image", data: "data:image/png;base64,abc123", mimeType: "image/png" },
						],
					} as Message,
				],
			},
			{
				_skipWorkflowMcpPreflightForTest: true,
				_sdkQueryForTest: (queryArgs: { prompt: unknown }) => {
					consumePromptInBackground(() => queryArgs.prompt, timeline, promptMessages);
					return scenario();
				},
			} as any,
		);

		const events: any[] = [];
		for await (const event of stream) {
			events.push(event);
		}

		assert.equal(events.some((event) => event.type === "error"), false);
		await waitForTimelineEntry(timeline, "prompt-ended");
		assert.equal(promptMessages.length, 1, "the images prompt must still yield exactly one message");
		const content = JSON.stringify((promptMessages[0] as any)?.message?.content);
		assert.ok(content.includes("image"), "the yielded message must keep the image block");
		assert.ok(content.includes("look at this"), "the yielded message must keep the text block");
		assert.ok(
			timeline.indexOf("prompt-ended") > timeline.indexOf("terminal-result-yielded"),
			`the images prompt must be held open past the result too; timeline: ${timeline.join(",")}`,
		);
	});
});

// ---------------------------------------------------------------------------
// #2902 — characterization at the real vendored-SDK boundary: a string prompt
// is a single-turn query whose stdin the SDK closes at the first `result`,
// while a held-open iterable prompt keeps stdin open (hook callbacks answered)
// until the caller releases it. These pin the SDK contract the adapter's
// held-open prompt relies on; they speak the stream-json control protocol with
// a fixture CLI and never touch the network.
// ---------------------------------------------------------------------------

const STDIN_LIFECYCLE_FIXTURE_SOURCE = [
	"// Minimal stream-json stand-in for the Claude Code CLI (no network, no model).",
	"const obs = { hookResponse: null, stdinClosed: false, stdinClosedMs: null };",
	"let buffer = '';",
	"let callbackId = null;",
	"const send = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');",
	"const report = () => process.stderr.write('OBS ' + JSON.stringify(obs) + '\\n');",
	"process.stdin.setEncoding('utf8');",
	"process.stdin.on('data', (chunk) => {",
	"  buffer += chunk;",
	"  let i;",
	"  while ((i = buffer.indexOf('\\n')) !== -1) { handleLine(buffer.slice(0, i)); buffer = buffer.slice(i + 1); }",
	"});",
	"process.stdin.on('end', () => {",
	"  obs.stdinClosed = true;",
	"  obs.stdinClosedMs = Math.round(process.uptime() * 1000);",
	"  report();",
	"  process.exit(0);",
	"});",
	"function handleLine(line) {",
	"  if (!line.trim()) return;",
	"  let msg;",
	"  try { msg = JSON.parse(line); } catch { return; }",
	"  if (msg.type === 'control_response' && msg.response && msg.response.request_id === 'obs-hook-1') {",
	"    obs.hookResponse = msg.response.subtype || 'unknown';",
	"    report();",
	"    return;",
	"  }",
	"  if (msg.type === 'control_request' && msg.request && msg.request.subtype === 'initialize') {",
	"    const pre = (msg.request.hooks && msg.request.hooks.PreToolUse) || [];",
	"    callbackId = (pre[0] && pre[0].hookCallbackIds && pre[0].hookCallbackIds[0]) || null;",
	"    send({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id, response: {} } });",
	"  }",
	"}",
	"const sleep = (ms) => new Promise((r) => setTimeout(r, ms));",
	"async function main() {",
	"  send({ type: 'system', subtype: 'init', session_id: 'fixture', model: 'fixture', tools: [], mcp_servers: [], permissionMode: 'default', slash_commands: [] });",
	"  await sleep(250);",
	"  send({ type: 'result', subtype: 'success', is_error: false, duration_ms: 1, duration_api_ms: 1, num_turns: 1, session_id: 'fixture', total_cost_usd: 0, usage: {}, result: 'ok' });",
	"  await sleep(200);",
	"  if (obs.stdinClosed || process.stdin.readableEnded) {",
	"    obs.hookResponse = 'stdin-closed';",
	"  } else if (callbackId) {",
	"    send({ type: 'control_request', request_id: 'obs-hook-1', request: { subtype: 'hook_callback', callback_id: callbackId, input: { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'echo hi' } }, tool_use_id: 'tu_fixture' } });",
	"  } else {",
	"    obs.hookResponse = 'no-callback-id';",
	"  }",
	"  await sleep(1500);",
	"  if (obs.hookResponse === null) obs.hookResponse = 'timeout';",
	"  report();",
	"  process.exit(process.argv[2] === 'held' ? 3 : 0);",
	"}",
	"main();",
].join("\n");

function parseObsLines(stderrLines: string[]): any[] {
	const observations: any[] = [];
	for (const line of stderrLines) {
		for (const candidate of line.split("\n")) {
			if (!candidate.startsWith("OBS ")) continue;
			try {
				observations.push(JSON.parse(candidate.slice(4)));
			} catch {
				// Ignore partial stderr writes; the fixture newline-terminates its reports.
			}
		}
	}
	return observations;
}

async function waitForObs(
	stderrLines: string[],
	accept: (obs: any) => boolean,
	label: string,
	deadlineMs = 10_000,
): Promise<any> {
	const deadline = Date.now() + deadlineMs;
	while (Date.now() < deadline) {
		for (const obs of parseObsLines(stderrLines)) {
			if (accept(obs)) return obs;
			if (typeof obs.hookResponse === "string" && obs.hookResponse !== "success" && obs.stdinClosed) {
				assert.fail(`fixture saw stdin closed before the hook round trip (${label}): ${JSON.stringify(obs)}`);
			}
		}
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	assert.fail(`timed out waiting for a fixture observation (${label}); got: ${JSON.stringify(parseObsLines(stderrLines))}`);
}

async function drainWithDeadline(stream: AsyncIterable<unknown>, deadlineMs: number, label: string): Promise<number> {
	const deadline = Date.now() + deadlineMs;
	let count = 0;
	const iterator = stream[Symbol.asyncIterator]();
	while (true) {
		let result: IteratorResult<unknown>;
		try {
			result = await Promise.race([
				iterator.next(),
				new Promise<never>((_, reject) => {
					const timer = setTimeout(() => reject(new Error(`SDK query did not end within ${deadlineMs}ms (${label})`)), deadline - Date.now());
					if (typeof timer.unref === "function") timer.unref();
				}),
			]);
		} catch (error) {
			await iterator.return?.(undefined);
			throw error;
		}
		if (result.done) return count;
		count++;
	}
}

describe("stream-adapter — SDK stdin lifecycle at the query boundary (#2902)", () => {
	let fixtureDir: string;
	let fixturePath: string;

	function writeFixture(): void {
		fixtureDir = mkdtempSync(join(tmpdir(), "gsd-2902-stdin-"));
		fixturePath = join(fixtureDir, "fixture-cli.mjs");
		writeFileSync(fixturePath, STDIN_LIFECYCLE_FIXTURE_SOURCE);
	}

	test("a string prompt is single-turn: the SDK closes the CLI stdin at the first result", async () => {
		writeFixture();
		const { query } = (await import("@anthropic-ai/claude-agent-sdk")) as {
			query: (args: { prompt: unknown; options: Record<string, unknown> }) => AsyncIterable<unknown>;
		};
		const controller = new AbortController();
		const stderrLines: string[] = [];
		try {
			const stream = query({
				prompt: "say hi",
				options: {
					pathToClaudeCodeExecutable: fixturePath,
					cwd: fixtureDir,
					stderr: (data: string) => stderrLines.push(data),
					abortController: controller,
				},
			});
			await drainWithDeadline(stream, 15_000, "string prompt query");
			const obs = parseObsLines(stderrLines).find((candidate) => candidate.stdinClosed);
			assert.ok(obs, `the fixture must have observed stdin closing; stderr: ${JSON.stringify(stderrLines)}`);
			assert.ok(obs.hookResponse !== "success", "no hook callback may be answered after the single-turn stdin close");
			assert.ok(
				typeof obs.stdinClosedMs === "number" && obs.stdinClosedMs < 5_000,
				`stdin must close promptly at the first result, got stdinClosedMs=${obs.stdinClosedMs}`,
			);
		} finally {
			controller.abort();
		}
	});

	test("a held-open iterable prompt keeps stdin open (hook callback answered) and release ends the query", async () => {
		writeFixture();
		const { query } = (await import("@anthropic-ai/claude-agent-sdk")) as {
			query: (args: { prompt: unknown; options: Record<string, unknown> }) => AsyncIterable<unknown>;
		};
		const controller = new AbortController();
		const stderrLines: string[] = [];
		let release!: () => void;
		const released = new Promise<void>((resolve) => {
			release = resolve;
		});
		const heldPrompt = {
			async *[Symbol.asyncIterator]() {
				yield {
					type: "user",
					message: { role: "user", content: [{ type: "text", text: "say hi" }] },
					parent_tool_use_id: null,
				};
				await released;
			},
		};
		try {
			const stream = query({
				prompt: heldPrompt,
				options: {
					pathToClaudeCodeExecutable: fixturePath,
					cwd: fixtureDir,
					stderr: (data: string) => stderrLines.push(data),
					abortController: controller,
					hooks: {
						PreToolUse: [
							{
								matcher: "Bash",
								hooks: [async () => ({ continue: true })],
							},
						],
					},
				},
			});
			// Consume the stream in the background like the adapter's pump does; the
			// hook round trip happens on the stdin control channel, not the stream.
			const drained = drainWithDeadline(stream, 15_000, "held prompt query");
			const obs = await waitForObs(stderrLines, (candidate) => candidate.hookResponse === "success", "hook callback while stdin held open");
			assert.equal(obs.stdinClosed, false, "stdin must still be open when the hook callback is answered");
			release();
			await drained;
			const closed = parseObsLines(stderrLines).find((candidate) => candidate.stdinClosed);
			assert.ok(closed, `stdin must close after release; stderr: ${JSON.stringify(stderrLines)}`);
		} finally {
			release();
			controller.abort();
		}
	});
});

// ---------------------------------------------------------------------------
// #2904 — the held-open prompt (#2903) switches off the CLI's own wind-down
// (the print-mode grace and the CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS ceiling
// only run once the CLI's input is closed), so a deferred `result` (#2534)
// waits forever on a lost task_notification, an ambient monitor, a completion
// that starts no follow-up turn, or a stuck task. The fakes below mirror the
// real held-open binary: alive while the prompt (stdin) is open, exiting once
// the adapter releases the hold.
// ---------------------------------------------------------------------------

/** Timings helper env keys, mirroring resolveBackgroundWaitTimings. */
const BG_WAIT_ENV_KEYS = [
	"GSD_CLAUDE_CODE_BG_IDLE_TIMEOUT_MS",
	"GSD_CLAUDE_CODE_BG_SETTLE_MS",
	"GSD_CLAUDE_CODE_BG_STOP_GRACE_MS",
] as const;

/** Consume the adapter stream with a per-event deadline so a hang fails loudly instead of stalling the suite. */
async function collectStreamEventsWithDeadline(
	stream: AsyncIterable<unknown>,
	deadlineMs: number,
	label: string,
): Promise<unknown[]> {
	const events: unknown[] = [];
	const iterator = (stream as AsyncIterable<unknown>)[Symbol.asyncIterator]();
	while (true) {
		const result = await Promise.race([
			iterator.next(),
			new Promise<never>((_, reject) => {
				const timer = setTimeout(
					() => reject(new Error(`${label}: no stream event within ${deadlineMs}ms (background wait hung?)`)),
					deadlineMs,
				);
				if (typeof timer.unref === "function") timer.unref();
			}),
		]);
		if (result.done) return events;
		events.push(result.value);
	}
}

/** Run `fn` after `ms` without holding the event loop open if the test already ended. */
function delayed(ms: number, fn: () => void): void {
	const timer = setTimeout(fn, ms);
	if (typeof timer.unref === "function") timer.unref();
}

/**
 * A pushable message stream plus the `stopTask` control the real SDK Query
 * exposes. `attach` starts a background consumer of the query prompt so the
 * fake "process" exits exactly when the adapter releases the hold.
 */
function makeHeldOpenQuery(initial: unknown[], onStop?: (taskId: string) => void) {
	const queue: unknown[] = [];
	let wake: (() => void) | null = null;
	let ended = false;
	const push = (message: unknown): void => {
		queue.push(message);
		wake?.();
		wake = null;
	};
	const end = (): void => {
		ended = true;
		wake?.();
		wake = null;
	};
	for (const message of initial) push(message);
	const stopCalls: string[] = [];
	const queryResult = {
		stopTask: async (taskId: string) => {
			stopCalls.push(taskId);
			onStop?.(taskId);
		},
		async *[Symbol.asyncIterator]() {
			while (true) {
				if (queue.length > 0) {
					const next = queue.shift();
					if (next === undefined) throw new Error("FAKE BUG: shifted undefined from queue of length " + queue.length);
					yield next;
					continue;
				}
				if (ended) return;
				await new Promise<void>((resolve) => {
					wake = resolve;
				});
			}
		},
	};
	let promptReleased = false;
	return {
		queryResult,
		stopCalls,
		push,
		get promptReleased() {
			return promptReleased;
		},
		attach(queryArgs: { prompt: unknown }): unknown {
			void (async () => {
				const iterator = (queryArgs.prompt as AsyncIterable<unknown>)[Symbol.asyncIterator]();
				while (true) {
					const step = await iterator.next();
					if (step.done) break;
				}
				promptReleased = true;
				end();
			})();
			return queryResult;
		},
	};
}

describe("stream-adapter — background-task wait bounds (#2904)", () => {
	function withBackgroundWaitEnv(values: Partial<Record<(typeof BG_WAIT_ENV_KEYS)[number], string>>): () => void {
		const previous: Partial<Record<(typeof BG_WAIT_ENV_KEYS)[number], string | undefined>> = {};
		for (const key of BG_WAIT_ENV_KEYS) {
			previous[key] = process.env[key];
			delete process.env[key];
		}
		for (const [key, value] of Object.entries(values)) {
			process.env[key as (typeof BG_WAIT_ENV_KEYS)[number]] = value;
		}
		return () => {
			for (const key of BG_WAIT_ENV_KEYS) {
				if (previous[key] === undefined) delete process.env[key];
				else process.env[key] = previous[key];
			}
		};
	}

	function deferredWaitScenario(sid: string, initial: unknown[], onStop?: (taskId: string) => void) {
		const fake = makeHeldOpenQuery(initial, onStop);
		const stream = streamViaClaudeCode(
			{ id: "claude-sonnet-4-6" } as any,
			{ messages: [{ role: "user", content: "Dispatch and wait." } as Message] },
			{
				_skipWorkflowMcpPreflightForTest: true,
				_sdkQueryForTest: (queryArgs: { prompt: unknown }) => fake.attach(queryArgs),
			} as any,
		);
		return { fake, stream };
	}

	function doneTexts(events: any[]): string[] {
		const done = events.filter((event) => event.type === "done");
		assert.equal(done.length, 1, `exactly one done event, got ${done.length}`);
		return done[0].message.content
			.filter((block: any) => block.type === "text")
			.map((block: any) => block.text as string);
	}

	test("timings resolve from the environment with defaults, overrides and fallback for garbage", async () => {
		// Dynamic import so a pre-fix tree fails only this test, not the whole
		// file's module load (the export is part of the fix).
		const adapter = await import("../stream-adapter.ts") as Record<string, unknown>;
		const resolve = adapter.resolveBackgroundWaitTimings as ((env?: NodeJS.ProcessEnv) => Record<string, number>) | undefined;
		assert.equal(typeof resolve, "function", "resolveBackgroundWaitTimings must be exported");
		const defaults = resolve!({} as NodeJS.ProcessEnv);
		assert.equal(defaults.idleTimeoutMs, 30 * 60 * 1000);
		assert.equal(defaults.settleMs, 10_000);
		assert.equal(defaults.stopGraceMs, 60_000);
		const overridden = resolve!({
			GSD_CLAUDE_CODE_BG_IDLE_TIMEOUT_MS: "0",
			GSD_CLAUDE_CODE_BG_SETTLE_MS: "250",
			GSD_CLAUDE_CODE_BG_STOP_GRACE_MS: "-5",
		} as NodeJS.ProcessEnv);
		assert.equal(overridden.idleTimeoutMs, 0, "idle limit 0 must disable the idle stop");
		assert.equal(overridden.settleMs, 250);
		assert.equal(overridden.stopGraceMs, 60_000, "a negative value must fall back to the default");
	});

	test("a lost task_notification is healed by background_tasks_changed (REPLACE reconcile)", async () => {
		const sid = "session-2904a";
		const restore = withBackgroundWaitEnv({ GSD_CLAUDE_CODE_BG_SETTLE_MS: "300" });
		try {
			const { fake, stream } = deferredWaitScenario(sid, [
				makeSdkSystem("task_started", sid, { task_id: "task-1", description: "Agent: lost notification" }),
				makeSdkResult("r1", sid, { result: "WAITING" }),
				// The notification for task-1 was lost; the CLI's next membership
				// change reports the truth: nothing is running any more.
				makeSdkSystem("background_tasks_changed", sid, { tasks: [] }),
			]);
			const events = await collectStreamEventsWithDeadline(stream, 10_000, "reconcile");
			assert.equal(events.some((event) => (event as any).type === "error"), false);
			const texts = doneTexts(events);
			assert.ok(texts.includes("WAITING"), `the deferred result must be reported; got ${JSON.stringify(texts)}`);
			assert.ok(
				!texts.some((text) => text.includes("still running")),
				`the set was healed, no abandonment note expected; got ${JSON.stringify(texts)}`,
			);
			assert.deepEqual(fake.stopCalls, [], "reconcile must end the wait without stopping anything");
		} finally {
			restore();
		}
	});

	test("an ambient monitor is never counted, so the deferred wait settles on its own", async () => {
		const sid = "session-2904b";
		const restore = withBackgroundWaitEnv({ GSD_CLAUDE_CODE_BG_SETTLE_MS: "300" });
		try {
			const { fake, stream } = deferredWaitScenario(sid, [
				makeSdkSystem("task_started", sid, { task_id: "monitor-1", description: "ambient monitor", ambient: true }),
				makeSdkResult("r1", sid, { result: "WAITING" }),
			]);
			const events = await collectStreamEventsWithDeadline(stream, 10_000, "ambient");
			assert.equal(events.some((event) => (event as any).type === "error"), false);
			const texts = doneTexts(events);
			assert.ok(texts.includes("WAITING"), `the deferred result must be reported; got ${JSON.stringify(texts)}`);
			assert.ok(
				!texts.some((text) => text.includes("still running")),
				`an ambient monitor must not hold the wait; got ${JSON.stringify(texts)}`,
			);
			assert.deepEqual(fake.stopCalls, [], "nothing may be stopped for an ambient-only wait");
		} finally {
			restore();
		}
	});

	test("a silent task is stopped after the idle limit and the follow-up turn still sees stdin open", async () => {
		const sid = "session-2904c";
		const restore = withBackgroundWaitEnv({
			GSD_CLAUDE_CODE_BG_IDLE_TIMEOUT_MS: "1200",
			GSD_CLAUDE_CODE_BG_SETTLE_MS: "300",
			GSD_CLAUDE_CODE_BG_STOP_GRACE_MS: "5000",
		});
		try {
			// The CLI runs a follow-up turn for the stopped task — the fake can
			// only deliver it while the hold is still open (before its own exit),
			// so "STOPPED DONE" arriving at all proves stdin stayed open (#2902).
			let deliverFollowUp: ((taskId: string) => void) | undefined;
			const { fake, stream } = deferredWaitScenario(
				sid,
				[
					makeSdkSystem("task_started", sid, { task_id: "task-1", description: "Agent: silent" }),
					makeSdkResult("r1", sid, { result: "WAITING" }),
				],
				(taskId) => deliverFollowUp?.(taskId),
			);
			deliverFollowUp = (taskId) => {
				fake.push({
					type: "assistant",
					uuid: `a-${taskId}`,
					session_id: sid,
					parent_tool_use_id: null,
					message: {
						id: `msg-${taskId}`,
						type: "message",
						role: "assistant",
						model: "claude-sonnet-4-6",
						content: [{ type: "text", text: "STOPPED" }],
						stop_reason: "end_turn",
						usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
					},
				});
				fake.push(makeSdkResult("r2", sid, { result: "STOPPED DONE", num_turns: 2 }));
			};
			const events = await collectStreamEventsWithDeadline(stream, 15_000, "idle stop");
			assert.equal(events.some((event) => (event as any).type === "error"), false);
			assert.deepEqual(fake.stopCalls, ["task-1"], "the idle stop must stop the silent task");
			const texts = doneTexts(events);
			assert.ok(texts.includes("STOPPED DONE"), `the follow-up turn's result must be delivered; got ${JSON.stringify(texts)}`);
			assert.ok(
				texts.some((text) => /Stopped 1 background task\(s\) after .* without progress\./.test(text)),
				`the stop note must be appended; got ${JSON.stringify(texts)}`,
			);
			assert.equal(fake.promptReleased, true, "the hold must release once the turn ends");
		} finally {
			restore();
		}
	});

	test("a task that ignores the stop gets the hold released after the stop grace", async () => {
		const sid = "session-2904d";
		const restore = withBackgroundWaitEnv({
			GSD_CLAUDE_CODE_BG_IDLE_TIMEOUT_MS: "1000",
			GSD_CLAUDE_CODE_BG_SETTLE_MS: "250",
			GSD_CLAUDE_CODE_BG_STOP_GRACE_MS: "700",
		});
		try {
			const { fake, stream } = deferredWaitScenario(sid, [
				makeSdkSystem("task_started", sid, { task_id: "task-1", description: "Agent: unstopped" }),
				makeSdkResult("r1", sid, { result: "WAITING" }),
			]);
			const events = await collectStreamEventsWithDeadline(stream, 15_000, "stop grace");
			assert.equal(events.some((event) => (event as any).type === "error"), false);
			assert.deepEqual(fake.stopCalls, ["task-1"]);
			assert.equal(fake.promptReleased, true, "the stop grace must release the hold even without notifications");
			const texts = doneTexts(events);
			assert.ok(
				texts.some((text) => text.includes("1 background task(s) were still running")),
				`the still-running note must be present; got ${JSON.stringify(texts)}`,
			);
			assert.ok(
				texts.some((text) => /Stopped 1 background task\(s\) after .* without progress\./.test(text)),
				`the stop note must be present; got ${JSON.stringify(texts)}`,
			);
		} finally {
			restore();
		}
	});

	test("a quiet follow-up turn is never released mid-turn (no #2902 regression)", async () => {
		const sid = "session-2904e";
		const restore = withBackgroundWaitEnv({
			GSD_CLAUDE_CODE_BG_IDLE_TIMEOUT_MS: "1200",
			GSD_CLAUDE_CODE_BG_SETTLE_MS: "300",
			GSD_CLAUDE_CODE_BG_STOP_GRACE_MS: "800",
		});
		try {
			let deliverFollowUp: (() => void) | undefined;
			const { fake, stream } = deferredWaitScenario(sid, [
				makeSdkSystem("task_started", sid, { task_id: "task-1", description: "Agent: quick" }),
				makeSdkResult("r1", sid, { result: "WAITING" }),
			]);
			// The completion starts a follow-up turn whose only streamed content
			// arrives after a quiet 2.6s stretch — longer than the settle, idle
			// and grace timings above.
			delayed(200, () => {
				fake.push(makeSdkSystem("task_notification", sid, { task_id: "task-1", status: "completed", output_file: "/tmp/out", summary: "done" }));
				fake.push({
					type: "stream_event",
					event: { type: "message_start", message: { model: "claude-sonnet-4-6" } },
					parent_tool_use_id: null,
					uuid: "p1",
					session_id: sid,
				});
				delayed(2600, () => deliverFollowUp?.());
			});
			deliverFollowUp = () => {
				fake.push({ type: "stream_event", event: { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }, parent_tool_use_id: null, uuid: "p1", session_id: sid });
				fake.push({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "LATE FOLLOWUP" } }, parent_tool_use_id: null, uuid: "p1", session_id: sid });
				fake.push({ type: "stream_event", event: { type: "content_block_stop", index: 0 }, parent_tool_use_id: null, uuid: "p1", session_id: sid });
				fake.push(makeSdkResult("r2", sid, { result: "LATE DONE", num_turns: 2 }));
			};
			const events = await collectStreamEventsWithDeadline(stream, 15_000, "quiet follow-up");
			assert.equal(events.some((event) => (event as any).type === "error"), false);
			assert.deepEqual(fake.stopCalls, [], "a live follow-up turn must never be stopped");
			const texts = doneTexts(events);
			assert.ok(texts.includes("LATE FOLLOWUP"), `the quiet follow-up text must survive; got ${JSON.stringify(texts)}`);
			assert.ok(texts.includes("LATE DONE"));
			assert.ok(
				!texts.some((text) => text.includes("without progress") || text.includes("still running")),
				`no abandonment notes expected; got ${JSON.stringify(texts)}`,
			);
		} finally {
			restore();
		}
	});

	test("idle limit 0 disables the idle stop", async () => {
		const sid = "session-2904f";
		const restore = withBackgroundWaitEnv({
			GSD_CLAUDE_CODE_BG_IDLE_TIMEOUT_MS: "0",
			GSD_CLAUDE_CODE_BG_SETTLE_MS: "250",
		});
		try {
			const { fake, stream } = deferredWaitScenario(sid, [
				makeSdkSystem("task_started", sid, { task_id: "task-1", description: "Agent: long but alive" }),
				makeSdkResult("r1", sid, { result: "WAITING" }),
			]);
			// Well past where a (disabled) idle stop would have fired, the task
			// completes and the CLI runs the follow-up turn to its result.
			delayed(700, () => {
				fake.push(makeSdkSystem("task_notification", sid, { task_id: "task-1", status: "completed", output_file: "/tmp/out", summary: "done" }));
				fake.push(makeSdkResult("r2", sid, { result: "FINISHED", num_turns: 2 }));
			});
			const events = await collectStreamEventsWithDeadline(stream, 10_000, "idle 0");
			assert.equal(events.some((event) => (event as any).type === "error"), false);
			assert.deepEqual(fake.stopCalls, [], "idle limit 0 must disable the idle stop");
			const texts = doneTexts(events);
			assert.ok(texts.includes("FINISHED"), `the follow-up result must be delivered; got ${JSON.stringify(texts)}`);
		} finally {
			restore();
		}
	});
});
