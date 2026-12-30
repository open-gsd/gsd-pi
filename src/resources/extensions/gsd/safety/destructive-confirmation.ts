/**
 * Shared destructive-command gate for native Bash and Claude Code.
 * A blocked command can run once after the user confirms it through
 * ask_user_questions. Auto mode pauses at turn end if no answer arrives.
 *
 * Design constraints:
 *  - In-memory only, never persisted. A confirmation token written to disk
 *    could silently auto-approve a destructive command in a later session —
 *    confirmation must be re-obtained every process lifetime.
 *  - One-shot. Consuming a token clears it, so a second destructive command
 *    (even an identical one) re-blocks and re-prompts.
 *  - Command-bound. The token only matches the exact (normalized) command
 *    string the user confirmed. A reworded command re-blocks, which is safe.
 *  - Per basePath, so concurrent workspaces in one process never share tokens.
 *
 * Copyright (c) 2026 Jeremy McSpadden <jeremy@fluxlabs.net>
 */

import { resolve } from "node:path";
import { isDepthConfirmationAnswer, type VerdictQuestionShape } from "../consent-verdict.js";
import { logWarning } from "../workflow-logger.js";
import { classifyCommand } from "./destructive-guard.js";

/**
 * Question-id substring that marks an ask_user_questions call as a
 * destructive-command confirmation. An affirmative answer promotes the
 * pending command to a confirmed token.
 */
export const DESTRUCTIVE_CONFIRM_GATE_MARKER = "destructive_confirm";

interface DestructiveConfirmationState {
  /** Command awaiting confirmation, captured when the guard blocked it. */
  pendingCommand: string | null;
  /** Confirmed command cleared on first matching consume. */
  confirmedCommand: string | null;
  pauseAtAgentEnd?: boolean;
}

// The extension loader can evaluate this module separately for GSD and
// Claude Code. Both must see the same pending command at agent_end.
const stateSymbol = Symbol.for("gsd.destructiveConfirmation");
const shared = globalThis as { [stateSymbol]?: Map<string, DestructiveConfirmationState> };
const statesByBasePath = shared[stateSymbol] ??= new Map<string, DestructiveConfirmationState>();

function stateKey(basePath: string): string {
  return resolve(basePath);
}

function getState(basePath: string): DestructiveConfirmationState {
  const key = stateKey(basePath);
  let state = statesByBasePath.get(key);
  if (!state) {
    state = { pendingCommand: null, confirmedCommand: null };
    statesByBasePath.set(key, state);
  }
  return state;
}

/**
 * Normalize a command for stable matching across block → confirm → retry.
 * Trims surrounding whitespace and collapses internal runs of whitespace so
 * cosmetic reformatting of the same command still matches the token.
 */
export function normalizeDestructiveCommand(command: string): string {
  return command.replace(/\s+/g, " ").trim();
}

/**
 * Whether an ask_user_questions question id is a destructive-confirm gate.
 */
export function isDestructiveConfirmGateId(questionId: unknown): boolean {
  return typeof questionId === "string" && questionId.includes(DESTRUCTIVE_CONFIRM_GATE_MARKER);
}

/**
 * Record that a destructive command was blocked and is awaiting confirmation.
 * Called by the guard at block time. Overwrites any prior pending command —
 * only the most recently blocked command can be confirmed.
 */
export function requestDestructiveConfirmation(
  command: string,
  basePath: string = process.cwd(),
): void {
  const state = getState(basePath);
  state.pendingCommand = normalizeDestructiveCommand(command);
  // A fresh request invalidates any stale confirmed token for a different
  // command so confirmation cannot leak across distinct destructive actions.
  state.confirmedCommand = null;
}

/**
 * Promote the pending command to a confirmed, one-shot token. Returns the
 * confirmed command, or null if there was nothing pending.
 */
export function confirmDestructiveCommand(
  basePath: string = process.cwd(),
): string | null {
  const state = getState(basePath);
  if (!state.pendingCommand) return null;
  state.confirmedCommand = state.pendingCommand;
  state.pendingCommand = null;
  return state.confirmedCommand;
}

/**
 * Check whether the given command has been confirmed, consuming the token if
 * so. Returns true exactly once per confirmation; subsequent calls (or a
 * non-matching command) return false. Called by the guard before blocking.
 */
export function consumeDestructiveConfirmation(
  command: string,
  basePath: string = process.cwd(),
): boolean {
  const state = getState(basePath);
  if (!state.confirmedCommand) return false;
  if (state.confirmedCommand !== normalizeDestructiveCommand(command)) return false;
  state.confirmedCommand = null;
  return true;
}

/**
 * Inspect the pending command without consuming it.
 */
export function peekPendingDestructiveCommand(
  basePath: string = process.cwd(),
): string | null {
  return getState(basePath).pendingCommand;
}

/**
 * Clear all destructive-confirmation state for a basePath (tests / flow reset).
 */
export function resetDestructiveConfirmation(basePath: string = process.cwd()): void {
  statesByBasePath.delete(stateKey(basePath));
}

/** Return a refusal, or consume one confirmation and let the shell proceed. */
export function gateDestructiveCommand(
  command: string,
  basePath: string,
  questionTool: string | null = "ask_user_questions",
): string | null {
  const classification = classifyCommand(command);
  if (!classification.destructive) return null;

  const labels = classification.labels.join(", ");
  const confirmed = consumeDestructiveConfirmation(command, basePath);
  logWarning("safety", `destructive command${confirmed ? " confirmed" : ""}: ${labels}`, {
    command: command.slice(0, 200),
  });
  if (confirmed) return null;

  requestDestructiveConfirmation(command, basePath);
  getState(basePath).pauseAtAgentEnd = true;
  const reason = `HARD BLOCK: destructive Bash command requires explicit human confirmation. Detected: ${labels}`;
  if (!questionTool) {
    return `${reason} Do not retry. End the turn so GSD can pause auto-mode. ` +
      "The user can run the command or confirm it in chat before resuming.";
  }
  return [
    reason,
    `Call ${questionTool} with a question id containing "${DESTRUCTIVE_CONFIRM_GATE_MARKER}"`,
    "and a first option that affirms the action; wait for the user's response,",
    "then re-issue this exact command in the same turn to run it once.",
  ].join(" ");
}

/** Both native tool results and Claude Code elicitations use the first option as confirmation. */
export function settleDestructiveAnswer(
  questions: VerdictQuestionShape[],
  selected: (id: string) => unknown,
  basePath: string,
): void {
  const question = questions.find((q) => isDestructiveConfirmGateId(q?.id));
  if (typeof question?.id !== "string") return;
  if (isDepthConfirmationAnswer(selected(question.id), question.options)) {
    confirmDestructiveCommand(basePath);
  } else {
    resetDestructiveConfirmation(basePath);
  }
  clearDeferredDestructiveConfirmationPause(basePath);
}

export function clearDeferredDestructiveConfirmationPause(basePath?: string): void {
  if (!basePath) {
    for (const state of statesByBasePath.values()) state.pauseAtAgentEnd = false;
  } else {
    const state = statesByBasePath.get(stateKey(basePath));
    if (state) state.pauseAtAgentEnd = false;
  }
}

export function isDestructiveConfirmationBlocking(basePath: string): boolean {
  const state = statesByBasePath.get(stateKey(basePath));
  return Boolean(state?.pauseAtAgentEnd && state.pendingCommand);
}
