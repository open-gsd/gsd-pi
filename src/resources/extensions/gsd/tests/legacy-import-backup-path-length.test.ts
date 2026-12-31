// Project/App: gsd-pi
// File Purpose: The safety backup of an import works up to the longest path that SQLite can open, and is refused above it before anything changes.

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { describe, test, type TestContext } from "node:test";

import { formatLegacyImportError, handleRecover } from "../commands-maintenance.ts";
import type { DbAdapter } from "../db-adapter.ts";
import { applyVerifiedMigrationApplication } from "../db-workspace.ts";
import { _getAdapter, closeDatabase, openDatabase } from "../gsd-db.ts";
import {
  _createLegacyImportBackupSnapshotForTest,
  createLegacyImportBackupSnapshot,
  LegacyImportBackupError,
  prepareLegacyImportBackup,
  prepareLegacyImportBackupPreflight,
  verifyLegacyImportBackupArtifact,
} from "../legacy-import-backup.ts";
import { captureCurrentLegacyImportBaseSnapshot } from "../legacy-import-preview-base.ts";
import { createLegacyImportPreview } from "../legacy-import-preview.ts";
import type { LegacyImportSourceRoot } from "../legacy-import-preview-source.ts";
import { handleMigrate } from "../migrate/command.ts";
import { executeMigrationWrite, previewMigrationWrite } from "../migrate/execution.ts";
import { createMigrationPlan } from "../migrate/plan.ts";
import { _clearGsdRootCache } from "../paths.ts";
import { processStartIdentity } from "../process-start-identity.ts";
import { approvedProject } from "./helpers/approved-project.ts";

// The real limit of the system that runs the test: SQLite needs 8 more for "-journal".
const SQLITE_PATH_LIMIT = process.platform === "win32" ? 251 : 504;
const RECOVER_LABEL = "pre-recover";
const MIGRATE_LABEL = "pre-migrate-import";
const LONGEST_LABEL = "l".repeat(64);
/** "/" + label + "-" + 64 hex digits + ".sqlite" */
const PUBLISHED_NAME_LENGTH = 73;
/** "/.gsd/backups" */
const BACKUP_FOLDER_LENGTH = 13;

function pathLength(path: string): number {
  return process.platform === "win32" ? path.length : Buffer.byteLength(path);
}

function longestProjectPath(label: string): number {
  return SQLITE_PATH_LIMIT - BACKUP_FOLDER_LENGTH - PUBLISHED_NAME_LENGTH - label.length;
}

/** A new folder whose real path has exactly this length. */
function folderOfLength(t: TestContext, length: number): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "gsd-path-")));
  t.after(() => {
    closeDatabase();
    rmSync(root, { recursive: true, force: true });
  });
  assert.ok(pathLength(root) + 2 <= length, `the temporary folder is too long for this test: ${root}`);
  let folder = root;
  while (pathLength(folder) < length) {
    let name = Math.min(100, length - pathLength(folder) - 1);
    // One character left has no room for a separator and a name.
    if (length - pathLength(folder) - 1 - name === 1) name -= 1;
    folder = join(folder, "d".repeat(name));
  }
  mkdirSync(folder, { recursive: true });
  assert.equal(pathLength(folder), length);
  return folder;
}

function backupFixture(t: TestContext, destinationDirectory: string, label: string) {
  const workspace = realpathSync(mkdtempSync(join(tmpdir(), "gsd-path-db-")));
  t.after(() => {
    closeDatabase();
    rmSync(workspace, { recursive: true, force: true });
  });
  const sourceRoot = join(workspace, "legacy", ".gsd");
  mkdirSync(sourceRoot, { recursive: true });
  writeFileSync(join(sourceRoot, "STATE.md"), "# State\n\nApproved legacy narrative.\n");
  assert.equal(openDatabase(join(workspace, "canonical.sqlite")), true);
  const roots: readonly LegacyImportSourceRoot[] = [{
    id: "legacy-project-gsd",
    kind: "project",
    physical_path: sourceRoot,
    logical_path: ".gsd",
    presence: "required",
  }];
  const base = captureCurrentLegacyImportBaseSnapshot();
  return {
    preview: createLegacyImportPreview({ roots }),
    base,
    roots,
    destination_directory: destinationDirectory,
    label,
  };
}

function tooLong(error: unknown): error is LegacyImportBackupError {
  return error instanceof LegacyImportBackupError
    && error.code === "LEGACY_IMPORT_BACKUP_DESTINATION_PATH_TOO_LONG"
    && error.stage === "destination"
    && !error.retryable;
}

