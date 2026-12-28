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

interface CodeFence {
  /** Index of the opening line. */
  start: number;
  /** Index of the last line that belongs to the fence. */
  end: number;
  closed: boolean;
  /** The line that closes it. */
  closer: string;
}

const FENCE_LINE = /^(\s*(?:(?:[-*+]|\d+[.)])\s+)*)(`{3,}|~{3,})(.*)$/;

/**
 * Find the code fences of a Markdown text. When all fences are closed, a
 * `## ` line inside one is text, not a heading. When one is not closed, a
 * `## ` line ends every open fence, so it cannot hide the sections after it.
 * An opening line with a language ends an open fence of the same kind too.
 */
function findCodeFences(lines: string[]): CodeFence[] {
  const scan = (headingEndsFence: boolean): CodeFence[] => {
    const fences: CodeFence[] = [];
    let open: { start: number; marker: string; closer: string } | undefined;
    const finish = (last: number, closed: boolean): void => {
      if (!open) return;
      let end = last;
      while (end > open.start && lines[end]!.trim() === "") end--;
      fences.push({ start: open.start, end, closed, closer: open.closer });
      open = undefined;
    };
    lines.forEach((line, index) => {
      if (headingEndsFence && line.trim().startsWith("## ")) return finish(index - 1, false);
      const [, prefix = "", marker = "", info = ""] = FENCE_LINE.exec(line) ?? [];
      if (!marker || (marker.startsWith("`") && info.includes("`"))) return;
      if (open) {
        if (marker[0] !== open.marker[0] || marker.length < open.marker.length) return;
        if (!info.trim()) return prefix.trim() ? undefined : finish(index, true);
        finish(index - 1, false);
      }
      open = { start: index, marker, closer: prefix.replace(/\S/g, " ") + marker };
    });
    finish(lines.length - 1, false);
    return fences;
  };
  const fences = scan(false);
  return fences.every((fence) => fence.closed) ? fences : scan(true);
}

/** Close every code fence that a text leaves open, so it cannot swallow what comes after it. */
export function closeCodeFences(text: string): string {
  const lines = text.split("\n");
  const open = findCodeFences(lines).filter((fence) => !fence.closed);
  if (open.length === 0) return text;
  for (const fence of open.reverse()) lines.splice(fence.end + 1, 0, fence.closer);
  return lines.join("\n");
}

/** Knowledge text as a prompt may show it: LF line ends and no open code fence. */
export function cleanKnowledgeText(text: string): string {
  return closeCodeFences(normalizeLineEnds(text));
}

export function normalizeLineEnds(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

/** The indexes of the `## ` headings: lines inside a code fence do not count. */
export function sectionHeadings(lines: string[]): Set<number> {
  const fences = findCodeFences(lines);
  return new Set(lines.flatMap((line, index) =>
    line.trim().startsWith("## ") && !fences.some((fence) => index > fence.start && index <= fence.end) ? [index] : []));
}

/**
 * Parse KNOWLEDGE.md into row records. Skips intro prose, table headers,
 * separator lines, and rows from unrecognized sections. Each row's first
 * cell must match the section's expected prefix (K/P/L + digits).
 */
export function parseKnowledgeRows(content: string): KnowledgeRow[] {
  const rows: KnowledgeRow[] = [];
  if (!content.trim()) return rows;

  const lines = normalizeLineEnds(content).split("\n");
  const headings = sectionHeadings(lines);
  let activeSection: (typeof KNOWLEDGE_SECTIONS)[number] | undefined;

  for (const [index, line] of lines.entries()) {
    const trimmed = line.trim();
    if (headings.has(index)) {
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
  const lines = content.split("\n");
  const headings = [...sectionHeadings(lines)];
  const rulesIdx = headings.find((index) => lines[index]!.trim() === "## Rules") ?? -1;
  if (rulesIdx === -1) return content;

  // End of the Rules section is the next `## ` heading (Patterns or
  // Lessons Learned) or end-of-file. Drop trailing blank lines so the
  // caller can join the slice without producing a triple newline.
  const endIdx = headings.find((index) => index > rulesIdx) ?? lines.length;
  const slice = lines.slice(0, endIdx);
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

const TABLE_HEAD_LINE = /^\|\s*(#|-+)\s*\|/;
const RULE_LINE = /^\|\s*(K\d+|MEM\d+)\s*\|/;

/** True when the content holds more than the default intro, headings and empty tables. */
export function hasKnowledgeText(content: string): boolean {
  return content.replace(KNOWLEDGE_DEFAULT_INTRO, "").split("\n").some((line) => {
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
 * Fit knowledge into `limit` characters without cutting a line or a code
 * fence. Content that fits is returned unchanged. Otherwise the head of the
 * Rules table is kept first, then rules from the newest id to the oldest, then
 * other text from the top. Kept parts stay in their original order, and a
 * notice names the rules that are left out, newest first. `omitted` holds all
 * of their ids. `content` must have no open code fence (`cleanKnowledgeText`).
 */
export function fitRules(content: string, limit: number | null): { text: string; total: number; omitted: string[] } {
  const lines = content.split("\n");
  const fences = new Map(findCodeFences(lines).map((fence) => [fence.start, fence.end]));
  // A part is one line, or one whole code fence.
  const parts: string[] = [];
  const head: number[] = [];
  const rules: Array<{ id: string; part: number }> = [];
  const other: number[] = [];
  let inRules = false;
  for (let index = 0; index < lines.length; index++) {
    const part = parts.length;
    const fenceEnd = fences.get(index);
    if (fenceEnd !== undefined) {
      parts.push(lines.slice(index, fenceEnd + 1).join("\n"));
      other.push(part);
      index = fenceEnd;
      continue;
    }
    parts.push(lines[index]!);
    const trimmed = lines[index]!.trim();
    if (trimmed.startsWith("## ")) inRules = trimmed === "## Rules";
    const id = inRules ? RULE_LINE.exec(trimmed)?.[1] : undefined;
    if (id) rules.push({ id, part });
    else if (inRules && (trimmed === "## Rules" || TABLE_HEAD_LINE.test(trimmed))) head.push(part);
    else other.push(part);
  }
  if (limit === null || content.length <= Math.max(0, limit)) return { text: content, total: rules.length, omitted: [] };

  const newest = [...rules].sort(byNewestId);
  // The size of the notice depends on what is left out: try, and give back what is too much.
  for (let room = limit; ;) {
    const kept = new Set<number>();
    let used = 0;
    const keep = (part: number): boolean => {
      const size = parts[part]!.length + 1;
      if (used + size > room) return false;
      used += size;
      kept.add(part);
      return true;
    };
    head.forEach(keep);
    const omitted = newest.filter((rule) => !keep(rule.part)).map((rule) => rule.id);
    other.every(keep);
    const body = parts.filter((_, part) => kept.has(part)).join("\n").trim();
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
