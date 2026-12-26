import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const register = join(here, 'pi-tui-test-register.mjs');
const importFlag = `--import=${register}`;
const env = { ...process.env };
env.NODE_OPTIONS = env.NODE_OPTIONS ? `${env.NODE_OPTIONS} ${importFlag}` : importFlag;

if (process.env.PI_TEST_OFFLINE === '1') {
	for (const name of Object.keys(env)) {
		if (
			name.endsWith('_API_KEY') ||
			name.endsWith('_TOKEN') ||
			name === 'GOOGLE_CLOUD_PROJECT' ||
			name === 'GCLOUD_PROJECT' ||
			name === 'GOOGLE_CLOUD_LOCATION'
		) {
			delete env[name];
		}
	}
}

const result = spawnSync(process.argv[2], process.argv.slice(3), {
	cwd: process.cwd(),
	env,
	stdio: 'inherit',
});

if (result.error) {
	process.stderr.write(`${result.error.message}\n`);
	process.exit(1);
}

process.exit(result.status ?? 1);
