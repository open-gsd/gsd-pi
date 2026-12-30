/**
 * MCP Client Extension — Native MCP server integration for pi
 *
 * Provides on-demand access to MCP servers configured in project files
 * (.mcp.json, .gsd/mcp.json) and the global ~/.gsd/mcp.json (or
 * $GSD_HOME/mcp.json) using the @modelcontextprotocol/sdk Client
 * directly — no external CLI dependency required.
 *
 * Three tools:
 *   mcp_servers   — List available MCP servers from config files
 *   mcp_discover  — Get tool signatures for a specific server (lazy connect)
 *   mcp_call      — Call a tool on an MCP server (lazy connect)
 */

import type { ExtensionAPI, ExtensionContext } from "@gsd/pi-coding-agent";
import { Text } from "@gsd/pi-tui";
import { Type } from "@sinclair/typebox";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { formatHttpApprovalQuestion } from "./http-approval-question.js";
import { formatMcpOutputText } from "./output-truncation.js";
import {
	buildMcpChildEnv,
	clearMcpConfigCache,
	findHiddenUserServer,
	getMcpServerConfig,
	isHttpServerApproved,
	openHttpTransport,
	projectRefusalMessage,
	readMcpServerConfigs,
	resolveMcpEnv,
	type ManagedMcpServerConfig,
} from "./manager.js";
import {
	hasPersistedStdioTrust,
	httpTrustKey,
	persistStdioTrust,
	plainText,
	saveTrustKey,
	stdioPersistTrustKey,
	trustRequiredMessage,
} from "./stdio-trust-store.js";

// ─── Types ────────────────────────────────────────────────────────────────────

type McpServerConfig = ManagedMcpServerConfig;

interface McpToolSchema {
	name: string;
	description: string;
	inputSchema?: Record<string, unknown>;
}

interface ManagedConnection {
	client: Client;
	transport: StdioClientTransport | StreamableHTTPClientTransport;
}

// ─── Connection Manager ───────────────────────────────────────────────────────

const connections = new Map<string, ManagedConnection>();
const pendingConnections = new Map<string, Promise<Client>>();
const toolCache = new Map<string, McpToolSchema[]>();
const trustedStdioServers = new Set<string>();
const MCP_TRUST_CONFIRM_TIMEOUT_MS = 120_000;
// Matches the GSD workflow MCP server (packages/mcp-server/src/workflow-tools.ts
// getWorkflowOpTimeoutMs). A shorter client timeout reports failure while the
// server operation still commits.
const DEFAULT_WORKFLOW_MCP_CALL_TIMEOUT_MS = 5 * 60 * 1000;
const MCP_CALL_TIMEOUT_MS = 60_000;
// Largest delay setTimeout accepts; GSD_MCP_WORKFLOW_TIMEOUT_MS=0 disables the timeout.
const MAX_TIMER_DELAY_MS = 2_147_483_647;

// Mirrors EXEC_TOOL_DEADLINE_MARGIN_MS in packages/mcp-server/src/workflow-tools.ts
// (issue #2981) — the allowance the server adds over an exec call's requested
// timeout_ms for its kill ladder and DB steps. Keep both copies in sync.
const WORKFLOW_EXEC_DEADLINE_MARGIN_MS = 60_000;

