// Project/App: gsd-pi
// File Purpose: Worktree Lifecycle Module — typed-result contract tests for enterMilestone (ADR-016).
import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync, realpathSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync, spawn } from "node:child_process";
import {
  WorktreeLifecycle,
  mergeMilestoneStandalone,
  type WorktreeLifecycleDeps,
  type WorktreeLifecycleTestOverrides,
  type NotifyCtx,
} from "../worktree-lifecycle.js";
import { WorktreeStateProjection } from "../worktree-state-projection.js";
import { queryJournal } from "../journal.js";
import { AutoSession } from "../auto/session.js";
import { openDatabase, closeDatabase, getMilestone, insertMilestone, _getAdapter } from "../gsd-db.js";
import { setStderrLoggingEnabled, _resetLogs } from "../workflow-logger.js";
import { getAutoWorker, registerAutoWorker } from "../db/auto-workers.js";
import { claimMilestoneLease, getMilestoneLease } from "../db/milestone-leases.js";

// ─── Helpers ─────────────────────────────────────────────────────────────────

interface CallLog {
  fn: string;
  args: unknown[];
}

// The C1-C4-inlined primitive overrides come from
// `WorktreeLifecycleTestOverrides`, the test seam exported by the Module.
// Lifecycle reads these through `primitiveOverrides()` when present and
// falls back to direct imports otherwise.
type LegacyTestDeps = WorktreeLifecycleDeps & WorktreeLifecycleTestOverrides;

function makeSession(overrides?: Partial<AutoSession>): AutoSession {
  const s = new AutoSession();
  s.basePath = overrides?.basePath ?? "/project";
  s.originalBasePath = overrides?.originalBasePath ?? "/project";
  Object.assign(s, overrides);
  return s;
}

function makeDeps(
  overrides?: Partial<LegacyTestDeps>,
): LegacyTestDeps & { calls: CallLog[] } {
  const calls: CallLog[] = [];
  // ADR-016 phase 2 / C-track close-out: WorktreeLifecycleDeps is now a
  // 3-field bag (gitServiceFactory, worktreeProjection, mergeMilestone).
  // Tests still pass legacy override hooks via `LegacyTestDeps` — Lifecycle
  // ignores the extras structurally and reads them through the C1-healing
  // primitive-override pattern when stubs are needed.
  const deps: LegacyTestDeps & { calls: CallLog[] } = {
    calls,
    gitServiceFactory: (basePath: string) => {
      calls.push({ fn: "gitServiceFactory", args: [basePath] });
      return { basePath } as unknown as ReturnType<
        WorktreeLifecycleDeps["gitServiceFactory"]
      >;
    },
    worktreeProjection: new WorktreeStateProjection(),
    // Legacy stubs — Lifecycle no longer reads these post-C2; preserved as
    // no-ops so existing test fixtures keep type-checking.
    isInAutoWorktree: () => false,
    autoCommitCurrentBranch: (
      basePath: string,
      unitType: string,
      unitId: string,
      taskContext?: unknown,
    ) => {
      calls.push({ fn: "autoCommitCurrentBranch", args: [basePath, unitType, unitId, taskContext] });
      return null;
    },
    autoWorktreeBranch: (mid: string) => `milestone/${mid}`,
    teardownAutoWorktree: () => {},
    mergeMilestone: () => ({ pushed: false, codeFilesChanged: true }),
    ...overrides,
  };
  return deps;
}

/**
 * Create a real temporary git repo for tests that exercise the inlined
 * worktree-manager primitives (post-C2). Returns the realpath of the new
 * repo. Tests that previously relied on `deps.createAutoWorktree`,
 * `deps.enterAutoWorktree`, etc. now drive Lifecycle through these
 * fixtures.
 */
function makeGitRepoBase(opts?: {
  isolation?: "worktree" | "branch" | "none";
  unborn?: boolean;
}): string {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "gsd-lifecycle-git-")));
  const git = (args: string[]): void => {
    execFileSync("git", args, { cwd: base, stdio: "pipe" });
  };
  git(["init", "-b", "main"]);
  git(["config", "user.email", "test@test.com"]);
  git(["config", "user.name", "Test"]);
  writeFileSync(join(base, "README.md"), "# test\n");
  writeFileSync(join(base, ".gitignore"), ".gsd/worktrees/\n");
  mkdirSync(join(base, ".gsd"), { recursive: true });
  if (opts?.isolation && opts.isolation !== "none") {
    writeFileSync(
      join(base, ".gsd", "preferences.md"),
      `## Git\n- isolation: ${opts.isolation}\n`,
    );
  }
  if (!opts?.unborn) {
    git(["add", "."]);
    git(["commit", "-m", "init"]);
  }
  return base;
}

function cleanupRepoBase(base: string, previousCwd?: string): void {
  try { closeDatabase(); } catch { /* noop */ }
  try { if (previousCwd) process.chdir(previousCwd); } catch { /* noop */ }
  try { rmSync(base, { recursive: true, force: true }); } catch { /* noop */ }
}

function makeCtx(): NotifyCtx & {
  messages: Array<{ msg: string; level?: string }>;
} {
  const messages: Array<{ msg: string; level?: string }> = [];
  return {
    messages,
    notify: (msg, level) => {
      messages.push({ msg, level });
    },
  };
}

function makeDbBase(): string {
  const base = mkdtempSync(join(tmpdir(), "gsd-lifecycle-"));
  mkdirSync(join(base, ".gsd"), { recursive: true });
  return base;
}

function cleanupDbBase(base: string): void {
  try { closeDatabase(); } catch { /* noop */ }
  try { rmSync(base, { recursive: true, force: true }); } catch { /* noop */ }
}

// ─── enterMilestone — typed-result contract ──────────────────────────────────

test("enterMilestone returns ok:true mode:worktree on successful create", (t) => {
  // ADR-016 phase 2 / C2 (#5625): the worktree-manager primitives are
  // inlined, so the success path needs a real git repo. The test exercises
  // Lifecycle.enterMilestone end-to-end against `createAutoWorktree`'s
  // real implementation in `auto-worktree.ts`.
  const previousCwd = process.cwd();
  const base = makeGitRepoBase({ isolation: "worktree" });
  t.after(() => cleanupRepoBase(base, previousCwd));

  const s = makeSession({ basePath: base, originalBasePath: base });
  const deps = makeDeps();
  const ctx = makeCtx();
  const lifecycle = new WorktreeLifecycle(s, deps);

  const result = lifecycle.enterMilestone("M001", ctx);

  assert.equal(result.ok, true, `expected ok:true, got: ${JSON.stringify(result)}`);
  if (result.ok) {
    assert.equal(result.mode, "worktree");
    assert.ok(
      result.path.endsWith("/.gsd-worktrees/M001"),
      `expected path to end with /.gsd-worktrees/M001, got ${result.path}`,
    );
  }
  assert.ok(
    s.basePath.endsWith("/.gsd-worktrees/M001"),
    `expected s.basePath to end with /.gsd-worktrees/M001, got ${s.basePath}`,
  );
  // After C3 (#5626) `invalidateAllCaches` is inlined; assertion against
  // `deps.calls` for cache invalidation is no longer possible.
});

test("enterMilestone returns ok:true mode:branch on successful branch fallback", (t) => {
  // Real fixture with isolation:branch — `enterBranchModeForMilestone`'s
  // real implementation runs against the temp repo.
  const previousCwd = process.cwd();
  const base = makeGitRepoBase({ isolation: "branch" });
  t.after(() => cleanupRepoBase(base, previousCwd));

  const s = makeSession({ basePath: base, originalBasePath: base });
  const deps = makeDeps({ getIsolationMode: () => "branch" });
  const ctx = makeCtx();
  const lifecycle = new WorktreeLifecycle(s, deps);

  const result = lifecycle.enterMilestone("M001", ctx);

  assert.equal(result.ok, true, `expected ok:true, got: ${JSON.stringify(result)}`);
  if (result.ok) {
    assert.equal(result.mode, "branch");
    assert.equal(result.path, base);
  }
  // Branch mode does not mutate s.basePath
  assert.equal(s.basePath, base);
});

