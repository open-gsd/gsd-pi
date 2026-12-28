/**
 * GSD-side checkpoint contract only. Stock cmux must supply a verified native
 * entry anchor before this adapter can be advertised as an available action.
 * A branch is a conversation, not a workflow database snapshot.
 */
import { createHash } from 'node:crypto'
import { closeSync, existsSync, fsyncSync, linkSync, lstatSync, mkdtempSync, openSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { SessionManager, type FileEntry, type SessionHeader } from '@gsd/pi-coding-agent'
import { buildCmuxVaultLaunchArguments } from './cmux-vault.js'

interface NativeAnchor {
  sessionFile: string
  sessionId: string
  cwd: string
  entryId: string
}

export interface GsdVaultCheckpoint extends NativeAnchor {
  /** SHA256 of validated JSON entries, not a timestamp or a guessed turn. */
  sourceRevision: string
}

export interface GsdVaultBranch {
  sessionFile: string
  sessionId: string
  cwd: string
  argv: string[]
}

type BranchHeader = SessionHeader & {
  gsdCheckpointBranch?: {
    requestDigest: string; sourceSessionId: string; entryId: string; sourceRevision: string
    initialEntryCount: number; initialEntriesDigest: string
  }
}

function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function normalizedAnchor(anchor: NativeAnchor): NativeAnchor {
  if (!anchor || typeof anchor.sessionFile !== 'string' || typeof anchor.cwd !== 'string'
    || typeof anchor.sessionId !== 'string' || typeof anchor.entryId !== 'string'
    || !isAbsolute(anchor.sessionFile) || !isAbsolute(anchor.cwd) || !anchor.sessionId.trim() || !anchor.entryId.trim()) {
    throw new Error('Vault checkpoint requires an exact session file, cwd, session ID and native entry ID')
  }
  return { sessionFile: resolve(anchor.sessionFile), sessionId: anchor.sessionId, cwd: resolve(anchor.cwd), entryId: anchor.entryId }
}

function snapshot(anchor: NativeAnchor): FileEntry[] {
  const entries = SessionManager.readExistingSnapshot(anchor.sessionFile, {
    expectedSessionId: anchor.sessionId, expectedCwd: anchor.cwd,
  })
  // Native entry IDs are a versioned contract. Do not invent IDs by migrating
  // legacy checkpoint formats or silently accept a detached/missing parent.
  if ((entries[0] as SessionHeader).version !== 3) throw new Error('Unsupported Vault checkpoint session version')
  const ids = new Set(entries.slice(1).map(entry => entry.id))
  for (const entry of entries.slice(1)) {
    if (entry.type === 'session' || (entry.parentId !== null && !ids.has(entry.parentId))) {
      throw new Error('Vault checkpoint session has a missing parent')
    }
  }
  // Native first-message edits reset the leaf, retaining old roots in the file.
  // The explicitly selected entry determines its own unambiguous ancestry.
  if (!ids.has(anchor.entryId)) throw new Error('Vault checkpoint native entry was not found')
  return entries
}

/** Capture an explicit, authorized native anchor. Doesn't make a checkpoint by guessing. */
export function identifyGsdVaultCheckpoint(input: NativeAnchor): GsdVaultCheckpoint {
  const anchor = normalizedAnchor(input)
  return { ...anchor, sourceRevision: digest(snapshot(anchor)) }
}

/**
 * Create a persistent detached branch from the exact selected ancestry.
 * requestId is scoped to the source session directory and must be retained by
 * the caller across retries. The deterministic destination is published only
 * after all bytes are written; concurrent retries reconcile, never overwrite.
 * No cmux call, process launch, provider request or workflow DB access.
 */
export function createGsdVaultBranch(
  checkpoint: GsdVaultCheckpoint,
  requestId: string,
  launch: { home: string; launcher: readonly string[] },
): GsdVaultBranch {
  const anchor = normalizedAnchor(checkpoint)
  if (typeof requestId !== 'string' || !requestId.trim() || requestId.length > 256 || !/^[a-f0-9]{64}$/.test(checkpoint.sourceRevision)) {
    throw new Error('Vault branch requires a valid request identity and exact source revision')
  }
  if (!launch || !Array.isArray(launch.launcher) || !launch.launcher.length
    || launch.launcher.some(arg => typeof arg !== 'string' || !arg)
    || typeof launch.home !== 'string' || !isAbsolute(launch.home)) {
    throw new Error('Exact GSD launcher and home are required')
  }
  const requestDigest = digest([anchor, checkpoint.sourceRevision, launch.home, launch.launcher])
  const provenance = { requestDigest, sourceSessionId: anchor.sessionId, entryId: anchor.entryId, sourceRevision: checkpoint.sourceRevision }
  const sessionId = `vault-${digest(requestId)}`
  const sessionDir = dirname(anchor.sessionFile)
  const sessionFile = join(sessionDir, `${sessionId}.jsonl`)
  if (sessionId === anchor.sessionId || sessionFile === anchor.sessionFile) throw new Error('Vault branch must be independent of its source')
  const result = () => ({
    sessionFile, sessionId, cwd: anchor.cwd,
    argv: buildCmuxVaultLaunchArguments(launch.home, launch.launcher, sessionFile, sessionId),
  })
  const reconcile = (): GsdVaultBranch => {
    if (!lstatSync(sessionFile).isFile()) throw new Error('Vault branch result is not a regular file')
    const entries = SessionManager.readExistingSnapshot(sessionFile, { expectedSessionId: sessionId, expectedCwd: anchor.cwd })
    const header = entries[0] as BranchHeader
    if (header.parentSession !== anchor.sessionFile || !header.gsdCheckpointBranch || Object.entries(provenance).some(([key, value]) => header.gsdCheckpointBranch?.[key as keyof typeof provenance] !== value)) {
      throw new Error('Vault branch request conflicts with an existing result')
    }
    const receipt = header.gsdCheckpointBranch
    const count = receipt.initialEntryCount
    // A valid header is not evidence that the branch still contains its
    // committed ancestry. Check the original prefix, not later continuation.
    if (!Number.isSafeInteger(count) || count <= 0 || count > entries.length - 1
      || digest(entries.slice(1, count + 1)) !== receipt.initialEntriesDigest) {
      throw new Error('Vault branch result has missing or changed committed ancestry')
    }
    return result()
  }
  // Recover a committed result even if the source subsequently advanced. A
  // retry of creation must not fork a second branch or rewind continued work.
  if (existsSync(sessionFile)) return reconcile()

  const entries = snapshot(anchor)
  if (digest(entries) !== checkpoint.sourceRevision) throw new Error('Vault checkpoint source changed; select it again')
  const detached = SessionManager.inMemory(anchor.cwd, undefined, entries)
  const selected = detached.getBranch(anchor.entryId)
  if (!selected.some(entry => entry.type === 'message' && (entry.message.role === 'user' || entry.message.role === 'assistant'))) {
    throw new Error('Vault checkpoint does not contain a conversation')
  }
  // Use native tree branching, including label re-chaining and child usage
  // exclusion. Its in-memory mode cannot write the source or a new file.
  detached.createBranchedSession(anchor.entryId)
  const initialEntries = detached.getEntries()
  const header: BranchHeader = {
    ...detached.getHeader()!,
    id: sessionId,
    parentSession: anchor.sessionFile,
    gsdCheckpointBranch: { ...provenance, initialEntryCount: initialEntries.length, initialEntriesDigest: digest(initialEntries) },
  }
  const bytes = [header, ...initialEntries].map(entry => JSON.stringify(entry) + '\n').join('')
  // The temporary file lives on the same filesystem; link is an atomic
  // create-if-absent, unlike a replacing rename. No partial result is exposed.
  const staging = mkdtempSync(join(sessionDir, '.vault-branch-'))
  const tempFile = join(staging, 'branch.tmp')
  try {
    const fd = openSync(tempFile, 'wx', 0o600)
    try { writeFileSync(fd, bytes); fsyncSync(fd) } finally { closeSync(fd) }
    try { linkSync(tempFile, sessionFile) } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return reconcile()
      throw error
    }
    return reconcile()
  } finally {
    rmSync(staging, { recursive: true, force: true })
  }
}
