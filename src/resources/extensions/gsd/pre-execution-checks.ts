// Project/App: gsd-pi
// File Purpose: Pre-execution validation checks for GSD task plans.

/**
 * Pre-Execution Checks — Validate task plans before execution begins.
 *
 * Runs these checks against a slice's task plan:
 *   1. Package existence — npm view calls in parallel with timeout
 *   2. File path consistency — verify files exist or are in prior expected_output
 *   3. Task ordering — detect impossible ordering (task reads file created later)
 *   4. Interface contracts — detect contradictory function signatures (warn only)
 *   5. Verify path operands — referenced repo paths must exist or be produced
 *
 * Design principles:
 *   - Pure functions taking (tasks: TaskRow[], basePath: string) for testability
 *   - Network failures warn, don't fail (R012 conservative design)
 *   - Total execution <2s target (R013)
 *   - No AST parsers — interface parsing is heuristic (regex on code blocks)
 */

import { existsSync, readdirSync, statSync } from "node:fs";
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { basename, isAbsolute, relative, resolve } from "node:path";
import { mayRunProjectCommands } from "./project-commands.js";
import type { TaskRow } from "./db-task-slice-rows.js";
import type { PreExecutionCheckJSON } from "./verification-evidence.ts";
import { preExecutionVerifyProblem } from "./verification-gate.js";
import { isClosedStatus, normalizeLegacyLifecycleStatus } from "./status-guards.js";
import { FRAMEWORK_METADATA_DIRS, PLANNING_ARTIFACT_NAME_RE } from "./paths.js";
import { buildProgramInvocation, type ProgramInvocation } from "../../shared/windows-program-lookup.js";

// ─── Result Types ────────────────────────────────────────────────────────────

export interface PreExecutionResult {
  /** Overall result: pass if no blocking failures, warn if non-blocking issues, fail if blocking issues */
  status: "pass" | "warn" | "fail";
  /** All check results */
  checks: PreExecutionCheckJSON[];
  /** Total duration in milliseconds */
  durationMs: number;
}

export interface PreExecutionCheckContext {
  additionalRoots?: string[];
  canonicalProjectRoot?: string;
}

function inputExistsOnDisk(
  normalizedFile: string,
  basePath: string,
  context?: PreExecutionCheckContext,
): boolean {
  if (existsSync(resolve(basePath, normalizedFile))) return true;

  // Worktree mode: a referenced file may live at the canonical project root
  // rather than inside the isolated worktree checkout — either project
  // metadata (.gsd/...) or source from already-merged work that has not yet
  // reached this worktree. Accept either as satisfying the input.
  if (context?.canonicalProjectRoot) {
    if (existsSync(resolve(context.canonicalProjectRoot, normalizedFile))) return true;
  }

  if ((context?.additionalRoots ?? []).some((root) => existsSync(resolve(root, normalizedFile)))) {
    return true;
  }

  // Monorepo fallback: when plans emit paths relative to a sub-project
  // root (e.g. src/...) while basePath points at the workspace root, accept
  // a unique immediate-subdirectory match (e.g. frontend/src/...).
  if (normalizedFile.startsWith("/") || normalizedFile.startsWith("../")) {
    return false;
  }

  let matches = 0;
  try {
    for (const entry of readdirSync(basePath, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (entry.name === ".git" || entry.name === ".gsd" || entry.name === "node_modules") continue;
      if (existsSync(resolve(basePath, entry.name, normalizedFile))) {
        matches += 1;
        if (matches > 1) return false;
      }
    }
  } catch {
    return false;
  }

  return matches === 1;
}

export function checkVerificationCommands(tasks: TaskRow[]): PreExecutionCheckJSON[] {
  const results: PreExecutionCheckJSON[] = [];

  for (const task of tasks) {
    // Terminal tasks (complete/done/skipped/closed) never execute, so their
    // verify commands are irrelevant to upcoming execution. Flagging them
    // corners the re-dispatched plan-slice unit: gsd_plan_task refuses
    // terminal tasks and gsd_task_reopen is outside its tool contract, so the
    // demanded repair is impossible and the retry loop burns out (#1615).
    if (isClosedStatus(task.status)) continue;

    const problem = preExecutionVerifyProblem(task.verify, task.id);
    if (problem) {
      results.push({
        category: "tool",
        target: `${task.id} Verify`,
        passed: false,
        message: `Unsafe or non-runnable Verify command: ${problem}`,
        blocking: true,
      });
    }
  }

  return results;
}

// ─── Package Existence Check ─────────────────────────────────────────────────

/**
 * Extract npm package names from task descriptions.
 * Looks for:
 *   - `npm install <pkg>` patterns
 *   - Code blocks with `require('<pkg>')` or `import ... from '<pkg>'`
 *   - Explicit mentions like "uses lodash" or "package: axios"
 */
export function extractPackageReferences(description: string): string[] {
  const packages = new Set<string>();

  // Common words that aren't package names but might appear after install
  const stopwords = new Set([
    "then", "and", "the", "to", "a", "an", "in", "for", "with", "from", "or",
    "npm", "yarn", "pnpm", "i", // Don't capture the command itself
  ]);

  // npm install <pkg> patterns (handles npm i, npm add, yarn add, pnpm add)
  // Anchor to start-of-line command shape so prose mentions like
  // "npm install hits worktree symlink breakage" are not parsed as packages.
  const installCmdPattern = /(^|\n)\s*(?:[$>]\s*)?(?:npm\s+(?:install|i|add)|yarn\s+add|pnpm\s+add)\s+/g;
  let cmdMatch: RegExpExecArray | null;
  
  while ((cmdMatch = installCmdPattern.exec(description)) !== null) {
    // Start after the install command
    const afterCmd = description.slice(cmdMatch.index + cmdMatch[0].length);
    
    // Match package-like tokens (alphanumeric, @, /, -, _) until we hit
    // something that's not a package (non-token char after whitespace)
    const tokenPattern = /^([@a-zA-Z][a-zA-Z0-9@/_-]*)(?:\s+|$)/;
    let remaining = afterCmd;
    
    while (remaining.length > 0) {
      // Skip any flags like -D, --save-dev
      const flagMatch = remaining.match(/^(-[a-zA-Z-]+)\s*/);
      if (flagMatch) {
        remaining = remaining.slice(flagMatch[0].length);
        continue;
      }
      
      // Try to match a package name
      const pkgMatch = remaining.match(tokenPattern);
      if (pkgMatch) {
        const token = pkgMatch[1];
        // Skip stopwords - they indicate end of package list
        if (stopwords.has(token.toLowerCase())) {
          break;
        }
        packages.add(normalizePackageName(token));
        remaining = remaining.slice(pkgMatch[0].length);
      } else {
        // Not a package name, stop parsing this install command
        break;
      }
    }
  }

  // require('pkg') or `import ... from 'pkg'` in code blocks.
  // The `from\s+['"]` branch MUST be preceded by an `import` keyword so that
  // natural-language prose like `from "What's Next"` or `from 'master'` does
  // not produce false package-existence failures.  Requiring the leading import
  // keyword anchors the match to JavaScript/TypeScript syntax.
  // See: https://github.com/open-gsd/gsd-pi/issues/4388
  const importPattern = /(?:require\s*\(\s*['"]|import\b[\s\S]*?\bfrom\s+['"])([a-zA-Z0-9@/_-]+)['"\)]/g;
  let importMatch: RegExpExecArray | null;
  while ((importMatch = importPattern.exec(description)) !== null) {
    // Skip relative imports and node builtins
    const pkg = importMatch[1];
    if (!pkg.startsWith(".") && !pkg.startsWith("node:") && !pkg.startsWith("@/")) {
      packages.add(normalizePackageName(pkg));
    }
  }

  return Array.from(packages);
}

/**
 * Normalize package name to registry-checkable form.
 * Handles scoped packages (@org/pkg) and subpaths (pkg/subpath → pkg).
 */
function normalizePackageName(raw: string): string {
  // Scoped package: @org/pkg or @org/pkg/subpath
  if (raw.startsWith("@")) {
    const parts = raw.split("/");
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : raw;
  }
  // Regular package: pkg or pkg/subpath
  return raw.split("/")[0];
}

/**
 * Check if a package exists on npm registry.
 * Returns null on success, error message on failure.
 * Times out after timeoutMs (default 5000ms).
 */
async function checkPackageOnNpm(
  packageName: string,
  projectFolder: string,
  timeoutMs = 5000
): Promise<{ exists: boolean; error?: string }> {
  // npm runs in the project folder, so this check needs the yes for the project.
  if (!mayRunProjectCommands(projectFolder)) {
    return { exists: true, error: "not checked on npm, because this project has no yes for its commands" };
  }
  return new Promise((resolve) => {
    let npm: ProgramInvocation;
    try {
      npm = buildProgramInvocation("npm", ["view", packageName, "name"]);
    } catch (err) {
      resolve({ exists: true, error: `npm spawn error: ${(err as Error).message}` });
      return;
    }
    const { command, args, ...options } = npm;
    const child = spawn(command, args, {
      ...options,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: timeoutMs,
      shell: false,
    });

    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (data: Buffer) => {
      stdout += data.toString();
    });
    child.stderr.on("data", (data: Buffer) => {
      stderr += data.toString();
    });

    const timer = setTimeout(() => {
      child.kill("SIGTERM");
      resolve({ exists: false, error: `Timeout after ${timeoutMs}ms` });
    }, timeoutMs);

    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0 && stdout.trim()) {
        resolve({ exists: true });
      } else if (stderr.includes("404") || stderr.includes("not found")) {
        resolve({ exists: false, error: `Package not found: ${packageName}` });
      } else if (code !== 0) {
        // Network error or other issue — warn, don't fail
        resolve({ exists: true, error: `npm view failed (code ${code}): ${stderr.slice(0, 100)}` });
      } else {
        resolve({ exists: true });
      }
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      resolve({ exists: true, error: `npm spawn error: ${err.message}` });
    });
  });
}

