// GSD Extension — Core Type Definitions
// Types consumed by state derivation, file parsing, and status display.
// Pure interfaces — no logic, no runtime dependencies.

// Type-only import (erased at compile time — no runtime dependency): sibling
// single-model fields share the phase-bucket object form so they honor
// `fallbacks[]` (#1229).
import type { GSDPhaseModelConfig } from "./preferences-types.js";

// ─── Enums & Literal Unions ────────────────────────────────────────────────

export type RiskLevel = "low" | "medium" | "high";
export type Phase =
  | "pre-planning"
  | "needs-discussion"
  | "discussing"
  | "researching"
  | "planning"
  | "refining"
  | "evaluating-gates"
  | "executing"
  | "verifying"
  | "summarizing"
  | "advancing"
  | "validating-milestone"
  | "completing-milestone"
  | "replanning-slice"
  | "escalating-task"
  | "complete"
  | "paused"
  | "blocked";

// ─── Roadmap (Milestone-level) ─────────────────────────────────────────────

export interface RoadmapSliceEntry {
  id: string; // e.g. "S01"
  title: string; // e.g. "Types + File I/O + Git Operations"
  risk: RiskLevel;
  depends: string[]; // e.g. ["S01", "S02"]
  done: boolean;
  demo: string; // the "After this:" sentence
  isSketch?: boolean; // ADR-011: true when the roadmap shows the `[sketch]` badge
}

export interface BoundaryMapEntry {
  fromSlice: string; // e.g. "S01"
  toSlice: string; // e.g. "S02" or "terminal"
  produces: string; // raw text block of what this slice produces
  consumes: string; // raw text block of what it consumes (or "nothing")
}

export interface Roadmap {
  title: string; // e.g. "M001: GSD Extension — Hierarchical Planning with Auto Mode"
  vision: string;
  successCriteria: string[];
  slices: RoadmapSliceEntry[];
  boundaryMap: BoundaryMapEntry[];
}

// ─── Slice Plan ────────────────────────────────────────────────────────────

export interface TaskPlanEntry {
  id: string; // e.g. "T01"
  title: string; // e.g. "Core Type Definitions"
  description: string;
  done: boolean;
  estimate: string; // e.g. "30m", "2h" — informational only
  files?: string[]; // e.g. ["types.ts", "files.ts"] — extracted from "- Files:" subline
  verify?: string; // e.g. "run tests" — extracted from "- Verify:" subline
}

export interface TaskPlanFrontmatter {
  estimated_steps?: number; // optional scope estimate for plan quality validator
  estimated_files?: number; // optional file-count estimate for scope warning heuristics
  skills_used: string[]; // installed skill slugs/names to hand off to execute-task prompts
}

export interface TaskPlanFile {
  frontmatter: TaskPlanFrontmatter;
}

// ─── Verification Gate ─────────────────────────────────────────────────────

/** Result of a single verification command execution */
/**
 * The recorded `gsd_exec` run a reused verification check stands on (#2982):
 * ADR-046 provenance naming the host fact instead of a fresh spawn.
 */
export interface VerificationCheckReusedRun {
  /** exec_runs.id of the run that was reused. */
  runId: string;
  /** When that run started (ISO). */
  startedAt: string;
  /** How long that run took. */
  durationMs: number;
  /** Hash of the run's persisted output files. */
  outputHash: string;
}

/** Result of a single verification command execution */
export interface VerificationCheck {
  command: string; // e.g. "npm run lint"
  exitCode: number; // 0 = pass
  stdout: string;
  stderr: string;
  durationMs: number;
  /** Infrastructure/execution faults that prevented the command from producing a requirement verdict. */
  failureClass?: "timeout" | "command-not-found" | "shell-parse" | "interpreter-path";
  /** Set when the check is a reused exec run instead of a fresh spawn (#2982). */
  reusedRun?: VerificationCheckReusedRun;
}

/** A runtime error captured from bg-shell processes or browser console */
export interface RuntimeError {
  source: "bg-shell" | "browser";
  severity: "crash" | "error" | "warning";
  message: string;
  blocking: boolean;
}

