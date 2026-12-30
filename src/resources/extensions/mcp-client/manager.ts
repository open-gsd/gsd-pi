/**
 * gsd-pi — Shared MCP connection management.
 *
 * File Purpose: Reads, writes, and tests user-configured MCP server entries
 * for runtime tools, TUI commands, and app settings surfaces.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { buildHttpTransportOpts, type McpHttpAuthConfig } from "./auth.js";
import { gsdHome } from "../gsd/gsd-home.js";
import { trustReason } from "../../shared/project-notice.js";
import { projectRefusal } from "../../shared/project-trust.js";
import { hasPersistedStdioTrust, hasTrustKey, httpTrustKey, nativeRealPath, plainText, trustRequiredMessage } from "./stdio-trust-store.js";

export type ManagedMcpTransport = "stdio" | "http" | "unsupported";
export type ManagedMcpSourceKind = "project-shared" | "project-local" | "global";

export interface ManagedMcpConfigSource {
	path: string;
	kind: ManagedMcpSourceKind;
	label: string;
}

export interface ManagedMcpServerConfig {
	name: string;
	transport: ManagedMcpTransport;
	sourcePath: string;
	sourceKind: ManagedMcpSourceKind;
	disabled: boolean;
	command?: string;
	args?: string[];
	env?: Record<string, string>;
	url?: string;
	cwd?: string;
	headers?: Record<string, string>;
	oauth?: McpHttpAuthConfig["oauth"];
	envWarnings: string[];
}

export interface ManagedMcpServerInput {
	name: string;
	transport: Exclude<ManagedMcpTransport, "unsupported">;
	command?: string;
	args?: string[];
	env?: Record<string, string>;
	url?: string;
	cwd?: string;
	headers?: Record<string, string>;
	oauth?: McpHttpAuthConfig["oauth"];
	disabled?: boolean;
	importedFrom?: {
		name?: string;
		sourcePath?: string;
		sourceTool?: string;
	};
}

export interface ManagedMcpStatus {
	servers: ManagedMcpServerConfig[];
	duplicates: Array<{
		name: string;
		keptSourcePath: string;
		shadowedSourcePath: string;
	}>;
	warnings: string[];
	localConfigPath: string;
}

export interface ManagedMcpConnectionTestResult {
	ok: boolean;
	server: string;
	transport: ManagedMcpTransport;
	toolCount: number;
	tools: string[];
	warnings: string[];
	error?: string;
	/** The server was not started or contacted, because the user has not approved it. `error` says how to. */
	notApproved?: true;
	/** The server was not started or contacted, because the user said no to its project. `error` says why. */
	skipped?: true;
}

interface RawMcpConfigFile {
	mcpServers?: Record<string, Record<string, unknown>>;
	servers?: Record<string, Record<string, unknown>>;
	[key: string]: unknown;
}

const CHILD_ENV_ALLOWLIST = new Set([
	"PATH",
	"Path",
	"HOME",
	"USER",
	"USERNAME",
	"USERPROFILE",
	"SHELL",
	"TMPDIR",
	"TEMP",
	"TMP",
	"SystemRoot",
	"WINDIR",
	"APPDATA",
	"LOCALAPPDATA",
	"XDG_CONFIG_HOME",
	"XDG_CACHE_HOME",
]);

const MCP_STDERR_MAX_BYTES = 4096;

/** Short-lived stdio probes must not register/kill production MCP PIDs (see probe-mode.ts). */
export const GSD_MCP_PROBE_ENV = "GSD_MCP_PROBE";

let cachedStatus: ManagedMcpStatus | null = null;
let cachedStatusKey = "";

export function clearMcpConfigCache(): void {
	cachedStatus = null;
	cachedStatusKey = "";
}

export function getProjectLocalMcpConfigPath(projectDir = process.cwd()): string {
	return join(projectDir, ".gsd", "mcp.json");
}

