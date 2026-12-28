// A preview's encoded UTF-8 bytes must stay within the bound at both capture
// boundaries. Buffer input comes from already decoded/redacted UTF-8 text.
const CAP_BYTES = 64 * 1024;

export function boundExecPreview(input: Buffer | string, truncated: boolean): { text: string; truncated: boolean } {
  let bytes: Buffer;
  if (typeof input === "string") {
    // Bound the provisional allocation before encoding. A surrogate pair at
    // the UTF-16 cutoff must stay whole, not decode to U+FFFD.
    let end = Math.min(input.length, CAP_BYTES);
    if (end < input.length && end > 0) {
      const previous = input.charCodeAt(end - 1);
      const next = input.charCodeAt(end);
      if (previous >= 0xd800 && previous <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) end--;
    }
    truncated ||= end < input.length;
    bytes = Buffer.from(input.slice(0, end), "utf8");
  } else {
    bytes = input;
  }
  let end = Math.min(bytes.length, CAP_BYTES);
  // If the next omitted byte is a continuation, the last included code point
  // is incomplete. Drop it rather than decoding it as a 3-byte replacement.
  while (end > 0 && end < bytes.length && (bytes[end]! & 0xc0) === 0x80) end--;
  return { text: bytes.subarray(0, end).toString("utf8"), truncated: truncated || end < bytes.length };
}
