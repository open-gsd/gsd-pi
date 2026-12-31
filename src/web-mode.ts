import { randomBytes } from 'node:crypto'
import { exec, execFile, spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { closeSync, existsSync, openSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { createServer, isIP } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { appRoot, webPidFilePath as defaultWebPidFilePath } from './app-paths.js'
import { checkStoredProcess, processScope, processStartIdentity, readProcessStart } from './resources/extensions/gsd/process-start-identity.js'

const DEFAULT_HOST = '127.0.0.1'
const DEFAULT_PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')

/** Open a URL in the user's default browser. */
function openBrowser(url: string): void {
  if (process.platform === 'win32') {
    // PowerShell's Start-Process handles URLs with '&' safely; cmd /c start does not.
    execFile('powershell', ['-c', `Start-Process '${url.replace(/'/g, "''")}'`], { windowsHide: true }, () => {})
  } else {
    const cmd = process.platform === 'darwin' ? 'open' : 'xdg-open'
    execFile(cmd, [url], () => {})
  }
}

type WritableLike = Pick<typeof process.stderr, 'write'>

type ResourceBootstrapLike = {
  initResources: (agentDir: string) => void
}

type SpawnedChildLike = Pick<ChildProcess, 'once' | 'unref' | 'pid' | 'kill'>

/** Outcome of a child process exiting on its own. */
interface ChildExitInfo {
  code: number | null
  signal: NodeJS.Signals | null
}

/** Largest slice of the host log we fold into a failure reason. */
const HOST_LOG_TAIL_BYTES = 4_096

export interface WebModeLaunchOptions {
  cwd: string
  projectSessionsDir: string
  agentDir: string
  packageRoot?: string
  host?: string
  port?: number
  /** Additional allowed origins for CORS (forwarded as GSD_WEB_ALLOWED_ORIGINS). */
  allowedOrigins?: string[]
  /** Disable web bearer-token auth for externally protected deployments. */
  noAuth?: boolean
}

export interface ResolvedWebHostBootstrap {
  ok: true
  kind: 'packaged-standalone' | 'source-dev'
  packageRoot: string
  hostRoot: string
  entryPath: string
}

export interface UnresolvedWebHostBootstrap {
  ok: false
  packageRoot: string
  reason: string
  candidates: string[]
}

export type WebHostBootstrap = ResolvedWebHostBootstrap | UnresolvedWebHostBootstrap

export interface WebModeLaunchSuccess {
  mode: 'web'
  ok: true
  cwd: string
  projectSessionsDir: string
  host: string
  port: number
  url: string
  hostKind: ResolvedWebHostBootstrap['kind']
  hostPath: string
  hostRoot: string
}

export interface WebModeLaunchFailure {
  mode: 'web'
  ok: false
  cwd: string
  projectSessionsDir: string
  host: string
  port: number | null
  url: string | null
  hostKind: ResolvedWebHostBootstrap['kind'] | 'unresolved'
  hostPath: string | null
  hostRoot: string | null
  failureReason: string
  candidates?: string[]
}

export type WebModeLaunchStatus = WebModeLaunchSuccess | WebModeLaunchFailure

export interface WebModeDeps {
  existsSync?: (path: string) => boolean
  initResources?: (agentDir: string) => void
  resolvePort?: (host: string) => Promise<number>
  spawn?: (command: string, args: readonly string[], options: SpawnOptions) => SpawnedChildLike
  waitForBootReady?: (url: string) => Promise<void>
  openBrowser?: (url: string) => void
  stderr?: WritableLike
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  execPath?: string
  pidFilePath?: string
  writePidFile?: (path: string, pid: number) => void
  readPidFile?: (path: string) => number | null
  deletePidFile?: (path: string) => void
  /** Override process.kill for testing (avoids sending real signals to arbitrary PIDs). */
  kill?: (pid: number, signal: string | number) => void
  /** Path to the multi-instance registry JSON (for testing). */
  registryPath?: string
  /**
   * Directory the spawned host's stderr log is written to (defaults to the OS
   * temp dir). The launcher detaches the child and then `process.exit()`s, so
   * the child's stderr is redirected to a file rather than a pipe — a pipe
   * whose reader has exited would crash the long-lived host with EPIPE. The
   * log is tailed into the failure reason when boot fails.
   */
  hostLogDir?: string
}

export interface WebModeStopResult {
  ok: boolean
  reason?: string
  /** How many instances were stopped (relevant for --all) */
  stoppedCount?: number
}

// ─── Instance Registry ──────────────────────────────────────────────────────

export interface WebInstanceEntry {
  pid: number
  port: number
  url: string
  cwd: string
  startedAt: string
  /** Start identity of the server process and the scope of its number. Missing in records of older versions. */
  processStartIdentity?: string | null
  processScope?: string | null
}

export type WebInstanceRegistry = Record<string, WebInstanceEntry>

const WEB_INSTANCES_PATH = join(appRoot, 'web-instances.json')

export function readInstanceRegistry(registryPath = WEB_INSTANCES_PATH): WebInstanceRegistry {
  try {
    const registry = JSON.parse(readFileSync(registryPath, 'utf8')) as WebInstanceRegistry
    // An entry without a process number names no server.
    return Object.fromEntries(Object.entries(registry).filter(([, entry]) => Number.isInteger(entry?.pid)))
  } catch {
    return {}
  }
}

function writeInstanceRegistry(registry: WebInstanceRegistry, registryPath = WEB_INSTANCES_PATH): void {
  writeFileSync(registryPath, JSON.stringify(registry, null, 2), 'utf8')
}

export function registerInstance(cwd: string, entry: Omit<WebInstanceEntry, 'cwd' | 'startedAt'>, registryPath = WEB_INSTANCES_PATH): void {
  const registry = readInstanceRegistry(registryPath)
  registry[resolve(cwd)] = {
    ...entry,
    cwd: resolve(cwd),
    startedAt: new Date().toISOString(),
  }
  writeInstanceRegistry(registry, registryPath)
}

export function unregisterInstance(cwd: string, registryPath = WEB_INSTANCES_PATH): void {
  const registry = readInstanceRegistry(registryPath)
  delete registry[resolve(cwd)]
  writeInstanceRegistry(registry, registryPath)
}

/** Stop the saved process only if it is still the web server that GSD started. */
function stopSavedProcess(
  pid: number,
  entry: WebInstanceEntry | undefined,
  killFn: (pid: number, signal: string | number) => void = process.kill,
): 'killed' | 'already-dead' | 'unverified' | { error: string } {
  const isGone = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code === 'ESRCH'
  try {
    killFn(pid, 0)
  } catch (error) {
    if (isGone(error)) return 'already-dead'
    // The process exists but refuses the probe. The check below decides.
  }
  const match = entry
    ? checkStoredProcess(entry.processStartIdentity, readProcessStart(pid, true), entry.processScope, entry.startedAt)
    : 'unknown'
  if (match === 'another') return 'already-dead'
  if (match === 'unknown') return 'unverified'
  try {
    killFn(pid, 'SIGTERM')
    return 'killed'
  } catch (error) {
    if (isGone(error)) return 'already-dead'
    return { error: error instanceof Error ? error.message : String(error) }
  }
}

function unverifiedMessage(pid: number, cwd: string): string {
  return `[gsd] Could not verify that process ${pid} is the web server for ${cwd}, so GSD left it running and kept the record.\n`
    + `[gsd] If it is your GSD web server, end it yourself. If not, remove the entry for this folder from ${WEB_INSTANCES_PATH}.\n`
}

export function writePidFile(filePath: string, pid: number): void {
  writeFileSync(filePath, String(pid), 'utf8')
}

export function readPidFile(filePath: string): number | null {
  try {
    const content = readFileSync(filePath, 'utf8').trim()
    const pid = parseInt(content, 10)
    return Number.isFinite(pid) && pid > 0 ? pid : null
  } catch {
    return null
  }
}

export function deletePidFile(filePath: string): void {
  try {
    unlinkSync(filePath)
  } catch {
    // Non-fatal — file may already be gone
  }
}

export interface WebModeStopOptions {
  /** Stop instance for a specific project path */
  projectCwd?: string
  /** Stop all running instances */
  all?: boolean
}

export function stopWebMode(deps: Pick<WebModeDeps, 'pidFilePath' | 'readPidFile' | 'deletePidFile' | 'stderr' | 'kill'> = {}, options: WebModeStopOptions = {}): WebModeStopResult {
  const stderr = deps.stderr ?? process.stderr
  const killFn = deps.kill ?? process.kill

  // ── Stop all instances ──────────────────────────────────────────────
  if (options.all) {
    const registry = readInstanceRegistry()
    const entries = Object.entries(registry)
    if (entries.length === 0) {
      // Fall back to legacy PID file
      return stopLegacyPidFile(deps)
    }
    let stopped = 0
    let unverified = 0
    for (const [cwd, entry] of entries) {
      const result = stopSavedProcess(entry.pid, entry, killFn)
      if (result === 'unverified') {
        stderr.write(unverifiedMessage(entry.pid, cwd))
        unverified++
        continue
      }
      if (result === 'killed') {
        stderr.write(`[gsd] Stopped web server for ${cwd} (pid=${entry.pid})\n`)
        stopped++
      } else if (result === 'already-dead') {
        stderr.write(`[gsd] Web server for ${cwd} was already stopped (pid=${entry.pid})\n`)
        stopped++
      } else {
        stderr.write(`[gsd] Failed to stop web server for ${cwd}: ${result.error}\n`)
      }
      unregisterInstance(cwd)
    }
    // Also clean up legacy PID file, unless it may name a process that was left running
    const deletePid = deps.deletePidFile ?? deletePidFile
    const pidFilePath = deps.pidFilePath ?? defaultWebPidFilePath
    if (unverified === 0) deletePid(pidFilePath)
    stderr.write(`[gsd] Stopped ${stopped} instance${stopped === 1 ? '' : 's'}.\n`)
    return unverified === 0 ? { ok: true, stoppedCount: stopped } : { ok: false, reason: 'unverified', stoppedCount: stopped }
  }

  // ── Stop specific project ──────────────────────────────────────────
  if (options.projectCwd) {
    const resolvedCwd = resolve(options.projectCwd)
    const registry = readInstanceRegistry()
    const entry = registry[resolvedCwd]
    if (!entry) {
      stderr.write(`[gsd] No web server running for ${resolvedCwd}\n`)
      return { ok: false, reason: 'not-found' }
    }
    const result = stopSavedProcess(entry.pid, entry, killFn)
    if (result === 'unverified') {
      stderr.write(unverifiedMessage(entry.pid, resolvedCwd))
      return { ok: false, reason: 'unverified' }
    }
    unregisterInstance(resolvedCwd)
    if (result === 'killed') {
      stderr.write(`[gsd] Stopped web server for ${resolvedCwd} (pid=${entry.pid})\n`)
      return { ok: true, stoppedCount: 1 }
    } else if (result === 'already-dead') {
      stderr.write(`[gsd] Web server for ${resolvedCwd} was already stopped — cleared stale entry.\n`)
      return { ok: true, stoppedCount: 1 }
    } else {
      stderr.write(`[gsd] Failed to stop web server for ${resolvedCwd}: ${result.error}\n`)
      return { ok: false, reason: result.error }
    }
  }

  // ── Default: stop via legacy PID file (backward compat) ─────────────
  return stopLegacyPidFile(deps)
}

function stopLegacyPidFile(deps: Pick<WebModeDeps, 'pidFilePath' | 'readPidFile' | 'deletePidFile' | 'stderr' | 'kill'>): WebModeStopResult {
  const stderr = deps.stderr ?? process.stderr
  const pidFilePath = deps.pidFilePath ?? defaultWebPidFilePath
  const readPid = deps.readPidFile ?? readPidFile
  const deletePid = deps.deletePidFile ?? deletePidFile
  const killFn = deps.kill ?? process.kill

  const pid = readPid(pidFilePath)
  if (pid === null) {
    stderr.write(`[gsd] Web server is not running (no PID file found)\n`)
    return { ok: false, reason: 'no-pid-file' }
  }

  stderr.write(`[gsd] Stopping web server (pid=${pid})…\n`)

  // The file holds only a number. The newest registry entry with that number has the identity.
  const entry = Object.values(readInstanceRegistry())
    .filter((candidate) => candidate.pid === pid && !Number.isNaN(Date.parse(candidate.startedAt)))
    .sort((a, b) => Date.parse(b.startedAt) - Date.parse(a.startedAt))[0]
  const result = stopSavedProcess(pid, entry, killFn)
  if (result === 'unverified') {
    stderr.write(`[gsd] Could not verify that this process is the GSD web server, so GSD left it running and kept the record.\n`)
    stderr.write(`[gsd] If it is your GSD web server, end it yourself. If not, delete ${pidFilePath}.\n`)
    return { ok: false, reason: 'unverified' }
  }
  deletePid(pidFilePath)
  if (result === 'killed') {
    stderr.write(`[gsd] Web server stopped.\n`)
    return { ok: true }
  } else if (result === 'already-dead') {
    stderr.write(`[gsd] Web server was already stopped — cleared stale PID file.\n`)
    return { ok: true }
  } else {
    stderr.write(`[gsd] Failed to stop web server: ${result.error}\n`)
    return { ok: false, reason: result.error }
  }
}

async function loadResourceBootstrap(): Promise<ResourceBootstrapLike> {
  const mod = await import('./resource-loader.js')
  return {
    initResources: mod.initResources,
  }
}

function resolveWebHostBootstrap(options: {
  packageRoot?: string
  existsSync?: (path: string) => boolean
} = {}): WebHostBootstrap {
  const packageRoot = options.packageRoot ?? DEFAULT_PACKAGE_ROOT
  const checkExists = options.existsSync ?? existsSync
  const packagedStandaloneServer = join(packageRoot, 'dist', 'web', 'standalone', 'server.js')
  if (checkExists(packagedStandaloneServer)) {
    return {
      ok: true,
      kind: 'packaged-standalone',
      packageRoot,
      hostRoot: join(packageRoot, 'dist', 'web', 'standalone'),
      entryPath: packagedStandaloneServer,
    }
  }

  const sourceWebRoot = join(packageRoot, 'web')
  const sourceManifest = join(sourceWebRoot, 'package.json')
  if (checkExists(sourceManifest)) {
    return {
      ok: true,
      kind: 'source-dev',
      packageRoot,
      hostRoot: sourceWebRoot,
      entryPath: sourceManifest,
    }
  }

  return {
    ok: false,
    packageRoot,
    reason: 'host bootstrap not found',
    candidates: [packagedStandaloneServer, sourceManifest],
  }
}

async function reserveWebPort(host = DEFAULT_HOST): Promise<number> {
  return await new Promise<number>((resolvePort, reject) => {
    const server = createServer()
    server.unref()
    server.once('error', reject)
    server.listen(0, host, () => {
      const address = server.address()
      if (!address || typeof address === 'string') {
        server.close(() => reject(new Error('failed to determine reserved web port')))
        return
      }
      server.close((error) => {
        if (error) {
          reject(error)
          return
        }
        resolvePort(address.port)
      })
    })
  })
}

function getSpawnCommandForSourceHost(platform: NodeJS.Platform): string {
  return platform === 'win32' ? 'npm.cmd' : 'npm'
}

function needsWindowsShell(command: string, platform: NodeJS.Platform): boolean {
  return platform === 'win32' && /\.(cmd|bat)$/i.test(command)
}

function formatLaunchStatus(status: WebModeLaunchStatus): string {
  // `listen` is the real bind target (host:port); `entry` is the spawned host
  // script/manifest path. These were previously conflated under a single
  // misleading `host=<entryPath>` field, which sent every reader chasing an
  // argv-parsing red herring when the real failure was elsewhere.
  const listen = `${status.host}:${status.port ?? 'n/a'}`
  if (status.ok) {
    return `[gsd] Web mode startup: status=started cwd=${status.cwd} port=${status.port} listen=${listen} entry=${status.hostPath} kind=${status.hostKind} url=${status.url}\n`
  }

  return `[gsd] Web mode startup: status=failed cwd=${status.cwd} port=${status.port ?? 'n/a'} listen=${listen} entry=${status.hostPath ?? 'unresolved'} kind=${status.hostKind} reason=${status.failureReason}\n`
}

function emitLaunchStatus(stderr: WritableLike, status: WebModeLaunchStatus): void {
  stderr.write(formatLaunchStatus(status))
}

function isWebNoAuthEnabled(env: NodeJS.ProcessEnv): boolean {
  return env.GSD_WEB_NO_AUTH === '1'
}

function unauthenticatedLanRefusalReason(host: string): string {
  return [
    `refusing to disable auth on non-loopback host ${host}: this exposes terminal and file APIs to the network. Bind to 127.0.0.1, keep token auth on, or set GSD_WEB_ALLOW_UNAUTHENTICATED_LAN=1 to override. --no-auth alone is not enough.`,
    'Unix: GSD_WEB_ALLOW_UNAUTHENTICATED_LAN=1 gsd --web --host 0.0.0.0 --no-auth',
    'PowerShell: $env:GSD_WEB_ALLOW_UNAUTHENTICATED_LAN="1"; gsd --web --host 0.0.0.0 --no-auth',
    'CMD: set GSD_WEB_ALLOW_UNAUTHENTICATED_LAN=1',
    '     gsd --web --host 0.0.0.0 --no-auth',
    'See docs/user-docs/web-interface.md.',
  ].join('\n')
}

function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase()
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]' || (isIP(h) === 4 && h.startsWith('127.'))
}

