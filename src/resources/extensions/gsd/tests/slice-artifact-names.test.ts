// Project/App: gsd-pi
// File Purpose: Table test for #3237 with a real SQLite database. Older releases
// stored slice S02 of M002 under the milestone's name 02-SUFFIX.md. After the
// v52 step no slice row has a milestone's name, and no upgrade, save, render,
// repair or worktree import loses a text.

import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";

import { readUatGateVerdict } from "../auto-dispatch.ts";
import { buildRewriteDocsPrompt } from "../auto-prompts.ts";
import { checkEngineHealth, checkProjectionWork } from "../doctor-engine-checks.ts";
import type { DoctorIssue } from "../doctor-types.ts";
import { adoptOrTransitionLifecycle } from "../db/writers/lifecycle-commands.ts";
import { internalExecutionInvocation } from "../execution-invocation.ts";
import {
  _getAdapter,
  closeDatabase,
  executeDomainOperation,
  getSliceRunUatAssessmentRecordedAt,
  insertArtifact,
  insertAssessment,
  insertMilestone,
  insertSlice,
  insertTask,
  openDatabase,
  readDomainOperationFence,
  reconcileWorktreeDb,
  setSliceSummaryMd,
} from "../gsd-db.ts";
import { comparableProjectionContent, renderAllFromDb } from "../markdown-renderer.ts";
import { clearPathCache } from "../paths.ts";
import { unparkedType } from "../db/writers/slice-artifact-names.ts";
import { handleReopenMilestone } from "../tools/reopen-milestone.ts";
import { handleReopenSlice } from "../tools/reopen-slice.ts";
import { executeSummarySave } from "../tools/workflow-tool-executors.ts";
import { drainLogs } from "../workflow-logger.ts";

const PHASE = "phases/02-m002";
const VERSION = 52;

interface Row { path: string; type: string; slice: string | null; text: string }

class Project {
  readonly base = realpathSync(mkdtempSync(join(tmpdir(), "gsd-slice-names-")));
  readonly dbPath = join(this.base, ".gsd", "gsd.db");
  /** Every text that must still be in the database. */
  readonly texts = new Set<string>();

  constructor() {
    mkdirSync(join(this.base, ".gsd", PHASE), { recursive: true });
  }

  create(seed: () => void): void {
    openDatabase(this.dbPath);
    insertMilestone({ id: "M002", title: "M002", status: "active" });
    insertSlice({ id: "S02", milestoneId: "M002", title: "Second", status: "complete", risk: "low", depends: [], sequence: 2 });
    insertSlice({ id: "S03", milestoneId: "M002", title: "Third", status: "complete", risk: "low", depends: [], sequence: 3 });
    seed();
    this.makeOld();
  }

  /** Close the database as the older release left it: schema v51. */
  makeOld(): void {
    _getAdapter()!.exec("DELETE FROM schema_version WHERE version > 51; INSERT OR IGNORE INTO schema_version (version, applied_at) VALUES (51, '')");
    closeDatabase();
  }

  /** One row and its file, as the older release stored them. */
  old(name: string, type: string, slice: string | null, text: string, file = true): void {
    insertArtifact({ path: `${PHASE}/${name}`, artifact_type: type, milestone_id: "M002", slice_id: slice, task_id: null, full_content: text });
    if (file) this.write(name, text);
    this.texts.add(text.trim());
  }

  open(): void {
    clearPathCache();
    openDatabase(this.dbPath);
    this.check();
  }

  async save(type: string, slice: string | null, text: string): Promise<string> {
    const before = this.rows().find((row) => row.type === type && row.slice === slice);
    const result = await executeSummarySave(
      { artifact_type: type, milestone_id: "M002", ...(slice ? { slice_id: slice } : {}), content: text }, this.base,
    );
    assert.notEqual(result.isError, true, JSON.stringify(result.content));
    // A later save of the same scope and type replaces the text. Nothing else may.
    if (before) this.texts.delete(before.text);
    this.texts.add(text.trim());
    this.check();
    return String((result.details as { path: string }).path);
  }

  async render(): Promise<void> {
    assert.deepEqual((await renderAllFromDb(this.base)).errors, []);
    this.check();
  }

