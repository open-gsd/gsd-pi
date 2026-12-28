// gsd-pi · headless recover wiring
//
// Regression test for the headless recover entrypoint introduced to make
// `gsd headless recover` available to non-TTY callers (CI, automation, the
// live-regression suite). The headless dispatcher previously had no
// `recover` case — the only path was the interactive slash-command
// (`/gsd recover`), which is gated behind a TTY check (src/cli.ts
// printNonTtyErrorAndExit) and rejected piped invocations.
//
// Public headless recovery must use the same retained-backup Import
// Application boundary as the interactive slash command.
//
// The dispatcher branch itself (one if-block in headless.ts) is verified
// by `npm run build:core`; the behavior-level guarantees live here.

import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { openWorkflowDatabase } from "../resources/extensions/gsd/db-workspace.ts";
import {
  closeDatabase,
  getMilestone,
  insertMilestone,
  _getAdapter,
} from "../resources/extensions/gsd/gsd-db.ts";
import { captureKnowledgeEntry } from "../resources/extensions/gsd/knowledge-capture.ts";
import { captureCurrentLegacyImportBaseSnapshot } from "../resources/extensions/gsd/legacy-import-preview-base.ts";
import { updateMemoryContent } from "../resources/extensions/gsd/memory-store.ts";
import { createLegacyImportPreview } from "../resources/extensions/gsd/legacy-import-preview.ts";
import { recordSchemaVersion } from "../resources/extensions/gsd/db-schema-metadata.ts";
import { executeDomainOperation } from "../resources/extensions/gsd/db/domain-operation.ts";
import { fingerprintLegacyImportCorpusTree } from "../resources/extensions/gsd/tests/helpers/legacy-import-corpus.ts";

const previousAgentDir = process.env.GSD_AGENT_DIR;
process.env.GSD_AGENT_DIR = join(tmpdir(), `gsd-headless-recover-missing-agent-${process.pid}`);
const { handleRecover: handleHeadlessRecover } = await import("../headless-recover.ts");
after(() => {
  if (previousAgentDir === undefined) delete process.env.GSD_AGENT_DIR;
  else process.env.GSD_AGENT_DIR = previousAgentDir;
});

// Fixtures place markdown beside a missing gsd.db, so they open through the
// explicit-import path that may start an empty authority.
async function ensureDbOpen(base: string): Promise<boolean> {
  return openWorkflowDatabase(base, { createEmptyAuthority: true }).ok;
}

function makeMarkdownFixture(): string {
  const base = mkdtempSync(join(tmpdir(), "gsd-headless-recover-"));
  const mDir = join(base, ".gsd", "milestones", "M001");
  const sDir = join(mDir, "slices", "S01");
  mkdirSync(join(sDir, "tasks"), { recursive: true });

  writeFileSync(
    join(mDir, "M001-CONTEXT.md"),
    "# M001: Recover Fixture\n\n## Purpose\nTest headless recover.\n",
  );
  writeFileSync(
    join(mDir, "M001-ROADMAP.md"),
    [
      "# M001: Recover Fixture",
      "",
      "## Slices",
      "",
      "- [ ] **S01: First Slice** `risk:low` `depends:[]`",
      "  > Demo for S01",
      "",
    ].join("\n"),
  );
  writeFileSync(
    join(sDir, "S01-PLAN.md"),
    [
      "# S01: First Slice",
      "",
      "**Goal:** test",
      "",
      "## Tasks",
      "",
      "- [ ] **T01: First Task** `est:5m`",
    ].join("\n"),
  );
  return base;
}

const CORPUS_ROOT = join(
  import.meta.dirname,
  "..",
  "resources",
  "extensions",
  "gsd",
  "tests",
  "__fixtures__",
  "legacy-import-corpus",
  "v1",
);

function makeCorpusFixture(): string {
  const base = mkdtempSync(join(tmpdir(), "gsd-headless-recover-corpus-"));
  cpSync(join(CORPUS_ROOT, "gsd-nested", "source", ".gsd"), join(base, ".gsd"), {
    recursive: true,
    dereference: false,
    verbatimSymlinks: true,
  });
  return base;
}

function recoverPreview(base: string) {
  return createLegacyImportPreview({
    roots: [
      {
        id: "project-phases",
        kind: "project",
        physical_path: join(base, ".gsd", "phases"),
        logical_path: ".gsd/phases",
        presence: "optional",
      },
      {
        id: "project-milestones",
        kind: "project",
        physical_path: join(base, ".gsd", "milestones"),
        logical_path: ".gsd/milestones",
        presence: "optional",
      },
      ...(["DECISIONS", "REQUIREMENTS", "KNOWLEDGE", "PROJECT", "QUEUE"] as const).map((stem) => ({
        id: `project-root-${stem.toLowerCase()}`,
        kind: "project" as const,
        physical_path: join(base, ".gsd", `${stem}.md`),
        logical_path: `.gsd/${stem}.md`,
        presence: "optional" as const,
      })),
    ],
  });
}

