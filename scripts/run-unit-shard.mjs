import { spawnSync } from 'node:child_process';
import { globSync, readFileSync } from 'node:fs';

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
  return selected;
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

if (import.meta.main) {
  const { scripts } = JSON.parse(readFileSync('package.json', 'utf8'));
  const { args, patterns } = parseCommand(scripts['test:unit:compiled']);
  const [part, total] = process.argv.slice(2).map(Number);
  const files = shardFiles(patterns, part, total);
  console.log('Unit shard %d/%d: %d files', part, total, files.length);
  const result = spawnSync(process.execPath, [...args, ...files], {
    stdio: 'inherit',
    env: { ...process.env, GSD_UNIT_PART: String(part) },
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
