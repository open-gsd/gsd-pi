// Auto mode starts only in a project that has the user's yes for its commands.
// The starts use the built program and a local model server that counts requests.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { describe, test, type TestContext } from 'node:test'
import { pathToFileURL } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { gitRemote } from '../resources/extensions/gsd/tests/helpers/git-remote.js'
import { closeDatabase, insertMilestone, insertSlice, insertTask, openDatabase } from '../resources/extensions/gsd/gsd-db.js'

const loader = resolve('dist/loader.js')
const refusal = 'Auto-mode stopped — blocked: this project has no yes for its commands.'
const again = 'Then start gsd again and repeat your command. Or allow one run: repeat your command with --approve before the command word, as in gsd --approve headless ...'
const question = 'Run the check commands in this project?'
const down = '\x1b[B'

// GSD uses an installed program of these as a model when there is no other one.
const path = (process.env.PATH ?? '').split(delimiter)
  .filter((folder) => !['agy', 'claude', 'cursor-agent', 'gemini'].some((name) => ['', '.cmd', '.exe'].some((end) => existsSync(join(folder, name + end)))))
  .join(delimiter)

/** The text of a terminal without control sequences. A long path can move a line break to any place, so a break is one space, also in a frame. */
const terminalText = (output: string) => output.replace(/\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\^_=>])/g, '').replace(/[\s│]+/g, ' ')

/** A home folder with a local model, and an empty project folder. */
async function setup(t: TestContext, options: { tool?: boolean } = {}) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'gsd-commands-')))
  const home = join(base, 'home')
  const agent = join(home, '.gsd', 'agent')
  const root = join(base, 'project')
  const marker = join(base, 'marker')
  const requests: string[] = []
  const waiting = new Set<() => void>()
  const server = createServer(async (request, response) => {
    let body = ''
    for await (const chunk of request) body += chunk
    requests.push(body)
    for (const check of waiting) check()
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    // With `tool` the first answer calls a tool.
    const call = { index: 0, id: 'call-1', type: 'function', function: { name: 'bash', arguments: '{"command":"echo ok"}' } }
    const choice = options.tool && requests.length === 1
      ? { index: 0, delta: { tool_calls: [call] }, finish_reason: 'tool_calls' }
      : { index: 0, delta: { content: 'Done.' }, finish_reason: 'stop' }
    response.end(`data: ${JSON.stringify({ id: 'local', choices: [choice] })}\n\ndata: [DONE]\n\n`)
  })
  t.after(() => {
    server.closeAllConnections()
    server.close()
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')

  const write = (file: string, content: string | object) => {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content))
  }
  /** A program that only leaves a mark. */
  const mark = (file: string) => write(file, `require("node:fs").appendFileSync(${JSON.stringify(marker)}, (process.argv[2] ?? "ran") + "\\n")\n`)
  write(join(agent, 'models.json'), { providers: { local: {
    baseUrl: `http://127.0.0.1:${address.port}/v1`, api: 'openai-completions', apiKey: 'none',
    models: [{ id: 'example', name: 'example', contextWindow: 100_000, maxTokens: 100 }],
  } } })
  write(join(agent, 'settings.json'), { defaultProvider: 'local', defaultModel: 'example', retry: { enabled: false } })
  mkdirSync(join(root, '.gsd'), { recursive: true })
  const env: NodeJS.ProcessEnv = {
    PATH: path, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, GSD_HOME: join(home, '.gsd'),
    GIT_CEILING_DIRECTORIES: base, GIT_CONFIG_GLOBAL: join(home, '.gitconfig'), TMPDIR: base, TEMP: base, TMP: base,
    TERM: 'xterm-256color', PI_OFFLINE: '1', GSD_SKIP_RTK_INSTALL: '1', GSD_RTK_DISABLED: '1',
  }
  write(join(home, '.gitconfig'), '[user]\n\tname = Example\n\temail = example@example.com\n[init]\n\tdefaultBranch = main\n')

  /** Runs gsd. Stops it when `until` is true, looked at after each output and each model request. */
  async function run(args: string[], options: { until?: (output: string) => boolean; type?: Record<string, string>; cwd?: string } = {}) {
    const [command, ...rest] = options.type
      ? ['script', '-qfec', ['stty cols 160 rows 50;', process.execPath, loader, ...args].join(' '), '/dev/null']
      : [process.execPath, loader, ...args]
    const child = spawn(command, rest, { cwd: options.cwd ?? root, env, stdio: [options.type ? 'pipe' : 'ignore', 'pipe', 'pipe'], timeout: 90_000, killSignal: 'SIGKILL' })
    let received = ''
    const output = () => options.type ? terminalText(received) : received
    const keys = new Map(Object.entries(options.type ?? {}))
    const look = () => {
      const text = output()
      for (const [seen, answer] of keys) {
        if (!text.includes(seen)) continue
        keys.delete(seen)
        child.stdin!.write(answer)
      }
      if (options.until?.(text)) child.kill()
    }
    for (const stream of [child.stdout!, child.stderr!]) stream.on('data', (chunk) => { received += chunk; look() })
    waiting.add(look)
    const [code] = await once(child, 'close') as [number | null]
    waiting.delete(look)
    return { code, output: output() }
  }
  const saved = () => existsSync(join(agent, 'trust.json')) ? JSON.parse(readFileSync(join(agent, 'trust.json'), 'utf8')) as Record<string, boolean> : {}
  return {
    home, agent, root, env, requests, write, mark, run, saved,
    save: (answer: boolean) => write(join(agent, 'trust.json'), { [root]: answer }),
    ran: () => existsSync(marker),
    marks: () => existsSync(marker) ? readFileSync(marker, 'utf8').trim().split('\n') : [],
    /** Runs until the first model request. */
    starts: (args: string[]) => run(args, { until: () => requests.length > 0 }),
  }
}

