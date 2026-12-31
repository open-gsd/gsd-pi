/**
 * custom-verification.test.ts — Tests for runCustomVerification().
 *
 * Tests all four verification policies (content-heuristic, shell-command,
 * prompt-verify, human-review) plus edge cases (no policy, missing file).
 * Each test creates a temp run directory with a DEFINITION.yaml and
 * optional test artifacts.
 */

import { describe, it, before, after, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync, mkdirSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { stringify } from "yaml";
import { runCustomVerification, runCustomVerificationWithEvidence, stepNeedsProjectYes } from "../custom-verification.ts";
import type { WorkflowDefinition } from "../definition-loader.ts";
import { limitWindowsProgramSearchToPath } from "../../../shared/windows-program-lookup.ts";
import { initializeGraph, writeGraph } from "../graph.ts";
import { closeDatabase, openDatabase } from "../gsd-db.ts";
import { importRunDirectory } from "../run-manager.ts";

before(() => {
  assert.equal(openDatabase(":memory:"), true);
});

after(() => {
  closeDatabase();
});
import { createFakeRtk } from "../../../../tests/rtk-test-utils.ts";
import { approvedProject, refusedProject } from "./helpers/approved-project.ts";
import { customWorkflowRunId, getLatestCustomWorkflowStepVerification } from "../db/custom-workflow-runs.ts";
import { ProjectYesMissingError } from "../project-commands.ts";
import { startWithTwoProjects, type TwoProjects } from "./helpers/two-projects.ts";

/**
 * Create a temp run directory with the given definition and optional files, and
 * import it to rows. `instanceStepIds` are steps of the run that are not in the
 * definition (iterate instances).
 */
function makeTempRun(
  def: WorkflowDefinition,
  files?: Record<string, string>,
  instanceStepIds: string[] = [],
): string {
  const runDir = mkdtempSync(join(tmpdir(), "cv-test-"));
  writeFileSync(join(runDir, "DEFINITION.yaml"), stringify(def), "utf-8");

  if (files) {
    for (const [relPath, content] of Object.entries(files)) {
      const absPath = join(runDir, relPath);
      // Ensure parent directories exist
      const parentDir = join(absPath, "..");
      mkdirSync(parentDir, { recursive: true });
      writeFileSync(absPath, content, "utf-8");
    }
  }

  // The run is database rows: import the run directory.
  const graph = initializeGraph(def);
  for (const id of instanceStepIds) {
    graph.steps.push({ id, title: id, status: "pending", prompt: id, dependsOn: [] });
  }
  writeGraph(runDir, graph);
  approvedProject(runDir);
  importRunDirectory(runDir);

  return runDir;
}

/** Minimal valid workflow definition factory. */
function makeDef(
  steps: WorkflowDefinition["steps"],
): WorkflowDefinition {
  return {
    version: 1,
    name: "test-workflow",
    steps,
  };
}

// ─── content-heuristic tests ────────────────────────────────────────────

describe("content-heuristic policy", () => {
  it("returns 'continue' when file exists and meets size/pattern", () => {
    const def = makeDef([
      {
        id: "step-1",
        name: "Generate report",
        prompt: "Generate a report",
        requires: [],
        produces: ["report.md"],
        verify: {
          policy: "content-heuristic",
          minSize: 10,
          pattern: "# Report",
        },
      },
    ]);

    const runDir = makeTempRun(def, {
      "report.md": "# Report\n\nThis is a valid report with sufficient content.",
    });

    const result = runCustomVerification(runDir, "step-1", approvedProject(runDir));
    assert.equal(result, "continue");
  });

  it("returns 'pause' when produces file is missing", () => {
    const def = makeDef([
      {
        id: "step-1",
        name: "Generate report",
        prompt: "Generate a report",
        requires: [],
        produces: ["report.md"],
        verify: { policy: "content-heuristic" },
      },
    ]);

    // No files created — report.md doesn't exist
    const runDir = makeTempRun(def);

    const result = runCustomVerification(runDir, "step-1", approvedProject(runDir));
    assert.equal(result, "pause");

    const detailed = runCustomVerificationWithEvidence(runDir, "step-1", approvedProject(runDir));
    assert.deepEqual(JSON.parse(detailed.inputPayload), {
      policy: "content-heuristic",
      failure: "missing-file",
      path: "report.md",
      reads: [{ path: "report.md", exists: false }],
    });
  });

  it("returns 'pause' when a link leads the file outside the run directory", () => {
    const outside = mkdtempSync(join(tmpdir(), "cv-test-outside-"));
    writeFileSync(join(outside, "report.md"), "Outside content.");
    const runDir = makeTempRun(makeDef([
      { id: "step-1", name: "Report", prompt: "Report", requires: [], produces: ["linked/report.md"], verify: { policy: "content-heuristic" } },
    ]));
    symlinkSync(outside, join(runDir, "linked"), "junction");

    const { outcome, inputPayload } = runCustomVerificationWithEvidence(runDir, "step-1", approvedProject(runDir));
    assert.equal(outcome, "pause");
    assert.equal(JSON.parse(inputPayload).failure, "path-outside-run-directory");
  });

  it("returns 'pause' when file exists but below minSize", () => {
    const def = makeDef([
      {
        id: "step-1",
        name: "Generate report",
        prompt: "Generate a report",
        requires: [],
        produces: ["report.md"],
        verify: {
          policy: "content-heuristic",
          minSize: 1000,
        },
      },
    ]);

    const runDir = makeTempRun(def, {
      "report.md": "tiny",
    });

    const result = runCustomVerification(runDir, "step-1", approvedProject(runDir));
    assert.equal(result, "pause");
  });

  it("returns 'pause' when file exists but pattern does not match", () => {
    const def = makeDef([
      {
        id: "step-1",
        name: "Generate report",
        prompt: "Generate a report",
        requires: [],
        produces: ["report.md"],
        verify: {
          policy: "content-heuristic",
          pattern: "^# Summary",
        },
      },
    ]);

    const runDir = makeTempRun(def, {
      "report.md": "This has no heading at all.",
    });

    const result = runCustomVerification(runDir, "step-1", approvedProject(runDir));
    assert.equal(result, "pause");
  });

  it("returns 'continue' when produces is empty", () => {
    const def = makeDef([
      {
        id: "step-1",
        name: "Think step",
        prompt: "Think about the problem",
        requires: [],
        produces: [],
        verify: { policy: "content-heuristic" },
      },
    ]);

    const runDir = makeTempRun(def);

    const result = runCustomVerification(runDir, "step-1", approvedProject(runDir));
    assert.equal(result, "continue");
  });

  it("returns 'continue' when file exists with no minSize or pattern checks", () => {
    const def = makeDef([
      {
        id: "step-1",
        name: "Generate output",
        prompt: "Generate output",
        requires: [],
        produces: ["output.txt"],
        verify: { policy: "content-heuristic" },
      },
    ]);

    const runDir = makeTempRun(def, {
      "output.txt": "",
    });

    const result = runCustomVerification(runDir, "step-1", approvedProject(runDir));
    assert.equal(result, "continue");
  });
});

// ─── shell-command tests ────────────────────────────────────────────────

describe("shell-command policy", () => {
  it("runs the command in the environment from before GSD started", (t) => {
    const saved = { ...process.env };
    const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
    t.after(() => {
      Object.defineProperty(process, "platform", platform);
      delete process.env.NoDefaultCurrentDirectoryInExePath;
      delete process.env.GSD_PATH_ONLY_PROGRAM_SEARCH;
      Object.assign(process.env, saved);
    });
    delete process.env.NoDefaultCurrentDirectoryInExePath;
    Object.defineProperty(process, "platform", { ...platform, value: "win32" });
    limitWindowsProgramSearchToPath();
    const runDir = makeTempRun(
      makeDef([{
        id: "step-1",
        name: "Check",
        prompt: "Check",
        requires: [],
        produces: [],
        verify: { policy: "shell-command", command: "sh check.sh" },
      }]),
      { "check.sh": 'test -z "$NoDefaultCurrentDirectoryInExePath$GSD_PATH_ONLY_PROGRAM_SEARCH"\n' },
    );

    assert.equal(runCustomVerification(runDir, "step-1", approvedProject(runDir)), "continue");
    assert.equal(process.env.NoDefaultCurrentDirectoryInExePath, "1");
  });

  it("returns 'continue' when command exits 0", () => {
    const def = makeDef([
      {
        id: "step-1",
        name: "Build artifact",
        prompt: "Build the artifact",
        requires: [],
        produces: ["artifact.txt"],
        verify: {
          policy: "shell-command",
          command: "test -f artifact.txt",
        },
      },
    ]);

    const runDir = makeTempRun(def, {
      "artifact.txt": "content",
    });

    const result = runCustomVerification(runDir, "step-1", approvedProject(runDir));
    assert.equal(result, "continue");
  });

  it("returns 'retry' when command exits non-zero", () => {
    const def = makeDef([
      {
        id: "step-1",
        name: "Build artifact",
        prompt: "Build the artifact",
        requires: [],
        produces: ["artifact.txt"],
        verify: {
          policy: "shell-command",
          command: "test -f nonexistent-file.txt",
        },
      },
    ]);

    const runDir = makeTempRun(def);

    const result = runCustomVerification(runDir, "step-1", approvedProject(runDir));
    assert.equal(result, "retry");

    const detailed = runCustomVerificationWithEvidence(runDir, "step-1", approvedProject(runDir));
    assert.equal(detailed.outcome, "retry");
    assert.deepEqual(JSON.parse(detailed.inputPayload), {
      policy: "shell-command",
      command: "test -f nonexistent-file.txt",
      exitCode: 1,
      signal: null,
      error: null,
    });
  });

  it("rewrites shell-command verification through RTK when available", () => {
    const fake = createFakeRtk({
      "echo raw": "echo rewritten",
    });
    const previous = process.env.GSD_RTK_PATH;
    process.env.GSD_RTK_PATH = fake.path;

    try {
      const def = makeDef([
        {
          id: "step-1",
          name: "Build artifact",
          prompt: "Build the artifact",
          requires: [],
          produces: ["artifact.txt"],
          verify: {
            policy: "shell-command",
            command: "echo raw",
          },
        },
      ]);

      const runDir = makeTempRun(def);
      const result = runCustomVerification(runDir, "step-1", approvedProject(runDir));
      assert.equal(result, "continue");
    } finally {
      if (previous === undefined) delete process.env.GSD_RTK_PATH;
      else process.env.GSD_RTK_PATH = previous;
      fake.cleanup();
    }
  });
});

// ─── prompt-verify tests ────────────────────────────────────────────────

describe("prompt-verify policy", () => {
  it("returns 'pause'", () => {
    const def = makeDef([
      {
        id: "step-1",
        name: "Creative step",
        prompt: "Write something creative",
        requires: [],
        produces: ["creative.md"],
        verify: {
          policy: "prompt-verify",
          prompt: "Does the creative output meet the brief?",
        },
      },
    ]);

    const runDir = makeTempRun(def);

    const result = runCustomVerification(runDir, "step-1", approvedProject(runDir));
    assert.equal(result, "pause");
  });
});

// ─── human-review tests ─────────────────────────────────────────────────

describe("human-review policy", () => {
  it("returns 'pause'", () => {
    const def = makeDef([
      {
        id: "step-1",
        name: "Review step",
        prompt: "Prepare for review",
        requires: [],
        produces: ["review-doc.md"],
        verify: { policy: "human-review" },
      },
    ]);

    const runDir = makeTempRun(def);

    const result = runCustomVerification(runDir, "step-1", approvedProject(runDir));
    assert.equal(result, "pause");
  });
});

// ─── no verify policy tests ─────────────────────────────────────────────

describe("no verify policy", () => {
  it("returns 'continue' when step has no verify field", () => {
    const def = makeDef([
      {
        id: "step-1",
        name: "Simple step",
        prompt: "Do something simple",
        requires: [],
        produces: [],
        // No verify field
      },
    ]);

    const runDir = makeTempRun(def);

    const result = runCustomVerification(runDir, "step-1", approvedProject(runDir));
    assert.equal(result, "continue");
  });

  it("returns 'continue' when the step of the run is not in the definition", () => {
    const def = makeDef([
      {
        id: "step-1",
        name: "Only step",
        prompt: "Only step",
        requires: [],
        produces: [],
      },
    ]);

    const runDir = makeTempRun(def, undefined, ["step-1--001"]);

    const result = runCustomVerification(runDir, "step-1--001", approvedProject(runDir));
    assert.equal(result, "continue");
  });
});

// ─── run with no rows ───────────────────────────────────────────────────

describe("error handling", () => {
  it("runs no shell command without the yes of the project, and leaves nothing to approve", () => {
    const runDir = makeTempRun(makeDef([{
      id: "step-1", name: "Step", prompt: "Step", requires: [], produces: [],
      verify: { policy: "shell-command", command: "echo ran > marker" },
    }]));
    assert.throws(() => runCustomVerification(runDir, "step-1", refusedProject(runDir)), ProjectYesMissingError);
    assert.equal(existsSync(join(runDir, "marker")), false);
    assert.equal(getLatestCustomWorkflowStepVerification(customWorkflowRunId(runDir), "step-1"), null);
  });

  /** A run with a shell check, and a start in a folder whose commands belong to another project than its files. */
  function startRun(t: TestContext, kind: TwoProjects): { runDir: string; folder: string } {
    const cwd = process.cwd();
    const names = ["HOME", "GSD_HOME", "GSD_CODING_AGENT_DIR"];
    const before = names.map((name) => [name, process.env[name]] as const);
    const base = realpathSync.native(mkdtempSync(join(tmpdir(), "cv-two-")));
    t.after(() => {
      process.chdir(cwd);
      for (const [name, value] of before) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
      rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });
    const runDir = makeTempRun(makeDef([{
      id: "step-1", name: "Step", prompt: "Step", requires: [], produces: [],
      verify: { policy: "shell-command", command: "echo ran > marker" },
    }]));
    const home = join(base, "home");
    Object.assign(process.env, { HOME: home, GSD_HOME: join(home, ".gsd"), GSD_CODING_AGENT_DIR: join(home, ".gsd", "agent") });
    return { runDir, folder: startWithTwoProjects(join(base, "repo"), kind).folder };
  }

  for (const kind of ["outer no", "other project"] as const) {
    it(`a shell step waits for the yes of the project of the commands (${kind})`, (t) => {
      const { runDir, folder } = startRun(t, kind);
      assert.equal(stepNeedsProjectYes(runDir, "step-1", folder), true);
    });

    it(`a shell step does not run without the yes of the project of the commands (${kind})`, (t) => {
      const { runDir, folder } = startRun(t, kind);
      assert.throws(() => runCustomVerification(runDir, "step-1", folder), ProjectYesMissingError);
      assert.equal(existsSync(join(runDir, "marker")), false);
      assert.equal(getLatestCustomWorkflowStepVerification(customWorkflowRunId(runDir), "step-1"), null);
    });
  }

  it("throws when the run has no database rows", () => {
    const runDir = mkdtempSync(join(tmpdir(), "cv-test-nodef-"));

    assert.throws(
      () => runCustomVerification(runDir, "step-1", approvedProject(runDir)),
      /has no database rows/,
    );
  });
});

// ─── CustomExecutionPolicy integration ──────────────────────────────────

describe("CustomExecutionPolicy.verify() integration", () => {
  it("extracts stepId from unitId and calls runCustomVerification", async () => {
    // Import the policy class
    const { CustomExecutionPolicy } = await import("../custom-execution-policy.ts");

    const def = makeDef([
      {
        id: "analyze",
        name: "Analyze",
        prompt: "Analyze the data",
        requires: [],
        produces: ["analysis.md"],
        verify: { policy: "content-heuristic" },
      },
    ]);

    const runDir = makeTempRun(def, {
      "analysis.md": "Analysis complete.",
    });

    const policy = new CustomExecutionPolicy(runDir);
    const result = await policy.verify("custom-step", "my-workflow/analyze", {
      basePath: "/tmp",
    });
    assert.equal(result, "continue");
  });

  it("returns 'pause' when content-heuristic fails via policy", async () => {
    const { CustomExecutionPolicy } = await import("../custom-execution-policy.ts");

    const def = makeDef([
      {
        id: "generate",
        name: "Generate",
        prompt: "Generate output",
        requires: [],
        produces: ["output.md"],
        verify: { policy: "content-heuristic" },
      },
    ]);

    // No output.md created
    const runDir = makeTempRun(def);

    const policy = new CustomExecutionPolicy(runDir);
    const result = await policy.verify("custom-step", "my-workflow/generate", {
      basePath: "/tmp",
    });
    assert.equal(result, "pause");
  });
});
