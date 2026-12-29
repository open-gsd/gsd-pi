import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { SessionManager } from "../../../../../packages/pi-coding-agent/src/core/session-manager.ts";
import subagentExtension from "../index.js";
import { SubagentInspectorOverlay, SubagentInspectorStore, type InspectorChild } from "../inspector.js";

const theme = { fg: (_: string, value: string) => value };
function child(index: number, task: string): InspectorChild {
	return { index, agent: "fixture", trackingName: `child-${index}`, task, status: "pending", activity: [] };
}

test("inspector snapshots are owner-bound, bounded, and not mutable through the reader", () => {
	const store = new SubagentInspectorStore();
	store.remember("A", "run-a", "parallel", [child(0, "A-task")]);
	store.update("B", "run-a", [{ ...child(0, "wrong-owner"), status: "running" }], false);
	assert.deepEqual(store.list("B"), []);
	assert.equal(store.list("A")[0]?.children[0]?.task, "A-task");
	store.update("A", "run-a", [{ ...child(0, "A-task"), status: "running", activity: Array.from({ length: 30 }, (_, i) => `event-${i}`) }], false);
	const first = store.list("A")[0]!;
	assert.equal(first.children[0]!.activity.length, 20);
	assert.equal(first.children[0]!.activity[0], "event-10");
	first.children[0]!.activity.push("NOT STORED");
	assert.equal(store.list("A")[0]!.children[0]!.activity.length, 20);
	store.update("A", "run-a", [{ ...child(0, "A-task"), status: "succeeded", activity: ["final"] }], true);
	store.update("A", "run-a", [{ ...child(0, "A-task"), status: "running", activity: ["late"] }], false);
	assert.equal(store.list("A")[0]!.children[0]!.status, "succeeded");
	assert.deepEqual(store.list("A")[0]!.children[0]!.activity, ["final"]);
	for (let i = 0; i < 10; i++) store.remember("A", `new-${i}`, "single", [child(0, "other")]);
	assert.equal(store.list("A").length, 8);
	store.clear();
	assert.deepEqual(store.list("A"), []);
});

