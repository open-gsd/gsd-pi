// Cursor, Gemini CLI and Antigravity read the project by themselves. Without a yes
// GSD does not start them there, and every way out reports that as a failure.
// Stand-in programs on PATH record each start: arguments and folder.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { after, afterEach, beforeEach, test, type TestContext } from 'node:test'
import type { Api, Context, Model } from '@gsd/pi-ai'

const originalEnv = { ...process.env }
const originalCwd = process.cwd()
const loader = resolve('dist/loader.js')
const pauseModule = pathToFileURL(resolve('dist/resources/extensions/gsd/provider-error-pause.js')).href
const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'gsd-external-agents-')))
const home = join(base, 'home')
const gsdHome = join(home, '.gsd')
const agentDir = join(gsdHome, 'agent')
const bin = join(base, 'bin')
const record = join(base, 'starts.jsonl')
const checkFolder = join(gsdHome, 'cli-checks')
Object.assign(process.env, {
  HOME: home, USERPROFILE: home, GSD_HOME: gsdHome, GSD_CODING_AGENT_DIR: agentDir,
  PATH: `${bin}${delimiter}${originalEnv.PATH}`,
  PI_OFFLINE: '1', GSD_SKIP_RTK_INSTALL: '1', GSD_RTK_DISABLED: '1',
})
for (const name of ['CURSOR_API_KEY', 'GSD_PROJECT_ROOT', 'GSD_HEADLESS']) delete process.env[name]

const { FOLDER_NOT_TRUSTED } = await import('@opengsd/contracts')
const { RpcClient } = await import('@gsd/agent-modes/modes/rpc/rpc-client.js')
const { executionResult } = await import('@gsd/agent-modes/modes/shared/execution-result.js')
const { decideProjectTrust } = await import('../resources/shared/project-trust.ts')
const { buildClaudeRuntimeFloorAdvisory } = await import('../resources/shared/claude-runtime-floor.ts')
const { cliCheckProblem, uncheckedProviders, uncheckedProvidersText } = await import('../resources/shared/cli-check-folder.ts')
const { runCliProbe } = await import('../resources/extensions/shared/cli-readiness.ts')
const { streamViaCursorAgent } = await import('../resources/extensions/cursor-cli/stream-adapter.ts')
const { streamViaGoogleCli } = await import('../resources/extensions/google-cli/stream-adapter.ts')
const { isClaudeCliReady } = await import('../claude-cli-check.ts')
const cursor = await import('../resources/extensions/cursor-cli/readiness.ts')
const google = await import('../resources/extensions/google-cli/readiness.ts')
const claude = await import('../resources/extensions/claude-code-cli/readiness.ts')
const { managedMcpRefusal } = await import('../resources/extensions/claude-code-cli/untrusted-project.ts')
const { classifyError } = await import('../resources/extensions/gsd/error-classifier.ts')
const { parseHeadlessArgs, runHeadless } = await import('../headless.ts')
const { runLlmStep } = await import('../onboarding.ts')
const { AuthStorage } = await import('@gsd/pi-coding-agent/core/auth-storage.js')
const { runUpdate } = await import('../update-cmd.ts')

const windows = process.platform === 'win32'
const root = process.getuid?.() === 0
let project: string
let count = 0

