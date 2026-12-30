// Without a yes for the project, GSD uses none of its agents and skills, and a
// session that an extension starts does not read its settings. An isolated
// subagent in an overlay has the answer of the folder it was started from.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { after, afterEach, beforeEach, test, type TestContext } from 'node:test'
import { pathToFileURL } from 'node:url'
import * as piCodingAgent from '@gsd/pi-coding-agent'

const originalEnv = { ...process.env }
const originalCwd = process.cwd()
const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'gsd-trust-resources-')))
const gsdHome = join(base, 'home', '.gsd')
const agentDir = join(gsdHome, 'agent')
// The paths of the user folder come from these variables when the modules load.
process.env.HOME = process.env.USERPROFILE = join(base, 'home')
process.env.GSD_HOME = gsdHome
process.env.GSD_CODING_AGENT_DIR = agentDir
const testEnv = { ...process.env }

const { answerProjectTrust, decideProjectTrust, projectTrustChildArgs, projectTrustRoot } = await import('../resources/shared/project-trust.ts')
const { default: subagentExtension } = await import('../resources/extensions/subagent/index.ts')
const { createIsolation, encodeCwd } = await import('../resources/extensions/subagent/isolation.ts')
const { loadEffectiveGSDPreferences, resolveAllSkillReferences } = await import('../resources/extensions/gsd/preferences.ts')
const { closeAllDatabases } = await import('../resources/extensions/gsd/gsd-db.ts')
const { registerHooks } = await import('../resources/extensions/gsd/bootstrap/register-hooks.ts')
const { clearSkillSnapshot, snapshotSkills } = await import('../resources/extensions/gsd/skill-discovery.ts')
const { recordWorkflowMcpProbe } = await import('../resources/extensions/gsd/workflow-mcp-readiness-cache.ts')
const { createAgentSession, createAgentSessionServices } = await import('@gsd/agent-core')

const starts = join(base, 'starts.jsonl')
const loader = join(base, 'package', 'dist', 'loader.js')
const programs = join(base, 'programs')
const onUnix = { skip: process.platform === 'win32' && 'the stand-in programs are shell scripts' }
let count = 0

beforeEach(() => {
  // Each test is a new process for the module.
  ;(globalThis as { [key: symbol]: Map<string, unknown> | undefined })[Symbol.for('gsd.projectTrust')]?.clear()
  Object.assign(process.env, testEnv, { GSD_BIN_PATH: loader, TEST_STARTS: starts })
  for (const name of ['GSD_PARALLEL_WORKER', 'GSD_BUNDLED_EXTENSION_PATHS', 'GSD_PROJECT_ROOT', 'GSD_WORKTREE', 'GSD_STATE_DIR']) delete process.env[name]
  rmSync(gsdHome, { recursive: true, force: true })
  mkdirSync(agentDir, { recursive: true })
  mkdirSync(dirname(loader), { recursive: true })
  // The child of a subagent: it records its start and answers.
  writeFileSync(loader, `
require('node:fs').appendFileSync(process.env.TEST_STARTS, JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2) }) + '\\n')
console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'done' }], stopReason: 'stop',
  usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 } } }))
`)
  rmSync(starts, { force: true })
})

afterEach(() => {
  // The hook before a turn opens the database of the project. Windows removes no open file.
  closeAllDatabases()
  clearSkillSnapshot()
  process.chdir(originalCwd)
})

after(() => {
  for (const name of Object.keys(process.env)) if (!(name in originalEnv)) delete process.env[name]
  Object.assign(process.env, originalEnv)
  rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
})

/** A new project folder that no repository contains. */
function project(): string {
  const root = join(base, `project-${++count}`)
  mkdirSync(join(root, '.gsd'), { recursive: true })
  return root
}

function decide(folder: string, flag?: boolean): void {
  decideProjectTrust({ folder, agentDir, flag })
}

/** Every answer that is not a yes for this project. */
const withoutYes: Array<{ name: string; prepare: (root: string) => void }> = [
  { name: 'no decision', prepare: () => {} },
  { name: 'no answer', prepare: (root) => decide(root) },
  { name: 'a no', prepare: (root) => decide(root, false) },
  { name: 'a yes for another project', prepare: () => decide(project(), true) },
]