function recoverPreviewApproval(base: string): string[] {
  return [`--preview=${recoverPreview(base).preview_hash}`];
}

function sha256(path: string): string {
  return `sha256:${createHash("sha256").update(readFileSync(path)).digest("hex")}`;
}

test("headless recover verifies backups from a populated synced extension", (t) => {
  const base = makeCorpusFixture();
  const home = mkdtempSync(join(tmpdir(), "gsd-headless-recover-home-"));
  const agentDir = join(home, "agent");
  const env = {
    ...process.env,
    GSD_AGENT_DIR: agentDir,
    GSD_HOME: home,
    GSD_SUPPRESS_LOGO: "1",
  };
  delete env.NODE_TEST_CONTEXT;
  t.after(() => {
    rmSync(base, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  });

  const runRecover = (args: readonly string[] = []) => spawnSync(process.execPath, [
    "--import",
    join(process.cwd(), "src/resources/extensions/gsd/tests/resolve-ts.mjs"),
    "--experimental-strip-types",
    join(process.cwd(), "src/loader.ts"),
    "headless",
    "recover",
    ...args,
  ], {
    cwd: base,
    env,
    encoding: "utf8",
    timeout: 180_000,
  });

  const preview = runRecover();
  const previewHash = /^Preview hash: (sha256:[0-9a-f]{64})$/mu.exec(preview.stderr)?.[1];
  assert.equal(preview.status, 1, preview.stderr);
  assert.ok(previewHash, preview.stderr);
  assert.equal(existsSync(join(base, ".gsd", "gsd.db")), false, "an unapproved recover leaves the authority missing");
  assert.ok(existsSync(join(base, ".gsd", "gsd.db.recover-pending")), "the empty database is parked for the approved run");
  assert.ok(
    ["ts", "js"].some(extension => existsSync(
      join(agentDir, "extensions", "gsd", `legacy-import-restore-drill.${extension}`),
    )),
    "headless startup must populate the synced extension",
  );

  const recovered = runRecover([`--preview=${previewHash}`]);

  assert.equal(recovered.status, 0, recovered.stderr);
  assert.match(recovered.stderr, /gsd-recover: recovered 4M\/7S\/5T hierarchy/u);
  assert.ok(existsSync(join(base, ".gsd", "gsd.db")));
});

test("headless recover: verified-backup failure aborts before destructive work", async (t) => {
  const base = makeMarkdownFixture();
  const previousWrite = process.stderr.write;
  const stderr: string[] = [];
  t.after(() => {
    process.stderr.write = previousWrite;
    try { closeDatabase(); } catch { /* may not be open */ }
    rmSync(base, { recursive: true, force: true });
  });

  await ensureDbOpen(base);
  insertMilestone({ id: "M999", title: "Authoritative sentinel", status: "active" });
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  writeFileSync(join(base, ".gsd", "backups"), "blocks backup directory creation");

  const result = await handleHeadlessRecover(base, recoverPreviewApproval(base));

  assert.equal(result.exitCode, 1, "a gate failure is a recover failure");
  assert.match(stderr.join(""), /backups|exist|directory/i);
  assert.equal(await ensureDbOpen(base), true);
  assert.ok(getMilestone("M999"), "gate failure preserves authoritative DB rows");
  assert.equal(getMilestone("M001"), null, "gate failure does not import markdown rows");
});

test("headless recover: reports the drilled content-addressed backup used before recovery", async (t) => {
  const base = makeCorpusFixture();
  const previousWrite = process.stderr.write;
  const stderr: string[] = [];
  t.after(() => {
    process.stderr.write = previousWrite;
    try { closeDatabase(); } catch { /* may not be open */ }
    rmSync(base, { recursive: true, force: true });
  });

  await ensureDbOpen(base);
  insertMilestone({ id: "M999", title: "Authoritative sentinel", status: "active" });
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;

  const result = await handleHeadlessRecover(base, recoverPreviewApproval(base));
  assert.equal(result.exitCode, 0);
  assert.equal(await ensureDbOpen(base), true);
  assert.ok(getMilestone("M999"), "recovery preserves pre-existing authority after the gate");
  assert.ok(getMilestone("M001"), "recovery imports markdown after the gate");
  const backupsDirectory = join(base, ".gsd", "backups");
  const backupNames = readdirSync(backupsDirectory);
  assert.equal(backupNames.length, 1, "successful recovery publishes one backup without sidecars");
  assert.match(backupNames[0]!, /^pre-recover-[0-9a-f]{64}\.sqlite$/u);
  const backupPath = join(backupsDirectory, backupNames[0]!);
  assert.ok(stderr.join("").includes(backupPath), "success reports the drilled .sqlite backup path");
});

test("headless recover no longer requires a data-loss override for non-destructive Application", async (t) => {
  const base = makeCorpusFixture();
  const previousAllowDataLoss = process.env.GSD_RECOVER_ALLOW_DATA_LOSS;
  const previousWrite = process.stderr.write;
  const stderr: string[] = [];
  t.after(() => {
    process.stderr.write = previousWrite;
    if (previousAllowDataLoss === undefined) delete process.env.GSD_RECOVER_ALLOW_DATA_LOSS;
    else process.env.GSD_RECOVER_ALLOW_DATA_LOSS = previousAllowDataLoss;
    try { closeDatabase(); } catch { /* may not be open */ }
    rmSync(base, { recursive: true, force: true });
  });

  await ensureDbOpen(base);
  insertMilestone({ id: "M999", title: "Authoritative sentinel", status: "active" });
  delete process.env.GSD_RECOVER_ALLOW_DATA_LOSS;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  const preview = recoverPreview(base);

  const unapproved = await handleHeadlessRecover(base);

  assert.equal(unapproved.exitCode, 1);
  assert.equal(getMilestone("M001"), null, "headless recovery cannot apply an unapproved Preview");
  assert.equal(existsSync(join(base, ".gsd", "backups")), false, "headless Preview discovery is read-only");
  assert.match(stderr.join(""), new RegExp(`Preview hash: ${preview.preview_hash}`));
  assert.match(stderr.join(""), new RegExp(`--preview=${preview.preview_hash}`));

  const result = await handleHeadlessRecover(base, [`--preview=${preview.preview_hash}`]);

  assert.equal(result.exitCode, 0);
  assert.equal(await ensureDbOpen(base), true);
  assert.equal(existsSync(join(base, ".gsd", "backups")), true);
  assert.ok(getMilestone("M999"), "non-destructive recover preserves authoritative DB rows");
  assert.ok(getMilestone("M001"), "non-destructive recover imports approved markdown rows");
});

test("headless recover resolves a requires-user diagnosis with the --choice token it prints", async (t) => {
  const base = makeMarkdownFixture();
  const previousWrite = process.stderr.write;
  let stderr: string[] = [];
  t.after(() => {
    process.stderr.write = previousWrite;
    try { closeDatabase(); } catch { /* may not be open */ }
    rmSync(base, { recursive: true, force: true });
  });
  // A slice research note has no modeled owner: the Preview cannot decide it.
  writeFileSync(
    join(base, ".gsd", "milestones", "M001", "slices", "S01", "S01-RESEARCH.md"),
    "# Research\n\nRetain these notes.\n",
  );
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;

  const unresolved = await handleHeadlessRecover(base);
  assert.equal(unresolved.exitCode, 1);
  assert.doesNotMatch(stderr.join(""), /--preview=/u);
  const choice = /--choice=sha256:[0-9a-f]{64}\.preserved/u.exec(stderr.join(""))?.[0];
  assert.ok(choice, stderr.join(""));

  stderr = [];
  const unapproved = await handleHeadlessRecover(base, [choice]);
  assert.equal(unapproved.exitCode, 1);
  const resolvedHash = /Preview hash: (sha256:[0-9a-f]{64})/u.exec(stderr.join(""))?.[1];
  assert.ok(resolvedHash, stderr.join(""));
  const approval = /^gsd headless recover (.+)$/mu.exec(stderr.join(""))?.[1];
  assert.ok(approval, stderr.join(""));

  stderr = [];
  const result = await handleHeadlessRecover(base, approval.split(" "));
  assert.equal(result.exitCode, 0, stderr.join(""));
  assert.match(stderr.join(""), /gsd-recover: recovered 1M\/1S\/1T hierarchy/u);
  assert.equal(await ensureDbOpen(base), true);
  assert.ok(getMilestone("M001"));
});

test("headless recover writes a conflicting KNOWLEDGE.md row over its database row with the --choice token it prints", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "gsd-headless-recover-"));
  mkdirSync(join(base, ".gsd"), { recursive: true });
  const previousWrite = process.stderr.write;
  let stderr: string[] = [];
  t.after(() => {
    process.stderr.write = previousWrite;
    try { closeDatabase(); } catch { /* may not be open */ }
    rmSync(base, { recursive: true, force: true });
  });
  assert.equal(await ensureDbOpen(base), true);
  const pattern = captureKnowledgeEntry(base, "pattern", "Retry with backoff", "project");
  // A memory UPDATE changes the database row. KNOWLEDGE.md keeps the old text.
  assert.equal(updateMemoryContent(pattern.memoryId, "Retry with jitter"), true);
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;

  assert.equal((await handleHeadlessRecover(base)).exitCode, 1);
  const choice = /--choice=P001\.use-file/u.exec(stderr.join(""))?.[0];
  assert.ok(choice, stderr.join(""));

  stderr = [];
  assert.equal((await handleHeadlessRecover(base, [choice])).exitCode, 1);
  const choiceHash = /Preview hash: (sha256:[0-9a-f]{64})/u.exec(stderr.join(""))?.[1];
  assert.ok(choiceHash, stderr.join(""));
  const approval = /^gsd headless recover (.+)$/mu.exec(stderr.join(""))?.[1];
  assert.ok(approval, stderr.join(""));

  stderr = [];
  const result = await handleHeadlessRecover(base, approval.split(" "));
  assert.equal(result.exitCode, 0, stderr.join(""));
  assert.equal(await ensureDbOpen(base), true);
  assert.equal(
    _getAdapter()!.prepare("SELECT content FROM memories WHERE id = :id").get({ ":id": pattern.memoryId })?.["content"],
    "Retry with backoff",
  );
});