/**
 * Check all package references in tasks for existence on npm.
 * Runs checks in parallel with a 5s timeout per package.
 * Network failures warn but don't fail (R012 conservative design).
 */
export async function checkPackageExistence(
  tasks: TaskRow[],
  projectFolder: string
): Promise<PreExecutionCheckJSON[]> {
  const results: PreExecutionCheckJSON[] = [];
  const packagesToCheck = new Set<string>();

  // Collect all package references from task descriptions
  for (const task of tasks) {
    const packages = extractPackageReferences(task.description);
    for (const pkg of packages) {
      packagesToCheck.add(pkg);
    }
  }

  if (packagesToCheck.size === 0) {
    return results;
  }

  // Check packages in parallel
  const checkPromises = Array.from(packagesToCheck).map(async (pkg) => {
    const result = await checkPackageOnNpm(pkg, projectFolder);
    return { pkg, result };
  });

  const checkResults = await Promise.all(checkPromises);

  for (const { pkg, result } of checkResults) {
    if (!result.exists && !result.error?.includes("Timeout") && !result.error?.includes("spawn error")) {
      // Package genuinely doesn't exist — blocking failure
      results.push({
        category: "package",
        target: pkg,
        passed: false,
        message: result.error || `Package '${pkg}' not found on npm`,
        blocking: true,
      });
    } else if (result.error) {
      // Network issue or timeout — warn but don't block
      results.push({
        category: "package",
        target: pkg,
        passed: true,
        message: `Warning: ${result.error}`,
        blocking: false,
      });
    }
    // Silent success for existing packages — no need to report
  }

  return results;
}

// ─── File Path Consistency Check ─────────────────────────────────────────────

/**
 * Normalize a file path for consistent comparison.
 * - Strips leading ./
 * - Normalizes path separators to forward slashes
 * - Resolves redundant segments (e.g., foo/../bar → bar)
 * 
 * This ensures that "./src/a.ts", "src/a.ts", and "src//a.ts" all compare equal.
 */
export function normalizeFilePath(filePath: string): string {
  if (!filePath) return filePath;

  let normalized = extractPathFromAnnotation(filePath);

  // Normalize path separators to forward slashes
  normalized = normalized.replace(/\\/g, "/");

  // Expand a leading ~ or ~/ so downstream resolve()/set lookups hit the real
  // home directory instead of treating the tilde as a literal path segment.
  if (normalized === "~") {
    normalized = homedir();
  } else if (normalized.startsWith("~/")) {
    normalized = resolve(homedir(), normalized.slice(2));
  }
  // homedir()/resolve() can emit platform separators (e.g. "\" on Windows).
  normalized = normalized.replace(/\\/g, "/");

  // Remove leading ./
  while (normalized.startsWith("./")) {
    normalized = normalized.slice(2);
  }

  // Remove duplicate slashes
  normalized = normalized.replace(/\/+/g, "/");

  // Remove trailing slash unless it's the root
  if (normalized.length > 1 && normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1);
  }

  return normalized;
}

