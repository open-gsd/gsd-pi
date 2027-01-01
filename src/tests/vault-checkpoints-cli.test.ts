import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync, symlinkSync, linkSync, truncateSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { inspectGsdVaultCheckpoints as inspect, previewGsdVaultBranch as preview } from '../vault-checkpoints.js'

// Source path/open and symlink guarantees are explicitly POSIX-only in this slice.
const posixTest = process.platform === 'win32' ? test.skip : test
const timestamp = '2026-01-01T12:00:00.000Z'
const user = (id: string, parentId: string | null, content = id) => ({ type: 'message', id, parentId, timestamp, message: { role: 'user', content, timestamp: 123 } })
function fixture(t: TestContext, entries = [user('root', null), user('sibling', 'root'), user('chosen', 'root'), user('later', 'chosen')] as unknown[], suffix = '\n') {
  const root = mkdtempSync(join(tmpdir(), 'gsd-vault-fixture-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const scope = join(root, 'gsd-home', 'sessions'), cwd = join(root, 'project')
  mkdirSync(scope, { recursive: true }); mkdirSync(cwd); mkdirSync(join(cwd, '.gsd'))
  const db = join(cwd, '.gsd', 'gsd.db'); writeFileSync(db, 'workflow remains current')
  const sessionId = 'synthetic-session', sessionFile = join(scope, 'session.jsonl')
  const header = { type: 'session', version: 3, id: sessionId, cwd, timestamp }
  const bytes = [header, ...entries].map(x => JSON.stringify(x)).join('\n') + suffix
  writeFileSync(sessionFile, bytes)
  return { root, scope, cwd, db, sessionId, sessionFile, bytes, header, request: { sessionId, sessionFile, cwd } }
}
const compiledPath = fileURLToPath(new URL('../bootstrap.js', import.meta.url))
const bootstrap = existsSync(compiledPath) ? compiledPath : fileURLToPath(new URL('../bootstrap.ts', import.meta.url))
function invoke(scope: string, args: string[], input: string | Buffer) {
  const p = spawnSync(process.execPath, [...process.execArgv, bootstrap, ...args], { input, timeout: 20000, maxBuffer: 1024 * 1024, encoding: 'utf8',
    env: { HOME: dirname(dirname(scope)), GSD_HOME: dirname(scope), PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' } })
  assert.equal(p.error, undefined); assert.equal(p.stderr, ''); return p
}
const base = (f: ReturnType<typeof fixture>) => ({protocol: 1, agent: 'gsd', requestId: 'host-id', operation: 'inspect', session: f.request})
const call = (scope: string, request: unknown) => {
  const p = invoke(scope, ['vault-checkpoints', '--json'], JSON.stringify(request))
  return { status: p.status, receipt: JSON.parse(p.stdout) }
}
posixTest('exact manifest includes inactive sibling, persisted active path and no prompt text', t => {
  const f = fixture(t), m = inspect(f.scope, f.request)
  assert.equal(m.supportsFork, false); assert.equal(m.activeLeafId, 'later')
  assert.deepEqual(m.checkpoints.map(x => [x.entryId, x.activePath]), [['root', true], ['sibling', false], ['chosen', true], ['later', true]])
  assert.equal(m.truncated, false)
  assert(!JSON.stringify(m).includes(f.sessionId))
  assert.equal(readFileSync(f.sessionFile, 'utf8'), f.bytes)
})
posixTest('native preview returns selected ancestry and independent identity, source and workflow unchanged', t => {
  const f = fixture(t), m = inspect(f.scope, f.request)
  assert.deepEqual(preview(f.scope, f.request, 'chosen', m.sourceRevision), {retainedEntryIds: ['root', 'chosen'], regeneratedLabels: 0, independentIdentity: true, workflowMutation: false, supportsFork: false})
  assert.equal(readFileSync(f.db, 'utf8'), 'workflow remains current')
  assert.equal(readFileSync(f.sessionFile, 'utf8'), f.bytes)
})
posixTest('inactive sibling can branch exactly while missing ID is rejected', t => {
  const f = fixture(t), m = inspect(f.scope, f.request)
  assert.deepEqual(preview(f.scope, f.request, 'sibling', m.sourceRevision).retainedEntryIds, ['root', 'sibling'])
  assert.throws(() => preview(f.scope, f.request, 'never-existing', m.sourceRevision), /stale checkpoint/)
})
posixTest('changed revision rejects old selection and preserves all bytes', t => {
  const f = fixture(t), m = inspect(f.scope, f.request)
  const extra = f.bytes + JSON.stringify(user('fresh', 'later')) + '\n'; writeFileSync(f.sessionFile, extra)
  assert.throws(() => preview(f.scope, f.request, 'chosen', m.sourceRevision), /Source changed/)
  assert.equal(readFileSync(f.sessionFile, 'utf8'), extra)
})
posixTest('unterminated final line is not repaired on the source', t => {
  const f = fixture(t, undefined, ''), m = inspect(f.scope, f.request)
  assert.deepEqual(m.checkpoints.map(c => c.entryId), ['root', 'sibling', 'chosen', 'later'])
  assert.equal(readFileSync(f.sessionFile, 'utf8'), f.bytes)
})
posixTest('wrong exact ID or cwd fails closed', t => {
  const f = fixture(t)
  assert.throws(() => inspect(f.scope, {...f.request, sessionId:'wrong'}), /identity did not match/)
  assert.throws(() => inspect(f.scope, {...f.request, cwd:f.root}), /working directory did not match/)
})
posixTest('outside scope and final symlink rejected', t => {
  const f = fixture(t), out = join(f.root, 'outside.jsonl')
  writeFileSync(out, f.bytes)
  assert.throws(() => inspect(f.scope, {...f.request, sessionFile:out}), /Outside managed/)
  const link = join(f.scope, 'alias.jsonl'); symlinkSync(f.sessionFile, link)
  assert.throws(() => inspect(f.scope, {...f.request, sessionFile:link}), /Unexpected session symlink/)
})
posixTest('malformed, duplicated ID, missing parent, parent cycle rejected', t => {
  const f = fixture(t)
  for(const [entries, pattern] of [
    [[user('dup', null),user('dup', null)], /duplicate entry ID/],
    [[user('missing', 'absent')], /missing native parent/],
    [[user('cycle','cycle')], /parent cycle/],
  ] as const) {
    writeFileSync(f.sessionFile, [f.header,...entries].map(x => JSON.stringify(x)).join('\n')+'\n')
    assert.throws(() => inspect(f.scope, f.request), pattern)
  }
  writeFileSync(f.sessionFile, JSON.stringify(f.header)+'\n{bad json')
  assert.throws(() => inspect(f.scope, f.request), /malformed entry/)
})
posixTest('file byte and returned checkpoint counts bounded', t => {
  const f = fixture(t, Array.from({length:501}, (_, i) => user('u'+i, i === 0 ? null : 'u'+(i-1))))
  const m = inspect(f.scope, f.request)
  assert.equal(m.checkpoints.length,500); assert.equal(m.truncated,true)
  truncateSync(f.sessionFile, 16*1024*1024+1)
  assert.throws(() => inspect(f.scope, f.request), /snapshot size/)
})
posixTest('actual standalone GSD bootstrap works with no cmux executable or environment', t => {
  const f = fixture(t), request = base(f), first = call(f.scope, request)
  assert.equal(first.status, 0); assert.equal(first.receipt.protocol, 1); assert.equal(first.receipt.agent,'gsd'); assert.equal(first.receipt.requestId,'host-id')
  assert.equal(first.receipt.result.supportsFork, false); assert.equal(first.receipt.result.checkpoints[2].entryId,'chosen')
  const p = call(f.scope, {...request, requestId:'preview-2', operation:'preview', entryId:'chosen', sourceRevision:first.receipt.result.sourceRevision})
  assert.equal(p.status, 0); assert.equal(p.receipt.requestId,'preview-2'); assert.deepEqual(p.receipt.result.retainedEntryIds,['root','chosen'])
  assert.equal(readFileSync(f.sessionFile, 'utf8'), f.bytes)
  assert.equal(readFileSync(f.db, 'utf8'),'workflow remains current')
})
posixTest('child process denies Pi spoof, arbitrary extra scope, durable create', t => {
  const f = fixture(t), request = base(f)
  for (const candidate of [{...request, agent:'pi'}, {...request, scope:f.root}, {...request, operation:'create'}]) {
    const p = call(f.scope, candidate)
    assert.equal(p.status, 2); assert.equal(p.receipt.ok, false); assert.equal(p.receipt.error, 'checkpoint_request_rejected')
    assert(!JSON.stringify(p.receipt).includes(f.root))
  }
})
posixTest('native label/compaction/external usage pruning preserved; multiple roots selectable', t => {
  const usage={input:10,output:5,cacheRead:0,cacheWrite:0,totalTokens:15,cost:{input:0.001,output:0.002,cacheRead:0,cacheWrite:0,total:0.003}}
  const rec=(type:string,id:string,parentId:string|null,extra:object)=>({type,id,parentId,timestamp,...extra})
  const f=fixture(t,[user('root',null),rec('message','answer','root',{message:{role:'assistant',content:[{type:'text',text:'fixture answer'}],api:'openai-completions',provider:'fixture',model:'fixture',usage,stopReason:'stop',timestamp:1}}),rec('custom','child-spend','answer',{customType:'external-usage',data:{key:'child',snapshot:{input:100,output:50,cacheRead:0,cacheWrite:0,cost:2}}}),rec('label','label-entry','child-spend',{targetId:'answer',label:'selected label'}),rec('compaction','compact','label-entry',{summary:'selected summary',firstKeptEntryId:'child-spend',tokensBefore:15}),rec('branch_summary','summary','compact',{fromId:'answer',summary:'native branch summary'}),user('selected','summary'),user('later','selected'),user('other-root',null)])
  const m=inspect(f.scope,f.request)
  assert.deepEqual(m.checkpoints.map(x=>[x.entryId,x.activePath]),[['root',false],['selected',false],['later',false],['other-root',true]])
  const p=preview(f.scope,f.request,'selected',m.sourceRevision)
  assert.deepEqual(p.retainedEntryIds,['root','answer','compact','summary','selected'])
  assert.equal(p.regeneratedLabels,1)
  assert.deepEqual(preview(f.scope,f.request,'other-root',m.sourceRevision).retainedEntryIds,['other-root'])
  assert.equal(readFileSync(f.sessionFile,'utf8'),f.bytes);assert.equal(readFileSync(f.db,'utf8'),'workflow remains current')
})
posixTest('legacy version and malformed UTF-8 rejected; fixture prompt text never returned',t=>{
  const f=fixture(t,[user('root',null,'private-synthetic-prompt-sentinel')])
  assert(!JSON.stringify(inspect(f.scope,f.request)).includes('private-synthetic-prompt-sentinel'))
  writeFileSync(f.sessionFile,f.bytes.replace('"version":3','"version":2'))
  assert.throws(()=>inspect(f.scope,f.request),/Unsupported native session version/)
  const invalid=Buffer.concat([Buffer.from(f.bytes),Buffer.from([0xff])]);writeFileSync(f.sessionFile,invalid)
  assert.throws(()=>inspect(f.scope,f.request));assert.deepEqual(readFileSync(f.sessionFile),invalid)
})
posixTest('invalid arguments cannot initialize normal loader or home',t=>{
  const f=fixture(t), result=invoke(join(f.root,'absent-home','sessions'),['vault-checkpoints','--unspecified'],'')
  assert.equal(result.status,2);assert.equal(JSON.parse(result.stdout).ok,false);assert.equal(existsSync(join(f.root,'absent-home')),false)
  const help=invoke(f.scope,['vault-checkpoints','--help'],'');assert.equal(help.status,0);assert.match(help.stdout,/Read-only; no persistent fork/)
})
posixTest('invalid encoding, oversized payload, malformed extra parameters, forbidden ids remain bounded',t=>{
  const f=fixture(t), request=base(f)
  for(const input of [Buffer.from([0xff]),'{bad',' '.repeat(16*1024+1),JSON.stringify({...request,requestId:'/private/dont-echo'}),JSON.stringify({...request,session:{...f.request,root:f.root}}),JSON.stringify({...request,operation:'preview',entryId:'chosen',sourceRevision:'0'.repeat(64)})]) {
    const p=invoke(f.scope,['vault-checkpoints','--json'],input)
    assert.equal(p.status,2);assert.equal(JSON.parse(p.stdout).ok,false);assert.doesNotMatch(p.stdout,/private|dont-echo|gsd-vault-fixture/)
  }
  assert.equal(readFileSync(f.sessionFile,'utf8'),f.bytes);assert.deepEqual(readdirSync(dirname(f.scope)),['sessions'])
})
posixTest('internal symlink and hardlink refused',t=>{
  const f=fixture(t),outside=join(f.root,'outside');mkdirSync(outside);writeFileSync(join(outside,'borrowed.jsonl'),f.bytes)
  symlinkSync(outside,join(f.scope,'alias'));assert.throws(()=>inspect(f.scope,{...f.request,sessionFile:join(f.scope,'alias','borrowed.jsonl')}),/Unexpected session symlink/)
  linkSync(join(outside,'borrowed.jsonl'),join(f.scope,'hard.jsonl'))
  assert.throws(()=>inspect(f.scope,{...f.request,sessionFile:join(f.scope,'hard.jsonl')}),/Not an independent/)
})
posixTest('opaque IDs and timestamps reject untrusted transcript text',t=>{
  const f=fixture(t,[user('bad/id/private',null)]);assert.throws(()=>inspect(f.scope,f.request),/Invalid or missing/)
  const badDate={...user('root',null),timestamp:'PRIVATE_SENTINEL'}
  writeFileSync(f.sessionFile,JSON.stringify(f.header)+'\n'+JSON.stringify(badDate)+'\n')
  assert.throws(()=>inspect(f.scope,f.request),/Unsupported timestamp/)
})
posixTest('repeat preview deterministic; regenerated labels and session identity are not disclosed',t=>{
  const f=fixture(t,[user('root',null),{type:'label',id:'label',parentId:'root',targetId:'root',label:'private-synthetic-label',timestamp},user('chosen','label')])
  const m=inspect(f.scope,f.request),p=preview(f.scope,f.request,'chosen',m.sourceRevision)
  assert.deepEqual(p,preview(f.scope,f.request,'chosen',m.sourceRevision))
  assert.deepEqual(p.retainedEntryIds,['root','chosen']);assert.equal(p.regeneratedLabels,1);assert.equal(p.independentIdentity,true);assert.equal(p.supportsFork,false)
  assert(!JSON.stringify(p).includes('private-synthetic-label'))
})
