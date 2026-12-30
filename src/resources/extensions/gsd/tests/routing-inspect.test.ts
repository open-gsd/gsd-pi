import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ExtensionCommandContext, Theme } from "@gsd/pi-coding-agent";
import { visibleWidth } from "@gsd/pi-tui";
import { handleCoreCommand, showHelp } from "../commands/handlers/core.js";
import { getGsdArgumentCompletions, TOP_LEVEL_SUBCOMMANDS } from "../commands/catalog.js";
import { resolveProjectRootDbPath } from "../db-workspace.js";
import { closeDatabase, getDbPath, openDatabase } from "../gsd-db.js";
import { getRuntimeKv, setRuntimeKv } from "../db/runtime-kv.js";
import { defaultRoutingConfig, resolveModelForTier } from "../model-router.js";
import { clearGSDPreferencesCache, loadEffectiveGSDPreferences } from "../preferences.js";
import { formatRoutingInspection, inspectRouting, RoutingInspectionOverlay } from "../routing-inspect.js";
import { getRoutingHistory, initRoutingHistory, recordFeedback, recordOutcome, resetRoutingHistory } from "../routing-history.js";
import { assertFullOuterBorder } from "./tui-border-assertions.js";

function isolate(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), "gsd-routing-inspect-"));
  const home = join(root, "home");
  const project = join(root, "project");
  mkdirSync(home);
  mkdirSync(join(project, ".gsd"), { recursive: true });
  const originalHome = process.env.GSD_HOME;
  const originalCwd = process.cwd();
  process.env.GSD_HOME = home;
  process.chdir(project);
  clearGSDPreferencesCache();
  t.after(() => {
    closeDatabase();
    resetRoutingHistory();
    process.chdir(originalCwd);
    if (originalHome === undefined) delete process.env.GSD_HOME;
    else process.env.GSD_HOME = originalHome;
    clearGSDPreferencesCache();
    rmSync(root, { recursive: true, force: true });
  });
  const globalFile = join(home, "PREFERENCES.md");
  const projectFile = join(project, ".gsd", "PREFERENCES.md");
  const prefs = (file: string, value: string) => {
    writeFileSync(file, `---\n${value}\n---\n\n# Preserve this body\n`);
    clearGSDPreferencesCache();
  };
  return { root, project, globalFile, projectFile, prefs };
}

const registry = [
  { provider: "github-copilot", id: "gpt-4o-mini" },
  { provider: "github-copilot", id: "gpt-4o" },
  { provider: "github-copilot", id: "gpt-5.5" },
  { provider: "openai", id: "gpt-4o-mini" },
];
function context(models = registry, current: { provider: string; id: string } | undefined = registry[2]) {
  return {
    model: current,
    modelRegistry: { getAvailable: () => models },
  } as unknown as Pick<ExtensionCommandContext, "modelRegistry" | "model">;
}
const theme = { bold: (value: string) => `\x1b[1m${value}\x1b[22m`, fg: (_: string, value: string) => `\x1b[36m${value}\x1b[39m` } as unknown as Theme;

test("uses authoritative defaults and provider-qualified live tier candidates", (t) => {
  const { project, globalFile, projectFile } = isolate(t);
  const view = inspectRouting(context(), project);
  const defaults = defaultRoutingConfig();
  for (const flag of view.flags) {
    assert.equal(flag.effective, defaults[flag.key] !== false);
    assert.equal(flag.source, "built-in default");
    assert.equal(flag.configured, undefined);
  }
  assert.equal(view.profile, "balanced");
  assert.equal(view.profileSource, "built-in default");
  assert.equal(view.provider, "github-copilot");
  assert.equal(view.flatRate, true);
  assert.equal(view.eligibleCount, 3);
  const ids = registry.slice(0, 3).map(m => `${m.provider}/${m.id}`);
  for (const row of view.tiers) {
    assert.equal(row.source, "automatic");
    assert.equal(row.resolved, resolveModelForTier(row.tier, ids, defaults, undefined, "github-copilot/gpt-5.5"));
    assert.ok(ids.includes(row.candidate!), "display must preserve the registry-qualified route");
    assert.equal(row.available, true);
  }
  assert.equal(existsSync(globalFile), false);
  assert.equal(existsSync(projectFile), false);
  assert.equal(getDbPath(), null);
});

