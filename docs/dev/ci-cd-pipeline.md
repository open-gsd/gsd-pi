# CI/CD Pipeline Guide

## Overview

**There is no publish pipeline that runs on merge.** `ci.yml` gates PRs and
pushes to `main`, and that is where automation stops. Every npm publish —
`@dev`, `@next`, and `@latest` — is a human running the **NPM Publish**
(`npm-publish.yml`) workflow by `workflow_dispatch`.

```
PR merged to main
        │
        ▼
   ci.yml (build, test, typecheck)   ← the merge gate
        │
        ├──▶ pipeline.yml            ← rebuilds the GHCR CI builder image only
        │                              (no npm publish, no dist-tag changes)
        │
        └──▶ (nothing else happens until a maintainer acts)

Maintainer runs NPM Publish (workflow_dispatch) with channel = dev | next | latest
        │
        ├── channel=dev    → publish + verify @dev from main
        ├── channel=next   → publish + verify @next from the selected ref
        └── channel=latest → publish + verify @dev from main FIRST,
                             then plan release + build and check all five native binaries,
                             then WAIT for the `prod` environment approval,
                             then publish @latest, tag, GitHub Release, Docker
```

A merged PR sits on `main` unpublished until someone dispatches that workflow.
Do not wait for a dist-tag to move on its own — it will not.

## For Contributors: Testing Your PR Before It Ships

### Install a Published Build

The dist-tags below only advance when a maintainer runs **NPM Publish**, so a
tag can lag `main` by any amount of time:

```bash
# Most recent manually published dev build
npx @opengsd/gsd-pi@dev

# Most recent manually published next build
npx @opengsd/gsd-pi@next

# Stable production release
npx @opengsd/gsd-pi@latest    # or just: npx @opengsd/gsd-pi
```

### Using Docker

Only `:latest` and `:<version>` are pushed (by the `prod-release` job):

```bash
# Stable
docker run --rm -v $(pwd):/workspace ghcr.io/open-gsd/gsd-pi:latest --version

# A specific release
docker run --rm -v $(pwd):/workspace ghcr.io/open-gsd/gsd-pi:<version> --version
```

### Checking if a Fix Landed

1. Confirm the PR merged to `main` — that alone does **not** publish anything.
2. Check the current dist-tags: `npm view @opengsd/gsd-pi dist-tags`
3. If your fix is not in the version those tags point at, it has not been
   published yet. Ask a maintainer to run **NPM Publish** for the channel you
   need.

## For Maintainers

### Pipeline Workflows

| Workflow | File | Trigger | Purpose |
|----------|------|---------|---------|
| CI | `ci.yml` | PR + push to `main`/`dev`/`test`/`hotfix/**` (+ manual dispatch) | Build, test, typecheck — **the merge gate** |
| NPM Publish | `npm-publish.yml` | `workflow_dispatch` only | Publishes `@dev` or `@next`. For `@latest`, verifies `@dev`, builds and checks all five native binaries, then waits for `prod` approval |
| Builder Image | `pipeline.yml` | After CI completes on `main`, or manual dispatch | Rebuilds `ghcr.io/open-gsd/gsd-ci-builder:latest` when `Dockerfile`, `package.json`, or `pipeline.yml` changed. Publishes nothing to npm |
| Native Binaries | `build-native.yml` | `workflow_dispatch` only | Cross-compile platform binaries; optional token-auth bootstrap publish |
| Model Catalog | `update-model-catalog.yml` | Weekly (Tuesday 09:17 UTC) + manual dispatch | Updates the generated model catalog and opens a PR for human review |
| Dependabot Auto-merge | `dependabot-auto-merge.yml` | Dependabot PRs | Syncs the lockfile and turns on squash auto-merge for eligible updates; major updates stay manual |
| Dev Cleanup | `cleanup-dev-versions.yml` | Weekly (Monday 06:00 UTC) | Unpublish `-dev.` versions older than 30 days |
| Agent Workflow Guard | `agent-workflow-guard.yml` | PR changes to workflow files | Blocks workflow diffs that expand `allowed_non_write_users` |
| AI Triage | `ai-triage.yml` | Issues: opened/edited/reopened; PRs: opened/reopened; trusted `issue_comment` with `/rerun-triage` | Automated classification (not on every push) |
| Issue Dedupe | `issue-dedupe.yml` | Opened/edited/reopened issues + manual dispatch | Posts likely duplicate candidates once per issue |
| Issue Lifecycle | `issue-lifecycle.yml` | Label changes + schedule + manual dispatch | Adds lifecycle guidance comments and sweeps stale `needs-info` issues |

