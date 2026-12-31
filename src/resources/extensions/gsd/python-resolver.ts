/**
 * Cross-platform Python interpreter resolver.
 *
 * Provides utilities to detect the available Python interpreter on the current
 * system and to normalize shell commands that reference `python`/`python3` so
 * that they use whichever interpreter is actually installed.
 *
 * On Windows the canonical names differ (`py -3`, `python`, `python3`), so
 * hard-coded `python3` invocations fail with exit 127. This module detects the
 * working interpreter once (cached for the process lifetime) and rewrites
 * commands accordingly.
 *
 * @module python-resolver
 */

import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";

/** Cached result of `detectPythonExecutable` keyed by cwd + VIRTUAL_ENV. */
const detectCache = new Map<string, string | null>();

export function venvPythonCandidates(venvRoot: string, platform: string = process.platform): string[] {
  return platform === "win32"
    ? [join(venvRoot, "Scripts", "python.exe"), join(venvRoot, "Scripts", "python3.exe")]
    : [join(venvRoot, "bin", "python"), join(venvRoot, "bin", "python3")];
}

function firstExisting(paths: string[]): string | null {
  return paths.find((path) => existsSync(path)) ?? null;
}

/** Project-local or active-env interpreter path, or null when no venv applies. */
export function resolveVenvInterpreter(
  cwd?: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
): string | null {
  const active = env.VIRTUAL_ENV?.trim();
  if (active) {
    const fromEnv = firstExisting(venvPythonCandidates(active, platform));
    if (fromEnv) return fromEnv;
  }
  if (!cwd) return null;
  for (const name of [".venv", "venv"]) {
    const found = firstExisting(venvPythonCandidates(join(cwd, name), platform));
    if (found) return found;
  }
  return null;
}

/**
 * Path separator style for an injected interpreter path. `posix` emits
 * forward slashes so a Windows venv path survives bash's backslash escaping
 * (`D:/proj/.venv/Scripts/python.exe`); both cmd and bash accept that form.
 */
export type InterpreterPathStyle = "native" | "posix";

