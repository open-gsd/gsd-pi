#!/usr/bin/env node
/**
 * sync-pi-engine.cjs — copy a pinned Pi tree onto an external destination and
 * reapply the stored overlay plus the saved package identity.
 *
 * Seam import rewrites stay on scripts/apply-seam.cjs. This command does not
 * invoke that script. On the external coding-agent tree it deletes the
 * post-vendor paths and rewrites the seam import map from pi-seam.json.
 *
 * Usage:
 *   node scripts/sync-pi-engine.cjs --dry-run [--ref <tag>]
 *   node scripts/sync-pi-engine.cjs --dest /absolute/path/outside/this/repo [--ref <tag>]
 *
 * Omit --ref and the command stays on pinnedRef. When .cache/pi-upstream is
 * not the selected tag, --dest clones that tag into a temporary directory.
 * It never writes packages/pi-*.
 *
 * The destination must be new or empty. Staging refuses links in Pi's packages.
 *
 * With a --ref other than the pin, both Pi versions get our import form first.
 * Overlay files that Pi changed are then joined three ways, and everything that
 * needs a person is listed. The command returns 1 if any list is not empty.
 */
'use strict'

const { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } = require('fs')
const { execFileSync, spawnSync } = require('child_process')
const { tmpdir } = require('os')
const { join, posix, relative, sep } = require('path')
const { captureGsdFields, mergeUpstreamPackage, assertCacheAtRef } = require('./vendor-pi.cjs')
const { loadOverlayFiles } = require('./check-pi-overlay-snapshot.cjs')
const { moduleNames, normalizeSource, normalizeTest, rewriteModuleNames } = require('./normalize-pi-imports.cjs')
const { assertNoLinks, outsideRepo } = require('./pi-paths.cjs')

const ROOT = join(__dirname, '..')
const REFRESH = [
  'git rm -r -q --cached "packages/pi-*" scripts/pi-overlay',
  'git checkout HEAD -- "packages/pi-*" scripts/pi-overlay',
]

function parseArgs(argv) {
  const opts = { dryRun: false, dest: null, ref: null }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--dry-run') opts.dryRun = true
    else if (arg === '--dest' || arg === '--ref') {
      const value = argv[++i]
      if (!value || value.startsWith('--')) throw new Error(`${arg} needs a value`)
      opts[arg.slice(2)] = value
    } else throw new Error(`Unknown option ${arg}. Use --dry-run, --dest <path> and --ref <tag>`)
  }
  if (opts.ref && !/^v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(opts.ref)) throw new Error('--ref must be a Pi version tag, for example v1.2.3')
  return opts
}

// Returns the real path of a new or empty folder outside the repository.
function checkDestination(dest) {
  const real = outsideRepo(ROOT, dest)
  if (existsSync(real) && readdirSync(real).length) throw new Error('--dest must be new or empty')
  return real
}

// .gitattributes keeps these files at LF, but Git leaves files from an earlier checkout as they are.
function assertLineEndings(files) {
  const file = files.find((path) => existsSync(join(ROOT, path)) && readFileSync(join(ROOT, path)).includes('\r\n'))
  if (file) throw new Error(`${file} has Windows line endings from an earlier checkout: commit your changes, then run \`${REFRESH[0]}\` and \`${REFRESH[1]}\``)
}

function walkFiles(dir, fn) {
  if (!existsSync(dir)) return
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) walkFiles(full, fn)
    else fn(full)
  }
}

function walkTs(dir, fn) {
  walkFiles(dir, (file) => {
    if (file.endsWith('.ts')) fn(file)
  })
}

// Path relative to the coding agent's src/. The interactive theme moves to src/theme instead.
function isDeletedBySeam(rel, seam) {
  if (rel.startsWith('modes/interactive/theme/')) return false
  return (seam.postVendorDeletes || []).some((path) => rel === path || rel.startsWith(`${path}/`))
}

function toPosix(path) {
  return path.split(sep).join('/')
}

// Pi writes `.ts` in relative imports and our packages need `.js`. Line ends become LF, as in our overlay.
function normalizeImports(root) {
  for (const [dir, normalize] of [['src', normalizeSource], ['test', normalizeTest]]) {
    walkTs(join(root, dir), (file) => {
      const content = readFileSync(file, 'utf8')
      const next = normalize(content.replaceAll('\r\n', '\n'))
      if (next !== content) writeFileSync(file, next)
    })
  }
}

// The path in Pi's src/ that a module name in dir means. Null for other packages.
function targetInSrc(name, dir) {
  const own = name.match(/^@(?:gsd|earendil-works)\/pi-coding-agent\/(?:src\/|dist\/)?(.+)$/)
  if (!own && !name.startsWith('.')) return null
  return (own ? own[1] : posix.join(dir, name)).replace(/\.js$/, '.ts')
}