test("headless recover refuses a knowledge row choice when it loads a retained Import Application", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "gsd-headless-recover-"));
  mkdirSync(join(base, ".gsd"), { recursive: true });
  const previousWrite = process.stderr.write;
  let stderr: string[] = [];
  t.after(() => {
    process.stderr.write = previousWrite;
    try { closeDatabase(); } catch { /* may not be open */ }
    rmSync(base, { recursive: true, force: true });
  });
  assert.equal(await ensureDbOpen(base), true);
  const pattern = captureKnowledgeEntry(base, "pattern", "Retry with backoff", "project");
  assert.equal(updateMemoryContent(pattern.memoryId, "Retry with jitter"), true);
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;

  // The caller approves the plain conflict Preview first: the database row is kept.
  assert.equal((await handleHeadlessRecover(base)).exitCode, 1);
  const plainHash = /Preview hash: (sha256:[0-9a-f]{64})/u.exec(stderr.join(""))?.[1];
  assert.ok(plainHash, stderr.join(""));
  assert.equal((await handleHeadlessRecover(base, [`--preview=${plainHash}`])).exitCode, 0, stderr.join(""));

  stderr = [];
  const result = await handleHeadlessRecover(base, ["--choice=P001.use-file"]);
  assert.equal(result.exitCode, 1, stderr.join(""));
  assert.match(stderr.join(""), /row choice for P001 was not applied/u);
  assert.doesNotMatch(stderr.join(""), /gsd-recover: recovered/u);
  assert.equal(await ensureDbOpen(base), true);
  assert.equal(
    _getAdapter()!.prepare("SELECT content FROM memories WHERE id = :id").get({ ":id": pattern.memoryId })?.["content"],
    "Retry with jitter",
  );
});

