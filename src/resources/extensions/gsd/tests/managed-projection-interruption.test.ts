// Plan file changes that stop between two file operations.
// File Purpose: Verifies that the next start finishes a write, replacement or
// removal after a stop at any file operation, and that it never takes a file
// that the journal cannot explain.

import assert from "node:assert/strict";
import {
  existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test, { type TestContext } from "node:test";

import {
  acquireProjectionRootIdentityLock,
  isProjectionRootIdentityLockAvailable,
  type ProjectionRootIdentityLock,
} from "@gsd/native/file-identity";

import {
  _recoverManagedProjectionMutationsForTest,
  applyManagedProjectionMutation,
  beginManagedProjectionMutation,
  commitManagedProjectionMutation,
  loadUnboundProjectionEvidence,
  retainManagedProjectionMutation,
} from "../managed-projection-history.ts";

const skip = !isProjectionRootIdentityLockAvailable();
const oldPlan = "old plan\n";
const newPlan = "new plan\n";
const notes = "notes/plan.md";
const roadmap = "phases/01-setup/01-ROADMAP.md";
type Action = "write" | "replace" | "remove";
type Step = (method: string, path: string) => void;

function begin(file: string, action: Action) {
  const mutation = action === "remove"
    ? beginManagedProjectionMutation(file, "remove", null, null)
    : beginManagedProjectionMutation(file, "write", newPlan, "utf8");
  assert.ok(mutation);
  return mutation;
}

function fixture(t: TestContext, action: Action, logicalPath = notes) {
  const base = mkdtempSync(join(tmpdir(), "gsd-plan-stop-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const root = join(base, ".gsd");
  const file = join(root, logicalPath);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(join(root, "gsd.db"), "");
  if (action !== "write") writeFileSync(file, oldPlan);
  return { base, root, file, logicalPath, action, mutation: begin(file, action) };
}
type Fixture = ReturnType<typeof fixture>;

// Calls a hook around every lock operation that changes a file. A throw from
// the hook leaves the files and the journal as a stopped process does.
function observe(handle: ProjectionRootIdentityLock, after: Step, before: Step): ProjectionRootIdentityLock {
  const changes = ["writeFile", "prepareFileTemporary", "quarantineFile", "exchangePaths", "removeFileViaGuardExact", "removeFile"];
  return new Proxy(handle, {
    get(target, key) {
      const value = Reflect.get(target, key) as unknown;
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        const changing = changes.includes(String(key));
        if (changing) before(String(key), String(args[0]));
        const result = value.apply(target, args) as unknown;
        if (changing) after(String(key), String(args[0]));
        return result;
      };
    },
  });
}

const nothing: Step = () => {};

function apply(f: Fixture, after: Step = nothing, before: Step = nothing): void {
  const mutation = { ...f.mutation, handle: observe(f.mutation.handle, after, before) };
  try {
    applyManagedProjectionMutation(mutation);
  } catch (error) {
    retainManagedProjectionMutation(mutation);
    throw error;
  }
  commitManagedProjectionMutation(mutation);
}

function replay(f: Fixture, after: Step = nothing, before: Step = nothing): void {
  const stat = lstatSync(f.root, { bigint: true });
  _recoverManagedProjectionMutationsForTest(() => observe(
    acquireProjectionRootIdentityLock(f.root, String(stat.dev), String(stat.ino)), after, before,
  ), f.base);
}

function stopAt(run: (after: Step) => void, matches: (method: string, path: string, count: number) => boolean): void {
  let count = 0;
  assert.throws(() => run((method, path) => {
    if (matches(method, path, ++count)) throw new Error("stopped here");
  }), /stopped here/u);
}

function assertFinished(f: Fixture): void {
  assert.deepEqual(readdirSync(dirname(f.file)), f.action === "remove" ? [] : [basename(f.file)]);
  if (f.action !== "remove") assert.equal(readFileSync(f.file, "utf8"), newPlan);
  assert.deepEqual(readdirSync(join(f.root, "migration/projection-mutations")), []);
  assert.deepEqual(JSON.parse(readFileSync(join(f.root, "migration/managed-outputs.json"), "utf8")), [f.logicalPath]);
  assert.deepEqual(loadUnboundProjectionEvidence(f.base), []);
}

function assertKept(f: Fixture, path: string, bytes: Buffer): void {
  const inode = lstatSync(path, { bigint: true }).ino;
  for (let pass = 0; pass < 2; pass++) {
    replay(f);
    assert.deepEqual(readFileSync(path), bytes);
    assert.equal(lstatSync(path, { bigint: true }).ino, inode);
    assert.equal(existsSync(f.mutation.journalPath), false);
    assert.ok(loadUnboundProjectionEvidence(f.base).some((row) => join(f.root, row.evidencePath) === path));
  }
}

for (const logicalPath of [notes, roadmap]) {
  test(`${logicalPath} can be written, replaced, removed and written again`, { skip }, (t) => {
    const f = fixture(t, "write", logicalPath);
    apply(f);
    assertFinished(f);
    for (const action of ["replace", "remove", "write"] as const) {
      if (action === "replace") writeFileSync(f.file, oldPlan);
      const next = { ...f, action, mutation: begin(f.file, action) };
      apply(next);
      assertFinished(next);
    }
  });

  for (const action of ["write", "replace", "remove"] as const) {
    for (const [start, run] of [["first apply", apply], ["replay", replay]] as const) {
      test(`${action} of ${logicalPath} finishes after a stop at any step of the ${start}`, { skip }, async (t) => {
        const prepare = (t: TestContext): Fixture => {
          const f = fixture(t, action, logicalPath);
          if (run === replay) retainManagedProjectionMutation(f.mutation);
          return f;
        };
        const steps: string[] = [];
        const dry = prepare(t);
        run(dry, (method) => {
          steps.push(method);
          // A reader must never see a new plan file without its text.
          if (action === "write" && existsSync(dry.file)) assert.equal(readFileSync(dry.file, "utf8"), newPlan);
        });
        assertFinished(dry);
        for (const [index, method] of steps.entries()) {
          await t.test(`${index + 1} ${method}`, (t) => {
            const f = prepare(t);
            stopAt((after) => run(f, after), (_method, _path, count) => count === index + 1);
            replay(f);
            assertFinished(f);
          });
        }
      });
    }
  }
}

for (const action of ["write", "replace", "remove"] as const) {
  test(`${action} finishes after a second stop at any step of the cleanup`, { skip }, (t) => {
    for (let stop = 1, finished = false; !finished; stop++) {
      const f = fixture(t, action);
      stopAt((after) => apply(f, after), (method) => method === "prepareFileTemporary");
      let count = 0;
      try {
        replay(f, () => { if (++count === stop) throw new Error("stopped again"); });
        finished = true;
      } catch (error) {
        assert.match(String(error), /stopped again/u);
        replay(f);
      }
      assertFinished(f);
    }
  });
}

for (const action of ["write", "replace"] as const) {
  for (const length of [0, 4, newPlan.length]) {
    test(`${action} finishes after the first ${length} bytes of its staging file`, { skip }, (t) => {
      const f = fixture(t, action);
      retainManagedProjectionMutation(f.mutation);
      writeFileSync(join(f.root, f.mutation.temporaryPath!), newPlan.slice(0, length));
      replay(f);
      assertFinished(f);
    });
  }

  for (const bytes of ["new X", `${newPlan}more`]) {
    test(`${action} keeps a staging file with ${JSON.stringify(bytes)}`, { skip }, (t) => {
      const f = fixture(t, action);
      retainManagedProjectionMutation(f.mutation);
      const staging = join(f.root, f.mutation.temporaryPath!);
      writeFileSync(staging, bytes);
      assertKept(f, staging, Buffer.from(bytes));
    });
  }
}

for (const kind of ["folder", "link"] as const) {
  test(`a ${kind} in the staging slot stays`, { skip }, (t) => {
    const f = fixture(t, "write");
    retainManagedProjectionMutation(f.mutation);
    const staging = join(f.root, f.mutation.temporaryPath!);
    const outside = join(f.base, "outside");
    mkdirSync(kind === "folder" ? staging : outside);
    if (kind === "link") symlinkSync(outside, staging, process.platform === "win32" ? "junction" : "dir");
    writeFileSync(join(staging, "mine.md"), "mine");
    try {
      replay(f);
    } catch {
      assert.ok(existsSync(f.mutation.journalPath), "a stop must keep the journal");
    }
    assert.equal(lstatSync(staging).isSymbolicLink(), kind === "link");
    assert.equal(readFileSync(join(staging, "mine.md"), "utf8"), "mine");
  });
}

for (const [action, slot] of [
  ["replace", "replacementPath"], ["replace", "exchangeGuardPath"],
  ["remove", "quarantinePath"], ["remove", "exchangeGuardPath"],
] as const) {
  test(`${action} keeps other bytes in an unsaved ${slot}`, { skip }, (t) => {
    const f = fixture(t, action);
    const path = f.mutation[slot]!;
    stopAt((after) => apply(f, after), (method, created) => method === "prepareFileTemporary" && created === path);
    writeFileSync(join(f.root, path), "mine");
    assertKept(f, join(f.root, path), Buffer.from("mine"));
  });
}

for (const text of ["", newPlan, "my plan\n"]) {
  test(`a user file with ${JSON.stringify(text)} that appears before the rename stays`, { skip }, (t) => {
    const f = fixture(t, "write");
    assert.throws(() => apply(f, nothing, (method) => {
      if (method === "quarantineFile") writeFileSync(f.file, text, { flag: "wx" });
    }));
    assertKept(f, f.file, Buffer.from(text));
  });

  test(`a user file with ${JSON.stringify(text)} that appears before the next start stays`, { skip }, (t) => {
    const f = fixture(t, "write");
    retainManagedProjectionMutation(f.mutation);
    writeFileSync(f.file, text);
    assertKept(f, f.file, Buffer.from(text));
  });
}

test("a staging file that changed before the rename is not published", { skip }, (t) => {
  const f = fixture(t, "write");
  const staging = join(f.root, f.mutation.temporaryPath!);
  stopAt((after) => apply(f, after), (method) => method === "writeFile");
  writeFileSync(staging, "changed\n");
  assertKept(f, staging, Buffer.from("changed\n"));
  assert.equal(existsSync(f.file), false);
});

for (const text of ["", "my edit\n"]) {
  test(`an edit to ${JSON.stringify(text)} after the rename stays`, { skip }, (t) => {
    const f = fixture(t, "write");
    stopAt((after) => apply(f, after), (method) => method === "writeFile" && existsSync(f.file));
    writeFileSync(f.file, text);
    assertKept(f, f.file, Buffer.from(text));
  });
}

// Earlier versions reserved a new target with an empty file, saved its
// identity and exchanged it with the staging file.
function reserveTarget(f: Fixture, saved: boolean): void {
  const { handle, journalPath, targetRoot: _targetRoot, ...journal } = f.mutation;
  journal.temporaryIdentity = handle.prepareFileTemporary(journal.temporaryPath!, Buffer.from(newPlan));
  const identity = handle.prepareFileTemporary(journal.logicalPath, Buffer.alloc(0));
  if (saved) journal.placeholderIdentity = identity;
  writeFileSync(journalPath, JSON.stringify({ ...journal, operation: "v2-write" }));
  retainManagedProjectionMutation(f.mutation);
}

test("a new file that an earlier version left unfinished is finished after a stop at any step", { skip }, (t) => {
  for (let stop = 1, finished = false; !finished; stop++) {
    const f = fixture(t, "write");
    reserveTarget(f, true);
    let count = 0;
    try {
      replay(f, () => { if (++count === stop) throw new Error("stopped again"); });
      finished = true;
      assert.ok(stop > 5, "the earlier journal must still use the exchange");
    } catch (error) {
      assert.match(String(error), /stopped again/u);
      replay(f);
    }
    assertFinished(f);
  }
});

test("an empty target that an earlier version did not save stays for review", { skip }, (t) => {
  const f = fixture(t, "write");
  reserveTarget(f, false);
  assertKept(f, f.file, Buffer.alloc(0));
});
