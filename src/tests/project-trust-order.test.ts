import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { after, before, test } from 'node:test'

// gsdRoot() keeps its first answer for a folder. The decision about the project
// asks it too, so nobody may see from the answers which of the two came first.

interface Start { name: string; folder: string; home: string; env: Record<string, string> }
interface Answer { state: string; decision: { root: string; trusted: boolean; source: string } }

let base: string
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(GIT|GSD)_/.test(name)))

before(() => { base = realpathSync.native(mkdtempSync(join(tmpdir(), 'gsd-trust-order-'))) })
after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))

function make(...parts: string[]): string {
  const path = join(...parts)
  mkdirSync(path, { recursive: true })
  return path
}

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'protocol.file.allow=always', ...args], { cwd, stdio: 'ignore', env: cleanEnv })
}

function repository(...parts: string[]): string {
  const path = make(...parts)
  git(path, 'init', '-b', 'main')
  git(path, 'commit', '--allow-empty', '-m', 'first')
  return path
}

const link = (target: string, path: string) => symlinkSync(target, path, 'junction')

/** A yes for the start folder and each of its parents, and for the folder that must not count. */
function saveYes({ folder, home }: Start, end: string): void {
  const answers: Record<string, boolean> = { [join(end, 'target')]: true }
  for (let path = realpathSync.native(folder); path.startsWith(end); path = dirname(path)) answers[path] = true
  for (const name of ['repo', 'super', 'main']) answers[join(end, name)] = true
  writeFileSync(join(make(home, '.gsd', 'agent'), 'trust.json'), JSON.stringify(answers))
}

const imports = `
import { decideProjectTrust, projectTrustChildArgs, projectTrustFlag } from ${JSON.stringify(pathToFileURL(resolve('src/resources/shared/project-trust.ts')).href)}
import { gsdRoot } from ${JSON.stringify(pathToFileURL(resolve('src/resources/extensions/gsd/paths.ts')).href)}
`
const program = `
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
${imports}
const [file, first] = process.argv.slice(1)
const original = { ...process.env }
const answers = JSON.parse(readFileSync(file, 'utf8')).map(({ folder, home, env }) => {
  for (const name of Object.keys(process.env)) delete process.env[name]
  Object.assign(process.env, original, { HOME: home, USERPROFILE: home, GSD_HOME: join(home, '.gsd') }, env)
  const state = () => { try { return gsdRoot(folder) } catch { return 'refused' } }
  const decide = () => decideProjectTrust({ folder, agentDir: join(home, '.gsd', 'agent') })
  if (first === 'module') {
    const decision = decide()
    return { state: state(), decision }
  }
  const before = state()
  const decision = decide()
  // Without its answer GSD may refuse a linked .gsd, and use it after the yes.
  return { state: before === 'refused' || before === state() ? state() : 'changed', decision }
})
console.log(JSON.stringify(answers))
`

/** The output of `code` in a new process. */
async function runProcess<T>(code: string, args: string[], env = cleanEnv): Promise<T> {
  const hooks = pathToFileURL(resolve('src/resources/extensions/gsd/tests/resolve-ts.mjs')).href
  const { stdout } = await promisify(execFile)(process.execPath,
    ['--import', hooks, '--experimental-strip-types', '--input-type=module', '-e', code, '--', ...args],
    { env, maxBuffer: 16 * 1024 * 1024 })
  return JSON.parse(stdout) as T
}

/** The answers of a new process, in which each folder is asked for the first time. */
async function ask(starts: Start[], first: 'module' | 'resolver'): Promise<Answer[]> {
  const file = join(mkdtempSync(join(base, 'starts-')), 'starts.json')
  writeFileSync(file, JSON.stringify(starts))
  return runProcess<Answer[]>(program, [file, first])
}

/** The same answers in both orders. */
async function askBoth(starts: Start[]): Promise<Answer[]> {
  const [module, resolver] = await Promise.all([ask(starts, 'module'), ask(starts, 'resolver')])
  const different = starts.flatMap(({ name }, i) => {
    try {
      assert.deepEqual(module[i], resolver[i])
      return []
    } catch {
      return [{ name, moduleFirst: module[i], resolverFirst: resolver[i] }]
    }
  })
  assert.deepEqual(different, [])
  return resolver
}

test('a link to a GSD worktree keeps the preferences that GSD selects', async () => {
  const area = make(base, 'worktree-link')
  const repo = repository(area, 'repo')
  const worktree = join(repo, '.gsd-worktrees', 'M001')
  git(repo, 'worktree', 'add', worktree)
  writeFileSync(join(make(repo, '.gsd'), 'PREFERENCES.md'), 'repository')
  writeFileSync(join(make(worktree, '.gsd'), 'PREFERENCES.md'), 'worktree')
  link(worktree, join(area, 'shortcut'))
  const start = { name: 'link', folder: join(area, 'shortcut'), home: make(area, 'home'), env: { GIT_CEILING_DIRECTORIES: area } }
  saveYes(start, area)
  const [linked] = await askBoth([start])
  assert.equal(readFileSync(join(linked.state, 'PREFERENCES.md'), 'utf8'), 'worktree')
  assert.deepEqual(linked.decision, { root: worktree, trusted: true, source: 'saved' })

  // Without the link GSD uses the state of the repository.
  const [direct] = await askBoth([{ ...start, folder: worktree }])
  assert.equal(readFileSync(join(direct.state, 'PREFERENCES.md'), 'utf8'), 'repository')
  assert.deepEqual(direct.decision, { root: repo, trusted: true, source: 'saved' })
})

