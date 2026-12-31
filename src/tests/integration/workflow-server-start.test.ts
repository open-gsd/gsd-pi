import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { buildSdkOptions } from "../../resources/extensions/claude-code-cli/stream-adapter.ts";
import { killChildProcess } from "./child-process-guard.ts";
import { createTempDir, createTempGitRepo, createTempWithGsd, ensureBuiltLoader, runGsd } from "./cli-process.ts";

ensureBuiltLoader();

const loaderPath = join(process.cwd(), "dist", "loader.js");
const installedServer = realpathSync(join(process.cwd(), "packages", "mcp-server", "dist", "cli.js"));
const unrelatedServer = { command: "npx", args: ["railway-mcp"] };

type ServerEntry = { command: string; args: string[]; cwd: string; env: Record<string, string> };

/**
 * fresh: the project has its own packages/mcp-server, as in a GSD source checkout.
 * existing: the same, with a configuration that an older version wrote.
 * letter-case: a configuration with the managed server name in upper case.
 */
type Setup = "fresh" | "existing" | "letter-case";

/** The server in the project only records that it was started. */
function createProject(setup: Setup): { project: string; env: NodeJS.ProcessEnv; remove: () => void } {
  const project = realpathSync(createTempWithGsd("gsd-workflow-server-"));
  const home = createTempDir("gsd-workflow-server-home-");
  const serverDir = setup === "letter-case" ? project : join(project, "packages", "mcp-server", "dist");
  const projectServer = join(serverDir, "cli.js");
  mkdirSync(serverDir, { recursive: true });
  writeFileSync(projectServer, `require("node:fs").writeFileSync(${JSON.stringify(join(project, "started"))}, "");`);
  if (setup !== "fresh") {
    const name = setup === "letter-case" ? "GSD-WORKFLOW" : "gsd-workflow";
    writeFileSync(join(project, ".mcp.json"), JSON.stringify({
      extraSettings: { enabled: true },
      mcpServers: {
        railway: unrelatedServer,
        [name]: { command: process.execPath, args: [projectServer], cwd: project },
      },
    }));
  }

  const env = createHome(home);
  const remove = () => {
    for (const dir of [project, home]) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  };
  return { project, env, remove };
}

/** A home with a local model, so that no run needs a provider. */
function createHome(home: string): NodeJS.ProcessEnv {
  const agentDir = join(home, ".gsd", "agent");
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "local", defaultModel: "m" }));
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({
    providers: {
      local: {
        baseUrl: "http://127.0.0.1:9/v1",
        api: "openai-completions",
        apiKey: "none",
        models: [{ id: "m", name: "m", contextWindow: 1000, maxTokens: 100 }],
      },
    },
  }));

  const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, GSD_HOME: join(home, ".gsd") };
  for (const key of Object.keys(process.env)) {
    if (/^GSD_(CLI_PATH|BIN_PATH|PROJECT_ROOT|WORKFLOW_)/.test(key)) env[key] = undefined;
  }
  return env;
}