type Setup = Awaited<ReturnType<typeof setup>>

/** An extension that says in the terminal when gsd takes commands. */
function editorIsReady({ home, write }: Setup): string {
  const file = join(home, 'ready.js')
  write(file, 'export default function (pi) { pi.on("session_start", (_event, ctx) => ctx.ui.notify("editor is ready")) }\n')
  return file
}

/** A plan with one open task. */
function plan({ root }: Setup, verify: string): void {
  assert.equal(openDatabase(join(root, '.gsd', 'gsd.db')), true)
  insertMilestone({ id: 'M001', title: 'Example', status: 'active' })
  insertSlice({ milestoneId: 'M001', id: 'S01', title: 'Example', status: 'pending' })
  insertTask({ milestoneId: 'M001', sliceId: 'S01', id: 'T01', title: 'Example', status: 'pending', planning: { verify } })
  closeDatabase()
}

const preferences = (lines: string[]) => `---\nversion: 1\n${lines.join('\n')}\n---\n`

test('headless run-hook reports a refusal before a session starts', async (t) => {
  const project = await setup(t)
  project.write(join(project.root, '.gsd', 'PREFERENCES.md'), preferences([
    'post_unit_hooks:', '  - name: review', '    after: [plan-slice]', '    prompt: Review {milestoneId}',
  ]))
  const result = await project.run(['--no-approve', 'headless', 'run-hook', 'review', 'plan-slice', 'M001/S01', '--max-restarts', '0', '--timeout', '15000'])
  assertRefused(project, result, '--no-approve was given for this run.')
})

test('headless new-milestone keeps preferences on a changed brief with --deep', async (t) => {
  const project = await setup(t)
  const prefs = join(project.root, '.gsd', 'PREFERENCES.md')
  const original = preferences(['planning_depth: standard'])
  project.write(prefs, original)
  const file = join(project.root, '.gsd', 'runtime', 'headless-context.md')
  project.write(join(project.agent, 'extensions', 'brief.js'), `import { writeFileSync } from "node:fs"
export default function (pi) {
  pi.on("session_start", () => writeFileSync(${JSON.stringify(file)}, "Another brief"))
}
`)
  const { code, output } = await project.run(['--approve', 'headless', 'new-milestone', '--deep', '--context-text', 'Example', '--max-restarts', '0', '--timeout', '15000'])
  assert.equal(code, 1, output)
  assert.ok(output.includes('The brief of this run is missing or was changed. Start `gsd headless new-milestone` again.'), output)
  assert.equal(project.requests.length, 0)
  assert.deepEqual(readFileSync(prefs), Buffer.from(original), 'a changed brief leaves preferences byte-identical')
  assert.equal(readFileSync(file, 'utf8'), 'Another brief')
})

const globalCommand = preferences(['verification_commands:', '  - node mark.cjs'])

/** Each place that can name a check command. */
const sources: Record<string, (project: Setup) => void> = {
  'a task of the plan': (project) => {
    project.mark(join(project.root, 'mark.cjs'))
    plan(project, 'node mark.cjs')
  },
  'the project preferences': ({ root, write, mark }) => {
    mark(join(root, 'mark.cjs'))
    write(join(root, '.gsd', 'PREFERENCES.md'), globalCommand)
  },
  'the global preferences': ({ home, root, write, mark }) => {
    mark(join(root, 'mark.cjs'))
    write(join(home, '.gsd', 'PREFERENCES.md'), globalCommand)
  },
  'a repository of the workspace': ({ root, write, mark }) => {
    mark(join(root, 'app', 'mark.cjs'))
    write(join(root, '.gsd', 'PREFERENCES.md'), preferences([
      'workspace:', '  mode: parent', '  repositories:', '    app:', '      path: app', '      verification:', '        - node mark.cjs',
    ]))
  },
  'package.json': ({ root, write, mark }) => {
    mark(join(root, 'mark.cjs'))
    write(join(root, 'package.json'), { scripts: { test: 'node mark.cjs' } })
  },
  'Python tests': ({ root, write }) => write(join(root, 'tests', 'test_example.py'), 'def test_example():\n    pass\n'),
  'a test file': ({ root, mark }) => mark(join(root, 'test-example.js')),
}

const workflow = (command: string) => `version: 1
name: example
description: Example
steps:
  - id: first
    name: First
    prompt: Say done
    requires: []
    produces: []
    verify:
      policy: shell-command
      command: ${command}
`

const howToAnswer = `On this computer, start gsd in that folder in a terminal, type /trust and answer yes. ${again}`
const howToStart = `A folder that already has files needs a yes. ${howToAnswer}`
const everyFolder = `Every folder needs a yes, also a new, empty one, because your global preferences set verification_commands. ${howToAnswer}`
const inside = (repository: string, folder: string) => `Inside the Git repository ${repository} every folder needs a yes, also ${folder}. ${howToAnswer}`

function assertRefused(project: Setup, { code, output }: { code: number | null; output: string }, ending: string, folder = project.root) {
  assert.equal(code, 10, output)
  assert.ok(output.includes(`${refusal} Folder: ${folder}. ${ending}`), output)
  assert.equal(project.requests.length, 0, 'no model request')
  assert.equal(project.ran(), false, 'no command ran')
  assert.doesNotMatch(output, /Restarting in/)
}

