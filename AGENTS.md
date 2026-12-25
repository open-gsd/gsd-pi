# AGENTS.md

Rules for coding agents and the people who run them.

gsd-pi is a TypeScript command line tool (`gsd`) that plans, runs, verifies and ships coding work through AI agents. It hosts a pinned copy of the Pi agent engine and adds the GSD workflow as an extension.

If this file and [CONTRIBUTING.md](CONTRIBUTING.md) disagree, CONTRIBUTING.md wins.

## Map

| Path | Content |
| --- | --- |
| `src/` | The CLI: start-up, headless mode, web mode, resource loading |
| `src/resources/extensions/gsd/` | The GSD workflow: state database, auto mode, prompts |
| `src/resources/extensions/` | The other bundled extensions |
| `packages/gsd-agent-core`, `packages/gsd-agent-modes` | GSD's own session and interface code |
| `packages/pi-*` | The Pi engine, copied from upstream |
| `packages/mcp-server`, `packages/daemon`, `packages/rpc-client`, `packages/contracts` | MCP server, background service, RPC client, shared types |
| `native/` | Rust engine, loaded through `packages/native` |
| `web/`, `vscode-extension/` | Browser interface, VS Code extension |
| `tests/` | End-to-end, smoke and live tests; unit tests are next to the code |
| `scripts/` | Build, check and release scripts |

Docs to trust:

- [VISION.md](VISION.md): what the project accepts and refuses.
- [CONTEXT.md](CONTEXT.md): the glossary and the rules of the state layer. Use its terms.
- `docs/dev/ADR-*.md`: design decisions. Read the Status line first; some are superseded.
- [Test confidence stack](docs/dev/test-confidence-stack.md): which check protects what.
- [Extension SDK](docs/extension-sdk/README.md): how to build an extension.

`plans/`, `.plans/`, `.project/`, `docs/plans/` and the `*-RESEARCH.md` files are work records. Check them against the code before you rely on them.

## Set up and build

You need Node.js 22.19 or newer (CI uses 24) and pnpm 10.12.1.

```bash
pnpm install --frozen-lockfile        # first, always
pnpm run secret-scan:install-hook     # once per clone
pnpm run build:core                   # packages and CLI
pnpm run build                        # build:core plus the web interface
pnpm run typecheck:extensions         # type check; needs build:core first
```

`build:core` does not type check the extensions, so run both. The install also puts a helper program in `~/.gsd/agent/bin`; set `GSD_SKIP_RTK_INSTALL=1` to prevent that. If a build cannot find a `@gsd/*` module, run the install command again; it restores the workspace links.

## Test

Run `build:core` first. Start with the smallest test that covers your change.

```bash
# One file
node --import ./src/resources/extensions/gsd/tests/resolve-ts.mjs --experimental-strip-types --test src/tests/bare-resource-loader-options.test.ts

# One area: an extension, a package, or the changed files in src/
node --import ./src/resources/extensions/gsd/tests/resolve-ts.mjs --experimental-strip-types --test "src/resources/extensions/universal-config/tests/*.test.ts"
pnpm --filter @gsd/agent-modes run test
pnpm run test:changed:src
```

The full suite takes long and needs Rust and a Bash shell. Without a local native build, tests fail on a fresh clone. It also writes to `~/.gsd`, so give it a temporary home:

```bash
pnpm run build:native:test
mkdir -p dist-test/native/addon && cp native/addon/*.node dist-test/native/addon/
export W067_NATIVE_FIXTURE_PACKAGE="$(node scripts/build-native-fixture-package.mjs)"   # macOS only
HOME="$(mktemp -d)" GSD_NATIVE_PREFER_LOCAL=1 pnpm test
```

It includes a speed check, which can fail on a busy machine with no fault in the code.

Before you push:

```bash
pnpm run verify:fast            # the scans and policy checks that CI runs first
pnpm run verify:merge:needed    # tells you if this diff needs verify:merge
```

