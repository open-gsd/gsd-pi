// Project/App: gsd-pi
// File Purpose: Host-owned verification verdict policy for auto-mode units.

import type { VerificationResult as VerificationGateResult } from "./types.js";

export type VerificationVerdictReason =
  | "passed"
  | "passed-via-task-evidence"
  | "no-host-checks"
  | "command-not-found"
  | "execution-fault"
  | "checks-failed";

export interface VerificationVerdict {
  passed: boolean;
  reason: VerificationVerdictReason;
  retryable: boolean;
  failureContext: string;
}

export const NO_HOST_CHECKS_FAILURE_CONTEXT =
  "No runnable host-owned verification command was discovered. Add project verification_commands in .gsd/PREFERENCES.md or a runnable task-plan Verify command, then resume with /gsd next.";

export const UNSAFE_TASK_VERIFY_FAILURE_CONTEXT =
  "The task-plan Verify field names commands, but none are shell-safe (unquoted redirects, `;`, `$(...)` or backticks). Project-wide checks were not run in their place. The operator can use gsd_replan_task outside the current attempt to set Verify to sh ./verify-task.sh after putting the full check in ./verify-task.sh, then resume with /gsd next.";

/** Diagnostic recovery rationale: check, observed vs expected, evidence, next action (#1747). */
export function describeHostVerificationRationale(input: {
  verdict: "fail" | "inconclusive";
  checkName: string;
  observed: string;
  expected: string;
  evidenceRef: string;
  nextAction?: string;
}): string {
  const next = input.nextAction
    ? ` ${input.nextAction}`
    : input.verdict === "inconclusive"
      ? " To become conclusive, supply the missing or matching evidence and resume."
      : "";
  return `Host verification ${input.verdict}: check ${input.checkName} observed ${input.observed}, expected ${input.expected}. Evidence: ${input.evidenceRef}.${next}`;
}

export interface DecideVerificationVerdictOptions {
  /**
   * Structured task evidence qualifies (all records exit 0 / verdict pass,
   * per #1591). #2209: when the only non-zero checks are `command-not-found`
   * — a platform fault, not a requirement failure — qualifying evidence
   * proves the task and the verdict passes instead of pausing.
   */
  hasQualifyingEvidence?: boolean;
}

const UNRESOLVED_COMMAND_PATTERNS = [
  /'([^']+)' is not recognized as an internal or external command/i,
  /(?:(?:[^\s:'"]+): (?:(?:line )?\d+: ))?(.+?): command not found/i,
  /(?:(?:[^\s:'"]+): (?:(?:line )?\d+: ))?(.+?): not found/i,
  // zsh puts the missing name last: `zsh:1: no such file or directory: tool` (#2665).
  /(?:(?:[^\s:'"]+): )?\d+: no such file or directory: (.+)/i,
  // bash/zsh report a nonexistent path-like command this way (#2665) —
  // `bash: bin/i18n-tasks: No such file or directory` for a missing binstub.
  // The optional prefix also consumes the shell name and `line N:` segments
  // (`/bin/bash: line 1: bin/i18n-tasks: No such file or directory`).
  /(?:(?:[^\s:'"]+): (?:(?:line )?\d+: ))?(.+?): No such file or directory/,
];

/** The specific tool a shell failed to resolve, so compound checks name the missing segment (#2087). */
export function unresolvedCommandToken(stderr: string | undefined): string | null {
  if (!stderr) return null;
  for (const pattern of UNRESOLVED_COMMAND_PATTERNS) {
    const match = pattern.exec(stderr);
    if (match?.[1]) {
      // Shells vary in how many `name: ` / `line N: ` segments they prefix to
      // the missing command (`bash: bin/i18n-tasks: No such file or
      // directory`, `/bin/bash: line 1: bin/i18n-tasks: ...`, #2665); peel
      // them so only the missing command remains.
      let token = match[1].trim();
      for (;;) {
        const stripped = token.replace(/^(?:(?:[^\s:'"]+):\s+)?(?:(?:line )?\d+:\s+)?/, "");
        if (stripped === token || stripped.length === 0) break;
        token = stripped;
      }
      return token;
    }
  }
  return null;
}

export function decideVerificationVerdict(
  result: VerificationGateResult,
  options?: DecideVerificationVerdictOptions,
): VerificationVerdict {
  const interpreterPathFailure = result.checks.find((check) => check.failureClass === "interpreter-path");
  if (interpreterPathFailure) {
    return {
      passed: false,
      reason: "execution-fault",
      retryable: false,
      failureContext: interpreterPathFailure.stderr,
    };
  }

  const unrunnableCheck = result.checks.find((check) => check.failureClass === "command-not-found");
  if (unrunnableCheck) {
    // Only bypass the pause when the unrunnable command is the sole failure —
    // a genuine failing check next to it can never be laundered into a pass,
    // and neither can a blocking runtime error on the result.
    const onlyUnrunnable = result.checks.every(
      (check) => check.exitCode === 0 || check.failureClass === "command-not-found",
    );
    const hasBlockingRuntimeError = (result.runtimeErrors ?? []).some((error) => error.blocking);
    if (onlyUnrunnable && !hasBlockingRuntimeError && options?.hasQualifyingEvidence) {
      return {
        passed: true,
        reason: "passed-via-task-evidence",
        retryable: false,
        failureContext: "",
      };
    }
    const missingTool = unresolvedCommandToken(unrunnableCheck.stderr);
    return {
      passed: false,
      reason: "command-not-found",
      retryable: false,
      failureContext: missingTool
        ? `Verify command not runnable on this platform: \`${missingTool}\` was not found while running \`${unrunnableCheck.command}\``
        : `Verify command not runnable on this platform: \`${unrunnableCheck.command}\``,
    };
  }

  const shellParseFailure = result.checks.find((check) => check.failureClass === "shell-parse");
  if (shellParseFailure) {
    return {
      passed: false,
      reason: "execution-fault",
      retryable: false,
      failureContext: `The verification shell could not parse command: ${shellParseFailure.command}. ${shellParseFailure.stderr}`.trim(),
    };
  }

  if (!result.passed) {
    const failureContext = (result.runtimeErrors ?? [])
      .filter((error) => error.blocking)
      .map((error) => `[${error.source}] ${error.message}`)
      .join("\n");
    return {
      passed: false,
      reason: "checks-failed",
      retryable: true,
      failureContext,
    };
  }

  // A host verdict needs a host-run check. A result with no check proves
  // nothing, so it is never a pass (ADR-046), whatever the discovery source.
  if (result.checks.length === 0) {
    return {
      passed: false,
      reason: "no-host-checks",
      retryable: false,
      failureContext: result.discoverySource === "task-plan-unsafe"
        ? UNSAFE_TASK_VERIFY_FAILURE_CONTEXT
        : NO_HOST_CHECKS_FAILURE_CONTEXT,
    };
  }

  return {
    passed: true,
    reason: "passed",
    retryable: false,
    failureContext: "",
  };
}
