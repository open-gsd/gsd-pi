// Project/App: gsd-pi
// File Purpose: Verifies that a plan file change that a stopped process left
// open is finished before plan files are compared, and never hides a user edit.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import type { ExtensionAPI, ExtensionCommandContext } from "@gsd/pi-coding-agent";
import {
  _latchProjectionRootIdentityLockForTest,
  _resetProjectionRootIdentityLockHealthForTest,
  acquireProjectionRootIdentityLock,
  isProjectionRootIdentityLockAvailable,
} from "@gsd/native/file-identity";

import { atomicWriteSync } from "../atomic-write.ts";
import { dispatchDirectPhase } from "../auto-direct-dispatch.ts";
import { handleDbRestoreBackup, handleSync } from "../commands-maintenance.ts";
import { readCompatMarker } from "../compat/compat-marker.ts";
import { _setProjectionMutationBeforeClaimForTest } from "../database-maintenance-fence.ts";
import { migrateToFlatPhase } from "../flat-phase-migration.ts";
import { SCHEMA_VERSION } from "../db/engine.ts";
import { _dispatchWorkflowForTest } from "../guided-flow.ts";
import { _getAdapter, closeDatabase } from "../gsd-db.ts";
import {
  _recoverManagedProjectionMutationsForTest,
  _setManagedProjectionRootBoundaryForTest,
  applyManagedProjectionMutation,
  beginManagedProjectionMutation,
  commitManagedProjectionMutation,
  finishOpenProjectionMutations,
  loadUnboundProjectionEvidence,
  loadUnboundProjectionEvidenceLockFree,
  previewUnboundProjectionEvidenceResolution,
  resolveUnboundProjectionEvidence,
  retainManagedProjectionMutation,
} from "../managed-projection-history.ts";
import { quarantineProjectionEvidence } from "../projection-observation.ts";
import {
  describeHeldProjectionChanges,
  preserveProjectionChangesBeforeDispatch,
  rebuildMarkdownProjectionsFromDb,
  repairProjectionDrift,
} from "../projection-worker.ts";
import { heldProjectionChangesBeforeDispatch, reconcileBeforeSpawn } from "../state-reconciliation/spawn-gate.ts";
import { makeProject } from "./helpers/stuck-project.ts";

const skip = !isProjectionRootIdentityLockAvailable();
const roadmap = "phases/01-foundation/01-ROADMAP.md";
type Action = "replace" | "remove" | "new";

function commandContext(notify: (message: string, level?: string) => void): ExtensionCommandContext {
  return {
    ui: { notify },
    newSession: () => assert.fail("started a session"),
  } as unknown as ExtensionCommandContext;
}

async function project(t: TestContext) {
  const base = makeProject(t);
  const title = (text: string) => _getAdapter()!.prepare("UPDATE slices SET title = ?").run(text);
  const file = join(base, ".gsd", roadmap);
  title("New title");
  await rebuildMarkdownProjectionsFromDb(base);
  const newText = readFileSync(file, "utf8");
  title("Old title");
  await rebuildMarkdownProjectionsFromDb(base);
  assert.match(readFileSync(file, "utf8"), /Old title/);
  title("New title");
  return { base, file, newText };
}

// Like managed-projection-interruption, interrupt after a real file operation.
// Close the handle without aborting so the next call sees the unfinished journal.
function stopChange(file: string, action: Action, newText: string, step: number): boolean {
  if (action === "new") rmSync(file);
  const mutation = action === "remove"
    ? beginManagedProjectionMutation(file, "remove", null, null)
    : beginManagedProjectionMutation(file, "write", newText, "utf8");
  assert.ok(mutation);
  const interrupted = new Error("interrupted");
  const changes = ["writeFile", "prepareFileTemporary", "quarantineFile", "exchangePaths", "removeFileViaGuardExact", "removeFile"];
  let count = 0;
  const handle = new Proxy(mutation.handle, {
    get(target, key) {
      const value = Reflect.get(target, key) as unknown;
      if (typeof value !== "function") return value;
      return (...args: unknown[]) => {
        const result = value.apply(target, args) as unknown;
        if (changes.includes(String(key)) && ++count === step) throw interrupted;
        return result;
      };
    },
  });
  const observed = { ...mutation, handle };
  let committing = false;
  try {
    if (step === 0) throw interrupted;
    applyManagedProjectionMutation(observed);
    committing = true;
    commitManagedProjectionMutation(observed);
    return false;
  } catch (error) {
    if (!committing) retainManagedProjectionMutation(mutation);
    if (error !== interrupted) throw error;
    return true;
  }
}

const journal = (base: string) => readdirSync(join(base, ".gsd/migration/projection-mutations"));
const leftovers = (base: string) => readdirSync(join(base, ".gsd"), { recursive: true }).map(String)
  .filter((path) => path.includes(".gsd-projection-") || /quarantine.*\.md$/.test(path));

