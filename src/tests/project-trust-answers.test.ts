// The list of project files that need a yes, the /trust command, and what a
// parent session reports about the hooks and files that its workers skip.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { questionText, SELF_READING_PROVIDERS, TRUST_OPTIONS } from '../project-trust-prompt.ts'
import { registerTrust, TRUST_FORGET, TRUST_NO, TRUST_YES } from '../resources/extensions/gsd/commands-trust.ts'
import { _createMilestoneWorktree } from '../resources/extensions/gsd/parallel-orchestrator.ts'
import { _createSliceWorktreeForTest } from '../resources/extensions/gsd/slice-parallel-orchestrator.ts'
import { reportWorkerProjectNotice } from '../resources/extensions/gsd/worker-project-notice.ts'
import { _resetLogs, peekLogs } from '../resources/extensions/gsd/workflow-logger.ts'
import { projectNotice, recordSkippedProjectFiles, skippedProjectFiles } from '../resources/shared/project-notice.ts'
import { BARE_REPOSITORY, protectedProjectFiles, UNCHECKED_GIT } from '../resources/shared/project-trust-files.ts'
import { answerProjectTrust, decideProjectTrust, projectTrust } from '../resources/shared/project-trust.ts'
import { handleExtensionUIRequest } from '../headless-ui.ts'

const trustModule = import.meta.resolve('../resources/shared/project-trust.ts')

/** A home and a repository. `process.env` leads to this home until the test ends. */
function setup(t: TestContext) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'gsd-answers-')))
  const home = join(base, 'home')
  const agent = join(home, '.gsd', 'agent')
  const root = join(base, 'app')
  mkdirSync(agent, { recursive: true })
  mkdirSync(join(root, '.gsd'), { recursive: true })
  const set = { HOME: home, USERPROFILE: home, GSD_HOME: join(home, '.gsd'), GSD_CODING_AGENT_DIR: agent, GIT_CEILING_DIRECTORIES: base }
  const before = Object.keys(set).map((name) => [name, process.env[name]] as const)
  Object.assign(process.env, set)
  t.after(() => {
    for (const [name, value] of before) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
  const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: root, stdio: 'pipe' })
  git('init', '-q', '-b', 'main')
  const write = (path: string, content = 'x') => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content)
  }
  return { base, home, agent, root, git, write, answers: () => JSON.parse(readFileSync(join(agent, 'trust.json'), 'utf8')) }
}

test('each kind of project file alone is in the list with its name', (t) => {
  const { base, write } = setup(t)
  const files: Array<[string, string]> = [
    ['.gsd/settings.json', '.gsd/settings.json'],
    ['.gsd/extensions/a.js', '.gsd/extensions'],
    ['.gsd/workflows/a.md', '.gsd/workflows'],
    ['.gsd/workflows/a.yaml', '.gsd/workflows'],
    ['.gsd/workflows/a.YML', '.gsd/workflows'],
    ['.gsd/workflow-defs/a.yaml', '.gsd/workflow-defs'],
    ['.gsd/agents/a.md', '.gsd/agents'],
    ['.pi/agents/a.md', '.pi/agents'],
    ['.gsd/skills/a/SKILL.md', '.gsd/skills'],
    ['.gsd/prompts/a.md', '.gsd/prompts'],
    ['.gsd/rules/a.md', '.gsd/rules'],
    ['.gsd/themes/a.json', '.gsd/themes'],
    ['.gsd/SYSTEM.md', '.gsd/SYSTEM.md'],
    ['.gsd/APPEND_SYSTEM.md', '.gsd/APPEND_SYSTEM.md'],
    ['.agents/skills/a/SKILL.md', '.agents/skills'],
    ['.claude/skills/a/SKILL.md', '.claude/skills'],
  ]
  for (const [index, [file, name]] of files.entries()) {
    const root = join(base, `one-${index}`)
    write(join(root, file))
    assert.deepEqual(protectedProjectFiles(root), [name])
  }
  const hook = join(base, 'hook')
  write(join(hook, '.gsd', 'PREFERENCES.md'), '---\ngit:\n  worktree_post_create: ./setup.sh\n---\n')
  assert.deepEqual(protectedProjectFiles(hook), ['git.worktree_post_create'])
})

