import assert from "node:assert/strict";
import test from "node:test";
import { cleanupSessionResources, normalizeContext, type AnthropicOptions, type Message, type Tool } from "@gsd/pi-ai";
import { stream } from "@gsd/pi-ai/api/anthropic-messages";
import { getBuiltinModel } from "@gsd/pi-ai/providers/all";
import { registerNativeSearchHooks } from "../resources/extensions/search-the-web/native-search.ts";

const model = getBuiltinModel("anthropic", "claude-haiku-4-5");
const user = { role: "user", content: "Look this up", timestamp: 1 } as const;
const caller = { type: "direct" };
const source = {
  type: "web_search_result", title: "Example", url: "https://example.org/",
  page_age: null, encrypted_content: "opaque",
};
const answer = { type: "text", text: "Found it" } as const;
const tool = { type: "web_search_20250305", name: "web_search" };

function search(id: string, content: unknown = [source]) {
  return [
    { type: "server_tool_use", name: "web_search", id, input: {}, caller },
    { type: "web_search_tool_result", tool_use_id: id, content, caller },
  ];
}

function response(blocks: { type: string }[], stop: string) {
  const events: { type: string; [key: string]: unknown }[] = [
    { type: "message_start", message: { id: "msg_search", usage: { input_tokens: 1, output_tokens: 0 } } },
  ];
  for (const [index, block] of blocks.entries()) {
    events.push({ type: "content_block_start", index, content_block: block });
    if (block.type === "server_tool_use") {
      for (const partial_json of ['{"query":"ex', 'ample"}']) {
        events.push({ type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json } });
      }
    }
    events.push({ type: "content_block_stop", index });
  }
  events.push({ type: "message_delta", delta: { stop_reason: stop }, usage: { output_tokens: 1 } }, { type: "message_stop" });
  return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

interface RequestBody {
  messages: { role: string; content: { type: string; text?: string }[] }[];
  tools?: { type: string; name: string; max_uses?: number }[];
  thinking?: { type: string };
  thread?: { type: string };
}

async function request(messages: Message[], {
  blocks = [answer], stop = "end_turn", target = model,
  onPayload = (payload: unknown) => ({ ...payload as RequestBody, tools: [tool] }),
  sessionId, tools, thinkingEnabled,
}: {
  tools?: Tool[];
  thinkingEnabled?: boolean;
  blocks?: { type: string }[];
  stop?: string;
  target?: typeof model;
  onPayload?: AnthropicOptions["onPayload"];
  sessionId?: string;
} = {}) {
  let body!: RequestBody;
  const events: string[] = [];
  const queries: unknown[] = [];
  const result = stream(target, normalizeContext({ messages, tools }), {
    apiKey: target.id, sessionId, onPayload, thinkingEnabled,
    fetch: async (_url, init) => {
      body = JSON.parse(String(init?.body));
      return response(blocks, stop);
    },
  });
  for await (const event of result) {
    events.push(event.type);
    if (event.type === "server_tool_use") {
      const block = event.partial?.content[event.contentIndex];
      assert.equal(block?.type, "serverToolUse");
      queries.push(block.input);
    }
  }
  const reply = await result.result();
  assert.ok(body, reply.errorMessage);
  return { body, reply, events, queries };
}

test("native search keeps the streamed query, sources and error results in order", async () => {
  const error = { type: "web_search_tool_result_error", error_code: "unavailable" };
  const blocks = [...search("a"), answer, ...search("b", error)];
  const { reply, events, queries } = await request([user], { blocks });
  assert.equal(reply.stopReason, "stop", reply.errorMessage);
  assert.deepEqual(reply.content, [
    { type: "serverToolUse", id: "a", name: "web_search", input: { query: "example" }, caller },
    { type: "webSearchResult", toolUseId: "a", content: [source], caller },
    answer,
    { type: "serverToolUse", id: "b", name: "web_search", input: { query: "example" }, caller },
    { type: "webSearchResult", toolUseId: "b", content: error, caller },
  ]);
  assert.deepEqual(queries, [{ query: "example" }, { query: "example" }]);
  assert.ok(!events.includes("toolcall_start"));
  const saved = JSON.parse(JSON.stringify(reply));
  const { body } = await request([user, saved, user], { target: { ...model, id: "another-model" } });
  assert.deepEqual(body.messages[1].content, blocks.map(block =>
    block.type === "server_tool_use" ? { ...block, input: { query: "example" } } : block));
});

