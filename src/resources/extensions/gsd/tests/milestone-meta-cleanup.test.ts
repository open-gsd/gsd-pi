// gsd-pi — Behavior tests for milestone metadata and project-root cleanup.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test, type TestContext } from "node:test";

import { AutoSession } from "../auto/session.ts";
import { buildWorktreeLifecycleDeps } from "../auto.ts";
import { WorktreeLifecycle } from "../worktree-lifecycle.ts";
import { preflightCleanRoot, postflightPopStash } from "../clean-root-preflight.ts";
import { clearProjectRootStateFiles } from "../auto-worktree-cleanup.ts";
import { createAutoWorktree } from "../auto-worktree-creation.ts";
import { mergeMilestoneToMain } from "../auto-worktree-merge.ts";
import { _resetAutoWorktreeOriginalBaseForTests } from "../auto-worktree-session-registry.ts";
import { getRecordedIntegrationBranch, recordIntegrationBranch } from "../db/writers/milestone-integration-branch.ts";
import { ensureGitignore } from "../gitignore.ts";
import { checkGitHealth } from "../doctor-git-checks.ts";
import {
  milestoneMetaPath,
  readIntegrationBranch,
  writeIntegrationBranch,
} from "../git-service.ts";
import { closeDatabase, insertMilestone, openDatabase } from "../gsd-db.ts";
import { drainLogs, peekLogs } from "../workflow-logger.ts";
import { captureIntegrationBranch } from "../worktree.ts";
import { seedCanonicalMergeReadyMilestone } from "./merge-ready-fixture.ts";

const DIR_LINK = process.platform === "win32" ? "junction" : "dir";
const KEEP_IDS = ["S-BASE", "S01-replan", "parallel-research", "M001-abc123", "15", "_milestone", "M001/S01"];

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function assertInsideCage(cage: string, target: string): void {
  const rel = relative(cage, target);
  assert.equal(rel !== "" && !rel.startsWith(".."), true, `fixture path must stay inside cage: ${target}`);
}

function removeLinkSafe(linkPath: string): void {
  try {
    const st = lstatSync(linkPath);
    if (!st.isSymbolicLink()) return;
    try {
      rmdirSync(linkPath);
    } catch {
      unlinkSync(linkPath);
    }
  } catch {
    // already absent
  }
}

function makeUnresolvedLink(
  cage: string,
  linkPath: string,
  targetPath: string,
  kind: "file" | "dir",
): boolean {
  assertInsideCage(cage, linkPath);
  assertInsideCage(cage, targetPath);
  if (process.platform === "win32" && kind === "dir") {
    mkdirSync(targetPath, { recursive: true });
    symlinkSync(targetPath, linkPath, "junction");
    rmdirSync(targetPath);
    return true;
  }
  try {
    symlinkSync(targetPath, linkPath, kind === "file" ? "file" : "dir");
    return true;
  } catch (err) {
    if (process.platform === "win32" && (err as NodeJS.ErrnoException).code === "EPERM") {
      return false;
    }
    throw err;
  }
}