function tree(folder: string): string[] {
  return readdirSync(folder, { recursive: true, encoding: "utf8" }).sort();
}

function makeCtx() {
  const notes: Array<{ message: string; kind: string }> = [];
  const ctx = {
    hasUI: false,
    ui: { notify: (message: string, kind: string) => { notes.push({ message, kind }); } },
  } as unknown as Parameters<typeof handleMigrate>[1];
  return { ctx, notes, last: () => notes.at(-1)?.message ?? "" };
}

const pi = {} as Parameters<typeof handleMigrate>[2];

function writeRecoverSource(project: string): void {
  const milestone = join(project, ".gsd", "milestones", "M001");
  mkdirSync(milestone, { recursive: true });
  writeFileSync(join(milestone, "M001-ROADMAP.md"), [
    "# M001: Long path",
    "",
    "**Vision:** Recover in a long path.",
    "",
    "## Slices",
    "",
    "- [ ] **S01: Setup** `risk:low` `depends:[]`",
    "  > After this: Setup complete.",
    "",
  ].join("\n"));
}

function writeMigrateSource(project: string): void {
  const phase = join(project, ".planning", "phases", "29-auth-system");
  mkdirSync(phase, { recursive: true });
  writeFileSync(join(project, ".planning", "PROJECT.md"), "# Legacy Project\n\nA project to migrate.\n");
  writeFileSync(
    join(project, ".planning", "ROADMAP.md"),
    "# Project Roadmap\n\n## Phases\n\n- [ ] 29 — Auth System\n",
  );
  writeFileSync(join(phase, "29-01-PLAN.md"), [
    "---",
    'phase: "29-auth-system"',
    'plan: "01"',
    "---",
    "",
    "# 29-01: Implement Auth",
    "",
    "<objective>",
    "Build the authentication system.",
    "</objective>",
    "",
    "<tasks>",
    "<task>Create auth middleware</task>",
    "</tasks>",
    "",
  ].join("\n"));
}

