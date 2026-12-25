// Project/App: gsd-pi
// File Purpose: Table test for #3237 with a real SQLite database. Older releases
// stored slice S02 of M002 under the milestone's name 02-SUFFIX.md. After the
// v52 step no slice row has a milestone's name, no upgrade, save, render, repair
// or import loses a text, and a UAT check runs again when its verdict is unclear.
// Random projects: slice-artifact-names-generated.test.ts.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";

import { readUatGateVerdict } from "../auto-dispatch.ts";
import { snapshotUnitTargetRows } from "../auto-liveness-backstop.ts";
import { buildRewriteDocsPrompt, buildValidateMilestonePrompt } from "../auto-prompts.ts";
import { checkEngineHealth, checkProjectionWork } from "../doctor-engine-checks.ts";
import type { DoctorIssue } from "../doctor-types.ts";
import { recordExecRun } from "../db/writers/exec-runs.ts";
import { adoptOrTransitionLifecycle } from "../db/writers/lifecycle-commands.ts";
import { internalExecutionInvocation } from "../execution-invocation.ts";
import {
  _getAdapter,
  _setMigrationFaultForTest,
  closeDatabase,
  executeDomainOperation,
  getLatestAssessmentByScope,
  getSliceRunUatAssessmentRecordedAt,
  getVerificationSummary,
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
import { handleReopenMilestone } from "../tools/reopen-milestone.ts";
import { handleReopenSlice } from "../tools/reopen-slice.ts";
import { handleValidateMilestone } from "../tools/validate-milestone.ts";
import { executeSummarySave, executeUatResultSave } from "../tools/workflow-tool-executors.ts";
import { checkNeedsRunUat } from "../uat-dispatch.ts";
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
    const wrong = this.rows().filter((row) => /^S\d+$/.test(row.slice ?? "") && row.path === `02-${row.type}.md`);
    assert.deepEqual(wrong, [], "no slice row has the milestone's name");
    const stored = new Set(this.rows().map((row) => row.text));
    for (const text of this.texts) assert.ok(stored.has(text), `lost from the database: ${text}`);
  }

  /** The saved UAT verdicts of S02. */
  verdicts(): string[] {
    return _getAdapter()!.prepare("SELECT path, status, full_content FROM assessments WHERE slice_id = 'S02' ORDER BY path").all()
      .map((row) => `${String(row["path"]).split("/").pop()} ${row["status"]} ${String(row["full_content"]).trim()}`);
  }

  parked(type: string): Row[] {
    const rows = this.rows().filter((row) => row.type.startsWith(`${type}-PRE3237-`));
    for (const row of rows) assert.match(row.path, new RegExp(`^02-02-${type}-PRE3237-[0-9A-F]{8}\\.md$`));
    return rows;
  }

  /** An old UAT, its ASSESSMENT text and its PASS: a plain project when the UAT column has the same text. */
  signOff(name = "02", text = "pass\n", status = "pass"): void {
    this.old(`${name}-ASSESSMENT.md`, "ASSESSMENT", "S02", text);
    verdict(`${name}-ASSESSMENT.md`, text, status);
  }

  /** What every reader of the UAT sign-off says. */
  async signOffReaders() {
    const db = _getAdapter()!;
    const uatRun = snapshotUnitTargetRows("run-uat", "M002/S02");
    return {
      gate: readUatGateVerdict("M002", "S02")?.verdict ?? null,
      recordedAt: getSliceRunUatAssessmentRecordedAt("M002", "S02"),
      counted: getVerificationSummary().assessments.total,
      latest: getLatestAssessmentByScope("M002", "run-uat") !== null,
      dispatch: (await checkNeedsRunUat(this.base, "M002", { uat_dispatch: true }))?.sliceId ?? null,
      // The receipt check of a merged Task needs both: a passing UAT gate and an exec run of the saved UAT run.
      receipt: [
        db.prepare("SELECT COUNT(*) AS n FROM quality_gates WHERE slice_id = 'S02' AND gate_id = 'UAT'").get()!["n"],
        db.prepare("SELECT COUNT(*) AS n FROM exec_runs WHERE slice_id = 'S02' AND attempt_ref IS NOT NULL").get()!["n"],
      ],
      attempts: db.prepare("SELECT COUNT(*) AS n FROM uat_retry_counters WHERE slice_id = 'S02'").get()!["n"],
      liveness: uatRun.ok ? uatRun.hash : uatRun.error,
    };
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

const verdict = (path: string, text: string, status: string, createdAt = "2026-09-01T00:00:00.000Z") => insertAssessment({
  path: `.gsd/${PHASE}/${path}`, milestoneId: "M002", sliceId: "S02", taskId: null, status, scope: "run-uat", fullContent: text, createdAt,
});

const RERUN = "M002/S02 had more than one UAT text or verdict from an older release. Its UAT check runs again. The old texts are kept as *-PRE3237-*.md.";
const NOW_FREE = { gate: null, recordedAt: null, counted: 0, latest: false, dispatch: "S02", receipt: [0, 0], attempts: 0 };

/** The rows that a passing run-uat run leaves beside its verdict. */
function uatRunRows(): void {
  _getAdapter()!.exec(`
    INSERT INTO quality_gates (milestone_id, slice_id, gate_id, status, verdict) VALUES ('M002', 'S02', 'UAT', 'complete', 'pass');
    INSERT INTO uat_retry_counters VALUES ('M002', 'S02', 1, '');
    INSERT INTO exec_runs (id, kind, runtime, command, cwd, timed_out, aborted, started_at, duration_ms, output_hash, milestone_id, slice_id, attempt_ref)
      VALUES ('run', 'uat_exec', 'bash', 'true', '', 0, 0, '', 1, '', 'M002', 'S02', 'uat-run')`);
}

/** Open the old project and return the lines that tell the user about a repeated check. */
function openAndReadReruns(p: Project): string[] {
  drainLogs();
  p.open();
  return drainLogs().map((entry) => entry.message).filter((message) => message.includes("check runs again"));
}

/** Import `worktree` and return the lines that the preview shows for a repeated check. */
function importInto(p: Project, worktree: Project): string[] {
  const preview = reconcileWorktreeDb(p.dbPath, worktree.dbPath, { preview: true });
  const done = reconcileWorktreeDb(p.dbPath, worktree.dbPath, { confirmed: preview });
  assert.equal(done.error, undefined);
  for (const text of worktree.texts) p.texts.add(text);
  p.check();
  return preview.conflicts.filter((line) => line.includes("check runs again"));
}

/** An ASSESSMENT with browser evidence, as gsd_uat_result_save writes it. */
const PASS = "---\nverdict: PASS\n---\n\n| Check | Mode | Result | Evidence |\n| --- | --- | --- | --- |\n| Button | browser | PASS | browser:https://example.test/uat |\n";
const HEADER = "# S02: Second — UAT\n\n**Milestone:** M002\n**Written:** 2026-09-01T00:00:00.000Z\n\n";
const UAT = "# UAT\n\n- UAT mode: artifact-driven\n";

/** Each reason for a repeated check alone, on a project that has nothing else against its PASS. */
const DOUBTS: Array<[name: string, seed: (p: Project) => void]> = [
  ["the UAT column has another text", (p) => { p.signOff(); p.old("02-UAT.md", "UAT", "S02", "old uat\n"); }],
  // Accepted limit: complete-slice saves the same UAT with this header, so a valid PASS is checked once more.
  ["the UAT column has the same text below the header of complete-slice", (p) => {
    p.signOff();
    p.old("02-UAT.md", "UAT", "S02", UAT);
    setSliceSummaryMd("M002", "S02", "", `${HEADER}${UAT}\n`);
  }],
  ["the full UAT row has another text", (p) => {
    p.signOff();
    setSliceSummaryMd("M002", "S02", "", "");
    p.old("02-UAT.md", "UAT", "S02", UAT);
    p.old("02-02-UAT.md", "UAT", "S02", "other uat\n");
  }],
  ["an old PASS and a FAIL under the full name", (p) => { p.signOff(); p.signOff("02-02", "fail\n", "fail"); }],
  ["a PASS and a FAIL with the same text", (p) => { p.signOff(); p.signOff("02-02", "pass\n", "fail"); }],
  ["an old PASS beside another note under the full name", (p) => { p.signOff(); p.old("02-02-ASSESSMENT.md", "ASSESSMENT", "S02", "note\n"); }],
  ["an old PASS without its text", () => verdict("02-ASSESSMENT.md", "pass\n", "pass")],
  ["a verdict without a text, and a note in an old folder", (p) => {
    verdict("02-ASSESSMENT.md", "", "pass");
    insertArtifact({ path: "phases/02-old/02-02-ASSESSMENT.md", artifact_type: "ASSESSMENT", milestone_id: "M002", slice_id: "S02", task_id: null, full_content: "note\n" });
  }],
  // The folder name once decided this: "02-a-old" and "02-z-old" are read before and after "02-m002".
  ...["02-a-old", "02-z-old"].map((dir): [string, (p: Project) => void] => [`an old UAT that differs, and the PASS in the folder ${dir}`, (p) => {
    p.old("02-UAT.md", "UAT", "S02", "old uat\n");
    p.old(`../${dir}/02-ASSESSMENT.md`, "ASSESSMENT", "S02", "pass\n", false);
    _getAdapter()!.exec(`UPDATE artifacts SET path = 'phases/${dir}/02-ASSESSMENT.md' WHERE path LIKE '%/02-ASSESSMENT.md'`);
    verdict("02-ASSESSMENT.md", "pass\n", "pass");
    _getAdapter()!.exec(`UPDATE assessments SET path = '.gsd/phases/${dir}/02-ASSESSMENT.md'`);
  }]),
  ["a PASS under the full name, an old UAT with the same text, and a note in an old folder", (p) => {
    p.signOff("02-02");
    p.old("02-UAT.md", "UAT", "S02", UAT);
    insertArtifact({ path: "phases/02-old/02-02-ASSESSMENT.md", artifact_type: "ASSESSMENT", milestone_id: "M002", slice_id: "S02", task_id: null, full_content: "note\n" });
  }],
];

const BROWSER_DEMO = "Open index.html in a browser and click the button";

/** S02 and S03 need a UAT in a browser, and M002 can be validated. Call it in the seed of a project. */
function needBrowser(p: Project): void {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: p.base, stdio: "ignore" });
  writeFileSync(join(p.base, ".gitignore"), ".gsd/\n");
  git("init", "--initial-branch=main");
  git("add", ".gitignore");
  git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "fixture");
  adoptCompleted();
  uatInBrowser();
}

