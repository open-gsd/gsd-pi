import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, beforeEach, test, type TestContext } from 'node:test'

import { processScope, processStartIdentity } from '../resources/extensions/gsd/process-start-identity.ts'

// The default record paths come from GSD_HOME when the modules load.
const home = mkdtempSync(join(tmpdir(), 'gsd-web-stop-identity-'))
process.env.GSD_HOME = home
const { parseCliArgs, runWebCliBranch } = await import('../cli-web-branch.ts')
const { launchWebMode } = await import('../web-mode.ts')

const project = join(home, 'project')
const registryFile = join(home, 'web-instances.json')
const pidFile = join(home, 'web-server.pid')
const ways = [[project], ['all'], []]

mkdirSync(project)
beforeEach(() => {
  rmSync(registryFile, { force: true })
  rmSync(pidFile, { force: true })
})
// Windows frees the working folder of a stopped host with a short delay.
after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))

const running = (child: ChildProcess) => child.exitCode === null && child.signalCode === null

async function start(t: TestContext): Promise<ChildProcess> {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
  t.after(() => { if (running(child)) child.kill('SIGKILL') })
  await once(child, 'spawn')
  return child
}

function record(pid: number, extra: object = {}, cwd = project) {
  return { pid, port: 1, url: 'http://127.0.0.1:1', cwd, startedAt: new Date().toISOString(), ...extra }
}
const own = (pid: number) => ({ processStartIdentity: processStartIdentity(pid), processScope: processScope() })
const different = () => own(process.pid)
const unreadable = () => ({ processStartIdentity: null, processScope: processScope() })

function save(pid: number, ...entries: Array<ReturnType<typeof record>>): void {
  if (entries.length) writeFileSync(registryFile, JSON.stringify(Object.fromEntries(entries.map(entry => [entry.cwd, entry]))))
  writeFileSync(pidFile, String(pid))
}
const saved = () => existsSync(registryFile) ? JSON.parse(readFileSync(registryFile, 'utf8')) : {}

/** Signals that were really sent. Signal 0 only asks if the process exists. */
function watchSignals(t: TestContext) {
  const kill = t.mock.method(process, 'kill')
  return () => kill.mock.calls.map(call => call.arguments).filter(([, signal]) => signal !== 0)
}

async function webStop(args: string[]) {
  let output = ''
  const result = await runWebCliBranch(parseCliArgs(['node', 'gsd', 'web', 'stop', ...args]), {
    cwd: () => project,
    stderr: { write: (chunk: string) => { output += chunk; return true } },
  })
  assert.ok(result.handled)
  return { exitCode: result.exitCode, output }
}

for (const args of ways) {
  const name = `web stop ${args[0] === project ? '<path>' : args[0] ?? ''}`.trim()

  test(`${name} leaves a different process with the saved number running`, async (t) => {
    const child = await start(t)
    save(child.pid!, record(child.pid!, different()))
    const signals = watchSignals(t)
    const { exitCode, output } = await webStop(args)
    assert.deepEqual(signals(), [])
    assert.ok(running(child))
    assert.equal(exitCode, 0)
    assert.match(output, /already stopped/)
    if (args.length) assert.deepEqual(saved(), {})
    else assert.equal(existsSync(pidFile), false)
  })

  test(`${name} keeps an unverified process and its record`, async (t) => {
    const child = await start(t)
    const entry = record(child.pid!, unreadable())
    save(child.pid!, entry)
    const signals = watchSignals(t)
    const { exitCode, output } = await webStop(args)
    assert.deepEqual(signals(), [])
    assert.ok(running(child))
    assert.equal(exitCode, 1)
    assert.match(output, /Could not verify/)
    assert.ok(output.includes(args.length ? registryFile : pidFile))
    assert.deepEqual(saved(), { [project]: entry })
    assert.equal(readFileSync(pidFile, 'utf8'), String(child.pid))
  })

  for (const older of [false, true]) {
    test(`${name} stops the web server from ${older ? 'an older' : 'a current'} record`, { timeout: 10_000 }, async (t) => {
      const child = await start(t)
      await new Promise(resolve => setTimeout(resolve, 100))
      save(child.pid!, record(child.pid!, older ? {} : own(child.pid!)))
      const exited = once(child, 'exit')
      assert.equal((await webStop(args)).exitCode, 0)
      await exited
      if (args.length) assert.deepEqual(saved(), {})
      else assert.equal(existsSync(pidFile), false)
    })
  }
}

test('a process that started after an older record is not stopped', async (t) => {
  const child = await start(t)
  save(child.pid!, record(child.pid!, { startedAt: '2020-01-01T00:00:00.000Z' }))
  const signals = watchSignals(t)
  for (const args of ways) assert.equal((await webStop(args)).exitCode, 1)
  assert.deepEqual(signals(), [])
  assert.equal(saved()[project].pid, child.pid)
})

test('a saved number without a registry entry is refused while it is in use', async (t) => {
  const child = await start(t)
  save(child.pid!)
  const signals = watchSignals(t)
  for (const args of [['all'], []]) {
    const { exitCode, output } = await webStop(args)
    assert.equal(exitCode, 1)
    assert.ok(output.includes(`delete ${pidFile}`))
  }
  assert.deepEqual(signals(), [])
  assert.ok(existsSync(pidFile))
  const exited = once(child, 'exit')
  child.kill('SIGKILL')
  await exited
  assert.equal((await webStop([])).exitCode, 0)
  assert.equal(existsSync(pidFile), false)
})

