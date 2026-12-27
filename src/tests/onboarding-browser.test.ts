import assert from "node:assert/strict"
import childProcess from "node:child_process"
import { mkdtempSync, rmSync } from "node:fs"
import { registerHooks, syncBuiltinESMExports } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"

const dir = mkdtempSync(join(tmpdir(), "gsd-setup-"))
const previous = process.env.GSD_HOME
process.env.GSD_HOME = dir
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "@clack/prompts") {
      const source = "export const { select, text, log, spinner, isCancel, cancel, note } = globalThis.setupPrompts"
      return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(source) }
    }
    if (context.parentURL?.endsWith("/onboarding.js") || context.parentURL?.endsWith("/onboarding.ts")) {
      if (!specifier.endsWith("claude-cli-check.js") && !specifier.endsWith("/readiness.js")) return next(specifier, context)
      const source = "export const isClaudeCliReady = async () => false, settleAntigravityCliReadiness = isClaudeCliReady, settleCursorAgentReadiness = isClaudeCliReady, settleGeminiCliReadiness = isClaudeCliReady"
      return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(source) }
    }
    return next(specifier, context)
  },
})
after(() => {
  hooks.deregister()
  Reflect.deleteProperty(globalThis, "setupPrompts")
  if (previous === undefined) delete process.env.GSD_HOME
  else process.env.GSD_HOME = previous
  rmSync(dir, { recursive: true, force: true })
})

const { runOnboarding } = await import("../onboarding.js")
const { AuthStorage } = await import("@gsd/pi-coding-agent/core/auth-storage.js")
const { ModelRuntime } = await import("@gsd/pi-coding-agent/core/model-runtime.js")

const cancel = Symbol()
let spinning = false
let overlap = false
let answers: string[]
let messages: string[]
let notes: string[]
const check = () => { if (spinning) overlap = true }
Reflect.set(globalThis, "setupPrompts", {
  spinner: () => ({ start() { spinning = true }, stop() { spinning = false } }),
  isCancel: (answer: unknown) => answer === cancel,
  cancel() {},
  async select({ options }: { options: { value: string }[] }) {
    check()
    const answer = answers.shift()
    if (!answer) throw cancel // end setup at the next step
    assert.ok(options.some(option => option.value === answer))
    return answer
  },
  async text() { check(); return cancel },
  note: (message: string, title: string) => { check(); notes.push(message, title) },
  log: { info: check, step: check, warn: (text: string) => messages.push(text), success: check },
})

for (const scenario of ["first run", "config", "cancel prompt", "malformed reply"]) {
  test(`browser sign-in during setup: ${scenario}`, { timeout: 30000 }, async (t) => {
    const cancelled = scenario === "cancel prompt"
    const provider = cancelled ? "github-copilot" : "xai"
    answers = ["browser", provider]
    messages = []
    notes = []
    spinning = overlap = false
    const path = join(dir, scenario + ".json")
    const storage = AuthStorage.create(path)
    const runtime = scenario === "first run"
      ? await ModelRuntime.create({ credentials: storage, modelsPath: null, allowModelNetwork: false })
      : undefined
    const login = runtime && t.mock.method(runtime, "login")
    const open = t.mock.method(childProcess, "execFile", () => ({}))
    syncBuiltinESMExports()
    t.after(() => { open.mock.restore(); syncBuiltinESMExports() })
    const secret = (part: string) => ["private", part, "fixture"].join("-")
    const fetch = t.mock.method(globalThis, "fetch", async (url: string) => {
      if (scenario === "malformed reply") return Response.json({ error_description: secret("detail") }, { status: 503 })
      if (url.endsWith("/device/code")) {
        return Response.json({
          verification_uri: "https://example.org", user_code: secret("user"),
          device_code: secret("device"), expires_in: 300, interval: 1,
        })
      }
      return Response.json({ access_token: secret("access"), refresh_token: secret("refresh"), expires_in: 3600 })
    })
    await runOnboarding(storage, { showIntro: false, runtime })
    assert.equal(overlap, false)
    if (cancelled) {
      assert.equal(fetch.mock.callCount(), 0)
      assert.ok(!storage.has(provider))
      assert.ok(messages.length === 0)
    } else if (scenario === "malformed reply") {
      assert.ok(!storage.has(provider))
      assert.ok(messages.length === 1 && messages[0] === "Could not reach xai (HTTP 503).")
    } else {
      if (login) assert.equal(login.mock.callCount(), 1)
      assert.equal(open.mock.callCount(), 1)
      assert.ok(notes.some(note => note.includes(secret("user"))))
      assert.ok(notes.some(note => note.includes("example.org")))
      assert.equal(AuthStorage.create(path).get(provider)?.type, "oauth")
    }
  })
}
