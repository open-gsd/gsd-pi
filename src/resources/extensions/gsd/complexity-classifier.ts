// GSD Extension — Complexity Classifier
// Classifies unit complexity for dynamic model routing.
// Pure heuristics + adaptive learning — no LLM calls. Sub-millisecond classification.

import { posix } from "node:path";
import { getScopedArtifact, getTask } from "./db/queries.js";
import { extractInlineTaskPlan } from "./files.js";
import { splitFencedCode } from "./markdown-fence.js";
import { shouldValidatePlanningPathReference } from "./pre-execution-checks.js";
import { getAdaptiveTierAdjustment } from "./routing-history.js";
import { parseUnitId } from "./unit-id.js";
import { splitFrontmatter } from "../shared/frontmatter.js";

// ─── Types ───────────────────────────────────────────────────────────────────

export type ComplexityTier = "light" | "standard" | "heavy";

export interface ClassificationResult {
  tier: ComplexityTier;
  reason: string;
  downgraded: boolean;   // true if budget pressure lowered the tier
  taskMetadata?: TaskMetadata;
}

export interface TaskMetadata {
  fileCount?: number;
  dependencyCount?: number;
  isNewFile?: boolean;
  tags?: string[];
  estimatedLines?: number;
  codeBlockCount?: number;      // number of fenced code blocks in plan
  complexityKeywords?: string[]; // detected complexity signals
}

// ─── Unit Type → Default Tier Mapping ────────────────────────────────────────

const UNIT_TYPE_TIERS: Record<string, ComplexityTier> = {
  // Tier 1 — Light: compact verification turns
  "run-uat": "light",

  // Subagent recon/mapping types: read-only filesystem scans that require no
  // substantive reasoning. Only add entries here for verifiably read-only scout
  // agents. Do NOT add security-auditor, code-reviewer, or analysis agents here
  // -- those belong at standard or heavy (#subagent-tier-policy).
  "subagent/codebase-mapper": "light",   // read-only FS scan; no deep reasoning required
  "subagent/scout": "light",             // broad recon; analogous to codebase-mapper

  // Tier 2 — Standard: research, routine discussion, slice completion
  // complete-slice can carry large inlined context; avoid routing it to the
  // cheapest "light" model by default (#4520).
  "complete-slice": "standard",
  "discuss-milestone": "standard",
  "discuss-slice": "standard",
  "research-milestone": "standard",
  "research-slice": "standard",

  // Tier 3 — Heavy: planning, execution, replanning (requires deep reasoning)
  // Planning is heavy so it uses the best configured model (e.g. Opus) and is
  // not downgraded by dynamic routing when a capable model is configured.
  "plan-milestone": "heavy",
  "plan-slice": "heavy",
  "execute-task": "standard",   // default standard, upgraded by metadata
  "replan-slice": "heavy",
  "reassess-roadmap": "heavy",
};

// ─── Public API ──────────────────────────────────────────────────────────────

/**
 * Classify unit complexity to determine which model tier to use.
 *
 * @param unitType    The type of unit being dispatched
 * @param unitId      The unit ID (e.g. "M001/S01/T01")
 * @param _basePath   Project base path. Not read: plans come from the open database (ADR-046)
 * @param budgetPct   Current budget usage as fraction (0.0-1.0+), or undefined if no budget
 * @param metadata    Optional pre-parsed task metadata
 */