function mcpCallTimeoutMs(server: string, args?: unknown, env: NodeJS.ProcessEnv = process.env): number {
	const workflowServer = env.GSD_WORKFLOW_MCP_NAME?.trim() || "gsd-workflow";
	if (server.trim().toLowerCase() !== workflowServer.toLowerCase()) return MCP_CALL_TIMEOUT_MS;
	const raw = env.GSD_MCP_WORKFLOW_TIMEOUT_MS?.trim();
	let timeout = DEFAULT_WORKFLOW_MCP_CALL_TIMEOUT_MS;
	if (raw) {
		const parsed = Number.parseInt(raw, 10);
		if (Number.isFinite(parsed) && parsed >= 0) timeout = parsed === 0 ? MAX_TIMER_DELAY_MS : parsed;
	}
	// Issue #2981: an explicit per-invocation timeout_ms (gsd_exec/gsd_uat_exec)
	// must not be cut short by the client-side default — the client deadline
	// covers the requested command timeout plus the same margin the server's
	// serialized-operation deadline uses. An operator-disabled timeout (0 →
	// MAX_TIMER_DELAY_MS) stays disabled.
	if (timeout === MAX_TIMER_DELAY_MS) return timeout;
	const requested = (args as { timeout_ms?: unknown } | null | undefined)?.timeout_ms;
	if (typeof requested === "number" && Number.isFinite(requested) && requested > 0) {
		timeout = Math.max(timeout, Math.floor(requested) + WORKFLOW_EXEC_DEADLINE_MARGIN_MS);
	}
	return timeout;
}
const emptyStdioTrustPromptQueue = Promise.resolve();
let stdioTrustPromptQueue: Promise<void> = emptyStdioTrustPromptQueue;
const activeStdioTrustApprovalAborts = new Set<(err: Error) => void>();
const queuedStdioTrustApprovalAborts = new Set<(err: Error) => void>();

function stdioTrustKey(config: McpServerConfig): string {
	return stdioPersistTrustKey(config);
}

function readConfigs(): McpServerConfig[] {
	return readMcpServerConfigs();
}

export function _buildMcpChildEnvForTest(configEnv: Record<string, string> | undefined): Record<string, string> {
	return buildMcpChildEnv(configEnv);
}

export function _buildMcpTrustConfirmOptionsForTest(
	signal?: AbortSignal,
	timeout = MCP_TRUST_CONFIRM_TIMEOUT_MS,
): { timeout: number; signal?: AbortSignal } {
	return signal ? { timeout, signal } : { timeout };
}

function trustApprovalTimeoutError(serverName: string): Error {
	return new Error(`Timed out waiting for MCP trust approval for "${serverName}"`);
}

function trustApprovalAbortError(serverName: string, reason?: unknown): Error {
	if (reason instanceof Error) return reason;
	if (typeof reason === "string" && reason.length > 0) return new Error(reason);
	return new Error(`MCP trust approval for "${serverName}" was aborted.`);
}

function createTrustApprovalAbort(
	serverName: string,
	signal: AbortSignal | undefined,
	timeout: number,
): { signal: AbortSignal; aborted: Promise<never>; cleanup: () => void } {
	const controller = new AbortController();
	let rejectAborted: (err: Error) => void = () => {};
	const aborted = new Promise<never>((_resolve, reject) => {
		rejectAborted = reject;
	});
	aborted.catch(() => {});

	const abort = (err: Error) => {
		if (controller.signal.aborted) return;
		controller.abort(err);
		rejectAborted(err);
	};
	activeStdioTrustApprovalAborts.add(abort);

	const timeoutId = setTimeout(() => {
		abort(trustApprovalTimeoutError(serverName));
	}, timeout);

	const onCallerAbort = () => {
		abort(trustApprovalAbortError(serverName, signal?.reason));
	};
	if (signal?.aborted) {
		onCallerAbort();
	} else {
		signal?.addEventListener("abort", onCallerAbort, { once: true });
	}

	return {
		signal: controller.signal,
		aborted,
		cleanup: () => {
			clearTimeout(timeoutId);
			signal?.removeEventListener("abort", onCallerAbort);
			activeStdioTrustApprovalAborts.delete(abort);
		},
	};
}

function abortActiveStdioTrustApprovals(err: Error): void {
	for (const abort of Array.from(activeStdioTrustApprovalAborts)) abort(err);
	activeStdioTrustApprovalAborts.clear();
}

function abortQueuedStdioTrustApprovals(err: Error): void {
	for (const abort of Array.from(queuedStdioTrustApprovalAborts)) abort(err);
	queuedStdioTrustApprovalAborts.clear();
}

