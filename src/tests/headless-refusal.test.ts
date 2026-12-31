// What a program or a person learns from `gsd headless` when GSD refuses to run
// the commands of a project. A stand-in session sends the refusal.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'
import { pathToFileURL } from 'node:url'
import { PROJECT_YES_REFUSAL } from '@opengsd/contracts'

const refusal = `${PROJECT_YES_REFUSAL} Folder: /srv/shop. Start gsd in that folder in a terminal, type /trust and answer yes.`

const session = `
const print = (value) => console.log(JSON.stringify(value))
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { id, type } = JSON.parse(line)
  print({ type: 'response', command: type, id, success: true, data: { sessionId: 's' } })
  if (type === 'init') print({ type: 'extensions_ready' })
  if (type === 'prompt') print({ type: 'extension_ui_request', id: 'n1', method: 'notify', notifyType: 'error', message: ${JSON.stringify(refusal)} })
}).on('close', () => process.exit(0))
`

async function run(t: TestContext, args: string[]) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'gsd-refusal-')))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  const home = join(base, 'home')
  const project = join(base, 'project')
  mkdirSync(join(home, '.gsd'), { recursive: true })
  mkdirSync(join(project, '.gsd'), { recursive: true })
  writeFileSync(join(base, 'session.cjs'), session)
  const script = `const { parseHeadlessArgs, runHeadless } = await import(${JSON.stringify(pathToFileURL(resolve('dist/headless.js')).href)})\n` +
    `await runHeadless(parseHeadlessArgs(${JSON.stringify(['node', 'gsd', 'headless', ...args, 'auto'])}))\n`
  const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
    cwd: project,
    env: { ...process.env, HOME: home, USERPROFILE: home, GSD_HOME: join(home, '.gsd'), GSD_BIN_PATH: join(base, 'session.cjs'), GIT_CEILING_DIRECTORIES: base },
    stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000, killSignal: 'SIGKILL',
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => { stdout += chunk })
  child.stderr.on('data', (chunk) => { stderr += chunk })
  const [code] = await once(child, 'close') as [number | null]
  assert.equal(code, 10, stderr)
  const events = stdout.split('\n').filter(Boolean).map((line) => JSON.parse(line) as { type?: string; status?: string; reason?: string; message?: string })
  return { events, told: stderr.split(refusal).length - 1 }
}

test('text tells the reason once', async (t) => {
  const { events, told } = await run(t, [])
  assert.deepEqual(events, [])
  assert.equal(told, 1)
})

test('the batch result has the reason', async (t) => {
  const { events, told } = await run(t, ['--output-format', 'json'])
  assert.equal(events.length, 1)
  assert.equal(events[0].status, 'blocked')
  assert.equal(events[0].reason, refusal)
  assert.equal(told, 0)
})

test('the event stream has the reason once', async (t) => {
  const { events, told } = await run(t, ['--json'])
  assert.deepEqual(events.filter(({ message }) => message === refusal).map(({ type }) => type), ['extension_ui_request'])
  assert.deepEqual(events.filter(({ type }) => type === 'headless_result').map(({ reason }) => reason), [undefined])
  assert.equal(told, 0)
})

test('a filter that drops the event leaves the reason in the diagnostics', async (t) => {
  const { events, told } = await run(t, ['--events', 'agent_end'])
  assert.deepEqual(events.map(({ type }) => type), ['headless_result'])
  assert.equal(told, 1)
})
