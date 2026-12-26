// Recovery-evidence resolution without the native projection lock, and
// interrupted-resolution retry (#2815, #2819). File Purpose: verifies that once
// the ProjectionRootIdentityLock health latch degrades the store to plain fs
// (#2489), file-scoped retained evidence stays fully resolvable through
// resolveUnboundProjectionEvidence (discard/preserve/restore) with the native
// path's byte-verification guarantees; that a resolving record from a crashed
// attempt stays enumerable and safely resolvable instead of poisoning the
// index; that a prepared native-mode resolution whose guard/exchange artifacts
// were removed converges on replay instead of wedging every managed open; and
// that an in-flight record abandoned by a deterministically failing native
// layer (#2819 — empty prepared placeholders left on disk) is finished in
// place under degraded semantics while an artifact holding bytes still
// requires the lock. The degraded cases run in native-enabled CI by tripping
// the real latch in process (and under GSD_NATIVE_DISABLE=1 they degrade
// naturally).

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  readdirSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";

import {
  _latchProjectionRootIdentityLockForTest,
  _resetProjectionRootIdentityLockHealthForTest,
  isProjectionRootIdentityLockAvailable,
} from "@gsd/native/file-identity";

import {
  _setUnboundEvidenceExchangeFaultForTest,
  _setUnboundEvidenceCopyFaultForTest,
  loadUnboundProjectionEvidence,
  loadUnboundProjectionEvidenceLockFree,
  previewUnboundProjectionEvidenceResolution,
  resolveUnboundProjectionEvidence,
  type UnboundProjectionEvidenceResolutionAction,
} from "../managed-projection-history.ts";

const nativeMode = isProjectionRootIdentityLockAvailable();

// With the addon present, trip the real health latch so every
// isProjectionRootIdentityLockAvailable() gate degrades exactly as it does
// after 3 consecutive transient failures; without it the store is already
// degraded. Reset afterwards so the latch never leaks between tests.
function degradeForTest(t: import("node:test").TestContext): void {
  if (isProjectionRootIdentityLockAvailable()) _latchProjectionRootIdentityLockForTest();
  t.after(() => _resetProjectionRootIdentityLockHealthForTest());
}

const REVIEWED = "reviewed evidence bytes\n";

interface EvidenceFixture {
  base: string;
  rootPath: string;
  logicalPath: string;
  evidencePath: string;
  evidenceId: string;
  contentDigest: string;
  indexPath: string;
}

// Seeds a retained file-scope evidence record the way the persisted index
// stores it, mirroring the engine's evidenceId/digest derivations.
function seedEvidenceFixture(prefix: string, directory = "notes"): EvidenceFixture {
  const base = mkdtempSync(join(tmpdir(), prefix));
  const rootPath = join(base, ".gsd");
  const logicalPath = `${directory}/result.md`;
  const evidencePath = `${directory}/.gsd-projection-remove-${randomUUID()}`;
  const indexPath = join(rootPath, "migration", "unbound-projection-evidence.json");
  mkdirSync(dirname(join(rootPath, evidencePath)), { recursive: true });
  writeFileSync(join(rootPath, evidencePath), REVIEWED);
  const stat = lstatSync(join(rootPath, evidencePath), { bigint: true });
  const evidenceId = `evidence:sha256:${createHash("sha256")
    .update(JSON.stringify({ evidencePath, kind: "quarantine", logicalPath, scope: "file" }))
    .digest("hex")}`;
  const contentDigest = `sha256:${createHash("sha256").update(REVIEWED).digest("hex")}`;
  mkdirSync(join(rootPath, "migration"), { recursive: true });
  writeFileSync(indexPath, `${JSON.stringify([{
    evidenceId,
    evidencePath,
    evidenceIdentity: `${stat.dev}:${stat.ino}`,
    contentDigest,
    kind: "quarantine",
    logicalPath,
    scope: "file",
    transition: "retained",
  }])}\n`);
  return { base, rootPath, logicalPath, evidencePath, evidenceId, contentDigest, indexPath };
}

function cleanupFixture(base: string): void {
  rmSync(base, { recursive: true, force: true });
}

// Seeds a retained canonical evidence record whose evidence IS the live
// projection file (evidencePath === logicalPath), the shape a retired
// identity-drifted mutation leaves for a managed projection (#2881).
function seedCanonicalFixture(prefix: string): EvidenceFixture {
  const base = mkdtempSync(join(tmpdir(), prefix));
  const rootPath = join(base, ".gsd");
  const logicalPath = "state.md";
  const indexPath = join(rootPath, "migration", "unbound-projection-evidence.json");
  mkdirSync(join(rootPath, "migration"), { recursive: true });
  writeFileSync(join(rootPath, logicalPath), REVIEWED);
  const stat = lstatSync(join(rootPath, logicalPath), { bigint: true });
  const evidenceId = `evidence:sha256:${createHash("sha256")
    .update(JSON.stringify({ evidencePath: logicalPath, kind: "canonical", logicalPath, scope: "file" }))
    .digest("hex")}`;
  writeFileSync(indexPath, `${JSON.stringify([{
    evidenceId,
    evidencePath: logicalPath,
    evidenceIdentity: `${stat.dev}:${stat.ino}`,
    contentDigest: `sha256:${createHash("sha256").update(REVIEWED).digest("hex")}`,
    kind: "canonical",
    logicalPath,
    scope: "file",
    transition: "retained",
  }])}\n`);
  return {
    base,
    rootPath,
    logicalPath,
    evidencePath: logicalPath,
    evidenceId,
    contentDigest: `sha256:${createHash("sha256").update(REVIEWED).digest("hex")}`,
    indexPath,
  };
}

function readIndex(base: string): Array<Record<string, unknown>> {
  return JSON.parse(readFileSync(
    join(base, ".gsd", "migration", "unbound-projection-evidence.json"),
    "utf8",
  )) as Array<Record<string, unknown>>;
}

test("degraded file-scope discard verifies the reviewed bytes before removal", (t) => {
  degradeForTest(t);
  const fixture = seedEvidenceFixture("gsd-evidence-plainfs-discard-");
  t.after(() => cleanupFixture(fixture.base));

  const preview = previewUnboundProjectionEvidenceResolution(
    fixture.base,
    fixture.evidenceId,
    "discard",
  );
  assert.equal(preview.destinationPath, null);

  // Bytes diverging from the reviewed content must refuse and survive.
  writeFileSync(join(fixture.rootPath, fixture.evidencePath), "tampered\n");
  assert.throws(
    () => resolveUnboundProjectionEvidence(
      fixture.base,
      fixture.evidenceId,
      "discard",
      preview.consent,
    ),
    /consent does not match the reviewed content/u,
  );
  assert.equal(readFileSync(join(fixture.rootPath, fixture.evidencePath), "utf8"), "tampered\n");
  assert.equal(loadUnboundProjectionEvidence(fixture.base).length, 1);

  // The exact reviewed bytes consent to the discard.
  writeFileSync(join(fixture.rootPath, fixture.evidencePath), REVIEWED);
  resolveUnboundProjectionEvidence(fixture.base, fixture.evidenceId, "discard", preview.consent);
  assert.equal(existsSync(join(fixture.rootPath, fixture.evidencePath)), false);
  assert.deepEqual(loadUnboundProjectionEvidence(fixture.base), []);
});

test("degraded restore republishes the reviewed bytes and resolves", (t) => {
  degradeForTest(t);
  const fixture = seedEvidenceFixture("gsd-evidence-plainfs-restore-");
  t.after(() => cleanupFixture(fixture.base));

  const destination = join(fixture.rootPath, fixture.logicalPath);
  // An occupied destination with different content refuses, unchanged.
  mkdirSync(join(fixture.rootPath, "notes"), { recursive: true });
  writeFileSync(destination, "current render\n");
  const blocked = previewUnboundProjectionEvidenceResolution(
    fixture.base,
    fixture.evidenceId,
    "restore",
  );
  assert.throws(
    () => resolveUnboundProjectionEvidence(
      fixture.base,
      fixture.evidenceId,
      "restore",
      blocked.consent,
    ),
    /destination already contains different content/u,
  );
  assert.equal(readFileSync(destination, "utf8"), "current render\n");
  assert.equal(existsSync(join(fixture.rootPath, fixture.evidencePath)), true);

  // With the target free, restore lands the reviewed bytes and retires the record.
  unlinkSync(destination);
  const preview = previewUnboundProjectionEvidenceResolution(
    fixture.base,
    fixture.evidenceId,
    "restore",
  );
  assert.equal(preview.destinationPath, fixture.logicalPath);
  resolveUnboundProjectionEvidence(fixture.base, fixture.evidenceId, "restore", preview.consent);
  assert.equal(readFileSync(destination, "utf8"), REVIEWED);
  assert.equal(existsSync(join(fixture.rootPath, fixture.evidencePath)), false);
  assert.deepEqual(loadUnboundProjectionEvidence(fixture.base), []);
});

