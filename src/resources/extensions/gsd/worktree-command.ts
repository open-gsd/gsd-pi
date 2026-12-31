/**
 * GSD Worktree Command — /worktree
 *
 * Create, list, merge, and remove git worktrees under .gsd/worktrees/.
 *
 * Usage:
 *   /worktree <name>        — create a new worktree
 *   /worktree list          — list existing worktrees
 *   /worktree merge [name] [target] — start LLM-guided merge (auto-detects when inside a worktree)
 *   /worktree import-db <name> — preview and import a worktree-local gsd.db into the project database
 *   /worktree remove <name> — remove a worktree and its branch
 */

import type { ExtensionAPI, ExtensionCommandContext } from "@gsd/pi-coding-agent";
import { loadPrompt } from "./prompt-loader.js";
import { autoCommitCurrentBranch, getMainBranch, resolveGitHeadPath, nudgeGitBranchCache } from "./worktree.js";
import { runWorktreePostCreateHook } from "./worktree-post-create-hook.js";
import { showConfirm } from "../shared/tui.js";
import { resolveGsdPathContract } from "./paths.js";
import {
  createWorktree,
  listWorktrees,
  mergeWorktreeToMain,
  diffWorktreeAll,
  diffWorktreeNumstat,
  getWorktreeCodeDiff,
  getWorktreeLog,
  worktreeBranchName,
  worktreePath,
} from "./worktree-manager.js";
import { formatUnremovedWorktreeReason, removeWorktreeGuarded } from "./worktree-guarded-removal.js";
import { inferCommitType } from "./git-service.js";
import type { FileLineStat } from "./worktree-manager.js";
import { existsSync, realpathSync, renameSync } from "node:fs";
import { nativeBranchExists, nativeMergeAbort } from "./native-git-bridge.js";
import { readCommittedHeadSha } from "./safety/file-change-validator.js";
import { _hasWorktreeLocalDb, worktreeLocalDbInstruction, worktreeOwnDbPath } from "./auto-worktree-cleanup.js";
import type { ReconcileResult } from "./db/writers/reconcile.js";
import {
  clearWorktreeOriginalCwd,
  ensureWorktreeOriginalCwdFromPath,
  getActiveWorktreeName,
  getPendingLlmMerge,
  getWorktreeOriginalCwd,
  setPendingLlmMerge,
  setWorktreeOriginalCwd,
} from "./worktree-session-state.js";

export { getActiveWorktreeName, getWorktreeOriginalCwd } from "./worktree-session-state.js";

/**
 * `/worktree import-db`: the only path that merges a worktree-local gsd.db
 * into the project database. The preview changes no row. After the operator
 * confirms, the project database is backed up and the rows are merged in one
 * Domain Operation, only if the merge still equals the confirmed preview. The
 * file is then renamed to `gsd.db.imported`, so the worktree can merge.
 * Throws when the preview, the backup or the merge fails.
 */
export async function importWorktreeLocalDb(
  mainDbPath: string,
  worktreeDbPath: string,
  confirm: (preview: ReconcileResult) => Promise<boolean>,
): Promise<"absent" | "cancelled" | { backupPath: string }> {
  if (!_hasWorktreeLocalDb(worktreeDbPath, mainDbPath)) return "absent";
  const { reconcileWorktreeDb, snapshotDatabaseFile } = await import("./gsd-db.js");
  const preview = reconcileWorktreeDb(mainDbPath, worktreeDbPath, { preview: true });
  if (preview.error) throw new Error(`cannot read ${worktreeDbPath}: ${preview.error}`);
  if (!(await confirm(preview))) return "cancelled";
  const backupPath = `${mainDbPath}.before-worktree-import-${Date.now()}`;
  snapshotDatabaseFile(mainDbPath, backupPath);
  const applied = reconcileWorktreeDb(mainDbPath, worktreeDbPath, { confirmed: preview });
  if (applied.error) throw new Error(`import of ${worktreeDbPath} failed: ${applied.error}`);
  for (const suffix of ["", "-wal", "-shm"]) {
    if (existsSync(worktreeDbPath + suffix)) {
      renameSync(worktreeDbPath + suffix, `${worktreeDbPath}.imported${suffix}`);
    }
  }
  return { backupPath };
}

/**
 * Render the project-root projections from the database after an LLM-guided
 * `/worktree merge` committed: a merged `.gsd` file is not authority. Runs at
 * each agent end and does nothing until the merge moved HEAD.
 */
