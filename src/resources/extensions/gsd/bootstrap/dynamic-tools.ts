// Project/App: gsd-pi
// File Purpose: Registers workspace-aware dynamic filesystem and shell tools.
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import type { ExtensionAPI } from "@gsd/pi-coding-agent";
import { createBashTool, createEditTool, createReadTool, createWriteTool } from "@gsd/pi-coding-agent";

import { runHostWritesForSession, runInToolSession } from "../db/domain-operation.js";
import { getRecoveryActionMilestoneId } from "../db/lifecycle-queries.js";
import { logWarning } from "../workflow-logger.js";
import {
  getWorkflowDatabaseStatus,
  openWorkflowDatabaseIsolated,
  openWorkflowDatabase,
  resolveProjectRootDbPath,
  type OpenWorkflowDatabaseOptions,
  type WorkflowDatabaseOpenResult,
  type WorkflowDatabaseStatus,
} from "../db-workspace.js";
import { getAutoWorktreePath } from "../auto-worktree-path-resolution.js";
import { resolveWorktreeProjectRoot } from "../worktree-root.js";
import { worktreesDirs } from "../worktree-placement.js";
import { MIN_SQLITE_NODE_VERSION, supportsRequiredSqliteApi } from "../db-provider.js";

export function safeWorkspaceCwd(): string {
  try {
    return process.cwd();
  } catch {
    const projectRoot = process.env.GSD_PROJECT_ROOT;
    if (projectRoot && existsSync(projectRoot)) return projectRoot;
    return homedir();
  }
}

function piSessionKey(ctx: unknown): string {
  const sessionId = (ctx as { sessionManager?: { getSessionId?: () => unknown } } | undefined)
    ?.sessionManager?.getSessionId?.();
  return `pi:${typeof sessionId === "string" ? sessionId : "default"}`;
}

/**
 * Run one Pi tool call in its transport session, so a mutation is checked
 * against the revision that the session last read.
 */
export function runInPiToolSession<T>(ctx: unknown, run: () => T): T {
  return runInToolSession(piSessionKey(ctx), run);
}

export function runHostWritesForPiSession<T>(ctx: unknown, run: () => T): T {
  return runHostWritesForSession(piSessionKey(ctx), run);
}

export function resolveCtxCwd(ctx?: unknown): string {
  if (ctx && typeof ctx === "object" && typeof (ctx as { cwd?: unknown }).cwd === "string") {
    const cwd = (ctx as { cwd: string }).cwd;
    if (existsSync(cwd)) return cwd;
  }
  return safeWorkspaceCwd();
}

