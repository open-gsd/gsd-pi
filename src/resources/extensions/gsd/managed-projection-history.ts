import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";

import {
  acquireProjectionRootIdentityLock,
  isProjectionRootIdentityLockAvailable,
  type ProjectionRootIdentityLock,
} from "@gsd/native/file-identity";

import { isValidCompatMarker } from "./compat/compat-marker-validation.js";
import { computeProjectionSha } from "./projection-content-hash.js";
import { withProjectionMutationSync } from "./database-maintenance-fence.js";
import { gsdProjectionRoot, normalizeRealPath } from "./paths.js";
import { nonPlainStatePath } from "./safe-path.js";
import { classifyGsdLogicalPath } from "./projection-path-policy.js";
import { shouldCopyDeleteOnRenameFailure } from "./projection-observation.js";

function historyPath(targetRoot: string): string {
  return join(gsdProjectionRoot(targetRoot), "migration", "managed-outputs.json");
}

function journalRoot(targetRoot: string): string {
  return join(gsdProjectionRoot(targetRoot), "migration", "projection-mutations");
}

const HISTORY_LOGICAL_PATH = "migration/managed-outputs.json";
const JOURNAL_LOGICAL_ROOT = "migration/projection-mutations";
const UNBOUND_EVIDENCE_LOGICAL_PATH = "migration/unbound-projection-evidence.json";
const NATIVE_EVIDENCE_LOGICAL_ROOT = "migration/native-projection-evidence";
const PROJECTION_ROOT_LOCK_RETRY_DELAYS_MS = [5, 10, 20, 40] as const;
const projectionRootLockRetrySleep = new Int32Array(new SharedArrayBuffer(4));

interface NativeProjectionEvidenceDescriptor {
  readonly version: 2;
  readonly sequence: number;
  readonly token: string;
  readonly checksum: string;
  readonly phase: "retained" | "resolving";
  readonly kind: "quarantine";
  readonly scope: "file";
  readonly evidencePath: string;
  readonly sourcePath: string;
  readonly evidenceIdentity: string;
  readonly logicalPath: string;
  readonly contentDigest: string;
  readonly reason: string;
}

let managedProjectionApplyFaultForTest: (() => void) | null = null;
let managedProjectionWriteFaultForTest: ((logicalPath: string) => void) | null = null;
let legacyProjectionCleanupBoundaryForTest: (() => void) | null = null;
let legacyProjectionCleanupExchangeFaultForTest: (() => void) | null = null;
let unboundEvidenceResolutionFaultForTest: (() => void) | null = null;
let unboundEvidenceCopyFaultForTest: (() => void) | null = null;
let unboundEvidenceGuardFaultForTest: (() => void) | null = null;
let unboundEvidenceRemovalFaultForTest: (() => void) | null = null;
let unboundEvidenceAcknowledgementFaultForTest: (() => void) | null = null;
let unboundEvidenceExchangeFaultForTest: ((invoke: () => void) => void) | null = null;
// Boundary hook for the managed projection-root operation body, used to force
// an exhausted transient sharing violation at the native boundary so the
// degradation contract (plain-fs fallback on os-error-32 exhaustion) can be
// exercised without a real Windows Defender contention. Fires only inside
// withManagedProjectionRoot, never on the atomic-write begin/apply/commit
// channel, so the atomic-write degradation tests stay independent.
let managedProjectionRootBoundaryForTest: ((boundary: "operation") => void) | null = null;

export function _setManagedProjectionApplyFaultForTest(fault: (() => void) | null): void {
  managedProjectionApplyFaultForTest = fault;
}

export function _setManagedProjectionWriteFaultForTest(fault: ((logicalPath: string) => void) | null): void {
  managedProjectionWriteFaultForTest = fault;
}

export function _setLegacyProjectionCleanupBoundaryForTest(fault: (() => void) | null): void {
  legacyProjectionCleanupBoundaryForTest = fault;
}

export function _setLegacyProjectionCleanupExchangeFaultForTest(fault: (() => void) | null): void {
  legacyProjectionCleanupExchangeFaultForTest = fault;
}

export function _setUnboundEvidenceResolutionFaultForTest(fault: (() => void) | null): void {
  unboundEvidenceResolutionFaultForTest = fault;
}

export function _setUnboundEvidenceCopyFaultForTest(fault: (() => void) | null): void {
  unboundEvidenceCopyFaultForTest = fault;
}

export function _setUnboundEvidenceGuardFaultForTest(fault: (() => void) | null): void {
  unboundEvidenceGuardFaultForTest = fault;
}

export function _setUnboundEvidenceRemovalFaultForTest(fault: (() => void) | null): void {
  unboundEvidenceRemovalFaultForTest = fault;
}

export function _setUnboundEvidenceAcknowledgementFaultForTest(fault: (() => void) | null): void {
  unboundEvidenceAcknowledgementFaultForTest = fault;
}

export function _setUnboundEvidenceExchangeFaultForTest(
  fault: ((invoke: () => void) => void) | null,
): void {
  unboundEvidenceExchangeFaultForTest = fault;
}

// Forces the managed projection-root operation body to throw at its native
// boundary, so the degraded-on-exhaustion fallbacks can be exercised locally.
export function _setManagedProjectionRootBoundaryForTest(
  fault: ((boundary: "operation") => void) | null,
): void {
  managedProjectionRootBoundaryForTest = fault;
}

interface PersistedManagedProjectionMutation {
  readonly targetRoot: string;
  readonly journalPath: string;
  readonly logicalPath: string;
  readonly operation: "write" | "remove" | "remove-tree";
  readonly legacyCleanup: boolean;
  readonly content: string | null;
  readonly encoding: BufferEncoding | null;
  temporaryPath: string | null;
  temporaryIdentity: string | null;
  replacementPath: string | null;
  replacementIdentity: string | null;
  quarantinePath: string | null;
  quarantineIdentity: string | null;
  originalDigest: string | null;
  placeholderIdentity: string | null;
  exchangeGuardPath: string;
  exchangeGuardIdentity: string | null;
  exchangeState: PersistedProjectionExchange | null;
  // Consecutive transient replay failures (EBUSY / sharing violation /
  // os error 32). Persisted so the count survives process restarts; a
  // journal entry that deterministically fails its exchange replay must
  // escalate to retained evidence instead of wedging every render (#2108).
  replayFailureCount: number | null;
}

// Retire a journal entry to retained evidence once its exchange replay has
// failed transiently this many times: projections are regenerable from the
// DB, so a bounded retry beats replaying forever.
const MANAGED_PROJECTION_REPLAY_FAILURE_LIMIT = 3;

interface PersistedProjectionExchange {
  readonly leftPath: string;
  readonly rightPath: string;
  readonly leftIdentity: string;
  readonly rightIdentity: string;
  readonly guardPath: string;
  readonly guardIdentity: string;
}

export interface ManagedProjectionMutation extends PersistedManagedProjectionMutation {
  readonly handle: ProjectionRootIdentityLock;
}

export interface UnboundProjectionEvidence {
  readonly evidenceId: string;
  readonly evidencePath: string;
  readonly evidenceIdentity: string | null;
  readonly contentDigest: string;
  readonly kind: "temporary" | "quarantine" | "canonical";
  readonly logicalPath: string;
  readonly scope: "file" | "tree";
  readonly transition: "retained" | "resolving";
  readonly origin?: "native-control";
  readonly resolution?: UnboundProjectionEvidenceResolution;
}

interface PersistedNativeDeletionAcknowledgement {
  readonly phase: "prepared";
  readonly beforeContentDigest: string;
  readonly afterContentDigest: string;
}

type PersistedUnboundProjectionEvidence = UnboundProjectionEvidence & {
  readonly nativeDeletionAckPending?: true;
  readonly nativeDeletionAck?: PersistedNativeDeletionAcknowledgement;
};

export type UnboundProjectionEvidenceResolutionAction = "discard" | "preserve" | "restore";

interface UnboundProjectionEvidenceResolution {
  readonly action: UnboundProjectionEvidenceResolutionAction;
  readonly currentIdentity: string;
  readonly contentDigest: string;
  readonly destinationPath: string | null;
  guardPath: string;
  guardIdentity: string | null;
  readonly stagingPath: string | null;
  stagingIdentity: string | null;
  exchangePath: string | null;
  exchangeIdentity: string | null;
  resolvedViaCopyFallback?: boolean;
  phase: "prepared" | "copying" | "guarded" | "published" | "deleting";
}

function logicalProjectionPath(targetRoot: string, filePath: string): string {
  // Use realpathSync.native on both sides so the root and the target resolve to
  // the same canonical form. gsdProjectionRoot already normalizes via
  // realpathSync.native, which on Windows expands 8.3 short names (RUNNER~1 ->
  // runneradmin) and normalizes drive-letter case; the plain realpathSync used
  // for the target did not, so relative() saw two different roots and rejected
  // an in-root path as "outside the GSD root".
  const root = realpathSync.native(gsdProjectionRoot(targetRoot));
  let ancestor = resolve(filePath);
  const tail: string[] = [];
  while (!existsSync(ancestor)) {
    tail.unshift(basename(ancestor));
    ancestor = dirname(ancestor);
  }
  const absolute = join(realpathSync.native(ancestor), ...tail);
  const logicalPath = relative(root, absolute).replaceAll("\\", "/");
  if (logicalPath.length === 0
    || logicalPath.startsWith("../")
    || logicalPath.includes("\0")
    || logicalPath.split("/").some((part) => part.length === 0 || part === "." || part === "..")) {
    throw new Error("managed projection path is outside the GSD root");
  }
  return logicalPath;
}

function openManagedProjectionRoot(targetRoot: string): ProjectionRootIdentityLock {
  const projectionRoot = gsdProjectionRoot(targetRoot);
  const stat = lstatSync(projectionRoot, { bigint: true });
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error("managed projection root is not an identity-stable directory");
  }
  return acquireProjectionRootIdentityLock(
    realpathSync(projectionRoot),
    stat.dev.toString(),
    stat.ino.toString(),
    waitForProjectionRoot,
  );
}

function isTransientProjectionRootLockError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current = error;
  while (current !== null && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const candidate = current as { code?: unknown; message?: unknown; cause?: unknown };
    if (candidate.code === "EBUSY") return true;
    if (typeof candidate.message === "string"
      && /\bEBUSY\b|sharing violation|os error 32|projection root is busy/iu.test(candidate.message)) {
      return true;
    }
    current = candidate.cause;
  }
  return false;
}

function projectionErrorMessage(error: unknown): string | null {
  return error instanceof Error ? error.message : null;
}

// Deterministic exchange/deletion protocol failures, classified by error
// class rather than a single error-message substring: a native wording change
// must not turn a recoverable retention into a permanent journal wedge.
function isUnexpectedOccupantError(error: unknown): boolean {
  const message = projectionErrorMessage(error);
  return message !== null
    && /unexpected occupant retained in guard|retained unexpected occupants/u.test(message);
}

function isJournaledExchangeIdentityChangedError(error: unknown): boolean {
  const message = projectionErrorMessage(error);
  return message !== null
    && message.includes("projection identity changed during journaled exchange");
}

function isDeterministicExchangeIdentityError(error: unknown): boolean {
  return isUnexpectedOccupantError(error) || isJournaledExchangeIdentityChangedError(error);
}

// Completed journal retirements (#2879): every retention site records the
// participant evidence rows and removes the journal entry BEFORE throwing this
// stable message, so the entry is already converged when the error escapes.
// Matched by exact equality, never a substring: a native error quoting a
// managed path that happens to contain the phrase must not read as a
// retirement (Codex round 1).
function isRetiredProjectionExchangeError(error: unknown): boolean {
  const message = projectionErrorMessage(error);
  return message === "managed projection target identity changed; recovery evidence retained"
    || message === "managed projection target kind changed; recovery evidence retained";
}

// Deterministic native control-publication replay failures (#2154): a stale
// prepared intent (.gsd-control-*.json.intent) whose publication can no
// longer complete throws these on every projection-root open, wedging every
// render. Classified by message so a native wording change fails loud
// instead of silently skipping the supervised quarantine.
function isControlPublicationEvidenceError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current = error;
  while (current !== null && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const candidate = current as { message?: unknown; cause?: unknown };
    if (typeof candidate.message === "string"
      && /control publication content evidence changed|control publication evidence retention is incomplete/u
        .test(candidate.message)) {
      return true;
    }
    current = candidate.cause;
  }
  return false;
}

// Exhausted native sharing-violation retries (#2355 family, #2883): the
// engine's Windows retry schedule ran out renaming a node inside the
// projection root — among them the control-publication renames a pending
// mutation's retention publishes on every managed open — and the same
// failure returns deterministically (stable staging/destination names across
// fresh processes, no visible control artifact). Writes stay fail-loud; the
// doctor evidence assessment classifies this so the retained rows stay
// enumerable. Matched as an anchored full-message scaffold, never a
// substring: the engine builds the message verbatim around the two paths, so
// an unrelated error quoting a managed pathname that happens to contain a
// phrase must not read as an exhaustion (the #2880 classifier lesson).
export function isExhaustedTransientProjectionSharingError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current = error;
  while (current !== null && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const candidate = current as { message?: unknown; cause?: unknown };
    if (typeof candidate.message === "string"
      && /^projection root operation failed: transient projection root sharing violation while .+ after \d+ attempts:/u
        .test(candidate.message)) {
      return true;
    }
    current = candidate.cause;
  }
  return false;
}

// Structural native rejections (#2648): the lock refused a node inside the
// projection root — a directory where a file belongs, a reparse point, a
// device. Unlike the transient sharing-violation family these never resolve
// by retrying and must never feed the health latch: writes stay fail-closed.
// Matched on the stable leading phrase, which path-bearing engine builds keep
// verbatim, plus the named control-file obstruction raised below.
export function isStructuralProjectionRootError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current = error;
  while (current !== null && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const candidate = current as { message?: unknown; cause?: unknown };
    if (typeof candidate.message === "string"
      && /projection root contains an unsupported (?:node|reparse point)|managed projection control file is obstructed by/u
        .test(candidate.message)) {
      return true;
    }
    current = candidate.cause;
  }
  return false;
}

class ProjectionRecordError extends Error {
  readonly path: string;

  constructor(path: string, reason: string, cause?: unknown) {
    super(`${reason}: ${path}`, { cause });
    this.path = path;
  }
}

// JSON.parse can quote file contents. Keep its exception out of logs and notices.
function parseProjectionJson(path: string, bytes: Buffer): unknown {
  try {
    return JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new ProjectionRecordError(path, "Invalid JSON");
  }
}

// Reads a protocol control file through the lock. Engine builds before #2648
// reject a directory occupant with a bare, path-less "projection root
// contains an unsupported node", which leaves the node unidentifiable once
// the tree has changed. Name the obstructed logical path the way the
// write-target obstruction gate does. The kind probe runs only after a
// failed read, so the healthy path costs nothing.
function readProjectionControlFile(handle: ProjectionRootIdentityLock, logicalPath: string): unknown {
  try {
    return parseProjectionJson(logicalPath, handle.readFile(logicalPath));
  } catch (error) {
    if (!isStructuralProjectionRootError(error)) throw error;
    let occupantKind: string;
    try {
      occupantKind = handle.pathKind(logicalPath);
    } catch {
      throw error;
    }
    if (occupantKind !== "directory") throw error;
    throw new ProjectionRecordError(logicalPath, "managed projection control file is obstructed by a directory", error);
  }
}

function openManagedProjectionRootWithRetry<T>(
  open: () => T,
  wait: (delayMs: number) => void = (delayMs) => {
    Atomics.wait(projectionRootLockRetrySleep, 0, 0, delayMs);
  },
  delays: readonly number[] = PROJECTION_ROOT_LOCK_RETRY_DELAYS_MS,
): T {
  for (let attempt = 0; ; attempt++) {
    try {
      return open();
    } catch (error) {
      const delay = delays[attempt];
      if (delay === undefined || !isTransientProjectionRootLockError(error)) throw error;
      wait(delay);
    }
  }
}

function waitForProjectionRoot(open: () => ProjectionRootIdentityLock): ProjectionRootIdentityLock {
  const delays = process.platform === "win32" ? [5, 10, 20, 40, 80, 160, 320, 640, 850] : undefined;
  return openManagedProjectionRootWithRetry(open, undefined, delays);
}

export function _openManagedProjectionRootWithRetryForTest<T>(
  open: () => T,
  wait: (delayMs: number) => void,
): T {
  return openManagedProjectionRootWithRetry(open, wait);
}

function withManagedProjectionRoot<T>(
  targetRoot: string,
  operation: (handle: ProjectionRootIdentityLock) => T,
  open?: (root: string) => ProjectionRootIdentityLock,
): T {
  // The native control-publication replay can throw during the open itself
  // or during the first journal-directory access inside the operation, so
  // both are covered by the supervised retry (#2154).
  const run = (): T => {
    const handle = open ? openManagedProjectionRootWithRetry(() => open(targetRoot)) : openManagedProjectionRoot(targetRoot);
    try {
      managedProjectionRootBoundaryForTest?.("operation");
      return operation(handle);
    } finally {
      handle.close();
    }
  };
  try {
    return run();
  } catch (error) {
    // A stale prepared control-publication intent wedges every attempt
    // deterministically (#2154): the native replay of the pending intent
    // throws before any JS reconciliation can run. Quarantine the stale
    // intents (never an in-flight publication) and retry once.
    if (!isControlPublicationEvidenceError(error)
      || !quarantineStaleControlPublicationIntents(targetRoot)) {
      throw error;
    }
    return run();
  }
}

export function _withManagedProjectionRootAtForTest<T>(
  targetRoot: string,
  open: () => ProjectionRootIdentityLock,
  operation: (handle: ProjectionRootIdentityLock) => T,
): T {
  return withManagedProjectionRoot(targetRoot, operation, open);
}

// Control-publication protocol artifacts live in the journal directory; the
// native engine replays each pending intent on every projection-root open
// (during the open and again on the first journal-directory listing). The
// family covers the intent, its torn prepared successor, and the staging
// siblings of one interrupted publication.
const CONTROL_PUBLICATION_INTENT_NAME
  = /^\.gsd-control-.+\.json\.(?:intent(?:\.prepared)?|temporary|replaced)$/u;

export function isControlPublicationIntentName(name: string): boolean {
  return CONTROL_PUBLICATION_INTENT_NAME.test(name);
}

// 2x the projection-lock-transient backoff schedule (recovery-policy.ts
// PROJECTION_LOCK_TRANSIENT_BACKOFF_MS, 61s in total): a publication still
// in flight under the code's own retry schedules cannot be older than this,
// and an intent that old has already failed its replay on every open since
// it was written. A fresher artifact is never touched.
export const CONTROL_INTENT_QUARANTINE_MIN_AGE_MS = 122_000;

// Quarantine destination, outside every protocol-scanned directory (the
// native replay scan reads migration/projection-mutations/, the evidence
// readers read migration/native-projection-evidence/ and
// migration/unbound-projection-evidence.json).
const QUARANTINED_CONTROL_PUBLICATIONS_ROOT = "migration/quarantined-control-publications";

// A durable .intent record must look like a native control-publication
// record before this path will move it: an externally planted or corrupted
// file is ambiguous, stays untouched, and keeps failing loudly. A torn
// .intent.prepared (interrupted mid-write) is an expected interrupted shape
// and needs no parse.
function looksLikeControlPublicationIntent(path: string, name: string): boolean {
  if (name.endsWith(".intent.prepared")) return true;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return parsed !== null && typeof parsed === "object"
      && typeof (parsed as Record<string, unknown>)["sequence"] === "number"
      && typeof (parsed as Record<string, unknown>)["phase"] === "string";
  } catch (error) {
    if (error instanceof SyntaxError) return false;
    throw error;
  }
}

// Supervised pre-open reconciliation (#2154): move stale control-publication
// artifacts out of the journal directory (plain fs, no lock — the attempt
// that led here already failed) so the native replay stops throwing, and
// record a sidecar next to each move for review. Returns whether anything
// was quarantined; ambiguous or in-flight state stays untouched and keeps
// failing loudly.
function quarantineStaleControlPublicationIntents(targetRoot: string): boolean {
  return withProjectionMutationSync(historyPath(targetRoot), () => {
    const journalDirectory = journalRoot(targetRoot);
    let names: string[];
    try {
      names = readdirSync(journalDirectory);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    }
    const quarantineDirectory = join(gsdProjectionRoot(targetRoot), ...QUARANTINED_CONTROL_PUBLICATIONS_ROOT.split("/"));
    let quarantined = 0;
    for (const name of names.sort()) {
      if (!CONTROL_PUBLICATION_INTENT_NAME.test(name)) continue;
      const artifactPath = join(journalDirectory, name);
      let stat;
      try {
        stat = lstatSync(artifactPath);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        continue;
      }
      if (stat.isSymbolicLink() || !stat.isFile()) continue;
      if (Date.now() - stat.mtimeMs < CONTROL_INTENT_QUARANTINE_MIN_AGE_MS) continue;
      if (!looksLikeControlPublicationIntent(artifactPath, name)) continue;
      const content = readFileSync(artifactPath);
      mkdirSync(quarantineDirectory, { recursive: true });
      // Nonce suffix: the move must never overwrite an already-quarantined
      // artifact, and the exclusive sidecar write must stay collision-free.
      const destination = join(quarantineDirectory, `${name}.${randomUUID()}.quarantined`);
      renameSync(artifactPath, destination);
      writeFileSync(`${destination}.json`, `${JSON.stringify({
        reason: "stale-control-publication-intent",
        quarantinedAt: new Date().toISOString(),
        originalPath: `${JOURNAL_LOGICAL_ROOT}/${name}`,
        quarantinedPath: `${QUARANTINED_CONTROL_PUBLICATIONS_ROOT}/${basename(destination)}`,
        contentDigest: `sha256:${createHash("sha256").update(content).digest("hex")}`,
        contentBytes: content.byteLength,
      }, null, 2)}\n`, { flag: "wx" });
      quarantined++;
    }
    return quarantined > 0;
  });
}

// Wedge-detection floor for pending projection-journal exchanges (R004).
// Same derivation as CONTROL_INTENT_QUARANTINE_MIN_AGE_MS (2x the 61s
// transient replay backoff schedule) doubled again: an exchange that is
// still pending WITHOUT a persisted replay failure is expected to be
// in-flight or mid-retry, so only an entry past this window is reported as
// wedged. A persisted replayFailureCount >= 1 flags regardless of age.
export const PROJECTION_JOURNAL_WEDGE_MIN_AGE_MS = 244_000;

export interface ProjectionJournalWedgeFinding {
  readonly journalName: string;
  readonly logicalPath: string;
  readonly operation: string;
  readonly exchangeState: { readonly leftPath: string; readonly rightPath: string };
  readonly replayFailureCount: number | null;
  readonly ageMs: number;
}

export interface ProjectionJournalMalformedEntry {
  readonly journalName: string;
  readonly reason: string;
}

export interface ProjectionJournalWedgeScan {
  readonly wedges: ProjectionJournalWedgeFinding[];
  readonly malformed: ProjectionJournalMalformedEntry[];
}

// Recovery accepts names that can also contain terminal controls or command
// text. Keep reporting the exchange, but only display ordinary plan paths.
export function projectionJournalDisplayPath(value: string, kind: "journal" | "plan"): string | undefined {
  if (kind === "journal") {
    return /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.json$/u.test(value)
      ? `.gsd/${JOURNAL_LOGICAL_ROOT}/${value}` : undefined;
  }
  return isProjectRelativePath(value) && /^[\p{L}\p{M}\p{N}._/-]+$/u.test(value)
    ? `.gsd/${value}` : undefined;
}

