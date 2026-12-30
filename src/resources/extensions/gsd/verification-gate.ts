// GSD Extension — Verification Gate
// Pure functions for discovering and running verification commands.
// Discovery order (D003): task plan verify → preference → package.json scripts.
// First non-empty source wins.

import { spawn, spawnSync } from "node:child_process";
import { createHash, type Hash } from "node:crypto";
import {
  closeSync,
  existsSync,
  fstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  rmSync,
  writeFileSync,
  type Dirent,
} from "node:fs";
import { join, basename, delimiter, dirname } from "node:path";
import { tmpdir } from "node:os";
import type { AuditWarning, RuntimeError, VerificationCheck, VerificationResult } from "./types.js";
import { DEFAULT_COMMAND_TIMEOUT_MS } from "./constants.js";
import { redactSecrets } from "./redact-secrets.js";
import { rewriteCommandWithRtk } from "../shared/rtk.js";
import { getPathValue, prependPathEntry, resolvePathCandidates } from "../shared/rtk-shared.js";
import { assertPlannedInterpreterPaths, InterpreterPathError, interpreterInvocation, normalizePythonCommand, resolveVenvInterpreter, venvBinDirectory } from "./python-resolver.js";
import { execRunSucceeded, type ExecRunRow } from "./db/writers/exec-runs.js";
import {
  isWorkflowSurfaceAliasTool,
  isWorkflowToolSurfaceName,
  stripMcpToolPrefix,
} from "./workflow-tool-surface.js";
import {
  detectPackageManager,
  readPackageFile,
  buildScriptCommand,
  normalizeWindowsPackageManagerCommand,
} from "./package-manager.js";
import { mayRunProjectCommands, requireProjectYes } from "./project-commands.js";
import { userCommandEnv } from "../../shared/windows-program-lookup.js";

/** Maximum bytes of stdout/stderr to retain per command (10 KB). */
const MAX_OUTPUT_BYTES = 10 * 1024;

/** Truncate a string to maxBytes, appending a marker if truncated. */
function truncate(value: string | null | undefined, maxBytes: number): string {
  if (!value) return "";
  if (Buffer.byteLength(value, "utf-8") <= maxBytes) return value;
  // Slice conservatively then trim to last full character
  const buf = Buffer.from(value, "utf-8").subarray(0, maxBytes);
  return buf.toString("utf-8") + "\n…[truncated]";
}

function readBoundedCommandOutput(path: string): string {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    if (size <= MAX_OUTPUT_BYTES) return readFileSync(path, "utf-8");

    const marker = Buffer.from("\n…[truncated]\n", "utf-8");
    const retainedBytes = MAX_OUTPUT_BYTES - marker.byteLength;
    const headBytes = Math.floor(retainedBytes / 2);
    const tailBytes = retainedBytes - headBytes;
    const head = Buffer.allocUnsafe(headBytes);
    const tail = Buffer.allocUnsafe(tailBytes);
    readSync(fd, head, 0, headBytes, 0);
    readSync(fd, tail, 0, tailBytes, size - tailBytes);
    return Buffer.concat([head, marker, tail]).toString("utf-8");
  } finally {
    closeSync(fd);
  }
}

// ─── Command Discovery ──────────────────────────────────────────────────────

/**
 * Evidence for the current Task. `gsd_task_complete` stages the agent's claim;
 * the gate takes only the host-recorded form (see hostRecordedTaskEvidence).
 */
export interface TaskVerificationEvidence {
  command: string;
  exitCode: number;
  verdict: string;
  durationMs?: number;
}

export interface DiscoverCommandsOptions {
  preferenceCommands?: string[];
  taskPlanVerify?: string;
  /** Host-recorded task-specific evidence (#1591); never the agent's bare claim. */
  taskEvidence?: TaskVerificationEvidence[];
  cwd: string;
}

/** Description separators after which a verdict token carries only details (#2014). */
const VERDICT_SEPARATORS = [":", "—", " – ", " - "];
const PASSING_VERDICT_RE = /^(pass|passed)$/;

/**
 * Lenient verdict matching (#2014): the tool schema documents decorated and
 * descriptive verdicts (e.g. '✅ pass', 'pass: all checks green'). Strip
 * leading non-alphanumeric markers, then evaluate only the token before the
 * first description separator, case-insensitively. pass/passed → true;
 * fail/failed and any unknown token → false (fail-closed).
 */
function verdictQualifies(verdict: string): boolean {
  const stripped = verdict.trim().replace(/^[^a-zA-Z0-9]+/, "");
  let cut = stripped.length;
  for (const separator of VERDICT_SEPARATORS) {
    const index = stripped.indexOf(separator);
    if (index !== -1 && index < cut) cut = index;
  }
  return PASSING_VERDICT_RE.test(stripped.slice(0, cut).trim().toLowerCase());
}

function recordQualifies(record: TaskVerificationEvidence): boolean {
  const verdict = (record.verdict ?? "").trim();
  if (verdict) return verdictQualifies(verdict);
  return record.exitCode === 0;
}

/**
 * Task-specific evidence qualifies when at least one record exists and every
 * distinct command's latest staged row reports a passing outcome (#1591,
 * #2338). The executor's staged verdict is authoritative: negated verify
 * idioms (`! grep -q`, `grep -v`, `git diff --exit-code`) succeed on a
 * non-zero exit, so a "pass" verdict qualifies even with a non-zero
 * exitCode. `exitCode === 0` is the fallback for records staged without a
 * verdict (#2213). Verdict matching is lenient (#2014): leading markers
 * (`✅ pass`) and `pass: <details>` descriptions are accepted; unknown
 * tokens fail closed.
 *
 * Records are staged chronologically, so a command that was re-run is judged
 * by its latest row: an earlier FAIL for the same command may be followed by a
 * passing final row, while a failing latest row for any distinct command still
 * disqualifies the set.
 */
export function hasQualifyingTaskEvidence(
  evidence: TaskVerificationEvidence[] | undefined,
): boolean {
  if (!evidence || evidence.length === 0) return false;
  const latestByCommand = new Map<string, TaskVerificationEvidence>();
  for (const [index, record] of evidence.entries()) {
    const normalizedCommand = record.command?.trim()
      ? normalizeCommandIdentity(record.command)
      : `__no_command__:${index}`;
    latestByCommand.set(normalizedCommand, record);
  }
  return [...latestByCommand.values()].every(recordQualifies);
}

/** One gsd_exec run the host recorded in the Attempt under verification, oldest first. */
export interface HostExecRun {
  id: string;
  command: string;
  /** Exit 0 and no signal, timeout or abort. */
  succeeded: boolean;
  durationMs: number;
}

/**
 * The agent's claimed evidence, replaced by the host's own record of it. The
 * claim counts only when it qualifies and the host ran every claimed command
 * through gsd_exec in this Attempt with success. A claimed command names its
 * run by the exact script, and the latest run of that script counts. One
 * claimed command without such a run voids the whole set: the result is empty.
 */
export function hostRecordedTaskEvidence(
  claimed: TaskVerificationEvidence[],
  attemptRuns: readonly HostExecRun[],
): TaskVerificationEvidence[] {
  if (!hasQualifyingTaskEvidence(claimed)) return [];
  const latestRun = new Map<string, HostExecRun>();
  for (const run of attemptRuns) latestRun.set(normalizeCommandIdentity(run.command), run);
  const recorded = new Map<string, TaskVerificationEvidence>();
  for (const record of claimed) {
    // The host stores a command with secrets redacted, so compare in that form.
    const run = latestRun.get(normalizeCommandIdentity(redactSecrets(record.command)));
    if (!run?.succeeded) return [];
    recorded.set(run.id, { command: run.command, exitCode: 0, verdict: "pass", durationMs: run.durationMs });
  }
  return [...recorded.values()];
}

/**
 * Identity key for "the same command re-run": collapse whitespace runs
 * between tokens, but leave quoted text untouched so `grep -q 'a  b'` and
 * `grep -q 'a b'` stay distinct checks rather than one re-run.
 */
export function normalizeCommandIdentity(command: string): string {
  let out = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let pendingSpace = false;

  for (const ch of command) {
    if (!inSingle && !inDouble && !escaped && /\s/.test(ch)) {
      pendingSpace = out.length > 0;
      continue;
    }
    if (pendingSpace) {
      out += " ";
      pendingSpace = false;
    }
    out += ch;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === "\"" && !inSingle) inDouble = !inDouble;
  }
  return out;
}

export interface DiscoveredCommands {
  commands: string[];
  source: VerificationResult["discoverySource"];
}

/** Package.json script keys to probe, in order. */
const PACKAGE_SCRIPT_KEYS = ["typecheck", "lint", "test"] as const;
const INTERPRETER_PREFIX_RE = /^(bash|sh|zsh|node|python3?|ts-node|tsx):\s*/;
const ITEM_WRAPPER_RE = /<\/?item>/gi;

/**
 * How one Verify line classifies under the gate's task-plan branch. Shared by
 * command discovery and `runnableTaskPlanCommands` so the two can never drift.
 */
type TaskPlanCandidateClass = "command" | "tool-prose" | "prose" | "unsafe";

function classifyTaskPlanCandidate(normalized: string): TaskPlanCandidateClass {
  const validation = validateVerificationCommand(normalized);
  if (validation.ok) return "command";
  if (isGsdWorkflowToolInvocation(normalized)) {
    // A GSD tool name describes tool-verified evidence, not a runnable
    // shell command — route to the task-plan-prose fallback instead of
    // executing exit-127 noise that false-fails the task (#1628).
    return "tool-prose";
  }
  if (validation.reason === "does not look like a runnable command") return "prose";
  if (splitUnquotedStatements(normalized).some(s => !isLikelyCommand(s))) {
    // Rejected for unsafe syntax, but at least one `;`-separated clause reads
    // as prose — treat the whole candidate as a description, not a command.
    return "prose";
  }
  return "unsafe";
}

/** Split and normalize task Verify candidates for both planning and host discovery. */
export function taskPlanVerifyCandidates(verify: string): string[] {
  // Treat <item> wrappers as separators and remove any interpreter labels (#1922).
  return splitUnquotedLines(verify.replace(ITEM_WRAPPER_RE, "\n"))
    .map((candidate) => candidate.replace(INTERPRETER_PREFIX_RE, "").trim());
}

function classifyTaskPlanVerify(verify: string) {
  const commands: string[] = [];
  let hasTaskPlanProse = false;
  let firstUnsafe: string | undefined;
  for (const command of taskPlanVerifyCandidates(verify)) {
    const classification = classifyTaskPlanCandidate(command);
    if (classification === "command") commands.push(command);
    else if (classification === "unsafe") firstUnsafe ??= command;
    else hasTaskPlanProse = true;
  }
  return { commands, hasTaskPlanProse, firstUnsafe, isUnsafe: commands.length === 0 && !hasTaskPlanProse && firstUnsafe !== undefined };
}

/**
 * The runnable shell commands of a Task Verify field, exactly as the gate's
 * task-plan branch discovers them (same splitting, interpreter-prefix strip
 * and validation). A `gsd_exec` run of one of these is a candidate for reuse
 * in the gate; anything else never is.
 */
