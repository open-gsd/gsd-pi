// Project/App: gsd-pi
// File Purpose: Regression tests for the npm install of the installer's dependency repair step.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, test } from "node:test";

import { repairPackageDependencies } from "../install/deps.js";

const RUNTIME = "runtime-dep";
const OPTIONAL = "optional-dep";
const PEER = "peer-dep";
const DEV = "dev-dep";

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
  for (const name of [RUNTIME, OPTIONAL, PEER, DEV]) {
    mkdirSync(join(tmp, name));
    writeJson(join(tmp, name, "package.json"), { name, version: "1.0.0" });
  }
  writeJson(join(packageRoot, "package.json"), {
    name: "gsd-dep-repair-fixture",
    version: "1.0.0",
    scripts: { postinstall: "node -e \"require('fs').writeFileSync('script-ran', '')\"" },
    dependencies: { [RUNTIME]: `file:../${RUNTIME}` },
    optionalDependencies: { [OPTIONAL]: `file:../${OPTIONAL}` },
    peerDependencies: { [PEER]: `file:../${PEER}` },
    devDependencies: { [DEV]: `file:../${DEV}` },
  });

  // CI sets the skip flag; npm settings of the machine must not reach the nested npm.
  delete process.env.GSD_SKIP_DEP_REPAIR;
  delete process.env.NODE_ENV;
  for (const key of Object.keys(process.env)) {
    if (/^npm_config_/i.test(key)) delete process.env[key];
  }
  writeFileSync(join(tmp, "npmrc"), "");
  Object.assign(process.env, {
    npm_config_audit: "false",
    npm_config_cache: join(tmp, "cache"),
    npm_config_globalconfig: join(tmp, "global-npmrc"),
    npm_config_offline: "true",
    npm_config_update_notifier: "false",
    npm_config_userconfig: join(tmp, "npmrc"),
  });
});

afterEach(() => {
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) delete process.env[key];
  }
  Object.assign(process.env, savedEnv);
  rmSync(tmp, { recursive: true, force: true });
});

async function repair() {
  await repairPackageDependencies(packageRoot, { ui: null, quiet: true });
}

function installed() {
  return [RUNTIME, OPTIONAL, PEER, DEV].filter((name) =>
    existsSync(join(packageRoot, "node_modules", name, "package.json")),
  );
}

describe("dependency repair with the real npm", () => {
  const cases = [
    { title: "leaves development packages out by default", expected: [RUNTIME, OPTIONAL, PEER] },
    {
      title: "leaves development packages out when NODE_ENV has another value",
      nodeEnv: "development",
      expected: [RUNTIME, OPTIONAL, PEER],
    },
    // The user's own omit setting replaces npm's default, so development packages stay.
    // "optional,peer" is one invalid value: it matches no package type and omits nothing.
    { title: "leaves the invalid omit=optional,peer to npm", npmrc: "omit=optional,peer\n", expected: [RUNTIME, OPTIONAL, PEER, DEV] },
    { title: "leaves omit=optional to npm", npmrc: "omit=optional\n", expected: [RUNTIME, PEER, DEV] },
    { title: "leaves two valid omit values to npm", npmrc: "omit[]=optional\nomit[]=peer\n", expected: [RUNTIME, DEV] },
    { title: "leaves include=dev to npm", npmrc: "include=dev\n", expected: [RUNTIME, OPTIONAL, PEER, DEV] },
    { title: "keeps development packages in a source checkout", checkout: true, expected: [RUNTIME, OPTIONAL, PEER, DEV] },
  ];

  for (const { title, npmrc, nodeEnv, checkout, expected } of cases) {
    test(title, async () => {
      if (npmrc) writeFileSync(join(tmp, "npmrc"), npmrc);
      if (nodeEnv) process.env.NODE_ENV = nodeEnv;
      if (checkout) writeFileSync(join(packageRoot, "pnpm-workspace.yaml"), "packages: []\n");

      await repair();

      assert.deepEqual(installed(), expected);
      assert.equal(existsSync(join(packageRoot, "script-ran")), false, "lifecycle scripts must not run");
    });
  }

  test("removes development packages that an earlier version installed", async () => {
    const earlier = spawnSync("npm install --ignore-scripts", { cwd: packageRoot, encoding: "utf8", shell: true });
    assert.equal(earlier.status, 0, earlier.stderr);
    assert.deepEqual(installed(), [RUNTIME, OPTIONAL, PEER, DEV]);

    await repair();
    assert.deepEqual(installed(), [RUNTIME, OPTIONAL, PEER]);
  });
});

describe("dependency repair command", () => {
  /** Runs the repair with a fake npm and returns every call as "<NODE_ENV> <arguments>". */
  async function npmCalls() {
    const binDir = join(tmp, "bin");
    const log = join(tmp, "npm.log");
    mkdirSync(binDir);
    writeFileSync(join(binDir, "npm"), '#!/bin/sh\necho "$NODE_ENV $*" >> "$GSD_TEST_NPM_LOG"\n');
    chmodSync(join(binDir, "npm"), 0o755);
    writeFileSync(join(binDir, "npm.cmd"), '@echo off\r\n>>"%GSD_TEST_NPM_LOG%" echo %NODE_ENV% %*\r\n');
    process.env.GSD_TEST_NPM_LOG = log;
    process.env.PATH = [binDir, process.env.PATH].join(delimiter);

    await repair();
    return readFileSync(log, "utf8").trim().split(/\r?\n/).map((line) => line.trim());
  }

  test("runs one npm install in production mode and leaves the parent environment alone", async () => {
    process.env.NODE_ENV = "development";
    assert.deepEqual(await npmCalls(), ["production install --ignore-scripts"]);
    assert.equal(process.env.NODE_ENV, "development");
  });

  test("keeps the environment of a source checkout", async () => {
    process.env.NODE_ENV = "development";
    writeFileSync(join(packageRoot, "pnpm-workspace.yaml"), "packages: []\n");
    assert.deepEqual(await npmCalls(), ["development install --ignore-scripts"]);
  });
});
