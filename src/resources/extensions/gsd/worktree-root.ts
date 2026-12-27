import { execFile, execFileSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { gsdHome } from "./gsd-home.js";

export interface WorktreeSegment {
  gsdIdx: number;
  afterWorktrees: number;
}

export function normalizeWorktreePathForCompare(path: string): string {
  let normalized: string;
  try {
    normalized = realpathSync(path);
  } catch {
    normalized = resolve(path);
  }
  const slashed = normalized.replaceAll("\\", "/");
  const trimmed = slashed.replace(/\/+$/, "");
  return process.platform === "win32" ? (trimmed || "/").toLowerCase() : (trimmed || "/");
}

/**
 * Find the GSD worktree segment in the canonical layout (.gsd-worktrees/),
 * the legacy direct layout (.gsd/worktrees/), and the symlink-resolved
 * external-state layout used by ~/.gsd/projects/<hash>.
 */
export function findWorktreeSegment(normalizedPath: string): WorktreeSegment | null {
  const canonicalMarker = "/.gsd-worktrees/";
  const canonicalIdx = normalizedPath.indexOf(canonicalMarker);
  if (canonicalIdx !== -1) {
    return { gsdIdx: canonicalIdx, afterWorktrees: canonicalIdx + canonicalMarker.length };
  }

  const directMarker = "/.gsd/worktrees/";
  const directIdx = normalizedPath.indexOf(directMarker);
  if (directIdx !== -1) {
    return { gsdIdx: directIdx, afterWorktrees: directIdx + directMarker.length };
  }

  const externalRe = /\/\.gsd\/projects\/[^/]+\/worktrees\//;
  const externalMatch = normalizedPath.match(externalRe);
  if (externalMatch && externalMatch.index !== undefined) {
    return {
      gsdIdx: externalMatch.index,
      afterWorktrees: externalMatch.index + externalMatch[0].length,
    };
  }

  const projectsRoot = join(process.env.GSD_STATE_DIR || gsdHome(), "projects")
    .replaceAll("\\", "/")
    .replace(/\/+$/, "");
  const marker = `${projectsRoot}/`;
  if (normalizedPath.startsWith(marker)) {
    const rel = normalizedPath.slice(marker.length);
    const worktreesIdx = rel.indexOf("/worktrees/");
    if (worktreesIdx > 0) {
      const gsdIdx = marker.length + worktreesIdx;
      return {
        gsdIdx,
        afterWorktrees: gsdIdx + "/worktrees/".length,
      };
    }
  }

  return null;
}

export function isGsdWorktreePath(path: string): boolean {
  return findWorktreeSegment(path.replaceAll("\\", "/")) !== null;
}

/**
 * Root directory of the GSD worktree a path lies in (the `<MID>` directory
 * below the worktrees container), or null when the path is not inside a
 * recognized worktree layout. Pure string split, sliced from the ORIGINAL
 * string so it keeps its separators.
 */
export function worktreeRootFromWorktreePath(path: string): string | null {
  const normalized = path.replaceAll("\\", "/");
  const segment = findWorktreeSegment(normalized);
  if (!segment) return null;
  const nameEnd = normalized.indexOf("/", segment.afterWorktrees);
  const root = nameEnd === -1 ? path : path.slice(0, nameEnd);
  return root.length > segment.afterWorktrees ? root : null;
}

/**
 * Project-root prefix of a GSD worktree path, or null when the path is not
 * inside a recognized worktree layout. Pure string split — no env handling,
 * HOME guard, or filesystem fallbacks (resolveWorktreeProjectRoot adds
 * those). Separator normalization is 1:1 on characters, so the prefix is
 * sliced from the ORIGINAL string and keeps its separators.
 */
export function projectRootFromWorktreePath(path: string): string | null {
  const segment = findWorktreeSegment(path.replaceAll("\\", "/"));
  return segment ? path.slice(0, segment.gsdIdx) : null;
}

/**
 * When a milestone worktree lives under the external-state layout
 * (`<gsdHome>/projects/<hash>/worktrees/<MID>/`, or the `GSD_STATE_DIR`
 * equivalent), return the parent project's authoritative external `.gsd`
 * directory. Returns null for direct layout worktrees
 * (`<repo>/.gsd/worktrees/<MID>/`).
 */
export function resolveExternalStateProjectGsdFromWorktreePath(projectPath: string): string | null {
  const normalized = resolve(projectPath).replaceAll("\\", "/");

  // Canonical/direct layouts — parent state is resolved via repoIdentity(git root).
  if (normalized.includes("/.gsd-worktrees/")) return null;
  if (normalized.includes("/.gsd/worktrees/") && !normalized.includes("/.gsd/projects/")) {
    return null;
  }

  const externalDotGsd = /[/\\]\.gsd[/\\]projects[/\\][^/\\]+[/\\]worktrees(?:[/\\]|$)/.exec(normalized);
  if (externalDotGsd && externalDotGsd.index !== undefined) {
    const worktreesIdx = externalDotGsd[0].search(/[/\\]worktrees(?:[/\\]|$)/);
    return resolve(normalized.slice(0, externalDotGsd.index + worktreesIdx));
  }

  const projectsRoot = join(process.env.GSD_STATE_DIR || gsdHome(), "projects").replaceAll("\\", "/").replace(/\/+$/, "");
  const marker = `${projectsRoot}/`;
  if (normalized.startsWith(marker)) {
    const rel = normalized.slice(marker.length);
    const slash = rel.indexOf("/");
    if (slash === -1) return null;
    const hash = rel.slice(0, slash);
    const rest = rel.slice(slash + 1);
    if (rest.startsWith("worktrees/") || rest === "worktrees") {
      return resolve(projectsRoot, hash);
    }
  }

  return null;
}

/**
 * Identity hash for an external-state project directory (`basename` of the
 * `~/.gsd/projects/<hash>` path). Returns null when the path is not in that
 * layout.
 */
export function resolveExternalStateProjectIdentityFromWorktreePath(projectPath: string): string | null {
  const projectGsd = resolveExternalStateProjectGsdFromWorktreePath(projectPath);
  return projectGsd ? basename(projectGsd) : null;
}

/**
 * Resolve the canonical project root for worktree operations.
 *
 * `originalBasePath` wins when available because session state already knows the
 * root. `GSD_PROJECT_ROOT` is the next strongest signal for worker processes.
 * Otherwise, derive the root from direct `.gsd/worktrees` paths, or recover it
 * from the worktree `.git` file for symlink-resolved ~/.gsd/project paths.
 */
export function resolveWorktreeProjectRoot(
  basePath: string,
  originalBasePath?: string | null,
): string {
  const explicitOriginal = originalBasePath?.trim();
  if (explicitOriginal) return resolveProjectRootFromPath(explicitOriginal);

  const envProjectRoot = process.env.GSD_PROJECT_ROOT?.trim();
  if (envProjectRoot && isGsdWorktreePath(basePath)) {
    return resolveProjectRootFromPath(envProjectRoot);
  }

  return resolveProjectRootFromPath(basePath || envProjectRoot || process.cwd());
}

export function resolveWorktreeOwningProjectRoot(basePath: string): string {
  return resolveProjectRootFromPath(basePath);
}

export interface WorktreeRootIdentity {
  projectRoot: string | null;
  worktreeRoot: string | null;
  status: "verified" | "partial" | "unavailable";
}

/**
 * Return path evidence only when the requested path resolves to a live Git
 * working tree and the recognized worktree layout agrees with Git's root.
 * This verifies filesystem layout, not process ownership or permission to
 * attach to a session.
 */
export function resolveWorktreeIdentity(path: string): WorktreeRootIdentity {
  try {
    const gitRoot = resolveVerifiedGitWorkingTreeRoot(path);
    if (!gitRoot || !existsSync(gitRoot) || !statSync(gitRoot).isDirectory()) {
      return { projectRoot: null, worktreeRoot: null, status: "unavailable" };
    }

    const projectRoot = resolveProjectRootFromPathWithGitRoot(path, gitRoot);
    if (!existsSync(projectRoot) || !statSync(projectRoot).isDirectory()) {
      return { projectRoot: null, worktreeRoot: null, status: "partial" };
    }

    const normalizedGitRoot = normalizeWorktreePathForCompare(gitRoot);
    const candidateWorktreeRoot = worktreeRootFromWorktreePath(path);
    const resolvedProjectRoot = realpathSync(projectRoot);
    if (candidateWorktreeRoot) {
      if (
        !existsSync(candidateWorktreeRoot) ||
        !statSync(candidateWorktreeRoot).isDirectory() ||
        normalizeWorktreePathForCompare(candidateWorktreeRoot) !== normalizedGitRoot
      ) {
        return { projectRoot: null, worktreeRoot: null, status: "partial" };
      }

      const projectCommonDirectory = resolveVerifiedGitCommonDirectory(projectRoot);
      const worktreeCommonDirectory = resolveVerifiedGitCommonDirectory(candidateWorktreeRoot, gitRoot);
      if (
        !projectCommonDirectory ||
        !worktreeCommonDirectory ||
        projectCommonDirectory !== worktreeCommonDirectory
      ) {
        return { projectRoot: resolvedProjectRoot, worktreeRoot: null, status: "partial" };
      }
    } else if (!pathIsWithinRoot(gitRoot, projectRoot) || !pathIsWithinRoot(projectRoot, path)) {
      return { projectRoot: null, worktreeRoot: null, status: "partial" };
    }

    return {
      projectRoot: resolvedProjectRoot,
      worktreeRoot: candidateWorktreeRoot ? realpathSync(candidateWorktreeRoot) : null,
      status: "verified",
    };
  } catch {
    return { projectRoot: null, worktreeRoot: null, status: "unavailable" };
  }
}

export const WORKTREE_IDENTITY_PROBE_BUDGET_MS = 2_000;

/** Resolve Git-backed root evidence without blocking the RPC event loop. */
export async function resolveWorktreeIdentityAsync(
  path: string,
  deadlineAt = Date.now() + WORKTREE_IDENTITY_PROBE_BUDGET_MS,
): Promise<WorktreeRootIdentity> {
  try {
    const gitProbe = await resolveVerifiedGitWorkingTreeProbeAsync(path, deadlineAt);
    if (!gitProbe || !existsSync(gitProbe.root) || !statSync(gitProbe.root).isDirectory()) {
      return { projectRoot: null, worktreeRoot: null, status: "unavailable" };
    }

    const projectRoot = resolveProjectRootFromPathWithGitRoot(path, gitProbe.root);
    if (!existsSync(projectRoot) || !statSync(projectRoot).isDirectory()) {
      return { projectRoot: null, worktreeRoot: null, status: "partial" };
    }

    const candidateWorktreeRoot = worktreeRootFromWorktreePath(path);
    const resolvedProjectRoot = realpathSync(projectRoot);
    if (candidateWorktreeRoot) {
      if (
        !existsSync(candidateWorktreeRoot) ||
        !statSync(candidateWorktreeRoot).isDirectory() ||
        normalizeWorktreePathForCompare(candidateWorktreeRoot) !== normalizeWorktreePathForCompare(gitProbe.root)
      ) {
        return { projectRoot: null, worktreeRoot: null, status: "partial" };
      }

      const projectCommonDirectory = await resolveVerifiedGitCommonDirectoryAsync(projectRoot, deadlineAt);
      if (!projectCommonDirectory || projectCommonDirectory !== gitProbe.commonDirectory) {
        return { projectRoot: resolvedProjectRoot, worktreeRoot: null, status: "partial" };
      }
    } else if (!pathIsWithinRoot(gitProbe.root, projectRoot) || !pathIsWithinRoot(projectRoot, path)) {
      return { projectRoot: null, worktreeRoot: null, status: "partial" };
    }

    return {
      projectRoot: resolvedProjectRoot,
      worktreeRoot: candidateWorktreeRoot ? realpathSync(candidateWorktreeRoot) : null,
      status: "verified",
    };
  } catch {
    return { projectRoot: null, worktreeRoot: null, status: "unavailable" };
  }
}

interface GitWorktreeProbe {
  root: string;
  commonDirectory: string;
}

async function resolveVerifiedGitWorkingTreeProbeAsync(
  path: string,
  deadlineAt: number,
): Promise<GitWorktreeProbe | null> {
  const output = await runGitOutputAsync(path, ["rev-parse", "--show-toplevel", "--git-common-dir"], deadlineAt);
  if (!output) return null;
  const [rawRoot, rawCommonDirectory] = output.split(/\r?\n/).map((value) => value.trim());
  if (!rawRoot || !rawCommonDirectory || !isAbsolute(rawRoot)) return null;
  const root = realpathSync(rawRoot);
  const commonDirectory = isAbsolute(rawCommonDirectory)
    ? rawCommonDirectory
    : resolve(root, rawCommonDirectory);
  return { root, commonDirectory: normalizeWorktreePathForCompare(commonDirectory) };
}

async function resolveVerifiedGitCommonDirectoryAsync(path: string, deadlineAt: number): Promise<string | null> {
  const commonDirectory = await runGitOutputAsync(path, ["rev-parse", "--git-common-dir"], deadlineAt);
  if (!commonDirectory) return null;
  const absoluteCommonDirectory = isAbsolute(commonDirectory)
    ? commonDirectory
    : resolve(path, commonDirectory);
  return normalizeWorktreePathForCompare(absoluteCommonDirectory);
}

function runGitOutputAsync(path: string, args: string[], deadlineAt: number): Promise<string | null> {
  const timeout = Math.floor(deadlineAt - Date.now());
  if (timeout <= 0) return Promise.resolve(null);

  return new Promise((resolveOutput) => {
    execFile(
      "git",
      ["-C", path, ...args],
      {
        encoding: "utf8",
        env: gitEnvironmentWithoutInheritedContext(),
        maxBuffer: 1024 * 1024,
        timeout,
        windowsHide: true,
      },
      (error, stdout) => resolveOutput(error ? null : stdout.trim()),
    );
  });
}

function resolveVerifiedGitWorkingTreeRoot(path: string): string | null {
  try {
    const output = execFileSync("git", ["-C", path, "rev-parse", "--show-toplevel"], {
      encoding: "utf8",
      env: gitEnvironmentWithoutInheritedContext(),
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2_000,
    });
    const root = output.trim();
    return root && isAbsolute(root) ? realpathSync(root) : null;
  } catch {
    return null;
  }
}

function resolveVerifiedGitCommonDirectory(path: string, workingTreeRoot?: string): string | null {
  const root = workingTreeRoot ?? resolveVerifiedGitWorkingTreeRoot(path);
  if (!root) return null;

  try {
    const output = execFileSync("git", ["-C", root, "rev-parse", "--git-common-dir"], {
      encoding: "utf8",
      env: gitEnvironmentWithoutInheritedContext(),
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2_000,
    });
    const commonDirectory = output.trim();
    if (!commonDirectory) return null;
    const absoluteCommonDirectory = isAbsolute(commonDirectory)
      ? commonDirectory
      : resolve(root, commonDirectory);
    return normalizeWorktreePathForCompare(absoluteCommonDirectory);
  } catch {
    return null;
  }
}

export function gitEnvironmentWithoutInheritedContext() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("GIT_")) delete env[key];
  }
  return env;
}

