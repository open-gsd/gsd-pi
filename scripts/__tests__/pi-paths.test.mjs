import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join, parse, win32 } from 'node:path'
import test from 'node:test'

const { contains, outsideRepo } = createRequire(import.meta.url)('../pi-paths.cjs')

test('a destination is neither in the repository nor a folder around it', (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'pi-paths-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const name of ['repo', '..repo']) {
    const parent = join(root, 'work')
    const repo = join(parent, name)
    mkdirSync(repo, { recursive: true })
    const link = join(root, `link-${name}`)
    symlinkSync(parent, link, 'junction')
    for (const dest of [repo, join(repo, 'new'), join(repo, '..name'), parent, root, parse(root).root, link]) {
      assert.throws(() => outsideRepo(repo, dest), /outside the repo, and not a folder that contains the repo/, dest)
    }
    for (const dest of [`${repo}-stage`, join(parent, '..name'), join(root, 'wor'), join(root, 'other', name)]) {
      assert.equal(outsideRepo(repo, dest), dest)
    }
  }
})

test('the path check knows Windows drives', () => {
  for (const [folder, file, expected] of [
    ['C:\\', 'C:\\work\\repo', true],
    ['c:\\Work', 'C:\\work\\repo', true],
    ['C:\\work', 'C:\\work\\..name', true],
    ['D:\\', 'C:\\work\\repo', false],
    ['D:\\work', 'C:\\work\\repo', false],
    ['C:\\work\\repo', 'C:\\work\\repo-stage', false],
    ['C:\\work\\repo', 'C:\\work\\..name', false],
  ]) assert.equal(contains(folder, file, win32), expected, `${folder} ${file}`)
})
