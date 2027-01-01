/**
 * Type definitions, constants, and configuration shapes for GSD preferences.
 *
 * All interfaces, type aliases, and static lookup tables live here so that
 * both the validation and runtime modules can import them without pulling
 * in filesystem or loading logic.
 */

import type { GitPreferences } from "./git-service.js";
import type {
  PostUnitHookConfig,
  PreDispatchHookConfig,
  BudgetEnforcementMode,
  NotificationPreferences,
  TokenProfile,
  InlineLevel,
  PhaseSkipPreferences,
  ParallelConfig,
  ContextSelectionMode,
  ReactiveExecutionConfig,
  GateEvaluationConfig,
} from "./types.js";
import type { DynamicRoutingConfig, ModelCapabilities } from "./model-router.js";

export interface ContextManagementConfig {
  observation_masking?: boolean;          // default: true
  observation_mask_turns?: number;        // default: 8, range: 1-50
  compaction_threshold_percent?: number;  // default: 0.60, range: 0.5-0.95
  tool_result_max_chars?: number;         // default: 800, range: 200-10000
  /**
   * Superseded context-injection handling. Default: "keep" (#cache-stability):
   * older memory/guided/forensics injection messages stay in the payload, so
   * the provider KV prefix cache stays byte-stable and the whole history is
   * reused. "drop" restores the legacy filter that removes all but the latest
   * injection — saves input tokens but diverges the prefix cache at the first
   * removed injection. Compaction re-roots the history either way.
   */
  superseded_injections?: "keep" | "drop";
}

/**
 * User-tunable thresholds for the tool-call loop guard (#1198). Keeps the two
 * guards separately configurable: the identical-args guard (catches real
 * infinite loops) and the repeated-tool-name cap (catches improvisation loops,
 * more likely to false-positive on legitimate automation). All fields are
 * optional; omitted fields fall back to the built-in defaults so existing
 * installs keep their current behavior. Also overridable via GSD_TOOL_LOOP_*
 * environment variables.
 */
export interface ToolCallLoopGuardConfig {
  /** Master switch for both guards. Default: true. */
  enabled?: boolean;
  /** Identical-args sliding-window guard. */
  identical_args?: {
    enabled?: boolean;                    // default: true
    max_consecutive_calls?: number;       // default: 4, min: 1
  };
  /** Per-tool-name cap, independent of args. */
  repeated_tool?: {
    enabled?: boolean;                    // default: true
    default_cap?: number;                 // default: 6, min: 1
    repeatable_cap?: number;              // default: 15, min: 1
    /** Additional tool names exempt from the per-tool cap (merged with built-in defaults). */
    exempt_tools?: string[];
  };
}

/**
 * How discuss units (discuss-milestone, discuss-slice, discuss-project,
 * discuss-requirements) ask the user questions (#2979).
 */
export type DiscussionQuestionMode = "dialog" | "chat";

export interface DiscussionPreferences {
  /**
   * Question surface for discussion interviews.
   * - "dialog" (default): structured `ask_user_questions` choice dialogs when
   *   the transport supports them.
   * - "chat": plain-text numbered questions answered in the normal chat. The
   *   `ask_user_questions` tool stays allowed (the tool-surface readiness
   *   check still requires it — unlike `GSD_WORKFLOW_MCP_STRUCTURED_QUESTIONS=0`,
   *   which removes the tool and breaks `/gsd discuss`), but discuss prompts
   *   take their plain-text branch and a dispatched slice discussion holds its
   *   picker until the CONTEXT artifact is saved (#2979).
   */
  question_mode?: DiscussionQuestionMode;
}

/**
 * Opt-in tool-output sandboxing for sub-sessions. When enabled, the gsd_exec
 * MCP tool runs scripts in an isolated subprocess and returns only a short
 * digest to the calling agent's context window; capped stdout/stderr persist
 * in the project memory store and can be retrieved by id later.
 *
 * Inspired by mksglu/context-mode (Elastic License 2.0). This is an
 * independent implementation — no upstream code is incorporated.
 */