function pathIsWithinRoot(root: string, candidate: string): boolean {
  const normalizedRoot = normalizeWorktreePathForCompare(root);
  const normalizedCandidate = normalizeWorktreePathForCompare(candidate);
  const prefix = normalizedRoot.endsWith("/") ? normalizedRoot : `${normalizedRoot}/`;
  return normalizedCandidate === normalizedRoot || normalizedCandidate.startsWith(prefix);
}

function resolveProjectRootFromPath(path: string): string {
  const normalizedPath = path.replaceAll("\\", "/");
  const segment = findWorktreeSegment(normalizedPath);
  const gitRoot = segment ? null : resolveGitWorkingTreeRoot(path);
  return resolveProjectRootFromPathWithGitRoot(path, gitRoot);
}

function resolveProjectRootFromPathWithGitRoot(path: string, gitRoot: string | null): string {
  const normalizedPath = path.replaceAll("\\", "/");
  const segment = findWorktreeSegment(normalizedPath);
  if (segment && resolveExternalStateProjectGsdFromWorktreePath(path)) {
    const gitFileProjectRoot = resolveProjectRootFromGitFile(path);
    if (gitFileProjectRoot) return gitFileProjectRoot;
  }
  if (!segment) {
    // Walk up to an ancestor `.gsd` only inside one git working tree — the same
    // rule as probeGsdRoot in paths.ts. A folder in no git repository is its own
    // project root: without a git boundary the walk adopts an unrelated
    // ancestor project, and init then runs `git init` and writes setup files
    // in a folder the user never opened.
    if (!gitRoot) return path;
    const nearest = resolveNearestBootstrappedGsdRoot(path);
    if (nearest) return nearest;
    const stateDirectory = process.env.GSD_STATE_DIR || gsdHome();
    const externalStateParent = normalizeWorktreePathForCompare(resolve(stateDirectory, ".."));
    return normalizeWorktreePathForCompare(gitRoot) === externalStateParent ? path : gitRoot;
  }

  // Slice at the first `.gsd` boundary, but never past the worktree segment:
  // in the canonical layout (`<root>/.gsd-worktrees/<MID>/.gsd/...`) the first
  // `/.gsd/` occurrence is the worktree-local projection dir, not the project
  // root's state dir.
  const sepChar = path.includes("\\") ? "\\" : "/";
  const gsdMarker = `${sepChar}.gsd${sepChar}`;
  const markerIdx = path.indexOf(gsdMarker);
  const sliceIdx = markerIdx !== -1 ? Math.min(markerIdx, segment.gsdIdx) : segment.gsdIdx;
  const candidate = path.slice(0, sliceIdx);

  const stateDirectory = process.env.GSD_STATE_DIR || gsdHome();
  const stateDirectoryNorm = normalizeWorktreePathForCompare(stateDirectory);
  const candidateStatePath = normalizeWorktreePathForCompare(candidate);

  if (
    candidateStatePath === stateDirectoryNorm ||
    candidateStatePath.startsWith(`${stateDirectoryNorm}/`)
  ) {
    const realRoot = resolveProjectRootFromGitFile(path);
    return realRoot ?? path;
  }

  return candidate;
}

