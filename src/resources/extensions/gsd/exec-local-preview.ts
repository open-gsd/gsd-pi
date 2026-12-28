// Native-only, ephemeral previews of producer-captured, redacted pipe output.
// This module never opens a file or accepts a path as a read capability.
import type { ExtensionContext, ExtensionCommandContext } from "@gsd/pi-coding-agent";
import { matchesKey, truncateToWidth, wrapTextWithAnsi } from "@gsd/pi-tui";
import { resolve } from "node:path";
import type { ExecLocalCapturedOutput } from "./exec-sandbox.js";
import { sanitizeExecDisplayText } from "./tools/exec-tool-renderer.js";

type OwnerCtx = Pick<ExtensionContext, "isLocalInteractiveDesktop" | "hasUI" | "sessionManager" | "cwd" | "ui">;
type Stream = "stdout" | "stderr";
const MAX_RUNS = 16;
const TTL_MS = 10 * 60 * 1000;
const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
interface Preview { captured: ExecLocalCapturedOutput; expiresAt: number }
interface Owner { id: string; cwd: string; previews: Map<string, Preview>; viewing: boolean; dismiss?: () => void }
const owners = new WeakMap<object, Owner>();

function local(ctx: OwnerCtx): boolean {
  return ctx.isLocalInteractiveDesktop === true && ctx.hasUI === true && typeof ctx.ui?.custom === "function";
}

/** Lifecycle generation: re-entering the same session ID never revives older captures. */
export function resetLocalExecPreviews(ctx: OwnerCtx, enabled = true): void {
  try {
    if (!ctx.sessionManager) return;
    const previous = owners.get(ctx.sessionManager);
    owners.delete(ctx.sessionManager);
    previous?.dismiss?.();
    if (!enabled || !local(ctx)) return;
    owners.set(ctx.sessionManager, { id: ctx.sessionManager.getSessionId(), cwd: resolve(ctx.cwd), previews: new Map(), viewing: false });
  } catch { /* an inactive host cannot issue preview capabilities */ }
}

function currentOwner(ctx: OwnerCtx, cwd: string): Owner | undefined {
  try {
    if (!local(ctx) || !ctx.sessionManager || typeof ctx.cwd !== "string") return;
    const owner = owners.get(ctx.sessionManager);
    return owner && owner.id === ctx.sessionManager.getSessionId() && owner.cwd === resolve(ctx.cwd) && owner.cwd === resolve(cwd) ? owner : undefined;
  } catch { return undefined; }
}

/** Begin before awaiting the executor; captured bytes never enter ToolExecutionResult. */
export function beginLocalExecPreview(ctx: OwnerCtx, cwd: string) {
  const owner = currentOwner(ctx, cwd);
  if (!owner) return;
  let captured: ExecLocalCapturedOutput | undefined;
  return {
    capture(value: ExecLocalCapturedOutput) {
      // A single trusted capture per invocation. Reapply the size bound at the
      // receiving boundary and copy scalars so there is no mutable issuer alias.
      if (captured) return;
      const bounded = (stream: ExecLocalCapturedOutput[Stream]) => {
        const max = 64 * 1024;
        const bytes = Buffer.from(stream.text.slice(0, max), "utf8");
        return { text: bytes.subarray(0, max).toString("utf8"), truncated: stream.truncated || stream.text.length > max || bytes.length > max };
      };
      captured = { id: value.id, stdout: bounded(value.stdout), stderr: bounded(value.stderr) };
    },
    commit(details: Record<string, unknown> | undefined) {
      if (!captured || details?.id !== captured.id || !RUN_ID.test(captured.id)
        || (details.operation !== "gsd_exec" && details.operation !== "gsd_uat_exec")
        || details.run_not_recorded !== undefined || details.force_resolved === true
        || currentOwner(ctx, cwd) !== owner) return;
      if (owner.previews.has(captured.id)) return; // never replace an issued identity
      const now = Date.now();
      for (const [id, value] of owner.previews) if (now >= value.expiresAt) owner.previews.delete(id);
      while (owner.previews.size >= MAX_RUNS) owner.previews.delete(owner.previews.keys().next().value!);
      owner.previews.set(captured.id, { captured, expiresAt: now + TTL_MS });
      owner.dismiss?.();
    },
  };
}

