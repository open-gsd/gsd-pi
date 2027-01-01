// Project/App: gsd-pi
// File Purpose: VS Code sidebar webview provider for GSD agent controls and status.

import * as vscode from "vscode";
import type { GsdClient, ProjectProgress, SessionStats, ThinkingLevel } from "./gsd-client.js";
import {
	getContextUsageDisplay,
	getSessionCacheReadTokens,
	getSessionCacheWriteTokens,
	getSessionCost,
	getSessionInputTokens,
	getSessionOutputTokens,
	getSessionTotalTokens,
	hasSessionTokenStats,
} from "./rpc-display.js";
import { applySectionCollapseState } from "./section-state.js";
import {
	SIDEBAR_DANGER_COLOR,
	SIDEBAR_PROGRESS_COLOR,
	sidebarStatusColor,
} from "./semantic-colors.js";
import {
	classifyProgressProvenance,
	SidebarRefreshCoordinator,
} from "./sidebar-refresh.js";

/**
 * Send a message through VS Code's Chat panel so the user sees the response.
 * Opens the Chat panel and pre-fills the @gsd participant with the message.
 */
async function sendViaChat(message: string): Promise<void> {
	await vscode.commands.executeCommand("workbench.action.chat.open", { query: message });
}

/**
 * WebviewViewProvider that renders a compact, card-based sidebar panel.
 * Designed for information density without clutter — collapsible sections,
 * hidden empty data, and consolidated action buttons.
 */
export class GsdSidebarProvider implements vscode.WebviewViewProvider {
	public static readonly viewId = "gsd-sidebar";

	private view?: vscode.WebviewView;
	private renderedNonce?: string;
	private disposables: vscode.Disposable[] = [];
	private refreshTimer: ReturnType<typeof setInterval> | undefined;
	private readonly refreshCoordinator: SidebarRefreshCoordinator;
	private projectProgress: ProjectProgress | null = null;
	private projectProgressError: string | null = null;

	constructor(
		private readonly extensionUri: vscode.Uri,
		private readonly client: GsdClient,
	) {
		this.refreshCoordinator = new SidebarRefreshCoordinator(
			(refreshProjectProgress) => this.refreshInternal(refreshProjectProgress),
		);
		this.disposables.push(
			client.onConnectionChange((connected) => {
				if (!connected) {
					// Cached progress must never reappear as live state after a
					// reconnect; drop it the moment the connection is gone.
					this.projectProgress = null;
					this.projectProgressError = null;
				}
				// A connection change obsoletes every refresh scheduled before
				// it; the coordinator guarantees one fresh strong refresh for
				// the new generation (or none is needed when idle). Both
				// automatic branches are fire-and-forget: attach a no-op catch
				// so a failed refresh cannot surface as an unhandled rejection;
				// awaiting callers still observe the failure.
				const queued = this.refreshCoordinator.bumpGeneration();
				if (queued === null) {
					void this.refresh(true).catch(() => {});
				} else {
					void queued.catch(() => {});
				}
			}),
			client.onEvent((evt) => {
				switch (evt.type) {
					case "agent_start":
					case "agent_end":
					case "model_switched":
					case "compaction_start":
					case "compaction_end":
					case "retry_start":
					case "retry_end":
					case "retry_error":
						this.refresh();
						break;
				}
			}),
		);
	}

