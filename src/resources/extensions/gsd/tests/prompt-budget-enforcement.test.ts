/**
 * Prompt budget enforcement tests — verifies that budget-aware prompt builders
 * truncate content at section boundaries, that plan-slice includes executor
 * context constraints, and that prompt builders thread the real executor
 * context window through to the budget engine (issue #4142).
 */

import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

import type { ExtensionContext } from "@gsd/pi-coding-agent";

import {
  buildCompleteMilestonePrompt,
  buildCompleteSlicePrompt,
  buildDiscussMilestonePrompt,
  buildDiscussProjectPrompt,
  buildDiscussRequirementsPrompt,
  buildExecuteTaskPrompt,
  buildGateEvaluatePrompt,
  buildParallelResearchSlicesPrompt,
  buildPlanMilestonePrompt,
  buildPlanSlicePrompt,
  buildReactiveExecutePrompt,
  buildReassessRoadmapPrompt,
  buildRefineSlicePrompt,
  buildReplanSlicePrompt,
  buildResearchMilestonePrompt,
  buildResearchProjectPrompt,
  buildResearchSlicePrompt,
  buildRewriteDocsPrompt,
  buildRunUatPrompt,
  buildTaskRecoveryReplanPrompt,
  buildValidateMilestonePrompt,
  buildWorkflowPreferencesPrompt,
  inlineDependencySummaries,
} from "../auto-prompts.js";
import { _flushDeferredContextMaintenanceForTest, buildBeforeAgentStartResult } from "../bootstrap/system-context.js";
import { executeDomainOperation } from "../db/domain-operation.js";
import { adoptOrTransitionLifecycle, readDomainOperationFence } from "../db/writers/lifecycle-commands.js";
import { postUnitPostVerification, type PostUnitContext } from "../auto-post-unit.js";
import { AutoSession } from "../auto/session.js";
import { appendCapture } from "../captures.js";
import { listQueuedSidecarItems } from "../db/unit-dispatch-sidecars.js";
import { createMemory } from "../memory-store.js";
import { buildQuickTaskPrompt } from "../triage-resolution.js";
import { resolveManifest } from "../unit-context-manifest.js";
import { UNIT_REGISTRY } from "../unit-registry.js";
import { _resetLogs, peekLogs } from "../workflow-logger.js";
import { claimTaskAttempt, settleTaskAttempt } from "../task-execution-domain-operation.js";
import { recordFailureAndSelectRecovery } from "../task-recovery-domain-operation.js";
import { renderKnowledgeProjection } from "../knowledge-projection.js";
import { createWorkspace, scopeMilestone } from "../workspace.js";
import { buildDiscussSlicePrompt } from "../guided-flow.js";
import { computeBudgets, truncateAtSectionBoundary } from "../context-budget.js";
import { relSlicePath } from "../paths.js";
import {
  _getAdapter,
  closeDatabase,
  insertArtifact,
  insertMilestone,
  insertSlice,
  insertTask,
  isDbAvailable,
  openDatabase,
} from "../gsd-db.js";
import { saveMilestoneFilesAsArtifacts } from "./narrative-artifact-fixture.js";

const __dirname = dirname(fileURLToPath(import.meta.url));

// ─── Fixture helpers ──────────────────────────────────────────────────────────

function createFixtureBase(): string {
  return mkdtempSync(join(tmpdir(), "gsd-prompt-budget-test-"));
}

function cleanup(base: string): void {
  // Fixtures that seed slice rows open an in-memory DB; close it so the next
  // test starts from a clean singleton.
  try { closeDatabase(); } catch { /* no DB open for this fixture */ }
  rmSync(base, { recursive: true, force: true });
}

/**
 * Seed the slice rows `inlineDependencySummaries` reads. Post-cutover the
 * `depends` edge comes from the DB only (`getSlice`), so the ROADMAP the
 * fixture writes is projection context — the rows below are what the prompt
 * builders actually resolve dependencies from.
 */
function seedSliceRows(mid: string, sid: string, deps: string[]): void {
  openDatabase(":memory:");
  assert.ok(isDbAvailable(), "fixture must have an open DB");
  insertMilestone({ id: mid, title: "Test", status: "active" });
  deps.forEach((dep, i) => {
    insertSlice({ milestoneId: mid, id: dep, title: `Dep ${dep}`, status: "complete", risk: "low", depends: [], sequence: i + 1 });
  });
  insertSlice({ milestoneId: mid, id: sid, title: "Current slice", status: "in_progress", risk: "medium", depends: deps, sequence: deps.length + 1 });
}

/**
 * Set up a minimal milestone with a roadmap declaring slice dependencies and
 * dependency slice summaries on disk.
 */
function setupDependencyFixture(
  base: string,
  mid: string,
  sid: string,
  deps: string[],
  summaries: Record<string, string>,
): void {
  const msDir = join(base, ".gsd", "milestones", mid);
  mkdirSync(msDir, { recursive: true });

  // Build roadmap content — sid depends on deps
  const depStr = deps.join(", ");
  const sliceLines = [
    `- [x] **${deps[0]}: Done dep** \`risk:low\` \`depends:[]\``,
    `- [ ] **${sid}: Current slice** \`risk:medium\` \`depends:[${depStr}]\``,
  ];
  // Add any extra deps as completed slices
  for (let i = 1; i < deps.length; i++) {
    sliceLines.unshift(`- [x] **${deps[i]}: Another dep** \`risk:low\` \`depends:[]\``);
  }
  const roadmapContent = [
    "# Roadmap",
    "",
    "## Slices",
    "",
    ...sliceLines,
  ].join("\n");
  writeFileSync(join(msDir, `${mid}-ROADMAP.md`), roadmapContent);

  seedSliceRows(mid, sid, deps);

  // Write dependency slice summaries
  for (const [depId, content] of Object.entries(summaries)) {
    const sliceDir = join(msDir, "slices", depId);
    mkdirSync(sliceDir, { recursive: true });
    writeFileSync(join(sliceDir, `${depId}-SUMMARY.md`), content);
  }

  // Ensure target slice dir exists
  const targetSliceDir = join(msDir, "slices", sid);
  mkdirSync(targetSliceDir, { recursive: true });

  saveMilestoneFilesAsArtifacts(base);
}

function setupFlatPhaseSlicePlan(base: string): void {
  const phaseDir = join(base, ".gsd", "phases", "01-flat-phase");
  mkdirSync(phaseDir, { recursive: true });
  writeFileSync(
    join(phaseDir, "01-01-PLAN.md"),
    [
      "# S01: Flat phase slice",
      "",
      "## Tasks",
      "",
      "- [ ] **T01: Flat task** `est:15m`",
      "",
      "## Verification",
      "",
      "- Rendered prompt points at this slice plan.",
    ].join("\n"),
  );
  // Prompt builders read the plan from its artifact row.
  openDatabase(":memory:");
  insertArtifact({
    path: "phases/01-flat-phase/01-01-PLAN.md",
    artifact_type: "PLAN",
    milestone_id: "M001",
    slice_id: "S01",
    task_id: null,
    full_content: readFileSync(join(phaseDir, "01-01-PLAN.md"), "utf-8"),
  });
}

// ─── inlineDependencySummaries truncation ─────────────────────────────────────

