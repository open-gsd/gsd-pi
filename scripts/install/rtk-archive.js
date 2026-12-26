import { spawnSync } from 'node:child_process'
import { lstatSync, mkdirSync, realpathSync, renameSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

function systemTar() {
  if (process.platform === 'darwin') return '/usr/bin/tar'
  if (process.platform !== 'win32') return 'tar'

  const root = process.env.SystemRoot
  if (!root || !/^[a-z]:[\\/]/i.test(root)) {
    throw new Error('RTK archive: system tar is unavailable (Windows SystemRoot is missing or invalid)')
  }
  return join(root, 'System32', 'tar.exe')
}

function runTar(tar, args, failureMessage) {
  const result = spawnSync(tar, args, {
    encoding: 'utf8',
    timeout: 30_000,
    windowsHide: true,
  })
  if (result.error?.code === 'ENOENT') {
    throw new Error(`RTK archive: system tar is unavailable (${tar})`)
  }
  if (result.error || result.status !== 0) {
    const detail = result.error?.message || result.stderr?.trim()
    throw new Error(detail ? `${failureMessage}: ${detail}` : failureMessage)
  }
  return result.stdout
}

// The pinned RTK archives contain one root-level executable on every platform.
export function extractRtkBinary(archivePath, extractDir, binaryName) {
  const tar = systemTar()
  const entries = runTar(tar, ['-tf', archivePath], 'Could not read RTK archive')
  if (entries.replaceAll('\r\n', '\n') !== `${binaryName}\n`) {
    throw new Error(`RTK archive must contain exactly ${binaryName}`)
  }

  mkdirSync(extractDir)
  runTar(tar, ['-xokf', archivePath, '-C', extractDir, '--', binaryName], 'Could not extract RTK archive')
  const binaryPath = join(extractDir, binaryName)
  const file = lstatSync(binaryPath, { throwIfNoEntry: false })
  if (!file?.isFile() || file.nlink !== 1 || dirname(realpathSync(binaryPath)) !== realpathSync(extractDir)) {
    throw new Error(`RTK archive must provide ${binaryName} as a regular file inside the extraction directory`)
  }
  return binaryPath
}

export async function moveRtkBinary(source, destination) {
  const retryDelays = process.platform === 'win32' ? [100, 200, 400, 800] : []
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(source, destination)
      return
    } catch (error) {
      const retryDelay = retryDelays[attempt]
      if (retryDelay === undefined || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error
      await delay(retryDelay)
    }
  }
}
