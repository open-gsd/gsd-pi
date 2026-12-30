/**
 * doctor-providers.test.ts — Tests for provider & integration health checks.
 *
 * Tests:
 *   - LLM provider key detection from env vars
 *   - LLM provider key detection from auth.json
 *   - Missing required provider → error status
 *   - Backed-off credentials → warning status
 *   - Remote questions channel check (configured vs missing token)
 *   - Optional provider unconfigured status
 *   - formatProviderReport output
 *   - summariseProviderIssues compaction
 */

import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs, { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, chmodSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { delimiter, join } from "node:path";
import { tmpdir } from "node:os";

import { clearCursorAgentReadinessCache } from "../../cursor-cli/readiness.ts";
import {
  runProviderChecks,
  runProviderChecksAsync,
  formatProviderReport,
  summariseProviderIssues,
  type ProviderCheckResult,
} from "../doctor-providers.ts";

// ─── Helpers ──────────────────────────────────────────────────────────────────

function withEnv(vars: Record<string, string | undefined>, fn: () => void): void {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = v;
    }
  }
  try {
    fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

async function withEnvAsync(vars: Record<string, string | undefined>, fn: () => Promise<void>): Promise<void> {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(vars)) {
    saved[k] = process.env[k];
    if (v === undefined) {
      delete process.env[k];
    } else {
      process.env[k] = v;
    }
  }
  try {
    await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

function withCwd(nextCwd: string, fn: () => void): void {
  const saved = process.cwd();
  process.chdir(nextCwd);
  try {
    fn();
  } finally {
    process.chdir(saved);
  }
}

async function withCwdAsync(nextCwd: string, fn: () => Promise<void>): Promise<void> {
  const saved = process.cwd();
  process.chdir(nextCwd);
  try {
    await fn();
  } finally {
    process.chdir(saved);
  }
}

/** Fake cursor-agent on PATH whose `status` command prints `statusLine`. */
function writeFakeCursorAgent(binDir: string, statusLine: string): void {
  if (process.platform === "win32") {
    writeFileSync(join(binDir, "cursor-agent.cmd"), [
      "@echo off",
      "if \"%1\"==\"--version\" (echo cursor-agent 1.0 & exit /b 0)",
      `if "%1"=="status" (echo ${statusLine} & exit /b 0)`,
      "echo mock",
      "",
    ].join("\r\n"));
    return;
  }
  const fakeCursor = join(binDir, "cursor-agent");
  writeFileSync(fakeCursor, [
    "#!/bin/sh",
    "if [ \"$1\" = \"--version\" ]; then echo cursor-agent 1.0; exit 0; fi",
    `if [ "$1" = "status" ]; then echo "${statusLine}"; exit 0; fi`,
    "echo mock",
    "",
  ].join("\n"));
  chmodSync(fakeCursor, 0o755);
}

function normalizeProviderResults(results: ProviderCheckResult[]): string[] {
  return results
    .map(r => `${r.name}|${r.label}|${r.category}|${r.status}|${r.message}|${r.detail ?? ""}|${r.required}`)
    .sort();
}

const PRESENT_TEST_VALUE = "configured";

// ─── formatProviderReport ─────────────────────────────────────────────────────

test("formatProviderReport returns fallback for empty results", () => {
  const out = formatProviderReport([]);
  assert.equal(out, "No provider checks run.");
});

test("formatProviderReport shows ok icon for ok status", () => {
  const results: ProviderCheckResult[] = [{
    name: "anthropic",
    label: "Anthropic (Claude)",
    category: "llm",
    status: "ok",
    message: "Anthropic (Claude) — key present (env)",
    required: true,
  }];
  const out = formatProviderReport(results);
  assert.ok(out.includes("✓"), "should include checkmark for ok");
  assert.ok(out.includes("Anthropic"), "should include provider name");
});

test("formatProviderReport shows error icon and detail for error status", () => {
  const results: ProviderCheckResult[] = [{
    name: "anthropic",
    label: "Anthropic (Claude)",
    category: "llm",
    status: "error",
    message: "Anthropic (Claude) — no API key found",
    detail: "Set ANTHROPIC_API_KEY or run /gsd keys",
    required: true,
  }];
  const out = formatProviderReport(results);
  assert.ok(out.includes("✗"), "should include cross for error");
  assert.ok(out.includes("ANTHROPIC_API_KEY"), "should include detail");
});

test("formatProviderReport shows warning icon for warning status", () => {
  const results: ProviderCheckResult[] = [{
    name: "slack_bot",
    label: "Slack Bot",
    category: "remote",
    status: "warning",
    message: "Slack Bot — channel configured but token not found",
    required: true,
  }];
  const out = formatProviderReport(results);
  assert.ok(out.includes("⚠"), "should include warning icon");
});

test("formatProviderReport groups by category", () => {
  const results: ProviderCheckResult[] = [
    { name: "anthropic", label: "Anthropic", category: "llm", status: "ok", message: "ok", required: true },
    { name: "brave", label: "Brave Search", category: "search", status: "unconfigured", message: "not configured", required: false },
  ];
  const out = formatProviderReport(results);
  assert.ok(out.includes("LLM Providers"), "should have LLM section");
  assert.ok(out.includes("Search"), "should have Search section");
});

test("formatProviderReport omits detail for ok status", () => {
  const results: ProviderCheckResult[] = [{
    name: "openai",
    label: "OpenAI",
    category: "llm",
    status: "ok",
    message: "OpenAI — key present (env)",
    detail: "should not appear",
    required: true,
  }];
  const out = formatProviderReport(results);
  assert.ok(!out.includes("should not appear"), "detail should not show for ok");
});

// ─── summariseProviderIssues ──────────────────────────────────────────────────

test("summariseProviderIssues returns null when no required issues", () => {
  const results: ProviderCheckResult[] = [
    { name: "anthropic", label: "Anthropic", category: "llm", status: "ok", message: "ok", required: true },
    { name: "brave", label: "Brave", category: "search", status: "unconfigured", message: "not configured", required: false },
  ];
  assert.equal(summariseProviderIssues(results), null);
});

test("summariseProviderIssues returns error summary for missing required key", () => {
  const results: ProviderCheckResult[] = [{
    name: "anthropic",
    label: "Anthropic (Claude)",
    category: "llm",
    status: "error",
    message: "no key",
    required: true,
  }];
  const summary = summariseProviderIssues(results);
  assert.ok(summary !== null, "should return a summary");
  assert.ok(summary!.includes("Anthropic"), "should name the provider");
  assert.ok(summary!.includes("✗"), "should use error icon");
});

test("summariseProviderIssues returns warning for backed-off required provider", () => {
  const results: ProviderCheckResult[] = [{
    name: "anthropic",
    label: "Anthropic (Claude)",
    category: "llm",
    status: "warning",
    message: "backed off",
    required: true,
  }];
  const summary = summariseProviderIssues(results);
  assert.ok(summary !== null, "should return summary");
  assert.ok(summary!.includes("⚠"), "should use warning icon");
});

test("summariseProviderIssues appends count when multiple issues", () => {
  const results: ProviderCheckResult[] = [
    { name: "anthropic", label: "Anthropic", category: "llm", status: "error", message: "err", required: true },
    { name: "openai",    label: "OpenAI",    category: "llm", status: "error", message: "err", required: true },
    { name: "google",    label: "Google",    category: "llm", status: "error", message: "err", required: true },
  ];
  const summary = summariseProviderIssues(results);
  assert.ok(summary!.includes("+2 more"), "should show overflow count");
});

test("summariseProviderIssues ignores unconfigured optional providers", () => {
  const results: ProviderCheckResult[] = [
    { name: "anthropic", label: "Anthropic", category: "llm",    status: "ok",           message: "ok", required: true },
    { name: "brave",     label: "Brave",     category: "search", status: "unconfigured", message: "nc", required: false },
    { name: "tavily",    label: "Tavily",    category: "search", status: "unconfigured", message: "nc", required: false },
  ];
  assert.equal(summariseProviderIssues(results), null, "optional missing providers should not raise issue");
});

// ─── runProviderChecks — env var detection ────────────────────────────────────

test("runProviderChecks detects Anthropic key from ANTHROPIC_API_KEY env var", () => {
  // Isolate from real HOME so loadEffectiveGSDPreferences returns null (default → anthropic)
  // and auth.json lookups hit an empty directory.
  const tmpHome = realpathSync(mkdtempSync(join(tmpdir(), "gsd-providers-env-test-")));
  withEnv({ ANTHROPIC_API_KEY: "sk-ant-test-key", ANTHROPIC_OAUTH_TOKEN: undefined, HOME: tmpHome }, () => {
    try {
      const results = runProviderChecks();
      const anthropic = results.find(r => r.name === "anthropic");
      assert.ok(anthropic, "anthropic result should exist");
      assert.equal(anthropic!.status, "ok", "should be ok when env var set");
      assert.ok(anthropic!.message.includes("env"), "should report env source");
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});

test("runProviderChecks returns error for Anthropic when no key present", () => {
  const tmpHome = realpathSync(mkdtempSync(join(tmpdir(), "gsd-providers-test-")));
  withEnv({
    ANTHROPIC_API_KEY: undefined,
    ANTHROPIC_OAUTH_TOKEN: undefined,
    // Clear cross-provider routing env vars (GitHub Copilot can serve Claude models)
    COPILOT_GITHUB_TOKEN: undefined,
    GH_TOKEN: undefined,
    GITHUB_TOKEN: undefined,
    HOME: tmpHome,
    // Use a PATH that contains no AI CLI binaries (claude, codex, gemini, etc.)
    // so the claude-code route is not considered available
    PATH: tmpHome,
  }, () => {
    try {
      const results = runProviderChecks();
      const anthropic = results.find(r => r.name === "anthropic");
      assert.ok(anthropic, "anthropic should be present (default required)");
      assert.equal(anthropic!.status, "error", "should be error when no key");
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});

test("runProviderChecks optional providers have required=false", () => {
  const results = runProviderChecks();
  const optional = results.filter(r => ["brave", "tavily", "jina", "context7"].includes(r.name));
  for (const r of optional) {
    assert.equal(r.required, false, `${r.name} should not be required`);
  }
});

test("runProviderChecks optional providers show unconfigured when no key", () => {
  withEnv(
    { BRAVE_API_KEY: undefined, TAVILY_API_KEY: undefined, JINA_API_KEY: undefined, CONTEXT7_API_KEY: undefined },
    () => {
      const origHome = process.env.HOME;
      process.env.HOME = mkdtempSync(join(tmpdir(), "gsd-providers-test-"));
      try {
        const results = runProviderChecks();
        const brave = results.find(r => r.name === "brave");
        assert.ok(brave, "brave should be present");
        assert.equal(brave!.status, "unconfigured", "should be unconfigured");
      } finally {
        rmSync(process.env.HOME!, { recursive: true, force: true });
        process.env.HOME = origHome;
      }
    }
  );
});

test("runProviderChecks optional providers show ok when key set", () => {
  withEnv({ BRAVE_API_KEY: "test-brave-key" }, () => {
    const results = runProviderChecks();
    const brave = results.find(r => r.name === "brave");
    assert.ok(brave, "brave should be present");
    assert.equal(brave!.status, "ok", "should be ok when env var set");
  });
});

// ─── runProviderChecks — auth.json detection ─────────────────────────────────

test("runProviderChecks detects key from auth.json", () => {
  withEnv({ ANTHROPIC_API_KEY: undefined }, () => {
    const tmpHome = realpathSync(mkdtempSync(join(tmpdir(), "gsd-providers-test-")));
    const agentDir = join(tmpHome, ".gsd", "agent");
    mkdirSync(agentDir, { recursive: true });

    // AuthStorage persists credentials with provider ID as the top-level key:
    // { "anthropic": { "type": "api_key", "key": "..." } }
    const authData = {
      anthropic: { type: "api_key", key: "sk-ant-from-auth-json" },
    };
    writeFileSync(join(agentDir, "auth.json"), JSON.stringify(authData));

    withEnv({ HOME: tmpHome, GSD_HOME: join(tmpHome, ".gsd") }, () => {
      const results = runProviderChecks();
      const anthropic = results.find(r => r.name === "anthropic");
      assert.ok(anthropic, "anthropic should be present");
      assert.equal(anthropic!.status, "ok", "should be ok with auth.json key");
      assert.ok(anthropic!.message.includes("auth.json"), "should report auth.json source");
    });

    rmSync(tmpHome, { recursive: true, force: true });
  });
});

test("runProviderChecks ignores empty placeholder keys in auth.json", () => {
  const tmpHome = realpathSync(mkdtempSync(join(tmpdir(), "gsd-providers-test-")));
  const agentDir = join(tmpHome, ".gsd", "agent");
  mkdirSync(agentDir, { recursive: true });

  // Empty key — what onboarding writes when user skips
  const authData = {
    anthropic: { type: "api_key", key: "" },
  };
  writeFileSync(join(agentDir, "auth.json"), JSON.stringify(authData));

  withEnv({
    ANTHROPIC_API_KEY: undefined,
    ANTHROPIC_OAUTH_TOKEN: undefined,
    COPILOT_GITHUB_TOKEN: undefined,
    GH_TOKEN: undefined,
    GITHUB_TOKEN: undefined,
    HOME: tmpHome,
    GSD_HOME: join(tmpHome, ".gsd"),
    // Exclude AI CLI binaries so the claude-code route is not considered available
    PATH: tmpHome,
  }, () => {
    const results = runProviderChecks();
    const anthropic = results.find(r => r.name === "anthropic");
    assert.ok(anthropic, "anthropic should be present");
    assert.equal(anthropic!.status, "error", "empty placeholder key should count as not configured");
  });

  rmSync(tmpHome, { recursive: true, force: true });
});

test("runProviderChecks detects custom provider keys from models.json", () => {
  const tmpHome = realpathSync(mkdtempSync(join(tmpdir(), "gsd-providers-custom-home-")));
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "gsd-providers-custom-repo-")));
  const agentDir = join(tmpHome, ".gsd", "agent");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(join(repo, ".gsd"), { recursive: true });

  writeFileSync(
    join(repo, ".gsd", "PREFERENCES.md"),
    [
      "---",
      "token_profile: burn-max",
      "models:",
      "  execution:",
      "    model: custom-model",
      "    provider: custom-provider",
      "---",
      "",
    ].join("\n"),
  );
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({
    providers: {
      "custom-provider": {
        api: "openai-completions",
        apiKey: "x",
        baseUrl: "https://example.invalid/v1",
        models: [{ id: "custom-model", name: "Custom Model" }],
      },
    },
  }));

  withEnv({
    HOME: tmpHome,
    CUSTOM_PROVIDER_API_KEY: undefined,
    PATH: tmpHome,
  }, () => {
    withCwd(repo, () => {
      const results = runProviderChecks();
      const custom = results.find(r => r.name === "custom-provider");
      assert.ok(custom, "custom provider result should exist");
      assert.equal(custom!.status, "ok", "models.json apiKey should satisfy custom provider auth");
      assert.ok(custom!.message.includes("models.json"), "should report models.json source");
      assert.equal(summariseProviderIssues(results), null, "custom models.json key should not raise dashboard warning");
    });
  });

  rmSync(repo, { recursive: true, force: true });
  rmSync(tmpHome, { recursive: true, force: true });
});

test("runProviderChecksAsync matches sync for models.json keys and PATH CLI checks", async () => {
  const tmpHome = realpathSync(mkdtempSync(join(tmpdir(), "gsd-providers-async-home-")));
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "gsd-providers-async-repo-")));
  const agentDir = join(tmpHome, ".gsd", "agent");
  const binDir = join(tmpHome, "bin");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(binDir, { recursive: true });
  mkdirSync(join(repo, ".gsd"), { recursive: true });

  writeFileSync(
    join(repo, ".gsd", "PREFERENCES.md"),
    [
      "---",
      "models:",
      "  execution:",
      "    model: custom-model",
      "    provider: custom-provider",
      "  validation:",
      "    model: gemini-2.5-pro",
      "    provider: google-gemini-cli",
      "---",
      "",
    ].join("\n"),
  );
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({
    providers: {
      "custom-provider": {
        api: "openai-completions",
        apiKey: "x",
        baseUrl: "https://example.invalid/v1",
        models: [{ id: "custom-model", name: "Custom Model" }],
      },
    },
  }));

  const fakeGemini = join(binDir, "gemini");
  writeFileSync(fakeGemini, "#!/bin/sh\necho mock\n");
  chmodSync(fakeGemini, 0o755);

  try {
    await withEnvAsync({
      HOME: tmpHome,
      CUSTOM_PROVIDER_API_KEY: undefined,
      GEMINI_API_KEY: undefined,
      GOOGLE_API_KEY: undefined,
      PATH: binDir,
    }, async () => {
      await withCwdAsync(repo, async () => {
        const syncResults = runProviderChecks();
        const asyncResults = await runProviderChecksAsync();

        assert.deepEqual(normalizeProviderResults(asyncResults), normalizeProviderResults(syncResults));
        assert.equal(
          asyncResults.find(r => r.name === "custom-provider")?.status,
          "ok",
          "models.json apiKey should satisfy custom provider auth",
        );
        assert.equal(
          asyncResults.find(r => r.name === "google-gemini-cli")?.status,
          "ok",
          "gemini CLI binary should satisfy explicit CLI provider",
        );
      });
    });
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("runProviderChecks reports missing custom provider key without models.json apiKey", () => {
  const tmpHome = realpathSync(mkdtempSync(join(tmpdir(), "gsd-providers-custom-missing-home-")));
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "gsd-providers-custom-missing-repo-")));
  mkdirSync(join(repo, ".gsd"), { recursive: true });

  writeFileSync(
    join(repo, ".gsd", "PREFERENCES.md"),
    [
      "---",
      "models:",
      "  execution: custom-provider/custom-model",
      "---",
      "",
    ].join("\n"),
  );

  withEnv({
    HOME: tmpHome,
    CUSTOM_PROVIDER_API_KEY: undefined,
    PATH: tmpHome,
  }, () => {
    withCwd(repo, () => {
      const results = runProviderChecks();
      const custom = results.find(r => r.name === "custom-provider");
      assert.ok(custom, "provider-qualified custom model should be checked");
      assert.equal(custom!.status, "error", "missing custom provider key should still be reported");
    });
  });

  rmSync(repo, { recursive: true, force: true });
  rmSync(tmpHome, { recursive: true, force: true });
});

