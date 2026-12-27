import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { ExtensionAPI, ExtensionCommandContext, RegisteredCommand } from "@gsd/pi-coding-agent";
import { openExistingWorkflowDatabase } from "../../db-workspace.js";
import { closeDatabase, openDatabase } from "../../gsd-db.js";
import { SCHEMA_VERSION } from "../../db/engine.js";
import { registerGSDCommand } from "../index.js";

test("only an opted-in headless client receives a clear after the full service tier answer", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "fast-status-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const original = process.env;
  t.after(() => { process.env = original; });
  let handler!: RegisteredCommand["handler"];
  const output: string[] = [];
  const ctx = {
    cwd,
    isIdle: () => true,
    hasPendingMessages: () => false,
    ui: {
      notify(message: string) { output.push(message); },
      setStatus(key: string, value?: string) { output.push(`${key}=${value}`); },
    },
  } as ExtensionCommandContext;
  for (const [headless, signal] of [["0", "test"], ["1", ""], ["1", "test"]]) {
    process.env = { ...original, GSD_HEADLESS: headless, GSD_HEADLESS_COMMAND: signal };
    registerGSDCommand({
      registerCommand(_name, command) { handler = command.handler; },
    } as ExtensionAPI);
    assert.equal(process.env.GSD_HEADLESS_COMMAND, undefined);
    output.length = 0;
    await handler("fast status", ctx);
    assert.match(output[0], /Service tier:/);
    assert.deepEqual(output.slice(1), headless === "1" && signal ? ["test:complete=undefined"] : []);
  }
});

const BACKUP = `.gsd/gsd.db.backup-v${SCHEMA_VERSION}.latest-2`;
for (const [command, answer, severity, result] of [
  ["extensions enable nosuch", /"nosuch" not found/, "warning", "warning"],
  [`db restore-backup --backup ${BACKUP}`, /nothing was restored/, "warning", "warning"],
  ["undo", /database is not available/, "error", "error"],
  ["start", /Usage: \/gsd start/, "info", "complete"],
] as const) {
  test(`headless ${command} ends with ${result}`, async (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "command-result-"));
    t.after(() => {
      closeDatabase();
      rmSync(cwd, { recursive: true, force: true });
    });
    mkdirSync(join(cwd, ".gsd"));
    if (command === "undo") {
      // Workflow history without its database: GSD refuses to open or create one.
      mkdirSync(join(cwd, ".gsd", "milestones", "M001"), { recursive: true });
      writeFileSync(join(cwd, ".gsd", "milestones", "M001", "M001-ROADMAP.md"), "# M001: History\n\n## Slices\n\n- [ ] **S01: First** `risk:low` `depends:[]`\n");
    }
    if (command.startsWith("db ")) {
      openDatabase(join(cwd, ".gsd", "gsd.db"));
      closeDatabase();
      // This open cuts the project over, so the backup has its Authority Epoch.
      assert.ok(openExistingWorkflowDatabase(cwd).ok);
      closeDatabase();
      const db = new DatabaseSync(join(cwd, ".gsd", "gsd.db"));
      db.prepare("VACUUM INTO ?").run(join(cwd, BACKUP));
      db.close();
    }
    const original = process.env;
    t.after(() => { process.env = original; });
    process.env = { ...original, GSD_HOME: cwd, GSD_HEADLESS: "1", GSD_HEADLESS_COMMAND: "test" };
    let handler!: RegisteredCommand["handler"];
    registerGSDCommand({
      registerCommand(_name, registered) { handler = registered.handler; },
    } as ExtensionAPI);
    const notices: Array<{ message: string; type?: string }> = [];
    const signals: string[] = [];
    await handler(command, {
      cwd,
      isIdle: () => true,
      hasPendingMessages: () => false,
      ui: {
        notify(message: string, type?: string) { notices.push({ message, type }); },
        setStatus(key: string) { if (key.startsWith("test:")) signals.push(key); },
      },
    } as unknown as ExtensionCommandContext);
    assert.equal(notices.length, 1, JSON.stringify(notices));
    assert.match(notices[0].message, answer);
    assert.equal(notices[0].type, severity);
    assert.deepEqual(signals, [`test:${result}`]);
  });
}
