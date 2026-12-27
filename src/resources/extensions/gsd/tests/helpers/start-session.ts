// Project/App: gsd-pi
// File Purpose: Runs GSD's own session start in a test.

import { registerHooks } from "../../bootstrap/register-hooks.ts";

/** Run GSD's own session start, and return what it shows. */
export async function startSession(base: string): Promise<string[]> {
  const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<void>>();
  registerHooks({ on: (event: string, handler: never) => handlers.set(event, handler) } as never, []);
  const shown: string[] = [];
  const nothing = () => {};
  await handlers.get("session_start")!({}, {
    cwd: base, hasUI: false, model: null, setCompactionThresholdOverride: nothing,
    ui: { notify: (message: string) => shown.push(message), setStatus: nothing, setWidget: nothing, setWorkingMessage: nothing, onTerminalInput: () => nothing },
    modelRegistry: { setDisabledModelProviders: nothing },
    sessionManager: { getSessionId: () => null },
  });
  return shown;
}