function buildSpawnSpec(
  resolution: ResolvedWebHostBootstrap,
  host: string,
  port: number,
  platform: NodeJS.Platform,
  execPath: string,
  trustArgs: string[],
): { command: string; args: string[]; cwd: string } {
  if (resolution.kind === 'packaged-standalone') {
    return {
      command: execPath,
      args: [resolution.entryPath, ...trustArgs],
      cwd: resolution.hostRoot,
    }
  }

  return {
    command: getSpawnCommandForSourceHost(platform),
    // Next 16 `next dev` defaults to Turbopack, which rejects web/next.config.mjs's
    // webpack config (extensionAlias). Builds already use --webpack; match it (#3280).
    args: ['run', 'dev', '--', '--webpack', '--hostname', host, '--port', String(port)],
    cwd: resolution.hostRoot,
  }
}

async function spawnDetachedProcess(
  spawnCommand: (command: string, args: readonly string[], options: SpawnOptions) => SpawnedChildLike,
  command: string,
  args: string[],
  options: SpawnOptions,
): Promise<{ ok: true; child: SpawnedChildLike; exited: Promise<ChildExitInfo> } | { ok: false; error: unknown }> {
  return await new Promise((resolve) => {
    try {
      const child = spawnCommand(command, args, options)

      // A child that dies in <1s (e.g. `Cannot find module 'next'`) must be
      // noticed immediately. Without this, `waitForBootReady` polls a dead
      // address for the full 180s window before reporting `ECONNREFUSED`.
      const exited = new Promise<ChildExitInfo>((resolveExit) => {
        child.once?.('exit', (code: number | null, signal: NodeJS.Signals | null) =>
          resolveExit({ code: code ?? null, signal: signal ?? null }),
        )
      })

      let settled = false
      const finish = (result: { ok: true; child: SpawnedChildLike; exited: Promise<ChildExitInfo> } | { ok: false; error: unknown }) => {
        if (settled) return
        settled = true
        resolve(result)
      }

      child.once?.('error', (error) => finish({ ok: false, error }))
      setImmediate(() => finish({ ok: true, child, exited }))
    } catch (error) {
      resolve({ ok: false, error })
    }
  })
}

