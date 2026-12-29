import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createFauxCore, fauxAssistantMessage } from "@gsd/pi-ai";
import { DefaultResourceLoader, ModelRegistry, SessionManager, SettingsManager } from "@gsd/pi-coding-agent";
import { AuthStorage } from "@gsd/pi-coding-agent/core/auth-storage.js";
import { createAgentSession } from "../sdk.js";

const done = fauxAssistantMessage("done");
const busy = fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 unavailable" });
const full = fauxAssistantMessage("", { stopReason: "error", errorMessage: "prompt is too long" });
const settled = { type: "agent_settled", aborted: false };
const stopped = { type: "agent_settled", aborted: true };
const retry = ["end:retry", "auto_retry_start"];
const compact = ["end", "compaction_start", "compaction_end"];

async function open(t: TestContext, beforeCompact?: Promise<void>) {
	const dir = mkdtempSync(join(tmpdir(), "settled-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const provider = createFauxCore({});
	const authStorage = AuthStorage.inMemory();
	const modelRegistry = await ModelRegistry.inMemory(authStorage);
	t.mock.method(modelRegistry, "hasConfiguredAuth", () => true);
	const settingsManager = SettingsManager.inMemory({ retry: { enabled: true, maxRetries: 1, baseDelayMs: 1 } });
	const resourceLoader = new DefaultResourceLoader({
		cwd: dir, agentDir: dir, settingsManager, noExtensions: true,
		extensionFactories: [pi => {
			pi.registerCommand("handled", { handler: async () => {} });
			pi.on("session_before_compact", async ({ preparation: { firstKeptEntryId, tokensBefore } }) => {
				await beforeCompact;
				return { compaction: { summary: "Earlier work", firstKeptEntryId, tokensBefore } };
			});
		}],
	});
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd: dir, agentDir: dir, authStorage, modelRegistry, model: provider.getModel(),
		settingsManager, resourceLoader, sessionManager: SessionManager.inMemory(dir),
	});
	t.after(() => session.dispose());
	session.agent.streamFunction = provider.streamSimple;
	const events: unknown[] = [];
	session.subscribe(event => {
		switch (event.type) {
			case "agent_end": events.push(event.willRetry ? "end:retry" : "end"); break;
			case "agent_settled": events.push(event); break;
			case "auto_retry_start":
			case "auto_retry_end":
			case "compaction_start":
			case "compaction_end": events.push(event.type); break;
		}
	});
	function check(requests: number, ...expected: unknown[]) {
		assert.equal(provider.state.callCount, requests);
		assert.deepEqual(events, expected);
	}
	return { session, provider, check };
}

test("each successive prompt settles before returning", async t => {
	const { session, provider, check } = await open(t);
	provider.setResponses([done, done]);
	await session.prompt("one");
	check(1, "end", settled);
	await session.prompt("two");
	check(2, "end", settled, "end", settled);
});

test("a failed final bash flush still settles before prompt rejects", async t => {
	const { session, provider, check } = await open(t);
	provider.setResponses([done]);
	session.subscribe(event => {
		if (event.type === "agent_end") {
			t.mock.method(session, "flushPendingBashMessages", () => {
				check(1, "end");
				throw new Error("flush failed");
			});
		}
	});
	await assert.rejects(session.prompt("go"), /flush failed/);
	check(1, "end", settled);
});

test("an extension can start a run without prompt()", async t => {
	const { session, provider, check } = await open(t);
	provider.setResponses([done]);
	await session.sendCustomMessage({ customType: "job", content: "ready", display: false }, { triggerTurn: true });
	check(1, "end", settled);
});

test("stop during a stream leaves queued work alone", async t => {
	const { session, provider, check } = await open(t);
	provider.setResponses([async () => {
		await session.followUp("later");
		void session.abort();
		return done;
	}]);
	await session.prompt("go");
	assert.deepEqual(session.getFollowUpMessages(), ["later"]);
	check(1, "end", stopped);
});

test("stop at agent_end prevents a pending retry without changing willRetry", async t => {
	const { session, provider, check } = await open(t);
	provider.setResponses([busy, done]);
	session.subscribe(event => {
		if (event.type === "agent_end") void session.abort();
	});
	await session.prompt("go");
	check(1, "end:retry", stopped);
});

for (const action of ["abort", "abort_retry", "synchronous abort_retry"] as const) {
	test(`${action} cancels backoff`, async t => {
		const { session, provider, check } = await open(t);
		provider.setResponses([busy, done]);
		session.subscribe(event => {
			if (event.type !== "auto_retry_start") return;
			if (action === "synchronous abort_retry") session.abortRetry();
			else queueMicrotask(() => action === "abort" ? void session.abort() : session.abortRetry());
		});
		await session.prompt("go");
		check(1, ...retry, "auto_retry_end", stopped);
	});
}

