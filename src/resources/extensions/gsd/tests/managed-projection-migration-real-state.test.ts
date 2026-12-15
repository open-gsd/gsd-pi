// Flat-phase migration real-state convergence (M001/S04 T13).
// File Purpose: Regression gate for the real-store wedge on the migration
// removal path: a retained tree-scope recovery evidence record for
// "milestones.migrating" whose bytes sit in a residual DIRECTORY exchange
// node, plus the legacy tree on disk. Pre-fix, the fail-closed conflict gate
// blocked the journaled removal of that exact path forever ("unresolved
// recovery evidence"), wedging every session_start of the flat-phase
// migration. Post-fix, the removal supersedes the record for exactly that
// path and proceeds unjournaled through the directory-aware plain removal
// path — the record stays reviewable over its sibling evidence node — while
// writes and ancestor/descendant conflicts keep the fail-closed gate.
//
// The journal-side convergence of the wedged remove-tree exchangeState shape
// is covered by managed-projection-resolution-escalation.test.ts (M001/S04
// T05/T09); this fixture covers the evidence-gate site where the real store
// still failed (the flat-phase migration removal of milestones.migrating).

import assert from "node:assert/strict";
import test from "node:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { isProjectionRootIdentityLockAvailable } from "@gsd/native/file-identity";

import { atomicWriteSync, removeProjectionTreeSync } from "../atomic-write.ts";
import { closeDatabase, openDatabase } from "../gsd-db.ts";

const NATIVE_LOCK_AVAILABLE = isProjectionRootIdentityLockAvailable();
const skipIfNoNativeLock = NATIVE_LOCK_AVAILABLE ? false : "native projection root identity lock unavailable";

const EVIDENCE_NODE = ".gsd-projection-exchange-5f0bf3c4-11aa-4a2b-9c3d-7e0bf3c41111";

interface MigrationRealStateFixture {
  base: string;
  rootPath: string;
  migratingPath: string;
}

function prepareRealStateFixture(prefix: string): MigrationRealStateFixture {
  const base = mkdtempSync(join(tmpdir(), prefix));
  const rootPath = join(base, ".gsd");
  mkdirSync(join(rootPath, "migration"), { recursive: true });
  assert.equal(openDatabase(join(rootPath, "gsd.db")), true);
  // The legacy tree the flat-phase migration removes.
  const migratingPath = join(rootPath, "milestones.migrating");
  mkdirSync(join(migratingPath, "M001"), { recursive: true });
  writeFileSync(join(migratingPath, "M001", "ROADMAP.md"), "# M001 roadmap\n");
  // Residual protocol node: a DIRECTORY holding the quarantined bytes — the
  // real-store shape the native exchange cannot settle ("expected a regular
  // file, found a directory" on the residual protocol node).
  mkdirSync(join(rootPath, EVIDENCE_NODE), { recursive: true });
  writeFileSync(join(rootPath, EVIDENCE_NODE, "staged.bin"), "quarantined bytes\n");
  // Retained tree-scope recovery evidence record over the residual node —
  // the end state of the bounded replay escalation (#2108 semantics).
  writeFileSync(
    join(rootPath, "migration", "unbound-projection-evidence.json"),
    JSON.stringify([{
      evidencePath: EVIDENCE_NODE,
      logicalPath: "milestones.migrating",
      kind: "quarantine",
      scope: "tree",
      transition: "retained",
    }]),
  );
  return { base, rootPath, migratingPath };
}

function cleanupFixture(base: string): void {
  closeDatabase();
  rmSync(base, { recursive: true, force: true });
}

test("flat-phase migration removal converges over a retained real-state evidence record", { skip: skipIfNoNativeLock }, () => {
  const fixture = prepareRealStateFixture("gsd-t13-converge-");
  try {
    // The exact call the flat-phase migration makes for the legacy tree
    // (removeManagedPath -> removeProjectionTreeSync). Pre-fix this throws
    // "managed projection target has unresolved recovery evidence" forever.
    removeProjectionTreeSync(fixture.migratingPath);
    assert.equal(existsSync(fixture.migratingPath), false);
    // The record stays reviewable through /gsd doctor and its bytes survive
    // untouched in the residual evidence node.
    const index = JSON.parse(
      readFileSync(join(fixture.rootPath, "migration", "unbound-projection-evidence.json"), "utf8"),
    ) as Array<Record<string, unknown>>;
    assert.equal(index.length, 1);
    assert.equal(index[0]?.["logicalPath"], "milestones.migrating");
    assert.equal(index[0]?.["transition"], "retained");
    // The residual evidence node and its quarantined bytes survive untouched.
    assert.equal(existsSync(join(fixture.rootPath, EVIDENCE_NODE)), true);
    assert.equal(
      readFileSync(join(fixture.rootPath, EVIDENCE_NODE, "staged.bin"), "utf8"),
      "quarantined bytes\n",
    );
  } finally {
    cleanupFixture(fixture.base);
  }
});

test("writes into the conflicted path keep the fail-closed gate", { skip: skipIfNoNativeLock }, () => {
  const fixture = prepareRealStateFixture("gsd-t13-write-");
  try {
    assert.throws(
      () => atomicWriteSync(join(fixture.migratingPath, "M001", "ROADMAP.md"), "# overwritten\n"),
      /unresolved recovery evidence/u,
    );
    assert.equal(existsSync(fixture.migratingPath), true);
  } finally {
    cleanupFixture(fixture.base);
  }
});

test("removal of a descendant of the conflicted tree keeps the fail-closed gate", { skip: skipIfNoNativeLock }, () => {
  const fixture = prepareRealStateFixture("gsd-t13-descendant-");
  try {
    assert.throws(
      () => removeProjectionTreeSync(join(fixture.migratingPath, "M001")),
      /unresolved recovery evidence/u,
    );
    assert.equal(existsSync(fixture.migratingPath), true);
    assert.equal(existsSync(join(fixture.migratingPath, "M001")), true);
  } finally {
    cleanupFixture(fixture.base);
  }
});