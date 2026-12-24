import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, chmodSync } from "node:fs";
import { createWriteStream } from "node:fs";
import { arch as osArch } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { finished } from "node:stream/promises";
import { extractRtkBinary } from "../scripts/install/rtk-archive.js";
import {
  GSD_RTK_DISABLED_ENV,
  GSD_RTK_PATH_ENV,
  RTK_TELEMETRY_DISABLED_ENV,
  applyRtkProcessEnv,
  buildRtkEnv,
  getManagedRtkDir,
  getPathValue,
  getRtkBinaryName,
  isTruthy,
  isRtkEnabled,
  prependPathEntry,
  resolveSystemRtkPath,
} from "./rtk-shared.js";

const RTK_VERSION = "0.33.1";
export const GSD_SKIP_RTK_INSTALL_ENV = "GSD_SKIP_RTK_INSTALL";
export {
  GSD_RTK_DISABLED_ENV,
  GSD_RTK_PATH_ENV,
  buildRtkEnv,
  getManagedRtkDir,
  prependPathEntry,
};

const RTK_REPO = "rtk-ai/rtk";
const RTK_REWRITE_TIMEOUT_MS = 5_000;

export interface EnsureRtkOptions {
  targetDir?: string;
  allowDownload?: boolean;
  env?: NodeJS.ProcessEnv;
  pathValue?: string;
  releaseVersion?: string;
  log?: (message: string) => void;
}

export interface EnsureRtkResult {
  enabled: boolean;
  supported: boolean;
  available: boolean;
  source: "disabled" | "unsupported" | "managed" | "system" | "downloaded" | "missing";
  binaryPath?: string;
  reason?: string;
}

function getManagedRtkPath(
  platform: NodeJS.Platform = process.platform,
  targetDir: string = getManagedRtkDir(),
): string {
  return join(targetDir, getRtkBinaryName(platform));
}

export function resolveRtkAssetName(
  platform: NodeJS.Platform,
  arch: string,
  version: string = RTK_VERSION,
): string | null {
  void version;
  if (platform === "darwin" && arch === "arm64") return "rtk-aarch64-apple-darwin.tar.gz";
  if (platform === "darwin" && arch === "x64") return "rtk-x86_64-apple-darwin.tar.gz";
  if (platform === "linux" && arch === "arm64") return "rtk-aarch64-unknown-linux-gnu.tar.gz";
  if (platform === "linux" && arch === "x64") return "rtk-x86_64-unknown-linux-musl.tar.gz";
  if (platform === "win32" && arch === "x64") return "rtk-x86_64-pc-windows-msvc.zip";
  return null;
}

function getReleaseBaseUrl(version: string): string {
  return `https://github.com/${RTK_REPO}/releases/download/v${version}`;
}

function getChecksumsUrl(version: string): string {
  return `${getReleaseBaseUrl(version)}/checksums.txt`;
}

function buildAssetUrl(version: string, assetName: string): string {
  return `${getReleaseBaseUrl(version)}/${assetName}`;
}

function parseChecksums(content: string): Map<string, string> {
  const checksums = new Map<string, string>();
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = line.match(/^([a-f0-9]{64})\s+(.+)$/i);
    if (!match) continue;
    checksums.set(match[2], match[1].toLowerCase());
  }
  return checksums;
}

function sha256File(path: string): string {
  const hash = createHash("sha256");
  hash.update(readFileSync(path));
  return hash.digest("hex");
}

async function downloadToFile(url: string, destination: string): Promise<void> {
  const response = await fetch(url, {
    headers: { "User-Agent": "gsd-pi-rtk" },
  });

  if (!response.ok) {
    throw new Error(`download failed (${response.status}) for ${url}`);
  }
  if (!response.body) {
    throw new Error(`download returned no body for ${url}`);
  }

  const output = createWriteStream(destination);
  await finished(Readable.fromWeb(response.body as never).pipe(output));
}

export interface ResolveRtkBinaryPathOptions {
  binaryPath?: string;
  env?: NodeJS.ProcessEnv;
  pathValue?: string;
  platform?: NodeJS.Platform;
  targetDir?: string;
}