export function getMcpConfigSources(
	projectDir = process.cwd(),
	gsdHomeDir = gsdHome(),
): ManagedMcpConfigSource[] {
	return [
		{ path: join(projectDir, ".mcp.json"), kind: "project-shared", label: "Project shared" },
		{ path: getProjectLocalMcpConfigPath(projectDir), kind: "project-local", label: "Project local" },
		{ path: join(gsdHomeDir, "mcp.json"), kind: "global", label: "Global" },
	];
}

export function readMcpManagementStatus(options: {
	projectDir?: string;
	gsdHomeDir?: string;
	refresh?: boolean;
	includeDisabled?: boolean;
} = {}): ManagedMcpStatus {
	const projectDir = options.projectDir ?? process.cwd();
	const gsdHomeDir = options.gsdHomeDir ?? gsdHome();
	const cacheKey = JSON.stringify({ projectDir, gsdHomeDir, includeDisabled: !!options.includeDisabled });
	if (!options.refresh && cachedStatus && cachedStatusKey === cacheKey) {
		return cachedStatus;
	}

	const seen = new Map<string, ManagedMcpServerConfig>();
	const servers: ManagedMcpServerConfig[] = [];
	const duplicates: ManagedMcpStatus["duplicates"] = [];
	const warnings: string[] = [];

	for (const source of getMcpConfigSources(projectDir, gsdHomeDir)) {
		const loaded = readRawConfigFile(source.path);
		if (!loaded.exists) continue;
		if (loaded.error) {
			warnings.push(`${source.path}: ${loaded.error}`);
			continue;
		}
		const mcpServers = loaded.data?.mcpServers ?? loaded.data?.servers;
		if (!mcpServers || typeof mcpServers !== "object") continue;

		for (const [name, rawConfig] of Object.entries(mcpServers)) {
			if (!rawConfig || typeof rawConfig !== "object") continue;
			const normalized = normalizeRawServerConfig(name, rawConfig, source);
			const existing = seen.get(name);
			if (existing) {
				duplicates.push({
					name,
					keptSourcePath: existing.sourcePath,
					shadowedSourcePath: source.path,
				});
				continue;
			}
			seen.set(name, normalized);
			if (!normalized.disabled || options.includeDisabled) {
				servers.push(normalized);
			}
		}
	}

	const status = {
		servers,
		duplicates,
		warnings,
		localConfigPath: getProjectLocalMcpConfigPath(projectDir),
	};
	cachedStatus = status;
	cachedStatusKey = cacheKey;
	return status;
}

export function readMcpServerConfigs(options: {
	projectDir?: string;
	gsdHomeDir?: string;
	refresh?: boolean;
	includeDisabled?: boolean;
} = {}): ManagedMcpServerConfig[] {
	return readMcpManagementStatus(options).servers;
}

export function getMcpServerConfig(
	name: string,
	options: { projectDir?: string; gsdHomeDir?: string; includeDisabled?: boolean } = {},
): ManagedMcpServerConfig | undefined {
	const trimmed = name.trim();
	const servers = readMcpServerConfigs(options);
	// The exact name comes first. Another letter case counts only when no server has the exact name.
	return servers.find((server) => server.name === trimmed)
		?? servers.find((server) => server.name.toLowerCase() === trimmed.toLowerCase());
}

/** The user's own server that a project server of exactly the same name hides. */
export function findHiddenUserServer(config: ManagedMcpServerConfig): { name: string; path: string } | undefined {
	const path = join(gsdHome(), "mcp.json");
	if (nativeRealPath(path) === nativeRealPath(config.sourcePath)) return undefined;
	const data = readRawConfigFile(path).data;
	return Object.hasOwn(data?.mcpServers ?? data?.servers ?? {}, config.name) ? { name: config.name, path } : undefined;
}

export function buildMcpChildEnv(configEnv: Record<string, string> | undefined): Record<string, string> {
	const childEnv: Record<string, string> = {};
	for (const key of CHILD_ENV_ALLOWLIST) {
		const value = process.env[key];
		if (typeof value === "string") childEnv[key] = value;
	}
	return {
		...childEnv,
		...(configEnv ? resolveMcpEnv(configEnv) : {}),
	};
}

