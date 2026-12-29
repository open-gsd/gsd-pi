import type { Agent, AgentTool, ThinkingLevel } from "@gsd/pi-agent-core";
import type { Model, SimpleStreamOptions } from "@gsd/pi-ai";
import { setAgentSystemPrompt } from "../agent-system-prompt.js";
import { normalizeToolResultContent, resetApiProviders } from "@gsd/pi-ai";
import {
	ExtensionRunner,
	wrapRegisteredTools,
	type ReplacedSessionContext,
	type ToolDefinition,
	type ToolCallEvent,
	type ToolInfo,
} from "@gsd/pi-coding-agent/core/extensions/index.js";
import { emitSessionShutdownEvent } from "@gsd/pi-coding-agent/core/extensions/runner.js";
import type { ResourceExtensionPaths, ResourceLoader } from "@gsd/pi-coding-agent/core/resource-loader.js";
import type { SlashCommandInfo } from "@gsd/pi-coding-agent/core/slash-commands.js";
import { createSyntheticSourceInfo } from "@gsd/pi-coding-agent/core/source-info.js";
import { buildSystemPrompt } from "../system-prompt.js";
import { createAllToolDefinitions } from "@gsd/pi-coding-agent/core/tools/index.js";
import { createToolDefinitionFromAgentTool } from "@gsd/pi-coding-agent/core/tools/tool-definition-wrapper.js";
import { basename, dirname } from "node:path";
import type { ExtensionBindings, ToolDefinitionEntry } from "./agent-session-types.js";
import type { SessionStartEvent } from "@gsd/pi-coding-agent/core/extensions/index.js";
import type { AgentSessionHost } from "./agent-session-host.js";

const extensionUiStreamBridgedAgents = new WeakSet<Agent>();

/**
 * Cached tool-definition state keyed by a deterministic snapshot of all
 * inputs that affect the tool registry construction.
 *
 * Cache key inputs (all must match for a hit):
 *   - cwd
 *   - allowedToolNames (sorted)
 *   - customToolNames (sorted)
 *   - extensionRunner registered tool names (sorted)
 *   - baseToolsOverride presence (boolean)
 *
 * On a cache hit the existing Map instances are reused (no rebuild).
 * On a cache miss the full rebuild path is followed and the cache is updated.
 */
interface ToolDefinitionCacheEntry {
	key: string;
	toolDefinitions: Map<string, ToolDefinitionEntry>;
	toolPromptSnippets: Map<string, string>;
	toolPromptGuidelines: Map<string, string[]>;
	toolRegistry: Map<string, AgentTool>;
	/** Names of tools that originated from extensions (for includeAllExtensionTools logic). */
	extensionToolNames: string[];
}

export class AgentSessionExtensionsModule {
	constructor(readonly host: AgentSessionHost) {}

	// Tool definition cache (see ToolDefinitionCacheEntry for key inputs)
	private _toolCacheKey: string | null = null;
	private _toolCacheEntry: ToolDefinitionCacheEntry | null = null;
	// Preserve host admission across buildRuntime() replacing the extension runner.
	private _localInteractiveDesktop = false;

	/** Forward ExtensionUIContext into provider stream options (claude-code-cli elicitation). */
	private ensureExtensionUiStreamBridge(): void {
		const agent = this.host.agent;
		if (extensionUiStreamBridgedAgents.has(agent)) return;

		const baseStreamFn = agent.streamFunction;
		if (typeof baseStreamFn !== "function") return;

		agent.streamFunction = (model, context, options) =>
			baseStreamFn(model, context, {
				...options,
				extensionUIContext: this.host._extensionUIContext,
			} as SimpleStreamOptions);
		extensionUiStreamBridgedAgents.add(agent);
	}