export async function renderProjectionsAfterLlmMerge(): Promise<void> {
  const pending = getPendingLlmMerge();
  if (!pending || readCommittedHeadSha(pending.basePath) === pending.head) return;
  setPendingLlmMerge(null);
  if (!existsSync(resolveGsdPathContract(pending.basePath).projectDb)) return;
  const { rebuildMarkdownProjectionsFromDb } = await import("./commands-maintenance.js");
  await rebuildMarkdownProjectionsFromDb(pending.basePath);
}

/**
 * Tracks the original project root so we can switch back.
 * Set when we first chdir into a worktree, cleared on return.
 */

// ─── Shared completions and handler (used by both /worktree and /wt) ────────

function worktreeCompletions(prefix: string) {
  const parts = prefix.trim().split(/\s+/);
  const subcommands = ["list", "merge", "remove", "switch", "create", "return", "import-db"];

  if (parts.length <= 1) {
    const partial = parts[0] ?? "";
    const cmdCompletions = subcommands
      .filter(cmd => cmd.startsWith(partial))
      .map(cmd => ({ value: cmd, label: cmd }));
    try {
      const mainBase = getWorktreeOriginalCwd() ?? process.cwd();
      const existing = listWorktrees(mainBase);
      const nameCompletions = existing
        .filter(wt => wt.name.startsWith(partial))
        .map(wt => ({ value: wt.name, label: wt.name }));
      return [...cmdCompletions, ...nameCompletions];
    } catch {
      return cmdCompletions;
    }
  }

  if ((parts[0] === "merge" || parts[0] === "remove" || parts[0] === "switch" || parts[0] === "create" || parts[0] === "import-db") && parts.length <= 2) {
    const namePrefix = parts[1] ?? "";
    try {
      const mainBase = getWorktreeOriginalCwd() ?? process.cwd();
      const existing = listWorktrees(mainBase);
      const nameCompletions = existing
        .filter(wt => wt.name.startsWith(namePrefix))
        .map(wt => ({ value: `${parts[0]} ${wt.name}`, label: wt.name }));

      // Add "all" option for remove
      if (parts[0] === "remove" && "all".startsWith(namePrefix)) {
        nameCompletions.push({ value: "remove all", label: "all" });
      }

      return nameCompletions;
    } catch {
      return [];
    }
  }

  return [];
}