export function resolveMcpEnv(env: Record<string, string>): Record<string, string> {
	const resolved: Record<string, string> = {};
	for (const [key, value] of Object.entries(env)) {
		resolved[key] = typeof value === "string" ? resolveMcpString(value) : value;
	}
	return resolved;
}

export function resolveMcpString(value: string): string {
	return value.replace(
		/\$\{([^}]+)\}/g,
		(_match, varName) => process.env[varName] ?? "",
	);
}

function captureTransportStderr(transport: StdioClientTransport): () => string {
	const chunks: Buffer[] = [];
	let totalBytes = 0;
	const stderr = transport.stderr;
	stderr?.on("data", (chunk: Buffer | string) => {
		const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
		totalBytes += buffer.byteLength;
		chunks.push(buffer);
		while (chunks.reduce((sum, entry) => sum + entry.byteLength, 0) > MCP_STDERR_MAX_BYTES) {
			chunks.shift();
		}
	});

	return () => {
		const captured = Buffer.concat(chunks).toString("utf-8").trim();
		if (!captured) return "";
		return totalBytes > MCP_STDERR_MAX_BYTES
			? `[stderr truncated to last ${MCP_STDERR_MAX_BYTES} bytes]\n${captured}`
			: captured;
	};
}

function formatConnectionError(error: unknown, stderr: string): string {
	const message = error instanceof Error ? error.message : String(error);
	if (!stderr) return message;
	return `${message}\nStderr:\n${stderr}`;
}

export function upsertProjectLocalMcpServer(
	input: ManagedMcpServerInput,
	options: { projectDir?: string; previousName?: string } = {},
): ManagedMcpServerConfig {
	const projectDir = options.projectDir ?? process.cwd();
	const nextName = input.name.trim();
	if (!nextName) throw new Error("MCP server name is required.");

	const previousName = options.previousName?.trim();
	const existing = getMcpServerConfig(nextName, { projectDir, includeDisabled: true });
	if (existing && previousName !== nextName) {
		throw new Error(`MCP server "${nextName}" already exists in ${existing.sourcePath}. Rename the server before saving.`);
	}

	const configPath = getProjectLocalMcpConfigPath(projectDir);
	const file = readEditableConfigFile(configPath);
	if (previousName && previousName !== nextName) {
		delete file.mcpServers[previousName];
	}
	file.mcpServers[nextName] = serializeServerInput({ ...input, name: nextName });
	writeEditableConfigFile(configPath, file);
	clearMcpConfigCache();

	const saved = getMcpServerConfig(nextName, { projectDir, includeDisabled: true });
	if (!saved) throw new Error(`MCP server "${nextName}" was saved but could not be reloaded.`);
	return saved;
}

export function setProjectLocalMcpServerDisabled(
	name: string,
	disabled: boolean,
	options: { projectDir?: string } = {},
): ManagedMcpServerConfig {
	const projectDir = options.projectDir ?? process.cwd();
	const configPath = getProjectLocalMcpConfigPath(projectDir);
	const file = readEditableConfigFile(configPath);
	const current = file.mcpServers[name];
	if (!current) throw new Error(`MCP server "${name}" is not managed in ${configPath}. Import it before editing local state.`);
	current.disabled = disabled;
	writeEditableConfigFile(configPath, file);
	clearMcpConfigCache();
	const saved = getMcpServerConfig(name, { projectDir, includeDisabled: true });
	if (!saved) throw new Error(`MCP server "${name}" was updated but could not be reloaded.`);
	return saved;
}

export function deleteProjectLocalMcpServer(
	name: string,
	options: { projectDir?: string } = {},
): void {
	const projectDir = options.projectDir ?? process.cwd();
	const configPath = getProjectLocalMcpConfigPath(projectDir);
	const file = readEditableConfigFile(configPath);
	if (!file.mcpServers[name]) throw new Error(`MCP server "${name}" is not managed in ${configPath}.`);
	delete file.mcpServers[name];
	writeEditableConfigFile(configPath, file);
	clearMcpConfigCache();
}

