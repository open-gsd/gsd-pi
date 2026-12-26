# Plan 048: Route memory-extractor secrets through shared `redactSecrets`

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md` — unless a reviewer dispatched you and told you they
> maintain the index.
>
> **Drift check (run first)**:
> `git diff --stat c4073291..HEAD -- src/resources/extensions/gsd/memory-extractor.ts src/resources/extensions/gsd/redact-secrets.ts src/resources/extensions/gsd/tests/memory-extractor.test.ts`
> On mismatch with the excerpts below, STOP.

## Status

- **Priority**: P1
- **Effort**: S
- **Risk**: LOW
- **Depends on**: none (plan 010 already landed shared redaction for activity/exec)
- **Category**: security
- **Planned at**: commit `c4073291`, 2026-12-03

## Why this matters

Plan 010 introduced `src/resources/extensions/gsd/redact-secrets.ts` as the
shared best-effort redactor for text persisted under `.gsd/` (activity log,
exec sandbox). `memory-extractor.ts` still keeps a **private** `SECRET_PATTERNS`
list and a local `redactSecrets` function that omits shapes the shared helper
covers — notably Slack `xox*`, GitLab `glpat-`, and DB connection URIs
(`postgres://…`, etc.). Extracted memories are stored and can be reinjected
into later prompts, so a weaker list is a real leak path beside the sinks 010
already closed.

## Current state

`memory-extractor.ts:48-68` (private patterns + local function):

```ts
const SECRET_PATTERNS = [
  /(?:sk|pk|api[_-]?key|token|secret|password|credential|auth)[_-]?\w*[\s:=]+['"]?[\w\-./+=]{20,}['"]?/gi,
  /AKIA[0-9A-Z]{16}/g,
  /gh[pousr]_[A-Za-z0-9_]{36,}/g,
  // ... JWT, PEM, Bearer, npm_, sk-ant-, sk- ...
];

function redactSecrets(text: string): string {
  let result = text;
  for (const pattern of SECRET_PATTERNS) {
    pattern.lastIndex = 0;
    result = result.replace(pattern, '[REDACTED]');
  }
  return result;
}
```

Shared helper `redact-secrets.ts:10-39` uses placeholder `«redacted»` and a
broader pattern set (Slack, GitLab, connection URIs, Google API keys, …).
Call sites already import it from activity/exec code — mirror that import.

Exemplar: any existing import of `redactSecrets` from `./redact-secrets.js`
inside the gsd extension (grep for it). Tests: `tests/memory-extractor.test.ts`.

## Commands you will need

| Purpose | Command | Expected |
|---------|---------|----------|
| Memory extractor tests | `node --import ./src/resources/extensions/gsd/tests/resolve-ts.mjs --experimental-strip-types --test src/resources/extensions/gsd/tests/memory-extractor.test.ts` | exit 0 |
| Redact-secrets tests if present | grep/run `**/redact-secrets*.test.ts` under gsd tests | exit 0 |
| Fast gates | `pnpm run verify:fast` | exit 0 |

## Scope

**In scope**:

- `src/resources/extensions/gsd/memory-extractor.ts`
- `src/resources/extensions/gsd/tests/memory-extractor.test.ts` (extend)
- **Only if required for a missing shape that memory uniquely needs**: additive patterns in `redact-secrets.ts` + its tests — prefer extending the shared module once rather than keeping a second list

**Out of scope**:

- Changing placeholder text site-wide (`«redacted»` vs `[REDACTED]`) beyond accepting the shared placeholder in memory output
- Re-auditing activity-log / exec-sandbox (010)
- LLM prompt wording for the extractor

## Git workflow

- Branch: `advisor/048-unify-memory-extractor-redaction`
- Commit e.g. `fix(gsd): redact memory extracts with shared secret helper`
- Do not push/PR unless instructed.

## Steps

### Step 1: Add regression tests for shapes the private list misses

In `memory-extractor.test.ts` (or a focused unit test of the redaction call
path), assert that text containing the following becomes redacted when passed
through the extractor's redaction step / whatever public/test seam already
exists:

- Slack bot token shape `xoxb-…` (credential **type** only in assertions — use a clearly fake suffix)
- GitLab PAT shape `glpat-…`
- `postgres://user:pass@host/db` style URI

If there is no direct seam, export-for-test is **discouraged** (VISION); prefer
testing via the existing function that already runs redaction before persist
(read the file for the call site — search `redactSecrets(` inside
`memory-extractor.ts`).

Expect tests red until step 2.

### Step 2: Delete the private list; import the shared helper

1. Remove `SECRET_PATTERNS` and the local `function redactSecrets`.
2. `import { redactSecrets } from "./redact-secrets.js";` (match sibling import
   style — `.js` extension in TS imports).
3. Keep call sites unchanged aside from using the imported binding.

**Verify**: step 1 tests green; existing memory-extractor tests green.

### Step 3: Placeholder / snapshot drift

Shared placeholder is `«redacted»`. Update any assertions that expect
`[REDACTED]` from the old local helper.

**Verify**: `pnpm run verify:fast`.

## STOP conditions

- Memory extractor is also used in a context where the `«redacted»` placeholder
  breaks a strict JSON schema and the shared helper cannot be used without a
  parameter — STOP and report (do not fork the pattern list again; extend the
  shared API with an optional placeholder argument if maintainers agree).
- Diff drift already unified this file — mark plan DONE with evidence.

## Done criteria

1. No private `SECRET_PATTERNS` array remains in `memory-extractor.ts`.
2. New tests cover at least one Slack, one GitLab, and one DB-URI shaped string.
3. `pnpm run verify:fast` passes.

## Test plan

Extend `memory-extractor.test.ts` only.

## Maintenance note

New secret shapes belong in `redact-secrets.ts` (and `scripts/secret-scan.mjs`
when applicable), never in a call-site-local copy.

## Escape hatches

If importing creates a circular dependency, move shared redaction to a leaf
file (it already is) and fix the cycle at the other end — do not re-inline
patterns.
