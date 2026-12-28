import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, symlinkSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { syncDestination, upstreamChanged, applyPostVendorDeletes, applySeamImportRewrites } = require('../sync-pi-engine.cjs')
const repo = join(import.meta.dirname, '..', '..')
const { pinnedRef } = require('../pi-upstream.json')
const pkgPath = join(repo, 'packages/pi-coding-agent/package.json')

function copyScripts(fixture) {
  mkdirSync(join(fixture, 'scripts'), { recursive: true })
  for (const file of ['sync-pi-engine.cjs', 'vendor-pi.cjs', 'normalize-pi-imports.cjs', 'check-pi-overlay-snapshot.cjs', 'pi-paths.cjs', 'pi-seam.json']) {
    copyFileSync(join(repo, 'scripts', file), join(fixture, 'scripts', file))
  }
  // The scripts use the repository's TypeScript.
  symlinkSync(join(repo, 'node_modules'), join(fixture, 'node_modules'), 'junction')
}

function runCli(args) {
  return spawnSync(process.execPath, ['scripts/sync-pi-engine.cjs', ...args], {
    cwd: repo,
    encoding: 'utf8',
  })
}

test('no flags exits non-zero and leaves the coding-agent manifest alone', () => {
  const before = readFileSync(pkgPath)
  const result = runCli([])
  assert.notEqual(result.status, 0)
  assert.equal(readFileSync(pkgPath).equals(before), true)
})

test('dry-run exits 0 and leaves the coding-agent manifest alone', () => {
  const before = readFileSync(pkgPath)
  const result = runCli(['--dry-run'])
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.split('\n')[0], 'pin ' + pinnedRef)
  assert.match(result.stdout, /scripts\/pi-seam\.json/)
  assert.equal(readFileSync(pkgPath).equals(before), true)
  assert.match(readFileSync(pkgPath, 'utf8'), /"configDir": "\.gsd"/)
})

test('dry-run --ref prints that ref without requiring it to exist', () => {
  const before = readFileSync(pkgPath)
  const result = runCli(['--dry-run', '--ref', 'v1.2.3'])
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /v1\.2\.3/)
  assert.equal(readFileSync(pkgPath).equals(before), true)
})

