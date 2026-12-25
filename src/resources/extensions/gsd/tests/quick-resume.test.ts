// Interrupted headless quick tasks must not silently turn into new tasks (#3236).
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { isBlockedNotification, isTerminalNotification } from "../../../../headless-events.ts";
import { cleanupQuickBranch, handleQuick, quickDirectoryIdentity } from "../quick.ts";

test("retry fingerprints distinguish consecutive file IDs above the safe integer range", () => {
  const ino = 2n ** 53n;
  assert.equal(Number(ino), Number(ino + 1n));
  assert.notEqual(quickDirectoryIdentity({ dev: 1n, ino }), quickDirectoryIdentity({ dev: 1n, ino: ino + 1n }));
});

for (const isolation of ["none", "branch"]) {
  test(`headless quick reuses only a matching interrupted task (isolation: ${isolation})`, async (t) => {
    const cwd = process.cwd();
    const prior = process.env.GSD_HEADLESS;
    const repo = realpathSync(mkdtempSync(join(tmpdir(), "quick-resume-")));
    t.after(() => {
      process.chdir(cwd);
      if (prior === undefined) delete process.env.GSD_HEADLESS;
      else process.env.GSD_HEADLESS = prior;
      rmSync(repo, { recursive: true, force: true });
    });
    process.chdir(repo);
    process.env.GSD_HEADLESS = "1";
    const git = (...args: string[]) => execFileSync("git", args, { stdio: "pipe" });
    git("init", "-b", "main");
    git("config", "user.name", "Quick Test");
    git("config", "user.email", "quick@example.invalid");
    mkdirSync(".gsd");
    writeFileSync(".gsd/PREFERENCES.md", `---\ngit:\n  isolation: ${isolation}\n---\n`);
    writeFileSync(".gitignore", ".gsd/runtime/\n");
    git("add", ".gitignore", ".gsd/PREFERENCES.md");
    git("commit", "-m", "init");

    const sent: string[] = [];
    const notices: string[] = [];
    let sessionId = "original";
    const run = (args: string) => handleQuick(args, {
      sessionManager: { getSessionId: () => sessionId, getSessionFile: () => sessionId + ".jsonl" },
      ui: { notify: (message: string) => notices.push(message) },
    } as any, { sendMessage: ({ content }: { content: string }) => sent.push(content) } as any);
    const request = "--validate fix login";
    const resume = "--resume-task 1 " + request;
    const task = ".gsd/quick/1-fix-login";
    const isolated = isolation === "branch";
    const marker = isolated ? ".gsd/runtime/quick-return.json" : ".git/gsd-quick-1.json";
    await run(request);
    assert.equal(sent.length, 1);
    const branch = isolation === "branch" ? "gsd/quick/1-fix-login" : "main";
    assert.equal(git("branch", "--show-current").toString().trim(), branch);
    sessionId = "replacement";
    await run(resume);
    assert.equal(sent.length, 1, "live owner prevents a second dispatch");
    const refusal = { type: "extension_ui_request", method: "notify", message: notices.at(-1) };
    assert.ok(isTerminalNotification(refusal), "a refusal must end the headless wait");
    assert.ok(isBlockedNotification(refusal));
    const raw = readFileSync(marker, "utf8");
    const record = JSON.parse(raw);
    const owner = isolated ? record.retry : record;
    assert.ok(!JSON.stringify(owner).includes("fix login"), "no extra plaintext prompt in the retry record");
    const pid = spawnSync(process.execPath, ["-e", ""]).pid;
    const withOwner = (changes: object) => {
      const retry = { ...owner, pid, ...changes };
      return JSON.stringify(isolated ? { ...record, retry } : retry);
    };
    const stale = withOwner({});
    for (const invalid of ["{", withOwner({ pid: null }), withOwner({ host: "foreign.invalid" }),
      ...(isolated ? [{ sessionId: "other" }, { starting: true }, { conflict: true }, { retry: undefined }]
        .map(change => JSON.stringify({ ...JSON.parse(stale), ...change })) : [])]) {
      writeFileSync(marker, invalid);
      await run(resume);
      assert.equal(sent.length, 1);
      assert.equal(readFileSync(marker, "utf8"), invalid);
    }
    writeFileSync(marker, stale);
    if (isolated) {
      await run(request);
      assert.equal(sent.length, 1, "a repeated prompt cannot take over an open quick branch");
      assert.equal(readFileSync(marker, "utf8"), stale);
      assert.equal(existsSync(".git/gsd-quick-1.json"), false);
    }
    for (const other of ["--resume-task 0 fix login", "--resume-task 1 fix login", "--resume-task 2 " + request, resume + "!"]) {
      await run(other);
      assert.equal(sent.length, 1, other);
    }
    renameSync(task, ".gsd/saved-task");
    await run(resume);
    assert.equal(existsSync(task), false, "missing task directory not recreated");
    mkdirSync(task);
    await run(resume);
    assert.equal(sent.length, 1, "a replacement directory is not the original");
    rmSync(task, { recursive: true });
    renameSync(".gsd/saved-task", task);
    mkdirSync(".gsd/quick/1-other");
    await run(resume);
    assert.equal(sent.length, 1, "ambiguous task directory");
    assert.equal(readFileSync(marker, "utf8"), stale);
    rmSync(".gsd/quick/1-other", { recursive: true });
    mkdirSync(marker + ".lock");
    await run(resume);
    assert.equal(sent.length, 1, "concurrent owner move");
    assert.equal(readFileSync(marker, "utf8"), stale);
    rmSync(marker + ".lock", { recursive: true });
    git("switch", "-c", "different");
    await run(resume);
    assert.equal(sent.length, 1);
    git("switch", branch);
    git("commit", "--allow-empty", "-m", "already committed");
    await run(resume);
    assert.equal(sent.length, 1, "HEAD changed");
    const changedHead = git("rev-parse", "HEAD").toString().trim();
    git("reset", "--soft", "HEAD~1");
    if (isolated) {
      git("branch", "-f", "main", changedHead);
      await run(resume);
      assert.equal(sent.length, 1, "the original branch moved");
      assert.equal(readFileSync(marker, "utf8"), stale);
      git("branch", "-f", "main", "HEAD");
    }
    writeFileSync(join(task, "1-PLAN.md"), "preserve the plan");
    writeFileSync(".gsd/unrelated.md", "unrelated");
    await run(resume);
    assert.equal(sent.length, 1, "changes outside the task directory block a retry");
    assert.equal(readFileSync(".gsd/unrelated.md", "utf8"), "unrelated");
    rmSync(".gsd/unrelated.md");
    writeFileSync("draft", "preserve me");
    await run(resume);
    assert.equal(sent.length, 1);
    assert.equal(readFileSync("draft", "utf8"), "preserve me");
    git("add", "draft");
    await run(resume);
    assert.equal(sent.length, 1, "staged work");
    assert.equal(git("diff", "--cached", "--name-only").toString().trim(), "draft");
    git("restore", "--staged", "draft");
    rmSync("draft");
    writeFileSync(join(task, "1-SUMMARY.md"), "done");
    await run(resume);
    assert.equal(sent.length, 1);
    assert.equal(readFileSync(marker, "utf8"), stale);
    rmSync(join(task, "1-SUMMARY.md"));

    if (process.platform === "win32") {
      process.chdir(repo.replace(/^[A-Z]:/, drive => drive.toLowerCase()));
    }
    await run(resume);
    assert.equal(sent.length, 2);
    assert.equal(readFileSync(join(task, "1-PLAN.md"), "utf8"), "preserve the plan");
    rmSync(join(task, "1-PLAN.md"));
    assert.match(sent[1], /Post-execution verification/);
    assert.match(sent[1], /1-fix-login\/1-SUMMARY.md/);
    assert.match(notices.at(-1)!, /^Quick task 1: fix login/);
    assert.deepEqual(readdirSync(".gsd/quick"), ["1-fix-login"]);
    assert.match(sent[1], /Resume the interrupted task/);
    assert.equal(git("branch", "--show-current").toString().trim(), branch);
    const transferred = readFileSync(marker, "utf8");
    if (isolated) {
      assert.equal(JSON.parse(transferred).sessionId, sessionId);
      assert.equal(JSON.parse(transferred).sessionFile, "replacement.jsonl");
      assert.throws(() => cleanupQuickBranch(repo, { sessionId: "original" }), /not finished/);
    } else {
      assert.equal(cleanupQuickBranch(repo, { sessionId: "original" }), false);
    }
    assert.equal(readFileSync(marker, "utf8"), transferred);
    writeFileSync("deliverable", "finished");
    git("add", "deliverable");
    git("commit", "-m", "fix login");
    writeFileSync("unrelated", "leave alone");
    assert.equal(cleanupQuickBranch(repo, { sessionId }), isolated);
    assert.equal(git("branch", "--show-current").toString().trim(), "main");
    assert.equal(readFileSync("deliverable", "utf8"), "finished");
    assert.equal(git("status", "--porcelain").toString().trim(), "?? unrelated");
    rmSync("unrelated");
    assert.equal(existsSync(marker), false, "normal closeout retires the resume claim");
    await run(resume);
    assert.equal(sent.length, 2, "legacy or completed task cannot be resumed");
    await run(request);
    assert.equal(sent.length, 3);
    assert.ok(existsSync(".gsd/quick/2-fix-login"));
    cleanupQuickBranch(repo, { sessionId });
    await run('"--resume-task 3 fix login"');
    assert.equal(sent.length, 3, "a quoted retry cannot silently start task 3");
    await run('"document the --resume-task option"');
    assert.equal(sent.length, 4, "quoted headless description");
    cleanupQuickBranch(repo, { sessionId });
    delete process.env.GSD_HEADLESS;
    await run("document the --resume-task option");
    assert.equal(sent.length, 5, "interactive description");
  });
}
