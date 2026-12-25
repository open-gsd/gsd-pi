import test, { afterEach, beforeEach, describe } from "node:test";
import assert from "node:assert/strict";

import { classifyUnitComplexity, tierLabel, tierOrdinal, extractTaskMetadata } from "../complexity-classifier.js";
import type { ComplexityTier, TaskMetadata } from "../complexity-classifier.js";
import {
  closeDatabase,
  insertArtifact,
  insertMilestone,
  insertSlice,
  insertTask,
  openDatabase,
  type TaskPlanningRecord,
} from "../gsd-db.js";
import { buildExecuteTaskPrompt } from "../auto-prompts.js";
import { computeTaskRequirements, defaultRoutingConfig, resolveModelForComplexity } from "../model-router.js";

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

test("execute-task with docs tags classifies as light", () => {
  const metadata: TaskMetadata = { tags: ["docs"], fileCount: 1 };
  const result = classifyUnitComplexity("execute-task", "M001/S01/T01", "/tmp/fake", undefined, metadata);
  assert.equal(result.tier, "light");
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

// ─── Task plans saved in the database (#3310) ────────────────────────────────

describe("execute-task classification from the saved task", () => {
  const UNIT = "M001/S01/T01";

  beforeEach(() => {
    openDatabase(":memory:");
    insertMilestone({ id: "M001", title: "Milestone", status: "active" });
    insertSlice({ milestoneId: "M001", id: "S01", title: "Slice", status: "active" });
  });

  afterEach(() => {
    closeDatabase();
  });

  function planTask(title: string, planning: Partial<TaskPlanningRecord>): void {
    insertTask({ milestoneId: "M001", sliceId: "S01", id: "T01", title, status: "pending", planning });
  }

  function classify() {
    return classifyUnitComplexity("execute-task", UNIT, "/tmp/fake");
  }

  test("a README typo fix is light", () => {
    planTask("Fix README typo", { description: "Fix typo in readme.", files: ["README.md"] });
    const result = classify();
    assert.equal(result.tier, "light");
    assert.match(result.reason, /docs, rename/);
    assert.equal(result.taskMetadata?.fileCount, 1);
  });

  test("a change to one existing file is light", () => {
    planTask("Trim trailing whitespace in names", { description: "Trim the value.", files: ["src/names.ts"] });
    assert.equal(classify().tier, "light");
  });

  test("a seven-file task is heavy", () => {
    planTask("Wire the reporting module", {
      description: "Connect the module.",
      files: ["a", "b", "c", "d", "e", "f", "g"].map((name) => `src/${name}.ts`),
    });
    const result = classify();
    assert.equal(result.tier, "heavy");
    assert.match(result.reason, /7 files/);
  });

  test("the same file in files and expected output counts once, whatever its separators", () => {
    planTask("Trim names", {
      description: "Trim the value.",
      files: ["src\\names.ts", "./src/names.ts"],
      expectedOutput: ["`src/names.ts` — trimmed value"],
    });
    assert.equal(extractTaskMetadata(UNIT).fileCount, 1);
  });

  test("expected output counts when no files are listed", () => {
    planTask("Wire the module", { description: "Connect it.", expectedOutput: ["src/a.ts", "src/b.ts"] });
    assert.equal(extractTaskMetadata(UNIT).fileCount, 2);
  });

  test("two complexity keywords in the description are heavy", () => {
    planTask("Move sessions to the new store", {
      description: "Run the migration of stored sessions and keep every credential encrypted.",
      files: ["src/sessions.ts", "src/store.ts"],
    });
    const result = classify();
    assert.equal(result.tier, "heavy");
    assert.match(result.reason, /migration, security/);
  });

  test("documented keyword forms are recognised", () => {
    planTask("Rework the scheduler", { description: "Settle the architecture and its concurrency." });
    assert.deepEqual(extractTaskMetadata(UNIT).complexityKeywords, ["architecture", "concurrency"]);
  });

  test("an incidental mention of config or docs does not make a feature light", () => {
    planTask("Implement the billing endpoint", {
      description: "Read the limit from config and add a doc comment.",
      files: ["src/billing.ts", "src/routes.ts", "src/server.ts"],
    });
    assert.equal(classify().tier, "standard");
  });

  test("refactoring config code is not a simple config task", () => {
    planTask("Refactor config loading", { description: "Split the loader.", files: ["src/config.ts"] });
    const result = classify();
    assert.equal(result.tier, "standard");
    assert.deepEqual(
      computeTaskRequirements("execute-task", result.taskMetadata),
      computeTaskRequirements("execute-task"),
    );
  });

  test("a docs task that spans many files is not light", () => {
    planTask("Update docs", { description: "Update them.", files: ["a.md", "b.md", "c.md", "d.md"] });
    assert.equal(classify().tier, "standard");
  });

  test("file names and code are not complexity keywords", () => {
    planTask("Export the helper", {
      description: "Export it from src/auth/index.ts and `cache.ts`.\n\n```ts\nimport { lock } from './lock';\n```",
      files: ["src/auth/index.ts", "src/helper.ts"],
    });
    const meta = extractTaskMetadata(UNIT);
    assert.deepEqual(meta.complexityKeywords, []);
    assert.equal(meta.codeBlockCount, 1);
  });

  test("code blocks are counted in the full plan", () => {
    planTask("Wire the module", {
      description: "Connect it.",
      files: ["src/a.ts", "src/b.ts"],
      fullPlanMd: "# T01\n" + "```ts\nx\n```\n".repeat(5),
    });
    const result = classify();
    assert.equal(result.tier, "heavy");
    assert.match(result.reason, /5 code blocks/);
  });

  test("code blocks that the saved plan repeats from the description count once", () => {
    const description = "Connect it.\n" + "```ts\nx\n```\n".repeat(3);
    planTask("Wire the module", {
      description,
      files: ["src/a.ts", "src/b.ts"],
      fullPlanMd: `# T01: Wire the module\n\n${description}`,
    });
    assert.equal(extractTaskMetadata(UNIT).codeBlockCount, 3);
    assert.equal(classify().tier, "standard");
  });

  test("an imported task without planning columns uses its saved PLAN artifact", () => {
    planTask("Fix README typo", {});
    insertArtifact({
      path: "phases/01-milestone/T01-PLAN.md",
      artifact_type: "PLAN",
      milestone_id: "M001",
      slice_id: "S01",
      task_id: "T01",
      full_content: "# T01: Fix README typo\n- Files: README.md\nFix typo in readme.\n",
    });
    const result = classify();
    assert.equal(result.tier, "light");
    assert.equal(result.taskMetadata?.fileCount, 1);
  });

  function saveSlicePlan(content: string): void {
    insertArtifact({
      path: "phases/01-milestone/01-01-PLAN.md",
      artifact_type: "PLAN",
      milestone_id: "M001",
      slice_id: "S01",
      task_id: null,
      full_content: content,
    });
  }

  test("a task planned only in the slice plan is sized from the section the prompt inlines", async () => {
    planTask("Implement handler", {});
    saveSlicePlan([
      "# S01: Slice",
      "<tasks>",
      "- [ ] **T01: Implement handler**",
      "  Migration with concurrency.",
      "  - Files: `src/a.ts`, `src/b.ts`, `src/c.ts`, `src/d.ts`, `src/e.ts`, `src/f.ts`",
      "- [ ] **T02: Other work**",
      "  Keep every credential encrypted.",
      "  - Files: `src/other.ts`",
      "</tasks>",
    ].join("\n"));

    const prompt = await buildExecuteTaskPrompt("M001", "S01", "Slice", "T01", "Implement handler", "/tmp/fake");
    const inlined = prompt.split("## Inlined Task Plan")[1]!.split("\n## ")[0]!;
    assert.match(inlined, /Migration with concurrency[\s\S]*src\/f\.ts/);
    assert.doesNotMatch(inlined, /src\/other\.ts/);

    const result = classify();
    assert.equal(result.tier, "heavy");
    assert.equal(result.taskMetadata?.fileCount, 6);
    assert.deepEqual(result.taskMetadata?.complexityKeywords, ["migration", "concurrency"]);
  });

  test("files in a <task> block of the slice plan are counted", () => {
    planTask("Implement handler", {});
    saveSlicePlan('<tasks>\n<task id="T01"><files>src/a.ts, src/b.ts</files></task>\n<task id="T02"><files>src/c.ts</files></task>\n</tasks>');
    assert.equal(extractTaskMetadata(UNIT).fileCount, 2);
  });

  test("a short description does not hide the full plan", () => {
    planTask("Implement handler", {
      description: "Implement handler.",
      files: ["src/handler.ts"],
      fullPlanMd: "Create a new file for migration and concurrency.\n\nAbout 20 lines of glue and 600 lines of handler.",
    });
    const result = classify();
    assert.equal(result.tier, "heavy");
    assert.equal(result.taskMetadata?.isNewFile, true);
    assert.equal(result.taskMetadata?.estimatedLines, 600);
    assert.deepEqual(result.taskMetadata?.complexityKeywords, ["migration", "concurrency"]);
  });

  test("the task's own file list is counted, not the file names in its plan", () => {
    planTask("Implement handler", {
      files: ["src/a.ts"],
      fullPlanMd: "**Files:** `src/a.ts`, `src/b.ts`, `src/c.ts`, `src/d.ts`, `src/e.ts`, `src/f.ts`",
    });
    assert.equal(extractTaskMetadata(UNIT).fileCount, 1);
  });

  const spacedPaths = ["README.md", ...["a", "b", "c", "d", "e"].map((name) => `src/My App/${name}.ts`)];
  const spacedOutputs = ["## Expected Output", "", ...spacedPaths.map((path) => `- \`${path}\``)].join("\n");

  test("a path with spaces is one file", () => {
    const sources: Array<Partial<TaskPlanningRecord>> = [
      { files: spacedPaths, expectedOutput: spacedPaths, fullPlanMd: spacedOutputs },
      { files: spacedPaths },
      { files: [], expectedOutput: spacedPaths.map((path) => `\`${path}\` — updated`) },
      { files: [], expectedOutput: [], fullPlanMd: spacedOutputs },
      { files: [], expectedOutput: [], fullPlanMd: `- Files: ${spacedPaths.map((path) => `\`${path}\``).join(", ")}` },
      { files: [], expectedOutput: [], fullPlanMd: `- Files: ${spacedPaths.join(", ")}` },
    ];
    for (const planning of sources) {
      planTask("Implement handler", { fullPlanMd: "", ...planning });
      const result = classify();
      assert.equal(result.taskMetadata?.fileCount, 6, JSON.stringify(planning));
      assert.equal(result.tier, "heavy");
    }
  });

  test("directories and extensionless files with spaces count in the task's own files", () => {
    planTask("Implement handler", {
      files: ["README.md", "src/My App/components/", "src/My App/hooks/", "src/My App/pages/", "src/My App/lib/", "src/My App/bin/run"],
      expectedOutput: [],
      fullPlanMd: "",
    });
    const result = classify();
    assert.equal(result.taskMetadata?.fileCount, 6);
    assert.equal(result.tier, "heavy");

    planTask("Implement handler", { files: ["none", "`n/a`", "N/A (docs only)"], expectedOutput: [], fullPlanMd: "" });
    assert.equal(extractTaskMetadata(UNIT).fileCount, undefined);
  });

  test("a quoted path keeps its dashes, commas and brackets", () => {
    const paths = ["src/A - B/a.ts", "src/A - B/b.ts", "src/Terms and Conditions, v2/c.ts", "src/My App (old)/d.ts"];
    planTask("Implement handler", { files: paths });
    assert.equal(extractTaskMetadata(UNIT).fileCount, 4);
    planTask("Implement handler", { files: [], fullPlanMd: `- Files: ${paths.map((path) => `\`${path}\``).join(", ")}` });
    assert.equal(extractTaskMetadata(UNIT).fileCount, 4);
  });

  const exampleFiles = "Files: a.ts, b.ts, c.ts, d.ts, e.ts, f.ts\nconst lock = cache;";

  test("a code example adds neither files nor complexity signals", () => {
    const fences = [
      ["```md", "```"],
      ["  ```md", "  ```"],
      ["    ```md", "    ```"],
      ["- ```md", "  ```"],
      ["~~~md", "~~~"],
      ["````md\n```", "```\n````"],
      ["Run:\n```npm test```\n```md", "```"],
    ];
    for (const files of [["README.md"], []]) {
      for (const [open, close] of fences) {
        planTask("Update docs", { files, fullPlanMd: `Fix README.md\nFiles: README.md\n${open}\n${exampleFiles}\n${close}\nDone.` });
        const result = classify();
        assert.equal(result.taskMetadata?.fileCount, 1, `${files} ${open}`);
        assert.deepEqual(result.taskMetadata?.complexityKeywords, [], `${files} ${open}`);
        assert.equal(result.taskMetadata?.codeBlockCount, 1, `${files} ${open}`);
        assert.equal(result.tier, "light", `${files} ${open}`);
      }
    }
  });

  test("text after a code example still counts", () => {
    planTask("Update docs", { fullPlanMd: `\`\`\`md\n${exampleFiles}\n\`\`\`\nMigration with concurrency.\nFiles: README.md` });
    const meta = extractTaskMetadata(UNIT);
    assert.equal(meta.fileCount, 1);
    assert.deepEqual(meta.complexityKeywords, ["migration", "concurrency"]);
  });

  test("indented code blocks in a slice plan section are counted", () => {
    planTask("Implement handler", {});
    saveSlicePlan([
      "<tasks>",
      "- [ ] **T01: Implement handler**",
      "  - Files: `src/a.ts`",
      ..."12345".split("").flatMap((n) => ["  ```ts", `  step(${n});`, "  ```"]),
      "</tasks>",
    ].join("\n"));
    const result = classify();
    assert.equal(result.taskMetadata?.codeBlockCount, 5);
    assert.equal(result.tier, "heavy");
  });

  const sixOutputs = ["a", "b", "c", "d", "e", "f"].map((name) => `- \`src/${name}.ts\` — part ${name}, updated`);

  test("expected output in the full plan is counted, inputs are not", () => {
    planTask("Implement handler", {
      fullPlanMd: ["# T01", "## Inputs", "- `src/in.ts`", "", "## Expected Output", "", ...sixOutputs, "", "## Verification", "- `src/check.ts`"].join("\n"),
    });
    const result = classify();
    assert.equal(result.tier, "heavy");
    assert.equal(result.taskMetadata?.fileCount, 6);
  });

  test("expected output in a saved task PLAN artifact is counted", () => {
    planTask("Implement handler", {});
    insertArtifact({
      path: "phases/01-milestone/T01-PLAN.md",
      artifact_type: "PLAN",
      milestone_id: "M001",
      slice_id: "S01",
      task_id: "T01",
      full_content: ["# T01", "## Expected Output", ...sixOutputs, "- `Dockerfile`"].join("\r\n"),
    });
    assert.equal(extractTaskMetadata(UNIT).fileCount, 7);
    assert.equal(classify().tier, "heavy");
  });

  test("bullets nested under an empty Files line are counted, sibling bullets are not", () => {
    planTask("Implement handler", {});
    saveSlicePlan([
      "<tasks>",
      "- [ ] **T01: Implement handler**",
      "  - Files:",
      "    - `src/a.ts`",
      "    - src/b.ts",
      "  - `src/unrelated.ts`",
      "</tasks>",
    ].join("\n"));
    assert.equal(extractTaskMetadata(UNIT).fileCount, 2);
  });

  test("bullets below an unbulleted Files line are counted", () => {
    planTask("Implement handler", { fullPlanMd: "**Files:**\n\n- `src/a.ts`\n- `src/b.ts`\n\nSteps:\n- Build" });
    assert.equal(extractTaskMetadata(UNIT).fileCount, 2);
  });

  test("placeholders and prose are not files", () => {
    for (const placeholder of ["none", "None.", "N/A", "`none`", "`n/a`", "https://example.com/a.md", "none (docs only)"]) {
      planTask("Adjust config", { fullPlanMd: `# T01\n- Files: ${placeholder}` });
      const result = classify();
      assert.equal(result.taskMetadata?.fileCount, undefined, placeholder);
      assert.equal(result.tier, "standard", placeholder);
    }
    planTask("Adjust config", {
      files: ["none"],
      expectedOutput: ["Updated behavior"],
      fullPlanMd: "## Expected Output\n\n- Update the implementation and proof artifacts needed for this task.",
    });
    assert.equal(extractTaskMetadata(UNIT).fileCount, undefined);
  });

  test("every file in an entry counts, and words and notes do not", () => {
    const cases: Array<[plan: string, fileCount: number | undefined]> = [
      ["## Expected Output\n- `src/a.ts`, `src/b.ts`, `src/c.ts`, `src/d.ts`, `src/e.ts`, `src/f.ts`", 6],
      ["- Files:\n  - `src/a.ts`, `src/b.ts`", 2],
      ["- Files: `src/a.ts` and `src/b.ts`", 2],
      ["- Files: `src/a.ts` `src/b.ts` `Dockerfile`", 3],
      ["- Files: `src/a.ts` (new), `src/b.ts` (changed, typed)", 2],
      ["- Files: `src/a.ts` — first, `src/b.ts` — second", 2],
      ["- Files: src/a.ts - first, src/b.ts - second", 2],
      ["<files>src/a.ts, src/b.ts\n- src/c.ts</files>", 3],
      ["## Expected Output\n- src/a.ts: change it\n- Dockerfile: add a stage\n- src/b.ts, src/c.ts", 4],
      ["## Expected Output\n- Create: `src/a.ts`\n- Updated `src/b.ts` with a limit", 2],
      ["## Expected Output\n- `src/a.ts` — calls `src/b.ts`", 1],
      ["## Expected Output\n- `src/a.ts`: calls `src/b.ts`", 1],
      ["## Expected Output\n- `src/a.ts` (see `src/b.ts`)", 1],
      ["## Expected Output\n- `src/a.ts` passes `npm test` and exports `loadConfig`", 1],
      ["- Files: TBD", undefined],
      ["## Expected Output\n- Tests\n- done.", undefined],
    ];
    for (const [fullPlanMd, fileCount] of cases) {
      planTask("Implement handler", { fullPlanMd });
      const result = classify();
      assert.equal(result.taskMetadata?.fileCount, fileCount, fullPlanMd);
      assert.equal(result.tier, fileCount === 6 ? "heavy" : fileCount === 1 ? "light" : "standard", fullPlanMd);
    }
  });

  test("file names without a slash or an extension are files", () => {
    const names = ["README.md", "Dockerfile", "Makefile", ".env"];
    planTask("Wire the module", { files: names });
    assert.equal(extractTaskMetadata(UNIT).fileCount, 4);
    planTask("Wire the module", { files: [], fullPlanMd: `- Files: ${names.join(", ")}` });
    assert.equal(extractTaskMetadata(UNIT).fileCount, 4);
  });

  test("plan frontmatter is not a complexity signal", () => {
    planTask("Implement handler", {
      files: ["src/handler.ts"],
      fullPlanMd: "---\nskills_used:\n  - security-review\n  - performance\n---\n\n# T01\n\nTrim the value.",
    });
    assert.deepEqual(extractTaskMetadata(UNIT).complexityKeywords, []);
  });

  test("a complex config task is not scored as simple work", () => {
    planTask("Adjust config", { description: "Keep backward compatibility.", files: ["src/config.ts"] });
    const result = classify();
    assert.equal(result.tier, "standard");
    const decision = resolveModelForComplexity(
      result,
      { primary: "claude-opus-4-6", fallbacks: [] },
      { ...defaultRoutingConfig(), enabled: true, capability_routing: true },
      ["claude-opus-4-6", "gpt-4o", "claude-sonnet-4-6"],
      "execute-task",
      result.taskMetadata,
    );
    assert.equal(decision.selectionMethod, "capability-scored");
    assert.equal(decision.modelId, "claude-sonnet-4-6");
  });

  test("a large docs task is scored by its size", () => {
    planTask("Update docs", { description: "Update them.", files: ["a", "b", "c", "d", "e", "f"].map((name) => `${name}.md`) });
    const result = classify();
    assert.equal(result.tier, "heavy");
    assert.equal(computeTaskRequirements("execute-task", result.taskMetadata).coding, 0.9);
  });

  test("a docs or config task with only a title is standard", () => {
    for (const title of ["Update docs", "Adjust config"]) {
      planTask(title, {});
      const result = classify();
      assert.equal(result.tier, "standard", title);
      assert.deepEqual(
        computeTaskRequirements("execute-task", result.taskMetadata),
        computeTaskRequirements("execute-task"),
      );
    }
  });

  test("test work on one config file is standard", () => {
    for (const title of [
      "Add config tests",
      "Improve testing of the config loader",
      "Extend config.test.ts with empty input cases",
      "Extend `src/config.spec.ts` with empty input cases",
      "Extend config_test.go with empty input cases",
      "Extend test_config.py with empty input cases",
      "Extend src/__tests__/config.ts with empty input cases",
    ]) {
      planTask(title, { description: "Cover the loader.", files: ["src/config.test.ts"] });
      assert.equal(classify().tier, "standard", title);
    }
  });

  test("a one-file task that creates the file is standard", () => {
    for (const description of ["Create src/new.ts.", "Creates src/new.ts.", "Start by creating src/new.ts."]) {
      planTask("Handle empty names", { description, files: ["src/new.ts"] });
      assert.equal(classify().tier, "standard", description);
    }
  });

  test("a task that is not in the database is standard", () => {
    assert.deepEqual(extractTaskMetadata(UNIT), {});
    assert.equal(classify().tier, "standard");
  });

  test("large saved slice research is reported for plan-slice", () => {
    insertArtifact({
      path: "phases/01-milestone/01-01-RESEARCH.md",
      artifact_type: "RESEARCH",
      milestone_id: "M001",
      slice_id: "S01",
      task_id: null,
      full_content: "line\n".repeat(250),
    });
    const result = classifyUnitComplexity("plan-slice", "M001/S01", "/tmp/fake");
    assert.equal(result.tier, "heavy");
    assert.match(result.reason, /-line research/);
  });
});
