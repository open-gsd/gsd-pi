/**
 * Decides whether the user trusts a project folder.
 *
 * Contract:
 * - `decideProjectTrust` runs before GSD loads project files that need a yes. Order:
 *   the flag of this run, the saved answer for exactly this root, else not
 *   trusted. The first decision for a root stands until the user answers, so read
 *   all flags before the first call. It writes nothing. Only
 *   `source: 'undecided'` may lead to a question.
 * - `answerProjectTrust` stores the answer to that question, for this run or
 *   also on disk, and only for the root that the question named. When it returns
 *   null, decide again, and ask again only when that decision is `undecided`.
 * - All other code asks `isProjectTrusted` with the folder that owns the file
 *   or command. Without a decision for the root of that folder it is false.
 * - `projectTrustChildArgs` gives the arguments for a child process. The child
 *   decides: it looks for its own root in its own process. A yes for this run
 *   travels as `--approve-for <root>`, and a child with another root ignores it.
 *   A saved yes does not travel, the child reads it itself. A no of this run goes to
 *   every child. A saved no does too, except to a root with its own yes in this process.
 * - The root is the folder whose `.gsd` GSD uses, as `gsdRoot()` says. It counts
 *   only when the files show that `folder` belongs to it: it is the same folder,
 *   a parent in the same repository, or the project whose repository confirms
 *   `folder` as a worktree that GSD made. The copy of an isolated subagent counts
 *   as the folder that it copies.
 * - `gsdRoot()` looks at the path as it is written and keeps its first answer per
 *   folder. So pass every folder exactly as the start or GSD's own code has it.
 *   This module passes it on unchanged, and compares only real paths.
 * - Without such a root there is no decision (`source: 'none'`): no saved answer
 *   and no `--approve` counts. Git settings and environment variables never give
 *   the yes of a project.
 */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { ProjectTrustStore } from '@gsd/pi-coding-agent/core/trust-manager.js'
import { resolvePath } from '@gsd/pi-coding-agent/utils/paths.js'
import { gsdHome } from '../extensions/gsd/gsd-home.js'
import { gsdRoot } from '../extensions/gsd/paths.js'
import { resolveWorktreeOwningProjectRoot, worktreeRootFromWorktreePath } from '../extensions/gsd/worktree-root.js'

export interface ProjectTrust {
  /** The project. Without a root for the start folder, the start folder itself. */
  root: string
  trusted: boolean
  /**
   * `run`: flag or answer for this run. `saved`: saved answer. `never`: the user
   * does not want the question. `unreadable`: the saved answers cannot be read.
   * `undecided`: no answer yet. `none`: the folder does not exist, or does not
   * belong to the folder whose `.gsd` GSD uses.
   */
  source: 'run' | 'saved' | 'never' | 'unreadable' | 'undecided' | 'none'
  /** Why the saved answers cannot be read. */
  error?: string
}

// The extension loader can evaluate this module more than once in a process.
// Every copy must see the same decisions.
const decisionsKey = Symbol.for('gsd.projectTrust')
const shared = globalThis as { [decisionsKey]?: Map<string, ProjectTrust> }
const decisions = (shared[decisionsKey] ??= new Map<string, ProjectTrust>())

/** Comparison key of a path. Windows paths do not differ by case. */
function pathKey(path: string): string {
  const absolute = resolve(path)
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute
}

function realPathOrNull(path: string): string | null {
  try {
    return realpathSync.native(path)
  } catch {
    return null
  }
}

/** The real path. For a path that does not exist: that of its nearest existing parent, plus the rest. */
function realPath(path: string): string {
  const absolute = resolve(path)
  const parent = dirname(absolute)
  return realPathOrNull(absolute) ?? (parent === absolute ? absolute : join(realPath(parent), basename(absolute)))
}

