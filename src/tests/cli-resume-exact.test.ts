import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionManager, CURRENT_SESSION_VERSION } from '../../packages/pi-coding-agent/src/core/session-manager.ts'
import { openExactResumeSession, parseCliArgs } from '../cli-web-branch.ts'

test('parses exact session path and native id as separate literal arguments', () => {
  const sessionFile = '/tmp/session with spaces [draft] ü.jsonl'
  const sessionId = 'native-session-id'
  const flags = parseCliArgs(['node', 'gsd', '--resume-exact', sessionFile, sessionId])

  assert.deepEqual(flags.resumeExact, { sessionFile, sessionId })
})

test('rejects incomplete exact-resume arguments', () => {
  assert.throws(
    () => parseCliArgs(['node', 'gsd', '--resume-exact', '/tmp/session.jsonl']),
    /requires a session file path and session id/,
  )
})

test('rejects conflicting session selectors instead of silently choosing one', () => {
  assert.throws(
    () => parseCliArgs(['node', 'gsd', '--resume-exact', '/tmp/session.jsonl', 'session-id', '--continue']),
    /cannot be combined/,
  )
})

// Exercise the real session implementation selected by both print and interactive
// exact-resume branches, with the original literal parsed identity and cwd.

const stamp = '2026-01-01T00:00:00.000Z'
const sessionHeader = (id: string, cwd: string, version = CURRENT_SESSION_VERSION) =>
  JSON.stringify({ type: 'session', id, cwd, version, timestamp: stamp })
const customEntry = (id: string, parentId: string | null) =>
  JSON.stringify({ type: 'custom', id, parentId, timestamp: stamp, customType: 'fixture' })

for (const mode of ['interactive', 'print']) {
  for (const scenario of ['wrong-id', 'wrong-cwd', 'missing', 'empty', 'malformed', 'unknown-entry', 'future-version', 'duplicate-id', 'cycle']) {
    test(`exact ${mode} session rejects ${scenario} before changing files or storage`, () => {
      const cwd = mkdtempSync(join(tmpdir(), 'gsd-exact-resume-'))
      try {
        const file = join(cwd, 'selected session ü.jsonl')
        const sessionDir = join(cwd, 'custom-storage')
        const expectedId = 'requested'
        const header = sessionHeader(scenario === 'wrong-id' ? 'other' : expectedId,
          scenario === 'wrong-cwd' ? join(cwd, 'elsewhere') : cwd,
          scenario === 'future-version' ? CURRENT_SESSION_VERSION + 1 : CURRENT_SESSION_VERSION)
        const originals: Record<string, string | undefined> = {
          missing: undefined, empty: '', 'wrong-id': header, 'wrong-cwd': header,
          malformed: `${header}\n{invalid json`,
          'unknown-entry': `${header}\n${JSON.stringify({ type: 'future_entry' })}`,
          'future-version': header,
          'duplicate-id': `${header}\n${customEntry('a', null)}\n${customEntry('a', null)}`,
          cycle: `${header}\n${customEntry('a', 'b')}\n${customEntry('b', 'a')}`,
        }
        const original = originals[scenario]
        if (original !== undefined) writeFileSync(file, original)
        const flags = parseCliArgs(['node', 'gsd', ...(mode === 'print' ? ['--print'] : []),
          '--resume-exact', file, expectedId, '--session-dir', sessionDir])
        assert.throws(() => openExactResumeSession(SessionManager, flags, cwd), /Cannot resume exact GSD session/)
        assert.equal(existsSync(sessionDir), false)
        if (original === undefined) assert.equal(existsSync(file), false)
        else assert.equal(readFileSync(file, 'utf8'), original)
      } finally { rmSync(cwd, { recursive: true, force: true }) }
    })
  }
}

test('exact resume retains chosen file, directory and new Pi entry types', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'gsd-exact-resume-valid-'))
  try {
    const file = join(cwd, 'chosen session ü.jsonl')
    const other = join(cwd, 'different.jsonl')
    const entry = (type: string, id: string, parentId: string | null, fields: object) =>
      JSON.stringify({ type, id, parentId, timestamp: stamp, ...fields })
    const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
    const original = [sessionHeader('chosen', cwd),
      entry('message', 'user', null, { message: { role: 'user', content: 'hello', timestamp: 0 } }),
      entry('message', 'assistant', 'user', { message: { role: 'assistant', content: [{ type: 'text', text: 'reply' }],
        api: 'openai-completions', provider: 'openai', model: 'test', usage, stopReason: 'stop', timestamp: 1 } }),
      entry('usage', 'usage', 'assistant', { kind: 'cache_warm', provider: 'openai', model: 'test', usage }),
      entry('context_edit', 'edit', 'usage', { targetId: 'user', replacement: { content: 'edited' } }),
    ].join('\n') + '\n'
    writeFileSync(file, original)
    writeFileSync(other, sessionHeader('other', cwd) + '\n')
    const manager = SessionManager.openExisting(file, { expectedSessionId: 'chosen', expectedCwd: cwd })
    assert.equal(manager.getSessionId(), 'chosen')
    assert.equal(manager.getSessionFile(), file)
    assert.equal(manager.getSessionDir(), cwd)
    assert.equal(manager.getCwd(), cwd)
    assert.deepEqual(manager.getBranch().map(e => e.id), ['user', 'assistant', 'usage', 'edit'])
    assert.equal(readFileSync(file, 'utf8'), original)
    manager.appendMessage({ role: 'user', content: 'continue exact session', timestamp: 2 })
    assert.ok(readFileSync(file, 'utf8').startsWith(original))
    assert.equal(SessionManager.openExisting(file, { expectedSessionId: 'chosen', expectedCwd: cwd }).getSessionId(), 'chosen')
    assert.equal(readFileSync(other, 'utf8'), sessionHeader('other', cwd) + '\n')
  } finally { rmSync(cwd, { recursive: true, force: true }) }
})

test('valid unterminated JSONL is repaired only after the exact identity has been confirmed', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'gsd-exact-resume-newline-'))
  try {
    const file = join(cwd, 'chosen.jsonl')
    const original = sessionHeader('chosen', cwd)
    writeFileSync(file, original)
    assert.throws(() => SessionManager.openExisting(file, { expectedSessionId: 'other', expectedCwd: cwd }), /identity did not match/)
    assert.equal(readFileSync(file, 'utf8'), original)
    SessionManager.openExisting(file, { expectedSessionId: 'chosen', expectedCwd: cwd })
    assert.equal(readFileSync(file, 'utf8'), original + '\n')
  } finally { rmSync(cwd, { recursive: true, force: true }) }
})