export function runnableTaskPlanCommands(verify: string): string[] {
  if (!verify || !verify.trim()) return [];
  const commands: string[] = [];
  for (const command of taskPlanVerifyCandidates(verify)) {
    if (classifyTaskPlanCandidate(command) === "command") commands.push(command);
  }
  return commands;
}

/**
 * Discover verification commands using the first-non-empty-wins strategy (D003):
 *   1. Task plan verify field (split on newlines)
 *   2. Explicit preference commands
 *   3. package.json scripts (typecheck, lint, test)
 *   4. Python pytest project markers
 *   5. Dependency-free Node test files
 *   6. None found
 */
export function discoverCommands(options: DiscoverCommandsOptions): DiscoveredCommands {
  const taskPlanVerify = options.taskPlanVerify && options.taskPlanVerify.trim()
    ? options.taskPlanVerify
    : undefined;
  const { commands, hasTaskPlanProse, firstUnsafe, isUnsafe } = classifyTaskPlanVerify(taskPlanVerify ?? "");
  const hasUnsafeTaskPlanCommand = firstUnsafe !== undefined;

  // 1. Task plan verify field (commands are untrusted — sanitize)
  if (taskPlanVerify) {
    if (commands.length > 0) {
      return { commands, source: "task-plan" };
    }
    if (isUnsafe) {
      // The Task named verify commands but none were shell-safe. Do not
      // silently replace the planner's intent with project-wide checks (#1922).
      return { commands: [], source: "task-plan-unsafe" };
    }
  }

  // A prose verification requirement may be satisfied by the structured
  // evidence staged for this Task. Keep this decision next to preference
  // fallback below so unrelated project-wide checks cannot replace it (#1431).
  const taskEvidenceSatisfiesVerify =
    hasTaskPlanProse &&
    !hasUnsafeTaskPlanCommand &&
    hasQualifyingTaskEvidence(options.taskEvidence);

  // 2. Preference commands
  if (options.preferenceCommands && options.preferenceCommands.length > 0) {
    const filtered = options.preferenceCommands
      .map(c => c.trim())
      .filter(Boolean);
    if (filtered.length > 0) {
      if (taskEvidenceSatisfiesVerify) {
        return { commands: [], source: "task-plan-prose" };
      }
      return { commands: filtered, source: "preference" };
    }
  }

  if (taskEvidenceSatisfiesVerify) {
    return { commands: [], source: "task-plan-prose" };
  }

  // 3. package.json scripts
  const packageFile = readPackageFile(options.cwd);
  if (packageFile !== null && packageFile !== "unreadable") {
    const pm = detectPackageManager(options.cwd, packageFile) ?? "npm";
    const commands = PACKAGE_SCRIPT_KEYS
      .filter((key) => typeof packageFile.scripts[key] === "string")
      .map((key) => buildScriptCommand(pm, key));
    if (commands.length > 0) {
      return { commands, source: "package-json" };
    }
  }

  const pythonCommand = discoverPythonPytestCommand(options.cwd);
  if (pythonCommand) {
    return { commands: [pythonCommand], source: "python-project" };
  }

  const nodeTestCommand = discoverNodeTestFileCommand(options.cwd);
  if (nodeTestCommand) {
    return { commands: [nodeTestCommand], source: "node-test-file" };
  }

  if (hasTaskPlanProse && !hasUnsafeTaskPlanCommand) {
    return { commands: [], source: "task-plan-prose" };
  }

  // 6. Nothing found
  return { commands: [], source: "none" };
}

function discoverNodeTestFileCommand(cwd: string): string | null {
  let entries: Dirent[];
  try {
    entries = readdirSync(cwd, { withFileTypes: true });
  } catch {
    return null;
  }

  const testFile = entries
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .filter((name) => /^test-[A-Za-z0-9._-]+\.js$|^[A-Za-z0-9._-]+\.test\.js$/.test(name))
    .sort()[0];

  return testFile ? `node ${testFile}` : null;
}

function discoverPythonPytestCommand(cwd: string): string | null {
  const hasPythonTestFiles = hasPythonTests(join(cwd, "tests"));
  const hasPytestConfig = existsSync(join(cwd, "pytest.ini"));
  const pyprojectPath = join(cwd, "pyproject.toml");
  const hasPyproject = existsSync(pyprojectPath);

  if (!hasPythonTestFiles && !hasPytestConfig && !hasPyproject) {
    return null;
  }

  const pytestCommand = resolvedPytestCommand(cwd);
  if (hasPytestConfig || hasPythonTestFiles) {
    return pytestCommand;
  }

  try {
    const pyproject = readFileSync(pyprojectPath, "utf-8");
    if (
      pyproject.includes("[tool.pytest]") ||
      pyproject.includes("[tool.pytest.") ||
      pyproject.includes("[pytest]") ||
      pyproject.includes("[tool:pytest]")
    ) {
      return pytestCommand;
    }
  } catch {
    // Ignore unreadable pyproject.toml and fall through.
  }

  return null;
}

function resolvedPytestCommand(cwd: string): string {
  const venv = resolveVenvInterpreter(cwd);
  // Without a text for the interpreter, the run loop reports why the check cannot run.
  return `${(venv && interpreterInvocation(venv, verificationShellKind)) ?? "python3"} -m pytest`;
}

function hasPythonTests(dir: string): boolean {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return false;
  }

  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory() && hasPythonTests(path)) {
      return true;
    }
    if (entry.isFile() && /^test_.*\.py$|^.*_test\.py$/.test(entry.name)) {
      return true;
    }
  }

  return false;
}

// ─── Failure Context Formatting ──────────────────────────────────────────────

/** Maximum chars of command output to include per failed check. */
const MAX_FAILURE_OUTPUT_PER_CHECK = 2_000;

/** Maximum total chars for the combined failure context output. */
const MAX_FAILURE_CONTEXT_CHARS = 10_000;

/**
 * Format failed verification checks into a prompt-injectable text block.
 *
 * Each failed check gets a heading with the command name and exit code,
 * followed by a truncated stderr excerpt. Individual stderr is capped to
 * 2 000 chars; total output is capped to 10 000 chars.
 *
 * Returns an empty string when all checks pass or the checks array is empty.
 */
export function formatFailureContext(result: VerificationResult): string {
  const failures = result.checks.filter((c) => c.exitCode !== 0);
  if (failures.length === 0) return "";

  const blocks: string[] = [];

  for (const check of failures) {
    const hasStderr = (check.stderr ?? "").trim().length > 0;
    const outputLabel = hasStderr ? "stderr" : "stdout";
    let output = hasStderr ? check.stderr ?? "" : check.stdout ?? "";
    if (output.length > MAX_FAILURE_OUTPUT_PER_CHECK) {
      output = output.slice(0, MAX_FAILURE_OUTPUT_PER_CHECK) + "\n…[truncated]";
    }

    blocks.push(
      `### ❌ \`${check.command}\` (exit code ${check.exitCode})\n\`\`\`${outputLabel}\n${output}\n\`\`\``,
    );
  }

  let body = blocks.join("\n\n");
  const header = "## Verification Failures\n\n";

  if (header.length + body.length > MAX_FAILURE_CONTEXT_CHARS) {
    body =
      body.slice(0, MAX_FAILURE_CONTEXT_CHARS - header.length) +
      "\n\n…[remaining failures truncated]";
  }

  return header + body;
}

export function formatFailureSignature(result: VerificationResult): string {
  return result.checks
    .filter((check) => check.exitCode !== 0)
    .map((check) => `${check.command.trim()}#${check.exitCode}`)
    .sort()
    .join("\n");
}

// ─── Gate Execution ─────────────────────────────────────────────────────────

/** Characters that indicate shell control syntax when unquoted in a command string. */
const UNQUOTED_SHELL_CONTROL_CHARS = new Set([";", "<", ">"]);
const EXIT_CODE_ECHO_SUFFIX = /^;\s*echo\s+(?:"exit:\$\?"|'exit:\$\?'|exit:\$\?)\s*$/;

/**
 * CJK / fullwidth sentence punctuation (#2428). Unquoted, these mark prose
 * sentence structure rather than shell syntax; test on quote-stripped text so
 * quoted CJK data (a `grep '驗證腳本' src` pattern) does not trip it.
 */
const CJK_PROSE_PUNCTUATION_RE = /[、。，：；！？」』）　…—]/u;

/** True when quote-stripped command text carries CJK sentence punctuation. */
function hasCjkProsePunctuation(cmd: string): boolean {
  return CJK_PROSE_PUNCTUATION_RE.test(cmd);
}

function isAllowedExitCodeEchoSuffix(suffix: string): boolean {
  return EXIT_CODE_ECHO_SUFFIX.test(suffix);
}

/** Returns true when command text contains unquoted shell control syntax. */
function hasUnsafeShellSyntax(cmd: string): boolean {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }
    if (ch === "\"" && !inSingle) {
      inDouble = !inDouble;
      continue;
    }
    // Backtick / $( substitute unless inside single quotes. Double quotes do
    // not protect them — that matches POSIX shell semantics (#1724).
    if (!inSingle && ch === "`") return true;
    if (!inSingle && ch === "$" && cmd[i + 1] === "(") return true;
    if (!inSingle && !inDouble && ch === "|" && cmd[i + 1] === "|") {
      return true;
    }
    if (!inSingle && !inDouble && UNQUOTED_SHELL_CONTROL_CHARS.has(ch)) {
      if (ch === ";" && isAllowedExitCodeEchoSuffix(cmd.slice(i))) {
        return hasUnsafeShellSyntax(cmd.slice(0, i).trim());
      }
      return true;
    }
  }

  return false;
}

/**
 * Split a candidate string on unquoted `;` into individual statements.
 * Used to re-classify prose-vs-command for candidates rejected as unsafe.
 */
/** Split verify text on newlines that are not inside quotes (#1798). */
export function splitUnquotedLines(text: string): string[] {
  const lines: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      current += ch;
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      current += ch;
      continue;
    }
    if (ch === "\"" && !inSingle) {
      inDouble = !inDouble;
      current += ch;
      continue;
    }
    if (ch === "\n" && !inSingle && !inDouble) {
      if (current.endsWith("\r")) current = current.slice(0, -1);
      lines.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  lines.push(current);
  return lines.map(s => s.trim()).filter(Boolean);
}

function splitUnquotedStatements(cmd: string): string[] {
  const statements: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];

    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      current += ch;
      escaped = true;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      current += ch;
      continue;
    }
    if (ch === "\"" && !inSingle) {
      inDouble = !inDouble;
      current += ch;
      continue;
    }
    if (ch === ";" && !inSingle && !inDouble) {
      statements.push(current);
      current = "";
      continue;
    }
    current += ch;
  }

  statements.push(current);
  return statements.map(s => s.trim()).filter(Boolean);
}

function splitLeadingShellWords(cmd: string): string[] {
  const words: string[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];

    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }

    if (ch === "\\" && !inSingle) {
      escaped = true;
      continue;
    }

    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      continue;
    }

    if (ch === "\"" && !inSingle) {
      inDouble = !inDouble;
      continue;
    }

    if (!inSingle && !inDouble) {
      if (/\s/.test(ch)) {
        if (current) {
          words.push(current);
          current = "";
        }
        continue;
      }

      if ([";", "|", "&", "<", ">"].includes(ch)) {
        break;
      }
    }

    current += ch;
  }

  if (current) {
    words.push(current);
  }

  return words;
}