test("uses project/global field provenance and respects shallow tier map replacement", (t) => {
  const { project, globalFile, projectFile, prefs } = isolate(t);
  prefs(globalFile, "token_profile: quality\ndynamic_routing:\n  enabled: true\n  cross_provider: false\n  tier_models:\n    light: openai/gpt-4o-mini\n    heavy: github-copilot/gpt-5.5");
  prefs(projectFile, "dynamic_routing:\n  enabled: false\n  tier_models:\n    standard: github-copilot/gpt-4o");
  const before = [readFileSync(globalFile), readFileSync(projectFile)];
  const view = inspectRouting(context(), project);
  const enabled = view.flags.find(f => f.key === "enabled");
  assert.deepEqual([enabled?.configured, enabled?.effective, enabled?.source], [false, false, "project"]);
  assert.equal(view.flags.find(f => f.key === "cross_provider")?.source, "global");
  assert.equal(view.profile, "quality");
  assert.equal(view.profileSource, "global");
  assert.equal(view.tiers.find(r => r.tier === "light")?.pin, undefined);
  assert.equal(view.tiers.find(r => r.tier === "heavy")?.source, "automatic");
  assert.equal(view.tiers.find(r => r.tier === "standard")?.pin, "github-copilot/gpt-4o");
  assert.equal(view.tiers.find(r => r.tier === "standard")?.source, "project");
  assert.deepEqual([readFileSync(globalFile), readFileSync(projectFile)], before);
});

test("distinguishes token-profile synthesis and explicit overrides, without changing dispatch policy", (t) => {
  const { project, globalFile, projectFile, prefs } = isolate(t);
  prefs(globalFile, "token_profile: burn-max");
  const profileView = inspectRouting(context(), project);
  const enabled = profileView.flags.find(f => f.key === "enabled");
  assert.deepEqual([enabled?.configured, enabled?.effective, enabled?.source], [undefined, false, "token profile"]);
  assert.equal(loadEffectiveGSDPreferences(project)?.preferences.dynamic_routing?.enabled, false);
  prefs(projectFile, "dynamic_routing:\n  enabled: true\n  capability_routing: false\n  allow_flat_rate_providers: false");
  const explicit = inspectRouting(context(), project);
  assert.equal(explicit.flags.find(f => f.key === "enabled")?.effective, true);
  assert.equal(explicit.flags.find(f => f.key === "capability_routing")?.display, "tier only");
  assert.equal(explicit.flags.find(f => f.key === "allow_flat_rate_providers")?.effective, false);
  assert.match(formatRoutingInspection(explicit), /Burn-max disables downgrade routing at dispatch/);
});

test("no eligible provider or disabled providers do not fabricate an available candidate", (t) => {
  const { project, projectFile, prefs } = isolate(t);
  prefs(projectFile, "disabled_model_providers:\n  - github-copilot\ndynamic_routing:\n  tier_models:\n    light: github-copilot/gpt-4o-mini");
  const view = inspectRouting(context(), project);
  assert.equal(view.eligibleCount, 0);
  assert.equal(view.tiers[0]?.pin, "github-copilot/gpt-4o-mini");
  assert.ok(view.tiers.every(r => r.candidate === undefined && !r.available));
  assert.match(formatRoutingInspection(view), /no eligible models/);
  assert.equal(inspectRouting(context([]), project).eligibleCount, 0);
});

test("ambiguous bare resolver result without a session provider is not assigned to a guessed provider", (t) => {
  const { project } = isolate(t);
  const noSession = { modelRegistry: { getAvailable: () => registry.filter(m => m.id === "gpt-4o-mini") } } as unknown as Pick<ExtensionCommandContext, "modelRegistry" | "model">;
  const row = inspectRouting(noSession, project).tiers[0]!;
  assert.equal(row.resolved, "gpt-4o-mini");
  assert.equal(row.candidate, "gpt-4o-mini");
  assert.equal(row.ambiguous, true);
  assert.equal(row.available, false);
});

test("named unavailable pin is not marked available through another provider or fallback", (t) => {
  const { project, projectFile, prefs } = isolate(t);
  prefs(projectFile, "dynamic_routing:\n  tier_models:\n    light: github-copilot/missing-model");
  const row = inspectRouting(context(), project).tiers[0]!;
  assert.equal(row.pin, "github-copilot/missing-model");
  assert.equal(row.candidate, "github-copilot/missing-model");
  assert.equal(row.available, false);
});

test("malformed routing preferences use validated fields instead of claiming invalid explicit values", (t) => {
  const { project, globalFile, projectFile, prefs } = isolate(t);
  prefs(globalFile, "dynamic_routing:\n  enabled: false");
  prefs(projectFile, "dynamic_routing:\n  enabled: not-a-boolean");
  const view = inspectRouting(context(), project);
  assert.equal(view.flags.find(f => f.key === "enabled")?.source, "global");
  assert.equal(view.flags.find(f => f.key === "enabled")?.effective, false);
  assert.ok(view.diagnosticCount > 0);
});

