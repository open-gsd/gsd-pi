import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterEach, beforeEach, test } from 'node:test'
import { ProjectTrustStore } from '@gsd/pi-coding-agent'
import { _clearGsdRootCache, gsdRoot } from '../resources/extensions/gsd/paths.ts'
import { writeRepoMeta } from '../resources/extensions/gsd/tests/helpers/linked-state.ts'
import { createWorktreeIsolation, encodeCwd } from '../resources/extensions/subagent/isolation.ts'
import { createWorktree } from '../resources/extensions/gsd/worktree-manager.ts'
import { mayRunProjectCommands } from '../resources/extensions/gsd/project-commands.ts'
import {
  answerProjectTrust,
  commandsDecision,
  decideProjectTrust,
  isProjectTrusted,
  projectTrust,
  projectTrustChildArgs,
  projectTrustFlag,
  projectTrustRoot,
} from '../resources/shared/project-trust.ts'

const changedEnv = ['HOME', 'USERPROFILE', 'GSD_HOME', 'GSD_STATE_DIR', 'GSD_PROJECT_ROOT', 'GSD_WORKTREE', 'PATH', 'GIT_DIR', 'GIT_WORK_TREE', 'GIT_CEILING_DIRECTORIES'] as const
const originalEnv = changedEnv.map((name) => [name, process.env[name]] as const)
const originalCwd = process.cwd()
const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!

let base: string
let agentDir: string

beforeEach(() => {
  base = realpathSync.native(mkdtempSync(join(tmpdir(), 'gsd-project-trust-')))
  for (const name of changedEnv) if (name !== 'PATH') delete process.env[name]
  process.env.GIT_CEILING_DIRECTORIES = base
  _clearGsdRootCache()
  // Each test is a new process for the module.
  newProcess()
  process.env.HOME = process.env.USERPROFILE = folder('home')
  process.env.GSD_HOME = folder('home', '.gsd')
  agentDir = join(process.env.GSD_HOME, 'agent')
})

afterEach(() => {
  Object.defineProperty(process, 'platform', originalPlatform)
  for (const [name, value] of originalEnv) {
    if (value === undefined) delete process.env[name]
    else process.env[name] = value
  }
  // Windows cannot remove the folder in which this process stands.
  process.chdir(originalCwd)
  rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

function newProcess(): void {
  const shared = globalThis as { [key: symbol]: unknown }
  ;(shared[Symbol.for('gsd.projectTrust')] as Map<string, unknown> | undefined)?.clear()
  delete shared[Symbol.for('gsd.projectCommandsRoot')]
}

function folder(...parts: string[]): string {
  const path = join(base, ...parts)
  mkdirSync(path, { recursive: true })
  return path
}

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd, stdio: 'ignore' })
}

/** A repository with one commit and a `.gsd` folder. */
function project(name: string): string {
  const path = folder(name)
  git(path, 'init', '-b', 'main')
  writeFileSync(join(path, 'file.txt'), 'text\n')
  git(path, 'add', 'file.txt')
  git(path, 'commit', '-m', 'first')
  folder(name, '.gsd')
  return path
}

function save(path: string, trusted: boolean): void {
  new ProjectTrustStore(agentDir).set(path, trusted)
}

const decide = (path: string, more: { flag?: boolean; defaultProjectTrust?: string } = {}) =>
  decideProjectTrust({ folder: path, agentDir, ...more })

test('a folder without an answer is not trusted, with and without project files', () => {
  const empty = folder('empty')
  assert.deepEqual(decide(empty), { root: empty, trusted: false, source: 'undecided' })

  const withSettings = project('settings')
  writeFileSync(join(withSettings, '.gsd', 'settings.json'), '{}')
  assert.deepEqual(decide(withSettings), { root: withSettings, trusted: false, source: 'undecided' })
  assert.equal(isProjectTrusted(withSettings), false)
})

test('a saved answer counts for its own root', () => {
  const yes = project('yes')
  const no = project('no')
  save(yes, true)
  save(no, false)
  assert.deepEqual(decide(yes), { root: yes, trusted: true, source: 'saved' })
  assert.deepEqual(decide(no), { root: no, trusted: false, source: 'saved' })
})

test('an answer for a parent folder does not count', () => {
  for (const answer of [true, false]) {
    const inner = folder('code', `inner-${answer}`)
    save(join(base, 'code'), answer)
    assert.equal(new ProjectTrustStore(agentDir).get(inner), answer)
    assert.deepEqual(decide(inner), { root: inner, trusted: false, source: 'undecided' })
  }
})

