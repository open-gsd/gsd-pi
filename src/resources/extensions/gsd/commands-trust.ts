// Project/App: gsd-pi
// File Purpose: The /trust command, and the message about skipped project files in a session.

import { join } from "node:path";

import { getAgentDir, type ExtensionAPI, type ExtensionCommandContext } from "@gsd/pi-coding-agent";

import { plainText } from "../../shared/plain-text.js";
import { projectNotice, recordedSkippedProjectFiles, selectedModel } from "../../shared/project-notice.js";
import { otherCaseNos, protectedProjectFiles, saveTrustAnswer, sessionProblem } from "../../shared/project-trust-files.js";
import { commandsDecision, projectTrust, type ProjectTrust } from "../../shared/project-trust.js";
import { newProjectText, OTHER_PROJECT } from "./project-commands.js";

// The headless host picks an option with "skip", "cancel", "exit", "abort" or
// "not yet" by itself. No option may contain one of these words.
export const TRUST_YES = "Yes, always for this project";
export const TRUST_NO = "No";
export const TRUST_FORGET = "Forget the answer";

function answerText({ trusted, source, error, commandsOnly }: ProjectTrust): string {
  const late = commandsOnly ? ". It is only for the commands: this session uses none of the project files that need a yes" : "";
  switch (source) {
    case "run": return trusted ? `yes, for this run only${late}` : "no, for this run only (--no-approve)";
    case "saved": return trusted ? `yes, your saved answer${late}` : "no, your saved answer";
    case "empty": return "no answer yet. The project was empty, so GSD runs its commands in this run, but uses none of its files that need a yes";
    case "never": return 'no answer, and your setting defaultProjectTrust is "never"';
    case "unreadable": return `no, the saved answers cannot be read: ${plainText(error ?? "")}`;
    case "none": return "no, GSD found no project here that an answer could belong to";
    case "undecided": return "no answer yet, so not trusted";
  }
}

/** Where the commands of this session run, when that is not the project that /trust is about. */
function commandsText(folder: string): string[] {
  const { root, trust } = commandsDecision(folder);
  if (trust?.source === "changed") return [newProjectText(trust)];
  if (!root) return [];
  if (!trust) return [`The commands here belong to ${plainText(root)}, and none of them runs. ${OTHER_PROJECT}`];
  if (trust === projectTrust(folder)) return [];
  const answer = trust.answerOf ? `your saved answer for ${plainText(trust.answerOf)} counts there` : answerText({ ...trust, commandsOnly: undefined });
  return [`Commands of this session run in ${plainText(root)}: ${answer}. To change the answer for that folder, start gsd there.`];
}

/** The project of `folder`, the answer that this session started with, and what the answer is about. */
export function describeTrust(folder: string, trust: ProjectTrust): string {
  const files = protectedProjectFiles(folder);
  const skipped = projectNotice(recordedSkippedProjectFiles());
  return [
    `Project: ${plainText(trust.root)}`,
    `Trusted in this session: ${answerText(trust)}`,
    ...commandsText(folder),
    files.length ? `Project files that need a yes: ${files.join(", ")}` : "The project has no files that need a yes.",
    ...(skipped ? [`When this session loaded: ${skipped.replace("[gsd] ", "")}`] : []),
  ].join("\n");
}

function resultText(choice: string, root: string, takenBack: boolean): string {
  const others = choice === TRUST_NO ? [] : otherCaseNos(root, getAgentDir());
  return [
    `${choice === TRUST_FORGET ? "Deleted" : "Saved"}. ${takenBack
      ? "What this session loaded keeps working until you start gsd again, also project commands and the worktree hook. /reload loads nothing more."
      : "Start gsd again: this session keeps what it loaded."}`,
    ...(others.length ? [
      `But your saved no for ${others.map(plainText).join(", ")} differs only in letter case and still counts here, so the next start skips the project's files. ` +
      `If that no is old, delete it in ${plainText(join(getAgentDir(), "trust.json"))}.`,
    ] : []),
  ].join(" ");
}

async function handleTrust(ctx: ExtensionCommandContext): Promise<void> {
  // Print mode shows no notices. Keep its stdout free for the answer.
  const show = (text: string) => ctx.hasUI ? ctx.ui.notify(text, "info") : void process.stderr.write(`${text}\n`);
  const trust = projectTrust(ctx.cwd);
  if (!trust) return show(["GSD has no trust decision for this folder.", ...commandsText(ctx.cwd)].join("\n"));

  const text = describeTrust(ctx.cwd, trust);
  // Only a person at this terminal may answer.
  if (!ctx.isLocalInteractiveDesktop || trust.source === "none") {
    return show(trust.source === "none" ? text : `${text}\nTo change the answer, type /trust in a gsd terminal session there.`);
  }

  const choice = await ctx.ui.select(`${text}\nTrust this project?`, [TRUST_NO, TRUST_YES, TRUST_FORGET]);
  if (choice !== TRUST_YES && choice !== TRUST_NO && choice !== TRUST_FORGET) return;
  try {
    saveTrustAnswer(trust.root, choice === TRUST_FORGET ? null : choice === TRUST_YES, getAgentDir());
  } catch (error) {
    return ctx.ui.notify(`Nothing was saved: ${error instanceof Error ? error.message : String(error)}`, "error");
  }
  // `AgentSession.reload` reads this: after a yes was taken back, nothing loads a second time.
  const takenBack = trust.trusted && !trust.commandsOnly && choice !== TRUST_YES;
  (globalThis as { [key: symbol]: string | undefined })[Symbol.for("gsd.reloadProblem")] =
    takenBack ? "You took back the yes for this project. Start gsd again to load its files anew." : undefined;
  ctx.ui.notify(resultText(choice, trust.root, takenBack), "info");
}

export function registerTrust(pi: ExtensionAPI): void {
  pi.registerCommand("trust", {
    description: "Show or change the trust answer for this project",
    handler: async (_args, ctx) => handleTrust(ctx),
  });

  // This process works for one project, also after a change of the session.
  pi.on("session_before_switch", (event, ctx) => {
    const problem = event.targetSessionFile && sessionProblem(event.targetSessionFile);
    if (!problem) return;
    ctx.ui.notify(problem, "error");
    return { cancel: true };
  });

  // The text is about the load of the process. A later session in the same process
  // uses the same extensions and settings.
  let shown = false;
  pi.on("session_start", (_event, ctx) => {
    const skipped = recordedSkippedProjectFiles();
    if (shown || !skipped) return;
    shown = true;
    // `gsd headless` prints the text itself.
    if (process.env.GSD_HEADLESS === "1") return;
    // A person who typed --no-approve in this terminal knows it.
    if (ctx.isLocalInteractiveDesktop && skipped.trust.source === "run") return;
    ctx.ui.notify(projectNotice(skipped, selectedModel(ctx.model))!, "warning");
  });
}
