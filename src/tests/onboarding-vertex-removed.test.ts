// Project/App: gsd-pi
// File Purpose: Setup must not treat a stored Anthropic Vertex sign-in as a working provider.
import test, { after, beforeEach, type TestContext } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { AuthStorage } from "@gsd/pi-coding-agent"
import { ModelRuntime } from "@gsd/pi-coding-agent/core/model-runtime.js"
import { BUILT_IN_PROVIDER_DISPLAY_NAMES } from "@gsd/pi-coding-agent/core/provider-display-names.js"

const home = mkdtempSync(join(tmpdir(), "gsd-vertex-removed-"))
const authPath = join(home, "auth.json")
const saved = { GSD_HOME: process.env.GSD_HOME, PATH: process.env.PATH, isTTY: process.stdin.isTTY }
process.env.GSD_HOME = home
process.env.PATH = home // no AI CLI of this machine takes part
process.stdin.isTTY = true
const { runLlmStep, shouldRunOnboarding } = await import("../onboarding.ts")
const { markOnboardingComplete } = await import("../resources/extensions/gsd/onboarding-state.ts")

after(() => {
  if (saved.GSD_HOME === undefined) delete process.env.GSD_HOME
  else process.env.GSD_HOME = saved.GSD_HOME
  process.env.PATH = saved.PATH
  process.stdin.isTTY = saved.isTTY
  rmSync(home, { recursive: true, force: true })
})

const VERTEX_SIGN_IN = JSON.stringify({ "anthropic-vertex": { type: "api_key", key: "test-value" } })
const NOTICE =
  "GSD has no built-in Claude models for Google Cloud (Anthropic Vertex), so choose another provider or add a proxy in models.json."
const PROXY = { api: "anthropic-messages", baseUrl: "http://127.0.0.1:1", models: [{ id: "claude-sonnet-4-6" }] }
const PROXY_WITH_KEY = { ...PROXY, apiKey: "test-value" }
const ONLY_A_KEY = { apiKey: "test-value" }

let authStorage: AuthStorage // has a stored Vertex sign-in
let noSignIn: AuthStorage
beforeEach(() => {
  writeFileSync(authPath, VERTEX_SIGN_IN)
  authStorage = AuthStorage.create(authPath)
  noSignIn = AuthStorage.create(join(home, "none.json"))
})

/** The real model list of a running GSD whose models.json has this entry for anthropic-vertex. */
async function runtimeWith(vertexEntry?: object): Promise<ModelRuntime> {
  const modelsPath = join(home, "runtime-models.json")
  writeFileSync(modelsPath, JSON.stringify({ providers: vertexEntry ? { "anthropic-vertex": vertexEntry } : {} }))
  return ModelRuntime.create({ credentials: authStorage, modelsPath, allowModelNetwork: false })
}

