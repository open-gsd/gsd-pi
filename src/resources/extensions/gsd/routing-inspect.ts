/** Read-only routing inspection. Preference loaders, the registry and router
 * remain authoritative; these are profile-tier candidates, not dispatch promises. */
import type { ExtensionCommandContext, Theme } from "@gsd/pi-coding-agent";
import { Key, matchesKey } from "@gsd/pi-tui";
import { buildFlatRateContext, isFlatRateProvider } from "./auto-model-selection.js";
import type { ComplexityTier } from "./complexity-classifier.js";
import { defaultRoutingConfig, resolveModelForTier, type DynamicRoutingConfig } from "./model-router.js";
import {
  getGlobalGSDPreferencesPath, getProjectGSDPreferencesPath,
  loadEffectiveGSDPreferences, loadGlobalGSDPreferences, loadProjectGSDPreferences,
  modelIdsForProfileResolution,
} from "./preferences.js";
import { DEFAULT_TOKEN_PROFILE } from "./preferences-models.js";
import { readRoutingHistorySnapshot, type RoutingHistoryData } from "./routing-history.js";
import { isWorkflowDbBoundToBasePath } from "./state/derive/db-open.js";
import { renderDialogFrame, renderKeyHints, wrapVisibleText } from "./tui/render-kit.js";

const TIERS = ["light", "standard", "heavy"] as const;
const FLAGS = [
  ["enabled", "Dynamic routing", "on", "off"],
  ["capability_routing", "Candidate scoring", "best fit", "tier only"],
  ["cross_provider", "Provider policy", "configured providers", "same provider"],
  ["escalate_on_failure", "Retry escalation", "on", "off"],
  ["budget_pressure", "Budget pressure", "on", "off"],
  ["hooks", "Hook routing", "on", "off"],
  ["allow_flat_rate_providers", "Flat-rate routing", "allowed", "disabled"],
] as const;

type Source = "project" | "global" | "token profile" | "built-in default";
type RoutingFlag = (typeof FLAGS)[number][0];
interface RoutingFlagRow {
  key: RoutingFlag;
  label: string;
  configured?: boolean;
  effective: boolean;
  source: Source;
  display: string;
}
interface RoutingTierRow {
  tier: ComplexityTier;
  pin?: string;
  source: "project" | "global" | "automatic";
  /** Exact production resolver result, which can normalize a model to a bare ID. */
  resolved?: string;
  candidate?: string;
  available: boolean;
  ambiguous: boolean;
}
interface RoutingInspection {
  globalPath: string;
  projectPath: string;
  diagnosticCount: number;
  profile: string;
  profileSource: Source;
  provider?: string;
  flatRate: boolean;
  flags: RoutingFlagRow[];
  tiers: RoutingTierRow[];
  eligibleCount: number;
  history: ReturnType<typeof summarizeRoutingHistory> | null;
}

/** Base patterns avoid double-counting tag-specific mirrors. The history is a
 * rolling, feedback-weighted learning sample, not the lifetime billing ledger. */
function summarizeRoutingHistory(history: RoutingHistoryData) {
  const counts = TIERS.map((tier) => {
    let success = 0;
    let fail = 0;
    for (const [pattern, outcomes] of Object.entries(history.patterns)) {
      if (pattern.includes(":")) continue;
      const row = outcomes?.[tier];
      if (typeof row?.success === "number" && Number.isFinite(row.success) && row.success >= 0) success += row.success;
      if (typeof row?.fail === "number" && Number.isFinite(row.fail) && row.fail >= 0) fail += row.fail;
    }
    return { tier, success, fail };
  });
  return { counts, ratings: Array.isArray(history.feedback) ? history.feedback.length : 0 };
}

