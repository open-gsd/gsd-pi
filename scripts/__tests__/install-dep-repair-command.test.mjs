// Project/App: gsd-pi
// File Purpose: Regression tests for the npm command of the installer's dependency repair step.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";

import { repairPackageDependencies } from "../install/deps.js";

let tmp;
let packageRoot;
let savedEnv;

function writeJson(path, value) {
  writeFileSync(path, JSON.stringify(value));
}

beforeEach(() => {
  savedEnv = { ...process.env };
  tmp = mkdtempSync(join(tmpdir(), "gsd-dep-repair-command-"));
  packageRoot = join(tmp, "pkg");
  mkdirSync(packageRoot);
  writeJson(join(packageRoot, "package.json"), { name: "gsd-dep-repair-fixture", version: "1.0.0" });

  // CI sets the skip flag; settings of the machine must not reach the nested npm.
  delete process.env.GSD_SKIP_DEP_REPAIR;
  delete process.env.NODE_ENV;
  for (const key of Object.keys(process.env)) {
    if (/^npm_config_(omit|include|only|production|optional|dev|also)$/i.test(key)) delete process.env[key];
  }
  writeFileSync(join(tmp, "npmrc"), "");
  process.env.npm_config_userconfig = join(tmp, "npmrc");
});

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) delete process.env[key];
  }
  Object.assign(process.env, savedEnv);
  rmSync(tmp, { recursive: true, force: true });
});

describe("dependency repair command", () => {
  /** Runs the repair with a fake npm and returns the install commands it received. */
  async function installCommands({ userOmit = "", exitCode = 0 } = {}) {
    const binDir = join(tmp, "bin");
    const log = join(tmp, "npm.log");
    mkdirSync(binDir);
    writeFileSync(
      join(binDir, "npm"),
      `#!/bin/sh\necho "$*" >> "$GSD_TEST_NPM_LOG"\nif [ "$1" = config ]; then echo "${userOmit}"; exit 0; fi\nexit ${exitCode}\n`,
    );
    chmodSync(join(binDir, "npm"), 0o755);
    writeFileSync(
      join(binDir, "npm.cmd"),
      `@echo off\r\n>>"%GSD_TEST_NPM_LOG%" echo %*\r\nif "%1"=="config" (\r\necho.${userOmit}\r\nexit /b 0\r\n)\r\nexit /b ${exitCode}\r\n`,
    );
    process.env.GSD_TEST_NPM_LOG = log;
    process.env.PATH = [binDir, process.env.PATH].join(delimiter);

    await repairPackageDependencies(packageRoot, { ui: null, quiet: true });
    return readFileSync(log, "utf8").split(/\r?\n/).map((line) => line.trim()).filter((line) => line.startsWith("install"));
  }

  test("an installed package gets no development packages", async () => {
    assert.deepEqual(await installCommands(), ["install --ignore-scripts --omit=dev"]);
  });

  test("a source checkout keeps the development packages", async () => {
    writeFileSync(join(packageRoot, "pnpm-workspace.yaml"), "packages: []\n");
    assert.deepEqual(await installCommands(), ["install --ignore-scripts"]);
  });

  test("the user's own omit setting is repeated", async () => {
    assert.deepEqual(await installCommands({ userOmit: "optional,peer" }), [
      "install --ignore-scripts --omit=dev --omit=optional --omit=peer",
    ]);
  });

  test("the failure warning names the command that was run", async (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    await installCommands({ exitCode: 1 });
    assert.match(warn.mock.calls[0].arguments[0], /`npm install --ignore-scripts --omit=dev`/);
  });
});

describe("dependency repair with the real npm", () => {
  beforeEach(() => {
    const manifest = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8"));
    for (const name of ["runtime-dep", "optional-dep", "dev-dep"]) {
      mkdirSync(join(tmp, name));
      writeJson(join(tmp, name, "package.json"), { name, version: "1.0.0" });
    }
    writeJson(join(packageRoot, "package.json"), {
      ...manifest,
      dependencies: { "runtime-dep": "file:../runtime-dep" },
      optionalDependencies: { "optional-dep": "file:../optional-dep" },
      devDependencies: { "dev-dep": "file:../dev-dep" },
    });
    Object.assign(process.env, {
      npm_config_audit: "false",
      npm_config_cache: join(tmp, "cache"),
      npm_config_offline: "true",
      npm_config_update_notifier: "false",
    });
  });

  function installed() {
    return ["runtime-dep", "optional-dep", "dev-dep"].filter((name) =>
      existsSync(join(packageRoot, "node_modules", name, "package.json")),
    );
  }

  test("removes development packages that an earlier version installed", async () => {
    const earlier = spawnSync("npm install --ignore-scripts", { cwd: packageRoot, encoding: "utf8", shell: true });
    assert.equal(earlier.status, 0, earlier.stderr);
    assert.deepEqual(installed(), ["runtime-dep", "optional-dep", "dev-dep"]);

    await repairPackageDependencies(packageRoot, { ui: null, quiet: true });
    assert.deepEqual(installed(), ["runtime-dep", "optional-dep"]);
  });

  test("respects omit=optional from the user's npmrc", async () => {
    writeFileSync(join(tmp, "npmrc"), "omit=optional\n");
    await repairPackageDependencies(packageRoot, { ui: null, quiet: true });
    assert.deepEqual(installed(), ["runtime-dep"]);
  });

  test("respects include=dev from the user's npmrc", async () => {
    writeFileSync(join(tmp, "npmrc"), "include=dev\n");
    await repairPackageDependencies(packageRoot, { ui: null, quiet: true });
    assert.deepEqual(installed(), ["runtime-dep", "optional-dep", "dev-dep"]);
  });
});
