import type { ProviderImages } from "../types.js";

export const piImageApi = (): ProviderImages => ({
	generateImages: async (model, context, options) =>
		(await import("./pi-image.js")).generateImages(model, context, options),
});
