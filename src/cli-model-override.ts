import type { ModelRegistry as ModelRegistryInstance } from '@gsd/pi-coding-agent'
import { namesProvider, otherRoutesHint, sameProvider } from '@gsd/agent-core/named-provider.js'
import { bedrockProfile } from '@gsd/agent-core/bedrock-profile.js'

export function findModelOverride<T extends { provider: string; id: string }>(
  available: T[],
  modelFlag: string,
  isCustomProvider?: (provider: string) => boolean,
): T | undefined {
  const slash = modelFlag.indexOf('/')
  const provider = slash < 0 ? undefined : modelFlag.slice(0, slash).toLowerCase()
  const id = modelFlag.slice(slash + 1)
  if (provider && (namesProvider(provider, available) || isCustomProvider?.(provider))) {
    const models = available.filter(m => sameProvider(m.provider, provider))
    return models.find(m => m.id === id) ?? models.find(m => m.id === modelFlag)
      ?? bedrockProfile(provider, id, models)?.model
  }
  return available.find(m => m.id === modelFlag) ?? bedrockProfile(provider, id, available)?.model
}

/** The available model that --model names, or undefined. */
export function findRequestedModel(modelRegistry: ModelRegistryInstance, modelFlag: string) {
  return findModelOverride(modelRegistry.getAvailable(), modelFlag, provider =>
    modelRegistry.getModelRuntime().getProviders().some(entry => sameProvider(entry.id, provider)),
  )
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
  const match = findRequestedModel(modelRegistry, modelFlag)
  if (match) {
    void session.setModel(match, { persist: false })
  } else {
    process.stderr.write(`[gsd] Warning: Model "${modelFlag}" not found. Using configured default.${otherRoutesHint(modelFlag, modelRegistry.getAvailable())}\n`)
  }
}
