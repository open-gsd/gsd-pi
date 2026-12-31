// Project/App: gsd-pi
// File Purpose: Tests the one-time migration from nested to flat-phase layout.
import test, { afterEach } from "node:test";
import assert from "node:assert/strict";
import { closeSync, cpSync, fsyncSync, mkdtempSync, mkdirSync, openSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync, existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  _setFlatPhaseMigrationBoundaryForTest,
  migrateToFlatPhase,
  needsFlatPhaseMigration,
} from "../flat-phase-migration.ts";
import { openDatabase, closeDatabase, insertArtifact, insertMilestone, insertSlice, insertTask, getAllMilestones, getMilestoneSlices, getSliceTasks, _getAdapter } from "../gsd-db.ts";
import { _setProjectionCopyBoundaryForTest } from "../atomic-write.ts";
import { handleDoctorRescue } from "../doctor-rescue.ts";
import { layoutStuckReason } from "../layout-rescue-gate.ts";
import { _resetLogs, peekLogs } from "../workflow-logger.ts";
import { writeCompatMarker } from "../compat/compat-marker.ts";
import { resolveMilestonePath } from "../paths.ts";
import { _latchProjectionRootIdentityLockForTest, _resetProjectionRootIdentityLockHealthForTest } from "@gsd/native/file-identity";
import { _setManagedProjectionRootBoundaryForTest, beginManagedProjectionMutation, loadUnboundProjectionEvidence } from "../managed-projection-history.ts";
import { fileBytes, makeProject, put } from "./helpers/stuck-project.ts";
import { approvedProject } from "./helpers/approved-project.ts";

const tmpDirs: string[] = [];
const DIRECTORY_SYMLINK_TYPE = process.platform === "win32" ? "junction" : "dir";
function makeTmp(options: { withTask?: boolean } = {}): string {
  const base = mkdtempSync(join(tmpdir(), `gsd-mig-${randomUUID()}`));
  // Create legacy nested structure
  const sliceDir = join(base, ".gsd", "milestones", "M001", "slices", "S01");
  mkdirSync(
    options.withTask === false ? join(sliceDir, "tasks") : join(sliceDir, "tasks", "T01"),
    { recursive: true },
  );
  openDatabase(join(base, ".gsd", "gsd.db"));
  insertMilestone({ id: "M001", title: "Foundation", status: "active" });
  insertSlice({
    milestoneId: "M001", id: "S01", title: "Set up tooling", status: "pending",
    risk: "low", depends: [], demo: "build runs", sequence: 1,
  });
  if (options.withTask !== false) {
    insertTask({
      milestoneId: "M001", sliceId: "S01", id: "T01", title: "Init repo",
      status: "pending", sequence: 1,
    });
  }
  tmpDirs.push(base);
  return base;
}

function makeAliasTmp(milestoneIds: string[]): string {
  const base = mkdtempSync(join(tmpdir(), `gsd-mig-alias-${randomUUID()}`));
  mkdirSync(
    join(base, ".gsd", "milestones", "M001", "slices", "S01", "tasks", "T01"),
    { recursive: true },
  );
  openDatabase(join(base, ".gsd", "gsd.db"));
  for (const milestoneId of milestoneIds) {
    insertMilestone({ id: milestoneId, title: "Foundation", status: "active" });
    insertSlice({
      milestoneId,
      id: "S01",
      title: "Set up tooling",
      status: "pending",
      sequence: 1,
    });
    insertTask({
      milestoneId,
      sliceId: "S01",
      id: "T01",
      title: "Init repo",
      status: "pending",
      sequence: 1,
    });
  }
  tmpDirs.push(base);
  return base;
}
afterEach(() => {
  _setFlatPhaseMigrationBoundaryForTest(null);
  closeDatabase();
  for (const d of tmpDirs) { try { rmSync(d, { recursive: true, force: true }); } catch { /* */ } }
  tmpDirs.length = 0;
});

test("milestone resolution follows the layout across migration", async () => {
  // Guards the invariant that a writer depends on: after the layout is rewritten
  // (milestones/ → phases/), resolveMilestonePath must point at the new dir. A
  // writer that resolves null here synthesizes a canonical name of its own, and
  // the projection ends up split across two phase directories for one milestone
  // — which is how S02's slice summary went missing and closeout stalled.
  const base = makeTmp();

  // Warm the cache against the legacy layout.
  const before = resolveMilestonePath(base, "M001");
  assert.ok(before?.includes("milestones"), `expected legacy dir, got ${before}`);

  await migrateToFlatPhase(base);

  const after = resolveMilestonePath(base, "M001");
  assert.ok(
    after?.includes("phases"),
    `after migration the milestone must resolve into phases/, got ${after}`,
  );
  assert.equal(existsSync(after!), true, "the resolved phase dir must exist on disk");
});

test("concurrent migrations in separate processes do not corrupt each other", async () => {
  // Headless runs the gsd extension in two processes (host + RPC child) and both
  // fire session_start. Before the cross-process lock, the second migration moved
  // milestones/ aside or cleared phases/ mid-render and the loser died on ENOENT.
  // Only a real child process exercises the lock — an in-process test cannot.
  const base = makeTmp();
  closeDatabase(); // children own the DB handle

  // Strip-types runs have no compiled .js sibling on disk, so hand the worker
  // the .ts entrypoints; compiled runs keep the .js URLs. The worker also needs
  // this run's loader hooks and type-stripping flag: spawn() ignores its
  // execArgv option (that is fork()-only), so the flags go in the args array.
  const loadableUrl = (specifier: string): string => {
    const filePath = fileURLToPath(new URL(specifier, import.meta.url));
    if (specifier.endsWith(".js") && !existsSync(filePath)) {
      const tsPath = filePath.replace(/\.js$/, ".ts");
      if (existsSync(tsPath)) return pathToFileURL(tsPath).href;
    }
    return new URL(specifier, import.meta.url).href;
  };
  const migrationUrl = loadableUrl("../flat-phase-migration.js");
  const dbUrl = loadableUrl("../gsd-db.js");
  const workerExecArgs: string[] = [];
  for (let i = 0; i < process.execArgv.length; i++) {
    const arg = process.execArgv[i]!;
    if (arg === "--experimental-strip-types" || arg.startsWith("--import")) {
      workerExecArgs.push(arg);
      if (arg === "--import") workerExecArgs.push(process.execArgv[++i]!);
    }
  }
  const worker = `
    const db = await import(${JSON.stringify(dbUrl)});
    const mig = await import(${JSON.stringify(migrationUrl)});
    db.openDatabase(${JSON.stringify(join(base, ".gsd", "gsd.db"))});
    try { await mig.migrateToFlatPhase(${JSON.stringify(base)}); }
    finally { if (db.isDbAvailable()) db.closeDatabase(); }
  `;

  const exits = await Promise.all(
    [0, 1].map(() => new Promise<number>((resolve) => {
      const child = spawn(process.execPath, [...workerExecArgs, "--input-type=module", "-e", worker], { stdio: "pipe" });
      let stderr = "";
      child.stderr.on("data", (chunk) => { stderr += String(chunk); });
      child.on("exit", (code) => resolve(code === 0 ? 0 : (assert.fail(`migration worker failed: ${stderr}`), 1)));
    })),
  );

  assert.deepEqual(exits, [0, 0], "both concurrent migrations must succeed");
  assert.equal(needsFlatPhaseMigration(base), false, "migration must be complete after the race");
  assert.equal(existsSync(join(base, ".gsd", "phases")), true, "flat-phase layout must exist");
  assert.equal(existsSync(join(base, ".gsd", "milestones")), false, "legacy layout must be gone");
});

test("migrateToFlatPhase supports a top-level .gsd symlink", async () => {
  const base = makeTmp();
  closeDatabase();
  const externalRoot = mkdtempSync(join(tmpdir(), `gsd-mig-linked-${randomUUID()}`));
  tmpDirs.push(externalRoot);
  const externalGsd = join(externalRoot, "state");
  renameSync(join(base, ".gsd"), externalGsd);
  symlinkSync(externalGsd, join(base, ".gsd"), DIRECTORY_SYMLINK_TYPE);
  approvedProject(base);
  openDatabase(join(externalGsd, "gsd.db"));

  await migrateToFlatPhase(base);

  assert.equal(existsSync(join(externalGsd, "phases")), true, "migration writes through canonical .gsd state");
  assert.equal(existsSync(join(externalGsd, "milestones")), false, "canonical legacy layout is removed");
});

test("migrateToFlatPhase rejects a symlinked migration lock parent", async () => {
  const base = makeTmp();
  const outside = mkdtempSync(join(tmpdir(), `gsd-mig-outside-${randomUUID()}`));
  tmpDirs.push(outside);
  symlinkSync(outside, join(base, ".gsd", "migration"), DIRECTORY_SYMLINK_TYPE);

  await assert.rejects(
    migrateToFlatPhase(base),
    /`\.gsd\/migration` is a link/,
  );
  assert.deepEqual(readdirSync(outside), [], "migration lock must not create state outside .gsd");
});

test("migrateToFlatPhase rejects a symlinked migration lock target", async () => {
  const base = makeTmp();
  const outsideRoot = mkdtempSync(join(tmpdir(), `gsd-mig-outside-${randomUUID()}`));
  tmpDirs.push(outsideRoot);
  const outsideTarget = join(outsideRoot, "target");
  mkdirSync(outsideTarget);
  const migrationRoot = join(base, ".gsd", "migration");
  mkdirSync(migrationRoot);
  symlinkSync(
    outsideTarget,
    join(migrationRoot, "flat-phase-migration"),
    DIRECTORY_SYMLINK_TYPE,
  );

  await assert.rejects(
    migrateToFlatPhase(base),
    /unsupported symbolic link or non-directory/,
  );
  assert.equal(existsSync(`${outsideTarget}.lock`), false, "migration lock must not follow its target");
});

