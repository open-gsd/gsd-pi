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
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

const BRANCH = "gsd/quick/1-add-one";
const resolver = new URL("../resolve-ts.mjs", import.meta.url).href;
const gsdUrl = new URL("../../", import.meta.url).href;

const SESSION_SOURCE = `
import { createInterface } from "node:readline";
import { join } from "node:path";
const { registerHooks } = await import(${JSON.stringify(gsdUrl)} + "bootstrap/register-hooks.ts");
const { handleQuick } = await import(${JSON.stringify(gsdUrl)} + "quick.ts");
const { handleCloseoutChoice, loadCloseoutContext } = await import(${JSON.stringify(gsdUrl)} + "closeout-wizard.ts");
const { projectRoot } = await import(${JSON.stringify(gsdUrl)} + "commands/context.ts");
const { handleOpsCommand } = await import(${JSON.stringify(gsdUrl)} + "commands/handlers/ops.ts");
const { _resetHasChangesCache } = await import(${JSON.stringify(gsdUrl)} + "native-git-bridge.ts");
let notes = [];
// One process can hold more than one session. Each has its own hooks and context.
const sessions = new Map();
function captureHooks(register) {
  const hooks = [];
  const starts = [];
  register({ on: (event, handler) => {
    if (event === "agent_end") hooks.push(handler);
    if (event === "session_start") starts.push(handler);
  } }, []);
  return { hooks, starts };
}
function session(id) {
  if (!sessions.has(id)) {
    sessions.set(id, { ...captureHooks(registerHooks), ctx: {
      cwd: process.cwd(),
      hasUI: false, model: null, setCompactionThresholdOverride() {},
      sessionManager: { getSessionId: () => id, getSessionFile: () => join(process.cwd(), ".gsd", id + ".jsonl") },
      ui: { notify: (message) => notes.push(message), setStatus() {}, setWidget() {}, setWorkingMessage() {}, onTerminalInput: () => () => {} },
    } });
  }
  return sessions.get(id);
}
const commands = {
  start: async ({ starts, ctx }) => {
    if (!starts.length) throw new Error("session_start was not registered");
    for (const hook of starts) await hook({ type: "session_start", reason: "startup" }, ctx);
  },
  deletedCwd: async (session) => {
    // The working directory disappears only after the session enters the worktree.
    const cwd = process.cwd;
    process.cwd = () => {
      if (cwd() === session.ctx.cwd) return session.ctx.cwd;
      throw Object.assign(new Error("uv_cwd"), { code: "ENOENT" });
    };
    await commands.start(session);
    process.cwd = cwd;
  },
  // Dispatch from a distinct module so reloaded hooks cannot see its localClaims.
  beforeReload: async ({ ctx }, description) => {
    process.env.GSD_HEADLESS = "1";
    const old = await import(${JSON.stringify(gsdUrl)} + "quick.ts?beforeReload");
    await old.handleQuick(description, ctx, { sendMessage() {} });
  },
  headless: async (session, description) => {
    process.env.GSD_HEADLESS = "1";
    await commands.quick(session, description);
  },
  quick: async ({ ctx }, description) => {
    await handleQuick(description, ctx, { sendMessage() {} });
    // A real task outlasts the 10 s cache of the working tree status.
    _resetHasChangesCache();
  },
  // The other agent_end hooks can want more context than this session has.
  end: async ({ hooks, ctx }) => { for (const hook of hooks) { try { await hook({ type: "agent_end", messages: [] }, ctx); } catch {} } },
  // A reloaded session loads the extension again: its module state is gone.
  reload: async ({ ctx }) => {
    const { registerHooks } = await import(${JSON.stringify(gsdUrl)} + "bootstrap/register-hooks.ts?reload");
    sessions.set(ctx.sessionManager.getSessionId(), { ...captureHooks(registerHooks), ctx });
  },
  menu: async ({ ctx }) => {
    await handleCloseoutChoice(ctx, projectRoot(), "finish_quick", await loadCloseoutContext(projectRoot()));
  },
  cleanup: async ({ ctx }) => { await handleOpsCommand("cleanup quick", ctx, {}); },
};
console.log(JSON.stringify("ready"));
for await (const line of createInterface({ input: process.stdin })) {
  const [name, arg, id] = JSON.parse(line);
  notes = [];
  await commands[name](session(id), arg);
  console.log(JSON.stringify(notes));
}
`;