export interface ContextModeConfig {
  /** Master switch. Default: true (opt-out via `enabled: false`). */
  enabled?: boolean;
  /** Per-invocation timeout in milliseconds. Defaults to verification_timeout_ms. Range: 1_000–3_600_000. */
  exec_timeout_ms?: number;
  /** Cap on persisted stdout bytes per invocation. Default: 1_048_576 (1 MiB). Range: 4_096–16_777_216. */
  exec_stdout_cap_bytes?: number;
  /** Number of trailing stdout characters returned in the digest. Default: 300. Range: 0–4_000. */
  exec_digest_chars?: number;
  /** Environment variables forwarded to sandboxed processes (case-sensitive names). PATH and HOME are always forwarded. */
  exec_env_allowlist?: string[];
}

/**
 * Resolve whether context-mode features (gsd_exec sandbox + compaction
 * snapshot) should be active. Default is ON: missing config or missing
 * `enabled` is treated as true. Only `enabled: false` disables.
 */
export function isContextModeEnabled(prefs: { context_mode?: ContextModeConfig } | null | undefined): boolean {
  return prefs?.context_mode?.enabled !== false;
}

/**
 * Automatic GitHub Copilot live-catalog refresh at GSD session start
 * (GSD-W018). Extends the explicit, user-invoked `/gsd copilot-models sync`
 * (GSD-W014) command — this setting only controls whether a refresh ALSO
 * runs automatically when a GSD session starts (terminal session or the
 * first `@gsd` invocation in an editor chat context).
 */
export type CopilotCatalogRefreshMode = "off" | "if_stale" | "always";

export interface CopilotCatalogPreferences {
  /**
   * - "off" (default): never refresh automatically; explicit
   *   `/gsd copilot-models sync` remains the only trigger.
   * - "if_stale": refresh at most once per session, only when the
   *   account-scoped snapshot is older than `stale_after_ms`.
   * - "always": refresh once for every newly started GSD session.
   */
  refresh_on_session_start?: CopilotCatalogRefreshMode;
  /** Surface a non-blocking notification when the refresh finds catalog changes. Default: true. */
  notify_on_changes?: boolean;
  /** Staleness threshold in ms for "if_stale" mode. Default: 21_600_000 (6h). Range: 60_000–604_800_000 (1min–7d). */
  stale_after_ms?: number;
}
import type { GitHubSyncConfig } from "../github-sync/types.js";

// ─── Workflow Modes ──────────────────────────────────────────────────────────

export type WorkflowMode = "solo" | "team";

/** Default preference values for each workflow mode. */
export const MODE_DEFAULTS: Record<WorkflowMode, Partial<GSDPreferences>> = {
  solo: {
    git: {
      auto_push: true,
      merge_strategy: "squash",
      isolation: "none",
    },
    unique_milestone_ids: false,
  },
  team: {
    git: {
      auto_push: false,
      merge_strategy: "squash",
      isolation: "none",
    },
    unique_milestone_ids: true,
  },
};

/** All recognized top-level keys in GSDPreferences. Used to detect typos / stale config. */
export const KNOWN_PREFERENCE_KEYS = new Set<string>([
  "version",
  "mode",
  "always_use_skills",
  "prefer_skills",
  "avoid_skills",
  "skill_rules",
  "custom_instructions",
  "models",
  "thinking",
  "skill_discovery",
  "skill_staleness_days",
  "auto_supervisor",
  "uat_dispatch",
  "unique_milestone_ids",
  "budget_ceiling",
  "budget_enforcement",
  "context_pause_threshold",
  "notifications",
  "cmux",
  "remote_questions",
  "discussion",
  "git",
  "post_unit_hooks",
  "pre_dispatch_hooks",
  "planning_subagent_registry",
  "planning_subagents",
  "dynamic_routing",
  "disabled_model_providers",
  "uok",
  "token_profile",
  "phases",
  "auto_visualize",
  "auto_report",
  "parallel",
  "verification_commands",
  "verification_auto_fix",
  "verification_max_retries",
  "verification_timeout_ms",
  "verification_reuse_exec_evidence",
  "verification_source_exclude_paths",
  "root_write_leak_ignore_paths",
  "per_unit_cost_cap_usd",
  "unit_cost_spike_multiplier",
  "search_provider",
  "context_selection",
  "widget_mode",
  "reactive_execution",
  "gate_evaluation",
  "github",
  "service_tier",
  "forensics_dedup",
  "show_token_cost",
  "min_request_interval_ms",
  "stale_commit_threshold_minutes",
  "context_management",
  "tool_call_loop_guard",
  "experimental",
  "codebase",
  "slice_parallel",
  "safety_harness",
  "enhanced_verification",
  "enhanced_verification_pre",
  "enhanced_verification_post",
  "enhanced_verification_strict",
  "discuss_preparation",
  "discuss_web_research",
  "discuss_depth",
  "flat_rate_providers",
  "language",
  "context_window_override",
  "context_mode",
  "copilot_catalog",
  "planning_depth",
  "claude_code_mcp",
  "workspace",
  "runtime",
]);

