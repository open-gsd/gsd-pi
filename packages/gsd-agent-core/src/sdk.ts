import { join } from "node:path";
import { Agent, type AgentMessage, type ThinkingLevel } from "@gsd/pi-agent-core";
import { clampThinkingLevel, getOpenCodeSessionHeaders, type Message, type Model, streamSimple } from "@gsd/pi-ai";
import { getAgentDir } from "@gsd/pi-coding-agent/config.js";
import { resolvePath } from "@gsd/pi-coding-agent/utils/paths.js";
import { AgentSession } from "./agent-session.js";
import { formatNoModelsAvailableMessage } from "@gsd/pi-coding-agent/core/auth-guidance.js";
import { AuthStorage } from "@gsd/pi-coding-agent/core/auth-storage.js";
import { DEFAULT_THINKING_LEVEL } from "@gsd/pi-coding-agent/core/defaults.js";
import type { ExtensionRunner, LoadExtensionsResult, SessionStartEvent, ToolDefinition } from "@gsd/pi-coding-agent/core/extensions/index.js";
import { convertToLlm } from "@gsd/pi-coding-agent/core/messages.js";
import { ModelRegistry, SessionManager, SettingsManager } from "@gsd/pi-coding-agent";
import { savedBedrockProfile } from "./bedrock-profile.js";
import { findSessionModel, savedCliModel } from "./session/agent-session-model.js";
import type { ResourceLoader } from "@gsd/pi-coding-agent/core/resource-loader.js";
import { DefaultResourceLoader } from "@gsd/pi-coding-agent/core/resource-loader.js";
import { getDefaultSessionDir } from "@gsd/pi-coding-agent/core/session-manager.js";
import { time } from "@gsd/pi-coding-agent/core/timings.js";
import {
	createBashTool,
	createCodingTools,
	createEditTool,
	createFindTool,
	createGrepTool,
	createLsTool,
	createReadOnlyTools,
	createReadTool,
	createWriteTool,
	type ToolName,
	withFileMutationQueue,
} from "@gsd/pi-coding-agent/core/tools/index.js";

export interface CreateAgentSessionOptions {
	/** Working directory for project-local discovery. Default: process.cwd() */
	cwd?: string;
	/** Global config directory. Default: ~/.pi/agent */
	agentDir?: string;

	/** Auth storage for credentials. Default: AuthStorage.create(agentDir/auth.json) */
	authStorage?: AuthStorage;
	/** Model registry. Default: ModelRegistry.create(authStorage, agentDir/models.json) */
	modelRegistry?: ModelRegistry;

	/** Model to use. Default: from settings, else first available */
	model?: Model<any>;
	/** Thinking level. Default: from settings, else 'medium' (clamped to model capabilities) */
	thinkingLevel?: ThinkingLevel;
	/** Models available for cycling (Ctrl+P in interactive mode) */
	scopedModels?: Array<{ model: Model<any>; thinkingLevel?: ThinkingLevel }>;

	/**
	 * Optional default tool suppression mode when no explicit allowlist is provided.
	 *
	 * - "all": start with no tools enabled
	 * - "builtin": disable the default built-in tools (read, bash, edit, write)
	 *   but keep extension/custom tools enabled
	 */
	noTools?: "all" | "builtin";
	/**
	 * Optional allowlist of tool names.
	 *
	 * When omitted, pi enables the default built-in tools (read, bash, edit, write)
	 * and leaves extension/custom tools enabled unless `noTools` changes that default.
	 * When provided, only the listed tool names are enabled.
	 */
	tools?: string[];
	/** Additional tool names to enable beyond the default allowlist. */
	extraActiveToolNames?: string[];
	/** Custom tools to register (in addition to built-in tools). */
	customTools?: ToolDefinition[];

	/**
	 * Resource loader. When omitted, DefaultResourceLoader is used. Your own loader
	 * keeps what it loaded: the session does not check its extensions, skills,
	 * prompts and themes against the trust answer.
	 */
	resourceLoader?: ResourceLoader;

	/** Session manager. Default: SessionManager.create(cwd) */
	sessionManager?: SessionManager;

	/**
	 * Settings manager. With a DefaultResourceLoader in `resourceLoader`, the default
	 * is the settings manager of that loader, and another one must have the same
	 * trust answer. Otherwise the project counts by default as not trusted: the
	 * session does not use its settings, and the default loader does not load its
	 * extensions, skills, prompts and themes. To use them when the user trusts the
	 * project, pass
	 * SettingsManager.create(cwd, agentDir, { projectTrusted: ctx.isProjectTrusted() }).
	 */
	settingsManager?: SettingsManager;
	/** Session start event metadata for extension runtime startup. */
	sessionStartEvent?: SessionStartEvent;
}