**CI optimization:** GitHub Actions minutes were reduced ~60-70% (~10k → ~3-4k/month) through workflow consolidation and caching improvements.

**CI refactor (2026-05):** Single `fast-gates` job, shared Linux build and parallel tests, path-gated Windows/Docker checks, and coverage moved out of the core CI path. Local parity: `verify:fast`, `verify:pr` (fast loop), **`verify:merge`** (PR blocking). See [Test confidence stack](./test-confidence-stack.md).

**Publish workflow hardening:**

- **Shallow clones** — downstream jobs use shallow checkout + shared build artifacts
- **pnpm cache** — the prerelease publish, prerelease verify, and production release jobs in `npm-publish.yml` use `cache: pnpm` on `setup-node`, saving ~1-2 min per job on repeat runs
- **Bounded propagation wait** — the shared publisher waits up to 40 minutes for transient metadata, tarball, or dist-tag visibility, with 5s exponential backoff capped at 30s and progress logs. `NPM_PUBLISH_VERIFY_TIMEOUT_MS` can configure the deadline. Each verification npm call is limited to the remaining budget (at most five minutes). Authentication errors, invalid identity metadata, integrity mismatches, and different downloaded bytes remain terminal. The loop never republishes.
- **Artifact identity guard** — main, prerelease, workspace, and native packages are packed once with lifecycle scripts disabled and published from that exact tarball. `scripts/publish-npm-package.mjs` accepts an existing version or concurrent publish only when the requested dist-tag, registry SHA-512 integrity, and downloaded tarball bytes all match the intended artifact. Fresh publishes pass the same check. Registry errors are not treated as absence; missing or ambiguous integrity fails closed. `gitHead` and provenance source metadata are not substitutes for artifact identity. A rebuilt artifact that differs, even at the same source commit, requires a new release version.
- **dist-tag mutation is not automated** — npm trusted publishing authenticates `npm publish`, not dist-tag moves. When a version already exists and the tag points elsewhere, the workflow stops and prints the manual escape hatch: `npm dist-tag add @opengsd/gsd-pi@<version> <channel>`
- **Security hardening** — `${{ }}` expressions are passed through `env:` variables rather than interpolated directly into `run:` blocks, to prevent command injection vectors
- **Merge-queue PR uses `RELEASE_PAT`** — `GITHUB_TOKEN` cannot create PRs on this repo. The GitHub Release is created after the tag and before that PR so a PR-create failure cannot leave npm published with no GitHub Release

### CI job tiers

See [Test confidence stack](./test-confidence-stack.md) for the code-area → runner → local command map.

| Tier | Job(s) | When | Blocks merge? |
|------|--------|------|---------------|
| Fast gates | `fast-gates` | Every PR/push (secrets, docs injection, skill refs, PR policy, tier-map drift) | Yes |
| Build | `build` | `heavy-code-changed=true` builds the native addon, core and web host | Yes |
| Linux tests | `unit` (3 parts), `integration`, `package-e2e` | After a successful heavy build | Yes |
| External CLI | `external-cli-provider` checks Claude Code text and JSON print on Windows and macOS | After a successful heavy build | Yes |
| Oldest Node | `node22-smoke` | Heavy changes; starts the built CLI on Node 22.19.0 | Yes |
| Aggregate | `ci-gate` | Always checks every job, including `workflow-lint` and `native-attended` | Yes |
| Coverage | `Coverage report` workflow | Manual, weekly schedule, or PR labeled `coverage` | Separate workflow |
| Platform | Docker e2e step in `package-e2e`, `windows-portability` | Path-gated; Docker runs only when `docker-changed=true`, Windows runs for portability or Windows smoke changes | Yes when triggered |
| Platform (warn) | Windows e2e smoke step inside `windows-portability` | `windows-e2e-changed=true` | **No** (`continue-on-error: true`) |