	installAgentToolHooks(): void {
		this.host.agent.beforeToolCall = async ({ toolCall, args, assistantMessage }) => {
			const runner = this.host._extensionRunner;
			if (!runner.hasHandlers("tool_call")) {
				return undefined;
			}

			try {
				return await runner.emitToolCall({
					type: "tool_call",
					// Only an accepted call in the session's automatic continuation qualifies.
					...(this.host._inAutoRetry && assistantMessage.provider === this.host.model?.provider
						&& assistantMessage.model === this.host.model?.id
						&& !this.host.pendingMessageCount
						&& !this.host.agent.peekQueuedMessages().some(message => message.role === "user")
						? { autoRetry: true } : {}),
					toolName: toolCall.name,
					toolCallId: toolCall.id,
					input: args as Record<string, unknown>,
				} as ToolCallEvent);
			} catch (err) {
				if (err instanceof Error) {
					throw err;
				}
				throw new Error(`Extension failed, blocking execution: ${String(err)}`);
			}
		};

		this.host.agent.afterToolCall = async ({ toolCall, args, result, isError }) => {
			const runner = this.host._extensionRunner;
			if (!runner.hasHandlers("tool_result")) {
				return undefined;
			}

			const hookResult = await runner.emitToolResult({
				type: "tool_result",
				toolName: toolCall.name,
				toolCallId: toolCall.id,
				input: args as Record<string, unknown>,
				content: result.content,
				details: result.details,
				isError,
			});

			if (!hookResult) {
				return undefined;
			}

			return {
				content: hookResult.content,
				details: hookResult.details,
				isError: hookResult.isError ?? isError,
			};
		};
	}

	async bindExtensions(bindings: ExtensionBindings): Promise<void> {
		this._localInteractiveDesktop = bindings.localInteractiveDesktop === true;
		if (bindings.uiContext !== undefined) {
			this.host._extensionUIContext = bindings.uiContext;
			this.ensureExtensionUiStreamBridge();
		}
		if (bindings.commandContextActions !== undefined) {
			this.host._extensionCommandContextActions = bindings.commandContextActions;
		}
		if (bindings.abortHandler !== undefined) {
			this.host._extensionAbortHandler = bindings.abortHandler;
		}
		if (bindings.shutdownHandler !== undefined) {
			this.host._extensionShutdownHandler = bindings.shutdownHandler;
		}
		if (bindings.onError !== undefined) {
			this.host._extensionErrorListener = bindings.onError;
		}

		this.applyExtensionBindings(this.host._extensionRunner);
		await this.host._extensionRunner.emit(this.host._sessionStartEvent);
		await this.extendResourcesFromExtensions(this.host._sessionStartEvent.reason === "reload" ? "reload" : "startup");
		// Providers registered on session_start (e.g. ollama) are only visible
		// to the registry now — re-resolve the model if startup had to fall
		// back to the unknown placeholder (#2782).
		await this.host.repairPlaceholderModel();
	}

	async extendResourcesFromExtensions(reason: "startup" | "reload"): Promise<void> {
		if (!this.host._extensionRunner.hasHandlers("resources_discover")) {
			return;
		}

		const { skillPaths, promptPaths, themePaths } = await this.host._extensionRunner.emitResourcesDiscover(
			this.host._cwd,
			reason,
		);

		if (skillPaths.length === 0 && promptPaths.length === 0 && themePaths.length === 0) {
			return;
		}

		const extensionPaths: ResourceExtensionPaths = {
			skillPaths: this.buildExtensionResourcePaths(skillPaths),
			promptPaths: this.buildExtensionResourcePaths(promptPaths),
			themePaths: this.buildExtensionResourcePaths(themePaths),
		};

		this.host.resourceLoader.extendResources(extensionPaths);
		this.host._baseSystemPrompt = this.rebuildSystemPrompt(this.host.getActiveToolNames());
		setAgentSystemPrompt(this.host.agent, this.host._baseSystemPrompt);
	}

	async emitSessionStartWithLegacySwitch(event: SessionStartEvent & { reason: "new" | "resume" }): Promise<void> {
		await this.host._extensionRunner.emit(event);
	}