test('the flag of this run comes before the saved answer and is not saved', () => {
  for (const flag of [true, false]) {
    const root = project(`flag-${flag}`)
    save(root, !flag)
    assert.deepEqual(decide(root, { flag }), { root, trusted: flag, source: 'run' })
    assert.equal(new ProjectTrustStore(agentDir).get(root), !flag)
  }
})

test('--approve and --no-approve exclude each other', () => {
  assert.equal(projectTrustFlag({}), undefined)
  assert.equal(projectTrustFlag({ approve: true }), true)
  assert.equal(projectTrustFlag({ noApprove: true }), false)
  assert.throws(() => projectTrustFlag({ approve: true, noApprove: true }), /--approve or --no-approve, not both/)
})

test('--approve-for counts only in the project that it names', () => {
  assert.deepEqual(projectTrustFlag({ approveFor: '/some/path' }), { approveFor: '/some/path' })
  assert.equal(projectTrustFlag({ approveFor: '/some/path', noApprove: true }), false)
  assert.equal(projectTrustFlag({ approveFor: '/some/path', approve: true }), true)
  const claim = (path: string, approveFor: string) => decideProjectTrust({ folder: path, agentDir, flag: projectTrustFlag({ approveFor }) })

  const own = project('claim-own')
  save(own, false)
  assert.deepEqual(claim(folder('claim-own', 'src'), own), { root: own, trusted: true, source: 'run' })

  const other = project('claim-other')
  const wrong = [own, base, join(other, 'src'), 'claim-3', '.', '', '--approve', 'no\0path', ...(process.platform === 'win32' ? [] : [join(base, 'CLAIM-3')])]
  for (const [index, value] of wrong.entries()) {
    const undecided = project(`claim-${index}`)
    assert.deepEqual(claim(undecided, value), { root: undecided, trusted: false, source: 'undecided' }, value)
    // The saved answer counts as if there was no flag.
    for (const trusted of [true, false]) {
      const saved = project(`claim-${index}-${trusted}`)
      save(saved, trusted)
      assert.deepEqual(claim(saved, value), { root: saved, trusted, source: 'saved' }, value)
    }
  }

  // The home folder is no project.
  assert.equal(claim(process.env.HOME!, process.env.HOME!).source, 'none')
})

test('the global setting "always" gives no trust and "never" stops the question', () => {
  const always = project('always')
  assert.deepEqual(decide(always, { defaultProjectTrust: 'always' }), { root: always, trusted: false, source: 'undecided' })
  const never = project('never')
  assert.deepEqual(decide(never, { defaultProjectTrust: 'never' }), { root: never, trusted: false, source: 'never' })
  const saved = project('never-saved')
  save(saved, true)
  assert.equal(decide(saved, { defaultProjectTrust: 'never' }).trusted, true)
})

test('saved answers that cannot be read give no trust and name the reason', () => {
  mkdirSync(agentDir, { recursive: true })
  const contents = ['not json', '', '[]', 'null', '{"/some/path": "yes"}', '{"/some/path": true']
  for (const [index, content] of contents.entries()) {
    const root = project(`unreadable-${index}`)
    writeFileSync(join(agentDir, 'trust.json'), content)
    const decision = decide(root)
    assert.equal(decision.trusted, false, content)
    assert.equal(decision.source, 'unreadable', content)
    assert.match(decision.error ?? '', /trust\.json/)
    assert.deepEqual(projectTrustChildArgs(root), [])
  }

  rmSync(join(agentDir, 'trust.json'))
  mkdirSync(join(agentDir, 'trust.json'))
  assert.equal(decide(project('unreadable-folder')).source, 'unreadable')
})

test('a link and its target have the same root', () => {
  const root = project('target')
  const link = join(base, 'link')
  symlinkSync(root, link, 'junction')
  assert.equal(projectTrustRoot(link), root)
  answerProjectTrust({ folder: link, shownRoot: root, trusted: true, saveIn: agentDir })
  assert.deepEqual(decide(root), { root, trusted: true, source: 'saved' })
})

test('the root is the folder whose .gsd GSD uses', () => {
  const repo = project('repo')
  const nested = folder('repo', 'pkg')
  folder('repo', 'pkg', '.gsd')
  const deep = folder('repo', 'pkg', 'src')
  const upper = project('upper')
  rmSync(join(upper, '.gsd'), { recursive: true })
  folder('upper', 'pkg', '.gsd')
  const lower = folder('upper', 'pkg', 'src', 'deep')
  const bare = folder('bare')
  const link = join(base, 'link-to-src')
  symlinkSync(deep, link, 'junction')
  const state = folder('home', '.gsd', 'projects', 'abc123')
  const external = project('external-state')
  rmSync(join(external, '.gsd'), { recursive: true })
  writeRepoMeta(state, { gitRoot: external })
  symlinkSync(state, join(external, '.gsd'), 'junction')
  const outside = join(state, 'worktrees', 'M002')
  git(external, 'worktree', 'add', outside, '-b', 'm2')

  const expected: Array<[folder: string, root: string]> = [
    [repo, repo],
    [nested, nested],
    [deep, repo],
    [link, repo],
    [lower, join(upper, 'pkg')],
    [bare, bare],
    [createWorktree(repo, 'M001').path, repo],
    [external, external],
    [outside, external],
  ]
  for (const [start, root] of expected) {
    assert.equal(projectTrustRoot(start), root, start)
    const state = join(root, '.gsd')
    assert.equal(gsdRoot(start), existsSync(state) ? realpathSync.native(state) : state, start)
  }
})

