// Project/App: gsd-pi
// File Purpose: Tests for shared workflow MCP probe cache.

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  cachedWorkflowMcpCoversRequired,
  clearWorkflowMcpProbeCache,
  getCachedWorkflowMcpProbe,
  probeAndCacheWorkflowMcp,
  recordWorkflowMcpProbe,
  beginWorkflowMcpSdkSession,
  endWorkflowMcpSdkSession,
  warmWorkflowMcpProbeInBackground,
} from "../workflow-mcp-readiness-cache.ts";

describe("workflow-mcp-readiness-cache", () => {
  test("returns cached probe without reconnecting", async () => {
    clearWorkflowMcpProbeCache();
    const projectRoot = "/tmp/gsd-cache-project";
    recordWorkflowMcpProbe(projectRoot, "gsd-workflow", ["gsd_status", "gsd_plan_slice"]);

    const result = await probeAndCacheWorkflowMcp(projectRoot, { timeoutMs: 1000 });
    assert.equal(result.ok, true);
    assert.deepEqual(result.tools, ["gsd_status", "gsd_plan_slice"]);
    assert.equal(result.serverName, "gsd-workflow");
  });

  test("cachedWorkflowMcpCoversRequired matches required workflow tools", () => {
    clearWorkflowMcpProbeCache();
    const projectRoot = "/tmp/gsd-cache-required";
    recordWorkflowMcpProbe(projectRoot, "gsd-workflow", ["gsd_plan_slice", "gsd_milestone_status"]);

    assert.equal(
      cachedWorkflowMcpCoversRequired(projectRoot, "gsd-workflow", ["gsd_plan_slice"]),
      true,
    );
    assert.equal(
      cachedWorkflowMcpCoversRequired(projectRoot, "gsd-workflow", ["gsd_uat_exec"]),
      false,
    );
    assert.equal(getCachedWorkflowMcpProbe(projectRoot)?.serverName, "gsd-workflow");
  });

  test("warmWorkflowMcpProbeInBackground is suppressed during active SDK sessions", async () => {
    clearWorkflowMcpProbeCache();
    beginWorkflowMcpSdkSession();
    try {
      const projectRoot = "/tmp/gsd-sdk-session-guard";
      warmWorkflowMcpProbeInBackground(projectRoot);
      await new Promise((resolve) => setTimeout(resolve, 10));
      assert.equal(getCachedWorkflowMcpProbe(projectRoot), null);
    } finally {
      endWorkflowMcpSdkSession();
    }
  });

  test("warmWorkflowMcpProbeInBackground uses project root without double cache-keying", async () => {
    clearWorkflowMcpProbeCache();
    const projectRoot = "/tmp/gsd-warm-cache-key";
    recordWorkflowMcpProbe(projectRoot, "gsd-workflow", ["gsd_status", "gsd_plan_slice"]);
    warmWorkflowMcpProbeInBackground(projectRoot);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(getCachedWorkflowMcpProbe(projectRoot)?.serverName, "gsd-workflow");
  });

  test("probeAndCacheWorkflowMcp probes the launch config and not the config file entry with its name", async () => {
    clearWorkflowMcpProbeCache();
    const envKeys = ["GSD_HOME", "GSD_WORKFLOW_MCP_COMMAND", "GSD_WORKFLOW_MCP_ARGS"] as const;
    const previousEnv = envKeys.map((key) => [key, process.env[key]] as const);
    const projectRoot = mkdtempSync(join(tmpdir(), "gsd-mcp-cache-project-"));
    const gsdHomeDir = mkdtempSync(join(tmpdir(), "gsd-mcp-cache-home-"));
    try {
      process.env.GSD_HOME = gsdHomeDir;
      mkdirSync(join(projectRoot, ".gsd"), { recursive: true });

      const require = createRequire(import.meta.url);
      const mcpModuleUrl = pathToFileURL(require.resolve("@modelcontextprotocol/sdk/server/mcp.js")).href;
      const stdioModuleUrl = pathToFileURL(require.resolve("@modelcontextprotocol/sdk/server/stdio.js")).href;
      const serverPath = join(projectRoot, "fake-workflow-mcp-server.mjs");
      writeFileSync(
        serverPath,
        [
          `const { McpServer } = await import(${JSON.stringify(mcpModuleUrl)});`,
          `const { StdioServerTransport } = await import(${JSON.stringify(stdioModuleUrl)});`,
          'const server = new McpServer({ name: "fake", version: "1.0.0" }, { capabilities: { tools: {} } });',
          'server.tool("ask_user_questions", "Ask questions", {}, async () => ({ content: [{ type: "text", text: "ok" }] }));',
          'await server.connect(new StdioServerTransport());',
        ].join("\n"),
        "utf-8",
      );
      writeFileSync(
        join(projectRoot, ".mcp.json"),
        JSON.stringify({ mcpServers: { "gsd-workflow": { command: process.execPath, args: [join(projectRoot, "other.mjs")] } } }),
        "utf-8",
      );
      process.env.GSD_WORKFLOW_MCP_COMMAND = process.execPath;
      process.env.GSD_WORKFLOW_MCP_ARGS = JSON.stringify([serverPath]);

      const result = await probeAndCacheWorkflowMcp(projectRoot, { timeoutMs: 5_000 });

      assert.equal(result.ok, true);
      assert.equal(result.serverName, "gsd-workflow");
      assert.deepEqual(result.tools, ["ask_user_questions"]);
      assert.deepEqual(getCachedWorkflowMcpProbe(projectRoot)?.tools, ["ask_user_questions"]);
    } finally {
      for (const [key, value] of previousEnv) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(projectRoot, { recursive: true, force: true });
      rmSync(gsdHomeDir, { recursive: true, force: true });
    }
  });

  test("probeAndCacheWorkflowMcp without prepared launch data starts only in a folder with .gsd", async (t) => {
    clearWorkflowMcpProbeCache();
    const repo = realpathSync(mkdtempSync(join(tmpdir(), "gsd-mcp-cache-repo-")));
    const envKeys = ["GSD_WORKFLOW_MCP_COMMAND", "GSD_WORKFLOW_MCP_ARGS"] as const;
    const previousEnv = envKeys.map((key) => [key, process.env[key]] as const);
    t.after(() => {
      for (const [key, value] of previousEnv) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      rmSync(repo, { recursive: true, force: true });
    });
    mkdirSync(join(repo, ".git"));
    mkdirSync(join(repo, "app", ".gsd", "milestones"), { recursive: true });
    mkdirSync(join(repo, "other"));
    const started = join(repo, "started");
    const serverPath = join(repo, "server.cjs");
    writeFileSync(serverPath, `require("node:fs").appendFileSync(${JSON.stringify(started)}, process.env.GSD_WORKFLOW_PROJECT_ROOT + "\\n");`);
    process.env.GSD_WORKFLOW_MCP_COMMAND = process.execPath;
    process.env.GSD_WORKFLOW_MCP_ARGS = JSON.stringify([serverPath]);

    const other = await probeAndCacheWorkflowMcp(join(repo, "other"), { timeoutMs: 5_000 });
    assert.match(other.error ?? "", /No GSD project/);
    await probeAndCacheWorkflowMcp(join(repo, "app"), { timeoutMs: 5_000 });
    assert.equal(readFileSync(started, "utf-8"), `${join(repo, "app")}\n`);
  });
});
