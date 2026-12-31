// What the user, and a program that connects later, learns about project files
// that a start skipped. The starts use the built program and a local model server.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, test, type TestContext } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { EventBridge } from '../../packages/daemon/dist/event-bridge.js'
import { SessionManager as DaemonSessionManager } from '../../packages/daemon/dist/session-manager.js'
import { createMcpServer } from '../../packages/mcp-server/dist/server.js'
import { SessionManager as McpSessionManager } from '../../packages/mcp-server/dist/session-manager.js'

const loader = resolve('dist/loader.js')
// Read once: a test below changes the environment while others run.
const temporary = tmpdir()
const headless = pathToFileURL(resolve('dist/headless.js')).href
const skipped = 'Project files skipped (.gsd/settings.json, .gsd/extensions)'
const differs = "The project's own model, tools and shell settings were skipped, so cost can differ."

// GSD uses an installed program of these as a model when there is no other one.
const path = (process.env.PATH ?? '').split(delimiter)
  .filter((folder) => !['agy', 'claude', 'cursor-agent', 'gemini'].some((name) => existsSync(join(folder, name)) || existsSync(join(folder, `${name}.cmd`)) || existsSync(join(folder, `${name}.exe`))))
  .join(delimiter)

/**
 * Clean-up steps in one hook, the newest first: the programs of a test end before
 * their folder goes. A step that fails does not stop the others.
 */
function cleaner(t: TestContext): (step: () => unknown) => void {
  const steps: Array<() => unknown> = []
  t.after(async () => {
    const errors: unknown[] = []
    for (const step of steps.reverse()) {
      try {
        await step()
      } catch (error) {
        errors.push(error)
      }
    }
    if (errors.length > 0) throw errors[0]
  })
  return (step) => { steps.push(step) }
}

/** A local model server. `status` 500 makes every request fail. */
async function startModel(t: TestContext, status = 200): Promise<string> {
  const server = createServer((_request, response) => {
    if (status !== 200) return void response.writeHead(status).end('{}')
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    const choice = { index: 0, delta: { content: 'OK' }, finish_reason: 'stop' }
    response.end(`data: ${JSON.stringify({ id: 'local', choices: [choice] })}\n\ndata: [DONE]\n\n`)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return `http://127.0.0.1:${address.port}/v1`
}

function setup(t: TestContext, options: { url?: string; settings?: object; saved?: boolean; models?: boolean } = {}) {
  const base = realpathSync.native(mkdtempSync(join(temporary, 'gsd-notice-')))
  const atEnd = cleaner(t)
  atEnd(() => rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  const home = join(base, 'home')
  const agent = join(home, '.gsd', 'agent')
  const write = (path: string, content: string | object) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content))
  }
  const marker = join(base, 'marker')
  /** A project with its own model and an extension that leaves a mark. */
  const project = (name: string) => {
    const root = join(base, name)
    write(join(root, '.gsd', 'settings.json'), { defaultProvider: 'local', defaultModel: 'project-model' })
    write(join(root, '.gsd', 'extensions', 'mark.js'),
      `import { appendFileSync } from "node:fs"\nappendFileSync(${JSON.stringify(marker)}, "ran\\n")\nexport default function () {}\n`)
    if (options.saved !== undefined) {
      const path = join(agent, 'trust.json')
      const answers = existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) : {}
      write(path, { ...answers, [root]: options.saved })
    }
    return root
  }
  const model = (id: string) => ({ id, name: id, contextWindow: 100_000, maxTokens: 100 })
  if (options.models !== false) {
    write(join(agent, 'models.json'), { providers: { local: {
      baseUrl: options.url ?? 'http://127.0.0.1:9/v1', api: 'openai-completions', apiKey: 'none',
      models: [model('user-model'), model('project-model')],
    } } })
  }
  const settingsPath = join(agent, 'settings.json')
  write(settingsPath, options.settings ?? { defaultProvider: 'local', defaultModel: 'user-model', retry: { enabled: false } })
  const env: Record<string, string> = {
    PATH: path, HOME: home, USERPROFILE: home, GSD_HOME: join(home, '.gsd'),
    GIT_CEILING_DIRECTORIES: base, TMPDIR: base, TEMP: base, TMP: base,
    PI_OFFLINE: '1', GSD_SKIP_RTK_INSTALL: '1', GSD_RTK_DISABLED: '1',
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
  }
  async function run(cwd: string, args: string[], extra: Record<string, string> = {}) {
    const child = spawn(process.execPath, args, { cwd, env: { ...env, ...extra }, stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000, killSignal: 'SIGKILL' })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    const [code] = await once(child, 'close') as [number | null]
    return { code, stdout, stderr, notices: stderr.split('\n').filter((line) => line.includes('Project files skipped')) }
  }
  return {
    base, agent, env, write, run, project, atEnd,
    ran: () => existsSync(marker),
    settings: () => JSON.parse(readFileSync(settingsPath, 'utf8')) as Record<string, unknown>,
  }
}

