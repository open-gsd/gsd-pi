import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { TestContext } from "node:test";

import { getAgentDir } from "@gsd/pi-coding-agent";

import { decideProjectTrust } from "../../../../shared/project-trust.ts";
import { _clearGsdRootCache } from "../../paths.ts";

/**
 * Starts in a checkout where files and commands belong to different projects (ADR-052).
 * `inner no` and `outer no`: a start in `repo/app`, which has an empty `.gsd`. The files are those of `app`,
 * the commands those of `repo`. The title says which of the two saved answers is no. The other one is yes.
 * `unanswered`: the same start without an answer.
 * `other project`: a start in `repo/app/src` with a yes for this run. Both projects are initialized. The files
 * are those of `repo`, the commands those of `app`.
 */
export type TwoProjects = "outer no" | "inner no" | "unanswered" | "other project";

/** A test process has a new project for each test. A start of gsd has one. */
function forgetStart(): void {
  const shared = globalThis as Record<symbol, unknown>;
  (shared[Symbol.for("gsd.projectTrust")] as Map<string, unknown>).clear();
  delete shared[Symbol.for("gsd.projectCommandsRoot")];
  _clearGsdRootCache();
}

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

const INITIALIZED = "---\nversion: 1\n---\n";

/**
 * `folder` is the start folder, and the folder of this process. `commandsRoot` is the project of the commands.
 * `alias` makes another path of the start folder. GSD then starts through that path.
 */
export function startWithTwoProjects(
  repo: string, kind: TwoProjects, alias = (folder: string) => folder,
): { folder: string; commandsRoot: string; app: string } {
  const app = join(repo, "app");
  const other = kind === "other project";
  for (const path of [join(app, ".gsd"), join(app, "src")]) mkdirSync(path, { recursive: true });
  execFileSync("git", ["init", "-q", repo]);
  for (const project of other ? [repo, app] : [repo]) write(join(project, ".gsd", "PREFERENCES.md"), INITIALIZED);
  const answers = kind === "outer no" || kind === "inner no" ? { [repo]: kind === "inner no", [app]: kind === "outer no" } : {};
  write(join(getAgentDir(), "trust.json"), JSON.stringify(answers));
  const folder = alias(other ? join(app, "src") : app);
  forgetStart();
  process.chdir(folder);
  decideProjectTrust({ folder, agentDir: getAgentDir(), flag: other ? true : undefined });
  return { folder, commandsRoot: other ? app : repo, app };
}

export function testGit(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", ...args], { cwd, stdio: "pipe" });
}

/** An initialized project that is a repository with one commit. `files` are in the commit. */
export function initializedProject(root: string, files: Record<string, string> = {}): string {
  for (const [name, content] of Object.entries(files)) write(join(root, name), content);
  mkdirSync(root, { recursive: true });
  testGit(root, "init", "-q", "-b", "main");
  testGit(root, "add", "--all");
  testGit(root, "commit", "-q", "--allow-empty", "-m", "first");
  write(join(root, ".gsd", "PREFERENCES.md"), INITIALIZED);
  return root;
}

/** Starts in `folder` with these saved answers. */
export function startWithAnswers(folder: string, answers: Record<string, boolean>, agentDir = getAgentDir()): void {
  write(join(agentDir, "trust.json"), JSON.stringify(answers));
  forgetStart();
  decideProjectTrust({ folder, agentDir });
}

/**
 * A start in the project `own`, which has a yes. `other` is another project, with a no, and `worktree` is one that
 * GSD made for it. `GSD_PROJECT_ROOT` names `own`, as in auto mode. `files` are in `other` and in its worktree.
 */
export function startBesideOtherProject(
  t: TestContext, base: string, files: Record<string, string> = {}, agentDir = getAgentDir(),
): { own: string; other: string; worktree: string } {
  const own = initializedProject(join(base, "own"));
  const other = initializedProject(join(base, "other"), files);
  const worktree = join(other, ".gsd-worktrees", "M999");
  testGit(other, "worktree", "add", "-q", worktree);
  const before = process.env.GSD_PROJECT_ROOT;
  process.env.GSD_PROJECT_ROOT = own;
  t.after(() => {
    if (before === undefined) delete process.env.GSD_PROJECT_ROOT;
    else process.env.GSD_PROJECT_ROOT = before;
  });
  startWithAnswers(own, { [own]: true, [other]: false }, agentDir);
  return { own, other, worktree };
}
