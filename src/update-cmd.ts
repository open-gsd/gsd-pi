import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { agentDir as defaultAgentDir } from './app-paths.js'
import { initResources } from './resource-loader.js'
import { buildClaudeRuntimeFloorAdvisory } from './resources/shared/claude-runtime-floor.js'
import { reconcileGsdBrowserPathAfterInstall } from './resources/shared/gsd-browser-path-sync.js'
import {
  compareSemver,
  fetchLatestVersionFromRegistry,
  GSD_BROWSER_PACKAGE_NAME,
  GSD_BROWSER_REGISTRY_URL,
  GSD_PI_PACKAGE_NAME,
  pickHigherVersion,
  resolveGsdBrowserPathVersion,
  resolveInstallCommand,
  resolveInstalledPackageVersion,
} from './update-check.js'
import { runInstallCommand } from './resources/shared/package-manager-detection.js'

const NPM_PACKAGE = GSD_PI_PACKAGE_NAME

interface RunUpdateOptions {
  agentDir?: string
  skillsDir?: string
  target?: string
  /** Positional args after the target (e.g. an unexpected value after `--models`) */
  extraArgs?: string[]
}

function formatCurrentVersion(version: string | null): string {
  return version ? `v${version}` : 'unknown'
}

function printClaudeRuntimeFloorAdvisory(agentDir: string): void {
  let advisory: string | null = null
  try {
    advisory = buildClaudeRuntimeFloorAdvisory({
      agentDir,
      cwd: process.cwd(),
    })
  } catch {
    return
  }
  if (advisory) {
    const yellow = '\x1b[33m'
    const reset = '\x1b[0m'
    process.stdout.write(`${yellow}${advisory}${reset}\n`)
  }
}

// ---------------------------------------------------------------------------
// `gsd update --models` — retired standalone model-catalog download
// ---------------------------------------------------------------------------

function printModelsUpdateRetired(): void {
  process.stdout.write(
    'The model list ships with each GSD release and is no longer downloaded separately. ' +
    'Run `gsd update` for the latest release, or add missing models by hand in ~/.gsd/agent/models.json.\n',
  )
}

async function runBrowserUpdate(): Promise<void> {
  const bundled = resolveInstalledPackageVersion(GSD_BROWSER_PACKAGE_NAME)
  const current = pickHigherVersion(bundled, resolveGsdBrowserPathVersion())
  const bold = '\x1b[1m'
  const dim = '\x1b[2m'
  const green = '\x1b[32m'
  const yellow = '\x1b[33m'
  const reset = '\x1b[0m'

  process.stdout.write(`${dim}Current gsd-browser version:${reset} ${formatCurrentVersion(current)}\n`)
  process.stdout.write(`${dim}Checking npm registry...${reset}\n`)

  const latest = await fetchLatestVersionFromRegistry(GSD_BROWSER_REGISTRY_URL)
  if (!latest) {
    process.stderr.write(`${yellow}Failed to reach npm registry.${reset}\n`)
    process.exit(1)
  }

  process.stdout.write(`${dim}Latest gsd-browser version:${reset}  v${latest}\n`)

  if (current && compareSemver(latest, current) <= 0) {
    process.stdout.write(`${green}gsd-browser is already up to date.${reset}\n`)
    return
  }

  process.stdout.write(`${dim}Updating gsd-browser:${reset} ${formatCurrentVersion(current)} → ${bold}v${latest}${reset}\n`)

  const installCmd = resolveInstallCommand(`${GSD_BROWSER_PACKAGE_NAME}@latest`)
  try {
    runInstallCommand(installCmd, 'inherit')
    process.stdout.write(`\n${green}${bold}Updated gsd-browser to v${latest}${reset}\n`)

    let reconcile: ReturnType<typeof reconcileGsdBrowserPathAfterInstall> | null = null
    try {
      reconcile = reconcileGsdBrowserPathAfterInstall({
        latestVersion: latest,
        compareSemver,
        resolvePathVersion: resolveGsdBrowserPathVersion,
      })
    } catch {
      // Reconciliation is best-effort: the install above already succeeded,
      // so a reconcile failure must not flip the result to "Update failed".
      reconcile = null
    }
    if (reconcile?.action === 'synced' && reconcile.message) {
      process.stdout.write(`${green}${reconcile.message}${reset}\n`)
    }

    const newPathVersion = resolveGsdBrowserPathVersion()
    if (!newPathVersion || compareSemver(newPathVersion, latest) < 0) {
      const guidance = reconcile?.message
        ?? `${dim}Ensure the npm global bin directory is on your PATH so MCP automation uses the updated binary.${reset}`
      process.stdout.write(`${yellow}Note:${reset} ${guidance}\n`)
    }
  } catch {
    process.stderr.write(`\n${yellow}gsd-browser update failed. Try manually: ${installCmd}${reset}\n`)
    process.exit(1)
  }
}

