import assert from 'node:assert/strict';
import childProcess, { spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, test } from 'node:test';

import {
  type McpInstanceEntry,
  readMcpRegistry,
  registerMcpInstance,
  signalAutoLockPid,
  sweepProjectOrphanMcpServers,
  unregisterMcpInstance,
} from './pid-registry.js';

// Failed spawns may emit error without exit. Resolve both outcomes without an
// early rejected promise, and use close so all child handles have finished.
function waitForWriter(child: ReturnType<typeof spawn>) {
  return new Promise<{ code: number | null; signal: NodeJS.Signals | null; error: Error | null }>((resolve) => {
    child.once('error', (error) => resolve({ code: null, signal: null, error }));
    child.once('close', (code, signal) => resolve({ code, signal, error: null }));
  });
}

let tmp: string;
let registryPath: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'mcp-pid-'));
  registryPath = join(tmp, 'mcp-instances.json');
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

test('writer completion settles when spawning fails without an exit event', async () => {
  const child = spawn(join(tmp, 'nonexistent-writer'), [], { stdio: 'ignore' });
  const result = await waitForWriter(child);
  assert.ok(result.error);
  assert.equal((result.error as NodeJS.ErrnoException).code, 'ENOENT');
  assert.equal(result.code, null);
});

test('writer completion reports a failed workload exit instead of accepting it', async () => {
  const child = spawn(process.execPath, ['-e', 'process.exit(7)'], { stdio: 'ignore' });
  const result = await waitForWriter(child);
  assert.equal(result.error, null);
  assert.equal(result.signal, null);
  assert.equal(result.code, 7);
});

// registerMcpInstance keys the registry by a normalized (forward-slash) project
// path, which on Windows differs from the raw `tmp` path (backslashes + drive).
// Match by the normalized projectDir so assertions are portable across OSes.
const normPath = (p: string): string => p.replace(/\\/g, '/');

function readOwnEntry(path: string, projectDir: string): McpInstanceEntry | undefined {
  const reg = readMcpRegistry(path);
  const want = normPath(projectDir);
  return Object.values(reg).find((entry) => normPath(entry.projectDir) === want);
}

function isPpidOneOrphan(proc: { ppid: number }): boolean {
  return proc.ppid === 1;
}

describe('readMcpRegistry', () => {
  test('returns empty object when file does not exist', () => {
    assert.deepEqual(readMcpRegistry(registryPath), {});
  });

  test('returns parsed content when file exists', () => {
    const entry = { pid: 123, projectDir: '/foo', startedAt: '2026-01-01T00:00:00.000Z' };
    writeFileSync(registryPath, JSON.stringify({ '/foo': entry }));
    const reg = readMcpRegistry(registryPath);
    assert.deepEqual(reg['/foo'], entry);
  });

  test('returns empty object on corrupt JSON', () => {
    writeFileSync(registryPath, 'not json');
    assert.deepEqual(readMcpRegistry(registryPath), {});
  });

  test('preserves corrupt registry as a backup instead of dropping it silently', () => {
    writeFileSync(registryPath, 'not json');
    readMcpRegistry(registryPath);
    const backups = readdirSync(tmp).filter((f) => f.startsWith('mcp-instances.json.corrupt-'));
    assert.equal(backups.length, 1, 'expected a single .corrupt- backup');
    assert.equal(readFileSync(join(tmp, backups[0]), 'utf8'), 'not json');
  });

  test('returns empty object on a non-object JSON payload', () => {
    writeFileSync(registryPath, JSON.stringify([1, 2, 3]));
    assert.deepEqual(readMcpRegistry(registryPath), {});
  });
});

