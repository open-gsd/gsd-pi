// Project/App: gsd-pi
// File Purpose: Generated test for #3237. Random v51 projects go through the v52
// step and a real worktree import. Every text is counted before and after, and an
// independent rule, read from the input only, says when a UAT verdict may stay.
//
// More projects: SLICE_NAME_PROJECTS=20000 SLICE_NAME_SEED=7 node --test <this file>

import assert from "node:assert/strict";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { _getAdapter, closeDatabase, insertMilestone, insertSlice, isUatSignOffRemoved, openDatabase, reconcileWorktreeDb } from "../gsd-db.ts";
import { normalizeSliceArtifactNames } from "../db/writers/slice-artifact-names.ts";
import { drainLogs } from "../workflow-logger.ts";

const PROJECTS = Number(process.env.SLICE_NAME_PROJECTS ?? 300);
const SEED = Number(process.env.SLICE_NAME_SEED ?? 1);
const DIRS = ["02-m002", "02-z-old", "02-a-old"];
const PARKED = /-PRE3237-[0-9A-F]{8}$/;
const TAKEN = "RESEARCH-PRE3237-C14C43B3"; // the name that "only-copy" gets

interface Text { path: string; type: string; slice: string | null; text: string }
interface Verdict { path: string; slice: string; status: string; text: string }
interface State { rows: Text[]; verdicts: Verdict[]; others: Verdict[]; uat: Record<string, string>; gates: string[] }
type Query = (sql: string) => Array<Record<string, unknown>>;

/** The text that counts: no state stamp, no white space at line ends, no empty last lines. */
const plain = (text: unknown): string =>
  String(text ?? "").replace(/<!-- gsd:state-version=\S+ -->\s*$/, "").replace(/[ \t]*\r?\n/g, "\n").trimEnd();

function read(query: Query): State {
  const assessments = (scope: string): Verdict[] => query(`SELECT * FROM assessments WHERE scope ${scope} 'run-uat' ORDER BY path`).map((row) => ({
    path: String(row["path"]).slice(".gsd/".length), slice: String(row["slice_id"]), status: String(row["status"]), text: plain(row["full_content"]),
  }));
  return {
    rows: query("SELECT * FROM artifacts ORDER BY path").map((row) => ({
      path: String(row["path"]), type: String(row["artifact_type"]), slice: row["slice_id"] as string | null, text: plain(row["full_content"]),
    })),
    verdicts: assessments("="),
    others: assessments("<>"),
    uat: Object.fromEntries(query("SELECT id, full_uat_md FROM slices").map((row) => [String(row["id"]), plain(row["full_uat_md"])])),
    gates: query("SELECT slice_id FROM quality_gates WHERE gate_id = 'UAT' ORDER BY 1").map((row) => String(row["slice_id"])),
  };
}
const readFile = (path: string): State => {
  const db = new DatabaseSync(path, { readOnly: true });
  try { return read((sql) => db.prepare(sql).all() as Array<Record<string, unknown>>); } finally { db.close(); }
};
const readOpen = (): State => read((sql) => _getAdapter()!.prepare(sql).all());
const ofSlice = (state: State, slice: string) => ({
  rows: state.rows.filter((row) => row.slice === slice),
  verdicts: state.verdicts.filter((row) => row.slice === slice),
  uat: state.uat[slice],
  gates: state.gates.filter((gate) => gate === slice),
});

function generator(seed: number): () => number {
  let state = seed >>> 0;
  return () => ((state = (state * 1664525 + 1013904223) >>> 0) / 2 ** 32);
}

