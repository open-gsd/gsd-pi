import { createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall, type Message } from "@gsd/pi-ai";
import { obj } from "@gsd/pi-schema";
import { expect, it } from "vitest";
import { runAgentLoop, runToolCall } from "../src/agent-loop.js";
import type { AgentEvent, AgentTool, AgentToolCall, ToolExecutionMode } from "../src/types.js";

const external = {
	...fauxToolCall("Glob", {}, { id: "glob" }),
	externalResult: { content: "src/index.ts", details: { source: "cli" } },
};
const save = {
	...fauxToolCall("save", {}, { id: "save" }),
	externalResult: { content: [fauxText("denied")], isError: true },
};
const local = fauxToolCall("save", {}, { id: "local" });

async function run(
	calls: AgentToolCall[],
	{ toolExecution = "parallel", truncate = false, abort = false }: {
		toolExecution?: ToolExecutionMode;
		truncate?: boolean;
		abort?: boolean;
	} = {},
) {
	const provider = createFauxCore({});
	provider.setResponses([
		fauxAssistantMessage([...calls, fauxText("done")], { stopReason: truncate ? "length" : "toolUse" }),
		fauxAssistantMessage("follow-up"),
	]);
	const dispatched: string[] = [];
	const tool: AgentTool = {
		name: "save",
		label: "Save",
		description: "Save",
		parameters: obj({}),
		async execute(id) {
			dispatched.push("execute " + id);
			return { content: [fauxText("saved")], details: {} };
		},
	};
	const controller = new AbortController();
	const events: AgentEvent[] = [];
	const messages = await runAgentLoop(
		[{ role: "user", content: "go", timestamp: Date.now() }],
		{ messages: [], tools: [tool] },
		{
			model: provider.getModel(),
			convertToLlm: (messages) => messages as Message[],
			toolExecution,
			beforeToolCall: async ({ toolCall }) => {
				dispatched.push("before " + toolCall.id);
				return undefined;
			},
			afterToolCall: async ({ toolCall }) => {
				dispatched.push("after " + toolCall.id);
				return undefined;
			},
		},
		(event) => {
			events.push(event);
			if (abort && event.type === "message_end" && event.message.role === "assistant") controller.abort();
		},
		controller.signal,
		provider.streamSimple,
	);
	const results = messages.filter((m) => m.role === "toolResult");
	return { requests: provider.state.callCount, events, dispatched, results };
}

it.each(["parallel", "sequential"] as const)("finishes a %s external batch in one assistant turn (#654, #3459)", async (toolExecution) => {
	const { requests, events, dispatched, results } = await run([external, save], { toolExecution });
	expect(dispatched).toEqual([]);
	expect(requests).toBe(1);
	expect(events.filter((e) => e.type === "message_start" && e.message.role === "assistant")).toHaveLength(1);
	expect(events.filter((e) => e.type === "tool_execution_start").map((e) => e.toolCallId)).toEqual(["glob", "save"]);
	expect(events.filter((e) => e.type === "tool_execution_end")).toMatchObject([
		{ toolCallId: "glob", isError: false, result: { content: [fauxText("src/index.ts")] } },
		{ toolCallId: "save", isError: true, result: { content: [fauxText("denied")] } },
	]);
	expect(results).toMatchObject([
		{ toolCallId: "glob", isError: false, details: { source: "cli" }, content: [fauxText("src/index.ts")] },
		{ toolCallId: "save", isError: true, details: {}, content: [fauxText("denied")] },
	]);
});

it("runs hooks and continues only for the local call in a mixed batch", async () => {
	const { requests, dispatched, results } = await run([save, local]);
	expect(dispatched).toEqual(["before local", "execute local", "after local"]);
	expect(requests).toBe(2);
	expect(results.map((r) => r.content)).toEqual([[fauxText("denied")], [fauxText("saved")]]);
});

it("keeps completed results when aborted after the assistant message", async () => {
	const { requests, results } = await run([external], { abort: true });
	expect(results).toMatchObject([{ isError: false, content: [fauxText("src/index.ts")] }]);
	expect(requests).toBe(1);
});

it("does not retry completed tools after an output limit", async () => {
	const { requests, results } = await run([save], { truncate: true });
	expect(results).toMatchObject([{ isError: true, content: [fauxText("denied")] }]);
	expect(requests).toBe(1);
});

it("rejects only unfinished calls in a truncated mixed batch", async () => {
	const { requests, dispatched, results } = await run([external, local], { truncate: true });
	expect(dispatched).toEqual([]);
	expect(requests).toBe(2);
	expect(results).toMatchObject([
		{ isError: false, content: [fauxText("src/index.ts")] },
		{ isError: true, content: [{ text: expect.stringContaining("output token limit") }] },
	]);
});

it("returns the completed result to direct callers", async () => {
	const outcome = await runToolCall(external, {
		tools: [], assistantMessage: fauxAssistantMessage(external), context: { messages: [] },
	});
	expect(outcome).toMatchObject({
		isError: false, result: { content: [fauxText("src/index.ts")], terminate: true },
	});
});

it.each([{ content: "" }, { content: [] }, {}])("keeps an empty completed result %j", async (externalResult) => {
	const { requests, dispatched, results } = await run([{ ...save, externalResult }]);
	expect(requests).toBe(1);
	expect(dispatched).toEqual([]);
	expect(results).toMatchObject([{ toolCallId: "save", isError: false, content: [fauxText("")] }]);
});