describe('registerMcpInstance', () => {
  test('creates registry and writes current PID', () => {
    registerMcpInstance(tmp, registryPath);
    const entry = readOwnEntry(registryPath, tmp);
    assert.ok(entry);
    assert.equal(entry.pid, process.pid);
    assert.equal(normPath(entry.projectDir), normPath(tmp));
    assert.ok(entry.startedAt);
  });

  test('overwrites stale entry for same project', () => {
    writeFileSync(registryPath, JSON.stringify({
      [tmp]: { pid: 999999, projectDir: tmp, startedAt: '2026-01-01T00:00:00.000Z' },
    }));
    registerMcpInstance(tmp, registryPath);
    assert.equal(readOwnEntry(registryPath, tmp)?.pid, process.pid);
  });

  test('preserves entries for other projects', () => {
    const otherDir = '/other/project';
    const otherEntry = { pid: 42, projectDir: otherDir, startedAt: '2026-01-01T00:00:00.000Z' };
    writeFileSync(registryPath, JSON.stringify({ [otherDir]: otherEntry }));
    registerMcpInstance(tmp, registryPath);
    const reg = readMcpRegistry(registryPath);
    assert.deepEqual(reg[otherDir], otherEntry);
    assert.equal(readOwnEntry(registryPath, tmp)?.pid, process.pid);
  });

  test('does not signal invalid saved PIDs', () => {
    writeFileSync(registryPath, JSON.stringify({
      [tmp]: { pid: 0, projectDir: tmp, startedAt: '2026-01-01T00:00:00.000Z' },
    }));

    const signals: Array<{ pid: number; signal: NodeJS.Signals | 0 | undefined }> = [];
    registerMcpInstance(tmp, registryPath, {
      kill(pid, signal) {
        signals.push({ pid, signal });
      },
      getProcessCommand() {
        return 'node /workspace/packages/mcp-server/dist/cli.js';
      },
    });

    assert.deepEqual(signals, []);
    assert.equal(readOwnEntry(registryPath, tmp)?.pid, process.pid);
  });

  test('does not terminate an alive PID whose command is not the MCP server', () => {
    writeFileSync(registryPath, JSON.stringify({
      [tmp]: { pid: 4444, projectDir: tmp, startedAt: '2026-01-01T00:00:00.000Z' },
    }));

    const signals: Array<{ pid: number; signal: NodeJS.Signals | 0 | undefined }> = [];
    registerMcpInstance(tmp, registryPath, {
      kill(pid, signal) {
        signals.push({ pid, signal });
      },
      getProcessCommand() {
        return '/usr/bin/vim';
      },
    });

    assert.deepEqual(signals, [{ pid: 4444, signal: 0 }]);
    assert.equal(readOwnEntry(registryPath, tmp)?.pid, 4444);
  });

  test('terminates an alive PID whose command is the MCP server', () => {
    writeFileSync(registryPath, JSON.stringify({
      [tmp]: { pid: 5555, projectDir: tmp, startedAt: '2026-01-01T00:00:00.000Z' },
    }));

    const signals: Array<{ pid: number; signal: NodeJS.Signals | 0 | undefined }> = [];
    registerMcpInstance(tmp, registryPath, {
      kill(pid, signal) {
        signals.push({ pid, signal });
      },
      getProcessCommand() {
        return 'node /workspace/packages/mcp-server/dist/cli.js';
      },
      getProcessCwd() {
        return tmp;
      },
      // Pin the start time so the recycled-PID guard can't depend on a real
      // process lookup (which differs across platforms).
      getProcessStartTime() {
        return Date.parse('2025-12-31T23:59:59.000Z');
      },
      waitForExit() {},
    });

    assert.deepEqual(signals, [
      { pid: 5555, signal: 0 },
      { pid: 5555, signal: 'SIGTERM' },
      { pid: 5555, signal: 0 },
      { pid: 5555, signal: 'SIGKILL' },
    ]);
    assert.equal(readOwnEntry(registryPath, tmp)?.pid, process.pid);
  });

  // Regression for #1516: a daemon-spawned workflow server runs in non-exclusive
  // (client-managed) mode and never registers, so it is absent from the registry.
  // When an extension-owned server registers/restarts, exclusivity cleanup must
  // target ONLY the recorded registry entry — never a live, unregistered daemon
  // child — so the two owners do not kill each other over one registry slot.
  //
  // This is the registry-layer half of the invariant: exclusivity acts strictly
  // on what the registry records (here, PID 5555). The complementary CLI-layer
  // guarantee — that client-managed sessions skip sweep/register/unregister
  // entirely — is covered by cli-runner.test.ts
  // ('client-managed servers do not mutate the singleton PID registry').
  test('only signals the recorded registry PID, never an unregistered daemon-spawned child', () => {
    // Registry holds only the previous extension-owned server's entry. A
    // concurrently running client-managed daemon child is deliberately absent
    // from the registry, so it can never be a signal target here.
    writeFileSync(registryPath, JSON.stringify({
      [tmp]: { pid: 5555, projectDir: tmp, startedAt: '2026-01-01T00:00:00.000Z' },
    }));

    const signals: Array<{ pid: number; signal: NodeJS.Signals | 0 | undefined }> = [];
    registerMcpInstance(tmp, registryPath, {
      kill(pid, signal) {
        signals.push({ pid, signal });
      },
      getProcessCommand() {
        return 'node /workspace/packages/mcp-server/dist/cli.js';
      },
      getProcessCwd() {
        return tmp;
      },
      getProcessStartTime() {
        return Date.parse('2025-12-31T23:59:59.000Z');
      },
      waitForExit() {},
    });

    // Exactly the recorded stale extension PID is signalled — nothing else.
    assert.deepEqual(new Set(signals.map((s) => s.pid)), new Set([5555]));
    assert.equal(readOwnEntry(registryPath, tmp)?.pid, process.pid);
  });

  test('does not terminate a recycled PID that started after the entry was recorded', () => {
    writeFileSync(registryPath, JSON.stringify({
      [tmp]: { pid: 6666, projectDir: tmp, startedAt: '2026-01-01T00:00:00.000Z' },
    }));

    const signals: Array<{ pid: number; signal: NodeJS.Signals | 0 | undefined }> = [];
    registerMcpInstance(tmp, registryPath, {
      kill(pid, signal) {
        signals.push({ pid, signal });
      },
      getProcessCommand() {
        return 'node /workspace/packages/mcp-server/dist/cli.js';
      },
      // Same project (cwd matches) so the recycled-PID guard is what rejects it.
      getProcessCwd() {
        return tmp;
      },
      // Live process started 5 minutes after we recorded the entry => recycled PID.
      getProcessStartTime() {
        return Date.parse('2026-01-01T00:05:00.000Z');
      },
    });

    // Probe only (signal 0); no SIGTERM to the unrelated recycled PID.
    assert.deepEqual(signals, [{ pid: 6666, signal: 0 }]);
    assert.equal(readOwnEntry(registryPath, tmp)?.pid, 6666);
  });

  test('does not terminate a recycled MCP PID that belongs to another project', () => {
    writeFileSync(registryPath, JSON.stringify({
      [tmp]: { pid: 9997, projectDir: tmp, startedAt: '2026-01-01T00:00:00.000Z' },
    }));

    const signals: Array<{ pid: number; signal: NodeJS.Signals | 0 | undefined }> = [];
    registerMcpInstance(tmp, registryPath, {
      kill(pid, signal) {
        signals.push({ pid, signal });
      },
      getProcessCommand() {
        return 'node /usr/local/bin/gsd-mcp-server';
      },
      getProcessCwd() {
        return '/workspace/other';
      },
      getProcessStartTime() {
        return Date.parse('2025-12-31T23:59:59.000Z');
      },
      waitForExit() {},
    });

    assert.deepEqual(signals, [{ pid: 9997, signal: 0 }]);
    assert.equal(readOwnEntry(registryPath, tmp)?.pid, 9997);
  });

  test('terminates a matching PID whose start time aligns with the entry', () => {
    writeFileSync(registryPath, JSON.stringify({
      [tmp]: { pid: 7777, projectDir: tmp, startedAt: '2026-01-01T00:00:00.000Z' },
    }));

    const signals: Array<{ pid: number; signal: NodeJS.Signals | 0 | undefined }> = [];
    registerMcpInstance(tmp, registryPath, {
      kill(pid, signal) {
        signals.push({ pid, signal });
      },
      getProcessCommand() {
        return 'node /workspace/packages/mcp-server/dist/cli.js';
      },
      getProcessCwd() {
        return tmp;
      },
      // Live process started just before the recorded entry => same server.
      getProcessStartTime() {
        return Date.parse('2025-12-31T23:59:59.000Z');
      },
      waitForExit() {},
    });

    assert.deepEqual(signals, [
      { pid: 7777, signal: 0 },
      { pid: 7777, signal: 'SIGTERM' },
      { pid: 7777, signal: 0 },
      { pid: 7777, signal: 'SIGKILL' },
    ]);
  });

  test('terminates a matching PID when the start time is unavailable', () => {
    writeFileSync(registryPath, JSON.stringify({
      [tmp]: { pid: 8888, projectDir: tmp, startedAt: '2026-01-01T00:00:00.000Z' },
    }));

    const signals: Array<{ pid: number; signal: NodeJS.Signals | 0 | undefined }> = [];
    registerMcpInstance(tmp, registryPath, {
      kill(pid, signal) {
        signals.push({ pid, signal });
      },
      getProcessCommand() {
        return 'node /workspace/packages/mcp-server/dist/cli.js';
      },
      getProcessCwd() {
        return tmp;
      },
      // Lookup unavailable (e.g. platform without a start-time probe): fall
      // back to the command-name check rather than leaving the stale server.
      getProcessStartTime() {
        return null;
      },
      waitForExit() {},
    });

    assert.deepEqual(signals, [
      { pid: 8888, signal: 0 },
      { pid: 8888, signal: 'SIGTERM' },
      { pid: 8888, signal: 0 },
      { pid: 8888, signal: 'SIGKILL' },
    ]);
  });

  test('does not terminate a global-install MCP PID when cwd is unavailable and the command omits the project', () => {
    // Mirrors Windows: no process-cwd lookup, and a globally-installed
    // gsd-mcp-server whose command line omits the project root. Without a
    // project match we must not signal even if the start time aligns — another
    // project's server can look identical.
    writeFileSync(registryPath, JSON.stringify({
      [tmp]: { pid: 9100, projectDir: tmp, startedAt: '2026-01-01T00:00:00.000Z' },
    }));

    const signals: Array<{ pid: number; signal: NodeJS.Signals | 0 | undefined }> = [];
    registerMcpInstance(tmp, registryPath, {
      kill(pid, signal) {
        signals.push({ pid, signal });
      },
      getProcessCommand() {
        return 'node /usr/local/bin/gsd-mcp-server';
      },
      // cwd unavailable (Windows global install).
      getProcessCwd() {
        return null;
      },
      // Started ~1s before we recorded the entry.
      getProcessStartTime() {
        return Date.parse('2025-12-31T23:59:59.000Z');
      },
      waitForExit() {},
    });

    assert.deepEqual(signals, [{ pid: 9100, signal: 0 }]);
    assert.equal(readOwnEntry(registryPath, tmp)?.pid, 9100);
  });

  test('does not terminate a global-install MCP PID when cwd is unavailable and the start time does not align', () => {
    // Same shape, but the live process predates our registration by far longer
    // than the skew window — it cannot be the server we launched, so without a
    // project match we must not signal it.
    writeFileSync(registryPath, JSON.stringify({
      [tmp]: { pid: 9200, projectDir: tmp, startedAt: '2026-01-01T00:00:00.000Z' },
    }));

    const signals: Array<{ pid: number; signal: NodeJS.Signals | 0 | undefined }> = [];
    registerMcpInstance(tmp, registryPath, {
      kill(pid, signal) {
        signals.push({ pid, signal });
      },
      getProcessCommand() {
        return 'node /usr/local/bin/gsd-mcp-server';
      },
      getProcessCwd() {
        return null;
      },
      // Started an hour before the recorded entry => not our process.
      getProcessStartTime() {
        return Date.parse('2025-12-31T23:00:00.000Z');
      },
      waitForExit() {},
    });

    assert.deepEqual(signals, [{ pid: 9200, signal: 0 }]);
    assert.equal(readOwnEntry(registryPath, tmp)?.pid, 9200);
  });

  test('refusal for a live unverified holder carries pid, cwd, startedAt, liveness, and the remedy', () => {
    // Regression for #2361: a healthy holder whose cwd is a project subdirectory
    // (and whose command line omits the project root) can never be verified, so
    // the refusal must name the blocking process and the way out instead of
    // leaving the operator to out-of-band process archaeology.
    writeFileSync(registryPath, JSON.stringify({
      [tmp]: { pid: 9300, projectDir: tmp, startedAt: '2026-01-01T00:00:00.000Z' },
    }));

    const signals: Array<{ pid: number; signal: NodeJS.Signals | 0 | undefined }> = [];
    const outcome = registerMcpInstance(tmp, registryPath, {
      kill(pid, signal) {
        signals.push({ pid, signal });
      },
      getProcessCommand() {
        return 'node /usr/local/bin/gsd-mcp-server';
      },
      // Live holder rooted in a project subdirectory; the command omits the
      // project path, so identity verification fails and startup is refused.
      getProcessCwd() {
        return join(tmp, 'subdir');
      },
      getProcessStartTime() {
        return Date.parse('2025-12-31T23:59:59.000Z');
      },
    });

    assert.ok(
      typeof outcome === 'object' && outcome !== null && outcome.refused,
      'expected a refusal result for the unverified holder',
    );
    assert.match(outcome.detail, /holder pid=9300/);
    assert.ok(
      outcome.detail.includes(`cwd=${join(tmp, 'subdir')}`),
      `expected refusal detail to name the holder cwd, got: ${outcome.detail}`,
    );
    assert.match(outcome.detail, /startedAt=2026-01-01T00:00:00\.000Z/);
    assert.match(outcome.detail, /still running/);
    assert.match(outcome.detail, /kill pid 9300/);
    assert.match(outcome.detail, /GSD_MCP_CLIENT_MANAGED=1/);

    // Probe only: the unverified holder is never signalled and keeps its entry.
    assert.ok(signals.every((s) => s.pid === 9300 && s.signal === 0));
    assert.equal(readOwnEntry(registryPath, tmp)?.pid, 9300);
  });

  test('terminates a matching Windows local MCP command path when cwd is unavailable', () => {
    const projectDir = 'C:\\workspace\\project';
    writeFileSync(registryPath, JSON.stringify({
      [projectDir]: { pid: 8890, projectDir, startedAt: '2026-01-01T00:00:00.000Z' },
    }));

    const signals: Array<{ pid: number; signal: NodeJS.Signals | 0 | undefined }> = [];
    registerMcpInstance(projectDir, registryPath, {
      kill(pid, signal) {
        signals.push({ pid, signal });
      },
      getProcessCommand() {
        return 'node C:\\workspace\\project\\packages\\mcp-server\\dist\\cli.js';
      },
      getProcessCwd() {
        return null;
      },
      getProcessStartTime() {
        return Date.parse('2025-12-31T23:59:59.000Z');
      },
      waitForExit() {},
    });

    assert.deepEqual(signals, [
      { pid: 8890, signal: 0 },
      { pid: 8890, signal: 'SIGTERM' },
      { pid: 8890, signal: 0 },
      { pid: 8890, signal: 'SIGKILL' },
    ]);
  });

  test('terminates a global-install MCP PID when Windows cwd uses an extended path prefix', () => {
    const projectDir = 'C:\\workspace\\project';
    writeFileSync(registryPath, JSON.stringify({
      [projectDir]: { pid: 8891, projectDir, startedAt: '2026-01-01T00:00:00.000Z' },
    }));

    const signals: Array<{ pid: number; signal: NodeJS.Signals | 0 | undefined }> = [];
    registerMcpInstance(projectDir, registryPath, {
      kill(pid, signal) {
        signals.push({ pid, signal });
      },
      getProcessCommand() {
        return 'node C:\\Users\\me\\AppData\\Roaming\\npm\\gsd-mcp-server.cmd';
      },
      getProcessCwd() {
        return '\\\\?\\C:\\workspace\\project';
      },
      getProcessStartTime() {
        return Date.parse('2025-12-31T23:59:59.000Z');
      },
      waitForExit() {},
    });

    assert.deepEqual(signals, [
      { pid: 8891, signal: 0 },
      { pid: 8891, signal: 'SIGTERM' },
      { pid: 8891, signal: 0 },
      { pid: 8891, signal: 'SIGKILL' },
    ]);
  });

  test('force-kills a matching stale PID that survives SIGTERM before overwriting the registry', () => {
    writeFileSync(registryPath, JSON.stringify({
      [tmp]: { pid: 9998, projectDir: tmp, startedAt: '2026-01-01T00:00:00.000Z' },
    }));

    const alive = new Set([9998]);
    const signals: Array<{ pid: number; signal: NodeJS.Signals | 0 | undefined }> = [];
    registerMcpInstance(tmp, registryPath, {
      kill(pid, signal) {
        signals.push({ pid, signal });
        if (!alive.has(pid)) {
          const err = new Error('dead') as NodeJS.ErrnoException;
          err.code = 'ESRCH';
          throw err;
        }
        if (signal === 'SIGKILL') alive.delete(pid);
      },
      getProcessCommand() {
        return 'node /workspace/packages/mcp-server/dist/cli.js';
      },
      getProcessCwd() {
        return tmp;
      },
      getProcessStartTime() {
        return Date.parse('2025-12-31T23:59:59.000Z');
      },
      waitForExit() {},
    });

    assert.deepEqual(signals, [
      { pid: 9998, signal: 0 },
      { pid: 9998, signal: 'SIGTERM' },
      { pid: 9998, signal: 0 },
      { pid: 9998, signal: 'SIGKILL' },
    ]);
    assert.equal(readOwnEntry(registryPath, tmp)?.pid, process.pid);
  });
});

