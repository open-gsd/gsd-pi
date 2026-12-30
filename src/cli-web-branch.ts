import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync } from 'node:fs'
import { join, resolve, sep } from 'node:path'
import { agentDir as defaultAgentDir, sessionsDir as defaultSessionsDir, webPreferencesPath as defaultWebPreferencesPath } from './app-paths.js'
import { getProjectSessionsDir } from './project-sessions.js'
import { launchWebMode, stopWebMode, type WebModeLaunchStatus, type WebModeStopOptions, type WebModeStopResult } from './web-mode.js'

export interface CliFlags {
  mode?: 'text' | 'json' | 'rpc' | 'mcp'
  print?: boolean
  continue?: boolean
  help?: boolean
  version?: boolean
  noSession?: boolean
  session?: string
  sessionDir?: string
  resumeExact?: { sessionFile: string; sessionId: string }
  worktree?: boolean | string
  model?: string
  thinking?: CliThinkingLevel
  listModels?: string | true
  extensions: string[]
  appendSystemPrompt?: string
  tools?: string[]
  /** --bare: minimal context — suppress CLAUDE.md/AGENTS.md, user skills, prompt templates, themes */
  bare?: boolean
  /** --approve (true) or --no-approve (false): use the project's settings and resources in this run */
  approve?: boolean
  /** --approve-for <root>: a parent GSD process has a yes for this project in this run. Not for users. */
  approveFor?: string
  /** The command line starts with a command word, trust flags aside. Then `messages` is that word and all its arguments. */
  startsWithCommand?: boolean
  /** For `gsd headless`: the whole command line without the trust flags. */
  headlessArgs?: string[]
  messages: string[]
  web?: boolean
  /** Optional project path for web mode: `gsd --web <path>` or `gsd web start <path>` */
  webPath?: string
  /** Custom host to bind web server to: `--host 0.0.0.0` */
  webHost?: string
  /** Custom port for web server: `--port 8080` */
  webPort?: number
  /** Additional allowed origins for CORS: `--allowed-origins http://192.168.1.10:8080` */
  webAllowedOrigins?: string[]
  /** Disable the web launcher's bearer token gate: `--no-auth` */
  webNoAuth?: boolean

  /** Set by `gsd sessions` when the user picks a specific session to resume */
  _selectedSessionPath?: string
}

/** Shared exact open for print and interactive modes: never discard the parsed native identity. */
export function openExactResumeSession<T>(
  sessions: { openExisting(path: string, options: { expectedSessionId: string; expectedCwd: string; sessionDir?: string }): T },
  flags: Pick<CliFlags, 'resumeExact' | 'sessionDir'>,
  cwd: string,
): T {
  if (!flags.resumeExact) throw new Error('Exact resume requires a session file and id')
  return sessions.openExisting(flags.resumeExact.sessionFile, {
    expectedSessionId: flags.resumeExact.sessionId, expectedCwd: cwd, sessionDir: flags.sessionDir,
  })
}

export type CliThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

type WritableLike = Pick<typeof process.stderr, 'write'>

