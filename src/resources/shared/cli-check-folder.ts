/**
 * Where GSD runs the version and sign-in checks of other agent programs
 * (Claude Code, Cursor, Gemini CLI, Antigravity).
 *
 * Such a program reads the folder that it starts in. In a project with a yes the
 * checks start there, like a turn. Everywhere else they start in an empty folder
 * of GSD. The home folder of the user and the sign-in do not change.
 */
import { accessSync, chmodSync, constants, existsSync, lstatSync, mkdirSync, mkdtempSync, realpathSync, rmdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join, relative, sep } from 'node:path'
import { gsdHome } from '../extensions/gsd/gsd-home.js'
import { isProjectTrusted, projectTrust } from './project-trust.js'

function inTrustedProject(): boolean {
  try {
    return isProjectTrusted(process.cwd())
  } catch {
    // The current folder is gone.
    return false
  }
}

/** Variables that name the folder where GSD, a shell or a package runner started. */
const FOLDER_VARIABLES = ['PWD', 'OLDPWD', 'INIT_CWD', 'GSD_PROJECT_ROOT']

/** True for `folder` itself and everything in it. Both are real paths. */
function isInside(path: string, folder: string): boolean {
  const way = relative(folder, path)
  return way !== '..' && !way.startsWith(`..${sep}`) && !isAbsolute(way)
}

/**
 * Makes the folder ready for a check. Throws when it is a link, or inside a folder where GSD
 * works. The home folder and the folders above it do not count as such a folder.
 */
function prepareCheckFolder(folder: string): void {
  mkdirSync(folder, { recursive: true, mode: 0o700 })
  const stat = lstatSync(folder)
  // On Windows also a junction.
  if (stat.isSymbolicLink()) throw new Error('it is a link')
  // The folder must not be inside the project, unless that is the home folder or above it.
  // Take the root from the decision: to look for it here could start Git, and that blocks
  // the terminal.
  const real = realpathSync.native(folder)
  const home = existsSync(homedir()) ? realpathSync.native(homedir()) : undefined
  const current = process.cwd()
  for (const project of [current, projectTrust(current)?.root, process.env.GSD_PROJECT_ROOT]) {
    if (!project || !existsSync(project)) continue
    const realProject = realpathSync.native(project)
    // The home folder and what is above it are the same for every start, and they are the user's own.
    if (home && isInside(home, realProject)) continue
    if (isInside(real, realProject)) throw new Error('it is inside the folder where gsd works')
  }
  // For this user only. The rights of an older folder are cut, never added to.
  if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) chmodSync(folder, stat.mode & 0o700)
  accessSync(folder, constants.R_OK | constants.X_OK)
  // Really write: on Windows access() does not know the access lists.
  rmdirSync(mkdtempSync(join(folder, 'write-')))
}

/**
 * Options for the start of a check, to be spread over the caller's own. Empty with
 * a yes. Throws when the check folder cannot be used: then the check must not run.
 */
export function cliCheckOptions(env: NodeJS.ProcessEnv = process.env): { cwd?: string; env?: NodeJS.ProcessEnv } {
  if (inTrustedProject()) return {}
  const cwd = join(gsdHome(), 'cli-checks')
  try {
    prepareCheckFolder(cwd)
  } catch (error) {
    const reason = (error as NodeJS.ErrnoException).code ?? (error as Error).message
    throw new Error(`Could not check Claude Code, Cursor, Gemini CLI and Antigravity: GSD cannot use the folder ${cwd} (${reason}).`)
  }
  // Windows does not look at the letter case of a name.
  const key = (name: string) => process.platform === 'win32' ? name.toUpperCase() : name
  const kept = Object.entries(env).filter(([name]) => !FOLDER_VARIABLES.includes(key(name)))
  return { cwd, env: { ...Object.fromEntries(kept), PWD: cwd } }
}

/**
 * Why no check can run now, or undefined. Nothing is known about the programs
 * then: they are unchecked, see uncheckedProviders().
 */
export function cliCheckProblem(): string | undefined {
  try {
    cliCheckOptions()
    return undefined
  } catch (error) {
    return (error as Error).message
  }
}

/**
 * Installed programs whose check gave no answer, by provider id, with the name for
 * the user. They count as not ready, like a program without a sign-in. Only the start
 * looks here: a replacement of the saved model is not saved then. One map per process,
 * because the extensions can be loaded apart from the CLI.
 */
export function uncheckedProviders(): Map<string, string> {
  const shared = globalThis as { [key: symbol]: Map<string, string> | undefined }
  return (shared[Symbol.for('gsd.uncheckedProviders')] ??= new Map())
}

/**
 * Notes the result of a check. `answered` means that the program said whether it is
 * signed in, or that it is not installed. With a yes for the project all stays as before.
 */
export function noteCheck(provider: string, name: string, answered: boolean): void {
  if (answered || inTrustedProject()) uncheckedProviders().delete(provider)
  else uncheckedProviders().set(provider, name)
}

/** One line about all checks without an answer, or undefined. */
export function uncheckedProvidersText(): string | undefined {
  const names = [...uncheckedProviders().values()]
  if (names.length === 0) return undefined
  const problem = cliCheckProblem() ?? `Could not check the sign-in of ${names.join(', ')}: no clear answer from the program.`
  return `${problem} At this start GSD does not offer the models of a program that it could not check.`
}