describe("legacy import backup path length", () => {
  for (const label of [RECOVER_LABEL, MIGRATE_LABEL, LONGEST_LABEL]) {
    test(`the published backup is the longest database path for the label ${label.slice(0, 18)}`, (t) => {
      const destination = realpathSync(mkdtempSync(join(tmpdir(), "gsd-path-names-")));
      t.after(() => rmSync(destination, { recursive: true, force: true }));
      const input = backupFixture(t, destination, label);

      const snapshot = createLegacyImportBackupSnapshot(prepareLegacyImportBackupPreflight(input));
      const stagingWithSevenDigitPid = snapshot.staging_path.length - String(process.pid).length + 7;
      const backup = prepareLegacyImportBackup(input);

      assert.equal(stagingWithSevenDigitPid, destination.length + label.length + 60);
      assert.equal(backup.backup_ref.length, destination.length + label.length + PUBLISHED_NAME_LENGTH);
      assert.ok(stagingWithSevenDigitPid < backup.backup_ref.length);
    });
  }

  test("a backup is made and verified at the longest path, and one more character is refused with nothing written", (t) => {
    const longest = SQLITE_PATH_LIMIT - PUBLISHED_NAME_LENGTH - MIGRATE_LABEL.length;
    const input = backupFixture(t, folderOfLength(t, longest), MIGRATE_LABEL);

    const backup = prepareLegacyImportBackup(input);

    assert.equal(pathLength(backup.backup_ref), SQLITE_PATH_LIMIT);
    assert.equal(
      verifyLegacyImportBackupArtifact({ backup, preview: input.preview, base: input.base }).integrity_check,
      "ok",
    );
    assert.deepEqual(readdirSync(input.destination_directory), [basename(backup.backup_ref)]);

    const above = folderOfLength(t, longest + 1);
    assert.throws(() => prepareLegacyImportBackup({ ...input, destination_directory: above }), tooLong);
    assert.deepEqual(readdirSync(above), []);
  });

  test("the limit counts UTF-16 units on Windows and UTF-8 bytes elsewhere, and the refusal says what to do", async () => {
    const { requireLegacyImportBackupPathFits } = await import("../legacy-import-backup.ts");
    const windowsFolder = (length: number) => `C:\\${"é".repeat(length - 3)}`;
    // 251 less "\.gsd\backups" and the published name: the longest Windows project paths.
    for (const [label, longest] of [[RECOVER_LABEL, 154], [MIGRATE_LABEL, 147]] as const) {
      requireLegacyImportBackupPathFits(windowsFolder(longest + BACKUP_FOLDER_LENGTH), label, "win32");
      assert.throws(
        () => requireLegacyImportBackupPathFits(windowsFolder(longest + BACKUP_FOLDER_LENGTH + 5), label, "win32"),
        (error: unknown) => {
          assert.ok(tooLong(error));
          assert.match(error.message, /needs 256 characters and SQLite can open 251\./u);
          assert.match(error.message, /at least 5 characters/u);
          assert.match(error.message, /No database changes were made\./u);
          assert.deepEqual(error.context, { path_length: 256, path_limit: 251 });
          return true;
        },
      );
    }
    const bytes = 504 - PUBLISHED_NAME_LENGTH - RECOVER_LABEL.length;
    requireLegacyImportBackupPathFits(`/${"é".repeat((bytes - 2) / 2)}a`, RECOVER_LABEL, "linux");
    assert.throws(
      () => requireLegacyImportBackupPathFits(`/${"é".repeat(bytes / 2)}`, RECOVER_LABEL, "linux"),
      (error: unknown) => tooLong(error) && /needs 505 bytes and SQLite can open 504\./u.test(error.message),
    );
  });

  test("a backup and a staging folder of an earlier version keep their meaning", (t) => {
    const destination = realpathSync(mkdtempSync(join(tmpdir(), "gsd-path-old-")));
    t.after(() => rmSync(destination, { recursive: true, force: true }));
    const input = backupFixture(t, destination, RECOVER_LABEL);
    const first = prepareLegacyImportBackup(input);
    // The name that every version gives: label, "-", the full backup id.
    assert.equal(basename(first.backup_ref), `${RECOVER_LABEL}-${first.backup_id.slice("sha256:".length)}.sqlite`);
    const file = statSync(first.backup_ref, { bigint: true }).ino;

    const own = processStartIdentity(process.pid)?.slice("sha256:".length);
    assert.ok(own);
    const staging = (identity: string, nonce: string) => {
      const path = join(destination, `.${RECOVER_LABEL}.staging-${process.pid}-${identity}-${nonce}`);
      mkdirSync(path);
      writeFileSync(join(path, "snapshot.sqlite"), "partial");
      return path;
    };
    // Same PID, different start. For a legacy name even a mismatch after
    // the first 16 digits proves that the owner is gone.
    const other = (own[0] === "0" ? "1" : "0") + own.slice(1);
    const samePrefix = own.slice(0, -1) + (own.endsWith("0") ? "1" : "0");
    const kept = [
      staging(own, randomUUID()),
      staging(own.slice(0, 16), "0a1b2c3d"),
      staging(other.slice(0, 16), randomUUID()), // unrecognized hybrid
    ];
    const swept = [staging(samePrefix, randomUUID()), staging(other.slice(0, 16), "0a1b2c3d")];

    const second = prepareLegacyImportBackup(input);

    assert.equal(second.backup_ref, first.backup_ref);
    assert.equal(statSync(first.backup_ref, { bigint: true }).ino, file, "the earlier file is used, not replaced");
    assert.deepEqual(kept.map((path) => existsSync(path)), [true, true, true], "live and unrecognized folders stay");
    assert.deepEqual(swept.map((path) => existsSync(path)), [false, false], "folders of a dead owner go");
  });

  for (const [cause, suffix] of [
    [{ code: "ERR_SQLITE_ERROR", errcode: 13, errstr: "row text" }, "SQLite error 13 (database or disk is full)"],
    [{ code: "ERR_SQLITE_ERROR", errcode: 14 }, "SQLite error 14 (unable to open database file)"],
    [{ code: "EACCES" }, "EACCES"],
    [{ code: "row text" }, "unknown error"],
  ] as const) {
    test(`a failed snapshot reports only the safe cause ${suffix}`, (t) => {
      const destination = realpathSync(mkdtempSync(join(tmpdir(), "gsd-path-cause-")));
      t.after(() => rmSync(destination, { recursive: true, force: true }));
      const input = backupFixture(t, destination, RECOVER_LABEL);
      const preflight = prepareLegacyImportBackupPreflight(input);
      const live = _getAdapter()!;
      const db: DbAdapter = {
        ...live,
        prepare: (sql) => sql !== "VACUUM INTO ?" ? live.prepare(sql) : {
          ...live.prepare(sql),
          run: () => {
            throw Object.assign(new Error("near row text of the project"), cause);
          },
        },
      };

      assert.throws(() => _createLegacyImportBackupSnapshotForTest(preflight, {
        db,
        database_path: preflight.database_path,
        captureBase: () => structuredClone(preflight.current_base),
        isInTransaction: () => false,
      }), (error: unknown) => {
        assert.ok(error instanceof LegacyImportBackupError);
        assert.equal(
          error.message,
          `legacy import backup snapshot creation failed: ${suffix}`,
        );
        assert.doesNotMatch(formatLegacyImportError(error), /row text/u);
        return true;
      });
      assert.deepEqual(readdirSync(destination), []);
    });
  }
});

