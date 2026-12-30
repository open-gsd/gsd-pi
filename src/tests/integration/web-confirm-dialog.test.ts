import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import test, { after, before, type TestContext } from "node:test";
import { build } from "esbuild";
import { chromium, type Browser } from "playwright";

const web = resolve(import.meta.dirname, "../../../web");
const message = "Delete these files?\n  a.txt\n  b.txt";
let browser: Browser;
let html: string;
let script: string;

before(async () => {
  const { outputFiles } = await build({
    stdin: {
      contents: `
        import { createRoot } from "react-dom/client";
        import { ChatPane } from "@/components/gsd/chat-mode";
        import { FocusedPanel } from "@/components/gsd/focused-panel";
        import { GSDWorkspaceProvider, GSDWorkspaceStore } from "@/lib/gsd-workspace-store";
        window.show = (place, request) => {
          const store = new GSDWorkspaceStore();
          const Place = place === "chat" ? ChatPane : FocusedPanel;
          createRoot(document.body.appendChild(document.createElement("main")))
            .render(<GSDWorkspaceProvider store={store}><Place /></GSDWorkspaceProvider>);
          store.handleEvent(request);
        };`,
      loader: "tsx",
      resolveDir: web,
    },
    bundle: true, write: false, jsx: "automatic", tsconfig: join(web, "tsconfig.json"), define: { "process.env": "{}" },
    // The logo needs the Next.js runtime.
    plugins: [{
      name: "no-next-image",
      setup(bundle) {
        bundle.onResolve({ filter: /^next\/image$/ }, ({ path }) => ({ path, namespace: "stub" }));
        bundle.onLoad({ filter: /.*/, namespace: "stub" }, () => ({ contents: "export default () => null" }));
      },
    }],
  });
  script = outputFiles[0].text;
  const requireWeb = createRequire(join(web, "package.json"));
  const styles = join(web, "app/globals.css");
  const tailwind = requireWeb("@tailwindcss/postcss")({ base: web });
  const { css } = await requireWeb("postcss")([tailwind]).process(readFileSync(styles, "utf8"), { from: styles });
  html = `<!doctype html><meta charset="utf-8"><style>${css}</style><body><script src="/page.js"></script>`;
  browser = await chromium.launch();
});
after(() => browser?.close());

async function openConfirm(t: TestContext, place: string) {
  const page = await browser.newPage();
  t.after(() => page.close());
  page.setDefaultTimeout(10_000);
  await page.route("**/*", (route) => {
    const { pathname } = new URL(route.request().url());
    if (pathname === "/") return route.fulfill({ contentType: "text/html", body: html });
    if (pathname === "/page.js") return route.fulfill({ contentType: "text/javascript", body: script });
    return route.fulfill({ status: 202, json: { ok: true } });
  });
  await page.goto("http://localhost/");
  const request = { type: "extension_ui_request", id: "ask-1", method: "confirm", title: "Clean up", message };
  await page.evaluate(([where, event]) => (window as any).show(where, event), [place, request] as const);
  return page;
}

for (const place of ["chat", "side panel"]) {
  for (const [button, answer] of [["Confirm", { confirmed: true }], ["Cancel", { cancelled: true }]] as const) {
    test(`${button} in the ${place} sends ${JSON.stringify(answer)}`, async (t) => {
      const page = await openConfirm(t, place);
      const [sent] = await Promise.all([
        page.waitForRequest("**/api/session/command"),
        page.getByRole("button", { name: button, exact: true }).click(),
      ]);
      assert.deepEqual(sent.postDataJSON(), { type: "extension_ui_response", id: "ask-1", ...answer });
    });
  }

  test(`the confirmation text in the ${place} keeps its line breaks`, async (t) => {
    const page = await openConfirm(t, place);
    assert.equal(await page.getByText("Delete these files?").innerText(), message);
  });
}