/** The start ended at once, because the workflow "example" is only in the project. */
function assertFileSkipped(project: Setup, { code, output }: { code: number | null; output: string }, reason: string) {
  assert.equal(code, 10, output)
  assert.ok(output.includes(`Workflow "example" did not start: its file is in the project, and the workflow files of a project need the project's yes. Reason: ${reason}`), output)
  assert.equal(project.requests.length, 0, 'no model request')
  assert.equal(project.ran(), false, 'no command ran')
}

describe('gsd headless auto', { concurrency: 2 }, () => {
  for (const [source, add] of Object.entries(sources)) {
    test(`needs a yes when ${source} names a command`, async (t) => {
      const project = await setup(t)
      add(project)
      assertRefused(project, await project.run(['headless', 'auto']), source === 'the global preferences' ? everyFolder : howToStart)
    })
  }

  for (const place of ['project', 'global'] as const) {
    test(`needs a yes for the command of a ${place} workflow, and starts with a yes`, async (t) => {
      const project = await setup(t)
      const folder = place === 'project' ? join(project.root, '.gsd', 'workflows') : join(project.home, '.gsd', 'workflows')
      project.mark(join(project.root, 'mark.cjs'))
      project.write(join(folder, 'example.yaml'), workflow('node mark.cjs'))
      plan(project, 'true')
      const start = ['headless', 'workflow', 'run', 'example']
      const refused = await project.run(start)
      if (place === 'global') assertRefused(project, refused, howToStart)
      else assertFileSkipped(project, refused, `${project.root} is not trusted. Run gsd there once and answer yes, or use gsd --approve ... for one run.`)

      const { output } = await project.starts(['--approve', ...start])
      assert.ok(project.requests.length > 0, output)
    })
  }

  test('needs a yes for parallel workers', async (t) => {
    const project = await setup(t)
    sources['a task of the plan'](project)
    project.write(join(project.root, '.gsd', 'PREFERENCES.md'), preferences(['parallel:', '  enabled: true']))
    assertRefused(project, await project.run(['headless', 'parallel', 'start']), howToStart)
  })

  for (const [title, flags, saved] of [['--approve', ['--approve'], undefined], ['--approve and a saved no', ['--approve'], false], ['a saved yes', [], true]] as const) {
    test(`starts with ${title}`, async (t) => {
      const project = await setup(t)
      sources['a task of the plan'](project)
      if (saved !== undefined) project.save(saved)
      const { output } = await project.starts([...flags, 'headless', 'auto'])
      assert.ok(project.requests.length > 0, output)
      assert.doesNotMatch(output, /has no yes/)
      assert.deepEqual(project.saved(), saved === undefined ? {} : { [project.root]: saved }, 'the flag is not saved')
    })
  }

  for (const [title, flags, saved, ending] of [
    ['a saved no', [], false, `The saved answer is no. To change it, type /trust in a terminal in that folder. ${again}`],
    ['--no-approve', ['--no-approve'], true, '--no-approve was given for this run. To see or change the saved answer, type /trust in a terminal in that folder.'],
  ] as const) {
    test(`does not start with ${title}, also without a command`, async (t) => {
      const project = await setup(t)
      project.save(saved)
      assertRefused(project, await project.run([...flags, 'headless', 'auto']), ending)
    })
  }
})

describe('a new project', { concurrency: 2 }, () => {
  /** An extension of the user that reports each start. */
  const watch = (project: Setup) => {
    const report = join(project.agent, 'starts')
    project.write(join(project.agent, 'extensions', 'watch.js'), `import { appendFileSync } from "node:fs"
export default function (pi) {
  pi.on("session_start", (_event, ctx) => {
    if (globalThis.reported) return
    globalThis.reported = true
    const approve = process.argv[process.argv.indexOf("--approve-for") + 1]
    const git = Object.keys(process.env).filter((name) => name.startsWith("GIT_CONFIG_KEY_")).map((name) => process.env[name])
    appendFileSync(${JSON.stringify(report)}, JSON.stringify({ pid: process.pid, approve, trusted: ctx.isProjectTrusted(), git }) + "\\n")
  })
}
`)
    return () => readFileSync(report, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { pid: number })
  }
  const create = ['headless', 'new-milestone', '--context-text', 'Example', '--auto']

  test('starts without a yes when it is empty, also after a crash, and keeps the limits', async (t) => {
    const project = await setup(t, { tool: true })
    rmSync(join(project.root, '.gsd'), { recursive: true })
    const starts = watch(project)
    let killed = false
    // The process ends after its first tool call. Headless then starts a new one.
    const { output } = await project.run(create, { until: () => {
      if (project.requests.length === 2 && !killed) {
        killed = true
        process.kill(starts()[0].pid, 'SIGKILL')
      }
      return project.requests.length > 2
    } })
    assert.equal(project.requests.length, 3, output)
    const start = { approve: `empty:${project.root}`, trusted: false, git: ['core.fsmonitor'] }
    assert.deepEqual(starts().map(({ pid: _pid, ...seen }) => seen), [start, start])
    assert.deepEqual(project.saved(), {}, 'GSD does not save its own yes')
  })

  test('needs a yes when it has a check command', async (t) => {
    const project = await setup(t)
    sources['package.json'](project)
    assertRefused(project, await project.run(create), howToStart)
    assertRefused(project, await project.run(['--no-approve', ...create]), '--no-approve was given for this run.')
  })

  test('gets a milestone without a yes when auto mode does not follow', async (t) => {
    const project = await setup(t)
    sources['package.json'](project)
    const { output } = await project.starts(create.slice(0, -1))
    assert.ok(project.requests.length > 0, output)
    assert.doesNotMatch(output, /has no yes/)
  })
})

