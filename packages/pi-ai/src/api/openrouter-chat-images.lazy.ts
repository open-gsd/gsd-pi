import type { ProviderImages } from "../types.js";

export const openrouterChatImagesApi = (): ProviderImages => ({
	generateImages: async (model, context, options) =>
		(await import("./openrouter-chat-images.js")).generateImages(model, context, options),
});
