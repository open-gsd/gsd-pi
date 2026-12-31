import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";

import { repoIdentity } from "../../repo-identity.ts";
import { writeRepoMeta } from "./linked-state.ts";

export function linkFolder(target: string, path: string): void {
  symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");
}

export function stateProject(t: TestContext, linked = false) {
  const parent = mkdtempSync(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "gsd-state-"));
  const base = join(parent, "project");
  const local = join(base, ".gsd");
  const other = join(parent, "other");
  const home = process.env.GSD_HOME;
  const state = process.env.GSD_STATE_DIR;
  t.after(() => {
    if (home === undefined) delete process.env.GSD_HOME;
    else process.env.GSD_HOME = home;
    if (state === undefined) delete process.env.GSD_STATE_DIR;
    else process.env.GSD_STATE_DIR = state;
    rmSync(parent, { recursive: true, force: true, maxRetries: 5 });
  });
  process.env.GSD_HOME = join(parent, "home");
  delete process.env.GSD_STATE_DIR;
  mkdirSync(base);
  mkdirSync(other);
  if (linked) {
    const target = join(process.env.GSD_HOME, "projects", repoIdentity(base));
    mkdirSync(target, { recursive: true });
    writeRepoMeta(target, { gitRoot: base });
    linkFolder(target, local);
  } else {
    mkdirSync(local);
  }
  return { base, local, root: realpathSync.native(local), other };
}