/** GSD uses the state of another project for `start`. The yes of that project must not count. */
function assertNoDecision(start: string, usedByGsd: string): void {
  _clearGsdRootCache()
  assert.equal(gsdRoot(start), usedByGsd, start)
  assert.equal(projectTrustRoot(start), null, start)
  assert.equal(decide(start, { flag: true }).source, 'none', start)
  assert.equal(isProjectTrusted(start), false, start)
  assert.deepEqual(projectTrustChildArgs(start), [], start)
}

test('Git settings and variables that lead GSD to another project give no yes', () => {
  const trusted = project('target')
  save(trusted, true)
  assert.equal(decide(trusted).trusted, true)
  const state = join(trusted, '.gsd')

  const configured = project('configured')
  rmSync(join(configured, '.gsd'), { recursive: true })
  git(configured, 'config', 'core.worktree', trusted)
  assertNoDecision(configured, state)

  const above = folder('target', 'vendor', 'above')
  git(above, 'init', '-b', 'main')
  git(above, 'config', 'core.worktree', trusted)
  assertNoDecision(above, state)

  const src = folder('other', 'src')
  git(join(base, 'other'), 'init', '-b', 'main')
  process.env.GIT_DIR = join(trusted, '.git')
  process.env.GIT_WORK_TREE = trusted
  assertNoDecision(src, state)

  // Here GSD keeps the state in the start folder, so the answer is for that folder.
  delete process.env.GIT_WORK_TREE
  _clearGsdRootCache()
  assert.equal(gsdRoot(src), join(src, '.gsd'))
  assert.equal(projectTrustRoot(src), src)
  delete process.env.GIT_DIR
  const inner = folder('target', 'pkg', 'src')
  process.env.GIT_CEILING_DIRECTORIES = [base, trusted, join(trusted, 'pkg')].join(delimiter)
  _clearGsdRootCache()
  assert.equal(gsdRoot(inner), join(inner, '.gsd'))
  assert.equal(projectTrustRoot(inner), inner)
  assert.equal(isProjectTrusted(inner), false)
})

test('a start without a project still takes a no', () => {
  const trusted = project('no-target')
  const start = project('no-start')
  rmSync(join(start, '.gsd'), { recursive: true })
  git(start, 'config', 'core.worktree', trusted)
  const other = project('no-child')
  assert.deepEqual(decide(start, { flag: false }), { root: start, trusted: false, source: 'run' })
  assert.equal(projectTrust(start)?.source, 'run')
  assert.equal(projectTrust(trusted), undefined)
  assert.deepEqual([start, other].map(projectTrustChildArgs), [['--no-approve'], ['--no-approve']])
  assert.equal(answerProjectTrust({ folder: start, shownRoot: start, trusted: true, saveIn: agentDir }), null)

  const never = join(base, 'never-made')
  assert.equal(decide(never, { defaultProjectTrust: 'never' }).source, 'never')
})

test('the lookup starts no program that the folder names', { skip: process.platform === 'win32' && 'needs a shell script' }, () => {
  const marker = join(base, 'started')
  const script = join(base, 'script.sh')
  writeFileSync(script, `#!/bin/sh\necho started >> '${marker}'\n`)
  chmodSync(script, 0o755)
  const root = project('programs')
  const worktree = createWorktree(root, 'M001').path
  for (const name of ['core.fsmonitor', 'core.pager', 'core.editor', 'core.sshCommand', 'credential.helper', 'alias.rev-parse', 'pager.rev-parse']) {
    git(root, 'config', name, script)
  }
  folder('programs', '.git', 'hooks')
  for (const hook of ['post-checkout', 'post-index-change', 'reference-transaction']) {
    symlinkSync(script, join(root, '.git', 'hooks', hook))
  }
  // Control: a plain `git status` leaves the marker.
  execFileSync('git', ['status'], { cwd: root, stdio: 'ignore' })
  assert.ok(existsSync(marker))
  rmSync(marker)

  for (const start of [root, folder('programs', 'src'), worktree]) {
    decide(start)
    projectTrustChildArgs(start)
  }
  assert.equal(existsSync(marker), false)
})

