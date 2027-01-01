import assert from "node:assert/strict";
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import test, { type TestContext } from "node:test";
import { describeTerminalSetupStatus } from "../terminal-setup-status.ts";

function homeFixture(t: TestContext): string {
  const home = mkdtempSync(join(realpathSync(tmpdir()), "gsd-terminal-status-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

function writeFixture(path: string, value: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, value);
}

function status(home: string, env: NodeJS.ProcessEnv, platform: NodeJS.Platform = "linux", tty = true): string {
  return describeTerminalSetupStatus({ home, env, platform, stdinTTY: tty, stdoutTTY: tty });
}

function snapshot(paths: string[]): Array<{ bytes: Buffer; mtime: number }> {
  return paths.map(path => ({ bytes: readFileSync(path), mtime: statSync(path).mtimeMs }));
}

test("known terminal markers are hints, not live protocol verification", t => {
  const home = homeFixture(t);
  const cases: [NodeJS.ProcessEnv, string][] = [
    [{ TERM_PROGRAM: "ghostty" }, "Ghostty"], [{ TERM: "xterm-ghostty" }, "Ghostty"],
    [{ TERM_PROGRAM: "vscode" }, "VS Code integrated terminal"],
    [{ TERM_PROGRAM: "Apple_Terminal" }, "Apple Terminal"], [{ TERM_PROGRAM: "iTerm.app" }, "iTerm2"],
    [{ KITTY_WINDOW_ID: "not-an-output-value" }, "Kitty"], [{ WEZTERM_PANE: "synthetic" }, "WezTerm"],
    [{ WT_SESSION: "sensitive-host-session" }, "Windows Terminal"], [{ TERM_PROGRAM: "Alacritty" }, "Alacritty"],
    [{ TERMINAL_EMULATOR: "JetBrains-JediTerm" }, "JetBrains integrated terminal"],
    [{ TERM_PROGRAM: "WarpTerminal" }, "Warp"], [{ TERM_PROGRAM: "zed" }, "Zed integrated terminal"],
    [{ CMUX_WORKSPACE_ID: "hidden-workspace", CMUX_SURFACE_ID: "hidden-pane" }, "cmux"],
  ];
  for (const [env, expected] of cases) {
    const text = status(home, env);
    assert.ok(text.includes("Terminal hints: " + expected));
    assert.match(text, /Keyboard protocol: not measured/);
    assert.match(text, /No settings changed/);
    assert.doesNotMatch(text, /not-an-output-value|sensitive-host-session|hidden-workspace|hidden-pane/);
  }
  assert.match(status(home, { TERM_PROGRAM: "unknown\u001b[31m-private" }), /Terminal hints: Unknown/);
  assert.match(status(home, { CMUX_WORKSPACE_ID: "only-one-marker" }), /Terminal hints: Unknown/);
  assert.doesNotMatch(status(home, { TERM_PROGRAM: "unknown\u001b[31m-private" }), /\u001b|private/);
});

test("Alacritty hints match the existing terminfo and window-marker detection", t => {
  const home = homeFixture(t);
  writeFixture(join(home, ".config/alacritty/alacritty.toml"), "private-fixture-content");
  for (const env of [
    { TERM: "xterm-256color", ALACRITTY_WINDOW_ID: "synthetic-window-id" },
    { TERM: "alacritty-direct" },
  ]) {
    const text = status(home, env);
    assert.match(text, /Terminal hints: Alacritty/);
    assert.match(text, /XDG Alacritty\/alacritty\.toml: present/);
    assert.match(text, /#alacritty/);
    assert.doesNotMatch(text, /synthetic-window-id|private-fixture-content/);
  }
});

test("Ghostty both conventional config names are considered, raw advice is not a request to add a legacy Shift+Enter binding", t => {
  const home = homeFixture(t);
  const legacy = join(home, ".config/ghostty/config");
  const current = join(home, ".config/ghostty/config.ghostty");
  writeFixture(legacy, "# keybind = shift+enter=text:\\n\nkeybind = alt+backspace=text:\\x1b\\x7f\nprivate-setting = never-print-me\n");
  writeFixture(current, "keybind = shift+enter=text:\\n\nconfig-file = /do/not/read\n");
  const before = snapshot([legacy, current]);
  const text = status(home, { TERM_PROGRAM: "ghostty" });
  assert.match(text, /XDG Ghostty\/config: present/);
  assert.match(text, /Documented Alt\+Backspace declaration found/);
  assert.match(text, /XDG Ghostty\/config\.ghostty: present/);
  assert.match(text, /Legacy Shift\+Enter raw-linefeed declaration found; review whether still needed/);
  assert.match(text, /Includes are not followed/);
  assert.doesNotMatch(text, /private-setting|never-print-me|\/do\/not\/read/);
  assert.equal(text.includes(home), false);
  assert.deepEqual(snapshot([legacy, current]), before);
});

test("VS Code JSONC matching declaration, conflicting bindings, optional scrollback and no raw data", t => {
  const home = homeFixture(t);
  const keys = join(home, ".config/Code/User/keybindings.json");
  const settings = join(home, ".config/Code/User/settings.json");
  writeFixture(keys, `[
    // local entry with an actual JSON string escape
    {"key":"shift+enter","command":"workbench.action.terminal.sendSequence","when":"terminalFocus","args":{"text":"\\u001b[13;2u"}},
    {"key":"alt+enter","command":"other.command","when":"editorTextFocus"},
    {"key":"alt+enter","command":"workbench.action.terminal.sendSequence","when":"terminalFocus","args":{"text":"\\u001b[13;3u"}},
  ]`);
  writeFixture(settings, `{/* retain URL with slashes and escaped quote */
    "terminal.integrated.scrollback": 12000,
    "unrelatedPrivateValue": "https://example.invalid/never-print",
  }`);
  const before = snapshot([keys, settings]);
  const text = status(home, { TERM_PROGRAM: "vscode" });
  assert.match(text, /Shift\+Enter: matching terminalFocus CSI-u declaration found/);
  assert.match(text, /Alt\+Enter: custom or multiple declarations; review manually/);
  assert.match(text, /Explicit terminal scrollback setting present/);
  assert.match(text, /1\.109\.5\+.*no version or negotiated capability inferred/);
  assert.doesNotMatch(text, /unrelatedPrivateValue|never-print|12000|other.command|\u001b/);
  assert.equal(text.includes(home), false);
  assert.deepEqual(snapshot([keys, settings]), before);
});

test("JSONC malformed input and oversized or binary input are never interpreted", t => {
  const home = homeFixture(t);
  const keys = join(home, ".config/Code/User/keybindings.json");
  const cases: (string | Buffer)[] = [
    "[,]", "[{}\x2c,]", "[{ /* unterminated", "[[[]", Buffer.from([0xff, 0x00]),
  ];
  for (const bad of cases) {
    writeFixture(keys, bad);
    const before = snapshot([keys]);
    const text = status(home, { TERM_PROGRAM: "vscode" });
    assert.match(text, /could not be parsed safely|unreadable/);
    assert.doesNotMatch(text, /matching terminalFocus CSI-u declaration found/);
    assert.deepEqual(snapshot([keys]), before);
  }
  writeFixture(keys, "x".repeat(128 * 1024 + 1));
  assert.match(status(home, { TERM_PROGRAM: "vscode" }), /exceeds 128 KiB/);
  // Large valid nested trailing commas exercise bounded linear lexical cleanup
  // without a timing assertion or a recursive parser in the status command.
  writeFixture(keys, "[".repeat(16_000) + "0" + ",]".repeat(16_000));
  assert.doesNotThrow(() => status(home, { TERM_PROGRAM: "vscode" }));
});

test("Ghostty files containing embedded NULs are not interpreted even with valid UTF-8", t => {
  const home = homeFixture(t);
  const path = join(home, ".config/ghostty/config.ghostty");
  writeFixture(path, Buffer.from("malformed\0\nkeybind = shift+enter=text:\\n\n"));
  const before = snapshot([path]);
  const text = status(home, { TERM_PROGRAM: "ghostty" });
  assert.match(text, /XDG Ghostty\/config\.ghostty: unreadable/);
  assert.doesNotMatch(text, /raw-linefeed declaration found|malformed/);
  assert.deepEqual(snapshot([path]), before);
});

test("Zellij inherited terminal hints stay metadata-only", t => {
  const home = homeFixture(t);
  const path = join(home, ".config/ghostty/config.ghostty");
  writeFixture(path, "keybind = shift+enter=text:\\n\n");
  for (const value of ["0", ""]) {
    const text = status(home, { TERM_PROGRAM: "ghostty", TERM: "xterm-256color", ZELLIJ: value });
    assert.match(text, /Connection: TTY · multiplexer/);
    assert.match(text, /Metadata only: direct terminal identity is not established/);
    assert.match(text, /XDG Ghostty\/config\.ghostty: present/);
    assert.doesNotMatch(text, /raw-linefeed declaration found/);
  }
});

test("metadata-only discovery across families and inherited/ambiguous hints do not interpret config bytes", t => {
  const home = homeFixture(t);
  const file = join(home, ".config/ghostty/config.ghostty");
  const keys = join(home, ".config/Code/User/keybindings.json");
  writeFixture(file, "keybind = shift+enter=text:\\n\n");
  writeFixture(keys, '[{"key":"shift+enter","command":"workbench.action.terminal.sendSequence","when":"terminalFocus","args":{"text":"\\u001b[13;2u"}}]');
  const before = snapshot([file, keys]);
  const unknown = status(home, { TERM_PROGRAM: "unknown" });
  assert.match(unknown, /XDG Ghostty\/config\.ghostty: present/);
  assert.match(unknown, /Metadata only; settings not parsed/);
  assert.doesNotMatch(unknown, /raw-linefeed declaration found|matching terminalFocus CSI-u declaration found/);
  for (const [env, tty] of [
    [{ TERM_PROGRAM: "ghostty", TMUX: "hidden-socket" }, true],
    [{ TERM_PROGRAM: "ghostty", CMUX_WORKSPACE_ID: "hidden-workspace", CMUX_SURFACE_ID: "hidden-pane" }, true],
    [{ TERM_PROGRAM: "ghostty", WSL_DISTRO_NAME: "hidden-distro" }, true],
    [{ TERM_PROGRAM: "ghostty" }, false],
  ] as [NodeJS.ProcessEnv, boolean][]) {
    const text = status(home, env, "linux", tty);
    assert.match(text, /Metadata only: direct terminal identity is not established/);
    assert.doesNotMatch(text, /raw-linefeed declaration found|hidden-socket|hidden-distro|hidden-pane|hidden-workspace/);
  }
  const ssh = status(home, { TERM_PROGRAM: "ghostty", SSH_CONNECTION: "hidden-connection", TMUX: "hidden-socket" });
  assert.match(ssh, /Skipped on SSH/);
  assert.doesNotMatch(ssh, /config\.ghostty: present|hidden-connection/);
  assert.deepEqual(snapshot([file, keys]), before);
});

test("linked config root, linked ancestor, linked final file, directory and hardlink are rejected", {
  skip: process.platform === "win32" ? "POSIX symlink/hardlink permission varies; Windows candidate paths are covered separately" : false,
}, t => {
  const home = homeFixture(t);
  const outside = join(home, "outside");
  const victim = join(outside, "ghostty/config");
  writeFixture(victim, "keybind = shift+enter=text:\\n\n");
  const configRoot = join(home, ".config");
  const configDir = join(configRoot, "ghostty");
  symlinkSync(outside, configRoot);
  const assertSkipped = () => {
    const text = status(home, { TERM_PROGRAM: "ghostty" });
    assert.match(text, /not inspected \(unsafe or changed path\)/);
    assert.doesNotMatch(text, /raw-linefeed declaration found/);
  };
  assertSkipped();
  rmSync(configRoot);
  mkdirSync(configRoot);
  symlinkSync(join(outside, "ghostty"), configDir);
  assertSkipped();
  rmSync(configDir);
  mkdirSync(configDir);
  symlinkSync(victim, join(configDir, "config"));
  assertSkipped();
  rmSync(join(configDir, "config"));
  linkSync(victim, join(configDir, "config"));
  assertSkipped();
  rmSync(join(configDir, "config"));
  mkdirSync(join(configDir, "config"));
  assertSkipped();
  assert.equal(readFileSync(victim, "utf8"), "keybind = shift+enter=text:\\n\n");
});

test("relocated config roots and Apple/Windows candidates use known paths without exposing location or parsing proprietary formats", t => {
  const home = homeFixture(t);
  const xdg = join(home, "my-custom-root");
  writeFixture(join(xdg, "ghostty/config.ghostty"), "keybind = shift+enter=text:\\n\n");
  const xdgText = status(home, { TERM_PROGRAM: "ghostty", XDG_CONFIG_HOME: xdg });
  assert.match(xdgText, /Legacy Shift\+Enter raw-linefeed declaration found/);
  assert.equal(xdgText.includes(xdg), false);
  assert.doesNotMatch(status(home, { TERM_PROGRAM: "ghostty", XDG_CONFIG_HOME: "relative-not-valid" }), /raw-linefeed declaration found/);
  writeFixture(join(home, "Library/Preferences/com.apple.Terminal.plist"), "do not parse this");
  assert.match(status(home, { TERM_PROGRAM: "Apple_Terminal" }, "darwin"), /Terminal\.app preferences: present/);
  const appData = join(home, "Roaming");
  writeFixture(join(appData, "Code/User/keybindings.json"), '[]');
  assert.match(status(home, { TERM_PROGRAM: "vscode", APPDATA: appData }, "win32"), /Code\/User\/keybindings\.json: present/);
  const localData = join(home, "Local");
  writeFixture(join(localData, "Microsoft/Windows Terminal/settings.json"), "metadata only <private>");
  const wt = status(home, { WT_SESSION: "hidden", LOCALAPPDATA: localData }, "win32");
  assert.match(wt, /Windows Terminal unpackaged settings\.json: present/);
  assert.match(wt, /Ctrl\+Q/);
  assert.doesNotMatch(wt, /<private>|hidden/);
  const network = status(home, { TERM_PROGRAM: "vscode", APPDATA: "\\\\example.invalid\\share" }, "win32");
  assert.doesNotMatch(network, /example\.invalid|Code\/User\/keybindings\.json:/);
});

test("installed bin exact status and refusals avoid loader, workspace repair and home writes; ordinary print path still loads normally", t => {
  const root = homeFixture(t);
  const dist = join(root, "dist");
  mkdirSync(dist, { recursive: true });
  writeFixture(join(root, "package.json"), '{"type":"module"}');
  // Copy the real compiled production entry and status module only. Stub only
  // the normal loader to expose accidental routing; a workspace manifest would
  // trigger observable repair if status fell through to ensureWorkspaceLinks.
  for (const file of ["bootstrap.js", "terminal-setup-status.js"]) {
    copyFileSync(join(process.cwd(), "dist", file), join(dist, file));
  }
  writeFixture(join(root, "packages/pi-coding-agent/package.json"), '{"name":"@gsd/pi-coding-agent"}');
  writeFixture(join(dist, "loader.js"), 'process.stdout.write("normal-loader-path\\n");');
  const home = join(root, "home");
  mkdirSync(home);
  const gsdHome = join(root, "gsd-state");
  const env = {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, SYSTEMROOT: process.env.SYSTEMROOT,
    HOME: home, USERPROFILE: home, GSD_HOME: gsdHome, TERM_PROGRAM: "ghostty",
  };
  const run = (args: string[]) => spawnSync(process.execPath, [join(dist, "bootstrap.js"), ...args], {
    cwd: root, env, encoding: "utf8", timeout: 10_000,
  });
  const result = run(["setup", "terminals", "--status"]);
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Terminal setup status \(read-only\)/);
  assert.doesNotMatch(result.stdout, /normal-loader-path/);
  for (const args of [
    ["setup", "terminals"], ["setup", "terminals", "--apply"],
    ["setup", "terminals", "--status", "--extra"], ["setup", "terminals", "--status", "--apply"],
  ]) {
    const refused = run(args);
    assert.ifError(refused.error);
    assert.equal(refused.status, 2, refused.stderr);
    assert.match(refused.stderr, /Usage: gsd setup terminals --status/);
    assert.equal(refused.stdout, "");
  }
  assert.equal(run(["setup", "terminals", "--help"]).status, 0);
  assert.deepEqual(readdirSync(home), []);
  assert.equal(existsSync(gsdHome), false);
  assert.equal(existsSync(join(root, "node_modules")), false);
  rmSync(join(dist, "terminal-setup-status.js"));
  const unavailable = run(["setup", "terminals", "--status"]);
  assert.equal(unavailable.status, 1);
  assert.doesNotMatch(unavailable.stderr, /ERR_MODULE_NOT_FOUND|Cannot find module|node:internal/);
  assert.equal(unavailable.stderr.includes(root), false);
  assert.equal(existsSync(gsdHome), false);
  assert.equal(existsSync(join(root, "node_modules")), false);
  const normal = run(["--print", "setup terminals --status"]);
  assert.equal(normal.status, 0, normal.stderr);
  assert.match(normal.stdout, /normal-loader-path/);
  assert.equal(existsSync(join(root, "node_modules/@gsd/pi-coding-agent")), true,
    "normal path keeps existing workspace repair behavior");
});