const firstSteps = {
  "dispatch": async (base: string) => {
    const result = await preserveProjectionChangesBeforeDispatch(base);
    assert.deepEqual([result.held, result.errors], [[], []]);
    assert.deepEqual(journal(base), []);
    assert.deepEqual((await repairProjectionDrift(base)).errors, []);
    return result.preserved.map((entry) => entry.quarantinePath);
  },
  "rebuild": async (base: string) => {
    const result = await rebuildMarkdownProjectionsFromDb(base);
    assert.deepEqual(result.errors, []);
    return result.quarantinedPaths;
  },
};

// A rebuild starts the same way, so it needs only the stops that leave an empty or a new file.
const rebuildStops = { replace: [8, 9, 12, 13], remove: [6, 7], new: [2, 3] };

for (const [name, firstStep] of Object.entries(firstSteps)) {
  for (const action of ["replace", "remove", "new"] as const) {
    const operation = { replace: "replacement", remove: "removal", new: "creation" }[action];
    test(`${name} after interrupted file ${operation}`, { skip }, async (t) => {
      const { base, file, newText } = await project(t);
      const all = name === "dispatch";
      let stops = 0;
      for (const step of all ? Array.from({ length: 40 }, (_, index) => index) : rebuildStops[action]) {
        // The rebuild makes the old text the known text again.
        _getAdapter()!.prepare("UPDATE slices SET title = 'Old title'").run();
        await rebuildMarkdownProjectionsFromDb(base);
        rmSync(join(base, ".gsd/quarantine"), { recursive: true, force: true });
        _getAdapter()!.prepare("UPDATE slices SET title = 'New title'").run();
        if (!stopChange(file, action, newText, step)) break;
        stops++;
        // Neither a new file nor a write whose journal already closed can
        // prove it replaced the baseline. Preserve one copy in those cases.
        const keep = action === "new" || (action === "replace" && !journal(base).length);
        const copies = await firstStep(base);
        assert.deepEqual(copies.map((path) => readFileSync(path, "utf8")), keep ? [newText] : [], `stop ${step}`);
        assert.equal(readFileSync(file, "utf8"), newText, `stop ${step}`);
        assert.deepEqual([journal(base), leftovers(base).length, loadUnboundProjectionEvidence(base)], [[], copies.length, []], `stop ${step}`);
      }
      assert.ok(all ? stops > 3 && stops < 40 : stops === rebuildStops[action].length, `${stops} stops`);
    });
  }
}

test("a failed layout move does not turn a restored user note into a render baseline", { skip }, async (t) => {
  const { base, file } = await project(t);
  const root = join(base, ".gsd");
  const note = readFileSync(file, "utf8") + "\nMy own note\n";
  writeFileSync(file, note);
  mkdirSync(join(root, "milestones/M001"), { recursive: true });
  writeFileSync(join(root, "milestones/M001/M001-CONTEXT.md"), "from an old branch\n");
  const obstacles = ["DECISIONS.md", "REQUIREMENTS.md"].map((name) => join(root, name));
  for (const path of obstacles) {
    rmSync(path, { force: true });
    mkdirSync(path);
  }
  await assert.rejects(migrateToFlatPhase(base), /flat-phase migration render failed/);
  assert.equal(readFileSync(file, "utf8"), note);
  for (const path of obstacles) rmSync(path, { recursive: true });
  const result = await rebuildMarkdownProjectionsFromDb(base);
  assert.deepEqual(result.errors, []);
  assert.ok(result.quarantinedPaths.some((path) => readFileSync(path, "utf8") === note));
});

test("an ordinary managed copy over a known file cannot update the render baseline", { skip }, async (t) => {
  const { base, file } = await project(t);
  const before = readCompatMarker(base).projections[roadmap]!.sha;
  atomicWriteSync(file, "a copied user note");
  assert.equal(readCompatMarker(base).projections[roadmap]!.sha, before);
  const { quarantinedPaths } = await rebuildMarkdownProjectionsFromDb(base);
  assert.deepEqual(quarantinedPaths.map((path) => readFileSync(path, "utf8")), ["a copied user note"]);
});

for (const original of ["absent", "edited"]) {
  test(`replay skips the baseline when the original was ${original}`, { skip }, async (t) => {
    const { base, file, newText } = await project(t);
    const before = readCompatMarker(base).projections[roadmap]!.sha;
    if (original === "edited") writeFileSync(file, "a different original");
    assert.ok(stopChange(file, original === "absent" ? "new" : "replace", newText, 0));
    loadUnboundProjectionEvidence(base);
    assert.equal(readFileSync(file, "utf8"), newText);
    assert.equal(readCompatMarker(base).projections[roadmap]!.sha, before);
  });
}

