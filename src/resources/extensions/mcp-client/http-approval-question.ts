/**
 * gsd-pi — The question before GSD connects to an HTTP MCP server of a project.
 *
 * File Purpose: Shows where the data goes and which variables of the user it contains.
 * Fixed values of the file and values of variables are never part of the text.
 */

import type { ManagedMcpServerConfig } from "./manager.js";
import { plainText } from "./stdio-trust-store.js";

const VARIABLE = /\$\{([^}]+)\}/g;
const FIXED_VALUE = "[fixed value in the file]";

function variableNames(text: string): string[] {
	return Array.from(text.matchAll(VARIABLE), (match) => match[1] ?? "");
}

/** Scheme, host and port, or a remark if they depend on a variable. */
function describeDestination(url: string): string {
	const variable = url.search(VARIABLE);
	const fixedStart = variable < 0 ? url : url.slice(0, variable);
	// Read the start as a URL parser does. The question names a destination only when that part is fixed.
	const parsedStart = fixedStart.replace(/^[\u0000-\u0020]+|[\t\n\r]/g, "");
	if (variable >= 0 && !/^https?:[\\/]*[^\\/?#]+[\\/?#]/i.test(parsedStart)) return "template, destination unknown";
	try {
		const { protocol, hostname, port } = new URL(fixedStart);
		return `${protocol}//${hostname}:${port || (protocol === "https:" ? "443" : "80")}`;
	} catch {
		return "not a valid address";
	}
}

function maskFixedParts(value: string): string {
	const parts = value.split(/(\$\{[^}]+\})/).filter(Boolean);
	return parts.map((part) => (/^\$\{[^}]+\}$/.test(part) ? part : FIXED_VALUE)).join("");
}

export function formatHttpApprovalQuestion(
	config: ManagedMcpServerConfig,
	hiddenUserServer?: { name: string; path: string },
): string {
	const url = config.url ?? "";
	const headers = Object.entries(config.headers ?? {});
	// With sign-in data, the connection does not use the headers (see buildHttpTransportOpts).
	const sentText = config.oauth ? [url] : [url, ...headers.map(([, value]) => value)];
	const variables = [...new Set(sentText.flatMap(variableNames))];
	return [
		`Connect to: ${describeDestination(url)}`,
		`Your environment variables that are sent there: ${variables.join(", ") || "none"}`,
		headers.length === 0 ? "Headers: none" : config.oauth ? "Headers (not sent, sign-in is used):" : "Headers:",
		...headers.map(([name, value]) => `  ${name}: ${maskFixedParts(value)}`),
		...(config.oauth ? ["Sign-in (OAuth) is configured in the file."] : []),
		`Config file: ${config.sourcePath}`,
		...(hiddenUserServer
			? [`It is used instead of your own server "${hiddenUserServer.name}" from ${hiddenUserServer.path}.`]
			: []),
		"Only approve MCP servers you trust.",
	].map(plainText).join("\n");
}
