# Configuration

GSD preferences live in `~/.gsd/PREFERENCES.md` (global) or `.gsd/PREFERENCES.md` (project-local). Manage interactively with `/gsd prefs`.

## `/gsd prefs` Commands

| Command | Description |
|---------|-------------|
| `/gsd prefs` | Open the global preferences wizard (default) |
| `/gsd prefs global` | Interactive wizard for global preferences (`~/.gsd/PREFERENCES.md`) |
| `/gsd prefs project` | Interactive wizard for project preferences (`.gsd/PREFERENCES.md`) |
| `/gsd prefs status` | Show current preference files, merged values, and skill resolution status |
| `/gsd prefs wizard` | Alias for `/gsd prefs global` |
| `/gsd prefs setup` | Alias for `/gsd prefs wizard` — creates preferences file if missing |
| `/gsd prefs import-claude` | Import Claude marketplace plugins and skills as namespaced GSD components |
| `/gsd prefs import-claude global` | Import to global scope |
| `/gsd prefs import-claude project` | Import to project scope |

## Preferences File Format

Preferences use YAML frontmatter in a markdown file:

```yaml
---
version: 1
models:
  research: claude-sonnet-4-6
  planning: claude-opus-4-6
  execution: claude-sonnet-4-6
  completion: claude-sonnet-4-6
skill_discovery: suggest
auto_supervisor:
  soft_timeout_minutes: 20
  idle_timeout_minutes: 10
  hard_timeout_minutes: 30
budget_ceiling: 50.00
token_profile: balanced
---
```

To opt a project into the staged project-level discovery flow, add:

```yaml
planning_depth: deep
```

## Global vs Project Preferences

| Scope | Path | Applies to |
|-------|------|-----------|
| Global | `~/.gsd/PREFERENCES.md` | All projects |
| Project | `.gsd/PREFERENCES.md` | Current project only |

**Merge behavior:**

- **Scalar fields** (`skill_discovery`, `budget_ceiling`): project wins if defined
- **Array fields** (`always_use_skills`, etc.): concatenated (global first, then project)
- **Object fields** (`models`, `git`, `auto_supervisor`): shallow-merged, project overrides per-key

### Project trust

A project can bring its own GSD files: settings, extensions, agents, skills, prompts, workflow files, rules, themes, system prompt files in `.gsd/`, and a `git.worktree_post_create` hook. A bare Git repository that you start GSD in counts too. They can run programs on your computer, so GSD uses them only after you say yes.

When you start `gsd` in a terminal in such a project, it asks once:

| Answer | Effect |
|--------|--------|
| Yes, always for this project | GSD uses the files, now and at later starts |
| Only this time | GSD uses the files in this run |
| No | GSD skips the files, now and at later starts |

GSD also asks when your provider is Claude Code, Cursor, Gemini CLI or Antigravity, because these programs read the files of a project by themselves.