/** A dependency vulnerability warning from npm audit */
export interface AuditWarning {
  name: string;
  severity: "low" | "moderate" | "high" | "critical";
  title: string;
  url: string;
  fixAvailable: boolean;
}

/** Aggregate result from the verification gate */
export interface VerificationResult {
  passed: boolean; // true if all checks passed (or no checks discovered)
  checks: VerificationCheck[]; // per-command results
  discoverySource: "preference" | "task-plan" | "task-plan-prose" | "task-plan-unsafe" | "package-json" | "python-project" | "node-test-file" | "none";
  timestamp: number; // Date.now() at gate start
  runtimeErrors?: RuntimeError[]; // optional — populated by captureRuntimeErrors()
  auditWarnings?: AuditWarning[]; // optional — populated by runDependencyAudit()
}

export interface SlicePlan {
  id: string; // e.g. "S01"
  title: string; // from the H1
  goal: string;
  demo: string;
  mustHaves: string[]; // top-level must-have bullet points
  tasks: TaskPlanEntry[];
  filesLikelyTouched: string[];
}

// ─── Summary (Task & Slice level) ──────────────────────────────────────────

export interface SummaryRequires {
  slice: string;
  provides: string;
}

export interface SummaryFrontmatter {
  id: string;
  parent: string;
  milestone: string;
  provides: string[];
  requires: SummaryRequires[];
  affects: string[];
  key_files: string[];
  key_decisions: string[];
  patterns_established: string[];
  drill_down_paths: string[];
  observability_surfaces: string[];
  duration: string;
  verification_result: string;
  completed_at: string;
  blocker_discovered: boolean;
}

export interface FileModified {
  path: string;
  description: string;
}

export interface Summary {
  frontmatter: SummaryFrontmatter;
  title: string;
  oneLiner: string;
  whatHappened: string;
  deviations: string;
  filesModified: FileModified[];
  followUps: string;
  knownLimitations: string;
}

// ─── Secrets Manifest ──────────────────────────────────────────────────────

export type SecretsManifestEntryStatus = "pending" | "collected" | "skipped";

export interface SecretsManifestEntry {
  key: string; // e.g. "OPENAI_API_KEY"
  service: string; // e.g. "OpenAI"
  dashboardUrl: string; // e.g. "https://platform.openai.com/api-keys" — empty if unknown
  guidance: string[]; // numbered setup steps
  formatHint: string; // e.g. "starts with sk-" — empty if unknown
  status: SecretsManifestEntryStatus;
  destination: string; // e.g. "dotenv", "vercel", "convex"
}

export interface SecretsManifest {
  milestone: string; // e.g. "M001"
  generatedAt: string; // ISO 8601 timestamp
  entries: SecretsManifestEntry[];
}

export interface ManifestStatus {
  pending: string[]; // manifest status = pending AND not in env
  collected: string[]; // manifest status = collected AND not in env
  skipped: string[]; // manifest status = skipped
  existing: string[]; // key present in .env or process.env (regardless of manifest status)
}

// ─── GSD State (Derived Dashboard) ────────────────────────────────────────

export interface ActiveRef {
  id: string;
  title: string;
}

export interface MilestoneRegistryEntry {
  id: string;
  title: string;
  status: "complete" | "active" | "pending" | "parked";
  /** Milestone IDs that must be complete before this milestone becomes active. Populated from CONTEXT.md YAML frontmatter. */
  dependsOn?: string[];
}

export interface RequirementCounts {
  active: number;
  validated: number;
  deferred: number;
  outOfScope: number;
  blocked: number;
  total: number;
}

export interface GSDState {
  activeMilestone: ActiveRef | null;
  activeSlice: ActiveRef | null;
  activeTask: ActiveRef | null;
  phase: Phase;
  recentDecisions: string[];
  blockers: string[];
  nextAction: string;
  activeWorkspace?: string;
  registry: MilestoneRegistryEntry[];
  requirements?: RequirementCounts;
  progress?: {
    milestones: { done: number; total: number };
    slices?: { done: number; total: number };
    tasks?: { done: number; total: number };
  };
  /** When phase=complete, holds the last completed milestone (instead of activeMilestone). */
  lastCompletedMilestone?: ActiveRef | null;
}