function resolveNearestBootstrappedGsdRoot(path: string): string | null {
  try {
    let dir = existsSync(path) && !statSync(path).isDirectory()
      ? resolve(path, "..")
      : path;
    const stateDirectory = process.env.GSD_STATE_DIR || gsdHome();
    const externalStateParent = normalizeWorktreePathForCompare(resolve(stateDirectory, ".."));

    for (let i = 0; i < 30; i++) {
      if (normalizeWorktreePathForCompare(dir) === externalStateParent) return null;
      if (hasGsdBootstrapArtifacts(join(dir, ".gsd"))) return dir;

      const gitPath = join(dir, ".git");
      if (existsSync(gitPath)) return null;

      const parent = resolve(dir, "..");
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    // Non-fatal: callers fall back to git root resolution.
  }
  return null;
}

// The project root (and so the DB path) is anchored on the database and the
// user's preferences, never on projection files such as milestones/.
function hasGsdBootstrapArtifacts(gsdPath: string): boolean {
  return existsSync(gsdPath) &&
    (existsSync(join(gsdPath, "gsd.db")) ||
      existsSync(join(gsdPath, "PREFERENCES.md")) ||
      existsSync(join(gsdPath, "preferences.md")));
}

function resolveGitWorkingTreeRoot(path: string): string | null {
  try {
    let dir = existsSync(path) && !statSync(path).isDirectory()
      ? resolve(path, "..")
      : path;
    const stateDirectory = process.env.GSD_STATE_DIR || gsdHome();
    const externalStateParent = normalizeWorktreePathForCompare(resolve(stateDirectory, ".."));

    for (let i = 0; i < 30; i++) {
      const gitPath = join(dir, ".git");
      if (existsSync(gitPath)) return dir;
      if (normalizeWorktreePathForCompare(dir) === externalStateParent) return null;

      const parent = resolve(dir, "..");
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    // Non-fatal: callers either keep the original path or fail closed.
  }
  return null;
}

function resolveProjectRootFromGitFile(worktreePath: string): string | null {
  try {
    let dir = worktreePath;
    for (let i = 0; i < 30; i++) {
      const gitPath = join(dir, ".git");
      if (existsSync(gitPath)) {
        const content = readFileSync(gitPath, "utf8").trim();
        if (content.startsWith("gitdir: ")) {
          const gitDir = resolve(dir, content.slice(8));
          const dotGitDir = resolve(gitDir, "..", "..");
          if (dotGitDir.endsWith(".git") || dotGitDir.endsWith(".git/") || dotGitDir.endsWith(".git\\")) {
            return resolve(dotGitDir, "..");
          }

          const commonDirPath = join(gitDir, "commondir");
          if (existsSync(commonDirPath)) {
            const commonDir = readFileSync(commonDirPath, "utf8").trim();
            const resolvedCommonDir = resolve(gitDir, commonDir);
            return resolve(resolvedCommonDir, "..");
          }
        }
        break;
      }

      const parent = resolve(dir, "..");
      if (parent === dir) break;
      dir = parent;
    }
  } catch {
    // Non-fatal: callers either keep the original path or fail closed.
  }
  return null;
}
