import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { getLoadedSkills } from '@gsd/pi-coding-agent'
import { buildResourceLoader } from '../resource-loader.ts'

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), 'gsd-claude-skills-'))
  const cwd = join(home, 'project')
  const agent = join(home, '.gsd', 'agent')
  const previous = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
  const original = process.cwd()
  t.after(() => {
    process.chdir(original)
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(home, { recursive: true, force: true })
  })
  mkdirSync(cwd)
  process.chdir(cwd)
  process.env.HOME = process.env.USERPROFILE = home

  function skill(root: string, name: string, description = name) {
    const dir = join(root, 'skills', name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), ['---', 'name: ' + name, 'description: ' + description, '---', 'Body'].join('\n'))
  }
  skill(agent, 'handoff', 'bundled')
  skill(join(cwd, '.claude'), 'handoff', 'foreign')
  skill(join(cwd, '.claude'), 'project-skill')
  skill(join(home, '.claude'), 'user-skill')
  skill(join(home, '.claude'), 'gsd-plan')
  writeFileSync(join(home, '.claude', 'gsd-file-manifest.json'), JSON.stringify({ files: { 'skills/gsd-plan/SKILL.md': 'hash' } }))
  return { home, agent, cwd, skill }
}

test('Claude skills load after bundled skills and the cache agrees with the catalog', async t => {
  const { agent } = fixture(t)
  const loader = await buildResourceLoader(agent)
  await loader.reload()
  const expected = ['bundled', 'project-skill', 'user-skill']
  assert.deepEqual(loader.getSkills().skills.map(skill => skill.description).sort(), expected)
  assert.deepEqual(getLoadedSkills().map(skill => skill.description).sort(), expected)
})

test('starting in the home directory loads the user skill once', async t => {
  const { home, agent } = fixture(t)
  // When the folders coincide, only user settings should select the user skill.
  writeFileSync(join(home, '.gsd', 'settings.json'), JSON.stringify({ skills: ['!user-skill'] }))
  process.chdir(home)
  const loader = await buildResourceLoader(agent)
  await loader.reload()
  assert.deepEqual(loader.getSkills().skills.map(skill => skill.name).sort(), ['handoff', 'user-skill'])
})

test('the loader skips declaration files', async t => {
  const { agent } = fixture(t)
  mkdirSync(join(agent, 'extensions'))
  writeFileSync(join(agent, 'extensions', 'types.d.ts'), 'declare const test: unknown')
  const loader = await buildResourceLoader(agent)
  await loader.reload()
  assert.deepEqual(loader.getExtensions().errors, [])
})

for (const bare of [false, true]) {
  test('keeps the appended prompt with bare=' + bare, async t => {
    const { agent } = fixture(t)
    const loader = await buildResourceLoader(agent, { bare, appendSystemPrompt: ['child instructions'] })
    await loader.reload()
    if (bare) assert.deepEqual(loader.getSkills().skills, [])
    assert.deepEqual(loader.getAppendSystemPrompt(), ['child instructions'])
  })
}

test('skill folders follow the project settings', async t => {
  const { home, agent, cwd, skill } = fixture(t)
  mkdirSync(join(cwd, '.gsd'))
  writeFileSync(join(cwd, '.gsd', 'settings.json'), JSON.stringify({ skills: ['!project-skill'] }))
  writeFileSync(join(agent, 'settings.json'), JSON.stringify({ skills: ['!**/noskill/**'] }))
  skill(join(home, '.claude'), 'noskill')
  writeFileSync(join(home, '.claude', 'skills', 'README.md'), '---\ndescription: loose\n---\nBody')
  const loader = await buildResourceLoader(agent)
  await loader.reload()
  assert.deepEqual(loader.getSkills().skills.map(skill => skill.name).sort(), ['handoff', 'user-skill'])
})

test('project Claude skills precede user .agents skills, then user Claude skills', async t => {
  const { home, agent, cwd, skill } = fixture(t)
  mkdirSync(join(cwd, '.git'))
  skill(join(home, '.agents'), 'project-skill', 'lower priority')
  skill(join(home, '.agents'), 'user-skill', 'user agents')
  const loader = await buildResourceLoader(agent)
  await loader.reload()
  assert.deepEqual(loader.getSkills().skills.map(skill => skill.description).sort(), ['bundled', 'project-skill', 'user agents'])
})
