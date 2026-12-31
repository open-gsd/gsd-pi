import type { McpToolDef } from "./mcp-server.js";

export type WorkflowMcpAdapterToolLoader = () => Promise<McpToolDef[]>;

async function loadWorkflowMcpAdapterTools(): Promise<McpToolDef[]> {
	const { createWorkflowMcpAdapterToolDefs, SessionManager } = await import("@opengsd/mcp-server");
	const { projectTrustChildArgs } = await import("./resources/shared/project-trust.js");
	return createWorkflowMcpAdapterToolDefs(new SessionManager(projectTrustChildArgs));
}

export function mergeMcpModeTools(
	baseTools: readonly McpToolDef[],
	adapterTools: readonly McpToolDef[],
): McpToolDef[] {
	const merged = [...baseTools];
	const seen = new Set(merged.map((tool) => tool.name));
	for (const tool of adapterTools) {
		if (seen.has(tool.name)) continue;
		seen.add(tool.name);
		merged.push(tool);
	}
	return merged;
}

export async function buildMcpModeTools(
	baseTools: readonly McpToolDef[],
	loadAdapterTools: WorkflowMcpAdapterToolLoader = loadWorkflowMcpAdapterTools,
	allowedToolNames?: readonly string[],
): Promise<McpToolDef[]> {
	const merged = mergeMcpModeTools(baseTools, await loadAdapterTools());
	if (!allowedToolNames) return merged;
	const allowed = new Set(allowedToolNames);
	return merged.filter((tool) => allowed.has(tool.name));
}
