import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Node can report a file with no tests as a single passing test named after the file.
export function assertTestRun(log, file, minimum) {
  if (!Number.isSafeInteger(minimum) || minimum < 1) throw new Error('Invalid minimum test count');
  const counts = new Map();
  for (const [, key, value] of log.matchAll(/^# (tests|pass|fail|cancelled|skipped|todo) (\d+)$/gm)) {
    if (counts.has(key)) throw new Error('Duplicate test run summary: ' + key);
    counts.set(key, Number(value));
  }
  if ((counts.get('tests') ?? 0) < minimum) {
    throw new Error('Incomplete test run for ' + file + ': minimum ' + minimum + ', got ' + (counts.get('tests') ?? 0));
  }
  const results = [...log.matchAll(/^ok \d+ - (.+)$/gm)];
  if (counts.get('pass') !== counts.get('tests') ||
      ['fail', 'cancelled', 'skipped', 'todo'].some(key => counts.get(key) !== 0) ||
      !results.some(([, name]) => resolve(name) !== resolve(file))) {
    throw new Error('Incomplete or unsuccessful test run for ' + file);
  }
}

if (import.meta.main) {
  const [log, file, minimum] = process.argv.slice(2);
  assertTestRun(readFileSync(log, 'utf8'), file, Number(minimum));
}