/** Best-effort terminate a child on a failed launch so we don't leak orphans. */
function terminateChild(child: SpawnedChildLike): void {
  try {
    child.kill?.('SIGTERM')
  } catch {
    // Child may already be gone — nothing to clean up.
  }
  const escalation = setTimeout(() => {
    try {
      child.kill?.('SIGKILL')
    } catch {
      // Already reaped.
    }
  }, 2_000)
  escalation.unref?.()
}

async function requestLocalJson(url: string, timeoutMs: number, authToken?: string): Promise<{ statusCode: number; body: string }> {
  return await new Promise((resolve, reject) => {
    const headers: Record<string, string> = {
      Accept: 'application/json',
      // Keep launch readiness on the cheapest uncompressed path. The
      // packaged host can spend noticeable time compressing the large boot
      // snapshot, which adds avoidable startup jitter for a local health
      // check that only needs the JSON payload itself.
      'Accept-Encoding': 'identity',
    }
    if (authToken) {
      headers['Authorization'] = `Bearer ${authToken}`
    }
    const request = httpRequest(
      url,
      {
        method: 'GET',
        headers,
      },
      (response) => {
        const statusCode = response.statusCode ?? 0
        let body = ''
        response.setEncoding('utf8')
        response.on('data', (chunk) => {
          body += chunk
        })
        response.on('end', () => resolve({ statusCode, body }))
      },
    )

    request.setTimeout(timeoutMs, () => {
      request.destroy(new Error(`request timed out after ${timeoutMs}ms`))
    })
    request.once('error', reject)
    request.end()
  })
}