	buildExtensionResourcePaths(entries: Array<{ path: string; extensionPath: string }>): Array<{
		path: string;
		metadata: { source: string; scope: "temporary"; origin: "top-level"; baseDir?: string };
	}> {
		return entries.map((entry) => {
			const source = this.getExtensionSourceLabel(entry.extensionPath);
			const baseDir = entry.extensionPath.startsWith("<") ? undefined : dirname(entry.extensionPath);
			return {
				path: entry.path,
				metadata: {
					source,
					scope: "temporary",
					origin: "top-level",
					baseDir,
				},
			};
		});
	}

	getExtensionSourceLabel(extensionPath: string): string {
		if (extensionPath.startsWith("<")) {
			return `extension:${extensionPath.replace(/[<>]/g, "")}`;
		}
		const base = basename(extensionPath);
		const name = base.replace(/\.(ts|js)$/, "");
		return `extension:${name}`;
	}

	applyExtensionBindings(runner: ExtensionRunner): void {
		runner.setUIContext(this.host._extensionUIContext);
		runner.setLocalInteractiveDesktop(this._localInteractiveDesktop);
		runner.bindCommandContext(this.host._extensionCommandContextActions);

		this.host._extensionErrorUnsubscriber?.();
		this.host._extensionErrorUnsubscriber = this.host._extensionErrorListener
			? runner.onError(this.host._extensionErrorListener)
			: undefined;
	}

	refreshCurrentModelFromRegistry(): void {
		const currentModel = this.host.model;
		if (!currentModel) {
			return;
		}

		const refreshedModel = this.host.modelRegistry.find(currentModel.provider, currentModel.id);
		if (!refreshedModel || refreshedModel === currentModel) {
			return;
		}

		this.host.agent.state.model = refreshedModel;
	}