/** `code` runs after the record. Without it the program is there and signed in. */
function install(name: string, code = ''): void {
  const script = join(bin, `${name}.cjs`)
  writeFileSync(script, `
const args = process.argv.slice(2)
const named = Object.keys(process.env).filter((key) => /^(PWD|OLDPWD|INIT_CWD|GSD_PROJECT_ROOT)$/i.test(key) && process.env[key].includes('project-'))
require('node:fs').appendFileSync(${JSON.stringify(record)}, JSON.stringify({ name: ${JSON.stringify(name)}, args, cwd: process.cwd(), pwd: process.env.PWD, named }) + '\\n')
${code}
if (args[0] === '--version') console.log('1.0.0')
else if (args[0] === 'status') console.log('Authenticated as user@example.com')
else if (args[0] === 'auth') console.log('{"loggedIn":true}')
else if (args[0] !== '--list-models') console.log(${JSON.stringify(name)} === 'cursor-agent' ? '{"type":"assistant","text":"answer"}' : 'answer')
`)
  if (windows) return writeFileSync(join(bin, `${name}.cmd`), `@"${process.execPath}" "${script}" %*\r\n`)
  writeFileSync(join(bin, name), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`)
  chmodSync(join(bin, name), 0o755)
}

/**
 * On Windows the adapter does not give a .cmd to the agent SDK. It takes a claude.exe
 * of PATH or the program inside the SDK, and a script cannot be a stand-in for these.
 * So the built gsd loads this module: a start of any Claude Code outside `bin` becomes
 * a start of the stand-in, with the same arguments. No test starts the real program.
 */
const onlyStandIn = join(base, 'only-stand-in.mjs')
writeFileSync(onlyStandIn, `
import childProcess from 'node:child_process'
import { syncBuiltinESMExports } from 'node:module'
const { spawn } = childProcess
const plain = (path) => String(path).replaceAll('\\\\', '/').toLowerCase()
const inBin = (path) => path.startsWith(plain(${JSON.stringify(bin)}) + '/')
childProcess.spawn = (command, args, ...rest) => {
  let at = -1
  if (/(^|[/])claude([.][a-z]+)?$/.test(plain(command)) && !inBin(plain(command))) at = 0
  else if (Array.isArray(args) && /[/]claude-agent-sdk[/].*[.]m?js$/.test(plain(args[0]))) at = 1
  if (at < 0) return spawn(command, args, ...rest)
  return spawn(process.execPath, [${JSON.stringify(join(bin, 'claude.cjs'))}, ...args.slice(at)], ...rest)
}
syncBuiltinESMExports()
`)

interface Start { name: string; args: string[]; cwd: string; pwd?: string; named: string[] }
function starts(): Start[] {
  return existsSync(record) ? readFileSync(record, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : []
}
/** The version, sign-in and model list checks. Everything else is a turn. */
const checks = () => starts().filter(({ args }) => ['--version', 'status', 'auth', '--list-models'].includes(args[0]))
/** The turns that the stand-in for Claude Code got. The real program leaves no record. */
const claudeTurns = () => starts().filter(({ name, args }) => name === 'claude' && !['--version', 'auth'].includes(args[0])).length
const startFolders = () => [...new Set(starts().map(({ cwd }) => realpathSync.native(cwd)))]

/** From here on, no decision about a project is known. */
function newProcess(): void {
  ;(globalThis as { [key: symbol]: Map<string, unknown> | undefined })[Symbol.for('gsd.projectTrust')]?.clear()
}
const decide = (trusted: boolean) => decideProjectTrust({ folder: project, agentDir, flag: trusted })

function saveSettings(settings: object, folder = agentDir): string {
  const text = JSON.stringify({ quietStartup: true, collapseChangelog: true, ...settings }, null, 2)
  writeFileSync(join(folder, 'settings.json'), text)
  return text
}

beforeEach(() => {
  newProcess()
  for (const folder of [bin, gsdHome]) rmSync(folder, { recursive: true, force: true })
  rmSync(record, { force: true })
  project = join(base, `project-${++count}`)
  for (const folder of [bin, agentDir, join(project, '.gsd')]) mkdirSync(folder, { recursive: true })
  for (const name of ['cursor-agent', 'gemini', 'agy', 'claude']) install(name)
  process.chdir(project)
  cursor.clearCursorAgentReadinessCache()
  google.clearGoogleCliReadinessCache()
  claude.clearReadinessCache()
  uncheckedProviders().clear()
})

afterEach(() => {
  process.chdir(originalCwd)
  for (const name of ['INIT_CWD', 'OLDPWD', 'GSD_PROJECT_ROOT']) delete process.env[name]
})

after(() => {
  for (const name of Object.keys(process.env)) if (!(name in originalEnv)) delete process.env[name]
  Object.assign(process.env, originalEnv)
  rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

const refusal = (program: string) =>
  `${program} does not start in a folder that you have not trusted. ` +
  'To trust it, answer /trust in a terminal and start gsd again. ' +
  'For one run, put --approve before the command: gsd --approve, or gsd --approve headless ...'

// ─── The turn ───────────────────────────────────────────────────────────────

const context = { messages: [{ role: 'user', content: 'Hello', timestamp: 0 }] } as Context
const providers = [
  { program: 'Cursor', name: 'cursor-agent', provider: 'cursor-agent', stream: streamViaCursorAgent,
    args: () => ['-p', 'User:\nHello', '--output-format', 'stream-json', '--model', 'm', '--workspace', project, '--trust'] },
  { program: 'Gemini CLI', name: 'gemini', provider: 'google-gemini-cli', stream: streamViaGoogleCli,
    args: () => ['-m', 'm', '-p', 'User:\nHello', '--output-format', 'json'] },
  { program: 'Antigravity CLI', name: 'agy', provider: 'google-antigravity', stream: streamViaGoogleCli,
    args: () => ['-m', 'm', '-p', 'User:\nHello'] },
]
const turn = ({ provider, stream }: typeof providers[number], projectTrusted?: boolean) =>
  stream({ id: 'm', provider, api: provider } as Model<Api>, context, { cwd: project, projectTrusted }).result()

for (const provider of providers) {
  test(`${provider.program} does not start without a yes`, async () => {
    for (const answer of [false, undefined]) {
      const { stopReason, errorMessage } = await turn(provider, answer)
      assert.deepEqual([stopReason, errorMessage], ['error', refusal(provider.program)])
    }
    assert.deepEqual(starts(), [])
    assert.ok(refusal(provider.program).includes(FOLDER_NOT_TRUSTED))
    assert.deepEqual(classifyError(refusal(provider.program)), { kind: 'permanent' })
  })

  test(`${provider.program} starts in the project with a yes`, { skip: windows && 'the prompt goes another way there' }, async () => {
    assert.equal((await turn(provider, true)).stopReason, 'stop')
    assert.deepEqual(starts().map(({ name, args, cwd }) => ({ name, args, cwd })), [{ name: provider.name, args: provider.args(), cwd: project }])
  })
}

// ─── The checks ─────────────────────────────────────────────────────────────

async function checkAll(): Promise<boolean[]> {
  await cursor.readCursorAgentListModels()
  return Promise.all([cursor.settleCursorAgentReadiness(), cursor.probeCursorAgentReadyUncached(),
    google.settleGeminiCliReadiness(), google.settleAntigravityCliReadiness(), claude.settleClaudeCodeReadiness()])
}

test('without a yes the checks start in an empty folder of GSD', async () => {
  for (const decided of [() => {}, () => decide(false)]) {
    decided()
    assert.deepEqual(await checkAll(), [true, true, true, true, true])
    assert.deepEqual([...new Set(starts().map(({ args }) => args[0]))].sort(), ['--list-models', '--version', 'auth', 'status'])
    assert.deepEqual(startFolders(), [checkFolder])
    assert.deepEqual([...new Set(starts().map(({ pwd }) => pwd))], [checkFolder])
    cursor.clearCursorAgentReadinessCache()
    claude.clearReadinessCache()
  }
  // Every check goes through this function, also `which` for Gemini CLI and Antigravity.
  assert.equal((await runCliProbe(process.execPath, ['-p', 'process.cwd()'], 10_000)).trim(), checkFolder)
})

test('with a yes the checks start in the project', async () => {
  decide(true)
  assert.deepEqual(await checkAll(), [true, true, true, true, true])
  assert.deepEqual(startFolders(), [project])
  assert.equal((await runCliProbe(process.execPath, ['-p', 'process.cwd()'], 10_000)).trim(), project)
  assert.equal(existsSync(checkFolder), false)
})

test('gsd update checks the version of Claude Code in the folder of GSD', async (t) => {
  saveSettings({ defaultProvider: 'claude-code', defaultModel: 'claude-sonnet-4-6' })
  // A saved yes does not count here: the command makes no decision about the project.
  writeFileSync(join(agentDir, 'trust.json'), JSON.stringify({ [project]: true }))
  // The same version: nothing to install, only the check is left.
  process.env.GSD_VERSION = '1.0.0'
  t.mock.method(globalThis, 'fetch', async () => Response.json({ version: '1.0.0' }))
  let output = ''
  // The test runner reports through the same stream, so pass everything on.
  const write = process.stdout.write.bind(process.stdout)
  t.mock.method(process.stdout, 'write', (...args: Parameters<typeof write>) => { output += args[0]; return write(...args) })
  await runUpdate({ agentDir, skillsDir: join(base, 'skills') })
  t.mock.restoreAll()
  assert.match(output, /detected v1\.0\.0/)
  assert.deepEqual(startFolders(), [checkFolder])
})

test('with a yes the version check of Claude Code starts in the project', () => {
  saveSettings({ defaultProvider: 'claude-code' })
  decide(true)
  assert.match(buildClaudeRuntimeFloorAdvisory({ agentDir }) ?? '', /detected v1\.0\.0/)
  assert.deepEqual(startFolders(), [project])
})

test('when the check folder cannot be used, no check runs and it is noted for the installed programs', async (t) => {
  saveSettings({ defaultProvider: 'claude-code' })
  writeFileSync(checkFolder, '')
  // Not ready, as without a sign-in. Windows looks for the Google programs without a start.
  assert.deepEqual(await checkAll(), [false, false, windows, windows, false])
  const problem = cliCheckProblem()
  assert.match(problem ?? '', /^Could not check .* cannot use the folder .*cli-checks \(EEXIST\)\.$/)
  assert.equal(buildClaudeRuntimeFloorAdvisory({ agentDir }), problem)
  assert.equal(await isClaudeCliReady(), false)
  assert.deepEqual([...uncheckedProviders().keys()].sort(), windows ? ['claude-code', 'cursor-agent'] : ['claude-code', 'cursor-agent', 'google-antigravity', 'google-gemini-cli'])
  assert.deepEqual(starts(), [])
  // A program that is not installed stays missing.
  const path = process.env.PATH
  t.after(() => { process.env.PATH = path })
  process.env.PATH = join(base, 'nothing')
  cursor.clearCursorAgentReadinessCache()
  google.clearGoogleCliReadinessCache()
  claude.clearReadinessCache()
  assert.deepEqual(await checkAll(), [false, false, false, false, false])
  assert.equal(await isClaudeCliReady(), false)
  assert.equal(uncheckedProvidersText(), undefined)
})

test('a check without a clear answer is not ready and noted, a clear answer is only not ready', async () => {
  const signIn = async (code: string) => {
    for (const name of ['cursor-agent', 'claude']) install(name, `if (args[0] !== '--version') { ${code} }`)
    cursor.clearCursorAgentReadinessCache()
    claude.clearReadinessCache()
    const usable = [await cursor.settleCursorAgentReadiness(), await claude.settleClaudeCodeReadiness()]
    return [...usable, await isClaudeCliReady(), uncheckedProviders().size]
  }
  const unclear = ['process.exit(1)', 'console.log("something else"); process.exit()', 'console.error("no space left"); process.exit(1)']
  for (const code of unclear) assert.deepEqual(await signIn(code), [false, false, false, 2], code)
  assert.match(uncheckedProvidersText() ?? '', /^Could not check the sign-in of Cursor, Claude Code: /)
  for (const code of ['console.log("Not logged in"); process.exit()', 'console.log("Not logged in"); process.exit(1)', 'console.error("Not logged in"); process.exit(1)']) {
    assert.deepEqual(await signIn(code), [false, false, false, 0], code)
  }
  // With a yes nothing is noted.
  decide(true)
  for (const code of unclear) assert.deepEqual(await signIn(code), [false, false, false, 0], code)
})

test('/login shows no badge for a program without a clear answer', async () => {
  const { ModelRegistry } = await import('@gsd/pi-coding-agent/core/model-registry.js')
  const { buildLoginProviderOptions } = await import('../../packages/gsd-agent-modes/src/modes/interactive/interactive-selectors-auth.ts')
  const modelRegistry = await ModelRegistry.inMemory(AuthStorage.inMemory())
  const cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
  for (const [id, isReady] of [['cursor-agent', cursor.isCursorAgentReady], ['claude-code', claude.isClaudeCodeReady]] as const) {
    modelRegistry.registerProvider(id, { authMode: 'externalCli', api: 'anthropic-messages', baseUrl: `local://${id}`, isReady,
      models: [{ id: 'm', name: 'm', reasoning: false, input: ['text'], cost, contextWindow: 1000, maxTokens: 100 }] })
  }
  install('cursor-agent', UNCLEAR)
  await checkAll()
  const options = buildLoginProviderOptions({ session: { modelRegistry } } as never)
  assert.deepEqual(['cursor-agent', 'claude-code'].map((id) => options.find((option) => option.id === id)?.statusLabel), [undefined, '✓ ready'])
})

