import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { visibleWidth } from "@gsd/pi-tui";
import { registerExecTools } from "../bootstrap/exec-tools.ts";
import { handleLogs } from "../commands-logs.ts";
import { withCommandCwd } from "../commands/context.ts";

test("explicit native Open uses only the live owner's immutable captured preview, never stored paths", async t => {
  const cwd = mkdtempSync(join(tmpdir(), "gsd-local-preview-own-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  mkdirSync(join(cwd, ".gsd"), { recursive: true });
  const hooks = new Map<string, (...args: any[]) => any>();
  const tools = new Map<string, any>();
  registerExecTools({ on: (name: string, handler: (...args: any[]) => any) => hooks.set(name, handler), registerTool: (tool: any) => tools.set(tool.name, tool) } as any);
  let owner = "owner-a";
  const rendered: string[] = [];
  const notices: string[] = [];
  let openings = 0;
  const ctx = { cwd, isLocalInteractiveDesktop: true, hasUI: true, sessionManager: { getSessionId: () => owner }, ui: {
    notify: (text: string) => notices.push(text),
    custom: async (factory: any) => {
      openings++;
      let closed = false;
      const component = factory({ requestRender() {} }, {}, {}, () => { closed = true; });
      for (const width of [1, 20, 40, 120]) {
        const rows: string[] = component.render(width);
        assert.ok(rows.every(row => visibleWidth(row) <= width));
        rendered.push(rows.join("\n"));
      }
      component.handleInput("q");
      assert.equal(closed, true);
    },
  } } as any;
  await hooks.get("session_start")?.({}, ctx);
  const redactionSample = ["synthetic", "private", "fixture"].join("-");
  const result = await tools.get("gsd_exec").execute("own-tool", { runtime: "node", script: `process.stdout.write("OWNED_CAPTURE_ONLY\\n\\x1b]8;;https://invalid.local\\x07INERT\\x1b]8;;\\x07\\n" + ${JSON.stringify('token="' + redactionSample + '"')}); process.stderr.write("OWNED_DIAGNOSTIC")` }, new AbortController().signal, undefined, ctx);
  const id = result.details?.id;
  assert.ok(id); assert.equal(result.isError, false);
  assert.equal(openings, 0, "producer does not auto-open");
  writeFileSync(result.details.stdout_path, "UNTRUSTED_REPLACEMENT_NOT_CAPTURED");
  const open = (key: string, stream: string, context = ctx) => withCommandCwd(cwd, () => handleLogs(`exec ${key} open ${stream}`, context));
  await open(id, "stdout");
  assert.equal(openings, 1, "live producer issued a native Open action");
  assert.ok(rendered.join("\n").includes("OWNED_CAPTURE_ONLY"));
  assert.ok(!rendered.join("\n").includes("UNTRUSTED_REPLACEMENT_NOT_CAPTURED"));
  assert.ok(!rendered.join("\n").includes("\x1b]8"));
  assert.ok(!rendered.join("\n").includes(redactionSample));
  assert.match(rendered.join("\n"), /«redacted»/);
  assert.ok(!notices.join("\n").includes("OWNED_CAPTURE_ONLY"), "notices/context must not carry preview content");
  await open(id, "stderr");
  assert.equal(openings, 2);
  assert.ok(rendered.join("\n").includes("OWNED_DIAGNOSTIC"));
  const invented = randomUUID();
  const fakeMeta = join(cwd, ".gsd", "exec", `${invented}.meta.json`);
  writeFileSync(fakeMeta, JSON.stringify({ id: invented, runtime: "bash", stdout_path: result.details.stdout_path }));
  await open(invented, "stdout");
  await open("1", "stdout");
  await open(id, "stdout", { ...ctx, isLocalInteractiveDesktop: false });
  owner = "owner-b";
  await open(id, "stdout");
  owner = "owner-a";
  await hooks.get("session_start")?.({}, ctx);
  await open(id, "stdout");
  await hooks.get("session_shutdown")?.({}, ctx);
  assert.equal(openings, 2, "historical, forged, numeric selector, RPC, stale and re-entered owner cannot Open");
});

test("preview capability is bounded, generation-scoped, expires, and cannot be replaced", async t => {
  const { beginLocalExecPreview, resetLocalExecPreviews, hasLocalExecPreview, showLocalExecPreview } = await import("../exec-local-preview.ts");
  let now = 1000;
  t.mock.method(Date, "now", () => now);
  let owner = "owner-a";
  const text: string[] = [];
  const cwd = "/owned-fixture";
  const ctx = { cwd, isLocalInteractiveDesktop: true, hasUI: true, sessionManager: { getSessionId: () => owner }, ui: { custom: async (factory: any) => {
    const c = factory({ requestRender() {} }, {}, {}, () => {});
    text.push(c.render(120).join("\n"));
  } } } as any;
  resetLocalExecPreviews(ctx);
  const fresh = () => randomUUID();
  const issue = (id: string, value: string) => {
    const grant = beginLocalExecPreview(ctx, cwd)!;
    grant.capture({ id, stdout: { text: value, truncated: false }, stderr: { text: "", truncated: false } });
    grant.commit({ id, operation: "gsd_exec" });
  };
  const id = fresh();
  issue(id, "first" + "x".repeat(70 * 1024));
  issue(id, "replacement");
  assert.equal(await showLocalExecPreview(ctx, cwd, id, "stdout"), true);
  assert.match(text.join("\n"), /Bounded preview \(truncated\)/);
  assert.match(text.join("\n"), /first/);
  assert.doesNotMatch(text.join("\n"), /replacement/);
  assert.equal(hasLocalExecPreview(ctx, "/wrong-workspace", id), false);
  const failing = fresh();
  const failed = beginLocalExecPreview(ctx, cwd)!;
  failed.capture({ id: failing, stdout: { text: "must not be shown", truncated: false }, stderr: { text: "", truncated: false } });
  failed.commit({ id: failing, operation: "gsd_exec", run_not_recorded: "could not record" });
  assert.equal(hasLocalExecPreview(ctx, cwd, failing), false);
  const delayed = fresh();
  const inFlight = beginLocalExecPreview(ctx, cwd)!;
  resetLocalExecPreviews(ctx); // same ID, new generation
  inFlight.capture({ id: delayed, stdout: { text: "stale", truncated: false }, stderr: { text: "", truncated: false } });
  inFlight.commit({ id: delayed, operation: "gsd_exec" });
  assert.equal(hasLocalExecPreview(ctx, cwd, delayed), false);
  const oldest = fresh();
  issue(oldest, "oldest");
  for (let i=0;i<16;i++) issue(fresh(), "bounded FIFO");
  assert.equal(hasLocalExecPreview(ctx,cwd,oldest),false);
  const expires = fresh();
  issue(expires, "expiry");
  now += 10 * 60 * 1000;
  assert.equal(hasLocalExecPreview(ctx,cwd,expires),false);
  owner = "owner-b";
  assert.equal(beginLocalExecPreview(ctx,cwd),undefined);
});

test("open inline preview closes immediately on lifecycle reset, eviction and expiry without new input", async t => {
  const { beginLocalExecPreview, resetLocalExecPreviews, showLocalExecPreview } = await import("../exec-local-preview.ts");
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1000 });
  const cwd = "/owned-preview-lifecycle";
  let visible = false;
  let closed = 0;
  const ctx = { cwd, isLocalInteractiveDesktop: true, hasUI: true, sessionManager: { getSessionId: () => "owner-a" }, ui: { custom: (factory: any, options: any) => new Promise<void>(resolve => {
    assert.deepEqual(options, { overlay: false }, "must use inline editor, not another overlay's stack");
    const component = factory({ requestRender() {} }, {}, {}, () => { visible = false; closed++; resolve(); });
    visible = true;
    assert.match(component.render(120).join("\n"), /OWNED_INLINE_CAPTURE/);
  }) } } as any;
  resetLocalExecPreviews(ctx);
  const issue = () => {
    const id = randomUUID();
    const grant = beginLocalExecPreview(ctx,cwd)!;
    grant.capture({ id, stdout: { text: "OWNED_INLINE_CAPTURE", truncated: false }, stderr: { text: "", truncated: false } });
    grant.commit({ id, operation: "gsd_exec" });
    return id;
  };
  let view = showLocalExecPreview(ctx,cwd,issue(),"stdout");
  assert.equal(visible,true);
  resetLocalExecPreviews(ctx);
  assert.equal(visible,false,"lifecycle reset actively dismisses the focused component");
  assert.equal(await view,true);
  view = showLocalExecPreview(ctx,cwd,issue(),"stdout");
  for(let i=0;i<16;i++) issue();
  assert.equal(visible,false,"eviction actively dismisses the focused component");
  assert.equal(await view,true);
  view = showLocalExecPreview(ctx,cwd,issue(),"stdout");
  t.mock.timers.tick(10*60*1000);
  assert.equal(visible,false,"expiry actively dismisses the focused component without a keystroke");
  assert.equal(await view,true);
  assert.equal(closed,3);
});