test("needsFlatPhaseMigration returns true when .gsd/milestones/ exists", () => {
  const base = makeTmp();
  assert.equal(needsFlatPhaseMigration(base), true);
});

test("needsFlatPhaseMigration returns false when no .gsd/milestones/", () => {
  const base = mkdtempSync(join(tmpdir(), `gsd-nomig-${randomUUID()}`));
  mkdirSync(join(base, ".gsd", "phases"), { recursive: true });
  tmpDirs.push(base);
  assert.equal(needsFlatPhaseMigration(base), false);
});

test("needsFlatPhaseMigration ignores legacy anchor runtime scaffolding", () => {
  const base = mkdtempSync(join(tmpdir(), `gsd-anchor-nomig-${randomUUID()}`));
  mkdirSync(join(base, ".gsd", "phases"), { recursive: true });
  mkdirSync(join(base, ".gsd", "milestones", "M001", "anchors"), { recursive: true });
  writeFileSync(
    join(base, ".gsd", "milestones", "M001", "anchors", "research-slice.json"),
    "{}",
    "utf-8",
  );
  tmpDirs.push(base);
  assert.equal(needsFlatPhaseMigration(base), false);
});

test("migrateToFlatPhase moves content from milestones/ to phases/", async () => {
  const base = makeTmp();
  await migrateToFlatPhase(base);

  assert.ok(existsSync(join(base, ".gsd", "phases")), "phases/ should exist");
  assert.ok(!existsSync(join(base, ".gsd", "milestones")), "milestones/ should be removed");
});

test("migrateToFlatPhase succeeds with discarded milestones and creates no phase directory for them", async () => {
  const base = makeTmp();
  insertMilestone({ id: "M002", title: "Discarded", status: "skipped", planning: { vision: "Was planned." } });
  insertSlice({
    milestoneId: "M002", id: "S01", title: "Discarded slice", status: "pending",
    risk: "low", depends: [], demo: "none", sequence: 1,
  });
  insertTask({
    milestoneId: "M002", sliceId: "S01", id: "T01", title: "Discarded task",
    status: "pending", sequence: 1,
  });
  insertMilestone({ id: "M003", title: "Discarded shell", status: "skipped", planning: { vision: "Was planned." } });

  await migrateToFlatPhase(base);

  assert.ok(!existsSync(join(base, ".gsd", "milestones")), "milestones/ should be removed");
  assert.deepEqual(
    readdirSync(join(base, ".gsd", "phases")).filter((entry) => !entry.startsWith(".")),
    ["01-foundation"],
    "only the projected milestone has a phase directory",
  );
});

test("migrateToFlatPhase keeps the artifact rows of a discarded milestone and writes no file for it", async () => {
  const base = makeTmp();
  insertMilestone({ id: "M002", title: "Discarded", status: "skipped", planning: { vision: "Was planned." } });
  const rows = [
    { path: "milestones/M002/M002-CONTEXT.md", artifact_type: "CONTEXT", full_content: "# Discarded context\n" },
    { path: "milestones/M002/M002-RESEARCH.md", artifact_type: "RESEARCH", full_content: "# Discarded research\n" },
  ];
  for (const row of rows) {
    insertArtifact({ ...row, milestone_id: "M002", slice_id: null, task_id: null });
  }
  insertArtifact({
    path: "milestones/M001/M001-ROADMAP.md",
    artifact_type: "ROADMAP",
    milestone_id: "M001",
    slice_id: null,
    task_id: null,
    full_content: "# M001: Foundation\n",
  });

  await migrateToFlatPhase(base);

  const kept = _getAdapter()!.prepare(
    "SELECT path, artifact_type, full_content FROM artifacts WHERE milestone_id = 'M002' ORDER BY path",
  ).all().map((row) => ({ ...row }));
  assert.deepEqual(kept, rows, "the rows of the discarded milestone keep their content");
  const legacyM001 = _getAdapter()!.prepare(
    "SELECT COUNT(*) AS count FROM artifacts WHERE path LIKE 'milestones/M001/%'",
  ).get() as { count: number };
  assert.equal(legacyM001.count, 0, "the legacy rows of the projected milestone are pruned");
  assert.deepEqual(
    readdirSync(join(base, ".gsd", "phases")).filter((entry) => !entry.startsWith(".")),
    ["01-foundation"],
    "no M002 file is written",
  );
});

test("migrateToFlatPhase ignores unsupported .planning projection layout", async () => {
  const base = makeTmp();
  mkdirSync(join(base, ".planning", "milestones", "M001", "v1-phases"), { recursive: true });
  writeCompatMarker(base, {
    schema: 2,
    lastWriter: "gsd-pi",
    lastProjectedAt: "",
    projections: {},
    planning: { active: true, layout: "legacy-milestone-dir", projections: {}, passthrough: {} },
    piVersion: "1.4.0",
  });

  await migrateToFlatPhase(base);

  assert.ok(existsSync(join(base, ".gsd", "phases", "01-foundation")), "flat phase should render");
  assert.equal(existsSync(join(base, ".gsd", "milestones")), false, "legacy milestones/ should be removed");
});

test("migrateToFlatPhase ignores and removes stale phase dirs from prior aborted runs", async () => {
  const base = makeTmp();
  const stalePhaseDir = join(base, ".gsd", "phases", "99-stale-aborted-run");
  mkdirSync(stalePhaseDir, { recursive: true });

  await migrateToFlatPhase(base);

  assert.ok(existsSync(join(base, ".gsd", "phases", "01-foundation")), "current DB phase should render");
  assert.equal(existsSync(stalePhaseDir), false, "stale pre-existing phase dir should be removed");
});

test("migrateToFlatPhase moves the legacy tree through the managed boundary", async () => {
  const base = makeTmp();
  const milestonesPath = join(base, ".gsd", "milestones");
  const migratingPath = join(base, ".gsd", "milestones.migrating");

  await migrateToFlatPhase(base);

  assert.ok(existsSync(join(base, ".gsd", "phases", "01-foundation")), "flat phase should render");
  assert.equal(existsSync(milestonesPath), false, "legacy milestones dir should be removed");
  assert.equal(existsSync(migratingPath), false, "staging dir should be removed after success");
});

test("migrateToFlatPhase creates a backup", async () => {
  const base = makeTmp();
  await migrateToFlatPhase(base);
  assert.ok(existsSync(join(base, ".gsd-backups")), "backup should exist");
  const backups = readdirSync(join(base, ".gsd-backups")).filter(d => d.startsWith("migrate-"));
  assert.ok(backups.length >= 1, "at least one migrate-* backup dir should exist");
});

test("migrateToFlatPhase keeps a copy of phases/ beside the legacy backup", async () => {
  const base = makeTmp();
  const reviewPath = join(base, ".gsd", "phases", "01-foundation", "PLAN-REVIEW.md");
  mkdirSync(join(base, ".gsd", "phases", "01-foundation"), { recursive: true });
  writeFileSync(reviewPath, "# Plan Review\n\nHand-authored review.", "utf-8");

  await migrateToFlatPhase(base);

  const backupRoot = join(base, ".gsd-backups");
  const backups = readdirSync(backupRoot).filter(d => d.startsWith("migrate-"));
  assert.equal(backups.length, 2, "one backup for each tree");
  const kept = backups.filter((name) => existsSync(join(backupRoot, name, "01-foundation", "PLAN-REVIEW.md")));
  assert.equal(kept.length, 1, "the hand-authored review stays");
});

test("failed migration restores pre-existing phases projection from backup", async () => {
  const base = makeTmp();
  const phasesPath = join(base, ".gsd", "phases");
  const reviewPath = join(phasesPath, "01-foundation", "PLAN-REVIEW.md");
  mkdirSync(join(phasesPath, "01-foundation"), { recursive: true });
  writeFileSync(reviewPath, "# Plan Review\n\nHand-authored review.", "utf-8");

  let interruptedClear = false;
  _setFlatPhaseMigrationBoundaryForTest((stage, target) => {
    if (stage === "after-remove" && target === phasesPath && !interruptedClear) {
      interruptedClear = true;
      throw new Error("simulated interruption after projection clear");
    }
  });

  await assert.rejects(migrateToFlatPhase(base), /simulated interruption/);

  assert.equal(interruptedClear, true, "test should interrupt after clearing the projection");
  assert.equal(
    readFileSync(reviewPath, "utf-8"),
    "# Plan Review\n\nHand-authored review.",
    "rollback should restore the pre-existing phases/ files",
  );
  const backupRoot = join(base, ".gsd-backups");
  const leaked = existsSync(backupRoot)
    ? readdirSync(backupRoot).filter((d) => d.startsWith("migrate-"))
    : [];
  assert.equal(leaked.length, 0, "rollback should still clean the backup it created");
});