	bindExtensionCore(runner: ExtensionRunner): void {
		const getCommands = (): SlashCommandInfo[] => {
			const extensionCommands: SlashCommandInfo[] = runner.getRegisteredCommands().map((command) => ({
				name: command.invocationName,
				description: command.description,
				source: "extension",
				sourceInfo: command.sourceInfo,
			}));

			const templates: SlashCommandInfo[] = this.host.promptTemplates.map((template) => ({
				name: template.name,
				description: template.description,
				source: "prompt",
				sourceInfo: template.sourceInfo,
			}));

			const skills: SlashCommandInfo[] = this.host.resourceLoader.getSkills().skills.map((skill) => ({
				name: `skill:${skill.name}`,
				description: skill.description,
				source: "skill",
				sourceInfo: skill.sourceInfo,
			}));

			return [...extensionCommands, ...templates, ...skills];
		};

		runner.bindCore(
			{
				sendMessage: (message, options) =>
					this.host.sendCustomMessage(message, options).catch((err) => {
						runner.emitError({
							extensionPath: "<runtime>",
							event: "send_message",
							error: err instanceof Error ? err.message : String(err),
						});
					}),
				sendUserMessage: (content, options) => {
					this.host.sendUserMessage(content, options).catch((err) => {
						runner.emitError({
							extensionPath: "<runtime>",
							event: "send_user_message",
							error: err instanceof Error ? err.message : String(err),
						});
					});
				},
				appendEntry: (customType, data) => {
					this.host.sessionManager.appendCustomEntry(customType, data);
				},
				appendUsage: ({ kind, provider, model, usage, note }) => {
					const entry = this.host.sessionManager.appendUsage(kind, provider, model, usage, note);
					this.host.emit({ type: "entry_appended", entry });
				},
				setSessionName: (name) => {
					this.host.setSessionName(name);
				},
				getSessionName: () => {
					return this.host.sessionManager.getSessionName();
				},
				setLabel: (entryId, label) => {
					this.host.sessionManager.appendLabelChange(entryId, label);
				},
				getActiveTools: () => this.host.getActiveToolNames(),
				getAllTools: () => this.host.getAllTools(),
				setActiveTools: (toolNames) => this.host.setActiveToolsByName(toolNames),
				refreshTools: () => this.refreshToolRegistry(),
				getCommands,
				getSettings: () => this.host.settingsManager.getSettings(),
				setModel: async (model, options) => {
					if (!this.host.modelRegistry.hasConfiguredAuth(model)) return false;
					await this.host.setModel(model, options);
					return true;
				},
				getThinkingLevel: () => this.host.thinkingLevel,
				setThinkingLevel: (level, options) => this.host.setThinkingLevel(level, options),
				retryLastTurn: () => {
					void this.host.agent.continue();
				},
				getVisibleSkills: () => this.host._visibleSkillNames,
				setVisibleSkills: (skillNames) => {
					this.host._visibleSkillNames = skillNames;
					this.refreshSystemPromptForVisibleSkills();
				},
				emitBeforeModelSelect: (event) => this.host._extensionRunner!.emitBeforeModelSelect(event),
				emitAdjustToolSet: (event) => this.host._extensionRunner!.emitAdjustToolSet(event),
				emitExtensionEvent: (event) =>
					this.host._extensionRunner!.emitExtensionEventDynamic(
						event as { type: string } & Record<string, unknown>,
					),
			},
			{
				getModel: () => this.host.model,
				getScopedModels: () => this.host._scopedModels,
				isProjectTrusted: () => this.host.settingsManager.isProjectTrusted(),
				isIdle: () => !this.host.isStreaming,
				getSignal: () => this.host.agent.signal,
				abort: () => {
					if (this.host._extensionAbortHandler) {
						this.host._extensionAbortHandler();
						return;
					}
					void this.host.abort();
				},
				hasPendingMessages: () => this.host.pendingMessageCount > 0,
				shutdown: () => {
					this.host._extensionShutdownHandler?.();
				},
				getContextUsage: () => this.host.getContextUsage(),
				compact: (options) => {
					void (async () => {
						try {
							const result = await this.host.compact(options?.customInstructions);
							options?.onComplete?.(result);
						} catch (error) {
							const err = error instanceof Error ? error : new Error(String(error));
							options?.onError?.(err);
						}
					})();
				},
				getSystemPrompt: () => this.host.systemPrompt,
				setCompactionThresholdOverride: (percent) => {
					this.host.settingsManager.setCompactionThresholdOverride(percent);
				},
			},
			{
				registerProvider: (name, config) => {
					this.host.modelRegistry.registerProvider(name, config);
					this.refreshCurrentModelFromRegistry();
				},
				unregisterProvider: (name) => {
					this.host.modelRegistry.unregisterProvider(name);
					this.refreshCurrentModelFromRegistry();
				},
			},
		);
	}

	/**
	 * Build a deterministic cache key from all inputs that affect tool-definition
	 * construction. Same key → same tool definitions (semantically).
	 */
	private buildToolCacheKey(): string {
		const allowedNames = this.host._allowedToolNames
			? [...this.host._allowedToolNames].sort()
			: [];
		const customNames = this.host._customTools.map((t) => t.name).sort();
		const registeredNames = this.host._extensionRunner
			.getAllRegisteredTools()
			.map((t) => t.definition.name)
			.sort();
		const hasOverride = this.host._baseToolsOverride !== undefined;
		return [
			this.host._cwd,
			`allowed:${allowedNames.join(",")}`,
			`custom:${customNames.join(",")}`,
			`registered:${registeredNames.join(",")}`,
			`override:${hasOverride}`,
		].join("|");
	}

	/**
	 * Compare two string arrays for equality (order-sensitive).
	 * Used to determine if the effective active tool selection changed.
	 */
	private arraysEqual(a: string[], b: string[]): boolean {
		if (a.length !== b.length) return false;
		for (let i = 0; i < a.length; i++) {
			if (a[i] !== b[i]) return false;
		}
		return true;
	}

