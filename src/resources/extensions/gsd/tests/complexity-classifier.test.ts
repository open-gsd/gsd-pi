import test, { afterEach, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";

import { classifyUnitComplexity, tierLabel, tierOrdinal, extractTaskMetadata } from "../complexity-classifier.js";
import type { ComplexityTier, TaskMetadata } from "../complexity-classifier.js";
import { closeDatabase, insertMilestone, insertSlice, insertTask, openDatabase } from "../gsd-db.js";
import { defaultRoutingConfig, resolveModelForComplexity } from "../model-router.js";

// ─── tierLabel ───────────────────────────────────────────────────────────────

test("tierLabel returns correct short labels", () => {
  assert.equal(tierLabel("light"), "L");
  assert.equal(tierLabel("standard"), "S");
  assert.equal(tierLabel("heavy"), "H");
});

// ─── tierOrdinal ─────────────────────────────────────────────────────────────

test("tierOrdinal returns correct ordering", () => {
  assert.ok(tierOrdinal("light") < tierOrdinal("standard"));
  assert.ok(tierOrdinal("standard") < tierOrdinal("heavy"));
});

// ─── Unit Type Classification ────────────────────────────────────────────────

test("complete-slice classifies as standard", () => {
  const result = classifyUnitComplexity("complete-slice", "M001/S01", "/tmp/fake");
  assert.equal(result.tier, "standard");
});

test("run-uat classifies as light", () => {
  const result = classifyUnitComplexity("run-uat", "M001/S01", "/tmp/fake");
  assert.equal(result.tier, "light");
});

test("research-milestone classifies as standard", () => {
  const result = classifyUnitComplexity("research-milestone", "M001", "/tmp/fake");
  assert.equal(result.tier, "standard");
});

test("research-slice classifies as standard", () => {
  const result = classifyUnitComplexity("research-slice", "M001/S01", "/tmp/fake");
  assert.equal(result.tier, "standard");
});

test("plan-milestone classifies as heavy", () => {
  const result = classifyUnitComplexity("plan-milestone", "M001", "/tmp/fake");
  assert.equal(result.tier, "heavy");
});

test("plan-slice classifies as heavy", () => {
  const result = classifyUnitComplexity("plan-slice", "M001/S01", "/tmp/fake");
  assert.equal(result.tier, "heavy");
});

test("replan-slice classifies as heavy", () => {
  const result = classifyUnitComplexity("replan-slice", "M001/S01", "/tmp/fake");
  assert.equal(result.tier, "heavy");
});

test("reassess-roadmap classifies as heavy", () => {
  const result = classifyUnitComplexity("reassess-roadmap", "M001", "/tmp/fake");
  assert.equal(result.tier, "heavy");
});

test("hook units classify as light", () => {
  const result = classifyUnitComplexity("hook/verify", "M001/S01/T01", "/tmp/fake");
  assert.equal(result.tier, "light");
  assert.match(result.reason, /hook/);
});

test("unknown unit types default to standard", () => {
  const result = classifyUnitComplexity("custom-thing", "M001", "/tmp/fake");
  assert.equal(result.tier, "standard");
});

// ─── Task Metadata Classification ────────────────────────────────────────────

test("execute-task with many dependencies classifies as heavy", () => {
  const metadata: TaskMetadata = { dependencyCount: 4 };
  const result = classifyUnitComplexity("execute-task", "M001/S01/T01", "/tmp/fake", undefined, metadata);
  assert.equal(result.tier, "heavy");
  assert.match(result.reason, /dependencies/);
});

test("execute-task with many files classifies as heavy", () => {
  const metadata: TaskMetadata = { fileCount: 8 };
  const result = classifyUnitComplexity("execute-task", "M001/S01/T01", "/tmp/fake", undefined, metadata);
  assert.equal(result.tier, "heavy");
  assert.match(result.reason, /files/);
});

test("execute-task with large estimated lines classifies as heavy", () => {
  const metadata: TaskMetadata = { estimatedLines: 600 };
  const result = classifyUnitComplexity("execute-task", "M001/S01/T01", "/tmp/fake", undefined, metadata);
  assert.equal(result.tier, "heavy");
  assert.match(result.reason, /lines/);
});

test("execute-task with docs tags and no listed file classifies as standard", () => {
  const metadata: TaskMetadata = { tags: ["docs"] };
  const result = classifyUnitComplexity("execute-task", "M001/S01/T01", "/tmp/fake", undefined, metadata);
  assert.equal(result.tier, "standard");
});

test("execute-task with single file modification classifies as light", () => {
  const metadata: TaskMetadata = { fileCount: 1, isNewFile: false };
  const result = classifyUnitComplexity("execute-task", "M001/S01/T01", "/tmp/fake", undefined, metadata);
  assert.equal(result.tier, "light");
});

test("execute-task with no metadata classifies as standard", () => {
  const result = classifyUnitComplexity("execute-task", "M001/S01/T01", "/tmp/fake");
  assert.equal(result.tier, "standard");
});

// ─── Budget Pressure ─────────────────────────────────────────────────────────

test("no budget pressure below 50%", () => {
  const result = classifyUnitComplexity("research-slice", "M001/S01", "/tmp/fake", 0.3);
  assert.equal(result.tier, "standard");
  assert.equal(result.downgraded, false);
});

test("budget pressure at 50% downgrades standard to light", () => {
  const result = classifyUnitComplexity("research-slice", "M001/S01", "/tmp/fake", 0.55);
  assert.equal(result.tier, "light");
  assert.equal(result.downgraded, true);
  assert.match(result.reason, /budget pressure/);
});

test("budget pressure at 75% keeps heavy as heavy", () => {
  const result = classifyUnitComplexity("replan-slice", "M001/S01", "/tmp/fake", 0.80);
  assert.equal(result.tier, "heavy");
  assert.equal(result.downgraded, false);
});

test("budget pressure at 90% downgrades heavy to standard", () => {
  const result = classifyUnitComplexity("replan-slice", "M001/S01", "/tmp/fake", 0.95);
  assert.equal(result.tier, "standard");
  assert.equal(result.downgraded, true);
});

test("budget pressure at 90% downgrades standard to light", () => {
  const result = classifyUnitComplexity("research-slice", "M001/S01", "/tmp/fake", 0.95);
  assert.equal(result.tier, "light");
  assert.equal(result.downgraded, true);
});

test("budget pressure at 90% downgrades complete-slice standard to light", () => {
  const result = classifyUnitComplexity("complete-slice", "M001/S01", "/tmp/fake", 0.95);
  assert.equal(result.tier, "light");
});

// ─── Phase 4: Task Plan Introspection ────────────────────────────────────────

test("execute-task with multiple complexity keywords classifies as heavy", () => {
  const metadata: TaskMetadata = { complexityKeywords: ["migration", "security"] };
  const result = classifyUnitComplexity("execute-task", "M001/S01/T01", "/tmp/fake", undefined, metadata);
  assert.equal(result.tier, "heavy");
  assert.match(result.reason, /migration/);
  assert.match(result.reason, /security/);
});

test("execute-task with single complexity keyword classifies as standard", () => {
  const metadata: TaskMetadata = { complexityKeywords: ["performance"] };
  const result = classifyUnitComplexity("execute-task", "M001/S01/T01", "/tmp/fake", undefined, metadata);
  assert.equal(result.tier, "standard");
  assert.match(result.reason, /performance/);
});

test("execute-task with many code blocks classifies as heavy", () => {
  const metadata: TaskMetadata = { codeBlockCount: 6 };
  const result = classifyUnitComplexity("execute-task", "M001/S01/T01", "/tmp/fake", undefined, metadata);
  assert.equal(result.tier, "heavy");
  assert.match(result.reason, /code blocks/);
});

test("execute-task with few code blocks stays standard", () => {
  const metadata: TaskMetadata = { codeBlockCount: 2 };
  const result = classifyUnitComplexity("execute-task", "M001/S01/T01", "/tmp/fake", undefined, metadata);
  assert.equal(result.tier, "standard");
});

// ─── ClassificationResult taskMetadata passthrough ───────────────────────────

describe("ClassificationResult taskMetadata", () => {
  test("classifyUnitComplexity for execute-task returns result with taskMetadata populated", () => {
    const metadata: TaskMetadata = { fileCount: 3, tags: ["docs"] };
    const result = classifyUnitComplexity("execute-task", "M001/S01/T01", "/tmp/fake", undefined, metadata);
    assert.ok(result.taskMetadata !== undefined, "taskMetadata should be populated for execute-task");
    assert.equal(result.taskMetadata!.tags?.[0], "docs");
  });

  test("classifyUnitComplexity for hook/xyz returns result with taskMetadata undefined", () => {
    const result = classifyUnitComplexity("hook/verify", "M001/S01/T01", "/tmp/fake");
    assert.equal(result.taskMetadata, undefined, "taskMetadata should be undefined for hook units");
  });

  test("classifyUnitComplexity for plan-slice returns result with taskMetadata undefined", () => {
    const result = classifyUnitComplexity("plan-slice", "M001/S01", "/tmp/fake");
    assert.equal(result.taskMetadata, undefined, "taskMetadata should be undefined for plan-slice");
  });

  test("extractTaskMetadata is importable as a named export and is a function", () => {
    assert.equal(typeof extractTaskMetadata, "function", "extractTaskMetadata should be a callable function");
  });
});

// --- subagent recon tier regression ---
// Before this fix, all subagent/* unit types fell through to the
// `UNIT_TYPE_TIERS[unitType] ?? "standard"` default, causing codebase-mapper and
// scout to dispatch to claude-sonnet instead of claude-haiku.

test("subagent/codebase-mapper classifies as light", () => {
  const result = classifyUnitComplexity("subagent/codebase-mapper", "M001", "/tmp/fake");
  assert.equal(result.tier, "light", "codebase-mapper is read-only FS scanning - should be light tier");
});

test("subagent/scout classifies as light", () => {
  const result = classifyUnitComplexity("subagent/scout", "M001", "/tmp/fake");
  assert.equal(result.tier, "light", "scout is read-only recon - should be light tier");
});

test("subagent/security-auditor is NOT light (stays at standard default)", () => {
  // Deliberate: analysis agents must not be silently downgraded to haiku.
  const result = classifyUnitComplexity("subagent/security-auditor", "M001", "/tmp/fake");
  assert.notEqual(result.tier, "light", "security-auditor requires reasoning - must not be light");
});

// ─── Saved task rows (#3310) ─────────────────────────────────────────────────

describe("execute-task classification from the task row", () => {
  const saveTask = (title: string, files: string[], expectedOutput: string[] = [], description = "Adjust it.", id = "T01") =>
    insertTask({ milestoneId: "M001", sliceId: "S01", id, title, status: "pending", planning: { description, files, expectedOutput } });

  beforeEach(() => {
    openDatabase(":memory:");
    insertMilestone({ id: "M001", title: "Milestone", status: "active" });
    insertSlice({ milestoneId: "M001", id: "S01", title: "Slice", status: "active" });
  });
  afterEach(() => closeDatabase());

  test("counts distinct entries of both lists", () => {
    const six = ["a", "b", "c", "d", "e", "f"];
    const cases: Array<[files: string[], expectedOutput: string[], count: number | undefined, tier: ComplexityTier]> = [
      [["src/a.ts"], ["./src/a.ts", "src\\a.ts", " `src/a.ts` "], 1, "light"],
      [["src/a.ts", "none", "N/A", "-", "TBD", "{{filePath}}", " "], [], 1, "light"],
      [["none"], ["`n/a`"], undefined, "standard"],
      [["src/a.ts"], ["src/b.ts"], 2, "standard"],
      [["src/a.ts"], ["src/*.ts"], undefined, "standard"],
      [["src/{a,b}.ts"], [], undefined, "standard"],
      [["src/file[0-9].ts"], [], undefined, "standard"],
      [[], ["app/[slug]/page.tsx"], undefined, "standard"],
      [["."], [], undefined, "standard"],
      [[...six, "src/lib/"], [], 7, "heavy"],
    ];
    for (const [index, [files, expectedOutput, count, tier]] of cases.entries()) {
      saveTask("Adjust handler", files, expectedOutput, undefined, `T0${index}`);
      const result = classifyUnitComplexity("execute-task", `M001/S01/T0${index}`, "/tmp/fake");
      assert.equal(result.taskMetadata?.fileCount, count, JSON.stringify(files));
      assert.equal(result.tier, tier, JSON.stringify(files));
    }
  });

  test("a config task with a heavier word is not scored as simple work", () => {
    saveTask("Adjust config", ["src/config.ts"], [], "Keep backward compat.");
    const result = classifyUnitComplexity("execute-task", "M001/S01/T01", "/tmp/fake");
    assert.equal(result.tier, "standard");
    const decision = resolveModelForComplexity(
      result,
      { primary: "claude-opus-4-6", fallbacks: [] },
      { ...defaultRoutingConfig(), enabled: true, capability_routing: true },
      ["claude-opus-4-6", "gpt-4o", "claude-sonnet-4-6"],
      "execute-task",
      result.taskMetadata,
    );
    assert.equal(decision.modelId, "claude-sonnet-4-6");
  });
});
