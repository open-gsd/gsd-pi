import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import config from '../pi-upstream.json' with { type: 'json' }

test('the installer copies the reference page with its generator and keeps the other scripts', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pi-install-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repo = join(root, 'repo')
  const stage = join(root, 'stage')
  mkdirSync(join(repo, 'scripts'), { recursive: true })
  for (const file of ['install-pi-engine-from-dest.cjs', 'apply-gsd-pi-package-json.cjs', 'normalize-pi-imports.cjs']) {
    copyFileSync(join(import.meta.dirname, '..', file), join(repo, 'scripts', file))
  }
  const write = (base, file, content) => {
    mkdirSync(join(base, file, '..'), { recursive: true })
    writeFileSync(join(base, file), content)
  }
  for (const pkg of Object.values(config.packageMap)) {
    write(stage, `${pkg}/package.json`, '{}\n')
    write(stage, `${pkg}/src/index.ts`, 'export {}\n')
    write(repo, `${pkg}/package.json`, '{}\n')
  }
  const agent = 'packages/pi-coding-agent'
  write(stage, `${agent}/docs/models-configuration.md`, 'new page\n')
  write(stage, `${agent}/scripts/generate-references.ts`, 'import { a } from "@earendil-works/pi-ai/schema";\nimport { b } from "../src/b.ts";\n')
  write(stage, `${agent}/scripts/generate-schemas.ts`, 'Pi\n')
  write(repo, `${agent}/docs/models-configuration.md`, 'old page\n')
  write(repo, `${agent}/docs/retired.md`, 'old page\n')
  write(repo, `${agent}/scripts/generate-schemas.ts`, 'GSD\n')

  const result = spawnSync(process.execPath, ['scripts/install-pi-engine-from-dest.cjs', '--dest', stage], { cwd: repo, encoding: 'utf8' })
  assert.equal(result.status, 0, result.stderr)
  const read = (file) => readFileSync(join(repo, agent, file), 'utf8')
  assert.equal(read('docs/models-configuration.md'), 'new page\n')
  assert.throws(() => read('docs/retired.md'), { code: 'ENOENT' })
  assert.equal(read('scripts/generate-references.ts'), 'import { a } from "@gsd/pi-ai/schema";\nimport { b } from "../src/b.ts";\n')
  assert.equal(read('scripts/generate-schemas.ts'), 'GSD\n')
})