  async doctor(repair: boolean): Promise<DoctorIssue[]> {
    const issues: DoctorIssue[] = [];
    const fixes: string[] = [];
    await checkEngineHealth(this.base, issues, fixes, { repair });
    await checkProjectionWork(this.base, issues, fixes, repair);
    assert.deepEqual(fixes.filter((fix) => fix.startsWith("pruned")), []);
    this.check();
    return issues.filter((issue) => issue.code === "slice_copy_under_milestone_name");
  }

  rows(): Row[] {
    return _getAdapter()!.prepare(
      "SELECT path, artifact_type, slice_id, full_content FROM artifacts WHERE artifact_type <> 'ROADMAP' ORDER BY path",
    ).all().map((row) => ({
      path: String(row["path"]).slice(PHASE.length + 1),
      type: String(row["artifact_type"]),
      slice: row["slice_id"] as string | null,
      text: comparableProjectionContent(String(row["full_content"])),
    }));
  }

  /** The rows as `name slice` lines. */
  names(): string[] {
    return this.rows().map((row) => `${row.path} ${row.slice}`);
  }

  row(name: string): string | undefined {
    return this.rows().find((row) => row.path === name)?.text;
  }

  file(name: string): string | null {
    const path = join(this.base, ".gsd", PHASE, name);
    return existsSync(path) ? comparableProjectionContent(readFileSync(path, "utf-8")) : null;
  }

  files(): string[] {
    return readdirSync(join(this.base, ".gsd", PHASE)).filter((name) => !name.endsWith("ROADMAP.md")).sort();
  }

  write(name: string, text: string): void {
    writeFileSync(join(this.base, ".gsd", PHASE, name), text);
  }

  delete(name: string): void {
    unlinkSync(join(this.base, ".gsd", PHASE, name));
    clearPathCache();
  }

  /** What must be true after every action. */
  check(): void {
    const wrong = this.rows().filter((row) => row.slice !== null && row.path === `02-${row.type}.md`);
    assert.deepEqual(wrong, [], "no slice row has the milestone's name");
    const wrongVerdicts = _getAdapter()!.prepare(
      "SELECT path FROM assessments WHERE slice_id IS NOT NULL AND path LIKE '%/02-ASSESSMENT.md'",
    ).all();
    assert.deepEqual(wrongVerdicts, [], "no slice verdict has the milestone's name");
    const otherText = _getAdapter()!.prepare(`
      SELECT v.path FROM assessments v JOIN artifacts a ON '.gsd/' || a.path = v.path
      WHERE v.scope = 'run-uat' AND trim(v.full_content, char(10)) <> trim(a.full_content, char(10))
        AND a.full_content NOT LIKE '%gsd:state-version%'
    `).all();
    assert.deepEqual(otherText, [], "no verdict points at another text");
    const stored = new Set(this.rows().map((row) => row.text));
    for (const text of this.texts) assert.ok(stored.has(text), `lost from the database: ${text}`);
  }

  /** The step runs again, for example after a restored backup, and changes nothing. */
  assertSecondRunChangesNothing(): void {
    const all = (): unknown => ["artifacts", "assessments"].map((table) =>
      _getAdapter()!.prepare(`SELECT * FROM ${table} ORDER BY path`).all());
    const before = all();
    this.makeOld();
    this.open();
    assert.deepEqual(all(), before, "a second run of the step changes nothing");
  }
}

/** The artifact names in a database that stays closed for GSD. */
function storedNames(dbPath: string): unknown[] {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try { return db.prepare("SELECT path, artifact_type, full_content FROM artifacts ORDER BY path").all(); } finally { db.close(); }
}

function saveAsOld(dbPath: string, research: string): void {
  const db = new DatabaseSync(dbPath);
  try { db.prepare("UPDATE artifacts SET full_content = ? WHERE artifact_type = 'RESEARCH'").run(research); } finally { db.close(); }
}

const parkedName = (project: Project, type: string): string => {
  const names = project.rows().filter((row) => row.type.startsWith(`${type}-PRE3237-`)).map((row) => row.path);
  assert.equal(names.length, 1, `one parked ${type}: ${names.join(", ")}`);
  assert.match(names[0]!, new RegExp(`^02-02-${type}-PRE3237-[0-9A-F]{8}\\.md$`));
  return names[0]!;
};