test('the check folder is for the user only', { skip: windows && 'no file mode there' }, async () => {
  const mode = () => (statSync(checkFolder).mode & 0o777).toString(8)
  assert.equal(cliCheckProblem(), undefined)
  assert.equal(mode(), '700')
  chmodSync(checkFolder, 0o775)
  assert.equal(cliCheckProblem(), undefined)
  assert.equal(mode(), '700')
})

/** The local programs that the setup offers in the current folder. */
async function setupOffers(): Promise<string[]> {
  let values: string[] = []
  const prompts = {
    spinner: () => ({ start() {}, stop() {} }),
    isCancel: () => false,
    log: { warn: (text: string) => assert.fail(text) },
    select: async ({ options }: { options: Array<{ value: string }> }) => { values = options.map(({ value }) => value); return 'skip' },
  }
  cursor.clearCursorAgentReadinessCache()
  google.clearGoogleCliReadinessCache()
  await runLlmStep(prompts as never, {} as never, AuthStorage.inMemory())
  return values.filter((value) => value.endsWith('-cli'))
}

test('the checks run when gsd starts in the home folder or above it', async () => {
  // What a program finds from the check folder upwards is the same in every start.
  for (const folder of [home, base]) {
    process.chdir(folder)
    assert.deepEqual(await setupOffers(), ['claude-cli', 'cursor-agent-cli', 'antigravity-cli'])
    // The setup offers the Gemini CLI only when Antigravity is missing.
    assert.deepEqual([await google.settleGeminiCliReadiness(), uncheckedProviders().size], [true, 0])
    assert.deepEqual(startFolders(), [checkFolder])
    rmSync(record)
    const { stderr } = await gsd(['--no-approve', '--list-models'], { cwd: folder })
    assert.equal(stderr.includes('Could not check'), false, stderr)
    assert.deepEqual(startFolders(), [checkFolder])
    rmSync(record)
  }
})

test('a check folder inside a clone below the home folder is refused, and so is a link', (t) => {
  t.after(() => { process.env.GSD_HOME = gsdHome })
  const clone = join(home, `clone-${count}`)
  mkdirSync(join(clone, 'part'), { recursive: true })
  const inside = /\(it is inside the folder where gsd works\)/
  process.chdir(clone)
  for (const value of ['gsd-home', join(clone, 'gsd-home')]) {
    process.env.GSD_HOME = value
    assert.match(cliCheckProblem() ?? '', inside)
  }
  // Another current folder, but the variable names the clone.
  process.chdir(project)
  assert.equal(cliCheckProblem(), undefined)
  process.env.GSD_PROJECT_ROOT = clone
  assert.match(cliCheckProblem() ?? '', inside)
  delete process.env.GSD_PROJECT_ROOT
  process.env.GSD_HOME = gsdHome
  symlinkSync(clone, checkFolder, 'junction')
  for (const folder of [clone, home, base]) {
    process.chdir(folder)
    assert.match(cliCheckProblem() ?? '', /\(it is a link\)/)
  }
  rmSync(clone, { recursive: true })
})

test('the environment of a check does not name the project', async () => {
  const names = ['INIT_CWD', 'OLDPWD', 'GSD_PROJECT_ROOT']
  for (const name of names) process.env[name] = project
  await checkAll()
  await isClaudeCliReady()
  saveSettings({ defaultProvider: 'claude-code' })
  buildClaudeRuntimeFloorAdvisory({ agentDir })
  assert.deepEqual([...new Set(starts().map(({ name }) => name))].sort(), ['claude', 'cursor-agent'])
  assert.deepEqual(starts().filter(({ named }) => named.length > 0), [])
  // `which` for Gemini CLI and Antigravity starts through the same function.
  const print = `JSON.stringify(${JSON.stringify(names)}.filter((name) => name in process.env))`
  assert.equal((await runCliProbe(process.execPath, ['-p', print], 10_000)).trim(), '[]')
  decide(true)
  assert.deepEqual(JSON.parse(await runCliProbe(process.execPath, ['-p', print], 10_000)), names)
})

// ─── The built gsd ──────────────────────────────────────────────────────────

const gsdEnv = () => ({ ...process.env, NODE_OPTIONS: `--import ${pathToFileURL(onlyStandIn).href}` })
/** Runs the built gsd in the project. `until` ends a program that does not end by itself. */
function gsd(args: string[], options: { input?: string; until?: string; env?: object; cwd?: string } = {}): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((done, reject) => {
    const child = spawn(process.execPath, [loader, ...args], { cwd: options.cwd ?? project, env: { ...gsdEnv(), ...options.env }, stdio: ['pipe', 'pipe', 'pipe'] })
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error(`no end: ${stdout}${stderr}`)) }, 60_000)
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (data) => {
      stdout += data
      if (options.until && stdout.includes(options.until)) child.kill('SIGKILL')
    })
    child.stderr.on('data', (data) => { stderr += data })
    child.on('close', (code) => { clearTimeout(timer); done({ code, stdout, stderr }) })
    if (options.input) child.stdin.write(options.input)
    else child.stdin.end()
  })
}
const useCursor = () => saveSettings({ defaultProvider: 'cursor-agent', defaultModel: 'composer-2.5', defaultThinkingLevel: 'high' })
const jsonLines = (text: string) => text.trim().split('\n').map((line) => JSON.parse(line))

