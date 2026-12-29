// #2272 slice 2 design prototype. This is intentionally not a GSD runtime command.
// It accepts supplied snapshots, never opens a terminal config file, and never writes.
import { createHash } from "node:crypto";
import { posix as path } from "node:path";

const MAX_SNAPSHOT_BYTES = 256 * 1024;
const MAX_INPUT_BYTES = 2 * 1024 * 1024;
const MAX_PATH_BYTES = 4096;
const MAX_XDG_DIRS = 16;
const FEATURES = Object.freeze({
  "shift-enter": Object.freeze({ trigger: "shift+enter", action: "csi:13;2u", label: "Shift+Enter: insert newline" }),
  "alt-enter": Object.freeze({ trigger: "alt+enter", action: "csi:13;3u", label: "Alt/Option+Enter: queue follow-up" }),
});
const PREFIXES = new Set(["global", "all", "unconsumed", "performable"]);
const MODIFIERS = new Set(["shift", "alt", "ctrl", "super"]);
const MOD_ALIASES = new Map([["opt", "alt"], ["option", "alt"], ["control", "ctrl"], ["cmd", "super"], ["command", "super"]]);
const hash = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const own = (value, key) => Object.hasOwn(value, key);

function exactObject(value, fields) {
  if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).some((key) => !fields.includes(key))) {
    throw new Error("Invalid preview input shape");
  }
}
function absolutePath(value) {
  if (typeof value !== "string" || Buffer.byteLength(value) > MAX_PATH_BYTES || !path.isAbsolute(value) || /[\p{Cc}\p{Cf}\u2028\u2029]/u.test(value) || Buffer.from(value).toString("utf8") !== value) throw new Error("Preview requires an explicit absolute POSIX path");
  return path.normalize(value);
}

// Documented Ghostty discovery order, not a claim that the files exist or
// that the active terminal loaded them. XDG and macOS paths can coexist.
export function ghosttyConfigCandidates({ platform, home, xdgConfigHome }) {
  if (platform !== "linux" && platform !== "darwin") return [];
  const root = absolutePath(home);
  const xdg = xdgConfigHome === undefined || xdgConfigHome === "" ? path.join(root, ".config") : absolutePath(xdgConfigHome);
  const dirs = [path.join(xdg, "ghostty")];
  if (platform === "darwin") dirs.push(path.join(root, "Library/Application Support/com.mitchellh.ghostty"));
  return [...new Set(dirs.flatMap((dir) => [path.join(dir, "config.ghostty"), path.join(dir, "config")]))];
}

function selectedFeatures(selected) {
  if (!Array.isArray(selected) || selected.some((id) => typeof id !== "string" || !own(FEATURES, id)) || new Set(selected).size !== selected.length) {
    throw new Error("Select each known Enter feature explicitly, at most once");
  }
  return new Set(selected);
}

function decodeTrigger(trigger) {
  const parts = trigger.split(":");
  const key = parts.pop();
  if (parts.some((prefix) => !PREFIXES.has(prefix)) || !key || /[>\/\s]/u.test(key)) {
    throw new Error("Complex or unrecognized keybinding trigger; manual review required");
  }
  // Ghostty permits the key and modifiers in either order. Never assume
  // the last segment is the key; wildcard, chaining, tables and modifier
  // remaps cannot be safely interpreted by this deliberately narrow parser.
  const tokens = key.toLowerCase().split("+");
  const mods = [];
  const keys = [];
  for (const token of tokens) {
    if (!token || token === "catch_all" || token === "chain") throw new Error("Wildcard, chained or malformed keybindings require manual review");
    const normalized = MOD_ALIASES.get(token) ?? token;
    if (MODIFIERS.has(normalized)) mods.push(normalized);
    else keys.push(normalized);
  }
  if (new Set(mods).size !== mods.length || keys.length !== 1) throw new Error("Duplicate modifiers or ambiguous key require manual review");
  if (mods.length !== 1 || (keys[0] !== "enter" && keys[0] !== "return")) return null;
  if (mods[0] !== "shift" && mods[0] !== "alt") return null;
  // Only an exact recognized declaration counts as already present. A
  // reversed-order equivalent trigger is still a conflict instead of a
  // rewrite, as are prefixed triggers and ambiguous Return aliases.
  return { id: `${mods[0]}-enter`, exact: keys[0] === "enter" && parts.length === 0 && key === key.toLowerCase() && tokens[1] === "enter" };
}