test('the lookup adds no Git command to those of gsdRoot', { skip: process.platform === 'win32' && 'needs a shell script' }, () => {
  const calls = join(base, 'calls')
  const root = project('calls-project')
  const start = folder('calls-project', 'src')
  const worktree = createWorktree(root, 'M001').path
  const real = execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim()
  const bin = folder('bin')
  writeFileSync(join(bin, 'git'), `#!/bin/sh\nprintf '%s|' "$PWD" "$@" >> '${calls}'\necho >> '${calls}'\nexec '${real}' "$@"\n`)
  chmodSync(join(bin, 'git'), 0o755)
  process.env.PATH = `${bin}${delimiter}${process.env.PATH}`
  const recorded = (run: () => void) => {
    _clearGsdRootCache()
    writeFileSync(calls, '')
    run()
    return readFileSync(calls, 'utf8').trim()
  }

  for (const [folder, expected] of [[start, `${start}|rev-parse|--show-toplevel|`], [root, ''], [worktree, '']]) {
    assert.equal(recorded(() => gsdRoot(folder)), expected)
    assert.equal(recorded(() => { decide(folder); projectTrustChildArgs(folder); isProjectTrusted(folder) }), expected)
  }
})

test('a repository inside a trusted project is its own project', () => {
  const root = project('outer')
  const inner = folder('outer', 'vendor', 'inner')
  git(inner, 'init', '-b', 'main')
  decide(root, { flag: true })
  assert.equal(projectTrustRoot(inner), inner)
  assert.equal(isProjectTrusted(join(root, 'vendor')), true)
  assert.equal(isProjectTrusted(inner), false)
})

test('a parent with .gsd does not count outside a repository or when it is the GSD home', () => {
  folder('plain', '.gsd')
  const inner = folder('plain', 'inner')
  assert.equal(projectTrustRoot(inner), inner)

  const home = join(base, 'home')
  git(home, 'init', '-b', 'main')
  const work = folder('home', 'work')
  assert.equal(projectTrustRoot(work), work)
  // GSD refuses to keep the state of a project in the home folder.
  assert.throws(() => gsdRoot(home), /global GSD home/)
  assert.equal(projectTrustRoot(home), null)
})

test('a worktree made by GSD counts as its project', () => {
  const root = project('with-worktree')
  const worktree = createWorktree(root, 'M001').path
  assert.ok(existsSync(join(worktree, '.git')))
  assert.equal(projectTrustRoot(worktree), root)

  mkdirSync(join(worktree, 'src'))
  save(root, true)
  assert.deepEqual(decide(join(worktree, 'src')), { root, trusted: true, source: 'saved' })
})

test('a worktree in the state folder of the user counts as its project', () => {
  const root = project('external')
  const state = folder('home', '.gsd', 'projects', 'abc123')
  const worktree = join(state, 'worktrees', 'M001')
  git(root, 'worktree', 'add', worktree, '-b', 'm1')
  // Without the link of the project, GSD uses a state folder that the project does not have.
  assert.equal(projectTrustRoot(worktree), null)
  rmSync(join(root, '.gsd'), { recursive: true })
  symlinkSync(state, join(root, '.gsd'), 'junction')
  assert.equal(projectTrustRoot(worktree), root)
})

for (const [answer, flag] of [['a saved yes', undefined], ['a yes for this run', true]] as const) {
  test(`a repository inside a worktree made by GSD is its own project (${answer})`, () => {
    const root = project('holds-worktree')
    const worktree = createWorktree(root, 'M001').path
    const vendor = join(worktree, 'vendor')
    const inner = join(vendor, 'e')
    mkdirSync(join(inner, '.gsd'), { recursive: true })
    writeFileSync(join(inner, '.gsd', 'settings.json'), '{}')
    git(inner, 'init', '-b', 'main')
    if (!flag) save(root, true)
    decide(root, { flag })

    assert.equal(isProjectTrusted(inner), false, 'no file of the inner repository is used')
    assert.deepEqual(projectTrustChildArgs(inner), [], 'a child there gets no yes')
    assert.equal(mayRunProjectCommands(inner), false, 'no check command runs there')
    // A plain folder of the worktree belongs to the project.
    assert.equal(isProjectTrusted(vendor), true)
    assert.deepEqual(projectTrustChildArgs(vendor), flag ? ['--approve-for', root] : [])
    assert.equal(mayRunProjectCommands(vendor), true)
    assert.equal(commandsDecision(vendor).root, root)

    // The same for a start in the inner repository.
    newProcess()
    assert.equal(decide(inner).trusted, false)
    assert.equal(mayRunProjectCommands(inner), false)
  })
}

