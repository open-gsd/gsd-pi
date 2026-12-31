/**
 * Skill-related preferences: resolution, discovery, and formatting.
 *
 * Contains all logic for resolving skill references from preferences
 * to absolute filesystem paths, plus skill discovery and staleness config.
 */

import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { getSkillDirectories } from "@gsd/pi-coding-agent";
import { isProjectTrusted } from "../../shared/project-trust.js";
import { gsdHome } from "./gsd-home.js";

import type {
  GSDPreferences,
  SkillDiscoveryMode,
  SkillResolution,
  SkillResolutionReport,
} from "./preferences-types.js";
import { validatePreferences } from "./preferences-validation.js";

// Re-export types so existing consumers of ./preferences-skills.js keep working
export type { GSDSkillRule, SkillDiscoveryMode, SkillResolution, SkillResolutionReport } from "./preferences-types.js";

/**
 * Known skill directories for **preference reference resolution** (bare skill names).
 *
 * Sourced from the shared taxonomy (`@gsd/pi-coding-agent` `getSkillDirectories`)
 * so preference resolution, mid-session discovery, and the PackageManager
 * catalog all agree on which directories exist. The `method` is derived from
 * each entry's scope.
 *
 * Note: the ResourceLoader catalog uses PackageManager precedence instead —
 * project `.gsd/skills` and `.agents/skills` can override bundled GSD skills
 * on name collision. See docs/dev/what-is-pi/09-the-customization-stack.md.
 *
 * The directories of the project are left out unless the user trusts it. The
 * question can start Git, so it is asked only when one of them exists.
 */
export function getSkillSearchDirs(cwd: string): Array<{ dir: string; method: SkillResolution["method"] }> {
  const entries = getSkillDirectories({ cwd, gsdHome: gsdHome() });
  const useProject = entries.some((entry) => entry.scope === "project" && existsSync(entry.path)) && isProjectTrusted(cwd);
  return entries
    .filter((entry) => entry.scope === "user" || useProject)
    .map((entry) => ({
      dir: entry.path,
      method: entry.scope === "project" ? "project-skill" : "user-skill",
    }));
}

/** Every skill that `preferences` name, once, in the form they name it: a name or a path. */
export function namedSkills(preferences: GSDPreferences): string[] {
  return [...new Set([
    ...(preferences.always_use_skills ?? []),
    ...(preferences.prefer_skills ?? []),
    ...(preferences.avoid_skills ?? []),
    ...(preferences.skill_rules ?? []).flatMap((rule) => [...(rule.use ?? []), ...(rule.prefer ?? []), ...(rule.avoid ?? [])]),
  ])];
}

/**
 * Resolve a single skill reference to an absolute path.
 *
 * Resolution order:
 * 1. Absolute path to a file -> check existsSync
 * 2. Absolute path to a directory -> check for SKILL.md inside
 * 3. Bare name -> scan known skill directories for <name>/SKILL.md
 */
export function resolveSkillReference(ref: string, cwd: string): SkillResolution {
  const trimmed = ref.trim();

  // Expand tilde
  const expanded = trimmed.startsWith("~/")
    ? join(homedir(), trimmed.slice(2))
    : trimmed;

  // Absolute path
  if (isAbsolute(expanded)) {
    // Direct file reference
    if (existsSync(expanded)) {
      // Check if it's a directory -- look for SKILL.md inside
      try {
        const stat = statSync(expanded);
        if (stat.isDirectory()) {
          const skillFile = join(expanded, "SKILL.md");
          if (existsSync(skillFile)) {
            return { original: ref, resolvedPath: skillFile, method: "absolute-dir" };
          }
          return { original: ref, resolvedPath: null, method: "unresolved" };
        }
      } catch { /* fall through */ }
      return { original: ref, resolvedPath: expanded, method: "absolute-path" };
    }
    // Maybe it's a directory path without SKILL.md suffix
    const withSkillMd = join(expanded, "SKILL.md");
    if (existsSync(withSkillMd)) {
      return { original: ref, resolvedPath: withSkillMd, method: "absolute-dir" };
    }
    return { original: ref, resolvedPath: null, method: "unresolved" };
  }

  // Bare name -- scan known skill directories
  for (const { dir, method } of getSkillSearchDirs(cwd)) {
    if (!existsSync(dir)) continue;
    try {
      const entries = readdirSync(dir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        if (entry.name === expanded) {
          const skillFile = join(dir, entry.name, "SKILL.md");
          if (existsSync(skillFile)) {
            return { original: ref, resolvedPath: skillFile, method };
          }
        }
      }
    } catch { /* directory not readable -- skip */ }
  }

  return { original: ref, resolvedPath: null, method: "unresolved" };
}

/**
 * Resolve all skill references in a preferences object, each one once.
 */
export function resolveAllSkillReferences(preferences: GSDPreferences, cwd: string): SkillResolutionReport {
  const validated = validatePreferences(preferences).preferences;
  preferences = validated;

  const resolutions = new Map<string, SkillResolution>();
  const warnings: string[] = [];

  for (const ref of namedSkills(preferences)) {
    const result = resolveSkillReference(ref, cwd);
    resolutions.set(ref, result);
    if (result.method === "unresolved") warnings.push(ref);
  }

  return { resolutions, warnings };
}

// resolveSkillDiscoveryMode and resolveSkillStalenessDays moved to
// preferences.ts to break circular dependency (they need loadEffectiveGSDPreferences).