test("failed migration rolls back without leaking a .gsd-backups/migrate-* dir", async () => {
  const base = makeTmp();
  const milestonesPath = join(base, ".gsd", "milestones");
  const phasesPath = join(base, ".gsd", "phases");

  // Fail the pre-render clear of phases/ to drive the rollback path, which by
  // this point has already created the .gsd-backups/migrate-<ts>/ backup.
  _setFlatPhaseMigrationBoundaryForTest((stage, target) => {
    if (stage === "before-remove" && target === phasesPath) {
      throw Object.assign(new Error("simulated locked phases/"), { code: "EPERM" });
    }
  });

  await assert.rejects(migrateToFlatPhase(base), /simulated locked/);

  assert.ok(existsSync(milestonesPath), "legacy milestones/ should be restored on rollback");
  const backupRoot = join(base, ".gsd-backups");
  const leaked = existsSync(backupRoot)
    ? readdirSync(backupRoot).filter((d) => d.startsWith("migrate-"))
    : [];
  assert.equal(leaked.length, 0, "rollback must delete the migrate-* backup it created");
});

test("failed migration restores arbitrary legacy artifact bytes", async () => {
  const base = makeTmp();
  const binaryPath = join(base, ".gsd", "milestones", "M001", "evidence.bin");
  const binary = Buffer.from([0xff, 0xfe, 0x00, 0x80, 0x61]);
  writeFileSync(binaryPath, binary);
  const phasesPath = join(base, ".gsd", "phases");

  _setFlatPhaseMigrationBoundaryForTest((stage, target) => {
    if (stage === "before-remove" && target === phasesPath) {
      throw new Error("simulated binary rollback");
    }
  });

  await assert.rejects(migrateToFlatPhase(base), /simulated binary rollback/);
  assert.deepEqual(readFileSync(binaryPath), binary);
});

test("resumed migration keeps a copy of phases/ beside the legacy backup", async () => {
  const base = makeTmp();
  const milestonesPath = join(base, ".gsd", "milestones");
  const migratingPath = join(base, ".gsd", "milestones.migrating");
  const reviewPath = join(base, ".gsd", "phases", "01-foundation", "PLAN-REVIEW.md");
  mkdirSync(join(base, ".gsd", "phases", "01-foundation"), { recursive: true });
  writeFileSync(reviewPath, "# Plan Review\n\nResume recovery copy.", "utf-8");
  renameSync(milestonesPath, migratingPath);

  await migrateToFlatPhase(base);

  assert.equal(existsSync(migratingPath), false, "resume staging dir should be removed after success");
  const backupRoot = join(base, ".gsd-backups");
  const backups = readdirSync(backupRoot).filter((d) => d.startsWith("migrate-"));
  assert.equal(backups.length, 2, "one backup for each tree");
  assert.ok(backups.some((name) => existsSync(join(backupRoot, name, "01-foundation", "PLAN-REVIEW.md"))));
  assert.equal(
    existsSync(join(migratingPath, "__phases")),
    false,
    "resume should not store the phases snapshot inside the disposable migrating tree",
  );
});

test("migrateToFlatPhase preserves milestone/slice/task counts in DB", async () => {
  const base = makeTmp();
  const msBefore = getAllMilestones().length;
  const slicesBefore = getMilestoneSlices("M001").length;
  const tasksBefore = getSliceTasks("M001", "S01").length;
  await migrateToFlatPhase(base);
  assert.equal(getAllMilestones().length, msBefore);
  assert.equal(getMilestoneSlices("M001").length, slicesBefore);
  assert.equal(getSliceTasks("M001", "S01").length, tasksBefore);
});

test("migrateToFlatPhase prunes legacy milestones artifact rows after flat render", async () => {
  const base = makeTmp();
  insertArtifact({
    path: "milestones/M001/M001-ROADMAP.md",
    artifact_type: "ROADMAP",
    milestone_id: "M001",
    slice_id: null,
    task_id: null,
    full_content: "# M001: Foundation\n",
  });
  insertArtifact({
    path: "milestones/M001/slices/S01/S01-PLAN.md",
    artifact_type: "PLAN",
    milestone_id: "M001",
    slice_id: "S01",
    task_id: null,
    full_content: "# Plan\n",
  });
  insertArtifact({
    path: "milestones/M001/slices/S01/tasks/T01-PLAN.md",
    artifact_type: "PLAN",
    milestone_id: "M001",
    slice_id: "S01",
    task_id: "T01",
    full_content: "# Task Plan\n",
  });

  await migrateToFlatPhase(base);

  const rows = _getAdapter()!
    .prepare("SELECT path FROM artifacts ORDER BY path")
    .all() as Array<{ path: string }>;
  assert.equal(
    rows.some((row) => row.path.startsWith("milestones/")),
    false,
    "legacy milestones/ artifact rows should be pruned after successful flat migration",
  );
  assert.ok(
    rows.some((row) => row.path.startsWith("phases/")),
    "flat-phase render should leave replacement projection rows in the artifacts table",
  );

  // The prune is one Domain Operation whose event lists every deleted path.
  const operations = _getAdapter()!
    .prepare("SELECT operation_id, actor_type FROM workflow_operations WHERE operation_type = 'artifact.rows.prune'")
    .all();
  assert.equal(operations.length, 1);
  assert.equal(operations[0]!["actor_type"], "system");
  const event = _getAdapter()!
    .prepare("SELECT payload_json FROM workflow_domain_events WHERE operation_id = :id")
    .get({ ":id": operations[0]!["operation_id"] });
  const payload = JSON.parse(String(event?.["payload_json"])) as { source: string; paths: string[] };
  assert.equal(payload.source, "flat-phase-migration");
  assert.deepEqual(
    payload.paths.filter((path) => path.startsWith("milestones/")),
    [
      "milestones/M001/M001-ROADMAP.md",
      "milestones/M001/slices/S01/S01-PLAN.md",
      "milestones/M001/slices/S01/tasks/T01-PLAN.md",
    ],
  );
});

test("migrateToFlatPhase prunes stale flat-phase artifact rows that renderAll intentionally skips", async () => {
  const base = makeTmp();
  insertArtifact({
    path: "phases/01-foundation/T01-PLAN.md",
    artifact_type: "PLAN",
    milestone_id: "M001",
    slice_id: "S01",
    task_id: "T01",
    full_content: "# Legacy standalone task plan\n",
  });
  insertArtifact({
    path: "phases/01-foundation/01-01-RESEARCH.md",
    artifact_type: "RESEARCH",
    milestone_id: "M001",
    slice_id: "S01",
    task_id: null,
    full_content: "",
  });

  await migrateToFlatPhase(base);

  const rows = _getAdapter()!
    .prepare("SELECT path FROM artifacts ORDER BY path")
    .all() as Array<{ path: string }>;
  assert.equal(
    rows.some((row) => row.path === "phases/01-foundation/T01-PLAN.md"),
    false,
    "standalone task PLAN rows should be pruned when the flat renderer does not recreate the file",
  );
  assert.equal(
    rows.some((row) => row.path === "phases/01-foundation/01-01-RESEARCH.md"),
    false,
    "empty-content artifact rows should be pruned when the flat renderer skips the file",
  );
});

test("migrateToFlatPhase is idempotent (second run is a no-op)", async () => {
  const base = makeTmp();
  await migrateToFlatPhase(base);
  // Second run should not throw and should not create a second backup
  await migrateToFlatPhase(base);
  const backups = readdirSync(join(base, ".gsd-backups")).filter(d => d.startsWith("migrate-"));
  assert.equal(backups.length, 1, "should only have one backup");
});

test("re-fired migration reuses an equal backup and saves another tree beside it (#1292)", async () => {
  const base = makeTmp();
  await migrateToFlatPhase(base);
  const backupRoot = join(base, ".gsd-backups");
  const firstBackups = readdirSync(backupRoot).filter((d) => d.startsWith("migrate-"));
  assert.equal(firstBackups.length, 1, "first migration snapshots exactly one backup");

  // Simulate the re-fire: the legacy .gsd/milestones/ layout reappears (e.g. a
  // marker-key mismatch re-imports the whole tree). The DB rows still exist, so
  // the migration gate proceeds again. An equal tree must not leak a second backup.
  const resurrectedContext = join(base, ".gsd", "milestones", "M001", "slices", "S01", "S01-CONTEXT.md");
  mkdirSync(join(base, ".gsd", "milestones", "M001", "slices", "S01", "tasks", "T01"), { recursive: true });
  writeFileSync(resurrectedContext, "# Resurrected context\n", "utf-8");
  assert.equal(needsFlatPhaseMigration(base), true, "reappeared legacy layout re-triggers migration");

  await migrateToFlatPhase(base);

  const afterBackups = readdirSync(backupRoot).filter((d) => d.startsWith("migrate-"));
  assert.equal(afterBackups.length, 3, "another tree gets its own backup, and so does phases/");
  const [second] = afterBackups.filter((name) => name !== firstBackups[0] && existsSync(join(backupRoot, name, "M001")));
  const saved = join("M001", "slices", "S01", "S01-CONTEXT.md");
  assert.equal(readFileSync(join(backupRoot, second!, saved), "utf-8"), "# Resurrected context\n");
  assert.equal(existsSync(join(backupRoot, firstBackups[0]!, saved)), false, "nothing is written into an older backup");

  cpSync(join(backupRoot, second!), join(base, ".gsd", "milestones"), { recursive: true });
  await migrateToFlatPhase(base);
  assert.deepEqual(
    readdirSync(backupRoot).filter((d) => d.startsWith("migrate-")),
    afterBackups,
    "an equal tree must not leak another migrate-* backup",
  );
  assert.equal(existsSync(join(base, ".gsd", "milestones")), false, "legacy milestones/ removed again");
});

