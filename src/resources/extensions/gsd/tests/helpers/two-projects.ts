import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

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

/** `folder` is the start folder, and the folder of this process. `commandsRoot` is the project of the commands. */
export function startWithTwoProjects(repo: string, kind: TwoProjects): { folder: string; commandsRoot: string; app: string } {
  const app = join(repo, "app");
  const other = kind === "other project";
  const folder = other ? join(app, "src") : app;
  const write = (path: string, content: string) => {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  };
  for (const path of [join(app, ".gsd"), join(app, "src")]) mkdirSync(path, { recursive: true });
  execFileSync("git", ["init", "-q", repo]);
  for (const project of other ? [repo, app] : [repo]) write(join(project, ".gsd", "PREFERENCES.md"), "---\nversion: 1\n---\n");
  const answers = kind === "outer no" || kind === "inner no" ? { [repo]: kind === "inner no", [app]: kind === "outer no" } : {};
  write(join(getAgentDir(), "trust.json"), JSON.stringify(answers));
  // A test process has a new project for each test. A start of gsd has one.
  const shared = globalThis as Record<symbol, unknown>;
  (shared[Symbol.for("gsd.projectTrust")] as Map<string, unknown>).clear();
  delete shared[Symbol.for("gsd.projectCommandsRoot")];
  _clearGsdRootCache();
  process.chdir(folder);
  decideProjectTrust({ folder, agentDir: getAgentDir(), flag: other ? true : undefined });
  return { folder, commandsRoot: other ? app : repo, app };
}