describe('sweepProjectOrphanMcpServers', () => {
  test('does not inspect cwd when an orphan command already contains the project path', () => {
    const projectDir = '/workspace/project';
    const alive = new Set([1101]);
    const signals: Array<{ pid: number; signal: NodeJS.Signals | 0 | undefined }> = [];

    const result = sweepProjectOrphanMcpServers(projectDir, {
      isOrphaned: isPpidOneOrphan,
      listProcesses() {
        return [
          { pid: 1101, ppid: 1, command: `node ${projectDir}/packages/mcp-server/dist/cli.js` },
        ];
      },
      getProcessCwd() {
        throw new Error('cwd lookup should not run for project-qualified MCP commands');
      },
      kill(pid, signal) {
        signals.push({ pid, signal });
        if (!alive.has(pid)) {
          const err = new Error('dead') as NodeJS.ErrnoException;
          err.code = 'ESRCH';
          throw err;
        }
        if (signal === 'SIGTERM') alive.delete(pid);
      },
      waitForExit() {},
    });

    assert.deepEqual(signals, [
      { pid: 1101, signal: 0 },
      { pid: 1101, signal: 'SIGTERM' },
      { pid: 1101, signal: 0 },
    ]);
    assert.deepEqual(result, {
      matched: [1101],
      terminated: [1101],
      forceKilled: [],
      skipped: [],
    });
  });

  test('terminates only orphaned MCP servers for the same project and force-kills TERM-resistant processes', () => {
    const projectDir = '/workspace/project';
    const otherDir = '/workspace/other';
    const alive = new Set([1111, 2222, 3333, 4444]);
    const signals: Array<{ pid: number; signal: NodeJS.Signals | 0 | undefined }> = [];

    const result = sweepProjectOrphanMcpServers(projectDir, {
      isOrphaned: isPpidOneOrphan,
      listProcesses() {
        return [
          { pid: 1111, ppid: 1, command: `node ${projectDir}/packages/mcp-server/dist/cli.js` },
          { pid: 2222, ppid: 999, command: `node ${projectDir}/packages/mcp-server/dist/cli.js` },
          { pid: 3333, ppid: 1, command: `node ${otherDir}/packages/mcp-server/dist/cli.js` },
          { pid: 4444, ppid: 1, command: 'node /workspace/project/scripts/dev.js' },
        ];
      },
      // Match by cwd so the assertion is portable: a bare POSIX projectDir is
      // rewritten with a drive letter by path.resolve() on Windows, which would
      // otherwise break command-path matching.
      getProcessCwd(pid) {
        return pid === 3333 ? otherDir : projectDir;
      },
      kill(pid, signal) {
        signals.push({ pid, signal });
        if (!alive.has(pid)) {
          const err = new Error('dead') as NodeJS.ErrnoException;
          err.code = 'ESRCH';
          throw err;
        }
        if (signal === 'SIGKILL') alive.delete(pid);
      },
      waitForExit() {},
    });

    assert.deepEqual(signals, [
      { pid: 1111, signal: 0 },
      { pid: 1111, signal: 'SIGTERM' },
      { pid: 1111, signal: 0 },
      { pid: 1111, signal: 'SIGKILL' },
    ]);
    assert.deepEqual(result, {
      matched: [1111],
      terminated: [1111],
      forceKilled: [1111],
      skipped: [],
    });
  });

  test('does not force-kill an orphan that exits after SIGTERM', () => {
    const projectDir = '/workspace/project';
    const alive = new Set([5555]);
    const signals: Array<{ pid: number; signal: NodeJS.Signals | 0 | undefined }> = [];

    const result = sweepProjectOrphanMcpServers(projectDir, {
      isOrphaned: isPpidOneOrphan,
      listProcesses() {
        return [
          { pid: 5555, ppid: 1, command: `node ${projectDir}/packages/mcp-server/dist/cli.js` },
        ];
      },
      getProcessCwd() {
        return projectDir;
      },
      kill(pid, signal) {
        signals.push({ pid, signal });
        if (!alive.has(pid)) {
          const err = new Error('dead') as NodeJS.ErrnoException;
          err.code = 'ESRCH';
          throw err;
        }
        if (signal === 'SIGTERM') alive.delete(pid);
      },
      waitForExit() {},
    });

    assert.deepEqual(signals, [
      { pid: 5555, signal: 0 },
      { pid: 5555, signal: 'SIGTERM' },
      { pid: 5555, signal: 0 },
    ]);
    assert.deepEqual(result, {
      matched: [5555],
      terminated: [5555],
      forceKilled: [],
      skipped: [],
    });
  });

  test('does not match a sibling project whose path merely shares a prefix', () => {
    const projectDir = '/workspace/project';
    const signals: Array<{ pid: number; signal: NodeJS.Signals | 0 | undefined }> = [];

    const result = sweepProjectOrphanMcpServers(projectDir, {
      isOrphaned: isPpidOneOrphan,
      listProcesses() {
        return [
          { pid: 6661, ppid: 1, command: 'node /workspace/project-old/packages/mcp-server/dist/cli.js' },
        ];
      },
      getProcessCwd() {
        return '/workspace/project-old';
      },
      kill(pid, signal) {
        signals.push({ pid, signal });
      },
      waitForExit() {},
    });

    assert.deepEqual(signals, []);
    assert.deepEqual(result, {
      matched: [],
      terminated: [],
      forceKilled: [],
      skipped: [],
    });
  });

  test('terminates an orphan with a Windows local MCP command path', () => {
    const projectDir = 'C:\\workspace\\project';
    const alive = new Set([6663]);
    const signals: Array<{ pid: number; signal: NodeJS.Signals | 0 | undefined }> = [];

    const result = sweepProjectOrphanMcpServers(projectDir, {
      isOrphaned: isPpidOneOrphan,
      listProcesses() {
        return [
          { pid: 6663, ppid: 1, command: 'node C:\\workspace\\project\\packages\\mcp-server\\dist\\cli.js' },
        ];
      },
      getProcessCwd() {
        return null;
      },
      kill(pid, signal) {
        signals.push({ pid, signal });
        if (!alive.has(pid)) {
          const err = new Error('dead') as NodeJS.ErrnoException;
          err.code = 'ESRCH';
          throw err;
        }
        if (signal === 'SIGKILL') alive.delete(pid);
      },
      waitForExit() {},
    });

    assert.deepEqual(signals, [
      { pid: 6663, signal: 0 },
      { pid: 6663, signal: 'SIGTERM' },
      { pid: 6663, signal: 0 },
      { pid: 6663, signal: 'SIGKILL' },
    ]);
    assert.deepEqual(result, {
      matched: [6663],
      terminated: [6663],
      forceKilled: [6663],
      skipped: [],
    });
  });

  test('terminates a global gsd-mcp-server orphan when its cwd is the project', () => {
    const projectDir = '/workspace/project';
    const alive = new Set([6662]);
    const signals: Array<{ pid: number; signal: NodeJS.Signals | 0 | undefined }> = [];

    const result = sweepProjectOrphanMcpServers(projectDir, {
      isOrphaned: isPpidOneOrphan,
      listProcesses() {
        return [
          { pid: 6662, ppid: 1, command: 'node /usr/local/bin/gsd-mcp-server' },
        ];
      },
      getProcessCwd() {
        return projectDir;
      },
      kill(pid, signal) {
        signals.push({ pid, signal });
        if (!alive.has(pid)) {
          const err = new Error('dead') as NodeJS.ErrnoException;
          err.code = 'ESRCH';
          throw err;
        }
        if (signal === 'SIGKILL') alive.delete(pid);
      },
      waitForExit() {},
    });

    assert.deepEqual(signals, [
      { pid: 6662, signal: 0 },
      { pid: 6662, signal: 'SIGTERM' },
      { pid: 6662, signal: 0 },
      { pid: 6662, signal: 'SIGKILL' },
    ]);
    assert.deepEqual(result, {
      matched: [6662],
      terminated: [6662],
      forceKilled: [6662],
      skipped: [],
    });
  });

  test('treats a Windows MCP process with a dead parent as orphaned', () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32' });
    try {
      const projectDir = 'C:\\workspace\\project';
      const alive = new Set([7771]);
      const signals: Array<{ pid: number; signal: NodeJS.Signals | 0 | undefined }> = [];

      const result = sweepProjectOrphanMcpServers(projectDir, {
        listProcesses() {
          return [
            { pid: 7771, ppid: 7770, command: 'node C:\\workspace\\project\\packages\\mcp-server\\dist\\cli.js' },
          ];
        },
        getProcessCwd() {
          return projectDir;
        },
        kill(pid, signal) {
          signals.push({ pid, signal });
          if (!alive.has(pid)) {
            const err = new Error('dead') as NodeJS.ErrnoException;
            err.code = 'ESRCH';
            throw err;
          }
          if (signal === 'SIGKILL') alive.delete(pid);
        },
        waitForExit() {},
      });

      assert.deepEqual(signals, [
        { pid: 7770, signal: 0 },
        { pid: 7771, signal: 0 },
        { pid: 7771, signal: 'SIGTERM' },
        { pid: 7771, signal: 0 },
        { pid: 7771, signal: 'SIGKILL' },
      ]);
      assert.deepEqual(result, {
        matched: [7771],
        terminated: [7771],
        forceKilled: [7771],
        skipped: [],
      });
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform });
    }
  });
});

