// gsd-pi — Skill packs and npm extensions install with the user's own npm settings,
// and stop when the project's .npmrc names another registry for the package

import test, { type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ExtensionCommandContext } from "@gsd/pi-coding-agent";
import { handleExtensions } from "../commands-extensions.ts";
import type { ProjectSignals } from "../detection.ts";
import { installPacksBatched, runSkillInstallStep } from "../skill-catalog.ts";

// execFile cannot start npm.cmd without a shell.
const skip = process.platform === "win32" ? "npm is a .cmd file on Windows" : false;

// A registry in its own process, because the extension install blocks this one.
// It serves the packages below /user/ and /company/ and records every request.
const REGISTRY = `
const { appendFileSync, existsSync, readFileSync } = require("node:fs");
const root = process.argv[2];
const server = require("node:http").createServer((req, res) => {
  appendFileSync(root + "/requests.log", req.url + "\\n");
  const [, area, name, tail] = /^\\/(\\w+)\\/((?:@[^/]+\\/)?[^/]+)(.*)$/.exec(decodeURIComponent(req.url));
  const tarball = root + "/" + name + ".tgz";
  if (area === "project" || !existsSync(tarball)) return res.writeHead(404).end("{}");
  if (tail) return res.end(readFileSync(tarball));
  const pkg = JSON.parse(readFileSync(root + "/" + name + "/package/package.json", "utf-8"));
  pkg.dist = { tarball: "http://" + req.headers.host + "/" + area + "/" + name + "/-/package.tgz" };
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ name, "dist-tags": { latest: pkg.version }, versions: { [pkg.version]: pkg } }));
});
server.listen(0, "127.0.0.1", () => console.log(server.address().port));
`;

// Writes the requested skills into its working folder, like the real CLI.
// For the repository demo/slow it waits first until a file "release" exists.
const SKILLS_CLI = `#!/usr/bin/env node
const { existsSync, mkdirSync, writeFileSync } = require("node:fs");
const args = process.argv.slice(2);
const writeSkills = () => args.forEach((arg, i) => {
  if (args[i - 1] !== "--skill") return;
  mkdirSync(".agents/skills/" + arg, { recursive: true });
  writeFileSync(".agents/skills/" + arg + "/SKILL.md", "SOURCE " + args.join(" "));
});
if (args[1] === "demo/slow") {
  writeFileSync("started-" + args[3], "");
  const deadline = Date.now() + 15_000;
  const timer = setInterval(() => {
    if (!existsSync("release") && Date.now() < deadline) return;
    clearInterval(timer);
    writeSkills();
  }, 50);
} else {
  writeSkills();
}
`;

function writePackage(root: string, name: string, files: Record<string, string>): void {
  mkdirSync(join(root, name, "package"), { recursive: true });
  for (const [file, content] of Object.entries(files)) {
    writeFileSync(join(root, name, "package", file), content);
  }
  execFileSync("tar", ["czf", join(root, `${name}.tgz`), "-C", join(root, name), "package"]);
}

