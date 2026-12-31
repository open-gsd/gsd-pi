import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import fs, { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { registerHooks, syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { test, type TestContext } from 'node:test'

import { RpcClient } from '@gsd/agent-modes/modes/rpc/rpc-client.js'
import { buildHeadlessSlashCommand, parseHeadlessArgs, runHeadless } from '../headless.js'
import { ensureGsdSymlink, readRepoMeta, repoIdentity } from '../resources/extensions/gsd/repo-identity.ts'
import { contents, makeLinkedState, setEnv, writeRepoMeta } from '../resources/extensions/gsd/tests/helpers/linked-state.ts'
import { linkFolder, stateProject } from '../resources/extensions/gsd/tests/helpers/state-project.ts'
import { approvedProject, refusedProject } from '../resources/extensions/gsd/tests/helpers/approved-project.js'
import { decideProjectTrust, projectTrustFlag } from '../resources/shared/project-trust.ts'

const text = 'Résumé — 計画\r\nA second line.\n'
const digest = createHash('sha256').update(text).digest('hex')
const flag = '--headless-context-sha256'
const error = 'The brief of this run is missing or was changed. Start `gsd headless new-milestone` again.'

function project(t: TestContext) {
  const cwd = process.cwd()
  const root = mkdtempSync(join(tmpdir(), 'gsd-brief-'))
  t.after(() => {
    process.chdir(cwd)
    rmSync(root, { recursive: true, force: true, maxRetries: 5 })
  })
  process.chdir(root)
  mkdirSync(join(root, '.gsd', 'runtime'), { recursive: true })
  return join(process.cwd(), '.gsd', 'runtime', 'headless-context.md')
}

// Keep the command handler and replace just its two destinations.
const flow = 'data:text/javascript,' + encodeURIComponent(`
  export function showDiscuss() {}
  export function showQueue() {}
  export function showSmartEntry(ctx) { ctx.menu() }
  export function showHeadlessMilestoneCreation(ctx, pi, root, brief, options) { ctx.prompt(brief, options) }
`)

async function session(t: TestContext) {
  const url = new URL('../resources/extensions/gsd/commands/handlers/workflow.ts?brief', import.meta.url).href
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      // The compiled tests load the .js file under this name.
      if (context.parentURL?.replace('.js?', '.ts?') === url && specifier === '../../guided-flow.js') return { shortCircuit: true, url: flow }
      return next(specifier, context)
    },
  })
  t.after(() => hooks.deregister())
  const { handleWorkflowCommand } = await import(url)
  const menu = t.mock.fn()
  const prompt = t.mock.fn()
  const notify = t.mock.fn()
  const read = t.mock.method(fs, 'readFileSync')
  syncBuiltinESMExports()
  t.after(() => { read.mock.restore(); syncBuiltinESMExports() })
  return {
    run: (command: string) => handleWorkflowCommand(command, { ui: { notify }, menu, prompt }, {}),
    reads: (file: string) => read.mock.calls.filter(call => call.arguments[0] === file).length,
    menu, prompt, notify,
  }
}

for (const trusted of [false, true]) {
  const answer = trusted ? 'a yes' : 'a no'
  const decide = trusted ? approvedProject : refusedProject
  test(`new-milestone without a hash leaves the brief unread and opens normal entry with ${answer}`, async (t) => {
    const file = project(t)
    decide(process.cwd())
    writeFileSync(file, text)
    const child = await session(t)
    await child.run('new-milestone')
    assert.equal(child.reads(file), 0, 'no brief read without a hash')
    assert.equal(child.menu.mock.callCount(), 1)
    assert.equal(child.prompt.mock.callCount(), 0)
    assert.equal(existsSync(file), true, 'leave the brief in place without a hash')
    assert.equal(readFileSync(file, 'utf8'), text)
  })

  for (const state of ['changed', 'missing']) {
    test(`new-milestone stops for a ${state} brief with ${answer}`, async (t) => {
      const file = project(t)
      decide(process.cwd())
      if (state === 'changed') writeFileSync(file, 'Other brief')
      const child = await session(t)
      await child.run(`new-milestone ${flag} ${digest}`)
      assert.deepEqual(child.notify.mock.calls.map(call => call.arguments), [[error, 'error']])
      assert.equal(child.menu.mock.callCount(), 0)
      assert.equal(child.prompt.mock.callCount(), 0)
      assert.equal(existsSync(file), state === 'changed', 'preserve the file on error')
      if (state === 'changed') assert.equal(readFileSync(file, 'utf8'), 'Other brief')
    })
  }
}

