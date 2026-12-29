import assert from "node:assert/strict";
import test from "node:test";
import { Agent } from "@gsd/pi-agent-core";
import { createFauxCore, fauxAssistantMessage } from "@gsd/pi-ai";
import { SessionManager } from "@gsd/pi-coding-agent";
import type { AgentSessionHost } from "./agent-session-host.js";
import type { AgentSessionEvent } from "./agent-session-types.js";
import { AgentSessionEventsModule } from "./agent-session-events.js";
import { AgentSessionPromptModule } from "./agent-session-prompt.js";

function harness({ retry = true, baseDelayMs = 0 }: { retry?: boolean; baseDelayMs?: number } = {}) {
  const provider = createFauxCore({ provider: "fixture", models: [{ id: "local", provider: "fixture" }] });
  const agent = new Agent({ streamFn: provider.streamSimple, initialState: { model: provider.getModel() } });
  let flushing = 0;
  const host = {
    agent, sessionManager: SessionManager.inMemory(), _retryAttempt: 0,
    _steeringMessages: [], _followUpMessages: [], _pendingNextTurnMessages: [], _eventListeners: [],
    _extensionRunner: { emit: async () => {}, emitMessageEnd: async () => {}, emitBoundary: async () => {} },
    settingsManager: { getRetrySettings: () => ({ enabled: retry, maxRetries: 1, baseDelayMs }) },
    markFirstStreamActivity() {}, markTurnLatency() {}, flushPendingBashMessages() { flushing++; },
    get model() { return agent.state.model; }, get isStreaming() { return agent.state.isStreaming; },
    get sessionId() { return host.sessionManager.getSessionId(); },
    checkCompaction: async () => false,
  } as unknown as AgentSessionHost;
  const prompt = new AgentSessionPromptModule(host);
  const events = new AgentSessionEventsModule(host);
  host.canPrepareRetry = prompt.canPrepareRetry.bind(prompt);
  host.emit = events.emit.bind(events);
  host.emitQueueUpdate = events.emitQueueUpdate.bind(events);
  agent.subscribe(events.handleAgentEvent);
  const observed: AgentSessionEvent[] = [];
  events.subscribe(event => { observed.push(event); });
  const run = (text = "First") => prompt.runAgentPrompt({ role: "user", content: text, timestamp: Date.now() });
  const settled = () => observed.filter(event => event.type === "agent_settled");
  return { provider, agent, host, prompt, events, observed, run, settled, flushing: () => flushing };
}

const failure = () => fauxAssistantMessage("", { stopReason: "error", errorMessage: "503 Service Unavailable" });
const success = () => fauxAssistantMessage("OK");

test("successful logical run settles exactly once after attempt and pending persistence", async () => {
  const h = harness();
  h.provider.setResponses([success()]);
  const snapshots: { streaming: boolean; flushed: number }[] = [];
  h.events.subscribe(event => { if (event.type === "agent_settled") snapshots.push({ streaming: h.agent.state.isStreaming, flushed: h.flushing() }); });
  await h.run();
  assert.deepEqual(h.settled(), [{ type: "agent_settled", aborted: false }]);
  assert.equal(h.observed.at(-1)?.type, "agent_settled");
  assert.deepEqual(snapshots, [{ streaming: false, flushed: 1 }]);
  assert.equal(h.provider.state.callCount, 1);
});

test("retry success and exhaustion settle only after final attempt", async () => {
  for (const second of [success(), failure()]) {
    const h = harness();
    h.provider.setResponses([failure(), second]);
    await h.run();
    assert.deepEqual(h.observed.filter(e => e.type === "agent_end").map(e => e.type === "agent_end" && e.willRetry), [true, false]);
    assert.deepEqual(h.settled(), [{ type: "agent_settled", aborted: false }]);
    assert.equal(h.observed.at(-1)?.type, "agent_settled");
    assert.equal(h.provider.state.callCount, 2);
  }
});

