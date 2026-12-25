// Project/App: gsd-pi
// File Purpose: Gives slice rows their own file names (#3237). Older releases
// stored slice S02 of M002 under 02-SUFFIX.md, which is the milestone's name.

import { createHash } from "node:crypto";

import type { DbAdapter } from "../../db-adapter.js";
import { LAYOUT_SEGMENTS, milestoneIdToPhaseNum, slicePlanFileName } from "../../layout-policy.js";
import { comparableProjectionContent, normalizeForHash } from "../../projection-content-hash.js";

/**
 * Type and file name part of old slice text that differs from the slice's
 * current text: RESEARCH-PRE3237-1A2B3C4D. No save tool accepts such a type.
 */
const PARKED = "PRE3237";
const PARKED_SUFFIX = `-${PARKED}-${"[0-9A-F]".repeat(8)}`;

export const PARKED_TYPE_GLOB = `*${PARKED_SUFFIX}`;
export const PARKED_PATH_GLOB = `${PARKED_TYPE_GLOB}.md`;

/** RESEARCH for RESEARCH-PRE3237-1A2B3C4D; any other type is returned as it is. */
export function unparkedType(type: string): string {
  return type.replace(new RegExp(`${PARKED_SUFFIX}$`), "");
}

/** The slice columns that a render writes over the artifact row of the type. */
const SLICE_COLUMNS: Record<string, string> = { SUMMARY: "full_summary_md", UAT: "full_uat_md" };

const hasText = (text: string): boolean => text.trim() !== "";
const looseText = (text: string): string => normalizeForHash(comparableProjectionContent(text)).trimEnd();

/**
 * Rename each slice row that has the file name of its milestone
 * (phases/02-x/02-RESEARCH.md of S02) to the slice's own name
 * (02-02-RESEARCH.md). The row gets a parked name and type instead, so that no
 * text is lost, when the slice already has different text there or when its
 * column in `slices` has different text, which a render writes there. A second
 * run finds nothing to do.
 *
 * The run-uat verdict in `assessments` has the path of its ASSESSMENT artifact.
 * Both rows get the same new name, so a verdict never points at another text.
 */
export function normalizeSliceArtifactNames(
  db: DbAdapter,
  tables: { artifacts?: string; assessments?: string },
): string[] {
  const sources = [
    ...(tables.artifacts ? [{ table: tables.artifacts, prefix: "", type: "artifact_type" }] : []),
    ...(tables.assessments ? [{ table: tables.assessments, prefix: ".gsd/", type: "'ASSESSMENT'" }] : []),
  ].map(({ table, prefix, type }) => {
    const get = db.prepare(`SELECT slice_id, full_content FROM ${table} WHERE path = :path`);
    const remove = db.prepare(`DELETE FROM ${table} WHERE path = :path`);
    const rename = db.prepare(`UPDATE ${table} SET path = :to WHERE path = :from`);
    return {
      table,
      rows: db.prepare(`
        SELECT substr(path, ${prefix.length + 1}) AS path, upper(${type}) AS type, milestone_id, slice_id FROM ${table}
        WHERE path LIKE '${prefix}%' AND milestone_id IS NOT NULL AND slice_id IS NOT NULL AND task_id IS NULL
      `).all(),
      read(path: string): { slice: unknown; text: string } | null {
        const row = get.get({ ":path": prefix + path });
        return row ? { slice: row["slice_id"], text: comparableProjectionContent(String(row["full_content"] ?? "")) } : null;
      },
      /** Move a row to a name that is free, empty, or has the same text. */
      move(from: string, to: string, parkedType: string | null): void {
        const [text, there] = [this.read(from)!.text, this.read(to)?.text];
        if (there !== undefined && (hasText(there) || !hasText(text))) {
          remove.run({ ":path": prefix + from });
          return;
        }
        if (there !== undefined) remove.run({ ":path": prefix + to });
        rename.run({ ":from": prefix + from, ":to": prefix + to });
        if (parkedType && type === "artifact_type") {
          db.prepare(`UPDATE ${table} SET artifact_type = :type WHERE path = :path`).run({ ":type": parkedType, ":path": to });
        }
      },
    };
  });

  const moved: string[] = [];
  const staleUat = new Set<string>();
  const rows = new Map(sources.flatMap((source) => source.rows).map((row) => [`${row["path"]} ${row["slice_id"]}`, row]));
  // UAT before ASSESSMENT: the verdict of a parked UAT is parked too.
  for (const [, row] of [...rows].sort(([a], [b]) => (a < b ? 1 : -1))) {
    const [from, milestone] = [String(row["path"]), String(row["milestone_id"])];
    const [slice, type] = [String(row["slice_id"]), String(row["type"])];
    const phaseNum = milestoneIdToPhaseNum(milestone);
    const nn = String(phaseNum).padStart(2, "0");
    const [root, dir, name, ...rest] = from.split("/");
    if (root !== LAYOUT_SEGMENTS.level1 || rest.length > 0 || !dir?.startsWith(`${nn}-`) || name !== `${nn}-${type}.md`) continue;

    const target = (suffix: string): string => `${root}/${dir}/${slicePlanFileName(phaseNum, slice, suffix)}`;
    const own = sources.filter((source) => source.read(from)?.slice === slice);
    const texts = own.map((source) => source.read(from)!.text).filter(hasText);
    const current = sources.map((source) => source.read(target(type))?.text ?? "").filter(hasText);
    const column = SLICE_COLUMNS[type] && looseText(String(db.prepare(
      `SELECT ${SLICE_COLUMNS[type]} AS text FROM main.slices WHERE milestone_id = :milestone AND id = :slice`,
    ).get({ ":milestone": milestone, ":slice": slice })?.["text"] ?? ""));
    const stale = Boolean(column) && texts.some((text) => looseText(text) !== column);
    if (stale && type === "UAT") staleUat.add(`${milestone}/${slice}`);

    let parkedType: string | null = null;
    if (texts.length > 0 && (
      stale
      || (type === "ASSESSMENT" && staleUat.has(`${milestone}/${slice}`))
      || texts.some((text) => current.some((other) => other !== text))
    )) {
      // Upper case: the renderer upper-cases a type before it builds the file name.
      // A name that holds other text is taken: one more newline gives the next hash.
      let key = texts[0]!;
      do {
        parkedType = `${type}-${PARKED}-${createHash("sha256").update(key).digest("hex").slice(0, 8).toUpperCase()}`;
        key += "\n";
      } while (own.some((source) => (source.read(target(parkedType!)) ?? source.read(from))!.text !== source.read(from)!.text));
    }
    const to = target(parkedType ?? type);
    for (const source of own) source.move(from, to, parkedType);
    if (own.some((source) => source.table === tables.artifacts)) moved.push(`${name} → ${to.slice(to.lastIndexOf("/") + 1)}`);
  }
  return moved.reverse();
}