/**
 * Planning units sometimes pass a directory reference as task.inputs
 * (e.g. `artifacts/M009-S03/`). The trailing slash is meaningful — the task
 * reads whatever lands inside — but normalizeFilePath strips it, so call this
 * helper against the raw input before normalization.
 */
function isDirectoryReference(raw: string): boolean {
  const candidate = extractPathFromAnnotation(raw.trim());
  if (!candidate) return false;
  if (containsGlobPattern(candidate)) return false;
  return candidate.endsWith("/");
}

/**
 * True when any of `knownOutputs` lives under `normalizedDir` (i.e. the task
 * directory input is the parent of something a prior/same task produces).
 */
function anyOutputUnderDirectory(
  normalizedDir: string,
  knownOutputs: Iterable<string>,
): boolean {
  const prefix = normalizedDir + "/";
  for (const output of knownOutputs) {
    if (output === normalizedDir) return true;
    if (output.startsWith(prefix)) return true;
  }
  return false;
}

const URL_SCHEME_PATTERN = /^(https?|ftp|file|ssh|git):\/\//i;
const SCP_PATTERN = /^[\w.-]+@[\w.-]+:[^/]/;

function looksLikePathOrUrl(token: string): boolean {
  if (URL_SCHEME_PATTERN.test(token)) return true;
  if (SCP_PATTERN.test(token)) return true;
  if (/^[./~]/.test(token)) return true;
  if (/[\\/]/.test(token)) return true;
  if (/\.[A-Za-z0-9]{1,8}$/.test(token)) return true;
  return false;
}

function extractPathFromAnnotation(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return trimmed;

  const backtickMatch = trimmed.match(/^(`+)([^`]+)\1(?:(?:\s+[—–-]\s+.+)|(?:\s+\([^()]+\)))?$/);
  if (backtickMatch) {
    const inner = backtickMatch[2].trim();
    const innerParenMatch = inner.match(/^(.+?)\s+\([^()]+\)$/);
    if (innerParenMatch) return innerParenMatch[1].trim();
    const innerAnnotatedMatch = inner.match(/^(.+?)\s+[—–-]\s+.+$/);
    if (innerAnnotatedMatch) return innerAnnotatedMatch[1].trim();
    return inner;
  }

  // Strip leading/trailing double or single quotes wrapping the whole value.
  // Plan documents sometimes emit `"src/foo.ts"` or `'src/bar.ts'` as input
  // annotations. Stripping the wrapper allows the inner path to be checked
  // correctly instead of producing a false-positive "file not found" error
  // for a literal string with quote characters in it (#3747).
  const quoteMatch = trimmed.match(/^(["'])([^"']+)\1$/);
  if (quoteMatch) {
    return quoteMatch[2].trim();
  }

  const annotatedMatch = trimmed.match(/^(.+?)(?:\s+[—–-]\s+.+|\s+\([^()]+\))$/);
  if (annotatedMatch) {
    const prefix = annotatedMatch[1].trim();
    const prefixBacktickMatch = prefix.match(/`([^`]+)`/);
    if (prefixBacktickMatch && looksLikePathOrUrl(prefixBacktickMatch[1].trim())) {
      return prefixBacktickMatch[1].trim();
    }
    return prefix.replace(/`/g, "").trim();
  }

  // Fallback: scan all backticked tokens and return the first one that looks
  // like a path or URL. Handles prose-annotated bullets such as:
  //   `path/` directory listing (...)
  //   Prefix prose `https://...` suffix prose
  //   Citing `.gsd/REQUIREMENTS.md` mid-sentence
  // Skips non-path backticked tokens like `note` or `npm test`.
  const backtickTokens = trimmed.matchAll(/`([^`]+)`/g);
  for (const match of backtickTokens) {
    const token = match[1].trim();
    if (looksLikePathOrUrl(token)) {
      return token;
    }
  }

  // Fall back to the original behavior for already-plain paths.
  return trimmed.replace(/`/g, "");
}

/**
 * Planning units sometimes use task.inputs for prose like "Current enum shape"
 * instead of concrete file paths. Those entries should not fail path checks.
 * Keep validation for anything that still looks like a real file reference:
 * explicit backticks, globs, separators, dot-paths, or single-token basenames
 * like Dockerfile.
 */
const NON_PATH_SENTINEL_RE = /^(none|null|n\/a|na|undefined|—|-)$/i;

/** Skip prose, sentinels, and non-path annotations in planning IO fields. */
export function shouldValidatePlanningPathReference(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || NON_PATH_SENTINEL_RE.test(trimmed)) return false;
  return shouldValidateInputAsPath(raw);
}

export function extractPlanningPathReference(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || NON_PATH_SENTINEL_RE.test(trimmed)) return null;
  if (!shouldValidateInputAsPath(trimmed)) return null;
  return extractPathFromAnnotation(trimmed);
}