// ─── GSD Ecosystem Extension API Types ────────────────────────────────────
// Pure data type — no runtime deps. The GSDExtensionAPI interface itself
// lives in ecosystem/gsd-extension-api.ts (it imports from pi).

export interface GSDActiveUnit {
  milestoneId: string;
  milestoneTitle: string;
  sliceId: string;
  sliceTitle: string;
  taskId: string;
  taskTitle: string;
}

// ─── Post-Unit Hook Types ─────────────────────────────────────────────────

export type PostUnitHookCriticality = "advisory" | "blocking";

export type PostUnitHookOutcomeVerdict =
  | "pass"
  | "advisory"
  | "needs-rework"
  | "needs-remediation"
  | "needs-attention";

export type PostUnitHookOnBlockAction =
  | "retry-unit"
  | "retry-task"
  | "queue-task"
  | "queue-slice"
  | "pause";

export interface PostUnitHookOnBlockConfig {
  /** Routing action for blocking hook findings. */
  action: PostUnitHookOnBlockAction;
  /** Optional artifact used by compatibility retry routing. */
  artifact?: string;
}

export interface PostUnitHookConfig {
  /** Unique hook identifier — used in idempotency keys and logging. */
  name: string;
  /** Unit types that trigger this hook (e.g., ["execute-task"]). */
  after: string[];
  /** Prompt sent to the LLM session. Supports {milestoneId}, {sliceId}, {taskId} substitutions. */
  prompt: string;
  /** Max times this hook can fire for the same trigger unit. Default 1, max 10. */
  max_cycles?: number;
  /**
   * Model override for hook sessions. Accepts a bare model ID or the extended
   * `{ model, provider?, fallbacks? }` object form so a transient trip of the
   * primary provider falls back to the next entry instead of hard-failing the
   * hook (#1229).
   */
  model?: string | GSDPhaseModelConfig;
  /** Expected output file name (relative to task/slice dir). Used for idempotency — skip if exists. */
  artifact?: string;
  /** Whether the hook is advisory or blocks unit advancement. Default advisory. */
  criticality?: PostUnitHookCriticality;
  /** If this file is produced instead of artifact, re-run the trigger unit then re-run hooks. */
  retry_on?: string;
  /** Optional routing for blocking findings. */
  on_block?: PostUnitHookOnBlockConfig;
  /** Agent definition file to use. */
  agent?: string;
  /** Set false to disable without removing config. Default true. */
  enabled?: boolean;
}

export interface HookExecutionState {
  /** Hook name. */
  hookName: string;
  /** The unit type that triggered this hook. */
  triggerUnitType: string;
  /** The unit ID that triggered this hook. */
  triggerUnitId: string;
  /** Current cycle (1-based). */
  cycle: number;
  /** Whether the hook completed with a retry signal (retry_on artifact found). */
  pendingRetry: boolean;
  /** Canonical operation that completed an execute-task trigger. */
  completionOperationId?: string;
  /** Legacy completion timestamp when no canonical lifecycle row exists. */
  legacyCompletedAt?: string;
}

export interface HookDispatchResult {
  /** Hook name for display. */
  hookName: string;
  /** The prompt to send. */
  prompt: string;
  /** Model override, if configured. */
  model?: string;
  /** Synthetic unit type, e.g. "hook/code-review". */
  unitType: string;
  /** The trigger unit's ID, reused for the hook. */
  unitId: string;
}

export interface PostUnitGateBlock {
  /** Blocking hook name. */
  hookName: string;
  /** The unit type that triggered the gate. */
  triggerUnitType: string;
  /** The unit ID that triggered the gate. */
  triggerUnitId: string;
  /** Canonical operation that completed an execute-task trigger. */
  completionOperationId?: string;
  /** Legacy completion timestamp when no canonical lifecycle row exists. */
  legacyCompletedAt?: string;
  /** Gate artifact name, when configured. */
  artifact?: string;
  /** Absolute path to the gate artifact, when known. */
  artifactPath?: string;
  /** Parsed blocking verdict, when present. */
  verdict?: PostUnitHookOutcomeVerdict | "failed";
  /** Configured routing action that caused the pause. */
  action: PostUnitHookOnBlockAction;
  /** Human-readable pause reason. */
  reason: string;
  /** Current hook cycle count. */
  cycle: number;
  /** Configured max cycle count. */
  maxCycles: number;
  /** Optional compatibility retry artifact. */
  retryArtifact?: string;
}

