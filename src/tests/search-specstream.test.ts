import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { AuthStorage } from "@gsd/pi-coding-agent";
import { runWebSearchStep } from "../onboarding.ts";
import { loadStoredEnvKeys } from "../wizard.ts";
import { loadToolApiKeys } from "../resources/extensions/gsd/commands-config.ts";
import { PROVIDER_REGISTRY } from "../resources/extensions/gsd/key-manager.ts";
import { validatePreferences } from "../resources/extensions/gsd/preferences-validation.ts";
import { preferBraveSearch } from "../resources/extensions/search-the-web/native-search.ts";
import { resolveSearchProvider, setSearchProviderPreference } from "../resources/extensions/search-the-web/provider.ts";
import { registerSearchTool, resetSearchLoopGuardState } from "../resources/extensions/search-the-web/tool-search.ts";
import { registerLLMContextTool } from "../resources/extensions/search-the-web/tool-llm-context.ts";
import searchExtension from "../resources/extensions/search-the-web/index.ts";

const key = "specstream-test-only";
const originalFetch = globalThis.fetch;
const originalEnv = process.env;

test.beforeEach(() => {
  process.env = { ...originalEnv, GSD_HOME: mkdtempSync(join(tmpdir(), "gsd-specstream-")), SPECSTREAM_API_KEY: key };
  for (const name of ["BRAVE_API_KEY", "TAVILY_API_KEY", "OLLAMA_API_KEY", "FIRECRAWL_API_KEY", "PREFER_BRAVE_SEARCH"]) {
    delete process.env[name];
  }
  globalThis.fetch = async () => { throw new Error("Unexpected network request"); };
});

test.afterEach(() => {
  rmSync(process.env.GSD_HOME!, { recursive: true, force: true });
  process.env = originalEnv;
  globalThis.fetch = originalFetch;
});

test("CLI setup saves the selected provider and hydrates the key on relaunch", async () => {
  delete process.env.SPECSTREAM_API_KEY;
  const auth = AuthStorage.create(join(process.env.GSD_HOME!, "agent", "auth.json"));
  const ui = {
    select: async ({ options }: { options: { value: string }[] }) => {
      assert.ok(options.some(o => o.value === "specstream"));
      return "specstream";
    },
    password: async () => "  " + key + " ",
    isCancel: () => false,
    log: { success() {} },
  };
  const colors = { green: String, dim: String };
  assert.equal(await runWebSearchStep(ui as any, colors as any, auth, false), "SpecStream");
  assert.equal(process.env.SPECSTREAM_API_KEY, key);
  delete process.env.SPECSTREAM_API_KEY;
  loadStoredEnvKeys(auth);
  assert.equal(process.env.SPECSTREAM_API_KEY, key);
  assert.equal(resolveSearchProvider(), "specstream");
  delete process.env.SPECSTREAM_API_KEY;
  loadToolApiKeys();
  assert.equal(process.env.SPECSTREAM_API_KEY, key);
  ui.select = async () => "brave";
  await runWebSearchStep(ui as any, colors as any, auth, false);
  assert.equal(resolveSearchProvider(), "brave");
});

for (const [choice, saved, expected = choice, fileProvider] of [
  ["brave"], ["brave", "auto"], ["tavily", "auto"],
  ["brave", "tavily"], ["brave", undefined, "brave", "tavily"],
  ["anthropic-native", "brave", "brave"], ["anthropic-native", "specstream", "auto"],
] as const) {
  const prior = fileProvider ? "Tavily in PREFERENCES.md" : saved ?? "a Tavily key";
  test(`CLI setup selects ${choice} with ${prior}`, async () => {
    const path = join(process.env.GSD_HOME!, "agent", "auth.json");
    const auth = AuthStorage.create(path);
    if (choice === "anthropic-native") {
      auth.set("anthropic", { type: "api_key", key });
      process.env.BRAVE_API_KEY = key;
    }
    if (saved) auth.set("search_provider", { type: "api_key", key: saved });
    if (fileProvider) writeFileSync(join(process.env.GSD_HOME!, "PREFERENCES.md"), `---\nsearch_provider: ${fileProvider}\n---\n`);
    process.env.TAVILY_API_KEY = "other-provider";
    const ui = { select: async () => choice, password: async () => key, isCancel: () => false, log: { success() {} } };
    await runWebSearchStep(ui as any, { green: String, dim: String } as any, auth, true);
    const reopened = AuthStorage.create(path);
    if (choice !== "anthropic-native") assert.deepEqual(reopened.get(choice), { type: "api_key", key });
    assert.deepEqual(reopened.get("search_provider"), { type: "api_key", key: expected });
    assert.equal(resolveSearchProvider(), fileProvider ?? (expected === "auto" ? "tavily" : expected));
  });
}

const cancel = Symbol("cancel");
for (const [action, choice, input] of [
  ["keep", "keep"], ["skip", "skip"], ["cancel", cancel],
  ["cancelled key", "brave", cancel], ["empty key", "brave", "  "],
] as const) {
  test(`CLI setup writes nothing on ${action}`, async (t) => {
    const auth = AuthStorage.inMemory({ tavily: { type: "api_key", key } });
    const writes = t.mock.method(auth, "set");
    const ui = {
      select: async () => choice,
      isCancel: (value: unknown) => value === cancel,
      password: async () => input ?? assert.fail("Unexpected key prompt"),
    };
    const result = await runWebSearchStep(ui as any, { dim: String } as any, auth, false);
    assert.equal(result, choice === "keep" ? "Tavily" : null);
    assert.equal(writes.mock.callCount(), 0);
  });
}