function shouldValidateInputAsPath(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (NON_PATH_SENTINEL_RE.test(trimmed)) return false;

  if (isRuntimeOnlyInput(trimmed)) return false;

  const candidate = extractPathFromAnnotation(trimmed);
  if (!candidate) return false;

  // URLs and remote repo refs are not filesystem paths.
  if (URL_SCHEME_PATTERN.test(candidate)) return false;
  if (SCP_PATTERN.test(candidate)) return false;

  const explicitlyWrappedPath = /^`+[^`]+`+/.test(trimmed) || /^(["'])([^"']+)\1$/.test(trimmed);
  if (explicitlyWrappedPath && looksLikePathOrUrl(candidate)) {
    return true;
  }

  if (!/\s/.test(candidate)) {
    return true;
  }

  return (
    candidate.startsWith("/") ||
    candidate.startsWith("./") ||
    candidate.startsWith("../") ||
    candidate.startsWith("~/") ||
    /[*?[\]{}]/.test(candidate)
  );
}

function isRuntimeOnlyInput(raw: string): boolean {
  return /\(\s*runtime\s*\)/i.test(raw);
}

function containsGlobPattern(candidate: string): boolean {
  return ["*", "?", "[", "]", "{", "}"].some((char) => candidate.includes(char));
}

function toComparisonPath(filePath: string, basePath: string): string {
  const normalized = normalizeFilePath(filePath);
  if (!isAbsolute(normalized)) return normalized;
  const normalizedBasePath = normalizeFilePath(basePath);
  const rel = normalizeFilePath(relative(normalizedBasePath, normalized));
  return rel && !rel.startsWith("..") && rel !== "." ? rel : normalized;
}

/**
 * A task that already ran to completion. Task rows carry the legacy status
 * vocabulary ("complete"), so the comparison goes through the shared map.
 */
function isCompletedTask(task: TaskRow): boolean {
  return normalizeLegacyLifecycleStatus(task.status) === "completed";
}

/**
 * Build a set of files that will be created by tasks up to (but not including) taskIndex.
 * Also includes outputs of completed tasks at any position — a completed task has already
 * run and its outputs are available regardless of sequence position or disk state (#4071).
 * All paths are normalized for consistent comparison.
 */
function getExpectedOutputsUpTo(tasks: TaskRow[], taskIndex: number): Set<string> {
  const outputs = new Set<string>();
  for (let i = 0; i < tasks.length; i++) {
    const task = tasks[i];
    // Include prior tasks (i < taskIndex) OR completed tasks at any position
    if (i < taskIndex || isCompletedTask(task)) {
      for (const file of task.expected_output) {
        outputs.add(normalizeFilePath(file));
      }
    }
  }
  return outputs;
}

/**
 * Check that all files referenced in task.inputs either:
 *   1. Exist on disk, OR
 *   2. Are in a prior task's expected_output, OR
 *   3. Are in the current task's own expected_output — the task produces them,
 *      so they don't need to pre-exist (#4459, mirroring the exemption #3626
 *      introduced for task.files).
 *
 * task.files ("files likely touched") is excluded entirely from this check —
 * it intentionally includes files the task will create (#3626).
 *
 * All paths are normalized before comparison to ensure ./src/a.ts matches src/a.ts.
 */
export function checkFilePathConsistency(
  tasks: TaskRow[],
  basePath: string,
  context?: PreExecutionCheckContext,
): PreExecutionCheckJSON[] {
  const results: PreExecutionCheckJSON[] = [];

  // Build a set of all files created by any task at any position (normalized).
  // Used to suppress consistency errors for files that will be caught with a
  // more precise message by checkTaskOrdering (sequence violation).
  const allTaskOutputs = new Set<string>();
  for (const t of tasks) {
    for (const f of t.expected_output) {
      allTaskOutputs.add(toComparisonPath(f, basePath));
    }
  }

  for (let i = 0; i < tasks.length; i++) {
    const task = tasks[i];
    const priorOutputs = new Set<string>(
      Array.from(getExpectedOutputsUpTo(tasks, i), (filePath) => toComparisonPath(filePath, basePath)),
    );
    const ownOutputs = new Set<string>(task.expected_output.map((filePath) => toComparisonPath(filePath, basePath)));
    const filesToCheck = [...task.inputs];

    for (const file of filesToCheck) {
      // Skip empty strings
      if (!file.trim()) continue;
      if (!shouldValidateInputAsPath(file)) continue;
      // Planning-artifact references are owned by checkPlanningArtifactReferences,
      // which reports a precise removal message instead of "doesn't exist".
      if (isPlanningArtifactReference(file, basePath, context)) continue;

      // Normalize path for consistent comparison
      const normalizedFile = toComparisonPath(file, basePath);
      if (containsGlobPattern(normalizedFile)) continue;

      // Check if file exists on disk
      const existsOnDisk = inputExistsOnDisk(normalizedFile, basePath, context);

      // Check if file is in prior expected outputs (priorOutputs already normalized)
      const inPriorOutputs = priorOutputs.has(normalizedFile);
      const inOwnOutputs = ownOutputs.has(normalizedFile);

      // Directory inputs are satisfied when something produces a file beneath
      // them — either a prior task or the current task itself.
      let directorySatisfied = false;
      if (!existsOnDisk && !inPriorOutputs && !inOwnOutputs && isDirectoryReference(file)) {
        directorySatisfied =
          anyOutputUnderDirectory(normalizedFile, priorOutputs) ||
          anyOutputUnderDirectory(normalizedFile, ownOutputs);
      }

      if (!existsOnDisk && !inPriorOutputs && !inOwnOutputs && !directorySatisfied) {
        // If a later task claims to create this file, the ordering check will
        // fire a more precise "sequence violation" error for the same file.
        // Suppress the consistency error here to avoid duplicate noise.
        if (allTaskOutputs.has(normalizedFile) && !ownOutputs.has(normalizedFile)) {
          continue;
        }
        results.push({
          category: "file",
          target: file,
          passed: false,
          message: `Task ${task.id} references '${file}' which doesn't exist and isn't created by prior or same-task outputs`,
          blocking: true,
        });
      }
    }
  }

  return results;
}

// ─── Planning Artifact Reference Check ───────────────────────────────────────

function isFrameworkMetadataPath(normalizedFile: string): boolean {
  return normalizedFile.split("/").some((segment) => FRAMEWORK_METADATA_DIRS.includes(segment.toLowerCase()));
}

/**
 * True when a task IO entry references a GSD planning artifact.
 *
 * Task inputs are source files only — planning artifacts are projections of DB
 * state that the framework preloads as composed context (see CONTEXT.md "Task
 * Input"). Two triggers, deliberately different in strictness:
 *
 * - Any path entering framework-owned metadata (.gsd/, .planning/, .audits/)
 *   is always a violation, even when the file exists.
 * - A bare artifact-style basename (M001-CONTEXT.md, S01-PLAN.md, …) is a
 *   violation only when it does NOT resolve to a real file. When such a file
 *   genuinely exists in the source tree (e.g. a fixture), it is a source file
 *   and stays legal; a path with directory components is likewise left to the
 *   ordinary existence checks.
 */
function isPlanningArtifactReference(
  rawEntry: string,
  basePath: string,
  context?: PreExecutionCheckContext,
): boolean {
  if (!shouldValidateInputAsPath(rawEntry)) return false;
  const normalized = toComparisonPath(rawEntry, basePath);
  if (isFrameworkMetadataPath(normalized)) return true;
  return (
    !normalized.includes("/") &&
    PLANNING_ARTIFACT_NAME_RE.test(normalized) &&
    !inputExistsOnDisk(normalized, basePath, context)
  );
}

/** Task IO fields that are auto-repaired rather than blocked. */
export type RepairablePlanningIOField = "inputs" | "files";

/**
 * Drop GSD planning-artifact references from a task's `inputs` and `files`
 * and return the removed entries. The arrays are replaced, never mutated, so
 * tool params can be passed in without leaking into the raw request.
 *
 * Shared by the plan-persist tools (gsd_plan_slice / gsd_plan_task) and
 * checkPlanningArtifactReferences so the stored rows and the dispatch-gate
 * check agree: a preloaded projection listed as input is merely redundant and
 * must not cost a re-plan round.
 */
export function stripPlanningArtifactReferences(
  task: { inputs: string[]; files: string[] },
  basePath: string,
  context?: PreExecutionCheckContext,
): Array<{ label: RepairablePlanningIOField; path: string }> {
  const removed: Array<{ label: RepairablePlanningIOField; path: string }> = [];
  for (const label of ["inputs", "files"] as const) {
    const kept = task[label].filter((entry) => {
      const artifact = isPlanningArtifactReference(entry, basePath, context);
      if (artifact) removed.push({ label, path: entry });
      return !artifact;
    });
    if (kept.length !== task[label].length) task[label] = kept;
  }
  return removed;
}

/**
 * Repair or block GSD planning artifacts in task IO fields.
 *
 * For inputs/files the reference only duplicates context the executor already
 * has preloaded, so it is stripped from the task and reported as a
 * non-blocking finding. For expectedOutput it promises a write the runtime
 * write-gate would reject mid-execution, so it stays blocking with a message
 * that steers the planning retry toward *removing* the reference, not creating
 * the file. checkFilePathConsistency and checkTaskOrdering skip entries this
 * check owns.
 */
export function checkPlanningArtifactReferences(
  tasks: TaskRow[],
  basePath: string,
  context?: PreExecutionCheckContext,
): PreExecutionCheckJSON[] {
  const results: PreExecutionCheckJSON[] = [];

  for (const task of tasks) {
    for (const { label, path } of stripPlanningArtifactReferences(task, basePath, context)) {
      results.push({
        category: "file",
        target: path,
        passed: false,
        message: `Task ${task.id}: removed '${path}' from ${label}: GSD planning artifacts are preloaded context`,
        blocking: false,
      });
    }
    for (const file of task.expected_output) {
      if (!isPlanningArtifactReference(file, basePath, context)) continue;
      results.push({
        category: "file",
        target: file,
        passed: false,
        message: `Task ${task.id} lists '${file}' in expectedOutput — GSD planning artifacts are written by workflow tools (e.g. gsd_summary_save), never by tasks; remove it`,
        blocking: true,
      });
    }
  }

  return results;
}

// ─── Task Ordering Check ─────────────────────────────────────────────────────

/**
 * Detect impossible task ordering: task N reads a file that task N+M creates.
 * This is a fatal error — the plan has an impossible dependency.
 * 
 * All paths are normalized before comparison to ensure ./src/a.ts matches src/a.ts.
 */
export function checkTaskOrdering(
  tasks: TaskRow[],
  basePath: string,
  context?: PreExecutionCheckContext,
): PreExecutionCheckJSON[] {
  const results: PreExecutionCheckJSON[] = [];

  // Build map: normalized file → task index that creates it
  const fileCreators = new Map<string, { taskId: string; index: number; originalPath: string; completed: boolean }>();
  for (let i = 0; i < tasks.length; i++) {
    const task = tasks[i];
    for (const file of task.expected_output) {
      const normalizedFile = toComparisonPath(file, basePath);
      const existing = fileCreators.get(normalizedFile);
      if (!existing || (!existing.completed && isCompletedTask(task))) {
        fileCreators.set(normalizedFile, {
          taskId: task.id,
          index: i,
          originalPath: file,
          completed: isCompletedTask(task),
        });
      }
    }
  }

  // Check each task's inputs against file creators.
  // Only check task.inputs — task.files ("files likely touched") intentionally
  // includes files the task will create, so they don't indicate read-before-create (#3677).
  for (let i = 0; i < tasks.length; i++) {
    const task = tasks[i];
    const filesToCheck = [...task.inputs];

    for (const file of filesToCheck) {
      if (isRuntimeOnlyInput(file)) continue;
      if (!shouldValidateInputAsPath(file)) continue;
      // Owned by checkPlanningArtifactReferences — avoid a duplicate sequence
      // finding on top of the removal message.
      if (isPlanningArtifactReference(file, basePath, context)) continue;

      const normalizedFile = toComparisonPath(file, basePath);
      if (containsGlobPattern(normalizedFile)) continue;
      // A directory reference like `artifacts/M009-S03/` is never a concrete
      // read-before-create dependency: the fileCreators map is keyed by leaf
      // files, and a same-task output under the directory satisfies it.
      if (isDirectoryReference(file)) continue;
      const creator = fileCreators.get(normalizedFile);
      const existsOnDisk = inputExistsOnDisk(normalizedFile, basePath, context);
      // Skip if the creating task has already completed — its output is available
      // regardless of disk state (e.g. file was a temp artifact cleaned up after
      // the task ran, or a replan introduced a new earlier-sequence task that
      // reads this pre-execution output). (#4071)
      if (creator && creator.index > i && !existsOnDisk && !creator.completed) {
        // Task reads file that is created later — impossible ordering
        results.push({
          category: "file",
          target: file,
          passed: false,
          message: `Task ${task.id} reads '${file}' but it's created by task ${creator.taskId} (sequence violation)`,
          blocking: true,
        });
      }
    }
  }

  return results;
}

