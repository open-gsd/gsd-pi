# Test confidence stack

This document maps **what protects what** across local scripts and CI. Use it when you need merge confidence, not just a green `verify:pr`.

## Quick reference

| When | Run locally | CI equivalent | Blocks merge? |
|------|-------------|---------------|---------------|
| Every push | `npm run verify:fast` | `fast-gates` | Yes |
| Fast iteration while editing | `npm run verify:pr` | Parts of `build`, `unit` and `package-e2e` | No — not sufficient alone |
| Decide whether the heavy merge gate is needed | `npm run verify:merge:needed` | `fast-gates` path classification | No — advisory |
| **Before requesting PR review on heavy-code changes** | **`npm run verify:merge`** | `build` and most of `unit`, `integration` and `package-e2e` | Yes (when `heavy-code-changed`) |
| Full evaluation baseline | `npm run test:evaluation` | Partial (blocking tiers + auxiliary) | No |
| Repo-wide coverage report | `npm run test:coverage:full` | `Coverage report` workflow | Separate workflow |
| Coverage thresholds | `npm run test:coverage` | `Coverage report` workflow | Separate workflow |
| Docker paths changed | `npm run test:e2e:docker` | `package-e2e` Docker e2e step | Yes when triggered |
| Portability paths changed | Windows job + package tests | `windows-portability` | Yes when triggered |
| External CLI tool results | `GSD_SMOKE_BINARY="$PWD/dist/loader.js" pnpm run test:e2e:external-cli` | Linux `package-e2e` and the `external-cli-provider` matrix | Yes when `heavy-code-changed` |
| Windows smoke (experimental) | `npm run test:e2e:windows-smoke` | `windows-smoke-e2e` | **Warn only** (`continue-on-error`) |

**Node 26+:** `c8` depends on `yargs` v17, which breaks under Node 26’s module resolution. The repo pins `yargs@^18` via `package.json` `overrides` (CI uses Node 24).

Run the inventory anytime:

```bash
npm run audit:test-confidence
npm run audit:test-confidence -- --strict   # fail if tier map drifts from package.json
npm run audit:test-gaps                     # unwired tests, zero-test extensions, thin packages
npm run audit:test-gaps -- --strict-unwired # fail if any test file is unwired/unknown
npm run audit:test-matrix                   # per-source-file status matrix
npm run audit:test-matrix -- --strict       # fail unless the audit matrix is fully covered
npm run audit:test-matrix -- --write-report # regenerate docs/dev/test-evaluation-report.md
```

`audit:test-matrix --strict` is the repo audit definition for source coverage:
zero untested source files, zero critical/high untested files, zero source
files mapped only to unwired tests, zero unwired test files, and zero
unreachable test files. A source file can count as `indirect` when a reachable
suite-level test covers its package, root area, or extension even without a
same-stem test file.

## Test runners by code area

| Code area | Test runner | Invoked by | Notes |
|-----------|-------------|------------|-------|
| `src/` + GSD extension | `node --test` on compiled `dist-test/` | `test:unit` | Primary app unit tests; compile via `test:compile` |
| Extension integration suites | `node --test` + `resolve-ts.mjs` | `test:integration` | ollama, async-jobs, browser-tools, search-the-web, bg-shell, slash-commands |
| `packages/*` | `node --test` (compiled to dist-test) | `test:packages` | Every linkable package must have ≥1 test (`verify:workspace-coverage`) |
| `@gsd/pi-ai` vitest | `vitest run` | `pnpm --filter @gsd/pi-ai run test` | Wired into CI `package-e2e` and `verify:merge`. `run test` fails when the script is missing; the lifecycle form `pnpm test` does not. Not covered by `test:packages`. |
| Extensions with ≥5 source files | `tests/*.test.*` required | `verify:extension-coverage` | Enforced in `verify:merge` |
| `scripts/__tests__` | `node --test` | `verify:fast` | CI contract/policy regressions |
| `tests/e2e/` | `node --test` against built binary | `test:e2e` | Requires `GSD_SMOKE_BINARY=dist/loader.js` |
| Coverage (merged) | c8 across unit/integration/packages | `test:coverage:full` | Writes `coverage/lcov.info` + `coverage/file-index.json` |
| Coverage thresholds | c8 on GSD slice | `test:coverage` | Manual/scheduled coverage workflow |

