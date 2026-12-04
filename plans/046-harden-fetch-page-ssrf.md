# Plan 046: Harden `fetch_page` SSRF (IPv6 brackets + redirect re-check)

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `plans/README.md` — unless a reviewer dispatched you and told you they
> maintain the index.
>
> **Drift check (run first)**:
> `git diff --stat c4073291..HEAD -- src/resources/extensions/search-the-web/url-utils.ts src/resources/extensions/search-the-web/tool-fetch-page.ts src/resources/extensions/search-the-web/http.ts src/resources/extensions/search-the-web/tests/url-utils.test.ts`
> If those files changed since this plan was written, compare the "Current
> state" excerpts against the live code before proceeding; on a mismatch,
> treat it as a STOP condition.

## Status

- **Priority**: P1
- **Effort**: M
- **Risk**: LOW–MED
- **Depends on**: none
- **Category**: security
- **Planned at**: commit `c4073291`, 2026-12-03

## Why this matters

`fetch_page` (search-the-web extension) is the agent-facing HTTP fetch path.
Its SSRF guard (`isBlockedUrl`) fails open for bracketed IPv6 hostnames that
Node's `URL` API returns: `new URL("http://[::1]/").hostname` is `"[::1]"`,
but the private patterns match bare `::1` / `fc00:` / `fe80:`. Live probe at
plan time:

| URL | `hostname` | `isBlockedUrl` |
|-----|------------|----------------|
| `http://127.0.0.1/` | `127.0.0.1` | `true` |
| `http://[::1]/` | `[::1]` | **`false`** |
| `http://[::ffff:127.0.0.1]/` | `[::ffff:7f00:1]` | **`false`** |

The direct fallback (`fetchDirectFallback` → `fetchSimple` → global `fetch`)
also follows redirects by default with **no** post-check of `response.url`.
A public hostname that 302s to loopback (or a DNS name that resolves to a
private IP after the hostname allow check) can pull local/metadata HTTP into
agent context. Plan 022 hardened **cloud pairing** gateway SSRF only — this
path was not covered.

## Current state

`src/resources/extensions/search-the-web/url-utils.ts:11-56` (verbatim shape):

```ts
const PRIVATE_IP_PATTERNS = [
  /^127\./,
  // ...
  /^::1$/,
  /^fc00:/i,
  /^fd/i,
  /^fe80:/i,
];

export function isBlockedUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return true;
    const hostname = parsed.hostname.toLowerCase();
    if (fetchAllowedHostnames.has(hostname)) return false;
    if (BLOCKED_HOSTNAMES.has(hostname)) return true;
    for (const pattern of PRIVATE_IP_PATTERNS) {
      if (pattern.test(hostname)) return true;
    }
    return false;
  } catch {
    return true;
  }
}
```

`tool-fetch-page.ts:419-425` calls `isBlockedUrl(url)` once before fetch.
`tool-fetch-page.ts:102-114` `fetchDirectFallback` uses `fetchSimple` with no
redirect policy. `http.ts:194-221` `fetchSimple` is `fetch(url, { signal })`
with default redirect following.

Existing tests: `src/resources/extensions/search-the-web/tests/url-utils.test.ts`
covers IPv4 private + localhost + allowlist — **no IPv6 cases**.

Conventions: double quotes optional in this tree; existing file uses double
quotes and no semicolons in places — **match the file you edit**. Tests use
`node:test` + `assert/strict` and are picked up by the extension test compile
path (same pattern as `url-utils.test.ts`).

## Commands you will need

| Purpose | Command | Expected on success |
|---------|---------|---------------------|
| Targeted url-utils tests | `node --import ./src/resources/extensions/gsd/tests/resolve-ts.mjs --experimental-strip-types --test src/resources/extensions/search-the-web/tests/url-utils.test.ts` | exit 0 |
| Broader search-the-web tests if present | same runner on `src/resources/extensions/search-the-web/tests/*.ts` | exit 0 |
| Typecheck extensions (if you touch exports) | `pnpm run typecheck:extensions` | exit 0 |
| Fast gates | `pnpm run verify:fast` | exit 0 |

If `node_modules` / resolve-ts import fails, run `pnpm install --frozen-lockfile` once (allowed for the executor; advisor did not).

## Scope

**In scope**:

- `src/resources/extensions/search-the-web/url-utils.ts`
- `src/resources/extensions/search-the-web/tool-fetch-page.ts` (and `http.ts` only if redirect policy is cleaner there)
- `src/resources/extensions/search-the-web/tests/url-utils.test.ts`
- New or extended tests for redirect/final-URL re-check next to the fetch helper

**Out of scope**:

