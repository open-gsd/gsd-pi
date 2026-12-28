#!/usr/bin/env node
/**
 * Copy an external sync destination into packages/pi-*, preserving each package's
 * workspace tsconfig.json and re-applying GSD package.json export shaping.
 *
 * Usage:
 *   node scripts/install-pi-engine-from-dest.cjs --dest /absolute/path/outside/repo
 */
'use strict'

const { cpSync, existsSync, readFileSync, rmSync, writeFileSync } = require('fs')
const { execFileSync } = require('child_process')
const { isAbsolute, join, relative, resolve } = require('path')

const ROOT = join(__dirname, '..')
const REFERENCE_GENERATOR = 'scripts/generate-references.ts'
const PACKAGES = ['pi-agent-core', 'pi-ai', 'pi-tui', 'pi-coding-agent', 'pi-schema', 'pi-telemetry', 'pi-mcp', 'pi-codemode']

function parseArgs(argv) {
  const opts = { dest: null }
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--dest' && argv[i + 1]) opts.dest = argv[++i]
  }
  return opts
}

function isOutsideRepo(dest) {
  if (!isAbsolute(dest)) return false
  const rel = relative(ROOT, resolve(dest))
  return rel.startsWith('..') || isAbsolute(rel)
}

function main() {
  const opts = parseArgs(process.argv.slice(2))
  if (!opts.dest || !isOutsideRepo(opts.dest)) {
    process.stderr.write('--dest must be an absolute path outside the repo\n')
    process.exit(1)
  }
  const destRoot = resolve(opts.dest)
  // Check the whole staging tree before replacing any engine files.
  for (const dir of PACKAGES) {
    for (const part of ['src', 'package.json']) {
      const path = join(destRoot, 'packages', dir, part)
      if (!existsSync(path)) throw new Error(`Missing ${path}`)
    }
  }
  for (const dir of PACKAGES) {
    const from = join(destRoot, 'packages', dir)
    const to = join(ROOT, 'packages', dir)
    // GSD owns bin/, scripts/, test runners, workspace links and compiler settings.
    // Pi's test compares its reference page with the generator, so those two move together.
    for (const part of ['src', 'test', 'catalog', 'schemas', 'install-lock', 'docs', REFERENCE_GENERATOR, 'CHANGELOG.md']) {
      if (!existsSync(join(from, part))) continue
      rmSync(join(to, part), { recursive: true, force: true })
      cpSync(join(from, part), join(to, part), { recursive: true })
      if (part === REFERENCE_GENERATOR) {
        writeFileSync(join(to, part), readFileSync(join(to, part), 'utf8').replaceAll('@earendil-works/pi-', '@gsd/pi-'))
      }
    }
  }
  execFileSync(process.execPath, [join(__dirname, 'apply-gsd-pi-package-json.cjs'), '--dest', destRoot], {
    cwd: ROOT,
    stdio: 'inherit',
  })
  execFileSync(process.execPath, [join(__dirname, 'normalize-pi-imports.cjs')], {
    cwd: ROOT,
    stdio: 'inherit',
  })
  process.stderr.write(`Installed Pi packages from ${destRoot}\n`)
}

if (require.main === module) main()

module.exports = { parseArgs, isOutsideRepo }
