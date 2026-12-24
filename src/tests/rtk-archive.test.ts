import assert from "node:assert/strict";
import childProcess from "node:child_process";
import crypto, { createHash } from "node:crypto";
import { arch, tmpdir } from "node:os";
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { ensureRtkAvailable } from "../rtk.ts";
import { resolveRtkReleaseAsset } from "../../scripts/install/rtk-release.js";

// Single-entry ZIP fixtures with Unix file modes. Contents are inert test data.
const ZIP = {
  regular: "UEsDBBQAAAAAAAAAIQD/wd6uDgAAAA4AAAAHAAAAcnRrLmV4ZWZpeHR1cmUgYmluYXJ5UEsBAhQDFAAAAAAAAAAhAP/B3q4OAAAADgAAAAcAAAAAAAAAAAAAAKSBAAAAAHJ0ay5leGVQSwUGAAAAAAEAAQA1AAAAMwAAAAAA",
  symlink: "UEsDBBQAAAAAAAAAIQAnj++DDwAAAA8AAAAHAAAAcnRrLmV4ZS4uL3NlbnRpbmVsLnR4dFBLAQIUAxQAAAAAAAAAIQAnj++DDwAAAA8AAAAHAAAAAAAAAAAAAAD/oQAAAABydGsuZXhlUEsFBgAAAAABAAEANQAAADQAAAAAAA==",
  traversal: "UEsDBBQAAAAAAAAAIQBPZ4LDDAAAAAwAAAARAAAALi4vdW5leHBlY3RlZC50eHRmaXh0dXJlIHRleHRQSwECFAMUAAAAAAAAACEAT2eCwwwAAAAMAAAAEQAAAAAAAAAAAAAApIEAAAAALi4vdW5leHBlY3RlZC50eHRQSwUGAAAAAAEAAQA/AAAAOwAAAAAA",
};
const zipSupported = process.platform === "win32" || process.platform === "darwin";