/** The Git folder of a working tree: its `.git` folder, or the one its `.git` file names. */
function gitFolder(root: string): string | null {
  try {
    const path = join(root, '.git')
    const kind = statSync(path)
    if (kind.isDirectory()) return realpathSync.native(path)
    if (!kind.isFile()) return null
    const target = readFileSync(path, 'utf8').replace(/[\r\n]+$/, '')
    return target.startsWith('gitdir: ') ? realpathSync.native(resolve(root, target.slice('gitdir: '.length))) : null
  } catch {
    return null
  }
}

/** The Git folder that all worktrees of one repository share. */
function commonGitFolder(root: string): string | null {
  const own = gitFolder(root)
  if (!own) return null
  try {
    return realpathSync.native(resolve(own, readFileSync(join(own, 'commondir'), 'utf8').replace(/[\r\n]+$/, '')))
  } catch {
    return own
  }
}

/**
 * True when the repository of `project` has a record that names `worktree`.
 * `git worktree add` writes it. The `.git` file of `worktree` only says which
 * record to look at. It counts only when the record is one of `project`. Reading
 * the files starts no program.
 */
function repositoryListsWorktree(project: string, worktree: string): boolean {
  const record = gitFolder(worktree)
  const repository = commonGitFolder(project)
  if (!record || !repository || pathKey(dirname(record)) !== pathKey(join(repository, 'worktrees'))) return false
  try {
    const named = resolve(record, readFileSync(join(record, 'gitdir'), 'utf8').replace(/[\r\n]+$/, ''))
    return pathKey(realpathSync.native(named)) === pathKey(realpathSync.native(join(worktree, '.git')))
  } catch {
    return false
  }
}

/** The project of a GSD worktree, or null when its repository does not confirm it. */
function owningProject(folder: string): string | null {
  const worktree = worktreeRootFromWorktreePath(folder)
  const project = worktree ? realPathOrNull(resolveWorktreeOwningProjectRoot(folder)) : null
  return worktree && project && repositoryListsWorktree(project, worktree) ? project : null
}

/**
 * The overlay of an isolated subagent has this record in its task folder, beside
 * the merged folder, so the project in the overlay does not contain it. `folder`
 * is the start folder, `mount` the merged folder, both as real paths.
 */
export const OVERLAY_RECORD = 'overlay.json'
export interface OverlayRecord {
  folder: string
  mount: string
}

/** True when the record in `taskFolder` says that its merged folder is the overlay of `startFolder`. */
function isOverlayOf(startFolder: string, taskFolder: string): boolean {
  try {
    const { folder, mount } = JSON.parse(readFileSync(join(taskFolder, OVERLAY_RECORD), 'utf8')) as OverlayRecord
    return folder === startFolder && pathKey(mount) === pathKey(join(taskFolder, 'merged'))
  } catch {
    return false
  }
}

/**
 * The folder that `folder` is a copy of, when `folder` belongs to an isolated
 * subagent. `<GSD home>/wt/<encoded start folder>/<task>` is a worktree with the
 * whole repository of the start folder, or it has the overlay of the start
 * folder in `merged`. Null when neither that repository nor the record of the
 * overlay confirms it.
 */
function isolatedOriginal(folder: string): string | null {
  const home = realPathOrNull(gsdHome())
  const [area, encoded, task, ...rest] = home ? relative(home, folder).split(sep) : []
  if (!home || area !== 'wt' || !encoded || !task) return null
  const taskFolder = join(home, area, encoded, task)
  const started = Buffer.from(encoded, 'base64url').toString('utf8')
  let source: string | null
  if (rest[0] === 'merged' && isOverlayOf(started, taskFolder)) {
    source = started
    rest.shift()
  } else {
    source = realPathOrNull(resolve(started))
    while (source && !realPathOrNull(join(source, '.git'))) {
      source = dirname(source) === source ? null : dirname(source)
    }
    if (!source || !repositoryListsWorktree(source, taskFolder)) return null
  }
  // The folder in the project must be a real folder at this place, not a link.
  const original = join(source, ...rest)
  const real = realPathOrNull(original)
  if (!real || pathKey(real) !== pathKey(original)) return null
  return realPathOrNull(started) === real ? started : real
}

