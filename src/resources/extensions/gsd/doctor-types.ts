// gsd-pi doctor report types
export type DoctorSeverity = "info" | "warning" | "error";
export type DoctorIssueCode =
  | "invalid_preferences"
  | "state_folder_not_usable"
  | "missing_roadmap"
  | "planning_blocked"
  | "missing_tasks_dir"
  | "missing_slice_plan"
  | "all_slices_done_missing_milestone_validation"
  | "all_slices_done_missing_milestone_summary"
  | "task_done_must_haves_not_verified"
  | "active_requirement_missing_owner"
  | "blocked_requirement_missing_reason"
  | "blocker_discovered_no_replan"
  | "delimiter_in_title"
  | "orphaned_auto_worktree"
  | "stale_milestone_branch"
  | "corrupt_merge_state"
  | "integration_branch_diverged"
  | "unresolved_git_conflicts"
  | "tracked_runtime_files"
  | "legacy_slice_branches"
  | "stale_crash_lock"
  | "stale_paused_session"
  | "stale_parallel_session"
  | "stale_hook_state"
  | "legacy_hook_state_file"
  | "uat_retry_exhausted"
  | "activity_log_bloat"
  | "state_file_stale"
  | "state_file_missing"
  | "gitignore_missing_patterns"
  | "symlinked_gsd_unignored"
  | "unresolvable_dependency"
  | "failed_migration"
  | "broken_symlink"
  | "numbered_gsd_variant"
  // Environment health checks (#1221)
  | "env_node_version"
  | "env_dependencies"
  | "env_env_file"
  | "env_port_conflict"
  | "env_disk_space"
  | "env_docker"
  | "env_package_manager"
  | "env_typescript"
  | "env_python"
  | "env_cargo"
  | "env_go"
  | "env_git_remote"
  // Provider / auth checks
  | "provider_key_missing"
  | "provider_key_backedoff"
  // Lock infrastructure checks
  | "stranded_lock_directory"
  // Git / worktree integrity checks
  | "integration_branch_missing"
  | "worktree_directory_orphaned"
  | "worktree_empty_with_project_content"
  // GSD state structural checks
  | "circular_slice_dependency"
  | "orphaned_slice_directory"
  | "missing_slice_dir"
  | "unusable_name"
  | "duplicate_task_id"
  | "task_file_not_in_plan"
  | "stale_replan_file"
  | "orphan_reopen_reason_file"
  | "future_timestamp"
  // Worktree lifecycle checks
  | "worktree_branch_merged"
  | "worktree_stale"
  | "worktree_dirty"
  | "worktree_unpushed"
  // Stale commit safety check
  | "stale_uncommitted_changes"
  | "conflict_markers_in_tracked_files"
  // Snapshot ref bloat
  | "snapshot_ref_bloat"
  // Runtime data integrity
  | "orphaned_project_state"
  | "metrics_ledger_bloat"
  | "metrics_ledger_corrupt"
  | "large_planning_file"
  // Slow environment checks (opt-in via --build / --test flags)
  | "env_build"
  | "env_test"
  | "env_check_not_run"
  // Engine health checks (Phase 4)
  | "db_orphaned_task"
  | "db_orphaned_slice"
  | "artifact_file_missing"
  | "slice_copy_under_milestone_name"
  | "artifact_user_content_missing"
  | "artifact_db_status_divergence"
  | "checkbox_db_status_divergence"
  | "completed_milestone_reopened"
  | "db_duplicate_id"
  | "db_locked"
  | "db_unavailable"
  | "liveness_backstop_schema_missing"
  | "memories_fts_rebuild_missing"
  | "projection_drift"
  | "layout_rescue_required"
  | "unresolved_projection_evidence"
  | "stale_control_publication_intent"
  // Pending projection-journal exchange that failed to converge (R004)
  | "projection_journal_wedge"
  // Node the native projection lock structurally rejects (#2648)
  | "unsupported_projection_root_node"
  | "validation_source_revision_mismatch"
  // Orphaned execution Attempts (#1749)
  | "orphaned_running_attempt"
  // Succeeded Attempt stranded before publication (#2417)
  | "unpublished_succeeded_attempt"
  // Milestone lease held by a dead local worker (#2375)
  | "orphaned_milestone_lease"
  // Pre-#1659 legacy import remediation (#1661)
  | "lifecycle_projection_wrong_kind"
  // Durable Projection Work not rendered (ADR-046)
  | "projection_work_pending"
  | "projection_work_dead_letter"
  | "projection_work_unrendered"
  // OVERRIDES.md block that the database does not hold
  | "override_file_block_unimported"
  // CAPTURES.md section that the database does not hold
  | "capture_file_entry_unimported"
  // BACKLOG.md item that the database does not hold
  | "backlog_file_item_unimported"
  // metrics.json unit runs that the database does not hold
  | "metrics_ledger_units_unimported"
  // event-log.jsonl milestone reopen or completion that the database does not hold
  | "legacy_milestone_event_unimported"
  | "escalation_legacy_response_unapplied"
  // Legacy/canonical lifecycle shadow drift (#2440)
  | "lifecycle_shadow_mismatch"
  | "lifecycle_missing_shadow"
  | "lifecycle_unmappable_status"
  // Milestone filesystem/DB drift (#4996)
  | "orphan_milestone_dir"
  | "orphan_milestone_db"
  // Lifecycle shadow observation loss accounting (#2442)
  | "lifecycle_shadow_observation_loss"
  // Parent-workspace declared repository checks (#818)
  | "workspace_repo_path_missing"
  | "workspace_repo_not_a_repo";

/**
 * Issue codes that represent global or completion-critical state.
 * These must NOT be auto-fixed when fixLevel is "task" — automated
 * post-task health checks must never delete external project state directories.
 */
export const GLOBAL_STATE_CODES = new Set<DoctorIssueCode>([
  "db_locked",
  "orphaned_project_state",
]);

export interface DoctorIssue {
  severity: DoctorSeverity;
  code: DoctorIssueCode;
  scope: "project" | "global" | "milestone" | "slice" | "task";
  unitId: string;
  message: string;
  file?: string;
  fixable: boolean;
}

export interface DoctorReport {
  ok: boolean;
  basePath: string;
  issues: DoctorIssue[];
  fixesApplied: string[];
  /** Per-domain check durations in milliseconds. Present on explicit /gsd doctor runs. */
  timing?: { git: number; runtime: number; environment: number; gsdState: number };
}

export interface DoctorSummary {
  total: number;
  errors: number;
  warnings: number;
  infos: number;
  fixable: number;
  byCode: Array<{ code: DoctorIssueCode; count: number }>;
}