test("enterMilestone returns ok:true mode:none when isolation disabled", () => {
  const s = makeSession();
  const deps = makeDeps({ getIsolationMode: () => "none" });
  const ctx = makeCtx();
  const lifecycle = new WorktreeLifecycle(s, deps);

  const result = lifecycle.enterMilestone("M001", ctx);

  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.mode, "none");
    assert.equal(result.path, "/project");
  }
  assert.equal(s.basePath, "/project");
});

test("enterMilestone classifies a stale worktree registration as stale-worktree-registration (#2317)", (t) => {
  // Issue #2317: after a reconcile-removal, git's .git/worktrees/<name> admin
  // metadata can survive (locked entry). On resume, enterMilestone must
  // classify this failure so auto-mode can STOP instead of resuming onto the
  // project root and operating on the wrong tree.
  const previousCwd = process.cwd();
  const base = makeGitRepoBase({ isolation: "worktree" });
  t.after(() => cleanupRepoBase(base, previousCwd));

  // First entry (fresh session) creates the worktree for real.
  const first = new WorktreeLifecycle(
    makeSession({ basePath: base, originalBasePath: base }),
    makeDeps(),
  ).enterMilestone("M001", makeCtx());
  assert.equal(first.ok, true, `fixture precondition: first entry should succeed: ${JSON.stringify(first)}`);

  // Orphan the worktree: lock the registration, remove the directory.
  const wtPath = join(base, ".gsd-worktrees", "M001");
  execFileSync("git", ["worktree", "lock", wtPath], { cwd: base, stdio: "pipe" });
  rmSync(wtPath, { recursive: true, force: true });

  // Resume = fresh session re-entering the milestone.
  const s2 = makeSession({ basePath: base, originalBasePath: base });
  const ctx2 = makeCtx();
  const result = new WorktreeLifecycle(s2, makeDeps()).enterMilestone("M001", ctx2);

  assert.equal(result.ok, false, "expected ok:false");
  if (!result.ok) {
    assert.equal(
      result.reason,
      "stale-worktree-registration",
      `expected reason stale-worktree-registration, got: ${result.reason}`,
    );
  }
  // Interactive session-level degrade is preserved (established pattern).
  assert.equal(s2.isolationDegraded, true, "isolation should be flagged degraded for the session");
  assert.ok(
    ctx2.messages.some((m) => m.level === "warning" && m.msg.includes("stale worktree registration")),
    `warning with remediation expected, got: ${JSON.stringify(ctx2.messages)}`,
  );
});

test("adoptStrandedMilestone forces branch recovery even when normal preferences differ", (t) => {
  const previousCwd = process.cwd();
  const base = makeGitRepoBase({ isolation: "worktree" });
  t.after(() => cleanupRepoBase(base, previousCwd));

  const s = makeSession({ basePath: base, originalBasePath: base });
  const deps = makeDeps();
  const ctx = makeCtx();
  const lifecycle = new WorktreeLifecycle(s, deps);

  const result = lifecycle.adoptStrandedMilestone("M001", base, ctx, {
    mode: "branch",
  });

  assert.equal(result.ok, true, `expected ok:true, got: ${JSON.stringify(result)}`);
  if (result.ok) {
    assert.equal(result.mode, "branch");
    assert.equal(result.path, base);
  }
  assert.equal(s.basePath, base);
  assert.equal(s.strandedRecoveryIsolationMode, "branch");
  const currentBranch = execFileSync("git", ["branch", "--show-current"], {
    cwd: base,
    encoding: "utf-8",
  }).trim();
  assert.equal(currentBranch, "milestone/M001");
});

test("enterMilestone honors stranded branch recovery instead of recreating the worktree", (t) => {
  // Regression: after adoptStrandedMilestone checks out milestone/M001 in
  // the project root, a plain enterMilestone under isolation:worktree used
  // to attempt `git worktree add`, which git refuses ("branch is already in
  // use by another worktree" — the root checkout IS the conflicting
  // worktree), tripping a creation-failed warning and degrading isolation.
  // The recovery override must keep re-entries in branch mode.
  const previousCwd = process.cwd();
  const base = makeGitRepoBase({ isolation: "worktree" });
  t.after(() => cleanupRepoBase(base, previousCwd));

  const s = makeSession({ basePath: base, originalBasePath: base });
  const deps = makeDeps();
  const ctx = makeCtx();
  const lifecycle = new WorktreeLifecycle(s, deps);

  const adopted = lifecycle.adoptStrandedMilestone("M001", base, ctx, {
    mode: "branch",
  });
  assert.equal(adopted.ok, true, `expected adopt ok:true, got: ${JSON.stringify(adopted)}`);

  const result = lifecycle.enterMilestone("M001", ctx);

  assert.equal(result.ok, true, `expected ok:true, got: ${JSON.stringify(result)}`);
  if (result.ok) {
    assert.equal(result.mode, "branch");
    assert.equal(result.path, base);
  }
  assert.equal(s.basePath, base);
  assert.equal(s.isolationDegraded, false, "intentional branch adoption must not degrade isolation");
  assert.equal(
    ctx.messages.some((m) => m.msg.includes("creation for M001 failed")),
    false,
    "re-entry must not attempt (and fail) canonical worktree creation",
  );
});

test("enterMilestone retries branch isolation when session is degraded", (t) => {
  const previousCwd = process.cwd();
  const base = makeGitRepoBase({ isolation: "branch" });
  t.after(() => cleanupRepoBase(base, previousCwd));

  const s = makeSession({
    basePath: base,
    originalBasePath: base,
    isolationDegraded: true,
  });
  const deps = makeDeps();
  const ctx = makeCtx();
  const lifecycle = new WorktreeLifecycle(s, deps);

  const result = lifecycle.enterMilestone("M001", ctx);

  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.mode, "branch");
    assert.equal(result.path, base);
  }
  assert.equal(s.isolationDegraded, false);
  assert.equal(s.basePath, base);
  assert.equal(s.milestoneLeaseToken, null);
});

test("enterMilestone establishes an integration ref before branch isolation in a zero-commit repository", (t) => {
  const previousCwd = process.cwd();
  const base = makeGitRepoBase({ isolation: "branch", unborn: true });
  t.after(() => cleanupRepoBase(base, previousCwd));

  const s = makeSession({ basePath: base, originalBasePath: base });
  const lifecycle = new WorktreeLifecycle(s, makeDeps());

  const result = lifecycle.enterMilestone("M001", makeCtx());

  assert.equal(result.ok, true);
  assert.equal(
    execFileSync("git", ["branch", "--show-current"], { cwd: base, encoding: "utf8" }).trim(),
    "milestone/M001",
  );
  assert.ok(
    execFileSync("git", ["rev-parse", "--verify", "main^{commit}"], { cwd: base, encoding: "utf8" }).trim(),
    "branch entry must preserve a commit-backed integration branch",
  );
});

test("enterMilestone remains degraded when branch isolation retry fails", (t) => {
  const previousCwd = process.cwd();
  const base = makeGitRepoBase({ isolation: "branch" });
  t.after(() => cleanupRepoBase(base, previousCwd));
  rmSync(join(base, ".git"), { recursive: true, force: true });

  const s = makeSession({
    basePath: base,
    originalBasePath: base,
    isolationDegraded: true,
  });
  const deps = makeDeps();
  const ctx = makeCtx();
  const lifecycle = new WorktreeLifecycle(s, deps);

  const result = lifecycle.enterMilestone("M001", ctx);

  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.reason, "isolation-degraded");
  }
  assert.equal(s.isolationDegraded, true);
});