test("retry cancellation settles aborted even without another agent_end", async () => {
  const h = harness({ baseDelayMs: 2000 });
  h.provider.setResponses([failure(), success()]);
  h.events.subscribe(event => { if (event.type === "auto_retry_start") h.prompt.abortRetry(); });
  await h.run();
  assert.equal(h.provider.state.callCount, 1);
  assert.deepEqual(h.settled(), [{ type: "agent_settled", aborted: true }]);
  assert.equal(h.observed.at(-1)?.type, "agent_settled");
});

test("low-level provider abort settles true and next unrelated run settles false", async () => {
  const h = harness();
  h.provider.setResponses([() => { h.agent.abort("user"); return success(); }, success()]);
  await h.run();
  await h.run("Second");
  assert.deepEqual(h.settled(), [{ type: "agent_settled", aborted: true }, { type: "agent_settled", aborted: false }]);
});

test("compaction continuation settles after its final attempt, not the first agent_end", async () => {
  const h = harness();
  h.provider.setResponses([success(), success()]);
  let compact = true;
  h.host.checkCompaction = async () => {
    if (!compact) return false;
    compact = false;
    h.agent.state.messages = h.agent.state.messages.slice(0, -1);
    assert.equal(h.settled().length, 0);
    return true;
  };
  await h.run();
  assert.equal(h.provider.state.callCount, 2);
  assert.deepEqual(h.settled(), [{ type: "agent_settled", aborted: false }]);
});

