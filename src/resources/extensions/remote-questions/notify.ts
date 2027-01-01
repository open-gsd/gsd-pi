/**
 * Remote Notifications — one-way alert delivery to configured channels.
 *
 * Sends informational messages to Slack/Discord/Telegram without expecting
 * a reply. Used for auto-mode events like secrets-required pauses where
 * the user needs to be notified but should NOT send sensitive data back
 * through the channel.
 */

import { resolveRemoteConfig } from "./config.js";
import type { ResolvedConfig } from "./config.js";
import { PER_REQUEST_TIMEOUT_MS } from "./types.js";

/**
 * Send a one-way notification to the configured remote channel.
 * Non-blocking, non-fatal — failures are silently ignored.
 *
 * SECURITY: This is intentionally one-way. Never use remote channels
 * to collect secrets or sensitive values.
 */
export async function sendRemoteNotification(title: string, message: string): Promise<void> {
  let config: ResolvedConfig | null;
  try {
    config = resolveRemoteConfig();
  } catch {
    return; // Remote not configured — skip silently
  }
  if (!config) return;

  try {
    await sendConfiguredNotification(config, title, message);
  } catch {
    // Non-fatal — remote notifications are best-effort
  }
}

/**
 * Transport-only seam for testing provider acknowledgement. Callers must use
 * sendRemoteNotification for the existing best-effort, non-fatal contract.
 * @internal
 */
export async function sendConfiguredNotification(config: ResolvedConfig, title: string, message: string): Promise<void> {
  switch (config.channel) {
    case "slack":
      await sendSlackNotification(config, title, message);
      break;
    case "discord":
      await sendDiscordNotification(config, title, message);
      break;
    case "telegram":
      await sendTelegramNotification(config, title, message);
      break;
  }
}

const MAX_ACK_BYTES = 64 * 1024;

/** Slack and Telegram signal provider refusals independently of HTTP status. */
async function requireProviderAcknowledgement(response: Response, provider: "Slack" | "Telegram"): Promise<void> {
  if (!response.ok) {
    // Do not read provider error content, but dispose of the response body.
    // Disposal is best-effort and must not delay or replace the HTTP error.
    void response.body?.cancel().catch(() => undefined);
    throw new Error(`${provider} HTTP ${response.status}`);
  }
  const reader = response.body?.getReader();
  if (!reader) throw new Error(`${provider} invalid acknowledgement`);

  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let json = "";
  let ended = false;
  try {
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          ended = true;
          break;
        }
        bytes += value.byteLength;
        if (bytes > MAX_ACK_BYTES) throw new Error("oversized acknowledgement");
        json += decoder.decode(value, { stream: true });
      }
      json += decoder.decode();
    } finally {
      // Cancel an unread body without waiting for disposal to settle.
      if (!ended) void reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }

    const acknowledgement: unknown = JSON.parse(json);
    if (!acknowledgement || typeof acknowledgement !== "object" || Array.isArray(acknowledgement) ||
        !("ok" in acknowledgement) || !Object.hasOwn(acknowledgement, "ok") ||
        typeof acknowledgement.ok !== "boolean") {
      throw new Error("invalid acknowledgement");
    }
    if (acknowledgement.ok) return;
  } catch {
    // Never expose provider response text, token, or echoed user message.
    throw new Error(`${provider} invalid acknowledgement`);
  }
  throw new Error(`${provider} refused notification`);
}

async function sendSlackNotification(config: ResolvedConfig, title: string, message: string): Promise<void> {
  const response = await fetch(`https://slack.com/api/chat.postMessage`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${config.token}`,
      "Content-Type": "application/json; charset=utf-8",
    },
    body: JSON.stringify({
      channel: config.channelId,
      text: `⚠️ *${title}*\n${message}`,
    }),
    signal: AbortSignal.timeout(PER_REQUEST_TIMEOUT_MS),
  });
  await requireProviderAcknowledgement(response, "Slack");
}

async function sendDiscordNotification(config: ResolvedConfig, title: string, message: string): Promise<void> {
  const response = await fetch(`https://discord.com/api/v10/channels/${config.channelId}/messages`, {
    method: "POST",
    headers: {
      Authorization: `Bot ${config.token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      content: `⚠️ **${title}**\n${message}`,
    }),
    signal: AbortSignal.timeout(PER_REQUEST_TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`Discord HTTP ${response.status}`);
}

async function sendTelegramNotification(config: ResolvedConfig, title: string, message: string): Promise<void> {
  const response = await fetch(`https://api.telegram.org/bot${config.token}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      chat_id: config.channelId,
      text: `⚠️ *${title}*\n${message}`,
      parse_mode: "Markdown",
    }),
    signal: AbortSignal.timeout(PER_REQUEST_TIMEOUT_MS),
  });
  await requireProviderAcknowledgement(response, "Telegram");
}