// ─── Budget & Notification Types ──────────────────────────────────────────

export type BudgetEnforcementMode = "warn" | "pause" | "halt";

export type TokenProfile = "budget" | "balanced" | "quality" | "burn-max";

export type InlineLevel = "full" | "standard" | "minimal";

export type ComplexityTier = "light" | "standard" | "heavy";

export interface ClassificationResult {
  tier: ComplexityTier;
  reason: string;
  downgraded: boolean;
  taskMetadata?: TaskMetadata;
}

export interface TaskMetadata {
  fileCount?: number;
  dependencyCount?: number;
  isNewFile?: boolean;
  tags?: string[];
  estimatedLines?: number;
  codeBlockCount?: number;
  complexityKeywords?: string[];
}

export interface PhaseSkipPreferences {
  skip_research?: boolean;
  skip_reassess?: boolean;
  skip_slice_research?: boolean;
  skip_milestone_validation?: boolean;
  reassess_after_slice?: boolean;
  /** When true, auto-mode pauses before each slice for discussion (#789). */
  require_slice_discussion?: boolean;
  /** ADR-011 Phase 2: when true, executors may escalate task-level ambiguity as a database Open Question. */
  mid_execution_escalation?: boolean;
  /** ADR-011 Phase 1: when true, plan S01 in full and S02+ as sketches refined just-in-time. */
  progressive_planning?: boolean;
}

// ─── ADR-011 Phase 2 Escalation ──────────────────────────────────────────

export interface EscalationOption {
  /** Short identifier, e.g. "A", "B". Used as the `choice` value in `/gsd escalate resolve <Sxx/Tyy> <id>`. */
  id: string;
  /** One-line label for the option. */
  label: string;
  /** 1-2 sentence description of the tradeoffs of this option. */
  tradeoffs: string;
}

export interface EscalationArtifact {
  taskId: string;
  sliceId: string;
  milestoneId: string;
  /** The question the executor needs the user to resolve. */
  question: string;
  /** 2-3 options the user can choose between. */
  options: EscalationOption[];
  /** Which option the executor recommends (references `options[].id`). */
  recommendation: string;
  /** Why the executor recommends that option (1-2 sentences). */
  recommendationRationale: string;
  /**
   * When true, the recommendation is recorded as the default path but the
   * loop still pauses until the user explicitly resolves the escalation.
   * When false, auto-mode also pauses until the user resolves via
   * `/gsd escalate resolve`.
   */
  continueWithDefault: boolean;
  createdAt: string;
  /** Populated by `/gsd escalate resolve`. */
  respondedAt?: string;
  /** User's choice — either an option id, "accept" (use recommendation), or "reject-blocker". */
  userChoice?: string;
  /** Optional free-text rationale from the user. */
  userRationale?: string;
}

export interface NotificationPreferences {
  enabled?: boolean; // default true
  local_bell?: boolean; // default false; play a local terminal bell for questions and auto-mode stops
  on_complete?: boolean; // notify on each unit completion
  on_error?: boolean; // notify on errors
  on_budget?: boolean; // notify on budget thresholds
  on_milestone?: boolean; // notify when milestone finishes
  on_attention?: boolean; // notify when manual attention needed
}

// ─── Pre-Dispatch Hook Types ──────────────────────────────────────────────

export interface PreDispatchHookConfig {
  /** Unique hook identifier. */
  name: string;
  /** Unit types this hook intercepts before dispatch (e.g., ["execute-task"]). */
  before: string[];
  /** Action to take: "modify" mutates the prompt, "skip" skips the unit, "replace" swaps it. */
  action: "modify" | "skip" | "replace";
  /** For "modify": text prepended to the unit prompt. Supports {milestoneId}, {sliceId}, {taskId}. */
  prepend?: string;
  /** For "modify": text appended to the unit prompt. Supports {milestoneId}, {sliceId}, {taskId}. */
  append?: string;
  /** For "replace": the replacement prompt. Supports {milestoneId}, {sliceId}, {taskId}. */
  prompt?: string;
  /** For "replace": override the unit type label. */
  unit_type?: string;
  /** For "skip": optional condition file — only skip if this file exists (relative to unit dir). */
  skip_if?: string;
  /** Model override when this hook fires. */
  model?: string;
  /** Set false to disable without removing config. Default true. */
  enabled?: boolean;
}