describe('unregisterMcpInstance', () => {
  test('removes own PID entry', () => {
    registerMcpInstance(tmp, registryPath);
    unregisterMcpInstance(tmp, registryPath);
    assert.equal(readOwnEntry(registryPath, tmp), undefined);
  });

  test('does not remove entry belonging to another PID', () => {
    writeFileSync(registryPath, JSON.stringify({
      [tmp]: { pid: 999999, projectDir: tmp, startedAt: '2026-01-01T00:00:00.000Z' },
    }));
    unregisterMcpInstance(tmp, registryPath);
    assert.equal(readOwnEntry(registryPath, tmp)?.pid, 999999);
  });

  test('no-ops on missing registry', () => {
    assert.doesNotThrow(() => unregisterMcpInstance(tmp, registryPath));
  });
});

describe('signalAutoLockPid', () => {
  const lock = (pid: number, startedAt: string) => ({ pid, startedAt });

  const probes = (overrides: {
    alive?: boolean;
    startMs?: number | null;
    cwd?: string | null;
  } = {}) => {
    const signals: Array<{ pid: number; signal?: NodeJS.Signals | 0 }> = [];
    return {
      signals,
      opts: {
        kill: (pid: number, signal?: NodeJS.Signals | 0) => {
          if (overrides.alive === false && signal === 0) {
            const err = new Error('ESRCH') as NodeJS.ErrnoException;
            err.code = 'ESRCH';
            throw err;
          }
          signals.push({ pid, signal });
        },
        getProcessStartTime: () => overrides.startMs ?? null,
        getProcessCwd: () => overrides.cwd ?? null,
      } as const,
    };
  };

  test('rejects locks without a usable pid or startedAt', () => {
    for (const bad of [null, undefined, 'x', {}, { pid: 1 }, { pid: -3, startedAt: new Date().toISOString() }, { pid: 1.5, startedAt: new Date().toISOString() }, { pid: 1, startedAt: 'not-a-date' }]) {
      assert.equal(signalAutoLockPid(bad, '/tmp/project', probes().opts), 'invalid-lock');
    }
  });

  test('reports already-dead when the recorded pid is gone', () => {
    const { opts } = probes({ alive: false });
    assert.equal(signalAutoLockPid(lock(1, new Date().toISOString()), '/tmp/project', opts), 'already-dead');
  });

  test('compares the Windows process start time with UTC lock times', { skip: process.platform !== 'win32' }, () => {
    const startMs = Date.now() - process.uptime() * 1_000;
    const options = { kill: () => {}, getProcessCwd: () => tmp };
    // Check both sides of the one-minute tolerance to catch offsets east and west of UTC.
    const current = lock(process.pid, new Date(startMs).toISOString());
    const stale = lock(process.pid, new Date(startMs - 120_000).toISOString());
    assert.equal(signalAutoLockPid(current, tmp, options), 'signaled');
    assert.equal(signalAutoLockPid(stale, tmp, options), 'stale-lock');
  });

  test('checks the Windows child working directory independently of the caller', {
    skip: process.platform !== 'win32',
  }, async (t) => {
    const childDir = mkdtempSync(join(tmpdir(), 'mcp-cwd-'));
    const child = spawn(process.execPath, ['-e', 'process.stdin.resume()'], { cwd: childDir });
    const closed = once(child, 'close');
    t.after(async () => {
      child.stdin.end();
      await closed;
      rmSync(childDir, { recursive: true, force: true });
    });
    await once(child, 'spawn');
    assert.ok(child.pid);
    const current = lock(child.pid, new Date().toISOString());
    const options = { kill: () => {}, getProcessStartTime: () => Date.now() };
    assert.equal(signalAutoLockPid(current, childDir, options), 'signaled');
    assert.equal(signalAutoLockPid(current, process.cwd(), options), 'foreign-cwd');
  });

  test('refuses to signal a recycled pid whose start time is after the lock', () => {
    const recorded = Date.now() - 1_000;
    const { opts, signals } = probes({ startMs: recorded + 120_000 });
    const res = signalAutoLockPid(lock(7, new Date(recorded).toISOString()), '/tmp/project', opts);
    assert.equal(res, 'stale-lock');
    // only the liveness probe (signal 0) may have been sent, never SIGTERM
    assert.ok(signals.every((s) => s.signal === 0));
  });

  for (const cwd of ['/tmp/project', null]) {
    test(`uses the shared process check with ${cwd ? 'known' : 'unknown'} cwd`, () => {
      const recorded = Date.now();
      const { opts, signals } = probes({ startMs: recorded, cwd });
      const options = { ...opts, matchesProcess: () => false };
      assert.equal(signalAutoLockPid(lock(7, new Date(recorded).toISOString()), '/tmp/project', options), 'unverified');
      assert.deepEqual(signals, [{ pid: 7, signal: 0 }]);
    });
  }

  test('accepts a pid whose start time is within the skew window', () => {
    const recorded = Date.now() - 1_000;
    const { opts, signals } = probes({ startMs: recorded + 30_000 });
    assert.equal(signalAutoLockPid(lock(7, new Date(recorded).toISOString()), '/tmp/project', opts), 'signaled');
    assert.ok(signals.some((s) => s.signal === 'SIGTERM'));
  });

  test('refuses a live process rooted outside the project directory', () => {
    const recorded = Date.now() - 1_000;
    const { opts, signals } = probes({ startMs: recorded, cwd: '/tmp/other-project' });
    const res = signalAutoLockPid(lock(7, new Date(recorded).toISOString()), '/tmp/project', opts);
    assert.equal(res, 'foreign-cwd');
    assert.ok(signals.every((s) => s.signal === 0));
  });

  test('accepts a live process rooted inside the project directory', () => {
    const recorded = Date.now() - 1_000;
    const { opts, signals } = probes({ startMs: recorded, cwd: '/tmp/project' });
    assert.equal(signalAutoLockPid(lock(7, new Date(recorded).toISOString()), '/tmp/project', opts), 'signaled');
    assert.ok(signals.some((s) => s.signal === 'SIGTERM'));
  });

  for (const { name, startMs, cwd } of [
    { name: 'unknown start and cwd', startMs: null, cwd: null },
    { name: 'unknown start with matching cwd', startMs: null, cwd: '/tmp/project' },
    { name: 'NaN start', startMs: NaN, cwd: '/tmp/project' },
    { name: 'infinite start', startMs: Infinity, cwd: '/tmp/project' },
    { name: 'negative infinite start', startMs: -Infinity, cwd: '/tmp/project' },
    { name: 'zero start', startMs: 0, cwd: '/tmp/project' },
    { name: 'negative start', startMs: -1, cwd: '/tmp/project' },
  ]) {
    test(`refuses ${name} without SIGTERM`, () => {
      const { signals, opts } = probes({ startMs, cwd });
      assert.equal(signalAutoLockPid(lock(7, new Date().toISOString()), '/tmp/project', opts), 'unverified');
      // A signal-0 liveness probe is allowed; it does not establish identity.
      assert.deepEqual(signals, [{ pid: 7, signal: 0 }]);
    });
  }

  for (const cwd of [null, '/tmp/project']) {
    test(`refuses ETIMEDOUT start probe with ${cwd === null ? 'unknown' : 'matching'} cwd`, (t) => {
      const { signals, opts } = probes({ cwd });
      const startProbe = t.mock.method(childProcess, 'execFileSync', () => {
        const error = new Error('process identity query timed out') as NodeJS.ErrnoException;
        error.code = 'ETIMEDOUT';
        throw error;
      });
      // Update the named builtin binding used by the production start getter.
      syncBuiltinESMExports();
      try {
        assert.equal(signalAutoLockPid(lock(7, new Date().toISOString()), '/tmp/project', {
          kill: opts.kill,
          ...(cwd === null ? {} : { getProcessCwd: opts.getProcessCwd }),
        }), 'unverified');
        assert.ok(startProbe.mock.callCount() > 0, 'must exercise the default process query');
        assert.deepEqual(signals, [{ pid: 7, signal: 0 }]);
      } finally {
        t.mock.restoreAll();
        syncBuiltinESMExports();
      }
    });
  }

  test('tolerates unknown cwd when a finite positive start time matches', () => {
    const recorded = Date.now() - 1_000;
    const { opts, signals } = probes({ startMs: recorded, cwd: null });
    assert.equal(signalAutoLockPid(lock(7, new Date(recorded).toISOString()), '/tmp/project', opts), 'signaled');
    assert.ok(signals.some((s) => s.signal === 'SIGTERM'));
  });

  test('surfaces SIGTERM failures as errors', () => {
    const recorded = Date.now() - 1_000;
    const signals: Array<{ pid: number; signal?: NodeJS.Signals | 0 }> = [];
    const opts = {
      kill: (pid: number, signal?: NodeJS.Signals | 0) => {
        if (signal === 'SIGTERM') throw new Error('EPERM');
        signals.push({ pid, signal });
      },
      getProcessStartTime: () => recorded,
      getProcessCwd: () => null,
    };
    const res = signalAutoLockPid(lock(7, new Date(recorded).toISOString()), '/tmp/project', opts);
    assert.deepEqual(res, { error: 'EPERM' });
  });
});