test("enterMilestone falls back to branch mode when session is degraded in worktree isolation", (t) => {
  const previousCwd = process.cwd();
  const base = makeGitRepoBase({ isolation: "worktree" });
  t.after(() => cleanupRepoBase(base, previousCwd));

  const s = makeSession({
    basePath: base,
    originalBasePath: base,
    isolationDegraded: true,
  });
  const deps = makeDeps();
  const ctx = makeCtx();
  const lifecycle = new WorktreeLifecycle(s, deps);

  const result = lifecycle.enterMilestone("M001", ctx);

  assert.equal(result.ok, true, `expected ok:true, got: ${JSON.stringify(result)}`);
  if (result.ok) {
    assert.equal(result.mode, "branch");
    assert.equal(result.path, base);
  }
  assert.equal(s.basePath, base);
  assert.equal(
    ctx.messages.some((m) =>
      m.level === "warning" &&
      m.msg.includes("Worktree isolation is degraded. Fell back to branch"),
    ),
    true,
  );
});

test("enterMilestone returns ok:false reason:creation-failed and degrades session on worktree throw", (t) => {
  // After C2 the worktree-manager primitives are inlined. Use a real
  // fixture and break the repo by deleting `.git` so any git op throws.
  const previousCwd = process.cwd();
  const base = makeGitRepoBase({ isolation: "worktree" });
  t.after(() => cleanupRepoBase(base, previousCwd));
  rmSync(join(base, ".git"), { recursive: true, force: true });

  const s = makeSession({ basePath: base, originalBasePath: base });
  const deps = makeDeps();
  const ctx = makeCtx();
  const lifecycle = new WorktreeLifecycle(s, deps);

  const result = lifecycle.enterMilestone("M001", ctx);

  assert.equal(result.ok, false, `expected ok:false, got: ${JSON.stringify(result)}`);
  if (!result.ok) {
    assert.equal(result.reason, "creation-failed");
    assert.ok(result.cause instanceof Error);
  }
  assert.equal(s.isolationDegraded, true);
  // s.basePath unchanged on failure
  assert.equal(s.basePath, base);
});

test("enterMilestone returns ok:false reason:creation-failed when branch mode throws", (t) => {
  // Branch-mode failure scenario: real fixture with isolation:branch, but
  // delete the `.git` directory so any branch operation throws.
  const previousCwd = process.cwd();
  const base = makeGitRepoBase({ isolation: "branch" });
  t.after(() => cleanupRepoBase(base, previousCwd));
  rmSync(join(base, ".git"), { recursive: true, force: true });

  const s = makeSession({ basePath: base, originalBasePath: base });
  const deps = makeDeps({ getIsolationMode: () => "branch" });
  const ctx = makeCtx();
  const lifecycle = new WorktreeLifecycle(s, deps);

  const result = lifecycle.enterMilestone("M001", ctx);

  assert.equal(result.ok, false, `expected ok:false, got: ${JSON.stringify(result)}`);
  if (!result.ok) {
    assert.equal(result.reason, "creation-failed");
  }
  assert.equal(s.isolationDegraded, true);
});

test("enterMilestone enters existing worktree when path resolves", (t) => {
  // After C2, `getAutoWorktreePath` runs against real git. To exercise the
  // "existing worktree" branch we pre-create the worktree on disk so
  // git's worktree list includes it.
  const previousCwd = process.cwd();
  const base = makeGitRepoBase({ isolation: "worktree" });
  t.after(() => cleanupRepoBase(base, previousCwd));
  const wt = join(base, ".gsd", "worktrees", "M001");
  execFileSync("git", ["checkout", "-b", "milestone/M001"], {
    cwd: base,
    stdio: "pipe",
  });
  execFileSync("git", ["checkout", "main"], { cwd: base, stdio: "pipe" });
  execFileSync(
    "git",
    ["worktree", "add", wt, "milestone/M001"],
    { cwd: base, stdio: "pipe" },
  );

  const s = makeSession({ basePath: base, originalBasePath: base });
  const deps = makeDeps();
  const ctx = makeCtx();
  const lifecycle = new WorktreeLifecycle(s, deps);

  const result = lifecycle.enterMilestone("M001", ctx);

  assert.equal(result.ok, true, `expected ok:true, got: ${JSON.stringify(result)}`);
  if (result.ok) {
    assert.equal(result.mode, "worktree");
    assert.ok(
      result.path.endsWith("/.gsd/worktrees/M001"),
      `expected path to end with /.gsd/worktrees/M001, got ${result.path}`,
    );
  }
});

test("enterMilestone returns ok:false reason:lease-conflict when another worker holds the lease", (t) => {
  const base = makeDbBase();
  t.after(() => cleanupDbBase(base));
  openDatabase(join(base, ".gsd", "gsd.db"));
  insertMilestone({ id: "M001", title: "Test", status: "active" });
  const holder = registerAutoWorker({ projectRootRealpath: base });
  const contender = registerAutoWorker({ projectRootRealpath: join(base, "other-project") });
  _getAdapter()!.prepare("UPDATE workers SET pid = :pid WHERE worker_id = :worker_id")
    .run({ ":pid": process.pid + 1, ":worker_id": contender });
  const claim = claimMilestoneLease(holder, "M001");
  assert.equal(claim.ok, true);

  const s = makeSession({ basePath: base, originalBasePath: base, workerId: contender });
  const deps = makeDeps();
  const ctx = makeCtx();
  const lifecycle = new WorktreeLifecycle(s, deps);

  const result = lifecycle.enterMilestone("M001", ctx);

  assert.equal(result.ok, false);
  if (!result.ok) {
    assert.equal(result.reason, "lease-conflict");
  }
  assert.equal(s.isolationDegraded, false);
  assert.equal(s.basePath, base);
  assert.equal(s.milestoneLeaseToken, null);
  assert.equal(deps.calls.filter((c) => c.fn === "getIsolationMode").length, 0);
  assert.equal(ctx.messages.length, 1);
  assert.equal(ctx.messages[0]?.level, "error");
});

test("enterMilestone reclaims the lease of a dead local holder and enters (#2851)", (t) => {
  const previousCwd = process.cwd();
  const base = makeGitRepoBase({ isolation: "worktree" });
  t.after(() => cleanupRepoBase(base, previousCwd));
  openDatabase(join(base, ".gsd", "gsd.db"));
  insertMilestone({ id: "M001", title: "Test", status: "active" });
  const holder = registerAutoWorker({ projectRootRealpath: base });
  _getAdapter()!.prepare("UPDATE workers SET pid = :pid WHERE worker_id = :worker_id")
    .run({ ":pid": -1, ":worker_id": holder });
  const claim = claimMilestoneLease(holder, "M001");
  assert.equal(claim.ok, true);
  const contender = registerAutoWorker({ projectRootRealpath: base });

  const s = makeSession({ basePath: base, originalBasePath: base, workerId: contender });
  const deps = makeDeps();
  const ctx = makeCtx();
  const lifecycle = new WorktreeLifecycle(s, deps);

  const result = lifecycle.enterMilestone("M001", ctx);

  assert.equal(result.ok, true, `expected ok:true after reclaim, got: ${JSON.stringify(result)}`);
  assert.equal(getAutoWorker(holder)?.status, "crashed", "dead holder must be marked crashed");
  const lease = getMilestoneLease("M001");
  assert.ok(lease);
  assert.equal(lease!.worker_id, contender, "entry must hold the reclaimed lease");
  assert.equal(lease!.fencing_token, 2, "reclaim takeover must advance the fencing token");
  assert.equal(s.milestoneLeaseToken, 2);
  const warning = ctx.messages.find((m) => m.level === "warning");
  assert.ok(warning?.msg.includes(holder), "entry must surface the reclaim to the user");
});

