import assert from "node:assert/strict";
import {
	access,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const require = createRequire(import.meta.url);
const { prepareBackup, restoreStaleBackup } = require("../bootstrap-pi-coding-agent-build.cjs");

async function withFixture(prefix, run) {
	const fixture = await mkdtemp(join(tmpdir(), prefix));
	try {
		await run({
			piCore: join(fixture, "packages/pi-coding-agent/src/core"),
			backupDir: join(fixture, ".cache/pi-shim-backup"),
		});
	} finally {
		await rm(fixture, { recursive: true, force: true });
	}
}

test("restores stale shim backups before building", async () => {
	await withFixture("pi-shim-restore-test-", async ({ piCore, backupDir }) => {
		await mkdir(piCore, { recursive: true });
		await mkdir(backupDir, { recursive: true });
		const shimPath = join(piCore, "keybindings.ts");
		const backupContent = "export const original = true;\n";
		await writeFile(shimPath, "export const temporary = true;\n");
		await writeFile(join(backupDir, "keybindings.ts"), backupContent);

		assert.equal(
			restoreStaleBackup({ piCore, backupDir, shims: ["keybindings.ts"] }),
			true,
		);
		assert.equal(await readFile(shimPath, "utf8"), backupContent);
		await assert.rejects(access(backupDir), /ENOENT|not found/);
	});
});

test("restoring a bootstrap removes only the temporary Bedrock helper", async (t) => {
	const dir = await mkdtemp(join(tmpdir(), "pi-shim-bedrock-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const piCore = join(dir, "core");
	const backupDir = join(dir, "backup");
	const options = { piCore, backupDir, shims: ["fallback-resolver.ts", "bedrock-profile.ts"] };
	await mkdir(piCore);
	const resolver = join(piCore, "fallback-resolver.ts");
	const helper = join(piCore, "bedrock-profile.ts");
	await writeFile(resolver, "original shim");
	prepareBackup(options);
	await writeFile(resolver, "temporary resolver");
	await writeFile(helper, "temporary dependency");
	restoreStaleBackup(options);
	assert.equal(await readFile(resolver, "utf8"), "original shim");
	await assert.rejects(access(helper), { code: "ENOENT" });

	await writeFile(helper, "existing helper");
	prepareBackup(options);
	await writeFile(helper, "temporary dependency");
	restoreStaleBackup(options);
	assert.equal(await readFile(helper, "utf8"), "existing helper");
});

test("snapshots restored originals after an interrupted run", async () => {
	await withFixture("pi-shim-prepare-test-", async ({ piCore, backupDir }) => {
		await mkdir(piCore, { recursive: true });
		await mkdir(backupDir, { recursive: true });
		const interruptedShimPath = join(piCore, "keybindings.ts");
		const untouchedShimPath = join(piCore, "fallback-resolver.ts");
		const incompleteBackupPath = join(backupDir, "fallback-resolver.ts.tmp");
		const originalInterruptedShim = "export const original = true;\n";
		const originalUntouchedShim = "export const untouched = true;\n";
		await writeFile(interruptedShimPath, "export const temporary = true;\n");
		await writeFile(untouchedShimPath, originalUntouchedShim);
		await writeFile(join(backupDir, "keybindings.ts"), originalInterruptedShim);
		await writeFile(incompleteBackupPath, "truncated");

		prepareBackup({
			piCore,
			backupDir,
			shims: ["keybindings.ts", "fallback-resolver.ts"],
		});

		assert.equal(
			await readFile(interruptedShimPath, "utf8"),
			originalInterruptedShim,
		);
		assert.equal(
			await readFile(join(backupDir, "keybindings.ts"), "utf8"),
			originalInterruptedShim,
		);
		assert.equal(
			await readFile(join(backupDir, "fallback-resolver.ts"), "utf8"),
			originalUntouchedShim,
		);
		await assert.rejects(access(incompleteBackupPath), /ENOENT|not found/);
	});
});
