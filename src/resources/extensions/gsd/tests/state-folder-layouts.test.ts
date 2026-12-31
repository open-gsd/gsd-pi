// gsd-pi — The layouts of `.gsd` that GSD uses without a question.

import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, test, type TestContext } from "node:test";

import { openWorkflowDatabase } from "../db-workspace.ts";
import { closeDatabase } from "../gsd-db.ts";
import { _clearGsdRootCache, gsdRoot, projectStateProblem } from "../paths.ts";
import { ensureGsdSymlink } from "../repo-identity.ts";
import { validateDirectory } from "../validate-directory.ts";
import { git, linkFolder, makeLinkedState, setEnv, writeRepoMeta, type LinkedStateFixture } from "./helpers/linked-state.ts";

/** GSD works in `folder` without an answer of the user and keeps its database in `state`. */
function assertUsed(folder: string, state: string): void {
  _clearGsdRootCache();
  const checked = validateDirectory(folder);
  assert.notEqual(checked.severity, "blocked", checked.reason);
  assert.equal(realpathSync.native(gsdRoot(folder)), realpathSync.native(state));
  const opened = openWorkflowDatabase(folder);
  assert.equal(opened.ok, true, JSON.stringify(opened));
  closeDatabase();
  assert.equal(existsSync(join(state, "gsd.db")), true);
}

/** Links the state of the project as GSD does it. Returns the state folder. */
function ownState(project: string): string {
  const state = ensureGsdSymlink(project);
  assert.equal(realpathSync.native(join(project, ".gsd")), realpathSync.native(state));
  return state;
}

/** A state folder beside the one that GSD works out now. */
function keptState({ home, project }: LinkedStateFixture, names: Parameters<typeof writeRepoMeta>[1]): string {
  const state = join(home, "projects", "kept");
  mkdirSync(state, { recursive: true });
  writeRepoMeta(state, names);
  linkFolder(join(project, ".gsd"), state);
  return state;
}

/** The folder of an isolated subagent for a start in `project`. */
const copyFolder = ({ home, project }: LinkedStateFixture) => join(home, "wt", Buffer.from(project).toString("base64url"), "task-1");

