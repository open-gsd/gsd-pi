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
  const commands = job.steps.filter(step => step.run?.startsWith('pnpm run test:coverage'));
  assert.deepEqual(commands.map(step => step.run), [
    'pnpm run test:coverage', 'pnpm run test:coverage:unit', 'pnpm run test:coverage:integration',
    'pnpm run test:coverage:packages', 'pnpm run test:coverage:merge',
  ]);
  for (const [index, step] of commands.entries()) {
    assert.equal(step.if, index === 0 ? "matrix.task == 'thresholds'" : "matrix.task == 'report'");
    assert.equal(step['continue-on-error'], undefined);
    assert.equal(step.env.GSD_NATIVE_PREFER_LOCAL, '1');
  }
  assert.equal(commands[3]['timeout-minutes'], 10);
  assert.equal(job.steps.at(-1).if, "matrix.task == 'report'");
  assert.equal(job.steps.at(-1).with['if-no-files-found'], 'error');
});
