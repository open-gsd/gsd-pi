// Guard: a typed preference is either kept from file to file, or a message names it.
// A new typed key without a sample fails typecheck:extensions. A key that validation drops fails here.

import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { isDeepStrictEqual } from "node:util";
import { stringify } from "yaml";

import type { ExtensionCommandContext } from "@gsd/pi-coding-agent";
import { handlePrefs } from "../commands-prefs-wizard.ts";
import { loadEffectiveGSDPreferences } from "../preferences.ts";
import { KNOWN_PREFERENCE_KEYS, type GSDPreferences } from "../preferences-types.ts";
import { decideProjectTrust } from "../../../shared/project-trust.ts";
import { isolate } from "./helpers/local-edits-fixture.ts";

type DeepRequired<T> = T extends readonly (infer Item)[]
  ? DeepRequired<Item>[]
  : T extends object
    ? { [Key in keyof T]-?: DeepRequired<T[Key]> }
    : T;

const model = {
  model: "sample-model",
  provider: "sample-provider",
  fallbacks: ["other-model", { model: "third-model", thinking: "low" as const }],
  thinking: "high" as const,
};

const SAMPLES: DeepRequired<GSDPreferences> = {
  version: 1,
  mode: "team",
  always_use_skills: ["first-skill"],
  prefer_skills: ["second-skill"],
  avoid_skills: ["third-skill"],
  skill_rules: [{ when: "unit:execute-task", use: ["a"], prefer: ["b"], avoid: ["c"] }],
  custom_instructions: ["Keep changes small."],
  models: {
    research: model,
    planning: model,
    discuss: model,
    execution: model,
    execution_simple: model,
    completion: model,
    validation: model,
    subagent: model,
    uat: "sample-model",
  },
  thinking: {
    research: "off",
    planning: "minimal",
    discuss: "low",
    execution: "medium",
    execution_simple: "high",
    completion: "xhigh",
    validation: "max",
    subagent: "low",
    uat: "low",
  },
  skill_discovery: "auto",
  skill_staleness_days: 7,
  auto_supervisor: {
    model,
    soft_timeout_minutes: 21,
    idle_timeout_minutes: 11,
    hard_timeout_minutes: 31,
    stalled_tool_timeout_minutes: 6,
    global_idle_timeout_minutes: 5,
  },
  uat_dispatch: true,
  unique_milestone_ids: true,
  budget_ceiling: 12.5,
  budget_enforcement: "warn",
  context_pause_threshold: 80,
  notifications: {
    enabled: true,
    local_bell: true,
    on_complete: false,
    on_error: false,
    on_budget: false,
    on_milestone: false,
    on_attention: false,
  },
  cmux: {
    enabled: true,
    notifications: false,
    sidebar: false,
    splits: true,
    browser: true,
    vault: true,
    resume: true,
  },
  remote_questions: { channel: "slack", channel_id: "C123", timeout_minutes: 5, poll_interval_seconds: 5 },
  discussion: { question_mode: "chat" },
  git: {
    auto_push: true,
    push_branches: true,
    remote: "upstream",
    snapshots: false,
    commit_docs: true,
    pre_merge_check: "npm test",
    commit_type: "fix",
    main_branch: "trunk",
    merge_strategy: "merge",
    isolation: "worktree",
    manage_gitignore: false,
    worktree_post_create: "scripts/setup.sh",
    auto_pr: true,
    pr_target_branch: "develop",
    absorb_snapshot_commits: false,
    collapse_cadence: "slice",
    milestone_resquash: false,
    preserve_worktree_on_stop: true,
  },
  post_unit_hooks: [{
    name: "review",
    after: ["execute-task"],
    prompt: "Review the task.",
    max_cycles: 2,
    model,
    artifact: "REVIEW.md",
    criticality: "blocking",
    retry_on: "RETRY.md",
    on_block: { action: "pause", artifact: "BLOCKED.md" },
    agent: "reviewer",
    enabled: false,
  }],
  pre_dispatch_hooks: [{
    name: "standards",
    before: ["execute-task"],
    action: "modify",
    prepend: "First.",
    append: "Last.",
    prompt: "Do this instead.",
    unit_type: "execute-task",
    skip_if: "SKIP.md",
    model: "sample-model",
    enabled: false,
  }],
  planning_subagent_registry: { "sample-agent": { read_only_specialist: true } },
  planning_subagents: { "plan-milestone": { allowed: ["scout"] }, "plan-slice": { allowed: ["scout"] } },
  dynamic_routing: {
    enabled: false,
    capability_routing: false,
    tier_models: { light: "small-model", standard: "sample-model", heavy: "large-model" },
    escalate_on_failure: false,
    budget_pressure: false,
    cross_provider: false,
    hooks: false,
    allow_flat_rate_providers: false,
  },
  disabled_model_providers: ["sample-provider"],
  uok: {
    enabled: false,
    legacy_fallback: { enabled: true },
    gates: { enabled: false },
    model_policy: { enabled: false },
    execution_graph: { enabled: false },
    gitops: { enabled: false, turn_action: "snapshot", turn_push: true },
    audit_unified: { enabled: false },
    plan_v2: { enabled: false },
  },
  modelOverrides: {
    "sample-model": {
      capabilities: {
        coding: 1,
        debugging: 2,
        research: 3,
        reasoning: 4,
        speed: 5,
        longContext: 6,
        instruction: 7,
      },
    },
  },
  context_window_override: 32_000,
  context_management: {
    observation_masking: false,
    observation_mask_turns: 9,
    compaction_threshold_percent: 0.7,
    tool_result_max_chars: 900,
    superseded_injections: "drop",
  },
  tool_call_loop_guard: {
    enabled: false,
    identical_args: { enabled: false, max_consecutive_calls: 5 },
    repeated_tool: { enabled: false, default_cap: 7, repeatable_cap: 16, exempt_tools: ["read"] },
  },
  context_mode: {
    enabled: false,
    exec_timeout_ms: 5_000,
    exec_stdout_cap_bytes: 8_192,
    exec_digest_chars: 200,
    exec_env_allowlist: ["SAMPLE_NAME"],
  },
  copilot_catalog: { refresh_on_session_start: "always", notify_on_changes: false, stale_after_ms: 120_000 },
  token_profile: "quality",
  phases: {
    skip_research: true,
    skip_reassess: true,
    skip_slice_research: true,
    skip_milestone_validation: true,
    reassess_after_slice: true,
    require_slice_discussion: true,
    mid_execution_escalation: true,
    progressive_planning: true,
  },
  planning_depth: "deep",
  auto_visualize: true,
  auto_report: false,
  parallel: {
    enabled: true,
    max_workers: 3,
    budget_ceiling: 4,
    merge_strategy: "per-slice",
    auto_merge: "manual",
    worker_model: "small-model",
  },
  verification_commands: ["npm test"],
  verification_auto_fix: true,
  verification_max_retries: 3,
  verification_timeout_ms: 60_000,
  verification_reuse_exec_evidence: true,
  verification_source_exclude_paths: ["fixtures/**"],
  per_unit_cost_cap_usd: 1.5,
  unit_cost_spike_multiplier: 4,
  search_provider: "native",
  context_selection: "smart",
  widget_mode: "min",
  reactive_execution: { enabled: true, max_parallel: 3, isolation_mode: "same-tree", subagent_model: model },
  gate_evaluation: { enabled: true, slice_gates: ["Q3"], task_gates: false },
  github: {
    enabled: true,
    repo: "owner/repo",
    project: 3,
    labels: ["gsd"],
    auto_link_commits: false,
    slice_prs: false,
  },
  service_tier: "flex",
  forensics_dedup: true,
  show_token_cost: true,
  min_request_interval_ms: 1_000,
  stale_commit_threshold_minutes: 45,
  experimental: { rtk: true },
  codebase: { exclude_patterns: ["docs/"], max_files: 100, collapse_threshold: 10, inject: "lazy" },
  workspace: {
    mode: "parent",
    repositories: {
      web: { path: "web", role: "interface", verification: ["npm test"], commit_policy: "skip" },
    },
  },
  runtime: { contract: { path: "scripts/runtime", entry: "start.sh" } },
  slice_parallel: { enabled: true, max_workers: 3 },
  safety_harness: {
    enabled: false,
    evidence_collection: false,
    file_change_validation: false,
    evidence_cross_reference: false,
    destructive_command_warnings: false,
    content_validation: false,
    checkpoints: false,
    auto_rollback: true,
    timeout_scale_cap: 4,
    file_change_allowlist: ["*.log"],
  },
  enhanced_verification: false,
  enhanced_verification_pre: false,
  enhanced_verification_post: false,
  enhanced_verification_strict: true,
  discuss_preparation: false,
  discuss_web_research: false,
  discuss_depth: "quick",
  flat_rate_providers: ["sample-provider"],
  language: "German",
  claude_code_mcp: { per_model: { "sample-": { allowed_servers: ["one"], blocked_servers: ["two"] } } },
};

