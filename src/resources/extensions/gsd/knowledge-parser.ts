// gsd-pi — KNOWLEDGE.md parsing helpers shared by the consolidation scanner,
// the capture path, and the projection renderer (ADR-046).
//
// The KNOWLEDGE.md format is locked in `knowledge-projection.ts`:
//
//   # Project Knowledge
//
//   <optional intro prose>
//
//   ## Rules
//
//   | # | Scope | Rule | Why | Added |
//   |---|-------|------|-----|-------|
//   | K001 | project | <rule text> | <reason> | <date> |
//
//   ## Patterns
//
//   | # | Pattern | Where | Notes |
//   |---|---------|-------|-------|
//   | P001 | <pattern> | <location> | <notes> |
//
//   ## Lessons Learned
//
//   | # | What Happened | Root Cause | Fix | Scope |
//   |---|--------------|------------|-----|-------|
//   | L001 | <what> | <cause> | <fix> | <scope> |
//
// Row IDs use a strict <prefix><digits> format (K001, P001, L001 …). Parsers
// skip the column-title and separator rows; only rows whose first cell
// matches the expected prefix are emitted.

import { existsSync, readFileSync } from "node:fs";

import { resolveGsdRootFile } from "./paths.js";

export type KnowledgeTable = "rules" | "patterns" | "lessons";

export interface KnowledgeRow {
  table: KnowledgeTable;
  id: string;
  /** Full table row, trimmed. Useful as a sample for diagnostic surfaces. */
  raw: string;
  /** Pipe-split cell values (excluding the leading/trailing empty cells from `| ... |`). */
  cells: string[];
}

export const KNOWLEDGE_SECTIONS: ReadonlyArray<{
  table: KnowledgeTable;
  heading: string;
  idPrefix: string;
}> = [
  { table: "rules", heading: "## Rules", idPrefix: "K" },
  { table: "patterns", heading: "## Patterns", idPrefix: "P" },
  { table: "lessons", heading: "## Lessons Learned", idPrefix: "L" },
];

/** The intro a render writes when the file has none. */
export const KNOWLEDGE_DEFAULT_INTRO = [
  "# Project Knowledge",
  "",
  "Append-only register of project-specific rules, patterns, and lessons learned.",
  "Agents read this before every unit. Add entries when you discover something worth remembering.",
].join("\n");

/** The KNOWLEDGE.md table of each knowledge memory category. */
export const KNOWLEDGE_TABLE_BY_CATEGORY: Record<string, KnowledgeTable> = {
  rule: "rules",
  pattern: "patterns",
  gotcha: "lessons",
};

/**
 * The `structured_fields` key of each cell after the `#` cell, per table.
 * `content` names the cell that also holds the memory content.
 */
export const KNOWLEDGE_CELL_FIELDS: Record<KnowledgeTable, { content: string; cells: readonly string[] }> = {
  rules: { content: "rule", cells: ["scopeText", "rule", "why", "added"] },
  patterns: { content: "pattern", cells: ["pattern", "where", "notes"] },
  lessons: { content: "whatHappened", cells: ["whatHappened", "rootCause", "fix", "scopeText"] },
};

/**
 * The cells KNOWLEDGE.md shows for one memories row, `#` cell first. An empty
 * content cell falls back to the memory content, an empty scope cell to the
 * memory scope, and any other empty cell to "—".
 */
export function knowledgeMemoryCells(
  table: KnowledgeTable,
  id: string,
  content: string,
  scope: string,
  structuredFields: Record<string, unknown>,
): string[] {
  const fields = KNOWLEDGE_CELL_FIELDS[table];
  return [id, ...fields.cells.map((field) => {
    const value = structuredFields[field];
    if (typeof value === "string" && value) return value;
    return field === fields.content ? content : field === "scopeText" ? scope : "—";
  })];
}

/** Read `.gsd/KNOWLEDGE.md` content if present. Returns "" when absent or unreadable. */
export function readKnowledgeMd(basePath: string): string {
  const path = resolveGsdRootFile(basePath, "KNOWLEDGE");
  if (!existsSync(path)) return "";
  try {
    return readFileSync(path, "utf-8");
  } catch {
    return "";
  }
}

/** Resolve the canonical `.gsd/KNOWLEDGE.md` path. */
export function knowledgeMdPath(basePath: string): string {
  return resolveGsdRootFile(basePath, "KNOWLEDGE");
}

export interface KnowledgeLine {
  text: string;
  /** True for a `## ` line that starts a section. */
  heading: boolean;
  /** The line that closes the code fence that is open after this line. */
  open?: string;
}

