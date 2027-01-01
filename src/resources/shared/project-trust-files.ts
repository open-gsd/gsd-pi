/** What a project brings that needs a yes of the user, and what an answer of the user does. */
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { ProjectTrustStore } from '@gsd/pi-coding-agent/core/trust-manager.js'
import { resolvePath } from '@gsd/pi-coding-agent/utils/paths.js'
import { gsdHome } from '../extensions/gsd/gsd-home.js'
import { foreignStateTarget, withFreshGsdRoot } from '../extensions/gsd/paths.js'
import { workflowDefinitionFiles } from '../extensions/gsd/workflow-definition-files.js'
import { configuredWorktreeHook } from '../extensions/gsd/worktree-post-create-hook.js'
import { bareRepository, isPresent, liftGitLimitsHere, limitGitHere } from './git-limits.js'
import { plainText } from './plain-text.js'
import { answerProjectTrust, isProjectTrusted, projectTrustRoot, type ProjectTrust } from './project-trust.js'

export const BARE_REPOSITORY = 'bare Git repository'
export const UNCHECKED_GIT = 'Git files that could not be checked'
const GSD_FOLDER_FILES = ['settings.json', 'extensions', 'skills', 'prompts', 'rules', 'themes', 'SYSTEM.md', 'APPEND_SYSTEM.md']
/** A `.gsd` that leads to a folder which is not a state folder of the project. The name of the target follows. */
const LINKED_STATE = '.gsd (a link to '
/** These count when they hold a definition file. GSD itself keeps the artifacts of workflows in the first one. */
const WORKFLOW_FOLDERS = ['workflows', 'workflow-defs']

function isSameFolder(first: string, second: string): boolean {
  try {
    return realpathSync.native(first) === realpathSync.native(second)
  } catch {
    return false
  }
}

/** The .gsd folder here holds the user's own files. */
export function usesGsdHome(folder: string): boolean {
  return isSameFolder(join(folder, '.gsd'), gsdHome())
}

/** `.agents/skills` counts in `folder` and its parents, up to the root of the repository. */
function hasAgentsSkills(folder: string): boolean {
  const own = join(homedir(), '.agents', 'skills')
  for (let current = folder; ; current = dirname(current)) {
    const skills = join(current, '.agents', 'skills')
    if (isPresent(skills) && !isSameFolder(skills, own)) return true
    if (isPresent(join(current, '.git')) || dirname(current) === current) return false
  }
}

/** The user's own agents folders, in the home folder and in the home of GSD. They need no yes, also when a project is below them. */
export function isOwnAgentsFolder(path: string): boolean {
  return [join(gsdHome(), 'agents'), join(homedir(), '.gsd', 'agents'), join(homedir(), '.pi', 'agents')].some((own) => isSameFolder(path, own))
}

/** `.gsd/agents` and `.pi/agents` count in `folder` and all its parents, because the subagent tool looks there too. */
function agentsFolders(folder: string): string[] {
  const parents = [folder]
  while (dirname(parents[0]) !== parents[0]) parents.unshift(dirname(parents[0]))
  return ['.gsd/agents', '.pi/agents'].filter((name) => parents.some((parent) => {
    const agents = join(parent, name)
    return isPresent(agents) && !isOwnAgentsFolder(agents)
  }))
}

function linkedState(folder: string): string[] {
  try {
    const target = foreignStateTarget(folder)
    return target === undefined ? [] : [`${LINKED_STATE}${plainText(target)})`]
  } catch {
    return [] // no project here
  }
}

/** True for the entry of `protectedProjectFiles` that names the target of `.gsd`. */
export function isLinkedState(name: string): boolean {
  return name.startsWith(LINKED_STATE)
}

function hasProjectHook(folder: string): boolean {
  try {
    return configuredWorktreeHook(folder)?.needsTrust === true
  } catch {
    return true
  }
}

/**
 * Files and settings of the project that need a yes, as fixed names. Empty when
 * there are none. `folder` is the folder whose files GSD reads. Starts no program
 * of the project. The files of the user (`~/.gsd`, `~/.pi/agents`, `~/.agents/skills`,
 * `~/.claude/skills`) never count.
 */
export function protectedProjectFiles(folder: string): string[] {
  const start = resolve(folder)
  const inHome = usesGsdHome(start)
  const found = GSD_FOLDER_FILES.filter((name) => !inHome && isPresent(join(start, '.gsd', name))).map((name) => `.gsd/${name}`)
  if (!inHome) found.unshift(...linkedState(start))
  if (!inHome) found.push(...WORKFLOW_FOLDERS.map((name) => `.gsd/${name}`).filter((name) => workflowDefinitionFiles(join(start, name)).length > 0))
  found.push(...agentsFolders(start))
  if (hasAgentsSkills(start)) found.push('.agents/skills')
  if (!isSameFolder(start, homedir()) && isPresent(join(start, '.claude', 'skills'))) found.push('.claude/skills')
  if (!inHome && hasProjectHook(start)) found.push('git.worktree_post_create')
  const bare = bareRepository(start)
  if (bare !== 'no') found.push(bare === 'yes' ? BARE_REPOSITORY : UNCHECKED_GIT)
  return found
}