export function formatPythonInvocation(executable: string, pathStyle: InterpreterPathStyle = "native"): string {
  if (executable === "py -3") return executable;
  const path = pathStyle === "posix" ? executable.replaceAll("\\", "/") : executable;
  return /[\s"]/.test(path) ? JSON.stringify(path) : path;
}

/** The shells GSD runs Verify commands with. Git Bash reads a line like a POSIX shell. */
type CommandShell = "posix" | "git-bash" | "cmd";

/** Thrown when an interpreter path is not plain text for the shell that would read it. */
export class InterpreterPathError extends Error {}

// A path that a POSIX shell reads as one plain word: no blank, control or shell character, no brace
// list, and no "=" in a relative path, which could be an assignment.
const POSIX_WORD_RE = /^(?!.*\{.*(?:,|\.\.))(?:(?:[A-Za-z]:)?\/|(?!.*=)[\p{L}\p{N}._])[^\x00-\x20\x7f"$&'()*;<>?[\\`|]*$/su;
// Text in double quotes without "$", "`" or a control character. A backslash is plain only as part
// of `\\` or `\"`; Git Bash also gets hand-written Windows paths, where `\p` stays `\p`.
const POSIX_QUOTED_RE = /^"(?:[^\x00-\x1f\x7f"\\$`]|\\["\\])*"$/u;
const GIT_BASH_QUOTED_RE = /^"(?:[^\x00-\x1f\x7f"\\$`]|\\[^\x00-\x1f$`])*"$/u;
// cmd has its own special characters, so only characters known to be plain are listed. A brace list
// is plain here; a POSIX shell that runs the same text is asked with its own rule.
const CMD_WORD_RE = /^[\p{L}\p{Nd}\\/._][\p{L}\p{M}\p{Nd}\\/:._+~@#$[\]'{}-]*$/u;
const CMD_QUOTED_RE = /^"[^\x00-\x1f\x7f"%!]*"$/u;
const CMD_UNQUOTED_END_RE = /^[^"^]*(?:"[^"]*"[^"^]*)*$/;

// The next piece of a POSIX command, outside and inside double quotes. A quote sign that is a piece of its own is not closed.
const COMMAND_PIECE_RE = /\\[^]|\$'(?:[^'\\]|\\[^'])*'|\$'|'[^']*'|`(?:[^`\\]|\\[^])*`|\$[{(]|<<<|case\b|[^]/y;
const QUOTED_PIECE_RE = /\\[^]|`(?:[^`\\]|\\[^])*`|\$[{(]|[^]/y;
const HERE_DOCUMENT_RE = /<(-?)[ \t]*(?:\\([\w.-]+)|'([^'\n]*)'|"([^"\n\\$`]*)"|([\w.-]+))(?=[\s;&|()<>]|$)/y;

function matchAt(pattern: RegExp, text: string, index: number): RegExpExecArray | null {
  pattern.lastIndex = index;
  return pattern.exec(text);
}

/**
 * True when a POSIX shell that has read `before` reads the next text as part of
 * a command: every quote, `${…}` and here-document before it is closed. An open
 * `$(` or backquote starts a command of its own. An open single quote is read
 * as a script, such as `sh -c 'cd app && …'`, when `text` does not close it.
 */
function readsAsCommand(before: string, text: string): boolean {
  const open: string[] = [];
  const documents: { end: string; tabs: boolean; literal: boolean }[] = [];
  // bash can expand a brace list in "$(…)" and "`…`" before it reads the quotes in them.
  const braceList = () => open.includes("\"") && /\{.*(?:,|\.\.)/s.test(text);
  let wordStart = true;
  for (let i = 0; i < before.length;) {
    const place = open.at(-1);
    const piece = matchAt(place === "\"" ? QUOTED_PIECE_RE : COMMAND_PIECE_RE, before, i)![0];
    i += piece.length;
    if (piece === "$'" || piece === "\\") return false;
    if (piece === "`") {
      // A backslash has an extra meaning here.
      return !braceList() && !text.includes("\\") && !before.includes("\\", i) && readsAsCommand(before.slice(i), text);
    }
    if (piece === "\"") {
      if (place === "\"") open.pop();
      else open.push("\"");
    } else if (piece === "${") open.push("}");
    else if (piece === "$(") open.push(")");
    else if (place === "}") {
      if (piece === "}") open.pop();
      // Shells differ in how they read a single quote here when the whole is in double quotes.
      else if (piece === "'" || (piece.endsWith("'") && open.includes("\""))) return false;
    } else if (place !== "\"") {
      const nested = open.includes("\"") || open.includes("}");
      if (piece === "'") return !braceList() && !text.includes("'") && readsAsCommand(before.slice(i), text);
      if (piece === "(") open.push(")");
      else if (piece === ")" && place === ")") open.pop();
      else if (piece === "case" && wordStart && nested) return false;
      else if (piece === "#" && wordStart) {
        if (nested) return false;
        const lineEnd = before.indexOf("\n", i);
        i = lineEnd === -1 ? before.length : lineEnd;
      } else if (piece === "<" && before[i] === "<") {
        const match = matchAt(HERE_DOCUMENT_RE, before, i);
        if (!match || nested) return false;
        i += match[0].length;
        documents.push({ end: match[2] ?? match[3] ?? match[4] ?? match[5]!, tabs: match[1] !== "", literal: match[5] === undefined });
      } else if (piece === "\n") {
        for (const { end, tabs, literal } of documents.splice(0)) {
          for (let line: string | undefined; line !== end;) {
            const lineEnd = before.indexOf("\n", i);
            if (lineEnd === -1) return false;
            line = before.slice(i, lineEnd);
            if (!literal && line.endsWith("\\")) return false;
            if (tabs) line = line.replace(/^\t+/, "");
            i = lineEnd + 1;
          }
        }
      }
    }
    if (piece !== "\\\n") wordStart = /^(?:[\s;&|()<>]|\$\()$/.test(piece);
  }
  return open.at(-1) !== "\"" && open.at(-1) !== "}" && !braceList();
}

/**
 * The texts that can stand for an interpreter, in the order of choice: as
 * `formatPythonInvocation` writes it, then in double quotes. A backslash in a
 * POSIX path is not plain in quotes.
 */
function interpreterTexts(executable: string, pathStyle: InterpreterPathStyle = "native"): string[] {
  const usual = formatPythonInvocation(executable, pathStyle);
  return usual.startsWith("\"") || /^\/.*\\/s.test(usual) ? [usual] : [usual, JSON.stringify(usual)];
}

/**
 * True when `shell` reads `text`, an interpreter path unquoted or as a JSON
 * string, as exactly this path. `before` is the command text in front of it.
 */
function isPlainInterpreterText(text: string, before: string, shell: CommandShell): boolean {
  const quoted = text.startsWith("\"");
  if (shell === "cmd") {
    if (!quoted) return CMD_WORD_RE.test(text);
    // `cmd /s /c` removes the first and the last quote of a line that starts with one.
    const line = before.slice(before.lastIndexOf("\n") + 1).trimStart();
    return line !== "" && !line.startsWith("\"") && CMD_UNQUOTED_END_RE.test(line) && CMD_QUOTED_RE.test(text);
  }
  if (!quoted) return POSIX_WORD_RE.test(text);
  // With no other special character than a space, the text is plain inside other quotes too.
  if (POSIX_WORD_RE.test(text.slice(1, -1).replaceAll(" ", ""))) return true;
  return (shell === "git-bash" ? GIT_BASH_QUOTED_RE : POSIX_QUOTED_RE).test(text) && readsAsCommand(before, text);
}

/** The first text that is plain after each part of `before`, or null. cmd gets only the first form. */
function plainInterpreterText(
  texts: string[],
  before: string[],
  shellFor: (text: string) => CommandShell,
): string | null {
  return texts.find((text, index) => {
    const shell = shellFor(text);
    return (index === 0 || shell !== "cmd") && before.every((part) => isPlainInterpreterText(text, part, shell));
  }) ?? null;
}

/** Text for a message, with everything but plain visible characters escaped. */
function displayText(text: string): string {
  return text.replace(/[^\x20-\x7e\p{L}\p{M}\p{N}]/gu, (char) => `\\u{${char.codePointAt(0)!.toString(16)}}`);
}

/**
 * Put an interpreter in place of the tokens `pattern` finds. Every interpreter
 * path that GSD writes into a command goes through here or `interpreterInvocation`.
 */
function writeInterpreter(
  command: string,
  pattern: RegExp,
  texts: string[],
  shellOf: (command: string) => CommandShell,
  suffix = "",
): string {
  const before = [...command.matchAll(pattern)].map((match) => command.slice(0, match.index) + match[1]!);
  const write = (text: string) => command.replace(pattern, (_match, pre: string) => `${pre}${text}${suffix}`);
  const usual = write(texts[0]!);
  // A bare name such as `python3` or `py -3` is no path.
  if (before.length === 0 || !/[\\/]/.test(texts[0]!)) return usual;
  const text = plainInterpreterText(texts, before, (candidate) => shellOf(write(candidate)));
  if (text !== null) return write(text);
  throw new InterpreterPathError(
    `The path of this project's Python environment, ${displayText(texts.at(-1)!)}, has characters that GSD cannot put into this command. `
      + `Rename the folder, ${shellOf(usual) === "cmd" ? "install Git for Windows, " : ""}or write the Verify command without Python from this environment.`,
  );
}

/** The text for an interpreter at the start of a command, or null when it is not plain text there. */
export function interpreterInvocation(
  executable: string,
  shellOf: (command: string) => CommandShell = nativeShell,
): string | null {
  return plainInterpreterText(interpreterTexts(executable), [""], shellOf);
}

function nativeShell(): CommandShell {
  return process.platform === "win32" ? "cmd" : "posix";
}

const ABSOLUTE = String.raw`(?:/|[A-Za-z]:[\\/]|\\\\)`;
const INTERPRETER_END = String.raw`[\\/]+(?:bin|Scripts)[\\/]+python3?(?:\.exe)?`;
const QUOTED_INTERPRETER_RE = new RegExp(String.raw`"${ABSOLUTE}(?:[^"\\]|\\.)*?${INTERPRETER_END}"`, "g");
const INTERPRETER_WORD_RE = new RegExp(String.raw`(?<!\S)(?:[({!]*|\S*?(?:&&|\|\||;))(${ABSOLUTE}\S*?${INTERPRETER_END})(?!\S)`, "g");

/**
 * Check the absolute interpreter paths that a planned Verify text already
 * holds, whatever project or environment they come from. Throws when one is not
 * plain text for the shell that would read it.
 */
export function assertPlannedInterpreterPaths(
  verify: string,
  shellOf: (command: string) => CommandShell = nativeShell,
): void {
  const found = [
    ...[...verify.matchAll(QUOTED_INTERPRETER_RE)].map((match) => ({ text: match[0], index: match.index })),
    ...[...verify.matchAll(INTERPRETER_WORD_RE)].map((match) => ({ text: match[1]!, index: match.index + match[0].length - match[1]!.length })),
  ];
  for (const { text, index } of found) {
    const lineEnd = verify.indexOf("\n", index);
    const line = verify.slice(verify.lastIndexOf("\n", index) + 1, lineEnd === -1 ? undefined : lineEnd);
    if (isPlainInterpreterText(text, verify.slice(0, index), shellOf(line))) continue;
    throw new InterpreterPathError(
      `The Verify command holds the path of a Python environment, ${displayText(text)}, with characters that GSD cannot put into a command. `
        + "Plan Verify again with bare python or pytest.",
    );
  }
}

function detectCacheKey(cwd?: string, env: NodeJS.ProcessEnv = process.env): string {
  return `${cwd ?? ""}|${env.VIRTUAL_ENV ?? ""}`;
}

/**
 * Returns the first working Python invocation, or `null` if none is found.
 *
 * Probe order:
 * 1. `$VIRTUAL_ENV` interpreter, when set and present
 * 2. Project-local `.venv` then `venv` (POSIX `bin/`, Windows `Scripts/`)
 * 3. System fallback — Windows: `py -3` → `python` → `python3`;
 *    other platforms: `python3` → `python`
 *
 * The result is cached per cwd + VIRTUAL_ENV for the process lifetime.
 */
export function detectPythonExecutable(cwd?: string): string | null {
  const key = detectCacheKey(cwd);
  const hit = detectCache.get(key);
  if (hit !== undefined) return hit;
  const venv = resolveVenvInterpreter(cwd);
  if (venv) {
    detectCache.set(key, venv);
    return venv;
  }
  const candidates: string[] = process.platform === "win32"
    ? ["py -3", "python", "python3"]
    : ["python3", "python"];
  for (const candidate of candidates) {
    const [bin, ...args] = candidate.split(" ");
    const r = spawnSync(bin, [...args, "--version"], { stdio: "ignore" });
    if (!r.error && r.status === 0) {
      detectCache.set(key, candidate);
      return candidate;
    }
  }
  detectCache.set(key, null);
  return null;
}

/**
 * Rewrites a shell command string so that leading `python`/`python3`/`py`
 * tokens at command boundaries are replaced with the interpreter returned by
 * `detectPythonExecutable`.
 *
 * Only tokens at command boundaries (start of string, or after `&&`, `||`,
 * `;`) are rewritten — mid-string occurrences (e.g. file paths containing
 * "python") are left intact.
 *
 * When no Python interpreter is detected, the command is returned unchanged so
 * that the caller receives a meaningful "command not found" error rather than a
 * silent no-op. Throws `InterpreterPathError` when the interpreter path is not
 * plain text for the shell.
 *
 * @param command - The shell command string to normalize.
 * @param cwd - Project root used for venv detection.
 * @param pathStyle - Separator style for an injected venv path; pass `posix`
 *   when the command will run under bash on Windows.
 * @returns The command with Python interpreter tokens rewritten, or the
 *   original command if no rewrite is needed.
 */
export function normalizePythonCommand(
  command: string,
  cwd?: string,
  pathStyle: InterpreterPathStyle = "native",
): string {
  const executable = detectPythonExecutable(cwd);
  if (!executable) return command;

  // Split on common shell separators to handle compound commands.
  // We reconstruct the string preserving the original separators.
  return writeInterpreter(
    command,
    /(^\s*|(?:&&|\|\||;)\s*)(?:python3?|py(?:\s+-\d+)?)(?=\s|$)/g,
    interpreterTexts(executable, pathStyle),
    pathStyle === "posix" ? () => "git-bash" : nativeShell,
  );
}

/**
 * Plan-time rewrite for venv projects: bare `pytest`/`python`/`python3` at
 * command boundaries become the venv interpreter. Fully-qualified commands
 * and projects without a venv are left unchanged. Throws
 * `InterpreterPathError` when an interpreter path, written here or already in
 * the command, is not plain text for the shell.
 */
export function normalizeVerifyCommandForVenv(
  command: string,
  cwd: string,
  shellOf: (command: string) => CommandShell = nativeShell,
): string {
  assertPlannedInterpreterPaths(command, shellOf);
  const venv = resolveVenvInterpreter(cwd);
  if (!venv) return command;
  const texts = interpreterTexts(venv);
  return writeInterpreter(
    writeInterpreter(command, /(^\s*|(?:&&|\|\||;)\s*)pytest(?=\s|$)/g, texts, shellOf, " -m pytest"),
    /(^\s*|(?:&&|\|\||;)\s*)(?:python3?|py(?:\s+-\d+)?)(?=\s|$)/g,
    texts,
    shellOf,
  );
}

export function venvBinDirectory(interpreterPath: string): string {
  return dirname(interpreterPath);
}