export function inspectRouting(ctx: Pick<ExtensionCommandContext, "modelRegistry" | "model">, basePath: string): RoutingInspection {
  const global = loadGlobalGSDPreferences();
  const project = loadProjectGSDPreferences(basePath);
  const globalPrefs = global?.ignored ? undefined : global?.preferences;
  const projectPrefs = project?.ignored ? undefined : project?.preferences;
  // Same merged preference contract as resolveDynamicRoutingConfig(); unlike
  // the top-level prefs inspector, routing provenance is per field.
  const effective = loadEffectiveGSDPreferences(basePath)?.preferences;
  const defaults = defaultRoutingConfig();
  const config: DynamicRoutingConfig = { ...defaults, ...effective?.dynamic_routing };
  const flags: RoutingFlagRow[] = FLAGS.map(([key, label, on, off]) => {
    const projectValue = projectPrefs?.dynamic_routing?.[key];
    const globalValue = globalPrefs?.dynamic_routing?.[key];
    const configured = projectValue ?? globalValue;
    const source: Source = projectValue !== undefined ? "project" : globalValue !== undefined ? "global"
      : effective?.dynamic_routing?.[key] !== undefined ? "token profile" : "built-in default";
    // The flat-rate opt-out follows the production `=== false` gate even
    // though its default is intentionally omitted from defaultRoutingConfig.
    const onByConfig = config[key] !== false;
    return { key, label, configured, effective: onByConfig, source, display: onByConfig ? on : off };
  });
  const provider = ctx.model?.provider;
  const preferred = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined;
  const candidates = modelIdsForProfileResolution(ctx.modelRegistry, provider, effective?.disabled_model_providers) ?? [];
  // The actual shallow merge replaces the complete tier_models map when a
  // project map exists. Never imply that a hidden global pin is inherited.
  const pinScope = projectPrefs?.dynamic_routing?.tier_models !== undefined ? "project" : "global";
  const tiers: RoutingTierRow[] = TIERS.map((tier) => {
    const pin = config.tier_models?.[tier];
    // No registry means no live tier prediction. Do not trigger the router's
    // bootstrap canonical fallback/telemetry simply by inspecting settings.
    const resolved = candidates.length > 0 ? resolveModelForTier(tier, candidates, config, undefined, preferred) : undefined;
    // The production profile resolver intentionally normalizes known models to
    // bare IDs. Restore the provider-qualified identity only when the live
    // scoped registry supplies one unambiguous match; never guess a provider.
    const matches = resolved === undefined ? [] : candidates.filter(id => id === resolved
      || (!resolved.includes("/") && id.split("/").at(-1) === resolved));
    const uniqueMatches = [...new Set(matches)];
    const candidate = uniqueMatches.length === 1 ? uniqueMatches[0] : resolved;
    return { tier, pin, source: pin ? pinScope : "automatic", resolved, candidate,
      available: uniqueMatches.length === 1, ambiguous: uniqueMatches.length > 1 };
  });
  // Never open, initialize or switch a database for an inspection. Read only
  // the durable history row from the currently bound project database.
  const history = isWorkflowDbBoundToBasePath(basePath) ? readRoutingHistorySnapshot() : null;
  return {
    globalPath: global?.path ?? getGlobalGSDPreferencesPath(),
    projectPath: project?.path ?? getProjectGSDPreferencesPath(basePath),
    diagnosticCount: (global?.diagnostics?.length ?? 0) + (project?.diagnostics?.length ?? 0),
    profile: effective?.token_profile ?? DEFAULT_TOKEN_PROFILE,
    profileSource: projectPrefs?.token_profile !== undefined ? "project" : globalPrefs?.token_profile !== undefined ? "global" : "built-in default",
    provider, flatRate: provider !== undefined && isFlatRateProvider(provider, buildFlatRateContext(provider, ctx, effective)),
    flags, tiers, eligibleCount: candidates.length,
    history: history ? summarizeRoutingHistory(history) : null,
  };
}

/** Prevent untrusted preference strings from injecting terminal control codes. */
function safeValue(value: string): string {
  return value.replace(/[\x00-\x1f\x7f-\x9f]/g, " ");
}

