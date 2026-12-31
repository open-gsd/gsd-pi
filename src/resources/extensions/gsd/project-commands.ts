// Project/App: gsd-pi
// File Purpose: Decides whether GSD may run the check commands of a project. Every check command that
// auto mode, a workflow or the doctor runs in a project folder needs a yes for the commands of that
// project: an answer of the user, or the automatic yes for a new, empty project. This is also so for a
// command from the user's own preferences, because it runs in that folder.
// Every runner asks this file, so keep its imports small. The question is in project-commands-start.ts.

import { realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";

import { PROJECT_YES_REFUSAL } from "@opengsd/contracts";

import { isPresent } from "../../shared/git-limits.js";
import { plainText } from "../../shared/plain-text.js";
import { commandsDecision, commandsTrust, INHERITED_NO, type ChangedProject } from "../../shared/project-trust.js";
import { buildScriptCommand, detectPackageManager, readPackageFile } from "./package-manager.js";

export interface ProjectCommand {
  command: string;
  /** Where the command is written, for the user. */
  source: string;
}

export interface ProjectCommands {
  commands: ProjectCommand[];
  /** Something that can name commands could not be read. */
  unreadable: boolean;
}

export type DoctorCheckName = "build" | "test";

/** A check of the doctor. Without `command` and `problem` the project has no script for it. */
export interface DoctorCheck {
  name: DoctorCheckName;
  command?: ProjectCommand;
  /** Why GSD cannot tell what the check would run. */
  problem?: string;
}

/** What these checks of the doctor run. Reads the package.json once: decide and run with the same result. */
export function doctorChecks(folder: string, names: readonly DoctorCheckName[]): DoctorCheck[] {
  const file = readPackageFile(folder);
  if (file === null) return names.map((name) => ({ name, problem: "there is no package.json" }));
  if (file === "unreadable") return names.map((name) => ({ name, problem: "package.json cannot be read" }));
  const manager = detectPackageManager(folder, file) ?? "npm";
  return names.map((name) => {
    if (!Object.hasOwn(file.scripts, name)) return { name };
    const script = file.scripts[name];
    if (typeof script !== "string") return { name, problem: `the script "${name}" in package.json is not a text` };
    if (!script || (name === "test" && script.includes("no test specified"))) return { name };
    return { name, command: { command: buildScriptCommand(manager, name), source: `package.json: ${JSON.stringify(script)}` } };
  });
}

const AGAIN = "Then start gsd again and repeat your command.";
const ONE_RUN = "Or allow one run: repeat your command with --approve before the command word, as in gsd --approve headless ...";

/** A subfolder got its own `.gsd` after the start. The process keeps the project of its start. */
export function newProjectText({ root, commandsRoot }: ChangedProject): string {
  return `${plainText(root)} became a project of its own in this session. This gsd runs commands only in ${plainText(commandsRoot)}. Start gsd again in ${plainText(root)}. Then repeat your command, or continue after a discussion with /gsd auto.`;
}

/** This process has no answer for the project in which the commands run. */
export const OTHER_PROJECT = "This gsd works for another project. Start gsd in that folder.";

/** Names no command: what the user started can be auto mode, a workflow, parallel work or the doctor. */
function howToAllow(trust: ReturnType<typeof commandsTrust>): string {
  if (trust?.source === "changed") return newProjectText(trust);
  switch (trust?.savedNo ? "saved" : trust?.source) {
    case undefined: return OTHER_PROJECT;
    case "saved": return `The saved answer${trust?.answerOf ? ` for ${plainText(trust.answerOf)}` : ""} is no. To change it, type /trust in a terminal in that folder. ${AGAIN} ${ONE_RUN}`;
    case "run": return `${process.env.GSD_NO_FROM_PARENT === "1" ? INHERITED_NO : "--no-approve was given for this run."} To see or change the saved answer, type /trust in a terminal in that folder.`;
    case "never": return `Your setting defaultProjectTrust is "never". Start gsd in that folder in a terminal, type /trust and answer yes. ${AGAIN} ${ONE_RUN}`;
    case "unreadable": return `The saved answers cannot be read: ${plainText(trust?.error ?? "")}. Repair that file. ${AGAIN} ${ONE_RUN}`;
    case "none": return "GSD found no project that a yes could belong to, so --approve has no effect here.";
    default: return `On this computer, start gsd in that folder in a terminal, type /trust and answer yes. ${AGAIN} ${ONE_RUN}`;
  }
}

/**
 * The nearest folder above `folder` that has a `.git`. Any `.git` counts, also a file or one that
 * Git does not use: only Git knows its own rules. Throws when `folder` cannot be read.
 */
export function repositoryAbove(folder: string): string | undefined {
  for (let below = realpathSync.native(folder), above = dirname(below); above !== below; below = above, above = dirname(above)) {
    if (isPresent(join(above, ".git"))) return above;
  }
  return undefined;
}

/** The start folder when its commands run in `root`. An empty subfolder of a repository is one. */
function startFolderIn(root: string): string | undefined {
  const folder = realpathSync.native(process.cwd());
  const path = relative(root, folder);
  return isAbsolute(path) || path === ".." || path.startsWith(`..${sep}`) ? undefined : folder;
}

/**
 * Why the project in `root`, which has no answer, needs one: as the reason in the question, and
 * as a sentence. These are only the words. `settleEmptyProject` decides.
 */
export function whyAsked(root: string): { reason: string; sentence: string } {
  try {
    for (const folder of [startFolderIn(root), root]) {
      const repository = folder && repositoryAbove(folder);
      if (repository) {
        const [inside, above] = [plainText(folder), plainText(repository)];
        return {
          reason: `${inside} lies inside the Git repository ${above}`,
          sentence: `Inside the Git repository ${above} every folder needs a yes, also ${inside}.`,
        };
      }
    }
  } catch {
    // A folder that cannot be read has no better reason.
  }
  return { reason: "this is not a new, empty folder", sentence: "A folder that already has files needs a yes." };
}

/**
 * Why GSD does not run the commands of the project of `folder`, and how the user can allow it.
 * `reason` is a sentence that takes the place of the one from `whyAsked`.
 */
export function projectYesMissingText(folder: string, reason?: string): string {
  const { trust, root = trust?.root ?? folder } = commandsDecision(folder);
  const why = trust?.source === "undecided" ? `${reason ?? whyAsked(trust.root).sentence} ` : "";
  return `${PROJECT_YES_REFUSAL} Folder: ${plainText(root)}. ${why}${howToAllow(trust)}`;
}

/** Why a check of the doctor did not run. */
export function doctorCheckNotRunText(folder: string, name: DoctorCheckName, problem?: string): string {
  const { trust, root = trust?.root ?? folder } = commandsDecision(folder);
  const why = problem ?? "this project has no yes for its commands";
  return `${name === "build" ? "Build" : "Test"} check not run: ${why}. Folder: ${plainText(root)}.${problem ? "" : ` ${howToAllow(trust)}`}`;
}

/** A check command did not start, because the project has no yes. It is no result of the check. */
export class ProjectYesMissingError extends Error {
  constructor(folder: string) {
    super(projectYesMissingText(folder));
    this.name = "ProjectYesMissingError";
  }
}

/** Whether check commands may run in the project of `folder`: the project or a folder in it, not the folder of one command. */
export function mayRunProjectCommands(folder: string): boolean {
  return commandsTrust(folder)?.trusted === true;
}

/** Every runner of a check command calls this before it starts anything. */
export function requireProjectYes(projectFolder: string): void {
  if (!mayRunProjectCommands(projectFolder)) throw new ProjectYesMissingError(projectFolder);
}
