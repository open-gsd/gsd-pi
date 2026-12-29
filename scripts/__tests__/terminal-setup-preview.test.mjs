import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { ghosttyConfigCandidates, kittyConfigCandidates, previewTerminalSetup, simulateRevert } from "../prototypes/terminal-setup-preview.mjs";

const ghosttyPath = "/fixture/home/.config/ghostty/config.ghostty";
const kittyPath = "/fixture/home/.config/kitty/kitty.conf";
function ghostty(contents, selected = ["shift-enter", "alt-enter"], overrides = {}) {
  return { terminal: "ghostty", platform: "linux", home: "/fixture/home", snapshots: [{ path: ghosttyPath, contents }], selected, ...overrides };
}
function kitty(contents, selected = ["shift-enter", "alt-enter"], overrides = {}) {
  return { terminal: "kitty", platform: "darwin", home: "/fixture/home", snapshots: [{ path: kittyPath, contents }], selected, ...overrides };
}
function statuses(plan) { return plan.items.map(({ status }) => status); }

test("Ghostty candidates follow documented XDG then macOS precedence, no environment implicit", () => {
  assert.deepEqual(ghosttyConfigCandidates({ platform: "darwin", home: "/fixture/home", xdgConfigHome: "/fixture/xdg" }), [
    "/fixture/xdg/ghostty/config.ghostty", "/fixture/xdg/ghostty/config", "/fixture/home/Library/Application Support/com.mitchellh.ghostty/config.ghostty", "/fixture/home/Library/Application Support/com.mitchellh.ghostty/config",
  ]);
  assert.deepEqual(ghosttyConfigCandidates({ platform: "linux", home: "/fixture/home" }), [ghosttyPath, "/fixture/home/.config/ghostty/config"]);
  assert.deepEqual(ghosttyConfigCandidates({ platform: "win32" }), []);
  assert.throws(() => ghosttyConfigCandidates({ platform: "darwin", home: "/fixture/home", xdgConfigHome: "relative" }), /absolute/);
  assert.throws(() => ghosttyConfigCandidates({ platform: "darwin", home: "/fixture/\u202ehome" }), /absolute/, "untrusted displayed paths reject bidi controls");
});
test("Kitty user candidate order honors explicit custom directory and deduplicates default", () => {
  assert.deepEqual(kittyConfigCandidates({ platform: "linux", home: "/fixture/home", xdgConfigHome: "/fixture/xdg", xdgConfigDirs: "/fixture/global1:/fixture/global2" }), [
    "/fixture/xdg/kitty/kitty.conf", kittyPath, "/fixture/global1/kitty/kitty.conf", "/fixture/global2/kitty/kitty.conf",
  ]);
  assert.deepEqual(kittyConfigCandidates({ platform: "darwin", home: "/fixture/home", kittyConfigDirectory: "/fixture/custom" }), ["/fixture/custom/kitty.conf"]);
  assert.deepEqual(kittyConfigCandidates({ platform: "darwin", home: "/fixture/home" }), [kittyPath]);
  assert.deepEqual(kittyConfigCandidates({ platform: "win32" }), []);
  assert.throws(() => kittyConfigCandidates({ platform: "linux", home: "/fixture/home", xdgConfigDirs: Array(17).fill("/fixture/extra").join(":") }), /Too many/);
  assert.throws(() => kittyConfigCandidates({ platform: "linux", home: "/" + "x".repeat(4096) }), /absolute/);
});
for (const [label, selected, expected] of [
  ["Shift only", ["shift-enter"], "keybind = shift+enter=csi:13;2u\n"],
  ["Alt only", ["alt-enter"], "keybind = alt+enter=csi:13;3u\n"],
  ["both", ["alt-enter", "shift-enter"], "keybind = shift+enter=csi:13;2u\nkeybind = alt+enter=csi:13;3u\n"],
]) test(`Ghostty explicit per-item selection: ${label}`, () => {
  const before = "# fixture only — preserve UTF-8\nfont-size = 13\nkeybind = ctrl+d=new_split:right\n";
  const plan = previewTerminalSetup(ghostty(before, selected));
  assert.equal(plan.mode, "dry-run"); assert.equal(plan.applyAvailable, false); assert.equal(plan.snapshotOnly, true);
  assert.equal(plan.edit.text, expected);
  assert.equal(plan.edit.offsetBytes, Buffer.byteLength(before));
  assert.notEqual(plan.edit.beforeSha256, plan.edit.afterSha256);
  assert.equal(plan.recovery.roundTripVerified, true);
  assert.equal(simulateRevert(before + plan.edit.text, plan.edit), before);
  assert.equal(simulateRevert(before + plan.edit.text + "# new user edit\n", plan.edit), null);
  assert.equal(simulateRevert(before + plan.edit.text, { ...plan.edit, beforeSha256: "wrong" }), null);
  assert.equal(simulateRevert(before + plan.edit.text, { ...plan.edit, offsetBytes: before.length }), null);
  assert.equal(previewTerminalSetup(ghostty(before + plan.edit.text, selected)).edit, null, "idempotent on hypothetical applied snapshot");
  assert.ok(!JSON.stringify(plan).includes("font-size"), "unrelated contents are not exported");
});
test("empty selection is no-change; unknown or duplicate features rejected", () => {
  const plan = previewTerminalSetup(ghostty("font-size = 13\n", []));
  assert.equal(plan.status, "no-change"); assert.deepEqual(statuses(plan), ["not-selected", "not-selected"]); assert.equal(plan.edit, null);
  assert.equal(previewTerminalSetup({terminal:"unknown", selected:[]}).status, "no-change", "skipping needs no discovery");
  for (const invalid of [undefined, ["scrollback"], ["shift-enter", "shift-enter"], ["__proto__"], "shift-enter"]) assert.throws(() => previewTerminalSetup({...ghostty(""), selected: invalid}), /Select/);
});
for (const [label, text, expectedSuffix] of [
  ["no final LF", "font-size = 13", "\nkeybind = shift+enter=csi:13;2u\n"],
  ["CRLF", "# comment\r\nfont-size = 13\r\n", "keybind = shift+enter=csi:13;2u\r\n"],
  ["empty", "", "keybind = shift+enter=csi:13;2u\n"],
]) test(`preserve exact existing bytes: ${label}`, () => {
  const plan = previewTerminalSetup(ghostty(text, ["shift-enter"]));
  assert.equal(plan.edit.text, expectedSuffix);
  assert.equal(simulateRevert(text + plan.edit.text, plan.edit), text);
});
test("exact existing mapping with documented alt alias is not duplicated", () => {
  const plan = previewTerminalSetup(ghostty("keybind = shift+enter=csi:13;2u\nkeybind = option+enter=csi:13;3u\n"));
  assert.deepEqual(statuses(plan), ["already-present", "already-present"]); assert.equal(plan.edit, null);
});
for (const [label, line] of [
  ["legacy raw linefeed", "keybind = shift+enter=text:\\n\n"],
  ["reversed modifier", "keybind = enter+shift=ignore\n"],
  ["prefixed key", "keybind = global:shift+enter=csi:13;2u\n"],
  ["return ambiguity", "keybind = shift+return=csi:13;2u\n"],
  ["two identical bindings", "keybind = shift+enter=csi:13;2u\nkeybind = shift+enter=csi:13;2u\n"],
  ["explicit unbind", "keybind = shift+enter=unbind\n"],
]) test(`existing selected collision is never replaced: ${label}`, () => {
  const plan = previewTerminalSetup(ghostty(line));
  assert.equal(plan.status, "partial-preview"); assert.match(plan.reason, /re-selection/);
  assert.deepEqual(statuses(plan), ["conflict", "proposed"]);
  assert.equal(plan.edit.text, "keybind = alt+enter=csi:13;3u\n");
  assert.equal(simulateRevert(line + plan.edit.text, plan.edit), line);
});
for (const [label, content] of [
  ["include", "config-file = another.conf\n"], ["reset", "keybind = clear\n"], ["quoted", 'keybind = "shift+enter=csi:13;2u"\n'],
  ["unknown prefix", "keybind = mystery:shift+enter=ignore\n"], ["key sequence", "keybind = shift+enter>ctrl+a=ignore\n"], ["malformed", "keybind shift+enter\n"],
  ["invalid trigger", "keybind = shift++enter=ignore\n"], ["duplicate modifier", "keybind = shift+shift+enter=ignore\n"],
  ["wildcard", "keybind = catch_all=ignore\n"], ["modified wildcard", "keybind = shift+catch_all=ignore\n"],
  ["chained action", "keybind = shift+enter=csi:13;2u\nkeybind = chain=close_surface\n"], ["key table", "keybind = copy/shift+enter=ignore\n"], ["remap", "key-remap = shift=alt\n"], ["mixed EOL", "a = x\r\nb = y\n"], ["control", "a = \u001b[13;2u\n"], ["oversized", "#".repeat(256 * 1024 + 1)],
]) test(`Ghostty fails closed: ${label}`, () => {
  const plan = previewTerminalSetup(ghostty(content));
  assert.equal(plan.status, "blocked"); assert.equal(plan.edit, null); assert.equal(plan.recovery, null);
});
test("unknown path, omitted or multiple configurations, unsupported platforms and terminals cannot plan edits", () => {
  for (const input of [ghostty("", ["shift-enter"], { snapshots: [] }), ghostty("", ["shift-enter"], { snapshots: [{ path: "/outside/terminal", contents: "" }] }),
    ghostty("", ["shift-enter"], { snapshots: [{ path: ghosttyPath, contents: "" }, { path: "/fixture/home/.config/ghostty/config", contents: "" }] }),
    ghostty("", ["shift-enter"], { platform: "win32" }), ghostty("", ["shift-enter"], { terminal: "vscode" }), ghostty("", ["shift-enter"], { terminal: "wezterm" })]) {
    const plan = previewTerminalSetup(input);
    assert.equal(plan.status, "blocked"); assert.equal(plan.edit, null); assert.equal(plan.applyAvailable, false);
  }
  assert.throws(() => previewTerminalSetup({ ...ghostty(""), apply: true }), /shape/);
  assert.throws(() => previewTerminalSetup({ ...ghostty(""), terminal: "fake\u202e" }), /terminal/);
  assert.equal(previewTerminalSetup({...ghostty(""), terminal:"fixture-not-supported"}).terminal, "unsupported");
});
test("Kitty native protocol does not need forced CSI-u mapping", () => {
  const plan = previewTerminalSetup(kitty("font_size 13\nmap ctrl+d new_window\nmacos_option_as_alt both\n"));
  assert.equal(plan.status, "no-change"); assert.deepEqual(statuses(plan), ["native-protocol-no-edit", "native-protocol-no-edit"]);
  assert.equal(plan.edit, null); assert.equal(plan.recovery, null); assert.match(plan.reason, /not verified/);
});
test("Kitty legacy custom mapping needs manual review while other item remains native", () => {
  const plan = previewTerminalSetup(kitty("map shift+enter send_text all \\e\\r\nmacos_option_as_alt both\n"));
  assert.equal(plan.status, "blocked"); assert.deepEqual(statuses(plan), ["conflict", "native-protocol-no-edit"]); assert.equal(plan.edit, null);
});
for (const [label, config, status] of [
  ["unset", "font_size 13\n", "manual-review"],
  ["no", "macos_option_as_alt no\n", "conflict"],
  ["left", "macos_option_as_alt left\n", "conflict"],
  ["right", "macos_option_as_alt right\n", "conflict"],
  ["unknown", "macos_option_as_alt unknown\n", "manual-review"],
  ["multiple", "macos_option_as_alt no\nmacos_option_as_alt both\n", "manual-review"],
]) test(`Kitty macOS Option declaration requires review: ${label}`, () => {
  const plan = previewTerminalSetup(kitty(config));
  assert.deepEqual(statuses(plan), ["native-protocol-no-edit", status]);
  assert.equal(plan.status, "blocked"); assert.equal(plan.edit, null);
});
test("Kitty macOS-only Option configuration does not imply a Linux conflict", () => {
  const plan = previewTerminalSetup(kitty("macos_option_as_alt no\n", ["alt-enter"], {platform:"linux"}));
  assert.equal(plan.status, "no-change"); assert.deepEqual(statuses(plan), ["not-selected", "native-protocol-no-edit"]);
});
for (const content of ["include another.conf\n", "globinclude *.conf\n", "envinclude KITTY_*\n", "geninclude fixture.py\n", "kitty_mod shift\n", "clear_all_shortcuts yes\n", "remap_modifiers alt:shift\n", "map --mode special shift+enter ignore\n", "map kitty_mod+enter new_window\n"]) test(`Kitty ambiguity blocks all suggestions: ${content.trim()}`, () => {
  const plan = previewTerminalSetup(kitty(content)); assert.equal(plan.status, "blocked"); assert.equal(plan.edit, null); assert.deepEqual(statuses(plan), ["blocked", "blocked"]);
});
test("runnable preview has no write route, even with a real supplied fixture path", t => {
  const home = mkdtempSync(join(tmpdir(), "terminal-preview-fixture-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, ".config/ghostty"); mkdirSync(dir, { recursive: true });
  const configPath = join(dir, "config.ghostty");
  const initial = "# real fixture\nfont-size = 13\n"; writeFileSync(configPath, initial);
  const script = fileURLToPath(new URL("../prototypes/terminal-setup-preview.mjs", import.meta.url));
  // POSIX discovery contract is supplied, even when running this fixture on
  // Windows. The synthetic path labels need not refer to a real file there.
  const snapshotPath = process.platform === "win32" ? ghosttyPath : configPath;
  const snapshotHome = process.platform === "win32" ? "/fixture/home" : home;
  const input = JSON.stringify(ghostty(initial, ["alt-enter"], { home: snapshotHome, snapshots: [{ path: snapshotPath, contents: initial }] }));
  const preview = spawnSync(process.execPath, [script], { input, encoding: "utf8", timeout: 10000 });
  assert.ifError(preview.error); assert.equal(preview.status, 0, preview.stderr);
  assert.equal(JSON.parse(preview.stdout).edit.text, "keybind = alt+enter=csi:13;3u\n");
  assert.ok(!preview.stdout.includes(snapshotHome), "CLI never echoes supplied absolute path labels");
  assert.equal(JSON.parse(preview.stdout).selectedCandidate, "candidate-1");
  assert.deepEqual(JSON.parse(preview.stdout).candidates, ["candidate-1", "candidate-2"]);
  const refused = spawnSync(process.execPath, [script, "--apply"], { input, encoding: "utf8", timeout: 10000 });
  assert.ifError(refused.error); assert.equal(refused.status, 2); assert.equal(refused.stdout, "");
  const malformed = spawnSync(process.execPath, [script], { input: '{"secret":"fixture-secret-not-for-output"}', encoding: "utf8", timeout: 10000 });
  assert.equal(malformed.status, 2); assert.ok(!malformed.stderr.includes("fixture-secret-not-for-output"));
  assert.equal(readFileSync(configPath, "utf8"), initial); assert.deepEqual(readdirSync(dir), ["config.ghostty"]);
});


test("symlinked prototype entry uses the same preview/refusal contract", { skip: process.platform === "win32" ? "Creating symlinks may require Windows privileges" : false }, t => {
  const dir = mkdtempSync(join(tmpdir(), "terminal-preview-link-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = fileURLToPath(new URL("../prototypes/terminal-setup-preview.mjs", import.meta.url));
  const link = join(dir, "preview.mjs"); symlinkSync(script, link);
  const input = JSON.stringify({terminal:"ghostty", selected:[]});
  const preview = spawnSync(process.execPath, [link], {input, encoding:"utf8", timeout:10000});
  assert.ifError(preview.error); assert.equal(preview.status, 0, preview.stderr);
  assert.equal(JSON.parse(preview.stdout).status, "no-change");
  const refused = spawnSync(process.execPath, [link, "--apply"], {input, encoding:"utf8", timeout:10000});
  assert.ifError(refused.error); assert.equal(refused.status, 2); assert.equal(refused.stdout, "");
});
