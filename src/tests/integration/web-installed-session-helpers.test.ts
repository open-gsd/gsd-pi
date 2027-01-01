import test, { type TestContext } from "node:test"
import assert from "node:assert/strict"
import { EventEmitter } from "node:events"
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { PassThrough } from "node:stream"
import { pathToFileURL } from "node:url"

const repoRoot = process.cwd()
const LOADER_DIR = "src/resources/extensions/gsd/tests"
const bridge = await import("../../web/bridge-service.ts")
const onboarding = await import("../../web/onboarding-service.ts")
const browserRoute = await import("../../../web/app/api/session/browser/route.ts")
const manageRoute = await import("../../../web/app/api/session/manage/route.ts")

/** Session process stand-in: reports one active session and accepts no other command. */
function spawnSessionProcess(activePath: string) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null as number | null,
    kill(signal: NodeJS.Signals = "SIGTERM") {
      child.exitCode ??= 0
      queueMicrotask(() => child.emit("exit", child.exitCode, signal))
      return true
    },
  })
  let buffer = ""
  child.stdin.on("data", (chunk) => {
    buffer += chunk
    const lines = buffer.split("\n")
    buffer = lines.pop() ?? ""
    for (const line of lines) {
      const { id, type } = JSON.parse(line)
      const response = type === "get_state"
        ? { success: true, data: { sessionId: "active", sessionFile: activePath, messageCount: 0 } }
        : { success: false, error: `unexpected command: ${type}` }
      child.stdout.write(`${JSON.stringify({ id, type: "response", command: type, ...response })}\n`)
    }
  })
  return child as any
}

/**
 * Package root with a compiled session manager that imports a workspace package
 * and a relative file, as the real one does. Each helper logs what reached it.
 */
function makeFixture(t: TestContext, packageDir: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "gsd-web-session-helpers-")))
  t.after(async () => {
    await bridge.resetBridgeServiceForTests()
    onboarding.resetOnboardingServiceForTests()
    rmSync(root, { recursive: true, force: true })
  })

  const packageRoot = join(root, packageDir)
  const sessionsDir = join(root, "sessions")
  const projectCwd = join(root, "project")
  const logPath = join(root, "helpers.jsonl")
  const write = (path: string, content: string) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, content)
    return path
  }

  write(join(packageRoot, "package.json"), '{"name":"@opengsd/gsd-pi","type":"module"}')
  write(join(packageRoot, "dist/loader.js"), "")
  write(join(packageRoot, "packages/pi-ai/package.json"), '{"name":"@gsd/pi-ai","type":"module","exports":"./dist/index.js"}')
  write(join(packageRoot, "packages/pi-ai/dist/index.js"), 'export const entryType = "session_info"\n')
  write(join(packageRoot, "packages/pi-coding-agent/dist/core/session-log.js"), `
import { appendFileSync } from "node:fs"
export const log = (operation) => appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({
  operation, inherited: globalThis.inheritedOption === true, sourceLoader: globalThis.sourceLoader === true,
}) + "\\n")
`)
  write(join(packageRoot, "packages/pi-coding-agent/dist/core/session-manager.js"), `
import { appendFileSync, readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { entryType } from "@gsd/pi-ai"
import { log } from "./session-log.js"
export class SessionManager {
  static async list(cwd, dir) {
    log("list")
    return readdirSync(dir).sort().map((file) => {
      const entries = readFileSync(join(dir, file), "utf8").trim().split("\\n").map((line) => JSON.parse(line))
      const created = new Date(entries[0].timestamp)
      return {
        path: join(dir, file), id: entries[0].id, cwd, created, modified: created, messageCount: 0,
        name: entries.findLast((entry) => entry.type === entryType)?.name, firstMessage: "", allMessagesText: "",
      }
    })
  }
  static open(path) {
    return { appendSessionInfo: (name) => { log("append"); appendFileSync(path, JSON.stringify({ type: entryType, name }) + "\\n") } }
  }
}
`)
  mkdirSync(join(packageRoot, "node_modules/@gsd"), { recursive: true })
  symlinkSync(join(packageRoot, "packages/pi-ai"), join(packageRoot, "node_modules/@gsd/pi-ai"), "junction")

  mkdirSync(projectCwd)
  const session = (id: string) => write(
    join(sessionsDir, `${id}.jsonl`),
    `${JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-03-14T18:00:00.000Z", cwd: projectCwd })}\n`,
  )
  const paths = { active: session("active"), inactive: session("inactive"), unrelated: session("unrelated") }

  const inherited = write(join(root, "inherited.mjs"), "globalThis.inheritedOption = true\n")
  bridge.configureBridgeServiceForTests({
    env: {
      ...process.env,
      NODE_OPTIONS: `--import ${pathToFileURL(inherited).href}`,
      GSD_WEB_PROJECT_CWD: projectCwd,
      GSD_WEB_PROJECT_SESSIONS_DIR: sessionsDir,
      GSD_WEB_PACKAGE_ROOT: packageRoot,
    },
    spawn: () => spawnSessionProcess(paths.active),
  })

  return {
    packageRoot,
    paths,
    write,
    helpers: () => readFileSync(logPath, "utf8").trim().split("\n").map((line) => JSON.parse(line)),
  }
}

