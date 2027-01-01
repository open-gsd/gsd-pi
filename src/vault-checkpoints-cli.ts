import { sessionsDir } from './app-paths.js'

const COMMAND = 'vault-checkpoints'
const MAX_INPUT_BYTES = 16 * 1024
const MAX_OUTPUT_BYTES = 1024 * 1024
const INPUT_TIMEOUT_MS = 5000
const ID = /^[a-zA-Z0-9_-]{1,128}$/
const HELP = 'Usage: gsd vault-checkpoints --json\nReads one versioned JSON request from stdin, writes one JSON receipt. Read-only; no persistent fork.\n'

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function exactKeys(value: Record<string, unknown>, keys: string): boolean {
  return Object.keys(value).sort().join(',') === keys
}

function rejected(requestId: string | null) {
  process.stdout.write(JSON.stringify({ protocol: 1, agent: 'gsd', requestId, ok: false, error: 'checkpoint_request_rejected' }) + '\n')
  return 2
}

async function readInput(): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  if (process.stdin.isTTY) throw new Error('JSON input required')
  const timer = setTimeout(() => process.stdin.destroy(new Error('request timeout')), INPUT_TIMEOUT_MS)
  try {
    for await (const chunk of process.stdin) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      size += bytes.length
      if (size > MAX_INPUT_BYTES) throw new Error('request too large')
      chunks.push(bytes)
    }
  } finally { clearTimeout(timer) }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
}

/** Direct CLI entry, dedicated to exact selected native GSD sessions. No CMUX dependency. */
export async function runVaultCheckpointsCli(args: readonly string[]): Promise<number> {
  if (args.length === 2 && args[0] === COMMAND && args[1] === '--help') {
    process.stdout.write(HELP)
    return 0
  }
  if (args.length !== 2 || args[0] !== COMMAND || args[1] !== '--json') return rejected(null)
  let requestId: string | null = null
  try {
    const r = await readInput()
    if (!record(r) || r.protocol !== 1 || r.agent !== 'gsd' || typeof r.requestId !== 'string' || !ID.test(r.requestId)) throw new Error('invalid request')
    requestId = r.requestId
    const selector = r.session
    if (!record(selector) || !exactKeys(selector, 'cwd,sessionFile,sessionId')
      || typeof selector.cwd !== 'string' || typeof selector.sessionFile !== 'string' || typeof selector.sessionId !== 'string') throw new Error('invalid selector')
    const session = { cwd: selector.cwd, sessionFile: selector.sessionFile, sessionId: selector.sessionId }
    const { inspectGsdVaultCheckpoints, previewGsdVaultBranch } = await import('./vault-checkpoints.js')
    let result: unknown
    if (r.operation === 'inspect' && exactKeys(r, 'agent,operation,protocol,requestId,session')) {
      result = inspectGsdVaultCheckpoints(sessionsDir, session)
    } else if (r.operation === 'preview' && exactKeys(r, 'agent,entryId,operation,protocol,requestId,session,sourceRevision')
      && typeof r.entryId === 'string' && ID.test(r.entryId) && typeof r.sourceRevision === 'string' && /^[a-f0-9]{64}$/.test(r.sourceRevision)) {
      result = previewGsdVaultBranch(sessionsDir, session, r.entryId, r.sourceRevision)
    } else throw new Error('unsupported operation')
    const receipt = JSON.stringify({ protocol: 1, agent: 'gsd', requestId, ok: true, result }) + '\n'
    if (Buffer.byteLength(receipt) > MAX_OUTPUT_BYTES) throw new Error('response too large')
    process.stdout.write(receipt)
    return 0
  } catch {
    // Refusal must not echo paths, prompts, arbitrary strings or parser diagnostics.
    return rejected(requestId)
  }
}