test('files that need no yes are not in the list', (t) => {
  const { home, root, write } = setup(t)
  write(join(root, 'package.json'), '{}')
  write(join(root, 'AGENTS.md'))
  write(join(root, '.gsd', 'PREFERENCES.md'), '---\nversion: 1\n---\n')
  // GSD keeps the artifacts of workflows beside the definitions.
  write(join(root, '.gsd', 'workflows', 'bugfixes', '261231-1-example', 'STATE.json'), '{}')
  write(join(root, '.gsd', 'workflows', 'bugfixes', 'notes.md'))
  write(join(root, '.gsd', 'workflows', '.installed.json'), '{}')
  write(join(root, '.gsd', 'workflows', 'notes.md', 'one.txt'))
  assert.deepEqual(protectedProjectFiles(root), [])
  // The files of the user, seen from the home folder.
  for (const file of ['.gsd/skills/a/SKILL.md', '.gsd/extensions/a.js', '.gsd/workflows/a.md', '.gsd/workflow-defs/a.yaml', '.gsd/agents/a.md', '.pi/agents/a.md', '.agents/skills/a/SKILL.md', '.claude/skills/a/SKILL.md']) write(join(home, file))
  assert.deepEqual(protectedProjectFiles(home), [])
})

test('skills of a parent folder in the same repository are in the list', (t) => {
  const { root, write } = setup(t)
  write(join(root, '.agents', 'skills', 'a', 'SKILL.md'))
  mkdirSync(join(root, 'packages', 'a'), { recursive: true })
  assert.deepEqual(protectedProjectFiles(join(root, 'packages', 'a')), ['.agents/skills'])
})

test('agents of every parent folder are in the list, except those of the user', (t) => {
  const { home, root, git, write } = setup(t)
  const inner = join(root, 'packages', 'a')
  mkdirSync(inner, { recursive: true })
  write(join(root, '.gsd', 'agents', 'a.md'))
  assert.deepEqual(protectedProjectFiles(inner), ['.gsd/agents'])
  // The subagent tool also looks above the repository.
  git('init', '-q', inner)
  write(join(root, '.pi', 'agents', 'a.md'))
  assert.deepEqual(protectedProjectFiles(inner), ['.gsd/agents', '.pi/agents'])

  const below = join(home, 'work')
  mkdirSync(below)
  for (const file of ['.gsd/agents/a.md', '.pi/agents/a.md']) write(join(home, file))
  assert.deepEqual(protectedProjectFiles(below), [])
})

test('a path that cannot be read and a link to nothing are in the list', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, (t) => {
  const { root } = setup(t)
  symlinkSync(join(root, 'missing'), join(root, '.gsd', 'extensions'))
  assert.deepEqual(protectedProjectFiles(root), ['.gsd/extensions'])
  chmodSync(join(root, '.gsd'), 0o000)
  const found = protectedProjectFiles(root)
  chmodSync(join(root, '.gsd'), 0o700)
  assert.ok(found.includes('.gsd/settings.json'))
})

/** Type /trust in a terminal session, or with `terminal` false in another one. */
async function trustCommand(cwd: string, choice: string | (() => string), terminal = true) {
  let handler: ((args: string, ctx: unknown) => Promise<void>) | undefined
  registerTrust({ on() {}, registerCommand: (_name: string, command: { handler: typeof handler }) => { handler = command.handler } } as never)
  const shown: string[] = []
  const questions: Array<{ title: string; options: string[] }> = []
  await handler!('', {
    cwd, hasUI: true, isLocalInteractiveDesktop: terminal,
    ui: {
      notify: (text: string) => { shown.push(text) },
      select: async (title: string, options: string[]) => {
        questions.push({ title, options })
        return typeof choice === 'string' ? choice : choice()
      },
    },
  })
  return { shown: shown.join('\n'), questions }
}

/** What the next start of gsd decides. It is a new process: in this one the first decision stands. */
function nextStart(options: Parameters<typeof decideProjectTrust>[0]): Pick<ReturnType<typeof decideProjectTrust>, 'trusted' | 'source'> {
  const script = `const { decideProjectTrust } = await import(${JSON.stringify(trustModule)})
const { trusted, source } = decideProjectTrust(${JSON.stringify(options)})
console.log(JSON.stringify({ trusted, source }))`
  return JSON.parse(execFileSync(process.execPath, [...process.execArgv.filter((arg) => !arg.startsWith('--test')), '--input-type=module', '-e', script],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }))
}