function isCountFlag(token: string): boolean {
  return (
    token === "--count" ||
    token.startsWith("--count=") ||
    token === "--count-matches" ||
    token.startsWith("--count-matches=") ||
    /^-[A-Za-z]*c[A-Za-z]*$/.test(token)
  );
}

function countSearchWarning(command: string, exitCode: number): string | null {
  if (exitCode !== 1) return null;

  const trimmed = command.trim();
  if (trimmed.startsWith("!")) return null;

  const [tool, ...args] = splitLeadingShellWords(trimmed);
  if (tool !== "grep" && tool !== "rg") return null;
  if (!args.some(isCountFlag)) return null;

  return `verification-gate: warning: '${tool} -c' returns exit 1 when count=0; for absence checks use '! ${tool} -q ...' instead.`;
}

function appendStderrWarning(stderr: string, warning: string | null): string {
  if (!warning) return stderr;
  const trimmed = stderr.trimEnd();
  return trimmed ? `${trimmed}\n${warning}` : warning;
}

/**
 * Known executable first-tokens that are safe to run.
 * Lowercase commands, common build/test tools, and npm/yarn/pnpm invocations.
 */
const KNOWN_COMMAND_PREFIXES = new Set([
  "npm", "npx", "yarn", "pnpm", "bun", "bunx", "deno",
  "uv",
  "node", "ts-node", "tsx", "tsc",
  "sh", "bash", "zsh",
  "echo", "cat", "ls", "test", "true", "false", "pwd", "env",
  "make", "cargo", "go", "python", "python3", "pip", "pip3",
  "ruby", "gem", "bundle", "rake",
  "Rscript",
  "java", "javac", "mvn", "gradle",
  "docker", "docker-compose",
  "git", "gh",
  "eslint", "prettier", "vitest", "jest", "mocha", "pytest", "phpunit",
  "curl", "wget",
  "grep", "rg", "find", "diff", "wc", "sort", "head", "tail",
]);

/**
 * English words that never appear as a shell sub-command or operand but are
 * common in descriptive prose. Deliberately excludes:
 *   - words that double as sub-commands (`build`, `test`, `show`, `run`, ...)
 *   - bare prepositions and single letters, which are plausible operands —
 *     `git diff on master` and `cat a b c` must stay commands
 */
const PROSE_MARKER_WORDS = new Set([
  "an", "the", "is", "are", "was", "were", "should", "shows", "showing",
  "returns", "contains", "confirms", "exists", "piped", "authored",
  "that", "which", "whether", "there", "its", "their",
]);

/**
 * Remove quoted segments from a command string. Quoted text is shell data,
 * not prose (#2290). Single quotes contain no escapes; `\"` and `\\` escape
 * inside double quotes. Escaped pairs outside quotes (e.g. `\'`) are literals
 * and are kept verbatim. Backticks are command substitution, not quoted data,
 * and are left intact. If a quote never closes, the string is returned
 * unchanged: the remainder is ambiguous shell input, so the prose heuristic
 * keeps seeing it (protects #1671-style prose containing apostrophes).
 */
function stripQuotedSegments(cmd: string, quotedSegmentPlaceholder = ""): string {
  let out = "";
  let inSingle = false;
  let inDouble = false;
  let escaped = false;

  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && !inSingle) {
      if (inDouble) {
        // Inside double quotes the pair is quoted data — drop it, and make
        // sure an escaped quote cannot close the segment.
        escaped = true;
        continue;
      }
      // Outside quotes the pair is a literal: keep both characters so the
      // token stream keeps its shape (e.g. \' is data, not a quote delimiter).
      out += ch;
      if (i + 1 < cmd.length) {
        out += cmd[i + 1];
        i += 1;
      }
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
      if (!inSingle) out += quotedSegmentPlaceholder;
      continue;
    }
    if (ch === "\"" && !inSingle) {
      inDouble = !inDouble;
      if (!inDouble) out += quotedSegmentPlaceholder;
      continue;
    }
    if (!inSingle && !inDouble) out += ch;
  }

  if (inSingle || inDouble || escaped) return cmd;
  return out;
}

/**
 * Does a known-command-prefixed string read as prose rather than a command?
 * True when there are English function words after the command word —
 * e.g. "git log shows the scaffold commit authored by ...".
 * Flags after the command word do not suppress this check (#1671).
 * The token-count minimum runs on the full token stream; `proseTokens` (with
 * quoted segments stripped, #2290) is only used for marker-word matching.
 */
function readsAsProseAfterCommandWord(tokens: string[], proseTokens: string[]): boolean {
  if (tokens.length < 4) return false;
  return proseTokens
    .slice(1)
    .some(t => PROSE_MARKER_WORDS.has(t.toLowerCase().replace(/[.,;:!?]+$/, "")));
}

function hasShellLikeToken(token: string): boolean {
  return token.startsWith("-")
    || token.includes("/")
    || token.includes("\\")
    || token.includes(".")
    || token.includes("*")
    || token.includes("=")
    || token.includes(":")
    || token.includes("@")
    || token.includes("%");
}

/**
 * Long natural-language runs after a known command word are prose in any
 * language (#1994). Require four or more word-only tail tokens with no shell
 * metacharacters so short invocations like `go build with tags` stay commands.
 */
