/**
 * Dynamic routing start banner. Parallel workers can reach startAutoMode
 * while the session model is still the unknown/unknown placeholder
 * (provider registration in flight); the banner must never present the
 * placeholder as the model to be used. Race background:
 * #3100.
 */

import type { Api, Model } from "@gsd/pi-ai";
import type { StartModel } from "./auto/session.js";

/** Model-like shape carried by the banner sources (snapshot or live model). */
export type BannerModelLike = StartModel & Partial<Pick<Model<Api>, "api">>;

const UNRESOLVED_SUFFIX =
  "session model unresolved (providers may still be registering; " +
  "the first dispatch may pause if registration does not complete)";

/**
 * True when the model is pi-agent-core's startup placeholder
 * (`DEFAULT_MODEL`, packages/pi-agent-core/src/agent.ts). Uses the same
 * provider/api predicate as `repairPlaceholderModel`
 * (agent-session-model.ts); snapshot pairs carry no api field, so id is
 * accepted as the fallback discriminator.
 */
export function isPlaceholderSessionModel(model: BannerModelLike | undefined | null): boolean {
  if (!model) return false;
  return model.provider === "unknown" && (model.api ?? model.id) === "unknown";
}

/**
 * The start-model snapshot wins over the live session model, which can
 * still be the placeholder while providers register. An unresolved model
 * is reported as such, never as `unknown/unknown`.
 */
export function formatDynamicRoutingBanner(opts: {
  effectivelyEnabled: boolean;
  startModel: StartModel | null;
  sessionModel: BannerModelLike | undefined | null;
  heavyTierModel?: string;
}): string {
  const { effectivelyEnabled, startModel, sessionModel, heavyTierModel } = opts;

  const resolved =
    [startModel, sessionModel].find((m) => m && !isPlaceholderSessionModel(m)) ?? null;
  const label = resolved
    ? `${resolved.provider}/${resolved.id}`
    : startModel || sessionModel
    ? "unresolved"
    : "default";

  if (effectivelyEnabled) {
    const ceiling = heavyTierModel || label;
    return `Dynamic routing: enabled — simple tasks may use cheaper models (ceiling: ${ceiling})`;
  }
  if (label === "unresolved") {
    return `Dynamic routing: disabled — ${UNRESOLVED_SUFFIX}`;
  }
  return `Dynamic routing: disabled — all tasks will use ${label}`;
}