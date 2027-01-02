import test from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { playQuestionBell } from "../../ask-user-questions.js";
import { stopAuto } from "../auto.js";
import { autoSession } from "../auto-runtime-state.js";
import {
  buildDesktopNotificationCommand,
  shouldSendDesktopNotification,
  formatNotificationTitle,
  launchDesktopNotification,
  playNotificationBell,
  settleNotifications,
  shouldPlayNotificationBell,
} from "../notifications.js";
import type { NotificationPreferences } from "../types.js";

test("shouldSendDesktopNotification honors granular preferences", () => {
  const prefs: NotificationPreferences = {
    enabled: true,
    on_complete: false,
    on_error: true,
    on_budget: false,
    on_milestone: true,
    on_attention: false,
  };

  assert.equal(shouldSendDesktopNotification("complete", prefs), false);
  assert.equal(shouldSendDesktopNotification("error", prefs), true);
  assert.equal(shouldSendDesktopNotification("budget", prefs), false);
  assert.equal(shouldSendDesktopNotification("milestone", prefs), true);
  assert.equal(shouldSendDesktopNotification("attention", prefs), false);
});

test("shouldSendDesktopNotification disables all categories when notifications are disabled", () => {
  const prefs: NotificationPreferences = { enabled: false, on_error: true, on_milestone: true };

  assert.equal(shouldSendDesktopNotification("error", prefs), false);
  assert.equal(shouldSendDesktopNotification("milestone", prefs), false);
});

test("shouldPlayNotificationBell requires explicit local_bell opt-in", () => {
  assert.equal(shouldPlayNotificationBell("question", { enabled: true }), false);
  assert.equal(shouldPlayNotificationBell("question", { enabled: true, local_bell: true }), true);
  assert.equal(shouldPlayNotificationBell("stop", { enabled: true, local_bell: true, on_attention: false }), false);
  assert.equal(shouldPlayNotificationBell("stop", { enabled: false, local_bell: true, on_attention: true }), false);
});

test("playNotificationBell writes a terminal bell when enabled", () => {
  let output = "";
  const stream = { write: (chunk: string) => { output += chunk; } };

  assert.equal(playNotificationBell("question", { enabled: true, local_bell: true }, stream), true);
  assert.equal(output, "\u0007");
});

test("playNotificationBell is silent when disabled", () => {
  let output = "";
  const stream = { write: (chunk: string) => { output += chunk; } };

  assert.equal(playNotificationBell("question", { enabled: true, local_bell: false }, stream), false);
  assert.equal(output, "");
});

test("playQuestionBell writes a terminal bell when local bell is enabled", async () => {
  let output = "";
  const stream = { write: (chunk: string) => { output += chunk; } };

  await playQuestionBell({ enabled: true, local_bell: true }, stream);

  assert.equal(output, "\u0007");
});

test("playQuestionBell is silent when local bell is disabled", async () => {
  let output = "";
  const stream = { write: (chunk: string) => { output += chunk; } };

  await playQuestionBell({ enabled: true, local_bell: false }, stream);

  assert.equal(output, "");
});

test("stopAuto plays local bell for auto-mode stop notifications", async () => {
  const base = mkdtempSync(join(tmpdir(), "gsd-stop-bell-"));
  const previousCwd = process.cwd();
  const previousStderrWrite = process.stderr.write;
  const previousStderrIsTTY = process.stderr.isTTY;
  let bellOutput = "";

  autoSession.reset();
  autoSession.active = true;
  autoSession.basePath = base;

  mkdirSync(join(base, ".gsd"), { recursive: true });
  writeFileSync(
    join(base, ".gsd", "PREFERENCES.md"),
    "---\nnotifications:\n  enabled: true\n  local_bell: true\n---\n",
    "utf-8",
  );

  process.stderr.isTTY = true;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    if (typeof chunk === "string") {
      bellOutput += chunk;
    }
    return true;
  }) as typeof process.stderr.write;

  try {
    await stopAuto(
      { hasUI: false, ui: { notify: () => {}, setStatus: () => {}, setWidget: () => {}, setHeader: () => {} } } as any,
      undefined,
      "test stop",
    );

    assert.ok(
      bellOutput.includes("\u0007"),
      "stopAuto must write a terminal bell to stderr when the local bell preference is enabled",
    );
  } finally {
    process.stderr.write = previousStderrWrite;
    process.stderr.isTTY = previousStderrIsTTY;
    autoSession.reset();
    process.chdir(previousCwd);
    rmSync(base, { recursive: true, force: true });
  }
});

test("launchDesktopNotification starts notifier as detached fire-and-forget process", (t) => {
  const child = {
    on(_event: string, _listener: (error: Error) => void) {
      return child;
    },
    unref() {
      return child;
    },
  };
  const onMock = t.mock.method(child, "on");
  const unrefMock = t.mock.method(child, "unref");
  const spawnMock = t.mock.method(
    childProcess,
    "spawn",
    () => child as unknown as ChildProcess,
  );

  launchDesktopNotification({ file: "notify-send", args: ["Title", "Message"] }, "linux");

  assert.equal(spawnMock.mock.callCount(), 1);
  assert.deepEqual(spawnMock.mock.calls[0].arguments, [
    "notify-send",
    ["Title", "Message"],
    { detached: true, stdio: "ignore" },
  ]);
  assert.deepEqual(onMock.mock.calls.map((call) => call.arguments[0]), ["error", "exit"]);
  assert.equal(unrefMock.mock.callCount(), 1);
});

