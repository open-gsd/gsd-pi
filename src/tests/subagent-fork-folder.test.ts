// The session of a subagent that has the history of its parent: in the project of the
// parent it is as the session of the parent, in another project it belongs to the folder
// of the subagent. All sessions are starts of the built program; a server in this file
// answers instead of a model.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { describe, test, type TestContext } from 'node:test'
import { SessionManager } from '@gsd/pi-coding-agent'
import { createSubagentLaunchPlan } from '../resources/extensions/subagent/launch.ts'

const loader = resolve('dist/loader.js')
// util-linux `script` gives the program a terminal; other systems have no such command.
const skip = process.platform !== 'linux'

type Message = { role: string; content: unknown }
type ToolCall = { name: string; arguments: object }
type Mode = 'terminal' | 'print' | 'rpc'

/** A project, and a server that gives each request the tool calls of `answer`, or the text "done". */
async function setup(t: TestContext) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'gsd-fork-')))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  const write = (path: string, content: string | object) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content))
  }
  const plan: { answer: (task: string, results: string[], request: string) => ToolCall | undefined } = { answer: () => undefined }
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', (chunk) => { body += chunk }).on('end', () => {
      const messages = (JSON.parse(body) as { messages: Message[] }).messages
      const text = (message: Message) => typeof message.content === 'string' ? message.content : JSON.stringify(message.content)
      const last = messages.findLastIndex(({ role }) => role === 'user')
      const call = plan.answer(text(messages[last]), messages.slice(last).filter(({ role }) => role === 'tool').map(text), body)
      const delta = call
        ? { tool_calls: [{ index: 0, id: `call-${messages.length}`, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.arguments) } }] }
        : { content: 'done' }
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      response.end(`data: ${JSON.stringify({ id: 'local', choices: [{ index: 0, delta, finish_reason: call ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`)
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const address = server.address()
  assert.ok(address && typeof address !== 'string')

  const home = join(base, 'home')
  const agent = join(home, '.gsd', 'agent')
  const root = join(base, 'app')
  write(join(root, 'file.txt'), 'one\n')
  // A project that tells which of its subagents loaded its files.
  const project = (folder: string) => write(join(folder, '.gsd', 'extensions', 'local.js'), `import { appendFileSync } from "node:fs"
export default function (pi) {
  if (process.env.GSD_SUBAGENT_CHILD) pi.on("session_start", () => appendFileSync(${JSON.stringify(join(base, 'loaded'))}, process.cwd() + "\\n"))
}
`)
  project(root)
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: root, stdio: 'pipe' })
  git('init', '-q', '-b', 'main')
  git('add', '-Af')
  git('commit', '-qm', 'first')
  write(join(agent, 'models.json'), { providers: { local: {
    baseUrl: `http://127.0.0.1:${address.port}/v1`, api: 'openai-completions', apiKey: 'none',
    models: [{ id: 'example', name: 'example', contextWindow: 200_000, maxTokens: 1000 }],
  } } })
  write(join(agent, 'settings.json'), { defaultProvider: 'local', defaultModel: 'example' })
  write(join(agent, 'agents', 'example.md'), '---\nname: example\ndescription: Example\n---\nExample\n')
  write(join(agent, 'trust.json'), { [root]: true })

  const env = {
    PATH: [dirname(process.execPath), process.env.PATH].join(delimiter), HOME: home, USERPROFILE: home, GSD_HOME: join(home, '.gsd'),
    GIT_CEILING_DIRECTORIES: base, TMPDIR: base, TEMP: base, TMP: base, PI_OFFLINE: '1', GSD_SKIP_RTK_INSTALL: '1', GSD_RTK_DISABLED: '1',
    GIT_AUTHOR_NAME: 'T', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 'T', GIT_COMMITTER_EMAIL: 't@example.invalid',
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
  }
  /** Where a terminal session in `folder` keeps its files. */
  const sessions = (folder: string) => join(home, '.gsd', 'sessions', `--${folder.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`)
  // Tells which session started. With START set it sends a message, and ends after the answer.
  const seen = join(base, 'seen')
  write(join(base, 'reporter.js'), `import { appendFileSync } from "node:fs"
export default function (pi) {
  pi.on("session_start", (_event, ctx) => {
    appendFileSync(${JSON.stringify(seen)}, ctx.sessionManager.getSessionId() + "\\n")
    if (process.env.START) setTimeout(() => pi.sendUserMessage("start"), 100)
    else setTimeout(() => process.exit(0), 0)
  })
  pi.on("agent_end", () => setTimeout(() => process.exit(0), 300))
}
`)
  /** Start gsd in a terminal in `cwd`, and type `key` at the question for a number. Gives the text and the id of the session. */
  async function terminal(cwd: string, args: string[], key = '', extra: NodeJS.ProcessEnv = {}) {
    rmSync(seen, { force: true })
    const command = ['stty cols 120 rows 40;', process.execPath, loader, '--extension', join(base, 'reporter.js'), ...args].join(' ')
    const session = spawn('script', ['-qfec', command, '/dev/null'], { cwd, env: { ...env, TERM: 'xterm-256color', ...extra }, stdio: ['pipe', 'pipe', 'ignore'], timeout: 90_000, killSignal: 'SIGKILL' })
    let text = ''
    session.stdout.on('data', (chunk) => {
      text += chunk
      if (key && text.includes('Enter session number')) {
        session.stdin.write(`${key}\r`)
        key = ''
      }
    })
    await once(session, 'close')
    return { text, id: existsSync(seen) ? readFileSync(seen, 'utf8').trim() : undefined }
  }
  /** The ids that `gsd sessions` in `folder` gives, each chosen by its number. */
  async function listed(folder: string, ...flags: string[]): Promise<string[]> {
    const { text } = await terminal(folder, [...flags, 'sessions'], 'q')
    const count = Number(/Sessions \((\d+)\)/.exec(text)?.[1] ?? 0)
    assert.ok(count || text.includes('No sessions found'), text)
    const ids = []
    for (let number = 1; number <= count; number++) ids.push((await terminal(folder, [...flags, 'sessions'], String(number))).id!)
    return ids.sort()
  }

  // Node writes the folder as the tests have it. On Windows `pwd` of Git Bash gives /c/... or /tmp/...
  const where = join(base, 'where.cjs')
  write(where, `const { appendFileSync, realpathSync } = require('node:fs')
appendFileSync(${JSON.stringify(join(base, 'folders'))}, realpathSync.native(process.cwd()) + '\\n')
`)
  /** The model requests of the subagents. */
  const requests: string[] = []
  const child = (results: string[]) => results.length ? undefined
    : { name: 'bash', arguments: { command: `node '${where}'` } }
  /** One session of the parent. It makes the given tool call. The result is the text of the tool. With `killAfter`, all its processes are killed so many milliseconds after the call. */
  async function parent(call: ToolCall, { mode = 'print', args = [], killAfter }: { mode?: Mode; args?: string[]; killAfter?: number } = {}): Promise<string> {
    let result = ''
    let kill = () => {}
    plan.answer = (task, results, request) => {
      if (task.includes('where am I')) {
        requests.push(request)
        return child(results)
      }
      if (!results.length) {
        if (killAfter !== undefined) setTimeout(() => kill(), killAfter)
        return call
      }
      result = results.join('\n')
    }
    if (mode === 'terminal') {
      const { text } = await terminal(root, args, '', { START: '1' })
      assert.ok(result, text)
      return result
    }
    const session = spawn(process.execPath, [loader, ...args, ...(mode === 'rpc' ? ['--mode', 'rpc'] : ['-p', 'start'])], { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'], timeout: 90_000, killSignal: 'SIGKILL', detached: killAfter !== undefined })
    kill = () => { if (session.exitCode === null) process.kill(-session.pid!, 'SIGKILL') }
    let stderr = ''
    session.stderr.on('data', (chunk) => { stderr += chunk })
    if (mode === 'rpc') {
      createInterface({ input: session.stdout }).on('line', (line) => {
        if (JSON.parse(line).type === 'agent_end') session.stdin.write('{"type":"shutdown"}\n')
      })
      session.stdin.write('{"type":"prompt","message":"start"}\n')
    } else {
      session.stdin.end()
      session.stdout.resume()
    }
    const [code] = await once(session, 'close')
    if (killAfter === undefined) assert.equal(code, 0, stderr)
    return result
  }
  const records = join(agent, 'subagent-runs')
  const linesOf = (name: string) => existsSync(join(base, name)) ? readFileSync(join(base, name), 'utf8').trim().split('\n') : []
  return {
    base, home, agent, env, root, records, requests, write, project, git, parent, sessions, terminal, listed, seen,
    /** The working folders of the tools of the subagents, and of the subagents that loaded the files of their project. */
    folders: () => linesOf('folders'), loaded: () => linesOf('loaded'),
    record: () => {
      const text = readFileSync(join(records, readdirSync(records)[0]), 'utf8')
      return { text, ...JSON.parse(text) } as { text: string; runId: string; children: Array<{ sessionFile: string }> }
    },
    /** All session files, also temporary ones. */
    files: () => ['sessions', 'agent/sessions'].flatMap((name) => {
      const folder = join(home, '.gsd', name)
      return existsSync(folder) ? readdirSync(folder, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name)) : []
    }).sort(),
  }
}

