/**
 * Only the session that started a quick task closes it out (#3307).
 *
 * Every session here is a real process that runs the real command and the
 * registered agent_end hooks against a temporary git repository.
 */

import { describe, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const BRANCH = "gsd/quick/1-add-one";
const resolver = fileURLToPath(new URL("../resolve-ts.mjs", import.meta.url));
const gsdUrl = new URL("../../", import.meta.url).href;

const SESSION_SOURCE = `
import { createInterface } from "node:readline";
const { registerHooks } = await import(${JSON.stringify(gsdUrl)} + "bootstrap/register-hooks.ts");
const { handleQuick } = await import(${JSON.stringify(gsdUrl)} + "quick.ts");
const { loadCloseoutContext, runMergeQuickTask } = await import(${JSON.stringify(gsdUrl)} + "closeout-wizard.ts");
const { _resetHasChangesCache } = await import(${JSON.stringify(gsdUrl)} + "native-git-bridge.ts");
const hooks = [];
registerHooks({ on: (event, handler) => { if (event === "agent_end") hooks.push(handler); } }, []);
let notes = [];
const ctx = {
  cwd: process.cwd(),
  hasUI: false,
  sessionManager: { getSessionId: () => process.env.TEST_SESSION_ID },
  ui: { notify: (message) => notes.push(message), setStatus() {}, setWidget() {} },
};
const commands = {
  quick: async (description) => {
    await handleQuick(description, ctx, { sendMessage() {} });
    // A real task outlasts the 10 s cache of the working tree status.
    _resetHasChangesCache();
  },
  // The other agent_end hooks can want more context than this session has.
  end: async () => { for (const hook of hooks) { try { await hook({ type: "agent_end", messages: [] }, ctx); } catch {} } },
  // A reloaded session loads the extension again: its module state is gone.
  reloadAndEnd: async () => {
    const { cleanupQuickBranch } = await import(${JSON.stringify(gsdUrl)} + "quick.ts?reload");
    cleanupQuickBranch(process.cwd(), { sessionId: process.env.TEST_SESSION_ID });
  },
  merge: async () => {
    const { strandedQuick } = await loadCloseoutContext(process.cwd());
    if (strandedQuick) await runMergeQuickTask(ctx, process.cwd(), strandedQuick);
  },
};
console.log(JSON.stringify("ready"));
for await (const line of createInterface({ input: process.stdin })) {
  const [name, arg] = JSON.parse(line);
  notes = [];
  await commands[name](arg);
  console.log(JSON.stringify(notes));
}
`;

interface Session {
	pid: number;
	/** Run one command. Returns its notifications, or null when the process died. */
	run(name: "quick" | "end" | "reloadAndEnd" | "merge", arg?: string): Promise<string[] | null>;
	kill(): Promise<void>;
}

async function startSession(t: TestContext, cwd: string, sessionId: string): Promise<Session> {
	const child = spawn(
		process.execPath,
		["--import", resolver, "--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", SESSION_SOURCE],
		{ cwd, stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, HOME: join(cwd, ".gsd", "home"), TEST_SESSION_ID: sessionId } },
	);
	const exited = once(child, "exit");
	child.stdin.on("error", () => {});
	const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
	const answer = async () => {
		for (;;) {
			const { value, done } = await lines.next();
			if (done) return null;
			if (value.startsWith("[") || value === '"ready"') return JSON.parse(value);
		}
	};
	const kill = async () => {
		child.kill("SIGKILL");
		await exited;
	};
	t.after(kill);
	assert.equal(await answer(), "ready");
	return {
		pid: child.pid!,
		run(name, arg) {
			child.stdin.write(JSON.stringify([name, arg]) + "\n");
			return answer();
		},
		kill,
	};
}

