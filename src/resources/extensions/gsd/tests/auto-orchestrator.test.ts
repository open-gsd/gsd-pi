// Project/App: gsd-pi
// File Purpose: Auto Orchestration module contract and ADR-015 invariant sequence tests.
//
// Phase 2 of #442 collapsed the nine adapter seams into AutoOrchestrator. These
// tests therefore drive the REAL collapsed orchestrator against real temp
// SQLite + git fixtures (fixture builder modelled on
// state-reconciliation-drift.test.ts) and inject dispatch decisions through the
// real unified rule registry (setRegistry) rather than mock adapters. Decision
// logic is asserted on observable advance() outcomes and journal events instead
// of an internal calls[] array. Dispatch-decision parity (formerly the
// createWiredDispatchAdapter tests) is asserted against the exported pure
// decideOrchestratorDispatch helper.

import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { DRIFT_REGISTRY } from "../state-reconciliation.js";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  _setPreserveProjectionChangesFnForTests,
  classifyAutoAdvanceFailure,
  createAutoOrchestrator,
  decideOrchestratorDispatch,
  resolveLiveOrchestratorBasePath,
} from "../auto/orchestrator.js";
import type { OrchestratorContext } from "../auto/orchestrator.js";
import type { AutoOrchestrationModule, AutoSessionContext } from "../auto/contracts.js";
import type { GSDState } from "../types.js";
import {
  DISPATCH_RULES,
  resolveDispatch,
  setResearchProjectPromptBuilderForTest,
  type DispatchContext,
} from "../auto-dispatch.js";
import { RuleRegistry, convertDispatchRules, initRegistry, setRegistry, resetRegistry } from "../rule-registry.js";
import type { UnifiedRule } from "../rule-types.js";
import { supportsStructuredQuestions } from "../workflow-mcp.js";
import {
  _getAdapter,
  closeDatabase,
  deleteArtifactByPath,
  insertArtifact,
  insertAssessment,
  insertGateRow,
  insertMilestone,
  insertSlice,
  insertTask,
  openDatabase,
} from "../gsd-db.js";
import { runFinalize } from "../auto/finalize.js";
import { kernelAdvance } from "../auto/lifecycle-kernel.js";
import type { IterationContext } from "../auto/types.js";
import { decideFinalizeResult } from "../auto/workflow-kernel.js";
import { postUnitPreVerification } from "../auto-post-unit.js";
import { writeUnitRuntimeRecord } from "../unit-runtime.js";
import { settleIterationRun } from "../auto/iteration-run.js";
import { AutoSession } from "../auto/session.js";
import { markWorkerCrashed, registerAutoWorker } from "../db/auto-workers.js";
import { claimMilestoneLease, forceReleaseLeasesForWorker, getMilestoneLease, releaseMilestoneLease } from "../db/milestone-leases.js";
import { runPostUnitVerification } from "../auto-verification.js";
import { getValidationBlockMessageForBase } from "../validation-block-guard.js";
import { getDispatchById, getRecentForUnit, markActiveForWorkerCanceled, markCompleted, markFailed, recordDispatchClaim, setDispatchStage } from "../db/unit-dispatches.js";
import { executeResearchDecisionSave } from "../tools/research-decision.js";
import { readPreviousUnitRetry, readStoredUnitRetry, storeUnitRetry } from "../db/unit-dispatch-retries.js";
import { claimTestDispatch } from "./helpers/unit-dispatch.ts";
import { seedCanonicalMergeReadyMilestone } from "./merge-ready-fixture.ts";
import { claimTaskAttempt, settleTaskAttempt } from "../task-execution-domain-operation.js";
import { recordFailureAndSelectRecovery, resumeTaskRecovery } from "../task-recovery-domain-operation.js";
import { internalExecutionInvocation, piExecutionInvocation } from "../execution-invocation.js";
import { normalizeRealPath, resolveMilestoneFile } from "../paths.js";
import { acquireSessionLock, releaseSessionLock } from "../session-lock.js";
import { queryJournal } from "../journal.js";
import { invalidateAllCaches } from "../cache.js";
import { invalidateStateCache } from "../state.js";
import {
  COMPLETED_NO_ADVANCE_GUARD_ID,
  acknowledgeWedge,
  getOpenWedge,
} from "../auto-liveness-backstop.js";
import { renderRoadmapFromDb } from "../markdown-renderer.js";
import { migrateToFlatPhase, needsFlatPhaseMigration } from "../flat-phase-migration.js";
import {
  clearInFlightTools,
  getInFlightToolCount,
  hasInteractiveToolInFlight,
  markToolStart,
} from "../auto-tool-tracking.js";

// ─────────────────────────────────────────────────────────────────────────────
// Fixture builder
//
// Builds a real, isolated project: a git repo (so the pre-dispatch health gate
// and merge-state reconciliation have something real to probe), a SQLite DB
// seeded with one active milestone/slice/task, and the matching ROADMAP/PLAN
// markdown projection. A real session lock is acquired so the orchestrator's
// ensureLockOwnership passes. A fresh AutoSession is wired to the base path. A
// dispatch rule is installed in the real unified registry so resolveDispatch
// yields a deterministic decision — this is the only "injection", and it is the
// same public seam (setRegistry) the dispatch engine already exposes.
// ─────────────────────────────────────────────────────────────────────────────

type DispatchRuleResult =
  | { action: "dispatch"; unitType: string; unitId: string; prompt: string; pauseAfterDispatch?: boolean }
  | { action: "stop"; reason: string; level: "info" | "warning" | "error" }
  | { action: "skip"; matchedRule?: string };

interface FixtureOptions {
  /** When provided, the rule returns this result. Defaults to dispatching M001/S01/T01. */
  dispatch?: () => DispatchRuleResult | Promise<DispatchRuleResult>;
  /** Rule name (becomes the dispatch `reason`/`matchedRule`). */
  ruleName?: string;
  /** Skip seeding a ready task (used for the "no remaining units" / complete scenarios). */
  noTask?: boolean;
  /** Mark the seeded milestone complete (drives the completion → stopped path). */
  complete?: boolean;
}

interface Fixture {
  base: string;
  session: AutoSession;
  ctx: OrchestratorContext;
  orchestrator: AutoOrchestrationModule;
  /** Names emitted to the journal by the orchestrator (data.name), in order. */
  journalNames(): string[];
  cleanup(): void;
}

const DEFAULT_DISPATCH: DispatchRuleResult = {
  action: "dispatch",
  unitType: "execute-task",
  unitId: "M001/S01/T01",
  prompt: "fixture-prompt",
};

