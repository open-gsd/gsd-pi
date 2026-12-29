// Project/App: gsd-pi
// File Purpose: Tests for the collapsible GSD status widget.

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import stripAnsi from "strip-ansi";

import { visibleWidth } from "@gsd/pi-tui";
import type { GsdProgressState } from "./gsd-progress-state.js";
import { initTheme, setThemeInstance, Theme, theme, type ThemeColor, type ThemeBg } from "@gsd/pi-coding-agent/theme/theme.js";
import { THEME_TOKENS } from "@gsd/pi-coding-agent/theme/theme-tokens.js";
import { GsdStatusWidget } from "./gsd-status-widget.js";

initTheme("dark", false);

describe("GsdStatusWidget", () => {
	test("renders nothing when idle in auto chat mode", () => {
		const widget = new GsdStatusWidget(() => ({
			override: "auto",
			activeToolCount: 0,
			cwd: "/tmp/project",
			manuallyExpanded: false,
		}));
		assert.deepEqual(widget.render(100), []);
	});

	test("renders a single collapsed line during workflow", () => {
		const widget = new GsdStatusWidget(() => ({
			override: "auto",
			activeToolCount: 1,
			gsdPhase: "Executing T03 renderer polish",
			cwd: "/tmp/project",
			manuallyExpanded: false,
		}));
		const plain = widget.render(100).map((line) => stripAnsi(line)).join("\n");
		assert.match(plain, /GSD AUTO/);
		assert.match(plain, /Executing T03/);
		assert.match(plain, /1 running/);
		assert.doesNotMatch(plain, /╭/);
	});

	test("shows compact blocked indicator on error without repeating the message", () => {
		const widget = new GsdStatusWidget(() => ({
			override: "auto",
			activeToolCount: 0,
			lastError: "Recovery signal",
			cwd: "/tmp/project",
			manuallyExpanded: false,
		}));
		const plain = widget.render(100).map((line) => stripAnsi(line)).join("\n");
		assert.match(plain, /Recovery/);
		assert.match(plain, /blocked/);
		assert.doesNotMatch(plain, /Recovery signal/);
	});

	test("shows animated badge while the agent turn is streaming", () => {
		const widget = new GsdStatusWidget(() => ({
			override: "auto",
			activeToolCount: 0,
			cwd: "/tmp/project",
			manuallyExpanded: false,
			isStreaming: true,
			gsdProgress: {
				phase: "Executing T03 renderer polish",
				modeTag: "AUTO",
				elapsed: "1m 02s",
				widgetMode: "small",
			},
		}));
		const plain = widget.render(100).map((line) => stripAnsi(line)).join("\n");
		assert.match(plain, /GSD AUTO/);
		assert.match(plain, /Executing T03/);
		assert.doesNotMatch(plain, /● GSD AUTO/);
	});

	test("renders progress-driven strip lines when gsdProgress is set", () => {
		const widget = new GsdStatusWidget(() => ({
			override: "auto",
			activeToolCount: 1,
			cwd: "/tmp/project",
			manuallyExpanded: true,
			gsdProgress: {
				phase: "Executing T03 renderer polish",
				modeTag: "AUTO",
				taskProgress: { done: 8, total: 14 },
				sliceLabel: "S02",
				taskLabel: "T03",
				unitLabel: "M001/S02/T03",
				elapsed: "14m",
				eta: "~6m left",
				path: "/tmp/project",
				widgetMode: "small",
			},
		}));
		const plain = widget.render(120).map((line) => stripAnsi(line)).join("\n");
		assert.match(plain, /tasks .* 8\/14/);
		assert.match(plain, /●/);
		assert.match(plain, /○/);
		assert.doesNotMatch(plain, /█/);
		assert.match(plain, /14m/);
		assert.doesNotMatch(plain, /╭/);
	});

	test("renders slice and task step dots when sliceProgress is set", () => {
		const widget = new GsdStatusWidget(() => ({
			override: "auto",
			activeToolCount: 0,
			cwd: "/tmp/project",
			manuallyExpanded: true,
			gsdProgress: {
				phase: "running UAT S01",
				modeTag: "AUTO",
				sliceProgress: { done: 2, total: 6 },
				taskProgress: { done: 3, total: 3 },
				sliceLabel: "S01",
				elapsed: "6m 12s",
				widgetMode: "small",
			},
		}));
		const lines = widget.render(120).map((line) => stripAnsi(line));
		const plain = lines.join("\n");
		assert.match(plain, /slices .* 2\/6/);
		assert.match(plain, /tasks .* 3\/3/);
		assert.doesNotMatch(plain, /█/);
		const head = lines[0] ?? "";
		assert.ok(head.trimEnd().endsWith("S01"), "slice/task progress should sit on the far right of the header line");
	});

	test("renders the dispatched model ahead of timing in the head line", () => {
		const widget = new GsdStatusWidget(() => ({
			override: "auto",
			activeToolCount: 1,
			cwd: "/tmp/project",
			manuallyExpanded: false,
			gsdProgress: {
				phase: "Executing T03 renderer polish",
				modeTag: "AUTO",
				elapsed: "14m",
				eta: "~6m left",
				model: "openai/gpt-5.3-codex",
				widgetMode: "small",
			},
		}));
		const lines = widget.render(120).map((line) => stripAnsi(line));
		const plain = lines.join("\n");
		assert.match(plain, /openai\/gpt-5\.3-codex/);
		const head = lines[0] ?? "";
		const modelIdx = head.indexOf("openai/gpt-5.3-codex");
		const elapsedIdx = head.indexOf("14m");
		assert.ok(modelIdx !== -1 && elapsedIdx !== -1 && modelIdx < elapsedIdx, "model segment should precede timing segments");
		assert.match(head, /openai\/gpt-5\.3-codex · 14m · ~6m left/);
	});

	test("keeps the same height with and without healthSummary when expanded (#2333)", () => {
		const baseState = {
			override: "auto",
			activeToolCount: 0,
			cwd: "/tmp/project",
			manuallyExpanded: true,
			gsdProgress: {
				phase: "Executing T03 renderer polish",
				modeTag: "AUTO" as const,
				widgetMode: "full" as const,
			},
		};
		const withHealth = new GsdStatusWidget(() => ({
			...baseState,
			gsdProgress: { ...baseState.gsdProgress, healthSummary: "Health: all checks passing" },
		}));
		const withoutHealth = new GsdStatusWidget(() => ({ ...baseState }));

		const withLines = withHealth.render(120).map((line) => stripAnsi(line));
		const withoutLines = withoutHealth.render(120).map((line) => stripAnsi(line));

		assert.equal(withLines.length, withoutLines.length, "healthSummary flip must not change widget height");
		assert.match(withLines.join("\n"), /Health: all checks passing/);
		// The placeholder row is visually blank — no invented text.
		assert.equal((withoutLines[1] ?? "").trim(), "");
		assert.match(withoutLines.join("\n"), /ctrl\+shift\+d/, "workflow line still renders after the blank row");
	});

	test("small mode stays single-line regardless of healthSummary", () => {
		const widget = new GsdStatusWidget(() => ({
			override: "auto",
			activeToolCount: 0,
			cwd: "/tmp/project",
			manuallyExpanded: true,
			gsdProgress: {
				phase: "Executing T03 renderer polish",
				modeTag: "AUTO" as const,
				healthSummary: "Health: all checks passing",
				widgetMode: "small",
			},
		}));
		const plain = widget.render(120).map((line) => stripAnsi(line)).join("\n");
		assert.doesNotMatch(plain, /Health: all checks passing/);
		assert.equal(widget.render(120).length, 1);
	});

	test("head line has no model segment artifacts when none is dispatched", () => {
		const widget = new GsdStatusWidget(() => ({
			override: "auto",
			activeToolCount: 1,
			cwd: "/tmp/project",
			manuallyExpanded: false,
			gsdProgress: {
				phase: "Executing T03 renderer polish",
				modeTag: "AUTO",
				elapsed: "14m",
				eta: "~6m left",
				widgetMode: "small",
			},
		}));
		const plain = widget.render(120).map((line) => stripAnsi(line)).join("\n");
		assert.match(plain, /14m · ~6m left/);
		assert.doesNotMatch(plain, /·\s*·/, "no empty separator artifacts from a missing model");
		assert.doesNotMatch(plain, /·\s*14m/, "head-right should not start with an empty model segment");
	});

	test("annotates the dispatched model with the dynamic-routing tier (#2395)", () => {
		for (const dynamicRoutingTier of ["light", "standard", "heavy"] as const) {
			const widget = new GsdStatusWidget(() => ({
				override: "auto",
				activeToolCount: 1,
				cwd: "/tmp/project",
				manuallyExpanded: false,
				gsdProgress: {
					phase: "EXECUTE T03",
					modeTag: "AUTO",
					elapsed: "1m18s",
					model: "github-copilot/gpt-5.6-sol",
					dynamicRoutingTier,
					widgetMode: "small",
				},
			}));
			const head = stripAnsi(widget.render(120)[0] ?? "");
			assert.match(
				head,
				new RegExp(`github-copilot/gpt-5\\.6-sol \\(dynamic/${dynamicRoutingTier}\\)`),
				`tier ${dynamicRoutingTier} should render with the historical attribution label`,
			);
			assert.match(head, /\(dynamic\/[a-z]+\) · 1m18s/, "annotation precedes timing segments");
		}
	});

	test("omits the tier annotation when dynamicRoutingTier is undefined", () => {
		const widget = new GsdStatusWidget(() => ({
			override: "auto",
			activeToolCount: 1,
			cwd: "/tmp/project",
			manuallyExpanded: false,
			gsdProgress: {
				phase: "EXECUTE T03",
				modeTag: "AUTO",
				elapsed: "14m",
				model: "github-copilot/gpt-5.6-sol",
				widgetMode: "small",
			},
		}));
		const plain = widget.render(120).map((line) => stripAnsi(line)).join("\n");
		assert.match(plain, /github-copilot\/gpt-5\.6-sol · 14m/);
		assert.doesNotMatch(plain, /dynamic|dyn\//, "no tier annotation without a classification");
		assert.doesNotMatch(plain, /·\s*·/, "no dangling separator artifacts");
	});

	test("does not render a bare tier annotation without a model", () => {
		const widget = new GsdStatusWidget(() => ({
			override: "auto",
			activeToolCount: 1,
			cwd: "/tmp/project",
			manuallyExpanded: false,
			gsdProgress: {
				phase: "EXECUTE T03",
				modeTag: "AUTO",
				elapsed: "14m",
				dynamicRoutingTier: "heavy",
				widgetMode: "small",
			},
		}));
		const plain = widget.render(120).map((line) => stripAnsi(line)).join("\n");
		assert.doesNotMatch(plain, /dynamic|dyn\//, "tier is attached to the model segment only");
		assert.doesNotMatch(plain, /·\s*·/, "no dangling separator artifacts");
	});

	test("compacts the tier annotation before dropping it at constrained widths", () => {
		for (const [dynamicRoutingTier, initial] of [
			["light", "L"],
			["standard", "S"],
			["heavy", "H"],
		] as const) {
			const widget = new GsdStatusWidget(() => ({
				override: "auto",
				activeToolCount: 1,
				cwd: "/tmp/project",
				manuallyExpanded: false,
				gsdProgress: {
					phase: "EXECUTE T03",
					modeTag: "AUTO",
					model: "github-copilot/gpt-5.6-sol",
					dynamicRoutingTier,
					widgetMode: "small",
				},
			}));
			const head = stripAnsi(widget.render(60)[0] ?? "");
			assert.match(head, new RegExp(`\\(dyn/${initial}\\)`), `compact initial for ${dynamicRoutingTier}`);
			assert.doesNotMatch(head, new RegExp(`dynamic/${dynamicRoutingTier}`), "full form should have been compacted");
			for (const line of widget.render(60).map((line) => stripAnsi(line))) {
				assert.ok(line.length <= 60, `line exceeds width 60: ${line.length}`);
			}
		}
	});

	test("tier annotation is either complete or absent across boundary widths", () => {
		const widget = new GsdStatusWidget(() => ({
			override: "auto",
			activeToolCount: 1,
			cwd: "/tmp/project",
			manuallyExpanded: false,
			gsdProgress: {
				phase: "EXECUTE T03",
				modeTag: "AUTO",
				model: "github-copilot/gpt-5.6-sol",
				dynamicRoutingTier: "heavy",
				widgetMode: "small",
			},
		}));
		for (let width = 40; width <= 80; width++) {
			const head = stripAnsi(widget.render(width)[0] ?? "");
			const full = head.includes("(dynamic/heavy)");
			const compact = /\(dyn\/H\)/.test(head);
			assert.ok(
				(full ? 1 : 0) + (compact ? 1 : 0) <= 1,
				`width ${width}: only one annotation form expected — "${head}"`,
			);
			assert.doesNotMatch(
				head,
				/\((?:dyn|dynamic)[^)]*$/,
				`width ${width}: annotation must not be cut in half — "${head}"`,
			);
			assert.ok(head.length <= width, `width ${width}: head exceeds width — "${head}"`);
		}
	});

	test("keeps every rendered line within the terminal width with tier annotation", () => {
		const widget = new GsdStatusWidget(() => ({
			override: "auto",
			activeToolCount: 2,
			cwd: "/tmp/project",
			manuallyExpanded: true,
			gsdProgress: {
				phase: "Executing T03 renderer polish",
				modeTag: "AUTO",
				taskProgress: { done: 8, total: 14 },
				sliceProgress: { done: 2, total: 6 },
				unitLabel: "M001/S02/T03",
				elapsed: "1m18s",
				eta: "~6m left",
				model: "github-copilot/gpt-5.6-sol",
				dynamicRoutingTier: "standard",
				healthSummary: "Health: all checks passing",
				path: "/tmp/project",
				widgetMode: "full",
			},
		}));
		for (const width of [40, 60, 80, 120]) {
			const lines = widget.render(width).map((line) => stripAnsi(line));
			assert.ok(lines.length > 0);
			for (const line of lines) {
				assert.ok(line.length <= width, `line exceeds width ${width}: ${line.length} "${line}"`);
			}
		}
	});
});

describe("semantic status emphasis (#2929)", () => {
	const health = "Runtime maintenance needs attention";
	const recovery = "see error above · retry when ready";
	const base = {
		override: "auto" as const,
		activeToolCount: 0,
		cwd: "/tmp/project",
		manuallyExpanded: false,
		lastError: "Private diagnostic **literal**",
	};
	const makeProgress = (widgetMode: "min" | "small" | "full") => new GsdStatusWidget(() => ({
		...base,
		gsdProgress: {
			phase: "Executing T03 renderer polish",
			modeTag: "NEXT",
			healthSummary: health,
			widgetMode,
		},
	}));

	function fixtureTheme(monochrome: boolean): Theme {
		// In-memory fixture, not a shipped high-contrast palette. Deliberately
		// omit optional semantic tokens to exercise their existing fallback.
		const foreground: Partial<Record<ThemeColor, string>> = {};
		const background: Partial<Record<ThemeBg, string>> = {};
		for (const [name, descriptor] of Object.entries(THEME_TOKENS)) {
			if ("fallback" in descriptor) continue;
			if (descriptor.slot === "foreground") {
				foreground[name as ThemeColor] = monochrome ? "" : name === "error" ? "#ffff00" :
					name === "muted" ? "#eeeeee" : name === "dim" ? "#777777" : "#ffffff";
			} else background[name as ThemeBg] = monochrome ? "" : "#000000";
		}
		return new Theme(foreground as Record<ThemeColor, string>, background as Record<ThemeBg, string>,
			"truecolor", { appearance: "dark" });
	}

	for (const scheme of ["dark", "light", "high-contrast fixture", "monochrome fixture"] as const) {
		test(`keeps an explicit error and readable guidance under ${scheme}`, (t) => {
			t.after(() => initTheme("dark", false));
			if (scheme === "dark" || scheme === "light") {
				initTheme(scheme, false);
				assert.equal(theme.name, scheme, "use the actual shipped theme");
			} else setThemeInstance(fixtureTheme(scheme === "monochrome fixture"));
			for (const mode of ["min", "small", "full"] as const) {
				for (const width of [24, 40, 100]) {
					const lines = makeProgress(mode).render(width);
					const plain = stripAnsi(lines.join("\n"));
					assert.match(stripAnsi(lines[0]!), /blocked/, `${mode}/${width}: error outranks progress details`);
					assert.ok(lines[0]!.includes(theme.fg("error", theme.bold("blocked"))),
						`${mode}/${width}: existing error token`);
					assert.doesNotMatch(plain, /Private diagnostic/);
					assert.ok(lines.every(line => visibleWidth(line) <= width));
					if (width === 100 && mode !== "small") {
						assert.ok(lines[1]!.includes(theme.fg("muted", health)), "supporting health uses readable muted role");
					}
				}
			}
			const expanded = new GsdStatusWidget(() => ({ ...base, manuallyExpanded: true })).render(100);
			assert.ok(expanded[0]!.includes(theme.fg("error", theme.bold("blocked"))), "fallback uses the same role");
			assert.ok(expanded[2]!.includes(theme.fg("text", recovery)), "required action must use normal text");
			assert.doesNotMatch(stripAnsi(expanded.join("\n")), /Private diagnostic/);
			assert.equal(base.lastError, "Private diagnostic **literal**", "source error remains unchanged");
		});
	}

	test("uses the same active and idle tool roles in each status layout", () => {
		for (const activeToolCount of [0, 3]) {
			const toolText = activeToolCount > 0 ? "3 running" : "idle";
			const role = activeToolCount > 0 ? "toolRunning" : "toolMuted";
			for (const manuallyExpanded of [false, true]) {
				const fallback = new GsdStatusWidget(() => ({
					...base, lastError: undefined, activeToolCount, manuallyExpanded, gsdPhase: "Executing",
				})).render(100);
				assert.ok(fallback.some(line => line.includes(theme.fg(role, toolText))),
					`fallback expanded=${manuallyExpanded}, count=${activeToolCount}`);
			}
			const structured = new GsdStatusWidget(() => ({
				...base, lastError: undefined, activeToolCount, manuallyExpanded: true,
				gsdProgress: { phase: "Executing", modeTag: "AUTO", widgetMode: "full" },
			})).render(100);
			assert.ok(structured.some(line => line.includes(theme.fg(role, toolText))), "structured role");
		}
	});

	test("keeps health row height while assigning supporting text a readable role", () => {
		const withHealth = makeProgress("full").render(100);
		const healthy = new GsdStatusWidget(() => ({
			...base,
			lastError: undefined,
			manuallyExpanded: true,
			gsdProgress: { phase: "Executing", modeTag: "AUTO", widgetMode: "full", healthSummary: health },
		})).render(100);
		assert.equal(withHealth.length, healthy.length);
		assert.ok(healthy[1]!.includes(theme.fg("muted", health)));
		assert.doesNotMatch(stripAnsi(healthy.join("\n")), /blocked/);
	});
});

describe("AUTO progress with a long phase (#3080)", () => {
	const progress = {
		phase: "executing T01: Characterize facility sidebar, then extract it into a nested-tree builder + recursive partial (behaviour-preserving)",
		modeTag: "AUTO",
		sliceProgress: { done: 2, total: 5 },
		taskProgress: { done: 1, total: 4 },
		sliceLabel: "S03",
		taskLabel: "T01",
		unitLabel: "M045/S03/T01",
		elapsed: "8h 22m",
		eta: "~11h 23m left",
		model: "claude-code/claude-sonnet-5-5",
		widgetMode: "min",
	} as const;

	function render(width: number, changes: Partial<GsdProgressState> = {}, isStreaming = false) {
		const widget = new GsdStatusWidget(() => ({
			override: "auto",
			activeToolCount: 1,
			cwd: "/",
			manuallyExpanded: undefined,
			isStreaming,
			gsdProgress: { ...progress, ...changes },
		}));
		const lines = widget.render(width);
		assert.equal(lines.length, changes.widgetMode === "full" ? 3 : 1);
		assert.equal(visibleWidth(lines[0]!), width);
		return stripAnsi(lines[0]!);
	}

	test("reserves both counts before truncating the title and drops whole segments", () => {
		const counts = "slices ●●○○○ 2/5 · tasks ●○○○ 1/4";
		for (let width = 57; width <= 260; width++) {
			const head = render(width);
			assert.ok(head.includes(counts), `width ${width}: ${head}`);
			assert.doesNotMatch(head, / · $/);
			if (head.includes("…")) assert.match(head, /… \S/);
		}
		assert.ok(render(100).endsWith(`8h 22m · ${counts}`));
		assert.ok(render(150).endsWith(`8h 22m · ~11h 23m left · ${counts} · M045/S03/T01`));
		assert.ok(render(200).includes(`${progress.model} · 8h 22m · ~11h 23m left · ${counts}`));
		assert.ok(render(260).endsWith(`${counts} · S03 · T01 · M045/S03/T01`));
	});

	test("keeps the task count when the slice segment cannot fit", () => {
		assert.match(render(40), /tasks ●○○○ 1\/4$/);
		assert.match(render(24), / 1\/4$/);
		assert.match(render(40, { taskProgress: { done: 15, total: 120 } }), /15\/120$/);
	});

	test("accounts for NEXT, wide text, streaming and all three widget densities", () => {
		for (const widgetMode of ["min", "small", "full"] as const) {
			const options = { phase: "開発課題 ".repeat(30), modeTag: "NEXT", widgetMode } as const;
			const idle = render(100, options);
			assert.match(idle, /GSD AUTO NEXT 開発.*… +.*2\/5 · tasks ●○○○ 1\/4$/);
			assert.equal(render(100, options, true).split("GSD AUTO")[1], idle.split("GSD AUTO")[1]);
		}
	});

	test("without progress the title uses the spare space and metadata stays intact", () => {
		const noTasks = { taskProgress: undefined, sliceProgress: undefined };
		assert.match(render(100, noTasks), /… 8h 22m · ~11h 23m left$/);
		assert.match(render(80, { ...noTasks, model: undefined, eta: undefined, elapsed: undefined }), /…$/);
	});
});
