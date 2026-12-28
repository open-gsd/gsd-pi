import assert from 'node:assert/strict'
import { copyFileSync, linkSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { compareSnapshots } = require('../check-pi-overlay-snapshot.cjs')

function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'pi-overlay-'))
  const rel = 'packages/pi-ai/src/providers/fake.ts'
  mkdirSync(join(root, 'packages/pi-ai/src/providers'), { recursive: true })
  mkdirSync(join(root, 'scripts/pi-overlay/packages/pi-ai/src/providers'), { recursive: true })
  writeFileSync(join(root, rel), 'same\n')
  writeFileSync(join(root, 'scripts/pi-overlay', rel), 'same\n')
  return { root, rel }
}

test('identical snapshot bytes pass', () => {
  const { root, rel } = fixture()
  try {
    const errors = compareSnapshots(root, [rel], 'scripts/pi-overlay')
    assert.deepEqual(errors, [])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a changed snapshot byte fails and names the path', () => {
  const { root, rel } = fixture()
  try {
    writeFileSync(join(root, 'scripts/pi-overlay', rel), 'changed\n')
    const errors = compareSnapshots(root, [rel], 'scripts/pi-overlay')
    assert.equal(errors.length, 1)
    assert.match(errors[0], /packages\/pi-ai\/src\/providers\/fake\.ts/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('a missing snapshot fails', () => {
  const { root, rel } = fixture()
  try {
    rmSync(join(root, 'scripts/pi-overlay', rel))
    const errors = compareSnapshots(root, [rel], 'scripts/pi-overlay')
    assert.equal(errors.length, 1)
    assert.match(errors[0], /missing snapshot/)
    assert.match(errors[0], /fake\.ts/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('conflict markers in an overlay file fail, also when the engine has the same bytes', (t) => {
  const { root, rel } = fixture()
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const compare = (content) => {
    for (const base of [root, join(root, 'scripts/pi-overlay')]) writeFileSync(join(base, rel), content)
    return compareSnapshots(root, [rel], 'scripts/pi-overlay')
  }
  for (const marker of ['<<<<<<< GSD', '||||||| Pi v1.0.0', '>>>>>>> Pi v2.0.0']) {
    assert.deepEqual(compare(`a\n${marker}\nb\n`), [`unresolved conflict markers ${rel}`])
  }
  assert.deepEqual(compare('Title\n=======\nconst a = "<<<<<<< GSD"\n'), [])
})

for (const side of ['source', 'overlay']) {
  for (const kind of ['directory', 'file']) {
    test(`catalog refresh rejects a linked ${side} ${kind} before any writes`, (t) => {
      const { root } = fixture()
      t.after(() => rmSync(root, { recursive: true, force: true }))
      const src = 'packages/pi-ai/src'
      const overlay = join(root, 'scripts/pi-overlay')
      const outside = join(root, 'outside')
      mkdirSync(outside)
      copyFileSync(join(import.meta.dirname, '../check-pi-overlay-snapshot.cjs'), join(root, 'scripts/check-pi-overlay-snapshot.cjs'))
      writeFileSync(join(root, 'scripts/pi-seam.json'), '{}')
      writeFileSync(join(root, 'scripts/pi-upstream.json'), JSON.stringify({
        patchAllowlist: [`${src}/models.generated.ts`, `${src}/providers/data/**`],
      }))
      for (const base of [root, overlay]) {
        const linked = (base === root) === (side === 'source')
        const data = join(base, src, 'providers/data')
        const content = base === root ? 'new' : 'old'
        writeFileSync(join(base, src, 'models.generated.ts'), content)
        if (linked && kind === 'directory') symlinkSync(outside, data, 'junction')
        else mkdirSync(data)
        const file = join(data, 'provider.json')
        if (linked && kind === 'file') {
          const target = join(outside, 'provider.json')
          writeFileSync(target, content)
          if (process.platform === 'win32') linkSync(target, file)
          else symlinkSync(target, file)
        } else writeFileSync(file, content)
      }
      const retired = join(overlay, src, 'providers/data/retired.json')
      writeFileSync(retired, 'keep')
      const result = spawnSync(process.execPath, ['scripts/check-pi-overlay-snapshot.cjs', '--refresh-catalog'], {
        cwd: root, encoding: 'utf8',
      })
      assert.notEqual(result.status, 0)
      assert.match(result.stderr, /expected an ordinary (file|directory)/)
      assert.equal(readFileSync(join(overlay, src, 'models.generated.ts'), 'utf8'), 'old')
      assert.equal(readFileSync(join(overlay, src, 'providers/data/provider.json'), 'utf8'), 'old')
      assert.equal(readFileSync(retired, 'utf8'), 'keep')
    })
  }
}

test('the repo overlay matches the checked-in engine', () => {
  const repo = join(import.meta.dirname, '..', '..')
  const code = spawnSync(process.execPath, ['scripts/check-pi-overlay-snapshot.cjs'], {
    cwd: repo,
    encoding: 'utf8',
  })
  assert.equal(code.status, 0, code.stderr || code.stdout)
})