/**
 * Broad union of every recognized unit-type *label* used across the codebase.
 *
 * This intentionally covers more than the manifest-tracked dispatch units in
 * `unit-context-manifest.ts:KNOWN_UNIT_TYPES`. Examples that live here but not
 * in the manifest:
 * - `discuss-slice` — dispatched by `guided-flow.ts` rather than auto-mode;
 *   composer falls through to default behavior via `resolveManifest()` null path.
 * - `worktree-merge` — used as a model-routing case, prompt-template name, and
 *   commit-message label, not as an LLM-dispatched unit.
 *
 * Used by `preferences-validation.ts` to validate user-provided unit-type
 * references in preferences (model overrides, skill rules, etc.) — preferences
 * may legitimately reference any label, including non-dispatched ones.
 *
 * The manifest-strict subset lives in `unit-context-manifest.ts:KNOWN_UNIT_TYPES`
 * and is enforced 1:1 against `UNIT_MANIFESTS` by the parity test in
 * `tests/unit-context-manifest.test.ts`.
 */
export const KNOWN_UNIT_LABELS = [
  "research-milestone", "plan-milestone", "research-slice", "plan-slice", "refine-slice",
  "execute-task", "replan-task", "reactive-execute", "gate-evaluate", "complete-slice", "replan-slice", "reassess-roadmap",
  "run-uat", "complete-milestone", "validate-milestone", "rewrite-docs",
  "discuss-milestone", "discuss-slice", "worktree-merge",
  // Deep planning mode (project-level) units
  "workflow-preferences", "discuss-project", "discuss-requirements",
  "research-project",
] as const;
export type UnitLabel = (typeof KNOWN_UNIT_LABELS)[number];

export const CONFIGURABLE_PLANNING_SUBAGENT_UNITS = [
  "plan-milestone",
  "plan-slice",
] as const;
export type ConfigurablePlanningSubagentUnit = (typeof CONFIGURABLE_PLANNING_SUBAGENT_UNITS)[number];

export interface PlanningSubagentUnitConfig {
  allowed?: string[];
}

export type PlanningSubagentsConfig = Partial<
  Record<ConfigurablePlanningSubagentUnit, PlanningSubagentUnitConfig>
>;

export interface PlanningSubagentRegistryEntry {
  read_only_specialist?: boolean;
}

export type PlanningSubagentRegistryConfig = Record<string, PlanningSubagentRegistryEntry>;


export const SKILL_ACTIONS = new Set(["use", "prefer", "avoid"]);

export interface GSDSkillRule {
  when: string;
  use?: string[];
  prefer?: string[];
  avoid?: string[];
}

/**
 * Reasoning effort levels. Mirrors `ThinkingLevel` in `@gsd/pi-agent-core`;
 * declared locally so preference parsing/validation does not import the agent
 * core package. `xhigh` and `max` are only honored by models whose `thinkingLevelMap`
 * advertises it — unsupported levels are clamped at dispatch (ADR-026).
 */
export type GSDThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/** The nine model-routing phase buckets. */
export const GSD_MODEL_PHASE_KEYS = [
  "research",
  "planning",
  "discuss",
  "execution",
  "execution_simple",
  "completion",
  "validation",
  "subagent",
  "uat",
] as const;
export type GSDModelPhaseKey = (typeof GSD_MODEL_PHASE_KEYS)[number];

/**
 * A `fallbacks[]` entry: either a bare model ID or an object carrying a
 * per-entry reasoning effort so a fallback chain can vary thinking per model
 * (#1270). Plain strings keep the pre-#1270 behavior exactly.
 */
export interface GSDModelFallbackEntry {
  model: string;
  thinking?: GSDThinkingLevel;
}

export type GSDModelFallback = string | GSDModelFallbackEntry;

/** The model ID of a fallback entry, regardless of form. */
export function fallbackModelId(entry: GSDModelFallback): string {
  return typeof entry === "string" ? entry : entry.model;
}

