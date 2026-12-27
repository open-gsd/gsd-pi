// Project/App: gsd-pi
// File Purpose: Behavior contract for the Milestone Closeout Plan and its Settlement Receipts.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test, type TestContext } from "node:test";

import { verifyExpectedArtifact } from "../auto-recovery.ts";
import { mergeMilestoneToMain } from "../auto-worktree-merge.ts";
import {
  _resetPreTeardownSafetyDepsForTests,
  _setPreTeardownSafetyDepsForTests,
} from "../auto-worktree-merge-pre-teardown.ts";
import {
  pendingRequiredCloseoutEffects,
  prepareCloseout,
  readMilestoneCloseoutPlan,
  recordSettlementReceipt,
  settleCloseout,
} from "../closeout-domain-operation.ts";
import { registerHooks } from "../bootstrap/register-hooks.ts";
import { withCommandCwd } from "../commands/context.ts";
import { handleOpsCommand } from "../commands/handlers/ops.ts";
import type { DomainOperationContext } from "../db/domain-operation.ts";
import { readMilestoneLifecycleStatus } from "../db/milestone-closeout-readiness.ts";
import { closeoutHash, insertCloseoutPlan } from "../db/writers/closeout.ts";
import { adoptOrTransitionLifecycle } from "../db/writers/lifecycle-commands.ts";
import type { ExecutionInvocation } from "../execution-invocation.ts";
import { clearParseCache } from "../files.ts";
import { queryJournal } from "../journal.ts";
import {
  _getAdapter,
  closeDatabase,
  executeDomainOperation,
  getMilestone,
  insertMilestone,
  insertSlice,
  insertTask,
  openDatabase,
  readDomainOperationFence,
} from "../gsd-db.ts";
import {
  MergeConflictError,
  milestoneMetaPath,
  readIntegrationBranch,
  writeIntegrationBranch,
} from "../git-service.ts";
import {
  completeMilestone,
  reopenMilestone,
} from "../milestone-lifecycle-domain-operation.ts";
import { hasPendingCloseoutEffect, hasPendingIntegrationPush, settleIntegrationPush } from "../milestone-closeout-effects.ts";
import { runMilestoneCloseoutGitHub } from "../milestone-closeout.ts";
import { grantMilestoneValidationWaiver } from "../milestone-validation-waiver-domain-operation.ts";
import { evaluateAllCompleteSettlement } from "../milestone-settlement.ts";
import { _resetHasChangesCache } from "../native-git-bridge.ts";
import { _clearGsdRootCache, clearPathCache } from "../paths.ts";
import { publishMilestone } from "../publication.ts";
import { deriveState, invalidateStateCache } from "../state.ts";
import { describeLeftoverMilestoneWork } from "../auto-worktree-merge-already-merged.ts";
import { handleCompleteMilestone } from "../tools/complete-milestone.ts";
import { handleValidateMilestone } from "../tools/validate-milestone.ts";
import { executeCompleteMilestone } from "../tools/workflow-tool-executors.ts";
import { runInteractiveUnitCloseout } from "../unit-closeout.ts";
import { captureVerificationSourceSnapshot } from "../verification-source-integrity.ts";
import { closeUnit } from "../unit-closeout.ts";
import { findUnmergedCompletedMilestones } from "../unmerged-milestone-guard.ts";
import { _resetServiceCache } from "../worktree.ts";
import { mergeMilestoneStandalone, WorktreeLifecycle } from "../worktree-lifecycle.ts";
import { autoSession } from "../auto-runtime-state.ts";
import { markWorkerStopping, registerAutoWorker } from "../db/auto-workers.ts";
import { autoResumeEnterFailureStop } from "../auto/phase-helpers.ts";
import { getIsolationMode, resolveEffectiveUnitIsolationMode } from "../preferences.ts";
import { createWorktreeSafetyModule } from "../worktree-safety.ts";
import { worktreePath } from "../worktree-manager.ts";
import { WorktreeStateProjection } from "../worktree-state-projection.ts";
import {
  _resetGhCache,
  _setGhAvailableForTest,
  _setGhRateLimitOkForTest,
} from "../../github-sync/cli.ts";
import { createEmptyMapping, loadSyncMapping, setMilestoneRecord } from "../../github-sync/mapping.ts";
import { _resetConfigCache, _setGhCloseOverridesForTest } from "../../github-sync/sync.ts";

const tempDirs = new Set<string>();

const MERGE_EFFECT = { effectKind: "milestone-merge", required: true };
const PUSH_EFFECT = { effectKind: "integration-push", required: false };

const closeout = {
  title: "Closeout Plan",
  oneLiner: "Closed out one Milestone through a plan and receipts.",
  narrative: "The Milestone was prepared, its host effects settled, then it completed.",
  successCriteriaResults: "Passed.",
  definitionOfDoneResults: "Passed.",
  requirementOutcomes: "Covered.",
  keyDecisions: [],
  keyFiles: [],
  lessonsLearned: [],
  followUps: "None.",
  deviations: "None.",
};

function invocation(idempotencyKey: string): ExecutionInvocation {
  return { idempotencyKey, sourceTransport: "pi-tool", actorType: "agent" };
}

function git(args: string[], cwd: string): string {
  return execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"], encoding: "utf-8" }).trim();
}

function atFence(idempotencyKey: string, write: (context: Readonly<DomainOperationContext>) => void): void {
  const fence = readDomainOperationFence();
  executeDomainOperation({
    operationType: "test.closeout.fixture",
    idempotencyKey,
    expectedRevision: fence.revision,
    expectedAuthorityEpoch: fence.authorityEpoch,
    actorType: "test",
    sourceTransport: "test",
    payload: { idempotencyKey },
  }, (context) => {
    write(context);
    return {
      events: [{
        eventType: "test.closeout.fixture",
        entityType: "milestone",
        entityId: "M001",
        payload: { idempotencyKey },
        destinations: ["test"],
      }],
      projections: [{ projectionKey: `test/${idempotencyKey}`, projectionKind: "test", rendererVersion: "1" }],
    };
  });
}

function sourceRevision(basePath: string): string {
  const source = captureVerificationSourceSnapshot([{ id: "project", cwd: basePath }]);
  if (!source.ok) assert.fail(source.error);
  return source.snapshot.aggregateRevision;
}

/** What the database holds about the validation of M001 before its closeout. */
type ValidationFixture = "none" | "passed" | "failed" | "waived" | "failed-then-waived";

async function recordValidation(basePath: string, validation: ValidationFixture, key = "fixture/validate"): Promise<void> {
  if (validation === "none") return;
  if (validation !== "waived") {
    const passed = validation === "passed";
    const validated = await handleValidateMilestone({
      milestoneId: "M001",
      verdict: passed ? "pass" : "needs-remediation",
      remediationRound: passed ? 0 : 1,
      successCriteriaChecklist: passed ? "- [x] Complete" : "- [ ] Regression remains",
      sliceDeliveryAudit: "| S01 | delivered |",
      crossSliceIntegration: passed ? "Passed" : "Failed",
      requirementCoverage: "Covered",
      verificationClasses: "| Class | Evidence | Verdict |\n| --- | --- | --- |\n| Contract | focused test | PASS |",
      verdictRationale: passed ? "All current database evidence passes." : "A regression was found.",
      ...(passed ? {} : { remediationPlan: "Repair and revalidate." }),
    }, basePath, { invocation: invocation(key) });
    assert.ok(!("error" in validated), `validation fixture failed: ${"error" in validated ? validated.error : ""}`);
  }
  if (validation === "waived" || validation === "failed-then-waived") {
    grantMilestoneValidationWaiver({
      invocation: invocation("fixture/waive"),
      milestoneId: "M001",
      testedSourceRevision: sourceRevision(basePath),
      reason: "preference",
      policyId: "milestone-validation-waiver",
      policyVersion: "1",
    });
  }
}

/** The Attempts of the Milestone M001 lifecycle, oldest first. */
function milestoneAttempts(): Array<{ attemptId: string; outcome: string; failureClass: string }> {
  return _getAdapter()!.prepare(`
    SELECT attempt.attempt_id, result.outcome, result.failure_class
    FROM workflow_execution_attempts attempt
    JOIN workflow_item_lifecycles lifecycle ON lifecycle.lifecycle_id = attempt.lifecycle_id
    JOIN workflow_attempt_results result ON result.attempt_id = attempt.attempt_id
    WHERE lifecycle.item_kind = 'milestone' AND lifecycle.milestone_id = 'M001'
    ORDER BY attempt.attempt_number
  `).all().map((row) => ({
    attemptId: String(row["attempt_id"]),
    outcome: String(row["outcome"]),
    failureClass: String(row["failure_class"]),
  }));
}

/** An adopted Milestone M001 whose only Slice and Task are complete, validated unless told otherwise. */
async function validatedMilestone(
  validation: ValidationFixture = "passed",
): Promise<{ basePath: string; sourceRevision: string }> {
  const basePath = realpathSync(mkdtempSync(join(tmpdir(), "gsd-closeout-plan-")));
  tempDirs.add(basePath);
  mkdirSync(join(basePath, ".gsd", "milestones", "M001"), { recursive: true });
  writeFileSync(join(basePath, ".gitignore"), ".gsd/\n");
  writeFileSync(join(basePath, "source.ts"), "export const source = 1;\n");
  git(["init", "-b", "main"], basePath);
  git(["config", "user.email", "test@example.com"], basePath);
  git(["config", "user.name", "Test"], basePath);
  git(["add", "."], basePath);
  git(["commit", "-m", "fixture"], basePath);

  assert.equal(openDatabase(join(basePath, ".gsd", "gsd.db")), true);
  insertMilestone({ id: "M001", title: "Closeout Plan", status: "active" });
  insertSlice({ id: "S01", milestoneId: "M001", status: "complete" });
  insertTask({ id: "T01", sliceId: "S01", milestoneId: "M001", status: "complete" });
  atFence("fixture/adopt", (context) => {
    adoptOrTransitionLifecycle(context, {
      itemKind: "milestone", milestoneId: "M001", lifecycleStatus: "ready",
    });
    adoptOrTransitionLifecycle(context, {
      itemKind: "slice", milestoneId: "M001", sliceId: "S01", lifecycleStatus: "completed",
    });
    adoptOrTransitionLifecycle(context, {
      itemKind: "task", milestoneId: "M001", sliceId: "S01", taskId: "T01", lifecycleStatus: "completed",
    });
  });
  await recordValidation(basePath, validation);
  return { basePath, sourceRevision: sourceRevision(basePath) };
}

function prepare(revision: string, key: string, effects = [MERGE_EFFECT, PUSH_EFFECT]) {
  return prepareCloseout({
    invocation: invocation(key),
    milestoneId: "M001",
    sourceRevision: revision,
    closeout,
    effects,
  });
}

function count(table: string): number {
  return Number(_getAdapter()!.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.["n"]);
}

const savedCwd = process.cwd();
const savedHome = process.env.HOME;
const savedGsdHome = process.env.GSD_HOME;

afterEach(() => {
  _setGhCloseOverridesForTest(null);
  _setGhAvailableForTest(null);
  _setGhRateLimitOkForTest(null);
  _resetGhCache();
  _resetConfigCache();
  _resetPreTeardownSafetyDepsForTests();
  process.chdir(savedCwd);
  if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
  if (savedGsdHome === undefined) delete process.env.GSD_HOME; else process.env.GSD_HOME = savedGsdHome;
  _clearGsdRootCache();
  _resetServiceCache();
  invalidateStateCache();
  clearPathCache();
  clearParseCache();
  closeDatabase();
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
  tempDirs.clear();
});

test("prepareCloseout stores the plan and its effects while the Milestone stays open", async () => {
  const fixture = await validatedMilestone();

  const plan = prepare(fixture.sourceRevision, "closeout/prepare");

  assert.deepEqual(plan.effects.map((effect) => [effect.effectKind, effect.required, effect.receipt]), [
    ["milestone-merge", true, null],
    ["integration-push", false, null],
  ]);
  assert.equal(readMilestoneLifecycleStatus("M001"), "ready");
  assert.equal(getMilestone("M001")?.status, "active");
});

test("milestone.complete is refused until the required effect has a Settlement Receipt", async () => {
  const fixture = await validatedMilestone();
  prepare(fixture.sourceRevision, "closeout/prepare");

  assert.throws(
    () => completeMilestone({
      invocation: invocation("closeout/complete-early"),
      milestoneId: "M001",
      sourceRevision: fixture.sourceRevision,
      closeout,
    }),
    /closeout effect milestone-merge has no Settlement Receipt/,
  );
  assert.throws(() => settleCloseout("M001"), /closeout effect milestone-merge has no Settlement Receipt/);
  assert.equal(getMilestone("M001")?.status, "active");

  recordSettlementReceipt({
    milestoneId: "M001",
    effectKind: "milestone-merge",
    outcome: "performed",
    externalRef: "abc123",
    proof: { commitSha: "abc123" },
  });
  const completion = settleCloseout("M001");

  assert.equal(completion?.canonicalStatus, "completed");
  assert.equal(completion?.closeout.title, "Closeout Plan");
  assert.equal(getMilestone("M001")?.status, "complete");
  // The push effect is not required: it stays open for the next closeout to retry.
  const pushEffect = readMilestoneCloseoutPlan("M001")!.effects[1]!;
  assert.equal(pushEffect.receipt, null);
});

test("a Settlement Receipt is recorded once and survives a repeated prepare", async () => {
  const fixture = await validatedMilestone();
  const plan = prepare(fixture.sourceRevision, "closeout/prepare");
  const receipt = recordSettlementReceipt({
    milestoneId: "M001",
    effectKind: "milestone-merge",
    outcome: "performed",
    externalRef: "abc123",
    proof: { commitSha: "abc123" },
  });

  const again = recordSettlementReceipt({
    milestoneId: "M001",
    effectKind: "milestone-merge",
    outcome: "performed",
    externalRef: "def456",
    proof: { commitSha: "def456" },
  });
  const prepared = prepare(fixture.sourceRevision, "closeout/prepare-retry");

  assert.equal(again.settlementReceiptId, receipt.settlementReceiptId);
  assert.equal(again.externalRef, "abc123");
  assert.equal(prepared.closeoutPlanId, plan.closeoutPlanId);
  assert.deepEqual(pendingRequiredCloseoutEffects(prepared), []);
  assert.equal(count("workflow_closeout_plans"), 1);
  assert.equal(count("workflow_settlement_receipts"), 1);
});

test("a later effect cannot settle before the required effect ahead of it", async () => {
  const fixture = await validatedMilestone();
  prepare(fixture.sourceRevision, "closeout/prepare");

  assert.throws(
    () => recordSettlementReceipt({
      milestoneId: "M001",
      effectKind: "integration-push",
      outcome: "performed",
      externalRef: "origin/main",
      proof: { remote: "origin" },
    }),
    /settlement receipt requires current plan and prior ordinal receipts/,
  );
  assert.equal(count("workflow_settlement_receipts"), 0);
});

test("prepareCloseout refuses a Milestone whose validation does not cover the current source", async () => {
  const fixture = await validatedMilestone();
  writeFileSync(join(fixture.basePath, "source.ts"), "export const source = 2;\n");

  assert.throws(
    () => prepare(sourceRevision(fixture.basePath), "closeout/prepare-drifted"),
    /canonical validation is not current/,
  );
  assert.equal(count("workflow_closeout_plans"), 0);
});

test("receipts of a plan prepared before a reopen do not settle the reopened Milestone", async () => {
  const fixture = await validatedMilestone();
  prepare(fixture.sourceRevision, "closeout/prepare");
  recordSettlementReceipt({
    milestoneId: "M001",
    effectKind: "milestone-merge",
    outcome: "performed",
    externalRef: "abc123",
    proof: { commitSha: "abc123" },
  });
  settleCloseout("M001");

  reopenMilestone({
    invocation: invocation("closeout/reopen"),
    milestoneId: "M001",
    reason: "More work is needed.",
  });

  assert.equal(readMilestoneCloseoutPlan("M001"), null);
});

// ─── Host effects: merge, push, completion order ─────────────────────────────

