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
 * - All other code asks `isProjectTrusted` with the folder that owns the file.
 *   Without a decision for the root of that folder it is false. Code that runs
 *   a check command of the project asks `gsd/project-commands.ts`.
 * - GSD can run commands in another folder than that of the start. The answer for it
 *   is decided together with the start too, and nothing is read again later.
 *   `commandsDecision` finds it, from the project or any folder in it.
 * - A yes with `commandsOnly` lets those commands run and nothing else: the user
 *   gave it after the start, or GSD gave it by itself to an empty project.
 * - `projectTrustChildArgs` gives the arguments for a child process. The child
 *   decides: it looks for its own root in its own process. A yes for this run
 *   travels as `--approve-for <root>`, and a child with another root ignores it.
 *   A yes for commands only travels as `--approve-for commands:<root>`, and the
 *   yes that GSD gave by itself as `--approve-for empty:<root>`.
 *   A saved yes does not travel, the child reads it itself. A no of this run goes to
 *   every child. A saved no does too, except to a root with its own yes in this process.
 * - The root is the folder whose `.gsd` GSD uses, as `gsdRoot()` says. It counts
 *   only when the files show that `folder` belongs to it: it is the same folder,
 *   a parent in the same repository, or the project whose repository confirms
 *   `folder` as a worktree that GSD made. The copy of an isolated subagent counts
 *   as the folder that it copies.
 * - `gsdRoot()` looks at the path as it is written and keeps its first answer per
 *   folder. So pass every folder exactly as the start or GSD's own code has it.
 *   For the files this module passes it on unchanged, and compares only real paths.
 *   For the commands it takes the real path first. No variable names a project there.
 * - Without such a root there is no decision (`source: 'none'`): no saved answer
 *   and no `--approve` counts. Git settings and environment variables never give
 *   the yes of a project.
 */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { ProjectTrustStore } from '@gsd/pi-coding-agent/core/trust-manager.js'
import { resolvePath } from '@gsd/pi-coding-agent/utils/paths.js'
import { gsdHome } from '../extensions/gsd/gsd-home.js'
import { gsdRoot, withFreshGsdRoot } from '../extensions/gsd/paths.js'
import { worktreesDirs } from '../extensions/gsd/worktree-placement.js'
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

/** `root` is no longer the project in which this process runs commands: that is `commandsRoot` since the start. */
export interface ChangedProject {
  root: string
  trusted: false
  source: 'changed'
  commandsRoot: string
}

/** What a session says about a no that the user did not give to it. */
export const INHERITED_NO = 'This session inherited a no from the run that started it.'

// The extension loader can evaluate this module more than once in a process.
// Every copy must see the same decisions.
const decisionsKey = Symbol.for('gsd.projectTrust')
const shared = globalThis as { [decisionsKey]?: Map<string, ProjectTrust> }
const decisions = (shared[decisionsKey] ??= new Map<string, ProjectTrust>())
// The root of the project in which this process runs commands. Set at the start, and never changed.
const commandsRootKey = Symbol.for('gsd.projectCommandsRoot')
const start = globalThis as { [commandsRootKey]?: string }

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

