// Project/App: gsd-pi
// File Purpose: Secret scanner ignore rules are read as one rule per line.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";

function hasCommand(command, args, input) {
  const result = spawnSync(command, args, { encoding: "utf-8", input });
  return !result.error && (result.status ?? 1) === 0;
}

const canRunSecretScan =
  hasCommand("bash", ["--version"]) &&
  hasCommand("grep", ["-E", "x"], "x\n") &&
  hasCommand("git", ["--version"]);
const secretScanSkip = canRunSecretScan
  ? undefined
  : "secret scanner requires bash, grep, and git in PATH";

const repoRoot = resolve(import.meta.dirname, "../..");
const shellScanner = join(repoRoot, "scripts", "secret-scan.sh");
const nodeScanner = join(repoRoot, "scripts", "secret-scan.mjs");

const dummyDouble = 'password = "dummyDoubleQuoteValue01"';
const dummySingle = "password = 'dummySingleQuoteValue01'";
const dummyToken = 'token: "dummySpaceTokenValue01"';
const dummyNested = "token = 'dummyNestedToken1'";
const rule122 =
  "packages/pi-*/test/*:(access_token|refresh_token|apiKey|token|accessToken|ANTHROPIC_AUTH_TOKEN)[ \t]*[:=]\n";
const rule122Tab =
  "packages/pi-*/test/*:(access_token|refresh_token|apiKey|token|accessToken|ANTHROPIC_AUTH_TOKEN)[ \t]*[:=]\n".replace(
    "[ \\t]",
    "[ \t]",
  );

function withEol(text, eol) {
  const lf = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  return eol === "crlf" ? lf.replace(/\n/g, "\r\n") : lf;
}

function scanWith(scanner, cwd, fileName) {
  if (scanner === "sh") {
    return spawnSync("bash", [shellScanner, "--file", fileName], {
      cwd,
      encoding: "utf-8",
      env: { ...process.env, TERM: "dumb" },
    });
  }
  return spawnSync(process.execPath, [nodeScanner, "--file", fileName], {
    cwd,
    encoding: "utf-8",
    env: { ...process.env, TERM: "dumb" },
  });
}

function runCase(t, { ignore, eol = "lf", fileName, content }) {
  const dir = mkdtempSync(join(tmpdir(), "secret-scan-rules-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  const dest = join(dir, fileName);
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, content.endsWith("\n") ? content : `${content}\n`);
  if (ignore != null) {
    writeFileSync(join(dir, ".secretscanignore"), withEol(ignore, eol));
  }

  const results = {};
  for (const scanner of ["sh", "mjs"]) {
    const result = scanWith(scanner, dir, fileName);
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    results[scanner] = {
      status: result.status ?? 1,
      detected: /SECRET DETECTED/.test(output),
    };
  }
  return results;
}

function assertAgree(results, expectDetect, label) {
  assert.equal(results.sh.detected, results.mjs.detected, `${label}: scanners disagree`);
  assert.equal(results.sh.detected, expectDetect, `${label}: shell scanner`);
  assert.equal(results.mjs.detected, expectDetect, `${label}: node scanner`);
  assert.equal(results.sh.status === 0, !expectDetect, `${label}: shell status`);
  assert.equal(results.mjs.status === 0, !expectDetect, `${label}: node status`);
}

const cases = [
  {
    name: "detects a double-quoted assignment",
    ignore: 'fixture.ts:token:[ ]*"\n',
    fileName: "sample.ts",
    content: dummyDouble,
    expectDetect: true,
  },
  {
    name: "detects a single-quoted assignment",
    ignore: 'fixture.ts:token:[ ]*"\n',
    fileName: "sample.ts",
    content: dummySingle,
    expectDetect: true,
  },
  {
    name: "reads each exception as one rule",
    ignore: 'allowed.ts:token:[ ]*"dummySpaceTokenValue01"\n',
    fileName: "allowed.ts",
    content: dummyToken,
    expectDetect: false,
  },
  {
    name: "a rule with a space stays one rule",
    ignore: 'allowed.ts:token:[ ]*"dummySpaceTokenValue01"\n',
    fileName: "other.ts",
    content: dummyToken,
    expectDetect: true,
  },
  {
    name: "skips a comment line",
    ignore: '# allowed.ts:token:[ ]*"dummySpaceTokenValue01"\n',
    fileName: "allowed.ts",
    content: dummyToken,
    expectDetect: true,
  },
  {
    name: "reads exceptions with CRLF line ends",
    ignore: "sample.ts:dummyExactTokenValue01\nunrelated.ts:noSuchDummyValue\n",
    eol: "crlf",
    fileName: "sample.ts",
    content: 'token: "dummyExactTokenValue01"',
    expectDetect: false,
  },
  {
    name: "a rule for one file does not cover another",
    ignore: "allowed.ts:dummyExactTokenValue01\n",
    fileName: "other.ts",
    content: 'token: "dummyExactTokenValue01"',
    expectDetect: true,
  },
  {
    name: "a dummy on a nested path is found with LF rules",
    ignore: rule122,
    fileName: "packages/pi-agent-core/test/utils/calculate.ts",
    content: dummyNested,
    expectDetect: true,
  },
  {
    name: "a dummy on a nested path is found with CRLF rules",
    ignore: rule122,
    eol: "crlf",
    fileName: "packages/pi-agent-core/test/utils/calculate.ts",
    content: dummyNested,
    expectDetect: true,
  },
  {
    name: "a single star covers one path component",
    ignore: rule122,
    fileName: "packages/pi-agent-core/test/calculate.ts",
    content: dummyNested,
    expectDetect: false,
  },
  {
    name: "a rule whose last line has no line end still counts",
    ignore: "sample.ts:dummyNestedToken1",
    fileName: "sample.ts",
    content: dummyNested,
    expectDetect: false,
  },
  {
    name: "skips an indented comment line",
    ignore: "  # .*\n",
    fileName: "sample.ts",
    content: dummyNested,
    expectDetect: true,
  },
  {
    name: "trims space around a rule",
    ignore: "  sample.ts:dummyNestedToken1  \n",
    fileName: "sample.ts",
    content: dummyNested,
    expectDetect: false,
  },
  {
    name: "an empty ignore list still reports a dummy",
    ignore: "",
    fileName: "sample.ts",
    content: dummyNested,
    expectDetect: true,
  },
  {
    name: "a tab before the operator is covered by the same rule",
    ignore: rule122Tab,
    fileName: "packages/pi-agent-core/test/calculate.ts",
    content: "token\t= 'dummyNestedToken1'",
    expectDetect: false,
  },
  {
    name: "an exact bracket filename matches that file",
    ignore: "[ab].ts:dummyNestedToken1\n",
    fileName: "[ab].ts",
    content: dummyNested,
    expectDetect: false,
  },
];

for (const row of cases) {
  test(row.name, { skip: secretScanSkip }, (t) => {
    const results = runCase(t, row);
    assertAgree(results, row.expectDetect, row.name);
  });
}

test("both scanners agree on the same table of cases", { skip: secretScanSkip }, (t) => {
  for (const row of cases) {
    const results = runCase(t, row);
    assert.equal(
      results.sh.detected,
      results.mjs.detected,
      `${row.name}: sh=${results.sh.detected} mjs=${results.mjs.detected}`,
    );
    assert.equal(results.sh.detected, row.expectDetect, `${row.name}: shell scanner`);
    assert.equal(results.mjs.detected, row.expectDetect, `${row.name}: node scanner`);
  }
});