const completionParams = {
  milestoneId: "M001",
  title: "Closeout Plan",
  oneLiner: "Closed out one Milestone through a plan and receipts.",
  narrative: "The Milestone was prepared, its host effects settled, then it completed.",
  verificationPassed: true,
};

function mergeEffectReceipt() {
  return readMilestoneCloseoutPlan("M001")?.effects
    .find((effect) => effect.effectKind === "milestone-merge")?.receipt ?? null;
}

/**
 * M001 runs in its own worktree on `milestone/M001` and is validated there
 * unless told otherwise. M002 depends on M001. `autoPush` adds a remote the
 * push can be pointed at.
 */
async function milestoneInWorktree(options: {
  /** Stop before the first gsd_complete_milestone call. */
  skipPrepare?: boolean;
  autoPush?: boolean;
  githubSync?: boolean;
  validation?: ValidationFixture;
} = {}): Promise<{
  repo: string;
  worktree: string;
  remote: string;
}> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "gsd-closeout-merge-")));
  tempDirs.add(root);
  process.env.HOME = join(root, "home");
  process.env.GSD_HOME = join(root, "home", ".gsd");
  mkdirSync(process.env.GSD_HOME, { recursive: true });
  _clearGsdRootCache();
  _resetServiceCache();

  const repo = join(root, "repo");
  const remote = join(root, "origin.git");
  mkdirSync(repo);
  git(["init", "-b", "main"], repo);
  git(["config", "core.autocrlf", "false"], repo);
  git(["config", "user.email", "test@example.com"], repo);
  git(["config", "user.name", "Test"], repo);
  writeFileSync(join(repo, ".gitignore"), ".gsd/\n.gsd-worktrees/\n");
  writeFileSync(join(repo, "feature.txt"), "base\n");
  git(["add", "."], repo);
  git(["commit", "-m", "init"], repo);
  git(["init", "--bare", remote], root);
  git(["remote", "add", "origin", remote], repo);
  git(["push", "origin", "main"], repo);

  const worktree = worktreePath(repo, "M001");
  git(["worktree", "add", "-b", "milestone/M001", worktree], repo);
  writeFileSync(join(worktree, "feature.txt"), "milestone work\n");
  git(["commit", "-am", "feat: milestone work"], worktree);

  for (const base of [repo, worktree]) {
    mkdirSync(join(base, ".gsd"), { recursive: true });
    if (options.autoPush || options.githubSync) {
      writeFileSync(
        join(base, ".gsd", "PREFERENCES.md"),
        "---\nversion: 1\n" +
          (options.autoPush ? "git:\n  auto_push: true\n" : "") +
          (options.githubSync ? "github:\n  enabled: true\n  repo: owner/repo\n" : "") +
          "---\n",
      );
    }
  }

  if (options.githubSync) {
    // `.gsd` is a real directory in the worktree, so the mapping the run
    // wrote there is not in the project root.
    const mapping = createEmptyMapping("owner/repo");
    setMilestoneRecord(mapping, "M001", {
      issueNumber: 10,
      ghMilestoneNumber: 3,
      lastSyncedAt: "2025-01-01T00:00:00Z",
      state: "open",
    });
    writeFileSync(join(worktree, ".gsd", "github-sync.json"), JSON.stringify(mapping));
  }

  assert.equal(openDatabase(join(repo, ".gsd", "gsd.db")), true);
  insertMilestone({ id: "M001", title: "Closeout Plan", status: "active" });
  insertSlice({ id: "S01", milestoneId: "M001", status: "complete" });
  insertTask({ id: "T01", sliceId: "S01", milestoneId: "M001", status: "complete" });
  insertMilestone({ id: "M002", title: "Dependent", status: "queued", depends_on: ["M001"] });
  atFence("fixture/adopt", (context) => {
    adoptOrTransitionLifecycle(context, {
      itemKind: "milestone", milestoneId: "M001", lifecycleStatus: "ready",
    });
    adoptOrTransitionLifecycle(context, {
      itemKind: "slice", milestoneId: "M001", sliceId: "S01", lifecycleStatus: "completed",
    });
    adoptOrTransitionLifecycle(context, {
      itemKind: "task", milestoneId: "M001", sliceId: "S01", taskId: "T01", lifecycleStatus: "completed",
    });
  });
  await recordValidation(worktree, options.validation ?? "passed");

  process.chdir(worktree);
  if (options.skipPrepare) return { repo, worktree, remote };
  const prepared = await handleCompleteMilestone(completionParams, worktree, invocation("tool/complete"));
  assert.ok(!("error" in prepared), `closeout fixture failed: ${"error" in prepared ? prepared.error : ""}`);
  assert.deepEqual(prepared.pendingCloseoutEffects, ["milestone-merge"]);
  return { repo, worktree, remote };
}

function commitOnMain(repo: string, content: string): void {
  writeFileSync(join(repo, "feature.txt"), content);
  git(["commit", "-am", "chore: change on main"], repo);
}

const ROADMAP = "# M001: Closeout Plan\n- [x] **S01: Done**\n";

test("the Milestone stays open after gsd_complete_milestone and completes when the merge settles", async () => {
  const { repo, worktree } = await milestoneInWorktree();
  assert.equal(getMilestone("M001")?.status, "active");
  assert.equal(readMilestoneLifecycleStatus("M001"), "ready");
  // The prepared plan is the result of the complete-milestone unit, so the
  // auto loop goes on to the merge instead of dispatching the unit again.
  assert.equal(verifyExpectedArtifact("complete-milestone", "M001", worktree), true);

  mergeMilestoneToMain(repo, "M001", ROADMAP);

  assert.equal(git(["show", "main:feature.txt"], repo), "milestone work");
  const receipt = mergeEffectReceipt();
  assert.equal(receipt?.outcome, "performed");
  assert.equal(receipt?.externalRef, git(["rev-parse", "main"], repo));
  assert.equal(getMilestone("M001")?.status, "complete");
  assert.equal(readMilestoneLifecycleStatus("M001"), "completed");
  assert.equal(existsSync(worktree), false);
});

test("a merge conflict leaves the Milestone open and its dependent locked", async () => {
  const { repo, worktree } = await milestoneInWorktree();
  commitOnMain(repo, "conflicting change on main\n");

  assert.throws(() => mergeMilestoneToMain(repo, "M001", ROADMAP), MergeConflictError);

  assert.equal(mergeEffectReceipt(), null);
  assert.equal(getMilestone("M001")?.status, "active");
  assert.equal(readMilestoneLifecycleStatus("M001"), "ready");
  assert.equal(existsSync(worktree), true);
  invalidateStateCache();
  const state = await deriveState(repo);
  assert.equal(state.activeMilestone?.id, "M001");
  assert.notEqual(state.registry.find((entry) => entry.id === "M002")?.status, "active");
});

// ─── A Milestone closed out on a validation Waiver ───────────────────────────

test("a Milestone waived before validation ran stays open until the merge settles", async () => {
  const { repo } = await milestoneInWorktree({ validation: "waived" });
  assert.equal(getMilestone("M001")?.status, "active");
  assert.equal(readMilestoneLifecycleStatus("M001"), "ready");
  // The plan cites the Attempt the Waiver settled: validation never ran.
  const attempts = milestoneAttempts();
  assert.deepEqual(
    attempts.map((attempt) => [attempt.outcome, attempt.failureClass]),
    [["interrupted", "validation-waived"]],
  );
  assert.equal(readMilestoneCloseoutPlan("M001")?.attemptId, attempts[0]!.attemptId);

  mergeMilestoneToMain(repo, "M001", ROADMAP);

  assert.equal(git(["show", "main:feature.txt"], repo), "milestone work");
  assert.equal(mergeEffectReceipt()?.outcome, "performed");
  assert.equal(getMilestone("M001")?.status, "complete");
  assert.equal(readMilestoneLifecycleStatus("M001"), "completed");
});

test("a merge conflict leaves a waived Milestone open and its dependent locked", async () => {
  const { repo, worktree } = await milestoneInWorktree({ validation: "waived" });
  commitOnMain(repo, "conflicting change on main\n");

  assert.throws(() => mergeMilestoneToMain(repo, "M001", ROADMAP), MergeConflictError);

  assert.equal(mergeEffectReceipt(), null);
  assert.equal(getMilestone("M001")?.status, "active");
  assert.equal(readMilestoneLifecycleStatus("M001"), "ready");
  assert.equal(existsSync(worktree), true);
  invalidateStateCache();
  const state = await deriveState(repo);
  assert.notEqual(state.registry.find((entry) => entry.id === "M002")?.status, "active");
});

test("a Milestone waived after a failed validation closes out on the Attempt of that validation", async () => {
  const { repo } = await milestoneInWorktree({ validation: "failed-then-waived" });
  const attempts = milestoneAttempts();
  assert.equal(attempts.length, 1);
  assert.notEqual(attempts[0]!.outcome, "succeeded");
  assert.notEqual(attempts[0]!.failureClass, "validation-waived");
  assert.equal(readMilestoneCloseoutPlan("M001")?.attemptId, attempts[0]!.attemptId);
  assert.equal(getMilestone("M001")?.status, "active");

  mergeMilestoneToMain(repo, "M001", ROADMAP);

  assert.equal(mergeEffectReceipt()?.outcome, "performed");
  assert.equal(readMilestoneLifecycleStatus("M001"), "completed");
});

test("preparing a waived Milestone again keeps one Attempt and one plan", async () => {
  const fixture = await validatedMilestone("waived");

  const plan = prepare(fixture.sourceRevision, "closeout/prepare");
  const again = prepare(fixture.sourceRevision, "closeout/prepare-retry");

  assert.equal(again.closeoutPlanId, plan.closeoutPlanId);
  assert.equal(milestoneAttempts().length, 1);
  assert.equal(count("workflow_closeout_plans"), 1);
  assert.equal(readMilestoneLifecycleStatus("M001"), "ready");
});

test("a plan on a failed validation Attempt is refused when the Milestone has no Waiver", async () => {
  const fixture = await validatedMilestone("failed");
  const lifecycleId = String(_getAdapter()!.prepare(
    "SELECT lifecycle_id FROM workflow_item_lifecycles WHERE item_kind = 'milestone' AND milestone_id = 'M001'",
  ).get()?.["lifecycle_id"]);
  const fence = readDomainOperationFence();

  assert.throws(() => executeDomainOperation({
    operationType: "milestone.closeout.prepare",
    idempotencyKey: "closeout/prepare-unwaived",
    expectedRevision: fence.revision,
    expectedAuthorityEpoch: fence.authorityEpoch,
    actorType: "test",
    sourceTransport: "test",
    payload: { milestoneId: "M001" },
  }, (context) => {
    insertCloseoutPlan(context, {
      milestoneId: "M001",
      lifecycleId,
      attemptId: milestoneAttempts()[0]!.attemptId,
      testedSourceSetHash: closeoutHash(fixture.sourceRevision),
      readinessBasisHash: closeoutHash("unwaived"),
      effects: [MERGE_EFFECT],
      preparedAt: new Date().toISOString(),
    });
    return {
      events: [{
        eventType: "milestone.closeout.prepared",
        entityType: "milestone",
        entityId: "M001",
        payload: { milestoneId: "M001" },
        destinations: ["test"],
      }],
      projections: [{ projectionKey: "test/closeout-unwaived", projectionKind: "test", rendererVersion: "1" }],
    };
  }), /closeout plan requires a causally prior settled attempt/);
  assert.equal(count("workflow_closeout_plans"), 0);
});

test("a database that holds the plan trigger of an earlier release accepts a waived plan once it is opened again", async () => {
  const fixture = await validatedMilestone("waived");
  // The trigger as it was before a Waiver could stand in for a succeeded Attempt.
  _getAdapter()!.exec(`
    DROP TRIGGER trg_workflow_closeout_plan_attempt;
    CREATE TRIGGER trg_workflow_closeout_plan_attempt
    BEFORE INSERT ON workflow_closeout_plans
    WHEN NOT EXISTS (
      SELECT 1
      FROM workflow_execution_attempts attempt
      JOIN workflow_attempt_results result ON result.attempt_id = attempt.attempt_id
      WHERE attempt.attempt_id = NEW.attempt_id
        AND attempt.attempt_state = 'settled'
        AND result.outcome = 'succeeded'
    )
    BEGIN
      SELECT RAISE(ABORT, 'closeout plan requires a causally prior settled attempt');
    END;
  `);
  closeDatabase();
  assert.equal(openDatabase(join(fixture.basePath, ".gsd", "gsd.db")), true);

  const plan = prepare(fixture.sourceRevision, "closeout/prepare");

  assert.deepEqual(pendingRequiredCloseoutEffects(plan).map((effect) => effect.effectKind), ["milestone-merge"]);
});

/** GitHub sync is on and every close call to GitHub is counted. */
function countGitHubCloses(): { calls: number } {
  const closes = { calls: 0 };
  _setGhAvailableForTest(true);
  _setGhRateLimitOkForTest(true);
  _setGhCloseOverridesForTest({
    closeIssue: () => { closes.calls++; return { ok: true }; },
    closeMilestone: () => { closes.calls++; return { ok: true }; },
  });
  return closes;
}

function githubCloseReceipt() {
  return readMilestoneCloseoutPlan("M001")?.effects
    .find((effect) => effect.effectKind === "github-milestone-close")?.receipt ?? null;
}

test("a merge conflict leaves the GitHub milestone open and the later merge closes it once", async () => {
  const { repo, worktree } = await milestoneInWorktree({ githubSync: true });
  const closes = countGitHubCloses();
  commitOnMain(repo, "conflicting change on main\n");

  // The post-unit step of complete-milestone runs before the merge.
  await runMilestoneCloseoutGitHub(worktree, "M001");
  assert.throws(() => mergeMilestoneToMain(repo, "M001", ROADMAP), MergeConflictError);

  assert.equal(getMilestone("M001")?.status, "active");
  assert.equal(closes.calls, 0);
  assert.equal(githubCloseReceipt(), null);
  assert.equal(loadSyncMapping(worktree)?.milestones.M001?.state, "open");

  // The user resolves the conflict by hand; the next run finishes the merge.
  git(["merge", "--no-ff", "-X", "theirs", "-m", "manual merge", "milestone/M001"], repo);
  mergeMilestoneToMain(repo, "M001", ROADMAP);

  assert.equal(getMilestone("M001")?.status, "complete");
  assert.equal(closes.calls, 2, "one issue close and one milestone close");
  assert.equal(githubCloseReceipt()?.outcome, "performed");

  await runMilestoneCloseoutGitHub(repo, "M001");
  assert.equal(closes.calls, 2);
});

test("the GitHub close finds the milestone when the mapping was only in the removed worktree", async () => {
  const { repo, worktree } = await milestoneInWorktree({ githubSync: true });
  const closes = countGitHubCloses();
  assert.equal(loadSyncMapping(repo), null);

  mergeMilestoneToMain(repo, "M001", ROADMAP);

  assert.equal(existsSync(worktree), false);
  assert.equal(closes.calls, 2, "one issue close and one milestone close");
  assert.equal(githubCloseReceipt()?.externalRef, "owner/repo#10");
  assert.equal(loadSyncMapping(repo)?.milestones.M001?.state, "closed");
});

test("a GitHub close that fails keeps no receipt and the resumed closeout closes it once", async () => {
  const { repo, worktree } = await milestoneInWorktree({ githubSync: true });
  const closes = countGitHubCloses();
  _setGhAvailableForTest(false);
  _setPreTeardownSafetyDepsForTests({
    existsSync: () => { throw new Error("process stopped before cleanup"); },
  });
  assert.throws(() => mergeMilestoneToMain(repo, "M001", ROADMAP), /process stopped before cleanup/);
  _resetPreTeardownSafetyDepsForTests();
  assert.equal(getMilestone("M001")?.status, "complete");
  assert.equal(githubCloseReceipt(), null);

  _setGhAvailableForTest(true);
  process.chdir(worktree);
  mergeMilestoneToMain(repo, "M001", ROADMAP);

  assert.equal(closes.calls, 2);
  assert.equal(githubCloseReceipt()?.outcome, "performed");
});

