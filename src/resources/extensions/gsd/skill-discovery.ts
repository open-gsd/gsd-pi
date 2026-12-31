/**
 * GSD Skill Discovery
 *
 * Detects skills installed during auto-mode by comparing the current
 * installed catalog and skill directories against a snapshot taken at auto-mode start.
 *
 * New skills are surfaced via resource reload when possible, with a fallback
 * prompt block when reload fails before the next agent turn.
 */

import { existsSync, readdirSync, readFileSync, type Dirent } from "node:fs";
import { join, resolve } from "node:path";
import { getSkillSearchDirs } from "./preferences-skills.js";
import { getInstalledSkills, normalizeSkillName } from "./skills.js";

export interface DiscoveredSkill {
  name: string;
  description: string;
  location: string;
}

/**
 * Snapshot state. `cwd` is captured at snapshot time so every detection pass
 * during the session scans the dirs of the same project + user (the bug fix:
 * previously only user dirs were scanned, so skills installed into the project
 * mid-session were silently missed).
 */
interface SkillSnapshotState {
  baselineNames: Set<string>;
  cwd: string;
}

let snapshot: SkillSnapshotState | null = null;

/**
 * Snapshot the current installed skill catalog. Call at auto-mode start.
 * `cwd` is the project base path; skills dropped into `<cwd>/.agents/skills/`,
 * `<cwd>/.claude/skills/`, or `<cwd>/.gsd/skills/` mid-session are detected
 * when the user trusts the project.
 */
export function snapshotSkills(options?: { cwd?: string }): void {
  const cwd = resolve(options?.cwd ?? process.cwd());
  snapshot = { baselineNames: snapshotCurrentSkillNames(cwd), cwd };
}

/**
 * Clear the snapshot. Call when auto-mode stops.
 */
export function clearSkillSnapshot(): void {
  snapshot = null;
}

/**
 * Check if a snapshot is active (auto-mode is running with discovery).
 */
export function hasSkillSnapshot(): boolean {
  return snapshot !== null;
}

/**
 * Detect skills installed since the snapshot was taken.
 * Returns skill metadata for any new skills found in the loader catalog or on disk.
 */
export function detectNewSkills(): DiscoveredSkill[] {
  if (!snapshot) return [];

  const newSkills: DiscoveredSkill[] = [];
  for (const skill of getCurrentSkillsForDiscovery(snapshot.cwd)) {
    const normalized = normalizeSkillName(skill.name);
    if (snapshot.baselineNames.has(normalized)) continue;
    newSkills.push(skill);
  }

  return newSkills;
}

/**
 * Reload the skill catalog when auto-mode detects newly installed skills.
 * Returns discovered skills even if reload fails so callers can surface them
 * in the prompt. Updates the snapshot baseline only after a successful reload
 * so detection is retried after failures.
 */
export async function refreshCatalogForNewSkills(options?: {
  reload?: () => Promise<void>;
  notify?: (message: string, level: "info" | "warning") => void;
}): Promise<DiscoveredSkill[]> {
  const newSkills = detectNewSkills();
  if (newSkills.length === 0) return [];

  if (options?.reload) {
    try {
      await options.reload();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      options.notify?.(`GSD: failed to reload skill catalog: ${message}`, "warning");
      return newSkills;
    }
  }

  // Re-snapshot, preserving the project captured at auto-mode start.
  if (snapshot) snapshotSkills({ cwd: snapshot.cwd });
  const names = newSkills.map((skill) => skill.name).join(", ");
  options?.notify?.(`GSD: loaded new skills: ${names}`, "info");
  return newSkills;
}

export function appendDiscoveredSkillsFallback(systemPrompt: string, skills: DiscoveredSkill[]): string {
  const missingSkills = skills.filter(skill => !systemPrompt.includes(skill.location));
  if (missingSkills.length === 0) return systemPrompt;

  return `${systemPrompt}\n\n${formatDiscoveredSkillsXml(missingSkills)}`;
}

// ─── Internals ────────────────────────────────────────────────────────────────

function formatDiscoveredSkillsXml(skills: DiscoveredSkill[]): string {
  const lines = [
    "<newly_discovered_skills>",
    "  <note>These skills were detected after this session started and may be absent from &lt;available_skills&gt;. If relevant, read the skill file at its location before using it.</note>",
  ];

  for (const skill of skills) {
    lines.push(
      "  <skill>",
      `    <name>${escapeXml(skill.name)}</name>`,
      `    <description>${escapeXml(skill.description)}</description>`,
      `    <location>${escapeXml(skill.location)}</location>`,
      "  </skill>",
    );
  }

  lines.push("</newly_discovered_skills>");
  return lines.join("\n");
}

function escapeXml(value: string): string {
  return value.replace(/[<>&'"]/g, (char) => {
    switch (char) {
      case "<": return "&lt;";
      case ">": return "&gt;";
      case "&": return "&amp;";
      case "'": return "&apos;";
      case "\"": return "&quot;";
      default: return char;
    }
  });
}

function snapshotCurrentSkillNames(cwd: string): Set<string> {
  return new Set(getCurrentSkillsForDiscovery(cwd).map(skill => normalizeSkillName(skill.name)));
}

function getCurrentSkillsForDiscovery(cwd: string): DiscoveredSkill[] {
  const skills = new Map<string, DiscoveredSkill>();
  for (const skill of getInstalledSkills()) {
    const normalized = normalizeSkillName(skill.name);
    skills.set(normalized, {
      name: skill.name,
      description: skill.description || `Skill: ${skill.name}`,
      location: skill.filePath,
    });
  }

  for (const skill of getDiskSkills(getSkillSearchDirs(cwd).map(({ dir }) => dir))) {
    const normalized = normalizeSkillName(skill.name);
    if (!skills.has(normalized)) skills.set(normalized, skill);
  }

  return [...skills.values()];
}

function getDiskSkills(searchDirs: string[]): DiscoveredSkill[] {
  const skills = new Map<string, DiscoveredSkill>();
  for (const dir of searchDirs) {
    if (!existsSync(dir)) continue;
    let entries: Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const skillMdPath = join(dir, entry.name, "SKILL.md");
      if (!existsSync(skillMdPath)) continue;

      const meta = parseSkillFrontmatter(skillMdPath);
      const name = meta?.name || entry.name;
      const normalized = normalizeSkillName(name);
      if (skills.has(normalized)) continue;
      skills.set(normalized, {
        name,
        description: meta?.description || `Skill: ${name}`,
        location: skillMdPath,
      });
    }
  }
  return [...skills.values()];
}

function parseSkillFrontmatter(path: string): { name?: string; description?: string } | null {
  try {
    const content = readFileSync(path, "utf-8");
    if (!content.startsWith("---\n")) return null;
    const endIdx = content.indexOf("\n---", 4);
    if (endIdx === -1) return null;

    const fm = content.slice(4, endIdx);
    const result: { name?: string; description?: string } = {};

    const nameMatch = fm.match(/^name:\s*(.+)$/m);
    if (nameMatch) result.name = nameMatch[1].trim();

    const descMatch = fm.match(/^description:\s*(.+)$/m);
    if (descMatch) result.description = descMatch[1].trim();

    return result;
  } catch {
    return null;
  }
}
