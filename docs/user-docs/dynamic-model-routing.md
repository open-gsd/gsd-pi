# Dynamic Model Routing

Dynamic model routing automatically selects cheaper models for simple work and reserves expensive models for complex tasks. This reduces token consumption by 20-50% on capped plans without sacrificing quality where it matters.

The router uses **capability-aware scoring** to select the *best fit* model for each task, not just the cheapest one in the tier.

## How It Works

Each unit dispatched by auto-mode passes through a two-stage pipeline:

**Stage 1: Complexity classification** — classifies the work into a tier (light/standard/heavy).

**Stage 2: Capability scoring** — within the eligible tier, ranks available models by how well their capabilities match the task's requirements.

The key rule: **downgrade-only semantics**. The user's configured model is always the ceiling — routing never upgrades beyond what you've configured.

| Tier | Typical Work | Default Model Level |
|------|-------------|-------------------|
| **Light** | Slice completion, UAT, hooks | Cheapest capable light-tier model |
| **Standard** | Research, planning, execution, milestone completion | Balanced standard-tier model |
| **Heavy** | Replanning, roadmap reassessment, complex execution | Highest capability tier model |

## Enabling

Dynamic routing is off by default. Enable it in preferences:

```yaml
---
version: 1
dynamic_routing:
  enabled: true
---
```

## Configuration

```yaml
dynamic_routing:
  enabled: true
  tier_models:                    # explicit model per tier (optional)
    light: claude-haiku-5-5
    standard: claude-sonnet-4-6
    heavy: claude-opus-4-6
  escalate_on_failure: true       # bump tier on task failure (default: true)
  budget_pressure: true           # auto-downgrade when approaching budget ceiling (default: true)
  cross_provider: true            # consider models from other providers (default: true)
  hooks: true                     # apply routing to post-unit hooks (default: true)
  capability_routing: true        # enable capability scoring within tier (default: true)
  allow_flat_rate_providers: false # optional: opt out for flat-rate providers
```

### `allow_flat_rate_providers`

By default, an explicit `dynamic_routing.enabled: true` configuration is honored even when the active provider is flat-rate (`claude-code`, GitHub Copilot, user-declared subscription proxies, or `externalCli` providers).

Set `allow_flat_rate_providers: false` only when you want to keep one-model dispatch on a flat-rate subscription because per-request cost is identical:

```yaml
dynamic_routing:
  enabled: true
  allow_flat_rate_providers: false
  cross_provider: false           # recommended: keep routing inside the subscription
```

Keep `cross_provider: false` when routing inside a flat-rate subscription unless every flat-rate provider you use exposes the full tier of models — otherwise the router may attempt to escape to a provider you haven't configured.

### `tier_models`

Override which model is used for each tier. When omitted, the router uses a built-in capability mapping that knows common model families:

- **Light:** `claude-haiku-5-5`, `claude-haiku-4-5`, `gpt-4o-mini`, `gpt-4.1-mini`, `gpt-4.1-nano`, `gpt-5-mini`, `gpt-5-nano`, `gpt-5.1-codex-mini`, `gpt-5.3-codex-spark`, `gpt-5.4-mini`, `gemini-2.0-flash`
- **Standard:** `claude-sonnet-4`, `claude-sonnet-4-5`, `claude-sonnet-4-6`, `claude-sonnet-5-6`, `gpt-4o`, `gpt-4.1`, `gpt-5.1-codex-max`, `gemini-2.5-pro`, `deepseek-chat`
- **Heavy:** `claude-opus-4-5`, `claude-opus-4-6`, `claude-opus-4-7`, `claude-opus-4-8`, `claude-opus-5-6`, `gpt-5`, `gpt-5-pro`, `gpt-5.1`, `gpt-5.2`, `gpt-5.2-codex`, `gpt-5.3-codex`, `gpt-5.4`, `gpt-5.5`, `gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-5.6-luna`, `o1`, `o3`, `o4-mini`

Token profiles use the same tier mapping. `budget`, `balanced`, and `quality` declare per-phase tier intentions, then GSD resolves those tiers against the models currently available from your configured providers. This means a profile can resolve to OpenAI, Gemini, Anthropic, or another provider-specific model instead of hardcoding Claude-family defaults.

