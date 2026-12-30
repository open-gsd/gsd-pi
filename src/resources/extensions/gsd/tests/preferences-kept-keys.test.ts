// Settings that validation used to drop: the file on disk must decide what GSD does, also after a save.

import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import type { ExtensionCommandContext } from "@gsd/pi-coding-agent";
import { _resetWidgetModeForTests, getWidgetMode } from "../auto-dashboard.ts";
import { handleLanguage, handlePrefs } from "../commands-prefs-wizard.ts";
import { handleForensics } from "../forensics.ts";
import {
  _resetPreferenceDiagnosticNotificationsForTests,
  notifyPreferenceDiagnostics,
} from "../preferences-diagnostics.ts";
import {
  getGlobalGSDPreferencesPath,
  getProjectGSDPreferencesPath,
  loadEffectiveGSDPreferences,
  parsePreferencesMarkdown,
} from "../preferences.ts";
import { createProject, isolate } from "./helpers/local-edits-fixture.ts";

const NOT_APPLIED = ["context_window_override", "service_tier", "safety_harness"] as const;
const PATHS = { global: getGlobalGSDPreferencesPath, project: getProjectGSDPreferencesPath };

/** Enter a new project whose preferences files have this frontmatter. */
function enterProject(t: TestContext, files: { project?: string; global?: string }): string {
  isolate(t);
  const project = createProject(t, ["README.md"], false);
  process.chdir(project);
  mkdirSync(".gsd");
  mkdirSync(process.env.GSD_HOME!, { recursive: true });
  for (const scope of ["global", "project"] as const) {
    if (files[scope] !== undefined) writeFileSync(PATHS[scope](), `---\n${files[scope]}\n---\n`);
  }
  _resetWidgetModeForTests();
  t.after(_resetWidgetModeForTests);
  return project;
}

/** Run `/gsd prefs <scope>`: open one category if given, answer these prompts, then Save & Exit. */
async function savePrefs(scope: "global" | "project", category?: string, answers: Record<string, string> = {}) {
  let open = category;
  await handlePrefs(scope, {
    ui: {
      notify() {},
      input: async () => undefined,
      select: async (title: string, options: string[]) => {
        if (title !== "GSD Preferences") {
          return Object.entries(answers).find(([label]) => title.startsWith(label))?.[1] ?? "(keep current)";
        }
        const choice = open ? options.find((option) => option.startsWith(open!)) : "── Save & Exit ──";
        open = undefined;
        return choice;
      },
    },
    waitForIdle: async () => {},
    reload: async () => {},
  } as unknown as ExtensionCommandContext);
}

const onDisk = (scope: "global" | "project") => parsePreferencesMarkdown(readFileSync(PATHS[scope](), "utf8"))!;

/** What GSD uses now: both effective settings, and the dashboard widget as a new process reads it. */
function inEffect() {
  const preferences = loadEffectiveGSDPreferences()?.preferences;
  _resetWidgetModeForTests();
  return [preferences?.forensics_dedup, preferences?.widget_mode, getWidgetMode()];
}

for (const scope of ["global", "project"] as const) {
  for (const dedup of [true, false]) {
    for (const widget of ["full", "small", "min", "off"] as const) {
      test(`${scope} forensics_dedup ${dedup} and widget_mode ${widget} are in effect and survive two saves`, async (t) => {
        enterProject(t, { [scope]: `forensics_dedup: ${dedup}\nwidget_mode: ${widget}` });
        for (let save = 0; save < 3; save += 1) {
          if (save > 0) await savePrefs(scope);
          assert.deepEqual(inEffect(), [dedup, widget, widget]);
          assert.deepEqual([onDisk(scope).forensics_dedup, onDisk(scope).widget_mode], [dedup, widget]);
        }
        assert.equal(loadEffectiveGSDPreferences()!.diagnostics, undefined);
      });
    }
  }
}

test("values chosen under Advanced are in effect and survive the next save", async (t) => {
  enterProject(t, { project: "forensics_dedup: true\nwidget_mode: full" });
  await savePrefs("project", "Advanced", { "Forensics dedup": "false", "Auto-mode widget display": "min" });
  assert.deepEqual(inEffect(), [false, "min", "min"]);
  await savePrefs("project");
  assert.deepEqual(inEffect(), [false, "min", "min"]);
});

for (const [name, project, expected, errors] of [
  ["valid values win", "forensics_dedup: false\nwidget_mode: min", [false, "min", "min"], 0],
  ["nothing uses the global values", 'forensics_dedup:\nwidget_mode: ""', [true, "off", "off"], 0],
  ["invalid values are errors and use the global values", "forensics_dedup: 1\nwidget_mode: tiny", [true, "off", "off"], 2],
] as const) {
  test(`project over global: ${name}, also after a save`, async (t) => {
    enterProject(t, { global: "forensics_dedup: true\nwidget_mode: off", project });
    assert.deepEqual(inEffect(), expected);
    assert.deepEqual((loadEffectiveGSDPreferences()!.diagnostics ?? []).map(({ scope, severity }) => [scope, severity]),
      Array(errors).fill(["project", "error"]));
    await savePrefs("project");
    assert.deepEqual(inEffect(), expected);
  });
}