async function worktreeHandler(
  args: string,
  ctx: ExtensionCommandContext,
  pi: ExtensionAPI,
  alias: string,
): Promise<void> {
  const trimmed = (typeof args === "string" ? args : "").trim();
  const basePath = process.cwd();

  if (trimmed === "") {
    ctx.ui.notify(
      [
        "Usage:",
        `  /${alias} <name>        — create and switch into a new worktree`,
        `  /${alias} switch <name> — switch into an existing worktree`,
        `  /${alias} return        — switch back to the main project tree`,
        `  /${alias} list          — list all worktrees`,
        `  /${alias} merge [name] [target] — merge worktree into target branch (auto-detects when inside a worktree)`,
        `  /${alias} import-db <name> — preview and import a worktree-local gsd.db into the project database`,
        `  /${alias} remove <name|all> — remove a worktree (or all) and its branch`,
      ].join("\n"),
      "info",
    );
    return;
  }

  if (trimmed === "list") {
    await handleList(basePath, ctx);
    return;
  }

  if (trimmed === "return") {
    await handleReturn(ctx);
    return;
  }

  if (trimmed.startsWith("switch ") || trimmed.startsWith("create ")) {
    const name = trimmed.replace(/^(?:switch|create)\s+/, "").trim();
    if (!name) {
      ctx.ui.notify(`Usage: /${alias} ${trimmed.split(" ")[0]} <name>`, "warning");
      return;
    }
    // create and switch both do the same thing: switch if exists, create if not
    const mainBase = getWorktreeOriginalCwd() ?? basePath;
    const existing = listWorktrees(mainBase);
    if (existing.some(wt => wt.name === name)) {
      await handleSwitch(basePath, name, ctx);
    } else {
      await handleCreate(basePath, name, ctx);
    }
    return;
  }

  if (trimmed === "merge" || trimmed.startsWith("merge ")) {
    const mergeArgs = trimmed.replace(/^merge\s*/, "").trim().split(/\s+/).filter(Boolean);
    const mainBase = getWorktreeOriginalCwd() ?? basePath;
    const activeWt = getActiveWorktreeName();

    if (mergeArgs.length === 0) {
      // Bare "/worktree merge" — only valid when inside a worktree
      if (!activeWt) {
        ctx.ui.notify(`Usage: /${alias} merge <name> [target]`, "warning");
        return;
      }
      await handleMerge(mainBase, activeWt, ctx, pi, undefined);
      return;
    }

    const name = mergeArgs[0]!;
    const targetBranch = mergeArgs[1];

    // Check if 'name' is an actual worktree
    const worktrees = listWorktrees(mainBase);
    const isWorktree = worktrees.some(w => w.name === name);

    if (isWorktree) {
      await handleMerge(mainBase, name, ctx, pi, targetBranch);
    } else if (activeWt) {
      // Not a worktree name — user is in a worktree and gave the target branch
      // e.g. "/worktree merge main" while inside worktree "new"
      await handleMerge(mainBase, activeWt, ctx, pi, name);
    } else {
      ctx.ui.notify(`Worktree "${name}" not found. Run /${alias} list to see available worktrees.`, "warning");
    }
    return;
  }

  if (trimmed === "import-db" || trimmed.startsWith("import-db ")) {
    const name = trimmed.replace(/^import-db\s*/, "").trim() || getActiveWorktreeName();
    if (!name) {
      ctx.ui.notify(`Usage: /${alias} import-db <name>`, "warning");
      return;
    }
    await handleImportDb(getWorktreeOriginalCwd() ?? basePath, name, ctx);
    return;
  }

  if (trimmed === "remove" || trimmed.startsWith("remove ")) {
    const name = trimmed.replace(/^remove\s*/, "").trim();
    const mainBase = getWorktreeOriginalCwd() ?? basePath;

    if (name === "all") {
      await handleRemoveAll(mainBase, ctx);
      return;
    }

    if (!name) {
      ctx.ui.notify(`Usage: /${alias} remove <name|all>`, "warning");
      return;
    }

    await handleRemove(mainBase, name, ctx);
    return;
  }

  const RESERVED = ["list", "return", "switch", "create", "merge", "remove", "import-db"];
  if (RESERVED.includes(trimmed)) {
    ctx.ui.notify(`Usage: /${alias} ${trimmed}${trimmed === "list" || trimmed === "return" ? "" : " <name>"}`, "warning");
    return;
  }

  const mainBase = getWorktreeOriginalCwd() ?? basePath;
  const nameOnly = trimmed.split(/\s+/)[0]!;
  if (trimmed !== nameOnly) {
    ctx.ui.notify(`Unknown command. Did you mean /${alias} switch ${nameOnly}?`, "warning");
    return;
  }

  const existing = listWorktrees(mainBase);
  if (existing.some(wt => wt.name === nameOnly)) {
    await handleSwitch(basePath, nameOnly, ctx);
  } else {
    await handleCreate(basePath, nameOnly, ctx);
  }
}

export async function handleWorktreeCommand(
  args: string,
  ctx: ExtensionCommandContext,
  pi: ExtensionAPI,
  alias: string,
): Promise<void> {
  await worktreeHandler(args, ctx, pi, alias);
}

export function registerWorktreeCommand(pi: ExtensionAPI): void {
  // Restore worktree state after /reload.
  // The module-level originalCwd resets to null when extensions are re-loaded,
  // but process.cwd() is still inside the worktree. Detect this and recover.
  ensureWorktreeOriginalCwdFromPath();

  pi.registerCommand("worktree", {
    description: "Git worktrees (also /wt): /worktree <name> | list | merge | remove",
    getArgumentCompletions: worktreeCompletions,

    async handler(args: string, ctx: ExtensionCommandContext) {
      await handleWorktreeCommand(args, ctx, pi, "worktree");
    },
  });

  // /wt alias — same handler, same completions
  pi.registerCommand("wt", {
    description: "Alias for /worktree",
    getArgumentCompletions: worktreeCompletions,
    async handler(args: string, ctx: ExtensionCommandContext) {
      await handleWorktreeCommand(args, ctx, pi, "wt");
    },
  });
}

// ─── Handlers ──────────────────────────────────────────────────────────────

