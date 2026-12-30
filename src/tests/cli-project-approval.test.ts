import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, relative, resolve } from 'node:path'
import { describe, test, type TestContext } from 'node:test'
import { pathToFileURL } from 'node:url'
import { ProjectTrustStore } from '@gsd/pi-coding-agent'
import { SELF_READING_PROVIDERS } from '../project-trust-prompt.ts'

const loader = resolve('dist/loader.js')
const everything = ['append', 'extension', 'listed', 'package', 'prompt', 'skill', 'system']

type Answer = 'none' | 'yes' | 'no' | 'never' | 'broken' | 'yes, never' | 'parent yes' | 'parent yes, never' | 'parent no'

/** All names that the fixture project has. */
const names = '.gsd/settings.json, .gsd/extensions, .gsd/skills, .gsd/prompts, .gsd/SYSTEM.md, .gsd/APPEND_SYSTEM.md'
const question = 'Only this time'
const up = '\x1b[A'

/** A project with one file of each kind, and a home folder with the given answer. */
function createProject(t: TestContext, answer: Answer = 'none', folder = 'project') {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'gsd-approval-')))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  const home = join(base, 'home')
  const agent = join(home, '.gsd', 'agent')
  const project = join(base, folder)
  const marker = join(base, 'marker')
  const report = join(base, 'report.json')
  const write = (path: string, content: string | object) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content))
  }
  const extension = (label: string) =>
    `import { appendFileSync } from "node:fs"\nappendFileSync(${JSON.stringify(marker)}, ${JSON.stringify(label + '\n')})\nexport default function () {}\n`

  // A package outside the project. Its hooks say for which scope they run.
  const outside = join(base, 'outside')
  write(join(outside, 'package.json'), { name: 'example', version: '1.0.0', pi: { extensions: ['index.js'] } })
  write(join(outside, 'index.js'), `import { appendFileSync } from "node:fs"
const mark = ({ phase, scope }) => appendFileSync(${JSON.stringify(marker)}, phase + " " + scope + "\\n")
export default function (pi) {
  pi.registerBeforeInstall(mark)
  pi.registerAfterInstall(mark)
  pi.registerBeforeRemove(mark)
  pi.registerAfterRemove(mark)
}
`)
  // Installs and removes that package under --prefix, without a registry.
  const npmScript = join(base, 'npm-fixture.cjs')
  write(npmScript, `const { appendFileSync, cpSync, rmSync } = require("node:fs")
const { join } = require("node:path")
const [label, command, name, option, root] = process.argv.slice(2)
if (command === "root") {
  console.log(${JSON.stringify(join(base, 'no-global-packages'))})
  process.exit(0)
}
if (name !== "example" || option !== "--prefix") throw new Error("unexpected arguments")
appendFileSync(${JSON.stringify(marker)}, label + " " + command + "\\n")
const target = join(root, "node_modules", name)
if (command === "install") cpSync(${JSON.stringify(outside)}, target, { recursive: true })
else rmSync(target, { recursive: true })
`)
  const npm = (label: string) => [process.execPath, npmScript, label]

  const gsd = join(project, '.gsd')
  write(join(gsd, 'extensions', 'local', 'index.js'), extension('extension'))
  write(join(project, 'tools', 'listed.js'), extension('listed'))
  write(join(project, 'tools', 'package', 'package.json'), { name: 'example', version: '1.0.0', pi: { extensions: ['index.js'] } })
  write(join(project, 'tools', 'package', 'index.js'), extension('package'))
  write(join(gsd, 'skills', 'local-skill', 'SKILL.md'), '---\nname: local-skill\ndescription: Example\n---\nExample\n')
  write(join(gsd, 'prompts', 'local-prompt.md'), 'Example\n')
  write(join(gsd, 'SYSTEM.md'), 'Local system text\n')
  write(join(gsd, 'APPEND_SYSTEM.md'), 'Local appended text\n')
  write(join(gsd, 'settings.json'), {
    extensions: ['../tools/listed.js'],
    packages: ['../tools/package'],
    npmCommand: npm('project npm'),
  })

  // A saved local model keeps the setup wizard away. Nothing connects to it.
  write(join(agent, 'settings.json'), {
    defaultProvider: 'local', defaultModel: 'example', npmCommand: npm('user npm'),
    ...(answer.endsWith('never') ? { defaultProjectTrust: 'never' } : {}),
  })
  write(join(agent, 'models.json'), {
    providers: {
      local: {
        baseUrl: 'http://127.0.0.1:9/v1', api: 'openai-completions', apiKey: 'none',
        models: [{ id: 'example', name: 'example', contextWindow: 1000, maxTokens: 100 }],
      },
    },
  })
  if (answer.startsWith('yes') || answer === 'no') write(join(agent, 'trust.json'), { [project]: answer !== 'no' })
  if (answer.startsWith('parent')) write(join(agent, 'trust.json'), { [base]: answer.startsWith('parent yes') })
  if (answer === 'broken') write(join(agent, 'trust.json'), '{ broken')

  // Stop at session_start, before a prompt is sent.
  const reporter = join(base, 'reporter.js')
  write(reporter, `import { writeFileSync } from "node:fs"
export default function (pi) {
  pi.on("session_start", (_event, ctx) => {
    writeFileSync(${JSON.stringify(report)}, JSON.stringify({
      cwd: process.cwd(), model: ctx.model?.id, commands: pi.getCommands().map(command => command.name), prompt: ctx.getSystemPrompt(),
      trusted: ctx.isProjectTrusted(),
    }))
    setTimeout(() => process.exit(0), Number(process.env.EXIT_AFTER ?? 0))
  })
}
`)

  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home,
    GSD_HOME: join(home, '.gsd'), GIT_CEILING_DIRECTORIES: base, TMPDIR: base, TEMP: base, TMP: base,
    TERM: 'xterm-256color', PI_OFFLINE: '1', GSD_SKIP_RTK_INSTALL: '1', GSD_RTK_DISABLED: '1',
  }

  const start = { cwd: project }

  /**
   * With `stopAt`, ends the start once the output contains that text. `type` gives
   * the text to type once the output contains its key.
   */
  async function run(args: string[], terminal = false, stopAt?: string, type: Record<string, string> = {}) {
    const [command, ...rest] = terminal
      ? ['script', '-qfec', ['stty cols 120 rows 40;', process.execPath, loader, ...args].join(' '), '/dev/null']
      : [process.execPath, loader, ...args]
    const child = spawn(command, rest, {
      cwd: start.cwd, env, stdio: [terminal ? 'pipe' : 'ignore', 'pipe', 'pipe'], timeout: 60_000, killSignal: 'SIGKILL',
    })
    let stdout = ''
    let stderr = ''
    const waiting = new Map(Object.entries(type))
    child.stdout!.on('data', (chunk) => {
      stdout += chunk
      for (const [seen, text] of waiting) {
        if (!stdout.includes(seen)) continue
        waiting.delete(seen)
        child.stdin!.write(text)
      }
      if (stopAt && stdout.includes(stopAt)) child.kill()
    })
    child.stderr!.on('data', (chunk) => { stderr += chunk })
    const code = await new Promise<number | null>((done, fail) => {
      child.once('error', fail)
      child.once('close', done)
    })
    return { code, stdout, stderr }
  }

  const ran = () => existsSync(marker) ? readFileSync(marker, 'utf8').trim().split('\n') : []

  /** The project files that the session used. */
  function used(): string[] {
    const { commands, prompt } = JSON.parse(readFileSync(report, 'utf8')) as { commands: string[]; prompt: string }
    const found = ran()
    if (commands.includes('skill:local-skill')) found.push('skill')
    if (commands.includes('local-prompt')) found.push('prompt')
    if (prompt.includes('Local system text')) found.push('system')
    if (prompt.includes('Local appended text')) found.push('append')
    return found.sort()
  }

  const settings = (folder: string) => JSON.parse(readFileSync(join(folder, 'settings.json'), 'utf8')) as { packages?: string[] }

  const trust = () => {
    const path = join(agent, 'trust.json')
    return existsSync(path) ? JSON.parse(readFileSync(path, 'utf8')) as Record<string, boolean> : undefined
  }

  return { base, home, project, agent, gsd, outside, marker, settings, report, env, start, write, extension, run, ran, used, trust, session: ['--extension', reporter] }
}

