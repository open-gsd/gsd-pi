import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import config from '../pi-upstream.json' with { type: 'json' }

const agent = 'packages/pi-coding-agent'

function write(base, file, content) {
  mkdirSync(join(base, file, '..'), { recursive: true })
  writeFileSync(join(base, file), content)
}

function writeStage(stage) {
  for (const pkg of Object.values(config.packageMap)) {
    write(stage, `${pkg}/package.json`, '{}\n')
    write(stage, `${pkg}/src/index.ts`, 'export {}\n')
  }
}

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'pi-install-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repo = join(root, 'repo')
  const stage = join(root, 'stage')
  mkdirSync(join(repo, 'scripts'), { recursive: true })
  for (const file of ['install-pi-engine-from-dest.cjs', 'apply-gsd-pi-package-json.cjs', 'pi-paths.cjs']) {
    copyFileSync(join(import.meta.dirname, '..', file), join(repo, 'scripts', file))
  }
  writeStage(stage)
  for (const pkg of Object.values(config.packageMap)) {
    write(repo, `${pkg}/package.json`, '{}\n')
  }
  const install = (dest = stage) => spawnSync(process.execPath, ['scripts/install-pi-engine-from-dest.cjs', '--dest', dest], { cwd: repo, encoding: 'utf8' })
  return { root, repo, stage, install }
}

test('the installer copies the reference page with its generator and keeps the other scripts', (t) => {
  const { repo, stage, install } = fixture(t)
  write(stage, `${agent}/docs/models-configuration.md`, 'new page\n')
  write(stage, `${agent}/scripts/generate-references.ts`, 'import { a } from "@earendil-works/pi-ai/schema";\nimport { b } from "../src/b.ts";\n')
  write(stage, `${agent}/scripts/generate-schemas.ts`, 'Pi\n')
  write(repo, `${agent}/docs/models-configuration.md`, 'old page\n')
  write(repo, `${agent}/docs/retired.md`, 'old page\n')
  write(repo, `${agent}/scripts/generate-schemas.ts`, 'GSD\n')

  const result = install()
  assert.equal(result.status, 0, result.stderr)
  const read = (file) => readFileSync(join(repo, agent, file), 'utf8')
  assert.equal(read('docs/models-configuration.md'), 'new page\n')
  assert.throws(() => read('docs/retired.md'), { code: 'ENOENT' })
  assert.equal(read('scripts/generate-references.ts'), 'import { a } from "@gsd/pi-ai/schema";\nimport { b } from "../src/b.ts";\n')
  assert.equal(read('scripts/generate-schemas.ts'), 'GSD\n')
})

for (const path of ['scripts/generate-references.ts', 'docs']) {
  test(`the installer refuses a staged link at ${path} before it changes the engine`, { skip: process.platform === 'win32' }, (t) => {
    const { root, repo, stage, install } = fixture(t)
    write(root, 'outside/page.ts', 'import "@earendil-works/pi-ai"\n')
    mkdirSync(join(stage, agent, path, '..'), { recursive: true })
    symlinkSync(join(root, path === 'docs' ? 'outside' : 'outside/page.ts'), join(stage, agent, path))
    const result = install()
    assert.equal(result.status, 1)
    assert.match(result.stderr, new RegExp(`this is a link or a device: "${agent}/${path}"`))
    assert.equal(existsSync(join(repo, 'packages/pi-ai/src')), false)
    // allow-source-grep: the test wrote this file, and the installer must not change it
    assert.equal(readFileSync(join(root, 'outside/page.ts'), 'utf8'), 'import "@earendil-works/pi-ai"\n')
  })
}

test('the installer refuses a staging folder in the repository, also through a link', (t) => {
  const { root, repo, install } = fixture(t)
  symlinkSync(repo, join(root, 'link'), 'junction')
  for (const dest of [join(repo, '..stage'), join(root, 'link')]) {
    const result = install(dest)
    assert.equal(result.status, 1)
    assert.match(result.stderr, /outside the repo/)
  }
})

test('the installer refuses a complete staging folder that contains the repository', (t) => {
  const { root, repo, install } = fixture(t)
  writeStage(root)
  const result = install(root)
  assert.equal(result.status, 1)
  assert.match(result.stderr, /not a folder that contains the repo/)
  assert.equal(existsSync(join(repo, 'packages/pi-ai/src')), false)
})
