// Evidence-resolution replay convergence tests (M001/S04).
// File Purpose: Verifies the root-cause correctives of the projection wedge:
// (1) kind-aware retention of stray resolution artifacts and kind-aware
// removal of directory placeholders in the copy-fallback deletion path
// (the protocol no longer demands a regular file where the node is a
// directory placeholder), and (2) the bounded retirement of a resolution
// record whose native replay cannot converge (#2108 semantics applied to the
// resolution journal), so the store stops re-generating the same unbound
// evidence at every managed open.

import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import {
  acquireProjectionRootIdentityLock,
  isProjectionRootIdentityLockAvailable,
} from "@gsd/native/file-identity";

import {
  _setUnboundEvidenceExchangeFaultForTest,
  loadManagedProjectionPaths,
  loadUnboundProjectionEvidence,
  loadUnboundProjectionEvidenceLockFree,
} from "../managed-projection-history.ts";
import { closeDatabase, openDatabase } from "../gsd-db.ts";

// Mirrors the private evidenceId derivation of managed-projection-history.ts.
function evidenceId(evidencePath: string, kind: string, logicalPath: string, scope: string): string {
  const digest = createHash("sha256")
    .update(JSON.stringify({ evidencePath, kind, logicalPath, scope }))
    .digest("hex");
  return `evidence:sha256:${digest}`;
}

function fileDigest(content: string): string {
  return `sha256:${createHash("sha256").update(content).digest("hex")}`;
}

// Mirrors the projectionContentDigest tree walk for a directory with exactly
// one file child (the walk is single-child-order independent).
function treeDigest(childName: string, childContent: string): string {
  const hash = createHash("sha256");
  hash.update("\0directory\0");
  hash.update(`${childName}\0file\0`);
  hash.update(childContent);
  hash.update("\0");
  return `sha256:${hash.digest("hex")}`;
}

interface ResolutionFixture {
  base: string;
  rootPath: string;
}

function prepareResolutionFixture(prefix: string): ResolutionFixture {
  const base = mkdtempSync(join(tmpdir(), prefix));
  const rootPath = join(base, ".gsd");
  mkdirSync(join(rootPath, "notes"), { recursive: true });
  mkdirSync(join(rootPath, "migration"), { recursive: true });
  assert.equal(openDatabase(join(rootPath, "gsd.db")), true);
  return { base, rootPath };
}

function cleanupFixture(base: string): void {
  closeDatabase();
  rmSync(base, { recursive: true, force: true });
}

function projectionRootIdentity(rootPath: string, path: string): string {
  const stat = lstatSync(rootPath, { bigint: true });
  const handle = acquireProjectionRootIdentityLock(rootPath, stat.dev.toString(), stat.ino.toString());
  try {
    return handle.pathIdentity(path);
  } finally {
    handle.close();
  }
}

