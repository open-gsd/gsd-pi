import { exec as execCb, spawnSync } from 'child_process'
import { createHash } from 'crypto'
import {
  chmodSync,
  createWriteStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from 'fs'
import { arch, homedir, platform } from 'os'
import { join } from 'path'
import { Readable } from 'stream'
import { finished } from 'stream/promises'
import { extractRtkBinary, moveRtkBinary } from './rtk-archive.js'
import { resolveRtkReleaseAsset, RTK_VERSION } from './rtk-release.js'

export { RTK_VERSION }
const RTK_ENV = { ...process.env, RTK_TELEMETRY_DISABLED: '1' }

export function getManagedBinaryPath() {
  const managedBinDir = join(process.env.GSD_HOME || join(homedir(), '.gsd'), 'agent', 'bin')
  return {
    managedBinDir,
    managedBinaryPath: join(managedBinDir, platform() === 'win32' ? 'rtk.exe' : 'rtk'),
  }
}

function sha256File(filePath) {
  const hash = createHash('sha256')
  hash.update(readFileSync(filePath))
  return hash.digest('hex')
}

async function downloadToFile(url, destination) {
  const response = await fetch(url, { headers: { 'User-Agent': 'gsd-pi-installer' } })
  if (!response.ok) throw new Error(`download failed (${response.status})`)
  if (!response.body) throw new Error('no response body')
  const output = createWriteStream(destination)
  await finished(Readable.fromWeb(response.body).pipe(output))
}

export function validateRtkBinary(binaryPath) {
  const result = spawnSync(binaryPath, ['rewrite', 'git status'], {
    encoding: 'utf-8',
    env: RTK_ENV,
    stdio: ['ignore', 'pipe', 'ignore'],
    timeout: 5000,
  })
  return !result.error && result.status === 0 && (result.stdout || '').trim() === 'rtk git status'
}

export function isRtkInstalled() {
  const { managedBinaryPath } = getManagedBinaryPath()
  return existsSync(managedBinaryPath) && validateRtkBinary(managedBinaryPath)
}

export function isChromiumInstalled() {
  // Playwright does not expose a cheap local probe; treat skip env as "handled".
  if (
    process.env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD === '1' ||
    process.env.PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD === 'true'
  ) {
    return true
  }
  return false
}

function describeFetchError(err) {
  const base = err?.message || String(err)
  const cause = err?.cause
  if (!cause) return base
  const code = cause.code || cause.errno
  const causeMsg = cause.message || ''
  const detail = code ? `${code}${causeMsg && causeMsg !== code ? ` — ${causeMsg}` : ''}` : causeMsg
  return detail ? `${base} (${detail})` : base
}

function execCommand(command, opts = {}) {
  return new Promise((res) => {
    execCb(command, { timeout: 300_000, ...opts }, (error, stdout, stderr) => {
      res({ ok: !error, stdout: stdout || '', stderr: stderr || '', error })
    })
  })
}

/**
 * npm install -g --ignore-scripts leaves empty node_modules/* placeholders for
 * hoisted deps (openai, @anthropic-ai/sdk, …). Run npm install in packageRoot
 * to materialize the real packages without re-running lifecycle scripts.
 */

// npm sets these npm_config_* keys in the env of every lifecycle child when a
// global install is in flight. If they leak into this nested install, npm
// reifies it as a global install too and tries to rename/replace its own cwd
// on Windows (EBUSY mid-reify, leaving rename temp dirs behind). This repair
// must always be a local install into packageRoot, so strip them while keeping
// registry/auth configuration (npm_config_registry, *_token, NPM_TOKEN, ...).
// npm reads config env keys case-insensitively (NPM_CONFIG_GLOBAL and
// Npm_Config_Global both count), and `location=global` independently enables
// global mode, so matching is case-insensitive and covers `location` too.
const NESTED_INSTALL_STRIPPED_ENV_KEYS = new Set([
  'npm_config_global',
  'npm_config_global_style',
  'npm_config_location',
  'npm_config_prefix',
])

function nestedInstallEnv() {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (NESTED_INSTALL_STRIPPED_ENV_KEYS.has(key.toLowerCase())) delete env[key]
  }
  return env
}

/**
 * Command that materializes the dependencies in packageRoot.
 *
 * An installed package gets no development packages: nothing we ship loads
 * them. A source checkout keeps them. pnpm-workspace.yaml is never in the
 * tarball, so it tells the two apart.
 *
 * --omit on the command line replaces the user's own `omit` setting instead of
 * adding to it, so that setting is read first and repeated. A user's `include`
 * setting still wins over --omit in npm.
 */
