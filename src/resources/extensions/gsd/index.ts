import type { ExtensionAPI } from "@gsd/pi-coding-agent";

export {
  isDepthConfirmationAnswer,
  isDepthVerified,
  isGateQuestionId,
  isQueuePhaseActive,
  setQueuePhaseActive,
  shouldBlockContextWrite,
  shouldBlockPendingGate,
  shouldBlockPendingGateBash,
  shouldBlockQueueExecution,
  setPendingGate,
  clearPendingGate,
  getPendingGate,
} from "./bootstrap/write-gate.js";

export default async function registerExtension(pi: ExtensionAPI) {
  // Always register the core /gsd command first, in isolation.
  // This ensures /gsd is available even if the full bootstrap (shortcuts,
  // tools, hooks) fails — e.g. due to a Windows-specific import error.
  const { registerGSDCommand } = await import("./commands/index.js");
  const moveSignal = registerGSDCommand(pi);

  // Explicit read-only observer survives full bootstrap failures. Registration is lightweight;
  // the SQLite inspection seam is loaded only when the tool/runtime read is invoked.
  const { registerCutoverCoordinationRead } = await import("./cutover-coordination-runtime-read.js");
  registerCutoverCoordinationRead(pi);

  if (typeof pi.registerRuntimeRead === "function") {
    const { readProjectBindingFromDbAsync, readProjectProgressFromDb, readProjectSnapshotFromDb } = await import("./mcp-bridge.js");
    pi.registerRuntimeRead("project_progress", async (input) => {
      if (!input || typeof input !== "object" || typeof (input as { cwd?: unknown }).cwd !== "string") {
        throw new Error("Project progress requires a session CWD");
      }
      return readProjectProgressFromDb((input as { cwd: string }).cwd);
    });
    pi.registerRuntimeRead("project_snapshot", async (input) => {
      if (!input || typeof input !== "object" || typeof (input as { cwd?: unknown }).cwd !== "string") {
        throw new Error("Project snapshot requires a session CWD");
      }
      return readProjectSnapshotFromDb((input as { cwd: string }).cwd, { preserveGlobalDbHandle: true });
    });
    pi.registerRuntimeRead("project_binding", async (input) => {
      if (
        !input ||
        typeof input !== "object" ||
        typeof (input as { cwd?: unknown }).cwd !== "string" ||
        typeof (input as { executionCwd?: unknown }).executionCwd !== "string"
      ) {
        throw new Error("Project binding requires the session and execution CWDs");
      }
      const { cwd, executionCwd } = input as { cwd: string; executionCwd: string };
      return await readProjectBindingFromDbAsync(cwd, {
        preserveGlobalDbHandle: true,
        executionPath: executionCwd,
      });
    });
    // The host-only capability seam is named for reads. The typed workflow
    // command is the one mutation it carries: the RPC `workflow_command`.
    pi.registerRuntimeRead("workflow_command", async (input) => {
      const { runWorkflowCommand } = await import("./workflow-command.js");
      return runWorkflowCommand(input);
    });
  }

  // Full setup (shortcuts, tools, hooks) in a separate try/catch so that
  // any platform-specific load failure doesn't take out the core command.
  try {
    const { registerGsdExtension } = await import("./bootstrap/register-extension.js");
    registerGsdExtension(pi, moveSignal);
  } catch (err) {
    const { logWarning } = await import("./workflow-logger.js");
    logWarning(
      "bootstrap",
      `Extension setup partially failed — /gsd commands are available but shortcuts/tools may be missing: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
