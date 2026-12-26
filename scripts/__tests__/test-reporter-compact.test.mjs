import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import CompactReporter from '../test-reporter-compact.mjs';

test('compact output counts completed files and ranks wall times, excluding individual tests', async () => {
  const reporter = new CompactReporter();
  for (const [name, duration_ms] of [['a.js', 10], ['b.js', 20], ['nested', 99]]) {
    reporter.write({ type: 'test:complete', data: {
      name, nesting: 0, file: resolve(name === 'nested' ? 'a.js' : name), details: { duration_ms },
    } });
  }
  reporter.write({ type: 'test:pass', data: { skip: true } });
  reporter.write({ type: 'test:fail', data: { name: 'broken' } });
  reporter.end();
  let output = '';
  for await (const chunk of reporter) output += chunk;
  assert.match(output, /2 files[\s\S]*20 ms.*b\.js[\s\S]*10 ms.*a\.js/);
  assert.doesNotMatch(output, /nested/);
  assert.match(output, /broken/);
  assert.match(output, /0 passed, 1 failed, 1 skipped/);
});
