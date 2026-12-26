import assert from "node:assert/strict";
import { test } from "node:test";
import { writeFatalStderr } from "../bootstrap/crash-log.ts";

test("writeFatalStderr prints the error before a fatal exit", () => {
  const chunks: string[] = [];
  const originalWrite = process.stderr.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    chunks.push(String(chunk));
    return true;
  }) as typeof process.stderr.write;
  try {
    writeFatalStderr("uncaughtException", new Error("startup boom"));
    assert.match(chunks.join(""), /\[gsd\] uncaughtException:.*startup boom/);
  } finally {
    process.stderr.write = originalWrite;
  }
});

test("writeFatalStderr stays quiet when stderr itself is broken", () => {
  const originalWrite = process.stderr.write;
  process.stderr.write = (() => {
    throw new Error("epipe");
  }) as typeof process.stderr.write;
  try {
    assert.doesNotThrow(() => writeFatalStderr("uncaughtException", new Error("startup boom")));
  } finally {
    process.stderr.write = originalWrite;
  }
});
