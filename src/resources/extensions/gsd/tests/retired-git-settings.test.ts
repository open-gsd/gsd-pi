// git.push_branches, git.pre_merge_check and git.commit_type have no effect. GSD says so, keeps saved values and stops offering them.

import assert from "node:assert/strict";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import type { ExtensionCommandContext } from "@gsd/pi-coding-agent";
import { handlePrefsWizard } from "../commands-prefs-wizard.ts";
import { formatConfigText } from "../config-overlay.ts";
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
  push_branches: "git.push_branches has no effect — GSD does not push the milestone branch after commits.",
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
    ["push_branches", "true", true],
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

for (const scope of ["global", "project"] as const) {
  test(`${scope} git.push_branches gives no message when it is off or empty`, async (t) => {
    const path = savePreferences(t, scope, "git:\n  push_branches: false");
    assert.deepEqual(startMessages(), []);
    await openAndSave(scope, ["Git"]);
    assert.deepEqual(parsePreferencesMarkdown(readFileSync(path, "utf8"))?.git, { push_branches: false });
    for (const empty of ["", " null", " ~"]) {
      writeFileSync(path, `---\ngit:\n  remote: upstream\n  push_branches:${empty}\n---\n`);
      clearGSDPreferencesCache();
      assert.deepEqual(startMessages(), []);
      assert.deepEqual(loadEffectiveGSDPreferences()?.preferences.git, { remote: "upstream" });
    }
  });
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
  assert.deepEqual(startMessages().filter((message) => /push_branches|pre_merge_check|commit_type/.test(message)), []);
  const names = Object.keys(parsePreferencesMarkdown(readFileSync(path, "utf8"))?.git ?? {});
  assert.ok(names.includes("auto_push"));
  assert.deepEqual(names.filter((name) => name in WARNINGS), []);
});

test("invalid values still give their errors", (t) => {
  savePreferences(t, "project", "git:\n  push_branches: sometimes\n  pre_merge_check: 5\n  commit_type: feature");
  const warnings = loadProjectGSDPreferences()?.warnings ?? [];
  assert.ok(warnings.includes("git.push_branches must be a boolean"));
  assert.ok(!warnings.includes(WARNINGS.push_branches));
  assert.ok(warnings.includes("git.pre_merge_check must be a boolean or a non-empty string command"));
  assert.ok(warnings.some((message) => message.startsWith("git.commit_type must be one of:")));
});

test("/gsd show-config does not list push_branches", (t) => {
  savePreferences(t, "project", "git:\n  auto_push: false\n  push_branches: true\n  remote: upstream");
  const text = formatConfigText();
  assert.match(text, /Auto push\s+false/);
  assert.match(text, /Remote\s+upstream/);
  assert.doesNotMatch(text, /^\s*Push branches\s/m);
});

for (const mode of ["solo", "team"] as const) {
  test(`${mode} mode does not set the retired settings`, (t) => {
    savePreferences(t, "project", `mode: ${mode}`);
    const effective = loadEffectiveGSDPreferences()?.preferences.git;
    assert.equal(effective?.auto_push, mode === "solo");
    assert.equal(effective?.isolation, "none");
    assert.deepEqual(Object.keys(effective!).filter((name) => name in WARNINGS), []);
  });

  test(`the wizard does not offer the retired settings in ${mode} mode`, async (t) => {
    const path = savePreferences(t, "project", "git:\n  remote: upstream");
    const { prompts, notices } = await openAndSave("project", ["Workflow Mode", "Git"], mode);
    assert.doesNotMatch(prompts, /push (milestone )?branches|pre-merge|commit type/i);
    assert.doesNotMatch(notices, /push_branches|pre_merge_check|commit_type/);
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

// These also pass before and after: push_branches never caused a push. The last case shows that the hook sees one.
for (const [name, settings, pushes] of [
  ["no settings", "", []],
  ["push_branches: false", "git:\n  push_branches: false", []],
  ["push_branches: true", "git:\n  push_branches: true", []],
  ["mode: team", "mode: team", []],
  ["push_branches: true and auto_push: true", "git:\n  push_branches: true\n  auto_push: true", ["refs/heads/main"]],
] as const) {
  test(`task commit, milestone merge and pushes are as before with ${name}`, async (t) => {
    const project = createMergeProject(t, "default", "closeout", ["fix.txt"]);
    const remote = mkdtempSync(join(tmpdir(), "gsd-retired-remote-"));
    t.after(() => rmSync(remote, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }));
    git(remote, "init", "--bare", "-b", "main");
    git(project.repo, "remote", "add", "origin", remote);
    git(project.repo, "push", "origin", "main");
    // Git runs this hook for every push, also from the worktree, and before the remote gets the commits.
    const hooks = join(project.repo, ".git", "hooks");
    const pushed = join(hooks, "pushed");
    mkdirSync(hooks, { recursive: true });
    writeFileSync(
      join(hooks, "pre-push"),
      '#!/bin/sh\nwhile read -r from sha to rest; do echo "$to" >> "$(dirname "$0")/pushed"; done\n',
      { mode: 0o755 },
    );
    mkdirSync(process.env.GSD_HOME!, { recursive: true });
    writeFileSync(getGlobalGSDPreferencesPath(), `---\n${settings}\n---\n`);
    clearGSDPreferencesCache();

    assert.equal(await project.merge(), null);
    assert.equal(git(project.repo, "log", "-1", "--format=%s", "main"), "feat: M001 Test Milestone");
    assert.deepEqual(project.committed(), ["app.ts"]);

    process.chdir(project.repo);
    git(project.repo, "checkout", "-b", "milestone/M002");
    write(project.repo, "fix.txt", "fixed\n");
    autoCommitCurrentBranch(project.repo, "execute-task", "M002/S01/T01", { taskId: "S01/T01", taskTitle: "Fix parser" });
    assert.equal(git(project.repo, "log", "-1", "--format=%s", "milestone/M002"), "fix: Fix parser");

    assert.deepEqual(existsSync(pushed) ? readFileSync(pushed, "utf8").trim().split("\n") : [], pushes);
    assert.equal(git(remote, "for-each-ref", "--format=%(refname)"), "refs/heads/main");
  });
}