/** The routes do not catch a failed list helper, so Next.js answers 500. */
async function answer(response: Promise<Response>): Promise<Response> {
  await assert.doesNotReject(response)
  return await response
}

async function listSessionNames(): Promise<Record<string, string | undefined>> {
  const response = await answer(browserRoute.GET(new Request("http://localhost/api/session/browser")))
  assert.equal(response.status, 200)
  const { sessions } = await response.json() as any
  return Object.fromEntries(sessions.map((session: any) => [session.id, session.name]))
}

async function rename(sessionPath: string, name: string) {
  const response = await answer(manageRoute.POST(new Request("http://localhost/api/session/manage", {
    method: "POST",
    body: JSON.stringify({ action: "rename", sessionPath, name }),
  })))
  return { status: response.status, body: await response.json() as any }
}

function makeInstalledFixture(t: TestContext) {
  const fixture = makeFixture(t, "node_modules/@opengsd/gsd-pi")
  // The package ships the source loader, but not the package sources it points to.
  const loaderDir = join(fixture.packageRoot, LOADER_DIR)
  mkdirSync(loaderDir, { recursive: true })
  for (const file of ["resolve-ts.mjs", "dist-redirect.mjs"]) {
    copyFileSync(join(repoRoot, LOADER_DIR, file), join(loaderDir, file))
  }
  return fixture
}

test("an installed package lists saved sessions with only its compiled files", async (t) => {
  const fixture = makeInstalledFixture(t)

  assert.deepEqual(await listSessionNames(), { active: undefined, inactive: undefined, unrelated: undefined })
  assert.deepEqual(fixture.helpers(), [{ operation: "list", inherited: true, sourceLoader: false }])
})

test("an installed package renames an inactive session with only its compiled files", async (t) => {
  const fixture = makeInstalledFixture(t)
  const before = Object.fromEntries(Object.entries(fixture.paths).map(([id, path]) => [id, readFileSync(path, "utf8")]))

  const { status, body } = await rename(fixture.paths.inactive, "Renamed")

  assert.equal(status, 200, body.error)
  assert.equal(body.mutation, "session_file")
  assert.deepEqual(await listSessionNames(), { active: undefined, inactive: "Renamed", unrelated: undefined })
  assert.equal(
    readFileSync(fixture.paths.inactive, "utf8"),
    `${before.inactive}${JSON.stringify({ type: "session_info", name: "Renamed" })}\n`,
  )
  assert.equal(readFileSync(fixture.paths.active, "utf8"), before.active)
  assert.equal(readFileSync(fixture.paths.unrelated, "utf8"), before.unrelated)
  assert.deepEqual(
    fixture.helpers().map(({ operation, inherited }) => [operation, inherited]),
    [["list", true], ["append", true], ["list", true]],
  )
})

test("a source checkout still runs both session helpers with the source loader", async (t) => {
  // NODE_OPTIONS splits a raw path at the space. Quotes fix that, but "#" still cuts the path short.
  const fixture = makeFixture(t, "source checkout #1")
  fixture.write(join(fixture.packageRoot, LOADER_DIR, "resolve-ts.mjs"), "globalThis.sourceLoader = true\n")

  const { status, body } = await rename(fixture.paths.inactive, "Renamed")

  assert.equal(status, 200, body.error)
  assert.deepEqual(fixture.helpers(), [
    { operation: "list", inherited: true, sourceLoader: true },
    { operation: "append", inherited: true, sourceLoader: true },
  ])
})
