import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import type { ExtensionContext } from "@gsd/pi-coding-agent";
import { saveActivityLog } from "../activity-log.ts";
import { handleLogs } from "../commands-logs.ts";
import { cleanStaleRuntimeUnits } from "../auto-worktree-runtime-cleanup.ts";
import { _getAdapter, closeDatabase, openDatabase } from "../gsd-db.ts";
import { findCommitsForUnit } from "../undo.ts";
import { readUnitRuntimeRecord, unitRuntimeFileName, writeUnitRuntimeRecord } from "../unit-runtime.ts";
import {
  getUnifiedAuditOverride,
  restoreUnifiedAuditOverride,
  setUnifiedAuditEnabled,
  setUnifiedAuditSuppressedForBasePath,
} from "../uok/audit-toggle.ts";
import { drainLogs } from "../workflow-logger.ts";

const ctx = {
  sessionManager: { getEntries: () => [{
    type: "message",
    message: { content: [{ type: "tool_result", content: "[main abc1234] Hook result" }] },
  }] },
} as unknown as ExtensionContext;

test("hook activity stays in one directory and keeps similar names distinct", (t) => {
  const base = mkdtempSync(join(tmpdir(), "gsd-hook-activity-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const activityDir = join(base, ".gsd", "activity");
  const cases = [
    ["hook/../../a/b :*?<>|\\\"", "M001/S01"],
    ["hook/../../a-b :*?<>|\\\"", "M001/S01"],
    ["hook/Plan", "M001/S01"],
    ["hook/plan", "M001/S01"],
    ["hook/plan", "M001-S01"],
  ] as const;
  const stems = new Set<string>();
  for (const [type, id] of cases) {
    const file = saveActivityLog(ctx, base, type, id);
    assert.ok(file, `activity saved for ${type} ${id}`);
    assert.equal(dirname(file), activityDir);
    assert.doesNotMatch(basename(file), /[<>:"/\\|?*\s]/);
    const stem = basename(file).replace(/^\d+-/, "").replace(/\.jsonl$/, "");
    assert.equal(unitRuntimeFileName(type, id), stem + ".json");
    assert.deepEqual(findCommitsForUnit(activityDir, type, id), ["abc1234"]);
    stems.add(stem.toLowerCase());
  }
  assert.equal(stems.size, cases.length);
  assert.equal(readdirSync(activityDir).length, cases.length);
});

test("long custom-step logs can be saved, listed, and matched to their commits", async (t) => {
  const base = mkdtempSync(join(tmpdir(), "gsd-long-activity-"));
  const cwd = process.cwd();
  setUnifiedAuditSuppressedForBasePath(base, true);
  t.after(() => {
    process.chdir(cwd);
    setUnifiedAuditSuppressedForBasePath(base, false);
    rmSync(base, { recursive: true, force: true });
  });
  process.chdir(base);
  const prefix = "release/2026-12-25T10-11-12/";
  const ids = [prefix + "é".repeat(40), prefix + "é".repeat(39) + "ê",
    prefix + "BUILD AND VERIFY THE WHOLE RELEASE PACKAGE"];
  const stems = new Set<string>();
  for (const [index, id] of ids.entries()) {
    const sha = `abc123${index}`;
    const session = {
      sessionManager: { getEntries: () => [{
        type: "message",
        message: { content: [{ type: "tool_result", content: `[main ${sha}] Step result` }] },
      }] },
    } as unknown as ExtensionContext;
    const file = saveActivityLog(session, base, "custom-step", id);
    assert.ok(file, `saved activity for step ${index + 1}`);
    const stem = basename(file).replace(/^\d+-/, "").replace(/\.jsonl$/, "");
    assert.ok(Buffer.byteLength(stem) <= 200);
    stems.add(stem);
    assert.deepEqual(findCommitsForUnit(dirname(file), "custom-step", id), [sha]);
  }
  assert.equal(stems.size, ids.length);

  const notices: string[] = [];
  await handleLogs("", { ui: { notify: (text: string) => { notices.push(text); } } } as Parameters<typeof handleLogs>[1]);
  const text = notices.join("\n");
  assert.match(text, /\b1 custom-step\s+release\/2026-12-25T10-11-12\/é+/);
  assert.match(text, /\b2 custom-step\s+release\/2026-12-25T10-11-12\/é+/);
  assert.match(text, /\b3 custom-step\s+release\/2026-12-25T10-11-12\/BUILD AND VERIFY/);
  assert.doesNotMatch(text, /%[a-f0-9]{1,4}/);
});

test("repeated failed saves of one transcript emit one workflow warning and can be retried", (t) => {
  const base = mkdtempSync(join(tmpdir(), "gsd-activity-warning-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  setUnifiedAuditSuppressedForBasePath(base, true);
  t.after(() => setUnifiedAuditSuppressedForBasePath(base, false));
  drainLogs();
  t.after(() => { drainLogs(); });
  mkdirSync(join(base, ".gsd"));
  const activityPath = join(base, ".gsd", "activity");
  writeFileSync(activityPath, "obstructed");

  // Closeout can run twice for one unit.
  assert.equal(saveActivityLog(ctx, base, "plan-slice", "M001/S01"), null);
  assert.equal(saveActivityLog(ctx, base, "plan-slice", "M001/S01"), null);
  const warnings = drainLogs();
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].severity, "warn");
  assert.match(warnings[0].message, /activity log.*plan-slice.*M001\/S01/i);

  const nextCtx = {
    sessionManager: { getEntries: () => [...ctx.sessionManager.getEntries(), { type: "message" }] },
  } as unknown as ExtensionContext;
  assert.equal(saveActivityLog(nextCtx, base, "plan-slice", "M001/S01"), null);
  assert.equal(drainLogs().length, 1, "a new transcript that fails is reported");

  rmSync(activityPath);
  assert.ok(saveActivityLog(ctx, base, "plan-slice", "M001/S01"));
  assert.equal(drainLogs().length, 0);
});

test("a failure while streaming entries keeps the written entries and can be retried", (t) => {
  const base = mkdtempSync(join(tmpdir(), "gsd-activity-incomplete-"));
  setUnifiedAuditSuppressedForBasePath(base, true);
  t.after(() => {
    setUnifiedAuditSuppressedForBasePath(base, false);
    drainLogs();
    rmSync(base, { recursive: true, force: true });
  });
  drainLogs();
  // The snapshot fingerprint reads only the last three entries.
  const broken = { toJSON() { throw new Error("cannot serialize entry"); } };
  const interrupted = {
    sessionManager: { getEntries: () => [{ first: true }, broken, {}, {}, {}] },
  } as unknown as ExtensionContext;
  assert.equal(saveActivityLog(interrupted, base, "plan-slice", "M001/S01"), null);
  const warnings = drainLogs();
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].message, /could not save activity log.*cannot serialize entry/i);
  const activityDir = join(base, ".gsd", "activity");
  const files = readdirSync(activityDir);
  assert.equal(files.length, 1);
  const partialPath = join(activityDir, files[0]);
  assert.equal(readFileSync(partialPath, "utf-8"), '{"first":true}\n');

  const retried = saveActivityLog(ctx, base, "plan-slice", "M001/S01");
  assert.ok(retried);
  assert.notEqual(retried, partialPath);
  assert.equal(readFileSync(partialPath, "utf-8"), '{"first":true}\n');
  assert.equal(readdirSync(activityDir).length, 2);
  assert.equal(drainLogs().length, 0);
});

test("a failed audit insert still returns the saved activity file", (t) => {
  const base = mkdtempSync(join(tmpdir(), "gsd-activity-audit-"));
  const auditOverride = getUnifiedAuditOverride();
  mkdirSync(join(base, ".gsd"));
  openDatabase(join(base, ".gsd", "gsd.db"));
  t.after(() => {
    closeDatabase();
    restoreUnifiedAuditOverride(auditOverride);
    drainLogs();
    rmSync(base, { recursive: true, force: true });
  });
  setUnifiedAuditEnabled(true);
  _getAdapter()!.exec(`CREATE TRIGGER reject_audit BEFORE INSERT ON audit_events
    BEGIN SELECT RAISE(ABORT, 'audit insert rejected'); END`);
  drainLogs();

  const file = saveActivityLog(ctx, base, "plan-slice", "M001/S01");
  assert.ok(file);
  assert.deepEqual(
    readFileSync(file, "utf-8").trimEnd().split("\n").map((line) => JSON.parse(line)),
    ctx.sessionManager.getEntries(),
  );
  const warnings = drainLogs();
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].message, /activity log saved.*audit event was not recorded.*audit insert rejected/i);
});

test("runtime cleanup uses a hook's unit ID to find its milestone", (t) => {
  const base = mkdtempSync(join(tmpdir(), "gsd-hook-runtime-"));
  const gsdDir = join(base, ".gsd");
  mkdirSync(gsdDir);
  openDatabase(join(gsdDir, "gsd.db"));
  t.after(() => {
    closeDatabase();
    rmSync(base, { recursive: true, force: true });
  });
  const type = "hook/M1000-review";
  writeUnitRuntimeRecord(base, type, "M001/S01", Date.now());
  writeUnitRuntimeRecord(base, type, "M1000/S01", Date.now());
  assert.equal(cleanStaleRuntimeUnits(gsdDir, (mid) => mid === "M1000"), 1);
  assert.ok(readUnitRuntimeRecord(base, type, "M001/S01"));
  assert.equal(readUnitRuntimeRecord(base, type, "M1000/S01"), null);
  assert.deepEqual(readdirSync(join(gsdDir, "runtime", "units")), [unitRuntimeFileName(type, "M001/S01")]);
});
