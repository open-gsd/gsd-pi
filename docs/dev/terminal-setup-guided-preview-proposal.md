# Guided terminal configuration: read-only design prototype

> [!IMPORTANT]
> Draft for [#2272, slice 2](https://github.com/open-gsd/gsd-pi/issues/2272#issuecomment-5925068572). The owner has **not** authorized GSD to write external terminal config files or selected onboarding placement. This development-only prototype does not register a GSD command, run during startup, discover actual files, read home directories, install settings, create backups, write a config, reload a terminal, or ask for elevated privileges. It consumes explicitly supplied synthetic snapshots and prints a proposed append or a refusal. Slice 1's detection-only status remains independent.

## Reviewer demo

Run this from a source checkout, using the synthetic data below. The file names are labels describing hypothetical existing configuration snapshots. The script does not check whether they exist.

```bash
node scripts/prototypes/terminal-setup-preview.mjs <<'JSON'
{
  "terminal": "ghostty",
  "platform": "linux",
  "home": "/fixture/home",
  "snapshots": [{
    "path": "/fixture/home/.config/ghostty/config.ghostty",
    "contents": "# synthetic only\nfont-size = 13\n"
  }],
  "selected": ["shift-enter", "alt-enter"]
}
JSON
```

Expected proposed text (only selected absent bindings; no existing config is reprinted):

```text
keybind = shift+enter=csi:13;2u
keybind = alt+enter=csi:13;3u
```

These are explicitly selected **hypothetical Ghostty overrides**, not a recommendation to override a working terminal. The action sends the CSI-u representation, not the ambiguous legacy `ESC` + Return or raw linefeed. See [Ghostty keybindings](https://ghostty.org/docs/config/keybind) and [config file locations/precedence](https://ghostty.org/docs/config). The existing [Pi terminal guidance](../../packages/pi-coding-agent/docs/terminal-setup.md#ghostty) warns that old raw-linefeed mappings conflate `Shift+Enter` with `Ctrl+J`. If such a mapping is supplied, the preview reports a conflict rather than silently replacing it. The proposed override affects the terminal's own behavior, not just GSD; real keyboard behavior must be observed before any future recommendation.

Kitty requires no custom map for Pi's native keyboard protocol according to the [pinned terminal guidance](../../packages/pi-coding-agent/docs/terminal-setup.md#kitty). The [Kitty protocol](https://sw.kovidgoyal.net/kitty/keyboard-protocol/) is not the same as the Kitty terminal application. The [Kitty configuration documentation](https://sw.kovidgoyal.net/kitty/conf/) describes `send_text` mode selection, including all-mode overrides; this prototype deliberately does **not** add those mappings. A supplied `kitty.conf` with no matching custom binding reports `native-protocol-no-edit` for eligible selected items. On macOS, Alt/Option requires manual review if the supplied `macos_option_as_alt` declaration is absent, partial, off, duplicated or unknown ([official option reference](https://sw.kovidgoyal.net/kitty/conf/#opt-kitty.macos_option_as_alt)); only a single explicit `both` declaration avoids that review. Custom modified-Enter mappings report conflict/manual review; no automatic deletion is proposed.

```bash
node scripts/prototypes/terminal-setup-preview.mjs <<'JSON'
{
  "terminal": "kitty",
  "platform": "darwin",
  "home": "/fixture/home",
  "snapshots": [{
    "path": "/fixture/home/.config/kitty/kitty.conf",
    "contents": "font_size 13\nmacos_option_as_alt both\n"
  }],
  "selected": ["shift-enter", "alt-enter"]
}
JSON
```

That result has `edit: null`, `applyAvailable: false`; it neither tests nor claims the active terminal negotiated the protocol. For both adapters, explicitly select each feature; an empty selection skips discovery and makes no change. Unsupported terminal names never fall back to another adapter. `--apply` is rejected before reading stdin. The script never accesses supplied file paths. It treats all input as data, and prints JSON with constant ordinal candidate labels (not supplied absolute paths) and escaped control characters. The pure in-process discovery functions retain candidate paths only for comparing the supplied snapshot; a future consent UI must present a separately verified target.

## Contract being evaluated

```mermaid
flowchart TD
  A[Supplied environment and candidate snapshots] --> B[Per-terminal pure discovery and inspection]
  B --> C{Selected item already configured or ambiguous?}
  C -->|Exact Ghostty match| D[Already present; no edit]
  C -->|Conflict or unknown syntax| E[Block or skip affected item]
  C -->|Absent selected Ghostty binding| F[Append-only preview]
  C -->|Kitty native protocol| G[No override proposed]
  F --> H[Verify hypothetical post-image and inverse in memory]
  H --> I[Show hashes, byte offset, exact additions]
  I -.-> J[Future owner-approved writer, not implemented]
```

| Terminal adapter | Candidate discovery | Proposed change |
| --- | --- | --- |
| Ghostty on macOS/Linux | XDG (`config.ghostty`/legacy `config`), then macOS folder where applicable | Append selected absent `csi:` bindings only |
| Kitty on macOS/Linux | Explicit `KITTY_CONFIG_DIRECTORY`, otherwise supplied XDG/home and optional XDG directories (see [invocation](https://sw.kovidgoyal.net/kitty/invocation/)) | No edit: native protocol; inspect custom mapping conflicts |
| WezTerm, VS Code, Windows Terminal, Apple Terminal, others | Not implemented in slice 2 prototype | None |

Discovery is pure and only reports candidate path labels, never an effective config or detected installation. It takes explicit `platform`, `home`, optional `xdgConfigHome`, Kitty-only optional `xdgConfigDirs` and `kittyConfigDirectory`. No system-wide files, custom command-line config paths, active profiles, remote/multiplexed host, Settings Sync, or actual terminal state are examined. One existing candidate snapshot is required; creating files and multi-file precedence are intentionally unsupported. A caller could supply incomplete data; a preview is **not** authority to perform a future write.

### Per-item selection and conflict handling

| Condition in supplied snapshot | Result |
| --- | --- |
| Unselected item | `not-selected`; never append it |
| Exactly matching Ghostty unprefixed binding | `already-present` declaration only; no duplicate |
| Selected absent Ghostty binding | `proposed`; constant append text |
| Existing conflicting, duplicate, prefixed, ambiguous Return alias, or legacy mapping | `conflict`; never replace it |
| Unsupported/ambiguous syntax, reset/include, multiple snapshots, noncandidate path, malformed input | No edit, manual review |
| Kitty without custom override in supplied snapshot | `native-protocol-no-edit` when eligible; active behavior unknown |
| Kitty macOS Alt/Option declaration absent, partial, off, repeated or unknown | `manual-review` or `conflict`; no global modifier change |

The conservative parser is not an authoritative validator for either terminal's entire configuration language. Unsupported complex mappings, wildcard/chain/key-table triggers, ambiguous or duplicate modifiers, and modifier remaps fail closed; unrelated supported lines remain byte-identical. An independent nonconflicting selected item may be previewed when another item conflicts, with top-level `partial-preview` and re-selection required before any future apply. Future actual consent would have to name the precise item set, target identity, old digest and final proposed diff; no consent token, write or execution is created by selecting a preview. The prototype explicitly avoids propagating raw unknown config text or caller paths into the CLI result. It bounds candidate count and path length.

### Backup and revert: a design proof, not an implementation of disk mutation

The returned `edit` contains UTF-8 byte offset, exact suffix, pre/post SHA-256, and type `append-only`. Applying the suffix **in memory** leaves all original bytes unchanged, including line endings, comments and final-newline state. Previewing that hypothetical result again is idempotent. `simulateRevert` returns the exact original bytes only if both digests, suffix and offset still match; a changed post-image refuses the revert. The `recovery` field states that an actual durable backup would be required and reports the in-memory round-trip proof. No backup file is created or persisted.

A future separately authorized writer would need trusted local path identity including symlink/special-file handling, independent effective-config and active host verification, explicit per-item confirmation bound to reviewed bytes, a durable exclusive backup, safe atomic mutation and post-write validation, and stale-aware restore with no clobbering later edits. Owner review must decide whether any such writer belongs in GSD, how to handle shared/managed config files, and whether re-running setup is opt-in only. This draft intentionally supplies no filesystem writer, restore command, auto-reload, setup persistence, or startup integration.

## Verification

```bash
node --test scripts/__tests__/terminal-setup-preview.test.mjs
```

The fixtures exercise ordered candidates, both Enter selections, existing matching/conflicting mappings, malformed includes/resets/modes, immutable LF/CRLF and UTF-8 bytes, idempotent hypothetical append, stale/tampered revert refusal, unsupported adapters, and a real script subprocess with a temporary file proving both preview and refused `--apply` leave it unchanged, and equivalent refusal through a POSIX symlinked script entry. No physical Ghostty/Kitty installation or live keyboard acceptance has been run.

- [x] Runnable fixture-only pure preview
- [x] No GSD runtime/onboarding integration or write route
- [x] Explicit item selection and conflict preservation
- [x] In-memory backup/revert contract demonstration
- [ ] Owner decision on external write authority and placement
- [ ] Maintainership scope approval and future physical terminal acceptance

AI-assisted proposal and fixture verification; review requested only as a draft design demonstration.