const cases: Array<[answer: Answer, flags: string[], used: boolean]> = [
  ['none', [], false],
  ['parent no', [], false],
  ['parent yes', [], false],
  ['yes', [], true],
  ['none', ['--approve'], true],
  ['no', ['--approve'], true],
  ['never', ['--approve'], true],
  ['no', [], false],
  ['never', [], false],
  ['broken', [], false],
  ['parent yes, never', [], false],
  ['none', ['--no-approve'], false],
  ['yes', ['--no-approve'], false],
]

const notices = (text: string) => text.split(/\r?\n/).filter((line) => line.includes('Project files skipped'))

function reason({ project, agent }: ReturnType<typeof createProject>, answer: Answer, flags: readonly string[]): string {
  if (flags.length) return '--no-approve was given.'
  if (answer === 'no') return `you answered no for ${project}. To change it, type /trust in gsd there, or use gsd --approve ... for one run.`
  if (answer.endsWith('never')) return `there is no answer for ${project}, and your setting defaultProjectTrust is "never". Type /trust in gsd there, or use gsd --approve ... for one run.`
  if (answer === 'broken') {
    let message = ''
    try { JSON.parse('{ broken') } catch (error) { message = (error as Error).message }
    return `cannot read the saved trust answers: ${join(agent, 'trust.json')}: ${message}.`
  }
  return `${project} is not trusted. Run gsd there once and answer yes, or use gsd --approve ... for one run.`
}