test("a throwing retry listener leaves no active backoff after settlement", async t => {
	const { session, provider, check } = await open(t);
	provider.setResponses([busy]);
	session.subscribe(event => {
		if (event.type === "auto_retry_start") throw new Error("retry listener failed");
	});
	await assert.rejects(session.prompt("go"), /retry listener failed/);
	assert.equal(session.isRetrying, false);
	assert.equal(session.retryAttempt, 0);
	check(1, ...retry, settled);
});

for (const exhausted of [false, true]) {
	test(`retry ${exhausted ? "exhausted" : "succeeds"}`, async t => {
		const { session, provider, check } = await open(t);
		provider.setResponses([busy, exhausted ? busy : done]);
		await session.prompt("go");
		const last = exhausted ? ["end", "auto_retry_end"] : ["auto_retry_end", "end"];
		check(2, ...retry, ...last, settled);
	});
}

for (const outcome of ["continues", "stopped", "stopped before continuation"]) {
	test(`overflow compaction ${outcome}`, async t => {
		const { session, provider, check } = await open(t);
		provider.setResponses([full, done]);
		session.subscribe(event => {
			if (outcome === "stopped" && event.type === "compaction_start") void session.abort();
			if (outcome === "stopped before continuation" && event.type === "compaction_end") {
				queueMicrotask(() => void session.abort());
			}
		});
		await session.prompt("go");
		if (outcome !== "continues") check(1, ...compact, stopped);
		else check(2, ...compact, "end", settled);
	});
}

for (const streamingBehavior of ["steer", "followUp"] as const) {
	test(`${streamingBehavior} while streaming shares the original settlement`, async t => {
		const { session, provider, check } = await open(t);
		provider.setResponses([async () => {
			await session.prompt("next", { streamingBehavior });
			return done;
		}, done]);
		await session.prompt("go");
		check(2, "end", settled);
	});
}

for (const failed of [false, true]) {
	test(`follow-up at agent_end ${failed ? "stays queued after error" : "runs before settlement"}`, async t => {
		const { session, provider, check } = await open(t);
		provider.setResponses([failed ? fauxAssistantMessage("", { stopReason: "error" }) : done, done]);
		session.subscribe(event => {
			if (event.type === "agent_end" && provider.state.callCount === 1) return session.followUp("next");
		});
		await session.prompt("go");
		assert.deepEqual(session.getFollowUpMessages(), failed ? ["next"] : []);
		if (failed) check(1, "end", settled);
		else check(2, "end", "end", settled);
	});
}

for (const failed of [false, true]) {
	test(`stop with a queued follow-up at a ${failed ? "failed" : "successful"} end`, async t => {
		const { session, provider, check } = await open(t);
		provider.setResponses([failed ? fauxAssistantMessage("", { stopReason: "error" }) : done]);
		session.subscribe(async event => {
			if (event.type !== "agent_end") return;
			await session.followUp("later");
			void session.abort();
		});
		await session.prompt("go");
		assert.deepEqual(session.getFollowUpMessages(), ["later"]);
		check(1, "end", failed ? settled : stopped);
	});
}

test("session transition at agent_end does not cancel a completed answer", async t => {
	const { session, provider, check } = await open(t);
	provider.setResponses([done]);
	session.subscribe(event => {
		if (event.type === "agent_end") void session.abort("programmatic");
	});
	await session.prompt("go");
	check(1, "end", settled);
});

for (const recovery of ["backoff", "compaction"]) {
	test(`overlap during ${recovery} settles only when the second stream ends`, { timeout: 5000 }, async t => {
		const started = Promise.withResolvers<void>();
		const { session, provider, check } = await open(t, started.promise);
		const release = Promise.withResolvers<void>();
		const overflow = recovery === "compaction";
		provider.setResponses([overflow ? full : busy, async () => {
			started.resolve();
			await release.promise;
			return done;
		}]);
		// Hold the first continuation until the second prompt owns the agent.
		if (!overflow) t.mock.timers.enable({ apis: ["setTimeout"] });
		let second!: Promise<void>;
		session.subscribe(event => {
			if (event.type === (overflow ? "compaction_start" : "auto_retry_start")) {
				second = session.prompt("second");
			}
		});
		const first = session.prompt("first");
		await started.promise;
		if (!overflow) t.mock.timers.tick(1);
		await assert.rejects(first, /already processing/);
		const before = overflow ? compact : retry;
		check(2, ...before);
		release.resolve();
		await second;
		check(2, ...before, ...(overflow ? [] : ["auto_retry_end"]), "end", settled);
	});
}