export function classifyUnitComplexity(
  unitType: string,
  unitId: string,
  _basePath: string,
  budgetPct?: number,
  metadata?: TaskMetadata,
): ClassificationResult {
  // Hook units default to light
  if (unitType.startsWith("hook/")) {
    const result: ClassificationResult = { tier: "light", reason: "hook unit", downgraded: false, taskMetadata: undefined };
    return applyBudgetPressure(result, budgetPct);
  }

  // Start with the default tier for this unit type
  let tier = UNIT_TYPE_TIERS[unitType] ?? "standard";
  let reason = `unit type: ${unitType}`;
  let taskMeta: TaskMetadata | undefined;

  // For execute-task, analyze task metadata for complexity signals
  if (unitType === "execute-task") {
    // Extract metadata once and reuse throughout to avoid double-extraction
    taskMeta = metadata ?? extractTaskMetadata(unitId);
    const taskAnalysis = analyzeTaskComplexity(taskMeta);
    tier = taskAnalysis.tier;
    reason = taskAnalysis.reason;
  }

  // For plan-slice, check if the slice has many tasks (complex planning)
  if (unitType === "plan-slice" || unitType === "plan-milestone") {
    const planAnalysis = analyzePlanComplexity(unitId);
    if (planAnalysis) {
      tier = planAnalysis.tier;
      reason = planAnalysis.reason;
    }
  }

  // Adaptive learning: check if history suggests bumping the tier
  // Use already-extracted taskMeta.tags if available to avoid double-extraction
  const tags = taskMeta?.tags ?? metadata?.tags;
  const adaptiveAdjustment = getAdaptiveTierAdjustment(unitType, tier, tags);
  if (adaptiveAdjustment && tierOrdinal(adaptiveAdjustment) > tierOrdinal(tier)) {
    reason = `${reason} (adaptive: high failure rate at ${tier})`;
    tier = adaptiveAdjustment;
  }

  const result: ClassificationResult = { tier, reason, downgraded: false, taskMetadata: taskMeta };
  return applyBudgetPressure(result, budgetPct);
}

/**
 * Get a short label for the tier (for dashboard display).
 */
export function tierLabel(tier: ComplexityTier): string {
  switch (tier) {
    case "light": return "L";
    case "standard": return "S";
    case "heavy": return "H";
  }
}

/**
 * Get the tier ordering value (for comparison).
 */
export function tierOrdinal(tier: ComplexityTier): number {
  switch (tier) {
    case "light": return 0;
    case "standard": return 1;
    case "heavy": return 2;
  }
}

// ─── Task Complexity Analysis ────────────────────────────────────────────────

interface TaskAnalysis {
  tier: ComplexityTier;
  reason: string;
}

/** A docs, config or rename task that touches more files than this is not simple. */
const MAX_SIMPLE_TASK_FILES = 3;

function hasSimpleTaskTag(tags: string[] | undefined): boolean {
  return tags?.some(t => /^(docs?|readme|comment|config|typo|rename)$/i.test(t)) ?? false;
}

/**
 * True for docs, config or rename work that the classifier puts in the light
 * tier. Capability scoring uses it, so both make the same judgement.
 */
export function isSimpleTask(meta: TaskMetadata): boolean {
  return hasSimpleTaskTag(meta.tags) && analyzeTaskComplexity(meta).tier === "light";
}

function analyzeTaskComplexity(meta: TaskMetadata): TaskAnalysis {
  // Heavy signals
  if (meta.dependencyCount && meta.dependencyCount >= 3) {
    return { tier: "heavy", reason: `${meta.dependencyCount} dependencies` };
  }
  if (meta.fileCount && meta.fileCount >= 6) {
    return { tier: "heavy", reason: `${meta.fileCount} files to modify` };
  }
  if (meta.estimatedLines && meta.estimatedLines >= 500) {
    return { tier: "heavy", reason: `~${meta.estimatedLines} lines estimated` };
  }

  // Heavy signals from complexity keywords (Phase 4)
  if (meta.complexityKeywords && meta.complexityKeywords.length >= 2) {
    return { tier: "heavy", reason: `complex: ${meta.complexityKeywords.join(", ")}` };
  }
  if (meta.codeBlockCount && meta.codeBlockCount >= 5) {
    return { tier: "heavy", reason: `${meta.codeBlockCount} code blocks in plan` };
  }

  // Standard signals from single complexity keyword
  if (meta.complexityKeywords && meta.complexityKeywords.length === 1) {
    return { tier: "standard", reason: `${meta.complexityKeywords[0]} task` };
  }

  // Light signals (simple tasks). A task that names no files has an unknown
  // size, and refactoring or test work is not simple, whatever it touches.
  const refactorsOrTests = meta.tags?.some(t => /^(refactor|test)$/i.test(t));
  if (meta.fileCount !== undefined && !meta.isNewFile && !refactorsOrTests) {
    if (hasSimpleTaskTag(meta.tags) && meta.fileCount <= MAX_SIMPLE_TASK_FILES) {
      return { tier: "light", reason: `simple task: ${meta.tags?.join(", ")}` };
    }
    if (meta.fileCount <= 1) {
      return { tier: "light", reason: "single file modification" };
    }
  }

  // Standard by default
  return { tier: "standard", reason: "standard execution task" };
}

