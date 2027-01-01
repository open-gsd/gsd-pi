/** The one text that says which project files a start skipped, why, and with which model it runs. */
import { writeSync } from 'node:fs'
import { relative } from 'node:path'
import { withFreshGsdRoot } from '../extensions/gsd/paths.js'
import { plainText } from './plain-text.js'
import { INHERITED_NO, isProjectTrusted, projectRefusal, projectTrust, projectTrustRoot, type ProjectTrust } from './project-trust.js'
import { isLinkedState, projectMcpFiles, protectedProjectFiles } from './project-trust-files.js'

/**
 * `used`: a request with this model was made. `selected`: no request yet.
 * `unused`: the run ended without a request. `missing`: no model is available.
 */
export type NoticeModel =
  | { state: 'used'; name: string }
  | { state: 'selected'; name: string }
  | { state: 'unused' }
  | { state: 'missing' }

/** Files that can change the model, the tools or the shell of a session. */
const MODEL_FILES = ['.gsd/settings.json', '.gsd/extensions']

/** The selected model. The engine uses `unknown/unknown` when there is none. */
export function selectedModel(model: { provider: string; id: string } | null | undefined): NoticeModel {
  if (!model || (model.provider === 'unknown' && model.id === 'unknown')) return { state: 'missing' }
  return { state: 'selected', name: `${model.provider}/${model.id}` }
}

/** The model of an assistant message. Undefined for other messages. */
export function messageModel(message: unknown): NoticeModel | undefined {
  const { role, provider, model, stopReason } = (message ?? {}) as Record<string, unknown>
  if (role !== 'assistant' || typeof provider !== 'string' || typeof model !== 'string') return undefined
  const selected = selectedModel({ provider, id: model })
  // The engine also writes such a message when it could not make the request.
  if (selected.state !== 'selected' || stopReason === 'error' || stopReason === 'aborted') return selected
  return { state: 'used', name: selected.name }
}

/** Why the project is not trusted, and how to change that. */
export function trustReason({ root, source, error, commandsOnly }: ProjectTrust): string {
  const folder = plainText(root)
  // The flag stands before a command word, as in `gsd --approve headless status`.
  const once = 'use gsd --approve ... for one run.'
  if (commandsOnly && source !== 'empty') return `this run has a yes only for the commands of ${folder}. To use its files that need a yes, answer yes with /trust in gsd there and start gsd again, or ${once}`
  switch (source) {
    case 'run':
      // `gsd headless`, subagents and the MCP server also pass a saved no on as this flag.
      return process.env.GSD_HEADLESS === '1' || process.env.GSD_SUBAGENT_CHILD === '1' || process.env.GSD_NO_FROM_PARENT === '1'
        ? INHERITED_NO
        : '--no-approve was given.'
    case 'saved': return `you answered no for ${folder}. To change it, type /trust in gsd there, or ${once}`
    case 'never': return `there is no answer for ${folder}, and your setting defaultProjectTrust is "never". Type /trust in gsd there, or ${once}`
    case 'unreadable': return `cannot read the saved trust answers: ${plainText((error ?? '').replace(/\s+/g, ' '))}.`
    case 'none': return `GSD found no project that a yes for ${folder} could belong to, so --approve has no effect here.`
    case 'empty': return `${folder} was empty when this run started, so GSD runs its commands, but uses none of its files that need a yes. Run gsd there and type /trust, or ${once}`
    case 'undecided': return `${folder} is not trusted. Run gsd there once and answer yes, or ${once}`
  }
}

/**
 * Why GSD does not use the files of the project of `folder`, and how to change that. The yes for
 * the files belongs to the project of the start. A command can work for a project above it, and
 * then only a start there helps.
 */
export function filesReason(folder: string): string {
  const [trust, start, own] = withFreshGsdRoot(() => [projectTrust(folder), projectTrustRoot(process.cwd()), projectTrustRoot(folder)])
  if (trust && (!start || relative(start, trust.root) === '')) return trustReason(trust)
  const root = plainText(trust?.root ?? own ?? folder)
  return `this gsd works with the files of another project. To use those of ${root}, start gsd in ${root}.`
}