test("headless recover uses the entrypoint-neutral retained-backup Import Application path", async (t) => {
  const base = makeCorpusFixture();
  const previousWrite = process.stderr.write;
  const stderr: string[] = [];
  t.after(() => {
    process.stderr.write = previousWrite;
    try { closeDatabase(); } catch { /* may not be open */ }
    rmSync(base, { recursive: true, force: true });
  });

  assert.equal(await ensureDbOpen(base), true);
  insertMilestone({ id: "M900", title: "Authoritative sentinel", status: "active" });
  const approvedBase = captureCurrentLegacyImportBaseSnapshot();
  const approvedPreview = recoverPreview(base);
  assert.equal(approvedPreview.preview.counts.unresolved, 0);
  const sourceBefore = fingerprintLegacyImportCorpusTree(join(base, ".gsd", "milestones"));
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;

  const result = await handleHeadlessRecover(base, [`--preview=${approvedPreview.preview_hash}`]);

  assert.equal(result.exitCode, 0);
  assert.equal(await ensureDbOpen(base), true);
  const db = _getAdapter()!;
  const operation = db.prepare(`SELECT * FROM workflow_operations
    WHERE operation_type = 'import.apply'`).get() as Record<string, unknown> | undefined;
  assert.ok(operation, "headless recover must commit through the public Import Application");
  assert.equal(operation.idempotency_key, `legacy-import/recover/${approvedPreview.preview.preview_id}`);
  assert.equal(operation.source_transport, "internal");
  assert.equal(operation.actor_type, "system");
  assert.equal(operation.actor_id, "gsd-recover");
  assert.equal(operation.trace_id, null);
  assert.equal(operation.turn_id, null);
  assert.equal(operation.expected_revision, approvedBase.authority.revision);
  assert.equal(operation.resulting_revision, approvedBase.authority.revision + 1);
  assert.equal(operation.expected_authority_epoch, approvedBase.authority.authority_epoch);
  assert.equal(operation.resulting_authority_epoch, approvedBase.authority.authority_epoch);
  assert.equal(operation.request_hash, approvedPreview.preview_hash);
  assert.ok(getMilestone("M900"), "headless recover must not clear canonical rows absent from the Preview");

  const application = db.prepare("SELECT * FROM workflow_import_applications").get() as Record<string, unknown>;
  assert.equal(application.operation_id, operation.operation_id);
  assert.equal(application.preview_id, approvedPreview.preview.preview_id);
  assert.equal(application.preview_hash, approvedPreview.preview_hash);
  assert.equal(application.base_project_revision, approvedBase.authority.revision);
  assert.equal(application.resulting_project_revision, approvedBase.authority.revision + 1);
  assert.equal(application.resulting_authority_epoch, approvedBase.authority.authority_epoch);
  assert.equal(application.backup_quick_check, "ok");
  assert.equal(existsSync(String(application.backup_ref)), true, "verified backup remains retained");
  assert.equal(statSync(String(application.backup_ref)).size, application.backup_byte_size);
  assert.equal(sha256(String(application.backup_ref)), application.backup_sha256);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM workflow_domain_events").get()?.count, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM workflow_outbox").get()?.count, 1);
  assert.ok(Number(db.prepare("SELECT COUNT(*) AS count FROM workflow_projection_work").get()?.count) > 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM workflow_recovery_actions").get()?.count, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM workflow_recovery_budgets").get()?.count, 0);
  assert.equal(fingerprintLegacyImportCorpusTree(join(base, ".gsd", "milestones")), sourceBefore);
  assert.ok(stderr.join("").includes(String(application.backup_ref)), "reported backup is the retained Application backup");
  assert.match(stderr.join(""), /I recommend restoring the verified backup\./);
  assert.match(stderr.join(""), /--restore --consent=/);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM workflow_import_restores").get()?.count, 0);
});

