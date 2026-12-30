// Project/App: gsd-pi
// File Purpose: Verify @gsd/* jiti aliases fall back to dist when src is not shipped.

import test from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, normalize, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { createJiti } from "@mariozechner/jiti"

import { getJitiWorkspaceAliases } from "../jiti-workspace-aliases.js"

for (const [layout, ext] of [["src", "ts"], ["dist", "js"]]) {
  test(`worktree aliases resolve pi-ai and provider imports in ${layout}`, (t) => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "gsd-jiti-")))
    t.after(() => rmSync(root, { recursive: true, force: true }))
    const cli = join(root, "dist", "worktree-cli.js")
    const entry = (pkg: string, name: string) => join(root, "packages", pkg, layout, `${name}.${ext}`)
    const index = entry("pi-ai", "index")
    const provider = entry("pi-ai", "providers/gsd-fake")
    mkdirSync(join(root, "packages", "pi-ai", layout, "providers"), { recursive: true })
    writeFileSync(index, "")
    writeFileSync(provider, "")

    const aliases = getJitiWorkspaceAliases(pathToFileURL(cli).href, () => layout === "src")
    const jiti = createJiti(cli, { alias: aliases })
    assert.equal(normalize(jiti.resolve("@gsd/pi-ai")), index)
    assert.equal(normalize(jiti.resolve("@gsd/pi-ai/providers/gsd-fake")), provider)
    assert.equal(normalize(jiti.resolve("@earendil-works/pi-ai")), index)
    assert.equal(aliases["@gsd/pi-ai/oauth"], entry("pi-ai", "oauth"))
    assert.equal(aliases["@gsd/pi-ai/compat"], entry("pi-ai", "compat"))
    assert.equal(aliases["@gsd/pi-coding-agent"], entry("pi-coding-agent", "index"))
    assert.equal(aliases["@gsd/native/directory-sync"], entry("native", "directory-sync/index"))
    assert.equal(aliases["@gsd/native/file-identity"], entry("native", "file-identity/index"))
  })
}

test("the worktree hook loads from source with the aliases", async () => {
  const cli = resolve("dist", "worktree-cli.js")
  const jiti = createJiti(cli, { interopDefault: true, alias: getJitiWorkspaceAliases(pathToFileURL(cli).href) })
  const hook = await jiti.import(resolve("src", "resources", "extensions", "gsd", "worktree-post-create-hook.ts")) as Record<string, unknown>
  assert.equal(typeof hook.runWorktreePostCreateHook, "function")
})
