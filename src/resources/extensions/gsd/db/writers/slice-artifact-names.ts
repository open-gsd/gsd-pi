// Project/App: gsd-pi
// File Purpose: Gives the rows of one slice their own file names (#3237). Older
// releases stored slice S02 of M002 under 02-TYPE.md, which is the milestone's name.

import { createHash } from "node:crypto";

import type { DbAdapter } from "../../db-adapter.js";
import { LAYOUT_SEGMENTS, milestoneIdToPhaseNum } from "../../layout-policy.js";
import { comparableProjectionContent, normalizeForHash } from "../../projection-content-hash.js";
import { OF_SLICE, UAT_REMOVED, UAT_SIGN_OFF_ROWS, UNLINK_UAT_EXEC_RUNS } from "../sql-constants.js";

type Row = Record<string, unknown>;

/** Old text gets the type RESEARCH-PRE3237-1A2B3C4D. No save tool accepts such a type. */
const PARKED = /-PRE3237-[0-9A-F]{8}$/;

/** RESEARCH for RESEARCH-PRE3237-1A2B3C4D; any other type is returned as it is. */
export function unparkedType(type: string): string {
  return type.replace(PARKED, "");
}

/** The slice columns that a render writes over the artifact row of the type. */
const SLICE_COLUMNS: Record<string, string> = { SUMMARY: "full_summary_md", UAT: "full_uat_md" };

const typeOf = (row: Row): string => String(row["artifact_type"] ?? "ASSESSMENT").toUpperCase();
const keyOf = (row: Row): string => `${row["milestone_id"]}/${row["slice_id"]}`;
const sliceOf = (row: Row) => ({ ":milestone_id": row["milestone_id"], ":slice_id": row["slice_id"] });
/** The text without its stamp, white space at line ends and empty last lines; "" when there is no text. */
const textOf = (row: Row | undefined): string =>
  normalizeForHash(comparableProjectionContent(String(row?.["full_content"] ?? ""))).trimEnd();

/**
 * phases/02-x/02-02 for an old row (02-TYPE.md) or a parked row of S02 of M002,
 * else null. Only the slice with the milestone's number can have such a name,
 * so the name comes from this number and never from a slice id.
 */
