import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { reservedPrivateSiwcArgs } from "../siwc-preview-cli.js";
import { parseCliArgs } from "../cli-web-branch.js";

const command = "siwc-preview";
const flags = [
  ["--mode", "rpc"], ["--print"], ["-p"], ["--continue"], ["--no-session"],
  ["--session", "dummy"], ["--session-dir", "dummy"], ["--resume-exact", "dummy", "id"],
  ["--host", "127.0.0.1"], ["--port", "8080"], ["--allowed-origins", "http://example.test"],
  ["--model", "dummy"], ["--thinking", "low"], ["--extension", "dummy"],
  ["--append-system-prompt", "dummy"], ["--tools", "read"], ["--bare"],
  ["--worktree", "dummy"], ["-w", "dummy"], ["--web", "dummy"], ["--list-models", "dummy"],
];

test("pre-bootstrap reservation agrees with canonical parser on first positional and option values", () => {
  for (const prefix of flags) {
    for (const message of [command, "ordinary", `explain ${command}`]) {
      const args = [...prefix, message];
      assert.equal(Boolean(reservedPrivateSiwcArgs(args)), parseCliArgs(["node", "gsd", ...args]).messages[0] === command, args.join(" "));
    }
  }
  for (const args of [["--model", command], ["--append-system-prompt", command], ["--web", command], ["--resume-exact", command, "id"], ["ordinary", command], [`explain ${command}`]]) {
    assert.equal(reservedPrivateSiwcArgs(args), undefined, args.join(" "));
  }
  assert.deepEqual(reservedPrivateSiwcArgs([command]), [command]);
  assert.deepEqual(reservedPrivateSiwcArgs(["--unsupported", command]), [command, "--unsupported", command]);
});

test("actual compiled package bin denies preview before --ignore-scripts repair, loader or home writes", (t) => {
  const root = mkdtempSync(join(tmpdir(), "gsd-siwc-bin-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dist = join(root, "dist");
  const home = join(root, "home");
  const gsdHome = join(home, ".gsd");
  mkdirSync(dist); mkdirSync(home);
  writeFileSync(join(root, "package.json"), '{"type":"module"}');
  // Actual emitted bin and gate, but intentionally missing package links and
  // all ordinary loader dependencies. Importing the fixture loader is a test failure.
  for (const file of ["bootstrap.js", "siwc-preview-cli.js"]) copyFileSync(join(process.cwd(), "dist", file), join(dist, file));
  writeFileSync(join(dist, "loader.js"), 'throw new Error("Ordinary loader was reached");\n');
  mkdirSync(join(root, "packages", "fixture"), { recursive: true });
  writeFileSync(join(root, "packages", "fixture", "package.json"), '{"name":"@gsd/fixture"}');
  const env = { PATH: process.env.PATH ?? "", ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}), HOME: home, USERPROFILE: home, GSD_HOME: gsdHome, GSD_PRIVATE_SIWC_PREVIEW: "1" };
  for (const args of [[command], [command, "--continue"], ["--print", command], ["--mode", "rpc", command], ["--model", "dummy", command], ["--unsupported", command]]) {
    const child = spawnSync(process.execPath, [join(dist, "bootstrap.js"), ...args], { cwd: root, env, encoding: "utf8", timeout: 15_000 });
    assert.ifError(child.error);
    assert.equal(child.status, 2, child.stderr);
    assert.match(child.stderr, /preview is disabled/);
    assert.equal(child.stdout, "");
    assert.equal(existsSync(join(root, "node_modules")), false, "link repair must not run");
    assert.equal(existsSync(gsdHome), false, "GSD home must not be created");
    assert.deepEqual(readdirSync(home), [], "no other home writes");
  }
  const ordinary = spawnSync(process.execPath, [join(dist, "bootstrap.js"), "--model", command, "ordinary"], { cwd: root, env, encoding: "utf8", timeout: 15_000 });
  assert.ifError(ordinary.error);
  assert.notEqual(ordinary.status, 2);
  assert.match(ordinary.stderr, /Ordinary loader was reached/);
});