describe("prompt-budget: inlineDependencySummaries truncation", () => {
  let base: string;

  beforeEach(() => {
    base = createFixtureBase();
  });

  afterEach(() => {
    cleanup(base);
  });

  it("passes through all content when budget is larger than total", async () => {
    const summaryContent = "### Results\n\nEverything works.\n\n### Forward Intelligence\n\nWatch out for X.";
    setupDependencyFixture(base, "M001", "S02", ["S01"], {
      S01: summaryContent,
    });

    const result = await inlineDependencySummaries("M001", "S02", base, 100_000);
    assert.ok(result.includes("Everything works."), "should include full summary content");
    assert.ok(result.includes("Watch out for X."), "should include forward intelligence");
    assert.ok(!result.includes("[...truncated"), "should not have truncation marker");
  });

  it("truncates at section boundaries when budget is small", async () => {
    // Create a large summary with multiple sections
    const sections = [];
    for (let i = 0; i < 10; i++) {
      sections.push(`### Section ${i}\n\n${"Lorem ipsum dolor sit amet. ".repeat(50)}`);
    }
    const largeSummary = sections.join("\n\n");

    setupDependencyFixture(base, "M001", "S02", ["S01"], {
      S01: largeSummary,
    });

    // Use a budget smaller than total content
    const result = await inlineDependencySummaries("M001", "S02", base, 500);
    assert.ok(result.includes("[...truncated"), "should have truncation marker when over budget");
    assert.ok(result.length <= 600, `result should be near budget limit, got ${result.length}`);
  });

  it("returns content unchanged when no budget is provided (backward compat)", async () => {
    const sections = [];
    for (let i = 0; i < 5; i++) {
      sections.push(`### Section ${i}\n\n${"Content block. ".repeat(30)}`);
    }
    const largeSummary = sections.join("\n\n");

    setupDependencyFixture(base, "M001", "S02", ["S01"], {
      S01: largeSummary,
    });

    // No budget parameter — backward-compatible behavior
    const result = await inlineDependencySummaries("M001", "S02", base);
    assert.ok(!result.includes("[...truncated"), "should not truncate without budget");
    assert.ok(result.includes("Section 4"), "should include all sections");
  });

  it("handles multiple dependency summaries with truncation", async () => {
    const summary1 = "### S01 Results\n\nFirst dep done.\n\n### S01 Notes\n\nSome notes.";
    const summary2 = "### S02 Results\n\nSecond dep done.\n\n### S02 Notes\n\nMore notes.";
    setupDependencyFixture(base, "M001", "S03", ["S01", "S02"], {
      S01: summary1,
      S02: summary2,
    });

    // Budget large enough for all content
    const fullResult = await inlineDependencySummaries("M001", "S03", base, 100_000);
    assert.ok(fullResult.includes("First dep done."), "should have S01 content");
    assert.ok(fullResult.includes("Second dep done."), "should have S02 content");

    // Budget too small for all
    const truncResult = await inlineDependencySummaries("M001", "S03", base, 200);
    assert.ok(truncResult.includes("[...truncated"), "should truncate when budget is small");
  });

  it("returns no-dependencies marker when slice has no deps", async () => {
    const msDir = join(base, ".gsd", "milestones", "M001");
    mkdirSync(msDir, { recursive: true });
    const roadmap = "# Roadmap\n\n## Slices\n\n- [ ] **S01: Solo** `risk:low` `depends:[]`\n";
    writeFileSync(join(msDir, "M001-ROADMAP.md"), roadmap);
    // Seed the slice row with an empty `depends` so this exercises the real
    // zero-dependency branch rather than the "no DB row" path.
    seedSliceRows("M001", "S01", []);

    const result = await inlineDependencySummaries("M001", "S01", base, 1000);
    assert.equal(result, "- (no dependencies)");
  });

  // Regression for issue #4435: a slice with 12 declared dependencies on a
  // small-window (32K) model should not inject the full concatenated 55-70K
  // chars of dep summaries. Exercises the budget the builders now pass in
  // (computeBudgets(32000).summaryBudgetChars ≈ 19_200 chars).
  it("caps 12 cumulative dep summaries at the 32K summaryBudgetChars (#4435)", async () => {
    const depIds = Array.from({ length: 12 }, (_, i) => `S${String(i + 1).padStart(2, "0")}`);
    const section = (label: string) => `### ${label}\n\n${"Lorem ipsum dolor sit amet. ".repeat(200)}`;
    const perSummary = [section("Results"), section("Key Decisions"), section("Forward Intelligence")].join("\n\n");
    const summaries: Record<string, string> = {};
    for (const id of depIds) summaries[id] = perSummary;

    setupDependencyFixture(base, "M001", "S13", depIds, summaries);

    const budget32K = computeBudgets(32_000).summaryBudgetChars;
    const result = await inlineDependencySummaries("M001", "S13", base, budget32K);

    // The total raw content would be 12 × ~17K chars ≈ 200K chars. Budget at
    // 32K is ~19.2K chars. The result must be bounded and the overflow marker
    // must be present.
    assert.ok(result.length <= budget32K + 200, `result must fit within 32K summary budget, got ${result.length}`);
    assert.ok(result.includes("[...truncated"), "must emit the truncation marker when over budget");

    // Unbounded call returns the full ~200K — confirms this is the regression surface.
    const unbounded = await inlineDependencySummaries("M001", "S13", base);
    assert.ok(unbounded.length > budget32K * 5, "unbounded call should blow past the 32K budget (regression baseline)");
  });
});

// ─── plan-slice template includes executor constraints placeholder ────────────

