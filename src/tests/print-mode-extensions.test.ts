import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import { discoverExtensionEntryPaths } from '../extension-discovery.ts'

for (const [mode, args] of [
  ['screen', []],
  ['print', ['-p']],
  ['explicit bundled file', ['-p']],
  ['RPC', ['--mode', 'rpc']],
  ['bare headless child', ['--mode', 'rpc', '--bare', '--append-system-prompt', 'Child instructions']],
  ['subagent', ['--mode', 'json', '-p', '--no-session', '--append-system-prompt', 'prompt.txt']],
] as const) {
  test(mode + ' loads the enabled installed extensions', t => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'gsd-print-extensions-')))
    t.after(() => rmSync(home, { recursive: true, force: true }))
    const root = join(home, 'project')
    const cwd = join(root, 'subfolder')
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
    const shared = extension(gsd, 'shared', 'installed', pair)
    const project = join(cwd, '.gsd')
    const localContext = extension(gsd, 'context7', 'installed-context7')
    const bundledContext = join(agent, 'extensions', 'context7')
    const noManifest = extension(gsd, 'no-manifest')
    rmSync(join(noManifest, 'extension-manifest.json'))
    const agentCopy = extension(agent, 'project-local', 'agent-copy', pair)
    const userPath = extension(cwd, 'user-path')
    const userPackage = extension(home, 'user-package', 'user-package', pair)
    extension(gsd, 'dev', 'installed-copy', pair)
    extension(agent, 'dev', 'other-copy')
    const dev = extension(home, 'dev', 'dev', pair)
    extension(gsd, 'folder', 'folder-copy')
    const folder = extension(home, 'folder')
    const manual = extension(home, 'disabled', 'manual')
    // Each user source competes with both project sources. The project settings
    // point outside cwd and the user settings point inside it.
    const collisions = [
      ['dev', dev], // explicit
      ['shared', shared], // installed
      ['gsd', join(agent, 'extensions', 'gsd')], // bundled
      ['subagent', join(agent, 'extensions', 'subagent')],
      ['project-local', agentCopy], // agent folder
      ['user-path', userPath], // user settings path
      ['user-package', userPackage], // user settings package
    ].map(([id, selected]) => {
      const local = extension(project, id, id, ['project-one.js', 'project-two.js'])
      const configured = extension(root, id, 'configured-' + id)
      return { id, selected, local, configured }
    })
    writeFileSync(join(project, 'settings.json'), JSON.stringify({
      extensions: collisions.map(({ configured }) => join(configured, 'index.js')),
    }))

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
      packages: [userPackage],
      extensions: [
        join(userPath, 'index.js'),
        '!../extensions/excl*/**', '+../extensions/excluded-but-included/index.js', '-../extensions/exact/index.js',
      ],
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
      'manual', 'agent-copy/one.js', 'agent-copy/two.js', 'user-path', 'user-package/one.js', 'user-package/two.js',
    ]
    const useBundle = mode === 'explicit bundled file'
    if (useBundle) paths.push(join(bundledContext, 'index.js'))
    else expected.push('installed-context7')

    function check(warnings: string) {
      assert.deepEqual(readFileSync(marker, 'utf8').trim().split('\n').sort(), expected.sort())
      const skipped = warnings.split('\n').filter(line => line.includes('Skipping duplicate extension'))
      const [omitted, selected] = useBundle ? [localContext, bundledContext] : [bundledContext, localContext]
      assert.equal(skipped.filter(line => line.includes(`'context7' at ${omitted}. Using ${selected}.`)).length, 1, warnings)
      for (const { id, selected, local, configured } of collisions) {
        for (const dir of [local, configured]) {
          const message = `'${id}' at ${dir}. Using ${selected}.`
          assert.equal(skipped.filter(line => line.includes(message)).length, 1, warnings)
        }
      }
      for (const copy of ['bundled', 'installed-copy', 'other-copy', 'folder-copy']) {
        assert.equal(skipped.filter(line => line.includes(copy)).length, 1, warnings)
      }
    }

    const env: NodeJS.ProcessEnv = {
      GIT_CEILING_DIRECTORIES: home,
      EXPECT_PROMPT: args.some(arg => arg === '--append-system-prompt') ? '1' : '',
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home,
      TMPDIR: home, TEMP: home, TMP: home, GSD_HOME: gsd, GSD_SKIP_RTK_INSTALL: '1',
      BARE: args.some(arg => arg === '--bare') ? '1' : '',
    }
    const options = { cwd, env, encoding: 'utf8', timeout: 30_000, killSignal: 'SIGKILL' } as const
    if (mode === 'screen') {
      // Keep background listeners from the real bundled extensions out of the test runner.
      const url = pathToFileURL(resolve('dist/resource-loader.js')).href
      const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
        import assert from 'node:assert/strict'
        import { initResources, buildResourceLoader } from ${JSON.stringify(url)}
        const [agent, ...additionalExtensionPaths] = process.argv.slice(1)
        initResources(agent)
        const loader = await buildResourceLoader(agent, { additionalExtensionPaths })
        await loader.reload()
        const { extensions, warnings, errors } = loader.getExtensions()
        const core = extensions.find(ext => ext.commands.has('gsd'))
        assert.ok(core?.tools.has('gsd_decision_save'), JSON.stringify(errors))
        assert.ok(core.handlers.get('tool_call')?.length >= 2)
        assert.ok(extensions.some(ext => ext.tools.has('subagent')))
        for (const item of warnings ?? []) console.error(item.warning)
        process.exit(0)
      `, agent, ...paths], options)
      assert.ifError(result.error)
      assert.equal(result.status, 0, result.stderr)
      check(result.stderr)
      return
    }

    // Stop at session_start before any prompt or RPC input is needed.
    const explicit = join(home, 'explicit.js')
    writeFileSync(explicit, [
      'export default function (pi) {',
      '  pi.on("session_start", (_event, ctx) => {',
      '    if (process.env.EXPECT_PROMPT && !ctx.getSystemPrompt().includes("Child instructions")) process.exit(2)',
      '    const commands = pi.getCommands().map(command => command.name)',
      '    const tools = pi.getAllTools().map(tool => tool.name)',
      '    if (!commands.includes("gsd") || !tools.includes("gsd_decision_save")) process.exit(4)',
      '    if (!process.env.GSD_SUBAGENT_CHILD && !tools.includes("subagent")) process.exit(5)',
      '    const listed = commands.includes("skill:user-example")',
      '    if (listed === (process.env.BARE === "1")) process.exit(3)',
      '    process.exit(0)',
      '  })',
      '}',
    ].join('\n'))
    if (mode === 'subagent') {
      env.GSD_SUBAGENT_CHILD = '1'
      // The parent forwards every bundled path, remapped to the agent directory.
      const bundled = resolve('dist/resources/extensions')
      for (const file of discoverExtensionEntryPaths(bundled)) {
        paths.push(join(agent, 'extensions', relative(bundled, file)))
      }
    }
    paths.push(explicit)
    const extensionArgs = paths.flatMap(path => ['--extension', path])
    // The project brings its own extensions, so the start needs a yes.
    const result = spawnSync(process.execPath, [resolve('dist/loader.js'), '--approve', ...extensionArgs, ...args], options)
    assert.ifError(result.error)
    assert.equal(result.status, 0, result.stderr)
    check(result.stderr)
  })
}
