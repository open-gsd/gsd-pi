/** The question whether the user trusts a project, in a terminal before a session starts. */
import { plainText } from './resources/shared/plain-text.js'
import { decideProjectTrust, type ProjectTrust, type ProjectTrustFlag } from './resources/shared/project-trust.js'
import { applyTrustAnswer, BARE_REPOSITORY, protectedProjectFiles, UNCHECKED_GIT } from './resources/shared/project-trust-files.js'

const CLAUDE_CODE = 'Claude Code'

/** Providers whose own program reads the files of a project by itself. */
export const SELF_READING_PROVIDERS: ReadonlyMap<string, string> = new Map([
  ['claude-code', CLAUDE_CODE],
  ['cursor-agent', 'Cursor'],
  ['google-gemini-cli', 'Gemini CLI'],
  ['google-antigravity', 'Antigravity'],
])

// `gsd headless` answers an option with "skip", "cancel", "exit", "abort" or
// "not yet" by itself. No option may contain one of these words.
export const TRUST_OPTIONS = [
  { value: 'always', label: 'Yes, always for this project' },
  { value: 'once', label: 'Only this time' },
  { value: 'no', label: 'No' },
] as const

type TrustAnswer = typeof TRUST_OPTIONS[number]['value']

/** The lines above the question. `reader` is the program of the provider, if it reads by itself. */
export function questionText(files: string[], reader?: string): string {
  const lines: string[] = []
  const own = files.filter((name) => name !== BARE_REPOSITORY && name !== UNCHECKED_GIT)
  if (own.length > 0) {
    lines.push(
      `This project brings its own GSD files: ${own.join(', ')}`,
      'They can run programs on your computer and change what the agent does.',
    )
  }
  if (files.includes(BARE_REPOSITORY)) lines.push('This folder is inside a bare Git repository. Its Git settings can run programs on your computer.')
  if (files.includes(UNCHECKED_GIT)) lines.push('GSD could not check the Git files of this folder. Git settings can run programs on your computer.')
  if (reader === CLAUDE_CODE) {
    // GSD limits this program (claude-code-cli/untrusted-project.ts).
    lines.push(
      "Without a yes, Claude Code does not load this project's Claude Code settings, hooks, skills and MCP servers.",
      'It then also does not load your own MCP servers and claude.ai connectors.',
      'With a yes, Claude Code can load these in a chat outside a GSD phase without asking GSD.',
    )
  } else if (reader) {
    lines.push(
      `${reader} reads the files of this project by itself. GSD cannot limit that.`,
      `Without a yes, GSD does not start ${reader} for a turn in this project.`,
    )
  }
  lines.push(
    "A yes covers the project's extensions and settings and its commands.",
    'GSD needs separate approval to use each project MCP server. A no stops them too.',
  )
  if (own.length > 0) lines.push('With a no, GSD skips the GSD files listed above.')
  if (own.length < files.length) lines.push('With a no, Git does not use a bare repository here.')
  return lines.join('\n')
}

async function ask(root: string, text: string): Promise<TrustAnswer> {
  const { isCancel, log, select } = await import('@clack/prompts')
  log.message(text)
  const answer = await select<TrustAnswer>({
    message: `Trust ${plainText(root)}?`,
    options: TRUST_OPTIONS.map((option) => ({ ...option })),
    initialValue: 'no',
  })
  // Leave stdin as it is: another menu can follow. The start cleans it once, for the session.
  if (isCancel(answer)) process.exit(130)
  return answer
}

/**
 * Decide about the project of `folder`. Asks the user when `mayAsk` is true, there
 * is no answer yet, and the project has files that need one or `provider` reads
 * the project by itself. Nothing of the project is used before that.
 */
export async function settleProjectTrust(options: {
  folder: string
  agentDir: string
  flag?: ProjectTrustFlag
  defaultProjectTrust?: string
  provider?: string
  mayAsk: boolean
}): Promise<ProjectTrust> {
  const { folder, agentDir, provider, mayAsk } = options
  let decision = decideProjectTrust(options)
  while (mayAsk && decision.source === 'undecided') {
    const files = protectedProjectFiles(folder)
    const reader = provider === undefined ? undefined : SELF_READING_PROVIDERS.get(provider)
    if (files.length === 0 && !reader) break
    const choice = await ask(decision.root, questionText(files, reader))
    const answer = { folder, shownRoot: decision.root, trusted: choice !== 'no' }
    let applied: ProjectTrust | null
    try {
      applied = applyTrustAnswer(choice === 'once' ? answer : { ...answer, saveIn: agentDir })
    } catch (error) {
      process.stderr.write(`[gsd] Your answer counts for this run only, because it cannot be saved: ${error instanceof Error ? error.message : String(error)}\n`)
      applied = applyTrustAnswer(answer)
    }
    // Null: the folder belongs to another project by now. Ask for that one.
    decision = applied ?? decideProjectTrust(options)
  }
  return decision
}