const VALID_THINKING_LEVELS = new Set<CliThinkingLevel>(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

const PASSTHROUGH_SUBCOMMANDS = new Set([
  'config',
  'graph',
  'headless',
  'hermes',
  'install',
  'list',
  'read',
  'remove',
  'quick',
  'sessions',
  'update',
  'upgrade',
  'web',
  'worktree',
  'wt',
])

// After these commands, the trust flags may also follow the word. The other
// commands parse their own arguments, so a trust flag after the word is an error.
const COMMANDS_WITH_APPROVE_FLAGS = new Set(['config', 'install', 'list', 'remove', 'sessions', 'web'])

// The value of these options may be missing.
const OPTIONS_WITH_OPTIONAL_VALUE = new Set(['--list-models', '--web', '--worktree', '-w'])

const TRUST_FLAGS = new Set(['--approve', '--no-approve', '--approve-for'])

type TrustFlags = Pick<CliFlags, 'approve' | 'approveFor'>

/**
 * Takes the trust flag at `index` out of `args` and notes it in `flags`.
 * `--approve-for` goes with its value; a missing value is no error. Returns
 * false when no trust flag is there.
 */
function takeTrustFlag(args: string[], index: number, flags: TrustFlags): boolean {
  const arg = args[index]
  if (arg === '--approve-for') {
    const value = args[index + 1]
    const found = value !== undefined && !value.startsWith('-')
    if (found) flags.approveFor = value
    args.splice(index, found ? 2 : 1)
    return true
  }
  if (arg !== '--approve' && arg !== '--no-approve') return false
  const approve = arg === '--approve'
  if (flags.approve === !approve) throw new Error('Use --approve or --no-approve, not both.')
  flags.approve = approve
  args.splice(index, 1)
  return true
}

/** Takes all trust flags out of `args` and notes them in `flags`. */
function takeTrustFlags(args: string[], flags: TrustFlags): string[] {
  let i = 0
  while (i < args.length) {
    if (!takeTrustFlag(args, i, flags)) i++
  }
  return args
}

function isThinkingLevel(value: string): value is CliThinkingLevel {
  return VALID_THINKING_LEVELS.has(value as CliThinkingLevel)
}

export interface RunWebCliBranchDeps {
  runWebMode?: typeof launchWebMode
  stopWebMode?: (deps: Parameters<typeof stopWebMode>[0], options?: WebModeStopOptions) => WebModeStopResult
  cwd?: () => string
  stderr?: WritableLike
  baseSessionsDir?: string
  agentDir?: string
  webPreferencesPath?: string
  /** Runs after the decision about the project that the browser opens. It gets the folder of that project. */
  prepareLaunch?: (folder: string) => Promise<void>
}

export function parseCliArgs(argv: string[]): CliFlags {
  const flags: CliFlags = { extensions: [], messages: [] }
  const args = argv.slice(2)
  for (let i = 0; i < args.length; i++) {
    if (takeTrustFlag(args, i, flags)) {
      i--
      continue
    }
    const arg = args[i]
    if (OPTIONS_WITH_OPTIONAL_VALUE.has(arg)) {
      // A trust flag between the option and its value must not hide the value.
      while (takeTrustFlag(args, i + 1, flags)) continue
    }
    if (arg === '--mode' && i + 1 < args.length) {
      const mode = args[++i]
      if (mode === 'text' || mode === 'json' || mode === 'rpc' || mode === 'mcp') flags.mode = mode
    } else if (arg === '--print' || arg === '-p') {
      flags.print = true
    } else if (arg === '--continue' || arg === '-c') {
      flags.continue = true
    } else if (arg === '--help' || arg === '-h') {
      flags.help = true
    } else if (arg === '--version' || arg === '-v') {
      flags.version = true
    } else if (arg === '--no-session') {
      flags.noSession = true
    } else if (arg === '--session' && i + 1 < args.length) {
      flags.session = args[++i]
    } else if (arg === '--session-dir' && i + 1 < args.length) {
      flags.sessionDir = args[++i]
    } else if (arg === '--resume-exact') {
      if (i + 2 >= args.length) throw new Error('--resume-exact requires a session file path and session id')
      flags.resumeExact = { sessionFile: args[++i], sessionId: args[++i] }
    } else if (arg === '--worktree' || arg === '-w') {
      // -w with no value → auto-generate name; -w <name> → use that name
      if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
        flags.worktree = args[++i]
      } else {
        flags.worktree = true
      }
    } else if (arg === '--web') {
      flags.web = true
      // Peek at next arg — if it looks like a path (not another flag), capture it
      if (i + 1 < args.length && !args[i + 1].startsWith('-')) {
        flags.webPath = args[++i]
      }
    } else if (arg === '--host' && i + 1 < args.length) {
      flags.webHost = args[++i]
    } else if (arg === '--port' && i + 1 < args.length) {
      const portStr = args[++i]
      const port = parseInt(portStr, 10)
      if (Number.isFinite(port) && port > 0 && port < 65536) {
        flags.webPort = port
      }
    } else if (arg === '--allowed-origins' && i + 1 < args.length) {
      const origins = args[++i].split(',').map(o => o.trim()).filter(Boolean)
      flags.webAllowedOrigins = (flags.webAllowedOrigins ?? []).concat(origins)
    } else if (arg === '--no-auth') {
      flags.webNoAuth = true
    } else if (arg === '--model' && i + 1 < args.length) {
      flags.model = args[++i]
    } else if (arg === '--thinking' && i + 1 < args.length) {
      const level = args[++i]
      if (!isThinkingLevel(level)) {
        throw new Error(`Invalid thinking level "${level}". Valid values: ${[...VALID_THINKING_LEVELS].join(', ')}`)
      }
      flags.thinking = level
    } else if (arg === '--extension' && i + 1 < args.length) {
      flags.extensions.push(args[++i])
    } else if (arg === '--append-system-prompt' && i + 1 < args.length) {
      flags.appendSystemPrompt = args[++i]
    } else if (arg === '--tools' && i + 1 < args.length) {
      flags.tools = args[++i].split(',').map(name => name.trim()).filter(Boolean)
    } else if (arg === '--bare') {
      // Forwarded by the headless orchestrator / MCP session manager to the
      // spawned RPC child (`--mode rpc ... --bare`); must parse at top level.
      flags.bare = true
    } else if (arg === '--list-models') {
      flags.listModels = (i + 1 < args.length && !args[i + 1].startsWith('-')) ? args[++i] : true
    } else if (!arg.startsWith('--') && !arg.startsWith('-')) {
      if (flags.messages.length === 0 && PASSTHROUGH_SUBCOMMANDS.has(arg) && !COMMANDS_WITH_APPROVE_FLAGS.has(arg)) {
        // For these commands the trust flags count only before the command word: they get
        // their arguments as text, so a trust flag after the word is an error.
        const late = args.slice(i + 1).find((next) => TRUST_FLAGS.has(next))
        if (late) throw new Error(`${late} must stand before the command: gsd ${late}${late === '--approve-for' ? ' <project>' : ''} ${arg} ...`)
        if (arg === 'headless') flags.headlessArgs = args
      }
      if (flags.messages.length === 0 && PASSTHROUGH_SUBCOMMANDS.has(arg) && !flags.print && flags.mode === undefined) {
        if (i === 0) flags.startsWithCommand = true
        const rest = args.slice(i + 1)
        flags.messages.push(arg, ...(COMMANDS_WITH_APPROVE_FLAGS.has(arg) ? takeTrustFlags(rest, flags) : rest))
        break
      }
      flags.messages.push(arg)
    } else {
      throw new Error(`Unknown option: ${arg}`)
    }
  }
  if (flags.resumeExact && (flags.noSession || flags.session || flags.continue)) {
    throw new Error('--resume-exact cannot be combined with --no-session, --session, or --continue')
  }
  return flags
}

