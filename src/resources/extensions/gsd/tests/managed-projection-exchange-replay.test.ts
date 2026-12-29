// Journaled exchange replay convergence tests.
// File Purpose: Verifies that resumeProjectionExchange reconciles persisted
// exchange state against current disk state before replaying it, and that
// deterministic replay failures degrade to retained evidence instead of
// wedging the journal (#2193, #2108).

import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";

import {
  acquireProjectionRootIdentityLock,
  isProjectionRootIdentityLockAvailable,
  type ProjectionRootIdentityLock,
} from "@gsd/native/file-identity";

import {
  _recoverManagedProjectionMutationsForTest,
  beginManagedProjectionMutation,
  scanProjectionRootStructure,
  loadManagedProjectionPaths,
  loadUnboundProjectionEvidence,
} from "../managed-projection-history.ts";
import { closeDatabase, openDatabase } from "../gsd-db.ts";

interface ExchangeFixture {
  base: string;
  rootPath: string;
  logicalPath: string;
  temporaryPath: string;
  replacementPath: string;
  guardPath: string;
  journalPath: string;
  placeholderIdentity: string;
  temporaryIdentity: string;
  replacementIdentity: string;
  guardIdentity: string;
}

// Builds the on-disk state of a write mutation interrupted between its two
// journaled exchanges: the canonical target holds the empty placeholder from
// the first swap, the displaced canonical content sits in the replacement
// slot, and the staging temp holds the intended content. The journal claims
// the second swap (left = target placeholder, right = staging temp) is still
// in flight.
function prepareExchangeFixture(prefix: string): ExchangeFixture {
  const base = mkdtempSync(join(tmpdir(), prefix));
  const rootPath = join(base, ".gsd");
  mkdirSync(join(rootPath, "notes"), { recursive: true });
  assert.equal(openDatabase(join(rootPath, "gsd.db")), true);
  const logicalPath = "notes/result.md";
  const temporaryPath = "notes/.gsd-projection-tmp-00000000-0000-0000-0000-000000000001";
  const replacementPath = `${temporaryPath}.replaced`;
  const guardPath = "notes/.gsd-projection-exchange-00000000-0000-0000-0000-000000000002";
  const journalPath = join(
    rootPath,
    "migration",
    "projection-mutations",
    "00000000-0000-0000-0000-000000000003.json",
  );
  const stat = lstatSync(rootPath, { bigint: true });
  const handle = acquireProjectionRootIdentityLock(rootPath, stat.dev.toString(), stat.ino.toString());
  try {
    const placeholderIdentity = handle.prepareFileTemporary(logicalPath, Buffer.alloc(0));
    const scratch = join(rootPath, "notes", ".gsd-projection-tmp-00000000-0000-0000-0000-000000000004");
    writeFileSync(scratch, "reviewed\n");
    renameSync(scratch, join(rootPath, replacementPath));
    const replacementIdentity = handle.pathIdentity(replacementPath);
    const temporaryIdentity = handle.prepareFileTemporary(temporaryPath, Buffer.from("replacement\n"));
    const guardIdentity = handle.prepareFileTemporary(guardPath, Buffer.alloc(0));
    return {
      base,
      rootPath,
      logicalPath,
      temporaryPath,
      replacementPath,
      guardPath,
      journalPath,
      placeholderIdentity,
      temporaryIdentity,
      replacementIdentity,
      guardIdentity,
    };
  } finally {
    handle.close();
  }
}

function cleanupFixture(base: string): void {
  closeDatabase();
  rmSync(base, { recursive: true, force: true });
}

function writeExchangeJournal(
  fixture: ExchangeFixture,
  overrides: {
    temporaryPath?: string;
    temporaryIdentity?: string;
    exchangeState?: Record<string, string>;
  } = {},
): void {
  const temporaryPath = overrides.temporaryPath ?? fixture.temporaryPath;
  const temporaryIdentity = overrides.temporaryIdentity ?? fixture.temporaryIdentity;
  mkdirSync(join(fixture.rootPath, "migration", "projection-mutations"), { recursive: true });
  writeFileSync(fixture.journalPath, `${JSON.stringify({
    logicalPath: fixture.logicalPath,
    operation: "write",
    legacyCleanup: false,
    content: Buffer.from("replacement\n").toString("base64"),
    encoding: "base64",
    temporaryPath,
    temporaryIdentity,
    replacementPath: `${fixture.temporaryPath}.replaced`,
    replacementIdentity: fixture.replacementIdentity,
    originalDigest: `sha256:${createHash("sha256").update("reviewed\n").digest("hex")}`,
    quarantinePath: null,
    quarantineIdentity: null,
    placeholderIdentity: fixture.placeholderIdentity,
    exchangeGuardPath: fixture.guardPath,
    exchangeGuardIdentity: fixture.guardIdentity,
    exchangeState: overrides.exchangeState ?? {
      leftPath: fixture.logicalPath,
      rightPath: temporaryPath,
      leftIdentity: fixture.placeholderIdentity,
      rightIdentity: temporaryIdentity,
      guardPath: fixture.guardPath,
      guardIdentity: fixture.guardIdentity,
    },
  })}\n`);
}

