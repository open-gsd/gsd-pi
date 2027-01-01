// GSD Exec Sandbox — tool-output sandboxing for sub-sessions.
//
// Runs a script in a subprocess and persists stdout/stderr to
// `.gsd/exec/<id>.{stdout,stderr,meta.json}`. Only a short digest is
// returned to the calling agent's context, keeping large outputs
// (e.g. Playwright snapshots, issue dumps) out of the window.
//
// Inspired by mksglu/context-mode (Elastic License 2.0). Independent
// implementation — no upstream code incorporated.

import { spawn } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { getShellConfig, killProcessTree, SHELL_COMMAND_ENV_VAR, SIGKILL_GRACE_MS, HARD_DEADLINE_MS } from "@gsd/pi-coding-agent";
import { DEFAULT_COMMAND_TIMEOUT_MS } from "./constants.js";
import { redactSecrets } from "./redact-secrets.js";
import { boundExecPreview } from "./exec-preview-bytes.js";

/**
 * Exact program/argv/environment a run should use instead of the shell plus
 * env allowlist (#2982). Only honored for the bash runtime; the caller bakes
 * the script into `args` (the verification gate's argv ends with the command).
 */
export interface ExecInvocationOverride {
  program: string;
  args: string[];
  env: NodeJS.ProcessEnv;
}

export interface ExecSandboxRequest {
  /** Interpreter to use. */
  runtime: "bash" | "node" | "python";
  /** Script body. Executed via the runtime's -c equivalent. */
  script: string;
  /** Optional purpose/label recorded in meta.json. */
  purpose?: string;
  /** Optional structured metadata recorded in meta.json. */
  metadata?: Record<string, unknown>;
  /** Per-invocation timeout in ms. Clamped to `clamp_timeout_ms`. */
  timeout_ms?: number;
  /** Run under this exact invocation instead of the shell + allowlist (#2982). */
  invocation?: ExecInvocationOverride;
}

/** Ephemeral native-only capture. Never included in persisted or model result details. */
export interface ExecLocalCapturedOutput {
  id: string;
  stdout: { text: string; truncated: boolean };
  stderr: { text: string; truncated: boolean };
}

export interface ExecSandboxOptions {
  /** Project root. stdout/stderr persist under `<baseDir>/.gsd/exec/`. */
  baseDir: string;
  /** Absolute upper bound for the timeout. */
  clamp_timeout_ms: number;
  /** Default timeout if request omits one. */
  default_timeout_ms: number;
  /** Cap on persisted stdout bytes. Further output is truncated with a marker. */
  stdout_cap_bytes: number;
  /** Cap on persisted stderr bytes. */
  stderr_cap_bytes: number;
  /** Number of trailing stdout chars returned as the digest. */
  digest_chars: number;
  /** Env var allowlist (case-sensitive). PATH/HOME always forwarded. */
  env_allowlist: readonly string[];
  /** Optional override of process.env for tests. */
  env?: NodeJS.ProcessEnv;
  /** Optional override for the current time (tests). */
  now?: () => Date;
  /** Optional override for id generation (tests). */
  generateId?: () => string;
  /** Optional append override for file-backed child-error tests. */
  append_file_sync?: typeof appendFileSync;
  /** Optional private scratch-directory factory for file-backed tests. */
  create_raw_scratch_dir?: () => string;
  /** Host-only callback for a bounded, already-redacted pipe capture. */
  onLocalPreview?: (captured: ExecLocalCapturedOutput) => void;
  /** Optional request cancellation signal. Aborting kills the child process tree. */
  signal?: AbortSignal;
  /**
   * Grace period (ms) between SIGTERM and SIGKILL on timeout.
   * Defaults to SIGKILL_GRACE_MS. Exposed as a test seam.
   */
  kill_grace_ms?: number;
  /**
   * Delay (ms) after a kill is initiated before the hard-deadline force-resolves
   * the promise (handles D-state / non-closing children).
   * Defaults to SIGKILL_GRACE_MS + HARD_DEADLINE_MS. Exposed as a test seam.
   */
  force_resolve_delay_ms?: number;
}