test("enterMilestone keeps the lease conflict for a live local holder (#2851)", (t) => {
  const live = spawn(process.execPath, ["-e", "setTimeout(() => {}, 30000)"], { stdio: "ignore" });
  assert.ok(live.pid !== undefined && live.pid > 0);
  const previousCwd = process.cwd();
  const base = makeGitRepoBase({ isolation: "worktree" });
  t.after(() => {
    live.kill();
    cleanupRepoBase(base, previousCwd);
  });
  openDatabase(join(base, ".gsd", "gsd.db"));
  insertMilestone({ id: "M001", title: "Test", status: "active" });
  const holder = registerAutoWorker({ projectRootRealpath: base });
  _getAdapter()!.prepare("UPDATE workers SET pid = :pid WHERE worker_id = :worker_id")
    .run({ ":pid": live.pid!, ":worker_id": holder });
  const claim = claimMilestoneLease(holder, "M001");
  assert.equal(claim.ok, true);
  const contender = registerAutoWorker({ projectRootRealpath: base });

  const s = makeSession({ basePath: base, originalBasePath: base, workerId: contender });
  const deps = makeDeps();
  const ctx = makeCtx();
  const lifecycle = new WorktreeLifecycle(s, deps);

  const result = lifecycle.enterMilestone("M001", ctx);

  assert.equal(result.ok, false, "a live holder's lease must never be stolen");
  if (!result.ok) {
    assert.equal(result.reason, "lease-conflict");
  }
  assert.equal(getAutoWorker(holder)?.status, "active", "live holder must not be marked crashed");
  assert.equal(getMilestoneLease("M001")?.worker_id, holder);
  assert.equal(s.milestoneLeaseToken, null);
});

test("enterMilestone is idempotent when already in the milestone worktree", (t) => {
  // Real-fixture variant after C2/C3. The session is already pointing at
  // the worktree path with currentMilestoneId set, so the idempotency
  // early-return inside `_enterMilestoneCore` fires without invoking the
  // inlined worktree primitives.
  const previousCwd = process.cwd();
  const base = makeGitRepoBase({ isolation: "worktree" });
  t.after(() => cleanupRepoBase(base, previousCwd));
  const wt = join(base, ".gsd", "worktrees", "M001");

  const s = makeSession({
    basePath: wt,
    originalBasePath: base,
    currentMilestoneId: "M001",
  });
  const deps = makeDeps();
  const ctx = makeCtx();
  const lifecycle = new WorktreeLifecycle(s, deps);

  const result = lifecycle.enterMilestone("M001", ctx);

  assert.equal(result.ok, true, `expected ok:true, got: ${JSON.stringify(result)}`);
  if (result.ok) {
    assert.equal(result.mode, "worktree");
    assert.equal(result.path, wt);
  }
  assert.equal(s.basePath, wt);
});

test("enterMilestone creates the worktree when a resumed session holds the project root under another path (#3633)", (t) => {
  // A resume restores originalBasePath from the pause and takes basePath from
  // the current shell. Both name the project root, so no worktree is entered.
  const previousCwd = process.cwd();
  const base = makeGitRepoBase({ isolation: "worktree" });
  const link = `${base}-link`;
  symlinkSync(base, link, "junction");
  t.after(() => {
    cleanupRepoBase(base, previousCwd);
    rmSync(link, { recursive: true, force: true });
  });

  const s = makeSession({ basePath: link, originalBasePath: base, currentMilestoneId: "M001" });
  const result = new WorktreeLifecycle(s, makeDeps()).enterMilestone("M001", makeCtx());

  assert.equal(result.ok, true, `expected ok:true, got: ${JSON.stringify(result)}`);
  const worktree = join(base, ".gsd-worktrees", "M001");
  assert.ok(existsSync(join(worktree, ".git")), "the milestone worktree must exist");
  assert.equal(realpathSync(s.basePath), realpathSync(worktree));
});

test("enterMilestone returns ok:false reason:invalid-milestone-id on path traversal", () => {
  const s = makeSession();
  const deps = makeDeps();
  const ctx = makeCtx();
  const lifecycle = new WorktreeLifecycle(s, deps);

  const traversal = lifecycle.enterMilestone("../escape", ctx);
  const separator = lifecycle.enterMilestone("a/b", ctx);

  assert.equal(traversal.ok, false);
  if (!traversal.ok) {
    assert.equal(traversal.reason, "invalid-milestone-id");
  }
  assert.equal(separator.ok, false);
  if (!separator.ok) {
    assert.equal(separator.reason, "invalid-milestone-id");
  }
});

// ─── exitMilestone — typed-result contract ────────────────────────────────────
//
// The delegation-shape tests that lived here were retired in slice 7 / step
// D of ADR-016: Lifecycle no longer takes a `resolverFactory`. The merge
// behaviour they covered now runs inside Lifecycle directly and is exercised
// end-to-end by the merge-mode tests in worktree-resolver.test.ts (which
// drive Lifecycle through Resolver delegation until step E retires the
// Resolver class entirely). When that retirement lands, those tests move
// here verbatim.
test("exitMilestone forwards preserveWorktree to teardown on non-merge exit", () => {
  let capturedOpts: { preserveBranch?: boolean; preserveWorktree?: boolean } | undefined;
  const s = makeSession({
    basePath: "/project/.gsd/worktrees/M001",
    originalBasePath: "/project",
  });
  const deps = makeDeps({
    isInAutoWorktree: () => true,
    teardownAutoWorktree: (_basePath, _mid, opts) => {
      capturedOpts = opts;
    },
  });
  const lifecycle = new WorktreeLifecycle(s, deps);

  const result = lifecycle.exitMilestone(
    "M001",
    { merge: false, preserveBranch: true, preserveWorktree: true },
    makeCtx(),
  );

  assert.deepEqual(result, { ok: true, merged: false, codeFilesChanged: false });
  assert.deepEqual(capturedOpts, { preserveBranch: true, preserveWorktree: true });
});

test("exitMilestone leaves a dirty worktree intact when auto-commit fails (#1492)", (t) => {
  const previousCwd = process.cwd();
  const base = makeGitRepoBase({ isolation: "worktree" });
  t.after(() => cleanupRepoBase(base, previousCwd));

  const s = makeSession({ basePath: base, originalBasePath: base });
  const ctx = makeCtx();
  const lifecycle = new WorktreeLifecycle(
    s,
    makeDeps({
      isInAutoWorktree: () => true,
      autoCommitCurrentBranch: () => {
        throw new Error("gitleaks blocked");
      },
      teardownAutoWorktree: undefined,
    }),
  );

  const entered = lifecycle.enterMilestone("M001", ctx);
  assert.equal(entered.ok, true, `expected enter ok:true, got: ${JSON.stringify(entered)}`);
  if (!entered.ok) return;
  const wtPath = entered.path;
  writeFileSync(join(wtPath, "uncommitted.ts"), "export const x = 1;\n");

  const result = lifecycle.exitMilestone(
    "M001",
    { merge: false, preserveBranch: true },
    ctx,
  );

  assert.deepEqual(result, { ok: true, merged: false, codeFilesChanged: false });
  assert.equal(existsSync(wtPath), true, "dirty worktree must remain on disk");
  assert.equal(existsSync(join(wtPath, "uncommitted.ts")), true);
  assert.equal(existsSync(join(base, ".gsd", "quarantine", "worktrees")), false);
  assert.ok(
    ctx.messages.some(
      (m) => m.level === "error" && m.msg.includes(wtPath) && m.msg.includes("left intact"),
    ),
    `expected error notify naming the worktree path, got: ${JSON.stringify(ctx.messages)}`,
  );
});

test("exitMilestone merge does not create a 'complete' row for a milestone with no DB row", (t) => {
  const previousCwd = process.cwd();
  const base = makeGitRepoBase({ isolation: "worktree" });
  const previousStderr = setStderrLoggingEnabled(false);
  t.after(() => {
    setStderrLoggingEnabled(previousStderr);
    _resetLogs();
    cleanupRepoBase(base, previousCwd);
  });
  execFileSync("git", ["checkout", "-b", "milestone/M001"], { cwd: base, stdio: "pipe" });
  execFileSync("git", ["checkout", "main"], { cwd: base, stdio: "pipe" });
  const wt = join(base, ".gsd", "worktrees", "M001");
  execFileSync("git", ["worktree", "add", wt, "milestone/M001"], { cwd: base, stdio: "pipe" });
  mkdirSync(join(base, ".gsd", "milestones", "M001"), { recursive: true });
  writeFileSync(join(base, ".gsd", "milestones", "M001", "M001-ROADMAP.md"), "# M001\n- [x] S01: Slice one\n");
  openDatabase(":memory:");
  _resetLogs();
  process.chdir(wt);

  const result = new WorktreeLifecycle(
    makeSession({ basePath: wt, originalBasePath: base }),
    makeDeps(),
  ).exitMilestone("M001", { merge: true }, makeCtx());

  assert.deepEqual(result, { ok: true, merged: true, codeFilesChanged: true });
  assert.equal(getMilestone("M001"), null);
});

