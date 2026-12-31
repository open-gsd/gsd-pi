// Project/App: gsd-pi
// File Purpose: Verify how the environment checks find and start programs, and which package manager names they know.

import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";

import {
  findProgram,
  programLaunch,
  runEnvironmentChecks,
  runEnvironmentChecksAsync,
  runSlowEnvironmentChecks,
  type EnvironmentCheckResult,
} from "../doctor-environment.ts";
import { approvedProject } from "./helpers/approved-project.ts";

const posixOnly = { skip: process.platform === "win32" ? "needs POSIX programs and file names" : false };

function makeFolder(t: TestContext, name = "project"): string {
  const parent = mkdtempSync(join(tmpdir(), "gsd-env-programs-"));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const folder = join(parent, name);
  mkdirSync(folder);
  return folder;
}

function writePackage(folder: string, content: object): void {
  writeFileSync(join(folder, "package.json"), JSON.stringify(content));
}

function writeProgram(folder: string, name: string, body: string): void {
  writeFileSync(join(folder, name), `#!/bin/sh\n${body}\n`);
  chmodSync(join(folder, name), 0o755);
}

function setPath(t: TestContext, ...entries: string[]): void {
  const before = process.env.PATH;
  process.env.PATH = entries.join(delimiter);
  t.after(() => { process.env.PATH = before; });
}

/** Runs the sync and the async checks; both must give the same answer. */
async function check(folder: string, name: string): Promise<EnvironmentCheckResult | undefined> {
  const sync = runEnvironmentChecks(folder).find((result) => result.name === name);
  const async = (await runEnvironmentChecksAsync(folder)).find((result) => result.name === name);
  assert.deepEqual(async, sync);
  return sync;
}

for (const name of ["pnpm", "yarn", "bun"]) {
  test(`package manager ${name} is looked up in PATH`, posixOnly, async (t) => {
    const project = makeFolder(t);
    const bin = makeFolder(t, "bin");
    setPath(t, bin);
    writePackage(project, { packageManager: `${name}@1.2.3` });

    assert.equal((await check(project, "package_manager"))?.message, `Project requires ${name} but it's not installed`);
    writeProgram(bin, name, "exit 0");
    assert.equal(await check(project, "package_manager"), undefined);
  });
}

test("npm and a missing packageManager field need no lookup", async (t) => {
  const project = makeFolder(t);
  setPath(t, makeFolder(t, "bin"));
  for (const content of [{}, { packageManager: "" }, { packageManager: "npm@11.0.0" }]) {
    writePackage(project, content);
    assert.equal(await check(project, "package_manager"), undefined);
  }
});

test("any other packageManager value is reported as unknown", posixOnly, async (t) => {
  const project = makeFolder(t);
  const bin = makeFolder(t, "bin");
  setPath(t, bin);
  writeProgram(bin, "deno", "exit 0");
  const values = [
    "deno@2.0.0", "PNPM@9.0.0", " pnpm@9.0.0", "pnpm extra@9.0.0", "../pnpm@9.0.0", "@9.0.0", "constructor@1", "-v@1",
    42, true, ["pnpm@9.0.0"], { name: "pnpm" },
  ];
  for (const packageManager of values) {
    writePackage(project, { packageManager });
    assert.deepEqual(await check(project, "package_manager"), {
      name: "package_manager",
      status: "warning",
      message: "The packageManager field in package.json names an unknown package manager",
      detail: "Known names: npm, pnpm, yarn, bun",
    }, JSON.stringify(packageManager));
  }
});

test("disk space is reported for every folder name", posixOnly, async (t) => {
  const bin = makeFolder(t, "bin");
  // Answers only when it is asked about the project folder, in which it runs.
  writeProgram(bin, "df", [
    "for folder; do :; done",
    '[ "$(cd "$folder" && pwd -P)" = "$(pwd -P)" ] || exit 1',
    "echo 'Filesystem 1K-blocks Used Available Capacity Mounted on'",
    "echo '/dev/x 9 9 104857600 1% /'",
  ].join("\n"));
  setPath(t, bin, process.env.PATH ?? "");
  for (const name of ["plain", "two words", 'a "quoted" name', "it's", "$HOME", "a;b", "a&b", "-k", "line\nbreak"]) {
    assert.deepEqual(await check(makeFolder(t, name), "disk_space"), {
      name: "disk_space",
      status: "ok",
      message: "100.0GB free",
    }, JSON.stringify(name));
  }
});

test("the real disk space of the project folder is reported", posixOnly, (t) => {
  const result = runEnvironmentChecks(makeFolder(t)).find(({ name }) => name === "disk_space");
  assert.match(result?.message ?? "", /\d+(?:\.\d+)?(?:MB|GB) free$/);
});

test("the Node.js version comes from the node in PATH", async (t) => {
  const project = makeFolder(t);
  setPath(t, dirname(process.execPath));
  writePackage(project, { engines: { node: ">=18" } });
  assert.equal((await check(project, "node_version"))?.message, `Node.js ${process.version}`);
});