/** The project of a GSD worktree, or null when its repository does not confirm it. A repository inside the worktree is not part of it. */
function owningProject(folder: string): string | null {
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
function isolatedOriginal(folder: string): string | null {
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

/**
 * The answer of `flag` for `root`: yes, no, or a yes of the parent process for
 * commands only. A claim for another root, or one that is no full path, is no answer.
 */
function flagAnswer(flag: ProjectTrustFlag | undefined, root: string | null): boolean | 'commands' | 'empty' | undefined {
  if (typeof flag !== 'object') return flag
  const [, kind, claimed] = /^(?:(commands|empty):)?(.*)$/s.exec(flag.approveFor)!
  if (!root || !isAbsolute(claimed) || pathKey(claimed) !== pathKey(root)) return undefined
  return kind === undefined ? true : kind as 'commands' | 'empty'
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
  if (typeof flag === 'boolean' && (root || !flag)) answer = { trusted: flag, source: 'run' }
  else if (root) answer = savedTrust(root, options.agentDir)
  // The saved answer of the user counts more than a yes for commands only.
  if (!answer && typeof flag === 'string') answer = { trusted: true, source: flag === 'empty' ? 'empty' : 'run', commandsOnly: true }
  const saved = flag === false && root ? savedTrust(root, options.agentDir) : null
  const decision = remember(key, {
    root: root ?? realPathOrNull(options.folder) ?? resolve(options.folder),
    ...(answer ?? { trusted: false, source: noAnswer }),
    ...(saved?.source === 'saved' && !saved.trusted ? { savedNo: true } : {}),
  })
  if (root) decideForCommands(options.folder, decision, options.agentDir)
  return decision
}

/** True when `folder` is `root` or below it, in the same repository. */
function belongsTo(folder: string, root: string): boolean {
  for (let current = folder; ; current = dirname(current)) {
    if (pathKey(current) === pathKey(root)) return true
    if (existsSync(join(current, '.git')) || dirname(current) === current) return false
  }
}

/**
 * In a checkout, the project for check commands is the nearest initialized one, else the
 * root of the checkout (`commandsRootNow`). When it is not the root of the start
 * but contains that root in the same checkout, decide for it now, together with the start:
 * a flag of this run counts there too, else its own saved answer, else the answer of the
 * start, but not an automatic yes. A yes is for commands only. When it is another project
 * that does not contain the root of the start, this process has no answer for it: GSD
 * refuses its check commands, also with a flag, and names the folder to start in.
 */
function decideForCommands(folder: string, first: ProjectTrust, agentDir: string): void {
  const root = commandsRootNow(folder)
  if (!root) return
  start[commandsRootKey] ??= root
  if (decisions.has(pathKey(root)) || !belongsTo(first.root, root)) return
  const saved = first.source === 'run' ? null : savedTrust(root, agentDir)
  remember(pathKey(root), saved ? { root, ...saved, ...(saved.trusted ? { commandsOnly: true } : {}) } : forCommands(root, first))
}

/** The answer of the start for the commands in `root`. A yes that GSD gave by itself is only for the empty folder. */
function forCommands(root: string, first: ProjectTrust): ProjectTrust {
  if (first.source === 'empty') return { root, trusted: false, source: 'undecided' }
  const answerOf = first.source === 'saved' || first.savedNo ? { answerOf: first.root } : {}
  return first.trusted ? { root, trusted: true, source: 'run', commandsOnly: true, ...answerOf } : { ...first, root, ...answerOf }
}

/**
 * The worktree with `folder`, a real path, when it lies in a worktree folder of the start project
 * and Git lists it there. The path alone does not show this when the state folder is a link.
 */
function ownWorktree(folder: string): string | null {
  const project = start[commandsRootKey]
  if (!project) return null
  let checkout = project
  while (!existsSync(join(checkout, '.git')) && dirname(checkout) !== checkout) checkout = dirname(checkout)
  for (const container of worktreesDirs(project).map(realPath)) {
    const way = relative(container, folder)
    const [name] = way.split(sep)
    if (!name || name === '..' || isAbsolute(way)) continue
    if (repositoryListsWorktree(checkout, join(container, name))) return join(container, name)
  }
  return null
}

/**
 * The root in which a command in `folder` would run now, or null when `folder` has no real path.
 * Keeps nothing of this look: GSD looks there again.
 */
function commandsRootNow(folder: string): string | null {
  const real = realPathOrNull(folder)
  if (!real) return null
  const own = ownWorktree(real)
  const worktree = own ?? worktreeRootFromWorktreePath(real)
  // A repository inside a worktree is another checkout.
  if (worktree && !belongsTo(real, worktree)) return null
  return withFreshGsdRoot(() => projectTrustRoot(own ? start[commandsRootKey]! : resolveWorktreeOwningProjectRoot(real)))
}

/**
 * The project in which GSD runs the commands for `folder`, and the answer of this process
 * for it. The root is that of the start. When a folder became a project of its own after
 * that, for example a subfolder that got preferences, no answer counts for it: the user must
 * start again. Without `trust` this process has no answer for `root`. The answer for the
 * files of `folder` never takes its place. Without `root` there is no project here.
 */
export function commandsDecision(folder: string): { root?: string; trust?: ProjectTrust | ChangedProject } {
  const commandsRoot = start[commandsRootKey]
  const root = commandsRootNow(folder)
  if (!commandsRoot || !root) return { trust: decisions.get(decisionKey(folder, null)) }
  if (pathKey(root) !== pathKey(commandsRoot)) return { root, trust: { root, trusted: false, source: 'changed', commandsRoot } }
  return { root, trust: decisions.get(pathKey(commandsRoot)) }
}

/** The answer for the commands that GSD is about to run for `folder`. */
export function commandsTrust(folder: string): ProjectTrust | ChangedProject | undefined {
  return commandsDecision(folder).trust
}

/** The root that a yes for commands belongs to. Null when this process has no answer for it that a yes could change. */
function commandsAnswerRoot(folder: string): string | null {
  const { root, trust } = commandsDecision(folder)
  return root && trust && trust.source !== 'changed' ? root : null
}

/** The decision for the project in which this process runs commands, when that is not the project of `folder`. */
export function otherCommandsTrust(folder: string): ProjectTrust | undefined {
  const root = start[commandsRootKey]
  const trust = root === undefined ? undefined : decisions.get(pathKey(root))
  return trust === projectTrust(folder) ? undefined : trust
}

/**
 * Store the user's answer for this run, and on disk when `saveIn` names the
 * agent folder. `shownRoot` is the root that the question named. Returns null
 * and stores nothing when `folder` belongs to another root by now, or to none.
 * Throws and keeps nothing when the answer cannot be saved. `commandsOnly` is for
 * a yes after the start. It belongs to the project of `commandsDecision`.
 */
export function answerProjectTrust(options: {
  folder: string
  shownRoot: string
  trusted: boolean
  saveIn?: string
  commandsOnly?: boolean
}): ProjectTrust | null {
  const root = options.commandsOnly ? commandsAnswerRoot(options.folder) : projectTrustRoot(options.folder)
  if (!root || pathKey(root) !== pathKey(options.shownRoot)) return null
  if (options.saveIn !== undefined) new ProjectTrustStore(options.saveIn).set(root, options.trusted)
  const decision = remember(pathKey(root), {
    root,
    trusted: options.trusted,
    source: options.saveIn === undefined ? 'run' : 'saved',
    ...(options.trusted && options.commandsOnly ? { commandsOnly: true } : {}),
  })
  // The question of the start: its answer counts for the commands too.
  const commands = options.commandsOnly ? undefined : otherCommandsTrust(options.folder)
  if (commands?.source === 'undecided') remember(pathKey(commands.root), forCommands(commands.root, decision))
  return decision
}

/** GSD says yes by itself, for the commands of this run. Only where the user has not answered. */
export function approveEmptyProject(folder: string): boolean {
  const trust = projectTrust(folder)
  if (trust?.source !== 'undecided') return false
  remember(pathKey(trust.root), { root: trust.root, trusted: true, source: 'empty', commandsOnly: true })
  return true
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

/** Whether GSD may use the files of the project. A yes that is for commands only does not count. */
export function isProjectTrusted(folder: string): boolean {
  const trust = projectTrust(folder)
  return trust?.trusted === true && !trust.commandsOnly
}

/**
 * The user's no for the project of `folder`: a saved no, `--no-approve`, or "never"
 * without an answer. Undefined with a yes, and when nobody said no.
 */
export function projectRefusal(folder: string): ProjectTrust | undefined {
  const trust = projectTrust(folder)
  return trust && !trust.trusted && ['run', 'saved', 'never'].includes(trust.source) ? trust : undefined
}

/**
 * Arguments that tell a child process in `childFolder` about the answers of this
 * process. A no goes to every child, because it can only restrict. A root with
 * its own yes in this process keeps it, unless the no is for this whole run. A
 * yes for this run names its root, and the child compares that with its own. A
 * saved yes, "never" and "unreadable" are not passed: the child reads them itself.
 * A yes for commands only stays one, and so does a yes that GSD gave by itself.
 */
export function projectTrustChildArgs(childFolder: string): string[] {
  const answers = [...decisions.values()].filter(({ source }) => source === 'run' || source === 'saved' || source === 'empty')
  const own = projectTrust(childFolder)
  const yes = own !== undefined && own.trusted && answers.includes(own)
  if (answers.some(({ trusted, source }) => !trusted && (!yes || source === 'run'))) return ['--no-approve']
  if (!yes || own.source === 'saved') return []
  const kind = own.source === 'empty' ? 'empty:' : own.commandsOnly ? 'commands:' : ''
  return ['--approve-for', `${kind}${own.root}`]
}
