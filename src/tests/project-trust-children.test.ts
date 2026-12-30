// Every GSD process that GSD starts gets the trust decision as an argument.
// A stand-in program takes the place of the child and records its arguments,
// so each test goes through the code that really starts the process.
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { after, afterEach, beforeEach, test, type TestContext } from 'node:test'
import * as piCodingAgent from '@gsd/pi-coding-agent'

const originalEnv = { ...process.env }
const originalArgv = [...process.argv]
const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'gsd-trust-children-')))
// The paths of the user folder come from these variables when the modules load.
process.env.HOME = process.env.USERPROFILE = join(base, 'home')
process.env.GSD_HOME = join(base, 'home', '.gsd')
process.env.GSD_CODING_AGENT_DIR = join(base, 'home', '.gsd', 'agent')
const testEnv = { ...process.env }

const { decideProjectTrust, isProjectTrusted, projectTrustChildArgs } = await import('../resources/shared/project-trust.ts')
const { parseHeadlessArgs, runHeadless } = await import('../headless.ts')
const { default: subagentExtension, runSingleAgentInCmuxSplit } = await import('../resources/extensions/subagent/index.ts')
const { resetOrchestrator, startParallel, stopParallel } = await import('../resources/extensions/gsd/parallel-orchestrator.ts')
const { resetSliceOrchestrator, startSliceParallel, stopSliceParallel } = await import('../resources/extensions/gsd/slice-parallel-orchestrator.ts')
const { closeDatabase } = await import('../resources/extensions/gsd/gsd-db.ts')
const { handleExtensions } = await import('../resources/extensions/gsd/commands-extensions.ts')
const { buildHeadlessCommandArgs, parseCliArgs } = await import('../cli-web-branch.ts')
const { launchWebMode } = await import('../web-mode.ts')
const { configureBridgeServiceForTests, getProjectBridgeServiceForCwd, resetBridgeServiceForTests } = await import('../web/bridge-service.ts')
const { getOrCreateSession } = await import('../../web/lib/pty-manager.ts')

const agentDir = process.env.GSD_CODING_AGENT_DIR
const starts = join(base, 'starts')
const packageRoot = join(base, 'package')
const loader = join(packageRoot, 'dist', 'loader.js')
const children: number[] = []
let count = 0

// With TEST_REAL_LOADER, the built gsd first runs with the same arguments, and stops
// before a prompt. `auto` would start work, so `status` takes its place.
const standIn = `
const args = process.argv.slice(2)
const { TEST_REAL_LOADER, ...realEnv } = process.env
let output
if (TEST_REAL_LOADER) {
  const session = !args.some((arg) => ['headless', 'remove', 'install'].includes(arg))
  const { status, stderr } = require('node:child_process').spawnSync(process.execPath,
    [TEST_REAL_LOADER, ...args.map((arg) => arg === 'auto' ? 'status' : arg), ...(session ? ['--extension', process.env.TEST_STOP] : [])],
    { env: { ...realEnv, GSD_BIN_PATH: TEST_REAL_LOADER }, stdio: ['ignore', 'ignore', 'pipe'], encoding: 'utf8', timeout: 60_000 })
  output = { status, stderr }
}
// One file for each start, and its name appears only when the text is complete.
const file = require('node:path').join(process.env.TEST_STARTS, Date.now() + '-' + process.pid)
require('node:fs').writeFileSync(file, JSON.stringify({ cwd: process.cwd(), args, output, pid: process.pid }))
require('node:fs').renameSync(file, file + '.json')
const print = (value) => console.log(JSON.stringify(value))
if (args.includes('rpc')) {
  require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
    const { id, type } = JSON.parse(line)
    print({ type: 'response', command: type, id, success: true, data: { models: [], sessionId: 's', isStreaming: false } })
    if (type === 'init') print({ type: 'extensions_ready' })
    if (type === 'prompt') print({ type: 'agent_end', messages: [] })
    // The command has ended, so its parent does not wait for more.
    if (type === 'prompt') print({ type: 'extension_ui_request', method: 'setStatus', statusKey: process.env.GSD_HEADLESS_COMMAND + ':complete' })
    // A new milestone does not end with the turn, so end the process instead.
    if (type === 'prompt' && process.env.TEST_END_AFTER_PROMPT) process.exit(1)
  }).on('close', () => process.exit(0))
} else if (args.includes('-p')) {
  print({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }], stopReason: 'stop',
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 } } })
} else if (!args.includes('interactive-message') && !['install', 'remove'].includes(args[0])) {
  setInterval(() => {}, 1000)
}
`

/** From here on, no decision about a project is known. */
function newProcess(): void {
  ;(globalThis as { [key: symbol]: Map<string, unknown> | undefined })[Symbol.for('gsd.projectTrust')]?.clear()
}

beforeEach(() => {
  newProcess()
  for (const name of Object.keys(process.env)) if (!(name in testEnv)) delete process.env[name]
  Object.assign(process.env, testEnv, { GSD_BIN_PATH: loader, TEST_STARTS: starts })
  for (const name of ['GSD_PARALLEL_WORKER', 'GSD_BUNDLED_EXTENSION_PATHS', 'GSD_PROJECT_ROOT', 'GSD_WORKTREE', 'GSD_STATE_DIR']) delete process.env[name]
  mkdirSync(dirname(loader), { recursive: true })
  writeFileSync(loader, standIn)
  rmSync(starts, { recursive: true, force: true })
  mkdirSync(starts)
  rmSync(join(agentDir, 'trust.json'), { force: true })
})