	/**
	 * Clear the tool-definition cache. Called whenever any cache-key input changes.
	 */
	private clearToolCache(): void {
		this._toolCacheKey = null;
		this._toolCacheEntry = null;
	}

	refreshToolRegistry(options?: { activeToolNames?: string[]; includeAllExtensionTools?: boolean }): void {
		// Snapshot the registry and active tools before the cache restore or rebuild
		// below replaces host._toolRegistry: "new tool" is decided against the
		// registry as it was before this refresh (#3281).
		const previousRegistryNames = new Set(this.host._toolRegistry.keys());
		const previousActiveToolNames = this.host.getActiveToolNames();

		// Check cache: if the tool-definition inputs haven't changed, reuse the cached Maps.
		const cacheKey = this.buildToolCacheKey();
		const cachedEntry = this._toolCacheKey === cacheKey ? this._toolCacheEntry : null;
		const cacheHit = cachedEntry !== null;

		if (cacheHit) {
			this.host._toolDefinitions = cachedEntry.toolDefinitions;
			this.host._toolPromptSnippets = cachedEntry.toolPromptSnippets;
			this.host._toolPromptGuidelines = cachedEntry.toolPromptGuidelines;
			this.host._toolRegistry = cachedEntry.toolRegistry;
		} else {
			// Full rebuild path (unchanged logic, now cached on completion).
			this._refreshToolRegistryBuild(cacheKey);
		}

		const allowedToolNames = this.host._allowedToolNames;
		const isAllowedTool = (name: string): boolean => !allowedToolNames || allowedToolNames.has(name);

		const nextActiveToolNames = (
			options?.activeToolNames ? [...options.activeToolNames] : [...previousActiveToolNames]
		).filter((name) => isAllowedTool(name));

		if (allowedToolNames) {
			for (const toolName of this.host._toolRegistry.keys()) {
				if (allowedToolNames.has(toolName)) {
					nextActiveToolNames.push(toolName);
				}
			}
		} else if (options?.includeAllExtensionTools && this._toolCacheEntry) {
			// After a cache hit we use the stored extension tool names.
			for (const name of this._toolCacheEntry.extensionToolNames) {
				nextActiveToolNames.push(name);
			}
		} else if (options?.includeAllExtensionTools) {
			// Cache miss — use fresh wrappedExtensionTools (already in _toolRegistry).
			for (const tool of this.host._toolRegistry.values()) {
				nextActiveToolNames.push(tool.name);
			}
		} else if (!options?.activeToolNames) {
			for (const toolName of this.host._toolRegistry.keys()) {
				if (!previousRegistryNames.has(toolName)) {
					nextActiveToolNames.push(toolName);
				}
			}
		}

		const deduplicatedNext = [...new Set(nextActiveToolNames)];

		// Optimization: on cache hit + unchanged effective active tool selection,
		// skip setActiveToolsByName() to avoid redundant system prompt rebuild.
		// On cache miss, always execute the rebinding path because the tool
		// registry may contain new AgentTool instances (CWD change, extension
		// reload, custom tool change, allowed-tool config change, base tool
		// config change).
		if (cacheHit && this.arraysEqual(deduplicatedNext, previousActiveToolNames)) {
			return;
		}

		this.host.setActiveToolsByName(deduplicatedNext);
	}

