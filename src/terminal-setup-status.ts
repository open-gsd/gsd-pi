/**
 * Read-only terminal setup status (#2272, detection-only slice).
 * This module is deliberately independent of the GSD runtime/link repair.
 */
import {
  closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, parse, relative, resolve, sep } from "node:path";

const MAX_CONFIG_BYTES = 128 * 1024;
const SETUP_GUIDE = "https://github.com/open-gsd/gsd-pi/blob/main/packages/pi-coding-agent/docs/terminal-setup.md";
const TMUX_GUIDE = "https://github.com/open-gsd/gsd-pi/blob/main/packages/pi-coding-agent/docs/tmux.md";
const GSD_GUIDE = "https://github.com/open-gsd/gsd-pi/blob/main/docs/user-docs/troubleshooting.md";

type Family = "ghostty" | "vscode" | "apple-terminal" | "iterm2" | "kitty" | "wezterm" |
  "windows-terminal" | "alacritty" | "jetbrains" | "warp" | "cmux" | "zed" | "unknown";

const FAMILY_LABELS: Record<Family, string> = {
  ghostty: "Ghostty", vscode: "VS Code integrated terminal", "apple-terminal": "Apple Terminal",
  iterm2: "iTerm2", kitty: "Kitty", wezterm: "WezTerm", "windows-terminal": "Windows Terminal",
  alacritty: "Alacritty", jetbrains: "JetBrains integrated terminal", warp: "Warp",
  cmux: "cmux", zed: "Zed integrated terminal", unknown: "Unknown",
};

const TERM_PROGRAM: ReadonlyMap<string, Family> = new Map([
  ["ghostty", "ghostty"], ["vscode", "vscode"], ["apple_terminal", "apple-terminal"],
  ["iterm.app", "iterm2"], ["kitty", "kitty"], ["wezterm", "wezterm"],
  ["windows_terminal", "windows-terminal"], ["alacritty", "alacritty"],
  ["jetbrains", "jetbrains"], ["warpterm", "warp"], ["warpterminal", "warp"], ["zed", "zed"],
]);

interface StatusContext {
  env: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  home: string;
  stdinTTY: boolean;
  stdoutTTY: boolean;
}

interface Candidate {
  family: Family;
  root: string;
  parts: string[];
  label: string;
  format: "ghostty" | "vscode-keybindings" | "vscode-settings" | "metadata";
}

type FileStatus = "present" | "missing" | "unreadable" | "skipped" | "too-large";
interface Observation { status: FileStatus; text?: string }

function absoluteRoot(value: string | undefined): string | undefined {
  // Never query UNC/device paths: even a metadata lookup can authenticate to a
  // remote share. Only ordinary local drive-rooted paths on Windows.
  if (!value || !isAbsolute(value) || value.includes("\0") || /^[\\/]{2}/.test(value)) return undefined;
  if (process.platform === "win32" && !/^[a-zA-Z]:[\\/]/.test(value)) return undefined;
  return resolve(value);
}

function terminalHints(env: NodeJS.ProcessEnv): Family[] {
  const hints = new Set<Family>();
  const explicit = TERM_PROGRAM.get((env.TERM_PROGRAM ?? "").toLowerCase());
  if (explicit) hints.add(explicit);
  if (env.CMUX_WORKSPACE_ID && env.CMUX_SURFACE_ID) hints.add("cmux");
  if (env.KITTY_WINDOW_ID) hints.add("kitty");
  if (env.WEZTERM_PANE) hints.add("wezterm");
  if (env.WT_SESSION) hints.add("windows-terminal");
  if ((env.TERMINAL_EMULATOR ?? "").toLowerCase().includes("jetbrains")) hints.add("jetbrains");
  // TERM can survive a proxy connection; use only distinctive names as hints.
  if (env.TERM === "xterm-kitty") hints.add("kitty");
  if (env.TERM === "xterm-ghostty") hints.add("ghostty");
  // Align with the existing terminal-image detector, including fallback terminfo.
  if ((env.TERM ?? "").toLowerCase().startsWith("alacritty") || env.ALACRITTY_WINDOW_ID) hints.add("alacritty");
  return hints.size > 0 ? [...hints] : ["unknown"];
}