	resolveWebviewView(
		webviewView: vscode.WebviewView,
		_context: vscode.WebviewViewResolveContext,
		_token: vscode.CancellationToken,
	): void {
		this.view = webviewView;
		this.renderedNonce = undefined;

		webviewView.webview.options = {
			enableScripts: true,
		};

		webviewView.webview.onDidReceiveMessage(async (msg: { command: string; value?: string }) => {
			switch (msg.command) {
				case "start":
					await vscode.commands.executeCommand("gsd.start");
					break;
				case "stop":
					await vscode.commands.executeCommand("gsd.stop");
					break;
				case "newSession":
					await vscode.commands.executeCommand("gsd.newSession");
					break;
				case "cycleModel":
					await vscode.commands.executeCommand("gsd.cycleModel");
					break;
				case "cycleThinking":
					await vscode.commands.executeCommand("gsd.cycleThinking");
					break;
				case "switchModel":
					await vscode.commands.executeCommand("gsd.switchModel");
					break;
				case "setThinking":
					await vscode.commands.executeCommand("gsd.setThinking");
					break;
				case "compact":
					await vscode.commands.executeCommand("gsd.compact");
					break;
				case "abort":
					await vscode.commands.executeCommand("gsd.abort");
					break;
				case "exportHtml":
					await vscode.commands.executeCommand("gsd.exportHtml");
					break;
				case "sessionStats":
					await vscode.commands.executeCommand("gsd.sessionStats");
					break;
				case "refreshProgress":
					await this.refresh(true);
					break;
				case "listCommands":
					await vscode.commands.executeCommand("gsd.listCommands");
					break;
				case "toggleAutoCompaction":
					if (this.client.isConnected) {
						const state = await this.client.getState().catch(() => null);
						if (state) {
							await this.client.setAutoCompaction(!state.autoCompactionEnabled).catch(() => {});
							this.refresh();
						}
					}
					break;
				case "toggleAutoRetry":
					if (this.client.isConnected) {
						await this.client.setAutoRetry(!this.client.autoRetryEnabled).catch(() => {});
						this.refresh();
					}
					break;
				case "setSessionName":
					await vscode.commands.executeCommand("gsd.setSessionName");
					break;
				case "copyLastResponse":
					await vscode.commands.executeCommand("gsd.copyLastResponse");
					break;
				case "autoMode":
					await sendViaChat("@gsd /gsd auto");
					break;
				case "nextUnit":
					await sendViaChat("@gsd /gsd next");
					break;
				case "quickTask": {
					const quickInput = await vscode.window.showInputBox({
						prompt: "Describe the quick task",
						placeHolder: "e.g. fix the typo in README",
					});
					if (quickInput) {
						await sendViaChat(`@gsd /gsd quick ${quickInput}`);
					}
					break;
				}
				case "capture": {
					const thought = await vscode.window.showInputBox({
						prompt: "Capture a thought",
						placeHolder: "e.g. we should also handle the edge case for...",
					});
					if (thought) {
						await sendViaChat(`@gsd /gsd capture ${thought}`);
					}
					break;
				}
				case "status":
					await sendViaChat("@gsd /gsd status");
					break;
				case "forkSession":
					await vscode.commands.executeCommand("gsd.forkSession");
					break;
				case "toggleSteeringMode":
					await vscode.commands.executeCommand("gsd.toggleSteeringMode");
					break;
				case "toggleFollowUpMode":
					await vscode.commands.executeCommand("gsd.toggleFollowUpMode");
					break;
					case "showHistory":
						await vscode.commands.executeCommand("gsd.showHistory");
						break;
					case "fixProblemsInFile":
						await vscode.commands.executeCommand("gsd.fixProblemsInFile");
						break;
					case "selectApprovalMode":
						await vscode.commands.executeCommand("gsd.selectApprovalMode");
						break;
					default:
						vscode.window.showWarningMessage(`Unknown GSD sidebar command: ${msg.command}`);
						break;
				}
			});

		// Periodic refresh while connected (for token stats)
		this.refreshTimer = setInterval(() => {
			if (this.client.isConnected) {
				this.refresh();
			}
		}, 10_000);

		this.refresh(true);
	}

	async refresh(refreshProjectProgress = false): Promise<void> {
		// Coalescing with stronger-intent preservation lives in the coordinator
		// (issue #2668): a refresh(true) issued while a weaker refresh is in
		// flight is queued and re-run instead of being silently swallowed.
		return this.refreshCoordinator.request(refreshProjectProgress);
	}