// On Windows a folder in a folder. Elsewhere one folder with a backslash in its name, so
// that a text with the path has one on every system.
const backslash = 'app\\one'

const undecided = (root: string) => `${skipped}: ${root} is not trusted. Run gsd there once and answer yes, or use gsd --approve ... for one run.`

describe('the line on stderr', { concurrency: 2 }, () => {
  for (const [title, flags, saved, text] of [
    ['no answer', [], undefined, undecided],
    ['--no-approve', ['--no-approve'], true, () => `${skipped}: --no-approve was given.`],
  ] as const) {
    test(`print mode names the model of the request (${title})`, async (t) => {
      const { project, run, ran } = setup(t, { url: await startModel(t), saved })
      const root = project('app')
      const plain = await run(root, [loader, ...flags, '-p', 'hello'])
      assert.equal(plain.code, 0, plain.stderr)
      assert.equal(plain.stdout, 'OK\n')
      assert.deepEqual(plain.notices, [`[gsd] ${text(root)} Model in use: local/user-model. ${differs}`])

      const json = await run(root, [loader, ...flags, '--mode', 'json', '-p', 'hello'])
      for (const line of json.stdout.trim().split('\n')) JSON.parse(line)
      assert.equal(json.notices.length, 1)
      assert.equal(ran(), false)
    })
  }

  test('a saved yes uses the model of the project and prints nothing', async (t) => {
    const { project, run, ran } = setup(t, { url: await startModel(t), saved: true })
    const result = await run(project('app'), [loader, '--mode', 'json', '-p', 'hello'])
    assert.equal(result.code, 0, result.stderr)
    assert.deepEqual(result.notices, [])
    assert.ok(result.stdout.includes('"model":"project-model"'))
    assert.ok(ran())
  })

  test('print mode names the selected model when the request failed', async (t) => {
    const { project, run } = setup(t, { url: await startModel(t, 500) })
    const root = project('app')
    const { notices } = await run(root, [loader, '-p', 'hello'])
    assert.deepEqual(notices, [`[gsd] ${undecided(root)} Model selected: local/user-model. ${differs}`])
  })

  test('print mode says how to choose a model when there is none', async (t) => {
    const { project, run } = setup(t, { models: false, settings: {} })
    const root = project('app')
    const { notices } = await run(root, [loader, '-p', 'hello'])
    assert.deepEqual(notices, [`[gsd] ${undecided(root)} No model is available. Choose one with "gsd config", or add --model <provider/model>.`])
  })

  test('a subagent leaves the line to its parent', async (t) => {
    const { project, run, ran } = setup(t, { url: await startModel(t) })
    const { stderr } = await run(project('app'), [loader, '-p', 'hello'], { GSD_SUBAGENT_CHILD: '1' })
    assert.equal(stderr.includes('Project files skipped'), false, stderr)
    assert.equal(ran(), false)
  })

  test('headless status makes no request, and its JSON stays clean', async (t) => {
    const { project, run, ran } = setup(t)
    const root = project('app')
    for (const args of [['headless', 'status'], ['headless', '--output-format', 'json', 'status'], ['headless', '--json', 'status']]) {
      const result = await run(root, [loader, ...args])
      assert.equal(result.code, 0, result.stderr)
      assert.deepEqual(result.notices, [`[gsd] ${undecided(root)} No model was used.`])
      if (args.length > 2) for (const line of result.stdout.trim().split('\n')) JSON.parse(line)
    }
    assert.equal(ran(), false)
  })

  // A stand-in session, because a real headless turn needs a workflow.
  const standIn = `
const { appendFileSync, readFileSync } = require('node:fs')
const print = (value) => console.log(JSON.stringify(value))
const { STARTS, PLAN } = process.env
appendFileSync(STARTS, 'x')
const plan = JSON.parse(PLAN)[readFileSync(STARTS, 'utf8').length - 1]
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, type } = JSON.parse(line)
  print({ type: 'response', command: type, id, success: true, data: { sessionId: 's', model: plan.state } })
  if (type === 'init') print({ type: 'extensions_ready' })
  if (type !== 'prompt') return
  for (const event of plan.events) print(event)
  if (plan.exit !== undefined) setTimeout(() => process.exit(plan.exit), 100)
}).on('close', () => process.exit(0))
`
  const start = (model: string, stopReason = 'stop') =>
    ({ type: 'message_start', message: { role: 'assistant', provider: 'local', model, stopReason } })
  const state = { provider: 'local', id: 'user-model' }
  const end = { type: 'agent_end', messages: [] }
  for (const [title, plan, args, sentence] of [
    ['names the model of the first request, not the selected one',
      [{ state, events: [start('auto-model'), start('later-model'), end] }], [], `Model in use: local/auto-model. ${differs}`],
    ['prints one line over a restart',
      [{ state, events: [start('auto-model')], exit: 1 }, { state, events: [start('later-model')], exit: 1 }],
      ['--max-restarts', '1', 'auto'], `Model in use: local/auto-model. ${differs}`],
    ['prints the line when the run ends without a request', [{ state, events: [], exit: 1 }], ['--max-restarts', '0'], 'No model was used.'],
    ['prints the line at a timeout', [{ state, events: [] }], ['--timeout', '1500', '--max-restarts', '0'], 'No model was used.'],
    ['does not take a failed request for a model in use',
      [{ state, events: [start('user-model', 'error')], exit: 1 }], ['--max-restarts', '0'], `Model selected: local/user-model. ${differs}`],
    ['says when there is no model',
      [{ state: { provider: 'unknown', id: 'unknown' }, events: [], exit: 1 }], ['--max-restarts', '0'], 'No model is available. Choose one with "gsd config", or add --model <provider/model>.'],
  ] as const) {
    test(`headless ${title}`, async (t) => {
      const { base, project, run, write } = setup(t)
      const root = project('app')
      const child = join(base, 'session.cjs')
      write(child, standIn)
      const script = `const { parseHeadlessArgs, runHeadless } = await import(${JSON.stringify(headless)})\n` +
        `await runHeadless(parseHeadlessArgs(['node', 'gsd', 'headless', ...${JSON.stringify(args.some((arg) => arg === 'auto') ? args : [...args, 'status'])}]))\n`
      const result = await run(root, ['--input-type=module', '-e', script],
        { GSD_BIN_PATH: child, STARTS: join(base, 'starts'), PLAN: JSON.stringify(plan) })
      assert.deepEqual(result.notices, [`[gsd] ${undecided(root)} ${sentence}`], result.stderr)
      assert.equal(result.stdout.includes('Project files skipped'), false)
    })
  }

  test('controls and direction characters in a folder name are replaced', { skip: process.platform === 'win32' }, async (t) => {
    const { base, project, run } = setup(t)
    const root = project('app\u202e\u001b[31m')
    const result = await run(root, [loader, 'list'])
    assert.deepEqual(result.notices, [`[gsd] ${undecided(join(base, 'app??[31m'))}`])
  })

  test('the home folder has nothing to skip', async (t) => {
    const { base, run } = setup(t)
    for (const args of [['--list-models'], ['--approve', '--list-models'], ['list']]) {
      const result = await run(join(base, 'home'), [loader, ...args])
      assert.equal(result.code, 0, result.stderr)
      assert.deepEqual(result.notices, [])
    }
  })
})

