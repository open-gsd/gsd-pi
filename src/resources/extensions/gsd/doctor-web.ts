import { homedir } from "node:os";
import { join } from "node:path";
import { SettingsManager } from "@gsd/pi-coding-agent/core/settings-manager.js";
import { decideProjectTrust, projectTrustFlag } from "../../shared/project-trust.js";
import { runGSDDoctor } from "./doctor.js";

export { summarizeDoctorIssues } from "./doctor.js";

/** Each browser request starts a child with the host flag and the user's saved answers. */
export function runWebDoctor(basePath: string, options: Parameters<typeof runGSDDoctor>[1]) {
  const agentDir = join(process.env.GSD_HOME || join(homedir(), ".gsd"), "agent");
  const [flag, approveFor] = JSON.parse(process.env.GSD_DOCTOR_TRUST_ARGS ?? "[]");
  const settings = SettingsManager.create(basePath, agentDir, { projectTrusted: false });
  decideProjectTrust({
    folder: basePath, agentDir, defaultProjectTrust: settings.getDefaultProjectTrust(),
    flag: projectTrustFlag({ noApprove: flag === "--no-approve", approveFor }),
  });
  return runGSDDoctor(basePath, options);
}
