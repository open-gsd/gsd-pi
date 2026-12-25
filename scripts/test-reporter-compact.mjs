/**
 * Compact test reporter: silent on pass, prints failures + final summary.
 * Usage: --test-reporter=./scripts/test-reporter-compact.mjs
 */
import { appendFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { Transform } from 'node:stream';

export function checkResults(expected, reported) {
  const missing = new Set(expected);
  const unexpected = reported.filter(file => !missing.delete(file));
  if (missing.size || unexpected.length) {
    throw new Error('Unit result mismatch. Missing: ' + [...missing].join(', ') +
      '. Unexpected or repeated: ' + unexpected.join(', '));
  }
}

export default class CompactReporter extends Transform {
  #files = [];
  #summaries = new Set();
  #pass = 0;
  #fail = 0;
  #skip = 0;
  #failures = [];

  #shard;

  constructor(shard) {
    super({ objectMode: true });
    this.#shard = shard;
  }

  _transform(event, _enc, cb) {
    switch (event.type) {
      case 'test:summary':
        if (event.data.file) this.#summaries.add(relative(process.cwd(), event.data.file));
        break;
      case 'test:complete': {
        // The parent runner measures the whole file, including process startup.
        const { file, name, nesting, details, entryFile } = event.data;
        if (!entryFile && nesting === 0 && file && resolve(name) === file) {
          this.#files.push({ file: relative(process.cwd(), file), ms: details.duration_ms });
        }
        break;
      }
      case 'test:pass':
        if (!event.data.skip) this.#pass++;
        else this.#skip++;
        break;
      case 'test:fail': {
        this.#fail++;
        const { name, details } = event.data;
        const err = details?.error;
        const msg = err?.message ?? String(err ?? 'unknown');
        const loc = err?.cause?.stack?.split('\n')[1]?.trim() ?? '';
        this.#failures.push(`  ✖ ${name}\n    ${msg}${loc ? `\n    ${loc}` : ''}`);
        break;
      }
    }
    cb();
  }

  _flush(cb) {
    if (this.#failures.length) {
      this.push(`\n✖ failing tests:\n${this.#failures.join('\n\n')}\n`);
    }
    this.push(`\n${this.#files.length} files. Slowest files:\n`);
    for (const { file, ms } of this.#files.sort((a, b) => b.ms - a.ms).slice(0, 10)) {
      this.push(`  ${Math.round(ms)} ms  ${file}\n`);
    }
    const status = this.#fail === 0 ? '✔' : '✖';
    this.push(`\n${status} ${this.#pass} passed, ${this.#fail} failed, ${this.#skip} skipped\n`);
    if (this.#shard) {
      const { files, part } = this.#shard;
      checkResults(files, this.#files.map(({ file }) => file));
      // A child that calls process.exit(0) still gets a successful file
      // completion from the parent, but never finishes its own test run.
      const missing = files.filter(file => !this.#summaries.has(file));
      if (missing.length) return cb(new Error('Missing test summary: ' + missing.join(', ')));
      if (process.env.GITHUB_OUTPUT) {
        appendFileSync(process.env.GITHUB_OUTPUT, 'part' + part + '=' + this.#pass + ',' + this.#skip + '\n');
      }
    }
    cb();
  }
}