test("only a matching use followed by its result in one assistant message can replay", async () => {
  const [use, result] = search("a");
  const { reply } = await request([user], {
    blocks: [result, use, ...search("b"), search("c")[1], answer],
  });
  const { body } = await request([user, reply, user]);
  const content = body.messages[1].content;
  assert.deepEqual(content.filter(b => b.type !== "text"), [
    { ...search("b")[0], input: { query: "example" } }, search("b")[1],
  ]);
});

test("saved pairs keep large results intact, and dropping search also drops bound thinking", async () => {
  const { reply } = await request([user]);
  const large = { ...source, encrypted_content: "x".repeat(100_000) };
  reply.content.unshift(
    { type: "thinking", thinking: "check", thinkingSignature: "signed" },
    { type: "serverToolUse", name: "web_search", id: "old", input: { query: "query" } },
    { type: "webSearchResult", toolUseId: "old", content: [large] },
  );
  const messages = [user, reply, user];
  const replay = await request(messages);
  const content = replay.body.messages[1].content;
  assert.deepEqual(content.map(b => b.type), ["thinking", "server_tool_use", "web_search_tool_result", "text"]);
  assert.deepEqual(content[2], { type: "web_search_tool_result", tool_use_id: "old", content: [large] });
  const disabled = await request(messages, { onPayload: () => undefined });
  assert.ok(disabled.body.messages[1].content.every(b => b.type === "text"));
  assert.ok(!JSON.stringify(disabled.body).includes(large.encrypted_content));
});

test("a different provider or a request without native search gets plain sources only", async () => {
  const { reply } = await request([user], { blocks: [...search("a"), answer] });
  for (const options of [
    { target: { ...model, provider: "github-copilot" } },
    { onPayload: () => undefined },
    { onPayload: (payload: unknown) => ({ ...payload as RequestBody, tools: [{ name: "web_search" }] }) },
  ]) {
    const { body } = await request([user, reply, user], options);
    const content = body.messages[1].content;
    assert.ok(content.every(b => b.type === "text"));
    assert.ok(content.some(b => b.text?.includes(source.url)));
    assert.ok(content.some(b => b.text === answer.text));
    assert.ok(!JSON.stringify(body).includes(source.encrypted_content));
  }
});

async function nativeSearchHook(target = model) {
  const handlers = new Map<string, (event: unknown) => unknown>();
  registerNativeSearchHooks({
    on(name, handler) { handlers.set(name, handler); },
    getActiveTools: () => [],
    setActiveTools() {},
  });
  await handlers.get("model_select")!({ model: target, source: "restore" });
  return (payload: unknown) => handlers.get("before_provider_request")!({ payload });
}

test("the native search hook counts streamed results and stops offering search at 15", async () => {
  const onPayload = await nativeSearchHook();
  const messages: Message[] = [user];
  const limits = [];
  let count = 0;
  for (const searches of [5, 5, 4, 1]) {
    const blocks = Array.from({ length: searches }, () => search(String(++count))).flat();
    const { reply, body } = await request(messages, { blocks: [...blocks, answer], onPayload });
    limits.push(body.tools?.find(t => t.type === tool.type)?.max_uses);
    messages.push(reply, user);
  }
  const { body } = await request(messages, { onPayload });
  limits.push(body.tools?.find(t => t.type === tool.type)?.max_uses);
  assert.deepEqual(limits, [5, 5, 5, 1, undefined]);
  assert.ok(!JSON.stringify(body).includes(source.encrypted_content));
  assert.ok(!(await request([user], { onPayload })).body.tools?.some(t => t.type === tool.type));
});

test("a search reply can continue a thread until native search is removed", async (t) => {
  const sessionId = "search-thread";
  t.after(() => cleanupSessionResources(sessionId));
  const { reply } = await request([user], { blocks: [...search("a"), answer], sessionId });
  const messages = [user, reply, user];
  const continued = await request(messages, { sessionId });
  assert.equal(continued.body.thread?.type, "continue");
  const fresh = await request([...messages, continued.reply, user], { sessionId, onPayload: () => undefined });
  assert.equal(fresh.body.thread?.type, "create");
  assert.ok(fresh.body.messages[1].content.some(b => b.text?.includes(source.url)));
  assert.ok(!JSON.stringify(fresh.body).includes(source.encrypted_content));
});