describe('writeMcpRegistry atomicity', () => {
  // writeMcpRegistry is not exported — these tests drive it indirectly via
  // registerMcpInstance/unregisterMcpInstance, which is the only way the
  // module's public surface writes the registry file.

  test('a concurrent reader never observes a truncated/invalid registry file during a write', async () => {
    // Regression: a reader racing an in-flight write of the registry
    // file must only ever observe either the previous complete JSON payload
    // or the new complete JSON payload — never a partially-flushed
    // (truncated) one. Before the fix, writeMcpRegistry() called
    // writeFileSync(registryPath, ...) directly, truncating the target file
    // in place before the new bytes were fully written; a reader racing that
    // write could observe a truncated byte sequence and fail to JSON.parse
    // it. This asserts directly against raw readFileSync + JSON.parse (not
    // readMcpRegistry(), which deliberately swallows and quarantines corrupt
    // files as a forensics feature — that recovery path must not be
    // triggered by an ordinary write race in the first place).
    const writerCode = `
      import { registerMcpInstance } from ${JSON.stringify(new URL('./pid-registry.js', import.meta.url).href)};
      const registryPath = ${JSON.stringify(registryPath)};
      const projectDir = ${JSON.stringify(tmp)};
      // Every call rewrites the whole registry file via the module's
      // internal writeMcpRegistry(). Registering many distinct large-keyed
      // projects widens each write's byte count (and thus the race window)
      // while keeping every write going through the real production path.
      for (let i = 0; i < 400; i++) {
        const fakeProjectDir = projectDir + '/sibling-' + 'x'.repeat(2_000) + '-' + i;
        registerMcpInstance(fakeProjectDir, registryPath, {
          kill: () => {},
          getProcessCommand: () => null,
        });
      }
      process.stdout.write('done\\n');
    `;
    const child = spawn(process.execPath, ['--input-type=module', '--eval', writerCode], {
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    const exited = waitForWriter(child);

    let parseFailures = 0;
    let successfulReads = 0;
    const firstFailureMessages: string[] = [];
    const deadline = Date.now() + 4_000;
    while (Date.now() < deadline) {
      if (existsSync(registryPath)) {
        try {
          JSON.parse(readFileSync(registryPath, 'utf8'));
          successfulReads++;
        } catch (err) {
          parseFailures++;
          if (firstFailureMessages.length < 3) {
            firstFailureMessages.push(err instanceof Error ? err.message : String(err));
          }
        }
      }
      if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) break;
      // Allow child close/error delivery while the reader observes publication.
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
    }
    const { code, signal, error: spawnError } = await exited;

    // A spawn error, non-zero exit, or abnormal termination signal means the
    // writer never completed its full workload — successfulReads being
    // positive in that case would only prove a *partial* run was readable,
    // not that the writer finished. Fail closed instead of trusting reads
    // alone.
    assert.equal(spawnError, null, `writer process failed to spawn: ${String(spawnError)}`);
    assert.equal(signal, null, `writer process was terminated by signal ${String(signal)}`);
    assert.equal(code, 0, `writer process exited with non-zero code ${String(code)}`);

    assert.equal(
      parseFailures,
      0,
      `expected zero parse failures from a concurrent reader, saw ${parseFailures} (successful reads: ${successfulReads}; sample errors: ${firstFailureMessages.join(' | ')})`,
    );
    assert.ok(successfulReads > 0, 'expected at least one successful concurrent read');

    // readMcpRegistry()'s corrupt-file quarantine must never have fired —
    // that would mean a reader using the public API observed and discarded a
    // genuinely torn write.
    const corruptBackups = readdirSync(tmp).filter((f) => f.includes('.corrupt-'));
    assert.deepEqual(corruptBackups, [], `expected no corrupt-file quarantine backups, found: ${corruptBackups.join(', ')}`);
  });

  test('a failed write leaves the original registry intact and removes the temp file', {
    skip: process.platform === 'win32' ? 'POSIX directory write permissions are not enforced by Windows chmod' : false,
  }, () => {
    // Regression for review comment: the previous version pointed the failing
    // write at a *different* path (blockedPath) while asserting against
    // registryPath — an operation the failure never touched, so it could not
    // detect loss or truncation of the live registry at all. Inject the
    // failure directly against the SAME seeded registryPath by revoking write
    // permission on its containing directory: writeMcpRegistry derives its
    // temp file from `dirname(registryPath)`, so openSync('wx') for that temp
    // file fails with EACCES in-place, and the original file at registryPath
    // is never touched by a successful rename.
    // An unverified foreign PID is refused before writing. Seed our own PID
    // so this regression actually reaches the filesystem failure under test.
    const originalEntry = { pid: process.pid, projectDir: tmp, startedAt: '2026-01-01T00:00:00.000Z' };
    const originalBytes = JSON.stringify({ [tmp]: originalEntry });
    writeFileSync(registryPath, originalBytes);

    chmodSync(tmp, 0o500);
    try {
      assert.throws(
        () => registerMcpInstance(tmp, registryPath, { kill: () => {}, getProcessCommand: () => null }),
        /EACCES|EPERM/,
        'expected the write failure to propagate unmasked',
      );
    } finally {
      // Restore so afterEach's rmSync(tmp, { recursive: true }) can clean up.
      chmodSync(tmp, 0o700);
    }

    // The seeded registry file — the SAME path the failing write targeted —
    // retains its exact original bytes: no truncation, no empty file, no
    // partial write.
    assert.equal(readFileSync(registryPath, 'utf8'), originalBytes);
    assert.deepEqual(readMcpRegistry(registryPath)[tmp], originalEntry);

    // No leaked temp file owned by this invocation remains in the registry's
    // own directory.
    const leaked = readdirSync(tmp).filter((f) => f.includes('.mcp-instances.json.tmp'));
    assert.deepEqual(leaked, [], `expected no leaked temp files, found: ${leaked.join(', ')}`);
  });

  test('EEXIST from a pre-existing foreign temp file is never deleted by this invocation (collision safety through the real writer)', () => {
    // Regression for review comment: the previous collision test only drove
    // writeFileSync('wx') directly and never exercised writeMcpRegistry's own
    // cleanup branch. Use the tempFileNameForTest seam to force a genuine
    // name collision at the exact path writeMcpRegistry will derive, seeded
    // with a foreign file this invocation never created. openSync('wx') must
    // fail with EEXIST, the error must propagate unmasked, and — the actual
    // bug under test — the foreign file must survive untouched because this
    // invocation's openSync call never returned a valid fd for it.
    const collisionName = '.collision-fixed-name.mcp-instances.json.tmp';
    const collisionPath = join(tmp, collisionName);
    const foreignBytes = 'not owned by this invocation';
    writeFileSync(collisionPath, foreignBytes);

    // Keep the live registry owned by this process; otherwise refusal of an
    // unverified foreign holder would bypass the intended O_EXCL collision.
    const originalEntry = { pid: process.pid, projectDir: tmp, startedAt: '2026-01-01T00:00:00.000Z' };
    const originalBytes = JSON.stringify({ [tmp]: originalEntry });
    writeFileSync(registryPath, originalBytes);

    assert.throws(
      () => registerMcpInstance(tmp, registryPath, {
        kill: () => {},
        getProcessCommand: () => null,
        tempFileNameForTest: collisionName,
      }),
      /EEXIST/,
    );

    // The foreign file at the colliding path is untouched — this invocation
    // never created it, so it must never be cleaned up.
    assert.equal(readFileSync(collisionPath, 'utf8'), foreignBytes);
    // The live registry is also untouched — no partial publish occurred.
    assert.equal(readFileSync(registryPath, 'utf8'), originalBytes);
  });

  test(
    'the registry file is written with owner-only permissions (0o600)',
    { skip: process.platform === 'win32' ? 'Windows has no POSIX owner/group/other permission bits; statSync synthesizes them' : false },
    () => {
      // The registry holds PIDs and absolute project directory paths. It must
      // not be group/world-readable on shared/multi-user filesystems — mirrors
      // env-writer.ts's 0o600 convention for the same reason. This assertion
      // is POSIX-only: Node does not implement separate owner/group/other bits
      // on Windows, so statSync().mode there is synthesized and this check
      // does not apply.
      registerMcpInstance(tmp, registryPath, { kill: () => {}, getProcessCommand: () => null });
      const mode = statSync(registryPath).mode & 0o777;
      assert.equal(mode, 0o600, `expected mode 0o600, got ${mode.toString(8)}`);
    },
  );

  function canCreateSymlinks(): boolean {
    // Skip options run during suite definition, before beforeEach initializes
    // tmp. Own this probe's directory instead of borrowing the test fixture.
    const probeDir = mkdtempSync(join(tmpdir(), 'mcp-pid-symlink-probe-'));
    const probeTarget = join(probeDir, 'target');
    const probeLink = join(probeDir, 'link');
    try {
      writeFileSync(probeTarget, 'probe');
      symlinkSync(probeTarget, probeLink);
      return true;
    } catch {
      return false;
    } finally {
      rmSync(probeDir, { recursive: true, force: true });
    }
  }

  // Evaluate during suite registration, not in a callback where beforeEach
  // would conceal the uninitialized-fixture defect.
  const suiteTimeSymlinkCapability = canCreateSymlinks();
  test('symlink capability can be evaluated before fixture hooks run', () => {
    assert.equal(typeof suiteTimeSymlinkCapability, 'boolean');
  });

  test(
    'a pre-existing symlink at the temp-file path is not followed (collision safety)',
    { skip: !canCreateSymlinks() ? 'symlink creation unavailable on this host (e.g. Windows without Developer Mode/admin privileges)' : false },
    () => {
      // writeMcpRegistry derives tempPath from a fresh randomUUID() each call,
      // so a real collision at that path is not realistically reachable in
      // practice — randomUUID() is not mockable from outside the module
      // (it's imported directly from node:crypto, not via a seam). What *is*
      // directly testable and load-bearing is the write flag itself: writing
      // with flag 'wx' (used by writeMcpRegistry) must refuse to follow a
      // pre-existing symlink at the target path rather than writing through it
      // — this is the actual mechanism that would protect the real temp path
      // if a collision (or a future weakening of the write flag back to 'w')
      // ever put a symlink there. Symlink creation can fail with EPERM on
      // Windows hosts lacking symlink privileges/Developer Mode, so capability
      // is probed first and the test is skipped (not failed) when unavailable.
      const evilTarget = join(tmp, 'evil-target');
      writeFileSync(evilTarget, 'not a registry');
      const collisionPath = join(tmp, 'collision.tmp');
      symlinkSync(evilTarget, collisionPath);

      assert.throws(
        () => writeFileSync(collisionPath, 'attempted overwrite', { flag: 'wx', mode: 0o600 }),
        /EEXIST/,
      );

      // The symlink's target must be untouched — the write must never have
      // followed it.
      assert.equal(readFileSync(evilTarget, 'utf8'), 'not a registry');
    },
  );
});