describe("prompt-budget: plan-slice template", () => {
  it("rendered plan-slice prompt includes executor context constraints", async () => {
    const base = createFixtureBase();
    try {
      setupDependencyFixture(base, "M001", "S01", ["S00"], { S00: "### Results\n\nDone." });
      const prompt = await buildPlanSlicePrompt("M001", "Milestone", "S01", "Current slice", base, "minimal", {
        sessionContextWindow: 128_000,
      });
      assert.match(prompt, /Executor Context Constraints/);
      assert.match(prompt, /128K token/);
    } finally {
      cleanup(base);
    }
  });

  it("does not inline milestone-wide decisions when slice title has no specific scope", async () => {
    const base = createFixtureBase();
    try {
      setupDependencyFixture(base, "M001", "S01", ["S00"], { S00: "### Results\n\nDone." });
      writeFileSync(
        join(base, ".gsd", "DECISIONS.md"),
        "# Decisions\n\n- This broad decision body should stay out of generic slice planning prompts.\n",
      );

      const prompt = await buildPlanSlicePrompt("M001", "Milestone", "S01", "Setup implementation testing", base, "standard");

      assert.match(prompt, /### On-demand Decisions/);
      assert.match(prompt, /\.gsd\/DECISIONS\.md/);
      assert.doesNotMatch(prompt, /broad decision body should stay out/);
    } finally {
      cleanup(base);
    }
  });
});

describe("prompt-budget: research-slice context", () => {
  it("does not inline milestone-wide decisions when slice title has no specific scope", async () => {
    const base = createFixtureBase();
    try {
      setupDependencyFixture(base, "M001", "S01", ["S00"], { S00: "### Results\n\nDone." });
      writeFileSync(
        join(base, ".gsd", "DECISIONS.md"),
        "# Decisions\n\n- This broad research decision body should stay out of generic slice research prompts.\n",
      );

      const prompt = await buildResearchSlicePrompt("M001", "Milestone", "S01", "Setup implementation testing", base);

      assert.match(prompt, /### On-demand Decisions/);
      assert.match(prompt, /\.gsd\/DECISIONS\.md/);
      assert.doesNotMatch(prompt, /broad research decision body should stay out/);
    } finally {
      cleanup(base);
    }
  });
});

// ─── Executor constraints formatting ──────────────────────────────────────────

describe("prompt-budget: executor constraints formatting", () => {
  it("128K window produces different constraints than 1M window", () => {
    const budget128K = computeBudgets(128_000);
    const budget1M = computeBudgets(1_000_000);

    // Task count ranges should differ
    assert.notEqual(
      budget128K.taskCountRange.max,
      budget1M.taskCountRange.max,
      "128K and 1M should have different max task counts",
    );

    // Inline context budgets should differ
    assert.ok(
      budget1M.inlineContextBudgetChars > budget128K.inlineContextBudgetChars,
      "1M should have larger inline context budget than 128K",
    );

    // Format constraint blocks and verify they differ
    const format = (b: ReturnType<typeof computeBudgets>, windowTokens: number) => {
      const { min, max } = b.taskCountRange;
      const execWindowK = Math.round(windowTokens / 1000);
      const perTaskBudgetK = Math.round(b.inlineContextBudgetChars / 1000);
      return [
        `## Executor Context Constraints`,
        ``,
        `The agent that executes each task has a **${execWindowK}K token** context window.`,
        `- Recommended task count for this slice: **${min}–${max} tasks**`,
        `- Each task gets ~${perTaskBudgetK}K chars of inline context (plans, code, decisions)`,
        `- Keep individual tasks completable within a single context window — if a task needs more context than fits, split it`,
      ].join("\n");
    };

    const constraints128K = format(budget128K, 128_000);
    const constraints1M = format(budget1M, 1_000_000);

    assert.ok(constraints128K.includes("128K token"), "128K constraints should reference 128K");
    assert.ok(constraints1M.includes("1000K token"), "1M constraints should reference 1000K");
    assert.ok(constraints128K.includes("2–5 tasks"), "128K should recommend 2–5 tasks");
    assert.ok(constraints1M.includes("2–8 tasks"), "1M should recommend 2–8 tasks");
    assert.notEqual(constraints128K, constraints1M, "constraint blocks should differ");
  });

  it("undefined context window falls back to 200K defaults", () => {
    // computeBudgets(0) defaults to 200K (D002)
    const budgetDefault = computeBudgets(0);
    const budget200K = computeBudgets(200_000);

    assert.equal(budgetDefault.summaryBudgetChars, budget200K.summaryBudgetChars);
    assert.equal(budgetDefault.inlineContextBudgetChars, budget200K.inlineContextBudgetChars);
    assert.equal(budgetDefault.taskCountRange.max, budget200K.taskCountRange.max);
  });
});

// ─── Budget-constrained output varies with context window ─────────────────────

describe("prompt-budget: different context windows produce different outputs", () => {
  it("small window truncates content that large window preserves", () => {
    // Simulate assembled inlinedContext with multiple sections
    const sections = [];
    for (let i = 0; i < 20; i++) {
      sections.push(`### Section ${i}: Important Context\n\n${"Detailed content for this section. ".repeat(100)}`);
    }
    const largeContent = `## Inlined Context\n\n${sections.join("\n\n---\n\n")}`;

    // 128K context window budget
    const budget128K = computeBudgets(128_000);
    const r128K = truncateAtSectionBoundary(largeContent, budget128K.inlineContextBudgetChars);

    // 1M context window budget
    const budget1M = computeBudgets(1_000_000);
    const r1M = truncateAtSectionBoundary(largeContent, budget1M.inlineContextBudgetChars);

    // The large content (~70K chars) should fit in 1M budget (~1.6M chars) but
    // if we make content bigger, the 128K budget (~204K chars) would truncate
    assert.ok(
      r128K.content.length <= budget128K.inlineContextBudgetChars + 100, // +100 for truncation marker
      "128K result should respect budget",
    );
    assert.ok(
      r1M.content.length <= budget1M.inlineContextBudgetChars + 100,
      "1M result should respect budget",
    );

    // With content smaller than both budgets, both should pass through unchanged
    const smallContent = "### One Section\n\nSmall content.";
    const small128K = truncateAtSectionBoundary(smallContent, budget128K.inlineContextBudgetChars);
    const small1M = truncateAtSectionBoundary(smallContent, budget1M.inlineContextBudgetChars);
    assert.equal(small128K.content, smallContent, "small content unchanged for 128K");
    assert.equal(small128K.droppedSections, 0);
    assert.equal(small1M.content, smallContent, "small content unchanged for 1M");
    assert.equal(small1M.droppedSections, 0);
  });

  it("128K budget truncates very large content while 1M preserves it", () => {
    // Create content that exceeds 128K budget (~204K chars) but fits in 1M (~1.6M chars)
    const sections = [];
    for (let i = 0; i < 100; i++) {
      sections.push(`### Section ${i}\n\n${"X".repeat(3000)}`);
    }
    const content = sections.join("\n\n");
    // ~310K chars total

    const budget128K = computeBudgets(128_000);
    const result128K = truncateAtSectionBoundary(content, budget128K.inlineContextBudgetChars);

    const budget1M = computeBudgets(1_000_000);
    const result1M = truncateAtSectionBoundary(content, budget1M.inlineContextBudgetChars);

    assert.ok(result128K.content.includes("[...truncated"), "128K should truncate ~310K content");
    assert.ok(result128K.droppedSections > 0, "128K should report dropped sections");
    assert.ok(!result1M.content.includes("[...truncated"), "1M should preserve ~310K content");
    assert.equal(result1M.droppedSections, 0);
    assert.ok(result128K.content.length < result1M.content.length, "128K result should be shorter than 1M result");
  });
});

// ─── execute-task template includes verificationBudget placeholder ─────────

describe("prompt-budget: execute-task template", () => {
  it("rendered execute-task prompt includes verification budget", async () => {
    const base = createFixtureBase();
    try {
      const sliceDir = join(base, ".gsd", "milestones", "M001", "slices", "S01");
      const taskDir = join(sliceDir, "tasks");
      mkdirSync(taskDir, { recursive: true });
      writeFileSync(join(base, ".gsd", "milestones", "M001", "M001-ROADMAP.md"), "# Roadmap\n");
      writeFileSync(join(sliceDir, "S01-PLAN.md"), "# Slice Plan\n");
      writeFileSync(join(taskDir, "T01-PLAN.md"), "# Task Plan\n");

      const prompt = await buildExecuteTaskPrompt("M001", "S01", "Slice", "T01", "Task", base, {
        level: "minimal",
        sessionContextWindow: 128_000,
      });
      assert.match(prompt, /verification/i);
      assert.match(prompt, /~51K chars/);
    } finally {
      cleanup(base);
    }
  });

  it("standard execute-task prompt keeps decisions template on demand", async () => {
    const base = createFixtureBase();
    try {
      const sliceDir = join(base, ".gsd", "milestones", "M001", "slices", "S01");
      const taskDir = join(sliceDir, "tasks");
      mkdirSync(taskDir, { recursive: true });
      writeFileSync(join(base, ".gsd", "milestones", "M001", "M001-ROADMAP.md"), "# Roadmap\n");
      writeFileSync(join(sliceDir, "S01-PLAN.md"), "# Slice Plan\n");
      writeFileSync(join(taskDir, "T01-PLAN.md"), "# Task Plan\n");

      const prompt = await buildExecuteTaskPrompt("M001", "S01", "Slice", "T01", "Task", base, {
        level: "standard",
        sessionContextWindow: 128_000,
      });

      assert.match(prompt, /### On-demand Decisions Template/);
      assert.match(prompt, /templates\/decisions\.md/);
      assert.doesNotMatch(prompt, /### Output Template: Decisions/);
    } finally {
      cleanup(base);
    }
  });

  it("flat-phase execute-task fallback points at the slice plan", async () => {
    const base = createFixtureBase();
    try {
      setupFlatPhaseSlicePlan(base);

      const prompt = await buildExecuteTaskPrompt("M001", "S01", "Slice", "T01", "Task", base, {
        level: "minimal",
        sessionContextWindow: 128_000,
      });

      assert.match(
        prompt,
        /Source: `\.gsd\/phases\/01-flat-phase\/01-01-PLAN\.md`/,
      );
      assert.match(prompt, /\*\*T01: Flat task\*\*/);
      assert.doesNotMatch(prompt, /Task plan not found at dispatch time/);
      assert.doesNotMatch(prompt, /\.gsd\/phases\/01-flat-phase\/tasks\/T01-PLAN\.md/);
    } finally {
      cleanup(base);
    }
  });

  it("verificationBudget format varies with context window size", () => {
    const budget128K = computeBudgets(128_000);
    const budget1M = computeBudgets(1_000_000);

    const format128K = `~${Math.round(budget128K.verificationBudgetChars / 1000)}K chars`;
    const format1M = `~${Math.round(budget1M.verificationBudgetChars / 1000)}K chars`;

    assert.notEqual(format128K, format1M, "128K and 1M should produce different verification budget strings");
    assert.ok(format128K.includes("~51K"), `128K should produce ~51K, got ${format128K}`);
    assert.ok(format1M.includes("~400K"), `1M should produce ~400K, got ${format1M}`);
  });
});

// ─── buildCompleteSlicePrompt budget enforcement (simulated) ─────────────────

describe("prompt-budget: complete-slice builder truncation pattern", () => {
  it("truncateAtSectionBoundary truncates assembled inlinedContext for complete-slice pattern", () => {
    // Simulate buildCompleteSlicePrompt: roadmap + slice plan + task summaries
    const inlined: string[] = [];
    inlined.push("### Milestone Roadmap\n\nRoadmap content here.");
    inlined.push("### Slice Plan\n\nSlice plan content here.");
    // Add many task summaries that push past budget
    for (let i = 0; i < 50; i++) {
      inlined.push(`### Task Summary: T${String(i).padStart(2, "0")}\nSource: \`tasks/T${String(i).padStart(2, "0")}-SUMMARY.md\`\n\n${"Task result details. ".repeat(200)}`);
    }

    const assembledContent = `## Inlined Context (preloaded — do not re-read these files)\n\n${inlined.join("\n\n---\n\n")}`;

    // Small context window (128K) should truncate
    const budget128K = computeBudgets(128_000);
    const result128K = truncateAtSectionBoundary(assembledContent, budget128K.inlineContextBudgetChars);
    assert.ok(result128K.content.includes("[...truncated"), "128K should truncate many task summaries");
    assert.ok(result128K.content.includes("### Milestone Roadmap"), "should preserve early sections");
    assert.ok(result128K.droppedSections > 0, "128K should report dropped sections");

    // Large context window (1M) should preserve all
    const budget1M = computeBudgets(1_000_000);
    const result1M = truncateAtSectionBoundary(assembledContent, budget1M.inlineContextBudgetChars);
    assert.ok(!result1M.content.includes("[...truncated"), "1M should preserve all task summaries");
    assert.equal(result1M.droppedSections, 0);
  });

  it("small content passes through unchanged at any context window size", () => {
    const smallContent = "## Inlined Context\n\n### Roadmap\n\nSmall roadmap.\n\n---\n\n### Plan\n\nSmall plan.";

    const budget128K = computeBudgets(128_000);
    const result128K = truncateAtSectionBoundary(smallContent, budget128K.inlineContextBudgetChars);
    assert.equal(result128K.content, smallContent, "small content unchanged for 128K");
    assert.equal(result128K.droppedSections, 0);

    const budget1M = computeBudgets(1_000_000);
    const result1M = truncateAtSectionBoundary(smallContent, budget1M.inlineContextBudgetChars);
    assert.equal(result1M.content, smallContent, "small content unchanged for 1M");
    assert.equal(result1M.droppedSections, 0);
  });
});

// ─── buildCompleteMilestonePrompt budget enforcement (simulated) ─────────────

describe("prompt-budget: complete-milestone builder truncation pattern", () => {
  it("truncateAtSectionBoundary truncates assembled inlinedContext for complete-milestone pattern", () => {
    // Simulate buildCompleteMilestonePrompt: roadmap + slice summaries + root files
    const inlined: string[] = [];
    inlined.push("### Milestone Roadmap\n\nRoadmap content here.");
    // Add many slice summaries that push past budget
    for (let i = 0; i < 30; i++) {
      inlined.push(`### S${String(i).padStart(2, "0")} Summary\n\n${"Slice summary with detailed results and forward intelligence. ".repeat(200)}`);
    }
    inlined.push("### Requirements\n\nProject requirements.");
    inlined.push("### Decisions\n\nProject decisions.");

    const assembledContent = `## Inlined Context (preloaded — do not re-read these files)\n\n${inlined.join("\n\n---\n\n")}`;

    // Small context window (128K) should truncate
    const budget128K = computeBudgets(128_000);
    const result128K = truncateAtSectionBoundary(assembledContent, budget128K.inlineContextBudgetChars);
    assert.ok(result128K.content.includes("[...truncated"), "128K should truncate many slice summaries");
    assert.ok(result128K.droppedSections > 0);

    // Large context window (1M) should preserve all
    const budget1M = computeBudgets(1_000_000);
    const result1M = truncateAtSectionBoundary(assembledContent, budget1M.inlineContextBudgetChars);
    assert.ok(!result1M.content.includes("[...truncated"), "1M should preserve all slice summaries");
    assert.equal(result1M.droppedSections, 0);
  });

  it("different context windows produce different truncation for milestone completion", () => {
    // Create content that exceeds 128K budget but not 200K budget
    const inlined: string[] = [];
    inlined.push("### Roadmap\n\nRoadmap.");
    for (let i = 0; i < 15; i++) {
      inlined.push(`### S${i} Summary\n\n${"X".repeat(15000)}`);
    }
    const content = `## Inlined Context\n\n${inlined.join("\n\n---\n\n")}`;
    // ~225K chars total

    const budget128K = computeBudgets(128_000);
    const budget200K = computeBudgets(200_000);
    const budget1M = computeBudgets(1_000_000);

    const result128K = truncateAtSectionBoundary(content, budget128K.inlineContextBudgetChars);
    const result200K = truncateAtSectionBoundary(content, budget200K.inlineContextBudgetChars);
    const result1M = truncateAtSectionBoundary(content, budget1M.inlineContextBudgetChars);

    // 128K (budget ~204K) should truncate ~225K content
    assert.ok(result128K.content.includes("[...truncated"), "128K should truncate ~225K content");
    assert.ok(result128K.droppedSections > 0);
    // 200K (budget ~320K) should not truncate ~225K content
    assert.ok(!result200K.content.includes("[...truncated"), "200K should preserve ~225K content");
    assert.equal(result200K.droppedSections, 0);
    // 1M should not truncate
    assert.ok(!result1M.content.includes("[...truncated"), "1M should preserve ~225K content");
    assert.equal(result1M.droppedSections, 0);
    // 128K result should be shorter
    assert.ok(result128K.content.length < result200K.content.length, "128K result should be shorter than 200K");
  });
});

// ─── buildExecuteTaskPrompt budget enforcement (simulated) ───────────────────

describe("prompt-budget: execute-task builder truncation pattern", () => {
  it("truncateAtSectionBoundary truncates assembled carry-forward + task plan + slice excerpt", () => {
    // Simulate the assembled content from buildExecuteTaskPrompt
    const carryForward = "## Carry-Forward Context\n" + Array.from({ length: 20 }, (_, i) =>
      `- \`tasks/T${String(i).padStart(2, "0")}-SUMMARY.md\` — ${"Summary details. ".repeat(100)}`
    ).join("\n");

    const taskPlan = "## Inlined Task Plan\n\n" + Array.from({ length: 10 }, (_, i) =>
      `### Step ${i}\n\n${"Implementation step details. ".repeat(200)}`
    ).join("\n\n");

    const sliceExcerpt = "## Slice Plan Excerpt\n\n" + "Slice goal and verification details. ".repeat(100);

    const assembled = [carryForward, taskPlan, sliceExcerpt].join("\n\n---\n\n");

    // Small context window should truncate
    const budget128K = computeBudgets(128_000);
    const result = truncateAtSectionBoundary(assembled, budget128K.inlineContextBudgetChars);

    // Content should respect budget
    assert.ok(
      result.content.length <= budget128K.inlineContextBudgetChars + 100,
      `result should respect 128K budget, got ${result.content.length} chars vs budget ${budget128K.inlineContextBudgetChars}`,
    );

    // Large content should be truncated
    if (assembled.length > budget128K.inlineContextBudgetChars) {
      assert.ok(result.content.includes("[...truncated"), "should truncate when content exceeds 128K budget");
      assert.ok(result.droppedSections > 0, "should report dropped sections");
    }
  });
});

describe("prompt-budget: reactive-execute builder", () => {
  it("flat-phase subagent fallback points at the slice plan", async () => {
    const base = createFixtureBase();
    try {
      setupFlatPhaseSlicePlan(base);

      const prompt = await buildReactiveExecutePrompt("M001", "Milestone", "S01", "Slice", ["T01"], base, undefined, {
        sessionContextWindow: 128_000,
      });

      assert.match(
        prompt,
        /Source: `\.gsd\/phases\/01-flat-phase\/01-01-PLAN\.md`/,
      );
      assert.match(prompt, /\*\*T01: Flat task\*\*/);
      assert.doesNotMatch(prompt, /Task plan not found at dispatch time/);
      assert.doesNotMatch(prompt, /\.gsd\/phases\/01-flat-phase\/tasks\/T01-PLAN\.md/);
    } finally {
      cleanup(base);
    }
  });

  it("caps dependency carry-forward per ready subagent", async () => {
    const base = createFixtureBase();
    try {
      const sliceDir = join(base, ".gsd", "milestones", "M001", "slices", "S01");
      const taskDir = join(sliceDir, "tasks");
      mkdirSync(taskDir, { recursive: true });
      writeFileSync(
        join(sliceDir, "S01-PLAN.md"),
        [
          "# S01: Slice",
          "",
          "## Tasks",
          "",
          "- [x] **T01: First dep** `est:15m`",
          "- [x] **T02: Second dep** `est:15m`",
          "- [ ] **T03: Ready task** `est:15m`",
        ].join("\n"),
      );
      writeFileSync(join(taskDir, "T01-PLAN.md"), "## Expected Output\n\n- `src/a.ts` - A\n");
      writeFileSync(join(taskDir, "T02-PLAN.md"), "## Expected Output\n\n- `src/b.ts` - B\n");
      writeFileSync(
        join(taskDir, "T03-PLAN.md"),
        [
          "## Inputs",
          "",
          "- `src/a.ts`",
          "- `src/b.ts`",
          "",
          "## Expected Output",
          "",
          "- `src/c.ts`",
        ].join("\n"),
      );
      const hugeSummary = [
        "---",
        "provides: []",
        "key_decisions: []",
        "patterns_established: []",
        "key_files: []",
        "---",
        "# Summary",
        "",
        "## Diagnostics",
        "Large diagnostic ".repeat(3000),
      ].join("\n");
      writeFileSync(join(taskDir, "T01-SUMMARY.md"), hugeSummary);
      writeFileSync(join(taskDir, "T02-SUMMARY.md"), hugeSummary);
      openDatabase(":memory:");
      saveMilestoneFilesAsArtifacts(base);
      // Only a done Task has SUMMARY narrative.
      insertMilestone({ id: "M001", title: "Milestone", status: "active" });
      insertSlice({ milestoneId: "M001", id: "S01", title: "Slice", status: "in_progress", risk: "low", depends: [] });
      for (const id of ["T01", "T02"]) insertTask({ milestoneId: "M001", sliceId: "S01", id, title: id, status: "complete" });

      const prompt = await buildReactiveExecutePrompt("M001", "Milestone", "S01", "Slice", ["T03"], base, undefined, {
        sessionContextWindow: 32_000,
      });

      assert.match(prompt, /\[\.\.\.truncated/);
      assert.ok(prompt.length < hugeSummary.length * 2, "reactive prompt should not include full dependency summaries");
      assert.match(prompt, /Your working directory is/);
      assert.doesNotMatch(prompt, /Work only in the repository root/i);
    } finally {
      cleanup(base);
    }
  });
});

// ─── Regression: prompt builders must thread modelRegistry + sessionContextWindow (issue #4142) ───

describe("prompt-budget: modelRegistry + sessionContextWindow behavior", () => {
  it("buildPlanSlicePrompt output changes when sessionContextWindow changes", async () => {
    const base = createFixtureBase();
    try {
      setupDependencyFixture(base, "M001", "S01", ["S00"], { S00: "### Results\n\nDone." });
      const small = await buildPlanSlicePrompt("M001", "Milestone", "S01", "Current slice", base, "minimal", {
        sessionContextWindow: 128_000,
      });
      const large = await buildPlanSlicePrompt("M001", "Milestone", "S01", "Current slice", base, "minimal", {
        sessionContextWindow: 1_000_000,
      });

      assert.match(small, /128K token/);
      assert.match(large, /1000K token/);
      assert.notEqual(small, large);
    } finally {
      cleanup(base);
    }
  });

  it("buildExecuteTaskPrompt output changes when sessionContextWindow changes", async () => {
    const base = createFixtureBase();
    try {
      const sliceDir = join(base, ".gsd", "milestones", "M001", "slices", "S01");
      const taskDir = join(sliceDir, "tasks");
      mkdirSync(taskDir, { recursive: true });
      writeFileSync(join(base, ".gsd", "milestones", "M001", "M001-ROADMAP.md"), "# Roadmap\n");
      writeFileSync(join(sliceDir, "S01-PLAN.md"), "# Slice Plan\n");
      writeFileSync(join(taskDir, "T01-PLAN.md"), "# Task Plan\n");

      const small = await buildExecuteTaskPrompt("M001", "S01", "Slice", "T01", "Task", base, {
        level: "minimal",
        sessionContextWindow: 128_000,
      });
      const large = await buildExecuteTaskPrompt("M001", "S01", "Slice", "T01", "Task", base, {
        level: "minimal",
        sessionContextWindow: 1_000_000,
      });

      assert.match(small, /~51K chars/);
      assert.match(large, /~400K chars/);
      assert.notEqual(small, large);
    } finally {
      cleanup(base);
    }
  });
});

// ─── execute-task + discuss-slice inline caps (plan 039) ──────────────────────

describe("prompt-budget: execute-task inline cap (039)", () => {
  it("keeps the authoritative task plan whole but drops trailing templates when the plan alone exceeds the inline budget", async () => {
    const base = createFixtureBase();
    try {
      const sliceDir = join(base, ".gsd", "milestones", "M001", "slices", "S01");
      const taskDir = join(sliceDir, "tasks");
      mkdirSync(taskDir, { recursive: true });
      writeFileSync(join(base, ".gsd", "milestones", "M001", "M001-ROADMAP.md"), "# Roadmap\n");
      writeFileSync(join(sliceDir, "S01-PLAN.md"), "# Slice Plan\n");
      // Oversized task plan (~60K) — well past the 20K inline ceiling.
      const bigPlan = "# Task Plan\n\nMARKER_TASKPLAN_HEAD\n\n" + Array.from({ length: 30 }, (_, i) =>
        `### Step ${i}\n\n${"Implementation detail. ".repeat(90)}`
      ).join("\n\n");
      writeFileSync(join(taskDir, "T01-PLAN.md"), bigPlan);
      openDatabase(":memory:");
      saveMilestoneFilesAsArtifacts(base);

      const prompt = await buildExecuteTaskPrompt("M001", "S01", "Slice", "T01", "Task", base, {
        level: "standard",
        sessionContextWindow: 32_000,
      });

      // The task plan is the authoritative execution contract — never truncated;
      // its content survives whole even when it alone exceeds the inline budget.
      assert.match(prompt, /MARKER_TASKPLAN_HEAD/);
      assert.match(prompt, /### Step 29/);
      // Trailing lower-priority templates are dropped — the on-demand decisions
      // template that "standard" normally inlines is gone because the task plan
      // consumed the entire inline budget. (Baseline: the tiny-plan test above
      // asserts this block IS present.)
      assert.doesNotMatch(prompt, /### On-demand Decisions Template/);
    } finally {
      cleanup(base);
    }
  });
});

describe("prompt-budget: discuss-slice inline cap (039)", () => {
  it("uses the flat-phase context target in its write contract", async (t) => {
    const base = createFixtureBase();
    t.after(() => cleanup(base));
    mkdirSync(join(base, ".gsd", "phases", "01-foundation"), { recursive: true });

    const prompt = await buildDiscussSlicePrompt("M001", "S01", "Current", base);
    const expectedPath = relSlicePath(base, "M001", "S01");

    assert.ok(prompt.includes(expectedPath), `prompt must write ${expectedPath}`);
    assert.doesNotMatch(prompt, /\.gsd\/milestones\/M001/);
  });

  it("prepends the configured response language", async () => {
    const base = createFixtureBase();
    const gsdHome = mkdtempSync(join(tmpdir(), "gsd-discuss-slice-language-home-"));
    const previousGsdHome = process.env.GSD_HOME;
    process.env.GSD_HOME = gsdHome;

    try {
      writeFileSync(join(gsdHome, "PREFERENCES.md"), "---\nversion: 1\nlanguage: 中文\n---\n", "utf-8");
      mkdirSync(join(base, ".gsd", "milestones", "M001", "slices", "S01"), { recursive: true });

      const prompt = await buildDiscussSlicePrompt("M001", "S01", "Current", base);

      assert.match(prompt, /^## Response Language\n\nAlways respond in 中文/);
    } finally {
      if (previousGsdHome === undefined) delete process.env.GSD_HOME;
      else process.env.GSD_HOME = previousGsdHome;
      cleanup(base);
      cleanup(gsdHome);
    }
  });

  it("caps the inlined block — roadmap survives first, the trailing decisions register truncates", async () => {
    const base = createFixtureBase();
    try {
      const msDir = join(base, ".gsd", "milestones", "M001");
      mkdirSync(join(msDir, "slices", "S01"), { recursive: true });
      writeFileSync(join(msDir, "M001-ROADMAP.md"), "# Roadmap\n\nMARKER_ROADMAP\n\n- [ ] **S01: Current** `risk:low`\n");
      writeFileSync(join(msDir, "M001-CONTEXT.md"), "# Context\n\nMARKER_CONTEXT\n");
      // Huge decisions register (~60K) — the unbounded-growth surface the cap bounds.
      const bigDecisions = "# Decisions\n\n" + Array.from({ length: 40 }, (_, i) =>
        `### D${String(i).padStart(3, "0")}\n\n${"Decision rationale detail. ".repeat(60)}`
      ).join("\n\n");
      writeFileSync(join(base, ".gsd", "DECISIONS.md"), bigDecisions);
      openDatabase(":memory:");
      saveMilestoneFilesAsArtifacts(base);

      const prompt = await buildDiscussSlicePrompt("M001", "S01", "Current", base);

      // Roadmap is first in the inlined block → survives the cap.
      assert.match(prompt, /MARKER_ROADMAP/);
      // The cap fired (capPreamble ceiling is 20K; the block is ~60K).
      assert.match(prompt, /\[\.\.\.truncated/);
      // The last decision (trailing content) is dropped.
      assert.doesNotMatch(prompt, /### D039/);
    } finally {
      cleanup(base);
    }
  });
});

// ─── project rules in unit prompts (#3300) ────────────────────────────────────

/** The KNOWLEDGE.md row of rule `n`. Every rule holds the word "billing", which a unit title can hold too. */
function ruleRow(n: number): string {
  const id = `K${String(n).padStart(3, "0")}`;
  return `| ${id} | project | Rule ${id}: billing code must keep the total of every invoice in cents and must never round before the last step of the sum | Rounding early changed totals in release ${n} and a customer saw it | 2026-01-01 |`;
}

function ruleRows(count: number): string[] {
  return Array.from({ length: count }, (_, i) => ruleRow(i + 1));
}

function saveRules(count: number): void {
  for (let n = 1; n <= count; n++) {
    const [id, scopeText, rule, why, added] = ruleRow(n).slice(2, -2).split(" | ");
    createMemory({
      category: "rule",
      content: rule!,
      scope: "project",
      structuredFields: { sourceKnowledgeId: id, scopeText, rule, why, added },
    });
  }
}

/** Every line of the prompt that starts like a rule row. Prompt files can have CRLF line ends. */
function shownRuleRows(prompt: string): string[] {
  return prompt.split(/\r?\n/).filter((line) => /^\|\s*K\d+/.test(line));
}

function setupRulesFixture(ruleCount: number): string {
  const base = createFixtureBase();
  const sliceDir = join(base, ".gsd", "milestones", "M001", "slices", "S01");
  mkdirSync(join(sliceDir, "tasks"), { recursive: true });
  writeFileSync(join(base, ".gsd", "milestones", "M001", "M001-ROADMAP.md"), "# Roadmap\n\n- [ ] **S01: Billing totals** `risk:low`\n");
  writeFileSync(join(sliceDir, "S01-PLAN.md"), "# Slice Plan\n\n## Tasks\n\n- [ ] **T01: Billing sum** `est:15m`\n");
  writeFileSync(join(sliceDir, "S01-UAT.md"), "# UAT\n");
  writeFileSync(join(sliceDir, "tasks", "T01-PLAN.md"), "# Task Plan\n");
  openDatabase(join(base, ".gsd", "gsd.db"));
  saveMilestoneFilesAsArtifacts(base);
  insertMilestone({ id: "M001", title: "Billing export", status: "active" });
  insertSlice({ milestoneId: "M001", id: "S01", title: "Billing totals", status: "in_progress", risk: "low", depends: [] });
  insertTask({ milestoneId: "M001", sliceId: "S01", id: "T01", title: "Billing sum", status: "pending" });
  saveRules(ruleCount);
  return base;
}

/** Leave task T01 with a failed Attempt whose recovery asks for a new plan. */
function seedPendingReplan(): void {
  const db = _getAdapter()!;
  db.exec(`
    INSERT INTO workers (worker_id, host, pid, started_at, version, last_heartbeat_at, status, project_root_realpath)
    VALUES ('worker-1', 'test-host', 1, '2026-01-01T00:00:00.000Z', 'test', '2026-01-01T00:00:00.000Z', 'active', '/tmp/project');
    INSERT INTO milestone_leases (milestone_id, worker_id, fencing_token, acquired_at, expires_at, status)
    VALUES ('M001', 'worker-1', 7, '2026-01-01T00:00:00.000Z', '2099-01-01T00:00:00.000Z', 'held');
    INSERT INTO unit_dispatches (trace_id, turn_id, worker_id, milestone_lease_token, milestone_id, slice_id, task_id, unit_type, unit_id, status, attempt_n, started_at)
    VALUES ('trace', 'turn', 'worker-1', 7, 'M001', 'S01', 'T01', 'execute-task', 'M001/S01/T01', 'claimed', 1, '2026-01-01T00:00:00.000Z');
  `);
  const invocation = (key: string) => ({
    idempotencyKey: key, sourceTransport: "internal" as const, actorType: "agent", actorId: "agent", traceId: key, turnId: key,
  });
  const fence = readDomainOperationFence();
  executeDomainOperation({
    operationType: "test.task.ready",
    idempotencyKey: "ready",
    expectedRevision: fence.revision,
    expectedAuthorityEpoch: fence.authorityEpoch,
    actorType: "test",
    sourceTransport: "test",
    payload: {},
  }, (context) => {
    adoptOrTransitionLifecycle(context, { itemKind: "task", milestoneId: "M001", sliceId: "S01", taskId: "T01", lifecycleStatus: "ready" });
    return {
      events: [{ eventType: "test.task.ready", entityType: "task", entityId: "M001/S01/T01", payload: {}, destinations: ["test"] }],
      projections: [{ projectionKey: "test/task/ready", projectionKind: "test", rendererVersion: "1" }],
    };
  });
  const claim = claimTaskAttempt({
    invocation: invocation("claim"),
    task: { milestoneId: "M001", sliceId: "S01", taskId: "T01" },
    workerId: "worker-1",
    milestoneLeaseToken: 7,
    coordinationDispatchId: Number(db.prepare("SELECT id FROM unit_dispatches").get()!["id"]),
  });
  const settled = settleTaskAttempt({
    invocation: invocation("settle"), attemptId: claim.attemptId, outcome: "failed", failureClass: "tool-unavailable", summary: "failed", output: {},
  });
  const recovery = recordFailureAndSelectRecovery({
    invocation: invocation("recover"),
    attemptId: claim.attemptId,
    resultId: settled.resultId,
    owner: "agent",
    classification: { failureKind: "plan-invalid" },
    summary: "The plan is not valid",
    evidence: {},
    rationale: "Write a new plan",
  });
  assert.equal(recovery.action, "replan");
}

/** The prompt that auto mode queues after a step when a capture waits for triage. */
async function queuedTriagePrompt(base: string): Promise<string> {
  appendCapture(base, "Check the billing totals");
  const s = new AutoSession();
  s.basePath = base;
  s.active = true;
  s.currentMilestoneId = "M001";
  s.currentUnit = { type: "execute-task", id: "M001/S01/T01", startedAt: Date.now() };
  await postUnitPostVerification({
    s,
    ctx: { ui: { notify: () => {}, setStatus: () => {}, setWidget: () => {}, setFooter: () => {} }, model: { id: "test-model" } },
    pi: { sendMessage: async () => {}, setModel: async () => true },
    buildSnapshotOpts: () => ({}),
    lockBase: () => base,
    stopAuto: async () => {},
    pauseAuto: async () => {},
    updateProgressWidget: () => {},
  } as unknown as PostUnitContext);
  const item = listQueuedSidecarItems().find((queued) => queued.unitType === "triage-captures");
  assert.ok(item, "no triage step is queued");
  return item.prompt;
}

const RULE_PROMPTS: Record<string, (base: string, title: string) => Promise<string>> = {
  "research-milestone": (base, title) => buildResearchMilestonePrompt("M001", title, base),
  "discuss-milestone": (base, title) => buildDiscussMilestonePrompt("M001", title, base),
  "discuss-milestone (headless)": (base, title) => buildDiscussMilestonePrompt("M001", title, base, "false", { headless: true }),
  "discuss-project": (base) => buildDiscussProjectPrompt(base),
  "discuss-requirements": (base) => buildDiscussRequirementsPrompt(base),
  "research-project": (base) => buildResearchProjectPrompt(base),
  "triage-captures": (base) => queuedTriagePrompt(base),
  "quick-task": async (base, title) =>
    buildQuickTaskPrompt({ id: "CAP-1", text: title, timestamp: "2026-01-01T00:00:00.000Z", status: "resolved", classification: "quick-task" }, base),
  "plan-milestone": (base, title) => buildPlanMilestonePrompt("M001", title, base, scopeMilestone(createWorkspace(base), "M001")),
  "research-slice": (base, title) => buildResearchSlicePrompt("M001", title, "S01", title, base),
  "plan-slice": (base, title) => buildPlanSlicePrompt("M001", title, "S01", title, base),
  "refine-slice": (base, title) => buildRefineSlicePrompt("M001", title, "S01", title, base),
  "replan-slice": (base, title) => buildReplanSlicePrompt("M001", title, "S01", title, base),
  "gate-evaluate": (base, title) => buildGateEvaluatePrompt("M001", title, "S01", title, base),
  "execute-task": (base, title) => buildExecuteTaskPrompt("M001", "S01", title, "T01", title, base),
  "execute-task (minimal)": (base, title) => buildExecuteTaskPrompt("M001", "S01", title, "T01", title, base, "minimal"),
  "reactive-execute": (base, title) => buildReactiveExecutePrompt("M001", title, "S01", title, ["T01"], base),
  "replan-task": (base, title) => {
    seedPendingReplan();
    return buildTaskRecoveryReplanPrompt("M001", "S01", title, "T01", title, base);
  },
  "complete-slice": (base, title) => buildCompleteSlicePrompt("M001", title, "S01", title, base),
  "run-uat": (base, title) => buildRunUatPrompt("M001", "S01", "S01-UAT.md", "# UAT\n", base),
  "reassess-roadmap": (base, title) => buildReassessRoadmapPrompt("M001", title, "S01", base),
  "validate-milestone": (base, title) => buildValidateMilestonePrompt("M001", title, base),
  "complete-milestone": (base, title) => buildCompleteMilestonePrompt("M001", title, base),
  "rewrite-docs": (base, title) => buildRewriteDocsPrompt("M001", title, { id: "S01", title }, base, []),
};

/** Unit types that auto mode does not start. */
const NOT_STARTED_BY_AUTO_MODE = new Set([
  "discuss-slice", // only the guided flow starts it
  "execute-task-simple", // a model tier of execute-task, nothing starts it
]);

describe("prompt-budget: project rules (#3300)", () => {
  const originalLimit = process.env.PI_GSD_KNOWLEDGE_MAX_CHARS;
  beforeEach(() => { delete process.env.PI_GSD_KNOWLEDGE_MAX_CHARS; });
  afterEach(() => {
    if (originalLimit === undefined) delete process.env.PI_GSD_KNOWLEDGE_MAX_CHARS;
    else process.env.PI_GSD_KNOWLEDGE_MAX_CHARS = originalLimit;
  });

  for (const [unit, build] of Object.entries(RULE_PROMPTS)) {
    it(`${unit}: 40 rules are all there, whole`, async (t) => {
      const base = setupRulesFixture(40);
      t.after(() => cleanup(base));
      assert.deepEqual(shownRuleRows(await build(base, "Login page")), ruleRows(40));
    });

    it(`${unit}: with 200 rules only whole rows, the newest ones, and the missing ids are named`, async (t) => {
      const base = setupRulesFixture(200);
      t.after(() => cleanup(base));
      // The title matches the rules, so a keyword lookup must not send them a second time.
      const prompt = await build(base, "Billing export");
      const shown = shownRuleRows(prompt);
      assert.ok(shown.length > 40, `only ${shown.length} rules fit`);
      assert.deepEqual(shown, ruleRows(200).slice(-shown.length));
      const missing = 200 - shown.length;
      assert.ok(prompt.includes(`${missing} of 200 rules are not shown: K${missing}, K${missing - 1}, `));
      const block = prompt.slice(prompt.indexOf("### Project Rules"), prompt.indexOf("Read the source path above"));
      assert.ok(block.length <= 12_000, `the rules block has ${block.length} characters`);
    });
  }

  for (const unitType of Object.keys(UNIT_REGISTRY).filter((type) => !NOT_STARTED_BY_AUTO_MODE.has(type))) {
    it(`${unitType}: a step gets the rules once, or its manifest says "none"`, async (t) => {
      if (resolveManifest(unitType)?.knowledge === "none") return;
      const builders = Object.entries(RULE_PROMPTS).filter(([name]) => name.split(" (")[0] === unitType);
      assert.ok(builders.length > 0, `add the prompt of the new step ${unitType} to RULE_PROMPTS`);
      for (const [name, build] of builders) {
        const base = setupRulesFixture(3);
        t.after(() => cleanup(base));
        const prompt = await build(base, "Billing export");
        assert.deepEqual(shownRuleRows(prompt), ruleRows(3), name);
        assert.equal(prompt.split("### Project Rules").length - 1, 1, name);
        cleanup(base);
      }
    });
  }

  it("rule rows are found in a prompt file with CRLF line ends", async (t) => {
    const base = setupRulesFixture(3);
    t.after(() => cleanup(base));
    const prompt = await RULE_PROMPTS["execute-task"]!(base, "Billing export");
    assert.deepEqual(shownRuleRows(prompt.replace(/\r?\n/g, "\r\n")), ruleRows(3));
  });

  it("an empty KNOWLEDGE.md with CRLF line ends gives no block", async (t) => {
    const base = setupRulesFixture(0);
    t.after(() => cleanup(base));
    const { content } = renderKnowledgeProjection(base);
    writeFileSync(join(base, ".gsd", "KNOWLEDGE.md"), content.replace(/\n/g, "\r\n"));
    for (const [name, build] of Object.entries(RULE_PROMPTS)) {
      if (name === "replan-task") continue;
      assert.doesNotMatch(await build(base, "Billing export"), /### Project (Rules|Knowledge)/, name);
    }
  });

  it("a KNOWLEDGE.md with CRLF line ends and an open code fence does not hide the rules or the rest", async (t) => {
    const base = setupRulesFixture(3);
    t.after(() => cleanup(base));
    writeFileSync(join(base, ".gsd", "KNOWLEDGE.md"), "Our notes\r\n\r\n```sh\r\nmake test\r\n\r\n## Rules\r\n\r\nA note with a list:\r\n\r\n~~~\r\nopen\r\n");
    for (const when of ["before a render", "after a render"]) {
      const prompt = await RULE_PROMPTS["replan-slice"]!(base, "Billing export");
      const block = prompt.slice(prompt.indexOf("### Project Rules"));
      assert.ok(block.includes(`\n\nOur notes\n\n\`\`\`sh\nmake test\n\`\`\`\n\n## Rules\n`), when);
      assert.ok(block.includes(`${ruleRow(3)}\n\nA note with a list:\n\n~~~\nopen\n~~~\n`), when);
      assert.deepEqual(shownRuleRows(prompt), ruleRows(3), when);
      renderKnowledgeProjection(base);
    }
  });

  for (const [name, file] of Object.entries({
    "an open fence in the intro and a bare fence line in a later section":
      `Our notes\n\n\`\`\`\nmake test\n\n## Rules\n\n${ruleRows(60).join("\n")}\n\n## Patterns\n\nSee:\n\n\`\`\`\ncode\n`,
    "an open fence above the rows of the Rules section":
      `Our notes\n\n## Rules\n\n\`\`\`\n${ruleRows(60).join("\n")}\n`,
  })) {
    it(`60 rules that are only in the file are shown or named: ${name}`, async (t) => {
      const base = setupRulesFixture(0);
      t.after(() => cleanup(base));
      writeFileSync(join(base, ".gsd", "KNOWLEDGE.md"), file);
      const prompt = await RULE_PROMPTS["replan-slice"]!(base, "Billing export");
      const shown = shownRuleRows(prompt);
      assert.ok(shown.length > 40 && shown.length < 60, `${shown.length} rules are shown`);
      assert.deepEqual(shown, ruleRows(60).slice(-shown.length));
      const missing = Array.from({ length: 60 - shown.length }, (_, i) => `K${String(60 - shown.length - i).padStart(3, "0")}`);
      assert.ok(prompt.includes(`${missing.length} of 60 rules are not shown: ${missing.join(", ")}.`));
      const block = prompt.slice(prompt.indexOf("### Project Rules"), prompt.indexOf("Read the source path above"));
      assert.equal((block.match(/^```/gm) ?? []).length % 2, 0, "a fence is open");
    });
  }

  it("the Patterns and Lessons of execute-task hold at most 3,000 characters with their header", async (t) => {
    const base = setupRulesFixture(0);
    t.after(() => cleanup(base));
    writeFileSync(join(base, ".gsd", "KNOWLEDGE.md"), `## Patterns\n\n${"A line of notes\n".repeat(400)}`);
    const prompt = await RULE_PROMPTS["execute-task"]!(base, "Billing export");
    const last = "Read the source path above if you need the rest.";
    const block = prompt.slice(prompt.indexOf("### Project Knowledge"), prompt.indexOf(last) + last.length);
    assert.ok(block.length > 2_900 && block.length <= 3_000, `the block has ${block.length} characters`);
  });

  it("the knowledge is read once per prompt", async (t) => {
    const base = setupRulesFixture(3);
    t.after(() => cleanup(base));
    _getAdapter()!.exec("ALTER TABLE memories RENAME TO memories_gone");
    for (const [name, build] of Object.entries(RULE_PROMPTS)) {
      if (name === "replan-task" || name === "triage-captures") continue;
      _resetLogs();
      const prompt = await build(base, "Billing export");
      assert.equal(peekLogs().filter((entry) => /project knowledge read failed/.test(entry.message)).length, 1, name);
      assert.equal(prompt.split("Project Knowledge unavailable").length - 1, 1, name);
    }
    _resetLogs();
  });

  it("a spec over the 20,000 character limit does not push out a rule", async (t) => {
    const base = setupRulesFixture(40);
    t.after(() => cleanup(base));
    const body = `# UAT\n\n${Array.from({ length: 60 }, (_, i) => `### Check ${i}\n\n${"detail ".repeat(140)}`).join("\n\n")}`;
    const prompt = await buildRunUatPrompt("M001", "S01", "S01-UAT.md", body, base);
    assert.match(prompt, /\[\.\.\.truncated/, "the spec must be over the limit");
    assert.deepEqual(shownRuleRows(prompt), ruleRows(40));
  });

  it("execute-task keeps Patterns and Lessons and does not repeat the rules with them", async (t) => {
    const base = setupRulesFixture(2);
    t.after(() => cleanup(base));
    createMemory({ category: "pattern", content: "Repository pattern", scope: "project", structuredFields: { sourceKnowledgeId: "P001", pattern: "Repository pattern" } });
    createMemory({ category: "gotcha", content: "Cache was stale", scope: "project", structuredFields: { sourceKnowledgeId: "L001", whatHappened: "Cache was stale" } });
    const prompt = await RULE_PROMPTS["execute-task"]!(base, "Billing export");
    assert.match(prompt, /^\| P001 \| Repository pattern \|/m);
    assert.match(prompt, /^\| L001 \| Cache was stale \|/m);
    assert.deepEqual(shownRuleRows(prompt), ruleRows(2));
  });

  it("a nested prompt has no rules, and the subagent gets all of them when it starts", async (t) => {
    const base = setupRulesFixture(40);
    const home = mkdtempSync(join(tmpdir(), "gsd-prompt-budget-home-"));
    const originalHome = process.env.GSD_HOME;
    process.env.GSD_HOME = home;
    t.after(async () => {
      await _flushDeferredContextMaintenanceForTest(base);
      if (originalHome === undefined) delete process.env.GSD_HOME;
      else process.env.GSD_HOME = originalHome;
      cleanup(base);
      cleanup(home);
    });
    const nested = await buildParallelResearchSlicesPrompt("M001", "Billing export", [{ id: "S01", title: "Billing totals" }], base);
    assert.match(nested, /Billing totals/);
    assert.deepEqual(shownRuleRows(nested), []);

    closeDatabase();
    const started = await buildBeforeAgentStartResult(
      { prompt: nested, systemPrompt: "base" },
      { projectRoot: base, ui: { notify: () => undefined } } as unknown as ExtensionContext,
    );
    assert.deepEqual(shownRuleRows(started?.systemPrompt ?? ""), ruleRows(40));
  });

  it("no rules: no block", async (t) => {
    const base = setupRulesFixture(0);
    t.after(() => cleanup(base));
    // A rendered file with empty tables is not a rule either.
    writeFileSync(join(base, ".gsd", "KNOWLEDGE.md"), "## Rules\n\n| # | Scope | Rule | Why | Added |\n|---|-------|------|-----|-------|\n");
    for (const build of [RULE_PROMPTS["plan-slice"]!, RULE_PROMPTS["execute-task"]!, RULE_PROMPTS["run-uat"]!]) {
      assert.doesNotMatch(await build(base, "Billing export"), /### Project (Rules|Knowledge)/);
    }
  });

  it("a unit whose manifest says no knowledge gets no block", async (t) => {
    const base = setupRulesFixture(2);
    t.after(() => cleanup(base));
    assert.deepEqual(shownRuleRows(await buildWorkflowPreferencesPrompt(base)), []);
  });

  it("database closed or not readable: the prompt says so and does not use the file", async (t) => {
    const base = setupRulesFixture(2);
    t.after(() => cleanup(base));
    writeFileSync(join(base, ".gsd", "KNOWLEDGE.md"), `# Project Knowledge\n\n## Rules\n\n${ruleRow(9)}\n`);

    _getAdapter()!.exec("ALTER TABLE memories RENAME TO memories_gone");
    const broken = await RULE_PROMPTS["replan-slice"]!(base, "Billing export");
    assert.match(broken, /Project Knowledge unavailable: DB read failed/);
    assert.deepEqual(shownRuleRows(broken), []);

    closeDatabase();
    const closed = await RULE_PROMPTS["run-uat"]!(base, "Billing export");
    assert.match(closed, /Project Knowledge unavailable: workflow DB is unavailable/);
    assert.deepEqual(shownRuleRows(closed), []);

    // This prompt also looks up patterns by title; the message is there once.
    const planSlice = await RULE_PROMPTS["plan-slice"]!(base, "Billing export");
    assert.equal(planSlice.split("Project Knowledge unavailable").length - 1, 1);
  });
});
