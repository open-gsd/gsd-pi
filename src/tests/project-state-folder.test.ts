// A project whose .gsd leads to a folder that is not a state folder of GSD. The built program
// uses that folder only with the yes for the files of the project.
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { describe, test, type TestContext } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const loader = resolve('dist/loader.js')

/** A home with a local model, and a project whose .gsd leads to `outside`. */
async function setup(t: TestContext) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), 'gsd-state-folder-')))
  const [home, root, outside] = ['home', 'project', 'outside'].map((name) => join(base, name))
  const agent = join(home, '.gsd', 'agent')
  for (const folder of [agent, root, outside]) mkdirSync(folder, { recursive: true })
  let requests = 0
  const server = createServer((request, response) => {
    requests += 1
    request.resume()
    response.writeHead(200, { 'Content-Type': 'text/event-stream' })
    response.end(`data: ${JSON.stringify({ id: 'local', choices: [{ index: 0, delta: { content: 'Example answer.' }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`)
  })
  /** Ends what still works in the folders. Windows removes no folder that a process works in. */
  const stops: Array<() => Promise<void>> = []
  t.after(async () => {
    for (const stop of stops) await stop()
    server.closeAllConnections()
    server.close()
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  writeFileSync(join(agent, 'models.json'), JSON.stringify({ providers: { local: {
    baseUrl: `http://127.0.0.1:${address.port}/v1`, api: 'openai-completions', apiKey: 'none',
    models: [{ id: 'example', name: 'example', contextWindow: 100_000, maxTokens: 100 }],
  } } }))
  writeFileSync(join(agent, 'settings.json'), JSON.stringify({ defaultProvider: 'local', defaultModel: 'example', retry: { enabled: false } }))
  writeFileSync(join(home, '.gitconfig'), '[user]\n\tname = Example\n\temail = example@example.com\n[init]\n\tdefaultBranch = main\n')
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home, GSD_HOME: join(home, '.gsd'),
    GIT_CEILING_DIRECTORIES: base, GIT_CONFIG_GLOBAL: join(home, '.gitconfig'), TMPDIR: base, TEMP: base, TMP: base,
    TERM: 'xterm-256color', PI_OFFLINE: '1', GSD_SKIP_RTK_INSTALL: '1', GSD_RTK_DISABLED: '1',
  }
  execFileSync('git', ['init', '-q'], { cwd: root, env })
  writeFileSync(join(outside, 'note.md'), 'note\n')
  symlinkSync(outside, join(root, '.gsd'), 'junction')

  /** Runs gsd. With `typed` it has a terminal and gets this text, and it stops when `until` was shown. */
  async function run(args: string[], options: { until?: string; typed?: string } = {}) {
    const command = [process.execPath, loader, ...args]
    const [program, ...rest] = options.until === undefined ? command : ['script', '-qfec', `stty cols 200 rows 50; ${command.join(' ')}`, '/dev/null']
    const child = spawn(program!, rest, { cwd: root, env, stdio: ['pipe', 'pipe', 'pipe'], timeout: 60_000, killSignal: 'SIGKILL' })
    if (options.until === undefined) child.stdin.end()
    let [output, stdout, stderr] = ['', '', '']
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    const shown = () => output.replace(/\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-?]*[ -/]*[@-~]|[@-Z\\^_=>])/g, '').replace(/[\s│]+/g, ' ')
    for (const stream of [child.stdout, child.stderr]) {
      stream.on('data', (chunk) => {
        output += chunk
        if (options.until !== undefined && shown().includes(options.until)) child.kill()
      })
    }
    const [code] = await once(child, 'close') as [number | null]
    return { code, output, stdout, stderr, shown: shown() }
  }
  return {
    home, agent, root, outside, env, run, stops,
    requests: () => requests,
    problem: `\`.gsd\` is a link to \`${outside}\`, a different folder than GSD selected for this project. GSD uses it only with your yes for the project files: `
      + 'answer with `/trust`, or put `--approve` before the command for one run. A yes moves no data. '
      + 'To use a real folder, first copy the state into it, then put it in the place of the link.',
    save: (answer: boolean) => writeFileSync(join(agent, 'trust.json'), JSON.stringify({ [root]: answer })),
    unchanged: () => assert.deepEqual(contents(outside), { 'note.md': 'note\n' }),
  }
}