- GSD's own MCP client needs separate approval to use each project MCP server ([Verifying a server](#verifying-a-server)). A yes for the project does not approve a server. A no also stops the servers from `.mcp.json` and `.gsd/mcp.json`, even one that you approved before. That approval stays saved and counts again after a yes for the project. Servers from your own `~/.gsd/mcp.json` are not affected. A project server with the same name as one of yours hides yours, also after a no. Give yours another name then.
- An answer counts for one project. It does not count for its subfolders that are projects of their own.
- Without an answer the project is not trusted. Print mode, `gsd headless`, `--mode rpc`, `--mode mcp`, the web interface and pipes cannot ask. They skip the files and say so in one line. When they skip settings or extensions, the line can also say which model they use.
- For runs without a terminal, such as headless and CI runs, no answer counts as no yes. In a project without a saved yes, they do not write or refresh `.mcp.json` and `.claude/settings.local.json`, and they do not start Cursor, Gemini CLI or Antigravity for a turn. To get this back, put `--approve` before the command word, for example `gsd --approve headless auto`, or save a yes in a terminal. A saved yes counts only for the same user account and the same project folder. For CI under another account or in another checkout, use `--approve`. `/gsd mcp init` still writes the two files.
- `--approve` trusts the project for one run, `--no-approve` skips its files for one run. Put them before a command: `gsd --approve headless status`.
- One run of GSD works for one project. GSD stops with a message when `--session` names a session of another project, when the folder of that session does not exist any more, and when you start `gsd -w` in a subfolder that is a project of its own. Worktrees and other subfolders belong to the same project. In a running session you cannot switch to a session of another project.
- `/trust` in a terminal session shows the answer and changes it for the next start. The running session keeps what it loaded, also after `/reload`. After you take back a yes, that still includes project commands and the worktree hook until you start `gsd` again, and `/reload` loads nothing more.
- The answers are by default in `~/.gsd/agent/trust.json`. With `"defaultProjectTrust": "never"` in `~/.gsd/agent/settings.json`, GSD does not ask. It uses the files only of projects with a saved yes, or with `--approve`.
- Until you say yes, GSD starts Git with `core.fsmonitor=false`. When you start GSD inside a bare Git repository, it also sets `safe.bareRepository=explicit`, so Git does not use that repository. Both settings also count for the Git commands that you or the model run in the session. A yes for the project files that GSD has at its start removes both settings; your own `GIT_CONFIG_*` entries stay as they are. Git older than 2.31 ignores both settings, older than 2.38 the second one.
- Git itself runs the hooks and filters of a repository, for example Git LFS. The answer does not change that.
- A `.gsd` that is a link to a different folder than GSD selected for this project needs the yes too. See [The `.gsd` folder](#the-gsd-folder).
- `PREFERENCES.md` of a project needs no answer, except for its `git.worktree_post_create` hook, the skills that it names, its check commands, and `experimental.rtk: true`.
- Workflow files of a project need the project's yes: the YAML and Markdown files directly in `.gsd/workflows/` and `.gsd/workflow-defs/`. Without it, `/gsd workflow` and `/gsd start` use the workflows of GSD and your own ([Custom Workflows](./commands.md#custom-workflows)).
- Rules in `.gsd/rules` need your yes for the project's files. Without it, GSD uses your own rules in `~/.gsd/agent/rules`. When you start GSD in your home folder, rules in `~/.gsd/rules` load without a question and take precedence over rules of the same name in `~/.gsd/agent/rules`. A project below your home folder still needs your yes for project rules. GSD uses the saved prompt of `/gsd forensics` on a follow-up only with that yes, or when the same run of GSD wrote it.
- In a project inside another repository, GSD makes a branch for a workflow or a quick task, and merges a quick task by itself, only with a yes for the project. Without it, GSD works on the current branch, and an open quick task stays open until you give the yes or merge it.
- Auto mode and workflows run check commands only in a project with a yes ([Commands Need Your Yes](./auto-mode.md#commands-need-your-yes)).

### The `.gsd` folder

GSD keeps its own files inside the project's `.gsd` folder. That is a real folder, or a link that leads to the state of this project:

| `.gsd` is | Needs your yes for the project files |
|--------|--------|
| A real folder | No |
| A link to the project's folder in `~/.gsd/projects/`, or in `projects/` below `GSD_STATE_DIR` or `GSD_HOME` | No |
| A link to another folder there, when its `repo-meta.json` names this checkout or its remote | No |
| In a worktree that GSD made, a link to the state of its project | No |
| A link to any other folder, for example on another disk | Yes |

- For the last row, the question at the start names the folder. To say what a yes allows, the question reads the preferences there. Without a yes, GSD does not use the folder for the project, changes nothing in it and says so once. A session goes on without the state of the project. `gsd headless` stops with exit code `10`; plain `gsd headless doctor` reports it and ends with `1`. See [Headless mode](./commands.md#headless-mode).
- The yes counts for all files of the project, not only for this link, and it moves no data.
- The folders and files that GSD writes directly in `.gsd`, for example `activity`, `debug`, `runtime` and `milestones`, are real ones. When one of them is a link, GSD stops and names it, also with a yes. A link deeper in them stops only the write, removal or move that would go through it. To keep the state on another disk, link the whole `.gsd` folder.
- Folders that you fill yourself, for example `.gsd/skills`, may be links.

### Invalid or malformed preferences

Preference loading never throws. When a `PREFERENCES.md` file is malformed or contains invalid settings, GSD keeps running with safe defaults but attaches diagnostics so the problem is visible instead of silently ignored:

- **Parse failures** (missing closing `---` delimiter, YAML syntax error, unrecognized format) cause the whole file to be ignored. GSD normally falls back to a valid global or legacy preferences file. If a malformed project file attempts to configure `runtime.contract`, runtime operations fail closed instead of falling back to another contract.
- **Invalid settings** (unknown keys, type mismatches) are sanitized or dropped; the remaining valid settings in the file still apply.

Diagnostics surface through session-start notifications, `/gsd doctor` (with file path and, for YAML errors, line and column), and auto-mode preflight. See [Troubleshooting](./troubleshooting.md#preferences-file-ignored-or-settings-not-taking-effect).

## Project-local runtime contract

Projects can publish authoritative local-runtime instructions at `script/local-runtime/`, or nominate another project-local path in `.gsd/PREFERENCES.md`:

```yaml
---
runtime:
  contract:
    path: ops/dev
    entry: run.mjs
---
```

`path` is relative to the active project or worktree root. `entry` is relative to the contract directory. Both must remain within their respective roots, and this setting is project-only: a global `runtime.contract` is never inherited. See [Project-local runtime contract](./local-runtime-contract.md) for discovery priority, document limits, subagent propagation, and failure behavior.

## Global API Keys (`/gsd config`)

Tool API keys are stored globally in `~/.gsd/agent/auth.json` and apply to all projects automatically. Set them once with `/gsd config` — no need to configure per-project `.env` files.

```bash
/gsd config
```

This opens an interactive wizard showing which keys are configured and which are missing. Select a tool to enter its key.

### Supported keys

| Tool | Environment Variable | Purpose | Get a key |
|------|---------------------|---------|-----------|
| Tavily Search | `TAVILY_API_KEY` | Web search | [tavily.com/app/api-keys](https://tavily.com/app/api-keys) |
| Brave Search | `BRAVE_API_KEY` | Web search | [brave.com/search/api](https://brave.com/search/api) |
| Firecrawl Search | `FIRECRAWL_API_KEY` | Web search and page extraction | [firecrawl.dev](https://firecrawl.dev) |
| Context7 Docs | `CONTEXT7_API_KEY` | Library documentation lookup | [context7.com/dashboard](https://context7.com/dashboard) |

To use SpecStream, set `SPECSTREAM_API_KEY` and run `/search-provider specstream`. Automatic selection skips it. If you select it without a key, search is unavailable. If your network restricts outbound requests, allow `api.specstream.ai`.

### How it works

1. `/gsd config` saves keys to `~/.gsd/agent/auth.json`
2. On every session start, `loadToolApiKeys()` reads the file and sets environment variables
3. Keys apply to all projects — no per-project setup required
4. Environment variables (`export BRAVE_API_KEY=...`) take precedence over saved keys
5. Claude models on the Anthropic provider have built-in web search that needs no Brave or Tavily key. By default, GSD turns it on when you switch to one of them in the session, for example with `/model`. Selecting the model already in use does not count. To search before you switch, set a Brave or Tavily key. By default, built-in search then replaces your own search. Any of these keeps your own search, if its key is set: `search_provider: brave` or `tavily` in `PREFERENCES.md`, a `/search-provider specstream` choice, or `PREFER_BRAVE_SEARCH=1`. `search_provider: native` overrides the last two

## MCP Servers

GSD can connect to external MCP servers configured in project files. This is useful for local tools, internal APIs, self-hosted services, or integrations that aren't built in as native GSD extensions.

### Config file locations

GSD reads MCP client configuration from these project-local paths:

- `.mcp.json`
- `.gsd/mcp.json`

If both files exist, server names are merged and the first definition found wins. Use:

- `.mcp.json` for repo-shared MCP configuration you may want to commit
- `.gsd/mcp.json` for local-only MCP configuration you do **not** want to share

For existing GSD projects, GSD also auto-prepares the repo-shared `.mcp.json` on session startup. The auto-prep runs regardless of the selected model provider, but only when the project root already contains `.gsd/`; non-GSD repositories and projects that you have not trusted are left untouched. It writes the managed `gsd-workflow` entry and, unless `GSD_BROWSER_MCP_ENABLED=0`, the managed `gsd-browser` entry for external MCP clients such as Claude Code.

GSD keeps one entry for each of its own servers in `.mcp.json`. When it writes the file, it removes an entry whose name differs only in letter case from the name of a server that it writes: `gsd-workflow` and `gsd-browser`, or the names in `GSD_WORKFLOW_MCP_NAME` and `GSD_BROWSER_MCP_NAME`. It does not do this for the browser server when `GSD_BROWSER_MCP_ENABLED=0`. To keep a server of your own, give it another name.

To use your own program as the workflow server, set `GSD_WORKFLOW_MCP_COMMAND`, and `GSD_WORKFLOW_MCP_ARGS` for its arguments as a JSON array. When GSD starts this program for Claude Code, it can add the [answer for the project](#project-trust) at the end: `--no-approve`, or `--approve-for <value>`. The value is the project folder, sometimes with `commands:` or `empty:` before it. Your program must accept these arguments. It can ignore them when it starts no GSD sessions.

With Claude Code as the provider, a guided or automatic GSD phase uses the workflow and browser servers of the GSD installation. It does not use a workflow or browser server that the project configures itself. In a trusted project, a chat outside a phase still does, and so do automatic steps that run with the chat options, such as quick tasks and parallel task runs.

In a project that you have not trusted, a chat with Claude Code and these automatic steps start with your own Claude Code settings only:

- The project's Claude Code settings, hooks, MCP servers and skills are off. Your own MCP servers and claude.ai connectors are off too. The workflow and browser servers of the GSD installation stay.
- GSD can still put project instructions from `AGENTS.md` or `CLAUDE.md` into the prompt, even after a no.
- "Always Allow" counts only for the tool that GSD asks about, at most for this session, and is not saved.
- GSD does not write `.mcp.json` or `.claude/settings.local.json` into the project. `/gsd mcp init` still does.
- When an organisation manages the MCP servers of the computer with a `managed-mcp.json` file, Claude Code does not start, and GSD says why. In a GSD phase it does not start there with a yes either: choose another provider with `/gsd model`.

GSD shows this once. To trust the project, answer `/trust` in a terminal and start `gsd` again. For one run, put the flag before the command: `gsd --approve`, or `gsd --approve headless status`. Project text that the model reads, and commands that it runs, are not limited by this.

### Supported transports

| Transport | Config shape | Use when |
|-----------|--------------|----------|
| `stdio` | `command` + optional `args`, `env`, `cwd` | Launching a local MCP server process |
| `http` | `url` | Connecting to an already-running MCP server over HTTP |

### Example: stdio server

```json
{
  "mcpServers": {
    "my-server": {
      "type": "stdio",
      "command": "/absolute/path/to/python3",
      "args": ["/absolute/path/to/server.py"],
      "env": {
        "API_URL": "http://localhost:8000"
      }
    }
  }
}
```

### Example: gsd-browser MCP server

Use `gsd-browser` when GSD or an external MCP client needs deterministic browser automation, versioned element refs, assertions, screenshots, visual diffs, recordings, or a live human takeover viewer.

GSD Pi Providers such as Codex and non-Claude harnesses do not need an external
MCP entry to use browser automation. Browser-facing projects prefer the managed
`@opengsd/gsd-browser` engine when it is available and starts cleanly, then fall
back to Playwright; non-browser-facing projects use Playwright unless you force
the managed engine. The easiest way to write the external MCP entry is:

```bash
/gsd mcp init
```

If you prefer to maintain the MCP entry manually, add:

```json
{
  "mcpServers": {
    "gsd-browser": {
      "command": "gsd-browser",
      "args": ["mcp", "--session", "gsd-my-project", "--identity-scope", "project", "--identity-key", "my-project", "--identity-project", "my-project"]
    }
  }
}
```

`--identity-key` and `--identity-project` are stable project identifiers (not filesystem paths) — they may not contain path separators.

Set `GSD_BROWSER_MCP_EXTRA_ARGS` to forward extra flags to the launched `gsd-browser` daemon without hand-editing `.mcp.json` args. It accepts a plain command-line string (`--stealth --browser-path /usr/bin/chromium`) or a JSON array (`["--stealth"]`), and the flags are appended after the managed session/identity flags for both the MCP server entry and the daemon-start warm-up. Use this in environments where Chrome needs extra launch flags — for example, containers with unprivileged user namespaces disabled (Ubuntu 23.10+, many CI runners), where Chrome's sandbox refuses to start; there, `GSD_BROWSER_MCP_EXTRA_ARGS=--stealth` supplies Chrome's `--no-sandbox`.

Keep this in `.gsd/mcp.json` when browser paths, vault settings, or session state are machine-local. Use `.mcp.json` only when the team should share the same server entry. Set `GSD_BROWSER_MCP_ENABLED=0` only to skip writing the external MCP entry; it does not disable Pi browser tools. Browser-facing projects automatically prefer the managed `gsd-browser` engine when it is available and starts cleanly, falling back to Playwright otherwise. Use `GSD_BROWSER_ENGINE=gsd-browser` to force the managed engine, `GSD_BROWSER_ENGINE=playwright` (or `legacy`) to force the Playwright engine, or `GSD_BROWSER_ENGINE=off` to disable Pi browser tools.

### Example: HTTP server

```json
{
  "mcpServers": {
    "my-http-server": {
      "url": "http://localhost:8080/mcp"
    }
  }
}
```

### Verifying a server

After adding config, verify it from a GSD session:

```text
mcp_servers
mcp_discover(server="my-server")
mcp_call(server="my-server", tool="<tool_name>", args={...})
```

Recommended verification order:

1. `mcp_servers` — confirms GSD can see the config file and parse the server entry
2. `mcp_discover` — confirms the server process starts and responds to `tools/list`
3. `mcp_call` — confirms at least one real tool invocation works

The first `mcp_discover` or `mcp_call` for a `stdio` server asks you to approve it. GSD saves the approval for this project folder in `~/.gsd/mcp-stdio-trust.json` (or `$GSD_HOME/mcp-stdio-trust.json`); delete an entry there to be asked again. The approval covers the command, arguments, working folder and environment entries of the server; if one of them changes, GSD asks again. Headless runs, with or without `--supervised`, and connection tests (`/gsd mcp test`, `/gsd mcp discover`, `/gsd mcp status`, web settings) use only servers you approved, so approve each server once first: in a terminal session, or in the chat of the web interface. `/gsd mcp status` shows other servers as "not approved". Connection tests need no approval for the servers GSD sets up itself.

An HTTP server from `.mcp.json` or `.gsd/mcp.json` follows the same rule: GSD contacts it only after you approved it once in a terminal session or in the chat of the web interface. The question shows the scheme, host and port, the names of your environment variables that are sent, the header names, and the config file. Values are not shown. The approval covers the address, the headers and the `oauth` entry as they are written in the file; if one of them changes, GSD asks again. HTTP servers in your own `~/.gsd/mcp.json` need no approval.

In a run that cannot ask and has no saved approvals, there is no way to approve a `stdio` server that you configured or an HTTP server from a project file: this is so in CI with a new GSD home, in headless auto mode with `git.isolation: worktree`, and in parallel workers. An HTTP server in your own `~/.gsd/mcp.json` needs no approval, so it works there too.

### Notes

- Use absolute paths for local executables and scripts when possible.
- For `stdio` servers, prefer setting required environment variables directly in the MCP config instead of relying on an interactive shell profile.
- GSD and `gsd-mcp-server` both hydrate supported model and tool keys saved in `~/.gsd/agent/auth.json`, so MCP configs can safely reference them through `${ENV_VAR}` placeholders without committing raw credentials.
- MCP server runtime variables such as `GSD_WORKFLOW_EXECUTORS_MODULE`, `GSD_WORKFLOW_WRITE_GATE_MODULE`, `GSD_WORKFLOW_PROJECT_ROOT`, `GSD_CLI_PATH`, `NODE_OPTIONS`, `NODE_PATH`, `PATH`, `LD_PRELOAD`, and `DYLD_INSERT_LIBRARIES` cannot be set through `secure_env_collect`; configure them explicitly in the operator environment or MCP config.
- When `secure_env_collect` writes to a local dotenv file, the accepted keys are also hydrated into the current MCP server process. When it pushes to Vercel or Convex, the values are sent to the remote destination only and are not added to `process.env`.
- If a server is team-shared and safe to commit, `.mcp.json` is usually the better home.
- If a server depends on machine-local paths, personal services, or local-only secrets, prefer `.gsd/mcp.json`.
- For the built-in `gsd-workflow` server, set `GSD_WORKFLOW_PROJECT_ROOT` to the canonical project root when launching from a worktree or wrapper. When it is set, the packaged server accepts that project folder and its resolved `.gsd` folder, also if `.gsd` is outside the project; it is also the key in the per-project stale-process registry at `$GSD_HOME/mcp-instances.json`. GSD always sets it in the server entries that it creates. In a hand-written MCP config, set it yourself to the absolute project path; without it, the server does not limit project folders.
- The packaged `gsd-workflow` MCP server exposes canonical workflow tool names by default. Set `GSD_MCP_ADVERTISE_ALIASES=1` only for clients that still call legacy alias names. Native in-process GSD tools use `GSD_ADVERTISE_TOOL_ALIASES=1` instead.
- Custom clients calling `gsd_plan_milestone`, `gsd_plan_slice`, `gsd_plan_task`, `gsd_replan_slice`, `gsd_replan_task`, `gsd_reassess_roadmap`, `gsd_decision_save` (alias `gsd_save_decision`), `gsd_requirement_save`, `gsd_requirement_update`, `gsd_save_gate_result`, `gsd_rework_brief_save`, `gsd_capture_thought`, `gsd_summary_save` (alias `gsd_save_summary`), `gsd_uat_result_save`, or `gsd_task_recovery_resume` must send a nonblank private `_meta["io.opengsd/idempotency-key"]` value and reuse it for retries. This is transport metadata, not a public tool parameter; missing identity fails before mutation.
- Claude Code sessions that require GSD workflow tools are fail-closed: GSD preflights the same inline `mcpServers.gsd-workflow` entry passed to the Claude SDK, and if `gsd-workflow` is absent, still pending, failed, disabled, missing required tools at startup, or cannot be probed, GSD aborts the unit before the first model turn and retries instead of allowing tool calls against an incomplete surface. Timeout diagnostics include the last MCP probe error when available.

### Per-Model MCP Filtering

Small-context models (e.g. Claude Haiku) suffer prompt-size blowouts when every available MCP server is announced to them. A subagent that only needs `gsd-workflow` does not need the 28 other servers in the prompt. GSD lets you restrict, per model, which MCP servers are exposed to the SDK by configuring `claude_code_mcp.per_model` in `.gsd/PREFERENCES.md`.

#### YAML shape

The block lives in the YAML frontmatter of `.gsd/PREFERENCES.md` under `claude_code_mcp.per_model`. Each key is a **model-ID prefix**; each value has optional `allowed_servers` and `blocked_servers` arrays of MCP server names:

```yaml
claude_code_mcp:
  per_model:
    <model-prefix>:
      allowed_servers: [server-a, server-b]
      blocked_servers: [server-c]
```

Both fields are optional. A model with no matching prefix gets the unfiltered set.

#### Longest-prefix-wins matching

Keys are matched against the active model ID by prefix; when multiple keys match, the **longest matching prefix wins** (longest-prefix-wins). This lets you set a coarse default for a model family and override it for a specific variant without tracking every date-stamped ID:

| Model ID at runtime           | Keys configured                       | Winner             |
|-------------------------------|---------------------------------------|--------------------|
| `claude-haiku-4-5-20251001`   | `claude-haiku`, `claude-haiku-4-5`    | `claude-haiku-4-5` |
| `claude-haiku-3-5-20241022`   | `claude-haiku`, `claude-haiku-4-5`    | `claude-haiku`     |
| `claude-sonnet-4-6-20250101`  | `claude-haiku`                        | (no match)         |

#### Resolution order: allowlist-first, blocklist-removes

When `allowed_servers` is present, only those servers (plus the implicit `gsd-workflow` allow described below) are exposed; everything else is blocked. `blocked_servers` then removes entries from the resulting set. On overlap, **the blocklist wins** — a server listed in both `allowed_servers` and `blocked_servers` is blocked.

| `allowed_servers` | `blocked_servers` | Effective exposure                                                |
|-------------------|-------------------|-------------------------------------------------------------------|
| absent / empty    | absent / empty    | All discovered servers exposed                                    |
| `[a, b]`          | absent / empty    | Only `a`, `b`, and `gsd-workflow`                                 |
| absent / empty    | `[c]`             | All discovered servers except `c`                                 |
| `[a, b]`          | `[b]`             | Only `a` and `gsd-workflow` (`b` removed by blocklist)            |

Blocking is implemented two ways depending on how the server arrives: user MCPs loaded by the SDK from `.mcp.json` / `.claude/settings.json` are blocked via `disallowedTools` patterns (`mcp__<name>__*`); the `gsd-workflow` server, which GSD controls directly, is dropped from the `mcpServers` map when explicitly blocked.

#### `gsd-workflow` implicit allow

GSD's own workflow MCP server (`gsd-workflow`) is **always allowed**, even when not listed in `allowed_servers`, because the GSD engine itself depends on it. The only way to remove `gsd-workflow` from a model's exposure is to name it explicitly in `blocked_servers`. Do this only if you understand that auto-mode tooling on that model will stop working.

#### Worked example

A Haiku subagent that only needs `gsd-workflow` and a single search MCP, and a Sonnet model that has everything except a noisy analytics server:

```yaml
claude_code_mcp:
  per_model:
    claude-haiku-4-5:
      allowed_servers:
        - google-search
      # gsd-workflow is allowed implicitly; no need to list it.
    claude-sonnet-4-6:
      blocked_servers:
        - analytics-noisy
```

With this configuration, a Haiku-4-5 subagent sees only `gsd-workflow` and `google-search` regardless of how many servers `.mcp.json` defines; a Sonnet-4-6 session sees every discovered server except `analytics-noisy`. Other models match no prefix and are unaffected.

## Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `GSD_HOME` | `~/.gsd` | Global GSD directory. All paths derive from this unless individually overridden. Affects preferences, skills, sessions, and per-project state. |
| `GSD_CMUX_VAULT` | (unset/use preferences) | Optional override for `cmux.vault`: `0` forces off, `1` enables only while the `cmux.enabled` master switch is on. Configure normally via `/gsd cmux vault on/off` or `/gsd prefs` → Integrations. Requires explicit cmux agent configuration; see [cmux Vault setup](commands.md#optional-cmux-vault-bridge). |
| `GSD_CMUX_RESUME` | (unset/use preferences) | Optional override for `cmux.resume`: `0` forces automatic restore off, `1` permits it while the `cmux.enabled` master switch is on. Configure via `/gsd cmux resume on/off` or `/gsd prefs` → Integrations. cmux's [trusted-command policy](https://cmux.com/docs/session-restore.md) still gates automatic execution. |
| `GSD_CMUX_VAULT_EXTERNAL_BRIDGE` | (unset) | Set to `1` when another integration owns Vault lifecycle registration; suppresses Vault metadata publication only. The independent `cmux.resume` setting remains available. |
| `GSD_PROJECT_ID` | (auto-hash) | Override the automatic project identity hash. Per-project state goes to `$GSD_HOME/projects/<GSD_PROJECT_ID>/` instead of the computed hash. Useful for CI/CD or sharing state across clones of the same repo. |
| `GSD_STATE_DIR` | `$GSD_HOME` | Per-project state root. Controls where `projects/<repo-hash>/` directories are created. Takes precedence over `GSD_HOME` for project state. |
| `GSD_CODING_AGENT_DIR` | `$GSD_HOME/agent` | Agent directory containing managed resources, extensions, and auth. Takes precedence over `GSD_HOME` for agent paths. |
| `GSD_AUTHORITY_CUTOVER` | (unset) | Set to literal `0` to stop GSD from running the one-time lifecycle backfill and Authority Epoch cutover when it opens a database made by an older GSD. Unset, GSD writes a verified backup and runs both on the first open. The opt-out is kept for one release. It does not undo a cutover. See [`/gsd db adopt`](commands.md). |
| `GSD_WORKFLOW_PROJECT_ROOT` | (unset, no folder limit) | Canonical project root for the packaged `gsd-workflow` MCP server. When it is set, the tools accept a project path only if, after it is resolved, it is in one of two folder trees: that project folder or its resolved `.gsd` folder. The `.gsd` folder may be outside the project (external worktrees). When it is unset or blank, there is no such limit. A workflow tool call without `projectDir` starts at the server's current working directory. The root is also the stale-process registry key in `$GSD_HOME/mcp-instances.json`, which defaults to the current working directory. GSD always sets it in the server entries that it creates. |
| `GSD_WORKFLOW_EXECUTORS_MODULE` | auto-discovered when possible | Optional absolute path or `file:` URL for the shared workflow executor module used by `gsd-workflow` mutation tools. |
| `GSD_WORKFLOW_WRITE_GATE_MODULE` | auto-discovered when possible | Optional absolute path or `file:` URL for the shared write-gate module used by `gsd-workflow` mutation tools. |
| `GSD_MCP_ADVERTISE_ALIASES` | (unset) | Set to literal `1` to include legacy workflow aliases in the packaged `gsd-workflow` MCP server's `tools/list`. Unset keeps the MCP surface canonical-only to avoid duplicate schemas. |
| `GSD_MCP_HIDE_ALIASES` | (unset) | Legacy force-hide switch. Set to literal `1` to keep packaged MCP aliases hidden even when `GSD_MCP_ADVERTISE_ALIASES=1`. |
| `GSD_ADVERTISE_TOOL_ALIASES` | (unset) | Set to literal `1` to register legacy workflow aliases on the native in-process GSD tool surface, including `gsd --mode mcp`. This does not affect `gsd-workflow`; use `GSD_MCP_ADVERTISE_ALIASES` for the packaged MCP server. |
| `GSD_CURSOR_DISABLE` | (unset) | Set to literal `1` to disable the bundled `cursor-agent` model provider. |
| `GSD_CURSOR_DEBUG` | (unset) | Set to any value to print Cursor Agent readiness probe diagnostics to stderr. |
| `CURSOR_AGENT_BIN` | `cursor-agent` | Optional command or absolute path for the Cursor Agent CLI when it is not on `PATH`. |
| `CURSOR_API_KEY` | (none) | Auth signal for the `cursor-agent` provider. GSD still requires the local `cursor-agent` CLI because requests run through the CLI. |
| `GSD_ALLOWED_COMMAND_PREFIXES` | (built-in list) | Comma-separated command prefixes allowed for `!command` value resolution. Overrides `allowedCommandPrefixes` in settings.json. See [Custom Models — Command Allowlist](custom-models.md#command-allowlist). |
| `GSD_FETCH_ALLOWED_URLS` | (none) | Comma-separated hostnames exempted from `fetch_page` URL blocking. Overrides `fetchAllowedUrls` in settings.json. See [URL Blocking](#url-blocking-fetch_page). |
| `GSD_WEB_AUTH_TOKEN` | generated by `gsd --web` unless auth is disabled | Local web bearer token required on `/api/*` requests. |
| `GSD_WEB_HOST` | `127.0.0.1` | Web server host used for local origin checks. Usually set by `gsd --web --host`. |
| `GSD_WEB_PORT` | `3000` | Web server port used for local origin checks. Usually set by `gsd --web --port`. |
| `GSD_WEB_ALLOWED_ORIGINS` | (none) | Comma-separated extra origins allowed by the local web bearer-token proxy. Usually set by `gsd --web --allowed-origins`. |
| `GSD_WEB_PROJECT_CWD` | — | Default local project path for `gsd --web` when `?project=` is not specified. |
| `GSD_WEB_NO_AUTH` | (unset) | Set to `1` to disable the built-in web bearer token gate on loopback hosts. Non-loopback hosts are refused unless `GSD_WEB_ALLOW_UNAUTHENTICATED_LAN=1` is also set. |
| `GSD_WEB_ALLOW_UNAUTHENTICATED_LAN` | (unset) | Set to `1` to explicitly allow unauthenticated web mode on non-loopback hosts. This exposes terminal and file APIs unless trusted external access control is in place. |
| `SCREENSHOT_MAX_WIDTH` | `1568` | Maximum width, in pixels, for inline image payloads returned by `browser_screenshot` and `mac_screenshot`. Oversized screenshots are downscaled with aspect ratio preserved. Set to `0` to disable the width cap and return raw width. |
| `SCREENSHOT_MAX_HEIGHT` | `8000` | Maximum height, in pixels, for inline image payloads returned by `browser_screenshot` and `mac_screenshot`. Oversized screenshots are downscaled with aspect ratio preserved. Set to `0` to disable the height cap and return raw height. |
| `PI_DISABLE_SYNC_OUTPUT` | (unset) | Set to literal `1` to disable synchronized terminal output mode in the TUI on non-Windows platforms. By default synchronized output is enabled on macOS/Linux and always disabled on Windows. |
| `PI_TUI_MOUSE` | (unset) | Set to literal `1` to enable terminal mouse reporting for TUI clicks and wheel events. Native drag selection is preserved by default; when mouse reporting is enabled, most terminals require Shift+drag to select text. |
| `PI_TOKEN_TELEMETRY` | (unset) | Set to literal `1` to emit opt-in per-call token telemetry as JSONL on stderr. Other values are ignored. |
| `GSD_TOOL_LOOP_GUARD_ENABLED` | (from preferences) | Master switch for the tool-call loop guard. `true`/`false`. Overrides `tool_call_loop_guard.enabled`. |
| `GSD_TOOL_LOOP_IDENTICAL_MAX` | (from preferences) | Max consecutive identical-args calls before the guard trips. Overrides `tool_call_loop_guard.identical_args.max_consecutive_calls`. |
| `GSD_TOOL_LOOP_REPEATED_DEFAULT_CAP` | (from preferences) | Per-turn per-tool cap for ordinary tools. Overrides `tool_call_loop_guard.repeated_tool.default_cap`. |
| `GSD_TOOL_LOOP_REPEATED_REPEATABLE_CAP` | (from preferences) | Per-turn per-tool cap for inherently repeatable tools. Overrides `tool_call_loop_guard.repeated_tool.repeatable_cap`. |
| `GSD_TOOL_LOOP_EXEMPT_TOOLS` | (from preferences) | Comma-separated tool names exempted from the per-tool cap. Added to the built-in exempt defaults and any `tool_call_loop_guard.repeated_tool.exempt_tools`. |

How to set `GSD_WEB_ALLOW_UNAUTHENTICATED_LAN` (copy-paste for each OS family):

```bash
# POSIX shell (bash, zsh)
export GSD_WEB_ALLOW_UNAUTHENTICATED_LAN=1
gsd --web --host 0.0.0.0 --no-auth
```

```powershell
# PowerShell
$env:GSD_WEB_ALLOW_UNAUTHENTICATED_LAN="1"
gsd --web --host 0.0.0.0 --no-auth
```

```bat
REM CMD
set GSD_WEB_ALLOW_UNAUTHENTICATED_LAN=1
gsd --web --host 0.0.0.0 --no-auth
```

### Developer and test environment variables

These are for contributors debugging locally or running specific test tiers — not for normal use. See [CONTRIBUTING.md](../../CONTRIBUTING.md).

| Variable | Scope | Description |
|----------|-------|-------------|
| `GSD_DEBUG` | dev | Set to `1` to enable verbose diagnostic tracing (`debugLog`) across the CLI and extensions. |
| `GSD_STARTUP_TIMING` | dev | Set to `1` to print startup phase timings from the loader (alias of `PI_TIMING`). |
| `GSD_TEST_CLONE_MARKETPLACES` | test | Set to `1` to enable clone-based marketplace fixtures used by `pnpm run test:marketplace`. |
| `GSD_LIVE_TESTS` | test | Set to `1` (done automatically by `pnpm run test:live`) to run live provider/network tests. |
| `GSD_SMOKE_BINARY` | test | Path to the built binary the smoke/e2e suite should exercise (e.g. `dist/loader.js`). |

### Token Telemetry

Set `PI_TOKEN_TELEMETRY=1` when you need raw per-call token and cache data for cost analysis or prompt-cache tuning. The stream is off by default and writes to stderr, so stdout remains available for the TUI or for headless `--json` events.

```bash
# Capture telemetry separately from headless JSONL events
# (auto mode needs your yes for the project, see Project trust)
PI_TOKEN_TELEMETRY=1 gsd headless --json auto \
  > gsd-events.jsonl \
  2> token-telemetry.jsonl

# Capture telemetry from an interactive session
PI_TOKEN_TELEMETRY=1 gsd 2> token-telemetry.jsonl
```

Each line is one JSON object with this shape:

| Field | Description |
|-------|-------------|
| `ts` | Assistant message timestamp in milliseconds since Unix epoch. |
| `model` | Model identifier used for the call. |
| `stopReason` | Provider stop reason recorded for the assistant message, such as `stop` or `error`. |
| `input` | Input tokens reported for the call, excluding tokens served from prompt cache. |
| `output` | Output tokens reported for the call. |
| `cacheRead` | Input tokens read from prompt cache. |
| `cacheWrite` | Input tokens written to prompt cache. |
| `costTotal` | Provider total cost from the model registry. This is `0` when no rate is known for the model. |
| `cacheHitRatio` | `cacheRead / (cacheRead + input)`. This is `0` when both values are zero and `1` for a full cache hit. |

Telemetry is emitted per assistant API attempt, not per user turn. If a provider call records an error and auto-retry runs, the failed attempt can produce a line with `stopReason: "error"`, and each retry attempt that reaches an assistant message produces its own line. Keep all lines for billed-attempt accounting; group with session logs or timestamps downstream if you need a deduplicated final-response view.

### Ollama

| Variable | Default | Description |
|----------|---------|-------------|
| `OLLAMA_HOST` | `http://localhost:11434` | Ollama server URL. A bare `host:port` value is treated as `http://host:port`. |
| `OLLAMA_API_KEY` | (none) | Bearer token for remote or cloud Ollama endpoints. Local Ollama ignores this header. |
| `OLLAMA_PROBE_TIMEOUT_MS` | `1500` | Startup health-check timeout in milliseconds. Unset, empty, non-numeric, zero, or negative values fall back to the default. Values above `2147483647` ms are capped to Node.js's maximum timer delay. |
| `OLLAMA_REQUEST_TIMEOUT_MS` | `10000` | Per-request REST timeout in milliseconds. Unset, empty, non-numeric, zero, or negative values fall back to the default. Values above `2147483647` ms are capped to Node.js's maximum timer delay. |

## All Settings

### `models`

Per-phase model selection. Each key accepts a model string or an object with fallbacks.

```yaml
models:
  research: claude-sonnet-4-6
  planning:
    model: claude-opus-4-6
    fallbacks:
      - openrouter/z-ai/glm-5
  execution: claude-sonnet-4-6
  execution_simple: claude-haiku-5-5
  completion: claude-sonnet-4-6
  subagent: claude-sonnet-4-6
```

**Phases:** `research`, `planning`, `discuss`, `execution`, `execution_simple`, `completion`, `validation`, `subagent`, `uat`

- `execution_simple` — used for tasks classified as "simple" by the [complexity router](./token-optimization.md#complexity-based-task-routing)
- `subagent` — model for delegated subagent tasks (scout, researcher, worker)
- Provider targeting: use `provider/model` format (e.g., `bedrock/claude-sonnet-4-6`) or the `provider` field in object format
- Omit a key to use whatever model is currently active

### Custom Model Definitions (`models.json`)

Define custom models and providers in `~/.gsd/agent/models.json`. This lets you add models not included in the default registry — useful for self-hosted endpoints (Ollama, vLLM, LM Studio), fine-tuned models, proxies, or new provider releases.

GSD resolves models.json with fallback logic:

1. `~/.gsd/agent/models.json` — primary (GSD)
2. `~/.pi/agent/models.json` — fallback (Pi)
3. If neither exists, creates `~/.gsd/agent/models.json`

**Quick example for local models (Ollama):**

```json
{
  "providers": {
    "ollama": {
      "baseUrl": "http://localhost:11434/v1",
      "api": "openai-completions",
      "apiKey": "ollama",
      "models": [
        { "id": "llama3.1:8b" },
        { "id": "qwen2.5-coder:7b" }
      ]
    }
  }
}
```

The file reloads each time you open `/model` — no restart needed.

For full documentation including provider configuration, model overrides, OpenAI compatibility settings, and advanced examples, see the [Custom Models Guide](./custom-models.md).

**With fallbacks:**

```yaml
models:
  planning:
    model: claude-opus-4-6
    fallbacks:
      - openrouter/z-ai/glm-5
      - openrouter/moonshotai/kimi-k2.5
    provider: bedrock    # optional: target a specific provider
```

When a provider is unavailable or rate limited, GSD automatically tries the next model in the `fallbacks` list.

When a provider reports an exhausted quota, credit balance, or spending limit, auto mode waits for session retries to finish. For HTTP 429, the default is four requests to the current model (one initial request and three retries).

If the billing error persists, GSD prefers listed models at other providers. It can try another listed model at the same provider when no other provider is available. A temporary server error elsewhere does not send the step back to a provider that reported a billing limit. GSD names the affected provider and the model it selects. It selects each provider and model pair at most once per step and pauses with the billing error when no eligible model remains.

A post-unit hook with its own model tries that model and its listed fallbacks. If none resolves to an available model, the hook pauses before sending its prompt. GSD does not add the session model to the hook’s list. In an automatic run, a model pinned with `/gsd model` takes precedence over the hook’s list.

A name such as `openai/gpt-6.1-sol` stays with OpenAI, also when OpenAI is unavailable. To use OpenRouter, write `openrouter/` in front: `openrouter/openai/gpt-6.1-sol`.

When a provider rejects a sign-in or GSD cannot renew it, GSD tries the next model you listed for that step at another provider. This also happens when the sign-in service cannot be reached. The next model can be a paid one.

For the rest of that run, recovery stays on the written routes even after a different error. It skips providers whose sign-in failed and excludes profile defaults and the session fallback. A bare model name must match exactly one available provider.

GSD does not substitute a saved key or an environment key from the same provider. If no listed alternative qualifies, GSD pauses. A 403 permission error or an unrecognized sign-in error also pauses the run. Use `/login` to restore access.

### Community Provider Extensions

For providers not built into GSD, community extensions can add full provider support with proper model definitions, thinking format configuration, and interactive API key setup.

| Extension | Provider | Models | Install |
|-----------|----------|--------|---------|
| [`pi-dashscope`](https://www.npmjs.com/package/pi-dashscope) | Alibaba DashScope (ModelStudio) | Qwen3, GLM-5, MiniMax M2.5, Kimi K2.5 | `gsd install npm:pi-dashscope` |

Community extensions are recommended over the built-in `alibaba-coding-plan` provider for DashScope models — they use the correct OpenAI-compatible endpoint and include per-model compatibility flags for thinking mode.

### `token_profile`

Coordinates model selection, phase skipping, and context compression. See [Token Optimization](./token-optimization.md).

Values: `budget`, `balanced` (default), `quality`

| Profile | Behavior |
|---------|----------|
| `budget` | Skips research + reassessment phases, uses cheaper models |
| `balanced` | Default behavior — all phases run, standard model selection |
| `quality` | All phases run, prefers higher-quality models |

### `phases`

Fine-grained control over which phases run in auto mode:

```yaml
phases:
  skip_research: false        # skip milestone-level research
  skip_reassess: false        # skip roadmap reassessment after each slice
  skip_slice_research: true   # skip per-slice research
  reassess_after_slice: true  # enable roadmap reassessment after each slice (required for reassessment)
  require_slice_discussion: false  # pause auto-mode before each slice for discussion
```

These are usually set automatically by `token_profile`, but can be overridden explicitly.

> **Note:** Roadmap reassessment requires `reassess_after_slice: true` to be set explicitly. Without it, reassessment is skipped regardless of `skip_reassess`.

### `planning_depth`

Controls how much discovery runs before milestone-level planning.

```yaml
planning_depth: deep
```

| Value | Behavior |
|-------|----------|
| `light` | Default. Uses the normal milestone discussion flow that writes milestone context and roadmap artifacts. |
| `deep` | Runs staged project discovery first: workflow preferences, `.gsd/PROJECT.md`, `.gsd/REQUIREMENTS.md`, and optional project research before milestone planning. |

Enable deep mode for the current project with `/gsd new-project --deep` or `/gsd new-milestone --deep`; both write `planning_depth: deep` to `.gsd/PREFERENCES.md`. You can also set it manually in project or global preferences.

In deep mode, the research decision (`research` or `skip`) is recorded in the database with `gsd_research_decision_save`. Ask for research during the project or requirements discussion to record `research`; no decision means `skip`, and a `.gsd/runtime/research-decision.json` file from an older version is not read. A `research` decision dispatches `research-project`, which writes `.gsd/research/STACK.md`, `FEATURES.md`, `ARCHITECTURE.md`, and `PITFALLS.md`; a `skip` decision proceeds directly to milestone work.

### `workspace`

Declares repository targets for project or parent workspaces. `plan-slice` validates `targetRepositories` against these IDs and scopes task file/input/output paths to the selected repository roots.

```yaml
workspace:
  mode: parent   # "project" or "parent"
  repositories:
    frontend:
      path: frontend
      role: ui
      verification:
        - npm run test
      commit_policy: auto   # "auto" or "skip"
    backend:
      path: backend
```

- `workspace.mode`: `project` (single-repo default) or `parent` (multi-repo workspace rooted at the current project). In `parent` mode, at least one repository must be declared under `workspace.repositories` or the setting is rejected.
- `workspace.repositories.<id>.path`: required repository path (relative or absolute).
- `workspace.repositories.<id>.role`: optional label used for planning/reporting context.
- `workspace.repositories.<id>.verification`: optional default verification commands for that repository.
- `workspace.repositories.<id>.commit_policy`: optional per-repository auto-commit policy (`auto` or `skip`).
- Omitted slice/task `targetRepositories` default to `["project"]` in `project` mode, and to the declared child repository IDs in `parent` mode.
- In parent workspaces, `gsd_plan_slice.targetRepositories` sets a slice-wide default and `gsd_plan_task.targetRepositories` records the repository IDs an individual task touches. Use only declared repository IDs, plus the implicit `project` ID; omit these fields in single-repo projects.
- In parent mode with declared child repositories, `/gsd codebase generate` and automatic `CODEBASE.md` refreshes include the implicit `project` repository plus each child repository, using workspace-relative paths and repo-labeled sections.

### `reactive_execution`

Controls automatic parallel task dispatch inside a slice. This is enabled by default and only dispatches when the planned inputs and expected output on the task rows produce a non-ambiguous graph with enough ready, non-conflicting tasks. A task that has a lifecycle row (every task that `gsd_plan_slice` plans) is not put in a parallel batch; see [Reactive Task Execution](./auto-mode.md#reactive-task-execution).

```yaml
reactive_execution:
  enabled: false    # opt out; omit this block to keep default-on behavior
```

Defaults and tuning:

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | boolean | `true` | Set to `false` to force sequential task execution. Set to `true` explicitly to use the lower two-ready-task threshold. |
| `max_parallel` | number | `2` | Maximum tasks to dispatch in one reactive batch. Valid range: `1`-`8`. |
| `isolation_mode` | string | `same-tree` | Execution isolation mode. `same-tree` is currently the only supported value. |
| `subagent_model` | string | `models.subagent` fallback | Optional model override for reactive task subagents. |

When `enabled` is omitted, reactive execution uses the default-on safety threshold of three ready tasks before it attempts a parallel batch. When `enabled: true` is set explicitly, GSD uses the earlier opt-in threshold of two ready tasks.

### `taskIsolation`

Controls optional filesystem isolation for explicit subagent tool calls that set `isolated: true`. This is a global `~/.gsd/agent/settings.json` setting.

```json
{
  "taskIsolation": {
    "mode": "worktree"
  }
}
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `mode` | string | none | `"worktree"` creates a temporary detached git worktree for the child task. `"fuse-overlay"` uses `fuse-overlayfs` on Linux when installed and falls back to `worktree`. Any other value disables subagent filesystem isolation. |

See [Subagents](./subagents.md#filesystem-isolation) for invocation, merge, and recovery behavior.

### `skill_discovery`

Controls how GSD finds and applies skills during auto mode.

| Value | Behavior |
|-------|----------|
| `auto` | Skills found and applied automatically |
| `suggest` | Skills identified during research but not auto-installed (default) |
| `off` | Skill discovery disabled |

### `auto_supervisor`

Timeout thresholds for auto mode supervision:

```yaml
auto_supervisor:
  model: claude-sonnet-4-6    # optional: model for supervisor (defaults to active model)
  soft_timeout_minutes: 20    # warn LLM to wrap up
  idle_timeout_minutes: 10    # detect stalls
  hard_timeout_minutes: 30    # pause auto mode
  stalled_tool_timeout_minutes: 5  # recover a tool that hangs mid-call (default: 5)
  global_idle_timeout_minutes: 0   # notify when no unit is in flight this long (default: 0 = off)
```

Long-running coordination tools (`subagent` and its `Task` alias) and bounded execution
tools (`gsd_exec`, `gsd_uat_exec`, `async_bash`, `await_job`, and `bg_shell`) are exempt
from `stalled_tool_timeout_minutes`, including their MCP-prefixed names. These calls
can legitimately outlast the stalled-tool budget. Execution tools retain their own
limits: `gsd_exec` and `gsd_uat_exec` use the 600-second exec sandbox clamp;
`async_bash` returns a job ID immediately; `await_job` has its own wait timeout;
and `bg_shell` has bounded per-action timeouts. All exempt tools remain subject to
`hard_timeout_minutes` and do not re-arm that timeout. Other non-interactive tools
remain subject to the stalled-tool budget.

`global_idle_timeout_minutes` (#2373) watches the whole session rather than a unit:
if auto mode is active but no unit has been in flight for this many minutes, it
emits one notification per idle period. It is notification-only — nothing is
dispatched, retried, or changed. The default `0` disables it.

### `min_request_interval_ms`

Minimum milliseconds between auto-mode LLM request dispatches. Use this to proactively slow auto-mode on rate-limited providers and reduce 429 errors. Set to `0` to disable.

```yaml
min_request_interval_ms: 1000   # wait at least 1 second between LLM requests
```

Default: `0` (disabled)

### `budget_ceiling`

Maximum USD to spend during auto mode. No `$` sign — just the number.

```yaml
budget_ceiling: 50.00
```

### `budget_enforcement`

How the budget ceiling is enforced:

| Value | Behavior |
|-------|----------|
| `warn` | Log a warning but continue |
| `pause` | Pause auto mode (default when ceiling is set) |
| `halt` | Stop auto mode entirely |

### `context_pause_threshold`

Context window usage percentage (0-100) at which auto mode pauses for checkpointing. Set to `0` to disable.

```yaml
context_pause_threshold: 80   # pause at 80% context usage
```

Default: `0` (disabled)

### `tool_call_loop_guard`

Tunes the tool-call loop guard, which stops a model from repeating tool calls within a single turn. The guard runs three checks. You can tune the first two independently.

- **Identical-args guard** — blocks a streak of calls to the same tool with identical arguments. Catches real infinite loops; usually keep enabled.
- **Repeated-tool-name cap** — caps repeated calls to a tool name regardless of arguments. Successful file mutations, shell calls, and `gsd_requirement_save` calls count as progress and decay the per-tool count; failed calls do not. Catches improvisation loops while allowing productive automation, and is tunable or disableable on its own.
- **Repeated refusals** — in auto mode, GSD pauses when three responses request the same forbidden tool or missing workflow tool without progress. Multiple requests in one response count once. Successful edits and shell commands reset the count, even if the command only reads files. A `read` call does not. Run `/gsd auto` to try again, or `/gsd next` in step mode. If it happens again, report it. The threshold is fixed and only the master switch disables this check.

Outside auto mode, GSD counts each tool call once per response, and only if it refuses every call in that response. The turn ends at a fixed limit of three refusals of the same tool and arguments, or four if a message is queued at the third refusal. A new user message or any result other than a GSD refusal resets the counts.

```yaml
tool_call_loop_guard:
  enabled: true                    # master switch for all three checks (default: true)
  identical_args:
    enabled: true                  # default: true
    max_consecutive_calls: 4       # default: 4
  repeated_tool:
    enabled: true                  # default: true
    default_cap: 6                 # default: 6
    repeatable_cap: 15             # default: 15 (for inherently repeatable tools like bash/edit/gsd_exec)
    exempt_tools:                  # additive to built-in exempt defaults
      - ctx_execute
      - ctx_batch_execute
      - ctx_search
```

Omitted fields fall back to built-in defaults, so existing installs keep their current behavior. `exempt_tools` is merged with the built-in exempt set (the read-only navigation tools `find`, `glob`, `grep`, `ls`, `read`, `search_and_read` and the read-only workflow query tools `gsd_decision_get`, `gsd_decision_list`, `gsd_requirement_get`, `gsd_requirement_list`, `gsd_project_snapshot`, `gsd_milestone_status`, `gsd_journal_query`, `gsd_exec_search`, `gsd_resume`, `memory_query`/`gsd_memory_query`, `gsd_graph`/`gsd_memory_graph`) rather than replacing it. Every field can also be overridden with `GSD_TOOL_LOOP_*` environment variables (see [Environment Variables](#environment-variables)), which win over the preferences file. The first two checks apply to interactive sessions and `/gsd auto`. Their block messages name the active cap and the relevant config key.

### `uat_dispatch`

Enable automatic UAT (User Acceptance Test) runs after slice completion:

```yaml
uat_dispatch: true
```

When enabled, auto-mode runs UAT after slice completion. Non-PASS verdicts on closed slices do not hard-stop dispatch progression, so downstream remediation slices can continue, but automatic milestone closure is still gated on explicit UAT PASS sign-off for closed slices.

### Verification

Configure shell commands that run automatically after every task execution. Runnable failures can trigger auto-fix retries before advancing.

```yaml
verification_commands:
  - npm run lint
  - npm run test
verification_auto_fix: true       # auto-retry runnable failures (default: true)
verification_max_retries: 2       # max retry attempts (default: 2)
verification_timeout_ms: 120000   # host verification and verification-oriented gsd_exec default (default: 120000)
verification_source_exclude_paths: # git pathspecs skipped by source-revision hashing (default: [])
  - artifacts/**
  - fixtures/**
verification_reuse_exec_evidence: false # reuse the executor's gsd_exec run of the Task verify in host verification (default: false)
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `verification_commands` | string[] | `[]` | Simple executable commands to run after task execution |
| `verification_auto_fix` | boolean | `true` | Auto-retry runnable verification failures |
| `verification_max_retries` | number | `2` | Maximum auto-fix retry attempts for runnable failures |
| `verification_timeout_ms` | number | `120000` | Per-command host-verification timeout in milliseconds and the default timeout for verification-oriented `gsd_exec` workloads. Unset keeps the 120s host-verification default. A timeout is reported as `failureClass: timeout`, never as exit 127. |
| `verification_source_exclude_paths` | string[] | `[]` | Git pathspecs excluded from the verification source-revision snapshot. Each entry becomes a `:(exclude)` pathspec on the `git ls-files` passes, in addition to the built-in `.gsd/**` and `receipts/**` exclusions. Global and project lists merge additively — a project list adds to the global list and cannot clear it. Use for large non-evidence trees (historical test artifacts, committed fixtures) that would otherwise be re-hashed on every dispatch. Changes under excluded paths no longer invalidate recorded verification evidence, so exclude only trees verification evidence never depends on. |
| `verification_reuse_exec_evidence` | boolean | `false` | Let host verification reuse the executor's own `gsd_exec` run of a Task's Verify command instead of running it again. A run is reused only when it provably ran exactly as the gate runs it: same POSIX shell form with `pipefail`, same child environment (every variable and value), same rewrites, on the exact source revision under test, and inside `verification_timeout_ms`. Any divergence re-runs the command. With this on, Verify-command `gsd_exec` calls see the gate's environment (which may hold credentials) instead of the sandbox allowlist; every other call stays sandboxed. Windows (Git Bash and cmd) never reuses. |

For missing-command handling and the task-evidence exception, see [Auto Mode — Verification Enforcement](./auto-mode.md#verification-enforcement).

Verification commands must be simple executable commands. Shell piping (`|`) is supported, but logical OR (`||`) is rejected. GSD also rejects redirects (`>` and `<`), semicolons, backticks, and command substitution (`$(...)`) because verification is run as a controlled command list, not as an arbitrary shell program.

If your own prompts, hooks or extensions call the Bash tool, replace `timeout` in seconds with `timeout_ms` in milliseconds. For 30 seconds, pass `"timeout_ms": 30000`. This sets a limit for one command, independent of the headless `--timeout` flag.

For `gsd_exec`, verification-oriented workloads include builds, tests, linting, type checks, and verification commands. An explicit `context_mode.exec_timeout_ms` takes precedence over `verification_timeout_ms`; unrelated `gsd_exec` workloads keep the sandbox's 30-second default when `context_mode.exec_timeout_ms` is unset.

An explicit `timeout_ms` on a `gsd_exec` / `gsd_uat_exec` call, and `context_mode.exec_timeout_ms`, accept up to 3600000 ms (one hour), so a long verification command can run in the foreground inside the unit's process tree (bounded by the unit's `auto_supervisor.hard_timeout_minutes`). Note that when `gsd_exec` runs through the workflow MCP server, a silent call is still subject to that server's `GSD_MCP_WORKFLOW_TIMEOUT_MS` deadline for the steps around the command and to the MCP client's own limits (Claude Code ends a stdio MCP call that shows no result and no progress for 30 minutes).

For task-level `verify` commands (`taskPlanVerify`), GSD splits checks on newlines. `<item>...</item>` wrappers around commands are treated as separators, not shell syntax. `&&` chains stay within a single shell invocation, so commands such as `cd path && npm test` preserve directory context. If a task names verify commands but every one is rejected as shell-unsafe (unquoted redirects, `;`, `$(...)`, backticks), GSD does not fall back to preference or `package.json` checks; the task fails with a `task-plan-unsafe` discovery source. To repair old Verify data, use `gsd_replan_task` outside the current attempt, then resume with `/gsd next`.

Slice planning rejects a Verify field when the host would classify it as `task-plan-unsafe`. The pre-execution check also stops a field with at least one unsafe line and no runnable command, even when the field includes a label or prose. The host can still find runnable commands in fields that also contain labels or prose. Individual task planning also checks that the field reads as a shell command or a block of shell commands. For a rejected command chain, use the script path from the diagnostic. For example, name `./verify-T02.sh` in task T02’s description and `expectedOutput` so the task creates it, and set Verify to `sh ./verify-T02.sh`. Keep the chain together in the script so it preserves its working directory and exit status.

GSD runs these commands only in a project with a yes, also those of your global preferences. See [Commands Need Your Yes](./auto-mode.md#commands-need-your-yes).

When `verification_commands` is empty and no task-level `verify` command is available, GSD can auto-discover project checks. JavaScript projects use `package.json` scripts in this order: `typecheck`, `lint`, `test`. GSD selects the package manager from lock files in this order: `pnpm-lock.yaml`, `yarn.lock`, `bun.lockb` or `bun.lock`, then `package-lock.json`. If no lock file exists, it uses the supported manager named by the `packageManager` field and otherwise defaults to npm. Discovered scripts use each manager's command form: `npm test` for npm's test script, `npm run <script>` for other npm scripts, `<manager> <script>` for pnpm and Yarn, and `bun run <script>` for Bun. Python projects use the `python-project` discovery source and run `python3 -m pytest` when GSD finds files matching pytest's default test file patterns (`test_*.py` or `*_test.py`) under `tests/` or an explicit pytest configuration marker: `pytest.ini`, `[tool.pytest]`, `[tool.pytest.*]`, `[pytest]`, or `[tool:pytest]` in `pyproject.toml`.

### `workspace`

Multi-repository workspace configuration for a parent project that coordinates child repositories.

```yaml
workspace:
  mode: parent
  repositories:
    frontend:
      path: apps/frontend
      role: web
      verification:
        - pnpm -C apps/frontend test
      commit_policy: auto
    backend:
      path: services/backend
      role: api
      verification:
        - pnpm -C services/backend test
      commit_policy: skip
```

`project` is always available as an implicit repository ID pointing at the project root. If plan/task `targetRepositories` is omitted, GSD defaults to `["project"]` in `project` mode, and to the declared child repository IDs in `parent` mode.

In parent workspaces, use `gsd_plan_slice.targetRepositories` to set a slice-wide repository default. Use `gsd_plan_task.targetRepositories` when an individual task touches a different or more specific set of declared repositories.

In parent mode with declared child repositories, `/gsd codebase generate` and automatic `.gsd/CODEBASE.md` refreshes enumerate the implicit `project` repository plus each child repository. Generated maps group files under `## [repo-id]` sections, preserve workspace-relative paths, and record repository IDs in map metadata so registry changes refresh stale maps.

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `workspace.mode` | `"project" \| "parent"` | `"project"` | Workspace operating mode. Use `parent` to declare and resolve child repositories; requires at least one entry under `workspace.repositories`. |
| `workspace.repositories` | object | `{}` | Mapping of repository IDs to repository config. |
| `workspace.repositories.<id>.path` | string | required | Child repository path, resolved relative to project root. Must stay inside the project root. |
| `workspace.repositories.<id>.role` | string | optional | Human-oriented label used by prompts/reporting. |
| `workspace.repositories.<id>.verification` | string[] | optional | Default verification commands for that repository. |
| `workspace.repositories.<id>.commit_policy` | `"auto" \| "skip"` | optional | Per-repository auto-mode turn-commit policy. |

Validation rules:

- Repository IDs must match `^[A-Za-z0-9][A-Za-z0-9._-]*$`.
- Repository paths are normalized and must be unique (case-insensitive).
- Paths resolving outside the project root are rejected.
- `workspace.mode: "parent"` requires at least one repository under `workspace.repositories`; otherwise it is rejected (a parent workspace with no child repos is indistinguishable from `project` mode).
- `mode: "team"` combined with `workspace.mode: "parent"` produces a warning: team branch-push/PR resolves at the project root and does not push child repositories. This is a known limitation (see "Known limitations" below).
- Unknown keys under `workspace` and each repository entry are ignored with warnings.

**Layout constraint (nested-only).** Child repositories must live **inside** the project root — sibling-repo layouts (e.g. a path like `../frontend` or any path resolving outside the root) are **not supported** and are rejected. This is a deliberate safety guard, not an arbitrary limitation: declared repository roots back the task path-scope allowlist used during planning (`plan-slice` validates that every task `files`/`inputs`/`expectedOutput` path stays under a declared root). Allowing escapes would weaken that guard and let a typo'd or malicious path authorize edits outside the project. To coordinate sibling repos, nest them under a common parent directory and run GSD from that parent.

**Known limitations of parent-workspace mode.** Per-repository *commits* and *verification* honor `commit_policy` and run in each repo's directory today. The following are **not** yet wired:

- **Repo path-scope is enforced at planning time only.** When a task targets `frontend`, the planner is instructed its files must stay under `frontend/`'s root, but nothing mechanically blocks an executor from writing to `backend/` at runtime under `git.isolation: "none"`. Isolation modes (`worktree`/`branch`) provide stronger containment but operate at the project root, not per child repo.
- **Per-repository git isolation (worktree/branch) is root-only.** One worktree/branch per milestone is created at the project root and shared across child repos. This inverts the isolation model and is RFC-gated; see `docs/dev/ADR-044-per-repository-git-isolation.md` when it lands.
- **Parallel orchestration is root-only.** Each parallel worker gets one milestone worktree at the project root with no per-repo dimension — a known limit tied to the same isolation-model question (ADR-044).
- **Per-repository push policy.** Push/PR at milestone merge resolves at the project root and pushes a single branch; child repos are not pushed individually.

### URL Blocking (`fetch_page`)

The `fetch_page` tool blocks requests to private and internal network addresses to prevent server-side request forgery (SSRF). This protects against the agent being tricked into accessing internal services, cloud metadata endpoints, or local files.

**Blocked by default:**

| Category | Examples |
|----------|----------|
| Private IP ranges | `10.x.x.x`, `172.16-31.x.x`, `192.168.x.x`, `127.x.x.x` |
| Link-local / cloud metadata | `169.254.x.x` (AWS/GCP instance metadata) |
| Cloud metadata hostnames | `metadata.google.internal`, `instance-data` |
| Localhost | `localhost` (any port) |
| Non-HTTP protocols | `file://`, `ftp://` |
| IPv6 private ranges | `::1`, `fc00:`, `fd`, `fe80:` |

Public URLs (`https://example.com`, `http://8.8.8.8`) are not affected.

**Allowing specific internal hosts:**

If you need the agent to fetch from internal URLs (self-hosted docs, internal APIs behind a VPN), add their hostnames to `fetchAllowedUrls` in global settings (`~/.gsd/agent/settings.json`):

```json
{
  "fetchAllowedUrls": ["internal-docs.company.com", "192.168.1.50"]
}
```

Alternatively, set the `GSD_FETCH_ALLOWED_URLS` environment variable (comma-separated). The env var takes precedence over settings.json:

```bash
export GSD_FETCH_ALLOWED_URLS="internal-docs.company.com,192.168.1.50"
```

Allowed hostnames bypass the blocklist checks. The protocol restriction (HTTP/HTTPS only) still applies — `file://` and `ftp://` cannot be allowlisted.

> **Note:** This setting is global-only. Project-level settings.json cannot override the URL allowlist — this prevents a cloned repo from directing `fetch_page` at internal infrastructure.

### `auto_report`

Auto-generate HTML reports after milestone completion:

```yaml
auto_report: true    # default: true
```

Reports are written to `.gsd/reports/` as self-contained HTML files with embedded CSS/JS.

### `unique_milestone_ids`

Generate milestone IDs with a random suffix to avoid collisions in team workflows:

```yaml
unique_milestone_ids: true
# Produces: M001-eh88as instead of M001
```

### `stale_commit_threshold_minutes`

Set this top-level preference to the number of minutes since the last commit before doctor can snapshot tracked changes on the current branch. It applies to doctor fixes and the check before dispatch.

```yaml
stale_commit_threshold_minutes: 30
```

Use a whole number from `0` to `9007199254740991`. Set `0` to disable these snapshots. Leaving the value empty uses the global setting or the default of `30` minutes. Setting `git.snapshots: false` disables snapshots regardless of the threshold.

### `git`

Git behavior configuration. All fields optional:

```yaml
git:
  auto_push: false            # push commits to remote after committing
  remote: origin              # git remote name
  snapshots: true             # WIP snapshot commits during long tasks
  main_branch: main           # primary branch name
  merge_strategy: squash      # how worktree branches merge: "squash" or "merge"
  isolation: none             # git isolation: "none" (default), "worktree", or "branch"
  manage_gitignore: true      # set false to prevent GSD from modifying .gitignore
  worktree_post_create: .gsd/hooks/post-worktree-create  # script to run after worktree creation
  preserve_worktree_on_stop: false  # keep an in-progress milestone worktree on stop instead of removing it
  auto_pr: false              # create a draft PR on milestone completion
  pr_target_branch: develop   # target branch for auto-created PRs (default: main branch)
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `auto_push` | boolean | `false` | Push commits to remote after committing |
| `remote` | string | `"origin"` | Git remote name |
| `snapshots` | boolean | `true` | WIP snapshot commits during long tasks |
| `main_branch` | string | `"main"` | Primary branch name |
| `merge_strategy` | string | `"squash"` | How worktree branches merge: `"squash"` (combine all commits) or `"merge"` (preserve individual commits) |
| `isolation` | string | `"none"` | Auto-mode isolation: `"none"` (no isolation — commits on current branch, no worktree or milestone branch), `"worktree"` (separate directory), or `"branch"` (work in project root — useful for submodule-heavy repos). `worktree` requires a committed `HEAD`; zero-commit repos temporarily run as `none` until the first commit exists |
| `manage_gitignore` | boolean | `true` | When `false`, GSD will not modify `.gitignore` at all — no baseline patterns, no self-healing. Use if you manage your own `.gitignore` |
| `worktree_post_create` | string | (none) | Script to run after worktree creation. Receives `SOURCE_DIR` and `WORKTREE_DIR` env vars |
| `preserve_worktree_on_stop` | boolean | `false` | When `true`, a stop with an in-progress milestone keeps the milestone worktree directory on disk alongside the preserved branch instead of removing it. Covers attempt-death teardown (liveness backstop, recovery abort) and manual stops. `/gsd auto` re-enters an existing worktree on resume |
| `auto_pr` | boolean | `false` | Automatically push the milestone branch and create a draft pull request when a milestone completes. Requires `isolation: worktree` or `branch`, a configured remote, and `gh` CLI installed and authenticated. Does not need `auto_push` |
| `pr_target_branch` | string | (main branch) | Target branch for auto-created PRs (e.g. `develop`, `qa`). Defaults to `main_branch` if not set |

`git.pre_merge_check` and `git.commit_type` have no effect. GSD never ran the check, not even in team mode. GSD infers task commit types from the title and optional summary. If your preferences file sets one of them, GSD shows a warning at start. The exception is the boolean `pre_merge_check: false`: it gives no warning, because it already meant "off". Saving with `/gsd prefs` keeps ordinary values, such as `true`, `auto`, a command or a valid commit type. You can delete both settings. Use CI or branch protection to check changes before a merge; `verification_commands` run after tasks, not before the merge.

`git.push_branches` has no effect. GSD never pushed the milestone branch after commits, not even in team mode. If your preferences file sets it to `true`, GSD shows a warning at start; `false` and an empty value give no warning. Saving with `/gsd prefs` keeps the value. You can delete the setting. To publish work when a milestone completes, use `auto_push` to push the integration branch, or `auto_pr` to push the milestone branch and create a draft pull request.

#### `git.worktree_post_create`

Script to run after a worktree is created (both auto-mode and manual `/worktree`). Useful for copying `.env` files, symlinking asset directories, or running setup commands that worktrees don't inherit from the main tree.

```yaml
git:
  worktree_post_create: .gsd/hooks/post-worktree-create
```

The script receives two environment variables:

- `SOURCE_DIR` — the original project root
- `WORKTREE_DIR` — the newly created worktree path

Example hook script (`.gsd/hooks/post-worktree-create`):

```bash
#!/bin/bash
# Copy environment files and symlink assets into the new worktree
cp "$SOURCE_DIR/.env" "$WORKTREE_DIR/.env"
cp "$SOURCE_DIR/.env.local" "$WORKTREE_DIR/.env.local" 2>/dev/null || true
ln -sf "$SOURCE_DIR/assets" "$WORKTREE_DIR/assets"
```

The path can be absolute or relative to the project root. The script runs with a 30-second timeout. Failure is non-fatal — GSD logs a warning and continues.

#### `.gsd/worktree-files.json`

Declarative alternative to the post-create hook for plain file copies: a JSON array of repo-relative paths copied from the main checkout into each new worktree right after creation. Useful for gitignored-but-required files that `git worktree add` never populates (for example Rails' `config/master.key` alongside the tracked `config/credentials.yml.enc`).

```json
["config/master.key", ".env.local"]
```

- Absent or empty file → no behavior change.
- Paths must stay inside the repository; missing sources are warned and skipped.
- Copies are logged as warnings for auditability. GSD never copies secrets on its own — every path here is an explicit repo-owner choice.

#### `git.auto_pr`

Automatically create a pull request when a milestone completes. Designed for teams using Gitflow or branch-based workflows where work should go through PR review before merging to a target branch.

```yaml
git:
  isolation: worktree        # or branch
  auto_pr: true
  pr_target_branch: develop  # or qa, staging, etc.
```

**Requirements:**

- `isolation: worktree` or `isolation: branch` — with `none` there is no milestone branch to push
- A configured git remote (`origin`, or the one in `git.remote`)
- [`gh` CLI](https://cli.github.com/) installed and authenticated (`gh auth login`)

**How it works:**

1. Milestone completes → GSD squash-merges the worktree to the main branch
2. Pushes the milestone branch to remote
3. Creates a draft PR from the milestone branch to `pr_target_branch` via `gh pr create`

`auto_push` is not needed. While `auto_pr` is on, GSD does not push the main branch, even with `auto_push: true`.

If `pr_target_branch` is not set, the PR targets the `main_branch` (or auto-detected main branch). PR creation failure is non-fatal — GSD logs and continues.

### `github`

GitHub sync configuration. When enabled, GSD auto-syncs milestones, slices, and tasks to GitHub Issues, PRs, and Milestones.

```yaml
github:
  enabled: true
  repo: "owner/repo"              # auto-detected from git remote if omitted
  labels: [gsd, auto-generated]   # labels applied to created issues/PRs
  project: "Project ID"           # optional GitHub Project board
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `enabled` | boolean | `false` | Enable GitHub sync |
| `repo` | string | (auto-detected) | GitHub repository in `owner/repo` format |
| `labels` | string[] | `[]` | Labels to apply to created issues and PRs |
| `project` | string | (none) | GitHub Project ID for project board integration |

**Requirements:**

- `gh` CLI installed and authenticated (`gh auth login`)
- Sync mapping is persisted in `.gsd/github-sync.json`
- Rate-limit aware — skips sync when GitHub API rate limit is low

**Commands:**

- `/github-sync bootstrap` — initial setup and sync
- `/github-sync status` — show sync mapping counts

### `workspace`

Multi-repository parent workspace configuration. This lets one `.gsd` state manage multiple child repositories and constrains planning file paths to declared repository roots.

```yaml
workspace:
  mode: parent                  # "project" (default) or "parent"
  repositories:
    frontend:
      path: frontend            # relative to project root (or absolute path within project root)
      role: ui                  # optional
      verification:             # optional default verification commands
        - npm run test
      commit_policy: auto       # optional: "auto" or "skip"
    backend:
      path: backend
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `mode` | string | `project` | Workspace mode. `parent` enables multi-repo registry behavior and requires at least one entry under `repositories`. |
| `repositories` | object | `{}` | Map of repository ids to repository config objects. |
| `repositories.<id>.path` | string | required | Repository root path. Relative paths resolve from project root and must stay inside project root. |
| `repositories.<id>.role` | string | (none) | Optional human-oriented label for prompts/reporting. |
| `repositories.<id>.verification` | string[] | (none) | Optional default verification commands for that repository. |
| `repositories.<id>.commit_policy` | string | (none) | Optional per-repo auto-mode turn commit policy: `auto` or `skip`. |

**Path-scope behavior:**

- During planning (`plan-slice`/`replan-slice`), file paths are validated against the selected `targetRepositories`.
- `gsd_plan_slice.targetRepositories` sets the slice-wide default repository IDs.
- `gsd_plan_task.targetRepositories` records or overrides the repository IDs for an individual task.
- Absolute and relative paths are both checked; paths that resolve outside declared repository roots are rejected.
- Use only repository IDs declared under `workspace.repositories`, plus the implicit `project` ID. If no explicit `targetRepositories` are provided, planning defaults to `["project"]` in `project` mode, and to the declared child repository IDs in `parent` mode.

**Codebase-map behavior:** In parent mode with declared child repositories, `/gsd codebase generate` and automatic `.gsd/CODEBASE.md` refreshes include `project` plus each child repository, render repo-labeled `## [repo-id]` sections, and store repository metadata for freshness checks.

### `notifications`

Control what notifications GSD sends during auto mode:

```yaml
notifications:
  enabled: true
  local_bell: false           # play terminal bell on questions and auto-mode stops
  on_complete: true           # notify on unit completion
  on_error: true              # notify on errors
  on_budget: true             # notify on budget thresholds
  on_milestone: true          # notify when milestone finishes
  on_attention: true          # notify when manual attention needed
```

Set `local_bell: true` to play the local terminal bell when `ask_user_questions`
needs an answer or auto-mode stops. The bell respects `enabled` and
`on_attention`.

**macOS delivery:** GSD uses [`terminal-notifier`](https://github.com/julienXX/terminal-notifier) when available, falling back to `osascript`. We recommend installing `terminal-notifier` for reliable notification delivery:

```bash
brew install terminal-notifier
```

Why: `osascript display notification` is attributed to your terminal app (Ghostty, iTerm2, etc.), which may not have notification permissions in System Settings → Notifications. `terminal-notifier` registers as its own app and prompts for permission on first use. See [Troubleshooting: Notifications not appearing on macOS](troubleshooting.md#notifications-not-appearing-on-macos) if notifications aren't working.

**Windows delivery:** GSD shows a toast through Windows PowerShell, so Windows lists the notifications under the name Windows PowerShell. Nothing needs to be installed. See [Troubleshooting: Notifications not appearing on Windows](troubleshooting.md#notifications-not-appearing-on-windows) if notifications aren't working.

### `remote_questions`

Route interactive questions **and informational notifications** to Slack, Discord, or Telegram for headless auto mode:

```yaml
remote_questions:
  channel: slack              # or discord or telegram
  channel_id: "C1234567890"
  timeout_minutes: 15         # question timeout (1-30 minutes)
  poll_interval_seconds: 10   # poll interval (2-30 seconds)
```

When `notifications.enabled: true` is set **and** a remote channel is configured, informational notifications (milestone complete, blocker, budget alerts, all milestones done) are also sent to the remote channel — not just to the desktop. No additional configuration is needed.

See [Remote Questions](./remote-questions.md) for setup instructions and Telegram command reference.

### `discussion`

Controls how discussion interviews (`/gsd discuss`, milestone/slice/project/requirements interviews) ask for input:

```yaml
discussion:
  question_mode: dialog       # "dialog" (default) or "chat"
```

- `dialog` (default): interviews use `ask_user_questions` choice dialogs when the transport supports them.
- `chat`: interviews happen in plain chat. The discuss prompts ask numbered questions in the conversation, you answer in your own words, and the interview stays open across turns until the discussion's CONTEXT artifact is saved. Free-form answers, any language, no modal dialogs.

`ask_user_questions` stays available in chat mode (the workflow tool-surface readiness check still requires it) — GSD only stops steering the interviews through it. The milestone depth check still applies: the agent asks for explicit confirmation in plain text before writing CONTEXT, and it unlocks on an explicit approval reply. This is the supported plain-chat switch; do not use `GSD_WORKFLOW_MCP_STRUCTURED_QUESTIONS=0` for this — it removes the tool from the session surface and `/gsd discuss` then waits forever for the workflow tools.

### `post_unit_hooks`

Custom hooks that fire after specific unit types complete. See the
[preferences reference](../../src/resources/extensions/gsd/docs/preferences-reference.md#field-guide)
for blocking gates, step-mode behavior, and pause/resume recovery.

```yaml
post_unit_hooks:
  - name: code-review
    after: [execute-task]
    prompt: "Review the code changes for quality and security issues."
    model: claude-opus-4-6          # optional: model override
    max_cycles: 1                   # max fires per trigger (1-10, default: 1)
    artifact: REVIEW.md             # optional: skip if this file exists
    retry_on: NEEDS-REWORK.md       # optional: re-run trigger unit if this file appears
    agent: review-agent             # optional: agent definition to use
    enabled: true                   # optional: disable without removing
```

**Known unit types for `after`:** `research-milestone`, `plan-milestone`, `research-slice`, `plan-slice`, `execute-task`, `complete-slice`, `replan-slice`, `reassess-roadmap`, `run-uat`

**Prompt substitutions:** `{milestoneId}`, `{sliceId}`, `{taskId}` are replaced with current context values.

A hook retry removes its result in the active checkout. For a task, it first reopens the task and removes its summary in the project. If the result or the summary is in a linked folder, or the summary is named only `tasks/SUMMARY.md`, follow the message before running `/gsd auto` again.

If a blocking `retry-unit` review returns `needs-rework` after `plan-slice` or `plan-milestone`, auto mode pauses before tasks start, even on unattended runs. Read the reason in the pause message. Revise the plan, then run `/gsd auto` in the same session for another review. Starting a fresh session can skip that review. If you accept the plan as it stands, ask the agent to record a `pass` for the named hook and unit with your reason before resuming.

### `pre_dispatch_hooks`

Hooks that intercept units before dispatch. Three actions available:

**Modify** — prepend/append text to the unit prompt:

```yaml
pre_dispatch_hooks:
  - name: add-standards
    before: [execute-task]
    action: modify
    prepend: "Follow our coding standards document."
    append: "Run linting after changes."
```

**Skip** — skip the unit entirely:

```yaml
pre_dispatch_hooks:
  - name: skip-research
    before: [research-slice]
    action: skip
    skip_if: RESEARCH.md            # optional: only skip if this file exists
```

**Replace** — replace the unit prompt entirely:

```yaml
pre_dispatch_hooks:
  - name: custom-execute
    before: [execute-task]
    action: replace
    prompt: "Execute the task using TDD methodology."
    unit_type: execute-task-tdd     # optional: override unit type label
    model: claude-opus-4-6          # optional: model override
```

All pre-dispatch hooks support `enabled: true/false` to toggle without removing.

### `planning_subagents`

Project-local allowlists for controlled read-only subagent dispatch during planning:

```yaml
planning_subagents:
  plan-milestone:
    allowed: [scout, planner, security]
  plan-slice:
    allowed: [scout, planner, reviewer, security]
```

Only `plan-milestone` and `plan-slice` are configurable. Agents must be GSD-classified read-only planning specialists (`mnemo`, `scout`, `planner`, `reviewer`, `security`, or `tester`). The write gate still blocks source writes outside `.gsd/**`, unsafe agents, and agents not listed for the active unit.

### `always_use_skills` / `prefer_skills` / `avoid_skills`

Skill routing preferences:

```yaml
always_use_skills:
  - debug-like-expert
prefer_skills:
  - frontend-design
avoid_skills: []
```

Skills can be bare names (looked up in priority order from `~/.gsd/agent/skills/`, `~/.agents/skills/`, `.agents/skills/`, then Claude compatibility skill directories) or absolute paths. The skills that a project names in its preferences count only when you [trust the project](#project-trust). Your own global preferences always count, wherever a path points.

### `skill_rules`

Situational skill routing with human-readable triggers:

```yaml
skill_rules:
  - when: task involves authentication
    use: [clerk]
  - when: frontend styling work
    prefer: [frontend-design]
  - when: working with legacy code
    avoid: [aggressive-refactor]
```

### `custom_instructions`

Durable instructions appended to every session:

```yaml
custom_instructions:
  - "Always use TypeScript strict mode"
  - "Prefer functional patterns over classes"
```

For project-specific knowledge, use the GSD knowledge and memory surfaces instead. `.gsd/KNOWLEDGE.md` is rendered from the database: Rules, Patterns and Lessons are `memories` rows, and the file is rendered from them after each capture for review. Add durable operating rules with `/gsd knowledge rule <description>`; agent-discovered patterns and lessons are stored as memories and selected for prompt injection automatically.

### `RUNTIME.md` — Runtime Context

Declare project-level runtime context in `.gsd/RUNTIME.md`. This file is inlined into task execution prompts, giving the agent accurate information about your runtime environment without relying on hallucinated paths or URLs.

**Location:** `.gsd/RUNTIME.md`

**Example:**

```markdown
# Runtime Context

## API Endpoints
- Main API: https://api.example.com
- Cache: redis://localhost:6379

## Environment Variables
- DEPLOYMENT_ENV: staging
- DB_POOL_SIZE: 20

## Local Services
- PostgreSQL: localhost:5432
- Redis: localhost:6379
```

Use this for information that the agent needs during execution but that doesn't belong in `DECISIONS.md` (architectural) or project knowledge (rules, patterns, lessons). Common examples: API base URLs, service ports, deployment targets, and environment-specific configuration.

### `dynamic_routing`

Complexity-based model routing. See [Dynamic Model Routing](./dynamic-model-routing.md).

```yaml
dynamic_routing:
  enabled: true
  capability_routing: true          # score models by task capability
  tier_models:
    light: claude-haiku-5-5
    standard: claude-sonnet-4-6
    heavy: claude-opus-4-6
  escalate_on_failure: true
  budget_pressure: true
  cross_provider: true
```

### `disabled_model_providers`

Hide specific providers from model selection and routing without removing their auth credentials. Useful when you want a provider for tools (like `google_search`) but never want its models in `/model` or auto routing.

```yaml
disabled_model_providers:
  - google-gemini-cli
```

### `context_management`

Controls observation masking and tool result truncation during auto-mode sessions. Reduces context bloat between compactions with zero LLM overhead. In step mode, the configurable threshold is a soft warning; automatic session re-rooting happens only at the fixed 90% hard context boundary.

```yaml
context_management:
  observation_masking: true          # replace old tool results with placeholders (default: true)
  observation_mask_turns: 8          # keep results from last N user turns (1-50, default: 8)
  compaction_threshold_percent: 0.60 # soft warning at 60% context usage (0.5-0.95, default: 0.60)
  tool_result_max_chars: 800         # cap individual tool result content (200-10000, default: 800)
```

Leave `context_management.superseded_injections` at `keep` (default) to preserve the cached prompt prefix. Use `drop` to omit older copies of updated context from model requests. This can save input tokens but reduce cache reuse.

### `service_tier`, `context_window_override` and `safety_harness`

This version ignores these three settings. GSD gives a warning for each one that has a nonempty value in a preferences file. The warnings appear when a session starts, when auto mode starts, and in `/gsd doctor audit` and `/gsd doctor --json`. Plain `/gsd doctor` does not show them. Saving that file with `/gsd prefs` removes the setting unless you enter it again. Other commands that save preferences, such as `/gsd language`, also remove it.

The `/gsd prefs` wizard, `/gsd fast` and the auto-mode message about large context windows still name these settings. Setting them there has no effect either: requests use the default service tier, prompt sizes do not change, and the safety checks keep their defaults.

### `forensics_dedup`

Whether `/gsd forensics` requests a search of existing issues and PRs before it starts the investigation.

| Value | Behavior |
|-------|----------|
| `true` | Requests the search. Uses additional AI tokens |
| `false` | Skips that request and does not ask |
| (unset) | Asks in an interactive session, otherwise skips that request |

```yaml
forensics_dedup: true
```

The setting does not change the filing step. Its instructions can still include a duplicate search.

Version 1.24.3 ignored this setting and deleted it from the file when preferences were saved. If it is missing from your file, set it again.

### `show_token_cost`

Opt-in: show per-prompt and cumulative session token cost in the footer.

```yaml
show_token_cost: true    # default: false
```

### `widget_mode`

Size of the auto-mode dashboard widget: `full`, `small`, `min` or `off`.

```yaml
widget_mode: min    # default: small
```

GSD reads the value from the file once. If you change it there or with `/gsd prefs`, restart GSD to be sure that the new size is used. Version 1.24.3 deleted this setting when preferences were saved. If it is missing from your file, set it again.

### `auto_visualize`

Show the workflow visualizer automatically after milestone completion:

```yaml
auto_visualize: true
```

See [Workflow Visualizer](./visualizer.md).

### `parallel`

Run multiple milestones simultaneously. Disabled by default.

```yaml
parallel:
  enabled: false            # Master toggle
  max_workers: 2            # Concurrent workers (1-4)
  budget_ceiling: 50.00     # Aggregate cost limit in USD
  merge_strategy: "per-milestone"  # "per-slice" or "per-milestone"
  auto_merge: "confirm"            # "auto", "confirm", or "manual"
```

See [Parallel Orchestration](./parallel-orchestration.md) for full documentation.

## Full Example

```yaml
---
version: 1

# Model selection
models:
  research: openrouter/deepseek/deepseek-r1
  planning:
    model: claude-opus-4-6
    fallbacks:
      - openrouter/z-ai/glm-5
  execution: claude-sonnet-4-6
  execution_simple: claude-haiku-5-5
  completion: claude-sonnet-4-6

# Token optimization
token_profile: balanced

# Dynamic model routing
dynamic_routing:
  enabled: true
  escalate_on_failure: true
  budget_pressure: true

# Budget
budget_ceiling: 25.00
budget_enforcement: pause
context_pause_threshold: 80

# Supervision
auto_supervisor:
  soft_timeout_minutes: 15
  hard_timeout_minutes: 25

# Git
git:
  auto_push: true
  merge_strategy: squash
  isolation: none             # "none" (default), "worktree", or "branch"

# Skills
skill_discovery: suggest
skill_staleness_days: 60     # Skills unused for N days get deprioritized (0 = disabled)
always_use_skills:
  - debug-like-expert
skill_rules:
  - when: task involves authentication
    use: [clerk]

# Notifications
notifications:
  on_complete: false
  on_milestone: true
  on_attention: true
  local_bell: false

# Visualizer
auto_visualize: true

# Diagnostics
forensics_dedup: true          # search for duplicates before a forensics investigation
show_token_cost: true          # show per-prompt cost in footer

# Hooks
post_unit_hooks:
  - name: code-review
    after: [execute-task]
    prompt: "Review {sliceId}/{taskId} for quality and security."
    artifact: REVIEW.md
---
```
