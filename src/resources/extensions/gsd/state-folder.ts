// gsd-pi — Which state folder a project has, and what may stand in for `.gsd`. This only looks:
// it creates, moves and changes nothing. `repo-identity.ts` manages the folders.

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { hasFilesYes, isolatedOriginal, realPathOrNull } from "../../shared/project-trust-decisions.js";
import { plainText } from "../../shared/plain-text.js";
import { gsdHome } from "./gsd-home.js";
import { canonicalPath, isSafePathSegment, isSameEntry, isSamePath, nonPlainStatePath } from "./safe-path.js";

// ─── Identity of a repository ─────────────────────────────────────────────

export interface RepoMeta {
  version: number;
  hash: string;
  gitRoot: string;
  remoteUrl: string;
  createdAt: string;
}

export function isRepoMeta(value: unknown): value is RepoMeta {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return typeof v.version === "number"
    && typeof v.hash === "string"
    && typeof v.gitRoot === "string"
    && typeof v.remoteUrl === "string"
    && typeof v.createdAt === "string";
}

/**
 * Read repo metadata from the external state directory.
 * Returns null if the file doesn't exist or can't be parsed.
 */
export function readRepoMeta(externalPath: string): RepoMeta | null {
  const metaPath = join(externalPath, "repo-meta.json");
  try {
    if (!existsSync(metaPath)) return null;
    const raw = readFileSync(metaPath, "utf-8");
    const parsed = JSON.parse(raw);
    return isRepoMeta(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Get the git remote URL for "origin", or:
 * - "" when git cleanly reports no remote
 * - null when git command failed (transient/unknown)
 * Uses `git config` rather than `git remote get-url` for broader compat.
 */
export function getRemoteUrl(basePath: string, onUnknown?: (basePath: string, error: unknown) => void): string | null {
  try {
    return execFileSync("git", ["config", "--get", "remote.origin.url"], {
      cwd: basePath,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5_000,
    }).trim();
  } catch (error) {
    const status = typeof error === "object" && error !== null && "status" in error
      ? (error as { status?: number }).status
      : undefined;
    if (status === 1) {
      try {
        if (existsSync(join(resolveGitCommonDir(basePath), "config"))) return "";
      } catch {
        // Fall through to report unknown git/config failures.
      }
    }

    // Keep transient git failures distinct from "no remote configured".
    onUnknown?.(basePath, error);
    return null;
  }
}

/**
 * Resolve the git toplevel (real root) for the given path.
 * For worktrees this returns the main repo root, not the worktree path.
 */
export function canonicalizeExistingPath(path: string): string {
  try {
    // Use native realpath on Windows to resolve 8.3 short paths (e.g. RUNNER~1)
    return process.platform === "win32" ? realpathSync.native(path) : realpathSync(path);
  } catch {
    return resolve(path);
  }
}

function resolveGitCommonDir(basePath: string): string {
  try {
    return execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], {
      cwd: basePath,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5_000,
    }).trim();
  } catch {
    const raw = execFileSync("git", ["rev-parse", "--git-common-dir"], {
      cwd: basePath,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5_000,
    }).trim();
    return resolve(basePath, raw);
  }
}

export function resolveGitRoot(basePath: string): string {
  try {
    const commonDir = resolveGitCommonDir(basePath);
    const normalizedCommonDir = commonDir.replaceAll("\\", "/");

    // Normal repo or worktree with shared common dir pointing at <repo>/.git.
    if (normalizedCommonDir.endsWith("/.git")) {
      return canonicalizeExistingPath(resolve(commonDir, ".."));
    }

    // Some git setups may still expose <repo>/.git/worktrees/<name>.
    const worktreeMarker = "/.git/worktrees/";
    if (normalizedCommonDir.includes(worktreeMarker)) {
      return canonicalizeExistingPath(resolve(commonDir, "..", ".."));
    }

    // Fallback for unusual layouts.
    return canonicalizeExistingPath(execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: basePath,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 5_000,
    }).trim());
  } catch {
    return resolve(basePath);
  }
}

/**
 * Resolve the root directory that stores project-scoped external state.
 * Honors GSD_STATE_DIR override before falling back to GSD_HOME.
 */