// ─── Queries (issue #5587) ────────────────────────────────────────────────────

test("isInMilestone returns true when session matches milestone id", () => {
  const s = makeSession();
  s.currentMilestoneId = "M001";
  const lifecycle = new WorktreeLifecycle(s, makeDeps());

  assert.equal(lifecycle.isInMilestone("M001"), true);
  assert.equal(lifecycle.isInMilestone("M002"), false);
});

test("isInMilestone returns false when session has no active milestone", () => {
  const s = makeSession();
  s.currentMilestoneId = null;
  const lifecycle = new WorktreeLifecycle(s, makeDeps());

  assert.equal(lifecycle.isInMilestone("M001"), false);
});

test("getCurrentMilestoneIfAny returns the active milestone id or null", () => {
  const s = makeSession();
  s.currentMilestoneId = "M042";
  const lifecycle = new WorktreeLifecycle(s, makeDeps());

  assert.equal(lifecycle.getCurrentMilestoneIfAny(), "M042");

  s.currentMilestoneId = null;
  assert.equal(lifecycle.getCurrentMilestoneIfAny(), null);
});

// ─── degradeToBranchMode (issue #5587) ────────────────────────────────────────

test("degradeToBranchMode sets isolationDegraded and runs branch-mode setup", (t) => {
  // After C2, `enterBranchModeForMilestone` runs against real git. Use a
  // real fixture so the branch checkout succeeds and we can observe the
  // session's isolationDegraded flag flip.
  const previousCwd = process.cwd();
  const base = makeGitRepoBase({ isolation: "branch" });
  t.after(() => cleanupRepoBase(base, previousCwd));

  const s = makeSession({ basePath: base, originalBasePath: base });
  const deps = makeDeps();
  const ctx = makeCtx();
  const lifecycle = new WorktreeLifecycle(s, deps);

  lifecycle.degradeToBranchMode("M001", ctx);

  assert.equal(s.isolationDegraded, true);
  // After C3 (#5626) `invalidateAllCaches` is inlined.
});

test("degradeToBranchMode is no-op when isolationDegraded is already true", () => {
  const s = makeSession();
  s.isolationDegraded = true;
  const deps = makeDeps();
  const ctx = makeCtx();
  const lifecycle = new WorktreeLifecycle(s, deps);

  lifecycle.degradeToBranchMode("M001", ctx);

  // Pre-check returns early before any side effect. After C3 the
  // `invalidateAllCaches` mock is gone; we assert the observable
  // contract: `s.isolationDegraded` stays true and no notify message
  // is emitted.
  assert.equal(s.isolationDegraded, true);
  assert.equal(ctx.messages.length, 0);
});

test("degradeToBranchMode marks degraded and notifies on branch-mode failure", () => {
  // Synthetic /project causes the real `enterBranchModeForMilestone` to
  // throw — same shape as the original mock-throws test but exercises the
  // production error path against the inlined helper.
  const s = makeSession();
  const deps = makeDeps({});
  const ctx = makeCtx();
  const lifecycle = new WorktreeLifecycle(s, deps);

  lifecycle.degradeToBranchMode("M001", ctx);

  assert.equal(s.isolationDegraded, true);
  assert.ok(
    ctx.messages.some(
      (m) => m.level === "warning" && m.msg.includes("Branch isolation setup"),
    ),
  );
});

// ─── restoreToProjectRoot (issue #5587) ───────────────────────────────────────

test("restoreToProjectRoot restores basePath to originalBasePath and rebuilds git service", () => {
  const s = makeSession();
  s.originalBasePath = "/project";
  s.basePath = "/project/.gsd/worktrees/M001";
  const deps = makeDeps();
  const lifecycle = new WorktreeLifecycle(s, deps);

  lifecycle.restoreToProjectRoot();

  assert.equal(s.basePath, "/project");
  // After C4 (#5627) the rebuild goes through `gitServiceFactory`
  // instead of `new GitServiceImpl(...)`. `invalidateAllCaches` is
  // inlined post-C3 and no longer routes through deps.
  assert.equal(
    deps.calls.filter((c) => c.fn === "gitServiceFactory").length,
    1,
  );
});

test("restoreToProjectRoot rebuilds git service via gitServiceFactory at the restored base path", () => {
  // ADR-016 phase 2 / C4 (#5627): the gitConfig load + GitServiceImpl
  // construction now live behind the `gitServiceFactory` seam. Lifecycle
  // is no longer responsible for either; the test asserts only that the
  // factory is invoked with the restored basePath.
  const s = makeSession();
  s.originalBasePath = "/project";
  s.basePath = "/project/.gsd/worktrees/M001";
  const deps = makeDeps();
  const lifecycle = new WorktreeLifecycle(s, deps);

  lifecycle.restoreToProjectRoot();

  assert.deepEqual(
    deps.calls.find((c) => c.fn === "gitServiceFactory")?.args,
    ["/project"],
  );
});

test("restoreToProjectRoot is no-op when originalBasePath is empty", () => {
  const s = makeSession();
  s.originalBasePath = "";
  s.basePath = "/some/path";
  const deps = makeDeps();
  const lifecycle = new WorktreeLifecycle(s, deps);

  lifecycle.restoreToProjectRoot();

  assert.equal(s.basePath, "/some/path"); // unchanged
  assert.equal(deps.calls.filter((c) => c.fn === "gitServiceFactory").length, 0);
});

test("restoreToProjectRoot completes session-state restore even when chdir fails (ADR-016 phase 3, #5693)", () => {
  // The verb attempts process.chdir to s.basePath after restoring it. The
  // chdir is best-effort; failure must not abort the session-state restore.
  // We exercise that contract by pointing originalBasePath at a path that
  // cannot be chdir'd into.
  const s = makeSession();
  s.originalBasePath = "/this/path/should/not/exist/in/any/test/env";
  s.basePath = "/project/.gsd/worktrees/M001";
  const deps = makeDeps();
  const lifecycle = new WorktreeLifecycle(s, deps);

  // Capture cwd so we can confirm we did NOT successfully chdir.
  const cwdBefore = process.cwd();
  lifecycle.restoreToProjectRoot();

  // Session-state restore happened despite chdir failure.
  assert.equal(s.basePath, "/this/path/should/not/exist/in/any/test/env");
  assert.equal(
    deps.calls.filter((c) => c.fn === "gitServiceFactory").length,
    1,
  );
  // cwd is unchanged because chdir threw and was swallowed.
  assert.equal(process.cwd(), cwdBefore);
});

// ─── adoptSessionRoot (ADR-016 phase 2 / B2, issue #5620) ─────────────────────

test("adoptSessionRoot sets basePath and seeds originalBasePath on a fresh session", () => {
  const s = makeSession();
  s.basePath = "";
  s.originalBasePath = "";
  const lifecycle = new WorktreeLifecycle(s, makeDeps());

  lifecycle.adoptSessionRoot("/project");

  assert.equal(s.basePath, "/project");
  assert.equal(s.originalBasePath, "/project");
});

test("adoptSessionRoot preserves a pre-existing originalBasePath when no override is passed", () => {
  // Resume-from-paused path (auto.ts:2148 after meta-restore at 2003/2055):
  // s.originalBasePath was already restored from paused metadata; the verb
  // must NOT overwrite that value.
  const s = makeSession();
  s.basePath = "";
  s.originalBasePath = "/persisted/project-root";
  const lifecycle = new WorktreeLifecycle(s, makeDeps());

  lifecycle.adoptSessionRoot("/project");

  assert.equal(s.basePath, "/project");
  assert.equal(s.originalBasePath, "/persisted/project-root");
});

