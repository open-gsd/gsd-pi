import assert from "node:assert/strict";
import { test } from "node:test";
import { ProducerActivityFooterCache } from "./producer-activity-footer-cache.ts";
import type { RuntimeReader } from "./producer-activity-read.ts";

const availableEmpty = {
	schemaVersion: 1,
	readAt: "2026-11-07T12:00:00.000Z",
	availability: "available",
	completeness: "complete",
	basis: "memory",
	items: [],
	gaps: [],
};

function runner(handler: (name: string) => Promise<unknown>): RuntimeReader {
	return { getRuntimeReadHandler: (name) => async () => handler(name) };
}

test("snapshot is empty before any refresh and never performs I/O", () => {
	const cache = new ProducerActivityFooterCache();
	const snap = cache.snapshot();
	assert.deepEqual(snap.lines, []);
	assert.equal(snap.refreshedAt, null);
});

test("refresh fills the cache with one labelled line per producer", async () => {
	const cache = new ProducerActivityFooterCache();
	const applied = await cache.refresh(
		runner(async (name) => (name === "async_jobs_snapshot" ? availableEmpty : { ...availableEmpty, basis: "persisted" })),
		1000,
	);
	assert.equal(applied, true);
	const snap = cache.snapshot();
	assert.equal(snap.lines.length, 2);
	assert.equal(snap.refreshedAt, 1000);
});

test("a refresh that returns after invalidation is discarded, not applied", async () => {
	const cache = new ProducerActivityFooterCache();
	const pending = cache.refresh(
		runner(async () => {
			cache.invalidate();
			return availableEmpty;
		}),
		2000,
	);
	const applied = await pending;
	assert.equal(applied, false);
	assert.deepEqual(cache.snapshot().lines, []);
	assert.equal(cache.snapshot().refreshedAt, null);
});

test("no runner yields unavailable lines, never zero", async () => {
	const cache = new ProducerActivityFooterCache();
	await cache.refresh(null, 3000);
	const text = cache.snapshot().lines.map((l) => l.text).join(" | ");
	assert.ok(text.includes("unavailable"));
	assert.ok(!text.startsWith("0 "));
});

test("the facet line keeps each producer label and its unavailable qualifier", async () => {
	const cache = new ProducerActivityFooterCache();
	await cache.refresh(null, 4000);
	const lines = cache.snapshot().lines;
	assert.equal(lines.length, 2);
	assert.ok(lines.every((l) => l.text.startsWith("unavailable")));
	assert.deepEqual(lines.map((l) => l.label), ["async jobs", "subagent runs"]);
});

test("reset invalidates a refresh that is genuinely still in flight", async () => {
	const cache = new ProducerActivityFooterCache();
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const slowRunner: RuntimeReader = {
		getRuntimeReadHandler: () => async () => {
			await gate;
			return availableEmpty;
		},
	};
	const pending = cache.refresh(slowRunner, 8000);
	// The refresh is now suspended inside the runner read: a real in-flight read.
	cache.reset();
	release();
	const applied = await pending;
	assert.equal(applied, false, "an in-flight refresh must not publish after a session transition");
	assert.deepEqual(cache.snapshot().lines, []);
	assert.equal(cache.snapshot().refreshedAt, null);
});

test("each facet is its own line, so both labels survive independently of each other", async () => {
	const cache = new ProducerActivityFooterCache();
	await cache.refresh(null, 7000);
	const rows = cache.snapshot().lines.map((l) => `${l.label}: ${l.text}`);
	assert.equal(rows.length, 2, "one row per producer, never one shared string");
	assert.ok(rows[0]!.startsWith("async jobs:"));
	assert.ok(rows[1]!.startsWith("subagent runs:"));
	assert.ok(rows.every((r) => r.includes("unavailable")));
});

test("an older refresh finishing last cannot overwrite a newer session view", async () => {
	const cache = new ProducerActivityFooterCache();
	// One gate per refresh label. Every read of that refresh waits on the same gate,
	// so releasing a label completes all of its reads (the refresh issues four reads).
	const gates = new Map<string, { promise: Promise<void>; open: () => void }>();
	const gateFor = (label: string) => {
		let g = gates.get(label);
		if (!g) {
			let open!: () => void;
			const promise = new Promise<void>((resolve) => {
				open = resolve;
			});
			g = { promise, open };
			gates.set(label, g);
		}
		return g;
	};
	const runnerFor = (label: string): RuntimeReader => ({
		getRuntimeReadHandler: () => async () => {
			await gateFor(label).promise;
			return { ...availableEmpty, basis: "memory" };
		},
	});
	const older = cache.refresh(runnerFor("older"), 1000);
	const newer = cache.refresh(runnerFor("newer"), 2000);
	// The newer refresh completes first; the older one completes last.
	gateFor("newer").open();
	const newerApplied = await newer;
	gateFor("older").open();
	const olderApplied = await older;
	assert.equal(newerApplied, true, "the latest-started refresh publishes");
	assert.equal(olderApplied, false, "the older refresh must not overwrite the newer view");
	assert.equal(cache.snapshot().refreshedAt, 2000);
});

