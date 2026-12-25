// Project/App: gsd-pi
// File Purpose: Gives slice rows their own file names (#3237). Older releases
// stored slice S02 of M002 under 02-SUFFIX.md, which is the milestone's name.

import { createHash } from "node:crypto";

import type { DbAdapter } from "../../db-adapter.js";
import { LAYOUT_SEGMENTS, milestoneIdToPhaseNum, slicePlanFileName } from "../../layout-policy.js";
import { comparableProjectionContent } from "../../projection-content-hash.js";

/**
 * Type and file name part of old slice text that differs from the slice's
 * current text: RESEARCH-PRE3237-1A2B3C4D. No save tool accepts such a type.
 */
const PARKED = "PRE3237";
const PARKED_SUFFIX = `-${PARKED}-${"[0-9A-F]".repeat(8)}`;

export const PARKED_TYPE_GLOB = `*${PARKED_SUFFIX}`;

/** RESEARCH for RESEARCH-PRE3237-1A2B3C4D; any other type is returned as it is. */
export function unparkedType(type: string): string {
  return type.replace(new RegExp(`${PARKED_SUFFIX}$`), "");
}

/**
 * Rename each slice row that has the file name of its milestone
 * (phases/02-x/02-RESEARCH.md of S02) to the slice's own name
 * (02-02-RESEARCH.md). When the slice already has different text there, the
 * renamed row gets a parked name and type, so no text is lost. A second run
 * finds nothing to do.
 *
 * `prefix` is what the table's paths have before the projection root. The
 * assessments table has no type column: its text is the ASSESSMENT file.
 */
function normalizeTable(
  db: DbAdapter,
  table: string,
  { prefix, typeColumn }: { prefix: string; typeColumn: boolean },
): string[] {
  const moved: string[] = [];
  const type = typeColumn ? "artifact_type" : "'ASSESSMENT'";
  const rows = db.prepare(`
    SELECT path, ${type} AS type, milestone_id, slice_id FROM ${table}
    WHERE milestone_id IS NOT NULL AND slice_id IS NOT NULL AND task_id IS NULL
    ORDER BY path
  `).all();
  const textAt = db.prepare(`SELECT full_content FROM ${table} WHERE path = :path`);
  const remove = db.prepare(`DELETE FROM ${table} WHERE path = :path`);
  const rename = db.prepare(`UPDATE ${table} SET path = :to WHERE path = :from`);
  const read = (path: string): string | null => {
    const row = textAt.get({ ":path": path });
    return row ? comparableProjectionContent(String(row["full_content"] ?? "")) : null;
  };

  for (const row of rows) {
    const from = String(row["path"]);
    const artifactType = String(row["type"]).toUpperCase();
    const phaseNum = milestoneIdToPhaseNum(String(row["milestone_id"]));
    const nn = String(phaseNum).padStart(2, "0");
    const [root, dir, name, ...rest] = from.slice(prefix.length).split("/");
    if (!from.startsWith(prefix) || root !== LAYOUT_SEGMENTS.level1 || rest.length > 0) continue;
    if (!dir?.startsWith(`${nn}-`) || name !== `${nn}-${artifactType}.md`) continue;

    const target = (suffix: string): string =>
      `${prefix}${root}/${dir}/${slicePlanFileName(phaseNum, String(row["slice_id"]), suffix)}`;
    const text = read(from) ?? "";
    const full = target(artifactType);
    const current = read(full);
    let to = full;
    if (current === null || current.trim() === "") {
      if (current !== null) remove.run({ ":path": full });
      rename.run({ ":from": from, ":to": full });
    } else if (text.trim() === "" || text === current) {
      remove.run({ ":path": from });
    } else {
      // Upper case: the renderer upper-cases a type before it builds the file name.
      const hash = createHash("sha256").update(text).digest("hex").slice(0, 8).toUpperCase();
      const parkedType = `${artifactType}-${PARKED}-${hash}`;
      to = target(parkedType);
      if (read(to) !== null) {
        remove.run({ ":path": from });
      } else {
        rename.run({ ":from": from, ":to": to });
        if (typeColumn) {
          db.prepare(`UPDATE ${table} SET artifact_type = :type WHERE path = :path`)
            .run({ ":type": parkedType, ":path": to });
        }
      }
    }
    moved.push(`${name} → ${to.slice(to.lastIndexOf("/") + 1)}`);
  }
  return moved;
}

/**
 * Give the slice rows of these tables their own names. The run-uat verdict in
 * `assessments` stores the path of its ASSESSMENT artifact, and a reopen
 * deletes the artifact at that path, so both tables move together.
 */
export function normalizeSliceArtifactNames(
  db: DbAdapter,
  tables: { artifacts?: string; assessments?: string },
): string[] {
  const moved = tables.artifacts
    ? normalizeTable(db, tables.artifacts, { prefix: "", typeColumn: true })
    : [];
  if (tables.assessments) normalizeTable(db, tables.assessments, { prefix: ".gsd/", typeColumn: false });
  return moved;
}
