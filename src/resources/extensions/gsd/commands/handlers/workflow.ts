import type { CommandAPI } from "../index.js";
import type { ExtensionCommandContext } from "@gsd/pi-coding-agent";

import { existsSync, mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";

import { canonicalPath, statePath, StatePathError } from "../../safe-path.js";
import { handleQuick } from "../../quick.js";
import { showDiscuss, showHeadlessMilestoneCreation, showQueue } from "../../guided-flow.js";
import { handleStart, handleTemplates, dispatchMarkdownPhasePlugin } from "../../commands-workflow-templates.js";
import { deriveState } from "../../state.js";
import { discardMilestone, isParked, parkMilestone, unparkMilestone } from "../../milestone-actions.js";
import { setPlanningDepth } from "../../planning-depth.js";
import { normalizeDiscussTarget } from "../../milestone-ids.js";
import { currentDirectoryRoot, projectRoot } from "../context.js";
import { createRun, listRuns, loadRunDefinition, openRunForResume } from "../../run-manager.js";
import { CustomWorkflowEngine, readFrozenDefinition } from "../../custom-workflow-engine.js";
import { allowProjectCommands } from "../../project-commands-start.js";
import {
  setActiveEngineId,
  setActiveRunDir,
  startAutoDetached,
  pauseAuto,
  isAutoActive,
  getActiveEngineId,
} from "../../auto.js";
import { validateDefinition } from "../../definition-loader.js";
import {
  formatPluginInfo,
  listPluginsFormatted,
  projectWorkflowDirs,
  ProjectWorkflowError,
  resolvePlugin,
  skippedWorkflow,
  type WorkflowPlugin,
} from "../../workflow-plugins.js";
import { dispatchOneshot } from "../../workflow-dispatch.js";
import { showConfirm } from "../../../shared/tui.js";
import { filesReason } from "../../../../shared/project-notice.js";
import {
  fetchWorkflowSource,
  globalInstallDir,
  inferPluginName,
  installPlugin,
  previewContent,
  projectInstallDir,
  resolveSourceUrl,
  uninstallPlugin,
  validateFetchedContent,
} from "../../workflow-install.js";

/**
 * Parse optional `/gsd discuss` targeting args.
 *
 * Supports positional targets (`M014`, `M014/S03`) and flag variants:
 * `--milestone M014` or `--slice M014/S03`.
 */
function parseDiscussArgs(args: string): { target: string | null; error: string | null } {
  const trimmed = args.trim();
  if (!trimmed) return { target: null, error: null };
  const tokens = trimmed.split(/\s+/).filter(Boolean);
  if (tokens.length === 1 && !tokens[0].startsWith("--")) {
    return { target: normalizeDiscussTarget(tokens[0]), error: null };
  }
  const milestoneFlag = tokens.indexOf("--milestone");
  const sliceFlag = tokens.indexOf("--slice");
  if (milestoneFlag >= 0 && sliceFlag >= 0) {
    return {
      target: null,
      error: "Flags --milestone and --slice are mutually exclusive. Provide only one.",
    };
  }
  if (milestoneFlag >= 0) {
    const target = tokens[milestoneFlag + 1];
    if (!target || target.startsWith("--")) {
      return { target: null, error: "Missing value for --milestone. Usage: /gsd discuss --milestone M014" };
    }
    if (target.includes("/")) {
      return { target: null, error: "Invalid --milestone value. Usage: /gsd discuss --milestone M014" };
    }
    return { target: normalizeDiscussTarget(target), error: null };
  }
  if (sliceFlag >= 0) {
    const target = tokens[sliceFlag + 1];
    if (!target || target.startsWith("--")) {
      return { target: null, error: "Missing value for --slice. Usage: /gsd discuss --slice M014/S03" };
    }
    if (!target.includes("/")) {
      return { target: null, error: "Invalid --slice value. Usage: /gsd discuss --slice M014/S03" };
    }
    return { target: normalizeDiscussTarget(target), error: null };
  }
  return { target: null, error: `Unknown discuss arguments: "${trimmed}"` };
}
export const _parseDiscussArgsForTest = parseDiscussArgs;

/**
 * Parse optional `/gsd park` args.
 *
 * Documented form is `/gsd park [id] [reason]`. `--flag` tokens are extracted
 * so they cannot be swallowed into the milestone id; the first positional
 * token is the id and the remaining positionals form the reason (#2257).
 */
function parseParkArgs(args: string): { id: string | null; reason: string } {
  const positionals = args.split(/\s+/).filter((t) => t && !t.startsWith("--"));
  const id = positionals[0] ?? null;
  const reason = positionals.slice(1).join(" ").replace(/^["']|["']$/g, "");
  return { id, reason };
}
export const _parseParkArgsForTest = parseParkArgs;

/**
 * Refuses interactive commands that mutate durable .gsd/ planning state while
 * auto-mode holds the worktree. Returns true if the command was blocked and
 * the caller should return immediately; false if it is safe to proceed.
 *
 * Auto-mode's squash merge performs a pre-merge dirty-tree check; concurrent
 * writes by interactive commands between that check and the merge itself
 * cause __dirty_working_tree__ failures (#4704).
 */
function requireNotAutoActive(commandName: string, ctx: ExtensionCommandContext): boolean {
  if (!isAutoActive()) return false;
  ctx.ui.notify(
    `${commandName} cannot run while auto-mode is active.\n` +
    `Stop auto-mode first with /gsd stop, then run ${commandName}.`,
    "error",
  );
  return true;
}

// Park, unpark, discard and the custom workflow run commands run Domain
// Operations, so a cold session must open the database first (#3385: commands
// can arrive before anything opened it).
async function blockWithoutDb(commandName: string, basePath: string, ctx: ExtensionCommandContext): Promise<boolean> {
  const { ensureDbOpen } = await import("../../bootstrap/dynamic-tools.js");
  if (await ensureDbOpen(basePath)) return false;
  ctx.ui.notify(`${commandName}: GSD database is not available.`, "error");
  return true;
}

/**
 * A workflow run can be the first GSD command in a project. Create the state
 * directory so the database of the run rows can be created; auto-mode start
 * then moves the directory to external state, as it does for any project.
 */
async function blockRunWithoutDb(commandName: string, basePath: string, ctx: ExtensionCommandContext): Promise<boolean> {
  mkdirSync(join(basePath, ".gsd"), { recursive: true });
  return blockWithoutDb(commandName, basePath, ctx);
}

// ─── Custom Workflow Subcommands ─────────────────────────────────────────

const RESERVED_SUBCOMMANDS = new Set([
  "new", "run", "list", "validate", "pause", "resume", "approve",
  "info", "install", "uninstall",
]);

const HEADLESS_CHAIN_AUTO_FLAG = "--headless-chain-auto";

const WORKFLOW_USAGE = [
  "Usage: /gsd workflow [<name> | <subcommand>]",
  "",
  "  <name> [args]     — Run a plugin directly (resolves project/global/bundled)",
  "  new               — Create a new workflow definition (via skill)",
  "  run <name> [k=v]  — Explicit YAML run (creates a new run dir)",
  "  list [name]       — List workflow runs (optionally filtered by name)",
  "  resume <name>/<timestamp> — Resume a workflow run (also after a crash)",
  "  approve <name>/<timestamp> <step> — Approve a step that waits for review",
  "  info <name>       — Show plugin details (source, mode, phases)",
  "  install <source>  — Install a plugin from a URL / gist: / gh:",
  "  uninstall <name>  — Remove an installed plugin",
  "  validate <name>   — Validate a workflow definition YAML",
  "  pause             — Pause custom workflow auto-mode",
  "  resume            — Resume paused custom workflow auto-mode",
].join("\n");

function splitWorkflowRunArgs(input: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let escapeNext = false;

  for (const ch of input) {
    if (escapeNext) {
      current += ch;
      escapeNext = false;
      continue;
    }

    if (ch === "\\") {
      escapeNext = true;
      continue;
    }

    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }

    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
      continue;
    }

    current += ch;
  }

  if (escapeNext) current += "\\";
  if (current) tokens.push(current);
  return tokens;
}

export function parseWorkflowRunArgs(args: string): { defName: string; overrides: Record<string, string> } {
  const parts = splitWorkflowRunArgs(args);
  const defName = parts[0] ?? "";
  const overrides: Record<string, string> = {};
  for (let i = 1; i < parts.length; i++) {
    const eqIdx = parts[i].indexOf("=");
    if (eqIdx > 0) {
      overrides[parts[i].slice(0, eqIdx)] = parts[i].slice(eqIdx + 1);
    }
  }
  return { defName, overrides };
}

/**
 * Parse every token as an optional `k=v` override. Use when the workflow name
 * is already known (e.g., direct `/gsd workflow <name> ...` dispatch) so the
 * first token isn't eaten as a def name.
 */
export function parseWorkflowOverridesOnly(args: string): Record<string, string> {
  const parts = splitWorkflowRunArgs(args);
  const overrides: Record<string, string> = {};
  for (const part of parts) {
    const eqIdx = part.indexOf("=");
    if (eqIdx > 0) {
      overrides[part.slice(0, eqIdx)] = part.slice(eqIdx + 1);
    }
  }
  return overrides;
}

/** The message about an error. A text about the project's yes stands alone. */
function failureText(prefix: string, err: unknown): string {
  if (err instanceof ProjectWorkflowError) return err.message;
  return `${prefix}: ${err instanceof Error ? err.message : String(err)}`;
}

/**
 * Dispatch a resolved plugin according to its declared mode.
 */
async function dispatchPluginByMode(
  plugin: WorkflowPlugin,
  args: string,
  ctx: ExtensionCommandContext,
  pi: CommandAPI,
): Promise<void> {
  switch (plugin.meta.mode) {
    case "oneshot": {
      dispatchOneshot(plugin, pi, args.trim());
      ctx.ui.notify(`Running oneshot workflow: ${plugin.meta.displayName}`, "info");
      return;
    }

    case "yaml-step": {
      const overrides = parseWorkflowOverridesOnly(args);
      try {
        const base = projectRoot();
        if (await blockRunWithoutDb(`/gsd workflow ${plugin.name}`, base, ctx)) return;
        const workflow = { definition: loadRunDefinition(base, plugin.name), own: plugin.source === "global" };
        // Before the run exists, so a no leaves nothing behind.
        if (!(await allowProjectCommands(ctx, base, { workflow, who: "The workflow" }))) return;
        const runDir = createRun(base, plugin.name, Object.keys(overrides).length > 0 ? overrides : undefined);
        setActiveEngineId("custom");
        setActiveRunDir(runDir);
        ctx.ui.notify(`Created workflow run: ${plugin.name}\nRun dir: ${runDir}`, "info");
        const accepted = startAutoDetached(ctx, pi, base, false);
        pi.onAutoStart?.(accepted);
      } catch (err) {
        setActiveEngineId(null);
        setActiveRunDir(null);
        ctx.ui.notify(failureText(`Failed to run workflow "${plugin.name}"`, err), "error");
      }
      return;
    }

    case "markdown-phase": {
      if (isAutoActive()) {
        ctx.ui.notify(
          "Cannot start a markdown-phase workflow while auto-mode is running.\n" +
          "Run /gsd pause first.",
          "error",
        );
        return;
      }
      // Delegate to commands-workflow-templates which handles branch + state file.
      dispatchMarkdownPhasePlugin(plugin, args.trim(), ctx, pi);
      return;
    }

    case "auto-milestone": {
      ctx.ui.notify(
        `'${plugin.name}' runs via the full milestone pipeline.\n` +
        `Use /gsd auto or /gsd start ${plugin.name}.`,
        "info",
      );
      return;
    }
  }
}

async function handleCustomWorkflow(
  sub: string,
  ctx: ExtensionCommandContext,
  pi: CommandAPI,
): Promise<boolean> {
  // Bare `/gsd workflow` — list plugins
  if (!sub) {
    const base = projectRoot();
    const listing = listPluginsFormatted(base);
    ctx.ui.notify(listing, "info");
    return true;
  }

  // Split into head + rest for subcommand detection.
  const spaceIdx = sub.indexOf(" ");
  const head = (spaceIdx === -1 ? sub : sub.slice(0, spaceIdx)).trim();
  const rest = spaceIdx === -1 ? "" : sub.slice(spaceIdx + 1).trim();

  // ── new ──
  if (head === "new") {
    ctx.ui.notify("Use the create-workflow skill: /skill create-workflow", "info");
    return true;
  }

  // ── run <name> [param=value ...] ──
  if (head === "run") {
    if (!rest) {
      ctx.ui.notify("Usage: /gsd workflow run <name> [param=value ...]", "error");
      return true;
    }
    const { defName, overrides } = parseWorkflowRunArgs(rest);
    try {
      const base = projectRoot();
      // An unknown definition name fails here, before the database is opened.
      const definition = loadRunDefinition(base, defName);
      if (await blockRunWithoutDb("/gsd workflow run", base, ctx)) return true;
      const workflow = { definition, own: resolvePlugin(base, defName)?.source === "global" };
      if (!(await allowProjectCommands(ctx, base, { workflow, who: "The workflow" }))) return true;
      const runDir = createRun(base, defName, Object.keys(overrides).length > 0 ? overrides : undefined);
      setActiveEngineId("custom");
      setActiveRunDir(runDir);
      ctx.ui.notify(`Created workflow run: ${defName}\nRun dir: ${runDir}`, "info");
      const accepted = startAutoDetached(ctx, pi, base, false);
      pi.onAutoStart?.(accepted);
    } catch (err) {
      setActiveEngineId(null);
      setActiveRunDir(null);
      ctx.ui.notify(failureText(`Failed to run workflow "${defName}"`, err), "error");
    }
    return true;
  }

  // ── list [name] — list YAML runs ──
  if (head === "list") {
    const base = projectRoot();
    // The run rows decide which runs are imported. A project with no state directory has no runs.
    if (existsSync(join(base, ".gsd")) && await blockWithoutDb("/gsd workflow list", base, ctx)) return true;
    const runs = listRuns(base, rest || undefined);
    if (runs.length === 0) {
      ctx.ui.notify("No workflow runs found.", "info");
      return true;
    }
    const lines = runs.map((r) => {
      const stepInfo = `${r.steps.completed}/${r.steps.total} steps`;
      const notImported = r.imported ? "" : " — not imported";
      return `• ${r.name} [${r.timestamp}] — ${r.status} (${stepInfo})${notImported}`;
    });
    ctx.ui.notify(lines.join("\n"), "info");
    return true;
  }

  // ── info <name> ──
  if (head === "info") {
    if (!rest) {
      ctx.ui.notify("Usage: /gsd workflow info <name>", "error");
      return true;
    }
    const base = projectRoot();
    const plugin = resolvePlugin(base, rest);
    if (!plugin) {
      const skipped = skippedWorkflow(base, rest, "is not shown");
      ctx.ui.notify(skipped?.message ?? `Plugin not found: ${rest}\nRun /gsd workflow to list plugins.`, "error");
      return true;
    }
    ctx.ui.notify(formatPluginInfo(plugin), "info");
    return true;
  }

  // ── install <source> [--project] [--name <override>] ──
  if (head === "install") {
    if (!rest) {
      ctx.ui.notify(
        "Usage: /gsd workflow install <source> [--project] [--name <n>]\n\n" +
        "Sources:\n" +
        "  https://…/path/workflow.yaml\n" +
        "  gist:<id>\n" +
        "  gh:owner/repo/path[@ref]",
        "error",
      );
      return true;
    }

    const tokens = rest.split(/\s+/);
    let source = "";
    let scope: "global" | "project" = "global";
    let nameOverride: string | undefined;
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      if (t === "--project") scope = "project";
      else if (t === "--name") nameOverride = tokens[++i];
      else if (t && !source) source = t;
    }

    const base = projectRoot();
    if (scope === "project" && projectWorkflowDirs(base).length === 0) {
      ctx.ui.notify(
        `Nothing was installed: the workflow files of a project need the project's yes. Reason: ${filesReason(base)}\n` +
        "Without --project, GSD installs the workflow for you, in all projects.",
        "error",
      );
      return true;
    }
    try {
      const url = resolveSourceUrl(source);
      ctx.ui.notify(`Fetching ${url}…`, "info");
      const fetched = await fetchWorkflowSource(url);
      validateFetchedContent(fetched);
      const name = nameOverride ? nameOverride.trim().toLowerCase() : inferPluginName(fetched);
      if (!name) throw new Error("Could not infer plugin name. Use --name <n>.");

      const target = scope === "global"
        ? { scope: "global" as const, dir: globalInstallDir() }
        : { scope: "project" as const, dir: projectInstallDir(base) };

      const preview = previewContent(fetched.content, 20);
      const summary = [
        `Install workflow plugin:`,
        `  Source:    ${fetched.url}`,
        `  Name:      ${name}`,
        `  Format:    ${fetched.ext.slice(1)}`,
        `  Target:    ${join(target.dir, `${name}${fetched.ext}`)}`,
        `  Scope:     ${target.scope}`,
        "",
        `Preview (first 20 lines):`,
        "  " + preview.split("\n").join("\n  "),
        "",
        `Proceeding with install. Run /gsd workflow uninstall ${name} to revert.`,
      ].join("\n");
      ctx.ui.notify(summary, "info");

      const result = installPlugin(target, fetched, name);
      ctx.ui.notify(
        `✓ Installed plugin "${result.name}" (${result.ext.slice(1)}) to ${result.path}`,
        "info",
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      ctx.ui.notify(`Failed to install: ${msg}`, "error");
    }
    return true;
  }

  // ── uninstall <name> ──
  if (head === "uninstall") {
    if (!rest) {
      ctx.ui.notify("Usage: /gsd workflow uninstall <name>", "error");
      return true;
    }
    const base = projectRoot();
    const result = uninstallPlugin(base, rest.trim());
    if (!result.removed) {
      ctx.ui.notify(
        `No installed plugin named "${rest}" found in ${globalInstallDir()} or ${projectInstallDir(base)}.`,
        "error",
      );
      return true;
    }
    const warning = result.warnedNotInProvenance
      ? " (no provenance record — was this hand-authored?)"
      : "";
    ctx.ui.notify(`✓ Removed ${result.path}${warning}`, "info");
    return true;
  }

  // ── validate <name> ──
  if (head === "validate") {
    if (!rest) {
      ctx.ui.notify("Usage: /gsd workflow validate <name>", "error");
      return true;
    }
    const base = projectRoot();
    const plugin = resolvePlugin(base, rest);

    if (plugin?.format !== "yaml") {
      const skipped = plugin ? undefined : skippedWorkflow(base, rest, "is not checked");
      ctx.ui.notify(
        skipped?.message ?? `Definition not found: no YAML workflow has the name "${rest}". Run /gsd workflow to list workflows.`,
        "error",
      );
      return true;
    }

    let raw: string;
    try {
      raw = readFileSync(plugin.path, "utf-8");
    } catch (err) {
      ctx.ui.notify(
        `Failed to read definition: ${err instanceof Error ? err.message : String(err)}`,
        "error",
      );
      return true;
    }

    try {
      const parsed = parseYaml(raw);
      const result = validateDefinition(parsed);
      if (result.valid) {
        ctx.ui.notify(`✓ "${rest}" is a valid workflow definition (${plugin.path}).`, "info");
      } else {
        ctx.ui.notify(`✗ "${rest}" has errors:\n  - ${result.errors.join("\n  - ")}`, "error");
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      ctx.ui.notify(`Failed to validate "${rest}": ${msg}`, "error");
    }
    return true;
  }

  // ── pause ──
  if (head === "pause" && !rest) {
    const engineId = getActiveEngineId();
    if (engineId === "dev" || engineId === null) {
      ctx.ui.notify("No custom workflow is running. Use /gsd pause for dev workflow.", "error");
      return true;
    }
    if (!isAutoActive()) {
      ctx.ui.notify("Auto-mode is not active.", "error");
      return true;
    }
    await pauseAuto(ctx, pi, "user_request");
    ctx.ui.notify("Custom workflow paused.", "info");
    return true;
  }

  // ── resume <name>/<timestamp> — resume a run from its database rows ──
  if (head === "resume" && rest) {
    if (requireNotAutoActive("/gsd workflow resume", ctx)) return true;
    try {
      const base = projectRoot();
      if (await blockWithoutDb("/gsd workflow resume", base, ctx)) return true;
      const runDir = openRunForResume(base, rest);
      const workflow = { definition: readFrozenDefinition(runDir) };
      if (!(await allowProjectCommands(ctx, base, { workflow, who: "The workflow" }))) return true;
      setActiveEngineId("custom");
      setActiveRunDir(runDir);
      ctx.ui.notify(`Resuming workflow run: ${rest}`, "info");
      const accepted = startAutoDetached(ctx, pi, base, false);
      pi.onAutoStart?.(accepted);
    } catch (err) {
      setActiveEngineId(null);
      setActiveRunDir(null);
      ctx.ui.notify(failureText(`Failed to resume workflow run "${rest}"`, err), "error");
    }
    return true;
  }

  // ── approve <name>/<timestamp> <step> — the operator decides a step that waits for review ──
  if (head === "approve") {
    const [runId, stepId, ...extra] = rest.split(/\s+/).filter(Boolean);
    if (!runId || !stepId || extra.length > 0) {
      ctx.ui.notify("Usage: /gsd workflow approve <name>/<timestamp> <step>", "error");
      return true;
    }
    if (requireNotAutoActive("/gsd workflow approve", ctx)) return true;
    try {
      const base = projectRoot();
      if (await blockWithoutDb("/gsd workflow approve", base, ctx)) return true;
      await new CustomWorkflowEngine(openRunForResume(base, runId)).approveStep(stepId);
      ctx.ui.notify(
        `Approved step "${stepId}" of workflow run ${runId}.\nContinue the run: /gsd workflow resume ${runId}`,
        "info",
      );
    } catch (err) {
      ctx.ui.notify(failureText(`Failed to approve step "${stepId}" of workflow run "${runId}"`, err), "error");
    }
    return true;
  }

  // ── resume ──
  if (head === "resume" && !rest) {
    const engineId = getActiveEngineId();
    if (engineId === "dev" || engineId === null) {
      ctx.ui.notify("No custom workflow to resume. Use /gsd auto for dev workflow.", "error");
      return true;
    }
    const accepted = startAutoDetached(ctx, pi, projectRoot(), false);
    pi.onAutoStart?.(accepted);
    void accepted.then((ok) => { if (ok) ctx.ui.notify("Custom workflow resumed.", "info"); });
    return true;
  }

  // ── Direct dispatch: /gsd workflow <name> [args] ──
  // If the first token isn't a reserved subcommand, resolve it as a plugin.
  if (!RESERVED_SUBCOMMANDS.has(head)) {
    const base = projectRoot();
    const plugin = resolvePlugin(base, head);
    if (plugin) {
      await dispatchPluginByMode(plugin, rest, ctx, pi);
      return true;
    }
    const skipped = skippedWorkflow(base, head, "did not start");
    if (skipped) {
      ctx.ui.notify(skipped.message, "error");
      return true;
    }
  }

  // Unknown subcommand — show usage
  ctx.ui.notify(`Unknown workflow subcommand or plugin: "${head}"\n\n${WORKFLOW_USAGE}`, "error");
  return true;
}

export async function handleWorkflowCommand(trimmed: string, ctx: ExtensionCommandContext, pi: CommandAPI): Promise<boolean> {
  // ── /gsd do — natural language routing (must be early to route to other commands) ──
  if (trimmed === "do" || trimmed.startsWith("do ")) {
    if (requireNotAutoActive("/gsd do", ctx)) return true;
    const { handleDo } = await import("../../commands-do.js");
    await handleDo(trimmed.replace(/^do\s*/, "").trim(), ctx, pi);
    return true;
  }
  // ── Backlog management ──
  if (trimmed === "backlog" || trimmed.startsWith("backlog ")) {
    if (requireNotAutoActive("/gsd backlog", ctx)) return true;
    const { handleBacklog } = await import("../../commands-backlog.js");
    await handleBacklog(trimmed.replace(/^backlog\s*/, "").trim(), ctx, pi);
    return true;
  }
  // ── Custom workflow commands (`/gsd workflow ...`) ──
  if (trimmed === "workflow" || trimmed.startsWith("workflow ")) {
    const sub = trimmed.slice("workflow".length).trim();
    return handleCustomWorkflow(sub, ctx, pi);
  }

  if (trimmed === "queue") {
    if (requireNotAutoActive("/gsd queue", ctx)) return true;
    await showQueue(ctx, pi, projectRoot());
    return true;
  }
  if (trimmed === "discuss") {
    if (requireNotAutoActive("/gsd discuss", ctx)) return true;
    await showDiscuss(ctx, pi, projectRoot());
    return true;
  }
  if (trimmed.startsWith("discuss ")) {
    if (requireNotAutoActive("/gsd discuss", ctx)) return true;
    const args = trimmed.replace(/^discuss\s*/, "").trim();
    const parsed = parseDiscussArgs(args);
    if (parsed.error) {
      ctx.ui.notify(parsed.error, "error");
      return true;
    }
    await showDiscuss(ctx, pi, projectRoot(), { target: parsed.target ?? undefined });
    return true;
  }
  if (trimmed === "quick" || trimmed.startsWith("quick ")) {
    if (requireNotAutoActive("/gsd quick", ctx)) return true;
    await handleQuick(trimmed.replace(/^quick\s*/, "").trim(), ctx, pi);
    return true;
  }
  if (trimmed === "new-milestone" || trimmed.startsWith("new-milestone ")) {
    if (requireNotAutoActive("/gsd new-milestone", ctx)) return true;
    const basePath = projectRoot();
    const args = trimmed.replace(/^new-milestone\s*/, "").trim();
    const words = args.split(/\s+/);
    const hashIndex = words.indexOf("--headless-context-sha256");
    let verified: { root: string; bytes: Buffer } | undefined;
    if (hashIndex !== -1) {
      const { createHash } = await import("node:crypto");
      // The parent writes in the launch folder, including in a subfolder or worktree.
      let root: string;
      let headlessContextPath: string;
      try {
        root = canonicalPath(join(currentDirectoryRoot(), ".gsd"));
        headlessContextPath = statePath(root, "file", "runtime", "headless-context.md");
      } catch (error) {
        ctx.ui.notify((error as Error).message, "error");
        return true;
      }
      let brief: Buffer | undefined;
      try { brief = readFileSync(headlessContextPath); } catch { /* Report a missing brief below. */ }
      if (!brief || createHash("sha256").update(brief).digest("hex") !== words[hashIndex + 1]) {
        ctx.ui.notify("The brief of this run is missing or was changed. Start `gsd headless new-milestone` again.", "error");
        return true;
      }
      verified = { root, bytes: brief };
    }
    if (words.includes("--deep")) {
      setPlanningDepth(basePath, "deep");
      ctx.ui.notify("Deep planning mode enabled (.gsd/PREFERENCES.md updated).", "info");
    }
    if (verified) {
      try {
        unlinkSync(statePath(verified.root, "entry", "runtime", "headless-context.md"));
      } catch (error) {
        if (error instanceof StatePathError) {
          ctx.ui.notify(error.message, "error");
          return true;
        }
        // Ordinary cleanup failures are non-fatal.
      }
      const headlessChainAuto = words.includes(HEADLESS_CHAIN_AUTO_FLAG);
      await showHeadlessMilestoneCreation(ctx, pi, basePath, verified.bytes.toString("utf8"), {
        startAutoAfterReady: !headlessChainAuto,
        autoWillFollow: headlessChainAuto,
      });
    } else {
      const { showSmartEntry } = await import("../../guided-flow.js");
      await showSmartEntry(ctx, pi, basePath, { step: true });
    }
    return true;
  }
  if (trimmed === "new-project" || trimmed.startsWith("new-project ")) {
    // Direct entrypoint for new-project bootstrap.
    // Routes through showSmartEntry (same as new-milestone for first project),
    // but accepts --deep to opt into staged project-level discovery (deep mode).
    if (requireNotAutoActive("/gsd new-project", ctx)) return true;
    const basePath = currentDirectoryRoot();
    const args = trimmed.replace(/^new-project\s*/, "").trim();
    if (/(^|\s)--deep(\s|$)/.test(args)) {
      setPlanningDepth(basePath, "deep");
      ctx.ui.notify("Deep planning mode enabled (.gsd/PREFERENCES.md updated).", "info");
    }
    const { showSmartEntry } = await import("../../guided-flow.js");
    await showSmartEntry(ctx, pi, basePath, { step: true });
    return true;
  }
  if (trimmed === "start" || trimmed.startsWith("start ")) {
    await handleStart(trimmed.replace(/^start\s*/, "").trim(), ctx, pi);
    return true;
  }
  if (trimmed === "templates" || trimmed.startsWith("templates ")) {
    await handleTemplates(trimmed.replace(/^templates\s*/, "").trim(), ctx);
    return true;
  }
  if (trimmed === "park" || trimmed.startsWith("park ")) {
    if (requireNotAutoActive("/gsd park", ctx)) return true;
    const basePath = projectRoot();
    if (await blockWithoutDb("/gsd park", basePath, ctx)) return true;
    const arg = trimmed.replace(/^park\s*/, "").trim();
    const { id: parsedId, reason: parsedReason } = parseParkArgs(arg);
    let targetId = parsedId ?? "";
    if (!targetId) {
      const state = await deriveState(basePath);
      if (!state.activeMilestone) {
        ctx.ui.notify("No active milestone to park.", "error");
        return true;
      }
      targetId = state.activeMilestone.id;
    }
    if (isParked(targetId)) {
      ctx.ui.notify(`${targetId} is already parked. Use /gsd unpark ${targetId} to reactivate.`, "info");
      return true;
    }
    const reason = parsedReason || "Parked via /gsd park";
    let success: boolean;
    try {
      success = await parkMilestone(basePath, targetId, reason);
    } catch (err) {
      // #2255: the park did not take (e.g. DB sync failed) — surface it as an error.
      ctx.ui.notify(`Could not park ${targetId}: ${(err as Error).message}`, "error");
      return true;
    }
    ctx.ui.notify(
      success ? `Parked ${targetId}. Run /gsd unpark ${targetId} to reactivate.` : `Could not park ${targetId} — milestone not found.`,
      success ? "info" : "error",
    );
    return true;
  }
  if (trimmed === "unpark" || trimmed.startsWith("unpark ")) {
    if (requireNotAutoActive("/gsd unpark", ctx)) return true;
    const basePath = projectRoot();
    if (await blockWithoutDb("/gsd unpark", basePath, ctx)) return true;
    const arg = trimmed.replace(/^unpark\s*/, "").trim();
    let targetId = arg;
    if (!targetId) {
      const state = await deriveState(basePath);
      const parkedEntries = state.registry.filter((entry) => entry.status === "parked");
      if (parkedEntries.length === 0) {
        ctx.ui.notify("No parked milestones.", "info");
        return true;
      }
      if (parkedEntries.length === 1) {
        targetId = parkedEntries[0].id;
      } else {
        ctx.ui.notify(`Parked milestones: ${parkedEntries.map((entry) => entry.id).join(", ")}. Specify which to unpark: /gsd unpark <id>`, "info");
        return true;
      }
    }
    let success: boolean;
    try {
      success = await unparkMilestone(basePath, targetId);
    } catch (err) {
      ctx.ui.notify(`Could not unpark ${targetId}: ${(err as Error).message}`, "error");
      return true;
    }
    ctx.ui.notify(
      success ? `Unparked ${targetId}. It will resume its normal position in the queue.` : `Could not unpark ${targetId} — milestone not found or not parked.`,
      success ? "info" : "error",
    );
    return true;
  }
  if (trimmed === "discard" || trimmed.startsWith("discard ")) {
    if (requireNotAutoActive("/gsd discard", ctx)) return true;
    const args = trimmed.replace(/^discard\s*/, "").trim().split(/\s+/).filter(Boolean);
    if (args.length !== 1) {
      ctx.ui.notify("Usage: /gsd discard <milestone-id>", "error");
      return true;
    }
    const targetId = args[0]!;
    if (await blockWithoutDb("/gsd discard", projectRoot(), ctx)) return true;
    const confirmed = await showConfirm(ctx, {
      title: "Discard milestone?",
      message: `This will permanently delete ${targetId} and all its contents.`,
      confirmLabel: "Discard",
      declineLabel: "Cancel",
    });
    if (!confirmed) {
      ctx.ui.notify(`Discard of ${targetId} cancelled.`, "info");
      return true;
    }
    let success: boolean;
    try {
      success = await discardMilestone(projectRoot(), targetId);
    } catch (err) {
      ctx.ui.notify(`Could not discard ${targetId}: ${(err as Error).message}`, "error");
      return true;
    }
    ctx.ui.notify(
      success ? `Discarded ${targetId}.` : `Could not discard ${targetId} — milestone not found.`,
      success ? "info" : "error",
    );
    return true;
  }
  return false;
}