afterEach(() => {
  process.argv = [...originalArgv]
})

function isAlive(pid: number): boolean {
  try {
    return process.kill(pid, 0)
  } catch {
    return false
  }
}

after(async () => {
  // Windows cannot remove a folder in which a process still stands.
  for (let i = 0; i < 200 && children.some(isAlive); i++) await new Promise((done) => setTimeout(done, 50))
  assert.deepEqual(children.filter(isAlive), [], 'every child has ended')
  for (const name of Object.keys(process.env)) if (!(name in originalEnv)) delete process.env[name]
  Object.assign(process.env, originalEnv)
  rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

/** A new project folder. */
function project(): string {
  const root = join(base, `project-${++count}`)
  mkdirSync(join(root, '.gsd'), { recursive: true })
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: root, stdio: 'ignore' })
  git('init', '-b', 'main')
  git('commit', '--allow-empty', '-m', 'init')
  return root
}

function save(root: string, trusted: boolean): void {
  mkdirSync(agentDir, { recursive: true })
  new piCodingAgent.ProjectTrustStore(agentDir).set(root, trusted)
}

function decide(folder: string, flag?: boolean): void {
  decideProjectTrust({ folder, agentDir, flag })
}

/** Make `folder` a folder without a decision: its Git settings name another project, which has a saved yes. */
function withoutProject(folder: string): string {
  const target = project()
  save(target, true)
  rmSync(join(folder, '.gsd'), { recursive: true })
  execFileSync('git', ['config', 'core.worktree', target], { cwd: folder })
  decide(target)
  return folder
}

interface Start { cwd: string; args: string[]; output?: { status: number; stderr: string } }

/** The recorded starts since the last call. */
function recorded(): Start[] {
  return readdirSync(starts).filter((name) => name.endsWith('.json')).sort().map((name) => {
    const { pid, ...start } = JSON.parse(readFileSync(join(starts, name), 'utf8'))
    rmSync(join(starts, name))
    children.push(pid)
    return start
  })
}

/** What each decision of the parent must add to the arguments of a child in `root`. */
const decisions: Array<{ name: string; adds: (root: string) => string[]; saved?: boolean; prepare: (root: string, other: string) => void }> = [
  { name: 'no answer', adds: () => [], prepare: (root) => decide(root) },
  { name: 'a flag for yes', adds: (root) => ['--approve-for', root], prepare: (root) => decide(root, true) },
  { name: 'a flag for no', adds: () => ['--no-approve'], prepare: (root) => { save(root, true); decide(root, false) } },
  { name: 'a saved yes', adds: () => [], saved: true, prepare: (root) => { save(root, true); decide(root) } },
  { name: 'a saved no', adds: () => ['--no-approve'], saved: true, prepare: (root) => { save(root, false); decide(root) } },
  { name: 'a yes for another folder', adds: () => [], prepare: (_root, other) => decide(other, true) },
  { name: 'a no for another folder', adds: () => ['--no-approve'], prepare: (_root, other) => decide(other, false) },
  { name: 'a saved no for another folder', adds: () => ['--no-approve'], saved: true, prepare: (_root, other) => { save(other, false); decide(other) } },
  { name: 'a flag for yes in a folder without a project', adds: () => [], prepare: (_root, other) => decide(withoutProject(other), true) },
  { name: 'a flag for no in a folder without a project', adds: () => ['--no-approve'], prepare: (_root, other) => decide(withoutProject(other), false) },
]

// ─── gsd headless ───────────────────────────────────────────────────────────

function catchExit(t: TestContext): () => string {
  let stderr = ''
  t.mock.method(process, 'exit', (code: number) => { throw new Error(`exit ${code}`) })
  t.mock.method(process.stderr, 'write', (text: string, done?: () => void) => { stderr += text; done?.(); return true })
  return () => stderr
}

/** Runs a command line of `gsd` that starts headless mode, as src/cli.ts does. Returns the arguments of its child. */
async function headlessStart(t: TestContext, folder: string, ...line: string[]): Promise<string[]> {
  const flags = parseCliArgs(['node', 'gsd', ...line])
  const options = parseHeadlessArgs(['node', 'gsd', ...(flags.headlessArgs ?? ['headless', ...buildHeadlessCommandArgs(flags)])])
  t.mock.method(process, 'cwd', () => folder)
  const stderr = catchExit(t)
  await assert.rejects(runHeadless({ ...options, timeout: 10_000, maxRestarts: 0 }, flags), /exit [01]/, stderr())
  t.mock.restoreAll()
  const [start, ...more] = recorded()
  assert.deepEqual(more, [])
  assert.equal(start.cwd, folder)
  return start.args
}