test('another Git worktree of a trusted project needs its own answer', () => {
  const root = project('main-copy')
  const other = join(base, 'other-copy')
  git(root, 'worktree', 'add', other, '-b', 'other')
  decide(root, { flag: true })
  assert.equal(projectTrustRoot(other), other)
  assert.equal(isProjectTrusted(other), false)
})

test('a folder in a worktree place counts as the project only when the project lists it', () => {
  const root = project('owner')
  git(root, 'worktree', 'add', join(base, 'listed'), '-b', 'listed')
  const gitFile = readFileSync(join(base, 'listed', '.git'), 'utf8')

  const separate = folder('owner', '.gsd-worktrees', 'M001')
  git(separate, 'init', '-b', 'main')
  const copied = folder('copy', '.gsd', 'projects', 'abc123', 'worktrees', 'M001')
  writeFileSync(join(copied, '.git'), gitFile)
  const pointed = folder('pointed', '.gsd', 'projects', 'abc123', 'worktrees', 'M001')
  const ownGitDir = folder('pointed', 'git-dir')
  writeFileSync(join(pointed, '.git'), `gitdir: ${ownGitDir}\n`)
  writeFileSync(join(ownGitDir, 'commondir'), `${join(root, '.git')}\n`)
  writeFileSync(join(ownGitDir, 'gitdir'), `${join(pointed, '.git')}\n`)
  writeFileSync(join(ownGitDir, 'HEAD'), 'ref: refs/heads/main\n')

  decide(root, { flag: true })
  for (const path of [separate, copied, pointed]) {
    assert.notEqual(projectTrustRoot(path), root)
    assert.equal(isProjectTrusted(path), false)
    assert.deepEqual(projectTrustChildArgs(path), [])
  }
})

test('environment variables that name a trusted project give no trust', () => {
  const trusted = project('trusted')
  save(trusted, true)
  decide(trusted)
  const other = project('other')
  const place = folder('other', '.gsd-worktrees', 'M001')
  process.env.GSD_PROJECT_ROOT = trusted
  process.env.GSD_WORKTREE = trusted
  process.env.GSD_STATE_DIR = dirname(trusted)
  for (const path of [other, place]) {
    assert.notEqual(projectTrustRoot(path), trusted)
    assert.equal(decide(path).trusted, false)
    assert.equal(isProjectTrusted(path), false)
  }
})

test('an answer is kept for this run and saved only when asked', () => {
  const root = project('answer')
  assert.deepEqual(answerProjectTrust({ folder: root, shownRoot: root, trusted: true }), { root, trusted: true, source: 'run' })
  assert.equal(isProjectTrusted(root), true)
  assert.equal(new ProjectTrustStore(agentDir).get(root), null)

  answerProjectTrust({ folder: root, shownRoot: root, trusted: false, saveIn: agentDir })
  assert.equal(isProjectTrusted(root), false)
  assert.equal(new ProjectTrustStore(agentDir).get(root), false)
})

test('an answer goes only to the root that the question named', () => {
  const repo = project('moving')
  rmSync(join(repo, '.gsd'), { recursive: true })
  const start = folder('moving', 'pkg')
  const shown = decide(start)
  assert.equal(shown.root, start)

  // The first .gsd of the repository appears while the question is open, and GSD looks again.
  folder('moving', '.gsd')
  _clearGsdRootCache()
  for (const trusted of [true, false]) {
    assert.equal(answerProjectTrust({ folder: start, shownRoot: shown.root, trusted, saveIn: agentDir }), null)
  }
  assert.equal(existsSync(join(agentDir, 'trust.json')), false)
  assert.equal(isProjectTrusted(start), false)

  const again = decide(start)
  assert.deepEqual(again, { root: repo, trusted: false, source: 'undecided' })
  assert.equal(answerProjectTrust({ folder: start, shownRoot: again.root, trusted: true, saveIn: agentDir })?.trusted, true)
  assert.equal(isProjectTrusted(start), true)

  // When the new root has a saved answer, there is nothing to ask.
  rmSync(join(repo, '.gsd'), { recursive: true })
  const second = folder('moving', 'second')
  _clearGsdRootCache()
  assert.equal(decide(second).source, 'undecided')
  folder('moving', '.gsd')
  _clearGsdRootCache()
  assert.equal(answerProjectTrust({ folder: second, shownRoot: second, trusted: false }), null)
  assert.equal(decide(second).source, 'saved')
})

