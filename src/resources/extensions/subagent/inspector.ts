// Read-only, bounded current-session subagent inspection.
// No run-store scan: historical records do not carry a session owner.
import type { ExtensionContext, Theme } from "@gsd/pi-coding-agent";
import { Key, matchesKey, truncateToWidth, wrapTextWithAnsi } from "@gsd/pi-tui";
import { sanitizeExecDisplayText } from "../gsd/tools/exec-tool-renderer.js";

const MAX_RUNS = 8;
const MAX_CHILDREN = 32;
const MAX_ACTIVITY = 20;
const MAX_ACTIVITY_CHARS = 2048;

export interface InspectorChild {
	index: number;
	agent: string;
	trackingName?: string;
	task: string;
	status: "pending" | "running" | "succeeded" | "failed" | "interrupted" | "not completed";
	model?: string;
	cost?: number;
	activity: string[];
	diagnostic?: string;
}

export interface InspectorRun {
	id: string;
	mode: "single" | "parallel" | "chain";
	children: InspectorChild[];
	omittedChildren: number;
	completed: boolean;
}

function safeText(value: string, limit: number): string {
	const clipped = value.slice(0, limit);
	return sanitizeExecDisplayText(clipped).replace(/\t/g, "    ") + (value.length > limit ? "\n… [preview truncated]" : "");
}

/** Metadata is rendered as one header row, unlike the multiline task/body. */
function safeLabel(value: string, limit: number): string {
	return sanitizeExecDisplayText(value.slice(0, limit)).replace(/\s+/g, " ").trim() + (value.length > limit ? "…" : "");
}

function boundedChild(child: InspectorChild): InspectorChild {
	return {
		index: child.index,
		agent: safeLabel(child.agent, 128),
		trackingName: child.trackingName === undefined ? undefined : safeLabel(child.trackingName, 128),
		task: safeText(child.task, 8192),
		status: child.status,
		model: child.model === undefined ? undefined : safeLabel(child.model, 128),
		cost: typeof child.cost === "number" && Number.isFinite(child.cost) && child.cost >= 0 ? child.cost : undefined,
		activity: child.activity.slice(-MAX_ACTIVITY).map((text) => safeText(text, MAX_ACTIVITY_CHARS)),
		diagnostic: child.diagnostic === undefined ? undefined : safeText(child.diagnostic, 2048),
	};
}

/** Bounded, process-local observations; never a durable or live-PID authority. */
export class SubagentInspectorStore {
	private runs = new Map<string, { owner: string; run: InspectorRun }>();

	remember(owner: string | undefined, id: string, mode: InspectorRun["mode"], children: InspectorChild[]): void {
		if (!owner || children.length === 0 || this.runs.has(id)) return;
		this.runs.set(id, { owner, run: { id, mode, children: children.slice(0, MAX_CHILDREN).map(boundedChild), omittedChildren: Math.max(0, children.length - MAX_CHILDREN), completed: false } });
		while (this.runs.size > MAX_RUNS) this.runs.delete(this.runs.keys().next().value!);
	}

	has(owner: string | undefined, id: string): boolean {
		const entry = this.runs.get(id);
		return Boolean(owner && entry && entry.owner === owner && !entry.run.completed);
	}

	update(owner: string | undefined, id: string, children: InspectorChild[], completed: boolean): void {
		const entry = this.runs.get(id);
		if (!entry || !this.has(owner, id)) return;
		for (const child of children) {
			const index = entry.run.children.findIndex((previous) => previous.index === child.index);
			if (index !== -1) entry.run.children[index] = boundedChild(child);
		}
		if (completed) {
			entry.run.completed = true;
			entry.run.children = entry.run.children.map((child) =>
				child.status === "pending" || child.status === "running" ? { ...child, status: "not completed" } : child,
			);
		}
	}