function gitInit(base: string): void {
  execFileSync("git", ["init", "--initial-branch=main"], { cwd: base, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@test.com"], { cwd: base, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: base, stdio: "ignore" });
  writeFileSync(join(base, ".gitkeep"), "");
  execFileSync("git", ["add", "."], { cwd: base, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: base, stdio: "ignore" });
}

function makeFixture(opts: FixtureOptions = {}): Fixture {
  const base = mkdtempSync(join(tmpdir(), "gsd-orchestrator-"));
  gitInit(base);

  const milestoneDir = join(base, ".gsd", "milestones", "M001");
  const sliceDir = join(milestoneDir, "slices", "S01");
  mkdirSync(join(sliceDir, "tasks"), { recursive: true });

  invalidateAllCaches();
  invalidateStateCache();
  openDatabase(join(base, ".gsd", "gsd.db"));
  insertMilestone({ id: "M001", title: "Milestone", status: opts.complete ? "complete" : "active" });
  if (opts.complete) {
    insertSlice({
      id: "S01",
      milestoneId: "M001",
      title: "Slice",
      status: "complete",
      risk: "low",
      depends: [],
      demo: "",
      sequence: 1,
    });
  } else if (!opts.noTask) {
    insertSlice({ id: "S01", milestoneId: "M001", title: "Slice", status: "active", risk: "low", depends: [], demo: "", sequence: 1 });
    insertTask({ id: "T01", sliceId: "S01", milestoneId: "M001", title: "Task", status: "active" });
  }

  writeFileSync(
    join(milestoneDir, "M001-ROADMAP.md"),
    [
      "# M001: Milestone",
      "",
      "**Vision:** Fixture milestone",
      "",
      "## Slices",
      "",
      "- [ ] **S01: Slice** `risk:low` `depends:[]`",
      "",
    ].join("\n"),
  );
  if (!opts.noTask && !opts.complete) {
    writeFileSync(
      join(sliceDir, "S01-PLAN.md"),
      [
        "# S01: Slice",
        "",
        "**Goal:** Fixture goal",
        "**Demo:** Fixture demo",
        "",
        "## Must-Haves",
        "",
        "- Everything works",
        "",
        "## Tasks",
        "",
        "- [ ] **T01: Task** `est:1h`",
        "",
      ].join("\n"),
    );
  }

  acquireSessionLock(base);

  const session = new AutoSession();
  session.basePath = base;
  session.originalBasePath = base;
  session.currentMilestoneId = "M001";
  session.resourceVersionOnStart = null;
  session.workerId = registerAutoWorker({ projectRootRealpath: normalizeRealPath(base) });

  const ctx: OrchestratorContext = {
    ctx: { model: {}, modelRegistry: { getAll: () => [], getAvailable: () => [] }, ui: { notify() {} } } as never,
    pi: { getActiveTools: () => [] } as never,
    dispatchBasePath: base,
    runtimeBasePath: base,
    session,
  };

  const ruleName = opts.ruleName ?? "fixture-dispatch";
  const decide = opts.dispatch ?? (() => DEFAULT_DISPATCH);
  const rule: UnifiedRule = {
    name: ruleName,
    when: "dispatch",
    evaluation: "first-match",
    where: async () => decide(),
    then: (r: unknown) => r,
  };
  setRegistry(new RuleRegistry([rule]));

  const orchestrator = createAutoOrchestrator(ctx);

  return {
    base,
    session,
    ctx,
    orchestrator,
    journalNames() {
      return queryJournal(base)
        .map((e) => (e.data as Record<string, unknown> | undefined)?.name)
        .filter((n): n is string => typeof n === "string");
    },
    cleanup() {
      resetRegistry();
      try { releaseSessionLock(base); } catch { /* */ }
      try { closeDatabase(); } catch { /* */ }
      try { rmSync(base, { recursive: true, force: true }); } catch { /* */ }
    },
  };
}

/**
 * Seed the canonical Task Attempt that makes `verifyExpectedArtifact` report the
 * fixture task as complete on disk while its DB row stays open — the #1622
 * projection-drift shape that drives stuck recovery down the execute-task
 * (read-only) branch.
 */
function seedSucceededTaskAttempt(base: string): void {
  const workerId = registerAutoWorker({ projectRootRealpath: normalizeRealPath(base) });
  const lease = claimMilestoneLease(workerId, "M001");
  assert.equal(lease.ok, true);
  if (!lease.ok) throw new Error("fixture lease claim failed");
  const claim = recordDispatchClaim({
    traceId: "read-only-recovery",
    workerId,
    milestoneLeaseToken: lease.token,
    milestoneId: "M001",
    sliceId: "S01",
    taskId: "T01",
    unitType: "execute-task",
    unitId: "M001/S01/T01",
  });
  assert.equal(claim.ok, true);
  if (!claim.ok) throw new Error("fixture dispatch claim failed");
  const attempt = claimTaskAttempt({
    invocation: internalExecutionInvocation("test:orchestrator:read-only-recovery:claim"),
    task: { milestoneId: "M001", sliceId: "S01", taskId: "T01" },
    workerId,
    milestoneLeaseToken: lease.token,
    coordinationDispatchId: claim.dispatchId,
  });
  settleTaskAttempt({
    invocation: internalExecutionInvocation("test:orchestrator:read-only-recovery:settle"),
    attemptId: attempt.attemptId,
    outcome: "succeeded",
    failureClass: "none",
    summary: "executor succeeded",
    output: {},
  });
}

function makeState(): GSDState {
  return {
    activeMilestone: { id: "M001", title: "Milestone" },
    activeSlice: null,
    activeTask: null,
    phase: "executing",
    recentDecisions: [],
    blockers: [],
    nextAction: "Execute task",
    registry: [],
    requirements: { active: 0, validated: 0, deferred: 0, outOfScope: 0, blocked: 0, total: 0 },
    progress: { milestones: { done: 0, total: 1 } },
  };
}

function openDispatchDecisionDatabase(
  t: { after(fn: () => void): void },
  milestones: Array<{ id: string; title: string; status: string }> = [
    { id: "M001", title: "Milestone", status: "active" },
  ],
): void {
  const base = mkdtempSync(join(tmpdir(), "gsd-orchestrator-decision-db-"));
  mkdirSync(join(base, ".gsd"), { recursive: true });
  closeDatabase();
  openDatabase(join(base, ".gsd", "gsd.db"));
  for (const milestone of milestones) insertMilestone(milestone);
  t.after(() => {
    closeDatabase();
    rmSync(base, { recursive: true, force: true });
  });
}

const SESSION_CONTEXT: AutoSessionContext = { basePath: "/tmp/project", trigger: "manual" };

// ─────────────────────────────────────────────────────────────────────────────
// Lifecycle: start / resume / stop
// ─────────────────────────────────────────────────────────────────────────────

test("start() enters running phase without dispatching", async (t) => {
  const f = makeFixture();
  t.after(() => f.cleanup());

  const result = await f.orchestrator.start(SESSION_CONTEXT);

  assert.equal(result.kind, "started");
  const status = f.orchestrator.getStatus();
  assert.equal(status.phase, "running");
  assert.equal(status.activeUnit, undefined);
  assert.ok(f.journalNames().includes("start"));
  assert.ok(!f.journalNames().includes("advance"));
});

test("resume() enters running phase without dispatching", async (t) => {
  const f = makeFixture();
  t.after(() => f.cleanup());

  const result = await f.orchestrator.resume();

  assert.equal(result.kind, "resumed");
  assert.equal(f.orchestrator.getStatus().phase, "running");
  assert.ok(!f.journalNames().includes("advance"));
});

test("transitionCount increases across lifecycle transitions", async (t) => {
  const f = makeFixture();
  t.after(() => f.cleanup());

  const before = f.orchestrator.getStatus().transitionCount;
  await f.orchestrator.start(SESSION_CONTEXT);
  const afterStart = f.orchestrator.getStatus().transitionCount;
  await f.orchestrator.stop("done");
  const afterStop = f.orchestrator.getStatus().transitionCount;

  assert.ok(afterStart > before);
  assert.ok(afterStop > afterStart);
});

test("stop() transitions to stopped and journals stop", async (t) => {
  const f = makeFixture();
  t.after(() => f.cleanup());

  const result = await f.orchestrator.stop("user-request");

  assert.equal(result.kind, "stopped");
  assert.equal(f.orchestrator.getStatus().phase, "stopped");
  assert.ok(f.journalNames().includes("stop"));
});

// ─────────────────────────────────────────────────────────────────────────────
// advance(): happy path + ADR-015 invariant sequence
// ─────────────────────────────────────────────────────────────────────────────

test("advance() dispatches the resolved unit and journals advance", async (t) => {
  const f = makeFixture();
  t.after(() => f.cleanup());

  const result = await f.orchestrator.advance();

  assert.equal(result.kind, "advanced");
  if (result.kind !== "advanced") return;
  assert.deepEqual(result.unit, { unitType: "execute-task", unitId: "M001/S01/T01" });
  assert.equal(f.orchestrator.getStatus().phase, "running");
  // Journal records the advance AFTER the invariant gates (lock, health,
  // reconcile, dispatch, tool-contract, worktree) — i.e. no advance-blocked.
  const names = f.journalNames();
  assert.ok(names.includes("advance"));
  assert.ok(!names.includes("advance-blocked"));
});

test("advance() preserves an external projection edit without blocking valid work", async (t) => {
  const f = makeFixture();
  t.after(() => f.cleanup());
  // Dispatch settles the layout first, so the edit is to the settled projection.
  await migrateToFlatPhase(f.base);
  const notices: string[] = [];
  (f.ctx.ctx as any).ui.notify = (message: string) => {
    notices.push(message);
  };
  const rendered = await renderRoadmapFromDb(f.base, "M001");
  assert.ok("roadmapPath" in rendered);
  const externalEdit = Buffer.from("# External roadmap evidence\n");
  writeFileSync(rendered.roadmapPath, externalEdit);

  const result = await f.orchestrator.advance();

  assert.equal(result.kind, "advanced");
  if (result.kind !== "advanced") return;
  assert.deepEqual(result.unit, { unitType: "execute-task", unitId: "M001/S01/T01" });
  const currentRoadmapPath = resolveMilestoneFile(f.base, "M001", "ROADMAP");
  assert.ok(currentRoadmapPath);
  assert.match(readFileSync(currentRoadmapPath, "utf-8"), /S01: Slice/);
  const quarantineRoot = join(f.base, ".gsd", "quarantine", "projections");
  const preservedPaths = readdirSync(quarantineRoot, { recursive: true })
    .map(String)
    .filter((path) => path.endsWith("ROADMAP.md")
      && readFileSync(join(quarantineRoot, path)).equals(externalEdit));
  assert.equal(preservedPaths.length, 1, "the edit has one quarantine copy");
  const copyPath = preservedPaths[0]!.replace(/\\/g, "/");
  const editNotices = notices.filter((notice) => notice.includes(copyPath));
  assert.equal(editNotices.length, 1, "the user gets one notice that names the copy");
  assert.match(editNotices[0]!, /changed outside GSD/);
  assert.ok(!f.journalNames().includes("advance-blocked"));
});

test("advance() dispatches when projection observation fails", async (t) => {
  const f = makeFixture();
  t.after(() => f.cleanup());
  const restoreProjectionObservation = _setPreserveProjectionChangesFnForTests(async () => {
    throw new Error("EACCES: permission denied, open '.gsd/.compat.json'");
  });
  t.after(restoreProjectionObservation);

  const result = await f.orchestrator.advance();

  assert.equal(result.kind, "advanced");
  if (result.kind !== "advanced") return;
  assert.deepEqual(result.unit, { unitType: "execute-task", unitId: "M001/S01/T01" });
  assert.ok(!f.journalNames().includes("advance-blocked"));
});

test("#1677: advance() blocks an unproven open-task SUMMARY instead of filtering its text", async (t) => {
  const f = makeFixture();
  t.after(() => f.cleanup());
  const summaryPath = join(
    f.base,
    ".gsd",
    "milestones",
    "M001",
    "slices",
    "S01",
    "tasks",
    "T01-SUMMARY.md",
  );
  const summary = "# T01 Summary\n\nUnproven failure-path output.\n";
  writeFileSync(summaryPath, summary);
  insertArtifact({
    path: summaryPath,
    artifact_type: "SUMMARY",
    milestone_id: "M001",
    slice_id: "S01",
    task_id: "T01",
    full_content: summary,
  });

  const result = await f.orchestrator.advance();

  assert.equal(result.kind, "blocked");
  if (result.kind !== "blocked") return;
  assert.equal(result.action, "pause");
  assert.match(result.reason, /Artifact\/DB status drift/);
  assert.ok(f.journalNames().includes("advance-blocked"));
  assert.ok(!f.journalNames().includes("advance"));
});

test("advance() sets active unit and is reflected in status", async (t) => {
  const f = makeFixture();
  t.after(() => f.cleanup());

  await f.orchestrator.advance();

  assert.deepEqual(f.orchestrator.getStatus().activeUnit, {
    unitType: "execute-task",
    unitId: "M001/S01/T01",
  });
});

test("advance() reclaims a released milestone lease before isolated source dispatch", async (t) => {
  const f = makeFixture();
  t.after(() => f.cleanup());

  writeFileSync(
    join(f.base, ".gsd", "PREFERENCES.md"),
    "---\ngit:\n  isolation: branch\n---\n",
  );
  execFileSync("git", ["checkout", "-b", "milestone/M001"], { cwd: f.base, stdio: "ignore" });

  const priorWorkerId = registerAutoWorker({ projectRootRealpath: f.base });
  const priorLease = claimMilestoneLease(priorWorkerId, "M001");
  assert.equal(priorLease.ok, true);
  if (!priorLease.ok) return;
  assert.equal(releaseMilestoneLease(priorWorkerId, "M001", priorLease.token), true);

  const resumedWorkerId = registerAutoWorker({ projectRootRealpath: f.base });
  f.session.workerId = resumedWorkerId;
  f.session.currentMilestoneId = null;
  f.session.milestoneLeaseToken = null;

  const result = await f.orchestrator.advance();

  assert.equal(result.kind, "advanced", JSON.stringify(result));
  assert.equal(f.session.currentMilestoneId, "M001");
  assert.equal(f.session.milestoneLeaseToken, priorLease.token + 1);
  const lease = getMilestoneLease("M001");
  assert.equal(lease?.worker_id, resumedWorkerId);
  assert.equal(lease?.status, "held");
  assert.ok(f.journalNames().includes("advance"));
  assert.ok(!f.journalNames().includes("advance-blocked"));
});

test("advance() claims the active milestone lease even when session still holds a prior milestone token", async (t) => {
  const f = makeFixture();
  t.after(() => f.cleanup());

  writeFileSync(
    join(f.base, ".gsd", "PREFERENCES.md"),
    "---\ngit:\n  isolation: branch\n---\n",
  );
  execFileSync("git", ["checkout", "-b", "milestone/M001"], { cwd: f.base, stdio: "ignore" });

  insertMilestone({ id: "M000", title: "Prior", status: "complete" });
  const workerId = registerAutoWorker({ projectRootRealpath: f.base });
  const staleLease = claimMilestoneLease(workerId, "M000");
  assert.equal(staleLease.ok, true);
  if (!staleLease.ok) return;

  f.session.workerId = workerId;
  f.session.currentMilestoneId = "M000";
  f.session.milestoneLeaseToken = staleLease.token;

  const result = await f.orchestrator.advance();

  assert.equal(result.kind, "advanced", JSON.stringify(result));
  assert.equal(f.session.currentMilestoneId, "M001");
  const activeLease = getMilestoneLease("M001");
  assert.equal(activeLease?.worker_id, workerId);
  assert.equal(activeLease?.status, "held");
  assert.equal(f.session.milestoneLeaseToken, activeLease?.fencing_token);
  assert.ok(f.journalNames().includes("advance"));
  assert.ok(!f.journalNames().includes("advance-blocked"));
});

test("advance() claims research-project under the active milestone after a research decision in deep setup", async (t) => {
  const f = makeFixture({ noTask: true });
  t.after(() => f.cleanup());
  t.after(setResearchProjectPromptBuilderForTest(async () => "research prompt"));
  // The dispatch rules that auto-mode registers at start, not the fixture rule.
  initRegistry(convertDispatchRules(DISPATCH_RULES));
  // The milestone is registered and not planned yet, as after the PROJECT save.
  rmSync(join(f.base, ".gsd", "milestones"), { recursive: true });

  writeFileSync(join(f.base, ".gsd", "PREFERENCES.md"), "---\nplanning_depth: deep\n---\n");
  for (const name of ["project", "requirements"]) {
    insertArtifact({
      path: `${name.toUpperCase()}.md`,
      artifact_type: name.toUpperCase(),
      milestone_id: null,
      slice_id: null,
      task_id: null,
      full_content: readFileSync(new URL(`../schemas/__fixtures__/valid-${name}.md`, import.meta.url), "utf-8"),
    });
  }
  const saved = await executeResearchDecisionSave(
    { decision: "research" },
    f.base,
    piExecutionInvocation("gsd_research_decision_save", "call-1"),
  );
  assert.equal(saved.isError, undefined);

  const result = await f.orchestrator.advance();

  assert.equal(result.kind, "advanced", JSON.stringify(result));
  if (result.kind !== "advanced") return;
  assert.deepEqual(result.unit, { unitType: "research-project", unitId: "RESEARCH-PROJECT" });
  const dispatch = getDispatchById(result.dispatchId);
  assert.equal(dispatch?.unit_id, "RESEARCH-PROJECT");
  assert.equal(dispatch?.milestone_id, "M001");
  assert.equal(dispatch?.status, "running");
  assert.equal(dispatch?.worker_id, f.session.workerId);
  assert.equal(getMilestoneLease("M001")?.worker_id, f.session.workerId);
});

test("advance() blocks source dispatch when an earlier slice is incomplete", async (t) => {
  const f = makeFixture({
    dispatch: () => ({
      action: "dispatch",
      unitType: "execute-task",
      unitId: "M001/S02/T01",
      prompt: "fixture-prompt",
    }),
  });
  t.after(() => f.cleanup());

  insertSlice({
    id: "S02",
    milestoneId: "M001",
    title: "Second slice",
    status: "active",
    risk: "low",
    depends: [],
    demo: "",
    sequence: 2,
  });
  insertTask({
    id: "T01",
    sliceId: "S02",
    milestoneId: "M001",
    title: "Second task",
    status: "active",
  });

  const result = await f.orchestrator.advance();

  assert.equal(result.kind, "blocked");
  if (result.kind !== "blocked") return;
  assert.equal(result.action, "stop");
  assert.match(result.reason, /earlier slice M001\/S01 is not complete/);
  assert.equal(f.session.pendingOrchestrationDispatch, null);
  assert.deepEqual(f.orchestrator.getStatus().activeUnit, undefined);
  assert.ok(f.journalNames().includes("advance-blocked"));
});

test("getStatus() returns defensive copy of activeUnit", async (t) => {
  const f = makeFixture();
  t.after(() => f.cleanup());

  await f.orchestrator.advance();
  const snap1 = f.orchestrator.getStatus();
  if (snap1.activeUnit) snap1.activeUnit.unitId = "MUTATED";
  const snap2 = f.orchestrator.getStatus();

  assert.equal(snap2.activeUnit?.unitId, "M001/S01/T01");
});

// ─────────────────────────────────────────────────────────────────────────────
// Dispatch passthrough decisions (skip / blocked / no-remaining-units)
// ─────────────────────────────────────────────────────────────────────────────

test("advance() keeps running when dispatch intentionally skips a phase", async (t) => {
  const f = makeFixture({
    dispatch: () => ({ action: "skip", matchedRule: "evaluating-gates skipped after marking gates omitted" }),
  });
  t.after(() => f.cleanup());

  const result = await f.orchestrator.advance();

  assert.equal(result.kind, "skipped");
  if (result.kind !== "skipped") return;
  assert.equal(result.reason, "evaluating-gates skipped after marking gates omitted");
  assert.equal(f.orchestrator.getStatus().phase, "running");
  const names = f.journalNames();
  assert.ok(names.includes("advance-skipped"));
  assert.ok(!names.includes("advance-stopped"));
});

test("advance() surfaces dispatch blocker reason instead of generic no remaining units", async (t) => {
  const reason = "Milestone M001 validation verdict is needs-remediation but all slices are complete.";
  const f = makeFixture({
    dispatch: () => ({ action: "stop", reason, level: "warning" }),
  });
  t.after(() => f.cleanup());

  const result = await f.orchestrator.advance();

  assert.equal(result.kind, "blocked");
  if (result.kind !== "blocked") return;
  assert.equal(result.reason, reason);
  assert.equal(result.action, "pause");
  const names = f.journalNames();
  assert.ok(names.includes("advance-blocked"));
  assert.ok(!names.includes("advance-stopped"));
});

test("advance() stop level=error blocks with action stop", async (t) => {
  const f = makeFixture({
    dispatch: () => ({ action: "stop", reason: "hard blocker", level: "error" }),
  });
  t.after(() => f.cleanup());

  const result = await f.orchestrator.advance();

  assert.equal(result.kind, "blocked");
  if (result.kind !== "blocked") return;
  assert.equal(result.action, "stop");
});

test("advance() reports completion when complete state has no next unit", async (t) => {
  const f = makeFixture({ complete: true, noTask: true });
  t.after(() => f.cleanup());

  const result = await f.orchestrator.advance();

  assert.equal(result.kind, "stopped");
  if (result.kind !== "stopped") return;
  assert.equal(result.reason, "All milestones complete");
  assert.equal(result.terminalOutcome?.code, "all-complete");
  assert.equal(f.orchestrator.getStatus().phase, "stopped");
});

test("advance() merges a completed milestone worktree before all-complete stop", async (t) => {
  const f = makeFixture({ complete: true, noTask: true });
  t.after(() => f.cleanup());

  const worktreePath = join(f.base, ".gsd", "worktrees", "M001");
  mkdirSync(join(f.base, ".gsd", "worktrees"), { recursive: true });
  execFileSync("git", ["worktree", "add", "-b", "milestone/M001", worktreePath], { cwd: f.base, stdio: "ignore" });

  // The settlement proof and the merge guard read canonical closeout state
  // bound to the tree the milestone ran in. Q3's planned closure comes from
  // the saved PLAN artifact row. The SUMMARY is a projection of the committed
  // closeout and is rendered by the projection rebuild, never hand-written.
  insertArtifact({
    path: "milestones/M001/slices/S01/S01-PLAN.md",
    artifact_type: "PLAN",
    milestone_id: "M001",
    slice_id: "S01",
    task_id: null,
    full_content: "# S01: Slice\n\n## Threat Surface\n\n- Reviewed, none.\n",
  });
  insertGateRow({
    milestoneId: "M001",
    sliceId: "S01",
    gateId: "Q3",
    scope: "slice",
    status: "pending",
  });
  seedCanonicalMergeReadyMilestone(f.base, "M001", { sourceTree: worktreePath });
  openDatabase(join(f.base, ".gsd", "gsd.db"));

  f.session.basePath = worktreePath;
  f.session.originalBasePath = f.base;
  f.session.currentMilestoneId = "M001";
  f.session.milestoneMergedInPhases = false;

  const result = await f.orchestrator.advance();

  assert.equal(result.kind, "stopped");
  if (result.kind !== "stopped") return;
  assert.equal(result.reason, "All milestones complete");
  assert.equal(result.terminalOutcome?.code, "all-complete");
  assert.equal(f.orchestrator.getStatus().phase, "stopped");
  assert.equal(f.session.milestoneMergedInPhases, true);
  assert.deepEqual(f.session.milestoneSettlement, { ok: true, reason: "settled" });
  const names = f.journalNames();
  assert.ok(names.includes("advance-stopped"));
  assert.ok(!names.includes("advance-blocked"));
});

test("advance() stopped clears previous activeUnit and resets idempotent lock", async (t) => {
  // First advance dispatches; then we make the milestone resolve to no unit by
  // closing it on disk + DB and re-deriving. Simpler: drive a fixture that
  // dispatches once, finalize externally, then the next decision is complete.
  let dispatchOnce = true;
  const f = makeFixture({
    dispatch: () => {
      if (dispatchOnce) {
        dispatchOnce = false;
        return DEFAULT_DISPATCH;
      }
      // After the first advance, signal completion via a benign skip → still
      // exercises the running/active-unit transition. For the stopped path we
      // rely on the complete-state test above.
      return { action: "skip", matchedRule: "done" };
    },
  });
  t.after(() => f.cleanup());

  const first = await f.orchestrator.advance();
  assert.equal(first.kind, "advanced");

  const second = await f.orchestrator.advance();
  assert.equal(second.kind, "skipped");
  // skip clears activeUnit
  assert.equal(f.orchestrator.getStatus().activeUnit, undefined);
});

// ─────────────────────────────────────────────────────────────────────────────
// Idempotency + finalized guard (issues #5786 / #5787 / #415)
// ─────────────────────────────────────────────────────────────────────────────

test("advance() is idempotent for the same active unit", async (t) => {
  const f = makeFixture();
  t.after(() => f.cleanup());

  const first = await f.orchestrator.advance();
  f.session.unitExecutionInFlight = true;
  const second = await f.orchestrator.advance();

  assert.equal(first.kind, "advanced");
  if (first.kind === "advanced") {
    assert.deepEqual(first.unit, { unitType: "execute-task", unitId: "M001/S01/T01" });
  }
  assert.equal(second.kind, "skipped");
  if (second.kind !== "skipped") return;
  assert.equal(second.reason, "idempotent advance: unit already active");
  assert.equal(second.code, "unit-already-active");
});

test("idempotency skip fires with its own reason before saturation", async (t) => {
  const f = makeFixture();
  t.after(() => f.cleanup());

  const first = await f.orchestrator.advance();
  assert.equal(first.kind, "advanced");
  if (first.kind !== "advanced") throw new Error("expected first advance");
  const workerId = f.session.workerId;
  const milestoneLeaseToken = f.session.milestoneLeaseToken;
  assert.ok(workerId);
  assert.ok(milestoneLeaseToken);
  claimTaskAttempt({
    invocation: internalExecutionInvocation("test:orchestrator:live-executor:claim"),
    task: { milestoneId: "M001", sliceId: "S01", taskId: "T01" },
    workerId,
    milestoneLeaseToken,
    coordinationDispatchId: first.dispatchId,
  });
  f.session.unitExecutionInFlight = true;
  const second = await f.orchestrator.advance();

  assert.equal(second.kind, "skipped");
  if (second.kind !== "skipped") return;
  assert.equal(second.reason, "idempotent advance: unit already active");
  assert.equal(second.code, "unit-already-active");
});

async function terminateUnitRunWithSettledAbort(f: Fixture, key: string) {
  const first = await f.orchestrator.advance();
  assert.equal(first.kind, "advanced");
  if (first.kind !== "advanced") throw new Error("expected first advance");
  const workerId = f.session.workerId;
  const milestoneLeaseToken = f.session.milestoneLeaseToken;
  assert.ok(workerId);
  assert.ok(milestoneLeaseToken);

  const attempt = claimTaskAttempt({
    invocation: internalExecutionInvocation(`test:orchestrator:${key}:claim`),
    task: { milestoneId: "M001", sliceId: "S01", taskId: "T01" },
    workerId,
    milestoneLeaseToken,
    coordinationDispatchId: first.dispatchId,
  });
  const settled = settleTaskAttempt({
    invocation: internalExecutionInvocation(`test:orchestrator:${key}:settle`),
    attemptId: attempt.attemptId,
    outcome: "failed",
    failureClass: "execution",
    summary: "executor stopped before closeout",
    output: {},
  });
  const recovery = recordFailureAndSelectRecovery({
    invocation: internalExecutionInvocation(`test:orchestrator:${key}:route`),
    attemptId: attempt.attemptId,
    resultId: settled.resultId,
    owner: "agent",
    classification: { failureKind: "fatal" },
    summary: "executor stopped before closeout",
    evidence: { source: "test" },
    rationale: "preserve a durable resume action",
  });
  assert.equal(recovery.action, "abort");
  // settleTaskAttempt already terminalized the UnitRun's dispatch row.

  // Crash recovery pairs the crashed marker with a lease release
  // (crash-recovery.ts); a settled abort must then reach dispatch.
  markWorkerCrashed(workerId);
  forceReleaseLeasesForWorker(workerId);
  f.session.workerId = registerAutoWorker({ projectRootRealpath: normalizeRealPath(f.base) });
  f.session.milestoneLeaseToken = null;
  f.session.unitExecutionInFlight = false;
  return recovery;
}

test("a settled abort on a terminated UnitRun reaches task recovery cutover", async (t) => {
  const f = makeFixture();
  t.after(() => f.cleanup());

  await terminateUnitRunWithSettledAbort(f, "settled-abort");
  const result = await f.orchestrator.advance();

  assert.equal(result.kind, "advanced");
});

test("an authorized settled abort reaches the successor retry claim", async (t) => {
  const f = makeFixture();
  t.after(() => f.cleanup());

  const recovery = await terminateUnitRunWithSettledAbort(f, "authorized-abort");
  resumeTaskRecovery({
    invocation: internalExecutionInvocation("test:orchestrator:authorized-abort:resume"),
    recoveryActionId: recovery.recoveryActionId,
    repairSummary: "Repaired the executor lifecycle and verified a retry is safe.",
    evidence: { verification: "focused recovery check passed" },
  });
  const result = await f.orchestrator.advance();

  assert.equal(result.kind, "advanced");
});

test("an active UnitRun checks its running Attempt worker before idling", async (t) => {
  const f = makeFixture();
  t.after(() => f.cleanup());

  const first = await f.orchestrator.advance();
  assert.equal(first.kind, "advanced");
  if (first.kind !== "advanced") throw new Error("expected first advance");
  const workerId = f.session.workerId;
  const milestoneLeaseToken = f.session.milestoneLeaseToken;
  assert.ok(workerId);
  assert.ok(milestoneLeaseToken);

  const attempt = claimTaskAttempt({
    invocation: internalExecutionInvocation("test:orchestrator:dead-executor:claim"),
    task: { milestoneId: "M001", sliceId: "S01", taskId: "T01" },
    workerId,
    milestoneLeaseToken,
    coordinationDispatchId: first.dispatchId,
  });
  markWorkerCrashed(workerId);
  f.session.unitExecutionInFlight = true;

  const result = await f.orchestrator.advance();

  assert.equal(result.kind, "blocked");
  if (result.kind !== "blocked") throw new Error("expected dead executor to block");
  assert.equal(result.action, "stop");
  assert.match(result.reason, new RegExp(attempt.attemptId));
  assert.match(result.reason, /is running/);
  assert.match(result.reason, /executor worker .* is not live/);
  assert.match(result.reason, /gsd_task_settle/);
});

test("completeActiveUnit clears in-flight idempotency and stops stale same-unit advance", async (t) => {
  const f = makeFixture();
  t.after(() => f.cleanup());

  const first = await f.orchestrator.advance();
  assert.equal(first.kind, "advanced");
  if (first.kind !== "advanced") throw new Error("expected first advance");

  await f.orchestrator.completeActiveUnit(first.unit);
  const beforeRepeat = getOpenWedge(normalizeRealPath(f.base));
  assert.equal(beforeRepeat.ok, true);
  assert.equal(beforeRepeat.ok ? beforeRepeat.wedge : null, null, "one occurrence must not trip");
  const second = await f.orchestrator.advance();

  assert.equal(f.orchestrator.getStatus().activeUnit, undefined);
  assert.equal(second.kind, "blocked");
  if (second.kind !== "blocked") throw new Error("expected stale same-unit block");
  assert.equal(second.action, "stop");
  assert.match(second.reason, /liveness backstop tripped/);
  const wedge = getOpenWedge(normalizeRealPath(f.base));
  assert.equal(wedge.ok, true);
  assert.equal(wedge.ok ? wedge.wedge?.guardId : null, COMPLETED_NO_ADVANCE_GUARD_ID);
  assert.equal(wedge.ok ? wedge.wedge?.occurrenceCount : null, 2);
  if (!wedge.ok || !wedge.wedge) throw new Error("expected completed-no-advance wedge");
  const recheck = await f.orchestrator.recheckWedge!(wedge.wedge);
  assert.equal(recheck.blocking, true);
  assert.match(recheck.reason ?? "", /state did not advance/);
  assert.equal((await f.orchestrator.recheckWedge!({
    ...wedge.wedge,
    inputHash: "different-target-state",
  })).blocking, false);
  assert.ok(f.journalNames().includes("unit-finalized"));
});

function reconciliationSnapshot(base: string): string {
  const root = join(base, ".gsd");
  const hash = createHash("sha256");
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    // Compare SQLite contents as rows, excluding volatile lock and journal bytes.
    if (!entry.isFile() || entry.name.startsWith("gsd.db")) continue;
    const path = join(entry.parentPath, entry.name);
    hash.update(path).update(readFileSync(path));
  }
  const db = _getAdapter()!;
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all();
  for (const { name } of tables as { name: string }[]) {
    hash.update(name).update(JSON.stringify(db.prepare(`SELECT * FROM "${name}"`).all()));
  }
  return hash.digest("hex");
}

async function tripArtifactWedge(f: Fixture) {
  const path = join(f.base, ".gsd", "milestones", "M001", "slices", "S01", "tasks", "T01-SUMMARY.md");
  const summary = "# Unproven summary\n";
  writeFileSync(path, summary);
  insertArtifact({
    path, artifact_type: "SUMMARY", milestone_id: "M001", slice_id: "S01", task_id: "T01", full_content: summary,
  });
  assert.equal((await f.orchestrator.advance()).kind, "blocked");
  assert.equal((await f.orchestrator.advance()).kind, "blocked");
  const open = getOpenWedge(normalizeRealPath(f.base));
  assert.ok(open.ok && open.wedge);
  assert.equal(open.wedge.guardId, "state-reconciliation:artifact-db-status-divergence");
  return { wedge: open.wedge, path };
}

test("reconciliation wedge checks the original kinds without writes and clears after repair", async (t) => {
  const f = makeFixture();
  t.after(() => f.cleanup());
  const { wedge, path } = await tripArtifactWedge(f);
  const before = reconciliationSnapshot(f.base);
  const check = await f.orchestrator.recheckWedge!({
    ...wedge, guardId: wedge.guardId + "+state", inputHash: "earlier-drift",
  });
  assert.equal(check.blocking, true);
  assert.match(check.reason ?? "", /Artifact\/DB status drift/);
  assert.equal(reconciliationSnapshot(f.base), before);
  const acknowledge = () => acknowledgeWedge(wedge.scopeId, wedge.wedgeId, f.orchestrator.recheckWedge!.bind(f.orchestrator));
  assert.equal((await acknowledge()).ok, false);
  deleteArtifactByPath(path);
  const ack = await acknowledge();
  assert.ok(ack.ok && ack.checked);
});

test("reconciliation wedge keeps a changed tracked projection intact", async (t) => {
  const f = makeFixture();
  t.after(() => f.cleanup());
  await migrateToFlatPhase(f.base);
  const rendered = await renderRoadmapFromDb(f.base, "M001");
  assert.ok("roadmapPath" in rendered);
  execFileSync("git", ["add", "-f", rendered.roadmapPath], { cwd: f.base });
  execFileSync("git", ["commit", "-m", "Track roadmap"], { cwd: f.base });
  writeFileSync(rendered.roadmapPath, "# Manual edit\n");
  assert.equal((await f.orchestrator.advance()).kind, "blocked");
  assert.equal((await f.orchestrator.advance()).kind, "blocked");
  const open = getOpenWedge(normalizeRealPath(f.base));
  assert.ok(open.ok && open.wedge);
  assert.equal(open.wedge.guardId, "state-reconciliation:state");
  const check = await f.orchestrator.recheckWedge!(open.wedge);
  assert.equal(check.blocking, true);
  assert.match(check.reason ?? "", /changed outside GSD/);
  assert.equal(readFileSync(rendered.roadmapPath, "utf8"), "# Manual edit\n");
});

test("reconciliation wedge cannot clear with a closed database", async (t) => {
  const f = makeFixture();
  t.after(() => f.cleanup());
  closeDatabase();
  const check = await f.orchestrator.recheckWedge!({
    guardId: "state-reconciliation:state", unitType: "orchestration", unitId: "workflow", inputHash: "",
  });
  assert.equal(check.blocking, true);
  assert.match(check.reason ?? "", /workflow database unavailable/);
});

test("reconciliation wedge stays open when the dry run throws", async (t) => {
  const f = makeFixture();
  t.after(() => f.cleanup());
  const { wedge } = await tripArtifactWedge(f);
  const handler = DRIFT_REGISTRY.find(h => h.kind === "artifact-db-status-divergence")!;
  t.mock.method(handler as Required<typeof handler>, "blocker", () => { throw new Error("cannot inspect drift"); });
  const check = await f.orchestrator.recheckWedge!(wedge);
  assert.equal(check.blocking, true);
  assert.match(check.reason ?? "", /could not recheck .*cannot inspect drift/);
});

test("finalize-break can be acknowledged without claiming a successful recheck", async (t) => {
  const f = makeFixture();
  t.after(() => f.cleanup());
  const check = await f.orchestrator.recheckWedge!({
    guardId: "finalize-break", unitType: "validate-milestone", unitId: "M001", inputHash: "",
  });
  assert.deepEqual(check, { blocking: false, checked: false });
});

test("dispatch-rule wedge recheck preserves a live blocker and clears after it resolves", async (t) => {
  let blocked = true;
  const f = makeFixture({
    dispatch: () => blocked
      ? { action: "stop", reason: "stale recovery abort", level: "error" }
      : DEFAULT_DISPATCH,
  });
  t.after(() => f.cleanup());

  assert.equal((await f.orchestrator.advance()).kind, "blocked");
  assert.equal((await f.orchestrator.advance()).kind, "blocked");
  const open = getOpenWedge(normalizeRealPath(f.base));
  assert.equal(open.ok, true);
  if (!open.ok || !open.wedge) throw new Error("expected dispatch-rule-stop wedge");
  assert.equal(open.wedge.guardId, "dispatch-rule-stop");

  const stillBlocked = await f.orchestrator.recheckWedge!(open.wedge);
  assert.equal(stillBlocked.blocking, true);
  assert.match(stillBlocked.reason ?? "", /stale recovery abort/);

  blocked = false;
  assert.equal((await f.orchestrator.recheckWedge!(open.wedge)).blocking, false);
});

test("ADR-047: finalized-repeat guard does not run legacy graduated recovery", async (t) => {
  const f = makeFixture({
    dispatch: () => ({ action: "dispatch", unitType: "plan-milestone", unitId: "M001", prompt: "p" }),
  });
  t.after(() => f.cleanup());

  const first = await f.orchestrator.advance();
  if (first.kind !== "advanced") {
    throw new Error(`expected advanced, got ${first.kind}: ${(first as { reason?: string }).reason ?? ""}`);
  }
  await f.orchestrator.completeActiveUnit(first.unit);

  const second = await f.orchestrator.advance();
  assert.equal(second.kind, "blocked");
  if (second.kind !== "blocked") throw new Error("expected finalized-repeat guard block");
  assert.match(second.reason, /completed-no-advance/);
  assert.ok(f.journalNames().includes("advance-blocked"));
});

test("ADR-047: unavailable liveness storage fails the advance boundary closed", async (t) => {
  const f = makeFixture();
  t.after(() => f.cleanup());
  closeDatabase();

  const result = await f.orchestrator.advance();

  assert.equal(result.kind, "blocked");
  if (result.kind !== "blocked") throw new Error("expected a blocked advance");
  assert.equal(result.action, "stop");
  assert.match(result.reason, /liveness backstop unavailable/i);
});

test("ADR-047: a rejected unit-run claim blocks with a stable identity, not backstop-unavailable", async (t) => {
  const f = makeFixture();
  t.after(() => f.cleanup());

  // Force the unit-run claim (openUnitRun -> claimUnitRun) to be rejected:
  // clearing the session worker id yields a "degraded: missing-worker" claim,
  // which openUnitRun maps to a blocked AutoAdvanceResult before any dispatch
  // opens. This is the #2097 shape: the claim-block path used to return without
  // registering a liveness identity, degrading into "semantic guard did not
  // provide a stable identity" backstop-unavailable — an unrecoverable stop
  // that no DB repair (/gsd doctor --fix) could clear.
  f.session.workerId = null;

  const first = await f.orchestrator.advance();
  assert.equal(first.kind, "blocked");
  if (first.kind !== "blocked") throw new Error("expected a blocked claim");
  assert.equal(first.action, "stop");
  // The block carries the real claim reason and a stable identity ...
  assert.match(first.reason, /missing-worker/);
  // ... and MUST NOT degrade into the no-stable-identity backstop failure.
  assert.doesNotMatch(first.reason, /semantic guard did not provide a stable identity/);
  assert.doesNotMatch(first.reason, /liveness backstop unavailable/i);

  // Because the claim block now registers a stable "unit-run-claim" signature,
  // a second identical rejection trips the liveness wedge (threshold 2) instead
  // of hard-failing the backstop boundary.
  const second = await f.orchestrator.advance();
  assert.equal(second.kind, "blocked");
  if (second.kind !== "blocked") throw new Error("expected a second blocked claim");
  assert.match(second.reason, /liveness backstop tripped/);
  const wedge = getOpenWedge(normalizeRealPath(f.base));
  assert.equal(wedge.ok, true);
  assert.equal(wedge.ok ? wedge.wedge?.guardId : null, "unit-run-claim");
  assert.equal(wedge.ok ? wedge.wedge?.occurrenceCount : null, 2);
  // ADR-047 §5: the wedge MUST carry an actionable recovery instruction, not
  // just the raw claim reason. Guards against regressing to the
  // `sanctionedExit ?? inputPayload` fallback (which would only store
  // `missing-worker`).
  const sanctionedExit = wedge.ok ? wedge.wedge?.sanctionedExit ?? "" : "";
  assert.notEqual(sanctionedExit, "missing-worker");
  assert.match(sanctionedExit, /could not claim a unit-run/i);
  assert.match(sanctionedExit, /\/gsd status/);
});

test("completeActiveUnit allows a different next unit to advance", async (t) => {
  let nextTaskId = "M001/S01/T01";
  const f = makeFixture({
    dispatch: () => ({ action: "dispatch", unitType: "execute-task", unitId: nextTaskId, prompt: "p" }),
  });
  t.after(() => f.cleanup());

  const first = await f.orchestrator.advance();
  assert.equal(first.kind, "advanced");
  if (first.kind !== "advanced") throw new Error("expected first advance");

  await f.orchestrator.completeActiveUnit(first.unit);
  nextTaskId = "M001/S01/T02";
  const second = await f.orchestrator.advance();

  assert.equal(second.kind, "advanced");
  if (second.kind !== "advanced") throw new Error("expected second advance");
  assert.deepEqual(second.unit, { unitType: "execute-task", unitId: "M001/S01/T02" });
});

test("completeActiveUnit guard survives an intervening advance and blocks X→Y→X re-dispatch (#415)", async (t) => {
  let nextTaskId = "M001/S01/T01";
  const f = makeFixture({
    dispatch: () => ({ action: "dispatch", unitType: "execute-task", unitId: nextTaskId, prompt: "p" }),
  });
  t.after(() => f.cleanup());

  const first = await f.orchestrator.advance();
  assert.equal(first.kind, "advanced");
  if (first.kind !== "advanced") throw new Error("expected first advance");

  await f.orchestrator.completeActiveUnit(first.unit);

  nextTaskId = "M001/S01/T02";
  const second = await f.orchestrator.advance();
  assert.equal(second.kind, "advanced");
  if (second.kind !== "advanced") throw new Error("expected second advance (T02)");
  assert.deepEqual(second.unit, { unitType: "execute-task", unitId: "M001/S01/T02" });

  nextTaskId = "M001/S01/T01";
  const third = await f.orchestrator.advance();
  assert.equal(third.kind, "blocked");
  if (third.kind !== "blocked") throw new Error("expected X→Y→X re-dispatch to be blocked");
  assert.equal(third.action, "stop");
  assert.match(third.reason, /completed-no-advance/);
});

function validationFixture(t: TestContext) {
  const unit = { unitType: "validate-milestone", unitId: "M001" };
  const f = makeFixture({
    noTask: true,
    dispatch: () => ({ action: "dispatch", ...unit, prompt: "Validate" }),
  });
  t.after(() => f.cleanup());
  insertSlice({ id: "S01", milestoneId: "M001", title: "Done", status: "complete" });
  insertTask({ id: "T01", milestoneId: "M001", sliceId: "S01", title: "Done", status: "complete" });
  const notices: string[] = [];
  f.ctx.ctx.ui.notify = (message: string) => { notices.push(message); };
  const restart = async () => {
    const worker = f.session.workerId!;
    markWorkerCrashed(worker);
    forceReleaseLeasesForWorker(worker);
    closeDatabase();
    openDatabase(join(f.base, ".gsd", "gsd.db"));
    invalidateAllCaches();
    const session = new AutoSession();
    session.basePath = session.originalBasePath = f.base;
    session.currentMilestoneId = "M001";
    session.workerId = registerAutoWorker({ projectRootRealpath: normalizeRealPath(f.base) });
    f.session = session;
    f.orchestrator = createAutoOrchestrator({ ...f.ctx, session });
    await f.orchestrator.start({ basePath: f.base, trigger: "manual" });
  };
  return { f, unit, restart, notices };
}

for (const verdict of ["needs-attention", "needs-remediation"]) {
  for (const scenario of ["live", "restart", "interrupted"]) {
    test(`#3250: ${verdict} starts one extra validation (${scenario}) and blocks plain auto`, async (t) => {
      const { f, unit, restart, notices } = validationFixture(t);
      const verify = () => {
        f.session.currentUnit = { type: unit.unitType, id: unit.unitId, startedAt: Date.now() };
        return runPostUnitVerification({ s: f.session, ctx: f.ctx.ctx, pi: f.ctx.pi }, async () => {});
      };

      const first = await f.orchestrator.advance();
      assert.equal(first.kind, "advanced");
      insertAssessment({
        path: "milestones/M001/M001-VALIDATION.md", milestoneId: "M001",
        status: verdict, scope: "milestone-validation", fullContent: `verdict: ${verdict}`,
      });
      assert.equal(await verify(), "retry");
      await f.orchestrator.settle(first.dispatchId, "retry", "finalize-retry");
      assert.ok(readStoredUnitRetry(unit.unitType, unit.unitId));
      if (scenario !== "live") await restart();
      assert.equal(await getValidationBlockMessageForBase(f.base, "auto"), null);
      const retry = await f.orchestrator.advance();
      assert.equal(retry.kind, "advanced");
      assert.deepEqual(retry.unit, unit);
      assert.notEqual(retry.dispatchId, first.dispatchId);

      if (scenario === "interrupted") {
        // Crash recovery terminated the running dispatch before it could verify.
        markActiveForWorkerCanceled(f.session.workerId!, "crash-recovered");
      } else {
        if (verdict === "needs-attention") {
          assert.equal(await verify(), "pause");
          assert.ok(notices.some(message => message.includes("human review")));
          await f.orchestrator.settle(retry.dispatchId, "failed", "human review");
        } else {
          assert.equal(await verify(), "retry");
          await f.orchestrator.settle(retry.dispatchId, "retry", "finalize-retry");
          assert.ok(notices.some(message => message.includes("failed finalize twice")));
        }
        assert.equal(readStoredUnitRetry(unit.unitType, unit.unitId), null);
      }

      await restart();
      const message = await getValidationBlockMessageForBase(f.base, "auto") ?? "";
      assert.match(message, /cannot run.*blocked by validation/);
      if (scenario === "interrupted") assert.match(message, /second validation check was interrupted/i);
      else assert.doesNotMatch(message, /interrupted/i);
      assert.equal((await f.orchestrator.advance()).kind, "blocked");
      assert.equal(getRecentForUnit(unit.unitId).length, 2);
    });
  }
}

const attention = "needs-attention";
const remediation = "needs-remediation";
for (const { verdicts, killAt } of [
  { verdicts: [remediation, remediation] },
  { verdicts: [attention, attention] },
  { verdicts: [attention, remediation, remediation] },
  { verdicts: [remediation, attention, remediation, attention] },
  { verdicts: [attention, remediation], killAt: 1 },
  { verdicts: [remediation, attention], killAt: 1 },
  { verdicts: [attention, remediation], killAt: 2 },
]) {
  test(`#3250: finalize starts only two validations for ${verdicts.join(", ")} (kill at wait ${killAt ?? "none"})`, async (t) => {
    const { f, unit, restart } = validationFixture(t);
    const advance = () => {
      f.session.orchestration = f.orchestrator;
      return kernelAdvance(f.session, { executionGraphEnabled: false, emitSidecarDequeue() {} });
    };
    let historyAtSecondCheck = false;
    for (const [index, verdict] of verdicts.entries()) {
      const next = await advance();
      if (next.kind === "blocked") break;
      assert.equal(next.kind, "advanced");
      assert.deepEqual(next.unit, unit);
      const iteration = index + 1;
      f.session.pendingOrchestrationDispatch = null;
      const s = f.session;
      s.active = true;
      s.currentUnit = { type: unit.unitType, id: unit.unitId, startedAt: Date.now() };
      writeUnitRuntimeRecord(f.base, unit.unitType, unit.unitId, s.currentUnit.startedAt, { phase: "dispatched" });
      insertAssessment({
        path: join(f.base, ".gsd", "milestones", "M001", "M001-VALIDATION.md"),
        milestoneId: "M001", status: verdict, scope: "milestone-validation", fullContent: `verdict: ${verdict}`,
      });

      // Freeze only the backoff, after verification has written the retry and
      // before the loop can settle this dispatch. Recovery cancels that row.
      let signalWait!: () => void;
      const waiting = new Promise<void>(resolve => { signalWait = resolve; });
      const deps = {
        clearUnitTimeout() {}, buildSnapshotOpts() { return {}; }, updateProgressWidget() {},
        async stopAuto() {}, async pauseAuto() {}, sendDesktopNotification() {}, recordVerificationPause() {}, emitJournalEvent() {},
        postUnitPreVerification,
        async runPostUnitVerification(...args: Parameters<typeof runPostUnitVerification>) {
          if (iteration === 2) historyAtSecondCheck = !!readPreviousUnitRetry(unit.unitType, unit.unitId);
          const result = await runPostUnitVerification(...args);
          if (iteration === killAt && result === "retry") {
            t.mock.timers.enable({ apis: ["setTimeout"] });
            setImmediate(signalWait);
          }
          return result;
        },
      } as unknown as IterationContext["deps"];
      const finishing = runFinalize(
        { ctx: f.ctx.ctx, pi: f.ctx.pi, s, deps, prefs: undefined, iteration, flowId: "validation", nextSeq: () => 1 },
        { ...unit, prompt: "", finalPrompt: "", pauseAfterUatDispatch: false, state: next.stateSnapshot,
          mid: unit.unitId, midTitle: "Milestone", isRetry: iteration > 1, previousTier: undefined },
        { consecutiveFinalizeTimeouts: 0 }, undefined, undefined, () => setDispatchStage(next.dispatchId, "verify"),
      );
      if (iteration === killAt) {
        assert.equal(await Promise.race([waiting, finishing]), undefined, "expected verification backoff");
        t.mock.timers.reset();
        assert.ok(markActiveForWorkerCanceled(s.workerId!, "crash-recovered"));
        await restart();
        const blocked = await getValidationBlockMessageForBase(f.base, "auto");
        if (iteration === 1) assert.equal(blocked, null);
        else assert.match(blocked ?? "", /blocked by validation/);
        continue;
      }
      const result = await finishing;
      const decision = decideFinalizeResult(result.action === "continue"
        ? { action: "continue", failureDetail: s.pendingVerificationRetry?.failureContext }
        : result.action === "break" ? { action: "break", reason: result.reason } : { action: "next" });
      assert.notEqual(decision.action, "complete");
      const outcome = decision.action === "retry" ? "retry" : decision.action === "stop" ? "failed" : "completed";
      await settleIterationRun({ ...unit, dispatchId: next.dispatchId }, outcome,
        "ledgerErrorSummary" in decision ? decision.ledgerErrorSummary : "iteration-complete", false, {
          markFailed, markCompleted, logWriteFailure(error) { throw error; },
          completeActiveUnit: f.orchestrator.completeActiveUnit.bind(f.orchestrator),
          retryActiveUnit: f.orchestrator.retryActiveUnit.bind(f.orchestrator),
          abandonActiveUnit: f.orchestrator.abandonActiveUnit.bind(f.orchestrator),
        });
    }
    assert.equal(getRecentForUnit(unit.unitId).length, 2);
    assert.ok(historyAtSecondCheck, "pre-verification must retain the first retry until the second verdict is checked");
    await restart();
    assert.match(await getValidationBlockMessageForBase(f.base, "auto") ?? "", /blocked by validation/);
    assert.equal((await f.orchestrator.advance()).kind, "blocked");
    assert.equal(getRecentForUnit(unit.unitId).length, 2);
  });
}

test("#3250: ship stays blocked while auto can run the stored validation", async (t) => {
  const { f, unit } = validationFixture(t);
  assert.equal(await getValidationBlockMessageForBase(f.base, "ship"), null);
  assert.equal((await f.orchestrator.advance()).kind, "advanced");
  insertAssessment({
    path: "milestones/M001/M001-VALIDATION.md", milestoneId: "M001",
    status: attention, scope: "milestone-validation", fullContent: `verdict: ${attention}`,
  });
  storeUnitRetry(unit.unitType, { unitId: unit.unitId, attempt: 1, failureContext: attention });
  assert.equal(await getValidationBlockMessageForBase(f.base, "auto"), null);
  for (const command of ["ship", "ship --force"]) {
    assert.match(await getValidationBlockMessageForBase(f.base, command) ?? "", /blocked by validation/);
  }
});

test("retryActiveUnit clears in-flight idempotency without marking the unit finalized", async (t) => {
  const f = makeFixture();
  t.after(() => f.cleanup());

  const first = await f.orchestrator.advance();
  assert.equal(first.kind, "advanced");
  if (first.kind !== "advanced") throw new Error("expected first advance");

  await f.orchestrator.retryActiveUnit(first.unit);
  const second = await f.orchestrator.advance();

  assert.equal(second.kind, "advanced");
  if (second.kind !== "advanced") throw new Error("expected retry advance");
  assert.deepEqual(second.unit, first.unit);
  assert.ok(f.journalNames().includes("unit-retry"));
});

// #2198: the finalize-retry recurrence is known to be non-progressing, so the
// trip must pause with the concrete finalize-failure cause instead of wedging
// behind a generic notice + `--resume-wedge` acknowledgement. The signature
// ledger still re-trips an unchanged re-entry.
test("retryActiveUnit pauses with the finalize cause when finalize-retry trips the liveness backstop", async (t) => {
  const notifications: Array<[string, string]> = [];
  const f = makeFixture();
  t.after(() => f.cleanup());
  (f.ctx.ctx as any).ui.notify = (message: string, level: string) => {
    // The first advance renders the fixture's hand-written projections again
    // and reports that as a warning; only the pause errors are under test.
    if (level === "error") notifications.push([message, level]);
  };

  const cause = "finalize-retry: source-integrity inconclusive: host snapshot no longer matches closeout evidence";
  const first = await f.orchestrator.advance();
  assert.equal(first.kind, "advanced");
  if (first.kind !== "advanced") throw new Error("expected first advance");
  await f.orchestrator.settle(first.dispatchId, "retry", cause);
  assert.notEqual(f.orchestrator.getStatus().phase, "stopped");
  assert.equal(notifications.length, 0, "first failure must allow a retry");

  const second = await f.orchestrator.advance();
  assert.equal(second.kind, "advanced");
  if (second.kind !== "advanced") throw new Error("expected retry advance");
  await f.orchestrator.settle(second.dispatchId, "retry", cause);

  assert.equal(f.orchestrator.getStatus().phase, "stopped");
  const pause = notifications.find(([message, level]) => level === "error" && /pausing auto-mode/.test(message));
  assert.ok(pause, "the trip must pause with the concrete finalize cause");
  assert.match(pause[0], /failed finalize twice with identical inputs/);
  assert.ok(pause[0].includes(cause));
  assert.doesNotMatch(pause[0], /liveness backstop tripped/);
  const wedge = getOpenWedge(normalizeRealPath(f.base));
  assert.equal(wedge.ok, true);
  assert.equal(wedge.ok ? wedge.wedge : null, null, "no wedge record may gate plain /gsd auto re-entry");

  assert.equal((await f.orchestrator.resume()).kind, "resumed");
  const resumed = await f.orchestrator.advance();
  assert.equal(resumed.kind, "advanced", "plain resume must redispatch without wedge acknowledgement");
  if (resumed.kind !== "advanced") throw new Error("expected resumed dispatch");
  assert.deepEqual(resumed.unit, first.unit);
  await f.orchestrator.settle(resumed.dispatchId, "retry", cause);
  assert.equal(f.orchestrator.getStatus().phase, "stopped");
  assert.equal(notifications.length, 2, "one unchanged resumed failure must pause again");
  assert.equal(notifications[1][0], pause[0]);
  assert.deepEqual(getOpenWedge(normalizeRealPath(f.base)), { ok: true, wedge: null });
  t.diagnostic(JSON.stringify({ scenario: "finalize-retry then plain resume", notifications, wedge: getOpenWedge(normalizeRealPath(f.base)), resumedUnit: resumed.unit }));
});

/** One failed Attempt with its stored recovery route, closed the way the auto loop closes a retry. */
async function closeRetriedAttempt(
  f: Fixture,
  key: string,
  failureKind: "transient-execution" | "plan-invalid" | "tool-schema",
  retryOfAttemptId?: string,
): Promise<string> {
  const next = await f.orchestrator.advance();
  assert.equal(next.kind, "advanced", JSON.stringify(next));
  if (next.kind !== "advanced") throw new Error("expected an advance");
  const attempt = claimTaskAttempt({
    invocation: internalExecutionInvocation(`test:retry-guard:${key}:claim`),
    task: { milestoneId: "M001", sliceId: "S01", taskId: "T01" },
    workerId: f.session.workerId!,
    milestoneLeaseToken: f.session.milestoneLeaseToken!,
    coordinationDispatchId: next.dispatchId,
    ...(retryOfAttemptId ? { retryOfAttemptId } : {}),
  });
  const settled = settleTaskAttempt({
    invocation: internalExecutionInvocation(`test:retry-guard:${key}:settle`),
    attemptId: attempt.attemptId,
    outcome: "failed",
    failureClass: failureKind,
    summary: key,
    output: {},
  });
  const recovery = recordFailureAndSelectRecovery({
    invocation: internalExecutionInvocation(`test:retry-guard:${key}:route`),
    attemptId: attempt.attemptId,
    resultId: settled.resultId,
    owner: "agent",
    classification: { failureKind },
    summary: key,
    evidence: { source: "test" },
    rationale: key,
  });
  await closeRetry(f, next.dispatchId, `task-recovery-${recovery.action}`);
  return attempt.attemptId;
}

/** The auto loop's retry closeout. The Attempt settlement already ended the dispatch row. */
async function closeRetry(f: Fixture, dispatchId: number | null, reason: string): Promise<void> {
  await settleIterationRun(
    { dispatchId, unitType: "execute-task", unitId: "M001/S01/T01" },
    "retry",
    reason,
    true,
    {
      markFailed: () => { throw new Error("the dispatch row is already settled"); },
      markCompleted: () => { throw new Error("a retry must not complete the dispatch row"); },
      logWriteFailure: (err) => { throw err; },
      retryActiveUnit: f.orchestrator.retryActiveUnit.bind(f.orchestrator),
    },
  );
}

type RetryFailure = readonly [command: string, exitCode: number] | "missing-a" | "missing-b" | "missing-c"
  | "transient-execution" | "tool-schema";

// Drive the real dispatch, Attempt, verification and recovery paths. Only the
// executor outcome and the host checks are controlled by each test.
function retryFixture(t: TestContext) {
  const f = makeFixture();
  t.after(() => f.cleanup());
  insertTask({ id: "T01", sliceId: "S01", milestoneId: "M001", status: "active", keyFiles: ["index.js"] });
  const errors: string[] = [];
  f.ctx.ctx.ui.notify = (message, level) => { if (level === "error") errors.push(message); };
  let retryOfAttemptId: string | undefined;
  let runs = 0;

  async function fail(failure: RetryFailure) {
    runs++;
    f.session.pendingVerificationRetry = null; // consumed at dispatch
    if (failure === "transient-execution" || failure === "tool-schema") {
      retryOfAttemptId = await closeRetriedAttempt(f, `executor-${runs}`, failure, retryOfAttemptId);
      return "retry";
    }
    const next = await f.orchestrator.advance();
    assert.equal(next.kind, "advanced", JSON.stringify(next));
    const attempt = claimTaskAttempt({
      invocation: internalExecutionInvocation(`test:verify:${next.dispatchId}:claim`),
      task: { milestoneId: "M001", sliceId: "S01", taskId: "T01" },
      workerId: f.session.workerId!,
      milestoneLeaseToken: f.session.milestoneLeaseToken!,
      coordinationDispatchId: next.dispatchId,
      retryOfAttemptId,
    });
    retryOfAttemptId = attempt.attemptId;
    settleTaskAttempt({
      invocation: internalExecutionInvocation(`test:verify:${next.dispatchId}:settle`),
      attemptId: attempt.attemptId, outcome: "succeeded", failureClass: "none", summary: "ready", output: {},
    });
    assert.equal(getDispatchById(next.dispatchId)?.error_summary, null);
    f.session.currentUnit = { type: next.unit.unitType, id: next.unit.unitId, startedAt: Date.now() };
    const [command, exitCode] = typeof failure === "string" ? ["npm test", 0] : failure;
    const result = await runPostUnitVerification({
      s: f.session, ctx: f.ctx.ctx, pi: f.ctx.pi,
      runVerificationGate: () => ({
        passed: exitCode === 0, discoverySource: "task-plan", timestamp: Date.now(),
        checks: [{ command, exitCode, stdout: "", stderr: `pid ${next.dispatchId}`, durationMs: next.dispatchId }],
      }),
      runPostExecutionChecks: () => ({
        status: "fail", durationMs: 1,
        checks: [{ category: "import", target: "index.js", passed: false, blocking: true, message: `./${failure}.js` }],
      }),
    }, async () => assert.fail("unexpected verification pause"));
    if (result === "retry") await closeRetry(f, next.dispatchId, "finalize-retry");
    return result;
  }

  async function runUntilStop(sequence: readonly RetryFailure[]) {
    for (const failure of sequence) {
      const result = await fail(failure);
      if (result === "abort" || f.orchestrator.getStatus().phase === "stopped") return runs;
    }
    assert.fail("expected a pause or abort");
  }
  return { f, errors, fail, runUntilStop };
}

for (const { scenario, second, third } of [
  { scenario: "the same command and exit code pause with the cause despite changing output", second: ["npm test", 1], third: undefined },
  { scenario: "different commands allow the second retry", second: ["npm run lint", 1], third: ["npm test", 1] },
  { scenario: "a changed exit code allows the second retry", second: ["npm test", 2], third: ["npm test", 2] },
  { scenario: "even three distinct failures exhaust the two retries", second: ["npm run lint", 2], third: ["npm run build", 3] },
] as const) {
  test(`host verification retry: ${scenario}`, async (t) => {
    const { f, errors, fail } = retryFixture(t);
    assert.equal(await fail(["npm test", 1]), "retry");
    assert.notEqual(f.orchestrator.getStatus().phase, "stopped");
    assert.equal(await fail(second), "retry");
    if (!third) {
      assert.equal(f.orchestrator.getStatus().phase, "stopped");
      assert.match(errors.join("\n"), /failed finalize twice with identical inputs: npm test#1/);
      return;
    }
    assert.doesNotMatch(errors.join("\n"), /identical inputs/);
    assert.notEqual(f.orchestrator.getStatus().phase, "stopped");
    assert.equal(await fail(third), "abort");
    assert.ok(f.session.lastTaskRecoveryAbortId);
  });
}

test("finalize display: the pause shows a clean, single-line cause of at most 200 characters", async (t) => {
  const { errors, runUntilStop } = retryFixture(t);
  const escape = String.fromCharCode(27);
  const command = ["npm", escape + "[31mtest" + escape + "[0m", "\n", "x".repeat(2000)].join(" ");
  const failure = [command, 1] as const;
  assert.equal(await runUntilStop([failure, failure]), 2);
  const notice = errors.find(message => message.includes("failed finalize twice"));
  assert.ok(notice);
  assert.doesNotMatch(notice, /[\p{Cc}\u2028\u2029]/u);
  assert.match(notice, /identical inputs: npm test x{190}…\./);
});

test("finalize display: commands that differ beyond the displayed prefix still get a second retry", async (t) => {
  const { errors, runUntilStop } = retryFixture(t);
  const prefix = "npm test " + "x".repeat(2000);
  assert.equal(await runUntilStop([[prefix + "a", 1], [prefix + "b", 1], ["npm test", 1]]), 3);
  assert.doesNotMatch(errors.join("\n"), /identical inputs/);
});

const firstCheck = ["npm test", 1] as const;
const secondCheck = ["npm test", 2] as const;
const thirdCheck = ["npm test", 3] as const;
const executorFailure = "transient-execution";

for (const { scenario, sequence, runs, notice } of [
  { scenario: "executor failure after a check", sequence: [firstCheck, executorFailure, firstCheck, firstCheck],
    runs: 2, notice: /failed finalize again\. Its automatic retries are used up/ },
  { scenario: "check after an executor failure", sequence: [executorFailure, firstCheck, executorFailure, secondCheck],
    runs: 2, notice: /failed finalize again: npm test#1/ },
  { scenario: "executor failure after two different checks", sequence: [firstCheck, secondCheck, executorFailure, thirdCheck],
    runs: 3, notice: /failed finalize again/ },
  { scenario: "different post-execution failures", sequence: ["missing-a", "missing-b", "missing-c"],
    runs: 3, notice: null },
  { scenario: "repeated post-execution failure", sequence: ["missing-a", "missing-a"],
    runs: 2, notice: /identical inputs: \[import\] index.js: \.\/missing-a\.js/ },
] as const) {
  test(`finalize retry: ${scenario}`, async (t) => {
    const { f, errors, runUntilStop } = retryFixture(t);
    assert.equal(await runUntilStop(sequence), runs);
    if (notice) assert.match(errors.join("\n"), notice);
    else {
      assert.doesNotMatch(errors.join("\n"), /identical inputs/);
      assert.ok(f.session.lastTaskRecoveryAbortId);
    }
  });
}

// Only two different checks may use a third run, even when another failure
// kind still has its own recovery budget.
const retryChecks = new Set<RetryFailure>([firstCheck, secondCheck, "missing-a", "missing-b"]);
const retryFailures = [...retryChecks, executorFailure, "tool-schema"] as const;
for (const first of retryFailures) {
  for (const second of retryFailures) {
    test(`finalize retry limit: ${first} then ${second}`, async (t) => {
      const { runUntilStop } = retryFixture(t);
      const differentChecks = first !== second && retryChecks.has(first) && retryChecks.has(second);
      assert.equal(await runUntilStop([first, second, thirdCheck]), differentChecks ? 3 : 2);
    });
  }
}

test("#3249: the stored one-time replan after an earlier retry does not stop auto-mode, but its repeat does", async (t) => {
  const f = makeFixture();
  t.after(() => f.cleanup());

  const retried = await closeRetriedAttempt(f, "earlier-retry", "transient-execution");
  assert.notEqual(f.orchestrator.getStatus().phase, "stopped");
  await closeRetriedAttempt(f, "blocker", "plan-invalid", retried);
  assert.notEqual(f.orchestrator.getStatus().phase, "stopped", "the allowed replan is not a repeat of the earlier retry");

  await closeRetry(f, null, "task-recovery-replan");
  assert.equal(f.orchestrator.getStatus().phase, "stopped", "the same stored replan again is an endless loop");
});

test("#3249: a replan retry without a stored replan still counts as a repeat", async (t) => {
  const f = makeFixture();
  t.after(() => f.cleanup());

  await closeRetriedAttempt(f, "earlier-retry", "transient-execution");
  await closeRetry(f, null, "task-recovery-replan");

  assert.equal(f.orchestrator.getStatus().phase, "stopped");
});

test("#3249: the stored replan does not reset the count of an earlier retry", async (t) => {
  const f = makeFixture();
  t.after(() => f.cleanup());

  const retried = await closeRetriedAttempt(f, "earlier-retry", "transient-execution");
  await closeRetriedAttempt(f, "blocker", "plan-invalid", retried);
  await closeRetry(f, null, "task-recovery-retry");

  assert.equal(f.orchestrator.getStatus().phase, "stopped");
});

test("#3249: a second plain retry of the same unit still stops", async (t) => {
  const f = makeFixture();
  t.after(() => f.cleanup());

  const retried = await closeRetriedAttempt(f, "first-retry", "transient-execution");
  await closeRetriedAttempt(f, "second-retry", "transient-execution", retried);

  assert.equal(f.orchestrator.getStatus().phase, "stopped");
});

test("settle canceled clears a deferred dispatch claim without finalizing the unit", async (t) => {
  const f = makeFixture();
  t.after(() => f.cleanup());

  const first = await f.orchestrator.advance();
  assert.equal(first.kind, "advanced");
  if (first.kind !== "advanced") throw new Error("expected first advance");

  await f.orchestrator.settle(first.dispatchId, "canceled", "deferred-closeout");
  const second = await f.orchestrator.advance();

  assert.equal(f.orchestrator.getStatus().activeUnit?.unitId, first.unit.unitId);
  assert.equal(second.kind, "advanced");
  if (second.kind !== "advanced") throw new Error("expected deferred unit to re-advance");
  assert.deepEqual(second.unit, first.unit);
  assert.notEqual(second.dispatchId, first.dispatchId);
  assert.equal(f.journalNames().includes("unit-finalized"), false);
  const wedge = getOpenWedge(normalizeRealPath(f.base));
  assert.equal(wedge.ok, true);
  assert.equal(wedge.ok ? wedge.wedge : null, null);
});

test("abandonActiveUnit clears an abnormal exit so the same unit can advance again", async (t) => {
  const f = makeFixture();
  t.after(() => f.cleanup());

  const first = await f.orchestrator.advance();
  assert.equal(first.kind, "advanced");
  if (first.kind !== "advanced") throw new Error("expected first advance");

  await f.orchestrator.abandonActiveUnit(first.unit, "unit execution crashed");
  const second = await f.orchestrator.advance();

  assert.equal(second.kind, "advanced");
  if (second.kind !== "advanced") throw new Error("expected re-advance after abandonment");
  assert.deepEqual(second.unit, first.unit);
  assert.ok(f.journalNames().includes("unit-abandon"));
});

test("#2212: abandonActiveUnit aborts the turn hosting a pending elicitation and clears in-flight tool entries", async (t) => {
  const f = makeFixture();
  t.after(() => f.cleanup());
  t.after(() => clearInFlightTools());

  // Simulate the abandoned turn: still alive (not idle — a pending
  // ask_user_questions dialog is mounted) with the interactive tool in flight.
  const extCtx = f.ctx.ctx as { isIdle: () => boolean; abort: () => void };
  let abortCalls = 0;
  extCtx.isIdle = () => false;
  extCtx.abort = () => {
    abortCalls += 1;
  };
  markToolStart("tc-2212-pending-question", true, "ask_user_questions");
  assert.equal(hasInteractiveToolInFlight(), true, "precondition: interactive elicitation in flight");

  const first = await f.orchestrator.advance();
  assert.equal(first.kind, "advanced");
  if (first.kind !== "advanced") throw new Error("expected first advance");

  await f.orchestrator.abandonActiveUnit(first.unit, "verify-gate wedge");

  // The abort is what dismisses the mounted dialog: the tool's abort signal
  // makes showInterviewRound finish and unmount (mechanism pinned in
  // shared/tests/interview-abort-dismiss.test.ts).
  assert.equal(abortCalls, 1, "unit-abandon must abort the turn hosting the pending elicitation");
  assert.equal(hasInteractiveToolInFlight(), false, "unit-abandon must clear the interactive in-flight watchdog exemption");
  assert.equal(getInFlightToolCount(), 0, "unit-abandon must clear stale in-flight tool entries");
  assert.ok(f.journalNames().includes("unit-abandon"));
});

test("retryActiveUnit clears finalized same-unit guard for post-hook retries", async (t) => {
  const f = makeFixture();
  t.after(() => f.cleanup());

  const first = await f.orchestrator.advance();
  assert.equal(first.kind, "advanced");
  if (first.kind !== "advanced") throw new Error("expected first advance");

  await f.orchestrator.completeActiveUnit(first.unit);
  await f.orchestrator.retryActiveUnit(first.unit);
  const second = await f.orchestrator.advance();

  assert.equal(second.kind, "advanced");
  if (second.kind !== "advanced") throw new Error("expected retry advance");
  assert.deepEqual(second.unit, first.unit);
  const names = f.journalNames();
  assert.ok(names.includes("unit-finalized"));
  assert.ok(names.includes("unit-retry"));
});

test("resume() keeps an in-flight UnitRun skip, then resumes the claimed row", async (t) => {
  const f = makeFixture();
  t.after(() => f.cleanup());

  const first = await f.orchestrator.advance();
  f.session.unitExecutionInFlight = true;
  const idempotent = await f.orchestrator.advance();
  const resumed = await f.orchestrator.resume();
  f.session.unitExecutionInFlight = false;
  const next = await f.orchestrator.advance();

  assert.equal(first.kind, "advanced");
  if (first.kind !== "advanced") throw new Error("expected first advance");
  assert.equal(idempotent.kind, "skipped");
  assert.equal(resumed.kind, "resumed");
  assert.equal(next.kind, "advanced");
  if (next.kind !== "advanced") throw new Error("expected resume advance");
  assert.equal(next.dispatchId, first.dispatchId);
});

test("start() does not skip-string-match a claimed UnitRun after restart", async (t) => {
  const f = makeFixture();
  t.after(() => f.cleanup());

  const first = await f.orchestrator.advance();
  f.session.unitExecutionInFlight = true;
  const idempotent = await f.orchestrator.advance();
  const restarted = await f.orchestrator.start(SESSION_CONTEXT);
  f.session.unitExecutionInFlight = false;
  const next = await f.orchestrator.advance();

  assert.equal(first.kind, "advanced");
  if (first.kind !== "advanced") throw new Error("expected first advance");
  assert.equal(idempotent.kind, "skipped");
  assert.equal(restarted.kind, "started");
  assert.equal(next.kind, "advanced");
  if (next.kind !== "advanced") throw new Error("expected restarted advance");
  assert.equal(next.dispatchId, first.dispatchId);
});

test("stop() cancels the UnitRun so advance can claim again", async (t) => {
  const f = makeFixture();
  t.after(() => f.cleanup());

  const first = await f.orchestrator.advance();
  f.session.unitExecutionInFlight = true;
  const idempotent = await f.orchestrator.advance();
  const stopped = await f.orchestrator.stop("reset");
  f.session.unitExecutionInFlight = false;
  const second = await f.orchestrator.advance();

  assert.equal(first.kind, "advanced");
  if (first.kind !== "advanced") throw new Error("expected first advance");
  assert.equal(idempotent.kind, "skipped");
  assert.equal(stopped.kind, "stopped");
  assert.equal(second.kind, "advanced");
  if (second.kind !== "advanced") throw new Error("expected post-stop advance");
  assert.notEqual(second.dispatchId, first.dispatchId);
});

test("idempotent path journals advance-skipped and records a health snapshot", async (t) => {
  const f = makeFixture();
  t.after(() => f.cleanup());

  await f.orchestrator.advance();
  f.session.unitExecutionInFlight = true;
  await f.orchestrator.advance();

  assert.ok(f.journalNames().includes("advance-skipped"));
});

test("a new orchestrator resumes the claimed UnitRun instead of skip-string-matching", async (t) => {
  const f = makeFixture();
  t.after(() => f.cleanup());

  const first = await f.orchestrator.advance();
  assert.equal(first.kind, "advanced");
  if (first.kind !== "advanced") throw new Error("expected first advance");

  const restarted = createAutoOrchestrator(f.ctx);
  const second = await restarted.advance();

  assert.equal(second.kind, "advanced");
  if (second.kind !== "advanced") throw new Error("expected UnitRun resume");
  assert.equal(second.dispatchId, first.dispatchId);
  assert.equal(second.unit.unitId, first.unit.unitId);
  assert.equal(restarted.getStatus().activeUnit?.unitId, first.unit.unitId);
});

// ─── Stuck-loop ring buffer (issue #5787) ──────────────────────────────────

test("advance() routes a lost-lock error through recovery and journals an outcome", async (t) => {
  const f = makeFixture();
  t.after(() => f.cleanup());

  // Release the lock so ensureLockOwnership() sees missing-metadata and throws,
  // exercising the catch → classifyAutoAdvanceFailure → result-mapping branch.
  releaseSessionLock(f.base);
  // Remove the lockfile artifact so getSessionLockStatus returns !valid.
  try { rmSync(join(f.base, ".gsd", "auto.lock"), { force: true }); } catch { /* */ }
  try { rmSync(join(f.base, ".gsd.lock"), { recursive: true, force: true }); } catch { /* */ }

  const result = await f.orchestrator.advance();

  // classifyFailure maps a generic Error to a recovery action; the orchestrator
  // surfaces it as paused/stopped/error and journals the corresponding event.
  assert.ok(["paused", "stopped", "error"].includes(result.kind), `unexpected kind ${result.kind}`);
  const names = f.journalNames();
  assert.ok(
    names.includes("advance-paused") || names.includes("advance-stopped") || names.includes("advance-error"),
    "recovery must journal an advance-paused/stopped/error event",
  );
});

test("projection lock classification survives the paused result boundary", () => {
  const nativeError = new Error("native projection root identity locking failed", {
    cause: new Error("projection root operation failed: The process cannot access the file (os error 32)"),
  });

  const result = classifyAutoAdvanceFailure({ error: nativeError });

  assert.equal(result.kind, "paused");
  if (result.kind !== "paused") throw new Error("expected paused projection-lock recovery");
  assert.equal(result.failureKind, "projection-lock-transient");
  assert.ok(result.backoffMs && result.backoffMs.length > 0);
  assert.equal(result.reason, "Projection root busy: native projection root identity locking failed");
});

test("advance() propagates projection observation lock failures as typed pauses (#2001)", async (t) => {
  const f = makeFixture();
  t.after(() => f.cleanup());
  const nativeError = new Error("native projection root identity locking failed", {
    cause: new Error("projection root operation failed: The process cannot access the file (os error 32)"),
  });
  const restoreProjectionObservation = _setPreserveProjectionChangesFnForTests(async () => {
    throw nativeError;
  });
  t.after(restoreProjectionObservation);

  const result = await f.orchestrator.advance();

  assert.equal(result.kind, "paused");
  if (result.kind !== "paused") throw new Error("expected paused projection-lock recovery");
  assert.equal(result.failureKind, "projection-lock-transient");
  assert.ok(result.backoffMs && result.backoffMs.length > 0);
  assert.equal(result.reason, "Projection root busy: native projection root identity locking failed");
  assert.equal(f.orchestrator.getStatus().phase, "paused");
  assert.ok(f.journalNames().includes("advance-paused"));
  assert.ok(!f.journalNames().includes("advance-blocked"));
});

test("advance() blocks dispatch while a tracked projection changed outside GSD is held", async (t) => {
  const f = makeFixture();
  t.after(() => f.cleanup());
  const heldPath = join(f.base, ".gsd", "PROJECT.md");
  writeFileSync(heldPath, "# Project\n\nPulled from a teammate.\n");
  const restoreProjectionObservation = _setPreserveProjectionChangesFnForTests(async () => ({
    preserved: [],
    refreshedPassthrough: [],
    held: [heldPath],
    errors: [],
  }));
  t.after(restoreProjectionObservation);

  const result = await f.orchestrator.advance();

  assert.equal(result.kind, "blocked");
  if (result.kind !== "blocked") return;
  assert.match(result.reason, /changed outside GSD: \.gsd\/PROJECT\.md\..*\/gsd recover.*\/gsd rebuild markdown/s);
  assert.ok(f.journalNames().includes("advance-blocked"));
  assert.ok(!f.journalNames().includes("advance"));
});

test("advance() settles a pending flat-phase migration before the projection hold observes the tree", async (t) => {
  // The session_start migration can still be pending at the first dispatch.
  // The hold must not see the legacy files it is about to move.
  const f = makeFixture();
  t.after(() => f.cleanup());
  assert.equal(needsFlatPhaseMigration(f.base), true, "fixture must start in the legacy layout");
  let pendingAtHold: boolean | undefined;
  const restoreProjectionObservation = _setPreserveProjectionChangesFnForTests(async () => {
    pendingAtHold = needsFlatPhaseMigration(f.base);
    return { preserved: [], refreshedPassthrough: [], held: [], errors: [] };
  });
  t.after(restoreProjectionObservation);

  await f.orchestrator.advance();

  assert.equal(pendingAtHold, false, "the layout must be settled before the hold runs");
});

// ─────────────────────────────────────────────────────────────────────────────
// closeout regression: live-base resolver after worktree cleanup
// ─────────────────────────────────────────────────────────────────────────────

test("live orchestrator base resolver prefers live project root after worktree cleanup", (t) => {
  const projectRoot = mkdtempSync(join(tmpdir(), "gsd-orch-root-"));
  const staleWorktreeRoot = join(projectRoot, ".gsd", "worktrees", "M002");
  mkdirSync(join(staleWorktreeRoot, ".bg-shell"), { recursive: true });
  t.after(() => { try { rmSync(projectRoot, { recursive: true, force: true }); } catch { /* */ } });

  assert.equal(
    resolveLiveOrchestratorBasePath({
      capturedBasePath: staleWorktreeRoot,
      runtimeBasePath: projectRoot,
      sessionBasePath: projectRoot,
      originalBasePath: projectRoot,
    }),
    projectRoot,
  );
});

test("live orchestrator base resolver keeps a captured active git worktree", (t) => {
  const projectRoot = mkdtempSync(join(tmpdir(), "gsd-orch-worktree-"));
  const worktreeRoot = join(projectRoot, ".gsd", "worktrees", "M003");
  mkdirSync(worktreeRoot, { recursive: true });
  writeFileSync(join(worktreeRoot, ".git"), "gitdir: /tmp/gsd-orch-worktree/.git/worktrees/M003\n");
  t.after(() => { try { rmSync(projectRoot, { recursive: true, force: true }); } catch { /* */ } });

  assert.equal(
    resolveLiveOrchestratorBasePath({
      capturedBasePath: worktreeRoot,
      runtimeBasePath: projectRoot,
    }),
    worktreeRoot,
  );
});

// ─────────────────────────────────────────────────────────────────────────────
// Dispatch-decision parity (#5789) — formerly the createWiredDispatchAdapter
// tests. These exercise the exported pure decideOrchestratorDispatch helper.
// ─────────────────────────────────────────────────────────────────────────────

test("decideOrchestratorDispatch forwards session-derived dispatch inputs identically to runDispatch", async (t) => {
  openDispatchDecisionDatabase(t);
  const stateSnapshot = makeState();

  const captured: DispatchContext[] = [];
  const captureRule: UnifiedRule = {
    name: "test-capture",
    when: "dispatch",
    evaluation: "first-match",
    where: async (ctx: DispatchContext) => {
      captured.push(ctx);
      return {
        action: "dispatch" as const,
        unitType: "execute-task",
        unitId: "T01",
        prompt: "parity-fixture",
      };
    },
    then: (r: unknown) => r,
  };
  setRegistry(new RuleRegistry([captureRule]));

  try {
    const fakeModelRegistry = {
      getAll: () => [],
      getAvailable: () => [],
      getProviderAuthMode: (_provider: string) => "apiKey" as const,
    };
    const ctx = {
      model: {
        provider: "anthropic",
        baseUrl: "https://api.anthropic.com",
        contextWindow: 200_000,
      },
      modelRegistry: fakeModelRegistry,
    } as never;
    const pi = {
      getActiveTools: () => ["read_file", "write_file"],
    } as never;
    const basePath = "/tmp/parity-fixture";

    // Path A — the orchestrator's pure dispatch decision.
    const adapterResult = await decideOrchestratorDispatch(ctx, pi, basePath, undefined, { stateSnapshot });

    // Path B — direct resolveDispatch call mirroring phases.ts:runDispatch.
    const prefs = undefined;
    const provider = (ctx as { model?: { provider?: string } }).model?.provider;
    const authMode = provider && typeof fakeModelRegistry.getProviderAuthMode === "function"
      ? fakeModelRegistry.getProviderAuthMode(provider)
      : undefined;
    const activeTools = ["read_file", "write_file"];
    const structuredQuestionsAvailable: "true" | "false" =
      prefs !== undefined && (prefs as { planning_depth?: string }).planning_depth === "deep"
        ? "false"
        : supportsStructuredQuestions(activeTools, {
            authMode,
            baseUrl: (ctx as { model?: { baseUrl?: string } }).model?.baseUrl,
          })
          ? "true"
          : "false";

    const builtDirectCtx: DispatchContext = {
      basePath,
      mid: stateSnapshot.activeMilestone!.id,
      midTitle: stateSnapshot.activeMilestone!.title,
      state: stateSnapshot,
      prefs,
      structuredQuestionsAvailable,
      sessionContextWindow: 200_000,
      sessionProvider: "anthropic",
      modelRegistry: fakeModelRegistry,
    };
    const directAction = await resolveDispatch(builtDirectCtx);

    assert.equal(captured.length, 2, "expected two captured dispatch contexts");
    const [adapterCtx, directCtx] = captured;

    assert.equal(adapterCtx.structuredQuestionsAvailable, directCtx.structuredQuestionsAvailable);
    assert.equal(adapterCtx.sessionContextWindow, directCtx.sessionContextWindow);
    assert.equal(adapterCtx.sessionProvider, directCtx.sessionProvider);
    assert.equal(adapterCtx.modelRegistry, directCtx.modelRegistry);
    assert.equal(adapterCtx.basePath, directCtx.basePath);
    assert.equal(adapterCtx.mid, directCtx.mid);
    assert.equal(adapterCtx.midTitle, directCtx.midTitle);

    if (!adapterResult || !("unitType" in adapterResult)) {
      assert.fail("expected adapter result to be a dispatch decision");
    }
    assert.equal(adapterResult.unitType, "execute-task");
    assert.equal(adapterResult.unitId, "T01");
    assert.equal(adapterResult.reason, "test-capture");
    assert.equal(directAction.action, "dispatch");
    if (directAction.action === "dispatch") {
      assert.equal(directAction.unitType, adapterResult.unitType);
      assert.equal(directAction.unitId, adapterResult.unitId);
      assert.equal(directAction.matchedRule, adapterResult.reason);
    }
  } finally {
    resetRegistry();
  }
});

test("decideOrchestratorDispatch prefers caller-supplied dispatch inputs over ctx-derived values", async (t) => {
  openDispatchDecisionDatabase(t);
  const stateSnapshot = makeState();
  const captured: DispatchContext[] = [];
  const captureRule: UnifiedRule = {
    name: "test-capture-overrides",
    when: "dispatch",
    evaluation: "first-match",
    where: async (ctx: DispatchContext) => {
      captured.push(ctx);
      return {
        action: "dispatch" as const,
        unitType: "execute-task",
        unitId: "T01",
        prompt: "override-fixture",
      };
    },
    then: (r: unknown) => r,
  };
  setRegistry(new RuleRegistry([captureRule]));

  try {
    const ctxModelRegistry = {
      getAll: () => [],
      getAvailable: () => [],
      getProviderAuthMode: (_provider: string) => "apiKey" as const,
    };
    const overrideModelRegistry = {
      getAll: () => [],
      getAvailable: () => [],
      getProviderAuthMode: (_provider: string) => "oauth" as const,
    };
    const ctx = {
      model: {
        provider: "anthropic",
        baseUrl: "https://api.anthropic.com",
        contextWindow: 200_000,
      },
      modelRegistry: ctxModelRegistry,
    } as never;
    const pi = { getActiveTools: () => [] } as never;
    const session = { basePath: "/tmp/session-fixture" } as never;

    const result = await decideOrchestratorDispatch(ctx, pi, "/tmp/parity-fixture", undefined, {
      stateSnapshot,
      session,
      structuredQuestionsAvailable: "true",
      sessionContextWindow: 500_000,
      sessionProvider: "openai",
      modelRegistry: overrideModelRegistry,
    });

    assert.ok(result);
    assert.equal(captured.length, 1, "expected one captured dispatch context");
    assert.equal(captured[0].structuredQuestionsAvailable, "true");
    assert.equal(captured[0].sessionContextWindow, 500_000);
    assert.equal(captured[0].sessionProvider, "openai");
    assert.equal(captured[0].modelRegistry, overrideModelRegistry);
    assert.equal(captured[0].session, session);
    assert.equal(captured[0].basePath, "/tmp/session-fixture");
  } finally {
    resetRegistry();
  }
});

test("decideOrchestratorDispatch forwards constructor session when advance input omits session", async (t) => {
  openDispatchDecisionDatabase(t);
  const stateSnapshot = makeState();
  const captured: DispatchContext[] = [];
  const captureRule: UnifiedRule = {
    name: "test-session-fallback",
    when: "dispatch",
    evaluation: "first-match",
    where: async (ctx: DispatchContext) => {
      captured.push(ctx);
      return {
        action: "dispatch" as const,
        unitType: "execute-task",
        unitId: "T01",
        prompt: "session-fallback-fixture",
      };
    },
    then: (r: unknown) => r,
  };
  setRegistry(new RuleRegistry([captureRule]));

  try {
    const ctx = { model: {}, modelRegistry: { getAll: () => [], getAvailable: () => [] } } as never;
    const pi = { getActiveTools: () => [] } as never;
    const session = {
      basePath: "/tmp/worktree-fixture",
      originalBasePath: "/tmp/project-fixture",
      currentMilestoneId: "M001",
    } as never;

    const result = await decideOrchestratorDispatch(ctx, pi, "/tmp/project-fixture", session, { stateSnapshot });

    assert.ok(result);
    assert.equal(captured.length, 1, "expected one captured dispatch context");
    assert.equal(captured[0].session, session);
    assert.equal(captured[0].basePath, "/tmp/worktree-fixture");
  } finally {
    resetRegistry();
  }
});

test("decideOrchestratorDispatch evaluates deep pre-planning rules without an active milestone", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "gsd-orchestrator-no-active-"));
  t.after(() => {
    resetRegistry();
    rmSync(base, { recursive: true, force: true });
  });
  resetRegistry();
  mkdirSync(join(base, ".gsd"), { recursive: true });
  writeFileSync(
    join(base, ".gsd", "PREFERENCES.md"),
    [
      "---",
      "planning_depth: deep",
      "workflow_prefs_captured: true",
      "---",
      "",
    ].join("\n"),
  );

  const stateSnapshot: GSDState = {
    ...makeState(),
    activeMilestone: null,
    phase: "pre-planning",
    nextAction: "All remaining milestones are parked (M027). Run /gsd unpark M027 or create a new milestone.",
    registry: [{ id: "M027", title: "Parked", status: "parked" }],
  };
  const ctx = { model: {}, modelRegistry: { getAll: () => [], getAvailable: () => [] } } as never;
  const pi = { getActiveTools: () => [] } as never;
  const session = {
    basePath: base,
    originalBasePath: base,
    currentMilestoneId: "M027",
  } as never;

  const result = await decideOrchestratorDispatch(ctx, pi, base, session, { stateSnapshot });

  assert.ok(result && "unitType" in result, `expected project-level dispatch, got ${JSON.stringify(result)}`);
  assert.equal(result.unitType, "discuss-project");
  assert.equal(result.unitId, "PROJECT");
});

