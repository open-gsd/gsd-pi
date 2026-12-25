import { createHash } from "node:crypto";

const MAX_STEM_LENGTH = 200;
const STANDARD_UNIT_TYPE = /^[a-z][a-z0-9-]*$/;
const STANDARD_UNIT_ID = /^M\d+(?:-[a-z0-9]{6})?(?:\/S\d+(?:\/T\d+)?)?$/;
const LEGACY_MILESTONE_STEM = /^([\w-]+?)-(M\d[\w-]*)$/;
const ENCODED_UNIT_STEM = /^~((?:[a-z0-9_-]|%[0-9a-f]{4})*)~((?:[a-z0-9_-]|%[0-9a-f]{4})*)(?:~([0-9a-f]{16}))?$/;

// Encode unsafe characters and uppercase letters. The latter keeps distinct
// names distinct on case-insensitive filesystems. Escape the field delimiter too.
function encodePart(value: string): string {
  return value.replace(/[^a-z0-9_-]/g, (char) =>
    "%" + char.charCodeAt(0).toString(16).padStart(4, "0"),
  );
}

function decodePart(value: string): string {
  return value.replace(/%([0-9a-f]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function truncatePart(value: string, limit: number): string {
  if (value.length <= limit) return value;
  // Drop a split escape and the high surrogate of a split pair.
  return value.slice(0, limit).replace(/%[0-9a-f]{0,3}$/, "").replace(/%d[89ab][0-9a-f]{2}$/, "");
}

/** A single portable filename stem for a unit's type and ID. */
export function unitFileStem(unitType: string, unitId: string): string {
  // Keep existing filenames for the unambiguous milestone/slice/task shape.
  if (STANDARD_UNIT_TYPE.test(unitType) && STANDARD_UNIT_ID.test(unitId)) {
    const standardStem = `${unitType}-${unitId.replaceAll("/", "-")}`;
    if (standardStem.length <= MAX_STEM_LENGTH) return standardStem;
  }
  const type = encodePart(unitType);
  const id = encodePart(unitId);
  const stem = `~${type}~${id}`;
  if (stem.length <= MAX_STEM_LENGTH) return stem;

  const hash = createHash("sha256").update(JSON.stringify([unitType, unitId])).digest("hex").slice(0, 16);
  const fieldBudget = MAX_STEM_LENGTH - hash.length - 3;
  // Reserve space for the beginning of the unit ID even if the type is long.
  const shortType = truncatePart(type, fieldBudget - 32);
  return `~${shortType}~${truncatePart(id, fieldBudget - shortType.length)}~${hash}`;
}

export function parseUnitFileStem(stem: string): { unitType: string; unitId: string } | null {
  const encoded = ENCODED_UNIT_STEM.exec(stem);
  if (encoded) {
    const id = decodePart(encoded[2]!);
    return { unitType: decodePart(encoded[1]!), unitId: encoded[3] ? `${id}… [${encoded[3]}]` : id };
  }

  const legacy = LEGACY_MILESTONE_STEM.exec(stem);
  if (!legacy) return null;
  const unitId = legacy[2]!.replace(/-(?=[ST]\d)/g, "/");
  return { unitType: legacy[1]!, unitId: STANDARD_UNIT_ID.test(unitId) ? unitId : legacy[2]!.replaceAll("-", "/") };
}

export function parseActivityFileName(filename: string): { seq: number; unitType: string; unitId: string } | null {
  const match = /^(\d+)-(.+)\.jsonl$/.exec(filename);
  if (!match) return null;
  const unit = parseUnitFileStem(match[2]!);
  return unit && { seq: Number(match[1]), ...unit };
}