export function buildHeadlessCommandArgs(flags: Pick<CliFlags, 'messages' | 'model' | 'thinking'>): string[] {
  const args: string[] = []
  if (flags.model) args.push('--model', flags.model)
  if (flags.thinking) args.push('--thinking', flags.thinking)
  args.push(...flags.messages)
  return args
}

export { getProjectSessionsDir } from './project-sessions.js'

export function migrateLegacyFlatSessions(baseSessionsDir: string, projectSessionsDir: string): void {
  if (!existsSync(baseSessionsDir)) return

  try {
    const entries = readdirSync(baseSessionsDir)
    const flatJsonl = entries.filter((file) => file.endsWith('.jsonl'))
    if (flatJsonl.length === 0) return

    mkdirSync(projectSessionsDir, { recursive: true })
    for (const file of flatJsonl) {
      const src = join(baseSessionsDir, file)
      const dst = join(projectSessionsDir, file)
      if (!existsSync(dst)) {
        renameSync(src, dst)
      }
    }
  } catch {
    // Non-fatal — don't block startup if migration fails
  }
}

function emitWebModeFailure(stderr: WritableLike, status: WebModeLaunchStatus): void {
  if (status.ok) return
  stderr.write(`[gsd] Web mode launch failed: ${status.failureReason}\n`)
}

/**
 * Resolve the working directory for context-aware launch detection.
 *
 * If the user has configured a dev root via onboarding and their cwd is inside
 * a project under that dev root, return the one-level-deep project directory.
 * Otherwise, return the cwd unchanged (browser picker handles selection).
 *
 * Edge cases handled:
 * - Missing or unreadable prefs file → cwd unchanged
 * - No devRoot field in prefs → cwd unchanged
 * - devRoot path doesn't exist (stale) → cwd unchanged
 * - cwd IS the devRoot → cwd unchanged (picker selects)
 * - cwd outside devRoot → cwd unchanged
 */
export function resolveContextAwareCwd(currentCwd: string, prefsPath: string): string {
  // 1. Read preferences file
  let prefs: Record<string, unknown>
  try {
    const raw = readFileSync(prefsPath, 'utf-8')
    prefs = JSON.parse(raw)
  } catch {
    return currentCwd
  }

  // 2. Extract devRoot
  const devRoot = prefs.devRoot
  if (typeof devRoot !== 'string' || !devRoot) {
    return currentCwd
  }

  // 3. Resolve both paths to absolute
  const resolvedCwd = resolve(currentCwd)
  const resolvedDevRoot = resolve(devRoot)

  // 4. Check devRoot still exists
  if (!existsSync(resolvedDevRoot)) {
    return currentCwd
  }

  // 5. If cwd IS the devRoot → unchanged (picker handles selection)
  if (resolvedCwd === resolvedDevRoot) {
    return currentCwd
  }

  // 6. If cwd is inside devRoot, extract one-level-deep project directory
  const prefix = resolvedDevRoot + sep
  if (resolvedCwd.startsWith(prefix)) {
    const relative = resolvedCwd.slice(prefix.length)
    const firstSegment = relative.split(sep)[0]
    if (firstSegment) {
      return join(resolvedDevRoot, firstSegment)
    }
  }

  // 7. cwd outside devRoot → unchanged
  return currentCwd
}