test("decideOrchestratorDispatch does not replay milestone-scoped verification retry when no milestone is active", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "gsd-orchestrator-no-active-retry-"));
  t.after(() => {
    resetRegistry();
    rmSync(base, { recursive: true, force: true });
  });
  resetRegistry();
  mkdirSync(join(base, ".gsd"), { recursive: true });
  writeFileSync(
    join(base, ".gsd", "PREFERENCES.md"),
    [
      "---",
      "planning_depth: deep",
      "workflow_prefs_captured: true",
      "---",
      "",
    ].join("\n"),
  );

  const stateSnapshot: GSDState = {
    ...makeState(),
    activeMilestone: null,
    phase: "pre-planning",
    nextAction: "All remaining milestones are parked (M027). Run /gsd unpark M027 or create a new milestone.",
    registry: [{ id: "M027", title: "Parked", status: "parked" }],
  };
  const ctx = { model: {}, modelRegistry: { getAll: () => [], getAvailable: () => [] } } as never;
  const pi = { getActiveTools: () => [] } as never;
  const session = {
    basePath: base,
    originalBasePath: base,
    currentMilestoneId: "M027",
  } as never;

  const result = await decideOrchestratorDispatch(ctx, pi, base, session, { stateSnapshot });

  assert.ok(result && "unitType" in result, `expected project-level dispatch, got ${JSON.stringify(result)}`);
  assert.equal(result.unitType, "discuss-project");
  assert.equal(result.unitId, "PROJECT");
});

