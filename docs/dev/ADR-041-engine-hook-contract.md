# ADR-041: Engine Hook Contract

> **Disposition under [ADR-046](ADR-046-database-authoritative-workflow-lifecycle.md): Amended and retained.** The hook fire matrix and tool-name normalization remain valid. Hooks may submit typed results to the Lifecycle Kernel, but lifecycle correctness cannot depend on native-only hooks or hook-owned state transitions.

## Status

Accepted (2026-06-12)

## Context

Under the external claude-code-cli engine, `tool_call`/`tool_result` hooks never fire — the engine pre-executes tools, so `prepareToolCall`'s `externalResult` branch returns before `beforeToolCall` and skips the `afterToolCall` finalization. Only `tool_execution_start`/`tool_execution_end` are emitted unconditionally (agent-loop, both sequential and parallel paths). This load-bearing fact lived in one inline comment; enforcement placed on the wrong hook is silently dead on one engine class. Three tool-name normalizers coexisted (`canonicalToolName` prefix-strip, `canonicalWorkflowToolName` prefix-strip + alias, and a hand-rolled `canonicalHeadlessToolName`), and callers had to just know which to pick.

## Decision

`engine-hook-contract.ts` declares the verified fire matrix as typed constants:

- `UNIVERSAL_TOOL_HOOKS = ["tool_execution_start", "tool_execution_end"]` — emitted unconditionally in `packages/pi-agent-core/src/agent-loop.ts`.
- `NATIVE_ONLY_TOOL_HOOKS = ["tool_call", "tool_result"]` — wired to `beforeToolCall`/`afterToolCall` in `packages/gsd-agent-core/src/session/agent-session-extensions.ts`; skipped by the `externalResult` short-circuit.
- Non-tool events (session_*, agent_end, message_update, …) are deliberately unclassified — only verified guarantees are declared.
- The module is the normalizer seam: it re-exports `canonicalToolName` (MCP prefix strip — use for raw hook tool names) and `canonicalWorkflowToolName` (strip + workflow alias resolution — use for workflow-surface membership), with doc comments saying which to use when. `canonicalHeadlessToolName` delegates to the shared strip (divergence existed only on malformed names that cannot match real tools; pinned by a parity test).
- Every tool-hook registration in `register-hooks.ts` carries a contract-referencing comment stating its guarantee. This change is behavior-neutral: no enforcement moved between hooks.

## Consequences

- "Does this fire under claude-code-cli?" is answered at import time; a new engine updates one contract.
- Claude Code executes tools before the agent loop receives their results. Its SDK `PreToolUse` hooks enforce the [managed projection write guard](state-db-cutover-projection-contract.md) and the same destructive-command gate as native Bash. The latter checks Bash, PowerShell and Monitor in every mode.
- Claude Code confirms a pending command through the workflow server's elicitation response. A yes permits one retry of that command in the same workspace. If a step lacks the question tool, the model must end its turn. An unresolved block pauses auto mode at `agent_end`.
- The loop guard, deferred approval-gate block, pending-gate blocking, queue-mode execution guard, planning-unit tools policy, worktree-isolation write gate and context-write depth gate still rely on native `tool_call`.
- Complements ADR-036 (Tool Surface Readiness): same spirit, applied to the hook surface instead of the tool surface.
