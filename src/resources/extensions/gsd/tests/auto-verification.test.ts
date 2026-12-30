import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ToolDefinition } from "@gsd/pi-coding-agent";
import { registerBgShellTool } from "../../bg-shell/bg-shell-tool.ts";
import { pendingAlerts, processes, setPendingAlerts } from "../../bg-shell/process-manager.ts";
import { formatPostUnitStatusCard } from "../auto-status-message.ts";
import { waitForCondition } from "./test-helpers.ts";
import {
	_resolveVerificationTimeoutMsForTest,
	_routeHostTechnicalFailureForTest,
	runPostUnitVerification,
} from "../auto-verification.ts";
import { AutoSession } from "../auto/session.ts";
import type { RecordTaskTechnicalVerdictInput } from "../task-verification-domain-operation.ts";
import type { RuntimeError } from "../types.ts";
import { DEFAULT_COMMAND_TIMEOUT_MS } from "../constants.ts";
import { closeDatabase, insertMilestone, insertSlice, insertTask, openDatabase } from "../gsd-db.ts";
import { describeHostVerificationRationale } from "../verification-verdict.ts";
import { cleanup, makeTempRepo } from "./test-utils.ts";
import { usedUnitBudget, useUnitBudget } from "./helpers/unit-budgets.ts";

function createVerificationContext(currentUnit: { type: string; id: string } | null) {
	return {
		s: {
			currentUnit,
		},
		ctx: {
			ui: {
				notify() {
					throw new Error("notify should not be called for pass-through units");
				},
			},
		},
		pi: {},
	};
}

test("post-unit verification continues when no host-owned verification is needed", async () => {
	let paused = false;
	const pauseAuto = async () => {
		paused = true;
	};

	assert.equal(await runPostUnitVerification(createVerificationContext(null) as never, pauseAuto), "continue");
	assert.equal(
		await runPostUnitVerification(
			createVerificationContext({ type: "plan-slice", id: "M001-S001" }) as never,
			pauseAuto,
		),
		"continue",
	);
	assert.equal(paused, false);
});

test("missing host command pauses without recording an auto-fix retry (#1943)", async (t) => {
	// The gate reads the Task row from the DB and refuses to run without one.
	openDatabase(":memory:");
	t.after(() => closeDatabase());
	let paused = false;
	let recordedVerdict = false;
	let routedFailure = false;
	const session = {
		basePath: process.cwd(),
		canonicalProjectRoot: process.cwd(),
		currentUnit: { type: "execute-task", id: "M001/S01/T01" },
		lastTaskRecoveryAbortId: null,
		pendingVerificationRetry: { unitId: "stale", failureContext: "stale", attempt: 1 },
		unclaimedUnitBudgets: new Map<string, number>(),
	};
	useUnitBudget(session, "execute-task", "M001/S01/T01", 1);
	const result = await runPostUnitVerification({
		s: session,
		ctx: { ui: { notify() {} } },
		pi: {},
		taskAuthority: {
			readLatestTaskAttempt: () => ({
				attemptId: "attempt-1",
				resultId: "result-1",
				state: "settled",
				outcome: "succeeded",
				nextStage: "verify",
			}),
			readTaskTechnicalVerdict: () => null,
			recordTaskTechnicalVerdict: () => {
				recordedVerdict = true;
				throw new Error("must not record a requirement verdict");
			},
			invalidateTaskTechnicalPass: () => { throw new Error("must not invalidate"); },
			routeTaskFailure: () => {
				routedFailure = true;
				throw new Error("must not enter auto-fix recovery");
			},
		},
		runVerificationGate: () => ({
			passed: false,
			checks: [{
				command: "grep -q expected app.css",
				exitCode: 1,
				stdout: "",
				stderr: "'grep' is not recognized as an internal or external command",
				durationMs: 10,
				failureClass: "command-not-found",
			}],
			discoverySource: "task-plan",
			timestamp: Date.now(),
		}),
	} as never, async () => {
		paused = true;
	});

	assert.equal(result, "pause");
	assert.equal(paused, true);
	assert.equal(recordedVerdict, false);
	assert.equal(routedFailure, false);
	assert.equal(usedUnitBudget(session, "execute-task", "M001/S01/T01"), 0);
	assert.equal(session.pendingVerificationRetry, null);
});

