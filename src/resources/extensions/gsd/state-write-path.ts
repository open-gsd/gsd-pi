import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { gsdHome } from "./gsd-home.js";
import { stateRootOf } from "./paths.js";
import { canonicalPath, isSafePathSegment, isSameEntry, statePath } from "./safe-path.js";

/** The folders of GSD outside a project: `[as configured, real path]`. */
interface UserFolders {
  home: [string, string];
  base: [string, string];
  projects: [string, string];
  /** The real path, also of a folder that does not exist yet. A path that cannot be resolved stays as it is. */
  realOf(path: string): string;
}

function userFolders(): UserFolders {
  const known = new Map<string, string>();
  const realOf = (path: string) => {
    let real = known.get(path);
    if (real === undefined) {
      try { real = canonicalPath(path, "read"); } catch { real = path; }
      known.set(path, real);
    }
    return real;
  };
  const both = (path: string): [string, string] => [path, realOf(path)];
  const base = resolve(process.env.GSD_STATE_DIR || gsdHome());
  return { home: both(resolve(gsdHome())), base: both(base), projects: both(join(base, "projects")), realOf };
}

const isWritten = (folder: [string, string], dir: string) => folder.some((path) => relative(path, dir) === "");
const isEntry = (folder: [string, string], dir: string) => folder.some((path) => isSameEntry(path, dir));

/** True for `.gsd`, also by the short name that Windows gives it. */
function isGsd(dir: string): boolean {
  const name = basename(dir).toLowerCase();
  return name === ".gsd" || (name.includes("~") && isSameEntry(dir, join(dirname(dir), ".gsd")));
}

/**
 * The state folder above `absolute`, found by its place and spelled as in `absolute`. Null for a file
 * of a checkout, undefined when no place shows a state folder.
 */
function rootByPlace(absolute: string, user: UserFolders): string | null | undefined {
  const isSame = (folder: [string, string], dir: string) => relative(folder[1], user.realOf(dir)) === "";
  // The same folder can have more spellings than the two known ones: another link above it, a short
  // name or a prefix of Windows. A link inside a state folder is no spelling: it is to be refused.
  const isInState = (dir: string) => {
    const place = rootByPlace(dir, user);
    const root = place === undefined ? stateRootOf(dir) : place;
    return !!root && !isEntry(user.base, root);
  };
  const isHome = (dir: string) => isWritten(user.home, dir) || (isSame(user.home, dir) && isEntry(user.home, dir) && !isInState(dir));
  const isProjects = (dir: string) => isWritten(user.projects, dir) || (isSame(user.projects, dir) && !isInState(dir));
  let root: string | undefined;
  for (let dir = dirname(absolute); dir !== dirname(dir); dir = dirname(dir)) {
    const parent = dirname(dir);
    if (isProjects(parent)) return dir;
    // Files in an existing checkout belong to that checkout. Only its own
    // .gsd is state, even if the worktrees folder is on another disk.
    if (basename(parent).toLowerCase() === "worktrees" && isSafePathSegment(basename(dir))) {
      const owner = dirname(parent);
      if (isGsd(owner) || isProjects(dirname(owner))) return root ?? null;
    }
    if (isHome(dir)) break;
    if (isGsd(dir)) root = dir;
  }
  return root;
}

/**
 * Shared writers also handle files outside project state. Keep the spelling
 * of every child until statePath has checked it. stateRootOf knows the state
 * folders of all checkouts that this process works with. A caller with a path
 * from somewhere else can supply the real root.
 */
export function checkedWritePath(path: string, kind: "file" | "entry" | "directory", realRoot?: string): string {
  const absolute = isAbsolute(path) ? path : process.cwd() + sep + path;
  let root = rootByPlace(absolute, userFolders());
  if (root === null) return path;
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
