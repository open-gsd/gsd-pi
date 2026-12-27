import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "resource-race-"));
  const agent = join(home, "agent");
  const bundle = join(home, "bundle");
  const skill = join(agent, "skills/demo/SKILL.md");
  const custom = join(agent, "extensions/custom/index.ts");
  for (const file of ["extensions/demo/index.ts", "skills/demo/SKILL.md"]) {
    mkdirSync(join(bundle, file, ".."), { recursive: true });
    writeFileSync(join(bundle, file), "complete");
  }
  mkdirSync(join(agent, "extensions/custom"), { recursive: true });
  writeFileSync(custom, "user");
  t.after(() => rmSync(home, { recursive: true, force: true }));

  function start(pause = false) {
    const loader = new URL("../resource-loader" + (import.meta.url.endsWith(".ts") ? ".ts" : ".js"), import.meta.url);
    const child = spawn(process.execPath, [...process.execArgv, "--input-type=module", "-e", `
      import { initResources, setBundledResourcesDirForTests, setAfterResourceSyncForTests,
        setGsdBrowserPackageSkillPathForTests } from "${loader.href}";
      import { appendFileSync, existsSync } from "node:fs";
      process.chdir(process.env.HOME);
      setBundledResourcesDirForTests("bundle");
      setGsdBrowserPackageSkillPathForTests(null);
      setAfterResourceSyncForTests(() => {
        appendFileSync("copies", "x");
        if (${pause}) {
          process.send("paused");
          while (!existsSync("resume")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        }
      });
      process.send("starting");
      initResources("agent");
    `], {
      env: { ...process.env, HOME: home, USERPROFILE: home, GSD_HOME: home },
      stdio: ["ignore", "ignore", "pipe", "ipc"], timeout: 10000,
    });
    let stderr = "";
    child.stderr!.on("data", data => { stderr += data; });
    const closed = once(child, "close");
    t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill(); });
    return {
      child, closed,
      async message() {
        return Promise.race([once(child, "message").then(([value]) => value), closed.then(() => stderr)]);
      },
      async finish() { assert.equal((await closed)[0], 0, stderr); },
    };
  }
  return { home, agent, skill, custom, start };
}

test("two starts sharing a home perform one resource copy", async t => {
  const { home, start, custom } = fixture(t);
  const first = start(true);
  assert.equal(await first.message(), "starting");
  assert.equal(await first.message(), "paused");
  const second = start();
  assert.equal(await second.message(), "starting");
  await new Promise(resolve => setTimeout(resolve, 200));
  writeFileSync(join(home, "resume"), "");
  await Promise.all([first.finish(), second.finish()]);
  assert.equal(readFileSync(join(home, "copies"), "utf8"), "x");
  assert.equal(readFileSync(custom, "utf8"), "user");
});

test("a killed same-version repair cannot leave a current manifest over partial files", async t => {
  const { agent, skill, custom, start } = fixture(t);
  await start().finish();
  rmSync(join(agent, "extensions/demo/index.ts"));
  const repair = start(true);
  assert.equal(await repair.message(), "starting");
  assert.equal(await repair.message(), "paused");
  // Extension names are complete again, but a later resource was interrupted.
  writeFileSync(skill, "partial");
  repair.child.kill("SIGKILL");
  await repair.closed;
  await start().finish();
  assert.equal(readFileSync(skill, "utf8"), "complete");
  assert.equal(readFileSync(custom, "utf8"), "user");
});
