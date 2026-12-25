import assert from 'node:assert/strict';
import test from 'node:test';

test('draft CI trial requires a second attempt', () => {
  assert.equal(process.env.GITHUB_RUN_ATTEMPT, '2', 'intentional draft failure on first attempt');
});
