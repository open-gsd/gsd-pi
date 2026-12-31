/**
 * GSD Doctor — Environment Health Checks (#1221)
 *
 * Deterministic checks for environment readiness that prevent the model
 * from spinning its wheels on missing tools, port conflicts, stale
 * dependencies, and other infrastructure issues.
 *
 * These checks complement the existing git/runtime health checks and
 * integrate into the doctor pipeline via checkEnvironmentHealth().
 */

import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs";
import { execFile, spawnSync } from "node:child_process";
import { join, posix, win32 } from "node:path";

import type { DoctorIssue, DoctorIssueCode } from "./doctor-types.js";
import { resolveVenvInterpreter } from "./python-resolver.js";
import { projectRootFromWorktreePath, resolveWorktreeProjectRoot as commandsRoot } from "./worktree-root.js";
import { doctorCheckNotRunText, doctorChecks, mayRunProjectCommands, requireProjectYes, type DoctorCheck, type DoctorCheckName } from "./project-commands.js";
import type { PackageManager } from "./package-manager.js";

// ── Types ──────────────────────────────────────────────────────────────────

export interface EnvironmentCheckResult {
  name: string;
  status: "ok" | "warning" | "error";
  message: string;
  detail?: string;
}

// ── Constants ──────────────────────────────────────────────────────────────

/** Default dev server ports to scan for conflicts. */
const DEFAULT_DEV_PORTS = [3000, 3001, 4000, 5000, 5173, 8000, 8080, 8888];

/** Minimum free disk space in bytes (500MB). */
const MIN_DISK_BYTES = 500 * 1024 * 1024;

/** Timeout for external commands (ms). */
const CMD_TIMEOUT = 5_000;

/** Package managers this check knows; any other name in package.json is reported as unknown. */
const PACKAGE_MANAGERS: readonly PackageManager[] = ["npm", "pnpm", "yarn", "bun"];

// ── Helpers ────────────────────────────────────────────────────────────────

/**
 * Resolve the project root when running inside a GSD auto-worktree.
 * Returns `null` if not in a worktree.
 *
 * Detection order:
 *   1. `GSD_WORKTREE` env var (set by the worktree launcher)
 *   2. worktree segment in basePath (via worktree-root's layout matching)
 */
function resolveWorktreeProjectRoot(basePath: string): string | null {
  const envRoot = process.env.GSD_WORKTREE;
  if (envRoot) return envRoot;
  return projectRootFromWorktreePath(basePath);
}

function isProgramFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function searchPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.PATH ?? env.Path ?? "";
}

/**
 * Full path of a program from the absolute folders in PATH, or null.
 * Relative and empty PATH entries depend on the current folder and are skipped.
 */