test("headless recover can apply an explicitly requested evidence-bound restore", async (t) => {
  const base = makeCorpusFixture();
  t.after(() => {
    try { closeDatabase(); } catch { /* may not be open */ }
    rmSync(base, { recursive: true, force: true });
  });
  assert.equal(await ensureDbOpen(base), true);
  insertMilestone({ id: "M900", title: "Authoritative sentinel", status: "active" });
  const previewApproval = recoverPreviewApproval(base);
  closeDatabase();
  const recoverWithArgs = handleHeadlessRecover as unknown as (
    basePath: string,
    args: readonly string[],
  ) => Promise<{ exitCode: number }>;

  const previousWrite = process.stderr.write;
  const stderr: string[] = [];
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  t.after(() => {
    process.stderr.write = previousWrite;
  });
  const assessed = await recoverWithArgs(base, previewApproval);
  assert.equal(assessed.exitCode, 0, stderr.join(""));
  const instruction = /--application=(\S+) --restore --consent=proceed:destructive-database-restore:(sha256:[0-9a-f]{64})/u
    .exec(stderr.join(""));
  assert.ok(instruction, stderr.join(""));
  const args = [`--application=${instruction[1]}`, "--restore", `--consent=proceed:destructive-database-restore:${instruction[2]}`];
  stderr.length = 0;
  const result = await recoverWithArgs(base, args);

  assert.equal(result.exitCode, 0);
  assert.match(stderr.join(""), /gsd-recover: recovered 1M\/0S\/0T hierarchy/);
  assert.equal(await ensureDbOpen(base), true);
  let db = _getAdapter()!;
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM workflow_import_restores").get()?.count, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM workflow_import_applications").get()?.count, 0);
  assert.equal(getMilestone("M001"), null);
  assert.ok(getMilestone("M900"));

  assert.equal((await recoverWithArgs(base, args)).exitCode, 0);
  assert.equal(await ensureDbOpen(base), true);
  db = _getAdapter()!;
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM workflow_import_restores").get()?.count, 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM workflow_import_applications").get()?.count, 0);
  assert.match(stderr.join(""), /restored \(replayed\)/);

  stderr.length = 0;
  const terminalAssessment = await recoverWithArgs(base, [`--application=${instruction[1]}`]);
  assert.equal(terminalAssessment.exitCode, 0);
  assert.match(stderr.join(""), /continuing from the restored database/);
  assert.doesNotMatch(stderr.join(""), /--forward-repair/);
});

