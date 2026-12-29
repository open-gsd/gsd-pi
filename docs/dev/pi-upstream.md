# Pi upstream tracking and upgrade runbook

GSD vendors the [earendil-works/pi](https://github.com/earendil-works/pi) monorepo (formerly `badlogic/pi-mono` / `@mariozechner/pi-*`) into `packages/pi-*`. GSD-specific session, mode, and CLI code lives in `@gsd/agent-core` and `@gsd/agent-modes` per [ADR-010](./ADR-010-pi-clean-seam-architecture.md).

**Overlay policy (2026-05-26):** Vendored pi is **upstream + allowlisted deltas**, not pristine upstream. See [ADR-010 amendment](./ADR-010-pi-clean-seam-architecture.md) and the executable checklist in [pi-overlay-execution-plan.md](./pi-overlay-execution-plan.md).

## Current design

| Item | Value |
|---|---|
| Upstream repo | `earendil-works/pi` |
| Pinned ref | **v1.10.0** |
| npm scope (upstream) | `@earendil-works/pi-*` |
| GSD packages | `@gsd/pi-*`, `@gsd/agent-core`, `@gsd/agent-modes` |
| Build | `npm run build:pi` |
| Boundary | `npm run verify:pi-boundary` (also in `scripts/ci-fast-gates.sh`) |
| Patch inventory CI | `npm run verify:pi-patches` |
| Claude tool schemas | `npm run test:pi-claude-schemas` |

The engine uses [Pi v1.10.0](https://github.com/earendil-works/pi/releases/tag/v1.10.0), commit `23b38e60d3506a7fefc2b31db65e680f4d7a8350`. GSD owns the session, interactive UI, workflow and CLI. Pi supplies the model catalog, provider implementations, agent loop, TUI primitives, schema, telemetry, MCP and codemode packages. The published Pi coding agent does not expose the internal paths that this host imports. Keep GSD policy in the host and use the overlay only for compatibility.

The picker, default model and request path must agree. A provider registered as `externalCli` owns its sign-in and stream. The host waits for its readiness probe and calls that extension directly. A CLI login does not require a stored API key. The SDK test in `packages/gsd-agent-core/src/sdk.test.ts` checks startup, selection, dispatch and loss of readiness without a live model call.

## Pin metadata

See [`scripts/pi-upstream.json`](../../scripts/pi-upstream.json):

| Upstream path | GSD package |
|---|---|
| `packages/agent` | `@gsd/pi-agent-core` |
| `packages/ai` | `@gsd/pi-ai` |
| `packages/tui` | `@gsd/pi-tui` |
| `packages/coding-agent` | `@gsd/pi-coding-agent` |
| `packages/schema` | `@gsd/pi-schema` |
| `packages/telemetry` | `@gsd/pi-telemetry` |
| `packages/mcp` | `@gsd/pi-mcp` |
| `packages/codemode` | `@gsd/pi-codemode` |

Protected from vendor overwrite: `packages/gsd-agent-core`, `packages/gsd-agent-modes`.

`patchAllowlist` in the same JSON file lists every path GSD may diverge from upstream under `packages/pi-*`. CI (`verify:pi-patches`) fails if you change other pi-* files without updating the allowlist. By default the script checks **working tree** changes only; set `VERIFY_PI_PATCHES_BRANCH=1` to include the full branch diff vs main (vendor bumps).

## Verification (after every vendor or seam change)

```bash
npm run build:pi
npm run verify:pi-boundary
npm run verify:pi-patches
npm run verify:pi-engine
npm run test:pi-claude-schemas
npm run test:smoke
```

Optional fuller checks:

```bash
npm run build
npm test
node scripts/verify-pi-boundary.cjs
```

Smoke tests exercise CLI `--help` and `--version` only; they do not require API keys. **Smoke does not catch Cloud Code Assist tool-schema 400s** — use golden B (`test:pi-claude-schemas`).

## Upgrade workflow

`pinnedRef` is **v1.10.0**. Do not move it in order to inspect a newer tag.

Safe inspection does not write `packages/pi-*`:

```bash
node scripts/sync-pi-engine.cjs --dry-run
```

### 1. Stage the candidate

Use a clean branch and a new or empty directory outside the repository. Set `candidate` to the new tag; the sync refuses a missing or malformed `--ref`. The sync reads both tags from the local cache or from temporary checkouts. The scripts use the repository's TypeScript, so run `pnpm install --frozen-lockfile` first.

```bash
candidate=v1.12.0
stage=$(mktemp -d)
node scripts/sync-pi-engine.cjs --ref "$candidate" --dest "$stage"
```

`.gitattributes` keeps the engine and the overlay at LF on every system. A checkout from before that rule can still have Windows line endings, and the sync and `verify:pi-engine` then stop. Commit your changes and write the files again:

```bash
git rm -r -q --cached "packages/pi-*" scripts/pi-overlay
git checkout HEAD -- "packages/pi-*" scripts/pi-overlay
```

The sync prepares the pinned version and the candidate in the same way: it moves the theme, removes the Pi modules that GSD owns and rewrites imports to our form (`.js`, `@gsd/*`). Then it joins each overlay file that Pi changed. An import that differs only in form is no conflict. Imports in `src/` are found by syntax, so text in strings and comments is no import. Only the package names (`@earendil-works/pi-*` and the older `@mariozechner/pi-*`) change everywhere. The sync and the installer refuse links in Pi's packages.

The command returns 1 if one of these lists has an entry:

| List | What to do |
|---|---|
| Conflicts with GSD files | The staged file has conflict markers with the GSD, pinned and candidate versions. Resolve them. A file that Pi added or removed has no markers: decide whether GSD still needs its own version. |
| Joined with GSD files | The staged file already holds both changes. Read it: a join without a conflict can still be wrong. Then copy it to `scripts/pi-overlay/` and stage again, in a new directory, until this list is empty. The pinned sync uses only the overlay, so a join that you do not copy is lost. |
| Changed files that GSD deletes | The change does not arrive by itself. Decide whether `packages/gsd-agent-core`, `packages/gsd-agent-modes` or the CLI needs it. |
| New imports of files that GSD deletes | Add an overlay file that does not need the deleted file. For a type, use `packages/pi-coding-agent/src/core/gsd-seam-types.ts`. The import rewrite points mapped names at `@gsd/agent-core`, and `verify:pi-boundary` refuses that in a Pi file that is not on its allowlist. |
| Moved or removed paths of the delete list | Pi moved or removed a path in `postVendorDeletes` (`scripts/pi-seam.json`). Find its new place and update that list. Otherwise the moved file enters the engine and the two lists above miss it. |

Check the release for new package exports. Keep the Pi-only Google AI Ultra client out of GSD. It needs separate OAuth registration. Preserve GSD's terminal renderer when reviewing upstream screen changes. Review changes to Pi's scripts separately.

### 2. Update the overlay and the pin

1. Copy each resolved or joined file to its path under `scripts/pi-overlay/`. The snapshot check refuses conflict markers. A resolved conflict can appear again when you stage again, if your result and Pi's file still differ in the same lines.
2. For a new overlay file, also put the file at its path under `packages/` and add that path to `patchAllowlist`. The sync skips an entry that has no file in `packages/`.
3. If a file now equals Pi's version, remove it from `scripts/pi-overlay/` and `patchAllowlist`.
4. Update the rows in [pi-overlay-triage.md](./pi-overlay-triage.md). A test fails if an overlay file has no row.
5. Set `pinnedRef` and `pinnedCommit` in `scripts/pi-upstream.json`. Set the version in `packages/pi-ai/src/utils/version.ts` and its overlay copy.
6. Compare the `pins` in `scripts/apply-gsd-pi-package-json.cjs` with the dependencies in Pi's `packages/coding-agent/package.json`. A pin overrides Pi's version, so an old pin silently holds a package back. Remove or raise it, and change `scripts/__tests__/apply-gsd-pi-package-json.test.mjs`.
7. Update the version and commit in this document.

### 3. Install the engine

Generate the engine again from the new pin, in a fresh directory. Install only a successful pinned sync.

```bash
stage=$(mktemp -d)
node scripts/sync-pi-engine.cjs --dest "$stage" &&
  node scripts/install-pi-engine-from-dest.cjs --dest "$stage"
pnpm install --lockfile-only
pnpm install --frozen-lockfile
```

The installer replaces engine source, tests, catalog, schemas, install lock, the changelog, and `docs/` and `scripts/generate-references.ts` of each package that has them. Today that is only the coding agent. GSD keeps its other scripts, binary entry points, workspace configuration and test runners. Review the change in `pnpm-lock.yaml`.

### 4. Generate the model data

Pi's Git does not contain `packages/ai/src/providers/data`. After the install, the data is still from the old pin. Do not copy it from the published `@earendil-works/pi-ai` package, because that loses GSD's corrections in `packages/pi-ai/catalog/`. Generate it. This step needs internet access.

```bash
pnpm --filter @gsd/pi-ai run generate-models
node scripts/check-pi-overlay-snapshot.cjs --refresh-catalog
```

### 5. Check the result

```bash
node scripts/check-pi-overlay-snapshot.cjs
node scripts/check-pi-overlay-triage.cjs
VERIFY_PI_PATCHES_BRANCH=1 pnpm run verify:pi-patches
pnpm run verify:pi-boundary
pnpm run verify:pi-engine
node --test "scripts/__tests__/*.test.mjs"
pnpm run build:core
pnpm run typecheck:extensions
pnpm --filter @gsd/pi-ai run test
node --import tsx --test packages/gsd-agent-core/src/{agent-session,sdk}.test.ts src/tests/{model-registry-settle-readiness,provider-cli-readiness-all-models}.test.ts
```

`pnpm run verify:pi-engine` runs the sync and installer in a temporary directory, then compares source, tests, catalogs, schemas, install locks, documents, the reference generator and package manifests for all eight packages. The fast CI checks run this command too. A tag that resolves to a different commit fails before staging.

A change in `packages/pi-*/src` or `scripts/pi-overlay` starts the Windows job in CI. A refresh of the generated model catalog alone does not. No pull request job runs on macOS for these paths, so check that system by hand.

### Weekly check

The read-only [Check Pi upstream workflow](../../.github/workflows/pi-upstream.yml) runs on Mondays at 09:23 UTC and on manual dispatch. If npm latest differs from the pin, the job reports the candidate and stages it to print the lists from step 1. A failed job calls for review. It never updates the pin, pushes code or opens a pull request. Use the steps above to review the candidate and remove overrides that now match upstream.

`scripts/vendor-pi.cjs`, `scripts/vendor-pi-deps.cjs`, and `scripts/vendor-pi-coding-agent-core.cjs` are not the upgrade path. Do not run them when the cache was fetched at a tag other than the pinned ref. A mismatched cache exits non-zero before copying.

File-by-file disposition for the overlay is [pi-overlay-triage.md](./pi-overlay-triage.md). The plan is [../plans/2026-11-25-1707-refactor-pi-engine-host-plan.md](../plans/2026-11-25-1707-refactor-pi-engine-host-plan.md).

Seam config remains `scripts/pi-seam.json`. Prefer incremental shims over restoring entire pre-vendor files (`model-registry.ts` and `settings-manager.ts` broke v0.75.5 compat when restored whole in Phase 2).

## GSD patches that must survive vendoring

Every row must have a matching entry in `scripts/pi-upstream.json` → `patchAllowlist`.

| Area | Location | Purpose |
|---|---|---|
| Clean seam | `packages/gsd-agent-core`, `packages/gsd-agent-modes` | Session, SDK, modes, CLI |
| Type seam | `packages/pi-coding-agent/src/core/gsd-seam-types.ts` | Avoid compile-time pi ↔ agent-core cycle |
| Session types | `packages/pi-coding-agent/src/core/extension-session-types.ts` | Re-export session types from `@gsd/agent-core` |
| External usage accounting | `packages/pi-coding-agent/src/core/session-manager.ts` | `addExternalUsage`, durable `external-usage` custom entries, `getUsageTotals({ includeExternalUsage })` (#2821, #2836) |
| Ambient shim | `packages/pi-coding-agent/src/agent-core.d.ts` | Extension types without package dep |
| Extension loader | `packages/pi-coding-agent/src/core/extensions/loader.ts` | `@gsd/agent-*`, `@earendil-works/*` aliases |
| GSD core files | `model-discovery.ts`, `discovery-cache.ts`, `models-json-writer.ts`, `package-commands.ts`, `local-model-check.ts`, `capability-patches.ts`, `bash-interceptor.ts`, `constants.ts` | Provider discovery, offline mode, capability patches |
| Keybindings | `packages/gsd-agent-core/src/keybindings.ts` | Legacy `AppAction` names + `app.*` keybinding map (pi re-exports via shim) |
| Model registry shims | `packages/pi-coding-agent/src/core/model-registry.ts` | `discoverModels`, `isAllLocalChain`, `getApiKey`, GSD auth modes |
| Settings shims | `packages/pi-coding-agent/src/core/settings-manager.ts` | Adaptive TUI, compaction override, gitignore picker |
| Interactive stream dedup | `packages/gsd-agent-modes/src/modes/interactive/controllers/chat-controller.ts`, `packages/gsd-agent-modes/src/modes/interactive/components/chat-turn-connect.ts` | Reconcile mismatched tool IDs across event streams |
| pi-tui shims | `style.ts`, `editor-keybindings.ts`, `Container.detachChildren`, `Markdown.maxLines`, `Input.secure`, `Image.getDimensions` | GSD interactive mode compat |
| pi-ai shims | `ServerToolUse` / `WebSearchResult` types, `server_tool_use` event, `supportsXhigh()` | GSD content blocks + thinking level |
| Host-compat barrels | `packages/pi-ai/src/host-compat.ts`, `packages/pi-coding-agent/src/host-compat.ts` | Re-export GSD surfaces trimmed from Pi package roots |
| Models catalog helpers | `packages/pi-ai/src/gsd-models-catalog.ts` | Catalog overlay type guards for host registration |
| Kimi Coding usage estimate | `packages/pi-ai/catalog/providers/kimi-coding.ts`, `packages/pi-ai/test/providers.test.ts` | Use [Kimi API rates](https://platform.kimi.ai/docs/pricing/chat) for K3.2 Flash, including the default five-minute cache write |
| Generated model catalog | `packages/pi-ai/src/models.generated.ts`, `packages/pi-ai/src/providers/*.models.ts` | Machine-refreshed by `update-model-catalog` / `catalog/generate.ts` (not upstream Pi vendor output) |
| Moonshot tool schema | `packages/pi-ai/src/utils/moonshot-tool-schema.ts` | Sanitize tool schemas for Moonshot providers |
| GitHub Copilot OAuth URL | `packages/pi-ai/src/auth/oauth/github-copilot.ts` | Host helper for Copilot base URL |
| API-family predicates | `packages/pi-ai/src/providers/api-family.ts` | `isAnthropicApi` / `isOpenAIApi` / `isGeminiApi` / `isBedrockApi` (ADR-012) |
| Tool JSON repair | `packages/pi-ai/src/utils/repair-tool-json.ts` | `hasXmlParameterTags` / `repairToolJson` for CLI stream adapters |
| Config value helpers | `packages/pi-coding-agent/src/core/resolve-config-value.ts` | Allowed command prefix resolution |
| Skills loader | `packages/pi-coding-agent/src/core/skills.ts` | Host skill discovery re-exports |
| Shell helpers | `packages/pi-coding-agent/src/utils/shell.ts` | Process-tree kill + command sanitize |
| Process tree termination | `packages/pi-coding-agent/src/utils/terminate-process-tree.ts` | Cross-platform `terminateProcessTree` (Windows descendant sweep via `@gsd/native`) |
| Provider display names | `packages/pi-coding-agent/src/core/provider-display-names.ts` | Built-in provider label map for interactive auth selectors |
| Slash commands list | `packages/pi-coding-agent/src/core/slash-commands.ts` | Browser-safe builtin list (no `config.ts` / Node fs import) |
| Codex responses stream | `packages/pi-ai/src/api/openai-codex-responses.ts` | GSD-friendly nested Codex error formatting |
| Provider readiness | `packages/pi-coding-agent/src/core/provider-readiness.ts` | External-CLI settleReadiness / isReady policy |
| Bash tool | `packages/pi-coding-agent/src/core/tools/bash.ts` | GSD timeout_ms schema and session env guards |
| Extension discovery | `packages/pi-coding-agent/src/core/extension-discovery.ts` | Export getAliases for GSD extension loader |
| Resource loader | `packages/pi-coding-agent/src/core/resource-loader.ts` | extensionPathsTransform for installed extensions |
| TUI terminal | `packages/pi-tui/src/terminal.ts` | Non-TTY / isTTY guards for GSD tests |
| TUI main screen | `packages/pi-tui/src/tui-main-screen.ts` | GSD differential main-screen render |
| TUI alignment | `packages/pi-tui/src/tui-main-screen-alignment.ts` | Shrink/seam helpers for differential render |
| OAuth providers list | `packages/pi-ai/src/oauth-gsd-compat.ts` | Descriptor-only built-in OAuth catalog (incl. xAI) for onboarding `oauthAvailable`; login via ModelRuntime |
| Env API key vars | `packages/pi-ai/src/env-api-keys.ts` | Export `getApiKeyEnvVars` for GSD auth selector UI |
| Tool argument normalization tests | `packages/pi-ai/src/utils/tests/normalize-tool-arguments.test.ts` | Regression coverage for shared validation/transcript argument normalization |
| **Claude tool schemas** | `packages/pi-ai/src/providers/google-shared.ts` | Cloud Code Assist / Claude `input_schema` sanitization (`toClaudeInputSchemaRoot`, `normalizeClaudeToolSchemaForGoogle`) |
| **Claude schema tests** | `packages/pi-ai/test/google-shared-convert-tools.test.ts`, `src/resources/extensions/gsd/tests/claude-tool-schema-golden.test.ts` | Golden B regression |
| Engine pin in the user agent | `packages/pi-ai/src/utils/version.ts`, `packages/pi-ai/test/identity.test.ts` | `PI_AI_VERSION` stays the vendored v1.10.0 pin. `@gsd/pi-*` `package.json` versions stay the GSD release |
| OAuth cache breakpoint | `packages/pi-ai/src/providers/anthropic.ts` (`buildParams`) | Drop `cache_control` from the constant Claude Code identity block when a real system prompt follows — the trailing breakpoint already covers it; saves one of Anthropic's 4 cache breakpoints |
| OAuth cache breakpoint test | `packages/pi-ai/test/cache-retention.test.ts` | Regression coverage for single-breakpoint OAuth system array |
| Bedrock image limit test | `packages/pi-ai/test/providers.test.ts` | Checks the image limit on every Bedrock vision model, so a catalog refresh that drops one model ID does not fail the test |
| Live context | `packages/pi-ai/src/utils/overflow.ts`, `packages/pi-ai/src/utils/estimate.ts` | Use the last call’s context for silent overflow and the next output limit when a provider sums usage across a turn (#2358, #3459) |
| External tool results | `packages/pi-agent-core/src/agent-loop.ts`, `packages/pi-agent-core/test/external-result.test.ts` | Keep completed results without running the tools again or requesting another assistant turn (#654, #3459) |
| `cacheRetention` passthrough | `packages/pi-agent-core/src/agent.ts` (`AgentOptions.cacheRetention`, `Agent.cacheRetention`, `createLoopConfig`) | Threads a settable prompt-cache TTL preference into `AgentLoopConfig`/`StreamOptions` — previously the field existed on `StreamOptions` but nothing populated it for the `Agent` class (only the separate, unused `AgentHarness` had it) |
| `cacheRetention` passthrough test | `packages/pi-agent-core/test/agent.test.ts` | Regression coverage for `cacheRetention` reaching `streamFn` options, pattern-matched off the existing `sessionId` passthrough test |
| `cacheRetention` setting test | `packages/pi-coding-agent/test/settings-manager.test.ts` | Regression coverage for `getCacheRetention`/`setCacheRetention` persistence, pattern-matched off `httpIdleTimeoutMs` |
| Pi install lock | `packages/pi-coding-agent/install-lock/package-lock.json` | Keep `ws` at 8.23.4 and preserve the published agent’s exact minimatch and semver requirements. GSD does not install from this file. Remove only when the upstream lock resolves `ws` 8.23.4 or a later patched version (Pi v1.11.0 locks 8.23.1). Otherwise regenerate the overlay against the new pin |
| Theme path | `packages/pi-coding-agent/src/theme/` | Shared theme (not under `modes/`) |
| Copy assets | `packages/pi-coding-agent/scripts/copy-assets.cjs` | Theme + LSP assets |
| Root staging | `scripts/copy-themes.cjs`, `scripts/copy-export-html.cjs` | Bun binary / pkg layout |

## CI boundary

```bash
npm run verify:pi-boundary
npm run verify:pi-patches
```

Fails if `packages/pi-*/src/` imports `@gsd/agent-*` or `@opengsd/*` outside the allowlist, or if pi-* files change without `patchAllowlist` coverage.

`verify:pi-boundary` also chains `bash scripts/check-mcp-bridge-boundary.sh`, which fails if `packages/mcp-server/src/workflow-tools.ts` imports core GSD extension modules (`bootstrap/write-gate`, `bootstrap/dynamic-tools`, `gsd-db`, `state`, `preferences`, `db-writer`, `doctor`, `journal`, `milestone-ids`) directly instead of through `src/resources/extensions/gsd/mcp-bridge.ts`.

## Tool schema authoring

GSD extension tools must pass golden B when sanitized for Claude. Authoring rules: [tool-schema-authoring.md](./tool-schema-authoring.md).

## Legacy names

Docs and extension loader still accept `@mariozechner/pi-*` during transition. New code should reference `earendil-works/pi` and `@earendil-works/pi-*`.

## Coding agent dependency patches

`scripts/apply-gsd-pi-package-json.cjs` pins minimatch 11.0.10 and semver 7.8.6 when generating the workspace coding agent manifest. Keep the release version in the workspace and omit the manifest from the overlay. Retire these pins once upstream includes both fixes. Compare them with Pi's dependencies in every update. The separate Pi installer lock follows the published agent’s requirements. Update it with the next Pi pin and mirror its lockfile under `scripts/pi-overlay/`.

## Known limitations after v0.75.5 vendor

- **Provider discovery** is wired via `ModelRegistry.discoverModels()` + `model-discovery.ts` adapters; cache at `~/.pi/agent/discovery-cache.json`. Static providers (Anthropic, Bedrock) still have no runtime discovery.
- **GSD content blocks** (`serverToolUse`, `webSearchResult`) use type guards in agent-modes (`gsd-content-blocks.ts`) rather than extending upstream `AssistantMessage.content` unions (avoids breaking pi-ai providers).
- **Extension context** uses optional `setCompactionThresholdOverride` and legacy keybinding action names; upstream uses `app.*` keybinding IDs internally.
- **Cloud Code Assist** requires strict Claude tool schemas; sanitizer in `google-shared.ts` plus golden B tests are mandatory overlay deltas.
