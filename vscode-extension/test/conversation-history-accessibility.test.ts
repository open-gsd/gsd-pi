import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import test from "node:test";

// Exercise the real panel renderer with only the VS Code host replaced. No
// extension process, project messages, in-flight RPC or model calls are needed.
const compiled = readFileSync(new URL("../dist/conversation-history.js", import.meta.url), "utf8");
const module = { exports: {} as any };
runInNewContext(compiled, { exports: module.exports, require: () => ({}) });
const render = (messages: unknown[], error?: string): string =>
	module.exports.GsdConversationHistoryPanel.prototype.getHtml(messages, error);
const fixture = [{ role: "assistant", content: [
	{ type: "text", text: "Message <literal> & text" },
	{ type: "thinking", text: "Synthetic thinking <script>" },
	{ type: "tool_use", name: "Read <file>", input: { path: "/synthetic/<sample>" } },
	{ type: "tool_result", content: "<result>" + "x".repeat(510) },
] }];

test("history makes mixed-content disclosures native, collapsed, keyboard-operable controls", () => {
	const html = render(fixture);
	assert.equal((html.match(/<details class="(?:thinking|tool)-block">/g) ?? []).length, 3);
	assert.match(html, /<summary class="thinking-header">Thinking<\/summary>/);
	assert.match(html, /<summary class="tool-header">Tool: Read &lt;file&gt;<\/summary>/);
	assert.match(html, /<summary class="tool-header">Tool Result<\/summary>/);
	assert.doesNotMatch(html, /<details[^>]*\bopen\b|classList\.toggle\('expanded'\)/);
	assert.match(html, /Synthetic thinking &lt;script&gt;/);
	assert.match(html, /Message &lt;literal&gt; &amp; text/);
	assert.match(html, /&lt;result&gt;x{492}\.\.\./);
});

test("history labels keyboard controls and keeps semantic focus and text visible", () => {
	const html = render(fixture, "Not connected <synthetic>");
	assert.match(html, /<input[^>]*aria-label="Search messages"/);
	assert.match(html, /:focus-visible\s*\{[^}]*outline:\s*2px solid var\(--vscode-focusBorder\)/);
	assert.doesNotMatch(html, /\.fork-btn\s*\{[^}]*opacity:\s*0\s*;/);
	assert.doesNotMatch(html, /\.message\.assistant \.role-row\s*\{[^}]*background:\s*var\(--vscode-focusBorder\)/);
	assert.match(html, /\.toolbar\s*\{[^}]*flex-wrap:\s*wrap/);
	assert.match(html, /<div class="error" role="alert">Not connected &lt;synthetic&gt;<\/div>/);
	// The existing action is still explicitly activated, not on focusing/expanding.
	assert.match(html, /vscode\.postMessage\(\{ command: 'fork', entryId: forkBtn\.dataset\.entryId \}\)/);
});

test("keyboard scrolling is scoped to the focused, scrollable disclosure body", () => {
	// Execute the actual rendered script, replacing only the DOM event surface.
	// The browser's native scrolling was not effective with focused disclosure
	// content in an Intel Chrome fixture. A scoped listener must move the box.
	const script = render(fixture).match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)?.[1];
	assert.ok(script);
	const listeners = new Map<string, (event: any) => void>();
	class Element {
		scrollTop = 0;
		scrollHeight = 900;
		clientHeight = 300;
		readonly className: string;
		constructor(className: string) { this.className = className; }
		matches(selector: string) { return selector.split(", ").includes("." + this.className); }
		addEventListener(name: string, handler: (event: any) => void) {
			if (this.className === "messages") listeners.set(name, handler);
		}
	}
	const container = new Element("messages");
	const focus = new Element("thinking-body");
	const toolBody = new Element("tool-body");
	const search = new Element("search-input");
	const summary = new Element("thinking-header");
	const document = {
		activeElement: focus,
		getElementById: (id: string) => id === "messages" ? container : new Element(id),
		addEventListener: () => undefined,
	};
	runInNewContext(script, { document, HTMLElement: Element, acquireVsCodeApi: () => ({ postMessage: () => assert.fail("scrolling must not invoke RPC") }) });
	const keydown = listeners.get("keydown");
	assert.ok(keydown, "disclosure container must own the keydown handler");
	function press(key: string, target = document.activeElement, modifiers: Record<string, boolean> = {}) {
		let prevented = false;
		keydown({ key, target, preventDefault: () => { prevented = true; }, ...modifiers });
		return prevented;
	}
	assert.equal(press("PageDown"), true);
	assert.equal(focus.scrollTop, 300);
	assert.equal(press("ArrowDown"), true);
	assert.equal(focus.scrollTop, 340);
	assert.equal(press("End"), true);
	assert.equal(focus.scrollTop, 600);
	assert.equal(press("ArrowDown"), false, "at the edge, don't consume an unhandled key");
	// Browsers expose a fractional scrollTop, but scrollHeight/clientHeight
	// are rounded integers. At a fractional bottom the assignment may be
	// clamped back to the same value; don't steal further navigation keys.
	focus.scrollTop = 599.6;
	assert.equal(press("ArrowDown"), false, "subpixel bottom is already the boundary");
	assert.equal(press("End"), false);
	assert.equal(focus.scrollTop, 599.6, "do not force rounding at the boundary");
	focus.scrollTop = 600;
	assert.equal(press("PageUp"), true);
	assert.equal(focus.scrollTop, 300);
	assert.equal(press("Home"), true);
	assert.equal(focus.scrollTop, 0);
	assert.equal(press("ArrowUp"), false);
	focus.scrollTop = 0.4;
	assert.equal(press("Home"), false, "subpixel top is already the boundary");
	assert.equal(press("ArrowUp"), false);
	assert.equal(focus.scrollTop, 0.4);
	focus.scrollTop = 0;
	for (const modifier of ["altKey", "ctrlKey", "metaKey", "shiftKey", "isComposing", "defaultPrevented"]) {
		assert.equal(press("End", focus, { [modifier]: true }), false);
	}
	assert.equal(press("End", search), false);
	assert.equal(press("End", toolBody), false, "unfocused regions are not controlled");
	document.activeElement = summary;
	assert.equal(press("End"), false);
	document.activeElement = toolBody;
	assert.equal(press("End"), true);
	assert.equal(toolBody.scrollTop, 600);
	assert.equal(press("ArrowUp"), true);
	assert.equal(toolBody.scrollTop, 560);
	// A DOM may clamp or ignore writes even away from the nominal edge.
	Object.defineProperty(toolBody, "scrollTop", { configurable: true, get: () => 560, set: () => {} });
	assert.equal(press("PageUp"), false, "consume the event only after an actual scroll");
	Object.defineProperty(toolBody, "scrollTop", { configurable: true, writable: true, value: 560 });
	assert.equal(press("Tab"), false);
	assert.equal(press("Enter"), false);
	assert.equal(press(" "), false);
	toolBody.scrollTop = 0;
	toolBody.scrollHeight = toolBody.clientHeight;
	assert.equal(press("End"), false, "non-scrollable disclosure allows native navigation");
	assert.equal(toolBody.scrollTop, 0);
});