for (const [key, values] of [
  ["forensics_dedup", ['"true"', "1", "[true]", "{ on: true }"]],
  ["widget_mode", ["tiny", "FULL", "true", "[min]"]],
] as const) {
  for (const value of values) {
    test(`${key}: ${value} is an error and stays unset`, (t) => {
      enterProject(t, { project: `${key}: ${value}` });
      const loaded = loadEffectiveGSDPreferences()!;
      assert.equal(loaded.preferences[key], undefined);
      assert.deepEqual(loaded.diagnostics?.map(({ severity }) => severity), ["error"]);
      assert.ok(loaded.diagnostics![0]!.message.startsWith(`"${key}" must be`));
    });
  }
}

for (const empty of ["", '""']) {
  test(`an empty value (${empty || "nothing"}) is unset and gives no message`, (t) => {
    const keys = ["forensics_dedup", "widget_mode", ...NOT_APPLIED] as const;
    enterProject(t, { project: keys.map((key) => `${key}: ${empty}`).join("\n") });
    const loaded = loadEffectiveGSDPreferences()!;
    assert.equal(loaded.diagnostics, undefined);
    for (const key of keys) assert.equal(loaded.preferences[key], undefined);
  });
}

test("each setting that is not applied gives one warning per file without its value, and a save removes it", async (t) => {
  _resetPreferenceDiagnosticNotificationsForTests();
  t.after(_resetPreferenceDiagnosticNotificationsForTests);
  const settings = "context_window_override: 31999\nservice_tier: flex\nsafety_harness:\n  timeout_scale_cap: 987";
  const project = enterProject(t, { global: settings, project: settings });
  const start = () => {
    const messages: string[] = [];
    notifyPreferenceDiagnostics({ ui: { notify: (message) => messages.push(message) } }, project, { surface: "session-start" });
    return messages;
  };

  const messages = start();
  assert.equal(messages.length, 2 * NOT_APPLIED.length);
  for (const key of NOT_APPLIED) {
    const warning = `This version ignores "${key}". Saving this file with /gsd prefs removes the setting unless you enter it again.`;
    assert.equal(messages.filter((message) => message.includes(warning)).length, 2);
    assert.equal(loadEffectiveGSDPreferences()!.preferences[key], undefined);
  }
  assert.doesNotMatch(messages.join("\n"), /31999|flex|987/);
  assert.deepEqual(start(), [], "the same start gives no second warning");

  for (const scope of ["global", "project"] as const) {
    await savePrefs(scope);
    for (const key of NOT_APPLIED) assert.equal(key in onDisk(scope), false);
  }
  assert.equal(loadEffectiveGSDPreferences()!.diagnostics, undefined);
});

test("/gsd prefs inspect shows the message of the selected setting", async (t) => {
  const settings = {
    forensics_dedup: "1",
    widget_mode: "tiny",
    context_window_override: "31999",
    service_tier: "flex",
    safety_harness: "{ enabled: false }",
  };
  enterProject(t, { project: Object.entries(settings).map(([key, value]) => `${key}: ${value}`).join("\n") });
  const messages = loadEffectiveGSDPreferences()!.diagnostics!.map(({ message }) => message);

  for (const key of Object.keys(settings)) {
    const shown: string[] = [];
    let picked = false;
    await handlePrefs("inspect", {
      ui: {
        notify: (message: string) => shown.push(message),
        select: async (_title: string, lines: string[]) => {
          if (picked) return undefined;
          picked = true;
          return lines.find((line) => line.startsWith(`${key} `));
        },
      },
    } as unknown as ExtensionCommandContext);
    const detail = shown.at(-1)!;
    assert.ok(detail.startsWith(`key: ${key}\n`));
    assert.ok(detail.includes(messages.find((message) => message.includes(key))!), detail);
  }
});

test("/gsd language keeps both settings in the global file", async (t) => {
  enterProject(t, { global: "forensics_dedup: false\nwidget_mode: min" });
  await handleLanguage("German", {
    ui: { notify() {} }, waitForIdle: async () => {}, reload: async () => {},
  } as unknown as ExtensionCommandContext);
  assert.equal(onDisk("global").language, "German");
  assert.deepEqual(inEffect(), [false, "min", "min"]);
});

for (const [setting, answer, questions, searches] of [
  ["true", "skip", 0, true],
  ["false", "enable", 0, false],
  ["", "skip", 1, false],
  ["", "enable", 1, true],
] as const) {
  test(`/gsd forensics with "forensics_dedup: ${setting}"${questions ? ` asks, answer ${answer}` : " does not ask"}`, async (t) => {
    enterProject(t, { global: "widget_mode: min", project: `forensics_dedup: ${setting}` });
    let asked = 0;
    const prompts: string[] = [];
    const run = () => handleForensics("auto-mode stopped", {
      hasUI: true,
      ui: { notify() {}, setStatus() {}, custom: async () => { asked += 1; return answer; } },
    } as any, {
      getActiveTools: () => [],
      getAllTools: () => [],
      setActiveTools() {},
      sendMessage: async (message: { content: string }) => { prompts.push(message.content); },
    } as any);
    await run();
    assert.equal(asked, questions);
    assert.deepEqual(prompts.map((prompt) => prompt.includes("Duplicate Check (REQUIRED)")), [searches]);

    if (questions && answer === "enable") {
      assert.deepEqual([onDisk("global").forensics_dedup, onDisk("global").widget_mode], [true, "min"]);
      await run();
      assert.equal(asked, 1, "the saved answer is used");
    }
  });
}
