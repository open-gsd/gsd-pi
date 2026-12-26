// Project/App: gsd-pi
// File Purpose: Regression tests for workspace package test file selection.

import assert from 'node:assert/strict';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  hasCompleteTestSummary,
  runPackageScript,
  selectPackageTestFiles,
} = require('../run-package-tests.cjs');

const runnerPath = resolve('scripts/run-package-tests.cjs');
const reporterUrl = new URL('../test-reporter-compact.mjs', import.meta.url).href;

function makeTempDir(t) {
  const root = mkdtempSync(join(tmpdir(), 'gsd-run-package-tests-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function runPackageHarness(cwd, files, label, reporterOverride = '') {
  const harness = join(cwd, `harness-${Math.random().toString(16).slice(2)}.mjs`);
  writeFileSync(harness, `
    import { createRequire } from 'node:module';
    import CompactReporter from ${JSON.stringify(reporterUrl)};
    const require = createRequire(import.meta.url);
    const { runPackageTestFiles } = require(${JSON.stringify(runnerPath)});
    ${reporterOverride || 'const Reporter = CompactReporter;'}
    process.exitCode = await runPackageTestFiles(${JSON.stringify(files)}, ${JSON.stringify(label)}, {
      cwd: ${JSON.stringify(cwd)},
      concurrency: 1,
      Reporter,
    });
  `);
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  delete env.GITHUB_OUTPUT;
  const result = spawnSync(process.execPath, [harness], { cwd, env, encoding: 'utf8' });
  assert.ifError(result.error);
  return result;
}

function touch(filePath) {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, 'test("placeholder", () => {});\n', 'utf-8');
}

test('selectPackageTestFiles prefers compiled src tests over copied package dist tests', (t) => {
  const root = makeTempDir(t);
  const distTestPkg = join(root, 'dist-test-package');
  const pkgDist = join(root, 'package-dist');
  const srcTest = join(distTestPkg, 'src', 'workflow-tools.test.js');
  const copiedDistTest = join(distTestPkg, 'dist', 'workflow-tools.test.js');
  touch(srcTest);
  touch(copiedDistTest);

  assert.deepEqual(selectPackageTestFiles(distTestPkg, pkgDist), [srcTest]);
});

test('selectPackageTestFiles ignores compiled package test directory files', (t) => {
  const root = makeTempDir(t);
  const distTestPkg = join(root, 'dist-test-package');
  const pkgDist = join(root, 'package-dist');
  const packageTest = join(distTestPkg, 'test', 'overlay.test.js');
  const copiedDistTest = join(distTestPkg, 'dist', 'legacy.test.js');
  touch(packageTest);
  touch(copiedDistTest);

  assert.deepEqual(selectPackageTestFiles(distTestPkg, pkgDist), []);
});

test('selectPackageTestFiles ignores copied dist-test package dist when no source tests exist', (t) => {
  const root = makeTempDir(t);
  const distTestPkg = join(root, 'dist-test-package');
  const pkgDist = join(root, 'package-dist');
  const copiedDistTest = join(distTestPkg, 'dist', 'legacy.test.js');
  touch(copiedDistTest);

  assert.deepEqual(selectPackageTestFiles(distTestPkg, pkgDist), []);
});

test('selectPackageTestFiles falls back to package-local dist when test:compile has no package output', (t) => {
  const root = makeTempDir(t);
  const distTestPkg = join(root, 'missing-dist-test-package');
  const pkgDist = join(root, 'package-dist');
  const packageDistTest = join(pkgDist, 'package-script.test.js');
  touch(packageDistTest);

  assert.deepEqual(selectPackageTestFiles(distTestPkg, pkgDist), [packageDistTest]);
});

test('runPackageTestFiles passes normal runs without --test-force-exit and reports totals', (t) => {
  const root = makeTempDir(t);
  const a = join(root, 'a.test.mjs');
  const b = join(root, 'standalone.test.mjs');
  writeFileSync(a, `
    import assert from 'node:assert/strict';
    import { describe, it } from 'node:test';
    describe('suite', () => {
      it('does not inherit --test-force-exit', () => {
        assert.equal(process.execArgv.includes('--test-force-exit'), false);
      });
    });
  `);
  writeFileSync(b, "import assert from 'node:assert/strict'; assert.ok(true);\n");

  const result = runPackageHarness(root, [a, b], '@gsd/fixture');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /2 files\./);
  assert.match(result.stdout, /@gsd\/fixture: 2 tests, 1 suites, 2 passed, 0 failed, 0 cancelled, 0 skipped/);
});