function inspectLines(content) {
  if (typeof content !== "string" || Buffer.byteLength(content) > MAX_SNAPSHOT_BYTES || Buffer.from(content).toString("utf8") !== content || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\u2028\u2029\ufeff]/u.test(content)) {
    throw new Error("Unsupported or oversized snapshot encoding");
  }
  const eol = content.includes("\r\n") ? "\r\n" : "\n";
  const lines = content.split(eol);
  if (lines.some((line) => /[\r\n]/u.test(line))) throw new Error("Mixed or unsupported line endings");
  return { lines, eol };
}

function inspectGhostty(content) {
  const { lines, eol } = inspectLines(content);
  const bindings = new Map();
  for (const raw of lines) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^([a-z][a-z0-9-]*)\s*=\s*(.*)$/u.exec(line);
    if (!match) throw new Error("Unsupported configuration syntax; manual review required");
    const [, setting, value] = match;
    // Includes are processed after the current file, regardless of placement.
    if (setting === "config-file" || setting === "key-remap") throw new Error("Included configurations or modifier remaps require manual review");
    if (setting !== "keybind") continue;
    const split = value.indexOf("=");
    if (split <= 0 || !value.slice(split + 1).trim() || value.startsWith('"') || value.startsWith("'")) {
      throw new Error("Reset, quoted or malformed keybindings require manual review");
    }
    const trigger = value.slice(0, split).trim();
    const action = value.slice(split + 1).trim();
    const decoded = decodeTrigger(trigger);
    if (!decoded) continue;
    const old = bindings.get(decoded.id) ?? [];
    old.push(decoded.exact && action === FEATURES[decoded.id].action);
    bindings.set(decoded.id, old);
  }
  return { bindings, eol };
}

function withLabels(items) {
  return items.map((item) => ({ ...item, label: FEATURES[item.id].label }));
}

function blocked(candidates, reason, selected, terminal) {
  return {
    terminal, mode: "dry-run", applyAvailable: false, snapshotOnly: true, candidates,
    status: "blocked", reason,
    items: withLabels(Object.keys(FEATURES).map((id) => ({ id, selected: selected.has(id), status: selected.has(id) ? "blocked" : "not-selected" }))),
    edit: null, recovery: null,
  };
}

// Pure adapter operation. `snapshots` represents all supplied known-existing
// candidate files. We cannot independently prove completeness in this prototype.
function planGhostty(input, chosen) {
  const candidates = ghosttyConfigCandidates(input);
  if (!candidates.length) return blocked(candidates, "Platform not implemented", chosen, input.terminal);
  if (!Array.isArray(input.snapshots) || input.snapshots.length !== 1) {
    return blocked(candidates, "Exactly one supplied existing candidate is required; creating files or resolving precedence is not implemented", chosen, input.terminal);
  }
  const snapshot = input.snapshots[0];
  exactObject(snapshot, ["path", "contents"]);
  const configPath = absolutePath(snapshot.path);
  if (!candidates.includes(configPath) || configPath !== snapshot.path) return blocked(candidates, "Snapshot path is not a canonical candidate", chosen, input.terminal);
  let inspected;
  try { inspected = inspectGhostty(snapshot.contents); }
  catch (error) { return blocked(candidates, error.message, chosen, input.terminal); }
  const items = Object.keys(FEATURES).map((id) => {
    if (!chosen.has(id)) return { id, selected: false, status: "not-selected" };
    const found = inspected.bindings.get(id) ?? [];
    if (found.length === 1 && found[0]) return { id, selected: true, status: "already-present" };
    if (found.length > 0) return { id, selected: true, status: "conflict" };
    return { id, selected: true, status: "proposed", line: `keybind = ${FEATURES[id].trigger}=${FEATURES[id].action}` };
  });
  const lines = items.filter((item) => item.status === "proposed").map((item) => item.line);
  const old = snapshot.contents;
  const { eol } = inspected;
  const suffix = lines.length ? `${old.length && !old.endsWith(eol) ? eol : ""}${lines.join(eol)}${eol}` : "";
  const hypothetical = old + suffix;
  const edit = suffix ? {
    kind: "append-only", offsetBytes: Buffer.byteLength(old), text: suffix, beforeSha256: hash(old), afterSha256: hash(hypothetical),
  } : null;
  // This is an in-memory proof of the proposed reversible operation, not a
  // backup/restore capability. A future writer must independently prove path
  // identity, re-read exact bytes, verify consent, persist backup + atomically
  // write, and validate. No writer is included here.
  const recovery = edit ? {
    backup: "required-before-any-future-write", originalSha256: edit.beforeSha256,
    revert: "exact-proposed-suffix-only-if-post-image-matches", roundTripVerified: simulateRevert(hypothetical, edit) === old,
  } : null;
  const conflict = items.some((item) => item.status === "conflict");
  return {
    terminal: input.terminal, mode: "dry-run", applyAvailable: false, snapshotOnly: true,
    status: conflict ? (edit ? "partial-preview" : "blocked") : edit ? "preview" : "no-change",
    reason: conflict ? "Selected item conflicts; proposed text describes other selected absent mappings only. Future apply would require re-selection. Active key behavior is not verified." : "Symptom-driven hypothetical override only; existing declarations are not proof of active key behavior.",
    configPath, candidates, items: withLabels(items), edit, recovery,
  };
}