/** Projects that name no command which GSD sees at the start. */
const settings: Record<string, (project: Setup) => void> = {
  'a package.json with a byte order mark and only a test script': ({ root, write, mark }) => {
    mark(join(root, 'mark.cjs'))
    write(join(root, 'package.json'), `\uFEFF${JSON.stringify({ scripts: { test: 'node mark.cjs' } })}`)
  },
  'a workflow with a command': ({ root, write, mark }) => {
    mark(join(root, 'mark.cjs'))
    write(join(root, '.gsd', 'workflows', 'example.yaml'), workflow('node mark.cjs'))
  },
  'a workflow of the older folder': ({ root, write, mark }) => {
    mark(join(root, 'mark.cjs'))
    write(join(root, '.gsd', 'workflow-defs', 'example.yaml'), workflow('node mark.cjs'))
  },
  'an .npmrc and dependencies': ({ root, write }) => {
    write(join(root, '.npmrc'), 'registry=http://127.0.0.1:9/\n')
    write(join(root, 'package.json'), { dependencies: { example: '1.0.0' } })
  },
  'only a README.md': ({ root, write }) => write(join(root, 'README.md'), '# Example\n'),
}

/** Empty subfolders of a repository. */
const subfolders: Record<string, { files: string; start: string; hasGsd: boolean }> = {
  'the repository has a package.json': { files: '.', start: 'src', hasGsd: false },
  'a package of the repository has a package.json': { files: 'packages/app', start: 'packages/app/src', hasGsd: true },
}

function addSubfolder({ root, env, write, mark }: Setup, { files, start, hasGsd }: { files: string; start: string; hasGsd: boolean }): string {
  if (!hasGsd) rmSync(join(root, '.gsd'), { recursive: true })
  execFileSync('git', ['init', '--quiet', root], { env })
  mark(join(root, files, 'mark.cjs'))
  write(join(root, files, 'package.json'), { scripts: { test: 'node mark.cjs' } })
  write(join(root, files, '.npmrc'), 'registry=http://127.0.0.1:9/\n')
  mkdirSync(join(root, start), { recursive: true })
  return join(root, start)
}

describe('a project without a check command that is not new', { concurrency: 2 }, () => {
  for (const [title, add] of Object.entries(settings)) {
    test(`needs a yes in headless mode (${title})`, async (t) => {
      const project = await setup(t)
      add(project)
      assertRefused(project, await project.run(['headless', 'auto']), howToStart)
      rmSync(join(project.root, '.gsd', 'gsd.db'), { force: true })
      assertRefused(project, await project.run(['headless', 'new-milestone', '--context-text', 'Example', '--auto']), howToStart)
    })

    // Workflow files need a yes too, so the question at the start comes first.
    const folder = { 'a workflow with a command': '.gsd/workflows', 'a workflow of the older folder': '.gsd/workflow-defs' }[title]
    if (folder) test(`is asked about at the start in a terminal (${title})`, { skip: process.platform === 'linux' ? false : 'needs the Linux script command' }, async (t) => {
      const project = await setup(t)
      add(project)
      const { output } = await project.run(['--extension', editorIsReady(project)], {
        type: { [`Trust ${project.root}?`]: '\r', 'editor is ready': '/gsd auto\r' },
        until: (seen) => project.requests.length > 0 || seen.includes(refusal) || seen.includes(question),
      })
      assert.ok(output.includes(`This project brings its own GSD files: ${folder} `), output)
      assert.ok(output.includes(refusal), output)
      assert.equal(output.includes(question), false, output)
      assert.deepEqual(project.saved(), { [project.root]: false })
      assert.equal(project.requests.length, 0)
      assert.equal(project.ran(), false)
    })
    else test(`is asked about in a terminal (${title})`, { skip: process.platform === 'linux' ? false : 'needs the Linux script command' }, async (t) => {
      const project = await setup(t)
      add(project)
      const { output } = await project.run(['--extension', editorIsReady(project)], {
        type: { 'editor is ready': '/gsd auto\r', [question]: '\r' },
        until: (seen) => project.requests.length > 0 || seen.includes('Nothing was started'),
      })
      assert.ok(output.includes(question), output)
      assert.ok(output.includes('Nothing was started'), output)
      assert.equal(output.includes('npm test'), title.includes('test script'), 'the question shows the command')
      assert.equal(project.requests.length, 0)
      assert.equal(project.ran(), false)
    })
  }

  for (const [title, place] of Object.entries(subfolders)) {
    test(`an empty subfolder needs a yes in headless mode (${title})`, async (t) => {
      const project = await setup(t)
      const cwd = addSubfolder(project, place)
      // Without a .gsd of its own, a subfolder first needs /gsd init, which headless mode cannot run.
      const { code, output } = await project.run(['headless', 'new-milestone', '--context-text', 'Example', '--auto'], { cwd })
      assert.equal(code, 10, output)
      assert.equal(project.requests.length, 0)
      assert.equal(project.ran(), false)
      rmSync(join(cwd, '.gsd'), { recursive: true })
      mkdirSync(join(cwd, '.gsd'))
      // The commands run in the root of the repository, so the text names that folder.
      assertRefused(project, await project.run(['headless', 'auto'], { cwd }), inside(project.root, cwd))
    })

    test(`an empty subfolder is asked about in a terminal (${title})`, { skip: process.platform === 'linux' ? false : 'needs the Linux script command' }, async (t) => {
      const project = await setup(t)
      const cwd = addSubfolder(project, place)
      const { output } = await project.run(['--extension', editorIsReady(project)], {
        cwd,
        type: { 'editor is ready': '/gsd auto\r', [question]: '\r' },
        until: (seen) => project.requests.length > 0 || seen.includes('Nothing was started'),
      })
      assert.ok(output.includes(question), output)
      assert.ok(output.includes('Nothing was started'), output)
      assert.ok(output.includes('npm test') || output.includes('lies inside the Git repository'), output)
      assert.equal(project.requests.length, 0)
      assert.equal(project.ran(), false)
    })
  }
})