export function externalProjectsRoot(): string {
  const base = process.env.GSD_STATE_DIR || gsdHome();
  return join(base, "projects");
}

/**
 * Read the `.gsd-id` marker from the project root.
 * Returns the identity hash, or null if the marker doesn't exist or is unreadable.
 */
export function readGsdIdMarker(projectPath: string): string | null {
  try {
    const markerPath = join(projectPath, ".gsd-id");
    if (!existsSync(markerPath)) return null;
    const content = readFileSync(markerPath, "utf-8").trim();
    return /^[a-zA-Z0-9_-]+$/.test(content) ? content : null;
  } catch {
    return null;
  }
}

/** The identity of a repository: from its remote or, without one, from the folder of the checkout. */
export function identityHash(remoteUrl: string | null, gitRoot: string): string {
  return createHash("sha256").update(remoteUrl || `\n${gitRoot}`).digest("hex").slice(0, 12);
}

// ─── What may stand in for `.gsd` ─────────────────────────────────────────

/**
 * The first level of `.gsd` that GSD itself writes, in small letters. Not here: entries whose own
 * code checks them (`worktrees` in `worktree-manager.ts`, `<milestone>-META.json` in
 * `git-service.ts`, `parallel` with `assertRealParallelFolder`, so that running workers can always be
 * stopped); `skills`, `extensions`, `agents`, `workflows` and other folders that the user fills; and
 * Markdown files, which GSD replaces without following a link.
 */
export const OWN_STATE_ENTRIES: ReadonlySet<string> = new Set([
  // Folders
  ".milestone-shelter", "activity", "artifact", "artifacts", "audit", "audits", "backlog", "backups",
  "browser-baselines", "browser-state", "capture", "captures", "codebase", "debug", "exec", "forensics",
  "graphs", "journal", "knowledge", "migration", "migration-applications", "milestone", "milestones",
  "milestones.migrating", "notes", "phases", "plans", "quarantine", "quick",
  "recovery-applications", "reports", "research", "reviews", "roadmaps", "runtime", "safety", "sketches",
  "slices", "spikes", "summaries", "tasks", "uat", "validation", "verification", "workflow", "workflow-runs",
  // Files
  ".compat.json", "active.json", "audit-log.jsonl", "auto.lock", "completed-units.json",
  "discussion-manifest.json", "doctor-history.jsonl", "event-log.jsonl", "git-action-failures.log",
  "github-sync.json", "gsd.db", "hook-state.json", "lifecycle-shadow-observation-loss.jsonl",
  "metrics.json", "notifications.jsonl", "notifications.lock", "orchestrator.json", "queue-order.json",
  "repo-meta.json", "routing-history.json", "slice-orchestrator.json", "state-manifest.json", "state.json", "unit-claims.db",
]);

/** The same for names with a changing part: `gsd.db-wal`, `auto-M001.lock`. */
const OWN_STATE_ENTRY_RE = /^(?:gsd\.db[-.].+|unit-claims\.db-.+|auto-.+\.lock|completed-units-.+\.json|event-log-.+|notifications\.jsonl\..+|metrics\..+)$/;

/** True when GSD writes the entry `name` directly in `.gsd`. */
export function isOwnStateEntry(name: string): boolean {
  const lower = name.toLowerCase();
  return OWN_STATE_ENTRIES.has(lower) || OWN_STATE_ENTRY_RE.test(lower);
}

/** Where the link at `place` leads, or undefined when there is no link. Reads nothing in the target. */
function linkTarget(place: string): string | undefined {
  const parent = dirname(place);
  try {
    const entry = lstatSync(place, { throwIfNoEntry: false });
    // Windows can report a junction to a missing drive as no entry at all.
    if (entry ? !entry.isSymbolicLink() : nonPlainStatePath(parent, place, "directory") !== place) return undefined;
  } catch {
    return undefined; // not readable: the code that uses it says so
  }
  try {
    return realpathSync.native(place);
  } catch {
    try {
      return canonicalPath(resolve(realPathOrNull(parent) ?? parent, readlinkSync(place)), "read");
    } catch {
      return place;
    }
  }
}

/**
 * True when `target` is a state folder of the project in `folder`: the one that GSD works out for it,
 * or another one in the same place whose `repo-meta.json` names this checkout or its remote.
 */