for (const [flag, text] of [['--no-approve', '--approve'], ['--approve', '--no-approve']] as const) {
  test(`gsd headless counts ${flag} once, and the text "${text}" is no flag`, () => {
    const root = project()
    // The built gsd is the parent, the stand-in is its child.
    const start = (...args: string[]) => {
      const { status, stderr } = spawnSync(process.execPath, [resolve('dist/loader.js'), ...args, '--timeout', '20000', '--max-restarts', '0'],
        { cwd: root, env: { ...process.env, PI_OFFLINE: '1', GSD_SKIP_RTK_INSTALL: '1', GSD_RTK_DISABLED: '1' }, encoding: 'utf8', timeout: 60_000 })
      assert.equal(status, 0, stderr)
      return recorded().map((child) => child.args)
    }
    const adds = flag === '--approve' ? ['--approve-for', root] : [flag]
    for (const args of [
      [flag, '--append-system-prompt', text, 'headless', 'status'],
      ['--append-system-prompt', text, flag, 'headless', 'status'],
    ]) assert.deepEqual(start(...args), [['--mode', 'rpc', ...adds]], args.join(' '))
    // Other options before the word still count.
    assert.deepEqual(start('--thinking', 'low', flag, '--bare', 'headless', 'status'), [['--mode', 'rpc', '--thinking', 'low', '--bare', ...adds]])
  })
}

test('without an answer the child of gsd headless keeps its arguments', async (t) => {
  assert.deepEqual(await headlessStart(t, project(), 'headless', 'status'), ['--mode', 'rpc'])
  assert.deepEqual(await headlessStart(t, project(), 'headless', '--bare', '--thinking', 'low', 'status'), ['--mode', 'rpc', '--thinking', 'low', '--bare'])
})

test('the child of gsd headless gets the answer of this run', async (t) => {
  const flagged = project()
  assert.deepEqual(await headlessStart(t, flagged, '--approve', 'headless', 'status'), ['--mode', 'rpc', '--approve-for', flagged])
  // The child reads a saved yes itself.
  const saved = project()
  save(saved, true)
  assert.deepEqual(await headlessStart(t, saved, 'headless', 'status'), ['--mode', 'rpc'])
  newProcess()
  assert.deepEqual(await headlessStart(t, saved, '--no-approve', 'headless', 'status'), ['--mode', 'rpc', '--no-approve'])
  assert.equal(isProjectTrusted(saved), false)
})

test('gsd headless keeps an earlier decision of the command line', async (t) => {
  const root = project()
  decide(root, false)
  assert.deepEqual(await headlessStart(t, root, 'headless', 'status'), ['--mode', 'rpc', '--no-approve'])
})

test('gsd headless takes the yes of a parent process only for the project that it names', async (t) => {
  const root = project()
  const other = project()
  assert.deepEqual(await headlessStart(t, root, '--approve-for', root, 'headless', 'status'), ['--mode', 'rpc', '--approve-for', root])
  assert.equal(isProjectTrusted(root), true)
  assert.deepEqual(await headlessStart(t, other, '--approve-for', root, 'headless', 'status'), ['--mode', 'rpc'])
  assert.equal(isProjectTrusted(other), false)
  // It is not an answer of the user, so it does not change an earlier decision.
  const no = project()
  save(no, false)
  decide(no)
  assert.deepEqual(await headlessStart(t, no, '--approve-for', no, 'headless', 'status'), ['--mode', 'rpc', '--no-approve'])
  assert.deepEqual(JSON.parse(readFileSync(join(agentDir, 'trust.json'), 'utf8')), { [no]: false })
})

test('the flag still counts when a new milestone makes a subfolder its own project', async (t) => {
  const folder = join(project(), 'part')
  mkdirSync(folder)
  process.env.TEST_END_AFTER_PROMPT = '1'
  assert.deepEqual(await headlessStart(t, folder, '--approve', 'headless', 'new-milestone', '--context-text', 'text'), ['--mode', 'rpc', '--approve-for', folder])
  assert.equal(existsSync(join(folder, '.gsd')), true)
})

test('a yes for the repository does not move to the project that a new milestone makes', async (t) => {
  process.env.TEST_END_AFTER_PROMPT = '1'
  const saved = project()
  save(saved, true)
  const folder = join(saved, 'part')
  mkdirSync(folder)
  assert.deepEqual(await headlessStart(t, folder, 'headless', 'new-milestone', '--context-text', 'text'), ['--mode', 'rpc'])
  assert.equal(isProjectTrusted(folder), false)
})

test('gsd headless in the home folder has no project, so its child gets a no or nothing', async (t) => {
  const home = process.env.HOME!
  mkdirSync(join(home, '.gsd'), { recursive: true })
  save(home, true)
  for (const [flags, adds] of [[[], []], [['--approve'], []], [['--no-approve'], ['--no-approve']]]) {
    newProcess()
    assert.deepEqual(await headlessStart(t, home, ...flags, 'headless', 'status'), ['--mode', 'rpc', ...adds])
  }
})

test('gsd quick and a piped gsd auto pass their flag to the session', async (t) => {
  const root = project()
  const start = (...line: string[]) => { newProcess(); return headlessStart(t, root, ...line) }
  assert.deepEqual(await start('quick', 'fix it'), ['--mode', 'rpc'])
  assert.deepEqual(await start('--approve', 'quick', 'fix it'), ['--mode', 'rpc', '--approve-for', root])
  assert.deepEqual(await start('--no-approve', 'quick', 'fix it'), ['--mode', 'rpc', '--no-approve'])
  assert.deepEqual(await start('--model', 'test-model', '--no-approve', 'auto'), ['--mode', 'rpc', '--no-approve'])
})

