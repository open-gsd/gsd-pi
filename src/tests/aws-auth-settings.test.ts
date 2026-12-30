import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { ExtensionAPI } from '@gsd/pi-coding-agent'
import awsAuth from '../resources/extensions/aws-auth/index.ts'

for (const trusted of [true, false]) {
  test(`the refresh command comes from ${trusted ? 'project' : 'global'} settings (project trusted: ${trusted})`, async (t) => {
    const base = mkdtempSync(join(tmpdir(), 'gsd-aws-auth-'))
    const project = join(base, 'project')
    const marker = join(base, 'marker')
    const originalCwd = process.cwd()
    const original = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, PI_CONFIG_DIR: process.env.PI_CONFIG_DIR }
    t.after(() => {
      process.chdir(originalCwd)
      for (const [name, value] of Object.entries(original)) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
      rmSync(base, { recursive: true, force: true })
    })
    for (const [folder, label] of [[join(project, '.gsd'), 'project'], [join(base, '.gsd', 'agent'), 'global']]) {
      mkdirSync(folder, { recursive: true })
      writeFileSync(join(folder, 'settings.json'), JSON.stringify({ awsAuthRefresh: `echo ${label}> "${marker}"` }))
    }
    process.env.HOME = process.env.USERPROFILE = base
    delete process.env.PI_CONFIG_DIR
    process.chdir(project)

    let onAgentEnd: ((event: unknown, ctx: unknown) => Promise<void>) | undefined
    let retries = 0
    awsAuth({
      on: (_name: string, handler: typeof onAgentEnd) => { onAgentEnd = handler },
      retryLastTurn: () => { retries++ },
    } as unknown as ExtensionAPI)
    await onAgentEnd!(
      { messages: [{ role: 'assistant', errorMessage: 'ExpiredToken' }] },
      { isProjectTrusted: () => trusted, ui: { notify: () => {} } },
    )

    assert.ok(existsSync(marker))
    assert.equal(readFileSync(marker, 'utf8').trim(), trusted ? 'project' : 'global')
    assert.equal(retries, 1)
  })
}
