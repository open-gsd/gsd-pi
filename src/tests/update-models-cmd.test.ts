/**
 * Tests for `gsd update --models` — retired runtime model-catalog download.
 *
 * Covers: no network request is made, the message explains how to get the
 * latest model list or add custom models without claiming an update happened,
 * exit code is 0 so scripts do not break, an existing models-catalog.json is
 * left untouched, trailing values are rejected, and usage/help text no longer
 * advertise --models.
 */
import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { printSubcommandHelp } from '../help-text.ts'
import { runUpdate } from '../update-cmd.ts'

interface Harness {
  agentDir: string
  catalogPath: string
  stdout: string[]
  stderr: string[]
  exitCode: number | null
  fetchUrls: string[]
}

function installHarness(t: TestContext): Harness {
  const tmp = mkdtempSync(join(tmpdir(), 'gsd-update-models-'))
  const agentDir = join(tmp, 'agent')
  const state: Harness = {
    agentDir,
    catalogPath: join(agentDir, 'models-catalog.json'),
    stdout: [],
    stderr: [],
    exitCode: null,
    fetchUrls: [],
  }

  const originalFetch = globalThis.fetch
  const originalStdoutWrite = process.stdout.write
  const originalStderrWrite = process.stderr.write
  const originalExit = process.exit

  globalThis.fetch = async (input: unknown) => {
    state.fetchUrls.push(String(input))
    return new Response('Not Found', { status: 404, statusText: 'Not Found' })
  }
  ;(process.stdout as any).write = (chunk: unknown) => {
    state.stdout.push(String(chunk))
    return true
  }
  ;(process.stderr as any).write = (chunk: unknown) => {
    state.stderr.push(String(chunk))
    return true
  }
  ;(process as any).exit = (code?: number) => {
    state.exitCode = code ?? 0
    throw new Error(`process.exit(${state.exitCode})`)
  }

  t.after(() => {
    globalThis.fetch = originalFetch
    ;(process.stdout as any).write = originalStdoutWrite
    ;(process.stderr as any).write = originalStderrWrite
    ;(process as any).exit = originalExit
    rmSync(tmp, { recursive: true, force: true })
  })

  return state
}

test('update --models makes no network request and explains how to get or add models', async (t) => {
  const h = installHarness(t)

  await runUpdate({ target: '--models', agentDir: h.agentDir })

  assert.deepEqual(h.fetchUrls, [], 'must not make any network request')
  assert.equal(h.exitCode, null, 'must succeed without exiting non-zero')
  assert.equal(h.stderr.join(''), '', 'must not write an error to stderr')
  assert.equal(existsSync(h.catalogPath), false, 'must not create models-catalog.json')

  const output = h.stdout.join('')
  assert.match(output, /gsd release/i)
  assert.match(output, /gsd update/)
  assert.match(output, /models\.json|custom models/i)
  assert.doesNotMatch(output, /\bupdated\b/i, 'must not claim the catalog was updated')
})

test('update --models leaves an existing models-catalog.json untouched', async (t) => {
  const h = installHarness(t)
  mkdirSync(h.agentDir, { recursive: true })
  const existing = '{keep-this-file-untouched-and-unread'
  writeFileSync(h.catalogPath, existing)

  await runUpdate({ target: '--models', agentDir: h.agentDir })

  assert.deepEqual(h.fetchUrls, [])
  assert.equal(h.exitCode, null)
  assert.equal(readFileSync(h.catalogPath, 'utf-8'), existing)
})

test('update --models rejects a trailing value without hitting the network', async (t) => {
  const h = installHarness(t)

  await assert.rejects(
    runUpdate({ target: '--models', extraArgs: ['claude-*'], agentDir: h.agentDir }),
    /process\.exit\(1\)/,
  )

  assert.equal(h.exitCode, 1)
  assert.deepEqual(h.fetchUrls, [], 'must not fetch when a value follows --models')
  assert.match(h.stderr.join(''), /does not take a value/)
})

test('update with unknown target usage does not advertise --models', async (t) => {
  const h = installHarness(t)

  await assert.rejects(
    runUpdate({ target: 'bogus', agentDir: h.agentDir }),
    /process\.exit\(1\)/,
  )

  assert.equal(h.exitCode, 1)
  assert.match(h.stderr.join(''), /Usage: gsd update \[browser\]\n/)
  assert.doesNotMatch(h.stderr.join(''), /--models/)
})

test('update and upgrade subcommand help do not advertise --models', (t) => {
  const h = installHarness(t)

  printSubcommandHelp('update', '1.23.0')
  printSubcommandHelp('upgrade', '1.23.0')

  const output = h.stdout.join('')
  assert.doesNotMatch(output, /--models/)
  assert.doesNotMatch(output, /models-catalog\.json/)
})