// Interrupt a replay immediately after a real operation under the native lock.
function replay(base: string, after: (operation: string, path: string) => void): void {
  const root = join(base, ".gsd");
  const stat = lstatSync(root, { bigint: true });
  _recoverManagedProjectionMutationsForTest(() => {
    const handle = acquireProjectionRootIdentityLock(root, String(stat.dev), String(stat.ino));
    return new Proxy(handle, {
      get(target, key) {
        const value = Reflect.get(target, key) as unknown;
        if (typeof value !== "function") return value;
        return (...args: unknown[]) => {
          const result = value.apply(target, args) as unknown;
          after(String(key), String(args[0]));
          return result;
        };
      },
    });
  }, base);
}

for (const changed of ["identity", "bytes"]) {
  test(`a change of target ${changed} before the replay baseline keeps the previous hash`, { skip }, async (t) => {
    const { base, file, newText } = await project(t);
    const before = readCompatMarker(base).projections[roadmap]!.sha;
    assert.ok(stopChange(file, "replace", newText, 9));
    let edited = false;
    replay(base, (operation, path) => {
      if (operation !== "readFile" || path !== ".compat.json" || edited) return;
      edited = true;
      if (changed === "bytes") writeFileSync(file, "my edit");
      else {
        writeFileSync(join(base, "mine"), newText);
        renameSync(join(base, "mine"), file);
      }
    });
    assert.ok(edited);
    assert.equal(readCompatMarker(base).projections[roadmap]!.sha, before);
  });
}

test("after a second stop, dispatch holds a tracked in-place edit before the first exchange", { skip }, async (t) => {
  const { base, file, newText } = await project(t);
  execFileSync("git", ["init", "-q"], { cwd: base });
  execFileSync("git", ["add", "-f", ".gsd/phases"], { cwd: base });
  assert.ok(stopChange(file, "replace", newText, 0));
  assert.throws(() => replay(base, (op) => {
    if (op === "writeFile") throw new Error("stopped again");
  }), /stopped again/);
  assert.match(readFileSync(file, "utf8"), /Old title/);
  writeFileSync(file, "my edit\n");
  assert.match(await heldProjectionChangesBeforeDispatch(base) ?? "", /changed outside GSD/);
  assert.equal(readFileSync(file, "utf8"), "my edit\n");
  assert.ok(loadUnboundProjectionEvidence(base).some((entry) => entry.evidencePath === roadmap));
  assert.deepEqual(journal(base), []);
});

test("a Windows case change cannot move a retained file or its folder", { skip }, async (t) => {
  const { base, file, newText } = await project(t);
  assert.ok(stopChange(file, "replace", newText, 9));
  writeFileSync(join(base, "mine"), "my edit");
  renameSync(join(base, "mine"), file);
  const retained = finishOpenProjectionMutations(base);
  const platform = process.platform;
  t.after(() => Object.defineProperty(process, "platform", { value: platform }));
  Object.defineProperty(process, "platform", { value: "win32" });
  assert.ok(retained(join(base, ".gsd", roadmap.toLowerCase())));
  assert.ok(retained(join(base, ".gsd/PHASES")));
  assert.equal(retained(join(base, ".gsd/phase")), false);
});

test("dispatch only waits for a claim with an open journal and reports contention", { skip }, async (t) => {
  const { base, file, newText } = await project(t);
  let claims = 0;
  t.after(() => _setProjectionMutationBeforeClaimForTest(null));
  _setProjectionMutationBeforeClaimForTest(() => {
    claims++;
    throw new Error("gsd-db: Projection mutation remains fenced after the contention timeout");
  });
  assert.equal(await heldProjectionChangesBeforeDispatch(base), null);
  assert.equal(claims, 0);
  assert.ok(stopChange(file, "replace", newText, 9));
  assert.match(await heldProjectionChangesBeforeDispatch(base) ?? "", /another GSD process is writing plan files, try again/i);
  assert.equal(claims, 1);
  assert.equal(readFileSync(file, "utf8"), "");
});