	list(owner: string | undefined): InspectorRun[] {
		if (!owner) return [];
		return [...this.runs.values()].reverse()
			.filter((entry) => entry.owner === owner)
			.map(({ run }) => ({ ...run, children: run.children.map((child) => ({ ...child, activity: [...child.activity] })) }));
	}

	clear(): void {
		this.runs.clear();
	}
}

export class SubagentInspectorOverlay {
	private selectedRunId: string | undefined;
	private selectedChildIndex: number | undefined;
	private scroll = 0;
	private totalRows = 0;
	private visibleRows = 1;
	private disposed = false;
	private refreshTimer: ReturnType<typeof setInterval>;
	private tui: { requestRender(): void; terminal?: { rows: number } };
	private theme: Pick<Theme, "fg">;
	private read: () => InspectorRun[];
	private close: () => void;

	constructor(
		tui: { requestRender(): void; terminal?: { rows: number } },
		theme: Pick<Theme, "fg">,
		read: () => InspectorRun[],
		close: () => void,
	) {
		this.tui = tui;
		this.theme = theme;
		this.read = read;
		this.close = close;
		this.refreshTimer = setInterval(() => {
			if (!this.disposed) this.tui.requestRender();
		}, 500);
		this.refreshTimer.unref?.();
	}

	private selection() {
		const runs = this.read();
		const run = runs.find((item) => item.id === this.selectedRunId) ?? runs[0];
		if (run?.id !== this.selectedRunId) {
			this.selectedRunId = run?.id;
			this.selectedChildIndex = undefined;
			this.scroll = 0;
		}
		const child = run?.children.find((item) => item.index === this.selectedChildIndex) ?? run?.children[0];
		if (child?.index !== this.selectedChildIndex) {
			this.selectedChildIndex = child?.index;
			this.scroll = 0;
		}
		return { runs, run, child };
	}

	handleInput(data: string): void {
		if (this.disposed) return;
		if (matchesKey(data, Key.escape)) {
			this.dispose();
			this.close();
			return;
		}
		const { runs, run, child } = this.selection();
		if (!run || !child) return;
		if (matchesKey(data, Key.left) || matchesKey(data, Key.right)) {
			const delta = matchesKey(data, Key.left) ? -1 : 1;
			const index = Math.min(runs.length - 1, Math.max(0, runs.findIndex((item) => item.id === run.id) + delta));
			const next = runs[index]!;
			if (next.id !== run.id) {
				this.selectedRunId = next.id;
				this.selectedChildIndex = undefined;
				this.scroll = 0;
			}
		} else if (matchesKey(data, Key.up) || matchesKey(data, Key.down)) {
			const delta = matchesKey(data, Key.up) ? -1 : 1;
			const index = Math.min(run.children.length - 1, Math.max(0, run.children.findIndex((item) => item.index === child.index) + delta));
			const next = run.children[index]!;
			if (next.index !== child.index) {
				this.selectedChildIndex = next.index;
				this.scroll = 0;
			}
		} else if (matchesKey(data, Key.pageUp) || matchesKey(data, Key.pageDown)) {
			this.scroll += matchesKey(data, Key.pageUp) ? -this.visibleRows : this.visibleRows;
			this.scroll = Math.max(0, Math.min(this.scroll, Math.max(0, this.totalRows - this.visibleRows)));
		} else {
			return; // Inspector never forwards or executes input.
		}
		this.tui.requestRender();
	}