export interface ExecSandboxResult {
  id: string;
  runtime: ExecSandboxRequest["runtime"];
  exit_code: number | null;
  signal: NodeJS.Signals | null;
  timed_out: boolean;
  /** True when an external AbortSignal terminated the child process tree. */
  aborted?: boolean;
  /**
   * True when the result came from the hard-deadline force-resolve (a non-closing
   * D-state child that never emitted 'close') rather than an observed process exit.
   * In that case `signal` is the synthetic "SIGKILL" marker, not a delivered signal.
   */
  force_resolved: boolean;
  duration_ms: number;
  stdout_bytes: number;
  stderr_bytes: number;
  stdout_truncated: boolean;
  stderr_truncated: boolean;
  stdout_path: string;
  stderr_path: string;
  meta_path: string;
  digest: string;
  /**
   * Bounded, labeled tail of captured stderr, present only on failed
   * executions (nonzero/null exit, signal, timeout, or abort) that captured
   * stderr and whose digest does not already expose it (a plain failure with
   * empty stdout keeps its stderr-exposing marker instead of a duplicate
   * excerpt). Streams stay separate: the digest remains the stdout tail (or
   * its marker), this field carries the stderr diagnostics (issue #2927).
   */
  stderr_excerpt?: string;
  /**
   * True when the persisted output differs from what the child wrote —
   * redaction replaced secret-shaped text, or output over the verification
   * persistence cap was bounded (#2982). Such a run cannot prove byte parity
   * with what a fresh gate spawn would have captured, so it never reuses.
   */
  output_transformed?: boolean;
  /** The command ran, but its captured output/metadata could not be persisted. */
  run_not_recorded?: string;
}

const ALWAYS_FORWARD_ENV = ["PATH", "HOME"] as const;

/**
 * Output above this size is not scanned for redaction in full; it is bounded
 * with a marker instead (#2982). Both transforms make the run ineligible for
 * verification reuse.
 */
const VERIFICATION_OUTPUT_SCAN_LIMIT = 8 * 1024 * 1024;

/**
 * Read at most VERIFICATION_OUTPUT_SCAN_LIMIT bytes of a file without ever
 * allocating for its full size. `full` is false when the file was larger.
 */
function readBoundedFile(path: string): { data: Buffer; full: boolean } {
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    const capped = size > VERIFICATION_OUTPUT_SCAN_LIMIT;
    const buffer = Buffer.allocUnsafe(Math.min(size, VERIFICATION_OUTPUT_SCAN_LIMIT));
    let read = 0;
    while (read < buffer.length) {
      const bytesRead = readSync(fd, buffer, read, buffer.length - read, read);
      if (bytesRead <= 0) break;
      read += bytesRead;
    }
    return { data: buffer.subarray(0, read), full: !capped };
  } finally {
    closeSync(fd);
  }
}

// SIGKILL_GRACE_MS / HARD_DEADLINE_MS are imported from @gsd/pi-coding-agent
// (shell.ts) — the single source of truth for the graceful-kill timing ladder —
// so this sandbox can never drift from the canonical kill path it delegates to.

export const EXEC_DEFAULTS = {
  // Issue #2981: a verification command can legitimately run up to an hour
  // (the unit's auto_supervisor.hard_timeout_minutes is the real bound), and
  // host verification (verification_timeout_ms) has no cap — so the sandbox
  // ceiling must not be the thing that forbids what the gate allows.
  clampTimeoutMs: 3_600_000,
  defaultTimeoutMs: DEFAULT_COMMAND_TIMEOUT_MS,
  stdoutCapBytes: 1_048_576,
  stderrCapBytes: 262_144,
  digestChars: 300,
  envAllowlist: [
    "LANG",
    "LC_ALL",
    "TERM",
    "TZ",
    "SHELL",
    "USER",
    "LOGNAME",
    "TMPDIR",
    "NODE_OPTIONS",
    "NODE_PATH",
    "PYTHONPATH",
    "PYTHONIOENCODING",
  ] as const,
} as const;

function buildChildEnv(opts: ExecSandboxOptions): NodeJS.ProcessEnv {
  const source = opts.env ?? process.env;
  const out: NodeJS.ProcessEnv = {};
  const allowed = new Set<string>([...ALWAYS_FORWARD_ENV, ...opts.env_allowlist]);
  for (const key of allowed) {
    const value = source[key];
    if (typeof value === "string") out[key] = value;
  }
  return out;
}

