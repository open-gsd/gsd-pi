import { googleInteractionsApi } from "../api/google-interactions.lazy.js";
import { lazyOAuth } from "../auth/helpers.js";
import type { GoogleAiUltraClient } from "../auth/oauth/google-ai-ultra.js";
import { loadGoogleAiUltraOAuth } from "../auth/oauth/load.js";
import { createProvider, type Provider } from "../models.js";
import { GOOGLE_AI_ULTRA_MODELS } from "./google-ai-ultra.models.js";

export type { GoogleAiUltraClient };

/**
 * Google AI Ultra plan provider, signing in with the app's own Google client. Not part of `builtinProviders()`:
 * Google approves each app's client separately, so an app must register its own and add this provider itself.
 */
export function googleAiUltraProvider(client: GoogleAiUltraClient): Provider<"google-interactions"> {
	return createProvider({
		id: "google-ai-ultra",
		name: "Google AI Ultra plan",
		baseUrl: "https://generativelanguage.googleapis.com/v1beta",
		auth: {
			oauth: lazyOAuth({
				name: "Google AI Ultra plan",
				isSubscription: true,
				loginLabel: "Sign in with Google (AI Ultra)",
				signedInLabel: "Google AI Ultra plan connected",
				load: () => loadGoogleAiUltraOAuth(client),
			}),
		},
		models: Object.values(GOOGLE_AI_ULTRA_MODELS),
		api: googleInteractionsApi(),
	});
}