test('print mode: the refusal is on stderr once, exit code 1', async () => {
  const saved = useCursor()
  const { code, stdout, stderr } = await gsd(['--no-approve', '-p', 'hello'])
  assert.equal(code, 1)
  assert.equal(stdout, '')
  assert.equal(stderr.split(refusal('Cursor')).length, 2, stderr)
  assert.deepEqual(startFolders(), [checkFolder])
  assert.equal(starts().some(({ args }) => args[0] === '-p'), false)
  assert.equal(readFileSync(join(agentDir, 'settings.json'), 'utf8'), saved)
})

test('JSON mode: the refusal is the error of the turn, exit code 1', async () => {
  useCursor()
  const { code, stdout } = await gsd(['--no-approve', '--mode', 'json', '-p', 'hello'])
  assert.equal(code, 1)
  const errors = jsonLines(stdout).filter(({ type, message }) => type === 'message_end' && message.role === 'assistant')
  assert.deepEqual(errors.map(({ message }) => [message.stopReason, message.errorMessage]), [['error', refusal('Cursor')]])
  assert.deepEqual(startFolders(), [checkFolder])
})

test('RPC mode: the run ends with status error and the refusal as reason', async () => {
  useCursor()
  const { stdout } = await gsd(['--no-approve', '--mode', 'rpc'], {
    input: '{"id":"1","type":"init","protocolVersion":2,"clientId":"test"}\n{"id":"2","type":"prompt","message":"hello"}\n',
    until: '"type":"execution_complete"',
  })
  const done = jsonLines(stdout.slice(0, stdout.lastIndexOf('\n'))).filter(({ type }) => type === 'execution_complete')
  assert.deepEqual(done.map(({ status, reason }) => [status, reason]), [['error', refusal('Cursor')]])
  assert.deepEqual(startFolders(), [checkFolder])
})

const cursorWithYes = windows
  ? 'with a yes the request for Cursor reaches the length stop of Windows, and no turn starts'
  : 'with a yes the built gsd starts Cursor in the project'
test(cursorWithYes, async () => {
  useCursor()
  const { code, stdout, stderr } = await gsd(['--approve', '-p', 'hello'])
  const started = starts().filter(({ name }) => name === 'cursor-agent').map(({ args }) => args[0])
  if (windows) {
    // The stand-in is a .cmd there, and the system prompt of GSD is too long for its command line.
    assert.deepEqual([code, stdout, started], [1, '', ['--version', 'status']], stderr)
    assert.match(stderr, /The prompt does not fit in one Cursor CLI turn on Windows\. cursor-agent was not started/)
  } else {
    assert.deepEqual([code, stdout, started], [0, 'answer\n', ['--version', 'status', '-p']], stderr)
  }
  assert.equal(stderr.includes(FOLDER_NOT_TRUSTED), false, stderr)
  assert.deepEqual(startFolders(), [project])
})

test('with a yes the built gsd starts Antigravity in the project', async () => {
  saveSettings({ defaultProvider: 'google-antigravity', defaultModel: 'default' })
  const { code, stdout, stderr } = await gsd(['--approve', '-p', 'hello'])
  assert.deepEqual([code, stdout], [0, 'answer\n'], stderr)
  assert.equal(starts().filter(({ name, args }) => name === 'agy' && args[0] !== '--version').length, 1)
  assert.deepEqual(startFolders(), [project])
})

const savedModels = [
  ['cursor-agent', 'composer-2.5'], ['claude-code', 'claude-sonnet-4-6'], ['google-gemini-cli', 'gemini-2.5-flash'], ['google-antigravity', 'default'],
]
for (const { name, block, inProject, skip } of [
  { name: 'a file in its place', block: (folder) => writeFileSync(folder, '') },
  { name: 'no write access', skip: (windows || root) && 'needs file modes and a normal user', block: (folder) => { mkdirSync(folder); chmodSync(folder, 0o555) } },
  { name: 'a link into the project', block: (folder) => symlinkSync(project, folder, 'junction') },
  { name: 'a GSD home inside the project', block: () => {}, inProject: true },
] as Array<{ name: string; block: (folder: string) => void; inProject?: boolean; skip?: string | false }>) {
  test(`check folder with ${name}: the models are not offered, the saved choice stays, one line`, { skip }, async () => {
    const before = (await gsd(['--no-approve', '--list-models'])).stdout
    rmSync(record)
    /** Every run has its own GSD home with the blocked folder. */
    const run = async (id: string, args: string[], settings: object) => {
      const own = join(inProject ? project : base, `${count}-${id}`)
      const agent = join(own, 'agent')
      mkdirSync(agent, { recursive: true })
      block(join(own, 'cli-checks'))
      const saved = saveSettings(settings, agent)
      const { code, stdout, stderr } = await gsd(['--no-approve', ...args], { env: { GSD_HOME: own, GSD_CODING_AGENT_DIR: agent } })
      assert.equal(stderr.split('Could not check').length, 2, stderr)
      assert.equal(readFileSync(join(agent, 'settings.json'), 'utf8'), saved, id)
      return { code, stdout, stderr }
    }
    const { stdout: after } = await run('list', ['--list-models'], {})
    for (const [provider, model] of savedModels) {
      const row = new RegExp(`^${provider} +${model.replaceAll('.', '\\.')} `, 'm')
      assert.match(before, row)
      // Windows finds the Google programs without a start.
      if (!windows || !provider.startsWith('google')) assert.doesNotMatch(after, row)
    }
    if (windows) return
    await Promise.all(savedModels.map(async ([defaultProvider, defaultModel]) => {
      const { code, stderr } = await run(defaultProvider, ['-p', 'hello'], { defaultProvider, defaultModel, defaultThinkingLevel: 'high' })
      assert.equal(code, 1)
      assert.ok(stderr.includes(` Your saved choice ${defaultProvider}/${defaultModel} is unchanged.\n`), stderr)
    }))
    assert.deepEqual(starts(), [])
  })
}

const UNCLEAR = "if (args[0] === 'status') process.exit(1)"
/** A Claude Code that answers one turn. */
const CLAUDE_TURN = `
const out = (message) => console.log(JSON.stringify({ session_id: 's', uuid: 'u' + Math.random(), ...message }))
if (args[0] === '--version') return console.log('2.1.358 (Claude Code)')
if (args[0] !== 'auth') {
  require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
    const message = JSON.parse(line)
    if (message.type === 'control_request') out({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id, response: { commands: [], models: [], account: {} } } })
    if (message.type !== 'user') return
    const usage = { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }
    out({ type: 'system', subtype: 'init', tools: [], mcp_servers: [], model: 'm', cwd: process.cwd(), permissionMode: 'default', apiKeySource: 'none', slash_commands: [] })
    out({ type: 'assistant', parent_tool_use_id: null, message: { id: 'm', type: 'message', role: 'assistant', model: 'm', content: [{ type: 'text', text: 'answer' }], stop_reason: 'end_turn', usage } })
    out({ type: 'result', subtype: 'success', duration_ms: 1, duration_api_ms: 1, is_error: false, num_turns: 1, result: 'answer', stop_reason: 'end_turn', total_cost_usd: 0, usage })
  }).on('close', () => process.exit(0))
  return
}`

