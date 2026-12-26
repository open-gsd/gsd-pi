import type { ModelRegistry } from "@gsd/pi-coding-agent/core/model-registry.js";

const BEDROCK = "amazon-bedrock";

// The catalog endpoint is a default, not evidence of the user's AWS region.
// Keep this list explicit so new regions and isolated partitions fail closed.
const profilesByRegion: Record<string, string[]> = {
	"us-east-1": ["us"], "us-east-2": ["us"], "us-west-1": ["us"], "us-west-2": ["us"],
	"us-gov-east-1": ["us-gov"], "us-gov-west-1": ["us-gov"],
	"ca-central-1": ["ca"], "ca-west-1": ["ca"],
	"eu-central-1": ["eu"], "eu-central-2": ["eu"], "eu-north-1": ["eu"],
	"eu-south-1": ["eu"], "eu-south-2": ["eu"], "eu-west-1": ["eu"], "eu-west-2": ["eu"], "eu-west-3": ["eu"],
	"ap-northeast-1": ["jp", "apac"], "ap-northeast-3": ["jp", "apac"],
	"ap-south-1": ["in", "apac"], "ap-south-2": ["in", "apac"],
	"ap-southeast-2": ["au", "apac"], "ap-southeast-4": ["au", "apac"],
	"ap-east-1": ["apac"], "ap-east-2": ["apac"], "ap-northeast-2": ["apac"],
	"ap-southeast-1": ["apac"], "ap-southeast-3": ["apac"], "ap-southeast-5": ["apac"],
	"ap-southeast-6": ["apac"], "ap-southeast-7": ["apac"],
};
const prefixes = new Set([...Object.values(profilesByRegion).flat(), "global"]);
const reported = new Set<string>();

// undefined means ordinary lookup should continue. A result without a model
// means this is a profile-only ID but there is no safe automatic choice.
export function bedrockProfile<T extends { provider: string; id: string }>(
	provider: string | undefined,
	id: string,
	models: readonly T[],
	notify = true,
): { model: T | undefined } | undefined {
	if ((provider !== undefined && provider !== BEDROCK) || !id.includes(".") || id.includes("/")) return;
	if (prefixes.has(id.slice(0, id.indexOf(".")))) return;
	const candidates = new Map<string, T>();
	for (const model of models) {
		if (model.provider !== BEDROCK) continue;
		if (model.id === id) return;
		const dot = model.id.indexOf(".");
		const prefix = model.id.slice(0, dot);
		if (prefixes.has(prefix) && model.id.slice(dot + 1) === id) candidates.set(prefix, model);
	}
	if (!candidates.size) return;

	const region = (process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || "").toLowerCase();
	const local = Object.hasOwn(profilesByRegion, region) ? profilesByRegion[region] : undefined;
	const prefix = local?.find(p => candidates.has(p));
	// A commercial global profile is not a fallback for a GovCloud region.
	const allowGlobal = local && !local.includes("us-gov");
	const model = prefix ? candidates.get(prefix) : allowGlobal ? candidates.get("global") : undefined;
	if (notify) {
		let message: string;
		if (model) {
			message = `[gsd] Bedrock profile for ${id} in ${region}: ${model.id}.`;
			if (!prefix) message += " Requests may be processed in any region. Use /model to choose another listed profile.";
		} else if (local?.includes("us-gov")) {
			message = `[gsd] Bedrock: no GovCloud profile is listed for ${id}.`;
		} else {
			message = `[gsd] Bedrock: cannot choose a profile for ${id}. Set AWS_REGION or choose one of: ${[...candidates.values()].map(m => m.id).join(", ")}.`;
		}
		// Startup and workflow routing can resolve the same setting repeatedly.
		if (!reported.has(message)) {
			reported.add(message);
			console.warn(message);
		}
	}
	return { model };
}

export function savedBedrockProfile(
	registry: ModelRegistry,
	provider: string | undefined,
	id: string | undefined,
	notify = true,
) {
	if (provider !== BEDROCK || !id) return;
	return bedrockProfile(provider, id, registry.getAll(), notify);
}
