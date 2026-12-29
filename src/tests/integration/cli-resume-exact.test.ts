import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

// Exercise the compiled GSD launcher, including the actual CLI startup branches.
// A real PTY is necessary for the interactive path; Python's POSIX PTY library
// avoids a native Node addon or platform-specific shell quoting. The integration
// CI job runs on Ubuntu; Windows still exercises the print path.
const posixPtyRunner = String.raw`
import errno, os, pty, select, signal, subprocess, sys, time
master, slave = pty.openpty()
child = subprocess.Popen(sys.argv[1:], stdin=slave, stdout=slave, stderr=slave, start_new_session=True)
os.close(slave)
deadline = time.monotonic() + 25
try:
    while time.monotonic() < deadline:
        ready, _, _ = select.select([master], [], [], 0.1)
        if ready:
            try:
                data = os.read(master, 65536)
            except OSError as error:
                if error.errno == errno.EIO: break
                raise
            if not data: break
            sys.stdout.buffer.write(data)
            sys.stdout.buffer.flush()
        elif child.poll() is not None: break
    if child.poll() is None:
        try: child.wait(timeout=0.2)
        except subprocess.TimeoutExpired: sys.exit(124)
    sys.exit(child.returncode)
finally:
    if child.poll() is None:
        os.killpg(child.pid, signal.SIGKILL)
        child.wait(timeout=2)
    os.close(master)
`;

for (const mode of ["print", "interactive"] as const) {
  for (const scenario of ["wrong-id", "wrong-cwd", "missing"] as const) {
    test(`built GSD ${mode} exact resume rejects ${scenario} before creating or modifying a session`, {
      skip: mode === "interactive" && process.platform === "win32" ? "requires a POSIX PTY" : false,
      timeout: 40_000,
    }, () => {
      const root = mkdtempSync(join(tmpdir(), "gsd-exact-launcher-"));
      try {
        const cwd = join(realpathSync(root), "project");
        const home = join(root, "home");
        const gsdHome = join(root, "gsd");
        const agentDir = join(gsdHome, "agent");
        mkdirSync(cwd);
        mkdirSync(home);
        mkdirSync(agentDir, { recursive: true });
        // Bypass first-run onboarding without storing credentials or taking a model turn.
        writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "openai" }));
        const file = join(cwd, "chosen session ü.jsonl");
        const sessionDir = join(root, "new-storage");
        const expectedId = "expected";
        const original = JSON.stringify({ type: "session", id: scenario === "wrong-id" ? "other" : expectedId,
          cwd: scenario === "wrong-cwd" ? join(cwd, "elsewhere") : cwd, version: 3, timestamp: "2026-01-01T00:00:00.000Z" });
        // Preserve the deliberately missing final newline as a byte-level repair assertion.
        if (scenario !== "missing") writeFileSync(file, original);
        const launcher = resolve("dist/bootstrap.js");
        assert.ok(existsSync(launcher), "built launcher missing; run pnpm run build:core before integration tests");
        const args = [launcher, "--resume-exact", file, expectedId, "--session-dir", sessionDir,
          ...(mode === "print" ? ["--print"] : [])];
        const env: NodeJS.ProcessEnv = { PATH: process.env.PATH, HOME: home, USERPROFILE: home,
          GSD_HOME: gsdHome, PI_CODING_AGENT_DIR: agentDir, GSD_RTK_DISABLED: "1", PI_TEST_OFFLINE: "1",
          CI: "1", TERM: "xterm-256color", TMPDIR: root, TMP: root, TEMP: root };
        if (process.platform === "win32") {
          env.SystemRoot = process.env.SystemRoot;
          env.WINDIR = process.env.WINDIR;
        }
        // Do not spread the parent environment (provider keys, tokens and homes).
        const result = mode === "print"
          ? spawnSync(process.execPath, args, { cwd, env, encoding: "utf8", timeout: 30_000, maxBuffer: 2 * 1024 * 1024 })
          : spawnSync("python3", ["-c", posixPtyRunner, process.execPath, ...args],
            { cwd, env, encoding: "utf8", timeout: 35_000, maxBuffer: 2 * 1024 * 1024 });
        assert.ifError(result.error);
        const output = `${result.stdout}\n${result.stderr}`;
        assert.equal(result.status, 1, output.slice(-1500));
        const expected = scenario === "wrong-id" ? "session identity did not match" : scenario === "wrong-cwd"
          ? "working directory did not match" : "session file was not found";
        assert.ok(output.includes(`Cannot resume exact GSD session: ${expected}`), output.slice(-1500));
        if (scenario === "missing") assert.equal(existsSync(file), false);
        else assert.equal(readFileSync(file, "utf8"), original);
        assert.equal(existsSync(sessionDir), false);
        assert.equal(existsSync(join(cwd, ".gsd")), false);
      } finally { rmSync(root, { recursive: true, force: true }); }
    });
  }
}