function fixture(t: TestContext, content: Buffer | string) {
  const root = mkdtempSync(join(tmpdir(), "gsd rtk archive-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const archivePath = join(root, "fixture.zip");
  writeFileSync(archivePath, content);
  return { root, archivePath, extractDir: join(root, "extract") };
}

test("RTK archive extracts the expected executable bytes", { skip: !zipSupported }, async (t) => {
  const { extractRtkBinary } = await import("../../scripts/install/rtk-archive.js");
  const { archivePath, extractDir } = fixture(t, Buffer.from(ZIP.regular, "base64"));
  const spawn = t.mock.method(childProcess, "spawnSync");
  syncBuiltinESMExports();
  t.after(() => {
    spawn.mock.restore();
    syncBuiltinESMExports();
  });
  const binary = extractRtkBinary(archivePath, extractDir, "rtk.exe");

  assert.equal(binary, join(extractDir, "rtk.exe"));
  assert.equal(readFileSync(binary, "utf8"), "fixture binary");
  assert.deepEqual(readdirSync(extractDir), ["rtk.exe"]);
  assert.match(String(spawn.mock.calls[1].arguments[1]?.[0]), /^-x[ko]*o[ko]*f$/);
});

test("RTK archive refuses a linked executable", { skip: !zipSupported }, async (t) => {
  const { extractRtkBinary } = await import("../../scripts/install/rtk-archive.js");
  const { root, archivePath, extractDir } = fixture(t, Buffer.from(ZIP.symlink, "base64"));
  const sentinel = join(root, "sentinel.txt");
  writeFileSync(sentinel, "original");

  assert.throws(() => extractRtkBinary(archivePath, extractDir, "rtk.exe"), /RTK archive/);
  assert.equal(readFileSync(sentinel, "utf8"), "original");
});

test("RTK archive refuses a parent-directory entry before extracting", { skip: !zipSupported }, async (t) => {
  const { extractRtkBinary } = await import("../../scripts/install/rtk-archive.js");
  const { root, archivePath, extractDir } = fixture(t, Buffer.from(ZIP.traversal, "base64"));

  assert.throws(() => extractRtkBinary(archivePath, extractDir, "rtk.exe"), /must contain exactly rtk\.exe/);
  assert.equal(existsSync(join(root, "unexpected.txt")), false);
});

test("RTK archive refuses a damaged ZIP", { skip: !zipSupported }, async (t) => {
  const { extractRtkBinary } = await import("../../scripts/install/rtk-archive.js");
  const { archivePath, extractDir } = fixture(t, Buffer.from(ZIP.regular, "base64").subarray(0, 20));

  assert.throws(() => extractRtkBinary(archivePath, extractDir, "rtk.exe"), /could not read RTK archive/i);
});

test("RTK archive reports a missing unpacking tool", async (t) => {
  const { extractRtkBinary } = await import("../../scripts/install/rtk-archive.js");
  const { archivePath, extractDir } = fixture(t, Buffer.from(ZIP.regular, "base64"));
  const spawn = t.mock.method(childProcess, "spawnSync", () => ({
    status: null,
    error: Object.assign(new Error("spawn failed"), { code: "ENOENT" }),
  }));
  syncBuiltinESMExports();
  t.after(() => {
    spawn.mock.restore();
    syncBuiltinESMExports();
  });

  assert.throws(() => extractRtkBinary(archivePath, extractDir, "rtk.exe"), /system tar.*unavailable/i);
  if (process.platform === "win32") {
    assert.equal(spawn.mock.calls[0].arguments[0], join(process.env.SystemRoot!, "System32", "tar.exe"));
  }
});

test("RTK retries a Windows move after a transient lock", { skip: process.platform !== "win32" }, async (t) => {
  const { moveRtkBinary } = await import("../../scripts/install/rtk-archive.js");
  const { root, archivePath: source } = fixture(t, "new RTK");
  const destination = join(root, "rtk.exe");
  writeFileSync(destination, "old RTK");
  const originalRename = fs.renameSync;
  const errors = ["EPERM", "EACCES", "EBUSY"];
  const rename = t.mock.method(fs, "renameSync", (from: string, to: string) => {
    const code = errors.shift();
    if (code) throw Object.assign(new Error("fixture lock"), { code });
    originalRename(from, to);
  });
  syncBuiltinESMExports();
  t.after(() => {
    rename.mock.restore();
    syncBuiltinESMExports();
  });

  await moveRtkBinary(source, destination);
  assert.equal(rename.mock.callCount(), 4);
  assert.equal(readFileSync(destination, "utf8"), "new RTK");
});

function installFixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "gsd rtk install-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const gsdHome = join(home, ".gsd");
  const runtimeDir = join(home, "runtime-bin");
  const previousGsdHome = process.env.GSD_HOME;
  process.env.GSD_HOME = gsdHome;
  t.after(() => {
    if (previousGsdHome === undefined) delete process.env.GSD_HOME;
    else process.env.GSD_HOME = previousGsdHome;
  });
  return { home, runtimeDir, cliDir: join(gsdHome, "agent", "bin") };
}

function mockReleaseDownload(t: TestContext, home: string) {
  const asset = resolveRtkReleaseAsset(process.platform, arch());
  assert.ok(asset);
  const binaryName = process.platform === "win32" ? "rtk.exe" : "rtk";
  const contents = "fixture binary";
  let archive = Buffer.from(ZIP.regular, "base64");
  if (process.platform !== "win32") {
    const archivePath = join(home, asset.name);
    writeFileSync(join(home, binaryName), contents);
    childProcess.execFileSync("tar", ["-czf", archivePath, "-C", home, binaryName]);
    archive = readFileSync(archivePath);
  }
  const checksum = createHash("sha256").update(archive).digest("hex");
  // Treat this small fixture as the pinned archive. Hash all other bytes normally.
  const hashMock = t.mock.method(crypto, "createHash", (algorithm: string) => {
    const hash = createHashImpl(algorithm);
    const digest = hash.digest.bind(hash);
    t.mock.method(hash, "digest", (encoding: crypto.BinaryToTextEncoding) => {
      const actual = digest(encoding);
      return actual === checksum ? asset.sha256 : actual;
    });
    return hash;
  });
  syncBuiltinESMExports();
  t.after(() => {
    hashMock.mock.restore();
    syncBuiltinESMExports();
  });
  const fetch = t.mock.method(globalThis, "fetch", async (_url: string) => new Response(new Uint8Array(archive)));
  return { binaryName, contents, assetName: asset.name, fetch };
}

const createHashImpl = createHash;

test("both RTK installers install verified bytes and clean up", async (t) => {
  const { installRtk } = await import("../../scripts/install/deps.js");
  const { home, runtimeDir, cliDir } = installFixture(t);
  const { binaryName, contents, assetName, fetch } = mockReleaseDownload(t, home);
  const originalSpawn = childProcess.spawnSync;
  const spawn = t.mock.method(childProcess, "spawnSync", (
    command: string,
    args: string[],
    options: childProcess.SpawnSyncOptionsWithStringEncoding,
  ) => {
    if (args[0] !== "rewrite") return originalSpawn(command, args, options);
    assert.equal(readFileSync(command, "utf8"), contents);
    return { status: 0, stdout: "rtk git status" };
  });
  syncBuiltinESMExports();
  t.after(() => {
    spawn.mock.restore();
    syncBuiltinESMExports();
  });

  const result = await ensureRtkAvailable({ targetDir: runtimeDir, env: {}, pathValue: "" });
  assert.equal(result.source, "downloaded", result.reason);
  assert.deepEqual(readdirSync(runtimeDir), [binaryName]);
  assert.equal(readFileSync(join(runtimeDir, binaryName), "utf8"), contents);

  const warnings: string[] = [];
  await installRtk({ skip: false, ui: {
    start: () => () => {},
    step: () => {},
    warn: (_name: string, message: string) => warnings.push(message),
  } });
  assert.deepEqual(warnings, []);
  assert.deepEqual(readdirSync(cliDir), [binaryName]);
  assert.equal(readFileSync(join(cliDir, binaryName), "utf8"), contents);
  const assetUrl = `https://github.com/rtk-ai/rtk/releases/download/v0.33.1/${assetName}`;
  assert.deepEqual(fetch.mock.calls.map(({ arguments: [url] }) => url), [assetUrl, assetUrl]);
});

test("RTK runtime declines an unpinned version before downloading", async (t) => {
  const { runtimeDir } = installFixture(t);
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response("", { status: 503 }));
  const result = await ensureRtkAvailable({ targetDir: runtimeDir, env: {}, pathValue: "", releaseVersion: "0.0.0" });
  assert.match(result.reason ?? "", /no pinned checksum.*0\.0\.0/i);
  assert.equal(fetch.mock.callCount(), 0);
});