test("adoptSessionRoot honors an explicit originalBase override", () => {
  const s = makeSession();
  s.basePath = "";
  s.originalBasePath = "/old-root";
  const lifecycle = new WorktreeLifecycle(s, makeDeps());

  lifecycle.adoptSessionRoot("/project", "/explicit-original");

  assert.equal(s.basePath, "/project");
  assert.equal(s.originalBasePath, "/explicit-original");
});

test("adoptSessionRoot does not chdir, rebuild git service, or invalidate caches", () => {
  // The verb is a pure session-state mutation. Side effects (chdir, git
  // service rebuild, cache invalidation) belong to other Lifecycle verbs
  // (`enterMilestone`, `restoreToProjectRoot`).
  const s = makeSession();
  s.basePath = "";
  s.originalBasePath = "";
  const deps = makeDeps();
  const lifecycle = new WorktreeLifecycle(s, deps);

  lifecycle.adoptSessionRoot("/project");

  assert.equal(deps.calls.filter((c) => c.fn === "gitServiceFactory").length, 0);
  assert.equal(deps.calls.filter((c) => c.fn === "invalidateAllCaches").length, 0);
});

test("mergeMilestoneStandalone fails loud when both base paths are empty", () => {
  const deps = makeDeps();
  assert.throws(
    () =>
      mergeMilestoneStandalone(deps, {
        originalBasePath: "",
        worktreeBasePath: "",
        milestoneId: "M001",
        isolationDegraded: false,
        notify: () => {},
      }),
    /requires originalBasePath or worktreeBasePath/,
  );
});

// ─── resumeFromPausedSession (ADR-016 phase 2 / B3, issue #5621) ──────────────

/** A project with the registered worktree of M001. */
function pausedProject(t: TestContext): { base: string; worktree: string } {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "gsd-resume-test-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const worktree = join(base, ".gsd-worktrees", "M001");
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Example", "-c", "user.email=example@example.com", ...args], { cwd: base, stdio: "pipe" });
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "start");
  git("worktree", "add", "-q", "-b", "milestone/M001", worktree);
  return { base, worktree };
}

test("resumeFromPausedSession adopts the registered worktree of the milestone", (t) => {
  const { base, worktree } = pausedProject(t);
  const s = makeSession({ basePath: "/some/old/path", originalBasePath: "" });
  s.currentMilestoneId = "M001";

  assert.deepEqual(new WorktreeLifecycle(s, makeDeps()).resumeFromPausedSession(base, { worktreePath: worktree }), { ok: true, path: worktree });
  assert.deepEqual([s.basePath, s.originalBasePath], [worktree, base]);
});

test("resumeFromPausedSession falls back to base when persisted worktree is null", () => {
  const s = makeSession();
  s.basePath = "/old";
  const lifecycle = new WorktreeLifecycle(s, makeDeps());

  lifecycle.resumeFromPausedSession("/project", null);
  assert.equal(s.basePath, "/project");
});

test("resumeFromPausedSession falls back to base when the worktree of the milestone does not exist", (t) => {
  const { base, worktree } = pausedProject(t);
  rmSync(worktree, { recursive: true });
  const s = makeSession({ basePath: "/old" });
  s.currentMilestoneId = "M001";

  assert.deepEqual(new WorktreeLifecycle(s, makeDeps()).resumeFromPausedSession(base, { worktreePath: worktree }), { ok: true, path: base, missing: worktree });
  assert.equal(s.basePath, base);
});

test("resumeFromPausedSession changes nothing when the persisted folder has only the first line of a worktree", (t) => {
  const { base, worktree } = pausedProject(t);
  rmSync(worktree, { recursive: true });
  mkdirSync(worktree);
  writeFileSync(join(worktree, ".git"), "gitdir: /example/.git/worktrees/M001\n");
  const s = makeSession({ basePath: "/old", originalBasePath: "" });
  s.currentMilestoneId = "M001";

  const result = new WorktreeLifecycle(s, makeDeps()).resumeFromPausedSession(base, { worktreePath: worktree });
  assert.ok(!result.ok && result.reason.includes(worktree), JSON.stringify(result));
  assert.deepEqual([s.basePath, s.originalBasePath], ["/old", ""]);
});

test("resumeFromPausedSession does not chdir, rebuild git service, or invalidate caches", () => {
  const s = makeSession();
  const deps = makeDeps();
  const lifecycle = new WorktreeLifecycle(s, deps);

  lifecycle.resumeFromPausedSession("/project", null);

  assert.equal(deps.calls.filter((c) => c.fn === "gitServiceFactory").length, 0);
  assert.equal(deps.calls.filter((c) => c.fn === "invalidateAllCaches").length, 0);
});

// ─── adoptOrphanWorktree (ADR-016 phase 2 / B4, issue #5622) ──────────────────

// After C2 (#5625) the `getAutoWorktreePath` primitive is inlined, so these
// tests use a real-git fixture with a pre-created worktree to exercise the
// swap-run-revert protocol. The "fall back when getAutoWorktreePath returns
// null" test uses a fixture WITHOUT a worktree so the real call returns null.

test("adoptOrphanWorktree swaps to worktree path and reverts to base on !merged", (t) => {
  const previousCwd = process.cwd();
  const base = makeGitRepoBase({ isolation: "worktree" });
  t.after(() => cleanupRepoBase(base, previousCwd));
  const wt = join(base, ".gsd", "worktrees", "M001");
  execFileSync("git", ["checkout", "-b", "milestone/M001"], { cwd: base, stdio: "pipe" });
  execFileSync("git", ["checkout", "main"], { cwd: base, stdio: "pipe" });
  execFileSync("git", ["worktree", "add", wt, "milestone/M001"], { cwd: base, stdio: "pipe" });

  const s = makeSession();
  s.basePath = "/old";
  s.originalBasePath = "/old";
  s.active = true;
  const lifecycle = new WorktreeLifecycle(s, makeDeps());

  let basePathInsideCallback = "";
  const result = lifecycle.adoptOrphanWorktree("M001", base, () => {
    basePathInsideCallback = s.basePath;
    return { merged: false as const, reason: "synthetic" };
  });

  assert.equal(basePathInsideCallback, wt);
  assert.equal(s.basePath, base);
  assert.equal(s.originalBasePath, base);
  assert.equal(result.merged, false);
});

test("adoptOrphanWorktree holds the swap on merged && active", (t) => {
  const previousCwd = process.cwd();
  const base = makeGitRepoBase({ isolation: "worktree" });
  t.after(() => cleanupRepoBase(base, previousCwd));
  const wt = join(base, ".gsd", "worktrees", "M001");
  execFileSync("git", ["checkout", "-b", "milestone/M001"], { cwd: base, stdio: "pipe" });
  execFileSync("git", ["checkout", "main"], { cwd: base, stdio: "pipe" });
  execFileSync("git", ["worktree", "add", wt, "milestone/M001"], { cwd: base, stdio: "pipe" });

  const s = makeSession();
  s.basePath = "/old";
  s.originalBasePath = "/old";
  s.active = true;
  const lifecycle = new WorktreeLifecycle(s, makeDeps());

  lifecycle.adoptOrphanWorktree("M001", base, () => ({
    merged: true as const,
  }));

  assert.equal(s.basePath, wt);
  assert.equal(s.originalBasePath, base);
});