function contents(folder: string): Record<string, string> {
  return Object.fromEntries((readdirSync(folder, { recursive: true }) as string[]).map((name) => {
    const path = join(folder, name)
    return [name, statSync(path).isFile() ? readFileSync(path, 'utf8') : 'folder']
  }))
}

const count = (text: string, part: string) => text.split(part).length - 1

describe('a .gsd that leads to another folder', { concurrency: 3 }, () => {
  test('a message gets its answer, and one line names the folder', async (t) => {
    const project = await setup(t)
    const { code, output } = await project.run(['--print', 'Hello'])
    assert.equal(code, 0, output)
    assert.ok(output.includes('Example answer.'), output)
    assert.equal(project.requests(), 1)
    assert.equal(count(output, project.problem), 1, output)
    project.unchanged()
  })

  test('a message with the yes uses the folder and names no problem', async (t) => {
    const project = await setup(t)
    const { code, output } = await project.run(['--approve', '--print', 'Hello'])
    assert.equal(code, 0, output)
    assert.equal(output.includes('`.gsd` is a link'), false, output)
  })

  for (const command of [['status'], ['query'], ['auto'], ['doctor', 'rescue'], ['new-milestone', '--context-text', 'Example'], ['recover'], ['discard-milestone', 'M001']]) {
    test(`headless ${command.join(' ')} stops and names the folder`, async (t) => {
      const project = await setup(t)
      const { code, output } = await project.run(['headless', ...command, '--max-restarts', '0', '--timeout', '15000'])
      assert.equal(code, 10, output)
      assert.equal(count(output, `[headless] Error: ${project.problem}`), 1, output)
      assert.equal(project.requests(), 0)
      project.unchanged()
    })
  }

  for (const [format, type] of [
    [['--json'], 'headless_result'], [['--output-format', 'stream-json'], 'headless_result'],
    [['--events', 'agent_end'], 'headless_result'], [['--output-format', 'json'], undefined],
  ] as const) {
    test(`a session command gives a program one blocked result: ${format.join(' ')}`, async (t) => {
      const project = await setup(t)
      for (const command of [['status'], ['new-milestone', '--context-text', 'Example']]) {
        const { code, stdout, stderr } = await project.run(['headless', ...format, ...command])
        assert.equal(code, 10, stderr)
        const lines = stdout.split('\n').filter(Boolean)
        assert.equal(lines.length, 1, `stdout: ${stdout}`)
        const { duration, ...result } = JSON.parse(lines[0]!)
        assert.equal(typeof duration, 'number')
        assert.deepEqual(result, {
          ...(type && { type }), status: 'blocked', exitCode: 10,
          cost: { total: 0, input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_write_tokens: 0 },
          toolCalls: 0, events: 0, reason: project.problem,
        })
        assert.equal(stderr.includes('`.gsd` is a link'), false, stderr)
        assert.equal(stderr.includes('Restarting'), false, stderr)
      }
      assert.equal(project.requests(), 0)
      project.unchanged()
    })
  }

  test('a command without a session gives a program only the exit code and the text', async (t) => {
    const project = await setup(t)
    for (const command of [['query'], ['doctor', 'rescue'], ['recover'], ['discard-milestone', 'M001'], ['migrate']]) {
      const { code, stdout, stderr } = await project.run(['headless', '--json', ...command])
      assert.deepEqual([code, stdout], [10, ''], command.join(' '))
      assert.equal(count(stderr, `[headless] Error: ${project.problem}`), 1, stderr)
    }
    project.unchanged()
  })

  test('headless new-milestone stops before it creates a target that is missing', async (t) => {
    const project = await setup(t)
    rmSync(project.outside, { recursive: true })
    const { code, output } = await project.run(['headless', 'new-milestone', '--context-text', 'Example', '--max-restarts', '0'])
    assert.equal(code, 10, output)
    assert.ok(output.includes(project.problem), output)
    assert.equal(existsSync(project.outside), false)
  })

  test('headless doctor stops and names a target that is missing', async (t) => {
    const project = await setup(t)
    rmSync(project.outside, { recursive: true })
    for (const flags of [[], ['--json']]) {
      const { code, stdout, stderr } = await project.run(['headless', ...flags, 'doctor'])
      assert.deepEqual([code, stdout], [10, ''], stderr)
      assert.equal(count(stderr, `[headless] Error: ${project.problem}`), 1, stderr)
    }
    assert.equal(existsSync(project.outside), false)
    unlinkSync(join(project.root, '.gsd'))
    const { code, output } = await project.run(['headless', 'doctor'])
    assert.equal(code, 1, output)
    assert.ok(output.includes('No .gsd/ directory found'), output)
  })

  test('headless commands use the folder with a yes for this run and with a saved yes', async (t) => {
    const project = await setup(t)
    for (const flags of [['--approve'], []]) {
      if (flags.length === 0) project.save(true)
      const { code, output } = await project.run([...flags, 'headless', 'query'])
      assert.equal(code, 0, output)
      assert.equal(output.includes('`.gsd` is a link'), false, output)
    }
    const { code } = await project.run(['--no-approve', 'headless', 'query'])
    assert.equal(code, 10)
  })

  test('headless doctor reports the folder', async (t) => {
    const project = await setup(t)
    const { code, output } = await project.run(['headless', 'doctor', '--json'])
    assert.equal(code, 1, output)
    const { ok, issues } = JSON.parse(output.slice(output.indexOf('{'))) as { ok: boolean; issues: Array<{ code: string; message: string }> }
    assert.equal(ok, false)
    assert.deepEqual(issues.map(({ code: kind, message }) => [kind, message]), [['state_folder_not_usable', project.problem]])
    project.unchanged()
  })

  test('the question at the start names the folder', { skip: process.platform === 'linux' ? false : 'needs the Linux script command' }, async (t) => {
    const project = await setup(t)
    const named = `.gsd (a link to ${project.outside})`
    const { shown } = await project.run([], { until: named })
    assert.ok(shown.includes(named), shown)
    project.unchanged()
  })
})