export function findProgram(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  isProgram: (path: string) => boolean = isProgramFile,
): string | null {
  const windows = platform === "win32";
  const path = windows ? win32 : posix;
  const extensions = windows ? [".com", ".exe", ".bat", ".cmd"] : [""];
  for (const entry of searchPath(env).split(path.delimiter)) {
    const folder = windows ? entry.trim().replace(/^"(.*)"$/, "$1") : entry;
    if (!path.isAbsolute(folder)) continue;
    for (const extension of extensions) {
      const candidate = path.join(folder, name + extension);
      if (isProgram(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * How to start a program with an argument list.
 *
 * Windows starts .bat and .cmd files only through cmd.exe. There the arguments
 * become part of a command line, so only plain words are accepted, and cmd.exe
 * reads the path of the file from the added variable.
 */
export function programLaunch(
  program: string,
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): { file: string; args: string[]; addedEnv: Record<string, string>; windowsVerbatimArguments: boolean } {
  if (platform !== "win32" || !/\.(?:bat|cmd)$/i.test(program)) {
    return { file: program, args, addedEnv: {}, windowsVerbatimArguments: false };
  }
  const refused = args.find((arg) => !/^[A-Za-z0-9._{}-]+$/.test(arg));
  if (refused !== undefined) throw new Error(`Not a plain word for a command line: ${JSON.stringify(refused)}`);
  return {
    file: env.ComSpec ?? win32.join(env.SystemRoot ?? "C:\\Windows", "System32", "cmd.exe"),
    args: ["/d", "/v:off", "/s", "/c", `""%GSD_DOCTOR_PROGRAM%" ${args.join(" ")}"`],
    addedEnv: { GSD_DOCTOR_PROGRAM: program },
    windowsVerbatimArguments: true,
  };
}

/** With this variable, cmd.exe also searches only PATH and not the current folder. */
const CHECK_ENV = { NoDefaultCurrentDirectoryInExePath: "1" };

/** Null when the program does not exist or cannot be started. */
function runProgram(name: string, args: string[], cwd: string, checkEnv: Record<string, string>) {
  const program = findProgram(name);
  if (!program) return null;
  const launch = programLaunch(program, args);
  const result = spawnSync(launch.file, launch.args, {
    cwd,
    env: { ...process.env, ...checkEnv, ...launch.addedEnv },
    windowsVerbatimArguments: launch.windowsVerbatimArguments,
    timeout: CMD_TIMEOUT,
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf-8",
  });
  return result.pid ? result : null;
}

function tryRun(name: string, args: string[], cwd: string): string | null {
  const result = runProgram(name, args, cwd, CHECK_ENV);
  return result && !result.error && result.status === 0 ? result.stdout.trim() : null;
}

function commandExists(name: string): boolean {
  return findProgram(name) !== null;
}

// ── Individual Checks ──────────────────────────────────────────────────────

/**
 * Check that Node.js version meets the project's engines requirement.
 */
function readPackageEngineNode(basePath: string): string | null {
  const pkgPath = join(basePath, "package.json");
  if (!existsSync(pkgPath)) return null;
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf-8"));
    return pkg.engines?.node ?? null;
  } catch {
    return null;
  }
}

function buildNodeVersionResult(required: string, currentVersion: string | null): EnvironmentCheckResult | null {
  if (!currentVersion) {
    return { name: "node_version", status: "error", message: "Node.js not found in PATH" };
  }
  // Parse semver requirement (handles >=X.Y.Z format)
  const reqMatch = required.match(/>=?\s*(\d+)(?:\.(\d+))?/);
  if (!reqMatch) return null;
  const reqMajor = parseInt(reqMatch[1], 10);
  const reqMinor = parseInt(reqMatch[2] ?? "0", 10);
  const curMatch = currentVersion.match(/v?(\d+)\.(\d+)/);
  if (!curMatch) return null;
  const curMajor = parseInt(curMatch[1], 10);
  const curMinor = parseInt(curMatch[2], 10);
  if (curMajor < reqMajor || (curMajor === reqMajor && curMinor < reqMinor)) {
    return {
      name: "node_version",
      status: "warning",
      message: `Node.js ${currentVersion} does not meet requirement "${required}"`,
      detail: `Current: ${currentVersion}, Required: ${required}`,
    };
  }
  return { name: "node_version", status: "ok", message: `Node.js ${currentVersion}` };
}

function checkNodeVersion(basePath: string): EnvironmentCheckResult | null {
  const required = readPackageEngineNode(basePath);
  if (!required) return null;
  return buildNodeVersionResult(required, tryRun("node", ["--version"], basePath));
}

/**
 * Check if node_modules exists and is not stale vs the lockfile.
 */
function checkDependenciesInstalled(basePath: string): EnvironmentCheckResult | null {
  const pkgPath = join(basePath, "package.json");
  if (!existsSync(pkgPath)) return null;

  const nodeModules = join(basePath, "node_modules");
  if (!existsSync(nodeModules)) {
    // In auto-worktrees node_modules is absent by design — the worktree
    // symlinks to (or expects) the project root's copy.  Fall back to
    // checking the project root before reporting an error (#2303).
    const projectRoot = resolveWorktreeProjectRoot(basePath);
    if (projectRoot && existsSync(join(projectRoot, "node_modules"))) {
      return { name: "dependencies", status: "ok", message: "Dependencies installed (project root)" };
    }

    return {
      name: "dependencies",
      status: "error",
      message: "node_modules missing — run npm install",
    };
  }

  // Check if lockfile is newer than the last install.
  //
  // Each package manager writes a metadata marker inside node_modules on
  // every install. Comparing the lockfile mtime against the marker is
  // reliable; comparing against the node_modules *directory* mtime is not,
  // because directory mtime only changes when entries are added or removed
  // — not when files inside it are updated. (#1974)
  const lockfiles: Array<{ lock: string; markers: string[] }> = [
    { lock: "package-lock.json", markers: ["node_modules/.package-lock.json"] },
    { lock: "yarn.lock",         markers: ["node_modules/.yarn-integrity"] },
    { lock: "pnpm-lock.yaml",    markers: ["node_modules/.modules.yaml"] },
  ];

  for (const { lock, markers } of lockfiles) {
    const lockPath = join(basePath, lock);
    if (!existsSync(lockPath)) continue;

    try {
      const lockMtime = statSync(lockPath).mtimeMs;

      // Prefer the package manager's marker file; fall back to directory mtime
      // only when no marker exists (e.g., manually created node_modules).
      let installMtime = 0;
      for (const marker of markers) {
        const markerPath = join(basePath, marker);
        if (existsSync(markerPath)) {
          installMtime = Math.max(installMtime, statSync(markerPath).mtimeMs);
        }
      }
      if (installMtime === 0) {
        installMtime = statSync(nodeModules).mtimeMs;
      }

      if (lockMtime > installMtime) {
        return {
          name: "dependencies",
          status: "warning",
          message: `${lock} is newer than node_modules — dependencies may be stale`,
          detail: `Run npm install / yarn / pnpm install to update`,
        };
      }
    } catch {
      // stat failed — skip
    }
  }

  return { name: "dependencies", status: "ok", message: "Dependencies installed" };
}

/**
 * Check for .env.example files without corresponding .env files.
 */
function checkEnvFiles(basePath: string): EnvironmentCheckResult | null {
  const examplePath = join(basePath, ".env.example");
  if (!existsSync(examplePath)) return null;

  const envPath = join(basePath, ".env");
  const envLocalPath = join(basePath, ".env.local");

  if (!existsSync(envPath) && !existsSync(envLocalPath)) {
    return {
      name: "env_file",
      status: "warning",
      message: ".env.example exists but no .env or .env.local found",
      detail: "Copy .env.example to .env and fill in values",
    };
  }

  return { name: "env_file", status: "ok", message: "Environment file present" };
}

/**
 * Check for port conflicts on common dev server ports.
 * Only checks ports that appear in package.json scripts.
 */
// Detect the dev ports worth checking from package.json scripts, falling back to
// common defaults. Returns an empty set when there's no Node project (no
// package.json) or a parse failure — the caller then skips port checks entirely,
// avoiding false positives from system services (e.g. macOS AirPlay on 5000, #1381).
function collectPortsToCheck(basePath: string): Set<number> {
  const portsToCheck = new Set<number>();
  const pkgPath = join(basePath, "package.json");
  if (!existsSync(pkgPath)) return portsToCheck;

  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf-8"));
    const scripts = pkg.scripts ?? {};
    const scriptText = Object.values(scripts).join(" ");
    // Look for --port NNNN, -p NNNN, PORT=NNNN, :NNNN patterns
    const portMatches = scriptText.matchAll(/(?:--port\s+|(?:^|[^a-z])PORT[=:]\s*|-p\s+|:)(\d{4,5})\b/gi);
    for (const m of portMatches) {
      const port = parseInt(m[1], 10);
      if (port >= 1024 && port <= 65535) portsToCheck.add(port);
    }
  } catch {
    return new Set();
  }

  if (portsToCheck.size === 0) {
    for (const p of DEFAULT_DEV_PORTS) {
      if (p === 5000 && process.platform === "darwin") continue;
      portsToCheck.add(p);
    }
  }
  return portsToCheck;
}

// Parse a single `lsof -nP -iTCP -sTCP:LISTEN` scan and report which of the
// requested ports are in use. Replaces the old per-port lsof loop (up to ~14
// system-wide socket scans, ~350ms) with one scan + an in-memory lookup.
function buildPortConflictResults(
  lsofOut: string | null,
  portsToCheck: Set<number>,
): EnvironmentCheckResult[] {
  const results: EnvironmentCheckResult[] = [];
  const listening = new Map<number, { pid: string; command: string }>();
  if (lsofOut) {
    for (const line of lsofOut.split("\n")) {
      // COMMAND PID USER FD TYPE DEVICE SIZE/OFF NODE NAME
      // e.g. `node 12345 user 23u IPv4 0x.. 0t0 TCP *:3000 (LISTEN)`
      const portMatch = line.match(/:(\d+)(?:\s+\(LISTEN\))?\s*$/);
      if (!portMatch) continue;
      const port = parseInt(portMatch[1], 10);
      if (!Number.isFinite(port) || listening.has(port)) continue;
      const cols = line.split(/\s+/);
      listening.set(port, { command: cols[0] ?? "unknown", pid: cols[1] ?? "?" });
    }
  }
  for (const port of portsToCheck) {
    const hit = listening.get(port);
    if (hit) {
      results.push({
        name: "port_conflict",
        status: "warning",
        message: `Port ${port} is already in use by ${hit.command} (PID ${hit.pid})`,
        detail: `Kill the process or use a different port`,
      });
    }
  }
  return results;
}

function checkPortConflicts(basePath: string): EnvironmentCheckResult[] {
  // Only run on macOS/Linux — lsof is not available on Windows
  if (process.platform === "win32") return [];
  const portsToCheck = collectPortsToCheck(basePath);
  if (portsToCheck.size === 0) return [];
  return buildPortConflictResults(tryRun("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN"], basePath), portsToCheck);
}

/**
 * Check available disk space on the working directory partition.
 */
function buildDiskSpaceResult(dfOutput: string | null): EnvironmentCheckResult | null {
  if (!dfOutput) return null;
  try {
    // Last line of the df output: filesystem blocks used avail capacity mount
    const parts = dfOutput.slice(dfOutput.lastIndexOf("\n") + 1).split(/\s+/);
    const availKB = parseInt(parts[3], 10);
    if (isNaN(availKB)) return null;

    const availBytes = availKB * 1024;
    const availMB = Math.round(availBytes / (1024 * 1024));
    const availGB = (availBytes / (1024 * 1024 * 1024)).toFixed(1);

    if (availBytes < MIN_DISK_BYTES) {
      return {
        name: "disk_space",
        status: "error",
        message: `Low disk space: ${availMB}MB free`,
        detail: `Free up space — builds and git operations may fail`,
      };
    }
    if (availBytes < MIN_DISK_BYTES * 4) {
      return { name: "disk_space", status: "warning", message: `Disk space getting low: ${availGB}GB free` };
    }
    return { name: "disk_space", status: "ok", message: `${availGB}GB free` };
  } catch {
    return null;
  }
}

function checkDiskSpace(basePath: string): EnvironmentCheckResult | null {
  // Only run on macOS/Linux
  if (process.platform === "win32") return null;
  return buildDiskSpaceResult(tryRun("df", ["-k", "."], basePath));
}

/**
 * Check if Docker is available when project has a Dockerfile.
 */
function hasDockerConfig(basePath: string): boolean {
  return existsSync(join(basePath, "Dockerfile")) ||
    existsSync(join(basePath, "docker-compose.yml")) ||
    existsSync(join(basePath, "docker-compose.yaml")) ||
    existsSync(join(basePath, "compose.yml")) ||
    existsSync(join(basePath, "compose.yaml"));
}

function checkDocker(basePath: string): EnvironmentCheckResult | null {
  if (!hasDockerConfig(basePath)) return null;

  if (!commandExists("docker")) {
    return {
      name: "docker",
      status: "warning",
      message: "Project has Docker files but docker is not installed",
    };
  }

  const info = tryRun("docker", ["info", "--format", "{{.ServerVersion}}"], basePath);
  if (!info) {
    return {
      name: "docker",
      status: "warning",
      message: "Docker is installed but daemon is not running",
      detail: "Start Docker Desktop or the docker daemon",
    };
  }

  return { name: "docker", status: "ok", message: `Docker ${info}` };
}

/**
 * Check for common project tools that should be available.
 */
interface ProjectToolSpec {
  packageManager: PackageManager | "unknown" | null; // non-npm manager that must be on PATH, or null
  needsTsc: boolean;
  needsPython: boolean;
  needsCargo: boolean;
  needsGo: boolean;
}

// Decide which project tools to verify from package.json + marker files (pure fs).
// The actual PATH probes are left to the sync/async checkers so both share this logic.
function readProjectToolSpec(basePath: string): ProjectToolSpec | null {
  const pkgPath = join(basePath, "package.json");
  if (!existsSync(pkgPath)) return null;
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, "utf-8"));
    const allDeps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
    let packageManager: ProjectToolSpec["packageManager"] = null;
    if (pkg.packageManager) {
      const managerName = typeof pkg.packageManager === "string" ? pkg.packageManager.split("@")[0] : null;
      const known = PACKAGE_MANAGERS.find((name) => name === managerName) ?? "unknown";
      if (known !== "npm") packageManager = known;
    }
    return {
      packageManager,
      needsTsc: Boolean(allDeps["typescript"]) && !existsSync(join(basePath, "node_modules", ".bin", "tsc")),
      needsPython: existsSync(join(basePath, "pyproject.toml")) || existsSync(join(basePath, "requirements.txt")),
      needsCargo: existsSync(join(basePath, "Cargo.toml")),
      needsGo: existsSync(join(basePath, "go.mod")),
    };
  } catch {
    return null;
  }
}