	render(width: number): string[] {
		width = Math.max(1, width);
		const { runs, run, child } = this.selection();
		const heading = this.theme.fg("accent", "Subagent inspector · current session");
		// Match the enclosing 80%-height overlay rather than relying on its
		// clipping to hide surplus component rows (including the close footer).
		const maxRows = Math.max(1, Math.floor((this.tui.terminal?.rows ?? 24) * 0.8));
		if (!run || !child) {
			return [...[heading, "No current-session run observations available."].slice(0, maxRows - 1), "Esc close"]
				.map((line) => truncateToWidth(line, width));
		}
		const runIndex = runs.findIndex((item) => item.id === run.id) + 1;
		const childIndex = run.children.findIndex((item) => item.index === child.index) + 1;
		const label = child.trackingName ? `${child.trackingName} / ${child.agent}` : child.agent;
		const header = [
			heading,
			`Run ${runIndex}/${runs.length} · ${run.id.slice(0, 8)} · ${run.mode} · ${run.completed ? "completed" : "in progress"}`,
			`Child ${childIndex}/${run.children.length}${run.omittedChildren ? ` (+${run.omittedChildren} not shown)` : ""} · ${label} · ${child.status}`,
		];
		if (child.model || child.cost !== undefined) header.push(
			[child.model && `model: ${child.model}`, child.cost !== undefined && `reported usage: $${child.cost.toFixed(4)}`].filter(Boolean).join(" · "),
		);
		const body = [
			"Task", child.task,
			"", "Latest observed activity (bounded; not a full transcript)",
			...(child.activity.length ? child.activity : ["No activity observed yet."]),
			...(child.diagnostic ? ["", "Diagnostic", child.diagnostic] : []),
		].flatMap((line) => wrapTextWithAnsi(line, width));
		this.totalRows = body.length;
		if (maxRows === 1) return [truncateToWidth("Esc close", width)];
		const compact = maxRows < header.length + 7;
		const visibleHeader = compact ? header.slice(0, Math.max(0, maxRows - 3)) : header;
		const footerRows = compact ? Math.min(2, maxRows - visibleHeader.length - 1) : 3;
		const separators = compact ? [] : [""];
		this.visibleRows = Math.max(1, maxRows - visibleHeader.length - footerRows - separators.length * 2);
		this.scroll = Math.max(0, Math.min(this.scroll, Math.max(0, this.totalRows - this.visibleRows)));
		const visible = body.slice(this.scroll, this.scroll + this.visibleRows);
		const rowLabel = `Rows ${this.scroll + 1}–${Math.min(this.totalRows, this.scroll + visible.length)}/${this.totalRows}`;
		const footer = compact
			? [...(footerRows > 1 ? ["←/→ run · ↑/↓ child · PgUp/PgDn scroll"] : []), `Esc close · ${rowLabel}`]
			: [rowLabel, "←/→ run · ↑/↓ child", "PgUp/PgDn scroll · Esc close"];
		return [...visibleHeader, ...separators, ...visible, ...separators, ...footer.map((line) => this.theme.fg("muted", line))]
			.map((line) => truncateToWidth(line, width));
	}

	invalidate(): void { /* render reads the current immutable snapshot */ }

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		clearInterval(this.refreshTimer);
	}
}

export async function showSubagentInspector(ctx: ExtensionContext, store: SubagentInspectorStore): Promise<void> {
	// Interactive bindings can currently report mode "print". The bound
	// physical terminal capability, not a mode label or hasUI alone, proves
	// this is the local keyboard-owning UI rather than RPC or a fake PTY.
	if (!ctx.hasUI || ctx.isLocalInteractiveDesktop !== true) {
		ctx.ui.notify("Subagent inspection requires the interactive terminal UI.", "info");
		return;
	}
	let owner: string | undefined;
	try { owner = ctx.sessionManager.getSessionId(); } catch { /* Stale runtime. */ }
	if (!owner || store.list(owner).length === 0) {
		ctx.ui.notify("No current-session run observations available.", "info");
		return;
	}
	const read = () => {
		try {
			return ctx.sessionManager.getSessionId() === owner ? store.list(owner) : [];
		} catch { return []; }
	};
	await ctx.ui.custom<void>(
		(tui, theme, _kb, done) => new SubagentInspectorOverlay(tui, theme, read, () => done()),
		{ overlay: true, overlayOptions: { width: "85%", maxHeight: "80%", anchor: "center" } },
	);
}