for (const damage of ["journal", "record", "directory", "stray"]) {
  test(`recovery names the damaged ${damage} without quoting its contents and the suggested retry works`,
    { skip }, async (t) => {
      const { base, file, newText } = await project(t);
      const migration = join(base, ".gsd/migration");
      if (damage === "journal") assert.ok(stopChange(file, "replace", newText, 9));
      const name = damage === "journal" ? journal(base)[0]!
        : damage === "stray" ? ".gsd-stalled" : "unbound-projection-evidence.json";
      const path = join(migration, damage === "journal" || damage === "stray" ? "projection-mutations" : "", name);
      if (damage === "directory") mkdirSync(path);
      else writeFileSync(path, "Private Note inside a damaged file");
      if (damage === "record") {
        for (const read of [loadUnboundProjectionEvidence, loadUnboundProjectionEvidenceLockFree]) {
          assert.throws(() => read(base), (error: Error) => error.message.includes(name) && !error.message.includes("Private Note"));
        }
      }
      const dispatch = await heldProjectionChangesBeforeDispatch(base);
      if (damage === "journal") {
        assert.ok(dispatch && dispatch.includes(name));
        assert.doesNotMatch(dispatch, /Private Note/);
      } else assert.equal(dispatch, null);
      await assert.rejects(rebuildMarkdownProjectionsFromDb(base), (error: Error) => {
        assert.ok(error.message.includes(name), error.message);
        assert.doesNotMatch(error.message, /Private Note/);
        assert.match(error.message, /outside .gsd.*keep.*\/gsd rebuild markdown/i);
        if (damage !== "journal") assert.doesNotMatch(error.message, /move the .json files/);
        return true;
      });
      cpSync(join(base, ".gsd"), join(base, "backup"), { recursive: true });
      renameSync(path, join(base, name));
      assert.deepEqual((await rebuildMarkdownProjectionsFromDb(base)).errors, []);
      assert.equal(readFileSync(file, "utf8"), newText);
    });
}

for (const [cause, expected] of [
  ["projection root is busy", /in use by another GSD process.*try again/],
  ["control publication content evidence changed", /could not be finished\. Run \/gsd doctor\.$/],
] as const) {
  test(`"${cause}" gets its own message, without a promise that waiting helps`, { skip }, async (t) => {
    const { base, file, newText } = await project(t);
    assert.ok(stopChange(file, "replace", newText, 9));
    t.after(() => _setManagedProjectionRootBoundaryForTest(null));
    _setManagedProjectionRootBoundaryForTest(() => { throw new Error(cause); });
    const message = await heldProjectionChangesBeforeDispatch(base) ?? "";
    assert.match(message, expected);
    assert.doesNotMatch(message, /minute|wait|move/i);
  });
}

test("a tracked plan file that GSD was replacing does not hold the dispatch", { skip }, async (t) => {
  const { base, file, newText } = await project(t);
  execFileSync("git", ["init", "-q"], { cwd: base });
  execFileSync("git", ["add", "-f", ".gsd/phases"], { cwd: base });
  assert.equal(stopChange(file, "replace", newText, 9), true);
  assert.equal(readFileSync(file, "utf8"), "");
  assert.deepEqual((await preserveProjectionChangesBeforeDispatch(base)).held, []);
  assert.equal(readFileSync(file, "utf8"), newText);
});

function killAfterExchange(file: string, newText: string) {
  // Kill the writer while it still holds the claim and the native file lock.
  const ext = import.meta.url.endsWith(".ts") ? "ts" : "js";
  const loader = ext === "ts" ? "./resolve-ts.mjs" : "../../../../../../scripts/dist-test-resolve.mjs";
  const moduleUrl = (name: string) => JSON.stringify(new URL(`../${name}.${ext}`, import.meta.url).href);
  const result = spawnSync(process.execPath, [
    "--import", new URL(loader, import.meta.url).href, "--experimental-strip-types", "--input-type=module", "-e", `
      import { writeSync } from "node:fs";
      import { beginManagedProjectionMutation, applyManagedProjectionMutation } from ${moduleUrl("managed-projection-history")};
      import { withProjectionMutationSync } from ${moduleUrl("database-maintenance-fence")};
      const file = ${JSON.stringify(file)};
      withProjectionMutationSync(file, () => {
        const mutation = beginManagedProjectionMutation(file, "write", ${JSON.stringify(newText)}, "utf8");
        mutation.handle = new Proxy(mutation.handle, {
          get(target, key) {
            if (key !== "exchangePaths") return Reflect.get(target, key);
            return (...args) => {
              target.exchangePaths(...args);
              writeSync(1, "exchanged");
              process.kill(process.pid, "SIGKILL");
            };
          },
        });
        applyManagedProjectionMutation(mutation);
      });`,
  ], { encoding: "utf8", timeout: 30_000 });
  assert.ifError(result.error);
  assert.equal(result.stdout, "exchanged", result.stderr);
  if (process.platform === "win32") assert.notEqual(result.status, 0);
  else assert.equal(result.signal, "SIGKILL");
  assert.equal(readFileSync(file, "utf8"), "");
}