/** The highest paths of the sample whose value is gone or different. Added defaults are fine. */
function lostPaths(sample: unknown, actual: unknown, path: string): string[] {
  if (isDeepStrictEqual(sample, actual)) return [];
  if (typeof sample !== "object" || typeof actual !== "object" || !sample || !actual) return [path];
  return Object.entries(sample).flatMap(([key, value]) =>
    lostPaths(value, (actual as Record<string, unknown>)[key], `${path}.${key}`));
}

for (const [key, sample] of Object.entries(SAMPLES)) {
  test(`${key} is kept from disk through a save, or a message names it`, async (t) => {
    isolate(t);
    const project = join(process.env.HOME!, "project");
    mkdirSync(join(project, ".gsd"), { recursive: true });
    process.chdir(project);
    // Skills that a project names count only when the user trusts the project.
    decideProjectTrust({ folder: project, agentDir: join(process.env.HOME!, "agent"), flag: true });
    writeFileSync(join(".gsd", "PREFERENCES.md"), `---\n${stringify({ [key]: sample })}---\n`);
    const lost = () => {
      const loaded = loadEffectiveGSDPreferences(project);
      const value = (loaded?.preferences as Record<string, unknown> | undefined)?.[key];
      return { paths: lostPaths(sample, value, key), messages: loaded?.warnings ?? [] };
    };

    const { paths, messages } = lost();
    const silent = paths.filter((path) => !messages.some((message) => message.includes(path)));
    assert.deepEqual(silent, [], "dropped at load without a message");

    const ctx = {
      ui: { select: async () => "── Save & Exit ──", notify() {} },
      waitForIdle: async () => {},
      reload: async () => {},
    } as unknown as ExtensionCommandContext;
    await handlePrefs("project", ctx);
    assert.deepEqual(lost().paths, paths, "dropped by the save");
  });
}

test("every known preference key has a sample", () => {
  assert.deepEqual([...KNOWN_PREFERENCE_KEYS].filter((key) => !(key in SAMPLES)), []);
});