Each Linux test job installs dependencies with scripts enabled and restores both the portable build and the Linux web archive. A failed install triggers native header setup and one more install. A second failure stops the job.

`scripts/run-unit-shard.mjs` reads the patterns from `test:unit:compiled`, sorts the paths and assigns every third file to each part. Part 1 runs the performance baseline alone first. Each part checks its completed files and lists the ten slowest. Package validation and package tests run sequentially because validation edits package manifests.

`ci-gate` requires successful fast gates and workflow lint. A conditional job may skip only when its classifier rules allow it. The gate checks each unit part's counts and warns when total skips exceed the 76 seen at `4f90df457`. Compare the other suite summaries against the same revision before accepting a change to test coverage.

Before review, run `npm run verify:merge:needed`. For heavy changes run `npm run verify:merge` and check the separate performance, daemon and G8 gates in CI. Otherwise run `verify:fast` and targeted checks.

### Build-Relevant Change Detection

`scripts/ci-classify-changes.sh` (run inside `fast-gates`) classifies the diff before expensive jobs run.

- **Skipped when doc/metadata only:** `build`, Linux test steps, Docker e2e, `windows-portability`
- **Still runs:** `fast-gates` (all security and policy scans), `workflow-lint` and `ci-gate`
- **`web-changed`:** reserved for future path gating (web host always builds in `build` because `validate-pack` requires `dist/web/standalone/server.js`)

### Prompt Injection Scan

`fast-gates` runs `scripts/docs-prompt-injection-scan.sh` against the PR merge base (`CI_DIFF_REF`, not hardcoded `origin/main`). It scans documentation prose (excluding fenced code blocks) for patterns that could manipulate LLM behavior when docs are ingested as context:

- **System prompt markers** — `<system-prompt>`, `<|im_start|>system`, `[SYSTEM]:`
- **Role/instruction overrides** — `ignore previous instructions`, `you are now`, `new instructions:`
- **Hidden HTML directives** — `<!-- PROMPT:`, `<!-- INSTRUCTION:`
- **Tool call injection** — `<tool_call>`, `<function_call>`, `<invoke`
- **Invisible Unicode** — zero-width character sequences that hide directives