### Model ID normalization

Tier, cost, capability-profile, availability, and override lookups use a provider-independent model identity. The router trims whitespace, ignores case, removes a provider prefix up to the final `/`, and treats `.`, `_`, and `-` separator runs as equivalent. For example, all of these resolve to the same internal identity:

```text
github-copilot/claude-sonnet-4.6
github-copilot/claude_sonnet_4_6
CLAUDE-SONNET-4-6
```

This canonicalization is only for matching. It does not rewrite the selected registry entry: complexity-routing decisions retain the available model ID, including its provider prefix, and tier resolution preserves the bare ID's separator spelling if it removes a prefix. A dotted Copilot ID is therefore dispatched with its dotted spelling rather than the router's internal hyphenated key. Explicit provider-qualified `tier_models` values are also preserved, which disambiguates providers that expose the same bare model ID.

Unknown models use two safe fallback paths, each warning once per canonical model identity for the life of the process:

- An unknown model explicitly configured as a phase's primary model is honored exactly and is not downgraded, because the router cannot safely infer its ceiling.
- An unknown model encountered while building routing candidates is treated as Standard tier, receives neutral capability scores of 50, and receives an expensive comparison cost so it is not assumed to be a cheap option.

### `escalate_on_failure`

When a task fails at a given tier, the router escalates to the next tier on retry. Light → Standard → Heavy. This prevents cheap models from burning retries on work that needs more reasoning.

### `budget_pressure`

When approaching the budget ceiling, the router progressively downgrades:

| Budget Used | Effect |
|------------|--------|
| < 50% | No adjustment |
| 50-75% | Standard → Light |
| 75-90% | More aggressive downgrading |
| > 90% | Nearly everything → Light; only Heavy stays at Standard |

### `cross_provider`

When enabled, the router may select models from providers other than your primary. This uses the built-in cost table to find the cheapest model at each tier. Requires the target provider to be configured.

### Cross-provider telemetry

When cross-provider routing replays an existing conversation into a model with a different provider API, GSD records any context transformations reported by `@gsd/pi-ai`'s `ProviderSwitchReport`. Non-empty reports are visible as:

- A warning notification summarizing the provider switch and transformation counts.
- A UOK audit event during auto-mode traces with `category: "model-policy"` and `type: "provider-switch"`.
- Process-local provider switch stats exposed to internal dashboards, doctor checks, and tests through `getProviderSwitchStats()`.

The report tracks the source and target APIs plus counts for dropped or downgraded thinking blocks, remapped tool call IDs, synthetic tool results, and dropped thought signatures. Set `GSD_VERBOSE=1` or `PI_VERBOSE=1` to also print provider-switch summaries to stderr.

### `capability_routing`

When enabled (default: true), the router uses capability scoring to pick the best model in a tier rather than always defaulting to the cheapest. Set to `false` to revert to cheapest-in-tier behavior:

```yaml
dynamic_routing:
  enabled: true
  capability_routing: false   # disable scoring, use cheapest-in-tier
```

## Capability Profiles

Each model has a built-in **capability profile** — a 7-dimension score (0–100) representing how well it handles different task types:

| Dimension | What It Represents |
|-----------|-------------------|
| `coding` | Code generation and implementation accuracy |
| `debugging` | Diagnosing and fixing errors |
| `research` | Synthesizing information and exploring topics |
| `reasoning` | Multi-step logical reasoning |
| `speed` | Latency and throughput (inverse of capability depth) |
| `longContext` | Handling large codebases and long documents |
| `instruction` | Following structured instructions precisely |

**Built-in profiles** ship for Claude 4 and 4.5 models (`claude-sonnet-4`, `claude-sonnet-4-5`, `claude-opus-4-5`, and `claude-haiku-4-5`) as well as later Claude families, the OpenAI GPT-4.x and GPT-5.x lines (including GPT-5.5), the o-series reasoning models (`o1`, `o3`, `o4-mini`, `o4-mini-deep-research`), Gemini 2.0/2.5, and `deepseek-chat`. The full table lives in `src/resources/extensions/gsd/model-router.ts` (`MODEL_CAPABILITY_PROFILES`).

