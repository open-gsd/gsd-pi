import { existsSync, realpathSync } from "node:fs";
import { posix } from "node:path";

const HOMEBREW_KEG_NODE_RE = /^(.+)\/Cellar\/([^/]+)\/[^/]+\/bin\/(node)$/;

type StableNodeExecPathDeps = {
  existsSync: (path: string) => boolean;
  realpathSync: (path: string) => string;
};

/**
 * Return a Node executable path that survives package-manager upgrades.
 *
 * Homebrew runs Node from a versioned keg (`<prefix>/Cellar/<formula>/<version>/bin/node`), so
 * `process.execPath` is that versioned path, and `brew upgrade` removes the old keg. Every config
 * that persisted the path, such as the workflow MCP server entry in a project's `.mcp.json`, then
 * points at a binary that no longer exists, and every unit that needs workflow tools fails until
 * GSD is restarted on the new Node.
 *
 * Homebrew also keeps a version-independent link per formula: `<prefix>/opt/<formula>/bin/node`.
 * Prefer it when it resolves to the same binary we run on. If our own keg is already gone (GSD
 * outlived an upgrade), prefer it as long as it exists, because the persisted path would be dead.
 * Any other layout (nvm, asdf, system packages, Windows) is returned unchanged.
 */
export function stableNodeExecPath(
  execPath: string = process.execPath,
  deps: StableNodeExecPathDeps = { existsSync, realpathSync },
): string {
  const match = HOMEBREW_KEG_NODE_RE.exec(execPath);
  if (!match) return execPath;
  const [, prefix, formula, bin] = match;
  const optPath = posix.join(prefix, "opt", formula, "bin", bin);
  try {
    if (!deps.existsSync(optPath)) return execPath;
    if (!deps.existsSync(execPath)) return optPath;
    return deps.realpathSync(optPath) === deps.realpathSync(execPath) ? optPath : execPath;
  } catch {
    return execPath;
  }
}
