/**
 * Headless Orchestrator — `gsd headless`
 *
 * Runs any /gsd subcommand without a TUI by spawning a child process in
 * RPC mode, auto-responding to extension UI requests, and streaming
 * progress to stderr.
 *
 * Exit codes:
 *   0  — complete (command finished successfully)
 *   1  — error or timeout
 *   10 — blocked (command reported a blocker)
 *   11 — cancelled (SIGINT/SIGTERM received)
 */

import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync, writeSync } from 'node:fs'
import { join } from 'node:path'
import { resolve } from 'node:path'
import { ChildProcess } from 'node:child_process'

import { RpcClient } from '@gsd/agent-modes/modes/rpc/rpc-client.js'
import { FOLDER_NOT_TRUSTED, projectYesRefusal, REFUSED_CALL_REASON } from '@opengsd/contracts'
import { SessionManager, SettingsManager } from '@gsd/pi-coding-agent'
import type { SessionInfo } from '@gsd/pi-coding-agent'
import { otherRoutesHint } from '@gsd/agent-core/named-provider.js'
import { findModelOverride } from './cli-model-override.js'
import { getProjectSessionsDir } from './project-sessions.js'
import { agentDir } from './app-paths.js'
import { decideProjectTrust, otherCommandsTrust, projectTrustChildArgs, projectTrustFlag } from './resources/shared/project-trust.js'
import { printProjectNoticeOnce, projectNotice, selectedModel, skippedProjectFiles, type NoticeModel } from './resources/shared/project-notice.js'
import { followTrustForGit } from './resources/shared/project-trust-files.js'
import { isPresent } from './resources/shared/git-limits.js'
import { loadAndValidateAnswerFile, AnswerInjector } from './headless-answers.js'

import {
  getCommandBlockContent,
  hasDeterministicNoWorkTail,
  isTerminalNotification,
  isBlockedNotification,
  isMilestoneReadyNotification,
  isQuickCommand,
  FIRE_AND_FORGET_METHODS,
  IDLE_TIMEOUT_MS,
  NEW_MILESTONE_IDLE_TIMEOUT_MS,
  isInteractiveHeadlessTool,
  shouldArmHeadlessIdleTimeout,
  shouldRestartHeadlessRun,
  classifyHeadlessFinalStatus,
  classifyChildExitWithoutTerminal,
  applyPendingGateBlock,
  EXIT_SUCCESS,
  EXIT_ERROR,
  EXIT_BLOCKED,
  EXIT_CANCELLED,
  mapStatusToExitCode,
  parseWorkflowOutcomeEvent,
} from './headless-events.js'

import { readPendingWriteGateState } from './headless-gate-state.js'

import type { OutputFormat, HeadlessJsonResult } from './headless-types.js'
import { VALID_OUTPUT_FORMATS } from './headless-types.js'
import {
  captureQuickTaskGitState,
  collectQuickTaskResult,
  parseQuickTaskNotification,
} from './headless-quick-result.js'
import type { QuickTaskMetadata, QuickTaskResultDetails } from './headless-quick-result.js'

import {
  handleExtensionUIRequest,
  formatProgressOutput,
  formatThinkingLine,
  formatTextStart,
  formatTextEnd,
  formatThinkingStart,
  formatThinkingEnd,
  startSupervisedStdinReader,
} from './headless-ui.js'
import type { ExtensionUIRequest, ProgressContext } from './headless-ui.js'

import {
  loadContext,
  bootstrapGsdProject,
} from './headless-context.js'
import {
  captureMilestoneExecutionSnapshot,
  isMilestoneExecutableInDb,
} from './headless-milestone-readiness.js'

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface HeadlessOptions {
  timeout: number
  timeoutExplicit?: boolean
  json: boolean
  outputFormat: OutputFormat
  model?: string
  thinking?: HeadlessThinkingLevel
  command: string
  commandArgs: string[]
  context?: string       // file path or '-' for stdin
  contextText?: string   // inline text
  auto?: boolean         // chain into auto-mode after milestone creation
  verbose?: boolean      // show tool calls in output
  maxRestarts?: number   // auto-restart on crash (default 3, 0 to disable)
  supervised?: boolean   // supervised mode: forward interactive requests to orchestrator
  responseTimeout?: number // timeout for orchestrator response (default 30000ms)
  answers?: string       // path to answers JSON file
  eventFilter?: Set<string>  // filter JSONL output to specific event types
  resumeSession?: string // session ID to resume (--resume <id>)
  bare?: boolean         // --bare: suppress CLAUDE.md/AGENTS.md, user skills, project preferences
}

/** The trust flags of the command line, as parseCliArgs found them. */
type TrustFlags = { approve?: boolean; approveFor?: string }

