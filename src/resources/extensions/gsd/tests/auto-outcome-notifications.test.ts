// Project/App: gsd-pi
// File Purpose: Auto-mode tells an absent user how it ended (#3596): one
// notification for each stop and pause that the user did not ask for.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionContext } from "@gsd/pi-coding-agent";

import { pauseAuto, stopAuto } from "../auto.ts";
import { autoSession } from "../auto-runtime-state.ts";
import type { PauseAutoOptions, StopAutoOptions } from "../auto/loop-deps.ts";
import type { AutoPauseBlockerKind } from "../recovery-policy.ts";
import { closeDatabase } from "../gsd-db.ts";
import {
  launchDesktopNotification,
  remoteNotificationDispatcher,
  settleNotifications,
  type NotificationKind,
} from "../notifications.ts";

const KINDS: NotificationKind[] = ["complete", "error", "budget", "milestone", "attention"];

interface Run {
  notified: NotificationKind[];
  messages: string[];
  titles: string[];
  project: string;
}

/**
 * Run the action one time for each notification kind, with only that kind
 * turned on, and return the kinds that started a desktop notifier.
 */
async function observe(t: TestContext, action: () => Promise<void>): Promise<Run> {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "gsd-auto-outcome-")));
  const cwd = process.cwd();
  const guard = process.env.GSD_DISABLE_DESKTOP_NOTIFICATIONS;
  delete process.env.GSD_DISABLE_DESKTOP_NOTIFICATIONS;
  mkdirSync(join(base, ".gsd"), { recursive: true });
  t.after(() => {
    if (guard !== undefined) process.env.GSD_DISABLE_DESKTOP_NOTIFICATIONS = guard;
    autoSession.reset();
    closeDatabase();
    process.chdir(cwd);
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const remote = t.mock.method(remoteNotificationDispatcher, "send", async () => {});
  const realSpawn = childProcess.spawn;
  let notifiers = 0;
  t.mock.method(childProcess, "spawn", ((file: string, args: string[], options: object) => {
    if (!/notify-send|osascript|terminal-notifier|powershell\.exe/i.test(file)) {
      return realSpawn(file, args, options);
    }
    notifiers += 1;
    const child = {
      on(event: string, listener: () => void) {
        if (event === "exit") queueMicrotask(listener);
        return child;
      },
      unref() {},
    };
    return child as unknown as ChildProcess;
  }) as typeof childProcess.spawn);

  const notified: NotificationKind[] = [];
  for (const kind of KINDS) {
    writeFileSync(join(base, ".gsd", "PREFERENCES.md"), [
      "---",
      "notifications:",
      "  enabled: true",
      ...KINDS.map((key) => `  on_${key}: ${key === kind}`),
      "---",
      "",
    ].join("\n"));
    autoSession.reset();
    autoSession.active = true;
    autoSession.basePath = base;
    autoSession.originalBasePath = base;
    process.chdir(base);
    const before = notifiers;
    await action();
    await settleNotifications();
    assert.ok(notifiers - before <= 1, `${kind}: more than one notification`);
    if (notifiers > before) notified.push(kind);
  }
  const calls = remote.mock.calls.map((call) => call.arguments as unknown as [string, string]);
  return {
    notified,
    titles: [...new Set(calls.map(([title]) => title))],
    messages: [...new Set(calls.map(([, message]) => message))],
    project: basename(base),
  };
}

function context(): ExtensionContext {
  return {
    hasUI: false,
    ui: { notify() {}, setStatus() {}, setWidget() {}, setHeader() {} },
  } as unknown as ExtensionContext;
}

const stop = (reason?: string, options?: StopAutoOptions) => () => stopAuto(context(), undefined, reason, options);
const pause = (kind: AutoPauseBlockerKind, message?: string, options?: PauseAutoOptions) => () =>
  pauseAuto(context(), undefined, kind, message ? { message, category: "unknown" } : undefined, options);

test("a finished milestone sends a milestone notification", async (t) => {
  const run = await observe(t, stop("Milestone M001 complete", { completionWidget: { milestoneId: "M001" } }));
  assert.deepEqual(run.notified, ["milestone"]);
  assert.deepEqual(run.messages, ["Milestone M001 complete"]);
  assert.deepEqual(run.titles, [`GSD — ${run.project}`]);
});

test("the end of the roadmap sends a milestone notification", async (t) => {
  const run = await observe(t, stop("All milestones complete", {
    completionWidget: { milestoneId: "M001", allMilestonesComplete: true },
  }));
  assert.deepEqual(run.notified, ["milestone"]);
  assert.deepEqual(run.messages, ["All milestones complete"]);
});

test("a stop on an error sends an error notification with the reason", async (t) => {
  const run = await observe(t, stop("Disk full"));
  assert.deepEqual(run.notified, ["error"]);
  assert.deepEqual(run.messages, ["Auto-mode stopped — Disk full"]);
});

test("a blocked stop sends an attention notification", async (t) => {
  const run = await observe(t, stop("Blocked: validation needs a decision"));
  assert.deepEqual(run.notified, ["attention"]);
  assert.deepEqual(run.messages, ["Auto-mode blocked — validation needs a decision"]);
});

test("a finished custom workflow sends a completion notification", async (t) => {
  const run = await observe(t, stop("Workflow complete", { desktopNotification: "complete" }));
  assert.deepEqual(run.notified, ["complete"]);
  assert.deepEqual(run.messages, ["Workflow complete"]);
});

test("a requested stop sends no notification", async (t) => {
  const byUser = await observe(t, stop("User requested stop", { desktopNotification: "none" }));
  assert.deepEqual([byUser.notified, byUser.messages], [[], []]);
});

test("a coordinator stop without a reason sends no notification", async (t) => {
  const run = await observe(t, stop());
  assert.deepEqual([run.notified, run.messages], [[], []]);
});

test("a pause on a problem sends an attention notification with the reason", async (t) => {
  const run = await observe(t, pause("machine_fixable", "Merge conflict on milestone M001"));
  assert.deepEqual(run.notified, ["attention"]);
  assert.deepEqual(run.messages, ["Auto-mode paused: Merge conflict on milestone M001"]);
});

test("a pause for a person sends an attention notification without an error context", async (t) => {
  const run = await observe(t, pause("subjective_uat"));
  assert.deepEqual(run.notified, ["attention"]);
  assert.deepEqual(run.messages, ["Auto-mode paused. Type to interact, or /gsd auto to resume."]);
});

test("a pause the user asked for sends no notification", async (t) => {
  const asked = await observe(t, pause("user_request"));
  assert.deepEqual([asked.notified, asked.messages], [[], []]);
});

test("a budget pause that already sent its own message sends no second one", async (t) => {
  const run = await observe(t, pause("user_limit", undefined, { desktopNotification: "none" }));
  assert.deepEqual([run.notified, run.messages], [[], []]);
});

test("a headless pause delivers its notification before the outcome event", async (t) => {
  const headless = process.env.GSD_HEADLESS;
  process.env.GSD_HEADLESS = "1";
  t.after(() => {
    if (headless === undefined) delete process.env.GSD_HEADLESS;
    else process.env.GSD_HEADLESS = headless;
  });
  const order: string[] = [];
  const pi = {
    events: { emit() {} },
    sendMessage() { order.push("outcome"); },
  } as unknown as ExtensionAPI;
  await observe(t, async () => {
    order.length = 0;
    const send = t.mock.method(remoteNotificationDispatcher, "send", () =>
      new Promise<void>((done) => setTimeout(() => { order.push("delivered"); done(); }, 50)));
    await pauseAuto(context(), pi, "missing_access", { message: "No key", category: "provider" });
    send.mock.restore();
    assert.deepEqual(order, ["delivered", "outcome"]);
  });
});

test("settleNotifications gives up on a delivery that hangs", async (t) => {
  let finish = () => {};
  const child = {
    on(event: string, listener: () => void) { if (event === "exit") finish = listener; return child; },
    unref() {},
  };
  t.mock.method(childProcess, "spawn", () => child as unknown as ChildProcess);
  t.after(() => finish());
  launchDesktopNotification({ file: "notify-send", args: [] }, "linux");
  const started = Date.now();
  await settleNotifications(60);
  assert.ok(Date.now() - started < 2_000);
});