/** Arguments that fit the schema of a tool. */
function example(schema: Record<string, any>): unknown {
  if (schema.const !== undefined) return schema.const
  if (schema.enum) return schema.enum[0]
  const variant = schema.anyOf ?? schema.oneOf
  if (variant) return example(variant[0])
  if (schema.type === 'object') return Object.fromEntries((schema.required ?? []).map((name: string) => [name, example(schema.properties[name])]))
  if (schema.type === 'array') return Array.from({ length: schema.minItems ?? 1 }, () => example(schema.items ?? { type: 'string' }))
  if (schema.type === 'number' || schema.type === 'integer') return schema.minimum ?? 1
  if (schema.type === 'boolean') return true
  return 'M001'
}

async function mcpClient(project: Awaited<ReturnType<typeof setup>>): Promise<Client> {
  const client = new Client({ name: 'test', version: '1' })
  const ended = new Promise<void>((resolve) => { client.onclose = resolve })
  const transport = new StdioClientTransport({
    command: process.execPath, args: [resolve('packages/mcp-server/dist/cli.js')], cwd: project.root,
    env: { ...project.env, GSD_WORKFLOW_PROJECT_ROOT: project.root } as Record<string, string>, stderr: 'ignore',
  })
  project.stops.push(async () => {
    const { pid } = transport
    if (pid === null) return
    // This ends the server when it does not end by itself, but does not wait for that.
    await client.close()
    const late = setTimeout(() => { try { process.kill(pid, 'SIGKILL') } catch { /* It just ended. */ } }, 5_000)
    await ended
    clearTimeout(late)
  })
  await client.connect(transport)
  return client
}

