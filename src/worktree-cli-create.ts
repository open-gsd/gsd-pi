import chalk from 'chalk'
import { enterWorktreeSession, type WorktreeSessionRuntime } from './worktree-cli-session.js'

export interface WorktreeCreateDependencies {
  createWorktree: (basePath: string, name: string) => { path: string; branch: string }
  runWorktreePostCreateHook: (basePath: string, wtPath: string) => { message: string } | null
}

export type WorktreeCreateRuntime = WorktreeSessionRuntime

/** `beforeHook` runs when the files of the worktree exist, before its hook starts. */
export async function createAndEnterWorktree(
  deps: WorktreeCreateDependencies,
  basePath: string,
  name: string,
  beforeHook?: (worktree: string) => Promise<unknown>,
  runtime?: WorktreeCreateRuntime,
): Promise<void> {
  const info = deps.createWorktree(basePath, name)
  await beforeHook?.(info.path)
  const hookProblem = deps.runWorktreePostCreateHook(basePath, info.path)
  if (hookProblem) {
    const writeStderr = runtime?.writeStderr ?? ((message: string) => process.stderr.write(message))
    writeStderr(chalk.yellow(`[gsd] ${hookProblem.message}\n`))
  }

  enterWorktreeSession({ name, path: info.path, branch: info.branch }, basePath, 'Created', runtime)
}