function checkPackageManager(packageManager: ProjectToolSpec["packageManager"]): EnvironmentCheckResult | null {
  if (packageManager === "unknown") {
    return {
      name: "package_manager",
      status: "warning",
      message: "The packageManager field in package.json names an unknown package manager",
      detail: `Known names: ${PACKAGE_MANAGERS.join(", ")}`,
    };
  }
  if (!packageManager || commandExists(packageManager)) return null;
  return {
    name: "package_manager",
    status: "warning",
    message: `Project requires ${packageManager} but it's not installed`,
    detail: `Install with: npm install -g ${packageManager}`,
  };
}

const pythonCache = new Map<string, boolean>();

/** Whether Python starts. The answer is kept until PATH, the active venv or the project changes. */
function pythonInstalled(basePath: string): boolean {
  if (resolveVenvInterpreter() !== null) return true;
  const key = JSON.stringify([searchPath(), process.env.VIRTUAL_ENV, basePath]);
  let installed = pythonCache.get(key);
  if (installed === undefined) {
    const candidates = process.platform === "win32" ? ["py -3", "python", "python3"] : ["python3", "python"];
    installed = candidates.some((candidate) => {
      const [name, ...args] = candidate.split(" ");
      const program = findProgram(name!);
      if (!program) return false;
      const launch = programLaunch(program, [...args, "--version"]);
      // No time limit, like detectPythonExecutable: a slow first start is waited for once.
      const result = spawnSync(launch.file, launch.args, {
        cwd: basePath,
        env: { ...process.env, ...CHECK_ENV, ...launch.addedEnv },
        windowsVerbatimArguments: launch.windowsVerbatimArguments,
        stdio: "ignore",
      });
      return !result.error && result.status === 0;
    });
    pythonCache.set(key, installed);
  }
  return installed;
}

