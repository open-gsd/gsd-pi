import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import test from "node:test";

const compiledUrl = new URL("../dist/sidebar.js", import.meta.url);
const requireCompiled = createRequire(compiledUrl);
const exports = {} as any;
// Execute the built production renderer, stubbing only the VS Code host module.
runInNewContext(readFileSync(compiledUrl, "utf8"), {
	exports,
	require: (id: string) => id === "vscode" ? {} : requireCompiled(id),
});
const proto = exports.GsdSidebarProvider.prototype;
const fixture = {
	connected: true, modelName: "Synthetic <model>", modelShort: "Synthetic <model>",
	sessionId: "synthetic-id", sessionName: "Fixture <session>", messageCount: 1,
	pendingMessageCount: 0, thinkingLevel: "off", isStreaming: false, isCompacting: false,
	autoCompaction: true, autoRetry: false,
	stats: { tokens: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 }, cost: 0, totalMessages: 1, toolCalls: 0 },
	projectProgress: null, projectProgressError: null, steeringMode: "one-at-a-time", followUpMode: "all",
};
const render = (connected = true): string => proto.getHtml.call(Object.create(proto), { ...fixture, connected });

test("all existing sidebar commands are native keyboard controls with clear settings labels", () => {
	const html = render();
	const commandTags = [...html.matchAll(/<([a-z]+)\b[^>]*\bdata-command="([^"]+)"[^>]*>/g)];
	assert.deepEqual(commandTags.map((tag) => tag[2]), [
		"switchModel", "setSessionName", "cycleThinking", "refreshProgress", "autoMode",
		"nextUnit", "quickTask", "capture", "newSession", "compact", "copyLastResponse",
		"status", "fixProblemsInFile", "showHistory", "stop", "toggleAutoCompaction",
		"toggleAutoRetry", "toggleSteeringMode", "toggleFollowUpMode", "selectApprovalMode",
	]);
	for (const match of commandTags) {
		assert.equal(match[1], "button", match[2]);
	}
	assert.match(html, /aria-label="Switch model: Synthetic &lt;model&gt;"/);
	assert.match(html, /aria-label="Rename session: Fixture &lt;session&gt;"/);
	assert.match(html, /aria-label="Cycle thinking: no think"/);
	const other = proto.getHtml.call(Object.create(proto), {
		...fixture, thinkingLevel: 'fixture <level>', autoCompaction: false, autoRetry: true, isStreaming: true,
	});
	assert.match(other, /aria-label="Cycle thinking: fixture &lt;level&gt;"/);
	assert.match(other, /aria-label="Auto-compact" aria-pressed="false"/);
	assert.match(other, /aria-label="Auto-retry" aria-pressed="true"/);
	assert.match(other, /<button[^>]*data-command="abort">Stop<\/button>/);
	assert.match(html, /aria-label="Auto-compact" aria-pressed="true"/);
	assert.match(html, /aria-label="Auto-retry" aria-pressed="false"/);
	assert.match(html, /aria-label="Steering: 1-at-a-time"/);
	assert.match(html, /aria-label="Follow-up: all"/);
	assert.match(html, /aria-label="Change approval mode"/);
	assert.match(html, /button:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--vscode-focusBorder\)/);
	assert.match(render(false), /<button[^>]*data-command="start">Start Agent<\/button>/);
});

test("disclosures are native buttons, with matching initial aria-expanded and body IDs", () => {
	const html = render();
	const headers = [...html.matchAll(/<button[^>]*class="section-header"[^>]*aria-expanded="(true|false)"[^>]*aria-controls="([^"]+)"[^>]*>/g)];
	assert.equal(headers.length, 5);
	for (const [, expanded, id] of headers) {
		assert.match(html, new RegExp(`id="${id}" class="section-body"`));
		assert.equal(expanded, id === "section-settings" || id === "section-project-progress" ? "false" : "true", id);
	}
	const ids = headers.map((header) => header[2]);
	assert.equal(new Set(ids).size, ids.length);
});

test("actual webview script restores disclosure ARIA state and dispatches only explicit commands", () => {
	const script = render().match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)?.[1];
	assert.ok(script);
	const state: Record<string, string> = { settings: "open", workflow: "collapsed" };
	const posts: string[] = [];
	const sections = ["settings", "workflow", "actions"].map((id) => {
		const classes = new Set(id === "settings" ? ["collapsed"] : []);
		const attrs = new Map<string, string>();
		const header = { setAttribute: (name: string, value: string) => attrs.set(name, value) };
		const section = {
			dataset: { section: id },
			classList: {
				add: (name: string) => classes.add(name), remove: (name: string) => classes.delete(name),
				contains: (name: string) => classes.has(name),
				toggle: (name: string) => classes.has(name) ? (classes.delete(name), false) : (classes.add(name), true),
			},
			querySelector: (selector: string) => selector === ".section-header" ? header : null,
		};
		return { section, header: Object.assign(header, { parentElement: section }), attrs };
	});
	let onClick: ((event: any) => void) | undefined;
	const document = {
		querySelectorAll: () => sections.map(({ section }) => section),
		addEventListener: (event: string, listener: (event: any) => void) => {
			if (event === "click") onClick = listener;
		},
	};
	runInNewContext(script, {
		document,
		acquireVsCodeApi: () => ({ getState: () => state, setState: (s: Record<string, string>) => Object.assign(state, s), postMessage: (msg: {command: string}) => posts.push(msg.command) }),
	});
	assert.equal(sections[0]!.attrs.get("aria-expanded"), "true");
	assert.equal(sections[1]!.attrs.get("aria-expanded"), "false");
	assert.equal(sections[2]!.attrs.get("aria-expanded"), "true");
	assert.ok(onClick);
	onClick({ target: { closest: (s: string) => s === ".section-header" ? sections[0]!.header : null } });
	assert.equal(sections[0]!.attrs.get("aria-expanded"), "false");
	assert.equal(state.settings, "collapsed");
	onClick({ target: { closest: (s: string) => s === ".section-header" ? sections[0]!.header : null } });
	assert.equal(sections[0]!.attrs.get("aria-expanded"), "true");
	assert.equal(state.settings, "open");
	assert.deepEqual(posts, []);
	onClick({ target: { closest: (s: string) => s === "[data-command]" ? {dataset: { command: "switchModel" }} : null } });
	assert.deepEqual(posts, ["switchModel"]);
});
