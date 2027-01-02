// GSD Extension — Desktop Notification Helper
// Cross-platform desktop notifications for auto-mode events.

import childProcess from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, resolve, win32 } from "node:path";
import type { NotificationPreferences } from "./types.js";
import { loadEffectiveGSDPreferences } from "./preferences.js";
import { sendRemoteNotification as _sendRemoteNotification } from "../remote-questions/notify.js";

/** Swappable dispatcher for remote notifications — exported so tests can mock it. */
export const remoteNotificationDispatcher = {
  send: _sendRemoteNotification,
};

export type NotifyLevel = "info" | "success" | "warning" | "error";
export type NotificationKind = "complete" | "error" | "budget" | "milestone" | "attention";
export type NotificationBellKind = "question" | "stop" | "attention";

interface NotificationCommand {
  file: string;
  args: string[];
  /** Extra environment variables for the notifier process. */
  env?: Record<string, string>;
}

/**
 * Shows a toast with the title and the message from the environment. Windows
 * shows a toast only for a registered application, so it uses the identity of
 * Windows PowerShell, which every Windows installation has. The script has no
 * double quotes, because the command line parser of PowerShell removes them.
 */
const WINDOWS_TOAST_SCRIPT = [
  "[void][Windows.UI.Notifications.ToastNotificationManager,Windows.UI.Notifications,ContentType=WindowsRuntime]",
  "$xml=[Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)",
  "$text=$xml.GetElementsByTagName('text')",
  "[void]$text.Item(0).AppendChild($xml.CreateTextNode($env:GSD_NOTIFICATION_TITLE))",
  "[void]$text.Item(1).AppendChild($xml.CreateTextNode($env:GSD_NOTIFICATION_MESSAGE))",
  "$app='{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'",
  "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app).Show([Windows.UI.Notifications.ToastNotification]::new($xml))",
].join(";");

interface BellStream {
  isTTY?: boolean;
  write(chunk: string): unknown;
}

const executablePathCache = new Map<string, string | null>();

/** Deliveries that did not finish yet. */
const pendingDeliveries = new Set<Promise<unknown>>();

function trackDelivery(delivery: Promise<unknown>): void {
  pendingDeliveries.add(delivery);
  void delivery.finally(() => pendingDeliveries.delete(delivery));
}

/**
 * Wait until the notifications sent so far are delivered, or until the timeout.
 * The headless host ends this process tree directly after the outcome event,
 * which would end a notifier or a remote request that still runs.
 */
export async function settleNotifications(timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  // A delivery can add another one: the notifier starts after the cmux check.
  while (pendingDeliveries.size > 0) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled([...pendingDeliveries]),
      new Promise<void>((done) => { timer = setTimeout(done, remaining); }),
    ]);
    clearTimeout(timer);
  }
}

/**
 * Send a native desktop notification. Non-blocking, non-fatal.
 * macOS: osascript, Linux: notify-send, Windows: toast through PowerShell.
 */
export function sendDesktopNotification(
  title: string,
  message: string,
  level: NotifyLevel = "info",
  kind: NotificationKind = "complete",
  projectName?: string,
  deps: { notifications?: NotificationPreferences; remote?: boolean } = {},
): void {
  // When a projectName is provided and the title is the default "GSD",
  // replace it with a project-qualified title for multi-project clarity.
  if (projectName && title === "GSD") {
    title = formatNotificationTitle(projectName);
  }
  const loadedPreferences = loadEffectiveGSDPreferences()?.preferences;
  const notifications = deps.notifications ?? loadedPreferences?.notifications;

  // Remote notifications fire independently of desktop preferences.
  // sendRemoteNotification handles "not configured" gracefully (early return).
  // A caller turns them off for events that the remote channel does not carry.
  if (deps.remote !== false) {
    trackDelivery(remoteNotificationDispatcher.send(title, message).catch(() => {}));
  }

  if (!shouldSendDesktopNotification(kind, notifications)) return;

  // cmux delivery and desktop delivery are independent — if cmux import or
  // delivery fails, we must still attempt the native desktop notification.
  const runCmux = async () => {
    try {
      const { CmuxClient, emitOsc777Notification, resolveCmuxConfig } = await import("../cmux/index.js");
      const cmux = resolveCmuxConfig(loadedPreferences);
      if (cmux.notifications) {
        const delivered = CmuxClient.fromPreferences(loadedPreferences).notify(title, message);
        if (delivered) return true;
        emitOsc777Notification(title, message);
      }
    } catch {
      // cmux unavailable — fall through to desktop notification
    }
    return false;
  };

  trackDelivery(runCmux().then((deliveredByCmux) => {
    if (deliveredByCmux) return;
    // The test loaders set this, so a test run shows nothing on the desktop.
    if (process.env.GSD_DISABLE_DESKTOP_NOTIFICATIONS === "1") return;
    try {
      const command = buildDesktopNotificationCommand(process.platform, title, message, level);
      if (!command) return;
      launchDesktopNotification(command);
    } catch {
      // Non-fatal — desktop notifications are best-effort
    }
  }).catch(() => {}));
}

