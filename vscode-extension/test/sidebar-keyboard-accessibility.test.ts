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
	Error,
	setInterval: () => 1,
	clearInterval: () => {},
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

// Exercise the real provider and refresh coordinator rather than comparing
// normalized HTML alone. The stand-in webview counts actual setter calls.
function refreshFixture() {
	const state = {
		model: { provider: "fixture", id: "offline" }, sessionId: "fixture",
		sessionName: "Synthetic", messageCount: 1, pendingMessageCount: 0,
		thinkingLevel: "off", isStreaming: false, isCompacting: false,
		autoCompactionEnabled: true, steeringMode: "one-at-a-time", followUpMode: "all",
	};
	let progressError: string | null = null;
	let stats: any = null;
	const client = {
		isConnected: true, autoRetryEnabled: false,
		onConnectionChange: () => ({ dispose() {} }), onEvent: () => ({ dispose() {} }),
		async getState() { return { ...state }; }, async getSessionStats() { return stats; },
		async getProjectProgress() { if (progressError) throw new Error(progressError); return null; },
	};
	const provider = new exports.GsdSidebarProvider({}, client);
	const createView = () => {
		let html = "";
		const writes: string[] = [];
		return { writes, view: { webview: {
			get html() { return html; }, set html(value: string) { writes.push(value); html = value; },
			onDidReceiveMessage() {},
		} } };
	};
	const open = async () => {
		const result = createView();
		provider.resolveWebviewView(result.view, {}, {});
		await provider.refresh(true);
		return result;
	};
	return { provider, state, client, open, setError: (value: string | null) => { progressError = value; }, setStats: (value: any) => { stats = value; } };
}

function scriptNonce(html: string): string {
	const nonce = html.match(/<script nonce="([A-Za-z0-9]{32})">/)?.[1];
	assert.ok(nonce);
	assert.match(html, new RegExp(`script-src 'nonce-${nonce}'`));
	return nonce;
}

test("unchanged periodic and explicit refreshes preserve the existing document", async () => {
	const f = refreshFixture();
	const { writes, view } = await f.open();
	const original = view.webview.html;
	await f.provider.refresh();
	await f.provider.refresh(true);
	assert.equal(writes.length, 1);
	assert.equal(view.webview.html, original);
	assert.equal(scriptNonce(view.webview.html), scriptNonce(original));
	// Host document replacement must not be hidden by a stale cached snapshot.
	view.webview.html = "";
	await f.provider.refresh();
	assert.equal(writes.length, 3);
	assert.notEqual(scriptNonce(view.webview.html), scriptNonce(original));
	f.provider.dispose();
});

test("rendered settings, statistics, errors, connectivity and new views still receive a fresh document", async () => {
	const f = refreshFixture();
	const { writes, view } = await f.open();
	let last = scriptNonce(view.webview.html);
	const changed = async (pattern: RegExp, force = false) => {
		const previous = writes.length;
		await f.provider.refresh(force);
		assert.equal(writes.length, previous + 1);
		assert.match(view.webview.html, pattern);
		const nonce = scriptNonce(view.webview.html);
		assert.notEqual(nonce, last);
		last = nonce;
		await f.provider.refresh(force);
		assert.equal(writes.length, previous + 1);
	};
	f.state.autoCompactionEnabled = false;
	await changed(/aria-label="Auto-compact" aria-pressed="false"/);
	f.setStats({ tokens: { input: 9, output: 1, cacheRead: 0, cacheWrite: 0 }, cost: 0, totalMessages: 1, toolCalls: 1 });
	await changed(/Session tokens: 10/);
	f.setError("Unknown command: fixture");
	await changed(/Unsupported GSD runtime/, true);
	f.setError("fixture failure");
	await changed(/Project progress unavailable/, true);
	f.setError(null);
	await changed(/No project progress available/, true);
	f.client.isConnected = false;
	await changed(/Agent is not running/);
	f.client.isConnected = true;
	await changed(/Connected/);
	const next = await f.open();
	assert.equal(next.writes.length, 1);
	assert.notEqual(scriptNonce(next.view.webview.html), last);
	f.provider.dispose();
});