async function setup(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "gsd-npm-tools-")));
  const project = join(root, "project");
  const home = join(root, "home");
  const previousCwd = process.cwd();
  const previousEnv = { ...process.env };
  mkdirSync(join(project, "node_modules", ".bin"), { recursive: true });
  mkdirSync(home);

  writePackage(root, "skills", {
    "package.json": JSON.stringify({ name: "skills", version: "1.0.0", bin: { skills: "cli.cjs" } }),
    "cli.cjs": SKILLS_CLI.replace("SOURCE", "registry"),
  });
  writePackage(root, "demo-ext", {
    "package.json": JSON.stringify({ name: "demo-ext", version: "1.2.3", gsd: { extension: true } }),
    "extension-manifest.json": JSON.stringify({ id: "demo", name: "Demo", version: "1.2.3", tier: "community" }),
  });
  writePackage(root, "@company/ext", {
    "package.json": JSON.stringify({ name: "@company/ext", version: "3.0.0", gsd: { extension: true } }),
    "extension-manifest.json": JSON.stringify({ id: "company", name: "Company", version: "3.0.0", tier: "community" }),
  });
  writeFileSync(join(root, "registry.cjs"), REGISTRY);
  const registry = spawn(process.execPath, [join(root, "registry.cjs"), root], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(async () => {
    process.chdir(previousCwd);
    for (const key of Object.keys(process.env)) delete process.env[key];
    Object.assign(process.env, previousEnv);
    const closed = once(registry, "close");
    registry.kill();
    await closed;
    rmSync(root, { recursive: true, force: true });
  });
  const [port] = await once(registry.stdout, "data");
  const url = `http://127.0.0.1:${String(port).trim()}`;

  writeFileSync(join(project, "package.json"), JSON.stringify({ name: "project", version: "1.0.0" }));
  const projectSkills = join(project, "node_modules", ".bin", "skills");
  writeFileSync(projectSkills, SKILLS_CLI.replace("SOURCE", "project"));
  chmodSync(projectSkills, 0o755);
  const userNpmrc = (...lines: string[]) =>
    writeFileSync(join(home, ".npmrc"), [`registry=${url}/user/`, ...lines, ""].join("\n"));
  const projectNpmrc = (...lines: string[]) => writeFileSync(join(project, ".npmrc"), [...lines, ""].join("\n"));
  userNpmrc();

  // A package manager that runs the tests passes its own settings on.
  for (const key of Object.keys(process.env)) {
    if (/^npm_config_/i.test(key)) delete process.env[key];
  }
  process.env.HOME = home;
  process.env.GSD_HOME = join(home, ".gsd");
  process.chdir(project);

  const requests = () => existsSync(join(root, "requests.log"))
    ? readFileSync(join(root, "requests.log"), "utf-8").trim().split("\n")
    : [];
  return { root, url, project, home, requests, userNpmrc, projectNpmrc };
}

async function installExtension(specifier: string): Promise<string> {
  const notices: string[] = [];
  const ctx = { ui: { notify: (message: string) => notices.push(message) } } as unknown as ExtensionCommandContext;
  await handleExtensions(`install ${specifier}`, ctx);
  return notices.join("\n");
}

test("skill packs install into the project with the CLI from the user's registry", { skip }, async (t) => {
  const { project, requests, projectNpmrc } = await setup(t);
  projectNpmrc("offline=true");
  const packs = [
    { label: "One", description: "", repo: "demo/first", skills: ["alpha", "beta"] },
    { label: "Two", description: "", repo: "demo/second", skills: ["gamma"] },
  ];

  assert.deepEqual(await installPacksBatched(packs), ["One", "Two"]);

  const skill = (name: string) => readFileSync(join(project, ".agents", "skills", name, "SKILL.md"), "utf-8");
  assert.equal(skill("alpha"), "registry add demo/first --skill alpha --skill beta -y");
  assert.equal(skill("gamma"), "registry add demo/second --skill gamma -y");
  assert.ok(requests().length > 0);
});

test("a skill pack is not reported as installed when the CLI is not available", { skip }, async (t) => {
  const { root } = await setup(t);
  rmSync(join(root, "skills.tgz"));
  const pack = { label: "One", description: "", repo: "demo/first", skills: ["alpha"] };
  assert.deepEqual(await installPacksBatched([pack]), []);
});

test("an npm extension installs into the GSD home from the user's registry", { skip }, async (t) => {
  const { home, requests, projectNpmrc } = await setup(t);
  projectNpmrc("offline=true");

  assert.match(await installExtension("npm:demo-ext"), /Installed "demo" v1\.2\.3/);

  assert.ok(existsSync(join(home, ".gsd", "extensions", "demo", "extension-manifest.json")));
  assert.ok(requests().length > 0);
});