test("a GitHub close that fails keeps the push receipt and the next pass retries only the close", async () => {
  const { repo, worktree, remote } = await milestoneInWorktree({ autoPush: true, githubSync: true });
  const closes = countGitHubCloses();
  const effects = () => readMilestoneCloseoutPlan("M001")!.effects
    .map((effect) => [effect.effectKind, effect.receipt?.settlementReceiptId ?? null]);
  _setGhAvailableForTest(false);
  _setPreTeardownSafetyDepsForTests({
    existsSync: () => { throw new Error("process stopped before cleanup"); },
  });
  assert.throws(() => mergeMilestoneToMain(repo, "M001", ROADMAP), /process stopped before cleanup/);
  _resetPreTeardownSafetyDepsForTests();

  const [merge, push, close] = effects();
  assert.deepEqual([merge[0], push[0], close[0]], ["milestone-merge", "integration-push", "github-milestone-close"]);
  assert.equal(git(["rev-parse", "main"], remote), git(["rev-parse", "main"], repo));
  assert.ok(push[1], "the push receipt is recorded while the GitHub close is pending");
  assert.equal(close[1], null);
  assert.equal(closes.calls, 0);

  _setGhAvailableForTest(true);
  process.chdir(worktree);
  mergeMilestoneToMain(repo, "M001", ROADMAP);

  assert.equal(closes.calls, 2, "one issue close and one milestone close");
  assert.equal(githubCloseReceipt()?.outcome, "performed");
  assert.deepEqual(effects().slice(0, 2), [merge, push], "the merge and the push are not settled again");
});

test("the GitHub close waits for the push receipt and runs when a later push settles it", async () => {
  const { repo, remote } = await milestoneInWorktree({ autoPush: true, githubSync: true });
  const closes = countGitHubCloses();
  git(["remote", "set-url", "origin", join(remote, "missing")], repo);

  mergeMilestoneToMain(repo, "M001", ROADMAP);

  assert.equal(getMilestone("M001")?.status, "complete");
  assert.equal(closes.calls, 0);
  assert.equal(githubCloseReceipt(), null);

  git(["remote", "set-url", "origin", remote], repo);
  publishMilestone({
    basePath: repo,
    milestoneId: "M002",
    milestoneTitle: "Dependent",
    integrationBranch: "main",
    milestoneBranch: "milestone/M002",
    sliceSummaries: [],
    nothingToCommit: true,
    prefs: { autoPush: true, autoPr: false },
  });

  assert.equal(closes.calls, 2, "one issue close and one milestone close");
  assert.equal(githubCloseReceipt()?.outcome, "performed");
});

test("a recognized squash merge finishes cleanup when the integration branch has files of its own", async () => {
  const { repo, worktree } = await milestoneInWorktree();
  // Main has work the milestone branch never saw, then gets the milestone
  // work through a squash merge done by hand.
  writeFileSync(join(repo, "other.txt"), "work of another milestone\n");
  git(["add", "other.txt"], repo);
  git(["commit", "-m", "feat: other milestone"], repo);
  git(["merge", "--squash", "milestone/M001"], repo);
  git(["commit", "-m", "feat: milestone work by hand"], repo);
  const mainHead = git(["rev-parse", "main"], repo);

  _setPreTeardownSafetyDepsForTests({
    existsSync: () => { throw new Error("process stopped before cleanup"); },
  });
  assert.throws(() => mergeMilestoneToMain(repo, "M001", ROADMAP), /process stopped before cleanup/);
  _resetPreTeardownSafetyDepsForTests();
  assert.equal(mergeEffectReceipt()?.outcome, "recognized");
  assert.equal(getMilestone("M001")?.status, "complete");
  assert.equal(existsSync(worktree), true);

  process.chdir(worktree);
  mergeMilestoneToMain(repo, "M001", ROADMAP);

  assert.equal(git(["rev-parse", "main"], repo), mainHead);
  assert.equal(existsSync(worktree), false);
  assert.equal(git(["branch", "--list", "milestone/M001"], repo), "");
});

test("a run that stops after the merge commit finishes from the receipt without a second merge", async () => {
  const { repo, worktree } = await milestoneInWorktree();
  _setPreTeardownSafetyDepsForTests({
    existsSync: () => { throw new Error("process stopped before cleanup"); },
  });
  assert.throws(() => mergeMilestoneToMain(repo, "M001", ROADMAP), /process stopped before cleanup/);
  _resetPreTeardownSafetyDepsForTests();
  const mergeCommit = git(["rev-parse", "main"], repo);
  assert.equal(mergeEffectReceipt()?.externalRef, mergeCommit);
  assert.equal(getMilestone("M001")?.status, "complete");
  assert.equal(existsSync(worktree), true);
  // The receipt, not the leftover worktree, says whether the merge is done.
  assert.deepEqual(
    evaluateAllCompleteSettlement({
      milestoneId: "M001",
      statePhase: "complete",
      basePath: worktree,
      originalBasePath: repo,
      milestoneMerged: false,
    }),
    { ok: true, reason: "settled" },
  );

  // Main moves on. A second squash merge of the same branch would now conflict.
  commitOnMain(repo, "later change on main\n");
  const mainHead = git(["rev-parse", "main"], repo);
  process.chdir(worktree);

  mergeMilestoneToMain(repo, "M001", ROADMAP);

  assert.equal(git(["rev-parse", "main"], repo), mainHead);
  assert.equal(git(["show", "main:feature.txt"], repo), "later change on main");
  assert.equal(existsSync(worktree), false);
  assert.equal(git(["branch", "--list", "milestone/M001"], repo), "");
});

/** The merge commits and settles, then the process stops before the worktree and branch are removed. */
function mergeAndStopBeforeCleanup(repo: string): void {
  _setPreTeardownSafetyDepsForTests({
    existsSync: () => { throw new Error("process stopped before cleanup"); },
  });
  assert.throws(() => mergeMilestoneToMain(repo, "M001", ROADMAP), /process stopped before cleanup/);
  _resetPreTeardownSafetyDepsForTests();
  process.chdir(repo);
}

test("a leftover branch of a squash-merged Milestone is not reported as unmerged once main moves on", async () => {
  const { repo, worktree } = await milestoneInWorktree();
  mergeAndStopBeforeCleanup(repo);
  // Git has no record of the squash merge: after this commit the branch
  // differs from main and is not its ancestor.
  commitOnMain(repo, "later change on main\n");
  assert.notEqual(git(["diff", "--name-only", "main", "milestone/M001"], repo), "");

  assert.deepEqual(await findUnmergedCompletedMilestones(repo), []);

  // The receipt covers the branch only up to the merged commit.
  writeFileSync(join(worktree, "late.txt"), "work after the merge\n");
  git(["add", "late.txt"], worktree);
  git(["commit", "-m", "feat: work after the merge"], worktree);

  const [blocker] = await findUnmergedCompletedMilestones(repo);
  assert.equal(blocker?.milestoneId, "M001");
  assert.ok(blocker?.files.includes("late.txt"));
});

test("a merge commit dropped from the integration branch is reported as unmerged and the branch is kept", async () => {
  const { repo, worktree } = await milestoneInWorktree();
  mergeAndStopBeforeCleanup(repo);
  const branchTip = git(["rev-parse", "milestone/M001"], repo);
  // The receipt still names the merge commit, but main no longer has it.
  git(["reset", "--hard", "HEAD~1"], repo);
  assert.equal(git(["show", "main:feature.txt"], repo), "base");

  const [blocker] = await findUnmergedCompletedMilestones(repo);
  assert.equal(blocker?.milestoneId, "M001");
  assert.deepEqual(blocker?.files, ["feature.txt"]);

  process.chdir(worktree);
  assert.throws(
    () => mergeMilestoneToMain(repo, "M001", ROADMAP),
    /is not on main.*Merge milestone\/M001 into main by hand, then run `\/gsd dispatch complete-milestone M001`/,
  );

  assert.equal(git(["rev-parse", "milestone/M001"], repo), branchTip);
  assert.equal(existsSync(worktree), true);
});

test("after a dropped merge commit, a merge by hand lets the closeout finish and keeps the old receipt", async () => {
  const { repo, worktree } = await milestoneInWorktree();
  mergeAndStopBeforeCleanup(repo);
  const droppedMerge = git(["rev-parse", "main"], repo);
  const receiptRefs = () => _getAdapter()!
    .prepare("SELECT external_ref FROM workflow_settlement_receipts ORDER BY project_revision")
    .all().map((row) => row["external_ref"]);
  assert.deepEqual(receiptRefs(), [droppedMerge]);
  git(["reset", "--hard", "HEAD~1"], repo);
  git(["merge", "--squash", "milestone/M001"], repo);
  git(["commit", "-m", "feat: milestone work by hand"], repo);
  const manualMerge = git(["rev-parse", "main"], repo);

  // The trees are equal, so git shows no unmerged file; the receipt alone
  // says the closeout must run again.
  const [blocker] = await findUnmergedCompletedMilestones(repo);
  assert.equal(blocker?.milestoneId, "M001");
  assert.deepEqual(blocker?.files, []);

  const notifications: Array<{ message: string; level: string }> = [];
  const ctx = {
    hasUI: false,
    ui: { notify: (message: string, level: string) => { notifications.push({ message, level }); } },
  };
  process.chdir(repo);
  const handled = await withCommandCwd(repo, () =>
    handleOpsCommand("dispatch complete-milestone M001", ctx as any, {} as any));

  assert.equal(handled, true);
  assert.deepEqual(notifications.filter((entry) => entry.level === "error"), []);
  assert.deepEqual(receiptRefs(), [droppedMerge, manualMerge]);
  assert.equal(mergeEffectReceipt()?.outcome, "recognized");
  assert.equal(mergeEffectReceipt()?.externalRef, manualMerge);
  assert.equal(readMilestoneLifecycleStatus("M001"), "completed");
  assert.equal(git(["rev-parse", "main"], repo), manualMerge);
  assert.equal(existsSync(worktree), false);
  assert.equal(git(["branch", "--list", "milestone/M001"], repo), "");
  assert.deepEqual(await findUnmergedCompletedMilestones(repo), []);
});

test("a failed push leaves the push effect without a receipt and the next closeout pushes again", async () => {
  const { repo, remote } = await milestoneInWorktree({ autoPush: true });
  const pushEffect = () => readMilestoneCloseoutPlan("M001")!.effects
    .find((effect) => effect.effectKind === "integration-push")!;
  git(["remote", "set-url", "origin", join(remote, "missing")], repo);

  const merged = mergeMilestoneToMain(repo, "M001", ROADMAP);

  assert.equal(merged.pushed, false);
  assert.equal(getMilestone("M001")?.status, "complete");
  assert.equal(pushEffect().receipt, null);

  git(["remote", "set-url", "origin", remote], repo);
  const retried = publishMilestone({
    basePath: repo,
    milestoneId: "M002",
    milestoneTitle: "Dependent",
    integrationBranch: "main",
    milestoneBranch: "milestone/M002",
    sliceSummaries: [],
    nothingToCommit: true,
    prefs: { autoPush: true, autoPr: false },
  });

  assert.equal(retried.pushed, true);
  assert.equal(git(["rev-parse", "main"], remote), git(["rev-parse", "main"], repo));
  assert.equal(pushEffect().receipt?.externalRef, "origin/main");
});

// ─── gsd_complete_milestone after a merge outside GSD, auto-mode stopped (#3163) ───

/** M001 is validated in its worktree, `merge` lands it from the project root, then the worktree goes. */
async function mergedOutsideGsd(
  merge: (repo: string) => void = (repo) => git(["merge", "--ff-only", "milestone/M001"], repo),
  options: { autoPush?: boolean; githubSync?: boolean; validation?: ValidationFixture } = {},
): Promise<{ repo: string; worktree: string; remote: string }> {
  const { repo, worktree, remote } = await milestoneInWorktree({ ...options, skipPrepare: true });
  process.chdir(repo);
  merge(repo);
  git(["worktree", "remove", "--force", worktree], repo);
  writeFileSync(
    join(repo, ".gsd", "PREFERENCES.md"),
    "---\nversion: 1\ngit:\n  isolation: worktree\n" +
      (options.autoPush ? "  auto_push: true\n" : "") +
      (options.githubSync ? "github:\n  enabled: true\n  repo: owner/repo\n" : "") + "---\n",
  );
  return { repo, worktree, remote };
}

async function assertCompletes(repo: string, key: string): Promise<string> {
  const result = await handleCompleteMilestone(completionParams, repo, invocation(key));
  assert.ok(!("error" in result), JSON.stringify(result));
  assert.equal(result.pendingCloseoutEffects, undefined, JSON.stringify(result));
  assert.equal(readMilestoneLifecycleStatus("M001"), "completed");
  assert.ok(result.summaryPath && existsSync(result.summaryPath), "the named SUMMARY exists");
  return result.summaryPath;
}

/** The answer of the tool stays pending, says what to do and names no SUMMARY. */
async function assertPending(repo: string, key: string, nextStep: RegExp): Promise<void> {
  const result = await executeCompleteMilestone(completionParams, repo, invocation(key));
  assert.notEqual(result.isError, true, JSON.stringify(result));
  assert.deepEqual(result.details, {
    operation: "complete_milestone",
    milestoneId: "M001",
    pendingCloseoutEffects: ["milestone-merge"],
  });
  const direct = await handleCompleteMilestone(completionParams, repo, invocation(key));
  assert.equal("summaryPath" in direct, false, JSON.stringify(direct));
  assert.match(result.content[0]!.text, nextStep);
  assert.equal(readMilestoneLifecycleStatus("M001"), "ready");
  assert.equal(getMilestone("M001")?.status, "active");
}

test("the tool completes a Milestone that was fast-forwarded outside GSD, and a second call changes nothing", async () => {
  const { repo } = await mergedOutsideGsd();
  const head = git(["rev-parse", "main"], repo);

  const summaryPath = await assertCompletes(repo, "tool/direct");

  const receipt = mergeEffectReceipt();
  assert.equal(receipt?.outcome, "recognized");
  assert.equal(receipt?.externalRef, head);
  assert.deepEqual(receipt?.proof, {
    commitSha: head, integrationBranch: "main", milestoneBranchSha: head, codeFilesChanged: true,
  });

  const summary = readFileSync(summaryPath, "utf-8");
  const revision = readDomainOperationFence().revision;
  const again = await handleCompleteMilestone(completionParams, repo, invocation("tool/direct"));
  assert.ok(!("error" in again), JSON.stringify(again));
  assert.equal(again.alreadyComplete, true);
  await handleCompleteMilestone(completionParams, repo, invocation("tool/direct-new-key"));

  assert.equal(readDomainOperationFence().revision, revision);
  assert.equal(readFileSync(summaryPath, "utf-8"), summary);
  assert.deepEqual(mergeEffectReceipt(), receipt);
  assert.equal(readMilestoneLifecycleStatus("M001"), "completed");
  assert.equal(git(["rev-parse", "main"], repo), head);
  assert.equal(git(["rev-parse", "milestone/M001"], repo), head);
});

test("the tool recognizes a merge commit when the worktree directory was deleted without git", async () => {
  const { repo, worktree } = await milestoneInWorktree({ skipPrepare: true });
  process.chdir(repo);
  git(["merge", "--no-ff", "-m", "manual merge", "milestone/M001"], repo);
  rmSync(worktree, { recursive: true, force: true });
  writeFileSync(join(repo, ".gsd", "PREFERENCES.md"), "---\nversion: 1\ngit:\n  isolation: worktree\n---\n");

  await assertCompletes(repo, "tool/direct");

  assert.equal(mergeEffectReceipt()?.outcome, "recognized");
});

test("one commit that is not on the integration branch keeps the Milestone open until it is merged", async () => {
  const { repo } = await mergedOutsideGsd();
  git(["switch", "milestone/M001"], repo);
  git(["commit", "--allow-empty", "-m", "further work"], repo);
  git(["switch", "main"], repo);

  await assertPending(repo, "tool/direct-ahead", /milestone\/M001 has commits that are not on main\. Run \/gsd auto/);
  assert.equal(mergeEffectReceipt(), null);

  git(["merge", "--ff-only", "milestone/M001"], repo);
  await assertCompletes(repo, "tool/direct-merged");
});

