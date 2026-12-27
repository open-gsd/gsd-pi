import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { pathToFileURL } from "node:url";

import { needsSourceLoader } from "../worktree-cli.js";

test("worktree list imports the manager through the CLI's native module loader", async (t) => {
  const repo = mkdtempSync(join(tmpdir(), "gsd-worktree-loader-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repo });

  // Use a fresh instance even when another test has already called handleList.
  const cli = new URL(import.meta.url.endsWith(".ts") ? "../worktree-cli.ts" : "../worktree-cli.js", import.meta.url);
  cli.search = "?loader-test";
  let loaded = false;
  const hooks = registerHooks({
    resolve(specifier, context, next) {
      if (context.parentURL === cli.href && specifier.endsWith("/worktree-manager.js")) loaded = true;
      return next(specifier, context);
    },
  });
  t.after(() => hooks.deregister());

  const { handleList } = await import(cli.href);
  await handleList(repo);
  assert.ok(loaded, "expected a native import of worktree-manager.js");
});

function checkout(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "gsd-worktree-build-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cli = pathToFileURL(join(root, "dist", "worktree-cli.js")).href;
  const check = join(root, "scripts", "ensure-workspace-builds.cjs");
  mkdirSync(join(root, "scripts"));
  mkdirSync(join(root, ".git"));
  mkdirSync(join(root, "dist", "resources", "extensions", "gsd"), { recursive: true });
  const manager = join(root, "dist", "resources", "extensions", "gsd", "worktree-manager.js");
  writeFileSync(manager, "");
  return { root, cli, check, manager };
}

test("worktree loader compares checkout sources with the restored build", (t) => {
  const { root, cli, check, manager } = checkout(t);
  copyFileSync(new URL("../../scripts/ensure-workspace-builds.cjs", import.meta.url), check);
  for (const pkg of ["pi-ai", "pi-agent-core", "pi-tui", "pi-coding-agent", "native"]) {
    const dist = join(root, "packages", pkg, "dist");
    mkdirSync(dist, { recursive: true });
    writeFileSync(join(dist, "index.js"), "");
  }
  mkdirSync(join(root, "src", "resources"), { recursive: true });
  const source = join(root, "src", "resources", "worktree-manager.ts");
  const marker = join(root, "dist", "resources", ".managed-resources-content-hash");
  writeFileSync(source, "");
  writeFileSync(marker, "");
  utimesSync(source, 200, 200);
  utimesSync(marker, 100, 100);
  assert.equal(needsSourceLoader(cli), true, "checkout is newer than the archived build");
  utimesSync(marker, 300, 300);
  assert.equal(needsSourceLoader(cli), false, "restored build is current");
  rmSync(manager);
  assert.equal(needsSourceLoader(cli), true, "compiled manager is missing");
});

for (const [reason, script] of [
  ["throws", 'throw new Error("check failed")'],
  ["lacks a function", "module.exports = {}"],
]) {
  test("worktree loader falls back when the checkout check " + reason, (t) => {
    const { cli, check } = checkout(t);
    writeFileSync(check, script);
    assert.equal(needsSourceLoader(cli), true);
  });
}