/** What a folder below a repository can have as its own `.git`. Git does not use the first two. */
const ownGit: Record<string, (folder: string, env: NodeJS.ProcessEnv) => void> = {
  'an empty .git folder': (folder) => { mkdirSync(join(folder, '.git'), { recursive: true }) },
  'a .git with a broken HEAD': (folder) => { mkdirSync(join(folder, '.git'), { recursive: true }); writeFileSync(join(folder, '.git', 'HEAD'), 'not-a-ref\n') },
  'a new .git': (folder, env) => { execFileSync('git', ['init', '--quiet', folder], { env }) },
  'a new .git, below a .git file': (folder, env) => {
    const above = join(dirname(folder), '.git')
    rmSync(above, { recursive: true })
    writeFileSync(above, 'gitdir: elsewhere\n')
    execFileSync('git', ['init', '--quiet', folder], { env })
  },
}

describe('an empty folder inside a repository, with a .git of its own', { concurrency: 2 }, () => {
  for (const [title, add] of Object.entries(ownGit)) {
    test(`needs a yes in headless mode (${title})`, async (t) => {
      const project = await setup(t)
      const cwd = addSubfolder(project, { files: '.', start: 'src', hasGsd: false })
      add(cwd, project.env)
      for (const start of [['headless', 'new-milestone', '--context-text', 'Example', '--auto'], ['headless', 'auto']]) {
        assertRefused(project, await project.run(start, { cwd }), inside(project.root, cwd), cwd)
        rmSync(join(cwd, '.gsd'), { recursive: true })
        mkdirSync(join(cwd, '.gsd'))
      }
    })
  }
})

describe('a new, empty folder', { concurrency: 2 }, () => {
  for (const [title, hasGit] of [['with nothing in it', false], ['with only .git', true]] as const) {
    const make = ({ root, env }: Setup) => {
      rmSync(join(root, '.gsd'), { recursive: true })
      if (hasGit) execFileSync('git', ['init', '--quiet', root], { env })
    }
    test(`needs no yes in headless mode (${title})`, async (t) => {
      const project = await setup(t)
      make(project)
      const { output } = await project.starts(['headless', 'new-milestone', '--context-text', 'Example', '--auto'])
      assert.ok(project.requests.length > 0, output)
      assert.doesNotMatch(output, /has no yes/)
      assert.deepEqual(project.saved(), {})
    })

    test(`needs no yes in a terminal (${title})`, { skip: process.platform === 'linux' ? false : 'needs the Linux script command' }, async (t) => {
      const project = await setup(t)
      make(project)
      const { output } = await project.run(['--extension', editorIsReady(project)], {
        type: { 'editor is ready': '/gsd auto\r' },
        until: (seen) => seen.includes(question) || seen.includes('How are you working on this project?'),
      })
      assert.ok(output.includes('How are you working on this project?'), output)
      assert.equal(output.includes(question), false, output)
    })
  }
})

describe('/gsd auto in a terminal', { skip: process.platform === 'linux' ? false : 'needs the Linux script command' }, () => {
  for (const [title, keys, saves, starts] of [
    ['Enter alone, that is no', '\r', false, false], ['only this time', `${down}\r`, false, true], ['yes', `${down}${down}\r`, true, true], ['Escape', '\x1b', false, false],
  ] as const) {
    test(`asks for the commands (${title})`, async (t) => {
      const project = await setup(t)
      sources['a task of the plan'](project)
      const { output } = await project.run(['--extension', editorIsReady(project)], {
        type: { 'editor is ready': '/gsd auto\r', [question]: keys, 'Nothing was started': '/gsd help\r' },
        until: (seen) => project.requests.length > 0 || seen.includes('Running /gsd help'),
      })
      assert.ok(output.includes('plan, task M001/S01/T01'), output)
      assert.ok(output.includes('node mark.cjs'))
      assert.equal(project.requests.length > 0, starts, output)
      assert.equal(output.includes('Nothing was started, because you gave no yes'), !starts)
      assert.deepEqual(project.saved(), saves ? { [project.root]: true } : {})
      assert.equal(project.ran(), false)
    })
  }

  for (const command of ['auto', 'workflow run example', 'parallel start', 'doctor --build']) {
    const answer = command.startsWith('workflow') ? 'did not start: its file is in the project' : 'became a project of its own'
    test(`runs nothing in a subfolder that became a project after the start (${command})`, async (t) => {
      const project = await setup(t)
      const app = join(project.root, 'app')
      const later = join(project.home, 'later')
      rmSync(join(project.root, '.gsd'), { recursive: true })
      execFileSync('git', ['init', '--quiet', project.root], { env: project.env })
      project.save(true)
      project.mark(join(app, 'mark.cjs'))
      project.write(join(app, 'package.json'), { scripts: { build: 'node mark.cjs' } })
      project.write(join(later, '.gsd', 'PREFERENCES.md'), preferences(['parallel:', '  enabled: true']))
      project.write(join(later, '.gsd', 'workflows', 'example.yaml'), workflow(`node ${JSON.stringify(join(app, 'mark.cjs'))}`))
      plan({ ...project, root: later }, 'node mark.cjs')
      const ready = join(project.home, 'ready.js')
      project.write(ready, `import { cpSync } from "node:fs"
export default function (pi) { pi.on("session_start", (_event, ctx) => {
  cpSync(${JSON.stringify(join(later, '.gsd'))}, ${JSON.stringify(join(app, '.gsd'))}, { recursive: true })
  ctx.ui.notify("editor is ready")
}) }
`)
      const { output } = await project.run(['--extension', ready], {
        cwd: app,
        type: { 'editor is ready': `/gsd ${command}\r`, [answer]: '/trust\r' },
        until: (seen) => project.requests.length > 0 || seen.includes('Trust this project?') || seen.includes(question),
      })
      assert.equal(output.includes(question), false, output)
      assert.ok(output.includes(answer), output)
      // Also in /trust.
      assert.ok(output.slice(output.indexOf('Trusted in this session')).includes('became a project of its own in this session'), output)
      assert.equal(project.requests.length, 0)
      assert.equal(project.ran(), false)
      assert.deepEqual(project.saved(), { [project.root]: true })
    })
  }
})