for (const outcome of [
	"stop before run", "stop during recovery", "stop at recovery end", "stop before start",
	"stop at preflight result", "end listener failure", "hook failure",
]) {
	test(`recovery before prompt with ${outcome}`, async t => {
		const { session, provider, check } = await open(t);
		const user = { role: "user" as const, content: "earlier", timestamp: 1 };
		session.agent.state.messages = [user, full];
		session.sessionManager.appendMessage(user);
		session.sessionManager.appendMessage(full);
		if (outcome === "stop before run") {
			session.subscribe(event => {
				if (event.type === "compaction_start") void session.abort();
			});
			await session.prompt("new");
			check(0, "compaction_start", "compaction_end", stopped);
			return;
		}
		provider.setResponses([() => {
			if (outcome === "stop during recovery") void session.abort();
			return done;
		}, done]);
		if (outcome === "stop at recovery end") {
			session.subscribe(event => {
				if (event.type === "agent_end") void session.abort();
			});
		}
		if (outcome === "stop before start") {
			const before = session.extensionRunner.emitBeforeAgentStart.bind(session.extensionRunner);
			t.mock.method(session.extensionRunner, "emitBeforeAgentStart", async (...args: Parameters<typeof before>) => {
				await session.abort();
				return before(...args);
			});
		}
		if (outcome.startsWith("stop")) {
			const preflightResult = outcome === "stop at preflight result" ? () => void session.abort() : undefined;
			await session.prompt("new", { preflightResult });
			check(1, "compaction_start", "compaction_end", "end", stopped);
		} else if (outcome === "end listener failure") {
			// The agent reports the listener failure with a second end before rejecting.
			session.subscribe(event => {
				if (event.type === "agent_end") throw new Error("end listener failed");
			});
			await assert.rejects(session.prompt("new"), /end listener failed/);
			check(1, "compaction_start", "compaction_end", "end", "end", settled);
		} else {
			t.mock.method(session.extensionRunner, "emitBeforeAgentStart", async () => { throw new Error("hook failed"); });
			await assert.rejects(session.prompt("new"), /hook failed/);
			check(1, "compaction_start", "compaction_end", "end", settled);
		}
	});
}

test("handled commands and missing credentials do not start or settle a run", async t => {
	const { session, check } = await open(t);
	await session.prompt("/handled");
	t.mock.method(session.modelRegistry, "hasConfiguredAuth", () => false);
	await assert.rejects(session.prompt("new"), /API key/i);
	check(0);
});

test("cut text settles after all queued continuations", async t => {
	const { session, provider, check } = await open(t);
	const cut = fauxAssistantMessage("part", { stopReason: "length" });
	provider.setResponses([cut, cut, done]);
	session.subscribe(event => {
		if (event.type === "turn_end" && event.message.role === "assistant" && event.message.stopReason === "length") {
			return session.followUp("Continue");
		}
	});
	await session.prompt("go");
	check(3, "end", settled);
});

test("a direct agent stop still reports the aborted answer", async t => {
	const { session, provider, check } = await open(t);
	provider.setResponses([() => {
		session.agent.abort();
		return done;
	}]);
	await session.prompt("go");
	check(1, "end", stopped);
});

test("a failing end listener cannot lose a streaming stop", async t => {
	const { session, provider, check } = await open(t);
	provider.setResponses([() => {
		void session.abort();
		return done;
	}]);
	session.subscribe(event => {
		if (event.type === "agent_end") throw new Error("end failed");
	});
	await assert.rejects(session.prompt("go"), /end failed/);
	check(1, "end", "end", stopped);
});

test("a stop before the first request settles the accepted prompt", async t => {
	const { session, check } = await open(t);
	await session.prompt("go", { preflightResult: () => void session.abort() });
	check(0, stopped);
});

test("manual compaction settles after reconnecting the interrupted stream", async t => {
	const release = Promise.withResolvers<void>();
	const { session, provider, check } = await open(t, release.promise);
	let compaction!: Promise<unknown>;
	provider.setResponses([() => {
		compaction = session.compact();
		return done;
	}, done]);
	let next: Promise<void> | undefined;
	session.subscribe(event => {
		if (event.type === "agent_settled" && event.aborted) next = session.prompt("next");
	});
	await session.prompt("go");
	check(1, "compaction_start");
	release.resolve();
	await compaction;
	await next;
	check(2, "compaction_start", "compaction_end", stopped, "end", settled);
});