function prepareBackup(base: string) {
  const backup = join(base, ".gsd", `gsd.db.backup-v${SCHEMA_VERSION}.latest-99`);
  const db = _getAdapter()!;
  db.prepare("UPDATE slices SET title = 'Backup title'").run();
  db.prepare("VACUUM INTO ?").run(backup);
  db.prepare("UPDATE slices SET title = 'New title'").run();
  const hash = createHash("sha256").update(readFileSync(backup)).digest("hex");
  return async () => {
    closeDatabase();
    const notices: string[] = [];
    await handleDbRestoreBackup(commandContext((msg) => notices.push(msg)), base,
      `--backup ${backup} --consent=proceed:destructive-database-restore:sha256:${hash}`);
    assert.match(notices.join("\n"), /restored gsd\.db/);
  };
}

test("restore keeps a recorded edit of STATE.md after a stopped write", { skip }, async (t) => {
  const { base } = await project(t);
  const file = join(base, ".gsd", "STATE.md");
  const restore = prepareBackup(base);
  killAfterExchange(file, readFileSync(file, "utf8") + "\nUpdated projection\n");
  const note = "My note while the update was stopped.\n";
  writeFileSync(join(base, "mine"), note);
  renameSync(join(base, "mine"), file);
  const recorded = () => loadUnboundProjectionEvidence(base)
    .some((entry) => entry.kind === "canonical" && entry.evidencePath === "STATE.md");
  assert.ok(recorded());
  assert.deepEqual(journal(base), []);

  await restore();
  assert.equal(readFileSync(file, "utf8"), note);
  assert.ok(recorded());
});

test("a stopped roadmap write lets restore rebuild the other files from the backup", { skip }, async (t) => {
  const { base, file, newText } = await project(t);
  const restore = prepareBackup(base);
  assert.ok(stopChange(file, "replace", newText, 9));
  assert.equal(readFileSync(file, "utf8"), "");
  await restore();
  assert.deepEqual(journal(base), []);
  assert.match(readFileSync(join(base, ".gsd/phases/01-foundation/01-01-PLAN.md"), "utf8"), /Backup title/);
  assert.match(readFileSync(join(base, ".gsd/STATE.md"), "utf8"), /Backup title/);
});

test("rebuild and auto dispatch keep an in-place edit of STATE.md after a stop", { skip }, async (t) => {
  const { base } = await project(t);
  const file = join(base, ".gsd", "STATE.md");
  assert.ok(stopChange(file, "replace", readFileSync(file, "utf8") + "\nUpdated projection\n", 9));
  assert.equal(readFileSync(file, "utf8"), "");
  const note = "My note while the update was stopped.\n";
  writeFileSync(file, note);
  await rebuildMarkdownProjectionsFromDb(base);
  assert.equal(readFileSync(file, "utf8"), note);
  assert.deepEqual((await preserveProjectionChangesBeforeDispatch(base)).held, []);
  await repairProjectionDrift(base);
  assert.equal(readFileSync(file, "utf8"), note);
});

test("dispatch finishes a tracked replacement after SIGKILL but sync preview leaves it open", { skip }, async (t) => {
  const { base, file, newText } = await project(t);
  execFileSync("git", ["init", "-q"], { cwd: base });
  execFileSync("git", ["add", "-f", ".gsd/phases"], { cwd: base });
  killAfterExchange(file, newText);
  const notices: string[] = [];
  await handleSync(commandContext((msg) => notices.push(msg)), base, "--dry-run");
  assert.match(notices.join("\n"), /dry-run/);
  assert.equal(journal(base).length, 1);
  assert.equal(readFileSync(file, "utf8"), "");
  assert.equal(await heldProjectionChangesBeforeDispatch(base), null);
  assert.equal(readFileSync(file, "utf8"), newText);
  assert.deepEqual(journal(base), []);
  writeFileSync(file, "outside edit");
  assert.match((await heldProjectionChangesBeforeDispatch(base))!, /changed outside GSD/);
});

test("dispatch keeps an in-place edit of an untracked placeholder at the target", { skip }, async (t) => {
  const { base, file, newText } = await project(t);
  assert.equal(stopChange(file, "replace", newText, 9), true);
  assert.equal(readFileSync(file, "utf8"), "");
  writeFileSync(file, "my own text\n");
  assert.equal(await heldProjectionChangesBeforeDispatch(base), null);
  assert.equal(readFileSync(file, "utf8"), "my own text\n");
  assert.deepEqual(journal(base), []);
  assert.ok(loadUnboundProjectionEvidence(base).some((entry) => entry.evidencePath === roadmap));
});

