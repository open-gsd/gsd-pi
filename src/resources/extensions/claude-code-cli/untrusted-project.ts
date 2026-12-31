// gsd-pi - Claude Code in a project that the user has not trusted
/**
 * Without a yes for the project, a Claude Code turn outside GSD phases uses only the
 * user's settings and the MCP servers that GSD builds itself. This module keeps the
 * answer of the process, the permissions of the session and the texts for the user.
 */
import { existsSync } from "node:fs";
import { FOLDER_NOT_TRUSTED } from "@opengsd/contracts";

let projectTrusted = false;

/** index.ts sets this from `ctx.isProjectTrusted()`. Until then the project counts as not trusted. */
export function setClaudeCodeProjectTrusted(trusted: boolean): void {
	projectTrusted = trusted;
}

export function isClaudeCodeProjectTrusted(): boolean {
	return projectTrusted;
}

const HOW_TO_TRUST = "To trust it, answer /trust in a terminal and start gsd again. "
	+ "For one run, put --approve before the command: gsd --approve, or gsd --approve headless ...";

const NOTICE = "You have not trusted this project. Claude Code runs here without the project's Claude Code settings, hooks, "
	+ "MCP servers and skills, and without your own MCP servers and claude.ai connectors. "
	+ "GSD can still put project instructions from AGENTS.md or CLAUDE.md into the prompt, even after a no. "
	+ `"Always Allow" counts for this session at most. ${HOW_TO_TRUST}`;

// Extensions can be loaded more than once in a process. The notice comes once.
const noticeKey = Symbol.for("gsd.claudeCodeUntrustedNotice");
const shared = globalThis as { [noticeKey]?: boolean };

/** Say once per process what is off. Without a UI the text goes to stderr. */
export function announceUntrustedProject(ui: { notify(message: string, type?: "info" | "warning" | "error"): void } | undefined): void {
	if (shared[noticeKey]) return;
	shared[noticeKey] = true;
	if (ui) ui.notify(NOTICE, "warning");
	else console.warn(`[claude-code] ${NOTICE}`);
}

// ---------------------------------------------------------------------------
// "Always Allow"
// ---------------------------------------------------------------------------

interface PermissionRule {
	toolName: string;
	ruleContent?: string;
}

/** The parts of the SDK's PermissionUpdate that GSD reads. */
interface PermissionUpdate {
	type?: string;
	behavior?: string;
	rules?: PermissionRule[];
}

// Every turn is a new Claude Code process, so GSD keeps the rules of the session.
let sessionRules: PermissionRule[] = [];

export function clearSessionPermissions(): void {
	sessionRules = [];
}

function ruleText({ toolName, ruleContent }: PermissionRule): string {
	return ruleContent ? `${toolName}(${ruleContent})` : toolName;
}

/**
 * Narrow the permission updates of one "Always Allow" to the tool that the user was asked
 * about. Its rules count for the session. Rules for other tools, added directories and a
 * change of the mode are dropped: the answer is for this tool only. Nothing is saved
 * in a settings file. The notice names what is left.
 */
export function allowForSession(toolName: string, updates: unknown[]): { updates: Array<Record<string, unknown>>; notice: string } {
	const rules = (updates as PermissionUpdate[])
		.flatMap((update) => update.type === "addRules" && update.behavior === "allow" ? update.rules ?? [] : [])
		.filter((rule) => rule.toolName === toolName);
	if (rules.length === 0) return { updates: [], notice: `Allowed only this time: ${toolName}` };
	sessionRules.push(...rules);
	return {
		updates: [{ type: "addRules", rules, behavior: "allow", destination: "session" }],
		notice: `Allowed for this session: ${rules.map(ruleText).join(", ")}`,
	};
}

/** The Bash rules of the session, in the form of `readBashAllowRulesFromSettings`. */
export function sessionBashAllowRules(): string[] {
	return sessionRules.flatMap(({ toolName, ruleContent }) => toolName === "Bash" && ruleContent ? [ruleContent] : []);
}

/** The rules of the session as Claude Code settings for the next turn, or undefined when there are none. */
export function sessionPermissionSettings(): { permissions: { allow: string[] } } | undefined {
	if (sessionRules.length === 0) return undefined;
	const allow = sessionRules.map(({ toolName, ruleContent }) =>
		ruleText({ toolName, ruleContent: ruleContent?.replace(/[\\()]/g, "\\$&") }));
	return { permissions: { allow: [...new Set(allow)] } };
}

// ---------------------------------------------------------------------------
// Managed MCP file of an organisation
// ---------------------------------------------------------------------------

/** Claude Code stops with one of these sentences when it gets MCP options beside a managed MCP file. */
const MANAGED_MCP_SENTENCES = [
	"You cannot use --strict-mcp-config when an enterprise MCP config is present",
	"You cannot dynamically configure MCP servers when an enterprise MCP config is present",
];

function managedMcpPath(): string {
	if (process.platform === "darwin") return "/Library/Application Support/ClaudeCode/managed-mcp.json";
	if (process.platform === "win32") return "C:\\Program Files\\ClaudeCode\\managed-mcp.json";
	return "/etc/claude-code/managed-mcp.json";
}

/** Only looks whether the file is there. Its content does not matter here. */
export function hasManagedMcpFile(): boolean {
	return existsSync(managedMcpPath());
}

/** The sentence about the managed MCP file in Claude Code's stderr, if it is there. */
export function managedMcpSentence(stderr: string): string | undefined {
	return MANAGED_MCP_SENTENCES.find((sentence) => stderr.includes(sentence));
}

/** Why Claude Code does not start. In a phase a yes does not help, so the text does not name it. */
export function managedMcpRefusal(gsdPhase: string | undefined, sentence?: string): string {
	return [
		"Claude Code does not start here.",
		...(sentence ? [`It says: "${sentence}".`] : []),
		`The managed Claude setup of this computer cannot run with the limits that GSD uses ${FOLDER_NOT_TRUSTED}.`,
		gsdPhase
			? "GSD workflow steps cannot use Claude Code on this computer. Choose another provider with /gsd model."
			: HOW_TO_TRUST,
	].join(" ");
}
