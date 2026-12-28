import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  t.after(() => {
    chmodSync(agent, 0o755);
    rmSync(home, { recursive: true, force: true });
  });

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
      stdio: ["ignore", "ignore", "pipe", "ipc"], timeout: 75000, killSignal: "SIGKILL",
    });
    let stderr = "";
    child.stderr!.on("data", data => { stderr += data; });
    const closed = once(child, "close");
    t.after(() => { if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL"); });
    return {
      child, closed,
      diagnostics: () => stderr.trim(),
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

test("a warm read-only home starts without opening the resource lock", async t => {
  const { agent, home, start } = fixture(t);
  await start().finish();
  const lock = join(agent, ".managed-resources.lock");
  rmSync(lock, { force: true });
  // A directory also prevents opening the lock on Windows and as root.
  mkdirSync(lock);
  chmodSync(agent, 0o555);
  const warm = start();
  await warm.finish();
  assert.equal(warm.diagnostics(), "");
  assert.equal(readFileSync(join(home, "copies"), "utf8"), "x");
});

test("a refresh still runs if the lock cannot be opened", async t => {
  const { agent, skill, start } = fixture(t);
  mkdirSync(join(agent, ".managed-resources.lock"));
  const refresh = start();
  await refresh.finish();
  assert.ok(refresh.diagnostics().split("\n").length <= 1);
  assert.equal(readFileSync(skill, "utf8"), "complete");
});

test("a slow lock holder can publish a newer version while a session waits", async t => {
  const { DatabaseSync } = await import("node:sqlite");
  const { agent, home, start } = fixture(t);
  await start().finish();
  const path = join(agent, "managed-resources.json");
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  rmSync(path);
  const lock = new DatabaseSync(join(agent, ".managed-resources.lock"));
  t.after(() => { if (lock.isOpen) lock.close(); });
  lock.exec("BEGIN IMMEDIATE");
  const waiter = start();
  assert.equal(await waiter.message(), "starting");
  await new Promise(resolve => setTimeout(resolve, 11000));
  writeFileSync(path, JSON.stringify({ ...manifest, gsdVersion: "9999.0.0" }));
  lock.close();
  await waiter.finish();
  assert.match(waiter.diagnostics(), /^[^\n]*waiting[^\n]*$/i);
  assert.equal(readFileSync(join(home, "copies"), "utf8"), "x");
  assert.equal(JSON.parse(readFileSync(path, "utf8")).gsdVersion, "9999.0.0");
});

test("the managed version stays readable during a same-version repair", async t => {
  const { agent, home, start } = fixture(t);
  await start().finish();
  const path = join(agent, "managed-resources.json");
  const { gsdVersion } = JSON.parse(readFileSync(path, "utf8"));
  rmSync(join(agent, "extensions/demo/index.ts"));
  const repair = start(true);
  assert.equal(await repair.message(), "starting");
  assert.equal(await repair.message(), "paused");
  const { readManagedResourceVersion } = await import("../resource-loader.ts");
  const during = readManagedResourceVersion(agent);
  writeFileSync(join(home, "resume"), "");
  await repair.finish();
  assert.equal(during, gsdVersion);
  assert.ok(!JSON.parse(readFileSync(path, "utf8")).incomplete);
});
