// Git settings that stay on until the user trusts the project: the functions, and
// starts of the built program in repositories with their own Git programs.
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { describe, test, type TestContext } from 'node:test'
import { createBashTool } from '@gsd/pi-coding-agent'
import { GIT_NO_PROMPT_ENV } from '../resources/extensions/gsd/git-constants.ts'
import { runVerificationGate } from '../resources/extensions/gsd/verification-gate.ts'
import { runWorktreePostCreateHook } from '../resources/extensions/gsd/worktree-post-create-hook.ts'
import { gitEnvironmentWithoutInheritedContext } from '../resources/extensions/gsd/worktree-root.ts'
import { bareRepository, deleteGitVariables, liftGitLimits, limitGit, limitGitHere } from '../resources/shared/git-limits.ts'
import { applyTrustAnswer, followTrustForGit, protectedProjectFiles, saveTrustAnswer } from '../resources/shared/project-trust-files.ts'
import { decideProjectTrust } from '../resources/shared/project-trust.ts'
import { approvedProject } from '../resources/extensions/gsd/tests/helpers/approved-project.ts'

const loader = resolve('dist/loader.js')
const posix = { skip: process.platform === 'win32' }

function temporaryFolder(t: TestContext): string {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'gsd-git-')))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  return base
}

/** The environment of the test without any Git settings. */
function cleanEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_') && name !== 'GSD_GIT_LIMITS'))
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args],
    { cwd, env: cleanEnv(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
}

function makeBare(folder: string): string {
  mkdirSync(folder, { recursive: true })
  git(folder, 'init', '-q', '--bare', '-b', 'main')
  return folder
}

const entries = (...pairs: Array<[string, string]>) => Object.fromEntries([
  ['GIT_CONFIG_COUNT', String(pairs.length)],
  ...pairs.flatMap(([name, value], i) => [[`GIT_CONFIG_KEY_${i}`, name], [`GIT_CONFIG_VALUE_${i}`, value]]),
]) as Record<string, string>

describe('limitGit and liftGitLimits', () => {
  const three = entries(['user.name', 'first'], ['core.fsmonitor', 'false'], ['user.name', 'second'])
  for (const [title, own] of Object.entries({
    'no entries': {}, 'an empty count': { GIT_CONFIG_COUNT: '' }, 'count 0': { GIT_CONFIG_COUNT: '0' },
    'three entries, one like ours': three, 'the last entry like ours': entries(['safe.bareRepository', 'explicit']),
  })) {
    for (const bare of [false, true]) {
      test(`give back exactly the environment of the user (${title}, ${bare ? 'bare repository' : 'normal folder'})`, (t) => {
        const folder = temporaryFolder(t)
        if (bare) makeBare(folder)
        const env: NodeJS.ProcessEnv = { ...own }
        // A child process, also one in another folder, does not add them twice.
        limitGit(env, dirname(folder))
        limitGit(env, folder)
        limitGit(env, folder)
        const list = execFileSync('git', ['config', '--list'], { cwd: dirname(folder), env: { ...cleanEnv(), ...env }, encoding: 'utf8' })
        assert.match(list, /core\.fsmonitor=false/i)
        assert.equal(list.match(/safe\.barerepository=explicit/gi)?.length ?? 0, Number(bare) + Number(title === 'the last entry like ours'))
        if (own === three) assert.match(list, /user\.name=first\ncore\.fsmonitor=false\nuser\.name=second\ncore\.fsmonitor=false/i)
        assert.equal(liftGitLimits(env), true)
        assert.deepEqual(env, own)
        assert.equal(liftGitLimits(env), false)
      })
    }
  }

  test('on Windows, also a copy of the environment with names in the spelling of the user', (t) => {
    const folder = temporaryFolder(t)
    const own = { Path: 'x', git_config_count: '1', git_config_key_0: 'user.name', Git_Config_Value_0: 'first' }
    // Windows keeps the first spelling of a name when a program sets it again.
    const copy: NodeJS.ProcessEnv = { ...own, git_config_count: '2', GIT_CONFIG_KEY_1: 'core.fsmonitor', GIT_CONFIG_VALUE_1: 'false', GSD_GIT_LIMITS: '1:1:1' }
    const limited: NodeJS.ProcessEnv = { ...own }
    limitGit(limited, folder, true)
    assert.deepEqual(limited, copy)
    assert.equal(liftGitLimits(copy, true), true)
    assert.deepEqual(copy, own)

    const withoutUser: NodeJS.ProcessEnv = { ...limited, git_dir: 'x' }
    deleteGitVariables(withoutUser, true)
    assert.deepEqual(withoutUser, { Path: 'x', ...entries(['core.fsmonitor', 'false']), GSD_GIT_LIMITS: '0:1:unset' })
    // Other systems have two different variables here.
    const elsewhere: NodeJS.ProcessEnv = { ...own }
    limitGit(elsewhere, folder, false)
    assert.deepEqual(elsewhere, { ...own, ...entries(['core.fsmonitor', 'false']), GSD_GIT_LIMITS: '0:1:unset' })
    assert.equal(liftGitLimits(elsewhere, false), true)
    assert.deepEqual(elsewhere, own)
  })

  test('change nothing after somebody added or changed an entry', (t) => {
    const folder = temporaryFolder(t)
    for (const change of [
      { GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_1: 'user.name', GIT_CONFIG_VALUE_1: 'x' },
      { GIT_CONFIG_VALUE_0: 'true' }, { GIT_CONFIG_KEY_0: 'user.name' }, { GSD_GIT_LIMITS: '0:9:unset' },
    ]) {
      const env: NodeJS.ProcessEnv = {}
      limitGit(env, folder)
      Object.assign(env, change)
      const before = { ...env }
      assert.equal(liftGitLimits(env), false)
      assert.deepEqual(env, before)
      // The next start adds its own entry at the end.
      limitGit(env, folder)
      assert.equal(env[`GIT_CONFIG_KEY_${Number(env.GIT_CONFIG_COUNT) - 1}`], 'core.fsmonitor')
    }
    const broken = { GIT_CONFIG_COUNT: 'many' }
    limitGit(broken, folder)
    assert.deepEqual(broken, { GIT_CONFIG_COUNT: 'many' })
  })
})

test('a bare repository is found where Git finds one', posix, (t) => {
  const base = temporaryFolder(t)
  const bare = makeBare(join(base, 'bare.git'))
  const normal = join(base, 'normal')
  git(base, 'init', '-q', '-b', 'main', normal)
  git(normal, 'commit', '-q', '--allow-empty', '-m', 'first')
  const inner = makeBare(join(normal, 'fixtures', 'inner'))
  mkdirSync(join(inner, 'deep', 'er'), { recursive: true })
  // Git goes on after a .git folder that is no repository.
  const hidden = makeBare(join(normal, 'hidden'))
  mkdirSync(join(hidden, '.git'))
  const broken = makeBare(join(normal, 'broken'))
  cpSync(join(normal, '.git'), join(broken, 'sub', '.git'), { recursive: true })
  writeFileSync(join(broken, 'sub', '.git', 'HEAD'), 'nothing\n')
  // `objects` and `refs` are somewhere else.
  const split = join(normal, 'split')
  mkdirSync(split)
  writeFileSync(join(split, 'HEAD'), 'ref: refs/heads/main\n')
  writeFileSync(join(split, 'commondir'), '../fixtures/inner\n')
  symlinkSync(inner, join(base, 'link'))
  git(bare, 'fetch', '-q', normal, 'main:main')
  git(bare, 'worktree', 'add', '-q', join(bare, 'checkout'), 'main')

  git(normal, 'worktree', 'add', '-q', join(base, 'second'))
  makeBare(join(normal, '.git', 'modules', 'inner'))

  for (const [folder, expected] of [
    [bare, true], [inner, true], [join(inner, 'deep', 'er'), true], [hidden, true], [join(broken, 'sub'), true], [split, true], [join(base, 'link'), true],
    [base, false], [normal, false], [join(normal, 'fixtures'), false], [join(normal, '.git'), false], [join(normal, '.git', 'hooks'), false], [join(bare, 'checkout'), false],
    [join(bare, 'worktrees', 'checkout'), true], [join(normal, '.git', 'worktrees', 'second'), false], [join(normal, '.git', 'modules', 'inner'), false],
  ] as const) {
    assert.equal(bareRepository(folder), expected ? 'yes' : 'no', folder)
    assert.equal(protectedProjectFiles(folder).includes('bare Git repository'), expected, folder)
    // What Git itself says with the setting. `base` is no repository at all.
    if (folder !== base) assert.equal(spawnSync('git', ['-c', 'safe.bareRepository=explicit', 'rev-parse', '--git-dir'], { cwd: folder, env: cleanEnv() }).status !== 0, expected, folder)
  }
})

test('a folder that looks like a bare repository gets the answer of Git', posix, (t) => {
  const base = temporaryFolder(t)
  git(base, 'init', '-q')
  const shared = makeBare(join(base, 'shared'))
  const put = (path: string, kind: string) => {
    if (kind === 'folder') mkdirSync(path)
    else if (kind.startsWith('link ')) symlinkSync(kind.slice(5), path)
    else if (kind !== 'none') writeFileSync(path, kind, { mode: kind === 'program' ? 0o755 : 0o644 })
  }
  const counts = { yes: 0, no: 0, unknown: 0 }
  let index = 0
  for (const head of ['none', 'folder', 'ref: refs/heads/main\n', 'ref:\t\n refs/x', 'REF: refs/heads/main', 'nothing', 'A'.repeat(40), 'link refs/heads/none', 'link ../shared/HEAD']) {
    for (const objects of ['none', 'folder', 'file', 'program']) {
      for (const refs of ['none', 'folder']) {
        for (const common of ['none', '../shared\n', '../missing', shared]) {
          const folder = join(base, `layout-${index++}`)
          mkdirSync(folder)
          put(join(folder, 'HEAD'), head)
          put(join(folder, 'objects'), objects)
          put(join(folder, 'refs'), refs)
          put(join(folder, 'commondir'), common)
          const { status, stderr } = spawnSync('git', ['-c', 'safe.bareRepository=explicit', 'rev-parse', '--git-dir'], { cwd: folder, env: { ...cleanEnv(), LC_ALL: 'C' }, encoding: 'utf8' })
          assert.ok(status === 0 || stderr.includes('cannot use bare repository'), stderr)
          const answer = bareRepository(folder)
          assert.equal(answer, status === 0 ? 'no' : 'yes', JSON.stringify({ head, objects, refs, common }))
          counts[answer]++
        }
      }
    }
  }
  assert.ok(counts.yes > 20 && counts.no > 20, JSON.stringify(counts))
})

test('files that cannot be read keep the limits, and the text does not call it a bare repository', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, (t) => {
  const base = temporaryFolder(t)
  git(base, 'init', '-q')
  for (const name of ['HEAD', 'objects', 'refs']) {
    const folder = makeBare(join(base, `no-${name}`))
    const env: NodeJS.ProcessEnv = {}
    chmodSync(join(folder, name), 0)
    const answer = bareRepository(folder)
    const files = protectedProjectFiles(folder)
    limitGit(env, folder)
    chmodSync(join(folder, name), 0o700) // Else the clean-up cannot remove it.
    assert.equal(answer, 'unknown', name)
    assert.deepEqual(files, ['Git files that could not be checked'])
    assert.equal(env.GIT_CONFIG_COUNT, '2')
  }
  // Git stops with an error here.
  const wrong = makeBare(join(base, 'wrong'))
  mkdirSync(join(wrong, 'commondir'))
  assert.equal(bareRepository(wrong), 'unknown')
  // A .git that cannot be read is no bare repository.
  const tree = join(base, 'tree')
  git(base, 'init', '-q', tree)
  chmodSync(join(tree, '.git', 'HEAD'), 0)
  assert.equal(bareRepository(tree), 'no')
})

test('the answer of the start changes the limits in every environment of this process, a later one does not', (t) => {
  const folder = temporaryFolder(t)
  git(folder, 'init', '-q')
  mkdirSync(join(folder, '.gsd'))
  const limited = () => [process.env, GIT_NO_PROMPT_ENV, gitEnvironmentWithoutInheritedContext()].map((env) =>
    spawnSync('git', ['config', '--get', 'core.fsmonitor'], { cwd: folder, env, encoding: 'utf8' }).stdout.trim() === 'false')
  t.after(() => { for (const env of [process.env, GIT_NO_PROMPT_ENV]) liftGitLimits(env) })
  const agentDir = join(folder, 'agent')
  const { root } = decideProjectTrust({ folder, agentDir })
  followTrustForGit(folder)
  assert.deepEqual(limited(), [true, true, true])
  saveTrustAnswer(root, true, agentDir) // As /trust does.
  assert.deepEqual(limited(), [true, true, true])
  applyTrustAnswer({ folder, shownRoot: root, trusted: true })
  followTrustForGit(folder)
  assert.deepEqual(limited(), [false, false, false])
  saveTrustAnswer(root, false, agentDir)
  assert.deepEqual(limited(), [false, false, false])
})

test('after a yes each environment of a process is as it was before the limits', (t) => {
  const folder = temporaryFolder(t)
  const lowercase = (names: Record<string, string>) => Object.fromEntries(Object.entries(names).map(([name, value]) => [name.toLowerCase(), value]))
  const own = entries(['user.name', 'first'])
  const module = (path: string) => JSON.stringify(import.meta.resolve(path))
  const script = `import { spawnSync } from 'node:child_process'
const { liftGitLimitsHere, startGitLimits } = await import(${module('../resources/shared/git-limits.ts')})
const before = { ...process.env }
startGitLimits()
const { GIT_NO_PROMPT_ENV } = await import(${module('../resources/extensions/gsd/git-constants.ts')})
const { gitEnvironmentWithoutInheritedContext } = await import(${module('../resources/extensions/gsd/worktree-root.ts')})
const environments = () => [process.env, GIT_NO_PROMPT_ENV, gitEnvironmentWithoutInheritedContext()]
const monitor = () => environments().map((env) => spawnSync('git', ['config', '--get-all', 'core.fsmonitor'], { env, encoding: 'utf8' }).stdout.trim())
const limited = monitor()
liftGitLimitsHere()
const pick = (env) => Object.entries(env).filter(([name]) => /^(GIT_CONFIG_(COUNT|KEY|VALUE)|GSD_GIT_LIMITS)/i.test(name)).sort()
console.log(JSON.stringify({ limited, lifted: monitor(), before: pick(before), after: environments().map(pick) }))`
  const result = spawnSync(process.execPath, [...process.execArgv.filter((arg) => !arg.startsWith('--test')), '--input-type=module', '-e', script], {
    cwd: resolve('.'), encoding: 'utf8', timeout: 60_000,
    env: { ...cleanEnv(), HOME: folder, USERPROFILE: folder, ...(process.platform === 'win32' ? lowercase(own) : own) },
  })
  assert.equal(result.status, 0, result.stderr)
  const { limited, lifted, before, after } = JSON.parse(result.stdout)
  assert.deepEqual(limited, ['false', 'false', 'false'])
  assert.deepEqual(lifted, ['', '', ''])
  assert.equal(before.length, 3)
  assert.deepEqual(after, [before, before, []])
})

test('commands of the user in a bare repository work with the Git limits of a normal project', posix, async (t) => {
  const folder = temporaryFolder(t)
  git(folder, 'init', '-q')
  const bare = makeBare(join(folder, 'fixture.git'))
  const command = `git -C ${bare} worktree list`
  // Git finds the repository around this one, because it has no refs.
  const incomplete = join(folder, 'incomplete')
  mkdirSync(join(incomplete, 'objects'), { recursive: true })
  writeFileSync(join(incomplete, 'HEAD'), 'ref: refs/heads/main\n')
  t.after(() => { for (const env of [process.env, GIT_NO_PROMPT_ENV]) liftGitLimits(env) })
  for (const start of [incomplete, folder]) {
    limitGitHere(start)
    assert.ok(process.env.GSD_GIT_LIMITS)
    assert.deepEqual(protectedProjectFiles(start), [])
    const bash = await createBashTool(start).execute('1', { command })
    assert.match(JSON.stringify(bash.content), /fixture\.git/)
  }
  const verify = await runVerificationGate({ projectFolder: approvedProject(folder), cwd: folder, preferenceCommands: [command] })
  assert.equal(verify.passed, true, JSON.stringify(verify))
  const hook = join(folder, 'hook')
  writeFileSync(hook, `#!/bin/sh\n${command}\n`)
  chmodSync(hook, 0o755)
  assert.equal(runWorktreePostCreateHook(folder, folder, hook), null)
})

/** A repository whose Git settings name three programs, and starts of gsd in it. */
function setup(t: TestContext, { bare = false, saved }: { bare?: boolean; saved?: boolean } = {}) {
  const base = temporaryFolder(t)
  const home = join(base, 'home')
  const agent = join(home, '.gsd', 'agent')
  const root = join(base, 'app')
  const marker = join(base, 'marker')
  const write = (path: string, content: string | object, mode?: number) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content))
    if (mode) chmodSync(path, mode)
    return path
  }
  const program = (name: string, end: string) => write(join(base, name), `#!/bin/sh\necho ${name} >> '${marker}'\n${end}\n`, 0o755)
  const fsmonitor = program('fsmonitor', 'exit 1')
  if (bare) {
    makeBare(root)
    // Its settings name a working tree in another folder.
    const tree = join(base, 'tree')
    mkdirSync(join(tree, '.gsd'), { recursive: true })
    git(root, 'config', 'core.bare', 'false')
    git(root, 'config', 'core.worktree', tree)
    write(join(root, 'hooks', 'post-index-change'), readFileSync(program('hook', 'exit 0'), 'utf8'), 0o755)
    git(root, 'config', 'filter.example.clean', program('filter', 'cat'))
    write(join(root, 'info', 'attributes'), 'file.txt filter=example\n')
    write(join(tree, 'file.txt'), 'one\n')
    git(tree, '--git-dir', root, 'add', 'file.txt')
    write(join(tree, 'file.txt'), 'two\n')
  } else {
    git(base, 'init', '-q', '-b', 'main', root)
    write(join(root, 'file.txt'), 'one\n')
    git(root, 'add', 'file.txt')
    git(root, 'commit', '-qm', 'first')
  }
  mkdirSync(join(root, '.gsd'), { recursive: true })
  git(root, 'config', 'core.fsmonitor', fsmonitor)
  rmSync(marker, { force: true })

  write(join(agent, 'settings.json'), { defaultProvider: 'local', defaultModel: 'example' })
  write(join(agent, 'models.json'), { providers: { local: {
    baseUrl: 'http://127.0.0.1:9/v1', api: 'openai-completions', apiKey: 'none',
    models: [{ id: 'example', name: 'example', contextWindow: 1000, maxTokens: 100 }],
  } } })
  if (saved !== undefined) write(join(agent, 'trust.json'), { [root]: saved })

  // Reports what the commands of a session get, and stops before a prompt is sent.
  const other = makeBare(join(base, 'other.git'))
  const report = join(base, 'report.json')
  const reporter = write(join(base, 'reporter.js'), `import { spawnSync } from "node:child_process"
import { writeFileSync } from "node:fs"
export default function (pi) {
  pi.on("session_start", () => {
    const git = (...args) => spawnSync("git", args, { encoding: "utf8" })
    writeFileSync(${JSON.stringify(report)}, JSON.stringify({
      monitor: git("config", "--get-all", "core.fsmonitor").stdout.trim().split("\\n").at(-1),
      names: git("config", "--get-all", "user.name").stdout.trim().split("\\n"),
      count: process.env.GIT_CONFIG_COUNT ?? null,
      bare: git("-C", ${JSON.stringify(other)}, "worktree", "list").status,
    }))
    process.exit(0)
  })
}
`)
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH, HOME: home, USERPROFILE: home, GSD_HOME: join(home, '.gsd'), TERM: 'xterm-256color',
    GIT_CEILING_DIRECTORIES: base, TMPDIR: base, PI_OFFLINE: '1', GSD_SKIP_RTK_INSTALL: '1', GSD_RTK_DISABLED: '1',
  }
  async function run(args: string[], extra: NodeJS.ProcessEnv = {}, keys?: string) {
    const [command, ...rest] = keys === undefined ? [process.execPath, loader, ...args]
      : ['script', '-qfec', ['stty cols 120 rows 40;', process.execPath, loader, ...args].join(' '), '/dev/null']
    const child = spawn(command, rest, { cwd: root, env: { ...env, ...extra }, stdio: ['pipe', 'pipe', 'pipe'], timeout: 60_000, killSignal: 'SIGKILL' })
    let output = ''
    let asked = false
    child.stdout.on('data', (chunk) => {
      output += chunk
      if (keys === undefined || asked || !output.includes('Only this time')) return
      asked = true
      child.stdin.write(keys)
    })
    child.stderr.on('data', (chunk) => { output += chunk })
    if (keys === undefined) child.stdin.end()
    const code = await new Promise((done, fail) => child.once('error', fail).once('close', done))
    return { code, output, asked }
  }
  return {
    run, root, agent, session: ['--extension', reporter],
    ran: () => existsSync(marker) ? [...new Set(readFileSync(marker, 'utf8').trim().split('\n'))].sort() : [],
    report: () => JSON.parse(readFileSync(report, 'utf8')) as { monitor: string; names: string[]; count: string | null; bare: number },
  }
}

