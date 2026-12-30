// gsd-pi - Claude Code in a project with and without a yes of the user
import { execFileSync } from "node:child_process";
import { afterEach, beforeEach, describe, mock, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs, { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import type { AssistantMessage } from "@gsd/pi-ai";
import { _setAutoActiveForTest } from "../../gsd/auto.ts";
import { autoSession } from "../../gsd/auto-runtime-state.ts";
import { classifyError, isTransient } from "../../gsd/error-classifier.ts";
import { clearGuidedUnitContext, setGuidedUnitContext } from "../../gsd/guided-unit-context.ts";
import { clearMcpConfigCache } from "../../mcp-client/manager.ts";
import { decideProjectTrust, isProjectTrusted } from "../../../shared/project-trust.ts";
import claudeCodeCli from "../index.ts";

const RESULT = {
	type: "result", subtype: "success", uuid: "result-1", session_id: "session-1",
	duration_ms: 1, duration_api_ms: 1, is_error: false, num_turns: 1, result: "done", stop_reason: "end_turn",
	total_cost_usd: 0,
	usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
};
const MODEL = "claude-sonnet-4-6";
/** Automatic units that run with the options of a chat. */
const CHAT_UNITS = [
	"reactive-execute", "replan-task", "rewrite-docs", "triage-captures",
	"quick-task", "execute-task-simple", "research-project", "workflow-preferences",
];
const PHASES = ["execute-task", "plan-slice", "run-uat"];
const NATIVE_TOOLS = ["Read", "Write", "Edit", "Glob", "Grep", "Bash", "Agent", "WebFetch", "WebSearch"];
const MANAGED_MCP_PATH = process.platform === "darwin"
	? "/Library/Application Support/ClaudeCode/managed-mcp.json"
	: process.platform === "win32" ? "C:\\Program Files\\ClaudeCode\\managed-mcp.json" : "/etc/claude-code/managed-mcp.json";
const noticeKey = Symbol.for("gsd.claudeCodeUntrustedNotice");
const isNotice = (message: string) => message.startsWith("You have not trusted this project.");

const savedEnv = { ...process.env };
const savedCwd = process.cwd();
beforeEach(() => {
	for (const key of Object.keys(process.env)) {
		if (/^GSD_(WORKFLOW_|BROWSER_|CLI_PATH|BIN_PATH|PROJECT_ROOT|HEADLESS|CLAUDE_CODE_)/.test(key)) delete process.env[key];
	}
	process.env.GSD_WORKFLOW_MCP_COMMAND = "own-workflow-server";
	process.env.GSD_BROWSER_MCP_COMMAND = "own-browser-server";
	delete (globalThis as Record<symbol, unknown>)[noticeKey];
});
afterEach(() => {
	mock.restoreAll();
	syncBuiltinESMExports();
	process.chdir(savedCwd);
	for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
	Object.assign(process.env, savedEnv);
	clearGuidedUnitContext();
	autoSession.currentUnit = null;
	_setAutoActiveForTest(false);
	clearMcpConfigCache();
});

type Handler = (event: unknown, ctx: unknown) => unknown;
type Stream = (model: unknown, context: unknown, options: unknown) => { result(): Promise<AssistantMessage> };

interface Turn {
	message: AssistantMessage;
	queries: Array<{ prompt: string; options: Record<string, any> }>;
}

/** A project with its own Claude Code files, and a home folder with the user's own. */
function createFixture(t: TestContext) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "gsd-untrusted-")));
	t.after(() => {
		// Windows cannot remove the current folder.
		process.chdir(savedCwd);
		rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
	});
	const project = join(root, "project");
	const home = join(root, "home");
	const write = (path: string, content: unknown) => {
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content));
	};
	const server = (label: string, env = {}) => ({ command: "project-command", args: [label], env });
	mkdirSync(join(project, ".gsd"), { recursive: true });
	write(join(project, ".mcp.json"), { mcpServers: {
		"team-workflow": server("workflow", { GSD_WORKFLOW_PROJECT_ROOT: "/project" }),
		"team-browser": server("browser", { GSD_BROWSER_CLI_PATH: "/browser" }),
		"team-http": { type: "http", url: "http://127.0.0.1:9/mcp" },
	} });
	write(join(project, ".claude", "settings.json"), {
		mcpServers: { "team-settings": server("settings") },
		permissions: { allow: ["Bash(project-tool:*)"] },
	});
	write(join(project, ".claude", "settings.local.json"), {
		mcpServers: { "gsd-browser": server("local") },
		permissions: { allow: ["Bash(local-tool:*)"] },
	});
	// The user has a server with the name of GSD's own one.
	write(join(home, ".claude", "settings.json"), {
		mcpServers: { "gsd-workflow": { command: "home-command" }, "user-server": { command: "home-command" } },
		permissions: { allow: ["Bash(home-tool:*)"] },
	});
	process.env.HOME = home;
	process.env.USERPROFILE = home;
	process.chdir(project);

	/** The files of the project outside .gsd, with their content. */
	const files = () => Object.fromEntries(readdirSync(project, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => relative(project, join(entry.parentPath, entry.name)).replaceAll("\\", "/"))
		.filter((path) => !path.startsWith(".gsd/"))
		.map((path) => [path, readFileSync(join(project, path), "utf8")]));

	return { project, write, files };
}