/** What the settings file says now. */
const savedChoice = () => {
  const { defaultProvider, defaultModel, defaultThinkingLevel } = JSON.parse(readFileSync(join(agentDir, 'settings.json'), 'utf8'))
  return { defaultProvider, defaultModel, defaultThinkingLevel }
}

for (const { name, saved, becomes } of [
  { name: 'a saved Anthropic model without a key moves to Claude Code',
    saved: { defaultProvider: 'anthropic', defaultModel: 'claude-sonnet-4-6', defaultThinkingLevel: 'high' },
    becomes: { defaultProvider: 'claude-code', defaultModel: 'claude-sonnet-4-6', defaultThinkingLevel: 'high' } },
  { name: 'a removed model of Claude Code is replaced',
    saved: { defaultProvider: 'claude-code', defaultModel: 'claude-removed', defaultThinkingLevel: 'high' },
    becomes: { defaultProvider: 'claude-code', defaultModel: 'claude-opus-4-6', defaultThinkingLevel: 'off' } },
]) {
  test(`with an unclear check of Cursor ${name}, and the turn runs`, async () => {
    install('cursor-agent', UNCLEAR)
    install('claude', CLAUDE_TURN)
    const settings = savedChoice
    saveSettings(saved)
    const print = await gsd(['--no-approve', '-p', 'hello'])
    assert.deepEqual([print.code, print.stdout, settings()], [0, 'answer\n', becomes], print.stderr)
    assert.equal(print.stderr.split('[gsd] Could not check the sign-in of Cursor: ').length, 2, print.stderr)

    saveSettings(saved)
    const json = await gsd(['--no-approve', '--mode', 'json', '-p', 'hello'])
    const ends = jsonLines(json.stdout).filter(({ type, message }) => type === 'message_end' && message.role === 'assistant')
    assert.deepEqual([json.code, ends.map(({ message }) => message.stopReason), settings()], [0, ['stop'], becomes], json.stderr)

    saveSettings(saved)
    const { stdout } = await gsd(['--no-approve', '--mode', 'rpc'], {
      input: '{"id":"1","type":"init","protocolVersion":2,"clientId":"test"}\n{"id":"2","type":"prompt","message":"hello"}\n',
      until: '"type":"execution_complete"',
    })
    const done = jsonLines(stdout.slice(0, stdout.lastIndexOf('\n'))).filter(({ type }) => type === 'execution_complete')
    assert.deepEqual([done.map(({ status }) => status), settings()], [['completed'], becomes])
    assert.equal(claudeTurns(), 3)
  })
}

for (const { name, unclear, end } of [
  { name: 'an unclear check', unclear: () => install('cursor-agent', UNCLEAR), end: () => install('cursor-agent') },
  { name: 'a failed version check', unclear: () => install('cursor-agent', 'process.exit(1)'), end: () => install('cursor-agent') },
]) {
  test(`${name} of the saved program: this start uses another model, nothing is saved, the next start has it again`, async () => {
    const saved = useCursor()
    const bytes = () => readFileSync(join(agentDir, 'settings.json'), 'utf8')
    unclear()
    install('claude', CLAUDE_TURN)
    const line = (stderr: string) => stderr.split('\n').filter((text) => /Could not check|not available|rewritten/.test(text))
    const list = await gsd(['--no-approve', '--list-models'])
    assert.doesNotMatch(list.stdout, /^cursor-agent /m)
    assert.deepEqual(line(list.stderr), ['[gsd] Could not check the sign-in of Cursor: no clear answer from the program. At this start GSD does not offer the models of a program that it could not check.'])

    const print = await gsd(['--no-approve', '-p', 'hello'])
    assert.deepEqual([print.code, print.stdout, bytes()], [0, 'answer\n', saved], print.stderr)
    assert.deepEqual(line(print.stderr), [`${line(list.stderr)[0]} Your saved choice cursor-agent/composer-2.5 is unchanged; this start uses claude-code/claude-opus-4-6.`])
    const json = await gsd(['--no-approve', '--mode', 'json', '-p', 'hello'])
    assert.deepEqual([json.code, bytes()], [0, saved], json.stderr)
    const { stdout } = await gsd(['--no-approve', '--mode', 'rpc'], {
      input: '{"id":"1","type":"init","protocolVersion":2,"clientId":"test"}\n{"id":"2","type":"prompt","message":"hello"}\n',
      until: '"type":"execution_complete"',
    })
    assert.match(stdout, /"type":"execution_complete".*"status":"completed"/)
    assert.equal(bytes(), saved)
    assert.equal(starts().some(({ name, args }) => name === 'cursor-agent' && args[0] === '-p'), false)
    assert.equal(claudeTurns(), 3)

    end()
    const next = await gsd(['--no-approve', '-p', 'hello'])
    assert.equal(next.stderr.split(refusal('Cursor')).length, 2, next.stderr)
    assert.deepEqual([next.code, line(next.stderr), bytes()], [1, [], saved])
  })
}