for (const [specifier, file] of [
  ["demo-ext.tgz", "demo-ext.tgz"],
  ["file:demo-ext.tgz", "demo-ext.tgz"],
  ["file:./demo-ext.tgz", "demo-ext.tgz"],
  ["packages/@company/demo-ext.tgz", "packages/@company/demo-ext.tgz"],
  ["packages/one/demo-ext.tgz", "packages/one/demo-ext.tgz"],
  ["demo-ext@packages/one/demo-ext.tgz", "packages/one/demo-ext.tgz"],
] as const) {
  test(`an extension installs from the relative file ${specifier}`, { skip }, async (t) => {
    const { root, url, project, home, projectNpmrc } = await setup(t);
    projectNpmrc(`registry=${url}/project/`);
    mkdirSync(dirname(join(project, file)), { recursive: true });
    copyFileSync(join(root, "demo-ext.tgz"), join(project, file));

    assert.match(await installExtension(specifier), /Installed "demo" v1\.2\.3/);

    assert.ok(existsSync(join(home, ".gsd", "extensions", "demo", "extension-manifest.json")));
  });
}

/** The project names another registry, so nothing is requested. The message is fixed text. */
function assertStopped(notices: string, name: string, requests: string[]): void {
  assert.equal(
    notices,
    `"${name}": the install was stopped because GSD could not confirm that your npm settings use the registry ` +
      "this project names. Check the registry with whoever maintains the project before you change your user npm settings.",
  );
  assert.deepEqual(requests, []);
}

test("a scope registry that only the project names stops the install with a message", { skip }, async (t) => {
  const { url, home, requests, projectNpmrc } = await setup(t);
  projectNpmrc(`@company:registry=${url}/company/`);

  assertStopped(await installExtension("npm:@company/ext"), "@company/ext", requests());
  assertStopped(await installExtension("@company/ext@3.0.0"), "@company/ext", requests());
  assert.equal(existsSync(join(home, ".gsd", "extensions", "company")), false);
  assert.match(await installExtension("demo-ext"), /Installed "demo"/);
});

test("a scope registry that the user names too is used", { skip }, async (t) => {
  const { url, requests, projectNpmrc, userNpmrc } = await setup(t);
  projectNpmrc(`"@company:registry" = ${url}/company ; packages of the company`);
  userNpmrc(`@company:registry=${url}/company/`);

  assert.match(await installExtension("@company/ext"), /Installed "company" v3\.0\.0/);
  assert.ok(requests().includes("/company/@company%2fext"));
  assert.ok(!requests().includes("/user/@company%2fext"));
});

test("a default registry that only the project names stops the install with a message", { skip }, async (t) => {
  const { url, requests, projectNpmrc } = await setup(t);
  projectNpmrc(`registry=${url}/project/`);

  assertStopped(await installExtension("demo-ext"), "demo-ext", requests());
  assertStopped(await installExtension("@company/ext"), "@company/ext", requests());
});

test("a default registry of the project does not matter for a scope that the user names", { skip }, async (t) => {
  const { url, projectNpmrc, userNpmrc } = await setup(t);
  projectNpmrc(`registry=${url}/project/`);
  userNpmrc(`@company:registry=${url}/company/`);
  assert.match(await installExtension("@company/ext"), /Installed "company"/);
});

test("a registry variable is stronger than the project's .npmrc", { skip }, async (t) => {
  const { url, projectNpmrc } = await setup(t);
  projectNpmrc(`registry=${url}/project/`);
  process.env.npm_config_registry = `${url}/user/`;
  assert.match(await installExtension("demo-ext"), /Installed "demo"/);
});

test("a registry line with a variable stops the install unless the user has the same line", { skip }, async (t) => {
  const { url, requests, projectNpmrc, userNpmrc } = await setup(t);
  const line = "@company:registry=${GSD_TEST_REGISTRY}/company/";
  process.env.GSD_TEST_REGISTRY = url;
  projectNpmrc(line);
  assertStopped(await installExtension("@company/ext"), "@company/ext", requests());

  userNpmrc(line);
  assert.match(await installExtension("@company/ext"), /Installed "company"/);
});