test('in-process sync keeps .gsd and writes the overlay bytes', () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-sync-'))
  try {
    const upstream = join(root, 'upstream')
    const dest = join(root, 'dest')
    const overlay = join(root, 'overlay')
    const rel = 'src/keep.ts'
    mkdirSync(join(upstream, 'src'), { recursive: true })
    mkdirSync(join(dest), { recursive: true })
    mkdirSync(join(overlay, 'src'), { recursive: true })
    writeFileSync(join(upstream, 'package.json'), JSON.stringify({
      name: '@earendil-works/pi-ai',
      piConfig: { name: 'pi', configDir: '.pi' },
      publishConfig: { access: 'public' },
    }))
    writeFileSync(join(upstream, 'src/keep.ts'), 'upstream\n')
    writeFileSync(join(dest, 'package.json'), JSON.stringify({
      name: '@gsd/pi-ai',
      piConfig: { name: 'gsd', configDir: '.gsd' },
      gsd: { linkable: true },
    }))
    writeFileSync(join(overlay, rel), 'overlay\n')

    syncDestination({
      upstreamRoot: upstream,
      destRoot: dest,
      overlayRoot: overlay,
      files: [rel],
      gsdName: '@gsd/pi-ai',
    })

    const merged = JSON.parse(readFileSync(join(dest, 'package.json'), 'utf8'))
    assert.equal(merged.piConfig.configDir, '.gsd')
    assert.equal(merged.gsd.linkable, true)
    assert.equal(merged.publishConfig, undefined)
    assert.equal(readFileSync(join(dest, rel), 'utf8'), 'overlay\n')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('dest inside the repo exits non-zero and leaves the manifest alone', () => {
  const before = readFileSync(pkgPath)
  const result = runCli(['--dest', join(repo, 'packages', 'pi-coding-agent')])
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /outside the repo/)
  assert.equal(readFileSync(pkgPath).equals(before), true)
})

test('an external dest uses the override checkout and does not touch the repo manifest', () => {
  const upstream = mkdtempSync(join(tmpdir(), 'pi-upstream-override-'))
  const dest = mkdtempSync(join(tmpdir(), 'pi-sync-dest-'))
  const before = readFileSync(pkgPath)
  try {
    const git = (args) => execFileSync('git', args, { cwd: upstream })
    git(['init'])
    git(['config', 'user.email', 'pi-sync@example.com'])
    git(['config', 'user.name', 'pi-sync'])
    for (const dir of ['packages/agent', 'packages/ai', 'packages/tui', 'packages/coding-agent', 'packages/schema', 'packages/telemetry', 'packages/mcp', 'packages/codemode']) {
      mkdirSync(join(upstream, dir), { recursive: true })
      writeFileSync(join(upstream, dir, 'package.json'), JSON.stringify({
        name: '@earendil-works/placeholder',
        piConfig: { configDir: '.pi' },
        publishConfig: { access: 'public' },
      }))
      writeFileSync(join(upstream, dir, 'marker.txt'), 'upstream\n')
    }
    mkdirSync(join(upstream, 'packages/coding-agent/src/modes'), { recursive: true })
    writeFileSync(join(upstream, 'packages/coding-agent/src/modes/leftover.ts'), 'x\n')
    writeFileSync(join(upstream, 'packages/coding-agent/src/keep.ts'), 'keep\n')
    git(['add', '.'])
    git(['commit', '-m', 'pin'])
    git(['tag', pinnedRef])
    // Exercise the CLI against the fixture's own pin, leaving the real manifest intact.
    const fixture = join(upstream, 'fixture')
    copyScripts(fixture)
    for (const dir of ['packages', 'scripts/pi-overlay']) {
      symlinkSync(join(repo, dir), join(fixture, dir), 'junction')
    }
    const pinnedCommit = git(['rev-parse', 'HEAD']).toString().trim()
    writeFileSync(join(fixture, 'scripts/pi-upstream.json'), JSON.stringify({ ...require('../pi-upstream.json'), pinnedCommit }))
    const result = spawnSync(process.execPath, ['scripts/sync-pi-engine.cjs', '--dest', dest], {
      cwd: fixture,
      encoding: 'utf8',
      env: { ...process.env, GSD_PI_UPSTREAM_ROOT: upstream },
    })
    assert.equal(result.status, 0, result.stderr)
    assert.doesNotMatch(result.stderr, /Model data/)
    const aiPath = join(dest, 'packages', 'pi-ai', 'package.json')
    const codingPath = join(dest, 'packages', 'pi-coding-agent', 'package.json')
    for (const file of [
      'packages/pi-ai/src/utils/agent-shim.ts',
      'packages/pi-coding-agent/src/core/extensions/types.ts',
      'packages/pi-coding-agent/src/core/extensions/before-agent-start-context.ts',
      'packages/pi-coding-agent/src/theme/theme.ts',
    ]) {
      assert.deepEqual(readFileSync(join(dest, file)), readFileSync(join(repo, file)), file)
    }
    const ai = JSON.parse(readFileSync(aiPath, 'utf8'))
    const coding = JSON.parse(readFileSync(codingPath, 'utf8'))
    assert.equal(ai.name, '@gsd/pi-ai')
    assert.equal(coding.name, '@gsd/pi-coding-agent')
    assert.equal(coding.piConfig.configDir, '.gsd')
    assert.equal(coding.publishConfig, undefined)
    assert.equal(existsSync(join(dest, 'packages', 'pi-ai', 'src', 'providers', 'fake.ts')), true)
    assert.equal(existsSync(join(dest, 'packages', 'pi-coding-agent', 'src', 'modes')), false)
    assert.equal(existsSync(join(dest, 'packages', 'pi-coding-agent', 'src', 'keep.ts')), true)
    assert.equal(readFileSync(pkgPath).equals(before), true)
  } finally {
    rmSync(upstream, { recursive: true, force: true })
    rmSync(dest, { recursive: true, force: true })
  }
})

test('--ref that is not the fixture tag exits non-zero and leaves the manifest alone', () => {
  const upstream = mkdtempSync(join(tmpdir(), 'pi-upstream-badref-'))
  const dest = mkdtempSync(join(tmpdir(), 'pi-sync-badref-dest-'))
  const before = readFileSync(pkgPath)
  try {
    const git = (args) => execFileSync('git', args, { cwd: upstream })
    git(['init'])
    git(['config', 'user.email', 'pi-sync@example.com'])
    git(['config', 'user.name', 'pi-sync'])
    for (const dir of ['packages/agent', 'packages/ai', 'packages/tui', 'packages/coding-agent', 'packages/schema', 'packages/telemetry', 'packages/mcp', 'packages/codemode']) {
      mkdirSync(join(upstream, dir), { recursive: true })
      writeFileSync(join(upstream, dir, 'package.json'), '{}\n')
    }
    git(['add', '.'])
    git(['commit', '-m', 'pin'])
    git(['tag', pinnedRef])
    const result = spawnSync(process.execPath, ['scripts/sync-pi-engine.cjs', '--dest', dest, '--ref', 'v9.9.9'], {
      cwd: repo,
      encoding: 'utf8',
      env: { ...process.env, GSD_PI_UPSTREAM_ROOT: upstream },
    })
    assert.notEqual(result.status, 0)
    const after = readFileSync(pkgPath)
    assert.equal(after.equals(before), true)
  } finally {
    rmSync(upstream, { recursive: true, force: true })
    rmSync(dest, { recursive: true, force: true })
  }
})

test('post-vendor deletes remove seam paths only under the given src root', () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-seam-delete-'))
  try {
    const src = join(root, 'src')
    mkdirSync(join(src, 'modes'), { recursive: true })
    writeFileSync(join(src, 'modes', 'x.ts'), 'x\n')
    writeFileSync(join(src, 'cli.ts'), 'cli\n')
    writeFileSync(join(src, 'keep.ts'), 'keep\n')
    applyPostVendorDeletes(src, ['modes', 'cli.ts'])
    assert.equal(existsSync(join(src, 'modes')), false)
    assert.equal(existsSync(join(src, 'cli.ts')), false)
    assert.equal(existsSync(join(src, 'keep.ts')), true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('seam import rewrites retarget agent-session imports on the given tree', () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-seam-import-'))
  try {
    const src = join(root, 'src', 'core')
    mkdirSync(src, { recursive: true })
    const file = join(src, 'example.ts')
    writeFileSync(file, 'import { Session } from "./agent-session.js"\n')
    const seam = JSON.parse(readFileSync(join(repo, 'scripts', 'pi-seam.json'), 'utf8'))
    applySeamImportRewrites(join(root, 'src'), seam)
    assert.match(readFileSync(file, 'utf8'), /from "@gsd\/agent-core"/)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('savedPackage supplies .gsd when the destination has no manifest', () => {
  const root = mkdtempSync(join(tmpdir(), 'pi-sync-saved-'))
  try {
    const upstream = join(root, 'upstream')
    const dest = join(root, 'dest')
    mkdirSync(upstream, { recursive: true })
    writeFileSync(join(upstream, 'package.json'), JSON.stringify({
      name: '@earendil-works/pi-ai',
      piConfig: { configDir: '.pi' },
    }))
    syncDestination({
      upstreamRoot: upstream,
      destRoot: dest,
      overlayRoot: root,
      files: [],
      gsdName: '@gsd/pi-ai',
      savedPackage: { piConfig: { name: 'gsd', configDir: '.gsd' }, gsd: { linkable: true } },
    })
    const merged = JSON.parse(readFileSync(join(dest, 'package.json'), 'utf8'))
    assert.equal(merged.name, '@gsd/pi-ai')
    assert.equal(merged.piConfig.configDir, '.gsd')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('new upstream releases flag changes to overlaid files', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pi-review-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const pinned = join(root, 'pinned')
  const next = join(root, 'next')
  const theme = 'src/theme/theme.ts'
  for (const dir of [pinned, next]) {
    mkdirSync(join(dir, 'src/theme'), { recursive: true })
    writeFileSync(join(dir, theme), 'same')
  }
  assert.equal(upstreamChanged(pinned, next, 'src/theme/theme.ts'), false)
  assert.equal(upstreamChanged(pinned, next, 'src/host-only.ts'), false)
  writeFileSync(join(next, theme), 'new')
  assert.equal(upstreamChanged(pinned, next, 'src/theme/theme.ts'), true)
  rmSync(join(next, theme))
  assert.equal(upstreamChanged(pinned, next, 'src/theme/theme.ts'), true)
  assert.equal(upstreamChanged(next, pinned, 'src/theme/theme.ts'), true)
})

test('a moved upstream tag cannot replace the pinned commit', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pi-tag-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd: root })
  git('init', '-q')
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org', 'commit', '--allow-empty', '-qm', 'other release')
  git('tag', pinnedRef)
  const dest = join(root, 'staged')
  const result = spawnSync(process.execPath, ['scripts/sync-pi-engine.cjs', '--dest', dest], {
    cwd: repo, encoding: 'utf8', env: { ...process.env, GSD_PI_UPSTREAM_ROOT: root },
  })
  assert.notEqual(result.status, 0)
  assert.match(result.stderr, /does not match pinned commit/)
  assert.equal(existsSync(dest), false)
})

function cloneFixture(t, repository, tag) {
  const root = mkdtempSync(join(tmpdir(), 'pi-clone-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const fixture = join(root, 'fixture')
  const temp = join(root, 'tmp')
    mkdirSync(temp)
  copyScripts(fixture)
  for (const dir of ['packages', 'scripts/pi-overlay']) {
    symlinkSync(join(repo, dir), join(fixture, dir), 'junction')
  }
  let pinnedCommit = '0'.repeat(40)
  if (existsSync(repository)) {
    const git = (...args) => execFileSync('git', args, { cwd: repository })
    git('init', '-q')
    for (const dir of Object.keys(require('../pi-upstream.json').packageMap)) {
      mkdirSync(join(repository, dir), { recursive: true })
      writeFileSync(join(repository, dir, 'package.json'), '{}\n')
    }
    git('add', '.')
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org', 'commit', '-qm', 'pin')
    git('tag', pinnedRef)
    git('tag', tag)
    pinnedCommit = git('rev-parse', 'HEAD').toString().trim()
  }
  writeFileSync(join(fixture, 'scripts/pi-upstream.json'), JSON.stringify({ ...require('../pi-upstream.json'), repository, pinnedCommit }))
  const result = spawnSync(process.execPath, ['scripts/sync-pi-engine.cjs', '--dest', join(root, 'dest'), '--ref', tag], {
    cwd: fixture,
    encoding: 'utf8',
    env: { ...process.env, GSD_PI_UPSTREAM_ROOT: '', TMPDIR: temp, TEMP: temp, TMP: temp },
  })
  return { result, leftovers: readdirSync(temp) }
}

test('sync removes both temporary clones after a successful run and keeps the source repository', (t) => {
  const repository = mkdtempSync(join(tmpdir(), 'pi-clone-source-'))
  t.after(() => rmSync(repository, { recursive: true, force: true }))
  const { result, leftovers } = cloneFixture(t, repository, 'v9.9.9')
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stderr, /Model data: .* still from v[\d.]+\. Generate it again after you install v9\.9\.9\./)
  assert.deepEqual(leftovers, [])
  assert.equal(existsSync(join(repository, '.git')), true)
})

test('sync removes its temporary checkout when the clone fails', (t) => {
  const { result, leftovers } = cloneFixture(t, join(tmpdir(), 'pi-clone-missing-source'), 'v9.9.9')
  assert.notEqual(result.status, 0)
  assert.deepEqual(leftovers, [])
})

function writeTree(root, files) {
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(join(root, file, '..'), { recursive: true })
    writeFileSync(join(root, file), content)
  }
}

test('staging sends imports of deleted files to the host and keeps the files that Pi still owns', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pi-seam-ts-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  writeTree(join(root, 'upstream'), {
    'src/core/example.ts': 'import { Session } from "./agent-session.ts"\nimport { KEYS } from "./keybindings.ts"\n',
    'src/core/agent-session.ts': 'export class Session {}\n',
    'src/core/keybindings.ts': 'export const KEYS = {}\n',
  })
  syncDestination({
    upstreamRoot: join(root, 'upstream'), destRoot: join(root, 'dest'), overlayRoot: root, files: [],
    seam: require('../pi-seam.json'),
  })
  assert.equal(
    // allow-source-grep: the staging step under test generated this file
    readFileSync(join(root, 'dest/src/core/example.ts'), 'utf8'),
    'import { Session } from "@gsd/agent-core"\nimport { KEYS } from "./keybindings.js"\n',
  )
})

// Stage a small coding agent release and return the listed paths per heading.
function stageRelease(t, { pinned, candidate, overlay = {}, link, args = ['--ref', 'v2.0.0'], prepare = () => {}, env = {} }) {
  const root = mkdtempSync(join(tmpdir(), 'pi-release-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const repository = join(root, 'pi')
  const fixture = join(root, 'fixture')
  const git = (...args) => execFileSync('git', args, { cwd: repository, encoding: 'utf8' }).trim()
  mkdirSync(repository)
  git('init', '-q')
  for (const [tag, files] of [['v1.0.0', pinned], ['v2.0.0', candidate]]) {
    rmSync(join(repository, 'packages'), { recursive: true, force: true })
    writeTree(join(repository, 'packages/coding-agent'), { 'package.json': '{}\n', ...files })
    if (link && tag === 'v2.0.0') {
      mkdirSync(join(repository, 'packages/coding-agent', link.path, '..'), { recursive: true })
      symlinkSync(link.target, join(repository, 'packages/coding-agent', link.path))
    }
    git('add', '-A')
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org', 'commit', '--allow-empty', '-qm', tag)
    git('tag', tag)
  }
  copyScripts(fixture)
  const pkg = 'packages/pi-coding-agent'
  writeTree(join(fixture, pkg), overlay)
  writeTree(join(fixture, 'scripts/pi-overlay', pkg), overlay)
  writeFileSync(join(fixture, 'scripts/pi-upstream.json'), JSON.stringify({
    repository, pinnedRef: 'v1.0.0', pinnedCommit: git('rev-parse', 'v1.0.0'),
    packageMap: { 'packages/coding-agent': pkg },
    patchAllowlist: Object.keys(overlay).map((file) => `${pkg}/${file}`),
  }))
  const dest = prepare({ root, fixture }) || join(root, 'dest')
  const result = spawnSync(process.execPath, ['scripts/sync-pi-engine.cjs', '--dest', dest, ...args], {
    cwd: fixture, encoding: 'utf8', env: { ...process.env, GSD_PI_UPSTREAM_ROOT: '', ...env },
  })
  const list = (heading) => {
    const lines = result.stderr.split('\n')
    const start = lines.findIndex((line) => line.startsWith(heading))
    if (start === -1) return []
    return lines.slice(start + 1, lines.indexOf('', start)).map((line) => line.trim())
  }
  return { result, list, dest, fixture, read: (file) => readFileSync(join(dest, pkg, file), 'utf8') }
}

test('staging joins overlay files after the import rewrite and lists only real conflicts', (t) => {
  const { result, list, read } = stageRelease(t, {
    pinned: {
      'src/core/imports.ts': 'import { a } from "./a.ts"\nconst one = 1\n\n\n\nconst last = 1\n',
      'src/core/form-only.ts': 'import { a } from "./a.js"\n',
      'src/core/conflict.ts': 'const value = 1\n',
      'src/core/removed.ts': 'const value = 1\n',
      'src/core/unchanged.ts': 'const value = 1\n',
      'src/modes/interactive/theme/theme.ts': 'const first = 1\n\n\n\nconst last = 1\n',
    },
    candidate: {
      'src/core/imports.ts': 'import { a } from "./a.ts"\nconst one = 2\n\n\n\nconst last = 1\n',
      'src/core/form-only.ts': 'import { a } from "./a.ts"\n',
      'src/core/conflict.ts': 'const value = 2\n',
      'src/core/unchanged.ts': 'const value = 1\n',
      'src/modes/interactive/theme/theme.ts': 'const first = 2\n\n\n\nconst last = 1\n',
    },
    overlay: {
      'src/core/imports.ts': 'import { a } from "./a.js"\nconst one = 1\n\n\n\nconst last = "gsd"\n',
      'src/core/form-only.ts': 'import { a } from "./a.js"\nconst gsd = 1\n',
      'src/core/conflict.ts': 'const value = "gsd"\n',
      'src/core/removed.ts': 'const value = "gsd"\n',
      'src/core/unchanged.ts': 'const value = "gsd"\n',
      'src/theme/theme.ts': 'const first = 1\n\n\n\nconst last = "gsd"\n',
    },
  })
  assert.equal(result.status, 1, result.stderr)
  assert.deepEqual(list('Conflicts with GSD files'), [
    'packages/pi-coding-agent/src/core/conflict.ts',
    'packages/pi-coding-agent/src/core/removed.ts',
  ])
  assert.deepEqual(list('Joined with GSD files'), [
    'packages/pi-coding-agent/src/core/imports.ts',
    'packages/pi-coding-agent/src/theme/theme.ts',
  ])
  assert.equal(read('src/core/imports.ts'), 'import { a } from "./a.js"\nconst one = 2\n\n\n\nconst last = "gsd"\n')
  assert.equal(read('src/theme/theme.ts'), 'const first = 2\n\n\n\nconst last = "gsd"\n')
  assert.match(read('src/core/conflict.ts'), /^<<<<<<< GSD\nconst value = "gsd"\n\|{7} Pi v1\.0\.0\nconst value = 1\n={7}\nconst value = 2\n>{7} Pi v2\.0\.0\n$/)
  assert.equal(read('src/core/unchanged.ts'), 'const value = "gsd"\n')
  assert.equal(read('src/core/form-only.ts'), 'import { a } from "./a.js"\nconst gsd = 1\n')
})

test('staging lists changed files that GSD deletes, and new imports of them', (t) => {
  const { result, list } = stageRelease(t, {
    pinned: {
      'src/core/sdk.ts': 'export const sdk = 1\n',
      'src/core/agent-session.ts': 'import { a } from "./a.js"\n',
      'src/core/export-html/line-ends.ts': 'a\nb\n',
      'src/core/export-html/line-ends.css': 'a\nb\n',
      'src/core/export-html/template.css': 'a {}\n',
      'src/modes/old.ts': 'x\n',
      'src/modes/interactive/theme/theme.ts': 'const first = 1\n',
      'src/core/known.ts': 'import { sdk } from "./sdk.ts"\n',
      'src/core/kept.ts': 'export const kept = 1\n',
    },
    candidate: {
      'src/core/sdk.ts': 'export const sdk = 2\n',
      'src/core/agent-session.ts': 'import { a } from "./a.ts"\n',
      'src/core/export-html/line-ends.ts': 'a\r\nb\r\n',
      'src/core/export-html/line-ends.css': 'a\r\nb\r\n',
      'src/core/export-html/template.css': 'b {}\n',
      'src/modes/new.ts': 'x\n',
      'src/modes/interactive/theme/theme.ts': 'const first = 2\n',
      'src/core/known.ts': 'import { sdk } from "./sdk.ts"\nexport const more = 1\n',
      'src/core/kept.ts': 'export const kept = 2\n',
      'src/core/billing.ts': 'import type {\n\tAgentSession,\n} from "./agent-session.ts"\nimport { kept } from "./kept.ts"\n',
      'src/core/lazy.ts': 'export const load = () => import("../modes/new.ts")\n',
    },
    overlay: {},
  })
  assert.equal(result.status, 1, result.stderr)
  assert.deepEqual(list('Conflicts with GSD files'), [])
  assert.deepEqual(list('Pi changed these files'), [
    'packages/coding-agent/src/core/export-html/template.css',
    'packages/coding-agent/src/core/sdk.ts',
    'packages/coding-agent/src/modes/new.ts (new)',
    'packages/coding-agent/src/modes/old.ts (removed)',
  ])
  assert.deepEqual(list('New imports of files that GSD deletes'), [
    'packages/pi-coding-agent/src/core/billing.ts -> ./agent-session.js',
    'packages/pi-coding-agent/src/core/lazy.ts -> ../modes/new.js',
  ])
})

test('staging reads and rewrites imports by syntax, in every form', (t) => {
  const { result, list, read } = stageRelease(t, {
    pinned: { 'src/core/agent-session.ts': 'x\n', 'src/core/keybindings.ts': 'x\n' },
    candidate: {
      'src/core/agent-session.ts': 'x\n',
      'src/core/keybindings.ts': 'x\n',
      'src/core/forms.ts': [
        "import type { A } from  './agent-session.ts'",
        'export type { B } from /* why */ "./agent-session.ts"',
        'import "./agent-session.ts"',
        "export const load = () => import(/* why */ './agent-session.ts')",
        'export type C = import("./agent-session").C',
        "import { near } from './near.ts'",
        'export const parens = () => import(("./agent-session.ts"))',
        'export { D } from "./agent-\\u0073ession.ts"',
        '',
      ].join('\n'),
      'src/core/text.ts': 'const text = \'from "./agent-session.ts"\'\n// import("./agent-session.ts")\n',
      'src/core/kept.ts': 'import type { J } from "@earendil-works/pi-coding-agent/core/keybindings.js"\n',
      'src/core/own.ts': 'import type { S } from "@earendil-works/pi-coding-agent/core/agent-session.js"\n',
    },
  })
  assert.equal(result.status, 1, result.stderr)
  assert.equal(read('src/core/forms.ts'), [
    "import type { A } from  '@gsd/agent-core'",
    'export type { B } from /* why */ "@gsd/agent-core"',
    'import "@gsd/agent-core"',
    "export const load = () => import(/* why */ '@gsd/agent-core')",
    'export type C = import("@gsd/agent-core").C',
    "import { near } from './near.js'",
    'export const parens = () => import(("@gsd/agent-core"))',
    'export { D } from "@gsd/agent-core"',
    '',
  ].join('\n'))
  assert.equal(read('src/core/text.ts'), 'const text = \'from "./agent-session.ts"\'\n// import("./agent-session.ts")\n')
  assert.equal(read('src/core/kept.ts'), 'import type { J } from "@gsd/pi-coding-agent/core/keybindings.js"\n')
  assert.deepEqual(list('New imports of files that GSD deletes'), [
    'packages/pi-coding-agent/src/core/forms.ts -> ./agent-session.js',
    'packages/pi-coding-agent/src/core/forms.ts -> ./agent-session',
    'packages/pi-coding-agent/src/core/own.ts -> @gsd/pi-coding-agent/core/agent-session.js',
  ])
})

test('staging moves theme imports by their target', (t) => {
  const { read } = stageRelease(t, {
    pinned: {},
    candidate: {
      'src/index.ts': "export { theme } from './modes/interactive/theme/theme.ts'\n",
      'src/core/tools/renderers/ls.ts': 'import { theme } from "../../../modes/interactive/theme/theme.ts"\nimport { hint } from "../../../modes/interactive/components/hint.ts"\n',
      'src/modes/interactive/theme/theme.ts': 'import { a } from "../../../config.ts"\nimport { b } from "./b.ts"\n',
    },
  })
  assert.equal(read('src/index.ts'), "export { theme } from './theme/theme.js'\n")
  assert.equal(read('src/core/tools/renderers/ls.ts'), 'import { theme } from "../../../theme/theme.js"\nimport { hint } from "@gsd/agent-modes/modes/interactive/components/hint.js"\n')
  assert.equal(read('src/theme/theme.ts'), 'import { a } from "../config.js"\nimport { b } from "./b.js"\n')
})

test('staging does not list a join that the overlay already holds', (t) => {
  const pinned = 'const first = 1\n\n\n\nconst last = 1\n'
  const { result, list } = stageRelease(t, {
    pinned: { 'src/done.ts': pinned, 'src/open.ts': pinned },
    candidate: { 'src/done.ts': pinned.replace('first = 1', 'first = 2'), 'src/open.ts': pinned.replace('first = 1', 'first = 2') },
    overlay: {
      'src/done.ts': 'const first = 2\n\n\n\nconst last = "gsd"\n',
      'src/open.ts': 'const first = 1\n\n\n\nconst last = "gsd"\n',
    },
  })
  assert.deepEqual(list('Joined with GSD files'), ['packages/pi-coding-agent/src/open.ts'])
  assert.match(result.stderr, /copy them to scripts\/pi-overlay and stage again/)
})

test('staging ignores Windows line ends in Pi', (t) => {
  const { result, read } = stageRelease(t, {
    pinned: { 'src/a.ts': 'const a = 1\nconst b = 1\n' },
    candidate: { 'src/a.ts': 'const a = 1\r\nconst b = 1\r\n' },
    overlay: { 'src/a.ts': 'const a = "gsd"\nconst b = 1\n' },
  })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(read('src/a.ts'), 'const a = "gsd"\nconst b = 1\n')
})

test('staging warns when Pi moved a path that the delete list names', (t) => {
  const { result, list } = stageRelease(t, {
    pinned: { 'src/core/agent-session.ts': 'x\n', 'src/core/sdk.ts': 'x\n' },
    candidate: { 'src/core/session/agent-session.ts': 'x\n', 'src/core/sdk.ts': 'x\n' },
  })
  assert.equal(result.status, 1)
  assert.deepEqual(list('Pi moved or removed these paths'), ['core/agent-session.ts'])
})

for (const path of ['src/core/linked.ts', 'src/core/folder', 'docs/bad\u202e\nname.md']) {
  test(`staging refuses the link ${JSON.stringify(path)} before it writes`, { skip: process.platform === 'win32' }, (t) => {
    const outside = mkdtempSync(join(tmpdir(), 'pi-link-target-'))
    t.after(() => rmSync(outside, { recursive: true, force: true }))
    writeFileSync(join(outside, 'keep.ts'), 'import { a } from "./a.ts"\n')
    const { result, dest } = stageRelease(t, {
      pinned: {}, candidate: {}, link: { path, target: path.endsWith('folder') ? outside : join(outside, 'keep.ts') },
    })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /this is a link or a device: "packages\/coding-agent\/[\x20-\x7e]+"\n$/)
    assert.equal(existsSync(dest), false)
    // allow-source-grep: the test wrote this file, and staging must not change it
    assert.equal(readFileSync(join(outside, 'keep.ts'), 'utf8'), 'import { a } from "./a.ts"\n')
  })
}

for (const [name, prepare] of [
  ['a folder in the repository whose name starts with two dots', ({ fixture }) => join(fixture, '..child')],
  ['a link into the repository', ({ root, fixture }) => {
    mkdirSync(join(fixture, 'inside'))
    symlinkSync(join(fixture, 'inside'), join(root, 'link'), 'junction')
    return join(root, 'link')
  }],
  ['a new folder below a link into the repository', ({ root, fixture }) => {
    symlinkSync(fixture, join(root, 'link'), 'junction')
    return join(root, 'link', 'new')
  }],
  ['a folder that contains the repository', ({ root }) => root],
]) {
  test(`staging refuses ${name}`, (t) => {
    const { result, dest } = stageRelease(t, { pinned: {}, candidate: {}, prepare })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /outside the repo/)
    assert.equal(existsSync(join(dest, 'packages/pi-coding-agent')), false)
  })
}

test('staging refuses a folder that is not empty and keeps its files', (t) => {
  const { result, read } = stageRelease(t, {
    pinned: {}, candidate: {},
    prepare: ({ root }) => {
      writeTree(join(root, 'used'), { 'packages/pi-coding-agent/keep': 'mine\n' })
      return join(root, 'used')
    },
  })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /must be new or empty/)
  assert.equal(read('keep'), 'mine\n')
})

for (const args of [['--ref'], ['--ref', ''], ['--ref=v2.0.0'], ['--ref', '--dry-run'], ['--ref', 'main'], ['--ref', 'v2.0'], ['--reff', 'v2.0.0']]) {
  test(`staging refuses the options ${JSON.stringify(args)}`, (t) => {
    const { result, dest } = stageRelease(t, { pinned: {}, candidate: {}, args })
    assert.equal(result.status, 1)
    assert.match(result.stderr, /^(--ref|Unknown option) [^\n]*\n$/)
    assert.equal(existsSync(dest), false)
  })
}

test('staging checks the destination again after the clone', { skip: process.platform === 'win32' }, (t) => {
  const template = mkdtempSync(join(tmpdir(), 'pi-template-'))
  t.after(() => rmSync(template, { recursive: true, force: true }))
  const env = { GIT_TEMPLATE_DIR: template }
  const { result, fixture } = stageRelease(t, {
    pinned: {}, candidate: {}, env,
    // Git runs this hook at the end of each clone. It replaces the destination by a link into the repository.
    prepare: ({ root, fixture }) => {
      mkdirSync(join(fixture, 'inside'))
      mkdirSync(join(template, 'hooks'))
      writeFileSync(join(template, 'hooks/post-checkout'), '#!/bin/sh\nln -sfn "$PI_INSIDE" "$PI_DEST"\n', { mode: 0o755 })
      Object.assign(env, { PI_INSIDE: join(fixture, 'inside'), PI_DEST: join(root, 'dest') })
    },
  })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /outside the repo/)
  assert.deepEqual(readdirSync(join(fixture, 'inside')), [])
})

test('staging stops with one sentence if the overlay has Windows line endings', (t) => {
  const files = { 'src/a.ts': 'const a = 1\nconst b = 1\n' }
  const { result, dest } = stageRelease(t, {
    pinned: files, candidate: files, overlay: { 'src/a.ts': 'const a = "gsd"\r\nconst b = 1\r\n' },
  })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /^scripts\/pi-overlay\/packages\/pi-coding-agent\/src\/a\.ts has Windows line endings [^\n]*git checkout HEAD[^\n]*\n$/)
  assert.equal(existsSync(dest), false)
})

test('Git keeps the engine and the overlay at LF on Windows and leaves binary files alone', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'pi-attributes-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd: root })
  const text = 'a\nb\n'
  const binary = Buffer.from('\0a\nb\r\n')
  const packages = Object.values(require('../pi-upstream.json').packageMap)
  const files = packages.flatMap((pkg) => [pkg, `scripts/pi-overlay/${pkg}`])
  mkdirSync(join(root, 'source'))
  copyFileSync(join(repo, '.gitattributes'), join(root, 'source/.gitattributes'))
  writeTree(join(root, 'source'), Object.fromEntries([
    ['other.txt', text],
    ...files.flatMap((dir) => [[`${dir}/package.json`, text], [`${dir}/src/core/a.ts`, text], [`${dir}/test/data/image.png`, binary]]),
  ]))
  git('init', '-q', 'source')
  git('-C', 'source', '-c', 'core.autocrlf=false', 'add', '.')
  git('-C', 'source', '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org', 'commit', '-qm', 'files')
  git('clone', '-q', '-c', 'core.autocrlf=true', 'source', 'windows')
  const read = (file) => readFileSync(join(root, 'windows', file))
  assert.equal(read('other.txt').toString(), 'a\r\nb\r\n')
  for (const dir of files) {
    assert.equal(read(`${dir}/package.json`).toString(), text, dir)
    // allow-source-grep: the test wrote this file, and Git must not change it
    assert.equal(read(`${dir}/src/core/a.ts`).toString(), text, dir)
    assert.deepEqual(read(`${dir}/test/data/image.png`), binary, dir)
  }
})