test("degraded preserve retains the reviewed bytes under migration and resolves", (t) => {
  degradeForTest(t);
  const fixture = seedEvidenceFixture("gsd-evidence-plainfs-preserve-");
  t.after(() => cleanupFixture(fixture.base));

  const preview = previewUnboundProjectionEvidenceResolution(
    fixture.base,
    fixture.evidenceId,
    "preserve",
  );
  assert.match(preview.destinationPath ?? "", /^migration\/preserved-projection-evidence\//u);
  resolveUnboundProjectionEvidence(fixture.base, fixture.evidenceId, "preserve", preview.consent);
  assert.equal(
    readFileSync(join(fixture.rootPath, preview.destinationPath!), "utf8"),
    REVIEWED,
  );
  assert.equal(existsSync(join(fixture.rootPath, fixture.evidencePath)), false);
  assert.deepEqual(loadUnboundProjectionEvidence(fixture.base), []);
});

test("degraded canonical preserve retains a copy and keeps the projection in place (#2881)", (t) => {
  degradeForTest(t);
  const fixture = seedCanonicalFixture("gsd-evidence-plainfs-canonical-preserve-");
  t.after(() => cleanupFixture(fixture.base));

  const preview = previewUnboundProjectionEvidenceResolution(
    fixture.base,
    fixture.evidenceId,
    "preserve",
  );
  assert.match(preview.destinationPath ?? "", /^migration\/preserved-projection-evidence\//u);
  const before = lstatSync(join(fixture.rootPath, fixture.logicalPath), { bigint: true });
  resolveUnboundProjectionEvidence(fixture.base, fixture.evidenceId, "preserve", preview.consent);
  // The evidence IS the projection: preserve retains a verified copy and the
  // projection itself stays at its logical path, so the next assessment finds
  // the artifact where the database recorded it instead of reporting it
  // missing.
  assert.equal(
    readFileSync(join(fixture.rootPath, preview.destinationPath!), "utf8"),
    REVIEWED,
  );
  assert.equal(readFileSync(join(fixture.rootPath, fixture.logicalPath), "utf8"), REVIEWED);
  const after = lstatSync(join(fixture.rootPath, fixture.logicalPath), { bigint: true });
  assert.equal(`${after.dev}:${after.ino}`, `${before.dev}:${before.ino}`);
  assert.deepEqual(loadUnboundProjectionEvidence(fixture.base), []);
});

test("degraded canonical restore retires the record in place after verification", (t) => {
  degradeForTest(t);
  const base = mkdtempSync(join(tmpdir(), "gsd-evidence-plainfs-canonical-"));
  t.after(() => cleanupFixture(base));
  const rootPath = join(base, ".gsd");
  mkdirSync(join(rootPath, "migration"), { recursive: true });
  writeFileSync(join(rootPath, "state.md"), REVIEWED);
  const stat = lstatSync(join(rootPath, "state.md"), { bigint: true });
  const evidenceId = `evidence:sha256:${createHash("sha256")
    .update(JSON.stringify({ evidencePath: "state.md", kind: "canonical", logicalPath: "state.md", scope: "file" }))
    .digest("hex")}`;
  writeFileSync(join(rootPath, "migration", "unbound-projection-evidence.json"), `${JSON.stringify([{
    evidenceId,
    evidencePath: "state.md",
    evidenceIdentity: `${stat.dev}:${stat.ino}`,
    contentDigest: `sha256:${createHash("sha256").update(REVIEWED).digest("hex")}`,
    kind: "canonical",
    logicalPath: "state.md",
    scope: "file",
    transition: "retained",
  }])}\n`);

  const preview = previewUnboundProjectionEvidenceResolution(base, evidenceId, "restore");
  assert.equal(preview.destinationPath, "state.md");
  resolveUnboundProjectionEvidence(base, evidenceId, "restore", preview.consent);
  // The reviewed bytes stay in place; only the protecting record retires.
  assert.equal(readFileSync(join(rootPath, "state.md"), "utf8"), REVIEWED);
  assert.deepEqual(loadUnboundProjectionEvidence(base), []);
});

test("a canonical restore replay keeps the restored bytes in place", (t) => {
  degradeForTest(t);
  const base = mkdtempSync(join(tmpdir(), "gsd-evidence-plainfs-canonical-replay-"));
  t.after(() => cleanupFixture(base));
  const rootPath = join(base, ".gsd");
  mkdirSync(join(rootPath, "migration"), { recursive: true });
  writeFileSync(join(rootPath, "state.md"), REVIEWED);
  const stat = lstatSync(join(rootPath, "state.md"), { bigint: true });
  const digest = `sha256:${createHash("sha256").update(REVIEWED).digest("hex")}`;
  const evidenceId = `evidence:sha256:${createHash("sha256")
    .update(JSON.stringify({ evidencePath: "state.md", kind: "canonical", logicalPath: "state.md", scope: "file" }))
    .digest("hex")}`;
  // A crash after the deleting marker of a canonical restore: destination and
  // evidence path are the same file. The replay must retire the record
  // without unlinking the restored bytes it just verified.
  writeFileSync(join(rootPath, "migration", "unbound-projection-evidence.json"), `${JSON.stringify([{
    evidenceId,
    evidencePath: "state.md",
    evidenceIdentity: `${stat.dev}:${stat.ino}`,
    contentDigest: digest,
    kind: "canonical",
    logicalPath: "state.md",
    scope: "file",
    transition: "resolving",
    resolution: {
      action: "restore",
      currentIdentity: `${stat.dev}:${stat.ino}`,
      contentDigest: digest,
      destinationPath: "state.md",
      guardPath: ".gsd-projection-remove-11111111-2222-4333-8444-555555555555",
      guardIdentity: null,
      stagingPath: null,
      stagingIdentity: null,
      exchangePath: ".gsd-projection-exchange-11111111-2222-4333-8444-555555555555",
      exchangeIdentity: null,
      phase: "deleting",
    },
  }])}\n`);

  resolveUnboundProjectionEvidence(
    base,
    evidenceId,
    "restore",
    "consent is not re-asked for a replayed deletion",
  );
  assert.equal(readFileSync(join(rootPath, "state.md"), "utf8"), REVIEWED);
  assert.deepEqual(loadUnboundProjectionEvidence(base), []);
});

test("a degraded canonical preserve deleting marker replays without removing the projection (#2881)", (t) => {
  degradeForTest(t);
  const fixture = seedCanonicalFixture("gsd-evidence-plainfs-canonical-preserve-marker-");
  t.after(() => cleanupFixture(fixture.base));

  // Crash window of a pre-copy-lane canonical preserve: the verified copy is
  // published, the deleting marker persisted, the source unlink never ran.
  // The replay retires the record and keeps the projection in place.
  const destination = `migration/preserved-projection-evidence/${fixture.evidenceId.slice("evidence:sha256:".length)}`;
  mkdirSync(dirname(join(fixture.rootPath, destination)), { recursive: true });
  writeFileSync(join(fixture.rootPath, destination), REVIEWED);
  const stat = lstatSync(join(fixture.rootPath, fixture.logicalPath), { bigint: true });
  const entries = readIndex(fixture.base) as Array<Record<string, unknown>>;
  entries[0]!.transition = "resolving";
  entries[0]!.resolution = {
    action: "preserve",
    currentIdentity: `${stat.dev}:${stat.ino}`,
    contentDigest: fixture.contentDigest,
    destinationPath: destination,
    guardPath: `.gsd-projection-remove-11111111-2222-4333-8444-555555555555`,
    guardIdentity: null,
    stagingPath: null,
    stagingIdentity: null,
    exchangePath: `.gsd-projection-exchange-11111111-2222-4333-8444-555555555555`,
    exchangeIdentity: null,
    phase: "deleting",
  };
  writeFileSync(fixture.indexPath, `${JSON.stringify(entries)}\n`);

  resolveUnboundProjectionEvidence(
    fixture.base,
    fixture.evidenceId,
    "preserve",
    "consent is not re-asked for a replayed deletion",
  );
  assert.equal(readFileSync(join(fixture.rootPath, fixture.logicalPath), "utf8"), REVIEWED);
  assert.equal(readFileSync(join(fixture.rootPath, destination), "utf8"), REVIEWED);
  assert.deepEqual(loadUnboundProjectionEvidence(fixture.base), []);
});

test("the in-flight gate roots the exchange artifact under the projection root", (t) => {
  degradeForTest(t);
  const fixture = seedEvidenceFixture("gsd-evidence-plainfs-gate-root-");
  t.after(() => cleanupFixture(fixture.base));

  const exchangePath = `notes/.gsd-projection-exchange-${randomUUID()}`;
  writeFileSync(join(fixture.rootPath, exchangePath), "exchange placeholder\n");
  const pivotStat = lstatSync(join(fixture.rootPath, exchangePath), { bigint: true });
  const entries = readIndex(fixture.base) as Array<Record<string, unknown>>;
  entries[0]!.transition = "resolving";
  entries[0]!.resolution = {
    action: "discard",
    currentIdentity: entries[0]!.evidenceIdentity,
    contentDigest: entries[0]!.contentDigest,
    destinationPath: null,
    guardPath: `notes/.gsd-projection-remove-${randomUUID()}`,
    guardIdentity: null,
    stagingPath: null,
    stagingIdentity: null,
    exchangePath,
    exchangeIdentity: `${pivotStat.dev}:${pivotStat.ino}`,
    phase: "prepared",
  };
  writeFileSync(fixture.indexPath, `${JSON.stringify(entries)}\n`);

  assert.throws(
    () => resolveUnboundProjectionEvidence(
      fixture.base,
      fixture.evidenceId,
      "discard",
      "discard:sha256:0",
    ),
    /in-flight evidence resolution/u,
  );
  assert.equal(readFileSync(join(fixture.rootPath, fixture.evidencePath), "utf8"), REVIEWED);
});

for (const slot of ["exchange", "placeholder"]) {
  test(`evidence replay retains a user file in the ${slot} folder`, { skip: !nativeMode }, (t) => {
    const fixture = seedEvidenceFixture("gsd-retain-tree-");
    t.after(() => {
      _setUnboundEvidenceExchangeFaultForTest(null);
      cleanupFixture(fixture.base);
    });
    const source = join(fixture.rootPath, fixture.evidencePath);
    unlinkSync(source);
    mkdirSync(source);
    writeFileSync(join(source, "reviewed.txt"), REVIEWED);
    writeFileSync(fixture.indexPath, JSON.stringify([{
      evidencePath: fixture.evidencePath, evidenceIdentity: null,
      logicalPath: fixture.logicalPath, kind: "quarantine", scope: "tree", transition: "retained",
    }]));
    const preview = previewUnboundProjectionEvidenceResolution(fixture.base, fixture.evidencePath, "discard");
    _setUnboundEvidenceExchangeFaultForTest((exchange) => {
      if (slot === "placeholder") exchange();
      throw new Error("exchange crash");
    });
    assert.throws(() => resolveUnboundProjectionEvidence(
      fixture.base, fixture.evidencePath, "discard", preview.consent,
    ), /exchange crash/);
    _setUnboundEvidenceExchangeFaultForTest(null);
    const resolution = readIndex(fixture.base)[0]!.resolution as { exchangePath: string };
    const folder = slot === "exchange" ? join(fixture.rootPath, resolution.exchangePath) : source;
    const bytes = Buffer.from([0, 255, 31]);
    writeFileSync(join(folder, "user.bin"), bytes);
    for (let pass = 0; pass < 2; pass++) {
      const entries = loadUnboundProjectionEvidence(fixture.base);
      assert.equal(entries.length, 1);
      assert.equal(entries[0]!.transition, "retained");
      assert.equal(existsSync(source), false);
      assert.deepEqual(readFileSync(join(fixture.rootPath, entries[0]!.evidencePath, "user.bin")), bytes);
    }
  });
}

test("a mid-rotation missing guard placeholder is not re-prepared", { skip: !nativeMode }, (t) => {
  const fixture = seedEvidenceFixture("gsd-evidence-latch-midrotation-");
  t.after(() => cleanupFixture(fixture.base));

  // Windows rotation state: the guard placeholder was renamed into the pivot,
  // so the guard path is missing while the pivot holds its identity, and the
  // reviewed content is still at the evidence path. The engine resumes that
  // exchange itself; the heal must not re-prepare over it.
  const token = (label: string): string => {
    const hex = createHash("sha256").update(`${label}\0${fixture.evidenceId}`).digest("hex");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
  };
  const guardPath = `notes/.gsd-projection-remove-${token("guard")}`;
  const exchangePath = `notes/.gsd-projection-exchange-${token("exchange")}`;
  writeFileSync(join(fixture.rootPath, exchangePath), "guard placeholder bytes\n");
  const pivotStat = lstatSync(join(fixture.rootPath, exchangePath), { bigint: true });
  const entries = readIndex(fixture.base) as Array<Record<string, unknown>>;
  entries[0]!.transition = "resolving";
  entries[0]!.resolution = {
    action: "discard",
    currentIdentity: entries[0]!.evidenceIdentity,
    contentDigest: entries[0]!.contentDigest,
    destinationPath: null,
    guardPath,
    guardIdentity: `${pivotStat.dev}:${pivotStat.ino}`,
    stagingPath: null,
    stagingIdentity: null,
    exchangePath,
    exchangeIdentity: "1:1",
    phase: "prepared",
  };
  writeFileSync(fixture.indexPath, `${JSON.stringify(entries)}\n`);

  if (process.platform === "win32") {
    for (let pass = 0; pass < 2; pass++) {
      const retained = loadUnboundProjectionEvidence(fixture.base);
      assert.equal(retained.length, 1);
      assert.equal(readFileSync(join(fixture.rootPath, retained[0]!.evidencePath), "utf8"), "guard placeholder bytes\n");
      assert.equal(existsSync(join(fixture.rootPath, fixture.evidencePath)), false);
    }
    return;
  }
  // The engine cannot resume this triple on Unix (the rotation branch is
  // Windows-only), so the replay fails — but the heal must leave the
  // journaled identities untouched for the state the engine can resume.
  assert.throws(
    () => loadUnboundProjectionEvidence(fixture.base),
    /identity changed/u,
  );
  const replayed = readIndex(fixture.base) as Array<Record<string, unknown>>;
  assert.equal(replayed[0]!.transition, "resolving");
  assert.equal(
    (replayed[0]!.resolution as Record<string, unknown>).guardIdentity,
    `${pivotStat.dev}:${pivotStat.ino}`,
  );
  assert.equal(readFileSync(join(fixture.rootPath, fixture.evidencePath), "utf8"), REVIEWED);
});

test("an externally cleaned guard with an intact pivot replays to completion", { skip: !nativeMode }, (t) => {
  const fixture = seedEvidenceFixture("gsd-evidence-latch-cleaned-guard-");
  t.after(() => cleanupFixture(fixture.base));

  // External cleanup removed only the guard placeholder; the exchange pivot
  // still holds its own placeholder. That state is not a rotation state the
  // engine resumes (the pivot holds the exchange identity, not the guard's),
  // so the heal resets the guard identity and the exchange replays to
  // completion with a fresh guard placeholder.
  const token = (label: string): string => {
    const hex = createHash("sha256").update(`${label}\0${fixture.evidenceId}`).digest("hex");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
  };
  const guardPath = `notes/.gsd-projection-remove-${token("guard")}`;
  const exchangePath = `notes/.gsd-projection-exchange-${token("exchange")}`;
  writeFileSync(join(fixture.rootPath, exchangePath), "exchange placeholder bytes\n");
  const pivotStat = lstatSync(join(fixture.rootPath, exchangePath), { bigint: true });
  const entries = readIndex(fixture.base) as Array<Record<string, unknown>>;
  entries[0]!.transition = "resolving";
  entries[0]!.resolution = {
    action: "discard",
    currentIdentity: entries[0]!.evidenceIdentity,
    contentDigest: entries[0]!.contentDigest,
    destinationPath: null,
    guardPath,
    guardIdentity: "9:9",
    stagingPath: null,
    stagingIdentity: null,
    exchangePath,
    exchangeIdentity: `${pivotStat.dev}:${pivotStat.ino}`,
    phase: "prepared",
  };
  writeFileSync(fixture.indexPath, `${JSON.stringify(entries)}\n`);

  for (let pass = 0; pass < 2; pass++) {
    const retained = loadUnboundProjectionEvidence(fixture.base);
    assert.deepEqual(retained.map(entry => entry.evidencePath), [exchangePath]);
    assert.equal(existsSync(join(fixture.rootPath, fixture.evidencePath)), false);
    assert.equal(readFileSync(join(fixture.rootPath, exchangePath), "utf8"), "exchange placeholder bytes\n");
  }
});

test("a partially persisted heal re-resets the exchange identity on replay", { skip: !nativeMode }, (t) => {
  const fixture = seedEvidenceFixture("gsd-evidence-latch-partial-heal-");
  t.after(() => cleanupFixture(fixture.base));

  // Crash between the two heal reset persists: the guard identity was
  // already reset (null) while the exchange identity is still journaled.
  // There is no journaled exchange left to resume, so the replay must reset
  // the exchange identity too and converge in one pass.
  const entries = readIndex(fixture.base) as Array<Record<string, unknown>>;
  entries[0]!.transition = "resolving";
  entries[0]!.resolution = {
    action: "discard",
    currentIdentity: entries[0]!.evidenceIdentity,
    contentDigest: entries[0]!.contentDigest,
    destinationPath: null,
    guardPath: `notes/.gsd-projection-remove-${randomUUID()}`,
    guardIdentity: null,
    stagingPath: null,
    stagingIdentity: null,
    exchangePath: `notes/.gsd-projection-exchange-${randomUUID()}`,
    exchangeIdentity: "1:1",
    phase: "prepared",
  };
  writeFileSync(fixture.indexPath, `${JSON.stringify(entries)}\n`);

  assert.deepEqual(loadUnboundProjectionEvidence(fixture.base), []);
  assert.equal(existsSync(join(fixture.rootPath, fixture.evidencePath)), false);
  assert.deepEqual(readIndex(fixture.base), []);
});

test("native replay completes a plain-fs deleting marker and removes the reviewed source", { skip: !nativeMode }, (t) => {
  const fixture = seedEvidenceFixture("gsd-evidence-latch-marker-");
  t.after(() => cleanupFixture(fixture.base));

  // Crash window of a degraded discard: the deleting marker is persisted, the
  // unlink never ran. The next native recovery must remove the reviewed bytes
  // under the lock (not just retire the record and leak the file).
  const entries = readIndex(fixture.base) as Array<Record<string, unknown>>;
  entries[0]!.transition = "resolving";
  entries[0]!.resolution = {
    action: "discard",
    currentIdentity: entries[0]!.evidenceIdentity,
    contentDigest: entries[0]!.contentDigest,
    destinationPath: null,
    guardPath: `notes/.gsd-projection-remove-${randomUUID()}`,
    guardIdentity: null,
    stagingPath: null,
    stagingIdentity: null,
    exchangePath: `notes/.gsd-projection-exchange-${randomUUID()}`,
    exchangeIdentity: null,
    phase: "deleting",
  };
  writeFileSync(fixture.indexPath, `${JSON.stringify(entries)}\n`);

  assert.deepEqual(loadUnboundProjectionEvidence(fixture.base), []);
  assert.equal(existsSync(join(fixture.rootPath, fixture.evidencePath)), false);
  assert.deepEqual(readIndex(fixture.base), []);
});

test("a resolving record from a crashed attempt stays enumerable and resolvable while degraded", (t) => {
  degradeForTest(t);
  const fixture = seedEvidenceFixture("gsd-evidence-plainfs-resolving-");
  t.after(() => cleanupFixture(fixture.base));

  const entries = readIndex(fixture.base) as Array<Record<string, unknown>>;
  entries[0]!.transition = "resolving";
  entries[0]!.resolution = {
    action: "discard",
    currentIdentity: entries[0]!.evidenceIdentity,
    contentDigest: entries[0]!.contentDigest,
    destinationPath: null,
    guardPath: `notes/.gsd-projection-remove-${randomUUID()}`,
    guardIdentity: null,
    stagingPath: null,
    stagingIdentity: null,
    exchangePath: `notes/.gsd-projection-exchange-${randomUUID()}`,
    exchangeIdentity: null,
    phase: "prepared",
  };
  writeFileSync(fixture.indexPath, `${JSON.stringify(entries)}\n`);

  // Pre-#2815 the whole index read refused the record; now it lists.
  const listed = loadUnboundProjectionEvidence(fixture.base);
  assert.equal(listed.length, 1);
  assert.equal(listed[0]!.transition, "resolving");

  const preview = previewUnboundProjectionEvidenceResolution(
    fixture.base,
    fixture.evidenceId,
    "discard",
  );
  resolveUnboundProjectionEvidence(fixture.base, fixture.evidenceId, "discard", preview.consent);
  assert.equal(existsSync(join(fixture.rootPath, fixture.evidencePath)), false);
  assert.deepEqual(loadUnboundProjectionEvidence(fixture.base), []);
});

test("degraded resolution refuses a record mid-native-protocol instead of reviewing placeholders", (t) => {
  degradeForTest(t);
  const fixture = seedEvidenceFixture("gsd-evidence-plainfs-inflight-");
  t.after(() => cleanupFixture(fixture.base));

  const entries = readIndex(fixture.base) as Array<Record<string, unknown>>;
  const guardPath = `notes/.gsd-projection-remove-${randomUUID()}`;
  entries[0]!.transition = "resolving";
  entries[0]!.resolution = {
    action: "discard",
    currentIdentity: entries[0]!.evidenceIdentity,
    contentDigest: entries[0]!.contentDigest,
    destinationPath: null,
    guardPath,
    guardIdentity: entries[0]!.evidenceIdentity,
    stagingPath: null,
    stagingIdentity: null,
    exchangePath: `notes/.gsd-projection-exchange-${randomUUID()}`,
    exchangeIdentity: null,
    phase: "prepared",
  };
  writeFileSync(fixture.indexPath, `${JSON.stringify(entries)}\n`);
  // The prepared guard artifact still exists: the exchange window may hold the
  // real bytes there, so degraded resolution must refuse rather than review
  // the evidence path as if it were the content holder.
  writeFileSync(join(fixture.rootPath, guardPath), "prepared placeholder\n");

  assert.throws(
    () => resolveUnboundProjectionEvidence(
      fixture.base,
      fixture.evidenceId,
      "discard",
      "discard:sha256:0".repeat(8),
    ),
    /in-flight evidence resolution/u,
  );
  assert.equal(readFileSync(join(fixture.rootPath, fixture.evidencePath), "utf8"), REVIEWED);
});

test("degraded resolution finishes an in-flight record whose prepared placeholders are empty (#2819)", (t) => {
  degradeForTest(t);
  const fixture = seedEvidenceFixture("gsd-evidence-plainfs-abandoned-");
  t.after(() => cleanupFixture(fixture.base));

  // A native attempt on a deterministically failing host (#2355 os-error-32
  // family) re-prepares fresh empty placeholders and fails, leaving the record
  // resolving at "prepared" with journaled identities and empty placeholder
  // files on disk. An earlier restage also quarantined an exchange placeholder
  // for the same target, and the attempt published a control intent.
  const guardPath = `notes/.gsd-projection-remove-${randomUUID()}`;
  const exchangePath = `notes/.gsd-projection-exchange-${randomUUID()}`;
  writeFileSync(join(fixture.rootPath, guardPath), "");
  writeFileSync(join(fixture.rootPath, exchangePath), "");
  const quarantinedPath = `notes/.gsd-projection-exchange-${randomUUID()}`;
  writeFileSync(join(fixture.rootPath, quarantinedPath), "");
  mkdirSync(join(fixture.rootPath, "migration", "projection-mutations"), { recursive: true });
  writeFileSync(join(fixture.rootPath, "migration", "projection-mutations", ".gsd-control-result.json.intent.prepared"), "{}\n");
  const quarantinedStat = lstatSync(join(fixture.rootPath, quarantinedPath), { bigint: true });
  const quarantinedId = `evidence:sha256:${createHash("sha256")
    .update(JSON.stringify({ evidencePath: quarantinedPath, kind: "quarantine", logicalPath: fixture.logicalPath, scope: "file" }))
    .digest("hex")}`;
  const entries = readIndex(fixture.base) as Array<Record<string, unknown>>;
  entries[0]!.transition = "resolving";
  entries[0]!.resolution = {
    action: "discard",
    currentIdentity: entries[0]!.evidenceIdentity,
    contentDigest: entries[0]!.contentDigest,
    destinationPath: null,
    guardPath,
    guardIdentity: "12:34",
    stagingPath: null,
    stagingIdentity: null,
    exchangePath,
    exchangeIdentity: "56:78",
    phase: "prepared",
  };
  entries.push({
    evidenceId: quarantinedId,
    evidencePath: quarantinedPath,
    evidenceIdentity: `${quarantinedStat.dev}:${quarantinedStat.ino}`,
    contentDigest: `sha256:${createHash("sha256").update("").digest("hex")}`,
    kind: "quarantine",
    logicalPath: fixture.logicalPath,
    scope: "file",
    transition: "retained",
  });
  writeFileSync(fixture.indexPath, `${JSON.stringify(entries)}\n`);

  const preview = previewUnboundProjectionEvidenceResolution(
    fixture.base,
    fixture.evidenceId,
    "discard",
  );

  // The consent gate still byte-verifies the re-prepared resolution: bytes
  // diverging from the reviewed content refuse and mutate nothing.
  writeFileSync(join(fixture.rootPath, fixture.evidencePath), "tampered\n");
  assert.throws(
    () => resolveUnboundProjectionEvidence(fixture.base, fixture.evidenceId, "discard", preview.consent),
    /consent does not match the reviewed content/u,
  );
  assert.equal(existsSync(join(fixture.rootPath, guardPath)), true);
  assert.equal(existsSync(join(fixture.rootPath, exchangePath)), true);
  writeFileSync(join(fixture.rootPath, fixture.evidencePath), REVIEWED);

  resolveUnboundProjectionEvidence(fixture.base, fixture.evidenceId, "discard", preview.consent);
  assert.equal(existsSync(join(fixture.rootPath, fixture.evidencePath)), false);
  // The verified-empty placeholders of the abandoned attempt are cleaned.
  assert.equal(existsSync(join(fixture.rootPath, guardPath)), false);
  assert.equal(existsSync(join(fixture.rootPath, exchangePath)), false);

  // The companion quarantine record for the same target resolves right after,
  // leaving the index clear so the target is no longer conflict-blocked.
  const remaining = loadUnboundProjectionEvidence(fixture.base);
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0]!.evidencePath, quarantinedPath);
  const quarantinePreview = previewUnboundProjectionEvidenceResolution(fixture.base, quarantinedId, "discard");
  resolveUnboundProjectionEvidence(fixture.base, quarantinedId, "discard", quarantinePreview.consent);
  assert.equal(existsSync(join(fixture.rootPath, quarantinedPath)), false);
  assert.deepEqual(loadUnboundProjectionEvidence(fixture.base), []);
});