test("built-in verification retries a replayed authorized abort", () => {
	const outcome = _routeHostTechnicalFailureForTest({
		routeTaskFailure: () => ({
			action: "abort",
			status: "replayed",
			resumeAuthorized: true,
		}),
	} as never, {
		attemptId: "attempt-1",
		resultId: "result-1",
	} as never, {
		verdictId: "verdict-1",
		evidenceId: "evidence-1",
		verdict: "fail",
	});

	assert.equal(outcome, "retry");
});

test("terminal abort surfaces its recoveryActionId to the caller (#1593)", () => {
	const surfaced: string[] = [];
	const outcome = _routeHostTechnicalFailureForTest({
		routeTaskFailure: () => ({
			action: "abort",
			status: "applied",
			resumeAuthorized: false,
			recoveryActionId: "8f1d0c2e-6a44-4b19-9e77-2c3d5f0a1b62",
		}),
	} as never, {
		attemptId: "attempt-1",
		resultId: "result-1",
	} as never, {
		verdictId: "verdict-1",
		evidenceId: "evidence-1",
		verdict: "fail",
	}, "verification-failed", (id) => surfaced.push(id));

	assert.equal(outcome, "abort");
	assert.deepEqual(surfaced, ["8f1d0c2e-6a44-4b19-9e77-2c3d5f0a1b62"]);
});

test("a replayed authorized abort does not surface a recoveryActionId (#1593)", () => {
	const surfaced: string[] = [];
	const outcome = _routeHostTechnicalFailureForTest({
		routeTaskFailure: () => ({
			action: "abort",
			status: "replayed",
			resumeAuthorized: true,
			recoveryActionId: "8f1d0c2e-6a44-4b19-9e77-2c3d5f0a1b62",
		}),
	} as never, {
		attemptId: "attempt-1",
		resultId: "result-1",
	} as never, {
		verdictId: "verdict-1",
		evidenceId: "evidence-1",
		verdict: "fail",
	}, "verification-failed", (id) => surfaced.push(id));

	assert.equal(outcome, "retry");
	assert.deepEqual(surfaced, []);
});

test("routed fail rationale names the check, observed vs expected, and evidence (#1747)", () => {
	let routedRationale = "";
	_routeHostTechnicalFailureForTest({
		routeTaskFailure: (input: { rationale: string }) => {
			routedRationale = input.rationale;
			return { action: "retry", status: "applied", resumeAuthorized: false };
		},
	} as never, {
		attemptId: "attempt-1",
		resultId: "result-1",
	} as never, {
		verdictId: "verdict-1",
		evidenceId: "evidence-1",
		verdict: "fail",
		rationale: describeHostVerificationRationale({
			verdict: "fail",
			checkName: "just check-ci",
			observed: "timeout after 120000ms (exit 124)",
			expected: "exit 0 / pass",
			evidenceRef: "db://host-verification/attempt-1 (verdict verdict-1)",
			nextAction: "Raise verification_timeout_ms if this command is expected to run longer.",
		}),
	});
	assert.match(routedRationale, /just check-ci/);
	assert.match(routedRationale, /timeout after 120000ms/);
	assert.match(routedRationale, /exit 0 \/ pass/);
	assert.match(routedRationale, /evidence-1|verdict-1/);
	assert.doesNotMatch(routedRationale, /Route built-in host verification through the durable recovery policy/);
	assert.doesNotMatch(routedRationale, /Built-in host verification did not pass/);
});

test("inconclusive rationale states what would make it conclusive (#1747)", () => {
	const rationale = describeHostVerificationRationale({
		verdict: "inconclusive",
		checkName: "gsd-source-integrity",
		observed: "current source sha256:bbb",
		expected: "stored passing source sha256:aaa",
		evidenceRef: "db://host-verification/attempt-1/source-drift",
		nextAction: "To become conclusive, re-run host verification against the current source, or restore the stored revision.",
	});
	assert.match(rationale, /inconclusive/);
	assert.match(rationale, /gsd-source-integrity/);
	assert.match(rationale, /To become conclusive/);
});

test("verification_timeout_ms unset stays 120s; set value is enforced (#1759)", () => {
	assert.equal(_resolveVerificationTimeoutMsForTest(undefined), DEFAULT_COMMAND_TIMEOUT_MS);
	assert.equal(_resolveVerificationTimeoutMsForTest({}), DEFAULT_COMMAND_TIMEOUT_MS);
	assert.equal(_resolveVerificationTimeoutMsForTest({ verification_timeout_ms: 2500 }), 2500);
});