const FENCE_LINE = /^(\s*(?:(?:[-*+]|\d+[.)])\s+)*)(`{3,}|~{3,})(.*)$/;

/**
 * Split knowledge text into lines and find its headings and code fences. A
 * known heading at the start of a line ends every code fence, so a fence
 * cannot hide a section. Any other `## ` line in a fence is plain text.
 */
export function readKnowledgeLines(content: string): KnowledgeLine[] {
  let open: string | undefined;
  return content.split(/\r\n?|\n/).map((text) => {
    if (text.startsWith("## ") && KNOWLEDGE_SECTIONS.some((s) => s.heading === text.trimEnd())) open = undefined;
    const heading = open === undefined && text.trim().startsWith("## ");
    const [, prefix = "", marker = "", info = ""] = FENCE_LINE.exec(text) ?? [];
    if (open === undefined) {
      if (marker && !(marker.startsWith("`") && info.includes("`"))) open = prefix.replace(/\S/g, " ") + marker;
    } else if (marker.startsWith(open.trim()) && !prefix.trim() && !info.trim()) {
      open = undefined;
    }
    return { text, heading, open };
  });
}

/** Knowledge text as a prompt may show it: LF line ends, and every code fence is closed. */
export function cleanKnowledgeText(content: string): string {
  const lines: string[] = [];
  let open: string | undefined;
  const closeFence = () => {
    if (open === undefined) return;
    let end = lines.length;
    while (lines[end - 1]!.trim() === "") end--;
    lines.splice(end, 0, open);
  };
  for (const line of readKnowledgeLines(content)) {
    if (line.heading) closeFence();
    lines.push(line.text);
    open = line.open;
  }
  closeFence();
  return lines.join("\n");
}

/**
 * Parse KNOWLEDGE.md into row records. Skips intro prose, table headers,
 * separator lines, and rows from unrecognized sections. Each row's first
 * cell must match the section's expected prefix (K/P/L + digits). A row in a
 * code fence is a row too.
 */
export function parseKnowledgeRows(content: string): KnowledgeRow[] {
  const rows: KnowledgeRow[] = [];
  if (!content.trim()) return rows;

  let activeSection: (typeof KNOWLEDGE_SECTIONS)[number] | undefined;

  for (const { text, heading } of readKnowledgeLines(content)) {
    const trimmed = text.trim();
    if (heading) {
      activeSection = KNOWLEDGE_SECTIONS.find((s) => s.heading === trimmed);
      continue;
    }
    if (!activeSection) continue;
    if (!trimmed.startsWith("|")) continue;

    const idMatch = new RegExp(`^\\|\\s*(${activeSection.idPrefix}\\d+)\\s*\\|`).exec(trimmed);
    if (!idMatch) continue;

    rows.push({
      table: activeSection.table,
      id: idMatch[1] ?? "",
      raw: trimmed,
      cells: splitPipeRow(trimmed),
    });
  }

  return rows;
}

/**
 * Slice the KNOWLEDGE.md content to just the intro prose plus the `## Rules`
 * section, dropping `## Patterns` and `## Lessons Learned`. Used by
 * `loadKnowledgeBlock` to avoid double-injecting Patterns and Lessons —
 * those reach the LLM via `loadMemoryBlock` after the ADR-013 Stage 2b
 * cutover, so re-emitting them through the KNOWLEDGE.md block is pure
 * token-cost overhead.
 *
 * Returns the full content unchanged when no `## Rules` heading exists
 * (legacy projects or unusual layouts — better to over-inject than drop
 * unfamiliar content silently).
 */
export function extractIntroAndRules(content: string): string {
  if (!content.trim()) return "";
  const lines = readKnowledgeLines(content);
  const rulesIdx = lines.findIndex((line) => line.heading && line.text.trim() === "## Rules");
  if (rulesIdx === -1) return content;

  // End of the Rules section is the next `## ` heading (Patterns or
  // Lessons Learned) or end-of-file. Drop trailing blank lines so the
  // caller can join the slice without producing a triple newline.
  const endIdx = lines.findIndex((line, index) => index > rulesIdx && line.heading);
  const slice = lines.slice(0, endIdx === -1 ? lines.length : endIdx).map((line) => line.text);
  while (slice.length > 0 && slice[slice.length - 1]!.trim() === "") {
    slice.pop();
  }
  return slice.join("\n") + "\n";
}

const DEFAULT_KNOWLEDGE_MAX_CHARS = 12_000;
const MIN_KNOWLEDGE_MAX_CHARS = 1_000;

/** The character limit for knowledge in one prompt (`PI_GSD_KNOWLEDGE_MAX_CHARS`). `null` means no limit. */
export function knowledgeCharLimit(): number | null {
  const raw = process.env.PI_GSD_KNOWLEDGE_MAX_CHARS;
  if (!raw) return DEFAULT_KNOWLEDGE_MAX_CHARS;
  if (raw === "0") return null;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < MIN_KNOWLEDGE_MAX_CHARS) {
    return DEFAULT_KNOWLEDGE_MAX_CHARS;
  }
  return Math.floor(parsed);
}