function looksLikeNaturalLanguageTail(tokens: string[]): boolean {
  const tail = tokens.slice(1);
  if (tail.length < 4) return false;
  if (tail.some(hasShellLikeToken)) return false;
  return tail.every((token) => /^[\p{L}\p{N}_'-]+$/u.test(token.replace(/[.,;:!?]+$/, "")));
}

function knownPrefixInvocationIsCommand(
  effectiveTokens: string[],
  proseTokens: string[],
): boolean {
  if (readsAsProseAfterCommandWord(effectiveTokens, proseTokens)) return false;
  if (looksLikeNaturalLanguageTail(effectiveTokens)) return false;
  return true;
}

/**
 * Does this token end in sentence punctuation rather than shell syntax?
 * Only a bare word (letters, digits, underscore, apostrophe, hyphen) with a
 * single trailing period counts. Shell tokens with a trailing dot always
 * carry more than a word: path or assignment metacharacters (`src/.`,
 * `.\tests\.`, `LEFT=.`), an inner dot (`example.com.` absolute DNS name),
 * a regex anchor or wildcard (`^ERROR.`), dot-only operands (`find .`,
 * `cd ..`) or an ellipsis/glob tail (`go test ./...`).
 */
function endsWithSentenceTerminator(token: string): boolean {
  return /^[\w'-]+\.$/.test(token);
}

/**
 * Does the token after a candidate sentence terminator begin an independent
 * clause — another embedded command span (known command, executable path or
 * `NAME=value` assignment) or a prose-marker word? `echo ERROR. WARN. OK`
 * chains positional shell data, not clauses.
 */
function startsNewClause(token: string | undefined): boolean {
  if (!token) return false;
  if (isAnchoredCommandToken(token)) return true;
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) return true;
  return PROSE_MARKER_WORDS.has(token.toLowerCase().replace(/[.,;:!?]+$/, ""));
}

/**
 * Count mid-stream sentence terminators that open a new clause: a bare-word
 * token ending in a single `.` whose successor starts another command span
 * or prose clause. The final token is exempt — a trailing period is just
 * punctuation, not a clause boundary — and a word that is a flag's argument
 * (`grep -e ERROR.`) is shell structure, not a clause boundary.
 */
function countSentenceTerminators(tokens: string[]): number {
  let count = 0;
  for (let i = 0; i < tokens.length - 1; i += 1) {
    if (!endsWithSentenceTerminator(tokens[i] ?? "")) continue;
    if (tokens[i - 1]?.startsWith("-")) continue;
    if (!startsNewClause(tokens[i + 1])) continue;
    count += 1;
  }
  return count;
}

/** Executable script extensions for a repo-relative path's final segment. */
const EXECUTABLE_PATH_SUFFIX_RE = /\.(?:sh|bash|zsh)$/;

/**
 * Repo-relative executable path such as `bin/rails`, `scripts/verify.sh` or
 * `node_modules/.bin/vitest`. A bare relative path is as much an invocation as
 * `./bin/rails`; without this, a binstub with two or more operands and no flag
 * (`bin/rails test a_test.rb b_test.rb`) fell through to the prose rejection
 * (#2664). Only extensionless program names and shell scripts count as
 * runnable: a path whose final segment carries any other extension (`.md`,
 * `.ts`, `.yml`, ...) names a file and keeps reading as prose.
 */
function isRelativeExecutablePath(token: string): boolean {
  if (!/^[\w.-]+(?:\/[\w.@-]+)+$/.test(token)) return false;
  const lastSegment = token.slice(token.lastIndexOf("/") + 1);
  return !lastSegment.includes(".") || EXECUTABLE_PATH_SUFFIX_RE.test(lastSegment);
}

/**
 * Is this first token positively anchored as something executable: a known
 * command prefix, an absolute/`./`/`../` path, or a repo-relative executable
 * path (#2664)?
 */
function isAnchoredCommandToken(token: string): boolean {
  return KNOWN_COMMAND_PREFIXES.has(token)
    || token.startsWith("/")
    || token.startsWith("./")
    || token.startsWith("../")
    || isRelativeExecutablePath(token);
}

/**
 * Index just past the shell word starting at `start`, where the word ends at
 * the first UNQUOTED whitespace. Quoted sections may contain whitespace and
 * adjacent quoted/unquoted fragments form one word (`"a"b`). Returns null
 * when a quote never closes: the word is ambiguous shell input.
 */
function shellWordEnd(command: string, start: number): number | null {
  let inSingle = false;
  let inDouble = false;
  for (let i = start; i < command.length; i += 1) {
    const ch = command[i];
    if (ch === "\\" && !inSingle) {
      i += 1;
      continue;
    }
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === "\"" && !inSingle) {
      inDouble = !inDouble;
    } else if (!inSingle && !inDouble && /\s/.test(ch)) {
      return i;
    }
  }
  return inSingle || inDouble ? null : command.length;
}

/**
 * Peel leading `NAME=value` environment assignments (shell-word aware, so
 * quoted values may contain whitespace) from a command string. Used by
 * isLikelyCommand to judge the command an environment prefix anchors (#2664).
 * An assignment whose value never terminates is left in place: the caller
 * falls back to the legacy prose heuristics.
 */
function stripLeadingEnvAssignments(command: string): { stripped: boolean; remainder: string } {
  let current = command.trim();
  let stripped = false;
  for (;;) {
    const nameMatch = /^[A-Z_][A-Z0-9_]*=/.exec(current);
    if (!nameMatch) break;
    const wordEnd = shellWordEnd(current, nameMatch[0].length);
    if (wordEnd === null) break;
    current = current.slice(wordEnd).trim();
    stripped = true;
  }
  return { stripped, remainder: current };
}

/**
 * Heuristic check: does this string look like an executable shell command
 * rather than a prose description?
 *
 * Returns true when the string appears to be a command. Returns false
 * for English prose (e.g. "Document exists, contains all 5 scale names").
 *
 * Heuristics (any true → command-like):
 *   1. First token is a known command prefix
 *   2. First token is path-like (`/`, `./`, `../`, or a repo-relative
 *      executable path such as `bin/rails`, #2664)
 *   3. Any token starts with `-` and is not a bare `-` in a capitalized line
 *      (a bare `-` is a prose dash there, #2849; it stays a stdin operand
 *      for lowercase invocations)
 *   4. Leading `NAME=value` environment assignments are unwrapped and the
 *      anchored command they prefix is judged instead (#2664)
 *
 * Heuristics (any true → prose-like):
 *   1. First token starts with an uppercase letter (and is not path-like)
 *      and the string has 4+ words — evaluated before the flag heuristic,
 *      #2849; for env-prefixed strings the command word after the
 *      assignments is judged, not the assignment
 *   2. String contains commas followed by spaces (prose clause structure)
 *   3. First token has no ASCII letters or digits and the string has 4+ words
 *   4. Two or more mid-stream sentence terminators that each open a new
 *      clause — the successor token starts an embedded command span or a
 *      prose-marker clause (#2868): a single line stringing several
 *      `.`-terminated clauses together is prose that embeds commands, not
 *      one runnable command — the flags come from the embedded spans, so
 *      the flag heuristic and the anchored branches must not see them.
 *      Real compound commands chain with `&&`, `;` or `|`, never sentence
 *      periods
 */
export function isLikelyCommand(cmd: string): boolean {
  const trimmed = cmd.trim();
  if (!trimmed) return false;

  const tokens = trimmed.split(/\s+/);
  const firstToken = tokens[0];
  const effectiveFirstToken = firstToken === "!" ? (tokens[1] ?? "") : firstToken;
  const effectiveTokens = firstToken === "!" ? tokens.slice(1) : tokens;
  if (firstToken === "!" && effectiveTokens.length === 0) return false;

  // Quoted segments are shell data, not prose (#2290): words inside quotes
  // (e.g. a `grep 'hello from the seat'` pattern) must not reach the prose
  // heuristic. Only the prose-word evaluation sees the stripped stream —
  // prefix, path, and flag detection still run on the full command.
  const stripped = stripQuotedSegments(trimmed).trim();
  const strippedTokens = stripped ? stripped.split(/\s+/) : [];
  const proseTokens = firstToken === "!" ? strippedTokens.slice(1) : strippedTokens;

  // CJK sentence punctuation outside quotes is prose structure, not shell
  // syntax (#2428): tokenization on `\s+` and the ASCII-only control-char
  // scan cannot see it, so a CJK planning sentence that begins with a known
  // tool prefix used to slip past every heuristic (flags in the tail suppress
  // the natural-language check) and execute verbatim. Quoted content is
  // already stripped above, so real commands that search CJK text
  // (e.g. `grep -r '驗證腳本' src`) stay valid.
  if (hasCjkProsePunctuation(stripped)) return false;

  // Numbered checklist / narrative prose (#1994).
  if (/^\d+[.)]\s/.test(trimmed)) return false;

  // Multi-sentence prose blob (#2868): a verify line that strings several
  // `.`-terminated clauses together ("run each command ... gives 0.
  // python -m pytest ... gives 0. ...") is a prose sentence embedding
  // commands, not one runnable shell command. The flag-like tokens come from
  // the embedded spans, so they must not reach the flag heuristic — and an
  // env-assignment or known-command opener must not anchor the whole blob
  // either, which is why this runs before the env-prefix acceptance below.
  // Real compound commands chain with `&&`, `;` or `|`, never sentence
  // periods. Quoted segments are replaced by a placeholder instead of
  // vanishing, so a word continuing past a quoted fragment
  // (`package."${EXT:-json}"`) does not manufacture a trailing sentence
  // period, while wholly quoted sentence text still counts as data.
  const shapePreservedTokens = stripQuotedSegments(trimmed, "\u0000").trim().split(/\s+/);
  const terminatorTokens = firstToken === "!" ? shapePreservedTokens.slice(1) : shapePreservedTokens;
  if (countSentenceTerminators(terminatorTokens) >= 2) return false;

  // Leading `NAME=value` environment assignments are shell syntax, not prose
  // (#2664): when they prefix an anchored command (known prefix or executable
  // path) that itself reads as a command, accept. Shell-word aware, so
  // multi-word quoted values like `RUBYOPT="-W:no-deprecated"` survive and an
  // unterminated quoted value is never treated as a command prefix. Anything
  // else falls through to the original heuristics, so env-prefixed acceptance
  // is a strict superset of the legacy behavior (`CI=1 rspec --format
  // progress` stays a command via flags; `STATUS=ok means done` stays prose).
  const envStrip = stripLeadingEnvAssignments(effectiveTokens.join(" "));
  if (envStrip.stripped) {
    if (!envStrip.remainder) return false;
    const commandToken = envStrip.remainder.split(/\s+/)[0] ?? "";
    if (isAnchoredCommandToken(commandToken) && isLikelyCommand(envStrip.remainder)) {
      return true;
    }
  }

  // Known command prefix → command, unless the rest reads as prose.
  if (KNOWN_COMMAND_PREFIXES.has(effectiveFirstToken)) {
    return knownPrefixInvocationIsCommand(effectiveTokens, proseTokens);
  }

  // Path-like first token → command, unless the rest reads as prose.
  // "./out/report.txt exists and contains the summary" is a description of a
  // file, not an invocation of it.
  if (isAnchoredCommandToken(effectiveFirstToken)) {
    return knownPrefixInvocationIsCommand(effectiveTokens, proseTokens);
  }

  // An unanchored capitalized first word reads as prose even when the tail
  // carries flags (#1671 principle, #2849): "Check 1 - front-door sections
  // present. Command: grep -n ..." carries a bare prose dash plus an embedded
  // flag, which used to win the flag heuristic below and run the labelled
  // line verbatim. Known prefixes and executable paths are already accepted
  // above, so only unrecognized first words reach this guard. Path-like first
  // tokens (`C:\Python312\python.exe`) stay command-shaped, and env
  // assignments are shell syntax, not prose words — judge the command they
  // prefix (`CI=1 rspec --format progress` stays a command).
  const proseFirstToken = envStrip.stripped
    ? envStrip.remainder.split(/\s+/)[0] ?? ""
    : effectiveFirstToken;
  const capitalizedProseFirstWord = /^[A-Z]/.test(proseFirstToken)
    && !proseFirstToken.includes("/")
    && !proseFirstToken.includes("\\");
  if (capitalizedProseFirstWord && effectiveTokens.length >= 4) return false;

  // Has flag-like tokens → command. A bare `-` reads as a prose dash in a
  // capitalized line (#2849) but stays a stdin operand for lowercase
  // invocations (`cmp - reference.bin 0 0`).
  if (effectiveTokens.some(t => t.startsWith("-") && (t !== "-" || !capitalizedProseFirstWord))) return true;

  // Contains comma-space patterns (prose clause separators) → prose
  if (/,\s/.test(trimmed) && tokens.length >= 4) return false;

  // First token has uppercase letters and no path separators → prose
  if (/[A-Z]/.test(effectiveFirstToken) && !effectiveFirstToken.includes("/")) return false;

  // Non-ASCII prose with multiple words should not be executed as a command.
  if (!/[A-Za-z0-9]/.test(effectiveFirstToken) && effectiveTokens.length >= 4) return false;

  // Short custom script names remain commands; everything else needs positive
  // command evidence instead of defaulting to executable (#1994).
  if (effectiveTokens.length <= 2) return true;
  if (effectiveTokens.length === 3) {
    const tailHasProseMarker = proseTokens
      .slice(1)
      .some((token) => PROSE_MARKER_WORDS.has(token.toLowerCase().replace(/[.,;:!?]+$/, "")));
    if (!tailHasProseMarker) return true;
  }
  if (readsAsProseAfterCommandWord(effectiveTokens, proseTokens)) return false;
  return false;
}

/**
 * A verify line whose first word names a GSD workflow tool (e.g.
 * `gsd_exec_search limit 1 query D023`) can never run in a shell — executing
 * it yields exit 127 "command not found" and false-fails a task whose
 * substance already passed (#1628). Tool names come from the canonical
 * workflow tool surface (including MCP-prefixed and alias forms); the
 * reserved `gsd_*` namespace also covers planner-written near-tool names.
 * The bare `gsd` CLI is deliberately not matched — `gsd status` is a real
 * shell command.
 */
export function isGsdWorkflowToolInvocation(candidate: string): boolean {
  const firstToken = candidate.trim().replace(INTERPRETER_PREFIX_RE, "").split(/\s+/)[0] ?? "";
  if (!firstToken) return false;
  const baseName = stripMcpToolPrefix(firstToken);
  if (isWorkflowToolSurfaceName(baseName) || isWorkflowSurfaceAliasTool(baseName)) return true;
  return /^gsd_[a-z0-9_]+$/i.test(baseName);
}

/**
 * Find the first verify line that names a GSD workflow tool, for plan-time
 * rejection (#1628). Returns null when every line is tool-name-free.
 */
export function findGsdToolInvocationInVerify(verify: string): string | null {
  return splitUnquotedLines(verify)
    .find((line) => isGsdWorkflowToolInvocation(line)) ?? null;
}

/**
 * Plan-time guard (#1628): throw when a task verify names a GSD workflow tool,
 * so tool-name verifies never persist and never reach the gate as exit-127
 * noise. Shared by the task planning tools.
 */
export function assertVerifyIsShellCheckable(verify: string): void {
  const toolVerifyLine = findGsdToolInvocationInVerify(verify);
  if (toolVerifyLine) {
    throw new Error(
      `verify must be a shell command, not a GSD tool invocation: "${toolVerifyLine}" — ` +
      "use a shell-checkable command",
    );
  }
  // CJK prose sentence in the verify field would otherwise execute verbatim
  // and record its exit-0 no-op as a passing check (#2428). Flag it at
  // plan time; quoted CJK data is stripped before the test. Splitting uses
  // the quote-aware splitter so a multiline quoted operand is not misread as
  // unterminated fragments (#2428 review).
  const proseLine = splitUnquotedLines(verify)
    .map((line) => line.trim())
    .filter(Boolean)
    .find((line) => hasCjkProsePunctuation(stripQuotedSegments(line).trim())) ?? null;
  if (proseLine) {
    throw new Error(
      `verify must be a shell command, not prose: "${proseLine}" — ` +
      "write the check as a plain shell command; this line reads as narrative prose (CJK/fullwidth sentence punctuation)",
    );
  }
}

/**
 * Validate a command string for obvious shell injection patterns.
 * Returns the command unchanged if safe, or null if suspicious.
 */
export function validateVerificationCommand(cmd: string): { ok: true } | { ok: false; reason: string } {
  if (isGsdWorkflowToolInvocation(cmd)) {
    return { ok: false, reason: "names a GSD workflow tool, which cannot run as a shell command" };
  }
  if (hasUnsafeShellSyntax(cmd)) {
    return { ok: false, reason: "contains shell control syntax such as `||` fallbacks, redirects, semicolons, backticks, or command substitution" };
  }
  if (!isLikelyCommand(cmd)) {
    return { ok: false, reason: "does not look like a runnable command" };
  }
  return { ok: true };
}

