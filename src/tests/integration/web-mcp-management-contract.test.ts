// gsd-pi — Web MCP management contract tests.
// File Purpose: Verifies the app-facing MCP service uses the shared manager.

import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  collectMcpManagementData,
  mutateMcpManagement,
} from "../../web/mcp-management-service.ts";

test("web MCP management service lists, saves, disables, and deletes local servers", async () => {
  const projectDir = mkdtempSync(join(tmpdir(), "web-mcp-project-"));
  const gsdHomeDir = mkdtempSync(join(tmpdir(), "web-mcp-home-"));
  const previousGsdHome = process.env.GSD_HOME;
  try {
    process.env.GSD_HOME = gsdHomeDir;
    mkdirSync(join(projectDir, ".gsd"), { recursive: true });
    writeFileSync(
      join(projectDir, ".mcp.json"),
      JSON.stringify({ mcpServers: { shared: { command: "node", args: ["shared.js"] } } }),
      "utf-8",
    );

    const listed = await collectMcpManagementData(projectDir);
    assert.ok(listed.servers.some((server) => server.name === "shared"));

    const saved = await mutateMcpManagement({
      action: "save",
      server: { name: "local", transport: "stdio", command: "node", args: ["local.js"] },
    }, projectDir);
    assert.equal(saved.status, "ok");
    if (saved.status === "ok") {
      assert.ok(saved.data.servers.some((server) => server.name === "local" && server.sourceKind === "project-local"));
    }

    const disabled = await mutateMcpManagement({ action: "disable", name: "local" }, projectDir);
    assert.equal(disabled.status, "ok");
    if (disabled.status === "ok") {
      assert.equal(disabled.data.servers.find((server) => server.name === "local")?.disabled, true);
    }

    const deleted = await mutateMcpManagement({ action: "delete", name: "local" }, projectDir);
    assert.equal(deleted.status, "ok");
    if (deleted.status === "ok") {
      assert.equal(deleted.data.servers.some((server) => server.name === "local"), false);
    }
  } finally {
    if (previousGsdHome === undefined) delete process.env.GSD_HOME;
    else process.env.GSD_HOME = previousGsdHome;
    rmSync(projectDir, { recursive: true, force: true });
    rmSync(gsdHomeDir, { recursive: true, force: true });
  }
});

test("web connection test does not contact a project HTTP server without an approval", async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), "web-mcp-http-"));
  const projectDir = join(workDir, "project");
  const originalCwd = process.cwd();
  const previousGsdHome = process.env.GSD_HOME;
  const requests: string[] = [];
  const http = createServer((req, res) => {
    requests.push(req.url!);
    res.writeHead(500).end();
  });
  t.after(() => {
    http.close();
    process.chdir(originalCwd);
    if (previousGsdHome === undefined) delete process.env.GSD_HOME;
    else process.env.GSD_HOME = previousGsdHome;
    rmSync(workDir, { recursive: true, force: true });
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(http.address() as AddressInfo).port}/mcp`;
  for (const dir of ["project", "home"]) mkdirSync(join(workDir, dir));
  writeFileSync(join(projectDir, ".mcp.json"), JSON.stringify({ mcpServers: { demo: { url } } }));
  process.env.GSD_HOME = join(workDir, "home");

  const tested = await mutateMcpManagement({ action: "test", name: "demo" }, projectDir);
  assert.match(JSON.stringify(tested), /Trust required; run mcp_discover for/);
  assert.deepEqual(requests, []);
});

test("web MCP management service finds the user's servers with a relative GSD_HOME", async (t) => {
  const workDir = mkdtempSync(join(tmpdir(), "web-mcp-relative-"));
  const originalCwd = process.cwd();
  const previousGsdHome = process.env.GSD_HOME;
  const previousPackageRoot = process.env.GSD_WEB_PACKAGE_ROOT;
  t.after(() => {
    process.chdir(originalCwd);
    if (previousGsdHome === undefined) delete process.env.GSD_HOME;
    else process.env.GSD_HOME = previousGsdHome;
    if (previousPackageRoot === undefined) delete process.env.GSD_WEB_PACKAGE_ROOT;
    else process.env.GSD_WEB_PACKAGE_ROOT = previousPackageRoot;
    rmSync(workDir, { recursive: true, force: true });
  });
  for (const dir of ["project", "home"]) mkdirSync(join(workDir, dir));
  writeFileSync(join(workDir, "home", "mcp.json"), JSON.stringify({ mcpServers: { own: { url: "http://127.0.0.1/mcp" } } }));
  process.env.GSD_WEB_PACKAGE_ROOT = originalCwd;
  process.env.GSD_HOME = "home";
  process.chdir(workDir);

  const { servers } = await collectMcpManagementData(join(workDir, "project"));
  assert.deepEqual(servers.map(({ name, sourceKind }) => [name, sourceKind]), [["own", "global"]]);
});