test('the first decision for a root stands until the user answers', () => {
  const root = project('first')
  save(root, true)
  const first = decide(root)
  assert.deepEqual(first, { root, trusted: true, source: 'saved' })

  // Another process saves a no.
  const store = pathToFileURL(resolve('node_modules/@gsd/pi-coding-agent/dist/index.js')).href
  const other = spawnSync(process.execPath, ['--input-type=module', '-e',
    `import { ProjectTrustStore } from ${JSON.stringify(store)}
new ProjectTrustStore(${JSON.stringify(agentDir)}).set(${JSON.stringify(root)}, false)`], { encoding: 'utf8' })
  assert.equal(other.status, 0, other.stderr)
  assert.equal(new ProjectTrustStore(agentDir).get(root), false)
  assert.equal(decide(root), first)
  assert.equal(decide(root, { flag: false }), first)
  assert.deepEqual(projectTrustChildArgs(root), [])

  answerProjectTrust({ folder: root, shownRoot: root, trusted: false })
  assert.deepEqual(decide(root, { flag: true }), { root, trusted: false, source: 'run' })
})

test('a lookup in a new home creates nothing', () => {
  const root = project('new-home')
  const list = () => (readdirSync(join(base, 'home'), { recursive: true }) as string[]).sort()
  const before = list()
  assert.equal(existsSync(agentDir), false)
  assert.equal(decide(root).source, 'undecided')
  assert.equal(isProjectTrusted(root), false)
  assert.deepEqual(list(), before)
})

test('a lookup reads the saved answers while another program holds the lock', () => {
  const root = project('locked')
  save(root, true)
  mkdirSync(join(agentDir, 'trust.json.lock'))
  assert.equal(decide(root).source, 'saved')
})

test('a saved answer is found again for every form of the agent folder', () => {
  const root = project('store')
  const module = pathToFileURL(resolve('src/resources/shared/project-trust.ts')).href
  const hooks = pathToFileURL(resolve('src/resources/extensions/gsd/tests/resolve-ts.mjs')).href
  const forms = ['~/alternate/agent', pathToFileURL(join(base, 'url', 'agent')).href, '~/alternate/../plain/agent']
  for (const [index, form] of forms.entries()) {
    const trusted = index % 2 === 1
    const other = spawnSync(process.execPath, ['--import', hooks, '--experimental-strip-types', '--input-type=module', '-e',
      `import { answerProjectTrust } from ${JSON.stringify(module)}
answerProjectTrust(${JSON.stringify({ folder: root, shownRoot: root, trusted, saveIn: form })})`], { encoding: 'utf8' })
    assert.equal(other.status, 0, other.stderr)
    ;(globalThis as { [key: symbol]: Map<string, unknown> | undefined })[Symbol.for('gsd.projectTrust')]?.clear()
    assert.deepEqual(decideProjectTrust({ folder: root, agentDir: form }), { root, trusted, source: 'saved' }, form)
  }
  assert.ok(existsSync(join(base, 'home', 'alternate', 'agent', 'trust.json')))
  assert.ok(existsSync(join(base, 'url', 'agent', 'trust.json')))

  const invalid = decideProjectTrust({ folder: project('invalid-store'), agentDir: 'file://%' })
  assert.equal(invalid.source, 'unreadable')
})

test('a project name that ends with a space keeps its worktrees', { skip: process.platform === 'win32' && 'Windows has no such names' }, () => {
  const root = project('name with end ')
  const worktree = createWorktree(root, 'M001').path
  const src = folder('name with end ', 'src')
  for (const start of [root, src, worktree]) assert.equal(projectTrustRoot(start), root)
  decide(root, { flag: true })
  assert.deepEqual(projectTrustChildArgs(worktree), ['--approve-for', root])

  // GSD drops the space and then looks further up. A folder outside the repository does not count.
  const outer = folder('outside', '.gsd')
  const inner = folder('outside', 'repo ', 'src')
  git(join(base, 'outside', 'repo '), 'init', '-b', 'main')
  assertNoDecision(inner, outer)
  folder('outside', 'repo', '.gsd')
  assertNoDecision(inner, join(base, 'outside', 'repo', '.gsd'))
})

test('a folder that does not exist has no decision', () => {
  const missing = join(base, 'missing')
  assert.deepEqual(decide(missing, { flag: true }), { root: missing, trusted: false, source: 'none' })
  assert.equal(projectTrustRoot(missing), null)
  assert.equal(answerProjectTrust({ folder: missing, shownRoot: missing, trusted: true }), null)
  decide(project('present'), { flag: true })
  assert.equal(projectTrust(missing)?.trusted, false)
  assert.equal(isProjectTrusted(missing), false)
  assert.deepEqual(projectTrustChildArgs(missing), [])
})