function candidateConfigs({ env, platform, home }: StatusContext): Candidate[] {
  const result: Candidate[] = [];
  const homeRoot = absoluteRoot(home);
  const xdg = platform !== "win32" ? absoluteRoot(env.XDG_CONFIG_HOME)
    ?? (homeRoot ? join(homeRoot, ".config") : undefined) : undefined;
  const add = (family: Family, root: string | undefined, parts: string[], label: string, format: Candidate["format"] = "metadata") => {
    if (root) result.push({ family, root, parts, label, format });
  };

  if (platform === "darwin") {
    const support = homeRoot && join(homeRoot, "Library", "Application Support");
    add("ghostty", support, ["com.mitchellh.ghostty", "config"], "Application Support/Ghostty/config", "ghostty");
    add("ghostty", support, ["com.mitchellh.ghostty", "config.ghostty"], "Application Support/Ghostty/config.ghostty", "ghostty");
    add("vscode", support, ["Code", "User", "keybindings.json"], "Code/User/keybindings.json", "vscode-keybindings");
    add("vscode", support, ["Code", "User", "settings.json"], "Code/User/settings.json", "vscode-settings");
    const prefs = homeRoot && join(homeRoot, "Library", "Preferences");
    add("apple-terminal", prefs, ["com.apple.Terminal.plist"], "Terminal.app preferences");
    add("iterm2", prefs, ["com.googlecode.iterm2.plist"], "iTerm2 preferences");
  } else if (platform === "win32") {
    const appData = absoluteRoot(env.APPDATA);
    add("vscode", appData, ["Code", "User", "keybindings.json"], "Code/User/keybindings.json", "vscode-keybindings");
    add("vscode", appData, ["Code", "User", "settings.json"], "Code/User/settings.json", "vscode-settings");
    const localData = absoluteRoot(env.LOCALAPPDATA);
    add("windows-terminal", localData, ["Packages", "Microsoft.WindowsTerminal_8wekyb3d8bbwe", "LocalState", "settings.json"], "Windows Terminal stable settings.json");
    add("windows-terminal", localData, ["Packages", "Microsoft.WindowsTerminalPreview_8wekyb3d8bbwe", "LocalState", "settings.json"], "Windows Terminal preview settings.json");
    add("windows-terminal", localData, ["Microsoft", "Windows Terminal", "settings.json"], "Windows Terminal unpackaged settings.json");
  } else {
    add("vscode", xdg, ["Code", "User", "keybindings.json"], "Code/User/keybindings.json", "vscode-keybindings");
    add("vscode", xdg, ["Code", "User", "settings.json"], "Code/User/settings.json", "vscode-settings");
  }
  add("ghostty", xdg, ["ghostty", "config"], "XDG Ghostty/config", "ghostty");
  add("ghostty", xdg, ["ghostty", "config.ghostty"], "XDG Ghostty/config.ghostty", "ghostty");
  add("kitty", xdg, ["kitty", "kitty.conf"], "XDG Kitty/kitty.conf");
  add("wezterm", homeRoot, [".wezterm.lua"], ".wezterm.lua");
  add("wezterm", xdg, ["wezterm", "wezterm.lua"], "XDG WezTerm/wezterm.lua");
  add("alacritty", xdg, ["alacritty", "alacritty.toml"], "XDG Alacritty/alacritty.toml");
  add("zed", xdg, ["zed", "keymap.json"], "XDG Zed/keymap.json");
  return result;
}

function within(root: string, path: string): boolean {
  const suffix = relative(root, path);
  return suffix !== "" && suffix !== ".." && !suffix.startsWith(".." + sep) && !isAbsolute(suffix);
}

