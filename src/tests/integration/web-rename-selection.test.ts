import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import test, { after, before, type TestContext } from "node:test";
import { build } from "esbuild";
import { chromium, type Browser, type Page } from "playwright";

const repoRoot = resolve(import.meta.dirname, "../../..");
const web = join(repoRoot, "web");
const bridge = await import("../../web/bridge-service.ts");
const onboarding = await import("../../web/onboarding-service.ts");
const browserRoute = await import("../../../web/app/api/session/browser/route.ts");
const manageRoute = await import("../../../web/app/api/session/manage/route.ts");
let browser: Browser;
let script: string;

before(async () => {
  const { outputFiles } = await build({
    stdin: {
      contents: `
        import { createRoot } from "react-dom/client";
        import { CommandSurface } from "@/components/gsd/command-surface";
        import { DevOverridesProvider } from "@/lib/dev-overrides";
        import { GSDWorkspaceProvider, GSDWorkspaceStore } from "@/lib/gsd-workspace-store";
        window.newStore = () => new GSDWorkspaceStore();
        window.showRename = () => {
          const store = new GSDWorkspaceStore();
          createRoot(document.body.appendChild(document.createElement("main")))
            .render(<GSDWorkspaceProvider store={store}><DevOverridesProvider><CommandSurface /></DevOverridesProvider></GSDWorkspaceProvider>);
          store.openCommandSurface("name");
        };
        // No animation frame of the page runs between holdFrames() and releaseFrames().
        window.holdFrames = () => {
          const { requestAnimationFrame, cancelAnimationFrame } = window;
          const held = new Map();
          let lastId = 0;
          window.requestAnimationFrame = (run) => { held.set(--lastId, run); return lastId; };
          window.cancelAnimationFrame = (id) => { if (!held.delete(id)) cancelAnimationFrame(id); };
          window.releaseFrames = () => {
            Object.assign(window, { requestAnimationFrame, cancelAnimationFrame });
            for (const run of held.values()) run(performance.now());
          };
        };`,
      loader: "tsx",
      resolveDir: web,
    },
    bundle: true, write: false, jsx: "automatic", tsconfig: join(web, "tsconfig.json"), define: { "process.env": "{}" },
  });
  script = outputFiles[0].text;
  browser = await chromium.launch();
});
after(() => browser?.close());

/** Session process stand-in: reports one active session and accepts no other command. */
function spawnSessionProcess(activePath: string) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    exitCode: null as number | null,
    kill(signal: NodeJS.Signals = "SIGTERM") {
      child.exitCode ??= 0;
      queueMicrotask(() => child.emit("exit", child.exitCode, signal));
      return true;
    },
  });
  let buffer = "";
  child.stdin.on("data", (chunk) => {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop() ?? "";
    for (const line of lines) {
      const { id, type } = JSON.parse(line);
      const response = type === "get_state"
        ? { success: true, data: { sessionId: "active", sessionFile: activePath, messageCount: 0 } }
        : { success: false, error: `unexpected command: ${type}` };
      child.stdout.write(`${JSON.stringify({ id, type: "response", command: type, ...response })}\n`);
    }
  });
  return child as any;
}

/** Real session files, read and renamed by the real routes. Sessions "a" and "b" are not active. */
function makeSessions(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "gsd-web-rename-selection-")));
  t.after(async () => {
    await bridge.resetBridgeServiceForTests();
    onboarding.resetOnboardingServiceForTests();
    rmSync(root, { recursive: true, force: true });
  });
  const projectCwd = join(root, "project");
  const sessionsDir = join(root, "sessions");
  mkdirSync(projectCwd);
  mkdirSync(sessionsDir);
  const session = (id: string, name: string) => {
    const path = join(sessionsDir, `${id}.jsonl`);
    const timestamp = "2026-03-14T18:00:00.000Z";
    writeFileSync(path, [
      { type: "session", version: 3, id, timestamp, cwd: projectCwd },
      { type: "session_info", id: `${id}-info`, parentId: null, timestamp, name },
      { type: "message", id: `${id}-user`, parentId: `${id}-info`, timestamp, message: { role: "user", content: `Question ${id}`, timestamp: Date.parse(timestamp) } },
    ].map((entry) => `${JSON.stringify(entry)}\n`).join(""));
    return path;
  };
  const paths = { active: session("active", "Current"), a: session("a", "Alpha"), b: session("b", "Bravo") };
  const original = Object.entries(paths).map(([id, path]) => [id, path, readFileSync(path, "utf8")] as const);
  const startServer = () => bridge.configureBridgeServiceForTests({
    env: {
      ...process.env,
      GSD_WEB_PROJECT_CWD: projectCwd,
      GSD_WEB_PROJECT_SESSIONS_DIR: sessionsDir,
      GSD_WEB_PACKAGE_ROOT: repoRoot,
    },
    spawn: () => spawnSessionProcess(paths.active),
  });
  startServer();
  return {
    paths,
    /** Names written after the start, per session. Everything else in the files must be as it was. */
    addedNames: () => Object.fromEntries(original.map(([id, path, before]) => {
      const now = readFileSync(path, "utf8");
      assert.ok(now.startsWith(before), `${id} lost content`);
      return [id, now.slice(before.length).split("\n").filter(Boolean).map((line) => JSON.parse(line).name)];
    })),
    async restartServer() {
      await bridge.resetBridgeServiceForTests();
      startServer();
    },
  };
}

