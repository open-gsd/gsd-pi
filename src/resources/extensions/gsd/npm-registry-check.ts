/**
 * Registry check for packages that GSD installs with npm.
 *
 * GSD runs npm outside the project, so npm does not see the project's .npmrc.
 * If that file names another registry for the package, the install must stop
 * and tell the user.
 *
 * The check applies the rules of npm twice, with and without the project's
 * file, and compares the two registries.
 */

import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, sep } from "node:path";
import { minimatch } from "minimatch";

type Settings = Map<string, string>;

const DEFAULT_REGISTRY = "https://registry.npmjs.org/";
const TARBALL = /\.(?:tgz|tar\.gz|tar)$/i;
const VARIABLE = /\$\{([^${}?]+)(\??)\}/;

/** The name that npm looks up in a registry, or null for files, URLs and Git sources. */
function registryPackageName(specifier: string): string | null {
  const spec = /^(?:.*@)?npm:(.*)$/i.exec(specifier)?.[1] ?? specifier;
  const [, name, version = ""] = /^(@[^/@:]+\/[^/@:]+|[^/@:]+)(?:@(.*))?$/.exec(spec) ?? [];
  if (!name || /^\.|[/:]/.test(version) || TARBALL.test(version)) return null;
  return !name.startsWith("@") && (name.startsWith(".") || TARBALL.test(name)) ? null : name;
}

/** npm ignores a settings file that it cannot read, so an unreadable file counts as empty. */
function readText(file: string): string {
  try {
    return readFileSync(file, "utf-8");
  } catch {
    return "";
  }
}

function entryType(path: string): "file" | "directory" | null {
  try {
    const stats = statSync(path);
    return stats.isFile() ? "file" : stats.isDirectory() ? "directory" : null;
  } catch {
    return null;
  }
}