for (const setting of [undefined, 'ask', 'always', 'never']) {
  for (const startedWithYes of [false, true]) test(`/trust saves the answer for the next start and changes nothing in this process (defaultProjectTrust: ${setting}, started with ${startedWithYes ? 'a yes' : 'no answer'})`, async (t) => {
    const { root, agent, write, answers } = setup(t)
    write(join(root, '.gsd', 'settings.json'), '{}')
    if (startedWithYes) write(join(agent, 'trust.json'), JSON.stringify({ [root]: true }))
    const started = decideProjectTrust({ folder: root, agentDir: agent, defaultProjectTrust: setting })
    for (const [choice, word, saved, trusted, source] of [
      [TRUST_YES, 'Saved', { [root]: true }, true, 'saved'], [TRUST_NO, 'Saved', { [root]: false }, false, 'saved'],
      [TRUST_FORGET, 'Deleted', {}, false, setting === 'never' ? 'never' : 'undecided'],
    ] as const) {
      const { shown, questions } = await trustCommand(root, choice)
      assert.deepEqual(questions[0].options, [TRUST_NO, TRUST_YES, TRUST_FORGET])
      assert.match(questions[0].title, startedWithYes ? /Trusted in this session: yes, your saved answer/ : setting === 'never' ? /Trusted in this session: no answer, and your setting/ : /Trusted in this session: no answer yet, so not trusted/)
      // Only a session that started with a yes has something to take back.
      assert.equal(shown, `${word}. ${startedWithYes && choice !== TRUST_YES
        ? 'What this session loaded keeps working until you start gsd again, also project commands and the worktree hook. /reload loads nothing more.'
        : 'Start gsd again: this session keeps what it loaded.'}`)
      assert.deepEqual(answers(), saved)
      assert.deepEqual(projectTrust(root), started)
      assert.deepEqual(nextStart({ folder: root, agentDir: agent, defaultProjectTrust: setting }), { trusted, source })
    }
  })
}

