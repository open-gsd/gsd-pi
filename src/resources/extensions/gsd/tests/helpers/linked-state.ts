import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";

import { closeDatabase } from "../../gsd-db.ts";
import { _clearGsdRootCache } from "../../paths.ts";
import { clearGSDPreferencesCache } from "../../preferences.ts";

export interface LinkedStateFixture {
  /** The real path of a new folder that holds all other ones. */
  top: string;
  /** The home of GSD during the test. */
  home: string;
  /** A Git repository with one commit and without `.gsd`. */
  project: string;
  /** An existing folder that has nothing to do with the project. */
  outside: string;
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** Links the folder `path` to `target`. A junction needs no special right on Windows. */
export function linkFolder(path: string, target: string): void {
  mkdirSync(dirname(path), { recursive: true });
  symlinkSync(target, path, "junction");
}

/** Sets environment variables until the test ends. */
export function setEnv(t: TestContext, values: Record<string, string | undefined>): void {
  const apply = (entries: Record<string, string | undefined>) => {
    for (const [name, value] of Object.entries(entries)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  };
  const before = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]));
  apply(values);
  t.after(() => apply(before));
}

/** Forgets all decisions about projects, as in a new process that did not decide yet. */
export function forgetDecisions(): void {
  const shared = globalThis as Record<symbol, unknown>;
  delete shared[Symbol.for("gsd.projectCommandsRoot")];
  (shared[Symbol.for("gsd.projectTrust")] as Map<string, unknown> | undefined)?.clear();
  _clearGsdRootCache();
  clearGSDPreferencesCache();
}

export function makeLinkedState(t: TestContext): LinkedStateFixture {
  const top = realpathSync.native(mkdtempSync(join(tmpdir(), "gsd-linked-state-")));
  const [home, project, outside] = ["home", "project", "outside"].map((name) => join(top, name));
  for (const folder of [home, project, outside]) mkdirSync(folder!);
  setEnv(t, {
    GSD_HOME: home, GSD_STATE_DIR: undefined, GSD_PROJECT_ID: undefined, GSD_HOST_TRUST_ARGS: undefined,
    GIT_CEILING_DIRECTORIES: top,
  });
  forgetDecisions();
  t.after(() => {
    closeDatabase();
    forgetDecisions();
    rmSync(top, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  git(project!, "init", "-q", "-b", "main");
  git(project!, "config", "user.name", "Test");
  git(project!, "config", "user.email", "test@example.com");
  git(project!, "commit", "-q", "--allow-empty", "-m", "start");
  return { top, home: home!, project: project!, outside: outside! };
}

/** The names of all entries below `folder`. The walk stops at the path `omit` and at links. */
function namesWithout(folder: string, omit: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    if (path === omit) return [];
    return entry.isDirectory() ? [entry.name, ...namesWithout(path, omit).map((name) => join(entry.name, name))] : [entry.name];
  });
}

/** Each path below `folder`, with the content of each file. Exactly the path `omit` is left out, and nothing in it is listed or read. */
export function contents(folder: string, omit?: string): Record<string, string> {
  const found: Record<string, string> = {};
  const names = omit === undefined ? readdirSync(folder, { recursive: true }) as string[] : namesWithout(folder, omit);
  for (const name of names.sort()) {
    const path = join(folder, name);
    found[name] = statSync(path).isFile() ? readFileSync(path, "base64") : "folder";
  }
  return found;
}

/** Writes the record that names the checkout or the remote of the state folder `folder`. */
export function writeRepoMeta(folder: string, names: { gitRoot?: string; remoteUrl?: string }): void {
  writeFileSync(join(folder, "repo-meta.json"), JSON.stringify({
    version: 1, hash: "kept", gitRoot: names.gitRoot ?? "", remoteUrl: names.remoteUrl ?? "", createdAt: "2026-01-01T00:00:00.000Z",
  }));
}
