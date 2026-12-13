// Interrupted headless quick tasks must not silently turn into new tasks (#3236).
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { isBlockedNotification, isTerminalNotification } from "../../../../headless-events.ts";
import { cleanupQuickBranch, handleQuick } from "../quick.ts";

for (const isolation of ["none", "branch"]) {
  test(`headless quick reuses only a matching interrupted task (isolation: ${isolation})`, async (t) => {
    const cwd = process.cwd();
    const prior = process.env.GSD_HEADLESS;
    const repo = mkdtempSync(join(tmpdir(), "quick-resume-"));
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
    writeFileSync(".gitignore", ".gsd/\n");
    git("add", ".gitignore");
    git("commit", "-m", "init");

    const sent: string[] = [];
    const notices: string[] = [];
    const run = (args: string) => handleQuick(args, {
      ui: { notify: (message: string) => notices.push(message) },
    } as any, { sendMessage: ({ content }: { content: string }) => sent.push(content) } as any);
    const request = "--validate fix login";
    const resume = "--resume-task 1 " + request;
    const task = ".gsd/quick/1-fix-login";
    const marker = ".git/gsd-quick-1.json";
    await run(request);
    assert.equal(sent.length, 1);
    const branch = isolation === "branch" ? "gsd/quick/1-fix-login" : "main";
    assert.equal(git("branch", "--show-current").toString().trim(), branch);
    await run(resume);
    assert.equal(sent.length, 1, "live owner prevents a second dispatch");
    const refusal = { type: "extension_ui_request", method: "notify", message: notices.at(-1) };
    assert.ok(isTerminalNotification(refusal), "a refusal must end the headless wait");
    assert.ok(isBlockedNotification(refusal));
    const raw = readFileSync(marker, "utf8");
    assert.ok(!raw.includes("fix login"), "no plaintext prompt in the retry record");
    const owner = JSON.parse(raw);
    const pid = spawnSync(process.execPath, ["-e", ""]).pid;
    const stale = JSON.stringify({ ...owner, pid });
    writeFileSync(marker, stale);
    for (const other of ["--resume-task 0 fix login", "--resume-task 1 fix login", "--resume-task 2 " + request, resume + "!"]) {
      await run(other);
      assert.equal(sent.length, 1, other);
    }
    writeFileSync(marker, JSON.stringify({ ...owner, pid, host: "foreign.invalid" }));
    await run(resume);
    assert.equal(sent.length, 1);
    writeFileSync(marker, stale);
    git("switch", "-c", "different");
    await run(resume);
    assert.equal(sent.length, 1);
    git("switch", branch);
    git("commit", "--allow-empty", "-m", "already committed");
    await run(resume);
    assert.equal(sent.length, 1, "HEAD changed");
    git("reset", "--soft", "HEAD~1");
    writeFileSync("draft", "preserve me");
    await run(resume);
    assert.equal(sent.length, 1);
    assert.equal(readFileSync("draft", "utf8"), "preserve me");
    rmSync("draft");
    writeFileSync(join(task, "1-SUMMARY.md"), "done");
    await run(resume);
    assert.equal(sent.length, 1);
    assert.equal(readFileSync(marker, "utf8"), stale);
    rmSync(join(task, "1-SUMMARY.md"));

    await run(resume);
    assert.equal(sent.length, 2);
    assert.match(sent[1], /Post-execution verification/);
    assert.match(sent[1], /1-fix-login\/1-SUMMARY.md/);
    assert.match(notices.at(-1)!, /^Quick task 1: fix login/);
    assert.deepEqual(readdirSync(".gsd/quick"), ["1-fix-login"]);
    assert.match(sent[1], /Resume the interrupted task/);
    assert.equal(git("branch", "--show-current").toString().trim(), branch);
    cleanupQuickBranch();
    assert.equal(existsSync(marker), false, "normal closeout retires the resume claim");
    await run(resume);
    assert.equal(sent.length, 2, "legacy or completed task cannot be resumed");
    await run(request);
    assert.equal(sent.length, 3);
    assert.ok(existsSync(".gsd/quick/2-fix-login"));
  });
}