for (const [kind, folder] of [['subfolder', 'app'], ['worktree', join('.gsd', 'worktrees', 'M001')]]) {
  test(`a ${kind} uses its own brief and leaves the repository brief in place`, async (t) => {
    const outer = project(t)
    execFileSync('git', ['init', '--quiet'])
    writeFileSync(outer, 'Repository brief')
    mkdirSync(join(folder, '.gsd', 'runtime'), { recursive: true })
    process.chdir(folder)
    const local = join(process.cwd(), '.gsd', 'runtime', 'headless-context.md')
    writeFileSync(local, text)
    const child = await session(t)
    await child.run(`new-milestone ${flag} ${digest}`)
    assert.deepEqual(child.prompt.mock.calls.map(call => call.arguments[0]), [text])
    assert.equal(existsSync(local), false)
    assert.equal(readFileSync(outer, 'utf8'), 'Repository brief')
  })
}

test('the parent owns the brief hash and keeps the planning and auto flags', async (t) => {
  const file = project(t)
  writeFileSync(file, text)
  const child = await session(t)
  const command = buildHeadlessSlashCommand({
    command: 'new-milestone', commandArgs: [flag + '=other', flag, '--deep'], auto: true,
  }, digest)
  assert.equal(command, `/gsd new-milestone ${flag} ${digest} --deep --headless-chain-auto`)
  await child.run(command.slice('/gsd '.length))
  assert.deepEqual(child.prompt.mock.calls.map(call => call.arguments), [[text, { startAutoAfterReady: false, autoWillFollow: true }]])
})

test('the first hash selects the brief and a match applies deep planning', async (t) => {
  const file = project(t)
  writeFileSync(file, text)
  const preferences = join(process.cwd(), '.gsd', 'PREFERENCES.md')
  writeFileSync(preferences, '---\nplanning_depth: light\n---\n')
  const child = await session(t)
  const command = buildHeadlessSlashCommand({
    command: 'new-milestone', commandArgs: ['--deep', `extra ${flag} other`], auto: false,
  }, digest)
  assert.ok(command.endsWith(`"extra ${flag} other"`), 'keep the argument with spaces')
  await child.run(command.slice('/gsd '.length))
  assert.deepEqual(child.prompt.mock.calls.map(call => call.arguments[0]), [text], 'the first hash selects the brief')
  assert.match(readFileSync(preferences, 'utf8'), /^planning_depth: deep$/m, 'a matching brief applies deep planning')
})

test('a brief must match in bytes even when both decode to the same text', async (t) => {
  const file = project(t)
  const bytes = Buffer.from([0xff])
  writeFileSync(file, bytes)
  const child = await session(t)
  const decodedHash = createHash('sha256').update(bytes.toString('utf8')).digest('hex')
  await child.run(`new-milestone ${flag} ${decodedHash}`)
  assert.deepEqual(child.notify.mock.calls.map(call => call.arguments), [[error, 'error']])
  assert.equal(child.prompt.mock.callCount(), 0)
  assert.deepEqual(readFileSync(file), bytes)
})

