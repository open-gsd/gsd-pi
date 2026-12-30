import { dirname } from "node:path";
import { createInterface } from "node:readline";
import { ModelRuntime } from "@gsd/pi-coding-agent/core/model-runtime.js";
import { createOpenAIHostLoginOptions, loginWithBrowser, OAuthLoginError } from "./oauth-login.js";

// This entry point runs from the installed package, outside the Next bundle.
// Only UI events go to stdout. ModelRuntime owns the credential and its file lock.
const [, , provider, authPath] = process.argv;
const controller = new AbortController();
const input = createInterface({ input: process.stdin });
let nextId = 0;
let pending: { id: number; answer(value: string): void } | undefined;

function send(event: object): void {
	process.stdout.write(JSON.stringify(event) + "\n");
}

function cancel(): void {
	controller.abort();
	// Also bound shutdown when a provider is stuck and ignores its signal.
	setTimeout(() => process.exit(1), 1000).unref();
}

input.once("close", cancel);
process.stdout.once("error", cancel);
input.on("line", (line) => {
	try {
		const message = JSON.parse(line);
		if (message.type === "cancel") cancel();
		if (message.type === "answer" && pending && message.id === pending.id && typeof message.value === "string") {
			pending.answer(message.value);
		}
	} catch {
		cancel();
	}
});

async function ask(kind: string, fields: object, signal: AbortSignal): Promise<string> {
	signal.throwIfAborted();
	const id = ++nextId;
	const { promise, resolve, reject } = Promise.withResolvers<string>();
	const abort = () => reject(signal.reason);
	signal.addEventListener("abort", abort, { once: true });
	pending = { id, answer: resolve };
	send({ type: "prompt", id, kind, ...fields });
	try {
		return await promise;
	} finally {
		signal.removeEventListener("abort", abort);
		pending = undefined;
		send({ type: "prompt_closed", id });
	}
}

try {
	if (!authPath || !provider) throw new Error();
	const runtime = await ModelRuntime.create({ authPath, modelsPath: null, allowModelNetwork: false });
	const loginOptions = await createOpenAIHostLoginOptions(provider, async () => {
		const { SettingsManager } = await import("@gsd/pi-coding-agent/core/settings-manager.js");
		return SettingsManager.create(process.cwd(), dirname(authPath), { projectTrusted: false });
	});
	const { status } = await loginWithBrowser(runtime, provider, {
		signal: controller.signal,
		onAuth: ({ url, instructions }) => send({ type: "auth", url, instructions }),
		onDeviceCode: ({ userCode, verificationUri }) => send({ type: "device_code", userCode, verificationUri }),
		onProgress: (message) => send({ type: "progress", message }),
		onPrompt: (prompt, signal) => ask("text", prompt, signal),
		onManualCodeInput: (signal) => ask("manual_code", { message: "Paste the full address from the browser here." }, signal),
		onSelect: ({ options }, signal) => ask("select", { options: options.map(({ id }) => id) }, signal),
	}, loginOptions);
	send({ type: "done", status });
} catch (error) {
	if (error instanceof OAuthLoginError) {
		send({ type: "error", kind: error.kind, message: error.message });
	} else {
		process.exitCode = 1;
	}
} finally {
	input.off("close", cancel);
	input.close();
	process.stdin.destroy();
}
