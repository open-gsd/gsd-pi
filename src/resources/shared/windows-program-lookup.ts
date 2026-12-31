import { accessSync, constants, statSync } from 'node:fs'
import { access, stat } from 'node:fs/promises'
import { win32 } from 'node:path'

/** Inputs of a lookup. Tests pass their own; callers use the process defaults. */
export interface WindowsProgramLookup {
  env?: NodeJS.ProcessEnv
  isFile?: (path: string) => boolean
}

export interface ProgramInvocation {
  command: string
  args: string[]
  /** Set when `args` already is a quoted cmd.exe command line. Pass it on to spawn. */
  windowsVerbatimArguments?: true
}

const PATH_ONLY_VARIABLE = 'NoDefaultCurrentDirectoryInExePath'
/** Tells GSD's child processes that GSD set the variable above, not the user. */
const PATH_ONLY_MARKER = 'GSD_PATH_ONLY_PROGRAM_SEARCH'

/**
 * Make Windows resolve a program that is started by its bare name from PATH
 * only. cmd.exe and Node read this variable. A value that is already set is
 * kept. `where` ignores the variable: use findWindowsPrograms() for lookups.
 */
export function limitWindowsProgramSearchToPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): void {
  if (platform !== 'win32' || env[PATH_ONLY_VARIABLE] !== undefined) return
  env[PATH_ONLY_VARIABLE] = '1'
  env[PATH_ONLY_MARKER] = '1'
}

/**
 * A copy of the environment for a command that the user or the project wrote.
 * It has the variable of limitWindowsProgramSearchToPath() only if the user set it.
 * Outside Windows the copy is unchanged.
 *
 * Node reads the variable from its own process, so the shell or Git that runs
 * the command is still found through PATH only.
 */
export function userCommandEnv(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const copy = { ...env }
  if (platform === 'win32' && copy[PATH_ONLY_MARKER] !== undefined) {
    delete copy[PATH_ONLY_VARIABLE]
    delete copy[PATH_ONLY_MARKER]
  }
  return copy
}

/** Longest line that cmd.exe reads. */
const CMD_LINE_LIMIT = 8191
const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD'
const FULL_WINDOWS_PATH = /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/])/i

// Windows ignores the case of variable names, but a copied env object does not.
// When a copy holds two spellings, Node gives the child the upper-case one.
function readEnv(env: NodeJS.ProcessEnv, name: string): string {
  const key = name in env ? name : Object.keys(env).find((candidate) => candidate.toUpperCase() === name)
  return (key && env[key]) || ''
}

function isExistingFile(path: string): boolean {
  try {
    accessSync(path, constants.F_OK)
  } catch {
    return false
  }
  try {
    return !statSync(path).isDirectory()
  } catch {
    // Store app aliases are runnable but cannot be inspected (nodejs/node#36790).
    return true
  }
}

/** isExistingFile() without blocking the process while a slow drive answers. */
async function isExistingFileAsync(path: string): Promise<boolean> {
  try {
    await access(path, constants.F_OK)
  } catch {
    return false
  }
  try {
    return !(await stat(path)).isDirectory()
  } catch {
    return true
  }
}

/** PATH entries that name a full path. Empty and relative entries depend on the current folder. */
function pathDirectories(env: NodeJS.ProcessEnv): string[] {
  const entries = readEnv(env, 'PATH').match(/(?:"[^"]*"|[^;"])+/g) ?? []
  return entries
    .map((entry) => entry.replaceAll('"', '').trim())
    .filter((entry) => FULL_WINDOWS_PATH.test(entry))
}

function fileNames(name: string, env: NodeJS.ProcessEnv): string[] {
  const parse = (value: string) => value.split(';').map((ext) => ext.trim().toLowerCase()).filter((ext) => ext.startsWith('.'))
  const fromEnv = parse(readEnv(env, 'PATHEXT'))
  const defaults = parse(DEFAULT_PATHEXT)
  const extensions = fromEnv.length > 0 ? fromEnv : defaults
  const lowerName = name.toLowerCase()
  if ([...extensions, ...defaults].some((ext) => lowerName.endsWith(ext))) return [name]
  return extensions.map((ext) => `${name}${ext}`)
}

function candidatePaths(name: string, env: NodeJS.ProcessEnv): string[] {
  if (!name || /[\\/:]/.test(name)) return []
  const names = fileNames(name, env)
  return pathDirectories(env).flatMap((directory) => names.map((fileName) => win32.join(directory, fileName)))
}

/**
 * Full paths of a program on a Windows PATH, best match first.
 *
 * Only PATH entries that name a full path are searched, so the result does not
 * depend on the current folder. Use this instead of `where` or `cmd /c <name>`.
 */