for (const retry of [false, true]) {
  test(retry ? 'a restart writes the same stdin brief again' : 'headless new-milestone sends its own hash and delivers the UTF-8 brief once', { timeout: 30_000 }, async (t) => {
    const file = project(t)
    const child = await session(t)
    const attempts: Array<Buffer | undefined> = []
    const rpc = RpcClient.prototype
    t.mock.method(rpc, 'start', async function (this: RpcClient) {
      attempts.push(existsSync(file) ? readFileSync(file) : undefined)
      const childProcess = new EventEmitter()
      if (retry && attempts.length === 1) Object.assign(childProcess, { exitCode: 0 })
      Reflect.set(this, 'process', childProcess)
    })
    t.mock.method(rpc, 'init', async () => {
      if (retry && attempts.length === 1) {
        unlinkSync(file)
        throw new Error('child exited')
      }
    })
    t.mock.method(rpc, 'stop', async () => {})
    t.mock.method(rpc, 'waitForEvent', async () => true)
    const prompts = t.mock.method(rpc, 'prompt', async function (this: RpcClient, _command: string) {
      this['handleLine'](JSON.stringify({ type: 'extension_ui_request', method: 'setStatus',
        statusKey: this['options'].env!.GSD_HEADLESS_COMMAND + ':complete' }))
    })
    t.mock.method(process, 'exit', (code: number) => { throw new Error(`exit ${code}`) })
    const input = [Buffer.from(text)]
    if (retry) t.mock.method(process.stdin, Symbol.asyncIterator, async function* () { yield* input.splice(0) })
    const source = retry ? ['--context', '-'] : ['--context-text', text, flag, '0'.repeat(64)]
    const args = ['node', 'gsd', 'headless', 'new-milestone', ...source, '--max-restarts', retry ? '1' : '0', '--timeout', '10000']
    await assert.rejects(runHeadless(parseHeadlessArgs(args)), { message: 'exit 0' })
    assert.deepEqual(attempts.map(bytes => bytes?.toString()), retry ? [text, text] : [text])
    const command = prompts.mock.calls[0].arguments[0]
    assert.equal(command, `/gsd new-milestone ${flag} ${digest}`)
    const before = child.reads(file)
    await child.run(command.slice('/gsd '.length))
    assert.equal(child.reads(file) - before, 1, 'read the brief once')
    assert.deepEqual(child.prompt.mock.calls.map(call => call.arguments), [[text, { startAutoAfterReady: true, autoWillFollow: false }]])
    assert.equal(child.menu.mock.callCount(), 0)
    assert.equal(existsSync(file), false, 'remove the matching brief')
  })
}

for (const layout of ['local state', 'linked state', 'linked runtime']) {
  test(`a matching brief in ${layout}`, async (t) => {
    const cwd = process.cwd()
    t.after(() => process.chdir(cwd))
    const { base, root, other } = stateProject(t, layout === 'linked state')
    process.chdir(base)
    const runtime = join(root, 'runtime')
    if (layout === 'linked runtime') linkFolder(other, runtime)
    else mkdirSync(runtime)
    const file = join(runtime, 'headless-context.md')
    writeFileSync(file, text)
    const child = await session(t)
    let refusal: string | undefined
    try {
      await child.run(`new-milestone ${flag} ${digest}`)
    } catch (error) {
      if (!(error instanceof Error) || error.name !== 'GSDNoProjectError') throw error
      refusal = error.message
    }
    if (layout === 'linked runtime') {
      assert.equal(child.reads(file), 0, 'leave the linked brief unread')
      assert.ok(existsSync(file), 'leave the brief in the linked folder')
      assert.equal(readFileSync(file, 'utf8'), text)
      assert.equal(child.prompt.mock.callCount(), 0)
      assert.match(refusal ?? String(child.notify.mock.calls[0]?.arguments[0]), /\.gsd\/runtime.*is a link/)
    } else {
      assert.deepEqual(child.prompt.mock.calls.map(call => call.arguments[0]), [text])
      assert.equal(existsSync(file), false, 'remove the matching brief')
    }
  })
}