test("degraded resolution still refuses an in-flight record when a prepared artifact holds bytes", (t) => {
  degradeForTest(t);
  const refuseWith = (seedGuard: boolean, seedExchange: boolean, guardBytes: string, exchangeBytes: string): { fixture: EvidenceFixture; guardPath: string; exchangePath: string } => {
    const fixture = seedEvidenceFixture("gsd-evidence-plainfs-holds-bytes-");
    t.after(() => cleanupFixture(fixture.base));
    const guardPath = `notes/.gsd-projection-remove-${randomUUID()}`;
    const exchangePath = `notes/.gsd-projection-exchange-${randomUUID()}`;
    if (seedGuard) writeFileSync(join(fixture.rootPath, guardPath), guardBytes);
    if (seedExchange) writeFileSync(join(fixture.rootPath, exchangePath), exchangeBytes);
    const entries = readIndex(fixture.base) as Array<Record<string, unknown>>;
    entries[0]!.transition = "resolving";
    entries[0]!.resolution = {
      action: "discard",
      currentIdentity: entries[0]!.evidenceIdentity,
      contentDigest: entries[0]!.contentDigest,
      destinationPath: null,
      guardPath,
      guardIdentity: seedGuard ? "12:34" : null,
      stagingPath: null,
      stagingIdentity: null,
      exchangePath,
      exchangeIdentity: seedExchange ? "56:78" : null,
      phase: "prepared",
    };
    writeFileSync(fixture.indexPath, `${JSON.stringify(entries)}\n`);
    return { fixture, guardPath, exchangePath };
  };

  // A guard holding bytes may hold the reviewed content (copy-fallback or
  // rotation window): the lock is still required, and nothing is mutated.
  const guarded = refuseWith(true, false, "prepared placeholder\n", "");
  assert.throws(
    () => {
      const preview = previewUnboundProjectionEvidenceResolution(guarded.fixture.base, guarded.fixture.evidenceId, "discard");
      resolveUnboundProjectionEvidence(guarded.fixture.base, guarded.fixture.evidenceId, "discard", preview.consent);
    },
    /in-flight evidence resolution/u,
  );
  assert.equal(readFileSync(join(guarded.fixture.rootPath, guarded.fixture.evidencePath), "utf8"), REVIEWED);
  assert.equal(existsSync(join(guarded.fixture.rootPath, guarded.guardPath)), true);

  // A non-empty exchange pivot is the live rotation window: the reviewed bytes
  // may sit there mid-rename, so degraded resolution must refuse.
  const rotating = refuseWith(false, true, "", "pivot may hold the reviewed bytes\n");
  assert.throws(
    () => {
      const preview = previewUnboundProjectionEvidenceResolution(rotating.fixture.base, rotating.fixture.evidenceId, "discard");
      resolveUnboundProjectionEvidence(rotating.fixture.base, rotating.fixture.evidenceId, "discard", preview.consent);
    },
    /in-flight evidence resolution/u,
  );
  assert.equal(readFileSync(join(rotating.fixture.rootPath, rotating.fixture.evidencePath), "utf8"), REVIEWED);
  assert.equal(existsSync(join(rotating.fixture.rootPath, rotating.exchangePath)), true);
});

test("degraded tree-scope discard converges over empty directory placeholders and refuses occupied ones", (t) => {
  degradeForTest(t);
  const seedTree = (prefix: string): { base: string; rootPath: string; evidencePath: string; guardPath: string; exchangePath: string; evidenceId: string; indexPath: string } => {
    const base = mkdtempSync(join(tmpdir(), prefix));
    const rootPath = join(base, ".gsd");
    const logicalPath = "notes/result.md";
    const evidencePath = `notes/.gsd-projection-remove-${randomUUID()}`;
    const guardPath = `notes/.gsd-projection-remove-${randomUUID()}`;
    const exchangePath = `notes/.gsd-projection-exchange-${randomUUID()}`;
    const indexPath = join(rootPath, "migration", "unbound-projection-evidence.json");
    mkdirSync(join(rootPath, evidencePath), { recursive: true });
    mkdirSync(join(rootPath, guardPath), { recursive: true });
    mkdirSync(join(rootPath, exchangePath), { recursive: true });
    mkdirSync(dirname(indexPath), { recursive: true });
    const stat = lstatSync(join(rootPath, evidencePath), { bigint: true });
    const evidenceId = `evidence:sha256:${createHash("sha256")
      .update(JSON.stringify({ evidencePath, kind: "quarantine", logicalPath, scope: "tree" }))
      .digest("hex")}`;
    writeFileSync(indexPath, `${JSON.stringify([{
      evidenceId,
      evidencePath,
      evidenceIdentity: `${stat.dev}:${stat.ino}`,
      contentDigest: `sha256:${createHash("sha256").update("").digest("hex")}`,
      kind: "quarantine",
      logicalPath,
      scope: "tree",
      transition: "resolving",
      resolution: {
        action: "discard",
        currentIdentity: `${stat.dev}:${stat.ino}`,
        contentDigest: `sha256:${createHash("sha256").update("").digest("hex")}`,
        destinationPath: null,
        guardPath,
        guardIdentity: "12:34",
        stagingPath: null,
        stagingIdentity: null,
        exchangePath,
        exchangeIdentity: "56:78",
        phase: "prepared",
      },
    }])}\n`);
    return { base, rootPath, evidencePath, guardPath, exchangePath, evidenceId, indexPath };
  };

  // Empty directory placeholders cannot hold content: the abandoned tree
  // resolution finishes in place like the file-scope one.
  const empty = seedTree("gsd-evidence-plainfs-tree-empty-");
  t.after(() => cleanupFixture(empty.base));
  const emptyPreview = previewUnboundProjectionEvidenceResolution(empty.base, empty.evidenceId, "discard");
  resolveUnboundProjectionEvidence(empty.base, empty.evidenceId, "discard", emptyPreview.consent);
  assert.equal(existsSync(join(empty.rootPath, empty.evidencePath)), false);
  assert.equal(existsSync(join(empty.rootPath, empty.guardPath)), false);
  assert.equal(existsSync(join(empty.rootPath, empty.exchangePath)), false);
  assert.deepEqual(loadUnboundProjectionEvidence(empty.base), []);

  // A placeholder directory holding entries fails closed.
  const occupied = seedTree("gsd-evidence-plainfs-tree-occupied-");
  t.after(() => cleanupFixture(occupied.base));
  writeFileSync(join(occupied.rootPath, occupied.exchangePath, "child.md"), "maybe the reviewed bytes\n");
  assert.throws(
    () => {
      const preview = previewUnboundProjectionEvidenceResolution(occupied.base, occupied.evidenceId, "discard");
      resolveUnboundProjectionEvidence(occupied.base, occupied.evidenceId, "discard", preview.consent);
    },
    /in-flight evidence resolution/u,
  );
  assert.equal(existsSync(join(occupied.rootPath, occupied.evidencePath)), true);
});

test("an in-flight record with absent artifacts and journaled identities still converges degraded", (t) => {
  degradeForTest(t);
  // #2815 state: the placeholders were cleaned after the attempt (or the crash
  // landed after a prior degraded cleanup and before the deleting marker).
  // Journaled identities whose artifacts are absent must keep admitting the
  // degraded resolution — discard ...
  const discard = seedEvidenceFixture("gsd-evidence-plainfs-absent-");
  t.after(() => cleanupFixture(discard.base));
  const discardEntries = readIndex(discard.base) as Array<Record<string, unknown>>;
  discardEntries[0]!.transition = "resolving";
  discardEntries[0]!.resolution = {
    action: "discard",
    currentIdentity: discardEntries[0]!.evidenceIdentity,
    contentDigest: discardEntries[0]!.contentDigest,
    destinationPath: null,
    guardPath: `notes/.gsd-projection-remove-${randomUUID()}`,
    guardIdentity: "12:34",
    stagingPath: null,
    stagingIdentity: null,
    exchangePath: `notes/.gsd-projection-exchange-${randomUUID()}`,
    exchangeIdentity: "56:78",
    phase: "prepared",
  };
  writeFileSync(discard.indexPath, `${JSON.stringify(discardEntries)}\n`);
  const discardPreview = previewUnboundProjectionEvidenceResolution(discard.base, discard.evidenceId, "discard");
  resolveUnboundProjectionEvidence(discard.base, discard.evidenceId, "discard", discardPreview.consent);
  assert.equal(existsSync(join(discard.rootPath, discard.evidencePath)), false);
  assert.deepEqual(loadUnboundProjectionEvidence(discard.base), []);

  // ... and preserve publishes the reviewed bytes under migration the same way.
  const preserve = seedEvidenceFixture("gsd-evidence-plainfs-absent-preserve-");
  t.after(() => cleanupFixture(preserve.base));
  const preserveEntries = readIndex(preserve.base) as Array<Record<string, unknown>>;
  const preserveDestination = `migration/preserved-projection-evidence/${preserve.evidenceId.slice("evidence:sha256:".length)}`;
  preserveEntries[0]!.transition = "resolving";
  preserveEntries[0]!.resolution = {
    action: "preserve",
    currentIdentity: preserveEntries[0]!.evidenceIdentity,
    contentDigest: preserveEntries[0]!.contentDigest,
    destinationPath: preserveDestination,
    guardPath: `notes/.gsd-projection-remove-${randomUUID()}`,
    guardIdentity: "12:34",
    stagingPath: `migration/.gsd-projection-tmp-${randomUUID()}`,
    stagingIdentity: null,
    exchangePath: `notes/.gsd-projection-exchange-${randomUUID()}`,
    exchangeIdentity: "56:78",
    phase: "prepared",
  };
  writeFileSync(preserve.indexPath, `${JSON.stringify(preserveEntries)}\n`);
  const preservePreview = previewUnboundProjectionEvidenceResolution(preserve.base, preserve.evidenceId, "preserve");
  assert.equal(preservePreview.destinationPath, preserveDestination);
  resolveUnboundProjectionEvidence(preserve.base, preserve.evidenceId, "preserve", preservePreview.consent);
  assert.equal(readFileSync(join(preserve.rootPath, preserveDestination), "utf8"), REVIEWED);
  assert.equal(existsSync(join(preserve.rootPath, preserve.evidencePath)), false);
  assert.deepEqual(loadUnboundProjectionEvidence(preserve.base), []);
});

