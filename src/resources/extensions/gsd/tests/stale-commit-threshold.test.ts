// The stale snapshot threshold must survive validation, wizard saves and both doctor paths.

import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import type { ExtensionCommandContext } from "@gsd/pi-coding-agent";
import { handlePrefsWizard } from "../commands-prefs-wizard.ts";
import { runGSDDoctor } from "../doctor.ts";
import { preDispatchHealthGate } from "../doctor-proactive.ts";
import {
  getGlobalGSDPreferencesPath,
  loadEffectiveGSDPreferences,
  parsePreferencesMarkdown,
  validatePreferences,
} from "../preferences.ts";
import { createProject, git, isolate, write } from "./helpers/local-edits-fixture.ts";

const key = "stale_commit_threshold_minutes";

for (const value of ["-1", "0.5", '"90"', "9007199254740992", "false"]) {
  test(`${key} rejects ${value} without rounding or coercing`, () => {
    const parsed = parsePreferencesMarkdown(`---\n${key}: ${value}\n---\n`);
    const { preferences, errors } = validatePreferences(parsed!);
    assert.equal(preferences[key], undefined);
    assert.ok(errors.some((error) => error.includes(key)));
  });
}

test("an empty threshold is unset", () => {
  for (const value of ["", '""']) {
    const parsed = parsePreferencesMarkdown(`---\n${key}: ${value}\n---\n`);
    const { preferences, errors } = validatePreferences(parsed!);
    assert.deepEqual(errors, []);
    assert.equal(preferences[key], undefined);
  }
});

test("the largest safe threshold is preserved", () => {
  const { preferences, errors } = validatePreferences({ [key]: Number.MAX_SAFE_INTEGER });
  assert.deepEqual(errors, []);
  assert.equal(preferences[key], Number.MAX_SAFE_INTEGER);
});

for (const input of [undefined, "9007199254740993"]) {
  test(`prefs keeps the threshold on disk after ${input ? "unsafe input" : "Save & Exit"}`, async (t) => {
    isolate(t);
    const project = createProject(t, ["tracked.txt"], false);
    process.chdir(project);
    mkdirSync(".gsd");
    const path = join(".gsd", "PREFERENCES.md");
    writeFileSync(path, `---\n${key}: 0\n---\n`);
    const choices = input ? ["Git", "Save & Exit"] : ["Save & Exit"];
    const warnings: string[] = [];
    const ctx = {
      ui: {
        select: async (label: string) => label === "GSD Preferences" ? choices.shift() : undefined,
        input: async (label: string) => label.startsWith("Stale commit threshold") ? input : undefined,
        notify(message: string, level: string) {
          if (level === "warning") warnings.push(message);
        },
      },
      waitForIdle: async () => {},
      reload: async () => {},
    } as unknown as ExtensionCommandContext;
    await handlePrefsWizard(ctx, "project");
    assert.equal(parsePreferencesMarkdown(readFileSync(path, "utf8"))?.[key], 0);
    if (input) assert.ok(warnings.some((message) => message.includes(input)));
  });
}

for (const path of ["doctor --fix", "pre-dispatch"]) {
  for (const [name, settings, age, snapshot, globalThreshold] of [
    ["zero disables snapshots", `${key}: 0`, 45, false],
    ["threshold 5 snapshots at age 10", `${key}: 5`, 10, true],
    ["threshold 90 skips at age 45", `${key}: 90`, 45, false],
    ["project zero overrides global 90", `${key}: 0`, 120, false, 90],
    ["target disables snapshots from another folder", "git:\n  snapshots: false", 45, false],
    ["default waits 30 minutes", "", 29, false],
    ["default snapshots at 30 minutes", "", 30, true],
  ] as const) {
    test(`${path}: ${name}`, async (t) => {
      isolate(t);
      const caller = join(process.env.HOME!, "caller");
      mkdirSync(caller);
      process.chdir(caller);
      const repo = createProject(t, ["tracked.txt"], false);
      mkdirSync(join(repo, ".gsd"));
      if (settings) write(repo, ".gsd/PREFERENCES.md", `---\n${settings}\n---\n`);
      if (globalThreshold !== undefined) {
        mkdirSync(process.env.GSD_HOME!, { recursive: true });
        writeFileSync(getGlobalGSDPreferencesPath(), `---\n${key}: ${globalThreshold}\n---\n`);
      }
      write(repo, "tracked.txt", "changed\n");
      const before = git(repo, "rev-parse", "HEAD");
      const epoch = Number(git(repo, "log", "-1", "--format=%ct"));
      t.mock.method(Date, "now", () => (epoch + age * 60) * 1000);

      if (path === "doctor --fix") {
        await runGSDDoctor(repo, { fix: true, isolationMode: "none" });
      } else {
        const result = await preDispatchHealthGate(repo);
        assert.ok(result.proceed, result.reason);
      }
      assert.equal(git(repo, "rev-parse", "HEAD") !== before, snapshot);
      if (globalThreshold !== undefined) assert.equal(loadEffectiveGSDPreferences(repo)?.preferences[key], 0);
      if (snapshot) {
        const prefix = path === "doctor --fix" ? "" : "pre-dispatch, ";
        const expected = `gsd snapshot: ${prefix}uncommitted changes after ${age}m inactivity`;
        assert.equal(git(repo, "log", "-1", "--format=%s"), expected);
      }
    });
  }
}