function isDeletedTarget(target, seam) {
  return isDeletedBySeam(target, seam) || isDeletedBySeam(`${target}.ts`, seam)
}

// Point imports of deleted files at the host packages, and imports of the theme at its new folder.
function applySeamImportRewrites(srcRoot, seam) {
  const hostNames = { ...seam.importRewrites?.agentCore, ...seam.importRewrites?.agentModes }
  walkTs(srcRoot, (file) => {
    const content = readFileSync(file, 'utf8')
    const dir = toPosix(relative(srcRoot, join(file, '..')))
    // Theme files moved from modes/interactive/theme to theme. Their imports still start at the old place.
    const piDir = /^theme(\/|$)/.test(dir) ? `modes/interactive/${dir}` : dir
    const next = rewriteModuleNames(content, (name) => {
      const target = targetInSrc(name, piDir)
      if (!target) return name
      // Pi still owns some mapped names, such as core/keybindings.ts. Leave those imports alone.
      if (isDeletedTarget(target, seam)) {
        const stem = name.replace(/\.[jt]s$/, '')
        const host = hostNames[`${stem}.js`] || hostNames[`${stem}/index.js`]
        if (host) return host
        const module = target.replace(/\.ts$/, '')
        if (/^modes(\/interactive\/components)?(\/index)?$/.test(module)) return '@gsd/agent-modes'
        if (module.startsWith('modes/interactive/components/')) return `@gsd/agent-modes/${module}.js`
      }
      if (!name.startsWith('.')) return name.replace('modes/interactive/theme/', 'theme/')
      const place = target.replace(/^modes\/interactive\/theme\//, 'theme/')
      if (piDir === dir && place === target) return name
      const path = posix.relative(dir, name.endsWith('.js') ? place.replace(/\.ts$/, '.js') : place)
      return path.startsWith('.') ? path : `./${path}`
    })
    if (next !== content) writeFileSync(file, next)
  })
}

// Both trees must be staged the same way, so that import forms and moved themes are no difference.
function upstreamChanged(pinned, candidate, file) {
  const before = join(pinned, file)
  const after = join(candidate, file)
  if (!existsSync(before) || !existsSync(after)) return existsSync(before) !== existsSync(after)
  return !readFileSync(before).equals(readFileSync(after))
}

// Join GSD's overlay file into the staged candidate. Returns the review list for the file, or null if
// the overlay already holds the result.
function joinOverlay({ overlay, pinned, candidate, labels }) {
  // Pi added or removed the file. There is no common version to join from.
  if (!existsSync(pinned) || !existsSync(candidate)) return 'conflicts'
  const result = spawnSync('git', ['merge-file', '-p', '--diff3', ...labels.flatMap((label) => ['-L', label]), overlay, pinned, candidate], { maxBuffer: 64 * 1024 * 1024 })
  if (result.error) throw result.error
  // The status is the number of conflicts, at most 127. Above that, Git could not join the file.
  if (result.status > 127) return 'conflicts'
  writeFileSync(candidate, result.stdout)
  if (result.status) return 'conflicts'
  return result.stdout.equals(readFileSync(overlay)) ? null : 'joined'
}

// Files that the seam deletes and that Pi changed, added or removed. Import form does not count.
function changedHostFiles(pinnedSrc, candidateSrc, seam) {
  const read = (root) => {
    const files = new Map()
    walkFiles(root, (file) => {
      const rel = toPosix(relative(root, file))
      if (!isDeletedBySeam(rel, seam)) return
      const content = readFileSync(file, 'utf8').replaceAll('\r\n', '\n')
      files.set(rel, rel.endsWith('.ts') ? normalizeSource(content) : content)
    })
    return files
  }
  const before = read(pinnedSrc)
  const after = read(candidateSrc)
  return [...new Set([...before.keys(), ...after.keys()])].sort()
    .filter((rel) => before.get(rel) !== after.get(rel))
    .map((rel) => (before.has(rel) ? (after.has(rel) ? rel : `${rel} (removed)`) : `${rel} (new)`))
}

// Imports of deleted files, in the files that the seam keeps.
function importsOfDeletedFiles(srcRoot, seam) {
  const found = new Set()
  walkTs(srcRoot, (file) => {
    const rel = toPosix(relative(srcRoot, file))
    if (isDeletedBySeam(rel, seam)) return
    for (const { name } of moduleNames(normalizeSource(readFileSync(file, 'utf8')))) {
      const target = targetInSrc(name, posix.dirname(rel))
      if (target && isDeletedTarget(target, seam)) found.add(`${rel} -> ${name.replace(/\.ts$/, '.js')}`)
    }
  })
  return found
}

function applyPostVendorDeletes(srcRoot, rels) {
  for (const rel of rels) {
    const target = join(srcRoot, rel)
    if (existsSync(target)) rmSync(target, { recursive: true, force: true })
  }
}

function selectUpstreamRoot(ref, repository, override = process.env.GSD_PI_UPSTREAM_ROOT, owned = []) {
  if (override) {
    assertCacheAtRef(override, ref)
    return override
  }
  const cache = join(ROOT, '.cache', 'pi-upstream')
  try {
    assertCacheAtRef(cache, ref)
    return cache
  } catch {
    const checkout = mkdtempSync(join(tmpdir(), 'pi-upstream-'))
    owned.push(checkout)
    execFileSync('git', ['clone', '--depth', '1', '--branch', ref, '--', repository, checkout], { stdio: 'inherit' })
    assertCacheAtRef(checkout, ref)
    return checkout
  }
}

function syncDestination({ upstreamRoot, destRoot, overlayRoot, files, gsdName, savedPackage, seam }) {
  const saved = savedPackage !== undefined
    ? savedPackage
    : (existsSync(join(destRoot, 'package.json'))
      ? JSON.parse(readFileSync(join(destRoot, 'package.json'), 'utf8'))
      : null)
  rmSync(destRoot, { recursive: true, force: true })
  mkdirSync(destRoot, { recursive: true })
  cpSync(upstreamRoot, destRoot, { recursive: true })
  if (existsSync(join(destRoot, 'package.json'))) {
    const upstreamPkg = JSON.parse(readFileSync(join(destRoot, 'package.json'), 'utf8'))
    const merged = mergeUpstreamPackage(upstreamPkg, captureGsdFields(saved), gsdName || saved?.name)
    writeFileSync(join(destRoot, 'package.json'), `${JSON.stringify(merged, null, 2)}\n`)
  }
  normalizeImports(destRoot)
  if (seam) {
    const srcRoot = join(destRoot, 'src')
    const themeUpstream = join(srcRoot, 'modes/interactive/theme')
    const themeDest = join(srcRoot, 'theme')
    // Seam deletes modes/; keep the interactive theme under src/theme for deep imports.
    if (existsSync(themeUpstream)) {
      rmSync(themeDest, { recursive: true, force: true })
      mkdirSync(join(themeDest, '..'), { recursive: true })
      cpSync(themeUpstream, themeDest, { recursive: true })
    }
    applyPostVendorDeletes(srcRoot, seam.postVendorDeletes || [])
    applySeamImportRewrites(srcRoot, seam)
  }
  applyOverlay(overlayRoot, destRoot, files)
}

function applyOverlay(overlayRoot, destRoot, files) {
  for (const file of files) {
    const from = join(overlayRoot, file)
    const to = join(destRoot, file)
    mkdirSync(join(to, '..'), { recursive: true })
    cpSync(from, to)
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (!opts.dryRun && !opts.dest) {
    process.stderr.write('Refusing to sync in-repo. Pass --dry-run or --dest <absolute path outside the repo>.\n')
    process.exit(1)
  }

  const config = JSON.parse(readFileSync(join(__dirname, 'pi-upstream.json'), 'utf8'))
  const { files, overlayDir } = loadOverlayFiles(ROOT)
  const ref = opts.ref || config.pinnedRef

  if (opts.dryRun) {
    process.stdout.write(`pin ${ref}\n`)
    process.stdout.write(`overlay files ${files.length}\n`)
    process.stdout.write('seam scripts/pi-seam.json\n')
    return
  }

  const destRoot = checkDestination(opts.dest)
  assertLineEndings([...files.map((file) => `${overlayDir}/${file}`), ...files])
  const owned = []
  try {
    syncAll(destRoot, config, files, ref, owned)
  } finally {
    for (const dir of owned) rmSync(dir, { recursive: true, force: true })
  }
}

function syncAll(destRoot, config, files, ref, owned) {
  const upstreamRoot = selectUpstreamRoot(ref, config.repository, undefined, owned)
  const pinned = ref === config.pinnedRef ? null : selectUpstreamRoot(config.pinnedRef, config.repository, null, owned)
  const commit = assertCacheAtRef(pinned || upstreamRoot, config.pinnedRef)
  if (commit !== config.pinnedCommit) {
    throw new Error(`${config.pinnedRef} resolves to ${commit} and does not match pinned commit ${config.pinnedCommit}`)
  }
  // Before the first write: staging must not read, copy or change anything through a link.
  for (const root of [upstreamRoot, pinned].filter(Boolean)) assertNoLinks(root, Object.keys(config.packageMap))
  // The clone takes time, so look at the destination again.
  checkDestination(destRoot)
  const overlayRoot = join(ROOT, config.overlayDir || 'scripts/pi-overlay')
  const review = { conflicts: [], joined: [], hostFiles: [], newImports: [], staleDeletes: [] }
  let pinnedStage = null
  if (pinned) {
    pinnedStage = mkdtempSync(join(tmpdir(), 'pi-pinned-'))
    owned.push(pinnedStage)
  }
  for (const [upstreamPath, targetPath] of Object.entries(config.packageMap)) {
    const pkgFiles = files
      .filter((file) => file.startsWith(`${targetPath}/`))
      .map((file) => file.slice(targetPath.length + 1))
    const repoPkgPath = join(ROOT, targetPath, 'package.json')
    const savedPackage = existsSync(repoPkgPath)
      ? JSON.parse(readFileSync(repoPkgPath, 'utf8'))
      : null
    const seam = targetPath === 'packages/pi-coding-agent' ? require('./pi-seam.json') : undefined
    const stage = (from, to, overlayFiles) => syncDestination({
      upstreamRoot: join(from, upstreamPath),
      destRoot: join(to, targetPath),
      overlayRoot: join(overlayRoot, targetPath),
      files: overlayFiles,
      gsdName: config.gsdPackageNames?.[upstreamPath],
      savedPackage,
      seam,
    })
    if (!pinned) {
      stage(upstreamRoot, destRoot, pkgFiles)
      continue
    }
    stage(pinned, pinnedStage, [])
    stage(upstreamRoot, destRoot, [])
    const before = join(pinnedStage, targetPath)
    const after = join(destRoot, targetPath)
    const changed = pkgFiles.filter((file) => upstreamChanged(before, after, file))
    applyOverlay(join(overlayRoot, targetPath), after, pkgFiles.filter((file) => !changed.includes(file)))
    for (const file of changed) {
      const list = joinOverlay({
        overlay: join(overlayRoot, targetPath, file),
        pinned: join(before, file),
        candidate: join(after, file),
        labels: ['GSD', `Pi ${config.pinnedRef}`, `Pi ${ref}`],
      })
      if (list) review[list].push(`${targetPath}/${file}`)
    }
    if (seam) {
      const [oldSrc, newSrc] = [pinned, upstreamRoot].map((root) => join(root, upstreamPath, 'src'))
      const known = importsOfDeletedFiles(oldSrc, seam)
      review.hostFiles.push(...changedHostFiles(oldSrc, newSrc, seam).map((file) => `${upstreamPath}/src/${file}`))
      review.staleDeletes.push(...seam.postVendorDeletes.filter((path) => existsSync(join(oldSrc, path)) && !existsSync(join(newSrc, path))))
      review.newImports.push(...[...importsOfDeletedFiles(newSrc, seam)].filter((entry) => !known.has(entry)).map((entry) => `${targetPath}/src/${entry}`))
    }
  }
  if (pinned) reportReview(review, config.pinnedRef, ref)
  process.stderr.write(`Staged ${ref} in ${destRoot}. Repo packages were not modified.\n`)
}

function reportReview(review, pinnedRef, ref) {
  for (const [title, entries] of [
    ['Conflicts with GSD files. Resolve the marked lines, or decide about the file that Pi added or removed', review.conflicts],
    ['Joined with GSD files without a conflict. Read them, copy them to scripts/pi-overlay and stage again until this list is empty', review.joined],
    ['Pi changed these files, but GSD deletes them and has its own code or none. Decide what to carry over', review.hostFiles],
    ['New imports of files that GSD deletes. The build or verify:pi-boundary fails until an overlay file replaces them', review.newImports],
    ['Pi moved or removed these paths, so the delete list no longer finds them. Update postVendorDeletes in scripts/pi-seam.json', review.staleDeletes],
  ]) {
    if (!entries.length) continue
    process.stderr.write(`\n${title} (${entries.length}):\n${entries.map((entry) => `  ${entry}\n`).join('')}`)
    process.exitCode = 1
  }
  process.stderr.write(`\nModel data: Pi's Git leaves it out, so the staged data is still from ${pinnedRef}. Generate it again after you install ${ref}. See docs/dev/pi-upstream.md.\n\n`)
}

module.exports = {
  syncDestination,
  upstreamChanged,
  parseArgs,
  selectUpstreamRoot,
  applyPostVendorDeletes,
  applySeamImportRewrites,
}

if (require.main === module) {
  try {
    main()
  } catch (error) {
    process.stderr.write(`${error.message}\n`)
    process.exitCode = 1
  }
}