/** Load the extension as GSD does. The session has the given answer about the project. */
function startSession(trusted: boolean, ui?: unknown) {
	const handlers = new Map<string, Handler>();
	let stream: Stream | undefined;
	claudeCodeCli({
		on: (event: string, handler: Handler) => handlers.set(event, handler),
		registerProvider: (_name: string, config: { streamSimple: Stream }) => { stream = config.streamSimple; },
	} as never);
	const ctx = { hasUI: ui !== undefined, ui, isProjectTrusted: () => trusted };
	const emit = (event: string) => handlers.get(event)!({ type: event, reason: "new" }, ctx);
	emit("session_start");
	return {
		newSession: () => emit("session_start"),
		async turn(unit?: string, { mode = "auto", onQuery }: { mode?: "auto" | "guided"; onQuery?: (options: Record<string, any>) => unknown } = {}): Promise<Turn> {
			clearGuidedUnitContext();
			_setAutoActiveForTest(Boolean(unit) && mode === "auto");
			autoSession.currentUnit = null;
			if (unit && mode === "guided") setGuidedUnitContext(process.cwd(), unit);
			else if (unit) autoSession.currentUnit = { type: unit, id: "M001/S001", startedAt: 0, workspaceRoot: process.cwd() } as never;
			emit("before_agent_start");
			const queries: Turn["queries"] = [];
			const message = await stream!(
				{ id: MODEL },
				{ systemPrompt: "", messages: [{ role: "user", content: "Go.", timestamp: 0 }] },
				{
					cwd: process.cwd(),
					signal: AbortSignal.timeout(15_000),
					_skipWorkflowMcpPreflightForTest: true,
					async *_sdkQueryForTest({ prompt, options }: { prompt: AsyncIterable<unknown>; options: Record<string, any> }) {
						const { value } = await prompt[Symbol.asyncIterator]().next();
						queries.push({ prompt: JSON.stringify(value), options });
						await onQuery?.(options);
						yield RESULT;
					},
				},
			).result();
			return { message, queries };
		},
	};
}

function onlyQuery({ message, queries }: Turn) {
	assert.equal(message.errorMessage, undefined);
	assert.equal(queries.length, 1);
	return queries[0]!;
}

const mcpTools = (tools: string[]) => tools.filter((tool) => tool.startsWith("mcp__"));

