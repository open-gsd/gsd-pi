// gsd-pi + Subagent launch contract and child process safety helpers.

import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager } from "@gsd/pi-coding-agent";
import { shellEscape } from "../cmux/index.js";
import { normalizeAgentModel, type AgentConfig } from "./agents.js";

export const SUBAGENT_CHILD_ENV_VAR = "GSD_SUBAGENT_CHILD";
export const SUBAGENT_CHILD_ENV_VALUE = "1";
export const SUBAGENT_RUNTIME_CONTRACT_ROOT_ENV_VAR = "GSD_RUNTIME_CONTRACT_ROOT";

export type SubagentContextMode = "fresh" | "fork";

export type SubagentSessionArgs =
	| { mode: "fresh" }
	| { mode: "fork"; sessionFile: string; sessionDir?: string };

export interface SubagentParentSessionManager {
	getSessionFile(): string | undefined;
	getLeafId(): string | null;
	getSessionDir(): string;
}

export interface SubagentLaunchInput {
	agent: AgentConfig;
	task: string;
	tmpPromptPath: string | null;
	modelOverride?: string;
	/** Reasoning effort override forwarded as `--thinking` (ADR-026 / #508). */
	thinkingOverride?: string;
	contextMode?: SubagentContextMode;
	parentSessionManager?: SubagentParentSessionManager;
	session?: SubagentSessionArgs;
	cwd?: string;
	defaultCwd: string;
	projectRoot?: string;
	projectRootSourceCwd?: string;
}

export interface SubagentLaunchPlan {
	args: string[];
	env: NodeJS.ProcessEnv;
	cwd: string;
	session: SubagentSessionArgs;
}

export function isSubagentChildProcess(env: NodeJS.ProcessEnv = process.env): boolean {
	return env[SUBAGENT_CHILD_ENV_VAR] === SUBAGENT_CHILD_ENV_VALUE;
}

export function buildSubagentProcessEnv(
	env: NodeJS.ProcessEnv = process.env,
	runtimeContractRoot?: string,
): NodeJS.ProcessEnv {
	const childEnv: NodeJS.ProcessEnv = {
		...env,
		[SUBAGENT_CHILD_ENV_VAR]: SUBAGENT_CHILD_ENV_VALUE,
	};
	for (const name of Object.keys(childEnv)) {
		if (name.startsWith("CMUX_CUA_")) delete childEnv[name];
	}
	if (runtimeContractRoot) childEnv[SUBAGENT_RUNTIME_CONTRACT_ROOT_ENV_VAR] = path.resolve(runtimeContractRoot);
	else delete childEnv[SUBAGENT_RUNTIME_CONTRACT_ROOT_ENV_VAR];
	return childEnv;
}

const CMUX_CUA_CHILD_ENV_NAMES = [
	"CMUX_CUA_SOCKET_PATH",
	"CMUX_CUA_CODEX_SOCKET_PATH",
	"CMUX_CUA_STATE_DIR",
	"CMUX_CUA_RUNTIME_SCOPE",
	"CMUX_CUA_CLIENT_PATH",
	"CMUX_CUA_SOCKET_AUTH_TOKEN",
	"CMUX_CUA_SOCKET_HOST_AUTH_TOKEN",
	"CMUX_CUA_AUTH_TOKEN_FILE",
	"CMUX_CUA_DEFAULT_SESSION",
	"CMUX_CUA_STATE_OWNER_PID",
	"CMUX_CUA_MCP_FORCE_PROXY",
	"CMUX_CUA_EXTERNAL_PERMISSION_FLOW",
	"CMUX_CUA_TELEMETRY_ENABLED",
	"CMUX_CUA_UPDATE_CHECK",
] as const;

export function buildShellEnvUnsets(env: NodeJS.ProcessEnv = process.env): string[] {
	const names = new Set<string>(CMUX_CUA_CHILD_ENV_NAMES);
	for (const name of Object.keys(env)) {
		if (/^CMUX_CUA_[A-Z0-9_]+$/.test(name)) names.add(name);
	}
	return [...names].sort().flatMap((name) => ["-u", name]);
}

export function buildShellEnvAssignments(env: NodeJS.ProcessEnv = process.env): string[] {
	return [SUBAGENT_CHILD_ENV_VAR, SUBAGENT_RUNTIME_CONTRACT_ROOT_ENV_VAR]
		.flatMap((name) => env[name] ? [`${name}=${shellEscape(env[name])}`] : []);
}

function isWithin(root: string, candidate: string): boolean {
	const rel = path.relative(root, candidate);
	return rel === "" || (!rel.startsWith(`..${path.sep}`) && rel !== ".." && !path.isAbsolute(rel));
}

function resolveExistingPath(candidate: string): string | undefined {
	try {
		return fs.realpathSync.native(path.resolve(candidate));
	} catch {
		return undefined;
	}
}

export function resolveSubagentProjectRoot(defaultCwd: string, sourceCwd: string): string | undefined {
	const parent = resolveExistingPath(defaultCwd);
	const source = resolveExistingPath(sourceCwd);
	if (!parent || !source) return undefined;
	return isWithin(parent, source) ? parent : source;
}

