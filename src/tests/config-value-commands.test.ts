import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import {
  resolveConfigValue, resolveConfigValueOrThrow, resolveConfigValueUncached, resolveHeaders, resolveHeadersOrThrow,
  SAFE_COMMAND_PREFIXES, setAllowedCommandPrefixes,
} from "@gsd/pi-coding-agent/core/resolve-config-value.js";

const cwd = process.cwd();
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "config-values-"));
  process.chdir(dir);
  writeFileSync("value.cjs", 'require("node:fs").writeFileSync("marker", "called"); console.log("value");');
  setAllowedCommandPrefixes(["node"]);
});

afterEach(() => {
  process.chdir(cwd);
  setAllowedCommandPrefixes(SAFE_COMMAND_PREFIXES);
  rmSync(dir, { recursive: true, force: true });
});

const value = "!node value.cjs";

function assertUnresolved(command: string) {
  for (const resolve of [resolveConfigValue, resolveConfigValueUncached]) {
    const result = resolve(command);
    assert.equal(existsSync("marker"), false);
    assert.equal(result, undefined);
  }
}

for (const [name, suffix] of [
  ["semicolon", ";"], ["and", " && echo done"], ["pipe", " | echo done"],
  ["substitution", " $(echo done)"], ["backticks", " `echo done`"],
  ["output", " > output"], ["input", " < value.cjs"], ["background", " & echo done"],
  ["line feed", "\necho done"], ["carriage return", " \r end"], ["CRLF", "\r\necho done"],
]) {
  test(`requires a single command with plain arguments (${name})`, () => {
    assertUnresolved(value + suffix);
  });
}

test("uses the exact listed tool name", () => {
  for (const command of ["!", '!"node" value.cjs', "!A=1 node value.cjs", `!${process.execPath} value.cjs`]) {
    assertUnresolved(command);
  }
});

test("uses the current list for cached values and headers", () => {
  assert.equal(resolveConfigValue(value), "value");
  assert.ok(existsSync("marker"));
  rmSync("marker");
  assert.equal(resolveConfigValue(value), "value");
  assert.equal(existsSync("marker"), false);
  for (const list of [SAFE_COMMAND_PREFIXES, []]) {
    setAllowedCommandPrefixes(list);
    assertUnresolved(value);
    const headers = resolveHeaders({ key: value });
    assert.equal(existsSync("marker"), false);
    assert.equal(headers, undefined);
    assert.throws(() => resolveHeadersOrThrow({ key: value }, "test"), /Failed to resolve test header/);
    assert.equal(existsSync("marker"), false);
  }
});

test("command messages identify the tool by its first word", (t) => {
  const messages: string[] = [];
  t.mock.method(process.stderr, "write", (message: string) => {
    messages.push(message);
    return true;
  });
  for (const [command, tool] of [
    ["! other private-argument", "other"],
    ["!node value.cjs; private-argument", "node"],
    ["!node\nprivate-argument", "node"],
    ["!node missing.cjs private-argument", "node"],
  ]) {
    assert.throws(() => resolveConfigValueOrThrow(command, "test"), {
      message: `Failed to resolve test from shell command: ${tool}`,
    });
    assert.equal(existsSync("marker"), false);
  }
  assert.equal(messages.length, 3);
  assert.match(messages[0], /"other"/);
  assert.match(messages[1], /"node"/);
  assert.match(messages[2], /"node"/);
  assert.doesNotMatch(messages.join(""), /private-argument|value\.cjs/);
});

for (const [command, name] of [["!NAME=sample node value.cjs", "NAME"], ["!", "(missing command name)"]]) {
  test(`uses "${name}" in command messages`, (t) => {
    let warning = "";
    t.mock.method(process.stderr, "write", (message: string) => {
      warning += message;
      return true;
    });
    assert.throws(() => resolveConfigValueOrThrow(command, "test"), {
      message: `Failed to resolve test from shell command: ${name}`,
    });
    assert.ok(warning.includes(`"${name}"`));
    assert.doesNotMatch(warning, /sample|value\.cjs/);
    assert.equal(existsSync("marker"), false);
  });
}

test("resolves values from listed tools with spaces and tabs", { skip: process.platform === "win32" }, (t) => {
  const path = process.env.PATH;
  t.after(() => { process.env.PATH = path; });
  process.env.PATH = dir;
  for (const tool of ["op", "pass", "security", "op\u00a0read"]) {
    writeFileSync(tool, '#!/bin/sh\necho called > marker\nprintf "%s " "$@"\n', { mode: 0o700 });
  }
  setAllowedCommandPrefixes(SAFE_COMMAND_PREFIXES);
  assertUnresolved("!op\u00a0read item");
  assert.equal(resolveConfigValue('! op read "op://my vault/item"'), "read op://my vault/item");
  assert.equal(resolveConfigValue("!pass\tshow api/x"), "show api/x");
  assert.equal(resolveConfigValue("!security find-generic-password -w -s service"), "find-generic-password -w -s service");
  assert.ok(existsSync("marker"));
});

test("keeps literals, escapes and environment values as text", () => {
  assert.equal(resolveConfigValue("plain $NAME ${NAME} $$ $!node value.cjs", { NAME: "x" }), "plain x x $ !node value.cjs");
  assert.equal(existsSync("marker"), false);
});
