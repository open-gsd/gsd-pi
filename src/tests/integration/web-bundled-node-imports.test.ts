import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test, { type TestContext } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { runInNewContext } from 'node:vm'
import { buildSync } from 'esbuild'

const standalone = resolve('dist/web/standalone')

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'gsd-web-imports-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  return {
    HOME: home, USERPROFILE: home, TMPDIR: home, TMP: home, TEMP: home,
    PATH: home, SystemRoot: process.env.SystemRoot, NODE_DISABLE_COMPILE_CACHE: '1',
  }
}

test('standalone onboarding loads both provider paths without rejected Node imports', async (t) => {
  const env = fixture(t)
  const host = '127.0.0.1'
  const reservation = createServer().listen(0, host)
  await once(reservation, 'listening')
  const address = reservation.address()
  assert.ok(address && typeof address === 'object')
  const port = address.port
  await new Promise<void>((done) => reservation.close(() => done()))

  // Onboarding imports the workflow graph for completionRecord. Boot would also start an RPC child.
  const child = spawn(process.execPath, [join(standalone, 'server.js')], {
    env: {
      ...env, HOSTNAME: host, PORT: String(port), GSD_WEB_PROJECT_CWD: env.HOME,
      ANTHROPIC_API_KEY: 'fixture-only', NEXT_TELEMETRY_DISABLED: '1',
    },
    cwd: env.HOME, stdio: ['ignore', 'ignore', 'pipe'],
  })
  let stderr = ''
  child.stderr.setEncoding('utf8').on('data', (data) => { stderr += data })
  const closed = once(child, 'close')
  async function stop() {
    if (child.exitCode !== null || child.signalCode !== null) {
      await closed
      return
    }
    child.kill('SIGTERM')
    const timer = setTimeout(() => child.kill('SIGKILL'), 5000)
    await closed
    clearTimeout(timer)
  }
  t.after(stop)

  const url = 'http://' + host + ':' + port + '/api/onboarding'
  const signal = AbortSignal.timeout(60_000)
  let response: Response
  for (;;) {
    try {
      response = await fetch(url, { signal })
      break
    } catch (error) {
      if (signal.aborted || child.exitCode !== null || child.signalCode !== null) {
        throw new Error('Standalone host did not start: ' + stderr, { cause: error })
      }
      await delay(100)
    }
  }
  assert.equal(response.status, 200)
  const { onboarding } = await response.json()
  const discovery = await fetch(url, {
    method: 'POST', signal, headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'discover_providers' }),
  })
  assert.equal(discovery.status, 200)
  const { onboarding: discovered } = await discovery.json()
  await stop()
  for (const state of [onboarding, discovered]) {
    assert.ok(state.completionRecord && typeof state.completionRecord === 'object')
    assert.ok(!Array.isArray(state.completionRecord))
  }
  const providers = onboarding.required.providers
  assert.deepEqual(discovered.required.providers, providers)
  const anthropic = providers.find((p: { id: string }) => p.id === 'anthropic')
  assert.equal(anthropic?.configured, true)
  assert.equal(anthropic.configuredVia, 'environment')
  assert.equal(providers.some((p: { id: string }) => p.id === 'google-vertex'), false)
  assert.doesNotMatch(stderr, /unhandledRejection|Cannot find module ['"]node:/)
})

