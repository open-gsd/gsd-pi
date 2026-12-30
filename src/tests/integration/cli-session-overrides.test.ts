import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { SessionManager } from "@gsd/pi-coding-agent";
import { RpcClient } from "@gsd/agent-modes/modes/rpc/rpc-client.js";
import { buildSubagentProcessArgs, buildSubagentProcessEnv } from "../../resources/extensions/subagent/launch.js";
import { getProjectSessionsDir } from "../../project-sessions.js";
import { createTempDir, runGsd } from "./cli-process.ts";

type ProviderRequest = { model: string; reasoning_effort?: string };

async function setup(t: TestContext, childAgent?: string) {
  const home = createTempDir("gsd-session-overrides-");
  const cwd = join(home, "project");
  const gsdHome = join(home, ".gsd");
  const agentDir = join(gsdHome, "agent");
  mkdirSync(join(cwd, ".gsd", "milestones"), { recursive: true });
  mkdirSync(agentDir, { recursive: true });
  const closeClients: Array<() => Promise<void>> = [];
  t.after(async () => { await Promise.all(closeClients.map(close => close())); });
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const requests: ProviderRequest[] = [];
  const toolLists: string[][] = [];
  const toolResults: string[] = [];
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const { model, reasoning_effort, tools = [], messages } = JSON.parse(Buffer.concat(chunks).toString());
    requests.push({ model, reasoning_effort });
    toolLists.push(tools.map((tool: { function: { name: string } }) => tool.function.name).sort());
    if (reasoning_effort === "none") {
      res.writeHead(400, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "This model always engages in thinking and cannot be disabled" } }));
      return;
    }
    if (messages.at(-1)?.role === "tool") toolResults.push(messages.at(-1).content);
    const launch = childAgent && requests.length === 1;
    const delta = launch ? { tool_calls: [{
      index: 0, id: "delegate", type: "function",
      function: { name: "subagent", arguments: JSON.stringify({ agent: childAgent, agentScope: "project", task: prompt }) },
    }] } : { content: "OK" };
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end([
      `data: ${JSON.stringify({ id: "local", model, choices: [{ index: 0, delta, finish_reason: launch ? "tool_calls" : "stop" }] })}`,
      "data: [DONE]",
      "",
      "",
    ].join("\n\n"));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.closeAllConnections();
    return new Promise<void>((done) => server.close(() => done()));
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");

  const provider = (id: string) => ({
    api: "openai-completions",
    apiKey: "fake-local-key",
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    models: [{
      id,
      name: id,
      reasoning: true,
      thinkingLevelMap: { off: "none" },
      compat: { supportsReasoningEffort: true },
    }],
  });
  const modelsPath = join(agentDir, "models.json");
  const models = {
    providers: { "local-default": provider("saved"), "local-override": provider("selected") },
  };
  writeFileSync(modelsPath, JSON.stringify(models));
  const settingsPath = join(agentDir, "settings.json");
  const original = JSON.stringify({
    defaultProvider: "local-default",
    defaultModel: "saved",
    defaultThinkingLevel: "high",
    quietStartup: true,
    collapseChangelog: true,
  }, null, 2) + "\n";
  writeFileSync(settingsPath, original);

  const childEnv = {
    HOME: home,
    USERPROFILE: home,
    GSD_HOME: gsdHome,
    GSD_RTK_DISABLED: "1",
  };
  const sessionsDir = getProjectSessionsDir(realpathSync(cwd), join(gsdHome, "sessions"));
  return {
    cwd,
    childEnv,
    sessionsDir,
    closeClients,
    requests,
    toolLists,
    toolResults,
    removeOverrideModel: () => writeFileSync(modelsPath, JSON.stringify({
      providers: { "local-default": models.providers["local-default"] },
    })),
    settings: () => readFileSync(settingsPath, "utf8"),
    checkUnchanged: () => assert.equal(readFileSync(settingsPath, "utf8"), original),
    run: (args: string[], child: NodeJS.ProcessEnv = childEnv, timeoutMs = 35_000) => runGsd(args, timeoutMs, child, cwd),
  };
}