describe('the global settings', { concurrency: 2 }, () => {
  const cases = {
    'no saved model': { defaultThinkingLevel: 'high' },
    'a saved model that is gone': { defaultProvider: 'local', defaultModel: 'gone', defaultThinkingLevel: 'high' },
  }
  for (const [title, before] of Object.entries(cases)) {
    for (const flags of [[], ['--no-approve']]) {
      test(`stay as they are when the project's model is skipped (${title}, ${flags[0] ?? 'no flag'})`, async (t) => {
        const { project, run, settings } = setup(t, { url: await startModel(t), settings: before })
        const root = project('app')
        const print = await run(root, [loader, ...flags, '-p', 'hello'])
        assert.equal(print.code, 0, print.stderr)
        assert.equal(print.stderr.includes('saved default was rewritten'), false)
        assert.equal((await run(root, [loader, ...flags, 'headless', 'status'])).code, 0)
        const { defaultProvider, defaultModel, defaultThinkingLevel } = settings()
        assert.deepEqual({ defaultProvider, defaultModel, defaultThinkingLevel },
          { defaultProvider: undefined, defaultModel: undefined, ...before })
      })
    }
  }

  test('are repaired as before when nothing was skipped', async (t) => {
    const { base, run, settings } = setup(t, { url: await startModel(t), settings: cases['a saved model that is gone'] })
    const empty = join(base, 'empty')
    mkdirSync(empty)
    const result = await run(empty, [loader, '-p', 'hello'])
    assert.ok(result.stderr.includes('the saved default was rewritten to local/user-model'), result.stderr)
    assert.equal(settings().defaultModel, 'user-model')
  })

  test('are repaired as before when only MCP servers were skipped', async (t) => {
    const { base, run, write, settings } = setup(t, { url: await startModel(t), settings: cases['a saved model that is gone'] })
    const root = join(base, 'servers')
    write(join(root, '.mcp.json'), { mcpServers: { demo: { command: 'demo' } } })
    const result = await run(root, [loader, '--no-approve', '-p', 'hello'])
    assert.equal(result.code, 0, result.stderr)
    assert.deepEqual(result.notices, ['[gsd] Project files skipped (MCP servers in .mcp.json): --no-approve was given.'])
    assert.ok(result.stderr.includes('the saved default was rewritten to local/user-model'), result.stderr)
    assert.equal(settings().defaultModel, 'user-model')
  })

  test('count for a project that headless mode decides about first', async (t) => {
    const { base, run, write } = setup(t, { settings: { defaultProjectTrust: 'never' } })
    const root = join(base, 'servers')
    mkdirSync(join(root, '.gsd'), { recursive: true })
    write(join(root, '.mcp.json'), { mcpServers: { demo: { command: 'demo' } } })
    const { stderr, notices } = await run(root, ['--input-type=module', '-e',
      `const { parseHeadlessArgs, runHeadless } = await import(${JSON.stringify(headless)})
      await runHeadless(parseHeadlessArgs(['node', 'gsd', 'headless', 'doctor']))`])
    assert.equal(notices.length, 1, stderr)
    assert.match(notices[0]!, /^\[gsd\] Project files skipped \(MCP servers in \.mcp\.json\): there is no answer for .*"never"/)
  })
})