function makeProject(t: TestContext): {
  cage: string;
  base: string;
  beside: string;
  savedCwd: string;
  trackLink: (linkPath: string) => void;
} {
  const savedCwd = process.cwd();
  const cage = realpathSync.native(mkdtempSync(join(tmpdir(), "gsd-meta-cleanup-")));
  const parent = join(cage, "d1", "d2", "d3", "d4", "d5", "d6");
  const base = join(parent, "project");
  const beside = join(parent, "other");
  const links: string[] = [];

  t.after(() => {
    drainLogs();
    _resetAutoWorktreeOriginalBaseForTests();
    try { process.chdir(savedCwd); } catch { /* ignore */ }
    try { closeDatabase(); } catch { /* no database opened */ }
    for (const linkPath of links.reverse()) {
      removeLinkSafe(linkPath);
    }
    rmSync(cage, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  });

  mkdirSync(join(base, ".gsd"), { recursive: true });
  mkdirSync(beside, { recursive: true });
  git(base, ["init", "-b", "main"]);
  git(base, ["config", "user.name", "Test"]);
  git(base, ["config", "user.email", "test@example.invalid"]);
  git(base, ["config", "commit.gpgsign", "false"]);
  writeFileSync(join(base, ".gitignore"), ".gsd/\n.gsd-worktrees/\n");
  writeFileSync(join(base, "README.md"), "init\n");
  git(base, ["add", ".gitignore", "README.md"]);
  git(base, ["commit", "-m", "init"]);

  return {
    cage,
    base,
    beside,
    savedCwd,
    trackLink: (linkPath: string) => links.push(linkPath),
  };
}

function prepareMergeFixture(
  base: string,
  milestoneId: string,
  startPoint = "main",
): { wtDir: string } {
  const wtDir = join(base, ".gsd-worktrees", milestoneId);
  mkdirSync(join(base, ".gsd-worktrees"), { recursive: true });
  git(base, ["worktree", "add", "-b", `milestone/${milestoneId}`, wtDir, startPoint]);
  writeFileSync(join(wtDir, "delivered.txt"), `delivered ${milestoneId}\n`);
  git(wtDir, ["add", "delivered.txt"]);
  git(wtDir, ["commit", "-m", `feat: deliver ${milestoneId}`]);
  seedCanonicalMergeReadyMilestone(base, milestoneId, { sourceTree: wtDir });
  return { wtDir };
}

test("supported names round trip through milestone metadata and cleanup", (t) => {
  const { cage, base, trackLink } = makeProject(t);

  for (const id of KEEP_IDS) {
    const meta = milestoneMetaPath(base, id);
    assert.equal(meta, join(base, ".gsd", `${id}-META.json`));
    writeIntegrationBranch(base, id, "main");
    assert.equal(readIntegrationBranch(base, id), "main", id);
    clearProjectRootStateFiles(base, id);
    assert.equal(existsSync(meta), false, `cleared ${id}`);
  }

  const externalState = join(cage, "external-state");
  renameSync(join(base, ".gsd"), externalState);
  symlinkSync(externalState, join(base, ".gsd"), DIR_LINK);
  trackLink(join(base, ".gsd"));

  writeIntegrationBranch(base, "M001", "main");
  assert.equal(existsSync(join(externalState, "M001-META.json")), true);
  assert.equal(readIntegrationBranch(base, "M001"), "main");
  clearProjectRootStateFiles(base, "M001");
  assert.equal(existsSync(join(externalState, "M001-META.json")), false);
});

test("invalid records are skipped once before recording or cleaning", (t) => {
  const { base, beside } = makeProject(t);
  const other = join(beside, "other-META.json");
  writeFileSync(other, "keep");
  openDatabase(join(base, ".gsd", "gsd.db"));
  for (const id of ["..", "../../other/other", "..\\..\\other\\other", "M001/../M002", "M001//S01"]) {
    insertMilestone({ id, title: "Invalid", status: "queued" });
    drainLogs();
    writeIntegrationBranch(base, id, "main");
    assert.equal(getRecordedIntegrationBranch(id), null);
    assert.equal(drainLogs().filter(e => e.message.includes(id)).length, 1);
    clearProjectRootStateFiles(base, id);
    assert.equal(drainLogs().filter(e => e.message.includes(id)).length, 1);
    assert.equal(readFileSync(other, "utf8"), "keep");
  }
  assert.doesNotThrow(() => captureIntegrationBranch(base, ".."));
});

test("metadata copies are independent and preserve existing data", (t) => {
  const { base, beside } = makeProject(t);
  const shared = join(beside, "record.json");
  writeFileSync(shared, JSON.stringify({ integrationBranch: "old" }));
  const flat = milestoneMetaPath(base, "M001");
  linkSync(shared, flat);
  const folder = join(base, ".gsd", "milestones", "M001");
  mkdirSync(folder, { recursive: true });
  const legacy = join(folder, "M001-META.json");
  writeFileSync(legacy, "{}");
  assert.throws(() => writeIntegrationBranch(base, "M001", "main"), /M001/);
  assert.equal(readIntegrationBranch(base, "M001"), "old");
  assert.equal(drainLogs().filter(e => e.message.includes("M001")).length, 1);
  clearProjectRootStateFiles(base, "M001");
  assert.equal(existsSync(legacy), false);
  assert.equal(existsSync(flat), true);
  assert.equal(drainLogs().filter(e => e.message.includes("M001")).length, 1);
});

test("cleanup preserves other milestones and processes independent items", (t) => {
  const { cage, base, trackLink } = makeProject(t);
  writeFileSync(join(base, ".gitignore"), ".gsd-worktrees/\n");
  git(base, ["add", ".gitignore"]);
  git(base, ["commit", "-m", "track gsd visibility for untracked check"]);

  const flatMeta = join(base, ".gsd", "M001-META.json");
  writeFileSync(flatMeta, JSON.stringify({ integrationBranch: "main" }) + "\n");

  const m2Dir = join(base, ".gsd", "milestones", "M002");
  mkdirSync(m2Dir, { recursive: true });
  const m2Notes = join(m2Dir, "notes.txt");
  const m2LegacyMeta = join(m2Dir, "M001-META.json");
  assertInsideCage(cage, m2Notes);
  writeFileSync(m2Notes, "m2-notes\n");
  writeFileSync(m2LegacyMeta, "m2-meta\n");

  const m1Link = join(base, ".gsd", "milestones", "M001");
  symlinkSync(m2Dir, m1Link, DIR_LINK);
  trackLink(m1Link);

  mkdirSync(join(base, ".gsd", "runtime", "units"), { recursive: true });
  const unitFile = join(base, ".gsd", "runtime", "units", "u1.json");
  writeFileSync(unitFile, "{}\n");

  drainLogs();
  assert.doesNotThrow(() => clearProjectRootStateFiles(base, "M001"));
  assert.equal(existsSync(flatMeta), false, "valid flat META is cleaned");
  assert.equal(existsSync(unitFile), false, "independent runtime/units file is cleaned");
  assert.equal(readFileSync(m2Notes, "utf-8"), "m2-notes\n");
  assert.equal(readFileSync(m2LegacyMeta, "utf-8"), "m2-meta\n");
  assert.equal(peekLogs().some((entry) => entry.message.includes("M001-META.json")), true);
});

test("runtime and milestone cleanup report each skipped item once", (t) => {
  {
    const { cage, base, trackLink } = makeProject(t);
    writeFileSync(join(base, ".gitignore"), ".gsd-worktrees/\n");
    git(base, ["add", ".gitignore"]);
    git(base, ["commit", "-m", "unignore gsd for untracked check"]);

    const m1Dir = join(base, ".gsd", "milestones", "M001");
    const m2Dir = join(base, ".gsd", "milestones", "M002");
    mkdirSync(m1Dir, { recursive: true });
    mkdirSync(m2Dir, { recursive: true });
    mkdirSync(join(base, ".gsd", "runtime"), { recursive: true });

    const m1Own = join(m1Dir, "own.txt");
    const m2Keep = join(m2Dir, "keep.txt");
    assertInsideCage(cage, m2Keep);
    writeFileSync(m1Own, "remove-me\n");
    writeFileSync(m2Keep, "keep-m2\n");

    const unitsLink = join(base, ".gsd", "runtime", "units");
    symlinkSync(m2Dir, unitsLink, DIR_LINK);
    trackLink(unitsLink);

    drainLogs();
    clearProjectRootStateFiles(base, "M001");

    assert.equal(existsSync(m1Own), false, "independent milestone untracked file is still cleaned");
    assert.equal(readFileSync(m2Keep, "utf-8"), "keep-m2\n");
    const warnings = peekLogs().filter((entry) => entry.message.replaceAll("\\", "/").includes("runtime/units"));
    assert.equal(warnings.length, 1, "runtime folder is reported once");
  }

  {
    const { cage, base, trackLink } = makeProject(t);
    writeFileSync(join(base, ".gitignore"), ".gsd-worktrees/\n");
    git(base, ["add", ".gitignore"]);
    git(base, ["commit", "-m", "unignore gsd for nested check"]);

    const m1Dir = join(base, ".gsd", "milestones", "M001");
    const m2Dir = join(base, ".gsd", "milestones", "M002");
    mkdirSync(m1Dir, { recursive: true });
    mkdirSync(m2Dir, { recursive: true });

    const m1Own = join(m1Dir, "own.txt");
    const m2Keep = join(m2Dir, "nested-keep.txt");
    assertInsideCage(cage, m2Keep);
    writeFileSync(m1Own, "remove-me\n");
    writeFileSync(m2Keep, "keep-nested\n");

    const nestedLink = join(m1Dir, "sub");
    symlinkSync(m2Dir, nestedLink, DIR_LINK);
    trackLink(nestedLink);

    drainLogs();
    clearProjectRootStateFiles(base, "M001");

    assert.equal(existsSync(m1Own), false, "own untracked file inside M001 is still cleaned");
    assert.equal(readFileSync(m2Keep, "utf-8"), "keep-nested\n");
    if (process.platform === "win32") {
      const warnings = peekLogs().filter((entry) => entry.message.includes("nested-keep.txt"));
      assert.equal(warnings.length, 1, "nested folder target skip is reported once by name");
    }
  }
});

test("worktree starts and restarts use the recorded branch", (t) => {
  const { cage, base, beside, savedCwd, trackLink } = makeProject(t);

  git(base, ["checkout", "-b", "feature/foo"]);
  writeFileSync(join(base, "feature-foo.txt"), "from feature/foo\n");
  git(base, ["add", "feature-foo.txt"]);
  git(base, ["commit", "-m", "feat: commit on feature/foo"]);

  openDatabase(join(base, ".gsd", "gsd.db"));
  insertMilestone({ id: "M001", title: "One", status: "active" });

  const outsideTarget = join(beside, "created-meta.json");
  const metaLink = join(base, ".gsd", "M001-META.json");
  const linkKind = process.platform === "win32" ? "dir" : "file";
  assert.equal(makeUnresolvedLink(cage, metaLink, outsideTarget, linkKind), true);
  trackLink(metaLink);

  drainLogs();
  captureIntegrationBranch(base, "M001");

  assert.equal(existsSync(outsideTarget), false, "unavailable copy is skipped");
  assert.equal(getRecordedIntegrationBranch("M001"), "feature/foo", "DB row is still recorded for a valid milestone id");
  assert.equal(readIntegrationBranch(base, "M001"), "feature/foo");
  const warnings = peekLogs().filter((entry) => entry.message.includes("M001"));
  assert.equal(warnings.length, 1, "skipped META file copy is logged once with milestone id");

  const wtPath = createAutoWorktree(base, "M001");
  assert.equal(existsSync(join(wtPath, "feature-foo.txt")), true, "worktree starts from feature/foo");
  process.chdir(savedCwd);

  git(base, ["checkout", "-b", "feature/bar"]);
  captureIntegrationBranch(base, "M001");
  assert.equal(getRecordedIntegrationBranch("M001"), "feature/bar");

  const fileLinkPath = join(base, ".gsd", "M002-META.json");
  const fileTarget = join(beside, "file-link-meta.json");
  if (makeUnresolvedLink(cage, fileLinkPath, fileTarget, "file")) {
    trackLink(fileLinkPath);
    writeIntegrationBranch(base, "M002", "feature/foo");
    assert.equal(existsSync(fileTarget), false);
    assert.equal(getRecordedIntegrationBranch("M002"), "feature/foo");
  }

  const otherMetaLink = join(base, ".gsd", "M003-META.json");
  const otherMetaTarget = join(base, ".gsd", "M004-META.json");
  if (makeUnresolvedLink(cage, otherMetaLink, otherMetaTarget, linkKind)) {
    trackLink(otherMetaLink);
    writeIntegrationBranch(base, "M003", "feature/foo");
    assert.equal(existsSync(otherMetaTarget), false);
    assert.equal(getRecordedIntegrationBranch("M003"), "feature/foo");
  }
});

test("doctor updates independent branch records exactly once", async (t) => {
  const { cage, base, beside, trackLink } = makeProject(t);
  openDatabase(join(base, ".gsd", "gsd.db"));
  for (const id of ["M001", "M002"]) {
    insertMilestone({ id, title: id, status: "queued" });
    recordIntegrationBranch(id, "gone");
  }
  const meta = milestoneMetaPath(base, "M001");
  assert.ok(makeUnresolvedLink(cage, meta, join(beside, "missing"), process.platform === "win32" ? "dir" : "file"));
  trackLink(meta);
  for (const expected of [2, 0]) {
    const fixes: string[] = [];
    await checkGitHealth(base, [], fixes, code => code === "integration_branch_missing");
    assert.equal(fixes.filter(f => f.includes("updated integration branch")).length, expected);
    assert.equal(getRecordedIntegrationBranch("M001"), "main");
    assert.equal(getRecordedIntegrationBranch("M002"), "main");
  }
});

test("merge honors existing metadata and preserves independent files", (t) => {
  for (const linkMode of ["milestones-root", "milestone-dir"] as const) {
    const { cage, base, beside, savedCwd, trackLink } = makeProject(t);
    git(base, ["checkout", "-b", "feature/foo"]);
    writeFileSync(join(base, "feature-base.txt"), "feature base\n");
    git(base, ["add", "feature-base.txt"]);
    git(base, ["commit", "-m", "feat: base commit on feature/foo"]);

    let externalMeta: string;
    if (linkMode === "milestones-root") {
      const externalMilestones = join(beside, "milestones");
      mkdirSync(join(externalMilestones, "M001"), { recursive: true });
      externalMeta = join(externalMilestones, "M001", "M001-META.json");
      assertInsideCage(cage, externalMeta);
      writeFileSync(externalMeta, JSON.stringify({ integrationBranch: "feature/foo" }) + "\n");
      const milestonesLink = join(base, ".gsd", "milestones");
      symlinkSync(externalMilestones, milestonesLink, DIR_LINK);
      trackLink(milestonesLink);
    } else {
      const externalDir = join(beside, "M001");
      mkdirSync(externalDir, { recursive: true });
      externalMeta = join(externalDir, "M001-META.json");
      assertInsideCage(cage, externalMeta);
      writeFileSync(externalMeta, JSON.stringify({ integrationBranch: "feature/foo" }) + "\n");
      mkdirSync(join(base, ".gsd", "milestones"), { recursive: true });
      const milestoneLink = join(base, ".gsd", "milestones", "M001");
      symlinkSync(externalDir, milestoneLink, DIR_LINK);
      trackLink(milestoneLink);
    }

    const { wtDir } = prepareMergeFixture(base, "M001", "feature/foo");
    assert.equal(getRecordedIntegrationBranch("M001"), undefined);

    process.chdir(wtDir);
    const result = mergeMilestoneToMain(base, "M001", "# M001\n- [x] **S01: Done**\n");

    assert.equal(result.codeFilesChanged, true, `${linkMode}: merge reports delivered code`);
    assert.equal(git(base, ["rev-parse", "--abbrev-ref", "HEAD"]), "feature/foo", `${linkMode}: lands on feature/foo`);
    assert.equal(readFileSync(join(base, "delivered.txt"), "utf-8").trim(), "delivered M001");
    assert.throws(
      () => git(base, ["cat-file", "-e", "main:delivered.txt"]),
      `${linkMode}: commit must not land on main`,
    );
    assert.equal(existsSync(externalMeta), true, `${linkMode}: existing metadata is preserved`);
    process.chdir(savedCwd);
  }
});

test("cleanup leaves a nested repository intact and reports each skipped file once", (t) => {
  const { base, beside } = makeProject(t);
  writeFileSync(join(base, ".gitignore"), ".gsd-worktrees/\n");
  const folder = join(base, ".gsd", "milestones", "M001");
  const ref = join(folder, "reference");
  mkdirSync(ref, { recursive: true });
  git(ref, ["init", "-b", "main"]);
  writeFileSync(join(ref, "readme"), "reference");
  git(ref, ["add", "readme"]);
  git(ref, ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "reference"]);
  const legacy = join(folder, "M001-META.json");
  const record = join(beside, "record.json");
  writeFileSync(record, "{}");
  linkSync(record, legacy);
  const listed = git(base, ["ls-files", "-z", "--others", "--exclude-standard"]);
  assert.match(listed, /reference\/\0/);
  assert.match(listed, /M001-META\.json\0/);
  drainLogs();
  clearProjectRootStateFiles(base, process.platform === "win32" ? "m001" : "M001");
  assert.equal(readFileSync(join(ref, "readme"), "utf8"), "reference");
  assert.equal(readFileSync(legacy, "utf8"), "{}");
  const warnings = drainLogs().map(e => e.message);
  assert.equal(warnings.filter(m => m.toLowerCase().includes("m001-meta.json")).length, 1);
  assert.equal(warnings.some(m => m.includes("reference")), false);
});

