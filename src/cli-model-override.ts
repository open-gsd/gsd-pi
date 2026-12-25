import type { ModelRegistry as ModelRegistryInstance } from '@gsd/pi-coding-agent'

export function findModelOverride<T extends { provider: string; id: string }>(available: T[], modelFlag: string): T | undefined {
  return available.find((m) => m.id === modelFlag) ||
    available.find((m) => `${m.provider}/${m.id}` === modelFlag)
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