export interface PreDispatchResult {
  /** What happened: the unit proceeds with modifications, was skipped, or was replaced. */
  action: "proceed" | "skip" | "replace";
  /** Modified/replacement prompt (for "proceed" and "replace"). */
  prompt?: string;
  /** Override unit type (for "replace"). */
  unitType?: string;
  /** Model override. */
  model?: string;
  /** Names of hooks that fired, for logging. */
  firedHooks: string[];
}

// ─── Hook State Persistence Types ─────────────────────────────────────────

export interface PersistedHookState {
  /** Cycle counts keyed as "hookName/triggerUnitType/triggerUnitId". */
  cycleCounts: Record<string, number>;
  /**
   * Cycle keys already granted a one-shot re-dispatch after a lost/interrupted
   * dispatch, so the refund is bounded to one per gate across resumes.
   */
  redispatchedGateKeys?: string[];
  /** In-flight hook, persisted so blocking gates cannot be skipped after resume. */
  activeHook?: HookExecutionState | null;
  /** Remaining hook queue by hook name and trigger unit. */
  hookQueue?: Array<{
    hookName: string;
    triggerUnitType: string;
    triggerUnitId: string;
    forceRun?: boolean;
    completionOperationId?: string;
    legacyCompletedAt?: string;
  }>;
  /** Retry request retained until canonical reopen and orchestration both succeed. */
  retryPending?: boolean;
  retryTrigger?: {
    unitType: string;
    unitId: string;
    retryArtifact?: string;
    completionOperationId?: string;
    legacyCompletedAt?: string;
  } | null;
  /**
   * Blocked gate retained until resume re-arms the hook, so a failed blocking
   * gate cannot be bypassed by pausing and resuming (#2194).
   */
  gateBlockPending?: PostUnitGateBlock | null;
  /**
   * Hooks queued behind the blocked gate, re-queued on resume so later gates
   * are not skipped once the blocked gate resolves (#2194).
   */
  gateBlockQueue?: Array<{
    hookName: string;
    triggerUnitType: string;
    triggerUnitId: string;
    forceRun?: boolean;
    completionOperationId?: string;
    legacyCompletedAt?: string;
  }>;
  /** Timestamp of last state save. */
  savedAt: string;
}

export interface HookStatusEntry {
  /** Hook name. */
  name: string;
  /** Hook type: "post" or "pre". */
  type: "post" | "pre";
  /** Whether hook is enabled. */
  enabled: boolean;
  /** What unit types it targets. */
  targets: string[];
  /** Whether this post-unit hook is advisory or blocking. */
  criticality?: PostUnitHookCriticality;
  /** Current cycle counts for active triggers. */
  activeCycles: Record<string, number>;
}

// ─── Database Types (Decisions & Requirements) ────────────────────────────

export type DecisionMadeBy = "human" | "agent" | "collaborative";

/** One row of workflow_decision_statement_impacts (written by decision.save). */
export interface DecisionStatementImpact {
  decision_id: string; // D### of the statement decision that declares the impact
  impact_ordinal: number; // 1-based position within the saving call
  impact_kind: "revalidates" | "supersedes" | "blocks";
  milestone_id: string | null;
  slice_id: string | null;
  task_id: string | null;
  target_scope: string | null; // free scope text; for supersedes the D### amended
  payload: string;
}

export interface Decision {
  seq: number; // auto-increment primary key
  id: string; // e.g. "D001"
  when_context: string; // when/context of the decision
  scope: string; // scope (milestone, slice, global, etc.)
  decision: string; // what was decided
  choice: string; // the specific choice made
  rationale: string; // why this choice
  revisable: string; // whether/when revisable
  made_by: DecisionMadeBy; // who made the decision: human, agent, or collaborative
  source?: string; // ADR-011 P2: origin — "discussion" (default) | "planning" | "escalation"
  superseded_by: string | null; // ID of superseding decision, or null
  /** D### this decision amends, derived from the stored supersede — never from file text. */
  amends?: string | null;
  /** Statement impacts of this decision, when read through the decision tools. */
  impacts?: DecisionStatementImpact[];
}