// ─── Subagents ──────────────────────────────────────────────────────────────

const agent = { name: 'helper', description: 'test agent', systemPrompt: '', source: 'user' as const, filePath: 'helper.md' }

async function subagentStart(sessionFolder: string, params: { cwd?: string; isolated?: boolean } = {}): Promise<Start> {
  mkdirSync(join(agentDir, 'agents'), { recursive: true })
  writeFileSync(join(agentDir, 'agents', 'helper.md'), '---\nname: helper\ndescription: test agent\n---\n')
  let tool: { execute: (...args: unknown[]) => Promise<unknown> } | undefined
  subagentExtension({
    on() {}, registerCommand() {}, async sendMessage() {},
    registerTool(definition: typeof tool) { tool = definition },
  } as never)
  await tool!.execute('call', { agent: 'helper', task: 'look', ...params }, undefined, undefined, { cwd: sessionFolder, hasUI: false })
  const [start, ...more] = recorded()
  assert.deepEqual(more, [])
  return start
}

for (const { name, adds, prepare } of decisions) {
  test(`a subagent with ${name}`, async () => {
    const root = project()
    prepare(root, project())
    assert.deepEqual(await subagentStart(root), { cwd: root, args: ['--mode', 'json', '-p', '--no-session', ...adds(root), 'Task: look'] })
  })
}

test('a subagent in another folder gets a no, but not a yes', async () => {
  const other = project()
  const yes = project()
  decide(yes, true)
  assert.deepEqual(await subagentStart(yes, { cwd: other }), { cwd: other, args: ['--mode', 'json', '-p', '--no-session', 'Task: look'] })
  const no = project()
  decide(no, false)
  assert.deepEqual(await subagentStart(no, { cwd: other }), { cwd: other, args: ['--mode', 'json', '-p', '--no-session', '--no-approve', 'Task: look'] })
})

for (const flag of [true, false]) {
  test(`an isolated subagent in a worktree gets the ${flag ? 'yes' : 'no'} of its project`, async (t) => {
    const settings = join(agentDir, 'settings.json')
    mkdirSync(agentDir, { recursive: true })
    writeFileSync(settings, JSON.stringify({ taskIsolation: { mode: 'worktree' } }))
    // The extension loader provides `require`; the test runner does not.
    const scope = globalThis as { require?: unknown }
    scope.require = () => piCodingAgent
    t.after(() => { delete scope.require; rmSync(settings) })
    const root = project()
    decide(root, flag)
    const start = await subagentStart(root, { isolated: true })
    assert.ok(start.cwd.startsWith(join(process.env.GSD_HOME!, 'wt')), start.cwd)
    assert.deepEqual(start.args, ['--mode', 'json', '-p', '--no-session', ...(flag ? ['--approve-for', root] : ['--no-approve']), 'Task: look'])
  })
}

test('a subagent in a cmux split gets the decision', async () => {
  const root = project()
  decide(root, false)
  const client = {
    createSplit: async () => 'surface',
    sendSurface: async (_surface: string, command: string) => { spawn('bash', ['-c', command], { stdio: 'ignore' }); return true },
    sendInterrupt: async () => {},
  }
  await runSingleAgentInCmuxSplit(client as never, 'right', root, [agent], 'helper', 'look', undefined, undefined,
    AbortSignal.timeout(20_000), undefined, () => ({}) as never, { contextMode: 'fresh' })
  assert.deepEqual(recorded().map((start) => start.args), [['--mode', 'json', '-p', '--no-session', '--no-approve', 'Task: look']])
})

// ─── Parallel workers ───────────────────────────────────────────────────────

/** Workers stay alive, so wait until the stand-in wrote its line. */
async function workerStart(): Promise<Start> {
  for (let i = 0; i < 1200; i++) {
    const [start] = recorded()
    if (start) return start
    await new Promise((done) => setTimeout(done, 50))
  }
  assert.fail('no worker started')
}

for (const { name, adds, prepare } of decisions) {
  test(`milestone and slice workers with ${name}`, async (t) => {
    const root = project()
    t.after(async () => {
      await stopParallel(root)
      stopSliceParallel()
      resetOrchestrator()
      resetSliceOrchestrator()
      closeDatabase()
    })
    prepare(root, project())
    assert.deepEqual((await startParallel(root, ['M001'], undefined)).started, ['M001'])
    const milestone = await workerStart()
    assert.notEqual(milestone.cwd, root)
    assert.deepEqual(milestone.args, [...adds(root), 'headless', '--json', 'auto'])

    assert.deepEqual((await startSliceParallel(root, 'M002', [{ id: 'S01' }])).started, ['S01'])
    const slice = await workerStart()
    assert.notEqual(slice.cwd, root)
    assert.deepEqual(slice.args, [...adds(root), 'headless', '--json', 'auto'])
  })
}

// ─── Package commands ───────────────────────────────────────────────────────