test('a brief with a second name stays unread', async (t) => {
  const file = project(t)
  writeFileSync(file, text)
  linkSync(file, join(process.cwd(), 'copy'))
  const child = await session(t)
  await child.run(`new-milestone ${flag} ${digest}`)
  assert.equal(child.reads(file), 0)
  assert.equal(child.prompt.mock.callCount(), 0)
  assert.match(String(child.notify.mock.calls[0]?.arguments[0]), /headless-context.md.*second name .hard link./)
})

for (const change of ['linked folder', 'second name']) {
  test(`brief cleanup after reading with a ${change}`, async (t) => {
    const file = project(t)
    writeFileSync(file, text)
    const child = await session(t)
    const read = fs.readFileSync
    const copy = join(process.cwd(), 'copy')
    const hook = t.mock.method(fs, 'readFileSync', (path, ...args) => {
      const data = Reflect.apply(read, fs, [path, ...args])
      if (path === file) {
        if (change === 'second name') linkSync(file, copy)
        else {
          const runtime = join(process.cwd(), '.gsd', 'runtime')
          fs.renameSync(runtime, copy)
          linkFolder(copy, runtime)
        }
      }
      return data
    })
    syncBuiltinESMExports()
    t.after(() => { hook.mock.restore(); syncBuiltinESMExports() })
    await child.run(`new-milestone ${flag} ${digest}`)
    if (change === 'second name') {
      assert.ok(!existsSync(file), 'remove only the verified name')
      assert.equal(readFileSync(copy, 'utf8'), text)
      assert.equal(child.prompt.mock.callCount(), 1)
    } else {
      assert.ok(existsSync(file), 'keep the linked brief after verification')
      assert.equal(child.prompt.mock.callCount(), 0)
      assert.match(String(child.notify.mock.calls[0]?.arguments[0]), /[.]gsd\/runtime.*is a link/)
    }
  })
}

test('a brief below a .gsd that needs a yes stays unread', async (t) => {
  const cwd = process.cwd()
  t.after(() => process.chdir(cwd))
  const { base, other } = stateProject(t)
  rmdirSync(join(base, '.gsd'))
  mkdirSync(join(other, 'runtime'))
  linkFolder(other, join(base, '.gsd'))
  const file = join(fs.realpathSync.native(other), 'runtime', 'headless-context.md')
  writeFileSync(file, text)
  process.chdir(base)
  const child = await session(t)
  await assert.rejects(child.run(`new-milestone ${flag} ${digest}`), /`[.]gsd` is a link to .*only with your yes/)
  assert.equal(child.reads(file), 0)
  assert.equal(readFileSync(file, 'utf8'), text)
  assert.equal(child.prompt.mock.callCount(), 0)
})

/** Runs a brief in `folder`, whose `.gsd` leads to `state`: GSD reads it once, or asks for a yes and changes nothing. */
async function assertBrief(t: TestContext, folder: string, state: string, used: boolean) {
  const file = join(state, 'runtime', 'headless-context.md')
  mkdirSync(join(state, 'runtime'), { recursive: true })
  writeFileSync(file, text)
  const before = contents(state)
  process.chdir(folder)
  const child = await session(t)
  const run = child.run(`new-milestone ${flag} ${digest}`)
  if (used) {
    await assert.doesNotReject(run)
    assert.equal(child.reads(file), 1, 'read the brief once')
    assert.deepEqual(child.prompt.mock.calls.map(call => call.arguments[0]), [text])
    assert.equal(existsSync(file), false, 'remove the matching brief')
    return
  }
  await assert.rejects(run, (error: Error) => {
    assert.equal(error.name, 'GSDNoProjectError')
    assert.ok(error.message.startsWith(`\`.gsd\` is a link to \`${state}\`, a different folder than GSD selected for this project.`), error.message)
    assert.match(error.message, /only with your yes for the project files/)
    return true
  })
  assert.equal(child.reads(file), 0, 'leave the brief unread')
  assert.equal(child.prompt.mock.callCount(), 0)
  assert.deepEqual(contents(state), before)
}