test("blocker-discovered completion pauses with the blocker surfaced instead of throwing (#2148)", async () => {
	let paused = false;
	let pauseMessage: string | undefined;
	const session = {
		basePath: process.cwd(),
		canonicalProjectRoot: process.cwd(),
		currentUnit: { type: "execute-task", id: "M001/S01/T01" },
		lastTaskRecoveryAbortId: null,
		pendingVerificationRetry: null,
		unclaimedUnitBudgets: new Map<string, number>(),
	};
	const result = await runPostUnitVerification({
		s: session,
		ctx: { ui: { notify() {} } },
		pi: {},
		taskAuthority: {
			readLatestTaskAttempt: () => ({
				attemptId: "attempt-1",
				resultId: "result-1",
				resultFailureClass: "blocker-discovered",
				resultSummary: "Plan requires gsd_requirement_* tools outside this unit's surface",
				state: "settled",
				outcome: "failed",
				nextStage: "route",
			}),
			readTaskTechnicalVerdict: () => {
				throw new Error("must not read host verdicts for a blocker attempt");
			},
			recordTaskTechnicalVerdict: () => {
				throw new Error("must not record verdicts for a blocker attempt");
			},
			invalidateTaskTechnicalPass: () => {
				throw new Error("must not invalidate for a blocker attempt");
			},
			routeTaskFailure: () => {
				throw new Error("must not reroute a blocker attempt through task recovery");
			},
		},
	} as never, async (_ctx, _pi, _blockerKind, errorContext) => {
		paused = true;
		pauseMessage = errorContext?.message;
	});

	assert.equal(result, "pause");
	assert.equal(paused, true);
	assert.match(
		pauseMessage ?? "",
		/discovered blocker/,
		`pause must name the discovered blocker, got: ${pauseMessage}`,
	);
	assert.match(
		pauseMessage ?? "",
		/Plan requires gsd_requirement_\* tools outside this unit's surface/,
		`pause must surface the blocker description, got: ${pauseMessage}`,
	);
	assert.match(
		pauseMessage ?? "",
		/\/gsd auto/,
		`pause must carry the resume instruction, got: ${pauseMessage}`,
	);
	assert.equal(session.lastTaskRecoveryAbortId, null, "a blocker pause is not a recovery abort");
});

test("non-blocker failed attempt still throws at the verify gate (#2148)", async () => {
	const result = runPostUnitVerification({
		s: {
			basePath: process.cwd(),
			canonicalProjectRoot: process.cwd(),
			currentUnit: { type: "execute-task", id: "M001/S01/T01" },
			lastTaskRecoveryAbortId: null,
			pendingVerificationRetry: null,
			unclaimedUnitBudgets: new Map<string, number>(),
		},
		ctx: { ui: { notify() {} } },
		pi: {},
		taskAuthority: {
			readLatestTaskAttempt: () => ({
				attemptId: "attempt-1",
				resultId: "result-1",
				resultFailureClass: "executor-result-failed",
				state: "settled",
				outcome: "failed",
				nextStage: "route",
			}),
		},
	} as never, async () => {});

	await assert.rejects(
		result,
		/Host verification requires the latest succeeded canonical Attempt at the verify stage/,
	);
});

function runtimeTestRepo(t: TestContext) {
	const basePath = makeTempRepo("gsd-verify-runtime-");
	t.after(() => cleanup(basePath));
	openDatabase(":memory:");
	t.after(() => closeDatabase());
	return basePath;
}