function checkProjectTools(basePath: string): EnvironmentCheckResult[] {
  const spec = readProjectToolSpec(basePath);
  if (!spec) return [];
  const results: EnvironmentCheckResult[] = [];
  const packageManagerCheck = checkPackageManager(spec.packageManager);
  if (packageManagerCheck) results.push(packageManagerCheck);
  if (spec.needsTsc) {
    results.push({
      name: "typescript",
      status: "warning",
      message: "TypeScript is a dependency but tsc is not available (run npm install)",
    });
  }
  if (spec.needsPython && !pythonInstalled(basePath)) {
    results.push({ name: "python", status: "warning", message: "Project has Python config but python is not installed" });
  }
  if (spec.needsCargo && !commandExists("cargo")) {
    results.push({ name: "cargo", status: "warning", message: "Project has Cargo.toml but cargo is not installed" });
  }
  if (spec.needsGo && !commandExists("go")) {
    results.push({ name: "go", status: "warning", message: "Project has go.mod but go is not installed" });
  }
  return results;
}

function gitOrigin(basePath: string): string | null {
  return tryRun("git", ["remote", "get-url", "origin"], basePath);
}

/**
 * Check git remote reachability.
 */
function checkGitRemote(basePath: string): EnvironmentCheckResult | null {
  // Only check if it's a git repo with a remote
  const remote = gitOrigin(basePath);
  if (!remote) return null;

  // Quick connectivity check with short timeout
  const result = tryRun("git", ["ls-remote", "--exit-code", "origin", "HEAD"], basePath);
  if (result === null) {
    return {
      name: "git_remote",
      status: "warning",
      message: "Git remote 'origin' is unreachable",
      detail: `Remote: ${remote}`,
    };
  }

  return { name: "git_remote", status: "ok", message: "Git remote reachable" };
}