// Two rules meet here. Without the project's settings, a repair of the saved model counts
// for this run only. And when the check of its own program is unclear, the saved model stays.
const checkLine = '[gsd] Could not check the sign-in of Cursor: no clear answer from the program. At this start GSD does not offer the models of a program that it could not check.'
for (const { name, provider, model, line } of [
  { name: 'a removed model of Claude Code', provider: 'claude-code', model: 'claude-removed', line: checkLine },
  { name: 'the model of Cursor', provider: 'cursor-agent', model: 'composer-2.5',
    line: `${checkLine} Your saved choice cursor-agent/composer-2.5 is unchanged; this start uses claude-code/claude-opus-4-6.` },
]) {
  for (const start of ['print', 'terminal']) {
    // util-linux `script` gives the CLI a terminal; other systems have no such command.
    const skip = start === 'terminal' && process.platform !== 'linux' && 'needs the Linux script command'
    test(`skipped project settings, an unclear check of Cursor and ${name}: a ${start} start saves nothing`, { skip }, async () => {
      const files = [join(agentDir, 'settings.json'), join(project, '.gsd', 'settings.json')]
      const saved = saveSettings({ defaultProvider: provider, defaultModel: model, defaultThinkingLevel: 'high' })
      const ofProject = saveSettings({ defaultProvider: 'google-antigravity', defaultModel: 'default' }, join(project, '.gsd'))
      install('cursor-agent', UNCLEAR)
      install('claude', CLAUDE_TURN)
      const { output, turns } = start === 'print' ? await printStart() : await terminalStart()
      // The notice about the skipped files is a separate one.
      const lines = output.split(/\r?\n/).filter((text) => text.startsWith('[gsd]') && !text.startsWith('[gsd] Project files skipped'))
      assert.deepEqual(lines, [line], output)
      assert.doesNotMatch(output, /rewritten/)
      assert.deepEqual(files.map((file) => readFileSync(file, 'utf8')), [saved, ofProject])
      assert.equal(turns, 1)
      const { args } = starts().find(({ name, args }) => name === 'claude' && args.includes('--model'))!
      assert.equal(args[args.indexOf('--model') + 1], 'claude-opus-4-6')
      assert.deepEqual(starts().filter(({ name, args }) => name === 'cursor-agent' && args[0] === '-p'), [])
    })
  }
}
async function printStart(): Promise<{ output: string; turns: number }> {
  const { code, stdout, stderr } = await gsd(['--no-approve', '-p', 'hello'])
  assert.deepEqual([code, stdout], [0, 'answer\n'], stderr)
  return { output: stderr, turns: claudeTurns() }
}
/** Types a prompt into a terminal session, waits for the answer and leaves the session. */
async function terminalStart(): Promise<{ output: string; turns: number }> {
  const child = spawn('script', ['-qfec', `stty cols 120 rows 40; "${process.execPath}" "${loader}" --no-approve`, '/dev/null'], {
    cwd: project, env: { ...gsdEnv(), TERM: 'xterm-256color' }, stdio: ['pipe', 'pipe', 'inherit'],
  })
  const closed = new Promise((done) => child.once('close', done))
  let output = ''
  let turns = 0
  child.stdout.on('data', (data) => { output += data })
  const shows = async (text: string, from = 0) => {
    for (const end = Date.now() + 30_000; !output.includes(text, from); await delay(50)) {
      assert.ok(Date.now() < end && child.exitCode === null, `no "${text}" in the terminal: ${output}`)
    }
  }
  try {
    // Bracketed paste goes on with the input line. The start message has the same words before it.
    await shows('\x1b[?2004h')
    const session = output.indexOf('\x1b[?2004h')
    await shows('claude-opus-4-6', session)
    child.stdin.write('hello')
    await shows('hello', session)
    const sent = output.length
    child.stdin.write('\r')
    await shows('answer', sent)
    // Count now: a session that ends right after a turn can send one more, empty message.
    turns = claudeTurns()
    // Ctrl+D leaves the session.
    child.stdin.write('\x04')
    await Promise.race([closed, delay(10_000, undefined, { ref: false })])
    assert.equal(child.exitCode, 0, output)
  } finally {
    child.kill('SIGKILL')
    await closed
  }
  return { output, turns }
}

/** Starts the RPC mode, gives the commands in this order and then runs one turn. Returns the answers and the end of the turn. */
async function rpc(args: string[], commands: object[]): Promise<Array<{ type: string; command?: string; status?: string; data?: any }>> {
  const lines = [{ type: 'init', protocolVersion: 2, clientId: 'test' }, ...commands, { type: 'prompt', message: 'hello' }]
  const { stdout } = await gsd(['--no-approve', '--mode', 'rpc', ...args], {
    input: lines.map((line, id) => JSON.stringify({ id: String(id), ...line }) + '\n').join(''),
    until: '"type":"execution_complete"',
  })
  return jsonLines(stdout.slice(0, stdout.lastIndexOf('\n'))).filter(({ type }) => type === 'response' || type === 'execution_complete')
}
/** Model and thinking level at each get_state, then the status of the turn. */
const states = (answers: Awaited<ReturnType<typeof rpc>>) => answers
  .filter(({ command, type }) => command === 'get_state' || type === 'execution_complete')
  .map(({ data, status }) => status ?? `${data.model.provider}/${data.model.id} ${data.thinkingLevel}`)

test('after a replacement for one start, an explicit choice is compared with the saved settings and saved', async () => {
  const saved = useCursor()
  const bytes = () => readFileSync(join(agentDir, 'settings.json'), 'utf8')
  install('cursor-agent', UNCLEAR)
  install('claude', CLAUDE_TURN)
  const state = { type: 'get_state' }
  assert.deepEqual(states(await rpc([], [state])), ['claude-code/claude-opus-4-6 off', 'completed'])
  assert.equal(bytes(), saved)

  // The running level is "off" already, but the saved one is "high".
  for (const persist of [undefined, true]) {
    useCursor()
    assert.deepEqual(states(await rpc([], [{ type: 'set_thinking_level', level: 'off', persist }, state])), ['claude-code/claude-opus-4-6 off', 'completed'])
    assert.deepEqual(savedChoice(), { defaultProvider: 'cursor-agent', defaultModel: 'composer-2.5', defaultThinkingLevel: 'off' })
  }
  useCursor()
  assert.deepEqual(states(await rpc(['--thinking', 'medium'], [state, { type: 'set_thinking_level', level: 'off' }, state])),
    ['claude-code/claude-opus-4-6 medium', 'claude-code/claude-opus-4-6 off', 'completed'])
  assert.deepEqual(savedChoice(), { defaultProvider: 'cursor-agent', defaultModel: 'composer-2.5', defaultThinkingLevel: 'off' })

  // Without persist nothing is saved.
  useCursor()
  await rpc([], [{ type: 'set_thinking_level', level: 'low', persist: false }])
  assert.equal(bytes(), saved)

  // Also the model that runs already.
  useCursor()
  await rpc([], [{ type: 'set_model', provider: 'claude-code', modelId: 'claude-opus-4-6' }])
  assert.deepEqual(savedChoice(), { defaultProvider: 'claude-code', defaultModel: 'claude-opus-4-6', defaultThinkingLevel: 'off' })
  assert.equal(claudeTurns(), 6)
})

test('with --model nothing is replaced, and the line names no replacement', async () => {
  const saved = useCursor()
  install('cursor-agent', UNCLEAR)
  install('claude', CLAUDE_TURN)
  const { code, stdout, stderr } = await gsd(['--no-approve', '--model', 'claude-code/claude-sonnet-4-6', '-p', 'hello'])
  assert.deepEqual([code, stdout], [0, 'answer\n'], stderr)
  assert.match(stderr, /Could not check the sign-in of Cursor: .* Your saved choice cursor-agent\/composer-2\.5 is unchanged\.\n/)
  assert.equal(stderr.includes('this start uses'), false, stderr)
  assert.deepEqual(states(await rpc(['--model', 'claude-code/claude-sonnet-4-6'], [{ type: 'get_state' }])).map((text) => text.split(' ')[0]), ['claude-code/claude-sonnet-4-6', 'completed'])
  assert.equal(claudeTurns(), 2)
  assert.equal(readFileSync(join(agentDir, 'settings.json'), 'utf8'), saved)
})

test('headless with --model does not name a replacement that it does not use', async () => {
  const saved = useCursor()
  install('cursor-agent', UNCLEAR)
  install('claude', CLAUDE_TURN)
  const notice = async (...args: string[]) => {
    const { code, stderr } = await gsd(['--no-approve', 'headless', 'status', ...args])
    assert.equal(code, 0, stderr)
    return stderr.split('\n').filter((line) => line.includes('Could not check')).map((line) => line.slice(line.indexOf('Your saved choice')))
  }
  assert.deepEqual(await notice('--model', 'claude-code/claude-sonnet-4-6'), ['Your saved choice cursor-agent/composer-2.5 is unchanged.'])
  assert.deepEqual(await notice(), ['Your saved choice cursor-agent/composer-2.5 is unchanged; this start uses claude-code/claude-opus-4-6.'])
  assert.equal(readFileSync(join(agentDir, 'settings.json'), 'utf8'), saved)
})