test("inspector selects one child and scrolls a bounded safe activity preview", t => {
	const store = new SubagentInspectorStore();
	let reads = 0;
	store.remember("A", "run-a", "parallel", [child(0, "FIRST-TASK"), child(1, "SECOND-TASK")]);
	store.update("A", "run-a", [
		{ ...child(0, "FIRST-TASK"), status: "running", activity: ["FIRST-ONLY"] },
		{ ...child(1, "SECOND-TASK"), status: "running", activity: ["\x1b[2JSECOND-ONLY", ...Array.from({ length: 12 }, (_, i) => `line-${i}`)] },
	], false);
	let closed = 0;
	const overlay = new SubagentInspectorOverlay(
		{ requestRender() {}, terminal: { rows: 18 } },
		theme as never,
		() => { reads++; return store.list("A"); },
		() => { closed++; },
	);
	t.after(() => overlay.dispose());
	const first = overlay.render(110).join("\n");
	assert.match(first, /FIRST-TASK/);
	assert.doesNotMatch(first, /SECOND-TASK/);
	overlay.handleInput("\x1b[B"); // down selects child
	const second = overlay.render(110).join("\n");
	assert.match(second, /SECOND-TASK/);
	assert.match(second, /SECOND-ONLY/);
	assert.doesNotMatch(second, /FIRST-ONLY|\x1b\[2J/);
	overlay.handleInput("\x1b[6~"); // page down
	const scrolled = overlay.render(110).join("\n");
	assert.notEqual(scrolled, second);
	assert.match(scrolled, /Rows [2-9]/);
	assert.ok(reads >= 3);
	overlay.handleInput("\x1b"); // escape closes only this overlay
	overlay.handleInput("\x1b");
	assert.equal(closed, 1);
});

test("inspector flattens metadata labels and stays within the overlay row budget when resized", t => {
	const store = new SubagentInspectorStore();
	store.remember("A", "run-a", "single", [{
		...child(0, "first task line\nsecond task line"),
		agent: "fixture\nextra-agent-line",
		trackingName: "name\nextra-name-line",
		model: "x".repeat(130) + "\nextra-model-line",
		activity: Array.from({ length: 10 }, (_, i) => `event-${i}`),
	}]);
	const terminal = { rows: 24 };
	const overlay = new SubagentInspectorOverlay({ requestRender() {}, terminal }, theme as never, () => store.list("A"), () => {});
	t.after(() => overlay.dispose());
	const wide = overlay.render(160);
	assert.ok(wide.every(row => !row.includes("\n")), "each component string is one terminal row");
	assert.match(wide.join("\n"), /name extra-name-line/);
	assert.match(wide.join("\n"), /first task line/);
	for (const rows of [10, 5, 24]) {
		terminal.rows = rows;
		const rendered = overlay.render(80);
		assert.ok(rendered.length <= Math.floor(rows * 0.8), `fits 80% overlay row budget at ${rows} terminal rows`);
		assert.ok(rendered.every(row => !row.includes("\n")));
		assert.match(rendered.join("\n"), /Esc close/);
		overlay.handleInput("\x1b[6~");
		assert.ok(overlay.render(80).length <= Math.floor(rows * 0.8));
	}
});

test("inspector retains scroll and close controls within a short terminal", t => {
	const store = new SubagentInspectorStore();
	store.remember("A", "run-a", "single", [{ ...child(0, "task"), model: "model", activity: Array.from({ length: 10 }, (_, i) => `event-${i}`) }]);
	const overlay = new SubagentInspectorOverlay({ requestRender() {}, terminal: { rows: 10 } }, theme as never, () => store.list("A"), () => {});
	t.after(() => overlay.dispose());
	const first = overlay.render(80);
	assert.ok(first.length <= 8, "the component cannot be clipped by the 80% overlay");
	assert.match(first.join("\n"), /Esc close/);
	overlay.handleInput("\x1b[6~");
	const second = overlay.render(80);
	assert.notDeepEqual(first, second);
	assert.ok(second.length <= 8);
	assert.match(second.join("\n"), /Esc close/);
});

test("extension /subagent inspect reads only current owner's actual synthetic child observations", async t => {
	const cwd = mkdtempSync(join(tmpdir(), "gsd-inspector-"));
	const envKeys = ["GSD_CODING_AGENT_DIR", "GSD_BIN_PATH"] as const;
	const beforeEnv = new Map(envKeys.map(key => [key, process.env[key]]));
	t.after(() => {
		for (const [key, value] of beforeEnv) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
		rmSync(cwd, { recursive: true, force: true });
	});
	process.env.GSD_CODING_AGENT_DIR = cwd;
	process.env.GSD_BIN_PATH = fileURLToPath(new URL("./fixtures/echo-task.cjs", import.meta.url));
	const agents = join(cwd, ".gsd", "agents");
	mkdirSync(agents, { recursive: true });
	writeFileSync(join(agents, "fixture.md"), "---\nname: fixture\ndescription: synthetic fixture\n---\n");
	let tool: any;
	let command: any;
	const notifications: string[] = [];
	subagentExtension({
		on() {}, registerCommand(name: string, options: any) { if (name === "subagent") command = options; },
		registerTool(definition: any) { tool = definition; }, sendMessage() { return Promise.resolve(); },
	} as any);
	const sessionManager = SessionManager.inMemory();
	const owner = sessionManager.getSessionId();
	const run = await tool.execute("inspector-run", {
		action: "launch", tasks: [{ agent: "fixture", task: "alpha" }, { agent: "fixture", task: "beta" }],
	}, undefined, undefined, { cwd, hasUI: false, sessionManager });
	assert.equal(run.isError, undefined);
	const runStoreDir = join(cwd, "subagent-runs");
	const { readdirSync } = await import("node:fs");
	const records = readdirSync(runStoreDir).filter(name => name.endsWith(".json"));
	assert.equal(records.length, 1);
	const path = join(runStoreDir, records[0]!);
	const bytesBefore = readFileSync(path);
	let overlays = 0;
	const ctx = {
		// Native AgentSession.bindings can report print despite a bound
		// physical terminal. The explicit local capability is authoritative.
		cwd, mode: "print", hasUI: true, isLocalInteractiveDesktop: true, sessionManager,
		ui: {
			notify(message: string) { notifications.push(message); },
			async custom(factory: any, options: any) {
				assert.equal(options.overlay, true);
				overlays++;
				let closed = false;
				const overlay = factory({ requestRender() {}, terminal: { rows: 30 } }, theme, undefined, () => { closed = true; });
				t.after(() => overlay.dispose());
				const first = overlay.render(120).join("\n");
				assert.match(first, /echo:alpha/);
				assert.doesNotMatch(first, /echo:beta/);
				overlay.handleInput("\x1b[B");
				const second = overlay.render(120).join("\n");
				assert.match(second, /echo:beta/);
				assert.doesNotMatch(second, /echo:alpha/);
				sessionManager.newSession();
				const switched = overlay.render(120).join("\n");
				assert.match(switched, /No current-session/);
				assert.doesNotMatch(switched, /echo:alpha|echo:beta/);
				overlay.handleInput("\x1b");
				assert.ok(closed);
			},
		},
	};
	// A mode label alone cannot authorize an overlay on RPC or fake PTY UI.
	for (const mode of ["rpc", "tui"] as const) {
		await command.handler("inspect", { ...ctx, mode, isLocalInteractiveDesktop: false });
		assert.equal(overlays, 0);
		assert.match(notifications.at(-1) ?? "", /requires the interactive terminal UI/);
	}
	await command.handler("inspect", ctx);
	assert.equal(overlays, 1);
	assert.deepEqual(readFileSync(path), bytesBefore, "inspection does not mutate the run record");
	assert.notEqual(sessionManager.getSessionId(), owner);
	await command.handler("inspect", ctx);
	assert.equal(overlays, 1, "successor session cannot inspect the original owner's observations");
	assert.match(notifications.at(-1) ?? "", /No current-session/);
});
