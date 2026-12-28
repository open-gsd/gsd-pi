# gsd-pi e2e tests

End-to-end tests that spawn the **real built** `gsd` binary as a child process
and exercise it through realistic flows.

These exist to catch regressions that mock-heavy unit/integration tests can't:
real argv parsing, real env handling, real signal/exit behavior, real I/O.

## Running locally

```bash
npm run build:core
chmod +x dist/loader.js
GSD_SMOKE_BINARY="$(pwd)/dist/loader.js" npm run test:e2e
```

If `GSD_SMOKE_BINARY` is not set, the suite falls back to whatever `gsd`
resolves on PATH (matching the convention used by `tests/live-regression`).

### External CLI providers

After `build:core`, run the provider cases alone with an explicit binary.

```bash
GSD_SMOKE_BINARY="$(pwd)/dist/loader.js" pnpm run test:e2e:external-cli
```

This file requires `GSD_SMOKE_BINARY`. It uses the Claude Code program bundled
with the target's pinned Agent SDK. A local Messages API asks for Bash, then
`gsd_decision_save` through the real workflow MCP server, then sends the answer.
One prompt needs three Messages requests. The test checks the order of the two
successful tool results, a single Bash write, one decision in SQLite and the
final answer. Replaying the prompt or either tool fails the test.

Linux also runs one headless auto turn through RPC and interrupts it at
`agent_end`. This checks the first turn, not milestone closeout. The Linux
Cursor case uses synthetic flat tool lines in `fixtures/cursor-agent.jsonl`.
They are not a full recording from Cursor. Windows and macOS run only the
Claude text and JSON print cases.

No account or provider key is needed. The child starts with an isolated home
and an allowlist of environment variables. A Node preload rejects TCP
connections from Node processes to anything but the fixture's `127.0.0.1`
listener. Native programs such as Git Bash and gsd-browser are not covered.
The SDK runs in bare mode to avoid plugin updates. Sign-in, newer standalone
CLIs and real model responses remain outside this test.

### Docker e2e (separate suite)

The Docker runtime smoke is a separate, slower suite. It builds the
`runtime-local` Dockerfile target from a `npm pack` tarball and runs the
binary inside the container.

```bash
npm run test:e2e:docker
```

Skipped automatically if `docker` is not on PATH. CI runs this only on
Docker-relevant changes (Dockerfile, scripts/, package*.json, src/, etc.).

## Writing a new e2e test

1. Create `tests/e2e/<feature>.e2e.test.ts`. The `.e2e.test.ts` suffix is
   what `npm run test:e2e` globs.
2. Use `node:test` + `node:assert/strict`. No Jest, no Vitest.
3. Use `t.after()` for cleanup. Never `try`/`finally`.
4. Import helpers from `./_shared/`:

```ts
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createTmpProject, gsdSync, gsdAsync } from "./_shared/index.ts";

describe("my feature", () => {
  test("does the thing", (t) => {
    const project = createTmpProject({ git: true });
    t.after(project.cleanup);

    const result = gsdSync(["some-command"], { cwd: project.dir });

    assert.equal(result.code, 0);
    assert.match(result.stdoutClean, /expected output/);
  });
});
```

## Harness contracts (`_shared/`)

- **`spawn.ts`** — `gsdSync` / `gsdAsync` wrappers. Both:
  - Resolve `GSD_SMOKE_BINARY` → `node <path>` vs PATH `gsd` automatically.
  - Strip inherited `GSD_*` env vars (prevents local config leaking into CI),
    except `GSD_NATIVE_PREFER_LOCAL=1`, which selects the addon built by CI.
  - Set `TMPDIR` to the canonical (realpath) tmpdir to avoid the macOS
    `/var` vs `/private/var` symlink mismatch.
  - Force `GSD_NON_INTERACTIVE=1`.
  - Provide ANSI-stripped output via `result.stdoutClean` / `stderrClean`.
- **`tmp-project.ts`** — `createTmpProject({ git, gsdSkeleton, files })`
  returns `{ dir, cleanup, writeFile }`. Always wire `t.after(cleanup)`.
  `git: true` initializes with `--initial-branch=main` for cross-platform
  determinism.
- **`artifacts.ts`** — `artifactsFor(testSlug)` returns `{ dir, write }`.
  Use it to dump logs/screenshots/traces from a test that's about to fail
  so CI can upload them.
- **`workflow-scenario.ts`** — shared fake-LLM workflow scenario helpers:
  transcript turn builders, git commit helpers, DB scalar reads, notification
  extraction, and `WorkflowOutcomeProbe` assertions for full headless
  milestone flows.

## Anti-patterns to avoid

- ❌ Reading source files and grepping with regex — see "No source-grep
  tests" in [CONTRIBUTING.md](../../CONTRIBUTING.md). E2e is the wrong layer
  for that anyway.
- ❌ Spawning `gsd` directly with `child_process.spawn` — bypasses the
  env-stripping and TMPDIR fix. Always go through `gsdSync` / `gsdAsync`.
- ❌ Asserting on raw ANSI-coded output. Use `result.stdoutClean`.
- ❌ Calling real LLM/network APIs. Future phases land a fake-LLM provider
  that replays scripted transcripts; until then, e2e tests must avoid any
  flow that requires network.

## Status

- ✅ Phase 0 (shared harness)
- ✅ Phase 1a (sanity: `--version`, `--help`, env isolation)
- ✅ Phase 1b (fake-LLM provider + agent loop tests)
- ✅ Phase 2 (real-process MCP server e2e)
- ✅ Phase 6 (native TS↔Rust ABI smoke)
- ✅ Phase 7 (migration smoke)
- ✅ B (docker runtime smoke against current source)
- ✅ D (Windows smoke coverage — non-blocking inside the portability job)
- Dropped: `gsd undo` e2e. Schema rollback is not a shipped feature.
- Dropped: Studio launch-only e2e. Studio is retired from the CI e2e process.

The suite now covers the originally planned shipped CLI/runtime surfaces. Add
new e2e tests when a change needs real process, filesystem, environment,
packaging, or cross-platform coverage that unit and integration tests cannot
prove.

## CI runners

- **`e2e`** (linux) — required gate.
- **`docker-e2e`** (linux) — gated on Docker-relevant change filter.
- **`windows-portability`** (windows) — blocking portability checks plus a
  non-blocking e2e smoke subset for Windows-specific path, TMPDIR, and
  child-process regressions.