/**
 * Run the build or test script (opt-in slow checks, use the --build and --test flags).
 * Null when the project has no such script. The script gets the unchanged environment.
 */
function runScriptCheck({ name, command, problem }: DoctorCheck, basePath: string): EnvironmentCheckResult | null {
  const notRun = (why: string): EnvironmentCheckResult =>
    ({ name: "check_not_run", status: "error", message: doctorCheckNotRunText(commandsRoot(basePath), name, why) });
  if (problem) return notRun(problem);
  if (!command) return null;
  const [program, ...args] = command.command.split(" ");
  const result = runProgram(program!, args, basePath, {});
  if (!result) return notRun(`${program} cannot be started`);
  if (!result.error && result.status === 0) return { name, status: "ok", message: name === "build" ? "Build passes" : "Tests pass" };
  return name === "build"
    ? { name, status: "error", message: `Build failed — ${command.command} exited non-zero`, detail: "Fix build errors before dispatching work" }
    : { name, status: "warning", message: `Tests failing — ${command.command} exited non-zero`, detail: "Fix failing tests before shipping" };
}

// ── Public API ─────────────────────────────────────────────────────────────

/**
 * Run all environment health checks. Returns structured results for
 * integration with the doctor pipeline.
 */
// ── Async variants ─────────────────────────────────────────────────────────
// The always-on health widget refreshes off the first-paint path, but the sync
// `runEnvironmentChecks` blocks the event loop on its subprocess checks (~300ms,
// and again every 60s). These async siblings run the same checks via non-blocking
// `execFile` and fan the independent ones out concurrently, so the UI thread never
// stalls. The sync API above is unchanged for /gsd doctor and the dashboards.