async function skipLlmStep(storage: AuthStorage, runtime: ModelRuntime, defaultProvider?: string) {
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

test("setup runs when Anthropic Vertex has no models, whatever else is stored for it", async () => {
  for (const entry of [undefined, ONLY_A_KEY]) {
    const runtime = await runtimeWith(entry)
    assert.equal(shouldRunOnboarding(authStorage, undefined, runtime), true, "only a stored sign-in")
    assert.equal(shouldRunOnboarding(noSignIn, "anthropic-vertex", runtime), true, "only a default")
    assert.equal(shouldRunOnboarding(authStorage, "anthropic-vertex", runtime), true, "both")
  }
})

test("setup is skipped for a proxy with a stored sign-in and no default", async () => {
  assert.equal(shouldRunOnboarding(authStorage, undefined, await runtimeWith(PROXY)), false)
  assert.equal(shouldRunOnboarding(authStorage, undefined, await runtimeWith(PROXY_WITH_KEY)), false)
})

test("setup is skipped for a proxy that is the default", async () => {
  assert.equal(shouldRunOnboarding(noSignIn, "anthropic-vertex", await runtimeWith(PROXY_WITH_KEY)), false)
})

test("setup is skipped for Google Vertex, for a second working sign-in and when it was finished before", async (t) => {
  const runtime = await runtimeWith()
  assert.equal(shouldRunOnboarding(noSignIn, "google-vertex", runtime), false)
  const record = join(home, "agent", "onboarding.json")
  t.after(() => rmSync(record, { force: true }))
  markOnboardingComplete(["llm"])
  assert.equal(shouldRunOnboarding(authStorage, "anthropic-vertex", runtime), false)
  rmSync(record)
  authStorage.set("openai", { type: "api_key", key: "test-value" })
  assert.equal(shouldRunOnboarding(authStorage, undefined, runtime), false)
})

test("setup says once that Anthropic Vertex has no models and keeps the stored sign-in", async () => {
  for (const entry of [undefined, ONLY_A_KEY]) {
    const { warnings, options } = await skipLlmStep(authStorage, await runtimeWith(entry))
    assert.deepEqual(warnings, [NOTICE])
    assert.ok(!options.includes("keep"), "a Vertex sign-in without models is no current provider to keep")
  }
  assert.equal(readFileSync(authPath, "utf-8"), VERTEX_SIGN_IN)
})

test("setup says it for a Vertex default without a stored sign-in, not for Google Vertex", async () => {
  assert.deepEqual((await skipLlmStep(noSignIn, await runtimeWith(), "anthropic-vertex")).warnings, [NOTICE])
  assert.deepEqual((await skipLlmStep(noSignIn, await runtimeWith(), "google-vertex")).warnings, [])
})

test("setup offers to keep a signed-in proxy and says nothing about it", async () => {
  const { warnings, options } = await skipLlmStep(authStorage, await runtimeWith(PROXY))
  assert.deepEqual(warnings, [])
  assert.ok(options.includes("keep"))
})

/** Run the real `gsd config` with these files in the agent folder. Its input is empty, so it ends at the first question. */
function runGsdConfig(t: TestContext, files: Record<string, string>): string {
  const gsdHome = mkdtempSync(join(tmpdir(), "gsd-vertex-config-"))
  t.after(() => rmSync(gsdHome, { recursive: true, force: true }))
  mkdirSync(join(gsdHome, "agent"))
  for (const [name, content] of Object.entries(files)) writeFileSync(join(gsdHome, "agent", name), content)
  const { stdout, stderr } = spawnSync(process.execPath, [
    "--import",
    pathToFileURL(join(process.cwd(), "src/resources/extensions/gsd/tests/resolve-ts.mjs")).href,
    "--experimental-strip-types",
    join(process.cwd(), "src/cli.ts"),
    "config",
  ], {
    encoding: "utf-8",
    input: "",
    timeout: 60_000,
    env: { ...process.env, HOME: gsdHome, USERPROFILE: gsdHome, GSD_HOME: gsdHome, GSD_CODING_AGENT_DIR: undefined, COLUMNS: "400" },
  })
  assert.match(stdout, /How do you want to sign in|change it/, stderr)
  return stdout.replace(/\s+/g, " ")
}

test("gsd config knows the default provider and the user's models.json", (t) => {
  const staleDefault = JSON.stringify({ defaultProvider: "anthropic-vertex" })
  const modelsJson = (entry: object) => `\uFEFF{ // a comment is allowed\n "providers": { "anthropic-vertex": ${JSON.stringify(entry)} } }`
  const proxy = modelsJson(PROXY)
  assert.ok(runGsdConfig(t, { "auth.json": VERTEX_SIGN_IN, "models.json": modelsJson({ ...PROXY, models: [{}] }) }).includes("no built-in Claude models"))
  assert.ok(runGsdConfig(t, { "settings.json": staleDefault }).includes("no built-in Claude models"))
  const withProxy = runGsdConfig(t, { "auth.json": VERTEX_SIGN_IN, "models.json": proxy })
  assert.ok(!withProxy.includes("no built-in Claude models"))
  assert.ok(withProxy.includes("Keep current (anthropic-vertex)"))
})

test("the sign-in screen has a name for Google Vertex only", () => {
  assert.equal(BUILT_IN_PROVIDER_DISPLAY_NAMES["anthropic-vertex"], undefined)
  assert.equal(BUILT_IN_PROVIDER_DISPLAY_NAMES["google-vertex"], "Google Vertex AI")
})