// Documented user-level Kitty candidate order. System config, CLI overrides
// and actual runtime keyboard mode are outside this supplied-snapshot proof.
export function kittyConfigCandidates({ platform, home, xdgConfigHome, xdgConfigDirs, kittyConfigDirectory }) {
  if (platform !== "linux" && platform !== "darwin") return [];
  if (kittyConfigDirectory !== undefined && kittyConfigDirectory !== "") return [path.join(absolutePath(kittyConfigDirectory), "kitty.conf")];
  const defaultDir = path.join(absolutePath(home), ".config");
  const xdg = xdgConfigHome === undefined || xdgConfigHome === "" ? defaultDir : absolutePath(xdgConfigHome);
  if (xdgConfigDirs !== undefined && typeof xdgConfigDirs !== "string") throw new Error("Invalid XDG config directory list");
  if (xdgConfigDirs && Buffer.byteLength(xdgConfigDirs) > MAX_PATH_BYTES * MAX_XDG_DIRS) throw new Error("XDG config directory list exceeds preview bounds");
  const parts = (xdgConfigDirs || "").split(":").filter(Boolean);
  if (parts.length > MAX_XDG_DIRS) throw new Error("Too many XDG config directories for preview");
  const extra = parts.map(absolutePath);
  return [...new Set([xdg, defaultDir, ...extra].map((dir) => path.join(dir, "kitty/kitty.conf")))];
}

function planKitty(input, chosen) {
  const candidates = kittyConfigCandidates(input);
  if (!candidates.length) return blocked(candidates, "Platform not implemented", chosen, input.terminal);
  if (!Array.isArray(input.snapshots) || input.snapshots.length !== 1) return blocked(candidates, "Exactly one supplied existing candidate is required; system and command-line overrides remain unknown", chosen, input.terminal);
  const snapshot = input.snapshots[0];
  exactObject(snapshot, ["path", "contents"]);
  const configPath = absolutePath(snapshot.path);
  if (!candidates.includes(configPath) || configPath !== snapshot.path) return blocked(candidates, "Snapshot path is not a canonical candidate", chosen, input.terminal);
  const conflicts = new Set();
  const optionSettings = [];
  try {
    const { lines } = inspectLines(snapshot.contents);
    for (const raw of lines) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      const match = /^([a-z][a-z0-9_]*)\s+(.+)$/u.exec(line);
      if (!match || line.endsWith("\\")) throw new Error("Unsupported Kitty configuration syntax; manual review required");
      const [, setting, value] = match;
      if (["include", "globinclude", "envinclude", "geninclude", "clear_all_shortcuts", "kitty_mod", "remap_modifiers"].includes(setting)) {
        throw new Error("Kitty include, shortcut reset or modifier override requires manual review");
      }
      if (setting === "macos_option_as_alt") optionSettings.push(value.trim());
      if (setting !== "map") continue;
      const mapping = /^(\S+)\s+(.+)$/u.exec(value);
      if (!mapping || mapping[1].startsWith("--") || mapping[1].includes("kitty_mod")) throw new Error("Kitty mode-dependent or malformed mapping requires manual review");
      const decoded = decodeTrigger(mapping[1]);
      if (decoded) conflicts.add(decoded.id);
    }
  } catch (error) { return blocked(candidates, error.message, chosen, input.terminal); }
  // The pinned Pi docs say Kitty needs no extra config. An explicit send_text
  // override could bypass native named key encoding or affect other apps.
  // The macOS Option modifier option defaults to native character input;
  // do not infer forwarding from a missing line or system/CLI defaults.
  const optionReview = input.platform !== "darwin" ? null : optionSettings.length !== 1 ? "manual-review" :
    optionSettings[0] === "both" ? null : ["no", "left", "right"].includes(optionSettings[0]) ? "conflict" : "manual-review";
  const items = Object.keys(FEATURES).map((id) => ({
    id, selected: chosen.has(id), status: !chosen.has(id) ? "not-selected" : conflicts.has(id) ? "conflict" :
      id === "alt-enter" && optionReview ? optionReview : "native-protocol-no-edit",
  }));
  const needsReview = items.some((item) => item.status === "conflict" || item.status === "manual-review");
  return { terminal: input.terminal, mode: "dry-run", applyAvailable: false, snapshotOnly: true,
    status: needsReview ? "blocked" : "no-change", configPath, candidates, items: withLabels(items),
    reason: chosen.has("alt-enter") && optionReview ? "Kitty macOS Option forwarding declaration needs manual review; no mapping is proposed. Active key behavior is not verified." :
      "Kitty supports the native keyboard protocol; no custom send_text override is proposed. Active key behavior is not verified.", edit: null, recovery: null };

}