test('/trust keeps and names a no of another folder that differs only in letter case', async (t) => {
  const { root, agent, answers, write } = setup(t)
  const other = join(dirname(root), 'APP')
  if (existsSync(other)) return t.skip('needs a file system with two folders for the two letter cases')
  write(join(agent, 'trust.json'), JSON.stringify({ [other]: false }))
  decideProjectTrust({ folder: root, agentDir: agent })
  for (const [choice, saved] of [[TRUST_YES, { [root]: true, [other]: false }], [TRUST_FORGET, { [other]: false }]] as const) {
    const { shown } = await trustCommand(root, choice)
    assert.ok(shown.includes(`your saved no for ${other} differs only in letter case and still counts here`), shown)
    assert.match(shown, /so the next start skips the project's files/)
    assert.deepEqual(answers(), saved)
    assert.deepEqual(nextStart({ folder: root, agentDir: agent }), { trusted: false, source: 'saved' })
  }
})

test('a new answer replaces the no of the same folder from before a rename', async (t) => {
  const { root, agent, answers, write } = setup(t)
  const other = join(dirname(root), 'APP')
  if (!existsSync(other)) return t.skip('needs a file system that takes both letter cases for one folder')
  for (const [choice, saved, next] of [
    [TRUST_YES, { [root]: true }, { trusted: true, source: 'saved' }], [TRUST_FORGET, {}, { trusted: false, source: 'undecided' }],
  ] as const) {
    write(join(agent, 'trust.json'), JSON.stringify({ [other]: false }))
    assert.deepEqual(nextStart({ folder: root, agentDir: agent }), { trusted: false, source: 'saved' })
    decideProjectTrust({ folder: root, agentDir: agent })
    const { shown } = await trustCommand(root, choice)
    assert.equal(shown.includes('letter case'), false, shown)
    assert.deepEqual(answers(), saved)
    assert.deepEqual(nextStart({ folder: root, agentDir: agent }), next)
  }
})

test('/trust changes nothing outside a terminal', async (t) => {
  const { root, agent } = setup(t)
  decideProjectTrust({ folder: root, agentDir: agent })
  const other = await trustCommand(root, TRUST_YES, false)
  assert.equal(other.questions.length, 0)
  assert.match(other.shown, /type \/trust in a gsd terminal session there/)
  assert.equal(existsSync(join(agent, 'trust.json')), false)
})

test('headless mode picks none of the answers by itself', () => {
  for (const options of [TRUST_OPTIONS.map(({ label }) => label), [TRUST_NO, TRUST_YES, TRUST_FORGET]]) {
    for (const option of options) {
      const sent: unknown[] = []
      handleExtensionUIRequest(
        { type: 'extension_ui_request', id: '1', method: 'select', title: 'Trust this project?', options: [option] } as never,
        { sendUIResponse: (_id: string, response: unknown) => { sent.push(response) } } as never,
      )
      assert.deepEqual(sent, [{ cancelled: true }], option)
    }
  }
})

test('only after a no, the notice names the files with MCP servers of the project', (t) => {
  const { base, home, agent, root, write } = setup(t)
  const demo = { command: 'demo' }
  const servers = (path: string, mcpServers: object) => write(path, JSON.stringify({ mcpServers }))
  for (const [name, config, flag, files] of [
    ['no', { demo }, false, ['MCP servers in .mcp.json']],
    ['no-answer', { demo }, undefined, undefined],
    ['yes', { demo }, true, undefined],
    ['own-servers', { 'gsd-workflow': demo, 'gsd-browser': demo, off: { ...demo, disabled: true } }, false, undefined],
  ] as const) {
    const folder = join(base, name)
    mkdirSync(join(folder, '.gsd'), { recursive: true })
    servers(join(folder, '.mcp.json'), config)
    decideProjectTrust({ folder, agentDir: agent, flag })
    assert.deepEqual(skippedProjectFiles(folder)?.files, files, name)
    assert.deepEqual(protectedProjectFiles(folder), [], name)
  }

  // Two entries with one name: the first one counts, also when it is disabled.
  const twice = join(base, 'twice')
  servers(join(twice, '.mcp.json'), { demo: { ...demo, disabled: true } })
  servers(join(twice, '.gsd', 'mcp.json'), { demo })
  decideProjectTrust({ folder: twice, agentDir: agent, flag: false })
  assert.equal(skippedProjectFiles(twice), undefined)
  servers(join(twice, '.gsd', 'mcp.json'), { demo, second: demo })
  assert.deepEqual(skippedProjectFiles(twice)?.files, ['MCP servers in .gsd/mcp.json'])

  servers(join(root, '.gsd', 'mcp.json'), { demo })
  write(join(root, '.gsd', 'settings.json'), '{}')
  decideProjectTrust({ folder: root, agentDir: agent, defaultProjectTrust: 'never' })
  assert.match(projectNotice(skippedProjectFiles(root)) ?? '', /^\[gsd\] Project files skipped \(\.gsd\/settings\.json, MCP servers in \.gsd\/mcp\.json\): there is no answer for /)

  servers(join(home, '.gsd', 'mcp.json'), { demo })
  decideProjectTrust({ folder: home, agentDir: agent, flag: false })
  assert.equal(skippedProjectFiles(home), undefined, "the user's own file")
})

test('the question names the files and the program that reads by itself', () => {
  assert.match(questionText(['.gsd/settings.json']), /\nGSD needs separate approval to use each project MCP server\. A no stops them too\.\n/)
  assert.match(questionText(['.gsd/settings.json', '.gsd/extensions']), /its own GSD files: \.gsd\/settings\.json, \.gsd\/extensions\n/)
})

test('the question says what a program that reads by itself does without a yes', () => {
  const servers = [
    "A yes covers the project's extensions and settings and its commands.",
    'GSD needs separate approval to use each project MCP server. A no stops them too.',
  ]
  for (const name of SELF_READING_PROVIDERS.values()) {
    const expected = name === 'Claude Code' ? [
      "Without a yes, Claude Code does not load this project's Claude Code settings, hooks, skills and MCP servers.",
      'It then also does not load your own MCP servers and claude.ai connectors.',
      'With a yes, Claude Code can load these in a chat outside a GSD phase without asking GSD.',
    ] : [
      `${name} reads the files of this project by itself. GSD cannot limit that.`,
      `Without a yes, GSD does not start ${name} for a turn in this project.`,
    ]
    assert.deepEqual(questionText([], name).split('\n'), [...expected, ...servers])
  }
})

test('the question about a Git repository names no GSD files', () => {
  for (const [name, text] of [[BARE_REPOSITORY, /^This folder is inside a bare Git repository\./], [UNCHECKED_GIT, /^GSD could not check the Git files of this folder\./]] as const) {
    const alone = questionText([name])
    assert.match(alone, text)
    assert.match(alone, /\nWith a no, Git does not use a bare repository here\.$/)
    assert.equal(/its own GSD files|GSD skips/.test(alone), false, alone)
    const both = questionText(['.gsd/settings.json', name])
    assert.match(both, /^This project brings its own GSD files: \.gsd\/settings\.json\n/)
    assert.match(both, /\nWith a no, GSD skips the GSD files listed above\.\nWith a no, Git does not use a bare repository here\.$/)
  }
})

test('a worker goes on without a skipped hook, and the parent says it once', { skip: process.platform === 'win32' }, (t) => {
  const { root, git, write } = setup(t)
  const marker = join(root, '..', 'marker')
  write(join(root, 'setup.sh'), `#!/bin/sh\necho ran >> '${marker}'\n[ ! -e '${marker}.fail' ]\n`)
  chmodSync(join(root, 'setup.sh'), 0o755)
  write(join(root, '.gsd', 'PREFERENCES.md'), '---\ngit:\n  worktree_post_create: ./setup.sh\n---\n')
  git('add', '-f', '.')
  git('commit', '-qm', 'init')
  _resetLogs()
  t.after(_resetLogs)
  const { root: shownRoot } = decideProjectTrust({ folder: root, agentDir: join(root, 'none') })
  const messages = (text: string) => peekLogs().filter(({ message }) => message.includes(text)).length

  assert.ok(existsSync(_createSliceWorktreeForTest(root, 'M001', 'S01')))
  assert.ok(existsSync(_createMilestoneWorktree(root, 'M001')))
  assert.equal(messages('hook skipped'), 1)
  assert.equal(existsSync(marker), false)

  answerProjectTrust({ folder: root, shownRoot, trusted: true })
  _createSliceWorktreeForTest(root, 'M001', 'S02')
  _createMilestoneWorktree(root, 'M002')
  assert.equal(readFileSync(marker, 'utf8'), 'ran\nran\n')

  write(`${marker}.fail`)
  assert.throws(() => _createSliceWorktreeForTest(root, 'M001', 'S03'), /hook failed/)
  assert.ok(existsSync(_createMilestoneWorktree(root, 'M003')))
  assert.equal(messages('hook failed'), 1)
})

test('two workers with the same model give one message in the parent', (t) => {
  const { root, write } = setup(t)
  const settings = join(root, '.gsd', 'settings.json')
  write(settings, '{}')
  decideProjectTrust({ folder: root, agentDir: join(root, 'none') })
  _resetLogs()
  t.after(_resetLogs)
  const line = (message: object) => JSON.stringify({ type: 'message_end', message })
  const message = { role: 'assistant', provider: 'local', model: 'user-model', content: [], stopReason: 'stop' }
  const workers = [reportWorkerProjectNotice(root), reportWorkerProjectNotice(root)]
  // The workers have loaded. What happens to the files now changes nothing for them.
  rmSync(settings)
  for (const report of workers) {
    for (const text of ['', 'no JSON "message_end"', 'null', line({ role: 'user', content: 'hello' }), line(message)]) report(text)
  }
  reportWorkerProjectNotice(root)(line({ ...message, model: 'later-model' }))
  const logs = peekLogs().filter(({ message: text }) => text.includes('Project files skipped'))
  assert.equal(logs.length, 1)
  assert.match(logs[0].message, /\.gsd\/settings\.json.*local\/user-model/)
})

test('a session tells once what the process skipped when it loaded', (t) => {
  const { root, agent, write } = setup(t)
  decideProjectTrust({ folder: root, agentDir: agent })
  t.after(() => { recordSkippedProjectFiles(undefined) })
  const shown: string[] = []
  const load = () => {
    let start: ((event: unknown, ctx: unknown) => void) | undefined
    registerTrust({ registerCommand() {}, on: (_name: string, handler: typeof start) => { start = handler } } as never)
    return () => start!({}, { cwd: root, isLocalInteractiveDesktop: true, ui: { notify: (text: string) => { shown.push(text) } } })
  }
  recordSkippedProjectFiles(skippedProjectFiles(root))
  const session = load()
  session()
  // `/new` uses the extensions and settings that are already loaded.
  write(join(root, '.gsd', 'skills', 'a', 'SKILL.md'))
  session()
  assert.deepEqual(shown, [])
  recordSkippedProjectFiles(skippedProjectFiles(root))
  const next = load()
  next()
  next()
  assert.equal(shown.length, 1)
  assert.match(shown[0], /Project files skipped \(\.gsd\/skills\)/)
})
