import { openAIDecisionsApi } from "../api/openai-decisions.lazy.js";
import { openAIResponsesApi } from "../api/openai-responses.lazy.js";
import { envApiKeyAuth, lazyOAuth } from "../auth/helpers.js";
import { loadOpenAIChatGPTOAuth } from "../auth/oauth/load.js";
import { createProvider, isModelType, type Provider } from "../models.js";
import type { ChatGPTRegisterPlan, ChatGPTReauthorize, ChatGPTReauthorizePlan } from "../auth/types.js";
import type { ClassifierModel } from "../types.js";
import { OPENAI_CLASSIFIER_MODELS, OPENAI_MODELS } from "./openai.models.js";

export function openaiProvider(): Provider<"openai-responses"> {
	return createProvider<"openai-responses">({
		id: "openai",
		name: "OpenAI",
		baseUrl: "https://api.openai.com/v1",
		auth: {
			apiKey: envApiKeyAuth("OpenAI API key", ["OPENAI_API_KEY"]),
			oauth: lazyOAuth({
				name: "OpenAI (ChatGPT subscription)",
				isSubscription: true,
				loginLabel: "Sign in with ChatGPT",
				load: loadOpenAIChatGPTOAuth,
			}),
		},
		models: [
			...Object.values(OPENAI_MODELS),
			...Object.values<ClassifierModel<"openai-decisions">>(OPENAI_CLASSIFIER_MODELS),
		],
		// Sign in with ChatGPT tokens only reach the Responses API; the Decisions API rejects them.
		filterAllModels: (models, credential) =>
			credential?.type === "oauth" ? models.filter((model) => !isModelType(model, "classifier")) : models,
		api: openAIResponsesApi(),
		classifiers: {
			"openai-decisions": openAIDecisionsApi(),
		},
	});
}

/** Dedicated private returning-account flow, not a generic auth-menu event. */
export const reauthorizeChatGPT: ChatGPTReauthorize = async (registration, interaction) =>
	(await loadOpenAIChatGPTOAuth()).reauthorize(registration, interaction);

export const registerChatGPTPlan: ChatGPTRegisterPlan = async (interaction, options) =>
	(await loadOpenAIChatGPTOAuth()).registerPlan(interaction, options);
export const reauthorizeChatGPTPlan: ChatGPTReauthorizePlan = async (registration, interaction, requestPlanConsent) =>
	(await loadOpenAIChatGPTOAuth()).reauthorizePlan(registration, interaction, requestPlanConsent);

/** Separate lazy auth dependency for the account-verified preview. */
export const strictChatGPTPlanAuth = () => lazyOAuth({
	name: "OpenAI (ChatGPT subscription)", isSubscription: true, loginLabel: "Sign in with ChatGPT",
	load: async () => (await loadOpenAIChatGPTOAuth()).strictAuth,
});
