// `gsd -w` moves into a worktree before it makes the session. The session uses the
// settings file of the starting folder, its resources that of the worktree. Both
// follow the one answer for the project. The question names a project with only agents.
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test, type TestContext } from 'node:test'

const loader = resolve('dist', 'loader.js')
const onLinux = { skip: process.platform !== 'linux' && 'needs the terminal of the Linux program script' }

interface Start {
  cwd: string
  trusted: boolean
  settings: string
  skills: string[]
}

const session = (cwd: string, trusted: boolean): Start => trusted
  ? { cwd, trusted, settings: 'of-project high', skills: ['skill:project-skill'] }
  : { cwd, trusted, settings: 'of-user low', skills: [] }

function write(path: string, content: string | object): void {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content))
}

/** A repository with an answer. `start` runs gsd in `folder` of it and stops at the start of the session. */
function setup(t: TestContext, answer?: boolean, folder = '.') {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'gsd-worktree-trust-')))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }))
  const home = join(base, 'home')
  const agent = join(home, '.gsd', 'agent')
  const repository = join(base, 'repository')
  write(join(repository, 'src', 'file.txt'), 'text\n')
  write(join(repository, '.agents', 'skills', 'project-skill', 'SKILL.md'), '---\nname: project-skill\ndescription: Example\n---\n')
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: repository, stdio: 'pipe' })
  git('init', '-b', 'main')
  git('add', '.')
  git('commit', '-m', 'init')

  if (answer !== undefined) write(join(agent, 'trust.json'), { [repository]: answer })
  // This file is not in Git, so the worktree does not have it.
  write(join(repository, '.gsd', 'settings.json'), { defaultModel: 'of-project', defaultThinkingLevel: 'high' })
  // A saved local model keeps the setup wizard away. Nothing connects to it.
  write(join(agent, 'settings.json'), { defaultProvider: 'local', defaultModel: 'of-user', defaultThinkingLevel: 'low' })
  write(join(agent, 'models.json'), { providers: { local: {
    baseUrl: 'http://127.0.0.1:9/v1', api: 'openai-completions', apiKey: 'none',
    models: ['of-user', 'of-project'].map((id) => ({ id, name: id, reasoning: true, contextWindow: 1000, maxTokens: 100 })),
  } } })
  const report = join(base, 'report.json')
  const reporter = join(base, 'reporter.js')
  write(reporter, `import { writeFileSync } from "node:fs"
export default function (pi) {
  pi.on("session_start", (_event, ctx) => {
    writeFileSync(${JSON.stringify(report)}, JSON.stringify({
      cwd: process.cwd(), trusted: ctx.isProjectTrusted(), settings: ctx.model?.id + " " + pi.getThinkingLevel(),
      skills: pi.getCommands().map(({ name }) => name).filter((name) => /^skill:(project|listed)-/.test(name)).sort(),
    }))
    process.exit(0)
  })
}
`)
  const command = (...args: string[]) => ['-qfec', `stty cols 120 rows 40; ${[process.execPath, loader, '--extension', reporter, ...args].join(' ')}`, '/dev/null']
  const options = {
    cwd: join(repository, folder), timeout: 60_000, killSignal: 'SIGKILL' as const,
    env: {
      PATH: process.env.PATH, HOME: home, GSD_HOME: join(home, '.gsd'), GIT_CEILING_DIRECTORIES: base, TMPDIR: base,
      TERM: 'xterm-256color', PI_OFFLINE: '1', GSD_SKIP_RTK_INSTALL: '1', GSD_RTK_DISABLED: '1',
    },
  }
  return {
    worktree: join(repository, '.gsd-worktrees', 'sample'),
    agent,
    repository,
    git,
    start(...args: string[]): Start {
      rmSync(report, { force: true })
      const { stdout, stderr } = spawnSync('script', command('-w', 'sample', ...args), { ...options, encoding: 'utf8' })
      assert.ok(existsSync(report), `no session: ${stdout}${stderr}`)
      return JSON.parse(readFileSync(report, 'utf8'))
    },
    /** Start without -w, and type `keys` at the question about the project. Returns what the terminal showed. */
    async answer(keys: string): Promise<string> {
      const session = spawn('script', command(), { ...options, stdio: ['pipe', 'pipe', 'ignore'] })
      let shown = ''
      let typed = false
      session.stdout.on('data', (chunk) => {
        shown += chunk
        if (typed || !/Trust [^?]*\?[^]*No/.test(shown)) return
        typed = true
        session.stdin.write(keys)
      })
      await once(session, 'close')
      assert.ok(existsSync(report), shown)
      return shown
    },
  }
}

for (const [title, saved, flags, trusted] of [
  ['a saved yes', true, [], true], ['a saved no', false, [], false],
  ['--approve over a saved no', false, ['--approve'], true], ['--no-approve over a saved yes', true, ['--no-approve'], false],
] as const) {
  for (const folder of ['.', 'src']) {
    test(`gsd -w in ${folder} of the repository follows ${title}`, onLinux, (t) => {
      const { start, worktree } = setup(t, saved, folder)
      const expected = session(worktree, trusted)
      // Only the settings file of the folder itself counts, not that of its parent.
      if (folder === 'src') expected.settings = 'of-user low'
      assert.deepEqual(start(...flags), expected)
      // The second start resumes the worktree.
      assert.deepEqual(start(...flags), expected)
    })
  }
}

test('gsd -w: resources use the settings file of the worktree, the session that of the starting folder', onLinux, (t) => {
  const { start, worktree, repository, git } = setup(t, true)
  const settings = join(repository, '.gsd', 'settings.json')
  const changed = readFileSync(settings, 'utf8')
  write(join(repository, 'tools', 'listed-skill', 'SKILL.md'), '---\nname: listed-skill\ndescription: Example\n---\n')
  write(settings, { defaultModel: 'of-user', skills: ['../tools'] })
  git('add', '-f', 'tools', '.gsd/settings.json')
  git('commit', '-m', 'settings')
  write(settings, changed)
  assert.deepEqual(start(), { ...session(worktree, true), skills: ['skill:listed-skill', 'skill:project-skill'] })
})

for (const place of ['.gsd', '.pi']) {
  for (const folder of ['.', 'src']) {
    test(`the start in ${folder} asks about a project that brings only ${place}/agents`, onLinux, async (t) => {
      const { answer, repository, agent } = setup(t, undefined, folder)
      rmSync(join(repository, '.agents'), { recursive: true })
      rmSync(join(repository, '.gsd', 'settings.json'))
      write(join(repository, place, 'agents', 'local.md'), '---\nname: local\ndescription: Example\n---\n')
      // Two times up from "No" is "Yes, always".
      const shown = await answer('\x1b[A\x1b[A\r')
      assert.ok(shown.includes(`This project brings its own GSD files: ${place}/agents`), shown)
      assert.deepEqual(JSON.parse(readFileSync(join(agent, 'trust.json'), 'utf8')), { [repository]: true })
    })
  }
}
