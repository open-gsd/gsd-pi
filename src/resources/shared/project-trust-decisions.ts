/**
 * The decisions of this process about projects, and which project a copy or a worktree
 * belongs to. `project-trust.ts` makes the decisions, and other code asks there. This file
 * is for code that `project-trust.ts` itself uses, such as `gsd/paths.ts`: so it must not
 * work out the root of a project, and imports nothing that does.
 */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { gsdHome } from '../extensions/gsd/gsd-home.js'
import { resolveWorktreeOwningProjectRoot, worktreeRootFromWorktreePath } from '../extensions/gsd/worktree-root.js'

export interface ProjectTrust {
  /** The project. Without a root for the start folder, the start folder itself. */
  root: string
  trusted: boolean
  /**
   * `run`: flag or answer for this run. `saved`: saved answer. `never`: the user
   * does not want the question. `unreadable`: the saved answers cannot be read.
   * `undecided`: no answer yet. `none`: the folder does not exist, or does not
   * belong to the folder whose `.gsd` GSD uses. `empty`: not an answer of the
   * user. GSD said yes by itself for this run, because the project was empty.
   */
  source: 'run' | 'saved' | 'never' | 'unreadable' | 'undecided' | 'none' | 'empty'
  /** The yes is for check commands only. Files and Git keep the limits of the start. */
  commandsOnly?: true
  /** Why the saved answers cannot be read. */
  error?: string
  /** `--no-approve` was given, and the saved answer is no too. A child process gets a saved no as that flag. */
  savedNo?: true
  /** The project whose saved answer counts here, when that is not `root`. */
  answerOf?: string
}

// The extension loader can evaluate this module more than once in a process.
// Every copy must see the same decisions.
const decisionsKey = Symbol.for('gsd.projectTrust')
const shared = globalThis as { [decisionsKey]?: Map<string, ProjectTrust> }
export const decisions = (shared[decisionsKey] ??= new Map<string, ProjectTrust>())

/** Comparison key of a path. Windows paths do not differ by case. */
export function pathKey(path: string): string {
  const absolute = resolve(path)
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute
}

export function realPathOrNull(path: string): string | null {
  try {
    return realpathSync.native(path)
  } catch {
    return null
  }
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
export function repositoryListsWorktree(project: string, worktree: string): boolean {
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

/** True when `folder` is `root` or below it, in the same repository. */
export function belongsTo(folder: string, root: string): boolean {
  for (let current = folder; ; current = dirname(current)) {
    if (pathKey(current) === pathKey(root)) return true
    if (existsSync(join(current, '.git')) || dirname(current) === current) return false
  }
}

/** The project of a GSD worktree, or null when its repository does not confirm it. A repository inside the worktree is not part of it. */
export function owningProject(folder: string): string | null {
  const worktree = worktreeRootFromWorktreePath(folder)
  const project = worktree ? realPathOrNull(resolveWorktreeOwningProjectRoot(folder)) : null
  return worktree && project && belongsTo(folder, worktree) && repositoryListsWorktree(project, worktree) ? project : null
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
export function isolatedOriginal(folder: string): string | null {
  const home = realPathOrNull(gsdHome())
  const [area, encoded, task, ...rest] = home ? relative(home, folder).split(sep) : []
  if (!home || area !== 'wt' || !encoded || !task) return null
  const taskFolder = join(home, area, encoded, task)
  const started = Buffer.from(encoded, 'base64url').toString('utf8')
  let source: string | null
  let copy = taskFolder
  if (rest[0] === 'merged' && isOverlayOf(started, taskFolder)) {
    source = started
    copy = join(taskFolder, 'merged')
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
  // A repository that only the copy has is another checkout.
  if (!belongsTo(folder, copy) && belongsTo(real, source)) return null
  return realPathOrNull(started) === real ? started : real
}

/**
 * The saved answer for exactly this root in the file at `path`. Pi's store creates the agent
 * folder and a lock when it reads, and also returns the answer of a parent folder, so this
 * reads the same file itself. What Pi's store would refuse, or what is only half written, is
 * unreadable.
 */
export function readSavedTrust(root: string, path: string): Omit<ProjectTrust, 'root'> | null {
  let text: string
  try {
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
 * Whether the user said yes to the files of the project in `folder`. A process that decides
 * about its project at the start has the answer. The MCP server and the helpers of the web
 * host decide about none: there the arguments of the host count, else the saved answer.
 */
export function hasFilesYes(folder: string): boolean {
  const real = realPathOrNull(folder) ?? resolve(folder)
  const copyOf = isolatedOriginal(real) ?? real
  const root = owningProject(copyOf) ?? realPathOrNull(copyOf) ?? copyOf
  if (decisions.size > 0) {
    const decision = decisions.get(pathKey(root))
    return decision?.trusted === true && !decision.commandsOnly
  }
  const args = [...process.argv.slice(2), ...hostArgs()]
  if (args.includes('--no-approve')) return false
  const claim = args.indexOf('--approve-for')
  const claimed = claim === -1 ? undefined : args[claim + 1]
  if (claimed !== undefined && isAbsolute(claimed) && pathKey(claimed) === pathKey(root)) return true
  return readSavedTrust(root, join(gsdHome(), 'agent', 'trust.json'))?.trusted === true
}

/** The arguments of the web host about its own answer, which it passes to its helper processes. */
function hostArgs(): string[] {
  try {
    const args: unknown = JSON.parse(process.env.GSD_HOST_TRUST_ARGS ?? '[]')
    return Array.isArray(args) ? args.map(String) : []
  } catch {
    return ['--no-approve']
  }
}
