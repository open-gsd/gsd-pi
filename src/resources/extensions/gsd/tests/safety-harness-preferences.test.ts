import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { clearGSDPreferencesCache, loadEffectiveGSDPreferences, validatePreferences } from "../preferences.ts";
import type { GSDPreferences } from "../preferences.ts";
import { resolveSafetyHarnessConfig } from "../safety/safety-harness.ts";

for (const value of [true, false, undefined]) {
  test(`project auto_rollback ${String(value)} survives loading and resolution`, (t) => {
    const root = mkdtempSync(join(tmpdir(), "gsd-safety-prefs-"));
    const old = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE, GSD_HOME: process.env.GSD_HOME };
    const home = join(root, "home");
    const project = join(root, "project");
    mkdirSync(home);
    mkdirSync(join(project, ".gsd"), { recursive: true });
    Object.assign(process.env, { HOME: home, USERPROFILE: home, GSD_HOME: join(home, ".gsd") });
    clearGSDPreferencesCache();
    t.after(() => {
      for (const [key, previous] of Object.entries(old)) {
        if (previous === undefined) delete process.env[key];
        else process.env[key] = previous;
      }
      clearGSDPreferencesCache();
      rmSync(root, { recursive: true, force: true });
    });

    const setting = value === undefined ? "" : `safety_harness:\n  auto_rollback: ${value}\n`;
    writeFileSync(join(project, ".gsd", "PREFERENCES.md"), `---\nskill_discovery: suggest\n${setting}---\n`);

    const loaded = loadEffectiveGSDPreferences(project);
    assert.ok(loaded);
    assert.equal(loaded.preferences.skill_discovery, "suggest");
    assert.equal(loaded.preferences.safety_harness?.auto_rollback, value);
    assert.equal(resolveSafetyHarnessConfig(loaded.preferences.safety_harness).auto_rollback, value ?? false);
  });
}

test("validation preserves the declared safety harness fields without populating defaults", () => {
  const safety_harness = {
    enabled: true,
    evidence_collection: false,
    file_change_validation: true,
    evidence_cross_reference: false,
    destructive_command_warnings: true,
    content_validation: false,
    checkpoints: true,
    auto_rollback: false,
    timeout_scale_cap: 4.5,
    file_change_allowlist: ["tracking/history/**"],
  };
  const result = validatePreferences({ safety_harness });
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.warnings, []);
  assert.deepEqual(result.preferences.safety_harness, safety_harness);
  assert.equal(validatePreferences({}).preferences.safety_harness, undefined);
  assert.deepEqual(validatePreferences({ safety_harness: { auto_rollback: false } }).preferences.safety_harness, { auto_rollback: false });
});

test("validation rejects malformed harness options without turning on rollback", () => {
  const result = validatePreferences({
    safety_harness: {
      auto_rollback: "true",
      checkpoints: true,
      enabled: null,
      timeout_scale_cap: Infinity,
      file_change_allowlist: ["*.log", 123],
      typo: true,
    },
  } as unknown as GSDPreferences);
  assert.deepEqual(result.preferences.safety_harness, { checkpoints: true });
  for (const key of ["auto_rollback", "enabled", "timeout_scale_cap", "file_change_allowlist"]) {
    assert.ok(result.errors.some((message) => message.includes(`safety_harness.${key}`)));
  }
  assert.ok(result.warnings.some((message) => message.includes("typo")));
  assert.equal(resolveSafetyHarnessConfig(result.preferences.safety_harness).auto_rollback, false);

  for (const invalid of [null, [], true, "true"]) {
    const malformed = validatePreferences({ safety_harness: invalid } as unknown as GSDPreferences);
    assert.equal(malformed.preferences.safety_harness, undefined);
    assert.ok(malformed.errors.some((message) => message.includes("safety_harness")));
  }
});
