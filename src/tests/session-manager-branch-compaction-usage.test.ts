import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { SessionManager } from "../../packages/pi-coding-agent/src/core/session-manager.ts";

function userMsg(content: string) {
	return { role: "user" as const, content, timestamp: Date.now() };
}

function assistantMsg(text: string) {
	return {
		role: "assistant" as const,
		content: [{ type: "text" as const, text }],
		api: "anthropic-messages" as const,
		provider: "anthropic",
		model: "test",
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop" as const,
		timestamp: Date.now(),
	};
}

function assertCompactionBoundary(session: SessionManager, markerId: string, expectedBoundary: string) {
	const compaction = session.getEntries().find((entry) => entry.id === markerId);
	assert.ok(compaction?.type === "compaction");
	assert.equal(compaction.firstKeptEntryId, expectedBoundary);
}

describe("branched compaction boundary", () => {
	for (const withLabel of [false, true]) {
		it(`retains compacted messages when cut starts at external usage (withLabel=${withLabel})`, () => {
			const tempDir = mkdtempSync(join(tmpdir(), "session-usage-compaction-"));

			try {
				const session = SessionManager.create(tempDir, tempDir);
				const olderId = session.appendMessage(userMsg("summarized older message"));
				session.appendMessage(assistantMsg("summarized older answer"));
				const externalUsage = { input: 99, output: 37, cacheRead: 2, cacheWrite: 3, cost: 0.25 };
				session.addExternalUsage("synthetic-child", externalUsage);
				const usageId = session.getLeafId()!;
				if (withLabel) session.appendLabelChange(olderId, "older");
				const keptId = session.appendMessage(userMsg("retained user message"));
				const answerId = session.appendMessage(assistantMsg("retained answer"));
				const markerId = session.appendCompaction("summary", usageId, 100);
				const tailId = session.appendMessage(userMsg("after compaction"));
				const expected = session.buildSessionContext().messages;
				assert.ok(session.buildContextEntries().some((entry) => entry.id === keptId));
				assert.ok(session.buildContextEntries().some((entry) => entry.id === answerId));
				const originalFile = session.getSessionFile()!;
				const originalBytes = readFileSync(originalFile);
				assert.equal(
					session.getUsageTotals({ includeExternalUsage: true }).cost - session.getUsageTotals().cost,
					externalUsage.cost,
				);

				const forkFile = session.createBranchedSession(tailId)!;
				assert.notEqual(forkFile, originalFile);
				const reopened = SessionManager.open(forkFile, tempDir);
				assert.equal(reopened.getEntries().some((entry) => entry.id === usageId), false);
				assert.deepEqual(reopened.getUsageTotals({ includeExternalUsage: true }), reopened.getUsageTotals());
				assert.deepEqual(reopened.buildSessionContext().messages, expected);
				assertCompactionBoundary(reopened, markerId, keptId);
				assert.deepEqual(readFileSync(originalFile), originalBytes);
				const original = SessionManager.open(originalFile, tempDir);
				assert.deepEqual(original.buildSessionContext().messages, expected);
				assert.equal(original.getEntries().some((entry) => entry.id === usageId), true);
			} finally {
				rmSync(tempDir, { recursive: true, force: true });
			}
		});
	}

	it("uses the compaction itself as the boundary when only filtered entries precede it", () => {
		const tempDir = mkdtempSync(join(tmpdir(), "session-usage-compaction-no-kept-"));
		try {
			const session = SessionManager.create(tempDir, tempDir);
			const olderId = session.appendMessage(userMsg("summarized older message"));
			session.appendMessage(assistantMsg("summarized older answer"));
			session.addExternalUsage("synthetic-child", {
				input: 99, output: 37, cacheRead: 2, cacheWrite: 3, cost: 0.25,
			});
			const usageId = session.getLeafId()!;
			session.appendLabelChange(olderId, "older");
			const markerId = session.appendCompaction("summary", usageId, 100);
			const tailId = session.appendMessage(userMsg("after compaction"));
			const expected = session.buildSessionContext().messages;

			const reopened = SessionManager.open(session.createBranchedSession(tailId)!, tempDir);
			assert.deepEqual(reopened.buildSessionContext().messages, expected);
			assertCompactionBoundary(reopened, markerId, markerId);
			assert.equal(reopened.getEntries().some((entry) => entry.id === usageId), false);
			assert.deepEqual(reopened.getUsageTotals({ includeExternalUsage: true }), reopened.getUsageTotals());
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});

	it("retains the first kept message after an omitted label and multiple child high-water records", () => {
		const tempDir = mkdtempSync(join(tmpdir(), "session-usage-compaction-chain-"));
		try {
			const session = SessionManager.create(tempDir, tempDir);
			const olderId = session.appendMessage(userMsg("summarized older message"));
			session.appendMessage(assistantMsg("summarized older answer"));
			const labelId = session.appendLabelChange(olderId, "older");
			session.addExternalUsage("synthetic-child", { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0.1 });
			const firstUsageId = session.getLeafId()!;
			session.addExternalUsage("synthetic-child", { input: 2, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0.2 });
			const secondUsageId = session.getLeafId()!;
			const keptId = session.appendMessage(userMsg("retained user message"));
			session.appendMessage(assistantMsg("retained answer"));
			const markerId = session.appendCompaction("summary", labelId, 100);
			const tailId = session.appendMessage(userMsg("after compaction"));
			const expected = session.buildSessionContext().messages;

			const reopened = SessionManager.open(session.createBranchedSession(tailId)!, tempDir);
			assert.deepEqual(reopened.buildSessionContext().messages, expected);
			assertCompactionBoundary(reopened, markerId, keptId);
			assert.equal(reopened.getEntries().some((entry) => entry.id === firstUsageId || entry.id === secondUsageId), false);
			assert.deepEqual(reopened.getUsageTotals({ includeExternalUsage: true }), reopened.getUsageTotals());
		} finally {
			rmSync(tempDir, { recursive: true, force: true });
		}
	});
});