async function handleCreate(
  basePath: string,
  name: string,
  ctx: ExtensionCommandContext,
): Promise<void> {
  try {
    // Auto-commit dirty files before leaving current workspace (must happen
    // before createWorktree so the new worktree forks from committed HEAD)
    const commitMsg = autoCommitCurrentBranch(basePath, "worktree-switch", name);

    // Create from the main tree, not from inside another worktree
    const mainBase = getWorktreeOriginalCwd() ?? basePath;
    const info = createWorktree(mainBase, name);

    // Run user-configured post-create hook (#597) — e.g. copy .env, symlink assets
    const hookProblem = runWorktreePostCreateHook(mainBase, info.path);
    if (hookProblem) {
      ctx.ui.notify(hookProblem.message, "warning");
    }

    // Track original cwd before switching
    if (!getWorktreeOriginalCwd()) setWorktreeOriginalCwd(basePath);

    const prevCwd = process.cwd();
    process.chdir(info.path);
    nudgeGitBranchCache(prevCwd);

    const commitNote = commitMsg
      ? `  ${CLR.muted("Auto-committed on previous branch before switching.")}`
      : "";
    ctx.ui.notify(
      [
        `${CLR.ok("✓")} Worktree ${CLR.name(name)} created and activated.`,
        "",
        `  ${CLR.label("path")}     ${CLR.path(info.path)}`,
        `  ${CLR.label("branch")}   ${CLR.branch(info.branch)}`,
        commitNote,
        "",
        `  ${CLR.hint(`/worktree merge ${name}`)}  ${CLR.muted("merge back when done")}`,
        `  ${CLR.hint("/worktree return")}${" ".repeat(Math.max(1, name.length - 2))}  ${CLR.muted("switch back to main tree")}`,
      ].filter(Boolean).join("\n"),
      "info",
    );
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    ctx.ui.notify(`Failed to create worktree: ${msg}`, "error");
  }
}

async function handleSwitch(
  basePath: string,
  name: string,
  ctx: ExtensionCommandContext,
): Promise<void> {
  try {
    const mainBase = getWorktreeOriginalCwd() ?? basePath;
    const wtPath = worktreePath(mainBase, name);

    if (!existsSync(wtPath)) {
      ctx.ui.notify(
        `Worktree "${name}" not found. Run /worktree list to see available worktrees.`,
        "warning",
      );
      return;
    }

    // Auto-commit dirty files before leaving current workspace
    const commitMsg = autoCommitCurrentBranch(basePath, "worktree-switch", name);

    // Track original cwd before switching
    if (!getWorktreeOriginalCwd()) setWorktreeOriginalCwd(basePath);

    const prevCwd = process.cwd();
    process.chdir(wtPath);
    nudgeGitBranchCache(prevCwd);

    const commitNote = commitMsg
      ? `  ${CLR.muted("Auto-committed on previous branch before switching.")}`
      : "";
    ctx.ui.notify(
      [
        `${CLR.ok("✓")} Switched to worktree ${CLR.name(name)}.`,
        "",
        `  ${CLR.label("path")}     ${CLR.path(wtPath)}`,
        `  ${CLR.label("branch")}   ${CLR.branch(worktreeBranchName(name))}`,
        commitNote,
        "",
        `  ${CLR.hint("/worktree return")}  ${CLR.muted("switch back to main tree")}`,
      ].filter(Boolean).join("\n"),
      "info",
    );
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    ctx.ui.notify(`Failed to switch to worktree: ${msg}`, "error");
  }
}

async function handleReturn(ctx: ExtensionCommandContext): Promise<void> {
  const originalCwd = getWorktreeOriginalCwd();
  if (!originalCwd) {
    ctx.ui.notify("Already in the main project tree.", "info");
    return;
  }

  // Auto-commit dirty files before leaving worktree
  const commitMsg = autoCommitCurrentBranch(process.cwd(), "worktree-return", "worktree");

  const returnTo = originalCwd;
  clearWorktreeOriginalCwd();

  const prevCwd = process.cwd();
  process.chdir(returnTo);
  nudgeGitBranchCache(prevCwd);

  const commitNote = commitMsg
    ? `  ${CLR.muted("Auto-committed on worktree branch before returning.")}`
    : "";
  ctx.ui.notify(
    [
      `${CLR.ok("✓")} Returned to main project tree.`,
      "",
      `  ${CLR.label("path")}  ${CLR.path(returnTo)}`,
      commitNote,
    ].filter(Boolean).join("\n"),
    "info",
  );
}

// ─── ANSI styling ─────────────────────────────────────────────────────────
// Consistent palette for all worktree command output.

const BOLD   = "\x1b[1m";
const DIM    = "\x1b[2m";
const RESET  = "\x1b[0m";
const CYAN   = "\x1b[36m";
const GREEN  = "\x1b[32m";
const RED    = "\x1b[31m";
const YELLOW = "\x1b[33m";
const WHITE  = "\x1b[37m";
const MAGENTA = "\x1b[35m";

