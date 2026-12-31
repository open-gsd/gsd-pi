// Project with a finished milestone and the user's own uncommitted files.

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

import { createAutoWorktree } from "../../auto-worktree-creation.ts";
import { mergeMilestoneToMain } from "../../auto-worktree-merge.ts";
import { ensureGitignore } from "../../gitignore.ts";
import { closeDatabase, openDatabase } from "../../gsd-db.ts";
import { mergeCompletedMilestone } from "../../parallel-merge.ts";
import { _clearGsdRootCache } from "../../paths.ts";
import { ensureGsdSymlink } from "../../repo-identity.ts";
import { _resetServiceCache } from "../../worktree.ts";
import { seedCanonicalMergeReadyMilestone } from "../merge-ready-fixture.ts";
import { approvedProject } from "./approved-project.ts";

export const LAYOUTS = ["default", "ignored-link", "ignored-folder", "tracked", "absent"] as const;
export type Layout = (typeof LAYOUTS)[number];
export const ROUTES = ["closeout", "parallel merge"] as const;
export type Route = (typeof ROUTES)[number];

const roadmap = (id: string) => `# ${id}: Feature\n\n## Slices\n- [x] **S01: Feature**\n`;

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, stdio: ["ignore", "pipe", "pipe"], encoding: "utf-8" }).trimEnd();
}

export function write(root: string, path: string, content: string): void {
  writeFileSync(join(root, path), content);
}

/** Content on disk with `\n` line ends, or null when nothing is there. */
export function onDisk(root: string, path: string): string | null {
  return existsSync(join(root, path)) ? readFileSync(join(root, path), "utf8").replaceAll("\r\n", "\n") : null;
}

/** Give the test its own home, and leave the project folder before the folders are removed. */
export function isolate(t: TestContext): void {
  const cwd = process.cwd();
  const home = realpathSync(mkdtempSync(join(tmpdir(), "gsd-local-edits-home-")));
  const saved = ["HOME", "USERPROFILE", "GSD_HOME"].map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, { HOME: home, USERPROFILE: home, GSD_HOME: join(home, ".gsd") });
  _clearGsdRootCache();
  _resetServiceCache();
  t.after(() => {
    closeDatabase();
    process.chdir(cwd);
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    _clearGsdRootCache();
    _resetServiceCache();
    remove(home);
  });
}

function remove(path: string): void {
  try { rmSync(path, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); } catch { /* Windows EPERM */ }
}

export function createProject(t: TestContext, files: string[], autocrlf: boolean, name = "gsd-local-edits-"): string {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), name)));
  t.after(() => remove(repo));
  git(repo, "init", "-b", "main");
  git(repo, "config", "user.email", "test@example.com");
  git(repo, "config", "user.name", "Test User");
  git(repo, "config", "core.autocrlf", String(autocrlf));
  for (const file of files) write(repo, file, `base ${file}\n`);
  git(repo, "add", ".");
  git(repo, "commit", "-m", "init");
  return repo;
}

function applyLayout(t: TestContext, repo: string, layout: Layout): void {
  if (layout === "default") {
    ensureGsdSymlink(repo);
    ensureGitignore(repo);
  } else if (layout !== "absent") {
    if (layout !== "tracked") write(repo, ".gitignore", ".gsd\n.gsd-id\n");
    if (layout === "ignored-link") {
      const state = realpathSync(mkdtempSync(join(tmpdir(), "gsd-local-edits-state-")));
      t.after(() => remove(state));
      symlinkSync(state, join(repo, ".gsd"), "junction");
      approvedProject(repo); // the target is no state folder of GSD
    } else {
      mkdirSync(join(repo, ".gsd"));
    }
    write(repo, ".gsd/NOTES.md", "state\n");
  }
  git(repo, "add", ".");
  if (git(repo, "status", "--porcelain")) git(repo, "commit", "-m", "layout");
  if (layout === "absent") mkdirSync(join(repo, ".gsd"));
}

export interface MergeProject {
  repo: string;
  /** Runs the merge; returns the error message, or null when it went through. */
  merge(milestoneId?: string): Promise<string | null>;
  /** Paths outside `.gsd` in all commits that the merges made. */
  committed(): string[];
}

