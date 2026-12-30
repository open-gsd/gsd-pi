import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { allTools } from "@gsd/pi-coding-agent/core/tools/index.js";
import { buildParallelResearchSlicesPrompt, buildResearchProjectPrompt } from "../auto-prompts.js";
import { registerSearchTool } from "../../search-the-web/tool-search.js";
import { buildSubagentProcessArgs } from "../../subagent/launch.js";
import { discoverAgents } from "../../subagent/agents.ts";
import { decideProjectTrust } from "../../../shared/project-trust.ts";

function makeProjectRoot(t: test.TestContext): string {
	const root = mkdtempSync(join(tmpdir(), "gsd-subagent-agents-"));
	t.after(() => rmSync(root, { recursive: true, force: true }));
	// GSD uses the agents of a project only when the user trusts it.
	decideProjectTrust({ folder: root, agentDir: root, flag: true });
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

for (const name of ["scout", "researcher"]) {
	test(`bundled ${name} has the tools named in its research prompts`, async (t) => {
		const root = makeProjectRoot(t);
		cpSync("src/resources/agents", join(root, ".gsd", "agents"), { recursive: true });
		const agent = discoverAgents(root, "project").agents.find(a => a.name === name);
		assert.ok(agent?.tools);
		const prompts = [agent.systemPrompt];
		const required = new Set<string>();
		if (name === "scout") {
			const project = await buildResearchProjectPrompt(root);
			const slices = await buildParallelResearchSlicesPrompt("M001", "Demo", [{ id: "S01", title: "Demo" }], root);
			// Only the quoted project tasks and the nested slice prompt go to the child.
			prompts.push(...project.split("\n").filter(line => line.startsWith(">")), slices.split("## Subagent Prompts")[1]);
			assert.match(prompts.join("\n"), /Context Mode \(research lane\)/);
			assert.match(project, /Each task writes one file/);
			required.add("write");
		}
		const prompt = prompts.join("\n");
		assert.match(prompt, /web search/i);
		for (const [, word] of prompt.matchAll(/`([\w-]+)`/g)) {
			if (word.includes("_") || allTools.some(tool => tool === word)) required.add(word);
		}
		// The web search tool supplies the page-reading instructions for both agents.
		registerSearchTool({
			registerTool(tool) {
				required.add(tool.name);
				const guidelines = tool.promptGuidelines?.join("\n") ?? "";
				for (const [, target] of guidelines.matchAll(/Use the ([\w-]+) tool/g)) required.add(target);
			},
		} as Parameters<typeof registerSearchTool>[0]);
		const listed = new Set(agent.tools);
		assert.deepEqual([...required].filter(tool => !listed.has(tool)), []);
	});
}