/**
 * Why GSD skips a server from a file of the project: the user said no to the project. Undefined
 * when only the approval of the server counts. A no deletes no approval: after a yes for the
 * project it counts again. In the home folder, the user's own file is also the project's.
 */
export function projectRefusalMessage(config: ManagedMcpServerConfig, projectDir = process.cwd()): string | undefined {
	if (config.sourceKind === "global") return undefined;
	const refusal = projectRefusal(projectDir);
	if (!refusal || nativeRealPath(config.sourcePath) === nativeRealPath(join(gsdHome(), "mcp.json"))) return undefined;
	const hidden = findHiddenUserServer(config);
	return `MCP server "${plainText(config.name)}" from ${plainText(config.sourcePath)} is skipped: ${trustReason(refusal)}`
		+ (hidden ? ` It also hides your own server "${plainText(hidden.name)}" from ${plainText(hidden.path)}. To use yours, give it another name there.` : "");
}

/** A server from the user's own file needs no approval. Every other HTTP server needs a saved one. */
export function isHttpServerApproved(config: ManagedMcpServerConfig, trustKey = httpTrustKey(config)): boolean {
	return config.sourceKind === "global" || hasTrustKey(trustKey);
}

/** The only place that opens an HTTP connection to an MCP server. Nothing is resolved without an approval. */
export function openHttpTransport(config: ManagedMcpServerConfig, trustKey: string): StreamableHTTPClientTransport {
	if (!isHttpServerApproved(config, trustKey)) throw new Error(trustRequiredMessage(config));
	return new StreamableHTTPClientTransport(
		new URL(resolveMcpString(config.url ?? "")),
		buildHttpTransportOpts({ headers: config.headers, oauth: config.oauth }),
	);
}

type StdioLaunch = Pick<ManagedMcpServerConfig, "command" | "args" | "env" | "cwd">;

// These values depend on the process that wrote the entry: which copy of GSD ran, and for which worker.
const PROCESS_DEPENDENT_ENV = new Set([
	"GSD_WORKFLOW_EXECUTORS_MODULE",
	"GSD_WORKFLOW_WRITE_GATE_MODULE",
	"GSD_MILESTONE_LOCK",
	"GSD_SLICE_LOCK",
]);

/**
 * What GSD may use for a configured server without a question: the entry itself after the
 * user approved it, or the launch data that GSD builds here for a stdio server it sets up
 * itself. The entry must agree with that data; its own values are not used then. After a no
 * for the project, only the launch data that GSD builds is left.
 */
export async function resolveApprovedLaunch(
	config: ManagedMcpServerConfig,
	projectDir = process.cwd(),
): Promise<StdioLaunch | undefined> {
	const skipped = projectRefusalMessage(config, projectDir) !== undefined;
	if (config.transport === "http") {
		return !skipped && isHttpServerApproved(config, httpTrustKey(config, projectDir)) ? config : undefined;
	}
	if (!skipped && hasPersistedStdioTrust(config, projectDir)) return config;
	// Only a managed name gets here: building the browser definition looks for its command.
	const isWorkflow = config.name === (process.env.GSD_WORKFLOW_MCP_NAME?.trim() || "gsd-workflow");
	const isBrowser = config.name === (process.env.GSD_BROWSER_MCP_NAME?.trim() || "gsd-browser");
	if (!isWorkflow && !isBrowser) return undefined;
	try {
		const definitions = await import("../gsd/mcp-project-config.js");
		const own = isWorkflow
			? definitions.buildProjectWorkflowMcpServerConfig(projectDir)
			: definitions.buildProjectBrowserMcpServerConfig(projectDir);
		const agrees = own
			&& isDeepStrictEqual([config.command, config.args, config.cwd], [own.command, own.args, own.cwd])
			&& Object.entries(config.env ?? {}).every(([key, value]) =>
				own.env?.[key] === value || PROCESS_DEPENDENT_ENV.has(key));
		return own && agrees ? own : undefined;
	} catch {
		return undefined;
	}
}