// M001/S04 corrective (2): a resolution whose native replay cannot converge
// must not rethrow on every managed open forever, re-generating its journaled
// artifacts each time. The persisted replay bound retires the record to
// retained evidence after three failures: the verified-empty journal-bound
// placeholders are removed and the record stays reviewable through /gsd
// doctor instead of wedging every open.
test("a resolution whose replay cannot converge retires to retained evidence after the bound", { skip: !isProjectionRootIdentityLockAvailable() }, (t) => {
  const fixture = prepareResolutionFixture("gsd-resolution-escalation-");
  t.after(() => cleanupFixture(fixture.base));
  const { base, rootPath } = fixture;

  const evidencePath = "notes/.gsd-projection-remove-00000000-0000-0000-0000-000000000001";
  const logicalPath = "notes/result.md";
  const guardPath = "notes/.gsd-projection-remove-00000000-0000-0000-0000-00000000000a";
  const exchangePath = "notes/.gsd-projection-exchange-00000000-0000-0000-0000-00000000000b";
  const content = "reviewed\n";
  writeFileSync(join(rootPath, evidencePath), content);
  const currentIdentity = projectionRootIdentity(rootPath, evidencePath);
  const contentDigest = fileDigest(content);

  writeFileSync(join(rootPath, "migration", "unbound-projection-evidence.json"), `${JSON.stringify([{
    evidenceId: evidenceId(evidencePath, "quarantine", logicalPath, "file"),
    evidencePath,
    evidenceIdentity: currentIdentity,
    contentDigest,
    kind: "quarantine",
    logicalPath,
    scope: "file",
    transition: "resolving",
    resolution: {
      action: "discard",
      currentIdentity,
      contentDigest,
      destinationPath: null,
      guardPath,
      guardIdentity: null,
      stagingPath: null,
      stagingIdentity: null,
      exchangePath,
      exchangeIdentity: null,
      phase: "prepared",
    },
  }])}\n`);

  // The deterministic structural rejection of the wedge shape: the protocol
  // claims a regular file where a directory placeholder sits. It never
  // resolves by retrying.
  _setUnboundEvidenceExchangeFaultForTest(() => {
    throw new Error("projection root contains an unsupported node while deleting projection child: expected a regular file, found a directory");
  });
  t.after(() => _setUnboundEvidenceExchangeFaultForTest(null));

  // Failures 1 and 2 persist the count on the record and rethrow: the open
  // stays loud while the bound is not reached.
  for (const expectedCount of [1, 2]) {
    assert.throws(() => loadUnboundProjectionEvidence(base), /unsupported node/u);
    const records = loadUnboundProjectionEvidenceLockFree(base);
    assert.equal(records.length, 1);
    assert.equal(records[0].transition, "resolving");
    assert.equal(records[0].resolution?.replayFailureCount, expectedCount);
  }
  // The prepared placeholders exist on disk from the failed attempts.
  assert.equal(existsSync(join(rootPath, guardPath)), true);
  assert.equal(existsSync(join(rootPath, exchangePath)), true);

  // The third failure escalates: the record retires to retained evidence, the
  // verified-empty journal-bound placeholders are removed, and the open
  // converges instead of re-throwing.
  const records = loadUnboundProjectionEvidence(base);
  assert.equal(records.length, 1);
  assert.equal(records[0].transition, "retained");
  assert.equal(records[0].resolution, undefined);
  assert.equal(existsSync(join(rootPath, guardPath)), false);
  assert.equal(existsSync(join(rootPath, exchangePath)), false);
  // The reviewed bytes are untouched at the evidence path.
  assert.equal(readFileSync(join(rootPath, evidencePath), "utf8"), content);

  // A later open neither rethrows nor re-generates anything: the record stays
  // retained for the /gsd doctor review flow.
  assert.deepEqual(
    loadUnboundProjectionEvidence(base).map((entry) => entry.evidencePath),
    [evidencePath],
  );
});

// M001/S04 corrective (1): a stray directory placeholder at the resolution's
// journaled exchange path must be retained under its OWN on-disk kind, never
// under the parent evidence's scope. Pre-fix, recording the parent's file
// scope made the digest over the directory throw the deterministic "kind
// changed" contradiction on every replay.
test("a stray directory exchange placeholder is retained under its own kind", { skip: !isProjectionRootIdentityLockAvailable() }, (t) => {
  const fixture = prepareResolutionFixture("gsd-resolution-stray-directory-");
  t.after(() => cleanupFixture(fixture.base));
  const { base, rootPath } = fixture;

  const evidencePath = "notes/.gsd-projection-remove-00000000-0000-0000-0000-000000000001";
  const logicalPath = "notes/result.md";
  const guardPath = "notes/.gsd-projection-remove-00000000-0000-0000-0000-00000000000a";
  const strayExchangePath = "notes/.gsd-projection-exchange-00000000-0000-0000-0000-00000000000b";
  const content = "reviewed\n";
  writeFileSync(join(rootPath, evidencePath), content);
  // The wedge shape: an empty DIRECTORY sits where the protocol's exchange
  // slot expects a regular-file placeholder.
  mkdirSync(join(rootPath, ...strayExchangePath.split("/")));
  const currentIdentity = projectionRootIdentity(rootPath, evidencePath);
  const contentDigest = fileDigest(content);

  writeFileSync(join(rootPath, "migration", "unbound-projection-evidence.json"), `${JSON.stringify([{
    evidenceId: evidenceId(evidencePath, "quarantine", logicalPath, "file"),
    evidencePath,
    evidenceIdentity: currentIdentity,
    contentDigest,
    kind: "quarantine",
    logicalPath,
    scope: "file",
    transition: "resolving",
    resolution: {
      action: "discard",
      currentIdentity,
      contentDigest,
      destinationPath: null,
      guardPath,
      guardIdentity: null,
      stagingPath: null,
      stagingIdentity: null,
      exchangePath: strayExchangePath,
      exchangeIdentity: null,
      phase: "prepared",
    },
  }])}\n`);

  // No fault: the real native exchange converges. The stray directory is
  // retained as tree-scope quarantine evidence (its own kind) and the
  // resolution itself completes: the reviewed bytes are discarded.
  const records = loadUnboundProjectionEvidence(base);
  assert.deepEqual(records.map((entry) => entry.evidencePath), [strayExchangePath]);
  assert.equal(records[0].transition, "retained");
  assert.equal(records[0].scope, "tree");
  assert.equal(records[0].kind, "quarantine");
  assert.equal(existsSync(join(rootPath, evidencePath)), false);
  // The resolution's own placeholders were consumed by the exchange; only the
  // stray directory survives, as reviewable evidence.
  assert.equal(existsSync(join(rootPath, guardPath)), false);
  const strays = readdirSync(join(rootPath, "notes")).filter((name) => name.startsWith(".gsd-projection-"));
  assert.deepEqual(strays, [".gsd-projection-exchange-00000000-0000-0000-0000-00000000000b"]);
});

