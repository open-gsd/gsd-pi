// Regression for the native-attended gate. The gate must be fail-closed:
// a native result of 'skipped' passes ONLY when the classifier said the change
// is not native-relevant; a relevant change must produce 'success'.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import YAML from 'yaml';

const { jobs } = YAML.parse(readFileSync('.github/workflows/ci.yml', 'utf8'));
const gate = jobs['ci-gate'].steps.find(step => step.name === 'Assert no upstream job failed or was cancelled');
const results = Object.fromEntries(jobs['ci-gate'].needs.map(job => [job, 'success']));
const flags = {
  'heavy-code-changed': 'true',
  'portability-changed': 'true',
  'windows-e2e-changed': 'false',
  'native-attended-changed': 'true',
  'docker-changed': 'false',
  'web-changed': 'false',
};

// Exercise the real YAML bindings as well as the shell policy.
function executeGate(changes = {}, overrides = {}, counts = {}) {
  const parts = { part1: '6306,25', part2: '6306,25', part3: '6306,26', ...counts };
  const env = { ...process.env };
  for (const [key, expression] of Object.entries(gate.env)) {
    const [, job, flag] = expression.match(/^\$\{\{ needs\.([\w-]+)\.(?:result|outputs\.([\w-]+)) \}\}$/);
    if (job === 'unit' && flag) {
      env[key] = parts[flag];
      continue;
    }
    env[key] = flag ? { ...flags, ...overrides }[flag] : { ...results, ...changes }[job];
  }
  const result = spawnSync('bash', ['-c', gate.run], { env, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.ok([0, 1].includes(result.status), result.stderr);
  return result;
}

function runGate(...args) {
  return executeGate(...args).status;
}

for (const job of Object.keys(results)) {
  test('required ' + job + ' must succeed', () => {
    for (const result of ['failure', 'cancelled', 'skipped', '', 'unexpected']) {
      assert.equal(runGate({ [job]: result }), 1, job + '=' + result);
    }
  });
}

test('only explicit classifier decisions permit skips', () => {
  assert.equal(runGate(), 0);
  const irrelevant = { 'native-attended-changed': 'false', 'portability-changed': 'false' };
  const skipped = { 'native-attended': 'skipped', 'windows-portability': 'skipped' };
  assert.equal(runGate(skipped, irrelevant), 0);
  assert.equal(runGate(skipped, { ...irrelevant, 'native-attended-changed': '' }), 1);
  assert.equal(runGate(skipped, { ...irrelevant, 'windows-e2e-changed': 'true' }), 1);
  assert.equal(runGate({ ...skipped, build: 'skipped', unit: 'skipped', integration: 'skipped',
    'package-e2e': 'skipped', 'external-cli-provider': 'skipped', 'node22-smoke': 'skipped' },
    { ...irrelevant, 'heavy-code-changed': 'false' }), 0);
  for (const flag of Object.keys(flags)) {
    assert.equal(runGate({}, { [flag]: '' }), 1, flag);
    assert.equal(runGate(skipped, { ...irrelevant, [flag]: 'unknown' }), 1, flag);
  }
});

test('a green matrix cannot hide a missing or invalid part', () => {
  for (const part of ['part1', 'part2', 'part3']) {
    assert.equal(runGate({}, {}, { [part]: '' }), 1);
    assert.equal(runGate({}, {}, { [part]: 'invalid' }), 1);
    assert.equal(runGate({}, {}, { [part]: '0,0' }), 1);
  }
});

test('report the combined unit counts and warn above the reference skip count', () => {
  assert.doesNotMatch(executeGate().stdout, /::warning/);
  const increased = executeGate({}, {}, { part3: '6305,27' });
  assert.match(increased.stdout, /Unit total: 18917 passed, 77 skipped/);
  assert.match(increased.stdout, /::warning::Unit skips increased from 76 to 77/);
});

test('every positive path classifier requires a heavy build', () => {
  const light = Object.fromEntries(Object.keys(flags).map(key => [key, 'false']));
  const skipped = Object.fromEntries(['build', 'unit', 'integration', 'package-e2e', 'external-cli-provider',
    'windows-portability', 'node22-smoke', 'native-attended'].map(job => [job, 'skipped']));
  assert.equal(runGate(skipped, light), 0);
  for (const flag of Object.keys(flags)) {
    if (flag === 'heavy-code-changed') continue;
    const contradictory = { ...light, [flag]: 'true' };
    assert.equal(runGate(skipped, contradictory), 1, flag);
    assert.equal(runGate({}, contradictory), 1, flag);
  }
});

test('Windows smoke alone requires a successful Windows job', () => {
  const flags = { 'portability-changed': 'false', 'windows-e2e-changed': 'true' };
  const result = executeGate({}, flags);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /windows-portability=success required=true/);
  assert.equal(runGate({ 'windows-portability': 'skipped' }, flags), 1);
});