test("preferences and key management recognize SpecStream", () => {
  const validated = validatePreferences({ search_provider: "specstream" });
  assert.equal(validated.preferences.search_provider, "specstream");
  assert.equal(PROVIDER_REGISTRY.find(k => k.id === "specstream")?.envVar, "SPECSTREAM_API_KEY");
});

test("SpecStream needs explicit selection and a usable key, even with native search", () => {
  assert.equal(resolveSearchProvider("auto"), null);
  assert.equal(preferBraveSearch(), false);
  process.env.TAVILY_API_KEY = "other-provider";
  assert.equal(resolveSearchProvider("auto"), "tavily");
  setSearchProviderPreference("specstream");
  assert.equal(resolveSearchProvider(), "specstream");
  assert.equal(preferBraveSearch(), true);
  process.env.SPECSTREAM_API_KEY = "  ";
  assert.equal(preferBraveSearch(), false);
  assert.equal(resolveSearchProvider(), null);
});

test("/search-provider specstream enables gated search tools without restarting", async () => {
  const tools = new Set<string>();
  const commands: Record<string, any> = {};
  const pi = {
    registerCommand(name: string, command: unknown) { commands[name] = command; },
    registerTool(tool: { name: string }) { tools.add(tool.name); },
    on() {},
    getActiveTools: () => [...tools],
    setActiveTools() {},
  };
  searchExtension(pi as any);
  await commands["search-provider"].handler("specstream", { ui: { notify() {}, select() {} } });
  assert.equal(resolveSearchProvider(), "specstream");
  assert.ok(tools.has("search-the-web"));
  assert.ok(tools.has("search_and_read"));
});

const tools: Record<string, any> = {};
const api = { registerTool(tool: { name: string }) { tools[tool.name] = tool; } };
registerSearchTool(api as any);
registerLLMContextTool(api as any);

const sources = [
  { title: "First", url: "https://example.com/one", excerpt: "Extracted passage", snippet: "Ignored" },
  { title: "Second", url: "https://example.com/two", snippet: "Snippet fallback" },
];

test("search sends a scoped bearer POST and maps extracted passages with snippet fallback", async () => {
  setSearchProviderPreference("specstream");
  let request: Request | undefined;
  globalThis.fetch = async (url, init) => {
    request = new Request(url, init);
    return Response.json({ sources: [...sources, sources[0]] });
  };
  const result = await tools["search-the-web"].execute("1", { query: "passages", domain: "example.com" });
  assert.ok(request);
  assert.equal(request.url, "https://api.specstream.ai/v1/web-search");
  assert.equal(request.method, "POST");
  assert.equal(request.headers.get("authorization"), "Bearer " + key);
  assert.equal(request.headers.get("content-type"), "application/json");
  assert.deepEqual(await request.json(), { q: "site:example.com passages", num: 10, passages: true });
  assert.equal(result.details.provider, "specstream");
  assert.equal(result.details.count, 2);
  assert.match(result.content[0].text, /Extracted passage/);
  assert.match(result.content[0].text, /Snippet fallback/);
  assert.doesNotMatch(result.content[0].text, /Ignored/);
});

test("search_and_read caps returned passages and honors its token budget", async () => {
  setSearchProviderPreference("specstream");
  let body: unknown;
  globalThis.fetch = async (_, init) => {
    body = JSON.parse(String(init?.body));
    return Response.json({ sources });
  };
  const result = await tools.search_and_read.execute("2", { query: "context", maxUrls: 1, maxTokens: 32 });
  assert.equal(result.details.provider, "specstream");
  assert.deepEqual(body, { q: "context", num: 1, passages: true });
  assert.equal(result.details.sourceCount, 1);
  assert.ok(result.details.estimatedTokens <= 32);
  assert.match(result.content[0].text, /Extracted passage/);
  assert.doesNotMatch(result.content[0].text, /Snippet fallback/);
});

test("auth and malformed responses fail without exposing the key or caching a success", async () => {
  setSearchProviderPreference("specstream");
  globalThis.fetch = async () => new Response(key, { status: 401 });
  const params = { query: "failed lookup" };
  const denied = await tools["search-the-web"].execute("3", params);
  assert.equal(denied.details.provider, "specstream");
  assert.equal(denied.details.errorKind, "auth_error");
  assert.ok(!JSON.stringify(denied).includes(key));
  for (const response of [Response.json({}), Response.json({ sources: [null] }), new Response(key)]) {
    resetSearchLoopGuardState();
    globalThis.fetch = async () => response;
    const failed = await tools["search-the-web"].execute("4", params);
    assert.equal(failed.isError, true);
    assert.match(failed.content[0].text, /invalid SpecStream response/i);
    assert.ok(!JSON.stringify(failed).includes(key));
  }
});

test("missing SpecStream key gives actionable guidance without another provider request", async () => {
  setSearchProviderPreference("specstream");
  delete process.env.SPECSTREAM_API_KEY;
  process.env.BRAVE_API_KEY = "other";
  for (const tool of Object.values(tools)) {
    const result = await tool.execute("missing", { query: "missing key" });
    assert.equal(result.details.errorKind, "auth_error");
    assert.match(result.content[0].text, /SPECSTREAM_API_KEY/);
    assert.doesNotMatch(result.content[0].text, /No search API key is set/);
  }
});

test("cancellation reaches fetch", async () => {
  setSearchProviderPreference("specstream");
  const controller = new AbortController();
  let cancelled = false;
  globalThis.fetch = async (_, init) => {
    controller.abort();
    cancelled = init?.signal?.aborted === true;
    throw new DOMException("aborted", "AbortError");
  };
  const result = await tools.search_and_read.execute("5", { query: "cancel" }, controller.signal);
  assert.equal(cancelled, true);
  assert.equal(result.isError, true);
  assert.equal(result.details.errorKind, "network_error");
});
