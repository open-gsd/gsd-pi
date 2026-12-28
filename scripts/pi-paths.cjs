/**
 * pi-paths.cjs — path checks for the scripts that copy Pi into a staging folder and into packages/pi-*.
 */
'use strict'

const { lstatSync, readdirSync, readFileSync, realpathSync } = require('fs')
const path = require('path')
const { basename, dirname, isAbsolute, join, resolve } = path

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

// True if file is the folder or is in it. Between two Windows drives, relative() gives an absolute path.
function contains(folder, file, { isAbsolute, relative, sep } = path) {
  const rel = relative(folder, file)
  return rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

// The real path of dest. Throws if dest is relative, in the repository or a folder around it.
function outsideRepo(root, dest) {
  if (isAbsolute(dest)) {
    const real = realPath(dest)
    const repo = realpathSync.native(root)
    if (!contains(repo, real) && !contains(real, repo)) return real
  }
  throw new Error('--dest must be an absolute path outside the repo, and not a folder that contains the repo')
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

// One line for each path that is not the same in both folders. A link is never the same.
// Only the path of the first call may be missing on both sides. A name from a folder list must exist.
function differences(root, rebuilt, path, listed = false) {
  const [here, there] = [root, rebuilt].map((base) => {
    const stat = lstatSync(join(base, path), { throwIfNoEntry: false })
    return !stat ? 'missing' : stat.isFile() ? 'a file' : stat.isDirectory() ? 'a folder' : 'a link or a device'
  })
  if (here !== there || here === 'a link or a device') return [`${printable(path)} is ${here} here and ${there} in the rebuilt engine`]
  if (here === 'a folder') {
    const names = new Set([root, rebuilt].flatMap((base) => readdirSync(join(base, path))))
    return [...names].sort().flatMap((name) => differences(root, rebuilt, `${path}/${name}`, true))
  }
  if (here === 'missing' && listed) return [`${printable(path)} is in a folder, but its name is not valid text`]
  if (here === 'missing' || readFileSync(join(root, path)).equals(readFileSync(join(rebuilt, path)))) return []
  return [`${printable(path)} has other content in the rebuilt engine`]
}

module.exports = { assertNoLinks, contains, differences, outsideRepo }