test("rollback after a re-fired migration preserves the reused migrate-* backup", async () => {
  const base = makeTmp();
  await migrateToFlatPhase(base);
  const backupRoot = join(base, ".gsd-backups");
  const firstBackups = readdirSync(backupRoot).filter((d) => d.startsWith("migrate-"));
  assert.equal(firstBackups.length, 1, "first migration snapshots exactly one backup");

  mkdirSync(join(base, ".gsd", "milestones", "M001", "slices", "S01", "tasks", "T01"), { recursive: true });
  const milestonesPath = join(base, ".gsd", "milestones");
  const phasesPath = join(base, ".gsd", "phases");

  _setFlatPhaseMigrationBoundaryForTest((stage, target) => {
    if (stage === "before-remove" && target === phasesPath) {
      throw Object.assign(new Error("simulated locked phases/"), { code: "EPERM" });
    }
  });

  await assert.rejects(migrateToFlatPhase(base), /simulated locked/);

  const afterBackups = readdirSync(backupRoot).filter((d) => d.startsWith("migrate-"));
  assert.deepEqual(afterBackups, firstBackups, "rollback must preserve the reused backup");
  assert.ok(existsSync(milestonesPath), "legacy milestones/ should be restored on rollback");
});

test("migration ignores an empty/partial leftover backup and writes a complete one (#1292)", async () => {
  const base = makeTmp();

  // Simulate a prior first-time backup that crashed mid-cpSync: an empty
  // migrate-<ts>/ leftover with no milestones/ content. It is the newest entry,
  // so mtime-based selection would reuse it as the rollback copy if content were
  // not validated — silently retaining a recovery copy missing the legacy tree.
  const backupRoot = join(base, ".gsd-backups");
  const emptyLeftover = join(backupRoot, "migrate-crashed");
  mkdirSync(emptyLeftover, { recursive: true });

  await migrateToFlatPhase(base);

  assert.ok(existsSync(join(base, ".gsd", "phases", "01-foundation")), "flat phase should render");
  // The empty leftover must not have been reused; a fresh, content-bearing
  // backup that actually captured the legacy milestones/ tree must be created.
  const contentBackups = readdirSync(backupRoot)
    .filter((d) => d.startsWith("migrate-"))
    .filter((d) => existsSync(join(backupRoot, d, "M001")));
  assert.ok(
    contentBackups.length >= 1,
    "a complete backup containing the legacy milestones/ tree must be created, not the empty leftover",
  );
});

test("migrateToFlatPhase archives resurrected projections for known DB identities", async () => {
  const base = makeTmp({ withTask: false });
  const legacySliceDir = join(base, ".gsd", "milestones", "M001", "slices", "S01");
  writeFileSync(join(legacySliceDir, "S01-CONTEXT.md"), "# Final Slice Context\n\nPrior discussion.", "utf-8");
  writeFileSync(join(legacySliceDir, "S01-RESEARCH.md"), "# Slice Research\n\nPrior research.", "utf-8");
  writeFileSync(join(legacySliceDir, "S01-CONTINUE.md"), "# Continue\n\nCompacted marker.", "utf-8");
  writeFileSync(
    join(legacySliceDir, "S01-PLAN.md"),
    "# BLOCKER - auto-mode recovery failed\n\nUnit `plan-slice` failed to produce this artifact.",
    "utf-8",
  );

  await migrateToFlatPhase(base);

  assert.equal(existsSync(join(base, ".gsd", "phases", "01-foundation")), true);
  assert.equal(existsSync(join(base, ".gsd", "milestones")), false);
  const backup = readdirSync(join(base, ".gsd-backups"))
    .map((entry) => join(base, ".gsd-backups", entry))
    .find((candidate) => existsSync(join(candidate, "M001", "slices", "S01", "S01-CONTEXT.md")));
  assert.ok(backup, "the stale projection must remain available in the migration backup");
  assert.equal(
    readFileSync(join(backup, "M001", "slices", "S01", "S01-CONTEXT.md"), "utf-8"),
    "# Final Slice Context\n\nPrior discussion.",
  );
});

test("migrateToFlatPhase still rejects legacy projections with unknown identities", async () => {
  const base = makeTmp();
  const unknownDir = join(base, ".gsd", "milestones", "M999");
  mkdirSync(unknownDir, { recursive: true });
  writeFileSync(join(unknownDir, "M999-CONTEXT.md"), "# Unknown Milestone\n", "utf-8");

  await assert.rejects(
    () => migrateToFlatPhase(base),
    /Recommended: run `\/gsd recover`/,
  );

  assert.equal(existsSync(join(base, ".gsd", "phases")), false);
  assert.equal(existsSync(join(unknownDir, "M999-CONTEXT.md")), true);
});

test("migrateToFlatPhase rejects structurally unknown slice identities", async () => {
  const base = makeTmp();
  const unknownSlice = join(base, ".gsd", "milestones", "M001", "slices", "S99");
  mkdirSync(unknownSlice, { recursive: true });
  writeFileSync(join(unknownSlice, "S99-CONTEXT.md"), "# Unknown Slice\n", "utf-8");

  await assert.rejects(() => migrateToFlatPhase(base), /Recommended: run `\/gsd recover`/);

  assert.equal(existsSync(join(base, ".gsd", "phases")), false);
  assert.equal(existsSync(join(unknownSlice, "S99-CONTEXT.md")), true);
});

test("migrateToFlatPhase rejects content-bearing unparseable milestone directories", async () => {
  const base = makeTmp();
  const unknownMilestone = join(base, ".gsd", "milestones", "unparseable-milestone");
  mkdirSync(unknownMilestone, { recursive: true });
  writeFileSync(join(unknownMilestone, "CONTEXT.md"), "# Unknown Milestone\n", "utf-8");

  await assert.rejects(() => migrateToFlatPhase(base), /Recommended: run `\/gsd recover`/);

  assert.equal(existsSync(join(base, ".gsd", "phases")), false);
  assert.equal(existsSync(join(unknownMilestone, "CONTEXT.md")), true);
});

test("migrateToFlatPhase aligns a bare legacy milestone with one suffixed DB identity", async () => {
  const base = makeAliasTmp(["M001-abc123"]);

  await migrateToFlatPhase(base);

  assert.equal(existsSync(join(base, ".gsd", "milestones")), false);
  assert.ok(resolveMilestonePath(base, "M001-abc123"));
});

test("migrateToFlatPhase aligns a padded legacy milestone with one numeric DB identity", async () => {
  const base = makeAliasTmp(["1"]);

  await migrateToFlatPhase(base);

  assert.equal(existsSync(join(base, ".gsd", "milestones")), false);
  assert.ok(resolveMilestonePath(base, "1"));
});

test("migrateToFlatPhase aligns a legacy milestone with a zero-padded numeric DB identity", async () => {
  const base = makeAliasTmp(["001"]);

  await migrateToFlatPhase(base);

  assert.equal(existsSync(join(base, ".gsd", "milestones")), false);
  assert.ok(resolveMilestonePath(base, "001"));
});

test("migrateToFlatPhase rejects ambiguous numeric milestone aliases", async () => {
  const base = makeAliasTmp(["1", "001"]);

  await assert.rejects(() => migrateToFlatPhase(base), /Recommended: run `\/gsd recover`/);

  assert.equal(existsSync(join(base, ".gsd", "milestones", "M001")), true);
  assert.equal(existsSync(join(base, ".gsd", "phases")), false);
});

test("migrateToFlatPhase rejects ambiguous bare milestone aliases", async () => {
  const base = makeAliasTmp(["M001-abc123", "M001-def456"]);

  await assert.rejects(() => migrateToFlatPhase(base), /Recommended: run `\/gsd recover`/);

  assert.equal(existsSync(join(base, ".gsd", "milestones", "M001")), true);
  assert.equal(existsSync(join(base, ".gsd", "phases")), false);
});

for (const [stage, damage, prior] of [
  ["placeholder created", "none", true],
  ["guard recorded", "none", true],
  ["placeholder created", "empty note", true],
  ["guard recorded", "empty note", true],
  ["guard recorded", "missing copy", true],
  ["placeholder created", "empty note", false],
  ["guard recorded", "empty note", false],
  ["guard recorded", "missing copy", false],
  ["guard recorded", "missing note", false],
  ["final removal", "missing phases", true],
  ["final removal", "missing phases", false],
  ["guard recorded", "rollback", false],
] as const) {
  test(`flat migration resumes after ${stage} with ${damage} and ${prior ? "a" : "no"} backup`, async () => {
    const base = makeTmp();
    const root = join(base, ".gsd");
    const legacy = join(root, "milestones");
    const migrating = join(root, "milestones.migrating");
    const note = join("M001", "note.txt");
    const original = Buffer.from([1, 0, 255, 7]);
    writeFileSync(join(legacy, note), original);
    const backupRoot = join(base, ".gsd-backups");
    const backup = join(backupRoot, "migrate-1700000000000");
    if (prior) cpSync(legacy, backup, { recursive: true });
    if (stage === "final removal") renameSync(legacy, migrating);
    else cpSync(legacy, migrating, { recursive: true });

    const target = stage === "final removal" ? migrating : legacy;
    const mutation = beginManagedProjectionMutation(target, "remove-tree", null, null)!;
    const placeholder = mutation.handle.prepareDirectoryPlaceholder(mutation.quarantinePath!);
    if (stage !== "placeholder created") {
      const journal = JSON.parse(readFileSync(mutation.journalPath, "utf8"));
      journal.placeholderIdentity = placeholder;
      journal.exchangeGuardIdentity = mutation.handle.prepareDirectoryPlaceholder(mutation.exchangeGuardPath);
      writeFileSync(mutation.journalPath, JSON.stringify(journal));
    }
    mutation.handle.close();
    if (damage === "missing copy") rmSync(migrating, { recursive: true });
    if (damage === "missing note") rmSync(join(migrating, note));
    if (damage === "empty note" || damage === "rollback") writeFileSync(join(migrating, note), "");
    if (damage === "rollback") {
      _setFlatPhaseMigrationBoundaryForTest((step, path) => {
        if (step === "before-remove" && path === join(root, "phases")) throw new Error("paused render");
      });
      await assert.rejects(migrateToFlatPhase(base), /paused render/);
      const saved = join(backupRoot, readdirSync(backupRoot)[0]!);
      assert.deepEqual(readFileSync(join(saved, note)), original);
      return;
    }

    for (let pass = 0; pass < 2; pass++) {
      await migrateToFlatPhase(base);
      assert.equal(needsFlatPhaseMigration(base), false);
      assert.ok(existsSync(join(root, "phases", "01-foundation")));
      const saved: string = prior ? backup : join(backupRoot, readdirSync(backupRoot)[0]!);
      assert.deepEqual(readFileSync(join(saved, note)), original);
      assert.ok(!existsSync(mutation.journalPath));
      const records = loadUnboundProjectionEvidence(base);
      assert.deepEqual(records.map(row => row.evidencePath), stage === "placeholder created" ? [mutation.quarantinePath] : []);
    }
  });
}

