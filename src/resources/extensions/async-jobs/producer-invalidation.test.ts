import assert from "node:assert/strict";
import { test } from "node:test";
import type { ExtensionAPI } from "@gsd/pi-coding-agent";
import AsyncJobs from "./index.ts";

test("native capability, not runner mode, invalidates the owning session only", async (t) => {
	const hooks = new Map<string, (...args: any[]) => any>();
	const tools = new Map<string, any>();
	const reads = new Map<string, (input: unknown) => Promise<any>>();
	const observed: string[] = [];
	let owner = "owner-a";
	const ctx = { cwd: process.cwd(), mode: "print", sessionManager: { getSessionId: () => owner },
		ui: { invalidateAsyncJobsSnapshot: (id: string) => observed.push(id) } };
	AsyncJobs({
		on: (name: string, handler: (...args: any[]) => any) => hooks.set(name, handler),
		registerTool: (tool: any) => tools.set(tool.name, tool),
		registerRuntimeRead: (name: string, read: (input: unknown) => Promise<any>) => reads.set(name, read),
		registerCommand: () => {}, sendMessage: () => {},
	} as unknown as ExtensionAPI);
	t.after(async () => { await hooks.get("session_shutdown")!({}, ctx); });
	await hooks.get("session_start")!({}, ctx);
	const run = async (label: string) => {
		const result = await tools.get("async_bash").execute("fixture", { command: "printf fixture", label, timeout: 2 }, undefined, undefined, ctx);
		const id = result.content[0].text.match(/\*\*(bg_[a-f0-9]+)\*\*/)?.[1];
		assert.ok(id);
		const awaited = await tools.get("await_job").execute("fixture-await", { jobs: [id], timeout: 3 }, new AbortController().signal, undefined, ctx);
		assert.doesNotMatch(awaited.content[0].text, /Timed out|Still running|Wait interrupted/);
	};
	await run("owning-native-job");
	assert.deepEqual(observed, ["owner-a", "owner-a"], "actual manager start and completion both invalidate bound native owner");
	assert.equal((await reads.get("async_jobs_snapshot")!({})).items[0].status, "completed");
	owner = "owner-b";
	await run("stale-manager-job");
	assert.deepEqual(observed, ["owner-a", "owner-a"], "same extension manager but changed owner cannot emit stale UI invalidation");
	await hooks.get("session_start")!({}, ctx);
	await run("replacement-native-job");
	assert.deepEqual(observed, ["owner-a", "owner-a", "owner-b", "owner-b"]);
	const headless = { cwd: process.cwd(), mode: "rpc", ui: {}, sessionManager: { getSessionId: () => { throw new Error("must not inspect absent native capability"); } } };
	await hooks.get("session_start")!({}, headless);
	await run("headless-job");
	assert.deepEqual(observed, ["owner-a", "owner-a", "owner-b", "owner-b"], "no native capability means no invalidation or new RPC status event");
});
