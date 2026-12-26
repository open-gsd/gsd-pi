import assert from 'node:assert/strict';
import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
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

test('real shard propagates test failure and rejects a lost file completion', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'unit-shard-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, 'scripts'));
  const command = 'node --experimental-test-isolation=process --test-concurrency=1 ' +
    '--test-reporter=./scripts/test-reporter-compact.mjs --test "*.test.mjs"';
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ scripts: { 'test:unit:compiled': command } }));
  const reporter = new URL('../test-reporter-compact.mjs', import.meta.url);
  // Drop only the parent's completion event for one file, after both tests ran.
  writeFileSync(join(cwd, 'scripts/test-reporter-compact.mjs'), `
    import Reporter from ${JSON.stringify(reporter.href)};
    export default class extends Reporter {
      _transform(event, encoding, done) {
        if (process.env.SCENARIO === 'lost' && event.type === 'test:complete' &&
            event.data.name.endsWith('b.test.mjs')) return done();
        super._transform(event, encoding, done);
      }
    }
  `);
  writeFileSync(join(cwd, 'a.test.mjs'), "import test from 'node:test'; test('a', () => {});");
  writeFileSync(join(cwd, 'b.test.mjs'), `
    import test from 'node:test';
    if (process.env.SCENARIO === 'early') process.exit(0);
    test('b', () => {
      if (process.env.SCENARIO === 'fail') throw Error('fixture failure');
      if (process.env.SCENARIO === 'partial') process.exit(0);
    });
  `);
  function run(scenario) {
    const env = { ...process.env, SCENARIO: scenario };
    delete env.NODE_TEST_CONTEXT;
    delete env.GITHUB_OUTPUT;
    const result = spawnSync(process.execPath, [resolve('scripts/run-unit-shard.mjs'), '1', '1'],
      { cwd, env, encoding: 'utf8' });
    assert.ifError(result.error);
    return result;
  }
  const good = run('pass');
  assert.equal(good.status, 0, good.stderr);
  assert.match(good.stdout, /2 passed, 0 failed/);
  // Both helpers forward all Node arguments and expect exactly one JSON value.
  writeFileSync(join(cwd, 'leaf.mjs'), 'console.log(JSON.stringify({ ok: true }));');
  const readChild = `
    import { execFileSync } from 'node:child_process';
    function read(file, env = process.env) {
      return JSON.parse(execFileSync(process.execPath, [...process.execArgv, file], { env }));
    }
  `;
  writeFileSync(join(cwd, 'child.mjs'), readChild + "console.log(JSON.stringify(read('leaf.mjs')));");
  const hook = new URL('../unit-test-summary.mjs', import.meta.url);
  writeFileSync(join(cwd, 'a.test.mjs'), readChild + `
    import test from 'node:test';
    import assert from 'node:assert/strict';
    test('helper stdout', () => {
      assert.deepEqual(read('child.mjs'), { ok: true });
      assert.deepEqual(read('child.mjs', { ...process.env, NODE_OPTIONS: '--import=${hook.href}' }), { ok: true });
    });
  `);
  const helpers = run('helpers');
  assert.equal(helpers.status, 0, helpers.stdout + helpers.stderr);
  writeFileSync(join(cwd, 'a.test.mjs'), "import test from 'node:test'; test('a', () => {});");
  const failed = run('fail');
  assert.match(failed.stdout, /fixture failure/);
  assert.equal(failed.status, 1);
  for (const scenario of ['early', 'partial']) {
    const interrupted = run(scenario);
    assert.equal(interrupted.status, 1, scenario);
    assert.match(interrupted.stderr, /Missing test summary.*b\.test\.mjs/);
  }
  writeFileSync(join(cwd, 'a.test.mjs'), "import assert from 'node:assert/strict'; assert.ok(true);");
  const standalone = run('pass');
  assert.equal(standalone.status, 0, standalone.stderr);
  assert.match(standalone.stdout, /2 passed, 0 failed/);
  const lost = run('lost');
  assert.equal(lost.status, 1);
  assert.match(lost.stderr, /Unit result mismatch.*b\.test\.mjs/);
});

test('a slow file starts before an unknown file without changing its part', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'unit-order-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, 'scripts'));
  const reporter = new URL('../test-reporter-compact.mjs', import.meta.url);
  writeFileSync(join(cwd, 'scripts/test-reporter-compact.mjs'),
    'export { default } from ' + JSON.stringify(reporter.href));
  writeFileSync(join(cwd, 'hook.mjs'), "process.env.LOADED = 'yes';");
  const command = 'node --import ./hook.mjs --experimental-test-isolation=process --test-concurrency=1 ' +
    '--test-reporter=./scripts/test-reporter-compact.mjs --test "*.test.js"';
  writeFileSync(join(cwd, 'package.json'), JSON.stringify({ scripts: { 'test:unit:compiled': command } }));
  const slow = 'legacy-import-live-restore-fault.test.js';
  for (const file of ['a.test.js', 'b.test.js', slow]) {
    writeFileSync(join(cwd, file), `
      require('node:test')('record', () => {
        require('node:assert/strict').equal(process.env.LOADED, 'yes');
        require('node:fs').appendFileSync('order', '${file} ');
      });
    `);
  }
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  delete env.GITHUB_OUTPUT;
  const result = spawnSync(process.execPath, [resolve('scripts/run-unit-shard.mjs'), '1', '2'],
    { cwd, env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(join(cwd, 'order'), 'utf8'), slow + ' a.test.js ');
});
