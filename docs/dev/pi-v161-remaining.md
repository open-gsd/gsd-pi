# Pi v1.6.1 pin — status (historical)

> Historical record. The pin is now v1.10.0, and `scripts/pi-161-ports.cjs` was removed. See `docs/dev/pi-upstream.md` for the current process.

`scripts/pi-upstream.json` `pinnedRef` is **`v1.6.1`**. Vendored packages under `packages/pi-*` (including new `pi-schema`, `pi-telemetry`, `pi-mcp`, `pi-codemode`) build. `@gsd/agent-core` and `@gsd/agent-modes` typecheck against the pin. Patch and boundary gates pass.

## Landed with this pin

| Item | Status |
| --- | --- |
| External sync + `pi-161-ports` + install into `packages/pi-*` | done |
| Theme staged to `src/theme` before seam deletes `modes/` | done |
| Host `ModelRegistry.create` / `ModelRuntime` construction | done |
| `latencyMark` → `agent_loop.first_stream_activity` in `agent-loop.ts` | done |
| `abortOrigin` enriched on `agent_end` when the run signal is aborted | done |
| Deep `@gsd/pi-*` workspace packages (not npm aliases) | done |
| Package export map for mcp/codemode/telemetry/ai subpaths | done |
| Host API shims for TUI/extension/settings drift | done |
| Ported tests: `agent.test.ts`, `cache-retention.test.ts` (OAuth breakpoint), `settings-manager.test.ts` | done |
| `verify-pi-patches` / `verify-pi-boundary` | green |

## Follow-ups

1. **Readiness probe.** Done. `isProviderRequestReady` uses a registered provider's `isReady` before auth presence, and `settleProviderReadiness` waits for the async probe. Covered by `src/tests/model-registry-settle-readiness.test.ts`.
2. **Richer latency marks.** Only `first_stream_activity` is emitted; older multi-phase marks are not in the v1.6.1 loop.
3. **Reduce host shims.** Prefer upstream APIs over long-lived GSD stubs in `pi-tui` / `pi-coding-agent` where possible.
4. **Upstream agent tests.** Done for the read-only `AgentState.systemPrompt`. `packages/pi-agent-core/test/agent.test.ts` updates the prompt through the transcript and uses an inline model, so it does not call catalog `getModel`.
5. **Docs.** The runbook, ADR-010 pin sentence, overlay-delta pin note, and host-coupling status now say the pin is v1.6.1 and that theme loads from `src/theme/`. Per-file rows in `pi-overlay-triage.md` are still the generic "v1.6.1 pin port or GSD-only" label.

## Vendored suite run

The 99 issue-numbered files under `packages/pi-coding-agent/test/suite/regressions/` are upstream regression tests. They are not a GSD backlog. Offline `vitest` / `node --test` runs of the 663 vendored files, plus the `node:test` file under `packages/pi-ai/src/utils/tests/`, sorted every failure into the three buckets below. Seam-obsolete tests were left in the tree. They were not rewritten, and `modes/` and `cli/` were not put back.

| Bucket | Count | What it is |
| --- | --- | --- |
| Seam-obsolete | 258 files | 86 regression files and 172 other `pi-coding-agent` files. They import a path the seam deletes or rehomes (`modes/`, `cli/`, `core/agent-session.ts`, `core/sdk.ts`, `core/compaction/`, `main.ts`, `export-html` templates, the old theme JSON). |
| Intentional overlay | 322 tests | 172 `pi-tui` tests (differential renderer and terminal), 141 `pi-coding-agent` tests that loaded and disagree with the host shims (extension loader, settings, shell kill, model registry), and 9 regression tests (`.pi` paths while `configDir` is `.gsd`, plus the loader overlay). The shims stayed. |
| Dropped fix | 3, all fixed | Unsigned Gemini 3 tool calls no longer send `skip_thought_signature_validator`. The package root no longer loads `@google/genai` just to re-export `convertTools`. `scripts/model-data.ts` accepts the generated `.models.js` import suffix. Each one was checked with the vitest that was failing. |

`@gsd/pi-ai` also had 8 catalog-snapshot cases (`qwen4-max-preview`, Together `openai/gpt-oss-120b`, Cloudflare `workers-ai/@cf/moonshotai/kimi-k2.6`). Offline hydration reproduces the generated shard without those ids, so they are not a behavior fix. Those cases now skip, or the Qwen list matches the shard.

CI runs `pnpm --filter @gsd/pi-ai run test`. That script is `vitest run` plus the `node:test` argument-normalization file, with provider API keys removed so live suites stay on their `skipIf`. A missing `test` script fails the step. The other `@gsd/pi-*` packages have the same kind of script. `pi-tui` stays on `node --test` because those files import `node:test`. Child processes and workers resolve sibling `.js` imports to `.ts` through `scripts/pi-tui-test-register.mjs`.
