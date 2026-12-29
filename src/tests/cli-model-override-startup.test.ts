import test from 'node:test'
import assert from 'node:assert/strict'

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AuthStorage } from '@gsd/pi-coding-agent/core/auth-storage.js'
import { ModelRegistry } from '@gsd/pi-coding-agent/core/model-registry.js'
import { applyModelOverride, findModelOverride } from '../cli-model-override.js'

function createModelRegistry(available: Array<{ provider: string; id: string }>) {
  return {
    getAvailable: () => available,
    getModelRuntime: () => ({ getProviders: () => available.map(m => ({ id: m.provider })) }),
  } as any
}

test('applyModelOverride calls setModel without awaiting when model matches by id', () => {
  const calls: Array<{ provider: string; id: string }> = []
  const session = {
    setModel: (model: { provider: string; id: string }) => {
      calls.push(model)
    },
  }
  const modelRegistry = createModelRegistry([
    { provider: 'test', id: 'model-1' },
    { provider: 'other', id: 'model-2' },
  ])

  const result = applyModelOverride(session, modelRegistry, 'model-1')

  assert.equal(result, undefined, 'applyModelOverride must return void')
  assert.deepEqual(calls, [{ provider: 'test', id: 'model-1' }])
})

test('applyModelOverride calls setModel without awaiting when model matches by provider/id', () => {
  const calls: Array<{ provider: string; id: string }> = []
  const session = {
    setModel: (model: { provider: string; id: string }) => {
      calls.push(model)
    },
  }
  const modelRegistry = createModelRegistry([
    { provider: 'test', id: 'model-1' },
    { provider: 'other', id: 'model-2' },
  ])

  applyModelOverride(session, modelRegistry, 'other/model-2')

  assert.deepEqual(calls, [{ provider: 'other', id: 'model-2' }])
})

test('applyModelOverride warns on stderr when model is not found', () => {
  const previousWrite = process.stderr.write
  const stderrLines: string[] = []
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderrLines.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf-8'))
    return true
  }) as typeof process.stderr.write

  try {
    applyModelOverride(
      { setModel: () => {} },
      createModelRegistry([{ provider: 'test', id: 'model-1' }]),
      'missing/model',
    )

    assert.ok(
      stderrLines.some((line) => line.includes('Warning: Model "missing/model" not found')),
      'expected warning about missing model',
    )
  } finally {
    process.stderr.write = previousWrite
  }
})

test('applyModelOverride does nothing when modelFlag is undefined', () => {
  let setModelCalled = false
  const session = {
    setModel: () => {
      setModelCalled = true
    },
  }

  applyModelOverride(session, createModelRegistry([{ provider: 'test', id: 'model-1' }]), undefined)

  assert.equal(setModelCalled, false)
})

test('applyModelOverride does not await a setModel promise', () => {
  let setModelCalled = false
  const session = {
    setModel: () => {
      setModelCalled = true
      return new Promise(() => {
        // Never resolves — if applyModelOverride awaited, this test would hang.
      })
    },
  }
  const modelRegistry = createModelRegistry([{ provider: 'test', id: 'model-1' }])

  const result = applyModelOverride(session, modelRegistry, 'test/model-1')

  assert.equal(setModelCalled, true)
  assert.equal(result, undefined)
})

test('--model prefers the named provider even when a gateway lists the full name first', () => {
  const gateway = { provider: 'openrouter', id: 'openai/x' }
  const direct = { provider: 'openai', id: 'x' }
  assert.equal(findModelOverride([gateway, direct], 'openai/x'), direct)
  assert.equal(findModelOverride([gateway, direct], 'openrouter/openai/x'), gateway)
  const copilot = { provider: 'github-copilot', id: 'x' }
  assert.equal(findModelOverride([{ ...gateway, id: 'copilot/x' }, copilot], 'copilot/x'), copilot)
})

test('--model keeps the default and suggests the explicit gateway route', (t) => {
  let warning = ''
  t.mock.method(process.stderr, 'write', (text: string) => { warning += text; return true })
  const registry = createModelRegistry([{ provider: 'openrouter', id: 'openai/x' }])
  applyModelOverride({ setModel: () => assert.fail('unexpected route') }, registry, 'openai/x')
  assert.match(warning, /Using configured default.*openrouter\/openai\/x/)
})

test('--model supports organization IDs and IDs that repeat their own provider', () => {
  const auto = { provider: 'openrouter', id: 'openrouter/auto' }
  assert.equal(findModelOverride([{ provider: 'other', id: auto.id }, auto], auto.id), auto)
  const org = { provider: 'openrouter', id: 'x-ai/x' }
  assert.equal(findModelOverride([org], org.id), org)
})

test('--model respects unavailable custom providers in the registry', () => {
  const gateway = { provider: 'openrouter', id: 'qwen/x' }
  const registry = createModelRegistry([gateway])
  registry.getModelRuntime = () => ({ getProviders: () => [{ id: 'qwen' }] })
  applyModelOverride({ setModel: () => assert.fail('unexpected route') }, registry, 'qwen/x')
})

test('--model recognizes mixed-case providers in models.json in any case', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'gsd-model-override-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const path = join(home, 'models.json')
  writeFileSync(path, JSON.stringify({
    providers: { Qwen: { baseUrl: 'https://example.invalid', api: 'openai-completions', models: [{ id: 'x' }] } },
  }))
  const registry = await ModelRegistry.create(AuthStorage.inMemory(), path)
  assert.ok(registry.getProvider('Qwen'))
  const names = ['qwen/x', 'Qwen/x', 'QWEN/x']
  const gateway = { provider: 'openrouter', id: '' }
  t.mock.method(registry, 'getAvailable', () => [gateway])
  let warning = ''
  t.mock.method(process.stderr, 'write', (text: string) => { warning += text; return true })
  for (const name of names) {
    gateway.id = name
    applyModelOverride({ setModel: () => assert.fail('unexpected route for ' + name) }, registry, name)
    assert.ok(warning.includes('openrouter/' + name))
  }
})