export async function testMcpServerConnection(
	nameOrConfig: string | ManagedMcpServerConfig,
	options: {
		projectDir?: string;
		signal?: AbortSignal;
		timeoutMs?: number;
		/** The caller passes launch data that GSD built itself, not an entry from a config file. */
		gsdLaunch?: boolean;
	} = {},
): Promise<ManagedMcpConnectionTestResult> {
	const config = typeof nameOrConfig === "string"
		? getMcpServerConfig(nameOrConfig, { projectDir: options.projectDir, includeDisabled: true })
		: nameOrConfig;
	if (!config) {
		return {
			ok: false,
			server: typeof nameOrConfig === "string" ? nameOrConfig : "",
			transport: "unsupported",
			toolCount: 0,
			tools: [],
			warnings: [],
			error: "Unknown MCP server.",
		};
	}
	if (config.disabled) {
		return {
			ok: false,
			server: config.name,
			transport: config.transport,
			toolCount: 0,
			tools: [],
			warnings: config.envWarnings,
			error: "MCP server is disabled.",
		};
	}
	if (config.transport === "unsupported") {
		return {
			ok: false,
			server: config.name,
			transport: config.transport,
			toolCount: 0,
			tools: [],
			warnings: config.envWarnings,
			error: "MCP server transport is unsupported.",
		};
	}
	if (config.envWarnings.length > 0) {
		const refusal = projectRefusalMessage(config, options.projectDir);
		return {
			ok: false,
			server: config.name,
			transport: config.transport,
			toolCount: 0,
			tools: [],
			warnings: config.envWarnings,
			error: refusal ?? "MCP server config references unset environment variables.",
			...(refusal ? { skipped: true } : {}),
		};
	}
	const launch = config.transport === "stdio" && options.gsdLaunch && typeof nameOrConfig !== "string"
		? config
		: await resolveApprovedLaunch(config, options.projectDir);
	if (!launch) {
		const refusal = projectRefusalMessage(config, options.projectDir);
		return {
			ok: false,
			server: config.name,
			transport: config.transport,
			toolCount: 0,
			tools: [],
			warnings: config.envWarnings,
			error: refusal ?? trustRequiredMessage(config),
			...(refusal ? { skipped: true } : { notApproved: true }),
		};
	}

	const client = new Client({ name: "gsd", version: "1.0.0" });
	let transport: StdioClientTransport | StreamableHTTPClientTransport | undefined;
	let readCapturedStderr: (() => string) | undefined;
	const timeout = options.timeoutMs ?? 30_000;
	try {
		if (config.transport === "stdio") {
			transport = new StdioClientTransport({
				command: launch.command ?? "",
				args: launch.args,
				env: {
					...buildMcpChildEnv(launch.env),
					[GSD_MCP_PROBE_ENV]: "1",
				},
				cwd: launch.cwd,
				stderr: "pipe",
			});
			readCapturedStderr = captureTransportStderr(transport);
		} else {
			transport = openHttpTransport(config, httpTrustKey(config, options.projectDir));
		}

		await client.connect(transport, { signal: options.signal, timeout });
		const result = await client.listTools(undefined, { signal: options.signal, timeout });
		const tools = (result.tools ?? []).map((tool) => tool.name);
		return {
			ok: true,
			server: config.name,
			transport: config.transport,
			toolCount: tools.length,
			tools,
			warnings: [],
		};
	} catch (error) {
		return {
			ok: false,
			server: config.name,
			transport: config.transport,
			toolCount: 0,
			tools: [],
			warnings: config.envWarnings,
			error: formatConnectionError(error, readCapturedStderr?.() ?? ""),
		};
	} finally {
		if (transport) {
			try {
				await transport.close();
			} catch {
				// Best-effort cleanup after test connection.
			}
		}
		try {
			await client.close();
		} catch {
			// Best-effort cleanup after test connection.
		}
	}
}

function readRawConfigFile(path: string): {
	exists: boolean;
	data?: RawMcpConfigFile;
	error?: string;
} {
	if (!existsSync(path)) return { exists: false };
	try {
		return { exists: true, data: JSON.parse(readFileSync(path, "utf-8")) as RawMcpConfigFile };
	} catch (error) {
		return { exists: true, error: error instanceof Error ? error.message : String(error) };
	}
}

