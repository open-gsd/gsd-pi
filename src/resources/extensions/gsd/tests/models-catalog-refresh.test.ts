// Tests for the retired in-session `/gsd update --models` path:
// makes no network request, shows no error, leaves any existing
// models-catalog.json untouched, and points to `/gsd update` and models.json.

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { handleUpdate } from "../commands-handlers.js";

function commandCtx(overrides: {
	notify: (message: string, level?: string) => void;
	refresh: () => void;
}): any {
	return {
		ui: { notify: overrides.notify },
		modelRegistry: { refresh: overrides.refresh },
	} as any;
}

test("/gsd update --models makes no network request, shows no error, and names the working paths", async (t) => {
	const previousFetch = globalThis.fetch;
	let fetchCalls = 0;
	t.after(() => {
		globalThis.fetch = previousFetch;
	});
	globalThis.fetch = (async () => {
		fetchCalls += 1;
		return new Response("Not Found", { status: 404, statusText: "Not Found" });
	}) as unknown as typeof fetch;

	const notifications: Array<{ message: string; level?: string }> = [];
	let refreshCalls = 0;
	await handleUpdate(
		commandCtx({
			notify: (message: string, level?: string) => notifications.push({ message, level }),
			refresh: () => {
				refreshCalls += 1;
			},
		}),
		"--models",
	);

	assert.equal(fetchCalls, 0, "must not make any network request");
	assert.equal(refreshCalls, 0, "must not claim a registry refresh");
	assert.equal(
		notifications.some((n) => n.level === "error"),
		false,
		`must not show an error: ${JSON.stringify(notifications)}`,
	);
	const info = notifications.filter((n) => n.level === "info").map((n) => n.message).join("\n");
	assert.match(info, /gsd release/i);
	assert.match(info, /gsd update/);
	assert.match(info, /models\.json|custom models/i);
	assert.doesNotMatch(info, /\bupdated\b/i, "must not claim the catalog was updated");
});

test("/gsd update --models leaves an existing models-catalog.json untouched", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "gsd-models-catalog-e2e-"));
	const previousHome = process.env.GSD_HOME;
	const previousFetch = globalThis.fetch;
	let fetchCalls = 0;
	t.after(() => {
		if (previousHome === undefined) delete process.env.GSD_HOME;
		else process.env.GSD_HOME = previousHome;
		globalThis.fetch = previousFetch;
		rmSync(dir, { recursive: true, force: true });
	});

	process.env.GSD_HOME = dir;
	const catalogPath = join(dir, "agent", "models-catalog.json");
	const existing = "{keep-this-file-untouched-and-unread";
	mkdirSync(join(dir, "agent"), { recursive: true });
	writeFileSync(catalogPath, existing);

	globalThis.fetch = (async () => {
		fetchCalls += 1;
		return new Response("Not Found", { status: 404 });
	}) as unknown as typeof fetch;

	await handleUpdate(
		commandCtx({
			notify: () => {},
			refresh: () => {},
		}),
		"--models",
	);

	assert.equal(fetchCalls, 0);
	assert.equal(existsSync(catalogPath), true);
	assert.equal(readFileSync(catalogPath, "utf-8"), existing);
});

test("/gsd update --models with an extra value shows usage and never fetches", async (t) => {
	const previousFetch = globalThis.fetch;
	let fetchCalled = false;
	t.after(() => {
		globalThis.fetch = previousFetch;
	});
	globalThis.fetch = (async () => {
		fetchCalled = true;
		return new Response("Not Found", { status: 404 });
	}) as unknown as typeof fetch;

	const notifications: Array<{ message: string; level?: string }> = [];
	await handleUpdate(
		commandCtx({
			notify: (message: string, level?: string) => notifications.push({ message, level }),
			refresh: () => {},
		}),
		"--models newest",
	);

	assert.equal(fetchCalled, false);
	assert.ok(notifications.some((n) => n.level === "warning" && n.message.includes("Usage: /gsd update [browser]")));
});

test("/gsd update with unknown target usage does not advertise --models", async (t) => {
	const notifications: Array<{ message: string; level?: string }> = [];
	await handleUpdate(
		commandCtx({
			notify: (message: string, level?: string) => notifications.push({ message, level }),
			refresh: () => {},
		}),
		"bogus",
	);

	assert.ok(notifications.some((n) => n.level === "warning" && n.message === "Usage: /gsd update [browser]"));
});
