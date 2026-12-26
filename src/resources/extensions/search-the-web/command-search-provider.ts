/**
 * /search-provider slash command.
 *
 * Lets users switch between available search backends.
 * Supports direct arg (`/search-provider tavily`) or interactive select UI.
 * Tab completion provides the valid options with key status.
 *
 * All provider logic lives in provider.ts (S01) — this is pure UI wiring.
 */

import { BRAVE_TOOL_NAMES, preferBraveSearch, supportsNativeWebSearch } from './native-search.js'
import type { ExtensionAPI } from '@gsd/pi-coding-agent'
import type { AutocompleteItem } from '@gsd/pi-tui'
import {
  getTavilyApiKey,
  getBraveApiKey,
  getOllamaApiKey,
  getFirecrawlApiKey,
  getSpecStreamApiKey,
  SEARCH_PREFERENCES,
  type SearchProvider,
  getSearchProviderPreference,
  setSearchProviderPreference,
  resolveSearchProvider,
  type SearchProviderPreference,
} from './provider.js'

function keyStatus(provider: SearchProvider): string {
  if (provider === 'specstream') return getSpecStreamApiKey() ? '✓' : '✗'
  if (provider === 'tavily') return getTavilyApiKey() ? '✓' : '✗'
  if (provider === 'ollama') return getOllamaApiKey() ? '✓' : '✗'
  if (provider === 'firecrawl') return getFirecrawlApiKey() ? '✓' : '✗'
  return getBraveApiKey() ? '✓' : '✗'
}

export function registerSearchProviderCommand(pi: ExtensionAPI, registerTools?: () => Promise<void>): void {
  pi.registerCommand('search-provider', {
    description: 'Switch search provider (tavily, brave, ollama, firecrawl, specstream, auto)',

    getArgumentCompletions(prefix: string): AutocompleteItem[] | null {
      const trimmed = prefix.trim().toLowerCase()
      return SEARCH_PREFERENCES
        .filter((p) => p.startsWith(trimmed))
        .map((p) => {
          let description: string
          if (p === 'auto') {
            description = `Auto-select (tavily: ${keyStatus('tavily')}, brave: ${keyStatus('brave')}, ollama: ${keyStatus('ollama')}, firecrawl: ${keyStatus('firecrawl')})`
          } else {
            description = `key: ${keyStatus(p)}`
          }
          return { value: p, label: p, description }
        })
    },

    async handler(args, ctx) {
      const trimmed = args.trim().toLowerCase()

      let chosen: SearchProviderPreference

      if (trimmed && (SEARCH_PREFERENCES as string[]).includes(trimmed)) {
        // Direct arg — apply immediately, no select UI
        chosen = trimmed as SearchProviderPreference
      } else {
        // No arg or invalid arg — show interactive select
        const current = getSearchProviderPreference()
        const options = SEARCH_PREFERENCES.map(p => p === 'auto' ? p : `${p} (key: ${keyStatus(p)})`)
        const result = await ctx.ui.select(
          `Search provider (current: ${current})`,
          options,
        )

        if (result === undefined) {
          // User cancelled — bail silently
          return
        }

        const selected = options.indexOf(Array.isArray(result) ? result[0] : result)
        if (selected < 0) return
        chosen = SEARCH_PREFERENCES[selected]
      }

      setSearchProviderPreference(chosen)
      const effective = resolveSearchProvider()
      const nativeActive = supportsNativeWebSearch(ctx.model) && !preferBraveSearch()
      if (effective === 'specstream' && registerTools && !nativeActive) {
        await registerTools()
        const active = pi.getActiveTools()
        pi.setActiveTools([...new Set([...active, ...BRAVE_TOOL_NAMES])])
      }
      const nativeNote = nativeActive ? '\nNote: Native Anthropic web search is also active (automatic, no API key needed).' : ''
      const unavailable = chosen === 'specstream' ? 'none (set SPECSTREAM_API_KEY)' : 'none (no API keys)'
      ctx.ui.notify(
        `Search provider set to ${chosen}. Effective provider: ${effective ?? unavailable}${nativeNote}`,
        'info',
      )
    },
  })
}
