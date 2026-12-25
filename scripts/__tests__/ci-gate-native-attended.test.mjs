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
};

// Exercise the real YAML bindings as well as the shell policy.
function runGate(changes = {}, overrides = {}) {
  const env = { ...process.env };
  for (const [key, expression] of Object.entries(gate.env)) {
    const [, job, flag] = expression.match(/^\$\{\{ needs\.([\w-]+)\.(?:result|outputs\.([\w-]+)) \}\}$/);
    env[key] = flag ? { ...flags, ...overrides }[flag] : { ...results, ...changes }[job];
  }
  const result = spawnSync('bash', ['-c', gate.run], { env, encoding: 'utf8' });
  assert.ifError(result.error);
  assert.ok([0, 1].includes(result.status), result.stderr);
  return result.status;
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
  assert.equal(runGate(skipped, { ...irrelevant, 'windows-e2e-changed': 'true' }), 1);
  assert.equal(runGate({ ...skipped, build: 'skipped', 'node22-smoke': 'skipped' },
    { ...irrelevant, 'heavy-code-changed': 'false' }), 0);
  for (const flag of Object.keys(flags)) {
    assert.equal(runGate({}, { [flag]: '' }), 1, flag);
    assert.equal(runGate(skipped, { ...irrelevant, [flag]: 'unknown' }), 1, flag);
  }
});