test('a matching brief in linked state below a linked temporary folder', async (t) => {
  const cwd = process.cwd()
  const top = fs.realpathSync.native(mkdtempSync(join(tmpdir(), 'gsd-brief-')))
  t.after(() => {
    process.chdir(cwd)
    rmSync(top, { recursive: true, force: true, maxRetries: 5 })
  })
  mkdirSync(join(top, 'disk'))
  linkFolder(join(top, 'disk'), join(top, 'alias'))
  setEnv(t, { TMPDIR: join(top, 'alias'), TEMP: join(top, 'alias'), GSD_PROJECT_ID: undefined, GIT_CEILING_DIRECTORIES: top })
  const { base, root } = stateProject(t, true)
  const real = fs.realpathSync.native(base)
  assert.notEqual(real, base)
  assert.notEqual(repoIdentity(real), basename(root), 'the real path gives another name')
  await assertBrief(t, real, root, true)
})

// GSD can write a path through a linked parent folder, as /tmp is on macOS, and later work from the real one.
for (const { title, git, name, record, used } of [
  { title: 'without Git, the record names the project', name: 'written', record: 'project', used: true },
  { title: 'without Git and without a record', name: 'written', used: false },
  { title: 'without Git, the record names another folder', name: 'written', record: 'outside', used: false },
  { title: 'without Git and without a record, named by the real path', name: 'real', used: true },
  { title: 'with Git and without a record', git: true, name: 'written', used: true },
]) {
  test(`a brief below a linked parent folder ${used ? 'is read' : 'needs a yes'}: ${title}`, async (t) => {
    const cwd = process.cwd()
    t.after(() => process.chdir(cwd))
    const { top, home, project, outside } = makeLinkedState(t)
    if (!git) rmSync(join(project, '.git'), { recursive: true })
    linkFolder(top, join(top, 'alias'))
    const written = join(top, 'alias', 'project')
    const id = repoIdentity(name === 'written' ? written : project)
    assert.equal(repoIdentity(project) === id, git === true || name === 'real', 'the name from the real path')
    const state = join(home, 'projects', id)
    mkdirSync(state, { recursive: true })
    if (record) writeRepoMeta(state, { gitRoot: record === 'project' ? written : outside })
    linkFolder(state, join(project, '.gsd'))
    await assertBrief(t, project, state, used)
  })
}

for (const { title, lost, moved, yes, used } of [
  { title: 'moved with its Git repository', moved: true, used: true },
  { title: 'in its place without its Git repository', lost: true, used: true },
  { title: 'moved without its Git repository', lost: true, moved: true, used: false },
  { title: 'moved without its Git repository, with a yes for the commands', lost: true, moved: true, yes: 'commands', used: false },
  { title: 'moved without its Git repository, with a yes for the files', lost: true, moved: true, yes: 'files', used: true },
]) {
  test(`a brief of a project ${used ? 'is read' : 'needs a yes'}: ${title}`, async (t) => {
    const cwd = process.cwd()
    t.after(() => process.chdir(cwd))
    const { top, home, project } = makeLinkedState(t)
    const state = ensureGsdSymlink(project)
    const folder = moved ? join(top, 'moved') : project
    if (lost) rmSync(join(project, '.git'), { recursive: true })
    if (moved) renameSync(project, folder)
    assert.equal(readRepoMeta(state)?.gitRoot, project)
    assert.equal(readFileSync(join(folder, '.gsd-id'), 'utf8').trim(), basename(state))
    if (yes) {
      const approveFor = yes === 'commands' ? `commands:${folder}` : folder
      const answer = decideProjectTrust({ folder, agentDir: join(home, 'agent'), flag: projectTrustFlag({ approveFor }) })
      assert.deepEqual([answer.trusted, answer.commandsOnly === true], [true, yes === 'commands'])
    }
    await assertBrief(t, folder, state, used)
  })
}