/** The `gsd` that `/gsd extensions <words>` starts in `folder` for a package-managed extension. */
async function packageStart(t: TestContext, folder: string, words: string, source: 'user' | 'project', localPath?: string): Promise<Start> {
  mkdirSync(join(process.env.GSD_HOME!, 'extensions'), { recursive: true })
  writeFileSync(join(process.env.GSD_HOME!, 'extensions', 'registry.json'), JSON.stringify({ version: 1, entries: { demo: {
    id: 'demo', enabled: true, source, version: '1.0.0', installedFrom: localPath ?? 'demo-package', installType: localPath ? 'local' : 'npm', extensionDir: join(folder, 'demo'),
    ...(source === 'project' ? { projectDir: folder } : {}),
  } } }))
  t.mock.method(process, 'cwd', () => folder)
  t.mock.method(globalThis, 'fetch', async () => Response.json({ version: '2.0.0' }))
  await handleExtensions(words, { ui: { notify() {} } } as never)
  t.mock.restoreAll()
  const [start, ...more] = recorded()
  assert.deepEqual(more, [])
  return start
}

for (const { name, adds, prepare } of decisions) {
  test(`gsd remove and gsd install for an extension with ${name}`, async (t) => {
    const root = project()
    prepare(root, project())
    assert.deepEqual(await packageStart(t, root, 'uninstall demo', 'user'), { cwd: root, args: ['remove', 'npm:demo-package', ...adds(root)] })
    assert.deepEqual(await packageStart(t, root, 'uninstall demo', 'project'), { cwd: root, args: ['remove', 'npm:demo-package', '--local', ...adds(root)] })
    assert.deepEqual(await packageStart(t, root, 'update demo', 'project'), { cwd: root, args: ['install', 'npm:demo-package', '--local', ...adds(root)] })
  })
}

// ─── Web ────────────────────────────────────────────────────────────────────

/** Start the web host for `folder`. A folder without a built host uses `next dev`. */
async function webHostStart(t: TestContext, folder: string, hostRoot: string) {
  let reachedHost = false
  const status = await launchWebMode(
    { cwd: folder, projectSessionsDir: join(base, 'sessions'), agentDir, packageRoot: hostRoot },
    {
      initResources() {},
      resolvePort: async () => 45_999,
      spawn: (command, args, options) => {
        reachedHost = true
        const child = spawn(command, args, options)
        t.after(() => { child.kill('SIGKILL') })
        return child
      },
      waitForBootReady: async () => {},
      openBrowser() {},
      pidFilePath: join(base, 'web.pid'),
      registryPath: join(base, 'web.json'),
      hostLogDir: base,
      stderr: { write: () => true },
    },
  )
  return { status, reachedHost }
}

for (const { name, adds, saved, prepare } of decisions) {
  test(`the web host with ${name}`, async (t) => {
    const hostRoot = join(base, 'web-host')
    mkdirSync(join(hostRoot, 'dist', 'web', 'standalone'), { recursive: true })
    writeFileSync(join(hostRoot, 'dist', 'web', 'standalone', 'server.js'), standIn)
    const root = project()
    const other = project()
    prepare(root, other)
    // `gsd --web <root>` can run in another folder.
    t.mock.method(process, 'cwd', () => other)
    assert.equal((await webHostStart(t, root, hostRoot)).status.ok, true)
    // A saved answer is not a flag: the sessions of the host read it themselves.
    assert.deepEqual((await workerStart()).args, saved ? [] : adds(root))
  })
}

test('the development web host cannot take the flag, so the start stops', async (t) => {
  const hostRoot = join(base, 'web-dev')
  mkdirSync(join(hostRoot, 'web'), { recursive: true })
  writeFileSync(join(hostRoot, 'web', 'package.json'), '{}')
  for (const flag of [true, false]) {
    const root = project()
    decide(root, flag)
    const { status, reachedHost } = await webHostStart(t, root, hostRoot)
    assert.equal(reachedHost, false)
    assert.equal(status.ok, false)
    assert.match(status.ok ? '' : status.failureReason, /--approve and --no-approve do not work with the development web host/)
  }
})

async function bridgeStart(t: TestContext, startFolder: string, folder = startFolder): Promise<string[]> {
  t.after(resetBridgeServiceForTests)
  configureBridgeServiceForTests({
    env: {
      ...process.env,
      GSD_WEB_PROJECT_CWD: startFolder,
      GSD_WEB_PROJECT_SESSIONS_DIR: 'sessions',
      GSD_WEB_PACKAGE_ROOT: packageRoot,
      GSD_WEB_HOST_KIND: 'packaged-standalone',
    },
  })
  await getProjectBridgeServiceForCwd(folder).ensureStarted()
  await resetBridgeServiceForTests()
  const [start, ...more] = recorded()
  assert.deepEqual(more, [])
  assert.equal(start.cwd, folder)
  return start.args
}

const bridgeArgs = ['--mode', 'rpc', '--continue', '--session-dir', 'sessions']

test('without an answer the web bridge keeps its arguments', async (t) => {
  const root = project()
  assert.deepEqual(await bridgeStart(t, root), bridgeArgs)
  assert.deepEqual(await bridgeStart(t, root, project()), bridgeArgs)
})