test("headless recover rejects conflicting recovery actions", async (t) => {
  const base = makeCorpusFixture();
  const previousWrite = process.stderr.write;
  const stderr: string[] = [];
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  t.after(() => {
    process.stderr.write = previousWrite;
    try { closeDatabase(); } catch { /* may not be open */ }
    rmSync(base, { recursive: true, force: true });
  });

  const result = await handleHeadlessRecover(base, ["--restore", "--forward-repair"]);

  assert.equal(result.exitCode, 1);
  assert.match(stderr.join(""), /mutually exclusive/);
  assert.equal(existsSync(join(base, ".gsd", "gsd.db")), false);
});

test("headless recover rejects contradictory --restore and --forward-repair flags", async (t) => {
  const base = makeCorpusFixture();
  const previousWrite = process.stderr.write;
  const stderr: string[] = [];
  t.after(() => {
    process.stderr.write = previousWrite;
    try { closeDatabase(); } catch { /* may not be open */ }
    rmSync(base, { recursive: true, force: true });
  });
  const recoverWithArgs = handleHeadlessRecover as unknown as (
    basePath: string,
    args: readonly string[],
  ) => Promise<{ exitCode: number }>;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;

  const result = await recoverWithArgs(base, ["--restore", "--forward-repair"]);

  assert.equal(result.exitCode, 1, "contradictory recovery actions are rejected");
  assert.match(stderr.join(""), /mutually exclusive|contradictory/);
  assert.doesNotMatch(stderr.join(""), /gsd-recover: recovered/);
});

test("headless recover fails loud on a malformed --choice token", async (t) => {
  const base = makeCorpusFixture();
  const previousWrite = process.stderr.write;
  const stderr: string[] = [];
  t.after(() => {
    process.stderr.write = previousWrite;
    try { closeDatabase(); } catch { /* may not be open */ }
    rmSync(base, { recursive: true, force: true });
  });
  const recoverWithArgs = handleHeadlessRecover as unknown as (
    basePath: string,
    args: readonly string[],
  ) => Promise<{ exitCode: number }>;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  assert.equal(await ensureDbOpen(base), true);
  const approval = recoverPreviewApproval(base);
  closeDatabase();

  const result = await recoverWithArgs(base, [
    ...approval,
    "--choice=1:milestone:M001:preserve-later",
  ]);

  assert.equal(result.exitCode, 1, "a malformed --choice token must not be silently dropped");
  assert.match(stderr.join(""), /malformed --choice token/);
  assert.doesNotMatch(stderr.join(""), /gsd-recover: recovered/);
});

test("headless recover rejects a mistyped Preview --choice token before the import is applied", async (t) => {
  const base = makeMarkdownFixture();
  const previousWrite = process.stderr.write;
  let stderr: string[] = [];
  t.after(() => {
    process.stderr.write = previousWrite;
    try { closeDatabase(); } catch { /* may not be open */ }
    rmSync(base, { recursive: true, force: true });
  });
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;

  const unapproved = await handleHeadlessRecover(base);
  assert.equal(unapproved.exitCode, 1);
  const previewHash = /Preview hash: (sha256:[0-9a-f]{64})/u.exec(stderr.join(""))?.[1];
  assert.ok(previewHash, stderr.join(""));

  stderr = [];
  const result = await handleHeadlessRecover(base, [
    `--preview=${previewHash}`,
    `--choice=sha256:${"a".repeat(63)}.preserved`,
  ]);

  assert.equal(result.exitCode, 1);
  assert.match(stderr.join(""), /malformed --choice token/);
  assert.equal(await ensureDbOpen(base), true);
  assert.ok(!getMilestone("M001"), "the import must not be applied");
});