function inspect(candidate: Candidate, readContents: boolean): Observation {
  let fd: number | undefined;
  try {
    // Resolve only the declared root. Reject symlinks beneath it; don't follow
    // external includes, linked config files, devices, directories or pipes.
    const root = candidate.root;
    // Reject links in the configuration root as well as below it. On hosts
    // with symlinked home/config paths this deliberately says not inspected.
    let walked = parse(root).root;
    for (const part of relative(walked, root).split(sep).filter(Boolean)) {
      walked = join(walked, part);
      const directory = lstatSync(walked);
      if (!directory.isDirectory() || directory.isSymbolicLink()) return { status: "skipped" };
    }
    if (relative(root, realpathSync(root)) !== "") return { status: "skipped" };
    const requested = join(root, ...candidate.parts);
    // Reject linked or non-directory descendants before descending into them.
    for (let i = 1; i < candidate.parts.length; i++) {
      const directory = lstatSync(join(root, ...candidate.parts.slice(0, i)));
      if (!directory.isDirectory() || directory.isSymbolicLink()) return { status: "skipped" };
    }
    const before = lstatSync(requested);
    if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1) return { status: "skipped" };
    const resolved = realpathSync(requested);
    if (!within(root, resolved) || relative(requested, resolved) !== "") return { status: "skipped" };
    if (!readContents || candidate.format === "metadata") return { status: "present" };
    if (before.size > MAX_CONFIG_BYTES) return { status: "too-large" };
    fd = openSync(resolved, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const opened = fstatSync(fd);
    if (!opened.isFile() || opened.nlink !== 1 || opened.dev !== before.dev || opened.ino !== before.ino ||
        realpathSync(requested) !== resolved) return { status: "skipped" };
    // Size may change after the first stat. Never read more than the cap + one
    // byte, never echo arbitrary file bytes, and reject concurrent changes.
    if (opened.size > MAX_CONFIG_BYTES) return { status: "too-large" };
    const buffer = Buffer.alloc(MAX_CONFIG_BYTES + 1);
    let read = 0;
    while (read < buffer.length) {
      const n = readSync(fd, buffer, read, buffer.length - read, read);
      if (n === 0) break;
      read += n;
    }
    const after = fstatSync(fd);
    if (read > MAX_CONFIG_BYTES) return { status: "too-large" };
    if (after.nlink !== 1 || after.size !== opened.size || after.mtimeMs !== opened.mtimeMs || after.ctimeMs !== opened.ctimeMs || read !== opened.size) return { status: "skipped" };
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, read));
    if (text.includes("\0")) return { status: "unreadable" };
    return { status: "present", text };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return { status: "missing" };
    if (code === "ELOOP" || code === "ENOTDIR") return { status: "skipped" };
    return { status: "unreadable" };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// VS Code uses JSON with comments and trailing commas. Strip only comments
// and trailing commas outside strings, then require ordinary JSON parsing.
function parseJsonc(text: string): unknown {
  let clean = "";
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (inString) {
      clean += c;
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
    } else if (c === '"') {
      inString = true;
      clean += c;
    } else if (c === "/" && text[i + 1] === "/") {
      while (i + 1 < text.length && !["\r", "\n"].includes(text[i + 1])) i++;
      clean += " ";
    } else if (c === "/" && text[i + 1] === "*") {
      const end = text.indexOf("*/", i + 2);
      if (end === -1) throw new Error("Unterminated comment");
      i = end + 1;
      clean += " ";
    } else clean += c;
  }
  let json = "";
  inString = false;
  escaped = false;
  let previousSignificant = "";
  for (let i = 0; i < clean.length; i++) {
    const c = clean[i];
    if (inString) {
      json += c;
      if (escaped) escaped = false;
      else if (c === "\\") escaped = true;
      else if (c === '"') inString = false;
    } else if (c === '"') {
      inString = true;
      json += c;
    } else if (c === ",") {
      let next = i + 1;
      while (next < clean.length && /\s/.test(clean[next])) next++;
      if (clean[next] === "}" || clean[next] === "]") {
        // Never accept a comma before any array/object entry.
        if (["[", "{", ","].includes(previousSignificant)) throw new Error("Invalid trailing comma");
      } else json += c;
    } else json += c;
    if (!/\s/.test(c)) previousSignificant = c;
  }
  return JSON.parse(json);
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function configDetails(candidate: Candidate, text: string | undefined): string[] {
  if (text === undefined) return ["Metadata only; settings not parsed."];
  if (candidate.format === "ghostty") {
    const lines = text.split(/\r?\n/).map(line => line.trim()).filter(line => !line.startsWith("#"));
    const shiftLines = lines.filter(line => /^keybind\s*=\s*shift\+enter\s*=/.test(line));
    const backspaceLines = lines.filter(line => /^keybind\s*=\s*alt\+backspace\s*=/.test(line));
    const details = [];
    if (shiftLines.some(line => /^keybind\s*=\s*shift\+enter\s*=\s*text:\\n\s*$/.test(line))) {
      details.push("Legacy Shift+Enter raw-linefeed declaration found; review whether still needed (guide below).");
    } else details.push(shiftLines.length ? "Shift+Enter declaration found; review custom mapping." : "No simple Shift+Enter override found in this file.");
    details.push(backspaceLines.some(line => /^keybind\s*=\s*alt\+backspace\s*=\s*text:\\x1b\\x7f\s*$/.test(line)) ?
      "Documented Alt+Backspace declaration found." : "Documented Alt+Backspace declaration not observed; only add if needed.");
    if (lines.some(line => /^config-file\s*=/.test(line))) details.push("Includes are not followed.");
    return details;
  }
  try {
    const parsed = parseJsonc(text);
    if (candidate.format === "vscode-keybindings") {
      if (!Array.isArray(parsed)) return ["Unrecognized keybindings format; inspect manually."];
      return (["shift+enter", "alt+enter"] as const).map(key => {
        const matches = parsed.map(object).filter(entry => typeof entry?.key === "string" && entry.key.trim().toLowerCase() === key);
        const label = key === "shift+enter" ? "Shift+Enter" : "Alt+Enter";
        if (!matches.length) return label + ": no explicit user binding observed (defaults may already work).";
        const binding = matches[0]!;
        const expected = key === "shift+enter" ? "\u001b[13;2u" : "\u001b[13;3u";
        const exact = binding.command === "workbench.action.terminal.sendSequence" &&
          binding.when === "terminalFocus" && object(binding.args)?.text === expected;
        if (matches.length === 1 && exact) return label + ": matching terminalFocus CSI-u declaration found.";
        return label + ": custom or multiple declarations; review manually.";
      });
    }
    const settings = object(parsed);
    if (!settings) return ["Unrecognized settings format; inspect manually."];
    const scrollback = settings["terminal.integrated.scrollback"];
    return [typeof scrollback === "number" && Number.isSafeInteger(scrollback) && scrollback >= 0 ?
      "Explicit terminal scrollback setting present." :
      scrollback === undefined ? "No explicit terminal scrollback setting observed; default may be appropriate." :
      "Custom scrollback setting found; review manually."];
  } catch {
    return ["Config could not be parsed safely as JSON/JSONC; inspect manually."];
  }
}

