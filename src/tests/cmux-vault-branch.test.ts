import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import test from 'node:test'
import { SessionManager } from '../../packages/pi-coding-agent/src/core/session-manager.ts'
import { createGsdVaultBranch, identifyGsdVaultCheckpoint } from '../cmux-vault-branch.ts'
import { openExactResumeSession, parseCliArgs } from '../cli-web-branch.ts'

const timestamp = '2026-01-01T00:00:00.000Z'
const usage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15,
  cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 } }
const entry = (type: string, id: string, parentId: string | null, fields: object) =>
  ({ type, id, parentId, timestamp, ...fields })
const user = (id: string, parentId: string | null, content: string) =>
  entry('message', id, parentId, { message: { role: 'user', content, timestamp: 0 } })

function fixture(t: test.TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'gsd-vault-detached-'))
  const cwd = join(root, 'project $(); spaces')
  const sessionDir = join(root, 'custom session dir ü')
  t.after(() => {
    if (existsSync(sessionDir)) chmodSync(sessionDir, 0o700)
    rmSync(root, { recursive: true, force: true })
  })
  const home = join(root, 'custom home 日本語')
  mkdirSync(cwd)
  mkdirSync(sessionDir)
  mkdirSync(join(cwd, '.gsd'))
  const db = join(cwd, '.gsd', 'gsd.db')
  writeFileSync(db, 'workflow-state-sentinel')
  const sessionFile = join(sessionDir, 'source session.jsonl')
  const sessionId = 'source-native'
  const entries = [
    { type: 'session', id: sessionId, cwd, version: 3, timestamp },
    user('root', null, 'initial'),
    entry('message', 'answer', 'root', { message: { role: 'assistant', content: [{ type: 'text', text: 'answer' }],
      api: 'openai-completions', provider: 'openai', model: 'fixture', usage, stopReason: 'stop', timestamp: 1 } }),
    entry('custom', 'child-spend', 'answer', { customType: 'external-usage',
      data: { key: 'child', snapshot: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, cost: 2 } } }),
    entry('label', 'label-entry', 'child-spend', { targetId: 'answer', label: 'Selected label' }),
    entry('compaction', 'compact', 'label-entry', { summary: 'selected summary', firstKeptEntryId: 'answer', tokensBefore: 15 }),
    entry('branch_summary', 'summary', 'compact', { fromId: 'answer', summary: 'native branch summary' }),
    user('selected', 'summary', 'selected checkpoint'),
    user('later', 'selected', 'future conversation'),
    user('sibling', 'answer', 'unrelated sibling'),
  ]
  const original = entries.map(e => JSON.stringify(e)).join('\n') // intentionally no final newline
  writeFileSync(sessionFile, original)
  const anchor = { sessionFile, sessionId, cwd, entryId: 'selected' }
  const launch = { home, launcher: [join(root, 'gsd launcher with spaces')] }
  return { root, cwd, sessionDir, db, sessionFile, original, entries, anchor, launch }
}