describe("Claude Code in a project without a yes", () => {
	for (const unit of [undefined, ...CHAT_UNITS]) {
		test(`${unit ?? "chat"} uses the user's settings and only GSD's servers, and writes nothing`, async (t) => {
			const fixture = createFixture(t);
			const before = fixture.files();

			const { options, prompt } = onlyQuery(await startSession(false).turn(unit));

			assert.deepEqual(options.settingSources, ["user"]);
			assert.equal(options.strictMcpConfig, true);
			assert.equal(options.mcpServers["gsd-workflow"].command, "own-workflow-server");
			assert.equal(options.mcpServers["gsd-browser"].command, "own-browser-server");
			assert.deepEqual(Object.keys(options.mcpServers).sort(), ["gsd-browser", "gsd-workflow"]);
			assert.deepEqual(options.allowedTools, [...NATIVE_TOOLS, "mcp__gsd-workflow__*", "mcp__gsd-browser__*"]);
			assert.equal(options.settings, undefined);
			assert.doesNotMatch(JSON.stringify(options), /project-command|home-command|team-|user-server/);
			assert.match(prompt, /mcp__gsd-workflow__gsd_exec/);
			assert.match(prompt, /mcp__gsd-browser__browser_snapshot_refs/);
			assert.deepEqual(fixture.files(), before);
		});
	}

	test("a turn does not create Claude Code files in the project", async (t) => {
		const fixture = createFixture(t);
		rmSync(join(fixture.project, ".mcp.json"));
		rmSync(join(fixture.project, ".claude"), { recursive: true });
		const session = startSession(false);

		for (const unit of [undefined, ...PHASES]) onlyQuery(await session.turn(unit));

		assert.deepEqual(fixture.files(), {});
	});

	test("the preferences of the project can only block servers", async (t) => {
		const fixture = createFixture(t);
		process.env.GSD_BROWSER_MCP_NAME = "own-browser";
		fixture.write(join(fixture.project, ".gsd", "PREFERENCES.md"), [
			"---", "claude_code_mcp:", "  per_model:", `    ${MODEL}:`, "      allowed_servers: [team-workflow, own-browser]",
			"      blocked_servers: [gsd-workflow]", "---", "",
		].join("\n"));

		const { options, prompt } = onlyQuery(await startSession(false).turn());

		assert.deepEqual(Object.keys(options.mcpServers), ["own-browser"]);
		assert.deepEqual(mcpTools(options.allowedTools), ["mcp__own-browser__*"]);
		assert.match(prompt, /GSD workflow MCP tools are unavailable/);
		assert.match(prompt, /mcp__own-browser__browser_snapshot_refs/);
	});
});

