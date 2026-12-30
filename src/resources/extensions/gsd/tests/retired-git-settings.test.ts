// git.pre_merge_check and git.commit_type have no effect. GSD says so, keeps saved values and stops offering them.

import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import type { ExtensionCommandContext } from "@gsd/pi-coding-agent";
import { handlePrefsWizard } from "../commands-prefs-wizard.ts";
import {
  _resetPreferenceDiagnosticNotificationsForTests,
  notifyPreferenceDiagnostics,
} from "../preferences-diagnostics.ts";
import {
  clearGSDPreferencesCache,
  getGlobalGSDPreferencesPath,
  loadEffectiveGSDPreferences,
  loadGlobalGSDPreferences,
  loadProjectGSDPreferences,
  parsePreferencesMarkdown,
  renderPreferencesForSystemPrompt,
} from "../preferences.ts";
import { autoCommitCurrentBranch } from "../worktree.ts";
import { createMergeProject, createProject, git, isolate, write } from "./helpers/local-edits-fixture.ts";

type Scope = "global" | "project";

const WARNINGS = {
  pre_merge_check: "git.pre_merge_check has no effect — GSD never runs this check.",
  commit_type: "git.commit_type has no effect — GSD infers task commit types from the title and optional summary.",
};

/** Save these settings on disk in a new project and home, and return the path of the file. */
function savePreferences(t: test.TestContext, scope: Scope, settings: string): string {
  isolate(t);
  const project = createProject(t, ["tracked.txt"], false);
  process.chdir(project);
  mkdirSync(".gsd");
  mkdirSync(process.env.GSD_HOME!, { recursive: true });
  const path = scope === "global" ? getGlobalGSDPreferencesPath() : join(project, ".gsd", "PREFERENCES.md");
  writeFileSync(path, `---\n${settings}\n---\n`);
  clearGSDPreferencesCache();
  _resetPreferenceDiagnosticNotificationsForTests();
  t.after(() => {
    clearGSDPreferencesCache();
    _resetPreferenceDiagnosticNotificationsForTests();
  });
  return path;
}

/** The messages at the start of a session. */
function startMessages(): string[] {
  const messages: string[] = [];
  const ctx = { ui: { notify: (message: string) => { messages.push(message); } } };
  notifyPreferenceDiagnostics(ctx, process.cwd(), { surface: "session-start" });
  return messages;
}

/** Open the wizard, visit these categories, keep every value and save. */
async function openAndSave(scope: Scope, visit: string[], mode?: "solo" | "team") {
  const menu = [...visit];
  const prompts: string[] = [];
  const notices: string[] = [];
  const ctx = {
    ui: {
      notify(message: string) { notices.push(message); },
      async input(label: string) { prompts.push(label); return undefined; },
      async select(label: string, choices: string[]) {
        if (label === "GSD Preferences") {
          const next = menu.shift() ?? "── Save & Exit";
          return choices.find((choice) => choice.startsWith(next));
        }
        prompts.push(label, ...choices);
        return mode && label.startsWith("Workflow mode")
          ? choices.find((choice) => choice.startsWith(mode))
          : "(keep current)";
      },
    },
    waitForIdle: async () => {},
    reload: async () => {},
  } as unknown as ExtensionCommandContext;
  await handlePrefsWizard(ctx, scope);
  return { prompts: prompts.join("\n"), notices: notices.join("\n") };
}

for (const scope of ["global", "project"] as const) {
  for (const [key, yaml, value] of [
    ["pre_merge_check", "true", true],
    ["pre_merge_check", "auto", "auto"],
    ["pre_merge_check", "npm test", "npm test"],
    ["commit_type", "docs", "docs"],
  ] as const) {
    test(`${scope} git.${key}: ${yaml} gives one message at start and stays in the file`, async (t) => {
      const path = savePreferences(t, scope, `git:\n  ${key}: ${yaml}`);
      const loaded = scope === "global" ? loadGlobalGSDPreferences() : loadProjectGSDPreferences();
      assert.equal(loaded?.preferences.git?.[key], value);

      const messages = startMessages();
      assert.equal(messages.length, 1);
      assert.ok(messages[0]!.split("\n").includes(WARNINGS[key]), messages[0]);
      // The same words go into the system prompt, so they give the model no advice.
      const prompt = renderPreferencesForSystemPrompt(loaded!.preferences).split("\n");
      assert.deepEqual(prompt.filter((line) => line.includes(`git.${key}`)), [`- Deprecation: ${WARNINGS[key]}`]);
      assert.deepEqual(startMessages(), [], "the message is not repeated in the same session");

      await openAndSave(scope, ["Git"]);
      assert.deepEqual(parsePreferencesMarkdown(readFileSync(path, "utf8"))?.git, { [key]: value });
    });
  }
}