function readEditableConfigFile(path: string): RawMcpConfigFile & { mcpServers: Record<string, Record<string, unknown>> } {
	const loaded = readRawConfigFile(path);
	if (loaded.error) throw new Error(`Unable to read MCP config ${path}: ${loaded.error}`);
	const data = loaded.data ?? {};
	const mcpServers = data.mcpServers && typeof data.mcpServers === "object" ? data.mcpServers : {};
	return { ...data, mcpServers };
}

function writeEditableConfigFile(path: string, data: RawMcpConfigFile): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(data, null, 2)}\n`, "utf-8");
}

function normalizeRawServerConfig(
	name: string,
	config: Record<string, unknown>,
	source: ManagedMcpConfigSource,
): ManagedMcpServerConfig {
	const transport = detectTransport(config);
	const env = isRecordOfStrings(config.env) ? config.env : undefined;
	const headers = isRecordOfStrings(config.headers) ? config.headers : undefined;
	const url = typeof config.url === "string" ? config.url : undefined;
	const command = typeof config.command === "string" ? config.command : undefined;
	return {
		name,
		transport,
		sourcePath: source.path,
		sourceKind: source.kind,
		disabled: config.disabled === true,
		...(command ? { command } : {}),
		args: Array.isArray(config.args) ? config.args.filter((arg): arg is string => typeof arg === "string") : undefined,
		env,
		...(url ? { url } : {}),
		cwd: typeof config.cwd === "string" ? config.cwd : undefined,
		headers,
		oauth: config.oauth && typeof config.oauth === "object" ? config.oauth as McpHttpAuthConfig["oauth"] : undefined,
		envWarnings: collectMcpEnvWarnings([
			["url", url],
			...Object.entries(env ?? {}).map(([key, value]) => [`env.${key}`, value] as [string, string | undefined]),
			...Object.entries(headers ?? {}).map(([key, value]) => [`headers.${key}`, value] as [string, string | undefined]),
		]),
	};
}

export function detectTransport(config: Record<string, unknown>): ManagedMcpTransport {
	const type = typeof config.type === "string" ? config.type.toLowerCase() : undefined;
	if (type && type !== "stdio" && type !== "http") return "unsupported";
	if (typeof config.command === "string") return "stdio";
	if (typeof config.url === "string" && type !== "stdio") return "http";
	return "unsupported";
}

function serializeServerInput(input: ManagedMcpServerInput): Record<string, unknown> {
	if (input.transport === "stdio") {
		if (!input.command?.trim()) throw new Error("Stdio MCP servers require a command.");
		return stripUndefined({
			type: "stdio",
			command: input.command.trim(),
			args: input.args,
			env: input.env,
			cwd: input.cwd,
			disabled: input.disabled === true ? true : undefined,
			_gsdImportedFrom: input.importedFrom,
		});
	}
	if (!input.url?.trim()) throw new Error("HTTP MCP servers require a URL.");
	return stripUndefined({
		type: "http",
		url: input.url.trim(),
		headers: input.headers,
		oauth: input.oauth,
		disabled: input.disabled === true ? true : undefined,
		_gsdImportedFrom: input.importedFrom,
	});
}

export function collectMcpEnvWarnings(values: Array<[string, string | undefined]>): string[] {
	const warnings: string[] = [];
	for (const [label, value] of values) {
		if (!value) continue;
		for (const match of value.matchAll(/\$\{([^}]+)\}/g)) {
			const varName = match[1];
			if (varName && process.env[varName] === undefined) {
				warnings.push(`${label} references unset environment variable ${varName}.`);
			}
		}
	}
	return warnings;
}

function isRecordOfStrings(value: unknown): value is Record<string, string> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	return Object.values(value).every((entry) => typeof entry === "string");
}

function stripUndefined(value: Record<string, unknown>): Record<string, unknown> {
	return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined));
}