function ownStem(row: Row): string | null {
  const phase = milestoneIdToPhaseNum(String(row["milestone_id"]));
  const nn = String(phase).padStart(2, "0");
  if (!new RegExp(`^S0*${phase}$`).test(String(row["slice_id"])) || row["task_id"] != null) return null;
  const [root, dir, name, ...rest] = String(row["path"]).replace(/^\.gsd\//, "").split("/");
  if (root !== LAYOUT_SEGMENTS.level1 || !dir?.startsWith(`${nn}-`) || rest.length > 0) return null;
  return name === `${nn}-${PARKED.test(typeOf(row)) ? `${nn}-` : ""}${typeOf(row)}.md` ? `${root}/${dir}/${nn}-${nn}` : null;
}

/** The old and parked rows of such slices in `artifacts` or `assessments`, of this or of an attached database. */
export function readOldSliceRows(db: DbAdapter, table: string): Row[] {
  return db.prepare(`SELECT * FROM ${table} ORDER BY path`).all().filter((row) => ownStem(row) !== null);
}

/**
 * Move each old text to the slice's own name. When the slice has another text
 * of the type, park the old one as 02-02-TYPE-PRE3237-<hash>.md. A run-uat
 * verdict stays only as the one verdict of its slice, beside the one ASSESSMENT
 * text and with one UAT text, and only if no other assessment row has its path.
 * Otherwise remove the sign-off as a reopen does, so that the check runs again,
 * and record it in `gate_runs`. A second run finds nothing to do.
 *
 * `held`: the old and parked artifact rows of a worktree database that an import
 * did not merge, so that their names are decided against both databases.
 */
export function normalizeSliceArtifactNames(db: DbAdapter, held: Row[] = []): { moved: string[]; reruns: string[] } {
  const verdicts = readOldSliceRows(db, "assessments").filter((row) => row["scope"] === "run-uat");
  const mine = readOldSliceRows(db, "artifacts").filter((row) => !PARKED.test(typeOf(row)));
  const remove = (table: string, row: Row) => db.prepare(`DELETE FROM ${table} WHERE path = :path`).run({ ":path": row["path"] });
  // Take the old rows out: from here no artifact row of a slice has the milestone's name.
  for (const row of mine) remove("artifacts", row);
  const artifacts = [...mine, ...held].filter(textOf);

  const textAt = (path: string): string =>
    textOf(db.prepare("SELECT full_content FROM artifacts WHERE path = :path").get({ ":path": path }));
  const rowsOf = (row: Row): Row[] => db.prepare(`SELECT * FROM artifacts WHERE ${OF_SLICE} AND task_id IS NULL`).all(sliceOf(row));
  /** Every text of one type of the slice: its rows, its column and the old rows. */
  const texts = (row: Row, type: string): Set<string> => new Set([
    ...rowsOf(row),
    ...artifacts.filter((old) => keyOf(old) === keyOf(row)),
    ...(SLICE_COLUMNS[type] ? db.prepare(`SELECT '${type}' AS artifact_type, ${SLICE_COLUMNS[type]} AS full_content
      FROM slices WHERE milestone_id = :milestone_id AND id = :slice_id`).all(sliceOf(row)) : []),
  ].filter((other) => typeOf(other) === type).map(textOf).filter(Boolean));
  const put = (row: Row, path: string, type: string): string => {
    db.prepare(`
      INSERT OR REPLACE INTO artifacts (path, artifact_type, milestone_id, slice_id, task_id, full_content, imported_at, content_hash)
      VALUES (:path, :type, :milestone_id, :slice_id, NULL, :text, :at, :hash)
    `).run({
      ...sliceOf(row), ":path": path, ":type": type, ":text": row["full_content"], ":at": row["imported_at"] ?? row["created_at"],
      ":hash": createHash("sha256").update(String(row["full_content"])).digest("hex"),
    });
    return path;
  };
  const parkedCopy = (row: Row, type: string): Row | undefined => rowsOf(row).find((other) =>
    PARKED.test(typeOf(other)) && unparkedType(typeOf(other)) === type && textOf(other) === textOf(row));
  /** Keep the text under a parked name, once. A name that holds other text is taken: try the next hash. */
  const park = (row: Row, stem: string, type: string): string => {
    const copy = parkedCopy(row, type);
    if (copy) return String(copy["path"]);
    for (let key = textOf(row); ; key += "\n") {
      const parked = `${type}-PRE3237-${createHash("sha256").update(key).digest("hex").slice(0, 8).toUpperCase()}`;
      if (!textAt(`${stem}-${parked}.md`)) return put(row, `${stem}-${parked}.md`, parked);
    }
  };

  /** The slices with a UAT or ASSESSMENT text that has no clear place. */
  const unclear = new Set<string>();
  const moved = artifacts.map((row) => {
    const [stem, type, text] = [ownStem(row)!, unparkedType(typeOf(row)), textOf(row)];
    const own = `${stem}-${type}.md`;
    // A text that is parked stays parked, also when a person imports the same worktree again.
    const parks = type !== typeOf(row) || parkedCopy(row, type) || texts(row, type).size > 1 || (textAt(own) || text) !== text;
    if (parks && /^(UAT|ASSESSMENT)$/.test(typeOf(row))) unclear.add(keyOf(row));
    const to = parks ? park(row, stem, type) : put(row, own, type);
    return `${String(row["path"]).split("/").pop()} → ${to.split("/").pop()}`;
  });

  const reruns: string[] = [];
  const signOffs = [...verdicts, ...artifacts.filter((row) => /^(UAT|ASSESSMENT)$/.test(unparkedType(typeOf(row))))];
  for (const [key, row] of new Map(signOffs.map((old) => [keyOf(old), old]))) {
    // Of an old row and an equal row at the slice's own name, the second is first in this order.
    const saved = db.prepare(`SELECT * FROM assessments WHERE ${UAT_SIGN_OFF_ROWS[0][1]} ORDER BY path`).all(sliceOf(row));
    if (saved.length === 0) continue;
    const ownPath = (verdict: Row): string => (ownStem(verdict) ? `.gsd/${ownStem(verdict)}-ASSESSMENT.md` : String(verdict["path"]));
    const [to, text] = [ownPath(saved[0]!), textOf(saved[0])];
    const taken = !saved.some((verdict) => verdict["path"] === to) && db.prepare("SELECT path FROM assessments WHERE path = :to").get({ ":to": to });
    if (!unclear.has(key) && !taken && text && saved.every((other) => ownPath(other) === to && other["status"] === saved[0]!["status"] && textOf(other) === text)
      && textAt(to.replace(".gsd/", "")) === text && texts(row, "ASSESSMENT").size === 1 && texts(row, "UAT").size <= 1) {
      for (const copy of saved.slice(1)) remove("assessments", copy);
      db.prepare("UPDATE assessments SET path = :to WHERE path = :from").run({ ":to": to, ":from": saved[0]!["path"] });
      continue;
    }
    for (const verdict of saved) if (textOf(verdict)) park(verdict, ownStem(row)!, "ASSESSMENT");
    // The text of a removed verdict must not stay as the ASSESSMENT of the slice.
    for (const live of rowsOf(row)) {
      if (typeOf(live) === "ASSESSMENT" && saved.some((verdict) => textOf(verdict) === textOf(live))) remove("artifacts", live);
    }
    for (const [table, where] of UAT_SIGN_OFF_ROWS) db.prepare(`DELETE FROM ${table} WHERE ${where}`).run(sliceOf(row));
    db.prepare(UNLINK_UAT_EXEC_RUNS).run(sliceOf(row));
    db.prepare(`INSERT INTO gate_runs (trace_id, turn_id, gate_id, gate_type, milestone_id, slice_id, outcome, attempt, evaluated_at)
      SELECT 'uat:' || :milestone_id || ':' || :slice_id, 'v52', 'UAT', '${UAT_REMOVED}', :milestone_id, :slice_id, 'manual-attention', 0, :at
      WHERE NOT EXISTS (SELECT 1 FROM gate_runs WHERE gate_type = '${UAT_REMOVED}' AND ${OF_SLICE})`)
      .run({ ...sliceOf(row), ":at": new Date().toISOString() });
    reruns.push(`${key} had more than one UAT text or verdict from an older release. ` +
      "Its UAT check runs again. The old texts are kept as *-PRE3237-*.md.");
  }
  return { moved, reruns };
}