test("decideOrchestratorDispatch adopts next active milestone after the session milestone is closed, parked, or deferred", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "gsd-orchestrator-milestone-adopt-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const captured: DispatchContext[] = [];
  const captureRule: UnifiedRule = {
    name: "test-milestone-adoption",
    when: "dispatch",
    evaluation: "first-match",
    where: async (ctx: DispatchContext) => {
      captured.push(ctx);
      return {
        action: "dispatch" as const,
        unitType: "execute-task",
        unitId: "M002/S01/T01",
        prompt: "adopted-milestone-fixture",
      };
    },
    then: (r: unknown) => r,
  };
  setRegistry(new RuleRegistry([captureRule]));

  try {
    for (const status of ["complete", "parked", "deferred"] as const) {
      // Reset per iteration so the assertion below cannot pass by reading a
      // captured context from an earlier status when this iteration failed to
      // invoke the dispatch rule.
      captured.length = 0;
      openDispatchDecisionDatabase(t, [
        { id: "M001", title: "First", status },
        { id: "M002", title: "Next", status: "active" },
      ]);

      const stateSnapshot: GSDState = {
        ...makeState(),
        activeMilestone: { id: "M002", title: "Next" },
        registry: [
          // "deferred" is a valid isSkippedForDispatch input but not a status
          // deriveState emits for a milestone, so the narrow registry union
          // omits it; cast at this boundary to exercise the predicate's
          // deferred branch without widening the production type.
          { id: "M001", title: "First", status: status as GSDState["registry"][number]["status"] },
          { id: "M002", title: "Next", status: "active" },
        ],
      };
      const ctx = { model: {}, modelRegistry: { getAll: () => [], getAvailable: () => [] } } as never;
      const pi = { getActiveTools: () => [] } as never;
      const session = {
        basePath: base,
        originalBasePath: base,
        currentMilestoneId: "M001",
      } as never;

      const result = await decideOrchestratorDispatch(ctx, pi, base, session, { stateSnapshot });

      assert.ok(result);
      if (!result || !("unitType" in result)) assert.fail(`expected dispatch decision, got ${JSON.stringify(result)}`);
      assert.equal(result.unitId, "M002/S01/T01");
      assert.equal((session as { currentMilestoneId: string }).currentMilestoneId, "M002", status);
      assert.equal(captured.length, 1, status);
      assert.equal(captured[0]?.session?.currentMilestoneId, "M002", status);
    }
  } finally {
    resetRegistry();
  }
});

