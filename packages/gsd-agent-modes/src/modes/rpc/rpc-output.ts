import type { Writable } from "node:stream";
import type { AgentSessionEvent } from "@gsd/agent-core";

export function waitForDrain(stream: Writable): void | Promise<void> {
	if (!stream.writableNeedDrain || stream.destroyed) return;
	return new Promise<void>((resolve) => {
		const done = () => {
			stream.off("drain", done);
			stream.off("close", done);
			resolve();
		};
		stream.once("drain", done);
		stream.once("close", done);
	});
}

export function rpcSessionEvent(event: AgentSessionEvent) {
	if (event.type !== "message_update") return event;
	// The top-level message already carries the snapshot. Keep SDK events intact.
	return { ...event, assistantMessageEvent: { ...event.assistantMessageEvent, partial: undefined } };
}
