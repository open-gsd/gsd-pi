import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { ExtensionCommandContext } from '@gsd/pi-coding-agent'
import { handleImportClaude } from '../commands-prefs-wizard.ts'
import { _clearGsdRootCache } from '../paths.ts'
import { parsePreferencesMarkdown } from '../preferences.ts'

/** An empty project, and a home folder with one Claude skill. */
function createProject(t: TestContext) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'gsd-import-approval-')))
  const project = join(base, 'project')
  const home = join(base, 'home')
  const skill = join(home, '.claude', 'skills', 'example')
  mkdirSync(join(project, '.gsd'), { recursive: true })
  mkdirSync(skill, { recursive: true })
  writeFileSync(join(skill, 'SKILL.md'), '---\nname: example\ndescription: Example\n---\nExample\n')

  const cwd = process.cwd()
  const names = ['HOME', 'USERPROFILE', 'GSD_HOME', 'GIT_CEILING_DIRECTORIES'] as const
  const saved = names.map((name) => [name, process.env[name]] as const)
  t.after(() => {
    process.chdir(cwd)
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name]
      else process.env[name] = value
    }
    _clearGsdRootCache()
    rmSync(base, { recursive: true, force: true })
  })
  Object.assign(process.env, { HOME: home, USERPROFILE: home, GSD_HOME: join(home, '.gsd'), GIT_CEILING_DIRECTORIES: base })
  process.chdir(project)
  _clearGsdRootCache()
  return { preferences: join(project, '.gsd', 'PREFERENCES.md'), settings: join(project, '.gsd', 'settings.json'), skill }
}

function createContext(trusted: boolean) {
  const answers = ['Skills only', 'Import all discovered', 'Always use when relevant']
  const messages: string[] = []
  const ctx = {
    isProjectTrusted: () => trusted,
    ui: { select: async () => answers.shift(), notify: (message: string) => { messages.push(message) } },
    waitForIdle: async () => {},
    reload: async () => {},
  } as unknown as ExtensionCommandContext
  return { ctx, messages }
}

test('an import into a project that is not trusted changes no file', async (t) => {
  const { preferences, settings } = createProject(t)
  const { ctx, messages } = createContext(false)
  await handleImportClaude(ctx, 'project')
  assert.equal(existsSync(preferences), false)
  assert.equal(existsSync(settings), false)
  assert.deepEqual(messages, ['Project is not trusted. Nothing was imported.'])

  writeFileSync(preferences, '---\nversion: 1\n---\nMine\n')
  await handleImportClaude(ctx, 'project')
  assert.equal(readFileSync(preferences, 'utf8'), '---\nversion: 1\n---\nMine\n')
  assert.equal(existsSync(settings), false)
})

test('an import into a trusted project writes the preferences and the settings', async (t) => {
  const { preferences, settings, skill } = createProject(t)
  await handleImportClaude(createContext(true).ctx, 'project')
  // Both files escape the backslashes of a Windows path.
  assert.deepEqual(parsePreferencesMarkdown(readFileSync(preferences, 'utf8'))?.always_use_skills, [skill])
  assert.deepEqual((JSON.parse(readFileSync(settings, 'utf8')) as { skills?: string[] }).skills, [skill])
})