test("decideOrchestratorDispatch keeps blocking stale milestone worktree scope", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "gsd-orchestrator-worktree-block-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));

  const stateSnapshot: GSDState = {
    ...makeState(),
    activeMilestone: { id: "M002", title: "Next" },
    registry: [
      { id: "M001", title: "First", status: "complete" },
      { id: "M002", title: "Next", status: "active" },
    ],
  };
  const worktreePath = join(base, ".gsd", "worktrees", "M001");
  mkdirSync(worktreePath, { recursive: true });
  const ctx = { model: {}, modelRegistry: { getAll: () => [], getAvailable: () => [] } } as never;
  const pi = { getActiveTools: () => [] } as never;
  const session = {
    basePath: worktreePath,
    originalBasePath: base,
    currentMilestoneId: "M001",
  } as never;

  const result = await decideOrchestratorDispatch(ctx, pi, base, session, { stateSnapshot });

  assert.deepEqual(result, {
    kind: "blocked",
    reason:
      'Dispatch milestone mismatch: context mid "M002" does not match session.currentMilestoneId "M001". The active worktree/session and derived project state disagree; recover, park, or discard the stranded milestone before continuing.',
    action: "pause",
    guardId: "dispatch-rule-stop",
  });
  assert.equal((session as { currentMilestoneId: string }).currentMilestoneId, "M001");
});