function inspectionLines(view: RoutingInspection): string[] {
  const lines = [
    `Effective project + global preferences (read-only)`,
    `Profile: ${view.profile} · ${view.profileSource}`,
    `Session provider: ${view.provider ? safeValue(view.provider) : "none"}${view.flatRate ? " · flat-rate" : ""}`,
    ...(view.profile === "burn-max" ? ["Burn-max disables downgrade routing at dispatch."] : []),
    "", "PROFILE-TIER CANDIDATES", `Live eligible registry: ${view.eligibleCount} model(s)`,
  ];
  for (const row of view.tiers) {
    lines.push(`${row.tier.toUpperCase()} · ${row.source}`);
    lines.push(`  Configured: ${row.pin ? safeValue(row.pin) : "Automatic"}`);
    lines.push(`  Candidate: ${row.candidate ? `${safeValue(row.candidate)}${row.ambiguous ? " (provider ambiguous)" : row.available ? "" : " (not in eligible registry)"}` : "unavailable (no eligible models)"}`);
  }
  lines.push("Candidates are profile resolutions, not final dispatch predictions; phase pins, model policy, hooks and task complexity may change dispatch.");
  lines.push("", "BEHAVIOR (configured → effective)");
  for (const row of view.flags) {
    lines.push(`${row.label}: ${row.configured === undefined ? "unset" : String(row.configured)} → ${row.display} · ${row.source}`);
  }
  lines.push("", "ADAPTIVE HISTORY (rolling weighted samples)");
  if (view.history) {
    for (const row of view.history.counts) lines.push(`${row.tier}: ${row.success} success / ${row.fail} fail`);
    lines.push(`${view.history.ratings} manual ratings`);
  } else {
    lines.push("No durable history available for this open project.");
  }
  lines.push("Rate completed units with /gsd rate over|ok|under.");
  lines.push("", "PREFERENCE SOURCES", `Project: ${safeValue(view.projectPath)}`, `Global: ${safeValue(view.globalPath)}`);
  if (view.diagnosticCount > 0) lines.push(`${view.diagnosticCount} preference diagnostic(s); see /gsd prefs inspect.`);
  lines.push("Editing remains in /gsd prefs.");
  return lines;
}

export function formatRoutingInspection(view: RoutingInspection): string {
  return ["GSD Dynamic Routing", ...inspectionLines(view)].join("\n");
}

export class RoutingInspectionOverlay {
  private offset = 0;
  private closed = false;
  private readonly tui: { requestRender(): void };
  private readonly theme: Theme;
  private readonly onClose: () => void;
  private readonly view: RoutingInspection;
  constructor(tui: { requestRender(): void }, theme: Theme, onClose: () => void, view: RoutingInspection) {
    this.tui = tui;
    this.theme = theme;
    this.onClose = onClose;
    this.view = view;
  }
  invalidate(): void {}
  dispose(): void { this.closed = true; }
  handleInput(data: string): void {
    if (this.closed) return;
    if (matchesKey(data, Key.escape) || data === "q") {
      this.dispose();
      this.onClose();
      return;
    }
    const step = matchesKey(data, Key.down) || data === "j" ? 1
      : matchesKey(data, Key.up) || data === "k" ? -1
      : matchesKey(data, Key.pageDown) ? 10 : matchesKey(data, Key.pageUp) ? -10 : 0;
    if (step) {
      this.offset = Math.max(0, this.offset + step);
      this.tui.requestRender();
    }
  }
  render(width: number): string[] {
    const contentWidth = Math.max(1, width - 4);
    const body = inspectionLines(this.view).flatMap(line => wrapVisibleText(line, contentWidth));
    const rows = Math.max(1, Math.min(body.length, (process.stdout.rows || 32) - 12));
    this.offset = Math.min(this.offset, Math.max(0, body.length - rows));
    return renderDialogFrame(this.theme, "GSD Dynamic Routing", body.slice(this.offset, this.offset + rows), width, {
      footer: renderKeyHints(this.theme, ["esc/q close", "↑↓/jk scroll"], contentWidth),
      scroll: { offset: this.offset, visibleRows: rows, totalRows: body.length },
    });
  }
}

export async function handleRoutingInspection(ctx: ExtensionCommandContext, basePath: string): Promise<void> {
  const view = inspectRouting(ctx, basePath);
  const result = await ctx.ui.custom<boolean>(
    (tui, theme, _kb, done) => new RoutingInspectionOverlay(tui, theme, () => done(true), view),
    { overlay: true, overlayOptions: { width: "85%", maxHeight: "85%", anchor: "center" } },
  );
  if (result === undefined) ctx.ui.notify(formatRoutingInspection(view), "info");
}
