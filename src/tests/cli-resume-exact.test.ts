import assert from 'node:assert/strict'
import test from 'node:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SessionManager, CURRENT_SESSION_VERSION } from '../../packages/pi-coding-agent/src/core/session-manager.ts'
import { openExactResumeSession, parseCliArgs } from '../cli-web-branch.ts'
import { getCurrentSystemMessage } from '../../packages/pi-ai/src/utils/transcript.ts'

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
  for (const scenario of ['wrong-id', 'wrong-cwd', 'missing', 'empty', 'malformed', 'unknown-entry', 'future-version', 'duplicate-id', 'cycle', 'dangling-parent', 'dangling-inactive-parent']) {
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
          'dangling-parent': `${header}\n${customEntry('a', null)}\n${customEntry('b', 'missing')}`,
          'dangling-inactive-parent': `${header}\n${customEntry('a', 'missing')}\n${customEntry('b', null)}`,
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

const completeUsage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }
const assistant = { role: 'assistant', content: [{ type: 'text', text: 'reply' }], api: 'openai-completions',
  provider: 'openai', model: 'test', usage: completeUsage, stopReason: 'stop', timestamp: 1 }
const invalidPayloads = [
  ['assistant-string', { type: 'message', message: { ...assistant, content: 'not an array' } }],
  ['user-null-block', { type: 'message', message: { role: 'user', content: [null], timestamp: 1 } }],
  ['assistant-invalid-tool-call', { type: 'message', message: { ...assistant, content: [{ type: 'toolCall', id: 'tool', name: 'fixture', arguments: null }] } }],
  ['empty-usage-entry', { type: 'usage', kind: 'cache_warm', provider: 'test', model: 'test', usage: {} }],
  ['invalid-usage-cost', { type: 'usage', kind: 'cache_warm', provider: 'test', model: 'test', usage: { ...completeUsage, cost: { ...completeUsage.cost, total: 'bad' } } }],
  ['invalid-optional-usage', { type: 'usage', kind: 'cache_warm', provider: 'test', model: 'test', usage: { ...completeUsage, reasoning: null } }],
  ['assistant-invalid-usage', { type: 'message', message: { ...assistant, usage: {} } }],
  ['custom-null-block', { type: 'custom_message', customType: 'fixture', content: [null], display: true }],
  ['context-edit-null-block', { type: 'context_edit', targetId: 'earlier', replacement: { content: [null] } }],
] as const

for (const [name, payload] of invalidPayloads) {
  test(`invalid native payload ${name} is rejected before any source repair`, () => {
    const cwd = mkdtempSync(join(tmpdir(), 'gsd-exact-resume-payload-'))
    try {
      const file = join(cwd, 'chosen.jsonl')
      const sessionDir = join(cwd, 'new-storage')
      // A deliberately unterminated final complete JSONL entry makes accidental repair observable.
      const original = sessionHeader('chosen', cwd) + '\n' + JSON.stringify({
        id: 'entry', parentId: null, timestamp: stamp, ...payload,
      })
      writeFileSync(file, original)
      assert.throws(() => SessionManager.openExisting(file, { expectedSessionId: 'chosen', expectedCwd: cwd, sessionDir }),
        /Cannot resume exact GSD session/)
      assert.equal(readFileSync(file, 'utf8'), original)
      assert.equal(existsSync(sessionDir), false)
    } finally { rmSync(cwd, { recursive: true, force: true }) }
  })
}