export function findWindowsPrograms(name: string, lookup: WindowsProgramLookup = {}): string[] {
  return candidatePaths(name, lookup.env ?? process.env).filter((path) => (lookup.isFile ?? isExistingFile)(path))
}

/** The best match of findWindowsPrograms(), or null. The search stops there. */
export function findWindowsProgram(name: string, lookup: WindowsProgramLookup = {}): string | null {
  return candidatePaths(name, lookup.env ?? process.env).find((path) => (lookup.isFile ?? isExistingFile)(path)) ?? null
}

/** Whether findWindowsProgram() has a match, for checks that must not block the process. */
export async function isWindowsProgramOnPath(name: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  for (const path of candidatePaths(name, env)) {
    if (await isExistingFileAsync(path)) return true
  }
  return false
}

/**
 * The command for a start through cross-spawn, for example by the MCP SDK's
 * stdio transport. Pass the environment that the program gets.
 *
 * On Windows a bare name becomes the full path of its match on PATH. cross-spawn
 * can start a script without an extension too, so such a file is the last choice.
 * Throws ENOENT when PATH has no match. A command with a folder part is returned
 * as given.
 *
 * On other platforms the command is returned unchanged.
 */
export function resolveProgramPath(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (platform !== 'win32' || /[\\/]/.test(command)) return command

  const name = command.replaceAll('"', '')
  // Like cross-spawn: what the program's environment does not have comes from GSD's own.
  const lookupEnv = {
    PATH: readEnv(env, 'PATH') || readEnv(process.env, 'PATH'),
    PATHEXT: readEnv(env, 'PATHEXT') || readEnv(process.env, 'PATHEXT'),
  }
  const program = findWindowsProgram(name, { env: lookupEnv })
    ?? (/^[^:]+$/.test(name) ? pathDirectories(lookupEnv) : [])
      .map((directory) => win32.join(directory, name))
      .find(isExistingFile)
  if (!program) throw notFound(command)
  return program
}

function notFound(command: string): Error {
  return Object.assign(new Error(`${command} was not found on PATH`), { code: 'ENOENT' })
}

function commandInterpreter(env: NodeJS.ProcessEnv): string {
  const comSpec = readEnv(env, 'COMSPEC')
  if (FULL_WINDOWS_PATH.test(comSpec)) return comSpec
  return win32.join(readEnv(env, 'SYSTEMROOT') || 'C:\\Windows', 'System32', 'cmd.exe')
}

// A quote inside a value is doubled, because cmd.exe counts quotes. Do not write `\"`.
function quote(value: string): string {
  return `"${value.replace(/(\\*)"/g, '$1$1""').replace(/(\\+)$/, '$1$1')}"`
}

/**
 * How to start a helper program.
 *
 * On Windows a bare name is resolved with findWindowsProgram() and started by
 * its full path: directly for .exe and .com, through cmd.exe for the rest,
 * because Node cannot start a .cmd shim itself. A command that already has a
 * folder part is used as given. Throws ENOENT when PATH has no match, and E2BIG
 * when the line is too long for cmd.exe.
 *
 * On other platforms the command is returned unchanged.
 */
export function buildProgramInvocation(
  command: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
  lookup: WindowsProgramLookup = {},
): ProgramInvocation {
  if (platform !== 'win32') return { command, args }

  const program = /[\\/]/.test(command) ? command : findWindowsProgram(command, lookup)
  if (!program) throw notFound(command)
  if (/\.(?:exe|com)$/i.test(program)) return { command: program, args }

  const line = [quote(program), ...args.map((arg) => (/^[^\s"&|<>()^,;=]+$/.test(arg) ? arg : quote(arg)))]
    .join(' ')
    // cmd.exe replaces %NAME% also inside quotes. An empty piece of %cd% keeps each % literal.
    .replaceAll('%', '%%cd:~,%')
  const interpreter = commandInterpreter(lookup.env ?? process.env)
  // `/s` with one outer pair of quotes keeps the inner quotes as written.
  // `/e:on` is needed for the piece of %cd%, `/v:off` keeps each ! literal.
  const interpreterArgs = ['/d', '/e:on', '/v:off', '/s', '/c', `"${line}"`]
  const lineLength = [interpreter, ...interpreterArgs].join(' ').length
  if (lineLength > CMD_LINE_LIMIT) {
    // The text has no lengths: error handling reads some numbers as a status code.
    throw Object.assign(
      new Error(`${command} was not started: its command line is longer than Windows accepts for a .cmd program.`),
      { code: 'E2BIG', lineLength, longestArgument: Math.max(...args.map((arg) => arg.length)) },
    )
  }
  return { command: interpreter, args: interpreterArgs, windowsVerbatimArguments: true }
}