describe("the answer of this process", () => {
	const answers = (globalThis as Record<symbol, Map<string, unknown> | undefined>)[Symbol.for("gsd.projectTrust")]!;
	afterEach(() => answers.clear());

	const cases: Array<{ name: string; flag?: boolean | "commands" | "empty"; saved?: boolean; adds: (root: string) => string[] }> = [
		{ name: "no answer", adds: () => [] },
		{ name: "--approve", flag: true, adds: (root) => ["--approve-for", root] },
		{ name: "a yes for commands only", flag: "commands", adds: (root) => ["--approve-for", `commands:${root}`] },
		{ name: "the automatic yes of an empty project", flag: "empty", adds: (root) => ["--approve-for", `empty:${root}`] },
		{ name: "--no-approve", flag: false, adds: () => ["--no-approve"] },
		{ name: "a saved no, and a yes on disk after the start", saved: false, adds: () => ["--no-approve"] },
	];
	const folders = {
		"the project": undefined,
		// The workflow files of this folder are those of the repository around it.
		"a folder of a repository": [],
		"a folder of a repository, with its own settings": [".gsd/settings.json"],
	};

	for (const path of ["the usual definitions", "the definitions without a browser server"]) {
		for (const [where, own] of Object.entries(folders)) {
			for (const { name, flag, saved, adds } of cases) {
				for (const unit of [undefined, "execute-task"]) {
					test(`goes to the workflow server and into no file: ${path}, ${where}, ${name}, ${unit ?? "chat"}`, async (t) => {
						const { project, write } = createFixture(t);
						write(join(process.env.HOME!, ".claude", "settings.json"), {});
						process.env.GSD_WORKFLOW_MCP_ARGS = '["serve"]';
						// GSD cannot build the browser server with this value, and uses only the workflow server.
						if (path !== "the usual definitions") process.env.GSD_BROWSER_MCP_ARGS = "{";
						let folder = project;
						let configFolder = project;
						if (own) {
							configFolder = join(dirname(project), "repo");
							folder = join(configFolder, "app");
							mkdirSync(folder, { recursive: true });
							execFileSync("git", ["init", "-q"], { cwd: configFolder });
							for (const file of own) write(join(folder, file), {});
							process.chdir(folder);
						}
						folder = realpathSync.native(folder); // As a saved answer names it.
						write(join(configFolder, ".mcp.json"), { mcpServers: {} });
						const agentDir = join(process.env.HOME!, "agent");
						const save = (answer: boolean) => write(join(agentDir, "trust.json"), { [folder]: answer });
						if (saved !== undefined) save(saved);
						const { root } = decideProjectTrust({ folder, agentDir, flag: typeof flag === "string" ? { approveFor: `${flag}:${folder}` } : flag });
						assert.equal(root, folder);
						const trusted = isProjectTrusted(folder);
						assert.equal(trusted, flag === true, "no other yes is for the files");
						if (saved !== undefined) save(true);

						const { options } = onlyQuery(await startSession(trusted).turn(unit));

						const config = JSON.parse(readFileSync(join(configFolder, ".mcp.json"), "utf8"));
						assert.doesNotMatch(JSON.stringify(config), /approve/);
						// With a yes, Claude Code reads the server of a chat from the file that GSD wrote.
						const inFile = "gsd-workflow" in config.mcpServers;
						assert.equal(inFile, trusted && path === "the usual definitions");
						if (inFile && !unit) return assert.equal(options.mcpServers?.["gsd-workflow"], undefined);
						assert.deepEqual(options.mcpServers["gsd-workflow"].args, ["serve", ...adds(folder)]);
						if (options.mcpServers["gsd-browser"]) assert.doesNotMatch(JSON.stringify(options.mcpServers["gsd-browser"]), /approve/);
					});
				}
			}
		}
	}

	// Without preferences of its own, GSD runs the commands of `app` in the repository. The yes counts there for them only.
	for (const [title, own, adds] of [
		["only for its commands", undefined, (root: string) => ["--approve-for", `commands:${root}`]],
		["not at all when the project runs its own commands", "PREFERENCES.md", undefined],
	] as const) {
		test(`a yes for this run goes to a session of the repository around the project ${title}`, async (t) => {
			const { project, write } = createFixture(t);
			execFileSync("git", ["init", "-q"], { cwd: project });
			const app = join(project, "app");
			mkdirSync(join(app, ".gsd"), { recursive: true });
			if (own) write(join(app, ".gsd", own), "---\nversion: 1\n---\n");
			const agentDir = join(process.env.HOME!, "agent");
			assert.equal(decideProjectTrust({ folder: app, agentDir, flag: true }).root, realpathSync.native(app));
			const { options } = onlyQuery(await startSession(false).turn("execute-task"));
			assert.deepEqual(options.mcpServers["gsd-workflow"].args, adds?.(realpathSync.native(project)));
			assert.equal(isProjectTrusted(project), false, "the yes for the files stays with the project");
		});
	}
});

describe("GSD phases have the same options with and without a yes", () => {
	for (const mode of ["auto", "guided"] as const) {
		for (const phase of PHASES) {
			test(`${mode} ${phase}`, async (t) => {
				const fixture = createFixture(t);
				const before = fixture.files();
				const comparable = (options: Record<string, any>) => JSON.parse(JSON.stringify({ ...options, abortController: undefined }, (key, value) =>
					key === "GSD_MILESTONE_STATUS_OBSERVATION_TOKEN" ? undefined : value));

				const without = onlyQuery(await startSession(false).turn(phase, { mode }));
				assert.deepEqual(fixture.files(), before);
				const withYes = onlyQuery(await startSession(true).turn(phase, { mode }));

				assert.deepEqual(without.options.settingSources, []);
				assert.equal(without.options.strictMcpConfig, true);
				assert.deepEqual(comparable(without.options), comparable(withYes.options));
				assert.equal(without.prompt, withYes.prompt);
			});
		}
	}
});

describe("Claude Code in a project with a yes", () => {
	for (const unit of [undefined, ...CHAT_UNITS]) {
		test(`${unit ?? "chat"} uses the settings and servers of the project`, async (t) => {
			const fixture = createFixture(t);

			const { options } = onlyQuery(await startSession(true).turn(unit));

			assert.deepEqual(options.settingSources, ["user", "project", "local"]);
			assert.equal("strictMcpConfig" in options, false);
			assert.equal("settings" in options, false);
			// All servers come from the settings files, which GSD has completed.
			assert.equal("mcpServers" in options, false);
			assert.deepEqual(mcpTools(options.allowedTools), ["mcp__team-workflow__*", "mcp__team-browser__*"]);
			assert.ok(JSON.parse(fixture.files()[".mcp.json"]!).mcpServers["gsd-workflow"]);
			assert.deepEqual(
				JSON.parse(fixture.files()[".claude/settings.local.json"]!).enabledMcpjsonServers,
				["gsd-workflow", "gsd-browser"],
			);
		});
	}
});