/** Complete lifecycle rows for M002/S02/T01, so that S02, or a completed M002, can be reopened. */
function adoptCompleted(milestone: "ready" | "completed" = "ready"): void {
  insertTask({ id: "T01", milestoneId: "M002", sliceId: "S02", title: "Task", status: "complete" });
  _getAdapter()!.exec("UPDATE slices SET completed_at = '2026-08-06T12:00:00.000Z'; UPDATE tasks SET completed_at = '2026-08-06T12:00:00.000Z'");
  if (milestone === "completed") _getAdapter()!.exec("UPDATE milestones SET status = 'complete', completed_at = '2026-08-06T12:00:00.000Z'");
  const fence = readDomainOperationFence();
  executeDomainOperation({
    operationType: "test.adopt", idempotencyKey: "test/adopt", expectedRevision: fence.revision,
    expectedAuthorityEpoch: fence.authorityEpoch, actorType: "test", sourceTransport: "test", payload: {},
  }, (context) => {
    adoptOrTransitionLifecycle(context, { itemKind: "milestone", milestoneId: "M002", lifecycleStatus: milestone });
    for (const sliceId of ["S02", "S03"]) {
      adoptOrTransitionLifecycle(context, { itemKind: "slice", milestoneId: "M002", sliceId, lifecycleStatus: "completed" });
    }
    adoptOrTransitionLifecycle(context, { itemKind: "task", milestoneId: "M002", sliceId: "S02", taskId: "T01", lifecycleStatus: "completed" });
    return {
      events: [{ eventType: "test.adopted", entityType: "milestone", entityId: "M002", payload: {}, destinations: ["test"] }],
      projections: [{ projectionKey: "test/adopted", projectionKind: "test", rendererVersion: "1" }],
    };
  });
}

const verdict = (path: string, text: string, status: string, createdAt?: string) => insertAssessment({
  path: `.gsd/${PHASE}/${path}`, milestoneId: "M002", sliceId: "S02", taskId: null, status, scope: "run-uat", fullContent: text, createdAt,
});

