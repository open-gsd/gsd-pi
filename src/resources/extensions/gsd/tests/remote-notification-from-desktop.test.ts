/**
 * remote-notification-from-desktop.test.ts
 *
 * Regression guard: sendDesktopNotification must fire sendRemoteNotification
 * as a fire-and-forget side-effect so that Telegram/Slack/Discord channels
 * receive the same events as native desktop notifications.
 *
 * Testing strategy (behavioral):
 *   Import sendDesktopNotification and the swappable remoteNotificationDispatcher.
 *   Mock the dispatcher's send method, call sendDesktopNotification, and assert
 *   that the dispatcher received the same title/message and that the call is
 *   fire-and-forget (the function returns without awaiting).
 *
 * Relates to #4341.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { sendRemoteNotification } from "../../remote-questions/notify.js";
import { saveRemoteQuestionsConfig } from "../../remote-questions/remote-command.js";

import {
  sendDesktopNotification,
  remoteNotificationDispatcher,
} from "../notifications.js";

test("sendDesktopNotification calls sendRemoteNotification with title and message", async (t) => {
  const sendMock = t.mock.method(remoteNotificationDispatcher, "send", async () => true);

  sendDesktopNotification("Test Title", "Test Message", undefined, undefined, undefined, { notifications: { enabled: false } });

  assert.equal(sendMock.mock.callCount(), 1);
  assert.deepEqual(sendMock.mock.calls[0].arguments, ["Test Title", "Test Message"]);
});

test("sendDesktopNotification does not await the remote notification", async (t) => {
  const sendMock = t.mock.method(remoteNotificationDispatcher, "send", async () => true);

  const result = sendDesktopNotification("Async Title", "Async Message", undefined, undefined, undefined, { notifications: { enabled: false } });

  assert.equal(result, undefined, "sendDesktopNotification must return void");
  assert.equal(sendMock.mock.callCount(), 1);
});

test("sendDesktopNotification fires remote notification even when desktop notifications are disabled", async (t) => {
  const sendMock = t.mock.method(remoteNotificationDispatcher, "send", async () => true);

  sendDesktopNotification(
    "Remote Title",
    "Remote Message",
    "info",
    "complete",
    undefined,
    { notifications: { enabled: false } },
  );

  assert.equal(sendMock.mock.callCount(), 1);
  assert.deepEqual(sendMock.mock.calls[0].arguments, ["Remote Title", "Remote Message"]);
});

const occurrence = (sessionId: string, captureId: string, projectScope = "/fixture", transition = "stop") => ({
  projectScope, sessionId, occurrence: { captureId, transition },
});
const notify = (identity?: ReturnType<typeof occurrence>, message = "Identical prose") =>
  sendDesktopNotification("Fixture", message, "warning", "error", undefined, {
    notifications: { enabled: false }, identity,
  });

test("remote delivery suppresses only the same in-flight or accepted session occurrence", async (t) => {
  let complete!: (value: boolean) => void;
  const pending = new Promise<boolean>((resolve) => { complete = resolve; });
  const send = t.mock.method(remoteNotificationDispatcher, "send", () => pending);
  const a = occurrence("session-a", "cap-a");
  for (let i = 0; i < 100; i++) notify(a, "Rephrasing " + i);
  assert.equal(send.mock.callCount(), 1);
  notify(occurrence("session-b", "cap-a"));
  notify(occurrence("session-a", "cap-b"));
  notify(occurrence("session-a", "cap-a", "/fixture-other"));
  notify(occurrence("session-a", "cap-a", "/fixture", "backtrack"));
  assert.equal(send.mock.callCount(), 5);
  complete(true);
  await pending;
  notify(a);
  assert.equal(send.mock.callCount(), 5);
  notify();
  notify();
  assert.equal(send.mock.callCount(), 7, "legacy callers remain uncoalesced");
});

test("remote delivery retries failed or disabled dispatch without repeating accepted delivery", async (t) => {
  let attempts = 0;
  const send = t.mock.method(remoteNotificationDispatcher, "send", async () => {
    attempts++;
    if (attempts === 1) return false;
    if (attempts === 2) throw new Error("synthetic transport failure");
    return true;
  });
  const a = occurrence("retry", "cap");
  notify(a);
  notify(a);
  assert.equal(send.mock.callCount(), 1);
  await Promise.resolve();
  notify(a);
  await Promise.resolve();
  notify(a);
  await Promise.resolve();
  notify(a);
  assert.equal(send.mock.callCount(), 3);
});

test("remote delivery occurrence cache is bounded", async (t) => {
  const send = t.mock.method(remoteNotificationDispatcher, "send", async () => true);
  for (let i = 0; i < 257; i++) notify(occurrence("bounded", "capture-" + i));
  await Promise.resolve();
  notify(occurrence("bounded", "capture-256"));
  assert.equal(send.mock.callCount(), 257, "newest retained");
  notify(occurrence("bounded", "capture-0"));
  assert.equal(send.mock.callCount(), 258, "oldest can be admitted again");
});

test("remote delivery uses application acceptance, not only an HTTP 200", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "gsd-remote-notification-"));
  const keys = ["GSD_HOME", "GSD_DISABLE_REMOTE_QUESTIONS", "SLACK_BOT_TOKEN", "TELEGRAM_BOT_TOKEN", "DISCORD_BOT_TOKEN"] as const;
  const saved = keys.map(key => [key, process.env[key]] as const);
  let body: unknown = { ok: false };
  let status = 200;
  const fetchMock = t.mock.method(globalThis, "fetch", async () =>
    new Response(JSON.stringify(body), { status }));
  try {
    process.env.GSD_HOME = home;
    for (const key of ["SLACK_BOT_TOKEN", "TELEGRAM_BOT_TOKEN", "DISCORD_BOT_TOKEN"]) process.env[key] = "fixture";
    delete process.env.GSD_DISABLE_REMOTE_QUESTIONS;
    for (const [channel, id] of [["slack", "C123456789"], ["telegram", "1234567890"]] as const) {
      saveRemoteQuestionsConfig(channel, id);
      body = { ok: false }; status = 200;
      assert.equal(await sendRemoteNotification("Fixture", "Rejected"), false);
      body = { ok: true };
      assert.equal(await sendRemoteNotification("Fixture", "Accepted"), true);
      status = 503;
      assert.equal(await sendRemoteNotification("Fixture", "Unavailable"), false);
    }
    assert.equal(fetchMock.mock.callCount(), 6);
    process.env.GSD_DISABLE_REMOTE_QUESTIONS = "1";
    assert.equal(await sendRemoteNotification("Fixture", "Disabled"), false);
    assert.equal(fetchMock.mock.callCount(), 6);
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(home, { recursive: true, force: true });
  }
});
