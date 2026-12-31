// Project/App: gsd-pi
// File Purpose: E2E gate for the one automatic replan of a blocked task, and the stop after it (#3249).

import { describe, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import {
	artifactsFor,
	commitProjectFiles,
	createTmpProject,
	gsdAsync,
	gsdSync,
	parseJsonEvents,
	scalar,
	smokeBinaryAvailable,
	stripAnsi,
	WorkflowOutcomeProbe,
	WorkflowTranscriptBuilder,
	writeTranscript,
	type TranscriptTurn,
} from "./_shared/index.ts";

const TASK = { milestoneId: "M001", sliceId: "S01", taskId: "T01" };
const BLOCKER_SUMMARY = "The Verify command also matches a name that this plan creates";
const VERIFY = "node --test test/answer.test.js";

/** A project with one planned task, imported into the database. */
function createPlannedProject(t: TestContext, verify = VERIFY): string {
	const project = createTmpProject({
		git: true,
		files: {
			".gitignore": ".gsd/worktrees/\n.claude/\n",
			"package.json": JSON.stringify({ type: "module", scripts: { test: VERIFY } }, null, 2) + "\n",
			"src/answer.js": "export function answer() {\n\treturn \"pending\";\n}\n",
			"test/answer.test.js": [
				"import test from \"node:test\";",
				"import assert from \"node:assert/strict\";",
				"import { answer } from \"../src/answer.js\";",
				"test(\"answer returns ready\", () => assert.equal(answer(), \"ready\"));",
				"",
			].join("\n"),
		},
	});
	t.after(project.cleanup);
	commitProjectFiles(project.dir, [".gitignore", "package.json", "src/answer.js", "test/answer.test.js"], "test: seed fixture");

	const milestoneDir = join(project.dir, ".gsd", "milestones", "M001");
	const sliceDir = join(milestoneDir, "slices", "S01");
	mkdirSync(join(sliceDir, "tasks"), { recursive: true });
	writeFileSync(join(milestoneDir, "M001-CONTEXT.md"), "# M001: Blocker fixture\n\n## Purpose\nExercise the automatic replan.\n");
	writeFileSync(join(milestoneDir, "M001-ROADMAP.md"), [
		"# M001: Blocker fixture",
		"",
		"## Slices",
		"",
		"- [ ] **S01: Update answer** `risk:low` `depends:[]`",
		"  > Demo: answer() returns ready.",
		"",
	].join("\n"));
	writeFileSync(join(sliceDir, "S01-PLAN.md"), [
		"# S01: Update answer",
		"",
		"**Goal:** Make the answer implementation return ready.",
		"",
		"## Tasks",
		"",
		"- [ ] **T01: Update answer implementation** `est:5m`",
		"",
		"### T01: Update answer implementation",
		"",
		"Inputs:",
		"- `src/answer.js`",
		"",
		"Expected Output:",
		"- `src/answer.js`",
		"",
		"Verification:",
		`- \`${verify}\``,
		"",
	].join("\n"));
	// Tracked projections keep auto-start from moving .gsd/ to external state (#1364).
	commitProjectFiles(project.dir, [
		".gsd/milestones/M001/M001-CONTEXT.md",
		".gsd/milestones/M001/M001-ROADMAP.md",
		".gsd/milestones/M001/slices/S01/S01-PLAN.md",
	], "test: seed milestone projections");

	const preview = gsdSync(["headless", "recover"], { cwd: project.dir, timeoutMs: 60_000 });
	const previewHash = /re-run with --preview=(sha256:[0-9a-f]{64})/u.exec(preview.stderrClean)?.[1];
	assert.ok(previewHash, `expected a recovery preview, got:\n${preview.stderrClean.slice(0, 800)}`);
	const recover = gsdSync(["headless", "recover", `--preview=${previewHash}`], { cwd: project.dir, timeoutMs: 60_000 });
	assert.equal(recover.code, 0, recover.stderrClean.slice(0, 800));
	return project.dir;
}

/** One `/gsd auto` process. Ends it after 120 s, and always ends what it leaves: a child can outlive it. */
async function runAuto(dir: string, slug: string, turns: TranscriptTurn[]): Promise<{ code: number | null; outcome: WorkflowOutcomeProbe }> {
	const detached = process.platform !== "win32";
	const run = gsdAsync(
		["--approve", "headless", "--output-format", "stream-json", "--model", "gsd-fake-model", "--timeout", "90000", "--max-restarts", "0", "auto"],
		{ cwd: dir, env: { GSD_FAKE_LLM_TRANSCRIPT: writeTranscript(turns) } },
		{ detached },
	);
	const closed = once(run.child, "close");
	const end = () => {
		if (!detached) return run.child.kill("SIGKILL");
		try {
			process.kill(-run.child.pid!, "SIGKILL");
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
		}
	};
	let timedOut = false;
	const limit = setTimeout(() => {
		timedOut = true;
		end();
	}, 120_000);
	run.child.stdin!.end();
	const { code } = await run.done();
	clearTimeout(limit);
	end();
	await closed;
	const artifacts = artifactsFor(slug);
	artifacts.write("stdout.jsonl", run.stdout());
	artifacts.write("stderr.log", run.stderr());
	assert.ok(!timedOut, `${slug} must exit before the harness timeout. artifacts: ${artifacts.dir}`);
	return { code, outcome: new WorkflowOutcomeProbe(dir, parseJsonEvents(stripAnsi(run.stdout()))) };
}

function addBlocker(script: WorkflowTranscriptBuilder, id: string): void {
	script.addTool("gsd_task_complete", {
		...TASK,
		oneLiner: BLOCKER_SUMMARY,
		narrative: "The Verify command cannot pass as written.",
		blockerDiscovered: true,
	}, id, { lastUserText: "UNIT: Execute Task T01" });
	script.addText("Task T01 blocked.", { hasToolResultFor: "gsd_task_complete" });
}

function addReplan(script: WorkflowTranscriptBuilder): void {
	script.addTool("gsd_replan_task", {
		...TASK,
		title: "Update answer implementation",
		description: "Change `src/answer.js` so `answer()` returns `ready`.",
		estimate: "5m",
		files: ["src/answer.js"],
		verify: VERIFY,
		inputs: ["src/answer.js"],
		expectedOutput: ["src/answer.js"],
		requiredWorkflowTools: [],
		triggerReason: "The Verify command cannot pass as written.",
	}, "replan", { lastUserText: "UNIT: Replan Task T01" });
	script.addText("Task T01 replanned.", { hasToolResultFor: "gsd_replan_task" });
}

/** End the process at this model call, like a provider outage. */
function stopHere(script: WorkflowTranscriptBuilder): TranscriptTurn[] {
	const turns = script.toTurns();
	return [...turns, { turn: turns.length + 1, emit: { kind: "error_429", message: "invalid api key" } }];
}

function count(outcome: WorkflowOutcomeProbe, t: TestContext, sql: string): string | null {
	return scalar(outcome.openDb(t), sql);
}

const REPLAN_ROUTES = "SELECT COUNT(*) AS value FROM workflow_recovery_actions WHERE action = 'replan'";
const ATTEMPTS = "SELECT COUNT(*) AS value FROM workflow_execution_attempts";

describe("blocked task automatic replan e2e (fake LLM)", () => {
	const avail = smokeBinaryAvailable();
	const skip = avail.ok ? false : avail.reason;

	test("the first blocker replans and completes the task, also after a restart", { skip, timeout: 400_000 }, async (t) => {
		const dir = createPlannedProject(t);

		const blocked = new WorkflowTranscriptBuilder();
		addBlocker(blocked, "blocker-1");
		const first = await runAuto(dir, "blocker-replan-first", stopHere(blocked));
		assert.ok(
			!first.outcome.notifications.some((message) => message.includes("reported a discovered blocker")),
			`the first blocker must not stop for a person:\n${first.outcome.notifications.join("\n")}`,
		);

		const resumed = new WorkflowTranscriptBuilder();
		addReplan(resumed);
		resumed.addTool("write", { path: "src/answer.js", content: "export function answer() {\n\treturn \"ready\";\n}\n" }, "write", {
			lastUserText: "UNIT: Execute Task T01",
		});
		resumed.addTool("bash", { command: VERIFY, timeout: 30 }, "verify", { hasToolResultFor: "write" });
		resumed.addTool("gsd_task_complete", {
			...TASK,
			oneLiner: "Updated answer() to return ready.",
			narrative: "Changed the answer module and ran the replanned Verify command.",
			verification: `\`${VERIFY}\` exited 0.`,
			keyFiles: ["src/answer.js"],
			blockerDiscovered: false,
			verificationEvidence: [{ command: VERIFY, exitCode: 0, verdict: "pass", durationMs: 100 }],
		}, "complete", { hasToolResultFor: "bash" });
		resumed.addText("Task T01 complete.", { hasToolResultFor: "gsd_task_complete" });
		const second = await runAuto(dir, "blocker-replan-resumed", stopHere(resumed));

		second.outcome.assertNoToolErrors();
		assert.equal(count(second.outcome, t, REPLAN_ROUTES), "1");
		assert.equal(count(second.outcome, t, ATTEMPTS), "2");
		assert.equal(count(second.outcome, t, "SELECT status AS value FROM tasks WHERE id = 'T01'"), "complete");
	});

	test("a blocker after one failed verification still replans in the same run", { skip, timeout: 400_000 }, async (t) => {
		const dir = createPlannedProject(t, "grep -q ready src/answer.js");

		const script = new WorkflowTranscriptBuilder();
		script.addTool("gsd_task_complete", {
			...TASK,
			oneLiner: "Claimed the answer without the change.",
			narrative: "The host verification must reject this.",
			verification: "The Verify command was not run.",
			keyFiles: ["src/answer.js"],
			blockerDiscovered: false,
			verificationEvidence: [{ command: "grep -q ready src/answer.js", exitCode: 0, verdict: "pass", durationMs: 100 }],
		}, "claim", { lastUserText: "UNIT: Execute Task T01" });
		script.addText("Task T01 claimed.", { hasToolResultFor: "gsd_task_complete" });
		addBlocker(script, "blocker-1");
		addReplan(script);
		const { outcome } = await runAuto(dir, "blocker-after-retry", stopHere(script));

		assert.ok(
			!outcome.notifications.some((message) => message.includes("failed finalize twice")),
			`the replan must not count as a repeated finalize failure:\n${outcome.notifications.join("\n")}`,
		);
		assert.equal(count(outcome, t, REPLAN_ROUTES), "1");
		assert.equal(
			count(outcome, t, "SELECT COUNT(*) AS value FROM workflow_domain_events WHERE event_type = 'workflow.task.replanned'"),
			"1",
			"auto mode itself must run the replan",
		);
	});

	test("a second blocker stops for a person and does not replan again after a restart", { skip, timeout: 400_000 }, async (t) => {
		const dir = createPlannedProject(t);

		const first = new WorkflowTranscriptBuilder();
		addBlocker(first, "blocker-1");
		await runAuto(dir, "blocker-stop-first", stopHere(first));

		const second = new WorkflowTranscriptBuilder();
		addReplan(second);
		addBlocker(second, "blocker-2");
		const stopped = await runAuto(dir, "blocker-stop-second", second.toTurns());

		assert.equal(stopped.code, 10, "the second blocker must exit blocked");
		const message = stopped.outcome.notifications.find((note) => note.includes("reported a discovered blocker"));
		assert.ok(message, `expected the blocker stop, got:\n${stopped.outcome.notifications.join("\n")}`);
		assert.ok(message.includes(`Blocker: ${BLOCKER_SUMMARY}`), message);
		assert.ok(message.includes("already replanned once automatically"), message);
		const recoverId = /Run \/gsd recover (\S+) and/.exec(message)?.[1];
		assert.ok(recoverId, message);
		assert.equal(count(stopped.outcome, t, REPLAN_ROUTES), "1");

		// The printed first step: /gsd auto closes the pause and stops again. No model call is allowed.
		const again = await runAuto(dir, "blocker-stop-again", []);
		assert.equal(again.code, 10);
		assert.ok(again.outcome.notifications.some((note) => note.includes(`/gsd recover ${recoverId}`)), again.outcome.notifications.join("\n"));
		assert.equal(count(again.outcome, t, "SELECT COUNT(*) AS value FROM workflow_blockers WHERE blocker_status = 'open'"), "0");
		assert.equal(count(again.outcome, t, ATTEMPTS), "2");
	});
});