function unsafeVerifyProblem(command: string, taskId: string): string {
  // Keep ordinary task IDs readable. Encode other IDs without shell metacharacters or filename collisions.
  const suffix = /^[A-Z0-9-]+$/.test(taskId) ? taskId : `_${Buffer.from(taskId, "utf16le").toString("hex")}`;
  const script = `./verify-${suffix}.sh`;
  return `shell control syntax in Verify command: ${command}. Put the full check in ${script}, preserving any command chains. Set Verify to: sh ${script}. Name ${script} in the task description and expectedOutput so the task creates it.`;
}

/** Report only fields that host discovery would settle as task-plan-unsafe. */
export function taskPlanVerifyProblem(verify: string, taskId: string): string | null {
  const { firstUnsafe, isUnsafe } = classifyTaskPlanVerify(verify);
  return isUnsafe && firstUnsafe !== undefined ? unsafeVerifyProblem(firstUnsafe, taskId) : null;
}

/** Block execution when unsafe text would leave the host without a task command. */
export function preExecutionVerifyProblem(verify: string, taskId: string): string | null {
  const { commands, firstUnsafe } = classifyTaskPlanVerify(verify);
  return commands.length === 0 && firstUnsafe !== undefined ? unsafeVerifyProblem(firstUnsafe, taskId) : null;
}

export interface RunVerificationGateOptions {
  cwd: string;
  /** The project that the user's yes is for. Not `cwd`, which can be a worktree or another repository. */
  projectFolder: string;
  preferenceCommands?: string[];
  taskPlanVerify?: string;
  /** Structured task-specific evidence supplied at completion (#1591). */
  taskEvidence?: TaskVerificationEvidence[];
  /** Per-command timeout in ms. Defaults to 120 000 (2 minutes). */
  commandTimeoutMs?: number;
  /**
   * Opt-in reuse of the Attempt's own `gsd_exec` runs (#2982). Only the
   * single-target host gate passes this; when set, the gate reuses a recorded
   * run for every discovered command only under its own shell form, child
   * environment, rewrites, source revision and timeout — one miss runs
   * everything as today.
   */
  reuseExecRuns?: VerificationExecRunReuse;
}

export interface VerificationTarget {
  id: string;
  cwd: string;
  preferenceCommands?: string[];
}

export function verificationChildEnvironment(cwd: string): NodeJS.ProcessEnv {
  const env = userCommandEnv();
  for (const key of [
    "GSD_PROJECT_ROOT",
    "GSD_MILESTONE_LOCK",
    "GSD_PARALLEL_WORKER",
    "GSD_SLICE_LOCK",
    "GSD_SLICE_WORKER_TOKEN",
  ]) {
    delete env[key];
  }
  const venv = resolveVenvInterpreter(cwd);
  if (venv) {
    prependPathEntry(env, venvBinDirectory(venv));
  }
  if (process.platform === "win32") {
    const posixTools = resolveGitPosixToolsDirectory(env);
    if (posixTools) appendPathEntry(env, posixTools);
  }
  return env;
}

/** The one way the gate runs a Verify command on a POSIX host (#2982). */
export interface VerificationCommandInvocation {
  /** Authored command after the gate's own rewrites (rtk, python normalization). */
  rewrittenCommand: string;
  program: string;
  args: string[];
  cwd: string;
  /** The gate's child environment — the exact variables and values. */
  env: NodeJS.ProcessEnv;
  /**
   * Contract digest: sha256 over program, argv, folder and every environment
   * variable and value. Two runs with the same digest ran the same way.
   */
  digest: string;
}

/**
 * Length-prefixed field hash, same shape as the source-snapshot hash: labels
 * and byte lengths stop boundary ambiguities between concatenated values.
 */
function contractField(hash: Hash, label: string, value: string): void {
  hash.update(label);
  hash.update("\0");
  hash.update(String(Buffer.byteLength(value, "utf8")));
  hash.update("\0");
  hash.update(value, "utf8");
}

/** The contract digest over everything about how a Verify command would run. */
function verificationContractDigest(parts: {
  program: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}): string {
  const hash = createHash("sha256");
  contractField(hash, "program", parts.program);
  for (const [index, arg] of parts.args.entries()) contractField(hash, `arg:${index}`, arg);
  contractField(hash, "cwd", parts.cwd);
  for (const key of Object.keys(parts.env).sort()) {
    const value = parts.env[key];
    // spawnSync ignores non-string environment values; so does the contract.
    if (typeof value !== "string") continue;
    contractField(hash, `env:${key}`, value);
  }
  return `sha256:${hash.digest("hex")}`;
}

/**
 * The gate's exact invocation of one Verify command, built with the gate's own
 * steps (rtk rewrite, shell choice, python normalization, child environment).
 * On a POSIX host `runVerificationGate` spawns exactly this, so the digest
 * describes what the gate runs. Throws `InterpreterPathError` when the command
 * needs an interpreter whose path is not plain text for the shell. Git Bash
 * (script file) and cmd have no stable contract and never reuse: this returns
 * null there, and for the POSIX-authored command that a cmd-only host cannot
 * run.
 */
export function verificationCommandInvocation(
  command: string,
  cwd: string,
  platform: NodeJS.Platform = process.platform,
): VerificationCommandInvocation | null {
  if (platform === "win32") return null;
  const authoredCommand = rewriteCommandWithRtk(command);
  // POSIX hosts always run the POSIX shell, and the cmd-only package-manager
  // rewrite does not apply to it — the same pipeline as the gate's run loop,
  // including the native python format it formats that shell's checks with.
  const rewrittenCommand = normalizePythonCommand(authoredCommand, cwd, "native");
  const env = verificationChildEnvironment(cwd);
  const args = POSIX_VERIFICATION_SHELL.argsFor(rewrittenCommand);
  return {
    rewrittenCommand,
    program: POSIX_VERIFICATION_SHELL.bin,
    args,
    cwd,
    env,
    digest: verificationContractDigest({
      program: POSIX_VERIFICATION_SHELL.bin,
      args,
      cwd,
      env,
    }),
  };
}

/**
 * What a gsd_exec run stores in `exec_runs.run_contract`: the invocation
 * identity without the environment (which may hold credentials) — the digest
 * covers it. The gate reuses a run only when this digest equals the digest of
 * its own invocation of the same command.
 */
export function execRunContractStorage(invocation: VerificationCommandInvocation): string {
  return JSON.stringify({
    program: invocation.program,
    args: invocation.args,
    cwd: invocation.cwd,
    digest: invocation.digest,
  });
}

/**
 * The digest recorded in a stored `exec_runs.run_contract`, or null.
 */
function storedExecRunContractDigest(runContract: string | null): string | null {
  if (!runContract) return null;
  try {
    const parsed = JSON.parse(runContract) as { digest?: unknown };
    return typeof parsed.digest === "string" && parsed.digest.startsWith("sha256:")
      ? parsed.digest
      : null;
  } catch {
    return null;
  }
}

/**
 * The per-stream output hash recorded on a contract-bearing exec run
 * (#2982). Single source for the writer (exec-tool) and the verifier
 * (verifiedRunOutput): the two must never drift.
 */
export function execRunOutputHash(stdout: Buffer, stderr: Buffer): string {
  const digest = (buffer: Buffer): string => createHash("sha256").update(buffer).digest("hex");
  return `sha256s:${digest(stdout)}:${digest(stderr)}`;
}

/**
 * The recorded output of a run, verified against the row's output hash. A run
 * whose output files are gone or no longer match proves nothing and never
 * reuses: the gate cannot know what it produced. Classification reads the
 * files through the same bounded reader a fresh spawn's output goes through,
 * so both paths see the same text.
 */
function verifiedRunOutput(run: ExecRunRow): { stdout: string; stderr: string } | null {
  const dir = join(run.cwd, ".gsd", "exec");
  const stdoutPath = join(dir, `${run.id}.stdout`);
  const stderrPath = join(dir, `${run.id}.stderr`);
  let stdoutBuffer: Buffer;
  let stderrBuffer: Buffer;
  try {
    stdoutBuffer = readFileSync(stdoutPath);
    stderrBuffer = readFileSync(stderrPath);
  } catch {
    return null;
  }
  // Contract runs (#2982) hash each stream separately: moving text between
  // the two persisted files changes the hash. Legacy rows keep the
  // concatenated form and never carry a contract, so they never reach here.
  const expected = execRunOutputHash(stdoutBuffer, stderrBuffer);
  const legacy = `sha256:${createHash("sha256").update(stdoutBuffer).update(stderrBuffer).digest("hex")}`;
  if (run.output_hash !== expected && run.output_hash !== legacy) return null;
  // A run whose persisted output was transformed after the child wrote it —
  // capped by the sandbox or bounded at persist time — is not the artifact a
  // fresh spawn would have captured; the gate refuses to reason over it.
  if (
    stdoutBuffer.includes("[truncated: stdout cap reached]")
    || stderrBuffer.includes("[truncated: stderr cap reached]")
    || stdoutBuffer.includes("[truncated: verification output cap reached]")
    || stderrBuffer.includes("[truncated: verification output cap reached]")
  ) {
    return null;
  }
  return {
    stdout: readBoundedCommandOutput(stdoutPath),
    stderr: readBoundedCommandOutput(stderrPath),
  };
}

/** Host-recorded exec runs offered to the gate for reuse (#2982). */
export interface VerificationExecRunReuse {
  /** The Attempt's recorded runs, oldest first. */
  runs: readonly ExecRunRow[];
  /** The aggregate source revision under test. */
  sourceRevision: string;
}

/**
 * Reuse the Attempt's own exec runs for every discovered command, or nothing.
 * Each command needs a run whose stored contract digest equals the digest of
 * the gate's own invocation of it — the newest such run, so a newer failure
 * of the command blocks reuse of an older pass — that succeeded with a clean
 * exit, ran on exactly the source revision under test, finished inside the
 * gate's timeout, and whose recorded output still verifies and classifies
 * exactly as a fresh spawn's would. One miss runs every command as today.
 */
