import assert from "node:assert/strict";
import { test } from "node:test";
import { AgentSessionEventsModule } from "./agent-session-events.js";
import type { AgentSessionHost } from "./agent-session-host.js";

test("agent events wait for async subscribers while notifying all listeners", async () => {
	const events = new AgentSessionEventsModule({
		_eventListeners: [],
		_extensionRunner: { emit() {} },
	} as unknown as AgentSessionHost);
	let release!: () => void;
	const blocked = new Promise<void>((resolve) => { release = resolve; });
	const calls: string[] = [];
	events.subscribe(() => blocked);
	events.subscribe(() => { calls.push("notified"); });

	const handled = events.handleAgentEvent({ type: "agent_start" }).then(() => calls.push("handled"));
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.deepEqual(calls, ["notified"]);
	release();
	await handled;
	assert.deepEqual(calls, ["notified", "handled"]);
});