test("cleanup leaves a placeholder that a companion quarantine record still references", (t) => {
  degradeForTest(t);
  const fixture = seedEvidenceFixture("gsd-evidence-plainfs-shared-");
  t.after(() => cleanupFixture(fixture.base));

  // Interrupted restage: the protocol quarantined the exchange placeholder and
  // meant to randomize the resolution's exchange path, but the identity is
  // still null and the path still the shared one. The companion record owns
  // that artifact, so the stuck record's resolution must not remove it.
  const exchangePath = `notes/.gsd-projection-exchange-${randomUUID()}`;
  writeFileSync(join(fixture.rootPath, exchangePath), "");
  const companionStat = lstatSync(join(fixture.rootPath, exchangePath), { bigint: true });
  const companionId = `evidence:sha256:${createHash("sha256")
    .update(JSON.stringify({ evidencePath: exchangePath, kind: "quarantine", logicalPath: fixture.logicalPath, scope: "file" }))
    .digest("hex")}`;
  const entries = readIndex(fixture.base) as Array<Record<string, unknown>>;
  entries[0]!.transition = "resolving";
  entries[0]!.resolution = {
    action: "discard",
    currentIdentity: entries[0]!.evidenceIdentity,
    contentDigest: entries[0]!.contentDigest,
    destinationPath: null,
    guardPath: `notes/.gsd-projection-remove-${randomUUID()}`,
    guardIdentity: "12:34",
    stagingPath: null,
    stagingIdentity: null,
    exchangePath,
    exchangeIdentity: null,
    phase: "prepared",
  };
  entries.push({
    evidenceId: companionId,
    evidencePath: exchangePath,
    evidenceIdentity: `${companionStat.dev}:${companionStat.ino}`,
    contentDigest: `sha256:${createHash("sha256").update("").digest("hex")}`,
    kind: "quarantine",
    logicalPath: fixture.logicalPath,
    scope: "file",
    transition: "retained",
  });
  writeFileSync(fixture.indexPath, `${JSON.stringify(entries)}\n`);

  const preview = previewUnboundProjectionEvidenceResolution(fixture.base, fixture.evidenceId, "discard");
  resolveUnboundProjectionEvidence(fixture.base, fixture.evidenceId, "discard", preview.consent);
  assert.equal(existsSync(join(fixture.rootPath, fixture.evidencePath)), false);
  // The shared placeholder survives for its companion record.
  assert.equal(existsSync(join(fixture.rootPath, exchangePath)), true);
  const remaining = loadUnboundProjectionEvidence(fixture.base);
  assert.equal(remaining.length, 1);
  assert.equal(remaining[0]!.evidencePath, exchangePath);
  const companionPreview = previewUnboundProjectionEvidenceResolution(fixture.base, companionId, "discard");
  resolveUnboundProjectionEvidence(fixture.base, companionId, "discard", companionPreview.consent);
  assert.equal(existsSync(join(fixture.rootPath, exchangePath)), false);
  assert.deepEqual(loadUnboundProjectionEvidence(fixture.base), []);

  // Same shared path with a journal-bound (non-null) identity: the placeholder
  // is admitted (empty) but still not cleanup-eligible while its companion
  // quarantine record references it.
  const journalBound = seedEvidenceFixture("gsd-evidence-plainfs-shared-bound-");
  t.after(() => cleanupFixture(journalBound.base));
  const boundExchangePath = `notes/.gsd-projection-exchange-${randomUUID()}`;
  writeFileSync(join(journalBound.rootPath, boundExchangePath), "");
  const boundStat = lstatSync(join(journalBound.rootPath, boundExchangePath), { bigint: true });
  const boundCompanionId = `evidence:sha256:${createHash("sha256")
    .update(JSON.stringify({ evidencePath: boundExchangePath, kind: "quarantine", logicalPath: journalBound.logicalPath, scope: "file" }))
    .digest("hex")}`;
  const boundEntries = readIndex(journalBound.base) as Array<Record<string, unknown>>;
  boundEntries[0]!.transition = "resolving";
  boundEntries[0]!.resolution = {
    action: "discard",
    currentIdentity: boundEntries[0]!.evidenceIdentity,
    contentDigest: boundEntries[0]!.contentDigest,
    destinationPath: null,
    guardPath: `notes/.gsd-projection-remove-${randomUUID()}`,
    guardIdentity: null,
    stagingPath: null,
    stagingIdentity: null,
    exchangePath: boundExchangePath,
    exchangeIdentity: "56:78",
    phase: "prepared",
  };
  boundEntries.push({
    evidenceId: boundCompanionId,
    evidencePath: boundExchangePath,
    evidenceIdentity: `${boundStat.dev}:${boundStat.ino}`,
    contentDigest: `sha256:${createHash("sha256").update("").digest("hex")}`,
    kind: "quarantine",
    logicalPath: journalBound.logicalPath,
    scope: "file",
    transition: "retained",
  });
  writeFileSync(journalBound.indexPath, `${JSON.stringify(boundEntries)}\n`);
  const boundPreview = previewUnboundProjectionEvidenceResolution(journalBound.base, journalBound.evidenceId, "discard");
  resolveUnboundProjectionEvidence(journalBound.base, journalBound.evidenceId, "discard", boundPreview.consent);
  assert.equal(existsSync(join(journalBound.rootPath, journalBound.evidencePath)), false);
  assert.equal(existsSync(join(journalBound.rootPath, boundExchangePath)), true);
  const boundRemaining = loadUnboundProjectionEvidence(journalBound.base);
  assert.equal(boundRemaining.length, 1);
  const boundCompanionPreview = previewUnboundProjectionEvidenceResolution(journalBound.base, boundCompanionId, "discard");
  resolveUnboundProjectionEvidence(journalBound.base, boundCompanionId, "discard", boundCompanionPreview.consent);
  assert.equal(existsSync(join(journalBound.rootPath, boundExchangePath)), false);
  assert.deepEqual(loadUnboundProjectionEvidence(journalBound.base), []);
});

test("degraded resolution completes a persisted deleting marker idempotently", (t) => {
  degradeForTest(t);
  // Discard marker: the removal phase was persisted, the crash hit before the
  // unlink. The replay finishes both halves without fresh consent.
  const discard = seedEvidenceFixture("gsd-evidence-plainfs-marker-");
  t.after(() => cleanupFixture(discard.base));
  const entries = readIndex(discard.base) as Array<Record<string, unknown>>;
  entries[0]!.transition = "resolving";
  entries[0]!.resolution = {
    action: "discard",
    currentIdentity: entries[0]!.evidenceIdentity,
    contentDigest: entries[0]!.contentDigest,
    destinationPath: null,
    guardPath: `notes/.gsd-projection-remove-${randomUUID()}`,
    guardIdentity: null,
    stagingPath: null,
    stagingIdentity: null,
    exchangePath: `notes/.gsd-projection-exchange-${randomUUID()}`,
    exchangeIdentity: null,
    phase: "deleting",
  };
  writeFileSync(discard.indexPath, `${JSON.stringify(entries)}\n`);
  resolveUnboundProjectionEvidence(
    discard.base,
    discard.evidenceId,
    "discard",
    "consent is not re-asked for a replayed deletion",
  );
  assert.equal(existsSync(join(discard.rootPath, discard.evidencePath)), false);
  assert.deepEqual(loadUnboundProjectionEvidence(discard.base), []);

  // Preserve marker with a verified destination: the source goes, the
  // preserved copy stays. A changed destination refuses the completion.
  const preserve = seedEvidenceFixture("gsd-evidence-plainfs-marker-2-");
  t.after(() => cleanupFixture(preserve.base));
  const preservedRelative = "migration/preserved-projection-evidence/abc";
  mkdirSync(dirname(join(preserve.rootPath, preservedRelative)), { recursive: true });
  writeFileSync(join(preserve.rootPath, preservedRelative), REVIEWED);
  const preserveEntries = readIndex(preserve.base) as Array<Record<string, unknown>>;
  preserveEntries[0]!.transition = "resolving";
  preserveEntries[0]!.resolution = {
    action: "preserve",
    currentIdentity: preserveEntries[0]!.evidenceIdentity,
    contentDigest: preserveEntries[0]!.contentDigest,
    destinationPath: preservedRelative,
    guardPath: `notes/.gsd-projection-remove-${randomUUID()}`,
    guardIdentity: null,
    stagingPath: null,
    stagingIdentity: null,
    exchangePath: `notes/.gsd-projection-exchange-${randomUUID()}`,
    exchangeIdentity: null,
    phase: "deleting",
  };
  writeFileSync(preserve.indexPath, `${JSON.stringify(preserveEntries)}\n`);
  resolveUnboundProjectionEvidence(
    preserve.base,
    preserve.evidenceId,
    "preserve",
    "consent is not re-asked for a replayed deletion",
  );
  assert.equal(existsSync(join(preserve.rootPath, preserve.evidencePath)), false);
  assert.equal(readFileSync(join(preserve.rootPath, preservedRelative), "utf8"), REVIEWED);
  assert.deepEqual(loadUnboundProjectionEvidence(preserve.base), []);

  // A destination that no longer holds the reviewed bytes must stop the replay.
  const changed = seedEvidenceFixture("gsd-evidence-plainfs-marker-3-");
  t.after(() => cleanupFixture(changed.base));
  mkdirSync(dirname(join(changed.rootPath, preservedRelative)), { recursive: true });
  writeFileSync(join(changed.rootPath, preservedRelative), "rewritten elsewhere\n");
  const changedEntries = readIndex(changed.base) as Array<Record<string, unknown>>;
  changedEntries[0]!.transition = "resolving";
  changedEntries[0]!.resolution = {
    action: "preserve",
    currentIdentity: changedEntries[0]!.evidenceIdentity,
    contentDigest: changedEntries[0]!.contentDigest,
    destinationPath: preservedRelative,
    guardPath: `notes/.gsd-projection-remove-${randomUUID()}`,
    guardIdentity: null,
    stagingPath: null,
    stagingIdentity: null,
    exchangePath: `notes/.gsd-projection-exchange-${randomUUID()}`,
    exchangeIdentity: null,
    phase: "deleting",
  };
  writeFileSync(changed.indexPath, `${JSON.stringify(changedEntries)}\n`);
  assert.throws(
    () => resolveUnboundProjectionEvidence(
      changed.base,
      changed.evidenceId,
      "preserve",
      "consent is not re-asked for a replayed deletion",
    ),
    /completed destination changed/u,
  );
  assert.equal(readFileSync(join(changed.rootPath, changed.evidencePath), "utf8"), REVIEWED);
});

test("degraded tree-scope restrictions are unchanged (empty-tree discard only)", (t) => {
  degradeForTest(t);
  const base = mkdtempSync(join(tmpdir(), "gsd-evidence-plainfs-tree-"));
  t.after(() => cleanupFixture(base));
  const rootPath = join(base, ".gsd");
  const logicalPath = "notes/result.md";
  const indexPath = join(rootPath, "migration", "unbound-projection-evidence.json");

  const seedTreeEvidence = (evidencePath: string, occupied: boolean): string => {
    mkdirSync(join(rootPath, evidencePath), { recursive: true });
    if (occupied) writeFileSync(join(rootPath, evidencePath, "child.md"), "kept\n");
    const stat = lstatSync(join(rootPath, evidencePath), { bigint: true });
    const evidenceId = `evidence:sha256:${createHash("sha256")
      .update(JSON.stringify({ evidencePath, kind: "quarantine", logicalPath, scope: "tree" }))
      .digest("hex")}`;
    mkdirSync(join(rootPath, "migration"), { recursive: true });
    writeFileSync(indexPath, `${JSON.stringify([{
      evidenceId,
      evidencePath,
      evidenceIdentity: `${stat.dev}:${stat.ino}`,
      contentDigest: `sha256:${createHash("sha256").update(occupied ? "kept\n" : "").digest("hex")}`,
      kind: "quarantine",
      logicalPath,
      scope: "tree",
      transition: "retained",
    }])}\n`);
    return evidenceId;
  };

  // Non-empty tree discard and tree preserve/restore keep requiring the lock.
  const occupiedId = seedTreeEvidence(`notes/.gsd-projection-remove-${randomUUID()}`, true);
  const occupiedPreview = previewUnboundProjectionEvidenceResolution(base, occupiedId, "discard");
  assert.throws(
    () => resolveUnboundProjectionEvidence(base, occupiedId, "discard", occupiedPreview.consent),
    /required to discard non-empty evidence/u,
  );
  const occupiedPreserve = previewUnboundProjectionEvidenceResolution(base, occupiedId, "preserve");
  assert.throws(
    () => resolveUnboundProjectionEvidence(base, occupiedId, "preserve", occupiedPreserve.consent),
    /required to preserve or restore evidence/u,
  );
  assert.equal(loadUnboundProjectionEvidence(base).length, 1);

  // The historical allowance holds: an empty tree discards without the lock.
  const emptyId = seedTreeEvidence(`notes/.gsd-projection-remove-${randomUUID()}`, false);
  const emptyPreview = previewUnboundProjectionEvidenceResolution(base, emptyId, "discard");
  resolveUnboundProjectionEvidence(base, emptyId, "discard", emptyPreview.consent);
  // Only the occupied evidence directory remains on disk, and the index is clear.
  assert.equal(readdirSync(join(rootPath, "notes")).length, 1);
  assert.deepEqual(loadUnboundProjectionEvidence(base), []);
});

