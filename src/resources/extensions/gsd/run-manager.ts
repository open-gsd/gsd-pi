/**
 * run-manager.ts — Create and list isolated workflow runs.
 *
 * A run is database rows (db/custom-workflow-runs.ts): the run with its frozen
 * definition and one row per step. Each run also has a directory
 * `.gsd/workflow-runs/<name>/<timestamp>/` with renders of those rows:
 * - DEFINITION.yaml — the definition frozen at run-creation time
 * - GRAPH.yaml — the step graph
 * - PARAMS.json — (optional) parameter overrides used for this run
 * The step artifacts that the agent writes live in the same directory.
 *
 * A run directory with no run row was written before runs were database rows.
 * It is listed as not imported, and `importRunDirectory` maps it to rows.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse } from "yaml";
import {
  customWorkflowRunId,
  getCustomWorkflowRun,
  listCustomWorkflowRuns,
  readCustomWorkflowGraph,
  type CustomWorkflowRun,
} from "./db/custom-workflow-runs.js";
import { insertCustomWorkflowRun } from "./db/writers/custom-workflow-runs.js";
import { readDomainOperationFence } from "./db/writers/lifecycle-commands.js";
import { renderRunDirectory } from "./definition-io.js";
import { loadDefinitionFromFile, substituteParams, validateDefinition } from "./definition-loader.js";
import { initializeGraph, readGraph } from "./graph.js";
import { isDbAvailable } from "./gsd-db.js";
import { isInsideProject } from "./paths.js";
import { isSafePathSegment } from "./safe-path.js";
import { projectWorkflowDirs, ProjectWorkflowError, resolvePlugin, skippedWorkflow } from "./workflow-plugins.js";
import type { WorkflowDefinition } from "./definition-loader.js";
import type { WorkflowGraph } from "./graph.js";

// ─── Types ───────────────────────────────────────────────────────────────

export interface RunMetadata {
  /** Workflow definition name. */
  name: string;
  /** Filesystem-safe timestamp string used as dir name. */
  timestamp: string;
  /** Full path to the run directory. */
  runDir: string;
  /** Step counts of the run. */
  steps: { total: number; completed: number; pending: number; active: number };
  /** Overall status derived from step states. */
  status: "pending" | "running" | "complete";
  /** False for a run directory with no run row: its counts come from GRAPH.yaml. */
  imported: boolean;
}

// ─── Constants ───────────────────────────────────────────────────────────

const RUNS_DIR = "workflow-runs";

// ─── Helpers ─────────────────────────────────────────────────────────────

/**
 * Generate a filesystem-safe timestamp: `YYYY-MM-DDTHH-MM-SS`.
 * Replaces colons with hyphens so the string is safe as a directory name
 * on all platforms (Windows forbids colons in paths).
 */
function makeTimestamp(date: Date = new Date()): string {
  return date.toISOString().replace(/:/g, "-").replace(/\.\d{3}Z$/, "");
}

/**
 * Derive overall status from a graph's step statuses.
 */
function deriveStatus(graph: WorkflowGraph): "pending" | "running" | "complete" {
  const hasActive = graph.steps.some((s) => s.status === "active");
  const allDone = graph.steps.every(
    (s) => s.status === "complete" || s.status === "expanded",
  );
  if (allDone) return "complete";
  if (hasActive) return "running";
  return "pending";
}

/** List the sub-directories of a directory. */
function subDirectories(dir: string): string[] {
  return readdirSync(dir).filter((entry) => statSync(join(dir, entry)).isDirectory());
}

/** Whether every system can use `name` as the name of a folder. */
const isFolderName = (name: string) => isSafePathSegment(name, "win32");

/** The directory of the run `runId` ("<name>/<timestamp>"). Throws when it is not inside the project. */
export function runDirectory(basePath: string, runId: string): string {
  if (!isInsideProject(basePath, `.gsd/${RUNS_DIR}/${runId}`)) {
    throw new Error(`the folder of the run is not inside the project: ${join(basePath, ".gsd", RUNS_DIR, runId)}`);
  }
  return join(basePath, ".gsd", RUNS_DIR, runId);
}