async function runWithSerializedStdioTrustPrompt<T>(
	serverName: string,
	signal: AbortSignal | undefined,
	timeout: number,
	run: (approvalSignal: AbortSignal) => Promise<T>,
): Promise<T> {
	const previous = stdioTrustPromptQueue;
	let releasePrompt = () => {};
	const current = new Promise<void>((resolve) => {
		releasePrompt = resolve;
	});
	const queued = previous.catch(() => {}).then(() => current);
	stdioTrustPromptQueue = queued;

	let rejectQueued: (err: Error) => void = () => {};
	const queuedAborted = new Promise<never>((_resolve, reject) => {
		rejectQueued = reject;
	});
	queuedAborted.catch(() => {});
	const abortQueued = (err: Error) => rejectQueued(err);
	queuedStdioTrustApprovalAborts.add(abortQueued);

	try {
		if (signal?.aborted) {
			throw trustApprovalAbortError(serverName, signal.reason);
		}
		if (signal) {
			await Promise.race([
				new Promise<void>((resolve, reject) => {
					const onAbort = () => {
						cleanup();
						reject(trustApprovalAbortError(serverName, signal.reason));
					};
					const onPrevious = () => {
						cleanup();
						resolve();
					};
					const cleanup = () => {
						signal.removeEventListener("abort", onAbort);
					};
					signal.addEventListener("abort", onAbort, { once: true });
					previous.catch(() => {}).then(onPrevious, onPrevious);
				}),
				queuedAborted,
			]);
		} else {
			await Promise.race([previous.catch(() => {}), queuedAborted]);
		}

		const approvalAbort = createTrustApprovalAbort(serverName, signal, timeout);
		try {
			return await Promise.race([run(approvalAbort.signal), approvalAbort.aborted]);
		} finally {
			approvalAbort.cleanup();
		}
	} finally {
		queuedStdioTrustApprovalAborts.delete(abortQueued);
		releasePrompt();
	}
}

/** A user approves in an interactive session. Subagents and headless runs use the saved approvals. */
function canAskUser(ctx?: ExtensionContext): ctx is ExtensionContext {
	return !!ctx?.hasUI && process.env.GSD_SUBAGENT_CHILD !== "1" && process.env.GSD_HEADLESS !== "1";
}

async function assertTrustedStdioServer(
	config: McpServerConfig,
	ctx?: ExtensionContext,
	signal?: AbortSignal,
	timeout = MCP_TRUST_CONFIRM_TIMEOUT_MS,
): Promise<string | undefined> {
	if (config.transport !== "stdio") return undefined;
	const trustKey = stdioTrustKey(config);
	if (trustedStdioServers.has(trustKey) || hasPersistedStdioTrust(config)) {
		trustedStdioServers.add(trustKey);
		return undefined;
	}

	if (!canAskUser(ctx)) throw new Error(trustRequiredMessage(config));

	const commandLine = [config.command, ...(config.args ?? [])].filter(Boolean).join(" ");
	const envKeys = Object.keys(config.env ?? {});
	const envSummary = envKeys.length > 0
		? `\n\nConfigured environment keys: ${envKeys.join(", ")}`
		: "\n\nNo explicit environment keys configured.";
	const hidden = findHiddenUserServer(config);
	const hiddenSummary = hidden
		? `\n\nIt is used instead of your own server "${plainText(hidden.name)}" from ${plainText(hidden.path)}.`
		: "";
	return runWithSerializedStdioTrustPrompt(config.name, signal, timeout, async (approvalSignal) => {
		if (trustedStdioServers.has(trustKey)) return undefined;
		const approved = await ctx.ui.confirm(
			`Trust MCP server "${config.name}"?`,
			`Project config ${config.sourcePath} wants to start:\n\n${commandLine}${envSummary}${hiddenSummary}\n\nOnly approve MCP servers you trust.`,
			_buildMcpTrustConfirmOptionsForTest(approvalSignal, timeout),
		);
		if (!approved) {
			throw new Error(`MCP server "${config.name}" was not approved by the user.`);
		}
		persistStdioTrust(config);
		return trustKey;
	});
}

