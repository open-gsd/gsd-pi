import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const script = join(import.meta.dirname, '../verify-pi-patches.cjs')

test('a theme file is compared with the place where Pi keeps it', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pi-patches-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const commit = (cwd) => {
    execFileSync('git', ['init', '-q'], { cwd })
    execFileSync('git', ['add', '-A'], { cwd })
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org', 'commit', '-qm', 'x'], { cwd })
  }
  const cache = join(root, '.cache/pi-upstream')
  const upstream = join(cache, 'packages/coding-agent/src/modes/interactive/theme')
  const local = join(root, 'packages/pi-coding-agent/src/theme')
  const file = join(local, 'theme-controller.ts')
  for (const dir of [upstream, local, join(root, 'scripts')]) mkdirSync(dir, { recursive: true })
  copyFileSync(script, join(root, 'scripts/verify-pi-patches.cjs'))
  writeFileSync(join(root, 'scripts/pi-upstream.json'), JSON.stringify({
    repository: join(root, 'absent'), pinnedRef: 'v1.0.0', patchAllowlist: ['packages/pi-ai/src/index.ts'],
  }))
  writeFileSync(join(upstream, 'theme-controller.ts'), 'import { a } from "./a.ts"\nexport const version = 2\n')
  commit(cache)
  execFileSync('git', ['tag', 'v1.0.0'], { cwd: cache })
  writeFileSync(join(root, '.gitignore'), '.cache\n')
  writeFileSync(file, 'export const version = 1\n')
  commit(root)
  const verify = () => spawnSync(process.execPath, ['scripts/verify-pi-patches.cjs'], {
    cwd: root, encoding: 'utf8', env: { ...process.env, VERIFY_PI_PATCHES_BASE: 'HEAD', VERIFY_PI_PATCHES_BRANCH: '' },
  })

  writeFileSync(file, 'import { a } from "./a.js"\nexport const version = 2\n')
  const same = verify()
  assert.equal(same.status, 0, same.stderr)
  assert.match(same.stderr, /passed \(1 changed file/)

  writeFileSync(file, 'import { a } from "./a.js"\nexport const version = 3\n')
  const changed = verify()
  assert.equal(changed.status, 1, changed.stderr)
  assert.match(changed.stderr, /packages\/pi-coding-agent\/src\/theme\/theme-controller\.ts/)
})