/** The per-entry reasoning effort of a fallback entry, when the object form carries one. */
export function fallbackEntryThinking(entry: GSDModelFallback): GSDThinkingLevel | undefined {
  return typeof entry === "string" ? undefined : entry.thinking;
}

/** Normalize a fallback entry to `{ id, thinking? }` for failover consumers (#1270). */
export function fallbackCandidate(entry: GSDModelFallback): { id: string; thinking?: GSDThinkingLevel } {
  return typeof entry === "string"
    ? { id: entry }
    : entry.thinking
      ? { id: entry.model, thinking: entry.thinking }
      : { id: entry.model };
}

/**
 * Model configuration for a single phase.
 * Supports primary model with optional fallbacks for resilience.
 */
export interface GSDPhaseModelConfig {
  /** Primary model ID (e.g., "claude-opus-4-6") */
  model: string;
  /** Provider name to disambiguate when the same model ID exists across providers (e.g., "bedrock", "anthropic") */
  provider?: string;
  /** Fallback models to try in order if primary fails (e.g., rate limits, credits exhausted). Entries accept a bare model ID or `{ model, thinking? }` (#1270). */
  fallbacks?: GSDModelFallback[];
  /**
   * Reasoning effort for this phase (ADR-026). Travels with the model: an
   * explicit value here bypasses the `execute-task` thinking floor and is
   * capability-clamped to the resolved model at dispatch. Takes precedence
   * over a same-phase entry in the separate `thinking` block.
   */
  thinking?: GSDThinkingLevel;
}

/**
 * Separate per-phase reasoning-effort block (ADR-026). An alternative to
 * inline `models.<phase>.thinking` that lets thinking be pinned without
 * pinning a model. Same nine phase keys as `models`.
 */
export type GSDThinkingConfig = Partial<Record<GSDModelPhaseKey, GSDThinkingLevel>>;

/**
 * Legacy model config -- simple string per phase.
 * Kept for backward compatibility; will be migrated to GSDModelConfigV2 on load.
 */
export interface GSDModelConfig {
  research?: string;
  planning?: string;
  discuss?: string;
  execution?: string;
  execution_simple?: string;
  completion?: string;
  validation?: string;
  subagent?: string;
  uat?: string;
}

/**
 * Extended model config with per-phase fallback support.
 * Each phase can specify a primary model and ordered fallbacks.
 */
export interface GSDModelConfigV2 {
  research?: string | GSDPhaseModelConfig;
  planning?: string | GSDPhaseModelConfig;
  discuss?: string | GSDPhaseModelConfig;
  execution?: string | GSDPhaseModelConfig;
  execution_simple?: string | GSDPhaseModelConfig;
  completion?: string | GSDPhaseModelConfig;
  validation?: string | GSDPhaseModelConfig;
  subagent?: string | GSDPhaseModelConfig;
  uat?: string | GSDPhaseModelConfig;
}

/** Normalized model selection with resolved fallbacks */
export interface ResolvedModelConfig {
  primary: string;
  fallbacks: GSDModelFallback[];
  /**
   * Per-field reasoning level carried from the object model form's `thinking`
   * sub-field (e.g. `{ model, thinking: high }` on `post_unit_hooks[].model`,
   * `auto_supervisor.model`, or `reactive_execution.subagent_model`). Applied at
   * the dispatch site in preference to the session/floor level (#1269).
   */
  thinking?: GSDThinkingLevel;
}

export type SkillDiscoveryMode = "auto" | "suggest" | "off";

export interface AutoSupervisorConfig {
  /**
   * Model ID for the supervisor process. Accepts a bare model ID or the
   * extended `{ model, provider?, fallbacks? }` object form for parity with
   * phase buckets (#1229). Resolution normalizes it to the primary model ID.
   */
  model?: string | GSDPhaseModelConfig;
  soft_timeout_minutes?: number;
  idle_timeout_minutes?: number;
  hard_timeout_minutes?: number;
  /**
   * Dedicated budget for a single in-flight tool call before it is treated as
   * hung. Distinct from `idle_timeout_minutes`: a genuinely stuck tool should
   * be recovered in minutes rather than waiting out the full idle window. A
   * long-but-progressing session is not idle, so it must not share the hung-tool
   * threshold.
   */
  stalled_tool_timeout_minutes?: number;
  /**
   * Session-level idle watchdog (#2373): fire one notification when auto-mode
   * has had no unit in flight for this many minutes. Distinct from
   * `idle_timeout_minutes`, which supervises a unit that is in flight. The
   * watchdog is notification-only — no retry, no repair, no state mutation.
   * `0` (the default) disables it.
   */
  global_idle_timeout_minutes?: number;
}

