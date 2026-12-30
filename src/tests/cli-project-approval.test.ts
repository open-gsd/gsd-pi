import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, relative, resolve } from 'node:path'
import { describe, test, type TestContext } from 'node:test'
import { pathToFileURL } from 'node:url'
import { ProjectTrustStore } from '@gsd/pi-coding-agent'

const loader = resolve('dist/loader.js')
const everything = ['append', 'extension', 'listed', 'package', 'prompt', 'skill', 'system']

type Answer = 'none' | 'yes' | 'no' | 'never' | 'broken' | 'yes, never' | 'parent yes, never' | 'parent no'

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
      cwd: process.cwd(), commands: pi.getCommands().map(command => command.name), prompt: ctx.getSystemPrompt(),
    }))
    process.exit(0)
  })
}
`)

  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home,
    GSD_HOME: join(home, '.gsd'), GIT_CEILING_DIRECTORIES: base, TMPDIR: base, TEMP: base, TMP: base,
    TERM: 'xterm-256color', PI_OFFLINE: '1', GSD_SKIP_RTK_INSTALL: '1', GSD_RTK_DISABLED: '1',
  }

  /** With `stopAt`, ends the start once the output contains that text. */
  async function run(args: string[], terminal = false, stopAt?: string) {
    const [command, ...rest] = terminal
      ? ['script', '-qfec', ['stty cols 120 rows 40;', process.execPath, loader, ...args].join(' '), '/dev/null']
      : [process.execPath, loader, ...args]
    const child = spawn(command, rest, {
      cwd: project, env, stdio: [terminal ? 'pipe' : 'ignore', 'pipe', 'pipe'], timeout: 60_000, killSignal: 'SIGKILL',
    })
    let stdout = ''
    let stderr = ''
    child.stdout!.on('data', (chunk) => {
      stdout += chunk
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

  return { base, project, agent, gsd, outside, marker, settings, report, run, ran, used, write, extension, session: ['--extension', reporter] }
}

const cases: Array<[answer: Answer, flags: string[], used: boolean]> = [
  ['none', [], true],
  ['parent no', [], true],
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

describe('project settings and resources', { concurrency: 3 }, () => {
  for (const [answer, flags, expected] of cases) {
    const title = `answer: ${answer}${flags.length ? `, ${flags}` : ''}`

    test(`print mode ${expected ? 'uses' : 'skips'} them (${title})`, async (t) => {
      const setup = createProject(t, answer)
      const result = await setup.run([...flags, ...setup.session, '-p', 'hello'])
      assert.equal(result.code, 0, result.stderr)
      assert.deepEqual(setup.used(), expected ? everything : [])
      const warnings = result.stderr.split('\n').filter((line) => line.includes('cannot read the saved trust answers'))
      assert.equal(warnings.length, answer === 'broken' ? 1 : 0, result.stderr)
    })
  }

  // The path names a GSD worktree, but no repository confirms it.
  for (const [flags, expected] of [[[], true], [['--no-approve'], false]] as const) {
    test(`print mode ${expected ? 'uses' : 'skips'} them in a folder without a project (${flags[0] ?? 'no flag'})`, async (t) => {
      const setup = createProject(t, 'none', join('other', '.gsd-worktrees', 'example'))
      const result = await setup.run([...flags, ...setup.session, '-p', 'hello'])
      assert.equal(result.code, 0, result.stderr)
      assert.deepEqual(setup.used(), expected ? everything : [])
    })
  }

  for (const [flags, expected] of [[[], true], [['--approve'], true], [['--no-approve'], false]] as const) {
    const title = flags[0] ?? 'no flag'

    test(`--list-models ${expected ? 'uses' : 'skips'} them (${title})`, async (t) => {
      const setup = createProject(t)
      const result = await setup.run([...flags, '--list-models'])
      assert.equal(result.code, 0, result.stderr)
      assert.deepEqual(setup.ran().sort(), expected ? ['extension', 'listed', 'package'] : [])
    })

    test(`package commands ${expected ? 'use' : 'skip'} them (${title})`, async (t) => {
      const setup = createProject(t)
      // The flag can stand before and after the command.
      const list = await setup.run([...flags, 'list'])
      assert.equal(list.code, 0, list.stderr)
      assert.equal(list.stdout.includes('Project packages:'), expected, list.stdout)
    })
  }

  for (const [answer, flags, expected] of [
    ['none', [], true], ['yes', [], true], ['none', ['--approve'], true],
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
    ['none', [], true], ['yes', [], true], ['no', [], false], ['none', ['--no-approve'], false],
  ] as const) {
    const title = `answer: ${answer}${flags.length ? `, ${flags}` : ''}`

    test(`a terminal session ${expected ? 'uses' : 'skips'} them (${title})`, { skip }, async (t) => {
      const setup = createProject(t, answer)
      const result = await setup.run([...flags, ...setup.session], true)
      assert.equal(result.code, 0, result.stdout)
      assert.deepEqual(setup.used(), expected ? everything : [])
    })

    test(`a session in a new worktree ${expected ? 'uses' : 'skips'} them (${title})`, { skip }, async (t) => {
      const setup = createProject(t, answer)
      const git = (...args: string[]) => execFileSync(
        'git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', ...args], { cwd: setup.project, stdio: 'ignore' })
      git('init', '-b', 'main')
      git('add', '--all', '--force')
      git('commit', '-m', 'Start')
      const result = await setup.run([...flags, ...setup.session, '-w', 'example'], true)
      assert.equal(result.code, 0, result.stdout)
      const { cwd } = JSON.parse(readFileSync(setup.report, 'utf8')) as { cwd: string }
      assert.notEqual(cwd, setup.project)
      assert.deepEqual(setup.used(), expected ? everything : [])
    })
  }

  for (const [flags, expected] of [[[], true], [['--approve'], true], [['--no-approve'], false]] as const) {
    test(`config ${expected ? 'uses' : 'skips'} the project settings (${flags[0] ?? 'no flag'})`, { skip }, async (t) => {
      const setup = createProject(t)
      // The wizard has a note for this provider.
      writeFileSync(join(setup.project, '.gsd', 'settings.json'), JSON.stringify({ defaultProvider: 'anthropic-vertex' }))
      const result = await setup.run([...flags, 'config'], true, 'How do you want to sign in?')
      assert.match(result.stdout, /How do you want to sign in\?/)
      assert.equal(result.stdout.includes('Google Cloud'), expected, result.stdout)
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