/**
 * Config files of the project that bring MCP servers, as fixed names. They need no
 * yes, because each server asks itself. Servers that GSD sets up in every project,
 * disabled servers and the user's own file do not count. Of two entries with one
 * name only the first counts, also when it is disabled, as in the MCP client.
 */
export function projectMcpFiles(folder: string): string[] {
  const own = [process.env.GSD_WORKFLOW_MCP_NAME?.trim() || 'gsd-workflow', process.env.GSD_BROWSER_MCP_NAME?.trim() || 'gsd-browser']
  const seen = new Set<string>()
  return ['.mcp.json', '.gsd/mcp.json'].filter((name) => {
    const path = join(folder, name)
    if (isSameFolder(path, join(gsdHome(), 'mcp.json'))) return false
    try {
      const { mcpServers, servers } = JSON.parse(readFileSync(path, 'utf8'))
      return Object.entries<{ disabled?: unknown } | null>(mcpServers ?? servers ?? {})
        .filter(([server, config]) => config && typeof config === 'object' && !seen.has(server) && seen.add(server))
        .some(([server, config]) => config?.disabled !== true && !own.includes(server))
    } catch {
      return false
    }
  })
}

/**
 * Saved folders with a no that differ from `root` only in letter case. Such a no
 * also counts for `root`, and wins over its yes.
 */
export function otherCaseNos(root: string, agentDir: string): string[] {
  let saved: unknown
  try {
    saved = JSON.parse(readFileSync(join(agentDir, 'trust.json'), 'utf8').replace(/^\uFEFF/, ''))
  } catch {
    return []
  }
  return Object.entries(saved ?? {})
    .filter(([key, value]) => value === false && resolve(key) !== root && resolve(key).toLowerCase() === root.toLowerCase())
    .map(([key]) => key)
}

/**
 * Remove each saved no for the folder `root` itself, from before its name changed
 * letter case. `otherCaseNos` has the ones that stay, because they can be for
 * another folder. Windows has none: there the store takes all letter cases for one.
 */
function removeOldNos(root: string, agentDir: string): boolean {
  const old = otherCaseNos(root, agentDir).filter((key) => isSameFolder(key, root))
  if (old.length > 0) new ProjectTrustStore(agentDir).setMany(old.map((path) => ({ path, decision: null })))
  return old.length > 0
}

/** Limit Git in this process, or end the limits after a yes for the project of `folder`. Only the start does this. */
export function followTrustForGit(folder: string): void {
  if (isProjectTrusted(folder)) liftGitLimitsHere()
  else limitGitHere(folder)
}

/**
 * Apply the answer to the question of the start. Returns null when the folder
 * belongs to another root by now: decide again and ask again. A saved yes also
 * removes an old no for the same folder.
 */
export function applyTrustAnswer(answer: Parameters<typeof answerProjectTrust>[0]): ProjectTrust | null {
  const applied = answerProjectTrust(answer)
  if (!applied?.trusted || answer.saveIn === undefined || !removeOldNos(applied.root, answer.saveIn)) return applied
  // The store can take a link for its target, and so for this project.
  return answerProjectTrust(answer)
}

/**
 * Save the answer for the next start, or delete it with `null`. This process keeps
 * the answer of its start.
 */
export function saveTrustAnswer(root: string, trusted: boolean | null, agentDir: string): void {
  const store = new ProjectTrustStore(agentDir)
  store.set(root, trusted)
  // The store can take a link for its target, and so for this project.
  if (trusted !== false && removeOldNos(root, agentDir)) store.set(root, trusted)
}

// The extension loader can evaluate this module more than once in a process.
const startKey = Symbol.for('gsd.startProject')
const shared = globalThis as { [startKey]?: string | null }

/** Fix the project of this process: that of `folder`. Only the start does this. */
export function fixStartProject(folder: string): void {
  shared[startKey] = projectTrustRoot(folder)
}

/**
 * Why this process cannot work with the session in `file`, or undefined. A process
 * works for the one project of its start. Reads only the file. A file that is no
 * session is no reason: the session manager tells about it.
 */
export function sessionProblem(file: string): string | undefined {
  const folder = sessionFolder(file)
  return folder === undefined ? undefined : sessionFolderProblem(folder)
}

/** As `sessionProblem`, for a session that works in `folder`. The folder can have got its own project since the start. */
export function sessionFolderProblem(folder: string): string | undefined {
  if (!existsSync(folder)) {
    return `The folder of this session does not exist any more: ${plainText(folder)}. To choose another session, type gsd sessions in a terminal.`
  }
  const start = shared[startKey]
  if (start === undefined || withFreshGsdRoot(() => projectTrustRoot(folder)) === start) return undefined
  return `This session belongs to another project. To use it, start gsd in its folder: ${plainText(folder)}`
}

/** The folder in the header of a session file: its first line that is JSON. */
function sessionFolder(file: string): string | undefined {
  let text: string
  try {
    text = readFileSync(resolvePath(file), 'utf8')
  } catch {
    return undefined
  }
  for (const line of text.split('\n')) {
    try {
      const header = JSON.parse(line) as { type?: unknown; cwd?: unknown } | null
      return header?.type === 'session' && typeof header.cwd === 'string' ? resolvePath(header.cwd) : undefined
    } catch {
      // The session manager skips such a line too.
    }
  }
}