test('detached Vault branch retains exact native ancestry, labels, compaction and accounting without source or workflow writes', t => {
  const f = fixture(t)
  const sourceStat = statSync(f.sessionFile)
  const checkpoint = identifyGsdVaultCheckpoint(f.anchor)
  const result = createGsdVaultBranch(checkpoint, 'request-one', f.launch)
  assert.notEqual(result.sessionId, f.anchor.sessionId)
  assert.notEqual(result.sessionFile, f.sessionFile)
  assert.equal(result.cwd, f.cwd)
  assert.deepEqual(result.argv, ['env', `GSD_HOME=${f.launch.home}`, ...f.launch.launcher, '--resume-exact', result.sessionFile, result.sessionId])
  assert.equal(readFileSync(f.sessionFile, 'utf8'), f.original)
  assert.equal(statSync(f.sessionFile).mtimeMs, sourceStat.mtimeMs)
  assert.equal(readFileSync(f.db, 'utf8'), 'workflow-state-sentinel')
  assert.deepEqual(readdirSync(join(f.cwd, '.gsd')), ['gsd.db'])
  assert.deepEqual(readdirSync(f.sessionDir).sort(), [basename(f.sessionFile), basename(result.sessionFile)].sort())
  const flags = parseCliArgs(['node', 'gsd', '--resume-exact', result.sessionFile, result.sessionId])
  const reopened = openExactResumeSession(SessionManager, flags, f.cwd)
  assert.equal(reopened.getSessionId(), result.sessionId)
  assert.equal(reopened.getHeader()!.parentSession, f.sessionFile)
  const storedHeader = JSON.parse(readFileSync(result.sessionFile, 'utf8').split('\n')[0])
  assert.equal(storedHeader.gsdCheckpointBranch.entryId, 'selected')
  assert.equal(storedHeader.gsdCheckpointBranch.sourceSessionId, f.anchor.sessionId)
  assert.equal(storedHeader.gsdCheckpointBranch.sourceRevision, checkpoint.sourceRevision)
  const entries = reopened.getEntries()
  assert.deepEqual(entries.filter(e => e.type !== 'label').map(e => e.id), ['root', 'answer', 'compact', 'summary', 'selected'])
  const labels = entries.filter(e => e.type === 'label')
  assert.equal(labels.length, 1)
  assert.equal(labels[0].targetId, 'answer')
  assert.equal(labels[0].label, 'Selected label')
  assert.equal(entries.find(e => e.id === 'compact')?.parentId, 'answer')
  assert.equal(reopened.getUsageTotals({ includeExternalUsage: true }).cost, 0.003)
  reopened.appendMessage({ role: 'user', content: 'continue independently', timestamp: 2 })
  assert.equal(readFileSync(f.sessionFile, 'utf8'), f.original)
  assert.match(readFileSync(result.sessionFile, 'utf8'), /continue independently/)
})

test('request retries return the same branch even after source or branch advances; conflicting request fails', t => {
  const f = fixture(t)
  const checkpoint = identifyGsdVaultCheckpoint(f.anchor)
  const first = createGsdVaultBranch(checkpoint, 'retry-id', f.launch)
  const reopened = SessionManager.openExisting(first.sessionFile, { expectedSessionId: first.sessionId, expectedCwd: f.cwd })
  reopened.appendMessage({ role: 'user', content: 'branch advanced', timestamp: 2 })
  const continued = readFileSync(first.sessionFile, 'utf8')
  appendFileSync(f.sessionFile, '\n' + JSON.stringify(user('new-source', 'sibling', 'source advanced')))
  assert.deepEqual(createGsdVaultBranch(checkpoint, 'retry-id', f.launch), first)
  assert.equal(readFileSync(first.sessionFile, 'utf8'), continued)
  assert.throws(() => createGsdVaultBranch({ ...checkpoint, entryId: 'answer' }, 'retry-id', f.launch), /conflicts/)
  assert.throws(() => createGsdVaultBranch(checkpoint, 'retry-id', { ...f.launch, home: f.root }), /conflicts/)
  assert.throws(() => createGsdVaultBranch(checkpoint, 'new-request', f.launch), /source changed/)
  assert.equal(readdirSync(f.sessionDir).length, 2)
  const newCheckpoint = identifyGsdVaultCheckpoint(f.anchor)
  const distinct = createGsdVaultBranch(newCheckpoint, 'new-request', f.launch)
  assert.notEqual(distinct.sessionId, first.sessionId)
  assert.equal(readdirSync(f.sessionDir).length, 3)
})

