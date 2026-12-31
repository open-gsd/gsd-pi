import assert from "node:assert/strict";

import { getAgentDir } from "@gsd/pi-coding-agent";

import { answerProjectTrust, commandsTrust, decideProjectTrust, type ProjectTrustFlag } from "../../../../shared/project-trust.ts";

/**
 * Decide for `folder` as the start of a process does. A process has one project for its
 * commands. A test process has a new one for each test: then this forgets all of the old one.
 */
function start(folder: string, flag?: ProjectTrustFlag): string {
  const shared = globalThis as Record<symbol, unknown>;
  const commandsRoot = Symbol.for("gsd.projectCommandsRoot");
  const trust = commandsTrust(folder);
  if (shared[commandsRoot] === undefined || trust === undefined || trust.source === "changed") {
    delete shared[commandsRoot];
    (shared[Symbol.for("gsd.projectTrust")] as Map<string, unknown>).clear();
  }
  return decideProjectTrust({ folder, agentDir: getAgentDir(), flag }).root;
}

/** Gives the project of `folder` a yes for this process, as `gsd --approve` does. Returns `folder`. */
export function approvedProject(folder: string): string {
  start(folder, true);
  assert.equal(commandsTrust(folder)?.trusted, true, `${folder} has a yes`);
  return folder;
}

/** Takes back that yes. */
export function refusedProject(folder: string): string {
  const shownRoot = start(folder);
  assert.equal(answerProjectTrust({ folder, shownRoot, trusted: false })?.trusted, false, `${folder} has a no`);
  return folder;
}
