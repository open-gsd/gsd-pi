// Project/App: gsd-pi
// File Purpose: What happens before auto mode, a workflow or the doctor runs the check commands of a
// project: lists them, gives the automatic yes for an empty project, and asks the user.

import { readdirSync, readFileSync } from "node:fs";
import { basename, extname, join } from "node:path";

import { getAgentDir, type ExtensionCommandContext } from "@gsd/pi-coding-agent";

import { plainText } from "../../shared/plain-text.js";
import { applyTrustAnswer } from "../../shared/project-trust-files.js";
import { approveEmptyProject, commandsTrust } from "../../shared/project-trust.js";
import { getOpenTaskVerifyFields } from "./db/queries.js";
import type { WorkflowDefinition } from "./definition-loader.js";
import { loadGlobalGSDPreferences, loadProjectGSDPreferences } from "./preferences.js";
import { readPackageFile, type PackageFile } from "./package-manager.js";
import { projectYesMissingText, repositoryAbove, whyAsked, type ProjectCommand, type ProjectCommands } from "./project-commands.js";
import { createRepositoryRegistryFromPreferences } from "./repository-registry.js";
import { discoverCommands, runnableTaskPlanCommands } from "./verification-gate.js";

/** A workflow that is about to run. `own` is true for a workflow file of the user, not of the project. */
export interface WorkflowToRun {
  definition: WorkflowDefinition;
  own?: boolean;
}

// The headless host picks an option with "skip", "cancel", "exit", "abort" or
// "not yet" by itself. No option may contain one of these words.
export const COMMANDS_YES = "Yes, for this project";
export const COMMANDS_ONCE = "Only this time";
export const COMMANDS_NO = "No, do not start";

const MAX_COMMANDS = 10;
const MAX_COMMAND_LENGTH = 120;

export function hasShellCheck(definition: WorkflowDefinition): boolean {
  return definition.steps.some((step) => step.verify?.policy === "shell-command");
}

/** The commands of the preferences and the files: what the check after a task runs when its plan names none. */
function projectWideCommands(base: string): ProjectCommands {
  const loaded = { own: loadGlobalGSDPreferences(), project: loadProjectGSDPreferences(base) };
  let unreadable = loaded.own?.ignored === true || loaded.project?.ignored === true;
  const own = loaded.own?.ignored ? undefined : loaded.own?.preferences;
  const project = loaded.project?.ignored ? undefined : loaded.project?.preferences;
  // The lists stay apart here: the merged preferences do not say where a command comes from.
  const everywhere = [
    ...(project?.verification_commands ?? []).map((command) => ({ command, source: ".gsd/PREFERENCES.md" })),
    ...(own?.verification_commands ?? []).map((command) => ({ command, source: "yours (global preferences)" })),
  ];
  const workspace = project?.workspace ?? own?.workspace;
  const file = project?.workspace ? ".gsd/PREFERENCES.md" : "yours (global preferences)";
  const commands = [...everywhere];
  // Commands for all repositories take the place of what each repository names.
  const repositories = everywhere.length > 0 ? [] : createRepositoryRegistryFromPreferences(base, { workspace }).repositories;
  for (const repository of repositories) {
    const place = repository.id === "project" ? "" : `, repository ${repository.id}`;
    const packageFile = readPackageFile(repository.root);
    if (packageFile === "unreadable") unreadable = true;
    const found = discoverCommands({ cwd: repository.root, preferenceCommands: repository.verification });
    for (const command of found.commands) {
      let source = file;
      if (found.source === "package-json") {
        const name = command.split(" ").at(-1)!;
        source = `package.json: ${JSON.stringify((packageFile as PackageFile).scripts[name])}`;
      } else if (found.source !== "preference") {
        source = found.source === "python-project" ? "Python tests" : basename(command.split(" ").at(-1)!);
      }
      commands.push({ command, source: `${source}${place}` });
    }
  }
  return { commands, unreadable };
}

/**
 * The check commands that GSD would run in the project of `base`, those of the
 * project first. With `workflow` only its steps count, because auto mode then
 * runs that workflow and no tasks.
 */