function createProject(t: TestContext) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "gsd-quick-owner-")));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf-8" }).trim();
	const commit = (file: string) => {
		writeFileSync(join(dir, file), `${file}\n`);
		git("add", file);
		git("commit", "-qm", `feat: ${file}`);
	};
	git("init", "-q", "-b", "main");
	git("config", "user.email", "test@example.com");
	git("config", "user.name", "Test User");
	mkdirSync(join(dir, ".gsd"));
	writeFileSync(join(dir, ".gsd", "PREFERENCES.md"), "---\ngit:\n  isolation: branch\n---\n");
	writeFileSync(join(dir, ".gitignore"), ".gsd/\n.gsd-worktrees/\n");
	writeFileSync(join(dir, "notes.md"), "notes\n");
	git("add", ".");
	git("commit", "-qm", "chore: initial");
	const statePath = join(dir, ".gsd", "runtime", "quick-return.json");
	return {
		dir,
		git,
		commit,
		statePath,
		snapshot: () => ({
			branch: git("branch", "--show-current"),
			refs: git("for-each-ref", "refs/heads"),
			status: git("status", "--porcelain"),
			state: existsSync(statePath) ? readFileSync(statePath, "utf-8") : null,
		}),
		/** The task is on main once, with exactly these files, and nothing is left behind. */
		assertClosedOut(files: string[]) {
			assert.equal(git("branch", "--show-current"), "main");
			assert.equal(git("log", "--format=%s", "main").split("\n").filter((s) => s === "quick(Q1): add-one").length, 1);
			const sha = git("log", "--format=%H", "--grep=^quick(Q1)", "main");
			assert.deepEqual(git("show", "--name-only", "--format=", sha).split("\n").sort(), files);
			assert.equal(git("branch", "--list", BRANCH), "");
			assert.equal(existsSync(statePath), false);
		},
	};
}

