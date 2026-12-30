// gsd-pi — A relative GSD_HOME.
// File Purpose: Verifies that it names one folder for the whole run, also after a change of folder and in child processes.

import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("a relative GSD_HOME keeps its MCP server list and approvals after a change of folder", (t) => {
  const workDir = realpathSync(mkdtempSync(join(tmpdir(), "gsd-relative-home-")));
  t.after(() => rmSync(workDir, { recursive: true, force: true }));
  for (const dir of ["home", "worktree"]) mkdirSync(join(workDir, dir));
  const list = (name: string) => JSON.stringify({ mcpServers: { [name]: { command: "node" } } });
  writeFileSync(join(workDir, "home", "mcp.json"), list("own"));
  mkdirSync(join(workDir, "worktree", "home"));
  writeFileSync(join(workDir, "worktree", "home", "mcp.json"), list("from-the-checkout"));

  const module = (path: string) => JSON.stringify(new URL(path, import.meta.url).href);
  const script = `
    await import(${module("../app-paths.ts")});
    const { readMcpServerConfigs } = await import(${module("../resources/extensions/mcp-client/manager.ts")});
    const { hasPersistedStdioTrust, persistStdioTrust } = await import(${module("../resources/extensions/mcp-client/stdio-trust-store.ts")});
    const { execFileSync } = await import("node:child_process");
    const project = process.cwd();
    const [own] = readMcpServerConfigs({ projectDir: project });
    persistStdioTrust(own, project);
    process.chdir("worktree");
    console.log(JSON.stringify({
      names: readMcpServerConfigs({ projectDir: project, refresh: true }).map((server) => server.name),
      approved: hasPersistedStdioTrust(own, project),
      child: execFileSync(process.execPath, ["-p", "process.env.GSD_HOME"], { encoding: "utf-8" }).trim(),
    }));
  `;
  const loader = new URL("../resources/extensions/gsd/tests/resolve-ts.mjs", import.meta.url).href;
  const output = execFileSync(
    process.execPath,
    ["--import", loader, "--experimental-strip-types", "--input-type=module", "--eval", script],
    { cwd: workDir, env: { ...process.env, GSD_HOME: "home" }, encoding: "utf-8" },
  );
  assert.deepEqual(JSON.parse(output.trim().split("\n").at(-1)!), {
    names: ["own"],
    approved: true,
    child: join(workDir, "home"),
  });
});
