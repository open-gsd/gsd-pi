# Pi overlay triage

Overlay inventory for Pi v1.10.0. The v1.6.1 labels identify the migration that introduced those changes.

| Path | Disposition | Why | Upstream PR? |
| --- | --- | --- | --- |
| `packages/pi-agent-core/src/agent-loop.ts` | keep-overlay | Preserve completed external tool results (#3459) and the consecutive failure limit | no |
| `packages/pi-agent-core/src/agent.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-agent-core/src/types.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-agent-core/test/agent.test.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-agent-core/test/external-result.test.ts` | keep-overlay | Guard against duplicate execution and extra assistant turns (#654, #3459) | no |
| `packages/pi-ai/catalog/providers/kimi-coding.ts` | keep-overlay | Estimate Kimi Coding K3.2 Flash usage at public API rates until upstream includes the estimate | no |
| `packages/pi-ai/catalog/providers/github-copilot.ts` | keep-overlay | Copilot Terra serving limits and reasoning effort correction from #3198 | no |
| `packages/pi-ai/src/api/anthropic-messages.ts` | keep-overlay | GSD compatibility and SSE idle deadline (#2644) | no |
| `packages/pi-ai/src/api/bedrock-converse-stream.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/api/claude-tool-schema.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/api/google-interactions.ts` | keep-overlay | Apply the raw SSE idle deadline to Google Interactions (#2644) | no |
| `packages/pi-ai/src/api/pi-messages.ts` | keep-overlay | Apply the raw SSE idle deadline to Pi Messages (#2644) | no |
| `packages/pi-ai/src/api/google-shared.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/api/mistral-conversations.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/api/azure-openai-responses.ts` | keep-overlay | Apply the decoded event idle deadline to Azure Responses | no |
| `packages/pi-ai/src/api/openai-responses.ts` | keep-overlay | Apply the decoded event idle deadline and restore machine-readable SDK-consumed SSE errors to the event observer | no |
| `packages/pi-ai/src/api/openai-codex-responses.ts` | keep-overlay | Codex stream error formatting for GSD diagnostics | no |
| `packages/pi-ai/src/api/openai-completions.ts` | keep-overlay | Restore the GSD stream idle deadline for OpenAI-compatible responses (#2644) | no |
| `packages/pi-ai/src/auth/oauth/github-copilot.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/env-api-keys.ts` | keep-overlay | export getApiKeyEnvVars for GSD auth selectors | no |
| `packages/pi-ai/src/gsd-compat-types.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/gsd-models-catalog.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/host-compat.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/index.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/models.generated.ts` | keep-overlay | Generated model catalog (`update-model-catalog` / `catalog/generate.ts`) | no |
| `packages/pi-ai/src/providers/amazon-bedrock.models.ts` | keep-overlay | Generated provider catalog shard (`catalog/generate.ts`) | no |
| `packages/pi-ai/src/providers/anthropic.models.ts` | keep-overlay | Generated provider catalog shard (`catalog/generate.ts`) | no |
| `packages/pi-ai/src/providers/ant-ling.models.ts` | keep-overlay | Generated provider catalog shard (`catalog/generate.ts`) | no |
| `packages/pi-ai/src/providers/azure.models.ts` | keep-overlay | Generated provider catalog shard (`catalog/generate.ts`) | no |
| `packages/pi-ai/src/providers/baseten.models.ts` | keep-overlay | Generated provider catalog shard (`catalog/generate.ts`) | no |
| `packages/pi-ai/src/providers/cerebras.models.ts` | keep-overlay | Generated provider catalog shard (`catalog/generate.ts`) | no |
| `packages/pi-ai/src/providers/cloudflare-ai-gateway.models.ts` | keep-overlay | Generated provider catalog shard (`catalog/generate.ts`) | no |
| `packages/pi-ai/src/providers/cloudflare-workers-ai.models.ts` | keep-overlay | Generated provider catalog shard (`catalog/generate.ts`) | no |
| `packages/pi-ai/src/providers/deepseek.models.ts` | keep-overlay | Generated provider catalog shard (`catalog/generate.ts`) | no |
| `packages/pi-ai/src/providers/fireworks.models.ts` | keep-overlay | Generated provider catalog shard (`catalog/generate.ts`) | no |
| `packages/pi-ai/src/providers/github-copilot.models.ts` | keep-overlay | Generated provider catalog shard (`catalog/generate.ts`) | no |
| `packages/pi-ai/src/providers/google-ai-ultra.models.ts` | keep-overlay | Generated provider catalog shard (`catalog/generate.ts`) | no |
| `packages/pi-ai/src/providers/google.models.ts` | keep-overlay | Generated provider catalog shard (`catalog/generate.ts`) | no |
| `packages/pi-ai/src/providers/google-vertex.models.ts` | keep-overlay | Generated provider catalog shard (`catalog/generate.ts`) | no |
| `packages/pi-ai/src/providers/groq.models.ts` | keep-overlay | Generated provider catalog shard (`catalog/generate.ts`) | no |
| `packages/pi-ai/src/providers/huggingface.models.ts` | keep-overlay | Generated provider catalog shard (`catalog/generate.ts`) | no |
| `packages/pi-ai/src/providers/kimi-coding.models.ts` | keep-overlay | Generated provider catalog shard (`catalog/generate.ts`) | no |
| `packages/pi-ai/src/providers/meta.models.ts` | keep-overlay | Generated provider catalog shard (`catalog/generate.ts`) | no |
| `packages/pi-ai/src/providers/minimax-cn.models.ts` | keep-overlay | Generated provider catalog shard (`catalog/generate.ts`) | no |
| `packages/pi-ai/src/providers/minimax.models.ts` | keep-overlay | Generated provider catalog shard (`catalog/generate.ts`) | no |
| `packages/pi-ai/src/providers/mistral.models.ts` | keep-overlay | Generated provider catalog shard (`catalog/generate.ts`) | no |
| `packages/pi-ai/src/providers/moonshotai-cn.models.ts` | keep-overlay | Generated provider catalog shard (`catalog/generate.ts`) | no |
| `packages/pi-ai/src/providers/moonshotai.models.ts` | keep-overlay | Generated provider catalog shard (`catalog/generate.ts`) | no |
| `packages/pi-ai/src/providers/nvidia.models.ts` | keep-overlay | Generated provider catalog shard (`catalog/generate.ts`) | no |
| `packages/pi-ai/src/providers/openai-codex.models.ts` | keep-overlay | Generated provider catalog shard (`catalog/generate.ts`) | no |
| `packages/pi-ai/src/providers/openai.models.ts` | keep-overlay | Generated provider catalog shard (`catalog/generate.ts`) | no |
| `packages/pi-ai/src/providers/opencode-go.models.ts` | keep-overlay | Generated provider catalog shard (`catalog/generate.ts`) | no |
| `packages/pi-ai/src/providers/opencode.models.ts` | keep-overlay | Generated provider catalog shard (`catalog/generate.ts`) | no |
| `packages/pi-ai/src/providers/openrouter.models.ts` | keep-overlay | Generated provider catalog shard (`catalog/generate.ts`) | no |
| `packages/pi-ai/src/providers/qwen-token-plan-cn.models.ts` | keep-overlay | Generated provider catalog shard (`catalog/generate.ts`) | no |
| `packages/pi-ai/src/providers/qwen-token-plan-individual-cn.models.ts` | keep-overlay | Generated provider catalog shard (`catalog/generate.ts`) | no |
| `packages/pi-ai/src/providers/qwen-token-plan-individual.models.ts` | keep-overlay | Generated provider catalog shard (`catalog/generate.ts`) | no |
| `packages/pi-ai/src/providers/qwen-token-plan.models.ts` | keep-overlay | Generated provider catalog shard (`catalog/generate.ts`) | no |
| `packages/pi-ai/src/providers/radius.models.ts` | keep-overlay | Generated provider catalog shard (`catalog/generate.ts`) | no |
| `packages/pi-ai/src/providers/together.models.ts` | keep-overlay | Generated provider catalog shard (`catalog/generate.ts`) | no |
| `packages/pi-ai/src/providers/typesafe.models.ts` | keep-overlay | Generated provider catalog shard (`catalog/generate.ts`) | no |
| `packages/pi-ai/src/providers/vercel-ai-gateway.models.ts` | keep-overlay | Generated provider catalog shard (`catalog/generate.ts`) | no |
| `packages/pi-ai/src/providers/xai.models.ts` | keep-overlay | Generated provider catalog shard (`catalog/generate.ts`) | no |
| `packages/pi-ai/src/providers/xiaomi.models.ts` | keep-overlay | Generated provider catalog shard (`catalog/generate.ts`) | no |
| `packages/pi-ai/src/providers/xiaomi-token-plan-ams.models.ts` | keep-overlay | Generated provider catalog shard (`catalog/generate.ts`) | no |
| `packages/pi-ai/src/providers/xiaomi-token-plan-cn.models.ts` | keep-overlay | Generated provider catalog shard (`catalog/generate.ts`) | no |
| `packages/pi-ai/src/providers/xiaomi-token-plan-sgp.models.ts` | keep-overlay | Generated provider catalog shard (`catalog/generate.ts`) | no |
| `packages/pi-ai/src/providers/zai-coding-cn.models.ts` | keep-overlay | Generated provider catalog shard (`catalog/generate.ts`) | no |
| `packages/pi-ai/src/providers/zai.models.ts` | keep-overlay | Generated provider catalog shard (`catalog/generate.ts`) | no |
| `packages/pi-ai/src/models/fake-model.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/oauth-gsd-compat.ts` | keep-overlay | Descriptor-only OAuth catalog for onboarding/login availability (xAI + peers); login via ModelRuntime | no |
| `packages/pi-ai/src/oauth.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/providers/api-family.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/providers/data/**` | keep-overlay | GSD host overlay for v1.6.1 pin | no |
| `packages/pi-ai/src/providers/data/.manifest.json` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/providers/data/amazon-bedrock.json` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/providers/data/ant-ling.json` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/providers/data/anthropic.json` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/providers/data/azure.json` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/providers/data/baseten.json` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/providers/data/cerebras.json` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/providers/data/cloudflare-ai-gateway.json` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/providers/data/cloudflare-workers-ai.json` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/providers/data/deepseek.json` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/providers/data/fireworks.json` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/providers/data/github-copilot.json` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/providers/data/google-ai-ultra.json` | keep-overlay | Model data from the matching published Pi AI package | no |
| `packages/pi-ai/src/providers/data/google-vertex.json` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/providers/data/google.json` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/providers/data/groq.json` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/providers/data/huggingface.json` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/providers/data/kimi-coding.json` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/providers/data/meta.json` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/providers/data/minimax-cn.json` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/providers/data/minimax.json` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/providers/data/mistral.json` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/providers/data/moonshotai-cn.json` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/providers/data/moonshotai.json` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/providers/data/nvidia.json` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/providers/data/openai-codex.json` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/providers/data/openai.json` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/providers/data/opencode-go.json` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/providers/data/opencode.json` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/providers/data/openrouter.json` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/providers/data/qwen-token-plan-cn.json` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/providers/data/qwen-token-plan-individual-cn.json` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/providers/data/qwen-token-plan-individual.json` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/providers/data/qwen-token-plan.json` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/providers/data/radius.json` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/providers/data/together.json` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/providers/data/typesafe.json` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/providers/data/vercel-ai-gateway.json` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/providers/data/xai.json` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/providers/data/xiaomi-token-plan-ams.json` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/providers/data/xiaomi-token-plan-cn.json` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/providers/data/xiaomi-token-plan-sgp.json` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/providers/data/xiaomi.json` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/providers/data/zai-coding-cn.json` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/providers/data/zai.json` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/providers/fake.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/providers/faux.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/providers/gsd-fake.ts` | keep-overlay | E2E fake provider factory for GSD_FAKE_LLM_TRANSCRIPT | no |
| `packages/pi-ai/src/providers/provider-capabilities.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/providers/transform-messages.ts` | keep-overlay | GSD message conversion used by provider adapters | no |
| `packages/pi-ai/src/tool-result-content.ts` | keep-overlay | Tool content compatibility | no |
| `packages/pi-ai/src/types.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/utils/agent-shim.ts` | keep-overlay | Agent loop compatibility | no |
| `packages/pi-ai/src/utils/estimate.ts` | keep-overlay | Use live context to limit the next response after a multi-call turn (#3459) | no |
| `packages/pi-ai/src/utils/raw-sse-idle.ts` | keep-overlay | Bound pending body reads without timing consumer work (#2644) | no |
| `packages/pi-ai/src/utils/mcp-tool-name.ts` | keep-overlay | MCP tool naming | no |
| `packages/pi-ai/src/utils/moonshot-tool-schema.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/utils/normalize-tool-arguments.ts` | keep-overlay | Tool argument normalization | no |
| `packages/pi-ai/src/utils/normalize-tool-result-content.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/utils/overflow.ts` | keep-overlay | Check silent overflow against live context across tool rounds (#2358, #3459) | no |
| `packages/pi-ai/src/utils/repair-tool-json.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/utils/responses-idle.ts` | keep-overlay | Bound SDK event waits and preserve terminal response checks | no |
| `packages/pi-ai/src/utils/string-enum.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/utils/tool-search-shim.ts` | keep-overlay | Tool search compatibility | no |
| `packages/pi-ai/src/utils/tool-shims.ts` | keep-overlay | GSD tool adapters | no |
| `packages/pi-ai/src/utils/version.ts` | keep-overlay | User-agent reports the v1.6.1 engine pin, not the GSD package version | no |
| `packages/pi-ai/src/utils/tests/normalize-tool-arguments.test.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/utils/validation.ts` | keep-overlay | Call normalizeToolArguments before schema validation | no |
| `packages/pi-ai/test/anthropic-sse-idle.test.ts` | keep-overlay | Verify Anthropic SSE idle timeout, pings and cancellation (#2644) | no |
| `packages/pi-ai/test/cache-retention.test.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/test/openai-responses-idle.test.ts` | keep-overlay | Exercise both Responses adapters with stalled SDK streams | no |
| `packages/pi-ai/test/identity.test.ts` | keep-overlay | Locks the user-agent to the v1.6.1 engine pin | no |
| `packages/pi-ai/test/raw-sse-idle.test.ts` | keep-overlay | Exercise idle and cancellation behavior on both raw SSE adapters (#2644) | no |
| `packages/pi-ai/test/google-shared-convert-tools.test.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/test/openai-codex-sse-idle.test.ts` | keep-overlay | Verify Codex SSE idle deadlines and caller cancellation in openai-codex-responses.ts (#2644) | no |
| `packages/pi-ai/test/openai-completions-empty-tools.test.ts` | keep-overlay | Skip Cloudflare gateway cases whose model is absent from the generated shard | no |
| `packages/pi-ai/test/openai-completions-idle-deadline.test.ts` | keep-overlay | Exercise idle deadlines and cancellation with an offline response body (#2644) | no |
| `packages/pi-ai/test/openai-completions-tool-choice.test.ts` | keep-overlay | Track catalog-driven Z.AI model IDs in offline tool_choice tests | no |
| `packages/pi-ai/test/openai-responses-compat.test.ts` | keep-overlay | Track catalog-driven OpenAI Responses model IDs in offline compat tests | no |
| `packages/pi-ai/test/providers.test.ts` | keep-overlay | Bedrock image limit check covers every vision model, not one model ID | no |
| `packages/pi-ai/test/zai-coding-plan-models.test.ts` | keep-overlay | Lock Z.AI coding-plan catalog cost assertions to refreshed models.dev IDs | no |
| `packages/pi-coding-agent/install-lock/package-lock.json` | keep-overlay | Security update: `ws` 8.23.4 instead of 8.21.0. Remove only when the upstream lock resolves `ws` 8.23.4 or a later patched version (Pi v1.11.0 locks 8.23.1). Otherwise regenerate the overlay against the new pin | no |
| `packages/pi-coding-agent/src/config.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/src/core/artifact-manager.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/src/core/auth-storage.ts` | keep-overlay | Allow separate credential storage backend without changing generic auth behavior | pending RFC |
| `packages/pi-coding-agent/src/core/blob-store.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/src/core/bug-report.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/src/core/capability-patches.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/src/core/client-identity.ts` | keep-overlay | Omit the upstream-only Google OAuth client | no |
| `packages/pi-coding-agent/src/core/constants.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/src/core/db-snapshot.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/src/core/discovery-cache.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/src/core/extension-discovery.ts` | keep-overlay | GSD getAliases host export for extension loader | no |
| `packages/pi-coding-agent/src/core/extension-session-types.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/src/core/extensions/before-agent-start-context.ts` | keep-overlay | Preserve extension context at turn start | no |
| `packages/pi-coding-agent/src/core/extensions/extension-upstream-types.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/src/core/extensions/index.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/src/core/extensions/loader.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/src/core/extensions/runner.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/src/core/extensions/types.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/src/core/extensions/virtual-modules.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/src/core/fallback-resolver.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/src/core/gsd-extension-types.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/src/core/gsd-seam-types.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/src/core/index.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/src/core/lifecycle-hooks.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/src/core/local-model-check.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/src/core/messages.ts` | keep-overlay | GSD handoff-briefing compaction summary wrap | no |
| `packages/pi-coding-agent/src/core/model-discovery.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/src/core/model-registry.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/src/core/model-resolver.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/src/core/model-runtime.ts` | keep-overlay | Register only providers available to GSD | no |
| `packages/pi-coding-agent/src/core/models-json-writer.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/src/core/package-commands.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/src/core/package-manager.ts` | keep-overlay | Check package refs before Git installs and updates. | no |
| `packages/pi-coding-agent/src/core/provider-display-names.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/src/core/provider-readiness.ts` | keep-overlay | GSD external-CLI settleReadiness / isReady policy | no |
| `packages/pi-coding-agent/src/core/resolve-config-value.ts` | keep-overlay | Use the documented list for single-line command values. Pi tests using echo, sh -c and pipes stay unchanged. | no |
| `packages/pi-coding-agent/src/core/resource-loader.ts` | keep-overlay | Restore extensionPathsTransform for installed extensions | no |
| `packages/pi-coding-agent/src/core/session-manager.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/src/core/settings-diagnostics.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/src/core/settings-manager.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/src/core/settings-schema.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/src/core/skill-directories.ts` | keep-overlay | Preserve GSD skill locations | no |
| `packages/pi-coding-agent/src/core/skills.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/src/core/slash-commands.ts` | keep-overlay | browser-safe builtin command list (no config/fs import) | no |
| `packages/pi-coding-agent/src/core/tools/bash-interceptor.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/src/core/tools/bash.ts` | keep-overlay | GSD timeout_ms schema and session env guards | no |
| `packages/pi-coding-agent/src/core/tools/edit.ts` | keep-overlay | Accept `oldEntries`, `edit` and a leaked parameter tag for `edits` | no |
| `packages/pi-coding-agent/src/core/tools/index.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/src/core/tools/read.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/src/core/tools/render-utils.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/src/core/tools/renderers/bash.ts` | keep-overlay | GSD shell tool renderer and key hints | no |
| `packages/pi-coding-agent/src/core/tools/renderers/edit.ts` | keep-overlay | GSD edit renderer and diff view | no |
| `packages/pi-coding-agent/src/core/tools/tool-compatibility-registry.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/src/experimental/source-resolver.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/src/extensions/codemode/**` | keep-overlay | GSD host overlay for v1.6.1 pin | no |
| `packages/pi-coding-agent/src/extensions/codemode/renderer.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/src/extensions/llama/ui.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/src/extensions/mcp/**` | keep-overlay | GSD host overlay for v1.6.1 pin | no |
| `packages/pi-coding-agent/src/extensions/mcp/tools.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/src/extensions/mcp/ui.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/src/host-compat.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/src/index.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/src/theme/**` | keep-overlay | GSD host overlay for v1.6.1 pin | no |
| `packages/pi-coding-agent/src/theme/system-theme.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/src/theme/theme-tokens.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/src/theme/theme.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/src/types/highlight-js.d.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/src/types/host-shims.d.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/src/utils/path-display.ts` | keep-overlay | GSD path formatting | no |
| `packages/pi-coding-agent/src/utils/shell.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/src/utils/terminate-process-tree.test.ts` | keep-overlay | Windows process-tree termination (#3121) | no |
| `packages/pi-coding-agent/src/utils/terminate-process-tree.ts` | keep-overlay | Windows process-tree termination (#3121) | no |
| `packages/pi-coding-agent/src/utils/shorten-path.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/test/bash-close-hang-windows.test.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/test/bash-executor-truncation.test.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/test/config-schemas.test.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/test/export-html-cost.test.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/test/export-html-skill-block.test.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/test/export-html-system-messages.test.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/test/export-html-xss.test.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/test/max-thinking.test.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/test/output-file-failures.test.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/test/scrollbar-theme.test.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/test/settings-manager.test.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/test/theme-export.test.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/test/theme-picker.test.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/test/theme-style.test.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-coding-agent/test/tools.test.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-tui/src/autocomplete.ts` | keep-overlay | GSD setRespectGitignore host compat on CombinedAutocompleteProvider | no |
| `packages/pi-tui/src/components/image.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-tui/src/components/input.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-tui/src/components/markdown.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-tui/src/components/stack.ts` | keep-overlay | Clear stack entries when detachChildren runs | no |
| `packages/pi-tui/src/editor-keybindings.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-tui/src/gsd-layout.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-tui/src/index.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-tui/src/style.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-tui/src/terminal.ts` | keep-overlay | GSD isTTY / non-TTY terminal guards | no |
| `packages/pi-tui/src/tui-main-screen-alignment.ts` | keep-overlay | GSD shrink/seam alignment helpers for differential render | no |
| `packages/pi-tui/src/tui-main-screen.ts` | keep-overlay | GSD differential main-screen render port | no |
| `packages/pi-tui/src/tui.ts` | keep-overlay | v1.6.1 pin port or GSD-only | no |
| `packages/pi-ai/src/auth/oauth/load.ts` | keep-overlay | Typed lazy plan-auth flow loading | pending RFC |
| `packages/pi-ai/src/auth/oauth/openai-chatgpt.ts` | keep-overlay | Verify user-owned OAuth registration and returning identity; explicit plan consent | pending RFC |
| `packages/pi-ai/src/auth/types.ts` | keep-overlay | Typed verified account registration and plan consent lifecycle | pending RFC |
| `packages/pi-ai/src/providers/openai.ts` | keep-overlay | Dedicated explicit returning-account flow | pending RFC |
| `packages/pi-ai/test/openai-chatgpt-oauth.test.ts` | keep-overlay | Synthetic signed OIDC, registration and consent regression coverage | pending RFC |
| `packages/pi-coding-agent/src/core/siwc-accounts.ts` | keep-overlay | Gated explicit account-bound lifecycle, catalog and responses adapter | pending RFC |
| `packages/pi-coding-agent/src/core/siwc-browser.ts` | keep-overlay | Protected explicit local browser handoff | pending RFC |
| `packages/pi-coding-agent/src/core/siwc-storage.ts` | keep-overlay | Separate atomic account credential storage | pending RFC |
| `packages/pi-coding-agent/test/siwc-accounts.test.ts` | keep-overlay | Synthetic explicit account, consent, session and fail-closed preview tests | pending RFC |