async function waitForBootReady(url: string, timeoutMs = 180_000, stderr?: WritableLike, authToken?: string): Promise<void> {
  const deadline = Date.now() + timeoutMs
  const startedAt = Date.now()
  let lastError: string | null = null
  let lastBody: string | null = null
  let hostUp = false
  let consecutive5xx = 0
  const MAX_CONSECUTIVE_5XX = 3
  // Print a progress dot every N ms while waiting so the terminal isn't silent
  const TICKER_INTERVAL_MS = 5_000
  let lastTickAt = startedAt

  const elapsed = () => `${Math.round((Date.now() - startedAt) / 1000)}s`

  while (Date.now() < deadline) {
    try {
      // Give the packaged host enough time to finish a cold /api/boot render.
      const response = await requestLocalJson(`${url}/api/boot`, 45_000, authToken)

      if (response.statusCode >= 200 && response.statusCode < 300) {
        if (!hostUp) {
          hostUp = true
          stderr?.write(`[gsd] Web host ready.\n`)
        }
        consecutive5xx = 0
        // Host responded successfully — it's ready for the browser
        return
      } else if (response.statusCode >= 500) {
        consecutive5xx++
        lastError = `http ${response.statusCode}`
        lastBody = response.body || null
        if (consecutive5xx >= MAX_CONSECUTIVE_5XX) {
          const detail = lastBody ? `: ${lastBody.slice(0, 500)}` : ''
          throw new Error(
            `boot route returned ${MAX_CONSECUTIVE_5XX} consecutive 5xx responses (last: ${response.statusCode})${detail}`,
          )
        }
      } else {
        consecutive5xx = 0
        lastError = `http ${response.statusCode}`
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('boot route returned')) {
        throw error
      }
      // Connection refused, timeout, etc. — transient during cold start
      consecutive5xx = 0
      lastError = error instanceof Error ? error.message : String(error)
    }

    // Emit a heartbeat line every TICKER_INTERVAL_MS to show we're alive
    const now = Date.now()
    if (now - lastTickAt >= TICKER_INTERVAL_MS) {
      lastTickAt = now
      if (hostUp) {
        stderr?.write(`[gsd] Still waiting… (${elapsed()})\n`)
      } else {
        stderr?.write(`[gsd] Waiting for web host… (${elapsed()})\n`)
      }
    }

    await new Promise((resolve) => setTimeout(resolve, 250))
  }

  throw new Error(lastError ?? 'timed out waiting for boot readiness')
}