test("a recognized receipt does not cover a commit the milestone branch got after it", async () => {
  const { repo } = await mergedOutsideGsd();
  const merged = git(["rev-parse", "main"], repo);
  git(["switch", "milestone/M001"], repo);
  git(["commit", "--allow-empty", "-m", "further work"], repo);
  git(["switch", "main"], repo);
  await assertPending(repo, "tool/direct-ahead", /not on main/);
  // A run that stopped between the receipt and the completion left this.
  recordSettlementReceipt({
    milestoneId: "M001",
    effectKind: "milestone-merge",
    outcome: "recognized",
    externalRef: merged,
    proof: { commitSha: merged, integrationBranch: "main", milestoneBranchSha: merged, codeFilesChanged: true },
  });

  const plan = readMilestoneCloseoutPlan("M001");
  await assertPending(repo, "tool/direct-after-receipt", /not on main/);
  assert.deepEqual(readMilestoneCloseoutPlan("M001"), plan);

  git(["merge", "--ff-only", "milestone/M001"], repo);
  const head = git(["rev-parse", "main"], repo);
  assert.notEqual(head, merged);
  await assertCompletes(repo, "tool/direct-merged-later");
  assert.deepEqual(mergeEffectReceipt()?.proof, {
    commitSha: head, integrationBranch: "main", milestoneBranchSha: head, codeFilesChanged: true,
  });
});

test("the current feature branch cannot stand in for an unknown integration branch", async () => {
  const { repo } = await mergedOutsideGsd((root) => {
    git(["branch", "-m", "trunk"], root);
    git(["switch", "-c", "feature"], root);
    git(["merge", "--ff-only", "milestone/M001"], root);
  });
  await assertPending(repo, "tool/direct-unknown", /integration branch of M001 is missing or cannot be read/);
  assert.equal(mergeEffectReceipt(), null);
});

test("a recorded integration branch that is gone keeps the Milestone open, also when main has the work", async () => {
  const { repo } = await mergedOutsideGsd();
  writeIntegrationBranch(repo, "M001", "release");

  await assertPending(repo, "tool/direct-gone", /integration branch of M001 is missing or cannot be read/);
  assert.equal(mergeEffectReceipt(), null);

  git(["branch", "release", "main"], repo);
  await assertPending(repo, "tool/direct-other-branch", /Check out release in the project root/);
  assert.equal(mergeEffectReceipt(), null);

  git(["switch", "release"], repo);
  await assertCompletes(repo, "tool/direct-release");
  assert.equal(mergeEffectReceipt()?.proof["integrationBranch"], "release");
});

test("an integration branch record that cannot be read keeps the Milestone open", async () => {
  const { repo } = await mergedOutsideGsd();
  writeFileSync(milestoneMetaPath(repo, "M001"), "{ not json");

  await assertPending(repo, "tool/direct-unreadable", /integration branch of M001 is missing or cannot be read/);
  assert.equal(mergeEffectReceipt(), null);
});

/** A merge commit, then a commit on main that edits a file of the Milestone. */
function mergeThenFollowUp(root: string): void {
  git(["merge", "--no-ff", "-m", "manual merge", "milestone/M001"], root);
  commitOnMain(root, "follow-up on main\n");
}

test("a merge commit with a later edit on main completes on a validation of that tree", async () => {
  const { repo } = await mergedOutsideGsd(mergeThenFollowUp);
  await recordValidation(repo, "waived");
  const head = git(["rev-parse", "main"], repo);

  await assertCompletes(repo, "tool/direct-follow-up");

  assert.equal(mergeEffectReceipt()?.outcome, "recognized");
  assert.equal(mergeEffectReceipt()?.externalRef, head);
  assert.deepEqual(mergeEffectReceipt()?.proof, {
    commitSha: head,
    integrationBranch: "main",
    milestoneBranchSha: git(["rev-parse", "milestone/M001"], repo),
    codeFilesChanged: true,
  });
});

for (const validation of ["passed", "none"] as const) {
  test(`a reachable branch does not complete the Milestone when the validation is ${validation === "none" ? "missing" : "stale"}`, async () => {
    const { repo, worktree } = await mergedOutsideGsd(mergeThenFollowUp, { validation });

    const result = await handleCompleteMilestone(completionParams, repo, invocation("tool/direct-unvalidated"));

    assert.ok("error" in result && /validation is not current/.test(result.error), JSON.stringify(result));
    assert.equal(readMilestoneLifecycleStatus("M001"), "ready");
    assert.equal(getMilestone("M001")?.status, "active");
    assert.equal(mergeEffectReceipt(), null);
    const files = readdirSync(join(repo, ".gsd"), { recursive: true, encoding: "utf-8" });
    assert.deepEqual(files.filter((file) => file.endsWith("SUMMARY.md")), []);

    // Worktree isolation requires re-entering the worktree to validate (#2997).
    git(["worktree", "add", worktree, "milestone/M001"], repo);
    git(["merge", "--ff-only", "main"], worktree);
    mkdirSync(join(worktree, ".gsd"), { recursive: true });
    await recordValidation(worktree, "passed", "fixture/validate-current-tree");
    git(["worktree", "remove", "--force", worktree], repo);
    await assertCompletes(repo, "tool/direct-revalidated");
    assert.equal(mergeEffectReceipt()?.outcome, "recognized");
  });
}

test("a detached project root cannot prove the checked-out integration branch", async () => {
  const { repo } = await mergedOutsideGsd();
  git(["checkout", "--detach"], repo);
  await assertPending(repo, "tool/direct-detached", /Check out main in the project root/);
  assert.equal(mergeEffectReceipt(), null);
});

test("a retry after interruption reuses the recognized receipt when neither branch moved", async () => {
  const { repo, worktree } = await milestoneInWorktree();
  process.chdir(repo);
  git(["merge", "--ff-only", "milestone/M001"], repo);
  git(["worktree", "remove", "--force", worktree], repo);
  writeFileSync(join(repo, ".gsd", "PREFERENCES.md"), "---\nversion: 1\ngit:\n  isolation: worktree\n---\n");
  const head = git(["rev-parse", "main"], repo);
  const receipt = recordSettlementReceipt({
    milestoneId: "M001", effectKind: "milestone-merge", outcome: "recognized", externalRef: head,
    proof: { commitSha: head, integrationBranch: "main", milestoneBranchSha: head, codeFilesChanged: true },
  });
  assert.equal(readMilestoneLifecycleStatus("M001"), "ready");
  const summaryPath = await assertCompletes(repo, "tool/direct-restart");
  const summary = readFileSync(summaryPath, "utf8");
  await assertCompletes(repo, "tool/direct-restart");
  assert.equal(readFileSync(summaryPath, "utf8"), summary);
  assert.deepEqual(mergeEffectReceipt(), receipt);
});

test("a performed receipt on another integration branch cannot settle the current target", async () => {
  const { repo, worktree } = await milestoneInWorktree();
  process.chdir(repo);
  git(["merge", "--ff-only", "milestone/M001"], repo);
  git(["worktree", "remove", "--force", worktree], repo);
  const head = git(["rev-parse", "main"], repo);
  git(["branch", "previous", head], repo);
  writeFileSync(join(repo, ".gsd", "PREFERENCES.md"), "---\nversion: 1\ngit:\n  isolation: worktree\n---\n");
  recordSettlementReceipt({
    milestoneId: "M001", effectKind: "milestone-merge", outcome: "performed", externalRef: head,
    proof: { commitSha: head, integrationBranch: "previous", milestoneBranchSha: head, codeFilesChanged: true },
  });
  await assertCompletes(repo, "tool/direct-new-target");
  assert.equal(mergeEffectReceipt()?.outcome, "recognized");
  assert.equal(mergeEffectReceipt()?.proof["integrationBranch"], "main");
});

test("a performed receipt whose commit was dropped is replaced only after git proves the new merge", async () => {
  const { repo } = await mergedOutsideGsd((root) => {
    git(["merge", "--squash", "milestone/M001"], root);
    git(["commit", "-m", "merge of the host"], root);
  });
  const branchSha = git(["rev-parse", "milestone/M001"], repo);
  const dropped = git(["rev-parse", "main"], repo);
  await assertPending(repo, "tool/direct-prepare", /git cannot prove/);
  // The host stopped between its merge receipt and the completion.
  recordSettlementReceipt({
    milestoneId: "M001",
    effectKind: "milestone-merge",
    outcome: "performed",
    externalRef: dropped,
    proof: { commitSha: dropped, integrationBranch: "main", milestoneBranchSha: branchSha, codeFilesChanged: true },
  });
  const plan = readMilestoneCloseoutPlan("M001");
  git(["reset", "--hard", "HEAD~1"], repo);
  git(["merge", "--squash", "milestone/M001"], repo);
  git(["commit", "-m", "squash by hand"], repo);

  await assertPending(repo, "tool/direct-dropped", /git cannot prove/);
  assert.deepEqual(readMilestoneCloseoutPlan("M001"), plan);

  git(["reset", "--hard", "HEAD~1"], repo);
  git(["merge", "--ff-only", "milestone/M001"], repo);
  await assertCompletes(repo, "tool/direct-merged-again");

  const head = git(["rev-parse", "main"], repo);
  assert.equal(mergeEffectReceipt()?.outcome, "recognized");
  assert.deepEqual(mergeEffectReceipt()?.proof, {
    commitSha: head, integrationBranch: "main", milestoneBranchSha: branchSha, codeFilesChanged: true,
  });
  assert.deepEqual(await findUnmergedCompletedMilestones(repo), []);
});

test("an untracked source file keeps the Milestone open when git status hides untracked files", async () => {
  const { repo } = await mergedOutsideGsd();
  git(["config", "status.showUntrackedFiles", "no"], repo);
  writeFileSync(join(repo, "untracked.txt"), "not on main\n");
  await recordValidation(repo, "waived");

  await assertPending(repo, "tool/direct-untracked", /project root has uncommitted changes/);
  assert.equal(mergeEffectReceipt(), null);
});

test("a tag with the name of the milestone branch does not prove the merge", async () => {
  const { repo } = await mergedOutsideGsd();
  git(["tag", "milestone/M001", "main"], repo);
  git(["switch", "-c", "ahead", "refs/heads/milestone/M001"], repo);
  git(["commit", "--allow-empty", "-m", "further work"], repo);
  git(["update-ref", "refs/heads/milestone/M001", "HEAD"], repo);
  git(["switch", "main"], repo);

  await assertPending(repo, "tool/direct-tag", /milestone\/M001 has commits that are not on main/);
  assert.equal(mergeEffectReceipt(), null);

  // The merge of the host covers the tagged commit, not the branch.
  const tagged = git(["rev-parse", "refs/tags/milestone/M001"], repo);
  recordSettlementReceipt({
    milestoneId: "M001",
    effectKind: "milestone-merge",
    outcome: "performed",
    externalRef: tagged,
    proof: { commitSha: tagged, integrationBranch: "main", milestoneBranchSha: tagged, codeFilesChanged: true },
  });
  await assertPending(repo, "tool/direct-tag-receipt", /milestone\/M001 has commits that are not on main/);

  git(["merge", "--ff-only", "refs/heads/milestone/M001"], repo);
  await assertCompletes(repo, "tool/direct-tag-merged");
  const branchSha = git(["rev-parse", "refs/heads/milestone/M001"], repo);
  assert.notEqual(branchSha, tagged);
  assert.equal(mergeEffectReceipt()?.outcome, "recognized");
  assert.equal(mergeEffectReceipt()?.proof["milestoneBranchSha"], branchSha);
});

test("a squash merge by hand stays pending and the merge of the host then recognizes it", async () => {
  const { repo, worktree } = await mergedOutsideGsd((root) => {
    git(["merge", "--squash", "milestone/M001"], root);
    git(["commit", "-m", "squash by hand"], root);
  });
  const head = git(["rev-parse", "main"], repo);

  await assertPending(repo, "tool/direct-squash", /Run \/gsd auto.*squash merge by hand, which git cannot prove/);
  assert.equal(mergeEffectReceipt(), null);

  // What /gsd auto does: enter the worktree again, then merge.
  git(["worktree", "add", worktree, "milestone/M001"], repo);
  process.chdir(worktree);
  mergeMilestoneToMain(repo, "M001", ROADMAP);
  assert.equal(mergeEffectReceipt()?.outcome, "recognized");
  assert.equal(readMilestoneLifecycleStatus("M001"), "completed");
  assert.equal(git(["rev-parse", "main"], repo), head);
});

test("a merge outside GSD completes only on current validation of committed source", async () => {
  const { repo } = await mergedOutsideGsd();
  writeFileSync(join(repo, "feature.txt"), "unvalidated change\n");
  const stale = await handleCompleteMilestone(completionParams, repo, invocation("tool/direct-stale"));
  assert.ok("error" in stale && /validation is not current/.test(stale.error), JSON.stringify(stale));
  assert.equal(mergeEffectReceipt(), null);

  // Validated, but main does not have it.
  await recordValidation(repo, "waived");
  await assertPending(repo, "tool/direct-uncommitted", /project root has uncommitted changes/);
  assert.equal(mergeEffectReceipt(), null);

  git(["commit", "-am", "keep the change"], repo);
  await assertCompletes(repo, "tool/direct-committed");
});

test("a detached milestone worktree still belongs to the host when called from main", async () => {
  const { repo, worktree } = await milestoneInWorktree();
  process.chdir(repo);
  git(["checkout", "--detach"], worktree);
  await assertPending(repo, "tool/direct-detached-worktree", /run \/gsd auto to finish/);
  assert.equal(mergeEffectReceipt(), null);
});

test("interactive closeout does not warn of bypassed isolation before or after a host squash receipt", async () => {
  const { repo } = await mergedOutsideGsd((root) => {
    git(["merge", "--squash", "milestone/M001"], root);
    git(["commit", "-m", "host squash"], root);
  });
  const interactive = () => runInteractiveUnitCloseout({
    basePath: repo, canonicalToolName: "gsd_complete_milestone", input: { milestoneId: "M001" },
  });
  await assertPending(repo, "tool/pending-host-squash", /git cannot prove/);
  const pending = interactive();
  assert.ok(pending);
  assert.equal(pending.notice, undefined);
  const head = git(["rev-parse", "main"], repo);
  recordSettlementReceipt({
    milestoneId: "M001", effectKind: "milestone-merge", outcome: "performed", externalRef: head,
    proof: {
      commitSha: head, integrationBranch: "main",
      milestoneBranchSha: git(["rev-parse", "milestone/M001"], repo), codeFilesChanged: true,
    },
  });
  await assertCompletes(repo, "tool/performed-host-squash");
  const completed = interactive();
  assert.ok(completed);
  assert.equal(completed.notice, undefined);
});

/** One interactive turn: the real tool answers, then the real `tool_result` hook of the host sees that answer. */
async function completeInSession(cwd: string, key: string, milestoneId = "M001") {
  const result = await executeCompleteMilestone({ ...completionParams, milestoneId }, cwd, invocation(key));
  const hooks: Array<(event: unknown, ctx: unknown) => unknown> = [];
  registerHooks({
    on(event: string, hook: (event: unknown, ctx: unknown) => unknown) {
      if (event === "tool_result") hooks.push(hook);
    },
  } as never, []);
  for (const hook of hooks) {
    await hook(
      { toolCallId: key, toolName: "gsd_complete_milestone", input: { milestoneId }, isError: false, ...result },
      { cwd, ui: { notify: () => undefined } },
    );
  }
  return result;
}

function repositoryState(cwd: string) {
  return { head: git(["rev-parse", "HEAD"], cwd), status: git(["status", "--porcelain"], cwd) };
}

test("a pending completion commits nothing in the project root, also when it is repeated", async () => {
  const { repo } = await mergedOutsideGsd();
  writeFileSync(join(repo, "feature.txt"), "uncommitted user work\n");
  writeFileSync(join(repo, "notes.txt"), "untracked user notes\n");
  await recordValidation(repo, "waived");
  const before = repositoryState(repo);

  for (const key of ["tool/pending-session", "tool/pending-session", "tool/pending-session-new-key"]) {
    const result = await completeInSession(repo, key);
    assert.match(result.content[0]!.text, /not complete.*project root has uncommitted changes/);
    assert.deepEqual(repositoryState(repo), before);
    assert.equal(readMilestoneLifecycleStatus("M001"), "ready");
  }

  // The user commits the work; the same session can then finish.
  git(["add", "."], repo);
  git(["commit", "-m", "keep the change"], repo);
  const head = git(["rev-parse", "HEAD"], repo);
  await completeInSession(repo, "tool/finished-session");
  assert.equal(readMilestoneLifecycleStatus("M001"), "completed");
  assert.equal(git(["rev-parse", "HEAD"], repo), head);
});