export interface Requirement {
  id: string; // e.g. "R001"
  class: string; // requirement class (functional, non-functional, etc.)
  status: string; // active, validated, deferred, etc.
  description: string; // short description
  why: string; // rationale
  source: string; // origin (milestone, user, etc.)
  primary_owner: string; // owning slice/milestone
  supporting_slices: string; // other slices that touch this
  validation: string; // how to validate
  notes: string; // additional notes
  full_content: string; // full requirement text
  superseded_by: string | null; // ID of superseding requirement, or null
}

// ─── Parallel Orchestration Types ────────────────────────────────────────

export type ContextSelectionMode = "full" | "smart";

export type MergeStrategy = "per-slice" | "per-milestone";
export type AutoMergeMode = "auto" | "confirm" | "manual";

export interface ParallelConfig {
  enabled: boolean;
  max_workers: number;
  budget_ceiling?: number;
  merge_strategy: MergeStrategy;
  auto_merge: AutoMergeMode;
  /** Optional model override for parallel milestone workers (e.g. "claude-haiku-5-5"). */
  worker_model?: string;
}

// ─── Reactive Task Execution Types ───────────────────────────────────────

/** IO signature extracted from a single task plan's Inputs/Expected Output sections. */
export interface TaskIO {
  id: string;        // e.g. "T01"
  title: string;
  inputFiles: string[];
  outputFiles: string[];
  done: boolean;
}

/** A task node with derived dependency edges from input/output intersection. */
export interface DerivedTaskNode extends TaskIO {
  /** IDs of tasks whose outputFiles overlap with this task's inputFiles. */
  dependsOn: string[];
}

/** Configuration for reactive (graph-derived parallel) task execution within a slice. */
export interface ReactiveExecutionConfig {
  enabled: boolean;
  /** Maximum number of tasks to dispatch in parallel. Clamped to 1–8. */
  max_parallel: number;
  /** Isolation mode for parallel tasks within a slice. Currently only "same-tree" is supported. */
  isolation_mode: "same-tree";
  /**
   * Optional model override for subagents spawned during parallel execution.
   * Accepts a bare model ID or the extended `{ model, provider?, fallbacks? }`
   * object form for parity with phase buckets (#1229).
   */
  subagent_model?: string | GSDPhaseModelConfig;
}

export interface BrowserFlowResult {
  url: string;
  passed: boolean;
  checksTotal: number;
  checksPassed: number;
  duration: number;
}

// ─── Complete Task Params (gsd_complete_task tool input) ─────────────────

export interface CompleteTaskParams {
  taskId: string;
  sliceId: string;
  milestoneId: string;
  oneLiner: string;
  narrative: string;
  verification: string;
  /** @optional — defaults to [] when omitted by models with limited tool-calling */
  keyFiles?: string[];
  /** @optional — defaults to [] when omitted by models with limited tool-calling */
  keyDecisions?: string[];
  /** @optional — defaults to "None." when omitted */
  deviations?: string;
  /** @optional — defaults to "None." when omitted */
  knownIssues?: string;
  /** @optional — defaults to false when omitted */
  blockerDiscovered?: boolean;
  /**
   * ADR-011 Phase 2 — optional escalation payload. When populated, the executor
   * is asking the user to resolve an ambiguity. If `continueWithDefault: true`
   * the task still completes (using the recommendation) but an artifact is
   * written for later user review. If false, auto-mode pauses.
   * @optional
   */
  escalation?: {
    question: string;
    options: EscalationOption[];
    recommendation: string;
    recommendationRationale: string;
    continueWithDefault: boolean;
  };
  /** @optional — defaults to [] when omitted by models with limited tool-calling */
  verificationEvidence?: Array<{
    command: string;
    exitCode: number;
    verdict: string;
    durationMs: number;
  }>;
  /**
   * Resolution evidence for structured rework findings linked to this task.
   * All blocking findings must be resolved before completion is accepted.
   * @optional
   */
  reworkResolution?: Array<{
    findingId: string;
    status: "resolved" | "deferred-with-override";
    evidence: string;
    decisionRef?: string;
  }>;
  /**
   * Q5 failure-modes section content (what breaks when dependencies fail).
   * Populated → `pass`; omitted/empty → `omitted`.
   * @optional
   */
  failureModes?: string;
  /**
   * Q6 load-profile section content (10x breakpoint + protection).
   * Populated → `pass`; omitted/empty → `omitted`.
   * @optional
   */
  loadProfile?: string;
  /**
   * Q7 negative-tests section content (malformed inputs, error paths,
   * boundaries). Populated → `pass`; omitted/empty → `omitted`.
   * @optional
   */
  negativeTests?: string;
  /** Optional caller-provided identity for audit trail */
  actorName?: string;
  /** Optional caller-provided reason this action was triggered */
  triggerReason?: string;
}

