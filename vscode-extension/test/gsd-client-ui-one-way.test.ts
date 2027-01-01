import test from "node:test";
import assert from "node:assert/strict";
import { createHarness, type ControlledProcess } from "./copilot-test-harness.ts";

function emitUi(proc: ControlledProcess, id: string, method: string, fields: Record<string, unknown> = {}) {
	proc.stdout.emit("data", Buffer.from(JSON.stringify({ type: "extension_ui_request", id, method, ...fields }) + "\n"));
}
const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

test("known one-way status and widget requests never emit cancellation responses", async (t) => {
	const h = createHarness(); await h.client.start(); t.after(() => h.client.stop());
	const proc = h.processes[0];
	emitUi(proc, "status-set", "setStatus", { statusKey: "synthetic", statusText: "fixture" });
	emitUi(proc, "status-clear", "setStatus", { statusKey: "synthetic" });
	emitUi(proc, "widget-lines", "setWidget", { widgetKey: "synthetic", widgetLines: ["fixture"], widgetPlacement: "aboveEditor" });
	emitUi(proc, "widget-clear-or-factory", "setWidget", { widgetKey: "synthetic" });
	await flush();
	assert.deepEqual(proc.commands, [], "one-way updates have no pending response slot");
});

test("known one-way title/editor text requests do not create fake dialog cancellations", async (t) => {
	const h = createHarness(); await h.client.start(); t.after(() => h.client.stop());
	const proc = h.processes[0];
	emitUi(proc, "title", "setTitle", { title: "fixture" });
	emitUi(proc, "editor-text", "set_editor_text", { text: "fixture" });
	await flush();
	assert.deepEqual(proc.commands, []);
});

test("one-way notify keeps its normal display behavior and no cancellation on synchronous display failure", async (t) => {
	const h = createHarness(); await h.client.start(); t.after(() => h.client.stop());
	const proc = h.processes[0];
	const displayed: string[] = [];
	h.vscode.window.showWarningMessage = (message?: string) => { displayed.push(message ?? ""); return undefined; };
	emitUi(proc, "notify-ok", "notify", { message: "fixture", notifyType: "warning" });
	await flush();
	assert.deepEqual(displayed, ["GSD: fixture"]);
	assert.deepEqual(proc.commands, []);
	h.vscode.window.showWarningMessage = () => { throw new Error("synthetic display failure"); };
	emitUi(proc, "notify-error", "notify", { message: "fixture", notifyType: "warning" });
	await flush();
	assert.deepEqual(proc.commands, []);
});

test("unsupported two-way editor and unknown UI methods still cancel; supported dialogs respond correctly", async (t) => {
	const h = createHarness(); await h.client.start(); t.after(() => h.client.stop());
	const proc = h.processes[0];
	h.vscode.window.showQuickPick = async () => "chosen";
	h.vscode.window.showInformationMessage = async () => "Yes";
	h.vscode.window.showInputBox = async () => "entered";
	emitUi(proc, "two-way-editor", "editor", { title: "fixture" });
	emitUi(proc, "unknown", "unknown-future-method");
	emitUi(proc, "select", "select", { options: ["chosen"] });
	emitUi(proc, "confirm", "confirm");
	emitUi(proc, "input", "input");
	await flush();
	assert.deepEqual(proc.commands, [
		{ type: "extension_ui_response", id: "two-way-editor", cancelled: true },
		{ type: "extension_ui_response", id: "unknown", cancelled: true },
		{ type: "extension_ui_response", id: "select", value: "chosen" },
		{ type: "extension_ui_response", id: "confirm", confirmed: true },
		{ type: "extension_ui_response", id: "input", value: "entered" },
	]);
});
