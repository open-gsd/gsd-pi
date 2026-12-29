import assert from "node:assert/strict";
import test from "node:test";

import { Container, Text, TUI, type OverlayHandle } from "@gsd/pi-tui";
import { showExtensionCustom } from "./interactive-extension-dialogs.js";

function makeHost() {
	const terminal = {
		isTTY: true, rows: 35, columns: 100, kittyProtocolActive: false,
		start() {}, stop() {}, drainInput: async () => {}, write() {},
		moveBy() {}, hideCursor() {}, showCursor() {}, clearLine() {},
		clearFromCursor() {}, clearScreen() {}, setTitle() {},
	};
	const ui = new TUI(terminal as any);
	// The production TUI still owns the overlay stack and focus; drawing
	// terminal escape sequences is irrelevant to these lifecycle assertions.
	ui.requestRender = () => {};
	let draft = "unsent draft";
	const editor = Object.assign(new Text("editor"), {
		getText: () => draft,
		setText: (text: string) => { draft = text; },
	});
	const editorContainer = new Container();
	editorContainer.addChild(editor);
	ui.addChild(editorContainer);
	ui.setFocus(editor);
	return { ui, editor, editorContainer, keybindings: undefined };
}

async function startOverlay(host: ReturnType<typeof makeHost>, label: string) {
	let finish!: (result: string) => void;
	let mounted!: (handle: OverlayHandle) => void;
	const ready = new Promise<OverlayHandle>(resolve => { mounted = resolve; });
	let disposed = 0;
	const component = Object.assign(new Text(label), { dispose: () => { disposed++; } });
	const completion = showExtensionCustom<string>(host as any, (_tui, _theme, _keys, done) => {
		finish = done;
		return component;
	}, { overlay: true, onHandle: mounted });
	const handle = await ready;
	return { completion, finish, component, handle, get disposed() { return disposed; } };
}

test("a background overlay closes itself without dismissing or stealing input from a newer question", async () => {
	const host = makeHost();
	const inspector = await startOverlay(host, "Inspector");
	const question = await startOverlay(host, "Question");
	assert.equal(host.ui.getFocusedComponent(), question.component);
	assert.ok(question.handle.isFocused());

	inspector.finish("inspector closed");
	assert.equal(await inspector.completion, "inspector closed");
	assert.equal(inspector.disposed, 1);
	assert.equal(question.disposed, 0);
	assert.ok(question.handle.isFocused(), "the newer question remains open and focused");
	assert.equal(host.ui.getFocusedComponent(), question.component);

	question.finish("answered");
	assert.equal(await question.completion, "answered");
	assert.equal(question.disposed, 1);
	assert.equal(host.ui.hasOverlay(), false);
	assert.equal(host.ui.getFocusedComponent(), host.editor);
	assert.equal(host.editor.getText(), "unsent draft");
});

test("normal topmost completion restores the preceding overlay, then the original editor", async () => {
	const host = makeHost();
	const inspector = await startOverlay(host, "Inspector");
	const question = await startOverlay(host, "Question");
	question.finish("answered");
	assert.equal(await question.completion, "answered");
	assert.ok(inspector.handle.isFocused());
	inspector.finish("closed");
	assert.equal(await inspector.completion, "closed");
	assert.equal(host.ui.hasOverlay(), false);
	assert.equal(host.ui.getFocusedComponent(), host.editor);
	assert.equal(host.editor.getText(), "unsent draft");
});

test("a custom overlay that completes before mount does not dismiss an existing overlay", async () => {
	const host = makeHost();
	const inspector = await startOverlay(host, "Inspector");
	const completion = showExtensionCustom<string>(host as any, (_tui, _theme, _keys, done) => {
		done("no display needed");
		return new Text("never mounted");
	}, { overlay: true });
	assert.equal(await completion, "no display needed");
	assert.ok(inspector.handle.isFocused());
	assert.equal(host.ui.getFocusedComponent(), inspector.component);
	inspector.finish("closed");
	await inspector.completion;
	assert.equal(host.ui.hasOverlay(), false);
	assert.equal(host.ui.getFocusedComponent(), host.editor);
});