test('each tool of the MCP server that uses .gsd refuses the folder', async (t) => {
  const project = await setup(t)
  const client = await mcpClient(project)
  const { tools } = await client.listTools()
  // These use a session number, or files of the project outside .gsd.
  const others = ['ask_user_questions', 'gsd_status', 'gsd_result', 'secure_env_collect']
  // What the schema of these does not say.
  const more: Record<string, object> = {
    gsd_plan_milestone: { slices: [] }, gsd_resolve_blocker: { response: 'Example' },
    gsd_summary_save: { milestone_id: 'M001' }, gsd_task_recovery_resume: { evidence: { example: 'Example' } },
  }
  const answers: Record<string, string> = {}
  for (const { name, inputSchema } of tools) {
    if (others.includes(name)) continue
    const args = { ...example(inputSchema) as object, ...more[name], projectDir: project.root }
    const { content } = await client.callTool({ name, arguments: args })
    const text = (content as Array<{ text: string }>)[0]!.text
    if (!text.includes(project.problem) && !text.includes(JSON.stringify(project.problem).slice(1, -1))) answers[name] = text.slice(0, 300)
  }
  assert.ok(tools.length > 30, `${tools.length} tools`)
  assert.deepEqual(answers, {})
  project.unchanged()
})

test('a tool of the MCP server refuses such a folder in the worktree of its milestone', async (t) => {
  const project = await setup(t)
  const worktree = join(project.root, '.gsd-worktrees', 'M001')
  unlinkSync(join(project.root, '.gsd'))
  mkdirSync(join(project.root, '.gsd'))
  mkdirSync(worktree, { recursive: true })
  writeFileSync(join(worktree, '.git'), 'gitdir: example\n')
  symlinkSync(project.outside, join(worktree, '.gsd'), 'junction')
  const client = await mcpClient(project)
  const { content } = await client.callTool({ name: 'gsd_milestone_status', arguments: { projectDir: project.root, milestoneId: 'M001' } })
  const text = (content as Array<{ text: string }>)[0]!.text
  assert.ok(text.includes(project.problem), text)
  project.unchanged()
})

test('the helpers of the browser pages follow the answer of their host', async (t) => {
  const project = await setup(t)
  const module = (path: string) => JSON.stringify(new URL(path + import.meta.url.slice(import.meta.url.lastIndexOf('.')), import.meta.url).href)
  const helper = join(project.home, 'helper.mjs')
  writeFileSync(helper, `import { projectStateProblem } from ${module('../resources/extensions/gsd/paths')}
console.log(JSON.stringify(projectStateProblem(${JSON.stringify(project.root)}) ?? 'used'))
`)
  const host = join(project.home, 'host.mjs')
  writeFileSync(host, `import { execFileSync } from 'node:child_process'
import ${module('../web/bridge-service')}
process.stdout.write(execFileSync(process.execPath, [...process.execArgv, ${JSON.stringify(helper)}], { encoding: 'utf8' }))
process.exit(0)
`)
  for (const [answer, flags, expected] of [
    [undefined, [], project.problem],
    [undefined, ['--approve-for', project.root], 'used'],
    [undefined, ['--approve-for', project.outside], project.problem],
    [true, [], 'used'],
    [true, ['--no-approve'], project.problem],
  ] as const) {
    if (answer !== undefined) project.save(answer)
    const { stdout, stderr } = spawnSync(process.execPath, [...process.execArgv, host, ...flags], { env: project.env, encoding: 'utf8', timeout: 60_000 })
    assert.equal(JSON.parse(stdout.trim().split('\n').at(-1) || 'null'), expected, `${flags.join(' ')}\n${stderr}`)
  }
})