describe('a start of gsd', { concurrency: 2, ...posix }, () => {
  for (const [title, saved, flags, expected] of [
    ['no answer', undefined, [], false], ['a no', false, [], false], ['a yes and --no-approve', true, ['--no-approve'], false],
    ['a yes', true, [], true], ['--approve', undefined, ['--approve'], true],
  ] as const) {
    test(`${expected ? 'runs' : 'does not run'} the file monitor program of a repository (${title})`, async (t) => {
      const { run, ran, report, session } = setup(t, { saved })
      const status = await run([...flags, 'headless', 'status'])
      assert.equal(status.code, 0, status.output)
      assert.deepEqual(ran(), expected ? ['fsmonitor'] : [])
      const print = await run([...session, ...flags, '-p', 'hello'], entries(['user.name', 'first'], ['a.b', 'c'], ['user.name', 'second']))
      assert.equal(print.code, 0, print.output)
      // The entries of the user stay in order. A command of the user in a bare repository works.
      const { monitor, names, count, bare } = report()
      assert.deepEqual({ limited: monitor === 'false', names, count, bare }, { limited: !expected, names: ['first', 'second'], count: expected ? '3' : '4', bare: 0 })
    })

    test(`${expected ? 'runs' : 'does not run'} the Git programs of a bare repository that it starts in (${title})`, async (t) => {
      const { run, ran, root } = setup(t, { bare: true, saved })
      const { code, output } = await run([...flags, 'headless', 'doctor'])
      assert.equal(code, 0, output)
      assert.deepEqual(ran(), expected ? ['filter', 'fsmonitor', 'hook'] : [], output)
      if (saved === undefined && !flags.length) assert.match(output, new RegExp(`Project files skipped \\(bare Git repository\\): ${root} is not trusted`))
    })
  }

  test('asks in a bare repository, and a no keeps the limits', { skip: process.platform !== 'linux' }, async (t) => {
    const { run, ran, session, report, agent, root } = setup(t, { bare: true })
    const no = await run(session, {}, '\r')
    assert.ok(no.asked && no.output.includes('inside a bare Git repository') && !no.output.includes('its own GSD files'), no.output)
    assert.deepEqual(ran(), [])
    assert.deepEqual(JSON.parse(readFileSync(join(agent, 'trust.json'), 'utf8')), { [root]: false })
    assert.equal(report().count, '2')
  })

  test('an answer in the terminal ends the limits', { skip: process.platform !== 'linux' }, async (t) => {
    const { run, session, report } = setup(t, { bare: true })
    const yes = await run(session, {}, '\x1b[A\r')
    assert.ok(yes.asked, yes.output)
    assert.equal(report().count, null)
  })

  test('with limits of its parent ends them after each kind of yes', async (t) => {
    for (const [fromParent, saved, flag, limited] of [
      [true, undefined, '--approve-for', false], [true, undefined, '--approve', false], [true, true, undefined, false],
      [false, undefined, '--approve-for', false], [true, undefined, undefined, true], [true, false, undefined, true],
    ] as const) {
      const { run, session, report, root } = setup(t, { saved })
      const inherited: NodeJS.ProcessEnv = {}
      if (fromParent) limitGit(inherited, root)
      const flags = flag === '--approve-for' ? [flag, root] : flag ? [flag] : []
      const { code, output } = await run([...session, ...flags, '-p', 'hello'], inherited)
      assert.equal(code, 0, output)
      assert.equal(report().monitor === 'false', limited, `${flag}, ${fromParent}`)
    }
  })

  test('with a session of a subfolder follows the one answer, and with one of another project starts no Git program', async (t) => {
    for (const [saved, name, expected] of [[true, 'app/part', null], [undefined, 'app/part', '1'], [true, 'elsewhere', undefined]] as const) {
      const { run, ran, session, report, root } = setup(t, { saved })
      const folder = join(dirname(root), name)
      mkdirSync(name === 'elsewhere' ? join(folder, '.gsd') : folder, { recursive: true })
      const file = join(dirname(root), 'other.jsonl')
      writeFileSync(file, `${JSON.stringify({ type: 'session', version: 3, id: 'one', timestamp: '2026-01-01T00:00:00.000Z', cwd: folder })}\n`)
      const { code, output } = await run([...session, '--session', file, '-p', 'hello'])
      assert.equal(code, expected === undefined ? 1 : 0, output)
      if (expected === undefined) assert.deepEqual(ran(), [])
      else assert.equal(report().count, expected)
    }
  })

  test('worktree commands follow the answer too', async (t) => {
    for (const saved of [undefined, true]) {
      const { run, ran } = setup(t, { saved })
      const { code, output } = await run(['worktree', 'list'])
      assert.equal(code, 0, output)
      if (!saved) assert.deepEqual(ran(), [])
    }
  })
})

