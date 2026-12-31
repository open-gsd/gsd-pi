/**
 * MCP Status — `/gsd mcp` command handler.
 *
 * Shows configured MCP servers, their connection status, and available tools.
 *
 * Subcommands:
 *   /gsd mcp             — Overview of all servers (alias: /gsd mcp status)
 *   /gsd mcp status      — Same as bare /gsd mcp
 *   /gsd mcp check <srv> — Detailed status for a specific server
 *   /gsd mcp discover [srv] — Connect and list tools for a server
 *   /gsd mcp test <srv>  — Test handshake + tools/list for a server
 *   /gsd mcp enable <srv> / disable <srv> — Toggle local server exposure
 *   /gsd mcp import <srv> [as <name>] — Copy a discovered server into local config
 *   /gsd mcp init [dir]  — Write project-local GSD workflow MCP config
 */

import type { ExtensionCommandContext } from "@gsd/pi-coding-agent";

import { resolve } from "node:path";

import { ensureProjectWorkflowMcpConfig } from "./mcp-project-config.js";
import {
  deleteProjectLocalMcpServer,
  isHttpServerApproved,
  projectRefusalMessage,
  readMcpManagementStatus,
  setProjectLocalMcpServerDisabled,
  testMcpServerConnection,
  upsertProjectLocalMcpServer,
  type ManagedMcpConnectionTestResult,
  type ManagedMcpServerConfig,
  type ManagedMcpTransport,
} from "../mcp-client/manager.js";
import { trustRequiredMessage } from "../mcp-client/stdio-trust-store.js";

// ─── Types ──────────────────────────────────────────────────────────────────

export interface McpServerStatus {
  name: string;
  transport: ManagedMcpTransport;
  connected: boolean;
  available?: boolean;
  toolCount: number;
  error: string | undefined;
  disabled?: boolean;
  /** GSD does not start or contact the server until the user approves it; `error` says how to. */
  notApproved?: boolean;
  /** GSD does not start or contact the server, because the user said no to the project; `error` says why. */
  skipped?: boolean;
  sourcePath?: string;
  envWarnings?: string[];
}

export interface McpServerDetail extends McpServerStatus {
  tools: string[];
}

const MCP_STATUS_PROBE_TIMEOUT_MS = 10_000;

export function hasHostMcpTool(systemPrompt: string, serverName: string): boolean {
  const marker = `mcp__${serverName}__`;
  return systemPrompt.includes(marker);
}

export function formatMcpInitResult(
  status: "created" | "updated" | "unchanged",
  configPath: string,
  targetPath: string,
): string {
  const summary =
    status === "created"
      ? "Created project MCP config."
      : status === "updated"
        ? "Updated project MCP config."
        : "Project MCP config is already up to date.";

  return [
    summary,
    "",
    `Project: ${targetPath}`,
    `Config:   ${configPath}`,
    "",
    "MCP-capable clients can now load the GSD workflow and gsd-browser MCP servers from this folder.",
    "Pi Providers use built-in browser tools directly; this project config is for External MCP Clients.",
    "Restart or reconnect any client that already has this project open.",
  ].join("\n");
}

// ─── Formatters (exported for testing) ──────────────────────────────────────

export function formatMcpStatusReport(servers: McpServerStatus[]): string {
  if (servers.length === 0) {
    return [
      "No MCP servers configured.",
      "",
      "Add servers to .mcp.json, .gsd/mcp.json, or $GSD_HOME/mcp.json (default: ~/.gsd/mcp.json) to enable MCP integrations.",
      "Tip: run /gsd mcp init . to write the local GSD workflow MCP config.",
      "See: https://modelcontextprotocol.io/quickstart",
    ].join("\n");
  }

  const lines: string[] = [`MCP Server Status — ${servers.length} server(s)\n`];

  for (const s of servers) {
    const icon = s.disabled ? "⊘" : s.notApproved || s.skipped ? "○" : s.error ? "✗" : s.connected || s.available ? "✓" : "○";
    const status = s.disabled
      ? "disabled"
      : s.skipped
      ? "skipped"
      : s.notApproved
      ? "not approved"
      : s.error
      ? `error: ${s.error}`
      : s.connected
        ? `connected — ${s.toolCount} tools`
        : s.available
          ? `probe available — ${s.toolCount} tools`
        : "disconnected";
    const warningText = s.envWarnings?.length ? ` — ${s.envWarnings.length} warning(s)` : "";
    lines.push(`  ${icon} ${s.name} (${s.transport}) — ${status}${warningText}`);
  }

  if (servers.some((s) => s.notApproved && !s.disabled)) {
    lines.push("");
    lines.push("Not approved: start gsd in a terminal in this folder, or open this folder in gsd --web, ask it to run mcp_discover for the server, and answer yes.");
  }
  if (servers.some((s) => s.skipped && !s.disabled)) {
    lines.push("");
    lines.push("Skipped: this project is not trusted. /gsd mcp check <server> says why.");
  }

  lines.push("");
  lines.push("Use /gsd mcp check <server> for details on a specific server.");
  lines.push("Use /gsd mcp discover <server> to connect and list tools.");
  lines.push("Use /gsd mcp test <server> to verify handshake and tool discovery.");

  return lines.join("\n");
}

