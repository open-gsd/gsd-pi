# Provider Setup Guide

Step-by-step setup instructions for every LLM provider GSD supports. If you ran the onboarding wizard (`gsd config`) and picked a provider, you may already be configured — check with `/model` inside a session.

## Table of Contents

- [Quick Reference](#quick-reference)
- [Built-in Providers](#built-in-providers)
  - [Anthropic (Claude)](#anthropic-claude)
  - [Cursor Agent](#cursor-agent)
  - [OpenAI](#openai)
  - [Google Gemini](#google-gemini)
  - [OpenRouter](#openrouter)
  - [Groq](#groq)
  - [xAI (Grok)](#xai-grok)
  - [Mistral](#mistral)
  - [GitHub Copilot](#github-copilot)
  - [Amazon Bedrock](#amazon-bedrock)
  - [Azure OpenAI](#azure-openai)
- [Local Providers](#local-providers)
  - [Ollama](#ollama)
  - [LM Studio](#lm-studio)
  - [vLLM](#vllm)
  - [SGLang](#sglang)
- [Custom OpenAI-Compatible Endpoints](#custom-openai-compatible-endpoints)
- [Common Pitfalls](#common-pitfalls)
- [Verifying Your Setup](#verifying-your-setup)

## Quick Reference

| Provider | Auth Method | Env Variable | Config File |
|----------|-------------|-------------|-------------|
| Anthropic | API key | `ANTHROPIC_API_KEY` | — |
| Cursor Agent | Local CLI subscription or API key | `CURSOR_API_KEY` | `cursor-agent` CLI required |
| OpenAI | API key | `OPENAI_API_KEY` | — |
| Google Gemini | API key | `GEMINI_API_KEY` | — |
| OpenRouter | API key | `OPENROUTER_API_KEY` | Optional `models.json` |
| Groq | API key | `GROQ_API_KEY` | — |
| xAI | API key | `XAI_API_KEY` | — |
| Mistral | API key | `MISTRAL_API_KEY` | — |
| GitHub Copilot | OAuth | `GH_TOKEN` | — |
| Amazon Bedrock | IAM credentials | `AWS_PROFILE` or `AWS_ACCESS_KEY_ID` | — |
| Vertex AI | ADC | `GOOGLE_APPLICATION_CREDENTIALS` | — |
| Azure OpenAI | API key | `AZURE_OPENAI_API_KEY` | — |
| Ollama | None (local) | — | Automatic discovery |
| LM Studio | None (local) | — | `models.json` required |
| vLLM / SGLang | None (local) | — | `models.json` required |

---

## Built-in Providers

Built-in providers have models pre-registered in GSD. You only need to supply credentials.

### Anthropic (Claude)

**Recommended.** Anthropic models have the deepest integration: built-in web search, extended thinking, and prompt caching. Built-in web search needs no Brave or Tavily key. By default, GSD turns it on when you switch to a Claude model on this provider in the session, for example with `/model`. Selecting the model already in use does not count. To search before you switch, set a Brave or Tavily key. By default, built-in search then replaces your Brave or Tavily search. To keep that, set its key and `search_provider: brave` or `tavily` in `PREFERENCES.md`.

**Option A — API key (recommended):**

```bash
export ANTHROPIC_API_KEY="sk-ant-..."
```

Or run `gsd config` and paste your key when prompted.

**Get a key:** [console.anthropic.com/settings/keys](https://console.anthropic.com/settings/keys)

**Option B — Claude Code CLI:**

If you have a Claude Pro, Max, Team, or Enterprise subscription, you can authenticate through Anthropic's official Claude Code CLI. Install it, sign in with `claude`, then GSD will detect and route through it automatically:

```bash
# Install Claude Code CLI first, then sign in inside Claude Code.
claude
# Run /login if prompted or if you need to switch accounts, then start GSD.
gsd
```

GSD detects your local Claude Code installation and uses it as the authenticated Anthropic surface. This is the TOS-compliant path for subscription users — GSD never handles your subscription credentials directly.

For the full walkthrough, including install commands, `/login`, verification, and troubleshooting, see [Use Claude Code With a Claude Subscription](./claude-code-subscription.md).

> **Note:** GSD does not support browser-based OAuth sign-in for Anthropic. Use an API key or the Claude Code CLI instead.

**Option C — Use your Claude Pro/Max plan with GSD inside Claude Code:**

If you already have a Claude Pro or Max subscription and want to use GSD's planning, execution, and milestone orchestration directly from Claude Code — without switching to a separate terminal — you can connect GSD as an MCP server. This gives Claude Code access to GSD's full workflow toolset via the [Model Context Protocol](https://modelcontextprotocol.io), so you get GSD's structured project management powered by your existing Claude plan.

**Automatic setup (recommended):**

For existing GSD projects, automatic MCP prep is provider-independent. When the project root already contains `.gsd/`, GSD writes or updates `.mcp.json` with the GSD workflow and `gsd-browser` MCP servers during startup, even if the current GSD session is using OpenAI, Codex, Cursor Agent, or another provider. This keeps the project ready for Claude Code or direct `claude` CLI use without dirtying ordinary non-GSD repositories. In a project that you have not trusted, GSD does not write the file by itself.

You can also trigger this manually from inside a GSD session:

```bash
/gsd mcp init
```

This writes (or updates) the `gsd-workflow` and `gsd-browser` entries in your project's `.mcp.json`. Claude Code discovers this file automatically on its next session start.

GSD's own Pi Providers, including Codex and non-Claude harnesses, do not need `.mcp.json` to use browser automation. They receive canonical `browser_*` tools from GSD. For browser-facing projects, the managed `@opengsd/gsd-browser` engine is preferred automatically when it is available and starts cleanly; otherwise (and for non-web projects) the tools are backed by Playwright, with the fallback reason recorded. Set `GSD_BROWSER_ENGINE=gsd-browser|playwright|off` to override the automatic choice.

**Manual setup:**

If you prefer to configure it yourself, add GSD to your project's `.mcp.json`:

```json
{
  "mcpServers": {
    "gsd": {
      "command": "npx",
      "args": ["gsd-mcp-server"],
      "env": {
        "GSD_CLI_PATH": "/path/to/gsd"
      }
    }
  }
}
```

Or if `gsd-mcp-server` is installed globally:

```json
{
  "mcpServers": {
    "gsd": {
      "command": "gsd-mcp-server"
    }
  }
}
```

You can also add this to `~/.claude/settings.json` under `mcpServers` to make GSD available across all projects.

**What's exposed:**

The MCP server provides GSD's full workflow tool surface — milestone planning, task completion, slice management, roadmap reassessment, journal queries, and more. Session management tools (`gsd_execute`, `gsd_status`, `gsd_result`, `gsd_cancel`) let Claude Code start and monitor GSD auto-mode sessions. See [Commands → MCP Server Mode](./commands.md#mcp-server-mode) for the full tool list.

Task payloads sent through `gsd_plan_slice.tasks[]`, `gsd_plan_task`, `gsd_replan_slice.updatedTasks[]`, and `gsd_replan_task` must include `requiredWorkflowTools`. Use `[]` for ordinary implementation work. GSD rejects the planning mutation before persistence if any named workflow tool is unavailable to either normal Task execution variant; lifecycle mutations such as `gsd_requirement_update` belong to completion workflows and cannot be assigned to execution Tasks.

`gsd_reassess_roadmap` accepts optional `metadataCorrections` for DB-backed correction of milestone acceptance fields or completed-slice evidence fields. This path cannot change statuses, Tasks, dependencies, or completed-slice structure. Milestone corrections invalidate stale milestone-validation evidence; completed-slice-only corrections preserve it. See the [database map](../db-map.md) for the accepted field groups and persistence behavior.

Claude Code units that require workflow tools require a connected `gsd-workflow` MCP surface before the first model turn. GSD preflights the same inline `mcpServers.gsd-workflow` config that it passes to the Claude SDK, so generated or per-session server entries are validated even before Claude persists or discovers them by name. If the server is absent, pending, failed, disabled, missing required tools, or its preflight probe fails, GSD aborts and retries the unit rather than letting Claude Code improvise without the workflow tools; timeout messages include the last probe error when one is available.

**Verify the connection:**

From inside a GSD session, check that the MCP server is reachable:

```bash
/gsd mcp status
```

GSD has no built-in models for Claude on Google Cloud (Vertex AI); to use it, run a proxy and add it as a [custom provider](./custom-models.md).

### Cursor Agent

Use Cursor Agent when you want GSD to route model calls through Cursor's local `cursor-agent` CLI and your existing Cursor session. The provider id is `cursor-agent`; its default model is `composer-2.5`.

**Requirements:**

1. Install Cursor's `cursor-agent` CLI and make sure the command is on `PATH`.
2. Sign in through Cursor so `cursor-agent status` reports an authenticated session, or set `CURSOR_API_KEY`.
3. Start GSD and choose **Use Cursor Agent** when the setup wizard offers it, or select a `cursor-agent/...` model from `/model`.

```bash
cursor-agent --version
cursor-agent status
gsd
```

The setup wizard shows the Cursor Agent option only after GSD can run the CLI and detect authentication. Even when `CURSOR_API_KEY` is set, GSD still needs the local `cursor-agent` binary because requests are executed through that CLI.

**Environment variables:**

| Variable | Purpose |
|----------|---------|
| `CURSOR_API_KEY` | API key auth signal for the `cursor-agent` provider. Also hydrated from saved `cursor-agent` credentials in `~/.gsd/agent/auth.json`. |
| `CURSOR_AGENT_BIN` | Override the binary command/path if `cursor-agent` is not on `PATH`. |
| `GSD_CURSOR_DISABLE` | Set to `1` to disable the bundled Cursor Agent provider. |
| `GSD_CURSOR_DEBUG` | Set to any value to print Cursor readiness probe diagnostics to stderr. |

Built-in Cursor Agent models include `composer-2.5`, `claude-sonnet-4-6`, `claude-opus-4-7`, `gpt-5.5`, `gemini-2.5-pro`, and `grok-4`.

### Cursor, Gemini CLI and Antigravity need a trusted project

`cursor-agent`, `gemini` and `agy` read the files of the project folder by themselves, for example their own settings, and GSD cannot turn that off. So GSD starts them for a turn only in a project that you have trusted. In any other project the turn ends with this error, and `gsd -p`, JSON, RPC and headless runs report a failure:

```text
Cursor does not start in a folder that you have not trusted. To trust it, answer /trust in a terminal and start gsd again. For one run, put --approve before the command: gsd --approve, or gsd --approve headless ...
```

This error does not change your saved model. The models of a program that GSD can confirm is ready stay in the list. To use one of these programs, trust the project, or choose another provider with `/model`.

GSD also asks these programs and Claude Code for their version and sign-in. In a project that you have not trusted, and in `gsd update`, it does this in its own folder `~/.gsd/cli-checks`, which is only for your user. GSD does not use that folder when it is a link, when GSD cannot write to it, or when it is inside the project where you started `gsd`. Your home folder and the folders above it do not count as a project here.

When a check cannot run or gives no clear answer, GSD says so in a start message of one line. That program then counts as not signed in: its models are not offered at this start. If your saved model needs that program, GSD uses another available model for this session, as if you had given it with `--model`. This automatic replacement of the model and the thinking level is not saved, so GSD uses your saved choice again when the check works. What you choose yourself in that session is saved as always. If you give a model with `--model`, GSD does not use such a replacement: your model runs. If that model is not available either, the start message says so. `gsd -p` then ends with exit code 1 for a prompt that needs a model. A command such as `gsd -p '/gsd status'` can still exit successfully without calling a model. In a session you can choose another model with `/model`. Other repairs of a saved model, for example of a model that was removed, are made and saved as always, also with `--model`. Only when GSD skips the settings or other GSD files of the project at this start, such a repair counts for this run only.

For these checks GSD sets the variable `PWD` to its own folder and removes `OLDPWD`, `INIT_CWD` and `GSD_PROJECT_ROOT`.

### OpenAI

```bash
export OPENAI_API_KEY="sk-..."
```

Or run `gsd config` and choose "Paste an API key" then "OpenAI".

**Get a key:** [platform.openai.com/api-keys](https://platform.openai.com/api-keys)

### Google Gemini

```bash
export GEMINI_API_KEY="..."
```

**Get a key:** [aistudio.google.com/app/apikey](https://aistudio.google.com/app/apikey)

### OpenRouter

OpenRouter aggregates 200+ models from multiple providers behind a single API key.

**Step 1 — Get your API key:**

Go to [openrouter.ai/keys](https://openrouter.ai/keys) and create a key.

**Step 2 — Set the key:**

```bash
export OPENROUTER_API_KEY="sk-or-..."
```

Or run `gsd config`, choose "Paste an API key", then "OpenRouter".

**Step 3 — Switch to an OpenRouter model:**

Inside a GSD session, type `/model` and select an OpenRouter model. Models are prefixed with `openrouter/` (e.g., `openrouter/anthropic/claude-sonnet-4`).

If you saved a name that starts with a known provider and want to keep using OpenRouter, add `openrouter/`. For example, change `openai/x` to `openrouter/openai/x`. For other gateways, add the gateway’s own prefix.

**Optional — Add custom OpenRouter models via `models.json`:**

If you want models not in the built-in list, add them to `~/.gsd/agent/models.json`:

```json
{
  "providers": {
    "openrouter": {
      "baseUrl": "https://openrouter.ai/api/v1",
      "apiKey": "$OPENROUTER_API_KEY",
      "api": "openai-completions",
      "models": [
        {
          "id": "meta-llama/llama-3.3-70b",
          "name": "Llama 3.3 70B (OpenRouter)",
          "reasoning": false,
          "input": ["text"],
          "contextWindow": 131072,
          "maxTokens": 32768,
          "cost": { "input": 0.3, "output": 0.3, "cacheRead": 0, "cacheWrite": 0 }
        }
      ]
    }
  }
}
```

Use `$OPENROUTER_API_KEY` to read the value of the `OPENROUTER_API_KEY` environment variable. You can also use a literal value or a shell command (see [Value Resolution](./custom-models.md#value-resolution)).

**Optional — Route through specific providers:**

Use `modelOverrides` to control which upstream provider OpenRouter uses:

```json
{
  "providers": {
    "openrouter": {
      "modelOverrides": {
        "anthropic/claude-sonnet-4": {
          "compat": {
            "openRouterRouting": {
              "only": ["amazon-bedrock"]
            }
          }
        }
      }
    }
  }
}
```

### Groq

```bash
export GROQ_API_KEY="gsk_..."
```

**Get a key:** [console.groq.com/keys](https://console.groq.com/keys)

### xAI (Grok)

Two auth paths:

**Subscription (SuperGrok / X Premium) — no API key.** Run `/login xai` (or pick
"Grok (SuperGrok / X Premium)" during onboarding). A browser PKCE flow against
`auth.x.ai` signs you in with your xAI account; inference is billed to your
subscription. Tokens are stored in `~/.pi/agent/auth.json`, refreshed
automatically, and only ever sent to `https://api.x.ai`. On headless machines,
open the login URL on another device and paste the redirect URL back.

**API key (metered):**

```bash
export XAI_API_KEY="xai-..."
```

**Get a key:** [console.x.ai](https://console.x.ai)

### Mistral

```bash
export MISTRAL_API_KEY="..."
```

**Get a key:** [console.mistral.ai/api-keys](https://console.mistral.ai/api-keys)

### GitHub Copilot

Uses OAuth — sign in through the browser:

```bash
gsd config
# Choose "Sign in with your browser" → "GitHub Copilot"
```

Requires an active GitHub Copilot subscription.

On Copilot, `gpt-6.1-terra` uses the Responses API with a 400,000-token context and up to 128,000 output tokens. Choose a thinking level other than `off`.

### Amazon Bedrock

Bedrock uses AWS IAM credentials, not API keys. Any of these work:

```bash
# Option 1: Named profile
export AWS_PROFILE="my-profile"

# Option 2: IAM keys
export AWS_ACCESS_KEY_ID="AKIA..."
export AWS_SECRET_ACCESS_KEY="..."
export AWS_REGION="us-east-1"

# Option 3: Bedrock API key (bearer token)
export AWS_BEARER_TOKEN_BEDROCK="..."
```

ECS task roles and IRSA (Kubernetes) are also detected automatically.

Set `AWS_REGION` (or `AWS_DEFAULT_REGION` if unset) when a model is listed only under inference profiles. For an unprefixed model ID, GSD tries a matching regional profile first. In supported commercial regions it can fall back to a global profile, which can process requests in other regions. GovCloud never uses that fallback. To control the choice or if GSD can’t choose, select a listed profile explicitly with `/model`.

### Azure OpenAI

```bash
export AZURE_OPENAI_API_KEY="..."
```

---

## Local Providers

GSD discovers models on a running Ollama server. For other local servers, specify the endpoint and available models in `models.json`.

**Config file location:** `~/.gsd/agent/models.json`

The file reloads each time you open `/model` — no restart needed.

### Ollama

**Step 1 — Install and start Ollama:**

```bash
# macOS
brew install ollama
ollama serve

# Or download from https://ollama.com
```

**Step 2 — Pull a model:**

```bash
ollama pull llama3.1:8b
ollama pull qwen2.5-coder:7b
```

**Step 3 — Select the model**

Open `/model` in GSD and select your Ollama model. You don’t need a `models.json` entry. If the model is missing, check that `ollama serve` is running and that you pulled the model.

For `:cloud` and `-cloud` models, GSD estimates cost when it knows the price. If it warns that a price is missing, the displayed `$0` doesn’t mean the model is free.

### LM Studio

**Step 1 — Install LM Studio:**

Download from [lmstudio.ai](https://lmstudio.ai).

**Step 2 — Start the local server:**

In LM Studio, go to the "Local Server" tab, load a model, and click "Start Server". The default port is 1234.

**Step 3 — Create `~/.gsd/agent/models.json`:**

```json
{
  "providers": {
    "lm-studio": {
      "baseUrl": "http://localhost:1234/v1",
      "api": "openai-completions",
      "apiKey": "lm-studio",
      "compat": {
        "supportsDeveloperRole": false,
        "supportsReasoningEffort": false
      },
      "models": [
        {
          "id": "your-model-name",
          "name": "My Local Model",
          "contextWindow": 32768,
          "maxTokens": 4096
        }
      ]
    }
  }
}
```

Replace `your-model-name` with the model identifier shown in LM Studio's server tab.

**LM Studio tips:**

- The model ID in `models.json` must match what LM Studio reports in its server API. Check the server tab for the exact string.
- LM Studio defaults to port 1234. If you changed it, update `baseUrl` accordingly.
- Increase `contextWindow` and `maxTokens` if your model supports larger contexts.

### vLLM

```json
{
  "providers": {
    "vllm": {
      "baseUrl": "http://localhost:8000/v1",
      "api": "openai-completions",
      "apiKey": "vllm",
      "compat": {
        "supportsDeveloperRole": false,
        "supportsReasoningEffort": false,
        "supportsUsageInStreaming": false
      },
      "models": [
        {
          "id": "meta-llama/Llama-3.1-8B-Instruct",
          "contextWindow": 128000,
          "maxTokens": 16384
        }
      ]
    }
  }
}
```

The model `id` must match the `--model` flag you passed to `vllm serve`.

### SGLang

```json
{
  "providers": {
    "sglang": {
      "baseUrl": "http://localhost:30000/v1",
      "api": "openai-completions",
      "apiKey": "sglang",
      "compat": {
        "supportsDeveloperRole": false,
        "supportsReasoningEffort": false
      },
      "models": [
        {
          "id": "meta-llama/Llama-3.1-8B-Instruct"
        }
      ]
    }
  }
}
```

---

## Custom OpenAI-Compatible Endpoints

Any server that implements the OpenAI Chat Completions API can work with GSD. This covers proxies (LiteLLM, Portkey, Helicone), self-hosted inference, and new providers.

**Quickest path — use the onboarding wizard:**

```bash
gsd config
# Choose "Paste an API key" → "Custom (OpenAI-compatible)"
# Enter: base URL, API key, model ID
```

This writes `~/.gsd/agent/models.json` for you automatically.

**Manual setup:**

```json
{
  "providers": {
    "my-provider": {
      "baseUrl": "https://my-endpoint.example.com/v1",
      "apiKey": "$MY_PROVIDER_API_KEY",
      "api": "openai-completions",
      "models": [
        {
          "id": "model-id-here",
          "name": "Friendly Model Name",
          "reasoning": false,
          "input": ["text"],
          "contextWindow": 128000,
          "maxTokens": 16384,
          "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0 }
        }
      ]
    }
  }
}
```

**Adding custom headers (for proxies):**

```json
{
  "providers": {
    "litellm-proxy": {
      "baseUrl": "https://litellm.example.com/v1",
      "apiKey": "$MY_API_KEY",
      "api": "openai-completions",
      "headers": {
        "x-custom-header": "value"
      },
      "models": [...]
    }
  }
}
```

**Qwen models with thinking mode:**

For Qwen-compatible servers, use `thinkingFormat` to enable thinking mode:

```json
{
  "compat": {
    "thinkingFormat": "qwen",
    "supportsDeveloperRole": false
  }
}
```

Use `"qwen-chat-template"` instead if the server requires `chat_template_kwargs.enable_thinking`.

For the full reference on `compat` fields, `modelOverrides`, value resolution, and advanced configuration, see [Custom Models](./custom-models.md).

---

## Common Pitfalls

### A model stream stops responding

OpenAI-compatible completions, OpenAI and Azure Responses, Codex SSE, Anthropic SSE, Google Interactions and Pi Messages stop after 10 minutes without stream data or events. Set `GSD_STREAM_IDLE_TIMEOUT_MS` in milliseconds to change the wait. Set it to `0` to disable this check. The headless session’s `--timeout` is separate.

### "Authentication failed" with a valid key

**Cause:** The key is set in your shell but not visible to GSD.

**Fix:** Make sure the environment variable is exported in the same terminal where you run `gsd`. Or use `gsd config` to save the key to `~/.gsd/agent/auth.json` so it persists across sessions.

### OpenRouter models not appearing in `/model`

**Cause:** No `OPENROUTER_API_KEY` set, so GSD hides OpenRouter models.

**Fix:** Set the key and restart GSD:

```bash
export OPENROUTER_API_KEY="sk-or-..."
gsd
```

### Cursor Agent not appearing in `/model`

**Cause:** GSD only registers the `cursor-agent` provider when the Cursor Agent CLI is available and authenticated. The provider is also hidden when `GSD_CURSOR_DISABLE=1`.

**Fix:** Confirm the CLI and auth state in the same shell where you launch GSD:

```bash
cursor-agent --version
cursor-agent status
gsd
```

If the binary lives outside `PATH`, set `CURSOR_AGENT_BIN=/absolute/path/to/cursor-agent`. If your setup uses API-key auth, export `CURSOR_API_KEY` before launching GSD.

### Ollama returns empty responses

**Cause:** Ollama server isn't running, or the model isn't pulled.

**Fix:**

```bash
# Verify the server is running
curl http://localhost:11434/v1/models

# Pull the model if missing
ollama pull llama3.1:8b
```

### LM Studio model ID mismatch

**Cause:** The `id` in `models.json` doesn't match what LM Studio exposes via its API.

**Fix:** Check the LM Studio server tab for the exact model identifier. It often includes the filename or quantization level (e.g., `lmstudio-community/Meta-Llama-3.1-8B-Instruct-GGUF`).

### `developer` role error with local models

**Cause:** Most local inference servers don't support the OpenAI `developer` message role.

**Fix:** Add `compat.supportsDeveloperRole: false` to the provider config. This makes GSD send `system` messages instead:

```json
{
  "compat": {
    "supportsDeveloperRole": false,
    "supportsReasoningEffort": false
  }
}
```

### `stream_options` error with local models

**Cause:** Some servers don't support `stream_options: { include_usage: true }`.

**Fix:** Add `compat.supportsUsageInStreaming: false`:

```json
{
  "compat": {
    "supportsUsageInStreaming": false
  }
}
```

### "apiKey is required" validation error

**Cause:** `models.json` schema requires `apiKey` when `models` are defined.

**Fix:** For local servers that don't need auth, set a dummy value:

```json
"apiKey": "not-needed"
```

### Cost shows $0.00 for custom models

**Expected behavior.** GSD defaults cost to zero for custom models. Override with the `cost` field if you want accurate cost tracking:

```json
"cost": { "input": 0.15, "output": 0.60, "cacheRead": 0.015, "cacheWrite": 0.19 }
```

Values are per million tokens.

---

## Verifying Your Setup

After configuring a provider:

1. **Launch GSD:**

   ```bash
   gsd
   ```

2. **Check available models:**

   ```bash
   /model
   ```

   Your provider's models should appear in the list.

3. **Switch to the model:**
   Select it from the `/model` picker.

4. **Send a test message:**
   Type anything to confirm the model responds.

If the model doesn't appear, check:

- The environment variable is set in the current shell
- `models.json` is valid JSON (use `cat ~/.gsd/agent/models.json | python3 -m json.tool`)
- The server is running (for local providers)

For additional help, see [Troubleshooting](./troubleshooting.md) or run `/gsd doctor` inside a session.