test("only absolute PATH folders are searched", posixOnly, async (t) => {
  const project = makeFolder(t);
  writePackage(project, { packageManager: "pnpm@10.0.0" });
  writeFileSync(join(project, "go.mod"), "module example\n");
  writeFileSync(join(project, "pyproject.toml"), "");
  mkdirSync(join(project, "tools"));
  for (const name of ["pnpm", "go", "python3", "python"]) {
    writeProgram(project, name, "exit 0");
    writeProgram(join(project, "tools"), name, "exit 0");
  }
  const virtualEnv = process.env.VIRTUAL_ENV;
  delete process.env.VIRTUAL_ENV;
  t.after(() => { if (virtualEnv !== undefined) process.env.VIRTUAL_ENV = virtualEnv; });
  setPath(t, "", ".", "tools", "./tools");

  for (const name of ["package_manager", "go", "python"]) {
    assert.match((await check(project, name))?.message ?? "", /not installed$/, name);
  }
});

test("a folder or a file without execute permission is not a program", posixOnly, (t) => {
  const bin = makeFolder(t, "bin");
  mkdirSync(join(bin, "yarn"));
  writeFileSync(join(bin, "pnpm"), "");
  const env = { PATH: bin };
  assert.equal(findProgram("yarn", env), null);
  assert.equal(findProgram("pnpm", env), null);
});

test("the build check runs the script with the package manager of the project", posixOnly, (t) => {
  const project = makeFolder(t);
  const bin = makeFolder(t, "bin");
  setPath(t, bin);
  writePackage(project, { packageManager: "pnpm@10.0.0", scripts: { build: "x", test: "x" } });
  writeProgram(bin, "pnpm", '[ "$#" = 1 ] && [ "$1" = build ]');

  const results = runSlowEnvironmentChecks(approvedProject(project), { includeBuild: true, includeTests: true });
  assert.deepEqual(results.map(({ name, status }) => [name, status]), [["build", "ok"], ["test", "warning"]]);
});

test("Windows: programs are searched in the absolute PATH folders only", () => {
  const files = new Set([
    "node.exe", ".\\node.exe", "tools\\node.exe", "D:node.exe",
    "C:\\Program Files\\nodejs\\node.exe", "C:\\shims\\pnpm.cmd", "C:\\other\\pnpm.exe",
  ]);
  const env = { PATH: '.;;tools;D:;"C:\\Program Files\\nodejs"; C:\\shims ;C:\\other' };
  const find = (name: string) => findProgram(name, env, "win32", (path) => files.has(path));
  assert.equal(find("node"), "C:\\Program Files\\nodejs\\node.exe");
  assert.equal(find("pnpm"), "C:\\shims\\pnpm.cmd");
  assert.equal(find("yarn"), null);
});

test("Windows: a program file starts directly, a .cmd file starts through cmd.exe", () => {
  const env = { ComSpec: "C:\\Windows\\System32\\cmd.exe" };
  assert.deepEqual(programLaunch("C:\\nodejs\\node.exe", ["--version"], env, "win32"), {
    file: "C:\\nodejs\\node.exe",
    args: ["--version"],
    addedEnv: {},
    windowsVerbatimArguments: false,
  });
  assert.deepEqual(programLaunch("C:\\a & b\\npm.cmd", ["run", "build"], env, "win32"), {
    file: "C:\\Windows\\System32\\cmd.exe",
    args: ["/d", "/v:off", "/s", "/c", '""%GSD_DOCTOR_PROGRAM%" run build"'],
    addedEnv: { GSD_DOCTOR_PROGRAM: "C:\\a & b\\npm.cmd" },
    windowsVerbatimArguments: true,
  });
});