/** One old project: S02 with old and new names, S03 with the same choice of names for comparison. */
function fill(path: string, rand: () => number, column: Record<string, [string, string]>, milestoneRows: boolean): void {
  const pick = <T>(list: readonly T[]): T => list[Math.floor(rand() * list.length)]!;
  const text = (type: string) => (rand() < 0.1 ? "" : `${type} ${pick(["one", "two", "three"])}`
    + pick(["\n", "\n\n", "  \r\n", "\n<!-- gsd:state-version=4:1 -->\n"]));
  const db = new DatabaseSync(path);
  try {
    const artifact = db.prepare("INSERT OR IGNORE INTO artifacts (path, artifact_type, milestone_id, slice_id, full_content) VALUES (?, ?, 'M002', ?, ?)");
    const verdict = db.prepare(`INSERT OR IGNORE INTO assessments (path, milestone_id, slice_id, status, scope, full_content, created_at)
      VALUES (?, 'M002', ?, ?, 'run-uat', ?, '2026-09-01T00:00:00.000Z')`);
    db.exec("BEGIN");
    for (const [index, slice] of ["S02", "S03"].entries()) {
      const nn = `0${index + 2}`;
      db.prepare("UPDATE slices SET full_summary_md = ?, full_uat_md = ? WHERE id = ?").run(...column[slice]!, slice);
      for (const type of ["RESEARCH", "SUMMARY", "UAT", "ASSESSMENT"]) {
        for (const dir of rand() < 0.15 ? DIRS : DIRS.slice(0, 1)) {
          for (const name of [`02-${nn}-${type}`, `${nn}-${type}`]) {
            if (rand() < 0.45) continue;
            const saved = type === "UAT" && column[slice]![1] && rand() < 0.7 ? column[slice]![1] : text(type);
            if (rand() < 0.95) artifact.run(`phases/${dir}/${name}.md`, type, slice, saved);
            if (type !== "ASSESSMENT" || rand() < 0.3) continue;
            verdict.run(`.gsd/phases/${dir}/${name}.md`, slice, pick(["pass", "pass", "fail"]), rand() < 0.9 ? saved : text(type));
            db.prepare("INSERT OR IGNORE INTO quality_gates (milestone_id, slice_id, gate_id, status, verdict) VALUES ('M002', ?, 'UAT', 'complete', 'pass')").run(slice);
          }
        }
      }
    }
    // An assessment of another scope can have the path that a verdict needs.
    if (rand() < 0.15) {
      db.prepare(`INSERT OR IGNORE INTO assessments (path, milestone_id, slice_id, status, scope, full_content, created_at)
        VALUES (?, 'M002', 'S02', 'pass', 'backfill', 'historical note', '2026-08-01T00:00:00.000Z')`).run(`.gsd/phases/${pick(DIRS.slice(0, 2))}/02-02-ASSESSMENT.md`);
    }
    if (rand() < 0.2) {
      artifact.run(`phases/02-m002/02-02-${TAKEN}.md`, TAKEN, "S02", "unrelated recovery text\n");
      db.exec("UPDATE artifacts SET full_content = 'only-copy' WHERE path = 'phases/02-m002/02-RESEARCH.md'");
    }
    // The milestone's own row has the name when S02 does not.
    if (milestoneRows) artifact.run("phases/02-m002/02-RESEARCH.md", "RESEARCH", null, "milestone research\n");
    db.exec("COMMIT");
  } finally { db.close(); }
}

const isOld = (path: string, type: string) => path.split("/").pop() === `02-${type}.md`;
const named = (slice: string | null, type: string, text: string) => `${slice ?? "milestone"} ${type.replace(PARKED, "")} ${text}`;
const textsOf = (states: State[]) => new Set(states.flatMap((state) => [
  ...state.rows.filter((row) => row.text).map((row) => named(row.slice, row.type, row.text)),
  ...state.verdicts.filter((row) => row.text).map((row) => named(row.slice, "ASSESSMENT", row.text)),
]));

/**
 * The verdict of S02 that may stay, from the input only: every verdict of the
 * slice is the same (folder, status, text), the ASSESSMENT text in this folder
 * is its text and the only one, and the slice has at most one UAT text. An old
 * text that an earlier run parked does not come back, and no assessment of
 * another scope has the path.
 */
