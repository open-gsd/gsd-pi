import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('e2e workers use separate homes and project directories', t => {
  const root = mkdtempSync(join(tmpdir(), 'e2e-workers-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  function worker() {
    return JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { buildE2eEnv, createTmpProject } from './tests/e2e/_shared/index.ts';
      const { HOME, USERPROFILE } = buildE2eEnv();
      console.log(JSON.stringify([HOME, USERPROFILE, createTmpProject({ git: false }).dir]));
    `], { env: { ...process.env, TEMP: root, TMP: root, TMPDIR: root, USERPROFILE: root } }));
  }
  const [home, profile, project] = worker();
  const [otherHome, otherProfile, otherProject] = worker();
  assert.equal(profile, home);
  assert.equal(otherProfile, otherHome);
  assert.equal(new Set([home, project, otherHome, otherProject]).size, 4);
  const { scripts } = JSON.parse(readFileSync('package.json', 'utf8'));
  assert.match(scripts['test:e2e'], /--test-concurrency=3 "tests\/e2e\/\*\.e2e\.test\.ts"/);
});
