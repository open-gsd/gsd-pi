/**
 * Two Git settings that stay on until the user trusts the project. Git takes them
 * from the environment, so they also count for the child processes.
 *
 * - `core.fsmonitor=false`: Git uses no file monitor.
 * - `safe.bareRepository=explicit`, only when the start folder is inside a bare
 *   repository, or when the files cannot be read: Git then uses a bare repository
 *   only when a command names it.
 *
 * `GSD_GIT_LIMITS` is `<index>:<number>:<old GIT_CONFIG_COUNT>`: where our entries
 * are behind those of the user, and what the count was before.
 *
 * `src/loader.ts` imports this file before all others. Import only Node here.
 */
import { accessSync, constants, lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'

const LIMITS = [['core.fsmonitor', 'false'], ['safe.bareRepository', 'explicit']] as const
const MARKER = 'GSD_GIT_LIMITS'

const isMissing = (error: unknown) => ['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')

/** A path that cannot be read counts as present. Only a missing one is absent. */
export function isPresent(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch (error) {
    return !isMissing(error)
  }
}

/** `unknown`: the files cannot be read, so nobody can say what Git does. */
export type GitAnswer = 'yes' | 'no' | 'unknown'

function isValidHead(path: string): GitAnswer {
  try {
    if (lstatSync(path).isSymbolicLink()) return /^refs\/./.test(readlinkSync(path)) ? 'yes' : 'no'
    const kind = statSync(path)
    if (!kind.isFile()) return kind.isDirectory() ? 'no' : 'unknown'
    return /^(ref:[ \t\n\r]*refs\/|[0-9a-fA-F]{40})/.test(readFileSync(path, 'latin1').slice(0, 255)) ? 'yes' : 'no'
  } catch (error) {
    return isMissing(error) ? 'no' : 'unknown'
  }
}

/** Git looks only for the right to search here, not for a folder. */
function isSearchable(path: string): GitAnswer {
  try {
    accessSync(path, constants.X_OK)
    return 'yes'
  } catch (error) {
    if (isMissing(error)) return 'no'
  }
  try {
    return statSync(path).isFile() ? 'no' : 'unknown'
  } catch {
    return 'unknown'
  }
}

/** Whether Git takes `folder` itself for a repository. The same test as in Git: `HEAD`, `objects` and `refs`. */
function isGitDirectory(folder: string): GitAnswer {
  const head = isValidHead(join(folder, 'HEAD'))
  if (head === 'no') return 'no'
  // These say that the other parts are somewhere else.
  if (process.env.GIT_COMMON_DIR || process.env.GIT_OBJECT_DIRECTORY) return 'unknown'
  let common = folder
  try {
    const named = join(folder, 'commondir')
    if (!statSync(named).isFile()) return 'unknown'
    common = resolve(folder, readFileSync(named, 'utf8').replace(/[\r\n]+$/, ''))
  } catch (error) {
    if (!isMissing(error)) return 'unknown'
  }
  const parts = [head, isSearchable(join(common, 'objects')), isSearchable(join(common, 'refs'))]
  return parts.find((part) => part === 'no') ?? parts.find((part) => part === 'unknown') ?? 'yes'
}

/** Whether Git uses `path`, the `.git` of a working tree. It goes on to the parent folder after a broken one. */
function isWorkingTree(path: string): GitAnswer {
  try {
    const kind = statSync(path)
    if (kind.isFile()) return 'yes' // Git uses the folder that it names, or stops.
    return kind.isDirectory() ? isGitDirectory(path) : 'no'
  } catch (error) {
    return isMissing(error) ? 'no' : 'unknown'
  }
}

/** Whether Git uses a bare repository for `folder`. Looks only at files, in the order of Git. */
export function bareRepository(folder: string): GitAnswer {
  let current: string
  try {
    current = realpathSync.native(folder)
  } catch {
    current = resolve(folder)
  }
  let treeInDoubt = false
  let bareInDoubt = false
  for (;; current = dirname(current)) {
    const tree = isWorkingTree(join(current, '.git'))
    if (tree === 'yes') break
    if (tree === 'unknown') treeInDoubt = true
    const own = isGitDirectory(current)
    // Not bare for Git: the folder .git of a working tree, and what it keeps there for worktrees and submodules.
    const inside = /\/\.git($|\/(worktrees|modules)\/)/.test(current.replaceAll(sep, '/'))
    if (own === 'yes' && inside) break
    if (own === 'yes') return treeInDoubt || bareInDoubt ? 'unknown' : 'yes'
    if (own === 'unknown' && !inside) bareInDoubt = true
    if (dirname(current) === current) break
  }
  return bareInDoubt ? 'unknown' : 'no'
}

/**
 * The name of a variable as `env` has it. Windows ignores letter case, and a copy of
 * the environment keeps the spelling of the user, for example `git_config_count`.
 */
function nameIn(env: NodeJS.ProcessEnv, name: string, windows: boolean): string {
  return (windows && Object.keys(env).find((key) => key.toUpperCase() === name)) || name
}

/** Add the first `number` limits behind the user's own entries. */
function add(env: NodeJS.ProcessEnv, number: number, windows: boolean): void {
  const set = (name: string, value: string) => { env[nameIn(env, name, windows)] = value }
  const before = env[nameIn(env, 'GIT_CONFIG_COUNT', windows)]
  // Git reports a count that is not a number. That is for the user to repair.
  if (before !== undefined && !/^\d*$/.test(before)) return
  const index = Number(before ?? 0)
  for (const [offset, [name, value]] of LIMITS.slice(0, number).entries()) {
    set(`GIT_CONFIG_KEY_${index + offset}`, name)
    set(`GIT_CONFIG_VALUE_${index + offset}`, value)
  }
  set('GIT_CONFIG_COUNT', String(index + number))
  set(MARKER, `${index}:${number}:${before ?? 'unset'}`)
}

const onWindows = process.platform === 'win32'

/** Limit Git for a process that works in `folder`. Limits that are already there are replaced. */
export function limitGit(env: NodeJS.ProcessEnv, folder: string, windows = onWindows): void {
  liftGitLimits(env, windows)
  add(env, bareRepository(folder) === 'no' ? 1 : 2, windows)
}

/**
 * Remove exactly what `limitGit` added. Changes nothing and returns false when
 * something else was added or changed since then.
 */
export function liftGitLimits(env: NodeJS.ProcessEnv, windows = onWindows): boolean {
  const own = (name: string) => nameIn(env, name, windows)
  const marker = /^(\d+):([12]):(unset|\d*)$/.exec(env[own(MARKER)] ?? '')
  if (!marker) return false
  const [index, number, before] = [Number(marker[1]), Number(marker[2]), marker[3]]
  const count = own('GIT_CONFIG_COUNT')
  if (env[count] !== String(index + number) || index !== (before === 'unset' ? 0 : Number(before))) return false
  const added = LIMITS.slice(0, number).map(([name, value], offset) => ({
    key: own(`GIT_CONFIG_KEY_${index + offset}`), name, valueKey: own(`GIT_CONFIG_VALUE_${index + offset}`), value,
  }))
  if (!added.every(({ key, name, valueKey, value }) => env[key] === name && env[valueKey] === value)) return false
  for (const { key, valueKey } of added) {
    delete env[key]
    delete env[valueKey]
  }
  if (before === 'unset') delete env[count]
  else env[count] = before
  delete env[own(MARKER)]
  return true
}

/** Delete all `GIT_*` variables of `env`, and put the limits back. */
export function deleteGitVariables(env: NodeJS.ProcessEnv, windows = onWindows): void {
  for (const key of Object.keys(env)) {
    if ((windows ? key.toUpperCase() : key).startsWith('GIT_')) delete env[key]
  }
  const number = /^\d+:([12]):/.exec(env[nameIn(env, MARKER, windows)] ?? '')?.[1]
  if (number) add(env, Number(number), windows)
}

// GSD keeps copies of its environment for Git, one for each loaded copy of
// git-constants.ts. A change must reach all of them.
const COPIES = Symbol.for('gsd.gitEnvironments')
const shared = globalThis as typeof globalThis & { [COPIES]?: Set<NodeJS.ProcessEnv> }
const environments = shared[COPIES] ??= new Set([process.env])

/** `env` follows the limits of this process from now on. */
export function followGitLimits(env: NodeJS.ProcessEnv): void {
  environments.add(env)
}

/** Limit Git in this process, which works in `folder`. */
export function limitGitHere(folder: string): void {
  for (const env of environments) limitGit(env, folder)
}

/**
 * End the limits in this process, after a yes of the user for its project. It does
 * not matter how the yes came: an answer, a flag, a saved answer, or the claim of
 * a parent process. A yes that GSD gives by itself must not come here.
 */
export function liftGitLimitsHere(): void {
  for (const env of environments) liftGitLimits(env)
}

/** The first step of every start. */
export function startGitLimits(): void {
  limitGitHere(process.cwd())
}