const validTool = { name: 'fixture', description: 'fixture tool', parameters: { type: 'object', properties: {} } }
const invalidSystemDeltas = [
  ['added-not-array', { toolsAdded: {} }],
  ['added-null-item', { toolsAdded: [null] }],
  ['added-no-name', { toolsAdded: [{ ...validTool, name: null }] }],
  ['added-no-description', { toolsAdded: [{ ...validTool, description: undefined }] }],
  ['added-invalid-parameters', { toolsAdded: [{ ...validTool, parameters: [] }] }],
  ['added-null-constrained-sampling', { toolsAdded: [{ ...validTool, constrainedSampling: null }] }],
  ['added-true-constrained-sampling', { toolsAdded: [{ ...validTool, constrainedSampling: true }] }],
  ['added-unknown-constrained-sampling', { toolsAdded: [{ ...validTool, constrainedSampling: { type: 'unknown' } }] }],
  ['added-invalid-json-schema-strict', { toolsAdded: [{ ...validTool, constrainedSampling: { type: 'json_schema', strict: 'invalid' } }] }],
  ['added-null-json-schema-strict', { toolsAdded: [{ ...validTool, constrainedSampling: { type: 'json_schema', strict: null } }] }],
  ['added-grammar-missing-variants', { toolsAdded: [{ ...validTool, constrainedSampling: { type: 'grammar' } }] }],
  ['added-grammar-null-variants', { toolsAdded: [{ ...validTool, constrainedSampling: { type: 'grammar', variants: null } }] }],
  ['added-grammar-array-variants', { toolsAdded: [{ ...validTool, constrainedSampling: { type: 'grammar', variants: [] } }] }],
  ['added-grammar-invalid-lark', { toolsAdded: [{ ...validTool, constrainedSampling: { type: 'grammar', variants: { openai_lark: 7 } } }] }],
  ['added-grammar-invalid-regex', { toolsAdded: [{ ...validTool, constrainedSampling: { type: 'grammar', variants: { openai_regex: null } } }] }],
  ['removed-not-array', { toolsRemoved: {} }],
  ['removed-null-item', { toolsRemoved: [null] }],
  ['removed-invalid-name', { toolsRemoved: [{ name: 7 }] }],
  ['sections-not-record', { sections: [] }],
  ['sections-invalid-value', { sections: { fixture: {} } }],
] as const

for (const [name, delta] of invalidSystemDeltas) {
  for (const kind of ['message', 'compaction']) {
    test(`exact ${kind} rejects invalid system delta ${name} without repairing source`, () => {
      const cwd = mkdtempSync(join(tmpdir(), 'gsd-exact-resume-system-delta-'))
      try {
        const file = join(cwd, 'chosen.jsonl')
        const sessionDir = join(cwd, 'new-storage')
        const systemMessage = { role: 'system', content: 'system', timestamp: 0, ...delta }
        const payload = kind === 'message' ? { type: 'message', message: systemMessage }
          : { type: 'compaction', summary: 'summary', tokensBefore: 10, firstKeptEntryId: 'entry', systemMessage }
        const original = sessionHeader('chosen', cwd) + '\n' + JSON.stringify({
          id: 'entry', parentId: null, timestamp: stamp, ...payload,
        })
        writeFileSync(file, original)
        assert.throws(() => SessionManager.openExisting(file, { expectedSessionId: 'chosen', expectedCwd: cwd, sessionDir }),
          /Cannot resume exact GSD session/)
        assert.equal(readFileSync(file, 'utf8'), original)
        assert.equal(existsSync(sessionDir), false)
      } finally { rmSync(cwd, { recursive: true, force: true }) }
    })
  }
}