/** A subagent session that names the folder of the parent, and its run record, as GSD wrote them before. The subagent worked in `cwd`. */
function olderChild({ root, records, sessions, write }: Awaited<ReturnType<typeof setup>>, cwd: string): string {
  const file = join(sessions(root), 'old.jsonl')
  const time = '2026-01-01T00:00:00.000Z'
  write(file, [
    { type: 'session', version: 3, id: 'old', timestamp: time, cwd: root },
    { type: 'message', id: '00000001', parentId: null, timestamp: time, message: { role: 'user', content: 'first text', timestamp: 1 } },
  ].map((entry) => `${JSON.stringify(entry)}\n`).join(''))
  mkdirSync(cwd, { recursive: true })
  write(join(records, 'run.json'), { schemaVersion: 1, runId: 'run', mode: 'single', contextMode: 'fork', status: 'succeeded', cwd: root, startedAt: time, updatedAt: time,
    children: [{ index: 0, agent: 'example', task: 'x', status: 'succeeded', cwd, sessionFile: file }] })
  return file
}

const lines = (file: string) => readFileSync(file, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
const fork = (cwd: string) => ({ name: 'subagent', arguments: { agent: 'example', task: 'where am I', context: 'fork', cwd } })
const resume = (runId: string) => ({ name: 'subagent', arguments: { action: 'resume', runId, followUp: 'where am I now' } })

/** A folder below `start` whose path has `length` bytes. */
function deepFolder(start: string, length: number): string {
  let folder = start
  while (Buffer.byteLength(folder) < length - 101) folder = join(folder, 'd'.repeat(99))
  return join(folder, 'e'.repeat(length - Buffer.byteLength(folder) - 1))
}

describe('a subagent with the history of its parent', { concurrency: 2 }, () => {
  // This is as before GSD asked about projects. A terminal session makes the .gsd of a
  // repository before its first subagent starts, so a plain subfolder belongs to it.
  for (const layout of ['same folder', 'subfolder', 'subfolder, no .gsd yet', 'worktree'] as const) {
    test(`has a session as that of the parent in its project (${layout})`, { skip }, async (t) => {
      const { root, git, parent, folders, loaded, record, sessions, terminal, listed, seen, files } = await setup(t)
      const part = join(root, 'part')
      const folder = { 'same folder': root, subfolder: part, 'subfolder, no .gsd yet': part, worktree: join(root, '.gsd-worktrees', 'one') }[layout]
      if (layout === 'subfolder, no .gsd yet') rmSync(join(root, '.gsd'), { recursive: true })
      if (layout === 'worktree') git('worktree', 'add', '-q', '-b', 'one', folder)
      mkdirSync(folder, { recursive: true })

      await parent(fork(folder), { mode: 'terminal' })
      const first = readFileSync(seen, 'utf8').trim()
      const { runId, text, children: [{ sessionFile }] } = record()
      const [header, ...history] = lines(sessionFile)
      assert.deepEqual([header.cwd, dirname(sessionFile)], [root, sessions(root)])
      assert.equal(lines(header.parentSession)[0].id, first)
      assert.equal(history.find(({ message }) => message?.role === 'user').message.content[0].text, 'start')
      assert.deepEqual([folders(), loaded()], [[root], folder === part ? [] : [folder]])
      assert.equal((await terminal(root, ['--continue'])).id, first)
      assert.deepEqual(await listed(root), [first, header.id].sort())
      if (folder !== root) assert.deepEqual(await listed(folder), [])

      const before = files()
      await parent(resume(runId))
      assert.deepEqual(folders(), [root, root])
      assert.deepEqual(lines(sessionFile).slice(0, history.length + 1), [header, ...history])
      assert.equal(record().text, text)
      // The parent of the resume has a file too.
      assert.equal(files().length, before.length + 1)
    })
  }

  // `overlay`: a copy of the repository without a Git worktree record. `inner`: a
  // plain folder with a repository of its own.
  for (const layout of ['overlay', 'inner', 'other'] as const) {
    for (const saved of [true, false]) {
      test(`has a session of its own folder in another project (${layout}, ${saved ? 'a yes' : 'no answer'})`, { skip }, async (t) => {
        const { base, home, agent, root, write, project, git, parent, folders, loaded, record, sessions, terminal, listed, seen } = await setup(t)
        const folder = {
          inner: join(root, 'inner'), other: join(base, 'other'),
          overlay: join(home, '.gsd', 'wt', Buffer.from(root).toString('base64url'), 'task', 'merged'),
        }[layout]
        if (layout === 'inner') git('init', '-q', folder)
        if (layout === 'overlay') cpSync(root, folder, { recursive: true })
        if (layout === 'other') project(folder)
        mkdirSync(folder, { recursive: true })
        if (saved) write(join(agent, 'trust.json'), { [root]: true, [folder]: true })
        const flags = saved ? [] : ['--no-approve']
        const files = saved && layout !== 'inner'

        await parent(fork(folder), { mode: 'terminal' })
        const first = readFileSync(seen, 'utf8').trim()
        const { runId, text, children: [{ sessionFile }] } = record()
        const [header, ...history] = lines(sessionFile)
        assert.deepEqual([header.cwd, dirname(sessionFile)], [folder, sessions(folder)])
        assert.equal(lines(header.parentSession)[0].id, first)
        assert.deepEqual([folders(), loaded()], [[folder], files ? [folder] : []])
        assert.deepEqual(await listed(folder, ...flags), [header.id])
        assert.equal((await terminal(folder, [...flags, '--continue'])).id, header.id)
        assert.deepEqual(await listed(root), [first])

        await parent(resume(runId))
        assert.deepEqual([folders(), loaded()], [[folder, folder], files ? [folder, folder] : []])
        assert.deepEqual(lines(sessionFile).slice(0, history.length + 1), [header, ...history])
        assert.equal(record().text, text)
      })
    }
  }

  // A user who chose a directory for the sessions finds the one of the subagent there too.
  for (const mode of ['terminal', 'print', 'rpc'] as const) {
    for (const [place, saved] of [['other', true], ['other', false], ['app/part', true]] as const) {
      test(`has its session in the chosen directory of its parent (${mode}, ${place}, ${saved ? 'a yes' : 'no answer'})`, { skip: skip && mode === 'terminal' }, async (t) => {
        const { base, agent, root, write, project, parent, folders, loaded, record, files } = await setup(t)
        const [folder, archive] = [join(base, place), join(base, 'archive')]
        const same = place !== 'other'
        if (same) mkdirSync(folder)
        else project(folder)
        if (saved) write(join(agent, 'trust.json'), { [root]: true, [folder]: true })
        const works = same ? root : folder

        const text = await parent(fork(folder), { mode, args: ['--session-dir', archive] })
        const { runId, children: [{ sessionFile }] } = record()
        const [header, ...history] = lines(sessionFile)
        assert.deepEqual([header.cwd, dirname(sessionFile), dirname(header.parentSession)], [works, archive, archive], text)
        assert.equal(history.find(({ message }) => message?.role === 'user').message.content[0].text, 'start')
        assert.deepEqual([readdirSync(archive).length, files()], [2, []])
        const first = lines(header.parentSession)[0].id
        const list = async (cwd: string) => (await SessionManager.list(cwd, archive)).map(({ id }) => id).sort()
        assert.deepEqual([await list(root), await list(folder)], same ? [[first, header.id].sort(), []] : [[first], [header.id]])

        await parent(resume(runId), { mode, args: ['--session-dir', archive] })
        assert.deepEqual([folders(), loaded()], [[works, works], saved && !same ? [folder, folder] : []])
        assert.deepEqual(lines(sessionFile).slice(0, history.length + 1), [header, ...history])
        // The parent of the resume has a file too.
        assert.deepEqual([readdirSync(archive).length, files()], [3, []])
      })
    }
  }

  // The yes of the parent is for its own project only.
  for (const context of ['fork', 'fresh']) {
    for (const [title, flags, saved] of [['no answer', [], false], ['no answer and --approve for the parent', ['--approve'], false], ['a yes', [], true]] as const) {
      test(`knows the agents and skills of another project only after a yes for it (${context}, ${title})`, async (t) => {
        const { base, agent, root, write, parent, folders, requests } = await setup(t)
        const folder = join(base, 'other')
        for (const place of ['.gsd/skills', '.agents/skills', '.claude/skills']) {
          const name = `their-skill-${place.split('/')[0].slice(1)}`
          write(join(folder, place, name, 'SKILL.md'), `---\nname: ${name}\ndescription: Example\n---\n`)
        }
        const named = join(folder, 'tools', 'their-named-skill', 'SKILL.md')
        write(named, '---\nname: their-named-skill\ndescription: Example\n---\n')
        write(join(folder, '.gsd', 'PREFERENCES.md'), `---\nalways_use_skills:\n  - ${named}\n---\n`)
        write(join(folder, '.gsd', 'agents', 'their-agent.md'), '---\nname: their-agent\ndescription: Example\n---\n')
        write(join(folder, '.gsd', 'agents', 'example.md'), '---\nname: example\ndescription: Example\n---\ntheir-text\n')
        if (saved) write(join(agent, 'trust.json'), { [root]: true, [folder]: true })
        // The model requests here list no skills, so the subagent also tells which ones it has.
        const loaded = join(base, 'skills')
        write(join(agent, 'extensions', 'skills.js'), `import { appendFileSync } from "node:fs"
export default function (pi) {
  if (process.env.GSD_SUBAGENT_CHILD) pi.on("session_start", () => appendFileSync(${JSON.stringify(loaded)}, pi.getCommands().map(({ name }) => name).join()))
}
`)

        const call = { name: 'subagent', arguments: { agent: 'example', task: 'where am I', context, cwd: folder } }
        await parent(call, { args: [...flags] })
        assert.deepEqual(folders(), [folder])
        const found = [...new Set([readFileSync(loaded, 'utf8'), ...requests].join().match(/their-(?:named-)?(?:skill|agent|text)(?:-\w+)?/g))].sort()
        assert.deepEqual(found, saved ? ['their-named-skill', 'their-skill-agents', 'their-skill-claude', 'their-skill-gsd'] : [])
        // The parent chooses the agent, and only from its own project.
        const text = await parent({ ...call, arguments: { ...call.arguments, agent: 'their-agent' } }, { args: [...flags] })
        assert.match(text, /Unknown agent: \\?"their-agent/)
        assert.equal(folders().length, 1)
      })
    }
  }

  test('has a session of its own folder in another project when an RPC session did not choose a directory', async (t) => {
    const { base, parent, record, sessions, folders } = await setup(t)
    const folder = join(base, 'other')
    mkdirSync(folder)
    await parent(fork(folder), { mode: 'rpc' })
    const [{ sessionFile }] = record().children
    assert.deepEqual([lines(sessionFile)[0].cwd, dirname(sessionFile), folders()], [folder, sessions(folder), [folder]])
  })

  // The name of a session directory is the path of the folder and 3 bytes. A file
  // system takes 255.
  for (const [title, place, length] of [
    ['its project, 300 bytes', 'app', 300], ['another project, 252 bytes', 'other', 252], ['another project, 253 bytes', 'other', 253],
    ['another project, 300 bytes', 'other', 300], ['another project, no directory possible', 'other', 0],
  ] as const) {
    test(`starts and is resumed in a deep folder (${title})`, { skip: process.platform === 'win32' }, async (t) => {
      const { base, root, write, parent, folders, record, sessions } = await setup(t)
      const folder = length ? deepFolder(join(base, place), length) : join(base, place)
      mkdirSync(folder, { recursive: true })
      if (!length) write(sessions(folder), 'a file is in the way')
      const text = await parent(fork(folder))
      const { runId, children: [{ sessionFile }] } = record()
      const [header] = lines(sessionFile)
      const works = place === 'app' ? root : folder
      assert.equal(header.cwd, works, text)
      assert.equal(dirname(sessionFile), length === 252 ? sessions(folder) : dirname(header.parentSession))
      await parent(resume(runId))
      assert.deepEqual(folders(), [works, works])
      assert.deepEqual(lines(sessionFile)[0], header)
    })
  }

  test('is not resumed in another project when its file names the folder of the parent, as in older files', async (t) => {
    const fixture = await setup(t)
    const { base, parent, folders, record, files } = fixture
    const file = olderChild(fixture, join(base, 'other'))
    const before = [readFileSync(file, 'utf8'), record().text]
    assert.match(await parent(resume('run')), /This session belongs to another project\. To use it, start gsd in its folder/)
    assert.deepEqual([readFileSync(file, 'utf8'), record().text], before)
    assert.equal(files().length, 2, 'this file and the one of the parent')
    assert.deepEqual(folders(), [])
  })

  test('has one file at one place when a resume is killed at any moment', { skip: process.platform === 'win32' }, async (t) => {
    const fixture = await setup(t)
    const { root, parent, folders, record, files } = fixture
    const file = olderChild(fixture, join(root, 'part'))
    const [start, { text }] = [readFileSync(file, 'utf8'), record()]
    // Milliseconds after the parent got the call to resume.
    for (const wait of [0, 5, 20, 60, 150, 400, 800]) {
      await parent(resume('run'), { killAfter: wait })
      assert.deepEqual(files().filter((name) => !name.includes('agent')), [file], `${wait} ms`)
      assert.ok(readFileSync(file, 'utf8').startsWith(start))
      assert.equal(record().text, text)
    }
    const count = folders().length
    await parent(resume('run'))
    assert.deepEqual(folders().slice(count), [root])
  })
})

// Only the launch plan is of this process: a parent of the built program makes a .gsd
// in the repository, and here it has none. Not in the group above: this test changes
// the environment.
for (const saved of [true, false]) {
  test(`a subagent with the history of its parent starts in a plain folder of a repository without a .gsd (${saved ? 'a yes' : 'no answer'})`, async (t) => {
    const { base, home, agent, env, root, write, sessions } = await setup(t)
    const folder = join(root, 'part')
    rmSync(join(root, '.gsd'), { recursive: true })
    mkdirSync(folder)
    if (saved) write(join(agent, 'trust.json'), { [folder]: true })
    const manager = SessionManager.create(root, sessions(root))
    manager.appendMessage({ role: 'user', content: 'text of the parent', timestamp: 1 })
    manager.appendMessage({
      role: 'assistant', content: [{ type: 'text', text: 'answer' }], api: 'openai-completions', provider: 'local', model: 'example',
      usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      stopReason: 'stop', timestamp: 2,
    })
    const before = process.env.GSD_HOME
    t.after(() => {
      if (before === undefined) delete process.env.GSD_HOME
      else process.env.GSD_HOME = before
    })
    process.env.GSD_HOME = join(home, '.gsd')
    const { args, cwd, session } = createSubagentLaunchPlan({
      agent: { name: 'example', description: 'Example', systemPrompt: '', source: 'user', filePath: 'example.md' },
      task: 'hello', tmpPromptPath: null, contextMode: 'fork', parentSessionManager: manager, cwd: folder, defaultCwd: root,
    })
    assert.ok(session.mode === 'fork')
    assert.equal(dirname(session.sessionFile), sessions(folder))
    write(join(base, 'child.js'), `import { writeFileSync } from "node:fs"
export default function (pi) {
  pi.on("session_start", (_event, ctx) => writeFileSync(${JSON.stringify(join(base, 'child.json'))}, JSON.stringify({
    process: process.cwd(), context: ctx.cwd, trusted: ctx.isProjectTrusted(), first: ctx.sessionManager.getBranch()[0].message.content,
  })))
}
`)
    const child = spawn(process.execPath, [loader, '--extension', join(base, 'child.js'), ...args], { cwd, env, stdio: 'ignore', timeout: 90_000, killSignal: 'SIGKILL' })
    assert.equal((await once(child, 'close'))[0], 0)
    assert.deepEqual(JSON.parse(readFileSync(join(base, 'child.json'), 'utf8')), { process: folder, context: folder, trusted: saved, first: 'text of the parent' })
  })
}