function tryRunAsync(name: string, args: string[], cwd: string): Promise<string | null> {
  const program = findProgram(name);
  if (!program) return Promise.resolve(null);
  const launch = programLaunch(program, args);
  return new Promise((resolve) => {
    const child = execFile(
      launch.file,
      launch.args,
      {
        cwd,
        env: { ...process.env, ...CHECK_ENV, ...launch.addedEnv },
        windowsVerbatimArguments: launch.windowsVerbatimArguments,
        timeout: CMD_TIMEOUT,
        encoding: "utf-8",
      },
      (err, stdout) => resolve(err ? null : String(stdout).trim()),
    );
    child.on("error", () => resolve(null));
  });
}

async function checkNodeVersionAsync(basePath: string): Promise<EnvironmentCheckResult | null> {
  const required = readPackageEngineNode(basePath);
  if (!required) return null;
  const currentVersion = await tryRunAsync("node", ["--version"], basePath);
  return buildNodeVersionResult(required, currentVersion);
}

async function checkPortConflictsAsync(basePath: string): Promise<EnvironmentCheckResult[]> {
  if (process.platform === "win32") return [];
  const portsToCheck = collectPortsToCheck(basePath);
  if (portsToCheck.size === 0) return [];
  const lsofOut = await tryRunAsync("lsof", ["-nP", "-iTCP", "-sTCP:LISTEN"], basePath);
  return buildPortConflictResults(lsofOut, portsToCheck);
}

async function checkDiskSpaceAsync(basePath: string): Promise<EnvironmentCheckResult | null> {
  if (process.platform === "win32") return null;
  return buildDiskSpaceResult(await tryRunAsync("df", ["-k", "."], basePath));
}