test("reads only the bound project's durable adaptive history, excludes tag mirrors, and does not change it", (t) => {
  const { root, project } = isolate(t);
  const dbPath = resolveProjectRootDbPath(project);
  assert.equal(openDatabase(dbPath), true);
  initRoutingHistory();
  recordOutcome("execute-task", "standard", true, ["docs", "test"]);
  recordOutcome("execute-task", "standard", false, ["docs"]);
  recordFeedback("execute-task", "M001/S01/T01", "standard", "ok");
  const storedBefore = getRuntimeKv("global", "", "routing_history");
  const memoryBefore = getRoutingHistory();
  const view = inspectRouting(context(), project);
  const standard = memoryBefore!.patterns["execute-task"].standard;
  assert.deepEqual(view.history?.counts.find(r => r.tier === "standard"), { tier: "standard", ...standard });
  assert.equal(view.history?.ratings, 1);
  assert.equal(getRoutingHistory(), memoryBefore);
  assert.deepEqual(getRuntimeKv("global", "", "routing_history"), storedBefore);
  const foreign = join(root, "foreign");
  mkdirSync(join(foreign, ".gsd"), { recursive: true });
  assert.equal(inspectRouting(context(), foreign).history, null);
  assert.equal(getDbPath(), dbPath);
  assert.deepEqual(getRuntimeKv("global", "", "routing_history"), storedBefore);
  // Old/malformed rows do not turn inspection into a mutation or an exception.
  setRuntimeKv("global", "", "routing_history", { version: 1, patterns: { bad: null }, feedback: null });
  assert.equal(inspectRouting(context(), project).history?.ratings, 0);
});

test("overlay is ANSI-width safe, scrollable and closes once at 40/60/80/120 columns", (t) => {
  const { project, projectFile, prefs } = isolate(t);
  prefs(projectFile, "dynamic_routing:\n  tier_models:\n    light: github-copilot/very-long-モデル-identifier-with-more-than-forty-columns");
  const view = inspectRouting(context(), project);
  for (const width of [40, 60, 80, 120]) {
    let renders = 0;
    let closed = 0;
    const overlay = new RoutingInspectionOverlay({ requestRender: () => { renders++; } }, theme, () => { closed++; }, view);
    const first = overlay.render(width);
    assertFullOuterBorder(first, width);
    assert.ok(first.some(l => l.includes("GSD Dynamic Routing")));
    for (let i = 0; i < 10; i++) overlay.handleInput("j");
    const scrolled = overlay.render(width);
    assert.notDeepEqual(first, scrolled);
    assert.ok(scrolled.every(l => visibleWidth(l) === width));
    for (let i = 0; i < 10; i++) overlay.handleInput("k");
    assert.deepEqual(overlay.render(width), first);
    overlay.handleInput("\x1b");
    overlay.handleInput("q");
    assert.equal(closed, 1);
    assert.ok(renders >= 20);
  }
});

test("actual core command routes to modal/fallback, preserves prefs and advertises command", async (t) => {
  const { projectFile, prefs } = isolate(t);
  prefs(projectFile, "dynamic_routing:\n  enabled: false");
  const fileBefore = readFileSync(projectFile);
  const notifications: string[] = [];
  const ctx = { ...context(), ui: { custom: async () => undefined, notify: (message: string) => notifications.push(message) } };
  assert.equal(await handleCoreCommand("routing", ctx as unknown as ExtensionCommandContext, {} as never), true);
  assert.equal(notifications.length, 1);
  assert.match(notifications[0]!, /GSD Dynamic Routing/);
  assert.match(notifications[0]!, /Dynamic routing: false → off/);
  assert.deepEqual(readFileSync(projectFile), fileBefore);
  showHelp(ctx as unknown as ExtensionCommandContext);
  assert.match(notifications.at(-1)!, /\/gsd routing/);
  assert.ok(TOP_LEVEL_SUBCOMMANDS.some(cmd => cmd.cmd === "routing"));
  assert.ok(getGsdArgumentCompletions("rou").some(item => item.value === "routing"));

  // Exercise the real handler's modal factory and close callback, not just
  // the headless fallback. An ordinary Escape must not fire the fallback.
  const modalCtx = {
    ...context(),
    ui: {
      custom: async (factory: (tui: { requestRender(): void }, theme: Theme, kb: unknown, done: (value: boolean) => void) => RoutingInspectionOverlay) => {
        let result: boolean | undefined;
        const overlay = factory({ requestRender() {} }, theme, undefined, value => { result = value; });
        assertFullOuterBorder(overlay.render(40), 40);
        overlay.handleInput("\x1b");
        return result;
      },
      notify: (message: string) => notifications.push(message),
    },
  };
  const count = notifications.length;
  assert.equal(await handleCoreCommand("routing", modalCtx as unknown as ExtensionCommandContext), true);
  assert.equal(notifications.length, count);
  assert.deepEqual(readFileSync(projectFile), fileBefore);
});
