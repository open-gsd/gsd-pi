import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { waitForDrain } from "./rpc-output.js";

for (const signal of ["drain", "close"]) {
	test(`RPC waits for ${signal} when the reader stalls and removes both listeners`, async () => {
		const stream = new PassThrough({ highWaterMark: 1 });
		assert.equal(waitForDrain(stream), undefined);
		assert.equal(stream.write("record\n"), false);
		const waiting = waitForDrain(stream);
		assert.ok(waiting);
		let settled = false;
		waiting.then(() => { settled = true; });
		await new Promise<void>((resolve) => setImmediate(resolve));
		assert.equal(settled, false);
		if (signal === "drain") stream.resume();
		else stream.destroy();
		await waiting;
		assert.equal(stream.listenerCount("drain"), 0);
		assert.equal(stream.listenerCount("close"), 0);
	});
}