test("Windows: only plain words can be arguments of a .cmd or .bat file", () => {
  const words = ["-3", "--version", "run", "build", "info", "--format", "{{.ServerVersion}}"];
  const refused = ["", "two words", "a&b", "a|b", "a>b", "a<b", "a^b", "(a)", "%PATH%", "!a!", '"', "a;b", "a,b", "a=b", "a/b", "a\\b", "a\n", "é"];
  for (const program of ["C:\\bin\\npm.cmd", "C:\\bin\\npm.BAT"]) {
    assert.match(programLaunch(program, words, {}, "win32").args.at(-1)!, / -3 --version run build info --format \{\{\.ServerVersion\}\}"$/);
    for (const argument of refused) {
      assert.throws(() => programLaunch(program, ["run", argument], {}, "win32"), /Not a plain word/, JSON.stringify(argument));
    }
  }
  assert.deepEqual(programLaunch("C:\\bin\\node.exe", ["two words"], {}, "win32").args, ["two words"]);
});

function setVirtualEnv(t: TestContext, value?: string): void {
  const before = process.env.VIRTUAL_ENV;
  if (value === undefined) delete process.env.VIRTUAL_ENV;
  else process.env.VIRTUAL_ENV = value;
  t.after(() => {
    if (before === undefined) delete process.env.VIRTUAL_ENV;
    else process.env.VIRTUAL_ENV = before;
  });
}

function makePythonProject(t: TestContext): string {
  const project = makeFolder(t);
  writePackage(project, {});
  writeFileSync(join(project, "pyproject.toml"), "");
  return project;
}

for (const [answer, exitCode] of [["installed", 0], ["not installed", 1]] as const) {
  test(`Python is started once for the same PATH, active venv and project (${answer})`, posixOnly, async (t) => {
    const log = join(makeFolder(t), "starts");
    const starts = () => existsSync(log) ? readFileSync(log, "utf-8").trim().split("\n") : [];
    const makeBin = () => {
      const bin = makeFolder(t, "bin");
      writeProgram(bin, "python3", `echo "$*" >> '${log}'; exit ${exitCode}`);
      return bin;
    };
    const expectStarts = async (project: string, count: number) => {
      for (let round = 0; round < 3; round++) {
        assert.equal((await check(project, "python"))?.message, exitCode === 0 ? undefined : "Project has Python config but python is not installed");
      }
      assert.deepEqual(starts(), Array(count).fill("--version"));
    };
    const project = makePythonProject(t);
    setVirtualEnv(t);
    setPath(t, makeBin());
    await expectStarts(project, 1);
    await expectStarts(makePythonProject(t), 2);
    setPath(t, makeBin());
    await expectStarts(project, 3);
    setVirtualEnv(t, makeFolder(t, "venv"));
    await expectStarts(project, 4);
  });
}

for (const [answer, exitCode] of [["installed", 0], ["not installed", 1]] as const) {
  test(`a slow Python is waited for and its answer is kept (${answer})`, posixOnly, async (t) => {
    const project = makePythonProject(t);
    const bin = makeFolder(t, "bin");
    const log = join(bin, "starts");
    for (const name of ["python3", "python"]) {
      writeProgram(bin, name, `echo ${name} >> '${log}'; /bin/sleep 1.5; exit ${exitCode}`);
    }
    setVirtualEnv(t);
    setPath(t, bin);
    // A time limit, if one is given, becomes shorter than the start of this Python.
    const { spawnSync } = childProcess;
    t.mock.method(childProcess, "spawnSync", ((file: string, args: string[], options: { timeout?: number }) =>
      spawnSync(file, args, options.timeout ? { ...options, timeout: 500 } : options)) as unknown as typeof childProcess.spawnSync);
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });

    for (let round = 0; round < 3; round++) {
      assert.equal((await check(project, "python"))?.status, exitCode === 0 ? undefined : "warning");
    }
    assert.deepEqual(readFileSync(log, "utf-8").trim().split("\n"), exitCode === 0 ? ["python3"] : ["python3", "python"]);
  });
}

test("without PATH, a change of Path starts Python again", posixOnly, async (t) => {
  const project = makePythonProject(t);
  const working = makeFolder(t, "bin");
  const failing = makeFolder(t, "bin");
  writeProgram(working, "python3", "exit 0");
  writeProgram(failing, "python3", "exit 1");
  const { PATH, Path } = process.env;
  t.after(() => {
    process.env.PATH = PATH;
    if (Path === undefined) delete process.env.Path;
    else process.env.Path = Path;
  });
  setVirtualEnv(t);
  delete process.env.PATH;
  process.env.Path = working;
  assert.equal(await check(project, "python"), undefined);
  process.env.Path = failing;
  assert.equal((await check(project, "python"))?.status, "warning");
});

test("an active venv with an interpreter needs no Python start", posixOnly, async (t) => {
  const venv = makeFolder(t, "venv");
  mkdirSync(join(venv, "bin"));
  writeProgram(join(venv, "bin"), "python", "exit 1");
  setPath(t, makeFolder(t, "bin"));
  setVirtualEnv(t, venv);
  assert.equal(await check(makePythonProject(t), "python"), undefined);
});

test("Windows: py is asked for Python 3, then python and python3 are tried", (t) => {
  const project = makePythonProject(t);
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  const programs = ["py.exe", "python.exe", "python3.exe"].map((name) => `C:\\tools\\${name}`);
  const { accessSync, statSync } = fs;
  const starts: unknown[] = [];
  setVirtualEnv(t);
  setPath(t, "C:\\tools");
  t.mock.method(fs, "accessSync", (path: string, mode?: number) => {
    if (!programs.includes(path)) accessSync(path, mode);
  });
  t.mock.method(fs, "statSync", ((path: string) => programs.includes(path) ? { isFile: () => true } : statSync(path)) as typeof fs.statSync);
  t.mock.method(childProcess, "spawnSync", ((file: string, args: string[]) => {
    starts.push([file, args]);
    return { status: 1, stdout: "" };
  }) as unknown as typeof childProcess.spawnSync);
  syncBuiltinESMExports();
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  t.after(() => {
    Object.defineProperty(process, "platform", platform);
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });

  const python = runEnvironmentChecks(project).find(({ name }) => name === "python");
  assert.equal(python?.status, "warning");
  assert.deepEqual(starts, [
    [programs[0], ["-3", "--version"]],
    [programs[1], ["--version"]],
    [programs[2], ["--version"]],
  ]);
});