// Common adapter entry point for the concrete prototype. Other terminals do
// not get guessed settings, discovery or fallback writes.
export function previewTerminalSetup(input) {
  exactObject(input, ["terminal", "platform", "home", "xdgConfigHome", "xdgConfigDirs", "kittyConfigDirectory", "snapshots", "selected"]);
  if (typeof input.terminal !== "string" || !/^[a-z][a-z0-9-]{0,40}$/u.test(input.terminal)) throw new Error("Select a terminal explicitly");
  const chosen = selectedFeatures(input.selected);
  const terminal = input.terminal === "ghostty" || input.terminal === "kitty" ? input.terminal : "unsupported";
  if (!chosen.size) return {
    terminal, mode: "dry-run", applyAvailable: false, snapshotOnly: true, candidates: [],
    status: "no-change", reason: "No features selected; no snapshot inspected.",
    items: withLabels(Object.keys(FEATURES).map((id) => ({ id, selected: false, status: "not-selected" }))), edit: null, recovery: null,
  };
  if (input.terminal === "ghostty") return planGhostty(input, chosen);
  if (input.terminal === "kitty") return planKitty(input, chosen);
  return blocked([], "Terminal adapter not implemented", chosen, terminal);
}

// A hypothetical revert returns bytes only when both sides of the append
// receipt match; it never writes even to a caller-supplied path.
export function simulateRevert(currentText, edit) {
  if (typeof currentText !== "string" || !edit || edit.kind !== "append-only" || typeof edit.text !== "string" || !edit.text ||
    hash(currentText) !== edit.afterSha256 || !currentText.endsWith(edit.text)) return null;
  const before = currentText.slice(0, -edit.text.length);
  return Buffer.byteLength(before) === edit.offsetBytes && hash(before) === edit.beforeSha256 ? before : null;
}

async function main() {
  if (process.argv.length !== 2) throw new Error("Dry-run snapshot JSON on stdin only; apply/write commands are not implemented");
  let size = 0;
  const chunks = [];
  for await (const chunk of process.stdin) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > MAX_INPUT_BYTES) throw new Error("Preview input exceeds size limit");
    chunks.push(bytes);
  }
  const input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  const plan = previewTerminalSetup(input);
  // Paths are useful internally to compare declared candidate identities, but
  // are not needed in a development fixture log. Do not echo caller data such
  // as home/absolute paths to stdout. Only return stable ordinal labels.
  const { candidates, configPath, ...safePlan } = plan;
  const selectedCandidate = configPath === undefined ? null : candidates.indexOf(configPath) + 1;
  process.stdout.write(`${JSON.stringify({ ...safePlan,
    candidates: candidates.map((_candidate, i) => `candidate-${i + 1}`),
    selectedCandidate: selectedCandidate ? `candidate-${selectedCandidate}` : null,
  }, null, 2)}\n`);
}
if (import.meta.main) {
  main().catch(() => {
    // Do not echo arbitrary JSON, paths, or config input into the terminal.
    process.stderr.write("Terminal preview rejected the input; no changes made. Supply the documented fixture JSON; apply is unavailable.\n");
    process.exitCode = 2;
  });
}