function analyzePlanComplexity(unitId: string): TaskAnalysis | null {
  // Check if this is a milestone-level plan (more complex) vs single slice
  const { milestone: mid, slice: sid } = parseUnitId(unitId);
  if (!sid) {
    // Milestone-level planning is always heavy — requires full context and best model
    return { tier: "heavy", reason: "milestone-level planning" };
  }

  // For slice planning, use the saved research to gauge complexity
  try {
    const research = getScopedArtifact(mid, sid, null, "RESEARCH")?.full_content;
    const lineCount = research?.split("\n").length ?? 0;
    if (lineCount > 200) {
      return { tier: "heavy", reason: `complex slice: ${lineCount}-line research` };
    }
  } catch {
    // Non-fatal
  }

  return null; // Use default tier
}

/** Remove inline code and file paths: `src/auth/index.ts` says nothing about how hard a task is. */
function stripCodeAndPaths(text: string): string {
  return text
    .replace(/`[^`\n]*`/g, " ")
    .replace(/\S*[\\/]\S*/g, " ")
    .replace(/\b[\w-]+\.[a-z]\w{0,4}\b/gi, " ");
}

/**
 * Files that a plan says the task changes: "Files:" lines, bullets nested under
 * an empty "Files:" line, `<files>` elements and "## Expected Output" bullets.
 */
function filesFromPlanText(planText: string): string[] {
  const inlineLists = [
    ...planText.matchAll(/^[ \t]*(?:[-*][ \t]*)?(?:\*\*)?files?(?:\*\*)?[ \t]*:(?:\*\*)?(.*)$/gim),
    ...planText.matchAll(/<files>([\s\S]*?)<\/files>/gi),
  ].flatMap(([, list]) => list!.split(/\r?\n/));
  const bullets = [
    ...planText.matchAll(/^([ \t]*)(?:[-*]([ \t]+))?(?:\*\*)?files?(?:\*\*)?[ \t]*:(?:\*\*)?(?<list>(?:\s*\n\1\2[ \t]*[-*][ \t].*)+)/gim),
    ...planText.matchAll(/^##[ \t]+Expected Output[ \t]*$(?<list>[\s\S]*?)(?=^#{1,2}[ \t]|(?![\s\S]))/gim),
  ].flatMap(match => match.groups!.list!.match(/^[ \t]*[-*][ \t].*$/gm) ?? []);
  return [...inlineLists, ...bullets].map(entry => entry.replace(/^\s*[-*]\s+/, ""));
}

/** A word with a slash or a dot, or a well-known name that has neither. */
const KNOWN_FILE_NAME = "(?:Dockerfile|Makefile|Gemfile|Rakefile|Procfile|Justfile|Jenkinsfile|Vagrantfile|README|LICENSE|CHANGELOG|CODEOWNERS)";
const FILE_NAME_RE = new RegExp(`[\\\\/]|\\.\\w|^${KNOWN_FILE_NAME}$`, "i");

/** The path at the start of an entry without backticks, up to its dash, colon or bracket note. */
const PLAIN_PATH_RE = new RegExp(
  `^([^\`]*?\\.[a-z]\\w*|(?:[^\`]*[\\\\/])?${KNOWN_FILE_NAME}|[^\\s\`]*[\\\\/][^\\s\`]*)(?=\\s+[—–-]\\s|\\s+\\(|:\\s|\\.?\\s*$)`, "i",
);

function isFileName(name: string): boolean {
  // The shared check rejects "n/a" and URLs, but also every path with a space.
  return FILE_NAME_RE.test(name) && (/\s/.test(name) || shouldValidatePlanningPathReference(name));
}

function plainPath(entry: string): string | undefined {
  const path = PLAIN_PATH_RE.exec(entry.trim())?.[1];
  return path && isFileName(path) ? path : undefined;
}

/** Names in backticks are complete paths, spaces and all. */
function quotedPaths(text: string): string[] {
  return [...text.matchAll(/`([^`]+)`/g)].map(match => match[1]!.trim()).filter(isFileName);
}

/** The task's own lists name one file per entry. */
function pathFromListEntry(entry: string): string[] {
  return [plainPath(entry) ?? quotedPaths(entry)[0] ?? []].flat();
}

function pathFromFilesEntry(entry: string): string[] {
  const path = entry.trim();
  return PLAIN_PATH_RE.test(path) || path.includes("`") ? pathFromListEntry(path) : [path].filter(isFileName);
}

/** An entry in a plan can name several files. Names in a note after a path are not counted. */
function pathsFromPlanEntry(entry: string): string[] {
  // Set the quoted names aside, so that only separators between names split the entry.
  const quoted: string[] = [];
  return entry
    .replace(/`([^`]+)`/g, (name) => `\`${quoted.push(name) - 1}\``)
    .replace(/\s\([^()]*\)/g, " ")
    .split(/[,;]/)
    .flatMap(part => part.replace(/(`\d+`)(?:\s+[—–-]|:)\s.*/, "$1").split(/\sand\s/))
    .flatMap(part => part.includes("`")
      ? quotedPaths(part.replace(/`(\d+)`/g, (_, index) => quoted[Number(index)]!))
      : plainPath(part) ?? []);
}