- Cloud pairing / `gsd-cloud` SSRF (plan 022 — already done)
- Full DNS pinning / custom `lookup` like the cloud gateway helper (nice follow-up; do **not** invent a second DNS stack unless step 2's redirect re-check is insufficient and a STOP is hit)
- Changing Jina/Ollama proxy behavior beyond re-checking the **user-supplied** URL and the **final** URL after direct fallback
- Allowlist UX changes

## Git workflow

- Branch: `advisor/046-harden-fetch-page-ssrf` (or `cursor/harden-fetch-page-ssrf-…` if your host requires the cloud prefix)
- Conventional Commit, e.g. `fix(search-the-web): block IPv6/loopback and redirected private fetch targets`
- Do NOT push or open a PR unless the operator instructed it.

## Steps

### Step 1: Normalize hostnames before pattern matching

In `url-utils.ts`, before testing `PRIVATE_IP_PATTERNS`:

1. Strip surrounding `[]` from IPv6 hostnames (`[::1]` → `::1`).
2. If the host is IPv4-mapped IPv6 (`::ffff:127.0.0.1` or `:ffff:7f00:1` form Node returns), convert to the IPv4 dotted form and run the existing IPv4 patterns.
3. Keep allowlist / `BLOCKED_HOSTNAMES` checks on the **original** lowercased hostname **and** the stripped form so `localhost` still works.

Add a small pure helper (e.g. `normalizeHostnameForSsrfCheck(hostname: string): string[]` returning candidates to test) rather than duplicating regexes.

**Verify**: extend `url-utils.test.ts`:

```ts
test("blocks bracketed IPv6 loopback and ULA", () => {
  assert.equal(isBlockedUrl("http://[::1]/"), true);
  assert.equal(isBlockedUrl("http://[::ffff:127.0.0.1]/"), true);
  assert.equal(isBlockedUrl("http://[fc00::1]/"), true);
  assert.equal(isBlockedUrl("http://[fe80::1]/"), true);
});
```

Run the url-utils test command. Expect exit 0 and the new cases green.

### Step 2: Re-check the final URL after direct fetch

In `fetchDirectFallback` (or `fetchSimple` if you add an option used only by this caller):

- Prefer `redirect: "manual"` (or equivalent) so intermediate `Location` targets can be validated with `isBlockedUrl` before continuing, **or**
- After a following fetch, if `response.url` differs from the request URL, call `isBlockedUrl(response.url)` and throw/return an SSRF error if blocked.

Do **not** weaken the pre-check. Keep the existing pre-dispatch `isBlockedUrl(url)` in the tool handler.

**Verify**: add a unit test that does **not** need the public internet — use `node:http` to serve a 302 from `127.0.0.1:<ephemeral>` … wait: loopback is already blocked on the initial URL. Instead:

- Start a loopback server that returns `302 Location: http://127.0.0.1:<port>/secret`.
- Fetch via a **hostname that resolves only if you control DNS** is hard in unit tests.
- Practical approach: unit-test a new exported helper `assertFetchUrlAllowed(url: string): void` / `isBlockedUrl` on Location strings, and a small function `validateRedirectTarget(location: string, base: string)` used by the fetch path. Integration: mock `fetch` if the file already supports injection; if not, extract the redirect-validation into `url-utils.ts` and test that. Do not add network flaky tests.

Minimum done bar for step 2: redirect `Location` values that are private/loopback are rejected by a tested helper that `fetchDirectFallback` actually calls.

### Step 3: Regression for public URLs still allowed

Keep existing allow tests green. Add one public IPv6 **documentation** case only if you can construct a non-private IPv6 literal that should remain allowed (optional). Do not block all IPv6.

**Verify**: full `url-utils.test.ts` + any new test file exit 0; `pnpm run verify:fast` exit 0.

## STOP conditions

- `fetch` / undici in this Node version does not support `redirect: "manual"` **and** `response.url` is empty after redirect — stop and report; do not ship a false sense of security.
- A change would break the documented `GSD_FETCH_ALLOWED_URLS` / settings allowlist for intentional localhost fetches — preserve allowlist behavior and document it in the test.
- Diff drift vs `c4073291` on the listed files with conflicting SSRF work already landed — stop and reconcile.

## Done criteria (machine-checkable)

1. `isBlockedUrl("http://[::1]/") === true` and IPv4-mapped loopback blocked (asserted in tests).
2. Redirect/Location validation helper is covered by unit tests and is invoked from the direct-fetch path.
3. Existing url-utils tests still pass.
4. `pnpm run verify:fast` passes.

## Test plan

- Extend `url-utils.test.ts` (pattern already in-repo).
- Add redirect-target tests beside it or in a new `ssrf-redirect.test.ts` under the same folder.
- Do not use live external DNS (`localtest.me`) in CI — flaky and a supply-chain footgun.

## Maintenance note

Any new HTTP client in this extension must call `isBlockedUrl` on the user URL **and** on final/redirect targets. Cloud gateway SSRF is a separate, stricter stack (`createGatewayLookup`) — do not merge the two without an ADR.

## Escape hatches

If mapped-IPv6 parsing is ambiguous on some Node versions, fail closed (treat unparseable mapped forms as blocked) rather than fail open.