// Run the actual dist export in a new process for each case. Webpack renumbers
// chunks, factories and exports. Narrow the search before evaluating any module,
// since the SDK and the onboarding route also mention the ADC filename.
const probe = String.raw`
  const assert = require('node:assert/strict')
  const { readdirSync } = require('node:fs')
  const { join } = require('node:path')
  const { setTimeout: delay } = require('node:timers/promises')
  const [server, control, scenario] = process.argv.slice(1)
  const webpack = require(join(server, 'webpack-runtime.js'))
  for (const file of readdirSync(join(server, 'chunks'))) {
    if (file.endsWith('.js')) webpack.C(require(join(server, 'chunks', file)))
  }
  const key = { GOOGLE_CLOUD_API_KEY: 'fixture-only' }
  const matches = []
  for (const [id, factory] of Object.entries(webpack.m)) {
    const body = factory.toString()
    if (!body.includes('application_default_credentials.json') || !body.includes('ANTHROPIC_FEDERATION_RULE_ID')) continue
    for (const value of Object.values(webpack(id))) {
      if (typeof value === 'function' && value('google-vertex', key) === key.GOOGLE_CLOUD_API_KEY) matches.push(value)
    }
  }
  assert.equal(matches.length, 1, 'expected one bundled environment key resolver')
  const lookup = env => matches[0]('google-vertex', env)
  const settings = { GOOGLE_CLOUD_PROJECT: 'demo', GOOGLE_CLOUD_LOCATION: 'local' }
  const present = { ...settings, GOOGLE_APPLICATION_CREDENTIALS: control }
  async function waitForFile(env) {
    const deadline = Date.now() + 5000
    while (!lookup(env) && Date.now() < deadline) await delay(20)
    assert.equal(lookup(env), '<authenticated>')
  }
  async function check() {
    if (scenario === 'explicit') return waitForFile(present)
    if (scenario === 'environment' || scenario === 'default') return waitForFile(settings)
    // A negative result is meaningful only after the asynchronous imports work.
    await waitForFile(present)
    if (scenario === 'precedence') return assert.equal(lookup({ ...present, ...key }), key.GOOGLE_CLOUD_API_KEY)
    const incomplete = { ...present }
    if (scenario === 'missing file') incomplete.GOOGLE_APPLICATION_CREDENTIALS += '.missing'
    if (scenario === 'missing project') delete incomplete.GOOGLE_CLOUD_PROJECT
    if (scenario === 'missing location') delete incomplete.GOOGLE_CLOUD_LOCATION
    assert.equal(lookup(incomplete), undefined)
  }
  check().then(() => console.log('checked'))
`

for (const scenario of ['explicit', 'environment', 'default', 'missing file', 'missing project', 'missing location', 'precedence']) {
  test('bundled Vertex file detection: ' + scenario, (t) => {
    const env = fixture(t)
    const file = join(env.HOME, 'empty.json')
    writeFileSync(file, '')
    if (scenario === 'default') {
      const dir = join(env.HOME, '.config', 'gcloud')
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'application_default_credentials.json'), '')
    }
    const result = spawnSync(process.execPath, ['-e', probe, join(standalone, '.next/server'), file, scenario], {
      env: { ...env, ...(scenario === 'environment' && { GOOGLE_APPLICATION_CREDENTIALS: file }) },
      cwd: env.HOME, encoding: 'utf8', timeout: 15_000,
    })
    assert.ifError(result.error)
    const diagnostic = result.stderr.split('\n').filter(line => line.length < 500).slice(-12).join('\n')
    assert.equal(result.status, 0, diagnostic)
    assert.equal(result.stderr, '')
    assert.equal(result.stdout.trim(), 'checked')
  })
}

for (const entry of ['src/env-api-keys.ts', 'dist/env-api-keys.js']) {
  test('browser without process can load ' + entry, () => {
    const { outputFiles } = buildSync({
      entryPoints: [join('packages/pi-ai', entry)], bundle: true, platform: 'browser',
      format: 'iife', globalName: 'keys', write: false,
    })
    const lookup = runInNewContext(outputFiles[0].text + ';keys.getEnvApiKey', {})
    const env = { GOOGLE_CLOUD_PROJECT: 'demo', GOOGLE_CLOUD_LOCATION: 'local', GOOGLE_APPLICATION_CREDENTIALS: 'empty.json' }
    assert.equal(lookup('google-vertex', env), undefined)
    assert.equal(lookup('google-vertex', { ...env, GOOGLE_CLOUD_API_KEY: 'fixture' }), 'fixture')
  })
}