test("dispatch stops with recovery guidance if the journal cannot be finished", { skip }, async (t) => {
  const { base, file, newText } = await project(t);
  assert.equal(stopChange(file, "replace", newText, 9), true);
  writeFileSync(join(base, ".gsd/migration/projection-mutations", journal(base)[0]!), "{}");
  const reason = await heldProjectionChangesBeforeDispatch(base);
  assert.match(reason ?? "", /could not be finished.*\/gsd doctor.*\/gsd rebuild markdown/);
  const errors: string[] = [];
  const ctx = commandContext((message, level) => { if (level === "error") errors.push(message); });
  const pi = { sendMessage: () => assert.fail("dispatched") } as unknown as ExtensionAPI;
  assert.equal(await _dispatchWorkflowForTest(pi, "Plan", "gsd-run", ctx, undefined, { basePath: base }), false);
  await dispatchDirectPhase(ctx, pi, "plan", base);
  assert.deepEqual(errors, [reason, reason]);
  assert.equal(readFileSync(file, "utf8"), "");
  assert.equal(journal(base).length, 1);
});

test("a later recovery error does not claim that replay moved nothing", { skip }, async (t) => {
  const { base, file, newText } = await project(t);
  assert.equal(stopChange(file, "replace", newText, 9), true);
  writeFileSync(join(base, ".gsd/migration/unbound-projection-evidence.json"), "{");
  await assert.rejects(preserveProjectionChangesBeforeDispatch(base), (error: Error) => {
    assert.match(error.message, /unbound-projection-evidence\.json/);
    assert.doesNotMatch(error.message, /No plan file was moved|move the \.json files/);
    return true;
  });
  assert.equal(readFileSync(file, "utf8"), newText);
  assert.deepEqual(journal(base), []);
  assert.equal(await heldProjectionChangesBeforeDispatch(base), null);
});

test("a user file at the target stays there and gets a recovery record", { skip }, async (t) => {
  const { base, file, newText } = await project(t);
  assert.equal(stopChange(file, "replace", newText, 9), true);
  // A rename, so that the file system cannot give the new file the identity of the empty one.
  writeFileSync(join(base, "mine.md"), "my own text\n");
  renameSync(join(base, "mine.md"), file);
  assert.deepEqual((await preserveProjectionChangesBeforeDispatch(base)).preserved, []);
  assert.equal(readFileSync(file, "utf8"), "my own text\n");
  assert.ok(loadUnboundProjectionEvidence(base).some((record) => record.evidencePath === roadmap));
  assert.deepEqual(journal(base), []);
});

test("a broken journal stops comparison until the journal is set aside", { skip }, async (t) => {
  const { base, file, newText } = await project(t);
  assert.equal(stopChange(file, "replace", newText, 9), true);
  const other = join(base, ".gsd/phases/01-foundation/01-01-PLAN.md");
  writeFileSync(other, "changed plan\n");
  const folder = join(base, ".gsd/migration/projection-mutations");
  const [name] = journal(base);
  writeFileSync(join(folder, name!), '{"x":1}');
  for (const run of [preserveProjectionChangesBeforeDispatch, rebuildMarkdownProjectionsFromDb]) {
    await assert.rejects(run(base), /could not be finished: managed projection mutation is invalid.*Run \/gsd doctor/);
  }
  assert.equal(readFileSync(file, "utf8"), "");
  assert.equal(readFileSync(other, "utf8"), "changed plan\n");
  assert.equal(existsSync(join(base, ".gsd/quarantine/projections")), false);
  mkdirSync(join(base, "kept"));
  renameSync(join(folder, name!), join(base, "kept", name!));
  assert.deepEqual((await rebuildMarkdownProjectionsFromDb(base)).errors, []);
  assert.match(readFileSync(file, "utf8"), /New title/);
});

// At the other stops the old comparison left records, which /gsd doctor resolves.
for (const step of [9, 10, 11]) {
  test(`a project whose empty target was moved to quarantine at stop ${step} is repaired`, { skip }, async (t) => {
    const { base, file, newText } = await project(t);
    assert.equal(stopChange(file, "replace", newText, step), true);
    mkdirSync(join(base, "moved"));
    renameSync(file, join(base, "moved/01-ROADMAP.md"));
    await preserveProjectionChangesBeforeDispatch(base);
    assert.equal(readFileSync(file, "utf8"), newText);
    assert.deepEqual([journal(base), leftovers(base), loadUnboundProjectionEvidence(base)], [[], [], []]);
  });
}

test("a replay before the comparison records the new baseline before closing the journal", { skip }, async (t) => {
  const { base, file, newText } = await project(t);
  assert.equal(stopChange(file, "replace", newText, 9), true);
  assert.deepEqual(loadUnboundProjectionEvidence(base), []);
  assert.deepEqual(journal(base), []);
  assert.deepEqual((await preserveProjectionChangesBeforeDispatch(base)).preserved, []);
  assert.equal(readFileSync(file, "utf8"), newText);
});