function clampTimeout(request: ExecSandboxRequest, opts: ExecSandboxOptions): number {
  const requested = typeof request.timeout_ms === "number" && Number.isFinite(request.timeout_ms)
    ? Math.floor(request.timeout_ms)
    : opts.default_timeout_ms;
  if (requested < 1) return 1;
  if (requested > opts.clamp_timeout_ms) return opts.clamp_timeout_ms;
  return requested;
}

function resolveCommand(runtime: ExecSandboxRequest["runtime"]): { cmd: string; args: string[]; scriptInEnv?: boolean } {
  switch (runtime) {
    case "bash":
      try {
        const { shell, args, commandTransport } = getShellConfig();
        return { cmd: shell, args, scriptInEnv: commandTransport === "env" };
      } catch {
        return { cmd: "bash", args: ["-c"] };
      }
    case "node":
      return { cmd: process.execPath, args: ["-e"] };
    case "python":
      return { cmd: "python3", args: ["-c"] };
  }
}

function sanitizeBashScriptForWindows(script: string): string {
  if (process.platform !== "win32") return script;
  // Git Bash can materialize literal `nul` files for NUL redirects.
  return script.replace(/(\d*>>?) *\bNUL\b(?=\s|;|\||&|\)|$)/gi, "$1 /dev/null");
}

function tail(buf: Buffer, chars: number): string {
  if (chars <= 0) return "";
  const text = buf.toString("utf-8");
  return text.length <= chars ? text : text.slice(text.length - chars);
}

/**
 * Run a script in a subprocess, capture stdout/stderr to files under
 * `.gsd/exec/<id>.{stdout,stderr,meta.json}`, and return an `ExecSandboxResult`
 * containing the digest plus metadata.
 *
 * Errors from spawn failures resolve (not reject) with `exit_code=null`.
 * The function is pure with respect to its inputs — no global state beyond
 * filesystem writes under `baseDir`.
 */