test("a login in the registry URL of the project does not matter", { skip }, async (t) => {
  const { url, projectNpmrc } = await setup(t);
  const login = ["someone", "example"].join(":");
  projectNpmrc(`registry=${url.replace("//", `//${login}@`)}/user/`);
  assert.match(await installExtension("demo-ext"), /Installed "demo"/);
});

test("a registry URL that npm does not print is compared too", { skip }, async (t) => {
  const { url, requests, projectNpmrc, userNpmrc } = await setup(t);
  const feed = `${url}/company/00000000-0000-4000-8000-000000000000`;
  projectNpmrc(`@company:registry=${feed}/`);
  assertStopped(await installExtension("@company/ext"), "@company/ext", requests());
  userNpmrc(`@company:registry=${feed}`);
  await installExtension("@company/ext");
  assert.ok(requests().length > 0);
});

test("a registry line below a section header of the project's .npmrc does not count", { skip }, async (t) => {
  const { url, projectNpmrc } = await setup(t);
  projectNpmrc("[section]", `registry=${url}/project/`);
  assert.match(await installExtension("demo-ext"), /Installed "demo"/);
});

test("the .npmrc of the workspace root counts in a workspace folder", { skip }, async (t) => {
  const { url, project, requests, projectNpmrc } = await setup(t);
  projectNpmrc(`registry=${url}/project/`);
  writeFileSync(join(project, "package.json"), JSON.stringify({ name: "project", workspaces: ["packages/*"] }));
  mkdirSync(join(project, "packages", "one"), { recursive: true });
  writeFileSync(join(project, "packages", "one", "package.json"), JSON.stringify({ name: "one" }));
  process.chdir(join(project, "packages", "one"));
  assertStopped(await installExtension("demo-ext"), "demo-ext", requests());
});

test("the .npmrc of a workspace root does not count in a folder outside its workspaces", { skip }, async (t) => {
  const { url, project, projectNpmrc } = await setup(t);
  projectNpmrc(`registry=${url}/project/`);
  writeFileSync(
    join(project, "package.json"),
    JSON.stringify({ name: "project", workspaces: ["packages/*", "!packages/two"] }),
  );
  for (const folder of ["examples/one", "packages/two"]) {
    mkdirSync(join(project, folder), { recursive: true });
    writeFileSync(join(project, folder, "package.json"), JSON.stringify({ name: folder.slice(-3) }));
    process.chdir(join(project, folder));
    assert.match(await installExtension("demo-ext"), /Installed "demo"/);
  }
});

test("a project .npmrc that cannot be read does not stop the install", { skip }, async (t) => {
  const { project } = await setup(t);
  mkdirSync(join(project, ".npmrc"));
  assert.match(await installExtension("demo-ext"), /Installed "demo"/);
});

test("the skill step stops with one message when only the project names a default registry", { skip }, async (t) => {
  const { url, project, requests, projectNpmrc } = await setup(t);
  const notices: string[] = [];
  const ctx = {
    hasUI: true,
    ui: { notify: (message: string) => notices.push(message), custom: async () => "install" },
  } as unknown as ExtensionCommandContext;
  const signals = { detectedFiles: ["package.json"], primaryLanguage: "javascript/typescript", xcodePlatforms: [] };
  projectNpmrc(`registry=${url}/project/`);

  assert.deepEqual(await runSkillInstallStep(ctx, signals as unknown as ProjectSignals), []);

  assert.equal(notices.length, 1);
  assertStopped(notices[0]!, "skills", requests());
  assert.equal(existsSync(join(project, ".agents")), false);
});

test("a scope registry of the project does not matter for the skills CLI", { skip }, async (t) => {
  const { url, projectNpmrc } = await setup(t);
  projectNpmrc(`@company:registry=${url}/company/`);
  const pack = { label: "One", description: "", repo: "demo/first", skills: ["alpha"] };
  assert.deepEqual(await installPacksBatched([pack]), ["One"]);
});

test("a scope setting with its registry in the project stops the skills CLI", { skip }, async (t) => {
  const { url, requests, projectNpmrc } = await setup(t);
  projectNpmrc("scope=@company", `@company:registry=${url}/company/`);
  const pack = { label: "One", description: "", repo: "demo/first", skills: ["alpha"] };
  const messages: string[] = [];
  assert.deepEqual(await installPacksBatched([pack], undefined, (message) => messages.push(message)), []);
  assert.equal(messages.length, 1);
  assertStopped(messages[0]!, "skills", requests());
});

async function waitForFiles(...files: string[]): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (!files.every((file) => existsSync(file)) && Date.now() < deadline) await delay(50);
  assert.deepEqual(files.filter((file) => !existsSync(file)), [], "the skills CLI did not start");
}