/** What a PASS of the milestone validation says about the saved evidence, and what its prompt shows and offers. */
async function validation(p: Project, key: string) {
  const prompt = await buildValidateMilestonePrompt("M002", "M002", p.base);
  const result = await handleValidateMilestone({
    milestoneId: "M002", verdict: "pass", remediationRound: 0, successCriteriaChecklist: "- [x] All pass", sliceDeliveryAudit: "| S02 | delivered |",
    crossSliceIntegration: "No issues", requirementCoverage: "All covered", verdictRationale: "All pass",
  }, p.base, { invocation: internalExecutionInvocation(`test/validate/${key}`) });
  return {
    result: "error" in result ? /Missing: [^.]*/.exec(result.error)?.[0] ?? result.error : result.verdict,
    shown: [...new Set(prompt.match(/S0\d Assessment(?= \(excerpt)/g))],
    offered: [...new Set(prompt.match(/02-0\d-ASSESSMENT\.md/g))],
  };
}
const ONLY_S03 = { result: "Missing: S02", shown: ["S03 Assessment"], offered: ["02-03-ASSESSMENT.md"] };
const BOTH = { result: "pass", shown: ["S02 Assessment", "S03 Assessment"], offered: ["02-02-ASSESSMENT.md", "02-03-ASSESSMENT.md"] };

/** The ledger row of an earlier UAT run of S02. */
const oldUatRun = (at = "2026-09-01T00:00:00.000Z") => _getAdapter()!.exec(`INSERT INTO gate_runs
  (trace_id, turn_id, gate_id, gate_type, unit_type, milestone_id, slice_id, outcome, attempt, evaluated_at)
  VALUES ('uat:M002:S02', 'old-run', 'UAT', 'uat', 'run-uat', 'M002', 'S02', 'pass', 1, '${at}')`);

/** The records of a removed sign-off. */
const removals = () => _getAdapter()!.prepare("SELECT COUNT(*) AS n FROM gate_runs WHERE gate_type = 'uat-removed'").get()!["n"];

const REMOVED_AT = Date.parse("2026-12-01T00:00:00.000Z");
const uatInBrowser = () => _getAdapter()!.exec(`UPDATE slices SET demo = '${BROWSER_DEMO}'`);

/** The seed of a project whose PASS the upgrade removes at REMOVED_AT. The clock of the older release was `clock` minutes off. */
function removedLater(p: Project, t: TestContext, text: string, clock: number): void {
  t.mock.timers.reset();
  t.mock.timers.enable({ apis: ["Date"], now: REMOVED_AT });
  const at = new Date(REMOVED_AT + clock * 60_000).toISOString();
  setSliceSummaryMd("M002", "S02", "", UAT);
  p.old("02-UAT.md", "UAT", "S02", "old uat\n");
  oldUatRun(at);
  verdict("02-02-ASSESSMENT.md", text, "pass", at);
  for (const nn of ["02", "03"]) p.write(`02-${nn}-ASSESSMENT.md`, PASS); // S03 has only this file
}

/** The UAT check of S02 runs again. */
async function saveNewResult(p: Project, verdict: "PASS" | "FAIL"): Promise<void> {
  const exec = join(p.base, ".gsd", "exec");
  const run = { id: "new-run", runtime: "bash", exit_code: 0, signal: null, started_at: new Date().toISOString(), duration_ms: 1 } as const;
  mkdirSync(exec, { recursive: true });
  for (const stream of ["stdout", "stderr"]) writeFileSync(join(exec, `new-run.${stream}`), "");
  writeFileSync(join(exec, "new-run.meta.json"), JSON.stringify({
    ...run, timed_out: false, aborted: false, stdout_bytes: 0, stderr_bytes: 0, stdout_truncated: false, stderr_truncated: false,
    stdout_path: join(exec, "new-run.stdout"), stderr_path: join(exec, "new-run.stderr"),
  }));
  recordExecRun({
    ...run, kind: "uat_exec", command: "true", cwd: p.base, timedOut: false, aborted: false, output_hash: `sha256:${createHash("sha256").digest("hex")}`,
    milestoneId: "M002", sliceId: "S02", checkId: "UAT-01",
  });
  const saved = await executeUatResultSave({
    milestoneId: "M002", sliceId: "S02", uatType: "browser-executable", verdict, notes: "New result.",
    checks: [{
      id: "UAT-01", description: "The button works", mode: "browser", result: verdict, notes: "ok",
      evidence: [{ kind: "gsd_uat_exec", ref: "new-run" }, { kind: "browser", ref: "https://example.test/uat/new" }],
    }],
  } as Parameters<typeof executeUatResultSave>[0], p.base);
  assert.notEqual(saved.isError, true, JSON.stringify(saved.content));
}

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
    },
  },
  {
    name: "2: the old and the full text differ, then render and repair",
    run: async (p) => {
      p.create(() => {
        p.old("02-RESEARCH.md", "RESEARCH", "S02", "old research\n");
        p.old("02-02-RESEARCH.md", "RESEARCH", "S02", "new research\n");
      });
      p.open();
      const [parked, ...more] = p.parked("RESEARCH");
      assert.deepEqual(more, []);
      await p.render();
      await p.doctor(true);
      assert.deepEqual(p.files(), [parked!.path, "02-02-RESEARCH.md"].sort());
      assert.equal(p.file(parked!.path), "old research");
      assert.equal(p.file("02-02-RESEARCH.md"), "new research");
      p.delete(parked!.path);
      await p.doctor(true);
      assert.equal(p.row(parked!.path), "old research", "repair never removes a parked text");
      assert.equal(p.names().length, 2, "the render adds no second parked row");
    },
  },
  {
    name: "3: milestone save first, then a different slice save, two renders",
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
  ...([["equal", UAT], ["different in line ends and trailing space", UAT.replace(/\n/g, "  \r\n")], ["empty", ""]] as const).map(([label, column]) => ({
    name: `4: a plain project, the UAT column is ${label}: the PASS stays and no check runs`,
    run: async (p: Project) => {
      p.create(() => {
        setSliceSummaryMd("M002", "S02", "", column);
        p.old("02-UAT.md", "UAT", "S02", UAT);
        p.signOff("02", PASS);
        uatRunRows();
      });
      assert.deepEqual(openAndReadReruns(p), []);
      assert.deepEqual(p.verdicts(), [`02-02-ASSESSMENT.md pass ${PASS.trim()}`]);
      assert.equal(removals(), 0);
      const { liveness: _hash, ...readers } = await p.signOffReaders();
      const live = { gate: "pass", recordedAt: "2026-09-01T00:00:00.000Z", counted: 1, latest: true, dispatch: null, receipt: [1, 1], attempts: 1 };
      assert.deepEqual(readers, live);
      assert.match(await buildValidateMilestonePrompt("M002", "M002", p.base), /### S02 Assessment[^#]*Verdict:\*\* `PASS/, "before the first render");
      p.texts.delete(UAT.trim()); // the render writes the column with its own white space
      await p.render();
      assert.equal(p.file("02-02-UAT.md")?.replace(/[ \r]+$/gm, ""), UAT.trim());
      assert.match(await buildValidateMilestonePrompt("M002", "M002", p.base), /### S02 Assessment/);
    },
  })),
  ...DOUBTS.map(([name, seed]) => ({
    name: `5: ${name}: the check runs again and no text is lost`,
    run: async (p: Project) => {
      p.create(() => {
        setSliceSummaryMd("M002", "S02", "", UAT);
        uatRunRows();
        seed(p);
      });
      assert.deepEqual(openAndReadReruns(p), [RERUN]);
      const { liveness, ...readers } = await p.signOffReaders();
      assert.deepEqual(readers, NOW_FREE, "every reader sees no sign-off");
      _getAdapter()!.exec("SAVEPOINT parked; DELETE FROM artifacts WHERE artifact_type LIKE '%-PRE3237-%'");
      assert.equal((await p.signOffReaders()).liveness, liveness, "no reader depends on a parked row");
      _getAdapter()!.exec("ROLLBACK TO parked; RELEASE parked");
    },
  })),
  // The clock of the older release and of the new check, in minutes from the removal.
  ...([["its text", PASS, 5], ["its text", PASS, 1], ["its text", PASS, 0], ["its text", PASS, -1], ["an empty text", "", 5]] as const).map(([label, text, clock]) => ({
    name: `6: a PASS with ${label}, saved at ${clock} min and removed at 0, counts nowhere`,
    run: async (p: Project, t: TestContext) => {
      p.create(() => { needBrowser(p); removedLater(p, t, text, clock); });
      _setMigrationFaultForTest(true);
      try { assert.throws(() => openDatabase(p.dbPath), /migration fault/); } finally { _setMigrationFaultForTest(false); closeDatabase(); }
      const raw = new DatabaseSync(p.dbPath);
      const count = (sql: string) => raw.prepare(`SELECT COUNT(*) AS n FROM ${sql}`).get()!["n"];
      assert.deepEqual([count("schema_version WHERE version > 51"), count("assessments"), count("gate_runs WHERE gate_type = 'uat-removed'")], [0, 1, 0], "stopped inside the step");
      raw.close();
      assert.deepEqual(openAndReadReruns(p), [RERUN]);
      assert.deepEqual(await validation(p, "open"), ONLY_S03, "before a render");
      await p.render();
      assert.deepEqual(await validation(p, "render"), ONLY_S03, "after a render");
      await p.doctor(true);
      assert.deepEqual(await validation(p, "repair"), ONLY_S03, "after a repair");
      const [copy, runs, empty] = [project(t), project(t), project(t)];
      copy.create(() => { uatInBrowser(); removedLater(copy, t, text, clock); });
      runs.create(() => { uatInBrowser(); oldUatRun("2027-01-01T00:00:00.000Z"); }); // a newer run without a verdict row
      empty.create(() => { uatInBrowser(); verdict("02-02-ASSESSMENT.md", "", "pass"); });
      p.open();
      for (const [name, worktree] of Object.entries({ copy, "the same copy": copy, runs, empty })) {
        // The low-level import can read the file of a worktree again; the command moves it aside.
        importInto(p, worktree);
        assert.deepEqual(await validation(p, `import ${name}`), ONLY_S03, `after an import: ${name}`);
      }
      assert.equal(removals(), 1, "one record, also after the same import again");
      await p.save("ASSESSMENT", "S02", "note\n");
      insertArtifact({ path: "milestones/M002/slices/S02/S02-ASSESSMENT.md", artifact_type: "ASSESSMENT", milestone_id: "M002", slice_id: "S02", task_id: null, full_content: PASS });
      p.write("02-02-ASSESSMENT.md", PASS);
      assert.deepEqual(await validation(p, "note"), ONLY_S03, "a saved note or another ASSESSMENT row is no verdict");
    },
  })),
  ...(["PASS", "FAIL"] as const).flatMap((result) => [0, -1, -5, 1].map((clock) => ({
    name: `6: a new ${result}, saved at ${clock} min when the old PASS was removed at 0, is the only evidence`,
    run: async (p: Project, t: TestContext) => {
      p.create(() => { needBrowser(p); removedLater(p, t, PASS, 5); });
      p.open();
      t.mock.timers.setTime(REMOVED_AT + clock * 60_000);
      await saveNewResult(p, result);
      assert.equal(_getAdapter()!.prepare("SELECT MAX(attempt) AS n FROM gate_runs").get()!["n"], 2);
      const expected = { ...BOTH, result: result === "PASS" ? "pass" : "Missing: S02" };
      assert.deepEqual(await validation(p, "new"), expected);
      assert.match(await buildValidateMilestonePrompt("M002", "M002", p.base), new RegExp(`### S02 Assessment[^#]*Verdict:\\*\\* \`${result}`));
      p.write("02-02-ASSESSMENT.md", PASS);
      assert.deepEqual(await validation(p, "old file"), expected, "with the old file put back");
      const reopened = await handleReopenSlice({ milestoneId: "M002", sliceId: "S02", reason: "test" }, p.base, internalExecutionInvocation("test/reopen/new"));
      assert.equal("error" in reopened, false, JSON.stringify(reopened));
      p.write("02-02-ASSESSMENT.md", PASS);
      assert.deepEqual(await validation(p, "reopen"), ONLY_S03, "after a reopen, with the old file put back");
    },
  }))),
  {
    name: "6: after a removal the prompt lists the ASSESSMENT file only when a verdict text is saved",
    run: async (p, t) => {
      const listed = async () => {
        const [, list] = (await buildValidateMilestonePrompt("M002", "M002", p.base)).split("### On-demand Validation Artifacts");
        return [...list!.matchAll(/^- `\S*(02-0\d-ASSESSMENT\.md)`$/gm)].map((match) => match[1]);
      };
      p.create(() => { needBrowser(p); removedLater(p, t, PASS, 5); });
      p.open();
      assert.deepEqual(await listed(), ["02-03-ASSESSMENT.md"], "no verdict");
      verdict("02-02-ASSESSMENT.md", "", "pass");
      assert.deepEqual(await listed(), ["02-03-ASSESSMENT.md"], "a verdict with an empty text");
      await saveNewResult(p, "PASS");
      assert.deepEqual(await listed(), ["02-02-ASSESSMENT.md", "02-03-ASSESSMENT.md"], "a new PASS");
    },
  },
  ...([true, false] as const).map((saved) => ({
    name: `6: import of a worktree with a record into a project with ${saved ? "a saved verdict: it counts" : "only a file: the check runs again"}`,
    run: async (p: Project, t: TestContext) => {
      const worktree = project(t);
      worktree.create(() => { uatInBrowser(); removedLater(worktree, t, PASS, 5); });
      worktree.open();
      p.create(() => {
        needBrowser(p);
        for (const nn of ["02", "03"]) p.write(`02-${nn}-ASSESSMENT.md`, PASS);
        if (saved) p.signOff("02-02", PASS);
      });
      p.open();
      assert.deepEqual(await validation(p, "own"), BOTH);
      importInto(p, worktree);
      assert.equal(removals(), 1);
      assert.deepEqual(await validation(p, "import"), saved ? BOTH : ONLY_S03);
    },
  })),
  {
    name: "6: a project that never had a saved verdict keeps its file as evidence, also when old notes are parked",
    run: async (p) => {
      p.create(() => {
        needBrowser(p);
        oldUatRun(); // no record of a removal
        for (const dir of ["02-older", "02-other"]) {
          insertArtifact({ path: `phases/${dir}/02-ASSESSMENT.md`, artifact_type: "ASSESSMENT", milestone_id: "M002", slice_id: "S02", task_id: null, full_content: `${dir} note\n` });
        }
        for (const nn of ["02", "03"]) p.write(`02-${nn}-ASSESSMENT.md`, PASS);
      });
      assert.deepEqual(openAndReadReruns(p), []);
      assert.equal(p.rows().filter((row) => row.type.startsWith("ASSESSMENT-PRE3237-")).length, 2);
      assert.deepEqual(await validation(p, "open"), BOTH, "before a render");
      await p.render();
      assert.deepEqual(await validation(p, "render"), BOTH, "after a render");
    },
  },
  {
    name: "7: import of an old worktree: texts differ, and the parked name is taken only in the project",
    run: async (p, t) => {
      const taken = "02-02-RESEARCH-PRE3237-C14C43B3.md"; // the hash of "only-copy"
      const worktree = project(t);
      worktree.create(() => {
        worktree.old("02-RESEARCH.md", "RESEARCH", "S02", "only-copy\n");
        worktree.old("02-02-RESEARCH.md", "RESEARCH", "S02", "worktree research\n");
      });
      p.create(() => {
        p.old("02-RESEARCH.md", "RESEARCH", null, "milestone research\n");
        p.old(taken, "RESEARCH-PRE3237-C14C43B3", "S02", "unrelated recovery text\n");
      });
      p.open();
      for (let run = 1; run <= 2; run += 1) {
        assert.deepEqual(importInto(p, worktree), []);
        assert.equal(p.row("02-RESEARCH.md"), "milestone research");
        assert.equal(p.row("02-02-RESEARCH.md"), "worktree research");
        assert.equal(p.row(taken), "unrelated recovery text");
        assert.deepEqual(p.parked("RESEARCH").map((row) => row.text).sort(), ["only-copy", "unrelated recovery text"]);
      }
    },
  },
  {
    name: "8: import of an old PASS beside another note: the preview names the check, a stopped import changes nothing",
    run: async (p, t) => {
      const worktree = project(t);
      worktree.create(() => { worktree.signOff(); uatRunRows(); });
      p.create(() => p.old("02-02-ASSESSMENT.md", "ASSESSMENT", "S02", "note\n"));
      p.open();
      const before = [p.names(), p.verdicts()];
      const preview = reconcileWorktreeDb(p.dbPath, worktree.dbPath, { preview: true });
      assert.deepEqual(preview.conflicts, [RERUN]);
      assert.match(String(reconcileWorktreeDb(p.dbPath, worktree.dbPath, { confirmed: { ...preview, artifacts: 9 } }).error), /nothing was imported/);
      assert.deepEqual([p.names(), p.verdicts()], before);
      assert.deepEqual(importInto(p, worktree), [RERUN]);
      assert.deepEqual(p.verdicts(), []);
      assert.equal(p.row("02-02-ASSESSMENT.md"), "note");
      assert.deepEqual(p.parked("ASSESSMENT").map((row) => row.text), ["pass"]);
      assert.equal(_getAdapter()!.prepare("SELECT COUNT(*) AS n FROM quality_gates WHERE gate_id = 'UAT'").get()!["n"], 0);
    },
  },
  ...(["upgrade", "import"] as const).map((action) => ({
    name: `8: ${action} of an old PASS when an assessment of another scope has the path: it stays, and the check runs again`,
    run: async (p: Project, t: TestContext) => {
      const old = action === "upgrade" ? p : project(t);
      old.create(() => {
        setSliceSummaryMd("M002", "S02", "", UAT);
        old.signOff();
        uatRunRows();
        insertAssessment({
          path: `.gsd/${PHASE}/02-02-ASSESSMENT.md`, milestoneId: "M002", sliceId: "S02", taskId: null, status: "pass", scope: "backfill", fullContent: "historical note\n",
        });
      });
      if (action === "upgrade") {
        assert.deepEqual(openAndReadReruns(p), [RERUN]);
      } else {
        p.create(() => setSliceSummaryMd("M002", "S02", "", UAT));
        p.open();
        assert.deepEqual(importInto(p, old), [RERUN]);
        assert.deepEqual(importInto(p, old), [RERUN]);
      }
      assert.deepEqual(p.verdicts(), ["02-02-ASSESSMENT.md pass historical note"]);
      assert.deepEqual(p.parked("ASSESSMENT").map((row) => row.text), ["pass"]);
      assert.equal(readUatGateVerdict("M002", "S02"), null);
      assert.equal((await checkNeedsRunUat(p.base, "M002", { uat_dispatch: true }))?.sliceId ?? null, "S02");
    },
  })),
  {
    // Accepted limit, the same for every slice on main: a worktree row with the
    // slice's full name replaces the project row, and the PASS beside it stays.
    name: "9: import of another note under the full name: S02 and S03 end the same, and the PASS text is not lost",
    run: async (p, t) => {
      const worktree = project(t);
      const both = (q: Project, text: string, withVerdict: boolean) => {
        for (const [slice, nn] of [["S02", "02"], ["S03", "03"]] as const) {
          q.old(`02-${nn}-ASSESSMENT.md`, "ASSESSMENT", slice, text);
          if (withVerdict) insertAssessment({ path: `.gsd/${PHASE}/02-${nn}-ASSESSMENT.md`, milestoneId: "M002", sliceId: slice, taskId: null, status: "pass", scope: "run-uat", fullContent: text });
        }
      };
      worktree.create(() => both(worktree, "note\n", false));
      p.create(() => both(p, "pass\n", true));
      p.open();
      p.texts.clear();
      assert.deepEqual(importInto(p, worktree), []);
      for (const slice of ["S02", "S03"]) {
        assert.equal(p.rows().find((row) => row.slice === slice)?.text, "note");
        assert.equal(readUatGateVerdict("M002", slice)?.verdict, "pass");
        assert.equal(_getAdapter()!.prepare("SELECT full_content AS t FROM assessments WHERE slice_id = ?").get(slice)!["t"], "pass\n");
      }
    },
  },
  {
    name: "10: the step records v52, keeps a backup, tells the user once and can be stopped",
    run: async (p) => {
      p.create(() => {
        p.old("02-CONTEXT.md", "CONTEXT", "S02", "old context\n");
        p.old("02-RESEARCH.md", "RESEARCH", "S02", "old research\n");
      });
      const version = () => _getAdapter()!.prepare("SELECT MAX(version) AS v FROM schema_version").get()?.["v"];
      _setMigrationFaultForTest(true);
      try { assert.throws(() => openDatabase(p.dbPath), /migration fault/); } finally { _setMigrationFaultForTest(false); }
      closeDatabase();
      drainLogs();
      p.open();
      const moved = drainLogs().map((entry) => entry.message).filter((message) => message.startsWith("Moved "));
      assert.deepEqual(moved.map((message) => message.replace(/backup-v51\S*\. /, "backup-v51. ")), [
        "Moved 2 slice artifact(s) that an older release stored under a milestone file name: " +
        "02-CONTEXT.md → 02-02-CONTEXT.md, 02-RESEARCH.md → 02-02-RESEARCH.md. Backup: gsd.db.backup-v51. " +
        "Run /gsd rebuild markdown to write the files now.",
      ]);
      assert.equal(version(), VERSION);
      closeDatabase();
      p.open();
      assert.deepEqual(drainLogs().filter((entry) => entry.message.startsWith("Moved ")), []);

      // Restore the backup, work on, upgrade again: the message names a backup with this work.
      closeDatabase();
      for (const sidecar of ["-wal", "-shm"]) rmSync(`${p.dbPath}${sidecar}`, { force: true });
      copyFileSync(`${p.dbPath}.backup-v51`, p.dbPath);
      writeFileSync(`${p.dbPath}.backup-v51`, "an older backup");
      p.open();
      const named = / Backup: (\S+)\. Run /.exec(drainLogs().find((entry) => entry.message.startsWith("Moved "))!.message)![1]!;
      assert.notEqual(readFileSync(join(p.base, ".gsd", named), "utf-8"), "an older backup");
    },
  },
  {
    name: "11: rows that stay as they are: S03 with 03-PLAN.md, R01, milestone rows and a slice id that no release writes",
    run: async (p) => {
      p.create(() => {
        for (const [id, sequence] of [["R01", 4], ["../x", 5], ["S02-../x", 6]] as const) {
          insertSlice({ id, milestoneId: "M002", title: "Extra", status: "complete", risk: "low", depends: [], sequence });
        }
        p.old("03-PLAN.md", "PLAN", "S03", "short plan\n");
        p.old("02-R01-RESEARCH.md", "RESEARCH", "R01", "extra research\n");
        p.old("02-02-RESEARCH.md", "RESEARCH", "S02", "slice research\n");
        p.old("02-RESEARCH.md", "RESEARCH", null, "milestone research\n");
        p.old("02-ROADMAP-ASSESSMENT.md", "ASSESSMENT", "S02", "roadmap assessment\n");
        p.old("02-SPEC.md", "SPEC", "../x", "strange id\n", false);
        p.old("02-CONTEXT.md", "CONTEXT", "S02-../x", "strange id 2\n", false);
      });
      openDatabase(p.dbPath);
      p.assertSecondRunChangesNothing();
      assert.deepEqual(p.names(), [
        "02-02-RESEARCH.md S02", "02-CONTEXT.md S02-../x", "02-R01-RESEARCH.md R01", "02-RESEARCH.md null",
        "02-ROADMAP-ASSESSMENT.md S02", "02-SPEC.md ../x", "03-PLAN.md S03",
      ]);
    },
  },
  ...(["AI-SPEC,SPEC", "SPEC,AI-SPEC"].map((order) => ({
    name: `12: save ${order.replace(",", " then ")} for S02 and S03`,
    run: async (p: Project) => {
      p.create(() => p.old("02-SPEC.md", "SPEC", null, "milestone spec\n"));
      p.open();
      for (const slice of ["S02", "S03"]) {
        for (const type of order.split(",")) await p.save(type, slice, `${slice} ${type}\n`);
      }
      for (const [slice, nn] of [["S02", "02"], ["S03", "03"]]) {
        for (const type of ["SPEC", "AI-SPEC"]) assert.equal(p.file(`02-${nn}-${type}.md`), `${slice} ${type}`);
      }
    },
  }))),
  ...(["slice", "milestone"] as const).map((kind) => ({
    name: `13: a ${kind} reopen removes the moved verdict and keeps parked texts and the milestone's own assessment`,
    run: async (p: Project) => {
      p.create(() => {
        adoptCompleted(kind === "milestone" ? "completed" : "ready");
        p.signOff();
        p.old("02-CONTEXT.md", "CONTEXT", "S02", "old context\n");
        p.old("02-02-CONTEXT.md", "CONTEXT", "S02", "new context\n");
      });
      p.open();
      p.old("02-ASSESSMENT.md", "ASSESSMENT", null, "milestone assessment\n");
      const invocation = internalExecutionInvocation(`test/reopen/${kind}`);
      const reopened = kind === "slice"
        ? await handleReopenSlice({ milestoneId: "M002", sliceId: "S02", reason: "test" }, p.base, invocation)
        : await handleReopenMilestone({ milestoneId: "M002", reason: "test" }, p.base, invocation);
      assert.equal("error" in reopened, false, JSON.stringify(reopened));
      p.texts.delete("pass"); // the reopen removes the verdict of S02 and its text
      p.check();
      assert.deepEqual(p.verdicts(), []);
      assert.deepEqual(p.names().filter((name) => name.includes("ASSESSMENT")), ["02-ASSESSMENT.md null"]);
      assert.deepEqual(p.parked("CONTEXT").map((row) => row.text), ["old context"]);
    },
  })),
  {
    name: "14: the slice column has another text than the old SUMMARY row",
    run: async (p) => {
      p.create(() => {
        setSliceSummaryMd("M002", "S02", "structured summary\n", "");
        p.old("02-SUMMARY.md", "SUMMARY", "S02", "corrected summary\n");
        // The full row has the same text: the render replaces it with the column.
        p.old("02-02-SUMMARY.md", "SUMMARY", "S02", "corrected summary\n");
      });
      p.open();
      await p.render();
      await p.render();
      assert.equal(p.file(p.parked("SUMMARY")[0]!.path), "corrected summary");
      assert.equal(p.row("02-02-SUMMARY.md"), "structured summary");
    },
  },
  {
    name: "15: the rewrite prompt does not call the old slice copy milestone context",
    run: async (p) => {
      p.create(() => p.old("02-CONTEXT.md", "CONTEXT", "S02", "slice context\n"));
      p.open();
      assert.equal(p.file("02-CONTEXT.md"), "slice context", "the old copy is still on disk");
      const prompt = () => buildRewriteDocsPrompt("M002", "M002", null, p.base, []);
      assert.doesNotMatch(await prompt(), /Milestone context \(reference only\)/);
      p.old("02-CONTEXT.md", "CONTEXT", null, "milestone context\n");
      assert.match(await prompt(), /Milestone context \(reference only\): `\.gsd\/phases\/02-m002\/02-CONTEXT\.md`/);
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
