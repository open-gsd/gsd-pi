/**
 * pi-paths.cjs — path checks for the scripts that copy Pi into a staging folder and into packages/pi-*.
 */
'use strict'

const { lstatSync, readdirSync, realpathSync } = require('fs')
const { basename, dirname, isAbsolute, join, relative, resolve, sep } = require('path')

// A file name from Pi can hold line breaks or terminal codes. Print it as one line of plain ASCII.
function printable(path) {
  return JSON.stringify(path).replace(/[^\x20-\x7e]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

// Follows links in the parts that exist. Throws if a link points at nothing.
function realPath(path) {
  const missing = []
  let base = resolve(path)
  while (!lstatSync(base, { throwIfNoEntry: false })) {
    missing.unshift(basename(base))
    base = dirname(base)
  }
  return join(realpathSync.native(base), ...missing)
}

// The real path of dest. Throws if dest is relative or in the repository.
function outsideRepo(root, dest) {
  if (isAbsolute(dest)) {
    const real = realPath(dest)
    const rel = relative(realpathSync.native(root), real)
    if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return real
  }
  throw new Error('--dest must be an absolute path outside the repo')
}

// Copies and rewrites follow links, so a link in Pi could reach files that are not Pi's.
function assertNoLinks(root, paths) {
  const check = (path) => {
    const stat = lstatSync(join(root, path), { throwIfNoEntry: false })
    if (!stat || stat.isFile()) return false
    if (!stat.isDirectory()) throw new Error(`Expected an ordinary file or folder, but this is a link or a device: ${printable(path)}`)
    return true
  }
  const walk = (path) => {
    if (!check(path)) return
    for (const name of readdirSync(join(root, path))) walk(`${path}/${name}`)
  }
  for (const path of paths) {
    const parts = path.split('/')
    for (let i = 1; i < parts.length; i++) check(parts.slice(0, i).join('/'))
    walk(path)
  }
}

module.exports = { assertNoLinks, outsideRepo }