/** Result from createAgentSession */
export interface CreateAgentSessionResult {
	/** The created session */
	session: AgentSession;
	/** Extensions result (for UI context setup in interactive mode) */
	extensionsResult: LoadExtensionsResult;
	/** Warning if session was restored with a different model than saved */
	modelFallbackMessage?: string;
}

// Re-exports

export * from "./agent-session-runtime.js";
export type {
	ExtensionAPI,
	ExtensionCommandContext,
	ExtensionContext,
	ExtensionFactory,
	SlashCommandInfo,
	SlashCommandSource,
	ToolDefinition,
} from "@gsd/pi-coding-agent/core/extensions/index.js";
export type { PromptTemplate } from "@gsd/pi-coding-agent/core/prompt-templates.js";
export type { Skill } from "@gsd/pi-coding-agent/core/skills.js";
export type { Tool } from "@gsd/pi-coding-agent/core/tools/index.js";

export {
	withFileMutationQueue,
	// Tool factories (for custom cwd)
	createCodingTools,
	createReadOnlyTools,
	createReadTool,
	createBashTool,
	createEditTool,
	createWriteTool,
	createGrepTool,
	createFindTool,
	createLsTool,
};

// Helper Functions

function getDefaultAgentDir(): string {
	return getAgentDir();
}

/**
 * The settings of a session and its resources follow one trust answer. A
 * DefaultResourceLoader has its answer in its settings manager.
 */
function sessionSettings(options: CreateAgentSessionOptions, cwd: string, agentDir: string): SettingsManager {
	const loader = options.resourceLoader;
	const ofLoader: SettingsManager | undefined = loader instanceof DefaultResourceLoader ? loader["settingsManager"] : undefined;
	const settings = options.settingsManager ?? ofLoader ?? SettingsManager.create(cwd, agentDir, { projectTrusted: false });
	if (ofLoader && ofLoader.isProjectTrusted() !== settings.isProjectTrusted()) {
		throw new Error(
			"createAgentSession: settingsManager and resourceLoader disagree about trusting the project. Create the loader with the same settingsManager.",
		);
	}
	return settings;
}

/**
 * Create an AgentSession with the specified options.
 *
 * @example
 * ```typescript
 * // Minimal - uses defaults
 * const { session } = await createAgentSession();
 *
 * // With explicit model
 * import { getModel } from '@gsd/pi-ai';
 * const { session } = await createAgentSession({
 *   model: getModel('anthropic', 'claude-opus-4-5'),
 *   thinkingLevel: 'high',
 * });
 *
 * // Continue previous session
 * const { session, modelFallbackMessage } = await createAgentSession({
 *   continueSession: true,
 * });
 *
 * // Full control, here in an extension
 * const settingsManager = SettingsManager.create(ctx.cwd, getAgentDir(), {
 *   projectTrusted: ctx.isProjectTrusted(),
 * });
 * const loader = new DefaultResourceLoader({ cwd: ctx.cwd, agentDir: getAgentDir(), settingsManager });
 * await loader.reload();
 * const { session } = await createAgentSession({
 *   cwd: ctx.cwd,
 *   model: myModel,
 *   tools: ["read", "bash"],
 *   settingsManager,
 *   resourceLoader: loader,
 *   sessionManager: SessionManager.inMemory(),
 * });
 * ```
 */