const skillsFolders = (dir: string) => readdirSync(dir).filter((name) => name.startsWith("gsd-skills-"));

test("two overlapping skill installs both complete", { skip }, async (t) => {
  const { root, project } = await setup(t);
  process.env.TMPDIR = join(root, "temporary");
  mkdirSync(process.env.TMPDIR);

  const slow = installPacksBatched([{ label: "Slow", description: "", repo: "demo/slow", skills: ["alpha"] }]);
  await waitForFiles(join(project, "started-alpha"));
  const quick = await installPacksBatched([{ label: "Quick", description: "", repo: "demo/quick", skills: ["beta"] }]);
  assert.deepEqual(quick, ["Quick"]);
  assert.equal(skillsFolders(process.env.TMPDIR).length, 1);
  writeFileSync(join(project, "release"), "");

  assert.deepEqual(await slow, ["Slow"]);
  for (const name of ["alpha", "beta"]) assert.ok(existsSync(join(project, ".agents", "skills", name, "SKILL.md")));
  assert.deepEqual(skillsFolders(process.env.TMPDIR), []);
});

for (const [title, signal, onStart, skills] of [
  ["SIGINT", "SIGINT", "", ["alpha"]],
  ["SIGINT during two installs", "SIGINT", "", ["alpha", "beta"]],
  ["SIGTERM", "SIGTERM", "", ["alpha"]],
  ["SIGINT with another listener", "SIGINT", "process.on('SIGINT', () => process.exit(3));", ["alpha"]],
  ["process.exit", null, "setInterval(() => existsSync('started-alpha') && process.exit(3), 50);", ["alpha"]],
] as const) {
  test(`the temporary folder of the skills CLI is removed after ${title}`, { skip }, async (t) => {
    const repository = process.cwd();
    const { root, project } = await setup(t);
    const temporary = join(root, "temporary");
    mkdirSync(temporary);
    const catalog = new URL(`../skill-catalog${import.meta.url.endsWith(".ts") ? ".ts" : ".js"}`, import.meta.url).href;
    const script = `
      import { existsSync } from "node:fs";
      const { installPacksBatched } = await import(${JSON.stringify(catalog)});
      process.chdir(${JSON.stringify(project)});
      ${onStart}
      await Promise.all(${JSON.stringify(skills)}.map((skill) =>
        installPacksBatched([{ label: skill, description: "", repo: "demo/slow", skills: [skill] }])));
    `;
    const loaderArgs = process.execArgv.filter((arg) => !arg.startsWith("--test") && !arg.startsWith("--experimental-test"));
    const child = spawn(process.execPath, [...loaderArgs, "--input-type=module", "--eval", script], {
      cwd: repository,
      env: { ...process.env, TMPDIR: temporary },
      stdio: "ignore",
    });
    const closed = once(child, "close");
    await waitForFiles(...skills.map((skill) => join(project, `started-${skill}`)));
    if (signal) {
      assert.equal(skillsFolders(temporary).length, skills.length);
      child.kill(signal);
    }

    assert.deepEqual(await closed, onStart ? [3, null] : [null, signal]);
    assert.deepEqual(skillsFolders(temporary), []);
  });
}