for (const kind of ['message', 'compaction']) {
  test(`exact ${kind} retains optional and native constrained-sampling tool variants`, () => {
    const cwd = mkdtempSync(join(tmpdir(), 'gsd-exact-resume-sampling-'))
    try {
      const file = join(cwd, 'chosen.jsonl')
      const configs = [undefined, false, { type: 'json_schema' }, // Legacy omitted strict metadata.
        { type: 'json_schema', strict: 'prefer' }, { type: 'json_schema', strict: 'require' },
        { type: 'grammar', variants: {} }, // GrammarVariants is a Partial record.
        { type: 'grammar', variants: { openai_lark: 'start: /x+/' } },
        { type: 'grammar', variants: { openai_regex: 'x+' } },
        { type: 'grammar', variants: { openai_lark: 'start: /x+/', openai_regex: 'x+' } },
      ]
      const tools = configs.map((config, index) => ({ ...validTool, name: `tool-${index}`,
        ...(config === undefined ? {} : { constrainedSampling: config }) }))
      const systemMessage = { role: 'system', content: 'system', timestamp: 0, toolsAdded: tools }
      const payload = kind === 'message' ? { type: 'message', message: systemMessage }
        : { type: 'compaction', summary: 'summary', tokensBefore: 10, firstKeptEntryId: 'entry', systemMessage }
      const original = sessionHeader('chosen', cwd) + '\n' + JSON.stringify({
        id: 'entry', parentId: null, timestamp: stamp, ...payload,
      }) + '\n'
      writeFileSync(file, original)
      const manager = SessionManager.openExisting(file, { expectedSessionId: 'chosen', expectedCwd: cwd })
      assert.deepEqual(getCurrentSystemMessage(manager.buildSessionContext().messages)?.toolsAdded, tools)
      assert.equal(readFileSync(file, 'utf8'), original)
    } finally { rmSync(cwd, { recursive: true, force: true }) }
  })
}

test('current native content blocks, all eight message roles and optional usage counters remain readable', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'gsd-exact-resume-native-'))
  try {
    const file = join(cwd, 'native.jsonl')
    const image = { type: 'image', data: 'AA==', mimeType: 'image/png' }
    const usage = { ...completeUsage, cacheWrite1h: 0, reasoning: 0, liveContextTokens: 1, imageOutput: 0,
      cost: { ...completeUsage.cost, totalFromProvider: false } }
    const messages = [
      { role: 'system', content: [{ type: 'text', text: 'policy' }], timestamp: 0,
        toolsAdded: [validTool], toolsRemoved: [{ name: 'old' }], sections: { policy: 'rules', obsolete: null } },
      { role: 'user', content: [{ type: 'text', text: 'hello' }, image], timestamp: 1 },
      { ...assistant, usage, content: [{ type: 'text', text: 'reply' }, { type: 'thinking', thinking: 'thought' },
        { type: 'toolCall', id: 'tool', name: 'fixture', arguments: {} },
        { type: 'serverToolUse', id: 'server', name: 'search', input: {} },
        { type: 'webSearchResult', toolUseId: 'server', content: [] }] },
      { role: 'toolResult', toolCallId: 'tool', toolName: 'fixture', content: [image], isError: false, timestamp: 2, usage },
      { role: 'bashExecution', command: 'echo test', output: 'test', exitCode: 0, cancelled: false, truncated: false, timestamp: 3 },
      { role: 'custom', customType: 'fixture', content: 'custom', display: true, timestamp: 4 },
      { role: 'branchSummary', summary: 'prior branch', fromId: null, timestamp: 5 },
      { role: 'compactionSummary', summary: 'older', tokensBefore: 100, timestamp: 6 },
    ]
    const entries = messages.map((message, index) => ({ type: 'message', id: `entry-${index}`, parentId: index ? `entry-${index - 1}` : null,
      timestamp: stamp, message }))
    const original = [sessionHeader('native', cwd), ...entries.map(entry => JSON.stringify(entry)),
      JSON.stringify({ type: 'usage', id: 'usage', parentId: 'entry-7', timestamp: stamp, kind: 'cache_warm', provider: 'test', model: 'test', usage }),
    ].join('\n') + '\n'
    writeFileSync(file, original)
    const manager = SessionManager.openExisting(file, { expectedSessionId: 'native', expectedCwd: cwd })
    assert.deepEqual(manager.getEntries().filter(entry => entry.type === 'message').map(entry => entry.message), messages)
    assert.equal(readFileSync(file, 'utf8'), original)
  } finally { rmSync(cwd, { recursive: true, force: true }) }
})

