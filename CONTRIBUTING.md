# Contributing to gsd-pi

We're glad you're here. gsd-pi is an open project and contributions are welcome across the entire codebase. We hold a high bar for what gets merged — not to be gatekeepers, but because every change ships to real users and stability matters.

Read [VISION.md](VISION.md) before contributing. It defines what gsd-pi is, what it isn't, and what we won't accept.

## Before you start

1. **Check existing issues.** Someone may already be working on it.
2. **Claim the issue.** Comment on the issue to get it assigned to you before writing code. This prevents duplicate work and wasted effort.
3. **No issue? Create one first** for new features. Bug fixes for obvious problems can skip this step.
4. **Architectural changes require an RFC.** If your change touches core systems (auto-mode, agent-core, orchestration), open an issue describing your approach and get approval before writing code. We use Architecture Decision Records (ADRs) for significant decisions.

### First-time contributors

We are not a fan of drive-by first-time contributions. If this is your first PR to gsd-pi, you **must** open an issue first describing the problem or feature, wait for a maintainer response, and link the issue in your PR. First-time PRs that show up with no prior issue will be closed without review. This is not optional — it exists because triaging unsolicited code from unknown contributors is more expensive than the contribution is worth.

Once you have one merged PR, this requirement no longer applies to you.

## Local development

### One-time setup (after cloning)

```bash
pnpm install --frozen-lockfile      # Install dependencies — MUST run first
pnpm run secret-scan:install-hook   # Install git hooks — run once
```

`pnpm install` creates workspace symlinks in `node_modules/@gsd/*` and `node_modules/@opengsd/*` pointing to `packages/`. These are required for builds and tests to resolve packages correctly.

Run `pnpm run secret-scan:install-hook` once after cloning. It installs a pre-commit hook that blocks commits containing hardcoded secrets or credentials. Conventional Commits format is validated by CI on push.

### Day-to-day development

```bash
pnpm run build    # Build
pnpm test         # Run tests
```

To iterate faster, test only what you changed instead of the full suite:

```bash
pnpm run test:changed:src              # run unit tests for your modified source files
pnpm --filter @gsd/<package> test      # run one workspace package's tests
```

If `pnpm run build` fails after running tests (e.g. `Cannot find module '@gsd/*'` errors), run `pnpm install --frozen-lockfile` first to restore workspace symlinks, then try again.

### Before pushing

CI is tiered to match local scripts. See [Test confidence stack](docs/dev/test-confidence-stack.md) for the full map.

```bash
pnpm run verify:fast    # ~1–3 min: same scans as CI fast-gates (secrets, docs injection, skill refs)
pnpm run verify:pr      # ~5–15 min: fast inner loop — build:core → typecheck:extensions → test:unit
pnpm run verify:merge:needed  # decide whether this diff really needs the full merge gate
pnpm run verify:merge   # ~20–60+ min on large diffs: CI PR blocking parity (native test addon, build, all test jobs, validate-pack)
pnpm run verify:full    # Alias for verify:merge
pnpm run audit:test-confidence   # Inventory report: runners, tiers, thin areas
```

Run `verify:fast` on every push. While iterating, `verify:pr` is enough for a quick check. Before requesting review, run `pnpm run verify:merge:needed` first. The helper uses `upstream/main` when it resolves, otherwise `origin/main`. To compare against a different ref, optionally run `pnpm run verify:merge:needed -- --base <ref>`. If it reports that the diff is `heavy-code-changed=true`, run `verify:merge`; otherwise `verify:fast` plus targeted checks is enough unless you want extra confidence. A passing `verify:pr` alone does not match what CI requires when the heavy Linux gate will run.

`verify:merge` builds the native engine with `pnpm run build:native:test` (needs Rust/`rustc`) and copies `native/addon/*.node` into `dist-test/native/addon/` with `GSD_NATIVE_PREFER_LOCAL=1`, matching CI. Without that, compiled unit tests fail on a fresh checkout because the published `@opengsd/engine-*` binary can lag N-API exports such as `ProjectionRootIdentityLock`.

