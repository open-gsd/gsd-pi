import { basename, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { run } from 'node:test';
import { pathToFileURL } from 'node:url';
import { globSync, readFileSync } from 'node:fs';

// Longest files observed in CI run 51840346342. These are scheduling hints only.
const priority = [
  'legacy-import-live-restore-fault.test.js',
  'stream-adapter.test.js',
  'workflow-authority-baseline.test.js',
  'legacy-import-application-fault.test.js',
  'workflow-authority-faults.test.js',
  'semantic-shadow-capstone.test.js',
];
function rank(file) {
  const index = priority.indexOf(basename(file));
  return index < 0 ? priority.length : index;
}

export function shardFiles(patterns, part, total, match = globSync) {
  if (!Number.isSafeInteger(part) || !Number.isSafeInteger(total) || part < 1 || part > total) {
    throw new Error('Expected a 1-based shard number and total');
  }
  const files = new Set();
  for (const pattern of patterns) {
    const matches = match(pattern);
    if (!matches.length) throw new Error('No files for ' + pattern);
    for (const file of matches) {
      if (files.has(file)) throw new Error('Duplicate file: ' + file);
      files.add(file);
    }
  }
  const selected = [...files].sort().filter((_, index) => index % total === part - 1);
  if (!selected.length) throw new Error('Empty unit shard');
  // Sort only after assigning parts. Unknown files keep their original order.
  return selected.sort((a, b) => rank(a) - rank(b));
}

// Keep the same loader, isolation, reporter and file set as the local command.
// Reject unfamiliar syntax instead of quietly dropping flags or patterns.
export function parseCommand(script) {
  const match = script.match(/^node ((?:[\w./=-]+ )*--test)((?: "[\w./*-]+")+)$/);
  if (!match) throw new Error('Unsupported test:unit:compiled command');
  const args = match[1].split(' ');
  if (!args.includes('--test-reporter=./scripts/test-reporter-compact.mjs') ||
      !args.includes('--experimental-test-isolation=process')) {
    throw new Error('Unit sharding requires the compact reporter and process isolation');
  }
  return { args, patterns: match[2].trim().split(' ').map(value => JSON.parse(value)) };
}

export async function runTestFiles(files, options = {}) {
  const {
    cwd = process.cwd(),
    label = 'Unit',
    part,
    execArgv = [],
    concurrency = true,
    timeout,
    output = process.stdout,
    Reporter,
  } = options;
  const ReporterClass = Reporter ?? (await import(new URL('./test-reporter-compact.mjs', import.meta.url))).default;
  const hook = new URL('./unit-test-summary.mjs', import.meta.url).href;
  const resolved = files.map(file => resolve(cwd, file));
  const stream = run({
    files: resolved,
    isolation: 'process',
    concurrency,
    ...(timeout !== undefined ? { timeout } : {}),
    execArgv: ['--import', hook, ...execArgv],
  });
  let summary = null;
  stream.on('test:summary', data => {
    if (!data.file) summary = data;
  });
  await pipeline(stream, new ReporterClass({ files: resolved, part, label, cwd }), output, { end: false });
  if (!summary) throw new Error(`${label}: Missing final test summary`);
  return { ok: Boolean(summary.success), summary };
}

if (import.meta.main) {
  const { scripts } = JSON.parse(readFileSync('package.json', 'utf8'));
  const { args, patterns } = parseCommand(scripts['test:unit:compiled']);
  const [part, total] = process.argv.slice(2).map(Number);
  const files = shardFiles(patterns, part, total);
  console.log('Unit shard %d/%d: %d files', part, total, files.length);
  // The CLI re-sorts explicit filenames. run() honors the supplied order.
  const execArgv = [];
  let concurrency = true; // Node's default parallelism for isolated test files.
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--import') execArgv.push(arg, args[++i]);
    else if (/^--test-concurrency=[1-9]\d*$/.test(arg)) concurrency = Number(arg.split('=')[1]);
    else if (!['--test', '--experimental-test-isolation=process',
      '--test-reporter=./scripts/test-reporter-compact.mjs'].includes(arg)) {
      throw new Error('Unsupported unit option: ' + arg);
    }
  }
  const { default: Reporter } = await import(pathToFileURL(resolve('scripts/test-reporter-compact.mjs')));
  const { ok } = await runTestFiles(files, { part, execArgv, concurrency, Reporter });
  process.exitCode = ok ? 0 : 1;
}