async function checkDockerAsync(basePath: string): Promise<EnvironmentCheckResult | null> {
  if (!hasDockerConfig(basePath)) return null;
  if (!commandExists("docker")) {
    return { name: "docker", status: "warning", message: "Project has Docker files but docker is not installed" };
  }
  const info = await tryRunAsync("docker", ["info", "--format", "{{.ServerVersion}}"], basePath);
  if (!info) {
    return {
      name: "docker",
      status: "warning",
      message: "Docker is installed but daemon is not running",
      detail: "Start Docker Desktop or the docker daemon",
    };
  }
  return { name: "docker", status: "ok", message: `Docker ${info}` };
}

async function checkProjectToolsAsync(basePath: string): Promise<EnvironmentCheckResult[]> {
  const spec = readProjectToolSpec(basePath);
  if (!spec) return [];
  const results: EnvironmentCheckResult[] = [];
  const packageManagerCheck = checkPackageManager(spec.packageManager);
  if (packageManagerCheck) results.push(packageManagerCheck);
  if (spec.needsTsc) {
    results.push({
      name: "typescript",
      status: "warning",
      message: "TypeScript is a dependency but tsc is not available (run npm install)",
    });
  }
  if (spec.needsPython && !pythonInstalled(basePath)) {
    results.push({ name: "python", status: "warning", message: "Project has Python config but python is not installed" });
  }
  if (spec.needsCargo && !commandExists("cargo")) {
    results.push({ name: "cargo", status: "warning", message: "Project has Cargo.toml but cargo is not installed" });
  }
  if (spec.needsGo && !commandExists("go")) {
    results.push({ name: "go", status: "warning", message: "Project has go.mod but go is not installed" });
  }
  return results;
}

/**
 * Non-blocking equivalent of `runEnvironmentChecks` for the health-widget
 * background refresh. Cheap fs checks run inline; the subprocess-backed checks
 * fan out concurrently so the whole suite costs ~max(check), not the sum.
 */
export async function runEnvironmentChecksAsync(basePath: string): Promise<EnvironmentCheckResult[]> {
  const results: EnvironmentCheckResult[] = [];

  // fs-only checks — already cheap and synchronous.
  const depsCheck = checkDependenciesInstalled(basePath);
  if (depsCheck) results.push(depsCheck);
  const envCheck = checkEnvFiles(basePath);
  if (envCheck) results.push(envCheck);

  // subprocess-backed checks — run concurrently, off the event-loop critical path.
  const [nodeCheck, portChecks, diskCheck, dockerCheck, toolChecks] = await Promise.all([
    checkNodeVersionAsync(basePath),
    checkPortConflictsAsync(basePath),
    checkDiskSpaceAsync(basePath),
    checkDockerAsync(basePath),
    checkProjectToolsAsync(basePath),
  ]);

  if (nodeCheck) results.push(nodeCheck);
  results.push(...portChecks);
  if (diskCheck) results.push(diskCheck);
  if (dockerCheck) results.push(dockerCheck);
  results.push(...toolChecks);

  return results;
}

export function runEnvironmentChecks(basePath: string): EnvironmentCheckResult[] {
  const results: EnvironmentCheckResult[] = [];

  const nodeCheck = checkNodeVersion(basePath);
  if (nodeCheck) results.push(nodeCheck);

  const depsCheck = checkDependenciesInstalled(basePath);
  if (depsCheck) results.push(depsCheck);

  const envCheck = checkEnvFiles(basePath);
  if (envCheck) results.push(envCheck);

  results.push(...checkPortConflicts(basePath));

  const diskCheck = checkDiskSpace(basePath);
  if (diskCheck) results.push(diskCheck);

  const dockerCheck = checkDocker(basePath);
  if (dockerCheck) results.push(dockerCheck);

  results.push(...checkProjectTools(basePath));

  // Git remote check can be slow — only run on explicit doctor invocation
  // (not on pre-dispatch gate)

  return results;
}

/**
 * Run environment checks with git remote check included.
 * Use this for explicit /gsd doctor invocations, not pre-dispatch gates.
 */
export function runFullEnvironmentChecks(basePath: string): EnvironmentCheckResult[] {
  requireProjectYes(commandsRoot(basePath));
  const results = runEnvironmentChecks(basePath);

  const remoteCheck = checkGitRemote(basePath);
  if (remoteCheck) results.push(remoteCheck);

  return results;
}

