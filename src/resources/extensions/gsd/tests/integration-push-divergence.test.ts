// Project/App: gsd-pi
// File Purpose: Exercise closeout publication after a second writer advances the remote.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import { checkGitHealth } from "../doctor-git-checks.ts";
import type { DoctorIssue } from "../doctor-types.ts";
import { closeDatabase, insertMilestone, openDatabase } from "../gsd-db.ts";
import { pushIntegrationBranchIfAhead } from "../publication.ts";
import { closeUnit } from "../unit-closeout.ts";
import { git, makeTempRepo } from "./test-utils.ts";

function fixture(t: TestContext) {
  const repo = makeTempRepo("gsd-push-first-");
  const writer = makeTempRepo("gsd-push-second-");
  t.after(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(writer, { recursive: true, force: true });
  });
  const bare = join(writer, "remote.git");
  git(repo, "init", "--bare", bare);
  git(repo, "remote", "add", "team", bare);
  git(repo, "push", "-u", "team", "main");
  git(writer, "fetch", bare, "main");
  git(writer, "checkout", "--detach", "FETCH_HEAD");
  git(writer, "commit", "--allow-empty", "-m", "remote work");
  git(writer, "push", bare, "HEAD:main");
  const marker = join(repo, "push-attempted");
  writeFileSync(join(repo, ".git/hooks/pre-push"), '#!/bin/sh\ntouch push-attempted\n', { mode: 0o755 });
  mkdirSync(join(repo, ".gsd"));
  writeFileSync(join(repo, ".gsd/PREFERENCES.md"),
    "---\nversion: 1\ngit:\n  auto_push: true\n  remote: team\n  main_branch: main\n---\n");
  const push = () => pushIntegrationBranchIfAhead({
    basePath: repo, branch: "main", milestoneId: "M001",
    prefs: { autoPush: true, autoPr: false, remote: "team" },
  });
  return { repo, bare, marker, push, remoteHead: git(writer, "rev-parse", "HEAD") };
}

test("closeout refreshes the destination, warns on divergence and retries after manual merge", (t) => {
  const { repo, bare, marker, push, remoteHead } = fixture(t);
  assert.equal(openDatabase(":memory:"), true);
  t.after(() => closeDatabase());
  insertMilestone({ id: "M001", title: "Closed", status: "complete" });
  const notices: string[] = [];
  const result = closeUnit({
    basePath: repo, unitType: "complete-milestone", unitId: "M001", boundary: "milestone", outcome: "complete",
  }, {
    isolationMode: () => "none",
    currentBranch: () => "main",
    commit: () => git(repo, "commit", "--allow-empty", "-m", "local work"),
    notify: (message, severity) => { if (severity === "warning") notices.push(message); },
  });
  assert.equal(result.gitVerdict, "committed");
  assert.match(result.notice ?? "", /main.*team\/main.*manual/i);
  assert.deepEqual(notices, [result.notice]);
  assert.equal(git(repo, "rev-parse", "team/main"), remoteHead);
  assert.equal(git(bare, "rev-parse", "main"), remoteHead);
  assert.equal(git(repo, "log", "-1", "--format=%s"), "local work");
  assert.equal(existsSync(marker), false);

  git(repo, "merge", "--no-edit", "team/main");
  assert.equal(push().pushed, true);
  assert.equal(existsSync(marker), true);
  assert.equal(git(bare, "rev-parse", "main"), git(repo, "rev-parse", "main"));
});

test("behind-only closeout reports the remote move without changing HEAD or pushing", (t) => {
  const { repo, push, marker } = fixture(t);
  const before = git(repo, "rev-parse", "HEAD");
  const result = push();
  assert.equal(result.pushed, false);
  assert.match(result.pushError ?? "", /behind.*team\/main/i);
  assert.equal(git(repo, "rev-parse", "HEAD"), before);
  assert.equal(existsSync(marker), false);
});

test("a rewritten remote branch is reported as divergence, not as an access failure", (t) => {
  const { repo, bare, marker, push } = fixture(t);
  git(repo, "fetch", "team", "main");
  const rewriter = makeTempRepo("gsd-push-rewrite-");
  t.after(() => rmSync(rewriter, { recursive: true, force: true }));
  git(rewriter, "fetch", bare, "main");
  git(rewriter, "checkout", "--detach", "FETCH_HEAD~1");
  git(rewriter, "commit", "--allow-empty", "-m", "rewritten remote work");
  git(rewriter, "push", "--force", bare, "HEAD:main");
  const rewrittenHead = git(rewriter, "rev-parse", "HEAD");
  git(repo, "commit", "--allow-empty", "-m", "local work");
  const localHead = git(repo, "rev-parse", "HEAD");

  const result = push();
  assert.equal(result.pushed, false);
  assert.match(result.pushError ?? "", /diverged.*team\/main/i);
  assert.equal(git(repo, "rev-parse", "team/main"), rewrittenHead);
  assert.equal(git(repo, "rev-parse", "HEAD"), localHead);
  assert.equal(git(bare, "rev-parse", "main"), rewrittenHead);
  assert.equal(existsSync(marker), false);
});

test("doctor reports two-sided divergence from local tracking refs only", async (t) => {
  const { repo } = fixture(t);
  git(repo, "fetch", "team", "main");
  const diagnose = async () => {
    const issues: DoctorIssue[] = [];
    await checkGitHealth(repo, issues, [], () => false);
    return issues.filter(issue => issue.code === "integration_branch_diverged");
  };
  assert.deepEqual(await diagnose(), []);
  git(repo, "commit", "--allow-empty", "-m", "local work");
  const [issue] = await diagnose();
  assert.equal(issue?.severity, "warning");
  assert.equal(issue.fixable, false);
  assert.match(issue.message, /team\/main.*manual/i);
});