function tryReuseExecRuns(
  commands: readonly string[],
  reuse: VerificationExecRunReuse,
  cwd: string,
  commandTimeoutMs: number | undefined,
  discoverySource: VerificationResult["discoverySource"],
): VerificationResult | null {
  // Newest run per contract digest. Two runs of one command sharing a
  // timestamp are conflicting observations — refuse and re-run.
  const newestByDigest = new Map<string, { run: ExecRunRow; ambiguous: boolean }>();
  for (const run of reuse.runs) {
    const digest = storedExecRunContractDigest(run.run_contract);
    if (!digest) continue;
    const current = newestByDigest.get(digest);
    if (!current) {
      newestByDigest.set(digest, { run, ambiguous: false });
    } else if (run.started_at > current.run.started_at) {
      newestByDigest.set(digest, { run, ambiguous: false });
    } else if (run.started_at === current.run.started_at) {
      current.ambiguous = true;
    }
  }
  const limitMs = commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
  const checks: VerificationCheck[] = [];
  for (const command of commands) {
    let invocation: VerificationCommandInvocation | null;
    try {
      invocation = verificationCommandInvocation(command, cwd);
    } catch (error) {
      // The run loop reports this command as a check that cannot run.
      if (error instanceof InterpreterPathError) return null;
      throw error;
    }
    const entry = invocation ? newestByDigest.get(invocation.digest) : undefined;
    const run = entry && !entry.ambiguous ? entry.run : undefined;
    if (
      !run
      || !execRunSucceeded(run)
      || run.source_revision !== reuse.sourceRevision
      || run.duration_ms >= limitMs
    ) {
      return null;
    }
    // A reused check must classify like a fresh spawn: exit 0 with a
    // "command not found" stderr is an execution fault the fresh gate would
    // report, never a pass.
    const output = verifiedRunOutput(run);
    if (!output) return null;
    if (isShellCommandNotFound(0, output.stderr) || isShellParseFailure(0, output.stdout, output.stderr)) {
      return null;
    }
    checks.push({
      command,
      exitCode: 0,
      stdout: "",
      stderr: "",
      durationMs: run.duration_ms,
      reusedRun: {
        runId: run.id,
        startedAt: run.started_at,
        durationMs: run.duration_ms,
        outputHash: run.output_hash,
      },
    });
  }
  return {
    passed: true,
    checks,
    discoverySource,
    timestamp: Date.now(),
  };
}

/**
 * Git for Windows ships grep/sed/awk/head/wc in `<Git>\usr\bin` but keeps that
 * directory off the system PATH, so planner-written POSIX Verify fields fail
 * under `cmd` even on machines with Git installed (#2087).
 */
export function resolveGitPosixToolsDirectory(env: NodeJS.ProcessEnv): string | null {
  for (const root of gitForWindowsInstallRoots(env)) {
    const candidate = join(root, "usr", "bin");
    if (existsSync(join(candidate, "grep.exe"))) return candidate;
  }
  return null;
}

/**
 * Git for Windows' own `bash.exe`, or null when Git is not installed. The
 * probe deliberately never consults `bash` on PATH: on Windows that name
 * usually resolves to `System32\bash.exe`, the WSL launcher, which runs
 * commands inside a Linux distribution rather than against the project.
 */