/** Create the run rows of a substituted definition and render its run directory. */
function createRunRows(
  basePath: string,
  defName: string,
  rawDef: WorkflowDefinition,
  overrides?: Record<string, string>,
): string {
  if (!isDbAvailable()) throw new Error("A workflow run requires the GSD database");
  const def = overrides ? substituteParams(rawDef, overrides) : substituteParams(rawDef);
  if (!isFolderName(defName)) throw new Error(`the name of the workflow cannot be the name of a folder: "${defName}"`);
  const runId = `${defName}/${makeTimestamp()}`;
  const runDir = runDirectory(basePath, runId);
  insertCustomWorkflowRun({
    fence: readDomainOperationFence(),
    operationType: "run.create",
    runId,
    definition: def,
    params: overrides && Object.keys(overrides).length > 0 ? overrides : null,
    graph: initializeGraph(def),
  });
  renderRunDirectory(runDir, getCustomWorkflowRun(runId)!);
  return runDir;
}

// ─── Public API ──────────────────────────────────────────────────────────

/**
 * Load the definition that a run of `defName` starts from.
 *
 * It comes from the lookup of workflow plugins, so a file of the project needs
 * the yes for the files of the project.
 */
export function loadRunDefinition(basePath: string, defName: string): WorkflowDefinition {
  const plugin = resolvePlugin(basePath, defName);
  if (!plugin) {
    throw skippedWorkflow(basePath, defName, "did not start")
      ?? new Error(`Definition not found: "${defName}". Run /gsd workflow to list workflows.`);
  }
  if (plugin.format === "yaml") return loadDefinitionFromFile(plugin.path);

  if (plugin.meta.mode === "yaml-step") {
    throw new Error(
      `The yaml-step mode requires a YAML file. Change the mode in ${plugin.path} or provide a YAML definition.`,
    );
  }
  throw new Error(
    `The ${plugin.meta.mode} plugin (${plugin.source}/${plugin.format}) uses Markdown. ` +
    `Explicit runs require YAML. Use /gsd workflow ${plugin.name} instead.`,
  );
}

/**
 * Create a new isolated run of a workflow definition (see `loadRunDefinition`).
 *
 * Writes the run rows and renders `<basePath>/.gsd/workflow-runs/<defName>/<timestamp>/`.
 *
 * @returns the run directory
 * @throws Error if no matching definition is found anywhere, or no database is open.
 */
export function createRun(
  basePath: string,
  defName: string,
  overrides?: Record<string, string>,
): string {
  return createRunRows(basePath, defName, loadRunDefinition(basePath, defName), overrides);
}

/** The project folder of a run directory. A directory at another place counts as its own project. */
function projectOfRun(runDir: string): string {
  const runs = dirname(dirname(runDir));
  return basename(runs) === RUNS_DIR && basename(dirname(runs)) === ".gsd" ? dirname(dirname(runs)) : runDir;
}

/**
 * Whether the run may go on. The answer of this process counts, not the one from the time when the
 * run was made: the run rows are in the project too. Without a yes for the files, the frozen
 * definition must be the one that the bundled workflow or the user's own file gives now.
 */
function mayContinue(basePath: string, { runId, definition, params }: CustomWorkflowRun): boolean {
  if (projectWorkflowDirs(basePath).length > 0) return true;
  try {
    const now = substituteParams(loadRunDefinition(basePath, runId.split("/")[0]), params ?? undefined);
    // The stored definition went through JSON, which leaves out undefined values.
    return isDeepStrictEqual(definition, JSON.parse(JSON.stringify(now)));
  } catch {
    return false;
  }
}

/**
 * Map a run directory that has no run row to database rows: the frozen
 * DEFINITION.yaml, the GRAPH.yaml step statuses and PARAMS.json. An unknown
 * step status fails loud and writes nothing.
 *
 * The files are of the project, so this needs the yes for the files of the
 * project. The engine imports too, so the check is here.
 *
 * @returns the run row
 */