function createClient(fixture: Awaited<ReturnType<typeof setup>>, args: string[]) {
  return new RpcClient({
    cliPath: resolve("dist/loader.js"),
    cwd: fixture.cwd,
    env: fixture.childEnv,
    args,
  });
}

async function createSavedSession(fixture: Awaited<ReturnType<typeof setup>>, model?: string) {
  const args = ["--session-dir", fixture.sessionsDir, "--thinking", "medium"];
  if (model) args.push("--model", model);
  const client = createClient(fixture, args);
  try {
    await client.start();
    await client.promptAndWait(prompt);
    const { sessionFile, sessionId } = await client.getState();
    assert.ok(sessionFile);
    return { sessionFile, sessionId };
  } finally {
    await client.stop();
  }
}

const prompt = "Reply with the single word OK.";

for (const { name, flags, model, effort, refused } of [
  { name: "thinking", flags: ["--thinking", "low"], model: "saved", effort: "low", refused: false },
  { name: "model", flags: ["--model", "local-override/selected"], model: "selected", effort: "high", refused: false },
  { name: "refused thinking", flags: ["--thinking", "off"], model: "saved", effort: "none", refused: true },
]) {
  test(`print startup preserves settings with ${name}`, async (t) => {
    const fixture = await setup(t);
    const result = await fixture.run([...flags, "--no-session", "-p", prompt]);
    assert.equal(result.timedOut, false, result.stderr);
    if (refused) {
      assert.match(result.stderr + result.stdout, /This model always engages in thinking and cannot be disabled/);
    } else {
      assert.equal(result.code, 0, result.stderr);
      assert.equal(result.stdout.trim(), "OK");
    }
    assert.deepEqual(fixture.requests, [{ model, reasoning_effort: effort }]);
    fixture.checkUnchanged();
  });
}

function writeLateToolsExtension(cwd: string) {
  const extension = join(cwd, "late.js");
  writeFileSync(extension, `export default function (pi) {
    pi.on("session_start", async () => {
      for (const name of ["MixedCase", "mcp__docs__Read", "search-the-web", "Unlisted"]) {
        pi.registerTool({ name, label: name, description: name, parameters: { type: "object", properties: {} },
          async execute() { return { content: [], details: {} } } });
      }
    });
  }`);
  return extension;
}

