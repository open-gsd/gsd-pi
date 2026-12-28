import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { gsdHome } from "./gsd-home.js";

/** A custom provider owns its name even when it has no available models. */
export function isConfiguredProvider(provider: string): boolean {
  const normalizedProvider = provider.trim().toLowerCase();
  if (!normalizedProvider) return false;
  const candidates = [
    join(gsdHome(), "agent", "models.json"),
    join(homedir(), ".pi", "agent", "models.json"),
  ];
  for (const path of candidates) {
    if (!existsSync(path)) continue;
    try {
      const raw = readFileSync(path, "utf-8");
      const parsed = JSON.parse(raw) as { providers?: Record<string, unknown> };
      if (parsed?.providers && Object.keys(parsed.providers).some(name => name.toLowerCase() === normalizedProvider)) {
        return true;
      }
    } catch {
      // Ignore — malformed models.json must not break bootstrap.
    }
  }
  return false;
}