test("adoptOrphanWorktree restores prior paths on merged && !active", (t) => {
  const previousCwd = process.cwd();
  const base = makeGitRepoBase({ isolation: "worktree" });
  t.after(() => cleanupRepoBase(base, previousCwd));
  const wt = join(base, ".gsd", "worktrees", "M001");
  execFileSync("git", ["checkout", "-b", "milestone/M001"], { cwd: base, stdio: "pipe" });
  execFileSync("git", ["checkout", "main"], { cwd: base, stdio: "pipe" });
  execFileSync("git", ["worktree", "add", wt, "milestone/M001"], { cwd: base, stdio: "pipe" });

  const s = makeSession();
  s.basePath = "/prior";
  s.originalBasePath = "/prior-original";
  s.active = false;
  const lifecycle = new WorktreeLifecycle(s, makeDeps());

  lifecycle.adoptOrphanWorktree("M001", base, () => ({
    merged: true as const,
  }));

  assert.equal(s.basePath, "/prior");
  assert.equal(s.originalBasePath, "/prior-original");
});

test("adoptOrphanWorktree falls back to base when getAutoWorktreePath returns null", (t) => {
  // Real fixture with isolation:worktree but NO worktree pre-created — the
  // real `getAutoWorktreePath` returns null so the verb falls back to base.
  const previousCwd = process.cwd();
  const base = makeGitRepoBase({ isolation: "worktree" });
  t.after(() => cleanupRepoBase(base, previousCwd));

  const s = makeSession();
  s.basePath = "/old";
  s.active = true;
  const lifecycle = new WorktreeLifecycle(s, makeDeps());

  let basePathInsideCallback = "";
  lifecycle.adoptOrphanWorktree("M001", base, () => {
    basePathInsideCallback = s.basePath;
    return { merged: true as const };
  });

  assert.equal(basePathInsideCallback, base);
});

test("adoptOrphanWorktree restores prior paths and cwd when the callback throws", () => {
  const originalCwd = process.cwd();
  const base = mkdtempSync(join(tmpdir(), "gsd-orphan-rollback-base-"));
  const worktree = mkdtempSync(join(tmpdir(), "gsd-orphan-rollback-wt-"));
  const s = makeSession({
    basePath: "/prior",
    originalBasePath: originalCwd,
    active: true,
  });
  const deps = makeDeps({
    getAutoWorktreePath: () => worktree,
  });
  const lifecycle = new WorktreeLifecycle(s, deps);
  const thrown = new Error("synthetic callback failure");

  try {
    assert.throws(
      () =>
        lifecycle.adoptOrphanWorktree<{ merged: boolean }>("M001", base, () => {
          assert.equal(s.basePath, worktree);
          assert.equal(s.originalBasePath, base);
          throw thrown;
        }),
      thrown,
    );

    assert.equal(s.basePath, "/prior");
    assert.equal(s.originalBasePath, originalCwd);
    assert.equal(process.cwd(), originalCwd);
  } finally {
    process.chdir(originalCwd);
    rmSync(base, { recursive: true, force: true });
    rmSync(worktree, { recursive: true, force: true });
  }
});

test("adoptOrphanWorktree rejects traversal-style milestone ids before path resolution", () => {
  const s = makeSession({
    basePath: "/prior",
    originalBasePath: "/prior-original",
    active: true,
  });
  const deps = makeDeps({
    getAutoWorktreePath: () => {
      throw new Error("getAutoWorktreePath should not be called");
    },
  });
  const lifecycle = new WorktreeLifecycle(s, deps);

  assert.throws(
    () =>
      lifecycle.adoptOrphanWorktree("../M001", "/project", () => ({
        merged: true as const,
      })),
    /Invalid milestoneId: \.\.\/M001/,
  );

  assert.equal(s.basePath, "/prior");
  assert.equal(s.originalBasePath, "/prior-original");
  assert.equal(
    deps.calls.filter((c) => c.fn === "getAutoWorktreePath").length,
    0,
  );
});

test("adoptOrphanWorktree forwards the callback's return value", (t) => {
  const previousCwd = process.cwd();
  const base = makeGitRepoBase({ isolation: "worktree" });
  t.after(() => cleanupRepoBase(base, previousCwd));


  const s = makeSession();
  s.active = true;
  const lifecycle = new WorktreeLifecycle(s, makeDeps());

  const result = lifecycle.adoptOrphanWorktree("M001", base, () => ({
    merged: true as const,
    customField: "preserved",
  }));

  assert.equal(result.merged, true);
  assert.equal(result.customField, "preserved");
});

test("adoptOrphanWorktree leaves session unchanged when getAutoWorktreePath throws", () => {
  const s = makeSession();
  s.basePath = "/prior";
  s.originalBasePath = "/prior-original";
  s.active = true;
  const lifecycle = new WorktreeLifecycle(
    s,
    makeDeps({
      getAutoWorktreePath: () => {
        throw new Error("git state unavailable");
      },
    }),
  );

  assert.throws(
    () =>
      lifecycle.adoptOrphanWorktree("M001", "/project", () => ({
        merged: true as const,
      })),
    /git state unavailable/,
  );
  assert.equal(s.basePath, "/prior");
  assert.equal(s.originalBasePath, "/prior-original");
});

test("adoptOrphanWorktree restores prior paths when callback throws", () => {
  const s = makeSession();
  s.basePath = "/prior";
  s.originalBasePath = "/prior-original";
  s.active = true;
  const lifecycle = new WorktreeLifecycle(
    s,
    makeDeps({
      getAutoWorktreePath: () => "/project/.gsd/worktrees/M001",
    }),
  );

  assert.throws(
    () =>
      lifecycle.adoptOrphanWorktree("M001", "/project", () => {
        assert.equal(s.basePath, "/project/.gsd/worktrees/M001");
        assert.equal(s.originalBasePath, "/project");
        throw new Error("merge exploded");
      }),
    /merge exploded/,
  );
  assert.equal(s.basePath, "/prior");
  assert.equal(s.originalBasePath, "/prior-original");
});

// ─── mergeMilestoneStandalone — isolation:none auto-push closeout (#2153) ─────

function makeBareRemote(prefix: string): string {
  const bare = join(
    realpathSync(mkdtempSync(join(tmpdir(), prefix))),
    "remote.git",
  );
  execFileSync("git", ["init", "--bare", bare], { stdio: "pipe" });
  return bare;
}

function gitIn(repo: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd: repo,
    stdio: "pipe",
    encoding: "utf-8",
  }).trim();
}

function commitMilestoneWork(repo: string, milestoneId: string): void {
  writeFileSync(join(repo, `${milestoneId}.txt`), "milestone work\n");
  gitIn(repo, "add", ".");
  gitIn(repo, "commit", "-m", `feat: ${milestoneId} work`);
}

function autoPushDeps(): LegacyTestDeps {
  return makeDeps({
    loadEffectiveGSDPreferences: () => ({
      preferences: { git: { auto_push: true } },
    }),
  });
}

function runNoneModeMerge(deps: LegacyTestDeps, repo: string): ReturnType<typeof mergeMilestoneStandalone> {
  // isolationModeOverride pins the guard hermetically — the real
  // getIsolationMode would otherwise merge machine-global preferences.
  return mergeMilestoneStandalone(deps, {
    originalBasePath: repo,
    worktreeBasePath: repo,
    milestoneId: "M001",
    isolationModeOverride: "none",
    notify: () => {},
  });
}

test("isolation:none merge skip pushes the integration branch when auto_push is on and ahead (#2153)", (t) => {
  const previousCwd = process.cwd();
  const base = makeGitRepoBase();
  const bare = makeBareRemote("gsd-lifecycle-remote-");
  t.after(() => {
    cleanupRepoBase(base, previousCwd);
    rmSync(bare, { recursive: true, force: true });
  });
  gitIn(base, "remote", "add", "origin", bare);
  commitMilestoneWork(base, "M001"); // work lands directly on main in isolation:none

  const result = runNoneModeMerge(autoPushDeps(), base);

  assert.equal(result.mode, "skipped");
  assert.equal(result.merged, false);
  assert.equal(result.pushed, true);
  assert.equal(result.pushError, undefined);
  const remoteHeads = gitIn(base, "ls-remote", "--heads", bare);
  assert.match(remoteHeads, /refs\/heads\/main/);
  assert.ok(
    remoteHeads.startsWith(gitIn(base, "rev-parse", "HEAD")),
    `remote main should equal local HEAD, got: ${remoteHeads}`,
  );
  const [pushEvent] = queryJournal(base, { eventType: "milestone-pushed" });
  assert.ok(pushEvent, "expected a milestone-pushed journal event");
  assert.equal(pushEvent.data?.pushed, true);
  assert.equal(pushEvent.data?.branch, "main");
  assert.equal(pushEvent.data?.remote, "origin");
});