// ─── Verify Path Operand Check ───────────────────────────────────────────────

const PATH_CREATING_PROGRAMS = new Set(["mkdir", "touch", "tee", "cp", "mv", "ln", "rm", "install", "rsync"]);
const SEARCH_PROGRAMS = new Set(["grep", "egrep", "fgrep", "rg"]);
const PROGRAM_PREFIX_WORDS = new Set(["!", "time", "env", "exec"]);
const ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const PATH_OPERAND_RE = /^(?:\.\/)?[\w.@+-]+(?:\/[\w.@+-]+)*\/?$/;
const SELECTOR_SUFFIX_RE = /(?:::.*|:\d[\d:-]*)$/;
const REDIRECTION_RE = /^(?:(?:\d+)?(?:<<<|>>?|<<|<)|&>>?)(.*)$/;
const GENERATED_OUTPUT_OPTIONS: Record<string, Set<string>> = {
  node: new Set(["--test-reporter-destination"]),
  pytest: new Set(["--junitxml"]),
};

interface VerifyToken {
  text: string;
  quoted: boolean;
}

interface VerifyPathOperand {
  path: string;
  workingDirectory: string | null;
  createdPaths: Set<string>;
  directoryCopies: Array<{ source: string; destination: string }>;
}

interface VerifySegment {
  tokens: VerifyToken[];
  separatorBefore: string | null;
}

/**
 * A conservative shell tokenizer, not a shell parser. Quoted/escaped words
 * remain opaque; unquoted shell separators and newlines start new segments.
 */