test('receiver independently bounds UTF-8 at complete characters, including surrogate pairs', async () => {
  const { beginLocalExecPreview, resetLocalExecPreviews, showLocalExecPreview } = await import('../exec-local-preview.ts');
  const cap=64*1024;
  const cwd='/owned-preview-utf8';
  let body: string | undefined;
  let hint: string | undefined;
  const ctx={cwd,isLocalInteractiveDesktop:true,hasUI:true,sessionManager:{getSessionId:()=> 'owner-a'},ui:{custom:async(factory:any)=>{
    const component=factory({requestRender(){}},{},{},()=>{});
    const rows=component.render(cap+8);
    hint=rows[1]; body=rows[2];
    component.handleInput('q');
  }}} as any;
  resetLocalExecPreviews(ctx);
  for(const [prefix,symbol] of [[cap-1,'€'],[cap-1,'é'],[cap-1,'🧪'],[cap-3,'🧪']] as const){
    const id=randomUUID();
    const grant=beginLocalExecPreview(ctx,cwd)!;
    const fitting='b'.repeat(cap-Buffer.byteLength(symbol))+symbol;
    grant.capture({id,stdout:{text:'a'.repeat(prefix)+symbol,truncated:false},stderr:{text:fitting,truncated:false}});
    grant.commit({id,operation:'gsd_exec'});
    assert.equal(await showLocalExecPreview(ctx,cwd,id,'stdout'),true);
    assert.equal(Buffer.byteLength(body!),prefix);
    assert.ok(body==='a'.repeat(prefix),'receiver must keep only complete code points');
    assert.match(hint!,/truncated/);
    assert.equal(await showLocalExecPreview(ctx,cwd,id,'stderr'),true);
    assert.equal(Buffer.byteLength(body!),cap);
    assert.ok(body===fitting,'receiver must preserve complete fitting code points');
    assert.doesNotMatch(hint!,/truncated/);
  }
});