export const TABLE_HEAD_LINE = /^\|\s*(#|-+)\s*\|/;
const RULE_LINE = /^\|\s*(K\d+|MEM\d+)\s*\|/;

/** True when the content holds more than the default intro, headings and empty tables. */
export function hasKnowledgeText(content: string): boolean {
  return content.replace(/\r\n?/g, "\n").replace(KNOWLEDGE_DEFAULT_INTRO, "").split("\n").some((line) => {
    const trimmed = line.trim();
    return trimmed !== "" && !trimmed.startsWith("#") && !TABLE_HEAD_LINE.test(trimmed);
  });
}

/** Newest first: the higher number, and an id that has only a memory id (MEM) before a K id. */
function byNewestId(a: { id: string }, b: { id: string }): number {
  const key = ({ id }: { id: string }): [number, string] => [Number(id.startsWith("MEM")), id.replace(/^\D+0*/, "")];
  const [memA, numberA] = key(a);
  const [memB, numberB] = key(b);
  if (memA !== memB) return memB - memA;
  if (numberA.length !== numberB.length) return numberB.length - numberA.length;
  return numberA === numberB ? 0 : numberA < numberB ? 1 : -1;
}

/** The last lines of a cut text. It names at most 20 missing rules, fewer when the ids are long for `limit`. */
function truncationNotice(total: number, omitted: string[], limit: number): string {
  const idRoom = Math.max(40, Math.floor(limit / 10));
  const names: string[] = [];
  for (const id of omitted.slice(0, 20)) {
    if ([...names, id].join(", ").length > idRoom) break;
    names.push(id);
  }
  const more = omitted.length > names.length ? `, and ${omitted.length - names.length} more` : "";
  const list = names.length > 0 ? `: ${names.join(", ")}${more}` : "";
  return [
    "[Knowledge Truncated]",
    omitted.length > 0 ? `${omitted.length} of ${total} rules are not shown${list}.` : "Some knowledge text is not shown.",
    "Read the source path above if you need the rest.",
  ].join("\n");
}

/**
 * Fit knowledge into `limit` characters without cutting a line. Content that
 * fits is returned unchanged. Otherwise the head of the Rules table is kept
 * first, then rules from the newest id to the oldest, then other text from the
 * top. Kept lines stay in their original order, a code fence that is cut is
 * closed, and a notice names the rules that are left out, newest first.
 * `omitted` holds all of their ids. A row in a code fence is a rule too.
 */
export function fitRules(content: string, limit: number | null): { text: string; total: number; omitted: string[] } {
  const lines = readKnowledgeLines(content);
  const head: number[] = [];
  const rules: Array<{ id: string; index: number }> = [];
  const other: number[] = [];
  let inRules = false;
  lines.forEach(({ text, heading, open }, index) => {
    const trimmed = text.trim();
    if (heading) inRules = trimmed === "## Rules";
    const id = inRules ? RULE_LINE.exec(trimmed)?.[1] : undefined;
    if (id) rules.push({ id, index });
    else if (inRules && (heading || (!open && TABLE_HEAD_LINE.test(trimmed)))) head.push(index);
    else other.push(index);
  });
  if (limit === null || content.length <= Math.max(0, limit)) return { text: content, total: rules.length, omitted: [] };

  const newest = [...rules].sort(byNewestId);
  // The size of the notice depends on what is left out: try, and give back what is too much.
  for (let room = limit; ;) {
    const kept = new Set<number>();
    let used = 0;
    const keep = (index: number): boolean => {
      const size = lines[index]!.text.length + 1;
      if (used + size > room) return false;
      used += size;
      kept.add(index);
      return true;
    };
    head.forEach(keep);
    const omitted = newest.filter((rule) => !keep(rule.index)).map((rule) => rule.id);
    other.every(keep);
    const body = cleanKnowledgeText(lines.filter((_, index) => kept.has(index)).map((line) => line.text).join("\n").trim());
    const notice = truncationNotice(rules.length, omitted, limit);
    const text = body ? `${body}\n\n${notice}` : notice;
    if (text.length <= limit) return { text, total: rules.length, omitted };
    if (used === 0) return { text: "", total: rules.length, omitted };
    room = used - (text.length - limit);
  }
}

/**
 * Split a Markdown table row on un-escaped pipes. Returns the cell values
 * (without the leading/trailing empty fragments from `| ... |`), each
 * trimmed. Escaped pipes (`\|`) inside a cell are preserved as `|` in the
 * output.
 */
export function splitPipeRow(row: string): string[] {
  const cells: string[] = [];
  let current = "";
  for (let i = 0; i < row.length; i++) {
    const ch = row[i];
    if (ch === "\\" && row[i + 1] === "|") {
      current += "|";
      i += 1;
      continue;
    }
    if (ch === "|") {
      cells.push(current.trim());
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.trim().length > 0) {
    cells.push(current.trim());
  }
  // Drop the leading empty fragment from `|<cell>|...|` — the first split
  // produces an empty string before the first pipe.
  if (cells.length > 0 && cells[0] === "") cells.shift();
  return cells;
}