test('the MCP server program limits Git once, behind the entries of the user, and as gsd in a bare repository', (t) => {
  const base = temporaryFolder(t)
  const report = join(base, 'env.json')
  writeFileSync(join(base, 'report.mjs'), `import { writeFileSync } from 'node:fs'
process.on('exit', () => writeFileSync(${JSON.stringify(report)}, JSON.stringify(process.env)))`)
  const own = entries(['user.name', 'x'])
  const start = (env: NodeJS.ProcessEnv, cwd = base) => {
    const result = spawnSync(process.execPath, ['--import', pathToFileURL(join(base, 'report.mjs')).href, resolve('packages/mcp-server/dist/cli.js')], {
      cwd, input: '', encoding: 'utf8', timeout: 30_000,
      env: { ...cleanEnv(), HOME: base, USERPROFILE: base, GSD_HOME: join(base, '.gsd'), ...env },
    })
    assert.equal(result.status, 0, result.stderr)
    return JSON.parse(readFileSync(report, 'utf8')) as NodeJS.ProcessEnv
  }
  const normal = join(base, 'normal')
  mkdirSync(normal)
  git(normal, 'init', '-q')
  // A bare repository with `core.bare=false`.
  const bare = makeBare(join(base, 'bare'))
  git(bare, 'config', 'core.bare', 'false')
  for (const [cwd, count] of [[base, '2'], [normal, '2'], [bare, '3']]) {
    const once = start(own, cwd)
    assert.equal(once.GIT_CONFIG_COUNT, count)
    assert.equal(start(once, cwd).GIT_CONFIG_COUNT, count)
    assert.equal(liftGitLimits(once), true)
    assert.deepEqual(Object.entries(once).filter(([name]) => name.startsWith('GIT_CONFIG') || name === 'GSD_GIT_LIMITS').sort(), Object.entries(own).sort())
  }
})