/** `slowChecks` are the build and test checks that the user saw in the question. They take the place of a new look. */
export type SlowCheckOptions = { includeBuild?: boolean; includeTests?: boolean; slowChecks?: DoctorCheck[] };

export function askedChecks(basePath: string, options?: SlowCheckOptions): DoctorCheck[] {
  const names: DoctorCheckName[] = [...(options?.includeBuild ? ["build" as const] : []), ...(options?.includeTests ? ["test" as const] : [])];
  return options?.slowChecks ?? (names.length > 0 ? doctorChecks(basePath, names) : []);
}

function checkNotRun(severity: "error" | "info", message: string): DoctorIssue {
  return { severity, code: "env_check_not_run", scope: "project", unitId: "environment", message, fixable: false };
}

/**
 * What the report says about the build and test checks in a project without the
 * user's yes. A check that the user asked for is an error, so nobody takes it for
 * a pass. Only a package.json without that script needs no check.
 */
function slowChecksNotRun(basePath: string, options?: SlowCheckOptions): DoctorIssue[] {
  const asked = askedChecks(basePath, options);
  if (asked.length > 0) {
    return asked.filter(({ command, problem }) => command || problem)
      .map(({ name, problem }) => checkNotRun("error", doctorCheckNotRunText(commandsRoot(basePath), name, problem)));
  }
  const found = doctorChecks(basePath, ["build", "test"]).some(({ command }) => command);
  return found ? [checkNotRun("info", "Build and test: not run, needs the project yes.")] : [];
}

/**
 * Run slow opt-in checks (build and/or test).
 * These are never run on the pre-dispatch gate — only on explicit /gsd doctor --build/--test.
 */
export function runSlowEnvironmentChecks(basePath: string, options?: SlowCheckOptions): EnvironmentCheckResult[] {
  requireProjectYes(commandsRoot(basePath));
  return askedChecks(basePath, options)
    .map((check) => runScriptCheck(check, basePath))
    .filter((result) => result !== null);
}

/**
 * Convert environment check results to DoctorIssue format for the doctor pipeline.
 */
export function environmentResultsToDoctorIssues(results: EnvironmentCheckResult[]): DoctorIssue[] {
  return results
    .filter(r => r.status !== "ok")
    .map(r => ({
      severity: r.status === "error" ? "error" as const : "warning" as const,
      code: `env_${r.name}` as DoctorIssueCode,
      scope: "project" as const,
      unitId: "environment",
      message: r.detail ? `${r.message} — ${r.detail}` : r.message,
      fixable: false,
    }));
}

/**
 * Integration point for the doctor pipeline. Runs environment checks
 * and appends issues to the provided array.
 */
export async function checkEnvironmentHealth(
  basePath: string,
  issues: DoctorIssue[],
  options?: SlowCheckOptions & { includeRemote?: boolean },
): Promise<void> {
  // A subfolder can have its own `.gsd`, but its commands belong to the checkout.
  const allowed = mayRunProjectCommands(commandsRoot(basePath));
  const results = options?.includeRemote && allowed
    ? runFullEnvironmentChecks(basePath)
    : runEnvironmentChecks(basePath);

  if (!allowed) {
    if (options?.includeRemote && gitOrigin(basePath)) {
      issues.push(checkNotRun("info", "Git remote: not run, needs the project yes."));
    }
    issues.push(...slowChecksNotRun(basePath, options));
  } else if (options?.includeBuild || options?.includeTests) {
    results.push(...runSlowEnvironmentChecks(basePath, options));
  }

  issues.push(...environmentResultsToDoctorIssues(results));
}

/**
 * Format environment check results for display.
 */
export function formatEnvironmentReport(results: EnvironmentCheckResult[]): string {
  if (results.length === 0) return "No environment checks applicable.";

  const lines: string[] = [];
  lines.push("Environment Health:");

  for (const r of results) {
    const icon = r.status === "ok" ? "\u2705" : r.status === "warning" ? "\u26A0\uFE0F" : "\uD83D\uDED1";
    lines.push(`  ${icon} ${r.message}`);
    if (r.detail && r.status !== "ok") {
      lines.push(`     ${r.detail}`);
    }
  }

  return lines.join("\n");
}