export function isStateFolderOf(folder: string, target: string): boolean {
  const projects = externalProjectsRoot();
  const remote = getRemoteUrl(folder);
  const gitRoot = resolveGitRoot(folder);
  const own = process.env.GSD_PROJECT_ID || identityHash(remote, gitRoot);
  if (isSafePathSegment(own) && isSamePath(join(projects, own), target)) return true;
  const kept = isSamePath(projects, dirname(target)) ? readRepoMeta(target) : null;
  if (!kept) return false;
  if (remote && kept.remoteUrl === remote) return true;
  if (kept.gitRoot === "") return false;
  if (isSamePath(kept.gitRoot, gitRoot)) return true;
  // A project without a remote that was moved: its old place is gone, and its marker names this folder.
  return remote === "" && kept.remoteUrl === "" && !existsSync(kept.gitRoot) && readGsdIdMarker(folder) === basename(target);
}

/** What a look at one `.gsd` gave. Nothing is set for a real folder and for a state folder of the project. */
export interface StatePlace {
  /** Why GSD does not use it. */
  problem?: string;
  /** Another folder, which needs the yes of the user. */
  target?: string;
  /** The folder whose yes was used. */
  yesOf?: string;
}

/**
 * Looks at `.gsd` at `place`. A real folder is fine, and so is a link to a state folder of this
 * project or to one of `known`, the folders that GSD uses for the same project. Every other target
 * needs the yes of the user for the files of the project.
 */
export function checkStatePlace(place: string, known: readonly string[] = [], hasYes = hasFilesYes): StatePlace {
  const folder = dirname(place);
  // The home of GSD and a state folder in it can be links of the user. A link that leads to the home
  // is not the home, so this does not follow `place`.
  const usersOwn = isSameEntry(place, gsdHome()) || isSamePath(folder, externalProjectsRoot());
  const target = usersOwn ? undefined : linkTarget(place);
  let yesOf: string | undefined;
  if (target !== undefined && !known.some((other) => isSamePath(other, target))) {
    const real = realPathOrNull(folder);
    const original = real && isolatedOriginal(real);
    if (original && isSamePath(join(original, ".gsd"), target)) return checkStatePlace(join(original, ".gsd"), [], hasYes);
    // First the yes: the other question starts Git.
    if (hasYes(folder)) yesOf = folder;
    else if (!isStateFolderOf(folder, target)) return { problem: stateLinkProblem(target), target };
  }
  const linked = linkedOwnEntry(place);
  return linked ? { problem: linked } : { yesOf };
}

function stateLinkProblem(target: string): string {
  return `\`.gsd\` is a link to \`${plainText(target)}\`, a different folder than GSD selected for this project. GSD uses it only with your `
    + "yes for the project files: answer with `/trust`, or put `--approve` before the command for one run. A yes moves no data. "
    + "To use a real folder, first copy the state into it, then put it in the place of the link.";
}

/** Why GSD does not use a state folder with a link in place of an entry that GSD writes. */
function linkedOwnEntry(place: string): string | undefined {
  let names: string[];
  try {
    names = readdirSync(place);
  } catch {
    return undefined; // no folder, or not readable: the code that uses it says so
  }
  const name = names.sort().find((entry) => isOwnStateEntry(entry) && linkTarget(join(place, entry)) !== undefined);
  return name === undefined ? undefined : linkedEntryProblem(place, name);
}

/** Stops a write below `.gsd/parallel` when that is a link. */
export function assertRealParallelFolder(gsdDir: string): void {
  if (linkTarget(join(gsdDir, "parallel")) !== undefined) throw new Error(linkedEntryProblem(gsdDir, "parallel"));
}

function linkedEntryProblem(place: string, name: string): string {
  let kind = "file"; // a database, such as `gsd.db` with the files beside it, is never a folder
  if (!/\.db(?:$|[-.])/i.test(name)) {
    try {
      kind = statSync(join(place, name)).isFile() ? "file" : "folder";
    } catch {
      kind = "file or folder"; // the target is missing
    }
  }
  return `\`.gsd/${plainText(name)}\` is a link. GSD keeps its own files inside the project's \`.gsd\` folder. `
    + `Put the real ${kind} in its place. To keep the state on another disk, link the whole \`.gsd\` folder.`;
}
