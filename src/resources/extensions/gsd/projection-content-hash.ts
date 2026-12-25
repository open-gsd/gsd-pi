import { createHash } from "node:crypto";

export function normalizeForHash(content: string): string {
  return content.replace(/\r\n/g, "\n").replace(/[ \t]+\n/g, "\n");
}

export function computeProjectionSha(content: string): string {
  return createHash("sha256").update(normalizeForHash(content)).digest("hex").slice(0, 16);
}

const TRAILING_STATE_VERSION_STAMP_RE = /<!-- gsd:state-version=\d+:\d+ -->[ \t]*(?:\r\n|\n)?$/;

/** Remove a trailing state-version stamp line; unstamped content is unchanged. */
export function stripProjectionStamp(content: string): string {
  return content.replace(TRAILING_STATE_VERSION_STAMP_RE, "");
}

/**
 * Comparable form of projection content for drift judgment: stamp-insensitive
 * and trailing-newline-insensitive. The stamp separator adds a newline to
 * newline-less render intent — indistinguishable from the content's own
 * trailing newline at strip time — and trailing newline runs carry no semantic
 * content, so neither can constitute drift (issue #2427).
 */
export function comparableProjectionContent(content: string): string {
  return stripProjectionStamp(content).replace(/(?:\r\n|\r|\n)+$/u, "");
}