test('missing, corrupt, stale and identity-mismatched checkpoints fail without source repair or result creation', t => {
  const f = fixture(t)
  assert.throws(() => identifyGsdVaultCheckpoint({ ...f.anchor, entryId: 'missing' }), /not found/)
  assert.throws(() => identifyGsdVaultCheckpoint({ ...f.anchor, sessionId: 'wrong' }), /identity did not match/)
  assert.throws(() => identifyGsdVaultCheckpoint({ ...f.anchor, cwd: f.root }), /working directory did not match/)
  assert.throws(() => identifyGsdVaultCheckpoint({ ...f.anchor, sessionFile: join(f.sessionDir, 'missing.jsonl') }), /not found/)
  const checkpoint = identifyGsdVaultCheckpoint(f.anchor)
  assert.throws(() => createGsdVaultBranch({ ...checkpoint, sourceRevision: '0'.repeat(64) }, 'stale', f.launch), /source changed/)
  assert.equal(readFileSync(f.sessionFile, 'utf8'), f.original)
  const orphaned = f.original.replace('"parentId":"summary"', '"parentId":"absent"')
  writeFileSync(f.sessionFile, orphaned)
  assert.throws(() => identifyGsdVaultCheckpoint(f.anchor), /missing parent/)
  assert.equal(readFileSync(f.sessionFile, 'utf8'), orphaned)
  const legacy = f.original.replace('"version":3', '"version":2')
  writeFileSync(f.sessionFile, legacy)
  assert.throws(() => identifyGsdVaultCheckpoint(f.anchor), /Unsupported Vault checkpoint session version/)
  assert.equal(readFileSync(f.sessionFile, 'utf8'), legacy)
  writeFileSync(f.sessionFile, f.original + '\n{bad-json')
  assert.throws(() => identifyGsdVaultCheckpoint(f.anchor), /malformed entry/)
  assert.equal(readdirSync(f.sessionDir).length, 1)
})

test('an occupied result file is never replaced, and persistence-disabled source is rejected', t => {
  const f = fixture(t)
  const checkpoint = identifyGsdVaultCheckpoint(f.anchor)
  const existing = createGsdVaultBranch(checkpoint, 'occupied', f.launch)
  writeFileSync(existing.sessionFile, 'unrelated data')
  assert.throws(() => createGsdVaultBranch(checkpoint, 'occupied', f.launch), /malformed entry/)
  assert.equal(readFileSync(existing.sessionFile, 'utf8'), 'unrelated data')
  const inMemory = SessionManager.inMemory(f.cwd)
  assert.equal(inMemory.getSessionFile(), undefined)
  assert.throws(() => identifyGsdVaultCheckpoint({ ...f.anchor, sessionFile: inMemory.getSessionFile() ?? '' }), /exact session file/)
  assert.equal(existsSync(f.sessionFile), true)
})

test('concurrent independent processes publish exactly one complete branch and reconcile the same identity', async t => {
  const f = fixture(t)
  const checkpoint = identifyGsdVaultCheckpoint(f.anchor)
  const moduleUrl = new URL('../cmux-vault-branch.js', import.meta.url)
  // Source runner resolves relative .js imports to TypeScript. Compiled CI uses
  // the actual .js module. This fixture launches neither GSD nor a provider.
  const sourceUrl = new URL('../cmux-vault-branch.ts', import.meta.url)
  const adapter = existsSync(sourceUrl) ? sourceUrl.href : moduleUrl.href
  const script = `const {createGsdVaultBranch}=await import(${JSON.stringify(adapter)});
    const result=createGsdVaultBranch(JSON.parse(process.argv[1]),'concurrent',JSON.parse(process.argv[2]));
    process.stdout.write(JSON.stringify(result));`
  const imports: string[] = []
  for (let i = 0; i < process.execArgv.length; i++) {
    const arg = process.execArgv[i]
    if (arg === '--import') imports.push(arg, process.execArgv[++i])
    else if (arg.startsWith('--import=')) imports.push(arg)
  }
  const run = () => promisify(execFile)(process.execPath, [
    ...imports, ...(existsSync(sourceUrl) ? ['--experimental-strip-types'] : []),
    '--input-type=module', '-e', script, JSON.stringify(checkpoint), JSON.stringify(f.launch),
  ], { timeout: 60000, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: f.root, USERPROFILE: f.root, TMPDIR: f.root, GSD_HOME: f.launch.home, GSD_DISABLE_REMOTE_QUESTIONS: '1', PI_TEST_OFFLINE: '1' } })
  const results = await Promise.all([run(), run()])
  assert.deepEqual(JSON.parse(results[0].stdout), JSON.parse(results[1].stdout))
  const result = JSON.parse(results[0].stdout)
  assert.equal(readdirSync(f.sessionDir).length, 2)
  assert.equal(SessionManager.readExistingSnapshot(result.sessionFile, { expectedSessionId: result.sessionId, expectedCwd: f.cwd })[0].id, result.sessionId)
  assert.equal(readFileSync(f.sessionFile, 'utf8'), f.original)
})