/**
 * The supervisor config after resolution by `resolveAutoSupervisorConfig`.
 * Identical to {@link AutoSupervisorConfig} except `model` is always the
 * normalized primary model ID string and `modelFallbacks` carries the ordered
 * fallback chain from the object form accepted in preferences (#1229). Entries
 * keep the widened `{ model, thinking? }` object form (#1270).
 */
export type ResolvedAutoSupervisorConfig = Omit<AutoSupervisorConfig, "model"> & {
  model?: string;
  modelFallbacks?: GSDModelFallback[];
};

export interface RemoteQuestionsConfig {
  channel: "slack" | "discord" | "telegram";
  channel_id: string | number;
  timeout_minutes?: number;        // clamped to 1-30
  poll_interval_seconds?: number;  // clamped to 2-30
}

export interface CmuxPreferences {
  enabled?: boolean;
  notifications?: boolean;
  sidebar?: boolean;
  splits?: boolean;
  browser?: boolean;
  vault?: boolean;
  resume?: boolean;
}

export type UokTurnActionMode = "commit" | "snapshot" | "status-only";

export interface UokPreferences {
  enabled?: boolean;
  legacy_fallback?: {
    enabled?: boolean;
  };
  gates?: {
    enabled?: boolean;
  };
  model_policy?: {
    enabled?: boolean;
  };
  execution_graph?: {
    enabled?: boolean;
  };
  gitops?: {
    enabled?: boolean;
    turn_action?: UokTurnActionMode;
    turn_push?: boolean;
  };
  audit_unified?: {
    enabled?: boolean;
  };
  plan_v2?: {
    enabled?: boolean;
  };
}

/**
 * Opt-in experimental features. All features in this block are disabled by
 * default and must be explicitly enabled. They may change or be removed without
 * a deprecation cycle while in experimental status.
 */
export interface ExperimentalPreferences {
  /**
   * Enable RTK (Real-Time Kompression) shell-command compression.
   * RTK wraps shell commands to reduce token usage during command execution.
   * Default: false (opt-in required).
   */
  rtk?: boolean;
}

/** Configuration for the codebase map generator (/gsd codebase). */
export interface CodebaseMapPreferences {
  /** Additional directory/file patterns to exclude (e.g. ["docs/", "fixtures/"]). Merged with built-in defaults. */
  exclude_patterns?: string[];
  /** Max files to include in the map. Default: 500. */
  max_files?: number;
  /** Files-per-directory threshold before collapsing to a summary line. Default: 20. */
  collapse_threshold?: number;
  /**
   * How the map rides each request: "inline" (default) injects the map block into the
   * cached system-prompt prefix; "lazy" replaces the block with a stable pointer line
   * (fetch via /gsd codebase or read .gsd/CODEBASE.md) to shrink the prefix payload.
   * Default: "inline".
   */
  inject?: "inline" | "lazy";
}

/** Per-model MCP server allow/block lists for a single model prefix. */
export interface ClaudeCodeMcpPerModelEntry {
  allowed_servers?: string[];
  blocked_servers?: string[];
}

/** Top-level claude_code_mcp preference: maps model-ID prefixes to server filter lists. */
export interface ClaudeCodeMcpConfig {
  per_model?: Record<string, ClaudeCodeMcpPerModelEntry>;
}


export interface WorkspaceRepositoryPreference {
  /** Child repository path; relative paths resolve from the project root. */
  path: string;
  /** Optional human-oriented role label (for prompts/reporting). */
  role?: string;
  /** Optional default verification commands for this repository. */
  verification?: string[];
  /** Optional per-repository commit execution policy for auto-mode turn commits. */
  commit_policy?: "auto" | "skip";
}

export interface WorkspacePreferences {
  /** Parent-workspace uses one parent .gsd coordinating child repos. */
  mode?: "project" | "parent";
  repositories?: Record<string, WorkspaceRepositoryPreference>;
}

export interface RuntimeContractPreferences {
  /** Contract directory relative to the active project/worktree root. */
  path?: string;
  /** Canonical entry point relative to the contract directory. */
  entry?: string;
}

export interface RuntimePreferences {
  contract?: RuntimeContractPreferences;
}