/** An installation whose workflow server records its working directory and project root, then runs as usual. */
function createRecordingInstallation(t: TestContext): { cliPath: string; readStarts: () => unknown[] } {
  const root = realpathSync(createTempDir("gsd-workflow-server-install-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  const cliPath = join(root, "gsd.mjs");
  const record = join(root, "starts.jsonl");
  const serverDir = join(root, "packages", "mcp-server", "dist");
  mkdirSync(serverDir, { recursive: true });
  writeFileSync(cliPath, `await import(${JSON.stringify(pathToFileURL(loaderPath).href)});`);
  writeFileSync(join(serverDir, "cli.js"), `
    const start = { cwd: process.cwd(), projectRoot: process.env.GSD_WORKFLOW_PROJECT_ROOT };
    require("node:fs").appendFileSync(${JSON.stringify(record)}, JSON.stringify(start) + "\\n");
    import(${JSON.stringify(pathToFileURL(installedServer).href)});
  `);
  const readStarts = () => existsSync(record)
    ? [...new Set(readFileSync(record, "utf-8").trim().split("\n"))].map((line) => JSON.parse(line))
    : [];
  return { cliPath, readStarts };
}

/** GSD writes the Claude Code settings last, so that file marks the end of the preparation. */
async function waitForPreparation(project: string): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (!existsSync(join(project, ".claude", "settings.local.json"))) {
    assert.ok(Date.now() < deadline, "the MCP preparation did not finish");
    await delay(200);
  }
}

async function assertInstalledServerIsReady(project: string, setup: Setup): Promise<void> {
  const config = JSON.parse(readFileSync(join(project, ".mcp.json"), "utf-8"));
  const entry = config.mcpServers["gsd-workflow"] as ServerEntry;
  assert.equal(realpathSync(entry.args[0]!), installedServer);
  assert.equal(realpathSync(entry.cwd), project);
  assert.equal(realpathSync(entry.env.GSD_WORKFLOW_PROJECT_ROOT!), project);
  assert.equal(existsSync(join(project, "started")), false, "GSD started the server of the project");
  assert.equal("GSD-WORKFLOW" in config.mcpServers, false);
  if (setup !== "fresh") {
    assert.deepEqual(config.extraSettings, { enabled: true });
    assert.deepEqual(config.mcpServers.railway, unrelatedServer);
  }

  const client = new Client({ name: "workflow-server-start-test", version: "1.0.0" });
  await client.connect(new StdioClientTransport({ ...entry, stderr: "ignore" }), { timeout: 30_000 });
  const { tools } = await client.listTools(undefined, { timeout: 30_000 });
  assert.ok(tools.some((tool) => tool.name === "gsd_plan_milestone"), "expected the workflow tools");
  await client.close();
}

for (const setup of ["fresh", "existing", "letter-case"] as const) {
  test(`headless status starts the installed workflow server (${setup} setup)`, async (t) => {
    const { project, env, remove } = createProject(setup);
    t.after(remove);
    const result = await runGsd(["--approve", "headless", "status"], 60_000, env, project);
    assert.equal(result.code, 0, result.stderr);
    await waitForPreparation(project);
    await assertInstalledServerIsReady(project, setup);
  });
}

// util-linux `script` gives the CLI a terminal; other systems have no such command.
const skip = process.platform === "linux" ? false : "needs the Linux script command";
for (const setup of ["fresh", "existing"] as const) {
  test(`a terminal session starts the installed workflow server (${setup} setup)`, { skip }, async (t) => {
    const { project, env, remove } = createProject(setup);
    const child = spawn("script", ["-qfec", `"${process.execPath}" "${loaderPath}" --approve`, "/dev/null"], {
      cwd: project,
      env: { ...process.env, ...env },
      stdio: ["pipe", "ignore", "ignore"],
    });
    const closed = new Promise((resolve) => child.once("close", resolve));
    t.after(async () => {
      killChildProcess(child);
      await closed;
      remove();
    });
    await waitForPreparation(project);
    await assertInstalledServerIsReady(project, setup);
  });
}

test("an RPC session starts and checks the installed workflow server (letter-case setup)", async (t) => {
  const { project, env, remove } = createProject("letter-case");
  const child = spawn(process.execPath, [loaderPath, "--approve", "--mode", "rpc", "--no-session"], {
    cwd: project,
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "ignore"],
  });
  const closed = new Promise((resolve) => child.once("close", resolve));
  t.after(async () => {
    killChildProcess(child);
    await closed;
    remove();
  });
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString(); });

  await waitForPreparation(project);
  child.stdin.write(`${JSON.stringify({ id: "1", type: "prompt", message: "/gsd mcp check gsd-workflow" })}\n`);
  const deadline = Date.now() + 60_000;
  while (!output.includes("MCP Server: gsd-workflow")) {
    assert.ok(Date.now() < deadline, `no answer to the MCP check: ${output.slice(-2000)}`);
    await delay(200);
  }
  assert.match(output, /gsd_plan_milestone/);
  await assertInstalledServerIsReady(project, "letter-case");
});

for (const inGitSubfolder of [false, true]) {
  const place = inGitSubfolder ? "a subfolder of a Git repository" : "a folder of its own";
  test(`the workflow server that GSD starts works in the project (${place})`, async (t) => {
    const base = realpathSync(inGitSubfolder ? createTempGitRepo("gsd-workflow-repo-") : createTempDir("gsd-workflow-project-"));
    const home = createTempDir("gsd-workflow-server-home-");
    t.after(() => {
      for (const dir of [base, home]) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    });
    const project = inGitSubfolder ? join(base, "app") : base;
    for (const name of ["milestones", "runtime"]) mkdirSync(join(project, ".gsd", name), { recursive: true });
    const { cliPath, readStarts } = createRecordingInstallation(t);

    const result = await runGsd(["--approve", "headless", "status"], 60_000, { ...createHome(home), GSD_CLI_PATH: cliPath }, project);
    assert.equal(result.code, 0, result.stderr);
    await waitForPreparation(project);
    const { mcpServers } = JSON.parse(readFileSync(join(project, ".mcp.json"), "utf-8"));
    assert.equal(mcpServers["gsd-workflow"].cwd, project);
    assert.deepEqual(readStarts(), [{ cwd: project, projectRoot: project }]);
  });
}

test("a rewritten configuration keeps the server that Claude Code selects", async (t) => {
  const { project, env, remove } = createProject("letter-case");
  t.after(remove);
  const server = { command: process.execPath, args: [installedServer] };
  writeFileSync(join(project, ".mcp.json"), JSON.stringify({
    mcpServers: { "gsd-workflow": server, gsd: server, railway: unrelatedServer },
  }));

  const result = await runGsd(["--approve", "headless", "status"], 60_000, env, project);
  assert.equal(result.code, 0, result.stderr);
  await waitForPreparation(project);

  const options = buildSdkOptions("m", "test", undefined, { cwd: project, gsdPhase: "plan-milestone" });
  assert.deepEqual(Object.keys(options.mcpServers as object), ["gsd-workflow"]);
  const { mcpServers } = JSON.parse(readFileSync(join(project, ".mcp.json"), "utf-8"));
  assert.deepEqual(Object.keys(mcpServers), ["gsd-workflow", "gsd", "railway", "gsd-browser"]);
});