function tokenizeVerifySegments(command: string): VerifySegment[] {
  const segments: VerifySegment[] = [{ tokens: [], separatorBefore: null }];
  let text = "";
  let quoted = false;
  let inToken = false;
  let quote: string | null = null;
  const flush = () => {
    if (inToken) segments[segments.length - 1].tokens.push({ text, quoted });
    text = "";
    quoted = false;
    inToken = false;
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i];
    if (ch === "\\" && quote !== "'" && i + 1 < command.length) {
      text += command[++i];
      quoted = true;
      inToken = true;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else text += ch;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      quoted = true;
      inToken = true;
      continue;
    }
    if (ch === "\n") {
      flush();
      segments.push({ tokens: [], separatorBefore: "\n" });
      continue;
    }
    if (/\s/.test(ch)) {
      flush();
      continue;
    }
    // The ampersand in descriptor redirections is not a command separator.
    if (ch === "&" && (text.endsWith(">") || text.endsWith("<") || (!inToken && command[i + 1] === ">"))) {
      text += ch;
      inToken = true;
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "&") {
      flush();
      const operator = command[i + 1] === ch ? `${ch}${command[++i]}` : ch;
      segments.push({ tokens: [], separatorBefore: operator });
      continue;
    }
    text += ch;
    inToken = true;
  }
  flush();
  return segments;
}

function resolveVerifyPath(path: string, workingDirectory: string | null, basePath: string): string {
  if (isAbsolute(path)) return toComparisonPath(path, basePath);
  if (workingDirectory === null) return normalizeFilePath(path);
  return toComparisonPath(resolve(workingDirectory, path), basePath);
}

/**
 * Extract only confident path operands, ignoring programs, prefixes, flags,
 * redirections, globs and commands whose operands may be created or removed.
 */