function modelSentence(model: NoticeModel): string {
  if (model.state === 'missing') {
    return ' No model is available. Choose one with "gsd config", or add --model <provider/model>.'
  }
  if (model.state === 'unused') return ' No model was used.'
  return ` ${model.state === 'used' ? 'Model in use' : 'Model selected'}: ${plainText(model.name)}. ` +
    "The project's own model, tools and shell settings were skipped, so cost can differ."
}

/** What a session skips, and why. */
export interface SkippedProjectFiles {
  readonly files: readonly string[]
  readonly trust: ProjectTrust
}

/**
 * What a session in `folder` skips when it loads now, or undefined when it skips
 * nothing or nothing was decided. Call this once per session, when it loads, and
 * keep the result: files that come or go later change nothing for that session.
 * `settingsFolder` is another folder of the project whose settings file is read too.
 */
export function skippedProjectFiles(folder: string, settingsFolder = folder): SkippedProjectFiles | undefined {
  const trust = projectTrust(folder)
  if (!trust || isProjectTrusted(folder)) return undefined
  const settings = protectedProjectFiles(settingsFolder).filter((name) => name === '.gsd/settings.json')
  // Without an answer, MCP servers still ask one by one. Only a no skips them.
  const servers = projectRefusal(folder) ? projectMcpFiles(folder).map((name) => `MCP servers in ${name}`) : []
  const files = [...new Set([...settings, ...protectedProjectFiles(folder), ...servers])]
    .filter((name) => !isLinkedState(name)) // The session itself tells about it, see `projectStateProblem`.
  return files.length > 0 ? { files, trust } : undefined
}

// The extension loader can evaluate this module more than once in a process.
const recordKey = Symbol.for('gsd.skippedProjectFiles')
const shared = globalThis as { [recordKey]?: SkippedProjectFiles }

/** Keep what this process skips, for everybody who tells about it later. Call this directly before the session loads. */
export function recordSkippedProjectFiles(skipped: SkippedProjectFiles | undefined): SkippedProjectFiles | undefined {
  return shared[recordKey] = skipped
}

/** What this process skipped when its session loaded. */
export function recordedSkippedProjectFiles(): SkippedProjectFiles | undefined {
  return shared[recordKey]
}

/** The text about `skipped`. Only `model` can differ from call to call. */
export function projectNotice(skipped: SkippedProjectFiles | undefined, model?: NoticeModel): string | undefined {
  if (!skipped) return undefined
  const { files, trust } = skipped
  const end = model && files.some((name) => MODEL_FILES.includes(name)) ? modelSentence(model) : ''
  return `[gsd] Project files skipped (${files.join(', ')}): ${trustReason(trust)}${end}`
}

/**
 * Prints the text about `skipped` once on stderr: with the first request, because
 * only then the model is certain, else when the process ends. Give every event
 * of the session to the returned function. `current` is the model without a
 * request. Undefined when nothing was skipped.
 */
export function printProjectNoticeOnce(
  skipped: SkippedProjectFiles | undefined,
  current: () => NoticeModel,
): ((event: { type?: unknown; message?: unknown }) => void) | undefined {
  if (!skipped) return undefined
  let printed = false
  let failed: NoticeModel | undefined
  const print = (model: NoticeModel) => {
    if (printed) return
    printed = true
    const text = projectNotice(skipped, model)
    try {
      writeSync(2, `${text}\n`) // The process can be about to end.
    } catch {
      process.stderr.write(`${text}\n`)
    }
  }
  process.once('exit', () => {
    const model = failed ?? current()
    print(model.state === 'selected' && !failed ? { state: 'unused' } : model)
  })
  return (event) => {
    if (printed || event.type !== 'message_start') return
    const model = messageModel(event.message)
    if (model?.state === 'used') print(model)
    else if (model) failed = model
  }
}