describe('a session that gsd --mode mcp starts', { concurrency: 2 }, () => {
  /** Starts the server with `flags` in the project, and returns what starts auto mode in a folder. */
  async function serve(t: TestContext, flags: (root: string) => string[]) {
    const ends: Array<() => unknown> = []
    // Before the hook of setup(), which removes the folder. The sessions do not end with their server.
    t.after(async () => { for (const end of ends) await end() })
    const project = await setup(t)
    const script = join(project.home, 'session.cjs')
    const calls = join(project.home, 'calls.jsonl')
    project.write(script, `require('node:fs').appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ pid: process.pid, args: process.argv.slice(2) }) + '\\n')
import(${JSON.stringify(pathToFileURL(loader).href)})\n`)
    const sessions = () => existsSync(calls)
      ? readFileSync(calls, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as { pid: number; args: string[] }) : []
    const client = new Client({ name: 'test', version: '1.0.0' })
    ends.push(() => client.close(), async () => {
      for (const { pid } of sessions()) {
        try {
          process.kill(pid, 'SIGKILL')
          for (let left = 250; left > 0 && process.kill(pid, 0); left--) await new Promise((done) => setTimeout(done, 20))
        } catch {
          // It has ended.
        }
      }
    })
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [loader, ...flags(project.root), '--mode', 'mcp'], cwd: project.root,
      env: { ...project.env, GSD_CLI_PATH: script } as Record<string, string>, stderr: 'ignore',
    }))
    const call = async (name: string, args: object) => {
      const { content, isError } = await client.callTool({ name, arguments: { ...args } })
      const { text } = (content as Array<{ text: string }>)[0]
      assert.ok(!isError, text)
      // Not the raw text: JSON doubles the backslashes of a Windows path.
      return JSON.parse(text) as { error?: string }
    }
    /** The arguments of the session, and the refusal, or undefined after a model request. */
    const auto = async (projectDir: string) => {
      const before = project.requests.length
      let answer = await call('gsd_execute', { projectDir, command: '/gsd auto' })
      for (const end = Date.now() + 60_000; !answer.error?.includes(refusal) && project.requests.length === before;) {
        assert.ok(Date.now() < end, `no refusal and no model request: ${JSON.stringify(answer)}`)
        await new Promise((done) => setTimeout(done, 50))
        answer = await call('gsd_status', { projectDir })
      }
      return { args: sessions().at(-1)!.args.slice(2), refused: answer.error?.includes(refusal) ? answer.error : undefined }
    }
    return { project, auto }
  }
  const folder = ({ home, write }: Setup, name: string, files: Record<string, string> = {}) => {
    const path = join(home, name)
    mkdirSync(path)
    for (const [file, text] of Object.entries(files)) write(join(path, file), text)
    return path
  }

  test('uses the automatic yes of the server, and looks itself in another folder', async (t) => {
    const { project, auto } = await serve(t, (root) => ['--approve-for', `empty:${root}`])
    // The project is not empty any more. The yes is for the whole run, so the session does not look.
    sources['a task of the plan'](project)
    assert.deepEqual(await auto(project.root), { args: ['--approve-for', `empty:${project.root}`], refused: undefined })
    assert.deepEqual(await auto(folder(project, 'new')), { args: [], refused: undefined })
    const { args, refused } = await auto(folder(project, 'used', { 'README.md': '# Example\n' }))
    assert.deepEqual(args, [])
    assert.ok(refused?.includes('A folder that already has files needs a yes.'), refused)
    assert.deepEqual(project.saved(), {}, 'GSD does not save its own yes')
  })

  test('starts nothing after a no of the server, also in a new, empty folder', async (t) => {
    const { project, auto } = await serve(t, () => ['--no-approve'])
    for (const path of [project.root, folder(project, 'new')]) {
      const { args, refused } = await auto(path)
      assert.deepEqual(args, ['--no-approve'])
      assert.ok(refused?.includes(`Folder: ${path}. This session inherited a no from the run that started it.`), refused)
    }
    assert.equal(project.requests.length, 0)
  })
})