/**
 * Version of the installed `packageName` manifest, anchored at the running
 * executable instead of package self-resolution: after a successful upgrade
 * the global bin (npm/bun) or its retargeted symlink (pnpm) resolves to the
 * new install, whereas self-resolution from the already-running module can
 * still find pnpm's retained old content directory and report a stale version
 * for an upgrade that actually succeeded (#2435).
 * Walks up from the entry script until a package.json whose `name` matches,
 * skipping unrelated manifests. Returns null when unreadable.
 */
function resolveRunningPackageVersion(packageName: string): string | null {
  const entry = process.argv[1]
  if (!entry) return null
  try {
    let dir = dirname(realpathSync(entry))
    for (let depth = 0; depth < 32; depth++) {
      const manifestPath = join(dir, 'package.json')
      if (existsSync(manifestPath)) {
        try {
          const pkg = JSON.parse(readFileSync(manifestPath, 'utf-8')) as { name?: unknown; version?: unknown }
          if (pkg.name === packageName && typeof pkg.version === 'string') return pkg.version
        } catch {
          // Unreadable/invalid manifest: keep walking.
        }
      }
      const parent = dirname(dir)
      if (parent === dir) return null
      dir = parent
    }
    return null
  } catch {
    return null
  }
}

export async function runUpdate(options: RunUpdateOptions = {}): Promise<void> {
  if (options.target === 'browser' || options.target === 'gsd-browser') {
    await runBrowserUpdate()
    return
  }
  if (options.target === '--models') {
    if (options.extraArgs && options.extraArgs.length > 0) {
      process.stderr.write(`gsd update --models does not take a value: ${options.extraArgs.join(' ')}\n`)
      process.stderr.write('Usage: gsd update [browser]\n')
      process.exit(1)
    }
    printModelsUpdateRetired()
    return
  }
  if (options.target) {
    process.stderr.write(`Unknown update target: ${options.target}\n`)
    process.stderr.write('Usage: gsd update [browser]\n')
    process.exit(1)
  }

  const current = process.env.GSD_VERSION || '0.0.0'
  const bold = '\x1b[1m'
  const dim = '\x1b[2m'
  const green = '\x1b[32m'
  const yellow = '\x1b[33m'
  const reset = '\x1b[0m'

  process.stdout.write(`${dim}Current version:${reset} v${current}\n`)
  process.stdout.write(`${dim}Checking npm registry...${reset}\n`)

  const latest = await fetchLatestVersionFromRegistry()
  if (!latest) {
    process.stderr.write(`${yellow}Failed to reach npm registry.${reset}\n`)
    process.exit(1)
  }

  process.stdout.write(`${dim}Latest version:${reset}  v${latest}\n`)

  if (compareSemver(latest, current) <= 0) {
    process.stdout.write(`${green}Already up to date.${reset}\n`)
    initResources(options.agentDir ?? defaultAgentDir, options.skillsDir)
    printClaudeRuntimeFloorAdvisory(options.agentDir ?? defaultAgentDir)
    return
  }

  process.stdout.write(`${dim}Updating:${reset} v${current} → ${bold}v${latest}${reset}\n`)

  const installCmd = resolveInstallCommand(`${NPM_PACKAGE}@latest`)
  try {
    runInstallCommand(installCmd, 'inherit')
  } catch {
    process.stderr.write(`\n${yellow}Update failed. Try manually: ${installCmd}${reset}\n`)
    process.exit(1)
  }
  // The installer can exit 0 while silently failing to change the installed
  // package (e.g. the #2435 Windows EBUSY mid-reify). Re-read the installed
  // manifest before claiming success.
  const installed = resolveRunningPackageVersion(NPM_PACKAGE)
  if (!installed || compareSemver(latest, installed) > 0) {
    process.stderr.write(
      `\n${yellow}Update incomplete: expected v${latest} but the installed ${NPM_PACKAGE} is ${installed ? `v${installed}` : 'unreadable'}.${reset}\n`,
    )
    process.stderr.write(`${yellow}Try manually: ${installCmd}${reset}\n`)
    process.exit(1)
  }
  process.stdout.write(`\n${green}${bold}Updated to v${latest}${reset}\n`)
  printClaudeRuntimeFloorAdvisory(options.agentDir ?? defaultAgentDir)
}
