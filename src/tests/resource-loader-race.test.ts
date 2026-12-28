import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, closeSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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

  function start(pause = false, renameFailures = 0, cleanup?: "observe" | "drift") {
    const loader = new URL("../resource-loader" + (import.meta.url.endsWith(".ts") ? ".ts" : ".js"), import.meta.url);
    const child = spawn(process.execPath, [...process.execArgv, "--input-type=module", "-e", `
      import { initResources, setBundledResourcesDirForTests, setAfterResourceSyncForTests,
        setGsdBrowserPackageSkillPathForTests } from "${loader.href}";
      import { appendFileSync, existsSync } from "node:fs";
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      process.chdir(process.env.HOME);
      if (${renameFailures}) {
        const rename = fs.renameSync;
        let attempts = 0;
        fs.renameSync = (from, to) => {
          if (to.endsWith("managed-resources.json")) {
            appendFileSync("renames", "x");
            if (attempts++ < ${renameFailures}) {
              const code = ["EPERM", "EACCES", "EBUSY"][(attempts - 1) % 3];
              throw Object.assign(new Error(code), { code });
            }
          }
          return rename(from, to);
        };
        syncBuiltinESMExports();
      }
      if (${!!cleanup}) {
        const remove = fs.rmSync;
        fs.rmSync = (path, options) => {
          if (${cleanup === "observe"}) {
            appendFileSync("removed", JSON.stringify(path) + "\\n");
            return;
          }
          remove(path, options);
          if (path.endsWith("retired")) remove("agent/extensions/demo/index.ts", { force: true });
        };
        syncBuiltinESMExports();
      }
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

for (const failures of [2, Infinity]) {
  test(`manifest replacement ${failures === 2 ? "retries transient sharing errors" : "falls back to writing in place"}`, async t => {
    const { agent, home, start } = fixture(t);
    await start().finish();
    rmSync(join(agent, "extensions/demo/index.ts"));
    await start(false, failures).finish();
    const attempts = readFileSync(join(home, "renames"), "utf8").length;
    if (failures === 2) assert.equal(attempts, 4, "three attempts for the marker and one for completion");
    else assert.ok(attempts >= 6 && attempts <= 20, "both writes have bounded retries");
    assert.ok(!readdirSync(agent).some(name => name.endsWith(".tmp")));
    await start().finish();
    assert.equal(readFileSync(join(home, "copies"), "utf8"), "xx");
  });
}

test("a reader holding the manifest open does not block a repair", async t => {
  const { agent, home, start } = fixture(t);
  await start().finish();
  rmSync(join(agent, "extensions/demo/index.ts"));
  const reader = openSync(join(agent, "managed-resources.json"), "r");
  const repair = start();
  await repair.closed;
  closeSync(reader);
  await repair.finish();
  await start().finish();
  assert.equal(readFileSync(join(home, "copies"), "utf8"), "xx");
});

test("warm startup prunes removed extensions, stale siblings and exact shared skill copies", async t => {
  const { agent, home, custom, start } = fixture(t);
  writeFileSync(join(home, "bundle/extensions/top.js"), "complete");
  await start().finish();
  const path = join(agent, "managed-resources.json");
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  manifest.installedExtensionDirs.push("removed");
  writeFileSync(path, JSON.stringify(manifest));
  mkdirSync(join(agent, "extensions/removed"));
  writeFileSync(join(agent, "extensions/top.ts"), "stale");
  const shared = join(home, ".agents/skills/demo");
  mkdirSync(shared, { recursive: true });
  writeFileSync(join(shared, "SKILL.md"), "complete");
  await start().finish();
  const entries = readdirSync(join(agent, "extensions"));
  assert.ok(!entries.includes("removed"));
  assert.ok(!entries.includes("top.ts"));
  assert.ok(!readdirSync(join(home, ".agents/skills")).includes("demo"));
  assert.equal(readFileSync(custom, "utf8"), "user");
  assert.equal(readFileSync(join(home, "copies"), "utf8"), "x");
});

test("manifest replacement and direct write failures do not stop startup", async t => {
  const { agent, skill, start } = fixture(t);
  // A directory prevents both rename-over and write-in-place on every OS.
  mkdirSync(join(agent, "managed-resources.json"));
  await start().finish();
  assert.equal(readFileSync(skill, "utf8"), "complete");
  assert.ok(!readdirSync(agent).some(name => name.endsWith(".tmp")));
});

function editManifest(agent: string, changes: object) {
  const path = join(agent, "managed-resources.json");
  const manifest = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...manifest, ...changes }));
}

test("a completed newer version at startup does not prevent a repair", async t => {
  const { agent, skill, start } = fixture(t);
  await start().finish();
  editManifest(agent, { gsdVersion: "9999.0.0" });
  writeFileSync(skill, "changed");
  await start().finish();
  assert.equal(readFileSync(skill, "utf8"), "complete");
});

for (const args of [["headless", "query"], ["quick"]]) {
  for (const incomplete of [false, true]) {
    test(`${args.join(" ")} refuses a newer ${incomplete ? "incomplete" : "complete"} installation without changing files`, t => {
      const { home, agent, custom } = fixture(t);
      mkdirSync(join(home, ".gsd"));
      const workflow = join(agent, "GSD-WORKFLOW.md");
      const manifest = join(agent, "managed-resources.json");
      writeFileSync(workflow, "newer workflow");
      writeFileSync(manifest, JSON.stringify({
        packageName: "@opengsd/gsd-pi", gsdVersion: "9999.0.0", ...(incomplete && { incomplete }),
      }));
      const snapshot = () => ({
        entries: readdirSync(agent, { recursive: true }).sort(),
        files: [manifest, workflow, custom].map(path => readFileSync(path, "utf8")),
      });
      const before = snapshot();
      const result = spawnSync(process.execPath, [join(process.cwd(), "dist/bootstrap.js"), ...args], {
        cwd: home, encoding: "utf8", timeout: 60000,
        env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, HOME: home, USERPROFILE: home,
          GSD_HOME: home, TMPDIR: home, TEMP: home, TMP: home, GSD_SKIP_RTK_INSTALL: "1" },
      });
      assert.equal(result.status, 1, result.stderr);
      assert.match(result.stderr, /Version mismatch detected/);
      assert.match(result.stderr, /v9999\.0\.0/);
      assert.match(result.stderr, /gsd upgrade/);
      assert.deepEqual(snapshot(), before);
    });
  }
}

test("a newer incomplete refresh is left alone", async t => {
  const { agent, skill, start } = fixture(t);
  await start().finish();
  editManifest(agent, { gsdVersion: "9999.0.0", incomplete: true });
  writeFileSync(skill, "in progress");
  await start().finish();
  assert.equal(readFileSync(skill, "utf8"), "in progress");
});

test("cleanup considers only plain names from both manifest lists", async t => {
  const { agent, home, start } = fixture(t);
  await start().finish();
  const invalid = ["", ".", "..", "../x", "..\\x", "C:x", "/x", "custom/index.ts"];
  writeFileSync(join(agent, "x"), "user");
  writeFileSync(join(agent, "extensions/x"), "user");
  if (process.platform !== "win32") {
    for (const name of ["..\\x", "C:x"]) writeFileSync(join(agent, "extensions", name), "user");
  }
  mkdirSync(join(agent, "extensions/retired"));
  writeFileSync(join(agent, "extensions/old.js"), "old");
  editManifest(agent, {
    installedExtensionDirs: [...invalid, "retired"],
    installedExtensionRootFiles: [...invalid, "old.js"],
  });
  // Record removal requests without performing any unexpected deletion.
  await start(false, 0, "observe").finish();
  const removed = readFileSync(join(home, "removed"), "utf8").trim().split("\n").map(line => resolve(home, JSON.parse(line)));
  assert.deepEqual(removed, [join(agent, "extensions", "old.js"), join(agent, "extensions", "retired")]);
});

test("a missing bundled file after cleanup triggers a copy", async t => {
  const { agent, start } = fixture(t);
  await start().finish();
  mkdirSync(join(agent, "extensions/retired"));
  editManifest(agent, { installedExtensionDirs: ["retired"] });
  await start(false, 0, "drift").finish();
  assert.ok(!readdirSync(join(agent, "extensions")).includes("retired"));
  assert.equal(readFileSync(join(agent, "extensions/demo/index.ts"), "utf8"), "complete");
});