export function resolveRtkBinaryPath(options: ResolveRtkBinaryPathOptions = {}): string | null {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;

  if (options.binaryPath) return options.binaryPath;
  const explicitPath = env[GSD_RTK_PATH_ENV];
  if (explicitPath && existsSync(explicitPath)) {
    return explicitPath;
  }

  const managedPath = getManagedRtkPath(platform, options.targetDir ?? getManagedRtkDir(env));
  if (existsSync(managedPath)) {
    return managedPath;
  }
  // On Windows, also check for rtk.cmd in the managed dir (used by test fake RTK
  // and any wrapper-style installs where a .cmd launcher accompanies the binary).
  if (platform === "win32") {
    const managedDir = options.targetDir ?? getManagedRtkDir(env);
    const managedCmd = join(managedDir, "rtk.cmd");
    if (existsSync(managedCmd)) {
      return managedCmd;
    }
  }

  return resolveSystemRtkPath(options.pathValue ?? getPathValue(env), platform);
}

export interface RewriteCommandOptions {
  binaryPath?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  spawnSyncImpl?: typeof spawnSync;
}

export function rewriteCommandWithRtk(command: string, options: RewriteCommandOptions = {}): string {
  if (!command.trim()) return command;
  if (!isRtkEnabled(options.env ?? process.env)) return command;

  const env = options.env ?? process.env;
  const binaryPath = resolveRtkBinaryPath({
    env,
    binaryPath: options.binaryPath,
  });

  if (!binaryPath) return command;

  const run = options.spawnSyncImpl ?? spawnSync;
  const result = run(binaryPath, ["rewrite", command], {
    encoding: "utf-8",
    env: buildRtkEnv(options.env ?? process.env),
    stdio: ["ignore", "pipe", "ignore"],
    timeout: options.timeoutMs ?? RTK_REWRITE_TIMEOUT_MS,
    // .cmd/.bat wrappers (used by fake-rtk in tests) require shell:true on Windows
    shell: /\.(cmd|bat)$/i.test(binaryPath),
  });

  if (result.error) return command;
  if (result.status !== 0 && result.status !== 3) return command;

  const rewritten = (result.stdout ?? "").trimEnd();
  return rewritten || command;
}

export interface ValidateRtkBinaryOptions {
  spawnSyncImpl?: typeof spawnSync;
  env?: NodeJS.ProcessEnv;
}

export type ValidateRtkBinaryResult = { valid: true } | { valid: false; error: string };

function trimSpawnOutput(output: string | Buffer | null | undefined): string {
  return output?.toString().trim() ?? "";
}

export function validateRtkBinary(binaryPath: string, options: ValidateRtkBinaryOptions = {}): ValidateRtkBinaryResult {
  const run = options.spawnSyncImpl ?? spawnSync;
  const result = run(binaryPath, ["rewrite", "git status"], {
    encoding: "utf-8",
    env: buildRtkEnv(options.env ?? process.env),
    stdio: ["ignore", "pipe", "pipe"],
    timeout: RTK_REWRITE_TIMEOUT_MS,
  });

  if (result.error) return { valid: false, error: result.error.message };
  if (result.status !== 0) {
    const stderr = trimSpawnOutput(result.stderr);
    return { valid: false, error: stderr || `exit code ${result.status ?? "unknown"}` };
  }

  const stdout = trimSpawnOutput(result.stdout);
  if (stdout !== "rtk git status") {
    return { valid: false, error: stdout ? `unexpected output: ${stdout}` : "unexpected empty output" };
  }

  return { valid: true };
}