async function verifyWithRuntimeErrors(t: TestContext, basePath: string, runtimeErrors?: RuntimeError[]) {
	const s = new AutoSession();
	s.basePath = basePath;
	s.currentUnit = { type: "execute-task", id: "M001/S01/T01", startedAt: Date.now() };
	const notices: string[] = [];
	const stderr: string[] = [];
	t.mock.method(process.stderr, "write", (chunk: string) => { stderr.push(chunk); return true; });
	const record = t.mock.fn((_input: RecordTaskTechnicalVerdictInput) => ({
		verdictId: "verdict-1", evidenceId: "evidence-1",
	}));
	const outcome = await runPostUnitVerification({
		s,
		ctx: { ui: { notify: (message: string) => notices.push(message) } },
		pi: {},
		taskAuthority: {
			readLatestTaskAttempt: () => ({
				attemptId: "attempt-1", resultId: "result-1", state: "settled", outcome: "succeeded", nextStage: "verify",
			}),
			readTaskTechnicalVerdict: () => null,
			recordTaskTechnicalVerdict: record,
			routeTaskFailure: () => ({ action: "remediate", status: "applied", recoveryActionId: "ra-1" }),
		},
		runVerificationGate: runtimeErrors ? () => ({
			passed: false,
			checks: [{ command: "npm test", exitCode: 0, stdout: "", stderr: "", durationMs: 1 }],
			runtimeErrors,
			discoverySource: "task-plan",
			timestamp: Date.now(),
		}) : undefined,
	} as never, async () => assert.fail("should retry"));

	assert.equal(outcome, "retry");
	assert.equal(s.pendingVerificationRetry?.attempt, 1);
	const input = record.mock.calls[0].arguments[0];
	assert.equal(input.verdict, "fail");
	return { notices, stderr, input };
}