	private async refreshInternal(refreshProjectProgress: boolean): Promise<void> {
		if (!this.view) {
			return;
		}

		let modelName = "N/A";
		let modelShort = "";
		let sessionId = "N/A";
		let sessionName = "";
		let messageCount = 0;
		let pendingMessageCount = 0;
		let thinkingLevel: ThinkingLevel = "off";
		let isStreaming = false;
		let isCompacting = false;
		let autoCompaction = false;
		let autoRetry = false;
		let stats: SessionStats | null = null;
		let steeringMode: "all" | "one-at-a-time" = "all";
		let followUpMode: "all" | "one-at-a-time" = "all";

		if (this.client.isConnected) {
			autoRetry = this.client.autoRetryEnabled;
			try {
				const state = await this.client.getState();
				modelName = state.model
					? `${state.model.provider}/${state.model.id}`
					: "Not set";
				modelShort = state.model?.id ?? "";
				sessionId = state.sessionId;
				sessionName = state.sessionName ?? "";
				messageCount = state.messageCount;
				pendingMessageCount = state.pendingMessageCount;
				thinkingLevel = state.thinkingLevel as ThinkingLevel;
				isStreaming = state.isStreaming;
				isCompacting = state.isCompacting;
				autoCompaction = state.autoCompactionEnabled;
				steeringMode = state.steeringMode;
				followUpMode = state.followUpMode;
			} catch {
				// State fetch failed, show defaults
			}

			try {
				stats = await this.client.getSessionStats();
			} catch {
				// Stats fetch failed
			}

			if (refreshProjectProgress) {
				const generation = this.refreshCoordinator.generation;
				try {
					const progress = await this.client.getProjectProgress();
					// A response from a dead or superseded connection must never
					// be restored as fresh state (issue #2668).
					if (generation === this.refreshCoordinator.generation && this.client.isConnected) {
						this.projectProgress = progress;
						this.projectProgressError = null;
					}
				} catch (error) {
					// A superseded connection's failure must not publish either.
					if (generation === this.refreshCoordinator.generation) {
						this.projectProgress = null;
						this.projectProgressError = error instanceof Error ? error.message : "Project progress request failed";
					}
				}
			}
		}

		const connected = this.client.isConnected;

		const info = {
			connected,
			modelName,
			modelShort,
			sessionId,
			sessionName,
			messageCount,
			pendingMessageCount,
			thinkingLevel,
			isStreaming,
			isCompacting,
			autoCompaction,
			autoRetry,
			stats,
			projectProgress: this.projectProgress,
			projectProgressError: this.projectProgressError,
			steeringMode,
			followUpMode,
		};

		// Assigning webview.html reloads the document. Reuse the last published
		// nonce only to compare the complete rendered output; if anything visible
		// changes (or the host replaced the document), publish with a fresh nonce.
		const webview = this.view.webview;
		if (this.renderedNonce !== undefined && webview.html === this.getHtml(info, this.renderedNonce)) {
			return;
		}
		const nonce = getNonce();
		webview.html = this.getHtml(info, nonce);
		this.renderedNonce = nonce;
	}

	dispose(): void {
		if (this.refreshTimer) {
			clearInterval(this.refreshTimer);
		}
		for (const d of this.disposables) {
			d.dispose();
		}
	}