// A real identity-lock handle whose exchangePaths fails with the given error,
// exactly as the native engine reports a deterministic or transient exchange
// failure. Every other operation is forwarded to the real handle so evidence
// retention, journal writes, and digests run against real disk state.
function handleFailingExchangePaths(
  rootPath: string,
  fault: Error,
): ProjectionRootIdentityLock {
  const stat = lstatSync(rootPath, { bigint: true });
  const real = acquireProjectionRootIdentityLock(rootPath, stat.dev.toString(), stat.ino.toString());
  return new Proxy(real, {
    get(target, property): unknown {
      if (property === "exchangePaths") return () => { throw fault; };
      const value = Reflect.get(target, property) as unknown;
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

for (const slot of ["guardPath", "logicalPath"] as const) {
  test(`write replay retains bytes added to the ${slot} before publication`, (t) => {
    const fixture = prepareExchangeFixture("gsd-write-retain-");
    t.after(() => cleanupFixture(fixture.base));
    writeExchangeJournal(fixture);
    const bytes = Buffer.from([0, 255, 65]);
    writeFileSync(join(fixture.rootPath, fixture[slot]), bytes);

    for (let pass = 0; pass < 2; pass++) {
      const managed = loadManagedProjectionPaths(fixture.base);
      if (slot === "logicalPath") {
        assert.deepEqual(readFileSync(join(fixture.rootPath, fixture.logicalPath)), bytes);
        assert.ok(loadUnboundProjectionEvidence(fixture.base).some((entry) => entry.evidencePath === fixture.logicalPath));
        assert.equal(existsSync(fixture.journalPath), false);
        continue;
      }
      assert.ok(managed.includes(fixture.logicalPath));
      assert.equal(readFileSync(join(fixture.rootPath, fixture.logicalPath), "utf8"), "replacement\n");
      const entries = loadUnboundProjectionEvidence(fixture.base);
      assert.equal(entries.length, 1);
      assert.equal(entries[0]!.logicalPath, fixture.logicalPath);
      assert.deepEqual(readFileSync(join(fixture.rootPath, entries[0]!.evidencePath)), bytes);
      assert.equal(existsSync(fixture.journalPath), false);
    }
  });
}

for (const boundary of ["guard recorded", "placeholder moved"]) {
  test(`write replay survives another crash after ${boundary}`, (t) => {
    const f = prepareExchangeFixture("gsd-retain-crash-");
    t.after(() => cleanupFixture(f.base));
    writeExchangeJournal(f);
    if (boundary === "guard recorded") writeFileSync(join(f.rootPath, f.guardPath), "mine");
    const stat = lstatSync(f.rootPath, { bigint: true });
    const real = acquireProjectionRootIdentityLock(f.rootPath, String(stat.dev), String(stat.ino));
    const interrupted = new Proxy(real, {
      get(target, property) {
        // An edit present before replay now stays at the target. Exercise
        // cleanup of one that arrives during publication instead.
        if (boundary === "placeholder moved" && property === "exchangePaths") {
          writeFileSync(join(f.rootPath, f.logicalPath), "mine");
        }
        if (boundary === "placeholder moved" && property === "quarantineFile") {
          return (source: string, destination: string) => {
            target.quarantineFile(source, destination);
            throw new Error("second crash");
          };
        }
        if (boundary === "guard recorded" && property === "writeFile") {
          return (path: string, content: Buffer) => {
            target.writeFile(path, content);
            if (path.endsWith("unbound-projection-evidence.json")) throw new Error("second crash");
          };
        }
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    assert.throws(() => _recoverManagedProjectionMutationsForTest(() => interrupted, f.base), /second crash/);
    for (let pass = 0; pass < 2; pass++) {
      assert.ok(loadManagedProjectionPaths(f.base).includes(f.logicalPath));
      const entries = loadUnboundProjectionEvidence(f.base);
      assert.equal(entries.length, 1);
      assert.equal(readFileSync(join(f.rootPath, entries[0]!.evidencePath), "utf8"), "mine");
      assert.equal(readFileSync(join(f.rootPath, f.logicalPath), "utf8"), "replacement\n");
      assert.equal(existsSync(f.journalPath), false);
    }
  });
}

for (const step of [1, 2, 3]) {
  test(`write replay finishes rotation step ${step}`, (t) => {
    const f = prepareExchangeFixture("gsd-rotation-");
    t.after(() => cleanupFixture(f.base));
    writeExchangeJournal(f);
    const left = join(f.rootPath, f.logicalPath);
    const right = join(f.rootPath, f.temporaryPath);
    const guard = join(f.rootPath, f.guardPath);
    if (process.platform === "win32") {
      rmSync(guard);
      if (step >= 2) renameSync(right, guard);
      if (step >= 3) renameSync(left, right);
    } else {
      const swap = (a: string, b: string) => {
        renameSync(a, a + ".swap");
        renameSync(b, a);
        renameSync(a + ".swap", b);
      };
      swap(right, guard);
      if (step >= 2) swap(left, guard);
      if (step >= 3) swap(right, guard);
    }
    for (let pass = 0; pass < 2; pass++) {
      assert.ok(loadManagedProjectionPaths(f.base).includes(f.logicalPath));
      assert.equal(readFileSync(left, "utf8"), "replacement\n");
      assert.deepEqual(loadUnboundProjectionEvidence(f.base), []);
      for (const path of [guard, right, f.journalPath, join(f.rootPath, f.replacementPath)]) {
        assert.equal(existsSync(path), false);
      }
    }
  });
}

test("write replay protects a populated guard rotated into the right slot", {
  skip: process.platform === "win32",
}, (t) => {
  const f = prepareExchangeFixture("gsd-rotated-guard-");
  t.after(() => cleanupFixture(f.base));
  writeExchangeJournal(f);
  const right = join(f.rootPath, f.temporaryPath);
  const guard = join(f.rootPath, f.guardPath);
  renameSync(right, right + ".swap");
  renameSync(guard, right);
  renameSync(right + ".swap", guard);
  writeFileSync(right, "mine");
  for (let pass = 0; pass < 2; pass++) {
    assert.ok(loadManagedProjectionPaths(f.base).includes(f.logicalPath));
    const entries = loadUnboundProjectionEvidence(f.base);
    assert.equal(entries.length, 1);
    assert.equal(readFileSync(join(f.rootPath, entries[0]!.evidencePath), "utf8"), "mine");
    assert.equal(readFileSync(join(f.rootPath, f.logicalPath), "utf8"), "replacement\n");
  }
});

test("converged journaled exchange replay retires the entry without re-exchanging", (t) => {
  const fixture = prepareExchangeFixture("gsd-exchange-replay-converged-");
  t.after(() => cleanupFixture(fixture.base));

  // The swap already landed on disk; only the clearing persist never ran. A
  // racer then placed an unexpected occupant on the (normally consumed) guard
  // path, so a blind replay would fail on the guard identity.
  const stat = lstatSync(fixture.rootPath, { bigint: true });
  const handle = acquireProjectionRootIdentityLock(fixture.rootPath, stat.dev.toString(), stat.ino.toString());
  let reusedGuardIdentity: boolean;
  try {
    handle.exchangePaths(
      fixture.logicalPath,
      fixture.temporaryPath,
      fixture.placeholderIdentity,
      fixture.temporaryIdentity,
      fixture.guardPath,
      fixture.guardIdentity,
    );
    writeFileSync(join(fixture.rootPath, fixture.guardPath), "racing occupant\n");
    reusedGuardIdentity = handle.pathIdentity(fixture.guardPath) === fixture.guardIdentity;
  } finally {
    handle.close();
  }
  writeExchangeJournal(fixture);

  assert.ok(loadManagedProjectionPaths(fixture.base).includes(fixture.logicalPath));
  assert.equal(readFileSync(join(fixture.rootPath, fixture.logicalPath), "utf8"), "replacement\n");
  assert.equal(existsSync(fixture.journalPath), false);
  // An immediately reused inode looks like the original guard with new
  // content. Replay records it. A distinct occupant stays at the guard path.
  const records = loadUnboundProjectionEvidence(fixture.base);
  if (reusedGuardIdentity) {
    assert.equal(records.length, 1);
    assert.equal(records[0]!.kind, "quarantine");
    assert.equal(records[0]!.logicalPath, fixture.logicalPath);
  } else {
    assert.deepEqual(records, []);
  }
  assert.equal(readFileSync(join(fixture.rootPath, records[0]?.evidencePath ?? fixture.guardPath), "utf8"), "racing occupant\n");
});

test("journaled exchange replay re-binds drifted staging identity when content matches", (t) => {
  const fixture = prepareExchangeFixture("gsd-exchange-replay-rebind-");
  t.after(() => cleanupFixture(fixture.base));

  // Same staging content under a new identity (the volume-serial flip shape).
  const scratch = join(fixture.rootPath, "notes", ".gsd-projection-tmp-00000000-0000-0000-0000-000000000005");
  writeFileSync(scratch, "replacement\n");
  renameSync(scratch, join(fixture.rootPath, fixture.temporaryPath));
  writeExchangeJournal(fixture);

  assert.ok(loadManagedProjectionPaths(fixture.base).includes(fixture.logicalPath));
  assert.equal(readFileSync(join(fixture.rootPath, fixture.logicalPath), "utf8"), "replacement\n");
  assert.equal(existsSync(fixture.journalPath), false);
  assert.equal(existsSync(join(fixture.rootPath, fixture.temporaryPath)), false);
  assert.equal(existsSync(join(fixture.rootPath, fixture.replacementPath)), false);
  assert.deepEqual(loadUnboundProjectionEvidence(fixture.base), []);
});

test("journaled exchange replay re-stages diverged staging content under a fresh path", (t) => {
  const fixture = prepareExchangeFixture("gsd-exchange-replay-restage-");
  t.after(() => cleanupFixture(fixture.base));

  // Staging content diverged: the journal cannot prove what the temp holds.
  const scratch = join(fixture.rootPath, "notes", ".gsd-projection-tmp-00000000-0000-0000-0000-000000000005");
  writeFileSync(scratch, "tampered\n");
  renameSync(scratch, join(fixture.rootPath, fixture.temporaryPath));
  writeExchangeJournal(fixture);

  assert.ok(loadManagedProjectionPaths(fixture.base).includes(fixture.logicalPath));
  assert.equal(readFileSync(join(fixture.rootPath, fixture.logicalPath), "utf8"), "replacement\n");
  assert.equal(existsSync(fixture.journalPath), false);
  // The diverged staging artifact and the displaced replacement stay on disk
  // as reviewable evidence instead of being silently discarded.
  assert.equal(existsSync(join(fixture.rootPath, fixture.temporaryPath)), true);
  assert.deepEqual(
    loadUnboundProjectionEvidence(fixture.base).map((entry) => entry.evidencePath).sort(),
    [fixture.temporaryPath, fixture.replacementPath].sort(),
  );
});

test("deterministic journaled exchange failure retains evidence and retires the entry on first failure", (t) => {
  const fixture = prepareExchangeFixture("gsd-exchange-replay-identity-changed-");
  t.after(() => cleanupFixture(fixture.base));
  writeExchangeJournal(fixture);

  const fault = new Error("projection identity changed during journaled exchange");
  // The retirement converges the entry (rows recorded, journal removed), so
  // recovery finishes the pass instead of re-failing every later managed open
  // one throw at a time (#2879).
  _recoverManagedProjectionMutationsForTest(
    () => handleFailingExchangePaths(fixture.rootPath, fault),
    fixture.base,
  );
  assert.equal(existsSync(fixture.journalPath), false);
  assert.deepEqual(
    loadUnboundProjectionEvidence(fixture.base).map((entry) => entry.evidencePath).sort(),
    [fixture.logicalPath, fixture.temporaryPath, fixture.replacementPath, fixture.guardPath].sort(),
  );

  // The write path still fails loud for the retired target — through the
  // unresolved-evidence conflict gate, without adding any rows.
  const before = loadUnboundProjectionEvidence(fixture.base).length;
  assert.throws(
    () => beginManagedProjectionMutation(
      join(fixture.base, ".gsd", fixture.logicalPath),
      "write",
      "next attempt\n",
      "utf8",
    ),
    /managed projection target has unresolved recovery evidence/u,
  );
  assert.equal(loadUnboundProjectionEvidence(fixture.base).length, before);
});

test("transient journaled exchange failure keeps the entry and propagates for retry", (t) => {
  const fixture = prepareExchangeFixture("gsd-exchange-replay-transient-");
  t.after(() => cleanupFixture(fixture.base));
  writeExchangeJournal(fixture);

  const fault = new Error("projection root operation failed: sharing violation (os error 32)");
  assert.throws(
    () => _recoverManagedProjectionMutationsForTest(
      () => handleFailingExchangePaths(fixture.rootPath, fault),
      fixture.base,
    ),
    (error: unknown) => error === fault,
  );
  assert.equal(existsSync(fixture.journalPath), true);
  const replayed = JSON.parse(readFileSync(fixture.journalPath, "utf8")) as { exchangeState: unknown };
  assert.notEqual(replayed.exchangeState, null);

  // The retained entry stays owned by the existing retry schedule: the next
  // recovery pass without the fault converges and retires it.
  assert.ok(loadManagedProjectionPaths(fixture.base).includes(fixture.logicalPath));
  assert.equal(readFileSync(join(fixture.rootPath, fixture.logicalPath), "utf8"), "replacement\n");
  assert.equal(existsSync(fixture.journalPath), false);
});

test("repeatedly transient exchange replay retires the entry after three failures across restarts", (t) => {
  const fixture = prepareExchangeFixture("gsd-exchange-replay-transient-escalation-");
  t.after(() => cleanupFixture(fixture.base));
  writeExchangeJournal(fixture);

  const fault = new Error("projection root operation failed: sharing violation (os error 32)");
  const replay = (): unknown => _recoverManagedProjectionMutationsForTest(
    () => handleFailingExchangePaths(fixture.rootPath, fault),
    fixture.base,
  );
  // The first two transient failures keep the entry (outer retry schedules
  // keep ownership) with the failure count persisted for the next process.
  assert.throws(replay, (error: unknown) => error === fault);
  assert.equal(existsSync(fixture.journalPath), true);
  assert.equal(
    (JSON.parse(readFileSync(fixture.journalPath, "utf8")) as { replayFailureCount?: number }).replayFailureCount,
    1,
  );
  assert.throws(replay, (error: unknown) => error === fault);
  assert.equal(existsSync(fixture.journalPath), true);
  assert.equal(
    (JSON.parse(readFileSync(fixture.journalPath, "utf8")) as { replayFailureCount?: number }).replayFailureCount,
    2,
  );

  // The third failure escalates: participants are retained as reviewable
  // evidence and the journal entry is removed. The retirement has converged
  // the entry, so recovery finishes the pass instead of throwing (#2879) —
  // the raw transient fault no longer surfaces from this open.
  replay();
  assert.equal(existsSync(fixture.journalPath), false);
  assert.deepEqual(
    loadUnboundProjectionEvidence(fixture.base).map((entry) => entry.evidencePath).sort(),
    [fixture.logicalPath, fixture.temporaryPath, fixture.replacementPath, fixture.guardPath].sort(),
  );

  // The next open succeeds (the entry no longer replays); the affected
  // target regenerates from the DB once its retained evidence is resolved
  // through the standard /gsd doctor review flow.
  assert.deepEqual(loadManagedProjectionPaths(fixture.base), []);
});

interface PendingExchangeEntry {
  readonly slot: string;
  readonly target: string;
  readonly uuid: string;
  readonly drifted: boolean;
}

// Seeds pending journaled write exchanges for the given targets. A drifted
// target is replaced after the exchange is prepared, so the journaled left
// identity no longer matches — exactly what a later successful write does to a
// pending exchange on the reported store. The lock closes before recovery.
function seedPendingExchangeJournals(
  rootPath: string,
  entries: readonly PendingExchangeEntry[],
): void {
  mkdirSync(join(rootPath, "notes"), { recursive: true });
  mkdirSync(join(rootPath, "migration", "projection-mutations"), { recursive: true });
  const stat = lstatSync(rootPath, { bigint: true });
  const handle = acquireProjectionRootIdentityLock(rootPath, stat.dev.toString(), stat.ino.toString());
  try {
    for (const entry of entries) {
      const temporaryPath = `notes/.gsd-projection-tmp-${entry.uuid}1`;
      const guardPath = `notes/.gsd-projection-exchange-${entry.uuid}2`;
      const placeholderIdentity = handle.prepareFileTemporary(entry.target, Buffer.alloc(0));
      const temporaryIdentity = handle.prepareFileTemporary(temporaryPath, Buffer.from(`replacement ${entry.slot}\n`));
      const guardIdentity = handle.prepareFileTemporary(guardPath, Buffer.alloc(0));
      if (entry.drifted) {
        // Replace the target so the left identity drifts on every filesystem
        // (an in-place rewrite keeps the inode on Linux).
        const rewritten = join(rootPath, `notes/.gsd-projection-tmp-${entry.uuid}3`);
        writeFileSync(rewritten, `rewritten ${entry.slot}\n`);
        rmSync(join(rootPath, entry.target));
        renameSync(rewritten, join(rootPath, entry.target));
      }
      writeFileSync(join(rootPath, "migration", "projection-mutations", `${entry.uuid.slice(0, -1)}0${entry.slot}.json`), `${JSON.stringify({
        logicalPath: entry.target,
        operation: "write",
        legacyCleanup: false,
        content: Buffer.from(`replacement ${entry.slot}\n`).toString("base64"),
        encoding: "base64",
        temporaryPath,
        temporaryIdentity,
        replacementPath: `${temporaryPath}.replaced`,
        replacementIdentity: null,
        quarantinePath: null,
        quarantineIdentity: null,
        placeholderIdentity,
        exchangeGuardPath: guardPath,
        exchangeGuardIdentity: guardIdentity,
        exchangeState: {
          leftPath: entry.target,
          rightPath: temporaryPath,
          leftIdentity: placeholderIdentity,
          rightIdentity: temporaryIdentity,
          guardPath,
          guardIdentity,
        },
      })}\n`);
    }
  } finally {
    handle.close();
  }
}

// The contradiction is replayed by the native journal recovery, so this needs
// the identity lock.
test("a contradictory entry retires without blocking the remaining entries in the same pass (#2879)", { skip: !isProjectionRootIdentityLockAvailable() }, (t) => {
  // The reported store: a rebuild leaves several pending exchanges, and later
  // writes move the targets, so every managed open replays one entry, retires
  // it, and re-fails — one retirement per pass, with the retained evidence
  // never assessable. A retirement throw means the entry is already converged
  // (participant rows recorded, journal removed), so the pass must continue.
  const base = mkdtempSync(join(tmpdir(), "gsd-exchange-replay-drain-"));
  t.after(() => cleanupFixture(base));
  const rootPath = join(base, ".gsd");
  // Slot "a" is the contradictory entry. Slot "b" is healthy: replay publishes it.
  seedPendingExchangeJournals(rootPath, [
    { slot: "a", target: "notes/result.md", uuid: "00000000-0000-0000-0000-0000000000a", drifted: true },
    { slot: "b", target: "notes/other.md", uuid: "00000000-0000-0000-0000-0000000000b", drifted: false },
  ]);
  assert.equal(openDatabase(join(rootPath, "gsd.db")), true);

  // One pass converges both entries: the drifted one retires into retained
  // evidence, the healthy one publishes, and neither re-fails the open.
  assert.deepEqual(loadManagedProjectionPaths(base), ["notes/other.md"]);
  assert.equal(existsSync(join(rootPath, "migration", "projection-mutations", "00000000-0000-0000-0000-00000000000a.json")), false);
  assert.equal(existsSync(join(rootPath, "migration", "projection-mutations", "00000000-0000-0000-0000-00000000000b.json")), false);
  assert.equal(readFileSync(join(rootPath, "notes", "other.md"), "utf8"), "replacement b\n");

  // The retired participants are plain retained rows of the standard review
  // shape — no in-flight resolution, real identity, digest over the bytes.
  const evidence = loadUnboundProjectionEvidence(base);
  assert.deepEqual(
    evidence.map((entry) => entry.evidencePath).sort(),
    [
      "notes/.gsd-projection-exchange-00000000-0000-0000-0000-0000000000a2",
      "notes/.gsd-projection-tmp-00000000-0000-0000-0000-0000000000a1",
      "notes/result.md",
    ].sort(),
  );
  for (const record of evidence) {
    assert.equal(record.transition, "retained");
    assert.equal(record.resolution, undefined);
    assert.equal(typeof record.evidenceIdentity, "string");
    assert.match(record.contentDigest, /^sha256:[0-9a-f]{64}$/u);
  }
  assert.equal(readFileSync(join(rootPath, "notes", "result.md"), "utf8"), "rewritten a\n");

  // A second pass neither adds rows nor re-fails: nothing is pending anymore.
  assert.deepEqual(loadManagedProjectionPaths(base), ["notes/other.md"]);
  assert.deepEqual(
    loadUnboundProjectionEvidence(base).map((entry) => entry.evidencePath).sort(),
    evidence.map((entry) => entry.evidencePath).sort(),
  );
});

test("a transient error quoting the retirement phrase in a path is not a retirement (#2879)", (t) => {
  const fixture = prepareExchangeFixture("gsd-exchange-replay-phrase-in-path-");
  t.after(() => cleanupFixture(fixture.base));
  writeExchangeJournal(fixture);

  // The retirement classifier matches the two exact retirement messages, so a
  // native error that merely embeds the phrase in a managed path stays a
  // transient failure: the entry remains pending for the retry schedule
  // instead of being skipped without recording any evidence.
  const fault = new Error(
    "projection root operation failed: sharing violation on notes/managed projection target identity changed;"
    + " recovery evidence retained.md (os error 32)",
  );
  assert.throws(
    () => _recoverManagedProjectionMutationsForTest(
      () => handleFailingExchangePaths(fixture.rootPath, fault),
      fixture.base,
    ),
    (error: unknown) => error === fault,
  );
  assert.equal(existsSync(fixture.journalPath), true);
  assert.equal(
    (JSON.parse(readFileSync(fixture.journalPath, "utf8")) as { replayFailureCount?: number }).replayFailureCount,
    1,
  );
  assert.deepEqual(loadUnboundProjectionEvidence(fixture.base), []);
});

// "reserved" is a new file as earlier versions wrote it: they saved the
// identity of an empty placeholder at the target before the first exchange.
function journalFixture(t: TestContext, operation: "write" | "remove" | "remove-tree", fresh: boolean | "reserved" = false) {
  const base = mkdtempSync(join(tmpdir(), "gsd-journal-"));
  t.after(() => cleanupFixture(base));
  const root = join(base, ".gsd");
  const tree = operation === "remove-tree";
  const path = join(root, tree ? "milestones/M001" : "notes/result.md");
  mkdirSync(tree ? path : join(root, "notes"), { recursive: true });
  assert.ok(openDatabase(join(root, "gsd.db")));
  if (!fresh) writeFileSync(tree ? join(path, "old.md") : path, "original");
  const writing = operation === "write";
  const mutation = beginManagedProjectionMutation(path, operation, writing ? "new" : null, writing ? "utf8" : null)!;
  if (fresh === "reserved") {
    mutation.temporaryIdentity = mutation.handle.prepareFileTemporary(mutation.temporaryPath!, Buffer.from("new"));
    mutation.placeholderIdentity = mutation.handle.prepareFileTemporary(mutation.logicalPath, Buffer.alloc(0));
    const { handle: _handle, journalPath, targetRoot: _targetRoot, ...saved } = mutation;
    writeFileSync(journalPath, JSON.stringify({ ...saved, operation: "v2-write" }));
  }
  mutation.handle.close();
  const right = join(root, (mutation.replacementPath ?? mutation.quarantinePath)!);
  const guard = join(root, mutation.exchangeGuardPath);
  const interrupt = (before: (method: string, args: string[], handle: ProjectionRootIdentityLock) => void) => {
    const stat = lstatSync(root, { bigint: true });
    const real = acquireProjectionRootIdentityLock(root, String(stat.dev), String(stat.ino));
    _recoverManagedProjectionMutationsForTest(() => new Proxy(real, {
      get(target, property) {
        const value = Reflect.get(target, property);
        if (typeof value !== "function") return value;
        return (...args: string[]) => {
          before(String(property), args, target);
          return value.apply(target, args);
        };
      },
    }), base);
  };
  return { base, root, path, right, guard, mutation, interrupt };
}

const userBytes = Buffer.from([0, 127, 255, 61]);

for (const operation of ["remove-tree", "remove", "write"] as const) {
  for (const step of ["before", "unbound", "first", "second", "third", "completed", "old journal"] as const) {
    for (const edited of [true, false]) {
      test(`original content: ${operation} ${step} ${edited ? "edited" : "unchanged"}`, (t) => {
        const { base, root, path, right, guard, mutation, interrupt } = journalFixture(t, operation);
        let original = path;
        if (step === "old journal") {
          const journal = JSON.parse(readFileSync(mutation.journalPath, "utf8"));
          delete journal.originalDigest;
          journal.operation = operation;
          writeFileSync(mutation.journalPath, JSON.stringify(journal));
        } else if (step !== "before") {
          assert.throws(() => interrupt((method, args, handle) => {
            if (step === "unbound") {
              if (method === "writeFile" && existsSync(guard)) throw new Error("crash");
              return;
            }
            if (method !== "exchangePaths") return;
            if (step === "completed") {
              handle.exchangePaths(args[0]!, args[1]!, args[2]!, args[3]!, args[4]!, args[5]!);
              original = right;
            } else if (process.platform === "win32") {
              rmSync(guard, { recursive: true });
              if (step !== "first") renameSync(right, guard);
              if (step === "third") {
                renameSync(path, right);
                original = right;
              }
            } else {
              const swap = (a: string, b: string) => {
                renameSync(a, a + ".swap");
                renameSync(b, a);
                renameSync(a + ".swap", b);
              };
              swap(right, guard);
              if (step !== "first") {
                swap(path, guard);
                original = guard;
              }
              if (step === "third") {
                swap(right, guard);
                original = right;
              }
            }
            throw new Error("crash");
          }), /crash/);
        }
        const tree = operation === "remove-tree";
        if (edited) writeFileSync(tree ? join(original, "user.bin") : original, userBytes);
        for (let pass = 0; pass < 2; pass++) {
          loadManagedProjectionPaths(base);
          const records = loadUnboundProjectionEvidence(base).filter(row => join(root, row.evidencePath) !== guard);
          if (edited) {
            assert.ok(records.some(row => {
              const kept = join(root, row.evidencePath);
              const file = tree ? join(kept, "user.bin") : kept;
              return existsSync(file) && readFileSync(file).equals(userBytes);
            }), "edited bytes must have a record");
          }
          // With no digest, or when the original has changed in place,
          // replay keeps the file and any prepared exchange participants.
          if (operation === "write" && original === path && (edited || step === "old journal")) {
            assert.ok(records.some((record) => join(root, record.evidencePath) === path));
            assert.deepEqual(readFileSync(path), edited ? userBytes : Buffer.from("original"));
            assert.equal(existsSync(mutation.journalPath), false);
            continue;
          }
          assert.equal(records.length, edited || step === "old journal" ? 1 : 0);
          if (records.length) {
            const kept = join(root, records[0]!.evidencePath);
            const file = tree ? join(kept, edited ? "user.bin" : "old.md") : kept;
            assert.deepEqual(readFileSync(file), edited ? userBytes : Buffer.from("original"));
            if (tree) assert.equal(readFileSync(join(kept, "old.md"), "utf8"), "original");
          }
          assert.equal(existsSync(mutation.journalPath), false);
          if (operation === "write") assert.equal(readFileSync(path, "utf8"), "new");
          else assert.equal(existsSync(path), false);
        }
      });
    }
  }
}


for (const fresh of [true, false]) {
  test(`publication cleanup retains edits in a ${fresh ? "new" : "replacement"} write placeholder`, (t) => {
    const { base, path, root, interrupt, mutation } = journalFixture(t, "write", fresh && "reserved");
    assert.throws(() => interrupt((method, args) => {
      if (fresh ? method === "prepareFileTemporary" && args[0] === mutation.exchangeGuardPath
        : method === "writeFile" && existsSync(path) && readFileSync(path).length === 0) {
        throw new Error("publication crash");
      }
    }), /publication crash/);
    writeFileSync(path, userBytes);
    for (let i = 0; i < 2; i++) {
      loadManagedProjectionPaths(base);
      assert.deepEqual(readFileSync(path), userBytes);
      assert.ok(loadUnboundProjectionEvidence(base).some((record) => join(root, record.evidencePath) === path));
      assert.equal(existsSync(mutation.journalPath), false);
    }
  });
}

test("publication cleanup retains edited staging if the target becomes a directory", (t) => {
  const { base, root, path, mutation, interrupt } = journalFixture(t, "write", true);
  assert.throws(() => interrupt((method) => {
    if (method === "pathExists" && existsSync(join(root, mutation.temporaryPath!))) throw new Error("staged");
  }), /staged/);
  mkdirSync(path);
  writeFileSync(join(root, mutation.temporaryPath!), userBytes);
  for (let i = 0; i < 2; i++) {
    loadManagedProjectionPaths(base);
    const rows = loadUnboundProjectionEvidence(base);
    const kept = rows.find(row => row.kind === "temporary");
    assert.ok(kept);
    assert.deepEqual(readFileSync(join(root, kept.evidencePath)), userBytes);
  }
});

for (const mode of ["legacy", "remove", "recreated", "junction", "late file"]) {
  test(`folder placeholder cleanup survives ${mode}`, (t) => {
    const { base, root, path, mutation, interrupt } = journalFixture(t, "remove-tree", mode === "legacy");
    if (mode === "legacy") {
      closeDatabase();
      rmSync(join(root, "gsd.db"));
      const entry = JSON.parse(readFileSync(mutation.journalPath, "utf8"));
      entry.legacyCleanup = true;
      writeFileSync(mutation.journalPath, JSON.stringify(entry));
    }
    const file = join(path, "user.bin");
    assert.throws(() => interrupt((method, args, handle) => {
      if (method !== "exchangePaths") return;
      handle.exchangePaths(args[0]!, args[1]!, args[2]!, args[3]!, args[4]!, args[5]!);

      throw new Error("swap finished");
    }), /swap finished/);
    if (mode === "late file") {
      assert.throws(() => interrupt((method, args) => {
        if ((method === "removeDirectory" || method === "removeFileViaGuardExact") && args[0] === mutation.logicalPath) {
          writeFileSync(file, userBytes);
          assert.equal(method, "removeDirectory");
        }
      }), /not empty|os error 145/i);
    } else {
      writeFileSync(file, userBytes);
      if (mode === "junction") {
        const outside = join(base, "outside");
        mkdirSync(outside);
        symlinkSync(outside, join(path, "link"), process.platform === "win32" ? "junction" : "dir");
        assert.throws(() => loadManagedProjectionPaths(base));
        assert.ok(scanProjectionRootStructure(base).some(item => item.logicalPath === mutation.logicalPath + "/link"));
        rmSync(join(path, "link"));
      } else {
        assert.throws(() => interrupt((method, args, handle) => {
          if (method !== "quarantineTree") return;
          handle.quarantineTree(args[0]!, args[1]!);
          throw new Error("moved");
        }), /moved/);
        if (mode === "recreated") mkdirSync(path);
      }
    }
    for (let i = 0; i < 2; i++) {
      loadManagedProjectionPaths(base);
      const rows = loadUnboundProjectionEvidence(base);
      const kept = rows.filter(row => existsSync(join(root, row.evidencePath, "user.bin")));
      assert.equal(kept.length, 1);
      assert.deepEqual(readFileSync(join(root, kept[0]!.evidencePath, "user.bin")), userBytes);
      assert.equal(existsSync(mutation.journalPath), false);
    }
  });
}

test("write guard restaging survives a crash before the new guard is created", (t) => {
  const { base, root, path, guard, mutation, interrupt } = journalFixture(t, "write", "reserved");
  assert.throws(() => interrupt(method => {
    if (method === "exchangePaths") throw new Error("exchange stopped");
  }), /exchange stopped/);
  writeFileSync(guard, userBytes);
  assert.throws(() => interrupt((method, args, handle) => {
    if (method !== "writeFile" || !args[0]!.endsWith(".json")) return;
    const journal = JSON.parse(String(args[1]));
    if (!journal.exchangeGuardPath || journal.exchangeGuardPath === mutation.exchangeGuardPath) return;
    handle.writeFile(args[0]!, Buffer.from(args[1]!));
    throw new Error("restage stopped");
  }), /restage stopped/);
  const journal = JSON.parse(readFileSync(mutation.journalPath, "utf8"));
  assert.equal(journal.exchangeGuardIdentity, null);
  assert.equal(journal.exchangeState, null);
  assert.equal(existsSync(join(root, journal.exchangeGuardPath)), false);
  for (let pass = 0; pass < 2; pass++) {
    loadManagedProjectionPaths(base);
    assert.equal(readFileSync(path, "utf8"), "new");
    assert.deepEqual(loadUnboundProjectionEvidence(base).map(row => row.evidencePath), [mutation.exchangeGuardPath]);
    assert.deepEqual(readFileSync(guard), userBytes);
  }
});

test("write guard refuses to move a replacement occupant of the placeholder", (t) => {
  const { base, root, path, mutation, interrupt } = journalFixture(t, "write", "reserved");
  const slot = join(root, mutation.temporaryPath!);
  assert.throws(() => interrupt((method, args, handle) => {
    if (method !== "exchangePaths") return;
    handle.exchangePaths(args[0]!, args[1]!, args[2]!, args[3]!, args[4]!, args[5]!);
    throw new Error("swap stopped");
  }), /swap stopped/);
  renameSync(slot, slot + ".saved");
  writeFileSync(slot, userBytes);
  assert.throws(() => loadManagedProjectionPaths(base), /placeholder identity changed/);
  assert.deepEqual(readFileSync(slot), userBytes);
  assert.equal(readFileSync(path, "utf8"), "new");
  assert.ok(existsSync(mutation.journalPath));
});

test("write guard retains bytes added to the initial publication placeholder", (t) => {
  const { base, root, path, mutation, interrupt } = journalFixture(t, "write", "reserved");
  interrupt(method => {
    if (method === "exchangePaths") writeFileSync(path, userBytes);
  });
  assert.equal(existsSync(mutation.journalPath), false);
  assert.equal(existsSync(join(root, mutation.temporaryPath!)), false);
  for (let pass = 0; pass < 2; pass++) {
    loadManagedProjectionPaths(base);
    assert.equal(readFileSync(path, "utf8"), "new");
    const rows = loadUnboundProjectionEvidence(base);
    assert.equal(rows.length, 1);
    assert.deepEqual(readFileSync(join(root, rows[0]!.evidencePath)), userBytes);
  }
});

test("write replay lists a moved exchange placeholder after its name is reused", (t) => {
  const f = prepareExchangeFixture("gsd-moved-guard-");
  t.after(() => {
    assert.equal(dirname(realpathSync(f.base)), realpathSync(tmpdir()));
    cleanupFixture(f.base);
  });
  writeExchangeJournal(f);
  const guard = join(f.rootPath, f.guardPath);
  const target = join(f.rootPath, f.logicalPath);
  const staging = join(f.rootPath, f.temporaryPath);
  const scratch = join(f.rootPath, "notes", "scratch");
  renameSync(target, scratch);
  renameSync(staging, target);
  renameSync(scratch, staging);
  const hex = createHash("sha256").update(`placeholder\0${f.guardPath}\0${f.guardIdentity}`).digest("hex");
  const token = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
  const moved = `notes/.gsd-projection-remove-${token}`;
  writeFileSync(guard, "saved");
  renameSync(guard, join(f.rootPath, moved));
  writeFileSync(guard, "new");
  for (let pass = 0; pass < 2; pass++) {
    assert.ok(loadManagedProjectionPaths(f.base).includes(f.logicalPath));
    assert.deepEqual(loadUnboundProjectionEvidence(f.base).map(e => e.evidencePath), [moved]);
    assert.equal(readFileSync(join(f.rootPath, moved), "utf8"), "saved");
    assert.equal(readFileSync(guard, "utf8"), "new");
  }
});

test("journal replay checks saved exchange paths before resuming", (t) => {
  const f = prepareExchangeFixture("gsd-journal-path-");
  t.after(() => cleanupFixture(f.base));
  writeExchangeJournal(f);
  const journal = JSON.parse(readFileSync(f.journalPath, "utf8"));
  journal.temporaryPath = journal.temporaryPath.replace("/", "\\");
  journal.replacementPath = `${journal.temporaryPath}.replaced`;
  journal.exchangeState.rightPath = journal.temporaryPath;
  writeFileSync(f.journalPath, JSON.stringify(journal));
  assert.throws(() => loadManagedProjectionPaths(f.base), /managed projection mutation is invalid/);
  assert.equal(readFileSync(join(f.rootPath, f.temporaryPath), "utf8"), "replacement\n");
});

function leftoverJournalCopy(t: TestContext) {
  const f = journalFixture(t, "write");
  const copy = join(dirname(f.mutation.journalPath), `.gsd-projection-tmp-${basename(f.mutation.journalPath)}-321-0`);
  return { ...f, copy };
}

for (const saved of [true, false]) {
  for (const bytes of ["", '{"operation":"v2-write",']) {
    test(`a journal copy of ${bytes.length} bytes that was never published does not block replay ${saved ? "with" : "without"} a saved entry`, (t) => {
      const { base, path, mutation, copy } = leftoverJournalCopy(t);
      if (!saved) rmSync(mutation.journalPath);
      writeFileSync(copy, bytes);
      for (let pass = 0; pass < 2; pass++) {
        assert.deepEqual(loadManagedProjectionPaths(base), saved ? ["notes/result.md"] : []);
        assert.equal(readFileSync(path, "utf8"), saved ? "new" : "original");
        assert.equal(existsSync(mutation.journalPath), false);
        assert.equal(readFileSync(copy, "utf8"), bytes);
        assert.deepEqual(loadUnboundProjectionEvidence(base), []);
      }
    });
  }
}

for (const kind of ["folder", "link", "other ending", "other id", "no counter"]) {
  test(`journal replay still stops at a leftover with ${kind}`, (t) => {
    const { base, root, path, mutation, copy } = leftoverJournalCopy(t);
    let name = copy;
    if (kind === "other ending") name += ".bak";
    if (kind === "other id") name = copy.replace("-tmp-", "-tmp-x");
    if (kind === "no counter") name = copy.replace(/-0$/u, "");
    if (kind === "folder") mkdirSync(name);
    else if (kind === "link") symlinkSync(join(root, "notes"), name, process.platform === "win32" ? "junction" : "dir");
    else writeFileSync(name, "keep");
    assert.throws(() => loadManagedProjectionPaths(base), /journal is invalid|unsupported/u);
    assert.ok(lstatSync(name));
    assert.ok(existsSync(mutation.journalPath));
    assert.equal(readFileSync(path, "utf8"), "original");
  });
}
