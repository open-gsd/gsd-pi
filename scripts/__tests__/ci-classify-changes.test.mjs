import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const classifier = fileURLToPath(new URL('../ci-classify-changes.sh', import.meta.url));
const gates = ['heavy-code', 'web', 'portability', 'windows-e2e', 'docker', 'native-attended'];

// Import two real commits without checking out names Windows cannot create.
function classify(t, before, after, env = {}) {
  const cwd = mkdtempSync(join(tmpdir(), 'classify-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd });
  const commit = (files) => [
    'commit refs/heads/main',
    'committer Test <test@example.invalid> 1700000000 +0000',
    'data 1', 'x',
    'deleteall',
    ...files.map(file => 'M 100644 :1 ' + JSON.stringify(file)),
    '',
  ].join('\n');
  execFileSync('git', ['-c', 'core.protectNTFS=false', 'fast-import', '--quiet'], {
    cwd, input: 'blob\nmark :1\ndata 1\nx\n' + commit(before) + commit(after),
  });
  const out = join(cwd, 'output');
  const stdout = execFileSync('bash', [classifier], {
    cwd, encoding: 'utf8',
    env: {
      ...process.env, GITHUB_OUTPUT: out, EVENT_NAME: 'pull_request',
      PR_BASE_SHA: 'HEAD~1', HEAD_SHA: 'HEAD', PUSH_BEFORE_SHA: '',
      GITHUB_EVENT_PULL_REQUEST_BASE_SHA: '', GITHUB_EVENT_BEFORE: '',
      CI_DIFF_REF: 'HEAD~1', ...env,
    },
  });
  const output = Object.fromEntries(readFileSync(out, 'utf8').trim().split('\n').map(line => line.split('=')));
  return { output, stdout };
}

function expectGates({ output }, enabled) {
  assert.deepEqual(output, Object.fromEntries(gates.map(gate => [gate + '-changed', String(enabled.includes(gate))])));
}

for (const [from, to, enabled] of [
  ['src/loader.ts', 'docs/loader.md', ['heavy-code', 'portability', 'windows-e2e']],
  ['native/lib.rs', 'web/lib.ts', ['heavy-code', 'web', 'portability', 'windows-e2e', 'native-attended']],
  ['docs/example.md', 'docker/"new file"', ['heavy-code', 'docker']],
  ['web/old name.ts', 'docs/new name.md', ['heavy-code', 'web']],
]) {
  test('rename ' + JSON.stringify(from) + ' to ' + to, t => {
    expectGates(classify(t, [from], [to]), enabled);
  });
}

test('deletion with a line break', t => {
  expectGates(classify(t, ['tests/e2e/docker/one\ntwo.sh'], []), ['heavy-code', 'windows-e2e', 'docker']);
});

test('a line break in a filename stays on one log line', t => {
  const { stdout } = classify(t, [], ['src/one\n::error::two.ts']);
  assert.match(stdout, /Changed: [^\r\n]*src\/one[^\r\n]*::error::two\.ts/);
});

for (const file of [
  'src/café.ts', 'src/with "quotes".ts', 'src/one\ntwo.ts', 'vscode-extension/src/main.ts',
  'pkg/package.json', 'build.mjs', 'docs/example.ts', '.gitattributes', '.gitignore', '.config/actionlint.yaml',
  'README.md', 'LICENSE', 'docs/dev/state-db-cutover-projection-contract.md',
  'docs/dev/what-is-pi/15-pi-packages-the-ecosystem.md',
  'src/resources/GSD-WORKFLOW.md', 'packages/pi-coding-agent/README.md',
]) {
  test('heavy checks for ' + JSON.stringify(file), t => {
    expectGates(classify(t, [], [file]), ['heavy-code']);
  });
}

for (const file of [
  'packages/pi-ai/src/api/anthropic-messages.ts',
  'packages/pi-coding-agent/src/utils/shell.ts',
  'packages/pi-tui/src/terminal.ts',
  'scripts/pi-overlay/packages/pi-coding-agent/src/core/tools/bash.ts',
  'scripts/pi-overlay/packages/pi-coding-agent/test/tools.test.ts',
]) {
  test('Pi engine change selects the Windows job for ' + file, t => {
    expectGates(classify(t, [], [file]), ['heavy-code', 'portability']);
  });
}

test('a model catalog refresh does not select the Windows job', t => {
  const data = ['models.generated.ts', 'providers/openai.models.ts', 'providers/data/openai.json']
    .flatMap(file => ['', 'scripts/pi-overlay/'].map(root => root + 'packages/pi-ai/src/' + file));
  expectGates(classify(t, [], data), ['heavy-code']);
  expectGates(classify(t, [], [...data, 'packages/pi-ai/src/index.ts']), ['heavy-code', 'portability']);
});

for (const file of ['packages/pi-ai/test/providers.test.ts', 'packages/pi-ai/catalog/generate.ts', 'packages/gsd-agent-core/src/sdk.ts', 'scripts/sync-pi-engine.cjs']) {
  test(file + ' does not select the Windows job', t => {
    expectGates(classify(t, [], [file]), ['heavy-code']);
  });
}

for (const file of ['pnpm-lock.yaml', 'pnpm-workspace.yaml', '.npmrc']) {
  test(file + ' selects the lockfile checks', t => {
    expectGates(classify(t, [], [file]), gates.filter(gate => gate !== 'native-attended'));
  });
}

for (const file of ['.dockerignore', '.npmignore']) {
  test(file + ' affects packaging', t => {
    expectGates(classify(t, [], [file]), ['heavy-code', 'docker']);
  });
}

for (const [label, env] of [
  ['missing PR base', { PR_BASE_SHA: '' }],
  ['unresolvable PR base', { PR_BASE_SHA: 'absent' }],
  ['unresolvable head', { HEAD_SHA: 'absent' }],
  ['missing push base', { EVENT_NAME: 'push' }],
  ['new branch push', { EVENT_NAME: 'push', PUSH_BEFORE_SHA: '0'.repeat(40) }],
  ['unresolvable queue base', { EVENT_NAME: 'merge_group', CI_DIFF_REF: 'absent' }],
]) {
  test(label + ' selects all checks', t => {
    expectGates(classify(t, ['README.md'], ['docs/page.md'], env), gates);
  });
}

for (const event of ['pull_request', 'push', 'merge_group']) {
  const env = { EVENT_NAME: event, PUSH_BEFORE_SHA: event === 'push' ? 'HEAD~1' : '' };
  test('empty diff selects all checks for ' + event, t => {
    expectGates(classify(t, ['README.md'], ['README.md'], env), gates);
  });
  test('documentation only skips heavy checks for ' + event, t => {
    expectGates(classify(t, ['docs/old.md'], ['docs/café "one"\ntwo.md', 'CONTRIBUTING.md'], env), []);
  });
}