// ─── runProviderChecks — cross-provider routing ──────────────────────────────

test("runProviderChecks reports ok for Anthropic when GitHub Copilot env var is set", () => {
  const tmpHome = realpathSync(mkdtempSync(join(tmpdir(), "gsd-providers-copilot-test-")));
  withEnv({
    ANTHROPIC_API_KEY: undefined,
    ANTHROPIC_OAUTH_TOKEN: undefined,
    COPILOT_GITHUB_TOKEN: PRESENT_TEST_VALUE,
    GH_TOKEN: undefined,
    GITHUB_TOKEN: undefined,
    HOME: tmpHome,
  }, () => {
    try {
      const results = runProviderChecks();
      const anthropic = results.find(r => r.name === "anthropic");
      assert.ok(anthropic, "anthropic result should exist");
      assert.equal(anthropic!.status, "ok", "should be ok when Copilot auth is available");
      assert.ok(anthropic!.message.includes("GitHub Copilot"), "should mention cross-provider source");
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});

test("runProviderChecks reports ok for Anthropic via GITHUB_TOKEN cross-provider routing", () => {
  const tmpHome = realpathSync(mkdtempSync(join(tmpdir(), "gsd-providers-ghtoken-test-")));
  withEnv({
    ANTHROPIC_API_KEY: undefined,
    ANTHROPIC_OAUTH_TOKEN: undefined,
    COPILOT_GITHUB_TOKEN: undefined,
    GH_TOKEN: undefined,
    GITHUB_TOKEN: PRESENT_TEST_VALUE,
    HOME: tmpHome,
  }, () => {
    try {
      const results = runProviderChecks();
      const anthropic = results.find(r => r.name === "anthropic");
      assert.ok(anthropic, "anthropic result should exist");
      assert.equal(anthropic!.status, "ok", "should be ok when GITHUB_TOKEN provides Copilot access");
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});

test("runProviderChecks detects ANTHROPIC_OAUTH_TOKEN as valid Anthropic auth", () => {
  const tmpHome = realpathSync(mkdtempSync(join(tmpdir(), "gsd-providers-oauth-test-")));
  withEnv({
    ANTHROPIC_API_KEY: undefined,
    ANTHROPIC_OAUTH_TOKEN: PRESENT_TEST_VALUE,
    COPILOT_GITHUB_TOKEN: undefined,
    GH_TOKEN: undefined,
    GITHUB_TOKEN: undefined,
    HOME: tmpHome,
  }, () => {
    try {
      const results = runProviderChecks();
      const anthropic = results.find(r => r.name === "anthropic");
      assert.ok(anthropic, "anthropic result should exist");
      assert.equal(anthropic!.status, "ok", "should be ok when ANTHROPIC_OAUTH_TOKEN is set");
      assert.ok(anthropic!.message.includes("env"), "should report env source");
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});

test("runProviderChecks reports ok via Copilot auth.json for Anthropic", () => {
  withEnv({
    ANTHROPIC_API_KEY: undefined,
    ANTHROPIC_OAUTH_TOKEN: undefined,
    COPILOT_GITHUB_TOKEN: undefined,
    GH_TOKEN: undefined,
    GITHUB_TOKEN: undefined,
  }, () => {
    const tmpHome = realpathSync(mkdtempSync(join(tmpdir(), "gsd-providers-copilot-auth-test-")));
    const agentDir = join(tmpHome, ".gsd", "agent");
    mkdirSync(agentDir, { recursive: true });

    // GitHub Copilot OAuth in auth.json
    const authData = {
      "github-copilot": { type: "oauth", apiKey: "ghu_copilot-key", expires: Date.now() + 3_600_000 },
    };
    writeFileSync(join(agentDir, "auth.json"), JSON.stringify(authData));

    withEnv({ HOME: tmpHome, GSD_HOME: join(tmpHome, ".gsd") }, () => {
      const results = runProviderChecks();
      const anthropic = results.find(r => r.name === "anthropic");
      assert.ok(anthropic, "anthropic result should exist");
      assert.equal(anthropic!.status, "ok", "should be ok when Copilot is authenticated in auth.json");
      assert.ok(anthropic!.message.includes("GitHub Copilot"), "should mention Copilot as source");
    });

    rmSync(tmpHome, { recursive: true, force: true });
  });
});

const VERTEX_MODEL = ["  execution: anthropic-vertex/claude-sonnet-4-6"];
const VERTEX_SIGN_IN = { "auth.json": JSON.stringify({ "anthropic-vertex": { type: "api_key", key: PRESENT_TEST_VALUE } }) };
const VERTEX_PROXY = { api: "anthropic-messages", baseUrl: "http://127.0.0.1:1", models: [{ id: "claude-sonnet-4-6" }] };
const vertexModelsJson = (entry: object) => ({ "models.json": JSON.stringify({ providers: { "anthropic-vertex": entry } }) });

/**
 * Run both ways of the check in a throwaway project whose execution model is `models`.
 * `agentFiles` go into the agent folder of GSD_HOME, which is not ~/.gsd unless `folder` says so.
 */
async function checkVertexProject(t: TestContext, models: readonly string[], agentFiles: Record<string, string> = {}, folder = "own") {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "gsd-providers-vertex-home-")));
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "gsd-providers-vertex-repo-")));
  t.after(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });
  mkdirSync(join(repo, ".gsd"), { recursive: true });
  mkdirSync(join(home, folder, "agent"), { recursive: true });
  writeFileSync(join(repo, ".gsd", "PREFERENCES.md"), ["---", "token_profile: burn-max", "models:", ...models, "---", ""].join("\n"));
  mkdirSync(join(home, ".pi", "agent"), { recursive: true });
  for (const [name, content] of Object.entries(agentFiles)) writeFileSync(join(home, folder, "agent", name), content);

  const modelsPath = join(home, folder, "agent", "models.json");
  let results: ProviderCheckResult[] = [];
  let reads: number[] = []; // of models.json during the asynchronous check: blocking, not blocking
  await withEnvAsync({
    HOME: home,
    USERPROFILE: home,
    GSD_HOME: folder === ".gsd" ? undefined : join(home, folder),
    GSD_TEST_VERTEX_KEY: undefined,
    ANTHROPIC_API_KEY: undefined,
    ANTHROPIC_OAUTH_TOKEN: undefined,
    ANTHROPIC_VERTEX_PROJECT_ID: undefined,
  }, () => withCwdAsync(repo, async () => {
    results = runProviderChecks();
    const sync = t.mock.method(fs, "readFileSync");
    const async = t.mock.method(fsPromises, "readFile");
    syncBuiltinESMExports();
    const asyncResults = await runProviderChecksAsync();
    reads = [sync, async].map(({ mock }) => mock.calls.filter(call => call.arguments[0] === modelsPath).length);
    t.mock.restoreAll();
    syncBuiltinESMExports();
    assert.deepEqual(asyncResults, results, "both ways of the check agree");
  }));
  return { results, reads, vertex: results.find(r => r.name === "anthropic-vertex") };
}

test("provider checks report anthropic-vertex without a model, whatever else is stored for it", async (t) => {
  const inline = VERTEX_MODEL;
  const object = ["  execution:", "    model: claude-sonnet-4-6", "    provider: anthropic-vertex"];
  for (const [models, files] of [
    [inline, {}],
    [inline, VERTEX_SIGN_IN],
    [object, VERTEX_SIGN_IN],
    [inline, vertexModelsJson({ apiKey: PRESENT_TEST_VALUE })],
    // Entries that the running program rejects.
    [inline, { ...VERTEX_SIGN_IN, ...vertexModelsJson({ ...VERTEX_PROXY, models: [{}] }) }],
    [inline, { ...VERTEX_SIGN_IN, ...vertexModelsJson({ ...VERTEX_PROXY, models: "claude-sonnet-4-6" }) }],
    [inline, { ...VERTEX_SIGN_IN, ...vertexModelsJson({ ...VERTEX_PROXY, baseUrl: undefined }) }],
    [inline, { ...VERTEX_SIGN_IN, ...vertexModelsJson({ ...VERTEX_PROXY, api: undefined }) }],
  ] as const) {
    const { results, vertex } = await checkVertexProject(t, models, files);
    assert.equal(vertex?.status, "error");
    assert.match(vertex!.message, /no built-in Claude models for Google Cloud \(Anthropic Vertex\)/);
    assert.equal(vertex!.detail, undefined, "no advice to set a key");
    assert.ok(!results.some(r => r.name === "anthropic"), "plain anthropic is not required");
    assert.match(summariseProviderIssues(results) ?? "", /Anthropic Vertex has no models/);
  }
});

test("provider checks accept an anthropic-vertex proxy with a key", async (t) => {
  const withKey = { ...VERTEX_PROXY, apiKey: PRESENT_TEST_VALUE };
  const commented = { "models.json": `\uFEFF{ // my proxy\n "providers": { "anthropic-vertex": ${JSON.stringify(withKey)}, } }` };
  for (const [files, source] of [
    [vertexModelsJson(withKey), "models.json"],
    [vertexModelsJson({ ...VERTEX_PROXY, apiKey: "!exit 1" }), "models.json"], // the check runs no command
    [commented, "models.json"],
    [{ ...vertexModelsJson(VERTEX_PROXY), ...VERTEX_SIGN_IN }, "auth.json"],
  ] as const) {
    const { results, reads, vertex } = await checkVertexProject(t, VERTEX_MODEL, files);
    assert.deepEqual(reads, [0, 1], "the asynchronous check reads models.json once and does not block");
    assert.equal(vertex?.status, "ok");
    assert.equal(vertex!.message, `Anthropic Vertex — key present (${source})`);
    assert.equal(summariseProviderIssues(results), null);
  }
});

test("the asynchronous provider check reads models.json of the default home once for all providers", async (t) => {
  const models = [...VERTEX_MODEL, "  planning: google-vertex/gemini-3-flash-preview"];
  const providers = {
    "anthropic-vertex": { ...VERTEX_PROXY, apiKey: PRESENT_TEST_VALUE },
    "google-vertex": { apiKey: PRESENT_TEST_VALUE },
  };
  const { results, reads, vertex } = await checkVertexProject(t, models, { "models.json": JSON.stringify({ providers }) }, ".gsd");
  assert.deepEqual(reads, [0, 1], "one read that does not block");
  assert.equal(vertex?.status, "ok");
  assert.equal(results.find(r => r.name === "google-vertex")?.status, "ok");
});

test("provider checks report the missing key of an anthropic-vertex proxy, not missing models", async (t) => {
  for (const apiKey of [undefined, " ", "$GSD_TEST_VERTEX_KEY"]) {
    const { results, vertex } = await checkVertexProject(t, VERTEX_MODEL, {
      ...vertexModelsJson({ ...VERTEX_PROXY, apiKey }),
      // GSD does not read the file of Pi.
      "../../.pi/agent/models.json": vertexModelsJson({ ...VERTEX_PROXY, apiKey: PRESENT_TEST_VALUE })["models.json"],
    });
    assert.equal(vertex?.status, "error");
    assert.equal(vertex!.message, "Anthropic Vertex — not configured");
    assert.equal(vertex!.detail, "Its entry in models.json needs an apiKey, and a variable named there must be set");
    assert.match(summariseProviderIssues(results) ?? "", /Anthropic Vertex key missing/);
  }
});

test("provider checks of other providers still skip a models.json with comments", async (t) => {
  const noKey = `\uFEFF{ // local settings\n "providers": { "google-vertex": { "apiKey": "$GSD_TEST_VERTEX_KEY" } } }`;
  for (const path of ["models.json", "../../.pi/agent/models.json"]) {
    const { results } = await checkVertexProject(t, ["  execution: google-vertex/gemini-3-flash-preview"], { [path]: noKey });
    assert.equal(results.find(r => r.name === "google-vertex")?.status, "error");
  }
});

// ─── Cross-provider routing: Codex & Gemini CLI (#2922) ────────────────────

test("runProviderChecks reports ok for Google via google-gemini-cli auth.json (#2922)", () => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "gsd-providers-gemini-cli-repo-")));
  mkdirSync(join(repo, ".gsd"), { recursive: true });
  writeFileSync(
    join(repo, ".gsd", "PREFERENCES.md"),
    [
      "---",
      "models:",
      "  execution: gemini-2.5-pro",
      "---",
      "",
    ].join("\n"),
  );

  const tmpHome = realpathSync(mkdtempSync(join(tmpdir(), "gsd-providers-gemini-cli-home-")));
  const agentDir = join(tmpHome, ".gsd", "agent");
  mkdirSync(agentDir, { recursive: true });

  // google-gemini-cli OAuth in auth.json (no google API key)
  const authData = {
    "google-gemini-cli": { type: "oauth", expires: Date.now() + 3_600_000 },
  };
  writeFileSync(join(agentDir, "auth.json"), JSON.stringify(authData));

  withEnv({
    HOME: tmpHome,
    GSD_HOME: join(tmpHome, ".gsd"),
    PATH: tmpHome,
    GEMINI_API_KEY: undefined,
    GOOGLE_API_KEY: undefined,
  }, () => {
    withCwd(repo, () => {
      const results = runProviderChecks();
      const google = results.find(r => r.name === "google");
      assert.ok(google, "google result should exist");
      assert.equal(google!.status, "ok", "should be ok when google-gemini-cli auth is available (#2922)");
      assert.ok(google!.message.includes("Google Gemini CLI"), "should mention Gemini CLI as the source (#2922)");
    });
  });

  rmSync(repo, { recursive: true, force: true });
  rmSync(tmpHome, { recursive: true, force: true });
});