test("flat migration keeps both versions when the interrupted copy differs from its backup", async () => {
  const base = makeTmp();
  const root = join(base, ".gsd");
  const migrating = join(root, "milestones.migrating");
  renameSync(join(root, "milestones"), migrating);
  const note = join("M001", "note.txt");
  writeFileSync(join(migrating, note), "original");
  const backupRoot = join(base, ".gsd-backups");
  const prior = join(backupRoot, "migrate-1700000000000");
  cpSync(migrating, prior, { recursive: true });
  writeFileSync(join(migrating, note), "");
  await migrateToFlatPhase(base);
  assert.equal(readFileSync(join(prior, note), "utf8"), "original");
  const copies = readdirSync(backupRoot).map(name => readFileSync(join(backupRoot, name, note), "utf8"));
  assert.deepEqual(copies.sort(), ["", "original"]);
  assert.ok(existsSync(join(root, "phases", "01-foundation")));
});

test("flat migration skips a damaged evidence index when the native lock is off", async (t) => {
  const base = makeTmp();
  const root = join(base, ".gsd");
  mkdirSync(join(root, "migration"), { recursive: true });
  writeFileSync(join(root, "migration", "unbound-projection-evidence.json"), "{");
  t.after(_resetProjectionRootIdentityLockHealthForTest);
  _latchProjectionRootIdentityLockForTest();
  await migrateToFlatPhase(base);
  assert.ok(existsSync(join(root, "phases", "01-foundation")));
});

test("flat migration leaves no backup when a link prevents migration", async () => {
  const base = makeTmp();
  const outside = mkdtempSync(join(tmpdir(), "gsd-mig-outside-"));
  tmpDirs.push(outside);
  const original = Buffer.from([0, 255, 7, 9]);
  writeFileSync(join(outside, "note.txt"), original);
  const link = join(base, ".gsd", "milestones", "M001", "extra");
  symlinkSync(outside, link, DIRECTORY_SYMLINK_TYPE);

  const backups = join(base, ".gsd-backups");
  for (let pass = 0; pass < 2; pass++) {
    await assert.rejects(migrateToFlatPhase(base));
    assert.ok(existsSync(link));
    assert.deepEqual(readdirSync(outside), ["note.txt"]);
    assert.deepEqual(readFileSync(join(outside, "note.txt")), original);
    assert.equal(existsSync(backups), false, "nothing was moved, so there is nothing to keep");
  }
});

/** Both old folders of a project, with bytes that exist nowhere else. */
function putBothFolders(base: string): { milestones: Record<string, string>; phases: Record<string, string> } {
  put(base, ".gsd/milestones/M001/note.md", "of the old folder\n");
  put(base, ".gsd/phases/01-foundation/mine.md", "only in phases\n");
  put(base, ".gsd/phases/loose.md", "also only in phases\n");
  return { milestones: fileBytes(join(base, ".gsd/milestones")), phases: fileBytes(join(base, ".gsd/phases")) };
}

type Stop = readonly [stage: string, folder: string, failFirst?: boolean];

/**
 * Run the move in another process and end that process the hard way at `stage` of `folder`. With `failFirst` it is in its
 * roll-back then. The stages "before" and "after" are about the record of the move: "written", "changed" or "removed".
 */
function stopMove(base: string, [stage, folder, failFirst = false]: Stop): void {
  closeDatabase();
  const script = `
    import fs, { existsSync, readdirSync } from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const stop = () => process.kill(process.pid, "SIGKILL");
    let writes = 0;
    for (const [call, target] of [["renameSync", 1], ["rmSync", 0]]) {
      const original = fs[call];
      fs[call] = (...args) => {
        const step = !String(args[target]).endsWith("move.json") ? "" : call === "rmSync" ? "removed" : ++writes === 1 ? "written" : "changed";
        if (step && ${JSON.stringify(`${stage} ${folder}`)} === "before " + step) stop();
        original(...args);
        if (step && ${JSON.stringify(`${stage} ${folder}`)} === "after " + step) stop();
      };
    }
    syncBuiltinESMExports();
    const url = (path) => new URL(path, ${JSON.stringify(new URL("../", import.meta.url).href)}).href;
    const { openDatabase } = await import(url("gsd-db.ts"));
    const { _setFlatPhaseMigrationBoundaryForTest, migrateToFlatPhase } = await import(url("flat-phase-migration.ts"));
    const phases = ${JSON.stringify(join(base, ".gsd", "phases"))};
    let failed = ${!failFirst};
    openDatabase(${JSON.stringify(join(base, ".gsd", "gsd.db"))});
    _setFlatPhaseMigrationBoundaryForTest((stage, path) => {
      if (!failed) {
        if (stage !== "after-remove" || path !== phases) return;
        failed = true;
        throw new Error("disk full");
      }
      if (stage === ${JSON.stringify(stage)} && path === ${JSON.stringify(join(base, ".gsd", folder))}) stop();
      if (${stage === "render"} && stage === "before-remove" && path === phases) {
        // The render can go on without a turn of the event loop, so look between its steps too.
        const look = async () => {
          for (let step = 0; step < 100; step++) {
            await null; // First the removal ends.
            if (existsSync(phases) && readdirSync(phases, { recursive: true }).length > 1) stop();
          }
          setImmediate(look);
        };
        void look();
      }
    });
    await migrateToFlatPhase(${JSON.stringify(base)}).catch(() => {});
    console.log("not stopped");`;
  const { stdout } = spawnSync(process.execPath, [
    "--no-warnings", "--import", new URL("./resolve-ts.mjs", import.meta.url).href, "--experimental-strip-types", "--input-type=module", "-e", script,
  ], { encoding: "utf8", cwd: fileURLToPath(new URL("../../../../../", import.meta.url)) });
  assert.doesNotMatch(stdout, /not stopped/u);
  // The stopped process leaves its lock. It expires after ten minutes.
  rmSync(join(base, ".gsd/migration/flat-phase-migration.lock"), { recursive: true });
  openDatabase(join(base, ".gsd/gsd.db"));
}

/** The next start fails once, after it has saved the folders, and rolls back. */
async function startAndRollBack(base: string): Promise<void> {
  let failed = false;
  _setFlatPhaseMigrationBoundaryForTest((stage, path) => {
    if (failed || stage !== "before-remove" || path !== join(base, ".gsd", "phases")) return;
    failed = true;
    throw new Error("disk full");
  });
  await assert.rejects(migrateToFlatPhase(base), /disk full/u);
  _setFlatPhaseMigrationBoundaryForTest(null);
}

const NO_PHASES = { "no .gsd/phases": "" };
const filesOfPhases = (base: string) => existsSync(join(base, ".gsd/phases")) ? fileBytes(join(base, ".gsd/phases")) : NO_PHASES;
const recordOf = (base: string) => join(base, ".gsd-backups/move.json");
const encoded = (text: string) => Buffer.from(text).toString("base64");

function assertBothFolders(base: string, before: ReturnType<typeof putBothFolders>): void {
  assert.deepEqual(fileBytes(join(base, ".gsd/milestones")), before.milestones);
  assert.deepEqual(filesOfPhases(base), before.phases);
  assert.equal(existsSync(join(base, ".gsd/milestones.migrating")), false);
  assert.equal(existsSync(recordOf(base)), false, "the roll-back is finished");
}

/** The copies in .gsd-backups that hold exactly these files. */
const copiesOf = (base: string, files: Record<string, string>): string[] => readdirSync(join(base, ".gsd-backups"))
  .filter((name) => !name.startsWith("move.json") && JSON.stringify(fileBytes(join(base, ".gsd-backups", name))) === JSON.stringify(files));

test("plan move keeps the directory identity in both directions without copying files", async (t) => {
  const base = makeProject(t);
  put(base, ".gsd/milestones/M001/note.md");
  const old = join(base, ".gsd/milestones");
  const aside = join(base, ".gsd/milestones.migrating");
  const identity = (path: string) => statSync(path, { bigint: true }).ino;
  const original = identity(old);
  const moved: bigint[] = [];
  let copies = 0;
  t.after(() => _setProjectionCopyBoundaryForTest(null));
  _setProjectionCopyBoundaryForTest(() => { copies++; });
  _setFlatPhaseMigrationBoundaryForTest((stage, path) => {
    if (stage === "after-move") moved.push(identity(path === old ? aside : old));
    if (stage === "before-remove" && path === join(base, ".gsd/phases")) throw new Error("disk full");
  });

  await assert.rejects(migrateToFlatPhase(base), /disk full/u);
  assert.deepEqual({ moved, copies }, { moved: [original, original], copies: 0 });
});

