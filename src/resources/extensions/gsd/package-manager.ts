/**
 * Package Manager Detection — Shared utilities for detecting and using
 * the correct package manager in a project.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type PackageManager = "npm" | "pnpm" | "yarn" | "bun";

export interface PackageFile {
  scripts: Record<string, unknown>;
  packageManager?: unknown;
}

/**
 * The package.json in `folder`. Null when there is no such file, "unreadable" when it cannot be used.
 * The question before the commands and all that runs a script of the project read it here, and so see the same.
 */
export function readPackageFile(folder: string): PackageFile | null | "unreadable" {
  try {
    const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
    // npm accepts a byte order mark too.
    const manifest: unknown = JSON.parse(readFileSync(join(folder, "package.json"), "utf8").replace(/^\uFEFF/, ""));
    if (!isObject(manifest)) return "unreadable";
    const { scripts = {}, packageManager } = manifest;
    return isObject(scripts) ? { scripts, packageManager } : "unreadable";
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? null : "unreadable";
  }
}

/**
 * Make a relative package-manager executable path safe for cmd.exe.
 *
 * cmd.exe does not reliably treat `app/pnpm.cmd` as a path in command
 * position. Keep Unix commands untouched, but on Windows emit the native,
 * explicitly-relative form (`.\\app\\pnpm.cmd`).
 */
export function normalizeWindowsPackageManagerCommand(
  command: string,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== "win32") return command;

  const match = command.match(/^(\s*)(?:(["'])(.*?)\2|(\S+))(.*)$/s);
  if (!match) return command;

  const executable = match[3] ?? match[4] ?? "";
  if (!executable.includes("/") || !/(?:^|[\\/])(?:npm|pnpm|yarn|bun)(?:\.cmd|\.bat|\.exe)?$/i.test(executable)) {
    return command;
  }

  let nativeExecutable = executable.replaceAll("/", "\\");
  const isExplicitPath =
    nativeExecutable.startsWith(".\\") ||
    nativeExecutable.startsWith("..\\") ||
    nativeExecutable.startsWith("\\") ||
    /^[A-Za-z]:\\/.test(nativeExecutable);
  if (!isExplicitPath) nativeExecutable = `.\\${nativeExecutable}`;

  const quote = match[2] ?? "";
  return `${match[1]}${quote}${nativeExecutable}${quote}${match[5]}`;
}

/**
 * Detect the package manager used by a project.
 *
 * Detection order (first match wins):
 * 1. Lock files (most reliable — reflects actual installed state)
 * 2. packageManager field in package.json (Corepack)
 * 3. Fallback to npm if package.json exists
 *
 * @param cwd - Project root directory
 * @param packageFile - The package.json, when the caller has read it already
 * @returns Detected package manager, or undefined if no supported marker exists
 */
export function detectPackageManager(cwd: string, packageFile = readPackageFile(cwd)): PackageManager | undefined {
  // Lock files take precedence — they reflect actual installed state
  if (existsSync(join(cwd, "pnpm-lock.yaml"))) return "pnpm";
  if (existsSync(join(cwd, "yarn.lock"))) return "yarn";
  if (existsSync(join(cwd, "bun.lockb")) || existsSync(join(cwd, "bun.lock"))) return "bun";
  if (existsSync(join(cwd, "package-lock.json"))) return "npm";

  if (packageFile === null) return undefined;
  // Check package.json for packageManager field (Corepack), for example "pnpm@9.12.2" or "yarn@4.0.0"
  const named = packageFile === "unreadable" ? undefined : packageFile.packageManager;
  const match = typeof named === "string" ? named.match(/^(npm|pnpm|yarn|bun)@/) : null;
  // Has package.json but no lock file or packageManager field: npm
  return match ? match[1] as PackageManager : "npm";
}

/**
 * Build a canonical command to run a package.json script.
 *
 * - npm: `npm test` for the test script, otherwise `npm run <script>`
 * - pnpm/yarn: `<pm> <script>` (implicit run is idiomatic)
 * - bun: `bun run <script>` (avoids collisions with built-in commands)
 *
 * This matches the project’s package-manager conventions and the verification
 * rules used when interpreting shell commands.
 *
 * @param pm - Package manager to use
 * @param script - Script name from package.json
 * @returns Full command string
 */
export function buildScriptCommand(pm: PackageManager, script: string): string {
  if (pm === "npm") {
    if (script === "test") return "npm test";
    return `npm run ${script}`;
  }
  if (pm === "bun") return `bun run ${script}`;
  // pnpm and yarn support implicit run — more idiomatic
  return `${pm} ${script}`;
}