// Semantic aliases for consistent use across all handlers
const CLR = {
  /** Worktree names and primary emphasis */
  name:    (s: string) => `${BOLD}${CYAN}${s}${RESET}`,
  /** Active worktree name */
  nameActive: (s: string) => `${BOLD}${GREEN}${s}${RESET}`,
  /** Branch names */
  branch:  (s: string) => `${MAGENTA}${s}${RESET}`,
  /** File paths */
  path:    (s: string) => `${DIM}${s}${RESET}`,
  /** Labels (key in key:value pairs) */
  label:   (s: string) => `${WHITE}${s}${RESET}`,
  /** Hints and commands the user can run */
  hint:    (s: string) => `${DIM}${CYAN}${s}${RESET}`,
  /** Success messages and checks */
  ok:      (s: string) => `${GREEN}${s}${RESET}`,
  /** Warning badges */
  warn:    (s: string) => `${YELLOW}${s}${RESET}`,
  /** Section headers */
  header:  (s: string) => `${BOLD}${WHITE}${s}${RESET}`,
  /** Muted secondary info */
  muted:   (s: string) => `${DIM}${s}${RESET}`,
} as const;

async function handleList(
  basePath: string,
  ctx: ExtensionCommandContext,
): Promise<void> {
  try {
    const mainBase = getWorktreeOriginalCwd() ?? basePath;
    const worktrees = listWorktrees(mainBase);

    if (worktrees.length === 0) {
      ctx.ui.notify("No GSD worktrees found. Create one with /worktree <name>.", "info");
      return;
    }

    // Compute health status for each worktree
    const { getAllWorktreeHealth, formatWorktreeStatusLine } = await import("./worktree-health.js");
    const healthMap = new Map<string, ReturnType<typeof getAllWorktreeHealth>[number]>();
    try {
      const statuses = getAllWorktreeHealth(mainBase);
      for (const s of statuses) healthMap.set(s.worktree.name, s);
    } catch { /* health check failed — show list without status */ }

    const cwd = process.cwd();
    const lines = [CLR.header("GSD Worktrees"), ""];
    for (const wt of worktrees) {
      const isCurrent = cwd === wt.path
        || (existsSync(cwd) && existsSync(wt.path)
          && realpathSync(cwd) === realpathSync(wt.path));

      const styledName = isCurrent ? CLR.nameActive(wt.name) : CLR.name(wt.name);
      const badge = isCurrent
        ? `  ${CLR.ok("● active")}`
        : !wt.exists
          ? `  ${CLR.warn("✗ missing")}`
          : "";
      lines.push(`  ${styledName}${badge}`);
      lines.push(`    ${CLR.label("branch")}  ${CLR.branch(wt.branch)}`);
      lines.push(`    ${CLR.label("path")}    ${CLR.path(wt.path)}`);

      // Show health status line
      const health = healthMap.get(wt.name);
      if (health) {
        const statusLine = formatWorktreeStatusLine(health);
        const statusColor = health.safeToRemove
          ? CLR.ok(statusLine)
          : health.stale || health.dirty
            ? CLR.warn(statusLine)
            : CLR.muted(statusLine);
        lines.push(`    ${CLR.label("status")}  ${statusColor}`);
      }

      lines.push("");
    }

    const originalCwd = getWorktreeOriginalCwd();
    if (originalCwd) {
      lines.push(`  ${CLR.label("main tree")}  ${CLR.path(originalCwd)}`);
    }

    ctx.ui.notify(lines.join("\n"), "info");
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    ctx.ui.notify(`Failed to list worktrees: ${msg}`, "error");
  }
}

