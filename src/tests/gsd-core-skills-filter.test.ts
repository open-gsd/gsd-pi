import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { getLoadedSkills, loadSkills } from '@gsd/pi-coding-agent'

function fixture(t: TestContext) {
  const cwd = mkdtempSync(join(tmpdir(), 'gsd-core-skills-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const root = join(cwd, '.agents')
  const skills = join(root, 'skills')
  mkdirSync(skills, { recursive: true })

  function skill(base: string, name: string) {
    const dir = join(base, 'skills', name)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'SKILL.md'), ['---', 'name: ' + name, 'description: test', '---', 'Body'].join('\n'))
    return dir
  }

  function load() {
    const result = loadSkills({ cwd, agentDir: join(cwd, 'agent'), includeDefaults: false, skillPaths: [skills] })
    assert.deepEqual(getLoadedSkills(), result.skills)
    return result.skills.map(skill => skill.name).sort()
  }

  return { cwd, root, skills, skill, load }
}

test('only gsd-* skills listed by the installer are omitted from the catalog and cache', t => {
  const { root, skill, load } = fixture(t)
  skill(root, 'gsd-plan')
  skill(root, 'gsd-mine')
  skill(root, 'other')
  writeFileSync(join(root, 'gsd-file-manifest.json'), JSON.stringify({
    files: { 'skills/gsd-plan/SKILL.md': 'hash', 'skills/other/SKILL.md': 'hash' },
  }))
  assert.deepEqual(load(), ['gsd-mine', 'other'])
})

test('a symlink to a gsd-core checkout keeps its ownership', t => {
  const { cwd, skills, skill, load } = fixture(t)
  const checkout = join(cwd, 'checkout')
  const dir = skill(checkout, 'gsd-plan')
  writeFileSync(join(checkout, 'package.json'), JSON.stringify({ name: '@opengsd/gsd-core' }))
  symlinkSync(dir, join(skills, 'gsd-plan'), 'junction')
  assert.deepEqual(load(), [])
})

test('a broken installer manifest does not hide a user skill', t => {
  const { root, skill, load } = fixture(t)
  skill(root, 'gsd-mine')
  writeFileSync(join(root, 'gsd-file-manifest.json'), '{')
  assert.deepEqual(load(), ['gsd-mine'])
})
