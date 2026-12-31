import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { gsdHome } from "./gsd-home.js";
import { stateRootOf } from "./paths.js";
import { canonicalPath, isSafePathSegment, statePath } from "./safe-path.js";

function matchesFolder(path: string): (dir: string) => boolean {
  let real: string | undefined;
  try { real = realpathSync.native(path); } catch { /* No accessible second spelling. */ }
  return dir => relative(path, dir) === "" || (real !== undefined && relative(real, dir) === "");
}

/**
 * Shared writers also handle files outside project state. Keep the spelling
 * of every child until statePath has checked it. stateRootOf knows the state
 * folders of all checkouts that this process works with. A caller with a path
 * from somewhere else can supply the real root.
 */
export function checkedWritePath(path: string, kind: "file" | "entry" | "directory", realRoot?: string): string {
  const absolute = isAbsolute(path) ? path : process.cwd() + sep + path;
  const home = gsdHome();
  const isHome = matchesFolder(home);
  const isProjects = matchesFolder(resolve(process.env.GSD_STATE_DIR || home, "projects"));
  let root: string | undefined;
  for (let dir = dirname(absolute); dir !== dirname(dir); dir = dirname(dir)) {
    const parent = dirname(dir);
    if (isProjects(parent)) {
      root = dir;
      break;
    }
    // Files in an existing checkout belong to that checkout. Only its own
    // .gsd is state, even if the worktrees folder is on another disk.
    if (basename(parent).toLowerCase() === "worktrees" && isSafePathSegment(basename(dir))) {
      const owner = dirname(parent);
      if (basename(owner).toLowerCase() === ".gsd" || isProjects(dirname(owner))) {
        if (!root) return path;
        break;
      }
    }
    if (isHome(dir)) break;
    if (basename(dir).toLowerCase() === ".gsd") root = dir;
  }
  if (root) {
    const tail = absolute.slice(root.length + 1);
    return statePath(canonicalPath(root), kind, ...tail.split(process.platform === "win32" ? /[\\/]/ : "/"));
  }

  // A project can keep its state on another disk under a name of its own.
  root = stateRootOf(absolute, realRoot);
  if (!root) return path;
  const parts = relative(root, absolute).split(sep);
  if (parts.length > 2 && parts[0].toLowerCase() === "worktrees" && isSafePathSegment(parts[1])) return path;
  return statePath(canonicalPath(root), kind, ...parts);
}
