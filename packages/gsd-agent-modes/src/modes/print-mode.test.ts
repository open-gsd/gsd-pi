import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentSession } from "@gsd/agent-core";
import type { AgentMessage } from "@gsd/pi-agent-core";
import type { AssistantMessage } from "@gsd/pi-ai";
import { runPrintMode } from "./print-mode.js";

const PAUSED = "The provider paused this turn before it finished. Please retry.";

const user = (text: string): AgentMessage => ({ role: "user", content: text, timestamp: 0 });

const assistant = (texts: string[], extra: Partial<AssistantMessage> = {}): AgentMessage => ({
	role: "assistant",
	content: texts.map((text) => ({ type: "text", text })),
	api: "anthropic-messages",
	provider: "claude-code",
	model: "local",
	usage: {
		input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason: "stop",
	timestamp: 0,
	...extra,
});

const toolResult = (id: string): AgentMessage => ({
	role: "toolResult",
	toolCallId: id,
	toolName: "Read",
	content: [{ type: "text", text: `output of ${id}` }],
	isError: false,
	timestamp: 0,
});

/** An assistant message with text and tool calls. The provider finished the calls in `external`. */
const calling = (text: string, local: string[], external: string[], isError = false): AgentMessage => {
	const message = assistant([text], { stopReason: local.length > 0 ? "toolUse" : "stop" }) as AssistantMessage;
	for (const id of [...local, ...external]) {
		message.content.push({
			type: "toolCall", id, name: "Read", arguments: {},
			...(external.includes(id) && { externalResult: { content: [{ type: "text", text: `output of ${id}` }], isError } }),
		});
	}
	return message;
};

const custom: AgentMessage = {
	role: "custom", customType: "notice", content: "a notice", display: true, timestamp: 0,
};

/** A session that adds the given messages when it gets a prompt. */
function fakeSession(turn: AgentMessage[]) {
	const messages: AgentMessage[] = [];
	const events: unknown[] = [];
	let listener = (_event: unknown) => {};
	const session = {
		state: { messages },
		sessionManager: { getHeader: () => ({ type: "session", id: "s1" }) },
		async bindExtensions() {},
		subscribe(next: (event: unknown) => void) {
			listener = next;
			return () => {};
		},
		async prompt() {
			for (const message of turn) {
				messages.push(message);
				const event = { type: "message_end", message };
				events.push(event);
				listener(event);
			}
		},
	};
	return { session: session as unknown as AgentSession, events };
}

const cases: { name: string; turn: AgentMessage[]; out?: string[]; err?: string[] }[] = [
	{ name: "prints the answer before one tool result", turn: [assistant(["done"]), toolResult("a")], out: ["done"] },
	{
		name: "prints the answer before several tool results",
		turn: [assistant(["done"]), toolResult("a"), toolResult("b"), toolResult("c")],
		out: ["done"],
	},
	{
		name: "prints every text block of the answer before a tool result once",
		turn: [assistant(["first", "second"]), toolResult("a")],
		out: ["first", "second"],
	},
	{
		name: "reports an error before a tool result",
		turn: [assistant(["partial"], { stopReason: "error", errorMessage: "provider failure" }), toolResult("a")],
		err: ["provider failure"],
	},
	{
		name: "reports an abort before a tool result",
		turn: [assistant(["partial"], { stopReason: "aborted" }), toolResult("a")],
		err: ["Request aborted"],
	},
	{
		name: "reports a paused web search before a tool result",
		turn: [assistant(["partial"], { stopReason: "error", errorMessage: PAUSED }), toolResult("a")],
		err: [PAUSED],
	},
	{ name: "prints an answer that is last", turn: [assistant(["done"])], out: ["done"] },
	{
		name: "prints the answer after a local tool",
		turn: [assistant(["looking"], { stopReason: "toolUse" }), toolResult("a"), assistant(["done"])],
		out: ["done"],
	},
	{ name: "prints nothing when a custom message is last", turn: [assistant(["done"]), custom] },
	{
		name: "prints nothing when a custom message is before the tool result",
		turn: [assistant(["done"]), custom, toolResult("a")],
	},
	{ name: "prints nothing when a user message is last", turn: [assistant(["done"]), toolResult("a"), user("next")] },
	{
		name: "prints the answer when the provider finished every tool call",
		turn: [calling("done", [], ["a", "b"]), toolResult("a"), toolResult("b")],
		out: ["done"],
	},
	{
		name: "prints the answer when a tool of the provider failed",
		turn: [calling("no such file", [], ["a"], true), toolResult("a")],
		out: ["no such file"],
	},
	{
		name: "prints nothing when a local tool call is last",
		turn: [calling("Checking now.", ["a"], []), toolResult("a")],
	},
	{
		name: "prints nothing when one of several tool calls is local",
		turn: [calling("Checking now.", ["a"], ["b"]), toolResult("a"), toolResult("b")],
	},
	{ name: "prints nothing for a command that adds no message", turn: [] },
];

for (const { name, turn, out = [], err = [] } of cases) {
	test(`text mode ${name}`, async (t) => {
		const log = t.mock.method(console, "log", () => {});
		const error = t.mock.method(console, "error", () => {});
		const exit = t.mock.method(process, "exit", (() => undefined) as never);
		const { session } = fakeSession([...(turn.length > 0 ? [user("q")] : []), ...turn]);

		await runPrintMode(session, { mode: "text", messages: ["q"] });

		const calls = (fn: { mock: { calls: { arguments: unknown[] }[] } }) => fn.mock.calls.map((call) => call.arguments[0]);
		assert.deepEqual(
			{ out: calls(log), err: calls(error), exit: calls(exit) },
			{ out, err, exit: err.length > 0 ? [1] : [] },
		);
	});
}

test("JSON mode prints the header and every event, and nothing else", async (t) => {
	const log = t.mock.method(console, "log", () => {});
	const error = t.mock.method(console, "error", () => {});
	const { session, events } = fakeSession([user("q"), assistant(["done"]), toolResult("a")]);

	await runPrintMode(session, { mode: "json", messages: ["q"] });

	assert.deepEqual(
		log.mock.calls.map((call) => call.arguments[0]),
		[{ type: "session", id: "s1" }, ...events].map((line) => JSON.stringify(line)),
	);
	assert.equal(error.mock.callCount(), 0);
});
