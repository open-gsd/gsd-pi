import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assertTestRun } from '../assert-test-run.mjs';

const log = (status = 'pass', name = 'real assertion') => [
  'TAP version 13', 'ok 1 - ' + name,
  '# tests 1', '# suites 0', ...['pass', 'fail', 'cancelled', 'skipped', 'todo'].map(
    key => '# ' + key + ' ' + Number(status === key)),
].join('\n');

test('accept exactly one complete TAP summary with real passing tests', () => {
  assertTestRun(log(), 'empty.test.ts', 1);
  for (const invalid of ['', log() + '\n' + log(), log().replace('# tests 1', '# tests 0'),
    log('pass', 'empty.test.ts'), log('pass', './empty.test.ts'), log().replace('# skipped 0', ''),
    ...['fail', 'skipped', 'cancelled', 'todo'].map(status => log(status))]) {
    assert.throws(() => assertTestRun(invalid, 'empty.test.ts', 1), /test run/i);
  }
});

test('native steps reject partial runs even when every remaining test passes', () => {
  for (const minimum of [11, 50]) {
    const summary = n => log().replace('# tests 1', '# tests ' + n).replace('# pass 1', '# pass ' + n);
    assertTestRun(summary(minimum), 'suite.ts', minimum);
    assertTestRun(summary(minimum + 1), 'suite.ts', minimum);
    assert.throws(() => assertTestRun(summary(minimum - 1), 'suite.ts', minimum), /minimum/i);
  }
  for (const invalid of [undefined, NaN, 0, -1, 1.5]) {
    assert.throws(() => assertTestRun(log(), 'suite.ts', invalid), /minimum/i);
  }
});