test("a check that is off, the modes and empty keys give no message about the retired settings", (t) => {
  const path = savePreferences(t, "project", "git:\n  pre_merge_check: false");
  assert.deepEqual(startMessages(), []);
  assert.equal(loadProjectGSDPreferences()?.preferences.git?.pre_merge_check, false);
  for (const settings of ["mode: solo", "mode: team", "git:\n  pre_merge_check:\n  commit_type:"]) {
    writeFileSync(path, `---\n${settings}\n---\n`);
    clearGSDPreferencesCache();
    assert.deepEqual(startMessages().filter((message) => message.includes("no effect")), []);
  }
});

test("a file made from the template does not name the retired settings", (t) => {
  const path = savePreferences(t, "project", "version: 1");
  copyFileSync(join(dirname(fileURLToPath(import.meta.url)), "../templates/PREFERENCES.md"), path);
  clearGSDPreferencesCache();
  assert.deepEqual(startMessages().filter((message) => /pre_merge_check|commit_type/.test(message)), []);
});

test("invalid values still give their errors", (t) => {
  savePreferences(t, "project", "git:\n  pre_merge_check: 5\n  commit_type: feature");
  const warnings = loadProjectGSDPreferences()?.warnings ?? [];
  assert.ok(warnings.includes("git.pre_merge_check must be a boolean or a non-empty string command"));
  assert.ok(warnings.some((message) => message.startsWith("git.commit_type must be one of:")));
});

for (const mode of ["solo", "team"] as const) {
  test(`${mode} mode does not set pre_merge_check`, (t) => {
    savePreferences(t, "project", `mode: ${mode}`);
    const effective = loadEffectiveGSDPreferences()?.preferences.git;
    assert.equal(effective?.auto_push, mode === "solo");
    assert.equal(effective?.isolation, "none");
    assert.ok(!("pre_merge_check" in effective!));
  });

  test(`the wizard does not offer the retired settings in ${mode} mode`, async (t) => {
    const path = savePreferences(t, "project", "git:\n  remote: upstream");
    const { prompts, notices } = await openAndSave("project", ["Workflow Mode", "Git"], mode);
    assert.doesNotMatch(prompts, /pre-merge|commit type/i);
    assert.doesNotMatch(notices, /pre_merge_check|commit_type/);
    // The neighbouring prompts and their defaults stay.
    assert.match(prompts, mode === "solo" ? /Auto-push .*\(default: true\)/ : /Auto-push .*\(default: false\)/);
    assert.match(prompts, /Git remote name \(current: upstream\)/);
    assert.match(prompts, /Merge strategy/);
    assert.match(prompts, /Git isolation strategy \(default: none\)/);
    assert.match(notices, new RegExp(`Mode: ${mode} .*auto_push=${mode === "solo"}.*isolation=none`));
    assert.deepEqual(parsePreferencesMarkdown(readFileSync(path, "utf8")), { version: 1, mode, git: { remote: "upstream" } });
  });
}

// These pass before and after the retirement: the settings never changed a commit or a merge.
for (const [name, settings] of [
  ["no settings", ""],
  ["pre_merge_check: true", "git:\n  pre_merge_check: true\n  commit_type: docs"],
  ["a pre_merge_check command", "git:\n  pre_merge_check: node check.cjs\n  commit_type: docs"],
] as const) {
  test(`task commit and milestone merge are the same with ${name}`, async (t) => {
    const project = createMergeProject(t, "default", "closeout", ["fix.txt"], {
      milestoneFiles: {
        "check.cjs": "require('node:fs').writeFileSync(require('node:path').join(process.env.GSD_HOME, 'check-ran'), '');\nprocess.exit(1);\n",
        "package.json": '{"scripts":{"test":"node check.cjs"}}\n',
      },
    });
    const worktree = process.cwd();
    assert.notEqual(worktree, project.repo);
    mkdirSync(process.env.GSD_HOME!, { recursive: true });
    if (settings) {
      writeFileSync(getGlobalGSDPreferencesPath(), `---\n${settings}\n---\n`);
      clearGSDPreferencesCache();
      assert.equal(loadEffectiveGSDPreferences()?.preferences.git?.commit_type, "docs");
    }

    assert.equal(await project.merge(), null);
    assert.equal(git(project.repo, "log", "-1", "--format=%s", "main"), "feat: M001 Test Milestone");
    assert.deepEqual(project.committed(), ["app.ts", "check.cjs", "package.json"]);

    process.chdir(project.repo);
    write(project.repo, "fix.txt", "fixed\n");
    autoCommitCurrentBranch(project.repo, "execute-task", "M001/S01/T01", { taskId: "S01/T01", taskTitle: "Fix parser" });
    assert.equal(git(project.repo, "log", "-1", "--format=%s"), "fix: Fix parser");
    assert.equal(existsSync(join(process.env.GSD_HOME!, "check-ran")), false);
  });
}
