#!/usr/bin/env node
// Replay the real installer in a disposable workspace, without touching the user's build.
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { differences } from './pi-paths.cjs'
import config from './pi-upstream.json' with { type: 'json' }

const root = join(import.meta.dirname, '..')
const scratch = mkdtempSync(join(tmpdir(), 'gsd-verify-pi-'))
const stage = join(scratch, 'stage')
// The installer only accepts a stage outside its repo, so the copied repo is a sibling of the stage.
const work = join(scratch, 'repo')
const packages = Object.values(config.packageMap)
try {
  execFileSync(process.execPath, [join(root, 'scripts/sync-pi-engine.cjs'), '--dest', stage], { stdio: 'inherit' })
  mkdirSync(join(work, 'scripts'), { recursive: true })
  for (const script of ['install-pi-engine-from-dest.cjs', 'apply-gsd-pi-package-json.cjs', 'pi-paths.cjs']) {
    copyFileSync(join(root, 'scripts', script), join(work, 'scripts', script))
  }
  for (const pkg of packages) {
    mkdirSync(join(work, pkg), { recursive: true })
    copyFileSync(join(root, pkg, 'package.json'), join(work, pkg, 'package.json'))
  }
  execFileSync(process.execPath, [join(work, 'scripts/install-pi-engine-from-dest.cjs'), '--dest', stage], { stdio: 'inherit' })
  const parts = ['src', 'test', 'catalog', 'schemas', 'install-lock', 'docs', 'scripts/generate-references.ts', 'package.json']
  const found = packages.flatMap((pkg) => parts.flatMap((part) => differences(root, work, `${pkg}/${part}`)))
  if (found.length) {
    console.error(found.join('\n'))
    process.exitCode = 1
  } else console.log(`Pi ${config.pinnedRef} reproduced all ${packages.length} engine packages.`)
} catch (error) {
  // A command that did not start or was killed has no exit code.
  if (typeof error.status !== 'number') throw error
  console.error(`${error.message} (exit code ${error.status})`)
  process.exitCode = 1
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