test("runProviderChecks reports ok for OpenAI via openai-codex auth.json (#2922)", () => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "gsd-providers-codex-repo-")));
  mkdirSync(join(repo, ".gsd"), { recursive: true });
  writeFileSync(
    join(repo, ".gsd", "PREFERENCES.md"),
    [
      "---",
      "models:",
      "  execution: gpt-4o",
      "---",
      "",
    ].join("\n"),
  );

  const tmpHome = realpathSync(mkdtempSync(join(tmpdir(), "gsd-providers-codex-home-")));
  const agentDir = join(tmpHome, ".gsd", "agent");
  mkdirSync(agentDir, { recursive: true });

  // openai-codex OAuth in auth.json (no openai API key)
  const authData = {
    "openai-codex": { type: "oauth", apiKey: "codex-token", expires: Date.now() + 3_600_000 },
  };
  writeFileSync(join(agentDir, "auth.json"), JSON.stringify(authData));

  withEnv({
    HOME: tmpHome,
    GSD_HOME: join(tmpHome, ".gsd"),
    OPENAI_API_KEY: undefined,
    // Clear Copilot env vars so it doesn't route through Copilot
    COPILOT_GITHUB_TOKEN: undefined,
    GH_TOKEN: undefined,
    GITHUB_TOKEN: undefined,
  }, () => {
    withCwd(repo, () => {
      const results = runProviderChecks();
      const openai = results.find(r => r.name === "openai");
      assert.ok(openai, "openai result should exist");
      assert.equal(openai!.status, "ok", "should be ok when openai-codex auth is available (#2922)");
      assert.ok(openai!.message.includes("Codex"), "should mention Codex as the source (#2922)");
    });
  });

  rmSync(repo, { recursive: true, force: true });
  rmSync(tmpHome, { recursive: true, force: true });
});