test('read-only storage fails closed without a branch receipt', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, t => {
  const f = fixture(t)
  const checkpoint = identifyGsdVaultCheckpoint(f.anchor)
  chmodSync(f.sessionDir, 0o500)
  assert.throws(() => createGsdVaultBranch(checkpoint, 'read-only', f.launch), /EACCES|EPERM|EROFS/)
  assert.equal(readFileSync(f.sessionFile, 'utf8'), f.original)
  assert.equal(readdirSync(f.sessionDir).length, 1)
})

test('native first-message re-edit creates multiple roots and either exact checkpoint can branch independently', t => {
  const f = fixture(t)
  const session = SessionManager.create(f.cwd, f.sessionDir)
  const first = session.appendMessage({ role: 'user', content: 'original first message', timestamp: 0 })
  session.resetLeaf()
  const edited = session.appendMessage({ role: 'user', content: 'edited first message', timestamp: 1 })
  assert.equal(session.getEntry(first)?.parentId, null)
  assert.equal(session.getEntry(edited)?.parentId, null)
  const source = session.getSessionFile()!
  const original = readFileSync(source, 'utf8')
  for (const [entryId, text] of [[first, 'original first message'], [edited, 'edited first message']]) {
    const checkpoint = identifyGsdVaultCheckpoint({ sessionFile: source, sessionId: session.getSessionId(), cwd: f.cwd, entryId })
    const branch = createGsdVaultBranch(checkpoint, `independent-root-${entryId}`, f.launch)
    const result = SessionManager.openExisting(branch.sessionFile, { expectedSessionId: branch.sessionId, expectedCwd: f.cwd })
    assert.deepEqual(result.getEntries().map(e => e.id), [entryId])
    const selected = result.getEntries()[0]
    assert.equal(selected.type, 'message')
    assert.ok(selected.type === 'message' && selected.message.role === 'user')
    assert.equal(selected.message.content, text)
  }
  assert.equal(readFileSync(source, 'utf8'), original)
})

for (const damage of ['header-only', 'truncated-prefix', 'tampered-prefix'] as const) {
  test(`retry refuses valid-JSONL branch damage: ${damage}`, t => {
    const f = fixture(t)
    const checkpoint = identifyGsdVaultCheckpoint(f.anchor)
    const result = createGsdVaultBranch(checkpoint, `damage-${damage}`, f.launch)
    const original = readFileSync(result.sessionFile, 'utf8')
    const lines = original.trimEnd().split('\n')
    let broken: string
    if (damage === 'header-only') broken = lines[0] + '\n'
    else if (damage === 'truncated-prefix') broken = lines.slice(0, -1).join('\n') + '\n'
    else broken = original.replace('selected checkpoint', 'tampered checkpoint')
    assert.notEqual(broken, original)
    writeFileSync(result.sessionFile, broken)
    assert.throws(() => createGsdVaultBranch(checkpoint, `damage-${damage}`, f.launch), /committed ancestry/)
    assert.equal(readFileSync(result.sessionFile, 'utf8'), broken)
    assert.equal(readFileSync(f.sessionFile, 'utf8'), f.original)
    assert.equal(readdirSync(f.sessionDir).length, 2)
  })
}
