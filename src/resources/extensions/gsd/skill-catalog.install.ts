/**
 * Skill catalog installation — skills.sh CLI integration and init wizard step.
 */

import { execFile, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionCommandContext } from "@gsd/pi-coding-agent";
import { showNextAction } from "../shared/tui.js";
import type { ProjectSignals } from "./detection.js";
import { gsdHome } from "./gsd-home.js";
import { checkProjectRegistry } from "./npm-registry-check.js";
import {
  SKILL_CATALOG,
  type SkillPack,
  matchPacksForProject,
} from "./skill-catalog.data.js";

/** One installation: its temporary folder and the processes that it started. */
interface Batch {
  dir: string;
  children: Set<ChildProcess>;
}

const SIGNALS: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
const activeBatches = new Set<Batch>();

function run(batch: Batch, file: string, args: string[], cwd: string): Promise<boolean> {
  return new Promise((resolve) => {
    const child = execFile(file, args, { cwd, timeout: 120_000 }, (error) => {
      batch.children.delete(child);
      resolve(!error);
    });
    batch.children.add(child);
  });
}

/** Create a temporary folder that is also removed when GSD ends early. */
function startBatch(): Batch {
  const batch: Batch = { dir: mkdtempSync(join(tmpdir(), "gsd-skills-")), children: new Set() };
  if (activeBatches.size === 0) {
    process.once("exit", endAllBatches);
    for (const signal of SIGNALS) process.prependListener(signal, onSignal);
  }
  activeBatches.add(batch);
  return batch;
}

/** Stop and remove only what this batch started. */
function endBatch(batch: Batch): void {
  activeBatches.delete(batch);
  if (activeBatches.size === 0) {
    process.removeListener("exit", endAllBatches);
    for (const signal of SIGNALS) process.removeListener(signal, onSignal);
  }
  // A process that still runs could write into the folder again.
  for (const child of batch.children) child.kill("SIGKILL");
  try { rmSync(batch.dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); } catch { /* best-effort */ }
}

function endAllBatches(): void {
  for (const batch of activeBatches) endBatch(batch);
}

/** Runs first and leaves the list, so the other listeners act as if it was not there. */
function onSignal(signal: NodeJS.Signals): void {
  process.removeListener(signal, onSignal);
  const others = process.listenerCount(signal);
  // The signal-exit package ends the process if nobody else listens. This is its listener count.
  const { __signal_exit_emitter__: signalExit } = process as { __signal_exit_emitter__?: { count: number } };
  if (others <= (signalExit?.count ?? 0)) {
    endAllBatches();
    if (others === 0) process.kill(process.pid, signal);
    return;
  }
  // Another listener decides if GSD ends. If it does, "exit" follows.
  setImmediate(() => {
    if (activeBatches.size > 0 && !process.listeners(signal).includes(onSignal)) process.prependListener(signal, onSignal);
  });
}

/**
 * Install the skills.sh CLI into the folder of `batch` with the user's own npm settings.
 * Returns the path of its start file, or null if the installation failed.
 */
async function installSkillsCli(batch: Batch): Promise<string | null> {
  const ok = await run(batch, "npm", ["install", "skills", "--no-workspaces", "--no-audit", "--no-fund"], batch.dir);
  if (!ok) return null;
  const packageDir = join(batch.dir, "node_modules", "skills");
  const { bin } = JSON.parse(readFileSync(join(packageDir, "package.json"), "utf-8"));
  return join(packageDir, typeof bin === "string" ? bin : bin.skills);
}

/**
 * Install a skill pack via the skills.sh CLI.
 *
 * Returns true if installation succeeded.
 */
export async function installSkillPack(pack: SkillPack): Promise<boolean> {
  return (await installPacksBatched([pack])).length > 0;
}

/**
 * Install multiple packs, batching by repo to minimize CLI invocations.
 * Runs: skills add <repo> --skill <name> ... -y
 *
 * The CLI comes from a temporary folder and runs in the current project,
 * because it puts the skills into its working folder.
 *
 * If the project's .npmrc names another registry for the CLI, nothing is
 * installed and `onBlocked` gets the message for the user.
 *
 * Returns the labels of successfully installed packs.
 */
export async function installPacksBatched(
  packs: SkillPack[],
  onProgress?: (label: string) => void,
  onBlocked?: (message: string) => void,
): Promise<string[]> {
  const byRepo = new Map<string, { skills: string[]; labels: string[] }>();
  for (const pack of packs) {
    const entry = byRepo.get(pack.repo) ?? { skills: [], labels: [] };
    entry.skills.push(...pack.skills);
    entry.labels.push(pack.label);
    byRepo.set(pack.repo, entry);
  }

  const installed: string[] = [];
  if (byRepo.size === 0) return installed;

  let batch: Batch | undefined;
  let cli: string | null | undefined;
  try {
    batch = startBatch();
    // npm treats the nearest folder with a package.json as its project.
    writeFileSync(join(batch.dir, "package.json"), "{}");
    const registryProblem = checkProjectRegistry("skills", batch.dir);
    if (registryProblem) {
      onBlocked?.(registryProblem);
      return installed;
    }
    for (const [repo, { skills, labels }] of byRepo) {
      onProgress?.(labels.join(", "));
      if (cli === undefined) cli = await installSkillsCli(batch);
      if (!cli) break;
      const args = [cli, "add", repo];
      for (const skill of skills) {
        args.push("--skill", skill);
      }
      args.push("-y");
      if (await run(batch, process.execPath, args, process.cwd())) installed.push(...labels);
    }
  } catch {
    // The caller reports every pack that is not in the result.
  } finally {
    if (batch) endBatch(batch);
  }
  return installed;
}