If `verify:pr` fails after running tests (e.g. `Cannot find module '@gsd/*'` errors), run `pnpm install --frozen-lockfile` first to restore workspace symlinks, then try again.

### Cross-platform note

gsd-pi runs on macOS, Linux, and Windows:

- **Git hooks** are executed by Git's bundled shell, so they work from any terminal (CMD, PowerShell, Git Bash).
- **Shell scripts** in `scripts/` use `#!/usr/bin/env bash`. On Windows, Git may convert these to CRLF line endings, which breaks the shebang. The repository's committed `.gitattributes` owns line-ending rules; if shell scripts need explicit protection, add `*.sh text eol=lf` there and include that change in your PR.

### Native attended fixtures (macOS gate)

The native attended maintenance fixtures run on a macOS arm64 runner and are a required input to `ci-gate`. This section records what the code does; the workflow and gate files are the authority.

#### When the native tests run

The `fast-gates` classifier (`scripts/ci-classify-changes.sh`) sets `native-attended-changed` to `true` when a changed file matches the native-attended path set. The matched paths are, exactly:

- `src/resources/extensions/gsd/coordination-maintenance*.ts` and `src/resources/extensions/gsd/coordination-maintenance-*.ts`
- `src/resources/extensions/gsd/coordination-same-machine-facts.ts`
- `src/coordination-maintenance*.ts` (the attended runners, workers, backend, CLI, and limits)
- `src/resources/extensions/gsd/db/engine.ts` and `src/resources/extensions/gsd/db-adapter.ts`
- `src/tests/coordination-maintenance-attended*.test.ts`
- `scripts/build-native-fixture-package.mjs` and `scripts/__tests__/build-native-fixture-package.test.mjs`
- `packages/native/*`, `native/*`, and `.github/workflows/native-attended.yml`

The classifier aggregates over all changed files, so one matching file is enough. Any change that matches none sets the output to `false`.

#### When skipping is allowed

| Classifier value | Native job result | `ci-gate` outcome |
| --- | --- | --- |
| `true` | `success` | pass |
| `true` | `skipped`, `failure`, `cancelled`, or missing | block |
| `false` | `success` or `skipped` | pass |
| `false` | `failure`, `cancelled`, or missing | block |
| empty or unknown | any | block (fail-closed) |

"Pass" here refers only to the native condition. Other required jobs can still fail the overall gate. A skip is justified only when the classifier positively reports that no native-attended path changed. A label, an event type, or a classifier error is never a reason to skip.

#### How the workflows connect

`ci.yml` calls the reusable workflow `native-attended.yml` only when the classifier reports `true`, and passes `source_sha: ${{ github.sha }}`. The reusable workflow has no `pull_request` trigger and no label precondition, so it runs at most once per CI invocation. `ci-gate` lists the native job in `needs` and applies the table above.

#### Which events are covered

- `pull_request` and `push`: the classifier diffs against the PR base SHA or the pushed `before` SHA.
- `merge_group`: `ci.yml` declares it bare. The classifier has no PR base and no push `before`, so it diffs against `CI_DIFF_REF` (default `origin/main`). If that diff command fails, the classifier silently falls back to `git diff HEAD~1`, so relevance is then judged against the previous commit rather than `main`.
- `workflow_dispatch`: `native-attended.yml` can be run directly with an explicit full 40-character `source_sha`.

#### Where logs and provenance are

The native job uploads an artifact named `native-attended-<sha>` containing `native-attended.tap.log` and `native-attended.provenance.txt`. The provenance file records the tested SHA, runner OS and architecture, and Node version. The `ci-gate` job log prints `native-attended=<result> required=<true-or-false>`.

#### What is and is not proven