async function handleMerge(
  basePath: string,
  name: string,
  ctx: ExtensionCommandContext,
  pi: ExtensionAPI,
  targetBranch?: string,
): Promise<void> {
  try {
    const branch = worktreeBranchName(name);
    const mainBranch = targetBranch ?? getMainBranch(basePath);

    // Validate the worktree/branch exists
    const worktrees = listWorktrees(basePath);
    const wt = worktrees.find(w => w.name === name);
    if (!wt) {
      ctx.ui.notify(`Worktree "${name}" not found. Run /worktree list to see available worktrees.`, "warning");
      return;
    }

    // A worktree-local gsd.db is never merged into the project database here.
    const contract = resolveGsdPathContract(worktreePath(basePath, name), basePath);
    const wtDbPath = worktreeOwnDbPath(contract.workRoot);
    if (wtDbPath && _hasWorktreeLocalDb(wtDbPath, contract.projectDb)) {
      ctx.ui.notify(`Merge stopped: ${worktreeLocalDbInstruction(wtDbPath, name)}`, "error");
      return;
    }

    // Gather merge context — full repo diff, not just .gsd/
    const diffSummary = diffWorktreeAll(basePath, name, undefined, mainBranch);
    const numstat = diffWorktreeNumstat(basePath, name, undefined, mainBranch);
    const codeDiff = getWorktreeCodeDiff(basePath, name, mainBranch);
    const commitLog = getWorktreeLog(basePath, name, mainBranch);

    const totalChanges = diffSummary.added.length + diffSummary.modified.length + diffSummary.removed.length;
    if (totalChanges === 0 && !commitLog.trim()) {
      ctx.ui.notify(`Worktree ${CLR.name(name)} has no changes to merge.`, "info");
      return;
    }

    // Build a map of file → line stats for the preview
    const statMap = new Map<string, FileLineStat>();
    for (const s of numstat) statMap.set(s.file, s);

    // Compute totals
    let totalAdded = 0;
    let totalRemoved = 0;
    for (const s of numstat) { totalAdded += s.added; totalRemoved += s.removed; }

    // Split files into code vs GSD for the preview
    const isGSD = (f: string) => f.startsWith(".gsd/");
    const codeChanges = diffSummary.added.filter(f => !isGSD(f)).length
      + diffSummary.modified.filter(f => !isGSD(f)).length
      + diffSummary.removed.filter(f => !isGSD(f)).length;
    const gsdChanges = diffSummary.added.filter(isGSD).length
      + diffSummary.modified.filter(isGSD).length
      + diffSummary.removed.filter(isGSD).length;

    // Format a file line with +/- stats
    const formatFileLine = (prefix: string, file: string): string => {
      const s = statMap.get(file);
      const stat = s ? ` ${CLR.ok(`+${s.added}`)} ${RED}-${s.removed}${RESET}` : "";
      return `    ${prefix} ${file}${stat}`;
    };

    // Preview confirmation before merge dispatch
    const previewLines = [
      `Merge ${CLR.name(name)} → ${CLR.branch(mainBranch)}`,
      "",
      `  ${totalChanges} file${totalChanges === 1 ? "" : "s"} changed, ${CLR.ok(`+${totalAdded}`)} ${RED}-${totalRemoved}${RESET} lines ${CLR.muted(`(${codeChanges} code, ${gsdChanges} GSD)`)}`,
    ];

    const appendFileList = (label: string, files: string[], prefix: string, limit = 10) => {
      if (files.length === 0) return;
      previewLines.push("", `  ${label}:`);
      for (const f of files.slice(0, limit)) previewLines.push(formatFileLine(prefix, f));
      if (files.length > limit) previewLines.push(`    … and ${files.length - limit} more`);
    };

    appendFileList("Added", diffSummary.added, "+");
    appendFileList("Modified", diffSummary.modified, "~");
    appendFileList("Removed", diffSummary.removed, "-");

    const confirmed = await showConfirm(ctx, {
      title: "Worktree Merge",
      message: previewLines.join("\n"),
      confirmLabel: "Merge",
      declineLabel: "Cancel",
    });
    if (!confirmed) {
      ctx.ui.notify("Merge cancelled.", "info");
      return;
    }

    // Switch to the main tree before merging.
    // Must be on the main branch to run git merge --squash.
    if (getWorktreeOriginalCwd()) {
      const prevCwd = process.cwd();
      process.chdir(basePath);
      nudgeGitBranchCache(prevCwd);
      clearWorktreeOriginalCwd();
    }

    // --- Deterministic merge path (preferred) ---
    // Try a direct squash-merge first. Only fall back to LLM on conflict.
    const commitType = inferCommitType(name);
    const commitMessage = `${commitType}: merge worktree ${name}\n\nGSD-Worktree: ${name}`;

    try {
      mergeWorktreeToMain(basePath, name, commitMessage, undefined, mainBranch);
      // A merged `.gsd` file is not authority: render the project-root
      // projections from the database after the merge. A repository with no
      // project database has no GSD state to render.
      try {
        if (existsSync(contract.projectDb)) {
          const { rebuildMarkdownProjectionsFromDb } = await import("./commands-maintenance.js");
          await rebuildMarkdownProjectionsFromDb(basePath);
        }
      } catch (err) {
        ctx.ui.notify(
          `Projections were not rendered after the merge: ${err instanceof Error ? err.message : String(err)}. Run /gsd rebuild markdown.`,
          "warning",
        );
      }
      ctx.ui.notify(
        [
          `${CLR.ok("✓")} Merged ${CLR.name(name)} → ${CLR.branch(mainBranch)} ${CLR.muted("(deterministic squash)")}`,
          "",
          `  ${totalChanges} file${totalChanges === 1 ? "" : "s"} changed, ${CLR.ok(`+${totalAdded}`)} ${RED}-${totalRemoved}${RESET} lines`,
          `  ${CLR.muted("commit:")} ${commitMessage}`,
        ].join("\n"),
        "info",
      );
      return;
    } catch (mergeErr) {
      const mergeMsg = mergeErr instanceof Error ? mergeErr.message : String(mergeErr);
      const isConflict = /conflict/i.test(mergeMsg);

      if (isConflict) {
        // Abort the failed merge so the working tree is clean for LLM retry
        try {
          nativeMergeAbort(basePath);
        } catch { /* already clean */ }

        ctx.ui.notify(
          `${CLR.muted("Deterministic merge hit conflicts — falling back to LLM-guided merge.")}`,
          "warning",
        );
        // Fall through to LLM dispatch below
      } else {
        // Non-conflict error — surface it directly, don't fall back
        ctx.ui.notify(`Failed to merge: ${mergeMsg}`, "error");
        return;
      }
    }

    // --- LLM fallback path (conflict resolution) ---
    // Format file lists for the prompt
    const formatFiles = (files: string[]) =>
      files.length > 0 ? files.map(f => `- \`${f}\``).join("\n") : "_(none)_";

    // Load and populate the merge prompt
    const wtPath = worktreePath(basePath, name);
    const prompt = loadPrompt("worktree-merge", {
      worktreeName: name,
      worktreeBranch: branch,
      mainBranch,
      mainTreePath: basePath,
      worktreePath: wtPath,
      commitLog: commitLog || "(no commits)",
      addedFiles: formatFiles(diffSummary.added),
      modifiedFiles: formatFiles(diffSummary.modified),
      removedFiles: formatFiles(diffSummary.removed),
      codeDiff: codeDiff || "(no code changes)",
    });

    // Dispatch to the LLM. The projections are rendered when its merge commit lands.
    setPendingLlmMerge({ basePath, head: readCommittedHeadSha(basePath) });
    pi.sendMessage(
      {
        customType: "gsd-worktree-merge",
        content: prompt,
        display: false,
      },
      { triggerTurn: true },
    );

    ctx.ui.notify(
      `${CLR.ok("✓")} Merge helper started for ${CLR.name(name)} ${CLR.muted(`(${codeChanges} code + ${gsdChanges} GSD artifact change${totalChanges === 1 ? "" : "s"})`)}`,
      "info",
    );
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    ctx.ui.notify(`Failed to start merge: ${msg}`, "error");
  }
}