async function openPage(t: TestContext): Promise<Page> {
  const page = await browser.newPage();
  t.after(() => page.close());
  page.setDefaultTimeout(20_000);
  await page.route("**/*", async (route) => {
    const request = route.request();
    const { pathname } = new URL(request.url());
    if (pathname === "/") return route.fulfill({ contentType: "text/html", body: '<!doctype html><meta charset="utf-8"><body><script src="/page.js"></script>' });
    if (pathname === "/page.js") return route.fulfill({ contentType: "text/javascript", body: script });
    const handler = { "/api/session/browser": browserRoute.GET, "/api/session/manage": manageRoute.POST }[pathname];
    if (!handler) return route.fulfill({ status: 404, json: {} });
    const response = await handler(new Request(request.url(), { method: request.method(), body: request.postData() }));
    return route.fulfill({ status: response.status, contentType: "application/json", body: await response.text() });
  });
  await page.goto("http://localhost/");
  return page;
}

const row = (page: Page, id: string) => page.getByTestId(`command-surface-session-browser-item-${id}`);
const nameField = (page: Page) => page.getByTestId("command-surface-rename-input");
const checked = (page: Page, id: string) => row(page, id).locator("svg.lucide-check");

async function openRename(t: TestContext): Promise<Page> {
  const page = await openPage(t);
  await page.evaluate(() => (window as any).showRename());
  await row(page, "b").waitFor();
  return page;
}

async function shownNames(page: Page) {
  const name = (id: string) => row(page, id).locator("span").first().innerText();
  return { active: await name("active"), a: await name("a"), b: await name("b") };
}

const press = (page: Page) => page.getByTestId("command-surface-apply-rename").click();

async function typeWithFramesHeld(page: Page) {
  await nameField(page).click();
  await page.keyboard.type(" two");
  await page.evaluate(() => (window as any).releaseFrames());
  await press(page);
}

const ways: Record<string, (page: Page) => Promise<void>> = {
  "at normal speed": async (page) => {
    await row(page, "b").click();
    await checked(page, "b").waitFor();
    await nameField(page).click();
    for (const [index, letter] of [..." two"].entries()) {
      await page.keyboard.type(letter);
      await page.waitForFunction(
        (value) => document.querySelector<HTMLInputElement>('[data-testid="command-surface-rename-input"]')!.value === value,
        "Bravo two".slice(0, 6 + index),
      );
    }
    await press(page);
  },
  "faster than the page redraws": async (page) => {
    await row(page, "b").click();
    await checked(page, "b").waitFor();
    await page.evaluate(() => (window as any).holdFrames());
    await typeWithFramesHeld(page);
  },
  "before the choice is redrawn": async (page) => {
    await page.evaluate(() => (window as any).holdFrames());
    await row(page, "b").click();
    await typeWithFramesHeld(page);
  },
  // No frame can run inside one task. "await null" lets React finish each event, as it does for real input.
  "and pressing Rename in the same task": (page) => page.evaluate(async () => {
    const find = <T extends HTMLElement>(id: string) => document.querySelector<T>(`[data-testid="command-surface-${id}"]`)!;
    find("session-browser-item-b").click();
    await null;
    const field = find<HTMLInputElement>("rename-input");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "Bravo two");
    field.dispatchEvent(new InputEvent("input", { bubbles: true }));
    await null;
    find("apply-rename").click();
  }),
};

for (const [when, chooseBAndRename] of Object.entries(ways)) {
  test(`typing a new name ${when} renames the chosen session`, async (t) => {
    const sessions = makeSessions(t);
    const page = await openRename(t);
    await row(page, "a").click();
    await checked(page, "a").waitFor();
    const sent: unknown[] = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/api/session/manage")) sent.push(request.postDataJSON());
    });

    await chooseBAndRename(page);
    await page.getByTestId("command-surface-result").filter({ hasText: "Session name set" }).waitFor();

    const names = { active: "Current", a: "Alpha", b: "Bravo two" };
    assert.deepEqual(
      {
        sent,
        shown: await shownNames(page),
        field: await nameField(page).inputValue(),
        bChecked: await checked(page, "b").count(),
        addedToDisk: sessions.addedNames(),
      },
      {
        sent: [{ action: "rename", sessionPath: sessions.paths.b, name: "Bravo two" }],
        shown: names,
        field: "Bravo two",
        bChecked: 1,
        addedToDisk: { active: [], a: [], b: ["Bravo two"] },
      },
    );

    await page.close();
    await sessions.restartServer();
    assert.deepEqual(await shownNames(await openRename(t)), names);
    assert.deepEqual(sessions.addedNames(), { active: [], a: [], b: ["Bravo two"] });
  });
}

test("a choice redraws once at once and other changes still wait for the next frame", async (t) => {
  const page = await openPage(t);
  const redraws = await page.evaluate(() => {
    const { newStore, holdFrames } = window as any;
    const store = newStore();
    const targets: unknown[] = [];
    const counts: number[] = [];
    store.subscribe(() => targets.push(store.getSnapshot().commandSurface.selectedTarget?.sessionPath));
    holdFrames();
    store.clearTerminalLines();
    store.clearTerminalLines();
    counts.push(targets.length);
    store.selectCommandSurfaceTarget({ kind: "name", sessionPath: "b", name: "Bravo" });
    counts.push(targets.length);
    (window as any).releaseFrames();
    counts.push(targets.length);
    return { targets, counts };
  });

  assert.deepEqual(redraws, { targets: ["b"], counts: [0, 1, 1] });
});
