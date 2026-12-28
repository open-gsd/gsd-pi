import { afterEach, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AuthStorage } from "@gsd/pi-coding-agent/core/auth-storage.js";
import { ModelRegistry } from "@gsd/pi-coding-agent/core/model-registry.js";
import { ModelRuntime } from "@gsd/pi-coding-agent/core/model-runtime.js";

/** One custom provider. Every setting carries `mark`, so a mix of two versions is visible. */
function modelsJson(mark: string): string {
  return JSON.stringify({
    providers: {
      custom: {
        baseUrl: `http://127.0.0.1:9/${mark}`,
        api: "openai-completions",
        apiKey: `key-${mark}`,
        headers: { "x-provider": mark },
        models: [{ id: "model", headers: { "x-model": mark } }],
      },
    },
  });
}

describe("a failed read of models.json", () => {
  let dir: string;
  let path: string;
  let registry: ModelRegistry;

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), "gsd-models-json-"));
    path = join(dir, "models.json");
    writeFileSync(path, modelsJson("A"));
    registry = await ModelRegistry.create(AuthStorage.inMemory(), path);
    await assertVersion("A");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** All settings of the custom model come from the version `mark`. */
  async function assertVersion(mark: string): Promise<void> {
    const model = registry.find("custom", "model");
    assert.ok(model, "the custom model must be there");
    const available = registry.getAvailable().filter((entry) => entry.provider === "custom");
    assert.deepEqual(available.map((entry) => entry.baseUrl), [model.baseUrl]);
    const auth = await registry.getApiKeyAndHeaders(model);
    assert.ok(auth.ok);
    assert.deepEqual(
      [auth.baseUrl ?? model.baseUrl, auth.apiKey, auth.headers?.["x-provider"], auth.headers?.["x-model"]],
      [`http://127.0.0.1:9/${mark}`, `key-${mark}`, mark, mark],
    );
  }

  for (const [name, content, error] of [
    ["an empty file", "", /Failed to parse models\.json/],
    ["a half-written file", modelsJson("B").slice(0, 60), /Failed to parse models\.json/],
    ["valid JSON with a wrong shape", '{"providers":{"custom":{"models":"model"}}}', /Invalid models\.json schema/],
    ["a path that is not a file", undefined, /Failed to load models\.json/],
  ] as const) {
    for (const providers of [undefined, ["custom"], ["other"]]) {
      test(`${name} keeps the last good models and shows the error (refresh of ${providers ?? "all"})`, async () => {
        rmSync(path);
        if (content === undefined) mkdirSync(path);
        else writeFileSync(path, content);
        for (let read = 1; read <= 2; read++) {
          await registry.refresh({ providers, allowNetwork: false });
          await assertVersion("A");
          assert.match(registry.getError() ?? "", error);
        }
      });
    }
  }

  for (const providers of [undefined, ["custom"]]) {
    describe(`is over (refresh of ${providers ?? "all"})`, () => {
      beforeEach(async () => {
        writeFileSync(path, "{");
        await registry.refresh({ providers });
      });

      test("a corrected file replaces all settings and clears the error", async () => {
        writeFileSync(path, modelsJson("B"));
        await registry.refresh({ providers, allowNetwork: false });
        await assertVersion("B");
        assert.equal(registry.getError(), undefined);
      });

      test("a deleted file clears the custom models and the error", async () => {
        rmSync(path);
        await registry.refresh({ providers, allowNetwork: false });
        assert.equal(registry.find("custom", "model"), undefined);
        assert.ok(!registry.getAvailable().some((model) => model.provider === "custom"));
        assert.equal(registry.getError(), undefined);
      });
    });
  }

  test("at the start shows the error until the file is corrected", async () => {
    writeFileSync(path, "{");
    const runtime = await ModelRuntime.create({ credentials: AuthStorage.inMemory(), modelsPath: path, refreshOnCreate: false });
    assert.match(runtime.getError() ?? "", /Failed to parse models\.json/);
    registry = await ModelRegistry.create(AuthStorage.inMemory(), path);
    assert.match(registry.getError() ?? "", /Failed to parse models\.json/);
    assert.equal(registry.find("custom", "model"), undefined);
    writeFileSync(path, modelsJson("B"));
    await registry.refresh();
    await assertVersion("B");
    assert.equal(registry.getError(), undefined);
  });
});
