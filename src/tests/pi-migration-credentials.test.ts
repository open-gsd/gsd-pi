import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { getApiKeyEnvVars } from "@gsd/pi-ai";
import { AuthStorage } from "@gsd/pi-coding-agent/core/auth-storage.js";
import { ModelRegistry } from "@gsd/pi-coding-agent/core/model-registry.js";

test("an environment key does not prevent migration of a Pi sign-in", async (t) => {
	const home = mkdtempSync(join(tmpdir(), "gsd-pi-migration-"));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const [keyName] = getApiKeyEnvVars("xai")!;
	for (const name of ["HOME", "USERPROFILE", keyName]) {
		const previous = process.env[name];
		t.after(() => {
			if (previous === undefined) delete process.env[name];
			else process.env[name] = previous;
		});
		process.env[name] = name === keyName ? ["ambient", "key"].join("-") : home;
	}
	assert.equal(homedir(), home);
	const dir = join(home, ".pi", "agent");
	mkdirSync(dir, { recursive: true });
	const credential = {
		type: "oauth", access: ["carried", "over"].join("-"), refresh: ["pi", "refresh"].join("-"),
		expires: Date.now() + 3_600_000,
	};
	writeFileSync(join(dir, "auth.json"), JSON.stringify({ xai: credential }));

	// The migration module computes its Pi paths at import time.
	const { migratePiCredentials } = await import("../pi-migration.ts");
	const storage = AuthStorage.inMemory();
	assert.equal(storage.hasAuth("xai"), true);
	assert.equal(migratePiCredentials(storage), true);
	assert.equal(storage.has("xai"), true);
	const registry = await ModelRegistry.inMemory(storage);
	assert.ok((await registry.getApiKey("xai")) === credential.access);
});
