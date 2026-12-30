#!/usr/bin/env node
/**
 * @opengsd/mcp-server CLI — stdio transport entry point.
 *
 * Connects the MCP server to stdin/stdout for use by Claude Code,
 * Cursor, and other MCP-compatible clients.
 */

import './absolute-gsd-home.js';
import { spawnSync } from 'node:child_process';
import { dirname } from 'node:path';

import { installGlobalErrorHandlers } from './cli-errors.js';
import { runMcpServerCli } from './cli-runner.js';

installGlobalErrorHandlers();

// The same Git settings and marker as in src/resources/shared/git-limits.ts, so a gsd
// that starts from here can remove them after a yes of the user. Git uses no file
// monitor. The second setting stays only when Git refuses the repository of this folder
// because of it, or when the check of Git does not end normally. Git then uses a bare
// repository only when a command names it.
const { env } = process;
const before = env.GIT_CONFIG_COUNT;
if (env.GSD_GIT_LIMITS === undefined && /^\d*$/.test(before ?? '')) {
  const index = Number(before ?? 0);
  const limit = (offset: number, name: string, value: string) => {
    env[`GIT_CONFIG_KEY_${index + offset}`] = name;
    env[`GIT_CONFIG_VALUE_${index + offset}`] = value;
    env.GIT_CONFIG_COUNT = String(index + offset + 1);
    env.GSD_GIT_LIMITS = `${index}:${offset + 1}:${before ?? 'unset'}`;
  };
  limit(0, 'core.fsmonitor', 'false');
  limit(1, 'safe.bareRepository', 'explicit');
  // Git itself says whether it refuses a bare repository here. `rev-parse` only reads.
  const folder = env.GSD_WORKFLOW_PROJECT_ROOT || process.cwd();
  const { error, stderr } = spawnSync('git', ['-C', folder, 'rev-parse', '--git-dir'], {
    cwd: dirname(process.execPath), // On Windows git comes from this folder or from PATH.
    env: { ...env, LC_ALL: 'C' }, encoding: 'utf8', stdio: ['ignore', 'ignore', 'pipe'], timeout: 5_000, windowsHide: true,
  });
  // Commands in a normal project can use bare repositories, for example in its tests.
  if (!error && !stderr.includes('safe.bareRepository')) {
    delete env[`GIT_CONFIG_KEY_${index + 1}`];
    delete env[`GIT_CONFIG_VALUE_${index + 1}`];
    limit(0, 'core.fsmonitor', 'false');
  }
}

runMcpServerCli().catch((err) => {
  process.stderr.write(
    `[gsd-mcp-server] Fatal: ${err instanceof Error ? err.message : String(err)}\n`
  );
  process.exit(1);
});