export function importRunDirectory(runDir: string): CustomWorkflowRun {
  const runId = customWorkflowRunId(runDir);
  const project = projectOfRun(runDir);
  if (projectWorkflowDirs(project).length === 0) throw new ProjectWorkflowError(project, runId, "did not start", "definition");
  const fence = readDomainOperationFence();
  const graph = readGraph(runDir);
  const unknown = graph.steps.find((step) => !["pending", "active", "complete", "expanded"].includes(step.status));
  if (unknown) {
    throw new Error(`Cannot import ${runDir}: step "${unknown.id}" has unknown status "${unknown.status}"`);
  }
  const paramsPath = join(runDir, "PARAMS.json");
  const definition: unknown = parse(readFileSync(join(runDir, "DEFINITION.yaml"), "utf-8"), { schema: "core" });
  const { valid, errors } = validateDefinition(definition);
  if (!valid) throw new Error(`Cannot import ${runDir}: ${errors.join("; ")}`);
  insertCustomWorkflowRun({
    fence,
    operationType: "run.import",
    runId,
    definition: definition as WorkflowDefinition,
    params: existsSync(paramsPath) ? JSON.parse(readFileSync(paramsPath, "utf-8")) as Record<string, string> : null,
    graph,
  });
  return getCustomWorkflowRun(runId)!;
}

/**
 * The run directory of a run to resume. `runId` is "<name>/<timestamp>". A run
 * directory with no run row is imported first. Everything that goes on with a
 * stored run gets it here.
 *
 * @throws Error when no such run exists, and `ProjectWorkflowError` when it needs the project's yes.
 */
export function openRunForResume(basePath: string, runId: string): string {
  const segments = runId.split("/");
  if (segments.length !== 2 || !segments.every(isFolderName)) {
    throw new Error("name the run as <name>/<timestamp> (see /gsd workflow list)");
  }
  const runDir = runDirectory(basePath, runId);
  const run = getCustomWorkflowRun(runId);
  if (!run && !existsSync(join(runDir, "GRAPH.yaml"))) throw new Error("no such run (see /gsd workflow list)");
  if (!run) importRunDirectory(runDir);
  else if (!mayContinue(basePath, run)) throw new ProjectWorkflowError(basePath, runId, "did not start", "definition");
  return runDir;
}

/**
 * List existing workflow runs with metadata.
 *
 * Step counts and status come from the run rows. A run directory with no run
 * row (written before runs were database rows) is listed from its GRAPH.yaml
 * with `imported: false`; the engine imports it before it runs.
 *
 * @param basePath — project root directory
 * @param defName — optional filter: only list runs for this definition name
 * @returns Array of run metadata, sorted newest-first within each definition
 */
export function listRuns(basePath: string, defName?: string): RunMetadata[] {
  const runsRoot = join(basePath, ".gsd", RUNS_DIR);
  const graphs = new Map<string, WorkflowGraph>();
  for (const run of listCustomWorkflowRuns()) graphs.set(run.runId, readCustomWorkflowGraph(run));
  const importedRunIds = new Set(graphs.keys());

  if (existsSync(runsRoot)) {
    for (const name of subDirectories(runsRoot)) {
      for (const timestamp of subDirectories(join(runsRoot, name))) {
        const runId = `${name}/${timestamp}`;
        if (graphs.has(runId)) continue;
        try {
          graphs.set(runId, readGraph(join(runsRoot, name, timestamp)));
        } catch {
          // Skip runs with invalid/missing GRAPH.yaml
        }
      }
    }
  }

  return [...graphs]
    .map(([runId, graph]): RunMetadata => {
      const [name, timestamp] = runId.split("/") as [string, string];
      return {
        name,
        timestamp,
        runDir: join(runsRoot, name, timestamp),
        steps: {
          total: graph.steps.length,
          completed: graph.steps.filter((s) => s.status === "complete").length,
          pending: graph.steps.filter((s) => s.status === "pending").length,
          active: graph.steps.filter((s) => s.status === "active").length,
        },
        status: deriveStatus(graph),
        imported: importedRunIds.has(runId),
      };
    })
    .filter((run) => defName === undefined || run.name === defName)
    // Newest-first within each definition (ISO strings sort lexicographically)
    .sort((a, b) => a.name.localeCompare(b.name) || b.timestamp.localeCompare(a.timestamp));
}