test("a retained file stops single-file quarantine before its caller can clear the summary", { skip }, async (t) => {
  const { base, file, newText } = await project(t);
  assert.equal(stopChange(file, "replace", newText, 9), true);
  writeFileSync(join(base, "mine.md"), "my own text\n");
  renameSync(join(base, "mine.md"), file);
  assert.throws(() => quarantineProjectionEvidence(base, file), /unresolved recovery evidence/);
  assert.equal(readFileSync(file, "utf8"), "my own text\n");
  assert.deepEqual(journal(base), []);
});

test("a journal with a path outside the managed tree stops comparison before another file moves", { skip }, async (t) => {
  const { base, file, newText } = await project(t);
  assert.equal(stopChange(file, "replace", newText, 9), true);
  const path = join(base, ".gsd/migration/projection-mutations", journal(base)[0]!);
  const entry = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  writeFileSync(join(base, "mine.md"), "unchanged\n");
  writeFileSync(path, JSON.stringify({ ...entry, logicalPath: "../mine.md" }));
  await assert.rejects(preserveProjectionChangesBeforeDispatch(base), /managed projection mutation is invalid/);
  assert.equal(readFileSync(file, "utf8"), "");
  assert.equal(readFileSync(join(base, "mine.md"), "utf8"), "unchanged\n");
});

test("without the native lock a pending change blocks comparison and a fallback write", { skip }, async (t) => {
  const { base, file, newText } = await project(t);
  assert.equal(stopChange(file, "replace", newText, 9), true);
  t.after(_resetProjectionRootIdentityLockHealthForTest);
  _latchProjectionRootIdentityLockForTest();
  await assert.rejects(preserveProjectionChangesBeforeDispatch(base), /native/i);
  assert.throws(() => atomicWriteSync(file, newText), /native/i);
  assert.equal(readFileSync(file, "utf8"), "");
  assert.equal(journal(base).length, 1);
});