type Command = "deletedCwd" | "beforeReload" | "start" | "headless" | "quick" | "end" | "reload" | "menu" | "cleanup";

interface Session {
	pid: number;
	/** Run one command. Returns its notifications, or null when the process died. */
	run(name: Command, arg?: string): Promise<string[] | null>;
	/** Another session in the same process. */
	sibling(id: string): Pick<Session, "run">;
	kill(): Promise<void>;
}

// Windows keeps the checkout open until every child using it has exited.
const sessionStops = new WeakMap<TestContext, Array<() => Promise<void>>>();

async function startSession(t: TestContext, cwd: string, sessionId: string): Promise<Session> {
	const home = join(cwd, ".gsd", "home");
	const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home };
	delete env.GSD_HOME;
	const child = spawn(
		process.execPath,
		["--import", resolver, "--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", SESSION_SOURCE],
		{ cwd, stdio: ["pipe", "pipe", "inherit"], env },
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
	sessionStops.get(t)!.push(kill);
	assert.equal(await answer(), "ready");
	const sibling = (id: string): Pick<Session, "run"> => ({
		run(name, arg) {
			child.stdin.write(JSON.stringify([name, arg ?? null, id]) + "\n");
			return answer();
		},
	});
	return { pid: child.pid!, ...sibling(sessionId), sibling, kill };
}