export function runExecSandbox(
  request: ExecSandboxRequest,
  opts: ExecSandboxOptions,
): Promise<ExecSandboxResult> {
  return new Promise((resolveP) => {
    const id = (opts.generateId ?? defaultGenerateId)();
    const now = (opts.now ?? (() => new Date()))();
    const execDir = resolve(opts.baseDir, ".gsd", "exec");
    let runNotRecorded: string | undefined;
    try {
      if (!existsSync(execDir)) mkdirSync(execDir, { recursive: true });
    } catch (error) {
      runNotRecorded = recordingFailureReason(error);
    }
    const stdoutPath = resolve(execDir, `${id}.stdout`);
    const stderrPath = resolve(execDir, `${id}.stderr`);
    const metaPath = resolve(execDir, `${id}.meta.json`);

    const timeoutMs = clampTimeout(request, opts);
    const invocation = request.runtime === "bash" ? request.invocation : undefined;
    const { cmd, args, scriptInEnv } = invocation
      ? { cmd: invocation.program, args: invocation.args, scriptInEnv: false }
      : resolveCommand(request.runtime);
    const script = request.runtime === "bash" && !invocation
      ? sanitizeBashScriptForWindows(request.script)
      : request.script;
    const env = invocation ? invocation.env : buildChildEnv(opts);
    // A contract-bearing run matches the gate's spawn shape exactly — the
    // gate's spawnSync is not detached, so a command observing its session or
    // process group must see the same thing under both (#2982).
    const useProcessGroup = process.platform !== "win32" && invocation == null;

    const started = Date.now();
    let child;
    // A contract-bearing run (#2982) gets the gate's I/O shape: the child
    // writes the run's own output files directly, so the command observes
    // regular files for stdout/stderr exactly as it would under
    // runVerificationGate. The sandboxed run keeps its pipes and caps.
    const fileStdio = invocation != null;
    let fileStdioScratchDir: string | undefined;
    let fileStdioStdoutPath = stdoutPath;
    let fileStdioStderrPath = stderrPath;
    let fileStdioAppendFailed = false;
    let fileStdioErrorLine: Buffer | undefined;
    const cleanupFileStdioScratch = () => {
      if (!fileStdioScratchDir) return;
      try {
        rmSync(fileStdioScratchDir, { recursive: true, force: true });
        fileStdioScratchDir = undefined;
      } catch (error) {
        runNotRecorded ??= recordingFailureReason(error);
      }
    };
    let stdoutFd: number | null = null;
    let stderrFd: number | null = null;
    try {
      if (fileStdio) {
        fileStdioScratchDir = (opts.create_raw_scratch_dir ?? (() => mkdtempSync(join(tmpdir(), "gsd-exec-raw-"))))();
        fileStdioStdoutPath = join(fileStdioScratchDir, `${id}.stdout.raw`);
        fileStdioStderrPath = join(fileStdioScratchDir, `${id}.stderr.raw`);
        stdoutFd = openSync(fileStdioStdoutPath, "wx", 0o600);
        stderrFd = openSync(fileStdioStderrPath, "wx", 0o600);
        child = spawn(cmd, [...args], {
          cwd: opts.baseDir,
          env,
          stdio: ["ignore", stdoutFd, stderrFd],
          ...(useProcessGroup ? { detached: true } : {}),
        });
      } else {
        child = spawn(cmd, scriptInEnv ? [...args] : [...args, script], {
          cwd: opts.baseDir,
          env: scriptInEnv ? { ...env, [SHELL_COMMAND_ENV_VAR]: script } : env,
          stdio: ["ignore", "pipe", "pipe"],
          ...(useProcessGroup ? { detached: true } : {}),
        });
      }
    } catch (err) {
      if (stdoutFd != null) closeSync(stdoutFd);
      if (stderrFd != null) closeSync(stderrFd);
      cleanupFileStdioScratch();
      const duration = Date.now() - started;
      const message = err instanceof Error ? err.message : String(err);
      try {
        writeFileSync(stdoutPath, "");
        writeFileSync(stderrPath, `spawn error: ${message}\n`);
      } catch {
        // Preserve the spawn error result even when the evidence directory is unavailable.
      }
      const result: ExecSandboxResult = {
        id,
        runtime: request.runtime,
        exit_code: null,
        signal: null,
        timed_out: false,
        force_resolved: false,
        duration_ms: duration,
        stdout_bytes: 0,
        stderr_bytes: Buffer.byteLength(`spawn error: ${message}\n`),
        stdout_truncated: false,
        stderr_truncated: false,
        stdout_path: stdoutPath,
        stderr_path: stderrPath,
        meta_path: metaPath,
        digest: `[spawn error: ${message}]`,
      };
      try {
        writeMeta(metaPath, result, request, now);
      } catch {
        // The command did not start; its spawn error remains available in the returned digest.
      }
      resolveP(result);
      return;
    }

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;

    child.stdout?.on("data", (chunk: Buffer) => {
      const remaining = opts.stdout_cap_bytes - stdoutBytes;
      if (remaining <= 0) {
        stdoutTruncated = true;
        return;
      }
      if (chunk.length <= remaining) {
        stdoutChunks.push(chunk);
        stdoutBytes += chunk.length;
      } else {
        stdoutChunks.push(chunk.subarray(0, remaining));
        stdoutBytes += remaining;
        stdoutTruncated = true;
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      const remaining = opts.stderr_cap_bytes - stderrBytes;
      if (remaining <= 0) {
        stderrTruncated = true;
        return;
      }
      if (chunk.length <= remaining) {
        stderrChunks.push(chunk);
        stderrBytes += chunk.length;
      } else {
        stderrChunks.push(chunk.subarray(0, remaining));
        stderrBytes += remaining;
        stderrTruncated = true;
      }
    });

    const effectiveGraceMs = opts.kill_grace_ms ?? SIGKILL_GRACE_MS;
    const effectiveForceResolveDelay = opts.force_resolve_delay_ms ?? (effectiveGraceMs + HARD_DEADLINE_MS);

    let timedOut = false;
    let aborted = false;
    let settled = false;
    let killInitiated = false;
    let timer: NodeJS.Timeout | undefined;
    let forceResolveTimer: NodeJS.Timeout | undefined;
    let abortListener: (() => void) | undefined;

    const removeAbortListener = () => {
      if (opts.signal && abortListener) {
        opts.signal.removeEventListener("abort", abortListener);
        abortListener = undefined;
      }
    };

    const initiateKill = () => {
      if (killInitiated) return;
      killInitiated = true;
      // killProcessTree handles both platforms and kills the whole tree: on Unix
      // it signals the process group (SIGTERM -> grace -> SIGKILL); on Windows it
      // force-kills the tree via taskkill /F /T. Using child.kill("SIGTERM") here
      // would only terminate the direct child on Windows, orphaning grandchildren.
      if (child.pid == null) {
        child.kill("SIGTERM");
      } else if (process.platform !== "win32" || (child.exitCode === null && child.signalCode === null)) {
        // Not for an ended child on Windows: its number can already belong to another
        // process, and taskkill finds nothing through it anyway. On Unix the process
        // group still reaches what the child left running.
        killProcessTree(child.pid, { graceMs: effectiveGraceMs });
      }
      // Arm hard-deadline force-resolve in case child never closes (D-state).
      // The "SIGKILL" here is a synthetic marker (the process may not have actually
      // received it); force_resolved=true records that this was a deadline, not an exit.
      forceResolveTimer = setTimeout(() => {
        finalize(null, "SIGKILL", true);
      }, effectiveForceResolveDelay);
      forceResolveTimer.unref?.();
    };

    const finalize = (exitCode: number | null, signal: NodeJS.Signals | null, forceResolved = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(forceResolveTimer);
      removeAbortListener();
      const duration = Date.now() - started;
      let stdoutBuf: Buffer;
      let stderrBuf: Buffer;
      let stdoutBytesFinal: number;
      let stderrBytesFinal: number;
      let stdoutTruncatedFinal: boolean;
      let stderrTruncatedFinal: boolean;
      let outputTransformedFinal = false;
      if (fileStdio) {
        if (stdoutFd != null) closeSync(stdoutFd);
        if (stderrFd != null) closeSync(stderrFd);
        // Bounded, redact-then-persist processing of the gate-shaped output:
        // the child wrote raw bytes; what persists is redacted as any
        // gsd_exec output is, and output over the scan limit is bounded with
        // a marker. Any transform — redaction, bounding, invalid UTF-8 whose
        // decode/re-encode is not byte-stable, or a read/write error — sets
        // output_transformed: the run cannot prove byte parity with a fresh
        // capture and never reuses.
        let stdoutRaw: Buffer = Buffer.alloc(0);
        let stderrRaw: Buffer = Buffer.alloc(0);
        let withinLimit = true;
        try {
          const stdoutRead = readBoundedFile(fileStdioStdoutPath);
          const stderrRead = readBoundedFile(fileStdioStderrPath);
          stdoutRaw = stdoutRead.data;
          stderrRaw = stderrRead.data;
          withinLimit = stdoutRead.full && stderrRead.full;
        } catch (error) {
          // A missing or unreadable raw output file is itself a transform the
          // gate will refuse, and no raw artifact may be published.
          withinLimit = false;
          runNotRecorded ??= recordingFailureReason(error);
        }
        if (fileStdioErrorLine) {
          if (!stderrRaw.includes(fileStdioErrorLine)) {
            stderrRaw = Buffer.concat([stderrRaw, fileStdioErrorLine]);
          }
          outputTransformedFinal = true;
        }
        if (fileStdioAppendFailed) outputTransformedFinal = true;
        const stdoutText = withinLimit
          ? stdoutRaw.toString("utf-8")
          : stdoutRaw.toString("utf-8") + "\n[truncated: verification output cap reached]\n";
        const stderrText = withinLimit
          ? stderrRaw.toString("utf-8")
          : stderrRaw.toString("utf-8") + "\n[truncated: verification output cap reached]\n";
        const withheldOutput = "[output withheld: secret redaction failed]\n";
        let stdoutRedacted = withheldOutput;
        let stderrRedacted = withheldOutput;
        try {
          stdoutRedacted = redactSecrets(stdoutText);
          stderrRedacted = redactSecrets(stderrText);
        } catch {
          runNotRecorded ??= "secret redaction failed; output was withheld";
          outputTransformedFinal = true;
        }
        // A decode/re-encode that is not byte-stable (invalid UTF-8 expands to
        // replacement characters) changed what the child wrote.
        if (!Buffer.from(stdoutRedacted, "utf-8").equals(stdoutRaw)
          || !Buffer.from(stderrRedacted, "utf-8").equals(stderrRaw)) {
          outputTransformedFinal = true;
        }
        cleanupFileStdioScratch();
        if (runNotRecorded) outputTransformedFinal = true;
        try {
          writeFileSync(stdoutPath, stdoutRedacted);
          writeFileSync(stderrPath, stderrRedacted);
        } catch (error) {
          outputTransformedFinal = true;
          runNotRecorded ??= recordingFailureReason(error);
        }
        stdoutBuf = Buffer.from(stdoutRedacted, "utf-8");
        stderrBuf = Buffer.from(stderrRedacted, "utf-8");
        stdoutBytesFinal = stdoutBuf.length;
        stderrBytesFinal = stderrBuf.length;
        stdoutTruncatedFinal = false;
        stderrTruncatedFinal = false;
      } else {
        const stdoutRaw = Buffer.concat(stdoutChunks);
        const stderrRaw = Buffer.concat(stderrChunks);
        const stdoutSuffix = stdoutTruncated ? "\n[truncated: stdout cap reached]\n" : "";
        const stderrSuffix = stderrTruncated ? "\n[truncated: stderr cap reached]\n" : "";
        const withheldOutput = "[output withheld: secret redaction failed]\n";
        const stdoutRawText = stdoutRaw.toString("utf-8");
        const stderrRawText = stderrRaw.toString("utf-8");
        let stdoutSafeText = withheldOutput;
        let stderrSafeText = withheldOutput;
        try {
          stdoutSafeText = redactSecrets(stdoutRawText);
          stderrSafeText = redactSecrets(stderrRawText);
          if (
            stdoutSafeText !== stdoutRawText
            || stderrSafeText !== stderrRawText
            || !Buffer.from(stdoutSafeText, "utf-8").equals(stdoutRaw)
            || !Buffer.from(stderrSafeText, "utf-8").equals(stderrRaw)
          ) {
            outputTransformedFinal = true;
          }
        } catch {
          // A redactor failure is never permission to expose the raw stream.
          runNotRecorded ??= "secret redaction failed";
          outputTransformedFinal = true;
        }
        if (stdoutTruncated || stderrTruncated) outputTransformedFinal = true;
        stdoutBuf = Buffer.from(stdoutSafeText, "utf-8");
        stderrBuf = Buffer.from(stderrSafeText, "utf-8");
        try {
          writeFileSync(stdoutPath, `${stdoutSafeText}${stdoutSuffix}`);
          writeFileSync(stderrPath, `${stderrSafeText}${stderrSuffix}`);
        } catch (error) {
          outputTransformedFinal = true;
          runNotRecorded ??= recordingFailureReason(error);
        }
        stdoutBytesFinal = stdoutBytes;
        stderrBytesFinal = stderrBytes;
        stdoutTruncatedFinal = stdoutTruncated;
        stderrTruncatedFinal = stderrTruncated;
      }

      const digestBody = tail(stdoutBuf, opts.digest_chars);
      // Issue #2927: failed executions surface a bounded stderr excerpt
      // alongside stdout instead of losing failure diagnostics behind a
      // nonempty stdout. Streams stay separate — the digest remains the
      // stdout tail, the excerpt is its own labeled field — and semantics
      // stay authoritative: success never gains an excerpt. When stdout is
      // empty, a plain failure's digest marker already exposes the stderr
      // tail, so no duplicate excerpt is needed; the aborted/timed-out
      // markers carry no stderr, so those failures still get one. Bounded by
      // the existing digest budget; no new cap.
      const failed = aborted || timedOut || signal !== null || exitCode !== 0;
      const digestExposesStderr = digestBody.length === 0 && stderrBuf.length > 0 && !aborted && !timedOut;
      const stderrExcerpt =
        failed && stderrBuf.length > 0 && !digestExposesStderr
          ? tail(stderrBuf, opts.digest_chars)
          : "";

      const digest =
        digestBody.length > 0
          ? digestBody
          : aborted
            ? "[no stdout — aborted]"
            : timedOut
              ? "[no stdout — timed out]"
              : stderrBuf.length > 0
                ? `[no stdout — tail of stderr]\n${tail(stderrBuf, opts.digest_chars)}`
                : "[no output]";

      const result: ExecSandboxResult = {
        id,
        runtime: request.runtime,
        exit_code: exitCode,
        signal,
        timed_out: timedOut,
        aborted,
        force_resolved: forceResolved,
        duration_ms: duration,
        stdout_bytes: stdoutBytesFinal,
        stderr_bytes: stderrBytesFinal,
        stdout_truncated: stdoutTruncatedFinal,
        stderr_truncated: stderrTruncatedFinal,
        stdout_path: stdoutPath,
        stderr_path: stderrPath,
        meta_path: metaPath,
        digest,
        ...(stderrExcerpt ? { stderr_excerpt: stderrExcerpt } : {}),
        ...(outputTransformedFinal || runNotRecorded ? { output_transformed: true } : {}),
        ...(runNotRecorded ? { run_not_recorded: runNotRecorded } : {}),
      };
      try {
        writeMeta(metaPath, result, request, now);
      } catch (error) {
        result.run_not_recorded ??= recordingFailureReason(error);
        result.output_transformed = true;
      }
      // Only proven producer-local pipe captures. File-backed verification runs,
      // recording failures, and force-resolved children remain copy-only. Never
      // reread a stored/derived pathname to create this preview.
      if (!fileStdio && !result.run_not_recorded && !result.force_resolved && opts.onLocalPreview) {
        try {
          opts.onLocalPreview({ id, stdout: boundExecPreview(stdoutBuf, stdoutTruncatedFinal), stderr: boundExecPreview(stderrBuf, stderrTruncatedFinal) });
        } catch { /* optional UI capture never changes the run outcome */ }
      }
      resolveP(result);
    };

    timer = setTimeout(() => {
      timedOut = true;
      initiateKill();
    }, timeoutMs);
    timer.unref?.();

    if (opts.signal) {
      abortListener = () => {
        if (settled || timedOut) return;
        aborted = true;
        clearTimeout(timer);
        initiateKill();
      };
      if (opts.signal.aborted) {
        abortListener();
      } else {
        opts.signal.addEventListener("abort", abortListener, { once: true });
      }
    }

    child.on("error", (err) => {
      const message = err instanceof Error ? err.message : String(err);
      const line = `child error: ${message}\n`;
      if (fileStdio) {
        try {
          (opts.append_file_sync ?? appendFileSync)(fileStdioStderrPath, line);
        } catch {
          fileStdioAppendFailed = true;
          fileStdioErrorLine = Buffer.from(line, "utf-8");
        }
        return;
      }
      const remaining = opts.stderr_cap_bytes - stderrBytes;
      if (remaining > 0) {
        const chunk = Buffer.from(line, "utf-8").subarray(0, remaining);
        stderrChunks.push(chunk);
        stderrBytes += chunk.length;
        if (chunk.length < Buffer.byteLength(line, "utf-8")) stderrTruncated = true;
      }
    });
    child.on("close", (code, signal) => finalize(code, signal));
  });
}

function defaultGenerateId(): string {
  return randomUUID();
}

function recordingFailureReason(error: unknown): string {
  const code =
    typeof error === "object" && error !== null && "code" in error
      ? (error as { code?: unknown }).code
      : undefined;
  return typeof code === "string"
    ? `execution output could not be persisted (${code})`
    : "execution output could not be persisted";
}

function writeMeta(
  path: string,
  result: ExecSandboxResult,
  request: ExecSandboxRequest,
  now: Date,
): void {
  const meta = {
    id: result.id,
    runtime: result.runtime,
    purpose: request.purpose ?? null,
    ...(request.metadata ? { metadata: request.metadata } : {}),
    ...(request.invocation && request.runtime === "bash" ? { invoked_via: "verification-contract" } : {}),
    script_chars: request.script.length,
    started_at: now.toISOString(),
    finished_at: new Date(now.getTime() + result.duration_ms).toISOString(),
    exit_code: result.exit_code,
    signal: result.signal,
    timed_out: result.timed_out,
    aborted: result.aborted === true,
    force_resolved: result.force_resolved,
    duration_ms: result.duration_ms,
    stdout_bytes: result.stdout_bytes,
    stderr_bytes: result.stderr_bytes,
    stdout_truncated: result.stdout_truncated,
    stderr_truncated: result.stderr_truncated,
    output_transformed: result.output_transformed === true,
    ...(result.run_not_recorded ? { run_not_recorded: result.run_not_recorded } : {}),
    stdout_path: result.stdout_path,
    stderr_path: result.stderr_path,
  };
  writeFileSync(path, `${JSON.stringify(meta, null, 2)}\n`);
}