test("pause_turn reports an unfinished answer instead of success", async () => {
  const { reply, events } = await request([user], { stop: "pause_turn" });
  assert.equal(reply.stopReason, "error");
  assert.equal(reply.rawStopReason, "pause_turn");
  assert.match(reply.errorMessage ?? "", /paused/i);
  assert.equal(events.at(-1), "error");
});

const thinking = { type: "thinking", thinking: "Check sources", signature: "signed" };
const clientTool = { name: "lookup", description: "Look up a record", parameters: { type: "object" } };

for (const id of ["claude-opus-5-6", "claude-sonnet-5-6"] as const) {
  const target = getBuiltinModel("anthropic", id);
  for (const change of ["lower search limit", "new tool", "shorter history"]) {
    test(`${id} omits old thinking after a search with a ${change}`, async () => {
      const options = { target, thinkingEnabled: true, onPayload: await nativeSearchHook(target) };
      const messages: Message[] = [user];
      let count = 0;
      for (const uses of change === "lower search limit" ? [5, 5, 2] : [1, 1]) {
        const searches = Array.from({ length: uses }, () => search(String(++count))).flat();
        const { body, reply } = await request(messages, { ...options, blocks: [thinking, ...searches, answer] });
        assert.equal(body.thinking?.type, "adaptive");
        assert.equal(body.tools?.find(t => t.type === tool.type)?.max_uses, 5);
        assert.equal(reply.content[0].type, "thinking");
        messages.push(reply, user);
      }
      if (change === "shorter history") messages.splice(0, 2);
      const { body } = await request(messages, { ...options, tools: change === "new tool" ? [clientTool] : [] });
      if (change === "new tool") assert.ok(body.tools?.some(t => t.name === clientTool.name));
      assert.equal(body.tools?.find(t => t.type === tool.type)?.max_uses, count === 12 ? 3 : 5);
      const blocks = body.messages.filter(m => m.role === "assistant").flatMap(m => m.content);
      assert.equal(blocks.filter(b => b.type === "web_search_tool_result").length, change === "shorter history" ? 1 : count);
      assert.ok(!blocks.some(b => b.type === "thinking" || b.type === "redacted_thinking"));
    });
  }
}

test("a running turn keeps the client call and its result without old thinking", async () => {
  const target = getBuiltinModel("anthropic", "claude-opus-5-6");
  const options = { target, thinkingEnabled: true, tools: [clientTool], onPayload: await nativeSearchHook(target) };
  const call = { type: "tool_use", id: "call", name: clientTool.name, input: {} };
  const { reply } = await request([user], { ...options, blocks: [thinking, call], stop: "tool_use" });
  assert.equal(reply.stopReason, "toolUse");
  const { body } = await request([user, reply, {
    role: "toolResult", toolCallId: call.id, toolName: call.name, content: [answer], isError: false, timestamp: 2,
  }], options);
  assert.deepEqual(body.messages[1].content, [call]);
  assert.equal(body.messages[2].role, "user");
  assert.deepEqual(body.messages[2].content, [{
    type: "tool_result", tool_use_id: call.id, content: answer.text, is_error: false,
    cache_control: { type: "ephemeral" },
  }]);
});

test("a saved search with a missing encrypted field becomes plain links, leaving other pairs intact", async () => {
  const { reply } = await request([user], { blocks: [...search("a"), ...search("b"), answer] });
  const saved = structuredClone(reply);
  const result = saved.content[1];
  assert.equal(result.type, "webSearchResult");
  const missing = { type: "web_search_result", title: "Second", url: "https://example.org/second" };
  result.content = [source, missing];
  const { body } = await request([user, saved, user]);
  assert.deepEqual(body.messages[1].content, [
    { type: "text", text: `Sources:\n${source.url}\n${missing.url}` },
    { ...search("b")[0], input: { query: "example" } }, search("b")[1], answer,
  ]);
});

test("one search use cannot replay a second result", async () => {
  const { reply } = await request([user], { blocks: [...search("a"), search("a")[1], answer] });
  const { body } = await request([user, reply, user]);
  assert.deepEqual(body.messages[1].content, [
    { ...search("a")[0], input: { query: "example" } }, search("a")[1], answer,
  ]);
});

test("other server tools do not produce search blocks or search events", async () => {
  const blocks = ["web_fetch", "code_execution"].map(name => ({ ...search(name)[0], name }));
  const { reply, queries } = await request([user], { blocks: [...blocks, answer] });
  assert.deepEqual(reply.content, [answer]);
  assert.deepEqual(queries, []);
});
