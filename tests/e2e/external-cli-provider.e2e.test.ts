// Provider-owned tools must not run again in GSD or start a second prompt.
import assert from "node:assert/strict";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { answer, externalCli, removeFixture } from "./_shared/external-cli.ts";
import {
	commitProjectFiles, lastAssistantText, parseJsonEvents, scalar, toolNames, WorkflowOutcomeProbe,
} from "./_shared/index.ts";

const model = "claude-code/claude-sonnet-4-6";
const prompt = "Run the fixture";
const linux = process.platform === "linux";

for (const mode of ["text", "json", "auto"]) {
	if (mode === "auto" && !linux) continue;
	test(`Claude Code ${mode} runs each external tool once`, async t => {
		const { project, run, check } = await externalCli(t);
		let db: DatabaseSync | undefined;
		t.after(() => {
			db?.close();
			return removeFixture(t, project);
		});
		const auto = mode === "auto";
		if (auto) {
			const base = ".gsd/milestones/M001";
			project.writeFile(".gitignore", ".gsd/worktrees/\n.claude/\n");
			project.writeFile("answer.js", "export const answer = 1;\n");
			project.writeFile(`${base}/M001-CONTEXT.md`, "# M001: Fixture\n\n## Purpose\nExercise the provider.\n");
			project.writeFile(`${base}/M001-ROADMAP.md`, "# M001: Fixture\n\n## Slices\n\n- [ ] **S01: Update answer** `risk:low` `depends:[]`\n  > Demo: answer is ready.\n");
			project.writeFile(`${base}/slices/S01/S01-PLAN.md`, `# S01: Update answer

**Goal:** Update the answer.

## Tasks

- [ ] **T01: Update answer** \`est:5m\`

### T01: Update answer

Inputs:
- \`answer.js\`

Expected Output:
- \`answer.js\`

Verification:
- \`node --check answer.js\`
`);
			commitProjectFiles(project.dir, [".gitignore", "answer.js", base], "test: seed milestone");
			const preview = await run(["headless", "recover"]);
			const hash = /re-run with --preview=(sha256:[0-9a-f]{64})/.exec(preview.stderr)?.[1];
			assert.ok(hash, preview.stderr.slice(-800));
			const recovery = await run(["headless", "recover", `--preview=${hash}`]);
			assert.equal(recovery.code, 0, recovery.stderr.slice(-800));
		}

		const result = await run(auto
			? [
				"--approve", "headless", "--output-format", "stream-json", "--events", "tool_execution_end,agent_end",
				"--model", model, "--timeout", "60000", "--max-restarts", "0", "auto",
			]
			: ["--model", model, "--mode", mode, "-p", prompt], auto);
		check("Claude");
		// The harness interrupts auto after the first turn (headless cancellation).
		assert.equal(result.code, auto ? 11 : 0, result.stderr.slice(-800));
		if (mode === "text") {
			assert.equal(result.stdout.trim(), answer);
		} else {
			const events = parseJsonEvents(result.stdout);
			new WorkflowOutcomeProbe(project.dir, events).assertNoToolErrors();
			assert.deepEqual(toolNames(events), ["Bash", "gsd_decision_save"]);
			assert.equal(lastAssistantText(events), answer);
		}
		// New decisions are written to memories (ADR-013).
		db = new DatabaseSync(join(project.dir, ".gsd", "gsd.db"), { readOnly: true, timeout: 5_000 });
		assert.equal(scalar(db, `
			SELECT count(*) AS value FROM memories
			WHERE json_extract(structured_fields, '$.sourceDecisionId') IS NOT NULL
		`), "1");
	});
}

// These synthetic flat tool lines are not a full recording from a real Cursor run.
if (linux) test("Cursor Agent text consumes an already completed Bash call once", async t => {
	const { project, run, check } = await externalCli(t);
	t.after(() => removeFixture(t, project));
	const result = await run(["--approve", "--model", "cursor-agent/composer-2.5", "-p", prompt]);
	check("Cursor");
	assert.equal(result.code, 0, result.stderr.slice(-800));
	assert.equal(result.stdout.trim(), answer);
});