function lookup(ctx: OwnerCtx, cwd: string, id: string): { owner: Owner; preview: Preview } | undefined {
  if (!RUN_ID.test(id)) return;
  const owner = currentOwner(ctx, cwd);
  const preview = owner?.previews.get(id);
  if (!owner || !preview) return;
  if (Date.now() >= preview.expiresAt) { owner.previews.delete(id); return; }
  return { owner, preview };
}

export function hasLocalExecPreview(ctx: OwnerCtx, cwd: string, id: string): boolean {
  return lookup(ctx, cwd, id) !== undefined;
}

/** Explicit command -> native focused inline editor component only. No path, external app, clipboard, or model content. */
export async function showLocalExecPreview(ctx: ExtensionCommandContext, cwd: string, id: string, stream: Stream): Promise<boolean> {
  const binding = lookup(ctx, cwd, id);
  if (!binding || binding.owner.viewing) return false;
  const { owner, preview } = binding;
  owner.viewing = true;
  let displayed = false;
  let expire: ReturnType<typeof setTimeout> | undefined;
  let stop: (() => void) | undefined;
  const current = () => lookup(ctx, cwd, id)?.preview === preview;
  try {
    await ctx.ui.custom<void>((tui, _theme, _keys, done) => {
      if (!current()) { done(); return { render: () => [], invalidate() {} }; }
      displayed = true;
      let closed = false;
      stop = () => {
        if (closed) return;
        closed = true;
        if (expire) clearTimeout(expire);
        done();
      };
      owner.dismiss = () => { if (!current()) stop?.(); };
      expire = setTimeout(stop, Math.max(0, preview.expiresAt - Date.now()));
      expire.unref?.();
      const capture = preview.captured[stream];
      const text = sanitizeExecDisplayText(capture.text).replace(/\t/g, "    ");
      let scroll = 0;
      let maxScroll = 0;
      let visible = 1;
      let lastWidth = 0;
      let lines: string[] = [];
      return {
        render(width) {
          const limit = Math.max(1, width);
          const clipped = (message: string) => truncateToWidth(message, limit);
          if (closed || !current()) return [clipped("Preview unavailable for this owner. Press q/Esc.")];
          if (lastWidth !== limit) {
            lines = (text || "(empty output)").split("\n").flatMap(line => wrapTextWithAnsi(line, limit));
            lastWidth = limit;
          }
          visible = Math.max(1, Math.min(20, (process.stdout.rows || 24) - 6));
          maxScroll = Math.max(0, lines.length - visible);
          scroll = Math.min(scroll, maxScroll);
          return [clipped(`Captured ${stream} · ${id}`), clipped(capture.truncated ? "Bounded preview (truncated); Copy for full original path." : "Captured preview; not a new disk read."),
            ...lines.slice(scroll, scroll + visible).map(clipped), clipped(`↑↓ / PgUp PgDn scroll · q/Esc close (${scroll + 1}/${Math.max(1, lines.length)})`)];
        },
        invalidate() { lastWidth = 0; },
        handleInput(data: string) {
          if (closed || !current() || data === "q" || matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) { stop?.(); return; }
          let delta = 0;
          if (matchesKey(data, "up")) delta = -1;
          else if (matchesKey(data, "down")) delta = 1;
          else if (matchesKey(data, "pageUp")) delta = -visible;
          else if (matchesKey(data, "pageDown")) delta = visible;
          if (delta) { scroll = Math.max(0, Math.min(maxScroll, scroll + delta)); tui.requestRender(); }
        },
      };
    }, { overlay: false });
    return displayed;
  } catch { return false; } finally {
    if (expire) clearTimeout(expire);
    owner.dismiss = undefined;
    owner.viewing = false;
  }
}
