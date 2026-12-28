// Project/App: gsd-pi
// File Purpose: Collapsible GSD auto-mode status widget above the editor (Grok-style minimal chrome).

import { alignRight, type Component, padRight, truncateToWidth, visibleWidth } from "@gsd/pi-tui";
import { theme } from "@gsd/pi-coding-agent/theme/theme.js";
import type { AdaptiveLayoutState } from "./adaptive-layout.js";
import type { GsdProgressState } from "./gsd-progress-state.js";
import { resolveTuiMode } from "../tui-mode.js";
import { badge, formatStepProgress, layoutMinimalFooter, styledActivitySpinner } from "./transcript-design.js";

export interface GsdStatusWidgetState extends AdaptiveLayoutState {
	/**
	 * `undefined` — not yet toggled, use widgetMode default.
	 * `true`  — user explicitly expanded (overrides widgetMode: "min").
	 * `false` — user explicitly collapsed (overrides widgetMode: "full").
	 */
	manuallyExpanded: boolean | undefined;
	gsdProgress?: GsdProgressState;
	/** True while the agent turn is in flight (model thinking, tools, etc.). */
	isStreaming?: boolean;
}

function padLine(line: string, width: number): string {
	return padRight(truncateToWidth(line, width, "…"), width);
}

function basename(cwd: string): string {
	const trimmed = cwd.replace(/[\\/]+$/, "");
	if (!trimmed) return cwd.includes("\\") ? "\\" : "/";
	const slash = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
	return slash === -1 ? trimmed : trimmed.slice(slash + 1);
}

function isWidgetActive(state: GsdStatusWidgetState, width: number): boolean {
	if (state.gsdProgress) return true;
	if (state.lastError) return true;
	if ((state.activeToolCount ?? 0) > 0) return true;
	if (state.gsdPhase) return true;
	if (state.override !== "auto" && state.override !== "chat") return true;
	const mode = resolveTuiMode({
		terminalWidth: width,
		override: state.override,
		gsdPhase: state.gsdPhase,
		activeToolCount: state.activeToolCount,
		hasBlockingError: !!state.lastError,
	});
	return mode !== "chat";
}

export function isGsdStatusWidgetVisible(state: GsdStatusWidgetState, width: number): boolean {
	return isWidgetActive(state, width);
}

function gsdAutoBadge(isStreaming: boolean): string {
	if (isStreaming) {
		return `${styledActivitySpinner("accent")} ${theme.fg("accent", theme.bold("GSD AUTO"))}`;
	}
	return badge("● GSD AUTO", "accent");
}

/** A blocking error must be identifiable even with terminal colors removed. */
function blockedStatus(state: GsdStatusWidgetState): string | undefined {
	return state.lastError ? theme.fg("error", theme.bold("blocked")) : undefined;
}

function toolStatus(count: number): string {
	return theme.fg(count > 0 ? "toolRunning" : "toolMuted", count > 0 ? `${count} running` : "idle");
}

/** Compact tier initials for constrained widths (#2395): light/standard/heavy → L/S/H. */
const COMPACT_TIER_INITIALS: Record<NonNullable<GsdProgressState["dynamicRoutingTier"]>, string> = {
	light: "L",
	standard: "S",
	heavy: "H",
};

/**
 * Model segment for the head-right, annotated with the dynamic-routing tier
 * to match the historical attribution label `(dynamic/<tier>)` (#2208, #2395).
 * `tierStyle` degrades atomically at constrained widths — full annotation,
 * compact `(dyn/<initial>)`, then none — so the label is either complete or
 * absent, never cut in half by the trailing truncation.
 */
function modelSegment(
	progress: GsdProgressState,
	tierStyle: "full" | "compact" | "none",
): string | undefined {
	if (!progress.model) return undefined;
	const tier = progress.dynamicRoutingTier;
	if (!tier || tierStyle === "none") return progress.model;
	return tierStyle === "compact"
		? `${progress.model} (dyn/${COMPACT_TIER_INITIALS[tier]})`
		: `${progress.model} (dynamic/${tier})`;
}

function renderProgressHeadRight(progress: GsdProgressState, budget: number, available: number): string {
	const sep = theme.fg("dim", " · ");
	const join = (...parts: (string | undefined)[]) => parts.filter(Boolean).join(sep);
	const dim = (text?: string) => text && theme.fg("dim", text);
	const { taskProgress, sliceProgress } = progress;
	const tasks = taskProgress && taskProgress.total > 0
		? formatStepProgress("tasks", taskProgress.done, taskProgress.total, { mode: "position", countColor: "accent" })
		: undefined;
	const slices = tasks && sliceProgress && sliceProgress.total > 0
		? formatStepProgress("slices", sliceProgress.done, sliceProgress.total, { mode: "completed" })
		: undefined;
	const steps = join(slices, tasks);
	const elapsed = dim(progress.elapsed);
	const eta = dim(progress.eta);
	const unit = tasks && progress.unitLabel ? theme.fg("text", progress.unitLabel) : undefined;
	const labels = tasks ? [progress.sliceLabel, progress.taskLabel] : [];
	const details = join(elapsed, eta, steps);
	const full = join(dim(modelSegment(progress, "full")), details, ...labels.map(dim), unit);
	if (visibleWidth(full) <= budget) return full;

	// When constrained, remove duplicate IDs and degrade whole segments, never part of a label.
	const path = progress.unitLabel?.split("/") ?? [];
	const ids = labels.filter((id) => id && !path.includes(id)).map(dim);
	const withIds = join(details, ...ids, unit);
	if (progress.model) {
		const styles = progress.dynamicRoutingTier ? ["full", "compact", "none"] as const : ["none"] as const;
		for (const style of styles) {
			const right = join(dim(modelSegment(progress, style)), withIds);
			if (visibleWidth(right) <= budget) return right;
		}
	}
	for (const right of [withIds, join(details, unit), details, join(elapsed, steps)]) {
		if (visibleWidth(right) <= budget) return right;
	}

	// Keep up to 12 cells for the phase before dropping the slice or the task dots.
	const narrowBudget = Math.max(budget, available - 12);
	if (visibleWidth(steps) <= narrowBudget) return steps;
	if (!tasks || !taskProgress) return "";
	if (visibleWidth(tasks) <= narrowBudget) return tasks;
	const count = `${taskProgress.done}/${taskProgress.total}`;
	return visibleWidth(count) < available ? theme.fg("accent", count) : "";
}