- Proven on GitHub-hosted `macos-15` (arm64): the attended fixture suite passed 50/50 on run 43382401636. That job tested the pull-request merge candidate `6a5becebb…` (the PR head `f4f7ce51…` merged into its base), not the bare branch head. The artifact provenance records this SHA.
- The earlier 50/50 run on head `0427ff56…` was the pre-gate version of the same suite.

Three SHAs are distinct and must not be conflated:

- **PR head**: the branch tip that was reviewed and tested as a branch (for example `f4f7ce51…`).
- **Tested merge candidate**: the commit Actions checks out for a `pull_request` run, which is the PR head merged into the base (for example `6a5becebb…`). The provenance file records this value.
- **Final merge commit**: the commit on the base branch after the merge (`aceb8068…` on `main`). It is produced by the merge method and is not the tested candidate.
- Not proven: x86_64 (x64) execution in CI, and acceptance on a real attended operator host. The fixtures are automated integration tests, not operator confirmations.

### Native engine version lockstep

Production installs load the native engine from the `@opengsd/engine-*` platform packages, pinned to an exact version in the root `package.json` `optionalDependencies`. Version bumps are release-time only: the release workflow runs `node scripts/bump-version.mjs <version>` and then publishes the `@opengsd/engine-*` binaries. **PRs must not bump version surfaces** (`package.json`, `native/Cargo.toml`, `native/npm/*/package.json`, workspace packages) — pinning an engine version that is not yet on npm breaks `pnpm install --frozen-lockfile` in CI and for every contributor.

If a change adds or changes N-API exports (e.g. in `native/crates/`), the already-published engine binaries do not contain them, so until the next release publishes new binaries the new flows fail closed as "unavailable" at runtime and gsd-pi runs on its JS fallbacks (or the locally built addon with `GSD_NATIVE_PREFER_LOCAL=1`). This is intentional — never republish or mutate an already-released engine version, and never bump versions inside a feature PR to work around it.

### Release highlights automation

Do not hand-edit the README `## Latest Release Highlights` section. During a release, the npm publish workflow runs `node scripts/update-readme-release-highlights.mjs` to rewrite that section (the `<!-- release-highlights:start -->` / `<!-- release-highlights:end -->` block) from the generated release notes, together with `scripts/bump-version.mjs` and `scripts/update-changelog.mjs`. If the section ever drifts, the "Release README Highlights" workflow can be run manually to re-sync it from a release tag. PRs that need to change the section's format should update `scripts/update-readme-release-highlights.mjs` and its tests instead.

## Branching and commits

Always work on a dedicated branch. Never push directly to `main`.

**Branch naming:** `<type>/<short-description>`

| Type        | When to use                            |
| ----------- | -------------------------------------- |
| `feat/`     | New functionality                      |
| `fix/`      | Bug or defect correction               |
| `refactor/` | Code restructuring, no behavior change |
| `test/`     | Adding or updating tests               |
| `docs/`     | Documentation only                     |
| `chore/`    | Dependencies, tooling, housekeeping    |
| `ci/`       | CI/CD configuration                    |

