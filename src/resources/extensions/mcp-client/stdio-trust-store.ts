import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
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
export function nativeRealPath(path: string): string {
	const absolute = resolve(path);
	try {
		return realpathSync.native(absolute);
	} catch {
		return absolute;
	}
}

function sha256(value: unknown): string {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** The store gets only this hash, never an environment value. */
function envHash(env: Record<string, string> = {}): string {
	return sha256(Object.entries(env).sort(([a], [b]) => (a < b ? -1 : 1)));
}

function sortKeys(value: unknown): unknown {
	if (Array.isArray(value)) return value.map(sortKeys);
	if (!value || typeof value !== "object") return value;
	return Object.fromEntries(
		Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, entry]) => [key, sortKeys(entry)]),
	);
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

/** The same for an HTTP server: its address, headers and sign-in data, as they are written in the file. */
export function httpTrustKey(config: ManagedMcpServerConfig, projectRoot: string = process.cwd()): string {
	// Header names that differ only in letter case are sent as one header, in their order. That order counts.
	const headers = Object.entries(config.headers ?? {})
		.map(([name, value]) => ({ sortName: name.toLowerCase(), entry: [name, value] }))
		.sort((a, b) => (a.sortName < b.sortName ? -1 : a.sortName > b.sortName ? 1 : 0))
		.map(({ entry }) => entry);
	return JSON.stringify({
		kind: "http",
		project: nativeRealPath(projectRoot),
		name: config.name,
		sourcePath: nativeRealPath(config.sourcePath),
		digest: sha256([config.url, headers, sortKeys(config.oauth)]),
	});
}

/**
 * Tries to give an existing store the mode for its user only. Skips Windows and a store that
 * gives other users no rights. When the mode cannot be changed, the store stays as it is.
 */
function makePrivate(path: string): void {
	if (process.platform === "win32") return;
	try {
		if (statSync(path).mode & 0o077) chmodSync(path, 0o600);
	} catch {
		// This file system has no modes, or the file belongs to another user.
	}
}

function readStore(): TrustStoreFile {
	const path = trustStorePath();
	if (!existsSync(path)) return { version: STORE_VERSION, entries: [] };
	makePrivate(path);
	try {
		const parsed = JSON.parse(readFileSync(path, "utf-8")) as TrustStoreFile;
		if (parsed?.version !== STORE_VERSION || !Array.isArray(parsed.entries)) return { version: STORE_VERSION, entries: [] };
		return { version: STORE_VERSION, entries: parsed.entries.filter((entry) => typeof entry === "string") };
	} catch {
		return { version: STORE_VERSION, entries: [] };
	}
}

export function hasTrustKey(key: string): boolean {
	return readStore().entries.includes(key);
}

export function hasPersistedStdioTrust(config: ManagedMcpServerConfig, projectRoot?: string): boolean {
	return hasTrustKey(stdioPersistTrustKey(config, projectRoot));
}

/** Text from a config file without control and format characters. */
export function plainText(text: string): string {
	return text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, "");
}

export function trustRequiredMessage(config: ManagedMcpServerConfig): string {
	const name = plainText(config.name);
	const kind = config.transport === "http" ? "HTTP server" : "stdio command";
	return `MCP server "${name}" is a ${config.sourceKind} ${kind} from ${config.sourcePath}. ` +
		`Trust required; run mcp_discover for "${name}" once in an interactive GSD session (start gsd in a terminal in this folder, or open this folder in gsd --web) and answer yes.`;
}

export function saveTrustKey(key: string): void {
	const store = readStore();
	if (store.entries.includes(key)) return;
	store.entries.push(key);
	const path = trustStorePath();
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${JSON.stringify(store, null, 2)}\n`, { encoding: "utf-8", mode: 0o600 }); // asked for when the file is new; for an existing one see makePrivate()
}

export function persistStdioTrust(config: ManagedMcpServerConfig, projectRoot?: string): void {
	saveTrustKey(stdioPersistTrustKey(config, projectRoot));
}