function guidance(family: Family, wsl: boolean): string[] {
  switch (family) {
    case "ghostty":
      return ["Modern extended keys normally work; review legacy Shift+Enter text:\\n mappings before changing them.",
        "If Alt+Backspace fails, the guide recommends keybind = alt+backspace=text:\\x1b\\x7f.", SETUP_GUIDE + "#ghostty"];
    case "vscode":
      return ["VS Code 1.109.5+ enables Kitty keyboard protocol by default; no version or negotiated capability inferred here.",
        "For older versions with broken Shift+Enter, review the documented terminalFocus sendSequence mapping for CSI-u 13;2u.",
        "Only consider increasing terminal.integrated.scrollback if you need more history.", SETUP_GUIDE + "#vs-code-integrated-terminal"];
    case "apple-terminal":
      return ["Native macOS modifier fallback is local to the same Mac; not available across SSH.",
        "Test Shift+Enter locally; preserve native mouse/selection and use Ctrl+J for a new line if necessary.", SETUP_GUIDE + "#apple-terminal"];
    case "iterm2":
      return ["If Ctrl+Alt arrives as Ctrl, review Left Option Key = Esc+ in Profiles > Keys > General.",
        SETUP_GUIDE + "#iterm2", GSD_GUIDE + "#iterm2-specific-issues"];
    case "kitty":
      return ["Kitty normally supports extended keyboard reporting without extra settings.", SETUP_GUIDE + "#kitty"];
    case "wezterm":
      return ["If modified keys fail, review enable_kitty_keyboard and Alt+Enter guidance; configuration is Lua and is never executed.", SETUP_GUIDE + "#wezterm"];
    case "windows-terminal":
      return ["Windows and WSL use Ctrl+Q for follow-ups by default. Review Shift+Enter sendInput only if it fails; never assume effective profile.", SETUP_GUIDE + "#windows-terminal"];
    case "alacritty":
      return ["On macOS, Option+Enter may need the documented forwarding mapping.", SETUP_GUIDE + "#alacritty"];
    case "jetbrains":
      return ["Integrated terminal may not distinguish Shift+Enter reliably; use Ctrl+J or a modern extended-key terminal.", SETUP_GUIDE + "#intellij-idea-integrated-terminal"];
    case "zed":
      return ["Review the documented terminal keymap if modified shortcuts fail.", SETUP_GUIDE + "#zed-integrated-terminal"];
    default:
      return ["Use /hotkeys in GSD to review active shortcuts; Ctrl+J is a newline alternative.",
        wsl ? "Windows/WSL follow-up default: Ctrl+Q." : "Check Shift+Enter and Alt+Enter in the interactive editor; use slash commands if shortcuts are unavailable.", SETUP_GUIDE];
  }
}

const FILE_STATUS: Record<FileStatus, string> = {
  present: "present", missing: "not found", unreadable: "unreadable",
  skipped: "not inspected (unsafe or changed path)", "too-large": "not inspected (exceeds 128 KiB)",
};