test('an incomplete entry of another folder does not affect a valid stop', { timeout: 10_000 }, async (t) => {
  for (const args of ways) {
    for (const incomplete of [null, 'text', {}, { pid: null }]) {
      const child = await start(t)
      writeFileSync(registryFile, JSON.stringify({ other: incomplete, [project]: record(child.pid!, own(child.pid!)) }))
      writeFileSync(pidFile, String(child.pid))
      const exited = once(child, 'exit')
      assert.equal((await webStop(args)).exitCode, 0, JSON.stringify({ args, incomplete }))
      await exited
    }
  }
})

test('web stop ignores an entry with the saved number but without a valid time', { timeout: 10_000 }, async (t) => {
  for (const extra of [{}, { startedAt: 'text' }]) {
    const child = await start(t)
    writeFileSync(registryFile, JSON.stringify({ other: { pid: child.pid, ...extra }, [project]: record(child.pid!, own(child.pid!)) }))
    writeFileSync(pidFile, String(child.pid))
    const exited = once(child, 'exit')
    assert.equal((await webStop([])).exitCode, 0, JSON.stringify(extra))
    await exited
  }
})

test('web stop gives the normal message if no registry entry has the saved number', { timeout: 10_000 }, async (t) => {
  for (const registry of [null, { other: null }, { other: record(process.pid, own(process.pid)) }]) {
    const child = await start(t)
    writeFileSync(registryFile, JSON.stringify(registry))
    writeFileSync(pidFile, String(child.pid))
    const refused = await webStop([])
    assert.equal(refused.exitCode, 1)
    assert.ok(refused.output.includes(`delete ${pidFile}`))
    assert.ok(running(child))
    const exited = once(child, 'exit')
    child.kill('SIGKILL')
    await exited
    const cleared = await webStop([])
    assert.equal(cleared.exitCode, 0)
    assert.match(cleared.output, /already stopped/)
    assert.equal(existsSync(pidFile), false)
  }
})

test('web stop uses the newest registry entry with the saved number', { timeout: 10_000 }, async (t) => {
  const child = await start(t)
  save(child.pid!,
    record(child.pid!, { ...different(), startedAt: '2020-01-01T00:00:00.000Z' }, join(home, 'earlier')),
    record(child.pid!, own(child.pid!)))
  const exited = once(child, 'exit')
  assert.equal((await webStop([])).exitCode, 0)
  await exited
})

test('web stop all stops what it can verify and keeps the rest', { timeout: 10_000 }, async (t) => {
  const [verified, other] = [await start(t), await start(t)]
  const kept = record(other.pid!, unreadable(), join(home, 'kept'))
  save(other.pid!, kept, record(verified.pid!, own(verified.pid!)))
  const exited = once(verified, 'exit')
  const { exitCode, output } = await webStop(['all'])
  await exited
  assert.equal(exitCode, 1)
  assert.match(output, /Stopped 1 instance\./)
  assert.ok(running(other))
  assert.deepEqual(saved(), { [kept.cwd]: kept })
  assert.ok(existsSync(pidFile))
})

/** Launch with a real host process. Only the browser, the resources and the readiness probe are replaced. */
async function launch(t: TestContext, ready = true) {
  const packageRoot = join(home, 'package')
  const hostRoot = join(packageRoot, 'dist', 'web', 'standalone')
  mkdirSync(hostRoot, { recursive: true })
  writeFileSync(join(hostRoot, 'server.js'), 'setInterval(() => {}, 1000)\n')
  let host: ChildProcess | undefined
  let output = ''
  t.after(() => { if (host && running(host)) host.kill('SIGKILL') })
  const status = await launchWebMode({ cwd: project, projectSessionsDir: home, agentDir: home, packageRoot }, {
    initResources: () => {},
    resolvePort: async () => 45_999,
    spawn: (command, args, options) => (host = spawn(command, [...args], options)),
    waitForBootReady: async () => { if (!ready) throw new Error('not ready') },
    openBrowser: () => {},
    hostLogDir: home,
    stderr: { write: (chunk: string) => { output += chunk; return true } },
  })
  return { status, output, host: host! }
}

test('a new launch spares a different process and saves an identity that web stop accepts', { timeout: 10_000 }, async (t) => {
  const child = await start(t)
  save(child.pid!, record(child.pid!, different()))
  const signals = watchSignals(t)
  const { status, host } = await launch(t)
  assert.equal(status.ok, true)
  assert.deepEqual(signals(), [])
  assert.ok(running(child))
  const { pid, processStartIdentity: identity, processScope: scope } = saved()[project]
  assert.deepEqual({ pid, identity, scope }, { pid: host.pid, identity: processStartIdentity(host.pid!), scope: processScope() })
  const exited = once(host, 'exit')
  assert.equal((await webStop([project])).exitCode, 0)
  await exited
})

test('a new launch stops the earlier web server of the same folder', { timeout: 10_000 }, async (t) => {
  const { host: earlier } = await launch(t)
  const exited = once(earlier, 'exit')
  const { status, host } = await launch(t)
  await exited
  assert.equal(status.ok, true)
  assert.equal(saved()[project].pid, host.pid)
})

test('a new launch leaves an unverified process running and replaces its record only on success', { timeout: 10_000 }, async (t) => {
  const child = await start(t)
  const entry = record(child.pid!, unreadable())
  save(child.pid!, entry)
  const signals = watchSignals(t)
  const failed = await launch(t, false)
  assert.equal(failed.status.ok, false)
  assert.ok(failed.output.includes(`Could not verify that process ${child.pid} is the earlier web server (${entry.url})`))
  assert.deepEqual(saved(), { [project]: entry })
  const { status, host } = await launch(t)
  assert.equal(status.ok, true)
  assert.deepEqual(signals(), [])
  assert.ok(running(child))
  assert.equal(saved()[project].pid, host.pid)
})