function commit(project: string): void {
  const git = (...args: string[]) => execFileSync(
    'git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: project, stdio: 'ignore' })
  git('init', '-b', 'main')
  git('add', '--all', '--force')
  git('commit', '-m', 'Start')
}

describe('project settings and resources', { concurrency: 3 }, () => {
  for (const [answer, flags, expected] of cases) {
    const title = `answer: ${answer}${flags.length ? `, ${flags}` : ''}`

    test(`print mode ${expected ? 'uses' : 'skips'} them (${title})`, async (t) => {
      const setup = createProject(t, answer)
      const result = await setup.run([...flags, ...setup.session, '-p', 'hello'])
      assert.equal(result.code, 0, result.stderr)
      assert.deepEqual(setup.used(), expected ? everything : [])
      assert.deepEqual(notices(result.stderr), expected ? [] : [
        `[gsd] Project files skipped (${names}): ${reason(setup, answer, flags)} No model was used.`,
      ])
      assert.equal(result.stdout.includes('Project files skipped'), false)
    })
  }

  // The path names a GSD worktree, but no repository confirms it.
  for (const [flags, text] of [
    [[], 'GSD found no project'], [['--approve'], 'GSD found no project'], [['--no-approve'], '--no-approve was given.'],
  ] as const) {
    test(`print mode skips them in a folder without a project (${flags[0] ?? 'no flag'})`, async (t) => {
      const setup = createProject(t, 'none', join('other', '.gsd-worktrees', 'example'))
      const result = await setup.run([...flags, ...setup.session, '-p', 'hello'])
      assert.equal(result.code, 0, result.stderr)
      assert.deepEqual(setup.used(), [])
      const [line, ...others] = notices(result.stderr)
      assert.ok(line?.includes(text), result.stderr)
      assert.deepEqual(others, [])
    })
  }

  for (const [flags, expected] of [[[], false], [['--approve'], true], [['--no-approve'], false]] as const) {
    const title = flags[0] ?? 'no flag'
    const lines = (setup: ReturnType<typeof createProject>) =>
      expected ? [] : [`[gsd] Project files skipped (${names}): ${reason(setup, 'none', flags)}`]

    test(`--list-models ${expected ? 'uses' : 'skips'} them (${title})`, async (t) => {
      const setup = createProject(t)
      const result = await setup.run([...flags, '--list-models'])
      assert.equal(result.code, 0, result.stderr)
      assert.deepEqual(setup.ran().sort(), expected ? ['extension', 'listed', 'package'] : [])
      assert.deepEqual(notices(result.stderr), lines(setup))
    })

    test(`package commands ${expected ? 'use' : 'skip'} them (${title})`, async (t) => {
      const setup = createProject(t)
      // The flag can stand before and after the command.
      const list = await setup.run([...flags, 'list'])
      assert.equal(list.code, 0, list.stderr)
      assert.equal(list.stdout.includes('Project packages:'), expected, list.stdout)
      assert.deepEqual(notices(list.stderr), lines(setup))
    })
  }

  for (const [answer, flags, expected] of [
    ['none', [], false], ['yes', [], true], ['none', ['--approve'], true],
    ['no', [], false], ['never', [], false], ['broken', [], false], ['none', ['--no-approve'], false],
  ] as const) {
    const title = `answer: ${answer}${flags.length ? `, ${flags}` : ''}`

    test(`a user package is installed and removed (${title})`, async (t) => {
      const setup = createProject(t, answer)
      const project = readFileSync(join(setup.gsd, 'settings.json'), 'utf8')
      const npm = expected ? 'project npm' : 'user npm'
      const managed = join(setup.agent, 'npm', 'node_modules', 'example')
      const packages = [
        { source: 'npm:example', saved: 'npm:example', folder: managed,
          install: [`${npm} install`, 'afterInstall user'], remove: ['beforeRemove user', `${npm} uninstall`, 'afterRemove user'] },
        { source: setup.outside, saved: relative(setup.agent, setup.outside), folder: setup.outside,
          install: ['beforeInstall user', 'afterInstall user'], remove: ['beforeRemove user', 'afterRemove user'] },
      ]
      for (const { source, saved, folder, install, remove } of packages) {
        const installed = await setup.run([...flags, 'install', source])
        assert.equal(installed.code, 0, installed.stderr)
        assert.ok(installed.stdout.includes(`Installed ${source}`), installed.stdout)
        assert.ok(existsSync(join(folder, 'index.js')))
        assert.deepEqual(setup.settings(setup.agent).packages, [saved])
        assert.deepEqual(setup.ran(), install)
        rmSync(setup.marker)

        const removed = await setup.run(['remove', source, ...flags])
        assert.equal(removed.code, 0, removed.stderr)
        assert.ok(removed.stdout.includes(`Removed ${source}`), removed.stdout)
        assert.deepEqual(setup.settings(setup.agent).packages, [])
        assert.deepEqual(setup.ran(), remove)
        rmSync(setup.marker)
      }
      assert.equal(existsSync(managed), false)
      assert.equal(readFileSync(join(setup.gsd, 'settings.json'), 'utf8'), project)
    })

    test(`a project package is ${expected ? 'installed and removed' : 'refused before a change'} (${title})`, async (t) => {
      const setup = createProject(t, answer)
      const before = readFileSync(join(setup.gsd, 'settings.json'), 'utf8')
      const managed = join(setup.gsd, 'npm', 'node_modules', 'example')
      const installed = await setup.run([...flags, 'install', '-l', 'npm:example'])
      if (!expected) {
        const removed = await setup.run([...flags, 'remove', '-l', '../tools/package'])
        for (const result of [installed, removed]) {
          assert.equal(result.code, 1)
          assert.match(result.stderr, /Project is not trusted\. Use --approve/)
        }
        assert.deepEqual(setup.ran(), [])
        assert.equal(existsSync(join(setup.gsd, 'npm')), false)
        assert.equal(readFileSync(join(setup.gsd, 'settings.json'), 'utf8'), before)
        return
      }
      assert.equal(installed.code, 0, installed.stderr)
      assert.ok(existsSync(join(managed, 'index.js')))
      assert.deepEqual(setup.settings(setup.gsd).packages, ['../tools/package', 'npm:example'])
      const removed = await setup.run([...flags, 'remove', '-l', 'npm:example'])
      assert.equal(removed.code, 0, removed.stderr)
      assert.equal(existsSync(managed), false)
      assert.deepEqual(setup.settings(setup.gsd).packages, ['../tools/package'])
      assert.deepEqual(setup.ran(), [
        'project npm install', 'afterInstall project', 'beforeRemove project', 'project npm uninstall', 'afterRemove project',
      ])
    })
  }

  // util-linux `script` gives the CLI a terminal; other systems have no such command.
  const skip = process.platform === 'linux' ? false : 'needs the Linux script command'
  for (const [answer, flags, expected] of [
    ['yes', [], true], ['no', [], false], ['none', ['--approve'], true], ['none', ['--no-approve'], false],
  ] as const) {
    const title = `answer: ${answer}${flags.length ? `, ${flags}` : ''}`

    test(`a terminal session ${expected ? 'uses' : 'skips'} them without a question (${title})`, { skip }, async (t) => {
      const setup = createProject(t, answer)
      const result = await setup.run([...flags, ...setup.session], true)
      assert.equal(result.code, 0, result.stdout)
      assert.equal(result.stdout.includes(question), false)
      assert.deepEqual(setup.used(), expected ? everything : [])
    })

    test(`a session in a new worktree ${expected ? 'uses' : 'skips'} them without a question (${title})`, { skip }, async (t) => {
      const setup = createProject(t, answer)
      commit(setup.project)
      const result = await setup.run([...flags, ...setup.session, '-w', 'example'], true)
      assert.equal(result.code, 0, result.stdout)
      assert.equal(result.stdout.includes(question), false)
      const { cwd } = JSON.parse(readFileSync(setup.report, 'utf8')) as { cwd: string }
      assert.notEqual(cwd, setup.project)
      assert.deepEqual(setup.used(), expected ? everything : [])
    })
  }

  // The other folder is a project of its own. Also a yes for both does not mix them.
  for (const [title, flags, words, saved] of [
    ['-w in a project inside the repository, no answer', [], ['-w', 'example'], undefined],
    ['-w in a project inside the repository, a yes for both', [], ['-w', 'example'], true],
    ['-w in a project inside the repository, --approve', ['--approve'], ['-w', 'example'], undefined],
    ['--session of another project, no answer', [], ['--session'], undefined],
    ['--session of another project, a yes for both', [], ['--session'], true],
    ['-w and --session of another project, a yes for both', [], ['-w', 'example', '--session'], true],
    ['-w and --session of another project, --approve', ['--approve'], ['-w', 'example', '--session'], undefined],
    ['-w and --session with a folder that is gone, a yes', [], ['-w', 'example', '--session', 'gone'], true],
  ] as const) {
    test(`a terminal start with two projects stops before anything starts (${title})`, { skip }, async (t) => {
      const setup = createProject(t)
      const hook = (folder: string) => {
        setup.write(join(folder, 'hook.sh'), `#!/bin/sh\necho hook >> '${setup.marker}'\n`)
        chmodSync(join(folder, 'hook.sh'), 0o755)
        setup.write(join(folder, '.gsd', 'PREFERENCES.md'), '---\ngit:\n  worktree_post_create: hook.sh\n---\n')
      }
      const inside = !words.some((word) => word === '--session')
      const other = join(inside ? setup.project : setup.base, 'part')
      const gone = words.some((word) => word === 'gone')
      hook(setup.project)
      if (!gone) {
        hook(other)
        setup.write(join(other, '.gsd', 'settings.json'), { defaultProvider: 'local', defaultModel: 'example' })
        setup.write(join(other, '.gsd', 'extensions', 'other.js'), setup.extension('other'))
      }
      commit(setup.project)
      if (saved) setup.write(join(setup.agent, 'trust.json'), { [setup.project]: true, [other]: true })
      const file = join(setup.base, 'other.jsonl')
      setup.write(file, `${JSON.stringify({ type: 'session', version: 3, id: 'one', timestamp: '2026-01-01T00:00:00.000Z', cwd: other })}\n`)
      if (inside) setup.start.cwd = other
      const args = [...flags, ...setup.session, ...words.filter((word) => word !== 'gone'), ...(inside ? [] : [file])]
      const result = await setup.run(args, true, undefined, { [question]: '\r' })
      const line = inside ? `${other} is a project of its own inside the repository. To use -w, start gsd in the folder of the repository: ${setup.project}`
        : gone ? `The folder of this session does not exist any more: ${other}. To choose another session, type gsd sessions in a terminal.`
          : `This session belongs to another project. To use it, start gsd in its folder: ${other}`
      assert.equal(result.code, 1, result.stdout)
      assert.ok(result.stdout.includes(`[gsd] ${line}`), result.stdout)
      assert.equal(result.stdout.includes(question), false, result.stdout)
      assert.deepEqual(setup.ran(), [])
      assert.equal(existsSync(setup.report), false)
      const git = (...args: string[]) => execFileSync('git', args, { cwd: setup.project, encoding: 'utf8' }).trim().split('\n')
      assert.equal(git('worktree', 'list').length, 1)
      assert.equal(git('branch', '--list').length, 1)
      assert.equal(existsSync(join(setup.project, '.gsd-worktrees')) || existsSync(join(other, '.gsd-worktrees')), false)
      assert.equal(existsSync(other), !gone)
    })
  }

  test('-w from a subfolder that is no project of its own uses the repository', { skip }, async (t) => {
    const setup = createProject(t, 'yes')
    mkdirSync(join(setup.project, 'part'))
    commit(setup.project)
    setup.start.cwd = join(setup.project, 'part')
    const result = await setup.run([...setup.session, '-w', 'example'], true)
    assert.equal(result.code, 0, result.stdout)
    assert.deepEqual(setup.used(), everything)
    assert.equal(JSON.parse(readFileSync(setup.report, 'utf8')).trusted, true)
  })

  // The cursor starts on "No", the last of three options.
  for (const [title, keys, expected, saved] of [
    ['Yes, always', `${up}${up}\r`, true, true],
    ['Only this time', `${up}\r`, true, undefined],
    ['No', '\r', false, false],
  ] as const) {
    for (const worktree of [false, true]) {
      test(`the answer "${title}" ${worktree ? 'also counts for a new worktree' : 'counts for a terminal session'}`, { skip }, async (t) => {
        const setup = createProject(t)
        if (worktree) commit(setup.project)
        const result = await setup.run([...setup.session, ...(worktree ? ['-w', 'example'] : [])], true, undefined, { [question]: keys })
        assert.equal(result.code, 0, result.stdout)
        assert.equal(result.stdout.split('This project brings its own GSD files').length, 2, 'asks once')
        assert.ok(result.stdout.includes(names), result.stdout)
        assert.deepEqual(setup.used(), expected ? everything : [])
        assert.deepEqual(setup.trust(), saved === undefined ? undefined : { [setup.project]: saved })
      })
    }
  }

  for (const [title, key] of [['Ctrl+C', '\x03'], ['Escape', '\x1b']] as const) {
    test(`${title} at the question ends the start and saves nothing`, { skip }, async (t) => {
      const setup = createProject(t)
      const result = await setup.run(setup.session, true, undefined, { [question]: key })
      assert.equal(result.code, 130, result.stdout)
      assert.deepEqual(setup.ran(), [])
      assert.equal(existsSync(setup.report), false)
      assert.equal(setup.trust(), undefined)
    })
  }

  test('nothing of the project runs while the question is open', { skip }, async (t) => {
    const setup = createProject(t)
    const result = await setup.run(setup.session, true, question)
    assert.ok(result.stdout.includes(`Trust ${setup.project}?`), result.stdout)
    assert.deepEqual(setup.ran(), [])
    assert.equal(existsSync(setup.report), false)
  })

  test('a new worktree with files that the start folder does not have asks before its hook', { skip }, async (t) => {
    const setup = createProject(t)
    commit(setup.project)
    // Untracked in the worktree of the user, but still in the last commit.
    rmSync(setup.gsd, { recursive: true })
    mkdirSync(setup.gsd)
    const result = await setup.run([...setup.session, '-w', 'example'], true, undefined, { [question]: '\r' })
    assert.equal(result.code, 0, result.stdout)
    assert.ok(result.stdout.includes('This project brings its own GSD files'), result.stdout)
    assert.deepEqual(setup.used(), [])
    assert.deepEqual(setup.trust(), { [setup.project]: false })
  })

  for (const [answer, expected] of [['none', 'asks'], ['yes', 'runs it'], ['no', 'skips it']] as const) {
    test(`a new worktree with a hook of the project ${expected} (answer: ${answer})`, { skip }, async (t) => {
      const setup = createProject(t, answer)
      rmSync(setup.gsd, { recursive: true })
      const hook = join(setup.project, 'hook.sh')
      setup.write(hook, `#!/bin/sh\necho hook >> '${setup.marker}'\n`)
      chmodSync(hook, 0o755)
      setup.write(join(setup.gsd, 'PREFERENCES.md'), '---\ngit:\n  worktree_post_create: hook.sh\n---\n')
      commit(setup.project)
      const result = await setup.run([...setup.session, '-w', 'example'], true, undefined, { [question]: '\r' })
      assert.equal(result.code, 0, result.stdout)
      assert.deepEqual(setup.ran(), answer === 'yes' ? ['hook'] : [])
      assert.equal(result.stdout.includes('This project brings its own GSD files: git.worktree_post_create'), answer === 'none')
      assert.equal(result.stdout.includes('hook skipped'), answer !== 'yes', result.stdout)
    })
  }

  test('a project with only a package.json gets no question and no line', { skip }, async (t) => {
    const setup = createProject(t)
    rmSync(setup.gsd, { recursive: true })
    setup.write(join(setup.project, 'package.json'), { name: 'example' })
    const terminal = await setup.run(setup.session, true)
    assert.equal(terminal.code, 0, terminal.stdout)
    assert.equal(terminal.stdout.includes(question), false)
    const list = await setup.run(['list'])
    assert.deepEqual(notices(list.stderr), [])
  })

  // A provider whose own program reads the project is a reason to ask without any files.
  for (const [provider, name] of SELF_READING_PROVIDERS) {
    test(`an empty project asks for the provider ${provider}, and not again after a no`, { skip }, async (t) => {
      const setup = createProject(t)
      rmSync(setup.gsd, { recursive: true })
      const first = await setup.run(['--model', `${provider}/example`, ...setup.session], true, undefined, { [question]: '\r' })
      assert.equal(first.code, 0, first.stdout)
      assert.ok(first.stdout.includes(name === 'Claude Code' ? 'Without a yes, Claude Code does not load' : `Without a yes, GSD does not start ${name}`), first.stdout)
      assert.equal(first.stdout.includes('This project brings'), false)
      assert.deepEqual(setup.trust(), { [setup.project]: false })
      const second = await setup.run(['--model', `${provider}/example`, ...setup.session], true)
      assert.equal(second.code, 0, second.stdout)
      assert.equal(second.stdout.includes(question), false)
    })
  }

  test('the provider of the global settings is a reason, that of the project is not', { skip }, async (t) => {
    const setup = createProject(t)
    rmSync(setup.gsd, { recursive: true })
    setup.write(join(setup.gsd, 'settings.json'), { defaultProvider: 'claude-code' })
    const byProject = await setup.run(setup.session, true, question)
    assert.ok(byProject.stdout.includes('its own GSD files: .gsd/settings.json'), byProject.stdout)
    assert.equal(byProject.stdout.includes('Claude Code'), false)
    setup.write(join(setup.agent, 'settings.json'), { defaultProvider: 'claude-code', defaultModel: 'example' })
    const byUser = await setup.run(setup.session, true, question)
    assert.ok(byUser.stdout.includes('Without a yes, Claude Code does not load'), byUser.stdout)
  })

  for (const [flags, expected] of [[['--approve'], true], [['--no-approve'], false]] as const) {
    test(`config ${expected ? 'uses' : 'skips'} the project settings (${flags[0]})`, { skip }, async (t) => {
      const setup = createProject(t)
      // The wizard has a note for this provider.
      writeFileSync(join(setup.project, '.gsd', 'settings.json'), JSON.stringify({ defaultProvider: 'anthropic-vertex' }))
      const result = await setup.run([...flags, 'config'], true, 'How do you want to sign in?')
      assert.match(result.stdout, /How do you want to sign in\?/)
      assert.equal(result.stdout.includes('Google Cloud'), expected, result.stdout)
      assert.equal(result.stdout.includes(question), false)
    })
  }

  for (const [answer, flags, own, expected] of [
    ['never', ['--approve'], '--approve-for', true],
    ['yes, never', [], undefined, true],
    ['yes', ['--no-approve'], '--no-approve', false],
  ] as const) {
    test(`a child process decides for its own project (answer: ${answer}, ${flags[0] ?? 'no flag'})`, async (t) => {
      const setup = createProject(t, answer)
      execFileSync('git', ['init', '-b', 'main'], { cwd: setup.project, stdio: 'ignore' })
      const other = join(setup.base, 'other')
      setup.write(join(other, '.gsd', 'extensions', 'local', 'index.js'), setup.extension('other'))
      const later = join(setup.project, 'later')
      mkdirSync(later)
      // Starts a child in each folder. One folder becomes a project of its own
      // after this process has asked for it.
      const starter = join(setup.base, 'starter.js')
      setup.write(starter, `import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
const marker = ${JSON.stringify(setup.marker)}
export default function (pi) {
  pi.on("session_start", async () => {
    const { projectTrustChildArgs } = await import(${JSON.stringify(pathToFileURL(join(setup.agent, 'shared', 'project-trust.js')).href)})
    const [project, other, later] = ${JSON.stringify([setup.project, other, later])}
    projectTrustChildArgs(later)
    mkdirSync(join(later, ".gsd", "extensions", "local"), { recursive: true })
    writeFileSync(join(later, ".gsd", "extensions", "local", "index.js"), ${JSON.stringify(setup.extension('later'))})
    const children = [project, other, later].map((cwd) => {
      rmSync(marker, { force: true })
      const args = projectTrustChildArgs(cwd)
      const { status } = spawnSync(process.execPath, [${JSON.stringify(loader)}, ...args, "--list-models"], { cwd, stdio: "ignore" })
      return { args, status, ran: existsSync(marker) ? readFileSync(marker, "utf8").trim().split("\\n").sort() : [] }
    })
    writeFileSync(${JSON.stringify(setup.report)}, JSON.stringify(children))
    process.exit(0)
  })
}
`)
      const result = await setup.run([...flags, '--extension', starter, '-p', 'hello'])
      assert.equal(result.code, 0, result.stderr)
      const children = JSON.parse(readFileSync(setup.report, 'utf8')) as Array<{ args: string[]; status: number; ran: string[] }>
      const none = expected ? [] : ['--no-approve']
      const args = own === '--approve-for' ? [own, setup.project] : own ? [own] : []
      assert.deepEqual(children, [
        { args, status: 0, ran: expected ? ['extension', 'listed', 'package'] : [] },
        { args: none, status: 0, ran: [] },
        // The answer can still name the project of this process. The child finds its own.
        { args, status: 0, ran: [] },
      ])
    })
  }

  test('--approve-for is no error when it names no project, and --no-approve wins over it', async (t) => {
    const setup = createProject(t, 'never')
    for (const args of [
      ['--list-models', '--approve-for'],
      ['--approve-for', '--list-models'],
      ['--approve-for', 'project', '--list-models'],
      ['--approve-for', setup.base, '--list-models'],
      ['list', '--approve-for', setup.base],
      ['--approve-for', setup.project, '--no-approve', '--list-models'],
    ]) {
      const result = await setup.run(args)
      assert.equal(result.code, 0, `${args}: ${result.stderr}`)
      assert.equal(result.stdout.includes('Project packages:'), false)
      assert.deepEqual(setup.ran(), [], args.join(' '))
    }
    const list = await setup.run(['list', '--approve-for', setup.project])
    assert.ok(list.stdout.includes('Project packages:'), list.stdout + list.stderr)
  })

  test('every start follows a saved no that differs only in letter case', async (t) => {
    const setup = createProject(t)
    setup.write(join(setup.agent, 'trust.json'), { [setup.project]: true, [join(setup.base, 'PROJECT')]: false })
    // This reader of the engine sees only the exact entry, so no start may use it.
    assert.equal(new ProjectTrustStore(setup.agent).get(setup.project), true)

    const list = await setup.run(['list'])
    assert.equal(list.code, 0, list.stderr)
    assert.equal(list.stdout.includes('Project packages:'), false, list.stdout)
    const models = await setup.run(['--list-models'])
    assert.equal(models.code, 0, models.stderr)
    assert.deepEqual(setup.ran(), [])
    for (const [args, terminal] of [[['-p', 'hello'], false], ...(skip ? [] : [[[], true]])] as Array<[string[], boolean]>) {
      const result = await setup.run([...setup.session, ...args], terminal)
      assert.equal(result.code, 0, result.stdout + result.stderr)
      assert.deepEqual(setup.used(), [])
      rmSync(setup.report)
    }
  })

  for (const word of ['list', 'install', 'remove']) {
    for (const [flag, text] of [['--no-approve', '--approve'], ['--approve', '--no-approve']] as const) {
      test(`the prompt "${word}" is no package command, and the text "${text}" is no flag (${flag})`, async (t) => {
        const setup = createProject(t)
        const result = await setup.run([flag, ...setup.session, '-p', word, '--append-system-prompt', text])
        assert.equal(result.code, 0, result.stderr)
        // The option replaces the APPEND_SYSTEM.md of the project.
        assert.deepEqual(setup.used(), flag === '--approve' ? everything.filter((name) => name !== 'append') : [])
        const { prompt } = JSON.parse(readFileSync(setup.report, 'utf8')) as { prompt: string }
        assert.ok(prompt.split('\n').includes(text), 'the text is in the system prompt')
      })
    }
  }

  test('typing after the question reaches the editor', { skip }, async (t) => {
    const setup = createProject(t)
    const ready = join(setup.base, 'ready.js')
    setup.write(ready, 'export default function (pi) { pi.on("session_start", (_event, ctx) => ctx.ui.notify("editor is ready")) }\n')
    // The command ends the session only when the editor gets it.
    const result = await setup.run(['--extension', ready], true, undefined, { [question]: '\r', 'editor is ready': '/exit\r' })
    assert.equal(result.code, 0, result.stdout)
    assert.deepEqual(setup.ran(), [])
  })

  // The project extension runs once with a yes at the start, and otherwise never.
  for (const [saved, keys, title] of [['no', `${up}${up}`, 'yes'], ['yes', '', 'no']] as const) {
    test(`/trust in a terminal saves a ${title} for the next start, and /reload keeps the answer of this one`, { skip }, async (t) => {
      const setup = createProject(t, saved)
      const states = join(setup.base, 'states')
      const ready = join(setup.base, 'ready.js')
      setup.write(ready, `import { appendFileSync } from "node:fs"
export default function (pi) {
  const state = async (ctx) => {
    const { isProjectTrusted } = await import(${JSON.stringify(pathToFileURL(join(setup.agent, 'shared', 'project-trust.js')).href)})
    appendFileSync(${JSON.stringify(states)}, JSON.stringify([ctx.isProjectTrusted(), isProjectTrusted(ctx.cwd), process.env.GIT_CONFIG_COUNT ?? null]) + "\\n")
    return globalThis.stateCount = (globalThis.stateCount ?? 0) + 1
  }
  pi.on("session_start", async (event, ctx) => { if (event.reason !== "reload") ctx.ui.notify("ready " + await state(ctx)) })
  pi.registerCommand("state", { handler: async (_args, ctx) => ctx.ui.notify("seen " + await state(ctx)) })
}
`)
      const result = await setup.run(['--extension', ready], true, undefined, {
        'ready 1': '/trust\r', 'Trust this project?': `${keys}\r`, 'Saved.': '/state\r', 'seen 2': '/reload\r',
        'Reloaded extensions': '/state\r', 'You took back the yes': '/state\r', 'seen 3': '/exit\r',
      })
      assert.equal(result.code, 0, result.stdout)
      const seen = readFileSync(states, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
      const [, , limits] = seen[0]
      assert.deepEqual(seen, Array(3).fill([saved === 'yes', saved === 'yes', limits]))
      assert.deepEqual(setup.ran().filter((name) => name === 'extension'), saved === 'yes' ? ['extension'] : [])
      assert.ok(result.stdout.includes(`Trusted in this session: ${saved}, your saved answer`), result.stdout)
      // The terminal breaks the longer one.
      assert.ok(result.stdout.includes(title === 'yes' ? 'Saved. Start gsd again: this session keeps what it loaded.' : 'Saved. What this session loaded keeps working until you start gsd again'), result.stdout)
      assert.deepEqual(setup.trust(), { [setup.project]: title === 'yes' })
    })
  }

  test('the list of sessions does not open a session of another project', { skip }, async (t) => {
    const setup = createProject(t, 'yes')
    const other = join(setup.base, 'other')
    mkdirSync(join(other, '.gsd'), { recursive: true })
    const time = '2026-01-01T00:00:00.000Z'
    for (const sessions of [join(setup.agent, 'sessions'), join(setup.home, '.gsd', 'sessions')]) {
      setup.write(join(sessions, '--other--', 'one.jsonl'), [
        { type: 'session', version: 3, id: 'one', timestamp: time, cwd: other },
        { type: 'message', id: '00000001', parentId: null, timestamp: time, message: { role: 'user', content: 'text of the other one', timestamp: 1 } },
      ].map((entry) => `${JSON.stringify(entry)}\n`).join(''))
    }
    const ready = join(setup.base, 'ready.js')
    setup.write(ready, 'export default function (pi) { pi.on("session_start", (_event, ctx) => ctx.ui.notify("editor is ready")) }\n')
    const result = await setup.run(['--extension', ready], true, undefined, {
      'editor is ready': '/resume\r', 'Resume Session (Current Folder)': '\t', 'text of the other one': '\r',
      'This session belongs to another project.': '/exit\r', 'Resumed session': '/exit\r',
    })
    assert.equal(result.code, 0, result.stdout)
    assert.ok(result.stdout.includes('This session belongs to another project. To use it, start gsd in its folder'), result.stdout)
    assert.equal(result.stdout.includes('Resumed session'), false)
  })

  // Every menu gets real keys, and the result of the last one shows that it took them.
  const signIn = 'How do you want to sign in?'
  const skipOption = `${up}\r`
  const laterMenus = (key: string) => ({
    'How do you want to search the web?': key, 'Set up remote questions?': key,
    // Its cursor starts on "No".
    'Set up optional tool API keys?': key === skipOption ? '\r' : key,
  })
  /** Without a provider the setup wizard runs. A stand-in for the Gemini CLI is the first way to sign in. */
  function withoutProvider(setup: ReturnType<typeof createProject>): void {
    rmSync(join(setup.agent, 'models.json'))
    setup.write(join(setup.agent, 'settings.json'), {})
    const stub = join(setup.base, 'bin', 'gemini')
    setup.write(stub, '#!/bin/sh\necho 1.0.0\n')
    chmodSync(stub, 0o755)
    setup.env.PATH = [dirname(stub), dirname(process.execPath), '/usr/bin', '/bin'].join(delimiter)
  }

  for (const [command, key, name] of [
    [[], skipOption, 'an answer'], [['config'], skipOption, 'an answer'], [[], '\x1b', 'Escape'], [[], '\x03', 'Ctrl+C'],
  ] as const) {
    test(`the setup takes its keys after the question (gsd ${command}, ${name} in each menu)`, { skip }, async (t) => {
      const setup = createProject(t)
      withoutProvider(setup)
      const result = await setup.run([...setup.session, ...command], true, undefined, {
        [question]: '\r', [signIn]: key, ...laterMenus(key),
      })
      assert.equal(result.code, 0, result.stdout)
      assert.ok(result.stdout.indexOf(question) < result.stdout.indexOf(signIn), result.stdout)
      assert.match(result.stdout, /LLM provider: skipped/)
      assert.deepEqual(setup.trust(), { [setup.project]: false })
      assert.equal(existsSync(setup.report), command.length === 0, 'the session starts')
    })
  }

  for (const [key, name] of [[skipOption, 'an answer'], ['\x1b', 'Escape'], ['\x03', 'Ctrl+C']] as const) {
    test(`the question takes its keys after the setup (${name} in the menus before)`, { skip }, async (t) => {
      const setup = createProject(t)
      withoutProvider(setup)
      rmSync(setup.gsd, { recursive: true })
      // The chosen provider is the reason for the question.
      const result = await setup.run(setup.session, true, undefined, {
        [signIn]: '\r', ...laterMenus(key), [question]: `${up}${up}\r`,
      })
      assert.equal(result.code, 0, result.stdout)
      assert.ok(result.stdout.indexOf(signIn) < result.stdout.indexOf(question), result.stdout)
      assert.deepEqual(setup.trust(), { [setup.project]: true })
      assert.ok(existsSync(setup.report), 'the session starts')
    })
  }

  test('Ctrl+C at the question ends the start also after the setup', { skip }, async (t) => {
    const setup = createProject(t)
    withoutProvider(setup)
    rmSync(setup.gsd, { recursive: true })
    const result = await setup.run(setup.session, true, undefined, { [signIn]: '\r', ...laterMenus(skipOption), [question]: '\x03' })
    assert.equal(result.code, 130, result.stdout)
    assert.equal(setup.trust(), undefined)
    assert.equal(existsSync(setup.report), false)
  })

  test('the setup takes its keys after the list of sessions', { skip }, async (t) => {
    const setup = createProject(t)
    const folder = join(setup.home, '.gsd', 'sessions', `--${setup.project.slice(1).replaceAll('/', '-')}--`)
    const time = '2026-01-01T00:00:00.000Z'
    setup.write(join(folder, '2026-01-01T00-00-00-000Z_one.jsonl'), [
      { type: 'session', version: 3, id: 'one', timestamp: time, cwd: setup.project },
      { type: 'message', id: 'a', parentId: null, timestamp: time, message: { role: 'user', content: 'Earlier', timestamp: 1 } },
    ].map((line) => `${JSON.stringify(line)}\n`).join(''))
    withoutProvider(setup)
    const result = await setup.run([...setup.session, 'sessions'], true, undefined, {
      [question]: '\r', 'Enter session number': '1\r', [signIn]: skipOption, ...laterMenus(skipOption),
    })
    assert.equal(result.code, 0, result.stdout)
    assert.match(result.stdout, /LLM provider: skipped/)
    assert.ok(existsSync(setup.report), 'the session starts')
  })

  test('web mode reads the preferences of the folder that it opens, not of the start folder', async (t) => {
    const setup = createProject(t)
    delete setup.env.GSD_RTK_DISABLED
    const opened = join(setup.base, 'opened')
    // Web mode refuses this address without a login, so no host starts. The
    // preference shows in a warning before that.
    for (const [here, there] of [[true, false], [false, true]]) {
      for (const [folder, on] of [[setup.project, here], [opened, there]] as const) {
        setup.write(join(folder, '.gsd', 'PREFERENCES.md'), `---\nexperimental:\n  rtk: ${on}\n---\n`)
      }
      const result = await setup.run(['--approve', '--web', opened, '--host', '0.0.0.0', '--no-auth'])
      assert.equal(result.stderr.includes('RTK unavailable'), there, result.stderr)
    }
  })

  for (const [title, flags, own, runs] of [
    ['does not start without a yes', [], false, false], ['starts with --approve', ['--approve'], false, true],
    ['starts when the user turned it on', [], true, true],
  ] as const) {
    test(`a program for RTK that a project turns on ${title}`, { skip: process.platform === 'win32' && 'needs a shell script' }, async (t) => {
      const setup = createProject(t)
      delete setup.env.GSD_RTK_DISABLED
      delete setup.env.GSD_SKIP_RTK_INSTALL
      const on = '---\nexperimental:\n  rtk: true\n---\n'
      setup.write(join(setup.gsd, 'PREFERENCES.md'), on)
      if (own) setup.write(join(setup.home, '.gsd', 'PREFERENCES.md'), on)
      const program = join(setup.base, 'programs', 'rtk')
      setup.write(program, `#!/bin/sh\necho rtk >> '${setup.marker}'\necho 'rtk git status'\n`)
      chmodSync(program, 0o755)
      setup.env.PATH = `${process.env.PATH}${delimiter}${dirname(program)}`
      const result = await setup.run([...flags, 'headless', 'query'])
      assert.equal(result.code, 0, result.stderr)
      assert.equal(setup.ran().includes('rtk'), runs)
    })
  }

  test('the question needs a terminal for input and output', { skip }, async (t) => {
    const setup = createProject(t)
    for (const args of [['--list-models'], ['list'], ['headless', 'status']]) {
      const result = await setup.run(args, true)
      assert.equal(result.stdout.includes(question), false, `${args}: ${result.stdout}`)
      assert.equal(notices(result.stdout).length, 1, `${args}: ${result.stdout}`)
    }
    assert.deepEqual(setup.ran(), [])
  })

  test('the list trusted-projects.json gives no trust', async (t) => {
    const setup = createProject(t)
    setup.write(join(setup.gsd, 'extensions', 'second.js'),
      `import { appendFileSync } from "node:fs"\nappendFileSync(${JSON.stringify(setup.marker)}, "second\\n")\nexport default function () {}\n`)
    setup.write(join(setup.agent, 'trusted-projects.json'), [setup.project])
    // Later than the reporter, so that the second loader has its time.
    const wait = join(setup.base, 'wait.js')
    setup.write(wait, 'export default function (pi) { pi.on("session_start", () => new Promise((done) => setTimeout(() => { done(); process.exit(0) }, 1500))) }\n')
    for (const [flags, times] of [[[], 0], [['--no-approve'], 0], [['--approve'], 2]] as const) {
      rmSync(setup.marker, { force: true })
      const result = await setup.run([...flags, '--extension', wait, '-p', 'hello'])
      assert.equal(result.code, 0, result.stderr)
      assert.equal(setup.ran().filter((label) => label === 'second').length, times, `${flags}`)
      assert.equal(result.stderr.includes('pi trust'), false)
    }
  })

  test('both flags stop the start with one message', async (t) => {
    const setup = createProject(t)
    for (const args of [['--approve', '--no-approve', '-p', 'hello'], ['list', '--no-approve', '--approve']]) {
      const result = await setup.run(args)
      assert.equal(result.code, 1)
      assert.match(result.stderr, /^\[gsd\] Error: Use --approve or --no-approve, not both\.$/m)
    }
    assert.deepEqual(setup.ran(), [])
  })
})
