import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

import type { ManagedMcpServerConfig } from "./manager.js";

// Version 2 holds the answers given in an interactive session. Entries of another
// version count as "not decided yet".
const STORE_VERSION = 2;

interface TrustStoreFile {
	version: typeof STORE_VERSION;
	entries: string[];
}

function gsdHomeDir(): string {
	return process.env.GSD_HOME ? resolve(process.env.GSD_HOME) : join(homedir(), ".gsd");
}

function trustStorePath(): string {
	return join(gsdHomeDir(), "mcp-stdio-trust.json");
}

/** One spelling per folder: links, Windows letter case and short names give the same path. */
function nativeRealPath(path: string): string {
	const absolute = resolve(path);
	try {
		return realpathSync.native(absolute);
	} catch {
		return absolute;
	}
}

/** The store gets only this hash, never an environment value. */
function envHash(env: Record<string, string> = {}): string {
	const entries = Object.entries(env).sort(([a], [b]) => (a < b ? -1 : 1));
	return createHash("sha256").update(JSON.stringify(entries)).digest("hex");
}

/** An approval covers exactly this: another command, argument, folder or environment is a new server. */
export function stdioPersistTrustKey(config: ManagedMcpServerConfig, projectRoot: string = process.cwd()): string {
	return JSON.stringify({
		project: nativeRealPath(projectRoot),
		name: config.name,
		sourcePath: nativeRealPath(config.sourcePath),
		command: config.command,
		args: config.args ?? [],
		cwd: config.cwd === undefined ? null : nativeRealPath(resolve(projectRoot, config.cwd)),
		envHash: envHash(config.env),
	});
}

function readStore(): TrustStoreFile {
	const path = trustStorePath();
	if (!existsSync(path)) return { version: STORE_VERSION, entries: [] };
	try {
		const parsed = JSON.parse(readFileSync(path, "utf-8")) as TrustStoreFile;
		if (parsed?.version !== STORE_VERSION || !Array.isArray(parsed.entries)) return { version: STORE_VERSION, entries: [] };
		return { version: STORE_VERSION, entries: parsed.entries.filter((entry) => typeof entry === "string") };
	} catch {
		return { version: STORE_VERSION, entries: [] };
	}
}

export function hasPersistedStdioTrust(config: ManagedMcpServerConfig, projectRoot?: string): boolean {
	const key = stdioPersistTrustKey(config, projectRoot);
	return readStore().entries.includes(key);
}

export function stdioTrustRequiredMessage(config: ManagedMcpServerConfig): string {
	const name = config.name.replace(/[\p{Cc}\p{Cf}]/gu, "");
	return `MCP server "${name}" is a ${config.sourceKind} stdio command from ${config.sourcePath}. ` +
		`Trust required; run mcp_discover for "${name}" once in an interactive GSD session (start gsd in a terminal in this folder) and answer yes.`;
}

export function persistStdioTrust(config: ManagedMcpServerConfig, projectRoot?: string): void {
	const key = stdioPersistTrustKey(config, projectRoot);
	const store = readStore();
	if (store.entries.includes(key)) return;
	store.entries.push(key);
	const path = trustStorePath();
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(store, null, 2)}\n`, "utf-8");
}