function verdictThatStays(sources: State[], column: string): string | null {
  const verdicts = sources.flatMap((state) => ofSlice(state, "S02").verdicts);
  const rows = sources.flatMap((state) => ofSlice(state, "S02").rows).filter((row) => row.text);
  const folder = (path: string) => path.split("/")[1]!;
  const first = verdicts[0];
  if (!first?.text || verdicts.some((other) =>
    folder(other.path) !== folder(first.path) || other.status !== first.status || other.text !== first.text)) return null;
  const parked = new Set(rows.filter((row) => PARKED.test(row.type)).map((row) => `${row.type.replace(PARKED, "")} ${row.text}`));
  if (rows.some((row) => /^(UAT|ASSESSMENT)$/.test(row.type) && isOld(row.path, row.type) && parked.has(`${row.type} ${row.text}`))) return null;
  const notes = rows.filter((row) => row.type === "ASSESSMENT");
  if (!notes.some((row) => folder(row.path) === folder(first.path)) || notes.some((row) => row.text !== first.text)) return null;
  if (new Set([...rows.filter((row) => row.type === "UAT").map((row) => row.text), column].filter(Boolean)).size > 1) return null;
  const path = `phases/${folder(first.path)}/02-02-ASSESSMENT.md`;
  return sources.some((state) => state.others.some((row) => row.path === path)) ? null : `${path} ${first.status} ${first.text}`;
}

/** `sources`: every row that the action read, last the ones it moves. `before`: S02 when nothing is to be moved. */
function checkS02(label: string, sources: State[], before: State, reruns: number): void {
  const after = readOpen();
  for (const row of after.rows) assert.ok(row.slice === null || row.slice === "S03" || !isOld(row.path, row.type), `${label}: old name ${row.path}`);
  const [kept, stored] = [textsOf(sources), textsOf([after])];
  for (const text of kept) assert.ok(stored.has(text), `${label}: lost ${text}`);
  for (const text of stored) assert.ok(kept.has(text), `${label}: new text ${text}`);
  for (const row of after.rows.filter((parked) => PARKED.test(parked.type))) assert.ok(row.path.endsWith(`/02-02-${row.type}.md`), row.path);

  assert.deepEqual(after.others, before.others, `${label}: an assessment of another scope changed`);

  // One slice and type has one file, so an old text that differs from any other needs its own file.
  for (const old of sources.at(-1)!.rows.filter((row) => row.slice === "S02" && row.text && isOld(row.path, row.type))) {
    const others = sources.flatMap((state) => state.rows).filter((row) => row.slice === "S02" && row.type === old.type).map((row) => row.text);
    if (![...others, old.type === "UAT" ? after.uat["S02"] : ""].some((text) => text && text !== old.text)) continue;
    assert.ok(after.rows.some((row) => row.type.startsWith(`${old.type}-PRE3237-`) && row.text === old.text), `${label}: ${old.path} is not parked`);
  }

  const live = after.verdicts.filter((row) => row.slice === "S02");
  const { rows, verdicts } = ofSlice(sources.at(-1)!, "S02");
  if (![...rows.filter((row) => row.text), ...verdicts.map((row) => ({ ...row, type: "ASSESSMENT" }))].some((row) =>
    /^(UAT|ASSESSMENT)/.test(row.type) && (isOld(row.path, row.type) || PARKED.test(row.type)))) {
    assert.deepEqual(live, ofSlice(before, "S02").verdicts, `${label}: no old UAT or ASSESSMENT row, so the verdicts stay as they are`);
    assert.equal(reruns, 0);
    return;
  }
  const stays = verdictThatStays(sources, after.uat["S02"]!);
  assert.deepEqual(live.map((row) => `${row.path} ${row.status} ${row.text}`), stays ? [stays] : [], `${label}: the verdict of S02`);
  const had = sources.some((state) => ofSlice(state, "S02").verdicts.length > 0);
  assert.equal(reruns, had && !stays ? 1 : 0, `${label}: one line for a removed sign-off`);
  if (had && !stays) {
    assert.deepEqual(ofSlice(after, "S02").gates, [], `${label}: a gate row stays without its verdict`);
    const removed = new Set(sources.flatMap((state) => ofSlice(state, "S02").verdicts.map((row) => row.text)));
    assert.deepEqual(after.rows.filter((row) => row.slice === "S02" && row.type === "ASSESSMENT" && removed.has(row.text)), [], `${label}: a removed verdict stays as text`);
  }
}

