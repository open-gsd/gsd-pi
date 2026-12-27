// Project/App: gsd-pi
// File Purpose: Keeps the time limits in `gsd headless --help` equal to the real ones.

import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { printSubcommandHelp } from "../help-text.ts";
import { parseHeadlessArgs, runHeadless } from "../headless.ts";

function headlessHelp(t: TestContext): string {
  let text = "";
  const write = t.mock.method(process.stdout, "write", (chunk: string) => { text += chunk; return true; });
  try {
    printSubcommandHelp("headless", "0.0.0");
  } finally {
    write.mock.restore();
  }
  return text;
}

/** The timeout after GSD applies its defaults. `--supervised` with `--context -` stops the run before it starts anything. */
async function effectiveTimeout(t: TestContext, ...args: string[]): Promise<number> {
  const options = parseHeadlessArgs(["node", "gsd", "headless", "--supervised", "--context", "-", ...args]);
  const stopped = new Error("stopped before start");
  let message = "";
  const exit = t.mock.method(process, "exit", () => { throw stopped; });
  const write = t.mock.method(process.stderr, "write", (chunk: string) => { message += chunk; return true; });
  try {
    await assert.rejects(runHeadless(options), (error) => error === stopped);
  } finally {
    exit.mock.restore();
    write.mock.restore();
  }
  assert.match(message, /--supervised cannot be used with --context -/);
  return options.timeout;
}

test("headless help states the real session timeouts", async (t) => {
  const help = headlessHelp(t);
  const flagLines = /^ {2}--timeout N .*(?:\n {10,}\S.*)*/m.exec(help)?.[0].split("\n");
  const auto = help.split("\n").find((line) => /^ {2}auto /.test(line));
  assert.ok(flagLines, "help lists --timeout");
  assert.ok(auto, "help lists the auto command");

  assert.equal(await effectiveTimeout(t, "auto"), 0, "auto has no default timeout");
  assert.equal(await effectiveTimeout(t), 0, "the default command is auto");
  assert.equal(await effectiveTimeout(t, "--timeout", "60000", "auto"), 60_000, "--timeout also limits auto");
  assert.equal(await effectiveTimeout(t, "--timeout", "0", "next"), 0, "0 stays 0");
  assert.match(auto, /no timeout unless set/);

  const other = await effectiveTimeout(t, "next");
  const newMilestone = await effectiveTimeout(t, "new-milestone");
  const flag = flagLines.map((line) => line.trim()).join(" ");
  assert.ok(flag.includes(`default: ${other}; new-milestone: ${newMilestone}; auto: none; 0 = none`), flag);
  for (const line of [...flagLines, auto]) assert.ok(line.length <= 80, `fits 80 columns: ${line}`);
});