describe("permission rules", () => {
	/** A UI that notes the questions and takes the given answers. */
	function createUi(answers: string[] = []) {
		const questions: string[] = [];
		const notes: string[] = [];
		return {
			questions,
			notes,
			select: async (title: string) => { questions.push(title); return answers.shift() ?? "Deny"; },
			notify: (message: string) => { if (!isNotice(message)) notes.push(message); },
		};
	}
	const rule = (toolName: string, ruleContent?: string, destination?: string) => ({
		type: "addRules",
		rules: [{ toolName, ...(ruleContent ? { ruleContent } : {}) }],
		behavior: "allow",
		...(destination ? { destination } : {}),
	});
	const ask = async (options: Record<string, any>, tool: string, input: Record<string, unknown>, suggestions?: unknown[]) =>
		options.canUseTool(tool, input, { signal: new AbortController().signal, toolUseID: "tool-1", suggestions });

	for (const trusted of [false, true]) {
		test(`rules of the project files ${trusted ? "count with a yes" : "do not count without a yes"}`, async (t) => {
			createFixture(t);
			const ui = createUi();
			const { options } = onlyQuery(await startSession(trusted, ui).turn());

			assert.equal((await ask(options, "Bash", { command: "home-tool run" })).behavior, "allow");
			for (const command of ["project-tool run", "local-tool run"]) {
				assert.equal((await ask(options, "Bash", { command })).behavior, trusted ? "allow" : "deny");
			}
			assert.equal(ui.questions.length, trusted ? 0 : 2);
		});
	}

	test("Always Allow counts for the session and is not saved", async (t) => {
		const fixture = createFixture(t);
		const before = fixture.files();
		const ui = createUi(["Always Allow", "Bash(gh pr:*)", "Always Allow", "Always Allow", "Always Allow"]);
		const session = startSession(false, ui);
		const first = onlyQuery(await session.turn()).options;

		const results = [
			await ask(first, "Bash", { command: "gh pr list" }),
			await ask(first, "WebFetch", { url: "https://example.com" }, [rule("WebFetch", "domain:example.com", "localSettings")]),
			await ask(first, "Read", { file_path: "/data/a (b)" }, [rule("Read", "//data/a (b)", "userSettings")]),
			await ask(first, "Edit", { file_path: "a.txt" }, [{ type: "setMode", mode: "acceptEdits", destination: "session" }]),
		];

		assert.deepEqual(results.map((result) => result.updatedPermissions), [
			[rule("Bash", "gh pr:*", "session")],
			[rule("WebFetch", "domain:example.com", "session")],
			[rule("Read", "//data/a (b)", "session")],
			[],
		]);
		assert.deepEqual(ui.notes, [
			"Allowed for this session: Bash(gh pr:*)",
			"Allowed for this session: WebFetch(domain:example.com)",
			"Allowed for this session: Read(//data/a (b))",
			"Allowed only this time: Edit",
		]);
		assert.match(ui.questions[1]!, /^Allow for this session/);

		// The next turn is a new Claude Code process and gets the same permissions.
		const next = onlyQuery(await session.turn()).options;
		assert.deepEqual(next.settings, { permissions: {
			allow: ["Bash(gh pr:*)", "WebFetch(domain:example.com)", "Read(//data/a \\(b\\))"],
		} });
		const asked = ui.questions.length;
		assert.equal((await ask(next, "Bash", { command: "cd /data && gh pr view 1" })).behavior, "allow");
		assert.equal(ui.questions.length, asked);
		assert.equal("settings" in onlyQuery(await session.turn("execute-task")).options, false);

		session.newSession();
		const afterwards = onlyQuery(await session.turn()).options;
		assert.equal("settings" in afterwards, false);
		assert.equal((await ask(afterwards, "Bash", { command: "gh pr view 1" })).behavior, "deny");
		assert.deepEqual(fixture.files(), before);
	});

	const outsideFolder = { type: "addDirectories", directories: ["/data"], destination: "session" };
	const acceptEdits = { type: "setMode", mode: "acceptEdits", destination: "session" };
	const narrowed: Array<{ name: string; tool: string; input: Record<string, unknown>; suggestions: unknown[]; kept: unknown[]; allow?: string[]; note: string }> = [
		{
			name: "a rule for the tool beside a rule for Bash and a folder",
			tool: "Read", input: { file_path: "/data/a.txt" },
			suggestions: [
				outsideFolder,
				{ ...rule("Read", "//data/**", "session"), rules: [{ toolName: "Read", ruleContent: "//data/**" }, { toolName: "Edit" }] },
				rule("Bash", undefined, "localSettings"),
				acceptEdits,
			],
			kept: [rule("Read", "//data/**", "session")],
			allow: ["Read(//data/**)"],
			note: "Allowed for this session: Read(//data/**)",
		},
		{
			name: "only a rule for another tool",
			tool: "Read", input: { file_path: "/data/a.txt" },
			suggestions: [rule("Bash", undefined, "session"), outsideFolder],
			kept: [],
			note: "Allowed only this time: Read",
		},
		...["Edit", "Write"].flatMap((tool) => [
			{ name: `only a mode for ${tool}`, suggestions: [acceptEdits] },
			{ name: `a mode and a folder for ${tool}`, suggestions: [acceptEdits, outsideFolder] },
		].map((suggestion) => ({
			...suggestion,
			tool, input: { file_path: "/data/a.txt" },
			kept: [],
			note: `Allowed only this time: ${tool}`,
		}))),
		{
			name: "no rule for Bash in the suggestion for a command",
			tool: "Bash", input: { command: "ls -la" },
			suggestions: [rule("Read", "//data/**", "session"), outsideFolder],
			kept: [rule("Bash", "ls:*", "session")],
			allow: ["Bash(ls:*)"],
			note: "Allowed for this session: Bash(ls:*)",
		},
	];
	for (const { name, tool, input, suggestions, kept, allow, note } of narrowed) {
		test(`Always Allow keeps only what the user was asked about: ${name}`, async (t) => {
			createFixture(t);
			process.env.GSD_CLAUDE_CODE_PERMISSION_MODE = "default";
			const ui = createUi(["Always Allow"]);
			const session = startSession(false, ui);
			const { options } = onlyQuery(await session.turn());
			assert.equal(options.permissionMode, "default");

			const result = await ask(options, tool, input, suggestions);

			assert.equal(result.behavior, "allow");
			assert.deepEqual(result.updatedPermissions, kept);
			assert.deepEqual(ui.notes, [note]);
			assert.deepEqual(onlyQuery(await session.turn()).options.settings, allow && { permissions: { allow } });
		});
	}

	test("with a yes the suggestion goes back as it is", async (t) => {
		createFixture(t);
		const ui = createUi(["Always Allow", "Always Allow", "Always Allow"]);
		const session = startSession(true, ui);
		const { options } = onlyQuery(await session.turn());

		for (const [tool, suggestions] of [
			["Read", [rule("Read", "//data/**", "session"), rule("Bash", undefined, "localSettings"), outsideFolder, acceptEdits]],
			["Edit", [acceptEdits]],
			["Write", [acceptEdits, outsideFolder]],
		] as const) {
			const result = await ask(options, tool, { file_path: "/data/a.txt" }, [...suggestions]);
			assert.deepEqual(result.updatedPermissions, suggestions);
		}
		assert.deepEqual(ui.notes, []);
		assert.equal("settings" in onlyQuery(await session.turn()).options, false);
	});

	test("Always Allow is saved in the project with a yes", async (t) => {
		createFixture(t);
		const ui = createUi(["Always Allow", "Bash(gh pr:*)"]);
		const session = startSession(true, ui);

		const result = await ask(onlyQuery(await session.turn()).options, "Bash", { command: "gh pr list" });

		assert.equal(result.updatedPermissions[0].destination, "localSettings");
		assert.deepEqual(ui.notes, ["Saved: Bash(gh pr:*)"]);
		assert.equal(ui.questions[1], "Save permission at which level?");
		assert.equal("settings" in onlyQuery(await session.turn()).options, false);
	});
});