test("decideOrchestratorDispatch clears verification retry state when skipping an already closed retry dispatch", async () => {
  const stateSnapshot = makeState();
  const base = mkdtempSync(join(tmpdir(), "gsd-orchestrator-closed-retry-"));

  try {
    mkdirSync(join(base, ".gsd"), { recursive: true });
    openDatabase(join(base, ".gsd", "gsd.db"));
    insertMilestone({ id: "M001", title: "Milestone", status: "active" });
    insertSlice({ milestoneId: "M001", id: "S01", title: "Slice", status: "active" });
    insertTask({ milestoneId: "M001", sliceId: "S01", id: "T01", title: "Task", status: "complete" });

    const retryRule: UnifiedRule = {
      name: "test-closed-verification-retry",
      when: "dispatch",
      evaluation: "first-match",
      where: async () => ({
        action: "dispatch" as const,
        unitType: "execute-task",
        unitId: "M001/S01/T01",
        prompt: "retry closed task",
      }),
      then: (r: unknown) => r,
    };
    setRegistry(new RuleRegistry([retryRule]));

    const ctx = { model: {}, modelRegistry: { getAll: () => [], getAvailable: () => [] } } as never;
    const pi = { getActiveTools: () => [] } as never;
    const session = {
      basePath: base,
      pendingOrchestrationDispatch: { stale: true },
      pendingVerificationRetry: {
        unitId: "M001/S01/T01",
        failureContext: "artifact missing",
        attempt: 1,
      },
    } as never;

    const result = await decideOrchestratorDispatch(ctx, pi, base, session, { stateSnapshot });

    assert.deepEqual(result, {
      kind: "skipped",
      code: "already-closed",
      reason: "execute-task M001/S01/T01 is already complete",
    });
    const sess = session as { pendingVerificationRetry: unknown; pendingOrchestrationDispatch: unknown };
    assert.equal(sess.pendingVerificationRetry, null);
    assert.equal(sess.pendingOrchestrationDispatch, null);
  } finally {
    resetRegistry();
    closeDatabase();
    rmSync(base, { recursive: true, force: true });
  }
});

