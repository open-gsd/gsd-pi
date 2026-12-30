import { existsSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { resolveTypeStrippingFlag } from "./ts-subprocess-flags.ts";

export interface GsdCliEntry {
  command: string;
  args: string[];
  cwd: string;
}

export interface ResolveGsdCliEntryOptions {
  packageRoot: string;
  cwd: string;
  execPath?: string;
  hostKind?: string;
  mode?: "interactive" | "rpc";
  sessionDir?: string;
  messages?: string[];
  existsSync?: (path: string) => boolean;
}

function buildExtraArgs(options: ResolveGsdCliEntryOptions): string[] {
  if (options.mode !== "rpc") return [];

  if (!options.sessionDir) {
    throw new Error("RPC CLI entry requires sessionDir");
  }

  return ["--mode", "rpc", "--continue", "--session-dir", options.sessionDir];
}

/**
 * The web host is its own process and has an answer of the user only when the
 * run of `gsd --web` had one. It hands that argument on to every session, and
 * the session decides whether it counts for its own project. Without it the
 * session reads the saved answer when it starts.
 */
export function webHostTrustArgs(): string[] {
  const hostArgs = process.argv.slice(2);
  if (hostArgs.includes("--no-approve")) return ["--no-approve"];
  const claim = hostArgs.indexOf("--approve-for");
  const root = claim === -1 ? undefined : hostArgs[claim + 1];
  // Without a value there is no claim.
  return root === undefined || root.startsWith("-") ? [] : ["--approve-for", root];
}

export function resolveGsdCliEntry(options: ResolveGsdCliEntryOptions): GsdCliEntry {
  const checkExists = options.existsSync ?? existsSync;
  const execPath = options.execPath ?? process.execPath;
  const extraArgs = [...buildExtraArgs(options), ...webHostTrustArgs()];
  const messageArgs = options.mode === "interactive" ? options.messages ?? [] : [];

  const sourceEntry = join(options.packageRoot, "src", "loader.ts");
  const resolveTsLoader = join(options.packageRoot, "src", "resources", "extensions", "gsd", "tests", "resolve-ts.mjs");
  const builtEntry = join(options.packageRoot, "dist", "loader.js");

  const sourceCliEntry =
    checkExists(sourceEntry) && checkExists(resolveTsLoader)
      ? {
          command: execPath,
          args: [
            "--import",
            pathToFileURL(resolveTsLoader).href,
            resolveTypeStrippingFlag(options.packageRoot),
            sourceEntry,
            ...extraArgs,
            ...messageArgs,
          ],
          cwd: options.cwd,
        } satisfies GsdCliEntry
      : null;

  const builtCliEntry = checkExists(builtEntry)
    ? {
        command: execPath,
        args: [builtEntry, ...extraArgs, ...messageArgs],
        cwd: options.cwd,
      } satisfies GsdCliEntry
    : null;

  if (options.hostKind === "packaged-standalone") {
    if (builtCliEntry) return builtCliEntry;
    if (sourceCliEntry) return sourceCliEntry;
  } else {
    if (sourceCliEntry) return sourceCliEntry;
    if (builtCliEntry) return builtCliEntry;
  }

  throw new Error(`GSD CLI entry not found; checked=${sourceEntry},${builtEntry}`);
}