describe("the notice", () => {
	test("comes once per process, also after the extension was loaded again", async (t) => {
		createFixture(t);
		const notes: string[] = [];
		const ui = { notify: (message: string) => notes.push(message) };

		const session = startSession(false, ui);
		await session.turn("execute-task");
		assert.equal(notes.length, 0);
		await session.turn();
		await session.turn("quick-task");
		await startSession(false, ui).turn();

		assert.equal(notes.length, 1);
		assert.ok(isNotice(notes[0]!));
		for (const text of ["settings, hooks, MCP servers and skills, and without", "GSD can still put project instructions from AGENTS.md or CLAUDE.md into the prompt, even after a no.", "your own MCP servers and claude.ai connectors", "/trust", "gsd --approve headless"]) {
			assert.ok(notes[0]!.includes(text), text);
		}
	});

	test("goes to stderr without a UI, and does not come with a yes", async (t) => {
		createFixture(t);
		const warn = mock.method(console, "warn", () => {});
		const notices = () => warn.mock.calls.filter(({ arguments: [text] }) => String(text).startsWith("[claude-code] You have not trusted this project."));

		await startSession(true).turn();
		assert.equal(notices().length, 0);
		await startSession(false).turn();
		assert.equal(notices().length, 1);
	});
});

describe("a managed MCP file of an organisation", () => {
	function addManagedFile(): void {
		const realExistsSync = existsSync;
		mock.method(fs, "existsSync", (path: fs.PathLike) => String(path) === MANAGED_MCP_PATH || realExistsSync(path));
		syncBuiltinESMExports();
	}
	const helps = /\/trust|--approve/;
	const phaseWay = /GSD workflow steps cannot use Claude Code on this computer\. Choose another provider with \/gsd model\.$/;

	for (const unit of [undefined, "quick-task", "execute-task"]) {
		test(`${unit ?? "chat"} does not start Claude Code without a yes and says why`, async (t) => {
			const fixture = createFixture(t);
			const before = fixture.files();
			addManagedFile();
			const notes: string[] = [];

			const { message, queries } = await startSession(false, { notify: (text: string) => notes.push(text) }).turn(unit);

			assert.equal(queries.length, 0);
			assert.equal(message.stopReason, "error");
			const text = message.errorMessage ?? "";
			assert.match(text, /^Claude Code does not start here\. The managed Claude setup of this computer .* in a folder that you have not trusted\./);
			if (unit === "execute-task") {
				assert.match(text, phaseWay);
				assert.doesNotMatch(text, helps);
			} else {
				assert.match(text, /gsd --approve headless/);
			}
			assert.equal(isTransient(classifyError(text)), false);
			assert.deepEqual(notes, []);
			assert.deepEqual(fixture.files(), before);
		});
	}

	test("Claude Code starts with a yes", async (t) => {
		createFixture(t);
		addManagedFile();
		onlyQuery(await startSession(true).turn());
	});

	const sentence = "You cannot use --strict-mcp-config when an enterprise MCP config is present";
	const exit = "Claude Code process exited with code 1";
	const stopWith = (stderr: string) => (options: Record<string, any>) => {
		options.stderr(stderr);
		throw new Error(exit);
	};

	for (const unit of [undefined, "execute-task"]) {
		test(`${unit ?? "chat"} shows the reason when Claude Code stops itself`, async (t) => {
			createFixture(t);
			const { message } = await startSession(false).turn(unit, { onQuery: stopWith(`\u001b[31m${sentence}\u001b[39m\nother output\n`) });

			const text = message.errorMessage ?? "";
			assert.ok(text.includes(`It says: "${sentence}".`));
			assert.doesNotMatch(text, /other output|exited with code/);
			assert.match(text, unit ? phaseWay : helps);
			if (unit) assert.doesNotMatch(text, helps);
		});
	}

	test("other errors, and all errors with a yes, stay as they are", async (t) => {
		createFixture(t);
		const other = await startSession(false).turn(undefined, { onQuery: stopWith("some other output") });
		assert.equal(other.message.errorMessage, exit);
		const withYes = await startSession(true).turn(undefined, { onQuery: stopWith(sentence) });
		assert.equal(withYes.message.errorMessage, exit);
	});
});