export function formatMcpServerDetail(server: McpServerDetail): string {
  const lines: string[] = [`MCP Server: ${server.name}\n`];

  lines.push(`  Transport: ${server.transport}`);
  if (server.sourcePath) lines.push(`  Source:    ${server.sourcePath}`);

  if (server.disabled) {
    lines.push(`  Status:    disabled`);
  } else if (server.skipped) {
    lines.push(`  Status:    skipped`);
    lines.push(`  Reason:    ${server.error}`);
  } else if (server.notApproved) {
    lines.push(`  Status:    not approved`);
    lines.push(`  Approve:   ${server.error}`);
  } else if (server.error) {
    lines.push(`  Status:    error`);
    lines.push(`  Error:     ${server.error}`);
  } else if (server.connected || server.available) {
    lines.push(`  Status:    ${server.connected ? "connected" : "probe available"}`);
    lines.push(`  Tools:     ${server.toolCount}`);
    if (server.tools.length > 0) {
      lines.push("");
      lines.push("  Available tools:");
      for (const tool of server.tools) {
        lines.push(`    - ${tool}`);
      }
    }
  } else {
    lines.push(`  Status:    disconnected`);
    lines.push("");
    lines.push(`  Run /gsd mcp discover ${server.name} to connect and list tools.`);
  }

  if (server.envWarnings?.length) {
    lines.push("");
    lines.push("  Warnings:");
    for (const warning of server.envWarnings) {
      lines.push(`    - ${warning}`);
    }
  }

  return lines.join("\n");
}

export function formatMcpConnectionTestResult(result: ManagedMcpConnectionTestResult): string {
  if (result.ok) {
    return [
      `MCP test passed for ${result.server}.`,
      "",
      `Transport: ${result.transport}`,
      `Tools:     ${result.toolCount}`,
      ...(result.tools.length > 0 ? ["", "Available tools:", ...result.tools.map((tool) => `  - ${tool}`)] : []),
    ].join("\n");
  }

  return [
    `MCP test failed for ${result.server}.`,
    "",
    `Transport: ${result.transport}`,
    `Error:     ${result.error ?? "Unknown error"}`,
    ...(result.warnings.length > 0 ? ["", "Warnings:", ...result.warnings.map((warning) => `  - ${warning}`)] : []),
  ].join("\n");
}

export function formatMcpDiscoveryResult(result: ManagedMcpConnectionTestResult): string {
  if (result.ok) {
    return [
      `MCP discovery completed for ${result.server}.`,
      "",
      `Transport: ${result.transport}`,
      `Tools:     ${result.toolCount}`,
      ...(result.tools.length > 0 ? ["", "Discovered tools:", ...result.tools.map((tool) => `  - ${tool}`)] : []),
      "",
      `Call with: mcp_call(server="${result.server}", tool="<tool_name>", args={...})`,
    ].join("\n");
  }

  return [
    `MCP discovery failed for ${result.server}.`,
    "",
    `Transport: ${result.transport}`,
    `Error:     ${result.error ?? "Unknown error"}`,
    ...(result.warnings.length > 0 ? ["", "Warnings:", ...result.warnings.map((warning) => `  - ${warning}`)] : []),
  ].join("\n");
}

async function readLiveConnectionStatus(serverName: string): Promise<{
  connected: boolean;
  tools: string[];
  error?: string;
}> {
  try {
    const mcpClient = await import("../mcp-client/index.js");
    const mod = mcpClient as Record<string, unknown>;
    if (typeof mod.getConnectionStatus === "function") {
      return (mod.getConnectionStatus as (name: string) => { connected: boolean; tools: string[]; error?: string })(serverName);
    }
  } catch {
    // mcp-client may not expose status helpers in some hosts.
  }
  return { connected: false, tools: [] };
}

function shouldProbeConfiguredServer(config: { disabled?: boolean; transport: ManagedMcpTransport; envWarnings?: string[] }): boolean {
  return !config.disabled && config.transport === "stdio" && (config.envWarnings?.length ?? 0) === 0;
}