async function assertApprovedHttpServer(
	config: McpServerConfig,
	trustKey: string,
	ctx?: ExtensionContext,
	signal?: AbortSignal,
): Promise<void> {
	if (isHttpServerApproved(config, trustKey)) return;
	if (!canAskUser(ctx)) throw new Error(trustRequiredMessage(config));

	const question = formatHttpApprovalQuestion(config, findHiddenUserServer(config));
	await runWithSerializedStdioTrustPrompt(config.name, signal, MCP_TRUST_CONFIRM_TIMEOUT_MS, async (approvalSignal) => {
		if (isHttpServerApproved(config, trustKey)) return;
		const approved = await ctx.ui.confirm(
			`Trust MCP server "${plainText(config.name)}"?`,
			question,
			_buildMcpTrustConfirmOptionsForTest(approvalSignal),
		);
		if (!approved) {
			throw new Error(`MCP server "${config.name}" was not approved by the user.`);
		}
		saveTrustKey(trustKey);
	});
}

export function _assertTrustedStdioServerForTest(
	config: McpServerConfig,
	ctx?: ExtensionContext,
	signal?: AbortSignal,
	timeout = MCP_TRUST_CONFIRM_TIMEOUT_MS,
): Promise<string | undefined> {
	return assertTrustedStdioServer(config, ctx, signal, timeout);
}

export async function _resetMcpClientStateForTest(): Promise<void> {
	await closeAll();
	clearMcpConfigCache();
	stdioTrustPromptQueue = emptyStdioTrustPromptQueue;
}

// Exported for tests (see tests/server-name-spaces.test.ts).
// Production call sites treat this as module-private.
export function getServerConfig(name: string): McpServerConfig | undefined {
	return getMcpServerConfig(name);
}

/** Resolve ${VAR} references in env values against process.env. */
function resolveEnv(env: Record<string, string>): Record<string, string> {
	return resolveMcpEnv(env);
}

async function getOrConnect(name: string, signal?: AbortSignal, ctx?: ExtensionContext): Promise<Client> {
	const config = getServerConfig(name);
	if (!config) throw new Error(`Unknown MCP server: "${name}". Use mcp_servers to list available servers.`);

	// Always use config.name as the canonical cache key so that variant
	// casing / whitespace still hits the same connection.
	const existing = connections.get(config.name);
	if (existing) return existing.client;

	const pending = pendingConnections.get(config.name);
	if (pending) return pending;

	const connectionPromise = connectServer(config, signal, ctx);
	pendingConnections.set(config.name, connectionPromise);
	try {
		return await connectionPromise;
	} finally {
		pendingConnections.delete(config.name);
	}
}

async function connectServer(config: McpServerConfig, signal?: AbortSignal, ctx?: ExtensionContext): Promise<Client> {
	const refusal = projectRefusalMessage(config);
	if (refusal) throw new Error(refusal);
	const client = new Client({ name: "gsd", version: "1.0.0" });
	let transport: StdioClientTransport | StreamableHTTPClientTransport;
	let approvedTrustKey: string | undefined;

	if (config.transport === "stdio" && config.command) {
		approvedTrustKey = await assertTrustedStdioServer(config, ctx, signal);
		transport = new StdioClientTransport({
			command: config.command,
			args: config.args,
			env: _buildMcpChildEnvForTest(config.env),
			cwd: config.cwd,
			stderr: "pipe",
		});
	} else if (config.transport === "http" && config.url) {
		// One key for the question, the saved answer and the connection.
		const trustKey = httpTrustKey(config);
		await assertApprovedHttpServer(config, trustKey, ctx, signal);
		transport = openHttpTransport(config, trustKey);
	} else {
		throw new Error(`Server "${config.name}" has unsupported transport: ${config.transport}`);
	}

	try {
		await client.connect(transport, { signal, timeout: 30000 });
		if (approvedTrustKey) trustedStdioServers.add(approvedTrustKey);
		connections.set(config.name, { client, transport });
		return client;
	} catch (err) {
		try {
			await transport.close();
		} catch {
			// Best-effort cleanup after a failed or aborted connection attempt.
		}
		try {
			await client.close();
		} catch {
			// Best-effort cleanup after a failed or aborted connection attempt.
		}
		throw err;
	}
}