test("an interrupted native resolution whose artifacts vanished converges on replay", { skip: !nativeMode }, (t) => {
  const fixture = seedEvidenceFixture("gsd-evidence-latch-retry-");
  t.after(() => cleanupFixture(fixture.base));
  t.after(() => _setUnboundEvidenceExchangeFaultForTest(null));

  // Drive a real resolution and interrupt it the way the report describes:
  // the guard/exchange placeholders are prepared and persisted, then removed
  // by a one-time external cleanup before the exchange runs.
  const preview = previewUnboundProjectionEvidenceResolution(
    fixture.base,
    fixture.evidenceId,
    "discard",
  );
  let cleaned = false;
  _setUnboundEvidenceExchangeFaultForTest((exchange) => {
    if (!cleaned) {
      cleaned = true;
      const seeded = readIndex(fixture.base) as Array<Record<string, unknown>>;
      const resolution = seeded[0]!.resolution as { guardPath: string; exchangePath: string };
      unlinkSync(join(fixture.rootPath, resolution.guardPath));
      unlinkSync(join(fixture.rootPath, resolution.exchangePath));
    }
    exchange();
  });
  assert.throws(
    () => resolveUnboundProjectionEvidence(
      fixture.base,
      fixture.evidenceId,
      "discard",
      preview.consent,
    ),
    /identity changed/u,
  );
  // The attempt left the record resolving at "prepared" with identities
  // pointing at artifacts that no longer exist (read without a managed open,
  // which is exactly what used to replay the doomed exchange).
  const stuck = readIndex(fixture.base) as Array<Record<string, unknown>>;
  assert.equal(stuck[0]!.transition, "resolving");
  assert.equal((stuck[0]!.resolution as Record<string, unknown>).phase, "prepared");
  assert.equal(existsSync(join(fixture.rootPath, fixture.evidencePath)), true);

  // The next managed open must converge instead of replaying a doomed
  // exchange forever: the record resolves and the reviewed bytes go.
  assert.deepEqual(loadUnboundProjectionEvidence(fixture.base), []);
  assert.equal(existsSync(join(fixture.rootPath, fixture.evidencePath)), false);
  assert.deepEqual(readIndex(fixture.base), []);
});

test("a resolution whose target was rewritten after the attempt returns to review instead of wedging the root (#2856)", { skip: !nativeMode }, (t) => {
  // The reported sequence: a resolve attempt fails mid-protocol leaving an
  // in-flight canonical record plus an empty guard placeholder, then the same
  // projection is written again successfully (the readable-index behaviour),
  // so the target's identity on disk no longer matches the journaled
  // resolution. From then on every managed open replayed the doomed exchange
  // and threw the raw native identity error, so the retained rows could never
  // be listed or settled. A companion retained row models the other stuck
  // records of the same store.
  const base = mkdtempSync(join(tmpdir(), "gsd-evidence-native-drift-"));
  t.after(() => cleanupFixture(base));
  const rootPath = join(base, ".gsd");
  mkdirSync(join(rootPath, "notes"), { recursive: true });
  mkdirSync(join(rootPath, "migration"), { recursive: true });
  const PRE_VIOLATION = "pre-violation render\n";
  const REWRITTEN = "rewritten by a later successful write\n";
  writeFileSync(join(rootPath, "state.md"), REWRITTEN);
  const currentStat = lstatSync(join(rootPath, "state.md"), { bigint: true });
  // The stale journaled identity: a real-format dev:ino that is not the
  // rewritten target's (the pre-violation inode is gone).
  const migrationStat = lstatSync(join(rootPath, "migration"), { bigint: true });
  const staleIdentity = `${migrationStat.dev}:${migrationStat.ino}`;
  const evidenceId = `evidence:sha256:${createHash("sha256")
    .update(JSON.stringify({ evidencePath: "state.md", kind: "canonical", logicalPath: "state.md", scope: "file" }))
    .digest("hex")}`;
  const token = (label: string): string => {
    const hex = createHash("sha256").update(`${label}\0${evidenceId}`).digest("hex");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
  };
  const guardPath = `.gsd-projection-remove-${token("guard")}`;
  const exchangePath = `.gsd-projection-exchange-${token("exchange")}`;
  writeFileSync(join(rootPath, guardPath), "");
  const guardStat = lstatSync(join(rootPath, guardPath), { bigint: true });
  const companionPath = `notes/.gsd-projection-remove-${randomUUID()}`;
  writeFileSync(join(rootPath, companionPath), REVIEWED);
  const companionStat = lstatSync(join(rootPath, companionPath), { bigint: true });
  const companionId = `evidence:sha256:${createHash("sha256")
    .update(JSON.stringify({ evidencePath: companionPath, kind: "quarantine", logicalPath: "notes/result.md", scope: "file" }))
    .digest("hex")}`;
  writeFileSync(join(rootPath, "migration", "unbound-projection-evidence.json"), `${JSON.stringify([
    {
      evidenceId,
      evidencePath: "state.md",
      evidenceIdentity: staleIdentity,
      contentDigest: `sha256:${createHash("sha256").update(PRE_VIOLATION).digest("hex")}`,
      kind: "canonical",
      logicalPath: "state.md",
      scope: "file",
      transition: "resolving",
      resolution: {
        action: "restore",
        currentIdentity: staleIdentity,
        contentDigest: `sha256:${createHash("sha256").update(PRE_VIOLATION).digest("hex")}`,
        destinationPath: "state.md",
        guardPath,
        guardIdentity: `${guardStat.dev}:${guardStat.ino}`,
        stagingPath: `.gsd-projection-tmp-${token("staging")}`,
        stagingIdentity: null,
        exchangePath,
        exchangeIdentity: `${migrationStat.dev}:${migrationStat.ino}`,
        phase: "prepared",
      },
    },
    {
      evidenceId: companionId,
      evidencePath: companionPath,
      evidenceIdentity: `${companionStat.dev}:${companionStat.ino}`,
      contentDigest: `sha256:${createHash("sha256").update(REVIEWED).digest("hex")}`,
      kind: "quarantine",
      logicalPath: "notes/result.md",
      scope: "file",
      transition: "retained",
    },
  ])}\n`);

  // The whole root is listing-reachable again, including for the companion
  // row (pre-fix this throws the raw journaled-exchange identity error).
  const listed = loadUnboundProjectionEvidence(base);
  assert.equal(listed.length, 2);

  // The drifted record returned to review over the CURRENT bytes; the
  // verified-empty guard placeholder of the abandoned attempt is gone.
  const seeded = readIndex(base) as Array<Record<string, unknown>>;
  const converted = seeded.find((entry) => entry.evidencePath === "state.md") as Record<string, unknown>;
  assert.equal(converted.transition, "retained");
  assert.equal(converted.resolution, undefined);
  assert.equal(converted.evidenceIdentity, `${currentStat.dev}:${currentStat.ino}`);
  assert.equal(
    converted.contentDigest,
    `sha256:${createHash("sha256").update(REWRITTEN).digest("hex")}`,
  );
  assert.equal(existsSync(join(rootPath, guardPath)), false);

  // The consented settlement routes work again on both records: the canonical
  // restore retires the record in place over the current bytes ...
  const restorePreview = previewUnboundProjectionEvidenceResolution(base, evidenceId, "restore");
  resolveUnboundProjectionEvidence(base, evidenceId, "restore", restorePreview.consent);
  assert.equal(readFileSync(join(rootPath, "state.md"), "utf8"), REWRITTEN);
  // ... and the companion quarantine row discards.
  const discardPreview = previewUnboundProjectionEvidenceResolution(base, companionId, "discard");
  resolveUnboundProjectionEvidence(base, companionId, "discard", discardPreview.consent);
  assert.equal(existsSync(join(rootPath, companionPath)), false);
  assert.deepEqual(loadUnboundProjectionEvidence(base), []);
});

test("a drifted resolution whose guard holds the moved bytes retains them as their own record (#2856)", { skip: !nativeMode }, (t) => {
  const fixture = seedEvidenceFixture("gsd-evidence-native-drift-guard-");
  t.after(() => cleanupFixture(fixture.base));

  // Drive a real resolution and interrupt it after the exchange moved the
  // reviewed bytes into the guard, then model the later successful write to
  // the staged artifact: the evidence path holds other content under a new
  // identity while the journaled exchange can no longer complete.
  const preview = previewUnboundProjectionEvidenceResolution(
    fixture.base,
    fixture.evidenceId,
    "discard",
  );
  let crashed = false;
  _setUnboundEvidenceExchangeFaultForTest((exchange) => {
    exchange();
    if (!crashed) {
      crashed = true;
      throw new Error("crashed after the exchange moved the reviewed bytes");
    }
  });
  assert.throws(
    () => resolveUnboundProjectionEvidence(
      fixture.base,
      fixture.evidenceId,
      "discard",
      preview.consent,
    ),
    /crashed after the exchange/u,
  );
  const resolution = (readIndex(fixture.base)[0]!.resolution as { guardPath: string }).guardPath;
  // The later write lands the way a readable-index publication does: a fresh
  // file prepared beside the old node and renamed into place, so the identity
  // changes (an in-place truncation would keep the placeholder's inode and
  // converge as a completed exchange; recreating after an unlink races the
  // filesystem's inode reuse). Preparing the replacement while the placeholder
  // still exists guarantees a distinct inode on every filesystem.
  const REWRITTEN = "rewritten staged artifact\n";
  const placeholderPath = join(fixture.rootPath, fixture.evidencePath);
  const stagedPath = `${placeholderPath}.rewritten-staged`;
  writeFileSync(stagedPath, REWRITTEN);
  const placeholderStat = lstatSync(placeholderPath, { bigint: true });
  rmSync(placeholderPath);
  renameSync(stagedPath, placeholderPath);
  const rewrittenStat = lstatSync(placeholderPath, { bigint: true });
  assert.notEqual(`${rewrittenStat.dev}:${rewrittenStat.ino}`, `${placeholderStat.dev}:${placeholderStat.ino}`);

  // Pre-fix this throws the raw journaled-exchange identity error on every
  // managed open; post-fix the record returns to review and the moved bytes
  // become their own retained record instead of being stranded untracked.
  const listed = loadUnboundProjectionEvidence(fixture.base);
  assert.equal(listed.length, 2);
  const converted = listed.find((entry) => entry.evidencePath === fixture.evidencePath)!;
  assert.equal(converted.transition, "retained");
  assert.equal(converted.resolution, undefined);
  assert.equal(converted.evidenceIdentity, `${rewrittenStat.dev}:${rewrittenStat.ino}`);
  const moved = listed.find((entry) => entry.evidencePath === resolution)!;
  assert.equal(moved.transition, "retained");
  assert.equal(moved.kind, "quarantine");
  assert.equal(
    moved.contentDigest,
    `sha256:${createHash("sha256").update(REVIEWED).digest("hex")}`,
  );

  // Both records settle: the moved reviewed bytes discard, then the rewritten
  // staged artifact does too.
  const movedPreview = previewUnboundProjectionEvidenceResolution(fixture.base, moved.evidenceId, "discard");
  resolveUnboundProjectionEvidence(fixture.base, moved.evidenceId, "discard", movedPreview.consent);
  assert.equal(existsSync(join(fixture.rootPath, resolution)), false);
  const convertedPreview = previewUnboundProjectionEvidenceResolution(fixture.base, converted.evidenceId, "discard");
  resolveUnboundProjectionEvidence(fixture.base, converted.evidenceId, "discard", convertedPreview.consent);
  assert.equal(existsSync(join(fixture.rootPath, fixture.evidencePath)), false);
  assert.deepEqual(loadUnboundProjectionEvidence(fixture.base), []);
});

test("a rotated empty occupant is retained instead of refusing the conversion (#2856)", { skip: !nativeMode }, (t) => {
  // The exchange rotated further than the journal recorded: the guard path
  // now holds an EMPTY node under a different identity (the rotated original
  // evidence was an empty file), so the journal-bound removal identity no
  // longer matches. The conversion must retain the occupant instead of
  // refusing, or the root stays wedged behind the drifted record.
  const base = mkdtempSync(join(tmpdir(), "gsd-evidence-native-drift-rotated-"));
  t.after(() => cleanupFixture(base));
  const rootPath = join(base, ".gsd");
  mkdirSync(join(rootPath, "migration"), { recursive: true });
  const REWRITTEN = "rewritten by a later successful write\n";
  writeFileSync(join(rootPath, "state.md"), REWRITTEN);
  const currentStat = lstatSync(join(rootPath, "state.md"), { bigint: true });
  const migrationStat = lstatSync(join(rootPath, "migration"), { bigint: true });
  const staleIdentity = `${migrationStat.dev}:${migrationStat.ino}`;
  const evidenceId = `evidence:sha256:${createHash("sha256")
    .update(JSON.stringify({ evidencePath: "state.md", kind: "canonical", logicalPath: "state.md", scope: "file" }))
    .digest("hex")}`;
  const token = (label: string): string => {
    const hex = createHash("sha256").update(`${label}\0${evidenceId}`).digest("hex");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
  };
  const guardPath = `.gsd-projection-remove-${token("guard")}`;
  writeFileSync(join(rootPath, guardPath), "");
  const rotatedStat = lstatSync(join(rootPath, guardPath), { bigint: true });
  writeFileSync(join(rootPath, "migration", "unbound-projection-evidence.json"), `${JSON.stringify([{
    evidenceId,
    evidencePath: "state.md",
    evidenceIdentity: staleIdentity,
    contentDigest: `sha256:${createHash("sha256").update("pre-violation\n").digest("hex")}`,
    kind: "canonical",
    logicalPath: "state.md",
    scope: "file",
    transition: "resolving",
    resolution: {
      action: "restore",
      currentIdentity: staleIdentity,
      contentDigest: `sha256:${createHash("sha256").update("pre-violation\n").digest("hex")}`,
      destinationPath: "state.md",
      guardPath,
      // The journaled guard identity no longer matches the rotated occupant.
      guardIdentity: staleIdentity,
      stagingPath: `.gsd-projection-tmp-${token("staging")}`,
      stagingIdentity: null,
      exchangePath: `.gsd-projection-exchange-${token("exchange")}`,
      exchangeIdentity: staleIdentity,
      phase: "prepared",
    },
  }])}\n`);

  // The conversion completes: the record returns to review and the rotated
  // empty occupant becomes its own retained record instead of refusing.
  assert.equal(loadUnboundProjectionEvidence(base).length, 2);
  const seeded = readIndex(base) as Array<Record<string, unknown>>;
  const converted = seeded.find((entry) => entry.evidencePath === "state.md") as Record<string, unknown>;
  assert.equal(converted.transition, "retained");
  const occupant = seeded.find((entry) => entry.evidencePath === guardPath) as Record<string, unknown>;
  assert.equal(occupant.transition, "retained");
  assert.equal(occupant.contentDigest, `sha256:${createHash("sha256").update("").digest("hex")}`);
  assert.equal(existsSync(join(rootPath, guardPath)), true);

  // Both records settle: the empty occupant discards, then the canonical
  // restore retires the converted record in place over the current bytes.
  const occupantPreview = previewUnboundProjectionEvidenceResolution(base, occupant.evidenceId as string, "discard");
  resolveUnboundProjectionEvidence(base, occupant.evidenceId as string, "discard", occupantPreview.consent);
  assert.equal(existsSync(join(rootPath, guardPath)), false);
  const restorePreview = previewUnboundProjectionEvidenceResolution(base, evidenceId, "restore");
  resolveUnboundProjectionEvidence(base, evidenceId, "restore", restorePreview.consent);
  assert.equal(readFileSync(join(rootPath, "state.md"), "utf8"), REWRITTEN);
  assert.deepEqual(loadUnboundProjectionEvidence(base), []);
});