test('the web bridge passes a yes of the host with its project to every session', async (t) => {
  const root = project()
  process.argv = [...originalArgv, '--approve-for', root]
  // A session in another folder ignores it.
  assert.deepEqual(await bridgeStart(t, root), [...bridgeArgs, '--approve-for', root])
  assert.deepEqual(await bridgeStart(t, root, project()), [...bridgeArgs, '--approve-for', root])
})

test('the web bridge passes a no of the host to every folder', async (t) => {
  const root = project()
  const other = project()
  save(root, true)
  save(other, true)
  process.argv = [...originalArgv, '--no-approve']
  assert.deepEqual(await bridgeStart(t, root), [...bridgeArgs, '--no-approve'])
  assert.deepEqual(await bridgeStart(t, root, other), [...bridgeArgs, '--no-approve'])
})

test('the web bridge leaves a saved answer to the session, also when it changes', async (t) => {
  const root = project()
  for (const answer of [true, false, true]) {
    save(root, answer)
    assert.deepEqual(await bridgeStart(t, root), bridgeArgs)
  }
})

// Takes the place of the native package. It finds `gsd` as the terminal finds it on the PATH.
const ptyStandIn = `
exports.spawn = (file, args, { cwd, env }) => {
  const command = file === 'gsd' ? [process.execPath, env.TEST_GSD_ON_PATH, ...args] : [file, ...args]
  if (require('node:child_process').spawnSync(command[0], command.slice(1), { cwd, env }).status !== 0) throw new Error('no start')
  return { pid: 1, onData() {}, onExit() {}, kill() {} }
}
`

/** The `gsd` that the terminal of a web host starts. In a fallback the host has no GSD program of its own. */
function webTerminalStart(t: TestContext, startFolder: string, folder = startFolder, fallback = false, platform = process.platform): string[][] {
  const nodePty = join(base, 'node_modules', 'node-pty')
  mkdirSync(join(nodePty, 'lib'), { recursive: true })
  mkdirSync(join(nodePty, 'build', 'Release'), { recursive: true })
  writeFileSync(join(nodePty, 'package.json'), '{}')
  writeFileSync(join(nodePty, 'build', 'Release', 'pty.node'), '')
  writeFileSync(join(nodePty, 'lib', 'index.js'), ptyStandIn)
  process.env.GSD_WEB_PROJECT_CWD = startFolder
  process.env.GSD_WEB_PACKAGE_ROOT = fallback ? join(base, 'no-program') : packageRoot
  process.env.GSD_WEB_HOST_KIND = 'packaged-standalone'
  process.env.TEST_GSD_ON_PATH = loader
  // The web host provides `require`; the test runner does not.
  const scope = globalThis as { require?: unknown }
  scope.require = createRequire(join(base, 'host.js'))
  t.after(() => { delete scope.require })
  t.mock.method(process, 'cwd', () => base)
  t.mock.method(console, 'log', () => {})
  t.mock.method(console, 'warn', () => {})
  t.mock.method(console, 'error', () => {})
  const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!
  try {
    Object.defineProperty(process, 'platform', { ...realPlatform, value: platform })
    getOrCreateSession(`terminal-${++count}`, folder, 'gsd', ['interactive-message'])
  } finally {
    Object.defineProperty(process, 'platform', realPlatform)
    t.mock.restoreAll()
  }
  return recorded().map((start) => start.args)
}

for (const fallback of [false, true]) {
  const name = fallback ? 'gsd from the PATH in the web terminal' : 'gsd in the web terminal'

  test(`without a flag ${name} keeps its arguments`, (t) => {
    const root = project()
    assert.deepEqual(webTerminalStart(t, root, root, fallback), [['interactive-message']])
    for (const answer of [true, false]) {
      save(root, answer)
      assert.deepEqual(webTerminalStart(t, root, root, fallback), [['interactive-message']])
    }
  })

  test(`${name} gets the flag of the host before the messages`, (t) => {
    const root = project()
    // On Windows a gsd on the PATH gets only the no, never a folder name.
    for (const platform of ['linux', 'win32'] as const) {
      const yes = fallback && platform === 'win32' ? [] : ['--approve-for', root]
      const start = (folder: string, ...hostArgs: string[]) => {
        process.argv = [...originalArgv, ...hostArgs]
        return webTerminalStart(t, root, folder, fallback, platform)
      }
      for (const folder of [root, project()]) {
        assert.deepEqual(start(folder, '--approve-for', root), [[...yes, 'interactive-message']], platform)
        assert.deepEqual(start(folder, '--no-approve'), [['--no-approve', 'interactive-message']], platform)
        assert.deepEqual(start(folder), [['interactive-message']], platform)
      }
      // A claim without a value is no claim.
      assert.deepEqual(start(root, '--approve-for'), [['interactive-message']], platform)
    }
  })
}

for (const flag of [true, false]) {
  test(`a child in a folder without a project gets ${flag ? 'nothing after a yes' : 'the no'}`, async (t) => {
    const adds = flag ? [] : ['--no-approve']
    const folder = withoutProject(project())
    assert.equal(decideProjectTrust({ folder, agentDir, flag }).source, flag ? 'none' : 'run')
    assert.deepEqual((await subagentStart(folder)).args, ['--mode', 'json', '-p', '--no-session', ...adds, 'Task: look'])
    assert.deepEqual((await packageStart(t, folder, 'uninstall demo', 'user')).args, ['remove', 'npm:demo-package', ...adds])
    process.argv = [...originalArgv, ...projectTrustChildArgs(folder)]
    assert.deepEqual(await bridgeStart(t, folder), [...bridgeArgs, ...adds])
    for (const fallback of [false, true]) {
      assert.deepEqual(webTerminalStart(t, folder, folder, fallback), [[...adds, 'interactive-message']])
    }
  })
}