**Commit messages** must follow [Conventional Commits](https://www.conventionalcommits.org/). The commit-msg hook enforces this locally; CI enforces it on push.

```
<type>(<scope>): <short summary>
```

Valid types: `feat` `fix` `docs` `chore` `refactor` `test` `infra` `ci` `perf` `build` `revert`

```
feat(pi-agent-core): add streaming output for long-running tasks
fix(pi-ai): resolve null pointer on empty provider response
chore(deps): bump typescript from 5.3.0 to 5.4.2
```

Keep branches current by rebasing onto `main` — do not merge `main` into your feature branch:

```bash
git fetch origin
git rebase origin/main
```

CI must pass before your PR will be reviewed. Run `pnpm run verify:fast` on every push, use `pnpm run verify:merge:needed` to decide whether the full local merge gate is warranted, and reserve `pnpm run verify:merge` for diffs that would trigger CI's heavy Linux build/test gate or when you explicitly want the extra confidence.

## Working with GSD (team workflow)

GSD uses worktree-based isolation for multi-developer work. If you're contributing with GSD running, enable team mode in your project preferences:

```yaml
# .gsd/PREFERENCES.md
---
version: 1
mode: team
---
```

This enables unique milestone IDs, branch pushing, and pre-merge checks — preventing milestone ID collisions when multiple contributors run auto-mode simultaneously. Each developer gets their own isolated worktree; squash merges to `main` happen independently.

For full details see [docs/user-docs/working-in-teams.md](docs/user-docs/working-in-teams.md) and [docs/user-docs/git-strategy.md](docs/user-docs/git-strategy.md).

## Opening a pull request

### PR description format

Every PR needs a **TL;DR** and a **detailed explanation**. Use this structure:

```
## TL;DR

**What:** One sentence — what does this change?
**Why:** One sentence — why is it needed?
**How:** One sentence — what's the approach?

## What

Detailed description of the change. What files, modules, or systems are affected?

## Why

The motivation. What problem does this solve? What was broken, missing, or suboptimal?
Link issues where applicable: `Closes #123`

## How

The approach. How does the implementation work? What were the key decisions?
If this is a non-trivial change, explain the design and any alternatives you considered.
```

### Requirements

- **CI must pass.** If your PR breaks tests, fix them before requesting review.
- **Run `pnpm run verify:merge` locally before requesting review only when `pnpm run verify:merge:needed` says the diff triggers the heavy CI gate.** Use `verify:pr` only as a fast inner loop. See [Local development](#local-development) and [Test confidence stack](docs/dev/test-confidence-stack.md).
- **One concern per PR.** A bug fix is a bug fix. A feature is a feature. Don't bundle unrelated changes.
- **No drive-by formatting.** Don't reformat code you didn't change. Don't reorder imports in files you're not modifying.
- **Link issues when relevant.** Not mandatory for every PR, but if an issue exists, reference it.

### Change type checklist

Include in your PR:

- [ ] `feat` — New feature or capability
- [ ] `fix` — Bug fix
- [ ] `refactor` — Code restructuring (no behavior change)
- [ ] `test` — Adding or updating tests
- [ ] `docs` — Documentation only
- [ ] `chore` — Build, CI, or tooling changes

### Breaking changes

If your PR changes any public API, CLI behavior, config format, or file structure, say so explicitly. Breaking changes need extra scrutiny and may need migration guidance.

## AI-assisted contributions

AI-generated PRs are first-class citizens here. We welcome them. We just ask for transparency:

- **Disclose it.** Note that the PR is AI-assisted in your description. Do not credit the AI tool as an author or co-author in the commit or PR.
- **Test it.** AI-generated code must be tested to the same standard as human-written code. "The AI said it works" is not a test plan.
- **Understand it.** You should be able to explain what the code does and why. If a reviewer asks a question, "I'll ask the AI" is not an answer.

AI agents opening PRs must follow the same workflow as human contributors: clean working tree, new branch per task, CI passing before requesting review. Multi-phase work should start as a Draft PR and only move to Ready when complete.

AI PRs go through the same review process as any other PR. No special treatment in either direction.

## Architecture guidelines

Before writing code, understand these principles:

- **Extension-first.** Can this be an extension instead of a core change? If yes, build it as an extension.
- **Simplicity wins.** Don't add abstractions, helpers, or utilities for one-time operations. Don't design for hypothetical future requirements.
- **Tests are the contract.** Changed behavior? The test suite tells you what you broke.

See [VISION.md](VISION.md) for the full list of what we won't accept.

## Extension contributions

GSD is extension-first. If your feature can be an extension, build it as an extension. See [docs/extension-sdk/](docs/extension-sdk/) for the authoritative guide.

### Extension tiers

| Tier | Ships with GSD | Can be disabled | Review bar |
|------|---------------|-----------------|------------|
| **core** | Yes | No | RFC required. Reserved for foundational systems (GSD workflow, built-in tools). |
| **bundled** | Yes | Yes | Standard PR review. Default for new features shipped with GSD. |
| **community** | No | Yes | User-installed. No review needed — lives in `~/.gsd/agent/extensions/` or `.gsd/extensions/`. |

### Required for bundled extension PRs

1. **`extension-manifest.json`** — every extension directory must include one. See [Manifest Spec](docs/extension-sdk/manifest-spec.md).
2. **Tests** — at minimum, test tool registration, command handling, and any event hooks. See [Testing](docs/extension-sdk/testing.md).
3. **State reconstruction** — if your extension has stateful tools, handle `session_start`, `session_switch`, and `session_tree` events. See [Building Extensions](docs/extension-sdk/building-extensions.md#state-management).
4. **`provides` must be accurate** — every tool, command, hook, and shortcut your extension registers must be listed in the manifest.
5. **Use `@gsd/pi-coding-agent`** for types, `@sinclair/typebox` for schemas, `@gsd/pi-tui` for UI. Do not import from `@mariozechner/*` (legacy).

### Promoting community → bundled

If you've built a community extension that should ship with GSD:

1. Open an issue describing the extension and why it should be bundled.
2. Move the source into `src/resources/extensions/<name>/`.
3. Change the tier to `"bundled"` in the manifest.
4. Add tests meeting the standards above.
5. Open a PR following the normal process.

## Scope areas

The codebase is organized into these areas. All are open to contributions:

| Area              | Path                            | Notes                                          |
| ----------------- | ------------------------------- | ---------------------------------------------- |
| Terminal UI       | `packages/pi-tui`               | Components, themes, rendering                  |
| AI/LLM layer      | `packages/pi-ai`                | Provider integrations, model handling          |
| Agent core        | `packages/pi-agent-core`        | Agent orchestration — RFC required for changes |
| Coding agent      | `packages/pi-coding-agent`      | The main coding agent                          |
| MCP server        | `packages/mcp-server`           | Project state tools and MCP protocol           |
| GSD extension     | `src/resources/extensions/gsd/` | GSD workflow — RFC required for auto-mode      |
| Other extensions  | `src/resources/extensions/`     | Browser, search, voice, MCP client, etc.       |
| Native engine     | `native/`                       | Rust N-API modules (grep, git, AST, etc.)      |
| VS Code extension | `vscode-extension/`             | Chat participant, sidebar, RPC integration     |
| Web interface     | `web/`                          | Browser-based dashboard                        |
| CI/Build          | `.github/`, `scripts/`          | Workflows, build scripts                       |
| Documentation     | `docs/`                         | User guides, ADRs, SDK docs                    |

## Review process

PRs go through automated review first, then human review. To help us review efficiently:

- Keep PRs focused and reasonably sized. Massive PRs take longer to review and are more likely to be sent back.
- Respond to review comments. If you disagree, explain why — discussion is welcome.
- If your PR has been open for a while without review, ping in Discord. We're a small team and things slip.

### Stale or unreviewable PRs

Keep open PRs in a reviewable, merge-ready state. For PR authors below maintainer level, PRs that remain blocked by failing CI, merge conflicts, or requested follow-up for more than 3 days may be closed without merge. Prior contributor status is not an exemption; the exemption is maintainer-level repository access.

If your PR is closed for staleness, you are welcome to resubmit when you are ready to bring it back in an issue-free, reviewable state. Closing stale PRs is queue management, not a rejection of future work on the same idea.

Maintainer-level PRs are not auto-closed under this policy, but they may receive a reminder comment asking the author to finish the PR or close it if it is no longer moving.

### 72-hour response policy

Once a maintainer leaves review feedback, you have **72 hours** to respond — either with a code update, a question, or a comment explaining your timeline. We reserve the right to close PRs that go silent past 72 hours. Closed PRs can be reopened once you're ready to engage; we're not trying to throw away your work, we're trying to keep the review queue honest about what's actually moving.

If you know you'll be unavailable, say so in the PR — a one-line "out until Monday" is enough to pause the clock.

### What reviewers verify

Reading a diff is not the same as verifying a change. Our review standard is execution-based, not static-analysis-based.

**What reviewers do:**

1. **Check out the branch** — check out the PR branch locally (or in a worktree). Don't review from the diff view alone.
2. **Build the branch** — run `pnpm run build`. A diff that doesn't compile is not reviewable.
3. **Run the test suite** — run `npm test`. CI status is a signal, not a substitute for local verification.
4. **Trace root cause for bug fixes** — confirm the diff addresses the root cause described in the issue, not just the symptom.
5. **Check for a regression test** — bug fixes must include a test that would have caught the original bug. If it's absent, the fix is incomplete.
6. **Reject source-grep tests** — any test that reads a source file with `readFileSync` (or equivalent) and asserts via regex/string match/AST inspection is not a test. Send it back. See "No source-grep tests" under Testing standards.

Only after completing these steps should a reviewer make claims about correctness.

**What "looks right" means:**

"Looks right" is the starting point for review, not the conclusion. "The tests pass" only means the tests pass — not that the claimed bug is fixed or the feature works as described. A well-written commit message on a broken change is still a broken change.

### What contributors must provide to unblock review

- **Bug fixes** — include a regression test. A fix without a test is an assertion, not a proof.
- **Features** — include tests covering the primary success path and at least one failure path.
- **Behavior changes** — update or replace any existing tests that cover the changed behavior. Don't leave passing-but-wrong tests in place.

If your PR claims to fix issue #N, reviewers will verify the fix addresses the root cause described in #N — not just that CI is green.

## Testing standards

This project uses Node.js built-in `node:test` as the test runner. All new tests must follow these patterns:

### Use `node:test` and `node:assert/strict`

```typescript
import { describe, test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
```

Do not use `createTestContext()` from `test-helpers.ts` (legacy, being removed). Do not introduce Jest, Vitest, or other test frameworks.

### Use `beforeEach`/`afterEach` or `t.after()` for cleanup — never `try`/`finally`

```typescript
// ✅ CORRECT — shared fixture with beforeEach/afterEach
describe("feature", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = mkdtempSync(join(tmpdir(), "test-"));
  });
  afterEach(() => {
    rmSync(tmp, { recursive: true, force: true });
  });

  test("case", () => {
    /* clean test body */
  });
});

