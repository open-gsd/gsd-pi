import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createAssistantMessageEventStream, fauxAssistantMessage, fauxToolCall } from "@gsd/pi-ai";
import { DefaultResourceLoader, ModelRegistry, SessionManager, SettingsManager } from "@gsd/pi-coding-agent";
import { AuthStorage } from "@gsd/pi-coding-agent/core/auth-storage.js";
import { createAgentSession } from "./sdk.js";

async function runTurn(t: TestContext, answers: ("full" | "read" | "done")[], cancel: boolean) {
	const dir = mkdtempSync(join(tmpdir(), "overflow-recovery-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(join(dir, "notes.md"), "ready");
	const authStorage = AuthStorage.inMemory();
	const registry = await ModelRegistry.inMemory(authStorage);
	let requests = 0;
	registry.registerProvider("fixture", {
		authMode: "externalCli", api: "overflow-test", baseUrl: "local://fixture", isReady: () => true,
		models: [{
			id: "local", name: "local", reasoning: false, input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200_000, maxTokens: 1024,
		}],
		streamSimple(model) {
			// End an unexpected extra request instead of making a broken retry loop hang.
			const answer = answers[requests++] ?? "done";
			const reason = answer === "read" ? "toolUse" : "stop";
			const content = answer === "read" ? fauxToolCall("read", { path: "notes.md" }) : answer;
			// A retry can fall in the same millisecond as the compaction boundary.
			const message = fauxAssistantMessage(content, { stopReason: reason, timestamp: Date.now() + 1 });
			message.provider = model.provider;
			message.model = model.id;
			const input = answer === "full" ? 210_000 : 1_000;
			message.usage = { ...message.usage, input, totalTokens: input };
			const stream = createAssistantMessageEventStream();
			stream.push({ type: "done", reason, message });
			return stream;
		},
	});
	await registry.refresh({ allowNetwork: false });
	const settingsManager = SettingsManager.inMemory({ defaultProvider: "fixture", defaultModel: "local" });
	const resourceLoader = new DefaultResourceLoader({
		cwd: dir, agentDir: dir, settingsManager, noExtensions: true,
		extensionFactories: [pi => {
			pi.on("session_before_compact", ({ preparation }) => {
				if (cancel) return { cancel: true };
				const { firstKeptEntryId, tokensBefore } = preparation;
				return { compaction: { summary: "Earlier work", firstKeptEntryId, tokensBefore } };
			});
		}],
	});
	await resourceLoader.reload();
	const sessionManager = SessionManager.inMemory(dir);
	const { session } = await createAgentSession({
		cwd: dir, agentDir: dir, authStorage, modelRegistry: registry, sessionManager, settingsManager, resourceLoader,
	});
	t.after(() => session.dispose());
	const reads: string[] = [];
	const retries: boolean[] = [];
	const errors: string[] = [];
	session.subscribe(event => {
		if (event.type === "tool_execution_end" && !event.isError) reads.push(event.toolName);
		if (event.type !== "compaction_end" || event.reason !== "overflow") return;
		retries.push(event.willRetry);
		if (event.errorMessage) errors.push(event.errorMessage);
	});
	await session.prompt("Check notes");
	const summaries = sessionManager.getEntries().filter(entry => entry.type === "compaction").length;
	return { requests, reads, retries, errors, summaries };
}

test("silent overflow after cancelled compaction gets only one retry", async t => {
	const result = await runTurn(t, ["full", "full"], true);
	assert.equal(result.requests, 2);
	assert.deepEqual(result.retries, [true, false]);
	assert.match(result.errors[0], /recovery failed after one/);
});

test("a successful tool turn resets recovery for a later overflow in the same prompt", async t => {
	const result = await runTurn(t, ["full", "read", "full", "done"], false);
	assert.deepEqual(result, { requests: 4, reads: ["read"], retries: [true, true], errors: [], summaries: 2 });
});