export function resolveGitBashExecutable(env: NodeJS.ProcessEnv): string | null {
  for (const root of gitForWindowsInstallRoots(env)) {
    for (const candidate of [join(root, "bin", "bash.exe"), join(root, "usr", "bin", "bash.exe")]) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return null;
}

function gitForWindowsInstallRoots(env: NodeJS.ProcessEnv): string[] {
  const roots = new Map<string, string>();
  const addRoot = (root: string | undefined): void => {
    if (!root) return;
    const trimmed = root.replace(/[\\/]+$/, "");
    if (!trimmed) return;
    roots.set(trimmed.toLowerCase(), roots.get(trimmed.toLowerCase()) ?? trimmed);
  };
  for (const entry of resolvePathCandidates(getPathValue(env))) {
    if (/^(cmd|bin)$/i.test(basename(entry)) && existsSync(join(entry, "git.exe"))) {
      addRoot(dirname(entry));
    }
  }
  for (const installRoot of [env.ProgramW6432, env.ProgramFiles, env["ProgramFiles(x86)"]]) {
    addRoot(installRoot ? join(installRoot, "Git") : undefined);
  }
  addRoot(env.LOCALAPPDATA ? join(env.LOCALAPPDATA, "Programs", "Git") : undefined);
  return [...roots.values()];
}

export type VerificationShellKind = "posix" | "git-bash" | "cmd";

export interface VerificationShell {
  kind: VerificationShellKind;
  bin: string;
  argsFor(command: string): string[];
}

const POSIX_VERIFICATION_SHELL: VerificationShell = {
  kind: "posix",
  bin: "sh",
  argsFor: (command) => [
    "-c",
    "if command -v bash >/dev/null 2>&1; then exec bash -o pipefail -c \"$1\" verification-gate; fi\nexec sh -c \"$1\" verification-gate",
    "verification-gate",
    command,
  ],
};

const CMD_VERIFICATION_SHELL: VerificationShell = {
  kind: "cmd",
  bin: "cmd",
  argsFor: (command) => ["/d", "/s", "/c", command],
};

/**
 * Pick the shell that runs Verify commands on this host.
 *
 * Planners write Verify fields in POSIX shell (`test -f`, `grep -q '...'`,
 * `&&` chains). Routing them through `cmd.exe` on Windows made the host gate
 * fail commands the executor had just run green in bash — single quotes,
 * `\^` regex escapes and `vendor/bin/*` shims all mean something else to cmd —
 * so every re-attempt failed identically and the unit never converged
 * (#635, #2338, #2399). Mirror the POSIX branch's bash preference: use Git
 * for Windows' bash when it is installed and keep `cmd` only as the fallback.
 */
export function resolveVerificationShell(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): VerificationShell {
  if (platform !== "win32") return POSIX_VERIFICATION_SHELL;
  const bash = resolveGitBashExecutable(env);
  if (bash) {
    return {
      kind: "git-bash",
      bin: bash,
      argsFor: (command) => ["-o", "pipefail", "-c", command, "verification-gate"],
    };
  }
  return CMD_VERIFICATION_SHELL;
}

/**
 * Windows path shapes in unquoted text that are specific enough to prefer
 * `cmd.exe` on their own: a drive or `.\`/`..\` prefix. Bare backslash
 * fragments such as `tests\unit` are intentionally not enough by themselves:
 * POSIX-authored Verify commands can include those paths while still relying on
 * bash semantics (`&&`, single quotes, globs, shims).
 */
const WINDOWS_PATH_RE = /(?:^|[\s=(])(?:[A-Za-z]:|\.{1,2})\\/;
/** `%NAME%` expansion; two-plus characters so `date +%Y%m%d` is not mistaken for one. */
const CMD_VARIABLE_RE = /%[A-Za-z_][A-Za-z0-9_]+%/;
/**
 * cmd-only builtins in command position, matched on the unquoted stream so a
 * quoted `'foo|type'` pattern cannot select cmd. `set` counts only as
 * `set NAME=` or, once its quoted `"NAME=value"` has been stripped, as a bare
 * `set` followed by a cmd separator (`&`, `&&`, `|`, `||`) or the end;
 * `set -e` (POSIX) never matches. `type` is omitted: it is also a bash
 * builtin (`type -P node`).
 */
const CMD_BUILTIN_RE = /(?:^|&&|\|\||[|&])\s*(?:set\s+(?:[A-Za-z_][A-Za-z0-9_]*=|(?=[&|]|$))|if\s+(?:not\s+)?exist\b|(?:dir|copy|del|erase|rd|md|move|ren|rename|call)\b)/i;
const POSIX_AUTHORED_RE = /'[^']*'|(?:^|&&|\|\||[|&])\s*(?:test\s+-[A-Za-z]|\[\[?|\bgrep\b|\bfind\b|\bprintf\b|\bcat\b|\bcommand\s+-v\b|\bset\s+-e\b)/;

/**
 * Verify text written for `cmd.exe` rather than a POSIX shell: Windows path
 * shapes (`.\node_modules\.bin\tsc.cmd`, `D:\proj\.venv\Scripts\python.exe`),
 * `%VAR%` expansion, or cmd-only builtins such as `set NAME=value` and
 * `if exist`. Quoted text is ignored: `grep -q '\^1.19.0'` and
 * `grep -q 'foo|dir'` are POSIX.
 */
export function looksLikeCmdCommand(command: string): boolean {
  const unquoted = stripQuotedSegments(command);
  return WINDOWS_PATH_RE.test(unquoted)
    || CMD_VARIABLE_RE.test(unquoted)
    || CMD_BUILTIN_RE.test(unquoted);
}

export function looksLikePosixAuthoredCommand(command: string): boolean {
  return POSIX_AUTHORED_RE.test(command);
}

/**
 * Per-command shell choice. Existing Windows-authored Verify fields keep
 * running through cmd, where their backslash paths and builtins already work;
 * everything else on a Git-for-Windows host runs through bash. POSIX hosts and
 * hosts without Git never change shell.
 */
export function shellForCommand(hostShell: VerificationShell, command: string): VerificationShell {
  if (hostShell.kind === "git-bash" && looksLikeCmdCommand(command)) return CMD_VERIFICATION_SHELL;
  return hostShell;
}

/** The shell that would run this Verify command on this host. */
export function verificationShellKind(command: string): VerificationShellKind {
  return shellForCommand(resolveVerificationShell(), command).kind;
}

function appendPathEntry(env: NodeJS.ProcessEnv, entry: string): void {
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") ?? "Path";
  const currentPath = env[pathKey] ?? "";
  const normalizedEntry = entry.replace(/[\\/]+$/, "").toLowerCase();
  const present = currentPath
    .split(delimiter)
    .some((part) => part.replace(/[\\/]+$/, "").toLowerCase() === normalizedEntry);
  if (!present) {
    env[pathKey] = [currentPath, entry].filter(Boolean).join(delimiter);
  }
}

// When targets use different discovery methods, return the highest-priority
// source. Precedence: explicit preference > task-plan > package-json >
// python-project. This avoids a misleading "mixed" label while still
// surfacing that at least one authoritative source was active.
function mergeDiscoverySource(
  sources: VerificationResult["discoverySource"][],
): VerificationResult["discoverySource"] {
  if (sources.length === 0) return "none";
  const first = sources[0];
  if (sources.every((source) => source === first)) return first;
  const precedence: VerificationResult["discoverySource"][] = [
    "preference",
    "task-plan",
    "package-json",
    "python-project",
    "node-test-file",
    "task-plan-prose",
    "task-plan-unsafe",
  ];
  for (const source of precedence) {
    if (sources.includes(source)) return source;
  }
  return "none";
}

function isSpawnTimeout(
  result: { signal: NodeJS.Signals | null },
  error: NodeJS.ErrnoException & { killed?: boolean },
): boolean {
  if (error.code === "ETIMEDOUT") return true;
  if (error.killed && (result.signal === "SIGTERM" || result.signal === "SIGKILL")) return true;
  return /etimedout|timed out/i.test(error.message);
}

function isCommandNotFound(error: NodeJS.ErrnoException): boolean {
  if (error.code === "ENOENT") return true;
  return /enoent|not found/i.test(error.message);
}

function isShellCommandNotFound(exitCode: number, stderr: string): boolean {
  return exitCode === 127
    || /command not found/i.test(stderr)
    || /is not recognized as an internal or external command/i.test(stderr);
}

function isShellParseFailure(exitCode: number, stdout: string, stderr: string): boolean {
  if (exitCode !== 1 || stdout.trim() !== "") return false;
  return /unterminated string constant/i.test(stderr)
    || /syntax error: unterminated quoted string/i.test(stderr)
    || /unexpected eof while looking for matching/i.test(stderr)
    || /syntax error near unexpected token/i.test(stderr)
    || /was unexpected at this time/i.test(stderr);
}

/** How one verify command's process ended, in the shape `spawnSync` reports it. */
interface VerificationSpawnResult {
  status: number | null;
  signal: NodeJS.Signals | null;
  error?: Error;
}

/**
 * Run one verify command to completion without holding the event loop.
 *
 * A project's verify command is its test suite and can run for minutes. Under
 * `spawnSync` the TUI could not paint, take input or honor Escape for that
 * whole time, and session heartbeats stopped.
 */
async function spawnVerificationCommand(
  bin: string,
  args: string[],
  options: {
    cwd: string;
    env: NodeJS.ProcessEnv;
    stdio: ["ignore", number, number];
    timeout: number;
    windowsVerbatimArguments: boolean;
  },
): Promise<VerificationSpawnResult> {
  // Import at execution time so planning and legacy import do not load MCP stdio.
  const { killProcessTree } = await import("@gsd/pi-coding-agent");
  return new Promise((resolve) => {
    const { timeout, ...spawnOptions } = options;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(bin, args, spawnOptions);
    } catch (error) {
      resolve({ status: null, signal: null, error: error as Error });
      return;
    }

    let timedOut = false;
    let settled = false;
    // As with spawnSync, a timeout of 0 means no limit.
    const timer = timeout > 0 ? setTimeout(() => {
      timedOut = true;
      // The command runs under a shell: take its children down with it, or a
      // timed-out test runner keeps going (and on Windows keeps the output
      // files open) after the gate has moved on.
      if (child.pid != null) killProcessTree(child.pid);
      else child.kill();
    }, timeout) : undefined;
    const settle = (result: VerificationSpawnResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    child.once("error", (error) => settle({ status: null, signal: null, error }));
    child.once("exit", (status, signal) => {
      if (!timedOut) {
        settle({ status, signal });
        return;
      }
      settle({
        status,
        signal,
        error: Object.assign(new Error(`spawn ${bin} ETIMEDOUT`), { code: "ETIMEDOUT" }),
      });
    });
  });
}

/** The check of a command that was not run because of an interpreter path; rethrows any other error. */
function interpreterPathCheck(command: string, error: unknown): VerificationCheck {
  if (!(error instanceof InterpreterPathError)) throw error;
  return { command, exitCode: 126, stdout: "", stderr: error.message, durationMs: 0, failureClass: "interpreter-path" };
}

/**
 * Run the verification gate: discover commands, execute each as a child
 * process, and return a structured result.
 *
 * - All commands run sequentially regardless of individual pass/fail.
 * - The event loop stays free while a command runs.
 * - `passed` is true when every command exits 0 (or no commands are discovered).
 * - stdout/stderr per command are truncated to 10 KB.
 * - Throws `ProjectYesMissingError` when commands exist and the project has no yes.
 */
export async function runVerificationGate(options: RunVerificationGateOptions): Promise<VerificationResult> {
  const timestamp = Date.now();

  if (options.taskPlanVerify) {
    try {
      assertPlannedInterpreterPaths(options.taskPlanVerify, verificationShellKind);
    } catch (error) {
      const check = interpreterPathCheck(options.taskPlanVerify.trim(), error);
      return { passed: false, checks: [check], discoverySource: "task-plan", timestamp };
    }
  }

  const { commands, source } = discoverCommands({
    preferenceCommands: options.preferenceCommands,
    taskPlanVerify: options.taskPlanVerify,
    ...(options.taskEvidence ? { taskEvidence: options.taskEvidence } : {}),
    cwd: options.cwd,
  });

  if (commands.length === 0) {
    // A prose Verify is proven by the host-recorded runs of the claimed
    // commands. They are the checks of this result; with none, the result has
    // no check and the verdict policy does not pass it.
    const recorded = source === "task-plan-prose" && hasQualifyingTaskEvidence(options.taskEvidence)
      ? options.taskEvidence ?? []
      : [];
    return {
      passed: true,
      checks: recorded.map((record) => ({
        command: record.command,
        exitCode: record.exitCode,
        stdout: "",
        stderr: "",
        durationMs: record.durationMs ?? 0,
      })),
      discoverySource: source,
      timestamp,
    };
  }

  requireProjectYes(options.projectFolder);

  if (options.reuseExecRuns) {
    const reused = tryReuseExecRuns(commands, options.reuseExecRuns, options.cwd, options.commandTimeoutMs, source);
    if (reused) {
      process.stderr.write(
        `verification-gate: reusing ${reused.checks.length} recorded exec run(s) for this verification: `
        + reused.checks.map((check) => `${check.command} (run ${check.reusedRun?.runId})`).join(", ")
        + "\n",
      );
      return reused;
    }
    process.stderr.write(
      "verification-gate: no recorded exec run matches this gate's invocation for every command; running the verification\n",
    );
  }

  const checks: VerificationCheck[] = [];
  const childEnv = verificationChildEnvironment(options.cwd);
  const hostShell = resolveVerificationShell(childEnv);

  for (const command of commands) {
    const start = Date.now();
    // One canonical invocation on a POSIX host (#2982): the spawn below uses
    // exactly what verificationCommandInvocation computes, so a contract
    // digest can never drift from what the gate actually runs.
    let posixInvocation: VerificationCommandInvocation | null;
    try {
      posixInvocation = hostShell.kind === "posix"
        ? verificationCommandInvocation(command, options.cwd)
        : null;
    } catch (error) {
      checks.push(interpreterPathCheck(command, error));
      continue;
    }
    const authoredCommand = posixInvocation?.rewrittenCommand ?? rewriteCommandWithRtk(command);
    if (hostShell.kind === "cmd" && !looksLikeCmdCommand(authoredCommand) && looksLikePosixAuthoredCommand(authoredCommand)) {
      checks.push({
        command: authoredCommand,
        exitCode: 127,
        stdout: "",
        stderr: "Verify command requires a POSIX shell, but this Windows host does not have Git Bash available. Install Git for Windows or rewrite the command for cmd.exe.",
        durationMs: Date.now() - start,
        failureClass: "command-not-found",
      });
      continue;
    }
    // Route on the authored text, then format the injected venv interpreter
    // for that shell — a native `D:\...\python.exe` must not drag a POSIX
    // `python -c '...'` check onto cmd, where its quotes would be literal.
    const shell = shellForCommand(hostShell, authoredCommand);
    let pythonNormalized: string;
    try {
      pythonNormalized = posixInvocation?.rewrittenCommand ?? normalizePythonCommand(
        authoredCommand,
        options.cwd,
        shell.kind === "git-bash" ? "posix" : "native",
      );
    } catch (error) {
      checks.push(interpreterPathCheck(authoredCommand, error));
      continue;
    }
    // The `.\app\pnpm.cmd` rewrite is cmd-only; bash runs `app/pnpm.cmd` as is.
    const rewrittenCommand = shell.kind === "cmd"
      ? normalizeWindowsPackageManagerCommand(pythonNormalized)
      : pythonNormalized;
    const outputDir = mkdtempSync(join(tmpdir(), "gsd-verification-"));
    // Git Bash runs authored Verify text from a temp script file so the
    // selected absolute bash.exe executes the command as a script file in its
    // own process, without re-resolving bash by name or re-parsing via eval.
    const shellArgs = shell.kind === "git-bash"
      ? (() => {
          const commandPath = join(outputDir, "verify.sh");
          writeFileSync(commandPath, `set -o pipefail\n${rewrittenCommand}\n`, "utf-8");
          return [commandPath];
        })()
      // On a POSIX host the canonical invocation's argv is the spawn's argv
      // (#2982); otherwise build the shell's own args.
      : posixInvocation?.args
        // Pass the command string as an argument to the shell explicitly
        // to avoid Node.js DEP0190 (spawnSync with shell: true and no args).
        ?? shell.argsFor(rewrittenCommand);
    const stdoutPath = join(outputDir, "stdout");
    const stderrPath = join(outputDir, "stderr");
    // Match the sandbox's private capture descriptors so permission-sensitive
    // Verify commands behave identically on a fresh run and a reusable run.
    const stdoutFd = openSync(stdoutPath, "w", 0o600);
    const stderrFd = openSync(stderrPath, "w", 0o600);
    let result: VerificationSpawnResult;
    let stdout: string;
    let capturedStderr: string;
    try {
      result = await spawnVerificationCommand(shell.bin, shellArgs, {
        cwd: options.cwd,
        env: childEnv,
        stdio: ["ignore", stdoutFd, stderrFd],
        timeout: options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
        // cmd re-parses its command line itself; Node's quoting would mangle
        // nested quotes (#1940). bash.exe follows the MSVCRT argv rules Node
        // emits, so it needs the default quoting.
        windowsVerbatimArguments: shell.kind === "cmd",
      });
      stdout = readBoundedCommandOutput(stdoutPath);
      capturedStderr = readBoundedCommandOutput(stderrPath);
    } finally {
      closeSync(stdoutFd);
      closeSync(stderrFd);
      rmSync(outputDir, { recursive: true, force: true });
    }
    const durationMs = Date.now() - start;

    let exitCode: number;
    let stderr: string;

    let failureClass: VerificationCheck["failureClass"];
    if (result.error) {
      const spawnError = result.error as NodeJS.ErrnoException & { killed?: boolean };
      if (isSpawnTimeout(result, spawnError)) {
        const limitMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
        exitCode = 124;
        failureClass = "timeout";
        stderr = truncate(
          `${capturedStderr}\ntimed out after ${limitMs}ms. Raise verification_timeout_ms if this command is expected to run longer.`.trim(),
          MAX_OUTPUT_BYTES,
        );
      } else if (isCommandNotFound(spawnError)) {
        exitCode = 127;
        failureClass = "command-not-found";
        stderr = truncate(
          capturedStderr + "\n" + spawnError.message,
          MAX_OUTPUT_BYTES,
        );
      } else {
        exitCode = result.status ?? 1;
        stderr = truncate(
          capturedStderr + "\n" + spawnError.message,
          MAX_OUTPUT_BYTES,
        );
      }
    } else {
      // status is null when killed by signal — treat as failure
      exitCode = result.status ?? 1;
      stderr = capturedStderr;
      if (isShellCommandNotFound(exitCode, stderr)) {
        failureClass = "command-not-found";
      }
    }

    if (!failureClass && isShellParseFailure(exitCode, stdout, stderr)) {
      failureClass = "shell-parse";
    }

    const warning = countSearchWarning(command, exitCode);

    checks.push({
      command,
      exitCode,
      stdout,
      stderr: truncate(appendStderrWarning(stderr, warning), MAX_OUTPUT_BYTES),
      durationMs,
      ...(failureClass ? { failureClass } : {}),
    });
  }

  return {
    passed: checks.every(c => c.exitCode === 0),
    checks,
    discoverySource: source,
    timestamp,
  };
}

export async function runVerificationGateForTargets(options: {
  targets: VerificationTarget[];
  projectFolder: string;
  preferenceCommands?: string[];
  taskPlanVerify?: string;
  /** Structured task-specific evidence supplied at completion (#1591). */
  taskEvidence?: TaskVerificationEvidence[];
  commandTimeoutMs?: number;
}): Promise<VerificationResult> {
  const timestamp = Date.now();
  if (options.targets.length === 0) {
    return {
      passed: true,
      checks: [],
      discoverySource: "none",
      timestamp,
    };
  }

  const checks: VerificationCheck[] = [];
  const sources: VerificationResult["discoverySource"][] = [];
  let passed = true;

  for (const target of options.targets) {
    const result = await runVerificationGate({
      cwd: target.cwd,
      projectFolder: options.projectFolder,
      preferenceCommands: options.preferenceCommands ?? target.preferenceCommands,
      taskPlanVerify: options.taskPlanVerify,
      ...(options.taskEvidence ? { taskEvidence: options.taskEvidence } : {}),
      commandTimeoutMs: options.commandTimeoutMs,
    });
    passed = passed && result.passed;
    sources.push(result.discoverySource);
    for (const check of result.checks) {
      checks.push({
        ...check,
        command: target.id === "project" ? check.command : `[${target.id}] ${check.command}`,
      });
    }
  }

  return {
    passed,
    checks,
    discoverySource: mergeDiscoverySource(sources),
    timestamp,
  };
}

// ─── Runtime Error Capture ──────────────────────────────────────────────────

/** Maximum characters of browser console text to retain per entry. */
const MAX_BROWSER_TEXT_CHARS = 500;

/** Fatal signals that indicate a crash regardless of other status fields. */
const FATAL_SIGNALS = new Set(["SIGABRT", "SIGSEGV", "SIGBUS"]);

/**
 * Injectable dependencies for captureRuntimeErrors.
 * When omitted the function uses dynamic import() to access
 * bg-shell's processes Map and browser-tools' getConsoleLogs().
 * Provide overrides in tests to avoid module mocking.
 */
export interface CaptureRuntimeErrorsOptions {
  getProcesses?: () => Map<string, unknown>;
  getConsoleLogs?: () => Array<{ type: string; text: string; timestamp: number; url: string }>;
  /** bg_shell job records that had ended before the Attempt was claimed. Their crash does not block. */
  endedBeforeAttempt?: WeakSet<object>;
}

/**
 * Scan bg-shell processes and browser console logs for runtime errors.
 *
 * Severity classification follows D004:
 *   - bg-shell status "crashed" → blocking crash
 *   - bg-shell !alive && exitCode !== 0 && exitCode !== null → blocking crash
 *   - bg-shell signal SIGABRT/SIGSEGV/SIGBUS → blocking crash
 *   - Browser console error with "Unhandled"/"UnhandledRejection" → blocking crash
 *   - Browser console error (general) → non-blocking error
 *   - Browser console warning with deprecation text → non-blocking warning
 *   - bg-shell alive process with recentErrors → non-blocking error
 *   - bg-shell crash of a job in `endedBeforeAttempt` → non-blocking crash
 *
 * Returns RuntimeError[] — empty when both sources are unavailable.
 */
export async function captureRuntimeErrors(
  options?: CaptureRuntimeErrorsOptions,
): Promise<RuntimeError[]> {
  const errors: RuntimeError[] = [];

  // ── bg-shell scan ─────────────────────────────────────────────────────
  try {
    let processes: Map<string, unknown>;
    if (options?.getProcesses) {
      processes = options.getProcesses();
    } else {
      const mod = await import("../bg-shell/process-manager.js");
      processes = mod.processes;
    }

    for (const [id, raw] of processes) {
      const proc = raw as {
        id: string;
        label?: string;
        status?: string;
        alive?: boolean;
        exitCode?: number | null;
        signal?: string | null;
        recentErrors?: string[];
      };

      const name = proc.label || proc.id || id;
      const blocking = !options?.endedBeforeAttempt?.has(proc);

      // Check for fatal signal first (applies regardless of alive/status)
      if (proc.signal && FATAL_SIGNALS.has(proc.signal)) {
        errors.push({
          source: "bg-shell",
          severity: "crash",
          message: buildBgShellMessage(name, proc.exitCode, proc.signal, proc.recentErrors),
          blocking,
        });
        continue;
      }

      // Crashed status
      if (proc.status === "crashed") {
        errors.push({
          source: "bg-shell",
          severity: "crash",
          message: buildBgShellMessage(name, proc.exitCode, proc.signal, proc.recentErrors),
          blocking,
        });
        continue;
      }

      // Non-zero exit on dead process
      if (
        !proc.alive &&
        proc.exitCode !== 0 &&
        proc.exitCode !== null &&
        proc.exitCode !== undefined
      ) {
        errors.push({
          source: "bg-shell",
          severity: "crash",
          message: buildBgShellMessage(name, proc.exitCode, proc.signal, proc.recentErrors),
          blocking,
        });
        continue;
      }

      // Alive process with recent errors — non-blocking
      if (proc.alive && proc.recentErrors && proc.recentErrors.length > 0) {
        const snippet = proc.recentErrors.slice(0, 3).join("; ");
        errors.push({
          source: "bg-shell",
          severity: "error",
          message: `[${name}] recent errors: ${snippet}`,
          blocking: false,
        });
      }
    }
  } catch {
    // bg-shell not available — skip silently
  }

  // ── browser console scan ──────────────────────────────────────────────
  try {
    let logs: Array<{ type: string; text: string; timestamp: number; url: string }>;
    if (options?.getConsoleLogs) {
      logs = options.getConsoleLogs();
    } else {
      const mod = await import("../browser-tools/state.js");
      logs = mod.getConsoleLogs();
    }

    for (const entry of logs) {
      const text =
        entry.text.length > MAX_BROWSER_TEXT_CHARS
          ? entry.text.slice(0, MAX_BROWSER_TEXT_CHARS) + "…[truncated]"
          : entry.text;

      if (entry.type === "error") {
        // Unhandled rejection / unhandled error → blocking crash
        if (/unhandled/i.test(entry.text)) {
          errors.push({
            source: "browser",
            severity: "crash",
            message: text,
            blocking: true,
          });
        } else {
          // General console.error → non-blocking error
          errors.push({
            source: "browser",
            severity: "error",
            message: text,
            blocking: false,
          });
        }
      } else if (entry.type === "warning" && /deprecated/i.test(entry.text)) {
        // Deprecation warning → non-blocking warning
        errors.push({
          source: "browser",
          severity: "warning",
          message: text,
          blocking: false,
        });
      }
      // Non-deprecation warnings are intentionally ignored
    }
  } catch {
    // browser-tools not available — skip silently
  }

  return errors;
}

/** Build a human-readable message for a bg-shell process error. */
function buildBgShellMessage(
  name: string,
  exitCode: number | null | undefined,
  signal: string | null | undefined,
  recentErrors: string[] | undefined,
): string {
  const parts: string[] = [`[${name}]`];
  if (signal) parts.push(`signal=${signal}`);
  if (exitCode !== null && exitCode !== undefined) parts.push(`exitCode=${exitCode}`);
  if (recentErrors && recentErrors.length > 0) {
    const snippet = recentErrors.slice(0, 3).join("; ");
    parts.push(`errors: ${snippet}`);
  }
  return parts.join(" ");
}

// ─── Dependency Audit ───────────────────────────────────────────────────────

/** Top-level dependency files that trigger an audit when changed. */
const DEPENDENCY_FILES = new Set([
  "package.json",
  "package-lock.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  "bun.lockb",
]);

/**
 * Injectable dependencies for runDependencyAudit (D023 pattern).
 * When omitted the function uses real git/npm via spawnSync.
 * Provide overrides in tests to avoid real git repos and npm registries.
 */
export interface DependencyAuditOptions {
  gitDiff?: (cwd: string) => string[];
  npmAudit?: (cwd: string) => { stdout: string; exitCode: number };
}

/**
 * Default gitDiff: runs `git diff --name-only HEAD` and returns file paths.
 * Returns empty array on any failure (non-git dir, git not found, etc.).
 */
function defaultGitDiff(cwd: string): string[] {
  try {
    const result = spawnSync("git", ["diff", "--name-only", "HEAD"], {
      cwd,
      env: userCommandEnv(),
      encoding: "utf-8",
      timeout: 10_000,
    });
    if (result.status !== 0 || !result.stdout) return [];
    return result.stdout.trim().split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Default npmAudit: runs `npm audit --audit-level=moderate --json`.
 * Returns { stdout, exitCode }. Non-zero exit is expected when vulnerabilities exist.
 */
function defaultNpmAudit(cwd: string): { stdout: string; exitCode: number } {
  const result = spawnSync("npm", ["audit", "--audit-level=moderate", "--json"], {
    cwd,
    encoding: "utf-8",
    timeout: 60_000,
  });
  return {
    stdout: result.stdout ?? "",
    exitCode: result.status ?? 1,
  };
}

/**
 * Detect dependency file changes and run npm audit if changes are found.
 *
 * - Calls gitDiff to get changed files, checks if any are top-level dependency files
 * - If no dependency files changed, returns []
 * - Runs npmAudit and parses JSON output into AuditWarning[]
 * - Never throws — all errors return []
 * - Non-zero npm audit exit code is expected (vulnerabilities found), not an error
 */
export function runDependencyAudit(
  cwd: string,
  projectFolder: string,
  options?: DependencyAuditOptions,
): AuditWarning[] {
  // npm runs in the project folder, so this check needs the yes for the project.
  if (!mayRunProjectCommands(projectFolder)) return [];
  try {
    const gitDiff = options?.gitDiff ?? defaultGitDiff;
    const npmAudit = options?.npmAudit ?? defaultNpmAudit;

    // Get changed files and check for top-level dependency file matches
    const changedFiles = gitDiff(cwd);
    const hasDependencyChange = changedFiles.some((filePath) => {
      const name = basename(filePath);
      // Only match top-level files: the path must equal just the filename
      // (no directory separators) to be considered top-level
      return DEPENDENCY_FILES.has(name) && filePath === name;
    });

    if (!hasDependencyChange) return [];

    // Run npm audit
    const auditResult = npmAudit(cwd);

    // Parse JSON output — npm audit exits non-zero when vulnerabilities exist
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(auditResult.stdout);
    } catch {
      return [];
    }

    // Extract vulnerabilities from the parsed output
    const vulnerabilities = parsed.vulnerabilities;
    if (!vulnerabilities || typeof vulnerabilities !== "object") return [];

    const warnings: AuditWarning[] = [];
    for (const [name, raw] of Object.entries(vulnerabilities as Record<string, unknown>)) {
      const vuln = raw as {
        severity?: string;
        fixAvailable?: boolean;
        via?: unknown[];
      };
      if (!vuln || typeof vuln !== "object") continue;

      const severity = vuln.severity;
      if (
        severity !== "low" &&
        severity !== "moderate" &&
        severity !== "high" &&
        severity !== "critical"
      ) {
        continue;
      }

      // Find the first `via` entry that's an object (not a string reference)
      let title = name;
      let url = "";
      if (Array.isArray(vuln.via)) {
        for (const entry of vuln.via) {
          if (entry && typeof entry === "object" && !Array.isArray(entry)) {
            const obj = entry as { title?: string; url?: string };
            if (obj.title) title = obj.title;
            if (obj.url) url = obj.url;
            break;
          }
        }
      }

      warnings.push({
        name,
        severity: severity as AuditWarning["severity"],
        title,
        url,
        fixAvailable: vuln.fixAvailable === true,
      });
    }

    return warnings;
  } catch {
    return [];
  }
}