test('a child gets a yes for this run together with its root', () => {
  const root = project('sender')
  const worktree = createWorktree(root, 'M001').path
  const other = project('receiver')

  decide(root, { flag: true })
  assert.deepEqual(projectTrustChildArgs(root), ['--approve-for', root])
  assert.deepEqual(projectTrustChildArgs(worktree), ['--approve-for', root])
  assert.deepEqual(projectTrustChildArgs(other), [])

  // A child reads a saved yes itself. An answer only for this run is not on disk.
  save(other, true)
  decide(other)
  assert.deepEqual(projectTrustChildArgs(other), [])
  answerProjectTrust({ folder: other, shownRoot: other, trusted: true })
  assert.deepEqual(projectTrustChildArgs(other), ['--approve-for', other])
  answerProjectTrust({ folder: other, shownRoot: other, trusted: true, saveIn: agentDir })
  assert.deepEqual(projectTrustChildArgs(other), [])

  const undecided = project('undecided')
  decide(undecided)
  assert.deepEqual(projectTrustChildArgs(undecided), [])
  const never = project('no-question')
  decide(never, { defaultProjectTrust: 'never' })
  assert.deepEqual(projectTrustChildArgs(never), [])

  answerProjectTrust({ folder: root, shownRoot: root, trusted: false, saveIn: agentDir })
  assert.deepEqual(projectTrustChildArgs(worktree), ['--no-approve'])
})

test('a no goes to every child and a yes only to the same root', () => {
  const sender = project('no-sender')
  const other = project('no-other')
  const missing = join(base, 'missing')
  decide(sender, { flag: true })
  assert.deepEqual([sender, other, missing].map(projectTrustChildArgs), [['--approve-for', sender], [], []])

  answerProjectTrust({ folder: sender, shownRoot: sender, trusted: false, saveIn: agentDir })
  assert.deepEqual([sender, other, missing].map(projectTrustChildArgs), [['--no-approve'], ['--no-approve'], ['--no-approve']])

  // One process can serve several projects, each with its own saved answer.
  save(other, true)
  decide(other)
  assert.deepEqual([sender, other].map(projectTrustChildArgs), [['--no-approve'], []])
  answerProjectTrust({ folder: sender, shownRoot: sender, trusted: false })
  assert.deepEqual(projectTrustChildArgs(other), ['--no-approve'])
})

