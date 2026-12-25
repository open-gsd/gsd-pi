import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertTestRun } from '../assert-test-run.mjs';

const log = (status = 'pass', name = 'real assertion') => [
  'TAP version 13', 'ok 1 - ' + name,
  '# tests 1', '# suites 0', ...['pass', 'fail', 'cancelled', 'skipped', 'todo'].map(
    key => '# ' + key + ' ' + Number(status === key)),
].join('\n');

test('accept exactly one complete TAP summary with real passing tests', () => {
  assertTestRun(log(), 'empty.test.ts');
  for (const invalid of ['', log() + '\n' + log(), log().replace('# tests 1', '# tests 0'),
    log('pass', 'empty.test.ts'), log('pass', './empty.test.ts'), log().replace('# skipped 0', ''),
    ...['fail', 'skipped', 'cancelled', 'todo'].map(status => log(status))]) {
    assert.throws(() => assertTestRun(invalid, 'empty.test.ts'), /test run/i);
  }
});