/**
 * Check if any skills from a pack are already installed.
 * Searches GSD bundled, skills.sh ecosystem, and Claude Code's official directory.
 */
export function isPackInstalled(pack: SkillPack): boolean {
  const skillsDirs = [
    join(gsdHome(), "agent", "skills"),
    join(homedir(), ".agents", "skills"),
    join(homedir(), ".claude", "skills"),
  ];

  return pack.skills.every((name) =>
    skillsDirs.some((dir) => existsSync(join(dir, name, "SKILL.md"))),
  );
}

/**
 * Run skill installation step during project init.
 */
export async function runSkillInstallStep(
  ctx: ExtensionCommandContext,
  signals: ProjectSignals,
): Promise<string[]> {
  const installed: string[] = [];
  let blocked = false;
  const installPacks = (packs: SkillPack[]) => installPacksBatched(
    packs,
    (label) => ctx.ui.notify(`Installing ${label} skills...`, "info"),
    (message) => {
      blocked = true;
      ctx.ui.notify(message, "error");
    },
  );
  const isBrownfield = signals.detectedFiles.length > 0;

  if (isBrownfield) {
    const matched = matchPacksForProject(signals);
    if (matched.length === 0) return installed;

    const toInstall = matched.filter((p) => !isPackInstalled(p));
    if (toInstall.length === 0) return installed;

    const swiftPacks = toInstall.filter((p) => p.matchLanguages?.includes("swift"));
    const iosPacks = toInstall.filter((p) => p.matchXcodePlatforms?.includes("iphoneos"));
    const otherPacks = toInstall.filter((p) => !swiftPacks.includes(p) && !iosPacks.includes(p));

    const summaryLines: string[] = [];
    const hasIOS = signals.xcodePlatforms.includes("iphoneos");
    if (hasIOS) {
      summaryLines.push(`Detected: iOS project (${signals.primaryLanguage ?? "swift"})`);
    } else if (signals.xcodePlatforms.length > 0) {
      summaryLines.push(`Detected: ${signals.xcodePlatforms.join(", ")} Xcode project (${signals.primaryLanguage ?? "swift"})`);
    } else {
      summaryLines.push(`Detected: ${signals.primaryLanguage ?? "unknown"} project`);
    }
    summaryLines.push("");
    summaryLines.push("Recommended skill packs:");
    if (swiftPacks.length > 0) {
      summaryLines.push(`  Swift: ${swiftPacks.map((p) => p.label).join(", ")}`);
    }
    if (iosPacks.length > 0) {
      summaryLines.push(`  iOS: ${iosPacks.map((p) => p.label).join(", ")}`);
    }
    for (const p of otherPacks) {
      summaryLines.push(`  • ${p.label}: ${p.description}`);
    }

    const totalSkills = toInstall.reduce((n, p) => n + p.skills.length, 0);
    const choice = await showNextAction(ctx, {
      title: "GSD — Install Skills",
      summary: summaryLines,
      actions: [
        {
          id: "install",
          label: "Install recommended skills",
          description: `Install ${totalSkills} skills from ${toInstall.length} pack${toInstall.length > 1 ? "s" : ""} via skills.sh`,
          recommended: true,
        },
        {
          id: "skip",
          label: "Skip",
          description: "Install skills later with npx skills add",
        },
      ],
      notYetMessage: "Run /gsd init when ready.",
    });

    if (choice === "install") {
      installed.push(...await installPacks(toInstall));
      const failed = blocked ? [] : toInstall.filter((p) => !installed.includes(p.label));
      for (const pack of failed) {
        ctx.ui.notify(`Failed to install ${pack.label} — try manually: npx skills add ${pack.repo}`, "info");
      }
    }
  } else {
    const essentials = SKILL_CATALOG.filter((p) => p.matchAlways && !isPackInstalled(p));
    if (essentials.length === 0) return installed;

    const totalSkills = essentials.reduce((n, p) => n + p.skills.length, 0);
    const choice = await showNextAction(ctx, {
      title: "GSD — Install Essential Skills",
      summary: [
        "GSD will install essential agent skills (skill discovery, authoring,",
        "browser automation, document handling).",
        "",
        "Stack-specific skills (React, Swift, Python, etc.) will be recommended",
        "automatically once your project files are in place.",
      ],
      actions: [
        {
          id: "install",
          label: "Install essentials",
          description: `Install ${totalSkills} essential skills via skills.sh`,
          recommended: true,
        },
        {
          id: "skip",
          label: "Skip",
          description: "Install skills later with npx skills add",
        },
      ],
      notYetMessage: "Run /gsd init when ready.",
    });

    if (choice === "install") {
      installed.push(...await installPacks(essentials));
    }
  }

  if (installed.length > 0) {
    ctx.ui.notify(`Installed: ${installed.join(", ")}`, "info");
  }

  return installed;
}