export function launchDesktopNotification(
  command: NotificationCommand,
  platform: NodeJS.Platform = process.platform,
): void {
  try {
    const child = childProcess.spawn(command.file, command.args, {
      // A detached powershell.exe has no console and exits with code 0 before it
      // runs the command. On Windows give it a hidden console instead.
      ...(platform === "win32" ? { windowsHide: true } : { detached: true }),
      stdio: "ignore",
      ...(command.env ? { env: { ...process.env, ...command.env } } : {}),
    });
    trackDelivery(new Promise<void>((done) => {
      child.on("error", () => done());
      child.on("exit", () => done());
    }));
    child.unref();
  } catch {
    // Non-fatal — desktop notifications are best-effort
  }
}

export function shouldSendDesktopNotification(
  kind: NotificationKind,
  preferences: NotificationPreferences | undefined = loadEffectiveGSDPreferences()?.preferences.notifications,
): boolean {
  if (preferences?.enabled === false) return false;

  switch (kind) {
    case "error":
      return preferences?.on_error ?? true;
    case "budget":
      return preferences?.on_budget ?? true;
    case "milestone":
      return preferences?.on_milestone ?? true;
    case "attention":
      return preferences?.on_attention ?? true;
    case "complete":
    default:
      return preferences?.on_complete ?? true;
  }
}

export function shouldPlayNotificationBell(
  kind: NotificationBellKind,
  preferences: NotificationPreferences | undefined = loadEffectiveGSDPreferences()?.preferences.notifications,
): boolean {
  if (preferences?.enabled === false) return false;
  if (preferences?.local_bell !== true) return false;

  switch (kind) {
    case "question":
    case "stop":
    case "attention":
    default:
      return preferences?.on_attention ?? true;
  }
}

/**
 * Play a local terminal bell for attention-critical events. This intentionally
 * does not depend on desktop notification permissions or remote configuration.
 */
export function playNotificationBell(
  kind: NotificationBellKind = "attention",
  preferences: NotificationPreferences | undefined = loadEffectiveGSDPreferences()?.preferences.notifications,
  stream: BellStream | null = resolveBellStream(),
): boolean {
  if (!shouldPlayNotificationBell(kind, preferences)) return false;
  if (!stream) return false;

  try {
    stream.write("\u0007");
    return true;
  } catch {
    return false;
  }
}

/**
 * Format a notification title that includes the project name for context.
 * Returns "GSD — projectName" when a project name is available, otherwise "GSD".
 */
export function formatNotificationTitle(projectName?: string): string {
  const trimmed = projectName?.trim();
  if (trimmed) return `GSD — ${trimmed}`;
  return "GSD";
}

export function buildDesktopNotificationCommand(
  platform: NodeJS.Platform,
  title: string,
  message: string,
  level: NotifyLevel = "info",
): NotificationCommand | null {
  const normalizedTitle = normalizeNotificationText(title);
  const normalizedMessage = normalizeNotificationText(message);

  if (platform === "darwin") {
    // Prefer terminal-notifier: registers as its own Notification Center app,
    // so it gets a proper permission entry in System Settings → Notifications.
    // osascript notifications are silently swallowed when the calling terminal
    // (Ghostty, iTerm2, etc.) lacks notification permissions — exits 0, no error.
    // See: https://github.com/open-gsd/gsd-pi/issues/2632
    const tnPath = findExecutable("terminal-notifier");
    if (tnPath) {
      const sound = level === "error" ? "Basso" : "Glass";
      return { file: tnPath, args: ["-title", normalizedTitle, "-message", normalizedMessage, "-sound", sound] };
    }
    // Fallback: osascript (works if terminal app has notification permissions)
    const sound = level === "error" ? 'sound name "Basso"' : 'sound name "Glass"';
    const script = `display notification "${escapeAppleScript(normalizedMessage)}" with title "${escapeAppleScript(normalizedTitle)}" ${sound}`;
    return { file: "osascript", args: ["-e", script] };
  }

  if (platform === "linux") {
    const urgency = level === "error" ? "critical" : level === "warning" ? "normal" : "low";
    return { file: "notify-send", args: ["-u", urgency, normalizedTitle, normalizedMessage] };
  }

  if (platform === "win32") {
    return {
      file: win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
      args: ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_TOAST_SCRIPT],
      // The script reads the text from the environment, so no text is ever
      // parsed as PowerShell code.
      env: { GSD_NOTIFICATION_TITLE: normalizedTitle, GSD_NOTIFICATION_MESSAGE: normalizedMessage },
    };
  }

  return null;
}

function normalizeNotificationText(s: string): string {
  return s.replace(/\r?\n/g, " ").trim();
}

function escapeAppleScript(s: string): string {
  return s.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

/**
 * Locate an executable on PATH. Returns absolute path or null.
 * Non-fatal — returns null on any error.
 */
function findExecutable(name: string): string | null {
  if (executablePathCache.has(name)) return executablePathCache.get(name) ?? null;

  let resolved: string | null = null;
  const path = process.env.PATH;
  if (path) {
    for (const dir of path.split(delimiter)) {
      const candidate = resolve(dir || ".", name);
      try {
        accessSync(candidate, constants.X_OK);
        resolved = candidate;
        break;
      } catch {
        // keep searching PATH
      }
    }
  }

  executablePathCache.set(name, resolved);
  return resolved;
}

function resolveBellStream(): BellStream | null {
  if (process.stderr?.isTTY) return process.stderr;
  if (process.stdout?.isTTY) return process.stdout;
  return null;
}