function recorded(): Array<{ cwd: string; args: string[] }> {
  if (!existsSync(starts)) return []
  const lines = readFileSync(starts, 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  rmSync(starts)
  return lines
}

// ─── Agents ─────────────────────────────────────────────────────────────────

function writeAgent(dir: string, name: string, model: string): void {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${name}.md`), `---\nname: ${name}\ndescription: test agent\nmodel: ${model}\n---\n`)
}

/** The model of the agent that the real subagent tool starts, or undefined when it knows no such agent. */
async function startedModel(cwd: string, agent: string, params: object = {}): Promise<string | undefined> {
  const start = await subagentStart(cwd, { agent, ...params })
  return start?.args[start.args.indexOf('--model') + 1]
}

async function subagentStart(cwd: string, params: object = {}): Promise<{ cwd: string; args: string[] } | undefined> {
  let tool: { execute: (...args: unknown[]) => Promise<unknown> } | undefined
  subagentExtension({
    on() {}, registerCommand() {}, async sendMessage() {},
    registerTool(definition: typeof tool) { tool = definition },
  } as never)
  await tool!.execute('call', { agent: 'worker', task: 'look', ...params }, undefined, undefined, { cwd, hasUI: false })
  const [start, ...more] = recorded()
  assert.deepEqual(more, [])
  return start
}

for (const place of ['.gsd', '.pi']) {
  for (const { name, prepare } of withoutYes) {
    test(`with ${name} the agents in ${place}/agents are not used`, async () => {
      const root = project()
      const inner = join(root, 'src')
      mkdirSync(inner)
      writeAgent(join(agentDir, 'agents'), 'worker', 'test/user')
      writeAgent(join(root, place, 'agents'), 'worker', 'test/project')
      writeAgent(join(root, place, 'agents'), 'extra', 'test/project')
      prepare(root)
      for (const cwd of [root, inner]) {
        assert.equal(await startedModel(cwd, 'worker'), 'test/user')
        assert.equal(await startedModel(cwd, 'worker', { agentScope: 'project' }), undefined)
        assert.equal(await startedModel(cwd, 'extra'), undefined)
      }
    })
  }

  test(`with a yes the agents in ${place}/agents replace and add agents`, async () => {
    const root = project()
    writeAgent(join(agentDir, 'agents'), 'worker', 'test/user')
    writeAgent(join(root, place, 'agents'), 'worker', 'test/project')
    writeAgent(join(root, place, 'agents'), 'extra', 'test/project')
    decide(root, true)
    assert.equal(await startedModel(root, 'worker'), 'test/project')
    assert.equal(await startedModel(root, 'extra'), 'test/project')
    assert.equal(await startedModel(root, 'worker', { agentScope: 'user' }), 'test/user')
  })
}

for (const place of ['.gsd', '.pi']) {
  test(`~/${place}/agents belongs to the user, not to a project`, async (t) => {
    const root = join(base, 'home', `work-${++count}`)
    const own = join(base, 'home', place, 'agents')
    t.after(() => rmSync(own, { recursive: true, force: true }))
    mkdirSync(root)
    writeAgent(own, 'own', 'test/own')
    decide(root, false)
    assert.equal(await startedModel(root, 'own'), 'test/own')
    // The folder of the project hides it only when the project may be used.
    writeAgent(join(root, '.gsd', 'agents'), 'extra', 'test/project')
    assert.equal(await startedModel(root, 'own'), 'test/own')
    assert.equal(await startedModel(root, 'extra'), undefined)
  })
}

// ─── Skills ─────────────────────────────────────────────────────────────────

const skillPlaces = [join('.gsd', 'skills'), join('.agents', 'skills'), join('.claude', 'skills')]

function writeSkill(dir: string, name: string): string {
  mkdirSync(join(dir, name), { recursive: true })
  const path = join(dir, name, 'SKILL.md')
  writeFileSync(path, `---\nname: ${name}\ndescription: Use for ${name}.\n---\n`)
  return path
}

type Hook = (event: object, ctx: object) => Promise<{ systemPrompt?: string } | undefined>

/** What the real hook before a turn adds to the prompt and tells the user. */
async function beforeTurn(root: string, reload: () => Promise<void> = async () => { throw new Error('no reload') }): Promise<{ prompt: string; messages: string }> {
  const hooks: Hook[] = []
  registerHooks({
    on: (event: string, hook: Hook) => { if (event === 'before_agent_start') hooks.push(hook) },
    getActiveTools: () => [], getAllTools: () => [], setActiveTools() {},
  } as never, [])
  process.chdir(root)
  // Without a recorded probe every project here starts an MCP server in the background.
  recordWorkflowMcpProbe(root, 'gsd-workflow', [])
  const messages: string[] = []
  const result = await hooks[0]({ prompt: 'hello', systemPrompt: 'start' }, {
    cwd: root,
    model: { provider: 'openai', baseUrl: 'https://api.openai.com' },
    modelRegistry: { getProviderAuthMode: () => 'apiKey', isProviderRequestReady: () => false },
    sessionManager: { getSessionId: () => 'session' },
    getSystemPrompt: () => 'start',
    reload,
    ui: { notify: (text: string) => { messages.push(text) }, setWidget() {}, setStatus() {} },
  })
  return { prompt: result?.systemPrompt ?? '', messages: messages.join('\n') }
}

for (const place of skillPlaces) {
  for (const { name, prepare } of withoutYes) {
    test(`with ${name} a late skill in ${place} does not reach the prompt`, async () => {
      const root = project()
      prepare(root)
      snapshotSkills({ cwd: root })
      const late = writeSkill(join(root, place), 'late-project')
      const own = writeSkill(join(agentDir, 'skills'), 'late-own')
      const { prompt } = await beforeTurn(root)
      assert.ok(prompt.includes(own), prompt)
      assert.ok(!prompt.includes(late), prompt)
      assert.ok(!prompt.includes('late-project'), prompt)
    })
  }

  test(`with a yes a late skill in ${place} reaches the prompt`, async () => {
    const root = project()
    decide(root, true)
    snapshotSkills({ cwd: root })
    const late = writeSkill(join(root, place), 'late-project')
    assert.ok((await beforeTurn(root)).prompt.includes(late))
  })
}

test('a skill that a reload loaded is reported once', async () => {
  const root = project()
  decide(root, true)
  snapshotSkills({ cwd: root })
  writeSkill(join(root, '.agents', 'skills'), 'late-project')
  assert.match((await beforeTurn(root, async () => {})).messages, /loaded new skills: late-project/)
  assert.doesNotMatch((await beforeTurn(root, async () => {})).messages, /loaded new skills/)
})

/** The user's own preferences name a skill of the project and one of the user. */
function preferSkills(): void {
  writeFileSync(join(gsdHome, 'PREFERENCES.md'), '---\nalways_use_skills:\n  - project-skill\n  - own-skill\n---\n')
}

for (const place of skillPlaces) {
  for (const { name, prepare } of withoutYes) {
    test(`with ${name} the preferences do not find a skill in ${place}`, async () => {
      const root = project()
      writeSkill(join(root, place), 'project-skill')
      writeSkill(join(agentDir, 'skills'), 'own-skill')
      preferSkills()
      prepare(root)
      assert.match((await beforeTurn(root)).messages, /1 unresolved skill: project-skill/)
    })
  }

  test(`with a yes the preferences find a skill in ${place}`, async () => {
    const root = project()
    writeSkill(join(root, place), 'project-skill')
    writeSkill(join(agentDir, 'skills'), 'own-skill')
    preferSkills()
    decide(root, true)
    assert.doesNotMatch((await beforeTurn(root)).messages, /unresolved/)
  })
}

test('without a yes a skill of the project does not hide the skill of the user with the same name', () => {
  const root = project()
  const theirs = writeSkill(join(root, '.gsd', 'skills'), 'own-skill')
  const own = writeSkill(join(agentDir, 'skills'), 'own-skill')
  const found = () => resolveAllSkillReferences({ always_use_skills: ['own-skill'] }, root).resolutions.get('own-skill')?.resolvedPath
  assert.equal(found(), own)
  decide(root, true)
  assert.equal(found(), theirs)
})

/** Preferences that name a skill in every list. */
function preferencesWith(ref: string): string {
  const rule = ['use', 'prefer', 'avoid'].map((list) => `    ${list}:\n      - ${ref}\n`).join('')
  return `---\n${['always_use_skills', 'prefer_skills', 'avoid_skills'].map((list) => `${list}:\n  - ${ref}\n`).join('')}skill_rules:\n  - when: testing\n${rule}---\n`
}

/** Every form of a reference to a skill. `prepare` writes the skill and returns the path as the preferences have it. */
const skillReferences: Array<{ name: string; prepare: (root: string) => string }> = [
  { name: 'a file in the project', prepare: (root) => writeSkill(join(root, 'tools'), 'named-skill') },
  { name: 'a folder in the project', prepare: (root) => dirname(writeSkill(join(root, 'tools'), 'named-skill')) },
  { name: 'a file outside the project', prepare: () => writeSkill(join(base, 'elsewhere'), 'named-skill') },
  { name: 'a file of the user', prepare: () => writeSkill(join(agentDir, 'skills'), 'named-skill') },
  {
    name: 'a path that starts at the home folder',
    prepare: () => {
      writeSkill(join(base, 'home', 'notes'), 'named-skill')
      return '~/notes/named-skill'
    },
  },
  {
    name: 'a skill of the project by name',
    prepare: (root) => {
      writeSkill(join(root, '.gsd', 'skills'), 'named-skill')
      return 'named-skill'
    },
  },
  {
    name: 'a skill of the user by name',
    prepare: () => {
      writeSkill(join(agentDir, 'skills'), 'named-skill')
      return 'named-skill'
    },
  },
]

/** Forms that lead to no skill, also with a yes. */
const relativePaths = ['../elsewhere/named-skill', './tools/../../elsewhere/named-skill/SKILL.md', 'tools/named-skill', '..', '~other/named-skill']

for (const { name: place, prepare: skillPath } of skillReferences) {
  for (const { name, prepare } of withoutYes) {
    test(`with ${name} the preferences of the project cannot name ${place}`, async () => {
      const root = project()
      const path = skillPath(root)
      writeFileSync(join(root, '.gsd', 'PREFERENCES.md'), preferencesWith(path))
      prepare(root)
      const { prompt, messages } = await beforeTurn(root)
      assert.ok(!prompt.includes(path), prompt)
      assert.ok(messages.includes(`1 unresolved skill: ${path}`), messages)
    })
  }

  test(`with a yes the preferences of the project can name ${place}`, async () => {
    const root = project()
    const path = skillPath(root)
    writeFileSync(join(root, '.gsd', 'PREFERENCES.md'), preferencesWith(path))
    decide(root, true)
    const { prompt, messages } = await beforeTurn(root)
    // Three lists, and three in the rule.
    assert.equal(prompt.split(path).length - 1, 6, prompt)
    assert.doesNotMatch(messages, /unresolved/)
  })

  // The name of a skill in the project folders finds nothing, whoever uses it.
  if (place === 'a skill of the project by name') continue

  test(`without a yes the preferences of the user can name ${place}`, async () => {
    const root = project()
    const path = skillPath(root)
    writeFileSync(join(gsdHome, 'PREFERENCES.md'), preferencesWith(path))
    // The project names the same path. That takes nothing from the user.
    writeFileSync(join(root, '.gsd', 'PREFERENCES.md'), preferencesWith(path))
    decide(root, false)
    const { prompt, messages } = await beforeTurn(root)
    assert.equal(prompt.split(path).length - 1, 6, prompt)
    assert.doesNotMatch(prompt + messages, /not found|unresolved/)
  })
}

for (const path of relativePaths) {
  for (const { name, prepare } of withoutYes) {
    test(`with ${name} the preferences of the project cannot name ${path}`, async () => {
      const root = project()
      writeSkill(join(base, 'elsewhere'), 'named-skill')
      writeSkill(join(root, 'tools'), 'named-skill')
      writeFileSync(join(root, '.gsd', 'PREFERENCES.md'), preferencesWith(path))
      prepare(root)
      const { prompt, messages } = await beforeTurn(root)
      assert.ok(!prompt.includes('not found'), prompt)
      assert.ok(path === '..' || !prompt.includes(path), prompt)
      assert.ok(messages.includes(`1 unresolved skill: ${path}`), messages)
    })
  }

  test(`with a yes the prompt says that ${path} was not found`, async () => {
    const root = project()
    writeFileSync(join(root, '.gsd', 'PREFERENCES.md'), preferencesWith(path))
    decide(root, true)
    const { prompt, messages } = await beforeTurn(root)
    assert.equal(prompt.split(`${path} (⚠ not found`).length - 1, 6, prompt)
    assert.ok(messages.includes(`1 unresolved skill: ${path}`), messages)
  })
}

test('without a yes the other preferences of the project stay', () => {
  const root = project()
  const path = writeSkill(join(root, 'tools'), 'named-skill')
  writeFileSync(join(root, '.gsd', 'PREFERENCES.md'), preferencesWith(path).replace('---\n', '---\nlanguage: Dutch\ncustom_instructions:\n  - Write short lines.\n'))
  writeFileSync(join(gsdHome, 'PREFERENCES.md'), '---\nalways_use_skills:\n  - own-skill\n---\n')
  const { preferences, unusedSkills } = loadEffectiveGSDPreferences(root)!
  assert.deepEqual([preferences.always_use_skills, preferences.prefer_skills, preferences.avoid_skills, preferences.skill_rules], [['own-skill'], undefined, undefined, []])
  assert.deepEqual([preferences.language, preferences.custom_instructions], ['Dutch', ['Write short lines.']])
  assert.deepEqual(unusedSkills, [path])
})

test('a yes counts for preferences that were read before it', () => {
  const root = project()
  const path = writeSkill(join(root, 'tools'), 'named-skill')
  writeFileSync(join(root, '.gsd', 'PREFERENCES.md'), preferencesWith(path))
  const read = () => loadEffectiveGSDPreferences(root)?.preferences.always_use_skills
  assert.equal(read(), undefined)
  decide(root)
  assert.equal(read(), undefined)
  answerProjectTrust({ folder: root, shownRoot: root, trusted: true })
  assert.deepEqual(read(), [path])
})

test('a link in the skills folder of the user is a skill of the user, also without a yes', async () => {
  const root = project()
  const theirs = writeSkill(join(root, 'tools'), 'linked-skill')
  mkdirSync(join(agentDir, 'skills'), { recursive: true })
  symlinkSync(dirname(theirs), join(agentDir, 'skills', 'linked-skill'), 'junction')
  writeFileSync(join(gsdHome, 'PREFERENCES.md'), preferencesWith('linked-skill'))
  decide(root, false)
  const { prompt, messages } = await beforeTurn(root)
  assert.ok(prompt.includes('linked-skill'), prompt)
  assert.doesNotMatch(messages, /unresolved/)
})

// ─── Sessions that an extension starts ──────────────────────────────────────

/** A project whose settings and extension show when a session uses them. */
function projectWithSettings(): { root: string; loaded: string } {
  const root = project()
  const loaded = join(root, 'loaded')
  writeFileSync(join(root, '.gsd', 'settings.json'), JSON.stringify({ shellPath: '/project/shell' }))
  mkdirSync(join(root, '.gsd', 'extensions'))
  writeFileSync(join(root, '.gsd', 'extensions', 'probe.js'), `export default () => { require('node:fs').writeFileSync(${JSON.stringify(loaded)}, '') }\n`)
  return { root, loaded }
}

/** Starts a session, or only its services, for `cwd`. Returns the shell from its settings. */
const sessionStarts: Array<{ name: string; start: (t: TestContext, options: { cwd: string; settingsManager?: piCodingAgent.SettingsManager }) => Promise<string | undefined> }> = [
  {
    name: 'createAgentSession()',
    async start(t, options) {
      const { session } = await createAgentSession({ ...options, agentDir, sessionManager: piCodingAgent.SessionManager.inMemory() })
      t.after(() => session.dispose())
      return session.settingsManager.getShellPath()
    },
  },
  {
    name: 'createAgentSessionServices()',
    start: async (_t, options) => (await createAgentSessionServices({ ...options, agentDir })).settingsManager.getShellPath(),
  },
]

for (const { name, start } of sessionStarts) {
  test(`${name} without settings does not use the project, also after a yes`, async (t) => {
    const { root, loaded } = projectWithSettings()
    decide(root, true)
    writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ shellPath: '/own/shell' }))
    assert.equal(await start(t, { cwd: root }), '/own/shell')
    assert.equal(existsSync(loaded), false)
  })

  test(`${name} uses the project when its settings trust it`, async (t) => {
    const { root, loaded } = projectWithSettings()
    const settingsManager = piCodingAgent.SettingsManager.create(root, agentDir, { projectTrusted: true })
    assert.equal(await start(t, { cwd: root, settingsManager }), '/project/shell')
    assert.equal(existsSync(loaded), true)
  })
}

/** A loader that has loaded a skill of the project when its settings trust the project. */
async function loaderFor(root: string, projectTrusted: boolean) {
  writeSkill(join(root, '.gsd', 'skills'), 'project-skill')
  const settingsManager = piCodingAgent.SettingsManager.create(root, agentDir, { projectTrusted })
  const resourceLoader = new piCodingAgent.DefaultResourceLoader({ cwd: root, agentDir, settingsManager })
  await resourceLoader.reload()
  return { settingsManager, resourceLoader }
}

const skillNames = (session: { resourceLoader: piCodingAgent.ResourceLoader }) => session.resourceLoader.getSkills().skills.map(({ name }) => name)

for (const trusted of [true, false]) {
  test(`a session with only a loader that ${trusted ? 'trusts' : 'does not trust'} the project uses the settings of the loader`, async (t) => {
    const { root } = projectWithSettings()
    decide(root, !trusted)
    const { settingsManager, resourceLoader } = await loaderFor(root, trusted)
    const { session } = await createAgentSession({ cwd: root, agentDir, resourceLoader, sessionManager: piCodingAgent.SessionManager.inMemory() })
    t.after(() => session.dispose())
    assert.equal(session.settingsManager, settingsManager)
    assert.equal(skillNames(session).includes('project-skill'), trusted)
  })

  test(`a session refuses other settings than a loader that ${trusted ? 'trusts' : 'does not trust'} the project`, async () => {
    const { root } = projectWithSettings()
    const { resourceLoader } = await loaderFor(root, trusted)
    const settingsManager = piCodingAgent.SettingsManager.create(root, agentDir, { projectTrusted: !trusted })
    await assert.rejects(
      createAgentSession({ cwd: root, agentDir, resourceLoader, settingsManager, sessionManager: piCodingAgent.SessionManager.inMemory() }),
      /disagree about trusting the project/,
    )
  })
}

test('a loader of another class keeps what it loaded, and the session does not use the settings of the project', async (t) => {
  const { root } = projectWithSettings()
  const { resourceLoader: inner } = await loaderFor(root, true)
  const resourceLoader = Object.fromEntries(
    Object.getOwnPropertyNames(piCodingAgent.DefaultResourceLoader.prototype)
      .map((name) => [name, (...args: unknown[]) => (inner as unknown as Record<string, (...args: unknown[]) => unknown>)[name](...args)]),
  ) as unknown as piCodingAgent.ResourceLoader
  const { session } = await createAgentSession({ cwd: root, agentDir, resourceLoader, sessionManager: piCodingAgent.SessionManager.inMemory() })
  t.after(() => session.dispose())
  assert.equal(session.settingsManager.getShellPath(), undefined)
  assert.ok(skillNames(session).includes('project-skill'))
})

test('the main() of agent-modes uses one settings manager for the session and its resources', () => {
  const root = project()
  writeFileSync(join(root, '.gsd', 'settings.json'), JSON.stringify({ steeringMode: 'all' }))
  writeFileSync(join(root, '.gsd', 'APPEND_SYSTEM.md'), 'Text of the project.')
  writeSkill(join(root, '.gsd', 'skills'), 'project-skill')
  writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ steeringMode: 'one-at-a-time' }))
  writeFileSync(join(agentDir, 'models.json'), JSON.stringify({ providers: { local: {
    baseUrl: 'http://127.0.0.1:9', api: 'openai-completions', apiKey: 'unused', models: [{ id: 'none' }],
  } } }))
  const seen = join(root, 'seen.json')
  mkdirSync(join(agentDir, 'extensions'))
  writeFileSync(join(agentDir, 'extensions', 'probe.js'), `export default (pi) => pi.on('session_start', (_event, ctx) => {
  require('node:fs').writeFileSync(${JSON.stringify(seen)}, JSON.stringify({ trusted: ctx.isProjectTrusted(), prompt: ctx.getSystemPrompt() }))
})\n`)
  const child = spawnSync(process.execPath, [
    ...process.execArgv.filter((arg) => !arg.startsWith('--test')),
    '--input-type=module', '-e', `const { main } = await import('@gsd/agent-modes'); process.chdir(${JSON.stringify(root)}); await main(['--mode', 'rpc'])`,
    // The catalog also has remote models. PI_OFFLINE of the test run would stop this start.
  ], { cwd: originalCwd, env: { ...process.env, PI_OFFLINE: undefined }, encoding: 'utf8', timeout: 60_000, input: '{"id":"state","type":"get_state"}\n{"id":"commands","type":"get_commands"}\n' })
  assert.ok(existsSync(seen), child.stderr + child.stdout)
  const { trusted, prompt } = JSON.parse(readFileSync(seen, 'utf8'))
  const answers = child.stdout.split('\n').filter((line) => line.startsWith('{')).map((line) => JSON.parse(line))
  const answer = (id: string) => answers.find((line) => line.id === id)?.data
  assert.equal(trusted, true)
  assert.equal(answer('state')?.steeringMode, 'all', child.stdout)
  assert.ok(prompt.includes('Text of the project.'))
  assert.ok(answer('commands').commands.some(({ name }: { name: string }) => name === 'skill:project-skill'), child.stdout)
})

// ─── Overlay of an isolated subagent ────────────────────────────────────────

/**
 * Stand-ins for fuse-overlayfs and fusermount. The mount is a copy of the
 * project. Both write down whether the record existed when they ran.
 */
function overlayPrograms(mount: 'works' | 'fails' = 'works'): () => string[] {
  const log = join(programs, 'log')
  rmSync(programs, { recursive: true, force: true })
  mkdirSync(programs)
  const program = (name: string, text: string) => {
    writeFileSync(join(programs, name), `#!/bin/sh\n${text}\n`)
    chmodSync(join(programs, name), 0o755)
  }
  const note = (merged: string) => `if [ -f "${merged}/../overlay.json" ]; then echo "$(basename "$0") record" >> '${log}'; else echo "$(basename "$0") none" >> '${log}'; fi`
  program('fuse-overlayfs', `${note('$3')}
[ ${mount} = fails ] && { echo 'no overlay here' >&2; exit 1; }
lower=\${2#lowerdir=}
cp -R "\${lower%%,upperdir=*}/." "$3"`)
  program('fusermount', note('$2'))
  process.env.PATH = `${programs}${delimiter}${testEnv.PATH}`
  return () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []
}

for (const flag of [true, false]) {
  test(`an isolated subagent in an overlay gets the ${flag ? 'yes' : 'no'} of its project`, onUnix, async (t) => {
    const calls = overlayPrograms()
    writeFileSync(join(agentDir, 'settings.json'), JSON.stringify({ taskIsolation: { mode: 'fuse-overlay' } }))
    // The extension loader provides `require`; the test runner does not.
    const scope = globalThis as { require?: unknown }
    scope.require = () => piCodingAgent
    t.after(() => { delete scope.require })
    const root = project()
    writeAgent(join(agentDir, 'agents'), 'worker', 'test/user')
    decide(root, flag)
    const start = await subagentStart(root, { isolated: true })
    assert.ok(start)
    assert.equal(dirname(dirname(start.cwd)), join(gsdHome, 'wt', encodeCwd(root)))
    // The arguments are those for the original folder. They never name the mount.
    const expected = projectTrustChildArgs(root)
    assert.match(expected[0], flag ? /^--approve/ : /^--no-approve$/)
    const first = start.args.findIndex((arg) => /^--(no-)?approve/.test(arg))
    assert.deepEqual(start.args.slice(first, first + expected.length), expected)
    assert.ok(!expected.some((arg) => arg.includes(start.cwd)))
    // The record is there before the mount and gone before the unmount.
    assert.deepEqual(calls(), ['fuse-overlayfs record', 'fusermount none'])
    assert.deepEqual(readdirSync(join(gsdHome, 'wt', encodeCwd(root))), [])
  })
}

test('a folder in an overlay belongs to the project of the same folder outside', onUnix, async () => {
  overlayPrograms()
  const root = project()
  const inner = join(root, 'packages', 'app')
  mkdirSync(join(inner, '.gsd'), { recursive: true })
  const { workDir, cleanup } = await createIsolation(root, 'task', 'fuse-overlay')
  assert.equal(projectTrustRoot(workDir), root)
  assert.equal(projectTrustRoot(join(workDir, 'packages')), join(root, 'packages'))
  assert.equal(projectTrustRoot(join(workDir, 'packages', 'app')), inner)
  // A new folder of the subagent has no original.
  mkdirSync(join(workDir, 'new'))
  assert.equal(projectTrustRoot(join(workDir, 'new')), join(workDir, 'new'))
  await cleanup()
  assert.equal(existsSync(dirname(workDir)), false)
})

test('a start folder that is a link has the same place and project as the real folder', onUnix, async () => {
  overlayPrograms()
  const root = project()
  const link = join(base, `link-${count}`)
  symlinkSync(root, link)
  const { workDir, cleanup } = await createIsolation(link, 'task', 'fuse-overlay')
  assert.equal(workDir, join(gsdHome, 'wt', encodeCwd(root), 'task', 'merged'))
  assert.equal(projectTrustRoot(workDir), root)
  await cleanup()
  assert.deepEqual(readdirSync(join(gsdHome, 'wt')), [encodeCwd(root)])
})

test('an overlay counts as the project only when its record matches', onUnix, async () => {
  overlayPrograms()
  const root = project()
  const other = project()
  const { workDir } = await createIsolation(root, 'task', 'fuse-overlay')
  const record = join(dirname(workDir), 'overlay.json')
  const right = JSON.parse(readFileSync(record, 'utf8'))
  assert.deepEqual(right, { folder: root, mount: workDir })
  const wrong: Array<[string, () => void]> = [
    ['another folder', () => writeFileSync(record, JSON.stringify({ ...right, folder: other }))],
    ['another mount', () => writeFileSync(record, JSON.stringify({ ...right, mount: join(other, 'merged') }))],
    ['no mount', () => writeFileSync(record, JSON.stringify({ folder: root }))],
    ['half a record', () => writeFileSync(record, JSON.stringify(right).slice(0, -5))],
    ['no record', () => rmSync(record)],
  ]
  for (const [name, change] of wrong) {
    change()
    assert.equal(projectTrustRoot(workDir), workDir, name)
  }
  writeFileSync(record, JSON.stringify(right))
  assert.equal(projectTrustRoot(workDir), root)

  // Only the merged folder is the copy. A copied task folder has another mount.
  assert.equal(projectTrustRoot(join(dirname(workDir), 'upper')), join(dirname(workDir), 'upper'))
  const copy = join(gsdHome, 'wt', encodeCwd(root), 'copy', 'merged')
  mkdirSync(copy, { recursive: true })
  writeFileSync(join(dirname(copy), 'overlay.json'), JSON.stringify(right))
  assert.equal(projectTrustRoot(copy), copy)
})

test('a failed mount leaves nothing behind', onUnix, async () => {
  const calls = overlayPrograms('fails')
  const root = project()
  await assert.rejects(createIsolation(root, 'task', 'fuse-overlay'), /no overlay here/)
  assert.deepEqual(calls(), ['fuse-overlayfs record'])
  assert.deepEqual(readdirSync(join(gsdHome, 'wt', encodeCwd(root))), [])
})

test('a process that ends with an overlay deletes its record, also when the rest stays', onUnix, () => {
  overlayPrograms()
  const root = project()
  const module = pathToFileURL(resolve(import.meta.dirname, `../resources/extensions/subagent/isolation.${import.meta.filename.endsWith('.ts') ? 'ts' : 'js'}`)).href
  // Without `require` the exit handler cannot do more than delete the record,
  // as with a mount that is busy.
  const result = spawnSync(process.execPath, [...process.execArgv.filter((arg) => !arg.startsWith('--test')), '--input-type=module', '-e',
    `const { createIsolation } = await import(${JSON.stringify(module)})
const { workDir } = await createIsolation(${JSON.stringify(root)}, 'task', 'fuse-overlay')
console.log(JSON.stringify({ workDir, before: (await import('node:fs')).existsSync(workDir + '/../overlay.json') }))`], { encoding: 'utf8', timeout: 60_000 })
  assert.equal(result.status, 0, result.stderr)
  const { workDir, before } = JSON.parse(result.stdout)
  assert.equal(before, true)
  assert.equal(existsSync(join(dirname(workDir), 'overlay.json')), false)
  if (existsSync(workDir)) assert.equal(projectTrustRoot(workDir), workDir)
})
