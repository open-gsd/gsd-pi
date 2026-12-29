// Project/App: gsd-pi
// File Purpose: Claude through Google Cloud has no built-in models. Only the user's own models.json can give it some.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isConfigValueConfigured } from "@gsd/pi-coding-agent/core/resolve-config-value.js";
import { stripJsonComments } from "@gsd/pi-coding-agent/utils/json.js";
import { stripBom } from "@gsd/pi-coding-agent/utils/text.js";
import { gsdHome } from "./gsd-home.js";

export const ANTHROPIC_VERTEX_ID = "anthropic-vertex";
export const ANTHROPIC_VERTEX_NOTICE =
  "GSD has no built-in Claude models for Google Cloud (Anthropic Vertex), so choose another provider or add a proxy in models.json.";

/** The models.json that a running GSD uses (see src/models-resolver.ts). */
export const runtimeModelsJsonPath = (): string => join(gsdHome(), "agent", "models.json");

/** What the user's models.json gives Anthropic Vertex, read like the model runtime does. Runs no key command. */
export function readVertexProxy(modelsJson?: string): { hasModels: boolean; hasKey: boolean } {
  try {
    const text = modelsJson ?? readFileSync(runtimeModelsJsonPath(), "utf-8");
    const { api, baseUrl, apiKey, models } = JSON.parse(stripJsonComments(stripBom(text))).providers[ANTHROPIC_VERTEX_ID];
    return {
      hasModels: Array.isArray(models) && models.some(m => m?.id && (m.api ?? api) && (m.baseUrl ?? baseUrl)),
      hasKey: typeof apiKey === "string" && apiKey.trim() !== "" && isConfigValueConfigured(apiKey),
    };
  } catch {
    return { hasModels: false, hasKey: false }; // no such file or entry, or text that the runtime cannot read either
  }
}
