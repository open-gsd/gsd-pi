/**
 * gsd-pi e2e: only the owner closes out a quick task (#3307).
 *
 * Two real `gsd` processes with the fake LLM provider: a headless quick task
 * that still runs, and a chat turn of another session in the same project.
 */

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { createTmpProject, gsdAsync, runWithFakeLlm, writeTranscript } from "./_shared/index.ts";

const bin = process.env.GSD_SMOKE_BINARY;
const skip = bin && existsSync(bin) ? false : "GSD_SMOKE_BINARY not set; build with `pnpm run build:core`.";

test("a chat turn of another session leaves a running headless quick task alone", { skip }, async (t) => {
	const project = createTmpProject({ git: true, gsdSkeleton: true, files: {
		".gitignore": ".gsd/\n.bg-shell/\n",
		".gsd/PREFERENCES.md": "---\ngit:\n  isolation: branch\n---\n",
	} });
	const git = (...args: string[]) => execFileSync("git", args, { cwd: project.dir, encoding: "utf8" }).trim();
	git("add", ".gitignore");
	git("commit", "-m", "chore: ignore gsd state");
	const branch = "gsd/quick/1-add-one";
	const go = join(project.dir, ".gsd", "go");

	const quick = gsdAsync(["headless", "--timeout", "120000", "--model", "gsd-fake-model", "quick", "add one"], {
		cwd: project.dir,
		env: {
			GSD_TOOL_APPROVAL: "auto",
			GSD_FAKE_LLM_TRANSCRIPT: writeTranscript([
				{
					turn: 1,
					emit: {
						kind: "tool_use",
						calls: [{
							name: "bash",
							input: {
								command: "echo one > one.txt && git add one.txt && git commit -qm 'feat: one' && echo two > two.txt"
									+ " && echo done > .gsd/quick/1-add-one/1-SUMMARY.md && touch .gsd/started"
									+ " && while [ ! -e .gsd/go ]; do sleep 0.2; done && git add two.txt && git commit -qm 'feat: two'",
							},
						}],
					},
				},
				{ turn: 2, emit: { kind: "text", text: "quick task done" } },
			]),
		},
	});
	t.after(async () => {
		writeFileSync(go, "");
		await quick.kill();
		project.cleanup();
	});
	await quick.waitFor(() => existsSync(join(project.dir, ".gsd", "started")), 90_000);
	const before = git("rev-parse", "HEAD", "main");
	assert.equal(git("branch", "--show-current"), branch, "the quick task runs on its branch");

	const chat = runWithFakeLlm(
		writeTranscript([{ turn: 1, emit: { kind: "text", text: "hello" } }]),
		{ cwd: project.dir, prompt: "hi", mode: "json", timeoutMs: 90_000 },
	);
	assert.equal(chat.code, 0, chat.stderrClean.slice(0, 800));

	assert.equal(git("branch", "--show-current"), branch, "the checkout stays on the quick branch");
	assert.equal(git("rev-parse", "HEAD", "main"), before, "nothing was committed or merged");
	assert.ok(existsSync(join(project.dir, ".gsd", "runtime", "quick-return.json")), "the state file stays");

	writeFileSync(go, "");
	const { code } = await quick.done();
	assert.equal(code, 0, quick.stderr().slice(-800));
	assert.equal(git("branch", "--show-current"), "main");
	assert.equal(git("log", "-1", "--format=%s"), "quick(Q1): add-one");
	assert.deepEqual(git("show", "--name-only", "--format=", "HEAD").split("\n").sort(), ["one.txt", "two.txt"]);
	assert.equal(git("branch", "--list", branch), "");
});