test("decideOrchestratorDispatch re-dispatches a closed execute-task for git-commit remediation instead of skipping", async (t) => {
  // Regression for #1491 / bugbot 3609601306: after task verification the task
  // is already `complete` in the DB, but its post-task commit was rejected by a
  // pre-commit hook. The remediation retry carries a `git-commit:` signature, so
  // the already-closed dispatch guard must honor it (re-deliver the hook rejection
  // to the agent) rather than releasing the retry and stranding the uncommitted work.
  //
  // ADR-048: the retry is on the task's dispatch row. The session holds nothing
  // about it, as after a restart.
  const stateSnapshot = makeState();
  const base = mkdtempSync(join(tmpdir(), "gsd-orchestrator-closed-remediation-"));
  const retry = {
    unitId: "M001/S01/T01",
    failureContext: "Git commit failed after task verification. blocked by test hook",
    signature: "git-commit:1:blocked by test hook",
    attempt: 1,
  };

  t.after(() => {
    resetRegistry();
    closeDatabase();
    rmSync(base, { recursive: true, force: true });
  });

  mkdirSync(join(base, ".gsd"), { recursive: true });
  openDatabase(join(base, ".gsd", "gsd.db"));
  insertMilestone({ id: "M001", title: "Milestone", status: "active" });
  insertSlice({ milestoneId: "M001", id: "S01", title: "Slice", status: "active" });
  insertTask({ milestoneId: "M001", sliceId: "S01", id: "T01", title: "Task", status: "complete" });
  claimTestDispatch(base, {
    milestoneId: "M001",
    sliceId: "S01",
    taskId: "T01",
    unitType: "execute-task",
    unitId: "M001/S01/T01",
  });
  storeUnitRetry("execute-task", retry);

  setRegistry(new RuleRegistry([{
    name: "test-commit-repair",
    when: "dispatch",
    evaluation: "first-match",
    where: async () => ({
      action: "dispatch" as const,
      unitType: "execute-task",
      unitId: "M001/S01/T01",
      prompt: "retry commit remediation",
    }),
    then: (r: unknown) => r,
  }]));

  const ctx = { model: {}, modelRegistry: { getAll: () => [], getAvailable: () => [] } } as never;
  const pi = { getActiveTools: () => [] } as never;
  const session = { basePath: base, pendingOrchestrationDispatch: null } as never;

  const result = await decideOrchestratorDispatch(ctx, pi, base, session, { stateSnapshot });

  assert.ok(result);
  if (!result || !("unitType" in result)) assert.fail("expected dispatch decision, not skip");
  assert.equal(result.unitType, "execute-task");
  assert.equal(result.unitId, "M001/S01/T01");
  // The retry must survive the already-closed guard (not be released) so the
  // hook rejection is re-delivered to the agent on the next unit run.
  assert.deepEqual(readStoredUnitRetry("execute-task", "M001/S01/T01"), retry);
  const sess = session as { pendingOrchestrationDispatch: { prompt?: string } | null };
  assert.match(sess.pendingOrchestrationDispatch?.prompt ?? "", /^retry commit remediation/);
});