async function resolveMcpRuntimeStatus(
  config: ManagedMcpServerConfig,
  systemPrompt: string,
): Promise<{
  connected: boolean;
  available: boolean;
  tools: string[];
  error?: string;
  notApproved?: boolean;
  skipped?: boolean;
}> {
  // The connection test below says it for the other servers.
  const refusal = config.transport === "http" || config.envWarnings.length > 0 ? projectRefusalMessage(config) : undefined;
  if (refusal) return { connected: false, available: false, tools: [], error: refusal, skipped: true };
  if (config.transport === "http" && !isHttpServerApproved(config)) {
    return { connected: false, available: false, tools: [], error: trustRequiredMessage(config), notApproved: true };
  }
  const live = await readLiveConnectionStatus(config.name);
  let connected = live.connected;
  let tools = live.tools;
  let error = live.error;
  let notApproved: boolean | undefined;
  let skipped: boolean | undefined;

  if (!connected && !error && hasHostMcpTool(systemPrompt, config.name)) connected = true;

  if (!connected && !error && shouldProbeConfiguredServer(config)) {
    const probed = await testMcpServerConnection(config.name, { timeoutMs: MCP_STATUS_PROBE_TIMEOUT_MS });
    if (probed.ok) {
      return {
        connected: false,
        available: true,
        tools: probed.tools,
      };
    }
    error = probed.error;
    notApproved = probed.notApproved;
    skipped = probed.skipped;
  }

  return {
    connected,
    available: false,
    tools,
    error,
    notApproved,
    skipped,
  };
}
// ─── Command handler ────────────────────────────────────────────────────────

/**
 * Handle `/gsd mcp [status|check <server>|discover [server]|...]`.
 */