test(`${PROJECTS} random projects: upgrade and import lose no text and keep only a plain UAT verdict`, (t) => {
  const base = mkdtempSync(join(tmpdir(), "gsd-slice-names-random-"));
  t.after(() => { closeDatabase(); rmSync(base, { recursive: true, force: true }); });
  const [empty, main, worktree] = ["empty.db", "main.db", "worktree.db"].map((name) => join(base, name)) as [string, string, string];
  openDatabase(empty);
  insertMilestone({ id: "M002", title: "M002", status: "active" });
  for (const id of ["S02", "S03"]) insertSlice({ id, milestoneId: "M002", title: id, status: "complete", risk: "low", depends: [] });
  _getAdapter()!.exec("DELETE FROM schema_version WHERE version > 51; INSERT OR IGNORE INTO schema_version (version, applied_at) VALUES (51, '')");
  _getAdapter()!.prepare("PRAGMA wal_checkpoint(TRUNCATE)").all();
  closeDatabase();

  const rand = generator(SEED);
  const fresh = (path: string) => { for (const suffix of ["-wal", "-shm", ".backup-v51"]) rmSync(path + suffix, { force: true }); copyFileSync(empty, path); };
  const seen = { kept: 0, rerun: 0, parked: 0, importKept: 0, importRerun: 0, occupied: 0, secondDiffers: 0 };
  for (let project = 0; project < PROJECTS; project += 1) {
    const label = `seed ${SEED}, project ${project}`;
    const body = (type: string) => (rand() < 0.5 ? `${type} ${rand() < 0.5 ? "one" : "two"}\n` : "");
    const column = { S02: [body("SUMMARY"), body("UAT")], S03: [body("SUMMARY"), body("UAT")] } as Record<string, [string, string]>;

    // Opening a v51 file takes most of the time: every fifth project does it, the others run the step on an open database.
    const realUpgrade = project % 5 === 0;
    if (realUpgrade) {
      closeDatabase();
      fresh(main);
    } else {
      _getAdapter()!.exec("DELETE FROM artifacts; DELETE FROM assessments; DELETE FROM quality_gates; DELETE FROM gate_runs");
    }
    fill(main, rand, column, rand() < 0.5);
    const input = readFile(main);
    let upgradeReruns: number;
    if (realUpgrade) {
      drainLogs();
      assert.equal(openDatabase(main), true, label);
      upgradeReruns = drainLogs().filter((entry) => entry.message.includes("Its UAT check runs again")).length;
    } else {
      upgradeReruns = normalizeSliceArtifactNames(_getAdapter()!).reruns.length;
    }
    checkS02(`${label}, upgrade`, [input], input, upgradeReruns);
    // The record of a removed sign-off never ends, whatever text it had: a verdict was there, and then there was none.
    let removed = false;
    const checkRemoved = (action: string, before: State[]) => {
      const live = ofSlice(readOpen(), "S02").verdicts.length > 0;
      removed ||= !live && before.some((state) => ofSlice(state, "S02").verdicts.length > 0);
      assert.equal(isUatSignOffRemoved("M002", "S02"), removed, `${label}, ${action}: the record of a removed sign-off`);
      assert.equal(isUatSignOffRemoved("M002", "S03"), false, label);
    };
    checkRemoved("upgrade", [input]);
    const upgraded = readOpen();
    assert.deepEqual(ofSlice(upgraded, "S03"), ofSlice(input, "S03"), `${label}: S03 does not change`);
    seen.parked += upgraded.rows.filter((row) => PARKED.test(row.type)).length;
    seen.kept += ofSlice(upgraded, "S02").verdicts.length;
    seen.rerun += upgradeReruns;
    if (input.verdicts.some((row) => isOld(row.path, "ASSESSMENT") && input.others.some((other) => other.path === row.path.replace("02-ASSESSMENT", "02-02-ASSESSMENT")))) seen.occupied += 1;

    // A worktree of an older release, or one that this release opened before.
    fresh(worktree);
    fill(worktree, rand, column, false);
    const worktreeInput = readFile(worktree);
    if (realUpgrade && rand() < 0.5) {
      closeDatabase();
      openDatabase(worktree);
      const recorded = isUatSignOffRemoved("M002", "S02");
      closeDatabase();
      openDatabase(main);
      removed ||= recorded; // the import brings the record
    }
    const incoming = readFile(worktree);
    // Every slice, on main too: a worktree row replaces the project row of the same path.
    const replaced = (rows: Array<{ path: string }>, path: string) => rows.some((row) => row.path === path);
    const own = {
      ...upgraded,
      rows: upgraded.rows.filter((row) => PARKED.test(row.type) || !replaced(incoming.rows.filter((other) => other.slice === "S03" || !isOld(other.path, other.type)), row.path)),
      verdicts: upgraded.verdicts.filter((row) => !replaced([...incoming.verdicts, ...incoming.others], row.path)),
      others: upgraded.others.filter((row) => !replaced([...incoming.verdicts, ...incoming.others], row.path)),
    };
    const both = (kind: "verdicts" | "others") => [...own[kind], ...incoming[kind]].sort((a, b) => (a.path < b.path ? -1 : 1));
    const merged = { ...own, verdicts: both("verdicts"), others: both("others") };
    const first = reconcileWorktreeDb(main, worktree);
    assert.equal(first.error, undefined, label);
    const importReruns = first.conflicts.filter((line) => line.includes("Its UAT check runs again")).length;
    checkS02(`${label}, import`, [own, incoming], merged, importReruns);
    checkRemoved("import", [own, worktreeInput]); // `own` has no verdict whose path the import replaced, as on main
    const imported = readOpen();
    const byPath = <T extends { path: string }>(rows: T[]) => new Map(rows.map((row) => [row.path, row]));
    const s03 = (state: State) => ofSlice(state, "S03");
    assert.deepEqual(byPath(s03(imported).rows), new Map([...byPath([...s03(upgraded).rows, ...s03(incoming).rows])].sort(([a], [b]) => (a < b ? -1 : 1))), `${label}: S03 is imported as on main`);
    seen.importKept += ofSlice(imported, "S02").verdicts.length;
    seen.importRerun += importReruns;

    // The same import again changes nothing. Accepted limit: after a removed sign-off,
    // a full-named verdict or ASSESSMENT text of the worktree comes back, by the rule
    // that every slice has on main (a worktree row replaces the project row). A real
    // import renames the file to gsd.db.imported, and an import that is killed rolls
    // back, so this needs a file that a person renamed by hand.
    assert.equal(reconcileWorktreeDb(main, worktree).error, undefined, label);
    const again = readOpen();
    checkRemoved("second import", [worktreeInput]);
    const [storedOnce, storedTwice] = [textsOf([imported]), textsOf([again])];
    for (const text of storedOnce) assert.ok(storedTwice.has(text), `${label}: the second import lost ${text}`);
    const fullNamed = [...ofSlice(incoming, "S02").verdicts, ...ofSlice(incoming, "S02").rows.filter((row) => row.type === "ASSESSMENT")]
      .some((row) => !isOld(row.path, "ASSESSMENT"));
    if (importReruns === 0 || !fullNamed) assert.deepEqual(again, imported, `${label}: the second import changed rows`);
    else if (JSON.stringify(again) !== JSON.stringify(imported)) seen.secondDiffers += 1;

    // The step runs again, for example on a restored backup: it finds nothing to do.
    assert.deepEqual(normalizeSliceArtifactNames(_getAdapter()!), { moved: [], reruns: [] }, label);
    assert.deepEqual(readOpen(), again, `${label}: a second run of the step changed rows`);
  }
  t.diagnostic(JSON.stringify(seen));
  for (const [name, count] of Object.entries(seen)) if (name !== "secondDiffers") assert.ok(count > 0, `no project with ${name}`);
});