async function repairCommand(packageRoot, env) {
  const command = 'npm install --ignore-scripts'
  if (existsSync(join(packageRoot, 'pnpm-workspace.yaml'))) return command

  const { stdout } = await execCommand('npm config get omit', { cwd: packageRoot, env })
  const userOmit = stdout.trim().split(/[\s,]+/)
  const omit = ['dev', ...['optional', 'peer'].filter((type) => userOmit.includes(type))]
  return [command, ...omit.map((type) => `--omit=${type}`)].join(' ')
}

export async function repairPackageDependencies(packageRoot, { ui, quiet = false } = {}) {
  if (
    process.env.GSD_SKIP_DEP_REPAIR === '1' ||
    process.env.GSD_SKIP_DEP_REPAIR === 'true'
  ) {
    if (!quiet) {
      ui?.skip?.('Dependencies', 'skipped by GSD_SKIP_DEP_REPAIR')
    }
    return
  }

  const pkgJson = join(packageRoot, 'package.json')
  if (!existsSync(pkgJson)) return

  const stop = quiet ? undefined : ui?.start?.('Installing dependencies...')
  const env = nestedInstallEnv()
  const command = await repairCommand(packageRoot, env)
  const result = await execCommand(command, { cwd: packageRoot, env })
  stop?.()

  if (!result.ok) {
    const output = (result.stderr + '\n' + result.stdout).trim()
    const meaningful = output.split('\n')
      .filter((line) => !line.includes('npm warn') && !line.includes('npm WARN') && line.trim())
      .slice(-3)
      .join('; ')
    ui?.warn?.('Dependencies', meaningful || 'npm install failed')
    // On the postinstall path `ui` is null, so the line above is a no-op and the
    // failure would be completely silent — the package then crashes on first run
    // with ERR_MODULE_NOT_FOUND. Always emit an unconditional warning to stderr
    // so an offline/proxy/cert failure is visible at install time.
    if (!ui) {
      console.warn(
        `[gsd] WARNING: failed to materialize runtime dependencies (${meaningful || 'npm install failed'}).\n` +
        `[gsd] The CLI may fail to start. Re-run with network access, or run \`${command}\` inside the gsd-pi package directory.`,
      )
    }
    return
  }

  if (!quiet) {
    ui?.step?.('Dependencies', 'installed')
  }
}

export function linkWorkspacePackages(packageRoot, ui) {
  const scriptPath = join(packageRoot, 'scripts', 'link-workspace-packages.cjs')
  if (!existsSync(scriptPath)) return

  try {
    const result = spawnSync(process.execPath, [scriptPath], {
      cwd: packageRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 30_000,
    })

    if (result.status === 0 && ui) {
      const stderr = (result.stderr || '').toString()
      const linked = stderr.match(/Linked (\d+)/)?.[1]
      const copied = stderr.match(/Copied (\d+)/)?.[1]
      if (linked || copied) {
        const parts = []
        if (linked) parts.push(`${linked} linked`)
        if (copied) parts.push(`${copied} copied`)
        ui.step('Workspace packages', parts.join(', '))
      } else {
        ui.step('Workspace packages', 'up to date')
      }
    }
  } catch { /* non-fatal */ }
}

export async function installChromium({ skip, ui, verifyOnly = false }) {
  if (skip) {
    ui?.skip('Chromium', 'skipped')
    return
  }

  if (verifyOnly && isChromiumInstalled()) {
    ui?.step('Chromium', 'up to date')
    return
  }

  const stop = ui?.start('Installing Chromium...')
  try {
    const result = await execCommand('npx playwright install chromium')
    stop?.()

    if (!result.ok) {
      const output = (result.stderr + '\n' + result.stdout).trim()
      const meaningful = output.split('\n')
        .filter(l => !l.includes('npm warn') && !l.includes('npm WARN') && l.trim())
        .slice(-3)
        .join('; ')
      ui?.warn('Chromium', meaningful || 'install failed — run npx playwright install chromium')
      return
    }

    ui?.step('Chromium installed', 'Playwright')
  } catch (err) {
    stop?.()
    ui?.warn('Chromium', err.message)
  }
}