/**
 * The real path of the folder whose `.gsd` GSD uses for `folder`, or null when
 * `folder` does not belong to it. `start` is the real path of `folder`.
 */
function gsdFolder(folder: string, start: string): string | null {
  let state: string
  try {
    state = pathKey(realPath(gsdRoot(folder)))
  } catch {
    return null
  }
  const holdsState = (candidate: string) => pathKey(realPath(join(candidate, '.gsd'))) === state
  const project = owningProject(start)
  if (project && holdsState(project)) return project
  if (holdsState(start)) return start
  // Collect the parents up to the repository of `start`. Outside a repository none counts.
  const parents: string[] = []
  for (let current = start; !existsSync(join(current, '.git')); current = dirname(current)) {
    if (dirname(current) === current) return null
    parents.push(dirname(current))
  }
  return parents.find(holdsState) ?? null
}

/**
 * The folder that a trust answer for `folder` belongs to. Null when `folder` does
 * not exist or does not belong to the folder whose `.gsd` GSD uses.
 */
export function projectTrustRoot(folder: string): string | null {
  const start = realPathOrNull(folder)
  const root = start && gsdFolder(folder, start)
  const original = root && isolatedOriginal(start)
  return original ? projectTrustRoot(original) : root
}

/** Key of the decision for `folder`. Without a root it cannot meet the key of a project. */
function decisionKey(folder: string, root: string | null): string {
  return root ? pathKey(root) : `none:${pathKey(realPathOrNull(folder) ?? folder)}`
}

/**
 * The user's yes or no for this run, or the claim of the parent process that
 * `approveFor` is the root of a project with a yes for this run.
 */
export type ProjectTrustFlag = boolean | { approveFor: string }

/**
 * The flag of this run, or undefined when there is none. `approveFor` is the value
 * of `--approve-for`, which only GSD gives to its own child processes. A no wins
 * over it.
 */
export function projectTrustFlag(flags: { approve?: boolean; noApprove?: boolean; approveFor?: string }): ProjectTrustFlag | undefined {
  if (flags.approve && flags.noApprove) throw new Error('Use --approve or --no-approve, not both.')
  if (flags.approve) return true
  if (flags.noApprove) return false
  return flags.approveFor === undefined ? undefined : { approveFor: flags.approveFor }
}

/** The answer of `flag` for `root`. A claim for another root, or one that is no full path, is no answer. */
function flagAnswer(flag: ProjectTrustFlag | undefined, root: string | null): boolean | undefined {
  if (typeof flag !== 'object') return flag
  return root && isAbsolute(flag.approveFor) && pathKey(flag.approveFor) === pathKey(root) ? true : undefined
}

/**
 * The saved answer for exactly this root. Pi's store creates the agent folder
 * and a lock when it reads, and also returns the answer of a parent folder, so
 * this reads the same file itself. What Pi's store would refuse, or what is
 * only half written, is unreadable.
 */
