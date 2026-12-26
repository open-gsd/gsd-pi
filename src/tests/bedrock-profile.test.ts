import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { AuthStorage } from "@gsd/pi-coding-agent/core/auth-storage.js";
import { ModelRegistry } from "@gsd/pi-coding-agent/core/model-registry.js";
import { SessionManager } from "@gsd/pi-coding-agent/core/session-manager.js";
import { SettingsManager } from "@gsd/pi-coding-agent/core/settings-manager.js";
import { FallbackResolver } from "../../packages/gsd-agent-core/src/fallback-resolver.js";
import { createAgentSession } from "../../packages/gsd-agent-core/src/sdk.js";
import { findModelOverride } from "../cli-model-override.js";
import { validateConfiguredModel } from "../startup-model-validation.js";
import { resolveModelId } from "../resources/extensions/gsd/auto-model-selection.js";

const provider = "amazon-bedrock";
const id = "anthropic.claude-haiku-4-5-20251001-v1:0";
const profiles = ["us", "global", "eu", "apac", "jp"].map(prefix => ({ provider, id: prefix + "." + id }));

function configure(t: TestContext, region?: string) {
  const old = process.env;
  process.env = { ...old };
  t.after(() => { process.env = old; });
  delete process.env.AWS_DEFAULT_REGION;
  delete process.env.AWS_REGION;
  if (region) process.env.AWS_REGION = region;
}

test("startup selects the matching Bedrock profile and keeps saved thinking", t => {
  configure(t, "eu-west-1");
  process.env.AWS_DEFAULT_REGION = "us-west-2";
  const warnings = t.mock.method(console, "warn", () => {});
  const settings = SettingsManager.inMemory({ defaultProvider: provider, defaultModel: id, defaultThinkingLevel: "high" });
  const result = validateConfiguredModel({ getAvailable: () => profiles }, settings);
  assert.equal(result.action, "preserved");
  assert.equal(settings.getDefaultModel(), id);
  assert.equal(warnings.mock.callCount(), 1);
  assert.equal(warnings.mock.calls[0].arguments[0], `[gsd] Bedrock profile for ${id} in eu-west-1: eu.${id}.`);
  assert.equal(settings.getDefaultThinkingLevel(), "high");
});

// Use separate processes so each start has its own once-per-process notices.
function savedStarts(t: TestContext, models: typeof profiles, regions: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "bedrock-start-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "settings.json");
  const original = JSON.stringify({ defaultProvider: provider, defaultModel: id, defaultThinkingLevel: "high" });
  writeFileSync(file, original);
  const starts = regions.map(region => {
    const child = spawnSync(process.execPath, [
      "--import", "./src/resources/extensions/gsd/tests/resolve-ts.mjs", "--experimental-strip-types",
      "--input-type=module", "-e", `
        import { SettingsManager } from "@gsd/pi-coding-agent/core/settings-manager.js";
        import { findSessionModel } from "@gsd/agent-core/session/agent-session-model.js";
        import { validateConfiguredModel } from "./src/startup-model-validation.ts";
        const settings = SettingsManager.create(process.argv[1], process.argv[1]);
        const models = JSON.parse(process.argv[2]);
        const registry = {
          getAll: () => models, getAvailable: () => models, getProviderAuthMode: () => undefined,
          hasConfiguredAuth: () => true, getModelRuntime: () => registry,
          getModel: (provider, id) => models.find(m => m.provider === provider && m.id === id),
        };
        const model = await findSessionModel(registry, settings);
        const { action } = validateConfiguredModel(registry, settings);
        await settings.flush();
        console.log(JSON.stringify({ model: model?.id, action }));
      `, dir, JSON.stringify(models),
    ], { cwd: new URL("../../", import.meta.url), env: { ...process.env, AWS_REGION: region }, encoding: "utf8" });
    assert.equal(child.status, 0, child.stderr);
    const notices = child.stderr.split(/\r?\n/).filter(line => line.startsWith("[gsd] Bedrock"));
    assert.equal(notices.length, 1, child.stderr);
    return { ...JSON.parse(child.stdout), notice: notices[0], saved: readFileSync(file, "utf8") };
  });
  return { original, starts };
}

test("a global-only profile warns on both starts without rewriting the saved name", t => {
  const { starts, original } = savedStarts(t, [profiles[1]], ["ca-central-1", "ca-central-1"]);
  for (const start of starts) {
    assert.equal(start.model, "global." + id);
    assert.match(start.notice, /Requests may be processed in any region/);
  }
  for (const start of starts) {
    assert.equal(start.action, "preserved");
    assert.equal(start.saved, original);
  }
});

test("changing region between starts picks a new profile for the same saved name", t => {
  const { starts, original } = savedStarts(t, profiles, ["eu-west-1", "US-EAST-1"]);
  assert.deepEqual(starts.map(s => s.model), ["eu." + id, "us." + id]);
  assert.deepEqual(starts.map(s => s.saved), [original, original]);
});

test("upper-case GovCloud region excludes commercial profile suggestions", t => {
  const { starts: [start], original } = savedStarts(t, profiles, ["US-GOV-WEST-1"]);
  assert.equal(start.model, undefined);
  assert.match(start.notice, /no GovCloud profile/i);
  for (const model of profiles) assert.ok(!start.notice.includes(model.id));
  assert.equal(start.saved, original);
});

