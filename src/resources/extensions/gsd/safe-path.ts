// gsd-pi — Checks for a name and a path before a file operation uses them.
//
// Imports nothing from other GSD files, so any module can use it.

import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/** Names Windows reserves for devices, also with an extension: `NUL`, `com1.txt`. */
const WINDOWS_DEVICE_NAME_RE = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/i;

/**
 * True when `name` is the name of one file or folder: not empty, not `.` or
 * `..`, without `/`, `\` or a control character. On Windows it must also be a
 * name that Windows keeps as written.
 */
export function isSafePathSegment(name: string, platform: NodeJS.Platform = process.platform): boolean {
  // eslint-disable-next-line no-control-regex
  if (name === "" || name === "." || name === ".." || /[\\/\x00-\x1f\x7f]/.test(name)) return false;
  return platform !== "win32" || !(/[<>:"|?*]|[. ]$/.test(name) || WINDOWS_DEVICE_NAME_RE.test(name));
}

// Windows lstat can follow a volume or share junction and report its target missing.
function hasUnreportedEntry(path: string): boolean {
  if (process.platform !== "win32") return false;
  try { readlinkSync(path); return true; } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}

/**
 * The real path of `path`: links are followed and Windows short names are
 * written out. The part that does not exist yet is kept as given. Compare two
 * results with `relative`, which ignores case on Windows. Only read-only
 * comparisons may treat an unavailable link like a missing path.
 */
export function canonicalPath(path: string, use: "read" | "mutation" = "mutation"): string {
  const absolute = resolve(path);
  try {
    return realpathSync.native(absolute);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const parent = dirname(absolute);
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    if (parent === absolute) return absolute;
    // A missing target still leaves a directory entry at the link itself.
    if (use === "mutation" && (lstatSync(absolute, { throwIfNoEntry: false })?.isSymbolicLink() ?? hasUnreportedEntry(absolute))) throw error;
    return join(canonicalPath(parent, use), basename(absolute));
  }
}

/** True when both paths lead to the same place, however they are spelled. */
export function isSamePath(a: string, b: string): boolean {
  try {
    return relative(canonicalPath(a, "read"), canonicalPath(b, "read")) === "";
  } catch {
    return false;
  }
}

/**
 * True when both paths name one entry of one folder, however they are spelled. Unlike `isSamePath`
 * this does not follow the entry itself: a link to a folder is not that folder.
 */
export function isSameEntry(a: string, b: string): boolean {
  try {
    const [first, second] = [a, b].map((path) => join(canonicalPath(dirname(resolve(path)), "read"), basename(resolve(path)))) as [string, string];
    if (relative(first, second) === "") return true;
    if (relative(dirname(first), dirname(second)) !== "") return false;
    // One entry can have two names: Windows also gives it a short one.
    const [one, other] = [first, second].map((path) => lstatSync(path, { bigint: true, throwIfNoEntry: false }));
    return !!one && !!other && one.ino !== 0n && one.ino === other.ino && one.dev === other.dev;
  } catch {
    return false;
  }
}

/** True when `path` lies below `root`. The root itself does not, nor does a path that cannot be resolved. */
export function isStrictlyBelow(root: string, path: string, use: "read" | "mutation" = "mutation"): boolean {
  try {
    const rest = relative(canonicalPath(root, use), canonicalPath(path, use));
    return rest !== "" && !isAbsolute(rest) && rest.split(sep)[0] !== "..";
  } catch {
    return false;
  }
}

/**
 * True when `value` names a place below a folder in the same way on every system: not absolute in
 * the form of any system, without `..`, and each part a safe name. A `.` part and a `/` at the end
 * are fine. This looks only at the text, not at links.
 */
export function isPlainRelativePath(value: unknown): value is string {
  if (typeof value !== "string" || /^(?:[\\/]|[a-z]:)/i.test(value)) return false;
  const parts = value.split(/[\\/]/).filter((part) => part !== "" && part !== ".");
  return parts.length > 0 && parts.every((part) => isSafePathSegment(part));
}

/** True when `value` is a plain relative path and leads to a place below `folder`, also through links. */
export function isInsideFolder(folder: string, value: unknown, use: "read" | "mutation" = "mutation"): value is string {
  return isPlainRelativePath(value) && isStrictlyBelow(folder, join(folder, value), use);
}

export const isMilestoneFileId = (id: string) => isSafePathSegment(id) || /^M\d{3}(?:-[a-z0-9]{6})?\/S\d+$/i.test(id);

export function nonPlainStatePath(root: string, target: string, kind: "file" | "entry" | "directory" | "links" = "file"): string | undefined {
  let current = root;
  try {
    const rel = relative(root, target);
    const realRoot = kind === "links" ? root : canonicalPath(root);
    for (const part of rel.split(sep)) {
      if (kind !== "links" && !isSafePathSegment(part)) return target;
      current = join(current, part);
      const entry = lstatSync(current, { throwIfNoEntry: false });
      if (!entry && hasUnreportedEntry(current)) return current;
      if (!entry) continue;
      if (kind === "links" && !entry.isSymbolicLink()) continue;
      const wantFile = kind !== "directory" && relative(current, target) === "";
      if (wantFile ? !entry.isFile() || (kind === "file" && entry.nlink > 1) : !entry.isDirectory()) return current;
    }
    if (kind !== "links" && process.platform === "win32" && relative(join(realRoot, rel), canonicalPath(target))) return target;
  } catch { if (kind !== "links") return current; }
}

export class StatePathError extends Error {}

/**
 * Use "entry" to replace or remove a name, "file" to read or write its bytes.
 * Only the latter requires the file to have a single name.
 */
export function statePath(root: string, kind: "file" | "entry" | "directory", ...parts: string[]): string {
  for (const part of parts) {
    if (!isSafePathSegment(part)) throw new StatePathError(`\`${part}\` cannot be used as a file name. GSD wrote nothing.`);
  }
  const path = join(root, ...parts);
  const problem = nonPlainStatePath(root, path, kind);
  if (problem) {
    const entry = `.gsd/${relative(root, problem).split(sep).join("/")}`;
    const expected = kind !== "directory" && problem === path ? "file" : "folder";
    const stat = lstatSync(problem, { throwIfNoEntry: false });
    if (stat?.isFile() && stat.nlink > 1) {
      throw new StatePathError(`\`${entry}\` has a second name (hard link). Replace it with a copy of its own.`);
    }
    const reason = stat?.isSymbolicLink() || (!stat && hasUnreportedEntry(problem))
      ? "is a link" : `is not a plain ${expected}`;
    throw new StatePathError(`\`${entry}\` ${reason}. GSD keeps its own files inside the project's \`.gsd\` folder. Replace it with a real ${expected}. To keep the state on another disk, link the whole \`.gsd\` folder.`);
  }
  if (!isStrictlyBelow(root, path)) throw new StatePathError(`\`${path}\` must be inside the project's \`.gsd\` folder.`);
  return path;
}