for (const [file, reason] of [
  ["gsd.db.maintenance.json", /gsd-db: Database writes are fenced while maintenance intent exists/u],
  ["gsd.db.projection.lock", /gsd-db: Projection mutation claim is invalid/u],
] as const) {
  test("plan move reports the write lock error from " + file, async (t) => {
    const base = makeProject(t);
    put(base, ".gsd/milestones/M001/note.md");
    _setFlatPhaseMigrationBoundaryForTest((stage) => {
      if (stage === "before-move") writeFileSync(join(base, ".gsd", file), "{}");
    });

    await assert.rejects(migrateToFlatPhase(base), (error: Error) => {
      assert.match(error.message, reason);
      assert.doesNotMatch(error.message, /Close programs/u);
      return true;
    });
  });
}

test("plan move leaves a busy Windows folder alone and retries after close", { skip: process.platform !== "win32" }, async (t) => {
  // Repeating both paths in the 500-character startup message would hide the system error.
  const base = makeProject(t, { folder: "plans-".repeat(16) });
  const old = join(base, ".gsd/milestones");
  const note = ".gsd/milestones/M001/note.md";
  put(base, note);
  const before = fileBytes(old);
  const fd = openSync(join(base, note), "r");
  let held = true;
  t.after(() => { if (held) closeSync(fd); });
  await assert.rejects(migrateToFlatPhase(base),
    /Close programs that use \.gsd\/milestones and start GSD again\. The plan files were not changed\. \[.+\(os error \d+\)\)?\]/u);
  assert.deepEqual(fileBytes(old), before);
  assert.equal(existsSync(join(base, ".gsd/milestones.migrating")), false);
  const journal = join(base, ".gsd/migration/projection-mutations");
  assert.deepEqual(existsSync(journal) ? readdirSync(journal) : [], []);

  closeSync(fd);
  held = false;
  await migrateToFlatPhase(base);
  assert.equal(needsFlatPhaseMigration(base), false);
  assert.equal(copiesOf(base, before).length, 1);
});

test("plan move keeps the complete staged folder on an error just after the move", async (t) => {
  const base = makeProject(t);
  const before = putBothFolders(base);
  _setFlatPhaseMigrationBoundaryForTest((stage) => {
    if (stage === "after-move") throw new Error("after the move");
  });
  await assert.rejects(migrateToFlatPhase(base), /after the move/u);
  assert.equal(existsSync(join(base, ".gsd/milestones")), false);
  assert.deepEqual(fileBytes(join(base, ".gsd/milestones.migrating")), before.milestones);
  assert.ok(existsSync(recordOf(base)));

  _setFlatPhaseMigrationBoundaryForTest(null);
  await migrateToFlatPhase(base);
  assert.equal(needsFlatPhaseMigration(base), false);
  assert.equal(copiesOf(base, before.phases).length, 1);
});

function keptEdits(base: string): string {
  const folders = readdirSync(join(base, ".gsd")).filter(name => name.startsWith("plan-edits-"));
  assert.equal(folders.length, 1);
  assert.equal(peekLogs().filter(({ message }) => message.includes(folders[0]!)).length, 1);
  return join(base, ".gsd", folders[0]!);
}

for (const run of ["first start", "resumed start"] as const) {
  test(`plan move keeps changed and new files with the same name on a ${run}`, async (t) => {
    const base = makeProject(t);
    put(base, ".gsd/milestones/M001/note.md", "before");
    put(base, ".gsd/milestones/M001/other/note.md", "other");
    const before = fileBytes(join(base, ".gsd/milestones"));
    const staged = join(base, ".gsd/milestones.migrating");
    if (run === "resumed start") stopMove(base, ["after-move", "milestones"]);
    _setFlatPhaseMigrationBoundaryForTest((stage, path) => {
      if (stage !== "before-remove" || path !== staged) return;
      put(staged, "M001/note.md", "edited");
      put(staged, "M001/new/note.md", "other");
    });

    await migrateToFlatPhase(base);

    assert.equal(copiesOf(base, before).length, 1);
    assert.equal(existsSync(staged), false);
    const kept = keptEdits(base);
    assert.equal(readFileSync(join(kept, "M001/note.md"), "utf8"), "edited");
    assert.equal(readFileSync(join(kept, "M001/new/note.md"), "utf8"), "other");
    assert.equal(readFileSync(join(kept, "M001/other/note.md"), "utf8"), "other");
  });
}

test("plan move keeps an edit to an earlier staging folder before reusing its name", async (t) => {
  const base = makeProject(t);
  const staged = join(base, ".gsd/milestones.migrating");
  put(base, ".gsd/milestones/M001/note.md", "before");
  put(staged, "M001/note.md", "before");
  _setFlatPhaseMigrationBoundaryForTest((stage, path) => {
    if (stage !== "before-remove" || path !== staged) return;
    _setFlatPhaseMigrationBoundaryForTest(null);
    put(staged, "M001/note.md", "edited");
  });
  await migrateToFlatPhase(base);
  assert.equal(readFileSync(join(keptEdits(base), "M001/note.md"), "utf8"), "edited");
  assert.equal(copiesOf(base, { "M001/note.md": encoded("before") }).length, 1);
});

test("plan move keeps a write through a handle opened before the rename", { skip: process.platform === "win32" }, async (t) => {
  const base = makeProject(t);
  const note = ".gsd/milestones/M001/note.md";
  put(base, note, "before");
  const fd = openSync(join(base, note), "a");
  _setFlatPhaseMigrationBoundaryForTest((stage) => {
    if (stage !== "after-move") return;
    writeFileSync(fd, " and after");
    fsyncSync(fd);
  });
  try {
    await migrateToFlatPhase(base);
  } finally {
    closeSync(fd);
  }
  assert.equal(readFileSync(join(keptEdits(base), "M001/note.md"), "utf8"), "before and after");
  assert.equal(copiesOf(base, { "M001/note.md": encoded("before") }).length, 1);
});

test("plan move keeps both versions when the old folder reappears during rollback", async (t) => {
  const base = makeProject(t);
  const before = putBothFolders(base);
  _setFlatPhaseMigrationBoundaryForTest((stage, path) => {
    if (stage !== "after-remove" || path !== join(base, ".gsd/phases")) return;
    put(base, ".gsd/milestones.migrating/M001/note.md", "edited");
    put(base, ".gsd/milestones/M001/note.md", "recreated");
    throw new Error("interrupted");
  });
  await assert.rejects(migrateToFlatPhase(base), /interrupted/u);
  assert.equal(readFileSync(join(base, ".gsd/milestones/M001/note.md"), "utf8"), "edited");
  assert.equal(readFileSync(join(keptEdits(base), "M001/note.md"), "utf8"), "recreated");
  assert.equal(copiesOf(base, before.milestones).length, 1);
});

test("plan move leaves the staging folder and gives retry instructions when keeping edits fails", async (t) => {
  const base = makeProject(t);
  put(base, ".gsd/milestones/M001/note.md");
  const staged = join(base, ".gsd/milestones.migrating");
  t.after(() => _setManagedProjectionRootBoundaryForTest(null));
  _setFlatPhaseMigrationBoundaryForTest((stage, path) => {
    if (stage !== "before-remove" || path !== staged) return;
    put(staged, "M001/note.md", "edited");
    _setManagedProjectionRootBoundaryForTest(() => {
      _setManagedProjectionRootBoundaryForTest(null);
      throw new Error("cannot move aside");
    });
  });
  await assert.rejects(migrateToFlatPhase(base), /milestones\.migrating.*start GSD again/u);
  assert.equal(readFileSync(join(staged, "M001/note.md"), "utf8"), "edited");
  assert.ok(existsSync(recordOf(base)));
});

test("plan move keeps the old folder in a worktree without its own database", async (t) => {
  const base = makeProject(t);
  const worktree = join(base, ".gsd-worktrees/topic");
  for (const args of [["init"], ["-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-m", "init"],
    ["worktree", "add", "-b", "topic", worktree]]) {
    const git = spawnSync("git", args, { cwd: base, encoding: "utf8", timeout: 10_000 });
    assert.equal(git.status, 0, git.stderr);
  }
  put(worktree, ".gsd/milestones/M001/note.md");
  const old = join(worktree, ".gsd/milestones");
  const before = fileBytes(old);
  assert.equal(existsSync(join(worktree, ".gsd/gsd.db")), false);

  await assert.rejects(migrateToFlatPhase(worktree), /later authority appeared during orphan cleanup/u);
  assert.deepEqual(fileBytes(old), before);
});

