import test from "node:test";
import assert from "node:assert/strict";
import { handleCoreCommand } from "../commands/handlers/core.js";

for (const hasUI of [false, true]) {
  test(`/gsd model never switches to a gateway without confirmation (hasUI=${hasUI})`, async () => {
    const notices: string[] = [];
    const prompts: string[][] = [];
    const ctx = {
      hasUI,
      modelRegistry: { getAvailable: () => [{ provider: "openrouter", id: "openai/x" }] },
      ui: {
        notify: (message: string) => notices.push(message),
        select: async (_title: string, options: string[]) => {
          prompts.push(options);
          return "(cancel)";
        },
      },
    };
    const pi = { setModel: () => assert.fail("unexpected route") };
    await handleCoreCommand("model openai/x", ctx as any, pi as any);
    assert.deepEqual(prompts, hasUI ? [["openrouter (1 model)", "(cancel)"]] : []);
    assert.match(notices.join("\n"), /not found.*openrouter\/openai\/x/);
  });
}
