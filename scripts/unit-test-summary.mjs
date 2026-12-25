import { after } from 'node:test';
import { isMainThread } from 'node:worker_threads';

// Only the shard supplies this pair. Consume it before tests forward execArgv
// to helpers whose stdout may be a protocol. Ignore workers and NODE_OPTIONS.
const index = process.execArgv.indexOf(import.meta.url);
if (isMainThread && index > 0 && process.execArgv[index - 1] === '--import') {
  process.execArgv.splice(index - 1, 2);
  // Standalone assertions also need a summary on normal completion.
  after(() => {});
}
