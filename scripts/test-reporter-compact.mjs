/**
 * Compact test reporter: silent on pass, prints failures + final summary.
 * Usage: --test-reporter=./scripts/test-reporter-compact.mjs
 */
import { appendFileSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { Transform } from 'node:stream';

export function checkResults(expected, reported, label = 'Unit') {
  const missing = new Set(expected);
  const unexpected = reported.filter(file => !missing.delete(file));
  if (missing.size || unexpected.length) {
    throw new Error(`${label} result mismatch. Missing: ${[...missing].join(', ')}. Unexpected or repeated: ${unexpected.join(', ')}`);
  }
}

export default class CompactReporter extends Transform {
  #files = [];
  #summaries = new Set();
  #stderr = new Map();
  #rootSummary = null;
  #pass = 0;
  #fail = 0;
  #skip = 0;
  #failures = [];

  #shard;

  constructor(shard) {
    super({ objectMode: true });
    this.#shard = shard;
  }

  #rel(file) {
    const cwd = this.#shard?.cwd ?? process.cwd();
    return relative(cwd, resolve(cwd, file));
  }

  _transform(event, _enc, cb) {
    switch (event.type) {
      case 'test:stderr':
        if (event.data.file) {
          const key = this.#rel(event.data.file);
          const prev = this.#stderr.get(key) ?? '';
          if (prev.length < 4096) this.#stderr.set(key, (prev + event.data.message).slice(0, 4096));
        }
        break;
      case 'test:summary':
        if (event.data.file) this.#summaries.add(this.#rel(event.data.file));
        else this.#rootSummary = event.data;
        break;
      case 'test:complete': {
        // The parent runner measures the whole file, including process startup.
        const { file, name, nesting, details, entryFile } = event.data;
        const cwd = this.#shard?.cwd ?? process.cwd();
        if (!entryFile && nesting === 0 && file && resolve(cwd, name) === resolve(cwd, file)) {
          this.#files.push({ file: this.#rel(file), ms: details.duration_ms });
        }
        break;
      }
      case 'test:pass':
        if (!event.data.skip) this.#pass++;
        else this.#skip++;
        break;
      case 'test:fail': {
        this.#fail++;
        const { name, details, file, nesting, entryFile } = event.data;
        const err = details?.error;
        const msg = err?.message ?? String(err ?? 'unknown');
        const loc = err?.cause?.stack?.split('\n')[1]?.trim() ?? '';
        const cwd = this.#shard?.cwd ?? process.cwd();
        const isFileFail = !entryFile && nesting === 0 && file && resolve(cwd, name) === resolve(cwd, file);
        const stderr = isFileFail ? this.#stderr.get(this.#rel(file))?.trim() : '';
        this.#failures.push(
          `  ✖ ${name}\n    ${msg}${loc ? `\n    ${loc}` : ''}${stderr ? `\n    ${stderr.replace(/\n/g, '\n    ')}` : ''}`
        );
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
    const status = this.#fail === 0 && (this.#rootSummary?.success ?? true) ? '✔' : '✖';
    this.push(`\n${status} ${this.#pass} passed, ${this.#fail} failed, ${this.#skip} skipped\n`);
    if (this.#shard) {
      const { files, part, label = 'Unit' } = this.#shard;
      const expected = files.map(file => this.#rel(file));
      try {
        checkResults(expected, this.#files.map(({ file }) => file), label);
      } catch (err) {
        return cb(err);
      }
      // A child that calls process.exit(0) still gets a successful file
      // completion from the parent, but never finishes its own test run.
      const missing = expected.filter(file => !this.#summaries.has(file));
      if (missing.length) return cb(new Error(`${label}: Missing test summary: ${missing.join(', ')}`));
      if (!this.#rootSummary) return cb(new Error(`${label}: Missing final test summary`));
      if (part !== undefined && process.env.GITHUB_OUTPUT) {
        appendFileSync(process.env.GITHUB_OUTPUT, 'part' + part + '=' + this.#pass + ',' + this.#skip + '\n');
      }
    }
    cb();
  }
}