export async function handleMcpStatus(
  args: string,
  ctx: ExtensionCommandContext,
): Promise<void> {
  const trimmed = args.trim();
  const lowered = trimmed.toLowerCase();
  const management = readMcpManagementStatus({ includeDisabled: true });
  const configs = management.servers;
  const systemPrompt = ctx.getSystemPrompt();

  // /gsd mcp init [dir]
  if (!lowered || lowered === "status") {
    // handled below
  } else if (lowered === "init" || lowered.startsWith("init ")) {
    const rawPath = trimmed.slice("init".length).trim();
    const targetPath = resolve(rawPath || ".");
    try {
      const result = ensureProjectWorkflowMcpConfig(targetPath);
      ctx.ui.notify(formatMcpInitResult(result.status, result.configPath, targetPath), "info");
    } catch (err) {
      ctx.ui.notify(
        `Failed to prepare MCP config for ${targetPath}: ${err instanceof Error ? err.message : String(err)}`,
        "error",
      );
    }
    return;
  }

  // /gsd mcp discover [server]
  if (lowered === "discover" || lowered.startsWith("discover ")) {
    const requestedServerName = trimmed.slice("discover".length).trim();
    let serverName = requestedServerName;
    if (!serverName) {
      if (configs.length === 1) {
        serverName = configs[0]!.name;
      } else {
        const available = configs.map((config) => config.name).join(", ") || "(none)";
        ctx.ui.notify(
          `Usage: /gsd mcp discover <server>\n\nAvailable: ${available}`,
          "error",
        );
        return;
      }
    }

    const result = await testMcpServerConnection(serverName);
    ctx.ui.notify(formatMcpDiscoveryResult(result), result.ok ? "info" : "error");
    return;
  }

  // /gsd mcp test <server>
  if (lowered.startsWith("test ")) {
    const serverName = trimmed.slice("test ".length).trim();
    const result = await testMcpServerConnection(serverName);
    ctx.ui.notify(formatMcpConnectionTestResult(result), result.ok ? "info" : "error");
    return;
  }

  // /gsd mcp disable <server>
  if (lowered.startsWith("disable ")) {
    const serverName = trimmed.slice("disable ".length).trim();
    try {
      const updated = setProjectLocalMcpServerDisabled(serverName, true);
      ctx.ui.notify(`Disabled MCP server "${updated.name}" in ${updated.sourcePath}.`, "info");
    } catch (err) {
      ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
    }
    return;
  }

  // /gsd mcp enable <server>
  if (lowered.startsWith("enable ")) {
    const serverName = trimmed.slice("enable ".length).trim();
    try {
      const updated = setProjectLocalMcpServerDisabled(serverName, false);
      ctx.ui.notify(`Enabled MCP server "${updated.name}" in ${updated.sourcePath}.`, "info");
    } catch (err) {
      ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
    }
    return;
  }

  // /gsd mcp delete <server> --confirm
  if (lowered.startsWith("delete ")) {
    const raw = trimmed.slice("delete ".length).trim();
    const confirmed = /\s--confirm$/.test(raw) || raw === "--confirm";
    const serverName = raw.replace(/\s--confirm$/, "").trim();
    if (!confirmed || !serverName) {
      ctx.ui.notify(`Usage: /gsd mcp delete <server> --confirm`, "error");
      return;
    }
    try {
      deleteProjectLocalMcpServer(serverName);
      ctx.ui.notify(`Deleted local MCP server "${serverName}".`, "info");
    } catch (err) {
      ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
    }
    return;
  }

  // /gsd mcp import <server> [as <name>]
  if (lowered.startsWith("import ")) {
    const raw = trimmed.slice("import ".length).trim();
    const match = raw.match(/^(.*?)\s+as\s+(.+)$/i);
    const sourceName = (match?.[1] ?? raw).trim();
    const nextName = (match?.[2] ?? sourceName).trim();
    const source = configs.find((config) => config.name === sourceName);
    if (!source) {
      const available = configs.map((config) => config.name).join(", ") || "(none)";
      ctx.ui.notify(`Unknown MCP server: "${sourceName}"\n\nAvailable: ${available}`, "error");
      return;
    }
    if (source.transport === "unsupported") {
      ctx.ui.notify(`Cannot import "${sourceName}" because transport is unsupported.`, "error");
      return;
    }
    try {
      const saved = upsertProjectLocalMcpServer({
        name: nextName,
        transport: source.transport,
        command: source.command,
        args: source.args,
        env: source.env,
        cwd: source.cwd,
        url: source.url,
        headers: source.headers,
        oauth: source.oauth,
        disabled: source.disabled,
        importedFrom: {
          name: source.name,
          sourcePath: source.sourcePath,
          sourceTool: source.sourceKind,
        },
      });
      ctx.ui.notify(`Imported MCP server "${source.name}" as "${saved.name}" into ${saved.sourcePath}.`, "info");
    } catch (err) {
      ctx.ui.notify(err instanceof Error ? err.message : String(err), "error");
    }
    return;
  }

  // /gsd mcp check <server>
  if (lowered.startsWith("check ")) {
    const serverName = trimmed.slice("check ".length).trim();
    const config = configs.find((c) => c.name === serverName);
    if (!config) {
      const available = configs.map((c) => c.name).join(", ") || "(none)";
      ctx.ui.notify(
        `Unknown MCP server: "${serverName}"\n\nAvailable: ${available}`,
        "error",
      );
      return;
    }

    const runtime = await resolveMcpRuntimeStatus(config, systemPrompt);

    ctx.ui.notify(
      formatMcpServerDetail({
        name: config.name,
        transport: config.transport,
        connected: runtime.connected,
        available: runtime.available,
        toolCount: runtime.tools.length,
        tools: runtime.tools,
        error: runtime.error,
        notApproved: runtime.notApproved,
        skipped: runtime.skipped,
        disabled: config.disabled,
        sourcePath: config.sourcePath,
        envWarnings: config.envWarnings,
      }),
      "info",
    );
    return;
  }

  // /gsd mcp or /gsd mcp status
  if (!lowered || lowered === "status") {
    const statuses: McpServerStatus[] = await Promise.all(configs.map(async (config) => {
      const runtime = await resolveMcpRuntimeStatus(config, systemPrompt);
      return {
        name: config.name,
        transport: config.transport,
        connected: runtime.connected,
        available: runtime.available,
        toolCount: runtime.tools.length,
        error: runtime.error,
        notApproved: runtime.notApproved,
        skipped: runtime.skipped,
        disabled: config.disabled,
        sourcePath: config.sourcePath,
        envWarnings: config.envWarnings,
      };
    }));

    const warningLines = [
      ...management.warnings,
      ...management.duplicates.map((dup) => `Duplicate "${dup.name}" from ${dup.shadowedSourcePath} is shadowed by ${dup.keptSourcePath}.`),
    ];
    const report = warningLines.length > 0
      ? `${formatMcpStatusReport(statuses)}\n\nConfig warnings:\n${warningLines.map((line) => `  - ${line}`).join("\n")}`
      : formatMcpStatusReport(statuses);
    ctx.ui.notify(report, "info");
    return;
  }

  // Unknown subcommand
  ctx.ui.notify(
    "Usage: /gsd mcp [status|check <server>|discover [server]|test <server>|enable <server>|disable <server>|delete <server> --confirm|import <server> [as <name>]|init [dir]]\n\n" +
    "  status           Show all MCP server statuses (default)\n" +
    "  check <server>   Detailed status for a specific server\n" +
    "  discover [server] Connect and list tools for a server\n" +
    "  test <server>    Verify MCP handshake and tools/list\n" +
    "  enable <server>  Enable a local GSD-managed server\n" +
    "  disable <server> Disable a local GSD-managed server\n" +
    "  delete <server> --confirm  Delete a local GSD-managed server\n" +
    "  import <server> [as <name>] Copy a discovered server to .gsd/mcp.json\n" +
    "  init [dir]       Write .mcp.json for the local GSD workflow and browser MCP servers",
    "error",
  );
}
