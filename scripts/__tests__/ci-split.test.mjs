import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import YAML from 'yaml';

const { jobs } = YAML.parse(readFileSync('.github/workflows/ci.yml', 'utf8'));

test('always gate every upstream job and bind its result', () => {
  const gate = jobs['ci-gate'];
  assert.equal(gate.if, 'always()');
  assert.deepEqual(gate.needs.toSorted(), Object.keys(jobs).filter(id => id !== 'ci-gate').sort());
  const bindings = Object.values(gate.steps[0].env);
  for (const job of gate.needs) assert.ok(bindings.includes('${{ needs.' + job + '.result }}'), job);
});

test('matrix covers every shard once and keeps all siblings running', () => {
  const { strategy, steps } = jobs.unit;
  assert.equal(strategy['fail-fast'], false);
  const unit = steps.find(step => step.name === 'Run unit tests');
  const [, total] = unit.run.match(/^node scripts\/run-unit-shard\.mjs \$\{\{ matrix\.part \}\} (\d+)$/);
  assert.deepEqual(strategy.matrix.part, Array.from({ length: Number(total) }, (_, i) => i + 1));
  for (const part of strategy.matrix.part) {
    const key = 'part' + part;
    assert.equal(jobs.unit.outputs[key], '${{ steps.' + unit.id + '.outputs.' + key + ' }}');
    assert.equal(jobs['ci-gate'].steps[0].env[key.toUpperCase()], '${{ needs.unit.outputs.' + key + ' }}');
  }
  assert.equal(steps.find(step => step.name === 'Run performance baseline gate').if, 'matrix.part == 1');
});

for (const id of ['build', 'unit', 'integration', 'package-e2e']) {
  test(id + ' installs with scripts and uses apt only on failure', () => {
    const restore = './.github/actions/restore-ci-build-artifacts';
    const steps = id === 'build' ? jobs.build.steps :
      YAML.parse(readFileSync(restore + '/action.yml', 'utf8')).runs.steps;
    const install = steps.findIndex(step => step.id === 'install');
    assert.ok(install >= 0, id);
    assert.equal(steps[install].run, 'pnpm install --frozen-lockfile');
    assert.equal(steps[install]['continue-on-error'], true);
    const [apt, fallback] = steps.slice(install + 1);
    assert.equal(apt.uses, './.github/actions/setup-linux-native-build-deps');
    const condition = id === 'build' ? '' : "inputs.linux-tests == 'true' && ";
    assert.equal(apt.if, condition + "steps.install.outcome == 'failure'");
    assert.equal(fallback.if, apt.if);
    assert.equal(fallback.run, steps[install].run);
    assert.deepEqual(fallback.env, steps[install].env);
    assert.equal(fallback['continue-on-error'], undefined);
    if (id !== 'build') {
      assert.deepEqual(jobs[id].needs, ['fast-gates', 'build']);
      assert.equal(jobs[id].steps.find(step => step.uses === restore).with['linux-tests'], 'true');
    }
  });
}