test("both RTK installers validate a staged replacement before moving it", async (t) => {
  const { installRtk } = await import("../../scripts/install/deps.js");
  const { home, runtimeDir, cliDir } = installFixture(t);
  const { binaryName, contents, fetch } = mockReleaseDownload(t, home);
  const oldBinary = "old RTK";
  for (const dir of [runtimeDir, cliDir]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, binaryName), oldBinary);
  }
  const originalSpawn = childProcess.spawnSync;
  let stagedChecks = 0;
  const spawn = t.mock.method(childProcess, "spawnSync", (
    command: string,
    args: string[],
    options: childProcess.SpawnSyncOptionsWithStringEncoding,
  ) => {
    if (args[0] !== "rewrite") return originalSpawn(command, args, options);
    const binary = readFileSync(command, "utf8");
    if (binary === contents) {
      stagedChecks++;
      for (const dir of [runtimeDir, cliDir]) {
        assert.equal(readFileSync(join(dir, binaryName), "utf8"), oldBinary);
      }
    }
    return { status: 1, stdout: "", stderr: "fixture validation failure" };
  });
  syncBuiltinESMExports();
  t.after(() => {
    spawn.mock.restore();
    syncBuiltinESMExports();
  });

  const runtime = await ensureRtkAvailable({ targetDir: runtimeDir, env: {}, pathValue: "" });
  assert.match(runtime.reason ?? "", /downloaded RTK binary failed validation/);
  const warnings: string[] = [];
  await installRtk({ skip: false, ui: { start: () => () => {}, warn: (_name: string, message: string) => warnings.push(message) } });
  assert.match(warnings.join("\n"), /binary validation failed/);
  for (const dir of [runtimeDir, cliDir]) {
    assert.deepEqual(readdirSync(dir), [binaryName]);
    assert.equal(readFileSync(join(dir, binaryName), "utf8"), oldBinary);
  }
  assert.equal(fetch.mock.callCount(), 2);
  assert.equal(stagedChecks, 2);
});

test("both RTK installers reject unverified bytes and clean up", async (t) => {
  const { installRtk } = await import("../../scripts/install/deps.js");
  const { runtimeDir, cliDir } = installFixture(t);
  t.mock.method(globalThis, "fetch", async () => new Response("unverified archive data"));
  mkdirSync(runtimeDir);
  const runtime = await ensureRtkAvailable({ targetDir: runtimeDir, env: {}, pathValue: "" });
  assert.equal(runtime.available, false);
  assert.match(runtime.reason ?? "", /checksum mismatch/);
  assert.deepEqual(readdirSync(runtimeDir), []);

  const warnings: string[] = [];
  await installRtk({ skip: false, ui: { start: () => () => {}, warn: (_name: string, message: string) => warnings.push(message) } });
  assert.match(warnings.join("\n"), /checksum mismatch/);
  assert.deepEqual(readdirSync(cliDir), []);
});

test("both RTK installers stay optional when staging cleanup fails", async (t) => {
  const { installRtk } = await import("../../scripts/install/deps.js");
  const { runtimeDir } = installFixture(t);
  t.mock.method(globalThis, "fetch", async () => new Response("", { status: 503 }));
  const originalRm = fs.rmSync;
  const rm = t.mock.method(fs, "rmSync", (path: fs.PathLike, options?: fs.RmOptions) => {
    if (String(path).includes(".rtk-install-")) {
      throw Object.assign(new Error("staging is locked"), { code: "EPERM" });
    }
    originalRm(path, options);
  });
  syncBuiltinESMExports();
  t.after(() => {
    rm.mock.restore();
    syncBuiltinESMExports();
  });

  const runtime = await ensureRtkAvailable({ targetDir: runtimeDir, env: {}, pathValue: "" });
  assert.equal(runtime.available, false);
  assert.match(runtime.reason ?? "", /503/);

  const warnings: string[] = [];
  await installRtk({ skip: false, ui: { start: () => () => {}, warn: (_name: string, message: string) => warnings.push(message) } });
  assert.match(warnings.join("\n"), /503/);
  assert.equal(rm.mock.callCount(), 2);
});