test("a Milestone id with spaces around it names the same Milestone for the tool and for the closeout", async () => {
  const { repo } = await mergedOutsideGsd();
  writeFileSync(join(repo, "feature.txt"), "uncommitted user work\n");
  writeFileSync(join(repo, "notes.txt"), "untracked user notes\n");
  await recordValidation(repo, "waived");
  const before = repositoryState(repo);

  for (const milestoneId of ["M001 ", " M001", "\tM001\n"]) {
    const result = await completeInSession(repo, `tool/spaces/${JSON.stringify(milestoneId)}`, milestoneId);
    assert.match(result.content[0]!.text, /^Milestone M001 closeout is prepared.*not complete/);
    assert.deepEqual(repositoryState(repo), before);
  }
});

test("interactive closeout commits and pushes nothing for a Milestone it cannot confirm as complete", async () => {
  const { basePath } = await validatedMilestone();
  writeFileSync(join(basePath, "source.ts"), "export const source = 2;\n");
  const before = repositoryState(basePath);
  const pushes: string[] = [];
  const verdict = (milestoneId: string) => closeUnit(
    { basePath, unitType: "complete-milestone", unitId: milestoneId, boundary: "milestone", outcome: "complete" },
    {
      isolationMode: () => "none",
      currentBranch: () => "milestone/M001",
      commit: (cwd) => git(["commit", "-am", "closeout"], cwd),
      notify: () => undefined,
      pushIfAhead: (_cwd, id) => { pushes.push(id); },
    },
  ).gitVerdict;

  assert.equal(verdict("M999"), "pending");
  closeDatabase();
  assert.equal(verdict("M001"), "pending");
  assert.deepEqual(repositoryState(basePath), before);
  assert.deepEqual(pushes, []);
});

test("a completion that stopped after the merge receipt still commits nothing while it is pending", async () => {
  const { repo } = await mergedOutsideGsd();
  const head = git(["rev-parse", "main"], repo);
  await recordValidation(repo, "waived");
  prepare(sourceRevision(repo), "tool/stopped/closeout.prepare", [MERGE_EFFECT]);
  recordSettlementReceipt({
    milestoneId: "M001", effectKind: "milestone-merge", outcome: "recognized", externalRef: head,
    proof: { commitSha: head, integrationBranch: "main", milestoneBranchSha: head, codeFilesChanged: true },
  });
  assert.equal(hasPendingCloseoutEffect("M001"), false);
  writeFileSync(join(repo, "feature.txt"), "uncommitted user work\n");
  const before = repositoryState(repo);

  const closeout = runInteractiveUnitCloseout({
    basePath: repo, canonicalToolName: "gsd_complete_milestone", input: { milestoneId: "M001" },
  });

  assert.equal(closeout?.gitVerdict, "pending");
  assert.deepEqual(repositoryState(repo), before);
});

test("a replayed completion receipt of a reopened Milestone commits nothing and announces nothing", async () => {
  const { basePath } = await validatedMilestone();
  await completeInSession(basePath, "tool/first-completion");
  assert.equal(readMilestoneLifecycleStatus("M001"), "completed");
  reopenMilestone({ invocation: invocation("fixture/reopen"), milestoneId: "M001", reason: "more work" });
  writeFileSync(join(basePath, "source.ts"), "export const source = 2;\n");
  const before = repositoryState(basePath);

  _resetHasChangesCache(); // the first closeout cached a clean tree
  const replay = await completeInSession(basePath, "tool/first-completion");
  assert.match(replay.content[0]!.text, /superseded/);
  assert.deepEqual(repositoryState(basePath), before);

  git(["checkout", "-b", "milestone/M001"], basePath);
  const closeout = runInteractiveUnitCloseout({
    basePath, canonicalToolName: "gsd_complete_milestone", input: { milestoneId: "M001" },
  });
  assert.equal(closeout?.gitVerdict, "pending");
  assert.equal(closeout.notice, undefined);
});

test("uncommitted work that was validated in the worktree stays uncommitted while pending and lands with the merge", async () => {
  const { repo, worktree } = await milestoneInWorktree({ skipPrepare: true });
  writeFileSync(join(worktree, "late.txt"), "validated late work\n");
  await recordValidation(worktree, "waived");
  const before = repositoryState(worktree);

  const result = await completeInSession(worktree, "tool/pending-dirty-worktree");
  assert.match(result.content[0]!.text, /not complete/);
  assert.deepEqual(repositoryState(worktree), before);

  mergeMilestoneToMain(repo, "M001", ROADMAP);
  assert.equal(git(["show", "main:late.txt"], repo), "validated late work");
  assert.equal(readMilestoneLifecycleStatus("M001"), "completed");
});

test("interactive closeout after a recognized merge does not warn that isolation was bypassed", async () => {
  const { repo } = await mergedOutsideGsd();
  await assertCompletes(repo, "tool/direct-interactive");
  const result = runInteractiveUnitCloseout({
    basePath: repo,
    canonicalToolName: "gsd_complete_milestone",
    input: { milestoneId: "M001" },
  });
  assert.ok(result);
  assert.notEqual(result.gitVerdict, "isolation-bypassed");
  assert.equal(result.notice, undefined);
});

test("a merged branch whose worktree still exists is left for the merge of the host", async () => {
  const { repo, worktree } = await milestoneInWorktree();
  process.chdir(repo);
  git(["merge", "--ff-only", "milestone/M001"], repo);

  await assertPending(repo, "tool/direct-live", /Do not merge it yourself\. If auto-mode is stopped, run \/gsd auto/);
  assert.equal(mergeEffectReceipt(), null);
  assert.equal(existsSync(worktree), true);
});

test("direct completion keeps the GitHub close mapped only in the removed worktree", async () => {
  const { repo, worktree } = await milestoneInWorktree({ githubSync: true });
  process.chdir(repo);
  git(["merge", "--ff-only", "milestone/M001"], repo);
  git(["worktree", "remove", "--force", worktree], repo);
  assert.equal(existsSync(join(repo, ".gsd", "github-sync.json")), false);
  const closes = countGitHubCloses();
  const result = await handleCompleteMilestone(completionParams, repo, invocation("tool/direct-mapping"));
  assert.ok(!("error" in result), JSON.stringify(result));
  assert.equal(result.openEffectsNote, undefined);
  assert.equal(readMilestoneLifecycleStatus("M001"), "completed");
  assert.equal(closes.calls, 2);
  assert.equal(githubCloseReceipt()?.outcome, "performed");
});

test("auto settles a retained GitHub close once when the merge and branch deletion happened outside GSD", async (t) => {
  const { repo, worktree } = await milestoneInWorktree({ githubSync: true, autoPush: true });
  process.chdir(repo);
  git(["merge", "--ff-only", "milestone/M001"], repo);
  git(["worktree", "remove", "--force", worktree], repo);
  git(["branch", "-d", "milestone/M001"], repo);
  const previous = autoSession.active;
  t.after(() => { autoSession.active = previous; });
  autoSession.active = true;
  const closes = countGitHubCloses();
  await assertCompletes(repo, "tool/auto-deleted");
  const receipt = githubCloseReceipt();
  assert.equal(receipt?.outcome, "performed");
  assert.equal(closes.calls, 2, "one issue close and one milestone close");
  await assertCompletes(repo, "tool/auto-deleted");
  await runMilestoneCloseoutGitHub(repo, "M001");
  assert.deepEqual(githubCloseReceipt(), receipt);
  assert.equal(closes.calls, 2);
});

test("direct completion respects disabled GitHub sync even with a prepared close", async () => {
  const { repo, worktree } = await milestoneInWorktree({ githubSync: true });
  process.chdir(repo);
  git(["merge", "--ff-only", "milestone/M001"], repo);
  git(["worktree", "remove", "--force", worktree], repo);
  writeFileSync(join(repo, ".gsd", "PREFERENCES.md"), "---\nversion: 1\ngithub:\n  enabled: false\n---\n");
  const closes = countGitHubCloses();
  assert.doesNotMatch(await completionText(repo, "tool/direct-disabled"), /GitHub by hand/);
  assert.deepEqual(readMilestoneCloseoutPlan("M001")?.effects.map((effect) => effect.effectKind), ["github-milestone-close"]);
  assert.equal(closes.calls, 0);
  assert.equal(githubCloseReceipt(), null);
});

function mapGitHubMilestone(repo: string, target = "owner/repo"): void {
  const mapping = createEmptyMapping(target);
  setMilestoneRecord(mapping, "M001", {
    issueNumber: 10, ghMilestoneNumber: 3, lastSyncedAt: "2025-01-01T00:00:00Z", state: "open",
  });
  writeFileSync(join(repo, ".gsd", "github-sync.json"), JSON.stringify(mapping));
}

async function completionText(repo: string, key: string): Promise<string> {
  const result = await executeCompleteMilestone(completionParams, repo, invocation(key));
  assert.notEqual(result.isError, true, JSON.stringify(result));
  assert.equal(readMilestoneLifecycleStatus("M001"), "completed");
  return String((result.content[0] as { text?: string }).text);
}

async function offlineGitHubCompletion() {
  const { repo } = await mergedOutsideGsd(undefined, { githubSync: true });
  mapGitHubMilestone(repo);
  writeFileSync(join(repo, ".gsd", "PREFERENCES.md"),
    "---\nversion: 1\ngit:\n  isolation: worktree\ngithub:\n  enabled: true\n---\n");
  let lookups = 0;
  _setGhAvailableForTest(false);
  _setGhCloseOverridesForTest({
    detectRepo: () => { lookups++; return { ok: false, error: "offline" }; },
  });
  return { repo, lookups: () => lookups };
}

test("offline GitHub lookup explains how to restore access while the close stays open", async () => {
  const { repo } = await offlineGitHubCompletion();
  const text = await completionText(repo, "tool/offline");
  assert.match(text, /github-milestone-close still open/);
  assert.match(text, /could not ask GitHub which repository this is/i);
  assert.match(text, /connection.*gh auth status/i);
  assert.doesNotMatch(text, /verify github\.repo/i);
  assert.equal(githubCloseReceipt(), null);
});

test("offline GitHub lookup runs once per completion and is fresh on replay", async () => {
  const { repo, lookups } = await offlineGitHubCompletion();
  await completionText(repo, "tool/offline");
  assert.equal(lookups(), 1);
  await completionText(repo, "tool/offline");
  assert.equal(lookups(), 2);
});

test("direct completion reports a copied GitHub mapping and keeps the recognized branch", async () => {
  const { repo } = await mergedOutsideGsd(undefined, { githubSync: true });
  mapGitHubMilestone(repo, "other/project");
  const original = loadSyncMapping(repo);
  const closes = countGitHubCloses();
  const text = await completionText(repo, "tool/direct-copied");
  assert.equal(closes.calls, 0);
  assert.deepEqual(loadSyncMapping(repo), original);
  assert.equal(githubCloseReceipt(), null);
  assert.match(text, /recognized.*Git.*kept milestone\/M001/i);
  assert.match(text, /other\/project/);
  assert.match(text, /owner\/repo/);
  assert.match(text, /verify.*mapping/i);
});

test("auto can settle a skipped GitHub close after the project mapping is corrected", async () => {
  const { repo, worktree } = await milestoneInWorktree({ githubSync: true });
  mapGitHubMilestone(repo, "other/project");
  const closes = countGitHubCloses();
  _setPreTeardownSafetyDepsForTests({
    existsSync: () => { throw new Error("process stopped before cleanup"); },
  });
  assert.throws(() => mergeMilestoneToMain(repo, "M001", ROADMAP), /process stopped before cleanup/);
  _resetPreTeardownSafetyDepsForTests();
  assert.equal(readMilestoneLifecycleStatus("M001"), "completed");
  assert.equal(closes.calls, 0);
  assert.equal(githubCloseReceipt(), null);
  mapGitHubMilestone(repo);
  process.chdir(worktree);
  mergeMilestoneToMain(repo, "M001", ROADMAP);
  assert.equal(closes.calls, 2);
  assert.equal(githubCloseReceipt()?.outcome, "performed");
});

test("with auto_push the tool does not push and names the effects that are still open", async () => {
  const { repo, remote } = await mergedOutsideGsd(undefined, { autoPush: true, githubSync: true });
  mapGitHubMilestone(repo);
  const closes = countGitHubCloses();
  const remoteRefs = git(["show-ref"], remote);
  const openEffects = /SUMMARY\.md\. integration-push, github-milestone-close still open\. The next GSD push of main settles publication\.$/;

  assert.match(await completionText(repo, "tool/direct"), openEffects);
  assert.match(await completionText(repo, "tool/direct"), openEffects);

  assert.equal(git(["show-ref"], remote), remoteRefs);
  assert.equal(closes.calls, 0);
  assert.equal(githubCloseReceipt(), null);
});

test("a GitHub close that fails without a push to wait for is named in the answer", async () => {
  const { repo } = await mergedOutsideGsd(undefined, { githubSync: true });
  mapGitHubMilestone(repo);
  const closes = countGitHubCloses();
  _setGhAvailableForTest(false);

  assert.match(
    await completionText(repo, "tool/direct"),
    /github-milestone-close still open\. Close the milestone on GitHub by hand\.$/,
  );
  _setGhAvailableForTest(true);
  await completionText(repo, "tool/direct");
  assert.equal(closes.calls, 0, "replay does not retry a failed close");
});

test("completion after a merge outside GSD closes the GitHub milestone once", async () => {
  const { repo } = await mergedOutsideGsd(undefined, { githubSync: true });
  mapGitHubMilestone(repo);
  const closes = countGitHubCloses();

  await assertCompletes(repo, "tool/direct");
  assert.doesNotMatch(await completionText(repo, "tool/direct"), /still open/);

  assert.equal(closes.calls, 2, "one issue close and one milestone close");
  assert.equal(githubCloseReceipt()?.outcome, "performed");
});

test("a branch that is already merged is recognized and the Milestone completes", async () => {
  const { repo } = await milestoneInWorktree();
  git(["merge", "--no-ff", "-m", "manual merge", "milestone/M001"], repo);
  const mainHead = git(["rev-parse", "main"], repo);

  mergeMilestoneToMain(repo, "M001", ROADMAP);

  assert.equal(git(["rev-parse", "main"], repo), mainHead);
  assert.equal(mergeEffectReceipt()?.outcome, "recognized");
  assert.equal(getMilestone("M001")?.status, "complete");
});

/** The merge is skipped the way a session with degraded isolation skips it. */
function skipMergeUnderDegradedIsolation(repo: string, worktree: string) {
  return mergeMilestoneStandalone(
    {
      gitServiceFactory: () => { throw new Error("not used"); },
      worktreeProjection: new WorktreeStateProjection(),
      mergeMilestone: () => { throw new Error("the merge must be skipped"); },
    },
    {
      originalBasePath: repo,
      worktreeBasePath: worktree,
      milestoneId: "M001",
      isolationDegraded: true,
      notify: () => {},
    },
  );
}

test("a live auto worker at the project root owns the merge even outside its process", async () => {
  const { repo } = await mergedOutsideGsd();
  assert.equal(autoSession.active, false);
  registerAutoWorker({ projectRootRealpath: repo });
  await assertPending(repo, "tool/mcp-active", /Auto-mode will check and merge.*paused.*\/gsd auto.*resume.*stop.*again/);
  assert.equal(mergeEffectReceipt(), null);
});

test("a stopping auto worker lets an interactive dispatch recognize the merge", async () => {
  const { repo } = await mergedOutsideGsd();
  const worker = registerAutoWorker({ projectRootRealpath: repo });
  await assertPending(repo, "tool/mcp-before-stop", /Auto-mode will check and merge/);
  markWorkerStopping(worker);
  registerAutoWorker({ projectRootRealpath: repo, prefix: "dispatch" });
  await assertCompletes(repo, "tool/mcp-after-stop");
  assert.equal(mergeEffectReceipt()?.outcome, "recognized");
});