/**
 * If a previous web server instance is registered for the same `cwd`, attempt
 * to kill it and remove its registry entry so the new launch can bind the port
 * cleanly.  This handles the "orphan process" scenario where a prior `gsd --web`
 * was terminated without clean shutdown (e.g. terminal closed).  A process that
 * GSD cannot verify is left running, and the launch continues.
 */
function cleanupStaleInstance(cwd: string, stderr: WritableLike, registryPath?: string, killFn?: WebModeDeps['kill']): void {
  const registry = readInstanceRegistry(registryPath)
  const key = resolve(cwd)
  const stale = registry[key]
  if (!stale) return

  stderr.write(`[gsd] Cleaning up stale web server for ${key} (pid=${stale.pid}, port=${stale.port})…\n`)
  const result = stopSavedProcess(stale.pid, stale, killFn)
  if (result === 'unverified') {
    // Keep the record: it is replaced only if the new launch succeeds.
    stderr.write(`[gsd] Could not verify that process ${stale.pid} is the earlier web server (${stale.url}), so GSD left it running. If it is, end it yourself.\n`)
    return
  }
  if (result === 'killed') {
    stderr.write(`[gsd] Killed stale web server (pid=${stale.pid}).\n`)
  } else if (result === 'already-dead') {
    stderr.write(`[gsd] Stale web server was already stopped (pid=${stale.pid}) — clearing entry.\n`)
  } else {
    stderr.write(`[gsd] Could not kill stale web server (pid=${stale.pid}): ${result.error}\n`)
  }
  unregisterInstance(cwd, registryPath)
}