function analyzeVerifyPathOperands(verify: string, basePath: string): VerifyPathOperand[] {
  const operands: VerifyPathOperand[] = [];
  const createdPaths = new Set<string>();
  const directoryCopies: Array<{ source: string; destination: string }> = [];
  const createdDirectories = new Set<string>();
  const initialWorkingDirectory = resolve(basePath);
  let shellWorkingDirectory: string | null = initialWorkingDirectory;
  let workingDirectory: string | null = initialWorkingDirectory;

  const segments = tokenizeVerifySegments(verify);
  for (let segmentIndex = 0; segmentIndex < segments.length; segmentIndex++) {
    const segmentInfo = segments[segmentIndex];
    const segment = segmentInfo.tokens;
    if (segmentInfo.separatorBefore === "\n") {
      shellWorkingDirectory = initialWorkingDirectory;
      workingDirectory = initialWorkingDirectory;
    } else if (segmentInfo.separatorBefore === "|" || segmentInfo.separatorBefore === "|&") {
      workingDirectory = shellWorkingDirectory;
    } else {
      workingDirectory = shellWorkingDirectory;
    }
    const inPipeline =
      segmentInfo.separatorBefore === "|" ||
      segmentInfo.separatorBefore === "|&" ||
      segments[segmentIndex + 1]?.separatorBefore === "|" ||
      segments[segmentIndex + 1]?.separatorBefore === "|&";
    let index = 0;
    while (
      index < segment.length &&
      (ENV_ASSIGNMENT_RE.test(segment[index].text) ||
        (!segment[index].quoted && PROGRAM_PREFIX_WORDS.has(segment[index].text)))
    ) index++;
    const program = segment[index];
    if (!program) continue;
    const programName = program.text.split("/").pop() ?? program.text;
    if (programName === "cd") {
      const target = segment[index + 1];
      if (!target || target.text.startsWith("-") || /[$`*?]/.test(target.text) || target.text.startsWith("~")) {
        workingDirectory = null;
        if (!inPipeline) shellWorkingDirectory = null;
        continue;
      }
      operands.push({
        path: target.text,
        workingDirectory,
        createdPaths: new Set(createdPaths),
        directoryCopies: [...directoryCopies],
      });
      if (workingDirectory === null) {
        if (!inPipeline) shellWorkingDirectory = null;
        continue;
      }
      const resolvedTarget = resolve(workingDirectory, target.text);
      workingDirectory = isDirectoryAt(basePath, relative(basePath, resolvedTarget)) ? resolvedTarget : null;
      if (!inPipeline) shellWorkingDirectory = workingDirectory;
      continue;
    }
    // Search patterns can be indistinguishable from paths without interpreting
    // each program's options. Absence assertions must allow missing paths.
    if (SEARCH_PROGRAMS.has(programName)) continue;
    if ((programName === "test" || programName === "[") && segment.some((token) => token.text === "!")) continue;
    const createsPaths = PATH_CREATING_PROGRAMS.has(programName);
    const commandPaths: string[] = [];
    const isGoPackageCommand =
      programName === "go" && ["test", "list", "vet"].includes(segment[index + 1]?.text ?? "");
    const findPaths = programName === "find";
    let findExpressionStart = segment.length;
    if (findPaths) {
      for (let i = index + 1; i < segment.length; i++) {
        const token = segment[i];
        if (!token.quoted && ["-P", "-L", "-H"].includes(token.text)) continue;
        if (!token.quoted && ["-D", "-O"].includes(token.text)) {
          i++;
          continue;
        }
        if (!token.quoted && token.text === "--") continue;
        if (!token.quoted && (token.text.startsWith("-") || token.text === "!" || token.text === "(")) {
          findExpressionStart = i;
          break;
        }
      }
    }

    for (let i = index + 1; i < segment.length; i++) {
      const token = segment[i];
      const redirection = token.text.match(REDIRECTION_RE);
      if (redirection && !token.quoted) {
        const operator = token.text.slice(0, token.text.length - redirection[1].length);
        const destination = redirection[1] || segment[i + 1]?.text || "";
        if (operator.includes(">") && destination && !/^&\d+$/.test(destination)) {
          const candidate = destination.replace(SELECTOR_SUFFIX_RE, "");
          if (PATH_OPERAND_RE.test(candidate) && workingDirectory !== null) {
            const normalized = resolveVerifyPath(candidate, workingDirectory, basePath);
            createdPaths.add(normalized);
          }
        }
        if (!redirection[1]) i++;
        continue;
      }
      if (token.quoted && !createsPaths && !findPaths) continue;
      if (findPaths && i >= findExpressionStart) continue;
      if (GENERATED_OUTPUT_OPTIONS[programName]?.has(token.text)) {
        i++;
        continue;
      }
      if (token.text.startsWith("-") || token.text.includes("=")) continue;
      const candidate = token.text.replace(SELECTOR_SUFFIX_RE, "");
      const isGoPattern = isGoPackageCommand && candidate.split("/").includes("...");
      const isPathCandidate =
        (candidate.includes("/") || findPaths) && PATH_OPERAND_RE.test(candidate) && !containsGlobPattern(candidate);
      if (isPathCandidate && !isGoPattern) {
        commandPaths.push(candidate);
        const normalized = resolveVerifyPath(candidate, workingDirectory, basePath);
        if (createsPaths) {
          if (workingDirectory !== null && programName !== "rm" && programName !== "cp") {
            createdPaths.add(normalized);
          }
        } else if (!anyOutputUnderDirectory(normalized, createdPaths)) {
          operands.push({
            path: candidate,
            workingDirectory,
            createdPaths: new Set(createdPaths),
            directoryCopies: [...directoryCopies],
          });
        }
      }
    }
    if (programName === "mkdir" && workingDirectory !== null) {
      for (const path of commandPaths) {
        const normalized = resolveVerifyPath(path, workingDirectory, basePath);
        createdDirectories.add(normalized);
        createdPaths.add(normalized);
      }
    }
    if (
      programName === "cp" &&
      workingDirectory !== null &&
      segment.slice(index + 1).some((token) =>
        token.text === "--recursive" || /^-(?=[^-])(?=.*[rR])/.test(token.text),
      )
    ) {
      const destination = commandPaths.at(-1);
      const source = commandPaths.at(-2);
      if (destination) {
        const normalizedSource = resolveVerifyPath(source ?? "", workingDirectory, basePath);
        const rawDestination = resolveVerifyPath(destination, workingDirectory, basePath);
        const destinationIsDirectory =
          createdDirectories.has(rawDestination) ||
          isDirectoryAt(basePath, relative(basePath, rawDestination));
        const normalizedDestination =
          destinationIsDirectory && source
            ? resolveVerifyPath(`${destination}/${basename(source)}`, workingDirectory, basePath)
            : rawDestination;
        createdPaths.add(normalizedDestination);
        if (source && commandPaths.length === 2) {
          directoryCopies.push({
            source: normalizedSource,
            destination: normalizedDestination,
          });
        }
      }
    }
    if (!inPipeline) shellWorkingDirectory = workingDirectory;
  }
  return operands;
}

export function extractVerifyPathOperands(verify: string): string[] {
  return analyzeVerifyPathOperands(verify, ".").map(({ path }) => path);
}

function isDirectoryAt(root: string, path: string): boolean {
  try {
    return statSync(resolve(root, path)).isDirectory();
  } catch {
    return false;
  }
}

/** Git refs, MIME types and patterns are not paths unless anchored in the checkout. */
function isAnchoredInCheckout(path: string, roots: string[]): boolean {
  const first = path.split("/")[0];
  return !!first && first !== "." && first !== ".." && roots.some((root) => isDirectoryAt(root, first));
}

function nearestExistingAncestor(path: string, roots: string[]): string {
  const parts = path.split("/");
  for (let n = parts.length - 1; n > 0; n--) {
    const candidate = parts.slice(0, n).join("/");
    if (roots.some((root) => isDirectoryAt(root, candidate))) return `${candidate}/`;
  }
  return "./";
}

/**
 * The host runs Verify verbatim after execution. Reject missing anchored paths
 * here, where the plan can still be repaired, rather than retrying unchanged
 * commands that no implementation fix can satisfy.
 */
export function checkVerifyPathOperands(
  tasks: TaskRow[],
  basePath: string,
  context?: PreExecutionCheckContext,
): PreExecutionCheckJSON[] {
  const results: PreExecutionCheckJSON[] = [];
  const roots = [basePath, context?.canonicalProjectRoot, ...(context?.additionalRoots ?? [])].filter(
    (root): root is string => typeof root === "string",
  );
  const produced = new Set<string>();
  for (const task of tasks) {
    // Planners list new test files in files as well as expected_output.
    for (const path of [...(task.files ?? []), ...task.expected_output]) {
      produced.add(toComparisonPath(path, basePath));
    }
    if (isClosedStatus(task.status)) continue;
    const reported = new Set<string>();
    const operands = analyzeVerifyPathOperands(task.verify ?? "", basePath);
    for (const { path: operand, workingDirectory, createdPaths, directoryCopies } of operands) {
      if (workingDirectory === null && !isAbsolute(operand)) continue;
      const normalized = resolveVerifyPath(operand, workingDirectory, basePath);
      const anchorPath = isAbsolute(operand) ? normalized : operand;
      const anchorRoots = workingDirectory ? [workingDirectory, ...roots] : roots;
      if (reported.has(normalized) || !isAnchoredInCheckout(anchorPath, anchorRoots)) continue;
      if (inputExistsOnDisk(normalized, basePath, context)) continue;
      if (anyOutputUnderDirectory(normalized, produced)) continue;
      if (
        anyOutputUnderDirectory(normalized, createdPaths) ||
        directoryCopies.some(({ source, destination }) => {
          if (!normalized.startsWith(`${destination}/`)) return false;
          const sourceRoot = isAbsolute(source) ? source : resolve(basePath, source);
          return inputExistsOnDisk(resolve(sourceRoot, relative(destination, normalized)), basePath, context);
        })
      ) continue;
      reported.add(normalized);
      results.push({
        category: "file",
        target: `${task.id} Verify`,
        passed: false,
        message:
          `Task ${task.id} Verify names '${operand}', which doesn't exist and isn't created by this or a prior task ` +
          `(nearest existing directory: ${nearestExistingAncestor(normalized, roots)}). ` +
          `The verification gate runs this command verbatim, so it would fail on every attempt; ` +
          `point it at the real path or list the file in this task's expected_output.`,
        blocking: true,
      });
    }
  }
  return results;
}

// ─── Shared Path-Check Composition ───────────────────────────────────────────

/**
 * The synchronous path-shaped checks, in order. One list shared by the
 * plan-persist gate (gsd_plan_slice) and the dispatch gate
 * (runPreExecutionChecks) so the two cannot drift — the checks coordinate
 * ownership of planning-artifact entries via isPlanningArtifactReference
 * skips, which only works when they run as a set.
 */
export function runTaskPathChecks(
  tasks: TaskRow[],
  basePath: string,
  context?: PreExecutionCheckContext,
): PreExecutionCheckJSON[] {
  return [
    ...checkPlanningArtifactReferences(tasks, basePath, context),
    ...checkFilePathConsistency(tasks, basePath, context),
    ...checkTaskOrdering(tasks, basePath, context),
    ...checkVerifyPathOperands(tasks, basePath, context),
  ];
}

