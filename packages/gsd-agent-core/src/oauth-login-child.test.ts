import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { pathToFileURL } from "node:url";

async function runChild(t: test.TestContext, broken: boolean) {
	const root = process.env.GSD_WEB_PACKAGE_ROOT ?? process.cwd();
	const dir = mkdtempSync(join(tmpdir(), "web-login-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const auth = join(dir, "auth.json");
	const preload = join(dir, "provider.mjs");
	writeFileSync(preload, `
		const privateValue = ["private", "test", "value"].join("-");
		globalThis.fetch = async url => {
			switch (new URL(url).pathname) {
				case "/login/device/code": return Response.json({
					device_code: privateValue, user_code: ["ABC", "123"].join("-"),
					verification_uri: "https://example.org/device", interval: 1, expires_in: 30,
				});
				case "/login/oauth/access_token":
					if (${broken}) return new Response(privateValue, { status: 503 });
					return Response.json({ access_token: privateValue });
				case "/copilot_internal/v2/token": return Response.json({ token: privateValue, expires_at: Date.now()/1000+3600 });
				case "/models": return Response.json({ data: [] });
				default: throw new Error("Unexpected request");
			}
		};
	`);
	const child = spawn(process.execPath, [
		["--", "import"].join(""), pathToFileURL(preload).href,
		join(root, "packages/gsd-agent-core/dist/oauth-login-child.js"), "github-copilot", auth,
	], { cwd: dir, windowsHide: true });
	t.after(() => { if (child.exitCode === null) child.kill(); });
	const closed = new Promise((resolve) => child.once("close", resolve));
	let diagnostics = "";
	child.stderr.on("data", (data) => { diagnostics += data; });
	const events = [];
	for await (const line of createInterface({ input: child.stdout })) {
		const event = JSON.parse(line);
		events.push(event);
		if (event.type === "prompt") {
			assert.equal(event.allowEmpty, true);
			child.stdin.write(JSON.stringify({ type: "answer", id: event.id, value: "" }) + "\n");
		}
	}
	const privateValue = ["private", "test", "value"].join("-");
	assert.ok(!(diagnostics + JSON.stringify(events)).includes(privateValue));
	assert.equal(await closed, 0);
	assert.ok(events.some((event) => event.type === "device_code" && event.userCode === ["ABC", "123"].join("-")));
	return { last: events.at(-1), auth, privateValue };
}

test("the packaged sign-in child saves Copilot credentials locally and only emits UI events", { timeout: 30000 }, async (t) => {
	const { last, auth, privateValue } = await runChild(t, false);
	assert.deepEqual(last, { type: "done", status: "ok" });
	assert.ok(JSON.parse(readFileSync(auth, "utf8"))["github-copilot"].access === privateValue);
});

test("the packaged sign-in child keeps a failed provider response off both output streams", { timeout: 30000 }, async (t) => {
	const { last } = await runChild(t, true);
	assert.deepEqual(last, { type: "error", kind: "network", message: "Could not reach github-copilot (HTTP 503)." });
});