export interface GSDPreferences {
  version?: number;
  mode?: WorkflowMode;
  always_use_skills?: string[];
  prefer_skills?: string[];
  avoid_skills?: string[];
  skill_rules?: GSDSkillRule[];
  custom_instructions?: string[];
  models?: GSDModelConfig | GSDModelConfigV2;
  /** Per-phase reasoning effort, separate from `models` (ADR-026). */
  thinking?: GSDThinkingConfig;
  skill_discovery?: SkillDiscoveryMode;
  skill_staleness_days?: number;  // Skills unused for N days get deprioritized (#599). 0 = disabled. Default: 60.
  auto_supervisor?: AutoSupervisorConfig;
  uat_dispatch?: boolean;
  unique_milestone_ids?: boolean;
  budget_ceiling?: number;
  budget_enforcement?: BudgetEnforcementMode;
  context_pause_threshold?: number;
  notifications?: NotificationPreferences;
  cmux?: CmuxPreferences;
  remote_questions?: RemoteQuestionsConfig;
  /** Discussion interview surface controls (#2979). */
  discussion?: DiscussionPreferences;
  git?: GitPreferences;
  post_unit_hooks?: PostUnitHookConfig[];
  pre_dispatch_hooks?: PreDispatchHookConfig[];
  planning_subagent_registry?: PlanningSubagentRegistryConfig;
  planning_subagents?: PlanningSubagentsConfig;
  dynamic_routing?: DynamicRoutingConfig;
  /** Provider IDs to exclude from /model and automatic model routing while leaving tool auth intact. */
  disabled_model_providers?: string[];
  /** Unified Orchestration Kernel controls (default-on, with opt-out and emergency legacy fallback). */
  uok?: UokPreferences;
  /** Per-model capability overrides. Deep-merged with built-in profiles for capability-aware routing (ADR-004). */
  modelOverrides?: Record<string, { capabilities?: Partial<ModelCapabilities> }>;
  /**
   * Override executor context window (in tokens) for prompt budget sizing.
   * Useful when the configured model registry can't resolve the runtime limit
   * — e.g. local llama.cpp/lemonade servers where the server-side n_ctx is
   * smaller than the model's advertised window. Issue #4435.
   */
  context_window_override?: number;
  context_management?: ContextManagementConfig;
  /** User-tunable tool-call loop guard thresholds (#1198). */
  tool_call_loop_guard?: ToolCallLoopGuardConfig;
  /**
   * Tool-output sandboxing via gsd_exec. Keeps sub-session context windows
   * clean by running scripts in a subprocess and only surfacing a short
   * digest. See `ContextModeConfig`. Default: enabled unless explicitly
   * disabled with `context_mode.enabled: false`.
   */
  context_mode?: ContextModeConfig;
  /** Automatic GitHub Copilot live-catalog refresh at session start (GSD-W018). Default: off. */
  copilot_catalog?: CopilotCatalogPreferences;
  token_profile?: TokenProfile;
  phases?: PhaseSkipPreferences;
  /**
   * Planning depth for new-project / new-milestone interactive flows.
   * - "light" (default): single discuss-milestone session writes CONTEXT.md.
   * - "deep": staged flow writes PROJECT.md → REQUIREMENTS.md → CONTEXT.md → ROADMAP.md
   *   with user gates between each.
   */
  planning_depth?: "light" | "deep";
  auto_visualize?: boolean;
  /** Generate HTML report snapshot after each milestone completion. Default: true. Set false to disable. */
  auto_report?: boolean;
  parallel?: ParallelConfig;
  verification_commands?: string[];
  verification_auto_fix?: boolean;
  verification_max_retries?: number;
  /** Per-command host-verification and verification-oriented gsd_exec timeout in ms. Unset host verification uses 120000. */
  verification_timeout_ms?: number;
  /**
   * Opt-in reuse of the executor's own `gsd_exec` run of a Task Verify command
   * in host verification (#2982). Default false: the gate always re-runs. When
   * true, a recorded run stands in for the gate only under the gate's own
   * shell form, child environment, rewrites, source revision and timeout.
   */
  verification_reuse_exec_evidence?: boolean;
  /**
   * Git pathspecs excluded from the verification source-revision snapshot
   * (#2873). Each entry becomes a `:(exclude)<entry>` pathspec on every
   * `git ls-files` pass, on top of the built-in `.gsd/**` and `receipts/**`
   * exclusions. Use for large non-evidence trees (historical test artifacts,
   * committed fixtures) that would otherwise be re-hashed on every dispatch.
   * Changes under excluded paths no longer invalidate recorded verification
   * evidence — exclude only trees that verification evidence never depends on.
   */
  verification_source_exclude_paths?: string[];
  /** Root-relative globs for files intentionally written by another session during isolated auto-mode. */
  root_write_leak_ignore_paths?: string[];
  per_unit_cost_cap_usd?: number;
  /** Multiplier over the rolling per-unit cost average that triggers a cost-spike pause. Default: 3.0. The `burn-max` token profile ignores this and never pauses on spikes. */
  unit_cost_spike_multiplier?: number;
  /** Search provider preference. "brave"/"tavily"/"ollama"/"firecrawl"/"specstream" select that backend and disable native Anthropic search. "native" forces native only. "auto" = current default behavior. */
  search_provider?: "brave" | "tavily" | "ollama" | "firecrawl" | "specstream" | "native" | "auto";
  /** Context selection mode for file inlining. "full" inlines entire files, "smart" uses semantic chunking. Default derived from token profile. */
  context_selection?: ContextSelectionMode;
  /** Default widget display mode for auto-mode dashboard. "full" | "small" | "min" | "off". Default: "small". */
  widget_mode?: "full" | "small" | "min" | "off";
  /** Reactive (graph-derived parallel) task execution within slices. Disabled by default. */
  reactive_execution?: ReactiveExecutionConfig;
  /** Parallel quality gate evaluation during slice planning. Disabled by default. */
  gate_evaluation?: GateEvaluationConfig;
  /** GitHub sync configuration. Opt-in: syncs GSD events to GitHub Issues, Milestones, and PRs. */
  github?: GitHubSyncConfig;
  /** OpenAI service tier preference. "priority" = 2x cost, faster. "flex" = 0.5x cost, slower. Only affects gpt-5.4 models. */
  service_tier?: "priority" | "flex";
  /** Opt-in: search existing issues and PRs before filing from /gsd forensics. Uses additional AI tokens. */
  forensics_dedup?: boolean;
  /** Opt-in: show per-prompt and cumulative session token cost in the footer. Default: false. */
  show_token_cost?: boolean;
  /** Proactive rate limiting: minimum milliseconds between auto-mode LLM requests. Prevents 429s on rate-limited providers. 0 = disabled (default). */
  min_request_interval_ms?: number;
  /**
   * Minutes without a commit before flagging uncommitted changes as stale.
   * When the threshold is exceeded and the working tree is dirty, doctor will
   * auto-commit a safety snapshot tagged with `[gsd safety]`. Default: 30.
   * Set to 0 to disable.
   */
  stale_commit_threshold_minutes?: number;
  /**
   * Opt-in experimental features. All features here are disabled by default.
   * See the preferences reference for details on each feature.
   */
  experimental?: ExperimentalPreferences;
  /** Configuration for the codebase map generator (/gsd codebase). */
  codebase?: CodebaseMapPreferences;
  /** Multi-repository parent workspace configuration. */
  workspace?: WorkspacePreferences;
  /** Project-local runtime startup and teardown contract. */
  runtime?: RuntimePreferences;
  /** Slice-level parallelism within a milestone. Disabled by default. */
  slice_parallel?: { enabled?: boolean; max_workers?: number };
  /** LLM safety harness configuration. Monitors, validates, and constrains LLM behavior during auto-mode. Enabled by default with warn-and-continue policy. */
  safety_harness?: {
    enabled?: boolean;
    evidence_collection?: boolean;
    file_change_validation?: boolean;
    evidence_cross_reference?: boolean;
    destructive_command_warnings?: boolean;
    content_validation?: boolean;
    checkpoints?: boolean;
    auto_rollback?: boolean;
    timeout_scale_cap?: number;
    /**
     * Glob patterns for files that are always expected side-effects of any task.
     * Files matching any pattern here are excluded from unexpected-change warnings.
     * Supports standard glob syntax (e.g. `tracking/history/**`, `*.log`).
     * Fixes #4385/#4436 — audit-trail snapshots, build artifacts, and other
     * project-level secondary writes shouldn't require per-task declaration.
     */
    file_change_allowlist?: string[];
  };


