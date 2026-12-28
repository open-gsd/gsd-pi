// Project/App: gsd-pi
// File Purpose: Claude through Google Cloud has no built-in models. Only the user's own models.json can give it some.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { stripJsonComments } from "@gsd/pi-coding-agent/utils/json.js";
import { stripBom } from "@gsd/pi-coding-agent/utils/text.js";
import { gsdHome } from "./gsd-home.js";

export const ANTHROPIC_VERTEX_ID = "anthropic-vertex";
export const ANTHROPIC_VERTEX_NOTICE =
  "GSD has no built-in Claude models for Google Cloud (Anthropic Vertex), so choose another provider or add a proxy in models.json.";

/** The models.json that a running GSD uses (see src/models-resolver.ts). */
export function runtimeModelsJsonPath(): string {
  return join(gsdHome(), "agent", "models.json");
}

/** Read models.json text like the model runtime does: comments and trailing commas are allowed. */
export function parseModelsJson(text: string): { providers?: Record<string, { apiKey?: unknown; models?: unknown[] }> } {
  return JSON.parse(stripJsonComments(stripBom(text)));
}

/** Does the user have a model for Anthropic Vertex? Without a running model list, models.json gives the answer. */
export function vertexHasModels(runtime?: { getModels(providerId: string): readonly unknown[] }): boolean {
  if (runtime) return runtime.getModels(ANTHROPIC_VERTEX_ID).length > 0;
  try {
    const { providers } = parseModelsJson(readFileSync(runtimeModelsJsonPath(), "utf-8"));
    return Boolean(providers?.[ANTHROPIC_VERTEX_ID]?.models?.length);
  } catch {
    return false; // no models.json, or one that the runtime cannot read either
  }
}
