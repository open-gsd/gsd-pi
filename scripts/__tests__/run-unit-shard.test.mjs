import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { parseCommand, shardFiles } from '../run-unit-shard.mjs';
import { checkResults } from '../test-reporter-compact.mjs';

const files = ['a.js', 'b.js', 'c.js', 'd.js', 'e.js'];
const matches = pattern => pattern === '*.js' ? [...files].reverse() : [];

test('three sorted interleaved shards partition the complete list exactly once', () => {
  const parts = [1, 2, 3].map(i => shardFiles(['*.js'], i, 3, matches));
  assert.deepEqual(parts, [['a.js', 'd.js'], ['b.js', 'e.js'], ['c.js']]);
  assert.deepEqual(parts.flat().sort(), files);
});

test('empty patterns, overlapping patterns and empty parts fail closed', () => {
  assert.throws(() => shardFiles(['*.js', '*.mjs'], 1, 3, matches), /No files/);
  assert.throws(() => shardFiles(['*.js', '*.js'], 1, 3, matches), /Duplicate/);
  assert.throws(() => shardFiles(['*.js'], 6, 6, matches), /Empty/);
});

test('missing, duplicate and unexpected file results fail even with equal totals', () => {
  checkResults(files, [...files].reverse());
  assert.throws(() => checkResults(files, files.slice(1)), /a.js/);
  assert.throws(() => checkResults(files, [...files.slice(1), 'b.js']), /b.js/);
  assert.throws(() => checkResults(files, [...files, 'extra.js']), /extra.js/);
});

test('use all package patterns and preserve the Node arguments', () => {
  const script = JSON.parse(readFileSync('package.json', 'utf8')).scripts['test:unit:compiled'];
  const { args, patterns } = parseCommand(script);
  assert.equal(['node', ...args, ...patterns.map(p => JSON.stringify(p))].join(' '), script);
  assert.throws(() => parseCommand(script + ' extra.js'), /Unsupported/);
});