test("overlapping run during idle post-attempt recovery is refused, no duplicate settlement", async t => {
  const h = harness();
  h.provider.setResponses([success(), success()]);
  let release!: () => void;
  let reached!: () => void;
  const inRecovery = new Promise<void>(resolve => { reached = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  t.after(release);
  let checks = 0;
  h.host.checkCompaction = async () => { if (checks++ === 0) { reached(); await blocked; } return false; };
  const running = h.run();
  await inRecovery;
  assert.equal(h.agent.state.isStreaming, false);
  await assert.rejects(h.run("Should not overlap"), /already processing|already settling/);
  release();
  await running;
  assert.equal(h.provider.state.callCount, 1);
  assert.deepEqual(h.settled(), [{ type: "agent_settled", aborted: false }]);
});


test("accepted follow-up after the final low-level end drains before settlement", async () => {
  const h = harness();
  h.provider.setResponses([success(), success()]);
  let queued = false;
  h.events.subscribe(async event => {
    if (event.type === "agent_end" && !queued) {
      queued = true;
      await h.prompt.queueFollowUp("Late follow-up");
    }
  });
  await h.run();
  assert.equal(h.provider.state.callCount, 2);
  assert.equal(h.agent.hasQueuedMessages(), false);
  assert.deepEqual(h.settled(), [{ type: "agent_settled", aborted: false }]);
});

test("hard abort during idle recovery waits for settlement and suppresses further provider requests", async t => {
  const h = harness();
  h.provider.setResponses([success(), success()]);
  let reached!: () => void;
  let release!: () => void;
  const inRecovery = new Promise<void>(resolve => { reached = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  t.after(release);
  h.host.checkCompaction = async () => { reached(); await blocked; return true; };
  const run = h.run();
  await inRecovery;
  let abortReturned = false;
  const abort = h.prompt.abort("user").then(() => { abortReturned = true; });
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(abortReturned, false);
  release();
  await Promise.all([run, abort]);
  assert.equal(h.provider.state.callCount, 1);
  assert.deepEqual(h.settled(), [{ type: "agent_settled", aborted: true }]);
});

test("transition guard prevents a replacement owner until transition completes", async () => {
  const h = harness();
  h.provider.setResponses([success()]);
  h.prompt.noteOwnerTransition("starting");
  await assert.rejects(h.run(), /owner is changing/);
  assert.equal(h.settled().length, 0);
  h.prompt.noteOwnerTransition("settled");
  await h.run();
  assert.deepEqual(h.settled(), [{ type: "agent_settled", aborted: false }]);
});

test("invalid continuation is not mistaken for an actual agent run", async () => {
  const h = harness();
  await assert.rejects(h.prompt.continueAgentRun());
  assert.equal(h.settled().length, 0);
  h.provider.setResponses([success()]);
  await h.run();
  assert.deepEqual(h.settled(), [{ type: "agent_settled", aborted: false }]);
});


test("preflight captured before a completed owner transition cannot start in the replacement session", async t => {
  const h = harness();
  let release!: () => void;
  let reached!: () => void;
  const started = new Promise<void>(resolve => { reached = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  t.after(release);
  h.host.repairPlaceholderModel = async () => { reached(); await blocked; };
  const preflight = h.prompt.prompt("Old owner text");
  await started;
  h.prompt.noteOwnerTransition("starting");
  h.prompt.noteOwnerTransition("settled");
  release();
  await assert.rejects(preflight, /owner is changing or changed/);
  assert.equal(h.provider.state.callCount, 0);
  assert.deepEqual(h.settled(), []);
});

test("cancellation while before-agent-start is pending does not dispatch or consume queued context", async t => {
  const h = harness();
  let release!: () => void;
  let reached!: () => void;
  const started = new Promise<void>(resolve => { reached = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  t.after(release);
  h.host.repairPlaceholderModel = async () => {};
  h.host.beginTurnLatency = () => undefined;
  h.host.finishTurnLatency = () => {};
  h.host.findLastAssistantMessage = () => undefined;
  Object.assign(h.host, {
    modelRegistry: { hasConfiguredAuth: () => true },
    _baseSystemPromptOptions: {},
    _extensionRunner: {
      hasHandlers: () => false,
      emitBeforeAgentStart: async () => { reached(); await blocked; return {}; },
    },
  });
  const pending = { role: "custom" as const, customType: "pending", content: "Context", display: false, timestamp: 1 };
  h.host._pendingNextTurnMessages = [pending];
  const accepted: boolean[] = [];
  const preflight = h.prompt.prompt("Cancelled before dispatch", { expandPromptTemplates: false, preflightResult: result => { accepted.push(result); } });
  await started;
  const abort = h.prompt.abort("user");
  release();
  await Promise.all([preflight, abort]);
  assert.deepEqual(accepted, [false]);
  assert.deepEqual(h.host._pendingNextTurnMessages, [pending]);
  assert.equal(h.provider.state.callCount, 0);
  assert.deepEqual(h.settled(), []);
});


test("full owner abort during retry cannot trigger compaction or another provider request", async () => {
  const h = harness({ baseDelayMs: 2000 });
  h.provider.setResponses([failure(), success()]);
  let checks = 0;
  let aborted: Promise<void> | undefined;
  h.host.checkCompaction = async () => { checks++; return true; };
  h.events.subscribe(event => { if (event.type === "auto_retry_start") aborted = h.prompt.abort("user"); });
  await h.run();
  await aborted;
  assert.equal(checks, 0);
  assert.equal(h.provider.state.callCount, 1);
  assert.deepEqual(h.settled(), [{ type: "agent_settled", aborted: true }]);
});

test("retry-only cancellation preserves existing independent compaction recovery and settles its final outcome", async () => {
  const h = harness({ baseDelayMs: 2000 });
  h.provider.setResponses([failure(), success()]);
  let checks = 0;
  h.host.checkCompaction = async () => { assert.equal(h.settled().length, 0); return ++checks === 1; };
  h.events.subscribe(event => { if (event.type === "auto_retry_start") h.prompt.abortRetry(); });
  await h.run();
  assert.equal(checks, 2);
  assert.equal(h.provider.state.callCount, 2);
  assert.deepEqual(h.settled(), [{ type: "agent_settled", aborted: false }]);
});

test("explicit deferred extension trigger starts a fresh turn only after prior logical settlement", async t => {
  const h = harness();
  h.provider.setResponses([success(), success()]);
  let reached!: () => void;
  let release!: () => void;
  const inRecovery = new Promise<void>(resolve => { reached = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  t.after(release);
  let checks = 0;
  h.host.checkCompaction = async () => { if (checks++ === 0) { reached(); await blocked; } return false; };
  const first = h.run();
  await inRecovery;
  const deferred = h.prompt.sendCustomMessage({ customType: "fallback", content: "Continue execution.", display: false }, { triggerTurn: true }, true);
  assert.equal(h.provider.state.callCount, 1);
  assert.deepEqual(h.settled(), []);
  release();
  await Promise.all([first, deferred]);
  assert.equal(h.provider.state.callCount, 2);
  assert.deepEqual(h.settled(), [{ type: "agent_settled", aborted: false }, { type: "agent_settled", aborted: false }]);
  assert.deepEqual(h.observed.filter(e => ["agent_start", "agent_settled"].includes(e.type)).map(e => e.type),
    ["agent_start", "agent_settled", "agent_start", "agent_settled"]);
});

test("deferred extension trigger is invalidated on whole-owner cancellation", async t => {
  const h = harness();
  h.provider.setResponses([success(), success()]);
  let reached!: () => void;
  let release!: () => void;
  const inRecovery = new Promise<void>(resolve => { reached = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  t.after(release);
  h.host.checkCompaction = async () => { reached(); await blocked; return false; };
  const first = h.run();
  await inRecovery;
  const deferred = assert.rejects(h.prompt.sendCustomMessage({ customType: "fallback", content: "Continue", display: false }, { triggerTurn: true }, true), /cancelled with its prior owner/);
  const abort = h.prompt.abort("user");
  release();
  await Promise.all([first, deferred, abort]);
  assert.equal(h.provider.state.callCount, 1);
  assert.deepEqual(h.settled(), [{ type: "agent_settled", aborted: true }]);
});


test("awaitable extension context cannot deadlock its own pending recovery", async () => {
  const h = harness();
  h.provider.setResponses([success()]);
  h.host.checkCompaction = async () => {
    await assert.rejects(h.prompt.sendCustomMessage({ customType: "awaited", content: "Reentrant", display: false }, { triggerTurn: true }), /already settling/);
    return false;
  };
  await h.run();
  assert.equal(h.provider.state.callCount, 1);
  assert.deepEqual(h.settled(), [{ type: "agent_settled", aborted: false }]);
});


test("settlement listeners observe idle and cannot start a second owner during notification", async () => {
  const h = harness();
  h.provider.setResponses([success(), success()]);
  let busy = false;
  const idleSnapshots: boolean[] = [];
  h.events.subscribe(async event => {
    if (event.type !== "agent_settled") return;
    const abort = h.prompt.abort("user"); // Already settled; must not deadlock.
    const refused = assert.rejects(h.run("Reentrant"), /already settling/);
    await Promise.all([abort, refused]);
    busy = true;
  });
  h.events.subscribe(event => { if (event.type === "agent_settled") idleSnapshots.push(!h.agent.state.isStreaming); });
  await h.run();
  assert.equal(busy, true);
  assert.deepEqual(idleSnapshots, [true]);
  assert.equal(h.provider.state.callCount, 1);
  assert.deepEqual(h.settled(), [{ type: "agent_settled", aborted: false }]);
});


test("a visible settlement admits the next prompt despite previous listener backpressure", async t => {
  const h = harness();
  h.provider.setResponses([success(), success()]);
  let visible!: () => void;
  let release!: () => void;
  const firstSettlement = new Promise<void>(resolve => { visible = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  t.after(release);
  let settledCount = 0;
  h.events.subscribe(async event => {
    if (event.type === "agent_settled" && settledCount++ === 0) { visible(); await blocked; }
  });
  let firstDone = false;
  const first = h.run().then(() => { firstDone = true; });
  await firstSettlement;
  await h.run("Next after visible settlement");
  assert.equal(firstDone, false);
  assert.equal(h.provider.state.callCount, 2);
  assert.deepEqual(h.settled(), [{ type: "agent_settled", aborted: false }, { type: "agent_settled", aborted: false }]);
  release();
  await first;
});

test("abort during synchronous settlement dispatch invalidates an admitted deferred extension trigger", async t => {
  const h = harness();
  h.provider.setResponses([success(), success()]);
  let reached!: () => void;
  let releaseRecovery!: () => void;
  const inRecovery = new Promise<void>(resolve => { reached = resolve; });
  const blockedRecovery = new Promise<void>(resolve => { releaseRecovery = resolve; });
  t.after(releaseRecovery);
  h.host.checkCompaction = async () => { reached(); await blockedRecovery; return false; };
  h.events.subscribe(event => { if (event.type === "agent_settled") void h.prompt.abort("user"); });
  const first = h.run();
  await inRecovery;
  const deferred = assert.rejects(h.prompt.sendCustomMessage({ customType: "fallback", content: "Continue", display: false }, { triggerTurn: true }, true), /cancelled with its prior owner/);
  releaseRecovery();
  await Promise.all([first, deferred]);
  assert.equal(h.provider.state.callCount, 1);
  assert.deepEqual(h.settled(), [{ type: "agent_settled", aborted: false }]);
});

test("whole-owner abort during async preflight prevents a same-generation late admission", async t => {
  const h = harness();
  let reached!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { reached = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  t.after(release);
  h.host.repairPlaceholderModel = async () => { reached(); await blocked; };
  const preflight = assert.rejects(h.prompt.prompt("Cancelled preflight"), /cancelled before admission/);
  await started;
  await h.prompt.abort("user");
  release();
  await preflight;
  assert.equal(h.provider.state.callCount, 0);
  assert.deepEqual(h.settled(), []);
});

function enableOrdinaryPrompt(h: ReturnType<typeof harness>) {
  h.host.repairPlaceholderModel = async () => {};
  h.host.beginTurnLatency = () => undefined;
  h.host.finishTurnLatency = () => {};
  h.host.findLastAssistantMessage = () => undefined;
  Object.assign(h.host, {
    modelRegistry: { hasConfiguredAuth: () => true },
    _baseSystemPromptOptions: { customPrompt: "Fixture" },
    _extensionRunner: {
      ...h.host._extensionRunner,
      hasHandlers: () => false,
      emitBeforeAgentStart: async () => ({ systemPromptOptions: { customPrompt: "Fixture", cwd: process.cwd() } }),
    },
  });
  return (text: string) => h.prompt.prompt(text, { expandPromptTemplates: false });
}

for (const streamingBehavior of [undefined, "followUp", "steer"] as const) {
  test(`explicit prompt after low-level idle waits for prior settlement without overlapping (${streamingBehavior ?? "default"})`, async t => {
    const h = harness();
    enableOrdinaryPrompt(h);
    h.provider.setResponses([success(), success()]);
    let release!: () => void;
    let reached!: () => void;
    const inRecovery = new Promise<void>(resolve => { reached = resolve; });
    const blocked = new Promise<void>(resolve => { release = resolve; });
    t.after(release);
    let checks = 0;
    h.host.checkCompaction = async () => { if (checks++ === 0) { reached(); await blocked; } return false; };
    const first = h.run();
    await inRecovery;
    await h.agent.waitForIdle();
    const second = h.prompt.prompt("Next after idle", { expandPromptTemplates: false, streamingBehavior });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(h.provider.state.callCount, 1);
    assert.equal(h.settled().length, 0);
    release();
    await Promise.all([first, second]);
    assert.equal(h.provider.state.callCount, 2);
    assert.deepEqual(h.observed.filter(e => ["agent_start", "agent_settled"].includes(e.type)).map(e => e.type),
      ["agent_start", "agent_settled", "agent_start", "agent_settled"]);
  });
}

test("an awaited same-owner ordinary prompt refuses reentry instead of deadlocking recovery", async () => {
  const h = harness();
  const prompt = enableOrdinaryPrompt(h);
  h.provider.setResponses([success()]);
  h.host.checkCompaction = async () => {
    await assert.rejects(prompt("Reentrant"), /already settling/);
    return false;
  };
  await h.run();
  assert.equal(h.provider.state.callCount, 1);
  assert.deepEqual(h.settled(), [{ type: "agent_settled", aborted: false }]);
});

for (const invalidation of ["abort", "transition"] as const) {
  test(`idle explicit prompt waiting on prior settlement cannot outlive ${invalidation}`, async t => {
    const h = harness();
    const prompt = enableOrdinaryPrompt(h);
    h.provider.setResponses([success(), success()]);
    let release!: () => void;
    let reached!: () => void;
    const inRecovery = new Promise<void>(resolve => { reached = resolve; });
    const blocked = new Promise<void>(resolve => { release = resolve; });
    t.after(release);
    h.host.checkCompaction = async () => { reached(); await blocked; return false; };
    const first = h.run();
    await inRecovery;
    const second = assert.rejects(prompt("Stale prompt"), invalidation === "abort" ? /cancelled before admission/ : /owner is changing or changed/);
    const abort = invalidation === "abort" ? h.prompt.abort("user") : undefined;
    if (invalidation === "transition") h.prompt.noteOwnerTransition("starting");
    release();
    await Promise.all([first, second, abort]);
    if (invalidation === "transition") h.prompt.noteOwnerTransition("settled");
    assert.equal(h.provider.state.callCount, 1);
    assert.equal(h.settled().length, 1);
  });
}

test("concurrent explicit idle waiters cannot both take over the same settled owner", async t => {
  const h = harness();
  const prompt = enableOrdinaryPrompt(h);
  h.provider.setResponses([success(), success(), success()]);
  let release!: () => void;
  let reached!: () => void;
  const inRecovery = new Promise<void>(resolve => { reached = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  t.after(release);
  let checks = 0;
  h.host.checkCompaction = async () => { if (checks++ === 0) { reached(); await blocked; } return false; };
  const first = h.run();
  await inRecovery;
  const next = prompt("Next");
  const duplicate = assert.rejects(prompt("Concurrent contender"), /already processing|already settling/);
  release();
  await Promise.all([first, next, duplicate]);
  assert.equal(h.provider.state.callCount, 2);
  assert.equal(h.settled().length, 2);
});

test("handled command remains immediate during logical idle and preserves same-owner reentry rejection", async () => {
  const h = harness();
  const prompt = enableOrdinaryPrompt(h);
  h.provider.setResponses([success()]);
  let handled = false;
  Object.assign(h.host._extensionRunner, {
    getCommand(name: string) {
      if (name !== "handled") return undefined;
      return { async handler() { await assert.rejects(prompt("Nested ordinary prompt"), /already settling/); handled = true; } };
    },
    createCommandContext: () => ({}),
  });
  h.host.checkCompaction = async () => {
    await h.prompt.prompt("/handled");
    assert.equal(handled, true);
    return false;
  };
  await h.run();
  assert.equal(h.provider.state.callCount, 1);
  assert.equal(h.settled().length, 1);
});

test("a delayed idle waiter cannot start after another contender already completed", async t => {
  const h = harness();
  const prompt = enableOrdinaryPrompt(h);
  h.provider.setResponses([success(), success(), success()]);
  let release!: () => void;
  let reached!: () => void;
  const inRecovery = new Promise<void>(resolve => { reached = resolve; });
  const blocked = new Promise<void>(resolve => { release = resolve; });
  t.after(release);
  let resumeRepair!: () => void;
  const delayedRepair = new Promise<void>(resolve => { resumeRepair = resolve; });
  t.after(resumeRepair);
  let repairs = 0;
  h.host.repairPlaceholderModel = async () => { if (++repairs === 2) await delayedRepair; };
  let checks = 0;
  h.host.checkCompaction = async () => { if (checks++ === 0) { reached(); await blocked; } return false; };
  const first = h.run();
  await inRecovery;
  const winner = prompt("Winner");
  const contender = assert.rejects(prompt("Delayed contender"), /Another prompt won admission/);
  release();
  await Promise.all([first, winner]);
  resumeRepair();
  await contender;
  assert.equal(h.provider.state.callCount, 2);
  assert.equal(h.settled().length, 2);
});
