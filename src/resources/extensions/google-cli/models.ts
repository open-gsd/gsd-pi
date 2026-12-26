const ZERO_COST = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
};

export const GOOGLE_GEMINI_CLI_MODELS = [
	{
		id: "gemini-2.5-flash",
		name: "Gemini 2.5 Flash",
		reasoning: true,
		input: ["text" as const],
		cost: ZERO_COST,
		contextWindow: 1_000_000,
		maxTokens: 65_536,
	},
	{
		id: "gemini-2.5-pro",
		name: "Gemini 2.5 Pro",
		reasoning: true,
		input: ["text" as const],
		cost: ZERO_COST,
		contextWindow: 1_000_000,
		maxTokens: 65_536,
	},
	{
		id: "gemini-3-flash-preview",
		name: "Gemini 3 Flash Preview",
		reasoning: true,
		input: ["text" as const],
		cost: ZERO_COST,
		contextWindow: 1_000_000,
		maxTokens: 65_536,
	},
	{
		id: "gemini-3.1-pro-preview",
		name: "Gemini 3.1 Pro Preview",
		reasoning: true,
		input: ["text" as const],
		cost: ZERO_COST,
		contextWindow: 1_000_000,
		maxTokens: 65_536,
	},
];

const ANTIGRAVITY_MODEL_DEFAULTS = {
	reasoning: true,
	input: ["text" as const],
	cost: ZERO_COST,
	contextWindow: 1_000_000,
	maxTokens: 65_536,
};

export const GOOGLE_ANTIGRAVITY_MODELS = [
	{
		id: "default",
		name: "Antigravity Default",
		...ANTIGRAVITY_MODEL_DEFAULTS,
	},
	{ id: "gemini-4-neon", name: "Gemini 4 Neon", ...ANTIGRAVITY_MODEL_DEFAULTS },
	{ id: "gemini-4-carbon", name: "Gemini 4 Carbon", ...ANTIGRAVITY_MODEL_DEFAULTS },
	{ id: "gemini-4-hydrogen", name: "Gemini 4 Hydrogen", ...ANTIGRAVITY_MODEL_DEFAULTS },
	{ id: "claude-opus-5-5", name: "Claude Opus 5.5", ...ANTIGRAVITY_MODEL_DEFAULTS },
	{ id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", ...ANTIGRAVITY_MODEL_DEFAULTS },
	{ id: "gemini-pro-orchestrator-neon", name: "Orchestrator (Neon)", ...ANTIGRAVITY_MODEL_DEFAULTS },
	{ id: "gemini-pro-orchestrator", name: "Orchestrator (Carbon)", ...ANTIGRAVITY_MODEL_DEFAULTS },
];