async function handleImportDb(
  basePath: string,
  name: string,
  ctx: ExtensionCommandContext,
): Promise<void> {
  try {
    const contract = resolveGsdPathContract(worktreePath(basePath, name), basePath);
    const wtDbPath = worktreeOwnDbPath(contract.workRoot);
    const outcome = wtDbPath === null ? "absent" : await importWorktreeLocalDb(contract.projectDb, wtDbPath, (preview) => {
      const { conflicts, statusChanges, adoptionStatusChanges, error: _error, ...counts } = preview;
      const rows = Object.entries(counts).filter(([, count]) => count > 0);
      return showConfirm(ctx, {
        title: "Import worktree database",
        message: [
          `Import ${CLR.path(wtDbPath)} into the project database?`,
          "",
          rows.length > 0 ? "  Rows that change in the project database:" : "  No project row changes.",
          ...rows.map(([table, count]) => `    ${table}: ${count}`),
          ...(statusChanges.length > 0
            ? ["", "  Status changes in the project database:", ...statusChanges.map((c) => `    ${c}`)]
            : []),
          ...(adoptionStatusChanges.length > 0
            ? ["", "  Worktree statuses that the import changes to adopt the rows:", ...adoptionStatusChanges.map((c) => `    ${c}`)]
            : []),
          ...(conflicts.length > 0
            ? ["", "  Changed on both sides (the worktree value replaces the project value):", ...conflicts.map((c) => `    ${c}`)]
            : []),
        ].join("\n"),
        confirmLabel: "Import",
        declineLabel: "Cancel",
      });
    });
    if (outcome === "absent") {
      ctx.ui.notify(`Worktree ${CLR.name(name)} has no database of its own. Nothing to import.`, "info");
      return;
    }
    if (outcome === "cancelled") {
      ctx.ui.notify("Import cancelled. No database changes made.", "info");
      return;
    }
    const { rebuildMarkdownProjectionsFromDb } = await import("./commands-maintenance.js");
    const rebuilt = await rebuildMarkdownProjectionsFromDb(basePath);
    ctx.ui.notify(
      [
        `${CLR.ok("✓")} Imported the database of worktree ${CLR.name(name)}. The file was kept as ${CLR.path(`${wtDbPath}.imported`)}.`,
        `  The project database before the import was saved as ${CLR.path(outcome.backupPath)}.`,
        ...rebuilt.errors.map((error) => `  projection: ${error}`),
      ].join("\n"),
      rebuilt.errors.length > 0 ? "warning" : "info",
    );
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    ctx.ui.notify(`Failed to import the worktree database: ${msg}`, "error");
  }
}