function activeWorktrees(projectRoot: string): string[] {
  const live: string[] = [];
  for (const worktreesDir of worktreesDirs(projectRoot)) {
    if (!existsSync(worktreesDir)) continue;
    try {
      live.push(...readdirSync(worktreesDir)
        .map((name) => join(worktreesDir, name))
        .filter((path) => existsSync(join(path, ".git"))));
    } catch (err) {
      logWarning(
        "bootstrap",
        `Failed to scan worktrees: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return live;
}

/**
 * Base path for workflow MCP tools. Mirrors packages/mcp-server parseWorkflowArgs:
 * route writes to `<project>/.gsd/worktrees/<milestoneId>/` when that worktree exists.
 */
export function resolveWorkflowToolBasePath(
  ctx?: unknown,
  scope?: { milestone_id?: string },
): string {
  const cwd = resolveCtxCwd(ctx);
  const projectRoot = resolveWorktreeProjectRoot(cwd);
  const milestoneId = scope?.milestone_id?.trim();
  if (milestoneId) {
    const worktree = getAutoWorktreePath(projectRoot, milestoneId);
    if (worktree) return worktree;
  } else {
    const live = activeWorktrees(projectRoot);
    if (live.length === 1) return live[0]!;
  }
  return cwd;
}

function recoveryActionMilestoneId(projectRoot: string, recoveryActionId: string): string | null {
  const database = openWorkflowDatabaseIsolated(resolveProjectRootDbPath(projectRoot));
  if (!database) return null;
  try {
    return getRecoveryActionMilestoneId(database, recoveryActionId);
  } catch {
    return null;
  } finally {
    database.close();
  }
}

export function resolveTaskRecoveryResumeBasePath(
  ctx: unknown,
  recoveryActionId: string,
  resolveMilestoneId: (projectRoot: string, recoveryActionId: string) => string | null = recoveryActionMilestoneId,
): string {
  const cwd = resolveCtxCwd(ctx);
  const projectRoot = resolveWorktreeProjectRoot(cwd);
  const milestoneId = resolveMilestoneId(projectRoot, recoveryActionId);
  return (milestoneId ? getAutoWorktreePath(projectRoot, milestoneId) : null)
    ?? resolveWorkflowToolBasePath(ctx);
}

export { resolveProjectRootDbPath } from "../db-workspace.js";

type WorkflowDatabaseOpenFailure = Extract<WorkflowDatabaseOpenResult, { ok: false }>;

function sqliteProviderHint(status: WorkflowDatabaseStatus, nodeVersion: string): string {
  if (status.provider) return `Provider: ${status.provider}.`;

  if (!supportsRequiredSqliteApi(nodeVersion)) {
    return (
      `No SQLite provider available. Upgrade Node to >= ${MIN_SQLITE_NODE_VERSION} for node:sqlite ` +
      `(current: v${nodeVersion}) or use the packaged GSD runtime.`
    );
  }

  return (
    "No SQLite provider available. Use a Node build with node:sqlite enabled or run the packaged GSD runtime."
  );
}

function dbOpenPhaseHint(status: WorkflowDatabaseStatus): string {
  if (status.lastPhase === "locked") return "The database is locked by another process";
  if (status.lastPhase === "open") return "The database file could not be opened";
  if (status.lastPhase === "initSchema") return "The database schema could not be initialized";
  if (status.attempted) return "The database could not be opened";
  return "The database provider could not be loaded";
}

export function formatWorkflowDatabaseOpenFailure(
  result: WorkflowDatabaseOpenFailure,
  status?: WorkflowDatabaseStatus,
  nodeVersion: string = process.versions.node,
): string {
  if (result.reason === "missing-gsd-dir") {
    return `ensureDbOpen failed — no .gsd directory found at ${result.location.projectGsd}`;
  }

  if (result.reason === "authority-missing" || result.reason === "checkout-unbound") {
    return `ensureDbOpen failed — ${result.error.message}`;
  }

  if (result.reason === "missing-database") {
    return `ensureDbOpen failed — no GSD database found at ${result.location.projectDb}`;
  }

  const resolvedStatus = status ?? getWorkflowDatabaseStatus();
  const detail = result.error?.message ?? resolvedStatus.lastError?.message ?? "";
  const detailSuffix = detail ? ` (${detail})` : "";
  return (
    `ensureDbOpen failed for ${result.location.projectDb}: ` +
    `${dbOpenPhaseHint(resolvedStatus)}${detailSuffix}. ${sqliteProviderHint(resolvedStatus, nodeVersion)}`
  );
}

export interface DatabaseOpenFailureObservation {
  reason?: string;
}

// Observation accounting must never copy raw opening errors or filesystem paths.
export function dbOpenFailureForObservation(reason: unknown): Error {
  const allowed = [
    "missing-database", "missing-gsd-dir", "locked", "open-failed",
    "schema-too-new", "authority-missing", "checkout-unbound",
  ];
  const suffix = typeof reason === "string" && allowed.includes(reason) ? ` [open:${reason}]` : "";
  return new Error(`GSD database is not available${suffix}`);
}

export async function ensureDbOpen(
  basePath: string = safeWorkspaceCwd(),
  options: OpenWorkflowDatabaseOptions = {},
  observation?: DatabaseOpenFailureObservation,
): Promise<boolean> {
  if (observation) observation.reason = undefined;
  const result = openWorkflowDatabase(basePath, options);
  if (result.ok) return true;

  if (observation) observation.reason = result.reason;
  logWarning("bootstrap", formatWorkflowDatabaseOpenFailure(result));
  // A too-new schema, a lost authority or another checkout's database is not
  // generic unavailability: throw the typed error so callers cannot degrade.
  if (result.reason === "schema-too-new" || result.reason === "authority-missing" || result.reason === "checkout-unbound") {
    throw result.error;
  }
  return false;
}

export function registerDynamicTools(pi: ExtensionAPI): void {
  const fallbackRoot = safeWorkspaceCwd();
  const baseBash = createBashTool(fallbackRoot, {
    spawnHook: (ctx) => ctx,
  });
  // The auto-mode stalled-tool watchdog only exists in GSD/auto-mode, so the
  // watchdog verbiage is injected here (the GSD-registered tool) rather than in
  // core bash.ts, which is reused by non-GSD embeddings that have no watchdog.
  const WATCHDOG_DETAIL =
    "Genuine hangs are caught by the auto-mode stalled-tool watchdog (stalled: 5m / idle: 10m / soft: 20m / hard: 30m).";
  const gsdBashDescription = `${(baseBash as any).description} ${WATCHDOG_DETAIL}`;
  const gsdBashParameters = (() => {
    const params: any = (baseBash as any).parameters;
    if (!params?.properties?.timeout_ms) return params;
    return {
      ...params,
      properties: {
        ...params.properties,
        timeout_ms: {
          ...params.properties.timeout_ms,
          description: `${params.properties.timeout_ms.description} ${WATCHDOG_DETAIL}`,
        },
      },
    };
  })();
  const dynamicBash = {
    ...baseBash,
    description: gsdBashDescription,
    parameters: gsdBashParameters,
    execute: async (
      toolCallId: string,
      params: { command: string; timeout_ms?: number },
      signal?: AbortSignal,
      onUpdate?: unknown,
      ctx?: unknown,
    ) => {
      const basePath = resolveCtxCwd(ctx);
      const fresh = createBashTool(basePath, {
        spawnHook: (spawnCtx) => ({ ...spawnCtx, cwd: basePath }),
      });
      return (fresh as any).execute(toolCallId, params, signal, onUpdate, ctx);
    },
  };
  pi.registerTool(dynamicBash as any);

  const baseWrite = createWriteTool(fallbackRoot);
  pi.registerTool({
    ...baseWrite,
    execute: async (
      toolCallId: string,
      params: { path: string; content: string },
      signal?: AbortSignal,
      onUpdate?: unknown,
      ctx?: unknown,
    ) => {
      const fresh = createWriteTool(resolveCtxCwd(ctx));
      return (fresh as any).execute(toolCallId, params, signal, onUpdate, ctx);
    },
  } as any);

  const baseRead = createReadTool(fallbackRoot);
  pi.registerTool({
    ...baseRead,
    execute: async (
      toolCallId: string,
      params: { path: string; offset?: number; limit?: number },
      signal?: AbortSignal,
      onUpdate?: unknown,
      ctx?: unknown,
    ) => {
      const fresh = createReadTool(resolveCtxCwd(ctx));
      return (fresh as any).execute(toolCallId, params, signal, onUpdate, ctx);
    },
  } as any);

  const baseEdit = createEditTool(fallbackRoot);
  pi.registerTool({
    ...baseEdit,
    execute: async (
      toolCallId: string,
      params: { path: string; oldText: string; newText: string },
      signal?: AbortSignal,
      onUpdate?: unknown,
      ctx?: unknown,
    ) => {
      const fresh = createEditTool(resolveCtxCwd(ctx));
      return (fresh as any).execute(toolCallId, params, signal, onUpdate, ctx);
    },
  } as any);
}