test("two drifted records convert in one pass without duplicating retained rows (#2856)", { skip: !nativeMode }, (t) => {
  const seedDrifted = (base: string, target: string, guardBytes: string): void => {
    const rootPath = join(base, ".gsd");
    const migrationStat = lstatSync(join(rootPath, "migration"), { bigint: true });
    const staleIdentity = `${migrationStat.dev}:${migrationStat.ino}`;
    writeFileSync(join(rootPath, target), `rewritten ${target}\n`);
    const evidenceId = `evidence:sha256:${createHash("sha256")
      .update(JSON.stringify({ evidencePath: target, kind: "canonical", logicalPath: target, scope: "file" }))
      .digest("hex")}`;
    const token = (label: string): string => {
      const hex = createHash("sha256").update(`${label}\0${evidenceId}`).digest("hex");
      return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
    };
    const guardPath = `.gsd-projection-remove-${token("guard")}`;
    writeFileSync(join(rootPath, guardPath), guardBytes);
    const guardStat = lstatSync(join(rootPath, guardPath), { bigint: true });
    const index = join(rootPath, "migration", "unbound-projection-evidence.json");
    const entries = existsSync(index)
      ? JSON.parse(readFileSync(index, "utf8")) as Array<Record<string, unknown>>
      : [];
    entries.push({
      evidenceId,
      evidencePath: target,
      evidenceIdentity: staleIdentity,
      contentDigest: `sha256:${createHash("sha256").update("pre-violation\n").digest("hex")}`,
      kind: "canonical",
      logicalPath: target,
      scope: "file",
      transition: "resolving",
      resolution: {
        action: "restore",
        currentIdentity: staleIdentity,
        contentDigest: `sha256:${createHash("sha256").update("pre-violation\n").digest("hex")}`,
        destinationPath: target,
        guardPath,
        guardIdentity: `${guardStat.dev}:${guardStat.ino}`,
        stagingPath: `.gsd-projection-tmp-${token("staging")}`,
        stagingIdentity: null,
        exchangePath: `.gsd-projection-exchange-${token("exchange")}`,
        exchangeIdentity: staleIdentity,
        phase: "prepared",
      },
    });
    writeFileSync(index, `${JSON.stringify(entries)}\n`);
  };
  const base = mkdtempSync(join(tmpdir(), "gsd-evidence-native-drift-two-"));
  t.after(() => cleanupFixture(base));
  mkdirSync(join(base, ".gsd", "migration"), { recursive: true });
  seedDrifted(base, "state.md", "moved bytes one\n");
  seedDrifted(base, "project.md", "moved bytes two\n");

  // One recovery pass converts both records and retains both moved-byte
  // guards exactly once: four distinct rows, no duplicate companions.
  const listed = loadUnboundProjectionEvidence(base);
  assert.equal(listed.length, 4);
  assert.equal(new Set(listed.map((entry) => entry.evidenceId)).size, 4);
  const index = JSON.parse(
    readFileSync(join(base, ".gsd", "migration", "unbound-projection-evidence.json"), "utf8"),
  ) as Array<Record<string, unknown>>;
  assert.equal(index.length, 4);
});

test("a completed exchange replays idempotently instead of being re-prepared", { skip: !nativeMode }, (t) => {
  const fixture = seedEvidenceFixture("gsd-evidence-latch-exchanged-");
  t.after(() => cleanupFixture(fixture.base));
  t.after(() => _setUnboundEvidenceExchangeFaultForTest(null));

  // Crash in the window after the exchange consumed its pivot but before the
  // JS persisted the new phase: the content already sits at the guard path and
  // the exchange path is gone. The replay must recognize the completed state
  // and finish, not re-prepare over it (#2815 codex finding).
  const preview = previewUnboundProjectionEvidenceResolution(
    fixture.base,
    fixture.evidenceId,
    "discard",
  );
  let crashed = false;
  _setUnboundEvidenceExchangeFaultForTest((exchange) => {
    exchange();
    if (!crashed) {
      crashed = true;
      throw new Error("crashed after the exchange consumed its pivot");
    }
  });
  assert.throws(
    () => resolveUnboundProjectionEvidence(
      fixture.base,
      fixture.evidenceId,
      "discard",
      preview.consent,
    ),
    /crashed after the exchange/u,
  );
  const exchanged = readIndex(fixture.base) as Array<Record<string, unknown>>;
  assert.equal(exchanged[0]!.transition, "resolving");

  assert.deepEqual(loadUnboundProjectionEvidence(fixture.base), []);
  assert.equal(existsSync(join(fixture.rootPath, fixture.evidencePath)), false);
});

for (const action of ["discard", "preserve", "restore"] as const satisfies readonly UnboundProjectionEvidenceResolutionAction[]) {
  test(`native ${action} resolution is unchanged`, { skip: !nativeMode }, (t) => {
    const fixture = seedEvidenceFixture(`gsd-evidence-native-${action}-`);
    t.after(() => cleanupFixture(fixture.base));

    const preview = previewUnboundProjectionEvidenceResolution(
      fixture.base,
      fixture.evidenceId,
      action,
    );
    resolveUnboundProjectionEvidence(fixture.base, fixture.evidenceId, action, preview.consent);
    if (action === "discard") {
      assert.equal(existsSync(join(fixture.rootPath, fixture.evidencePath)), false);
    } else {
      const landed = action === "restore"
        ? join(fixture.rootPath, fixture.logicalPath)
        : join(fixture.rootPath, preview.destinationPath!);
      assert.equal(readFileSync(landed, "utf8"), REVIEWED);
      assert.equal(existsSync(join(fixture.rootPath, fixture.evidencePath)), false);
    }
    assert.deepEqual(loadUnboundProjectionEvidence(fixture.base), []);
  });
}

