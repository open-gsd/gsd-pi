import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createRequire } from 'node:module'

const { differences } = createRequire(import.meta.url)('../pi-paths.cjs')
const scripts = join(import.meta.dirname, '..')

function tempDir(t) {
  const root = mkdtempSync(join(tmpdir(), 'pi-engine-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}

function write(root, file, content = 'same\n') {
  mkdirSync(join(root, file, '..'), { recursive: true })
  writeFileSync(join(root, file), content)
}

test('the engine comparison names each path that is not the same', (t) => {
  const root = tempDir(t)
  const [here, there] = [join(root, 'here'), join(root, 'there')]
  for (const base of [here, there]) {
    write(base, 'pkg/src/deep/equal.ts')
    write(base, 'pkg/package.json')
  }
  assert.deepEqual(differences(here, there, 'pkg'), [])
  assert.deepEqual(differences(here, there, 'pkg/package.json'), [])
  assert.deepEqual(differences(here, there, 'pkg/docs'), [])

  write(here, 'pkg/src/deep/changed.ts', Buffer.from([0, 0xff, 1]))
  write(there, 'pkg/src/deep/changed.ts', Buffer.from([0, 0xfe, 1]))
  write(here, 'pkg/src/only-here.ts')
  write(there, 'pkg/src/only-there.ts')
  write(here, 'pkg/src/kind')
  write(there, 'pkg/src/kind/file.ts')
  mkdirSync(join(root, 'target'))
  for (const base of [here, there]) symlinkSync(join(root, 'target'), join(base, 'pkg/src/link'), 'junction')
  assert.deepEqual(differences(here, there, 'pkg'), [
    '"pkg/src/deep/changed.ts" has other content in the rebuilt engine',
    '"pkg/src/kind" is a file here and a folder in the rebuilt engine',
    '"pkg/src/link" is a link or a device here and a link or a device in the rebuilt engine',
    '"pkg/src/only-here.ts" is a file here and missing in the rebuilt engine',
    '"pkg/src/only-there.ts" is missing here and a file in the rebuilt engine',
  ])
})

test('the engine comparison names a file whose name is not valid text', { skip: process.platform !== 'linux' && 'the system refuses such a name' }, (t) => {
  const root = tempDir(t)
  for (const base of ['here', 'there']) write(root, `${base}/pkg/equal.ts`)
  for (const base of ['here', 'there']) {
    const file = Buffer.concat([Buffer.from(join(root, base, 'pkg/extra-')), Buffer.from([0xff])])
    writeFileSync(file, '')
    const found = differences(join(root, 'here'), join(root, 'there'), 'pkg')
    unlinkSync(file)
    assert.deepEqual(found, ['"pkg/extra-\\ufffd" is in a folder, but its name is not valid text'])
  }
})

// Runs the real check in a small repository, with stubs for staging and the installer.
function verify(t, { install = '', sync = '', args = [] }) {
  const root = tempDir(t)
  const pkg = 'packages/pi-ai'
  write(root, `${pkg}/package.json`)
  write(root, 'scripts/pi-upstream.json', JSON.stringify({ pinnedRef: 'v1.0.0', packageMap: { 'packages/ai': pkg } }))
  write(root, 'scripts/sync-pi-engine.cjs', sync)
  write(root, 'scripts/install-pi-engine-from-dest.cjs', install)
  write(root, 'scripts/apply-gsd-pi-package-json.cjs')
  for (const file of ['verify-pi-engine.mjs', 'pi-paths.cjs']) copyFileSync(join(scripts, file), join(root, 'scripts', file))
  // No outside program, such as diff, is on the path.
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== 'PATH'))
  return spawnSync(process.execPath, [...args, join(root, 'scripts/verify-pi-engine.mjs')], { cwd: root, encoding: 'utf8', env: { ...env, PATH: root } })
}

test('the engine check compares without an outside program', (t) => {
  const equal = verify(t, {})
  assert.equal(equal.status, 0, equal.stderr)
  assert.match(equal.stdout, /reproduced all 1 engine packages/)
  const changed = verify(t, { install: "require('fs').writeFileSync(require('path').join(__dirname, '../packages/pi-ai/package.json'), 'changed')" })
  assert.equal(changed.status, 1)
  assert.equal(changed.stderr, '"packages/pi-ai/package.json" has other content in the rebuilt engine\n')
  assert.equal(changed.stdout, '')
})

test('the engine check says why a command did not start', (t) => {
  const result = verify(t, { args: ['--import', 'data:text/javascript,process.execPath="missing-program"'] })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /missing-program ENOENT/)
})

test('the engine check says that a command was killed', { skip: process.platform === 'win32' && 'Windows gives a killed process an exit code' }, (t) => {
  const result = verify(t, { sync: "process.kill(process.pid, 'SIGKILL')" })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /SIGKILL/)
})

test('the engine check names a command that failed and its exit code in one line', (t) => {
  for (const [sync, reason] of [['process.exit(4)', ''], ["console.error('reason'); process.exit(4)", 'reason\n']]) {
    const result = verify(t, { sync })
    assert.equal(result.status, 1)
    assert.ok(result.stderr.startsWith(`${reason}Command failed: `), result.stderr)
    assert.match(result.stderr.slice(reason.length), /^[^\n]*sync-pi-engine\.cjs[^\n]* \(exit code 4\)\n$/)
  }
})