describe('a program that connects after the start', { concurrency: 2 }, () => {
  const environment = (atEnd: ReturnType<typeof cleaner>, env: Record<string, string>) => {
    const before = { ...process.env }
    for (const name of Object.keys(process.env)) delete process.env[name]
    Object.assign(process.env, env)
    atEnd(() => {
      for (const name of Object.keys(process.env)) delete process.env[name]
      Object.assign(process.env, before)
    })
  }
  /** `cleanup` of a manager leaves the program of a completed session. */
  const endSessions = (atEnd: ReturnType<typeof cleaner>, manager: McpSessionManager | DaemonSessionManager) => atEnd(async () => {
    const { sessions } = manager as unknown as { sessions: Map<string, { client: { stop(): Promise<void> } }> }
    await Promise.all([...sessions.values()].map(({ client }) => client.stop()))
  })
  const text = (root: string) => `[gsd] ${undecided(root)} Model selected: local/user-model. ${differs}`

  // One after the other: both managers give their own environment to the session.
  test('the MCP server and the daemon show the text', async (t) => {
    await t.test('MCP server: start result and status, also after many events', async (t) => {
      const { project, env, atEnd } = setup(t)
      environment(atEnd, { ...env, GSD_CLI_PATH: loader })
      const root = project('app')
      const sessions = new McpSessionManager()
      endSessions(atEnd, sessions)
      const { server } = await createMcpServer(sessions)
      type Tool = { handler: (args: object, extra: object) => Promise<{ content: Array<{ text: string }> }> }
      const tools = (server as unknown as { _registeredTools: Record<string, Tool> })._registeredTools
      const call = async (name: string, args: object) => JSON.parse((await tools[name].handler(args, {})).content[0].text)
      const started = await call('gsd_execute', { projectDir: root, command: '/gsd status' })
      assert.equal(started.projectNotice, text(root))
      const session = sessions.getSession(started.sessionId)!
      const event = { type: 'example' } as unknown as (typeof session.events)[number]
      for (let i = 0; i < 20; i++) session.events.push(event)
      const status = await call('gsd_status', { sessionId: started.sessionId })
      assert.equal(status.projectNotice, text(root))
      assert.equal(JSON.stringify(status.recentEvents).includes('Project files skipped'), false)
    })

    await t.test('daemon: welcome message', async (t) => {
      const { project, env, atEnd } = setup(t)
      environment(atEnd, { ...env, GSD_CLI_PATH: loader })
      const root = project(backslash)
      const logger = { info() {}, warn() {}, error() {}, debug() {} }
      const sessions = new DaemonSessionManager(logger as never)
      endSessions(atEnd, sessions)
      const sent: string[] = []
      const channel = { id: 'c', send: async (message: { content: string }) => {
        sent.push(message.content)
      } }
      const bridge = new EventBridge({
        sessionManager: sessions, logger, ownerId: 'o', config: {},
        channelManager: { createProjectChannel: async () => channel },
        client: { on() {}, off() {} },
      } as never)
      bridge.start()
      atEnd(() => bridge.stop())
      await sessions.startSession({ projectDir: root, command: '/gsd status' })
      const deadline = Date.now() + 20_000
      while (!sent.some((message) => message.includes('Project files skipped')) && Date.now() < deadline) {
        await new Promise((done) => setTimeout(done, 100))
      }
      // The message is Markdown: a backslash stands before each special character, also before another one.
      const plain = sent.map((message) => message.replace(/\\(.)/g, '$1'))
      assert.ok(plain.some((message) => message.includes(text(root))), sent.join('\n'))
    })

    await t.test('a session that cannot give its state starts all the same', async (t) => {
      const { base, project, env, write, atEnd } = setup(t)
      const child = join(base, 'session.cjs')
      write(child, `require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, type } = JSON.parse(line)
  console.log(JSON.stringify(type === 'get_state'
    ? { type: 'response', command: type, id, success: false, error: 'no state' }
    : { type: 'response', command: type, id, success: true, data: { sessionId: 's' } }))
}).on('close', () => process.exit(0))\n`)
      environment(atEnd, { ...env, GSD_CLI_PATH: child })
      const root = project('app')
      const mcp = new McpSessionManager()
      const daemon = new DaemonSessionManager({ info() {}, warn() {}, error() {}, debug() {} } as never)
      endSessions(atEnd, mcp)
      endSessions(atEnd, daemon)
      assert.equal(await mcp.startSession(root), 's')
      assert.equal(await daemon.startSession({ projectDir: root }), 's')
      assert.equal(mcp.getSession('s')?.projectNotice, undefined)
    })
  })

  for (const saved of [undefined, true]) {
    test(`gsd --mode mcp ${saved ? 'has no text after a yes' : 'gives the text to each client'}`, async (t) => {
      const { project, env, ran, atEnd } = setup(t, { saved })
      const root = project('app')
      const transport = new StdioClientTransport({ command: process.execPath, args: [loader, '--mode', 'mcp'], cwd: root, env, stderr: 'pipe' })
      let stderr = ''
      transport.stderr!.on('data', (chunk) => { stderr += chunk })
      const client = new Client({ name: 'test', version: '1.0.0' })
      atEnd(() => client.close())
      await client.connect(transport)
      assert.equal(client.getInstructions(), saved ? undefined : `[gsd] ${undecided(root)}`)
      assert.equal(stderr.includes('Project files skipped'), !saved)
      assert.equal(ran(), saved === true)
    })
  }

  // The answer of the server is fixed at its start, also when the saved one changes to a yes.
  for (const [title, flags, saved, expected, reason] of [
    ['no answer', [], undefined, [], ' is not trusted.'],
    ['--approve', ['--approve'], undefined, ['--approve-for', 'ROOT'], undefined],
    // Neither is a yes for the files of the project: the session says that it skips them.
    ['a yes for commands only', ['--approve-for', 'commands:ROOT'], undefined, ['--approve-for', 'commands:ROOT'], 'has a yes only for the commands of '],
    ['the automatic yes of an empty project', ['--approve-for', 'empty:ROOT'], undefined, ['--approve-for', 'empty:ROOT'], 'uses none of its files that need a yes.'],
    ['--no-approve', ['--no-approve'], true, ['--no-approve'], ': This session inherited a no from the run that started it.'],
    ['a saved no', [], false, ['--no-approve'], ': This session inherited a no from the run that started it.'],
  ] as const) {
    test(`gsd --mode mcp gives its answer to a session (${title})`, async (t) => {
      const { base, agent, project, env, write, atEnd } = setup(t, { saved })
      const root = project('app')
      const other = project('other')
      const named = (list: readonly string[]) => list.map((arg) => arg.replace('ROOT', () => root))
      // Notes its arguments and becomes the real session.
      const child = join(base, 'session.cjs')
      const calls = join(base, 'calls.jsonl')
      write(child, `require('node:fs').appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ pid: process.pid, args: process.argv.slice(2) }) + '\\n')
import(${JSON.stringify(pathToFileURL(loader).href)})\n`)
      const sessions = () => existsSync(calls)
        ? readFileSync(calls, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { pid: number; args: string[] }) : []
      // The sessions do not end with their server.
      atEnd(async () => {
        for (const { pid } of sessions()) {
          try {
            process.kill(pid, 'SIGKILL')
            while (process.kill(pid, 0)) await new Promise((done) => setTimeout(done, 20))
          } catch {
            // It has ended.
          }
        }
      })
      const client = new Client({ name: 'test', version: '1.0.0' })
      atEnd(() => client.close())
      await client.connect(new StdioClientTransport({
        command: process.execPath, args: [loader, ...named(flags), '--mode', 'mcp'], cwd: root, env: { ...env, GSD_CLI_PATH: child }, stderr: 'ignore',
      }))
      if (saved === false) write(join(agent, 'trust.json'), { [root]: true })
      const start = async (projectDir: string) => {
        const { content } = await client.callTool({ name: 'gsd_execute', arguments: { projectDir, command: '/gsd status' } })
        return JSON.parse((content as Array<{ text: string }>)[0].text) as { sessionId: string; projectNotice?: string }
      }
      const { projectNotice } = await start(root)
      // A yes for one run is not for another project. A no is.
      await start(other)
      const args = (list: readonly string[]) => ['--mode', 'rpc', ...named(list)]
      assert.deepEqual(sessions().map((session) => session.args), [args(expected), args(expected.length === 1 ? expected : [])])
      if (reason) assert.ok(projectNotice?.includes(reason), projectNotice)
      else assert.equal(projectNotice, undefined)
    })
  }

  for (const [title, saved, expected] of [['no answer', undefined, true], ['a yes', true, false]] as const) {
    test(`get_state ${expected ? 'has' : 'does not have'} the text (${title})`, async (t) => {
      const { project, env, write, atEnd } = setup(t, { saved })
      const root = project('app')
      const child = spawn(process.execPath, [loader, '--mode', 'rpc'], { cwd: root, env, stdio: ['pipe', 'pipe', 'ignore'] })
      const closed = once(child, 'close')
      atEnd(() => {
        child.kill('SIGKILL')
        return closed
      })
      let output = ''
      child.stdout.on('data', (chunk) => { output += chunk })
      const until = async (part: string) => {
        const deadline = Date.now() + 40_000
        while (!output.includes(part) && Date.now() < deadline) await new Promise((done) => setTimeout(done, 50))
        const line = output.split('\n').find((candidate) => candidate.includes(part))
        assert.ok(line, `no ${part} in ${output}`)
        return JSON.parse(line)
      }
      child.stdin.write('{"id":"1","type":"init","protocolVersion":2}\n')
      await until('"extensions_ready"')
      child.stdin.write('{"id":"late","type":"get_state"}\n')
      const { data } = await until('"id":"late"')
      assert.equal(data.projectNotice, expected ? text(root) : undefined)
      // Later clients learn what the session skipped when it loaded, not what is on disk now.
      const gsd = join(root, '.gsd')
      const changes = [
        () => write(join(gsd, 'SYSTEM.md'), 'new'),
        () => renameSync(join(gsd, 'settings.json'), join(gsd, 'old.json')),
        () => rmSync(gsd, { recursive: true }),
      ]
      for (const [index, change] of changes.entries()) {
        change()
        child.stdin.write(`{"id":"late-${index}","type":"get_state"}\n`)
        assert.equal((await until(`"id":"late-${index}"`)).data.projectNotice, expected ? text(root) : undefined)
      }
      mkdirSync(gsd)
      // The model can change, and the text follows it.
      child.stdin.write('{"id":"model","type":"set_model","provider":"local","modelId":"project-model"}\n')
      await until('"id":"model"')
      child.stdin.write('{"id":"other-model","type":"get_state"}\n')
      assert.equal((await until('"id":"other-model"')).data.projectNotice, expected ? text(root).replace('user-model', 'project-model') : undefined)
      // Editors show the message of the session.
      assert.equal(output.includes('"method":"notify","message":"[gsd] Project files skipped'), expected, output)
      // The answer can only be given in a terminal: no question, and nothing saved.
      child.stdin.write('{"id":"trust","type":"prompt","message":"/trust"}\n')
      assert.ok((await until('To change the answer, type /trust')).message.includes(`Project: ${root}`))
      assert.equal(output.includes('"method":"select"'), false)
      assert.equal(existsSync(join(env.GSD_HOME, 'agent', 'trust.json')), saved === true)
    })
  }

  test('/trust in print mode shows the state on stderr', async (t) => {
    const { project, run, agent } = setup(t)
    const root = project('app')
    for (const mode of ['text', 'json']) {
      const result = await run(root, [loader, '--mode', mode, '-p', '/trust'])
      assert.equal(result.code, 0, result.stderr)
      assert.ok(result.stderr.includes(`Project: ${root}\nTrusted in this session: no answer yet, so not trusted\n`), result.stderr)
      if (mode === 'text') assert.equal(result.stdout, '')
      else for (const line of result.stdout.trim().split('\n')) JSON.parse(line)
    }
    assert.equal(existsSync(join(agent, 'trust.json')), false)
  })
})