export async function createAgentSession(options: CreateAgentSessionOptions = {}): Promise<CreateAgentSessionResult> {
	const cwd = resolvePath(options.cwd ?? options.sessionManager?.getCwd() ?? process.cwd());
	const agentDir = options.agentDir ? resolvePath(options.agentDir) : getDefaultAgentDir();
	let resourceLoader = options.resourceLoader;

	// Use provided or create AuthStorage and ModelRegistry
	const authPath = options.agentDir ? join(agentDir, "auth.json") : undefined;
	const modelsPath = options.agentDir ? join(agentDir, "models.json") : undefined;
	const authStorage = options.authStorage ?? AuthStorage.create(authPath);
	const modelRegistry = options.modelRegistry ?? (await ModelRegistry.create(authStorage, modelsPath));

	const settingsManager = sessionSettings(options, cwd, agentDir);
	const sessionManager = options.sessionManager ?? SessionManager.create(cwd, getDefaultSessionDir(cwd, agentDir));

	if (!resourceLoader) {
		resourceLoader = new DefaultResourceLoader({ cwd, agentDir, settingsManager });
		await resourceLoader.reload();
		time("resourceLoader.reload");
	}

	// Check if session has existing data to restore
	const existingSession = sessionManager.buildSessionContext();
	const hasExistingSession = existingSession.messages.length > 0;
	const hasThinkingEntry = sessionManager.getBranch().some((entry) => entry.type === "thinking_level_change");

	let model = options.model;
	let modelFallbackMessage: string | undefined;
	const recorded = !model && hasExistingSession ? existingSession.model : undefined;
	const profile = recorded && savedBedrockProfile(modelRegistry, recorded.provider, recorded.modelId);

	// If session has data, try to restore model from it
	if (recorded) {
		const restoredModel = profile ? profile.model : modelRegistry.find(recorded.provider, recorded.modelId);
		if (restoredModel && modelRegistry.hasConfiguredAuth(restoredModel)) {
			model = restoredModel;
		}
		if (!model && !profile) {
			modelFallbackMessage = `Could not restore model ${recorded.provider}/${recorded.modelId}`;
		}
	}

	// Resolve the saved default after checking the resumed session.
	if (!model && !profile) {
		model = await findSessionModel(modelRegistry, settingsManager);
		if (!model) {
			const saved = savedCliModel(modelRegistry, settingsManager);
			modelFallbackMessage = saved
				? `Saved model ${saved.provider}/${saved.modelId} is unavailable. Use /model to choose another model.`
				: formatNoModelsAvailableMessage();
		} else if (modelFallbackMessage) {
			modelFallbackMessage += `. Using ${model.provider}/${model.id}`;
		}
	}

	let thinkingLevel = options.thinkingLevel;

	// If session has data, restore thinking level from it
	if (thinkingLevel === undefined && hasExistingSession) {
		thinkingLevel = hasThinkingEntry
			? (existingSession.thinkingLevel as ThinkingLevel)
			: (settingsManager.getDefaultThinkingLevel() ?? DEFAULT_THINKING_LEVEL);
	}

	// Fall back to settings default
	if (thinkingLevel === undefined) {
		thinkingLevel = settingsManager.getDefaultThinkingLevel() ?? DEFAULT_THINKING_LEVEL;
	}

	// Clamp to model capabilities
	if (!model) {
		thinkingLevel = "off";
	} else {
		thinkingLevel = clampThinkingLevel(model, thinkingLevel) as ThinkingLevel;
	}

	const defaultActiveToolNames: ToolName[] = ["read", "bash", "edit", "write"];
	const allowedToolNames = options.tools ?? (options.noTools === "all" ? [] : undefined);
	const initialActiveToolNames: string[] = options.tools
		? [...options.tools]
		: options.noTools
			? []
			: defaultActiveToolNames;
	if (options.extraActiveToolNames?.length) {
		for (const name of options.extraActiveToolNames) {
			if (!initialActiveToolNames.includes(name)) {
				initialActiveToolNames.push(name);
			}
		}
	}

	let agent: Agent;

	// Create convertToLlm wrapper that filters images if blockImages is enabled (defense-in-depth)
	const convertToLlmWithBlockImages = (messages: AgentMessage[]): Message[] => {
		const converted = convertToLlm(messages);
		// Check setting dynamically so mid-session changes take effect
		if (!settingsManager.getBlockImages()) {
			return converted;
		}
		// Filter out ImageContent from all messages, replacing with text placeholder
		return converted.map((msg) => {
			if (msg.role === "user" || msg.role === "toolResult") {
				const content = msg.content;
				if (Array.isArray(content)) {
					const hasImages = content.some((c) => c.type === "image");
					if (hasImages) {
						const filteredContent = content
							.map((c) =>
								c.type === "image" ? { type: "text" as const, text: "Image reading is disabled." } : c,
							)
							.filter(
								(c, i, arr) =>
									// Dedupe consecutive "Image reading is disabled." texts
									!(
										c.type === "text" &&
										c.text === "Image reading is disabled." &&
										i > 0 &&
										arr[i - 1].type === "text" &&
										(arr[i - 1] as { type: "text"; text: string }).text === "Image reading is disabled."
									),
							);
						return { ...msg, content: filteredContent };
					}
				}
			}
			return msg;
		});
	};

	const extensionRunnerRef: { current?: ExtensionRunner } = {};

	agent = new Agent({
		initialState: {
			systemPrompt: "",
			model,
			thinkingLevel,
			tools: [],
		},
		convertToLlm: convertToLlmWithBlockImages,
		streamFn: async (model, context, options) => {
			if (modelRegistry.getProviderAuthMode(model.provider) === "externalCli") {
				const cli = modelRegistry.getRegisteredProviderConfig(model.provider);
				if (!cli?.streamSimple || !modelRegistry.isProviderRequestReady(model.provider)) {
					throw new Error(`CLI provider is unavailable: ${model.provider}`);
				}
				// The provider starts a program, which can read the project by itself.
				const cliOptions = { ...options, projectTrusted: settingsManager.isProjectTrusted() };
				return cli.streamSimple(model, context, cliOptions);
			}
			const auth = await modelRegistry.getApiKeyAndHeaders(model);
			if (!auth.ok) {
				throw new Error(auth.error);
			}
			const providerRetrySettings = settingsManager.getProviderRetrySettings();
			const sessionHeaders = getOpenCodeSessionHeaders(model, options?.sessionId);
			const headers =
				sessionHeaders || auth.headers || options?.headers
					? { ...sessionHeaders, ...auth.headers, ...options?.headers }
					: undefined;
			const mergedHeaders = auth.headers
				? Object.fromEntries(
						Object.entries({ ...model.headers, ...auth.headers }).filter(([, value]) => value != null),
					)
				: undefined;
			// Copilot derives the destination from the account. Never let a model override it.
			const requestModel = {
				...model,
				baseUrl: auth.baseUrl ?? model.baseUrl,
				headers: mergedHeaders && Object.keys(mergedHeaders).length > 0
					? (mergedHeaders as Record<string, string>)
					: model.headers,
			};
			return streamSimple(requestModel, context, {
				...options,
				apiKey: auth.apiKey,
				timeoutMs: options?.timeoutMs ?? providerRetrySettings.timeoutMs,
				maxRetries: options?.maxRetries ?? providerRetrySettings.maxRetries,
				maxRetryDelayMs: options?.maxRetryDelayMs ?? providerRetrySettings.maxRetryDelayMs,
				headers,
			});
		},
		onPayload: async (payload, model) => {
			const runner = extensionRunnerRef.current;
			if (!runner?.hasHandlers("before_provider_request")) {
				return payload;
			}
			// Thread the resolved model into the event so extensions can gate on
			// provider/api (e.g. native web_search injection). Without this the
			// before_provider_request event carries no model and provider-shape
			// detection silently fails.
			return runner.emitBeforeProviderRequest(payload);
		},
		onResponse: async (response, _model) => {
			const runner = extensionRunnerRef.current;
			if (!runner?.hasHandlers("after_provider_response")) {
				return;
			}
			await runner.emit({
				type: "after_provider_response",
				status: response.status,
				headers: response.headers,
			});
		},
		sessionId: sessionManager.getSessionId(),
		transformContext: async (messages) => {
			const runner = extensionRunnerRef.current;
			if (!runner) return messages;
			return runner.emitContext(messages);
		},
		steeringMode: settingsManager.getSteeringMode(),
		followUpMode: settingsManager.getFollowUpMode(),
		transport: settingsManager.getTransport(),
		thinkingBudgets: settingsManager.getThinkingBudgets(),
		maxRetryDelayMs: settingsManager.getProviderRetrySettings().maxRetryDelayMs,
		cacheRetention: settingsManager.getCacheRetention(),
	});

	// Restore messages if session has existing data
	if (hasExistingSession) {
		agent.state.messages = existingSession.messages;
		if (!hasThinkingEntry) {
			sessionManager.appendThinkingLevelChange(thinkingLevel);
		}
	} else {
		// Save initial model and thinking level for new sessions so they can be restored on resume
		if (model) {
			sessionManager.appendModelChange(model.provider, model.id);
		}
		sessionManager.appendThinkingLevelChange(thinkingLevel);
	}

	const session = new AgentSession({
		agent,
		sessionManager,
		settingsManager,
		cwd,
		scopedModels: options.scopedModels,
		resourceLoader,
		customTools: options.customTools,
		modelRegistry,
		initialActiveToolNames,
		allowedToolNames,
		extensionRunnerRef,
		sessionStartEvent: options.sessionStartEvent,
	});
	const extensionsResult = resourceLoader.getExtensions();

	return {
		session,
		extensionsResult,
		modelFallbackMessage,
	};
}