	/**
	 * Full rebuild of tool-definition Maps. Called on cache miss or after invalidation.
	 */
	private _refreshToolRegistryBuild(cacheKey: string): void {
		const allowedToolNames = this.host._allowedToolNames;
		const isAllowedTool = (name: string): boolean => !allowedToolNames || allowedToolNames.has(name);

		const registeredTools = this.host._extensionRunner.getAllRegisteredTools();
		const allCustomTools = [
			...registeredTools,
			...this.host._customTools.map((definition) => ({
				definition,
				sourceInfo: createSyntheticSourceInfo(`<sdk:${definition.name}>`, { source: "sdk" }),
			})),
		].filter((tool) => isAllowedTool(tool.definition.name));
		const definitionRegistry = new Map<string, ToolDefinitionEntry>(
			Array.from(this.host._baseToolDefinitions.entries())
				.filter(([name]) => isAllowedTool(name))
				.map(([name, definition]) => [
					name,
					{
						definition,
						sourceInfo: createSyntheticSourceInfo(`<builtin:${name}>`, { source: "builtin" }),
					},
				]),
		);
		for (const tool of allCustomTools) {
			definitionRegistry.set(tool.definition.name, {
				definition: tool.definition,
				sourceInfo: tool.sourceInfo,
			});
		}
		this.host._toolDefinitions = definitionRegistry;
		this.host._toolPromptSnippets = new Map(
			Array.from(definitionRegistry.values())
				.map(({ definition }) => {
					const snippet = this.normalizePromptSnippet(definition.promptSnippet);
					return snippet ? ([definition.name, snippet] as const) : undefined;
				})
				.filter((entry): entry is readonly [string, string] => entry !== undefined),
		);
		this.host._toolPromptGuidelines = new Map(
			Array.from(definitionRegistry.values())
				.map(({ definition }) => {
					const guidelines = this.normalizePromptGuidelines(definition.promptGuidelines);
					return guidelines.length > 0 ? ([definition.name, guidelines] as const) : undefined;
				})
				.filter((entry): entry is readonly [string, string[]] => entry !== undefined),
		);
		const runner = this.host._extensionRunner;
		const wrappedExtensionTools = wrapRegisteredTools(allCustomTools, runner);
		const wrappedBuiltInTools = wrapRegisteredTools(
			Array.from(this.host._baseToolDefinitions.values())
				.filter((definition) => isAllowedTool(definition.name))
				.map((definition) => ({
					definition,
					sourceInfo: createSyntheticSourceInfo(`<builtin:${definition.name}>`, { source: "builtin" }),
				})),
			runner,
		);

		const toolRegistry = new Map(wrappedBuiltInTools.map((tool) => [tool.name, tool]));
		const extensionToolNames: string[] = [];
		for (const tool of wrappedExtensionTools as AgentTool[]) {
			// Untyped local tools may return content directly. Keep valid results intact.
			const execute = tool.execute;
			tool.execute = async (...args) => {
				const result = await execute(...args);
				if (result == null || typeof result === "string" || Array.isArray(result)) {
					return { content: normalizeToolResultContent(result), details: {} };
				}
				const content = result.content;
				if (typeof content !== "string") return result;
				const fields = Object.getOwnPropertyDescriptors(result);
				fields.content = { value: normalizeToolResultContent(content), enumerable: true, writable: true, configurable: true };
				return Object.create(Object.getPrototypeOf(result), fields);
			};
			toolRegistry.set(tool.name, tool);
			extensionToolNames.push(tool.name);
		}
		this.host._toolRegistry = toolRegistry;

		// Store in cache for future hits.
		this._toolCacheKey = cacheKey;
		this._toolCacheEntry = {
			key: cacheKey,
			toolDefinitions: this.host._toolDefinitions,
			toolPromptSnippets: this.host._toolPromptSnippets,
			toolPromptGuidelines: this.host._toolPromptGuidelines,
			toolRegistry: this.host._toolRegistry,
			extensionToolNames,
		};
	}