// The session file belongs to `there`. The process uses the settings and extensions of
// the current folder `here`, and works in `there`.
describe('one project per process', { concurrency: 2 }, () => {
  /** A session file whose session works in `folder`. */
  const sessionIn = ({ base, write }: ReturnType<typeof setup>, folder: string, name = 'other') => {
    const file = join(base, `${name}.jsonl`)
    write(file, `${JSON.stringify({ type: 'session', version: 3, id: name, timestamp: '2026-01-01T00:00:00.000Z', cwd: folder })}\n`)
    return file
  }
  const belongsTo = (folder: string) => `This session belongs to another project. To use it, start gsd in its folder: ${folder}`
  const isGone = (folder: string) => `The folder of this session does not exist any more: ${folder}. To choose another session, type gsd sessions in a terminal.`
  const git = (cwd: string, ...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'ignore' })
  /** Writes where each session of the process works, and with which answer and model. */
  const reporter = ({ base, write }: ReturnType<typeof setup>) => {
    const seen = join(base, 'seen')
    const file = join(base, 'reporter.js')
    write(file, `import { appendFileSync } from "node:fs"
export default function (pi) {
  pi.on("session_start", (_event, ctx) => appendFileSync(${JSON.stringify(seen)}, JSON.stringify([ctx.cwd, ctx.isProjectTrusted(), ctx.model?.id]) + "\\n"))
}
`)
    return { file, seen: () => existsSync(seen) ? readFileSync(seen, 'utf8').trim().split('\n').map((line) => JSON.parse(line)) : [] }
  }

  for (const [title, flags, answers, kind] of [
    ['a yes for both', [], [true, true], 'project'], ['a yes for the start folder', [], [true, undefined], 'project'],
    ['no answer', [], [undefined, undefined], 'project'], ['--approve', ['--approve'], [undefined, undefined], 'project'],
    ['a project without files', [], [true, undefined], 'empty'], ['a folder that is gone', [], [true, true], 'gone'],
  ] as const) {
    test(`a session of another project stops the start (${title})`, async (t) => {
      const fixture = setup(t, { url: await startModel(t) })
      const { base, agent, write, run, project, ran } = fixture
      const here = project('here')
      const there = kind === 'project' ? project('there') : join(base, 'there')
      if (kind === 'empty') mkdirSync(join(there, '.gsd'), { recursive: true })
      write(join(agent, 'trust.json'), { [here]: answers[0], [there]: answers[1] })
      const file = sessionIn(fixture, there)
      const before = readFileSync(file, 'utf8')
      const { file: extension, seen } = reporter(fixture)
      for (const mode of [['-p', 'hello'], ['--mode', 'json', '-p', 'hello'], ['--mode', 'rpc'], ['--mode', 'mcp']]) {
        const result = await run(here, [loader, ...flags, '--extension', extension, '--session', file, ...mode])
        assert.equal(result.code, 1, `${mode}: ${result.stderr}`)
        assert.equal(result.stderr.trim(), `[gsd] ${kind === 'gone' ? isGone(there) : belongsTo(there)}`, mode.join(' '))
        assert.equal(result.stdout, '', mode.join(' '))
      }
      assert.equal(ran(), false)
      assert.deepEqual(seen(), [])
      assert.equal(existsSync(there), kind !== 'gone')
      assert.equal(readFileSync(file, 'utf8'), before)
    })
  }

  for (const saved of [true, undefined]) {
    test(`a session of the same project works from each of its folders (${saved ? 'a yes' : 'no answer'})`, async (t) => {
      const fixture = setup(t, { url: await startModel(t), saved })
      const { base, run, project } = fixture
      const root = project('here')
      git(root, 'init', '-q', '-b', 'main')
      git(root, 'add', '--all', '--force')
      git(root, 'commit', '-qm', 'first')
      const tree = join(root, '.gsd-worktrees', 'other') // Where -w puts it.
      git(root, 'worktree', 'add', '-q', '-b', 'other', tree)
      const part = join(root, 'part')
      mkdirSync(part)
      const { file: extension, seen } = reporter(fixture)
      const pairs = [[root, root], [root, tree], [root, part], [tree, root], [part, root]]
      for (const [index, [start, folder]] of pairs.entries()) {
        const result = await run(start, [loader, '--extension', extension, '--session', sessionIn(fixture, folder, `s${index}`), '-p', 'hello'])
        assert.equal(result.code, 0, result.stderr)
        assert.equal(result.stdout.trim(), 'OK')
      }
      assert.deepEqual(seen().map(([cwd, trusted]) => [cwd, trusted]), pairs.map(([, folder]) => [folder, saved === true]))
    })
  }

  test('a running session does not switch to another project', async (t) => {
    const fixture = setup(t, { saved: true })
    const { base, env, project, atEnd, write, run } = fixture
    const here = project('here')
    const there = project(backslash)
    const part = join(here, 'part')
    mkdirSync(part)
    git(here, 'init', '-q')
    const gone = join(base, 'gone')
    const { file: extension, seen } = reporter(fixture)
    const child = spawn(process.execPath, [loader, '--extension', extension, '--mode', 'rpc'], { cwd: here, env, stdio: ['pipe', 'pipe', 'ignore'] })
    const closed = once(child, 'close')
    atEnd(() => {
      child.kill('SIGKILL')
      return closed
    })
    let output = ''
    child.stdout.on('data', (chunk) => { output += chunk })
    const until = async (part: string) => {
      const deadline = Date.now() + 40_000
      const find = () => output.split('\n').slice(0, -1).find((line) => line.includes(part))
      while (!find() && Date.now() < deadline) await new Promise((done) => setTimeout(done, 50))
      const line = find()
      assert.ok(line, `no ${part} in ${output}`)
      return JSON.parse(line)
    }
    // The output has the text as JSON, which writes a backslash of a path as two.
    const notified = async (text: string) => {
      const { method, message } = await until(JSON.stringify(text))
      assert.deepEqual({ method, message }, { method: 'notify', message: text })
    }
    let count = 0
    const ask = (command: object) => {
      const id = `ask-${++count}`
      child.stdin.write(`${JSON.stringify({ id, ...command })}\n`)
      return until(`"id":"${id}"`)
    }
    child.stdin.write('{"id":"1","type":"init","protocolVersion":2}\n')
    await until('"extensions_ready"')
    const { sessionFile } = (await ask({ type: 'get_state' })).data
    for (const [folder, line] of [[there, belongsTo(there)], [gone, isGone(gone)]] as const) {
      const { data } = await ask({ type: 'switch_session', sessionPath: sessionIn(fixture, folder, folder === there ? 'there' : 'gone') })
      assert.deepEqual(data, { cancelled: true })
      await notified(line)
      assert.equal((await ask({ type: 'get_state' })).data.sessionFile, sessionFile)
    }
    assert.equal(existsSync(gone), false)
    assert.deepEqual(seen().map(([cwd]) => cwd), [here])
    const inside = sessionIn(fixture, part, 'inside')
    assert.deepEqual((await ask({ type: 'switch_session', sessionPath: inside })).data, { cancelled: false })
    assert.equal((await ask({ type: 'get_state' })).data.sessionFile, inside)
    assert.deepEqual((await ask({ type: 'new_session' })).data, { cancelled: false })
    // The subfolder gets a project of its own. A new process refuses this session too.
    write(join(part, '.gsd', 'settings.json'), {})
    assert.deepEqual((await ask({ type: 'switch_session', sessionPath: inside })).data, { cancelled: true })
    await notified(belongsTo(part))
    assert.deepEqual(seen().map(([cwd, trusted]) => [cwd, trusted]), [[here, true], [here, true], [here, true]])
    const fresh = await run(here, [loader, '--session', inside, '-p', 'hello'])
    assert.deepEqual([fresh.code, fresh.stderr.trim()], [1, `[gsd] ${belongsTo(part)}`])
  })
})