Models without a built-in profile receive **uniform scores of 50** across all dimensions. This is the neutral-capability part of the unknown-model fallback described above; the router also assigns an expensive comparison cost and emits a deduplicated warning.

**Profiles are heuristic rankings, not benchmarks.** They represent approximate relative strengths, not verified benchmark results. Use user overrides (below) to correct them for models you know well.

## How Scoring Works

The routing pipeline within a tier:

```text
classify complexity tier
    ↓
filter eligible models for tier
    ↓
fire before_model_select hook (optional override)
    ↓
capability score eligible models
    ↓
select winner (or first eligible if scoring is disabled)
```

**Scoring formula:** weighted average of capability dimensions

```text
score = Σ(weight × capability) / Σ(weights)
```

**Task requirements** are dynamic — different task types weight dimensions differently:

| Unit Type | Key Dimensions |
|-----------|---------------|
| `execute-task` | coding (0.9), instruction (0.7), speed (0.3) |
| `research-*` | research (0.9), longContext (0.7), reasoning (0.5) |
| `plan-*` | reasoning (0.9), coding (0.5) |
| `replan-slice` | reasoning (0.9), debugging (0.6), coding (0.5) |
| `complete-slice`, `run-uat` | instruction (0.8), speed (0.7) |

For `execute-task`, requirements are further refined by task metadata signals:

- Light tasks about docs, config, or renames → boost instruction weight
- Keywords like `concurrency`, `compatibility` → boost debugging and reasoning
- Keywords like `migration`, `architecture` → boost reasoning and coding
- Large file counts (≥6) or large estimated line counts (≥500) → boost coding and reasoning

**Tie-breaking:** When two models score within 2 points of each other, the cheaper model wins. If costs are equal, lexicographic model ID breaks the tie (deterministic).

## User Overrides

Correct built-in capability profiles for models you know well using `modelOverrides` in your models configuration:

```json
{
  "providers": {
    "anthropic": {
      "modelOverrides": {
        "claude-sonnet-4-6": {
          "capabilities": {
            "debugging": 90,
            "research": 85
          }
        }
      }
    }
  }
}
```

Overrides are **deep-merged** with built-in defaults — only the specified dimensions are overridden; others retain their built-in values.

**Use case:** You've found that a model consistently outperforms its built-in profile on specific task types. Override the relevant dimensions to steer the router toward that model for those tasks.

## Verbose Output

When verbose mode is active, the router logs its routing decision. When capability scoring was used, the log includes a full scoring breakdown:

```text
Dynamic routing [S]: claude-sonnet-4-6 (capability-scored) — claude-sonnet-4-6: 82.3, gpt-4o: 78.1, deepseek-chat: 72.0
```

When tier-only routing was used (scoring disabled, single eligible model, or routing guards applied):

```text
Dynamic routing [S]: claude-sonnet-4-6 (standard complexity, multiple steps)
```

The `selectionMethod` field in the routing decision indicates which path was taken:

- `"capability-scored"` — capability scoring selected the winner
- `"tier-only"` — cheapest in tier (or explicit pin) was used

## Extension Hook

Extensions can intercept and override model selection using the `before_model_select` hook.

The hook fires **after** tier filtering (eligible models are known) and **before** capability scoring (scores have not been computed yet). A hook can override selection entirely or return `undefined` to let scoring proceed normally.

**Registering a handler:**

```typescript
pi.on("before_model_select", async (event) => {
  const { unitType, unitId, classification, taskMetadata, eligibleModels, phaseConfig } = event;

  // Custom routing strategy: always use gemini for research tasks
  if (unitType.startsWith("research-")) {
    const gemini = eligibleModels.find(id => id.includes("gemini"));
    if (gemini) return { modelId: gemini };
  }

  // Return undefined to let capability scoring proceed
  return undefined;
});
```

**Event payload:**