`verify:merge` is the local copy of the CI gate. It needs Rust and can take an hour. Commit before you run `verify:merge:needed`; it reads committed changes only.

## Rules that are easy to get wrong

- **Extension first.** Put a new feature in an extension if you can, because core stays small. Changes to auto mode, agent core or orchestration need an [approved RFC](CONTRIBUTING.md#before-you-start) before code.
- **Do not edit `packages/pi-*` freely.** CI compares these packages with the pinned upstream version. Read the [Pi upstream guide](docs/dev/pi-upstream.md) first.
- **The database is the truth.** Workflow state is in SQLite. The Markdown files in `.gsd/` are output, so never read them back to decide state. See [ADR-046](docs/dev/ADR-046-database-authoritative-workflow-lifecycle.md).
- **Stay neutral between model providers.** gsd-pi must work with all of them ([VISION.md](VISION.md)).
- **Write tool schemas for the strictest provider.** Some reject unions and records. See [tool schema rules](docs/dev/tool-schema-authoring.md).
- **A bug fix needs a test that fails without the fix.** CI also rejects source changes that come with no test.
- **A test must run the code.** CI rejects tests that read source text and match strings ([why](CONTRIBUTING.md#no-source-grep-tests)).
- **Write new tests with `node:test` and `node:assert/strict`.** Clean up with `afterEach` or `t.after()`, not `try`/`finally`. Some `packages/pi-*` tests use Vitest because upstream does; do not copy that elsewhere.
- **Check `Statement#get()` with `!= null`.** It returns `undefined` when no row matches. See this and [two more common defects](CONTRIBUTING.md#three-recurring-defect-classes).
- **Do not change version numbers.** The release workflow does it; a version that is not on npm breaks every install ([details](CONTRIBUTING.md#native-engine-version-lockstep)).
- **Do not edit the release highlights in `README.md`.** A script writes that section.
- **Keep the diff small.** One concern per pull request, no reformatting of other code, no helper for a single use.
- **Support macOS, Linux and Windows.** Pull request CI always uses Linux; it adds Windows and macOS only for some paths, so a green run may not cover them.

## Send a pull request

1. Is it the first pull request to this project? Then open an issue and wait for a maintainer to answer. Without that, it is closed without review.
2. Create a branch from the newest `main`, named `<type>/<short-description>`, for example `fix/empty-plan`. To update it, rebase; do not merge `main` into it.
3. Use [Conventional Commits](CONTRIBUTING.md#branching-and-commits): `<type>(<scope>): <summary>`.
4. Fill in every part of the [template](.github/PULL_REQUEST_TEMPLATE.md), including the linked issue. Say which commands you ran and what they returned.
5. Say in the description that the work is AI-assisted, and tick the box in the template. Do not name an AI tool as author or co-author in a commit or pull request ([policy](CONTRIBUTING.md#ai-assisted-contributions)).
6. The person who sends it must be able to explain the change. Get CI green before you ask for review, and answer review comments within 72 hours.

## Never do this

- **No paid live tests without a clear order from the user.** `pnpm run test:live` calls real providers, and so do the scripts in `tests/live-workflow/` when `GSD_LIVE_TESTS=1` is set. They cost money.
- **Do not publish or release.** Only maintainers do that, through a [manual workflow](docs/dev/ci-cd-pipeline.md).
- **Do not commit, print or log secrets.** Do not skip the pre-commit scan with `--no-verify`.
- **Do not report a security problem in a public issue.** Use [private reporting](CONTRIBUTING.md#security).
- **Do not touch the user's own `~/.gsd`.** It holds their logins and sessions. To try the CLI, use a temporary home:

  ```bash
  GSD_HOME="$(mktemp -d)" pnpm run gsd --version
  ```

- **Do not commit `.gsd/`.** It is local state, and CI blocks it.
- **Do not push to `main`.**

## Your own local rules

Put them in `AGENTS.override.md`, which Git ignores. Some agents, gsd-pi included, read it instead of this file, so start it with a copy of these rules.