test("a failed manual compaction start reconnects before settlement", async t => {
	const { session, provider, check } = await open(t);
	let failure!: Promise<void>;
	provider.setResponses([() => {
		failure = assert.rejects(session.compact(), /start failed/);
		return done;
	}, done]);
	session.subscribe(event => {
		if (event.type === "compaction_start") throw new Error("start failed");
	});
	await session.prompt("go");
	await failure;
	assert.equal(session.isCompacting, false);
	await session.prompt("next");
	check(2, "compaction_start", "compaction_end", stopped, "end", settled);
});

for (const [change, fails] of [
	["newSession", false], ["newSession", true], ["switchSession", false], ["switchSession", true],
] as const) {
	test(`${change} holds settlement until reconnection on ${fails ? "failure" : "success"}`, { timeout: 5000 }, async t => {
		const { session, provider, check } = await open(t);
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		async function pause() {
			started.resolve();
			await release.promise;
			if (fails) throw new Error("setup failed");
		}
		let changing!: Promise<boolean>;
		if (change === "switchSession") {
			t.mock.method(session.sessionManager, "setSessionFile", () => {});
			t.mock.method(session, "emitSessionStartWithLegacySwitch", pause);
		}
		provider.setResponses([() => {
			changing = change === "newSession" ? session.newSession({ setup: pause }) : session.switchSession("other");
			return done;
		}, done]);
		await session.prompt("go");
		await started.promise;
		check(1, "end");
		release.resolve();
		if (fails) await assert.rejects(changing, /setup failed/);
		else await changing;
		check(1, "end", stopped);
		await session.prompt("next");
		check(2, "end", stopped, "end", settled);
	});
}

test("a newer completed prompt supersedes a stop during overflow recovery", { timeout: 5000 }, async t => {
	const release = Promise.withResolvers<void>();
	const started = Promise.withResolvers<void>();
	const { session, provider, check } = await open(t, release.promise);
	provider.setResponses([full, done]);
	session.subscribe(event => {
		if (event.type === "compaction_start") started.resolve();
	});
	const first = session.prompt("first");
	await started.promise;
	await session.abort();
	await session.prompt("second");
	check(2, "end", "compaction_start", "end");
	release.resolve();
	await first;
	check(2, "end", "compaction_start", "end", "compaction_end", settled);
});

for (const action of ["abortCompaction", "synchronous abortCompaction", "abort and abortCompaction"]) {
	test(`${action} during overflow recovery when compaction returns false`, async t => {
		const { session, provider, check } = await open(t);
		provider.setResponses([full, done]);
		session.subscribe(event => {
			if (event.type !== "compaction_start") return;
			if (action === "synchronous abortCompaction") return session.abortCompaction();
			queueMicrotask(() => {
				if (action === "abort and abortCompaction") void session.abort();
				session.abortCompaction();
			});
		});
		await session.prompt("go");
		check(1, ...compact, stopped);
	});
}

test("a throwing compaction start listener still rejects and clears the controller", async t => {
	const { session, provider, check } = await open(t);
	provider.setResponses([full]);
	session.subscribe(event => {
		if (event.type === "compaction_start") throw new Error("compaction listener failed");
	});
	await assert.rejects(session.prompt("go"), /compaction listener failed/);
	assert.equal(session.isCompacting, false);
	check(1, "end", "compaction_start", settled);
});

test("a throwing settlement listener cannot mask a prompt failure or starve later listeners", async t => {
	const { session, provider, check } = await open(t);
	provider.setResponses([done]);
	const received: unknown[] = [];
	session.subscribe(event => {
		if (event.type === "agent_end") {
			assert.ok(session._activeTurnLatency);
			t.mock.method(session, "flushPendingBashMessages", () => { throw new Error("flush failed"); });
		}
		if (event.type === "agent_settled") throw new Error("listener failed");
	});
	session.subscribe(event => {
		if (event.type === "agent_settled") received.push(event);
	});
	await assert.rejects(session.prompt("go"), /flush failed/);
	assert.deepEqual(received, [settled]);
	assert.equal(session._activeTurnLatency, undefined);
	check(1, "end", settled);
});

test("a newer prompt finishes before the original backoff expires", { timeout: 5000 }, async t => {
	const { session, provider, check } = await open(t);
	provider.setResponses([busy, done]);
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const waiting = Promise.withResolvers<void>();
	session.subscribe(event => {
		if (event.type === "auto_retry_start") waiting.resolve();
	});
	const first = session.prompt("first");
	await waiting.promise;
	await session.prompt("second");
	check(2, ...retry, "auto_retry_end", "end");
	t.mock.timers.tick(1);
	await assert.rejects(first, /Cannot continue from message role: assistant/);
	check(2, ...retry, "auto_retry_end", "end", settled);
});