export function describeTerminalSetupStatus(context: StatusContext): string {
  const { env, stdinTTY, stdoutTTY } = context;
  const hints = terminalHints(env);
  const remote = Boolean(env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY);
  const tmux = Boolean(env.TMUX || /^tmux(-|$)/i.test(env.TERM ?? "") || /^tmux$/i.test(env.TERM_PROGRAM ?? ""));
  // Zellij can preserve an outer TERM_PROGRAM and sets ZELLIJ even when its value is empty.
  const mux = tmux || env.ZELLIJ !== undefined || Boolean(env.STY || /^screen(-|$)/i.test(env.TERM ?? "") || /^screen$/i.test(env.TERM_PROGRAM ?? ""));
  const wsl = Boolean(env.WSL_DISTRO_NAME || env.WSL_INTEROP);
  const lines = [
    "Terminal setup status (read-only)",
    "Terminal hints: " + hints.map(family => FAMILY_LABELS[family]).join(", "),
    "Connection: " + (stdinTTY && stdoutTTY ? "TTY" : "non-interactive or redirected") +
      (remote ? " · SSH" : "") + (mux ? " · multiplexer" : "") + (wsl ? " · WSL" : ""),
    "Keyboard protocol: not measured; environment markers and config declarations do not prove active key reporting.",
  ];
  if (remote || mux || wsl || hints.length > 1 || !stdinTTY || !stdoutTTY) lines.push("Terminal hints may refer to an outer or inherited environment.");
  lines.push("", "Conventional local config candidates (not an installation or active-profile inventory):");
  if (remote) {
    lines.push("  Skipped on SSH: the outer terminal's configuration is on a different host.");
  } else {
    // The primary adapters can be discovered independently via conventional
    // file metadata; other candidates are checked only for identified families.
    // Do not read contents from inherited/multiplexed/non-TTY hints.
    const candidates = candidateConfigs(context).filter(candidate => hints.includes(candidate.family) ||
      (["ghostty", "vscode", "apple-terminal"] as Family[]).includes(candidate.family));
    const mayInspectContents = stdinTTY && stdoutTTY && !mux && !wsl && hints.length === 1 && hints[0] !== "unknown";
    const observations = candidates.map(candidate => ({ candidate, observation: inspect(candidate, mayInspectContents && hints.includes(candidate.family)) }));
    const visible = observations.filter(({ candidate, observation }) => hints.includes(candidate.family) || observation.status !== "missing");
    if (!mayInspectContents) lines.push("  Metadata only: direct terminal identity is not established.");
    if (visible.length === 0) lines.push("  No matching conventional config found; custom profiles may exist.");
    for (const { candidate, observation } of visible) {
      lines.push("  " + FAMILY_LABELS[candidate.family] + " · " + candidate.label + ": " + FILE_STATUS[observation.status]);
      if (observation.status === "present") for (const detail of configDetails(candidate, observation.text)) lines.push("    " + detail);
    }
    if (wsl) lines.push("  Windows-host terminal/editor settings are not inspected from WSL.");
  }
  lines.push("", "Recommended checks (optional; do not apply settings blindly):",
    "  Shift+Enter should insert a new line (Ctrl+J is an alternative).",
    wsl || context.platform === "win32" ? "  Windows/WSL follow-up default: Ctrl+Q during an active turn." : "  Alt/Option+Enter queues follow-up during an active turn by default.");
  for (const family of hints) {
    lines.push("  " + FAMILY_LABELS[family] + ":");
    for (const item of guidance(family, wsl)) lines.push("    " + item);
  }
  if (mux) lines.push("  Multiplexer: verify the outer terminal and keyboard passthrough before changing config.");
  if (tmux) lines.push("    " + TMUX_GUIDE);
  lines.push("  Config includes, profile selection, effective keybindings and live keyboard negotiation are not evaluated.", "No settings changed.");
  return lines.join("\n") + "\n";
}

const USAGE = "Usage: gsd setup terminals --status\nRead-only terminal diagnostics; no configuration is applied.\n";

export function runTerminalSetupStatus(args: readonly string[]): number {
  const exactPrefix = args[0] === "setup" && args[1] === "terminals";
  if (exactPrefix && args.length === 3 && (args[2] === "--help" || args[2] === "-h")) {
    process.stdout.write(USAGE);
    return 0;
  }
  if (args.length !== 3 || !exactPrefix || args[2] !== "--status") {
    process.stderr.write(USAGE);
    return 2;
  }
  process.stdout.write(describeTerminalSetupStatus({
    env: process.env, platform: process.platform, home: homedir(), stdinTTY: Boolean(process.stdin.isTTY),
    stdoutTTY: Boolean(process.stdout.isTTY),
  }));
  return 0;
}