function countFiles(paths: string[]): number | undefined {
  return new Set(paths.map(path => posix.normalize(path.replace(/\\/g, "/")))).size || undefined;
}

/**
 * Extract task metadata from the task saved in the database. The PLAN file
 * under `.gsd/` is a projection and is not read (ADR-046). Without a database
 * or a task row there is no metadata, and the task gets the default tier.
 */
export function extractTaskMetadata(unitId: string): TaskMetadata {
  const meta: TaskMetadata = {};
  const { milestone: mid, slice: sid, task: tid } = parseUnitId(unitId);
  if (!mid || !sid || !tid) return meta;

  try {
    const task = getTask(mid, sid, tid);
    if (!task) return meta;
    // Same precedence as the execute-task prompt: the row, then its artifact,
    // then the section of the task in the slice plan.
    const savedPlan = task.full_plan_md.trim()
      || getScopedArtifact(mid, sid, tid, "PLAN")?.full_content
      || extractInlineTaskPlan(getScopedArtifact(mid, sid, null, "PLAN")?.full_content ?? "", tid)
      || "";
    // Code examples say nothing about the size of the task or how hard it is.
    const description = splitFencedCode(task.description);
    const plan = splitFencedCode(splitFrontmatter(savedPlan)[1]);
    const planText = `${description.text}\n${plan.text}`;

    // The task's own lists are structured. Read names from Markdown only without them.
    meta.fileCount = countFiles([
      ...task.files.flatMap(pathFromFilesEntry),
      ...task.expected_output.flatMap(pathFromListEntry),
    ])
      ?? countFiles(filesFromPlanText(planText).flatMap(pathsFromPlanEntry));

    // The title says what kind of work the task is. A description mentions
    // config, docs or tests in passing, so it does not set a tag.
    const title = stripCodeAndPaths(task.title);
    const tags: string[] = [];
    if (/\b(refactor|migration|architect)/i.test(title)) tags.push("refactor");
    if (/\b(tests?|testing|specs?|coverage)\b/i.test(title) || /[._](test|spec)\.|\btest_\w+\.\w|__tests__[\\/]/i.test(task.title)) tags.push("test");
    if (/\b(docs?|documentation|readme|comments?|jsdoc)\b/i.test(title)) tags.push("docs");
    if (/\b(config|env|settings?)\b/i.test(title)) tags.push("config");
    if (/\b(rename|typos?|spelling)\b/i.test(title)) tags.push("rename");
    meta.tags = tags;

    const prose = stripCodeAndPaths(`${task.title}\n${planText}`);
    meta.isNewFile = /\b(creates?|creating|new file|scaffold|bootstrap)\b/i.test(prose);

    const estimates = [...prose.matchAll(/(\d+)\s*lines?\b/gi)].map(match => parseInt(match[1]!, 10));
    if (estimates.length > 0) meta.estimatedLines = Math.max(...estimates);

    // More code blocks mean a more complex implementation. A rendered plan
    // repeats the description, so only one of them is counted.
    meta.codeBlockCount = savedPlan ? plan.blockCount : description.blockCount;

    // Detect complexity keywords that suggest harder tasks
    const complexityKeywords: string[] = [];
    if (/\b(migrations?|migrate|schema change)\b/i.test(prose)) complexityKeywords.push("migration");
    if (/\b(architect(ure)?|design pattern|system design)\b/i.test(prose)) complexityKeywords.push("architecture");
    if (/\b(security|auth|encrypt(ed|ion)?|credentials?|vulnerability)\b/i.test(prose)) complexityKeywords.push("security");
    if (/\b(performance|optimize|cache|index)\b/i.test(prose)) complexityKeywords.push("performance");
    if (/\b(concurrent|concurrency|parallel|race condition|mutex|lock)\b/i.test(prose)) complexityKeywords.push("concurrency");
    if (/\b(backward.?compat\w*|compatibility|breaking change|deprecat\w*)\b/i.test(prose)) complexityKeywords.push("compatibility");
    meta.complexityKeywords = complexityKeywords;
  } catch {
    // Non-fatal — metadata extraction is best-effort
  }

  return meta;
}

