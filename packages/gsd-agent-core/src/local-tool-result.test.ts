import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { convertResponsesMessages } from "@gsd/pi-ai/api/openai-responses-shared";
import { createFauxCore, fauxAssistantMessage, fauxToolCall, normalizeContext, type Context } from "@gsd/pi-ai";
import { DefaultResourceLoader, ModelRegistry, SessionManager, SettingsManager, type ToolDefinition } from "@gsd/pi-coding-agent";
import { AuthStorage } from "@gsd/pi-coding-agent/core/auth-storage.js";
import { Type } from "@sinclair/typebox";
import { createAgentSession } from "./sdk.js";

type Execute = (id: string, params: unknown, signal: AbortSignal, onUpdate: (partial: any) => void, ctx: any) => unknown;
type Call = ReturnType<typeof fauxToolCall>;

const parameters = Type.Object({}, { additionalProperties: true });
const ok = { content: [{ type: "text" as const, text: "finished" }], details: {} };
let sessions = 0;

/** A real session with a scripted model: every prompt answers with the next calls, then with "done". */
async function open(t: TestContext, tools: Record<string, Execute>, turns: Call[][], options: { images?: boolean; customTools?: ToolDefinition[] } = {}) {
	const dir = mkdtempSync(join(tmpdir(), "tool-calls-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const api = `tool-calls-${++sessions}`;
	const model = createFauxCore({ api, provider: "fixture" });
	const requests: Context[] = [];
	const answer = (calls?: Call[]) => (context: Context) => {
		requests.push(structuredClone({ messages: context.messages }) as Context);
		return calls ? fauxAssistantMessage(calls, { stopReason: "toolUse" }) : fauxAssistantMessage("done");
	};
	model.setResponses([...turns.flatMap((calls) => [answer(calls), answer()]), answer()]);

	const authStorage = AuthStorage.inMemory();
	const modelRegistry = await ModelRegistry.inMemory(authStorage);
	modelRegistry.registerProvider("fixture", {
		authMode: "externalCli", api, baseUrl: "local://fixture", isReady: () => true,
		models: [{
			id: "local", name: "local", reasoning: false, input: options.images ? ["text", "image"] : ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 1024,
		}],
		streamSimple: model.streamSimple,
	});
	await modelRegistry.refresh({ allowNetwork: false });
	const settingsManager = SettingsManager.inMemory({ defaultProvider: "fixture", defaultModel: "local" });
	const resourceLoader = new DefaultResourceLoader({
		cwd: dir, agentDir: dir, settingsManager, noExtensions: true,
		extensionFactories: [(pi) => {
			for (const [name, execute] of Object.entries(tools)) {
				pi.registerTool({ name, label: name, description: name, parameters, execute: execute as any });
			}
		}],
	});
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd: dir, agentDir: dir, authStorage, modelRegistry, settingsManager, resourceLoader,
		sessionManager: SessionManager.inMemory(dir), customTools: options.customTools,
	});
	t.after(() => session.dispose());
	const events: any[] = [];
	session.subscribe((event) => { events.push(event); });
	return {
		session, events, requests,
		/** What the terminal gets for each call. */
		shown: () => events.filter((event) => event.type === "tool_execution_end"),
		/** What the session keeps and the model reads. */
		results: () => session.sessionManager.buildSessionContext().messages.filter((message) => message.role === "toolResult"),
	};
}

const text = (message: any) => message.content.map((block: any) => block.text).join("");
for (const [name, returned, expected] of [
	["plain text", "saved", "saved"],
	["nothing", undefined, ""],
	["content as text", { content: "saved", details: { id: 1 } }, "saved"],
	["only a list of blocks", ok.content, "finished"],
] as const) {
	test(`a tool that returns ${name} runs once, and the session goes on`, async (t) => {
		let runs = 0;
		const { session, requests, results } = await open(t, { odd: async () => { runs++; return returned; } }, [[fauxToolCall("odd", {})]]);
		await session.prompt("go");
		await session.prompt("go on");
		assert.equal(runs, 1);
		assert.equal(requests.length, 3);
		assert.deepEqual(results().map((result) => [text(result), result.isError]), [[expected, false]]);
		if (name === "content as text") assert.deepEqual(results()[0].details, { id: 1 });
	});
}

test("an image-input model can read string content from an SDK tool on the next request", async (t) => {
	const result = Object.defineProperty({ content: "saved" }, "details", { value: { id: 1 } });
	const { session, requests, shown } = await open(t, {}, [[fauxToolCall("save", {})]], {
		images: true,
		customTools: [{ name: "save", label: "save", description: "save", parameters, execute: async () => result as any }],
	});
	await session.prompt("go");
	assert.ok(session.model && session.model.input.includes("image"));
	const input = convertResponsesMessages(session.model, normalizeContext(requests[1]), new Set());
	assert.equal(input.find((item) => item.type === "function_call_output")?.output, "saved");
	assert.deepEqual(shown()[0].result.details, { id: 1 });
});

test("a valid result keeps its identity, updates, image, details and termination", async (t) => {
	const image = { type: "image", mimeType: "image/png", data: "AQID" };
	const result = Object.freeze({ content: [image], details: { id: 1 }, terminate: true });
	const { session, events, requests, shown, results } = await open(t, {
		draw: async (_id, _params, _signal, update) => { update(ok); return result; },
	}, [[fauxToolCall("draw", {})]], { images: true });
	await session.prompt("draw");
	assert.equal(events.find((event) => event.type === "tool_execution_update").partialResult, ok);
	assert.equal(shown()[0].result, result);
	assert.deepEqual(results()[0].content, [image]);
	assert.deepEqual(results()[0].details, result.details);
	assert.equal(requests.length, 1);
});