export async function ensureRtkAvailable(options: EnsureRtkOptions = {}): Promise<EnsureRtkResult> {
  const env = options.env ?? process.env;
  if (!isRtkEnabled(env)) {
    return { enabled: false, supported: true, available: false, source: "disabled", reason: `${GSD_RTK_DISABLED_ENV} is set` };
  }
  if (isTruthy(env[GSD_SKIP_RTK_INSTALL_ENV])) {
    const configuredPath = env[GSD_RTK_PATH_ENV];
    if (configuredPath && existsSync(configuredPath)) {
      return { enabled: true, supported: true, available: true, source: "managed", binaryPath: configuredPath };
    }
    return { enabled: true, supported: true, available: false, source: "missing", reason: `${GSD_SKIP_RTK_INSTALL_ENV} is set` };
  }

  const targetDir = options.targetDir ?? getManagedRtkDir(env);
  const managedPath = getManagedRtkPath(process.platform, targetDir);

  if (existsSync(managedPath)) {
    const managedValidation = validateRtkBinary(managedPath, { env });
    if (managedValidation.valid) {
      return { enabled: true, supported: true, available: true, source: "managed", binaryPath: managedPath };
    }
  }

  const systemPath = resolveSystemRtkPath(options.pathValue ?? getPathValue(env));
  if (systemPath) {
    const systemValidation = validateRtkBinary(systemPath, { env });
    if (systemValidation.valid) {
      return { enabled: true, supported: true, available: true, source: "system", binaryPath: systemPath };
    }
  }

  const version = options.releaseVersion ?? RTK_VERSION;
  const assetName = resolveRtkAssetName(process.platform, osArch(), version);
  if (!assetName) {
    return {
      enabled: true,
      supported: false,
      available: false,
      source: "unsupported",
      reason: `RTK release asset unavailable for ${process.platform}/${osArch()}`,
    };
  }

  if (options.allowDownload === false) {
    return { enabled: true, supported: true, available: false, source: "missing", reason: "download disabled" };
  }

  let tempRoot: string | undefined;
  try {
    mkdirSync(targetDir, { recursive: true });
    tempRoot = mkdtempSync(join(targetDir, ".rtk-install-"));
    const archivePath = join(tempRoot, assetName);
    const extractDir = join(tempRoot, "extract");
    const checksumsUrl = getChecksumsUrl(version);
    const checksumsResponse = await fetch(checksumsUrl, { headers: { "User-Agent": "gsd-pi-rtk" } });
    if (!checksumsResponse.ok) {
      throw new Error(`failed to fetch RTK checksums (${checksumsResponse.status})`);
    }
    const checksums = parseChecksums(await checksumsResponse.text());
    const expectedSha = checksums.get(assetName);
    if (!expectedSha) {
      throw new Error(`missing checksum for ${assetName}`);
    }

    await downloadToFile(buildAssetUrl(version, assetName), archivePath);
    const actualSha = sha256File(archivePath);
    if (actualSha !== expectedSha) {
      throw new Error(`checksum mismatch for ${assetName}`);
    }

    const extractedBinary = extractRtkBinary(archivePath, extractDir, getRtkBinaryName(process.platform));
    if (process.platform !== "win32") {
      chmodSync(extractedBinary, 0o755);
    }

    const downloadedValidation = validateRtkBinary(extractedBinary, { env });
    if (!downloadedValidation.valid) {
      throw new Error(`downloaded RTK binary failed validation: ${downloadedValidation.error}`);
    }
    renameSync(extractedBinary, managedPath);

    options.log?.(`installed RTK ${version} to ${managedPath}`);
    return { enabled: true, supported: true, available: true, source: "downloaded", binaryPath: managedPath };
  } catch (error) {
    options.log?.(`RTK install skipped: ${error instanceof Error ? error.message : String(error)}`);
    return {
      enabled: true,
      supported: true,
      available: false,
      source: "missing",
      reason: error instanceof Error ? error.message : String(error),
    };
  } finally {
    // best-effort: on Windows the extracted files can be held briefly by
    // AV/indexers; EPERM here must not escape over the real result
    try {
      if (tempRoot) rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3 });
    } catch { /* best-effort */ }
  }
}

export async function bootstrapRtk(options: EnsureRtkOptions = {}): Promise<EnsureRtkResult> {
  const result = await ensureRtkAvailable(options);
  applyRtkProcessEnv(process.env);
  if (result.binaryPath) {
    process.env[GSD_RTK_PATH_ENV] = result.binaryPath;
  }
  return result;
}
