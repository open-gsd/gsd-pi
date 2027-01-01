import test from "node:test";
import assert from "node:assert/strict";
import { sendConfiguredNotification, sendRemoteNotification } from "../notify.js";
import type { ResolvedConfig } from "../config.js";

const config = (channel: ResolvedConfig["channel"]): ResolvedConfig => ({
  channel, channelId: "synthetic-channel", token: "test", timeoutMs: 60_000, pollIntervalMs: 1_000,
});

for (const provider of ["slack", "telegram"] as const) {
  const name = provider === "slack" ? "Slack" : "Telegram";
  test(`${provider} accepts explicit true and rejects explicit false, without leaking provider text`, async (t) => {
    const fetch = t.mock.method(globalThis, "fetch", async () =>
      new Response(JSON.stringify({ ok: true, result: "synthetic-private-body" })));
    await sendConfiguredNotification(config(provider), "stop", "synthetic-message");
    fetch.mock.mockImplementation(async () =>
      new Response(JSON.stringify({ ok: false, error: "synthetic-private-body" })));
    await assert.rejects(sendConfiguredNotification(config(provider), "stop", "synthetic-message"), {
      message: `${name} refused notification`,
    });
    assert.equal(fetch.mock.callCount(), 2);
    assert.ok(fetch.mock.calls.every((call) => call.arguments[1]?.signal instanceof AbortSignal));
  });

  test(`${provider} rejects malformed, absent or nonboolean acknowledgement`, async (t) => {
    const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null));
    for (const body of [null, "{", "null", "[]", "{}", '{"ok":"false"}', '{"ok":0}']) {
      fetch.mock.mockImplementation(async () => new Response(body));
      await assert.rejects(sendConfiguredNotification(config(provider), "stop", "synthetic-message"), {
        message: `${name} invalid acknowledgement`,
      });
    }
  });

  test(`${provider} preserves HTTP failure and cancels its unread body without waiting`, async (t) => {
    let pulls = 0;
    let cancelled = false;
    const response = new Response(new ReadableStream<Uint8Array>({
      pull() { pulls++; },
      cancel() { cancelled = true; return new Promise<void>(() => {}); },
    }, { highWaterMark: 0 }), { status: 429 });
    t.mock.method(globalThis, "fetch", async () => response);
    await assert.rejects(sendConfiguredNotification(config(provider), "stop", "synthetic-message"), {
      message: `${name} HTTP 429`,
    });
    assert.equal(pulls, 0, "HTTP error content must not be read");
    assert.equal(cancelled, true, "HTTP error response must release its unread body");
    assert.equal(response.body?.locked, false);
  });

  test(`${provider} ignores rejected HTTP-error body disposal and does not leak provider text`, async (t) => {
    let cancelled = false;
    const response = new Response(new ReadableStream<Uint8Array>({
      cancel() { cancelled = true; return Promise.reject(new Error("synthetic-private-body")); },
    }, { highWaterMark: 0 }), { status: 503 });
    t.mock.method(globalThis, "fetch", async () => response);
    await assert.rejects(sendConfiguredNotification(config(provider), "stop", "synthetic-message"), {
      message: `${name} HTTP 503`,
    });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(cancelled, true);
  });

  test(`${provider} requires an own explicit acknowledgement even if Object.prototype is polluted`, async (t) => {
    const response = new Response("{}");
    t.mock.method(globalThis, "fetch", async () => response);
    const previous = Object.getOwnPropertyDescriptor(Object.prototype, "ok");
    Object.defineProperty(Object.prototype, "ok", { value: true, configurable: true });
    try {
      await assert.rejects(sendConfiguredNotification(config(provider), "stop", "synthetic-message"), {
        message: `${name} invalid acknowledgement`,
      });
    } finally {
      if (previous) Object.defineProperty(Object.prototype, "ok", previous);
      else Reflect.deleteProperty(Object.prototype, "ok");
    }
  });

  test(`${provider} caps UTF-8 bytes and cancels an oversized body`, async (t) => {
    const overhead = '{"ok":true,"text":""}'.length;
    const exact = '{"ok":true,"text":"' + "a".repeat(65536 - overhead) + '"}';
    let cancelled = false;
    const response = new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.enqueue(new TextEncoder().encode(exact + " ")); },
      cancel() { cancelled = true; },
    }));
    const fetch = t.mock.method(globalThis, "fetch", async () => new Response(exact));
    await sendConfiguredNotification(config(provider), "stop", "synthetic-message");
    fetch.mock.mockImplementation(async () => response);
    await assert.rejects(sendConfiguredNotification(config(provider), "stop", "synthetic-message"), {
      message: `${name} invalid acknowledgement`,
    });
    assert.equal(cancelled, true);
    assert.equal(response.body?.locked, false);
  });

  test(`${provider} body read failures are sanitized`, async (t) => {
    const response = new Response(new ReadableStream<Uint8Array>({
      start(controller) { controller.error(new Error("synthetic-secret")); },
    }));
    t.mock.method(globalThis, "fetch", async () => response);
    await assert.rejects(sendConfiguredNotification(config(provider), "stop", "synthetic-message"), {
      message: `${name} invalid acknowledgement`,
    });
    assert.equal(response.body?.locked, false);
  });

  test(`${provider} does not deduplicate separate identical stop notifications`, async (t) => {
    const fetch = t.mock.method(globalThis, "fetch", async () => new Response('{"ok":true}'));
    await sendConfiguredNotification(config(provider), "stop", "same message");
    await sendConfiguredNotification(config(provider), "stop", "same message");
    assert.equal(fetch.mock.callCount(), 2);
  });
}

test("Discord preserves HTTP-only handling", async (t) => {
  const response = new Response('{"ok":false}');
  const fetch = t.mock.method(globalThis, "fetch", async () => response);
  await sendConfiguredNotification(config("discord"), "stop", "synthetic-message");
  assert.equal(response.bodyUsed, false);
  fetch.mock.mockImplementation(async () => new Response(null, { status: 500 }));
  await assert.rejects(sendConfiguredNotification(config("discord"), "stop", "synthetic-message"), {
    message: "Discord HTTP 500",
  });
});

test("disabled remote dispatch remains no-fetch and void", async (t) => {
  const original = process.env.GSD_DISABLE_REMOTE_QUESTIONS;
  process.env.GSD_DISABLE_REMOTE_QUESTIONS = "1";
  t.after(() => {
    if (original === undefined) delete process.env.GSD_DISABLE_REMOTE_QUESTIONS;
    else process.env.GSD_DISABLE_REMOTE_QUESTIONS = original;
  });
  const fetch = t.mock.method(globalThis, "fetch", async () => { throw new Error("must not dispatch"); });
  assert.equal(await sendRemoteNotification("stop", "synthetic-message"), undefined);
  assert.equal(fetch.mock.callCount(), 0);
});