test("global profile notice explains processing geography and how to choose another profile", t => {
  configure(t, "ca-central-1");
  const warnings = t.mock.method(console, "warn", () => {});
  assert.equal(findModelOverride(profiles, id), profiles[1]);
  assert.equal(warnings.mock.callCount(), 1);
  const message = String(warnings.mock.calls[0].arguments[0]);
  assert.ok(message.includes("global." + id));
  assert.match(message, /requests may be processed in any region/i);
  assert.match(message, /choose another listed profile/i);
  assert.doesNotMatch(message, /[\r\n]/);
});

test("GovCloud without a matching profile never suggests commercial profiles", t => {
  configure(t, "us-gov-west-1");
  const warnings = t.mock.method(console, "warn", () => {});
  const commercial = profiles.slice(0, 3);
  assert.equal(findModelOverride(commercial, id), undefined);
  assert.equal(warnings.mock.callCount(), 1);
  const message = String(warnings.mock.calls[0].arguments[0]);
  assert.match(message, /no GovCloud profile/i);
  assert.ok(message.includes(id));
  for (const model of commercial) assert.ok(!message.includes(model.id));
});

test("missing, unknown or unmatched region preserves the setting and lists exact profiles", t => {
  configure(t);
  const warnings = t.mock.method(console, "warn", () => {});
  for (const region of ["", "us-unknown-9", "eu-west-1"]) {
    process.env.AWS_REGION = region;
    const settings = SettingsManager.inMemory({ defaultProvider: provider, defaultModel: id, defaultThinkingLevel: "high" });
    const models = region === "eu-west-1" ? [profiles[0]] : profiles;
    validateConfiguredModel({ getAvailable: () => models }, settings);
    assert.equal(settings.getDefaultModel(), id);
    assert.equal(settings.getDefaultThinkingLevel(), "high");
    assert.equal(findModelOverride(models, id), undefined);
  }
  assert.ok(warnings.mock.calls.some(call => String(call.arguments[0]).includes("us." + id)));
});

test("CLI and workflow preferences accept bare and qualified names with exact IDs first", t => {
  configure(t);
  process.env.AWS_DEFAULT_REGION = "ap-northeast-1";
  const exact = { provider, id };
  for (const name of [id, provider + "/" + id]) {
    assert.equal(findModelOverride(profiles, name), profiles[4]);
    assert.equal(resolveModelId(name, profiles.slice(0, 4), provider), profiles[3]);
    assert.equal(resolveModelId(name, profiles.slice(0, 3), provider), profiles[1]);
    assert.equal(findModelOverride([...profiles, exact], name), exact);
    assert.equal(resolveModelId(name, [...profiles, exact], provider), exact);
  }
  assert.equal(findModelOverride(profiles, "us." + id), profiles[0]);
  assert.equal(findModelOverride(profiles, id.slice(0, -2)), undefined);
  assert.equal(findModelOverride(profiles, "other/" + id), undefined);
  assert.equal(findModelOverride([{ provider: "other", id: "jp." + id }], id), undefined);
});

async function offlineSession(t: TestContext) {
  configure(t, "eu-west-1");
  const dir = mkdtempSync(join(tmpdir(), "bedrock-profile-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const authStorage = AuthStorage.inMemory();
  const modelRegistry = await ModelRegistry.inMemory(authStorage);
  t.mock.method(modelRegistry, "hasConfiguredAuth", () => true);
  t.mock.method(modelRegistry.getModelRuntime(), "hasConfiguredAuth", () => true);
  t.mock.method(modelRegistry, "isProviderRequestReady", () => true);
  const settingsManager = SettingsManager.inMemory({
    defaultProvider: provider, defaultModel: id, defaultThinkingLevel: "high",
    fallback: { enabled: true, chains: { backup: [{ provider, model: id }] } },
  });
  return { cwd: dir, agentDir: dir, modelRegistry, authStorage, settingsManager };
}

test("SDK uses the saved Bedrock profile before selecting an unrelated initial model", async t => {
  const options = await offlineSession(t);
  const fresh = await createAgentSession({ ...options, sessionManager: SessionManager.inMemory() });
  t.after(() => fresh.session.dispose());
  assert.equal(fresh.session.model?.id, "eu." + id);
  assert.equal(fresh.session.thinkingLevel, "high");
});

test("a resumed Bedrock session takes priority over a different default", async t => {
  const options = await offlineSession(t);
  const history = SessionManager.inMemory();
  history.appendModelChange(provider, id);
  history.appendMessage({ role: "user", content: "hello", timestamp: 1 });
  options.settingsManager.setDefaultModelAndProvider(provider, "amazon.nova-lite-v1:0");
  const resumed = await createAgentSession({ ...options, sessionManager: history });
  t.after(() => resumed.session.dispose());
  assert.equal(resumed.session.model?.id, "eu." + id);
  delete process.env.AWS_REGION;
  const unresolved = await createAgentSession({ ...options, sessionManager: history });
  t.after(() => unresolved.session.dispose());
  assert.equal(unresolved.session.model?.provider, "unknown");
  assert.equal(history.buildSessionContext().model?.modelId, id);
});

test("fallback chains match the resolved profile in both directions", async t => {
  const { settingsManager, authStorage, modelRegistry } = await offlineSession(t);
  const resolver = new FallbackResolver(settingsManager, authStorage, modelRegistry);
  assert.equal((await resolver.getBestAvailable("backup"))?.model.id, "eu." + id);
  assert.deepEqual(resolver.findChainsForModel(provider, "eu." + id), ["backup"]);
  assert.deepEqual(resolver.findChainsForModel(provider, "us." + id), []);
});