// ─── Complete Slice Params (gsd_complete_slice tool input) ───────────────

export interface CompleteSliceParams {
  sliceId: string;
  milestoneId: string;
  sliceTitle: string;
  oneLiner: string;
  narrative: string;
  /** @optional — if omitted, verification section is left blank in summary */
  verification?: string;
  uatContent: string;
  /** @optional — defaults to [] when omitted by models with limited tool-calling */
  keyFiles?: string[];
  /** @optional — defaults to [] when omitted */
  keyDecisions?: string[];
  /** @optional — defaults to [] when omitted */
  patternsEstablished?: string[];
  /** @optional — defaults to [] when omitted */
  observabilitySurfaces?: string[];
  /** @optional — defaults to "None." when omitted */
  deviations?: string;
  /** @optional — defaults to "None." when omitted */
  knownLimitations?: string;
  /** @optional — defaults to "None." when omitted */
  followUps?: string;
  /** @optional — defaults to [] when omitted */
  requirementsAdvanced?: Array<{ id: string; how: string }>;
  /** @optional — defaults to [] when omitted */
  requirementsValidated?: Array<{ id: string; proof: string }>;
  /** @optional — defaults to [] when omitted */
  requirementsSurfaced?: string[];
  /** @optional — defaults to [] when omitted */
  requirementsInvalidated?: Array<{ id: string; what: string }>;
  /** @optional — defaults to [] when omitted */
  filesModified?: Array<{ path: string; description: string }>;
  /** @optional — defaults to [] when omitted */
  provides?: string[];
  /** @optional — defaults to [] when omitted */
  requires?: Array<{ slice: string; provides: string }>;
  /** @optional — defaults to [] when omitted */
  affects?: string[];
  /** @optional — defaults to [] when omitted */
  drillDownPaths?: string[];
  /**
   * Q8 operational readiness section content (health signal, failure signal,
   * recovery, monitoring gaps). When populated, the complete-slice handler
   * records Q8 as `pass`; when omitted or empty, Q8 is recorded as `omitted`.
   * See gate-registry.ts.
   * @optional
   */
  operationalReadiness?: string;
  /** Optional caller-provided identity for audit trail */
  actorName?: string;
  /** Optional caller-provided reason this action was triggered */
  triggerReason?: string;
}

// ─── Quality Gates ───────────────────────────────────────────────────────

export type GateId = "Q3" | "Q4" | "Q5" | "Q6" | "Q7" | "Q8" | "MV01" | "MV02" | "MV03" | "MV04";
export type GateScope = "slice" | "task" | "milestone";
export type GateStatus = "pending" | "complete";
export type GateVerdict = "pass" | "flag" | "omitted";

export interface GateRow {
  milestone_id: string;
  slice_id: string;
  gate_id: GateId;
  scope: GateScope;
  task_id: string;
  status: GateStatus;
  verdict: GateVerdict | null;
  rationale: string;
  findings: string;
  evaluated_at: string | null;
}

/** Configuration for parallel quality gate evaluation during slice planning. */
export interface GateEvaluationConfig {
  enabled: boolean;
  /** Which slice-scoped gates to evaluate in parallel. Default: ['Q3', 'Q4']. */
  slice_gates?: string[];
  /** Whether to evaluate task-level gates (Q5/Q6/Q7) via reactive-execute. Default: true when enabled. */
  task_gates?: boolean;
}