for (const version of [1, 2]) {
  test(`legacy v${version} hookMessage migrates and remains reopenable using exact session identity`, () => {
    const cwd = mkdtempSync(join(tmpdir(), 'gsd-exact-resume-legacy-'))
    try {
      const file = join(cwd, 'legacy.jsonl')
      const original = [sessionHeader('legacy', cwd, version), JSON.stringify({ type: 'message', timestamp: stamp,
        ...(version >= 2 ? { id: 'hook', parentId: null } : {}), message: { role: 'hookMessage', content: 'legacy note', timestamp: 1 } }),
      ].join('\n') + '\n'
      writeFileSync(file, original)
      const opts = { expectedSessionId: 'legacy', expectedCwd: cwd }
      const migrated = SessionManager.openExisting(file, opts)
      assert.equal(migrated.getHeader()?.version, CURRENT_SESSION_VERSION)
      const reopened = SessionManager.openExisting(file, opts)
      assert.deepEqual(reopened.getEntries().filter(entry => entry.type === 'message').map(entry => entry.message),
        [{ role: 'custom', content: 'legacy note', timestamp: 1 }])
    } finally { rmSync(cwd, { recursive: true, force: true }) }
  })
}

test('exact resume allows forward parent references when the complete graph contains them', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'gsd-exact-resume-forward-parent-'))
  try {
    const file = join(cwd, 'chosen.jsonl')
    const original = [sessionHeader('chosen', cwd), customEntry('child', 'parent'),
      customEntry('parent', null), customEntry('leaf', 'child')].join('\n') + '\n'
    writeFileSync(file, original)
    const manager = SessionManager.openExisting(file, { expectedSessionId: 'chosen', expectedCwd: cwd })
    assert.deepEqual(manager.getBranch().map(entry => entry.id), ['parent', 'child', 'leaf'])
    assert.equal(readFileSync(file, 'utf8'), original)
  } finally { rmSync(cwd, { recursive: true, force: true }) }
})

test('exact resume preserves valid compacted system tool declarations and later deltas during replay', () => {
  const cwd = mkdtempSync(join(tmpdir(), 'gsd-exact-resume-system-replay-'))
  try {
    const file = join(cwd, 'chosen.jsonl')
    const checkpointTool = { ...validTool, constrainedSampling: { type: 'json_schema', strict: 'prefer' } }
    const nextTool = { ...validTool, name: 'next', constrainedSampling: { type: 'grammar', variants: { openai_regex: 'x+' } } }
    const entry = (id: string, parentId: string | null, fields: object) =>
      JSON.stringify({ id, parentId, timestamp: stamp, ...fields })
    const original = [sessionHeader('chosen', cwd),
      entry('user', null, { type: 'message', message: { role: 'user', content: 'hello', timestamp: 0 } }),
      entry('checkpoint', 'user', { type: 'compaction', summary: 'summary', tokensBefore: 10, firstKeptEntryId: 'user',
        systemMessage: { role: 'system', content: 'checkpoint', timestamp: 1, toolsAdded: [checkpointTool],
          sections: { keep: 'retained', remove: 'obsolete' } } }),
      entry('delta', 'checkpoint', { type: 'message', message: { role: 'system', content: '', timestamp: 2,
        toolsAdded: [nextTool], toolsRemoved: [{ name: 'fixture' }], sections: { remove: null } } }),
    ].join('\n') + '\n'
    writeFileSync(file, original)
    const manager = SessionManager.openExisting(file, { expectedSessionId: 'chosen', expectedCwd: cwd })
    const replay = getCurrentSystemMessage(manager.buildSessionContext().messages)
    assert.deepEqual(replay?.toolsAdded, [nextTool])
    assert.deepEqual(replay?.sections, { keep: 'retained' })
    assert.equal(readFileSync(file, 'utf8'), original)
  } finally { rmSync(cwd, { recursive: true, force: true }) }
})