test("decideOrchestratorDispatch preserves stop reason as a blocked decision", async (t) => {
  openDispatchDecisionDatabase(t);
  const stateSnapshot = makeState();
  const stopRule: UnifiedRule = {
    name: "test-stop",
    when: "dispatch",
    evaluation: "first-match",
    where: async () => ({
      action: "stop" as const,
      reason: "remediation blocker",
      level: "warning" as const,
    }),
    then: (r: unknown) => r,
  };
  setRegistry(new RuleRegistry([stopRule]));

  try {
    const ctx = { model: {}, modelRegistry: { getAll: () => [], getAvailable: () => [] } } as never;
    const pi = { getActiveTools: () => [] } as never;

    const result = await decideOrchestratorDispatch(ctx, pi, "/tmp/parity-fixture", undefined, { stateSnapshot });

    assert.deepEqual(result, {
      kind: "blocked",
      reason: "remediation blocker",
      action: "pause",
      guardId: "dispatch-rule-stop",
    });
  } finally {
    resetRegistry();
  }
});

test("decideOrchestratorDispatch preserves dispatch skip instead of collapsing it to no remaining units", async (t) => {
  openDispatchDecisionDatabase(t);
  const stateSnapshot = makeState();
  const skipRule: UnifiedRule = {
    name: "test-skip-gate",
    when: "dispatch",
    evaluation: "first-match",
    where: async () => ({
      action: "skip" as const,
      matchedRule: "evaluating-gates -> omitted",
    }),
    then: (r: unknown) => r,
  };
  setRegistry(new RuleRegistry([skipRule]));

  try {
    const ctx = { model: {}, modelRegistry: { getAll: () => [], getAvailable: () => [] } } as never;
    const pi = { getActiveTools: () => [] } as never;

    const result = await decideOrchestratorDispatch(ctx, pi, "/tmp/parity-fixture", undefined, { stateSnapshot });

    assert.deepEqual(result, {
      kind: "skipped",
      code: "no-dispatch",
      reason: "evaluating-gates -> omitted",
    });
  } finally {
    resetRegistry();
  }
});