test("runProviderChecks reports ok for claude-code without any API key", () => {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "gsd-providers-cc-repo-")));
  mkdirSync(join(repo, ".gsd"), { recursive: true });
  writeFileSync(
    join(repo, ".gsd", "PREFERENCES.md"),
    [
      "---",
      "models:",
      "  execution:",
      "    model: claude-sonnet-4-6",
      "    provider: claude-code",
      "---",
      "",
    ].join("\n"),
  );

  const tmpHome = realpathSync(mkdtempSync(join(tmpdir(), "gsd-providers-cc-home-")));

  withEnv({
    HOME: tmpHome,
    ANTHROPIC_API_KEY: undefined,
    ANTHROPIC_OAUTH_TOKEN: undefined,
  }, () => {
    withCwd(repo, () => {
      const results = runProviderChecks();
      const cc = results.find(r => r.name === "claude-code");
      assert.ok(cc, "claude-code result should exist");
      assert.equal(cc!.status, "ok", "claude-code uses CLI auth — must be ok without API keys");
      assert.ok(cc!.message.includes("CLI auth"), "should indicate CLI auth");
    });
  });

  rmSync(repo, { recursive: true, force: true });
  rmSync(tmpHome, { recursive: true, force: true });
});

test("runProviderChecks reports errors for required Google CLI providers missing from PATH", () => {
  const scenarios = [
    { provider: "google-gemini-cli", label: "Google Gemini CLI", model: "gemini-2.5-pro" },
    { provider: "google-antigravity", label: "Antigravity", model: "default" },
  ];

  for (const { provider, label, model } of scenarios) {
    const repo = realpathSync(mkdtempSync(join(tmpdir(), `gsd-providers-${provider}-repo-`)));
    mkdirSync(join(repo, ".gsd"), { recursive: true });
    writeFileSync(
      join(repo, ".gsd", "PREFERENCES.md"),
      [
        "---",
        "models:",
        "  execution:",
        `    model: ${model}`,
        `    provider: ${provider}`,
        "---",
        "",
      ].join("\n"),
    );

    const tmpHome = realpathSync(mkdtempSync(join(tmpdir(), `gsd-providers-${provider}-home-`)));

    withEnv({
      HOME: tmpHome,
      PATH: tmpHome,
    }, () => {
      withCwd(repo, () => {
        const results = runProviderChecks();
        const cli = results.find(r => r.name === provider);
        assert.ok(cli, `${provider} result should exist`);
        assert.equal(cli!.status, "error", `${provider} should error when the CLI binary is missing`);
        assert.ok(cli!.detail?.includes(label), "should explain which CLI must be installed");
      });
    });

    rmSync(repo, { recursive: true, force: true });
    rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("runProviderChecks reports ok for Anthropic via claude-code binary in PATH", () => {
  // Simulate a user who has no Anthropic API key but has the claude CLI installed.
  // Their PREFERENCES use a claude model without an explicit provider, so the doctor
  // infers "anthropic" — but the claude-code route should satisfy it.
  const tmpHome = realpathSync(mkdtempSync(join(tmpdir(), "gsd-providers-cc-route-home-")));
  const binDir = join(tmpHome, "bin");
  mkdirSync(binDir, { recursive: true });

  // Create a fake `claude` binary so the PATH scan finds it
  const fakeClaude = join(binDir, "claude");
  writeFileSync(fakeClaude, "#!/bin/sh\necho mock\n");
  chmodSync(fakeClaude, 0o755);

  withEnv({
    HOME: tmpHome,
    ANTHROPIC_API_KEY: undefined,
    ANTHROPIC_OAUTH_TOKEN: undefined,
    COPILOT_GITHUB_TOKEN: undefined,
    GH_TOKEN: undefined,
    GITHUB_TOKEN: undefined,
    PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
  }, () => {
    try {
      const results = runProviderChecks();
      const anthropic = results.find(r => r.name === "anthropic");
      assert.ok(anthropic, "anthropic result should exist");
      assert.equal(anthropic!.status, "ok", "should be ok when claude CLI binary is in PATH");
      assert.ok(anthropic!.message.toLowerCase().includes("claude"), "should mention claude-code as source");
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});

test("runProviderChecks ignores external CLI auth sentinels when the CLI is missing", () => {
  const scenarios = [
    {
      requiredProvider: "anthropic",
      routeProvider: "claude-code",
      model: "claude-sonnet-4-6",
      env: {
        ANTHROPIC_API_KEY: undefined,
        ANTHROPIC_OAUTH_TOKEN: undefined,
        COPILOT_GITHUB_TOKEN: undefined,
        GH_TOKEN: undefined,
        GITHUB_TOKEN: undefined,
      },
    },
    {
      requiredProvider: "google",
      routeProvider: "google-gemini-cli",
      model: "gemini-2.5-pro",
      env: {
        GEMINI_API_KEY: undefined,
        GOOGLE_API_KEY: undefined,
      },
    },
  ];

  for (const { requiredProvider, routeProvider, model, env } of scenarios) {
    const repo = realpathSync(mkdtempSync(join(tmpdir(), `gsd-providers-${routeProvider}-sentinel-repo-`)));
    const tmpHome = realpathSync(mkdtempSync(join(tmpdir(), `gsd-providers-${routeProvider}-sentinel-home-`)));
    const agentDir = join(tmpHome, ".gsd", "agent");
    mkdirSync(join(repo, ".gsd"), { recursive: true });
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(
      join(repo, ".gsd", "PREFERENCES.md"),
      [
        "---",
        "models:",
        `  execution: ${model}`,
        "---",
        "",
      ].join("\n"),
    );
    writeFileSync(join(agentDir, "auth.json"), JSON.stringify({
      [routeProvider]: { type: "api_key", key: "cli" },
    }));

    withEnv({
      ...env,
      HOME: tmpHome,
      GSD_HOME: join(tmpHome, ".gsd"),
      PATH: tmpHome,
    }, () => {
      withCwd(repo, () => {
        const results = runProviderChecks();
        const provider = results.find(r => r.name === requiredProvider);
        assert.ok(provider, `${requiredProvider} result should exist`);
        assert.equal(provider!.status, "error", `${routeProvider} sentinel should not satisfy ${requiredProvider}`);
      });
    });

    rmSync(repo, { recursive: true, force: true });
    rmSync(tmpHome, { recursive: true, force: true });
  }
});

test("runProviderChecks detects claude.cmd in PATH on Windows (#4503)", { skip: process.platform !== "win32" }, () => {
  const tmpHome = realpathSync(mkdtempSync(join(tmpdir(), "gsd-providers-cc-win-route-home-")));
  const binDir = join(tmpHome, "bin");
  mkdirSync(binDir, { recursive: true });

  // On Windows, users commonly install Claude via a .cmd shim.
  const fakeClaudeCmd = join(binDir, "claude.cmd");
  writeFileSync(fakeClaudeCmd, "@echo off\r\necho mock\r\n");

  withEnv({
    HOME: tmpHome,
    ANTHROPIC_API_KEY: undefined,
    ANTHROPIC_OAUTH_TOKEN: undefined,
    COPILOT_GITHUB_TOKEN: undefined,
    GH_TOKEN: undefined,
    GITHUB_TOKEN: undefined,
    // Explicitly use ';' to mirror Windows PATH entries.
    PATH: `${binDir};${process.env.PATH ?? ""}`,
    PATHEXT: ".COM;.EXE;.BAT;.CMD",
  }, () => {
    try {
      const results = runProviderChecks();
      const anthropic = results.find(r => r.name === "anthropic");
      assert.ok(anthropic, "anthropic result should exist");
      assert.equal(anthropic!.status, "ok", "should be ok when claude.cmd is in PATH");
      assert.ok(anthropic!.message.toLowerCase().includes("claude"), "should mention claude-code as source");
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});

test("runProviderChecks detects claude.exe in PATH on Windows (#4548)", { skip: process.platform !== "win32" }, () => {
  const tmpHome = realpathSync(mkdtempSync(join(tmpdir(), "gsd-providers-cc-exe-home-")));
  const binDir = join(tmpHome, "bin");
  mkdirSync(binDir, { recursive: true });

  // Some Windows installs ship a direct claude.exe binary (not a .cmd shim).
  const fakeClaudeExe = join(binDir, "claude.exe");
  writeFileSync(fakeClaudeExe, "");

  withEnv({
    HOME: tmpHome,
    ANTHROPIC_API_KEY: undefined,
    ANTHROPIC_OAUTH_TOKEN: undefined,
    COPILOT_GITHUB_TOKEN: undefined,
    GH_TOKEN: undefined,
    GITHUB_TOKEN: undefined,
    PATH: `${binDir};${process.env.PATH ?? ""}`,
    PATHEXT: ".COM;.EXE;.BAT;.CMD",
  }, () => {
    try {
      const results = runProviderChecks();
      const anthropic = results.find(r => r.name === "anthropic");
      assert.ok(anthropic, "anthropic result should exist");
      assert.equal(anthropic!.status, "ok", "should be ok when claude.exe is in PATH (#4548)");
      assert.ok(anthropic!.message.toLowerCase().includes("claude"), "should mention claude-code as source");
    } finally {
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});


test("runProviderChecksAsync reports error for required cursor-agent when binary is missing", async () => {
  clearCursorAgentReadinessCache();
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "gsd-providers-cursor-repo-")));
  mkdirSync(join(repo, ".gsd"), { recursive: true });
  writeFileSync(
    join(repo, ".gsd", "PREFERENCES.md"),
    [
      "---",
      "models:",
      "  execution:",
      "    model: composer-2.5",
      "    provider: cursor-agent",
      "---",
      "",
    ].join("\n"),
  );

  const tmpHome = realpathSync(mkdtempSync(join(tmpdir(), "gsd-providers-cursor-home-")));

  await withEnvAsync({
    HOME: tmpHome,
    PATH: tmpHome,
    CURSOR_API_KEY: undefined,
  }, async () => {
    await withCwdAsync(repo, async () => {
      const results = await runProviderChecksAsync();
      const cursor = results.find(r => r.name === "cursor-agent");
      assert.ok(cursor, "cursor-agent result should exist");
      assert.equal(cursor!.status, "error", "cursor-agent should error when the CLI binary is missing");
      assert.ok(cursor!.detail?.includes("Cursor Agent"), "should explain Cursor Agent must be installed");
    });
  });

  rmSync(repo, { recursive: true, force: true });
  rmSync(tmpHome, { recursive: true, force: true });
});

for (const answer of ["Not logged in", "try again later"]) test(`runProviderChecksAsync does not route OpenAI via cursor-agent that answers "${answer}"`, async () => {
  clearCursorAgentReadinessCache();
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "gsd-providers-cursor-route-repo-")));
  mkdirSync(join(repo, ".gsd"), { recursive: true });
  writeFileSync(
    join(repo, ".gsd", "PREFERENCES.md"),
    [
      "---",
      "models:",
      "  execution: gpt-5.5",
      "---",
      "",
    ].join("\n"),
  );

  const tmpHome = realpathSync(mkdtempSync(join(tmpdir(), "gsd-providers-cursor-route-home-")));
  const binDir = join(tmpHome, "bin");
  mkdirSync(binDir, { recursive: true });
  writeFakeCursorAgent(binDir, answer);

  await withEnvAsync({
    HOME: tmpHome,
    OPENAI_API_KEY: undefined,
    COPILOT_GITHUB_TOKEN: undefined,
    GH_TOKEN: undefined,
    GITHUB_TOKEN: undefined,
    PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
  }, async () => {
    try {
      await withCwdAsync(repo, async () => {
        const results = await runProviderChecksAsync();
        const openai = results.find(r => r.name === "openai");
        assert.ok(openai, "openai result should exist");
        assert.equal(openai!.status, "error", "binary-only cursor-agent must not satisfy OpenAI routing");
        assert.ok(openai!.detail?.includes("OPENAI_API_KEY"), "should still tell the user how to configure OpenAI");
      });
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});

test("runProviderChecksAsync routes OpenAI via authenticated cursor-agent CLI", async () => {
  clearCursorAgentReadinessCache();
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "gsd-providers-cursor-auth-route-repo-")));
  mkdirSync(join(repo, ".gsd"), { recursive: true });
  writeFileSync(
    join(repo, ".gsd", "PREFERENCES.md"),
    [
      "---",
      "models:",
      "  execution: gpt-5.5",
      "---",
      "",
    ].join("\n"),
  );

  const tmpHome = realpathSync(mkdtempSync(join(tmpdir(), "gsd-providers-cursor-auth-route-home-")));
  const binDir = join(tmpHome, "bin");
  mkdirSync(binDir, { recursive: true });
  writeFakeCursorAgent(binDir, "Authenticated as user@example.com");

  await withEnvAsync({
    HOME: tmpHome,
    OPENAI_API_KEY: undefined,
    COPILOT_GITHUB_TOKEN: undefined,
    GH_TOKEN: undefined,
    GITHUB_TOKEN: undefined,
    CURSOR_API_KEY: undefined,
    PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
  }, async () => {
    try {
      await withCwdAsync(repo, async () => {
        const results = await runProviderChecksAsync();
        const openai = results.find(r => r.name === "openai");
        assert.ok(openai, "openai result should exist");
        assert.equal(openai!.status, "ok", "authenticated cursor-agent should satisfy OpenAI routing");
        assert.ok(openai!.message.toLowerCase().includes("cursor"), "should mention cursor-agent as source");
      });
    } finally {
      rmSync(repo, { recursive: true, force: true });
      rmSync(tmpHome, { recursive: true, force: true });
    }
  });
});

test("PROVIDER_ROUTES includes google-antigravity and google-gemini-cli as routes for google (#2922)", async () => {
  const { readFileSync: readFS } = await import("node:fs");
  const { dirname: dirn, join: joinPath } = await import("node:path");
  const { fileURLToPath: fileUrl } = await import("node:url");
  const __dir = dirn(fileUrl(import.meta.url));
  const src = readFS(joinPath(__dir, "..", "doctor-providers.ts"), "utf-8");

  assert.ok(
    src.includes('google: ["google-antigravity", "google-gemini-cli", "cursor-agent"]'),
    'PROVIDER_ROUTES must prefer "google-antigravity" over "google-gemini-cli" for google (#2922)',
  );
});

test("PROVIDER_ROUTES includes openai-codex as route for openai (#2922)", async () => {
  const { readFileSync: readFS } = await import("node:fs");
  const { dirname: dirn, join: joinPath } = await import("node:path");
  const { fileURLToPath: fileUrl } = await import("node:url");
  const __dir = dirn(fileUrl(import.meta.url));
  const src = readFS(joinPath(__dir, "..", "doctor-providers.ts"), "utf-8");

  // PROVIDER_ROUTES must map openai -> [..., "openai-codex"]
  assert.ok(
    src.includes('"openai-codex"'),
    'PROVIDER_ROUTES must include "openai-codex" as a route (#2922)',
  );
});