test("native canonical preserve retains a copy and keeps the projection in place (#2881)", { skip: !nativeMode }, (t) => {
  const fixture = seedCanonicalFixture("gsd-evidence-native-canonical-preserve-");
  t.after(() => cleanupFixture(fixture.base));

  const preview = previewUnboundProjectionEvidenceResolution(
    fixture.base,
    fixture.evidenceId,
    "preserve",
  );
  assert.match(preview.destinationPath ?? "", /^migration\/preserved-projection-evidence\//u);
  const before = lstatSync(join(fixture.rootPath, fixture.logicalPath), { bigint: true });
  resolveUnboundProjectionEvidence(fixture.base, fixture.evidenceId, "preserve", preview.consent);
  // The preserved copy is byte-identical to the reviewed evidence, the
  // projection itself never leaves its logical path (same identity — not a
  // move), and the record retires so the next assessment is clean instead of
  // reporting the projection missing.
  assert.equal(readFileSync(join(fixture.rootPath, preview.destinationPath!), "utf8"), REVIEWED);
  assert.equal(readFileSync(join(fixture.rootPath, fixture.logicalPath), "utf8"), REVIEWED);
  const after = lstatSync(join(fixture.rootPath, fixture.logicalPath), { bigint: true });
  assert.equal(`${after.dev}:${after.ino}`, `${before.dev}:${before.ino}`);
  assert.deepEqual(loadUnboundProjectionEvidence(fixture.base), []);
});

test("an interrupted native canonical preserve replays to a copy without consuming the projection (#2881)", { skip: !nativeMode }, (t) => {
  const fixture = seedCanonicalFixture("gsd-evidence-native-canonical-preserve-replay-");
  t.after(() => cleanupFixture(fixture.base));

  // Crash between preparing the resolution and the copy: the replay must
  // publish the verified copy from the still-intact evidence path instead of
  // running the move protocol that unships the projection.
  const destination = `migration/preserved-projection-evidence/${fixture.evidenceId.slice("evidence:sha256:".length)}`;
  const stat = lstatSync(join(fixture.rootPath, fixture.logicalPath), { bigint: true });
  const entries = readIndex(fixture.base) as Array<Record<string, unknown>>;
  entries[0]!.transition = "resolving";
  entries[0]!.resolution = {
    action: "preserve",
    currentIdentity: `${stat.dev}:${stat.ino}`,
    contentDigest: fixture.contentDigest,
    destinationPath: destination,
    phase: "prepared",
  };
  writeFileSync(fixture.indexPath, `${JSON.stringify(entries)}\n`);

  assert.deepEqual(loadUnboundProjectionEvidence(fixture.base), []);
  assert.equal(readFileSync(join(fixture.rootPath, destination), "utf8"), REVIEWED);
  assert.equal(readFileSync(join(fixture.rootPath, fixture.logicalPath), "utf8"), REVIEWED);
});

test("a legacy canonical preserve with prepared placeholders copies without leaving them behind (#2881)", { skip: !nativeMode }, (t) => {
  const fixture = seedCanonicalFixture("gsd-evidence-native-canonical-preserve-legacy-");
  t.after(() => cleanupFixture(fixture.base));

  // A pre-fix attempt persisted its guard/exchange placeholders (empty) and
  // crashed while the reviewed source was still intact. The copy must
  // reconcile those placeholders first: a leftover guard at the journaled
  // path would make a replay of the published phase treat it as the move
  // protocol's source instead of the completed destination.
  const guardPath = ".gsd-projection-remove-11111111-2222-4333-8444-555555555555";
  const exchangePath = ".gsd-projection-exchange-11111111-2222-4333-8444-555555555555";
  writeFileSync(join(fixture.rootPath, guardPath), "");
  writeFileSync(join(fixture.rootPath, exchangePath), "");
  const guardStat = lstatSync(join(fixture.rootPath, guardPath), { bigint: true });
  const exchangeStat = lstatSync(join(fixture.rootPath, exchangePath), { bigint: true });
  const sourceStat = lstatSync(join(fixture.rootPath, fixture.logicalPath), { bigint: true });
  const destination = `migration/preserved-projection-evidence/${fixture.evidenceId.slice("evidence:sha256:".length)}`;
  const entries = readIndex(fixture.base) as Array<Record<string, unknown>>;
  entries[0]!.transition = "resolving";
  entries[0]!.resolution = {
    action: "preserve",
    currentIdentity: `${sourceStat.dev}:${sourceStat.ino}`,
    contentDigest: fixture.contentDigest,
    destinationPath: destination,
    guardPath,
    guardIdentity: `${guardStat.dev}:${guardStat.ino}`,
    stagingIdentity: null,
    exchangePath,
    exchangeIdentity: `${exchangeStat.dev}:${exchangeStat.ino}`,
    phase: "prepared",
  };
  writeFileSync(fixture.indexPath, `${JSON.stringify(entries)}\n`);

  assert.deepEqual(loadUnboundProjectionEvidence(fixture.base), []);
  assert.equal(existsSync(join(fixture.rootPath, guardPath)), false);
  assert.equal(existsSync(join(fixture.rootPath, exchangePath)), false);
  assert.equal(readFileSync(join(fixture.rootPath, destination), "utf8"), REVIEWED);
  assert.equal(readFileSync(join(fixture.rootPath, fixture.logicalPath), "utf8"), REVIEWED);
});

test("a same-inode edit of a prepared canonical preserve returns the record to review, not to the move protocol (#2881)", { skip: !nativeMode }, (t) => {
  const fixture = seedCanonicalFixture("gsd-evidence-native-canonical-preserve-drift-");
  t.after(() => cleanupFixture(fixture.base));

  // An in-place edit keeps the inode, so the identity gate alone cannot see
  // the drift: the digest check must return the unconsumed source to review
  // instead of letting the move protocol consume the projection and re-file
  // the edited bytes as quarantine evidence.
  const edited = "edited in place after review\n";
  writeFileSync(join(fixture.rootPath, fixture.logicalPath), edited);
  const stat = lstatSync(join(fixture.rootPath, fixture.logicalPath), { bigint: true });
  const destination = `migration/preserved-projection-evidence/${fixture.evidenceId.slice("evidence:sha256:".length)}`;
  const entries = readIndex(fixture.base) as Array<Record<string, unknown>>;
  entries[0]!.transition = "resolving";
  entries[0]!.resolution = {
    action: "preserve",
    currentIdentity: `${stat.dev}:${stat.ino}`,
    contentDigest: fixture.contentDigest,
    destinationPath: destination,
    phase: "prepared",
  };
  writeFileSync(fixture.indexPath, `${JSON.stringify(entries)}\n`);

  const listed = loadUnboundProjectionEvidence(fixture.base);
  assert.equal(listed.length, 1);
  assert.equal(listed[0]!.transition, "retained");
  assert.equal(listed[0]!.evidencePath, fixture.logicalPath);
  assert.equal(listed[0]!.contentDigest, `sha256:${createHash("sha256").update(edited).digest("hex")}`);
  assert.equal(readFileSync(join(fixture.rootPath, fixture.logicalPath), "utf8"), edited);
  assert.equal(existsSync(join(fixture.rootPath, destination)), false);
});

test("companions retained during a replayed canonical preserve survive the recovery pass (#2881)", { skip: !nativeMode }, (t) => {
  // A guard placeholder holding bytes becomes its own reviewed record during
  // the copy's reconciliation; a null-identity artifact is quarantined by the
  // restage. Either way the companion must still be listed after the pass —
  // the recovery write folds the current index, not the loop's snapshot.
  const holdsBytes = seedCanonicalFixture("gsd-evidence-native-canonical-preserve-companion-");
  t.after(() => cleanupFixture(holdsBytes.base));
  const guardPath = ".gsd-projection-remove-11111111-2222-4333-8444-555555555555";
  writeFileSync(join(holdsBytes.rootPath, guardPath), "guard bytes\n");
  const guardStat = lstatSync(join(holdsBytes.rootPath, guardPath), { bigint: true });
  const sourceStat = lstatSync(join(holdsBytes.rootPath, holdsBytes.logicalPath), { bigint: true });
  const holdsDestination = `migration/preserved-projection-evidence/${holdsBytes.evidenceId.slice("evidence:sha256:".length)}`;
  const holdsEntries = readIndex(holdsBytes.base) as Array<Record<string, unknown>>;
  holdsEntries[0]!.transition = "resolving";
  holdsEntries[0]!.resolution = {
    action: "preserve",
    currentIdentity: `${sourceStat.dev}:${sourceStat.ino}`,
    contentDigest: holdsBytes.contentDigest,
    destinationPath: holdsDestination,
    guardPath,
    guardIdentity: `${guardStat.dev}:${guardStat.ino}`,
    phase: "prepared",
  };
  writeFileSync(holdsBytes.indexPath, `${JSON.stringify(holdsEntries)}\n`);

  const listed = loadUnboundProjectionEvidence(holdsBytes.base);
  assert.equal(listed.length, 1);
  assert.equal(listed[0]!.kind, "quarantine");
  assert.equal(listed[0]!.evidencePath, guardPath);
  assert.equal(listed[0]!.contentDigest, `sha256:${createHash("sha256").update("guard bytes\n").digest("hex")}`);
  assert.equal(readFileSync(join(holdsBytes.rootPath, holdsDestination), "utf8"), REVIEWED);
  assert.equal(readFileSync(join(holdsBytes.rootPath, holdsBytes.logicalPath), "utf8"), REVIEWED);

  const nullIdentity = seedCanonicalFixture("gsd-evidence-native-canonical-preserve-companion-null-");
  t.after(() => cleanupFixture(nullIdentity.base));
  const nullGuardPath = ".gsd-projection-remove-21111111-2222-4333-8444-555555555555";
  writeFileSync(join(nullIdentity.rootPath, nullGuardPath), "unacknowledged bytes\n");
  const nullSourceStat = lstatSync(join(nullIdentity.rootPath, nullIdentity.logicalPath), { bigint: true });
  const nullDestination = `migration/preserved-projection-evidence/${nullIdentity.evidenceId.slice("evidence:sha256:".length)}`;
  const nullEntries = readIndex(nullIdentity.base) as Array<Record<string, unknown>>;
  nullEntries[0]!.transition = "resolving";
  nullEntries[0]!.resolution = {
    action: "preserve",
    currentIdentity: `${nullSourceStat.dev}:${nullSourceStat.ino}`,
    contentDigest: nullIdentity.contentDigest,
    destinationPath: nullDestination,
    guardPath: nullGuardPath,
    guardIdentity: null,
    phase: "prepared",
  };
  writeFileSync(nullIdentity.indexPath, `${JSON.stringify(nullEntries)}\n`);

  const nullListed = loadUnboundProjectionEvidence(nullIdentity.base);
  assert.equal(nullListed.length, 1);
  assert.equal(nullListed[0]!.kind, "quarantine");
  assert.equal(nullListed[0]!.evidencePath, nullGuardPath);
  assert.equal(readFileSync(join(nullIdentity.rootPath, nullDestination), "utf8"), REVIEWED);
  assert.equal(readFileSync(join(nullIdentity.rootPath, nullIdentity.logicalPath), "utf8"), REVIEWED);
});

test("a canonical preserve with an already-referenced guard converges without duplicating it (#2881)", { skip: !nativeMode }, (t) => {
  const fixture = seedCanonicalFixture("gsd-evidence-native-canonical-preserve-referenced-");
  t.after(() => cleanupFixture(fixture.base));

  // An interrupted restage recorded a companion quarantine row for the guard
  // placeholder before the preserve was prepared. Reconciliation must keep
  // the referenced artifact and detach it from the resolution's journaled
  // path (the published record must replay against an absent guard), and the
  // companion must neither vanish nor duplicate across passes.
  const guardPath = ".gsd-projection-remove-11111111-2222-4333-8444-555555555555";
  writeFileSync(join(fixture.rootPath, guardPath), "");
  const guardStat = lstatSync(join(fixture.rootPath, guardPath), { bigint: true });
  const sourceStat = lstatSync(join(fixture.rootPath, fixture.logicalPath), { bigint: true });
  const companionId = `evidence:sha256:${createHash("sha256")
    .update(JSON.stringify({ evidencePath: guardPath, kind: "quarantine", logicalPath: fixture.logicalPath, scope: "file" }))
    .digest("hex")}`;
  const destination = `migration/preserved-projection-evidence/${fixture.evidenceId.slice("evidence:sha256:".length)}`;
  const entries = readIndex(fixture.base) as Array<Record<string, unknown>>;
  entries.push({
    evidenceId: companionId,
    evidencePath: guardPath,
    evidenceIdentity: `${guardStat.dev}:${guardStat.ino}`,
    contentDigest: `sha256:${createHash("sha256").update("").digest("hex")}`,
    kind: "quarantine",
    logicalPath: fixture.logicalPath,
    scope: "file",
    transition: "retained",
  });
  entries[0]!.transition = "resolving";
  entries[0]!.resolution = {
    action: "preserve",
    currentIdentity: `${sourceStat.dev}:${sourceStat.ino}`,
    contentDigest: fixture.contentDigest,
    destinationPath: destination,
    guardPath,
    guardIdentity: `${guardStat.dev}:${guardStat.ino}`,
    phase: "prepared",
  };
  writeFileSync(fixture.indexPath, `${JSON.stringify(entries)}\n`);

  const listed = loadUnboundProjectionEvidence(fixture.base);
  assert.equal(listed.length, 1);
  assert.equal(listed[0]!.evidenceId, companionId);
  assert.equal(listed[0]!.evidencePath, guardPath);
  assert.equal(existsSync(join(fixture.rootPath, guardPath)), true);
  assert.equal(readFileSync(join(fixture.rootPath, destination), "utf8"), REVIEWED);
  assert.equal(readFileSync(join(fixture.rootPath, fixture.logicalPath), "utf8"), REVIEWED);

  const relisted = loadUnboundProjectionEvidence(fixture.base);
  assert.equal(relisted.length, 1);
  assert.equal(relisted[0]!.evidenceId, companionId);
});

test("a published canonical preserve with a detached guard replays without consuming anything (#2881)", { skip: !nativeMode }, (t) => {
  const fixture = seedCanonicalFixture("gsd-evidence-native-canonical-preserve-published-");
  t.after(() => cleanupFixture(fixture.base));

  // The exact crash state the copy branch persists: the copy is published,
  // the journaled guard path was detached (randomized, absent) because a
  // companion row owns the original placeholder, and the index retirement
  // never ran. The replay must verify the completed destination, leave the
  // source in place, and retire the record without duplicating the
  // companion.
  const guardPath = ".gsd-projection-remove-11111111-2222-4333-8444-555555555555";
  writeFileSync(join(fixture.rootPath, guardPath), "");
  const guardStat = lstatSync(join(fixture.rootPath, guardPath), { bigint: true });
  const sourceStat = lstatSync(join(fixture.rootPath, fixture.logicalPath), { bigint: true });
  const companionId = `evidence:sha256:${createHash("sha256")
    .update(JSON.stringify({ evidencePath: guardPath, kind: "quarantine", logicalPath: fixture.logicalPath, scope: "file" }))
    .digest("hex")}`;
  const destination = `migration/preserved-projection-evidence/${fixture.evidenceId.slice("evidence:sha256:".length)}`;
  mkdirSync(dirname(join(fixture.rootPath, destination)), { recursive: true });
  writeFileSync(join(fixture.rootPath, destination), REVIEWED);
  const entries = readIndex(fixture.base) as Array<Record<string, unknown>>;
  entries.push({
    evidenceId: companionId,
    evidencePath: guardPath,
    evidenceIdentity: `${guardStat.dev}:${guardStat.ino}`,
    contentDigest: `sha256:${createHash("sha256").update("").digest("hex")}`,
    kind: "quarantine",
    logicalPath: fixture.logicalPath,
    scope: "file",
    transition: "retained",
  });
  entries[0]!.transition = "resolving";
  entries[0]!.resolution = {
    action: "preserve",
    currentIdentity: `${sourceStat.dev}:${sourceStat.ino}`,
    contentDigest: fixture.contentDigest,
    destinationPath: destination,
    guardPath: ".gsd-projection-remove-99999999-8888-4777-8666-555555555555",
    guardIdentity: null,
    phase: "published",
  };
  writeFileSync(fixture.indexPath, `${JSON.stringify(entries)}\n`);

  const listed = loadUnboundProjectionEvidence(fixture.base);
  assert.equal(listed.length, 1);
  assert.equal(listed[0]!.evidenceId, companionId);
  assert.equal(readFileSync(join(fixture.rootPath, fixture.logicalPath), "utf8"), REVIEWED);
  assert.equal(readFileSync(join(fixture.rootPath, destination), "utf8"), REVIEWED);
  assert.equal(existsSync(join(fixture.rootPath, guardPath)), true);

  const relisted = loadUnboundProjectionEvidence(fixture.base);
  assert.equal(relisted.length, 1);
  assert.equal(relisted[0]!.evidenceId, companionId);
});

test("a native replay of a canonical preserve deleting marker keeps the projection in place (#2881)", { skip: !nativeMode }, (t) => {
  const fixture = seedCanonicalFixture("gsd-evidence-native-canonical-preserve-marker-");
  t.after(() => cleanupFixture(fixture.base));

  // Crash window of a degraded canonical preserve: the verified copy is
  // published, the deleting marker persisted, the source unlink never ran.
  // The native recovery must retire the record without removing the
  // projection the marker's unlink step would have consumed.
  const destination = `migration/preserved-projection-evidence/${fixture.evidenceId.slice("evidence:sha256:".length)}`;
  mkdirSync(dirname(join(fixture.rootPath, destination)), { recursive: true });
  writeFileSync(join(fixture.rootPath, destination), REVIEWED);
  const stat = lstatSync(join(fixture.rootPath, fixture.logicalPath), { bigint: true });
  const entries = readIndex(fixture.base) as Array<Record<string, unknown>>;
  entries[0]!.transition = "resolving";
  entries[0]!.resolution = {
    action: "preserve",
    currentIdentity: `${stat.dev}:${stat.ino}`,
    contentDigest: fixture.contentDigest,
    destinationPath: destination,
    phase: "deleting",
  };
  writeFileSync(fixture.indexPath, `${JSON.stringify(entries)}\n`);

  assert.deepEqual(loadUnboundProjectionEvidence(fixture.base), []);
  assert.equal(readFileSync(join(fixture.rootPath, destination), "utf8"), REVIEWED);
  assert.equal(readFileSync(join(fixture.rootPath, fixture.logicalPath), "utf8"), REVIEWED);
});

test("native preserve of staging evidence still moves the staging artifact (#2881)", { skip: !nativeMode }, (t) => {
  const fixture = seedEvidenceFixture("gsd-evidence-native-staging-preserve-");
  t.after(() => cleanupFixture(fixture.base));

  // The move stays correct for temporary/quarantine rows: their evidence path
  // is a protocol staging artifact, not a live projection.
  const preview = previewUnboundProjectionEvidenceResolution(
    fixture.base,
    fixture.evidenceId,
    "preserve",
  );
  resolveUnboundProjectionEvidence(fixture.base, fixture.evidenceId, "preserve", preview.consent);
  assert.equal(readFileSync(join(fixture.rootPath, preview.destinationPath!), "utf8"), REVIEWED);
  assert.equal(existsSync(join(fixture.rootPath, fixture.evidencePath)), false);
  assert.deepEqual(loadUnboundProjectionEvidence(fixture.base), []);
});

test("native canonical restore keeps the projection in place", { skip: !nativeMode }, (t) => {
  const fixture = seedCanonicalFixture("gsd-evidence-native-canonical-restore-");
  t.after(() => cleanupFixture(fixture.base));

  // Restore is the non-destructive sibling (#2846 wording): the reviewed
  // bytes stay at the logical path and only the protecting record retires.
  const preview = previewUnboundProjectionEvidenceResolution(
    fixture.base,
    fixture.evidenceId,
    "restore",
  );
  assert.equal(preview.destinationPath, fixture.logicalPath);
  resolveUnboundProjectionEvidence(fixture.base, fixture.evidenceId, "restore", preview.consent);
  assert.equal(readFileSync(join(fixture.rootPath, fixture.logicalPath), "utf8"), REVIEWED);
  assert.deepEqual(loadUnboundProjectionEvidence(fixture.base), []);
});

for (const mode of ["interrupt", "pivot", "source edit", "guard edit"] as const) {
  test(`copy fallback protects evidence across ${mode}`, { skip: !nativeMode }, (t) => {
    const fixture = seedEvidenceFixture("gsd-copy-replay-");
    t.after(() => {
      _setUnboundEvidenceCopyFaultForTest(null);
      _setUnboundEvidenceExchangeFaultForTest(null);
      cleanupFixture(fixture.base);
    });
    const { base, rootPath, evidenceId, evidencePath } = fixture;
    const preview = previewUnboundProjectionEvidenceResolution(base, evidenceId, "discard");
    const user = Buffer.from([0, 15, 237]);
    let pivot = "";
    _setUnboundEvidenceExchangeFaultForTest(() => {
      const resolution = readIndex(base)[0]!.resolution as { exchangePath: string; guardPath: string };
      pivot = join(rootPath, resolution.exchangePath);
      if (mode === "guard edit") writeFileSync(join(rootPath, resolution.guardPath), user);
      throw Object.assign(new Error("cross-device"), { code: "EXDEV" });
    });
    _setUnboundEvidenceCopyFaultForTest(() => {
      if (mode === "interrupt") throw new Error("copy interrupted");
      if (mode === "pivot") writeFileSync(pivot, user);
      if (mode === "source edit") writeFileSync(join(rootPath, evidencePath), user);
    });
    const discard = () => resolveUnboundProjectionEvidence(base, evidenceId, "discard", preview.consent);
    if (mode === "interrupt") {
      assert.throws(discard, /copy interrupted/);
      for (let i = 0; i < 3; i++) {
        try { loadUnboundProjectionEvidence(base); } catch (error) { assert.match(String(error), /copy interrupted/); }
        assert.ok(readIndex(base).length <= 1);
        assert.ok(readdirSync(join(rootPath, "notes")).length <= 3);
      }
    } else if (mode === "source edit") {
      assert.throws(discard, /changed|review/i);
    } else {
      discard();
    }
    _setUnboundEvidenceCopyFaultForTest(null);
    _setUnboundEvidenceExchangeFaultForTest(null);
    for (let pass = 0; pass < 2; pass++) {
      const entries = loadUnboundProjectionEvidence(base);
      if (mode === "source edit") {
        // A changed source may be only a partial tree. Keep the full reviewed
        // copy separately so the user can review both versions.
        assert.equal(entries.length, 2);
        const original = entries.find(entry => entry.evidencePath !== evidencePath)!;
        assert.equal(readFileSync(join(rootPath, original.evidencePath), "utf8"), REVIEWED);
        assert.deepEqual(readFileSync(join(rootPath, evidencePath)), user);
      } else {
        assert.equal(entries.length, mode === "interrupt" ? 0 : 1);
        if (entries.length) assert.deepEqual(readFileSync(join(rootPath, entries[0]!.evidencePath)), user);
      }
      assert.equal(existsSync(pivot), false);
    }
  });
}


test("copy fallback reuses one tree while a terminal holds the source", {
  skip: !nativeMode || process.platform !== "win32",
}, async (t) => {
  const { base, rootPath, evidencePath, logicalPath, indexPath } = seedEvidenceFixture("gsd-held-");
  const source = join(rootPath, evidencePath);
  unlinkSync(source);
  mkdirSync(source);
  writeFileSync(join(source, "reviewed.txt"), REVIEWED);
  writeFileSync(indexPath, JSON.stringify([{
    evidencePath, logicalPath, evidenceIdentity: null, kind: "quarantine", scope: "tree", transition: "retained",
  }]));
  const preview = previewUnboundProjectionEvidenceResolution(base, evidencePath, "discard");
  const terminal = spawn(process.execPath, ["-e", "process.stdin.resume(); console.log('ready')"], { cwd: source });
  const closed = once(terminal, "close");
  t.after(async () => {
    terminal.stdin.end();
    await closed;
    _resetProjectionRootIdentityLockHealthForTest();
    cleanupFixture(base);
  });
  await once(terminal.stdout, "data");
  for (let pass = 0; pass < 6; pass++) {
    _resetProjectionRootIdentityLockHealthForTest();
    assert.throws(() => pass === 0
      ? resolveUnboundProjectionEvidence(base, evidencePath, "discard", preview.consent)
      : loadUnboundProjectionEvidence(base), /sharing|error 32|in use/i);
    assert.equal(readIndex(base).length, 1);
    const copies = readdirSync(join(rootPath, "notes")).filter(name =>
      existsSync(join(rootPath, "notes", name, "reviewed.txt")));
    assert.equal(copies.length, 2);
  }
  terminal.stdin.end();
  await closed;
  _resetProjectionRootIdentityLockHealthForTest();
  assert.deepEqual(loadUnboundProjectionEvidence(base), []);
  assert.deepEqual(readdirSync(join(rootPath, "notes")), []);
});

function checkCopyReview(base: string, paths: string[]): void {
  const rows = loadUnboundProjectionEvidence(base);
  assert.deepEqual(rows.map(row => row.evidencePath).sort(), [...paths].sort());
  assert.ok(rows.every(row => row.transition === "retained" && !row.resolution));
  for (let i = 0; i < 2; i++) assert.deepEqual(loadUnboundProjectionEvidence(base), rows);
}

for (const tree of [false, true]) {
  for (const state of ["recreated source", "missing guard", "edited source after guard removal"] as const) {
    test(`copy recovery reviews ${state} for a ${tree ? "folder" : "file"}`, { skip: !nativeMode }, (t) => {
      const { base, rootPath, logicalPath, indexPath } = seedCanonicalFixture("gsd-copy-restart-");
      t.after(() => {
        _setUnboundEvidenceCopyFaultForTest(null);
        _setUnboundEvidenceExchangeFaultForTest(null);
        cleanupFixture(base);
      });
      const source = join(rootPath, logicalPath);
      const data = (path: string) => tree ? join(path, "original.bin") : path;
      if (tree) {
        unlinkSync(source);
        mkdirSync(source);
      }
      const original = Buffer.from([1, 0, 254, 99]);
      writeFileSync(data(source), original);
      writeFileSync(indexPath, JSON.stringify([{
        evidencePath: logicalPath, logicalPath, evidenceIdentity: null,
        kind: "canonical", scope: tree ? "tree" : "file", transition: "retained",
      }]));
      const preview = previewUnboundProjectionEvidenceResolution(base, logicalPath, "restore");
      _setUnboundEvidenceExchangeFaultForTest(() => {
        throw Object.assign(new Error("cross-device"), { code: "EXDEV" });
      });
      _setUnboundEvidenceCopyFaultForTest(() => { throw new Error("copy stopped"); });
      assert.throws(() => resolveUnboundProjectionEvidence(base, logicalPath, "restore", preview.consent), /copy stopped/);
      _setUnboundEvidenceExchangeFaultForTest(null);
      _setUnboundEvidenceCopyFaultForTest(null);
      const { phase, guardPath } = readIndex(base)[0]!.resolution as { phase: string; guardPath: string };
      assert.equal(phase, "copying");
      const guard = join(rootPath, guardPath);
      assert.deepEqual(readFileSync(data(guard)), original);
      const edit = Buffer.from("later");
      if (state === "recreated source") {
        // Reconstruct the crash after source removal and before the phase update.
        rmSync(source, { recursive: true });
        if (tree) mkdirSync(source);
        writeFileSync(data(source), edit);
      } else {
        if (state === "edited source after guard removal") {
          writeFileSync(data(source), Buffer.concat([original, edit]));
        }
        rmSync(guard, { recursive: true });
      }
      checkCopyReview(base, state === "recreated source" ? [logicalPath, guardPath] : [logicalPath]);
      if (state === "recreated source") {
        assert.deepEqual(readFileSync(data(guard)), original);
        assert.deepEqual(readFileSync(data(source)), edit);
      } else {
        assert.deepEqual(readFileSync(data(source)), state === "missing guard" ? original : Buffer.concat([original, edit]));
      }
    });
  }
}

test("copy recovery reviews the complete tree after partial source removal", {
  skip: !nativeMode || process.platform !== "win32",
}, async (t) => {
  const { base, rootPath, evidencePath, logicalPath, indexPath } = seedEvidenceFixture("gsd-copy-partial-");
  const holders = new Set<() => Promise<void>>();
  t.after(async () => {
    for (const release of holders) await release();
    _resetProjectionRootIdentityLockHealthForTest();
    cleanupFixture(base);
  });
  const source = join(rootPath, evidencePath);
  unlinkSync(source);
  mkdirSync(join(source, "m-sub"), { recursive: true });
  const files = ["a.md", "m-sub/b.md", "z.md"];
  for (const file of files) writeFileSync(join(source, file), REVIEWED + file);
  writeFileSync(indexPath, JSON.stringify([{
    evidencePath, logicalPath, evidenceIdentity: null, kind: "quarantine", scope: "tree", transition: "retained",
  }]));
  const preview = previewUnboundProjectionEvidenceResolution(base, evidencePath, "preserve");
  const hold = async (terminal: boolean) => {
    const child = terminal
      ? spawn(process.execPath, ["-e", "process.stdin.resume(); console.log('ready')"], { cwd: source })
      : spawn("powershell.exe", ["-NoProfile", "-Command",
          "$f=[IO.File]::Open($env:GSD_HELD_FILE,'Open','Read','ReadWrite'); if (!$f) { exit 1 }; 'ready'; [Console]::ReadLine(); $f.Dispose()",
        ], { env: { ...process.env, GSD_HELD_FILE: join(source, "z.md") }, windowsHide: true });
    const closed = once(child, "close");
    const release = async () => {
      child.stdin.end();
      await closed;
      holders.delete(release);
    };
    holders.add(release);
    const ready = await Promise.race([once(child.stdout, "data"), closed]);
    assert.match(String(ready[0]), /ready/);
    return release;
  };
  const releaseTerminal = await hold(true);
  assert.throws(() => resolveUnboundProjectionEvidence(base, evidencePath, "preserve", preview.consent),
    /sharing|error 32|in use/i);
  await releaseTerminal();
  const { phase, guardPath } = readIndex(base)[0]!.resolution as { phase: string; guardPath: string };
  assert.equal(phase, "copying");
  const releaseFile = await hold(false);
  _resetProjectionRootIdentityLockHealthForTest();
  assert.throws(() => loadUnboundProjectionEvidence(base), /sharing|error 32|in use/i);
  await releaseFile();
  assert.equal(existsSync(join(source, "a.md")), false);
  assert.equal(existsSync(join(source, "m-sub/b.md")), false);
  _resetProjectionRootIdentityLockHealthForTest();
  checkCopyReview(base, [evidencePath, guardPath]);
  for (const file of files) assert.equal(readFileSync(join(rootPath, guardPath, file), "utf8"), REVIEWED + file);
  assert.equal(readFileSync(join(source, "z.md"), "utf8"), REVIEWED + "z.md");
});

test("copy recovery reviews a complete zero-byte guard separately from the changed source", {
  skip: !nativeMode,
}, (t) => {
  const { base, rootPath, logicalPath, indexPath } = seedCanonicalFixture("gsd-copy-empty-");
  t.after(() => {
    _setUnboundEvidenceExchangeFaultForTest(null);
    cleanupFixture(base);
  });
  const source = join(rootPath, logicalPath);
  writeFileSync(source, "");
  writeFileSync(indexPath, JSON.stringify([{
    evidencePath: logicalPath, logicalPath, evidenceIdentity: null,
    kind: "canonical", scope: "file", transition: "retained",
  }]));
  const preview = previewUnboundProjectionEvidenceResolution(base, logicalPath, "restore");
  let guardPath = "";
  _setUnboundEvidenceExchangeFaultForTest(() => {
    guardPath = (readIndex(base)[0]!.resolution as { guardPath: string }).guardPath;
    writeFileSync(source, "updated");
    throw Object.assign(new Error("cross-device"), { code: "EXDEV" });
  });
  assert.throws(() => resolveUnboundProjectionEvidence(base, logicalPath, "restore", preview.consent), /review/);
  _setUnboundEvidenceExchangeFaultForTest(null);
  checkCopyReview(base, [logicalPath, guardPath]);
  assert.equal(readFileSync(join(rootPath, guardPath)).length, 0);
  assert.equal(readFileSync(source, "utf8"), "updated");
});

// Use only sibling directories inside the fixture, even on readers that
// accept the old record. Neither reader should start recovery.
for (const reader of ["locked", "plain"]) {
  for (const field of ["guardPath", "exchangePath", "guardIdentity", "empty identity", "guard name", "exchange name"]) {
    test(`${reader} reader validates saved recovery ${field} before resuming`, {
      skip: reader === "locked" && !nativeMode,
    }, (t) => {
      const f = seedEvidenceFixture("gsd-saved-path-");
      t.after(() => {
        assert.equal(dirname(realpathSync(f.base)), realpathSync(tmpdir()));
        cleanupFixture(f.base);
      });
      const [entry] = readIndex(f.base);
      mkdirSync(join(f.rootPath, "plans"));
      const guardPath = field === "guard name" ? "notes/guard.txt"
        : `${field === "guardPath" ? "plans" : "notes"}/.gsd-projection-remove-${randomUUID()}`;
      const exchangePath = field === "exchange name" ? "notes/exchange.txt"
        : `${field === "exchangePath" ? "plans" : "notes"}/.gsd-projection-exchange-${randomUUID()}`;
      const guard = join(f.rootPath, guardPath);
      const exchange = join(f.rootPath, exchangePath);
      for (const path of [guard, exchange]) {
        assert.equal(dirname(realpathSync(dirname(path))), realpathSync(f.rootPath));
      }
      renameSync(join(f.rootPath, f.evidencePath), guard);
      writeFileSync(exchange, "other");
      const index = JSON.stringify([{
        ...entry, transition: "resolving",
        resolution: {
          action: "discard", currentIdentity: entry!.evidenceIdentity, contentDigest: f.contentDigest,
          destinationPath: null, guardPath,
          guardIdentity: field === "guardIdentity" ? null : field === "empty identity" ? "" : entry!.evidenceIdentity,
          exchangePath, exchangeIdentity: null, phase: "copying",
        },
      }]);
      writeFileSync(f.indexPath, index);
      const load = reader === "locked" ? loadUnboundProjectionEvidence : loadUnboundProjectionEvidenceLockFree;
      assert.throws(() => load(f.base), /unbound projection evidence is invalid/);
      assert.equal(readFileSync(f.indexPath, "utf8"), index);
      assert.equal(readFileSync(guard, "utf8"), REVIEWED);
      assert.equal(readFileSync(exchange, "utf8"), "other");
    });
  }
}

test("resolution replay lists a moved exchange placeholder after its name is reused", { skip: !nativeMode }, (t) => {
  const f = seedEvidenceFixture("gsd-moved-pivot-");
  t.after(() => {
    _setUnboundEvidenceExchangeFaultForTest(null);
    assert.equal(dirname(realpathSync(f.base)), realpathSync(tmpdir()));
    cleanupFixture(f.base);
  });
  const preview = previewUnboundProjectionEvidenceResolution(f.base, f.evidenceId, "discard");
  _setUnboundEvidenceExchangeFaultForTest(() => { throw new Error("paused exchange"); });
  assert.throws(() => resolveUnboundProjectionEvidence(f.base, f.evidenceId, "discard", preview.consent), /paused exchange/);
  _setUnboundEvidenceExchangeFaultForTest(null);
  const { guardPath, exchangePath, exchangeIdentity } = readIndex(f.base)[0]!.resolution as Record<string, string>;
  const pivot = join(f.rootPath, exchangePath!);
  const source = join(f.rootPath, f.evidencePath);
  const guard = join(f.rootPath, guardPath!);
  const scratch = join(f.rootPath, "notes", "scratch");
  renameSync(guard, scratch);
  renameSync(source, guard);
  renameSync(scratch, source);
  const hex = createHash("sha256").update(`placeholder\0${exchangePath}\0${exchangeIdentity}`).digest("hex");
  const token = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
  const moved = `notes/.gsd-projection-remove-${token}`;
  writeFileSync(pivot, "saved");
  renameSync(pivot, join(f.rootPath, moved));
  writeFileSync(pivot, "new");
  for (let pass = 0; pass < 2; pass++) {
    assert.deepEqual(loadUnboundProjectionEvidence(f.base).map(e => e.evidencePath), [moved]);
    assert.equal(readFileSync(join(f.rootPath, moved), "utf8"), "saved");
    assert.equal(readFileSync(pivot, "utf8"), "new");
  }
});

test("saved recovery paths remain relative after a project rename", { skip: !nativeMode }, (t) => {
  const f = seedEvidenceFixture("gsd-saved-case-", "Notes/MixedCase");
  let base = f.base;
  t.after(() => {
    _setUnboundEvidenceExchangeFaultForTest(null);
    assert.equal(dirname(realpathSync(base)), realpathSync(tmpdir()));
    cleanupFixture(base);
  });
  const preview = previewUnboundProjectionEvidenceResolution(base, f.evidenceId, "preserve");
  _setUnboundEvidenceExchangeFaultForTest(() => { throw new Error("paused exchange"); });
  assert.throws(() => resolveUnboundProjectionEvidence(base, f.evidenceId, "preserve", preview.consent), /paused exchange/);
  _setUnboundEvidenceExchangeFaultForTest(null);
  renameSync(base, `${base}-Renamed`);
  base += "-Renamed";
  assert.equal(loadUnboundProjectionEvidenceLockFree(base)[0]!.transition, "resolving");
  assert.deepEqual(loadUnboundProjectionEvidence(base), []);
  assert.equal(readFileSync(join(base, ".gsd", preview.destinationPath!), "utf8"), REVIEWED);
});

test("both readers check saved evidence names before resuming", (t) => {
  const f = seedEvidenceFixture("gsd-saved-index-");
  t.after(() => cleanupFixture(f.base));
  const [entry] = readIndex(f.base);
  for (const name of ["notes/bad\0name", "notes/sub\\name", "notes//item", "notes/./item", "notes/../item", "D:notes/item", "/notes/item"]) {
    const evidenceId = `evidence:sha256:${createHash("sha256").update(JSON.stringify({
      evidencePath: name, kind: "canonical", logicalPath: name, scope: "file",
    })).digest("hex")}`;
    writeFileSync(f.indexPath, JSON.stringify([{
      ...entry, evidenceId, logicalPath: name, evidencePath: name, kind: "canonical",
    }]));
    for (const load of [loadUnboundProjectionEvidenceLockFree, loadUnboundProjectionEvidence]) {
      assert.throws(() => load(f.base), /unbound projection evidence is invalid/);
    }
  }
  assert.equal(readFileSync(join(f.rootPath, f.evidencePath), "utf8"), REVIEWED);
});

test("plain evidence reads supply old recovery defaults and check all saved destinations", (t) => {
  const f = seedEvidenceFixture("gsd-default-path-");
  t.after(() => cleanupFixture(f.base));
  const [entry] = readIndex(f.base);
  const resolution = {
    action: "discard", currentIdentity: entry!.evidenceIdentity, contentDigest: f.contentDigest,
    destinationPath: null, phase: "prepared",
  };
  const save = (fields: Record<string, unknown>) => writeFileSync(f.indexPath, JSON.stringify([{
    ...entry, transition: "resolving", resolution: { ...resolution, ...fields },
  }]));
  save({});
  const saved = loadUnboundProjectionEvidenceLockFree(f.base)[0]!.resolution!;
  assert.match(saved.guardPath, /^notes\/\.gsd-projection-remove-/);
  for (const field of ["destinationPath", "stagingPath", "guardPath", "exchangePath"]) {
    save({ [field]: "notes/../other" });
    assert.throws(() => loadUnboundProjectionEvidenceLockFree(f.base), /unbound projection evidence is invalid/);
  }
  assert.equal(readFileSync(join(f.rootPath, f.evidencePath), "utf8"), REVIEWED);
});