test("merge preparation allows ordinary project state", (t) => {
  const { base, beside, trackLink } = makeProject(t);
  writeFileSync(join(base, ".gitignore"), ".gsd-worktrees/\n");
  git(base, ["add", ".gitignore"]);
  git(base, ["commit", "-m", "preferences"]);
  const { wtDir } = prepareMergeFixture(base, "M001");
  const folder = join(base, ".gsd", "milestones");
  mkdirSync(join(folder, "M001"), { recursive: true });
  writeFileSync(join(beside, "note.txt"), "draft");
  linkSync(join(beside, "note.txt"), join(folder, "M001", "draft.txt"));
  const other = join(folder, "M002");
  symlinkSync(beside, other, DIR_LINK);
  trackLink(other);
  process.chdir(wtDir);
  mergeMilestoneToMain(base, "M001", "# M001\n- [x] **S01: Done**\n");
  assert.equal(git(base, ["show", "main:delivered.txt"]), "delivered M001");
});

for (const scope of ["project", "worktree"]) {
  test(`merge preparation preserves pending ${scope} work on both routes`, (t) => {
    const { base, beside, trackLink } = makeProject(t);
    const state = join(base, ".gsd");
    writeFileSync(join(base, ".gitignore"), ".gsd-worktrees/\n");
    writeFileSync(join(state, "PROJECT.md"), "Project\n");
    git(base, ["add", ".gitignore", ".gsd/PROJECT.md"]);
    git(base, ["commit", "-m", "project"]);
    ensureGitignore(base);
    git(base, ["add", ".gitignore"]);
    git(base, ["commit", "-m", "preferences"]);
    if (process.platform === "win32") renameSync(state, join(base, ".GSD"));
    const { wtDir } = prepareMergeFixture(base, "M001");
    const storedName = process.platform === "win32" && scope === "project" ? "m001" : "M001";
    const folder = join(scope === "project" ? state : join(wtDir, ".gsd"), "milestones", storedName);
    mkdirSync(folder, { recursive: true });
    const entry = join(folder, "draft");
    symlinkSync(beside, entry, DIR_LINK);
    trackLink(entry);
    const note = join(beside, "résumé.txt");
    writeFileSync(note, "in progress\n");
    writeFileSync(join(beside, "continue.md"), "keep\n");
    assert.match(git(scope === "project" ? base : wtDir, ["ls-files", "-z", "--others", "--exclude-standard"]), /draft(?:\/résumé\.txt)?\0/);
    const hash = git(base, ["hash-object", note]);
    const flat = milestoneMetaPath(base, "M001");
    writeFileSync(flat, JSON.stringify({ integrationBranch: "main" }));
    const before = git(base, ["rev-parse", "HEAD", "milestone/M001"]);
    const pending = join(wtDir, "pending.txt");
    writeFileSync(pending, "unfinished\n");
    const knowledge = join(state, "KNOWLEDGE.md");
    writeFileSync(knowledge, "project notes");
    const start = scope === "project" ? wtDir : base;
    process.chdir(start);
    const session = new AutoSession();
    session.originalBasePath = base;
    session.basePath = wtDir;
    let attempted = false;
    const result = new WorktreeLifecycle(session, buildWorktreeLifecycleDeps()).exitMilestone("M001", {
      merge: true,
      guardedMerge: {
        projectRoot: base,
        preflightCleanRoot: (...args) => { attempted = true; return preflightCleanRoot(...args); },
        postflightPopStash,
      },
    }, { notify: () => {} });
    assert.equal(attempted, false);
    assert.ok(!result.ok && result.reason === "merge-failed");
    assert.ok(result.cause instanceof Error && result.cause.message.includes(entry));
    assert.equal(readFileSync(knowledge, "utf8"), "project notes");
    assert.equal(realpathSync.native(process.cwd()), realpathSync.native(start));
    process.chdir(wtDir);
    assert.throws(
      () => mergeMilestoneToMain(base, "M001", "# M001\n- [x] **S01: Done**\n"),
      (e: Error) => e.message.includes(`"${entry}"`) && e.message.includes("files you want to keep"),
    );
    assert.equal(realpathSync.native(process.cwd()), realpathSync.native(wtDir));
    assert.equal(git(base, ["rev-parse", "HEAD", "milestone/M001"]), before);
    assert.equal(git(base, ["stash", "list"]), "");
    assert.throws(() => git(base, ["cat-file", "-e", hash]));
    assert.equal(lstatSync(entry).isSymbolicLink(), true);
    assert.equal(existsSync(flat), true);
    assert.equal(readFileSync(note, "utf8"), "in progress\n");
    assert.equal(readFileSync(pending, "utf8"), "unfinished\n");
  });
}

test("merge uses the configured fallback for existing records", (t) => {
  const { base } = makeProject(t);
  git(base, ["checkout", "-b", "feature/foo"]);
  writeFileSync(join(base, ".gsd", "PREFERENCES.md"), "---\ngit:\n  main_branch: feature/foo\n---\n");
  const { wtDir } = prepareMergeFixture(base, "M001", "feature/foo");
  openDatabase(join(base, ".gsd", "gsd.db"));
  recordIntegrationBranch("M001", ".old");
  process.chdir(wtDir);
  mergeMilestoneToMain(base, "M001", "# M001\n- [x] **S01: Done**\n");
  assert.equal(git(base, ["branch", "--show-current"]), "feature/foo");
  assert.throws(() => git(base, ["cat-file", "-e", "main:delivered.txt"]));
});