test('the worktree of an isolated subagent counts as the folder it copies', async (t) => {
  const root = project('isolated')
  writeFileSync(join(root, '.gsd', 'settings.json'), '{}')
  for (const path of [['pkg', '.gsd'], ['pkg', 'src']]) writeFileSync(join(folder('isolated', ...path), 'file.txt'), 'text\n')
  git(root, 'add', '--all', '--force')
  git(root, 'commit', '-m', 'second')
  process.chdir(root)
  const identity = { GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' }
  Object.assign(process.env, identity)
  t.after(() => { for (const name of Object.keys(identity)) delete process.env[name] })

  // A subagent can start in a subfolder; its worktree still holds the whole repository.
  for (const start of [root, join(root, 'pkg'), join(root, 'pkg', 'src')]) {
    const { workDir, cleanup } = await createWorktreeIsolation(start, 'task-1')
    assert.ok(workDir.startsWith(join(process.env.GSD_HOME!, 'wt')))
    assert.equal(projectTrustRoot(workDir), root)
    assert.equal(projectTrustRoot(join(workDir, 'pkg')), join(root, 'pkg'))
    assert.equal(projectTrustRoot(join(workDir, 'pkg', 'src')), root)
    // A folder that the project does not have is not a copy of the project.
    mkdirSync(join(workDir, 'new'))
    assert.notEqual(projectTrustRoot(join(workDir, 'new')), root)
    await cleanup()
  }

  // The yes for one folder of the repository does not reach the files of the rest of
  // the copy. No folder of it is an initialized project, so GSD runs commands in its root.
  const { workDir, cleanup } = await createWorktreeIsolation(join(root, 'pkg'), 'task-2')
  decide(join(root, 'pkg'), { flag: true })
  assert.deepEqual(projectTrustChildArgs(join(workDir, 'pkg')), ['--approve-for', join(root, 'pkg')])
  assert.deepEqual(projectTrustChildArgs(workDir), ['--approve-for', `commands:${root}`])
  assert.equal(isProjectTrusted(workDir), false)

  // A link in the project does not count as the folder at the same place in the copy.
  symlinkSync(project('link-target'), join(root, 'later'), 'junction')
  mkdirSync(join(workDir, 'later'))
  assert.equal(projectTrustRoot(join(workDir, 'later')), workDir)
  await cleanup()
})

test('a repository that only the copy of an isolated subagent has is its own project', { skip: process.platform === 'win32' && 'the folder names in the copy are too long for Git there' }, async (t) => {
  const root = project('isolated-inner')
  // As a submodule before `git submodule update --init`: a folder without files.
  const empty = folder('isolated-inner', 'vendor', 'only-in-copy')
  const both = folder('isolated-inner', 'vendor', 'both')
  git(both, 'init', '-b', 'main')
  save(root, true)
  save(both, true)
  process.chdir(root)
  const { workDir, cleanup } = await createWorktreeIsolation(root, 'task-1')
  t.after(cleanup)
  const copyOf = (path: string) => join(workDir, 'vendor', path)
  for (const name of ['only-in-copy', 'both']) {
    mkdirSync(copyOf(name), { recursive: true })
    git(copyOf(name), 'init', '-b', 'main')
  }
  decide(root)
  decide(both)

  assert.equal(projectTrustRoot(empty), root, 'in the project the folder is a plain folder')
  assert.equal(projectTrustRoot(copyOf('only-in-copy')), copyOf('only-in-copy'))
  assert.equal(isProjectTrusted(copyOf('only-in-copy')), false)
  assert.equal(mayRunProjectCommands(copyOf('only-in-copy')), false)
  // A repository that the project has too counts as the one in the project.
  assert.equal(projectTrustRoot(copyOf('both')), both)
  assert.equal(isProjectTrusted(copyOf('both')), true)
})

test('a folder in the place of an isolated subagent needs the record of the project', () => {
  const root = project('isolated-owner')
  git(root, 'worktree', 'add', join(base, 'recorded'), '-b', 'recorded')
  const place = (task: string) => folder('home', '.gsd', 'wt', encodeCwd(root), task)
  const separate = place('separate')
  git(separate, 'init', '-b', 'main')
  const copied = place('copied')
  writeFileSync(join(copied, '.git'), readFileSync(join(base, 'recorded', '.git')))
  for (const path of [place('plain'), separate, copied, folder('home', '.gsd', 'wt', '%%%', 'odd')]) {
    assert.equal(projectTrustRoot(path), path)
  }
})

test('every copy of the module in a process sees the same decision', async () => {
  const root = project('copies')
  save(root, false)
  decide(root, { flag: true })
  const copy = await import(`../resources/shared/project-trust.ts?copy=${Date.now()}`) as {
    decideProjectTrust: typeof decideProjectTrust
    isProjectTrusted: typeof isProjectTrusted
  }
  assert.notEqual(copy.isProjectTrusted, isProjectTrusted)
  assert.equal(copy.isProjectTrusted(root), true)
  assert.equal(copy.decideProjectTrust({ folder: root, agentDir }).source, 'run')
  assert.equal(isProjectTrusted(root), true)
})

test('a saved no holds after a change of letter case, a saved yes does not', () => {
  for (const [trusted, before, after] of [[false, 'BlueBox', 'bluebox'], [true, 'GreenBox', 'greenbox']] as const) {
    save(project(before), trusted)
    // A rename works in the same way on file systems with and without regard to letter case.
    renameSync(join(base, before), join(base, after))
    const root = realpathSync.native(join(base, after))
    assert.equal(root, join(base, after))
    // On Windows a saved yes counts in every letter case.
    const found = !trusted || process.platform === 'win32'
    assert.deepEqual(decide(root), { root, trusted: found && trusted, source: found ? 'saved' : 'undecided' })
  }
})

test('two folders that differ only in letter case share a no, not a yes', (t) => {
  project('Upper')
  if (existsSync(join(base, 'upper'))) return t.skip('this file system has only one such folder')
  save(join(base, 'Upper'), true)
  assert.equal(decide(project('upper')).source, 'undecided')

  save(project('Lower'), false)
  save(project('lower'), true)
  assert.deepEqual(decide(join(base, 'lower')), { root: join(base, 'lower'), trusted: false, source: 'saved' })
})

test('on Windows a saved path with other letter case is the same root', () => {
  const roots = [project('Letters'), project('Mixed'), project('Other')]
  mkdirSync(agentDir, { recursive: true })
  writeFileSync(join(agentDir, 'trust.json'), JSON.stringify({
    [roots[0].toLowerCase()]: true, [roots[1].toLowerCase()]: true, [roots[1].toUpperCase()]: false, [roots[2].toLowerCase()]: true,
  }))
  if (process.platform !== 'win32') assert.equal(decide(roots[2]).trusted, false)
  Object.defineProperty(process, 'platform', { ...originalPlatform, value: 'win32' })
  assert.deepEqual(decide(roots[0]), { root: roots[0], trusted: true, source: 'saved' })
  assert.deepEqual(decide(roots[1]), { root: roots[1], trusted: false, source: 'saved' })
})