test("auto resume with degraded isolation leaves an external fast-forward for the exit step", async (t) => {
  const { repo } = await mergedOutsideGsd((root) => git(["switch", "main"], root));
  git(["switch", "milestone/M001"], repo);
  const previous = {
    active: autoSession.active, isolationDegraded: autoSession.isolationDegraded,
    basePath: autoSession.basePath, originalBasePath: autoSession.originalBasePath,
  };
  t.after(() => { Object.assign(autoSession, previous); });
  Object.assign(autoSession, { active: true, basePath: repo, originalBasePath: repo, isolationDegraded: false });
  const deps = {
    gitServiceFactory: () => { throw new Error("not used"); },
    worktreeProjection: new WorktreeStateProjection(),
    mergeMilestone: () => { throw new Error("degraded isolation skips the merge"); },
    createAutoWorktree: () => { throw new Error("worktree creation failed"); },
  };
  const lifecycle = new WorktreeLifecycle(autoSession, deps);
  const ctx = { notify: () => {} };
  const entered = lifecycle.enterMilestone("M001", ctx);
  assert.ok(!entered.ok && entered.reason === "creation-failed");
  assert.equal(autoResumeEnterFailureStop(entered, "M001"), null);
  assert.equal(autoSession.isolationDegraded, true);
  const safety = createWorktreeSafetyModule().validateUnitRoot({
    unitType: "complete-milestone", unitId: "M001", milestoneId: "M001", writeScope: "source-writing",
    projectRoot: repo, unitRoot: autoSession.basePath, expectedBranch: "milestone/M001",
    isolationMode: resolveEffectiveUnitIsolationMode(getIsolationMode(repo), autoSession.isolationDegraded),
  });
  assert.equal(safety.ok, true, JSON.stringify(safety));

  // An external deploy changes the checkout after dispatch but before the tool runs.
  git(["switch", "main"], repo);
  git(["merge", "--ff-only", "milestone/M001"], repo);
  await assertPending(repo, "tool/auto-degraded", /Auto-mode will check and merge/);
  assert.equal(mergeEffectReceipt(), null);
  const exit = lifecycle.exitMilestone("M001", { merge: true }, ctx);
  assert.equal(exit.ok, true, JSON.stringify(exit));
  assert.equal(mergeEffectReceipt()?.outcome, "recognized");
  assert.equal(readMilestoneLifecycleStatus("M001"), "completed");
});

test("a skipped merge recognizes the effect when the milestone branch is already merged", async () => {
  const { repo, worktree } = await milestoneInWorktree();
  git(["merge", "--no-ff", "-m", "manual merge", "milestone/M001"], repo);

  const result = skipMergeUnderDegradedIsolation(repo, worktree);

  assert.equal(result.merged, false);
  assert.equal(mergeEffectReceipt()?.outcome, "recognized");
  assert.equal(getMilestone("M001")?.status, "complete");
});

test("a skipped merge keeps the Milestone open while the milestone branch has unmerged work", async () => {
  const { repo, worktree } = await milestoneInWorktree();
  const branchTip = git(["rev-parse", "milestone/M001"], repo);

  assert.throws(() => skipMergeUnderDegradedIsolation(repo, worktree), /milestone\/M001 is not merged/);

  assert.equal(mergeEffectReceipt(), null);
  assert.equal(getMilestone("M001")?.status, "active");
  assert.equal(readMilestoneLifecycleStatus("M001"), "ready");
  assert.equal(git(["rev-parse", "milestone/M001"], repo), branchTip);
  assert.equal(git(["show", "main:feature.txt"], repo), "base");

  // The later merge is a real merge: the work reaches main before the branch goes.
  process.chdir(worktree);
  mergeMilestoneToMain(repo, "M001", ROADMAP);

  assert.equal(git(["show", "main:feature.txt"], repo), "milestone work");
  assert.equal(mergeEffectReceipt()?.outcome, "performed");
  assert.equal(getMilestone("M001")?.status, "complete");
});

test("a recognized receipt does not let the merge delete a branch whose work is not on the integration branch", async () => {
  const { repo, worktree } = await milestoneInWorktree();
  const branchTip = git(["rev-parse", "milestone/M001"], repo);
  const mainHead = git(["rev-parse", "main"], repo);
  recordSettlementReceipt({
    milestoneId: "M001",
    effectKind: "milestone-merge",
    outcome: "recognized",
    externalRef: mainHead,
    proof: { commitSha: mainHead, integrationBranch: "main", milestoneBranchSha: branchTip, codeFilesChanged: true },
  });

  assert.throws(() => mergeMilestoneToMain(repo, "M001", ROADMAP), /recorded as already merged, but its work is not on main/);

  assert.equal(git(["rev-parse", "milestone/M001"], repo), branchTip);
  assert.equal(existsSync(worktree), true);
  assert.equal(git(["rev-parse", "main"], repo), mainHead);
});

test("a closed root mapping supersedes the removed worktree's open GitHub close", async () => {
  const { repo, worktree } = await milestoneInWorktree({ githubSync: true, autoPush: true });
  process.chdir(repo);
  git(["merge", "--ff-only", "milestone/M001"], repo);
  git(["worktree", "remove", "--force", worktree], repo);
  const mapping = createEmptyMapping("owner/repo");
  setMilestoneRecord(mapping, "M001", {
    issueNumber: 10, ghMilestoneNumber: 3, lastSyncedAt: "2025-01-01T00:00:00Z", state: "closed",
  });
  writeFileSync(join(repo, ".gsd", "github-sync.json"), JSON.stringify(mapping));
  writeFileSync(join(repo, ".gsd", "PREFERENCES.md"), "---\nversion: 1\ngit:\n  isolation: worktree\n  auto_push: false\n---\n");
  await assertCompletes(repo, "tool/direct-closed");
  assert.deepEqual(readMilestoneCloseoutPlan("M001")?.effects.map((effect) => effect.effectKind), ["milestone-merge"]);
});

test("a plan that waits for a branch merged and deleted by hand is superseded and the Milestone completes", async () => {
  const { repo, worktree } = await milestoneInWorktree({ autoPush: true, githubSync: true });
  const closes = countGitHubCloses();
  process.chdir(repo);
  git(["merge", "milestone/M001"], repo);
  git(["worktree", "remove", "--force", worktree], repo);
  git(["branch", "-D", "milestone/M001"], repo);

  assert.throws(
    () => mergeMilestoneToMain(repo, "M001", ROADMAP),
    /milestone\/M001 does not exist, so there is nothing to merge.*\/gsd dispatch complete-milestone M001/,
  );
  assert.equal(getMilestone("M001")?.status, "active");

  const completed = await handleCompleteMilestone(completionParams, repo, invocation("tool/complete-after-manual-merge"));

  assert.ok(!("error" in completed), `completion failed: ${"error" in completed ? completed.error : ""}`);
  assert.equal(completed.pendingCloseoutEffects, undefined);
  assert.equal(completed.openEffectsNote, undefined);
  assert.deepEqual(readMilestoneCloseoutPlan("M001")?.effects.map((effect) => effect.effectKind), ["github-milestone-close"]);
  assert.equal(closes.calls, 2);
  assert.equal(githubCloseReceipt()?.outcome, "performed");
  assert.equal(getMilestone("M001")?.status, "complete");
  assert.equal(readMilestoneLifecycleStatus("M001"), "completed");
  assert.equal(git(["show", "main:feature.txt"], repo), "milestone work");
});

// The fixture sets no isolation preference, so the mode is `none`: the plan
// has a merge effect only because the tool ran inside the worktree.

test("with isolation none, a call from the project root keeps the merge of the live worktree required", async () => {
  const { repo, worktree } = await milestoneInWorktree();
  process.chdir(repo);

  const result = await handleCompleteMilestone(completionParams, repo, invocation("tool/complete-root"));

  assert.ok(!("error" in result), `closeout failed: ${"error" in result ? result.error : ""}`);
  assert.deepEqual(result.pendingCloseoutEffects, ["milestone-merge"]);
  assert.equal("summaryPath" in result, false);
  assert.equal(readMilestoneLifecycleStatus("M001"), "ready");
  assert.equal(getMilestone("M001")?.status, "active");
  assert.equal(git(["show", "main:feature.txt"], repo), "base");

  process.chdir(worktree);
  mergeMilestoneToMain(repo, "M001", ROADMAP);

  assert.equal(git(["show", "main:feature.txt"], repo), "milestone work");
  assert.equal(readMilestoneLifecycleStatus("M001"), "completed");
});

test("with isolation none and the worktree removed, the root completes only on its own validation and without unmerged work", async () => {
  const { repo, worktree } = await milestoneInWorktree();
  process.chdir(repo);
  git(["worktree", "remove", "--force", worktree], repo);
  const branchTip = git(["rev-parse", "milestone/M001"], repo);
  const mainHead = git(["rev-parse", "main"], repo);

  // The validation covers the source of the milestone branch, not of the root.
  const stale = await handleCompleteMilestone(completionParams, repo, invocation("tool/complete-root-stale"));
  assert.ok("error" in stale && /canonical validation is not current/.test(stale.error), JSON.stringify(stale));
  assert.equal(readMilestoneLifecycleStatus("M001"), "ready");

  const validated = await handleValidateMilestone({
    milestoneId: "M001",
    verdict: "pass",
    remediationRound: 0,
    successCriteriaChecklist: "- [x] Complete",
    sliceDeliveryAudit: "| S01 | delivered |",
    crossSliceIntegration: "Passed",
    requirementCoverage: "Covered",
    verificationClasses: "| Class | Evidence | Verdict |\n| --- | --- | --- |\n| Contract | focused test | PASS |",
    verdictRationale: "The source at the project root passes.",
  }, repo, { invocation: invocation("fixture/validate-root") });
  assert.ok(!("error" in validated), `validation failed: ${"error" in validated ? validated.error : ""}`);
  await assertPending(repo, "tool/complete-root-unmerged", LEFTOVER);

  // The way to say that the work is not needed. It keeps the commits.
  git(["branch", "-m", "milestone/M001", "unneeded/M001"], repo);
  const completed = await handleCompleteMilestone(completionParams, repo, invocation("tool/complete-root"));

  assert.ok(!("error" in completed), `completion failed: ${"error" in completed ? completed.error : ""}`);
  assert.equal(completed.pendingCloseoutEffects, undefined);
  assert.deepEqual(readMilestoneCloseoutPlan("M001")?.effects, []);
  assert.equal(readMilestoneLifecycleStatus("M001"), "completed");
  assert.equal(git(["rev-parse", "unneeded/M001"], repo), branchTip);
  assert.equal(git(["rev-parse", "main"], repo), mainHead);
});

// ─── Isolation is off, but a milestone branch is left over ───────────────────

/** No worktree and no isolation preference. `land` changes the repository before its root is validated. */
async function leftoverBranch(land: (repo: string) => void = () => {}): Promise<string> {
  const { repo, worktree } = await milestoneInWorktree({ skipPrepare: true });
  process.chdir(repo);
  git(["worktree", "remove", "--force", worktree], repo);
  land(repo);
  assert.equal(getIsolationMode(repo), "none");
  await recordValidation(repo, "passed", "fixture/validate-root");
  return repo;
}

const LEFTOVER = /milestone\/M001 has unmerged work against main\. Merge the branch.*git branch -m milestone\/M001 unneeded\/M001/;

test("with isolation none, a leftover branch with the only copy of the work keeps the Milestone open until it is merged", async () => {
  const repo = await leftoverBranch();
  const [mainHead, tip] = [git(["rev-parse", "main"], repo), git(["rev-parse", "milestone/M001"], repo)];

  await assertPending(repo, "tool/leftover", LEFTOVER);

  assert.equal(git(["rev-parse", "main"], repo), mainHead);
  assert.equal(git(["rev-parse", "milestone/M001"], repo), tip);
  git(["merge", "--ff-only", "milestone/M001"], repo);
  await recordValidation(repo, "passed", "fixture/validate-merged");
  await assertCompletes(repo, "tool/leftover-merged");
});

/** An active auto session at the project root. The test gets its worktree lifecycle. */
function activeAuto(t: TestContext, repo: string): WorktreeLifecycle {
  const previous = {
    active: autoSession.active, basePath: autoSession.basePath, originalBasePath: autoSession.originalBasePath,
    currentMilestoneId: autoSession.currentMilestoneId, strandedRecoveryIsolationMode: autoSession.strandedRecoveryIsolationMode,
  };
  t.after(() => { Object.assign(autoSession, previous); });
  Object.assign(autoSession, { active: true, basePath: repo, originalBasePath: repo });
  return new WorktreeLifecycle(autoSession, {
    gitServiceFactory: () => ({}) as never,
    worktreeProjection: new WorktreeStateProjection(),
    mergeMilestone: mergeMilestoneToMain,
  });
}

test("with isolation none, auto that adopted the leftover branch merges it and completes the Milestone", async (t) => {
  const repo = await leftoverBranch();
  const lifecycle = activeAuto(t, repo);
  const ctx = { notify: () => {} };
  const adopted = lifecycle.adoptStrandedMilestone("M001", repo, ctx, { mode: "branch" });
  assert.equal(adopted.ok, true, JSON.stringify(adopted));
  assert.equal(git(["branch", "--show-current"], repo), "milestone/M001");
  await recordValidation(repo, "passed", "fixture/validate-adopted");

  await assertPending(repo, "tool/adopted", /Auto-mode will check the milestone branch when it ends and may ask the user to merge it/);
  mkdirSync(join(repo, ".gsd", "milestones", "M001"), { recursive: true });
  writeFileSync(join(repo, ".gsd", "milestones", "M001", "M001-ROADMAP.md"), ROADMAP);
  const exit = lifecycle.exitMilestone("M001", { merge: true }, ctx);

  assert.equal(exit.ok, true, JSON.stringify(exit));
  assert.equal(git(["show", "main:feature.txt"], repo), "milestone work");
  assert.equal(readMilestoneLifecycleStatus("M001"), "completed");
});

test("with isolation none, a tag named like the milestone branch does not let auto settle the merge", async (t) => {
  const repo = await leftoverBranch((root) => git(["tag", "milestone/M001", "main"], root));
  const lifecycle = activeAuto(t, repo);
  await assertPending(repo, "tool/leftover-auto-tag", /Auto-mode will check/);

  const exit = lifecycle.exitMilestone("M001", { merge: true }, { notify: () => {} });

  assert.equal(exit.ok, false, JSON.stringify(exit));
  assert.equal(readMilestoneLifecycleStatus("M001"), "ready");
  assert.equal(git(["show", "refs/heads/milestone/M001:feature.txt"], repo), "milestone work");
});

