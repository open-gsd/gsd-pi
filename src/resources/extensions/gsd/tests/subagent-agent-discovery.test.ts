import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { buildSubagentProcessArgs } from "../../subagent/launch.js";
import { discoverAgents } from "../../subagent/agents.ts";

function makeProjectRoot(t: test.TestContext): string {
	const root = mkdtempSync(join(tmpdir(), "gsd-subagent-agents-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	return root;
}

function writeAgent(root: string, configDirName: ".gsd" | ".pi", name = "ping"): string {
	const agentsDir = join(root, configDirName, "agents");
	mkdirSync(agentsDir, { recursive: true });
	writeFileSync(
		join(agentsDir, `${name}.md`),
		`---\nname: ${name}\ndescription: ${name} agent\n---\nSay hello\n`,
	);
	return agentsDir;
}

test("discoverAgents finds project agents in .gsd/agents", (t) => {
	const root = makeProjectRoot(t);
	const agentsDir = writeAgent(root, ".gsd");

	const discovery = discoverAgents(root, "project");

	assert.equal(discovery.projectAgentsDir, agentsDir);
	assert.deepEqual(discovery.agents.map((agent) => agent.name), ["ping"]);
	assert.equal(discovery.agents[0]?.source, "project");
});

test("discoverAgents falls back to legacy .pi/agents when needed", (t) => {
	const root = makeProjectRoot(t);
	const agentsDir = writeAgent(root, ".pi");

	const discovery = discoverAgents(root, "project");

	assert.equal(discovery.projectAgentsDir, agentsDir);
	assert.deepEqual(discovery.agents.map((agent) => agent.name), ["ping"]);
});

test("discoverAgents accepts tools frontmatter as a YAML list", (t) => {
	const root = makeProjectRoot(t);
	const agentsDir = join(root, ".gsd", "agents");
	mkdirSync(agentsDir, { recursive: true });
	writeFileSync(
		join(agentsDir, "reviewer.md"),
		[
			"---",
			"name: reviewer",
			"description: review agent",
			"tools:",
			"  - bash",
			"  - read",
			"---",
			"Review code",
			"",
		].join("\n"),
	);

	const discovery = discoverAgents(root, "project");

	assert.deepEqual(discovery.agents.map((agent) => agent.name), ["reviewer"]);
	assert.deepEqual(discovery.agents[0]?.tools, ["bash", "read"]);
});

test("discoverAgents still accepts comma-separated tools frontmatter", (t) => {
	const root = makeProjectRoot(t);
	const agentsDir = join(root, ".gsd", "agents");
	mkdirSync(agentsDir, { recursive: true });
	writeFileSync(
		join(agentsDir, "reviewer.md"),
		[
			"---",
			"name: reviewer",
			"description: review agent",
			"tools: bash, read",
			"---",
			"Review code",
			"",
		].join("\n"),
	);

	const discovery = discoverAgents(root, "project");

	assert.deepEqual(discovery.agents[0]?.tools, ["bash", "read"]);
});

test("empty tool lists survive discovery and launch, omitted lists keep defaults", (t) => {
	const root = makeProjectRoot(t);
	const dir = writeAgent(root, ".gsd", "default");
	for (const [name, tools] of [["empty", "[]"], ["blank", '""'], ["bare", ""]]) {
		writeFileSync(join(dir, name + ".md"), `---\nname: ${name}\ndescription: example\ntools: ${tools}\n---\n`);
	}
	const { agents } = discoverAgents(root, "project");
	assert.equal(agents.length, 4);
	for (const agent of agents) {
		const args = buildSubagentProcessArgs(agent, "hello", null);
		if (agent.name === "default") assert.ok(!args.includes("--tools"));
		else assert.deepEqual(args.slice(-3), ["--tools", "", "Task: hello"]);
	}
});

test("bundled research agents can carry out project and parallel slice research", (t) => {
	const root = makeProjectRoot(t);
	cpSync("src/resources/agents", join(root, ".gsd", "agents"), { recursive: true });
	const { agents } = discoverAgents(root, "project");
	const lists = Object.fromEntries(agents.filter(a => a.tools).map(a => [a.name, a.tools?.sort()]));
	assert.deepEqual(lists, {
		scout: ["read", "grep", "find", "ls", "bash", "write", "search-the-web", "fetch_page",
			"resolve_library", "get_library_docs", "gsd_summary_save", "memory_query"].sort(),
		researcher: ["search-the-web", "fetch_page", "bash", "capture_thought", "memory_query", "gsd_graph"].sort(),
	});
});