// ─── A subfolder that becomes a project during the run ──────────────────────

/** Children also run the built gsd. Returns the projects that they loaded an extension of since the last call. */
function useBuiltGsd(t: TestContext, baseUrl = 'http://127.0.0.1:9/v1'): () => string[] {
  const files = { 'settings.json': { defaultProvider: 'local', defaultModel: 'example', defaultProjectTrust: 'never' }, 'models.json': { providers: { local: {
    baseUrl, api: 'openai-completions', apiKey: 'none', models: [{ id: 'example', name: 'example', contextWindow: 1000, maxTokens: 100 }],
  } } } }
  mkdirSync(agentDir, { recursive: true })
  for (const [name, content] of Object.entries(files)) writeFileSync(join(agentDir, name), JSON.stringify(content))
  t.after(() => { for (const name of Object.keys(files)) rmSync(join(agentDir, name)) })
  const stop = join(base, 'stop.mjs')
  writeFileSync(stop, "export default (pi) => pi.on('session_start', () => process.exit(0))\n")
  const loaded = join(base, 'loaded')
  Object.assign(process.env, { TEST_REAL_LOADER: resolve('dist/loader.js'), TEST_STOP: stop, TEST_LOADED: loaded, PI_OFFLINE: '1', GSD_SKIP_RTK_INSTALL: '1', GSD_RTK_DISABLED: '1' })
  return () => {
    if (!existsSync(loaded)) return []
    const found = readFileSync(loaded, 'utf8').trim().split('\n')
    rmSync(loaded)
    return found
  }
}

/** Give `folder` its own .gsd with an extension and a package. */
function makeProject(folder: string): void {
  const extension = join(folder, '.gsd', 'extensions', 'marker')
  mkdirSync(extension, { recursive: true })
  writeFileSync(join(extension, 'index.js'), `import { appendFileSync } from 'node:fs'
appendFileSync(process.env.TEST_LOADED, ${JSON.stringify(`${folder}\n`)})
export default function () {}
`)
  writeFileSync(join(folder, '.gsd', 'settings.json'), JSON.stringify({ packages: ['../tools'] }))
}

const childStarts: Array<[name: string, start: (t: TestContext, folder: string, root: string) => Promise<unknown>]> = [
  ['gsd headless', (t, folder) => headlessStart(t, folder, 'headless', 'status')],
  ['gsd quick', (t, folder) => headlessStart(t, folder, '--approve', 'quick', 'fix it')],
  ['a piped gsd auto', (t, folder) => {
    process.env.TEST_END_AFTER_PROMPT = '1'
    return headlessStart(t, folder, '--approve', 'auto')
  }],
  ['a subagent', (_t, folder, root) => subagentStart(root, { cwd: folder })],
  ['a web session', (t, folder, root) => {
    // `gsd --web` gave these arguments to the host when it started.
    process.argv = [...originalArgv, ...projectTrustChildArgs(root)]
    return bridgeStart(t, root, folder)
  }],
]

for (const [name, start] of childStarts) {
  test(`${name} loads nothing of a project that appears in a subfolder during the run`, async (t) => {
    const loaded = useBuiltGsd(t)
    const root = project()
    makeProject(root)
    const part = join(root, 'part')
    mkdirSync(part)
    decide(root, true)
    assert.equal(decideProjectTrust({ folder: part, agentDir }).root, root)
    await start(t, root, root)
    assert.deepEqual([...new Set(loaded())], [root])
    makeProject(part)
    await start(t, part, root)
    assert.deepEqual(loaded(), [])
  })
}

test('gsd remove changes nothing in a project that appears in a subfolder during the run', async (t) => {
  useBuiltGsd(t)
  const root = project()
  makeProject(root)
  const part = join(root, 'part')
  mkdirSync(part)
  decide(root, true)
  assert.equal(decideProjectTrust({ folder: part, agentDir }).root, root)
  makeProject(part)
  const packages = (folder: string) => JSON.parse(readFileSync(join(folder, '.gsd', 'settings.json'), 'utf8')).packages
  assert.deepEqual((await packageStart(t, root, 'uninstall demo', 'project', join(root, 'tools'))).output, { status: 0, stderr: '' })
  assert.deepEqual(packages(root), [])
  const refused = await packageStart(t, part, 'uninstall demo', 'project', join(part, 'tools'))
  assert.match(refused.output!.stderr, /Project is not trusted/)
  assert.deepEqual(packages(part), ['../tools'])
})

