/**
 * A paused session goes on in the worktree of its milestone (#3723), and only there: a pause that
 * names another folder stops the start, and the pause stays saved.
 */

import { afterEach, describe, test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { startAuto } from "../auto.ts";
import { autoSession } from "../auto-runtime-state.ts";
import { openAutoPause } from "../db/writers/auto-pauses.ts";
import { _getAdapter, closeDatabase, insertMilestone, insertSlice, openDatabase } from "../gsd-db.ts";
import { assessInterruptedSession } from "../interrupted-session.ts";
import { parkMilestone } from "../milestone-actions.ts";
import { nextMilestoneId } from "../milestone-ids.ts";
import { externalProjectsRoot, repoIdentity } from "../repo-identity.ts";
import { _setProperLockfileForTests, isSessionLockHeld, releaseSessionLock } from "../session-lock.ts";
import { createWorkspace, scopeMilestone } from "../workspace.ts";
import { WorktreeLifecycle } from "../worktree-lifecycle.ts";
import { approvedProject } from "./helpers/approved-project.ts";
import { linkFolder, setEnv } from "./helpers/linked-state.ts";

const startFolder = process.cwd();
afterEach(() => {
  _setProperLockfileForTests(undefined);
  autoSession.reset();
  closeDatabase();
  process.chdir(startFolder);
});

function git(cwd: string, ...args: string[]): void {
  execFileSync("git", ["-c", "user.name=Example", "-c", "user.email=example@example.com", ...args], { cwd, stdio: "pipe" });
}

function repository(path: string): string {
  mkdirSync(path);
  git(path, "init", "-q");
  git(path, "commit", "-q", "--allow-empty", "-m", "start");
  return path;
}

/** A registered worktree of `project`. */
function worktree(project: string, name = "M001", path = join(project, ".gsd-worktrees", name)): string {
  git(project, "worktree", "add", "-q", "-b", `milestone/${name}`, path);
  return path;
}

/** A project with an open milestone, and another project beside it. With `linked`, its state is in the home of GSD. */
function setup(t: TestContext, { id = "M001", linked = false } = {}) {
  const top = realpathSync.native(mkdtempSync(join(tmpdir(), "gsd-resume-wt-")));
  const project = repository(join(top, "project"));
  t.after(() => {
    releaseSessionLock(project);
    closeDatabase();
    process.chdir(startFolder);
    rmSync(top, { recursive: true, force: true });
  });
  const other = repository(join(top, "other"));
  if (linked) {
    setEnv(t, { GSD_HOME: join(top, "home") });
    const state = join(externalProjectsRoot(), repoIdentity(project));
    mkdirSync(state, { recursive: true });
    linkFolder(join(project, ".gsd"), state);
  } else {
    mkdirSync(join(project, ".gsd"));
  }
  assert.equal(openDatabase(join(project, ".gsd", "gsd.db")), true);
  insertMilestone({ id, title: "Example", status: "active" });
  insertSlice({ id: "S01", milestoneId: id, title: "Example", status: "pending" });
  approvedProject(project);
  process.chdir(project);
  autoSession.reset();
  return { top, project, other };
}

type LockSync = NonNullable<Parameters<typeof _setProperLockfileForTests>[0]>["lockSync"];
const { lockSync } = createRequire(import.meta.url)("proper-lockfile") as { lockSync: LockSync };

/** Starts auto mode. A lock that is held stops it after it restored the pause, before the first unit. */
async function start(t: TestContext, project: string, options?: Parameters<typeof startAuto>[4], lock: LockSync = () => { throw new Error("lock is held"); }) {
  _setProperLockfileForTests({ lockSync: lock });
  const notices: string[] = [];
  const ctx = {
    ui: {
      notify: (message: string) => notices.push(message),
      setStatus: () => assert.fail("auto mode went on to its interface"),
    },
    sessionManager: { getSessionId: () => "example" },
    modelRegistry: { getAvailable: () => [], isProviderRequestReady: () => false },
  };
  await startAuto(ctx as never, { getThinkingLevel: () => "off" } as never, project, false, options);
  return notices;
}

const openPauses = () => _getAdapter()!.prepare("SELECT * FROM auto_pauses WHERE closed_at IS NULL").all();

/** The folder of the scope, or null when nothing built one. */
const scopeFolder = () => autoSession.scope && (autoSession.scope.workspace.worktreeRoot ?? autoSession.scope.workspace.projectRoot);

type Place = ReturnType<typeof setup>;
/** The folders of a saved pause that no session may use: the worktree, the owner, and the one that the message names. */
const wrong: Record<string, (place: Place) => { saved: string | null; owner?: string; named?: string }> = {
  "the owner is another project": ({ other }) => ({ saved: null, owner: other, named: other }),
  "the owner of the right worktree is another project": ({ project, other }) => ({ saved: worktree(project), owner: other, named: other }),
  "the worktree of another milestone": ({ project }) => ({ saved: worktree(project, "M002") }),
  "a registered worktree of another project": ({ other }) => ({ saved: worktree(other) }),
  "a worktree of another project at the right place": ({ project, other }) => ({ saved: worktree(other, "M001", join(project, ".gsd-worktrees", "M001")) }),
  "a folder inside the right worktree": ({ project }) => {
    const saved = join(worktree(project), "src");
    mkdirSync(saved);
    return { saved };
  },
  "a linked container": ({ top, project }) => {
    worktree(project, "M001", join(top, "elsewhere", "M001"));
    symlinkSync(join(top, "elsewhere"), join(project, ".gsd-worktrees"), "junction");
    return { saved: join(project, ".gsd-worktrees", "M001") };
  },
  "a folder that only looks like a worktree": ({ project }) => {
    const saved = join(project, ".gsd-worktrees", "M001");
    mkdirSync(saved, { recursive: true });
    writeFileSync(join(saved, ".git"), `gitdir: ${join(project, ".git", "worktrees", "M001")}\n`);
    return { saved };
  },
  "the missing worktree of another milestone": ({ project }) => ({ saved: join(project, ".gsd", "worktrees", "M002") }),
  "a missing folder in a linked container": ({ top, project }) => {
    mkdirSync(join(top, "elsewhere"));
    symlinkSync(join(top, "elsewhere"), join(project, ".gsd-worktrees"), "junction");
    return { saved: join(project, ".gsd-worktrees", "M001") };
  },
  "a missing folder at another place": ({ top }) => ({ saved: join(top, "missing", "M001") }),
};

/** The folders in which a project has its worktrees. A pause can name the folder through the link or by its real path. */
const containers: Record<string, { parts: string[]; linked?: boolean; real?: boolean }> = {
  "beside the state": { parts: [".gsd-worktrees"] },
  "in the state": { parts: [".gsd", "worktrees"] },
  "in the linked state": { parts: [".gsd", "worktrees"], linked: true },
  "in the linked state, by its real path": { parts: [".gsd", "worktrees"], linked: true, real: true },
};

for (const [kind, pause, resumed] of [
  ["a paused session", { blockerKind: "user_request" }, "Resuming paused session for "],
  ["a retry without a person", { blockerKind: "machine_fixable", pauseReason: "recovery:tool-unavailable/retry | Example | retry the unit" }, "Paused session for "],
] as const) {
  describe(kind, () => {
    const save = (project: string, worktreePath: string | null, originalBasePath = project, milestoneId = "M001") =>
      openAutoPause({ ...pause, milestoneId, worktreePath, originalBasePath });
    /** Starts auto mode and returns the folder in which the session goes on. */
    const goesOn = async (t: TestContext, project: string, id = "M001") => {
      const notices = await start(t, project);
      assert.ok(notices.some((notice) => notice.startsWith(resumed + id)), notices.join("\n"));
      assert.equal(autoSession.originalBasePath, project);
      return realpathSync.native(scopeFolder()!);
    };

    for (const [place, { parts, linked, real }] of Object.entries(containers)) {
      test(`goes on in its worktree ${place}, and in the project when that one is gone`, async (t) => {
        const { project } = setup(t, { linked });
        const written = worktree(project, "M001", join(project, ...parts, "M001"));
        const own = realpathSync.native(written);
        const saved = real ? own : written;
        save(project, saved);
        assert.equal(await goesOn(t, project), own);

        autoSession.reset();
        git(project, "worktree", "remove", "--force", own);
        save(project, saved);
        assert.equal(await goesOn(t, project), project);
      });
    }

    test("goes on in the project when it has no worktree", async (t) => {
      const { project } = setup(t);
      save(project, null);
      assert.equal(await goesOn(t, project), project);
    });

    for (const last of ["M000", "M999"]) for (const unique of [false, true]) {
      test(`goes on with the milestone after ${last}, ${unique ? "with" : "without"} unique ids`, async (t) => {
        const id = nextMilestoneId([last], unique);
        const { project } = setup(t, { id });
        const own = worktree(project, id);
        save(project, own, project, id);
        assert.equal(await goesOn(t, project, id), own);
      });
    }

    for (const [where, pausedHere] of [["a new process", false], ["the process that paused", true]] as const) {
      describe(`in ${where}, with the real session lock`, () => {
        /** A saved pause, and a lock that calls `underLock` at the first look at that pause after GSD took it. */
        const prepare = async (t: TestContext, underLock: (project: string) => void) => {
          const { project } = setup(t);
          const own = worktree(project);
          save(project, own);
          const options = pausedHere ? { interrupted: await assessInterruptedSession(project) } : undefined;
          if (pausedHere) {
            Object.assign(autoSession, { paused: true, originalBasePath: project, currentMilestoneId: "M001", scope: scopeMilestone(createWorkspace(own), "M001") });
          }
          const adopt = t.mock.method(WorktreeLifecycle.prototype, "resumeFromPausedSession");
          const looks: unknown[] = [];
          const lock: LockSync = (...args) => {
            const release = lockSync(...args);
            const db = _getAdapter()!;
            const real = db.prepare.bind(db);
            t.mock.method(db, "prepare", (sql: string) => {
              if (looks.length === 0 && sql.startsWith("SELECT * FROM auto_pauses WHERE scope")) {
                looks.push([isSessionLockHeld(project), scopeFolder()]);
                underLock(project);
              }
              return real(sql);
            });
            return release;
          };
          const stopped = (notices: string[], text: string) => {
            assert.deepEqual(looks, [[true, own]], "GSD looked at the pause under the lock, with a scope for its folder");
            assert.deepEqual(notices.filter((notice) => notice.startsWith("Auto-mode blocked")), [text]);
            assert.equal(notices.at(-1), text);
            assert.equal(adopt.mock.callCount(), 0, "no folder is adopted");
            assert.equal(isSessionLockHeld(project), false, "the lock is released");
            assert.deepEqual([".gsd.lock", join(".gsd", "auto.lock")].filter((name) => existsSync(join(project, name))), [], "no lock file is left");
            assert.deepEqual([autoSession.paused, autoSession.active, autoSession.basePath, process.cwd()], [false, false, "", project]);
            assert.equal(autoSession.scope, null, "no scope is left");
          };
          return { project, own, options, lock, adopt, looks, stopped };
        };

        test("stops when the pause cannot be read again, and keeps it", async (t) => {
          const { project, options, lock, stopped } = await prepare(t, () => { throw new Error("database is locked"); });
          const before = openPauses();
          let notices: string[] = [];
          await assert.doesNotReject(async () => { notices = await start(t, project, options, lock); });
          stopped(notices, "Auto-mode blocked — GSD could not read the saved pause. It stays saved. Run /gsd auto again to go on from it.");
          assert.deepEqual(openPauses(), before);
        });

        test("stops when another pause takes its place, and keeps that one", async (t) => {
          const { project, options, lock, stopped } = await prepare(t, (folder) => {
            openAutoPause({ ...pause, milestoneId: "M001", worktreePath: null, originalBasePath: folder, pausedAt: "2026-01-01T00:00:00.000Z" });
          });
          const notices = await start(t, project, options, lock);
          stopped(notices, "Auto-mode blocked — another pause was saved before GSD had the session lock. It stays saved. Run /gsd auto again to go on from it.");
          assert.deepEqual(openPauses().map((row) => [row["worktree_path"], row["paused_at"]]), [[null, "2026-01-01T00:00:00.000Z"]]);
        });

        test("goes on from the same pause", async (t) => {
          const { project, own, options, lock, adopt, looks } = await prepare(t, () => {});
          await assert.rejects(start(t, project, options, lock), /auto mode went on to its interface/);
          assert.deepEqual(looks, [[true, own]]);
          assert.deepEqual(adopt.mock.calls.map(({ result }) => result), [{ ok: true, path: own }]);
        });
      });
    }

    for (const [name, create] of Object.entries(wrong)) {
      test(`stops with a pause that names ${name}`, async (t) => {
        const place = setup(t);
        const { saved, owner = place.project, named = saved! } = create(place);
        save(place.project, saved, owner);
        const before = openPauses();

        const notices = await start(t, place.project);

        assert.equal(notices.length, 1, notices.join("\n"));
        assert.ok(notices[0]!.startsWith(`Auto-mode blocked — the saved pause of M001 names ${named}. `), notices[0]);
        assert.deepEqual([autoSession.scope, autoSession.basePath, process.cwd()], [null, "", place.project]);
        assert.deepEqual(openPauses(), before);
      });
    }
  });
}

test("looks at the folder again before the session works in it", async (t) => {
  const { project, other } = setup(t);
  const own = worktree(project);
  openAutoPause({ blockerKind: "user_request", milestoneId: "M001", worktreePath: own, originalBasePath: project });
  const interrupted = await assessInterruptedSession(project);
  // The session of this process is paused, and now another worktree takes the place.
  Object.assign(autoSession, { paused: true, basePath: project, originalBasePath: project, currentMilestoneId: "M001" });
  renameSync(own, join(dirname(project), "moved"));
  worktree(other, "M001", own);
  const before = openPauses();
  let held = 0;

  const notices = await start(t, project, { interrupted }, () => { held += 1; return () => { held -= 1; }; });

  assert.ok(notices.length === 1 && notices[0]!.includes(`names ${own}. `), notices.join("\n"));
  assert.deepEqual([autoSession.basePath, autoSession.active, autoSession.paused, process.cwd()], [project, false, false, project]);
  assert.deepEqual([held, openPauses()], [0, before]);
});

test("a project that was moved goes on in its new folder", async (t) => {
  const { top, project } = setup(t);
  const gone = join(top, "before");
  openAutoPause({ blockerKind: "user_request", milestoneId: "M001", worktreePath: join(gone, ".gsd-worktrees", "M001"), originalBasePath: gone });
  const notices = await start(t, project);
  assert.ok(notices.includes("Resuming paused session for M001."), notices.join("\n"));
  assert.deepEqual([scopeFolder(), autoSession.originalBasePath], [project, project]);
});

test("a parked milestone gives the pause up, as the message says", async (t) => {
  const { project, other } = setup(t);
  openAutoPause({ blockerKind: "user_request", milestoneId: "M001", worktreePath: worktree(other), originalBasePath: project });
  assert.match((await start(t, project))[0]!, /run \/gsd park M001, then \/gsd auto, then \/gsd unpark M001\.$/);
  assert.equal(await parkMilestone(project, "M001", "Example"), true);
  await start(t, project);
  assert.deepEqual(openPauses(), []);
});