export async function installRtk({ skip, ui, verifyOnly = false }) {
  if (skip) {
    ui?.skip('RTK', 'disabled')
    return
  }

  const asset = resolveRtkReleaseAsset(platform(), arch())
  if (!asset) {
    ui?.skip('RTK', `unsupported platform ${platform()}-${arch()}`)
    return
  }

  const { managedBinDir, managedBinaryPath } = getManagedBinaryPath()

  if (verifyOnly && isRtkInstalled()) {
    ui?.step('RTK', `v${RTK_VERSION} up to date`)
    return
  }

  if (existsSync(managedBinaryPath) && validateRtkBinary(managedBinaryPath)) {
    ui?.step('RTK', `v${RTK_VERSION} up to date`)
    return
  }

  const stop = ui?.start('Installing RTK...')
  let tempRoot

  try {
    mkdirSync(managedBinDir, { recursive: true })
    tempRoot = mkdtempSync(join(managedBinDir, '.rtk-install-'))
    const archivePath = join(tempRoot, asset.name)
    const extractDir = join(tempRoot, 'extract')
    await downloadToFile(asset.url, archivePath)
    if (sha256File(archivePath) !== asset.sha256) throw new Error(`checksum mismatch for ${asset.name}`)

    const extractedBinary = extractRtkBinary(archivePath, extractDir, platform() === 'win32' ? 'rtk.exe' : 'rtk')
    if (platform() !== 'win32') chmodSync(extractedBinary, 0o755)

    if (!validateRtkBinary(extractedBinary)) {
      throw new Error('binary validation failed')
    }
    await moveRtkBinary(extractedBinary, managedBinaryPath)

    stop?.()
    ui?.step('RTK installed', `v${RTK_VERSION}`)
  } catch (err) {
    stop?.()
    ui?.warn('RTK', describeFetchError(err))
  } finally {
    try {
      if (tempRoot) rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3 })
    } catch {}
  }
}

export async function runPostinstallDeps(packageRoot, { skipChromium, skipRtk, quiet = true }) {
  const ui = quiet ? null : createPlainUi()
  await repairPackageDependencies(packageRoot, { ui, quiet })
  linkWorkspacePackages(packageRoot, ui)
  await installChromium({ skip: skipChromium, ui })
  await installRtk({ skip: skipRtk, ui })
}

export async function runInteractiveDeps(packageRoot, {
  skipChromium,
  skipRtk,
  ui,
  verifyOnly = false,
  promptChromium,
  promptRtk,
}) {
  await repairPackageDependencies(packageRoot, { ui, quiet: false })
  linkWorkspacePackages(packageRoot, ui)

  let installChromiumFlag = skipChromium
  if (!skipChromium && promptChromium) {
    installChromiumFlag = !(await promptChromium())
  }

  let installRtkFlag = skipRtk
  if (!skipRtk && promptRtk) {
    installRtkFlag = !(await promptRtk())
  }

  await installChromium({ skip: installChromiumFlag, ui, verifyOnly: verifyOnly && !installChromiumFlag })
  await installRtk({ skip: installRtkFlag, ui, verifyOnly: verifyOnly && !installRtkFlag })
}

/** Plain stdout UI for postinstall when not quiet. */
export function createPlainUi() {
  const supportsColor = process.stdout.isTTY && !process.env.NO_COLOR
  const c = supportsColor
    ? { cyan: '\x1b[36m', green: '\x1b[32m', yellow: '\x1b[33m', dim: '\x1b[2m', reset: '\x1b[0m' }
    : { cyan: '', green: '', yellow: '', dim: '', reset: '' }

  return {
    step(label, detail) {
      const detailStr = detail ? ` ${c.dim}${detail}${c.reset}` : ''
      process.stdout.write(`  ${c.green}✓${c.reset} ${label}${detailStr}\n`)
    },
    skip(label, reason) {
      process.stdout.write(`  ${c.dim}–${c.reset} ${label} ${c.dim}(${reason})${c.reset}\n`)
    },
    warn(label, detail) {
      const detailStr = detail ? `: ${detail}` : ''
      process.stdout.write(`  ${c.yellow}⚠${c.reset} ${label}${detailStr}\n`)
    },
    start(label) {
      if (!process.stdout.isTTY) {
        process.stdout.write(`  … ${label}\n`)
        return () => {}
      }
      const frames = ['◐', '◓', '◑', '◒']
      let frame = 0
      process.stdout.write(`  ${c.cyan}${frames[0]}${c.reset} ${label}`)
      const interval = setInterval(() => {
        frame = (frame + 1) % frames.length
        process.stdout.write(`\r  ${c.cyan}${frames[frame]}${c.reset} ${label}`)
      }, 100)
      return () => {
        clearInterval(interval)
        if (process.stdout.isTTY) process.stdout.write('\r\x1b[2K')
      }
    },
  }
}

export function createClackUi(p) {
  return {
    step(label, detail) {
      p.log.success(detail ? `${label} ${detail}` : label)
    },
    skip(label, reason) {
      p.log.info(`${label} (${reason})`)
    },
    warn(label, detail) {
      p.log.warn(detail ? `${label}: ${detail}` : label)
    },
    start(label) {
      const s = p.spinner()
      s.start(label)
      return () => s.stop()
    },
  }
}