const HEADLESS_CHAIN_AUTO_FLAG = '--headless-chain-auto'
const HEADLESS_CONTEXT_FLAG = '--headless-context-sha256'
type HeadlessThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
const VALID_THINKING_LEVELS = new Set<HeadlessThinkingLevel>(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

function isHeadlessThinkingLevel(value: string): value is HeadlessThinkingLevel {
  return VALID_THINKING_LEVELS.has(value as HeadlessThinkingLevel)
}

/**
 * 'timeout': the run is still live, so the command is sent anyway, with a
 * breadcrumb; a wedged session_start handler must not stall it invisibly
 * (the model-policy gate stays the loud backstop for a genuinely empty
 * registry). 'terminated': --timeout fired, a terminal notification, or
 * child exit; never dispatch into an expired run.
 */
export type ExtensionReadiness = "ready" | "timeout" | "terminated";

/**
 * Races the readiness wait against run termination: never dispatch into
 * an expired run, and abort a wait that loses the race so no timer
 * dangles. Injectable so the race is unit-testable without spawning a
 * child.
 */
export async function waitForExtensionReadiness(opts: {
  waitForEvent: (timeoutMs: number, signal: AbortSignal) => Promise<boolean>;
  termination: Promise<unknown>;
  isTerminated: () => boolean;
  waitMs: number;
  onTimeout: () => void;
}): Promise<ExtensionReadiness> {
  const controller = new AbortController();
  let terminated = false;
  const terminator = opts.termination.then(
    () => {
      terminated = true;
    },
    () => {
      terminated = true;
    },
  );
  const seen = await Promise.race([opts.waitForEvent(opts.waitMs, controller.signal), terminator]);
  if (terminated || (seen === false && opts.isTerminated())) {
    controller.abort();
    return "terminated";
  }
  if (seen === true) {
    return "ready";
  }
  opts.onTimeout();
  return "timeout";
}

export function buildHeadlessSlashCommand(
  options: Pick<HeadlessOptions, 'command' | 'commandArgs' | 'auto'>,
  briefHash?: string,
): string {
  let commandArgs = [...options.commandArgs]
  if (options.command === 'new-milestone') {
    // The session uses the first hash in the command, so put this attempt’s hash first.
    commandArgs = commandArgs.filter((arg, index, args) =>
      arg !== HEADLESS_CONTEXT_FLAG && !arg.startsWith(HEADLESS_CONTEXT_FLAG + '=') &&
      (args[index - 1] !== HEADLESS_CONTEXT_FLAG || arg.startsWith('--')))
    if (briefHash) commandArgs.unshift(HEADLESS_CONTEXT_FLAG, briefHash)
    if (options.auto && !commandArgs.includes(HEADLESS_CHAIN_AUTO_FLAG)) commandArgs.push(HEADLESS_CHAIN_AUTO_FLAG)
  }
  const serializedArgs = commandArgs.map(arg => /\s/.test(arg) ? JSON.stringify(arg) : arg)
  return `/gsd ${options.command}${serializedArgs.length > 0 ? ' ' + serializedArgs.join(' ') : ''}`
}

/**
 * Commands classified as multi-turn in headless mode: they involve multiple
 * question rounds, codebase scanning, and artifact writing before the workflow
 * completes (#3547). Multi-turn commands suppress single-execution-complete
 * exit and disable the default 5-minute timeout.
 *
 * Exported so the regression test can exercise the real classifier rather
 * than grepping the source for identifier names.
 */
export function isMultiTurnHeadlessCommand(command: string): boolean {
  return (
    command === 'auto' ||
    command === 'next' ||
    command === 'discuss' ||
    command === 'plan'
  )
}

interface TrackedEvent {
  type: string
  timestamp: number
  detail?: string
}

// ---------------------------------------------------------------------------
// Resume Session Resolution
// ---------------------------------------------------------------------------

export interface ResumeSessionResult {
  session?: SessionInfo
  error?: string
}

/**
 * Resolve a session prefix to a single session.
 * Exact id match is preferred over prefix match.
 * Returns `{ session }` on unique match or `{ error }` on 0/ambiguous matches.
 */
function resolveResumeSession(sessions: SessionInfo[], prefix: string): ResumeSessionResult {
  // Exact match takes priority
  const exact = sessions.find(s => s.id === prefix)
  if (exact) {
    return { session: exact }
  }

  // Prefix match
  const matches = sessions.filter(s => s.id.startsWith(prefix))
  if (matches.length === 0) {
    return { error: `No session matching '${prefix}' found` }
  }
  if (matches.length > 1) {
    const list = matches.map(s => `  ${s.id}`).join('\n')
    return { error: `Ambiguous session prefix '${prefix}' matches ${matches.length} sessions:\n${list}` }
  }
  return { session: matches[0] }
}

// ---------------------------------------------------------------------------
// CLI Argument Parser
// ---------------------------------------------------------------------------

export function parseHeadlessArgs(argv: string[]): HeadlessOptions {
  const options: HeadlessOptions = {
    timeout: 300_000,
    json: false,
    outputFormat: 'text',
    command: 'auto',
    commandArgs: [],
  }

  const args = argv.slice(2)

  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === 'headless') continue

    if (arg.startsWith('--')) {
      if (arg === '--timeout' && i + 1 < args.length) {
        options.timeout = parseInt(args[++i], 10)
        options.timeoutExplicit = true
        if (Number.isNaN(options.timeout) || options.timeout < 0) {
          process.stderr.write('[headless] Error: --timeout must be a non-negative integer (milliseconds, 0 to disable)\n')
          process.exit(1)
        }
      } else if (arg === '--json') {
        options.json = true
        options.outputFormat = 'stream-json'
      } else if (arg === '--output-format' && i + 1 < args.length) {
        const fmt = args[++i]
        if (!VALID_OUTPUT_FORMATS.has(fmt)) {
          process.stderr.write(`[headless] Error: --output-format must be one of: text, json, stream-json (got '${fmt}')\n`)
          process.exit(1)
        }
        options.outputFormat = fmt as OutputFormat
        if (fmt === 'stream-json' || fmt === 'json') {
          options.json = true
        }
      } else if (arg === '--model' && i + 1 < args.length) {
        // --model can also be passed from the main CLI; headless-specific takes precedence
        options.model = args[++i]
      } else if (arg === '--thinking' && i + 1 < args.length) {
        const level = args[++i]
        if (!isHeadlessThinkingLevel(level)) {
          process.stderr.write(`[headless] Error: --thinking must be one of: ${[...VALID_THINKING_LEVELS].join(', ')} (got '${level}')\n`)
          process.exit(1)
        }
        options.thinking = level
      } else if (arg === '--context' && i + 1 < args.length) {
        options.context = args[++i]
      } else if (arg === '--context-text' && i + 1 < args.length) {
        options.contextText = args[++i]
      } else if (arg === '--auto') {
        options.auto = true
      } else if (arg === '--verbose') {
        options.verbose = true
      } else if (arg === '--max-restarts' && i + 1 < args.length) {
        options.maxRestarts = parseInt(args[++i], 10)
        if (Number.isNaN(options.maxRestarts) || options.maxRestarts < 0) {
          process.stderr.write('[headless] Error: --max-restarts must be a non-negative integer\n')
          process.exit(1)
        }
      } else if (arg === '--answers' && i + 1 < args.length) {
        options.answers = args[++i]
      } else if (arg === '--events' && i + 1 < args.length) {
        options.eventFilter = new Set(args[++i].split(','))
        options.json = true  // --events implies --json
        if (options.outputFormat === 'text') {
          options.outputFormat = 'stream-json'
        }
      } else if (arg === '--supervised') {
        options.supervised = true
        options.json = true  // supervised implies json
        if (options.outputFormat === 'text') {
          options.outputFormat = 'stream-json'
        }
      } else if (arg === '--response-timeout' && i + 1 < args.length) {
        options.responseTimeout = parseInt(args[++i], 10)
        if (Number.isNaN(options.responseTimeout) || options.responseTimeout <= 0) {
          process.stderr.write('[headless] Error: --response-timeout must be a positive integer (milliseconds)\n')
          process.exit(1)
        }
      } else if (arg === '--resume' && i + 1 < args.length) {
        options.resumeSession = args[++i]
      } else if (arg === '--resume-wedge' && i + 1 < args.length) {
        // ADR-047 wedge acknowledgment: consume the id here so the bare value
        // positional cannot clobber the subcommand, then pass both through to
        // the assembled `/gsd auto --resume-wedge <id>` verbatim.
        options.commandArgs.push(arg, args[++i])
      } else if (arg === '--bare') {
        options.bare = true
      } else {
        // Unrecognized flag: pass it through to the slash command verbatim
        // instead of silently dropping it. This lets subcommand flags such as
        // `verdict pass --rationale "..."` reach the assembled slash command
        // (#1297). Known headless flags above still win regardless of position.
        options.commandArgs.push(arg)
      }
    } else if (options.command === 'auto') {
      options.command = arg
    } else {
      options.commandArgs.push(arg)
    }
  }

  return options
}

// ---------------------------------------------------------------------------
// Main Orchestrator
// ---------------------------------------------------------------------------

/** The commands that work without a session. Their output on stdout is their own and no `HeadlessJsonResult`. */
const COMMANDS_WITHOUT_SESSION = new Set(['migrate', 'query', 'discard-milestone', 'recover', 'doctor'])

/** The machine-readable result of a run that ended before its session. */
function resultWithoutSession(result: Pick<HeadlessJsonResult, 'status' | 'exitCode' | 'reason'>): HeadlessJsonResult {
  return {
    duration: 0,
    cost: { total: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 },
    toolCalls: 0,
    events: 0,
    ...result,
  }
}

/** The model that the session has selected. Unknown until the session answers. */
let sessionModel: NoticeModel = { state: 'unused' }
let reportSessionEvent: ReturnType<typeof printProjectNoticeOnce>

export async function runHeadless(options: HeadlessOptions, trustFlags: TrustFlags = {}): Promise<void> {
  if (options.command === 'quick' && options.commandArgs.join(' ').trim().length === 0) {
    process.stderr.write('[headless] Error: quick requires a task description.\n')
    process.stderr.write('[headless] Usage: gsd headless quick "<task description>"\n')
    if (options.outputFormat === 'json') {
      process.stdout.write(JSON.stringify(resultWithoutSession({ status: 'error', exitCode: EXIT_ERROR })) + '\n')
    }
    process.exit(EXIT_ERROR)
  }

  // All attempts use the same bytes, including when the brief comes from stdin.
  const brief: { bytes?: Buffer } = {}
  const maxRestarts = options.maxRestarts ?? 3
  let restartCount = 0

  while (true) {
    const result = await runHeadlessOnce(options, restartCount, trustFlags, brief)

    // Success or blocked — exit normally
    if (result.exitCode === EXIT_SUCCESS || result.exitCode === EXIT_BLOCKED) {
      process.exit(result.exitCode)
    }

    // A quick task mutates the repository and must never be replayed after a
    // failed result: retrying could create a second task/branch/commit.
    if (options.command === 'quick') {
      process.exit(result.exitCode)
    }

    // A signal or a deliberate loop stop must not replay the command.
    if (result.interrupted || result.refusedCallStop) {
      process.exit(result.exitCode)
    }

    if (!shouldRestartHeadlessRun(result)) {
      process.stderr.write(`[headless] Restart suppressed: ${result.status}\n`)
      process.exit(result.exitCode)
    }

    // Crash/error — check if we should restart
    if (restartCount >= maxRestarts) {
      process.stderr.write(`[headless] Max restarts (${maxRestarts}) reached. Exiting.\n`)
      process.exit(result.exitCode)
    }

    restartCount++
    const backoffMs = Math.min(5000 * restartCount, 30_000)
    process.stderr.write(`[headless] Restarting in ${(backoffMs / 1000).toFixed(0)}s (attempt ${restartCount}/${maxRestarts})...\n`)
    await new Promise(resolve => setTimeout(resolve, backoffMs))
  }
}