for (const step of ["reopen", "validate again", "reuse validation", "validate again with GitHub"] as const) {
  test(`with isolation none, a leftover merge leaves another milestone's push receipt usable: ${step}`, async (t) => {
    const repo = await leftoverBranch((root) => git(["merge", "--ff-only", "milestone/M001"], root));
    const preferences = join(repo, ".gsd", "PREFERENCES.md");
    writeFileSync(preferences, "---\nversion: 1\ngit:\n  isolation: worktree\n  auto_push: true\n---\n");
    const head = git(["rev-parse", "main"], repo);
    const merge = {
      effectKind: "milestone-merge", outcome: "recognized", externalRef: head,
      proof: { commitSha: head, integrationBranch: "main", milestoneBranchSha: head, codeFilesChanged: true },
    } as const;
    if (step === "reopen") {
      assert.match(await completionText(repo, "tool/first"), /integration-push still open/);
      reopenMilestone({ invocation: invocation("fixture/reopen"), milestoneId: "M001", reason: "more work" });
      for (const lifecycleStatus of ["in_progress", "completed"] as const) {
        atFence(`fixture/redo-${lifecycleStatus}`, (context) => {
          adoptOrTransitionLifecycle(context, { itemKind: "slice", milestoneId: "M001", sliceId: "S01", lifecycleStatus });
          adoptOrTransitionLifecycle(context, { itemKind: "task", milestoneId: "M001", sliceId: "S01", taskId: "T01", lifecycleStatus });
        });
      }
      _getAdapter()!.prepare("UPDATE slices SET status='complete' WHERE milestone_id='M001'").run();
      _getAdapter()!.prepare("UPDATE tasks SET status='complete' WHERE milestone_id='M001'").run();
    } else {
      activeAuto(t, repo);
      await assertPending(repo, "tool/receipt", /Auto-mode will check/);
      recordSettlementReceipt({ milestoneId: "M001", ...merge });
      autoSession.active = step === "reuse validation";
    }
    const sync = step === "validate again with GitHub";
    const closes = countGitHubCloses();
    if (sync) mapGitHubMilestone(repo);
    writeFileSync(preferences, "---\nversion: 1\ngit:\n  isolation: none\n  auto_push: true\n" +
      (sync ? "github:\n  enabled: true\n  repo: owner/repo\n" : "") + "---\n");
    onMilestoneBranch(repo, () => commitFile(repo, "newer.txt", "newer work\n"));
    if (step === "reuse validation") {
      await assertPending(repo, "tool/receipt-newer-work", /Auto-mode will check/);
    } else {
      await recordValidation(repo, "passed", "fixture/validate-again");
      await assertPending(repo, "tool/receipt-newer-work", LEFTOVER);
    }

    insertMilestone({ id: "M003", title: "Independent", status: "active" });
    insertSlice({ id: "S01", milestoneId: "M003", status: "complete" });
    insertTask({ id: "T01", sliceId: "S01", milestoneId: "M003", status: "complete" });
    atFence("fixture/independent", (context) => {
      adoptOrTransitionLifecycle(context, { itemKind: "milestone", milestoneId: "M003", lifecycleStatus: "ready" });
      adoptOrTransitionLifecycle(context, { itemKind: "slice", milestoneId: "M003", sliceId: "S01", lifecycleStatus: "completed" });
      adoptOrTransitionLifecycle(context, { itemKind: "task", milestoneId: "M003", sliceId: "S01", taskId: "T01", lifecycleStatus: "completed" });
    });
    const revision = sourceRevision(repo);
    grantMilestoneValidationWaiver({
      invocation: invocation("fixture/waive-independent"), milestoneId: "M003", testedSourceRevision: revision,
      reason: "preference", policyId: "milestone-validation-waiver", policyVersion: "1",
    });
    prepareCloseout({
      invocation: invocation("fixture/prepare-independent"), milestoneId: "M003",
      sourceRevision: revision, closeout, effects: [MERGE_EFFECT, PUSH_EFFECT],
    });
    recordSettlementReceipt({ milestoneId: "M003", ...merge });
    assert.equal(settleCloseout("M003")?.canonicalStatus, "completed");
    assert.equal(hasPendingIntegrationPush("main"), true);
    settleIntegrationPush({ projectRoot: repo, remote: "origin", integrationBranch: "main" });
    assert.equal(hasPendingIntegrationPush("main"), false);
    assert.equal(readMilestoneCloseoutPlan("M003")?.effects[1]?.receipt?.externalRef, "origin/main");
    assert.equal(closes.calls, 0);
    assert.deepEqual(readMilestoneCloseoutPlan("M001")?.effects.map((effect) => effect.effectKind),
      sync ? ["milestone-merge", "integration-push", "github-milestone-close"] : ["milestone-merge"]);
    assert.equal(readMilestoneLifecycleStatus("M001"), "ready");
  });
}

async function leftoverWithGitHub() {
  const repo = await leftoverBranch();
  writeFileSync(join(repo, ".gsd", "PREFERENCES.md"),
    "---\nversion: 1\ngit:\n  isolation: none\n  auto_push: true\ngithub:\n  enabled: true\n  repo: owner/repo\n---\n");
  mapGitHubMilestone(repo);
  const closes = countGitHubCloses();
  await recordValidation(repo, "passed", "fixture/validate-again");
  const remote = git(["remote", "get-url", "origin"], repo);
  return { repo, closes, remote, before: git(["rev-parse", "main"], remote) };
}

test("with isolation none, revalidating a hand merge keeps an unpublished GitHub close open", async () => {
  const { repo, closes, remote, before } = await leftoverWithGitHub();
  await assertPending(repo, "tool/leftover-sync", LEFTOVER);
  git(["merge", "--ff-only", "milestone/M001"], repo);
  await recordValidation(repo, "passed", "fixture/validate-merged");
  assert.match(await completionText(repo, "tool/after-merge"), /github-milestone-close still open/);
  assert.equal(git(["rev-parse", "main"], remote), before);
  assert.equal(closes.calls, 0);
  assert.equal(githubCloseReceipt(), null);
});

test("with isolation none, a leftover merge waits for publication before closing GitHub", async (t) => {
  const { repo, closes, remote, before } = await leftoverWithGitHub();
  const lifecycle = activeAuto(t, repo);
  await assertPending(repo, "tool/leftover-sync", /Auto-mode will check/);
  git(["merge", "--ff-only", "milestone/M001"], repo);
  git(["remote", "set-url", "origin", join(remote, "missing")], repo);
  const exit = lifecycle.exitMilestone("M001", { merge: true }, { notify: () => {} });
  assert.equal(exit.ok, true, JSON.stringify(exit));
  assert.equal(readMilestoneLifecycleStatus("M001"), "completed");
  assert.equal(git(["rev-parse", "main"], remote), before);
  assert.equal(closes.calls, 0);
  assert.equal(githubCloseReceipt(), null);

  git(["remote", "set-url", "origin", remote], repo);
  publishMilestone({
    basePath: repo, milestoneId: "M001", milestoneTitle: "Closeout Plan", integrationBranch: "main",
    milestoneBranch: "milestone/M001", sliceSummaries: [], nothingToCommit: false,
    prefs: { autoPush: true, autoPr: false },
  });
  assert.equal(git(["rev-parse", "main"], remote), git(["rev-parse", "main"], repo));
  assert.equal(closes.calls, 2);
  assert.equal(githubCloseReceipt()?.outcome, "performed");
});

function commitFile(repo: string, path: string, content: string): void {
  writeFileSync(join(repo, path), content);
  git(["add", "-f", path], repo);
  git(["commit", "-m", path], repo);
}

/** Runs `work` on the milestone branch and goes back to main. `start` moves the branch first. */
function onMilestoneBranch(repo: string, work: () => void, start?: string): void {
  git(start ? ["switch", "-C", "milestone/M001", start] : ["switch", "milestone/M001"], repo);
  work();
  git(["switch", "main"], repo);
}

/** `milestone/M001` is checked out and holds one commit with only a file in .gsd. */
function onlyMetadataCheckedOut(repo: string): void {
  git(["switch", "-C", "milestone/M001", "main"], repo);
  commitFile(repo, ".gsd/NOTE.md", "note\n");
}

/** Product work that only the leftover branch has. */
const ONLY_COPY: Record<string, (repo: string) => void> = {
  "a leading space before .gsd": (repo) => {
    onMilestoneBranch(repo, () => {
      mkdirSync(join(repo, " .gsd"));
      commitFile(repo, " .gsd/code.ts", "export {};\n");
    }, "main");
  },
  "a branch list larger than the Git output buffer": (repo) => {
    const head = git(["rev-parse", "main"], repo);
    const refs = Array.from({ length: 10000 }, (_, i) => head + " refs/heads/" + String(i).padStart(110, "a"));
    writeFileSync(join(repo, ".git", "packed-refs"), refs.sort().join("\n") + "\n");
  },
  "a tag named like the integration branch": (repo) => git(["tag", "main", "milestone/M001"], repo),
  "the milestone branch is checked out": (repo) => git(["switch", "milestone/M001"], repo),
  "a detached HEAD on the milestone branch": (repo) => git(["switch", "--detach", "milestone/M001"], repo),
  "the milestone branch as git.main_branch": (repo) => {
    writeFileSync(join(repo, ".gsd", "PREFERENCES.md"), "---\nversion: 1\ngit:\n  main_branch: milestone/M001\n---\n");
  },
  "a submodule change that the diff settings hide": (repo) => {
    onMilestoneBranch(repo, () => {
      git(["update-index", "--add", "--cacheinfo", `160000,${git(["rev-parse", "main"], repo)},vendor`], repo);
      git(["commit", "-m", "vendor"], repo);
    }, "main");
    git(["config", "diff.ignoreSubmodules", "all"], repo);
  },
  "a deleted file that main edited": (repo) => {
    onMilestoneBranch(repo, () => { git(["rm", "feature.txt"], repo); git(["commit", "-m", "delete"], repo); }, "main");
    commitOnMain(repo, "edited on main\n");
  },
};

for (const [name, land] of Object.entries(ONLY_COPY)) {
  test(`with isolation none, the leftover branch keeps the Milestone open: ${name}`, async () => {
    const repo = await leftoverBranch(land);
    await assertPending(repo, "tool/only-copy", LEFTOVER);
  });
}

test("the answer names a command only for a Milestone id of the normal form", async () => {
  const repo = await leftoverBranch((root) => git(["branch", "milestone/M001$(id)", "milestone/M001"], root));
  assert.match(describeLeftoverMilestoneWork(repo, "M001").pending ?? "", LEFTOVER);
  assert.match(describeLeftoverMilestoneWork(repo, "M001$(id)").pending ?? "", /^(?!.*git branch -m).*rename the branch, which keeps the commits/);
});

test("with isolation none, both named targets need the work", async () => {
  const repo = await leftoverBranch((root) => git(["switch", "-c", "feature"], root));
  await assertPending(repo, "tool/both-targets", /unmerged work against main and feature\. Merge the branch into the intended destination/);
});

const UNCERTAIN: Record<string, (repo: string) => void> = {
  "a branch without a common commit": (repo) => {
    git(["update-ref", "refs/heads/milestone/M001", git(["commit-tree", "-m", "old work", "milestone/M001^{tree}"], repo)], repo);
  },
  "main needs work but the checked-out target is unrelated": (repo) => {
    git(["switch", "-c", "other", git(["commit-tree", "-m", "other", "main^{tree}"], repo)], repo);
  },
  "no known integration branch": (repo) => {
    git(["branch", "-m", "main", "develop"], repo);
    git(["switch", "milestone/M001"], repo);
  },
  "no other branch": (repo) => {
    git(["switch", "milestone/M001"], repo);
    git(["branch", "-D", "main"], repo);
  },
  "a failed merge test with an ignored submodule": (repo) => {
    ONLY_COPY["a submodule change that the diff settings hide"]!(repo);
    git(["config", "merge.renames", "not-a-boolean"], repo);
  },
  "a shallow history with only a note on the branch": (repo) => {
    onMilestoneBranch(repo, () => commitFile(repo, ".gsd/n", "note\n"), "main");
    commitOnMain(repo, "edited on main\n");
    writeFileSync(join(repo, ".git", "shallow"), git(["rev-parse", "main", "milestone/M001"], repo) + "\n");
  },
  "a metadata diff larger than the Git output buffer": (repo) => {
    const blob = git(["rev-parse", "main:feature.txt"], repo);
    const entries = Array.from({ length: 11000 }, (_, i) => "100644 blob " + blob + "\t" + String(i).padStart(110, "a"));
    const tree = (input: string) => execFileSync("git", ["mktree"], { cwd: repo, encoding: "utf8", input }).trim();
    const notes = tree(entries.join("\n") + "\n");
    const root = tree(git(["ls-tree", "main"], repo) + "\n040000 tree " + notes + "\t.gsd\n");
    git(["update-ref", "refs/heads/milestone/M001", git(["commit-tree", "-p", "main", "-m", "notes", root], repo)], repo);
  },
  "a squash merge when Git cannot run the merge test": (repo) => {
    git(["merge", "--squash", "milestone/M001"], repo);
    git(["commit", "-m", "squash by hand"], repo);
    git(["config", "merge.renames", "not-a-boolean"], repo);
  },
  "commits only in .gsd and no known integration branch": (repo) => {
    onlyMetadataCheckedOut(repo);
    git(["branch", "-m", "main", "develop"], repo);
  },
  "commits only in .gsd and a recorded integration branch that is gone": (repo) => {
    git(["branch", "release", "main"], repo);
    writeIntegrationBranch(repo, "M001", "release");
    git(["branch", "-D", "release"], repo);
    onlyMetadataCheckedOut(repo);
  },
  "commits only in .gsd without a common commit": (repo) => {
    onMilestoneBranch(repo, () => commitFile(repo, ".gsd/NOTE.md", "note\n"), "main");
    const input = `040000 tree ${git(["rev-parse", "milestone/M001:.gsd"], repo)}\t.gsd\n`;
    const tree = execFileSync("git", ["mktree"], { cwd: repo, input, encoding: "utf-8" }).trim();
    git(["update-ref", "refs/heads/milestone/M001", git(["commit-tree", "-m", "notes", tree], repo)], repo);
  },
};

for (const [name, land] of Object.entries(UNCERTAIN)) {
  test(`with isolation none, the Milestone completes with a warning: ${name}`, async () => {
    const repo = await leftoverBranch(land);
    const result = await executeCompleteMilestone(completionParams, repo, invocation("tool/uncertain"));
    assert.equal(readMilestoneLifecycleStatus("M001"), "completed", JSON.stringify(result));
    assert.equal(readMilestoneCloseoutPlan("M001"), null);
    assert.match(result.content[0]!.text, /GSD could not check whether milestone\/M001 has unmerged work \([^)]+\), so compare it before deleting the branch\./);
  });
}

/** Work of the leftover branch that has arrived, or that is not product work. */
const LANDED: Record<string, (repo: string) => void> = {
  "a fast-forward": (repo) => git(["merge", "--ff-only", "milestone/M001"], repo),
  "a merge commit and a later edit of the same file": (repo) => mergeThenFollowUp(repo),
  "a squash merge and later work on main": (repo) => {
    git(["merge", "--squash", "milestone/M001"], repo);
    git(["commit", "-m", "squash by hand"], repo);
    writeFileSync(join(repo, "later.txt"), "later work\n");
    git(["add", "later.txt"], repo);
    git(["commit", "-m", "later work"], repo);
  },
  "a squash merge with another change of the same file on main": (repo) => {
    commitFile(repo, "feature.txt", "first\n2\n3\n4\n5\n6\nlast\n");
    onMilestoneBranch(repo, () => commitFile(repo, "feature.txt", "milestone work\n2\n3\n4\n5\n6\nlast\n"), "main");
    commitFile(repo, "feature.txt", "first\n2\n3\n4\n5\n6\nchanged on main\n");
    git(["merge", "--squash", "milestone/M001"], repo);
    git(["commit", "-m", "squash by hand"], repo);
  },
  "a fast-forward while a branch without a common commit is checked out": (repo) => {
    git(["merge", "--ff-only", "milestone/M001"], repo);
    git(["switch", "-c", "other", git(["commit-tree", "-m", "other", "main~1^{tree}"], repo)], repo);
  },
  "a fast-forward on the checkout when the integration branch is unrelated": (repo) => {
    git(["switch", "-c", "feature", "milestone/M001"], repo);
    git(["branch", "-f", "main", git(["commit-tree", "-m", "other", "main^{tree}"], repo)], repo);
  },
  "a fast-forward and a file named HEAD": (repo) => {
    git(["merge", "--ff-only", "milestone/M001"], repo);
    writeFileSync(join(repo, "HEAD"), "a file\n");
  },
  "commits only in .gsd": (repo) => onMilestoneBranch(repo, () => commitFile(repo, ".gsd/NOTES.md", "notes\n"), "main"),
  "a milestone branch without a commit": (repo) => {
    rmSync(join(repo, ".git"), { recursive: true, force: true });
    git(["init", "-b", "milestone/M001"], repo);
  },
  "a merge into the feature branch that is checked out": (repo) => {
    git(["switch", "-c", "feature"], repo);
    git(["merge", "--ff-only", "milestone/M001"], repo);
  },
  "no milestone branch at all": (repo) => git(["branch", "-D", "milestone/M001"], repo),
};