Content inside fenced code blocks (` ``` `) is excluded — patterns in code examples are expected and legitimate.

**False positives:** Add exceptions to `.prompt-injection-scanignore` using the same format as `.secretscanignore` (one pattern per line, `file:regex` for file-scoped exceptions).

### Gating Tests

`ci.yml` is the merge gate. Key gating tests include:

- **Unit tests** (`npm run test:unit`) — includes `auto-session-encapsulation.test.ts` which enforces that all auto-mode state is encapsulated in `AutoSession`, plus dispatch loop regression tests that exercise the full `deriveState → resolveDispatch → idempotency` chain without an LLM. Any PR adding module-level mutable state to `auto.ts` will fail CI.
- **Integration tests** (`npm run test:integration`)
- **E2E tests** (`npm run test:e2e`)
- **Extension typecheck** (`npm run typecheck:extensions`)
- **Package validation** (`npm run validate-pack`)

`npm-publish.yml` re-runs its own gates on every dispatch, because
`npm publish --ignore-scripts` skips the `prepublishOnly` hook:

- **Extension typecheck** (`npm run typecheck:extensions`) and **version sync** (`npm run verify:version-sync`) — `prepublishOnly` parity, run after version stamping
- **Smoke tests** (`npm run test:smoke`) — against the freshly built `dist/loader.js`, then again in `prerelease-verify` against the globally installed published package
- **Native platform packages** (`npm run verify:native-platform-packages`) and **package validation** (`npm run validate-pack`)
- **Live regression tests** (`npm run test:live-regression`) — against the installed prerelease binary, and again against the release build in `prod-release`
- **Auto-mode acceptance bed** (`npm run test:auto-acceptance`) — a blocking `prerelease-verify` gate against the globally installed published binary; `channel=latest` must pass this gate on `@dev` before production release planning can begin
- **Live provider check** — every fresh or resumed `latest` release needs a successful [short check](#short-live-provider-check) or a logged exception. The longer `test:live-workflow` stays optional and blocks publication when selected with `run_live_tests=true`.
- **Release verification** (`node scripts/verify-npm-release.mjs <version>`) — final gate confirming the main, engine, and workspace packages are all on npm at the release version before the tag is pushed

### Publishing a Prerelease (`@dev` / `@next`)

1. In GitHub Actions, run **NPM Publish**.
2. Set `channel` to `dev` or `next`. `dev` defaults to `main`. For `next`, supply a reviewed branch or SHA in `ref` because the default `next` branch does not currently exist.
3. Leave `publish_auth` at `trusted` (OIDC) unless you are bootstrapping a package that does not exist on npm yet — see [First-time packages](#first-time-packages-bootstrap-with-token).
4. `prerelease-publish` builds, stamps the prerelease version, runs the gates, publishes with `--tag <channel>`, and polls npm until the version installs. `prerelease-verify` then installs the published package globally and runs the installed-binary gates listed above.

Nothing moves to `@latest` as a side effect of this. A production release is a separate dispatch.

### Publishing a Production Release (`@latest`)

1. Pause merges until the release commit is ready. Start a **new** NPM Publish run on `main` with `channel=latest`. Do not re-run workflows from before the provider check was added. This always uses `main`, ignoring the `ref` input. Leave `production_version` blank for automatic versioning. To choose the version for this run only, enter a stable `X.Y.Z` without a `v` prefix. Production planning rejects versions at or below either the latest stable tag or the package version. If you start a new run to finish a failed release, enter the same version again. The log shows both the automatic and selected versions. Breaking changes still appear first.
2. By default, `prerelease-publish` publishes `@dev` from `main`. On a [resumed run](#recover-a-dev-artifact-after-registry-validation), `prerelease-resume` recovers the existing package. After `prerelease-verify`, approve `live-providers`. Once that job succeeds, `prod-release-plan` generates the changelog and computes the version. Both paths require the same full source SHA from publication through planning. If `main` moves, start a new run from current `main` with an empty `resume_prerelease_run`.
3. `prod-native-build` builds all five native binaries. It builds the Apple silicon and Intel binaries on `macos-15` for macOS 11 and later, and the Linux x64 binary on `ubuntu-24.04`.
4. `prod-native-check` downloads the native artifacts and checks that all five `gsd_engine.node` files are present and nonempty. If any file is missing or empty, the workflow stops before requesting production approval.
5. Approve `prod` only after checking that **Check live providers** passed or reading its logged `off` exception. Reject runs missing the job. Click **Review deployments** → select `prod` → **Approve**.
6. After approval the workflow re-checks that `main` has not moved, bumps and commits the version, publishes the matching `@opengsd/engine-*` packages, verifies they are visible on npm, publishes the `@opengsd` workspace packages, publishes `@opengsd/gsd-pi@latest`, runs `verify-npm-release.mjs`, pushes the release commit and `v<version>` tag, creates the GitHub Release, pushes the Docker images, and opens a back-merge PR from `main` into `next` if needed.

If a step fails after the version is already on npm, the dist-tag may be left behind — trusted publishing cannot move it. Move it by hand:

```bash
npm dist-tag add @opengsd/gsd-pi@<version> <channel>
```

### Rolling Back a Release

If a broken version reaches production:

```bash
# Roll back npm
npm dist-tag add @opengsd/gsd-pi@<previous-good-version> latest

# Roll back Docker
docker pull ghcr.io/open-gsd/gsd-pi:<previous-good-version>
docker tag ghcr.io/open-gsd/gsd-pi:<previous-good-version> ghcr.io/open-gsd/gsd-pi:latest
docker push ghcr.io/open-gsd/gsd-pi:latest
```

For `@dev` or `@next`, roll back the same way (`npm dist-tag add`) or re-run **NPM Publish** for that channel from a good ref. Nothing overwrites those tags on its own.

### Short live provider check

Run **NPM Publish** from `main`. Keep `live_provider_check=required` (default). The Linux job installs the exact verified dev version and checks the SHA-512 of a recovered tarball. It runs GSD through Anthropic and Claude Code with `claude-haiku-5-5`, and OpenAI with `gpt-6-luna`. Each must run `node mark.js` once and include exactly one copy of its random marker word in the final answer. This covers API keys only. Pull requests use loopback stand-ins in `test:e2e`.

Keep the keys in `live-providers` only. The final step passes them on standard input to a local relay with a clean environment. The relay supplies each key only to its matching API. The installed programs run as the same runner user, so this does not isolate them from the relay. Review the candidate and use dedicated keys with low spending limits.

Only Bash is offered. The relay limits each request to 96 KiB and 4,000 output tokens, with 240,000 input bytes per provider across attempts. Each attempt has 120 seconds and three requests. Claude Code also has three turns, a $0.05 budget per start and one start per attempt. A connection loss or HTTP 429, 500, 502, 503, 504 or 529 can trigger one fresh attempt after 30 seconds, only before the command runs. Credit and budget errors stop immediately. Total request limits are four per direct provider and six for Claude Code. At the measured 44–47 KB request sizes, estimate about $0.01 per check. Prices and token counts vary.

Missing keys, failed tasks and skipped jobs stop planning. **During an outage**, start a new NPM Publish run on unchanged `main` with `channel=latest`, `resume_prerelease_run=<failed run>`, `live_provider_check=off` and a one-line public `live_provider_reason`. Use the numeric ID of the run that first published dev, even if someone retried it. This avoids rebuilding the same version with different bytes. Approve `live-providers` even for `off`. The warning and summary record the actor, UTC time and reason. Never put secrets in the reason.

#### Ten paid trials before rollout

With owner authorization, run this Bash block from the reviewed checkout on a disposable Linux x64 host with Node 24. It tests the current published CLI ten times without starting a release (about $0.10 total). Use temporary trial keys. If two trials fail, stop, investigate and repeat the trials before relying on the gate. The workflow does not track trials. The first `latest` run already requires a passing check or a logged exception.

```bash
(
  set +x
  dir=$(mktemp -d) || exit 1
  trap 'rm -rf "$dir"' EXIT
  npm install --prefix "$dir" --ignore-scripts @opengsd/gsd-pi@latest @anthropic-ai/claude-code@latest || exit 1
  read -rs -p 'Anthropic trial key: ' anthropic
  read -rs -p 'OpenAI trial key: ' openai
  failures=0
  for trial in {1..10}; do
    echo "Trial $trial"
    env -i PATH="$PATH" HOME="$dir" GSD_SMOKE_BINARY="$dir/node_modules/.bin/gsd" \
      CLAUDE_BINARY="$dir/node_modules/@anthropic-ai/claude-code-linux-x64/claude" \
      node tests/live/provider-check.ts <<< "$anthropic"$'\n'"$openai" || failures=$((failures + 1))
    if [ "$failures" -gt 1 ]; then echo "Two failures. Stop rollout."; exit 1; fi
  done
  echo "$failures of 10 failed"
)
```

### GitHub Configuration Required

Before merging the provider check, configure the environments below and complete the [ten trials](#ten-paid-trials-before-rollout). After merging, start a fresh NPM Publish run from `main`.

| Setting | Value |
|---------|-------|
| npm Trusted Publisher workflow filename | `npm-publish.yml` (for every package in the release set) |
| Environment: `dev` / `next` | Prerelease publishing. The dev leg of latest uses `dev`. |
| Environment: `prod` | Limit to `main`, require owner review and disable admin bypass. |
| Secret: `NPM_TOKEN` | Delete the repository secret. All ten release packages use trusted publishing. |
| Environment: `npm-cleanup` | Weekly unpublishing requires a separate `NPM_CLEANUP_TOKEN` scoped to the CLI. Restrict to `main` with no reviewer so scheduled cleanup can run. Cleanup warns and skips without the token. |
| Secret: `RELEASE_PAT` | Prod release checkout, tag push, and the merge-queue version-bump PR when branch rules reject a direct push to `main`. `GITHUB_TOKEN` cannot create PRs on this repo. |
| Environment: `live-providers` | Allow only the `main` branch, require owner review and disable admin bypass. Store `LIVE_TEST_ANTHROPIC_API_KEY` and `LIVE_TEST_OPENAI_API_KEY` here only. |
| Secret: `OPENAI_API_KEY` | Existing key for the optional longer live workflow |
| Secret: `DISCORD_CHANGELOG_WEBHOOK` | Optional — release announcement; the step tolerates a missing webhook |
| GHCR | Enabled for the `open-gsd` org |

If a new package requires `publish_auth=token`, keep `NPM_TOKEN` in protected environments with main-only dispatch, owner review and no admin bypass. Check the selected ref before approving. For `channel=latest`, token fallback needs **both** `dev` for the prerelease CLI and `prod` for stable engines and workspaces. The stable CLI still uses trusted publishing. A standalone prerelease uses its own `dev` or `next` environment.

### npm Trusted Publishing (all packages)

npm [trusted publishing](https://docs.npmjs.com/trusted-publishers) binds each package to a single GitHub Actions workflow filename. It can only be configured **after** a package already exists on npm — you cannot set it up for packages that return 404.

#### First-time packages (bootstrap with token)

Build Native Binaries refuses full stable publishes before uploading any package. Use NPM Publish for stable and `next` CLI releases. Build Native Binaries still supports dry builds and engine-only bootstrap. With `npm-bootstrap` limited to `main`, a full `next` publish cannot run there while the root version is stable.

Use these steps only for a new `@opengsd/engine-*` package missing from npm.

1. Create an npm [automation token](https://www.npmjs.com/settings/opengsd/tokens) with **Publish** access to the `@opengsd` scope (must be allowed to create new packages under the org).
2. Add **`NPM_TOKEN`** to the protected **`npm-bootstrap`** environment only. Remove it after bootstrap.
3. Run [Build Native Binaries](https://github.com/open-gsd/gsd-pi/actions/workflows/build-native.yml):
   - `publish`: **true**
   - `platform_packages_only`: **true**
   - `publish_auth`: **token** ← required for packages that do not exist yet
4. Confirm all five packages resolve: `npm view @opengsd/engine-darwin-x64 version` (and the other four).
5. **Then** configure trusted publishing on each package as described below.
6. Re-run **NPM Publish** with the desired channel.

The publish step reuses only byte-identical packages already on npm and attempts all five platforms before failing, so one error does not leave the rest unattempted. An identity mismatch blocks the release; do not move a tag to bless different bytes.

#### Trusted publishing (after first publish)

Configure **every** package on [npm package settings](https://www.npmjs.com/settings/opengsd/packages) → package → **Publishing access** → **Trusted Publisher**. Use `npm-publish.yml` for the root package, every native engine package, and every publishable workspace package returned by `node scripts/lib/npm-release-packages.cjs`; that script is the authoritative release-set inventory.

For all packages: repository **`open-gsd/gsd-pi`**, environment **(none)**.

After trusted publishing is configured, use **NPM Publish** with `channel=latest` and `publish_auth=trusted` (default) for routine production publishes. The standalone **Build Native Binaries** workflow remains useful for manual binary builds and token-based bootstrap publishes, but trusted production native package publishing belongs to `npm-publish.yml` so the prod workflow can publish a single coherent version end to end.

### Docker Images

| Image | Base | Purpose | Tags |
|-------|------|---------|------|
| `ghcr.io/open-gsd/gsd-ci-builder` | `node:24-bookworm` | CI build environment with Rust toolchain | `:latest`, `:<date>` |
| `ghcr.io/open-gsd/gsd-pi` | `node:24-slim` | User-facing runtime | `:latest`, `:<version>` |

The runtime image is built and pushed only by the `prod-release` job in `npm-publish.yml`, so it exists only for approved `@latest` releases. There is no `:next` runtime tag.

The CI builder image is rebuilt by `pipeline.yml` when `Dockerfile`, `package.json`, or `pipeline.yml` changes on `main` (or on manual dispatch). It eliminates ~3-5 min of toolchain setup per CI run, and `npm-publish.yml` runs its prerelease job inside it.

## Live Test Suites

There is no recorded-fixture replay system. The suites that exercise a real binary are:

```bash
npm run test:smoke             # tests/smoke — CLI smoke tests against GSD_SMOKE_BINARY
npm run test:live-regression   # tests/live-regression — runtime regressions against an installed binary
npm run test:auto-acceptance   # tests/acceptance-bed — auto milestone flow against an installed binary
npm run test:live              # tests/live — real provider calls, needs API keys (GSD_LIVE_TESTS=1)
npm run test:live-workflow     # tests/live-workflow — real end-to-end workflow run
```

`test:smoke`, `test:live-regression`, and `test:auto-acceptance` read `GSD_SMOKE_BINARY` — point it at
`dist/loader.js` for a local build or at `$(which gsd)` for an installed
package, exactly as `npm-publish.yml` does.

## Version Strategy

| Tag | Published | Format | Who uses it |
|-----|-----------|--------|-------------|
| `@dev` | Manual **NPM Publish** with `channel=dev` (from `main`) | `2.27.0-dev.a3f2c1b` | Developers verifying fixes |
| `@next` | Manual **NPM Publish** with `channel=next` and a reviewed `ref` | Prerelease stamp | Early adopters, beta testers |
| `@latest` | Manual **NPM Publish** with `channel=latest` + `prod` environment approval | `2.27.0` | Production users |

The prerelease version stamp is produced by `npm run pipeline:version-stamp`;
platform package versions are synced by `npm run sync-platform-versions`.

With the cleanup token configured, old `-dev.` versions are removed weekly by `cleanup-dev-versions.yml` (30-day retention).

The standalone `test:live` command is separate from the release check. Only run paid tests locally with explicit authorization.

### Recover a dev artifact after registry validation

If a successful upload outlives the verification deadline, do not republish the version. Once npm exposes it, `resume_prerelease_run` selects a separate verification-only path for `channel=latest`. The original run must be complete. Recovery looks for exactly one published dev version whose SHA suffix matches current `main`. The verified npm certificate identifies the attempt that published it, including a later attempt after an earlier failure. That attempt must belong to the selected run and its checkout log and stamped version must match the full SHA and package version. GitHub CLI cryptographically verifies the downloaded tarball's npm Sigstore provenance, certificate source/workflow/run identity, subject SHA-512, and signed invocation. Missing, ambiguous, or mismatched evidence fails closed.

The recovered tarball and evidence are retained for 14 days. The normal prerelease tests install that exact tarball; production planning must still use the recovered source, and the production approval and source guards remain. No comparison against the lost original runner tarball is claimed. This path never calls the publication helper or changes its exact-byte retry contract.

Dispatch recovery from `main`. The short check still applies, including its [logged exception](#short-live-provider-check). Only the longer workflow remains opt-in. For subsequent newly published packages, `registry_verification_timeout_ms=7200000` allows two hours for npm validation without another publication attempt.