test("isolation:none merge skip pushes through the worktree basePath when no session root was adopted (#2874)", (t) => {
  const previousCwd = process.cwd();
  const base = makeGitRepoBase();
  const bare = makeBareRemote("gsd-lifecycle-remote-");
  t.after(() => {
    cleanupRepoBase(base, previousCwd);
    rmSync(bare, { recursive: true, force: true });
  });
  gitIn(base, "remote", "add", "origin", bare);
  commitMilestoneWork(base, "M001"); // work lands directly on main in isolation:none

  // A session that never adopted a root: worktreeBasePath is the project
  // root and originalBasePath is the session's empty default — the push must
  // still run.
  const result = mergeMilestoneStandalone(autoPushDeps(), {
    originalBasePath: "",
    worktreeBasePath: base,
    milestoneId: "M001",
    isolationModeOverride: "none",
    notify: () => {},
  });

  assert.equal(result.mode, "skipped");
  assert.equal(result.pushed, true);
  assert.match(gitIn(base, "ls-remote", "--heads", bare), /refs\/heads\/main/);
});

test("isolation:none merge skip never solo-pushes through a milestone worktree anchor (#2874)", (t) => {
  const previousCwd = process.cwd();
  const base = makeGitRepoBase();
  const bare = makeBareRemote("gsd-lifecycle-remote-");
  t.after(() => {
    cleanupRepoBase(base, previousCwd);
    rmSync(bare, { recursive: true, force: true });
  });
  gitIn(base, "remote", "add", "origin", bare);
  commitMilestoneWork(base, "M001");

  // Degenerate session: no adopted root, and the only anchor is a milestone
  // worktree. Publication belongs to the worktree flow there — the fallback
  // must suppress the push instead of publishing an unmerged milestone branch.
  const result = mergeMilestoneStandalone(
    makeDeps({
      loadEffectiveGSDPreferences: () => ({
        preferences: { git: { auto_push: true } },
      }),
      isInAutoWorktree: () => true,
    }),
    {
      originalBasePath: "",
      worktreeBasePath: base,
      milestoneId: "M001",
      isolationModeOverride: "none",
      notify: () => {},
    },
  );

  assert.equal(result.mode, "skipped");
  assert.equal(result.pushed, false);
  assert.equal(result.pushError, undefined);
  assert.equal(gitIn(base, "ls-remote", "--heads", bare).trim(), "");
});

test("isolation:none merge skip does not push when the branch is not ahead of upstream (#2153)", (t) => {
  const previousCwd = process.cwd();
  const base = makeGitRepoBase();
  const bare = makeBareRemote("gsd-lifecycle-remote-");
  t.after(() => {
    cleanupRepoBase(base, previousCwd);
    rmSync(bare, { recursive: true, force: true });
  });
  gitIn(base, "remote", "add", "origin", bare);
  gitIn(base, "push", "-u", "origin", "main"); // upstream configured, in sync
  // Point origin at a dead path: an unwanted push attempt would fail loud
  // instead of passing silently, so pushError staying undefined proves the
  // ahead check suppressed the push.
  gitIn(base, "remote", "set-url", "origin", join(bare, "..", "does-not-exist.git"));

  const result = runNoneModeMerge(autoPushDeps(), base);

  assert.equal(result.mode, "skipped");
  assert.equal(result.merged, false);
  assert.equal(result.pushed, false);
  assert.equal(result.pushError, undefined);
  assert.equal(
    queryJournal(base, { eventType: "milestone-pushed" }).length,
    0,
    "no push attempt, no journal event",
  );
});

test("isolation:none merge skip surfaces push failure without throwing (#2153)", (t) => {
  const previousCwd = process.cwd();
  const base = makeGitRepoBase();
  const bare = makeBareRemote("gsd-lifecycle-remote-");
  t.after(() => {
    cleanupRepoBase(base, previousCwd);
    rmSync(bare, { recursive: true, force: true });
  });
  gitIn(base, "remote", "add", "origin", bare);
  gitIn(base, "remote", "set-url", "origin", join(bare, "..", "does-not-exist.git"));
  commitMilestoneWork(base, "M001"); // ahead (no upstream) with an unwritable remote

  const warnings: string[] = [];
  const result = mergeMilestoneStandalone(autoPushDeps(), {
    originalBasePath: base,
    worktreeBasePath: base,
    milestoneId: "M001",
    isolationModeOverride: "none",
    notify: (message, severity) => { if (severity === "warning") warnings.push(message); },
  });
  assert.match(warnings.join("\n"), /M001.*not pushed/);

  assert.equal(result.mode, "skipped");
  assert.equal(result.merged, false);
  assert.equal(result.pushed, false);
  assert.ok(
    typeof result.pushError === "string" && result.pushError.length > 0,
    `expected pushError to describe the failure, got: ${String(result.pushError)}`,
  );
  const [pushEvent] = queryJournal(base, { eventType: "milestone-pushed" });
  assert.ok(pushEvent, "expected a milestone-pushed journal event");
  assert.equal(pushEvent.data?.pushed, false);
  assert.equal(typeof pushEvent.data?.error, "string");
});

for (const mode of ["worktree", "branch"] as const) {
  test(`${mode} merge reports a failed push as a nonfatal warning`, (t) => {
    const previousCwd = process.cwd();
    const base = makeDbBase();
    t.after(() => cleanupRepoBase(base, previousCwd));
    mkdirSync(join(base, ".gsd", "milestones", "M001"), { recursive: true });
    writeFileSync(join(base, ".gsd", "milestones", "M001", "M001-ROADMAP.md"), "# M001\n");
    const pushError = "main has diverged from origin/main. Sync manually before retrying the push. Local commits are unchanged.";
    const ctx = makeCtx();
    const result = mergeMilestoneStandalone(
      makeDeps({
        getCurrentBranch: () => "milestone/M001",
        mergeMilestone: () => ({ pushed: false, pushError, codeFilesChanged: true, commitMessage: "feat: M001" }),
      }),
      {
        originalBasePath: base,
        worktreeBasePath: base,
        milestoneId: "M001",
        isolationModeOverride: mode,
        notify: ctx.notify,
      },
    );

    assert.equal(result.mode, mode);
    assert.equal(result.merged, true);
    assert.equal(result.pushed, false);
    assert.equal(result.pushError, pushError);
    assert.ok(ctx.messages.some(m => m.level === "info" && /M001 merged/.test(m.msg)));
    assert.deepEqual(
      ctx.messages.filter(m => m.level === "warning").map(m => m.msg),
      [`Milestone M001 was not pushed. ${pushError}`],
    );
  });
}

test("isolation:none merge skip leaves everything unpushed when auto_push is off (#2153)", (t) => {
  const previousCwd = process.cwd();
  const base = makeGitRepoBase();
  const bare = makeBareRemote("gsd-lifecycle-remote-");
  t.after(() => {
    cleanupRepoBase(base, previousCwd);
    rmSync(bare, { recursive: true, force: true });
  });
  gitIn(base, "remote", "add", "origin", bare);
  commitMilestoneWork(base, "M001");

  // Explicit auto_push:false override — the real loader would merge this
  // machine's global preferences, which may enable auto_push.
  const result = runNoneModeMerge(
    makeDeps({
      loadEffectiveGSDPreferences: () => ({ preferences: { git: { auto_push: false } } }),
    }),
    base,
  );

  assert.equal(result.mode, "skipped");
  assert.equal(result.merged, false);
  assert.equal(result.pushed, false);
  assert.equal(result.pushError, undefined);
  assert.equal(gitIn(base, "ls-remote", "--heads", bare).trim(), "");
});
