// Project/App: gsd-pi
// File Purpose: Detect project-root file writes during isolated milestone worktree units.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { minimatch } from "minimatch";
import { GSD_RUNTIME_PATTERNS } from "./gitignore.js";
import { userCommandEnv } from "../../shared/windows-program-lookup.js";

const MAX_SYNC_FINGERPRINT_BYTES = 1_500_000_000;
const ROOT_RUNTIME_PATH_PREFIXES = Array.from(
  new Set(
    GSD_RUNTIME_PATTERNS.map((pattern) => {
      const path = pattern.replace(/\/+$/, "");
      const slash = path.indexOf("/");
      return slash === -1 ? path : path.slice(0, slash);
    }),
  ),
);

export interface RootDirtyEntry {
  path: string;
  status: string;
  fingerprint: string;
}

export interface RootWriteLeak {
  rootPath: string;
  worktreePath: string;
  unitType: string;
  unitId: string;
  files: RootDirtyEntry[];
}

export type RootDirtySnapshot = Map<string, RootDirtyEntry>;

function isRootRuntimePath(path: string): boolean {
  return ROOT_RUNTIME_PATH_PREFIXES.some(
    (prefix) => path === prefix || path.startsWith(`${prefix}/`),
  );
}

function fileFingerprint(rootPath: string, relPath: string): string {
  const absPath = join(rootPath, relPath);
  if (!existsSync(absPath)) return "missing";
  const stat = statSync(absPath);
  if (!stat.isFile()) return `${stat.isDirectory() ? "dir" : "other"}:${stat.size}:${stat.mtimeMs}`;
  if (stat.size > MAX_SYNC_FINGERPRINT_BYTES) return `large:${stat.size}:${stat.mtimeMs}`;
  return createHash("sha256").update(readFileSync(absPath)).digest("hex");
}

export function captureRootDirtySnapshot(rootPath: string): RootDirtySnapshot {
  const snapshot: RootDirtySnapshot = new Map();
  let status = "";
  try {
    status = execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], {
      cwd: rootPath,
      env: userCommandEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      encoding: "utf-8",
    });
  } catch {
    return snapshot;
  }

  for (const line of status.split("\n")) {
    if (!line.trim()) continue;
    const code = line.slice(0, 2);
    if (code !== "??") continue;
    const path = line.slice(3).replace(/^"|"$/g, "");
    if (!path || isRootRuntimePath(path)) continue;
    snapshot.set(path, {
      path,
      status: code,
      fingerprint: fileFingerprint(rootPath, path),
    });
  }
  return snapshot;
}

export function detectRootWriteLeak(input: {
  rootPath: string;
  worktreePath: string;
  unitType: string;
  unitId: string;
  before: RootDirtySnapshot | null | undefined;
  ignorePaths?: string[];
}): RootWriteLeak | null {
  const after = captureRootDirtySnapshot(input.rootPath);
  const leaked: RootDirtyEntry[] = [];
  for (const entry of after.values()) {
    if (input.ignorePaths?.some((glob) => minimatch(entry.path, glob, { dot: true }))) continue;
    const prior = input.before?.get(entry.path);
    if (!prior || prior.fingerprint !== entry.fingerprint) {
      leaked.push(entry);
    }
  }
  if (leaked.length === 0) return null;
  return {
    rootPath: input.rootPath,
    worktreePath: input.worktreePath,
    unitType: input.unitType,
    unitId: input.unitId,
    files: leaked,
  };
}

export function formatRootWriteLeakMessage(leak: RootWriteLeak): string {
  const files = leak.files
    .map((file) => `  ${file.status.padEnd(2)} ${file.path}`)
    .join("\n");
  return [
    `Root-write leak detected after ${leak.unitType} ${leak.unitId}.`,
    `Project root: ${leak.rootPath}`,
    `Expected worktree: ${leak.worktreePath}`,
    "Root files changed during isolated auto-mode:",
    files,
    "Another session may have written these files. Check their origin before changing them or resuming /gsd auto.",
  ].join("\n");
}