	private getHtml(info: {
		connected: boolean;
		modelName: string;
		modelShort: string;
		sessionId: string;
		sessionName: string;
		messageCount: number;
		pendingMessageCount: number;
		thinkingLevel: ThinkingLevel;
		isStreaming: boolean;
		isCompacting: boolean;
		autoCompaction: boolean;
		autoRetry: boolean;
		stats: SessionStats | null;
		projectProgress: ProjectProgress | null;
		projectProgressError: string | null;
		steeringMode: "all" | "one-at-a-time";
		followUpMode: "all" | "one-at-a-time";
	}, nonce = getNonce()): string {
		const statusColor = sidebarStatusColor(info.connected);
		const statusLabel = info.isStreaming ? "Working" : info.isCompacting ? "Compacting" : info.connected ? "Connected" : "Disconnected";

		// Model short name for header
		const modelDisplay = info.modelShort || "N/A";

		// Session display — name or truncated ID
		const sessionDisplay = info.sessionName || (info.sessionId !== "N/A" ? info.sessionId.slice(0, 8) : "N/A");

		// Cost for header
		const cost = getSessionCost(info.stats);
		const costDisplay = cost > 0
			? `$${cost.toFixed(4)}`
			: "";

		// Live context usage is unknown until provider-bound audit data is available.
		const totalTokens = getSessionTotalTokens(info.stats);
		const contextUsage = getContextUsageDisplay(info.stats);

		// Only show stats that have real data
		const hasStats = hasSessionTokenStats(info.stats);
		const projectProgressHtml = this.getProjectProgressHtml(
			info.projectProgress,
			info.projectProgressError,
		);

		// Build stat rows only for non-zero values
		let statRows = "";
		if (hasStats && info.stats) {
			const pairs: [string, string][] = [];
			if (totalTokens) pairs.push(["Session tokens", formatNum(totalTokens)]);
			if (getSessionInputTokens(info.stats)) pairs.push(["In", formatNum(getSessionInputTokens(info.stats))]);
			if (getSessionOutputTokens(info.stats)) pairs.push(["Out", formatNum(getSessionOutputTokens(info.stats))]);
			if (getSessionCacheReadTokens(info.stats)) pairs.push(["Cache R", formatNum(getSessionCacheReadTokens(info.stats))]);
			if (getSessionCacheWriteTokens(info.stats)) pairs.push(["Cache W", formatNum(getSessionCacheWriteTokens(info.stats))]);
			if (info.stats.totalMessages) pairs.push(["Messages", String(info.stats.totalMessages)]);
			if (info.stats.toolCalls) pairs.push(["Tools", String(info.stats.toolCalls)]);
			if (getSessionCost(info.stats) > 0) pairs.push(["Cost", `$${getSessionCost(info.stats).toFixed(4)}`]);

			statRows = pairs.map(([k, v]) =>
				`<span class="stat-label">${k}</span><span class="stat-value">${v}</span>`
			).join("");
		}

		return /* html */ `<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="UTF-8">
	<meta name="viewport" content="width=device-width, initial-scale=1.0">
	<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}';">
	<style>
		* { box-sizing: border-box; margin: 0; padding: 0; }
		body {
			font-family: var(--vscode-font-family);
			font-size: var(--vscode-font-size);
			color: var(--vscode-foreground);
			padding: 8px;
		}

		/* ---- Header card ---- */
		.header {
			padding: 10px 12px;
			border-radius: 6px;
			background: var(--vscode-editor-background);
			border: 1px solid var(--vscode-panel-border);
			margin-bottom: 8px;
		}
		.header-top {
			display: flex;
			align-items: center;
			gap: 8px;
		}
		.status-dot {
			width: 8px;
			height: 8px;
			border-radius: 50%;
			background: ${statusColor};
			flex-shrink: 0;
		}
		.status-label {
			font-size: 11px;
			opacity: 0.7;
			flex-shrink: 0;
		}
		.inline-control {
			background: transparent;
			border: 0;
			color: inherit;
			font: inherit;
			padding: 0;
			min-width: 0;
			cursor: pointer;
		}
		button:focus-visible {
			outline: 2px solid var(--vscode-focusBorder);
			outline-offset: -2px;
			opacity: 1;
		}
		.header-model {
			margin-left: auto;
			font-size: 11px;
			font-weight: 600;
			cursor: pointer;
			white-space: nowrap;
			overflow: hidden;
			text-overflow: ellipsis;
		}
		.header-model:hover { text-decoration: underline; }
		.header-cost {
			font-size: 11px;
			font-variant-numeric: tabular-nums;
			opacity: 0.6;
			flex-shrink: 0;
		}
		.header-sub {
			display: flex;
			align-items: center;
			gap: 6px;
			margin-top: 6px;
			font-size: 11px;
		}
		.header-sub > span { color: var(--vscode-descriptionForeground); }
		.header-sub .sep { opacity: 0.3; }
		.session-name {
			cursor: pointer;
			max-width: 120px;
			overflow: hidden;
			text-overflow: ellipsis;
			white-space: nowrap;
		}
		.session-name:hover { opacity: 1; text-decoration: underline; }

		/* ---- Streaming banner ---- */
		.streaming {
			display: flex;
			align-items: center;
			gap: 8px;
			padding: 6px 10px;
			margin-bottom: 8px;
			background: color-mix(in srgb, var(--vscode-focusBorder) 15%, transparent);
			border: 1px solid var(--vscode-focusBorder);
			border-radius: 6px;
			font-size: 12px;
		}
		.spinner {
			width: 10px; height: 10px;
			border: 2px solid var(--vscode-focusBorder);
			border-top-color: transparent;
			border-radius: 50%;
			animation: spin 0.8s linear infinite;
			flex-shrink: 0;
		}
		@keyframes spin { to { transform: rotate(360deg); } }
		.streaming-abort {
			margin-left: auto;
			font-size: 10px;
			padding: 2px 8px;
			border: 1px solid var(--vscode-foreground);
			background: transparent;
			color: var(--vscode-foreground);
			border-radius: 3px;
			cursor: pointer;
			opacity: 0.6;
		}
		.streaming-abort:hover { opacity: 1; }

		/* ---- Context bar (inline in header) ---- */
		.context-bar {
			margin-top: 8px;
		}
		.context-track {
			width: 100%;
			height: 4px;
			/* Transparent track + border, not a filled track: in high-contrast
			   themes progressBar.background and panel.border both resolve to
			   contrastBorder, so a filled track would make every percentage look
			   identical to full (#2929). The outline keeps the unfilled remainder
			   showing the webview background, avoiding the fill/track collision
			   in the built-in high-contrast themes. */
			background: transparent;
			border: 1px solid var(--vscode-panel-border);
			box-sizing: border-box;
			border-radius: 2px;
			overflow: hidden;
		}
		.context-fill {
			height: 100%;
			border-radius: 2px;
			transition: width 0.3s ease;
		}
		.context-text {
			font-size: 10px;
			opacity: 0.5;
			margin-top: 2px;
		}

		/* ---- Collapsible section ---- */
		.section {
			margin-bottom: 6px;
			border: 1px solid var(--vscode-panel-border);
			border-radius: 6px;
			overflow: hidden;
		}
		.section-header {
			display: flex;
			align-items: center;
			gap: 6px;
			padding: 6px 10px;
			cursor: pointer;
			user-select: none;
			font-size: 11px;
			font-weight: 600;
			text-transform: uppercase;
			letter-spacing: 0.5px;
			width: 100%;
			text-align: left;
			border: 0;
			font-family: inherit;
			color: var(--vscode-foreground);
			background: var(--vscode-editor-background);
		}
		.section-header:hover { text-decoration: underline; }
		.chevron {
			font-size: 10px;
			transition: transform 0.15s;
		}
		.section.collapsed .section-body { display: none; }
		.section.collapsed .chevron { transform: rotate(-90deg); }
		.section-body {
			padding: 6px 10px 8px;
		}
		.progress-current {
			display: grid;
			gap: 3px;
			font-size: 11px;
		}
		.progress-title { font-weight: 600; }
		.progress-meta { opacity: 0.65; }
		.progress-next { margin-top: 4px; opacity: 0.8; }
		.progress-empty { opacity: 0.65; font-size: 11px; }
			.progress-tree { margin-top: 8px; max-height: 320px; overflow-y: auto; font-size: 11px; }
			.progress-milestone { margin-top: 6px; }
			.progress-slice { margin: 3px 0 0 10px; opacity: 0.85; }
			.progress-task { margin: 2px 0 0 22px; opacity: 0.7; }
			.progress-status { opacity: 0.65; }

		/* ---- Stats grid ---- */
		.stats-grid {
			display: grid;
			grid-template-columns: auto 1fr;
			gap: 2px 10px;
			font-size: 11px;
		}
		.stat-label { opacity: 0.6; }
		.stat-value {
			text-align: right;
			font-variant-numeric: tabular-nums;
		}

		/* ---- Toggle row ---- */
		.toggle-row {
			display: flex;
			align-items: center;
			justify-content: space-between;
			padding: 3px 0;
			font-size: 11px;
		}
		.toggle-label { color: var(--vscode-descriptionForeground); }
		.toggle-pill {
			display: inline-block;
			padding: 1px 8px;
			border-radius: 10px;
			font-size: 10px;
			font-family: inherit;
			color: var(--vscode-foreground);
			cursor: pointer;
			transition: all 0.15s;
			border: 1px solid transparent;
		}
		.toggle-pill.on {
			background: color-mix(in srgb, var(--vscode-focusBorder) 30%, transparent);
			border-color: var(--vscode-focusBorder);
			color: var(--vscode-foreground);
		}
		.toggle-pill.off {
			background: transparent;
			border-color: var(--vscode-panel-border);
		}
		.toggle-pill:hover { text-decoration: underline; }

		/* ---- Buttons ---- */
		.actions {
			display: grid;
			grid-template-columns: 1fr 1fr;
			gap: 4px;
		}
		.actions.three-col {
			grid-template-columns: 1fr 1fr 1fr;
		}
		.action-btn {
			display: flex;
			align-items: center;
			justify-content: center;
			gap: 4px;
			padding: 5px 6px;
			border: 1px solid var(--vscode-panel-border);
			border-radius: 4px;
			background: transparent;
			color: var(--vscode-foreground);
			font-size: 11px;
			cursor: pointer;
			white-space: nowrap;
			width: auto;
		}
		.action-btn:hover {
			background: var(--vscode-list-hoverBackground);
			border-color: var(--vscode-focusBorder);
		}
		.action-btn.primary {
			background: var(--vscode-button-background);
			color: var(--vscode-button-foreground);
			border-color: var(--vscode-button-background);
			font-weight: 600;
		}
		.action-btn.primary:hover {
			background: var(--vscode-button-hoverBackground);
		}
		.action-btn.danger {
			border-color: ${SIDEBAR_DANGER_COLOR};
			color: ${SIDEBAR_DANGER_COLOR};
		}
		.action-btn.danger:hover {
			background: color-mix(in srgb, ${SIDEBAR_DANGER_COLOR} 15%, transparent);
		}
		.action-btn.full {
			grid-column: 1 / -1;
		}

		/* ---- Disconnected state ---- */
		.disconnected {
			text-align: center;
			padding: 20px 12px;
		}
		.disconnected p {
			opacity: 0.5;
			font-size: 12px;
			margin-bottom: 12px;
		}
		.start-btn {
			padding: 8px 24px;
			border: none;
			border-radius: 4px;
			cursor: pointer;
			font-size: var(--vscode-font-size);
			font-weight: 600;
			color: var(--vscode-button-foreground);
			background: var(--vscode-button-background);
			width: auto;
			display: inline-block;
		}
		.start-btn:hover {
			background: var(--vscode-button-hoverBackground);
		}
	</style>
</head>
<body>
	${info.connected ? this.getConnectedHtml(info, {
			statusLabel,
			modelDisplay,
			sessionDisplay,
			costDisplay,
			contextUsage,
			totalTokens,
			hasStats: !!hasStats,
			statRows,
			projectProgressHtml,
			nonce,
		}) : `
	<div class="header">
		<div class="header-top">
			<div class="status-dot"></div>
			<span class="status-label">Disconnected</span>
		</div>
	</div>
	<div class="disconnected">
		<p>Agent is not running</p>
		<button class="start-btn" data-command="start">Start Agent</button>
	</div>
	`}

	<script nonce="${nonce}">
		const vscode = acquireVsCodeApi();
		const stored = vscode.getState() || {};

		// Restore persisted section state. The helper is interpolated by source so
		// the webview and unit tests share the exact same decision logic
		// (build is plain tsc, so the emitted function body is stable).
		(${applySectionCollapseState})(document.querySelectorAll('.section'), stored);

		document.addEventListener('click', (e) => {
			// Section toggle
			const header = e.target.closest('.section-header');
			if (header) {
				const section = header.parentElement;
				section.classList.toggle('collapsed');
				header.setAttribute('aria-expanded', String(!section.classList.contains('collapsed')));
				const id = section.dataset.section;
				if (id) {
					const state = vscode.getState() || {};
					state[id] = section.classList.contains('collapsed') ? 'collapsed' : 'open';
					vscode.setState(state);
				}
				return;
			}
			// Button/command click
			const btn = e.target.closest('[data-command]');
			if (btn) {
				vscode.postMessage({ command: btn.dataset.command });
			}
		});
	</script>
</body>
</html>`;
	}

