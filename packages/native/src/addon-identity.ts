/**
 * Pure helpers for the native addon identity log line.
 *
 * Deliberately side-effect free: no addon require, no filesystem access, no
 * module-level work at import time — every function just formats a string
 * from its arguments, so the wiring in native.ts stays the only place that
 * touches process.stderr / statSync. Unit-tested from ../dist/ after tsc.
 */

export interface AddonIdentityInput {
  /** Path or package specifier of the addon source that was actually loaded. */
  source: string;
  /** Platform tag of the running process, e.g. "win32-x64". */
  platformTag: string;
  /** True when every expected export is present on the loaded addon. */
  loadedExportsOk: boolean;
  /** Names of the expected exports that are missing (listed when not ok). */
  missingExports?: readonly string[];
}

/**
 * Startup audit-trail line: which addon source is alive and whether it
 * exposes the exports the source tree expects.
 */
export function describeAddonIdentity(input: AddonIdentityInput): string {
  const exportsStatus = input.loadedExportsOk
    ? "ok"
    : `missing: ${(input.missingExports ?? []).join(", ")}`;
  return `[gsd] Native addon loaded from ${input.source} (platform ${input.platformTag}; expected exports: ${exportsStatus})`;
}

/**
 * Advisory shown when the pinned @opengsd/engine-* binary is newer than the
 * local addon build. Advisory-only (D007): never changes selection order.
 * Returns null when no advisory applies — including when either mtime is
 * missing, non-finite (NaN), or unreadable. Never throws.
 */
export function freshnessAdvisory(
  localMtimeMs: number | null | undefined,
  pinnedMtimeMs: number | null | undefined,
): string | null {
  if (typeof localMtimeMs !== "number" || !Number.isFinite(localMtimeMs)) return null;
  if (typeof pinnedMtimeMs !== "number" || !Number.isFinite(pinnedMtimeMs)) return null;
  if (pinnedMtimeMs <= localMtimeMs) return null;
  return (
    `[gsd] Pinned @opengsd/engine-* binary is newer than the local addon build; ` +
    `rebuild with pnpm run build:native:dev to pick up the latest Rust source.`
  );
}

/**
 * Filter of expected export names that are not functions on the loaded addon.
 * Parameterized so native.ts keeps its own EXPECTED_LOCK_EXPORTS list and
 * warnIfStale stays byte-identical.
 */
export function missingExpectedExports(
  loaded: Record<string, unknown>,
  expected: readonly string[],
): string[] {
  return expected.filter((name) => typeof loaded[name] !== "function");
}