/** Finish a milestone that commits these files in its worktree, so that it is ready to merge. */
export function finishMilestone(repo: string, id: string, route: Route, files: Record<string, string>): void {
  if (route === "parallel merge") {
    mkdirSync(join(repo, ".gsd/milestones", id), { recursive: true });
    write(repo, ".gsd/preferences.md", "## Git\n- isolation: worktree\n");
    write(repo, `.gsd/milestones/${id}/${id}-ROADMAP.md`, roadmap(id));
  }
  const worktree = createAutoWorktree(repo, id);
  for (const [path, content] of Object.entries(files)) write(worktree, path, content);
  git(worktree, "add", ...Object.keys(files));
  git(worktree, "commit", "-m", `work of ${id}`);
  seedCanonicalMergeReadyMilestone(repo, id, { sourceTree: worktree });
  if (route === "parallel merge") process.chdir(repo);
}

/** A project whose finished milestone M001 adds app.ts, ready to merge. */
export function createMergeProject(t: TestContext, layout: Layout, route: Route, files: string[], options: { autocrlf?: boolean; milestoneFiles?: Record<string, string> } = {}): MergeProject {
  isolate(t);
  const repo = createProject(t, files, options.autocrlf ?? false);
  applyLayout(t, repo, layout);
  const base = git(repo, "rev-parse", "main");
  finishMilestone(repo, "M001", route, { "app.ts": "export const app = true;\n", ...options.milestoneFiles });
  return {
    repo,
    async merge(id = "M001") {
      if (route === "parallel merge") {
        const result = await mergeCompletedMilestone(repo, id);
        return result.success ? null : result.error ?? "no reason";
      }
      try {
        mergeMilestoneToMain(repo, id, roadmap(id));
        return null;
      } catch (error) {
        return (error as Error).message;
      }
    },
    committed: () => git(repo, "log", "-z", "--name-only", "--no-renames", "--ignore-submodules=none", "--format=", `${base}..main`)
      .split("\0").filter((path) => path && !path.startsWith(".gsd")),
  };
}

/** Status and staged content outside `.gsd`, one line for each file. */
export function status(repo: string): string[] {
  return [...git(repo, "status", "--porcelain", "-uall").split("\n"), ...git(repo, "ls-files", "-s").split("\n")]
    .filter((line) => line && !line.includes(".gsd"));
}

/** The ids in the stash list, newest first. */
export function stashes(repo: string): string[] {
  return git(repo, "stash", "list", "--format=%H").split("\n").filter(Boolean);
}

/** The message of a merge that stopped, with a pattern for Git's own words. */
export function stopMessage(repo: string, reason: string, stash?: string): RegExp {
  const text = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^Merge not started: Git could not set aside the uncommitted files in ${text(repo)}: ${reason}\n`
    + `${stash ? `Your files may be partly in Git stash ${stash}\\. ` : ""}Before you try again, in that folder, check with:\ngit status`
    + `${stash ? `\ngit stash show --include-untracked ${stash}` : ""}$`, "s");
}

/** Where Git does not ignore gsd.db, a stash that failed half way has it too. Takes it back, as the user would. */
export function bringBackDatabase(repo: string, stash: string): void {
  if (!git(repo, "ls-tree", "--name-only", `${stash}^3`, ".gsd/gsd.db")) return;
  closeDatabase();
  mkdirSync(join(repo, ".gsd"), { recursive: true });
  writeFileSync(join(repo, ".gsd/gsd.db"), execFileSync("git", ["cat-file", "blob", `${stash}^3:.gsd/gsd.db`], { cwd: repo, maxBuffer: 2 ** 28 }));
  openDatabase(join(repo, ".gsd/gsd.db"));
}

/** Windows only: another program keeps the file open and does not share it for deletion. Returns how to close it. */
export async function holdOpen(t: TestContext, file: string): Promise<() => Promise<void>> {
  const child = spawn("powershell", ["-NoProfile", "-Command",
    "$f=[IO.File]::Open($env:HELD_FILE,'Open','ReadWrite','ReadWrite'); [Console]::Out.WriteLine('open'); [void][Console]::In.ReadLine()"],
    { cwd: tmpdir(), env: { ...process.env, HELD_FILE: file }, stdio: ["pipe", "pipe", "ignore"] });
  const closed = new Promise<void>((done) => child.once("exit", () => done()));
  const close = async () => { child.kill(); await closed; };
  t.after(close);
  const first = await new Promise<string>((done) => child.stdout.once("data", (data) => done(String(data))));
  assert.match(first, /open/);
  return close;
}
