// Project/App: gsd-pi
// File Purpose: Throwaway projects with a real database for the layout rescue tests.

import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

import { openWorkflowDatabase } from "../../db-workspace.ts";
import { closeDatabase, insertMilestone, insertSlice, insertTask, openDatabase } from "../../gsd-db.ts";

/** A project with one planned task in an open database and no plan files. `folder` is its place in a new temporary folder. */
export function makeProject(t: TestContext, { bound = true, folder = "" } = {}): string {
  const temporary = realpathSync.native(mkdtempSync(join(tmpdir(), "gsd-rescue-")));
  const base = join(temporary, folder);
  const cwd = process.cwd();
  t.after(async () => {
    process.chdir(cwd);
    closeDatabase();
    // Not rmSync: a child process of the session start ends only while this process does not block.
    await rm(temporary, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  mkdirSync(join(base, ".gsd"), { recursive: true });
  openDatabase(join(base, ".gsd", "gsd.db"));
  insertMilestone({ id: "M001", title: "Foundation", status: "active" });
  insertSlice({ milestoneId: "M001", id: "S01", title: "Tooling", status: "pending", risk: "low", depends: [], demo: "it runs", sequence: 1 });
  insertTask({ milestoneId: "M001", sliceId: "S01", id: "T01", title: "Init", status: "pending", sequence: 1 });
  if (!bound) return base;
  // GSD's own way to open a project; the first time it also binds the database to the folder.
  closeDatabase();
  const opened = openWorkflowDatabase(base);
  if (!opened.ok) throw opened.error ?? new Error(opened.reason);
  return base;
}

export function put(base: string, path: string, content = `${path}\n`): void {
  mkdirSync(join(base, path, ".."), { recursive: true });
  writeFileSync(join(base, path), content);
}

export function putEqualTrees(base: string): void {
  put(base, ".gsd/milestones/M001/note.md", "same\n");
  put(base, ".gsd/milestones.migrating/M001/note.md", "same\n");
}

/** Every file below `folder` except the database, with its bytes. */
export function fileBytes(folder: string): Record<string, string> {
  return Object.fromEntries(readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.name.startsWith("gsd.db"))
    .map((entry) => join(entry.parentPath, entry.name)).sort()
    .map((path) => [path.slice(folder.length + 1).replaceAll("\\", "/"), readFileSync(path, "base64")]));
}