describe("quick task owner (#3307)", { concurrency: 1 }, () => {
	test("while the owner lives, no other session changes anything", async (t) => {
		const project = createProject(t);
		const worktree = join(project.dir, ".gsd-worktrees", "M001");
		project.git("worktree", "add", "-q", "-b", "milestone/M001", worktree);
		const [owner, chat, inWorktree] = await Promise.all([
			startSession(t, project.dir, "owner"),
			startSession(t, project.dir, "chat"),
			startSession(t, worktree, "worktree"),
		]);
		await owner.run("quick", "add one");
		project.commit("one.txt");
		writeFileSync(join(project.dir, "two.txt"), "not committed yet\n");
		const before = project.snapshot();
		assert.equal(before.branch, BRANCH);

		await chat.run("end");
		await inWorktree.run("end");
		assert.deepEqual(project.snapshot(), before);

		const notes = await chat.run("quick", "another task");
		assert.match(notes!.join("\n"), new RegExp(`did not start: quick task Q1 still runs .* process ${owner.pid}`));
		assert.deepEqual(project.snapshot(), before);

		await owner.run("end");
		project.assertClosedOut(["one.txt", "two.txt"]);
	});

	test("of two sessions that start a quick task at the same time, one gets the checkout", async (t) => {
		const project = createProject(t);
		const sessions = await Promise.all(["a", "b"].map((id) => startSession(t, project.dir, id)));
		const notes = await Promise.all(sessions.map((session) => session.run("quick", "add one")));
		assert.equal(notes.filter((n) => /did not start: /.test(n!.join("\n"))).length, 1);
		assert.equal(project.snapshot().branch, BRANCH);
	});

	test("the owner closes out after its session is reloaded or resumed", async (t) => {
		for (const how of ["reloaded", "resumed"]) {
			const project = createProject(t);
			const [owner, other] = await Promise.all([
				startSession(t, project.dir, "owner"),
				startSession(t, project.dir, "other"),
			]);
			await owner.run("quick", "add one");
			project.commit("one.txt");
			writeFileSync(join(project.dir, "two.txt"), "own work\n");
			await other.run("end");
			project.commit("three.txt");
			if (how === "reloaded") {
				await owner.run("reloadAndEnd");
			} else {
				await owner.kill();
				await (await startSession(t, project.dir, "owner")).run("end");
			}
			project.assertClosedOut(["one.txt", "three.txt", "two.txt"]);
		}
	});

	test("two sessions recover a dead owner's task once, without uncommitted work", async (t) => {
		// After a restart the pid can belong to any program, also one of another user.
		for (const reusedPid of [undefined, process.pid, 1]) {
			const project = createProject(t);
			const [owner, first, second] = await Promise.all([
				startSession(t, project.dir, "owner"),
				startSession(t, project.dir, "first"),
				startSession(t, project.dir, "second"),
			]);
			await owner.run("quick", "add one");
			project.commit("one.txt");
			await owner.kill();
			if (reusedPid) {
				const state = JSON.parse(readFileSync(project.statePath, "utf-8"));
				state.owner = { ...state.owner, pid: reusedPid, claimedAt: 0 };
				writeFileSync(project.statePath, JSON.stringify(state));
			}
			writeFileSync(join(project.dir, "notes.md"), "edited by the user after the crash\n");

			await Promise.all([first.run("end"), second.run("end")]);
			project.assertClosedOut(["one.txt"]);
			assert.equal(project.git("status", "--porcelain"), "M notes.md");
			assert.equal(readFileSync(join(project.dir, "notes.md"), "utf-8"), "edited by the user after the crash\n");
		}
	});

	test("staged work of the user stops the recovery until it is committed", async (t) => {
		const project = createProject(t);
		const [owner, next] = await Promise.all([
			startSession(t, project.dir, "owner"),
			startSession(t, project.dir, "next"),
		]);
		await owner.run("quick", "add one");
		project.commit("one.txt");
		await owner.kill();
		writeFileSync(join(project.dir, "notes.md"), "staged by the user\n");
		project.git("add", "notes.md");
		const refs = project.git("for-each-ref", "refs/heads");

		assert.match((await next.run("end"))!.join("\n"), /Quick task Q1 did not finish.*staged changes/);
		assert.deepEqual(await next.run("end"), [], "told once, not on every turn");
		assert.equal(project.git("for-each-ref", "refs/heads"), refs);
		assert.equal(project.git("branch", "--show-current"), BRANCH);

		project.git("commit", "-qm", "docs: notes");
		await next.run("end");
		project.assertClosedOut(["notes.md", "one.txt"]);
	});

	test("a recovery that fails leaves the task to its resumed owner", async (t) => {
		const project = createProject(t);
		const [owner, chat] = await Promise.all([
			startSession(t, project.dir, "owner"),
			startSession(t, project.dir, "chat"),
		]);
		await owner.run("quick", "add one");
		project.commit("one.txt");
		await owner.kill();
		writeFileSync(join(project.dir, "two.txt"), "own work\n");
		project.git("add", "two.txt");
		assert.match((await chat.run("end"))!.join("\n"), /staged changes/);

		const resumed = await startSession(t, project.dir, "owner");
		await resumed.run("end");
		project.assertClosedOut(["one.txt", "two.txt"]);
		assert.deepEqual(await chat.run("end"), []);
		project.assertClosedOut(["one.txt", "two.txt"]);
	});

	test("the same failure of a later task is reported again", async (t) => {
		const project = createProject(t);
		const chat = await startSession(t, project.dir, "chat");
		const reports: string[][] = [];
		for (const task of ["one", "two"]) {
			const owner = await startSession(t, project.dir, `owner-${task}`);
			await owner.run("quick", `add ${task}`);
			writeFileSync(join(project.dir, "notes.md"), `${task}\n`);
			project.git("commit", "-qam", `feat: ${task}`);
			await owner.kill();
			writeFileSync(join(project.dir, "notes.md"), "local edit\n");
			reports.push((await chat.run("end"))!);
			project.git("checkout", "-q", "--", "notes.md");
			assert.deepEqual(await chat.run("end"), []);
			assert.equal(project.git("show", "main:notes.md"), task);
		}
		assert.match(reports[0].join("\n"), /git checkout main failed/);
		assert.deepEqual(reports[1], reports[0]);
	});

	for (const who of ["owner", "foreign session"]) {
		test(`a merge conflict of the ${who} is left to the user`, async (t) => {
			const project = createProject(t);
			const [owner, foreign] = await Promise.all([
				startSession(t, project.dir, "owner"),
				startSession(t, project.dir, "foreign"),
			]);
			await owner.run("quick", "add one");
			writeFileSync(join(project.dir, "notes.md"), "task\n");
			project.git("commit", "-qam", "feat: task");
			project.git("checkout", "-q", "main");
			writeFileSync(join(project.dir, "notes.md"), "main\n");
			project.git("commit", "-qam", "feat: main");
			project.git("checkout", "-q", BRANCH);
			if (who !== "owner") await owner.kill();
			const session = who === "owner" ? owner : foreign;

			const message = (await session.run("end"))!.join("\n");
			assert.match(message, /quick task Q1 into main has a conflict.*commit the result.*git branch -D gsd\/quick\/1-add-one/);
			assert.ok(message.includes(project.dir));
			const conflicted = project.snapshot();
			assert.equal(conflicted.branch, "main");
			assert.equal(conflicted.status, "UU notes.md");
			assert.deepEqual(await session.run("end"), [], "told once, not on every turn");
			assert.match((await session.run("quick", "another task"))!.join("\n"), /did not start: .*has a conflict/);
			assert.deepEqual(project.snapshot(), conflicted);

			writeFileSync(join(project.dir, "notes.md"), "solved\n");
			project.git("commit", "-qam", "fix: solved by the user");
			const solved = project.snapshot();
			assert.deepEqual(await session.run("end"), []);
			assert.deepEqual(project.snapshot(), solved);

			project.git("branch", "-D", BRANCH);
			assert.deepEqual(await session.run("end"), []);
			assert.equal(existsSync(project.statePath), false);
			assert.equal(project.git("status", "--porcelain"), "");
			assert.deepEqual(
				project.git("log", "--format=%s", "main").split("\n"),
				["fix: solved by the user", "feat: main", "chore: initial"],
			);
		});
	}

	test("a state file without an owner waits for the user", async (t) => {
		const project = createProject(t);
		const next = await startSession(t, project.dir, "next");
		project.git("checkout", "-q", "-b", BRANCH);
		project.commit("one.txt");
		mkdirSync(join(project.dir, ".gsd", "runtime"), { recursive: true });
		writeFileSync(project.statePath, JSON.stringify({
			basePath: project.dir,
			originalBranch: "main",
			quickBranch: BRANCH,
			taskNum: 1,
			slug: "add-one",
			description: "add one",
		}));
		const before = project.snapshot();

		assert.match((await next.run("end"))!.join("\n"), /no recorded owner.*Nothing was changed.*"Merge quick task"/);
		assert.match((await next.run("quick", "another task"))!.join("\n"), /did not start: .*no recorded owner/);
		assert.deepEqual(project.snapshot(), before);

		await next.run("merge");
		project.assertClosedOut(["one.txt"]);
	});

	test("a third session finishes the recovery of a killed one", { skip: process.platform === "win32" }, async (t) => {
		const project = createProject(t);
		const [owner, second, third] = await Promise.all([
			startSession(t, project.dir, "owner"),
			startSession(t, project.dir, "second"),
			startSession(t, project.dir, "third"),
		]);
		await owner.run("quick", "add one");
		project.commit("one.txt");
		await owner.kill();
		const hookPath = join(project.dir, ".git", "hooks", "post-merge");
		mkdirSync(join(project.dir, ".git", "hooks"), { recursive: true });
		writeFileSync(hookPath, `#!/bin/sh\nkill -9 ${second.pid}\n`);
		chmodSync(hookPath, 0o755);

		assert.equal(await second.run("end"), null, "the second session died in its recovery");
		await second.kill();
		rmSync(hookPath);
		assert.ok(existsSync(project.statePath));

		assert.deepEqual(await third.run("end"), []);
		project.assertClosedOut(["one.txt"]);
	});

	// Each git hook kills the owner's process while its closeout runs.
	for (const [stage, hook, guard] of [
		["checkout and merge", "post-checkout", ""],
		["merge and commit", "post-merge", ""],
		["commit and branch delete", "post-commit", ""],
		["branch delete and state removal", "reference-transaction", `[ "$1" = committed ] && grep -q "0000000 ${"refs/heads/" + BRANCH}" || exit 0`],
	]) {
		test(`a kill between ${stage} is finished by the next session`, { skip: process.platform === "win32" }, async (t) => {
			const project = createProject(t);
			const [owner, next] = await Promise.all([
				startSession(t, project.dir, "owner"),
				startSession(t, project.dir, "next"),
			]);
			await owner.run("quick", "add one");
			project.commit("one.txt");
			// main moved on, so the squash is a real merge and not a fast-forward.
			const moved = project.git("commit-tree", "main^{tree}", "-p", "main", "-m", "chore: moved");
			project.git("update-ref", "refs/heads/main", moved);
			const hookPath = join(project.dir, ".git", "hooks", hook);
			mkdirSync(join(project.dir, ".git", "hooks"), { recursive: true });
			writeFileSync(hookPath, `#!/bin/sh\n${guard}\nkill -9 ${owner.pid}\n`);
			chmodSync(hookPath, 0o755);

			assert.equal(await owner.run("end"), null, "the owner died in its closeout");
			await owner.kill();
			rmSync(hookPath);
			assert.ok(existsSync(project.statePath));

			assert.deepEqual(await next.run("end"), []);
			project.assertClosedOut(["one.txt"]);
			assert.equal(project.git("status", "--porcelain"), "");
		});
	}
});