  // ─── Enhanced Verification ──────────────────────────────────────────────────
  /**
   * Enable enhanced verification (both pre-execution and post-execution checks).
   * Default: true (opt-out, not opt-in). Set false to disable all enhanced verification.
   */
  enhanced_verification?: boolean;
  /**
   * Enable pre-execution checks (package existence, file references, etc.).
   * Only applies when enhanced_verification is true.
   * Default: true.
   */
  enhanced_verification_pre?: boolean;
  /**
   * Enable post-execution checks (runtime error detection, audit warnings, etc.).
   * Only applies when enhanced_verification is true.
   * Default: true.
   */
  enhanced_verification_post?: boolean;
  /**
   * Strict mode: treat any pre-execution check failure as blocking.
   * Default: false (warnings only for non-critical failures).
   */
  enhanced_verification_strict?: boolean;
  /**
   * Enable the preparation phase before discussion sessions.
   * Preparation analyzes the codebase, reviews prior context, and optionally researches the ecosystem.
   * Default: true.
   */
  discuss_preparation?: boolean;
  /**
   * Enable web research during preparation phase.
   * When enabled, searches for best practices and known issues for the detected tech stack.
   * Requires a search API key (TAVILY_API_KEY or BRAVE_API_KEY).
   * Default: true.
   */
  discuss_web_research?: boolean;
  /**
   * Depth of preparation analysis.
   * - "quick": Minimal analysis, fastest (~10s)
   * - "standard": Balanced analysis (~30s)
   * - "thorough": Deep analysis with more file sampling (~60s)
   * Default: "standard".
   */
  discuss_depth?: "quick" | "standard" | "thorough";
  /**
   * Extra provider IDs to treat as flat-rate (no cost benefit from dynamic
   * routing).  Dynamic routing is suppressed for any provider listed here,
   * in addition to the built-in list (github-copilot, copilot, claude-code)
   * and any provider auto-detected via `authMode: "externalCli"`.
   *
   * Intended for private subscription-backed proxies, enterprise-gated
   * deployments, and custom CLI wrappers where every request costs the
   * same regardless of model.  Case-insensitive.
   */
  flat_rate_providers?: string[];
  /**
   * Language preference for GSD responses. Accepts any language name or code
   * (e.g. "Chinese", "zh", "German", "de", "日本語"). Persists across /clear.
   */
  language?: string;
  /** Per-model MCP server filtering configuration. Uses longest-prefix-wins matching. */
  claude_code_mcp?: ClaudeCodeMcpConfig;
}