test("a blocking runtime error fails verification even when the command passed", async (t) => {
	const { notices, stderr, input } = await verifyWithRuntimeErrors(t, runtimeTestRepo(t), [
		{ source: "browser", severity: "warning", blocking: false, message: "deprecated API" },
		{ source: "bg-shell", severity: "crash", blocking: true, message: "[pre\x1b[2Jview] exitCode=23 errors: port\n\tbusy\x07" },
	]);
	for (const marker of ["FAILED —", "auto-fix attempt 1/2"]) {
		await t.test(`the ${marker} notice names the job and its error`, () => {
			const notice = notices.find((message) => message.includes(marker)) ?? "";
			assert.match(notice, /\[preview\] exitCode=23 errors: port busy/);
			assert.doesNotMatch(notice, /deprecated API|\x1b\[2J|\x07/);
		});
	}
	await t.test("stderr also shows the runtime error on one safe line", () => {
		assert.match(stderr.join(""), /\[preview\] exitCode=23 errors: port busy\n/);
	});
	await t.test("host evidence has no failing exit code for a passing command", () => {
		assert.equal(Object.hasOwn(input.evidence, "exitCode"), false);
		assert.deepEqual(input.evidence.environment.checks, [
			{ command: "npm test", exitCode: 0, durationMs: 1, verdict: "pass" },
		]);
	});
});

const red = String.fromCharCode(27) + "[31m";
const reset = String.fromCharCode(27) + "[0m";
for (const [style, line] of [
	["whole line colored", `${red}Error: port busy${reset}`],
	["message colored", `Error: ${red}port busy${reset}`],
	["plain", "Error: port busy"],
]) {
	test(`verification notices include stderr from a crashed bg_shell job (${style})`, async (t) => {
		const cwd = runtimeTestRepo(t);
		writeFileSync(join(cwd, "preview.cjs"), `console.error(${JSON.stringify(line)}); process.exitCode = 23;`);
		const registerTool = t.mock.fn((_tool: ToolDefinition) => {});
		registerBgShellTool({ registerTool } as never, { latestCtx: null, refreshWidget() {} });
		const tool = registerTool.mock.calls[0].arguments[0];
		const alerts = [...pendingAlerts];
		t.after(() => setPendingAlerts(alerts));
		const result = await tool.execute("start-preview", {
			action: "start", command: "node preview.cjs", label: "preview",
		}, undefined, undefined, { cwd, sessionManager: { getSessionFile: () => null } } as never);
		const job = processes.get((result.details as { process: { id: string } }).process.id);
		assert.ok(job);
		t.after(() => {
			if (job.alive) job.proc.kill();
			processes.delete(job.id);
		});
		await waitForCondition(() => !job.alive && job.proc.stderr?.readableEnded, { timeoutMs: 10_000 });
		assert.equal(job.exitCode, 23);

		insertMilestone({ id: "M001" });
		insertSlice({ id: "S01", milestoneId: "M001" });
		insertTask({ id: "T01", sliceId: "S01", milestoneId: "M001", planning: { verify: "node --version" } });
		const { notices, input } = await verifyWithRuntimeErrors(t, cwd);
		assert.equal(input.evidence.commandOrTool, "node --version");
		assert.equal(input.evidence.exitCode, undefined);
		const reason = "[bg-shell] crash: [preview] exitCode=23 errors: Error: port busy";
		assert.deepEqual(notices, [
			formatPostUnitStatusCard("✕ Verification Gate", `FAILED — ${reason}`),
			`Verification failed (${reason}) — auto-fix attempt 1/2`,
		]);
		assert.deepEqual(job.recentErrors, [line]);
	});
}

test("the gate card and retry notice summarize a flood of blocking runtime errors", async (t) => {
	const errors: RuntimeError[] = Array.from({ length: 1000 }, (_, i) => ({
		source: "browser",
		severity: "crash",
		blocking: true,
		message: `Unhandled error ${i + 1}: ${"x".repeat(200)}`,
	}));
	const { notices } = await verifyWithRuntimeErrors(t, runtimeTestRepo(t), errors);
	for (const marker of ["FAILED —", "auto-fix attempt 1/2"]) {
		const notice = notices.find((message) => message.includes(marker)) ?? "";
		assert.ok(notice.length < 900, `${marker} notice was ${notice.length} characters`);
		assert.deepEqual(notice.match(/Unhandled error \d+/g), ["Unhandled error 1", "Unhandled error 2", "Unhandled error 3"]);
		assert.match(notice, /and 997 more/);
	}
});

test("identical gate failures count 1/2, then 2/2, then exhaust into a durable abort (#1971)", async (t) => {
	const basePath = makeTempRepo("gsd-auto-fix-retry-bound-");
	t.after(() => cleanup(basePath));
	openDatabase(":memory:");
	t.after(() => closeDatabase());
	const notifications: string[] = [];
	let routeCalls = 0;
	let recordedExitCode: number | undefined;
	let attemptNumber = 0;
	let paused = false;
	const session = {
		basePath,
		canonicalProjectRoot: basePath,
		currentUnit: { type: "execute-task", id: "M001/S01/T01" },
		lastTaskRecoveryAbortId: null as string | null,
		pendingVerificationRetry: null as { unitId: string } | null,
		unclaimedUnitBudgets: new Map<string, number>(),
	};
	const taskAuthority = {
		readLatestTaskAttempt: () => ({
			// Every gsd_task_complete creates a NEW Attempt; the retry bound must
			// be per unit + failure, not per attemptId.
			attemptId: `attempt-${attemptNumber}`,
			resultId: `result-${attemptNumber}`,
			state: "settled",
			outcome: "succeeded",
			nextStage: "verify",
		}),
		readTaskTechnicalVerdict: () => null,
		recordTaskTechnicalVerdict: (input: RecordTaskTechnicalVerdictInput) => {
			recordedExitCode = input.evidence.exitCode;
			return { verdictId: `verdict-${attemptNumber}`, evidenceId: `evidence-${attemptNumber}` };
		},
		invalidateTaskTechnicalPass: () => { throw new Error("must not invalidate"); },
		routeTaskFailure: () => {
			routeCalls++;
			// Mirrors the durable remediation budget (recovery-policy.ts:
			// verification-failed → remediate, maxUses 2, per task + fingerprint).
			if (routeCalls <= 2) {
				return { action: "remediate", status: "applied", recoveryActionId: `ra-${routeCalls}` };
			}
			return { action: "abort", status: "applied", resumeAuthorized: false, recoveryActionId: "ra-3" };
		},
	};
	const runGate = async () => runPostUnitVerification({
		s: session,
		ctx: { ui: { notify: (message: string) => notifications.push(message) } },
		pi: {},
		taskAuthority,
		runVerificationGate: () => ({
			passed: false,
			checks: [{
				command: "npm test",
				exitCode: 7,
				stdout: "",
				stderr: "Cannot find module './later-task-module'",
				durationMs: 10,
			}],
			discoverySource: "task-plan",
			timestamp: Date.now(),
		}),
	} as never, async () => {
		paused = true;
	});

	attemptNumber = 1;
	assert.equal(await runGate(), "retry");
	assert.equal(recordedExitCode, 7);
	assert.ok(notifications.some((message) => message.includes("FAILED — npm test")));
	assert.ok(notifications.some((message) => message.includes("Verification failed (npm test)")));
	assert.ok(
		notifications.some((message) => message.includes("auto-fix attempt 1/")),
		`first failure must announce attempt 1, got: ${JSON.stringify(notifications)}`,
	);
	// The auto-loop consumes the pending retry when it re-dispatches the unit.
	session.pendingVerificationRetry = null;

	attemptNumber = 2;
	assert.equal(await runGate(), "retry");
	assert.ok(
		notifications.some((message) => message.includes("auto-fix attempt 2/")),
		`second identical failure must announce attempt 2, not reset to 1 (got: ${JSON.stringify(notifications)})`,
	);
	session.pendingVerificationRetry = null;

	attemptNumber = 3;
	assert.equal(await runGate(), "abort", "the exhausted durable budget must surface as abort");
	assert.equal(session.lastTaskRecoveryAbortId, "ra-3");
	assert.equal(usedUnitBudget(session, "execute-task", "M001/S01/T01"), 0, "abort clears the per-unit retry counter");
	assert.equal(paused, false, "the gate defers the pause to the finalize abort path");
});

test("host verification resolves project preferences from the session basePath (#2833)", async (t) => {
	const base = makeTempRepo("gsd-verify-basepath-");
	mkdirSync(join(base, ".gsd"), { recursive: true });
	mkdirSync(join(base, "child"), { recursive: true });
	// The child repository is declared in the SESSION project's preferences.
	// The process cwd (the repo checkout running the test) declares none, so a
	// cwd-resolved preference load cannot find the target.
	writeFileSync(
		join(base, ".gsd", "PREFERENCES.md"),
		[
			"---",
			"workspace:",
			"  mode: parent",
			"  repositories:",
			"    child:",
			"      path: ./child",
			"---",
			"",
		].join("\n"),
	);
	openDatabase(join(base, ".gsd", "gsd.db"));
	insertMilestone({ id: "M001", title: "M", status: "active" });
	insertSlice({ id: "S01", milestoneId: "M001", title: "S", status: "active" });
	insertTask({
		id: "T01",
		sliceId: "S01",
		milestoneId: "M001",
		title: "Task",
		status: "active",
		planning: { targetRepositories: ["child"] },
	});

	// Isolate global preferences so machine state cannot satisfy the load:
	// a valid file at GSD_HOME wins over the legacy homedir fallback, and it
	// declares no workspace repositories.
	const prevGsdHome = process.env.GSD_HOME;
	process.env.GSD_HOME = join(base, "gsd-home");
	mkdirSync(process.env.GSD_HOME, { recursive: true });
	writeFileSync(join(process.env.GSD_HOME, "PREFERENCES.md"), "---\nversion: 1\n---\n");
	t.after(() => {
		if (prevGsdHome === undefined) delete process.env.GSD_HOME;
		else process.env.GSD_HOME = prevGsdHome;
		closeDatabase();
		cleanup(base);
	});

	const session = {
		basePath: base,
		canonicalProjectRoot: base,
		currentUnit: { type: "execute-task", id: "M001/S01/T01" },
		lastTaskRecoveryAbortId: null,
		pendingVerificationRetry: null,
		unclaimedUnitBudgets: new Map<string, number>(),
	};
	useUnitBudget(session, "execute-task", "M001/S01/T01", 1);

	let recordedVerdict = false;
	let gateCwd: string | undefined;
	const result = await runPostUnitVerification({
		s: session,
		ctx: { ui: { notify() {} } },
		pi: {},
		taskAuthority: {
			readLatestTaskAttempt: () => ({
				attemptId: "attempt-1",
				resultId: "result-1",
				state: "settled",
				outcome: "succeeded",
				nextStage: "verify",
			}),
			readTaskTechnicalVerdict: () => null,
			recordTaskTechnicalVerdict: () => {
				recordedVerdict = true;
				return { verdictId: "verdict-1", evidenceId: "evidence-1" } as never;
			},
			invalidateTaskTechnicalPass: () => { throw new Error("must not invalidate"); },
			routeTaskFailure: () => {
				throw new Error("must not route a recovery for a passed gate");
			},
		},
		runVerificationGate: (input: { cwd: string }) => {
			gateCwd = input.cwd;
			return {
				passed: true,
				checks: [{
					command: "echo ok",
					exitCode: 0,
					stdout: "",
					stderr: "",
					durationMs: 1,
				}],
				discoverySource: "preference",
				timestamp: Date.now(),
			};
		},
	} as never, async () => {});

	assert.equal(result, "continue", "declared repositories must resolve so the gate runs and passes");
	assert.equal(gateCwd, join(base, "child"), "the gate must run in the repository resolved from session basePath preferences");
	assert.equal(recordedVerdict, true, "the passing gate must be recorded as the technical verdict");
	assert.equal(session.pendingVerificationRetry, null);
});