async function handleRemove(
  basePath: string,
  name: string,
  ctx: ExtensionCommandContext,
): Promise<void> {
  try {
    const mainBase = getWorktreeOriginalCwd() ?? basePath;

    // Validate the worktree exists before attempting removal
    const worktrees = listWorktrees(mainBase);
    const wt = worktrees.find(w => w.name === name);
    if (!wt) {
      ctx.ui.notify(`Worktree "${name}" not found. Run /worktree list to see available worktrees.`, "warning");
      return;
    }

    const confirmed = await showConfirm(ctx, {
      title: "Remove Worktree",
      message: `Remove worktree ${CLR.name(name)} and delete branch ${CLR.branch(wt.branch)}?`,
      confirmLabel: "Remove",
      declineLabel: "Cancel",
    });
    if (!confirmed) {
      ctx.ui.notify("Cancelled.", "info");
      return;
    }

    const prevCwd = process.cwd();
    const removal = removeWorktreeGuarded(mainBase, wt);

    // If we were in that worktree, removeWorktree chdir'd us out — clear tracking
    if (getWorktreeOriginalCwd() && process.cwd() !== prevCwd) {
      nudgeGitBranchCache(prevCwd);
      clearWorktreeOriginalCwd();
    }

    const unremoved = formatUnremovedWorktreeReason(removal);
    if (unremoved) {
      ctx.ui.notify(
        removal.status === "partial"
          ? `Worktree ${CLR.name(name)} was only partially removed: ${unremoved}`
          : `Worktree ${CLR.name(name)} was not removed: ${unremoved}`,
        "warning",
      );
      return;
    }

    ctx.ui.notify(`${CLR.ok("✓")} Worktree ${CLR.name(name)} removed${nativeBranchExists(mainBase, wt.branch) ? "" : CLR.muted(" (branch deleted)")}.`, "info");
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    ctx.ui.notify(`Failed to remove worktree: ${msg}`, "error");
  }
}

async function handleRemoveAll(
  basePath: string,
  ctx: ExtensionCommandContext,
): Promise<void> {
  try {
    const mainBase = getWorktreeOriginalCwd() ?? basePath;
    const worktrees = listWorktrees(mainBase);

    if (worktrees.length === 0) {
      ctx.ui.notify("No worktrees to remove.", "info");
      return;
    }

    const names = worktrees.map(w => w.name);
    const confirmed = await showConfirm(ctx, {
      title: "Remove All Worktrees",
      message: `Remove ${worktrees.length} worktree${worktrees.length === 1 ? "" : "s"} and delete their branches?\n\n${names.map(n => `  • ${CLR.name(n)}`).join("\n")}`,
      confirmLabel: "Remove all",
      declineLabel: "Cancel",
    });
    if (!confirmed) {
      ctx.ui.notify("Cancelled.", "info");
      return;
    }

    const prevCwd = process.cwd();
    const removed: string[] = [];
    const failed: string[] = [];
    const unremoved: string[] = [];

    for (const wt of worktrees) {
      try {
        const reason = formatUnremovedWorktreeReason(removeWorktreeGuarded(mainBase, wt));
        if (reason) {
          unremoved.push(`${CLR.name(wt.name)} (${reason})`);
        } else {
          removed.push(wt.name);
        }
      } catch {
        failed.push(wt.name);
      }
    }

    // If we were in a worktree that got removed, clear tracking
    if (getWorktreeOriginalCwd() && process.cwd() !== prevCwd) {
      nudgeGitBranchCache(prevCwd);
      clearWorktreeOriginalCwd();
    }

    const lines: string[] = [];
    if (removed.length > 0) lines.push(`${CLR.ok("✓")} Removed: ${removed.map(n => CLR.name(n)).join(", ")}`);
    if (failed.length > 0) lines.push(`${CLR.warn("✗")} Failed: ${failed.map(n => CLR.name(n)).join(", ")}`);
    for (const entry of unremoved) lines.push(`${CLR.warn("✗")} Not removed: ${entry}`);
    ctx.ui.notify(lines.join("\n"), failed.length > 0 || unremoved.length > 0 ? "warning" : "info");
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    ctx.ui.notify(`Failed to remove worktrees: ${msg}`, "error");
  }
}