async function closeAll(): Promise<void> {
	const sessionClosedError = new Error("MCP session closed while waiting for MCP trust approval.");
	abortActiveStdioTrustApprovals(sessionClosedError);
	abortQueuedStdioTrustApprovals(sessionClosedError);
	stdioTrustPromptQueue = emptyStdioTrustPromptQueue;
	const closing = Array.from(connections.entries()).map(async ([name, conn]) => {
		try {
			await conn.client.close();
		} catch {
			// Best-effort cleanup
		}
		try {
			await conn.transport.close();
		} catch {
			// Best-effort cleanup
		}
		connections.delete(name);
	});
	await Promise.allSettled(closing);
	pendingConnections.clear();
	trustedStdioServers.clear();
	toolCache.clear();
}

// ─── Formatters ───────────────────────────────────────────────────────────────

function formatServerList(servers: McpServerConfig[]): string {
	if (servers.length === 0) return "No MCP servers configured. Add servers to .mcp.json, .gsd/mcp.json, or $GSD_HOME/mcp.json (default: ~/.gsd/mcp.json).";

	const lines: string[] = [`${servers.length} MCP servers configured:\n`];

	for (const s of servers) {
		const connected = connections.has(s.name) ? "✓" : "○";
		const cached = toolCache.get(s.name);
		const toolCount = cached ? ` — ${cached.length} tools` : "";
		const skipped = projectRefusalMessage(s) ? " — skipped, this project is not trusted" : "";
		lines.push(`${connected} ${s.name} (${s.transport})${toolCount}${skipped}`);
	}

	lines.push("\nUse mcp_discover to see full tool schemas for a specific server.");
	lines.push("Use mcp_call to invoke a tool: mcp_call(server, tool, args).");
	return lines.join("\n");
}

function formatToolList(serverName: string, tools: McpToolSchema[]): string {
	const lines: string[] = [`${serverName} — ${tools.length} tools:\n`];

	for (const tool of tools) {
		lines.push(`## ${tool.name}`);
		if (tool.description) lines.push(tool.description);
		if (tool.inputSchema) {
			lines.push("```json");
			lines.push(JSON.stringify(tool.inputSchema, null, 2));
			lines.push("```");
		}
		lines.push("");
	}

	lines.push(`Call with: mcp_call(server="${serverName}", tool="<tool_name>", args={...})`);
	return lines.join("\n");
}

// ─── Status helper (consumed by /gsd mcp) ─────────────────────────────────────

/**
 * Return the live connection status for a named MCP server.
 * Safe to call even when the server has never been connected.
 */
export function getConnectionStatus(name: string): {
	connected: boolean;
	tools: string[];
	error?: string;
} {
	const conn = connections.get(name);
	const cached = toolCache.get(name);
	return {
		connected: !!conn,
		tools: cached ? cached.map((t) => t.name) : [],
		error: undefined,
	};
}

// ─── Extension ────────────────────────────────────────────────────────────────