	buildRuntime(options: {
		activeToolNames?: string[];
		flagValues?: Map<string, boolean | string>;
		includeAllExtensionTools?: boolean;
	}): void {
		// CWD, base definitions, and extension runner all change — invalidate cache.
		this.clearToolCache();

		const autoResizeImages = this.host.settingsManager.getImageAutoResize();
		const shellCommandPrefix = this.host.settingsManager.getShellCommandPrefix();
		const shellPath = this.host.settingsManager.getShellPath();
		const baseToolDefinitions = this.host._baseToolsOverride
			? Object.fromEntries(
					Object.entries(this.host._baseToolsOverride).map(([name, tool]) => [
						name,
						createToolDefinitionFromAgentTool(tool),
					]),
				)
			: createAllToolDefinitions(this.host._cwd, {
					read: { autoResizeImages },
					bash: { commandPrefix: shellCommandPrefix, shellPath },
				});

		this.host._baseToolDefinitions = new Map(
			Object.entries(baseToolDefinitions).map(([name, tool]) => [name, tool as ToolDefinition]),
		);

		const extensionsResult = this.host.resourceLoader.getExtensions();
		if (options.flagValues) {
			for (const [name, value] of options.flagValues) {
				extensionsResult.runtime.flagValues.set(name, value);
			}
		}

		this.host._extensionRunner = new ExtensionRunner(
			extensionsResult.extensions,
			extensionsResult.runtime,
			this.host._cwd,
			this.host.sessionManager,
			this.host.modelRegistry,
		);
		if (this.host._extensionRunnerRef) {
			this.host._extensionRunnerRef.current = this.host._extensionRunner;
		}
		this.bindExtensionCore(this.host._extensionRunner);
		this.applyExtensionBindings(this.host._extensionRunner);

		const defaultActiveToolNames = this.host._baseToolsOverride
			? Object.keys(this.host._baseToolsOverride)
			: ["read", "bash", "edit", "write"];
		const baseActiveToolNames = options.activeToolNames ?? defaultActiveToolNames;
		this.refreshToolRegistry({
			activeToolNames: baseActiveToolNames,
			includeAllExtensionTools: options.includeAllExtensionTools,
		});
	}

	async reload(): Promise<void> {
		this.host.emit({ type: "owner_generation_transition", reason: "reload", phase: "starting" });
		try {
			const previousFlagValues = this.host._extensionRunner.getFlagValues();
			await emitSessionShutdownEvent(this.host._extensionRunner, { type: "session_shutdown", reason: "reload" });
			await this.host.settingsManager.reload();
			resetApiProviders();
			await this.host.resourceLoader.reload();
			this.buildRuntime({
				activeToolNames: this.host.getActiveToolNames(),
				flagValues: previousFlagValues,
				includeAllExtensionTools: true,
			});
			// Reloaded extensions start with cold readiness caches; wait for their
			// async probes so external-CLI providers do not read as "not ready".
			await this.host.modelRegistry.settleProviderReadiness?.();

			const hasBindings =
				this.host._extensionUIContext ||
				this.host._extensionCommandContextActions ||
				this.host._extensionShutdownHandler ||
				this.host._extensionErrorListener;
			if (hasBindings) {
				await this.host._extensionRunner.emit({ type: "session_start", reason: "reload" });
				await this.extendResourcesFromExtensions("reload");
			}
		} finally {
			this.host.emit({ type: "owner_generation_transition", reason: "reload", phase: "settled" });
		}
	}

	normalizePromptSnippet(text: string | undefined): string | undefined {
		if (!text) return undefined;
		const oneLine = text
			.replace(/[\r\n]+/g, " ")
			.replace(/\s+/g, " ")
			.trim();
		return oneLine.length > 0 ? oneLine : undefined;
	}

	normalizePromptGuidelines(guidelines: string[] | undefined): string[] {
		if (!guidelines || guidelines.length === 0) {
			return [];
		}

		const unique = new Set<string>();
		for (const guideline of guidelines) {
			const normalized = guideline.trim();
			if (normalized.length > 0) {
				unique.add(normalized);
			}
		}
		return Array.from(unique);
	}