export function listProjectCommands(base: string, workflow?: WorkflowToRun): ProjectCommands {
  const found: ProjectCommands = { commands: [], unreadable: false };
  if (workflow) {
    for (const { id, verify } of workflow.definition.steps) {
      if (verify?.policy !== "shell-command") continue;
      const source = `workflow ${workflow.definition.name}, step ${id}`;
      found.commands.push({ command: verify.command, source: workflow.own ? `yours (${source})` : source });
    }
    return found;
  }
  try {
    for (const task of getOpenTaskVerifyFields()) {
      for (const command of runnableTaskPlanCommands(task.verify)) {
        found.commands.push({ command, source: `plan, task ${task.milestoneId}/${task.sliceId}/${task.taskId}` });
      }
    }
    const { commands, unreadable } = projectWideCommands(base);
    found.commands.push(...commands);
    found.unreadable = unreadable;
  } catch {
    found.unreadable = true;
  }
  const isOwn = ({ source }: ProjectCommand) => source.startsWith("yours");
  const sorted = [...found.commands.filter((entry) => !isOwn(entry)), ...found.commands.filter(isOwn)];
  found.commands = sorted.filter((entry, index) => sorted.findIndex(({ command }) => command === entry.command) === index);
  return found;
}

/** The entries of a folder by exact name, or by ending as `*.sample`. */
interface Entries { [name: string]: Entries | "file" | "git settings" }

/**
 * What a new project can hold. GSD compares the name and the kind of each entry. Every other
 * entry counts as content:
 * - `.git` as `git init` or the clone of an empty repository leaves it. Each line of its
 *   `config` must also match `GIT_SETTING`. Commits, hooks other than the samples and a `.git`
 *   file count as content.
 * - `.gsd/notifications.jsonl` with the messages of GSD, and `.gsd/runtime` and `.bg-shell`
 *   while they are empty.
 * - `.DS_Store` of the macOS Finder.
 */
const NEW_PROJECT: Entries = {
  ".git": {
    HEAD: "file",
    config: "git settings",
    description: "file",
    branches: {},
    hooks: { "*.sample": "file" },
    info: { exclude: "file" },
    objects: { info: {}, pack: {} },
    refs: { heads: {}, tags: {} },
    reftable: { "tables.list": "file", "*.ref": "file" },
  },
  ".bg-shell": {},
  ".gsd": { "notifications.jsonl": "file", runtime: {} },
  ".DS_Store": "file",
};

/** `gsd headless new-milestone` has just written this file itself, before it looks. */
const NEW_MILESTONE: Entries = { ...NEW_PROJECT, ".gsd": { "notifications.jsonl": "file", runtime: { "headless-context.md": "file" } } };