// M001/S04 T09 fixture real-state: the exact wedged store shape from the
// field report — a pending remove-tree journal entry with exchangeState and
// RESIDUAL empty directory nodes at the quarantine and exchange-guard paths
// (the pre-fix protocol generation left directories where later replays may
// demand placeholder kinds). The managed open must converge: the entry
// retires (with the residual nodes either removed or retained as reviewable
// evidence), a second open neither rethrows nor re-generates anything.
test("the real-store wedged state (journal entry + residual directory nodes) converges", { skip: !isProjectionRootIdentityLockAvailable() }, (t) => {
  const base = mkdtempSync(join(tmpdir(), "gsd-real-state-wedge-"));
  t.after(() => cleanupFixture(base));
  const rootPath = join(base, ".gsd");
  mkdirSync(join(rootPath, "migration", "projection-mutations"), { recursive: true });
  // The legacy tree the interrupted remove-tree exchange was removing.
  mkdirSync(join(rootPath, "milestones.migrating"), { recursive: true });
  writeFileSync(join(rootPath, "milestones.migrating", "M001.md"), "legacy\n");
  // Residual protocol nodes: empty DIRECTORIES at the journal-bound slots.
  const quarantinePath = ".gsd-projection-remove-00000000-0000-0000-0000-00000000000a";
  const guardPath = ".gsd-projection-exchange-00000000-0000-0000-0000-00000000000b";
  mkdirSync(join(rootPath, quarantinePath));
  mkdirSync(join(rootPath, guardPath));
  assert.equal(openDatabase(join(rootPath, "gsd.db")), true);
  const stat = lstatSync(rootPath, { bigint: true });
  const handle = acquireProjectionRootIdentityLock(rootPath, stat.dev.toString(), stat.ino.toString());
  let logicalIdentity: string;
  let quarantineIdentity: string;
  let guardIdentity: string;
  try {
    logicalIdentity = handle.pathIdentity("milestones.migrating");
    quarantineIdentity = handle.pathIdentity(quarantinePath);
    guardIdentity = handle.pathIdentity(guardPath);
  } finally {
    handle.close();
  }
  const journalRel = "migration/projection-mutations/00000000-0000-0000-0000-00000000000c.json";
  writeFileSync(join(rootPath, journalRel), `${JSON.stringify({
    logicalPath: "milestones.migrating",
    operation: "remove-tree",
    legacyCleanup: false,
    content: null,
    encoding: null,
    temporaryPath: null,
    temporaryIdentity: null,
    replacementPath: null,
    replacementIdentity: null,
    quarantinePath,
    quarantineIdentity: logicalIdentity,
    placeholderIdentity: quarantineIdentity,
    exchangeGuardPath: guardPath,
    exchangeGuardIdentity: guardIdentity,
    exchangeState: {
      leftPath: "milestones.migrating",
      rightPath: quarantinePath,
      leftIdentity: logicalIdentity,
      rightIdentity: quarantineIdentity,
      guardPath,
      guardIdentity,
    },
    replayFailureCount: null,
  })}\n`);

  const residuals = (): string[] => readdirSync(rootPath).filter((name) => name.startsWith(".gsd-projection-"));
  // The first managed open converges instead of rethrowing the structural
  // rejection every open (the field-report wedge).
  loadManagedProjectionPaths(base);
  assert.equal(existsSync(join(rootPath, journalRel)), false);
  const evidence = loadUnboundProjectionEvidence(base);
  // Every surviving residual protocol node is either gone or a retained,
  // reviewable evidence row of its own on-disk kind — never an untracked
  // artifact a later open would re-trip over.
  for (const name of residuals()) {
    assert.ok(
      evidence.some((entry) => entry.evidencePath === name && entry.transition === "retained"),
      `residual node ${name} is not retained evidence`,
    );
  }
  // A second open neither rethrows nor re-generates anything.
  const before = residuals();
  loadManagedProjectionPaths(base);
  assert.deepEqual(residuals(), before);
  assert.deepEqual(loadUnboundProjectionEvidence(base).map((entry) => entry.evidencePath).sort(),
    evidence.map((entry) => entry.evidencePath).sort());
});