export type SubagentSelectionSource = "dispatch-override" | "role-frontmatter" | "child-default";

export interface SubagentSelection {
	source: SubagentSelectionSource;
	requested?: string;
}

export interface SubagentModelSelection extends SubagentSelection {
	/** Assistant-message model ID, not proof of provider entitlement or accepted effort. */
	observed?: string;
}

/** Preserve dispatch precedence and record only the actual requested CLI flags.
 * No flag means the child resolves its own defaults. The bootstrap policy is
 * advisory; an override does not identify whether a human or policy chose it.
 */
export function resolveSubagentSelections(
	agent: AgentConfig | undefined,
	modelOverride?: string,
	thinkingOverride?: string,
): { modelSelection: SubagentModelSelection; thinkingSelection: SubagentSelection } {
	const select = (override: string | undefined, role: string | undefined): SubagentSelection => {
		const requested = override ?? role;
		return requested
			? { source: override !== undefined ? "dispatch-override" : "role-frontmatter", requested }
			: { source: "child-default" };
	};
	return {
		modelSelection: select(modelOverride, normalizeAgentModel(agent?.model)),
		thinkingSelection: select(thinkingOverride, agent?.thinking),
	};
}

export function buildSubagentProcessArgs(
	agent: AgentConfig,
	task: string,
	tmpPromptPath: string | null,
	modelOverride?: string,
	thinkingOverride?: string,
	session: SubagentSessionArgs = { mode: "fresh" },
): string[] {
	const args: string[] = ["--mode", "json", "-p"];
	if (session.mode === "fork") {
		args.push("--session", session.sessionFile);
		if (session.sessionDir) args.push("--session-dir", session.sessionDir);
	} else {
		args.push("--no-session");
	}
	const { modelSelection, thinkingSelection } = resolveSubagentSelections(agent, modelOverride, thinkingOverride);
	if (modelSelection.requested) args.push("--model", modelSelection.requested);
	// Reasoning effort travels with the model (ADR-026 / #508). The child CLI
	// validates `--thinking` and clamps to the resolved model at dispatch.
	if (thinkingSelection.requested) args.push("--thinking", thinkingSelection.requested);
	if (agent.tools && agent.tools.length > 0) args.push("--tools", agent.tools.join(","));
	if (tmpPromptPath) args.push("--append-system-prompt", tmpPromptPath);
	args.push(`Task: ${task}`);
	return args;
}

export function resolveSubagentSessionArgs(
	contextMode: SubagentContextMode = "fresh",
	parentSessionManager?: SubagentParentSessionManager,
): SubagentSessionArgs {
	if (contextMode === "fresh") return { mode: "fresh" };

	if (!parentSessionManager) {
		throw new Error("Forked subagent context requires a parent session manager.");
	}

	const parentSessionFile = parentSessionManager.getSessionFile();
	if (!parentSessionFile) {
		throw new Error("Forked subagent context requires a persisted parent session file; current session is in-memory.");
	}
	if (!fs.existsSync(parentSessionFile)) {
		throw new Error(`Forked subagent context could not read parent session file: ${parentSessionFile}`);
	}

	const leafId = parentSessionManager.getLeafId();
	if (!leafId) {
		throw new Error("Forked subagent context requires a parent session leaf to branch from.");
	}

	const sessionDir = parentSessionManager.getSessionDir?.();
	const parentSession = SessionManager.open(parentSessionFile, sessionDir);
	const childSessionFile = parentSession.createBranchedSession(leafId);
	if (!childSessionFile) {
		throw new Error("Forked subagent context could not create a branched child session.");
	}

	return {
		mode: "fork",
		sessionFile: childSessionFile,
		...(sessionDir ? { sessionDir: path.resolve(sessionDir) } : {}),
	};
}

export function createSubagentLaunchPlan(input: SubagentLaunchInput): SubagentLaunchPlan {
	const session = input.session ?? resolveSubagentSessionArgs(input.contextMode ?? "fresh", input.parentSessionManager);
	const requestedCwd = path.resolve(input.cwd ?? input.defaultCwd);
	const resolvedCwd = resolveExistingPath(requestedCwd);
	const cwd = resolvedCwd ?? requestedCwd;
	const defaultCwd = resolveExistingPath(input.defaultCwd);
	const candidateProjectRoot = input.projectRoot
		? resolveExistingPath(input.projectRoot)
		: defaultCwd;
	const authoritySourceCwd = resolveExistingPath(input.projectRootSourceCwd ?? requestedCwd);
	const projectRoot = resolvedCwd && candidateProjectRoot && authoritySourceCwd
		&& isWithin(candidateProjectRoot, authoritySourceCwd)
		? candidateProjectRoot
		: undefined;
	return {
		args: buildSubagentProcessArgs(
			input.agent,
			input.task,
			input.tmpPromptPath,
			input.modelOverride,
			input.thinkingOverride,
			session,
		),
		env: buildSubagentProcessEnv(process.env, projectRoot),
		cwd,
		session,
	};
}