test('runPackageTestFiles fails when a file calls process.exit(0) in its first test', (t) => {
  const root = makeTempDir(t);
  const early = join(root, 'early-exit.test.mjs');
  const sibling = join(root, 'sibling.test.mjs');
  writeFileSync(early, `
    import test from 'node:test';
    test('exits early', () => { process.exit(0); });
    test('hidden failure', () => { throw new Error('must not be hidden'); });
  `);
  writeFileSync(sibling, "import test from 'node:test'; test('ok', () => {});\n");

  const result = runPackageHarness(root, [early, sibling], '@gsd/fixture');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /@gsd\/fixture.*Missing test summary.*early-exit\.test\.mjs/);
});

test('runPackageTestFiles fails when a file exits before producing a summary', (t) => {
  const root = makeTempDir(t);
  const empty = join(root, 'missing-summary.test.mjs');
  writeFileSync(empty, 'process.exit(0);\n');

  const result = runPackageHarness(root, [empty], '@gsd/fixture');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /@gsd\/fixture.*Missing test summary.*missing-summary\.test\.mjs/);
});

test('runPackageTestFiles fails when output is cut off mid-stream (lost file or lost final summary)', (t) => {
  const root = makeTempDir(t);
  const a = join(root, 'a.test.mjs');
  const b = join(root, 'b.test.mjs');
  writeFileSync(a, "import test from 'node:test'; test('a', () => {});\n");
  writeFileSync(b, "import test from 'node:test'; test('b', () => {});\n");

  const lostFile = runPackageHarness(root, [a, b], '@gsd/fixture', `
    class Reporter extends CompactReporter {
      _transform(event, enc, cb) {
        if (event.type === 'test:complete' && event.data.name?.endsWith('b.test.mjs')) return cb();
        super._transform(event, enc, cb);
      }
    }
  `);
  assert.equal(lostFile.status, 1);
  assert.match(lostFile.stderr, /@gsd\/fixture result mismatch.*b\.test\.mjs/);

  const lostFinal = runPackageHarness(root, [a, b], '@gsd/fixture', `
    class Reporter extends CompactReporter {
      _transform(event, enc, cb) {
        if (event.type === 'test:summary' && !event.data.file) return cb();
        super._transform(event, enc, cb);
      }
    }
  `);
  assert.equal(lostFinal.status, 1);
  assert.match(lostFinal.stderr, /@gsd\/fixture: Missing final test summary/);
});

test('runPackageTestFiles fails on a real test failure', (t) => {
  const root = makeTempDir(t);
  const failing = join(root, 'real-fail.test.mjs');
  writeFileSync(failing, "import assert from 'node:assert/strict'; import test from 'node:test'; test('boom', () => { assert.equal(1, 2); });\n");

  const result = runPackageHarness(root, [failing], '@gsd/fixture');
  assert.equal(result.status, 1);
  assert.match(result.stdout, /boom/);
  assert.match(result.stdout, /@gsd\/fixture: 1 tests, 0 suites, 0 passed, 1 failed/);
});

test('runPackageScript rejects missing/truncated summaries and never turns non-zero exits into passes', (t) => {
  const root = makeTempDir(t);
  const complete = [
    '✔ ok (1ms)',
    'ℹ tests 2',
    'ℹ suites 0',
    'ℹ pass 2',
    'ℹ fail 0',
    'ℹ cancelled 0',
    'ℹ skipped 0',
    'ℹ todo 0',
    'ℹ duration_ms 12.5',
  ].join('\n');
  const cutMidLine = '✔ first (1ms)\n✔ second truncated without newli';
  const cutMidSummary = 'ℹ tests 2\nℹ pass 2\nℹ fail 0\n';

  assert.equal(hasCompleteTestSummary(complete), true);
  assert.equal(hasCompleteTestSummary(cutMidLine), false);
  assert.equal(hasCompleteTestSummary(cutMidSummary), false);
  assert.equal(hasCompleteTestSummary(''), false);

  const runScript = (body, exitCode = 0) => {
    const file = join(root, `script-${Math.random().toString(16).slice(2)}.cjs`);
    writeFileSync(file, `process.stdout.write(${JSON.stringify(body)}); process.exitCode = ${exitCode};\n`);
    let out = '';
    let err = '';
    const io = {
      stdout: { write: (s) => { out += s; } },
      stderr: { write: (s) => { err += s; } },
    };
    const status = runPackageScript('node', [file], root, '@gsd/native', 10_000, io);
    return { status, out, err };
  };

  assert.equal(runScript(complete, 0).status, 0);
  const truncated = runScript(cutMidLine, 0);
  assert.equal(truncated.status, 1);
  assert.match(truncated.err, /@gsd\/native: Missing or incomplete test summary/);

  const missing = runScript('', 0);
  assert.equal(missing.status, 1);
  assert.match(missing.err, /@gsd\/native: Missing or incomplete test summary/);

  assert.equal(runScript(cutMidSummary, 1).status, 1);
  assert.equal(runScript(complete, 1).status, 1);
  assert.equal(runScript(complete.replace('ℹ fail 0', 'ℹ fail 1'), 0).status, 1);
});