test('portable archive carries both themes and Linux checks all required outputs', t => {
  const cwd = mkdtempSync(join(tmpdir(), 'ci-restore-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const pack = 'scripts/ci-pack-build-artifacts.sh';
  const unpack = 'scripts/ci-unpack-build-artifacts.sh';
  const server = 'dist/web/standalone/server.js';
  const themes = ['pkg/dist/theme/dark.json', 'pkg/dist/theme/light.json'];
  for (const dir of ['scripts', 'pkg/dist/theme', 'dist/web/standalone', 'native/addon', 'packages/example/dist']) {
    mkdirSync(join(cwd, dir), { recursive: true });
  }
  for (const script of [pack, unpack]) {
    writeFileSync(join(cwd, script), readFileSync(script, 'utf8').replace(/\r\n/g, '\n'));
  }
  const run = (command, restore = false) => {
    const result = spawnSync('bash', ['-c', command], {
      cwd, encoding: 'utf8', env: { ...process.env, RESTORE_WEB: String(restore) },
    });
    assert.ifError(result.error);
    return result;
  };
  const files = ['dist/loader.js', 'native/addon/test.node', 'packages/example/dist/index.js', server, ...themes];
  for (const file of files) writeFileSync(join(cwd, file), 'fixture');
  const entry = join(cwd, 'packages/example/dist/index.js');
  const oldBuild = new Date('2000-01-01T00:00:00Z');
  utimesSync(entry, oldBuild, oldBuild);
  const packed = run('bash ' + pack);
  assert.equal(packed.status, 0, packed.stderr);
  for (const file of files) rmSync(join(cwd, file));
  assert.equal(run('bash ' + unpack).status, 0);
  assert.ok(statSync(entry).mtime > oldBuild, 'restoring the build should refresh package timestamps');
  for (const file of themes) assert.equal(readFileSync(join(cwd, file), 'utf8'), 'fixture');
  assert.throws(() => readFileSync(join(cwd, server)), { code: 'ENOENT' });
  assert.equal(run('bash ' + unpack, true).status, 0);
  for (const file of files) assert.equal(readFileSync(join(cwd, file), 'utf8'), 'fixture');
  for (const file of themes) {
    rmSync(join(cwd, file));
    assert.equal(run('tar czf ci-build-artifacts.tar.gz dist/loader.js native/addon pkg/dist').status, 0);
    const missingTheme = run('bash ' + unpack, true);
    assert.equal(missingTheme.status, 1);
    assert.ok(missingTheme.stdout.includes(file), missingTheme.stdout);
    writeFileSync(join(cwd, file), 'fixture');
  }
  rmSync(join(cwd, 'native/addon/test.node'));
  assert.equal(run('tar czf ci-build-artifacts.tar.gz dist/loader.js pkg/dist').status, 0);
  const noAddon = run('bash ' + unpack, true);
  assert.equal(noAddon.status, 1);
  assert.match(noAddon.stdout, /addon missing/);
  rmSync(join(cwd, server));
  assert.equal(run('tar czf ci-web.tar.gz dist/web').status, 0);
  const missing = run('bash ' + unpack, true);
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /server\.js missing/);
});

test('native package tests use the build toolchain and cache for portability changes', () => {
  const steps = jobs['package-e2e'].steps;
  const packages = steps.findIndex(step => step.run === 'pnpm run test:packages:compiled');
  const condition = "needs.fast-gates.outputs.portability-changed == 'true'";
  assert.equal(steps[packages].env.GSD_SKIP_NATIVE_PACKAGE_TESTS, "${{ " + condition + " && '0' || '1' }}");
  let previous = -1;
  for (const action of ['dtolnay/rust-toolchain@', 'Swatinem/rust-cache@']) {
    const build = jobs.build.steps.find(step => step.uses?.startsWith(action));
    const index = steps.findIndex(step => step.uses === build.uses);
    assert.ok(previous < index && index < packages, action);
    assert.equal(steps[index].if, condition);
    assert.deepEqual(steps[index].with, build.with);
    previous = index;
  }
});

test('unit, integration and daemon commands are required steps', () => {
  for (const [job, command] of [
    ['unit', 'node scripts/run-unit-shard.mjs ${{ matrix.part }} 3'],
    ['integration', 'pnpm run test:integration'],
    ['package-e2e', 'pnpm run test:daemon'],
  ]) {
    const step = jobs[job].steps.find(step => step.run === command);
    assert.ok(step, command);
    assert.equal(step['continue-on-error'], undefined, command);
    assert.equal(step.if, undefined, command);
  }
});

test('both build archives remain available for three days', () => {
  for (const name of ['ci-build-artifacts', 'ci-web']) {
    const upload = jobs.build.steps.find(step => step.with?.name === name);
    assert.equal(upload.with['retention-days'], 3, name);
  }
});