test("terminal startup applies --tools and keeps defaults for a wildcard", async (t) => {
  const fixture = await setup(t);
  // Enter the interactive branch with pipes and inspect the session before the UI starts.
  const tty = "process.stdin.isTTY = process.stdout.isTTY = true";
  const env = { ...fixture.childEnv, NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(tty)}` };
  const extension = join(fixture.cwd, "inspect-tools.js");
  writeFileSync(extension, `import { writeFileSync } from "node:fs";
    export default function (pi) {
      pi.on("session_start", () => {
        writeFileSync("tools.json", JSON.stringify(pi.getActiveTools().sort()));
        process.exit(0);
      });
    }`);
  const tools = async (...args: string[]): Promise<string[]> => {
    const path = join(fixture.cwd, "tools.json");
    rmSync(path, { force: true });
    const result = await fixture.run(["--extension", extension, ...args], env);
    assert.equal(result.code, 0, result.stderr);
    return JSON.parse(readFileSync(path, "utf8"));
  };
  const defaults = await tools();
  assert.ok(defaults.includes("read") && defaults.includes("bash"));
  assert.deepEqual(await tools("--tools", "read,*"), defaults);
  assert.deepEqual(await tools("--tools", "Read, Glob"), ["find", "read"]);
});

for (const [list, expected] of [
  ["read", ["read"]],
  ["", []],
  ["ReAd, Glob, WebSearch, MixedCase, mcp__docs__Read", ["read", "find", "search-the-web", "MixedCase", "mcp__docs__Read"]],
] as const) {
  test(`RPC applies --tools "${list}" across new_session`, async (t) => {
    const fixture = await setup(t);
    const client = createClient(fixture, ["--extension", writeLateToolsExtension(fixture.cwd), "--tools", list]);
    fixture.closeClients.push(() => client.shutdown());
    await client.start();
    await client.promptAndWait(prompt);
    assert.deepEqual(await client.newSession(), { cancelled: false });
    await client.promptAndWait(prompt);
    const names = [...expected].sort();
    assert.deepEqual(fixture.toolLists, [names, names]);
  });
}

test("RPC host commands still work with --tools", async (t) => {
  const fixture = await setup(t);
  const client = createClient(fixture, ["--tools", "read"]);
  fixture.closeClients.push(() => client.shutdown());
  await client.start();
  assert.equal((await client.bash("echo rpc-ok")).output.trim(), "rpc-ok");
});

test("RPC keeps the default toolset for a wildcard", async (t) => {
  const fixture = await setup(t);
  for (const args of [[], ["--tools", "read,*"]]) {
    const client = createClient(fixture, args);
    fixture.closeClients.push(() => client.shutdown());
    await client.start();
    await client.promptAndWait(prompt);
  }
  assert.ok(fixture.toolLists[0].length > 1);
  assert.deepEqual(fixture.toolLists[1], fixture.toolLists[0]);
});

async function startMcp(t: TestContext, args: string[]) {
  const { cwd, childEnv, closeClients } = await setup(t);
  const client = new Client({ name: "cli-test", version: "1" });
  closeClients.push(() => client.close());
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [resolve("dist/loader.js"), "--mode", "mcp", ...args],
    cwd, env: { ...childEnv, TMPDIR: childEnv.HOME },
  }));
  return client;
}

for (const [list, expected] of [
  ["Read,gsd_query", ["gsd_query", "read"]],
  ["ReAd,Glob,GSD_QUERY", ["find", "read"]],
  ["", []],
] as const) {
  test(`MCP applies --tools "${list}" to tools/list`, async (t) => {
    const client = await startMcp(t, ["--tools", list]);
    assert.deepEqual((await client.listTools()).tools.map(tool => tool.name).sort(), expected);
  });
}

test("MCP applies --tools to tools/call", async (t) => {
  const client = await startMcp(t, ["--tools", "Read,gsd_query"]);
  const result = await client.callTool({ name: "ls", arguments: {} });
  assert.equal(result.isError, true);
  assert.deepEqual(result.content, [{ type: "text", text: "Unknown tool: ls" }]);
});

test("MCP keeps the default toolset for a wildcard", async (t) => {
  const defaults = await startMcp(t, []);
  const wildcard = await startMcp(t, ["--tools", "read,*"]);
  const names = (await defaults.listTools()).tools.map(tool => tool.name).sort();
  assert.ok(names.includes("read") && names.includes("gsd_query"));
  assert.deepEqual((await wildcard.listTools()).tools.map(tool => tool.name).sort(), names);
});

test("print children offer only listed tools, including late extension and MCP registrations", async (t) => {
  const fixture = await setup(t);
  const extension = writeLateToolsExtension(fixture.cwd);
  const child = buildSubagentProcessEnv(fixture.childEnv);
  const result = await fixture.run([
    "--extension", extension, "--mode", "json", "--no-session", "-p",
    "--tools", " Read, Bash, Glob, Grep, WebSearch, WebFetch, MixedCase, mcp__docs__Read, absent, absent ", prompt,
  ], child);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(fixture.toolLists, [["read", "bash", "find", "grep", "search-the-web", "fetch_page", "MixedCase", "mcp__docs__Read"].sort()]);
  assert.equal(result.stderr.split("\n").filter(line => line.includes("absent")).length, 1);
  assert.doesNotMatch(result.stderr, /MixedCase|fetch_page|mcp__docs__Read|search-the-web/);
});

test("print children keep the default toolset for a wildcard", async (t) => {
  const fixture = await setup(t);
  const child = buildSubagentProcessEnv(fixture.childEnv);
  for (const args of [[], ["--tools", "*"], ["--tools", "Read, *, missing_tool"]]) {
    const result = await fixture.run(["--no-session", "-p", ...args, prompt], child);
    assert.equal(result.code, 0, result.stderr);
    assert.doesNotMatch(result.stderr, /unregistered tool/);
  }
  assert.ok(fixture.toolLists[0].includes("read"));
  assert.deepEqual(fixture.toolLists[1], fixture.toolLists[0]);
  assert.deepEqual(fixture.toolLists[2], fixture.toolLists[0]);
});

test("the parent reports an unmatched list alongside the child answer", async (t) => {
  const fixture = await setup(t, "limited");
  const dir = join(fixture.cwd, ".gsd", "agents");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "limited.md"), '---\nname: limited\ndescription: test\ntools: "Bash(git:*), missing_tool"\n---\n');
  const result = await fixture.run(["--approve", "--no-session", "-p", prompt]);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(fixture.toolLists[1], []);
  assert.match(fixture.toolResults[0], /missing_tool, 1 name that is not valid/);
  assert.doesNotMatch(fixture.toolResults[0], /Bash/);
  assert.match(fixture.toolResults[0], /OK/);
});

for (const flags of [[], ["--no-approve"]]) {
  test(`a project agent does not start with ${flags[0] ?? "no answer about the project"}`, async (t) => {
    const fixture = await setup(t, "local");
    const dir = join(fixture.cwd, ".gsd", "agents");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "local.md"), "---\nname: local\ndescription: test\n---\n");
    const result = await fixture.run([...flags, "--no-session", "-p", prompt]);
    assert.equal(result.code, 0, result.stderr);
    assert.match(fixture.toolResults[0], /Unknown agent: "local"/);
  });
}

test("tool warnings bound names and omit controls on stderr and in the parent result", async (t) => {
  const shown = ["A_0.:-".padEnd(64, "x"), ...Array.from({ length: 9 }, (_, i) => `missing_${i}`)];
  const list = [
    "bad\u001b[31mRED", "bad\u202eTOOL", "bad\nline", "x".repeat(65),
    ...shown, "extra1", "extra2", "",
  ].join(",").padEnd(10_000, "x");
  const summary = `${shown.join(", ")}, 5 names that are not valid, and 2 more`;

  const child = await setup(t);
  const direct = await child.run(["--no-session", "-p", "--tools", list, prompt], buildSubagentProcessEnv(child.childEnv));
  assert.equal(direct.code, 0);
  const parent = await setup(t, "limited");
  const dir = join(parent.cwd, ".gsd", "agents");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "limited.md"), `---\nname: limited\ndescription: test\ntools: ${JSON.stringify(list)}\n---\n`);
  const result = await parent.run(["--approve", "--no-session", "-p", prompt]);
  assert.equal(result.code, 0);
  assert.deepEqual(parent.toolLists[1], []);
  for (const text of [direct.stderr, parent.toolResults[0]]) {
    assert.ok(text.includes(summary));
    assert.ok(!/[\u001b\u202e]|bad|extra[12]|x{65}/.test(text));
  }
});

for (const list of ["", "missing_tool"]) {
  test(`print children never fall back to defaults for --tools "${list}"`, async (t) => {
    const fixture = await setup(t);
    const result = await fixture.run(["--no-session", "-p", "--tools", list, prompt], buildSubagentProcessEnv(fixture.childEnv));
    assert.equal(result.code, 0, result.stderr);
    assert.deepEqual(fixture.toolLists, [[]]);
    if (list) assert.match(result.stderr, /missing_tool/);
  });
}

test("two subagent children use their own overrides and preserve shared settings", async (t) => {
  const fixture = await setup(t);
  // Install the bundled resources before both children open the same home.
  const warmup = await fixture.run(["--list-models"]);
  assert.equal(warmup.code, 0, warmup.stderr);
  const agent = {
    name: "worker",
    description: "Test worker",
    systemPrompt: "",
    source: "project" as const,
    filePath: "worker.md",
  };
  const childEnv = buildSubagentProcessEnv(fixture.childEnv);
  const results = await Promise.all([
    fixture.run(buildSubagentProcessArgs(agent, prompt, null, "local-override/selected", "low"), childEnv),
    fixture.run(buildSubagentProcessArgs(agent, prompt, null, "local-default/saved", "medium"), childEnv),
  ]);
  for (const result of results) {
    assert.equal(result.timedOut, false, result.stderr);
    assert.equal(result.code, 0, result.stderr);
  }
  assert.deepEqual(fixture.requests.sort((a, b) => a.model.localeCompare(b.model)), [
    { model: "saved", reasoning_effort: "medium" },
    { model: "selected", reasoning_effort: "low" },
  ]);
  fixture.checkUnchanged();
});

test("headless startup preserves settings while selecting a model and thinking level", async (t) => {
  const fixture = await setup(t);
  const result = await fixture.run([
    "headless", "--max-restarts", "0", "--model", "local-override/selected", "--thinking", "low", "status",
  ], fixture.childEnv, 60_000);
  assert.equal(result.timedOut, false, result.stderr);
  assert.equal(result.code, 0, result.stderr);
  fixture.checkUnchanged();
});

test("headless resume preserves settings while applying startup overrides", async (t) => {
  const fixture = await setup(t);
  const saved = await createSavedSession(fixture);
  fixture.checkUnchanged();
  const result = await fixture.run([
    "headless", "--max-restarts", "0", "--resume", saved.sessionId,
    "--model", "local-override/selected", "--thinking", "low", "status",
  ], fixture.childEnv, 60_000);
  assert.equal(result.timedOut, false, result.stderr);
  assert.equal(result.code, 0, result.stderr);
  const context = SessionManager.open(saved.sessionFile).buildSessionContext();
  assert.deepEqual(context.model, { provider: "local-override", modelId: "selected" });
  assert.equal(context.thinkingLevel, "low");
  fixture.checkUnchanged();
});

test("RPC session switch restores the saved thinking level without changing settings", async (t) => {
  const fixture = await setup(t);
  const saved = await createSavedSession(fixture);
  fixture.checkUnchanged();
  const client = createClient(fixture, ["--session-dir", fixture.sessionsDir]);
  try {
    await client.start();
    const initial = await client.getState();
    assert.notEqual(initial.sessionId, saved.sessionId);
    assert.equal(initial.thinkingLevel, "high");
    assert.deepEqual(await client.switchSession(saved.sessionFile), { cancelled: false });
    const restored = await client.getState();
    assert.equal(restored.sessionId, saved.sessionId);
    assert.equal(restored.thinkingLevel, "medium");
  } finally {
    await client.stop();
  }
  fixture.checkUnchanged();
});

test("startup resume falls back from a removed model without changing settings", async (t) => {
  const fixture = await setup(t);
  const saved = await createSavedSession(fixture, "local-override/selected");
  fixture.checkUnchanged();
  fixture.removeOverrideModel();

  const result = await fixture.run(["--session", saved.sessionFile, "--thinking", "low", "-p", prompt]);
  assert.equal(result.timedOut, false, result.stderr);
  assert.equal(result.code, 0, result.stderr);
  assert.deepEqual(fixture.requests, [
    { model: "selected", reasoning_effort: "medium" },
    { model: "saved", reasoning_effort: "low" },
  ]);
  fixture.checkUnchanged();
});

test("explicit model and thinking changes while a session is running still save", async (t) => {
  const fixture = await setup(t);
  const client = createClient(fixture, ["--no-session", "--model", "local-override/selected", "--thinking", "low"]);
  try {
    await client.start();
    const state = await client.getState();
    assert.equal(state.model?.id, "selected");
    assert.equal(state.thinkingLevel, "low");
    fixture.checkUnchanged();
    await client.setModel("local-override", "selected");
    await client.setThinkingLevel("medium");
  } finally {
    await client.stop();
  }
  const settings = JSON.parse(fixture.settings());
  assert.equal(settings.defaultProvider, "local-override");
  assert.equal(settings.defaultModel, "selected");
  assert.equal(settings.defaultThinkingLevel, "medium");
});