// Real owner-managed job mutations must drive a same-session snapshot refresh.
test("same owner async jobs refresh on start, completion, cancellation and eviction without rereading stored runs", async (t) => {
	const { AsyncJobManager } = await import("../../../../../src/resources/extensions/async-jobs/job-manager.ts");
	const { projectAsyncJobs } = await import("../../../../../src/resources/extensions/gsd/producer-activity-snapshot.ts");
	const cache = new ProducerActivityFooterCache();
	let now = 1000;
	let reads = 0;
	let storedReads = 0;
	const statuses = () => cache.snapshot().lines[0]?.detail;
	const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const manager = new AsyncJobManager({ evictionMs: 30, onJobsChanged: () => {
		cache.scheduleAsyncRefresh(() => ({ runner: runtime, nowMs: ++now }), () => {});
	} });
	t.after(() => manager.shutdown());
	const runtime = runner(async (name) => {
		if (name === "async_jobs_snapshot") { reads++; return projectAsyncJobs(manager.getAllJobs(), new Date(now).toISOString()); }
		storedReads++; return { ...availableEmpty, basis: "persisted" };
	});
	await cache.refresh(runtime, now);
	const pending: ((result: string) => void)[] = [];
	const one = manager.register("bash", "one", () => new Promise(resolve => pending.push(resolve)));
	const two = manager.register("bash", "two", () => new Promise(resolve => pending.push(resolve)));
	await flush();
	assert.equal(statuses(), "2 running");
	assert.equal(reads, 2, "two synchronous starts coalesce into one read");
	pending[0]!("done");
	await manager.getJob(one)!.promise;
	await flush();
	assert.equal(statuses(), "1 running, 1 completed");
	assert.equal(manager.cancel(two), "cancelled");
	await flush();
	assert.equal(statuses(), "1 completed, 1 cancelled");
	pending[1]!("settled after cancel");
	await manager.getJob(two)!.promise;
	t.mock.timers.tick(30);
	await flush();
	assert.equal(statuses(), "0 snapshot");
	assert.equal(storedReads, 1, "historical stored facet is not reread on async changes");
	assert.equal(cache.snapshot().storedRefreshedAt, 1000);
	assert.ok(cache.snapshot().refreshedAt! > 1000);
});

test("queued async refresh is discarded on reset; a suspended old-owner read cannot republish", async () => {
	const cache = new ProducerActivityFooterCache();
	let oldReads = 0;
	let renders = 0;
	let release!: () => void;
	const gate = new Promise<void>(resolve => release = resolve);
	const old = runner(async name => {
		oldReads++;
		await gate;
		return { ...availableEmpty, basis: name === "async_jobs_snapshot" ? "memory" : "persisted" };
	});
	const current = runner(async name => ({ ...availableEmpty, basis: name === "async_jobs_snapshot" ? "memory" : "persisted" }));
	await cache.refresh(current, 1000);
	cache.scheduleAsyncRefresh(() => ({ runner: old, nowMs: 2000 }), () => renders++);
	cache.reset();
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(oldReads, 0, "queued old-owner read must never start");
	await cache.refresh(current, 3000);
	cache.scheduleAsyncRefresh(() => ({ runner: old, nowMs: 4000 }), () => renders++);
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(oldReads, 1, "old async read suspended");
	cache.reset();
	await cache.refresh(current, 5000);
	release();
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(cache.snapshot().refreshedAt, 5000);
	assert.equal(renders, 0);
});

test("job failure and capacity eviction publish truthful counts; observer exceptions are non-fatal", async (t) => {
	const { AsyncJobManager } = await import("../../../../../src/resources/extensions/async-jobs/job-manager.ts");
	const manager = new AsyncJobManager({ maxTotal: 1, onJobsChanged: () => { updates++; throw new Error("display unavailable"); } });
	let updates = 0;
	t.after(() => manager.shutdown());
	const first = manager.register("bash", "failed", async () => { throw new Error("job failure"); });
	await manager.getJob(first)!.promise;
	assert.equal(manager.getJob(first)?.status, "failed");
	assert.equal(updates, 2);
	const second = manager.register("bash", "new", async () => "done");
	assert.equal(manager.getJob(first), undefined);
	await manager.getJob(second)!.promise;
	assert.equal(manager.getJob(second)?.status, "completed");
	assert.equal(updates, 5, "eviction, new running, and completion invalidations");
});
