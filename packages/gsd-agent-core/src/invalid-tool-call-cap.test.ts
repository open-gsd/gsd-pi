import assert from "node:assert/strict";
import test from "node:test";
import { runAgentLoop, runToolCall, type AgentTool, type AgentToolCall, type ToolExecutionMode } from "@gsd/pi-agent-core";
import { createFauxCore, fauxAssistantMessage, fauxText, fauxToolCall, type AssistantMessage, type Message } from "@gsd/pi-ai";
import { obj, str } from "@gsd/pi-schema";

const overload = "Schema overload: consecutive tool validation failures exceeded cap";
const command = (command: string) => fauxToolCall("bash", { command });
const invalid = () => fauxToolCall("bash", {});
const turn = (...calls: AgentToolCall[]) => fauxAssistantMessage(calls, { stopReason: "toolUse" });

const parameters = obj({ command: str() });
const bash: AgentTool<typeof parameters> = {
  name: "bash", label: "Bash", description: "Run a command",
  parameters,
  async execute(_id, { command }) {
    if (command === "throw") throw new Error("exit 1");
    return { content: [fauxText(command)], details: {}, isError: command === "fail" };
  },
};

async function run(turns: AssistantMessage[], toolExecution: ToolExecutionMode, tool = bash) {
  const provider = createFauxCore({});
  provider.setResponses([...turns, fauxAssistantMessage("done")]);
  const controller = new AbortController();
  const messages = await runAgentLoop(
    [{ role: "user", content: "run", timestamp: Date.now() }],
    { messages: [], tools: [tool] },
    {
      model: provider.getModel(),
      convertToLlm: (messages) => messages as Message[],
      toolExecution,
      async beforeToolCall({ toolCall }) {
        const { command } = toolCall.arguments;
        if (command === "block") return { block: true };
        if (command === "cancel" || command === "cancel and throw") controller.abort();
        if (command === "crash" || command === "cancel and throw") throw new Error("gate failed");
      },
      // Continue past an intermediate text response to check that it clears the counter.
      async finishTurn({ message }) {
        if (message.stopReason === "stop" && provider.state.callCount < turns.length) return { action: "continue" };
      },
    },
    (event) => {
      assert.doesNotMatch(JSON.stringify(event), /"countsTowardValidationFailure":/);
      if (event.type !== "message_end" || event.message.role !== "assistant") return;
      const first = event.message.content[0];
      if (first?.type === "toolCall" && first.arguments.command === "cancel before gate") controller.abort();
    },
    controller.signal,
    provider.streamSimple,
  );
  const last = messages.at(-1);
  assert.ok(last?.role === "assistant");
  return { requests: provider.state.callCount, last, results: messages.filter((m) => m.role === "toolResult") };
}

for (const mode of ["parallel", "sequential"] as const) {
  for (const [outcome, reason] of Object.entries({
    throw: "a command throws", fail: "a command returns isError",
    block: "a gate blocks the call",
  })) {
    test(`${mode}: ${reason} on five consecutive turns`, async () => {
      const { requests, last, results } = await run(Array.from({ length: 5 }, () => turn(command(outcome))), mode);
      assert.equal(last.stopReason, "stop");
      assert.equal(requests, 6);
      assert.deepEqual(results.map((r) => r.isError), [true, true, true, true, true]);
    });
  }

  test(`${mode}: a gate that keeps throwing stops the loop after three turns`, async () => {
    const { requests, last, results } = await run(Array.from({ length: 5 }, () => turn(command("crash"))), mode);
    assert.equal(requests, 3);
    assert.equal(last.errorMessage, overload);
    assert.deepEqual(results.map((r) => r.content), Array(3).fill([fauxText("gate failed")]));
  });

  test(`${mode}: unknown tools, wrong arguments and truncated calls count once per turn`, async () => {
    const { requests, last } = await run([
      turn(fauxToolCall("unknown", {})),
      turn(invalid(), invalid()),
      fauxAssistantMessage(command("ok"), { stopReason: "length" }),
    ], mode);
    assert.equal(requests, 3);
    assert.equal(last.errorMessage, overload);
  });

  for (const outcome of ["ok", "fail"]) {
    test(`${mode}: a mixed batch with ${outcome} preserves the previous count`, async () => {
      const { requests, last } = await run([
        turn(invalid()), turn(invalid()), turn(invalid(), command(outcome)), turn(invalid()),
      ], mode);
      assert.equal(requests, 4);
      assert.equal(last.errorMessage, overload);
    });
  }

  for (const outcome of ["fail", "block", "text"]) {
    test(`${mode}: ${outcome} resets the count`, async () => {
      const reset = outcome === "text" ? fauxAssistantMessage("progress") : turn(command(outcome));
      const { last, requests } = await run([turn(invalid()), turn(invalid()), reset, turn(invalid()), turn(invalid())], mode);
      assert.equal(last.stopReason, "stop");
      assert.equal(requests, 6);
    });
  }

  for (const action of ["cancel before gate", "cancel", "cancel and throw"]) {
    test(`${mode}: ${action} on the third turn stays aborted`, async () => {
      const { last, results } = await run([turn(invalid()), turn(invalid()), turn(command(action))], mode);
      assert.equal(last.stopReason, "aborted");
      assert.equal(results.length, 3);
    });
  }
}

test("an exception while preparing arguments counts toward the cap", async () => {
  const { last } = await run(Array.from({ length: 3 }, () => turn(command("ok"))), "parallel", {
    ...bash,
    prepareArguments() { throw new Error("bad arguments"); },
  });
  assert.equal(last.errorMessage, overload);
});

test("runToolCall keeps the counter private", async () => {
  const call = command("block");
  const outcome = await runToolCall(call, {
    tools: [bash], context: { messages: [] }, assistantMessage: turn(call),
    beforeToolCall: async () => ({ block: true }),
  });
  assert.deepEqual(Object.keys(outcome).sort(), ["isError", "result", "toolCall"]);
});
