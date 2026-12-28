import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import test from 'node:test'
import { discoverExtensionEntryPaths } from '../extension-discovery.ts'
import { buildResourceLoader } from '../resource-loader.ts'

for (const [mode, args] of [
  ['screen', []],
  ['print', ['-p']],
  ['RPC', ['--mode', 'rpc']],
  ['bare headless child', ['--mode', 'rpc', '--bare', '--append-system-prompt', 'Child instructions']],
  ['subagent', ['--mode', 'json', '-p', '--no-session', '--append-system-prompt', 'prompt.txt']],
] as const) {
  test(mode + ' loads the enabled installed extensions', async t => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'gsd-print-extensions-')))
    const original = process.cwd()
    t.after(() => {
      process.chdir(original)
      rmSync(home, { recursive: true, force: true })
    })
    const cwd = join(home, 'project')
    const gsd = join(home, '.gsd')
    const agent = join(gsd, 'agent')
    const installed = join(gsd, 'extensions')
    const marker = join(home, 'loaded')

    // Record module evaluation, so a disabled extension cannot run even its top-level code.
    function extension(root: string, id: string, name = id, entries = ['index.js']) {
      const dir = join(root, 'extensions', name)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'extension-manifest.json'), JSON.stringify({ id, name, version: '1.0.0', tier: 'community' }))
      if (entries.length > 1) {
        writeFileSync(join(dir, 'package.json'), JSON.stringify({ pi: { extensions: entries } }))
      }
      for (const entry of entries) {
        const label = entries.length > 1 ? `${name}/${entry}` : name
        writeFileSync(join(dir, entry), [
          'import { appendFileSync } from "node:fs"',
          `appendFileSync(${JSON.stringify(marker)}, ${JSON.stringify(label + '\n')})`,
          'export default function () {}',
        ].join('\n'))
      }
      return dir
    }

    extension(agent, 'shared', 'bundled')
    const pair = ['one.js', 'two.js']
    extension(gsd, 'shared', 'installed', pair)
    const project = join(cwd, '.gsd')
    extension(project, 'project-local', 'project-local', pair)
    extension(agent, 'project-local', 'agent-copy', pair)
    extension(gsd, 'dev', 'installed-copy', pair)
    extension(agent, 'dev', 'other-copy')
    const dev = extension(home, 'dev', 'dev', pair)
    extension(gsd, 'folder', 'folder-copy')
    const folder = extension(home, 'folder')
    const manual = extension(home, 'disabled', 'manual')
    const userSkill = join(agent, 'skills', 'user-example')
    mkdirSync(userSkill, { recursive: true })
    writeFileSync(join(userSkill, 'SKILL.md'), '---\nname: user-example\ndescription: User example\n---\nBody')
    extension(gsd, 'disabled')
    extension(gsd, 'user-disabled')
    extension(gsd, 'excluded')
    extension(gsd, 'exact')
    extension(gsd, 'excluded-but-included')
    extension(gsd, 'project-disabled')
    writeFileSync(join(cwd, 'prompt.txt'), 'Child instructions')
    writeFileSync(join(agent, 'settings.json'), JSON.stringify({
      extensions: ['!../extensions/excl*/**', '+../extensions/excluded-but-included/index.js', '-../extensions/exact/index.js'],
    }))
    writeFileSync(join(installed, 'registry.json'), JSON.stringify({
      version: 1,
      entries: {
        ['project-disabled::project::' + cwd]: { id: 'project-disabled', enabled: false, source: 'project', projectDir: cwd },
        'user-disabled': { id: 'user-disabled', enabled: false, source: 'user' },
        ['user-disabled::project::' + cwd]: { id: 'user-disabled', enabled: true, source: 'project', projectDir: cwd },
        shared: { id: 'shared', enabled: true, source: 'user' },
        disabled: { id: 'disabled', enabled: false, source: 'user' },
      },
    }))

    const paths = [join(dev, 'one.js'), join(dev, 'two.js'), folder, join(manual, 'index.js')]
    const expected = [
      'dev/one.js', 'dev/two.js', 'excluded-but-included', 'folder', 'installed/one.js', 'installed/two.js',
      'manual', 'project-local/one.js', 'project-local/two.js',
    ]
    function check(warnings: string) {
      assert.deepEqual(readFileSync(marker, 'utf8').trim().split('\n').sort(), expected)
      const skipped = warnings.split('\n').filter(line => line.includes('Skipping duplicate extension'))
      for (const copy of ['agent-copy', 'bundled', 'installed-copy', 'other-copy', 'folder-copy']) {
        assert.equal(skipped.filter(line => line.includes(copy)).length, 1, warnings)
      }
    }

    if (mode === 'screen') {
      process.chdir(cwd)
      const loader = await buildResourceLoader(agent, { additionalExtensionPaths: paths })
      await loader.reload()
      check(loader.getExtensions().warnings?.map(w => w.warning).join('\n') ?? '')
      return
    }

    // Stop at session_start before any prompt or RPC input is needed.
    const explicit = join(home, 'explicit.js')
    writeFileSync(explicit, [
      'export default function (pi) {',
      '  pi.on("session_start", (_event, ctx) => {',
      '    if (process.env.EXPECT_PROMPT && !ctx.getSystemPrompt().includes("Child instructions")) process.exit(2)',
      '    const listed = pi.getCommands().some(command => command.name === "skill:user-example")',
      '    if (listed === (process.env.BARE === "1")) process.exit(3)',
      '    process.exit(0)',
      '  })',
      '}',
    ].join('\n'))
    if (mode === 'subagent') {
      // The parent forwards every bundled path, remapped to the agent directory.
      const bundled = resolve('dist/resources/extensions')
      for (const file of discoverExtensionEntryPaths(bundled)) {
        paths.push(join(agent, 'extensions', relative(bundled, file)))
      }
    }
    paths.push(explicit)
    const result = spawnSync(process.execPath, [resolve('dist/loader.js'), ...args, ...paths.flatMap(path => ['--extension', path])], {
      cwd, encoding: 'utf8', timeout: 30_000, killSignal: 'SIGKILL',
      env: {
        GIT_CEILING_DIRECTORIES: home,
        EXPECT_PROMPT: args.some(arg => arg === '--append-system-prompt') ? '1' : '',
        PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home,
        TMPDIR: home, TEMP: home, TMP: home, GSD_HOME: gsd, GSD_SKIP_RTK_INSTALL: '1',
        BARE: args.some(arg => arg === '--bare') ? '1' : '',
      },
    })
    assert.ifError(result.error)
    assert.equal(result.status, 0, result.stderr)
    check(result.stderr)
  })
}