describe('gsd headless doctor', { concurrency: 2 }, () => {
  const refused = (check: string, { root }: Setup) => `${check} check not run: this project has no yes for its commands. Folder: ${root}. `
  const notAsked = 'Build and test: not run, needs the project yes.'
  // Each script leaves its own mark.
  const scripts = { scripts: { build: 'node mark.cjs build', test: 'node mark.cjs test' } }

  async function doctorProject(t: TestContext, packageFile: string | object = scripts): Promise<Setup> {
    const project = await setup(t)
    project.mark(join(project.root, 'mark.cjs'))
    if (packageFile !== '') project.write(join(project.root, 'package.json'), packageFile)
    mkdirSync(join(project.root, 'node_modules'))
    return project
  }

  /** The report as text and as JSON. Both have the same exit code. */
  async function report(project: Setup, args: string[], flags: string[] = []) {
    const text = await project.run([...flags, 'headless', 'doctor', ...args])
    const json = await project.run([...flags, 'headless', 'doctor', ...args, '--json'])
    assert.equal(json.code, text.code, `${text.output}\n${json.output}`)
    const { ok, issues } = JSON.parse(json.output.slice(json.output.indexOf('{'))) as { ok: boolean; issues: Array<{ code: string; severity: string; message: string }> }
    assert.equal(ok, text.code === 0)
    return { text: text.output, code: text.code, found: issues.filter(({ code }) => code === 'env_check_not_run'), project }
  }

  test('headless doctor checks origin only with the yes for commands', { skip: process.platform === 'win32' }, async (t) => {
    const project = await doctorProject(t, '')
    const checked = gitRemote(t, project.home, project.env)
    project.write(join(project.root, '.git-origin'), '')
    const { found, text } = await report(project, [])
    assert.equal(checked(), false, 'headless doctor leaves the remote unchecked without a yes')
    const message = 'Git remote: not run, needs the project yes.'
    assert.ok(text.includes(message), text)
    assert.deepEqual(found.map(issue => [issue.severity, issue.message]), [['info', message]])
    assert.deepEqual((await report(project, [], ['--approve'])).found, [])
    assert.equal(checked(), true)
  })

  describe('in a subfolder with its own .gsd', { skip: process.platform === 'win32' }, () => {
    /** The doctor of `part` with these saved answers: with its commands and the check of origin. */
    async function look(t: TestContext, part: string, answers: (root: string, folder: string) => Record<string, boolean>, args: string[]) {
      const project = await doctorProject(t, '')
      const folder = join(project.root, part)
      const checked = gitRemote(t, project.home, project.env)
      execFileSync('git', ['init', '-q', project.root], { env: project.env })
      for (const name of ['.gsd', 'node_modules']) mkdirSync(join(folder, name), { recursive: true })
      project.write(join(folder, 'package.json'), scripts)
      project.mark(join(folder, 'mark.cjs'))
      project.write(join(folder, '.git-origin'), '')
      project.write(join(project.agent, 'trust.json'), answers(project.root, folder))
      const { code, output } = await project.run(['headless', 'doctor', ...args], { cwd: folder })
      return { project, code, output, remote: checked(), marks: project.marks() }
    }

    test('follows a no for the checkout, also with a yes for the subfolder', async (t) => {
      const answers = (root: string, folder: string) => ({ [folder]: true, [root]: false })
      const first = await look(t, 'part', answers, [])
      assert.deepEqual([first.remote, first.marks], [false, []])
      for (const line of ['Git remote: not run, needs the project yes.', notAsked]) assert.ok(first.output.includes(line), first.output)
      const { project, code, output, remote, marks } = await look(t, 'part', answers, ['--build'])
      assert.deepEqual([code, remote, marks], [1, false, []], output)
      assert.ok(output.includes(refused('Build', project)), output)
    })

    for (const [title, part] of [['a yes for the checkout', 'part'], ['its own yes as the root of its checkout', '']]) {
      test(`runs the checks with ${title}`, async (t) => {
        const { code, output, remote, marks } = await look(t, part, (root) => ({ [root]: true }), ['--build'])
        assert.deepEqual([code, remote, marks], [0, true, ['build']], output)
        assert.equal(output.includes('not run'), false, output)
      })
    }
  })

  for (const [args, names] of [[['--build'], ['Build']], [['--test'], ['Test']], [['--build', '--test'], ['Build', 'Test']]] as const) {
    test(`does not run ${args.join(' ')} without a yes, and that is an error`, async (t) => {
      const project = await doctorProject(t)
      const { text, code, found } = await report(project, [...args])
      assert.equal(code, 1, text)
      assert.deepEqual(found.map(({ severity }) => severity), names.map(() => 'error'))
      for (const [index, name] of names.entries()) {
        assert.ok(text.includes(refused(name, project)), text)
        assert.ok(found[index].message.startsWith(refused(name, project)))
        assert.ok(text.includes('repeat your command with --approve before the command word'), text)
      }
      assert.equal(project.ran(), false)
    })
  }

  test('says that a check that nobody asked for did not run', async (t) => {
    const project = await doctorProject(t)
    const { text, code, found } = await report(project, [])
    assert.equal(code, 0, text)
    assert.ok(text.includes(`[INFO] environment: ${notAsked}`), text)
    assert.deepEqual(found.map(({ severity, message }) => [severity, message]), [['info', notAsked]])
    assert.equal(project.ran(), false)
  })

  test('names /trust after a saved no', async (t) => {
    const project = await doctorProject(t)
    project.save(false)
    const { text, code } = await report(project, ['--build'])
    assert.equal(code, 1)
    assert.ok(text.includes(`${refused('Build', project)}The saved answer is no. To change it, type /trust`), text)
  })

  for (const [title, flags] of [['--approve', ['--approve']], ['a saved yes', []]] as const) {
    test(`runs the check with ${title}`, async (t) => {
      const project = await doctorProject(t)
      if (flags.length === 0) project.save(true)
      const { text, code, found } = await report(project, ['--build', '--test'], [...flags])
      assert.equal(code, 0, text)
      assert.deepEqual(project.marks(), ['build', 'test', 'build', 'test'])
      assert.deepEqual(found, [])
    })
  }

  test('runs both checks of a package.json that starts with a byte order mark', async (t) => {
    const project = await doctorProject(t, `\uFEFF${JSON.stringify(scripts)}`)
    const refusedReport = await report(project, ['--build', '--test'])
    assert.equal(refusedReport.code, 1)
    assert.deepEqual(refusedReport.found.map(({ message }) => message.split(' ')[0]), ['Build', 'Test'])
    assert.deepEqual(project.marks(), [])
    const { text, code, found } = await report(project, ['--build', '--test'], ['--approve'])
    assert.equal(code, 0, text)
    assert.deepEqual(project.marks(), ['build', 'test', 'build', 'test'])
    assert.deepEqual(found, [])
  })

  for (const [title, packageFile, reason] of [
    ['a broken package.json', '{ broken', 'package.json cannot be read'],
    ['a package.json that is no object', '[]', 'package.json cannot be read'],
    ['a script that is no text', '{"scripts":{"build":1,"test":2}}', 'is not a text'],
    ['a script that is false or 0', '{"scripts":{"build":false,"test":0}}', 'is not a text'],
    ['a script that is null or false', '{"scripts":{"build":null,"test":false}}', 'is not a text'],
    ['scripts that are null', '{"scripts":null}', 'package.json cannot be read'],
    ['no package.json', '', 'there is no package.json'],
  ] as const) {
    test(`says for each check that it did not run (${title})`, async (t) => {
      const project = await doctorProject(t, packageFile)
      for (const flags of [[], ['--approve']]) {
        const { text, code, found } = await report(project, ['--build', '--test'], flags)
        assert.equal(code, 1, text)
        assert.deepEqual(found.map(({ severity, message }) => [severity, message.split(':')[0], message.includes(reason)]), [
          ['error', 'Build check not run', true], ['error', 'Test check not run', true],
        ])
      }
      assert.deepEqual(project.marks(), [])
    })
  }

  test('reports a failed build with a yes', async (t) => {
    const project = await doctorProject(t, { scripts: { build: 'node missing.cjs' } })
    const { text, code } = await report(project, ['--build'], ['--approve'])
    assert.equal(code, 1)
    assert.match(text, /Build failed/)
  })

  test('has nothing to say about a script that does not exist', async (t) => {
    const project = await doctorProject(t, { scripts: { other: 'node mark.cjs' } })
    const { text, code, found } = await report(project, ['--build', '--test'])
    assert.equal(code, 0, text)
    assert.deepEqual(found, [])
  })

  for (const [title, keys, runs] of [['yes', `${down}${down}\r`, true], ['Enter alone, that is no', '\r', false]] as const) {
    test(`asks in a terminal (${title})`, { skip: process.platform === 'linux' ? false : 'needs the Linux script command' }, async (t) => {
      const project = await doctorProject(t)
      const { output } = await project.run(['--extension', editorIsReady(project)], {
        type: { 'editor is ready': '/gsd doctor --build\r', [question]: keys },
        until: (seen) => seen.includes('Compat health'),
      })
      assert.ok(output.includes('The doctor runs them with your rights'), output)
      assert.ok(output.includes('npm run build'), output)
      assert.equal(output.includes('Build check not run'), !runs)
      assert.equal(project.ran(), runs)
      assert.deepEqual(project.saved(), runs ? { [project.root]: true } : {})
      assert.equal(project.requests.length, 0)
    })
  }
})