function createProject(t: TestContext) {
	const dir = realpathSync(mkdtempSync(join(tmpdir(), "gsd-quick-owner-")));
	if (!sessionStops.has(t)) {
		const stops: Array<() => Promise<void>> = [];
		sessionStops.set(t, stops);
		t.after(async () => { await Promise.all(stops.map(stop => stop())); });
	}
	t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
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

const UNFINISHED = /^Quick task Q1 on gsd\/quick\/1-add-one is not finished\. Nothing was changed\. If its session no longer runs, (resume it: gsd --session "[^"]+", or )?merge the task: \/gsd and "Merge quick task", or without a screen: gsd headless cleanup quick\./;

/** Look and tell once; a new quick task is refused with the same words. */
async function assertOnlyLooks(project: ReturnType<typeof createProject>, session: Pick<Session, "run">) {
	const before = project.snapshot();
	const told = (await session.run("end"))!;
	assert.equal(told.length, 1);
	assert.match(told[0], UNFINISHED);
	assert.deepEqual(await session.run("end"), [], "told once, not on every turn");
	assert.deepEqual(await session.run("quick", "another task"), [`Quick task did not start: ${told[0]}`]);
	assert.deepEqual(project.snapshot(), before);
	return told[0];
}

function installHook(project: ReturnType<typeof createProject>, name: string, body: string): () => void {
	const hookPath = join(project.dir, ".git", "hooks", name);
	mkdirSync(join(project.dir, ".git", "hooks"), { recursive: true });
	writeFileSync(hookPath, `#!/bin/sh\n${body}\n`);
	chmodSync(hookPath, 0o755);
	return () => rmSync(hookPath);
}

// Blocking Git calls in other cases must not delay the timer that releases this lock.
test("owner closeout waits for a brief retry lock", async (t) => {
	const project = createProject(t);
	const owner = await startSession(t, project.dir, "owner");
	await owner.run("headless", "add one");
	project.commit("one.txt");
	const lock = project.statePath + ".lock";
	mkdirSync(lock);
	const closing = owner.run("end");
	await new Promise(resolve => setTimeout(resolve, 300));
	rmSync(lock, { recursive: true });
	assert.deepEqual(await closing, []);
	project.assertClosedOut(["one.txt"]);
});

// Each test owns a temporary repository, child sessions and cleanup callbacks.
describe("quick task owner (#3307)", { concurrency: 3 }, () => {
	for (const isolation of ["branch", "none"]) {
		for (const first of ["session", "retry", "failed refresh"]) {
			test(`interrupted headless task: ${first} first (${isolation})`, async (t) => {
				const project = createProject(t);
				writeFileSync(join(project.dir, ".gsd", "PREFERENCES.md"), `---\ngit:\n  isolation: ${isolation}\n---\n`);
				const isolated = isolation === "branch";
				const marker = isolated ? project.statePath : join(project.dir, ".git", "gsd-quick-1.json");
				const original = await startSession(t, project.dir, "original");
				await original.run("headless", "add one");
				await original.kill();
				const resumed = await startSession(t, project.dir, "original");
				const retry = await startSession(t, project.dir, "replacement");
				const request = "--resume-task 1 add one";
				if (first === "retry") {
					assert.match((await retry.run("headless", request))![0], /^Quick task 1:/);
					const transferred = readFileSync(marker, "utf8");
					await resumed.run("start");
					project.commit("one.txt");
					const before = project.snapshot();
					const messages = await resumed.run("end");
					if (isolated) assert.match(messages![0], UNFINISHED);
					assert.deepEqual(project.snapshot(), before);
					assert.equal(readFileSync(marker, "utf8"), transferred);
					await retry.run("end");
					if (isolated) project.assertClosedOut(["one.txt"]);
					assert.equal(existsSync(marker), false);
					return;
				}
				if (first === "failed refresh") mkdirSync(marker + ".lock");
				await resumed.run("start");
				if (first === "failed refresh") rmSync(marker + ".lock", { recursive: true });
				const before = readFileSync(marker, "utf8");
				const record = JSON.parse(before);
				assert.equal((isolated ? record.retry : record).pid, first === "session" ? resumed.pid : original.pid);
				assert.match((await retry.run("headless", request))![0], /did not start:/);
				assert.equal(readFileSync(marker, "utf8"), before);
				if (first === "failed refresh") {
					const vetoes = () => readdirSync(join(project.dir, ".git")).filter(name => name.startsWith("gsd-quick-disabled-"));
					assert.equal(vetoes().length, 1);
					project.commit("finished.txt");
					await resumed.run("end");
					assert.equal(existsSync(marker), false);
					assert.deepEqual(vetoes(), []);
				}
			});
		}
	}

	test("a deleted working directory does not abort session startup", async (t) => {
		const project = createProject(t);
		writeFileSync(join(project.dir, ".gsd", "PREFERENCES.md"), "---\ngit:\n  isolation: worktree\n---\n");
		project.git("worktree", "add", "-q", "-b", "milestone/M001", join(project.dir, ".gsd-worktrees", "M001"));
		const session = await startSession(t, project.dir, "owner");
		const messages = await session.run("deletedCwd");
		assert.ok(messages, "the registered session_start hook completed");
		assert.ok(messages.some(message => /Cannot refresh quick task ownership: .*uv_cwd/.test(message)));
	});

	test("a reloaded owner retires its local claim after agent_end", async (t) => {
		const project = createProject(t);
		writeFileSync(join(project.dir, ".gsd", "PREFERENCES.md"), "---\ngit:\n  isolation: none\n---\n");
		const owner = await startSession(t, project.dir, "owner");
		const marker = join(project.dir, ".git", "gsd-quick-1.json");
		await owner.run("beforeReload", "add one");
		assert.ok(existsSync(marker));
		await owner.run("reload");
		await owner.run("start");
		await owner.run("end");
		assert.equal(existsSync(marker), false);
	});

	test("a session resumed at the root still owns its subfolder quick task", async (t) => {
		const project = createProject(t);
		const sub = join(project.dir, "sub");
		mkdirSync(sub);
		const original = await startSession(t, sub, "original");
		await original.run("headless", "add one");
		await original.kill();
		const resumed = await startSession(t, project.dir, "original");
		await resumed.run("start");
		const before = project.snapshot();
		assert.equal(JSON.parse(before.state!).retry.pid, resumed.pid);
		const retry = await startSession(t, sub, "other");
		assert.match((await retry.run("headless", "--resume-task 1 add one"))![0], /did not start:/);
		assert.deepEqual(project.snapshot(), before);
	});

	for (const kind of ["malformed", "foreign"]) {
		test(`a missing directory does not free a number with a ${kind} claim`, async (t) => {
			const project = createProject(t);
			writeFileSync(join(project.dir, ".gsd", "PREFERENCES.md"), "---\ngit:\n  isolation: none\n---\n");
			const first = await startSession(t, project.dir, "first");
			await first.run("headless", "add one");
			await first.kill();
			const marker = join(project.dir, ".git", "gsd-quick-1.json");
			const original = kind === "malformed" ? "{" : JSON.stringify({ ...JSON.parse(readFileSync(marker, "utf8")), host: "foreign.invalid" });
			rmSync(join(project.dir, ".gsd", "quick"), { recursive: true });
			const second = await startSession(t, project.dir, "second");
			writeFileSync(marker, original);
			assert.match((await second.run("headless", "add one"))![0], /^Quick task 2:/);
			await second.kill();
			const retry = await startSession(t, project.dir, "retry");
			assert.match((await retry.run("headless", "--resume-task 2 add one"))![0], /^Quick task 2:/);
			assert.equal(readFileSync(marker, "utf8"), original);
		});
	}

	test("no other session changes anything while the owner works", async (t) => {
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
		assert.equal(project.snapshot().branch, BRANCH);

		await assertOnlyLooks(project, chat);
		assert.ok((await assertOnlyLooks(project, inWorktree)).includes(`Do that in ${project.dir}.`));

		assert.deepEqual(await owner.run("end"), []);
		project.assertClosedOut(["one.txt", "two.txt"]);
	});

	test("two sessions in one process: only the owner closes out", async (t) => {
		const project = createProject(t);
		const owner = await startSession(t, project.dir, "owner");
		await owner.run("quick", "add one");
		project.commit("one.txt");
		await assertOnlyLooks(project, owner.sibling("other"));
		await owner.run("end");
		project.assertClosedOut(["one.txt"]);
	});

	test("an owner that this machine cannot see keeps its task", async (t) => {
		// Another host or container: the state is there, the process is not.
		const project = createProject(t);
		const owner = await startSession(t, project.dir, "owner");
		await owner.run("quick", "add one");
		project.commit("one.txt");
		await owner.kill();
		await assertOnlyLooks(project, await startSession(t, project.dir, "next"));
	});

	test("a copied state file moves nothing in the copy, also not for the user or the same session", async (t) => {
		const [original, copy] = [createProject(t), createProject(t)];
		const owner = await startSession(t, original.dir, "owner");
		await owner.run("quick", "add one");
		original.commit("one.txt");
		copy.git("checkout", "-q", "-b", BRANCH);
		copy.commit("one.txt");
		mkdirSync(join(copy.dir, ".gsd", "runtime"), { recursive: true });
		writeFileSync(copy.statePath, readFileSync(original.statePath));
		const before = original.snapshot();

		const resumed = await startSession(t, copy.dir, "owner");
		const message = await assertOnlyLooks(copy, resumed);
		assert.ok(message.endsWith(`Do that in ${original.dir}. If that is not a checkout of this project, delete ${copy.statePath}.`));
		const copied = copy.snapshot();
		assert.deepEqual(await resumed.run("menu"), [`Quick task merge blocked: ${message}`]);
		assert.deepEqual(copy.snapshot(), copied);
		assert.deepEqual(original.snapshot(), before);

		// The way out that the message names.
		rmSync(copy.statePath);
		assert.deepEqual(await resumed.run("cleanup"), ["Merged quick task Q1 into main."]);
		copy.assertClosedOut(["one.txt"]);
		assert.deepEqual(original.snapshot(), before);
	});

	test("of two sessions that start a quick task at the same time, one gets the checkout", async (t) => {
		const project = createProject(t);
		const sessions = await Promise.all(["a", "b"].map((id) => startSession(t, project.dir, id)));
		const notes = await Promise.all(sessions.map((session) => session.run("quick", "add one")));
		assert.equal(notes.filter((n) => /did not start: /.test(n!.join("\n"))).length, 1);
		assert.equal(project.snapshot().branch, BRANCH);
		const winner = notes.findIndex((n) => !/did not start: /.test(n!.join("\n")));
		assert.equal(JSON.parse(readFileSync(project.statePath, "utf-8")).sessionId, ["a", "b"][winner]);
	});

	for (const how of ["reloaded", "resumed"]) {
		test(`the owner closes out after its session is ${how}`, async (t) => {
			const project = createProject(t);
			const [owner, other] = await Promise.all([
				startSession(t, project.dir, "owner"),
				startSession(t, project.dir, "other"),
			]);
			await owner.run("quick", "add one");
			project.commit("one.txt");
			writeFileSync(join(project.dir, "two.txt"), "own work\n");
			await assertOnlyLooks(project, other);
			if (how === "reloaded") {
				await owner.run("reload");
				assert.deepEqual(await owner.run("end"), []);
			} else {
				await owner.kill();
				assert.deepEqual(await (await startSession(t, project.dir, "owner")).run("end"), []);
			}
			project.assertClosedOut(["one.txt", "two.txt"]);
			assert.deepEqual(await other.run("end"), []);
		});
	}

	for (const way of ["menu", "cleanup"] as const) {
		test(`the user merges the task of a lost session (${way}), without uncommitted work`, async (t) => {
			const project = createProject(t);
			const [owner, next] = await Promise.all([
				startSession(t, project.dir, "owner"),
				startSession(t, project.dir, "next"),
			]);
			await owner.run("quick", "add one");
			project.commit("one.txt");
			await owner.kill();
			writeFileSync(join(project.dir, "notes.md"), "edited by the user after the crash\n");
			await assertOnlyLooks(project, next);

			assert.deepEqual(await next.run(way), ["Merged quick task Q1 into main."]);
			project.assertClosedOut(["one.txt"]);
			assert.equal(project.git("status", "--porcelain"), "M notes.md");
			assert.equal(readFileSync(join(project.dir, "notes.md"), "utf-8"), "edited by the user after the crash\n");
		});
	}

	for (const way of ["menu", "cleanup"] as const) {
		test(`the user merges a task of a GSD worktree in that worktree (${way})`, async (t) => {
			const project = createProject(t);
			const worktree = join(project.dir, ".gsd-worktrees", "M001");
			project.git("worktree", "add", "-q", "-b", "milestone/M001", worktree);
			const [owner, inRoot, inWorktree] = await Promise.all([
				startSession(t, worktree, "owner"),
				startSession(t, project.dir, "root"),
				startSession(t, worktree, "next"),
			]);
			await owner.run("quick", "add one");
			const git = (...args: string[]) => project.git("-C", worktree, ...args);
			writeFileSync(join(worktree, "one.txt"), "one\n");
			git("add", "one.txt");
			git("commit", "-qm", "feat: one");
			await owner.kill();

			const before = project.snapshot();
			const message = (await inRoot.run(way))!.join("\n");
			assert.ok(message.includes(`Do that in ${worktree}.`), message);
			assert.deepEqual(project.snapshot(), before);

			assert.deepEqual(await inWorktree.run(way), ["Merged quick task Q1 into milestone/M001."]);
			assert.equal(git("branch", "--show-current"), "milestone/M001");
			assert.equal(git("log", "-1", "--format=%s"), "quick(Q1): add-one");
			assert.equal(project.git("branch", "--list", BRANCH), "");
			assert.equal(existsSync(project.statePath), false);
			assert.equal(project.snapshot().branch, "main");
		});
	}

	for (const why of ["a conflict", "staged work"]) {
		test(`the next quick task starts after the printed steps for ${why}`, async (t) => {
			const project = createProject(t);
			const [owner, cleaner, next] = await Promise.all(
				["owner", "cleaner", "next"].map((id) => startSession(t, project.dir, id)),
			);
			await owner.run("quick", "add one");
			writeFileSync(join(project.dir, "notes.md"), "task\n");
			project.git("commit", "-qam", "feat: task");
			await owner.kill();
			if (why === "a conflict") {
				project.git("checkout", "-q", "main");
				writeFileSync(join(project.dir, "notes.md"), "main\n");
				project.git("commit", "-qam", "feat: main");
			} else {
				writeFileSync(join(project.dir, "two.txt"), "staged\n");
				project.git("add", "two.txt");
			}
			const message = (await cleaner.run("cleanup"))!.join("\n");
			await cleaner.kill();

			if (why === "a conflict") {
				assert.match(message, /First solve the conflict and commit the result\. After that, delete the quick branch: git branch -D gsd\/quick\/1-add-one$/);
				writeFileSync(join(project.dir, "notes.md"), "solved\n");
				project.git("commit", "-qam", "fix: solved by the user");
			} else {
				assert.match(message, /or merge gsd\/quick\/1-add-one yourself and then delete it\.$/);
				project.git("commit", "-qm", "feat: two");
				project.git("checkout", "-q", "main");
				project.git("merge", "-q", BRANCH);
			}
			project.git("branch", "-D", BRANCH);

			assert.doesNotMatch((await next.run("quick", "another task"))!.join("\n"), /did not start/);
			assert.equal(project.snapshot().branch, "gsd/quick/2-another-task");
			assert.equal(JSON.parse(project.snapshot().state!).sessionId, "next");
		});
	}

	test("a task that has not made its branch yet keeps its state", { skip: process.platform === "win32" }, async (t) => {
		const project = createProject(t);
		const [owner, other] = await Promise.all([
			startSession(t, project.dir, "owner"),
			startSession(t, project.dir, "other"),
		]);
		const [waits, go] = ["waits", "go"].map((name) => join(project.dir, ".gsd", name));
		const unhook = installHook(project, "reference-transaction",
			`[ "$1" = prepared ] && grep -q "refs/heads/${BRANCH}" || exit 0\ntouch "${waits}"\nwhile [ ! -e "${go}" ]; do sleep 0.1; done`);
		const started = owner.run("quick", "add one");
		while (!existsSync(waits)) await new Promise((resolve) => setTimeout(resolve, 50));
		assert.equal(project.git("branch", "--list", BRANCH), "");
		await assertOnlyLooks(project, other);
		writeFileSync(go, "");
		assert.doesNotMatch((await started)!.join("\n"), /did not start|Could not create/);
		unhook();

		project.commit("one.txt");
		assert.deepEqual(await owner.run("end"), []);
		project.assertClosedOut(["one.txt"]);
	});

	test("the message names a session to resume only when its file is there", async (t) => {
		const project = createProject(t);
		const [owner, first, second] = await Promise.all(
			["owner", "first", "second"].map((id) => startSession(t, project.dir, id)),
		);
		await owner.run("quick", "add one");
		assert.doesNotMatch(await assertOnlyLooks(project, first), /[Rr]esume/);
		const file = join(project.dir, ".gsd", "owner.jsonl");
		writeFileSync(file, "");
		assert.ok((await assertOnlyLooks(project, second)).includes(`resume it: gsd --session "${file}", or merge the task`));
	});

	test("cleanup without an open quick task changes nothing", async (t) => {
		const project = createProject(t);
		const before = project.snapshot();
		assert.deepEqual(await (await startSession(t, project.dir, "next")).run("cleanup"), ["No quick task is left to merge."]);
		assert.deepEqual(project.snapshot(), before);
	});

	test("staged work of the user stops the takeover; the same session tries again at its next turn end", async (t) => {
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
		const { state: _, ...before } = project.snapshot();

		assert.match((await next.run("cleanup"))!.join("\n"), /^Quick task merge blocked: Quick task Q1 is not closed out into main: .*staged changes.*end of the next turn of this session/);
		assert.match((await next.run("end"))!.join("\n"), /staged changes/);
		assert.deepEqual(await next.run("end"), [], "told once, not on every turn");
		const { state, ...after } = project.snapshot();
		assert.deepEqual(after, before);
		assert.equal(JSON.parse(state!).sessionId, "next");

		project.git("commit", "-qm", "docs: notes");
		writeFileSync(join(project.dir, "two.txt"), "not committed by anyone\n");
		assert.deepEqual(await next.run("end"), []);
		project.assertClosedOut(["notes.md", "one.txt"]);
		assert.equal(project.git("status", "--porcelain"), "?? two.txt");
	});

	test("the owner does not sweep staged work into its merge when the checkout left the quick branch", async (t) => {
		const project = createProject(t);
		const owner = await startSession(t, project.dir, "owner");
		await owner.run("quick", "add one");
		project.commit("one.txt");
		project.git("checkout", "-q", "main");
		writeFileSync(join(project.dir, "notes.md"), "staged by the user\n");
		project.git("add", "notes.md");
		const before = project.snapshot();
		assert.match((await owner.run("end"))!.join("\n"), /staged changes/);
		assert.deepEqual(project.snapshot(), before);
	});

	test("a branch that cannot be deleted keeps the state until it can", { skip: process.platform === "win32" }, async (t) => {
		const project = createProject(t);
		const owner = await startSession(t, project.dir, "owner");
		await owner.run("quick", "add one");
		project.commit("one.txt");
		const unhook = installHook(project, "reference-transaction", `[ "$1" = prepared ] && grep -q "0000000 refs/heads/${BRANCH}" && exit 1\nexit 0`);
		assert.match((await owner.run("end"))!.join("\n"), /Q1 is not closed out into main: .*branch -D/);
		assert.ok(existsSync(project.statePath));
		unhook();
		assert.deepEqual(await owner.run("end"), []);
		project.assertClosedOut(["one.txt"]);
	});

	test("a quick task needs a branch to return to", async (t) => {
		const project = createProject(t);
		project.git("checkout", "-q", "--detach");
		const before = project.snapshot();
		const owner = await startSession(t, project.dir, "owner");
		assert.match((await owner.run("quick", "add one"))!.join("\n"), /did not start: the checkout is not on a branch/);
		assert.deepEqual(project.snapshot(), before);
	});

	for (const who of ["owner", "user's takeover"]) {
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

			const message = (await session.run(who === "owner" ? "end" : "cleanup"))!.join("\n");
			assert.match(message, /quick task Q1 into main has a conflict.*commit the result.*git branch -D gsd\/quick\/1-add-one/);
			assert.ok(message.includes(project.dir));
			const conflicted = project.snapshot();
			assert.equal(conflicted.branch, "main");
			assert.equal(conflicted.status, "UU notes.md");
			await session.run("end");
			assert.deepEqual(await session.run("end"), [], "told once, not on every turn");
			assert.match((await session.run("quick", "another task"))!.join("\n"), /did not start: .*has a conflict/);
			assert.match((await foreign.run("quick", "another task"))!.join("\n"), /did not start: .*has a conflict/);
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

	for (const kind of ["written by 1.23.0", "guessed from the branch name"]) {
		test(`a state ${kind} waits for the user`, async (t) => {
			const project = createProject(t);
			const next = await startSession(t, project.dir, "next");
			project.git("checkout", "-q", "-b", BRANCH);
			project.commit("one.txt");
			if (kind === "written by 1.23.0") {
				mkdirSync(join(project.dir, ".gsd", "runtime"), { recursive: true });
				writeFileSync(project.statePath, JSON.stringify({
					basePath: project.dir,
					originalBranch: "main",
					quickBranch: BRANCH,
					taskNum: 1,
					slug: "add-one",
					description: "add one",
				}));
			}
			await assertOnlyLooks(project, next);
			await next.run("menu");
			project.assertClosedOut(["one.txt"]);
		});
	}

	// Each git hook kills the process while its closeout runs.
	for (const [stage, hook, guard] of [
		["checkout and merge", "post-checkout", ""],
		["merge and commit", "post-merge", ""],
		["commit and branch delete", "post-commit", ""],
		["branch delete and state removal", "reference-transaction", `[ "$1" = committed ] && grep -q "0000000 ${"refs/heads/" + BRANCH}" || exit 0`],
	]) {
		for (const finisher of ["resumed owner", "user"]) {
			test(`a kill between ${stage} is finished by the ${finisher}`, { skip: process.platform === "win32" }, async (t) => {
				const project = createProject(t);
				const [owner, next] = await Promise.all([
					startSession(t, project.dir, "owner"),
					startSession(t, project.dir, finisher === "user" ? "next" : "owner"),
				]);
				await owner.run("quick", "add one");
				project.commit("one.txt");
				// main moved on, so the squash is a real merge and not a fast-forward.
				const moved = project.git("commit-tree", "main^{tree}", "-p", "main", "-m", "chore: moved");
				project.git("update-ref", "refs/heads/main", moved);
				const unhook = installHook(project, hook, `${guard}\nkill -9 ${owner.pid}`);

				assert.equal(await owner.run("end"), null, "the owner died in its closeout");
				await owner.kill();
				unhook();
				assert.ok(existsSync(project.statePath));

				// Without the branch there is nothing left to merge, so nobody is asked.
				if (finisher === "user" && project.git("branch", "--list", BRANCH)) {
					await assertOnlyLooks(project, next);
					assert.doesNotMatch((await next.run("cleanup"))!.join("\n"), /blocked/);
				} else {
					assert.deepEqual(await next.run("end"), []);
				}
				project.assertClosedOut(["one.txt"]);
				assert.equal(project.git("status", "--porcelain"), "");
			});
		}
	}
});
