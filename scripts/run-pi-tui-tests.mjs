import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const packageDir = join(here, '../packages/pi-tui');
const files = readdirSync(join(packageDir, 'test'))
  .filter((name) => name.endsWith('.test.ts'))
  .sort()
  .map((name) => join('test', name));

if (files.length === 0) {
  process.stderr.write('No pi-tui test files found.\n');
  process.exit(1);
}

const register = join(here, 'pi-tui-test-register.mjs');
const env = { ...process.env };
const importFlag = `--import=${register}`;
env.NODE_OPTIONS = env.NODE_OPTIONS ? `${env.NODE_OPTIONS} ${importFlag}` : importFlag;

const result = spawnSync(
  process.execPath,
  [
    '--experimental-strip-types',
    '--import',
    register,
    '--test',
    ...files,
  ],
  { cwd: packageDir, env, stdio: 'inherit' },
);

if (result.error) {
  process.stderr.write(`${result.error.message}\n`);
  process.exit(1);
}

process.exit(result.status ?? 1);