test('a linked project without .gsd finds its saved yes', async () => {
  const area = make(base, 'new-link')
  const repo = repository(area, 'repo')
  link(repo, join(area, 'shortcut'))
  const start = { name: 'link', folder: join(area, 'shortcut'), home: make(area, 'home'), env: { GIT_CEILING_DIRECTORIES: area } }
  saveYes(start, area)
  for (const folder of [start.folder, repo]) {
    const [{ decision }] = await askBoth([{ ...start, folder }])
    assert.deepEqual(decision, { root: repo, trusted: true, source: 'saved' })
  }
})

test('a yes for this run does not reach a project that appears in a subfolder later', async () => {
  const parent = `
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
${imports}
const [first, repo, agentDir, other] = process.argv.slice(1)
const folder = join(repo, 'pkg')
if (first === 'resolver') gsdRoot(folder)
decideProjectTrust({ folder: repo, agentDir, flag: true })
projectTrustChildArgs(folder)
// GSD and the module keep the answer that they have for this folder.
mkdirSync(join(folder, '.gsd'))
gsdRoot(folder)
console.log(JSON.stringify([folder, repo, join(repo, 'src'), other].map((child) => [child, projectTrustChildArgs(child)])))
`
  const child = `
${imports}
const [folder, agentDir, ...args] = process.argv.slice(1)
const at = args.indexOf('--approve-for')
const flag = projectTrustFlag({ approve: args.includes('--approve'), noApprove: args.includes('--no-approve'), approveFor: at < 0 ? undefined : args[at + 1] })
console.log(JSON.stringify(decideProjectTrust({ folder, agentDir, flag })))
`
  for (const first of ['module', 'resolver']) {
    const area = make(base, `later-${first}`)
    const home = make(area, 'home')
    const repo = repository(area, 'repo')
    const other = repository(area, 'other')
    for (const parts of [['.gsd'], ['pkg'], ['src']]) make(repo, ...parts)
    const env = { ...cleanEnv, HOME: home, USERPROFILE: home, GSD_HOME: join(home, '.gsd'), GIT_CEILING_DIRECTORIES: area }
    const agentDir = join(home, '.gsd', 'agent')
    const children = await runProcess<Array<[folder: string, args: string[]]>>(parent, [first, repo, agentDir, other], env)
    const decisions = await Promise.all(children.map(([folder, args]) => runProcess<Answer['decision']>(child, [folder, agentDir, ...args], env)))
    const yes = { root: repo, trusted: true, source: 'run' }
    const later = join(repo, 'pkg')
    assert.deepEqual(decisions, [
      { root: later, trusted: false, source: 'undecided' }, yes, yes, { root: other, trusted: false, source: 'undecided' },
    ], first)
  }
})

type Layout = [name: string, make: (area: string) => { folder: string; env?: Record<string, string> }]