describe("GSD uses .gsd without a question", () => {
  test("a real folder", (t) => {
    const { project } = makeLinkedState(t);
    mkdirSync(join(project, ".gsd"));
    assertUsed(project, join(project, ".gsd"));
  });

  for (const remote of [false, true]) {
    test(`a link to the state folder in the home of GSD, ${remote ? "with" : "without"} a remote`, (t) => {
      const { project, home } = makeLinkedState(t);
      if (remote) git(project, "remote", "add", "origin", "https://example.com/a/project.git");
      const state = ownState(project);
      assert.equal(dirname(state), join(home, "projects"));
      assertUsed(project, state);
    });
  }

  test("a link to the state folder below GSD_STATE_DIR", (t) => {
    const { top, project } = makeLinkedState(t);
    setEnv(t, { GSD_STATE_DIR: join(top, "state-dir") });
    const state = ownState(project);
    assert.equal(dirname(state), join(top, "state-dir", "projects"));
    assertUsed(project, state);
  });

  test("a link to the state folder of GSD_PROJECT_ID", (t) => {
    const { home, project } = makeLinkedState(t);
    setEnv(t, { GSD_PROJECT_ID: "my-project" });
    const state = ownState(project);
    rmSync(join(state, "repo-meta.json")); // the name of the folder is enough
    assertUsed(project, state);
    assert.equal(existsSync(join(home, "projects", "my-project", "gsd.db")), true);
  });

  test("a kept state folder that names the remote", (t) => {
    const fixture = makeLinkedState(t);
    git(fixture.project, "remote", "add", "origin", "https://example.com/a/project.git");
    assertUsed(fixture.project, keptState(fixture, { gitRoot: "/another/place", remoteUrl: "https://example.com/a/project.git" }));
  });

  test("a kept state folder that names the checkout, after a new remote", (t) => {
    const fixture = makeLinkedState(t);
    git(fixture.project, "remote", "add", "origin", "https://example.com/new/project.git");
    assertUsed(fixture.project, keptState(fixture, { gitRoot: fixture.project, remoteUrl: "https://example.com/old/project.git" }));
  });

  test("the state folder of a project without a remote that was moved", (t) => {
    const { top, project } = makeLinkedState(t);
    const state = ownState(project);
    const moved = join(top, "moved");
    renameSync(project, moved);
    assertUsed(moved, state);
  });

  test("a worktree of GSD whose .gsd links to the state of its project", (t) => {
    const { project } = makeLinkedState(t);
    const state = ownState(project);
    for (const worktree of [join(project, ".gsd-worktrees", "M001"), join(state, "worktrees", "M002")]) {
      git(project, "worktree", "add", "-q", "--detach", worktree);
      linkFolder(join(worktree, ".gsd"), state);
      assertUsed(worktree, state);
    }
  });

  test("a worktree of GSD whose .gsd links to the real .gsd of its project", (t) => {
    const { project } = makeLinkedState(t);
    mkdirSync(join(project, ".gsd"));
    const worktree = join(project, ".gsd-worktrees", "M001");
    git(project, "worktree", "add", "-q", "--detach", worktree);
    linkFolder(join(worktree, ".gsd"), join(project, ".gsd"));
    assertUsed(worktree, join(project, ".gsd"));
  });

  test("a project below a linked parent folder", (t) => {
    const { top, project } = makeLinkedState(t);
    linkFolder(join(top, "alias"), top);
    const alias = join(top, "alias", "project");
    const state = ownState(alias);
    assertUsed(alias, state);
    assertUsed(project, state);
  });

  test("the home of GSD through a link", (t) => {
    const { top, home, project } = makeLinkedState(t);
    const disk = join(top, "disk");
    renameSync(home, disk);
    linkFolder(home, disk);
    assertUsed(project, ownState(project));
    // The home itself is no state of a project: GSD asks nothing about its link.
    setEnv(t, { GSD_HOME: join(top, ".gsd") });
    linkFolder(join(top, ".gsd"), disk);
    assert.equal(projectStateProblem(top), undefined);
    // Also when the folder above it is reached through another link.
    linkFolder(join(top, "alias"), top);
    assert.equal(projectStateProblem(join(top, "alias")), undefined);
  });

  test("the state folder in the home of GSD through a link, also for a worktree in it", (t) => {
    const { top, project } = makeLinkedState(t);
    const state = ownState(project);
    const disk = join(top, "disk");
    renameSync(state, disk);
    linkFolder(state, disk);
    assertUsed(project, disk);
    const worktree = join(state, "worktrees", "M001");
    git(project, "worktree", "add", "-q", "--detach", worktree);
    linkFolder(join(worktree, ".gsd"), state);
    assertUsed(worktree, disk);
  });

  test("an isolated worktree of a subagent with the .gsd link of its project", (t) => {
    const fixture = makeLinkedState(t);
    const state = ownState(fixture.project);
    const copy = copyFolder(fixture);
    git(fixture.project, "worktree", "add", "-q", "--detach", copy);
    linkFolder(join(copy, ".gsd"), state);
    assertUsed(copy, state);
  });

  test("the isolated overlay of a subagent with the .gsd link of its project", (t) => {
    const fixture = makeLinkedState(t);
    const state = ownState(fixture.project);
    const folder = copyFolder(fixture);
    const merged = join(folder, "merged");
    // The overlay shows the files of the project. A copy is enough here.
    unlinkSync(join(fixture.project, ".gsd"));
    cpSync(fixture.project, merged, { recursive: true });
    for (const root of [fixture.project, merged]) linkFolder(join(root, ".gsd"), state);
    writeFileSync(join(folder, "overlay.json"), JSON.stringify({ folder: fixture.project, mount: merged }));
    assertUsed(merged, state);
  });
});

describe("folders of the user in .gsd", () => {
  for (const name of ["skills", "extensions", "agents", "workflows", "workflow-defs"]) {
    test(`a linked .gsd/${name} has no effect on the state`, (t: TestContext) => {
      const { project, outside } = makeLinkedState(t);
      mkdirSync(join(project, ".gsd"));
      linkFolder(join(project, ".gsd", name), outside);
      assertUsed(project, join(project, ".gsd"));
    });
  }
});
