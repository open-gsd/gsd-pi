# Headless & CI Mode

`gsd headless` runs GSD commands without a terminal UI — designed for CI pipelines, cron jobs, and scripted automation.

## Basic Usage

```bash
# Run auto mode
gsd headless

# Run a single unit
gsd headless next

# With a time limit of one hour per attempt
gsd headless --timeout 3600000 auto

# Choose the model and thinking level for this session
gsd headless --model claude-code/claude-sonnet-5-6 --thinking medium auto

# Force a specific phase
gsd headless dispatch plan

# Stream all events as JSONL
gsd headless --json auto
```

Use the full model name. `gsd --list-models` shows the names you can use. If a headless run cannot find the model, it ends with exit code `1`.

## Creating Milestones Headlessly

```bash
# From a context file (a folder that already holds the brief is not a new, empty folder)
gsd --approve headless new-milestone --context brief.md --auto

# From inline text
gsd headless new-milestone --context-text "Build a REST API with auth"

# Pipe from stdin
echo "Build a CLI tool" | gsd headless new-milestone --context -
```

Auto mode needs your yes for the commands of the project, except in a new, empty folder. Save it with `/trust` in a terminal, or put `--approve` before `headless` for one run. `--approve` is a yes for the whole project for this run, with its settings and extensions. Without a yes the run ends with exit code `10`.

## CLI Flags

| Flag | Default | Description |
|------|---------|-------------|
| `--timeout N` | 300000 (5 minutes); none for auto mode; 600000 (10 minutes) for `new-milestone` | Time limit for each attempt in milliseconds; `0` means no limit. See the [command reference](https://github.com/open-gsd/gsd-pi/blob/main/docs/user-docs/commands.md#headless-mode) |
| `--max-restarts N` | 3 | Auto-restart on crash (0 to disable) |
| `--json` | — | Stream events and the terminal result as JSONL; see the [authoritative command reference](https://github.com/open-gsd/gsd-pi/blob/main/docs/user-docs/commands.md#headless-mode) |
| `--model ID` | — | Override model for this session |
| `--thinking LEVEL` | — | Override thinking level for this session (`off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`) |
| `--context <file>` | — | Context file for `new-milestone` (use `-` for stdin) |
| `--context-text <text>` | — | Inline context for `new-milestone` |
| `--auto` | — | Chain into auto mode after milestone creation |

The limit applies to each attempt: a restart after a crash starts it again. It does not apply to `migrate`, `query`, `discard-milestone`, `recover` and `doctor` (also `doctor rescue`). For `new-milestone`, `300000` counts as `600000`, and with `--auto` the limit ends when auto mode starts, even if you set one.

## Exit Codes

| Code | Meaning |
|------|---------|
| `0` | Complete |
| `1` | Error or timeout |
| `10` | Blocked |
| `11` | Cancelled |

## State Query

`gsd headless query` returns a JSON snapshot without a model session. Back up `.gsd/` before upgrading. The command opens the database and upgrades v51 to v52 in 1.24.0. If the schema is newer than GSD supports, it exits with `1`.

```bash
gsd headless query | jq '.state.phase'
# "executing"

gsd headless query | jq '.next'
# {"action":"dispatch","unitType":"execute-task","unitId":"M001/S01/T03"}

gsd headless query | jq '.cost.total'
# 4.25
```

Any `/gsd` subcommand works as a positional argument: `gsd headless status`, `gsd headless doctor`, etc.

## MCP Server Mode

`gsd --mode mcp` runs GSD as a Model Context Protocol server over stdin/stdout, exposing all GSD tools to external AI clients:

```bash
gsd --mode mcp
```

Compatible with Claude Desktop, VS Code Copilot, and any MCP host.

MCP mode also exposes the workflow adapter tools used by headless and MCP clients:

- Session control tools: `gsd_execute`, `gsd_status`, `gsd_result`, `gsd_cancel`, `gsd_resolve_blocker`
- Project state and read-only tools: `gsd_query`, `gsd_progress`, `gsd_roadmap`, `gsd_history`, `gsd_doctor`, `gsd_captures`, `gsd_knowledge`, `gsd_graph`
- Interactive form tool: `ask_user_questions`

Start auto-mode work with `gsd_execute`; it returns a `sessionId` that clients should pass to `gsd_status`, `gsd_result`, and `gsd_cancel`. If the client loses the `sessionId`, `gsd_status` can use `projectDir` as a fallback, or omit both fields only when this MCP server tracks exactly one session. The read-only project tools do not need a running session.

## Auto-Restart

In headless mode, crashes trigger automatic restart with exponential backoff (5s → 10s → 30s cap, default 3 attempts). SIGINT/SIGTERM bypasses restart. Combined with crash recovery, this enables true overnight unattended execution.