// ✅ CORRECT — per-test cleanup with t.after()
test("case", (t) => {
  const tmp = mkdtempSync(join(tmpdir(), "test-"));
  t.after(() => {
    rmSync(tmp, { recursive: true, force: true });
  });
  // test body
});

// ❌ WRONG — inline try/finally
test("case", () => {
  const tmp = mkdtempSync(join(tmpdir(), "test-"));
  try {
    // test body
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
```

**When to use which:**

- `beforeEach`/`afterEach` — when all tests in a `describe` block share the same setup/teardown pattern
- `t.after()` — when each test has unique cleanup (different fixtures, env vars, etc.)
- `try`/`finally` — only inside standalone helper functions that don't have access to the test context `t` (e.g., `withEnv()`, `capture()`)

### Template literal fixture data

When constructing multi-line fixture content (markdown, YAML, etc.) inside indented test blocks, use array join to avoid unintended leading whitespace:

```typescript
// ✅ CORRECT — no indentation leakage
const content = [
  "## Slices",
  "- [x] **S01: First slice**",
  "- [ ] **S02: Second slice**",
].join("\n");

// ❌ WRONG — template literal inside describe/test adds leading spaces
const content = `
  ## Slices
  - [x] **S01: First slice**
`;
// Each line now has 2 leading spaces, breaking ^## regex anchors
```

### Test-first for bug fixes

Bug fixes must include a regression test that fails before the fix and passes after. Write the test first, confirm it fails, then apply the fix. See the `test-first-bugfix` skill.

### No source-grep tests

A test must execute the code under test. Reading a source file with `readFileSync` (or any equivalent) and asserting against its contents with regex, string matching, or AST inspection is **not a test** — it asserts that the code was *written a certain way*, not that it *behaves correctly*. This is pure Goodhart's Law: the metric (test count, coverage) gets satisfied while the actual property (correctness) is untouched.

```typescript
// ❌ WRONG — source-grep test. Passes if the string exists, regardless of behavior.
test("handles null input", () => {
  const source = readFileSync("src/parser.ts", "utf8");
  assert.match(source, /if \(input === null\)/);
});

// ❌ WRONG — same anti-pattern with AST or string includes.
test("exports the function", () => {
  const source = readFileSync("src/index.ts", "utf8");
  assert.ok(source.includes("export function parse"));
});

// ✅ CORRECT — import the code and exercise it.
import { parse } from "../src/parser.ts";
test("handles null input", () => {
  assert.equal(parse(null), undefined);
});
```

PRs containing source-grep tests will be sent back. CI enforces this via `scripts/check-source-grep-tests.sh` (wired into the `fast-gates` job) — it scans changed test files for `readFileSync` / `readFile` calls whose path argument points into `src/` or `packages/`. If the code under test is genuinely hard to invoke (e.g., a build script, a CLI entry point), invoke it as a subprocess and assert on its real output — not on its source text.

The narrow exception: tests that legitimately verify *file structure* as the actual product (e.g., a code generator's output, a config-file linter, a script that produces a manifest). In those cases the file contents *are* the behavior. Opt out with a same-line or preceding-line marker:

```typescript
// allow-source-grep: this test verifies the codegen output, which IS the product
const generated = readFileSync("packages/codegen/dist/manifest.ts", "utf8");
assert.match(generated, /export const ROUTES =/);
```

The reason becomes part of the diff and is visible at review. If you're not sure whether your case qualifies, it doesn't.

### Three recurring defect classes

These patterns have caused real bugs in merged PRs (see issue #4931). Watch for them in review.

**1. `Statement#get()` returns `undefined`, not `null`.** better-sqlite3's `Statement#get(…)` returns `undefined` when no row matches. A `!== null` guard passes for `undefined` too (`undefined !== null` is `true`), so the guard is always truthy and downstream property access crashes.

```typescript
// ❌ WRONG
const row = stmt.get(id);
if (row !== null) {
  use(row.v);  // row is undefined → crash
}

// ✅ CORRECT
const row = stmt.get(id);
if (row != null) { use(row.v); }        // catches both null and undefined
// or
if (row === undefined) return null;
// or
return row ?? defaultValue;
```

**2. Attach `once()` listeners BEFORE the triggering syscall.** If the event fires synchronously (fast exit, already-emitted event), a listener attached after the trigger misses it.

```typescript
// ❌ WRONG — listener can miss sync exit
proc.kill("SIGINT");
await new Promise(resolve => proc.once("exit", resolve));

// ✅ CORRECT — listener first, trigger after
const done = new Promise(resolve => proc.once("exit", resolve));
proc.kill("SIGINT");
await done;
```

**3. `.mjs` importing `.ts` requires `--experimental-strip-types`.** Without the flag (or `--import tsx`, `--loader ts-node`, etc.), Node throws `ERR_UNKNOWN_FILE_EXTENSION`. If your `.mjs` harness imports any `.ts` module, every script that runs it must pass the flag.

```json
// ❌ WRONG
"test:tokens": "node --test web/lib/__tests__/example.test.ts"

// ✅ CORRECT
"test:tokens": "node --experimental-strip-types --test web/lib/__tests__/example.test.ts"
```

## Security

If you find a security vulnerability, **do not open a public issue.** Email the maintainers directly or use GitHub's private vulnerability reporting.

## Questions?

Open a discussion on GitHub or ask in the Discord `#maintainers` channel.