/** Remove the quotes, or the comment and the escapes, of a key or value. */
function unquote(text: string): string {
  const trimmed = text.trim();
  if (!/^".*"$|^'.*'$/.test(trimmed)) {
    return trimmed.replace(/\\([\\;#])|[;#].*$/g, (_match, escaped?: string) => escaped ?? "").trim();
  }
  const inner = trimmed.startsWith("'") ? trimmed.slice(1, -1) : trimmed;
  try {
    return String(JSON.parse(inner));
  } catch {
    return inner;
  }
}

/** The settings of an .npmrc file as text. npm uses nothing below a section header. */
function parseNpmrc(text: string): [key: string, value: string][] {
  const entries: [string, string][] = [];
  for (const line of text.split(/[\r\n]+/)) {
    if (/^\[[^\]]*\]\s*$/.test(line)) break;
    const match = /^(?!\s*[;#])([^=]+)(=.*)?$/.exec(line);
    if (!match) continue;
    const value = match[2] ? unquote(match[2].slice(1)) : "true";
    entries.push([unquote(match[1]!).replace(/(?<=.)\[\]$/, ""), value === "null" ? "" : value]);
  }
  return entries;
}

/** Fill in ${VAR}. Only for the settings of the user and the machine, never for project text. */
function expand(text: string): string {
  return text.replace(new RegExp(VARIABLE, "g"), (original, name: string, optional: string) =>
    process.env[name] ?? (optional ? "" : original));
}

function ownSettings(file: string): Settings {
  return new Map(parseNpmrc(readText(file)).map(([key, value]) => [expand(key), value]));
}

function environmentSettings(): Settings {
  return new Map(Object.entries(process.env)
    .filter(([name, value]) => value && /^npm_config_/i.test(name))
    .map(([name, value]) => [name.slice("npm_config_".length).replace(/(?!^)_/g, "-").toLowerCase(), value!]));
}

/** The project's settings. A registry key with ${VAR} counts for each of `keys` that it can mean. */
function projectSettings(file: string, keys: string[]): Settings {
  const settings: Settings = new Map();
  for (const [key, value] of parseNpmrc(readText(file))) {
    const parts = key.split(new RegExp(VARIABLE.source.replace(/\((?!\?)/g, "(?:"), "g"));
    if (parts.length === 1) {
      settings.set(key, value);
    } else if (parts.some((part) => part.includes("registry"))) {
      const pattern = new RegExp(`^${parts.map((part) => part.replace(/[^\w]/g, "\\$&")).join(".*")}$`);
      for (const candidate of keys.filter((name) => pattern.test(name))) {
        // It is not known which of two different lines npm would use.
        const earlier = settings.get(candidate);
        settings.set(candidate, earlier === undefined || earlier === value ? value : key);
      }
    }
  }
  return settings;
}

/** True if the `workspaces` of the package.json in `root` include `folder`, by the rules of npm. */
function isWorkspace(root: string, folder: string): boolean {
  let workspaces: unknown;
  try {
    workspaces = JSON.parse(readText(join(root, "package.json"))).workspaces;
  } catch {
    return false;
  }
  const list = Array.isArray(workspaces) ? workspaces : (workspaces as { packages?: unknown } | undefined)?.packages;
  if (!Array.isArray(list)) return false;

  const path = relative(root, folder).split(sep).join("/");
  let included: string[] = [];
  let excluded: string[] = [];
  for (const entry of list.filter((item) => typeof item === "string")) {
    const [, marks = "", rest = ""] = /^(!*)(.*)$/s.exec(entry) ?? [];
    const pattern = rest.replace(/^\.?\/+/, "").replace(/\\/g, "/").replace(/\/+$/, "");
    if (marks.length % 2 === 1) {
      excluded.push(pattern);
    } else {
      excluded = excluded.filter((other) => !minimatch(pattern, other));
      included.push(pattern);
    }
  }
  included = included.filter((pattern) => !excluded.some((other) => minimatch(pattern, other)));
  return !path.split("/").includes("node_modules")
    && included.some((pattern) => minimatch(path, pattern))
    && !excluded.some((pattern) => minimatch(path, pattern) || minimatch(`${path}/`, pattern));
}

/** The .npmrc file that npm uses as the project's file when it starts in `cwd`. */
function projectNpmrc(cwd: string): string {
  let project: string | undefined;
  for (let dir = cwd; ; dir = dirname(dir)) {
    const hasManifest = entryType(join(dir, "package.json")) === "file";
    if (!project) {
      if (hasManifest || entryType(join(dir, "node_modules")) === "directory") project = dir;
    } else if (hasManifest && entryType(join(project, "package.json")) === "file" && isWorkspace(dir, project)) {
      return join(dir, ".npmrc");
    }
    if (dirname(dir) === dir) return join(project ?? cwd, ".npmrc");
  }
}

/** The registry that npm chooses for the scope of a package. The first layer with a key wins. */
function chooseRegistry(scope: string | null, layers: Settings[]): string {
  const get = (key: string) => layers.find((layer) => layer.has(key))?.get(key);
  const forScope = (name: string | null | undefined) => name ? get(`@${name.replace(/^@/, "")}:registry`) : undefined;
  return forScope(scope) || forScope(get("scope")) || get("registry") || DEFAULT_REGISTRY;
}

/** The place of a registry, without a login. */
function registryPlace(value: string): string {
  if (!URL.canParse(value)) return value;
  const url = new URL(value);
  url.username = "";
  url.password = "";
  return url.href.replace(/\/+$/, "");
}

/**
 * Check if the project's .npmrc names another registry for one package than
 * the settings of the user and the machine. `npmDir` is a folder outside the
 * project in which npm can run.
 *
 * Returns the message for the user if the install must stop, otherwise null.
 */
export function checkProjectRegistry(specifier: string, npmDir: string, cwd = process.cwd()): string | null {
  const name = registryPackageName(specifier);
  if (!name) return null;
  const scope = name.startsWith("@") ? name.slice(0, name.indexOf("/")) : null;

  const environment = environmentSettings();
  // npm reads no project file in global mode.
  if (environment.get("global") === "true" || environment.get("location") === "global") return null;
  const project = projectSettings(projectNpmrc(cwd), scope ? [`${scope}:registry`, "registry"] : ["registry"]);
  if (![...project.keys()].some((key) => key.endsWith("registry") || key === "scope")) return null;

  const npmFile = (key: string): string | null => {
    try {
      return execFileSync("npm", ["config", "get", key, "--no-workspaces", "--no-update-notifier"], {
        cwd: npmDir,
        stdio: "pipe",
        encoding: "utf-8",
      }).trim();
    } catch {
      return null; // npm does not print some paths.
    }
  };
  const user = ownSettings(npmFile("userconfig") ?? join(homedir(), ".npmrc"));
  const machineFile = npmFile("globalconfig");
  const machine = machineFile ? ownSettings(machineFile) : new Map<string, string>();

  const named = chooseRegistry(scope, [environment, project, user, machine]);
  const own = chooseRegistry(scope, [environment, user, machine]);
  // The same text means the same registry, also with a ${VAR}.
  if (named === own) return null;
  if (!VARIABLE.test(named) && registryPlace(named) === registryPlace(expand(own))) return null;

  return `"${name}": the install was stopped because GSD could not confirm that your npm settings use the registry ` +
    "this project names. Check the registry with whoever maintains the project before you change your user npm settings.";
}