function layouts(): Layout[] {
  const target = (area: string) => { const path = repository(area, 'target'); make(path, '.gsd'); return path }
  const kinds: Record<string, (area: string) => string> = {
    'no repository': (area) => make(area, 'repo'),
    'repository': (area) => repository(area, 'repo'),
    'submodule': (area) => { git(repository(area, 'super'), 'submodule', 'add', repository(area, 'source'), 'repo'); return join(area, 'super', 'repo') },
    'separate Git folder': (area) => { const path = make(area, 'repo'); git(path, 'init', '--separate-git-dir', join(area, 'git-dir')); return path },
    'linked worktree': (area) => { git(repository(area, 'main'), 'worktree', 'add', join(area, 'repo')); return join(area, 'repo') },
    'bare repository': (area) => { const path = make(area, 'repo'); git(path, 'init', '--bare'); return path },
    'empty .git in a repository': (area) => { const path = make(repository(area), 'repo'); make(path, '.git'); return path },
    'core.worktree elsewhere': (area) => { const path = repository(area, 'repo'); git(path, 'config', 'core.worktree', target(area)); return path },
    'core.worktree above': (area) => { const path = repository(area, 'repo'); git(path, 'config', 'core.worktree', area); return path },
    'repository in a repository': (area) => { repository(area); return repository(area, 'repo') },
    // Windows has no such names.
    ...(process.platform === 'win32' ? {} : { 'name with a space at the end': (area: string) => repository(area, 'repo ') }),
  }
  const places = [[], ['repo'], ['pkg'], ['repo', 'pkg'], ['area'], ['area', 'pkg']]
  const grid = Object.entries(kinds).flatMap(([kind, create]) => places.map((states): Layout => [`${kind}, .gsd in: ${states}`, (area) => {
    const repo = create(area)
    const folder = make(repo, 'pkg', 'src')
    for (const state of states) make({ area, repo, pkg: join(repo, 'pkg') }[state]!, '.gsd')
    return { folder }
  }]))

  const simple = (area: string) => { const repo = repository(area, 'repo'); make(repo, '.gsd'); return { repo, folder: make(repo, 'pkg', 'src') } }
  const worktree = (area: string, path = '.gsd-worktrees/M001') => { const { repo } = simple(area); git(repo, 'worktree', 'add', path); return { repo, folder: join(repo, path) } }
  const external = (area: string) => {
    const { repo, folder } = simple(area)
    const state = make(area, 'home', '.gsd', 'projects', 'abc')
    rmSync(join(repo, '.gsd'), { recursive: true })
    link(state, join(repo, '.gsd'))
    return { repo, folder, state }
  }
  return [
    ...grid,
    ['GIT_DIR', (area) => ({ folder: simple(area).folder, env: { GIT_DIR: join(target(area), '.git') } })],
    ['GIT_DIR and GIT_WORK_TREE', (area) => { const path = target(area); return { folder: simple(area).folder, env: { GIT_DIR: join(path, '.git'), GIT_WORK_TREE: path } } }],
    ['GIT_WORK_TREE', (area) => ({ folder: simple(area).folder, env: { GIT_WORK_TREE: target(area) } })],
    ['discovery ceiling at the repository', (area) => { const { repo, folder } = simple(area); return { folder, env: { GIT_CEILING_DIRECTORIES: repo } } }],
    ['discovery ceiling at a parent', (area) => { const { folder } = simple(area); return { folder, env: { GIT_CEILING_DIRECTORIES: dirname(folder) } } }],
    ['start in the repository folder', (area) => ({ folder: simple(area).repo })],
    ['start with its own .gsd', (area) => { const { folder } = simple(area); make(folder, '.gsd'); return { folder } }],
    ['link in the project', (area) => { const { repo, folder } = simple(area); link(folder, join(repo, 'inside')); return { folder: join(repo, 'inside') } }],
    ['.gsd of the start is a link', (area) => { const { folder } = simple(area); link(join(target(area), '.gsd'), join(folder, '.gsd')); return { folder } }],
    ['state in the GSD home', (area) => ({ folder: external(area).folder })],
    ['GSD worktree', (area) => ({ folder: worktree(area).folder })],
    ['GSD worktree with its own .gsd', (area) => { const { folder } = worktree(area); make(folder, '.gsd'); return { folder } }],
    ['folder in a GSD worktree', (area) => ({ folder: make(worktree(area).folder, 'a', 'b') })],
    ['old place of a GSD worktree', (area) => ({ folder: worktree(area, '.gsd/worktrees/M001').folder })],
    ['GSD worktree in the GSD home', (area) => { const { repo, state } = external(area); const folder = join(state, 'worktrees', 'M001'); git(repo, 'worktree', 'add', folder); return { folder } }],
    ['repository in the place of a GSD worktree', (area) => ({ folder: repository(simple(area).repo, '.gsd-worktrees', 'M001') })],
    ['GSD_PROJECT_ROOT of another project', (area) => ({ folder: worktree(area).folder, env: { GSD_PROJECT_ROOT: target(area) } })],
    ['GSD_PROJECT_ROOT of the project', (area) => { const { repo, folder } = worktree(area); return { folder, env: { GSD_PROJECT_ROOT: repo } } }],
    ['GSD_STATE_DIR', (area) => ({ folder: simple(area).folder, env: { GSD_STATE_DIR: make(area, 'state') } })],
    ['migration folder', (area) => ({ folder: make(simple(area).repo, '.gsd-migrate-stage-x', 'a') })],
    ['home folder is the repository', (area) => ({ folder: make(repository(area, 'home'), 'work') })],
    ['home folder', (area) => ({ folder: make(area, 'home') })],
  ]
}

test('the resolver and the decision give the same answers in both orders', async () => {
  const direct: Start[] = []
  const linked: Start[] = []
  const linkedParent: Start[] = []
  for (const [index, [name, create]] of layouts().entries()) {
    const area = make(base, 'layouts', String(index))
    const home = make(area, 'home')
    make(home, '.gsd')
    const { folder, env } = create(area)
    const start = { name, folder, home, env: { GIT_CEILING_DIRECTORIES: area, ...env } }
    saveYes(start, area)
    const links = make(base, 'links', String(index))
    link(folder, join(links, 'start'))
    link(area, join(links, 'area'))
    direct.push(start)
    linked.push({ ...start, folder: join(links, 'start') })
    linkedParent.push({ ...start, folder: folder.replace(area, join(links, 'area')) })
  }
  // One process keeps one answer for a folder and its links, so each spelling has its own.
  const answers = await Promise.all([direct, linked, linkedParent].map(askBoth))
  for (const { decision } of answers.flat()) assert.notEqual(decision.root.endsWith('target') && decision.trusted, true)
  assert.ok(answers.flat().filter(({ decision }) => decision.source === 'saved').length > 100)
})