test("a change just after publication keeps both the old text and the user's edit", { skip }, async (t) => {
  const { base, file, newText } = await project(t);
  const oldText = readFileSync(file, "utf8");
  assert.equal(stopChange(file, "replace", newText, 9), true);
  const root = join(base, ".gsd");
  const path = join(root, "migration/projection-mutations", journal(base)[0]!);
  const entry = JSON.parse(readFileSync(path, "utf8")) as { replacementPath: string };
  renameSync(file, join(base, "moved"));
  const stat = lstatSync(root, { bigint: true });
  _recoverManagedProjectionMutationsForTest(() => {
    const handle = acquireProjectionRootIdentityLock(root, String(stat.dev), String(stat.ino));
    return new Proxy(handle, {
      get(target, key) {
        if (key === "quarantineFile") return (from: string, to: string) => {
          const identity = target.quarantineFile(from, to);
          if (to === roadmap) writeFileSync(file, "my edit\n");
          return identity;
        };
        const value = Reflect.get(target, key) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  }, base);
  assert.equal(readFileSync(file, "utf8"), "my edit\n");
  assert.equal(readFileSync(join(root, entry.replacementPath), "utf8"), oldText);
  const retained = loadUnboundProjectionEvidence(base).map((record) => record.evidencePath);
  assert.ok(retained.includes(roadmap) && retained.includes(entry.replacementPath));
});

test("only the journal replayed under the lock can refresh a baseline", { skip }, async (t) => {
  const { base, file, newText } = await project(t);
  assert.equal(stopChange(file, "replace", newText, 9), true);
  const path = join(base, ".gsd/migration/projection-mutations", journal(base)[0]!);
  const saved = readFileSync(path);
  const plan = "phases/01-foundation/01-01-PLAN.md";
  const other = join(base, ".gsd", plan);
  writeFileSync(other, "my plan\n");
  writeFileSync(path, JSON.stringify({ logicalPath: plan, content: "my plan\n", encoding: "utf8" }));
  t.after(() => _setManagedProjectionRootBoundaryForTest(null));
  _setManagedProjectionRootBoundaryForTest(() => {
    _setManagedProjectionRootBoundaryForTest(null);
    writeFileSync(path, saved);
  });
  const { preserved } = await preserveProjectionChangesBeforeDispatch(base);
  assert.deepEqual(preserved.map((item) => item.sourcePath), [other]);
  assert.equal(readFileSync(preserved[0]!.quarantinePath, "utf8"), "my plan\n");
  assert.equal(readFileSync(file, "utf8"), newText);
});

// Early: the old text is still at the target. Middle: the empty placeholder.
// Late: the new text is there and the journal is still open.
const editStops = { early: 2, middle: 9, late: 14 };
const beforeWork = {
  "guided dispatch": async (base: string) => await heldProjectionChangesBeforeDispatch(base) ?? "",
  "auto dispatch": async (base: string) => {
    const { held } = await preserveProjectionChangesBeforeDispatch(base);
    return held.length ? describeHeldProjectionChanges(base, held) : "";
  },
  "parallel workers": async (base: string) => {
    const gate = await reconcileBeforeSpawn(base);
    return gate.ok ? "" : gate.reason;
  },
};

for (const [caller, check] of Object.entries(beforeWork)) {
  for (const [when, step] of Object.entries(editStops)) {
    for (const edit of ["in place", "renamed over"]) {
      test(`${caller}: a tracked edit (${edit}) after a stop (${when}) is held`, { skip }, async (t) => {
        const { base, file, newText } = await project(t);
        execFileSync("git", ["init", "-q"], { cwd: base });
        execFileSync("git", ["add", "-f", ".gsd/phases"], { cwd: base });
        assert.ok(stopChange(file, "replace", newText, step));
        assert.equal(journal(base).length, 1);
        if (edit === "in place") writeFileSync(file, "my edit\n");
        else {
          writeFileSync(join(base, "mine"), "my edit\n");
          renameSync(join(base, "mine"), file);
        }
        // The first check replays the journal; the second one finds only its record.
        for (let pass = 0; pass < 2; pass++) {
          assert.match(await check(base), /changed outside GSD: \.gsd\/phases\/01-foundation\/01-ROADMAP\.md\./);
          assert.equal(readFileSync(file, "utf8"), "my edit\n");
          assert.equal(existsSync(join(base, ".gsd/quarantine")), false);
        }
      });
    }
  }
}

test("the steps in the hold message end the hold and keep the edit", { skip }, async (t) => {
  const { base, file, newText } = await project(t);
  execFileSync("git", ["init", "-q"], { cwd: base });
  execFileSync("git", ["add", "-f", ".gsd/phases"], { cwd: base });
  assert.ok(stopChange(file, "replace", newText, 2));
  writeFileSync(file, "my edit\n");
  assert.match(await heldProjectionChangesBeforeDispatch(base) ?? "", /\/gsd doctor.*record first.*\/gsd recover.*\/gsd rebuild markdown/);
  const records = loadUnboundProjectionEvidence(base);
  assert.ok(records.some((entry) => entry.evidencePath === roadmap));
  for (const { evidenceId } of records) {
    const { consent } = previewUnboundProjectionEvidenceResolution(base, evidenceId, "preserve");
    resolveUnboundProjectionEvidence(base, evidenceId, "preserve", consent);
  }
  assert.equal(readFileSync(file, "utf8"), "my edit\n");
  const result = await rebuildMarkdownProjectionsFromDb(base);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.quarantinedPaths.map((path) => readFileSync(path, "utf8")), ["my edit\n"]);
  assert.equal(readFileSync(file, "utf8"), newText);
  assert.equal(await heldProjectionChangesBeforeDispatch(base), null);
});

test("a stop right after a replay closes the journal finds the new baseline saved", { skip }, async (t) => {
  const { base, file, newText } = await project(t);
  execFileSync("git", ["init", "-q"], { cwd: base });
  execFileSync("git", ["add", "-f", ".gsd/phases"], { cwd: base });
  assert.ok(stopChange(file, "replace", newText, 9));
  assert.throws(() => replay(base, (operation, path) => {
    if (operation === "removeFile" && path.startsWith("migration/projection-mutations/")) throw new Error("stopped again");
  }), /stopped again/);
  assert.deepEqual(journal(base), []);
  assert.equal(readFileSync(file, "utf8"), newText);
  assert.equal(await heldProjectionChangesBeforeDispatch(base), null);
  assert.deepEqual((await preserveProjectionChangesBeforeDispatch(base)).held, []);
});

test("guided dispatch goes on after a record error if the change itself was finished", { skip }, async (t) => {
  const { base, file, newText } = await project(t);
  assert.ok(stopChange(file, "replace", newText, 9));
  writeFileSync(join(base, ".gsd/migration/unbound-projection-evidence.json"), "{");
  assert.equal(await heldProjectionChangesBeforeDispatch(base), null);
  assert.deepEqual(journal(base), []);
  assert.equal(readFileSync(file, "utf8"), newText);
});

test("a plan file that the user deleted after a stop does not stop guided dispatch", { skip }, async (t) => {
  const { base, file, newText } = await project(t);
  assert.ok(stopChange(file, "replace", newText, 2));
  rmSync(file);
  assert.equal(await heldProjectionChangesBeforeDispatch(base), null);
  assert.deepEqual(journal(base), []);
  for (const { evidenceId } of loadUnboundProjectionEvidence(base)) {
    const { consent } = previewUnboundProjectionEvidenceResolution(base, evidenceId, "preserve");
    resolveUnboundProjectionEvidence(base, evidenceId, "preserve", consent);
  }
  assert.deepEqual((await rebuildMarkdownProjectionsFromDb(base)).errors, []);
  assert.equal(readFileSync(file, "utf8"), newText);
});
