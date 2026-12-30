/**
 * Protected local handoff for a returning ChatGPT authorization URL. The
 * URL can contain an ID-token hint. Never pass it in argv or relay it to a
 * web child. macOS uses the system default URL handler via AppleScript stdin.
 * No normal launcher fallback; platform acceptance is required before UI use.
 */
import { spawn, type ChildProcess } from "node:child_process";

const AUTH = "https://auth.openai.com/api/accounts/authorize";
type Launcher = (command: string, args: string[], options: { stdio: ["pipe", "ignore", "ignore"]; shell: false; cwd: string }) => ChildProcess;

export function createProtectedChatGPTBrowserHandoff(platform = process.platform, launch: Launcher = spawn) {
	return async (url: URL, signal: AbortSignal): Promise<void> => {
		signal.throwIfAborted();
		if (platform !== "darwin") throw new Error("Protected ChatGPT browser launcher unavailable on this platform");
		if (url.origin + url.pathname !== AUTH || url.username || url.password || url.hash) {
			throw new Error("Protected ChatGPT browser launcher rejected destination");
		}
		// URL serialization is ASCII URI form. Escape quotes/backslashes in
		// the AppleScript string; the entire sensitive script travels by stdin.
		const target = url.toString();
		if (/[^\x20-\x7e]/.test(target)) throw new Error("Protected ChatGPT browser launcher rejected URL");
		const script = "open location " + JSON.stringify(target) + "\n";
		await new Promise<void>((resolve, reject) => {
			let child: ChildProcess;
			try {
				child = launch("/usr/bin/osascript", ["-"], { stdio: ["pipe", "ignore", "ignore"], shell: false, cwd: "/" });
			} catch { reject(new Error("Protected ChatGPT browser launch failed")); return; }
			let settled = false;
			const deadline = setTimeout(() => { child.kill(); finish(false); }, 15_000);
			const abort = () => { child.kill(); finish(false); };
			function finish(ok: boolean) {
				if (settled) return;
				settled = true;
				clearTimeout(deadline);
				signal.removeEventListener("abort", abort);
				if (ok) resolve(); else reject(new Error("Protected ChatGPT browser launch failed"));
			}
			child.once("error", () => finish(false));
			child.once("exit", (code) => finish(code === 0));
			child.stdin?.once("error", () => finish(false));
			signal.addEventListener("abort", abort, { once: true });
			if (signal.aborted) { abort(); return; }
			if (!child.stdin) { child.kill(); finish(false); return; }
			child.stdin.end(script);
		});
	};
}