export type RunWebCliBranchResult =
  | { handled: false }
  | {
      handled: true
      exitCode: number
      action: 'start'
      status: WebModeLaunchStatus
      launchInputs: { cwd: string; projectSessionsDir: string; agentDir: string }
    }
  | {
      handled: true
      exitCode: number
      action: 'stop'
      stopResult: WebModeStopResult
    }

export async function runWebCliBranch(
  flags: CliFlags,
  deps: RunWebCliBranchDeps = {},
): Promise<RunWebCliBranchResult> {
  // Handle `gsd web stop [path|--all]` subcommand
  if (flags.messages[0] === 'web' && flags.messages[1] === 'stop') {
    const stderr = deps.stderr ?? process.stderr
    const stopArg = flags.messages[2]
    const isAll = stopArg === 'all'
    const stopCwd = stopArg && !isAll ? resolve((deps.cwd ?? (() => process.cwd()))(), stopArg) : undefined
    const stopResult = (deps.stopWebMode ?? stopWebMode)({ stderr }, {
      projectCwd: stopCwd,
      all: isAll,
    })
    return {
      handled: true,
      exitCode: stopResult.ok ? 0 : 1,
      action: 'stop',
      stopResult,
    }
  }

  // `gsd web [start] [path]` is an alias for `gsd --web [path]`
  // Matches: `gsd web`, `gsd web start`, `gsd web start <path>`, `gsd web <path>`
  const isWebSubcommand = flags.messages[0] === 'web' && flags.messages[1] !== 'stop'
  if (!flags.web && !isWebSubcommand) {
    return { handled: false }
  }

  const stderr = deps.stderr ?? process.stderr
  const defaultCwd = (deps.cwd ?? (() => process.cwd()))()

  // Resolve project path from multiple forms:
  //   gsd --web <path>           → flags.webPath
  //   gsd web start <path>       → messages[2]
  //   gsd web <path>             → messages[1] (when not "start")
  let webPath = flags.webPath
  if (!webPath && isWebSubcommand) {
    if (flags.messages[1] === 'start') {
      webPath = flags.messages[2]
    } else if (flags.messages[1]) {
      webPath = flags.messages[1]
    }
  }

  let currentCwd: string
  if (webPath) {
    currentCwd = resolve(defaultCwd, webPath)
    const checkExists = existsSync
    if (!checkExists(currentCwd)) {
      stderr.write(`[gsd] Project path does not exist: ${currentCwd}\n`)
      return {
        handled: true,
        exitCode: 1,
        action: 'start',
        status: {
          mode: 'web',
          ok: false,
          cwd: currentCwd,
          projectSessionsDir: '',
          host: '127.0.0.1',
          port: null,
          url: null,
          hostKind: 'unresolved',
          hostPath: null,
          hostRoot: null,
          failureReason: `project path does not exist: ${currentCwd}`,
        },
        launchInputs: { cwd: currentCwd, projectSessionsDir: '', agentDir: deps.agentDir ?? defaultAgentDir },
      }
    }
    stderr.write(`[gsd] Using project path: ${currentCwd}\n`)
  } else {
    currentCwd = defaultCwd
  }

  // Context-aware launch: if cwd is inside a project under the configured dev root,
  // resolve to the project directory so the browser opens directly into it
  currentCwd = resolveContextAwareCwd(currentCwd, deps.webPreferencesPath ?? defaultWebPreferencesPath)

  const baseSessionsDir = deps.baseSessionsDir ?? defaultSessionsDir
  const agentDir = deps.agentDir ?? defaultAgentDir
  const projectSessionsDir = getProjectSessionsDir(currentCwd, baseSessionsDir)
  // The decision, also a flag, is for the project that the browser opens, not for
  // the current folder. The terminal does not ask: each session of the web host
  // tells in the browser what it skips.
  const { decideProjectTrust, projectTrustFlag } = await import('./resources/shared/project-trust.js')
  decideProjectTrust({ folder: currentCwd, agentDir, flag: projectTrustFlag({ ...flags, noApprove: flags.approve === false }) })
  await deps.prepareLaunch?.(currentCwd)

  migrateLegacyFlatSessions(baseSessionsDir, projectSessionsDir)
  const launchOptions: Parameters<typeof launchWebMode>[0] = {
    cwd: currentCwd,
    projectSessionsDir,
    agentDir,
    host: flags.webHost,
    port: flags.webPort,
    allowedOrigins: flags.webAllowedOrigins,
  }
  if (flags.webNoAuth !== undefined) {
    launchOptions.noAuth = flags.webNoAuth
  }

  const status = await (deps.runWebMode ?? launchWebMode)(launchOptions)

  if (!status.ok) {
    emitWebModeFailure(stderr, status)
  }

  return {
    handled: true,
    exitCode: status.ok ? 0 : 1,
    action: 'start',
    status,
    launchInputs: {
      cwd: currentCwd,
      projectSessionsDir,
      agentDir,
    },
  }
}