	rebuildSystemPrompt(toolNames: string[]): string {
		const validToolNames = toolNames.filter((name) => this.host._toolRegistry.has(name));
		const toolSnippets: Record<string, string> = {};
		const promptGuidelines: string[] = [];
		for (const name of validToolNames) {
			const snippet = this.host._toolPromptSnippets.get(name);
			if (snippet) {
				toolSnippets[name] = snippet;
			}

			const toolGuidelines = this.host._toolPromptGuidelines.get(name);
			if (toolGuidelines) {
				promptGuidelines.push(...toolGuidelines);
			}
		}

		const loaderSystemPrompt = this.host.resourceLoader.getSystemPrompt();
		const loaderAppendSystemPrompt = this.host.resourceLoader.getAppendSystemPrompt();
		const appendSystemPrompt =
			loaderAppendSystemPrompt.length > 0 ? loaderAppendSystemPrompt.join("\n\n") : undefined;
		const loadedContextFiles = this.host.resourceLoader.getAgentsFiles().agentsFiles;

		// Skills are discovered on-demand via read tool — no longer embedded
		// in the system prompt (~29KB saved per request). No skillFilter needed.
		this.host._baseSystemPromptOptions = {
			cwd: this.host._cwd,
			contextFiles: loadedContextFiles,
			customPrompt: loaderSystemPrompt,
			appendSystemPrompt,
			selectedTools: validToolNames,
			toolSnippets,
			promptGuidelines,
		};
		return buildSystemPrompt(this.host._baseSystemPromptOptions);
	}

	private refreshSystemPromptForVisibleSkills(): void {
		const toolNames = this.getActiveToolNames();
		this.host._baseSystemPrompt = this.rebuildSystemPrompt(toolNames);
		setAgentSystemPrompt(this.host.agent, this.host._baseSystemPrompt);
	}

	getActiveToolNames(): string[] {
		return this.host.agent.state.tools.map((t) => t.name);
	}

	getAllTools(): ToolInfo[] {
		return Array.from(this.host._toolDefinitions.values()).map(({ definition, sourceInfo }) => ({
			name: definition.name,
			description: definition.description,
			parameters: definition.parameters,
			exposure: definition.exposure ?? "direct",
			sourceInfo,
		}));
	}

	getToolDefinition(name: string): ToolDefinition | undefined {
		return this.host._toolDefinitions.get(name)?.definition;
	}

	setActiveToolsByName(toolNames: string[]): void {
		const tools: AgentTool[] = [];
		const validToolNames: string[] = [];
		for (const name of toolNames) {
			const tool = this.host._toolRegistry.get(name);
			if (tool) {
				tools.push(tool);
				validToolNames.push(name);
			}
		}
		this.host.agent.state.tools = tools;

		// Rebuild base system prompt with new tool set
		this.host._baseSystemPrompt = this.rebuildSystemPrompt(validToolNames);
		setAgentSystemPrompt(this.host.agent, this.host._baseSystemPrompt);
	}

	createReplacedSessionContext(): ReplacedSessionContext {
		const context = Object.defineProperties(
			{},
			Object.getOwnPropertyDescriptors(this.host._extensionRunner.createCommandContext()),
		) as ReplacedSessionContext;
		context.sendMessage = (message, options) => this.host.sendCustomMessage(message, options);
		context.sendUserMessage = (content, options) => this.host.sendUserMessage(content, options);
		return context;
	}

	hasExtensionHandlers(eventType: string): boolean {
		return this.host._extensionRunner.hasHandlers(eventType);
	}

	get extensionRunner(): ExtensionRunner {
		return this.host._extensionRunner;
	}

	getRenderableToolDefinition(toolName: string): ToolDefinition | undefined {
		const normalized = toolName.toLowerCase();
		for (const { definition } of this.host._extensionRunner.getAllRegisteredTools()) {
			if (definition.name.toLowerCase() === normalized) {
				return definition;
			}
		}
		return undefined;
	}

	get resourceLoader(): ResourceLoader {
		return this.host.resourceLoader;
	}

}