// ─── Interface Contract Check ────────────────────────────────────────────────

interface FunctionSignature {
  name: string;
  params: string;
  returnType: string;
  taskId: string;
  raw: string;
}

/**
 * Extract function signatures from code blocks in task description.
 * Uses heuristic regex — not an AST parser.
 */
function extractFunctionSignatures(description: string, taskId: string): FunctionSignature[] {
  const signatures: FunctionSignature[] = [];

  // Match code blocks (```...```)
  const codeBlockPattern = /```(?:typescript|ts|javascript|js)?\n([\s\S]*?)```/g;
  let blockMatch: RegExpExecArray | null;

  while ((blockMatch = codeBlockPattern.exec(description)) !== null) {
    const codeBlock = blockMatch[1];

    // Match function declarations and exports
    // Patterns:
    //   function name(params): ReturnType
    //   export function name(params): ReturnType
    //   export async function name(params): Promise<ReturnType>
    //   const name = (params): ReturnType =>
    //   export const name = (params): ReturnType =>
    const funcPattern = /(?:export\s+)?(?:async\s+)?(?:function\s+|const\s+)(\w+)(?:\s*=\s*)?\s*\(([^)]*)\)(?:\s*:\s*([^{=>\n]+))?/g;
    let funcMatch: RegExpExecArray | null;

    while ((funcMatch = funcPattern.exec(codeBlock)) !== null) {
      const [raw, name, params, returnType] = funcMatch;
      signatures.push({
        name,
        params: normalizeParams(params),
        returnType: normalizeType(returnType || "void"),
        taskId,
        raw: raw.trim(),
      });
    }

    // Match interface method signatures
    // Pattern: methodName(params): ReturnType;
    const methodPattern = /^\s*(\w+)\s*\(([^)]*)\)\s*:\s*([^;]+);/gm;
    let methodMatch: RegExpExecArray | null;

    while ((methodMatch = methodPattern.exec(codeBlock)) !== null) {
      const [raw, name, params, returnType] = methodMatch;
      signatures.push({
        name,
        params: normalizeParams(params),
        returnType: normalizeType(returnType),
        taskId,
        raw: raw.trim(),
      });
    }
  }

  return signatures;
}

/**
 * Normalize parameter list for comparison.
 * Removes whitespace, comments, and default values.
 */
function normalizeParams(params: string): string {
  return params
    .replace(/\/\*[\s\S]*?\*\//g, "") // Remove block comments
    .replace(/\/\/[^\n]*/g, "")       // Remove line comments
    .replace(/\s*=\s*[^,)]+/g, "")    // Remove default values
    .replace(/\s+/g, " ")             // Normalize whitespace
    .trim();
}

/**
 * Normalize type for comparison.
 */
function normalizeType(type: string): string {
  return type
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Check for contradictory function signatures across tasks.
 * Same function name with different signatures is a warning (not blocking).
 */
export function checkInterfaceContracts(
  tasks: TaskRow[],
  _basePath: string
): PreExecutionCheckJSON[] {
  const results: PreExecutionCheckJSON[] = [];

  // Collect all signatures
  const allSignatures: FunctionSignature[] = [];
  for (const task of tasks) {
    const sigs = extractFunctionSignatures(task.description, task.id);
    allSignatures.push(...sigs);
  }

  // Group by function name
  const byName = new Map<string, FunctionSignature[]>();
  for (const sig of allSignatures) {
    const existing = byName.get(sig.name) || [];
    existing.push(sig);
    byName.set(sig.name, existing);
  }

  // Check for contradictions
  for (const [name, sigs] of byName) {
    if (sigs.length < 2) continue;

    // Compare signatures
    const first = sigs[0];
    for (let i = 1; i < sigs.length; i++) {
      const current = sigs[i];

      // Check parameter mismatch
      if (first.params !== current.params) {
        results.push({
          category: "schema",
          target: name,
          passed: true, // Warning only, not blocking
          message: `Function '${name}' has different parameters: '${first.params}' (${first.taskId}) vs '${current.params}' (${current.taskId})`,
          blocking: false,
        });
      }

      // Check return type mismatch
      if (first.returnType !== current.returnType) {
        results.push({
          category: "schema",
          target: name,
          passed: true, // Warning only, not blocking
          message: `Function '${name}' has different return types: '${first.returnType}' (${first.taskId}) vs '${current.returnType}' (${current.taskId})`,
          blocking: false,
        });
      }
    }
  }

  return results;
}

// ─── Main Entry Point ────────────────────────────────────────────────────────

/**
 * Run all pre-execution checks against a slice's task plan.
 *
 * @param tasks - Array of TaskRow from the slice
 * @param basePath - Base path for resolving file references
 * @returns PreExecutionResult with status, checks, and duration
 */
export async function runPreExecutionChecks(
  tasks: TaskRow[],
  basePath: string,
  context?: PreExecutionCheckContext,
): Promise<PreExecutionResult> {
  const startTime = Date.now();
  const allChecks: PreExecutionCheckJSON[] = [];

  // Run sync checks first
  const pathChecks = runTaskPathChecks(tasks, basePath, context);
  const contractChecks = checkInterfaceContracts(tasks, basePath);
  const verificationChecks = checkVerificationCommands(tasks);

  allChecks.push(...pathChecks, ...contractChecks, ...verificationChecks);

  // Run async package checks
  const packageChecks = await checkPackageExistence(tasks, context?.canonicalProjectRoot ?? basePath);
  allChecks.push(...packageChecks);

  const durationMs = Date.now() - startTime;

  // Determine overall status
  const hasBlockingFailure = allChecks.some((c) => !c.passed && c.blocking);
  const hasNonBlockingFailure = allChecks.some((c) => !c.passed && !c.blocking);
  // Interface contract checks pass but still report warnings via message
  const hasInterfaceWarning = allChecks.some(
    (c) => c.category === "schema" && c.message && !c.message.startsWith("Warning:")
  );
  const hasNetworkWarning = allChecks.some(
    (c) => c.passed && c.message?.startsWith("Warning:")
  );

  let status: "pass" | "warn" | "fail";
  if (hasBlockingFailure) {
    status = "fail";
  } else if (hasNonBlockingFailure || hasInterfaceWarning || hasNetworkWarning) {
    status = "warn";
  } else {
    status = "pass";
  }

  return {
    status,
    checks: allChecks,
    durationMs,
  };
}