test("launchDesktopNotification gives the Windows notifier a hidden console, not a detached process", (t) => {
  const child = { on() { return child; }, unref() {} };
  const spawnMock = t.mock.method(childProcess, "spawn", () => child as unknown as ChildProcess);

  launchDesktopNotification({ file: "powershell.exe", args: ["-Command", "x"], env: { GSD_NOTIFICATION_TITLE: "T" } }, "win32");

  const options = spawnMock.mock.calls[0].arguments[2] as unknown as Record<string, unknown>;
  assert.equal(options.windowsHide, true);
  assert.equal(options.detached, undefined, "a detached powershell.exe exits before it runs the command");
  const env = options.env as Record<string, string>;
  assert.equal(env.GSD_NOTIFICATION_TITLE, "T");
  assert.equal(env.PATH ?? env.Path, process.env.PATH, "the notifier keeps the environment");
});

test("a Windows notifier process runs its command and gets the text unchanged", { skip: process.platform !== "win32" }, async (t) => {
  const base = mkdtempSync(join(tmpdir(), "gsd-win-notify-"));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const text = 'quotes " and \' & <tags> $env:PATH `x` é';
  const command = buildDesktopNotificationCommand("win32", "Title", text)!;
  const out = join(base, "out.txt");

  launchDesktopNotification({
    file: command.file,
    args: [...command.args.slice(0, -1), "[IO.File]::WriteAllText($env:OUT, $env:GSD_NOTIFICATION_MESSAGE)"],
    env: { ...command.env, OUT: out },
  }, "win32");
  await settleNotifications(30_000);

  assert.equal(readFileSync(out, "utf-8"), text);
});

test("buildDesktopNotificationCommand falls back to osascript on macOS when terminal-notifier is absent", () => {
  // When terminal-notifier is not on PATH, falls back to osascript.
  // This test runs in CI where terminal-notifier is typically not installed.
  // If terminal-notifier IS installed, we verify it returns that instead.
  const command = buildDesktopNotificationCommand(
    "darwin",
    `Bob's "Milestone"`,
    `Budget!\nPath: C:\\temp`,
    "error",
  );

  assert.ok(command);
  if (command.file.includes("terminal-notifier")) {
    // terminal-notifier path — verify args structure
    assert.ok(command.args.includes("-title"));
    assert.ok(command.args.includes("-message"));
    assert.ok(command.args.includes("-sound"));
    assert.ok(command.args.includes("Basso")); // error level
  } else {
    // osascript fallback path
    assert.equal(command.file, "osascript");
    assert.deepEqual(command.args.slice(0, 1), ["-e"]);
    assert.match(command.args[1], /Bob's \\"Milestone\\"/);
    assert.match(command.args[1], /Budget! Path: C:\\\\temp/);
    assert.doesNotMatch(command.args[1], /\n/);
  }
});

test("buildDesktopNotificationCommand uses Glass sound for non-error on macOS", () => {
  const command = buildDesktopNotificationCommand("darwin", "Title", "Message", "info");
  assert.ok(command);
  if (command.file.includes("terminal-notifier")) {
    assert.ok(command.args.includes("Glass"));
  } else {
    assert.match(command.args[1], /sound name "Glass"/);
  }
});

test("buildDesktopNotificationCommand preserves literal shell characters on linux", () => {
  const command = buildDesktopNotificationCommand(
    "linux",
    `Bob's $PATH !`,
    "line 1\nline 2",
    "warning",
  );

  assert.ok(command);
  assert.deepEqual(command, {
    file: "notify-send",
    args: ["-u", "normal", `Bob's $PATH !`, "line 1 line 2"],
  });
});

test("buildDesktopNotificationCommand shows a Windows toast and keeps the text out of the script", () => {
  const command = buildDesktopNotificationCommand("win32", "GSD — app", "line 1\n'; Remove-Item x; '");
  assert.ok(command);
  assert.match(command.file, /System32\\WindowsPowerShell\\v1\.0\\powershell\.exe$/);
  assert.deepEqual(command.env, {
    GSD_NOTIFICATION_TITLE: "GSD — app",
    GSD_NOTIFICATION_MESSAGE: "line 1 '; Remove-Item x; '",
  });
  assert.equal(command.args.some((arg) => arg.includes("Remove-Item")), false);
});

test("buildDesktopNotificationCommand skips unsupported platforms", () => {
  assert.equal(buildDesktopNotificationCommand("freebsd", "Title", "Message"), null);
});

// ─── formatNotificationTitle — project context in notifications (#2708) ──────

test("formatNotificationTitle returns 'GSD' when no project name is given", () => {
  assert.equal(formatNotificationTitle(), "GSD");
  assert.equal(formatNotificationTitle(undefined), "GSD");
  assert.equal(formatNotificationTitle(""), "GSD");
});

test("formatNotificationTitle includes project name when provided", () => {
  assert.equal(formatNotificationTitle("my-app"), "GSD — my-app");
});

test("formatNotificationTitle trims whitespace from project name", () => {
  assert.equal(formatNotificationTitle("  spaced  "), "GSD — spaced");
});

test("buildDesktopNotificationCommand includes project name in title on linux", () => {
  const command = buildDesktopNotificationCommand(
    "linux",
    formatNotificationTitle("my-project"),
    "All milestones complete!",
    "success",
  );
  assert.ok(command);
  assert.equal(command.args[2], "GSD — my-project");
  assert.equal(command.args[3], "All milestones complete!");
});

test("buildDesktopNotificationCommand includes project name in title on macOS", () => {
  const command = buildDesktopNotificationCommand(
    "darwin",
    formatNotificationTitle("my-project"),
    "Budget 90%",
    "warning",
  );
  assert.ok(command);
  if (command.file.includes("terminal-notifier")) {
    const titleIdx = command.args.indexOf("-title");
    assert.equal(command.args[titleIdx + 1], "GSD — my-project");
  } else {
    assert.match(command.args[1], /GSD — my-project/);
  }
});
