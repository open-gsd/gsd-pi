# Transcript-card focus: inspect one subagent without taking over the editor

## Status and scope

- **Disposition:** design-only proposal for maintainer review; no implementation authorization or acceptance.
- **Tracking:** [#3431](https://github.com/open-gsd/gsd-pi/issues/3431), within the remaining subagent work tracked by [#2822](https://github.com/open-gsd/gsd-pi/issues/2822).
- **Source inspected:** upstream main `42267bbbbdb0f6162a41a0461f451b94f396a0ef` on 2026-12-29.
- **Independent work:** [draft #3550](https://github.com/open-gsd/gsd-pi/pull/3550) proposes a command-opened, current-session inspector. It does not give a transcript card keyboard focus. This document neither depends on that draft merging nor changes its scope.

This proposal answers the first decision requested by #3431: how an existing subagent card acquires and releases keyboard focus, cooperates with the editor, and lets a person select one child and scroll that child's observed activity. The cancellation, process-drain, question and final-cost acceptance in #3431 remains separate.

## Existing behavior and seam

| Source at inspected revision | Observed behavior | Boundary |
| --- | --- | --- |
| [interactive-key-handlers.ts](https://github.com/open-gsd/gsd-pi/blob/42267bbbbdb0f6162a41a0461f451b94f396a0ef/packages/gsd-agent-modes/src/modes/interactive/interactive-key-handlers.ts) | The editor's `expandTools` action changes the shared expanded state via `setToolsExpanded`, visiting expandable chat children. Editor Escape has existing interruption/clear/double-Escape behavior. | Expanding output does not establish card focus or child selection. |
| [chat-controller.ts](https://github.com/open-gsd/gsd-pi/blob/42267bbbbdb0f6162a41a0461f451b94f396a0ef/packages/gsd-agent-modes/src/modes/interactive/controllers/chat-controller.ts) | Tool callbacks use `toolCallId`; pending components may be retained after completion for transcript rebuild. The pending map is cleared at lifecycle boundaries. | A renderer object or pending-map membership is not a permanent/live identity. |
| [tool-execution.ts](https://github.com/open-gsd/gsd-pi/blob/42267bbbbdb0f6162a41a0461f451b94f396a0ef/packages/gsd-agent-modes/src/modes/interactive/components/tool-execution.ts) and [subagent/index.ts](https://github.com/open-gsd/gsd-pi/blob/42267bbbbdb0f6162a41a0461f451b94f396a0ef/src/resources/extensions/subagent/index.ts) | Existing tool components render expanded/collapsed output. Parallel subagent detail renders all children when expanded. | Neither source establishes a per-child transcript-navigation contract. |
| [tui.ts](https://github.com/open-gsd/gsd-pi/blob/42267bbbbdb0f6162a41a0461f451b94f396a0ef/packages/pi-tui/src/tui.ts) | TUI owns focused component, overlay focus restoration, visibility and input routing. Input listeners can consume keys before component dispatch; ultimately the focused component receives input including Ctrl+C. | An extension-wide listener must not steal editor or modal keys. Ctrl+C is not automatically forwarded to the editor from another component. |

## Recommended interaction

Use one **explicit, opt-in transcript-focus action**, bound through the existing configurable keybinding mechanism. The binding itself requires approval: do not claim a new default key is available or repurpose Ctrl+O. Show the approved key in the existing hint UI. When disabled or no eligible card exists, the normal editor remains active. An older non-subagent card is never selected.

| Key / event | Editor focused | Transcript card focused |
| --- | --- | --- |
| Approved focus action | Locate nearest eligible card at the current viewport; focus and expose its child selector | Release card, restore editor |
| Up / Down | Existing editor operation | Move to previous / next eligible visible or scroll-reachable card; clamp ends |
| Left / Right | Existing cursor movement | Select previous / next observed child in the focused card; clamp ends |
| PageUp / PageDown | Existing handler | Scroll **selected child** by a bounded page, clamp to rendered rows |
| Ctrl+O (or configured expandTools) | Existing whole-transcript expansion | Existing expansion action via host; revalidate selected card afterward; no child selection implied |
| Escape | Existing abort/clear/double-Escape logic | Exit focus only; consume that one key, without forwarding it to editor cancellation |
| Ctrl+C / other host cancellation or quit bindings | Existing host behavior | Preserve the verified existing host cancellation/quit route through explicit arbitration, never invent a stop action; if this cannot be preserved, do not enable focus mode |
| Enter, paste, typing, other editor input | Existing editing/submit behavior | Release focus and route the input once to the editor through its existing handler when the current host permits it; modal input remains modal-owned |
| Question/approval overlay appears or existing editor is replaced | Existing host decides focus | Release focus immediately. The current authorized overlay or editor owns input; closing an old card must not refocus over it. |

The focused card presents a visible text label, e.g. `Child 2 of 4 · researcher · running`, and the selected observed activity, with a bounded scroll window. Status words remain visible without color. The compact view at narrow widths may omit secondary metadata but must keep child identity, lifecycle meaning, position, and an exit hint. The inspector is not a second source of spend, lifecycle or approval state.

## Ownership and routing contract

The native interactive host owns the temporary focus lease; the subagent extension remains the source of child contents. Require an exact current host/session identity, a host-owned view generation, a uniquely matched transcript invocation and a stable observed child identity. These are **proposed inputs**, not fields assumed to exist. Invocation-to-card and invocation-to-child binding must be demonstrated at the actual host boundary. If the existing renderer cannot provide that, stop at an agreed seam; do not infer identity from cwd, title, display names, a screen coordinate, a component object or an ambiguous repeated agent name.

A rebuild may restore the same selection only if the host can prove the same current binding and the card still exists. Otherwise invalidate the lease and return focus only when the old card was the current focus owner. Appending output, rendering, resize, completion and late callbacks never acquire focus. When a higher-priority question or extension dialog takes focus, discard the lease instead of implicitly resuming it after the dialog.

```mermaid
stateDiagram-v2
    [*] --> Editor
    Editor --> Card: Explicit focus action and valid binding
    Card --> Card: Select or scroll under valid lease
    Card --> Editor: Escape or explicit release
    Card --> Editor: Owner changed or card missing
    Card --> Modal: Existing question or dialog takes focus
    Modal --> Editor: Host closes dialog
    Card --> Card: Rebuild proves same binding
    Editor --> Modal: Existing host dialog
```

The diagram is a proposed UI ownership model; it does not prescribe a new core state engine. A future implementation should reuse the existing focused-component routing and the smallest extension-to-host presentation seam necessary. No global interception, new RPC command, persistent transcript index or worktree mutation.

## Alternatives and decision request

| Option | Value | Tradeoff |
| --- | --- | --- |
| A. Explicit current-card focus (recommended) | Direct contextual inspection without leaving the transcript | Requires acceptance of keyboard arbitration and stable card identity; investigate existing presentation seams first |
| B. Command-opened inspector (#3550) | Smaller extension-only surface; explicit access and bounded current-session data | Not direct transcript navigation; can remain a standalone option |
| C. Whole-batch expansion (current behavior) | No new keyboard contract | User cannot select a single child from a crowded parallel run |

Before code, maintainers can decide: preferred entry key and discoverability, host/editor arbitration including cancellation, and whether an extension-supported focus seam exists. If core/architecture changes are necessary, follow [CONTRIBUTING.md](https://github.com/open-gsd/gsd-pi/blob/42267bbbbdb0f6162a41a0461f451b94f396a0ef/CONTRIBUTING.md#before-you-start) and obtain explicit RFC approval before implementation. This design document is not an ADR or approval receipt.

## Verification matrix (proposed, not executed)

| ID | Fixture / action | Required observation |
| --- | --- | --- |
| TF-01 | Normal editor, populated draft; no focus action | Existing editing, paste, arrows, PageUp/Down, expand and cancellation semantics unchanged |
| TF-02 | Enter focus on eligible card; two children share a display name | Select by distinct verified identity; no guessed or cross-run binding |
| TF-03 | Move between two cards; choose child 2; scroll PageUp/Down | Only selected child scrolls, bounded rows and no end wrap; whole-batch expansion still works |
| TF-04 | Escape from card focus, then Escape in editor | First returns focus without cancellation; second uses unchanged existing editor semantics |
| TF-05 | Existing question arrives while card active; later card closes | Question retains focus; no swallowed key or stuck editor; closing old card cannot recapture focus |
| TF-06 | Rebuild, live update, completed child, duplicate callback | Same exact proven card preserves valid selection; no event acquires focus; unknown/replaced identity releases it |
| TF-07 | Session/tree/host generation switch, then late old update | No old child output, no old focus restoration and no stale actions |
| TF-08 | Resize at 40, 80 and 120 columns, 5/10/24 rows; color disabled | Visible identity/status/exit hint, bounded content, no clipping or embedded untrusted control sequences |
| TF-09 | Non-native/unsupported host, unknown owner, no eligible card | No focus grab or filesystem scan; current rendering and #3550 command fallback (if available) remain independent |
| TF-10 | Invoke existing cancellation/quit binding while card owns focus | Host receives the same authorized action exactly once; no new stop/approval route, no hidden child process action |
| TF-11 | Child details contain a completed report, raw tool diagnostics and unknown status | Labels reflect existing data without reclassifying outcome, inventing liveness/spend or rendering raw control sequences |
| TF-12 | Focus, type/paste or submit, then repeat; target gets replaced asynchronously | Input is delivered once through existing editor rules, with no double submit, draft loss or focus steal |

Future deterministic fixtures should exercise the actual registered host input/component path, not source-text matches. Begin with the existing interactive-keybinding/lifecycle and chat-controller tests, renderer-live-detail and actual overlay focus fixtures; add causal failing cases and isolated no-model PTY coverage. Include actual editor/terminal versions, key map, dimensions, source SHA and redacted observations for attended native acceptance. A synthetic pass does not prove a physical interaction or cmux process-drain.

**No tests, native sessions, provider calls, source code, permission or lifecycle changes are claimed by this document.**