// Lock-free journal-wedge scan (R004): plain readdir + read + parse, never
// opens the projection-root identity lock and never replays, so it reports
// on exactly the wedged stores where every managed open throws. Control-
// publication intents have their own supervised scan and are skipped. An
// entry with a pending exchangeState is a wedge when its replay already
// failed (persisted replayFailureCount >= 1, surviving restarts per #2108)
// or when it simply aged past PROJECTION_JOURNAL_WEDGE_MIN_AGE_MS; a fresh
// pending exchange is in-flight and stays unreported. Per-entry parse
// failures list as malformed findings instead of throwing; only a journal
// directory read failure other than ENOENT bubbles (the doctor caller
// converts it to a warning).
export function scanProjectionJournalWedges(basePath: string): ProjectionJournalWedgeScan {
  const journalDirectory = journalRoot(basePath);
  const wedges: ProjectionJournalWedgeFinding[] = [];
  const malformed: ProjectionJournalMalformedEntry[] = [];
  if (nonPlainStatePath(gsdProjectionRoot(basePath), journalDirectory, "links")) return { wedges, malformed };
  let names: string[];
  try {
    names = readdirSync(journalDirectory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { wedges, malformed };
    throw error;
  }
  const now = Date.now();
  for (const name of names.sort()) {
    if (isControlPublicationIntentName(name)) continue;
    const entryPath = join(journalDirectory, name);
    let stat;
    try {
      stat = lstatSync(entryPath);
    } catch {
      // Raced away by a converging managed open between readdir and stat:
      // nothing to report for this name.
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) continue;
    // Same filter as recoverManagedProjectionMutations: clearly foreign
    // files (e.g. .DS_Store) are skipped, never parsed as journals; files
    // inside the .gsd namespace are interrupted journal-bound artifacts,
    // which recovery treats as fail-closed anomalies, so they list as
    // malformed instead of silently disappearing from the report. Review
    // feedback on PR #3427: a normal write leaves a .gsd-projection-tmp-*
    // file in the journal folder only for a moment, so non-JSON .gsd*
    // files report only after the same waiting window as entries
    // (PROJECTION_JOURNAL_WEDGE_MIN_AGE_MS) — a fresh one is in-flight.
    if (!name.endsWith(".json")) {
      // #3449: a stop during a journal save on macOS or Linux leaves the
      // temporary copy that was never published; recovery skips it and the
      // last saved .json entry counts, so the wedge scan skips it too
      // instead of reporting a malformed journal recovery deliberately
      // ignores.
      if (/^\.gsd-projection-tmp-[0-9a-f-]{36}\.json-\d+-\d+$/u.test(name)) continue;
      if (name.startsWith(".gsd") && now - stat.mtimeMs >= PROJECTION_JOURNAL_WEDGE_MIN_AGE_MS) {
        malformed.push({ journalName: name, reason: "non-JSON file in the .gsd namespace (recovery treats it as an invalid journal)" });
      }
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(entryPath, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      malformed.push({ journalName: name, reason: "entry is not readable JSON" });
      continue;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      malformed.push({ journalName: name, reason: "entry is not a JSON object" });
      continue;
    }
    const record = parsed as Record<string, unknown>;
    const logicalPath = record["logicalPath"];
    // persistMutation() stores the operation with the "v2-" prefix; strip
    // it exactly like validateMutation() does so real journals are
    // recognized instead of listing as malformed.
    const storedOperation = record["operation"];
    const operation = typeof storedOperation === "string" ? storedOperation.replace(/^v2-/u, "") : storedOperation;
    if (typeof logicalPath !== "string" || logicalPath.length === 0
      || (operation !== "write" && operation !== "remove" && operation !== "remove-tree")) {
      malformed.push({ journalName: name, reason: "entry lacks logicalPath or a known operation" });
      continue;
    }
    const exchange = record["exchangeState"];
    if (exchange === null || exchange === undefined) continue;
    if (typeof exchange !== "object" || Array.isArray(exchange)
      || typeof (exchange as Record<string, unknown>)["leftPath"] !== "string"
      || typeof (exchange as Record<string, unknown>)["rightPath"] !== "string") {
      malformed.push({ journalName: name, reason: "entry holds a pending exchange in an unreadable shape" });
      continue;
    }
    // Same lenient read as validateMutation: a corrupted count reads as
    // "no failures yet" (worst case: age-based detection catches it later).
    const rawFailureCount = record["replayFailureCount"];
    const replayFailureCount = typeof rawFailureCount === "number"
      && Number.isInteger(rawFailureCount) && rawFailureCount >= 0
      ? rawFailureCount
      : null;
    const ageMs = now - stat.mtimeMs;
    if ((replayFailureCount ?? 0) >= 1 || ageMs >= PROJECTION_JOURNAL_WEDGE_MIN_AGE_MS) {
      wedges.push({
        journalName: name,
        logicalPath,
        operation,
        exchangeState: {
          leftPath: (exchange as Record<string, unknown>)["leftPath"] as string,
          rightPath: (exchange as Record<string, unknown>)["rightPath"] as string,
        },
        replayFailureCount,
        ageMs,
      });
    }
  }
  return { wedges, malformed };
}

export function _withManagedProjectionRootForTest<T>(
  open: () => ProjectionRootIdentityLock,
  operation: (handle: ProjectionRootIdentityLock) => T,
): T {
  return withManagedProjectionRoot("", operation, open);
}

export function _recoverManagedProjectionMutationsForTest(
  open: (targetRoot: string) => ProjectionRootIdentityLock,
  targetRoot: string,
): void {
  withManagedProjectionRoot(targetRoot, (handle) => {
    recoverManagedProjectionMutations(targetRoot, handle);
  }, open);
}

function isProjectRelativePath(value: unknown): value is string {
  if (typeof value !== "string" || value.includes("\\") || value.includes("\0")) return false;
  // Unix allows colons in names. Never interpret a leading drive prefix as a project path.
  if (process.platform === "win32" ? value.includes(":") : /^[a-z]:/iu.test(value)) return false;
  return value.split("/").every(part => part !== "" && part !== "." && part !== "..");
}

function parseManagedProjectionPaths(value: unknown): string[] {
  if (!Array.isArray(value) || !value.every(isProjectRelativePath)) {
    throw new Error("managed projection history is invalid");
  }
  return [...new Set(value)].sort();
}

// Plain-fs counterpart of the native history read. The native
// ProjectionRootIdentityLock reads with AT_SYMLINK_NOFOLLOW, so a symlinked (or
// otherwise non-regular) managed-outputs.json is never followed: doing so could
// read from outside the projection root, or mask the history as "missing" when
// a symlink's target is absent. Mirror that here with an lstat-based check that
// treats only a genuinely absent file as empty and rejects symlinks/non-files
// before reading.
function readFallbackManagedProjectionPaths(path: string): string[] {
  let stat;
  try {
    stat = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    throw new Error("managed projection history is not a regular file");
  }
  return parseManagedProjectionPaths(parseProjectionJson(HISTORY_LOGICAL_PATH, readFileSync(path)));
}

function readManagedProjectionPaths(handle: ProjectionRootIdentityLock): string[] {
  if (!handle.pathExists(HISTORY_LOGICAL_PATH)) return [];
  return parseManagedProjectionPaths(readProjectionControlFile(handle, HISTORY_LOGICAL_PATH));
}

function recordManagedProjectionLogicalPath(handle: ProjectionRootIdentityLock, logicalPath: string): void {
  const paths = new Set(readManagedProjectionPaths(handle));
  if (paths.has(logicalPath)) return;
  paths.add(logicalPath);
  handle.writeFile(HISTORY_LOGICAL_PATH, Buffer.from(`${JSON.stringify([...paths].sort(), null, 2)}\n`));
}

// Retention contract: the history doubles as a deletion allowlist for later
// migrations, so entries are kept even after their paths are removed through
// the managed mutation channel (a migration may still need to delete an
// artifact that was rendered again between attempts). Dropping missing-path
// entries is therefore unsafe: the flat string array carries no metadata to
// distinguish a channel-removed path from one that vanished externally, and
// the allowlist semantics are pinned by the migration safety tests. Growth is
// bounded structurally instead: entries are deduplicated by logical path, so
// the file holds at most one short string per distinct managed projection
// path the project has ever produced.

function evidenceId(evidencePath: string, kind: string, logicalPath: string, scope: string): string {
  const digest = createHash("sha256")
    .update(JSON.stringify({ evidencePath, kind, logicalPath, scope }))
    .digest("hex");
  return `evidence:sha256:${digest}`;
}

function fallbackProjectionPath(targetRoot: string, logicalPath: string): string {
  const root = gsdProjectionRoot(targetRoot);
  const absolute = resolve(root, logicalPath);
  if (relative(root, absolute).replaceAll("\\", "/") !== logicalPath) {
    throw new Error("fallback projection evidence path is invalid");
  }
  return absolute;
}

function fallbackProjectionIdentity(path: string): string {
  const stat = lstatSync(path, { bigint: true });
  if (stat.isSymbolicLink()) throw new Error("fallback projection evidence is a symbolic link");
  return `${stat.dev}:${stat.ino}`;
}

function fallbackProjectionContentDigest(path: string, scope: "file" | "tree"): string {
  const hash = createHash("sha256");
  const visit = (entryPath: string, entryName: string): void => {
    const stat = lstatSync(entryPath);
    if (stat.isSymbolicLink()) throw new Error("fallback projection evidence contains a symbolic link");
    let kind: "directory" | "file" | null = null;
    if (stat.isDirectory()) kind = "directory";
    else if (stat.isFile()) kind = "file";
    if (kind === null) throw new Error("fallback projection evidence contains an unsupported entry");
    hash.update(`${entryName}\0${kind}\0`);
    if (kind === "file") {
      hash.update(readFileSync(entryPath));
      hash.update("\0");
      return;
    }
    for (const name of readdirSync(entryPath).sort()) {
      visit(join(entryPath, name), entryName.length === 0 ? name : `${entryName}/${name}`);
    }
  };
  if (scope === "file") {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("fallback projection evidence kind changed");
    hash.update(readFileSync(path));
  } else {
    const stat = lstatSync(path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("fallback projection evidence kind changed");
    visit(path, "");
  }
  return `sha256:${hash.digest("hex")}`;
}

// A companion of control evidence has no descriptor authorizing a write
// to the control file. Review it in place under its own protocol name.
function isControlCompanion(path: string): boolean {
  return (dirname(path) === "." || classifyGsdLogicalPath(path) === "control")
    && /^\.gsd-projection-(?:remove|exchange)-[0-9a-f-]{36}$/u.test(basename(path));
}

function invalidEvidenceRecord(): ProjectionRecordError {
  return new ProjectionRecordError(UNBOUND_EVIDENCE_LOGICAL_PATH, "unbound projection evidence is invalid");
}

function checkEvidencePaths(value: unknown): asserts value is unknown[] {
  if (!Array.isArray(value)) throw invalidEvidenceRecord();
  for (const entry of value) {
    const r = entry?.resolution;
    if (!isProjectRelativePath(entry?.evidencePath) || !isProjectRelativePath(entry.logicalPath)
      || (entry.origin === "native-control" && (entry.scope !== "file" || entry.kind !== "quarantine"))
      || (r !== undefined && (r === null || typeof r !== "object"
        || [r.guardPath, r.exchangePath, r.stagingPath, r.destinationPath]
          .some(path => path != null && !isProjectRelativePath(path))))) {
      throw invalidEvidenceRecord();
    }
  }
}

function readFallbackUnboundProjectionEvidence(targetRoot: string): UnboundProjectionEvidence[] {
  const path = join(gsdProjectionRoot(targetRoot), UNBOUND_EVIDENCE_LOGICAL_PATH);
  if (!existsSync(path)) return [];
  // Same named obstruction the lock-backed read raises (#2648), instead of a
  // bare EISDIR that differs by platform.
  if (lstatSync(path).isDirectory()) {
    throw new ProjectionRecordError(UNBOUND_EVIDENCE_LOGICAL_PATH, "managed projection control file is obstructed by a directory");
  }
  const value = parseProjectionJson(UNBOUND_EVIDENCE_LOGICAL_PATH, readFileSync(path));
  checkEvidencePaths(value);
  return value.map((entry): UnboundProjectionEvidence => {
    if (entry === null || typeof entry !== "object") throw invalidEvidenceRecord();
    const evidence = entry as Record<string, unknown>;
    const scope = evidence.scope;
    const kind = evidence.kind;
    const evidencePath = evidence.evidencePath;
    const logicalPath = evidence.logicalPath;
    if (typeof evidencePath !== "string"
      || typeof logicalPath !== "string"
      || typeof evidence.evidenceIdentity !== "string"
      || typeof evidence.contentDigest !== "string"
      || !/^sha256:[0-9a-f]{64}$/u.test(evidence.contentDigest)
      || (scope !== "file" && scope !== "tree")
      || (kind !== "temporary" && kind !== "quarantine" && kind !== "canonical")
      // A resolving record from a crashed native-mode attempt (#2815) must not
      // poison the degraded read: it stays enumerated and resolvable, and the
      // resolution consent still pins the live reviewed bytes.
      || (evidence.transition !== "retained" && evidence.transition !== "resolving")
      || (classifyGsdLogicalPath(logicalPath) !== "managed"
        && !(kind === "canonical" && scope === "file" && isControlCompanion(logicalPath)))
      || (kind === "canonical" && evidencePath !== logicalPath)
      || evidence.evidenceId !== evidenceId(evidencePath, kind, logicalPath, scope)) {
      throw invalidEvidenceRecord();
    }
    if (evidence.resolution !== undefined) {
      const r = evidence.resolution as Record<string, unknown>;
      const defaults = evidenceResolutionPaths(evidence.evidenceId, evidencePath, null);
      r.guardPath ??= defaults.guardPath;
      r.exchangePath ??= defaults.exchangePath;
      if (!validResolutionArtifacts(r, evidencePath)) throw invalidEvidenceRecord();
    }
    fallbackProjectionPath(targetRoot, evidencePath);
    return evidence as unknown as UnboundProjectionEvidence;
  });
}

function writeFallbackUnboundProjectionEvidence(
  targetRoot: string,
  entries: readonly UnboundProjectionEvidence[],
): void {
  const path = join(gsdProjectionRoot(targetRoot), UNBOUND_EVIDENCE_LOGICAL_PATH);
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp-${randomUUID()}`;
  try {
    writeFileSync(temporary, `${JSON.stringify(entries, null, 2)}\n`, { flag: "wx" });
    renameSync(temporary, path);
  } catch (error) {
    try { unlinkSync(temporary); } catch {}
    throw error;
  }
}

// Plain-fs counterpart of recordManagedProjectionLogicalPath's native
// writeFile, mirroring the atomic-write degradation contract (#2355 family):
// when the native projection-root rename exhausts its Windows retry budget
// with a transient sharing violation (Defender holds the freshly created
// staging node without FILE_SHARE_DELETE, os error 32), the journaled history
// write is abandoned and the control file lands through a fresh-name
// tmp+rename. The native handle is already closed by withManagedProjectionRoot
// before this runs, and a fresh tmp name is never the node Defender already
// scanned, so the kernel rename converges while the native wedge persists.
function writeFallbackManagedProjectionPaths(path: string, paths: string[]): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.tmp-${randomUUID()}`;
  try {
    writeFileSync(temporary, `${JSON.stringify([...paths].sort(), null, 2)}\n`, { flag: "wx" });
    renameSync(temporary, path);
  } catch (error) {
    try { unlinkSync(temporary); } catch {}
    throw error;
  }
}

function appendFallbackManagedProjectionPath(targetRoot: string, logicalPath: string): void {
  const path = historyPath(targetRoot);
  const paths = new Set(readFallbackManagedProjectionPaths(path));
  if (paths.has(logicalPath)) return;
  paths.add(logicalPath);
  writeFallbackManagedProjectionPaths(path, [...paths]);
}

// Degraded counterpart of removeManagedProjectionTreeExactSync. The exact
// native identity is not reproducible in plain-fs mode (Windows native
// identity is `{volume}:{id}`, Node's lstat identity is `{dev}:{ino}`), so the
// degraded removal trades the exact-identity guarantee for session liveness,
// matching the atomic-write degradation contract: it still refuses a symlink
// and a non-directory, so a wrong-kind occupant never gets recursively wiped.
function removeFallbackProjectionTreeExact(targetRoot: string, logicalPath: string): void {
  const path = fallbackProjectionPath(targetRoot, logicalPath);
  if (!existsSync(path)) return;
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) throw new Error("managed projection removal target is a symbolic link");
  if (!stat.isDirectory()) throw new Error("managed projection removal target is not a directory");
  rmSync(path, { recursive: true, force: true });
}

// Degraded counterpart of shelterManagedProjectionTreeSync. The receipt is
// marked `degraded` so restoreManagedProjectionTreeSync reuses the plain-fs
// rename-back path instead of a native exact restore that could not bind the
// fallback identity. The content digest is computed with the fallback digest
// so the sheltered tree stays verifiable across the degraded round trip.
function shelterFallbackProjectionTree(
  targetRoot: string,
  source: string,
  shelter: string,
): ManagedProjectionTreeShelterReceipt {
  const sourcePath = fallbackProjectionPath(targetRoot, source);
  const shelterPath = fallbackProjectionPath(targetRoot, shelter);
  if (existsSync(shelterPath)) throw new Error("managed projection shelter target already exists");
  const contentDigest = fallbackProjectionContentDigest(sourcePath, "tree");
  const identity = fallbackProjectionIdentity(sourcePath);
  const shelterParent = dirname(shelterPath);
  if (shelterParent !== gsdProjectionRoot(targetRoot)) mkdirSync(shelterParent, { recursive: true });
  renameSync(sourcePath, shelterPath);
  return Object.freeze({ targetRoot, sourcePath: source, shelterPath: shelter, identity, contentDigest, degraded: true });
}

// Degraded counterpart of restoreManagedProjectionTreeSync: rename the
// sheltered tree back to its source, but only after re-validating the values
// recorded in the receipt. The shelter is the node we moved, so its fallback
// identity and content digest must still match; a tree edited or replaced
// while the merge ran is NOT restored as if it were the original. On any
// mismatch we leave the shelter intact (fail-closed, surfaced by /gsd doctor)
// rather than clobbering. A native receipt cannot be verified here because
// plain-fs cannot reproduce native identity ({volume}:{id}) or digest ordering
// (handle.listDirectory vs sorted readdir), so native restore that falls back
// here stays fail-closed instead of doing a blind rename.
function restoreFallbackProjectionTree(receipt: ManagedProjectionTreeShelterReceipt): void {
  const sourcePath = fallbackProjectionPath(receipt.targetRoot, receipt.sourcePath);
  const shelterPath = fallbackProjectionPath(receipt.targetRoot, receipt.shelterPath);
  if (!existsSync(shelterPath)) return;
  if (!receipt.degraded) {
    throw new Error(
      "degraded projection restore cannot verify a native shelter receipt; leaving the shelter intact",
    );
  }
  const stat = lstatSync(shelterPath);
  if (stat.isSymbolicLink()) throw new Error("degraded projection restore shelter is a symbolic link");
  if (!stat.isDirectory()) throw new Error("degraded projection restore shelter is not a directory");
  // A plain-fs rename rewrites the reported {dev}:{ino}, so the recorded
  // identity is not comparable across the shelter round trip; the content
  // digest is the comparable snapshot that proves the sheltered tree is still
  // byte-exact. Identity is left for native exact restore, where it is stable.
  if (fallbackProjectionContentDigest(shelterPath, "tree") !== receipt.contentDigest) {
    throw new Error("degraded projection restore content digest mismatch");
  }
  // If a concurrent writer recreated the source path while the merge ran, do
  // not overwrite it: leave the shelter intact for /gsd doctor to reconcile.
  if (existsSync(sourcePath)) {
    throw new Error("degraded projection restore: source path reappeared; shelter left intact");
  }
  const sourceParent = dirname(sourcePath);
  if (sourceParent !== gsdProjectionRoot(receipt.targetRoot) && !existsSync(sourceParent)) {
    mkdirSync(sourceParent, { recursive: true });
  }
  renameSync(shelterPath, sourcePath);
}

// Degraded counterpart of removeLegacyProjectionTreeSync. Keeps the same
// fail-closed guards the native path runs (unresolved conflict evidence and a
// database appearing mid-cleanup), then recursively removes the managed tree.
function removeFallbackLegacyProjectionTree(targetRoot: string, logicalPath: string): void {
  const conflict = readFallbackUnboundProjectionEvidence(targetRoot)
    .find((entry) => evidenceConflictsWithPath(entry, logicalPath));
  if (conflict) {
    throw new Error(
      `managed projection target has unresolved recovery evidence: ${conflict.logicalPath} at ${conflict.evidencePath}; review it with /gsd doctor`,
    );
  }
  if (existsSync(join(gsdProjectionRoot(targetRoot), "gsd.db")) && existsSync(join(targetRoot, ".gsd", "gsd.db"))) {
    throw new Error("database authority appeared during orphan cleanup");
  }
  const path = fallbackProjectionPath(targetRoot, logicalPath);
  if (!existsSync(path)) return;
  rmSync(path, { recursive: true, force: true });
}

// Runs a managed projection-root operation and, when it exhausts with a
// transient sharing violation, degrades to a plain-fs fallback (#2355 family).
// Structural rejections (#2648) and any other failure stay fail-closed and are
// rethrown; the native handle is already closed by withManagedProjectionRoot
// before the fallback runs, so the fallback's kernel rename succeeds while the
// native wedge persists.
function withProjectionDegradation<T>(operation: () => T, degrade: () => T): T {
  try {
    return operation();
  } catch (error) {
    if (!isExhaustedTransientProjectionSharingError(error)) throw error;
    return degrade();
  }
}

function recordFallbackProjectionObstruction(targetRoot: string, logicalPath: string): void {
  const path = fallbackProjectionPath(targetRoot, logicalPath);
  if (!existsSync(path)) return;
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) return;
  const entries = readFallbackUnboundProjectionEvidence(targetRoot);
  if (entries.some((entry) => entry.evidencePath === logicalPath)) return;
  entries.push({
    evidenceId: evidenceId(logicalPath, "canonical", logicalPath, "tree"),
    evidencePath: logicalPath,
    evidenceIdentity: fallbackProjectionIdentity(path),
    contentDigest: fallbackProjectionContentDigest(path, "tree"),
    kind: "canonical",
    logicalPath,
    scope: "tree",
    transition: "retained",
  });
  entries.sort((left, right) => left.evidencePath.localeCompare(right.evidencePath));
  writeFallbackUnboundProjectionEvidence(targetRoot, entries);
}

function nativeEvidenceBinding(
  descriptor: Omit<NativeProjectionEvidenceDescriptor, "token" | "checksum">,
): string {
  return [
    descriptor.version,
    descriptor.sequence,
    descriptor.phase,
    descriptor.kind,
    descriptor.scope,
    descriptor.evidencePath,
    descriptor.sourcePath,
    descriptor.evidenceIdentity,
    descriptor.logicalPath,
    descriptor.contentDigest,
    descriptor.reason,
  ].join("\0");
}

function nativeEvidenceToken(descriptor: Omit<NativeProjectionEvidenceDescriptor, "token" | "checksum">): string {
  const tokenBinding = [
    descriptor.version,
    descriptor.sequence,
    descriptor.kind,
    descriptor.scope,
    descriptor.evidenceIdentity,
    descriptor.sourcePath,
    descriptor.logicalPath,
    descriptor.contentDigest,
    descriptor.reason,
  ].join("\0");
  const hex = createHash("sha256").update(`native-evidence\0${tokenBinding}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function nativeControlLogicalPath(sourcePath: string, reason: string): string | null {
  const directory = dirname(sourcePath).replaceAll("\\", "/");
  const sourceName = basename(sourcePath);
  const prefix = ".gsd-control-";
  const suffix = reason === "interrupted-control-temporary"
    ? ".temporary"
    : reason === "interrupted-control-replacement"
      ? ".replaced"
      : reason === "malformed-prepared-intent"
        ? ".intent.prepared"
        : null;
  if (reason === "later-control-target") {
    return `${directory === "." ? "" : `${directory}/`}${sourceName}`;
  }
  if (suffix === null || !sourceName.startsWith(prefix) || !sourceName.endsWith(suffix)) return null;
  const targetName = sourceName.slice(prefix.length, -suffix.length);
  if (targetName.length === 0) return null;
  return `${directory === "." ? "" : `${directory}/`}${targetName}`;
}

function parseNativeEvidenceDescriptor(name: string, value: unknown): NativeProjectionEvidenceDescriptor {
  if (value === null || typeof value !== "object") throw new Error("native projection evidence is invalid");
  const descriptor = value as Record<string, unknown>;
  const base = {
    version: descriptor.version,
    sequence: descriptor.sequence,
    phase: descriptor.phase,
    kind: descriptor.kind,
    scope: descriptor.scope,
    evidencePath: descriptor.evidencePath,
    sourcePath: descriptor.sourcePath,
    evidenceIdentity: descriptor.evidenceIdentity,
    logicalPath: descriptor.logicalPath,
    contentDigest: descriptor.contentDigest,
    reason: descriptor.reason,
  };
  if (base.version !== 2
    || !Number.isSafeInteger(base.sequence) || (base.sequence as number) < 1
    || (base.phase !== "retained" && base.phase !== "resolving")
    || base.kind !== "quarantine"
    || base.scope !== "file"
    || typeof base.evidencePath !== "string"
    || typeof base.sourcePath !== "string"
    || typeof base.evidenceIdentity !== "string"
    || typeof base.logicalPath !== "string"
    || typeof base.contentDigest !== "string" || !/^sha256:[0-9a-f]{64}$/u.test(base.contentDigest)
    || typeof base.reason !== "string"
    || typeof descriptor.token !== "string"
    || typeof descriptor.checksum !== "string") {
    throw new Error("native projection evidence is invalid");
  }
  const binding = nativeEvidenceBinding(base as Omit<NativeProjectionEvidenceDescriptor, "token" | "checksum">);
  const token = nativeEvidenceToken(base as Omit<NativeProjectionEvidenceDescriptor, "token" | "checksum">);
  const checksum = `sha256:${createHash("sha256").update(`native-evidence-checksum\0${token}\0${binding}`).digest("hex")}`;
  const evidenceDirectory = dirname(base.evidencePath as string).replaceAll("\\", "/");
  const sourceDirectory = dirname(base.sourcePath as string).replaceAll("\\", "/");
  const logicalDirectory = dirname(base.logicalPath as string).replaceAll("\\", "/");
  if (name !== `${token}.json` || descriptor.token !== token || descriptor.checksum !== checksum) {
    throw new Error("native projection evidence is invalid");
  }
  if (![base.evidencePath, base.sourcePath, base.logicalPath].every(isProjectRelativePath)
    || !["control", "managed"].includes(classifyGsdLogicalPath(base.logicalPath))
    || basename(base.evidencePath as string) !== `.gsd-projection-remove-${token}`
    || evidenceDirectory !== sourceDirectory
    || evidenceDirectory !== logicalDirectory
    || nativeControlLogicalPath(base.sourcePath as string, base.reason as string) !== base.logicalPath) {
    throw new Error("native projection evidence path is invalid");
  }
  return descriptor as unknown as NativeProjectionEvidenceDescriptor;
}

function persistedEvidenceDestination(
  action: unknown,
  logicalPath: string,
  id: string,
): string | null | undefined {
  if (action === "discard") return null;
  if (action === "restore") return logicalPath;
  if (action === "preserve") {
    return `migration/preserved-projection-evidence/${id.slice("evidence:sha256:".length)}`;
  }
  return undefined;
}

function projectionContentDigest(
  handle: ProjectionRootIdentityLock,
  rootPath: string,
  scope: "file" | "tree",
  excludedRootNames: ReadonlySet<string> = new Set(),
): string {
  const hash = createHash("sha256");
  const visit = (path: string, relativePath: string): void => {
    const kind = handle.pathKind(path);
    hash.update(`${relativePath}\0${kind}\0`);
    if (kind === "file") {
      hash.update(handle.readFile(path));
      hash.update("\0");
      return;
    }
    for (const name of handle.listDirectory(path)) {
      if (relativePath.length === 0 && excludedRootNames.has(name)) continue;
      visit(`${path}/${name}`, relativePath.length === 0 ? name : `${relativePath}/${name}`);
    }
  };
  if (scope === "file") {
    if (handle.pathKind(rootPath) !== "file") throw new Error("unbound projection evidence kind changed");
    hash.update(handle.readFile(rootPath));
  } else {
    if (handle.pathKind(rootPath) !== "directory") throw new Error("unbound projection evidence kind changed");
    visit(rootPath, "");
  }
  return `sha256:${hash.digest("hex")}`;
}

function writeUnboundProjectionEvidence(
  handle: ProjectionRootIdentityLock,
  entries: readonly PersistedUnboundProjectionEvidence[],
): void {
  handle.writeFile(
    UNBOUND_EVIDENCE_LOGICAL_PATH,
    Buffer.from(`${JSON.stringify(entries, null, 2)}\n`),
  );
}

function parseNativeDeletionAcknowledgement(
  value: unknown,
  beforeContentDigest: string,
): PersistedNativeDeletionAcknowledgement | null {
  if (value === undefined) return null;
  if (value === null || typeof value !== "object") {
    throw new Error("unbound projection deletion acknowledgement is invalid");
  }
  const record = value as Record<string, unknown>;
  if (Object.keys(record).sort().join(",") !== "afterContentDigest,beforeContentDigest,phase"
    || record.phase !== "prepared"
    || record.beforeContentDigest !== beforeContentDigest
    || typeof record.afterContentDigest !== "string"
    || !/^sha256:[0-9a-f]{64}$/u.test(record.afterContentDigest)) {
    throw new Error("unbound projection deletion acknowledgement is invalid");
  }
  return record as unknown as PersistedNativeDeletionAcknowledgement;
}

function readUnboundProjectionEvidence(handle: ProjectionRootIdentityLock): UnboundProjectionEvidence[] {
  const value = handle.pathExists(UNBOUND_EVIDENCE_LOGICAL_PATH)
    ? readProjectionControlFile(handle, UNBOUND_EVIDENCE_LOGICAL_PATH)
    : [];
  checkEvidencePaths(value);
  const nativeEvidencePaths = new Map<string, string>();
  if (handle.pathExists(NATIVE_EVIDENCE_LOGICAL_ROOT)) {
    for (const name of handle.listDirectory(NATIVE_EVIDENCE_LOGICAL_ROOT)) {
      if (!/^[0-9a-f-]{36}\.json$/u.test(name)) throw new Error("native projection evidence is invalid");
      const path = `${NATIVE_EVIDENCE_LOGICAL_ROOT}/${name}`;
      const descriptor = parseNativeEvidenceDescriptor(name, readProjectionControlFile(handle, path));
      const resolving = value.some(entry => entry !== null
        && typeof entry === "object"
        && (entry as Record<string, unknown>).evidencePath === descriptor.evidencePath
        && (entry as Record<string, unknown>).transition === "resolving");
      if (descriptor.phase === "resolving" && !resolving) {
        if (handle.pathExists(descriptor.evidencePath)) {
          throw new Error("native projection evidence resolution is invalid");
        }
        const descriptorPath = `${NATIVE_EVIDENCE_LOGICAL_ROOT}/${name}`;
        handle.removeFileViaGuardExact(
          descriptorPath,
          handle.pathIdentity(descriptorPath),
          descriptorPath,
          false,
          projectionContentDigest(handle, descriptorPath, "file"),
        );
        continue;
      }
      if (!resolving && (!handle.pathExists(descriptor.evidencePath)
        || handle.pathIdentity(descriptor.evidencePath) !== descriptor.evidenceIdentity
        || projectionContentDigest(handle, descriptor.evidencePath, "file") !== descriptor.contentDigest)) {
        throw new Error("native projection evidence is invalid");
      }
      if (descriptor.phase === "retained" && !value.some(entry => entry !== null
        && typeof entry === "object"
        && (entry as Record<string, unknown>).evidencePath === descriptor.evidencePath)) {
        value.push({
          contentDigest: descriptor.contentDigest,
          evidenceIdentity: descriptor.evidenceIdentity,
          evidencePath: descriptor.evidencePath,
          kind: descriptor.kind,
          logicalPath: descriptor.logicalPath,
          origin: "native-control",
          scope: descriptor.scope,
          transition: "retained",
        });
      }
      nativeEvidencePaths.set(descriptor.evidencePath, descriptor.logicalPath);
    }
  }
  const parseEntries = (): UnboundProjectionEvidence[] => value.map((entry): UnboundProjectionEvidence => {
    if (entry === null || typeof entry !== "object") throw invalidEvidenceRecord();
    const {
      evidenceId: recordedEvidenceId,
      evidencePath,
      evidenceIdentity = null,
      contentDigest: recordedContentDigest,
      kind,
      logicalPath,
      scope = kind === "temporary" ? "file" : "tree",
      transition = "retained",
      origin,
      resolution,
    } = entry as Record<string, unknown>;
    const evidenceDirectory = typeof evidencePath === "string" ? dirname(evidencePath).replaceAll("\\", "/") : "";
    const logicalDirectory = typeof logicalPath === "string" ? dirname(logicalPath).replaceAll("\\", "/") : "";
    const evidenceName = typeof evidencePath === "string" ? basename(evidencePath) : "";
    const resolvedId = typeof evidencePath === "string" && typeof logicalPath === "string" && typeof kind === "string"
      ? evidenceId(evidencePath, kind, logicalPath, String(scope))
      : "";
    const rawResolution = resolution as Record<string, unknown> | undefined;
    const recordedDestination = typeof rawResolution?.destinationPath === "string"
      ? rawResolution.destinationPath
      : null;
    const defaultResolutionPaths = resolvedId.length === 0 || typeof evidencePath !== "string"
      ? null
      : evidenceResolutionPaths(resolvedId, evidencePath, recordedDestination);
    const parsedResolution: Record<string, unknown> | undefined = rawResolution === undefined || defaultResolutionPaths === null
      ? undefined
      : {
          ...rawResolution,
          guardPath: rawResolution.guardPath ?? defaultResolutionPaths.guardPath,
          guardIdentity: rawResolution.guardIdentity ?? null,
          stagingPath: rawResolution.stagingPath ?? defaultResolutionPaths.stagingPath,
          stagingIdentity: rawResolution.stagingIdentity ?? null,
          exchangePath: rawResolution.exchangePath ?? defaultResolutionPaths.exchangePath,
          exchangeIdentity: rawResolution.exchangeIdentity ?? null,
          phase: rawResolution.phase ?? "prepared",
        };
    const expectedDestination = persistedEvidenceDestination(
      parsedResolution?.action,
      typeof logicalPath === "string" ? logicalPath : "",
      resolvedId,
    );
    if (typeof evidencePath !== "string"
      || typeof logicalPath !== "string"
      || (evidenceIdentity !== null && typeof evidenceIdentity !== "string")
      || (kind !== "temporary" && kind !== "quarantine" && kind !== "canonical")
      || (origin === "native-control"
        ? nativeEvidencePaths.get(evidencePath) !== logicalPath
        : classifyGsdLogicalPath(logicalPath) !== "managed"
          && !(kind === "canonical" && scope === "file" && isControlCompanion(logicalPath)))
      || (origin !== undefined && origin !== "native-control")
      || (origin !== "native-control"
        && (kind === "canonical" ? evidencePath !== logicalPath : evidenceDirectory !== logicalDirectory))
      || (kind !== "canonical" && (kind === "temporary"
        ? !/^\.gsd-projection-tmp-[0-9a-f-]{36}$/u.test(evidenceName)
        : !(/^\.gsd-projection-remove-[0-9a-f-]{36}$/u.test(evidenceName)
          || /^\.gsd-projection-exchange-[0-9a-f-]{36}$/u.test(evidenceName)
          || /^\.gsd-projection-tmp-[0-9a-f-]{36}\.replaced$/u.test(evidenceName))))
      || (scope !== "file" && scope !== "tree")
      || (recordedEvidenceId !== undefined && recordedEvidenceId !== resolvedId)
      || (recordedContentDigest !== undefined && (typeof recordedContentDigest !== "string"
        || !/^sha256:[0-9a-f]{64}$/u.test(recordedContentDigest)))
      || (transition !== "retained" && transition !== "resolving")
      || (transition === "resolving" && (parsedResolution === undefined
        || defaultResolutionPaths === null
        || (parsedResolution.action !== "discard" && parsedResolution.action !== "preserve" && parsedResolution.action !== "restore")
        || parsedResolution.destinationPath !== expectedDestination
        || recordedContentDigest !== parsedResolution.contentDigest
        || evidenceIdentity !== parsedResolution.currentIdentity
        || typeof parsedResolution.currentIdentity !== "string"
        || typeof parsedResolution.contentDigest !== "string"
        || (parsedResolution.destinationPath !== null && typeof parsedResolution.destinationPath !== "string")
        || !validResolutionArtifacts(parsedResolution, evidencePath)
        || (parsedResolution.guardIdentity !== null && typeof parsedResolution.guardIdentity !== "string")
        || (parsedResolution.stagingPath !== null && typeof parsedResolution.stagingPath !== "string")
        || parsedResolution.stagingPath !== defaultResolutionPaths?.stagingPath
        || (parsedResolution.stagingIdentity !== null && typeof parsedResolution.stagingIdentity !== "string")
        || (parsedResolution.exchangeIdentity !== null && typeof parsedResolution.exchangeIdentity !== "string")
        || (parsedResolution.phase !== "prepared"
          && parsedResolution.phase !== "copying"
          && parsedResolution.phase !== "guarded"
          && parsedResolution.phase !== "published"
          && parsedResolution.phase !== "deleting")))) {
      throw invalidEvidenceRecord();
    }
    const contentDigest = typeof recordedContentDigest === "string"
      ? recordedContentDigest
      : handle.pathExists(evidencePath)
        ? projectionContentDigest(handle, evidencePath, scope as "file" | "tree")
        : (() => { throw new Error("unbound projection evidence content is unavailable"); })();
    return {
      evidenceId: resolvedId,
      evidencePath,
      evidenceIdentity: evidenceIdentity as string | null,
      contentDigest,
      kind,
      logicalPath,
      scope: scope as "file" | "tree",
      transition,
      ...(origin === "native-control" ? { origin } : {}),
      ...(parsedResolution === undefined ? {} : { resolution: parsedResolution as unknown as UnboundProjectionEvidenceResolution }),
    };
  });
  const parsedEntries = parseEntries();
  const deletionManifestNames = new Set([".gsd-delete-manifest", ".gsd-delete-manifest.prepared"]);
  let preparedDeletionAcknowledgement = false;
  const deletionAcknowledgements = value.flatMap((raw, index) => {
    const entry = raw as Record<string, unknown>;
    if (entry.nativeDeletionAckPending !== true) return [];
    const parsed = parsedEntries[index]!;
    if (typeof entry.evidencePath !== "string"
      || typeof entry.evidenceIdentity !== "string"
      || entry.scope !== "tree"
      || parsed.evidencePath !== entry.evidencePath
      || parsed.evidenceIdentity !== entry.evidenceIdentity
      || parsed.scope !== "tree"
      || !handle.pathExists(entry.evidencePath)
      || handle.pathIdentity(entry.evidencePath) !== entry.evidenceIdentity) {
      throw new Error("unbound projection deletion acknowledgement is invalid");
    }
    const observedContentDigest = projectionContentDigest(handle, entry.evidencePath, "tree");
    const persistedAcknowledgement = parseNativeDeletionAcknowledgement(
      entry.nativeDeletionAck,
      parsed.contentDigest,
    );
    const manifestPresent = [...deletionManifestNames].some(
      name => handle.pathExists(`${entry.evidencePath}/${name}`),
    );
    if (persistedAcknowledgement === null
      && (!manifestPresent || observedContentDigest !== parsed.contentDigest)) {
      throw new Error("unbound projection deletion acknowledgement content changed");
    }
    const acknowledgement = persistedAcknowledgement ?? {
      phase: "prepared",
      beforeContentDigest: parsed.contentDigest,
      afterContentDigest: projectionContentDigest(
        handle,
        entry.evidencePath,
        "tree",
        deletionManifestNames,
      ),
    } satisfies PersistedNativeDeletionAcknowledgement;
    if (observedContentDigest !== acknowledgement.beforeContentDigest
      && (manifestPresent || observedContentDigest !== acknowledgement.afterContentDigest)) {
      throw new Error("unbound projection deletion acknowledgement content changed");
    }
    if (persistedAcknowledgement === null) {
      entry.nativeDeletionAck = acknowledgement;
      preparedDeletionAcknowledgement = true;
    }
    return [{
      acknowledgement,
      entry,
      evidencePath: entry.evidencePath,
      evidenceIdentity: entry.evidenceIdentity,
      manifestPresent,
    }];
  });
  if (preparedDeletionAcknowledgement) {
    writeUnboundProjectionEvidence(handle, value as PersistedUnboundProjectionEvidence[]);
  }
  let recoveredDeletionAcknowledgement = false;
  for (const acknowledgement of deletionAcknowledgements) {
    if (acknowledgement.manifestPresent) {
      handle.acknowledgeTreeDeletionEvidence(
        acknowledgement.evidencePath,
        acknowledgement.evidenceIdentity,
      );
      if (projectionContentDigest(handle, acknowledgement.evidencePath, "tree")
        !== acknowledgement.acknowledgement.afterContentDigest) {
        throw new Error("unbound projection deletion acknowledgement content changed");
      }
      unboundEvidenceAcknowledgementFaultForTest?.();
    }
    acknowledgement.entry.contentDigest = acknowledgement.acknowledgement.afterContentDigest;
    delete acknowledgement.entry.nativeDeletionAckPending;
    delete acknowledgement.entry.nativeDeletionAck;
    recoveredDeletionAcknowledgement = true;
  }
  if (recoveredDeletionAcknowledgement) {
    writeUnboundProjectionEvidence(handle, value as PersistedUnboundProjectionEvidence[]);
  }
  return parseEntries();
}

function recordUnboundProjectionEvidence(
  handle: ProjectionRootIdentityLock,
  evidence: Omit<UnboundProjectionEvidence, "evidenceId" | "evidenceIdentity" | "contentDigest" | "transition"> & {
    readonly evidenceIdentity?: string | null;
  },
): void {
  if (evidence.scope === "file" && isControlCompanion(evidence.evidencePath)
    && (classifyGsdLogicalPath(evidence.logicalPath) === "control" || isControlCompanion(evidence.logicalPath))) {
    evidence = { ...evidence, kind: "canonical", logicalPath: evidence.evidencePath };
  }
  const entries = readUnboundProjectionEvidence(handle);
  if (entries.some(entry => entry.evidencePath === evidence.evidencePath
    && entry.kind === evidence.kind
    && entry.logicalPath === evidence.logicalPath)) return;
  const identity = evidence.evidenceIdentity ?? (handle.pathExists(evidence.evidencePath)
    ? handle.pathIdentity(evidence.evidencePath)
    : null);
  entries.push({
    ...evidence,
    evidenceId: evidenceId(evidence.evidencePath, evidence.kind, evidence.logicalPath, evidence.scope),
    evidenceIdentity: identity,
    contentDigest: projectionContentDigest(handle, evidence.evidencePath, evidence.scope),
    transition: "retained",
  });
  entries.sort((left, right) => left.evidencePath.localeCompare(right.evidencePath));
  writeUnboundProjectionEvidence(handle, entries);
}

function removeNativeEvidenceDescriptor(
  handle: ProjectionRootIdentityLock,
  evidencePath: string,
): void {
  if (!handle.pathExists(NATIVE_EVIDENCE_LOGICAL_ROOT)) return;
  for (const name of handle.listDirectory(NATIVE_EVIDENCE_LOGICAL_ROOT)) {
    if (!name.endsWith(".json")) continue;
    const path = `${NATIVE_EVIDENCE_LOGICAL_ROOT}/${name}`;
    const descriptor = parseNativeEvidenceDescriptor(name, readProjectionControlFile(handle, path));
    if (descriptor.evidencePath === evidencePath) {
      handle.removeFileViaGuardExact(
        path,
        handle.pathIdentity(path),
        path,
        false,
        projectionContentDigest(handle, path, "file"),
      );
    }
  }
}

function markNativeEvidenceDescriptorResolving(
  handle: ProjectionRootIdentityLock,
  evidencePath: string,
): void {
  if (!handle.pathExists(NATIVE_EVIDENCE_LOGICAL_ROOT)) return;
  for (const name of handle.listDirectory(NATIVE_EVIDENCE_LOGICAL_ROOT)) {
    if (!name.endsWith(".json")) continue;
    const path = `${NATIVE_EVIDENCE_LOGICAL_ROOT}/${name}`;
    const descriptor = parseNativeEvidenceDescriptor(name, readProjectionControlFile(handle, path));
    if (descriptor.evidencePath !== evidencePath || descriptor.phase === "resolving") continue;
    const resolving = { ...descriptor, phase: "resolving" as const };
    const binding = nativeEvidenceBinding(resolving);
    const checksum = `sha256:${createHash("sha256").update(
      `native-evidence-checksum\0${descriptor.token}\0${binding}`,
    ).digest("hex")}`;
    handle.writeFile(path, Buffer.from(`${JSON.stringify({ ...resolving, checksum })}\n`));
  }
}

function evidenceConflictsWithPath(
  evidence: UnboundProjectionEvidence,
  logicalPath: string,
): boolean {
  // Logical paths use "/" and must not be resolved against the process cwd.
  const key = (path: string) => process.platform === "win32" ? path.toLowerCase() : path;
  const path = key(logicalPath);
  const affects = (protectedPath: string) => protectedPath === path
    || protectedPath.startsWith(`${path}/`)
    || (evidence.scope === "tree" && path.startsWith(`${protectedPath}/`));
  return affects(key(evidence.logicalPath)) || affects(key(evidence.evidencePath));
}

function validateMutation(value: unknown, targetRoot: string, path: string): PersistedManagedProjectionMutation {
  if (value === null || typeof value !== "object") throw new ProjectionRecordError(path, "managed projection mutation is invalid");
  const mutation = value as Record<string, unknown>;
  const logicalPath = mutation["logicalPath"];
  const stored = mutation["operation"];
  const operation = typeof stored === "string" ? stored.replace(/^v2-/u, "") : stored;
  const originalDigest = mutation["originalDigest"];
  const legacyCleanup = mutation["legacyCleanup"] ?? false;
  const content = mutation["content"];
  const encoding = mutation["encoding"];
  const temporaryPath = mutation["temporaryPath"];
  const temporaryIdentity = mutation["temporaryIdentity"] ?? null;
  const replacementPath = mutation["replacementPath"] ?? (typeof temporaryPath === "string" ? `${temporaryPath}.replaced` : null);
  const replacementIdentity = mutation["replacementIdentity"] ?? null;
  const quarantinePath = mutation["quarantinePath"] ?? ((operation === "remove-tree" || operation === "remove") && typeof logicalPath === "string"
    ? `${dirname(logicalPath) === "." ? "" : `${dirname(logicalPath)}/`}.gsd-projection-remove-${basename(path, ".json")}`
    : null);
  const quarantineIdentity = mutation["quarantineIdentity"] ?? null;
  const placeholderIdentity = mutation["placeholderIdentity"] ?? null;
  const exchangeGuardPath = mutation["exchangeGuardPath"] ?? (typeof logicalPath === "string"
    ? `${dirname(logicalPath) === "." ? "" : `${dirname(logicalPath)}/`}.gsd-projection-exchange-${basename(path, ".json")}`
    : null);
  const exchangeGuardIdentity = mutation["exchangeGuardIdentity"] ?? null;
  const exchangeState = mutation["exchangeState"] ?? null;
  // Bookkeeping field written only by recovery itself; a corrupted value must
  // not brick the entry, so anything non-numeric reads as "no failures yet"
  // (worst case: a few more replay attempts before retirement).
  const rawReplayFailureCount = mutation["replayFailureCount"];
  const replayFailureCount = typeof rawReplayFailureCount === "number"
    && Number.isInteger(rawReplayFailureCount) && rawReplayFailureCount >= 0
    ? rawReplayFailureCount
    : null;
  const parsedExchange = exchangeState as Record<string, unknown> | null;
  const exchangeRightPaths = operation === "write"
    ? [temporaryPath, replacementPath]
    : [quarantinePath];
  let exchangeLeftIdentity: unknown;
  let exchangeRightIdentity: unknown;
  if (parsedExchange?.rightPath === temporaryPath) {
    exchangeLeftIdentity = placeholderIdentity;
    exchangeRightIdentity = temporaryIdentity;
  } else if (parsedExchange?.rightPath === replacementPath) {
    exchangeLeftIdentity = replacementIdentity;
    exchangeRightIdentity = placeholderIdentity;
  } else if (parsedExchange?.rightPath === quarantinePath) {
    exchangeLeftIdentity = quarantineIdentity;
    exchangeRightIdentity = placeholderIdentity;
  }
  const temporaryName = typeof temporaryPath === "string" ? basename(temporaryPath) : "";
  const targetDirectory = typeof logicalPath === "string" ? dirname(logicalPath).replaceAll("\\", "/") : "";
  const temporaryDirectory = typeof temporaryPath === "string"
    ? dirname(temporaryPath).replaceAll("\\", "/")
    : "";
  const quarantineDirectory = typeof quarantinePath === "string"
    ? dirname(quarantinePath).replaceAll("\\", "/")
    : "";
  if (!isProjectRelativePath(logicalPath)
    || [temporaryPath, replacementPath, quarantinePath, exchangeGuardPath,
      parsedExchange?.leftPath, parsedExchange?.rightPath, parsedExchange?.guardPath]
      .some(saved => saved != null && !isProjectRelativePath(saved))
    || classifyGsdLogicalPath(logicalPath) !== "managed"
    || (operation !== "write" && operation !== "remove" && operation !== "remove-tree")
    || typeof legacyCleanup !== "boolean"
    || (legacyCleanup && operation !== "remove-tree")
    || (operation === "write"
      ? typeof content !== "string" || typeof encoding !== "string" || !Buffer.isEncoding(encoding)
      : content !== null || encoding !== null)
    || (operation === "write"
      ? typeof temporaryPath !== "string"
        || !/^\.gsd-projection-tmp-[0-9a-f-]{36}$/u.test(temporaryName)
        || temporaryDirectory !== targetDirectory
      : temporaryPath !== null)
    || (temporaryIdentity !== null && typeof temporaryIdentity !== "string")
    || (operation === "write"
      ? typeof replacementPath !== "string"
        || (replacementPath !== `${temporaryPath}.replaced`
          && !/^\.gsd-projection-remove-[0-9a-f-]{36}$/u.test(basename(replacementPath)))
        || dirname(replacementPath).replaceAll("\\", "/") !== targetDirectory
      : replacementPath !== null)
    || (replacementIdentity !== null && typeof replacementIdentity !== "string")
    || (operation === "remove-tree" || operation === "remove"
      ? typeof quarantinePath !== "string"
        || !/^\.gsd-projection-remove-[0-9a-f-]{36}$/u.test(basename(quarantinePath))
        || quarantineDirectory !== targetDirectory
      : quarantinePath !== null)
    || (quarantineIdentity !== null && typeof quarantineIdentity !== "string")
    || (placeholderIdentity !== null && typeof placeholderIdentity !== "string")
    || typeof exchangeGuardPath !== "string"
    || !/^\.gsd-projection-exchange-[0-9a-f-]{36}$/u.test(basename(exchangeGuardPath))
    || dirname(exchangeGuardPath).replaceAll("\\", "/") !== targetDirectory
    || (exchangeGuardIdentity !== null && typeof exchangeGuardIdentity !== "string")
    || (parsedExchange !== null && (typeof parsedExchange !== "object"
      || typeof parsedExchange.leftPath !== "string"
      || typeof parsedExchange.rightPath !== "string"
      || typeof parsedExchange.leftIdentity !== "string"
      || typeof parsedExchange.rightIdentity !== "string"
      || parsedExchange.leftPath !== logicalPath
      || !exchangeRightPaths.includes(parsedExchange.rightPath)
      || parsedExchange.leftIdentity !== exchangeLeftIdentity
      || parsedExchange.rightIdentity !== exchangeRightIdentity
      || parsedExchange.guardPath !== exchangeGuardPath
      || parsedExchange.guardIdentity !== exchangeGuardIdentity))) {
    throw new ProjectionRecordError(path, "managed projection mutation is invalid");
  }
  return {
    targetRoot,
    journalPath: join(gsdProjectionRoot(targetRoot), path),
    logicalPath,
    operation,
    legacyCleanup,
    content: content as string | null,
    encoding: encoding as BufferEncoding | null,
    temporaryPath: temporaryPath as string | null,
    temporaryIdentity: temporaryIdentity as string | null,
    replacementPath: replacementPath as string | null,
    replacementIdentity: replacementIdentity as string | null,
    quarantinePath: quarantinePath as string | null,
    quarantineIdentity: quarantineIdentity as string | null,
    originalDigest: typeof originalDigest === "string" ? originalDigest : null,
    placeholderIdentity: placeholderIdentity as string | null,
    exchangeGuardPath: exchangeGuardPath as string,
    exchangeGuardIdentity: exchangeGuardIdentity as string | null,
    exchangeState: parsedExchange as unknown as PersistedProjectionExchange | null,
    replayFailureCount,
  };
}

function persistMutation(handle: ProjectionRootIdentityLock, mutation: PersistedManagedProjectionMutation): void {
  const path = `${JOURNAL_LOGICAL_ROOT}/${basename(mutation.journalPath)}`;
  const { journalPath: _journalPath, targetRoot: _targetRoot, ...persisted } = mutation;
  // Older readers must reject this operation before replay. They would
  // otherwise ignore the digest and authorize deletion of later edits.
  const journal = { ...persisted, operation: `v2-${mutation.operation}` };
  handle.writeFile(path, Buffer.from(`${JSON.stringify(journal)}\n`));
}

function placeholderEvidencePath(path: string, identity: string): string {
  const parent = dirname(path).replaceAll("\\", "/");
  const token = pathToken(`${path}\0${identity}`, "placeholder");
  return `${parent === "." ? "" : `${parent}/`}.gsd-projection-remove-${token}`;
}

// The name must be reproducible if the process stops after the rename but
// before the evidence index is written. Both inputs survive in the journal.
function removePlaceholder(
  handle: ProjectionRootIdentityLock,
  path: string,
  identity: string,
  logicalPath: string,
  directory: boolean,
): void {
  const observed = preparedArtifactStateUnderLock(handle, path);
  if (observed.state === "empty") {
    if (directory) {
      if (handle.pathIdentity(path) !== identity) throw new Error("managed projection placeholder identity changed");
      handle.removeDirectory(path);
    } else handle.removeFileViaGuardExact(path, identity, path, false, observed.emptyDigest!);
    return;
  }
  const evidencePath = placeholderEvidencePath(path, identity);
  if (observed.state === "holds-content") {
    if (handle.pathIdentity(path) !== identity) throw new Error("managed projection placeholder identity changed");
    // Reject links while the journal still names the tree for doctor.
    if (directory) projectionContentDigest(handle, path, "tree");
    if (directory) handle.quarantineTree(path, evidencePath);
    else handle.quarantineFile(path, evidencePath);
  } else if (projectedIdentity(handle, evidencePath) !== identity) {
    return;
  }
  recordUnboundProjectionEvidence(handle, {
    evidencePath,
    kind: "quarantine",
    logicalPath,
    scope: directory ? "tree" : "file",
  });
}

function populatedGuard(handle: ProjectionRootIdentityLock, path: string, identity: string | null): boolean {
  return identity !== null && projectedIdentity(handle, path) === identity
    && preparedArtifactStateUnderLock(handle, path).state === "holds-content";
}

// During either intermediate Unix swap the disposable guard is at the
// right path. Never let the last swap unlink bytes written there. The
// displaced identity also identifies a restart during this repair.
function rotatedGuardIdentity(
  handle: ProjectionRootIdentityLock,
  rightPath: string,
  identity: string,
  logicalPath: string,
  directory: boolean,
): string | null {
  const actual = projectedIdentity(handle, rightPath);
  if (actual === identity) {
    if (!populatedGuard(handle, rightPath, identity)) return identity;
  } else if (projectedIdentity(handle, placeholderEvidencePath(rightPath, identity)) !== identity) {
    return null;
  } else if (actual !== ABSENT_PROJECTION_IDENTITY) {
    retainMovedPlaceholder(handle, rightPath, identity, logicalPath);
    return preparedArtifactStateUnderLock(handle, rightPath).state === "empty" ? actual : null;
  }
  removePlaceholder(handle, rightPath, identity, logicalPath, directory);
  return directory
    ? handle.prepareDirectoryPlaceholder(rightPath)
    : handle.prepareFileTemporary(rightPath, Buffer.alloc(0));
}

function exchangeMutationPaths(
  handle: ProjectionRootIdentityLock,
  mutation: PersistedManagedProjectionMutation,
  leftPath: string,
  rightPath: string,
  leftIdentity: string,
  rightIdentity: string,
  directory: boolean,
): void {
  if (handle.pathExists(mutation.exchangeGuardPath) && (mutation.exchangeGuardIdentity === null
    || populatedGuard(handle, mutation.exchangeGuardPath, mutation.exchangeGuardIdentity))) {
    recordUnboundProjectionEvidence(handle, {
      evidencePath: mutation.exchangeGuardPath,
      kind: "quarantine",
      logicalPath: mutation.logicalPath,
      scope: directory ? "tree" : "file",
    });
    const parent = dirname(mutation.exchangeGuardPath).replaceAll("\\", "/");
    mutation.exchangeGuardPath = `${parent === "." ? "" : `${parent}/`}.gsd-projection-exchange-${randomUUID()}`;
    mutation.exchangeGuardIdentity = null;
    mutation.exchangeState = null;
    persistMutation(handle, mutation);
  }
  if (mutation.exchangeGuardIdentity === null) {
    mutation.exchangeGuardIdentity = directory
      ? handle.prepareDirectoryPlaceholder(mutation.exchangeGuardPath)
      : handle.prepareFileTemporary(mutation.exchangeGuardPath, Buffer.alloc(0));
    persistMutation(handle, mutation);
  }
  mutation.exchangeState = {
    leftPath,
    rightPath,
    leftIdentity,
    rightIdentity,
    guardPath: mutation.exchangeGuardPath,
    guardIdentity: mutation.exchangeGuardIdentity,
  };
  persistMutation(handle, mutation);
  try {
    handle.exchangePaths(
      leftPath,
      rightPath,
      leftIdentity,
      rightIdentity,
      mutation.exchangeGuardPath,
      mutation.exchangeGuardIdentity,
    );
  } catch (error) {
    retainFailedExchangeEvidence(handle, mutation, error, directory);
    throw error;
  }
  mutation.exchangeState = null;
  mutation.exchangeGuardIdentity = null;
  persistMutation(handle, mutation);
}

const ABSENT_PROJECTION_IDENTITY = "-";

function projectedIdentity(handle: ProjectionRootIdentityLock, path: string): string {
  return handle.pathExists(path) ? handle.pathIdentity(path) : ABSENT_PROJECTION_IDENTITY;
}

// A writer can recreate the original name between the move and the
// index write. Look up the displaced identity before retiring the journal.
function retainMovedPlaceholder(
  handle: ProjectionRootIdentityLock, path: string, identity: string | null, logicalPath: string,
): boolean {
  if (identity === null) return false;
  const evidencePath = placeholderEvidencePath(path, identity);
  if (projectedIdentity(handle, evidencePath) !== identity) return false;
  const scope = handle.pathKind(evidencePath) === "directory" ? "tree" : "file";
  recordUnboundProjectionEvidence(handle, { evidencePath, kind: "quarantine", logicalPath, scope });
  return true;
}

function retainExchangeParticipants(
  handle: ProjectionRootIdentityLock,
  mutation: PersistedManagedProjectionMutation,
): void {
  const retain = (evidencePath: string | null, kind: "temporary" | "quarantine" | "canonical"): void => {
    if (evidencePath === null || !handle.pathExists(evidencePath)) return;
    const scope = handle.pathKind(evidencePath) === "directory" ? "tree" : "file";
    recordUnboundProjectionEvidence(handle, {
      evidencePath,
      evidenceIdentity: handle.pathIdentity(evidencePath),
      kind,
      logicalPath: mutation.logicalPath,
      scope,
    });
  };
  retainMovedPlaceholder(handle, mutation.temporaryPath ?? mutation.logicalPath, mutation.placeholderIdentity, mutation.logicalPath);
  retain(mutation.logicalPath, "canonical");
  retain(mutation.temporaryPath, "temporary");
  retain(mutation.replacementPath, "quarantine");
  retain(mutation.quarantinePath, "quarantine");
  retain(mutation.exchangeGuardPath, "quarantine");
}

// Degrades a contradictory journaled exchange to reviewable evidence and
// retires the journal entry (the semantics the remove path already ships)
// instead of re-throwing raw and wedging every later projection operation.
function retireExchangeWithRetainedEvidence(
  handle: ProjectionRootIdentityLock,
  mutation: PersistedManagedProjectionMutation,
): never {
  retainExchangeParticipants(handle, mutation);
  handle.removeFile(`${JOURNAL_LOGICAL_ROOT}/${basename(mutation.journalPath)}`);
  throw new Error("managed projection target identity changed; recovery evidence retained");
}

function reconcileProjectionExchange(
  handle: ProjectionRootIdentityLock,
  mutation: PersistedManagedProjectionMutation,
): PersistedProjectionExchange | null {
  const exchange = mutation.exchangeState;
  if (exchange === null) return null;
  const left = projectedIdentity(handle, exchange.leftPath);
  const right = projectedIdentity(handle, exchange.rightPath);
  const guard = projectedIdentity(handle, exchange.guardPath);
  const originalLeft = left === exchange.leftIdentity;
  const originalRight = right === exchange.rightIdentity;
  const swappedLeft = left === exchange.rightIdentity;
  const swappedRight = right === exchange.leftIdentity;
  // Windows unlinks the guard, then rotates through a vacant slot. Unix
  // swaps pairs instead, so the guard identity occupies the right slot.
  if (process.platform === "win32") {
    if ((originalLeft && originalRight && guard === ABSENT_PROJECTION_IDENTITY)
      || (originalLeft && right === ABSENT_PROJECTION_IDENTITY && guard === exchange.rightIdentity)
      || (left === ABSENT_PROJECTION_IDENTITY && swappedRight && guard === exchange.rightIdentity)) {
      return exchange;
    }
  } else if ((originalLeft && guard === exchange.rightIdentity)
    || (swappedLeft && guard === exchange.leftIdentity)) {
    const guardIdentity = rotatedGuardIdentity(
      handle, exchange.rightPath, exchange.guardIdentity, mutation.logicalPath, mutation.operation === "remove-tree",
    );
    if (guardIdentity === null) retireExchangeWithRetainedEvidence(handle, mutation);
    mutation.exchangeGuardIdentity = guardIdentity;
    return { ...exchange, guardIdentity };
  }
  if (exchange.rightIdentity !== ABSENT_PROJECTION_IDENTITY && swappedLeft) {
    // Unix can stop after the final swap and before guard cleanup.
    if (swappedRight && (guard === exchange.guardIdentity || guard === ABSENT_PROJECTION_IDENTITY)) {
      removePlaceholder(handle, exchange.guardPath, exchange.guardIdentity, mutation.logicalPath, mutation.operation === "remove-tree");
    }
    mutation.exchangeState = null;
    mutation.exchangeGuardIdentity = null;
    persistMutation(handle, mutation);
    return null;
  }
  if (!originalLeft || guard !== exchange.guardIdentity) {
    retireExchangeWithRetainedEvidence(handle, mutation);
  }
  if (originalRight) return exchange;
  return restageProjectionExchangeRight(handle, mutation, exchange);
}

function restageProjectionExchangeRight(
  handle: ProjectionRootIdentityLock,
  mutation: PersistedManagedProjectionMutation,
  exchange: PersistedProjectionExchange,
): PersistedProjectionExchange {
  const role = exchange.rightPath === mutation.temporaryPath
    ? "temporary"
    : exchange.rightPath === mutation.replacementPath
      ? "replacement"
      : "quarantine";
  const directory = dirname(exchange.rightPath).replaceAll("\\", "/");
  const prefix = directory === "." ? "" : `${directory}/`;
  if (handle.pathExists(exchange.rightPath)) {
    const scope = handle.pathKind(exchange.rightPath) === "directory" ? "tree" : "file";
    // The right slot is protocol-owned staging we created. If it still holds
    // the intended content under a drifted identity (the volume-serial flip
    // shape), re-bind the journal to the actual identity and replay.
    const intendedContent = role === "temporary"
      ? Buffer.from(mutation.content!, mutation.encoding!)
      : Buffer.alloc(0);
    if (projectionContentDigest(handle, exchange.rightPath, scope)
      === `sha256:${createHash("sha256").update(intendedContent).digest("hex")}`) {
      const actualIdentity = handle.pathIdentity(exchange.rightPath);
      if (role === "temporary") mutation.temporaryIdentity = actualIdentity;
      else mutation.placeholderIdentity = actualIdentity;
      const rebound = { ...exchange, rightIdentity: actualIdentity };
      mutation.exchangeState = rebound;
      persistMutation(handle, mutation);
      return rebound;
    }
    recordUnboundProjectionEvidence(handle, {
      evidencePath: exchange.rightPath,
      evidenceIdentity: handle.pathIdentity(exchange.rightPath),
      kind: role === "temporary" ? "temporary" : "quarantine",
      logicalPath: mutation.logicalPath,
      scope,
    });
  }
  // The staging slot no longer holds the intended content (or is gone):
  // re-stage under a fresh random name — reusing the diverged deterministic
  // name is what makes the wedge restart-proof — and keep any displaced
  // protocol artifact the rename orphans as reviewable evidence.
  let rightPath: string;
  if (role === "temporary") {
    if (handle.pathExists(mutation.replacementPath!)) {
      recordUnboundProjectionEvidence(handle, {
        evidencePath: mutation.replacementPath!,
        evidenceIdentity: handle.pathIdentity(mutation.replacementPath!),
        kind: "quarantine",
        logicalPath: mutation.logicalPath,
        scope: "file",
      });
    }
    mutation.temporaryPath = `${prefix}.gsd-projection-tmp-${randomUUID()}`;
    mutation.replacementPath = `${mutation.temporaryPath}.replaced`;
    mutation.temporaryIdentity = handle.prepareFileTemporary(
      mutation.temporaryPath,
      Buffer.from(mutation.content!, mutation.encoding!),
    );
    rightPath = mutation.temporaryPath;
  } else if (role === "replacement") {
    mutation.replacementPath = `${prefix}.gsd-projection-remove-${randomUUID()}`;
    mutation.placeholderIdentity = handle.prepareFileTemporary(mutation.replacementPath, Buffer.alloc(0));
    rightPath = mutation.replacementPath;
  } else {
    mutation.quarantinePath = `${prefix}.gsd-projection-remove-${randomUUID()}`;
    mutation.placeholderIdentity = mutation.operation === "remove-tree"
      ? handle.prepareDirectoryPlaceholder(mutation.quarantinePath)
      : handle.prepareFileTemporary(mutation.quarantinePath, Buffer.alloc(0));
    rightPath = mutation.quarantinePath!;
  }
  const restaged: PersistedProjectionExchange = {
    ...exchange,
    rightPath,
    rightIdentity: role === "temporary" ? mutation.temporaryIdentity! : mutation.placeholderIdentity!,
  };
  mutation.exchangeState = restaged;
  persistMutation(handle, mutation);
  return restaged;
}

function resumeProjectionExchange(
  handle: ProjectionRootIdentityLock,
  mutation: PersistedManagedProjectionMutation,
): void {
  const exchange = reconcileProjectionExchange(handle, mutation);
  if (exchange === null) return;
  exchangeMutationPaths(
    handle, mutation, exchange.leftPath, exchange.rightPath,
    exchange.leftIdentity, exchange.rightIdentity, mutation.operation === "remove-tree",
  );
}

function retainFailedExchangeEvidence(
  handle: ProjectionRootIdentityLock,
  mutation: PersistedManagedProjectionMutation,
  error: unknown,
  _directory: boolean,
): void {
  // Only deterministic identity contradictions convert to retained evidence.
  // Transient classes (EBUSY / sharing violation / EXDEV) keep the entry and
  // rethrow so the existing outer retry schedules keep ownership.
  if (!isDeterministicExchangeIdentityError(error)) return;
  retireExchangeWithRetainedEvidence(handle, mutation);
}

// The displaced original is already in a private slot. A legacy journal
// without a digest supplies no authority to delete its contents.
function removeMutationContent(
  handle: ProjectionRootIdentityLock, mutation: PersistedManagedProjectionMutation,
  path: string, identity: string, digest = mutation.originalDigest,
): void {
  if (!handle.pathExists(path)) return;
  const scope = mutation.operation === "remove-tree" ? "tree" : "file";
  if (digest === null || handle.pathIdentity(path) !== identity || projectionContentDigest(handle, path, scope) !== digest) {
    recordUnboundProjectionEvidence(handle, {
      evidencePath: path, kind: path === mutation.temporaryPath ? "temporary" : "quarantine",
      logicalPath: mutation.logicalPath, scope,
    });
    return;
  }
  handle.removeFileViaGuardExact(path, identity, path, scope === "tree", digest);
}

// A stop between creating a private file and saving its identity leaves a file
// that only its random name in the journal explains. The journal can reproduce
// every byte, so replay deletes the file and the operation creates it again.
function removeUnsavedMutationFiles(
  handle: ProjectionRootIdentityLock, mutation: PersistedManagedProjectionMutation,
): void {
  if (mutation.operation === "remove-tree" || mutation.exchangeState !== null) return;
  const empty = Buffer.alloc(0);
  const slots: [string | null, string | null, Buffer][] = [
    [mutation.replacementPath ?? mutation.quarantinePath, mutation.placeholderIdentity, empty],
    [mutation.exchangeGuardPath, mutation.exchangeGuardIdentity, empty],
  ];
  if (mutation.operation === "write") {
    slots.push([mutation.temporaryPath, mutation.temporaryIdentity, Buffer.from(mutation.content!, mutation.encoding!)]);
  }
  for (const [path, savedIdentity, allowed] of slots) {
    if (path === null || savedIdentity !== null || !handle.pathExists(path) || handle.pathKind(path) !== "file") continue;
    const identity = handle.pathIdentity(path);
    const bytes = handle.readFile(path);
    if (identity === mutation.replacementIdentity || identity === mutation.quarantineIdentity
      || !bytes.equals(allowed.subarray(0, bytes.length))) continue;
    handle.removeFileViaGuardExact(path, identity, path, false, `sha256:${createHash("sha256").update(bytes).digest("hex")}`);
  }
}

function applyWriteMutation(
  handle: ProjectionRootIdentityLock,
  mutation: PersistedManagedProjectionMutation,
): void {
  managedProjectionWriteFaultForTest?.(mutation.logicalPath);
  resumeProjectionExchange(handle, mutation);
  const expected = Buffer.from(mutation.content!, mutation.encoding!);
  if (handle.pathExists(mutation.logicalPath)
    && mutation.temporaryIdentity !== null
    && handle.pathIdentity(mutation.logicalPath) === mutation.temporaryIdentity
    && handle.readFile(mutation.logicalPath).equals(expected)) {
    if (mutation.placeholderIdentity !== null) {
      removePlaceholder(handle, mutation.temporaryPath!, mutation.placeholderIdentity, mutation.logicalPath, false);
    }
    if (mutation.replacementIdentity !== null) {
      removeMutationContent(handle, mutation, mutation.replacementPath!, mutation.replacementIdentity);
    }
    return;
  }
  if (handle.pathExists(mutation.temporaryPath!) && mutation.temporaryIdentity === null) {
    recordUnboundProjectionEvidence(handle, {
      evidencePath: mutation.temporaryPath!,
      kind: "temporary",
      logicalPath: mutation.logicalPath,
      scope: "file",
    });
    const directory = dirname(mutation.temporaryPath!).replaceAll("\\", "/");
    mutation.temporaryPath = `${directory === "." ? "" : `${directory}/`}.gsd-projection-tmp-${randomUUID()}`;
    mutation.replacementPath = `${mutation.temporaryPath}.replaced`;
    persistMutation(handle, mutation);
  }
  if (!handle.pathExists(mutation.temporaryPath!)) {
    mutation.temporaryIdentity = handle.prepareFileTemporary(mutation.temporaryPath!, expected);
    persistMutation(handle, mutation);
  }
  if (handle.pathExists(mutation.logicalPath) && handle.pathKind(mutation.logicalPath) !== "file") {
    recordUnboundProjectionEvidence(handle, {
      evidencePath: mutation.logicalPath,
      evidenceIdentity: handle.pathIdentity(mutation.logicalPath),
      kind: "canonical",
      logicalPath: mutation.logicalPath,
      scope: "tree",
    });
    removeMutationContent(handle, mutation, mutation.temporaryPath!, mutation.temporaryIdentity!,
      `sha256:${createHash("sha256").update(expected).digest("hex")}`);
    handle.removeFile(`${JOURNAL_LOGICAL_ROOT}/${basename(mutation.journalPath)}`);
    throw new Error("managed projection target kind changed; recovery evidence retained");
  }
  if (handle.pathExists(mutation.replacementPath!)) {
    const actualIdentity = handle.pathIdentity(mutation.replacementPath!);
    if (mutation.replacementIdentity === null || (actualIdentity !== mutation.replacementIdentity
      && actualIdentity !== mutation.placeholderIdentity)) {
      recordUnboundProjectionEvidence(handle, {
        evidencePath: mutation.replacementPath!,
        evidenceIdentity: actualIdentity,
        kind: "quarantine",
        logicalPath: mutation.logicalPath,
        scope: "file",
      });
      const directory = dirname(mutation.replacementPath!).replaceAll("\\", "/");
      mutation.replacementPath = `${directory === "." ? "" : `${directory}/`}.gsd-projection-remove-${randomUUID()}`;
      mutation.replacementIdentity = handle.pathExists(mutation.logicalPath)
        ? handle.pathIdentity(mutation.logicalPath)
        : "-";
      mutation.placeholderIdentity = null;
      persistMutation(handle, mutation);
    }
  }
  if (mutation.replacementIdentity === "-"
    && mutation.placeholderIdentity !== null
    && handle.pathExists(mutation.logicalPath)
    && handle.pathIdentity(mutation.logicalPath) === mutation.placeholderIdentity) {
    exchangeMutationPaths(
      handle,
      mutation,
      mutation.logicalPath,
      mutation.temporaryPath!,
      mutation.placeholderIdentity,
      mutation.temporaryIdentity!,
      false,
    );
    removePlaceholder(handle, mutation.temporaryPath!, mutation.placeholderIdentity, mutation.logicalPath, false);
    return;
  }
  if (!handle.pathExists(mutation.logicalPath)) {
    // Older comparisons could move the empty placeholder away mid-exchange.
    // Resume only if the original file is still in its recorded slot. If not,
    // someone deleted the file: close the journal and keep a record.
    const setAside = mutation.replacementIdentity !== null && mutation.replacementIdentity !== ABSENT_PROJECTION_IDENTITY;
    if (setAside && projectedIdentity(handle, mutation.replacementPath!) !== mutation.replacementIdentity) {
      retireExchangeWithRetainedEvidence(handle, mutation);
    }
    if (setAside && mutation.exchangeGuardIdentity !== null) {
      removePlaceholder(handle, mutation.exchangeGuardPath, mutation.exchangeGuardIdentity, mutation.logicalPath, false);
      mutation.exchangeGuardIdentity = null;
      persistMutation(handle, mutation);
    }
    // The rename never replaces a file, so a new target needs no placeholder.
    if (handle.pathIdentity(mutation.temporaryPath!) !== mutation.temporaryIdentity
      || !handle.readFile(mutation.temporaryPath!).equals(expected)
      || handle.quarantineFile(mutation.temporaryPath!, mutation.logicalPath) !== mutation.temporaryIdentity) {
      retireExchangeWithRetainedEvidence(handle, mutation);
    }
    if (setAside) {
      // The file may have changed during publication. Keep both versions for
      // review unless the intended bytes and identity are now at the target.
      if (projectedIdentity(handle, mutation.logicalPath) !== mutation.temporaryIdentity
        || !handle.readFile(mutation.logicalPath).equals(expected)) {
        retireExchangeWithRetainedEvidence(handle, mutation);
      }
      removeMutationContent(handle, mutation, mutation.replacementPath!, mutation.replacementIdentity!);
    }
    return;
  }
  // The target appeared after the journal recorded that there was none.
  if (mutation.replacementIdentity === "-") retireExchangeWithRetainedEvidence(handle, mutation);
  if (mutation.replacementIdentity === null) {
    mutation.replacementIdentity = handle.pathIdentity(mutation.logicalPath);
    persistMutation(handle, mutation);
  }
  if (!handle.pathExists(mutation.replacementPath!)) {
    mutation.placeholderIdentity = handle.prepareFileTemporary(mutation.replacementPath!, Buffer.alloc(0));
    persistMutation(handle, mutation);
  } else if (mutation.placeholderIdentity === null) {
    throw new Error("managed projection replacement placeholder is not journal-bound");
  }
  const logicalIdentity = handle.pathIdentity(mutation.logicalPath);
  const replacementIdentity = handle.pathIdentity(mutation.replacementPath!);
  if (logicalIdentity === mutation.replacementIdentity
    && replacementIdentity === mutation.placeholderIdentity) {
    exchangeMutationPaths(
      handle,
      mutation,
      mutation.logicalPath,
      mutation.replacementPath!,
      mutation.replacementIdentity,
      mutation.placeholderIdentity!,
      false,
    );
  } else if (logicalIdentity !== mutation.placeholderIdentity
    || replacementIdentity !== mutation.replacementIdentity) {
    recordUnboundProjectionEvidence(handle, {
      evidencePath: mutation.logicalPath,
      evidenceIdentity: logicalIdentity,
      kind: "canonical",
      logicalPath: mutation.logicalPath,
      scope: "file",
    });
    recordUnboundProjectionEvidence(handle, {
      evidencePath: mutation.replacementPath!,
      evidenceIdentity: replacementIdentity,
      kind: "quarantine",
      logicalPath: mutation.logicalPath,
      scope: "file",
    });
    recordUnboundProjectionEvidence(handle, {
      evidencePath: mutation.temporaryPath!,
      evidenceIdentity: mutation.temporaryIdentity,
      kind: "temporary",
      logicalPath: mutation.logicalPath,
      scope: "file",
    });
    handle.removeFile(`${JOURNAL_LOGICAL_ROOT}/${basename(mutation.journalPath)}`);
    throw new Error("managed projection target identity changed; recovery evidence retained");
  }
  exchangeMutationPaths(
    handle,
    mutation,
    mutation.logicalPath,
    mutation.temporaryPath!,
    mutation.placeholderIdentity!,
    mutation.temporaryIdentity!,
    false,
  );
  removePlaceholder(handle, mutation.temporaryPath!, mutation.placeholderIdentity!, mutation.logicalPath, false);
  removeMutationContent(handle, mutation, mutation.replacementPath!, mutation.replacementIdentity!);
}

function applyRemoveMutation(
  handle: ProjectionRootIdentityLock,
  mutation: PersistedManagedProjectionMutation,
): void {
  resumeProjectionExchange(handle, mutation);
  const directory = mutation.operation === "remove-tree";
  if (handle.pathExists(mutation.exchangeGuardPath)
    && !(mutation.quarantineIdentity === projectedIdentity(handle, mutation.logicalPath)
      && mutation.placeholderIdentity === projectedIdentity(handle, mutation.quarantinePath!))) {
    const guardIdentity = handle.pathIdentity(mutation.exchangeGuardPath);
    if (mutation.placeholderIdentity === null || guardIdentity !== mutation.placeholderIdentity) {
      recordUnboundProjectionEvidence(handle, {
        evidencePath: mutation.exchangeGuardPath,
        evidenceIdentity: guardIdentity,
        kind: "quarantine",
        logicalPath: mutation.logicalPath,
        scope: directory ? "tree" : "file",
      });
      if (handle.pathExists(mutation.quarantinePath!)) {
        recordUnboundProjectionEvidence(handle, {
          evidencePath: mutation.quarantinePath!,
          evidenceIdentity: handle.pathIdentity(mutation.quarantinePath!),
          kind: "quarantine",
          logicalPath: mutation.logicalPath,
          scope: directory ? "tree" : "file",
        });
      }
      return;
    }
    removePlaceholder(handle, mutation.logicalPath, mutation.placeholderIdentity, mutation.logicalPath, directory);
  }
  if (!handle.pathExists(mutation.logicalPath)) {
    if (mutation.placeholderIdentity !== null) {
      removePlaceholder(handle, mutation.logicalPath, mutation.placeholderIdentity, mutation.logicalPath, directory);
    }
    if (!handle.pathExists(mutation.quarantinePath!)) return;
    if (mutation.quarantineIdentity === null
      || handle.pathIdentity(mutation.quarantinePath!) !== mutation.quarantineIdentity) {
      recordUnboundProjectionEvidence(handle, {
        evidencePath: mutation.quarantinePath!,
        evidenceIdentity: handle.pathIdentity(mutation.quarantinePath!),
        kind: "quarantine",
        logicalPath: mutation.logicalPath,
        scope: directory ? "tree" : "file",
      });
      return;
    }
    removeMutationContent(handle, mutation, mutation.quarantinePath!, mutation.quarantineIdentity);
    return;
  }
  if (mutation.quarantineIdentity === null) {
    mutation.quarantineIdentity = handle.pathIdentity(mutation.logicalPath);
    persistMutation(handle, mutation);
  }
  if (!handle.pathExists(mutation.quarantinePath!)) {
    mutation.placeholderIdentity = directory
      ? handle.prepareDirectoryPlaceholder(mutation.quarantinePath!)
      : handle.prepareFileTemporary(mutation.quarantinePath!, Buffer.alloc(0));
    persistMutation(handle, mutation);
  } else if (mutation.placeholderIdentity === null) {
    recordUnboundProjectionEvidence(handle, {
      evidencePath: mutation.quarantinePath!,
      evidenceIdentity: handle.pathIdentity(mutation.quarantinePath!),
      kind: "quarantine",
      logicalPath: mutation.logicalPath,
      scope: directory ? "tree" : "file",
    });
    const parent = dirname(mutation.quarantinePath!).replaceAll("\\", "/");
    mutation.quarantinePath = `${parent === "." ? "" : `${parent}/`}.gsd-projection-remove-${randomUUID()}`;
    persistMutation(handle, mutation);
    mutation.placeholderIdentity = directory
      ? handle.prepareDirectoryPlaceholder(mutation.quarantinePath)
      : handle.prepareFileTemporary(mutation.quarantinePath, Buffer.alloc(0));
    persistMutation(handle, mutation);
  }
  const logicalIdentity = handle.pathIdentity(mutation.logicalPath);
  const quarantineIdentity = handle.pathIdentity(mutation.quarantinePath!);
  if (logicalIdentity === mutation.quarantineIdentity
    && quarantineIdentity === mutation.placeholderIdentity) {
    exchangeMutationPaths(
      handle,
      mutation,
      mutation.logicalPath,
      mutation.quarantinePath!,
      mutation.quarantineIdentity,
      mutation.placeholderIdentity!,
      directory,
    );
  } else if (logicalIdentity !== mutation.placeholderIdentity
    || quarantineIdentity !== mutation.quarantineIdentity) {
    recordUnboundProjectionEvidence(handle, {
      evidencePath: mutation.logicalPath,
      evidenceIdentity: logicalIdentity,
      kind: "canonical",
      logicalPath: mutation.logicalPath,
      scope: directory ? "tree" : "file",
    });
    recordUnboundProjectionEvidence(handle, {
      evidencePath: mutation.quarantinePath!,
      evidenceIdentity: quarantineIdentity,
      kind: "quarantine",
      logicalPath: mutation.logicalPath,
      scope: directory ? "tree" : "file",
    });
    handle.removeFile(`${JOURNAL_LOGICAL_ROOT}/${basename(mutation.journalPath)}`);
    throw new Error("managed projection target identity changed; recovery evidence retained");
  }
  removePlaceholder(handle, mutation.logicalPath, mutation.placeholderIdentity!, mutation.logicalPath, directory);
  managedProjectionApplyFaultForTest?.();
  removeMutationContent(handle, mutation, mutation.quarantinePath!, mutation.quarantineIdentity!);
}

function containsProjectionFile(handle: ProjectionRootIdentityLock, path: string): boolean {
  return handle.listDirectory(path).some((name) => {
    const child = `${path}/${name}`;
    return handle.pathKind(child) === "file" || containsProjectionFile(handle, child);
  });
}

function applyLegacyCleanupMutation(
  handle: ProjectionRootIdentityLock,
  mutation: PersistedManagedProjectionMutation,
): void {
  resumeProjectionExchange(handle, mutation);
  const quarantinePath = mutation.quarantinePath!;
  if (handle.pathExists(mutation.logicalPath)) {
    if (mutation.quarantineIdentity === null) {
      mutation.quarantineIdentity = handle.pathIdentity(mutation.logicalPath);
      persistMutation(handle, mutation);
    }
    if (!handle.pathExists(quarantinePath)) {
      mutation.placeholderIdentity = handle.prepareDirectoryPlaceholder(quarantinePath);
      persistMutation(handle, mutation);
    } else if (mutation.placeholderIdentity === null) {
      recordUnboundProjectionEvidence(handle, {
        evidencePath: quarantinePath,
        evidenceIdentity: handle.pathIdentity(quarantinePath),
        kind: "quarantine",
        logicalPath: mutation.logicalPath,
        scope: "tree",
      });
      const parent = dirname(quarantinePath).replaceAll("\\", "/");
      mutation.quarantinePath = `${parent === "." ? "" : `${parent}/`}.gsd-projection-remove-${randomUUID()}`;
      persistMutation(handle, mutation);
      mutation.placeholderIdentity = handle.prepareDirectoryPlaceholder(mutation.quarantinePath);
      persistMutation(handle, mutation);
    }
    const logicalIdentity = handle.pathIdentity(mutation.logicalPath);
    const quarantineIdentity = handle.pathIdentity(mutation.quarantinePath!);
    if (logicalIdentity === mutation.quarantineIdentity
      && quarantineIdentity === mutation.placeholderIdentity) {
      exchangeMutationPaths(
        handle,
        mutation,
        mutation.logicalPath,
        mutation.quarantinePath!,
        mutation.quarantineIdentity,
        mutation.placeholderIdentity,
        true,
      );
    } else if (logicalIdentity !== mutation.placeholderIdentity
      || quarantineIdentity !== mutation.quarantineIdentity) {
      // The journaled exchange already completed but the process died before
      // the placeholder was removed; re-issuing the exchange against the
      // completed state wedges the journal on Windows. Anything other than
      // the completed state is an identity change: retain reviewable evidence
      // and close the journal instead of exchanging against stale identities.
      recordUnboundProjectionEvidence(handle, {
        evidencePath: mutation.logicalPath,
        evidenceIdentity: logicalIdentity,
        kind: "canonical",
        logicalPath: mutation.logicalPath,
        scope: "tree",
      });
      recordUnboundProjectionEvidence(handle, {
        evidencePath: mutation.quarantinePath!,
        evidenceIdentity: quarantineIdentity,
        kind: "quarantine",
        logicalPath: mutation.logicalPath,
        scope: "tree",
      });
      handle.removeFile(`${JOURNAL_LOGICAL_ROOT}/${basename(mutation.journalPath)}`);
      throw new Error("managed projection target identity changed; recovery evidence retained");
    }
  }
  legacyProjectionCleanupExchangeFaultForTest?.();
  if (mutation.placeholderIdentity !== null) {
    removePlaceholder(handle, mutation.logicalPath, mutation.placeholderIdentity, mutation.logicalPath, true);
  }
  legacyProjectionCleanupBoundaryForTest?.();
  const milestone = basename(mutation.logicalPath);
  const activeQuarantinePath = mutation.quarantinePath!;
  const laterAuthority = handle.pathExists("gsd.db")
    || handle.pathExists(`worktrees/${milestone}`)
    || containsProjectionFile(handle, activeQuarantinePath);
  if (laterAuthority) {
    handle.restoreQuarantinedTreeExact(
      activeQuarantinePath,
      mutation.logicalPath,
      mutation.quarantineIdentity!,
      projectionContentDigest(handle, activeQuarantinePath, "tree"),
    );
    handle.removeFile(`${JOURNAL_LOGICAL_ROOT}/${basename(mutation.journalPath)}`);
    throw new Error("later authority appeared during orphan cleanup");
  }
  removeMutationContent(handle, mutation, activeQuarantinePath, mutation.quarantineIdentity!);
}

// Normal writes include copies restored by a layout rollback. Only a replay
// replacing the known baseline may advance it before the next comparison.
function refreshReplayedBaseline(handle: ProjectionRootIdentityLock, mutation: PersistedManagedProjectionMutation): void {
  if (mutation.operation !== "write" || !mutation.originalDigest) return;
  try {
    if (!handle.pathExists(".compat.json")) return;
    const marker = readProjectionControlFile(handle, ".compat.json");
    const entry = isValidCompatMarker(marker) && marker.projections[mutation.logicalPath];
    // The marker stores 16 hex digits of a normalized SHA-256. If the raw
    // digest differs (including line ending differences), keep the old hash.
    if (!entry || entry.sha.length !== 16 || !mutation.originalDigest.startsWith(`sha256:${entry.sha}`)
      || projectedIdentity(handle, mutation.logicalPath) !== mutation.temporaryIdentity) return;
    const bytes = handle.readFile(mutation.logicalPath);
    if (!bytes.equals(Buffer.from(mutation.content!, mutation.encoding!))) return;
    const sha = computeProjectionSha(bytes.toString("utf8"));
    if (entry.sha === sha) return;
    entry.sha = sha;
    handle.writeFile(".compat.json", Buffer.from(JSON.stringify(marker, null, 2)));
  } catch {
    // A marker failure must not strand a completed file change.
  }
}

function finishMutation(handle: ProjectionRootIdentityLock, mutation: PersistedManagedProjectionMutation): void {
  if (mutation.operation !== "remove-tree") recordManagedProjectionLogicalPath(handle, mutation.logicalPath);
  handle.removeFile(`${JOURNAL_LOGICAL_ROOT}/${basename(mutation.journalPath)}`);
}

function recoverManagedProjectionMutations(
  targetRoot: string,
  handle: ProjectionRootIdentityLock,
): void {
  if (!handle.pathExists(JOURNAL_LOGICAL_ROOT)) return;
  for (const name of handle.listDirectory(JOURNAL_LOGICAL_ROOT)) {
    if (!name.endsWith(".json")) {
      // A stop during a journal save on macOS or Linux leaves the copy that
      // was never published. The last saved .json entry counts.
      if (/^\.gsd-projection-tmp-[0-9a-f-]{36}\.json-\d+-\d+$/u.test(name)
        && handle.pathKind(`${JOURNAL_LOGICAL_ROOT}/${name}`) === "file") continue;
      // Files inside the .gsd namespace may be interrupted journal-bound
      // artifacts and stay fail-closed; clearly foreign files (e.g.
      // .DS_Store) must not wedge every projection operation forever.
      if (name.startsWith(".gsd")) {
        throw new ProjectionRecordError(`${JOURNAL_LOGICAL_ROOT}/${name}`, "managed projection mutation journal is invalid");
      }
      console.warn(`gsd: skipping foreign file in managed projection mutation journal: ${name}`);
      continue;
    }
    const journalPath = `${JOURNAL_LOGICAL_ROOT}/${name}`;
    const mutation = validateMutation(readProjectionControlFile(handle, journalPath), targetRoot, journalPath);
    try {
      // An in-place edit keeps its file identity. Check the bytes before
      // resuming even an exchange whose intent was already persisted.
      if (mutation.operation === "write" && handle.pathExists(mutation.logicalPath)
        && handle.pathKind(mutation.logicalPath) === "file") {
        const identity = handle.pathIdentity(mutation.logicalPath);
        if ((identity === mutation.replacementIdentity
            && projectionContentDigest(handle, mutation.logicalPath, "file") !== mutation.originalDigest)
          || (identity === mutation.placeholderIdentity && handle.readFile(mutation.logicalPath).length !== 0)) {
          retireExchangeWithRetainedEvidence(handle, mutation);
        }
      }
      removeUnsavedMutationFiles(handle, mutation);
      retainMovedPlaceholder(handle, mutation.exchangeGuardPath, mutation.exchangeGuardIdentity, mutation.logicalPath);
      const slot = mutation.temporaryPath ?? mutation.logicalPath;
      if (handle.pathExists(slot)) retainMovedPlaceholder(handle, slot, mutation.placeholderIdentity, mutation.logicalPath);
      if (mutation.legacyCleanup) applyLegacyCleanupMutation(handle, mutation);
      else if (mutation.operation === "write") applyWriteMutation(handle, mutation);
      else applyRemoveMutation(handle, mutation);
    } catch (error) {
      // A retirement has already converged its entry: the participants are
      // retained evidence rows and the journal file is removed. Continuing
      // lets the remaining entries converge in this pass instead of failing
      // every later managed open one retirement per pass, which kept the
      // retained evidence unassessable and growing (#2879). A write to a
      // retired target still fails loud through the unresolved-evidence
      // conflict gate in beginManagedProjectionMutation.
      if (isRetiredProjectionExchangeError(error)) continue;
      // A transient class (EBUSY / sharing violation / os error 32) keeps the
      // entry for the existing outer retry schedules, but a count persisted
      // across restarts bounds the retries: an entry whose exchange replay
      // fails deterministically every time must escalate to retained evidence
      // instead of wedging every projection open forever (#2108).
      if (!isTransientProjectionRootLockError(error)) throw error;
      mutation.replayFailureCount = (mutation.replayFailureCount ?? 0) + 1;
      if (mutation.replayFailureCount >= MANAGED_PROJECTION_REPLAY_FAILURE_LIMIT) {
        try {
          retireExchangeWithRetainedEvidence(handle, mutation);
        } catch (retirement) {
          if (!isRetiredProjectionExchangeError(retirement)) throw retirement;
          continue;
        }
      }
      persistMutation(handle, mutation);
      throw error;
    }
    refreshReplayedBaseline(handle, mutation);
    finishMutation(handle, mutation);
  }
}

export function loadManagedProjectionPaths(targetRoot: string): string[] {
  if (!isProjectionRootIdentityLockAvailable()) {
    // Journals cannot be replayed without the native identity lock. Skip them
    // and read history directly so a stale projection-mutations dir cannot
    // wedge ROADMAP repair forever (#1755).
    const path = historyPath(targetRoot);
    return withProjectionMutationSync(path, () => readFallbackManagedProjectionPaths(path));
  }
  const path = historyPath(targetRoot);
  return withProjectionDegradation(
    () => withProjectionMutationSync(path, () => withManagedProjectionRoot(targetRoot, (handle) => {
      recoverManagedProjectionMutations(targetRoot, handle);
      return readManagedProjectionPaths(handle);
    })),
    () => withProjectionMutationSync(path, () => readFallbackManagedProjectionPaths(path)),
  );
}

export interface ProjectionRootStructuralFinding {
  /** Path below the projection root, forward slashes. */
  readonly logicalPath: string;
  /** What the native lock refuses about the node, as a noun phrase. */
  readonly problem: string;
}

const PROJECTION_STRUCTURE_SCAN_LIMIT = 20;

// Lock-free structural scan (#2648), in the pattern of the #2154 intent scan:
// plain lstat only, never the projection-root identity lock, so it reports on
// exactly the stores where every managed open throws a structural rejection.
// It covers what a managed open touches before it can do anything else — the
// protocol control files and directories, and the nodes that pending journal
// entries and retained evidence refer to — and names each node the lock
// refuses: a wrong-kind occupant, a symbolic link or junction, or a node that
// is neither a regular file nor a directory. Reparse points Node does not
// surface as links (cloud placeholders, for one) are invisible here; the
// path-bearing engine message names those.
export function scanProjectionRootStructure(targetRoot: string): ProjectionRootStructuralFinding[] {
  const root = gsdProjectionRoot(targetRoot);
  const findings = new Map<string, string>();
  const absolute = (logicalPath: string): string => join(root, ...logicalPath.split("/"));
  const report = (logicalPath: string, problem: string): void => {
    if (findings.size < PROJECTION_STRUCTURE_SCAN_LIMIT && !findings.has(logicalPath)) {
      findings.set(logicalPath, problem);
    }
  };
  // The node's kind, or null when it is absent or was just reported.
  const classify = (logicalPath: string): "file" | "directory" | null => {
    let stat;
    try {
      stat = lstatSync(absolute(logicalPath));
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") return null;
      throw error;
    }
    if (stat.isSymbolicLink()) {
      report(logicalPath, "a symbolic link or junction");
      return null;
    }
    if (stat.isDirectory()) return "directory";
    if (stat.isFile()) return "file";
    report(logicalPath, "neither a regular file nor a directory");
    return null;
  };
  const inspect = (
    logicalPath: string,
    expected: "file" | "directory" | null,
  ): "file" | "directory" | null => {
    const parts = logicalPath.split("/");
    for (let depth = 1; depth < parts.length; depth++) {
      const ancestor = parts.slice(0, depth).join("/");
      const ancestorKind = classify(ancestor);
      if (ancestorKind === "file") {
        report(ancestor, "a regular file where the projection protocol requires a directory");
      }
      if (ancestorKind !== "directory") return null;
    }
    const kind = classify(logicalPath);
    if (kind === null || expected === null || kind === expected) return kind;
    report(logicalPath, expected === "file"
      ? "a directory where the projection protocol requires a regular file"
      : "a regular file where the projection protocol requires a directory");
    return null;
  };
  const walk = (logicalPath: string): void => {
    for (const name of readdirSync(absolute(logicalPath)).sort()) {
      if (findings.size >= PROJECTION_STRUCTURE_SCAN_LIMIT) return;
      const child = `${logicalPath}/${name}`;
      if (classify(child) === "directory") walk(child);
    }
  };
  // Paths recorded in journal entries and the evidence index are data: only
  // a well-formed path below the root is followed.
  const inspectReferenced = (value: unknown): void => {
    if (!isProjectRelativePath(value)
      || relative(root, resolve(root, value)).replaceAll("\\", "/") !== value) return;
    if (inspect(value, null) === "directory") walk(value);
  };
  const readRecords = (logicalPath: string): Record<string, unknown>[] => {
    let value: unknown;
    try {
      value = JSON.parse(readFileSync(absolute(logicalPath), "utf8"));
    } catch {
      return [];
    }
    return (Array.isArray(value) ? value : [value]).filter(
      (entry): entry is Record<string, unknown> => entry !== null && typeof entry === "object",
    );
  };

  inspect(HISTORY_LOGICAL_PATH, "file");
  if (inspect(UNBOUND_EVIDENCE_LOGICAL_PATH, "file") === "file") {
    for (const entry of readRecords(UNBOUND_EVIDENCE_LOGICAL_PATH)) {
      inspectReferenced(entry.evidencePath);
      inspectReferenced(entry.logicalPath);
    }
  }
  if (inspect(NATIVE_EVIDENCE_LOGICAL_ROOT, "directory") === "directory") {
    for (const name of readdirSync(absolute(NATIVE_EVIDENCE_LOGICAL_ROOT)).sort()) {
      inspect(`${NATIVE_EVIDENCE_LOGICAL_ROOT}/${name}`, "file");
    }
  }
  if (inspect(JOURNAL_LOGICAL_ROOT, "directory") === "directory") {
    for (const name of readdirSync(absolute(JOURNAL_LOGICAL_ROOT)).sort()) {
      const journalPath = `${JOURNAL_LOGICAL_ROOT}/${name}`;
      const journaled = name.endsWith(".json");
      if (inspect(journalPath, journaled ? "file" : null) !== "file" || !journaled) continue;
      for (const mutation of readRecords(journalPath)) {
        inspectReferenced(mutation.logicalPath);
        inspectReferenced(mutation.temporaryPath);
        inspectReferenced(mutation.replacementPath);
        inspectReferenced(mutation.quarantinePath);
        inspectReferenced(mutation.exchangeGuardPath);
      }
    }
  }
  return [...findings].map(([logicalPath, problem]) => ({ logicalPath, problem }));
}

// Lock-free evidence listing: the plain-fs reader, with no journal replay and
// no native-control descriptors merged in. It is the degraded read when the
// native lock is unavailable, and the doctor's read on a store whose
// projection root the lock structurally rejects (#2648) — there every native
// open throws, and the retained evidence must stay enumerable.
export function loadUnboundProjectionEvidenceLockFree(targetRoot: string): UnboundProjectionEvidence[] {
  return withProjectionMutationSync(
    historyPath(targetRoot),
    () => readFallbackUnboundProjectionEvidence(targetRoot),
  );
}

// A plain filesystem write cannot distinguish an interrupted exchange from
// an outside edit. Do not follow links or read journal contents in this mode.
export function pendingProjectionJournalEntry(targetRoot: string): string | undefined {
  const root = gsdProjectionRoot(targetRoot);
  const journal = journalRoot(targetRoot);
  for (const directory of [join(root, "migration"), journal]) {
    const stat = lstatSync(directory, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isDirectory()) throw new Error(`managed projection mutation journal is invalid: ${directory}`);
  }
  const name = readdirSync(journal).find((name) => name.endsWith(".json"));
  return name && `${JOURNAL_LOGICAL_ROOT}/${name}`;
}

function requireEmptyJournal(targetRoot: string): void {
  const entry = pendingProjectionJournalEntry(targetRoot);
  if (entry) throw new ProjectionRecordError(entry, "the native engine is unavailable while a plan file change is pending");
}

/** Called under the projection claim before comparing or moving any file. */
export function finishOpenProjectionMutations(targetRoot: string): (absPath: string) => boolean {
  const root = gsdProjectionRoot(targetRoot);
  try {
    if (!lstatSync(root, { throwIfNoEntry: false })) return () => false;
    if (!isProjectionRootIdentityLockAvailable()) requireEmptyJournal(targetRoot);
    const retained = loadUnboundProjectionEvidence(targetRoot);
    return (absPath) => {
      if (!retained.length) return false;
      const path = relative(root, normalizeRealPath(absPath)).replaceAll("\\", "/");
      return retained.some((entry) => evidenceConflictsWithPath(entry, path));
    };
  } catch (error) {
    if (isTransientProjectionRootLockError(error)) {
      throw new Error("Plan files are in use by another GSD process. Close it or try again.", { cause: error });
    }
    if (isControlPublicationEvidenceError(error)) {
      throw new Error("A stopped plan file change could not be finished. Run /gsd doctor.", { cause: error });
    }
    const reason = projectionErrorMessage(error) ?? "plan file recovery failed";
    const path = error instanceof ProjectionRecordError ? error.path : "";
    const journal = path.startsWith(`${JOURNAL_LOGICAL_ROOT}/`);
    const advice = journal || path === UNBOUND_EVIDENCE_LOGICAL_PATH
      ? " If the problem stays, stop all GSD processes and back up .gsd. Move the named item outside .gsd, " +
        "keep it, and run /gsd rebuild markdown."
      : "";
    const prefix = journal ? "A stopped plan file change could not be finished: " : "";
    throw new Error(`${prefix}${reason}. Run /gsd doctor.${advice}`, { cause: error });
  }
}

export function loadUnboundProjectionEvidence(targetRoot: string): UnboundProjectionEvidence[] {
  if (!isProjectionRootIdentityLockAvailable()) return loadUnboundProjectionEvidenceLockFree(targetRoot);
  const path = historyPath(targetRoot);
  return withProjectionMutationSync(path, () => withManagedProjectionRoot(targetRoot, (handle) => {
    recoverManagedProjectionMutations(targetRoot, handle);
    recoverEvidenceResolutions(handle);
    return readUnboundProjectionEvidence(handle);
  }));
}

export interface UnboundProjectionEvidenceResolutionPreview extends UnboundProjectionEvidence {
  readonly currentIdentity: string;
  readonly destinationPath: string | null;
  readonly consent: string;
}

function evidenceDestination(
  evidence: UnboundProjectionEvidence,
  action: UnboundProjectionEvidenceResolutionAction,
): string | null {
  if (action === "discard") return null;
  if (action === "restore") return evidence.logicalPath;
  return `migration/preserved-projection-evidence/${evidence.evidenceId.slice("evidence:sha256:".length)}`;
}

// Canonical preserve retains a copy at the preserved-evidence destination and
// keeps the live projection in place (#2881): the evidence IS the projection
// (evidencePath === logicalPath), so consuming it would unship the projection
// and the next assessment would report the artifact missing. Staging rows
// (temporary/quarantine) keep the move: their evidence path is a protocol
// artifact, not a live projection.
function preservesEvidenceSource(
  evidence: UnboundProjectionEvidence,
  action: UnboundProjectionEvidenceResolutionAction,
): boolean {
  return evidence.kind === "canonical" && action === "preserve";
}

function pathToken(value: string, label: string): string {
  const hex = createHash("sha256").update(`${label}\0${value}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function evidenceResolutionPaths(
  id: string,
  evidencePath: string,
  destinationPath: string | null,
): { guardPath: string; stagingPath: string | null; exchangePath: string } {
  const evidenceParent = dirname(evidencePath).replaceAll("\\", "/");
  const destinationParent = destinationPath === null ? null : dirname(destinationPath).replaceAll("\\", "/");
  const prefix = (parent: string): string => parent === "." ? "" : `${parent}/`;
  return {
    guardPath: `${prefix(evidenceParent)}.gsd-projection-remove-${pathToken(id, "guard")}`,
    stagingPath: destinationParent === null
      ? null
      : `${prefix(destinationParent)}.gsd-projection-tmp-${pathToken(id, "staging")}`,
    exchangePath: `${prefix(evidenceParent)}.gsd-projection-exchange-${pathToken(id, "exchange")}`,
  };
}

function validResolutionArtifacts(resolution: unknown, evidencePath: string): boolean {
  if (resolution === null || typeof resolution !== "object") return false;
  const { guardPath, exchangePath, guardIdentity, phase } = resolution as Record<string, unknown>;
  // Restaging changes the token, but never the directory or the name format.
  const parent = dirname(evidencePath).replaceAll("\\", "/");
  const prefix = parent === "." ? "" : `${parent}/`;
  const matches = (path: unknown, name: RegExp): boolean =>
    typeof path === "string" && path.startsWith(prefix) && name.test(path.slice(prefix.length));
  return matches(guardPath, /^\.gsd-projection-remove-[0-9a-f-]{36}$/u)
    && (exchangePath == null || matches(exchangePath, /^\.gsd-projection-exchange-[0-9a-f-]{36}$/u))
    && (phase !== "copying" || (typeof guardIdentity === "string" && guardIdentity.length > 0));
}

function resolveEvidenceResolutionPaths(
  evidence: UnboundProjectionEvidence,
): { guardPath: string; stagingPath: string | null; exchangePath: string } {
  const resolution = evidence.resolution!;
  const defaults = evidenceResolutionPaths(
    evidence.evidenceId,
    evidence.evidencePath,
    resolution.destinationPath,
  );
  return {
    guardPath: resolution.guardPath,
    stagingPath: resolution.stagingPath,
    exchangePath: resolution.exchangePath ?? defaults.exchangePath,
  };
}

function restageEvidenceResolutionExchange(
  handle: ProjectionRootIdentityLock,
  evidence: UnboundProjectionEvidence,
): void {
  const resolution = evidence.resolution!;
  const paths = resolveEvidenceResolutionPaths(evidence);
  const evidenceParent = dirname(evidence.evidencePath).replaceAll("\\", "/");
  const prefix = evidenceParent === "." ? "" : `${evidenceParent}/`;

  if (handle.pathExists(paths.exchangePath) && (resolution.exchangeIdentity === null
    || populatedGuard(handle, paths.exchangePath, resolution.exchangeIdentity))) {
    recordUnboundProjectionEvidence(handle, {
      evidencePath: paths.exchangePath,
      kind: "quarantine",
      logicalPath: evidence.logicalPath,
      scope: evidence.scope,
    });
    resolution.exchangePath = `${prefix}.gsd-projection-exchange-${randomUUID()}`;
    resolution.exchangeIdentity = null;
    persistResolvingEvidence(handle, evidence);
  }
  if (handle.pathExists(resolution.guardPath) && resolution.guardIdentity === null) {
    recordUnboundProjectionEvidence(handle, {
      evidencePath: resolution.guardPath,
      kind: "quarantine",
      logicalPath: evidence.logicalPath,
      scope: evidence.scope,
    });
    resolution.guardPath = `${prefix}.gsd-projection-remove-${randomUUID()}`;
    resolution.guardIdentity = null;
    persistResolvingEvidence(handle, evidence);
  }
}

function finishEvidenceCopy(handle: ProjectionRootIdentityLock, evidence: UnboundProjectionEvidence): string {
  const resolution = evidence.resolution!;
  const paths = resolveEvidenceResolutionPaths(evidence);
  const tree = evidence.scope === "tree";
  const source = evidence.evidencePath;
  const guard = resolution.guardPath;
  // A completed copy can outlive a failed source removal. Reuse it on
  // every retry. Never overwrite an interrupted or edited copy.
  if (handle.pathExists(source)) {
    if (!handle.pathExists(guard)) returnDriftedResolutionToReview(handle, evidence);
    if (projectionContentDigest(handle, guard, evidence.scope) !== resolution.contentDigest) {
      if (handle.pathIdentity(guard) !== resolution.guardIdentity
        || preparedArtifactStateUnderLock(handle, guard).state !== "empty"
        || handle.pathIdentity(source) !== resolution.currentIdentity
        || projectionContentDigest(handle, source, evidence.scope) !== resolution.contentDigest) {
        returnDriftedResolutionToReview(handle, evidence);
      }
      copyEvidence(handle, source, guard, evidence.scope);
    }
    if (projectionContentDigest(handle, guard, evidence.scope) !== resolution.contentDigest) {
      returnDriftedResolutionToReview(handle, evidence);
    }
    if (handle.pathIdentity(source) !== resolution.currentIdentity
      || projectionContentDigest(handle, source, evidence.scope) !== resolution.contentDigest) {
      // The source may be only partially removed. Retain both versions.
      returnDriftedResolutionToReview(handle, evidence);
    }
    handle.removeFileViaGuardExact(source, resolution.currentIdentity, source, tree, resolution.contentDigest);
  }
  if (resolution.exchangeIdentity !== null) {
    removePlaceholder(handle, paths.exchangePath, resolution.exchangeIdentity, evidence.logicalPath, evidence.scope === "tree");
  }
  resolution.exchangeIdentity = null;
  resolution.guardIdentity = handle.pathIdentity(resolution.guardPath);
  resolution.resolvedViaCopyFallback = true;
  resolution.phase = "guarded";
  persistResolvingEvidence(handle, evidence);
  return resolution.guardPath;
}

function evidenceConsent(
  evidence: UnboundProjectionEvidence,
  action: UnboundProjectionEvidenceResolutionAction,
  currentIdentity: string,
  contentDigest: string,
  destinationPath: string | null,
): string {
  const digest = createHash("sha256").update(JSON.stringify({
    action,
    contentDigest,
    destinationPath,
    evidenceId: evidence.evidenceId,
    evidencePath: evidence.evidencePath,
    currentIdentity,
    logicalPath: evidence.logicalPath,
    scope: evidence.scope,
  })).digest("hex");
  return `${action}:sha256:${digest}`;
}

function findEvidence(entries: readonly UnboundProjectionEvidence[], id: string): UnboundProjectionEvidence | undefined {
  return entries.find(entry => entry.evidenceId === id || entry.evidencePath === id);
}

// On-disk state of a prepared guard/exchange placeholder. A prepared
// placeholder is empty by construction: content reaches these artifacts only
// through the exchange rotation or the copy fallback, and both windows move
// the reviewed bytes into them — so a non-empty artifact may hold the reviewed
// content while an absent or empty one cannot (an originally empty evidence
// file/tree can move without creating bytes; emptiness there proves there is
// nothing to lose, not that no exchange ran).
type PreparedArtifactState = "absent" | "empty" | "holds-content";

function preparedArtifactState(artifactPath: string): PreparedArtifactState {
  let artifactStat;
  try {
    artifactStat = lstatSync(artifactPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "absent";
    throw error;
  }
  if (artifactStat.isDirectory()) return readdirSync(artifactPath).length === 0 ? "empty" : "holds-content";
  // Unknown node kinds fail closed; a 0-byte regular file is the prepared
  // placeholder shape and cannot hold reviewed bytes.
  return artifactStat.isFile() && artifactStat.size === 0 ? "empty" : "holds-content";
}

function copyEvidence(
  handle: ProjectionRootIdentityLock,
  sourcePath: string,
  destinationPath: string,
  scope: "file" | "tree",
): void {
  if (scope === "file") {
    handle.writeFile(destinationPath, handle.readFile(sourcePath));
    unboundEvidenceCopyFaultForTest?.();
    return;
  }
  const copyTree = (source: string, destination: string): void => {
    for (const name of handle.listDirectory(source)) {
      const childSource = `${source}/${name}`;
      const childDestination = `${destination}/${name}`;
      if (handle.pathKind(childSource) === "file") {
        if (!handle.pathExists(childDestination)) handle.writeFile(childDestination, handle.readFile(childSource));
      } else {
        // Leave a conflicting file intact for the caller's digest check.
        if (handle.pathExists(childDestination) && handle.pathKind(childDestination) !== "directory") continue;
        handle.createDirectory(childDestination);
        copyTree(childSource, childDestination);
      }
      unboundEvidenceCopyFaultForTest?.();
    }
  };
  copyTree(sourcePath, destinationPath);
}

function persistResolvingEvidence(handle: ProjectionRootIdentityLock, evidence: UnboundProjectionEvidence): void {
  const entries = readUnboundProjectionEvidence(handle);
  writeUnboundProjectionEvidence(
    handle,
    entries.map(entry => entry.evidenceId === evidence.evidenceId ? evidence : entry),
  );
}

function moveEvidenceIntoGuard(
  handle: ProjectionRootIdentityLock,
  evidence: UnboundProjectionEvidence,
): string {
  const resolution = evidence.resolution!;
  if (resolution.phase === "copying") return finishEvidenceCopy(handle, evidence);
  if (resolution.phase !== "prepared") return resolution.guardPath;
  // A persisted identity whose artifact was later removed (external cleanup of
  // .gsd-projection-* files, #2815) describes an exchange that can only fail on
  // the missing participant, wedging every replay. Reset it so the preparation
  // below re-stages a fresh placeholder. While the phase is still "prepared"
  // and the evidence file still holds the reviewed content, that file is the
  // only content holder, so resetting a placeholder identity cannot lose
  // evidence. The reset must stay off for the one missing-artifact state the
  // engine itself resumes: the Windows rotation renames the guard placeholder
  // into the pivot (leaving the guard path missing while the pivot holds the
  // guard identity) and resumes that triple on the next exchange. A missing
  // artifact holding the other participant's identity, or no surviving
  // placeholder at all, is external cleanup and is reset.
  const evidenceIntact = handle.pathExists(evidence.evidencePath)
    && handle.pathIdentity(evidence.evidencePath) === resolution.currentIdentity;
  const exchangePath = resolveEvidenceResolutionPaths(evidence).exchangePath;
  const pivotIdentity = handle.pathExists(exchangePath)
    ? handle.pathIdentity(exchangePath)
    : null;
  const guardIdentityNow = handle.pathExists(resolution.guardPath)
    ? handle.pathIdentity(resolution.guardPath)
    : null;
  // Captured before the guard reset below rewrites resolution.guardIdentity:
  // the exchange reset's resume check is against the originally journaled
  // guard identity, not the freshly reset one. A null journaled guard
  // identity means a prior crash already persisted the guard reset, so there
  // is no journaled exchange left to resume — the exchange reset must fire.
  const journaledGuardIdentity = resolution.guardIdentity;
  if (process.platform !== "win32" && resolution.exchangeIdentity !== null && journaledGuardIdentity !== null
    && ((evidenceIntact && pivotIdentity === journaledGuardIdentity)
      || (projectedIdentity(handle, evidence.evidencePath) === journaledGuardIdentity
        && pivotIdentity === resolution.currentIdentity))) {
    const identity = rotatedGuardIdentity(
      handle, resolution.guardPath, resolution.exchangeIdentity, evidence.logicalPath, evidence.scope === "tree",
    );
    if (identity !== null && identity !== resolution.exchangeIdentity) {
      resolution.exchangeIdentity = identity;
      persistResolvingEvidence(handle, evidence);
    }
  }
  if (resolution.guardIdentity !== null
    && evidenceIntact
    && guardIdentityNow === null
    && pivotIdentity !== resolution.guardIdentity) {
    resolution.guardIdentity = null;
    persistResolvingEvidence(handle, evidence);
  }
  if (resolution.exchangeIdentity !== null
    && evidenceIntact
    && pivotIdentity === null
    && (journaledGuardIdentity === null || guardIdentityNow !== journaledGuardIdentity)) {
    resolution.exchangeIdentity = null;
    persistResolvingEvidence(handle, evidence);
  }
  restageEvidenceResolutionExchange(handle, evidence);
  let paths = resolveEvidenceResolutionPaths(evidence);
  // The reviewed node has reached the guard. On Windows the last
  // rename can still be pending while the pivot holds the placeholder.
  const sourceIdentity = projectedIdentity(handle, evidence.evidencePath);
  if (guardIdentityNow === resolution.currentIdentity && resolution.guardIdentity !== null
    && (sourceIdentity === resolution.guardIdentity
      || (sourceIdentity === ABSENT_PROJECTION_IDENTITY && pivotIdentity !== resolution.guardIdentity))) {
    if (resolution.exchangeIdentity !== null && (pivotIdentity === resolution.exchangeIdentity || pivotIdentity === null)) {
      removePlaceholder(handle, paths.exchangePath, resolution.exchangeIdentity, evidence.logicalPath, evidence.scope === "tree");
    }
    removePlaceholder(
      handle, evidence.evidencePath, resolution.guardIdentity, evidence.logicalPath, evidence.scope === "tree",
    );
    resolution.exchangeIdentity = null;
    resolution.guardIdentity = resolution.currentIdentity;
    resolution.phase = "guarded";
    persistResolvingEvidence(handle, evidence);
    return resolution.guardPath;
  }
  if (sourceIdentity === ABSENT_PROJECTION_IDENTITY && guardIdentityNow !== resolution.currentIdentity) {
    throw new Error("unbound projection evidence is unavailable");
  }
  if (resolution.guardIdentity === null) {
    if (handle.pathExists(resolution.guardPath)) {
      restageEvidenceResolutionExchange(handle, evidence);
      const restagedPaths = resolveEvidenceResolutionPaths(evidence);
      if (handle.pathExists(resolution.guardPath)) {
        throw new Error("unbound projection evidence guard is not journal-bound");
      }
      paths.exchangePath = restagedPaths.exchangePath;
    }
    resolution.guardIdentity = evidence.scope === "tree"
      ? handle.prepareDirectoryPlaceholder(resolution.guardPath)
      : handle.prepareFileTemporary(resolution.guardPath, Buffer.alloc(0));
    persistResolvingEvidence(handle, evidence);
  }
  if (resolution.exchangeIdentity === null) {
    if (handle.pathExists(paths.exchangePath)) {
      restageEvidenceResolutionExchange(handle, evidence);
      const restagedPaths = resolveEvidenceResolutionPaths(evidence);
      if (handle.pathExists(restagedPaths.exchangePath)) {
        throw new Error("unbound projection exchange guard is not journal-bound");
      }
      paths.exchangePath = restagedPaths.exchangePath;
    }
    resolution.exchangeIdentity = evidence.scope === "tree"
      ? handle.prepareDirectoryPlaceholder(paths.exchangePath)
      : handle.prepareFileTemporary(paths.exchangePath, Buffer.alloc(0));
    persistResolvingEvidence(handle, evidence);
  }
  const exchange = (): void => {
    handle.exchangePaths(
      evidence.evidencePath,
      resolution.guardPath,
      resolution.currentIdentity,
      resolution.guardIdentity!,
      paths.exchangePath,
      resolution.exchangeIdentity!,
    );
  };
  try {
    if (unboundEvidenceExchangeFaultForTest) {
      unboundEvidenceExchangeFaultForTest(exchange);
    } else {
      exchange();
    }
  } catch (error) {
    if (!shouldCopyDeleteOnRenameFailure(error)) {
      restageEvidenceResolutionExchange(handle, evidence);
      throw error;
    }
    if (projectedIdentity(handle, evidence.evidencePath) !== resolution.currentIdentity
      || projectedIdentity(handle, resolution.guardPath) !== resolution.guardIdentity) throw error;
    if (populatedGuard(handle, resolution.guardPath, resolution.guardIdentity)) {
      resolution.guardIdentity = null;
      restageEvidenceResolutionExchange(handle, evidence);
      resolution.guardIdentity = evidence.scope === "tree"
        ? handle.prepareDirectoryPlaceholder(resolution.guardPath)
        : handle.prepareFileTemporary(resolution.guardPath, Buffer.alloc(0));
    }
    resolution.phase = "copying";
    persistResolvingEvidence(handle, evidence);
    return finishEvidenceCopy(handle, evidence);
  }
  resolution.exchangeIdentity = null;
  persistResolvingEvidence(handle, evidence);
  removePlaceholder(
    handle, evidence.evidencePath, resolution.guardIdentity!, evidence.logicalPath, evidence.scope === "tree",
  );
  resolution.guardIdentity = resolution.currentIdentity;
  resolution.phase = "guarded";
  persistResolvingEvidence(handle, evidence);
  return resolution.guardPath;
}

function publishEvidenceDestination(
  handle: ProjectionRootIdentityLock,
  evidence: UnboundProjectionEvidence,
  sourcePath: string,
): void {
  const resolution = evidence.resolution!;
  if (resolution.action === "discard" || resolution.phase === "published") return;
  const destination = resolution.destinationPath!;
  if (evidence.scope === "file") {
    if (!handle.pathExists(destination)) copyEvidence(handle, sourcePath, destination, "file");
  } else {
    const staging = resolution.stagingPath!;
    // A stop between moving a changed copy and recording it must leave
    // enough information to find it again, even when preserving elsewhere.
    if (retainMovedPlaceholder(handle, evidence.logicalPath, resolution.stagingIdentity, evidence.logicalPath)) {
      resolution.stagingIdentity = null;
      persistResolvingEvidence(handle, evidence);
    }
    if (handle.pathExists(staging)) {
      const identity = handle.pathIdentity(staging);
      if (resolution.stagingIdentity === null && handle.pathKind(staging) === "directory"
        && handle.listDirectory(staging).length === 0) {
        resolution.stagingIdentity = identity;
        persistResolvingEvidence(handle, evidence);
      }
      if (identity !== resolution.stagingIdentity) {
        throw new Error("unbound projection evidence staging identity changed");
      }
    } else if (resolution.stagingIdentity !== null && process.platform === "win32" && handle.pathExists(destination)) {
      // The rename landed before the phase update. Recheck the published identity.
      handle.restoreQuarantinedTreeExact(staging, destination, resolution.stagingIdentity, resolution.contentDigest);
      resolution.stagingIdentity = null;
      resolution.phase = "published";
      persistResolvingEvidence(handle, evidence);
      return;
    } else {
      resolution.stagingIdentity = handle.prepareDirectoryPlaceholder(staging);
      persistResolvingEvidence(handle, evidence);
    }
    // Resume an interrupted copy without replacing files already in staging.
    copyEvidence(handle, sourcePath, staging, "tree");
    if (projectionContentDigest(handle, staging, "tree") !== resolution.contentDigest) {
      const evidencePath = placeholderEvidencePath(evidence.logicalPath, resolution.stagingIdentity);
      const evidenceIdentity = handle.quarantineTree(staging, evidencePath);
      recordUnboundProjectionEvidence(handle, {
        evidencePath, evidenceIdentity, kind: "quarantine", logicalPath: evidence.logicalPath, scope: "tree",
      });
      resolution.stagingIdentity = null;
      persistResolvingEvidence(handle, evidence);
      resolution.stagingIdentity = handle.prepareDirectoryPlaceholder(staging);
      persistResolvingEvidence(handle, evidence);
      copyEvidence(handle, sourcePath, staging, "tree");
      if (projectionContentDigest(handle, staging, "tree") !== resolution.contentDigest) {
        throw new Error("unbound projection evidence staging verification failed");
      }
    }
    // A Windows publication preserves identity. Even a matching destination
    // digest alone cannot prove that the rename landed.
    if (process.platform === "win32" || !handle.pathExists(destination)) {
      try {
        handle.restoreQuarantinedTreeExact(
          staging,
          destination,
          resolution.stagingIdentity,
          resolution.contentDigest,
        );
      } catch (error) {
        if (projectionErrorMessage(error)?.includes("folder retained at ")) throw error;
        const destinationPublished = handle.pathExists(destination)
          && projectionContentDigest(handle, destination, "tree") === resolution.contentDigest;
        if (handle.pathExists(destination) && !destinationPublished) {
          throw new Error("unbound projection evidence destination changed during publication");
        }
        if (handle.pathExists(staging)
          && (resolution.stagingIdentity === null
            || handle.pathIdentity(staging) !== resolution.stagingIdentity
            || projectionContentDigest(handle, staging, "tree") !== resolution.contentDigest)) {
          if (destinationPublished) {
            const logicalParent = dirname(evidence.logicalPath).replaceAll("\\", "/");
            const replacementPath = `${logicalParent === "." ? "" : `${logicalParent}/`}.gsd-projection-remove-${randomUUID()}`;
            const replacementIdentity = handle.quarantineTree(staging, replacementPath);
            recordUnboundProjectionEvidence(handle, {
              evidencePath: replacementPath,
              evidenceIdentity: replacementIdentity,
              kind: "quarantine",
              logicalPath: evidence.logicalPath,
              scope: "tree",
            });
            resolution.stagingIdentity = null;
            resolution.phase = "published";
            persistResolvingEvidence(handle, evidence);
          }
        }
        throw error;
      }
    } else if (projectionContentDigest(handle, destination, "tree") !== resolution.contentDigest) {
      throw new Error("unbound projection evidence destination already contains different content");
    } else {
      handle.removeFileViaGuardExact(staging, resolution.stagingIdentity, staging, true, resolution.contentDigest, true);
    }
    resolution.stagingIdentity = null;
  }
  if (!handle.pathExists(destination)
    || projectionContentDigest(handle, destination, evidence.scope) !== resolution.contentDigest) {
    throw new Error("unbound projection evidence destination verification failed");
  }
  resolution.phase = "published";
  persistResolvingEvidence(handle, evidence);
}

// The replay's re-review hand-off (#2856): the entry has already been
// rewritten to `retained` over the current bytes when this is thrown, so the
// recovery loop keeps it and continues, while every other caller fails loud.
const EVIDENCE_RETURNED_TO_REVIEW_MESSAGE
  = "unbound projection evidence target changed under the journaled resolution; returned to retained for re-review";

function isEvidenceReturnedToReviewError(error: unknown): boolean {
  return projectionErrorMessage(error) === EVIDENCE_RETURNED_TO_REVIEW_MESSAGE;
}

// Lock-backed counterpart of preparedArtifactState: same tri-state over the
// projection-root lock's own reads. Unknown node kinds fail closed. For an
// empty artifact the digest of the exact observed content comes back with the
// classification, so a removal can be pinned to the verified-empty state —
// a writer that populates the node afterwards must make an identity- and
// digest-bound removal refuse instead of authorizing the new bytes (#2856).
function preparedArtifactStateUnderLock(
  handle: ProjectionRootIdentityLock,
  artifactPath: string,
): { state: PreparedArtifactState; emptyDigest: string | null } {
  if (!handle.pathExists(artifactPath)) return { state: "absent", emptyDigest: null };
  const kind = handle.pathKind(artifactPath);
  if (kind === "directory") {
    if (handle.listDirectory(artifactPath).length !== 0) {
      return { state: "holds-content", emptyDigest: null };
    }
    // The digest of an empty tree per the projectionContentDigest walk: the
    // root entry frame and no children.
    const hash = createHash("sha256");
    hash.update(`\0directory\0`);
    return { state: "empty", emptyDigest: `sha256:${hash.digest("hex")}` };
  }
  if (kind !== "file") return { state: "holds-content", emptyDigest: null };
  const bytes = handle.readFile(artifactPath);
  if (bytes.byteLength !== 0) return { state: "holds-content", emptyDigest: null };
  const hash = createHash("sha256");
  hash.update(bytes);
  return { state: "empty", emptyDigest: `sha256:${hash.digest("hex")}` };
}

// A journaled "prepared" resolution whose evidence path was legitimately
// rewritten after the attempt (#2856: the readable-index behaviour lets the
// target be written again while the record is in flight) can never complete
// its exchange — the native replay refuses the stale left identity
// deterministically, and the raw error re-wedges every later managed open:
// retention stays reachable, settlement becomes unreachable. The reviewed
// bytes are gone (replaced at the evidence path), so the #2815/#2823 review
// contract applies instead of a permanent refusal: journaled artifacts that
// hold bytes become their own retained records, verified-empty protocol
// placeholders are removed (never one another record still references), and
// the entry returns to `retained` over the CURRENT bytes so the next preview
// offers fresh consent.
// Journaled guard/exchange leftovers of a prepared resolution, settled in
// place: an artifact holding bytes, or one whose identity no longer matches
// the journaled slot, becomes its own reviewed record; the exact journal-bound
// empty placeholder is removed under the digest of the same observation that
// established emptiness (#2856 codex). Null-identity artifacts are not
// journal-bound cleanup eligible here (restageEvidenceResolutionExchange owns
// those). Shared by the drift hand-off and the copy-style preserve, which must
// not leave placeholders behind at the journaled paths — a later replay of the
// published phase would otherwise treat the leftover guard as the move
// protocol's source (#2881 codex).
function reconcilePreparedArtifacts(handle: ProjectionRootIdentityLock, evidence: UnboundProjectionEvidence): void {
  const resolution = evidence.resolution!;
  const paths = resolveEvidenceResolutionPaths(evidence);
  // Paths independently referenced by another evidence record stay for the
  // same reason the #2819 degraded cleanup leaves them: an interrupted
  // restage may have recorded a companion quarantine row for that artifact.
  const otherReferencedPaths = new Set(
    readUnboundProjectionEvidence(handle)
      .filter((entry) => entry.evidenceId !== evidence.evidenceId)
      .map((entry) => entry.evidencePath),
  );
  for (const [artifactPath, artifactIdentity] of [
    [resolution.guardPath, resolution.guardIdentity],
    [paths.exchangePath, resolution.exchangeIdentity],
  ] as const) {
    // A null identity means the protocol never journal-acknowledged the
    // artifact, so it is not journal-bound cleanup eligible either.
    if (artifactIdentity === null) continue;
    const observed = preparedArtifactStateUnderLock(handle, artifactPath);
    if (observed.state === "absent") continue;
    const isTree = handle.pathKind(artifactPath) === "directory";
    const artifactScope = isTree ? "tree" as const : "file" as const;
    // An empty file or tree can itself be the complete reviewed copy.
    if (observed.state === "holds-content" || handle.pathIdentity(artifactPath) !== artifactIdentity
      || (resolution.phase === "copying" && artifactPath === resolution.guardPath && observed.emptyDigest === resolution.contentDigest)) {
      // An artifact holding bytes, or one whose identity no longer matches
      // the journaled slot (an exchange that rotated further than the
      // journal recorded): never removed — it becomes its own reviewed
      // record. An empty rotated occupant has nothing to lose but no
      // journal-bound removal identity either, so retention is the only
      // disposition that cannot refuse or destroy (#2856 codex).
      recordUnboundProjectionEvidence(handle, {
        evidencePath: artifactPath,
        evidenceIdentity: handle.pathIdentity(artifactPath),
        kind: "quarantine",
        logicalPath: evidence.logicalPath,
        scope: artifactScope,
      });
    } else if (!otherReferencedPaths.has(artifactPath)) {
      // The exact journal-bound empty placeholder, removed under the digest
      // of the same observation that established emptiness: a writer that
      // populates the placeholder after this classification makes the
      // identity- and digest-bound removal refuse instead of supplying
      // fresh deletion authorization (#2856 codex).
      if (handle.pathExists(artifactPath)) {
        removePlaceholder(handle, artifactPath, artifactIdentity, evidence.logicalPath, isTree);
      }
    }
  }
}

function returnDriftedResolutionToReview(
  handle: ProjectionRootIdentityLock,
  evidence: UnboundProjectionEvidence,
): never {
  retainMovedPlaceholder(handle, evidence.evidencePath, evidence.resolution!.guardIdentity, evidence.logicalPath);
  reconcilePreparedArtifacts(handle, evidence);
  const entries = readUnboundProjectionEvidence(handle);
  const currentIdentity = handle.pathIdentity(evidence.evidencePath);
  writeUnboundProjectionEvidence(
    handle,
    entries.map((entry) => entry.evidenceId === evidence.evidenceId
      ? {
          evidenceId: entry.evidenceId,
          evidencePath: entry.evidencePath,
          evidenceIdentity: currentIdentity,
          contentDigest: projectionContentDigest(handle, entry.evidencePath, entry.scope),
          kind: entry.kind,
          logicalPath: entry.logicalPath,
          scope: entry.scope,
          transition: "retained" as const,
        }
      : entry),
  );
  throw new Error(EVIDENCE_RETURNED_TO_REVIEW_MESSAGE);
}

function applyEvidenceResolution(
  handle: ProjectionRootIdentityLock,
  evidence: UnboundProjectionEvidence,
): void {
  const resolution = evidence.resolution!;
  if (resolution.exchangePath !== null) {
    retainMovedPlaceholder(handle, resolution.exchangePath, resolution.exchangeIdentity, evidence.logicalPath);
  }
  if (evidence.origin === "native-control") {
    markNativeEvidenceDescriptorResolving(handle, evidence.evidencePath);
  }
  if ((resolution.phase === "published" || resolution.phase === "deleting")
    && !handle.pathExists(resolution.guardPath)) {
    if (resolution.destinationPath !== null
      && (!handle.pathExists(resolution.destinationPath)
        || projectionContentDigest(handle, resolution.destinationPath, evidence.scope) !== resolution.contentDigest)) {
      throw new Error("unbound projection evidence completed destination changed");
    }
    // A plain-fs deleting marker (#2815) removes the source directly instead
    // of through a guard path, so its crash window reaches this replay with
    // the source still present. Finish that removal under the lock, bound to
    // the reviewed bytes: the digest is the format-free invariant (a degraded
    // marker pins the plain-fs identity format, which differs from the
    // native's on Windows), and removeFileViaGuardExact re-verifies identity
    // and digest inside the guard at removal time. A canonical restore's
    // destination is the evidence path itself — those reviewed bytes stay,
    // and a canonical preserve keeps them in place too (#2881): its
    // destination copy is already verified above.
    if (resolution.destinationPath !== evidence.evidencePath
      && !preservesEvidenceSource(evidence, resolution.action)
      && handle.pathExists(evidence.evidencePath)
      && projectionContentDigest(handle, evidence.evidencePath, evidence.scope) === resolution.contentDigest) {
      handle.removeFileViaGuardExact(
        evidence.evidencePath,
        handle.pathIdentity(evidence.evidencePath),
        evidence.evidencePath,
        evidence.scope === "tree",
        resolution.contentDigest,
      );
    }
    return;
  }
  // Canonical preserve keeps the live projection in place (#2881): the move
  // protocol below consumes the evidence path, and for a canonical row that
  // path is the projection itself. While a prepared resolution's reviewed
  // bytes still sit at the evidence path (identity and digest both verified),
  // publish a digest-verified copy at the preserved-evidence destination and
  // let the record retire without any source mutation. A pre-fix attempt's
  // leftover guard/exchange placeholders are reconciled first so nothing
  // stays behind at the journaled paths — a replay of the published phase
  // with a leftover guard at resolution.guardPath would bypass the
  // completed-destination gate and treat that guard as the move protocol's
  // source. States the move protocol already advanced past fall through to
  // their existing gates: a missing or rotated source means the exchange
  // holds the bytes, and the plain-fs deleting marker above already finished
  // under the reviewed consent.
  if (resolution.phase === "prepared"
    && preservesEvidenceSource(evidence, resolution.action)
    && handle.pathExists(evidence.evidencePath)
    && handle.pathIdentity(evidence.evidencePath) === resolution.currentIdentity
    && projectionContentDigest(handle, evidence.evidencePath, evidence.scope) === resolution.contentDigest) {
    restageEvidenceResolutionExchange(handle, evidence);
    reconcilePreparedArtifacts(handle, evidence);
    // Artifacts reconciliation had to retain (another record references them,
    // or they hold bytes) must not stay at the journaled paths: the published
    // record must replay against an absent guard, or its completed-destination
    // gate would treat the retained artifact as the move protocol's source
    // (#2881 codex). Fresh randomized paths are the same detachment restage
    // uses for null-identity leftovers.
    const detachedPaths = resolveEvidenceResolutionPaths(evidence);
    const evidenceParent = dirname(evidence.evidencePath).replaceAll("\\", "/");
    const prefix = evidenceParent === "." ? "" : `${evidenceParent}/`;
    let detached = false;
    if (handle.pathExists(resolution.guardPath)) {
      resolution.guardPath = `${prefix}.gsd-projection-remove-${randomUUID()}`;
      resolution.guardIdentity = null;
      detached = true;
    }
    if (handle.pathExists(detachedPaths.exchangePath)) {
      resolution.exchangePath = `${prefix}.gsd-projection-exchange-${randomUUID()}`;
      resolution.exchangeIdentity = null;
      detached = true;
    }
    if (detached) persistResolvingEvidence(handle, evidence);
    publishEvidenceDestination(handle, evidence, evidence.evidencePath);
    if (projectionContentDigest(handle, resolution.destinationPath!, evidence.scope) !== resolution.contentDigest) {
      throw new Error("unbound projection evidence destination verification failed");
    }
    return;
  }
  // Left-drift replay gate (#2856): the evidence path holds other content
  // under a new identity, so the journaled exchange can only refuse. The one
  // drift the exchange replay still owns is the rotation-completed signature
  // (the evidence path holding the journaled guard identity), which stays
  // resumable below. Native-control records replay through the engine's own
  // descriptor protocol and are not converted here.
  if (resolution.phase === "prepared"
    && evidence.origin !== "native-control"
    && handle.pathExists(evidence.evidencePath)
    && handle.pathIdentity(evidence.evidencePath) !== resolution.currentIdentity
    && handle.pathIdentity(evidence.evidencePath) !== resolution.guardIdentity) {
    returnDriftedResolutionToReview(handle, evidence);
  }
  // Content drift under a matching identity (an in-place edit between the
  // review and a replayed canonical preserve) must not fall through to the
  // move protocol: it would consume the projection and re-file the edited
  // bytes as quarantine evidence at a guard path. The unconsumed source goes
  // back to review over the current bytes instead (#2881 codex).
  if (resolution.phase === "prepared"
    && preservesEvidenceSource(evidence, resolution.action)
    && handle.pathExists(evidence.evidencePath)
    && handle.pathIdentity(evidence.evidencePath) === resolution.currentIdentity
    && projectionContentDigest(handle, evidence.evidencePath, evidence.scope) !== resolution.contentDigest) {
    returnDriftedResolutionToReview(handle, evidence);
  }
  const source = moveEvidenceIntoGuard(handle, evidence);
  unboundEvidenceGuardFaultForTest?.();
  const identityMatches = handle.pathIdentity(source) === resolution.currentIdentity
    || resolution.resolvedViaCopyFallback === true;
  if (resolution.phase !== "deleting" && (!identityMatches
    || projectionContentDigest(handle, source, evidence.scope) !== resolution.contentDigest)) {
    const changed: UnboundProjectionEvidence = {
      evidenceId: evidenceId(source, "quarantine", evidence.logicalPath, evidence.scope),
      evidencePath: source,
      evidenceIdentity: handle.pathIdentity(source),
      contentDigest: projectionContentDigest(handle, source, evidence.scope),
      kind: "quarantine",
      logicalPath: evidence.logicalPath,
      scope: evidence.scope,
      transition: "retained",
    };
    const entries = readUnboundProjectionEvidence(handle);
    writeUnboundProjectionEvidence(
      handle,
      entries.map(entry => entry.evidenceId === evidence.evidenceId ? changed : entry),
    );
    throw new Error("unbound projection evidence changed inside its private guard");
  }
  if (resolution.phase !== "deleting") publishEvidenceDestination(handle, evidence, source);
  if (resolution.phase !== "published" && resolution.phase !== "deleting") {
    resolution.phase = "published";
    persistResolvingEvidence(handle, evidence);
  }
  unboundEvidenceRemovalFaultForTest?.();
  resolution.phase = "deleting";
  persistResolvingEvidence(handle, evidence);
  const removalIdentity = resolution.resolvedViaCopyFallback && resolution.guardIdentity
    ? resolution.guardIdentity
    : resolution.currentIdentity;
  try {
    handle.removeFileViaGuardExact(
      source,
      removalIdentity,
      source,
      evidence.scope === "tree",
      resolution.contentDigest,
      true,
    );
  } catch (error) {
    if (!isUnexpectedOccupantError(error) || !handle.pathExists(source)) throw error;
    const pending: PersistedUnboundProjectionEvidence = {
      evidenceId: evidenceId(source, "quarantine", evidence.logicalPath, "tree"),
      evidencePath: source,
      evidenceIdentity: handle.pathIdentity(source),
      contentDigest: projectionContentDigest(handle, source, "tree"),
      kind: "quarantine",
      logicalPath: evidence.logicalPath,
      scope: "tree",
      transition: "retained",
      nativeDeletionAckPending: true,
    };
    const entries = readUnboundProjectionEvidence(handle);
    writeUnboundProjectionEvidence(
      handle,
      entries.map(entry => entry.evidenceId === evidence.evidenceId ? pending : entry),
    );
    readUnboundProjectionEvidence(handle);
    throw error;
  }
}

function recoverEvidenceResolutions(handle: ProjectionRootIdentityLock): void {
  const entries = readUnboundProjectionEvidence(handle);
  let changed = false;
  const converged = new Set<string>();
  for (const evidence of entries) {
    if (evidence.transition === "retained") {
      continue;
    }
    try {
      applyEvidenceResolution(handle, evidence);
      converged.add(evidence.evidenceId);
      changed = true;
    } catch (error) {
      // The replay returned the record to `retained` over the current bytes
      // (#2856) and may have retained records for artifacts that held the
      // moved bytes: the final write below folds the persisted index back in
      // (companion records included), and the assessment continues — the
      // record settles through normal review.
      if (!isEvidenceReturnedToReviewError(error)) throw error;
      changed = true;
    }
  }
  if (changed) {
    // Write the CURRENT index minus the converged records: companion evidence
    // rows a replayed resolution created along the way (restaged or
    // reconciled artifacts) must survive the pass instead of being clobbered
    // by the loop's stale snapshot (#2881 codex).
    writeUnboundProjectionEvidence(
      handle,
      readUnboundProjectionEvidence(handle).filter((entry) => !converged.has(entry.evidenceId)),
    );
    for (const evidence of entries) {
      if (evidence.transition === "resolving" && evidence.origin === "native-control") {
        removeNativeEvidenceDescriptor(handle, evidence.evidencePath);
      }
    }
  }
}

// Lock-free counterpart of the resolution preview; see
// loadUnboundProjectionEvidenceLockFree.
export function previewUnboundProjectionEvidenceResolutionLockFree(
  targetRoot: string,
  evidenceId: string,
  action: UnboundProjectionEvidenceResolutionAction = "discard",
): UnboundProjectionEvidenceResolutionPreview {
  return withProjectionMutationSync(historyPath(targetRoot), () => {
    const evidence = findEvidence(readFallbackUnboundProjectionEvidence(targetRoot), evidenceId);
    if (!evidence) throw new Error("unbound projection evidence is unavailable");
    const path = fallbackProjectionPath(targetRoot, evidence.evidencePath);
    if (!existsSync(path)) throw new Error("unbound projection evidence is unavailable");
    const currentIdentity = fallbackProjectionIdentity(path);
    const contentDigest = fallbackProjectionContentDigest(path, evidence.scope);
    const destinationPath = evidenceDestination(evidence, action);
    return {
      ...evidence,
      currentIdentity,
      contentDigest,
      destinationPath,
      consent: evidenceConsent(evidence, action, currentIdentity, contentDigest, destinationPath),
    };
  });
}

export function previewUnboundProjectionEvidenceResolution(
  targetRoot: string,
  evidenceId: string,
  action: UnboundProjectionEvidenceResolutionAction = "discard",
): UnboundProjectionEvidenceResolutionPreview {
  if (!isProjectionRootIdentityLockAvailable()) {
    return previewUnboundProjectionEvidenceResolutionLockFree(targetRoot, evidenceId, action);
  }
  return withProjectionDegradation(
    () => withProjectionMutationSync(historyPath(targetRoot), () => withManagedProjectionRoot(targetRoot, handle => {
      recoverManagedProjectionMutations(targetRoot, handle);
      recoverEvidenceResolutions(handle);
      const evidence = findEvidence(readUnboundProjectionEvidence(handle), evidenceId);
      if (!evidence || !handle.pathExists(evidence.evidencePath)) {
        throw new Error("unbound projection evidence is unavailable");
      }
      const currentIdentity = handle.pathIdentity(evidence.evidencePath);
      const contentDigest = projectionContentDigest(handle, evidence.evidencePath, evidence.scope);
      const destinationPath = evidenceDestination(evidence, action);
      return {
        ...evidence,
        contentDigest,
        currentIdentity,
        destinationPath,
        consent: evidenceConsent(evidence, action, currentIdentity, contentDigest, destinationPath),
      };
    })),
    () => previewUnboundProjectionEvidenceResolutionLockFree(targetRoot, evidenceId, action),
  );
}

// Stale native-control descriptors left behind by a degraded resolution would
// wedge the native reader once the lock recovers (a retained descriptor whose
// evidence is gone fails the read), so descriptors referencing the resolved
// evidence path are removed before any mutation — a failure here leaves the
// store untouched and retryable. Matched by parsed content, never by name.
// Absence and malformed JSON are tolerated (the native reader polices those);
// any other read error is surfaced instead of silently skipping a descriptor.
function removePlainFsNativeEvidenceDescriptors(targetRoot: string, evidencePath: string): void {
  const root = join(gsdProjectionRoot(targetRoot), NATIVE_EVIDENCE_LOGICAL_ROOT);
  let names: string[];
  try {
    names = readdirSync(root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return; // absent descriptor root: nothing to clean
  }
  for (const name of names.sort()) {
    if (!/^[0-9a-f-]{36}\.json$/u.test(name)) continue;
    const descriptorPath = join(root, name);
    let raw: string;
    try {
      raw = readFileSync(descriptorPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue; // raced removal
      throw error;
    }
    let descriptor: { evidencePath?: unknown };
    try {
      descriptor = JSON.parse(raw) as { evidencePath?: unknown };
    } catch (error) {
      if (error instanceof SyntaxError) continue; // malformed: policed by the native reader
      throw error;
    }
    if (descriptor?.evidencePath !== evidencePath) continue;
    parseNativeEvidenceDescriptor(name, descriptor);
    unlinkSync(descriptorPath);
  }
}

// Publishes a digest-verified copy of the reviewed evidence bytes: same-volume
// temporary + hard link so a destination can only ever be created, never
// replaced — a racing file that appears between the existence check and the
// link makes the resolution refuse instead of overwriting unreviewed bytes.
function publishVerifiedPlainFsCopy(
  sourcePath: string,
  destinationPath: string,
  contentDigest: string,
): void {
  mkdirSync(dirname(destinationPath), { recursive: true });
  if (existsSync(destinationPath)) {
    if (fallbackProjectionContentDigest(destinationPath, "file") !== contentDigest) {
      throw new Error("unbound projection evidence destination already contains different content");
    }
    return;
  }
  const temporary = join(dirname(destinationPath), `.gsd-projection-tmp-${randomUUID()}`);
  try {
    writeFileSync(temporary, readFileSync(sourcePath), { flag: "wx" });
    try {
      linkSync(temporary, destinationPath);
    } catch (error) {
      if (!existsSync(destinationPath)) throw error;
      // Lost a creation race: only exactly-reviewed content may stand.
      if (fallbackProjectionContentDigest(destinationPath, "file") !== contentDigest) {
        throw new Error("unbound projection evidence destination already contains different content");
      }
    }
  } finally {
    try { unlinkSync(temporary); } catch {}
  }
  if (fallbackProjectionContentDigest(destinationPath, "file") !== contentDigest) {
    throw new Error("unbound projection evidence destination verification failed");
  }
}

// Latch-degraded / addon-absent resolution (#2815): the native resolution
// protocol is reproduced with plain fs primitives and the same review contract.
// The consent pins the reviewed identity and content digest, the reviewed bytes
// are re-verified immediately before every mutation, and destinations are
// digest-verified before the reviewed source is removed — resolution stops
// requiring the native lock without losing a byte of evidence review. What
// plain fs cannot reproduce is the native identity guard on the final unlink:
// between the last verification and the removal there is an irreducible window
// no pathname check can close (the same accepted degraded-mode limit the
// #2489 latch already applies to writes). Tree scope keeps its existing
// restriction (empty-tree discard): plain fs has no guarded non-empty tree
// exchange.
function resolveUnboundProjectionEvidencePlainFs(
  targetRoot: string,
  evidenceId: string,
  action: UnboundProjectionEvidenceResolutionAction,
  consent: string,
): void {
  withProjectionMutationSync(historyPath(targetRoot), () => {
    const entries = readFallbackUnboundProjectionEvidence(targetRoot);
    const evidence = findEvidence(entries, evidenceId);
    if (!evidence) throw new Error("unbound projection evidence is unavailable");
    const path = fallbackProjectionPath(targetRoot, evidence.evidencePath);
    // A record whose deletion phase was already persisted replays to
    // completion exactly as the native replay does: the persisted resolution
    // is the standing consent. A live guard artifact means the native
    // protocol, not plain fs, holds the content — that state needs the lock.
    // The published destination (when the action has one) must hold the
    // reviewed bytes, and the source is only removed when it is still exactly
    // the reviewed evidence; a canonical restore (destination === evidence
    // path) keeps the reviewed bytes in place instead of removing them.
    if (evidence.resolution?.phase === "deleting") {
      if (existsSync(fallbackProjectionPath(targetRoot, evidence.resolution.guardPath))) {
        throw new Error("native projection root identity locking is required to finish this in-flight evidence resolution");
      }
      if (evidence.resolution.destinationPath !== null) {
        const destination = fallbackProjectionPath(targetRoot, evidence.resolution.destinationPath);
        if (!existsSync(destination)
          || fallbackProjectionContentDigest(destination, "file") !== evidence.resolution.contentDigest) {
          throw new Error("unbound projection evidence completed destination changed");
        }
      }
      if (existsSync(path) && evidence.resolution.destinationPath !== evidence.evidencePath
        && !preservesEvidenceSource(evidence, evidence.resolution.action)) {
        if (fallbackProjectionIdentity(path) !== evidence.resolution.currentIdentity
          || fallbackProjectionContentDigest(path, evidence.scope) !== evidence.resolution.contentDigest) {
          throw new Error("unbound projection evidence changed after review");
        }
        if (evidence.scope === "file") unlinkSync(path);
        else rmdirSync(path);
      }
      writeFallbackUnboundProjectionEvidence(
        targetRoot,
        entries.filter((entry) => entry.evidenceId !== evidence.evidenceId),
      );
      return;
    }
    // A record mid-native-protocol (a crashed resolution) may hold its content
    // in a guard/exchange artifact rather than at the evidence path (the
    // exchange window): resolving against the evidence path there would review
    // a placeholder while the real bytes go untracked. Native replay
    // normalizes those records; degraded resolution is only safe once no
    // prepared artifact can hold content and the evidence file is the content
    // holder. An artifact that is absent or still an empty placeholder marks
    // the attempt as abandoned (#2819): on a host whose native layer fails
    // deterministically, every post-cooldown native attempt re-prepares fresh
    // placeholders before failing, so a presence-only check would refuse the
    // record forever and keep the convergence path unreachable. An abandoned
    // record is finished in place under the consent/verification gates below;
    // an artifact that holds bytes still requires the lock.
    const stalePreparedArtifacts: string[] = [];
    if (evidence.resolution !== undefined) {
      const prepared = evidence.resolution;
      const guardArtifact = fallbackProjectionPath(targetRoot, prepared.guardPath);
      const exchangeArtifact = prepared.exchangePath === null
        ? null
        : fallbackProjectionPath(targetRoot, resolveEvidenceResolutionPaths(evidence).exchangePath);
      // One classification drives both admission and cleanup selection: an
      // artifact observed holding content refuses the resolution outright —
      // retiring the journal over unreviewed bytes is never acceptable.
      const guardState = preparedArtifactState(guardArtifact);
      const exchangeState = exchangeArtifact === null
        ? "absent"
        : preparedArtifactState(exchangeArtifact);
      const inFlight = prepared.phase !== "prepared"
        || (prepared.guardIdentity !== null && guardState === "holds-content")
        || (prepared.exchangeIdentity !== null && exchangeState === "holds-content");
      if (inFlight) {
        throw new Error("native projection root identity locking is required to finish this in-flight evidence resolution");
      }
      // Only journal-bound placeholders (the resolution carries their identity)
      // are cleanup-eligible: a null identity means the protocol never
      // journal-acknowledged the artifact, and an interrupted restage may have
      // recorded a companion quarantine record for that same path — removing
      // it here would orphan that record. Paths independently referenced by
      // another evidence record stay for the same reason.
      const otherReferencedPaths = new Set(
        entries.filter((entry) => entry.evidenceId !== evidence.evidenceId)
          .map((entry) => fallbackProjectionPath(targetRoot, entry.evidencePath)),
      );
      for (const [identity, artifact, state] of [
        [prepared.guardIdentity, guardArtifact, guardState],
        [prepared.exchangeIdentity, exchangeArtifact, exchangeState],
      ] as const) {
        if (identity !== null && artifact !== null && state === "empty"
          && !otherReferencedPaths.has(artifact)) {
          stalePreparedArtifacts.push(artifact);
        }
      }
    }
    if (!existsSync(path)) throw new Error("unbound projection evidence is unavailable");
    const currentIdentity = fallbackProjectionIdentity(path);
    const contentDigest = fallbackProjectionContentDigest(path, evidence.scope);
    const destinationPath = evidenceDestination(evidence, action);
    if (consent !== evidenceConsent(evidence, action, currentIdentity, contentDigest, destinationPath)) {
      throw new Error("unbound projection evidence consent does not match the reviewed content");
    }
    if (evidence.scope !== "file"
      && (action !== "discard" || readdirSync(path).length !== 0)) {
      throw new Error(action === "discard"
        ? "native projection root identity locking is required to discard non-empty evidence"
        : "native projection root identity locking is required to preserve or restore evidence");
    }
    if (currentIdentity !== fallbackProjectionIdentity(path)
      || contentDigest !== fallbackProjectionContentDigest(path, evidence.scope)) {
      throw new Error("unbound projection evidence changed after review");
    }
    // The abandoned attempt's placeholders were verified empty before the
    // consent gates ran; remove them so the in-place re-prepare starts clean
    // instead of leaving stray protocol artifacts beside the fresh
    // deleting-marker paths. Recheck immediately before removal: an artifact
    // that gained bytes since the gate classified it may hold content now, so
    // the resolution refuses instead of deleting unreviewed bytes (a write
    // landing between this recheck and the removal stays inside the documented
    // degraded-mode pathname-race limit; an artifact that raced away needs no
    // removal).
    for (const stale of stalePreparedArtifacts) {
      if (preparedArtifactState(stale) !== "empty") {
        throw new Error("native projection root identity locking is required to finish this in-flight evidence resolution");
      }
      try {
        if (lstatSync(stale).isDirectory()) rmdirSync(stale);
        else unlinkSync(stale);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    removePlainFsNativeEvidenceDescriptors(targetRoot, evidence.evidencePath);
    const destination = destinationPath === null
      ? null
      : fallbackProjectionPath(targetRoot, destinationPath);
    // Restore of a canonical record targets the evidence path itself: the
    // reviewed bytes are already in place, so nothing is published or removed.
    if (destination !== null && destination !== path) {
      publishVerifiedPlainFsCopy(path, destination, contentDigest);
    }
    // Persist the deletion phase before mutating so a crash here leaves a
    // replayable record (the deleting branch above, and the native replay,
    // both complete it) instead of a record whose evidence already vanished.
    // The marker carries the default protocol paths and the fresh identity and
    // digest so the native reader accepts and completes it after recovery.
    const markerPaths = evidenceResolutionPaths(evidence.evidenceId, evidence.evidencePath, destinationPath);
    const deleting: UnboundProjectionEvidence = {
      ...evidence,
      evidenceIdentity: currentIdentity,
      contentDigest,
      transition: "resolving",
      resolution: {
        action,
        currentIdentity,
        contentDigest,
        destinationPath,
        guardPath: markerPaths.guardPath,
        guardIdentity: null,
        stagingPath: markerPaths.stagingPath,
        stagingIdentity: null,
        exchangePath: markerPaths.exchangePath,
        exchangeIdentity: null,
        phase: "deleting",
      },
    };
    writeFallbackUnboundProjectionEvidence(
      targetRoot,
      entries.map((entry) => entry.evidenceId === evidence.evidenceId ? deleting : entry),
    );
    // Canonical preserve keeps the live projection in place (#2881): the copy
    // above is the retention; the reviewed source is never consumed. Its
    // final verification still runs below so the record only retires while
    // the projection holds exactly the reviewed bytes.
    if (destination !== path && !preservesEvidenceSource(evidence, action)) {
      if (fallbackProjectionIdentity(path) !== currentIdentity
        || fallbackProjectionContentDigest(path, evidence.scope) !== contentDigest) {
        throw new Error("unbound projection evidence changed after review");
      }
      if (evidence.scope === "file") unlinkSync(path);
      else rmdirSync(path);
    } else if (fallbackProjectionContentDigest(path, evidence.scope) !== contentDigest) {
      // Canonical restore and canonical preserve: the reviewed bytes stay in
      // place, so verify them one last time before the record that protects
      // them is retired.
      throw new Error("unbound projection evidence changed after review");
    }
    writeFallbackUnboundProjectionEvidence(
      targetRoot,
      entries.filter((entry) => entry.evidenceId !== evidence.evidenceId),
    );
  });
}

export function resolveUnboundProjectionEvidence(
  targetRoot: string,
  evidenceId: string,
  action: UnboundProjectionEvidenceResolutionAction,
  consent: string,
): void {
  if (!isProjectionRootIdentityLockAvailable()) {
    resolveUnboundProjectionEvidencePlainFs(targetRoot, evidenceId, action, consent);
    return;
  }
  withProjectionDegradation(
    () => withProjectionMutationSync(historyPath(targetRoot), () => withManagedProjectionRoot(targetRoot, handle => {
      recoverManagedProjectionMutations(targetRoot, handle);
      recoverEvidenceResolutions(handle);
      const entries = readUnboundProjectionEvidence(handle);
      const evidence = findEvidence(entries, evidenceId);
      if (!evidence || !handle.pathExists(evidence.evidencePath)) {
        throw new Error("unbound projection evidence is unavailable");
      }
      const currentIdentity = handle.pathIdentity(evidence.evidencePath);
      const contentDigest = projectionContentDigest(handle, evidence.evidencePath, evidence.scope);
      const destinationPath = evidenceDestination(evidence, action);
      const { guardPath, stagingPath, exchangePath } = evidenceResolutionPaths(
        evidence.evidenceId,
        evidence.evidencePath,
        destinationPath,
      );
      if (consent !== evidenceConsent(evidence, action, currentIdentity, contentDigest, destinationPath)) {
        throw new Error("unbound projection evidence consent does not match the reviewed content");
      }
      const resolving: UnboundProjectionEvidence = {
        ...evidence,
        evidenceIdentity: currentIdentity,
        contentDigest,
        transition: "resolving",
        resolution: {
          action,
          currentIdentity,
          contentDigest,
          destinationPath,
          guardPath,
          stagingPath,
          exchangePath,
          guardIdentity: null,
          stagingIdentity: null,
          exchangeIdentity: null,
          phase: "prepared",
        },
      };
      writeUnboundProjectionEvidence(handle, entries.map(entry => entry.evidenceId === evidence.evidenceId ? resolving : entry));
      applyEvidenceResolution(handle, resolving);
      unboundEvidenceResolutionFaultForTest?.();
      writeUnboundProjectionEvidence(
        handle,
        readUnboundProjectionEvidence(handle).filter(entry => entry.evidenceId !== evidence.evidenceId),
      );
      if (evidence.origin === "native-control") removeNativeEvidenceDescriptor(handle, evidence.evidencePath);
    })),
    // Degraded on exhaustion (#2355 / #2883 family): the doctor lists the
    // resolution commands with a lock-free consent whose identity format is
    // Node's `{dev}:{ino}`, and the plain-fs resolver re-validates that consent
    // against the on-disk evidence before acting. So the caller's consent is
    // passed straight through, exactly as the lock-absent branch does: a
    // reviewed consent settles the row, an unreviewed one stays fail-closed.
    // A native resolve that failed mid-protocol leaves a `prepared` marker with
    // null identities or a `deleting` marker on disk; the plain-fs reader treats
    // both as an abandoned attempt (#2819) and finishes the record in place.
    () => resolveUnboundProjectionEvidencePlainFs(targetRoot, evidenceId, action, consent),
  );
}

export function recordManagedProjectionPath(targetRoot: string, filePath: string): void {
  const logicalPath = logicalProjectionPath(targetRoot, filePath);
  const path = historyPath(targetRoot);
  withProjectionDegradation(
    () => withProjectionMutationSync(path, () => {
      withManagedProjectionRoot(targetRoot, (handle) => {
        recoverManagedProjectionMutations(targetRoot, handle);
        recordManagedProjectionLogicalPath(handle, logicalPath);
      });
    }),
    () => appendFallbackManagedProjectionPath(targetRoot, logicalPath),
  );
}

function managedProjectionTarget(filePath: string): { targetRoot: string; logicalPath: string } | null {
  let current = dirname(resolve(filePath));
  while (current !== dirname(current)) {
    if (basename(current).toLocaleLowerCase("en-US") === ".gsd") {
      if (!existsSync(join(current, "gsd.db"))) return null;
      const targetRoot = dirname(current);
      const logicalPath = logicalProjectionPath(targetRoot, filePath);
      return classifyGsdLogicalPath(logicalPath) === "managed"
        ? { targetRoot, logicalPath }
        : null;
    }
    current = dirname(current);
  }
  return null;
}

export function beginManagedProjectionMutation(
  filePath: string,
  operation: "write" | "remove" | "remove-tree",
  content: string | null,
  encoding: BufferEncoding | null,
): ManagedProjectionMutation | null {
  const target = managedProjectionTarget(filePath);
  if (target === null) return null;
  if (!isProjectionRootIdentityLockAvailable()) {
    requireEmptyJournal(target.targetRoot);
    if (operation === "write") {
      recordFallbackProjectionObstruction(target.targetRoot, target.logicalPath);
    }
    return null;
  }
  const root = journalRoot(target.targetRoot);
  const handle = openManagedProjectionRoot(target.targetRoot);
  try {
    recoverManagedProjectionMutations(target.targetRoot, handle);
    recoverEvidenceResolutions(handle);
    const conflict = readUnboundProjectionEvidence(handle)
      .find((entry) => evidenceConflictsWithPath(entry, target.logicalPath));
    if (conflict) {
      throw new Error(
        `managed projection target has unresolved recovery evidence: ${conflict.logicalPath} at ${conflict.evidencePath}; review it with /gsd doctor`,
      );
    }
    // Obstruction gate: a write/remove target occupied by the wrong node kind
    // (e.g. a real directory where a file must land) must fail before the
    // mutation is journaled. Journaling it instead records the obstruction's
    // identity as the reviewed target identity; the apply then exchanges the
    // foreign node into the replacement/quarantine slot and wedges on the
    // kind-bound placeholder removal, poisoning every later projection
    // operation with "identity changed" even after the obstruction is
    // cleared. Failing here keeps the obstruction recoverable: nothing is
    // journaled, so a retry after the obstruction is cleared converges.
    if (handle.pathExists(target.logicalPath)) {
      const occupantKind = handle.pathKind(target.logicalPath);
      const requiredKind = operation === "remove-tree" ? "directory" : "file";
      if (occupantKind !== requiredKind) {
        throw new Error(
          `managed projection ${operation} target is obstructed by a ${occupantKind}: ${target.logicalPath}`,
        );
      }
    }
    const name = `${randomUUID()}.json`;
    const journalPath = join(root, name);
    const targetDirectory = target.logicalPath.split("/").slice(0, -1).join("/");
    const temporaryPath = operation === "write"
      ? `${targetDirectory.length === 0 ? "" : `${targetDirectory}/`}.gsd-projection-tmp-${randomUUID()}`
      : null;
    const quarantinePath = operation === "remove-tree" || operation === "remove"
      ? `${targetDirectory.length === 0 ? "" : `${targetDirectory}/`}.gsd-projection-remove-${randomUUID()}`
      : null;
    const reviewedIdentity = handle.pathExists(target.logicalPath)
      ? handle.pathIdentity(target.logicalPath)
      : "-";
    const mutation: ManagedProjectionMutation = {
      ...target,
      journalPath,
      operation,
      legacyCleanup: false,
      content,
      encoding,
      temporaryPath,
      temporaryIdentity: null,
      replacementPath: temporaryPath === null ? null : `${temporaryPath}.replaced`,
      replacementIdentity: operation === "write" ? reviewedIdentity : null,
      quarantinePath,
      quarantineIdentity: operation === "write" ? null : reviewedIdentity,
      originalDigest: reviewedIdentity === "-" ? null
        : projectionContentDigest(handle, target.logicalPath, operation === "remove-tree" ? "tree" : "file"),
      placeholderIdentity: null,
      exchangeGuardPath: `${targetDirectory.length === 0 ? "" : `${targetDirectory}/`}.gsd-projection-exchange-${basename(name, ".json")}`,
      exchangeGuardIdentity: null,
      exchangeState: null,
      replayFailureCount: null,
      handle,
    };
    persistMutation(handle, mutation);
    return mutation;
  } catch (error) {
    handle.close();
    throw error;
  }
}

export function applyManagedProjectionMutation(mutation: ManagedProjectionMutation | null): boolean {
  if (mutation === null) return false;
  if (mutation.operation === "write") {
    applyWriteMutation(mutation.handle, mutation);
    managedProjectionApplyFaultForTest?.();
  } else applyRemoveMutation(mutation.handle, mutation);
  return true;
}

export function commitManagedProjectionMutation(mutation: ManagedProjectionMutation | null): void {
  if (mutation === null) return;
  try {
    finishMutation(mutation.handle, mutation);
  } finally {
    mutation.handle.close();
  }
}

export function retainManagedProjectionMutation(mutation: ManagedProjectionMutation | null): void {
  mutation?.handle.close();
}

export function abortManagedProjectionMutation(mutation: ManagedProjectionMutation | null): void {
  if (mutation === null) return;
  try {
    const path = `${JOURNAL_LOGICAL_ROOT}/${basename(mutation.journalPath)}`;
    if (mutation.handle.pathExists(path)) mutation.handle.removeFile(path);
  } finally {
    mutation.handle.close();
  }
}

export function recordManagedProjectionFile(filePath: string): void {
  if (!isProjectionRootIdentityLockAvailable()) return;
  const target = managedProjectionTarget(filePath);
  if (target !== null) recordManagedProjectionPath(target.targetRoot, filePath);
}

type InitialProjectionRootHandle = Pick<ProjectionRootIdentityLock, "createDirectory" | "close">;

function openInitialProjectionRoot(projectionRoot: string): ProjectionRootIdentityLock {
  const projectionStat = lstatSync(projectionRoot, { bigint: true });
  if (!projectionStat.isDirectory() || projectionStat.isSymbolicLink()) {
    throw new Error("managed projection root is not identity-stable");
  }
  return acquireProjectionRootIdentityLock(
    realpathSync(projectionRoot),
    projectionStat.dev.toString(),
    projectionStat.ino.toString(),
    waitForProjectionRoot,
  );
}

function createInitialProjectionDirectory(
  directoryPath: string,
  nativeLockAvailable: () => boolean = isProjectionRootIdentityLockAvailable,
  openProjectionRoot?: (projectionRoot: string) => InitialProjectionRootHandle,
): boolean {
  let projectionRoot = resolve(directoryPath);
  while (projectionRoot !== dirname(projectionRoot)
    && basename(projectionRoot).toLocaleLowerCase("en-US") !== ".gsd") {
    projectionRoot = dirname(projectionRoot);
  }
  if (basename(projectionRoot).toLocaleLowerCase("en-US") !== ".gsd") return false;
  const targetRoot = dirname(projectionRoot);
  if (!nativeLockAvailable()) {
    // Validate the project root before mkdir-ing under it, mirroring the
    // native lock's identity-stable, non-symlink root guard. A missing root
    // is not an error here: the recursive mkdir creates it (fresh worktrees
    // have no .gsd ancestor on disk yet).
    if (existsSync(targetRoot)) {
      const rootStat = lstatSync(targetRoot, { bigint: true });
      if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
        throw new Error("managed projection project root is not identity-stable");
      }
    }
    // Reject a pre-existing .gsd projection root that is a symlink (or a
    // non-directory) before mkdir-ing under it. mkdirSync(..., { recursive:
    // true }) follows a symlinked .gsd and would create projection directories
    // outside the project root; the native identity-lock path traverses from
    // the pinned root without following symlink components, so it rejects this.
    // A missing .gsd is fine: it is created below.
    if (existsSync(projectionRoot)) {
      const projectionRootStat = lstatSync(projectionRoot, { bigint: true });
      if (!projectionRootStat.isDirectory() || projectionRootStat.isSymbolicLink()) {
        throw new Error("managed projection root is not identity-stable");
      }
    }
    mkdirSync(directoryPath, { recursive: true });
    return true;
  }
  const rootStat = lstatSync(targetRoot, { bigint: true });
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new Error("managed projection project root is not identity-stable");
  }
  // Bootstrap the projection root before acquiring the native identity lock.
  // Locking targetRoot here makes a Windows worktree CWD contend with GSD's
  // own current-directory handle. Once .gsd exists, pinning it gives the same
  // fail-closed descendant creation without locking the parent worktree.
  mkdirSync(projectionRoot, { recursive: true });
  const handle = openProjectionRoot
    ? openManagedProjectionRootWithRetry(() => openProjectionRoot(projectionRoot))
    : openInitialProjectionRoot(projectionRoot);
  try {
    const logicalPath = relative(projectionRoot, resolve(directoryPath)).replaceAll("\\", "/");
    if (logicalPath.length > 0) handle.createDirectory(logicalPath);
  } finally {
    handle.close();
  }
  return true;
}

export function _createInitialProjectionDirectoryForTest(
  directoryPath: string,
  openProjectionRoot: (
    projectionRoot: string,
  ) => Pick<ProjectionRootIdentityLock, "createDirectory" | "close">,
): boolean {
  return createInitialProjectionDirectory(directoryPath, () => true, openProjectionRoot);
}

export function createManagedProjectionDirectorySync(directoryPath: string): boolean {
  const target = managedProjectionTarget(directoryPath);
  if (target === null) return createInitialProjectionDirectory(directoryPath);
  if (!isProjectionRootIdentityLockAvailable()) {
    mkdirSync(directoryPath, { recursive: true });
    return true;
  }
  withManagedProjectionRoot(target.targetRoot, (handle) => {
    recoverManagedProjectionMutations(target.targetRoot, handle);
    handle.createDirectory(target.logicalPath);
  });
  return true;
}

export interface ManagedProjectionTreeShelterReceipt {
  readonly targetRoot: string;
  readonly sourcePath: string;
  readonly shelterPath: string;
  readonly identity: string;
  readonly contentDigest: string;
  /** Set when the shelter was produced by the plain-fs degradation path; the
   *  matching restore then uses the plain-fs rename-back instead of a native
   *  exact restore (the fallback identity format differs from native). */
  readonly degraded?: boolean;
}

/** Atomically move a managed projection tree into a private shelter. */
export function shelterManagedProjectionTreeSync(
  targetRoot: string,
  sourcePath: string,
  shelterPath: string,
): ManagedProjectionTreeShelterReceipt {
  const source = logicalProjectionPath(targetRoot, sourcePath);
  const shelter = logicalProjectionPath(targetRoot, shelterPath);
  return withProjectionDegradation(
    () => withManagedProjectionRoot(targetRoot, (handle) => {
      if (handle.pathExists(shelter)) throw new Error("managed projection shelter target already exists");
      const shelterParent = dirname(shelter).replaceAll("\\", "/");
      if (shelterParent !== ".") handle.createDirectory(shelterParent);
      const contentDigest = projectionContentDigest(handle, source, "tree");
      const identity = handle.quarantineTree(source, shelter);
      return Object.freeze({ targetRoot, sourcePath: source, shelterPath: shelter, identity, contentDigest });
    }),
    () => shelterFallbackProjectionTree(targetRoot, source, shelter),
  );
}

/** Restore only the exact tree identity previously moved into a shelter. */
export function restoreManagedProjectionTreeSync(receipt: ManagedProjectionTreeShelterReceipt): void {
  if (receipt.degraded) {
    restoreFallbackProjectionTree(receipt);
    return;
  }
  withProjectionDegradation(
    () => withManagedProjectionRoot(receipt.targetRoot, (handle) => {
      const sourceParent = dirname(receipt.sourcePath).replaceAll("\\", "/");
      if (sourceParent !== "." && !handle.pathExists(sourceParent)) {
        handle.createDirectory(sourceParent);
      }
      handle.restoreQuarantinedTreeExact(
        receipt.shelterPath,
        receipt.sourcePath,
        receipt.identity,
        receipt.contentDigest,
      );
      const shelterParent = dirname(receipt.shelterPath).replaceAll("\\", "/");
      if (shelterParent !== "." && handle.listDirectory(shelterParent).length === 0) {
        handle.removeDirectory(shelterParent);
      }
    }),
    () => restoreFallbackProjectionTree(receipt),
  );
}

/** Remove an explicitly authorized tree only while its identity and content remain exact. */
export function removeManagedProjectionTreeExactSync(targetRoot: string, directoryPath: string): void {
  const logicalPath = logicalProjectionPath(targetRoot, directoryPath);
  withProjectionDegradation(
    () => withManagedProjectionRoot(targetRoot, (handle) => {
      if (!handle.pathExists(logicalPath)) return;
      if (handle.pathKind(logicalPath) !== "directory") {
        throw new Error("managed projection removal target is not a directory");
      }
      const identity = handle.pathIdentity(logicalPath);
      const contentDigest = projectionContentDigest(handle, logicalPath, "tree");
      handle.removeFileViaGuardExact(logicalPath, identity, logicalPath, true, contentDigest, true);
    }),
    () => removeFallbackProjectionTreeExact(targetRoot, logicalPath),
  );
}

export function removeLegacyProjectionTreeSync(targetRoot: string, directoryPath: string): void {
  const logicalPath = logicalProjectionPath(targetRoot, directoryPath);
  if (classifyGsdLogicalPath(logicalPath) !== "managed") {
    throw new Error("legacy projection cleanup target is not managed");
  }
  withProjectionDegradation(
    () => withProjectionMutationSync(historyPath(targetRoot), () => withManagedProjectionRoot(targetRoot, handle => {
    recoverManagedProjectionMutations(targetRoot, handle);
    recoverEvidenceResolutions(handle);
    const conflict = readUnboundProjectionEvidence(handle)
      .find((entry) => evidenceConflictsWithPath(entry, logicalPath));
    if (conflict) {
      throw new Error(
        `managed projection target has unresolved recovery evidence: ${conflict.logicalPath} at ${conflict.evidencePath}; review it with /gsd doctor`,
      );
    }
    if (!handle.pathExists(logicalPath)) return;
    if (handle.pathExists("gsd.db")) throw new Error("database authority appeared during orphan cleanup");
    const parent = dirname(logicalPath).replaceAll("\\", "/");
    const digest = createHash("sha256").update(logicalPath).digest("hex");
    const id = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-${digest.slice(12, 16)}-${digest.slice(16, 20)}-${digest.slice(20, 32)}`;
    const journalPath = join(journalRoot(targetRoot), `${id}.json`);
    const mutation: PersistedManagedProjectionMutation = {
      targetRoot,
      journalPath,
      logicalPath,
      operation: "remove-tree",
      legacyCleanup: true,
      content: null,
      encoding: null,
      temporaryPath: null,
      temporaryIdentity: null,
      replacementPath: null,
      replacementIdentity: null,
      quarantinePath: `${parent === "." ? "" : `${parent}/`}.gsd-projection-remove-${id}`,
      quarantineIdentity: handle.pathIdentity(logicalPath),
      originalDigest: projectionContentDigest(handle, logicalPath, "tree"),
      placeholderIdentity: null,
      exchangeGuardPath: `${parent === "." ? "" : `${parent}/`}.gsd-projection-exchange-${id}`,
      exchangeGuardIdentity: null,
      exchangeState: null,
      replayFailureCount: null,
    };
    persistMutation(handle, mutation);
    applyLegacyCleanupMutation(handle, mutation);
    handle.removeFile(`${JOURNAL_LOGICAL_ROOT}/${id}.json`);
  })),
    () => removeFallbackLegacyProjectionTree(targetRoot, logicalPath),
  );
}
