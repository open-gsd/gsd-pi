import type { ModelRegistry as ModelRegistryInstance } from '@gsd/pi-coding-agent'
import { bedrockProfile } from '@gsd/agent-core/bedrock-profile.js'

export function findModelOverride<T extends { provider: string; id: string }>(available: T[], modelFlag: string): T | undefined {
  const exact = available.find((m) => m.id === modelFlag) ||
    available.find((m) => `${m.provider}/${m.id}` === modelFlag)
  if (exact) return exact
  const slash = modelFlag.indexOf('/')
  return bedrockProfile(slash < 0 ? undefined : modelFlag.slice(0, slash), modelFlag.slice(slash + 1), available)?.model
}

/**
 * Apply the --model CLI flag override to the active session.
 * Searches available models by exact id or provider/id pattern and warns
 * on stderr when the requested model is not found in the registry.
 *
 * The setModel call is intentionally fire-and-forget: provider readiness
 * checks run later in startup so --model does not block session creation.
 */
export function applyModelOverride(
  session: { setModel(model: { provider: string; id: string }, options?: { persist?: boolean }): unknown | Promise<unknown> },
  modelRegistry: ModelRegistryInstance,
  modelFlag: string | undefined,
): void {
  if (!modelFlag) return
  const match = findModelOverride(modelRegistry.getAvailable(), modelFlag)
  if (match) {
    void session.setModel(match, { persist: false })
  } else {
    process.stderr.write(`[gsd] Warning: Model "${modelFlag}" not found. Using configured default.\n`)
  }
}
