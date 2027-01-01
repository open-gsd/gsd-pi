import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import YAML from 'yaml';

test('coverage thresholds and report run independently with the complete package gate', () => {
  const workflow = YAML.parse(readFileSync('.github/workflows/coverage-report.yml', 'utf8'));
  const job = workflow.jobs['coverage-report'];
  assert.equal(job.strategy['fail-fast'], false);
  assert.deepEqual(job.strategy.matrix.task, ['thresholds', 'report']);
  assert.equal(job['timeout-minutes'], 90);
  const webHost = 'pnpm run build:web-host';
  const commands = job.steps.filter(step => step.run === webHost || step.run?.startsWith('pnpm run test:coverage'));
  assert.deepEqual(commands.map(step => step.run), [
    'pnpm run test:coverage', 'pnpm run test:coverage:unit', webHost, 'pnpm run test:coverage:integration',
    'pnpm run test:coverage:packages', 'pnpm run test:coverage:merge',
  ]);
  for (const [index, step] of commands.entries()) {
    assert.equal(step.if, index === 0 ? "matrix.task == 'thresholds'" : "matrix.task == 'report'");
    assert.equal(step['continue-on-error'], undefined);
    if (step.run !== webHost) assert.equal(step.env.GSD_NATIVE_PREFER_LOCAL, '1');
  }
  assert.equal(commands[4]['timeout-minutes'], 10);
  assert.equal(job.steps.at(-1).if, "matrix.task == 'report'");
  assert.equal(job.steps.at(-1).with['if-no-files-found'], 'error');
});

test('local full suites stage the web host directly before integration', () => {
  const { scripts } = JSON.parse(readFileSync('package.json', 'utf8'));
  for (const [name, integration] of [
    ['test', 'pnpm run test:integration'],
    ['test:coverage:full', 'pnpm run test:coverage:integration'],
  ]) {
    const steps = scripts[name].split(' && ');
    assert.equal(steps[steps.indexOf(integration) - 1], 'node scripts/build-web-if-stale.cjs', name);
  }
});