test('when neither the model of --model nor the saved one is available, one line says so', async () => {
  const saved = useCursor()
  install('cursor-agent', UNCLEAR)
  install('claude', CLAUDE_TURN)
  for (const [model, ...mode] of [['no-such-model'], ['cursor-agent/composer-2.5'], ['no-such-model', '--mode', 'json']]) {
    const { code, stderr } = await gsd(['--no-approve', ...mode, '--model', model, '-p', 'hello'])
    assert.equal(code, 1, stderr)
    assert.equal(stderr.split(` Your saved choice cursor-agent/composer-2.5 is unchanged. Neither the requested model "${model}" nor the saved one is available.\n`).length, 2, stderr)
    assert.doesNotMatch(stderr, /uncaughtException|API key|configured default|^ +at /m)
  }
  assert.equal(claudeTurns(), 0)
  // A session that goes on can still choose a model.
  const answers = await rpc(['--model', 'no-such-model'], [{ type: 'set_model', provider: 'claude-code', modelId: 'claude-sonnet-4-6', persist: false }])
  assert.deepEqual([states(answers), claudeTurns()], [['completed'], 1])
  assert.equal(readFileSync(join(agentDir, 'settings.json'), 'utf8'), saved)
})

test('a saved Anthropic model stays when the check of Claude Code is unclear', async () => {
  // With a clear answer it would move to Claude Code, so that program is the reason.
  const saved = saveSettings({ defaultProvider: 'anthropic', defaultModel: 'claude-sonnet-4-6', defaultThinkingLevel: 'high' })
  install('claude', "if (args[0] === 'auth') process.exit(1)")
  const { stderr } = await gsd(['--no-approve', '-p', 'hello'])
  assert.match(stderr, /Could not check the sign-in of Claude Code: .* Your saved choice anthropic\/claude-sonnet-4-6 is unchanged; this start uses [a-z-]+\//)
  assert.equal(readFileSync(join(agentDir, 'settings.json'), 'utf8'), saved)
})

test('a sign-out that the program reports is saved as before', async () => {
  useCursor()
  install('cursor-agent', "if (args[0] === 'status') { console.log('Not logged in'); process.exit() }")
  install('claude', CLAUDE_TURN)
  const { code, stderr } = await gsd(['--no-approve', '-p', 'hello'])
  assert.deepEqual([code, claudeTurns()], [0, 1], stderr)
  assert.equal(stderr.includes('Could not check'), false, stderr)
  assert.deepEqual(savedChoice(), { defaultProvider: 'claude-code', defaultModel: 'claude-opus-4-6', defaultThinkingLevel: 'off' })
})

// Claude Code stops itself when the computer has a managed MCP file.
const MANAGED = 'You cannot use --strict-mcp-config when an enterprise MCP config is present'

test('the managed file of Claude Code is a refusal too: print, JSON and RPC', async () => {
  const text = managedMcpRefusal(undefined, MANAGED)
  assert.deepEqual([text, managedMcpRefusal('plan-slice')].map((message) => classifyError(message)), [{ kind: 'permanent' }, { kind: 'permanent' }])
  install('claude', `if (args[0] !== '--version' && args[0] !== 'auth') { process.stderr.write(${JSON.stringify(MANAGED)}); setTimeout(() => process.exit(1), 200); return }`)
  saveSettings({ defaultProvider: 'claude-code', defaultModel: 'claude-sonnet-4-6' })

  const print = await gsd(['--no-approve', '-p', 'hello'])
  assert.equal(print.code, 1)
  assert.equal(print.stderr.split(text).length, 2, print.stderr)

  const json = await gsd(['--no-approve', '--mode', 'json', '-p', 'hello'])
  assert.equal(json.code, 1)
  const errors = jsonLines(json.stdout).filter(({ type, message }) => type === 'message_end' && message.role === 'assistant')
  assert.deepEqual(errors.map(({ message }) => [message.stopReason, message.errorMessage]), [['error', text]])

  const { stdout } = await gsd(['--no-approve', '--mode', 'rpc'], {
    input: '{"id":"1","type":"init","protocolVersion":2,"clientId":"test"}\n{"id":"2","type":"prompt","message":"hello"}\n',
    until: '"type":"execution_complete"',
  })
  const done = jsonLines(stdout.slice(0, stdout.lastIndexOf('\n'))).filter(({ type }) => type === 'execution_complete')
  assert.deepEqual(done.map(({ status, reason }) => [status, reason]), [['error', text]])
  assert.equal(claudeTurns(), 3)
})

// ─── gsd headless ───────────────────────────────────────────────────────────

type Emit = (event: object) => void
const failed = { role: 'assistant', content: [], stopReason: 'error', errorMessage: refusal('Cursor') }
const agentEnd = { type: 'agent_end', messages: [{ role: 'user', content: 'x' }, failed] }
const complete = { type: 'execution_complete', status: 'error', reason: refusal('Cursor') }
const notice = { type: 'extension_ui_request', method: 'notify', message: `Auto-mode paused due to provider error: ${refusal('Cursor')}` }

/** Runs `gsd headless` with a stand-in for its session. Returns the exit code and stderr. */
async function headless(t: TestContext, command: string, protocol: 1 | 2, session: (emit: Emit) => void): Promise<{ code: number; stderr: string; starts: number }> {
  let stderr = ''
  let code = -1
  let started = 0
  t.mock.method(process.stderr, 'write', (text: string, done?: () => void) => { stderr += text; done?.(); return true })
  t.mock.method(process, 'exit', (value: number) => { code = value; throw new Error('exit') })
  const rpc = RpcClient.prototype
  t.mock.method(rpc, 'start', async () => { started++ })
  t.mock.method(rpc, 'stop', async () => {})
  t.mock.method(rpc, 'init', async () => { if (protocol === 1) throw new Error('no protocol v2') })
  t.mock.method(rpc, 'waitForEvent', async () => true)
  t.mock.method(rpc, 'sendUIResponse', () => {})
  t.mock.method(rpc, 'prompt', async function (this: InstanceType<typeof RpcClient>) {
    session((event) => this['handleLine'](JSON.stringify(event)))
  })
  await assert.rejects(runHeadless(parseHeadlessArgs(['node', 'gsd', 'headless', '--timeout', '3000', '--max-restarts', '1', ...command.split(' ')])), { message: 'exit' })
  t.mock.restoreAll()
  return { code, stderr, starts: started }
}

// Enough events for crash recovery to restart a normal failure.
const toolStarts = (emit: Emit) => { for (let i = 0; i < 7; i++) emit({ type: 'tool_execution_start', toolName: 'bash' }) }

for (const { name, command, protocol, session, code } of [
  { name: 'execution_complete', command: 'brief', protocol: 2, code: 1, session: (emit) => { toolStarts(emit); emit(complete); emit(agentEnd) } },
  { name: 'a quick command', command: 'status', protocol: 2, code: 1, session: (emit) => { emit(complete); emit(agentEnd) } },
  { name: 'raw agent_end after a failed negotiation', command: 'brief', protocol: 1, code: 1, session: (emit) => { toolStarts(emit); emit(agentEnd) } },
  { name: 'raw agent_end of a quick command', command: 'status', protocol: 1, code: 1, session: (emit) => emit(agentEnd) },
  { name: 'a late notice', command: 'status', protocol: 1, code: 1, session: (emit) => { emit(agentEnd); emit({ type: 'extension_ui_request', method: 'notify', message: 'Auto-mode stopped' }) } },
  { name: 'the outcome of auto mode', command: 'auto', protocol: 2, code: 10, session: (emit) => { emit(complete); emit(agentEnd); emit(notice); emit(notice); emit({ type: 'workflow_outcome', status: 'blocked', exitCode: 10 }) } },
  { name: 'an outcome that says success', command: 'next', protocol: 2, code: 1, session: (emit) => { emit(complete); emit({ type: 'workflow_outcome', status: 'completed', exitCode: 0 }) } },
  { name: 'JSON output', command: '--output-format json brief', protocol: 2, code: 1, session: (emit) => { emit(complete); emit(agentEnd) } },
] as Array<{ name: string; command: string; protocol: 1 | 2; code: number; session: (emit: Emit) => void }>) {
  test(`headless, ${name}: the refusal is shown once and is a failure`, { timeout: 30_000 }, async (t) => {
    const result = await headless(t, command, protocol, session)
    assert.equal(result.code, code, result.stderr)
    assert.equal(result.stderr.split(refusal('Cursor')).length, 2, result.stderr)
    assert.equal(result.starts, 1, 'no restart')
  })
}

const failedEnd = { type: 'message_end', message: failed }
const note = (message: string) => ({ type: 'extension_ui_request', method: 'notify', message })

test('headless knows a refusal by the status and the text of the turn', { timeout: 30_000 }, async (t) => {
  const quote = `The words are: ${refusal('Cursor')}`
  const success = { type: 'agent_end', messages: [{ role: 'assistant', content: [{ type: 'text', text: quote }], stopReason: 'stop', errorMessage: quote }] }
  for (const session of [
    (emit: Emit) => emit({ type: 'execution_complete', status: 'completed', reason: quote }),
    (emit: Emit) => { emit({ type: 'message_end', message: success.messages[0] }); emit(success) },
  ]) assert.equal((await headless(t, 'status', 2, session)).code, 0)
  // A line that quotes the words before the refusal does not replace it.
  const { code, stderr } = await headless(t, 'status', 2, (emit) => { emit(note(`Info: ${FOLDER_NOT_TRUSTED}`)); emit(failedEnd); emit(complete) })
  assert.equal(code, 1)
  assert.match(stderr, new RegExp(`\\[gsd\\] +Info: ${FOLDER_NOT_TRUSTED}`))
  assert.equal(stderr.split(refusal('Cursor')).length, 2, stderr)
})

test('headless, the managed file of Claude Code: shown once and a failure', async (t) => {
  const text = managedMcpRefusal(undefined, MANAGED)
  const message = { ...failed, errorMessage: text }
  for (const protocol of [1, 2] as const) {
    const { code, stderr } = await headless(t, 'status', protocol, (emit) => {
      emit({ type: 'message_end', message })
      emit({ type: 'agent_end', messages: [message] })
      if (protocol === 2) emit({ type: 'execution_complete', status: 'error', reason: text })
    })
    assert.equal(code, 1)
    assert.equal(stderr.split(text).length, 2, stderr)
  }
})

// The child is a real process on a real pipe. It pauses with the function of auto mode,
// which sends its notice first, saves its state and only then reports the outcome.
for (const protocol of [1, 2] as const) {
  for (const output of ['text', 'stream-json']) {
    test(`headless lets a refused auto mode finish its pause: protocol ${protocol}, ${output}`, { timeout: 30_000 }, async (t) => {
      const saved = join(project, 'saved')
      const child = join(project, 'session.mjs')
      writeFileSync(child, `
import { createInterface } from 'node:readline'
import { setTimeout as wait } from 'node:timers/promises'
import { writeFileSync } from 'node:fs'
import { pauseAutoForProviderError } from ${JSON.stringify(pauseModule)}
const send = (data) => process.stdout.write(JSON.stringify(data) + '\\n')
createInterface({ input: process.stdin }).on('line', async (line) => {
  const { id, type } = JSON.parse(line)
  const success = type !== 'init' || ${protocol} === 2
  send({ type: 'response', id, command: type, success, ...(success ? { data: {} } : { error: 'unknown command' }) })
  if (type === 'init') send({ type: 'extensions_ready' })
  if (type !== 'prompt') return
  send(${JSON.stringify(failedEnd)})
  await wait(20)
  await pauseAutoForProviderError({ notify: (message) => send({ type: 'extension_ui_request', id: 'n', method: 'notify', message }) },
    ${JSON.stringify(`: ${refusal('Cursor')}`)}, async () => {
      await wait(350)
      writeFileSync(${JSON.stringify(saved)}, '')
      send({ type: 'workflow_outcome', status: 'blocked', exitCode: 10, reason: 'the outcome' })
    })
  send(${JSON.stringify(agentEnd)})
  if (${protocol} === 2) send(${JSON.stringify(complete)})
})
`)
      process.env.GSD_BIN_PATH = child
      t.after(() => { delete process.env.GSD_BIN_PATH })
      let code = -1
      let stderr = ''
      let stdout = ''
      t.mock.method(process.stderr, 'write', (text: string, done?: () => void) => { stderr += text; done?.(); return true })
      const write = process.stdout.write.bind(process.stdout)
      t.mock.method(process.stdout, 'write', (...args: Parameters<typeof write>) => {
        // The test runner reports through the same stream.
        if (typeof args[0] !== 'string' || !args[0].startsWith('{"type":')) return write(...args)
        stdout += args[0]
        for (const done of args) if (typeof done === 'function') done()
        return true
      })
      t.mock.method(process, 'exit', (value: number) => { code = value; throw new Error('exit') })
      const flags = output === 'text' ? [] : ['--output-format', output]
      await assert.rejects(runHeadless(parseHeadlessArgs(['node', 'gsd', 'headless', '--max-restarts', '1', ...flags, 'auto'])), { message: 'exit' })
      t.mock.restoreAll()
      assert.equal(existsSync(saved), true, `the pause was not finished: ${stderr}`)
      assert.equal(code, 10, stderr)
      assert.equal(stderr.split(refusal('Cursor')).length, 2, stderr)
      if (output !== 'text') assert.match(stdout, /"type":"workflow_outcome".*"reason":"the outcome"/)
    })
  }
}

test('headless ends a multi-turn command that reports no outcome after a refusal', { timeout: 5_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const result = await headless(t, 'discuss --timeout 3600000', 2, (emit) => {
    emit(complete)
    setImmediate(() => t.mock.timers.tick(10_000))
  })
  assert.equal(result.code, 1)
  assert.equal(result.stderr.split(refusal('Cursor')).length, 2, result.stderr)
})

test('an ordinary provider error is reported as before', async (t) => {
  const event = (errorMessage: string) => ({ type: 'agent_end', willRetry: false, messages: [{ ...failed, errorMessage }] }) as never
  assert.deepEqual(executionResult(event('500 server error'), false), { status: 'completed' })
  const { code } = await headless(t, 'status', 1, (emit) => emit({ type: 'agent_end', messages: [{ ...failed, errorMessage: '500 server error' }] }))
  assert.equal(code, 0)
})