## Enforcement philosophy

### Block merge (PR)

When `heavy-code-changed=true`, `build` compiles the native addon, core and web host. CI keeps the portable and web archives for three days so failed jobs can reuse them. After they expire, rerun the full workflow to rebuild them.

`node22-smoke` starts the built CLI on Node 22.19.0, the oldest supported version.

Three Linux jobs restore the build and run in parallel.

1. `unit` splits the compiled files across three runners. Part 1 runs the isolated performance baseline first. Each part checks the completed file list.
2. `integration` installs Chromium and runs the integration suites.
3. `package-e2e` runs extension type checks, package validation, workspace and extension coverage checks, package tests, `@gsd/pi-ai`, daemon tests, e2e and G8. Docker e2e runs when `docker-changed=true`.

The required `external-cli-provider` matrix checks Claude Code text and JSON print on Windows and macOS using the portable build and the published native engine. Linux runs the same file in `test:e2e` and also covers one headless auto turn and a synthetic Cursor replay. The [provider fixture](../../tests/e2e/README.md#external-cli-providers) uses a loopback API and needs no sign-in. NPM Publish runs it against the installed prerelease and again against the release build before publishing.

For `portability-changed=true`, `package-e2e` sets up the same Rust toolchain and cache as `build` before running native package tests. Other changes skip those native tests.

Each compiled package test file runs in its own process. A file fails when its final test summary is missing or reports a failure. `PACKAGE_TEST_CONCURRENCY` sets how many run at once. `PACKAGE_TEST_TIMEOUT_MS` (default `180000`) and `NATIVE_PACKAGE_TEST_TIMEOUT_MS` (default `600000`) set the time limit.

Run `npm run verify:merge:needed` first. For heavy changes, `npm run verify:merge` runs the main checks sequentially, including `verify:extension-coverage`. It needs Rust to build the native addon and stages it in `dist-test/native/addon/` for compiled tests. Check the separate performance, daemon and G8 results in CI.

`verify:fast` also runs:

- `scripts/__tests__/`
- `audit:test-gaps --strict-unwired`
- `audit:test-matrix --strict`

### Coverage workflow

- `test:coverage` — c8 thresholds (40/40/20/20) on the GSD slice
- `test:coverage:full` — merged coverage artifacts
- Runs manually, weekly, or on PRs labeled `coverage`

The workflow builds the native test addon from the checked-out Rust source and
sets `GSD_NATIVE_PREFER_LOCAL=1`. For compiled coverage suites, it copies that
addon into `dist-test/native/addon/` before merging the coverage artifacts.

### Warn or path-gate

- **Windows e2e smoke** — runs when Windows-relevant paths change but does not block merge today
- **Docker e2e** — required when docker paths change, skipped otherwise
- **Doc-only PRs** — skip build/test jobs intentionally; `fast-gates` still runs

## Why `verify:pr` still exists

`verify:pr` is a **fast inner loop** (~5–15 min): `build:core` → `typecheck:extensions` → `test:unit`.

It is intentionally lighter than CI. Do not treat a passing `verify:pr` as merge-ready when `verify:merge:needed` says the diff triggers the heavy Linux gate. Start with `verify:merge:needed`, then pay for `verify:merge` only when the path classification says it matters or when you want extra confidence.

`verify:full` is an alias for `verify:merge` (kept for backward compatibility).

## Known gaps (honest)

These are tracked limitations, not bugs to hide:

1. **Web UI** — many files rely on suite-level indirect coverage; use `audit:test-matrix` to separate named coverage from indirect coverage
2. **Windows smoke** — non-blocking until flake rate is acceptable
3. **Single-file extensions** — may rely on root-level suite coverage instead of dedicated extension-local tests

## Related docs

- [Test evaluation report](./test-evaluation-report.md) — regeneratable matrix snapshot
- [CI/CD Pipeline Guide](./ci-cd-pipeline.md) — promotion pipeline and workflow files
- [CONTRIBUTING.md](../../CONTRIBUTING.md) — local development commands