function savedTrust(root: string, agentDir: string): Omit<ProjectTrust, 'root'> | null {
  let path = agentDir
  let text: string
  try {
    // Pi's store finds its file in the same way, also for `~/...` and `file://...`.
    path = join(resolvePath(agentDir), 'trust.json')
    text = readFileSync(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    return { trusted: false, source: 'unreadable', error: String(error) }
  }
  try {
    const saved: unknown = JSON.parse(text.replace(/^\uFEFF/, ''))
    if (typeof saved !== 'object' || saved === null || Array.isArray(saved)) throw new Error('expected an object')
    const entries = Object.entries(saved)
    if (entries.some(([, value]) => value !== null && typeof value !== 'boolean')) {
      throw new Error('expected only true, false or null')
    }
    // The folder can have other letter case than when the answer was saved. A no can
    // only restrict, so it counts in every letter case and wins. A yes does not.
    const anyCase = (key: string) => resolve(key).toLowerCase()
    if (entries.some(([key, value]) => value === false && anyCase(key) === anyCase(root))) return { trusted: false, source: 'saved' }
    return entries.some(([key, value]) => value === true && pathKey(key) === pathKey(root)) ? { trusted: true, source: 'saved' } : null
  } catch (error) {
    return { trusted: false, source: 'unreadable', error: `${path}: ${error instanceof Error ? error.message : error}` }
  }
}

/**
 * Decide for the project of `folder`. The first decision for a root stands for
 * the whole process: a later call returns it and ignores its own options.
 * `defaultProjectTrust` is the user's global setting; only "never" has an effect.
 */
export function decideProjectTrust(options: {
  folder: string
  agentDir: string
  flag?: ProjectTrustFlag
  defaultProjectTrust?: string
}): ProjectTrust {
  const root = projectTrustRoot(options.folder)
  const key = decisionKey(options.folder, root)
  const earlier = decisions.get(key)
  if (earlier) return earlier
  const noAnswer = options.defaultProjectTrust === 'never' ? 'never' : root ? 'undecided' : 'none'
  let answer: Omit<ProjectTrust, 'root'> | null = null
  // Without a root a yes has no project to belong to, but a no can only restrict.
  const flag = flagAnswer(options.flag, root)
  if (flag !== undefined && (root || !flag)) answer = { trusted: flag, source: 'run' }
  else if (root) answer = savedTrust(root, options.agentDir)
  return remember(key, {
    root: root ?? realPathOrNull(options.folder) ?? resolve(options.folder),
    ...(answer ?? { trusted: false, source: noAnswer }),
  })
}

/**
 * Store the user's answer for this run, and on disk when `saveIn` names the
 * agent folder. `shownRoot` is the root that the question named. Returns null
 * and stores nothing when `folder` belongs to another root by now, or to none.
 * Throws and keeps nothing when the answer cannot be saved.
 */
export function answerProjectTrust(options: {
  folder: string
  shownRoot: string
  trusted: boolean
  saveIn?: string
}): ProjectTrust | null {
  const root = projectTrustRoot(options.folder)
  if (!root || pathKey(root) !== pathKey(options.shownRoot)) return null
  if (options.saveIn !== undefined) new ProjectTrustStore(options.saveIn).set(root, options.trusted)
  return remember(pathKey(root), { root, trusted: options.trusted, source: options.saveIn === undefined ? 'run' : 'saved' })
}

function remember(key: string, decision: ProjectTrust): ProjectTrust {
  decisions.set(key, Object.freeze(decision))
  return decision
}

/** The decision of this process for the project of `folder`, if there is one. */
export function projectTrust(folder: string): ProjectTrust | undefined {
  if (decisions.size === 0) return undefined
  return decisions.get(decisionKey(folder, projectTrustRoot(folder)))
}

export function isProjectTrusted(folder: string): boolean {
  return projectTrust(folder)?.trusted === true
}

/**
 * Arguments that tell a child process in `childFolder` about the answers of this
 * process. A no goes to every child, because it can only restrict. A root with
 * its own yes in this process keeps it, unless the no is for this whole run. A
 * yes for this run names its root, and the child compares that with its own. A
 * saved yes, "never" and "unreadable" are not passed: the child reads them itself.
 */
export function projectTrustChildArgs(childFolder: string): string[] {
  const answers = [...decisions.values()].filter(({ source }) => source === 'run' || source === 'saved')
  const own = projectTrust(childFolder)
  const yes = own !== undefined && own.trusted && answers.includes(own)
  if (answers.some(({ trusted, source }) => !trusted && (!yes || source === 'run'))) return ['--no-approve']
  return yes && own.source === 'run' ? ['--approve-for', own.root] : []
}