function renderProgressDrivenStrip(state: GsdStatusWidgetState, width: number): string[] {
	const progress = state.gsdProgress!;
	const autoExpand = !!state.lastError;
	// Errors always force expansion so the user can read them.
	// When the user has explicitly set expansion via ctrl+shift+d, honour it.
	// Otherwise fall back to the widgetMode preference from GSD settings.
	const defaultExpanded = progress.widgetMode !== "min";
	const expanded =
		autoExpand ||
		(state.manuallyExpanded !== undefined ? state.manuallyExpanded : defaultExpanded);

	const phase = progress.phase || state.gsdPhase || "Ready";
	const modeTag =
		progress.modeTag === "NEXT" ? theme.fg("success", progress.modeTag) : undefined;
	// Put the blocker before optional progress context so narrow terminals retain the status.
	const prefix = [blockedStatus(state), gsdAutoBadge(!!state.isStreaming), modeTag].filter(Boolean).join(" ");
	// Account for a space on either side of the title. Short phases need no extra reservation.
	const available = width - visibleWidth(prefix) - 2;
	const phaseWidth = visibleWidth(phase);
	const preferred = Math.min(phaseWidth, Math.max(24, Math.floor(width * 0.4)));
	const headRight = renderProgressHeadRight(progress, available - preferred, available);
	const titleWidth = headRight ? available - visibleWidth(headRight) : available + 1;
	const headLeft = `${prefix} ${theme.fg("text", truncateToWidth(phase, titleWidth, "…"))}`;
	const headLine = padLine(alignRight(headLeft, headRight, width), width);

	if (!expanded) {
		return [headLine];
	}

	const lines = [headLine];

	// "small" mode: compact — task progress only, no health summary or workflow details.
	// "full" mode (or unspecified): full detail with health summary, task progress, and workflow line.
	const isSmall = progress.widgetMode === "small";

	// Render the row even without a summary (#2333): a health-signal flip must not
	// change the widget height, or the bottom-anchored viewport jumps.
	if (!isSmall) {
		lines.push(
			progress.healthSummary
				? padLine(theme.fg("muted", truncateToWidth(progress.healthSummary, width, "…")), width)
				: padLine("", width),
		);
	}

	if (!isSmall) {
		const toolCount = state.activeToolCount ?? 0;
		const workflowSegments = [
			theme.fg("dim", "tools ") +
				toolStatus(toolCount),
			theme.fg("dim", "path ") + theme.fg("text", truncateToWidth(progress.path ?? basename(state.cwd), width - 20, "…")),
			theme.fg("dim", "ctrl+shift+d collapse"),
		];
		lines.push(padLine(workflowSegments.join(theme.fg("dim", " │ ")), width));
	}

	return lines;
}

export class GsdStatusWidget implements Component {
	constructor(private readonly getState: () => GsdStatusWidgetState) {}

	invalidate(): void {}

	render(width: number): string[] {
		const state = this.getState();
		if (!isWidgetActive(state, width)) {
			return [];
		}

		if (state.gsdProgress) {
			return renderProgressDrivenStrip(state, width);
		}

		const expanded = state.manuallyExpanded ?? false;
		const phase = state.gsdPhase ?? (state.lastError ? "Recovery" : "Ready");
		const tools = toolStatus(state.activeToolCount ?? 0);
		const blockedTag = blockedStatus(state);

		if (!expanded) {
			const phaseText = theme.fg("text", truncateToWidth(phase, Math.max(12, width - 28), "…"));
			const toolsText = tools;
			const line = layoutMinimalFooter(
				[blockedTag, gsdAutoBadge(!!state.isStreaming), phaseText, toolsText].filter(
					(segment): segment is string => !!segment,
				),
				width,
			);
			return [padLine(line, width)];
		}

		const headLeft = `${gsdAutoBadge(!!state.isStreaming)} ${theme.fg("accent", truncateToWidth(phase, Math.max(12, width - 20), "…"))}`;
		const headRight = blockedTag ?? tools;

		const progressSegments = [
			tools,
			blockedTag ?? theme.fg("dim", "path ") + theme.fg("text", basename(state.cwd)),
			theme.fg("dim", "ctrl+shift+d collapse"),
		];
		const progressLine = layoutMinimalFooter(progressSegments, width);

		const hint = state.lastError
			? theme.fg("text", "see error above · retry when ready")
			: theme.fg("muted", "watch live output below");

		return [
			padLine(alignRight(headLeft, headRight, width), width),
			padLine(progressLine, width),
			padLine(hint, width),
		];
	}
}

export function gsdStatusCollapsedLine(state: GsdStatusWidgetState, width: number): string | undefined {
	if (!isWidgetActive(state, width)) return undefined;
	const phase = state.gsdProgress?.phase ?? state.gsdPhase ?? "Ready";
	return truncateToWidth(`● GSD AUTO · ${phase}`, Math.max(12, width), "…");
}