	private getConnectedHtml(
		info: {
			connected: boolean;
			modelName: string;
			modelShort: string;
			sessionId: string;
			sessionName: string;
			messageCount: number;
			pendingMessageCount: number;
			thinkingLevel: ThinkingLevel;
			isStreaming: boolean;
			isCompacting: boolean;
			autoCompaction: boolean;
			autoRetry: boolean;
			stats: SessionStats | null;
			projectProgress: ProjectProgress | null;
			projectProgressError: string | null;
			steeringMode: "all" | "one-at-a-time";
			followUpMode: "all" | "one-at-a-time";
		},
		ui: {
			statusLabel: string;
			modelDisplay: string;
			sessionDisplay: string;
			costDisplay: string;
			contextUsage: ReturnType<typeof getContextUsageDisplay>;
			totalTokens: number;
			hasStats: boolean;
			statRows: string;
			projectProgressHtml: string;
			nonce: string;
		},
	): string {
		const pendingBadge = info.pendingMessageCount > 0
			? ` <span style="opacity:0.5">+${info.pendingMessageCount}</span>`
			: "";

		return `
	<!-- Header card -->
	<div class="header">
		<div class="header-top">
			<div class="status-dot"></div>
			<span class="status-label">${ui.statusLabel}</span>
			<button type="button" class="inline-control header-model" data-command="switchModel" aria-label="Switch model: ${escapeHtml(ui.modelDisplay)}" title="${escapeHtml(info.modelName)}">${escapeHtml(ui.modelDisplay)}</button>
			${ui.costDisplay ? `<span class="header-cost">${ui.costDisplay}</span>` : ""}
		</div>
		<div class="header-sub">
			<button type="button" class="inline-control session-name" data-command="setSessionName" aria-label="Rename session: ${escapeHtml(ui.sessionDisplay)}" title="${escapeHtml(info.sessionId)}">${escapeHtml(ui.sessionDisplay)}</button>
			<span class="sep">/</span>
			<span>${info.messageCount} msg${pendingBadge}</span>
			<span class="sep">/</span>
			<button type="button" class="inline-control" data-command="cycleThinking" aria-label="Cycle thinking: ${escapeHtml(info.thinkingLevel === "off" ? "no think" : info.thinkingLevel)}" title="Cycle thinking level">${escapeHtml(info.thinkingLevel === "off" ? "no think" : info.thinkingLevel)}</button>
		</div>
		<div class="context-bar">
			${ui.contextUsage.percent !== null ? `
			<div class="context-track">
				<div class="context-fill" style="width:${ui.contextUsage.percent}%;background:${SIDEBAR_PROGRESS_COLOR}"></div>
			</div>
			` : ""}
			<div class="context-text">${escapeHtml(ui.contextUsage.text)}${ui.totalTokens ? ` / Session tokens: ${formatNum(ui.totalTokens)}` : ""}</div>
		</div>
	</div>

	${info.isStreaming ? `
	<div class="streaming">
		<span class="spinner"></span>
		<span>Agent is working...</span>
		<button class="streaming-abort" data-command="abort">Stop</button>
	</div>
	` : ""}

	${ui.projectProgressHtml}

	<!-- Workflow -->
	<div class="section" data-section="workflow">
		<button type="button" class="section-header" aria-expanded="true" aria-controls="section-workflow"><span class="chevron" aria-hidden="true">&#9660;</span> Workflow</button>
		<div id="section-workflow" class="section-body">
			<div class="actions">
				<button class="action-btn primary" data-command="autoMode">Auto</button>
				<button class="action-btn" data-command="nextUnit">Next</button>
				<button class="action-btn" data-command="quickTask">Quick</button>
				<button class="action-btn" data-command="capture">Capture</button>
			</div>
		</div>
	</div>

	${ui.hasStats ? `
	<!-- Stats -->
	<div class="section" data-section="stats">
		<button type="button" class="section-header" aria-expanded="true" aria-controls="section-stats"><span class="chevron" aria-hidden="true">&#9660;</span> Stats</button>
		<div id="section-stats" class="section-body">
			<div class="stats-grid">${ui.statRows}</div>
		</div>
	</div>
	` : ""}

	<!-- Actions -->
	<div class="section" data-section="actions">
		<button type="button" class="section-header" aria-expanded="true" aria-controls="section-actions"><span class="chevron" aria-hidden="true">&#9660;</span> Actions</button>
		<div id="section-actions" class="section-body">
			<div class="actions three-col">
				<button class="action-btn" data-command="newSession">New</button>
				<button class="action-btn" data-command="compact">Compact</button>
				<button class="action-btn" data-command="copyLastResponse">Copy</button>
				<button class="action-btn" data-command="status">Status</button>
				<button class="action-btn" data-command="fixProblemsInFile">Fix Errs</button>
				<button class="action-btn" data-command="showHistory">History</button>
			</div>
			<div style="margin-top:6px">
				<button class="action-btn danger full" data-command="stop">Stop Agent</button>
			</div>
		</div>
	</div>

	<!-- Settings (collapsed by default) -->
	<div class="section collapsed" data-section="settings">
		<button type="button" class="section-header" aria-expanded="false" aria-controls="section-settings"><span class="chevron" aria-hidden="true">&#9660;</span> Settings</button>
		<div id="section-settings" class="section-body">
			<div class="toggle-row">
				<span class="toggle-label">Auto-compact</span>
				<button type="button" class="toggle-pill ${info.autoCompaction ? "on" : "off"}" data-command="toggleAutoCompaction" aria-label="Auto-compact" aria-pressed="${info.autoCompaction ? "true" : "false"}">${info.autoCompaction ? "on" : "off"}</button>
			</div>
			<div class="toggle-row">
				<span class="toggle-label">Auto-retry</span>
				<button type="button" class="toggle-pill ${info.autoRetry ? "on" : "off"}" data-command="toggleAutoRetry" aria-label="Auto-retry" aria-pressed="${info.autoRetry ? "true" : "false"}">${info.autoRetry ? "on" : "off"}</button>
			</div>
			<div class="toggle-row">
				<span class="toggle-label">Steering</span>
				<button type="button" class="toggle-pill ${info.steeringMode === "one-at-a-time" ? "on" : "off"}" data-command="toggleSteeringMode" aria-label="Steering: ${info.steeringMode === "one-at-a-time" ? "1-at-a-time" : "all"}">${info.steeringMode === "one-at-a-time" ? "1-at-a-time" : "all"}</button>
			</div>
			<div class="toggle-row">
				<span class="toggle-label">Follow-up</span>
				<button type="button" class="toggle-pill ${info.followUpMode === "one-at-a-time" ? "on" : "off"}" data-command="toggleFollowUpMode" aria-label="Follow-up: ${info.followUpMode === "one-at-a-time" ? "1-at-a-time" : "all"}">${info.followUpMode === "one-at-a-time" ? "1-at-a-time" : "all"}</button>
			</div>
			<div class="toggle-row">
				<span class="toggle-label">Approval</span>
				<button type="button" class="toggle-pill on" data-command="selectApprovalMode" aria-label="Change approval mode">change</button>
			</div>
		</div>
	</div>`;
	}

