import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { DefaultPackageManager, SettingsManager } from "@gsd/pi-coding-agent";

const repo = "git:github.com/example/tools";

function fixture(t: TestContext, source: string) {
  const dir = mkdtempSync(join(tmpdir(), "package-ref-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const settingsManager = SettingsManager.inMemory({ packages: [source] });
  const manager = new DefaultPackageManager({ cwd: dir, agentDir: dir, settingsManager });
  const commands: string[][] = [];
  Object.assign(manager, {
    async runCommand(command: string, args: string[]) { commands.push([command, ...args]); },
    async runCommandCapture() { return "abc123"; },
  });
  return { manager, commands, root: join(dir, "git") };
}

for (const [index, suffix] of ["@--x", "@-x", "@-", "@a b", "@v1;x", "@a:b", "@x~1", "@é", "#-x"].entries()) {
  test(`checks the package ref before installation (case ${index + 1})`, async (t) => {
    const source = repo + suffix;
    const { manager, commands, root } = fixture(t, source);
    const ref = suffix.slice(1);
    const message = `${ref.startsWith("-") ? "Unsafe" : "Invalid"} git ref: ${ref} (github.com/example/tools)`;
    await assert.rejects(manager.install(source), { message });
    assert.deepEqual(commands, []);
    assert.equal(existsSync(root), false);
  });
}

test("checks saved refs for existing installs and updates", async (t) => {
  const source = repo + "@-x";
  const { manager, commands, root } = fixture(t, source);
  mkdirSync(join(root, "github.com", "example", "tools"), { recursive: true });
  await assert.rejects(manager.update(), { message: "Unsafe git ref: -x (github.com/example/tools)" });
  await assert.rejects(manager.install(source), { message: "Unsafe git ref: -x (github.com/example/tools)" });
  assert.deepEqual(commands, []);
});

test("updates an installed package at its saved ref", async (t) => {
  const { manager, commands, root } = fixture(t, repo + "@feature/new-ui");
  mkdirSync(join(root, "github.com", "example", "tools"), { recursive: true });
  await manager.update();
  assert.deepEqual(commands, [["git", "fetch", "origin", "feature/new-ui"]]);
});

test("accepts branch, tag and commit refs and the default branch", async (t) => {
  const { manager, commands } = fixture(t, repo);
  for (const ref of ["main", "v1.2.3", "feature/new-ui", "release_2+build.5", "a".repeat(40), "@scope/pkg@1.0.0", ""]) {
    commands.length = 0;
    await manager.install(ref ? `${repo}@${ref}` : repo);
    assert.equal(commands[0][1], "clone");
    assert.deepEqual(commands.slice(1), ref ? [["git", "checkout", ref]] : []);
  }
});