for (const [landed, land] of Object.entries(LANDED)) {
  test(`with isolation none, the Milestone completes without a merge effect: ${landed}`, async () => {
    const repo = await leftoverBranch(land);
    const result = await executeCompleteMilestone(completionParams, repo, invocation("tool/landed"));
    assert.equal(readMilestoneLifecycleStatus("M001"), "completed", JSON.stringify(result));
    assert.doesNotMatch(result.content[0]!.text, /could not check/);
    assert.equal(readMilestoneCloseoutPlan("M001"), null);
  });
}

test("with isolation none, a recorded squash of GSD lets the Milestone complete after a later edit of the same file", async () => {
  const repo = await leftoverBranch();
  // Isolation is on when GSD prepares and merges, and off afterwards.
  const preferences = join(repo, ".gsd", "PREFERENCES.md");
  writeFileSync(preferences, "---\nversion: 1\ngit:\n  isolation: worktree\n---\n");
  await assertPending(repo, "tool/isolated", /not on main/);
  rmSync(preferences);
  git(["merge", "--squash", "milestone/M001"], repo);
  git(["commit", "-m", "squash"], repo);
  const head = git(["rev-parse", "main"], repo);
  recordSettlementReceipt({
    milestoneId: "M001", effectKind: "milestone-merge", outcome: "performed", externalRef: head,
    proof: {
      commitSha: head, integrationBranch: "main",
      milestoneBranchSha: git(["rev-parse", "milestone/M001"], repo), codeFilesChanged: true,
    },
  });
  commitOnMain(repo, "edited later\n");
  await recordValidation(repo, "waived");
  await assertCompletes(repo, "tool/leftover-settled");
});

test("after a conflict resolved by hand, a new validation lets the tool complete the Milestone", async () => {
  const { repo, worktree } = await milestoneInWorktree();
  commitOnMain(repo, "conflicting change on main\n");
  assert.throws(() => mergeMilestoneToMain(repo, "M001", ROADMAP), MergeConflictError);
  process.chdir(repo);
  commitOnMain(repo, "resolved by hand\n");
  git(["worktree", "remove", "--force", worktree], repo);
  git(["branch", "-D", "milestone/M001"], repo);

  const stale = await handleCompleteMilestone(completionParams, repo, invocation("tool/complete-stale"));
  assert.ok("error" in stale && /canonical validation is not current/.test(stale.error), JSON.stringify(stale));
  assert.equal(getMilestone("M001")?.status, "active");

  const validated = await handleValidateMilestone({
    milestoneId: "M001",
    verdict: "pass",
    remediationRound: 0,
    successCriteriaChecklist: "- [x] Complete",
    sliceDeliveryAudit: "| S01 | delivered |",
    crossSliceIntegration: "Passed",
    requirementCoverage: "Covered",
    verificationClasses: "| Class | Evidence | Verdict |\n| --- | --- | --- |\n| Contract | focused test | PASS |",
    verdictRationale: "The resolved merge passes.",
  }, repo, { invocation: invocation("fixture/validate-resolved") });
  assert.ok(!("error" in validated), `validation failed: ${"error" in validated ? validated.error : ""}`);
  const completed = await handleCompleteMilestone(completionParams, repo, invocation("tool/complete-resolved"));

  assert.ok(!("error" in completed), `completion failed: ${"error" in completed ? completed.error : ""}`);
  assert.equal(getMilestone("M001")?.status, "complete");
  assert.equal(readMilestoneLifecycleStatus("M001"), "completed");
});

test("the interactive closeout notice says a prepared Milestone is not complete yet", async () => {
  const { worktree } = await milestoneInWorktree();
  const notices: string[] = [];

  const result = closeUnit(
    { basePath: worktree, unitType: "complete-milestone", unitId: "M001", boundary: "milestone", outcome: "complete" },
    {
      isolationMode: () => "worktree",
      currentBranch: () => "milestone/M001",
      commit: () => null,
      notify: (message) => { notices.push(message); },
    },
  );

  assert.equal(result.gitVerdict, "pending");
  assert.match(notices[0] ?? "", /closeout is prepared on milestone\/M001.*\/gsd dispatch complete-milestone M001/);
});

test("each change of the integration branch is one Domain Operation that names the branch it replaced", async () => {
  const { basePath } = await validatedMilestone();
  const revision = readDomainOperationFence().revision;

  writeIntegrationBranch(basePath, "M001", "release");
  writeIntegrationBranch(basePath, "M001", "release");
  writeIntegrationBranch(basePath, "M001", "main");
  writeIntegrationBranch(basePath, "M001", "release");

  const recorded = _getAdapter()!.prepare(`
    SELECT event.payload_json
    FROM workflow_domain_events event
    JOIN workflow_operations operation ON operation.operation_id = event.operation_id
    WHERE operation.operation_type = 'milestone.integration_branch.record'
      AND event.event_type = 'milestone.integration_branch.recorded'
    ORDER BY event.project_revision
  `).all().map((row) => JSON.parse(String(row["payload_json"])));
  assert.deepEqual(recorded, [
    { milestoneId: "M001", integrationBranch: "release", previous: null },
    { milestoneId: "M001", integrationBranch: "main", previous: "release" },
    { milestoneId: "M001", integrationBranch: "release", previous: "main" },
  ]);
  assert.equal(readDomainOperationFence().revision, revision + 3);
  assert.equal(readIntegrationBranch(basePath, "M001"), "release");
});

test("deleting META.json does not change the branch the Milestone merges to", async () => {
  const { repo } = await milestoneInWorktree();
  git(["checkout", "-b", "release"], repo);
  writeIntegrationBranch(repo, "M001", "release");
  assert.equal(existsSync(milestoneMetaPath(repo, "M001")), true);

  rmSync(milestoneMetaPath(repo, "M001"));

  assert.equal(readIntegrationBranch(repo, "M001"), "release");
  mergeMilestoneToMain(repo, "M001", ROADMAP);
  assert.equal(git(["show", "release:feature.txt"], repo), "milestone work");
  assert.equal(git(["show", "main:feature.txt"], repo), "base");
});

// ─── Solo-mode completion honors auto_push (#2874) ───────────────────────────

/**
 * M001 completes directly on the integration branch: isolation defaults to
 * none, so there is no worktree, no milestone branch, and no merge step —
 * tool-driven completion is the only publication point. `autoPush` writes the
 * preference; a bare `origin` is always created and main is pushed to it as
 * the baseline. Local main is then left one commit ahead — the
 * accumulated-unpushed state from #2874 — unless `diverged` also advances
 * origin/main by a commit main does not have.
 */
async function milestoneOnIntegrationBranch(options: {
  autoPush?: boolean;
  diverged?: boolean;
} = {}): Promise<{ repo: string; remote: string }> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "gsd-solo-push-")));
  tempDirs.add(root);
  process.env.HOME = join(root, "home");
  process.env.GSD_HOME = join(root, "home", ".gsd");
  mkdirSync(process.env.GSD_HOME, { recursive: true });
  _clearGsdRootCache();
  _resetServiceCache();

  const repo = join(root, "repo");
  const remote = join(root, "origin.git");
  mkdirSync(repo);
  git(["init", "-b", "main"], repo);
  git(["config", "user.email", "test@example.com"], repo);
  git(["config", "user.name", "Test"], repo);
  writeFileSync(join(repo, ".gitignore"), ".gsd/\n");
  writeFileSync(join(repo, "feature.txt"), "base\n");
  git(["add", "."], repo);
  git(["commit", "-m", "init"], repo);
  git(["init", "--bare", "-b", "main", remote], root); // -b: the clone below must start on main
  git(["remote", "add", "origin", remote], repo);
  git(["push", "-u", "origin", "main"], repo);

  if (options.diverged) {
    const mirror = join(root, "mirror");
    git(["clone", remote, mirror], root);
    git(["config", "user.email", "test@example.com"], mirror);
    git(["config", "user.name", "Test"], mirror);
    writeFileSync(join(mirror, "remote-only.txt"), "remote\n");
    git(["add", "."], mirror);
    git(["commit", "-m", "chore: remote-side commit"], mirror);
    git(["push", "origin", "main"], mirror);
  }
  writeFileSync(join(repo, "feature.txt"), "milestone work\n");
  git(["commit", "-am", "feat: milestone work"], repo);

  mkdirSync(join(repo, ".gsd", "milestones", "M001"), { recursive: true });
  if (options.autoPush) {
    writeFileSync(
      join(repo, ".gsd", "PREFERENCES.md"),
      "---\nversion: 1\ngit:\n  auto_push: true\n---\n",
    );
  }

  assert.equal(openDatabase(join(repo, ".gsd", "gsd.db")), true);
  insertMilestone({ id: "M001", title: "Closeout Plan", status: "active" });
  insertSlice({ id: "S01", milestoneId: "M001", status: "complete" });
  insertTask({ id: "T01", sliceId: "S01", milestoneId: "M001", status: "complete" });
  atFence("fixture/adopt", (context) => {
    adoptOrTransitionLifecycle(context, {
      itemKind: "milestone", milestoneId: "M001", lifecycleStatus: "ready",
    });
    adoptOrTransitionLifecycle(context, {
      itemKind: "slice", milestoneId: "M001", sliceId: "S01", lifecycleStatus: "completed",
    });
    adoptOrTransitionLifecycle(context, {
      itemKind: "task", milestoneId: "M001", sliceId: "S01", taskId: "T01", lifecycleStatus: "completed",
    });
  });
  await recordValidation(repo, "passed");
  return { repo, remote };
}

/**
 * The production sequence for an interactive (non-auto) milestone
 * completion: the tool handler, then the host's closeout hook (which owns
 * the durable commit and, since #2874, the solo-mode auto_push honor point).
 */
function completeMilestoneInteractively(basePath: string, key: string) {
  return async () => {
    const completed = await handleCompleteMilestone(completionParams, basePath, invocation(key));
    assert.ok(!("error" in completed), `completion failed: ${"error" in completed ? completed.error : ""}`);
    const closeout = runInteractiveUnitCloseout({
      basePath,
      canonicalToolName: "gsd_complete_milestone",
      input: { milestoneId: "M001" },
    });
    assert.ok(closeout, "expected the interactive closeout to run");
    assert.notEqual(closeout.gitVerdict, "commit-failed");
    return completed;
  };
}

test("solo completion pushes the closeout commit when auto_push is on and main is ahead (#2874)", async () => {
  const { repo, remote } = await milestoneOnIntegrationBranch({ autoPush: true });

  const completed = await handleCompleteMilestone(completionParams, repo, invocation("tool/complete-solo"));
  assert.ok(!("error" in completed), `completion failed: ${"error" in completed ? completed.error : ""}`);

  // Work the agent left uncommitted lands in the closeout commit, which the
  // push must follow — never precede.
  writeFileSync(join(repo, "feature.txt"), "milestone work v2\n");
  // A hostile push config must not remap or force an unattended auto push.
  git(["config", "remote.origin.push", "+refs/heads/main:refs/heads/evil"], repo);

  const closeout = runInteractiveUnitCloseout({
    basePath: repo,
    canonicalToolName: "gsd_complete_milestone",
    input: { milestoneId: "M001" },
  });
  assert.equal(closeout?.gitVerdict, "committed");
  assert.equal(getMilestone("M001")?.status, "complete");

  // The push carried the closeout commit itself, straight to the same branch.
  assert.equal(git(["rev-parse", "main"], remote), git(["rev-parse", "main"], repo));
  const heads = git(["ls-remote", "--heads", remote], repo);
  assert.match(heads, /refs\/heads\/main/);
  assert.doesNotMatch(heads, /refs\/heads\/evil/, "the push config remap must not apply");
  const [pushEvent] = queryJournal(repo, { eventType: "milestone-pushed" });
  assert.ok(pushEvent, "expected a milestone-pushed journal event");
  assert.equal(pushEvent.data?.pushed, true);
  assert.equal(pushEvent.data?.branch, "main");
  assert.equal(pushEvent.data?.remote, "origin");
});

test("solo completion does not attempt a push when main is not ahead (#2874)", async () => {
  const { repo, remote } = await milestoneOnIntegrationBranch({ autoPush: true });
  git(["push", "origin", "main"], repo); // bring the upstream in sync
  // Point origin at a dead path: an unwanted push attempt would fail loud
  // instead of passing silently, so no journal event proves the ahead check
  // suppressed the push.
  git(["remote", "set-url", "origin", join(remote, "missing")], repo);

  await completeMilestoneInteractively(repo, "tool/complete-solo-synced")();

  assert.equal(getMilestone("M001")?.status, "complete");
  assert.equal(
    queryJournal(repo, { eventType: "milestone-pushed" }).length,
    0,
    "no push attempt, no journal event",
  );
});

test("a diverged integration branch is left for the owner: no push, remote unchanged (#2874)", async () => {
  const { repo, remote } = await milestoneOnIntegrationBranch({ autoPush: true, diverged: true });
  const remoteHeadBefore = git(["rev-parse", "main"], remote);

  await completeMilestoneInteractively(repo, "tool/complete-solo-diverged")();

  assert.equal(getMilestone("M001")?.status, "complete");
  // The plain push is rejected without force: origin/main keeps its own tip.
  assert.equal(git(["rev-parse", "main"], remote), remoteHeadBefore);
  const [pushEvent] = queryJournal(repo, { eventType: "milestone-pushed" });
  assert.ok(pushEvent, "the rejected push is logged durably");
  assert.equal(pushEvent.data?.pushed, false);
  assert.equal(typeof pushEvent.data?.error, "string");
});

test("solo completion leaves everything unpushed when auto_push is off (#2874)", async () => {
  const { repo, remote } = await milestoneOnIntegrationBranch();
  const remoteHeadBefore = git(["rev-parse", "main"], remote);

  await completeMilestoneInteractively(repo, "tool/complete-solo-off")();

  assert.equal(getMilestone("M001")?.status, "complete");
  assert.equal(git(["rev-parse", "main"], remote), remoteHeadBefore);
  assert.equal(queryJournal(repo, { eventType: "milestone-pushed" }).length, 0);
});

test("interactive closeout never solo-pushes a surviving milestone worktree branch (#2874)", async () => {
  // The worktree exists and is on milestone/M001, but the preferences say
  // isolation none (unset). The host hook still runs the closeout there; the
  // physical worktree veto keeps publication in the worktree merge flow.
  const { remote, worktree } = await milestoneInWorktree({ autoPush: true });
  const remoteMainBefore = git(["rev-parse", "main"], remote);

  const closeout = runInteractiveUnitCloseout({
    basePath: worktree,
    canonicalToolName: "gsd_complete_milestone",
    input: { milestoneId: "M001" },
  });
  assert.ok(closeout, "expected the interactive closeout to run");
  assert.notEqual(closeout.gitVerdict, "commit-failed");

  const heads = git(["ls-remote", "--heads", remote], worktree);
  assert.doesNotMatch(heads, /refs\/heads\/milestone\//, "no solo push of the milestone branch");
  assert.equal(git(["rev-parse", "main"], remote), remoteMainBefore);
  assert.equal(queryJournal(worktree, { eventType: "milestone-pushed" }).length, 0);
});

test("interactive closeout of a completed Milestone does not push from its surviving worktree (#2874)", async () => {
  const { repo, remote, worktree } = await milestoneInWorktree({ autoPush: true });
  const head = git(["rev-parse", "main"], repo);
  recordSettlementReceipt({
    milestoneId: "M001", effectKind: "milestone-merge", outcome: "performed", externalRef: head,
    proof: {
      commitSha: head, integrationBranch: "main",
      milestoneBranchSha: git(["rev-parse", "milestone/M001"], repo), codeFilesChanged: true,
    },
  });
  settleCloseout("M001");
  assert.equal(readMilestoneLifecycleStatus("M001"), "completed");
  git(["branch", "--set-upstream-to", "origin/main"], worktree); // so the branch counts as ahead
  const remoteRefs = git(["ls-remote", "--heads", remote], worktree);

  const closeout = runInteractiveUnitCloseout({
    basePath: worktree, canonicalToolName: "gsd_complete_milestone", input: { milestoneId: "M001" },
  });

  assert.equal(closeout?.gitVerdict, "nothing-to-commit");
  assert.equal(git(["ls-remote", "--heads", remote], worktree), remoteRefs);
  assert.equal(queryJournal(worktree, { eventType: "milestone-pushed" }).length, 0);
});
