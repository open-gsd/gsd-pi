import { createHash } from 'node:crypto'
import { constants, closeSync, fstatSync, lstatSync, mkdtempSync, openSync, readSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { CURRENT_SESSION_VERSION, SessionManager, type FileEntry } from '@gsd/pi-coding-agent/core/session-manager.js'

const MAX_SNAPSHOT_BYTES = 16 * 1024 * 1024
const MAX_CHECKPOINTS = 500
const MAX_PREVIEW_ENTRIES = 4000

export interface NativeGsdSession {
  sessionFile: string
  sessionId: string
  cwd: string
}
export interface CheckpointManifest {
  sourceRevision: string
  supportsFork: false
  activeLeafId: string | null
  checkpoints: { entryId: string; parentEntryId: string | null; timestamp: string; activePath: boolean }[]
  truncated: boolean
}

export function isOpaqueId(value: unknown): value is string {
  return typeof value === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(value)
}

function below(root: string, file: string): string {
  const sub = relative(root, file)
  if (!sub || sub === '..' || sub.startsWith('..' + sep) || isAbsolute(sub)) throw new Error('Outside managed GSD session scope')
  return sub
}

/** Scope is trusted local GSD configuration, never a request-supplied path. */
function exactSnapshot(scope: string, req: NativeGsdSession): { revision: string; session: SessionManager } {
  if (!isAbsolute(scope) || !isAbsolute(req.sessionFile) || !isAbsolute(req.cwd) || !isOpaqueId(req.sessionId)
    || !req.sessionFile.endsWith('.jsonl') || req.sessionFile.includes('\0') || req.cwd.includes('\0')) {
    throw new Error('Exact managed GSD identity required')
  }
  const root = realpathSync(scope)
  const suffix = below(resolve(scope), resolve(req.sessionFile))
  const physical = join(root, suffix)
  // No symlink inside the selected managed root. The root itself may be a
  // legitimate symlink; it is canonicalized once and rechecked.
  if (realpathSync(req.sessionFile) !== physical) throw new Error('Unexpected session symlink')
  const selected = lstatSync(req.sessionFile, { bigint: true })
  if (!selected.isFile() || selected.nlink !== 1n) throw new Error('Not an independent native session file')
  if (process.getuid && selected.uid !== BigInt(process.getuid())) throw new Error('Unexpected session owner')
  // Refuse platforms without verified no-follow semantics.
  if (process.platform === 'win32' || constants.O_NOFOLLOW === undefined) throw new Error('Read-only session inspection unsupported on this platform')
  const fd = openSync(physical, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  let bytes: Buffer
  try {
    const before = fstatSync(fd, { bigint: true })
    if (!before.isFile() || before.size <= 0n || before.size > BigInt(MAX_SNAPSHOT_BYTES)) throw new Error('Unsupported snapshot size')
    if (before.dev !== selected.dev || before.ino !== selected.ino || before.nlink !== 1n) throw new Error('Session changed before snapshot')
    bytes = Buffer.alloc(Number(before.size))
    for (let offset = 0; offset < bytes.length;) {
      const n = readSync(fd, bytes, offset, bytes.length - offset, offset)
      if (!n) throw new Error('Session changed during snapshot')
      offset += n
    }
    const after = fstatSync(fd, { bigint: true })
    const selectedAfter = lstatSync(req.sessionFile, { bigint: true })
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size
      || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs
      || !selectedAfter.isFile() || selectedAfter.dev !== after.dev || selectedAfter.ino !== after.ino
      || selectedAfter.nlink !== 1n || after.nlink !== 1n || realpathSync(req.sessionFile) !== physical || realpathSync(scope) !== root) {
      throw new Error('Session changed during snapshot')
    }
  } finally { closeSync(fd) }

  // Reject lossy UTF-8 and older versions (whose exact native open may migrate
  // records and invent entry identities). Never repair the actual source file.
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  const header = JSON.parse(text.split(/\r?\n/, 1)[0])
  if (header.type !== 'session' || header.version !== CURRENT_SESSION_VERSION) throw new Error('Unsupported native session version')
  // Native exact parsing repairs valid unterminated tails. Use a private
  // temporary copy and remove it before returning, not the source transcript.
  const temp = mkdtempSync(join(tmpdir(), 'gsd-vault-preview-'))
  try {
    const snapshot = join(temp, 'snapshot.jsonl')
    writeFileSync(snapshot, bytes, { mode: 0o600, flag: 'wx' })
    const manager = SessionManager.openExisting(snapshot, { expectedSessionId: req.sessionId, expectedCwd: req.cwd, sessionDir: temp })
    const entries = manager.getEntries()
    const ids = new Set(entries.map(entry => entry.id))
    for (const entry of entries) {
      if (!isOpaqueId(entry.id) || (entry.parentId !== null && (!isOpaqueId(entry.parentId) || !ids.has(entry.parentId)))) throw new Error('Invalid or missing native parent/entry ID')
      if (!Number.isFinite(Date.parse(entry.timestamp))) throw new Error('Unsupported timestamp')
    }
    const all = [manager.getHeader()!, ...entries] as FileEntry[]
    return { revision: createHash('sha256').update(bytes).digest('hex'), session: SessionManager.inMemory(req.cwd, undefined, all) }
  } finally { rmSync(temp, { recursive: true, force: true }) }
}

function selectable(session: SessionManager) {
  const active = new Set(session.getBranch().map(entry => entry.id))
  const points = session.getEntries().filter(entry => entry.type === 'message' && entry.message.role === 'user')
  return {
    checkpoints: points.slice(0, MAX_CHECKPOINTS).map(entry => ({
      entryId: entry.id, parentEntryId: entry.parentId, timestamp: new Date(entry.timestamp).toISOString(),
      activePath: active.has(entry.id),
    })),
    truncated: points.length > MAX_CHECKPOINTS,
  }
}

/** Exact storage ancestry, including inactive sibling paths. Order is never a selector. */
export function inspectGsdVaultCheckpoints(scope: string, req: NativeGsdSession): CheckpointManifest {
  const { revision, session } = exactSnapshot(scope, req)
  return { sourceRevision: revision, supportsFork: false, activeLeafId: session.getLeafEntry()?.id ?? null, ...selectable(session) }
}

/** Validate native branch ancestry in memory only. Do not expose generated label or session identities. */
export function previewGsdVaultBranch(scope: string, req: NativeGsdSession, entryId: string, sourceRevision: string) {
  const { revision, session } = exactSnapshot(scope, req)
  if (revision !== sourceRevision) throw new Error('Source changed; select checkpoint again')
  if (!selectable(session).checkpoints.some(entry => entry.entryId === entryId)) throw new Error('Unsupported or stale checkpoint ID')
  if (session.getBranch(entryId).length > MAX_PREVIEW_ENTRIES) throw new Error('Preview ancestry exceeds response limit')
  const oldId = session.getSessionId()
  session.createBranchedSession(entryId)
  const entries = session.getEntries()
  return {
    retainedEntryIds: entries.filter(entry => entry.type !== 'label').map(entry => entry.id),
    regeneratedLabels: entries.filter(entry => entry.type === 'label').length,
    independentIdentity: session.getSessionId() !== oldId,
    workflowMutation: false as const,
    supportsFork: false as const,
  }
}