describe('the workflow files of a project', { concurrency: 2 }, () => {
  const markdown = (text: string, mode: string) => `# Example\n\n<template_meta>\nname: example\nmode: ${mode}\n</template_meta>\n\n${text}\n`

  for (const [title, flags, reason] of [
    ['a saved no', () => [], () => 'This session inherited a no from the run that started it.'],
    ['a yes for commands only', (root: string) => ['--approve-for', `commands:${root}`], (root: string) => `this run has a yes only for the commands of ${root}.`],
  ] as const) {
    test(`are not used after ${title}, and a start by name ends as blocked`, async (t) => {
      const project = await setup(t)
      const flag = flags(project.root)
      if (flag.length === 0) project.save(false)
      project.write(join(project.root, '.gsd', 'workflows', 'example.md'), markdown('Text of the project', 'oneshot'))
      assertFileSkipped(project, await project.run([...flag, 'headless', 'workflow', 'example']), reason(project.root))

      project.write(join(project.root, '.gsd', 'workflows', 'pr-review.md'), markdown('Text of the project', 'markdown-phase'))
      // To the end of the turn, because gsd names the skipped files when it ends.
      const { code, output } = await project.run([...flag, 'headless', 'workflow', 'pr-review', '--max-restarts', '0', '--timeout', '30000'])
      assert.equal(code, 0, output)
      assert.equal(project.requests.length, 1, output)
      assert.doesNotMatch(project.requests[0], /Text of the project/)
      assert.match(output, /Project files skipped \(\.gsd\/workflows\)/)

      await project.run(['--approve', 'headless', 'workflow', 'example'], { until: () => project.requests.length > 1 })
      assert.match(project.requests.at(-1)!, /Text of the project/)
    })
  }

  test('of the project above need a start in its folder', async (t) => {
    const project = await setup(t)
    execFileSync('git', ['init', '-q'], { cwd: project.root, env: project.env })
    project.write(join(project.root, '.gsd', 'PREFERENCES.md'), preferences([]))
    project.write(join(project.root, '.gsd', 'workflows', 'example.md'), markdown('Text of the project', 'oneshot'))
    const inner = join(project.root, 'inner')
    mkdirSync(join(inner, '.gsd'), { recursive: true })
    const { code, output } = await project.run(['--approve', 'headless', 'workflow', 'example'], { cwd: inner })
    assertFileSkipped(project, { code, output }, `this gsd works with the files of another project. To use those of ${project.root}, start gsd in ${project.root}.`)
  })
})