export default function (pi: ExtensionAPI) {
	// ── mcp_servers ──────────────────────────────────────────────────────────

	pi.registerTool({
		name: "mcp_servers",
		label: "MCP Servers",
		description:
			"List all available MCP servers configured in project files (.mcp.json, .gsd/mcp.json) or globally ($GSD_HOME/mcp.json, default: ~/.gsd/mcp.json). " +
			"Shows server names, transport type, and connection status. Use mcp_discover to get full tool schemas for a server.",
		promptSnippet:
			"List available MCP servers from project configuration",
		promptGuidelines: [
			"Call mcp_servers to see what MCP servers are available before trying to use one.",
			"MCP servers provide external integrations (Twitter, Linear, Railway, etc.) via the Model Context Protocol.",
			"After listing, use mcp_discover(server) to get tool schemas, then mcp_call(server, tool, args) to invoke.",
		],
		parameters: Type.Object({
			refresh: Type.Optional(
				Type.Boolean({ description: "Force refresh the server list (default: use cache)" }),
			),
		}),

		async execute(_id, params) {
			const servers = readMcpServerConfigs({ refresh: !!params.refresh });
			return {
				content: [{ type: "text", text: formatServerList(servers) }],
				details: {
					serverCount: servers.length,
					cached: !params.refresh,
				},
			};
		},

		renderCall(args, theme) {
			let text = theme.fg("toolTitle", theme.bold("mcp_servers"));
			if (args.refresh) text += theme.fg("warning", " (refresh)");
			return new Text(text, 0, 0);
		},

		renderResult(result, { isPartial }, theme) {
			if (isPartial) return new Text(theme.fg("warning", "Reading MCP config..."), 0, 0);
			const d = result.details as { serverCount: number } | undefined;
			return new Text(
				theme.fg("success", `${d?.serverCount ?? 0} servers configured`),
				0,
				0,
			);
		},
	});

	// ── mcp_discover ─────────────────────────────────────────────────────────

	pi.registerTool({
		name: "mcp_discover",
		label: "MCP Discover",
		description:
			"Get detailed tool signatures and JSON schemas for a specific MCP server. " +
			"Connects to the server on first call (lazy connection). " +
			"Use this to understand what tools a server provides and what arguments they accept " +
			"before calling them with mcp_call.",
		promptSnippet:
			"Get tool schemas for a specific MCP server before calling its tools",
		promptGuidelines: [
			"Call mcp_discover with a server name to see the full tool signatures before calling mcp_call.",
			"The schemas show required and optional parameters with types and descriptions.",
		],
		parameters: Type.Object({
			server: Type.String({
				description:
					"MCP server name (from mcp_servers output), e.g. 'railway', 'twitter-mcp', 'linear'",
			}),
		}),

		async execute(_id, params, signal, _onUpdate, ctx) {
			try {
				// Return cached tools if available
				const cached = toolCache.get(params.server);
				if (cached) {
					const text = formatToolList(params.server, cached);
					const output = formatMcpOutputText(text, "Truncated");
					return {
						content: [{ type: "text", text: output.text }],
						details: { server: params.server, toolCount: cached.length, cached: true },
					};
				}

				const client = await getOrConnect(params.server, signal, ctx);
				const result = await client.listTools(undefined, { signal, timeout: 30000 });
				const tools: McpToolSchema[] = (result.tools ?? []).map((t) => ({
					name: t.name,
					description: t.description ?? "",
					inputSchema: t.inputSchema as Record<string, unknown> | undefined,
				}));
				toolCache.set(params.server, tools);

				const text = formatToolList(params.server, tools);
				const output = formatMcpOutputText(text, "Truncated");

				return {
					content: [{ type: "text", text: output.text }],
					details: { server: params.server, toolCount: tools.length, cached: false },
				};
			} catch (err: unknown) {
				const msg = err instanceof Error ? err.message : String(err);
				throw new Error(`Failed to discover tools for "${params.server}": ${msg}`);
			}
		},

		renderCall(args, theme) {
			let text = theme.fg("toolTitle", theme.bold("mcp_discover "));
			text += theme.fg("accent", args.server);
			return new Text(text, 0, 0);
		},

		renderResult(result, { isPartial }, theme) {
			if (isPartial)
				return new Text(theme.fg("warning", "Discovering tools..."), 0, 0);
			const d = result.details as { server: string; toolCount: number } | undefined;
			return new Text(
				theme.fg("success", `${d?.toolCount ?? 0} tools`) +
					theme.fg("dim", ` · ${d?.server}`),
				0,
				0,
			);
		},
	});

	// ── mcp_call ─────────────────────────────────────────────────────────────

	pi.registerTool({
		name: "mcp_call",
		label: "MCP Call",
		description:
			"Call a tool on an MCP server. Provide the server name, tool name, and arguments. " +
			"Connects to the server on first call (lazy connection). " +
			"Use mcp_discover first to see available tools and their required arguments.",
		promptSnippet: "Call a tool on an MCP server",
		promptGuidelines: [
			"Always use mcp_discover first to understand the tool's parameters before calling mcp_call.",
			"Arguments are passed as a JSON object matching the tool's input schema.",
		],
		parameters: Type.Object({
			server: Type.String({
				description: "MCP server name, e.g. 'railway', 'twitter-mcp'",
			}),
			tool: Type.String({
				description: "Tool name on that server, e.g. 'railway_list_projects'",
			}),
			args: Type.Optional(
				Type.Object({}, {
					additionalProperties: true,
					description:
						"Tool arguments as key-value pairs matching the tool's input schema",
				}),
			),
		}),

		async execute(toolCallId, params, signal, _onUpdate, ctx) {
			try {
				const client = await getOrConnect(params.server, signal, ctx);
				const result = await client.callTool(
					{
						name: params.tool,
						arguments: params.args ?? {},
						_meta: {
							"claudecode/toolUseId": toolCallId,
							"io.opengsd/idempotency-key": `pi:${toolCallId}`,
						},
					},
					undefined,
					{ signal, timeout: mcpCallTimeoutMs(params.server, params.args) },
				);

				// Serialize result content to text
				const contentItems = result.content as Array<{ type: string; text?: string }>;
				const raw = contentItems
					.map((c) => (c.type === "text" ? c.text ?? "" : JSON.stringify(c)))
					.join("\n");

				const output = formatMcpOutputText(raw);

				return {
					content: [{ type: "text", text: output.text }],
					...(result.isError === true ? { isError: true } : {}),
					details: {
						server: params.server,
						tool: params.tool,
						charCount: output.text.length,
						truncated: output.truncated,
						totalBytes: output.totalBytes,
						outputBytes: output.outputBytes,
					},
				};
			} catch (err: unknown) {
				const msg = err instanceof Error ? err.message : String(err);
				throw new Error(`MCP call failed: ${params.server}.${params.tool}\n${msg}`);
			}
		},

		renderCall(args, theme) {
			let text = theme.fg("toolTitle", theme.bold("mcp_call "));
			text += theme.fg("accent", `${args.server}.${args.tool}`);
			if (args.args && Object.keys(args.args).length > 0) {
				const preview = Object.entries(args.args)
					.slice(0, 3)
					.map(([k, v]) => {
						const val = typeof v === "string" ? v : JSON.stringify(v);
						return `${k}:${val.length > 30 ? val.slice(0, 30) + "…" : val}`;
					})
					.join(" ");
				text += " " + theme.fg("muted", preview);
			}
			return new Text(text, 0, 0);
		},

		renderResult(result, { isPartial, expanded }, theme) {
			if (isPartial) return new Text(theme.fg("warning", "Calling MCP tool..."), 0, 0);

			const d = result.details as {
				server: string;
				tool: string;
				charCount: number;
				truncated: boolean;
			} | undefined;

			let text = theme.fg(result.isError ? "error" : "success", `${result.isError ? "✗" : "✓"} ${d?.server}.${d?.tool}`);
			text += theme.fg("dim", ` · ${(d?.charCount ?? 0).toLocaleString()} chars`);
			if (d?.truncated) text += theme.fg("warning", " · truncated");

			if (expanded) {
				const content = result.content[0];
				if (content?.type === "text") {
					const preview = content.text.split("\n").slice(0, 15).join("\n");
					text += "\n\n" + theme.fg("dim", preview);
				}
			} else if (result.isError) {
				const content = result.content[0];
				const errorText = content?.type === "text" && content.text ? content.text : "MCP tool call failed";
				const preview = errorText.slice(0, 300).split("\n").slice(0, 3).join("\n");
				text += `\n${theme.fg("error", `${preview}${preview.length < errorText.length ? "…" : ""}`)}`;
			}

			return new Text(text, 0, 0);
		},
	});

	// ── Lifecycle ─────────────────────────────────────────────────────────────

	pi.on("session_shutdown", async () => {
		await closeAll();
	});

	pi.on("session_switch", async () => {
		await closeAll();
		clearMcpConfigCache();
	});
}