export interface LoadedGSDPreferences {
  path: string;
  scope: "global" | "project";
  preferences: GSDPreferences;
  projectRuntimeContract?: "valid" | "invalid";
  /** True when the file exists but its contents were ignored before merging. */
  ignored?: boolean;
  /** Validation warnings (unknown keys, type mismatches, deprecations). Empty when preferences are clean. */
  warnings?: string[];
  /** Structured parse/validation diagnostics for user-visible reporting. */
  diagnostics?: PreferenceDiagnostic[];
  /** Skills that only the project names and that are left out, because the user does not trust the project. */
  unusedSkills?: string[];
}

export interface PreferenceDiagnostic {
  path: string;
  scope: "global" | "project";
  severity: "error" | "warning";
  kind: "parse" | "validation";
  message: string;
  line?: number;
  column?: number;
  ignored?: boolean;
  sanitized?: boolean;
}

export interface SkillResolution {
  /** The original reference from preferences (bare name or path). */
  original: string;
  /** The resolved absolute path to the SKILL.md file, or null if unresolved. */
  resolvedPath: string | null;
  /** How it was resolved. */
  method: "absolute-path" | "absolute-dir" | "user-skill" | "project-skill" | "unresolved";
}

export interface SkillResolutionReport {
  /** All resolution results, keyed by original reference. */
  resolutions: Map<string, SkillResolution>;
  /** References that could not be resolved. */
  warnings: string[];
}

/**
 * Format a skill reference for the system prompt.
 * If resolved, shows the path so the agent knows exactly where to read.
 * If unresolved, marks it clearly.
 */
export function formatSkillRef(ref: string, resolutions: Map<string, SkillResolution>): string {
  const resolution = resolutions.get(ref);
  if (!resolution || resolution.method === "unresolved") {
    return `${ref} (⚠ not found — check skill name or path)`;
  }
  if (resolution.method === "absolute-path" || resolution.method === "absolute-dir") {
    return ref;
  }
  return `${ref} → \`${resolution.resolvedPath}\``;
}