// One header or one setting on a line. Every other form counts as content.
const GIT_SETTING = /^\s*(\[(core|extensions|user|(remote|branch) "[^"\\]*")\]|(repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|symlinks|objectformat|refstorage|name|email|url|fetch|remote|merge)\s*=.*)?\s*$/i;

function holdsOnly(folder: string, known: Entries): boolean {
  return readdirSync(folder, { withFileTypes: true }).every((entry) => {
    const name = Object.hasOwn(known, entry.name) ? entry.name : `*${extname(entry.name)}`;
    const kind = Object.hasOwn(known, name) ? known[name] : undefined;
    if (kind === undefined || entry.isSymbolicLink()) return false;
    const path = join(folder, entry.name);
    if (typeof kind === "object") return entry.isDirectory() && holdsOnly(path, kind);
    return entry.isFile() && (kind === "file" || readFileSync(path, "utf8").split("\n").every((line) => GIT_SETTING.test(line)));
  });
}

/**
 * Whether `folder` is the folder of a new project. Every other entry counts as content, whatever
 * its name: do not add exceptions here. A folder with a `.git` in any folder above is not new,
 * also when it has a `.git` of its own.
 * Without one, the folders above are the user's own and do not count. Throws when a folder
 * cannot be read.
 */
function isNewProject(folder: string, known: Entries): boolean {
  return repositoryAbove(folder) === undefined && holdsOnly(folder, known);
}

/**
 * Why the global preferences prevent the automatic yes, for the user: they set
 * `verification_commands` (at least one) or `workspace`, or GSD ignored them or could not load
 * them. Undefined when none of this is so.
 */
function whyEveryFolder(): string | undefined {
  const unusable = "GSD cannot use your global preferences";
  try {
    const own = loadGlobalGSDPreferences();
    if (own?.ignored) return unusable;
    const names = [
      ...(own?.preferences.verification_commands?.length ? ["verification_commands"] : []),
      ...(own?.preferences.workspace !== undefined ? ["workspace"] : []),
    ];
    return names.length > 0 ? `your global preferences set ${names.join(" and ")}` : undefined;
  } catch {
    return unusable;
  }
}

/**
 * Say yes for this run when the project of `base` is new and empty. Then all commands come
 * from this run. This looks once: the yes is for the whole process, and all files that come
 * later count as the run's own. The yes is not the user's. It is not
 * saved, and it does not let GSD use files of the project or end the limits for Git. Call this
 * before GSD or the model writes in the project. `wroteBrief` is for the process that has just
 * written the text for `gsd headless new-milestone`. Returns whether the commands may run.
 */
export function settleEmptyProject(base: string, { wroteBrief = false } = {}): boolean {
  const trust = commandsTrust(base);
  if (trust?.source !== "undecided") return trust?.trusted === true;
  try {
    // `base` can be another folder than the root that the yes is for.
    const known = wroteBrief ? NEW_MILESTONE : NEW_PROJECT;
    if (!isNewProject(base, known) || !isNewProject(trust.root, known) || whyEveryFolder()) return false;
  } catch {
    return false; // What cannot be read counts as content.
  }
  return approveEmptyProject(base);
}

function shorten(text: string): string {
  const plain = plainText(text);
  return plain.length > MAX_COMMAND_LENGTH ? `${plain.slice(0, MAX_COMMAND_LENGTH - 1)}…` : plain;
}

/** The question. `who` runs the commands, for example "Auto mode". */
export function commandsQuestion(root: string, { commands, unreadable }: ProjectCommands, who: string): string {
  const shown = commands.slice(0, MAX_COMMANDS).map(({ command, source }) => ({ command: shorten(command), source: shorten(source) }));
  const width = Math.min(40, Math.max(0, ...shown.map(({ command }) => command.length)));
  const more = commands.length - shown.length;
  const every = whyEveryFolder();
  const why = every ? `also in a new, empty folder, because ${every}` : `because ${whyAsked(root).reason}`;
  const none = who === "Auto mode"
    ? `No check commands yet. GSD asks once, ${why}. Auto mode will run the commands of its plan.`
    : "No check commands found.";
  return [
    `Run the check commands in this project?   ${plainText(root)}`,
    ...(who === "The hook" ? ["The hook sends its prompt to the model."] : []),
    ...(shown.length > 0
      ? [`${who} runs them with your rights:`, ...shown.map(({ command, source }) => `  ${command.padEnd(width)}   ${source}`)]
      : unreadable ? [] : [none]),
    ...(more > 0 ? [`  and ${more} more`] : []),
    ...(unreadable ? ["GSD could not read every file that can name commands, so there can be others."] : []),
    `"${COMMANDS_ONCE}": the commands of this run may start, nothing else.`,
    `"${COMMANDS_YES}": the same now, and saved. From the next start, also of a worker, the yes covers the whole project with its extensions and settings.`,
  ].join("\n");
}

async function askForCommands(
  ctx: Pick<ExtensionCommandContext, "ui">,
  base: string,
  root: string,
  found: ProjectCommands,
  who: string,
): Promise<boolean> {
  // Enter takes the first option, so that is the no.
  const choice = await ctx.ui.select(commandsQuestion(root, found, who), [COMMANDS_NO, COMMANDS_ONCE, COMMANDS_YES]);
  if (choice !== COMMANDS_YES && choice !== COMMANDS_ONCE) {
    ctx.ui.notify("Nothing was started, because you gave no yes for the commands of this project.", "info");
    return false;
  }
  const answer = { folder: base, shownRoot: root, trusted: true, commandsOnly: true };
  try {
    if (applyTrustAnswer(choice === COMMANDS_YES ? { ...answer, saveIn: getAgentDir() } : answer)) return true;
    ctx.ui.notify("Nothing was started: this folder belongs to another project by now. Start gsd again.", "error");
  } catch (error) {
    ctx.ui.notify(`Nothing was started, because your answer cannot be saved: ${error instanceof Error ? error.message : String(error)}`, "error");
  }
  return false;
}

/**
 * Whether auto mode, a workflow or the doctor may start in the project of `base`.
 * Follows the answer that this process has. Without one it says yes for an empty
 * project, asks a person at this terminal, or tells why nothing starts. `found`
 * takes the place of the commands of auto mode.
 */
export async function allowProjectCommands(
  ctx: Pick<ExtensionCommandContext, "ui" | "isLocalInteractiveDesktop">,
  base: string,
  options: { workflow?: WorkflowToRun; found?: ProjectCommands; who?: string } = {},
): Promise<boolean> {
  const trust = commandsTrust(base);
  if (trust?.trusted) return true;
  if (trust?.source === "undecided") {
    const { workflow, found, who = "Auto mode" } = options;
    // Such a workflow runs no command.
    if (workflow && !hasShellCheck(workflow.definition)) return true;
    if (!workflow && !found && settleEmptyProject(base)) return true;
    if (ctx.isLocalInteractiveDesktop) return askForCommands(ctx, base, trust.root, found ?? listProjectCommands(base, workflow), who);
  }
  const every = whyEveryFolder();
  ctx.ui.notify(projectYesMissingText(base, every && `Every folder needs a yes, also a new, empty one, because ${every}.`), "error");
  return false;
}