// M001/S04 corrective (1): the copy-fallback deletion path removes protocol
// artifacts by their actual on-disk kind. Pre-fix the exchange placeholder
// removal hardcoded the file kind, so a tree-scope resolution (whose exchange
// placeholder is a directory placeholder) died on the deterministic native
// contradiction "unsupported node while deleting projection child: expected
// a regular file, found a directory" — the exact failure the real wedge
// store produced.
test("the copy fallback removes a tree-scope directory exchange placeholder without contradiction", { skip: !isProjectionRootIdentityLockAvailable() }, (t) => {
  const fixture = prepareResolutionFixture("gsd-resolution-copy-fallback-tree-");
  t.after(() => cleanupFixture(fixture.base));
  const { base, rootPath } = fixture;

  const evidencePath = "notes/.gsd-projection-remove-00000000-0000-0000-0000-00000000000c";
  const logicalPath = "notes/result.md";
  const guardPath = "notes/.gsd-projection-remove-00000000-0000-0000-0000-00000000000a";
  const exchangePath = "notes/.gsd-projection-exchange-00000000-0000-0000-0000-00000000000b";
  const childName = "child.txt";
  const childContent = "tree content\n";
  mkdirSync(join(rootPath, ...evidencePath.split("/")));
  writeFileSync(join(rootPath, evidencePath, childName), childContent);
  const currentIdentity = projectionRootIdentity(rootPath, evidencePath);
  const contentDigest = treeDigest(childName, childContent);

  writeFileSync(join(rootPath, "migration", "unbound-projection-evidence.json"), `${JSON.stringify([{
    evidenceId: evidenceId(evidencePath, "quarantine", logicalPath, "tree"),
    evidencePath,
    evidenceIdentity: currentIdentity,
    contentDigest,
    kind: "quarantine",
    logicalPath,
    scope: "tree",
    transition: "resolving",
    resolution: {
      action: "discard",
      currentIdentity,
      contentDigest,
      destinationPath: null,
      guardPath,
      guardIdentity: null,
      stagingPath: null,
      stagingIdentity: null,
      exchangePath,
      exchangeIdentity: null,
      phase: "prepared",
    },
  }])}\n`);

  // EXDEV forces the copy+delete fallback exactly as a cross-device rename
  // failure does; the exchange placeholder was prepared as a DIRECTORY
  // (tree scope), so the fallback's removal must be kind-aware.
  _setUnboundEvidenceExchangeFaultForTest(() => {
    throw Object.assign(new Error("cross-device link not permitted"), { code: "EXDEV" });
  });
  t.after(() => _setUnboundEvidenceExchangeFaultForTest(null));

  // The resolution converges without the native kind contradiction.
  assert.deepEqual(loadUnboundProjectionEvidence(base), []);
  assert.equal(existsSync(join(rootPath, evidencePath)), false);
  assert.equal(existsSync(join(rootPath, guardPath)), false);
  assert.equal(existsSync(join(rootPath, exchangePath)), false);
  const strays = readdirSync(join(rootPath, "notes")).filter((name) => name.startsWith(".gsd-projection-"));
  assert.deepEqual(strays, []);
});