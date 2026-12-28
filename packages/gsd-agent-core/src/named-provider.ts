import { getProviders } from "@gsd/pi-ai";

function providerName(provider: string): string {
	const name = provider.toLowerCase();
	return name === "copilot" ? "github-copilot" : name;
}

// Bundled extensions register at runtime and may be absent from the static catalog.
const builtInProviders = new Set([
	...getProviders().map(providerName),
	"claude-code",
	"cursor-agent",
	"google-gemini-cli",
	"google-antigravity",
	"ollama",
]);

export function sameProvider(a: string, b: string): boolean {
	return providerName(a) === providerName(b);
}

/** A signed-out provider still owns its prefix, even if a gateway lists the whole name as an ID. */
export function namesProvider(prefix: string, models: readonly { provider: string }[] = []): boolean {
	return builtInProviders.has(providerName(prefix)) || models.some(model => sameProvider(model.provider, prefix));
}

export function otherRoutesHint(name: string, models: readonly { provider: string; id: string }[]): string {
	const id = name.trim().toLowerCase();
	const slash = id.indexOf("/");
	if (slash < 0) return "";
	const provider = id.slice(0, slash);
	const route = models.find(model => model.id.toLowerCase() === id && !sameProvider(model.provider, provider));
	return route ? ` To use another provider, name it: ${route.provider}/${route.id}.` : "";
}