test("headless recover prints a terminal message for an already-restored Application", async (t) => {
  const base = makeCorpusFixture();
  const previousWrite = process.stderr.write;
  const stderr: string[] = [];
  t.after(() => {
    process.stderr.write = previousWrite;
    try { closeDatabase(); } catch { /* may not be open */ }
    rmSync(base, { recursive: true, force: true });
  });
  assert.equal(await ensureDbOpen(base), true);
  const approval = recoverPreviewApproval(base);
  closeDatabase();
  const recoverWithArgs = handleHeadlessRecover as unknown as (
    basePath: string,
    args: readonly string[],
  ) => Promise<{ exitCode: number }>;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;

  const assessed = await recoverWithArgs(base, approval);
  assert.equal(assessed.exitCode, 0);
  const instruction = /--application=(\S+) --restore --consent=proceed:destructive-database-restore:(sha256:[0-9a-f]{64})/u
    .exec(stderr.join(""));
  assert.ok(instruction, stderr.join(""));
  const restored = await recoverWithArgs(base, [
    `--application=${instruction[1]}`,
    "--restore",
    `--consent=proceed:destructive-database-restore:${instruction[2]}`,
  ]);
  assert.equal(restored.exitCode, 0);

  stderr.length = 0;
  const reassessed = await recoverWithArgs(base, [`--application=${instruction[1]}`]);

  assert.equal(reassessed.exitCode, 0, "an already-restored assessment is terminal success");
  assert.match(stderr.join(""), /already restored/);
  assert.doesNotMatch(stderr.join(""), /--forward-repair/, "no forward-repair hint for a restored Application");
  assert.doesNotMatch(stderr.join(""), /--restore --consent=/, "no restore hint for a restored Application");
});

test("headless recover exits non-zero without the recovered marker when the assessment refuses", async (t) => {
  const base = makeCorpusFixture();
  const previousWrite = process.stderr.write;
  const stderr: string[] = [];
  t.after(() => {
    process.stderr.write = previousWrite;
    try { closeDatabase(); } catch { /* may not be open */ }
    rmSync(base, { recursive: true, force: true });
  });
  assert.equal(await ensureDbOpen(base), true);
  const approval = recoverPreviewApproval(base);
  const recoverWithArgs = handleHeadlessRecover as unknown as (
    basePath: string,
    args: readonly string[],
  ) => Promise<{ exitCode: number }>;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;

  const assessed = await recoverWithArgs(base, approval);
  assert.equal(assessed.exitCode, 0);
  const instruction = /--application=(\S+) --restore --consent=proceed:destructive-database-restore:(sha256:[0-9a-f]{64})/u
    .exec(stderr.join(""));
  assert.ok(instruction, stderr.join(""));
  // Tamper with canonical rows behind the operation log: the head stays the
  // committed Application, but the canonical content no longer matches it.
  assert.equal(await ensureDbOpen(base), true);
  const db = _getAdapter()!;
  db.prepare("UPDATE milestones SET title = 'tampered behind the log' WHERE id = 'M001'").run();

  stderr.length = 0;
  const refused = await recoverWithArgs(base, [`--application=${instruction[1]}`]);

  assert.equal(refused.exitCode, 1, "a refused assessment is not a successful recovery");
  assert.match(stderr.join(""), /APPLICATION_STATE_CHANGED/);
  assert.doesNotMatch(stderr.join(""), /gsd-recover: recovered/, "refused must not print the recovered success marker");
  assert.doesNotMatch(stderr.join(""), /--forward-repair/, "refused must not print the forward-repair hint");
});