describe("gsd recover and gsd migrate in a long project path", () => {
  test("gsd recover imports at the longest project path", async (t) => {
    const project = folderOfLength(t, longestProjectPath(RECOVER_LABEL));
    writeRecoverSource(project);
    assert.equal(openDatabase(join(project, ".gsd", "gsd.db")), true);
    const first = makeCtx();
    await handleRecover(first.ctx, project);
    const approval = /--preview=sha256:[0-9a-f]{64}/u.exec(first.last())?.[0];
    assert.ok(approval, first.last());

    const second = makeCtx();
    await handleRecover(second.ctx, project, approval);

    assert.match(second.last(), /Verified backup: /u, second.last());
    assert.equal(_getAdapter()!.prepare("SELECT COUNT(*) AS count FROM milestones").get()?.["count"], 1);
  });

  test("gsd recover refuses a longer project path before the Preview and changes nothing", async (t) => {
    const project = folderOfLength(t, longestProjectPath(RECOVER_LABEL) + 1);
    writeRecoverSource(project);
    assert.equal(openDatabase(join(project, ".gsd", "gsd.db")), true);
    const before = tree(project);

    const { ctx, notes, last } = makeCtx();
    await handleRecover(ctx, project);

    assert.equal(notes.length, 1);
    assert.equal(notes[0]?.kind, "error");
    assert.match(last(), /gsd recover failed: the path of the safety backup is too long/u);
    assert.match(last(), /at least 1 (?:character|byte)/u);
    assert.deepEqual(tree(project), before);
    assert.equal(_getAdapter()!.prepare("SELECT COUNT(*) AS count FROM milestones").get()?.["count"], 0);
  });

  test("recover refuses before it creates or parks a missing database", async (t) => {
    const project = folderOfLength(t, longestProjectPath(RECOVER_LABEL) + 1);
    writeRecoverSource(project);
    const before = tree(project);
    const { ctx, last } = makeCtx();
    await handleRecover(ctx, project);
    assert.deepEqual(tree(project), before);
    assert.match(last(), /path of the safety backup is too long/u);
  });

  test("headless recovery leaves a missing database untouched", async (t) => {
    const project = folderOfLength(t, longestProjectPath(RECOVER_LABEL) + 1);
    writeRecoverSource(project);
    const before = tree(project);
    const previousAgentDir = process.env.GSD_AGENT_DIR;
    process.env.GSD_AGENT_DIR = join(project, "empty-agent");
    t.after(() => {
      if (previousAgentDir === undefined) delete process.env.GSD_AGENT_DIR;
      else process.env.GSD_AGENT_DIR = previousAgentDir;
    });
    const { handleRecover: recover } = await import("../../../../headless-recover.ts");
    const output: string[] = [];
    t.mock.method(process.stderr, "write", (chunk: string) => { output.push(String(chunk)); return true; });
    assert.equal((await recover(project)).exitCode, 1);
    assert.deepEqual(tree(project), before);
    assert.match(output.join(""), /path of the safety backup is too long/u);
  });

  test("recover measures the backup directory of a linked .gsd before opening a closed database", async (t) => {
    const project = realpathSync(mkdtempSync(join(tmpdir(), "gsd-link-")));
    t.after(() => rmSync(project, { recursive: true, force: true }));
    const target = folderOfLength(t, SQLITE_PATH_LIMIT - PUBLISHED_NAME_LENGTH - RECOVER_LABEL.length - "/backups".length + 1);
    symlinkSync(target, join(project, ".gsd"), "junction");
    approvedProject(project);
    writeRecoverSource(project);
    const db = join(project, ".gsd", "gsd.db");
    assert.ok(openDatabase(db));
    closeDatabase();
    const before = readFileSync(db);
    const entries = tree(target);
    const { ctx, last } = makeCtx();
    await handleRecover(ctx, project);
    assert.match(last(), /path of the safety backup is too long/u);
    assert.deepEqual(tree(target), entries);
    assert.deepEqual(readFileSync(db), before);
  });

  test("recover resumes and restores the recorded backup after the link of .gsd changes", async (t) => {
    const project = realpathSync(mkdtempSync(join(tmpdir(), "gsd-resume-")));
    t.after(() => {
      closeDatabase();
      rmSync(project, { recursive: true, force: true });
    });
    const longest = SQLITE_PATH_LIMIT - PUBLISHED_NAME_LENGTH - RECOVER_LABEL.length - "/backups".length;
    const destination = folderOfLength(t, longest);
    const link = join(project, ".gsd");
    symlinkSync(destination, link, "junction");
    approvedProject(project);
    writeRecoverSource(project);
    const { ctx, last } = makeCtx();
    await handleRecover(ctx, project);
    const approval = /--preview=sha256:[0-9a-f]{64}/u.exec(last())?.[0];
    assert.ok(approval, last());
    await handleRecover(ctx, project, approval);
    assert.match(last(), /Verified backup:/u, last());
    closeDatabase();

    const moved = folderOfLength(t, longest + 1);
    cpSync(destination, moved, { recursive: true });
    unlinkSync(link);
    symlinkSync(moved, link, "junction");
    _clearGsdRootCache();
    await handleRecover(ctx, project);
    assert.ok(last().includes(destination), last());
    const restore = /--application=\S+ --restore --consent=\S+/u.exec(last())?.[0];
    assert.ok(restore, last());
    closeDatabase();
    await handleRecover(ctx, project, restore);
    assert.match(last(), /Restored database:/u, last());
    assert.ok(openDatabase(join(project, ".gsd", "gsd.db")));
    assert.equal(_getAdapter()!.prepare("SELECT COUNT(*) AS count FROM milestones").get()?.["count"], 0);
  });

  test("gsd migrate imports at the longest project path", async (t) => {
    const project = folderOfLength(t, longestProjectPath(MIGRATE_LABEL));
    writeMigrateSource(project);
    const first = makeCtx();
    await handleMigrate(project, first.ctx, pi);
    const approval = /--preview=sha256:[0-9a-f]{64}/u.exec(first.last())?.[0];
    assert.ok(approval, first.last());

    const second = makeCtx();
    await handleMigrate(`${approval} ${JSON.stringify(project)}`, second.ctx, pi);

    assert.match(second.last(), /Migration complete/u, second.last());
    assert.equal(readdirSync(join(project, ".gsd", "backups")).length, 1);
  });

  test("gsd migrate refuses a longer project path before it writes into the project", async (t) => {
    const project = folderOfLength(t, longestProjectPath(MIGRATE_LABEL) + 1);
    writeMigrateSource(project);
    const before = tree(project);

    const { ctx, last } = makeCtx();
    await handleMigrate(project, ctx, pi);
    assert.match(last(), /the path of the safety backup is too long/u);
    assert.deepEqual(tree(project), before);

    const plan = await createMigrationPlan(project);
    assert.equal(plan.status, "ready");
    if (plan.status !== "ready") return;
    await assert.rejects(() => previewMigrationWrite(plan.sourcePath, plan.targetRoot, plan.project), tooLong);
    await assert.rejects(
      () => executeMigrationWrite(plan.sourcePath, plan.targetRoot, plan.project, plan.preview),
      tooLong,
    );
    assert.deepEqual(tree(project), before);
  });

  test("migration counts the real parent of a missing .gsd through a link", async (t) => {
    const project = folderOfLength(t, longestProjectPath(MIGRATE_LABEL) + 1);
    const short = mkdtempSync(join(tmpdir(), "gsd-link-"));
    t.after(() => rmSync(short, { recursive: true, force: true }));
    symlinkSync(dirname(project), join(short, "link"), "junction");
    const alias = join(short, "link", basename(project));
    writeMigrateSource(project);
    const { ctx, last } = makeCtx();
    await handleMigrate(alias, ctx, pi);
    assert.match(last(), /path of the safety backup is too long/u);
    assert.equal(existsSync(join(project, ".gsd")), false);
  });

  test("migration planning refuses before it opens an existing database", async (t) => {
    const project = folderOfLength(t, longestProjectPath(MIGRATE_LABEL) + 1);
    writeMigrateSource(project);
    mkdirSync(join(project, ".gsd"));
    const db = join(project, ".gsd", "gsd.db");
    assert.ok(openDatabase(db));
    closeDatabase();
    const before = readFileSync(db);
    const plan = await createMigrationPlan(project);
    assert.equal(plan.status, "blocked");
    if (plan.status === "blocked") assert.match(plan.message, /path of the safety backup is too long/u);
    assert.deepEqual(readFileSync(db), before);
    assert.throws(() => applyVerifiedMigrationApplication(project, [project]), tooLong);
  });
});