for (const [name, stops] of [
  ["after the old folder is aside", [["after-move", "milestones"]]],
  ["before phases/ goes", [["before-remove", "phases"]]],
  ["after phases/ is gone", [["after-remove", "phases"]]],
  ["during the render", [["render", "phases"]]],
  ["after the render", [["before-remove", "milestones.migrating"]]],
  ["in the roll-back, before phases/ goes", [["before-remove", "phases", true]]],
  ["in the roll-back, before the old folder is back", [["before-move", "milestones.migrating", true]]],
  ["in the roll-back, after the old folder is back", [["after-move", "milestones.migrating", true]]],
  ["twice", [["after-remove", "phases"], ["render", "phases"]]],
  ["in the roll-back and then after phases/ is gone", [["before-move", "milestones.migrating", true], ["after-remove", "phases"]]],
  ["before its record is written", [["before", "written"]]],
  ["after its record is written", [["after", "written"]]],
  ["in the roll-back, before its record goes", [["before", "removed", true]]],
  ["in the roll-back, after its record is gone", [["after", "removed", true]]],
] as ReadonlyArray<readonly [string, readonly Stop[]]>) {
  test(`a move that was stopped ${name} brings back both old folders when the next start fails`, async (t) => {
    const base = makeProject(t);
    const before = putBothFolders(base);
    for (const stop of stops) stopMove(base, stop);

    await startAndRollBack(base);

    assertBothFolders(base, before);
    await migrateToFlatPhase(base);
    assert.equal(needsFlatPhaseMigration(base), false);
    assert.equal(existsSync(recordOf(base)), false, "the move is finished");
    assert.notDeepEqual(copiesOf(base, before.milestones), []);
    assert.notDeepEqual(copiesOf(base, before.phases), []);
  });
}

for (const [name, place] of [
  ["aside", (base) => renameSync(join(base, ".gsd/milestones"), join(base, ".gsd/milestones.migrating"))],
  ["back", () => {}],
] as Array<[string, (base: string) => void]>) {
  test(`the copy of phases/ that an older version kept inside its backup comes back, with the old folder ${name}`, async (t) => {
    const base = makeProject(t);
    const before = putBothFolders(base);
    const older = join(base, ".gsd-backups/migrate-1700000000000");
    cpSync(join(base, ".gsd/milestones"), older, { recursive: true });
    renameSync(join(base, ".gsd/phases"), join(older, "__phases"));
    place(base);
    const saved = fileBytes(older);

    await startAndRollBack(base);

    assertBothFolders(base, before);
    assert.deepEqual(fileBytes(older), saved, "an older backup stays as it is");
  });
}

/** The stopped move was about to remove the folder that it had moved aside. The next start finishes that, so only the backup is left. */
function leavePendingRemoval(migrating: string): void {
  const mutation = beginManagedProjectionMutation(migrating, "remove-tree", null, null)!;
  const journal = JSON.parse(readFileSync(mutation.journalPath, "utf8"));
  journal.placeholderIdentity = mutation.handle.prepareDirectoryPlaceholder(mutation.quarantinePath!);
  journal.exchangeGuardIdentity = mutation.handle.prepareDirectoryPlaceholder(mutation.exchangeGuardPath);
  writeFileSync(mutation.journalPath, JSON.stringify(journal));
  mutation.handle.close();
}

test("a backup of an older version that has to bring back the old folder does not put its copy of phases/ into it", async (t) => {
  const base = makeProject(t);
  const before = putBothFolders(base);
  const older = join(base, ".gsd-backups/migrate-1700000000000");
  cpSync(join(base, ".gsd/milestones"), older, { recursive: true });
  renameSync(join(base, ".gsd/phases"), join(older, "__phases"));
  const migrating = join(base, ".gsd/milestones.migrating");
  renameSync(join(base, ".gsd/milestones"), migrating);
  leavePendingRemoval(migrating);

  await startAndRollBack(base);

  assertBothFolders(base, before);
});

test("an older backup whose copy of phases/ cannot be read does not stop the move", async (t) => {
  const base = makeProject(t);
  const before = putBothFolders(base);
  const older = join(base, ".gsd-backups/migrate-1700000000000");
  cpSync(join(base, ".gsd/milestones"), older, { recursive: true });
  mkdirSync(join(older, "__phases"));
  symlinkSync(join(base, ".gsd/phases"), join(older, "__phases/linked"), DIRECTORY_SYMLINK_TYPE);

  await startAndRollBack(base);

  assertBothFolders(base, before);
  await migrateToFlatPhase(base);
  assert.equal(copiesOf(base, before.phases).length, 1);
});

test("the rescue repairs a project that is stuck after a stopped move, and keeps its backups", async (t) => {
  const base = makeProject(t);
  const before = putBothFolders(base);
  stopMove(base, ["after-remove", "phases"]);
  put(base, ".gsd/milestones/M001/note.md", "another text\n");
  await assert.rejects(migrateToFlatPhase(base), /both exist and are not the same/u);
  let text = "";
  const ctx = { ui: { notify: (message: string) => { text = message; } } };

  assert.equal(await handleDoctorRescue(ctx, base, ""), false);
  assert.equal(await handleDoctorRescue(ctx, base, /--consent=\S+/u.exec(text)?.[0] ?? ""), true, text);

  assert.equal(needsFlatPhaseMigration(base), false);
  assert.equal(copiesOf(base, before.milestones).length, 1);
  assert.equal(copiesOf(base, before.phases).length, 1);
});

for (const [name, path, text] of [
  ["has fewer files", "loose.md", "also only in phases\n"],
  ["has a cut file", "01-foundation/mine.md", "only "],
] as const) test(`an unfinished copy of phases/ from an older version, which ${name}, does not replace the complete folder`, async (t) => {
  const base = makeProject(t);
  const before = putBothFolders(base);
  const older = join(base, ".gsd-backups/migrate-1700000000000");
  cpSync(join(base, ".gsd/milestones"), older, { recursive: true });
  put(older, `__phases/${path}`, text);
  renameSync(join(base, ".gsd/milestones"), join(base, ".gsd/milestones.migrating"));

  await startAndRollBack(base);

  assertBothFolders(base, before);
});

test("a file with a named stream does not hide the first backup from the next start", { skip: process.platform !== "win32" }, async (t) => {
  const base = makeProject(t);
  const before = putBothFolders(base);
  writeFileSync(join(base, ".gsd/milestones/M001/note.md:Zone.Identifier"), "[ZoneTransfer]");
  stopMove(base, ["after-remove", "phases"]);

  await startAndRollBack(base);

  assertBothFolders(base, before);
});

test("two old folders with the same files both come back when the move fails", async (t) => {
  const base = makeProject(t);
  put(base, ".gsd/milestones/M001/note.md", "same\n");
  put(base, ".gsd/phases/M001/note.md", "same\n");
  const files = fileBytes(join(base, ".gsd/milestones"));

  await startAndRollBack(base);

  assertBothFolders(base, { milestones: files, phases: files });
});

test("a file that somebody adds to phases/ after a stop is in a copy", async (t) => {
  const base = makeProject(t);
  const before = putBothFolders(base);
  stopMove(base, ["after-remove", "phases"]);
  put(base, ".gsd/phases/late.md", "added later\n");

  await startAndRollBack(base);

  assertBothFolders(base, before);
  assert.equal(copiesOf(base, { "late.md": Buffer.from("added later\n").toString("base64") }).length, 1);
});

test("a file that somebody adds to the old folder after a stop comes back with both folders", async (t) => {
  const base = makeProject(t);
  const before = putBothFolders(base);
  stopMove(base, ["after-remove", "phases"]);
  put(base, ".gsd/milestones.migrating/M001/late.md", "added later\n");

  await startAndRollBack(base);

  assertBothFolders(base, { ...before, milestones: { "M001/late.md": encoded("added later\n"), ...before.milestones } });
});

test("a named stream and a stop while the old folder is moved do not hide the first backup", { skip: process.platform !== "win32" }, async (t) => {
  const base = makeProject(t);
  const before = putBothFolders(base);
  writeFileSync(join(base, ".gsd/milestones/M001/note.md:Zone.Identifier"), "[ZoneTransfer]");
  stopMove(base, ["before-move", "milestones"]);
  put(base, ".gsd/milestones.migrating/M001/note.md", "of the old folder\n"); // Copied, without the stream.
  stopMove(base, ["after-remove", "phases"]);

  await startAndRollBack(base);

  assertBothFolders(base, before);
});

test("the name of a backup does not decide: a clock that was set back keeps the newer phases/", async (t) => {
  const base = makeProject(t);
  const before = putBothFolders(base);
  const later = join(base, ".gsd-backups/migrate-2000000000000");
  cpSync(join(base, ".gsd/milestones"), later, { recursive: true });
  put(`${later}-phases`, "01-foundation/mine.md", "an older text\n");
  stopMove(base, ["after-move", "milestones"]);

  await startAndRollBack(base);

  assertBothFolders(base, before);
});

test("a phases/ that somebody deleted after a finished move does not come back", async (t) => {
  const base = makeProject(t);
  const { milestones } = putBothFolders(base);
  await migrateToFlatPhase(base);
  rmSync(join(base, ".gsd/phases"), { recursive: true });
  put(base, ".gsd/milestones/M001/note.md", "of the old folder\n");

  await startAndRollBack(base);

  assertBothFolders(base, { milestones, phases: NO_PHASES });
});

/** An unfinished write of GSD into phases/. The next start finishes it after the backup. */
const leavePendingWrite = (base: string) => beginManagedProjectionMutation(join(base, ".gsd/phases/pending.md"), "write", "new text\n", "utf8")!.handle.close();

for (const withPhases of [true, false]) {
  const name = withPhases ? "with" : "without";

  test(`a move of a project ${name} phases/ that was stopped during the render leaves no half-written phases/`, async (t) => {
    const base = makeProject(t);
    const before = putBothFolders(base);
    if (!withPhases) rmSync(join(base, ".gsd/phases"), { recursive: true });
    stopMove(base, ["render", "phases"]);
    leavePendingWrite(base);

    await startAndRollBack(base);

    assertBothFolders(base, withPhases ? before : { ...before, phases: NO_PHASES });
  });

  for (const stop of [["before", "changed"], ["after", "changed"], ["after-remove", "phases"]] as const) {
    test(`a write that the start finishes in a project ${name} phases/ comes back after a stop ${stop.join(" ")}`, async (t) => {
      const base = makeProject(t);
      const before = putBothFolders(base);
      if (!withPhases) rmSync(join(base, ".gsd/phases"), { recursive: true });
      leavePendingWrite(base);
      stopMove(base, stop);

      await startAndRollBack(base);

      assertBothFolders(base, { ...before, phases: { ...(withPhases ? before.phases : {}), "pending.md": encoded("new text\n") } });
    });
  }
}

