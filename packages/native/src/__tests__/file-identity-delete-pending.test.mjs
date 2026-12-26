import { test } from "node:test";
import assert from "node:assert/strict";
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

const require = createRequire(import.meta.url);

// #3177: on Windows the projection root lock deleted nodes with the classic
// FILE_DISPOSITION_INFO, which only marks a node delete-pending. While any
// other process still held the node (Defender scanning a file just written,
// the search indexer, an editor, a sync agent), its name stayed in the
// directory: reopening it failed with os error 5, renaming onto it failed with
// os error 183, and its parent could not be removed. The journaled control and
// exchange protocols reuse fixed names within milliseconds, so the failure
// stranded `.gsd-control-*` and `.gsd-projection-tmp-*` staging as retained
// recovery evidence and every later write to the path was refused.
//
// An external handle opened through Node's fs (libuv shares READ, WRITE and
// DELETE, the same shape those processes use) reproduces the window
// deterministically.
const windowsOnly = { skip: process.platform !== "win32" };

function openFixture(t) {
  const base = mkdtempSync(join(tmpdir(), "gsd-native-delete-pending-"));
  const root = join(base, ".gsd");
  mkdirSync(root, { recursive: true });
  const previousNativePreference = process.env.GSD_NATIVE_PREFER_LOCAL;
  process.env.GSD_NATIVE_PREFER_LOCAL = "1";
  const fileIdentity = require("../../dist/file-identity");
  fileIdentity._resetProjectionRootIdentityLockHealthForTest();
  const heldDescriptors = [];
  let lock;
  t.after(() => {
    for (const descriptor of heldDescriptors.splice(0)) {
      try {
        closeSync(descriptor);
      } catch {
        // already released by the test
      }
    }
    try {
      lock?.close();
    } finally {
      if (previousNativePreference === undefined) delete process.env.GSD_NATIVE_PREFER_LOCAL;
      else process.env.GSD_NATIVE_PREFER_LOCAL = previousNativePreference;
      rmSync(base, { recursive: true, force: true });
    }
  });
  return {
    root,
    open() {
      const stat = lstatSync(root, { bigint: true });
      lock = fileIdentity.acquireProjectionRootIdentityLock(
        realpathSync(root),
        stat.dev.toString(),
        stat.ino.toString(),
      );
      return lock;
    },
    // Holds the node open the way a scanner or indexer does, until the test ends.
    holdExternally(relativePath) {
      const descriptor = openSync(join(root, relativePath), "r");
      heldDescriptors.push(descriptor);
      return descriptor;
    },
  };
}

test("a removed file's name is free while another process still holds it", windowsOnly, (t) => {
  const fixture = openFixture(t);
  const lock = fixture.open();
  lock.writeFile("STATE.md", Buffer.from("first\n"));
  fixture.holdExternally("STATE.md");

  lock.removeFile("STATE.md");

  assert.equal(lock.pathExists("STATE.md"), false);
  lock.writeFile("STATE.md", Buffer.from("second\n"));
  assert.equal(readFileSync(join(fixture.root, "STATE.md"), "utf8"), "second\n");
});

test("rewriting a file that another process holds leaves no control staging behind", windowsOnly, (t) => {
  const fixture = openFixture(t);
  const lock = fixture.open();
  lock.writeFile("PROJECT.md", Buffer.from("v1\n"));
  fixture.holdExternally("PROJECT.md");

  lock.writeFile("PROJECT.md", Buffer.from("v2\n"));
  fixture.holdExternally("PROJECT.md");
  lock.writeFile("PROJECT.md", Buffer.from("v3\n"));

  assert.equal(readFileSync(join(fixture.root, "PROJECT.md"), "utf8"), "v3\n");
  assert.deepEqual(readdirSync(fixture.root).filter((name) => name.startsWith(".gsd-control-")), []);
});

test("a directory whose last child is still held elsewhere can be removed", windowsOnly, (t) => {
  const fixture = openFixture(t);
  mkdirSync(join(fixture.root, "milestones", "M001"), { recursive: true });
  writeFileSync(join(fixture.root, "milestones", "M001", "M001-ROADMAP.md"), "roadmap\n");
  const lock = fixture.open();
  fixture.holdExternally("milestones/M001/M001-ROADMAP.md");

  lock.removeFile("milestones/M001/M001-ROADMAP.md");
  lock.removeDirectory("milestones/M001");

  assert.equal(existsSync(join(fixture.root, "milestones", "M001")), false);
  assert.equal(lock.pathExists("milestones/M001"), false);
});