export async function launchWebMode(
  options: WebModeLaunchOptions,
  deps: WebModeDeps = {},
): Promise<WebModeLaunchStatus> {
  const stderr = deps.stderr ?? process.stderr
  const host = options.host ?? DEFAULT_HOST
  const resolution = resolveWebHostBootstrap({
    packageRoot: options.packageRoot,
    existsSync: deps.existsSync,
  })

  if (!resolution.ok) {
    const failure: WebModeLaunchFailure = {
      mode: 'web',
      ok: false,
      cwd: options.cwd,
      projectSessionsDir: options.projectSessionsDir,
      host,
      port: null,
      url: null,
      hostKind: 'unresolved',
      hostPath: null,
      hostRoot: null,
      failureReason: `${resolution.reason}; checked=${resolution.candidates.join(',')}`,
      candidates: resolution.candidates,
    }
    emitLaunchStatus(stderr, failure)
    return failure
  }

  stderr.write(`[gsd] Starting web mode…\n`)

  const baseEnv = deps.env ?? process.env
  const noAuth = options.noAuth ?? isWebNoAuthEnabled(baseEnv)
  if (noAuth && !isLoopbackHost(host) && baseEnv.GSD_WEB_ALLOW_UNAUTHENTICATED_LAN !== '1') {
    const failure: WebModeLaunchFailure = {
      mode: 'web',
      ok: false,
      cwd: options.cwd,
      projectSessionsDir: options.projectSessionsDir,
      host,
      port: null,
      url: null,
      hostKind: 'unresolved',
      hostPath: null,
      hostRoot: null,
      failureReason: unauthenticatedLanRefusalReason(host),
      candidates: [],
    }
    emitLaunchStatus(stderr, failure)
    return failure
  }

  // Only an answer of this run goes to the host, also when it was for the current
  // folder and the host opens another one: then a no still counts. A saved no must
  // not stay in the host after the user changed it; its sessions read it themselves.
  const { projectTrust, projectTrustChildArgs } = await import('./resources/shared/project-trust.js')
  const hasRunFlag = [options.cwd, process.cwd()].some((folder) => projectTrust(folder)?.source === 'run')
  const trustArgs = hasRunFlag ? projectTrustChildArgs(options.cwd) : []
  if (resolution.kind === 'source-dev' && trustArgs.length > 0) {
    // `next dev` rejects unknown options, so the flag would be lost.
    const failure: WebModeLaunchFailure = {
      mode: 'web',
      ok: false,
      cwd: options.cwd,
      projectSessionsDir: options.projectSessionsDir,
      host,
      port: null,
      url: null,
      hostKind: resolution.kind,
      hostPath: resolution.entryPath,
      hostRoot: resolution.hostRoot,
      failureReason: '--approve and --no-approve do not work with the development web host. Build the web host first: pnpm run build:web-host',
    }
    emitLaunchStatus(stderr, failure)
    return failure
  }

  // Kill any stale server instance for this project before reserving a port.
  // This prevents EADDRINUSE when the previous `gsd --web` was terminated
  // without a clean shutdown (e.g. terminal closed, crash).
  //
  // Keep this AFTER the no-auth interlock above: cleanup kills and unregisters
  // the existing web server for this cwd, so running it before a refused launch
  // would tear down a healthy server and leave the project with none. The
  // interlock must have no side effects. (regression guard: see the "refusal
  // does not clean up an existing instance" test)
  cleanupStaleInstance(options.cwd, stderr, deps.registryPath, deps.kill)

  const port = options.port ?? await (deps.resolvePort ?? reserveWebPort)(host)
  const authToken = noAuth ? null : randomBytes(32).toString('hex')
  const url = `http://${host}:${port}`
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    HOSTNAME: host,
    PORT: String(port),
    GSD_WEB_HOST: host,
    GSD_WEB_PORT: String(port),
    GSD_WEB_PROJECT_CWD: options.cwd,
    GSD_WEB_PROJECT_SESSIONS_DIR: options.projectSessionsDir,
    GSD_WEB_PACKAGE_ROOT: resolution.packageRoot,
    GSD_WEB_HOST_KIND: resolution.kind,
    ...(resolution.kind === 'source-dev' ? { NEXT_PUBLIC_GSD_DEV: '1' } : {}),
    ...(options.allowedOrigins?.length ? { GSD_WEB_ALLOWED_ORIGINS: options.allowedOrigins.join(',') } : {}),
  }
  if (authToken) {
    env.GSD_WEB_AUTH_TOKEN = authToken
  } else {
    delete env.GSD_WEB_AUTH_TOKEN
    env.GSD_WEB_NO_AUTH = '1'
    stderr.write('[gsd] WARNING: Web token auth is disabled. The interface is unprotected unless external access control is in place.\n')
  }

  try {
    stderr.write(`[gsd] Initialising resources…\n`)
    const bootstrap = deps.initResources ? { initResources: deps.initResources } : await loadResourceBootstrap()
    bootstrap.initResources(options.agentDir)
  } catch (error) {
    const failure: WebModeLaunchFailure = {
      mode: 'web',
      ok: false,
      cwd: options.cwd,
      projectSessionsDir: options.projectSessionsDir,
      host,
      port,
      url,
      hostKind: resolution.kind,
      hostPath: resolution.entryPath,
      hostRoot: resolution.hostRoot,
      failureReason: `bootstrap:${error instanceof Error ? error.message : String(error)}`,
    }
    emitLaunchStatus(stderr, failure)
    return failure
  }

  const spawnSpec = buildSpawnSpec(
    resolution,
    host,
    port,
    deps.platform ?? process.platform,
    deps.execPath ?? process.execPath,
    trustArgs,
  )

  stderr.write(`[gsd] Launching web host on port ${port}…\n`)

  // Redirect the detached host's stderr to a log file rather than dropping it
  // to /dev/null. When the host dies on boot (e.g. `Cannot find module 'next'`)
  // its real error is the only useful signal; tailing the log into the failure
  // reason turns a silent 180s ECONNREFUSED into an actionable diagnostic. A
  // file (not a pipe) is used deliberately: the launcher detaches and exits, so
  // a pipe whose reader is gone would crash the long-lived host with EPIPE.
  const hostLogPath = join(deps.hostLogDir ?? tmpdir(), `gsd-web-host-${port}.log`)
  let hostLogFd: number | null = null
  try {
    hostLogFd = openSync(hostLogPath, 'w')
  } catch {
    hostLogFd = null
  }
  const readHostLogTail = (): string => {
    if (hostLogFd === null) return ''
    try {
      return readFileSync(hostLogPath, 'utf8').slice(-HOST_LOG_TAIL_BYTES).trim()
    } catch {
      return ''
    }
  }

  const spawnResult = await spawnDetachedProcess(
    deps.spawn ?? ((command, args, spawnOptions) => spawn(command, args, spawnOptions)),
    spawnSpec.command,
    spawnSpec.args,
    {
      cwd: spawnSpec.cwd,
      detached: true,
      stdio: hostLogFd !== null ? ['ignore', 'ignore', hostLogFd] : 'ignore',
      windowsHide: true,
      shell: needsWindowsShell(spawnSpec.command, deps.platform ?? process.platform),
      env,
    },
  )

  // The child inherited its own copy of the log fd; the launcher no longer
  // needs it (failures are read back from the path).
  if (hostLogFd !== null) {
    try {
      closeSync(hostLogFd)
    } catch {
      // Already closed.
    }
  }

  if (!spawnResult.ok) {
    const failure: WebModeLaunchFailure = {
      mode: 'web',
      ok: false,
      cwd: options.cwd,
      projectSessionsDir: options.projectSessionsDir,
      host,
      port,
      url,
      hostKind: resolution.kind,
      hostPath: resolution.entryPath,
      hostRoot: resolution.hostRoot,
      failureReason: `launch:${spawnResult.error instanceof Error ? spawnResult.error.message : String(spawnResult.error)}`,
    }
    emitLaunchStatus(stderr, failure)
    return failure
  }

  // Read the identity right after the start, while the number still belongs to the new host.
  const hostIdentity = spawnResult.child.pid === undefined ? null : processStartIdentity(spawnResult.child.pid)

  const buildBootFailure = (failureReason: string): WebModeLaunchFailure => ({
    mode: 'web',
    ok: false,
    cwd: options.cwd,
    projectSessionsDir: options.projectSessionsDir,
    host,
    port,
    url,
    hostKind: resolution.kind,
    hostPath: resolution.entryPath,
    hostRoot: resolution.hostRoot,
    failureReason,
  })

  try {
    const bootReadyFn = deps.waitForBootReady ?? ((u: string) => waitForBootReady(u, 180_000, stderr, authToken ?? undefined))
    // Race readiness against the child exiting. A dead child resolves the exit
    // promise long before `waitForBootReady` would give up, so we fail fast
    // with the host's own stderr instead of an opaque connection timeout.
    type BootOutcome = { kind: 'ready' } | { kind: 'exit'; exit: ChildExitInfo }
    const readyOutcome = bootReadyFn(url).then((): BootOutcome => ({ kind: 'ready' }))
    // If the child-exit branch wins, `readyOutcome` may reject later; swallow it
    // so it never surfaces as an unhandledRejection after the race has settled.
    readyOutcome.catch(() => {})
    const exitOutcome = spawnResult.exited.then((exit): BootOutcome => ({ kind: 'exit', exit }))
    const outcome = await Promise.race([readyOutcome, exitOutcome])

    if (outcome.kind === 'exit') {
      terminateChild(spawnResult.child)
      const tail = readHostLogTail()
      const failure = buildBootFailure(
        `child-exit:code=${outcome.exit.code ?? 'null'} signal=${outcome.exit.signal ?? 'null'}${tail ? ` stderr=${tail}` : ''}`,
      )
      emitLaunchStatus(stderr, failure)
      return failure
    }
  } catch (error) {
    // Readiness probing itself failed (timeout / repeated 5xx). Reap the child
    // so we don't leak an orphan that may still be flailing.
    terminateChild(spawnResult.child)
    const tail = readHostLogTail()
    const reason = error instanceof Error ? error.message : String(error)
    const failure = buildBootFailure(`boot-ready:${reason}${tail ? ` stderr=${tail}` : ''}`)
    emitLaunchStatus(stderr, failure)
    return failure
  }

  try {
    spawnResult.child.unref?.()
    const pid = spawnResult.child.pid
    if (pid !== undefined) {
      const pidFilePath = deps.pidFilePath ?? defaultWebPidFilePath
      ;(deps.writePidFile ?? writePidFile)(pidFilePath, pid)
      // Register in multi-instance registry
      registerInstance(options.cwd, { pid, port, url, processStartIdentity: hostIdentity, processScope: processScope() }, deps.registryPath)
    }
    const browserUrl = authToken ? `${url}/#token=${authToken}` : url
    try {
      ;(deps.openBrowser ?? openBrowser)(browserUrl)
    } catch (browserError) {
      stderr.write(`[gsd] Could not open browser: ${browserError instanceof Error ? browserError.message : String(browserError)}\n`)
    }
  } catch (error) {
    const failure: WebModeLaunchFailure = {
      mode: 'web',
      ok: false,
      cwd: options.cwd,
      projectSessionsDir: options.projectSessionsDir,
      host,
      port,
      url,
      hostKind: resolution.kind,
      hostPath: resolution.entryPath,
      hostRoot: resolution.hostRoot,
      failureReason: `browser-open:${error instanceof Error ? error.message : String(error)}`,
    }
    emitLaunchStatus(stderr, failure)
    return failure
  }

  const readyUrl = authToken ? `${url}/#token=${authToken}` : url
  const success: WebModeLaunchSuccess = {
    mode: 'web',
    ok: true,
    cwd: options.cwd,
    projectSessionsDir: options.projectSessionsDir,
    host,
    port,
    url,
    hostKind: resolution.kind,
    hostPath: resolution.entryPath,
    hostRoot: resolution.hostRoot,
  }
  stderr.write(`[gsd] Ready → ${readyUrl}\n`)
  emitLaunchStatus(stderr, success)
  return success
}