/** Runs the built gsd against a stand-in provider. */
async function commandLines(t: TestContext) {
  const requests: string[] = []
  const server = createServer((request, response) => { requests.push(request.url!); response.writeHead(400).end() })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  t.after(() => { server.closeAllConnections(); server.close() })
  useBuiltGsd(t, `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`)
  delete process.env.TEST_REAL_LOADER
  const root = project()
  const run = (args: string[]) => new Promise<{ code: number | null; stdout: string; stderr: string }>((done, fail) => {
    const child = spawn(process.execPath, [resolve('dist/loader.js'), ...args], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000 })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (data) => { stdout += data })
    child.stderr.on('data', (data) => { stderr += data })
    child.on('error', fail).on('close', (code) => done({ code, stdout, stderr }))
  })
  return { requests, root, run }
}

// A trust flag adds the decision and changes nothing else. So an option before the
// word can still take the place of the command. The stand-in is the child here.
const headlessLines: Array<[line: string, output: RegExp, startsChild?: boolean]> = [
  ['--print headless query', /"phase":"pre-planning"/, false],
  ['--print headless doctor', /GSD doctor report/, false],
  // The word is the value of the second option here, for the parser of headless.
  ['--append-system-prompt --context-text headless query', /"phase":"pre-planning"/, false],
  ['--append-system-prompt --context-text headless query status', /"phase":"pre-planning"/, false],
  ['-p headless', /Running \/gsd -p\.\.\./],
  ['-p headless status', /Running \/gsd -p status\.\.\./],
  ['-p headless auto', /Running \/gsd -p auto\.\.\./],
  ['--tools read headless', /Running \/gsd read --tools\.\.\./],
  ['--tools read headless status', /Running \/gsd read --tools status\.\.\./],
  ['--tools read headless auto', /Running \/gsd read --tools auto\.\.\./],
]

for (const [line, output, startsChild = true] of headlessLines) {
  test(`gsd ${line} runs the same command with a trust flag, and asks no model`, async (t) => {
    const { requests, root, run } = await commandLines(t)
    const args = line.split(' ')
    for (const [flags, adds] of [[[], []], [['--approve'], ['--approve-for', root]], [['--no-approve'], ['--no-approve']]]) {
      const { stdout, stderr } = await run([...flags, ...args])
      assert.match(stdout + stderr, output, flags.join(' '))
      assert.deepEqual(recorded().map((child) => child.args), startsChild ? [['--mode', 'rpc', ...adds]] : [], flags.join(' '))
    }
    assert.deepEqual(requests, [])
  })
}

for (const flag of ['--approve', '--no-approve', '--approve-for']) {
  test(`the text ${flag} after the command word starts nothing and gives no answer`, async (t) => {
    const { requests, run } = await commandLines(t)
    const use = flag === '--approve-for' ? `${flag} <project>` : flag
    const lines = [
      ['headless', flag], ['headless', flag, 'status'], ['headless', 'status', flag], ['headless', '--other', flag, 'status'],
      ['headless', '--context-text', flag, 'status'], ['--print', 'headless', '--append-system-prompt', flag, 'status'],
      ['--no-approve', '--print', 'headless', '--append-system-prompt', flag, 'status'], ['quick', 'fix it', flag],
    ]
    const results = await Promise.all(lines.map(run))
    assert.deepEqual(recorded(), [])
    assert.deepEqual(requests, [])
    results.forEach((result, i) => {
      const command = lines[i].includes('quick') ? 'quick' : 'headless'
      assert.deepEqual(result, { code: 1, stdout: '', stderr: `[gsd] Error: ${flag} must stand before the command: gsd ${use} ${command} ...\n` }, lines[i].join(' '))
    })
  })
}

// A worker starts in a worktree, not in the subfolder. A subfolder gets workers of
// its own when it is also a repository, and then the parent looks for its root anew.
const workerStarts: Array<[name: string, start: (folder: string) => Promise<{ started: string[] }>]> = [
  ['a milestone worker', (folder) => startParallel(folder, ['M001'], undefined)],
  ['a slice worker', (folder) => startSliceParallel(folder, 'M002', [{ id: 'S01' }])],
]

for (const [name, start] of workerStarts) {
  const stop = async (folder: string) => {
    await stopParallel(folder)
    stopSliceParallel()
    resetOrchestrator()
    resetSliceOrchestrator()
    closeDatabase()
  }
  /** A project whose extension is also in each new worktree. */
  const commitProject = (folder: string) => {
    makeProject(folder)
    const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: folder, stdio: 'ignore' })
    git('init', '-b', 'main')
    git('add', '--force', '.gsd/extensions')
    git('commit', '-m', 'marker')
  }

  test(`${name} loads the project after a yes for this run`, async (t) => {
    const loaded = useBuiltGsd(t)
    const root = project()
    commitProject(root)
    decide(root, true)
    t.after(() => stop(root))
    assert.equal((await start(root)).started.length, 1)
    assert.equal((await workerStart()).output!.status, 0)
    assert.deepEqual([...new Set(loaded())], [root])
  })

  test(`${name} loads nothing of a project that appears in a subfolder during the run`, async (t) => {
    const loaded = useBuiltGsd(t)
    const root = project()
    commitProject(root)
    const part = join(root, 'part')
    mkdirSync(part)
    decide(root, true)
    assert.equal(decideProjectTrust({ folder: part, agentDir }).root, root)
    commitProject(part)
    t.after(() => stop(part))
    assert.equal((await start(part)).started.length, 1)
    assert.ok((await workerStart()).cwd.startsWith(part))
    assert.deepEqual(loaded(), [])
  })
}