| Field | Type | Description |
|-------|------|-------------|
| `unitType` | `string` | The unit type being dispatched (e.g., `"execute-task"`) |
| `unitId` | `string` | Unique identifier for this unit dispatch |
| `classification` | `{ tier, reason, downgraded }` | The complexity classification result |
| `taskMetadata` | `Record<string, unknown> \| undefined` | Task metadata extracted from the unit plan |
| `eligibleModels` | `string[]` | Models eligible for the classified tier |
| `phaseConfig` | `{ primary, fallbacks } \| undefined` | The user's configured model for this phase |

**Return value:** `{ modelId: string }` to override selection, or `undefined` to defer to capability scoring.

**First-override-wins:** If multiple extensions register handlers, the first one to return a non-undefined result wins. Subsequent handlers are not called.

## Complexity Classification

Units are classified using pure heuristics — no LLM calls, sub-millisecond:

### Unit Type Defaults

| Unit Type | Default Tier |
|-----------|-------------|
| `complete-slice`, `run-uat` | Light |
| `research-*`, `plan-*`, `complete-milestone` | Standard |
| `execute-task` | Standard (upgraded by task analysis) |
| `replan-slice`, `reassess-roadmap` | Heavy |
| `hook/*` | Light |

### Task Plan Analysis

For `execute-task` units, the classifier reads the task saved in the project database:

| Signal | Light | Heavy |
|--------|-------|-------|
| Files in the task's saved lists (`files` and `expected_output`) | Exactly 1 | ≥ 6 |
| Groups of complexity words in the text | None | ≥ 2 |
| Estimated lines in the text | — | ≥ 500 |
| Code blocks in the text (lines that start with three backticks, divided by two) | — | ≥ 5 |

These signals give the base tier. It is light when both light signals are there and the text has no word for a new file (`create`, `new file`, `scaffold`, `bootstrap`). One heavy signal makes it heavy. Everything else is standard. Without a heavy signal, this includes a task that lists no file, a directory (`src/components/`), or a glob. A path with brackets, such as `app/[slug]/page.tsx`, counts as a glob.

The tier can still change afterwards: [`budget_pressure`](#budget_pressure) can lower it, and the routing history can raise it.

The text is the task's title, description, and full plan. The signals in it make a task heavier. It is read as it is, so a complexity word inside a code example also counts.

**Complexity word groups:** migration (`migration`, `migrate`, `schema change`), architecture (`architect`, `design pattern`, `system design`), security (`security`, `auth`, `encrypt`, `credential`, `vulnerability`), performance (`performance`, `optimize`, `cache`, `index`), concurrency (`concurrent`, `parallel`, `race condition`, `mutex`, `lock`), and compatibility (`backward compat`, `breaking change`, `deprecat`).

### Adaptive Learning

The routing history (stored in the project database) tracks success/failure per tier per unit type. If a tier's failure rate exceeds 20% for a given pattern, future classifications are bumped up. User feedback (`over`/`under`/`ok`) is weighted 2× vs automatic outcomes.

## Interaction with Token Profiles

Dynamic routing and token profiles are complementary:

- **Token profiles** (`budget`/`balanced`/`quality`) control phase skipping and context compression
- **Dynamic routing** controls per-unit model selection within the configured phase model

When both are active, token profiles set the baseline models and dynamic routing further optimizes within those baselines. The `budget` token profile + dynamic routing provides maximum cost savings.

## Cost Table

The router includes a built-in cost table for common models, used for cross-provider cost comparison. Costs are per-million tokens (input/output):

| Model | Input | Output |
|-------|-------|--------|
| claude-haiku-5-5 | $0.10 | $0.50 |
| claude-haiku-4-5 | $0.80 | $4.00 |
| claude-sonnet-4-6 | $3.00 | $15.00 |
| claude-sonnet-5-6 | $2.00 | $10.00 |
| claude-opus-4-6 | $15.00 | $75.00 |
| claude-opus-5-6 | $4.00 | $20.00 |
| gpt-4o-mini | $0.15 | $0.60 |
| gpt-4o | $2.50 | $10.00 |
| gemini-2.0-flash | $0.10 | $0.40 |

The cost table is used for comparison only — actual billing comes from your provider.
