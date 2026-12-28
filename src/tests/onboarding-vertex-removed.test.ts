// Project/App: gsd-pi
// File Purpose: Setup must not treat a stored Anthropic Vertex sign-in as a working provider.
import test, { after, beforeEach } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AuthStorage } from "@gsd/pi-coding-agent"
import { BUILT_IN_PROVIDER_DISPLAY_NAMES } from "@gsd/pi-coding-agent/core/provider-display-names.js"

const home = mkdtempSync(join(tmpdir(), "gsd-vertex-removed-"))
const authPath = join(home, "auth.json")
const saved = { GSD_HOME: process.env.GSD_HOME, PATH: process.env.PATH, isTTY: process.stdin.isTTY }
process.env.GSD_HOME = home
process.env.PATH = home // no AI CLI of this machine takes part
process.stdin.isTTY = true
const { runLlmStep, shouldRunOnboarding } = await import("../onboarding.ts")

after(() => {
  if (saved.GSD_HOME === undefined) delete process.env.GSD_HOME
  else process.env.GSD_HOME = saved.GSD_HOME
  process.env.PATH = saved.PATH
  process.stdin.isTTY = saved.isTTY
  rmSync(home, { recursive: true, force: true })
})

const VERTEX_SIGN_IN = JSON.stringify({ "anthropic-vertex": { type: "api_key", key: "test-value" } })
const runtimeWith = (...providers: string[]) =>
  ({ getModels: (id: string) => providers.filter((provider) => provider === id) }) as any

let authStorage: AuthStorage
beforeEach(() => {
  writeFileSync(authPath, VERTEX_SIGN_IN)
  authStorage = AuthStorage.create(authPath)
})

async function skipLlmStep(storage: AuthStorage, runtime = runtimeWith(), defaultProvider?: string) {
  const warnings: string[] = []
  const options: string[] = []
  const log = { success() {}, info() {}, step() {}, warn: (text: string) => warnings.push(text) }
  const p = {
    log,
    spinner: () => ({ start() {}, stop() {} }),
    isCancel: () => false,
    select: async (prompt: { options: Array<{ value: string }> }) => {
      options.push(...prompt.options.map((option) => option.value))
      return "skip"
    },
  }
  await runLlmStep(p as any, {} as any, storage, runtime, defaultProvider)
  return { warnings, options }
}

test("setup runs when the only sign-in is Anthropic Vertex", () => {
  assert.equal(shouldRunOnboarding(authStorage), true)
})

test("setup runs when the default provider is Anthropic Vertex without models", () => {
  assert.equal(shouldRunOnboarding(authStorage, "anthropic-vertex", runtimeWith("google-vertex")), true)
})

test("setup is skipped when models.json gives Anthropic Vertex models", () => {
  assert.equal(shouldRunOnboarding(authStorage, "anthropic-vertex", runtimeWith("anthropic-vertex")), false)
})

test("setup is skipped for Google Vertex and for a second working sign-in", () => {
  assert.equal(shouldRunOnboarding(authStorage, "google-vertex", runtimeWith()), false)
  authStorage.set("openai", { type: "api_key", key: "test-value" })
  assert.equal(shouldRunOnboarding(authStorage), false)
})

test("setup says once that Anthropic Vertex has no models and keeps the stored sign-in", async () => {
  const { warnings, options } = await skipLlmStep(authStorage)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /Anthropic Vertex\) has no models in this version/)
  assert.ok(!options.includes("keep"), "a Vertex sign-in is no current provider to keep")
  assert.equal(readFileSync(authPath, "utf-8"), VERTEX_SIGN_IN)
})

test("setup says it for a Vertex default without a stored sign-in, and to nobody else", async () => {
  const empty = AuthStorage.create(join(home, "none.json"))
  assert.equal((await skipLlmStep(empty, runtimeWith(), "anthropic-vertex")).warnings.length, 1)
  assert.deepEqual((await skipLlmStep(empty, runtimeWith(), "google-vertex")).warnings, [])
  assert.deepEqual((await skipLlmStep(authStorage, runtimeWith("anthropic-vertex"))).warnings, [])
})

test("the sign-in screen has a name for Google Vertex only", () => {
  assert.equal(BUILT_IN_PROVIDER_DISPLAY_NAMES["anthropic-vertex"], undefined)
  assert.equal(BUILT_IN_PROVIDER_DISPLAY_NAMES["google-vertex"], "Google Vertex AI")
})