/** A stopped move as this version leaves it, with another phases/ on disk than in the copy. */
function putStoppedMove(base: string, record: string | null) {
  const before = putBothFolders(base);
  cpSync(join(base, ".gsd/milestones"), join(base, ".gsd-backups/migrate-1700000000000"), { recursive: true });
  renameSync(join(base, ".gsd/milestones"), join(base, ".gsd/milestones.migrating"));
  renameSync(join(base, ".gsd/phases"), join(base, ".gsd-backups/migrate-1700000000000-2"));
  put(base, ".gsd/phases/other.md", "on disk\n");
  put(base, "outside/M001/note.md", "not a copy\n");
  if (record !== null) writeFileSync(recordOf(base), record);
  return before;
}

for (const [name, phases] of [["the copy", "migrate-1700000000000-2"], ["none", null]] as const) {
  test(`a resumed move brings back what the record names for phases/: ${name}`, async (t) => {
    const base = makeProject(t);
    const before = putStoppedMove(base, JSON.stringify({ version: 1, old: "migrate-1700000000000", phases }));

    await startAndRollBack(base);

    assertBothFolders(base, phases ? before : { ...before, phases: NO_PHASES });
    assert.equal(copiesOf(base, { "other.md": encoded("on disk\n") }).length, 1, "what was on disk is in a copy");
  });
}

test("an empty phases/ after a stop gets no copy", async (t) => {
  const base = makeProject(t);
  const before = putStoppedMove(base, JSON.stringify({ version: 1, old: "migrate-1700000000000", phases: "migrate-1700000000000-2" }));
  rmSync(join(base, ".gsd/phases/other.md"));

  await startAndRollBack(base);

  assertBothFolders(base, before);
  assert.deepEqual(readdirSync(join(base, ".gsd-backups")), ["migrate-1700000000000", "migrate-1700000000000-2"]);
});

const good = { version: 1, old: "migrate-1700000000000", phases: "migrate-1700000000000-2" };
for (const [name, record] of [
  ["that is missing", null],
  ["that is empty", ""],
  ["that is cut", JSON.stringify(good).slice(0, -9)],
  ["that is no object", "null"],
  ["of another version", JSON.stringify({ ...good, version: 2 })],
  ["with a field that GSD does not write", JSON.stringify({ ...good, more: 1 })],
  ["with a path as the name of a copy", JSON.stringify({ ...good, phases: "../outside" })],
  ["with a path below a copy", JSON.stringify({ ...good, phases: "migrate-1700000000000-2/01-foundation" })],
  ["whose old folder is a path", JSON.stringify({ ...good, old: "../outside", phases: null })],
  ["whose copy of phases/ is gone", JSON.stringify({ ...good, phases: "migrate-1700000000000-3" })],
  ["whose copy of the old folder is gone", JSON.stringify({ ...good, old: "migrate-1700000000001", phases: null })],
] as const) {
  test(`with a record ${name}, phases/ on disk is what a roll-back brings back`, async (t) => {
    const base = makeProject(t);
    const before = putStoppedMove(base, record);
    const outside = fileBytes(join(base, "outside"));

    await startAndRollBack(base);

    assertBothFolders(base, { ...before, phases: { "other.md": encoded("on disk\n") } });
    assert.equal(copiesOf(base, before.phases).length, 1, "every earlier copy stays");
    assert.deepEqual(fileBytes(join(base, "outside")), outside);
  });
}

test("a record counts only while the old folder is aside", async (t) => {
  const base = makeProject(t);
  const before = putStoppedMove(base, JSON.stringify({ ...good, phases: null }));
  renameSync(join(base, ".gsd/milestones.migrating"), join(base, ".gsd/milestones"));

  await startAndRollBack(base);

  assertBothFolders(base, { ...before, phases: { "other.md": encoded("on disk\n") } });
});

for (const stage of ["before", "after"]) {
  test(`a finished move that was stopped ${stage} its record goes is finished, and the record does not count later`, async (t) => {
    const base = makeProject(t);
    const { milestones } = putBothFolders(base);
    stopMove(base, [stage, "removed"]);
    assert.equal(existsSync(recordOf(base)), stage === "before");
    assert.equal(needsFlatPhaseMigration(base), false);
    const phases = filesOfPhases(base);
    assert.ok(Object.keys(phases).some((file) => file.endsWith("ROADMAP.md")));
    put(base, ".gsd/milestones/M001/note.md", "of the old folder\n");

    await startAndRollBack(base);

    assertBothFolders(base, { milestones, phases });
  });
}

test("when the record cannot be written, nothing is moved", async (t) => {
  const base = makeProject(t);
  const before = putBothFolders(base);
  put(recordOf(base), "mine.txt");

  await assert.rejects(migrateToFlatPhase(base), /move\.json/u);

  assert.deepEqual(fileBytes(join(base, ".gsd/milestones")), before.milestones);
  assert.deepEqual(filesOfPhases(base), before.phases);
  assert.equal(existsSync(join(recordOf(base), "mine.txt")), true);
});

test("the old folder comes back from its backup also when phases/ cannot be written back", async (t) => {
  const base = makeProject(t);
  const before = putBothFolders(base);
  renameSync(join(base, ".gsd/milestones"), join(base, ".gsd/milestones.migrating"));
  leavePendingRemoval(join(base, ".gsd/milestones.migrating"));
  t.after(() => _setProjectionCopyBoundaryForTest(null));
  _setFlatPhaseMigrationBoundaryForTest((stage, path) => {
    if (stage !== "after-remove" || path !== join(base, ".gsd/phases")) return;
    _setProjectionCopyBoundaryForTest(() => {
      _setProjectionCopyBoundaryForTest(null);
      throw new Error("no space left");
    });
    throw new Error("disk full");
  });

  await assert.rejects(migrateToFlatPhase(base), /disk full/u);

  assert.deepEqual(fileBytes(join(base, ".gsd/milestones")), before.milestones);
  assert.equal(copiesOf(base, before.phases).length, 1);
});

test("when phases/ cannot be written back, the next start does it", async (t) => {
  const base = makeProject(t);
  const before = putBothFolders(base);
  t.after(() => _setProjectionCopyBoundaryForTest(null));
  _setFlatPhaseMigrationBoundaryForTest((stage, path) => {
    if (stage !== "after-remove" || path !== join(base, ".gsd/phases")) return;
    _setProjectionCopyBoundaryForTest(() => { throw new Error("no space left"); });
    throw new Error("disk full");
  });
  _resetLogs();

  await assert.rejects(migrateToFlatPhase(base), /disk full/u);

  _setProjectionCopyBoundaryForTest(null);
  _setFlatPhaseMigrationBoundaryForTest(null);
  assert.equal(copiesOf(base, before.milestones).length, 1);
  const [copy] = copiesOf(base, before.phases);
  assert.ok(peekLogs().some(({ message }) => message.includes(join(base, ".gsd-backups", copy!)) && message.includes("no space left")), "the warning names the copy");
  assert.equal(existsSync(join(base, ".gsd/milestones")), false);
  assert.equal(layoutStuckReason(base), null);
  let text = "";
  assert.equal(await handleDoctorRescue({ ui: { notify: (message: string) => { text = message; } } }, base, ""), false);
  assert.match(text, /did not finish the move of the plan files.*disk full/u);

  await startAndRollBack(base);
  assertBothFolders(base, before);
  await migrateToFlatPhase(base);
  assert.equal(needsFlatPhaseMigration(base), false);
});

for (const [name, tree, path] of [
  ["in a milestone", "milestones", "M001/linked"],
  ["at M001/slices", "milestones", "M001/slices"],
  ["in the folder of a stopped move", "milestones.migrating", "M001/linked"],
  ["in phases/", "phases", "01-foundation/linked"],
  ["at phases/", "phases", ""],
] as const) {
  test(`a link ${name} stops the move before anything is copied`, async (t) => {
    const base = makeProject(t);
    const target = mkdtempSync(join(tmpdir(), "gsd-mig-target-"));
    tmpDirs.push(target);
    put(target, "note.md", "# note\n");
    put(base, `.gsd/${tree === "phases" ? "milestones" : tree}/M001/note.md`, "# note\n");
    const link = join(base, ".gsd", tree, path);
    mkdirSync(join(link, ".."), { recursive: true });
    symlinkSync(target, link, DIRECTORY_SYMLINK_TYPE);
    // GSD's own notes of the stop are no plan files.
    const planFiles = () => Object.entries(fileBytes(join(base, ".gsd"))).filter(([file]) => !file.startsWith("audit/"));
    const before = planFiles();

    const stopped = await migrateToFlatPhase(base).then(() => null, (error: Error) => error);

    assert.ok(stopped?.message.includes(`${link} is a link`), String(stopped));
    assert.equal(existsSync(join(base, ".gsd-backups")), false);
    assert.deepEqual(planFiles(), before);
    unlinkSync(link);
    await migrateToFlatPhase(base);
    assert.equal(needsFlatPhaseMigration(base), false);
  });
}
