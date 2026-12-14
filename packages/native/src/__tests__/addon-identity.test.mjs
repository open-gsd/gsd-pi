// Unit tests for the pure addon-identity helpers (R003 startup audit trail).
//
// Imports the COMPILED output from ../../dist/ (same pattern as the other
// tests in this package: run AFTER `pnpm run build`, never against src/).
// The helpers are pure — no addon require, no filesystem — so these tests
// never touch native/addon and never need a built .node binary.

import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { describeAddonIdentity, freshnessAdvisory, missingExpectedExports } =
  require("../../dist/addon-identity.js");

test("describeAddonIdentity renders source, platform and ok exports", () => {
  const line = describeAddonIdentity({
    source: "C:\\repo\\native\\addon\\gsd_engine.win32-x64.node",
    platformTag: "win32-x64",
    loadedExportsOk: true,
  });
  assert.equal(
    line,
    "[gsd] Native addon loaded from C:\\repo\\native\\addon\\gsd_engine.win32-x64.node (platform win32-x64; expected exports: ok)",
  );
});

test("describeAddonIdentity lists missing expected exports", () => {
  const line = describeAddonIdentity({
    source: "@opengsd/engine-win32-x64-msvc",
    platformTag: "win32-x64",
    loadedExportsOk: false,
    missingExports: ["SqliteFileIdentityLock", "ProjectionRootIdentityLock"],
  });
  assert.match(line, /^\[gsd\] Native addon loaded from /);
  assert.match(line, /expected exports: missing: SqliteFileIdentityLock, ProjectionRootIdentityLock/);
});

test("describeAddonIdentity tolerates missingExports absent while not ok", () => {
  const line = describeAddonIdentity({
    source: "some-source",
    platformTag: "linux-x64",
    loadedExportsOk: false,
  });
  assert.match(line, /expected exports: missing: /);
});

test("freshnessAdvisory: fresh local build vs older pinned → no advisory", () => {
  assert.equal(freshnessAdvisory(2000, 1000), null);
});

test("freshnessAdvisory: local build newer than pinned (dev rebuild) → no advisory", () => {
  assert.equal(freshnessAdvisory(5000, 100), null);
});

test("freshnessAdvisory: equal mtimes → no advisory (not strictly newer)", () => {
  assert.equal(freshnessAdvisory(1000, 1000), null);
});

test("freshnessAdvisory: local older than pinned → advisory citing build:native:dev", () => {
  const advisory = freshnessAdvisory(1000, 2000);
  assert.equal(typeof advisory, "string");
  assert.match(advisory, /pnpm run build:native:dev/);
  assert.match(advisory, /^\[gsd\]/);
});

test("freshnessAdvisory: pinned absent (null) → no advisory, never throws", () => {
  assert.equal(freshnessAdvisory(1000, null), null);
  assert.equal(freshnessAdvisory(1000, undefined), null);
});

test("freshnessAdvisory: local mtime absent (null) → no advisory, never throws", () => {
  assert.equal(freshnessAdvisory(null, 2000), null);
  assert.equal(freshnessAdvisory(undefined, 2000), null);
});

test("freshnessAdvisory: NaN mtime on either side → no advisory, never throws", () => {
  assert.equal(freshnessAdvisory(NaN, 2000), null);
  assert.equal(freshnessAdvisory(1000, NaN), null);
});

test("freshnessAdvisory: both NaN → no advisory, never throws", () => {
  assert.equal(freshnessAdvisory(NaN, NaN), null);
});

test("missingExpectedExports: all present → empty list", () => {
  const loaded = {
    SqliteFileIdentityLock: function () {},
    ProjectionRootIdentityLock: function () {},
  };
  assert.deepEqual(missingExpectedExports(loaded, ["SqliteFileIdentityLock", "ProjectionRootIdentityLock"]), []);
});

test("missingExpectedExports: mixed present/missing → only the missing ones listed", () => {
  const loaded = { SqliteFileIdentityLock: function () {} };
  assert.deepEqual(
    missingExpectedExports(loaded, ["SqliteFileIdentityLock", "ProjectionRootIdentityLock"]),
    ["ProjectionRootIdentityLock"],
  );
});

test("missingExpectedExports: non-function values count as missing", () => {
  const loaded = { SqliteFileIdentityLock: "not-a-function", ProjectionRootIdentityLock: null };
  assert.deepEqual(
    missingExpectedExports(loaded, ["SqliteFileIdentityLock", "ProjectionRootIdentityLock"]),
    ["SqliteFileIdentityLock", "ProjectionRootIdentityLock"],
  );
});

test("missingExpectedExports: empty addon → all expected listed", () => {
  assert.deepEqual(
    missingExpectedExports({}, ["SqliteFileIdentityLock", "ProjectionRootIdentityLock"]),
    ["SqliteFileIdentityLock", "ProjectionRootIdentityLock"],
  );
});