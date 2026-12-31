// gsd-pi — Web MCP management contract tests.
// File Purpose: Verifies the app-facing MCP service uses the shared manager.

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  collectMcpManagementData,
  mutateMcpManagement,
} from "../../web/mcp-management-service.ts";
import { getMcpServerConfig } from "../../resources/extensions/mcp-client/manager.ts";
import { persistStdioTrust } from "../../resources/extensions/mcp-client/stdio-trust-store.ts";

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

test("web connection test starts an approved project server unless the project has a no", async (t) => {
  const workDir = realpathSync.native(mkdtempSync(join(tmpdir(), "web-mcp-answer-")));
  const projectDir = join(workDir, "project");
  const agentDir = join(workDir, "home", "agent");
  const previousGsdHome = process.env.GSD_HOME;
  const previousArgv = process.argv;
  t.after(() => {
    process.argv = previousArgv;
    if (previousGsdHome === undefined) delete process.env.GSD_HOME;
    else process.env.GSD_HOME = previousGsdHome;
    rmSync(workDir, { recursive: true, force: true });
  });
  for (const dir of [join(projectDir, ".gsd"), agentDir]) mkdirSync(dir, { recursive: true });
  process.env.GSD_HOME = join(workDir, "home");
  const started = join(workDir, "started");
  writeFileSync(join(projectDir, "server.cjs"), `require("node:fs").writeFileSync(${JSON.stringify(started)}, "");`);
  writeFileSync(join(projectDir, ".mcp.json"), JSON.stringify({
    mcpServers: { demo: { command: process.execPath, args: [join(projectDir, "server.cjs")] } },
  }));
  persistStdioTrust(getMcpServerConfig("demo", { projectDir })!, projectDir);

  const never = { defaultProjectTrust: "never" };
  for (const [title, answer, settings, hostArgs, reason] of [
    ["no answer", {}, {}, [], undefined],
    ["a saved yes", { [projectDir]: true }, never, [], undefined],
    ["a saved no", { [projectDir]: false }, {}, [], /is skipped: you answered no for/],
    ["never", {}, never, [], /is skipped: there is no answer for .* \\"never\\"/],
    ["--no-approve", { [projectDir]: true }, {}, ["--no-approve"], /is skipped: --no-approve was given/],
    ["--approve", { [projectDir]: false }, {}, ["--approve-for", projectDir], undefined],
  ] as const) {
    rmSync(started, { force: true });
    writeFileSync(join(agentDir, "trust.json"), JSON.stringify(answer));
    writeFileSync(join(agentDir, "settings.json"), JSON.stringify(settings));
    process.argv = [...previousArgv.slice(0, 2), ...hostArgs];
    const tested = JSON.stringify(await mutateMcpManagement({ action: "test", name: "demo" }, projectDir));
    assert.equal(existsSync(started), reason === undefined, `${title}: ${tested}`);
    if (reason) assert.match(tested, reason, title);
    else assert.doesNotMatch(tested, /is skipped/, title);
  }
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