/** How long a multi-turn command may report its own outcome after a refused turn. */
const REFUSAL_OUTCOME_WAIT_MS = 10_000

/**
 * The error text of a turn that GSD refused because the project has no yes: the
 * turn ended as an error, and the text has the mark. The failed message comes
 * first. `agent_end` and, with protocol v2, `execution_complete` repeat it.
 */
function folderRefusal(event: Record<string, unknown>): string | undefined {
  let reason: unknown
  if (event.type === 'execution_complete') {
    if (event.status === 'error') reason = event.reason
  } else {
    const messages = event.type === 'message_end' ? [event.message] : event.type === 'agent_end' && Array.isArray(event.messages) ? event.messages : []
    const last = [...messages].reverse().find((message) => message?.role === 'assistant')
    if (last?.stopReason === 'error') reason = last.errorMessage
  }
  return typeof reason === 'string' && reason.includes(FOLDER_NOT_TRUSTED) ? reason : undefined
}

async function runHeadlessOnce(options: HeadlessOptions, restartCount: number, trustFlags: TrustFlags, brief: { bytes?: Buffer }): Promise<{ exitCode: number; interrupted: boolean; refusedCallStop?: boolean; totalEvents: number; toolCallCount: number; recentEvents: TrackedEvent[]; status: string }> {
  let interrupted = false
  const startTime = Date.now()
  const isNewMilestone = options.command === 'new-milestone'
  const isQuickTask = options.command === 'quick'
  const quickTaskGitState = isQuickTask ? captureQuickTaskGitState(process.cwd()) : undefined

  // new-milestone involves codebase investigation + artifact writing — needs more time
  if (isNewMilestone && options.timeout === 300_000) {
    options.timeout = 600_000 // 10 minutes
  }

  // auto-mode sessions are long-running (minutes to hours) with their own internal
  // per-unit timeout via auto-supervisor. Disable the overall timeout unless the
  // user explicitly set --timeout.
  const isAutoMode = options.command === 'auto'
  // discuss and plan are multi-turn: they involve multiple question rounds,
  // codebase scanning, and artifact writing before the workflow completes (#3547).
  let isMultiTurnCommand = isMultiTurnHeadlessCommand(options.command)
  if (isAutoMode && !options.timeoutExplicit && options.timeout === 300_000) {
    options.timeout = 0
  }

  // Supervised mode cannot share stdin with --context -
  if (options.supervised && options.context === '-') {
    process.stderr.write('[headless] Error: --supervised cannot be used with --context - (both require stdin)\n')
    process.exit(1)
  }

  // Load answer injection file
  let injector: AnswerInjector | undefined
  let answerFilePath: string | undefined
  if (options.answers) {
    try {
      answerFilePath = resolve(options.answers)
      const answerFile = loadAndValidateAnswerFile(answerFilePath)
      injector = new AnswerInjector(answerFile)
      if (!options.json) {
        process.stderr.write(`[headless] Loaded answer file: ${options.answers}\n`)
      }
    } catch (err) {
      process.stderr.write(`[headless] Error loading answer file: ${err instanceof Error ? err.message : String(err)}\n`)
      process.exit(1)
    }
  }

  // For new-milestone, load context and bootstrap .gsd/ before spawning RPC child
  let briefHash: string | undefined
  if (isNewMilestone) {
    if (!options.context && !options.contextText) {
      process.stderr.write('[headless] Error: new-milestone requires --context <file> or --context-text <text>\n')
      process.exit(1)
    }

    try {
      brief.bytes ??= Buffer.from(await loadContext(options), 'utf8')
    } catch (err) {
      process.stderr.write(`[headless] Error loading context: ${err instanceof Error ? err.message : String(err)}\n`)
      process.exit(1)
    }

    // Bootstrap .gsd/ if needed. A link with a missing target is checked below.
    if (!isPresent(join(process.cwd(), '.gsd'))) {
      if (!options.json) {
        process.stderr.write('[headless] Bootstrapping .gsd/ project structure...\n')
      }
      bootstrapGsdProject(process.cwd())
    }
  }

  // Not earlier: with the .gsd of new-milestone, a subfolder is a project of its
  // own, and --approve is for that project.
  const flag = projectTrustFlag({ ...trustFlags, noApprove: trustFlags.approve === false })
  // Never the settings of the project: they are not trusted yet.
  const own = SettingsManager.create(process.cwd(), agentDir, { projectTrusted: false })
  const { source } = decideProjectTrust({ folder: process.cwd(), agentDir, flag, defaultProjectTrust: own.getDefaultProjectTrust() })
  // The doctor reports this problem itself, but it does not start when `.gsd` leads to nothing.
  if (options.command !== 'doctor' || options.commandArgs[0] === 'rescue' || !existsSync(join(process.cwd(), '.gsd'))) {
    const { projectStateProblem } = await import('./resources/extensions/gsd/paths.js')
    const problem = projectStateProblem(process.cwd())
    if (problem) {
      if (options.outputFormat === 'text' || COMMANDS_WITHOUT_SESSION.has(options.command)) {
        process.stderr.write(`[headless] Error: ${problem}\n`)
      } else {
        const type = options.outputFormat === 'stream-json' ? { type: 'headless_result' } : {}
        const result = resultWithoutSession({ status: 'blocked', exitCode: EXIT_BLOCKED, reason: problem })
        writeSync(1, JSON.stringify({ ...type, ...result }) + '\n')
      }
      process.exit(EXIT_BLOCKED)
    }
  }
  if (isNewMilestone && brief.bytes) {
    // Write context to temp file for the RPC child to read
    const runtimeDir = join(process.cwd(), '.gsd', 'runtime')
    mkdirSync(runtimeDir, { recursive: true })
    writeFileSync(join(runtimeDir, 'headless-context.md'), brief.bytes)
    briefHash = createHash('sha256').update(brief.bytes).digest('hex')
  }
  // An empty project gets the yes for its commands here, so a restarted child has it
  // too. A child looks at another folder for commands itself.
  if (source === 'undecided' && !otherCommandsTrust(process.cwd()) && (options.command === 'auto' || isNewMilestone)) {
    const { settleEmptyProject } = await import('./resources/extensions/gsd/project-commands-start.js')
    settleEmptyProject(process.cwd(), { wroteBrief: isNewMilestone })
  }
  followTrustForGit(process.cwd())
  const trustArgs = projectTrustChildArgs(process.cwd())

  // Migrate: preview or apply a v1 .planning migration, with no RPC child
  // needed. A v1 project has no .gsd/ yet, so this runs before the .gsd/ check.
  if (options.command === 'migrate') {
    const { handleMigrate } = await import('./headless-migrate.js')
    const result = await handleMigrate(options.commandArgs)
    process.exit(result.exitCode)
  }

  // Validate .gsd/ directory (skip for new-milestone since we just bootstrapped it)
  const gsdDir = join(process.cwd(), '.gsd')
  if (!isNewMilestone && !existsSync(gsdDir)) {
    process.stderr.write('[headless] Error: No .gsd/ directory found in current directory.\n')
    process.stderr.write("[headless] Run 'gsd' interactively first to initialize a project.\n")
    process.exit(1)
  }

  // Query: read-only state snapshot, no RPC child needed
  if (options.command === 'query') {
    const { handleQuery } = await import('./headless-query.js')
    const result = await handleQuery(process.cwd())
    // query is a read-only snapshot: no RPC child, no tracked events.
    return {
      exitCode: result.exitCode,
      interrupted: false,
      totalEvents: 0,
      toolCallCount: 0,
      recentEvents: [],
      status: result.exitCode === 0 ? 'success' : 'error',
    }
  }

  // Selective DB-only orphan cleanup: direct one-shot path with no RPC child,
  // extension bootstrap, or projection reconciliation.
  if (options.command === 'discard-milestone') {
    const { handleDiscardMilestone } = await import('./headless-discard-milestone.js')
    const result = await handleDiscardMilestone(process.cwd(), options.commandArgs)
    process.exit(result.exitCode)
  }

  // Recover: apply a verified legacy import and assess or execute its recovery
  // action, with no RPC child needed. This is the one mutating headless
  // subcommand, for CI and automation without an interactive TTY-bound runtime.
  if (options.command === 'recover') {
    const { handleRecover } = await import('./headless-recover.js')
    const result = await handleRecover(process.cwd(), options.commandArgs)
    process.exit(result.exitCode)
  }

  // Doctor: read-only health check, no RPC child needed (#4904 live-regression).
  // The interactive `/gsd doctor` command lives in the GSD extension; this CLI
  // path lets non-interactive callers (CI, recovery scripts, the live-regression
  // suite) get the same diagnostic without a TTY.
  if (options.command === 'doctor') {
    // In a skipped bare repository the Git checks find nothing.
    const notice = projectNotice(skippedProjectFiles(process.cwd()))
    if (notice) process.stderr.write(`${notice}\n`)
  }
  if (options.command === 'doctor' && options.commandArgs[0] === 'rescue') {
    const { handleDoctorRescue } = await import('./resources/extensions/gsd/doctor-rescue.js')
    const ui = { notify: (message: string) => process.stdout.write(`${message}\n`) }
    const repaired = await handleDoctorRescue({ ui }, process.cwd(), options.commandArgs.slice(1).join(' '), 'gsd headless doctor rescue')
    process.exit(repaired ? 0 : 1)
  }
  if (options.command === 'doctor') {
    const wantsJson = options.json || options.commandArgs.includes('--json')
    const { runGSDDoctor } = await import('./resources/extensions/gsd/doctor.js')
    const { formatDoctorReport, formatDoctorReportJson } = await import('./resources/extensions/gsd/doctor-format.js')
    let exitCode = 1
    try {
      const checks = { includeBuild: options.commandArgs.includes('--build'), includeTests: options.commandArgs.includes('--test') }
      const report = await runGSDDoctor(process.cwd(), checks)
      const out = wantsJson ? formatDoctorReportJson(report) : formatDoctorReport(report)
      process.stdout.write(`${out}\n`)
      exitCode = report.ok ? 0 : 1
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      process.stderr.write(`[headless] doctor failed: ${msg}\n`)
      exitCode = 1
    }
    // Bypass the auto-restart loop in runHeadless — doctor is a one-shot
    // diagnostic; exit 1 means "issues detected", not "crashed".
    process.exit(exitCode)
  }

  // Resolve CLI path for the child process
  const cliPath = process.env.GSD_BIN_PATH || process.argv[1]
  if (!cliPath) {
    process.stderr.write('[headless] Error: Cannot determine CLI path. Set GSD_BIN_PATH or run via gsd.\n')
    process.exit(1)
  }

  // Create RPC client
  const clientOptions: Record<string, unknown> = {
    cliPath,
    cwd: process.cwd(),
  }
  if (options.thinking && !options.model) {
    clientOptions.args = [...((clientOptions.args as string[]) || []), '--thinking', options.thinking]
  }
  if (injector) {
    clientOptions.env = injector.getSecretEnvVars()
  }
  // Signal headless mode to the GSD extension (skips UAT human pause, etc.)
  const commandSignal = `gsd-headless-command-${randomUUID()}`
  const moveSignal = `gsd-headless-move-${randomUUID()}`
  clientOptions.env = { ...(clientOptions.env as Record<string, string> || {}), GSD_HEADLESS: '1', GSD_HEADLESS_COMMAND: commandSignal, GSD_HEADLESS_MOVE: moveSignal }
  if (answerFilePath) {
    clientOptions.env = { ...(clientOptions.env as Record<string, string> || {}), GSD_HEADLESS_ANSWERS_PATH: answerFilePath }
  }
  // Propagate --bare to the child process
  if (options.bare) {
    clientOptions.args = [...((clientOptions.args as string[]) || []), '--bare']
  }
  if (trustArgs.length > 0) {
    clientOptions.args = [...((clientOptions.args as string[]) || []), ...trustArgs]
  }

  const client = new RpcClient(clientOptions)
  // The session does not tell the user itself. One text for all restarts.
  reportSessionEvent ??= printProjectNoticeOnce(skippedProjectFiles(process.cwd()), () => sessionModel)

  // Event tracking
  let totalEvents = 0
  let toolCallCount = 0
  let blocked = false
  let completed = false
  let refusedCallStop = false
  // The error text of a turn that GSD refused because the project has no yes.
  let refusedFolder: string | undefined
  let refusalTimer: ReturnType<typeof setTimeout> | undefined
  let exitCode = 0
  let milestoneReady = false  // tracks "Milestone X ready." for auto-chaining
  const recentEvents: TrackedEvent[] = []
  const interactiveToolCallIds = new Set<string>()

  // JSON batch mode: cost aggregation (cumulative-max pattern per K004)
  let cumulativeCostUsd = 0
  let cumulativeInputTokens = 0
  let cumulativeOutputTokens = 0
  let cumulativeCacheReadTokens = 0
  let cumulativeCacheWriteTokens = 0
  let lastSessionId: string | undefined
  let quickTaskMetadata: QuickTaskMetadata | undefined
  let quickTaskDetails: QuickTaskResultDetails | undefined
  // Why GSD did not run the commands of the project
  let commandsRefusal: string | undefined

  // Verbose text-mode state
  const toolStartTimes = new Map<string, number>()
  let lastCostData: { costUsd: number; inputTokens: number; outputTokens: number } | undefined
  let thinkingBuffer = ''
  // Streaming state: tracks whether we're inside a text or thinking block
  let inTextBlock = false
  let inThinkingBlock = false

  function buildStructuredResult(): HeadlessJsonResult {
    const duration = Date.now() - startTime
    const finalStatus = classifyHeadlessFinalStatus({ blocked, exitCode, timedOut, recentEvents })
    const status: HeadlessJsonResult['status'] = finalStatus === 'complete' ? 'success' : finalStatus
    return {
      status,
      exitCode,
      sessionId: lastSessionId,
      duration,
      cost: {
        total: cumulativeCostUsd,
        input_tokens: cumulativeInputTokens,
        output_tokens: cumulativeOutputTokens,
        cache_read_tokens: cumulativeCacheReadTokens,
        cache_write_tokens: cumulativeCacheWriteTokens,
      },
      toolCalls: toolCallCount,
      events: totalEvents,
      task: quickTaskDetails?.task ?? quickTaskMetadata?.task,
      branch: quickTaskDetails?.branch ?? quickTaskMetadata?.branch,
      artifacts: quickTaskDetails?.artifacts ?? (quickTaskMetadata ? [quickTaskMetadata.artifact] : undefined),
      commits: quickTaskDetails?.commits,
      // The other formats show it as an event.
      reason: options.outputFormat === 'json' ? commandsRefusal : undefined,
    }
  }

  // Batch JSON emits one object; stream-json emits the same terminal result as
  // a typed JSONL event after the raw RPC event stream.
  function structuredResultLine(): string | undefined {
    const result = buildStructuredResult()
    if (options.outputFormat === 'json') {
      return JSON.stringify(result) + '\n'
    }
    if (options.outputFormat === 'stream-json') {
      return JSON.stringify({ type: 'headless_result', ...result }) + '\n'
    }
    return undefined
  }

  async function emitStructuredResult(): Promise<void> {
    const line = structuredResultLine()
    if (!line) return
    await new Promise<void>((resolve, reject) => {
      process.stdout.write(line, (error) => error ? reject(error) : resolve())
    })
  }

  function emitStructuredResultSync(): void {
    const line = structuredResultLine()
    if (line) writeSync(1, line)
  }

  function trackEvent(event: Record<string, unknown>): void {
    totalEvents++
    const type = String(event.type ?? 'unknown')

    if (type === 'tool_execution_start') {
      toolCallCount++
    }

    // Keep last 20 events for diagnostics
    const detail =
      type === 'tool_execution_start'
        ? String(event.toolName ?? '')
        : type === 'extension_ui_request'
          ? `${event.method}: ${event.title ?? event.message ?? ''}`
          : undefined

    recentEvents.push({ type, timestamp: Date.now(), detail })
    if (recentEvents.length > 20) recentEvents.shift()
  }

  // Client started flag — replaces old stdinWriter null-check
  let clientStarted = false
  // Adapter for AnswerInjector — wraps client.sendUIResponse in a writeToStdin-compatible callback
  // Initialized after client.start(); events won't fire before then
  let injectorStdinAdapter: (data: string) => void = () => {}

  // Supervised mode state
  const pendingResponseTimers = new Map<string, ReturnType<typeof setTimeout>>()
  let supervisedFallback = false
  let stopSupervisedReader: (() => void) | null = null
  const onStdinClose = () => {
    supervisedFallback = true
    process.stderr.write('[headless] Warning: orchestrator stdin closed, falling back to auto-response\n')
  }
  if (options.supervised) {
    process.stdin.on('close', onStdinClose)
  }

  // Completion promise
  let resolveCompletion: () => void
  const completionPromise = new Promise<void>((resolve) => {
    resolveCompletion = resolve
  })

  // Idle timeout — fallback completion detection
  let idleTimer: ReturnType<typeof setTimeout> | null = null
  // A quiet extension may still be working. Wait for its explicit answer.
  let commandSettled = false
  let effectiveIdleTimeout = isNewMilestone
    ? NEW_MILESTONE_IDLE_TIMEOUT_MS
    : isAutoMode
      ? 0
      : IDLE_TIMEOUT_MS

  function resetIdleTimer(): void {
    if (idleTimer) clearTimeout(idleTimer)
    if (
      effectiveIdleTimeout > 0 && toolCallCount > 0 &&
      shouldArmHeadlessIdleTimeout(toolCallCount, interactiveToolCallIds.size, options.command, options.commandArgs)
    ) {
      idleTimer = setTimeout(() => {
        completed = true
        resolveCompletion()
      }, effectiveIdleTimeout)
    }
  }

  // Precompute supervised response timeout
  const responseTimeout = options.responseTimeout ?? 30_000

  // Overall timeout (disabled when options.timeout === 0, e.g. auto-mode)
  let timedOut = false
  const timeoutTimer = options.timeout > 0
    ? setTimeout(() => {
        // A terminal notification that already completed the run wins the race
        // against the deadline — keep its success/blocked outcome.
        if (completed) return
        timedOut = true
        process.stderr.write(`[headless] Timeout after ${options.timeout / 1000}s\n`)
        exitCode = EXIT_ERROR
        resolveCompletion()
      }, options.timeout)
    : null

  let moving = false
  let finishMove: (() => void) | undefined
  // Event handler
  client.onEvent((event) => {
    reportSessionEvent?.(event)
    if (commandSettled || refusedCallStop) return
    const eventObj = event as unknown as Record<string, unknown>
    // Readiness also ends the wait if the move's end notice never arrives.
    if (eventObj.type === 'extensions_ready') finishMove?.()
    // Keep the child's private startup signals out of the event stream and counts.
    if (eventObj.type === 'extension_ui_request' && eventObj.method === 'notify' &&
        (eventObj.message === `${moveSignal}:start` || eventObj.message === `${moveSignal}:end`)) {
      moving = eventObj.message === `${moveSignal}:start`
      if (!moving) finishMove?.()
      return
    }
    // The prompt acknowledgement precedes dispatch. Only this private status
    // clear follows the handler, including its final notification.
    if (eventObj.type === 'extension_ui_request' && eventObj.method === 'setStatus' &&
        ['complete', 'warning', 'error'].some(result => eventObj.statusKey === `${commandSignal}:${result}`)) {
      // A quick command may answer with a warning. Any other command that only warned did not do its work.
      const failed = eventObj.statusKey === `${commandSignal}:error` || hasDeterministicNoWorkTail(recentEvents) ||
        (eventObj.statusKey === `${commandSignal}:warning` && !isQuickCommand(options.command, options.commandArgs))
      if (!completed && !timedOut && (failed || !isQuickTask)) {
        commandSettled = true
        completed = true
        exitCode = blocked ? EXIT_BLOCKED : failed ? EXIT_ERROR : EXIT_SUCCESS
        resolveCompletion()
      }
      return
    }
    trackEvent(eventObj)
    commandsRefusal ??= projectYesRefusal(eventObj) ?? undefined

    // Say it once, as soon as it is known.
    const refusal = folderRefusal(eventObj)
    if (refusal && !refusedFolder) {
      refusedFolder = refusal
      process.stderr.write(`[headless] ${refusal}\n`)
    }

    const eventType = String(eventObj.type ?? '')
    if (isQuickTask && !quickTaskMetadata && eventType === 'extension_ui_request' && eventObj.method === 'notify') {
      quickTaskMetadata = parseQuickTaskNotification(String(eventObj.message ?? ''))
    }
    if (eventType === 'tool_execution_start') {
      const toolCallId = String(eventObj.toolCallId ?? eventObj.id ?? '')
      if (toolCallId && isInteractiveHeadlessTool(String(eventObj.toolName ?? ''))) {
        interactiveToolCallIds.add(toolCallId)
      }
    } else if (eventType === 'tool_execution_end') {
      const toolCallId = String(eventObj.toolCallId ?? eventObj.id ?? '')
      if (toolCallId) {
        interactiveToolCallIds.delete(toolCallId)
      }
    }

    resetIdleTimer()

    // Answer injector: observe events for question metadata
    injector?.observeEvent(eventObj)

    // --json / --output-format stream-json: forward events as JSONL to stdout (filtered if --events)
    // --output-format json (batch mode): suppress streaming, track cost for final result
    if (options.json && options.outputFormat === 'stream-json') {
      if (!options.eventFilter || options.eventFilter.has(eventType)) {
        process.stdout.write(JSON.stringify(eventObj) + '\n')
      }
    } else if (options.outputFormat === 'json') {
      // Batch mode: silently track cost_update events (cumulative-max per K004)
      const eventType = String(eventObj.type ?? '')
      if (eventType === 'cost_update') {
        const data = eventObj as Record<string, unknown>
        const cumCost = data.cumulativeCost as Record<string, unknown> | undefined
        if (cumCost) {
          cumulativeCostUsd = Math.max(cumulativeCostUsd, Number(cumCost.costUsd ?? 0))
          const tokens = data.tokens as Record<string, number> | undefined
          if (tokens) {
            cumulativeInputTokens = Math.max(cumulativeInputTokens, tokens.input ?? 0)
            cumulativeOutputTokens = Math.max(cumulativeOutputTokens, tokens.output ?? 0)
            cumulativeCacheReadTokens = Math.max(cumulativeCacheReadTokens, tokens.cacheRead ?? 0)
            cumulativeCacheWriteTokens = Math.max(cumulativeCacheWriteTokens, tokens.cacheWrite ?? 0)
          }
        }
      }
      // Track sessionId from init_result
      if (eventType === 'init_result') {
        lastSessionId = String((eventObj as Record<string, unknown>).sessionId ?? '')
      }
    } else if (!options.json) {
      // Progress output to stderr with verbose state tracking
      const eventType = String(eventObj.type ?? '')

      // Track cost_update events for agent_end summary
      if (eventType === 'cost_update') {
        const data = eventObj as Record<string, unknown>
        const cumCost = data.cumulativeCost as Record<string, unknown> | undefined
        if (cumCost) {
          const tokens = data.tokens as Record<string, number> | undefined
          lastCostData = {
            costUsd: Number(cumCost.costUsd ?? 0),
            inputTokens: tokens?.input ?? 0,
            outputTokens: tokens?.output ?? 0,
          }
        }
      }

      // Stream assistant text and thinking deltas in verbose mode
      if (eventType === 'message_update') {
        const ame = eventObj.assistantMessageEvent as Record<string, unknown> | undefined
        if (ame && options.verbose) {
          const ameType = String(ame.type ?? '')

          // --- Text streaming ---
          if (ameType === 'text_start') {
            inTextBlock = true
            process.stderr.write(formatTextStart())
          } else if (ameType === 'text_delta') {
            const delta = String(ame.delta ?? ame.text ?? '')
            if (delta) {
              if (!inTextBlock) {
                // Edge case: delta without start
                inTextBlock = true
                process.stderr.write(formatTextStart())
              }
              process.stderr.write(delta)
            }
          } else if (ameType === 'text_end') {
            if (inTextBlock) {
              process.stderr.write(formatTextEnd() + '\n')
              inTextBlock = false
            }
          }

          // --- Thinking streaming ---
          else if (ameType === 'thinking_start') {
            inThinkingBlock = true
            process.stderr.write(formatThinkingStart())
          } else if (ameType === 'thinking_delta') {
            const delta = String(ame.delta ?? ame.text ?? '')
            if (delta) {
              if (!inThinkingBlock) {
                inThinkingBlock = true
                process.stderr.write(formatThinkingStart())
              }
              process.stderr.write(delta)
            }
          } else if (ameType === 'thinking_end') {
            if (inThinkingBlock) {
              process.stderr.write(formatThinkingEnd() + '\n')
              inThinkingBlock = false
            }
          }
        }
        // Non-verbose: accumulate text_delta for truncated one-liner
        else if (ame?.type === 'text_delta') {
          thinkingBuffer += String(ame.delta ?? ame.text ?? '')
        }
      }

      // Track tool execution start timestamps
      if (eventType === 'tool_execution_start') {
        const toolCallId = String(eventObj.toolCallId ?? eventObj.id ?? '')
        if (toolCallId) toolStartTimes.set(toolCallId, Date.now())
      }

      // Close any open streaming blocks before tool calls or message end
      if (options.verbose && (eventType === 'tool_execution_start' || eventType === 'message_end')) {
        if (inTextBlock) {
          process.stderr.write('\n')
          inTextBlock = false
        }
        if (inThinkingBlock) {
          process.stderr.write('\n')
          inThinkingBlock = false
        }
      }
      // Non-verbose: flush accumulated buffer as truncated one-liner
      else if (!options.verbose && thinkingBuffer.trim() &&
          (eventType === 'tool_execution_start' || eventType === 'message_end')) {
        process.stderr.write(formatThinkingLine(thinkingBuffer) + '\n')
        thinkingBuffer = ''
      }

      // Compute tool duration for tool_execution_end
      let toolDuration: number | undefined
      let isToolError = false
      if (eventType === 'tool_execution_end') {
        const toolCallId = String(eventObj.toolCallId ?? eventObj.id ?? '')
        const startTime = toolStartTimes.get(toolCallId)
        if (startTime) {
          toolDuration = Date.now() - startTime
          toolStartTimes.delete(toolCallId)
        }
        isToolError = eventObj.isError === true || eventObj.error != null
      }

      const ctx: ProgressContext = {
        verbose: !!options.verbose,
        toolDuration,
        isError: isToolError,
        lastCost: eventType === 'agent_end' ? lastCostData : undefined,
      }

      const streamOpen = !!options.verbose && (inTextBlock || inThinkingBlock)
      let output = formatProgressOutput(eventObj, ctx, streamOpen)
      // The pause notice of auto mode repeats the text.
      if (output && refusedFolder) output = output.replaceAll(refusedFolder, 'see the reason above')
      if (output) {
        process.stderr.write(output)
        if (streamOpen) {
          inTextBlock = false
          inThinkingBlock = false
        }
      }
    }

    // Later turns are refused too, so no other result can follow. A command with
    // several turns still saves its state and reports a typed outcome: give it time
    // for that. Its pause notice comes before that and does not end the run then.
    const waitsForOutcome = refusedFolder !== undefined && isMultiTurnCommand
    if (refusedFolder && !completed) {
      const end = () => {
        if (completed) return
        refusedCallStop = true
        completed = true
        exitCode = blocked ? EXIT_BLOCKED : EXIT_ERROR
        resolveCompletion()
      }
      if (waitsForOutcome) refusalTimer ??= setTimeout(end, REFUSAL_OUTCOME_WAIT_MS)
      else if (refusal && eventType !== 'message_end') return end()
    }

    // Multi-turn commands normally wait for a workflow outcome. A repeated
    // refusal ends the run and must survive late UI events and crash recovery.
    if (eventObj.type === 'execution_complete' && !completed) {
      refusedCallStop = eventObj.status === 'error' && eventObj.reason === REFUSED_CALL_REASON
      if (isMultiTurnCommand && !refusedCallStop) return
      completed = true
      const status = String(eventObj.status ?? 'success')
      // A blocked notification that raced ahead of this event must keep its
      // exit code — the summary classifies on `blocked`, but the process exit
      // code comes from here (#2987 family: never exit 0 over blocked work).
      if (status === 'timeout') timedOut = true
      exitCode = blocked ? EXIT_BLOCKED : mapStatusToExitCode(status)
      if (eventObj.status === 'blocked') blocked = true
      resolveCompletion()
      return
    }

    // Handle the typed workflow outcome first (ADR-046): the extension reports
    // the run's terminal state as a contract event, so the exit code comes from
    // the event rather than from notification text. Unlike execution_complete
    // this is not a per-turn event — it fires once when auto-mode stops or
    // pauses — so multi-turn commands (auto, next) resolve on it too. The text
    // classifiers below stay as the fallback for a run of an older extension.
    const workflowOutcome = parseWorkflowOutcomeEvent(eventObj)
    if (workflowOutcome && !completed) {
      completed = true
      if (workflowOutcome.status === 'timeout') timedOut = true
      exitCode = workflowOutcome.exitCode
      if (workflowOutcome.status === 'blocked') blocked = true
      resolveCompletion()
      return
    }

    // Blocking command blocks are rendered as assistant messages instead of
    // extension UI notifications, but headless still needs to stop immediately.
    if (eventObj.type !== 'extension_ui_request') {
      if (isBlockedNotification(eventObj)) {
        blocked = true
      }
      if (isTerminalNotification(eventObj) && !waitsForOutcome) {
        const reason = getCommandBlockContent(eventObj)
        if (reason && !completed && !options.json) process.stderr.write(`${reason}\n`)
        completed = true
        exitCode = blocked ? EXIT_BLOCKED : EXIT_SUCCESS
        resolveCompletion()
        return
      }
    }

    // Handle extension_ui_request
    if (eventObj.type === 'extension_ui_request') {
      // State tracking runs regardless of clientStarted: bootstrap-time
      // notifications (e.g. survivor-branch merge failures) arrive before
      // the LLM session begins and must still trip the blocked/terminal gates.
      if (isBlockedNotification(eventObj)) {
        blocked = true
      }

      // Detect "Milestone X ready." for auto-mode chaining
      if (isMilestoneReadyNotification(eventObj)) {
        milestoneReady = true
      }

      if (isTerminalNotification(eventObj) && !waitsForOutcome) {
        completed = true
      }

      if (!clientStarted) {
        // Before the LLM session starts, only state tracking matters.
        // Resolve immediately on terminal; skip UI interaction handling.
        if (completed) {
          exitCode = blocked ? EXIT_BLOCKED : EXIT_SUCCESS
          resolveCompletion()
        }
        return
      }

      // Answer injection: try to handle with pre-supplied answers before supervised/auto
      if (injector && !FIRE_AND_FORGET_METHODS.has(String(eventObj.method ?? ''))) {
        if (injector.tryHandle(eventObj, injectorStdinAdapter)) {
          if (completed) {
            exitCode = blocked ? EXIT_BLOCKED : EXIT_SUCCESS
            resolveCompletion()
          }
          return
        }
      }

      const method = String(eventObj.method ?? '')
      const shouldSupervise = options.supervised && !supervisedFallback
        && !FIRE_AND_FORGET_METHODS.has(method)

      if (shouldSupervise) {
        // Interactive request in supervised mode — let orchestrator respond
        const eventId = String(eventObj.id ?? '')
        const timer = setTimeout(() => {
          pendingResponseTimers.delete(eventId)
          handleExtensionUIRequest(eventObj as unknown as ExtensionUIRequest, client)
          process.stdout.write(JSON.stringify({ type: 'supervised_timeout', id: eventId, method }) + '\n')
        }, responseTimeout)
        pendingResponseTimers.set(eventId, timer)
      } else {
        handleExtensionUIRequest(eventObj as unknown as ExtensionUIRequest, client)
      }

      // If we detected a terminal notification, resolve after responding
      if (completed) {
        exitCode = blocked ? EXIT_BLOCKED : EXIT_SUCCESS
        resolveCompletion()
        return
      }
    }

    // Quick commands: resolve on first agent_end
    if (eventObj.type === 'agent_end' && (isQuickTask || isQuickCommand(options.command, options.commandArgs)) && !completed) {
      completed = true
      resolveCompletion()
      return
    }

    // Long-running commands: agent_end after tool execution — possible completion
    // The idle timer + terminal notification handle this case.
  })

  // Signal handling
  const signalHandler = () => {
    // Use writeSync on fd 2 to guarantee the Interrupted marker reaches
    // consumers before process.exit() truncates pending async writes.
    try {
      writeSync(2, '\n[headless] Interrupted, stopping child process...\n')
    } catch {
      // Fallback to async write if fd 2 is somehow unavailable.
      process.stderr.write('\n[headless] Interrupted, stopping child process...\n')
    }
    interrupted = true
    exitCode = EXIT_CANCELLED
    // Kill child process — don't await, just fire and exit.
    // The main flow may be awaiting a promise that resolves when the child dies,
    // which would race with this handler. Exit synchronously to ensure correct exit code.
    void client.stop().catch((error: unknown) => {
      process.stderr.write(`[headless] Warning: failed to stop child process: ${error instanceof Error ? error.message : String(error)}\n`)
    })
    if (timeoutTimer) clearTimeout(timeoutTimer)
    if (idleTimer) clearTimeout(idleTimer)
    // Preserve a terminal machine-readable result for both JSON output modes.
    emitStructuredResultSync()
    process.exit(exitCode)
  }
  // Use prependListener so our handler runs before pi-coding-agent's
  // LSP-client module-load SIGINT handler, which calls process.exit(0)
  // and would otherwise short-circuit our exit-code-11 contract.
  process.prependListener('SIGINT', signalHandler)
  process.prependListener('SIGTERM', signalHandler)
  // Emit a deterministic readiness marker so test harnesses can wait for
  // the SIGINT handler to be live before sending a signal. writeSync on
  // fd 2 avoids any pipe-buffering race between the marker and subsequent
  // signal delivery.
  try {
    writeSync(2, '[headless] signal-handlers-ready\n')
  } catch {
    process.stderr.write('[headless] signal-handlers-ready\n')
  }

  // Start the RPC session
  try {
    await client.start()
  } catch (err) {
    process.stderr.write(`[headless] Error: Failed to start RPC session: ${err instanceof Error ? err.message : String(err)}\n`)
    if (timeoutTimer) clearTimeout(timeoutTimer)
    process.exit(1)
  }

  // v2 protocol negotiation — attempt init for structured completion events
  let v2Enabled = false
  try {
    await client.init({ clientId: 'gsd-headless' })
    v2Enabled = true
  } catch {
    process.stderr.write('[headless] Warning: v2 init failed, falling back to v1 string-matching\n')
  }

  // The RPC child chose the startup profile and checked the providers. Its stderr is otherwise buffered.
  for (const line of client.getStderr().split(/\r?\n/)) {
    if (line.startsWith('[gsd] Bedrock profile for ') || line.startsWith('[gsd] Bedrock: ') || line.startsWith('[gsd] Could not check ')) {
      // --model is applied below, so the child's own replacement is not what runs.
      process.stderr.write(`${options.model ? line.replace(/; this start uses .*$/, '.') : line}\n`)
    }
  }
  clientStarted = true

  // --resume: resolve session ID and switch to it
  if (options.resumeSession) {
    const projectSessionsDir = getProjectSessionsDir(process.cwd())
    const sessions = await SessionManager.list(process.cwd(), projectSessionsDir)
    const result = resolveResumeSession(sessions, options.resumeSession)
    if (result.error) {
      process.stderr.write(`[headless] Error: ${result.error}\n`)
      await client.stop()
      if (timeoutTimer) clearTimeout(timeoutTimer)
      process.exit(1)
    }
    const matched = result.session!
    const switchResult = await client.switchSession(matched.path)
    if (switchResult.cancelled) {
      process.stderr.write(`[headless] Error: Session switch to '${matched.id}' was cancelled by an extension\n`)
      await client.stop()
      if (timeoutTimer) clearTimeout(timeoutTimer)
      process.exit(1)
    }
    process.stderr.write(`[headless] Resuming session ${matched.id}\n`)
  }

  // Detect child process crash (read-only exit event subscription — not stdin access).
  // Attached before the readiness wait below so a child that dies while the
  // parent is waiting is classified as a crash (termination), never mistaken
  // for a readiness timeout.
  const internalProcess = Reflect.get(client as object, 'process') as ChildProcess | undefined
  if (internalProcess) {
    // A child lost during initialization never had a chance to answer the command.
    const alreadyExited = internalProcess.exitCode != null || internalProcess.signalCode != null
    const onExit = (code: number | null) => {
      moving = false
      if (!completed) {
        if (code === 0 && timedOut) {
          // The overall --timeout fired and cleanup SIGTERMed the child; its
          // clean shutdown must not mask the incomplete run as success (#1967).
          process.stderr.write('[headless] Child exited cleanly (code 0) after timeout — run did not complete\n')
        } else if (code === 0) {
          process.stderr.write('[headless] Child exited cleanly (code 0) without terminal notification\n')
        } else {
          process.stderr.write(`[headless] Child process exited unexpectedly with code ${code ?? 'null'}\n`)
        }
        exitCode = alreadyExited ? EXIT_ERROR : classifyChildExitWithoutTerminal(code, timedOut)
        resolveCompletion()
      }
    }
    if (alreadyExited) onExit(internalProcess.exitCode)
    else internalProcess.on('exit', onExit)
  }

  // Build injector adapter — wraps client.sendUIResponse for AnswerInjector's writeToStdin interface.
  // Wired before the readiness wait below so a request arriving while the
  // parent waits has somewhere to write its answer.
  injectorStdinAdapter = (data: string) => {
    try {
      const parsed = JSON.parse(data.trim())
      if (parsed.type === 'extension_ui_response' && parsed.id) {
        const { id, value, values, confirmed, cancelled } = parsed
        client.sendUIResponse(id, { value, values, confirmed, cancelled })
      }
    } catch {
      process.stderr.write('[headless] Warning: injector adapter received unparseable data\n')
    }
  }

  // Start supervised stdin reader for orchestrator commands
  if (options.supervised) {
    stopSupervisedReader = startSupervisedStdinReader(client, (id) => {
      const timer = pendingResponseTimers.get(id)
      if (timer) {
        clearTimeout(timer)
        pendingResponseTimers.delete(id)
      }
    })
    // Ensure stdin is in flowing mode for JSONL reading
    process.stdin.resume()
  }

  // Wait (bounded) for the child's extensions_ready event before the
  // model lookup or first prompt: session_start handlers, including headless provider
  // registration (the ollama probe awaits under GSD_HEADLESS), must
  // finish first, or the command runs against a registry that is still
  // filling. Race background: #3100.
  const EXTENSIONS_READY_WAIT_MS = 10_000
  async function awaitExtensionReadiness(termination: Promise<void>): Promise<ExtensionReadiness> {
    return waitForExtensionReadiness({
      waitForEvent: async (ms, signal) => {
        const ready = await client.waitForEvent('extensions_ready', ms, { signal })
        if (ready || !moving || signal.aborted) return ready
        process.stderr.write('[headless] Waiting for startup to finish moving the plan files to .gsd/phases/\n')
        await new Promise<void>(resolve => { finishMove = resolve })
        // Later startup hooks can still be registering providers.
        return !signal.aborted && client.waitForEvent('extensions_ready', ms, { signal })
      },
      termination,
      isTerminated: () => completed || timedOut,
      waitMs: EXTENSIONS_READY_WAIT_MS,
      onTimeout: () => {
        process.stderr.write(`[headless] extensions not ready after ${EXTENSIONS_READY_WAIT_MS / 1000}s; sending command anyway\n`)
      },
    })
  }
  const extensionReadiness = await awaitExtensionReadiness(completionPromise)

  // Select after extension registration and session restore. The interactive
  // CLI's warning-and-fallback behavior is unsafe for unattended prompts.
  if (options.model && extensionReadiness !== 'terminated' && !completed && !timedOut) {
    try {
      const { isCustomProvider } = await import('./resources/extensions/gsd/preferences-models.js')
      const available = await client.getAvailableModels()
      const match = findModelOverride(available, options.model, isCustomProvider)
      if (!match) throw new Error(`Model not found: ${options.model}. Use --list-models to see available models.${otherRoutesHint(options.model, available)}`)
      await client.setModel(match.provider, match.id, { persist: false })
      if (options.thinking) await client.setThinkingLevel(options.thinking, { persist: false })
    } catch (err) {
      process.stderr.write(`[headless] Error: ${err instanceof Error ? err.message : String(err)}\n`)
      if (timeoutTimer) clearTimeout(timeoutTimer)
      await client.stop()
      exitCode = EXIT_ERROR
      await emitStructuredResult()
      process.exit(EXIT_ERROR)
    }
  }

  if (reportSessionEvent && extensionReadiness !== 'terminated') {
    // Without an answer the text only names no model.
    sessionModel = await client.getState().then(({ model }) => selectedModel(model), () => sessionModel)
  }

  const preRunMilestoneSnapshot = isNewMilestone && options.auto
    ? captureMilestoneExecutionSnapshot(process.cwd())
    : null

  // Send the command
  const command = buildHeadlessSlashCommand(options, briefHash)
  if (!options.json) {
    process.stderr.write(`[headless] Running ${command}...\n`)
  }
  try {
    // The run may have terminated since the wait resolved; re-check before dispatching.
    if (extensionReadiness !== 'terminated' && !(completed || timedOut)) {
      await client.prompt(command)
    }
  } catch (err) {
    process.stderr.write(`[headless] Error: Failed to send prompt: ${err instanceof Error ? err.message : String(err)}\n`)
    exitCode = EXIT_ERROR
  }

  // Wait for completion
  if (exitCode === EXIT_SUCCESS || exitCode === EXIT_BLOCKED) {
    await completionPromise
  }

  // Auto-mode chaining: if --auto and milestone creation succeeded, send /gsd auto.
  //
  // The chain decision is DB-authoritative. `milestoneReady` (regex on a notify
  // string) is only a fast path — it fires on just one of several planning
  // success branches, so "planning succeeded" frequently does not imply the
  // "ready" text was emitted. When the fast path misses, fall back to querying
  // the milestone readiness changed by this command and chain if it is executable
  // (issue #1295).
  const dbMilestoneReady = preRunMilestoneSnapshot
    ? isMilestoneExecutableInDb(process.cwd(), { changedSince: preRunMilestoneSnapshot })
    : false
  const shouldChainAuto =
    isNewMilestone && options.auto && !blocked && !refusedFolder && exitCode === EXIT_SUCCESS &&
    (milestoneReady || dbMilestoneReady)
  if (shouldChainAuto) {
    if (!options.json) {
      process.stderr.write('[headless] Milestone ready — chaining into auto-mode...\n')
    }

    // Reset completion state for the auto-mode phase.
    // Disable the overall timeout — auto-mode has its own internal supervisor.
    if (timeoutTimer) clearTimeout(timeoutTimer)
    completed = false
    commandSettled = false
    milestoneReady = false
    blocked = false
    isMultiTurnCommand = true
    effectiveIdleTimeout = 0
    resetIdleTimer()
    const autoCompletionPromise = new Promise<void>((resolve) => {
      resolveCompletion = resolve
    })

    try {
      if ((await awaitExtensionReadiness(autoCompletionPromise)) !== 'terminated') {
        await client.prompt('/gsd auto')
      }
    } catch (err) {
      process.stderr.write(`[headless] Error: Failed to start auto-mode: ${err instanceof Error ? err.message : String(err)}\n`)
      exitCode = EXIT_ERROR
    }

    if (exitCode === EXIT_SUCCESS || exitCode === EXIT_BLOCKED) {
      await autoCompletionPromise
    }
  }

  // Whatever ended the run, a refused turn is a failure.
  if (refusedFolder && exitCode === EXIT_SUCCESS) exitCode = EXIT_ERROR

  // Cleanup
  if (timeoutTimer) clearTimeout(timeoutTimer)
  if (idleTimer) clearTimeout(idleTimer)
  if (refusalTimer) clearTimeout(refusalTimer)
  pendingResponseTimers.forEach((timer) => clearTimeout(timer))
  pendingResponseTimers.clear()
  stopSupervisedReader?.()
  process.stdin.removeListener('close', onStdinClose)
  process.removeListener('SIGINT', signalHandler)
  process.removeListener('SIGTERM', signalHandler)

  await client.stop()

  if (isQuickTask) {
    if (!quickTaskMetadata || !quickTaskGitState) {
      if (exitCode !== EXIT_BLOCKED) exitCode = EXIT_ERROR
      process.stderr.write('[headless] Error: Quick task did not start; no task metadata was reported.\n')
    } else {
      const quickResult = collectQuickTaskResult(process.cwd(), quickTaskGitState, quickTaskMetadata)
      quickTaskDetails = quickResult.details
      if (!quickResult.ok) {
        if (exitCode !== EXIT_BLOCKED) exitCode = EXIT_ERROR
        process.stderr.write(`[headless] Error: ${quickResult.error}\n`)
      }
    }
  }

  // #2987: a workflow run that ends parked on an unanswered discussion write
  // gate never finished its work. The durable pending gate lives in the
  // project database and outlives the run, so read it after the child is
  // stopped and reclassify a would-be success as blocked with a resume hint —
  // never `Status: complete` / exit 0 over a parked discussion. An unreadable
  // database is not silently treated as "no gate": the run keeps its outcome
  // but the failed verification is surfaced.
  const isWorkflowRun = !commandSettled && !isQuickTask && !isQuickCommand(options.command, options.commandArgs)
  let pendingGateId: string | null = null
  if (isWorkflowRun && !blocked && exitCode === EXIT_SUCCESS) {
    const gateRead = readPendingWriteGateState(process.cwd())
    if (gateRead.readError) {
      process.stderr.write(`[headless] Warning: could not verify discussion-gate state — ${gateRead.readError}.\n`)
    }
    pendingGateId = gateRead.gateId
  }
  const gateBlock = applyPendingGateBlock({
    blocked,
    exitCode,
    pendingGateId,
    isWorkflowRun,
  })
  if (gateBlock) {
    blocked = true
    exitCode = gateBlock.exitCode
    process.stderr.write(`[headless] Blocked: the run parked on discussion gate "${pendingGateId}" with no answer — no headless session can answer it.\n`)
    process.stderr.write('[headless] Answer the pending discussion interactively (/gsd), then re-run headless; the gate clears once confirmed.\n')
  }

  // Summary
  const duration = ((Date.now() - startTime) / 1000).toFixed(1)
  const status = classifyHeadlessFinalStatus({ blocked, exitCode, timedOut, recentEvents })

  if (refusedCallStop && !refusedFolder) {
    process.stderr.write(`[headless] ${REFUSED_CALL_REASON}\n`)
  }
  process.stderr.write(`[headless] Status: ${status}\n`)
  process.stderr.write(`[headless] Duration: ${duration}s\n`)
  process.stderr.write(`[headless] Events: ${totalEvents} total, ${toolCallCount} tool calls\n`)
  if (options.eventFilter) {
    process.stderr.write(`[headless] Event filter: ${[...options.eventFilter].join(', ')}\n`)
  }
  if (restartCount > 0) {
    process.stderr.write(`[headless] Restarts: ${restartCount}\n`)
  }

  // Answer injection stats
  if (injector) {
    const stats = injector.getStats()
    process.stderr.write(`[headless] Answers: ${stats.questionsAnswered} answered, ${stats.questionsDefaulted} defaulted, ${stats.secretsProvided} secrets\n`)
    for (const warning of injector.getUnusedWarnings()) {
      process.stderr.write(`${warning}\n`)
    }
  }

  // On failure, print last 5 events for diagnostics. A refused turn has its reason already.
  if (exitCode !== 0 && !refusedFolder) {
    // A refusal is there already: as progress, as an event on stdout, or in the result.
    const refusalShown = options.outputFormat !== 'stream-json' || !options.eventFilter || options.eventFilter.has('extension_ui_request')
    const lastFive = recentEvents.slice(-5).filter(({ detail }) => !commandsRefusal || !refusalShown || detail !== `notify: ${commandsRefusal}`)
    if (lastFive.length > 0) {
      process.stderr.write('[headless] Last events:\n')
      for (const e of lastFive) {
        process.stderr.write(`  ${e.type}${e.detail ? `: ${e.detail}` : ''}\n`)
      }
    }
  }

  // Emit structured JSON result in batch mode
  await emitStructuredResult()
  await new Promise<void>(resolve => {
    const deadline = setTimeout(resolve, 1500)
    process.stderr.write('', () => { clearTimeout(deadline); resolve() })
  })

  return { exitCode, interrupted, refusedCallStop: refusedCallStop || refusedFolder !== undefined, totalEvents, toolCallCount, recentEvents: [...recentEvents], status }
}
