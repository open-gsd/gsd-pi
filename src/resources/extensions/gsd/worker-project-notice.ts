// Project/App: gsd-pi
// File Purpose: Tells the user of a parent session which project files its workers skipped, and why a worker did not start.

import { projectYesRefusal } from "@opengsd/contracts";

import { messageModel, projectNotice, skippedProjectFiles } from "../../shared/project-notice.js";
import { logWarningOnce } from "./workflow-logger.js";

/**
 * Call this when a worker starts. The worker has the same project and the same
 * answer as its parent, so the parent knows what it skips. Only the model comes
 * from the worker: give each line of its stdout to the returned function.
 */
export function reportWorkerProjectNotice(basePath: string): (line: string) => void {
  const skipped = skippedProjectFiles(basePath);
  return (line) => {
    if (!skipped || !line.includes('"message_end"')) return;
    let event: { type?: unknown; message?: unknown };
    try {
      event = JSON.parse(line);
    } catch {
      return;
    }
    const model = event?.type === "message_end" ? messageModel(event.message) : undefined;
    if (model?.state === "used") logWarningOnce("parallel", projectNotice(skipped, model)!);
  };
}

/** The text with which a worker refused to start, because the project has no yes. The user sees it as a warning. */
export function workerRefusal(id: string, event: unknown): string | undefined {
  const reason = projectYesRefusal(event);
  if (reason) logWarningOnce("parallel", `Worker ${id}: ${reason}`);
  return reason ?? undefined;
}
