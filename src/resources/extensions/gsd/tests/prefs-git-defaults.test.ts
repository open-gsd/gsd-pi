import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { buildCategorySummaries, handlePrefsWizard } from "../commands-prefs-wizard.ts";
import { clearGSDPreferencesCache, parsePreferencesMarkdown } from "../preferences.ts";

async function editGit(t: test.TestContext, {
  global = "version: 1",
  prefill = {},
  selectMode,
}: {
  global?: string;
  prefill?: Record<string, unknown>;
  selectMode?: "solo" | "team";
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), "gsd-prefs-git-"));
  const cwd = process.cwd();
  const home = process.env.GSD_HOME;
  t.after(() => {
    process.chdir(cwd);
    if (home === undefined) delete process.env.GSD_HOME;
    else process.env.GSD_HOME = home;
    clearGSDPreferencesCache();
    rmSync(dir, { recursive: true, force: true });
  });
  process.env.GSD_HOME = dir;
  writeFileSync(join(dir, "PREFERENCES.md"), `---\n${global}\n---\n`);
  mkdirSync(join(dir, "project", ".gsd"), { recursive: true });
  process.chdir(join(dir, "project"));
  clearGSDPreferencesCache();

  const menu = selectMode ? ["Workflow Mode", "Git"] : ["Git"];
  const prompts: string[] = [];
  const notices: string[] = [];
  let summary = "";
  const ctx = {
    ui: {
      notify(message: string) { notices.push(message); },
      async input() { return undefined; },
      async select(label: string, choices: string[]) {
        if (label === "GSD Preferences") {
          summary = choices.find(choice => choice.startsWith("Git "))!;
          const next = menu.shift() ?? "── Save & Exit";
          return choices.find(choice => choice.startsWith(next));
        }
        if (selectMode && label.startsWith("Workflow mode")) return choices.find(choice => choice.startsWith(selectMode));
        prompts.push(label);
        return "(keep current)";
      },
    },
    async waitForIdle() {},
    async reload() {},
  };
  await handlePrefsWizard(ctx as any, "project", prefill);
  const saved = parsePreferencesMarkdown(readFileSync(join(".gsd", "PREFERENCES.md"), "utf8"));
  return { prompts: prompts.join("\n"), notices: notices.join("\n"), summary, saved };
}

for (const mode of ["solo", "team"] as const) {
  test(`Git prompts follow unsaved ${mode} mode without saving defaults`, async (t) => {
    const { prompts, saved, summary } = await editGit(t, {
      global: mode === "solo" ? "mode: team" : "mode: solo",
      selectMode: mode,
    });
    assert.deepEqual(saved, { version: 1, mode });
    assert.match(summary, /\(defaults\)/);
    assert.match(prompts, /Push milestone branches to remote \(default: false\)/);
    assert.match(prompts, mode === "solo" ? /Auto-push .*\(default: true\)/ : /Auto-push .*\(default: false\)/);
    assert.match(prompts, /Git isolation strategy \(default: none\)/);
  });

  test(`${mode} mode notice shows its Git defaults`, async (t) => {
    const { notices } = await editGit(t, { selectMode: mode });
    assert.match(notices, new RegExp(`Mode: ${mode} .*auto_push=${mode === "solo"}.*isolation=none`));
  });
}

test("project inherits the global mode and isolation without saving either", async (t) => {
  const { prompts, summary, saved } = await editGit(t, {
    global: "mode: solo\ngit:\n  isolation: branch",
    prefill: { git: { remote: "upstream" } },
  });
  assert.deepEqual(saved, { version: 1, git: { remote: "upstream" } });
  assert.match(prompts, /Git isolation strategy \(default: branch\)/);
  assert.match(prompts, /Auto-push .*\(default: true\)/);
  assert.match(summary, /push: on/);
});

test("global auto-push overrides the selected mode without becoming a project setting", async (t) => {
  const { prompts, summary, saved } = await editGit(t, {
    global: "git:\n  auto_push: true",
    selectMode: "team",
    prefill: { git: { remote: "upstream" } },
  });
  assert.match(prompts, /Auto-push .*\(default: true\)/);
  assert.match(summary, /push: on/);
  assert.deepEqual(saved?.git, { remote: "upstream" });
});

test("Git summary shows solo auto-push when only the remote is set", () => {
  assert.match(buildCategorySummaries({ mode: "solo", git: { remote: "upstream" } }).git, /push: on/);
});

test("Git prompts leave auto-push off with no mode", async (t) => {
  const { prompts, saved } = await editGit(t);
  assert.match(prompts, /Auto-push .*\(default: false\)/);
  assert.deepEqual(saved, { version: 1 });
});

test("explicit wizard values override global Git settings and mode defaults", async (t) => {
  const git = { auto_push: false, isolation: "worktree" };
  const { prompts, summary, saved } = await editGit(t, {
    global: "git:\n  auto_push: true\n  isolation: branch",
    prefill: { mode: "solo", git },
  });
  assert.match(prompts, /Auto-push .*\(current: false\)/);
  assert.match(prompts, /Git isolation strategy \(current: worktree\)/);
  assert.match(summary, /push: off/);
  assert.deepEqual(saved, { version: 1, mode: "solo", git });
});