test("headless recover choice-required prints full executable forward-repair commands", async (t) => {
  const base = makeCorpusFixture();
  const previousWrite = process.stderr.write;
  const stderr: string[] = [];
  t.after(() => {
    process.stderr.write = previousWrite;
    try { closeDatabase(); } catch { /* may not be open */ }
    rmSync(base, { recursive: true, force: true });
  });
  assert.equal(await ensureDbOpen(base), true);
  insertMilestone({ id: "M001", title: "Original authority", status: "active" });
  const approval = recoverPreviewApproval(base);
  closeDatabase();
  const recoverWithArgs = handleHeadlessRecover as unknown as (
    basePath: string,
    args: readonly string[],
  ) => Promise<{ exitCode: number }>;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;

  const assessed = await recoverWithArgs(base, approval);
  assert.equal(assessed.exitCode, 0);
  assert.equal(await ensureDbOpen(base), true);
  const db = _getAdapter()!;
  const application = db.prepare(`SELECT operation_id, resulting_project_revision, resulting_authority_epoch
    FROM workflow_import_applications`).get() as Record<string, unknown>;
  executeDomainOperation({
    operationType: "milestone.describe",
    idempotencyKey: "headless-recover/later-description",
    expectedRevision: Number(application.resulting_project_revision),
    expectedAuthorityEpoch: Number(application.resulting_authority_epoch),
    actorType: "agent",
    sourceTransport: "internal",
    payload: { milestoneId: "M001" },
  }, () => {
    db.prepare("UPDATE milestones SET title = 'Accepted later title' WHERE id = 'M001'").run();
    db.prepare(`INSERT INTO milestones (id, title, status, created_at)
      VALUES ('M-LATER', 'Accepted later work', 'active', '2026-07-20T00:00:00.000Z')`).run();
    return {
      events: [{
        eventType: "milestone.described",
        entityType: "milestone",
        entityId: "M001",
        payload: { title: "Accepted later title" },
        destinations: ["projection"],
      }, {
        eventType: "milestone.described",
        entityType: "milestone",
        entityId: "M-LATER",
        payload: { title: "Accepted later work" },
        destinations: ["projection"],
      }],
      projections: [
        { projectionKey: "milestone/m001", projectionKind: "markdown", rendererVersion: "v1" },
        { projectionKey: "milestone/m-later", projectionKind: "markdown", rendererVersion: "v1" },
      ],
    };
  });

  stderr.length = 0;
  const route = [`--application=${String(application.operation_id)}`, "--forward-repair"];
  const choiceRequired = await recoverWithArgs(base, route);

  assert.equal(choiceRequired.exitCode, 1, "unresolved overlap choices exit non-zero");
  const printed = /--application=\S+ --forward-repair (--choice=[A-Za-z0-9_-]+\.preserve-later)/u
    .exec(stderr.join(""));
  assert.ok(printed, `choice instructions must be full executable commands:\n${stderr.join("")}`);

  const completed = await recoverWithArgs(base, [...route, printed[1]!]);
  assert.equal(completed.exitCode, 0);
  assert.equal(await ensureDbOpen(base), true);
  const completedDb = _getAdapter()!;
  assert.equal(getMilestone("M001")?.title, "Accepted later title");
  assert.equal(getMilestone("M-LATER")?.title, "Accepted later work");
  const counts = {
    milestones: Number(completedDb.prepare("SELECT COUNT(*) AS count FROM milestones").get()?.count),
    slices: Number(completedDb.prepare("SELECT COUNT(*) AS count FROM slices").get()?.count),
    tasks: Number(completedDb.prepare("SELECT COUNT(*) AS count FROM tasks").get()?.count),
  };
  assert.match(
    stderr.join(""),
    new RegExp(`gsd-recover: recovered ${counts.milestones}M/${counts.slices}S/${counts.tasks}T hierarchy`),
  );
});

const V51_MESSAGE =
  "gsd.db schema is v53, newer than the v52 this gsd-pi supports. " +
  "Update gsd-pi (npm i -g @opengsd/gsd-pi) before opening this project.";

test("headless recover forwards the exact refuse-newer message for a newer-schema project", async (t) => {
  const base = makeMarkdownFixture();
  const previousWrite = process.stderr.write;
  const stderr: string[] = [];
  t.after(() => {
    process.stderr.write = previousWrite;
    try { closeDatabase(); } catch { /* may not be open */ }
    rmSync(base, { recursive: true, force: true });
  });

  assert.equal(await ensureDbOpen(base), true);
  recordSchemaVersion(_getAdapter()!, 53);
  closeDatabase();
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;

  const result = await handleHeadlessRecover(base);

  assert.equal(result.exitCode, 1, "a newer-schema project is a recover failure");
  assert.ok(
    stderr.join("").includes(V51_MESSAGE),
    `recover must forward the exact refuse-newer message:\n${stderr.join("")}`,
  );
  assert.doesNotMatch(
    stderr.join(""),
    /failed to open or create the GSD database/,
    "the generic open-failure message is replaced for the schema-too-new case",
  );
});

test("headless recover tells the user to run /gsd db bind in a copied checkout", async (t) => {
  const base = makeMarkdownFixture();
  const copy = mkdtempSync(join(tmpdir(), "gsd-headless-recover-copy-"));
  const previousWrite = process.stderr.write;
  const stderr: string[] = [];
  t.after(() => {
    process.stderr.write = previousWrite;
    try { closeDatabase(); } catch { /* may not be open */ }
    rmSync(base, { recursive: true, force: true });
    rmSync(copy, { recursive: true, force: true });
  });

  // The first open binds the database to `base`; the copy carries that binding.
  assert.equal(await ensureDbOpen(base), true);
  closeDatabase();
  cpSync(join(base, ".gsd"), join(copy, ".gsd"), { recursive: true });
  process.stderr.write = ((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;

  const result = await handleHeadlessRecover(copy);

  assert.equal(result.exitCode, 1, "a database bound to another checkout is a recover failure");
  assert.match(stderr.join(""), /checkout-unbound: .*run \/gsd db bind here/s);
  assert.doesNotMatch(
    stderr.join(""),
    /failed to open or create the GSD database/,
    "the generic open-failure message is replaced for the checkout-unbound case",
  );
});