const SEQUENCES: Array<{ name: string; run: (p: Project, t: TestContext) => Promise<void> }> = [
  {
    name: "1: only the old row, then render, doctor and repair",
    run: async (p) => {
      p.create(() => p.old("02-RESEARCH.md", "RESEARCH", "S02", "old research\n"));
      p.open();
      assert.deepEqual(p.names(), ["02-02-RESEARCH.md S02"]);
      await p.render();
      assert.equal(p.file("02-02-RESEARCH.md"), "old research");
      const [issue, ...more] = await p.doctor(false);
      assert.deepEqual(more, []);
      assert.equal(issue?.file, `${PHASE}/02-RESEARCH.md`);
      assert.match(issue!.message, /is a copy of the S02 RESEARCH .* save it again for M002\.$/);
      assert.deepEqual(await p.doctor(true), []);
      assert.deepEqual(p.files(), ["02-02-RESEARCH.md"], "repair removed only the copy");
      assert.deepEqual(await p.doctor(false), []);
    },
  },
  {
    name: "2: milestone save first, then a different slice save, two renders",
    run: async (p) => {
      p.create(() => p.old("02-RESEARCH.md", "RESEARCH", "S02", "old research\n"));
      p.open();
      assert.equal(await p.save("RESEARCH", null, "milestone research\n"), `${PHASE}/02-RESEARCH.md`);
      assert.equal(await p.save("RESEARCH", "S02", "new research\n"), `${PHASE}/02-02-RESEARCH.md`);
      await p.render();
      await p.render();
      assert.equal(p.file("02-RESEARCH.md"), "milestone research");
      assert.equal(p.file("02-02-RESEARCH.md"), "new research");
      assert.deepEqual(p.names(), ["02-02-RESEARCH.md S02", "02-RESEARCH.md null"]);
      assert.deepEqual(await p.doctor(true), []);
    },
  },
  {
    name: "3: the old row and an equal full row",
    run: async (p) => {
      p.create(() => {
        p.old("02-RESEARCH.md", "RESEARCH", "S02", "research\n<!-- gsd:state-version=4:1 -->\n");
        p.old("02-02-RESEARCH.md", "RESEARCH", "S02", "research\n<!-- gsd:state-version=9:1 -->\n");
        p.texts.clear();
        p.texts.add("research");
      });
      p.open();
      assert.deepEqual(p.names(), ["02-02-RESEARCH.md S02"]);
    },
  },
  {
    name: "4: the old row and a different full row, then render and repair",
    run: async (p) => {
      p.create(() => {
        p.old("02-RESEARCH.md", "RESEARCH", "S02", "old research\n");
        p.old("02-02-RESEARCH.md", "RESEARCH", "S02", "new research\n");
      });
      p.open();
      const parked = parkedName(p, "RESEARCH");
      await p.render();
      await p.doctor(true);
      assert.deepEqual(p.files(), [parked, "02-02-RESEARCH.md"].sort());
      assert.equal(p.file(parked), "old research");
      assert.equal(p.file("02-02-RESEARCH.md"), "new research");
      p.delete(parked);
      await p.doctor(true);
      assert.equal(p.row(parked), "old research", "repair never removes a parked text");
      assert.equal(p.names().length, 2, "the render adds no second parked row");
    },
  },
  {
    name: "5: a new slice save, the full file is deleted, then repair and render",
    run: async (p) => {
      p.create(() => p.old("02-SPEC.md", "SPEC", "S02", "old spec\n"));
      p.open();
      await p.save("SPEC", "S02", "new spec\n");
      p.delete("02-02-SPEC.md");
      await p.doctor(true);
      await p.render();
      assert.equal(p.row("02-02-SPEC.md"), "new spec");
      assert.equal(p.file("02-02-SPEC.md"), "new spec");
    },
  },
  {
    name: "6: import of an old worktree database that was never upgraded, twice",
    run: async (p, t) => {
      const worktree = project(t);
      worktree.create(() => {
        worktree.old("02-RESEARCH.md", "RESEARCH", "S02", "worktree old research\n");
        worktree.old("02-02-RESEARCH.md", "RESEARCH", "S02", "worktree new research\n");
      });
      const untouched = storedNames(worktree.dbPath);
      assert.equal(untouched.length, 2);
      p.create(() => p.old("02-RESEARCH.md", "RESEARCH", null, "milestone research\n"));
      p.open();
      for (let run = 1; run <= 2; run += 1) {
        assert.equal(reconcileWorktreeDb(p.dbPath, worktree.dbPath).error, undefined);
        for (const text of worktree.texts) p.texts.add(text);
        p.check();
        assert.equal(p.row("02-RESEARCH.md"), "milestone research");
        assert.equal(p.row("02-02-RESEARCH.md"), "worktree new research");
        assert.equal(p.row(parkedName(p, "RESEARCH")), "worktree old research");
        assert.equal(p.rows().length, 3);
      }
      assert.deepEqual(storedNames(worktree.dbPath), untouched, "the worktree database is not changed");
    },
  },
  {
    name: "7: the old UAT row and the slice's UAT column",
    run: async (p) => {
      p.create(() => {
        p.old("02-UAT.md", "UAT", "S02", "slice uat\n");
        setSliceSummaryMd("M002", "S02", "", "slice uat\n");
      });
      p.open();
      await p.render();
      assert.deepEqual(p.names(), ["02-02-UAT.md S02"]);
      assert.equal(p.file("02-02-UAT.md"), "slice uat");
      assert.equal(_getAdapter()!.prepare("SELECT full_uat_md AS md FROM slices WHERE id = 'S02'").get()?.["md"], "slice uat\n");
      const [issue] = await p.doctor(false);
      assert.match(issue!.message, /Repair removes the copy\.$/, "a milestone cannot save a UAT");
    },
  },
  ...(["AI-SPEC,SPEC", "SPEC,AI-SPEC"].map((order) => ({
    name: `8: save ${order.replace(",", " then ")} for S02 and S03`,
    run: async (p: Project) => {
      p.create(() => p.old("02-SPEC.md", "SPEC", null, "milestone spec\n"));
      p.open();
      for (const slice of ["S02", "S03"]) {
        for (const type of order.split(",")) await p.save(type, slice, `${slice} ${type}\n`);
      }
      for (const [slice, nn] of [["S02", "02"], ["S03", "03"]]) {
        for (const type of ["SPEC", "AI-SPEC"]) {
          assert.equal(p.row(`02-${nn}-${type}.md`), `${slice} ${type}`);
          assert.equal(p.file(`02-${nn}-${type}.md`), `${slice} ${type}`);
        }
      }
    },
  }))),
  {
    name: "9: names that are right stay (S03 with 03-PLAN.md, R01, milestone rows)",
    run: async (p) => {
      p.create(() => {
        insertSlice({ id: "R01", milestoneId: "M002", title: "Extra", status: "complete", risk: "low", depends: [], sequence: 4 });
        p.old("03-PLAN.md", "PLAN", "S03", "short plan\n");
        p.old("02-R01-RESEARCH.md", "RESEARCH", "R01", "extra research\n");
        p.old("02-02-RESEARCH.md", "RESEARCH", "S02", "slice research\n");
        p.old("02-RESEARCH.md", "RESEARCH", null, "milestone research\n");
        p.old("02-ROADMAP-ASSESSMENT.md", "ASSESSMENT", "S02", "roadmap assessment\n");
      });
      openDatabase(p.dbPath);
      p.assertSecondRunChangesNothing();
      assert.deepEqual(p.names(), [
        "02-02-RESEARCH.md S02", "02-R01-RESEARCH.md R01", "02-RESEARCH.md null", "02-ROADMAP-ASSESSMENT.md S02", "03-PLAN.md S03",
      ]);
      assert.deepEqual(await p.doctor(false), []);
      assert.deepEqual(p.files(), [
        "02-02-RESEARCH.md", "02-R01-RESEARCH.md", "02-RESEARCH.md", "02-ROADMAP-ASSESSMENT.md", "03-PLAN.md",
      ]);
    },
  },
  {
    name: "10: the step records v52, keeps a backup and tells the user once",
    run: async (p) => {
      p.create(() => {
        p.old("02-CONTEXT.md", "CONTEXT", "S02", "old context\n");
        p.old("02-RESEARCH.md", "RESEARCH", "S02", "old research\n");
      });
      drainLogs();
      p.open();
      const moved = drainLogs().filter((entry) => entry.message.startsWith("Moved "));
      assert.deepEqual(moved.map((entry) => entry.message), [
        "Moved 2 slice artifact(s) that an older release stored under a milestone file name: " +
        "02-CONTEXT.md → 02-02-CONTEXT.md, 02-RESEARCH.md → 02-02-RESEARCH.md. Backup: gsd.db.backup-v51. " +
        "Run /gsd rebuild markdown to write the files now.",
      ]);
      assert.equal(_getAdapter()!.prepare("SELECT MAX(version) AS v FROM schema_version").get()?.["v"], VERSION);
      assert.ok(existsSync(`${p.dbPath}.backup-v51`));
      closeDatabase();
      p.open();
      assert.deepEqual(drainLogs().filter((entry) => entry.message.startsWith("Moved ")), []);
      await p.render();
      assert.equal(p.file("02-02-CONTEXT.md"), "old context", "the render writes CONTEXT and RESEARCH");
      assert.equal(p.file("02-02-RESEARCH.md"), "old research");

      closeDatabase();
      for (const sidecar of ["-wal", "-shm"]) rmSync(`${p.dbPath}${sidecar}`, { force: true });
      copyFileSync(`${p.dbPath}.backup-v51`, p.dbPath);
      saveAsOld(p.dbPath, "S02 work after the restore");
      p.texts.delete("old research");
      p.texts.add("S02 work after the restore");
      drainLogs();
      p.open();
      const again = drainLogs().find((entry) => entry.message.startsWith("Moved "))!.message;
      const named = / Backup: (\S+)\. Run /.exec(again)![1]!;
      assert.match(JSON.stringify(storedNames(join(p.base, ".gsd", named))), /S02 work after the restore/);
    },
  },
  {
    name: "11: a UAT verdict under the old name; the milestone's own assessment survives a reopen of S02",
    run: async (p) => {
      p.create(() => {
        adoptCompleted();
        p.old("02-ASSESSMENT.md", "ASSESSMENT", "S02", "S02 verdict\n");
        verdict("02-ASSESSMENT.md", "S02 verdict\n", "pass");
      });
      p.open();
      await p.save("ASSESSMENT", null, "milestone assessment\n");
      await p.render();
      const reopened = await handleReopenSlice(
        { milestoneId: "M002", sliceId: "S02", reason: "test" }, p.base, internalExecutionInvocation("test/reopen/names"),
      );
      assert.equal("error" in reopened, false, JSON.stringify(reopened));
      p.texts.delete("S02 verdict"); // the reopen removes the verdict of S02 and its text
      p.check();
      assert.deepEqual(p.names().filter((name) => name.includes("ASSESSMENT")), ["02-ASSESSMENT.md null"]);
      assert.equal(p.row("02-ASSESSMENT.md"), "milestone assessment");
      assert.equal(p.file("02-ASSESSMENT.md"), "milestone assessment");
      assert.equal(p.file("02-02-ASSESSMENT.md"), null);
    },
  },
  {
    name: "12: import of an old verdict, then a reopen of S02",
    run: async (p, t) => {
      const worktree = project(t);
      worktree.create(() => {
        worktree.old("02-ASSESSMENT.md", "ASSESSMENT", "S02", "S02 verdict\n");
        verdict("02-ASSESSMENT.md", "S02 verdict\n", "pass");
      });
      p.create(() => {
        adoptCompleted();
        p.old("02-ASSESSMENT.md", "ASSESSMENT", null, "milestone assessment\n");
      });
      p.open();
      assert.equal(reconcileWorktreeDb(p.dbPath, worktree.dbPath).error, undefined);
      p.check();
      assert.deepEqual(p.names().filter((name) => name.includes("ASSESSMENT")), ["02-02-ASSESSMENT.md S02", "02-ASSESSMENT.md null"]);
      const reopened = await handleReopenSlice(
        { milestoneId: "M002", sliceId: "S02", reason: "test" }, p.base, internalExecutionInvocation("test/reopen/import"),
      );
      assert.equal("error" in reopened, false, JSON.stringify(reopened));
      assert.equal(p.row("02-ASSESSMENT.md"), "milestone assessment");
      assert.equal(p.file("02-ASSESSMENT.md"), "milestone assessment");
    },
  },
  ...(["slice", "milestone"] as const).map((kind) => ({
    name: `13: an old PASS parked next to a newer FAIL, then a ${kind} reopen`,
    run: async (p: Project) => {
      p.create(() => {
        adoptCompleted(kind === "milestone" ? "completed" : "ready");
        for (const [name, type, text, status, createdAt] of [
          ["02-ASSESSMENT.md", "ASSESSMENT", "old pass", "pass", "2026-08-01T00:00:00.000Z"],
          ["02-02-ASSESSMENT.md", "ASSESSMENT", "new fail", "fail", "2026-08-02T00:00:00.000Z"],
          ["02-02-ASSESSMENT-PRE3237.md", "ASSESSMENT-PRE3237", "ordinary file", "pass", "2026-07-01T00:00:00.000Z"],
        ] as const) {
          p.old(name, type, "S02", `${text}\n`);
          verdict(name, `${text}\n`, status, createdAt);
        }
      });
      p.open();
      const parked = parkedName(p, "ASSESSMENT");
      assert.equal(p.row(parked), "old pass");
      assert.equal(readUatGateVerdict("M002", "S02")?.verdict, "fail");
      const invocation = internalExecutionInvocation(`test/reopen/parked/${kind}`);
      const reopened = kind === "slice"
        ? await handleReopenSlice({ milestoneId: "M002", sliceId: "S02", reason: "test" }, p.base, invocation)
        : await handleReopenMilestone({ milestoneId: "M002", reason: "test" }, p.base, invocation);
      assert.equal("error" in reopened, false, JSON.stringify(reopened));
      p.texts.delete("new fail");
      p.texts.delete("ordinary file");
      p.check();
      assert.deepEqual(p.names().filter((name) => name.includes("ASSESSMENT")), [`${parked} S02`]);
      assert.equal(p.row(parked), "old pass");
      assert.equal(readUatGateVerdict("M002", "S02"), null);
    },
  })),
  {
    name: "14: the slice column has another text than the old SUMMARY row",
    run: async (p, t) => {
      const seed = (q: Project, full: boolean) => q.create(() => {
        setSliceSummaryMd("M002", "S02", "structured summary\n", "");
        q.old("02-SUMMARY.md", "SUMMARY", "S02", "corrected summary\n");
        // The full row has the same text: the render replaces it with the column.
        if (full) q.old("02-02-SUMMARY.md", "SUMMARY", "S02", "corrected summary\n");
      });
      const keepsBoth = async (q: Project) => {
        const parked = parkedName(q, "SUMMARY");
        await q.render();
        await q.render();
        assert.equal(q.row(parked), "corrected summary");
        assert.equal(q.file(parked), "corrected summary");
        assert.equal(q.row("02-02-SUMMARY.md"), "structured summary");
      };
      for (const full of [false, true]) {
        const q = project(t);
        seed(q, full);
        q.open();
        await keepsBoth(q);
        closeDatabase();
      }
      const worktree = project(t);
      seed(worktree, false);
      p.create(() => {});
      p.open();
      for (let run = 1; run <= 2; run += 1) {
        assert.equal(reconcileWorktreeDb(p.dbPath, worktree.dbPath).error, undefined);
        p.texts.add("corrected summary");
        await keepsBoth(p);
      }
    },
  },
  ...([["equal", "slice uat\n"], ["different in line ends and trailing space", "slice uat  \r\n\r\n"], ["empty", ""]] as const).map(([label, column]) => ({
    name: `15: the UAT column is ${label}: the row is renamed and its PASS stays live`,
    run: async (p: Project) => {
      p.create(() => {
        setSliceSummaryMd("M002", "S02", "", column);
        p.old("02-UAT.md", "UAT", "S02", "slice uat\n");
        p.old("02-ASSESSMENT.md", "ASSESSMENT", "S02", "pass\n");
        verdict("02-ASSESSMENT.md", "pass\n", "pass");
      });
      p.open();
      assert.deepEqual(p.names(), ["02-02-ASSESSMENT.md S02", "02-02-UAT.md S02"]);
      assert.equal(readUatGateVerdict("M002", "S02")?.verdict, "pass");
      p.texts.delete("slice uat"); // the render writes the column with its own white space
      await p.render();
      assert.equal(p.row("02-02-UAT.md")?.trim(), "slice uat");
      assert.equal(readUatGateVerdict("M002", "S02")?.verdict, "pass");
    },
  })),
  {
    name: "16: the UAT column has another text: the old UAT and its PASS are parked",
    run: async (p) => {
      p.create(() => {
        setSliceSummaryMd("M002", "S02", "", "new uat\n");
        p.old("02-UAT.md", "UAT", "S02", "old uat\n");
        p.old("02-ASSESSMENT.md", "ASSESSMENT", "S02", "old pass\n");
        verdict("02-ASSESSMENT.md", "old pass\n", "pass");
      });
      p.open();
      await p.render();
      await p.render();
      assert.equal(p.row(parkedName(p, "UAT")), "old uat");
      assert.equal(p.row("02-02-UAT.md"), "new uat");
      assert.equal(p.row(parkedName(p, "ASSESSMENT")), "old pass");
      assert.equal(readUatGateVerdict("M002", "S02"), null, "the check runs again");
      assert.equal(getSliceRunUatAssessmentRecordedAt("M002", "S02"), null);
    },
  },
  ...([["newer", "2026-09-03T00:00:00.000Z"], ["of the same time", "2026-09-02T00:00:00.000Z"]] as const).map(([label, createdAt]) => ({
    name: `17: a parked PASS that is ${label} does not hide the active FAIL`,
    run: async (p: Project) => {
      p.create(() => {
        p.old("02-02-ASSESSMENT.md", "ASSESSMENT", "S02", "fail-full\n");
        verdict("02-02-ASSESSMENT.md", "fail-full\n", "fail", "2026-09-02T00:00:00.000Z");
        p.old("02-ASSESSMENT.md", "ASSESSMENT", "S02", "pass-short\n");
        verdict("02-ASSESSMENT.md", "pass-short\n", "pass", createdAt);
      });
      p.open();
      assert.equal(p.row(parkedName(p, "ASSESSMENT")), "pass-short");
      assert.equal(readUatGateVerdict("M002", "S02")?.verdict, "fail");
      assert.equal(getSliceRunUatAssessmentRecordedAt("M002", "S02"), "2026-09-02T00:00:00.000Z");
    },
  })),
  {
    name: "18: an old PASS and a full ASSESSMENT note without a verdict, then a reopen",
    run: async (p) => {
      p.create(() => {
        adoptCompleted();
        p.old("02-ASSESSMENT.md", "ASSESSMENT", "S02", "old pass\n");
        verdict("02-ASSESSMENT.md", "old pass\n", "pass");
        p.old("02-02-ASSESSMENT.md", "ASSESSMENT", "S02", "ordinary note\n");
      });
      p.open();
      const parked = parkedName(p, "ASSESSMENT");
      assert.deepEqual(_getAdapter()!.prepare("SELECT path FROM assessments").all().map((row) => row["path"]), [`.gsd/${PHASE}/${parked}`]);
      assert.equal(readUatGateVerdict("M002", "S02"), null, "a parked PASS alone is no verdict");
      const reopened = await handleReopenSlice(
        { milestoneId: "M002", sliceId: "S02", reason: "test" }, p.base, internalExecutionInvocation("test/reopen/note"),
      );
      assert.equal("error" in reopened, false, JSON.stringify(reopened));
      p.check();
      assert.equal(p.row("02-02-ASSESSMENT.md"), "ordinary note");
      assert.equal(p.row(parked), "old pass");
    },
  },
  {
    name: "18b: the artifact and the verdict at one old name belong to two slices",
    run: async (p) => {
      p.create(() => {
        p.old("02-ASSESSMENT.md", "ASSESSMENT", "S02", "S02 note\n");
        insertAssessment({
          path: `.gsd/${PHASE}/02-ASSESSMENT.md`, milestoneId: "M002", sliceId: "S03", taskId: null, status: "pass", scope: "run-uat", fullContent: "S03 pass\n",
        });
      });
      p.open();
      assert.deepEqual(p.names(), ["02-02-ASSESSMENT.md S02"]);
      assert.equal(readUatGateVerdict("M002", "S02"), null);
      assert.equal(readUatGateVerdict("M002", "S03")?.verdict, "pass");
    },
  },
  {
    name: "19: the rewrite prompt does not call the old slice copy milestone context",
    run: async (p) => {
      p.create(() => {
        p.old("02-CONTEXT.md", "CONTEXT", "S02", "recovery-slice-context\n");
        p.old("02-02-CONTEXT.md", "CONTEXT", "S02", "real-slice-context\n");
      });
      p.open();
      assert.equal(p.file("02-CONTEXT.md"), "recovery-slice-context", "the old copy is still on disk");
      const prompt = () => buildRewriteDocsPrompt("M002", "M002", null, p.base, []);
      assert.doesNotMatch(await prompt(), /Milestone context \(reference only\)/);
      await p.render();
      assert.doesNotMatch(await prompt(), /Milestone context \(reference only\)/);
      p.old("02-CONTEXT.md", "CONTEXT", null, "milestone context\n");
      assert.match(await prompt(), /Milestone context \(reference only\): `\.gsd\/phases\/02-m002\/02-CONTEXT\.md`/);
    },
  },
  {
    name: "20: the parked name already has other text",
    run: async (p) => {
      const taken = "02-02-RESEARCH-PRE3237-C14C43B3.md"; // the hash of "only-copy"
      p.create(() => {
        p.old("02-RESEARCH.md", "RESEARCH", "S02", "only-copy\n");
        p.old("02-02-RESEARCH.md", "RESEARCH", "S02", "full saved\n");
        p.old(taken, "RESEARCH-PRE3237-C14C43B3", "S02", "unrelated recovery text\n");
      });
      p.open();
      const names = p.names();
      assert.equal(names.length, 3);
      assert.equal(p.row(taken), "unrelated recovery text");
      const second = p.rows().find((row) => row.text === "only-copy")!;
      assert.match(second.path, /^02-02-RESEARCH-PRE3237-[0-9A-F]{8}\.md$/);
      assert.equal(unparkedType(second.type), "RESEARCH");
      assert.equal(second.path, `02-02-${second.type}.md`);
      p.assertSecondRunChangesNothing();
      // The old row comes back, for example from an older release: the same name again.
      p.old("02-RESEARCH.md", "RESEARCH", "S02", "only-copy\n");
      p.makeOld();
      p.open();
      assert.deepEqual(p.names(), names);
      await p.render();
      await p.render();
      assert.deepEqual(p.names(), names);
      assert.equal(p.file(second.path), "only-copy");
    },
  },
];

function project(t: TestContext): Project {
  const created = new Project();
  t.after(() => {
    closeDatabase();
    clearPathCache();
    rmSync(created.base, { recursive: true, force: true });
  });
  return created;
}

for (const { name, run } of SEQUENCES) {
  test(`slice artifact names ${name}`, async (t) => {
    const p = project(t);
    await run(p, t);
    p.assertSecondRunChangesNothing();
  });
}