	private getProjectProgressHtml(
		progress: ProjectProgress | null,
		errorMessage: string | null,
	): string {
		let body = "<div class=\"progress-empty\">No project progress available.</div>";
		if (errorMessage) {
			const isUnsupported = errorMessage.startsWith("Unknown command:");
			body = `<div class="progress-empty">${isUnsupported ? "Unsupported GSD runtime." : "Project progress unavailable."}</div>`;
		} else if (progress) {
			const current = progress.activeTask?.title
				?? progress.activeSlice?.title
				?? progress.activeMilestone?.title
				?? "No active work";
			const counts = `${progress.tasks.done}/${progress.tasks.total} tasks done / ${progress.slices.done}/${progress.slices.total} slices done`;
			// Honest provenance (issue #2668): a projection-fallback read must not
			// display identically to a DB-authoritative one.
			const provenanceLabel = classifyProgressProvenance(progress) === "projection"
				? ` · projection (not DB-authoritative)`
				: "";
			body = `
			<div class="progress-current">
				<span class="progress-title">${escapeHtml(current)}</span>
				<span class="progress-meta">${escapeHtml(progress.phase)} / ${escapeHtml(counts)}${provenanceLabel}</span>
				${progress.nextAction ? `<span class="progress-next">Next: ${escapeHtml(progress.nextAction)}</span>` : ""}
			</div>`;
						body += `<div class="progress-tree">${(progress.milestoneDetails ?? []).map((milestone) => `
						<div class="progress-milestone"><span class="progress-status">${escapeHtml(milestone.status)}</span> <strong>${escapeHtml(milestone.id)} ${escapeHtml(milestone.title)}</strong>${milestone.truncated ? " ..." : ""}</div>
						${milestone.slices.map((slice) => `
						<div class="progress-slice"><span class="progress-status">${escapeHtml(slice.status)}</span> ${escapeHtml(slice.id)} ${escapeHtml(slice.title)}${slice.truncated ? " ..." : ""}</div>
						${slice.tasks.map((task) => `<div class="progress-task"><span class="progress-status">${escapeHtml(task.status)}</span> ${escapeHtml(task.id)} ${escapeHtml(task.title)}</div>`).join("")}
						`).join("")}
						`).join("")}${progress.milestoneDetailsTruncated ? "<div class=\"progress-empty\">More milestones available.</div>" : ""}${progress.milestoneDetailsTasksTruncated ? "<div class=\"progress-empty\">More tasks available.</div>" : ""}</div>`;
		}

		return `
	<div class="section collapsed" data-section="project-progress">
		<button type="button" class="section-header" aria-expanded="false" aria-controls="section-project-progress"><span class="chevron" aria-hidden="true">&#9660;</span> Project Progress</button>
		<div id="section-project-progress" class="section-body">
			${body}
			<button class="action-btn" data-command="refreshProgress" style="margin-top:6px;width:100%">Refresh</button>
		</div>
	</div>`;
	}
}

function escapeHtml(text: string): string {
	return text
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

function formatNum(n: number): string {
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
	if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
	return String(n);
}

function getNonce(): string {
	const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
	let nonce = "";
	for (let i = 0; i < 32; i++) {
		nonce += chars.charAt(Math.floor(Math.random() * chars.length));
	}
	return nonce;
}