// ─── Budget Pressure ─────────────────────────────────────────────────────────

/**
 * Apply budget pressure to a classification result.
 * As budget usage increases, more aggressively downgrade tiers.
 *
 * - <50%:   Normal classification (no change)
 * - 50-75%: Tier 2 → Tier 1 where possible
 * - 75-90%: Only heavy tasks keep configured model
 * - >90%:   Everything except replan-slice gets cheapest model
 */
function applyBudgetPressure(
  result: ClassificationResult,
  budgetPct?: number,
): ClassificationResult {
  if (budgetPct === undefined || budgetPct < 0.5) return result;

  const original = result.tier;

  if (budgetPct >= 0.9) {
    // >90%: almost everything goes to light
    if (result.tier !== "heavy") {
      result.tier = "light";
    } else {
      // Even heavy gets downgraded to standard
      result.tier = "standard";
    }
  } else if (budgetPct >= 0.75) {
    // 75-90%: only heavy stays, everything else goes to light
    if (result.tier === "standard") {
      result.tier = "light";
    }
  } else {
    // 50-75%: standard → light
    if (result.tier === "standard") {
      result.tier = "light";
    }
  }

  if (result.tier !== original) {
    result.downgraded = true;
    result.reason = `${result.reason} (budget pressure: ${Math.round(budgetPct * 100)}%)`;
  }

  return result;
}
